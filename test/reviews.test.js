'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { randomUUID } = require('node:crypto');

Object.assign(process.env, {
  DATABASE_URL: 'postgresql://unused', GIT_PROVIDER: 'github', GIT_HOST: 'https://example.invalid',
  GIT_TOKEN: '', SLACK_ENABLED: 'false', LLM_DEFAULT_PROVIDER: 'anthropic',
  LLM_ANTHROPIC_API_KEY: 'test-claude', LLM_ANTHROPIC_MODEL: 'claude-opus-4-6',
  LLM_OPENAI_API_KEY: 'test-gpt', LLM_OPENAI_MODEL: 'gpt-5.4'
});
const router = require('../src/routes/reviews');
const { provider } = require('../src/providers');
const RepoCache = require('../src/services/repoCache');
const reviews = require('../src/services/reviewService');

const baseSha = 'a'.repeat(40);
const headSha = 'b'.repeat(40);
const pr = { repositoryId: 'org/app', mode: 'pr', prNumber: 42 };
const branches = { repositoryId: 'org/app', mode: 'branches', baseBranch: 'main', featureBranch: 'topic' };

function post(url, body, role = 'user') {
  return new Promise((resolve, reject) => {
    const user = role ? { id: 1, role, email: 'test@example.com' } : undefined;
    const res = Object.assign(new EventEmitter(), {
      statusCode: 200,
      status(n) { this.statusCode = n; return this; },
      set() {},
      json(data) { resolve({ status: this.statusCode, data }); }
    });
    router.handle({ method: 'POST', url, body, user }, res, (err) => {
      if (err?.status) resolve({ status: err.status, data: { error: err.message } });
      else reject(err || new Error('Route missing'));
    });
  });
}

test('preview and launch enforce permissions and validate input before contacting Git', async (t) => {
  const request = t.mock.method(provider, 'request', () => assert.fail('Unexpected Git request'));
  for (const url of ['/preview', '/']) {
    assert.equal((await post(url, pr, null)).status, 401);
    assert.equal((await post(url, pr, 'viewer')).status, 403);
    assert.equal((await post(url, { ...branches, featureBranch: 'main' })).status, 400);
  }
  assert.equal((await post('/', pr)).status, 400);
  assert.equal((await post('/', { ...pr, baseMergedConfirmed: true, requestId: 'invalid' })).status, 400);
  assert.equal((await post('/', { ...pr, baseMergedConfirmed: true, previewBaseSha: baseSha })).status, 400);
  assert.equal(request.mock.callCount(), 0);
});

test('preview uses provider commits and fork metadata without creating a job', async (t) => {
  t.mock.method(provider, 'getRepository', async () => ({ id: 'org/app', name: 'org/app' }));
  t.mock.method(provider, 'getPullRequest', async () => ({
    number: 42, targetBranch: 'main', sourceBranch: 'main', sourceRepository: 'dev/app',
    baseSha, headSha
  }));
  t.mock.method(reviews, 'createJob', () => assert.fail('Preview must not enqueue OCR'));
  const preview = t.mock.method(RepoCache.prototype, 'preview', async () => ({
    fileCount: 1, additions: 1, deletions: 1, patch: '-old\n+new', truncated: false, mergeBaseSha: baseSha
  }));
  const { status, data } = await post('/preview', { ...pr, headSha: 'c'.repeat(40), name: 'other/app' });
  assert.equal(status, 200);
  assert.equal(data.headSha, headSha);
  assert.equal(data.sourceRepository, 'dev/app');
  assert.equal(data.fileCount, 1);
  assert.deepEqual(preview.mock.calls[0].arguments[0], {
    repository_name: 'org/app', mode: 'pr', pr_number: 42,
    base_branch: 'main', feature_branch: 'main', base_sha: baseSha, head_sha: headSha
  });
});

test('a stale preview or incomplete provider response cannot launch OCR', async (t) => {
  t.mock.method(provider, 'getRepository', async () => ({ id: 'org/app', name: 'org/app' }));
  let current = headSha;
  t.mock.method(provider, 'getBranchSha', async (_, branch) => branch === 'main' ? baseSha : current);
  const upsert = t.mock.method(reviews, 'upsertRepository', async () => ({ id: 9 }));
  const create = t.mock.method(reviews, 'createJob', async () => ({ id: 3 }));
  const body = { ...branches, previewBaseSha: baseSha, previewHeadSha: headSha, baseMergedConfirmed: true };
  for (current of [null, 'bad', 'c'.repeat(40)]) assert.equal((await post('/', body)).status, 409);
  current = headSha;
  assert.equal((await post('/', { ...body, previewBaseSha: 'd'.repeat(40) })).status, 409);
  assert.equal(upsert.mock.callCount(), 0);
  assert.equal((await post('/', body)).status, 201);
  assert.equal(create.mock.callCount(), 1);
  const saved = create.mock.calls[0].arguments[0];
  assert.equal(saved.baseSha, baseSha);
  assert.equal(saved.headSha, headSha);
  assert.equal(saved.repositoryId, 9);
  assert.equal(saved.llmProvider, 'anthropic');
  assert.equal(saved.llmModel, 'claude-opus-4-6');
  assert.doesNotMatch(JSON.stringify(saved), /test-claude|test-gpt/);
});

test('a provider choice cannot override model settings or silently change after confirmation', async (t) => {
  const body = { ...pr, baseMergedConfirmed: true, llmProvider: 'openai' };
  const request = t.mock.method(provider, 'request', () => assert.fail('Unexpected Git request'));
  for (const patch of [
    { llmProvider: null }, { llmProvider: 'other' }, { llmProvider: ['openai'] },
    { llmProvider: 'constructor' }, { llmModel: 'custom' }, { expectedLlmModel: {} },
    { llmUrl: 'https://other.invalid' }, { llmApiKey: 'secret' }
  ]) {
    assert.equal((await post('/', { ...body, ...patch })).status, 400);
  }
  const stale = await post('/', { ...body, expectedLlmModel: 'old-model' });
  assert.equal(stale.status, 409);
  assert.equal(stale.data.code, 'LLM_PROVIDER_CHANGED');
  const { LLM_OPENAI_API_KEY, LLM_ANTHROPIC_API_KEY } = process.env;
  t.after(() => Object.assign(process.env, { LLM_OPENAI_API_KEY, LLM_ANTHROPIC_API_KEY }));
  process.env.LLM_OPENAI_API_KEY = '';
  assert.equal((await post('/', body)).status, 400);
  assert.equal((await post('/', { ...body, expectedLlmModel: 'gpt-5.4' })).status, 409);
  process.env.LLM_ANTHROPIC_API_KEY = '';
  assert.equal((await post('/', { ...pr, baseMergedConfirmed: true })).status, 503);
  assert.equal(request.mock.callCount(), 0);
});

test('a retry returns the saved launch even when the provider is offline', async (t) => {
  const body = { ...pr, requestId: randomUUID(), previewBaseSha: baseSha, previewHeadSha: headSha,
    baseMergedConfirmed: true, llmProvider: 'openai', expectedLlmModel: 'old-model' };
  t.mock.method(provider, 'request', () => assert.fail('Do not re-resolve refs on a retry'));
  t.mock.method(reviews, 'getRequestedJob', async () => ({
    id: 3, mode: 'pr', repository_external_id: 'org/app', pr_number: 42,
    base_sha: baseSha, head_sha: headSha, llm_provider: 'openai', llm_model: 'old-model'
  }));
  assert.equal((await post('/', body)).data.id, 3);
  assert.equal((await post('/', { ...body, previewBaseSha: 'd'.repeat(40) })).status, 409);
  assert.equal((await post('/', { ...body, llmProvider: 'anthropic' })).status, 409);
  assert.equal((await post('/', { ...body, expectedLlmModel: 'gpt-5.4' })).status, 409);
});

test('Slack includes the original provider and model only when known', () => {
  const slack = require('../src/services/slackNotifier');
  const job = { id: 1, repository_name: 'org/app', base_branch: 'main', feature_branch: 'topic' };
  assert.doesNotMatch(slack.buildMessage({ ...job, status: 'completed' }), /LLM/);
  for (const status of ['completed', 'failed', 'cancelled']) {
    const text = slack.buildMessage({ ...job, status, llm_provider: 'openai', llm_model: 'old-model' });
    assert.match(text, /OpenAI \(old-model\)/);
    assert.doesNotMatch(text, /test-claude|test-gpt/);
  }
});
