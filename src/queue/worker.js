'use strict';

const { Worker } = require('bullmq');
const { setTimeout: delay } = require('node:timers/promises');
const config = require('../config');
const { QUEUE_NAME, createConnection, startDispatcher } = require('./queue');
const { provider } = require('../providers');
const RepoCache = require('../services/repoCache');
const ocrRunner = require('../services/ocrRunner');
const { llmProviders } = require('../services/llmProviders');
const activeJobs = require('./activeJobs');
const reviews = require('../services/reviewService');
const slackNotifier = require('../services/slackNotifier');
const { buildSuggestions } = require('../services/suggestionDiff');

const repoCache = new RepoCache(provider);
const MAX_ATTEMPTS = 3;

function buildSummary(parsed, exitCode) {
  if (exitCode !== 0) return `OCR exited with code ${exitCode}`;
  if (!parsed) return 'Review completed (non-JSON output)';
  const comments = parsed.comments || parsed.issues || parsed.results;
  if (Array.isArray(comments)) return `Review completed: ${comments.length} finding(s)`;
  if (Array.isArray(parsed)) return `Review completed: ${parsed.length} finding(s)`;
  return 'Review completed';
}

function keepLease(id, attempt) {
  // Stop before the 90-second DB lease expires, including if a query hangs.
  const deadline = setTimeout(() => activeJobs.abort(id), 75000);
  let stopped = false;
  let renewing = false;
  const heartbeat = setInterval(async () => {
    if (renewing) return;
    renewing = true;
    try {
      const held = await reviews.renewLease(id, attempt);
      if (stopped) return;
      if (held) deadline.refresh();
      else activeJobs.abort(id);
    } catch (err) {
      console.error(`[job ${id}] Lease renewal failed:`, err.message);
    } finally {
      renewing = false;
    }
  }, 20000);
  return () => {
    stopped = true;
    clearTimeout(deadline);
    clearInterval(heartbeat);
  };
}

async function processReview({ data: { reviewJobId: id } }) {
  const attempt = await reviews.claimJob(id);
  if (!attempt) return; // A duplicate, a finished job or a pending cancellation.

  const signal = activeJobs.register(id);
  const stop = keepLease(id, attempt);
  try {
    const job = await reviews.getJob(id);
    if (job?.status !== 'running' || job.attempt !== attempt) return;
    await runReview(job, signal);
  } finally {
    stop();
    activeJobs.unregister(id);
  }
}

// Retry a lost connection with the output we already paid for. A data error
// (e.g. JSONB rejecting a Unicode NUL) should never trigger another OCR run.
async function persist(job, signal, error, result) {
  const { id, attempt } = job;
  for (let retry = 0; !signal.aborted; retry++) {
    try {
      return await reviews.finishJob(id, attempt, error, result);
    } catch (err) {
      if (err.code?.startsWith('22') && result) {
        console.warn(`[job ${id}] PostgreSQL rejected structured output (${err.code}), keeping raw text`);
        return reviews.finishJob(id, attempt, error, {
          exitCode: result.exitCode,
          summary: 'Structured output could not be stored. Showing raw OCR output.',
          rawStdout: result.rawStdout.replaceAll('\0', '\\0'),
          rawStderr: result.rawStderr.replaceAll('\0', '\\0')
        });
      }
      if (retry >= 2) throw err;
      await delay(1000 * (retry + 1));
    }
  }
  return false;
}

async function runReview(job, signal) {
  const { id, attempt } = job;
  const log = (msg) => reviews.appendLog(id, msg).catch((err) => {
    console.error(`[job ${id}] Log write failed:`, err.message);
  });

  await log(
    `Review started by ${job.user_email} for ${job.repository_name} ` +
      `(${job.base_branch} -> ${job.feature_branch}), attempt ${attempt}`
  );

  let result;
  let error = null;
  try {
    if (attempt > MAX_ATTEMPTS) throw new Error('Review interrupted three times. Please launch a new review.');
    const llm = llmProviders().forJob(job);
    if (job.llm_provider == null && !(await reviews.pinLegacyLlm(id, attempt, llm.id, llm.model))) return;
    await log(`LLM provider: ${llm.name} (${llm.model})`);
    const { cwd, baseSha, headSha } = await repoCache.prepareReview(job, { log, signal });
    if (job.base_sha == null && !(await reviews.pinLegacyJob(id, attempt, baseSha, headSha))) return;

    const { exitCode, stdout, stderr, timedOut, failureReason } = await ocrRunner.run({
      cwd, baseSha, headSha, llm, signal, onLog: log
    });
    if (signal.aborted) return;

    const parsed = ocrRunner.parseOutput(stdout);
    const summary = failureReason ? `${llm.name} request failed (${failureReason})` : buildSummary(parsed, exitCode);
    // Best-effort: returns null on failure, the UI then falls back to raw output
    const suggestions = buildSuggestions({ parsed, rawStdout: stdout });
    if (suggestions) await log(`Generated diffs for ${suggestions.length} suggestion(s)`);

    // Token usage is optional; parsing failures must never fail the review
    let tokenUsage = null;
    try {
      tokenUsage = ocrRunner.parseTokenUsage(parsed);
      if (tokenUsage) {
        await log(
          `Token usage: input=${tokenUsage.inputTokens ?? 'n/a'}, ` +
            `output=${tokenUsage.outputTokens ?? 'n/a'}, total=${tokenUsage.totalTokens ?? 'n/a'}`
        );
      }
    } catch (err) {
      await log(`Warning: token usage parsing failed: ${err.message}`);
    }

    result = {
      ocrOutputJson: parsed, suggestionsJson: suggestions, tokenUsage,
      rawStdout: stdout, rawStderr: stderr, exitCode, summary
    };
    if (timedOut) error = `OCR timed out after ${config.timeouts.ocrMs / 60000} min`;
    else if (exitCode !== 0) error = summary;
  } catch (err) {
    error = err.message || 'Review execution failed';
  }

  if (signal.aborted) return; // Cancellation is recorded by the API, a lost lease is retried.
  if (!(await persist(job, signal, error, result))) return;
  await log(error ? `Review failed: ${error}` : 'Review completed');
  await slackNotifier.notifyReviewFinished(
    await reviews.getJob(id), error ? { error } : { summary: result.summary }
  );
}

function startWorker(queueName = QUEUE_NAME) {
  const connection = createConnection();
  const worker = new Worker(queueName, processReview, { connection, concurrency: 1 });
  worker.on('error', (err) => console.error('Worker error:', err.message));
  worker.on('failed', (job, err) => console.error(`Worker failed for ${job?.id}:`, err.message));
  const stopDispatcher = startDispatcher(queueName);
  worker.once('closed', () => {
    connection.disconnect();
    stopDispatcher().catch((err) => console.error('Queue shutdown failed:', err.message));
  });
  console.log('Review worker started');
  return worker;
}

module.exports = { startWorker, processReview };
