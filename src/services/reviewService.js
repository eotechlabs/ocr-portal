'use strict';

const pool = require('../db');
const { REVIEWS_PAGE_SIZE } = require('../constants');

const JOB_LIST_SELECT = `
  SELECT j.id, j.mode, j.base_branch, j.feature_branch, j.pr_number, j.pr_title,
         j.base_sha, j.head_sha, j.source_repository, j.llm_provider, j.llm_model,
         j.status, j.created_at, j.started_at, j.finished_at, j.duration_seconds,
         r.name AS repository_name, u.email AS user_email,
         res.total_tokens
    FROM review_jobs j
    JOIN repositories r ON r.id = j.repository_id
    JOIN users u ON u.id = j.user_id
    LEFT JOIN LATERAL (
      SELECT total_tokens FROM review_results
       WHERE review_job_id = j.id
       ORDER BY id DESC LIMIT 1
    ) res ON true`;

async function appendLog(jobId, message) {
  const line = `[${new Date().toISOString()}] ${message}\n`;
  await pool.query(
    `UPDATE review_jobs SET logs = logs || $1 WHERE id = $2`,
    [line, jobId]
  );
  console.log(`[job ${jobId}] ${message}`);
}

async function upsertRepository(provider, externalId, name) {
  const { rows } = await pool.query(
    `INSERT INTO repositories (provider, external_id, name)
     VALUES ($1, $2, $3)
     ON CONFLICT (provider, external_id) DO UPDATE SET name = EXCLUDED.name
     RETURNING *`,
    [provider, externalId, name]
  );
  return rows[0];
}

async function createJob({
  repositoryId, userId, mode, baseBranch, featureBranch, prNumber, prTitle,
  baseSha, headSha, sourceRepository, requestId, log, llmProvider, llmModel
}) {
  // Only a new launch changes the user's preference, in the same transaction.
  const { rows } = await pool.query(
    `WITH created AS (
       INSERT INTO review_jobs
         (repository_id, user_id, mode, base_branch, feature_branch, pr_number, pr_title,
          base_sha, head_sha, source_repository, request_id, logs, llm_provider, llm_model)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
       ON CONFLICT (user_id, request_id) DO NOTHING
       RETURNING *
     ), preference AS (
       UPDATE users u SET preferred_llm_provider = c.llm_provider
         FROM created c WHERE u.id = c.user_id
     )
     SELECT * FROM created`,
    [
      repositoryId, userId, mode, baseBranch, featureBranch, prNumber || null, prTitle || null,
      baseSha, headSha, sourceRepository, requestId, `[${new Date().toISOString()}] ${log}\n`,
      llmProvider, llmModel
    ]
  );
  return rows[0];
}

async function getRequestedJob(userId, requestId) {
  const { rows } = await pool.query(
    `SELECT j.*, r.external_id AS repository_external_id
       FROM review_jobs j JOIN repositories r ON j.repository_id = r.id
      WHERE j.user_id = $1 AND j.request_id = $2`,
    [userId, requestId]
  );
  return rows[0];
}

async function getJob(id) {
  const { rows } = await pool.query(
    `SELECT j.*, r.name AS repository_name, r.provider, r.external_id AS repository_external_id,
            u.email AS user_email
       FROM review_jobs j
       JOIN repositories r ON r.id = j.repository_id
       JOIN users u ON u.id = j.user_id
      WHERE j.id = $1`,
    [id]
  );
  return rows[0] || null;
}

// Reviews are visible to every authenticated user
async function listJobs({ page = 1, limit = REVIEWS_PAGE_SIZE } = {}) {
  const safeLimit = Math.min(Math.max(1, Number(limit) || REVIEWS_PAGE_SIZE), 100);
  const { rows: countRows } = await pool.query('SELECT COUNT(*)::int AS total FROM review_jobs');
  const total = countRows[0].total;
  const totalPages = Math.max(1, Math.ceil(total / safeLimit));
  const safePage = Math.min(Math.max(1, Number(page) || 1), totalPages);
  const offset = (safePage - 1) * safeLimit;

  const { rows } = await pool.query(
    `${JOB_LIST_SELECT}
      ORDER BY j.id DESC
      LIMIT $1 OFFSET $2`,
    [safeLimit, offset]
  );

  return { items: rows, total, page: safePage, limit: safeLimit };
}

async function getJobStats() {
  const { rows } = await pool.query(
    `SELECT COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE status IN ('running', 'pending'))::int AS active,
            COUNT(*) FILTER (WHERE status = 'completed')::int AS completed,
            COUNT(*) FILTER (WHERE status = 'failed')::int AS failed
       FROM review_jobs`
  );
  return rows[0];
}

async function getResult(jobId) {
  const { rows } = await pool.query(
    'SELECT * FROM review_results WHERE review_job_id = $1 ORDER BY id DESC LIMIT 1',
    [jobId]
  );
  return rows[0] || null;
}

// PostgreSQL is the source of truth. A lost Redis message or an expired worker
// lease makes a job eligible again. The attempt number fences out late results.
const AVAILABLE = "(status = 'pending' OR (status = 'running' AND (lease_until IS NULL OR lease_until <= now())))";
const LEASE = "now() + interval '90 seconds'";

async function dispatchableIds() {
  const { rows } = await pool.query(
    `SELECT id FROM review_jobs WHERE ${AVAILABLE} ORDER BY id`
  );
  return rows.map(({ id }) => id);
}

async function claimJob(jobId) {
  const { rows } = await pool.query(
    `UPDATE review_jobs SET status = 'running', started_at = now(),
            attempt = attempt + 1, lease_until = ${LEASE}
      WHERE id = $1 AND ${AVAILABLE} RETURNING attempt`,
    [jobId]
  );
  return rows[0]?.attempt;
}

async function renewLease(jobId, attempt) {
  const { rowCount } = await pool.query(
    `UPDATE review_jobs SET lease_until = ${LEASE}
      WHERE id = $1 AND attempt = $2 AND status = 'running'`,
    [jobId, attempt]
  );
  return rowCount === 1;
}

// A pre-005 review resolves moving refs once. Keep them pinned on redelivery.
async function pinLegacyJob(jobId, attempt, baseSha, headSha) {
  const { rowCount } = await pool.query(
    `UPDATE review_jobs SET base_sha = $3, head_sha = $4
      WHERE id = $1 AND attempt = $2 AND status = 'running'
        AND base_sha IS NULL AND head_sha IS NULL`,
    [jobId, attempt, baseSha, headSha]
  );
  return rowCount === 1;
}

async function pinLegacyLlm(jobId, attempt, provider, model) {
  const { rowCount } = await pool.query(
    `UPDATE review_jobs SET llm_provider = $3, llm_model = $4
      WHERE id = $1 AND attempt = $2 AND status = 'running'
        AND llm_provider IS NULL AND llm_model IS NULL`,
    [jobId, attempt, provider, model]
  );
  return rowCount === 1;
}

const FINISHED = `finished_at = now(), lease_until = NULL,
  duration_seconds = round(extract(epoch FROM now() - started_at))`;

async function cancelJob(jobId, email) {
  const { rowCount } = await pool.query(
    `UPDATE review_jobs SET status = 'cancelled', ${FINISHED}, logs = logs || $2
      WHERE id = $1 AND status IN ('pending', 'running')`,
    [jobId, `[${new Date().toISOString()}] Review cancelled by ${email}\n`]
  );
  return rowCount === 1;
}

// Commit the result and status in one statement. Cancellation or a newer
// attempt wins the race if it has already changed the row.
async function finishJob(jobId, attempt, error, result) {
  const update = `UPDATE review_jobs SET status = $3, error = $4, ${FINISHED}
                   WHERE id = $1 AND attempt = $2 AND status = 'running' RETURNING id`;
  const params = [jobId, attempt, error ? 'failed' : 'completed', error];
  if (!result) return (await pool.query(update, params)).rowCount === 1;

  const { ocrOutputJson, suggestionsJson, tokenUsage, rawStdout, rawStderr, exitCode, summary } = result;
  const { rowCount } = await pool.query(
    `WITH finished AS (${update})
     INSERT INTO review_results
       (review_job_id, ocr_output_json, suggestions_json,
        input_tokens, output_tokens, total_tokens,
        raw_stdout, raw_stderr, exit_code, summary)
     SELECT id, $5, $6, $7, $8, $9, $10, $11, $12, $13 FROM finished`,
    [
      ...params,
      ocrOutputJson ? JSON.stringify(ocrOutputJson) : null,
      suggestionsJson ? JSON.stringify(suggestionsJson) : null,
      tokenUsage?.inputTokens ?? null,
      tokenUsage?.outputTokens ?? null,
      tokenUsage?.totalTokens ?? null,
      rawStdout, rawStderr, exitCode, summary
    ]
  );
  return rowCount === 1;
}

module.exports = {
  appendLog,
  upsertRepository,
  createJob,
  getRequestedJob,
  getJob,
  listJobs,
  getJobStats,
  getResult,
  dispatchableIds,
  claimJob,
  renewLease,
  pinLegacyJob,
  pinLegacyLlm,
  cancelJob,
  finishJob
};
