'use strict';

const pool = require('../db');
const { REVIEWS_PAGE_SIZE } = require('../constants');

const JOB_LIST_SELECT = `
  SELECT j.id, j.mode, j.base_branch, j.feature_branch, j.pr_number, j.pr_title,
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

async function createJob({ repositoryId, userId, mode, baseBranch, featureBranch, prNumber, prTitle }) {
  const { rows } = await pool.query(
    `INSERT INTO review_jobs
       (repository_id, user_id, mode, base_branch, feature_branch, pr_number, pr_title)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING *`,
    [repositoryId, userId, mode, baseBranch, featureBranch, prNumber || null, prTitle || null]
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

/**
 * Move a job to a new status only if it is currently in one of `from`.
 * Returns false when it is not, e.g. it was cancelled in the meantime.
 */
async function transition(jobId, from, status, extra = {}) {
  const sets = ['status = $2'];
  const params = [jobId, status, from];
  let i = 4;
  for (const [col, val] of Object.entries(extra)) {
    sets.push(`${col} = $${i++}`);
    params.push(val);
  }
  const { rowCount } = await pool.query(
    `UPDATE review_jobs SET ${sets.join(', ')} WHERE id = $1 AND status = ANY($3)`,
    params
  );
  return rowCount > 0;
}

async function saveResult({
  jobId,
  ocrOutputJson,
  suggestionsJson,
  tokenUsage,
  rawStdout,
  rawStderr,
  exitCode,
  summary
}) {
  await pool.query(
    `INSERT INTO review_results
       (review_job_id, ocr_output_json, suggestions_json,
        input_tokens, output_tokens, total_tokens,
        raw_stdout, raw_stderr, exit_code, summary)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      jobId,
      ocrOutputJson ? JSON.stringify(ocrOutputJson) : null,
      suggestionsJson ? JSON.stringify(suggestionsJson) : null,
      tokenUsage?.inputTokens ?? null,
      tokenUsage?.outputTokens ?? null,
      tokenUsage?.totalTokens ?? null,
      rawStdout,
      rawStderr,
      exitCode,
      summary
    ]
  );
}

module.exports = {
  appendLog,
  upsertRepository,
  createJob,
  getJob,
  listJobs,
  getJobStats,
  getResult,
  transition,
  saveResult
};
