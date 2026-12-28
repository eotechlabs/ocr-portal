'use strict';

const express = require('express');
const { provider } = require('../providers');
const RepoCache = require('../services/repoCache');
const { isCommitSha, badRequest, assertPrNumber, encodeBranch } = require('../providers/validate');
const { requireAuth, requireNonViewer } = require('../auth');
const reviews = require('../services/reviewService');
const { llmProviders, providerName } = require('../services/llmProviders');
const { REVIEWS_PAGE_SIZE } = require('../constants');
const { requestDispatch } = require('../queue/queue');
const activeJobs = require('../queue/activeJobs');
const slackNotifier = require('../services/slackNotifier');

const router = express.Router();
router.use(requireAuth);

const repoCache = new RepoCache(provider);
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

function validateSelection({ repositoryId, mode, baseBranch, featureBranch, prNumber }) {
  if (!repositoryId || !mode) throw badRequest('repositoryId and mode are required');
  if (mode === 'pr') {
    assertPrNumber(prNumber);
  } else if (mode === 'branches') {
    encodeBranch(baseBranch);
    encodeBranch(featureBranch);
    if (baseBranch === featureBranch) throw badRequest('Base and feature branches must differ');
  } else {
    throw badRequest('mode must be "branches" or "pr"');
  }
}

// The client never supplies a clone URL or selects arbitrary Git objects.
async function resolveSelection({ repositoryId, mode, baseBranch, featureBranch, prNumber }) {
  const { id, name } = await provider.getRepository(repositoryId);
  const pr = mode === 'pr' ? await provider.getPullRequest(id, prNumber, name) : null;
  const [baseSha, headSha] = pr
    ? [pr.baseSha, pr.headSha]
    : await Promise.all([
        provider.getBranchSha(id, baseBranch), provider.getBranchSha(id, featureBranch)
      ]);
  if (!isCommitSha(baseSha) || !isCommitSha(headSha)) {
    throw Object.assign(new Error('Could not resolve both review commits. Please retry.'), { status: 409 });
  }
  return {
    id, name, mode, baseSha, headSha,
    baseBranch: pr ? pr.targetBranch : baseBranch,
    featureBranch: pr ? pr.sourceBranch : featureBranch,
    sourceRepository: pr ? pr.sourceRepository : name,
    prNumber: pr?.number, prTitle: pr?.title
  };
}

router.post('/preview', requireNonViewer, async (req, res, next) => {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  res.once('close', cancel);
  try {
    validateSelection(req.body || {});
    const selection = await resolveSelection(req.body);
    const { name, mode, baseSha, headSha, baseBranch, featureBranch, sourceRepository, prNumber } = selection;
    const diff = await repoCache.preview({
      repository_name: name, mode, pr_number: prNumber, base_branch: baseBranch,
      feature_branch: featureBranch, base_sha: baseSha, head_sha: headSha
    }, { signal: controller.signal });
    res.set('Cache-Control', 'no-store');
    res.json({ baseSha, headSha, baseBranch, featureBranch, sourceRepository, ...diff });
  } catch (err) {
    if (!controller.signal.aborted) next(err);
  } finally {
    res.off('close', cancel);
  }
});

function replay(res, job, body) {
  const sameTarget = body.mode === 'pr'
    ? job.pr_number === Number(body.prNumber)
    : job.base_branch === body.baseBranch && job.feature_branch === body.featureBranch;
  if (!sameTarget || job.mode !== body.mode ||
      job.repository_external_id !== String(body.repositoryId) ||
      (body.llmProvider !== undefined && job.llm_provider !== body.llmProvider) ||
      (body.expectedLlmModel !== undefined && job.llm_model !== body.expectedLlmModel) ||
      (body.previewBaseSha && (job.base_sha !== body.previewBaseSha || job.head_sha !== body.previewHeadSha))) {
    return res.status(409).json({ error: 'This request ID was used for another review.' });
  }
  return res.json(job);
}

router.post('/', requireNonViewer, async (req, res, next) => {
  try {
    const body = req.body || {};
    const { requestId, previewBaseSha, previewHeadSha, llmProvider, expectedLlmModel } = body;
    validateSelection(body);
    if (llmProvider !== undefined && !providerName(llmProvider)) throw badRequest('Unknown LLM provider');
    if (expectedLlmModel !== undefined && (typeof expectedLlmModel !== 'string' || !expectedLlmModel)) {
      throw badRequest('Invalid expected model');
    }
    if (['llmModel', 'llmUrl', 'llmApiKey', 'llmToken', 'llmAuthHeader'].some(k => k in body)) {
      throw badRequest('Only the server can set LLM configuration');
    }
    if (body.baseMergedConfirmed !== true) {
      throw badRequest('You must confirm that the base branch is already merged into the feature branch');
    }
    const previewed = previewBaseSha !== undefined || previewHeadSha !== undefined;
    if (previewed && (!isCommitSha(previewBaseSha) || !isCommitSha(previewHeadSha))) {
      throw badRequest('Both preview commit SHAs are required');
    }
    // A retry after a lost HTTP response must work even if refs have moved since.
    if (requestId !== undefined) {
      if (typeof requestId !== 'string' || !UUID.test(requestId)) throw badRequest('Invalid request ID');
      const existing = await reviews.getRequestedJob(req.user.id, requestId);
      if (existing) return replay(res, existing, body);
    }

    const { providers, selectedProvider } = llmProviders().catalog(req.user.preferred_llm_provider);
    const llm = providers.find(p => p.id === (llmProvider ?? selectedProvider));
    if (expectedLlmModel !== undefined && llm?.model !== expectedLlmModel) {
      return res.status(409).json({
        code: 'LLM_PROVIDER_CHANGED', error: 'The provider configuration changed. Confirm your selection again.'
      });
    }
    if (!providers.length) return res.status(503).json({ error: 'No LLM provider is configured.' });
    if (!llm) throw badRequest('The selected LLM provider is not configured');

    const selection = await resolveSelection(body);
    const { id, name, baseBranch, featureBranch, baseSha, headSha } = selection;
    if (previewed && (baseSha !== previewBaseSha || headSha !== previewHeadSha)) {
      return res.status(409).json({ error: 'Commits changed since the preview.' });
    }
    const repo = await reviews.upsertRepository(provider.name, id, name);
    const job = await reviews.createJob({
      ...selection,
      repositoryId: repo.id, userId: req.user.id, requestId,
      llmProvider: llm.id, llmModel: llm.model,
      log: `User ${req.user.email} created review job and confirmed that ` +
        `base branch "${baseBranch}" is already merged into feature branch "${featureBranch}". ` +
        `Pinned commits: ${baseSha} -> ${headSha}`
    });
    if (!job) return replay(res, await reviews.getRequestedJob(req.user.id, requestId), body);
    requestDispatch();
    res.status(201).json(job);
  } catch (err) {
    next(err);
  }
});

router.get('/', async (req, res, next) => {
  try {
    const page = parseInt(req.query.page, 10) || 1;
    const limit = parseInt(req.query.limit, 10) || REVIEWS_PAGE_SIZE;
    const [list, stats] = await Promise.all([
      reviews.listJobs({ page, limit }),
      reviews.getJobStats()
    ]);
    res.json({ ...list, stats });
  } catch (err) {
    next(err);
  }
});

router.get('/:id', async (req, res, next) => {
  try {
    const job = await reviews.getJob(req.params.id);
    if (!job) return res.status(404).json({ error: 'Review not found' });
    const result = await reviews.getResult(job.id);
    res.json({ ...job, result });
  } catch (err) {
    next(err);
  }
});

router.post('/:id/cancel', requireNonViewer, async (req, res, next) => {
  try {
    const job = await reviews.getJob(req.params.id);
    if (!job) return res.status(404).json({ error: 'Review not found' });
    if (req.user.role !== 'admin' && job.user_id !== req.user.id) {
      return res.status(403).json({ error: 'Access denied' });
    }
    if (!['pending', 'running'].includes(job.status)) {
      return res.status(400).json({ error: `Cannot cancel a ${job.status} review` });
    }

    if (!(await reviews.cancelJob(job.id, req.user.email))) {
      return res.status(400).json({ error: 'Review has already finished' });
    }
    activeJobs.abort(job.id);
    slackNotifier.notifyReviewFinished({ ...job, status: 'cancelled' });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
