'use strict';

const { Worker } = require('bullmq');
const config = require('../config');
const { QUEUE_NAME, createConnection } = require('./queue');
const { provider } = require('../providers');
const RepoCache = require('../services/repoCache');
const ocrRunner = require('../services/ocrRunner');
const activeJobs = require('./activeJobs');
const reviews = require('../services/reviewService');
const slackNotifier = require('../services/slackNotifier');
const { buildSuggestions } = require('../services/suggestionDiff');

const repoCache = new RepoCache(provider);

function buildSummary(parsed, exitCode) {
  if (exitCode !== 0) return `OCR exited with code ${exitCode}`;
  if (!parsed) return 'Review completed (non-JSON output)';
  const comments = parsed.comments || parsed.issues || parsed.results;
  if (Array.isArray(comments)) return `Review completed: ${comments.length} finding(s)`;
  if (Array.isArray(parsed)) return `Review completed: ${parsed.length} finding(s)`;
  return 'Review completed';
}

async function processReview(job) {
  const { reviewJobId } = job.data;
  // Registered before the job is claimed so that no cancellation is missed
  const signal = activeJobs.register(reviewJobId);
  try {
    await runReview(reviewJobId, signal);
  } finally {
    activeJobs.unregister(reviewJobId);
  }
}

async function runReview(reviewJobId, signal) {
  const reviewJob = await reviews.getJob(reviewJobId);
  if (!reviewJob) {
    console.error(`Review job ${reviewJobId} not found, skipping`);
    return;
  }

  const log = (msg) => reviews.appendLog(reviewJobId, msg).catch(() => {});
  const startedAt = new Date();

  // "running" is allowed too: BullMQ re-delivers jobs interrupted by a restart
  const claimed = await reviews.transition(reviewJobId, ['pending', 'running'], 'running', {
    started_at: startedAt
  });
  if (!claimed) {
    await log('Job was cancelled or finished before execution, skipping');
    if (signal.aborted) {
      await slackNotifier.notifyReviewFinished(await reviews.getJob(reviewJobId));
    }
    return;
  }

  /** Store the final status, unless the review was cancelled while it ran. */
  const finish = async (status, error, message, slackExtra) => {
    const finishedAt = new Date();
    const duration = Math.round((finishedAt - startedAt) / 1000);
    const timing = { finished_at: finishedAt, duration_seconds: duration };

    if (await reviews.transition(reviewJobId, ['running'], status, { ...timing, error })) {
      await log(message || `Review ${status} in ${duration}s`);
      await slackNotifier.notifyReviewFinished(await reviews.getJob(reviewJobId), slackExtra);
      return;
    }
    if (!(await reviews.transition(reviewJobId, ['cancelled'], 'cancelled', timing))) return;
    await log('Review cancelled');
    await slackNotifier.notifyReviewFinished(await reviews.getJob(reviewJobId));
  };

  await log(
    `Review started by ${reviewJob.user_email} for ${reviewJob.repository_name} ` +
      `(${reviewJob.base_branch} -> ${reviewJob.feature_branch})`
  );

  try {
    const repoDir = await repoCache.ensure(reviewJob.repository_name, { log, signal });
    await repoCache.checkoutBranch(reviewJob.repository_name, reviewJob.feature_branch, {
      log,
      signal
    });

    const { exitCode, stdout, stderr, timedOut } = await ocrRunner.run({
      cwd: repoDir,
      baseBranch: reviewJob.base_branch,
      featureBranch: reviewJob.feature_branch,
      signal,
      onLog: log
    });

    const parsed = ocrRunner.parseOutput(stdout);
    const summary = buildSummary(parsed, exitCode);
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

    await reviews.saveResult({
      jobId: reviewJobId,
      ocrOutputJson: parsed,
      suggestionsJson: suggestions,
      tokenUsage,
      rawStdout: stdout,
      rawStderr: stderr,
      exitCode,
      summary
    });

    if (timedOut) {
      throw new Error(`OCR timed out after ${config.timeouts.ocrMs / 60000} min`);
    }
    const error = exitCode === 0 ? null : `OCR exited with code ${exitCode}`;
    await finish(error ? 'failed' : 'completed', error, null, { summary });
  } catch (err) {
    await finish('failed', err.message, `Review failed: ${err.message}`, { error: err.message });
  }
}

function startWorker() {
  const worker = new Worker(QUEUE_NAME, processReview, {
    connection: createConnection(),
    concurrency: 1
  });
  worker.on('error', (err) => console.error('Worker error:', err.message));
  console.log('Review worker started');
  return worker;
}

module.exports = { startWorker };
