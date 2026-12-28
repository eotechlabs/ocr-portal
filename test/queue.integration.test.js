'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const express = require('express');
const cookieParser = require('cookie-parser');
const { Client } = require('pg');
const { Queue } = require('bullmq');

const { TEST_DATABASE_URL, TEST_QUEUE_URL } = process.env;

async function waitFor(get, expected) {
  for (let i = 0; i < 200; i++) {
    if (await get() === expected) return;
    await delay(50);
  }
  assert.equal(await get(), expected);
}

// Use a unique schema and BullMQ name. Never flush a Redis database or use
// the portal's configured DATABASE_URL / QUEUE_URL as implicit test targets.
test('review delivery with PostgreSQL and Redis', {
  skip: !TEST_DATABASE_URL && !TEST_QUEUE_URL && 'Set TEST_DATABASE_URL and TEST_QUEUE_URL',
  timeout: 45000
}, async (t) => {
  assert.ok(TEST_DATABASE_URL && TEST_QUEUE_URL);
  const namespace = 'ocr_test_' + randomUUID().replaceAll('-', '');
  const admin = new Client({ connectionString: TEST_DATABASE_URL });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${namespace}`);
  const url = new URL(TEST_DATABASE_URL);
  url.searchParams.set('options', '-c search_path=' + namespace);
  Object.assign(process.env, {
    DATABASE_URL: url.href, QUEUE_URL: TEST_QUEUE_URL, GIT_PROVIDER: 'github', SLACK_ENABLED: 'false',
    LLM_DEFAULT_PROVIDER: 'anthropic',
    LLM_ANTHROPIC_API_KEY: 'fake-anthropic-key', LLM_ANTHROPIC_MODEL: 'claude-opus-4-6',
    LLM_OPENAI_API_KEY: 'fake-openai-key', LLM_OPENAI_MODEL: 'gpt-5.4'
  });
  const pool = require('../src/db');
  const reviews = require('../src/services/reviewService');
  const { reconcile, createConnection } = require('../src/queue/queue');
  const { startWorker, processReview } = require('../src/queue/worker');
  const connection = createConnection();
  const queue = new Queue(namespace, { connection });
  let server, worker;
  t.after(async () => {
    server?.close();
    await worker?.close();
    await queue.obliterate({ force: true });
    await queue.close();
    connection.disconnect();
    await pool.end();
    await admin.query(`DROP SCHEMA ${namespace} CASCADE`);
    await admin.end();
  });

  assert.equal((await pool.query('SELECT current_schema() AS name')).rows[0].name, namespace);
  await t.test('upgrade keeps a result saved by 0.3.0 just before a worker crash', async () => {
    const schema = readFileSync(path.join(__dirname, '../src/migrations/001_init.sql'), 'utf8');
    await pool.query(schema);
    await pool.query(`
      INSERT INTO users (email, password_hash)
        VALUES ('test@example.com', 'unused'), ('second@example.com', 'unused');
      INSERT INTO sessions (token, user_id, expires_at)
        SELECT 'session-' || id, id, now() + interval '1 hour' FROM users;
      INSERT INTO repositories (name, provider, external_id) VALUES ('org/app', 'github', 'org/app');
      INSERT INTO review_jobs (repository_id, user_id, mode, base_branch, feature_branch, status, started_at)
        VALUES (1, 1, 'branches', 'main', 'topic', 'running', now());
      INSERT INTO review_results (review_job_id, exit_code, raw_stdout) VALUES (1, 0, 'old result');
    `);
    const { runMigrations } = require('../src/migrate');
    await runMigrations();
    await runMigrations();
    assert.equal((await reviews.getResult(1)).raw_stdout, 'old result');
    const historical = await reviews.getJob(1);
    assert.equal(historical.status, 'completed');
    assert.equal(historical.llm_provider, null);
    assert.equal(historical.llm_model, null);
    assert.equal(await reviews.claimJob(1), undefined);
  });

  const baseSha = 'a'.repeat(40);
  const headSha = 'b'.repeat(40);
  const { provider } = require('../src/providers');
  provider.getRepository = async id => ({ id, name: id });
  provider.getBranchSha = async (_, branch) => branch === 'main' ? baseSha : headSha;
  const RepoCache = require('../src/services/repoCache');
  RepoCache.prototype.prepareReview = async job => ({
    cwd: '.', baseSha: job.base_sha, headSha: job.head_sha
  });
  const runs = [];
  const ocr = require('../src/services/ocrRunner');
  ocr.run = async options => {
    const { id, model, apiKey } = options.llm;
    runs.push({ id, model, apiKey });
    assert.equal(options.baseSha, baseSha);
    assert.equal(options.headSha, headSha);
    return { exitCode: 0, stdout: '{"summary":{"total_tokens":12}}', stderr: '' };
  };

  const app = express();
  app.use(express.json());
  app.use(cookieParser(), require('../src/auth').loadSession);
  app.use(require('../src/routes/reviews'));
  app.use((err, req, res, next) => res.status(err.status || 500).json({ error: err.message }));
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const endpoint = 'http://127.0.0.1:' + server.address().port;
  const launch = {
    repositoryId: 'org/app', mode: 'branches', baseBranch: 'main', featureBranch: 'topic',
    previewBaseSha: baseSha, previewHeadSha: headSha, baseMergedConfirmed: true
  };
  async function request(path, body, userId = 1) {
    const response = await fetch(endpoint + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: 'ocr_session=session-' + userId },
      body: JSON.stringify(body)
    });
    const text = await response.text();
    assert.doesNotMatch(text, /fake-(anthropic|openai)-key/);
    return { status: response.status, job: JSON.parse(text) };
  }
  const post = (body, path = '/', userId) => request(path, body, userId);

  async function preferences() {
    const { rows } = await pool.query('SELECT preferred_llm_provider FROM users ORDER BY id');
    return rows.map(user => user.preferred_llm_provider);
  }

  function checkModel(job, id, model) {
    assert.equal(job.llm_provider, id);
    assert.equal(job.llm_model, model);
  }

  function checkRun(id, model) {
    assert.deepEqual(runs.at(-1), { id, model, apiKey: 'fake-' + id + '-key' });
  }

  const openai = { ...launch, requestId: randomUUID(), llmProvider: 'openai', expectedLlmModel: 'gpt-5.4' };
  let pendingId;
  await t.test('concurrent POSTs share one durable job even with no dispatcher', async () => {
    const responses = await Promise.all([post(openai), post(openai)]);
    assert.deepEqual(responses.map(r => r.status).sort(), [200, 201]);
    pendingId = responses[0].job.id;
    assert.equal(responses[1].job.id, pendingId);
    for (const { job } of responses) checkModel(job, 'openai', 'gpt-5.4');
    assert.equal((await post({ ...openai, featureBranch: 'other' })).status, 409);
    assert.equal((await post({ ...launch, requestId: openai.requestId, llmProvider: 'anthropic' })).status, 409);
    assert.equal((await post({ ...openai, expectedLlmModel: 'gpt-5.2' })).status, 409);
    assert.deepEqual(await preferences(), ['openai', null]);
    assert.deepEqual(await reviews.dispatchableIds(), [pendingId]);
    const saved = await reviews.getJob(pendingId);
    checkModel(saved, 'openai', 'gpt-5.4');
    assert.match(saved.logs, /confirmed.*Pinned commits/);
    assert.equal(await queue.count(), 0);
  });

  await t.test('reconciliation tolerates failed delivery, repeated passes and a lost message', async () => {
    await assert.rejects(reconcile({ addBulk: async () => { throw new Error('offline'); } }), /offline/);
    await Promise.all([reconcile(queue), reconcile(queue)]);
    assert.equal(await queue.count(), 1);
    assert.deepEqual((await queue.getJob('review-' + pendingId)).data, { reviewJobId: pendingId });
    await queue.remove('review-' + pendingId);
    assert.equal(await queue.count(), 0);
    worker = startWorker(namespace);
    await waitFor(async () => (await reviews.getJob(pendingId)).status, 'completed');
    assert.equal((await reviews.getResult(pendingId)).total_tokens, 12);
    await processReview({ data: { reviewJobId: pendingId } });
    assert.equal(runs.length, 1);
    checkRun('openai', 'gpt-5.4');
    checkModel((await request('/' + pendingId)).job, 'openai', 'gpt-5.4');
    await worker.close();
    worker = null;
  });

  await t.test('launches remember a per-user provider and replays keep the latest preference', async (t) => {
    const inherited = (await post(launch)).job;
    const fallback = (await post(launch, '/', 2)).job;
    checkModel(inherited, 'openai', 'gpt-5.4');
    checkModel(fallback, 'anthropic', 'claude-opus-4-6');
    assert.deepEqual(await preferences(), ['openai', 'anthropic']);

    const selected = (await post({
      ...launch, llmProvider: 'anthropic', expectedLlmModel: 'claude-opus-4-6'
    })).job;
    checkModel(selected, 'anthropic', 'claude-opus-4-6');
    assert.equal((await post(openai)).job.id, pendingId);
    assert.deepEqual(await preferences(), ['anthropic', 'anthropic']);
    // Simulate a concurrent winner between the request lookup and INSERT.
    t.mock.method(reviews, 'getRequestedJob').mock.mockImplementationOnce(async () => null);
    assert.equal((await post(openai)).job.id, pendingId);
    assert.deepEqual(await preferences(), ['anthropic', 'anthropic']);

    for (const job of [inherited, fallback, selected]) {
      await processReview({ data: { reviewJobId: job.id } });
      assert.equal((await reviews.getJob(job.id)).status, 'completed');
      checkRun(job.llm_provider, job.llm_model);
    }
    checkModel((await request('/' + selected.id)).job, 'anthropic', 'claude-opus-4-6');
  });

  await t.test('a recovered attempt uses its saved model after the configured model changes', async () => {
    // Simulate an interrupted job from a deployment where OpenAI used gpt-5.2.
    const { rows: [job] } = await pool.query(`
      INSERT INTO review_jobs (repository_id, user_id, mode, base_branch, feature_branch,
                               base_sha, head_sha, llm_provider, llm_model, status, attempt)
      VALUES (1, 1, 'branches', 'main', 'topic', $1, $2, 'openai', 'gpt-5.2', 'running', 1)
      RETURNING id`, [baseSha, headSha]);
    await processReview({ data: { reviewJobId: job.id } });
    const saved = await reviews.getJob(job.id);
    assert.equal(saved.status, 'completed');
    assert.equal(saved.attempt, 2);
    checkModel(saved, 'openai', 'gpt-5.2');
    checkRun('openai', 'gpt-5.2');
  });

  await t.test('a failed preference update rolls back the launch', async (t) => {
    const requestId = randomUUID();
    await pool.query(`ALTER TABLE users ADD CONSTRAINT test_reject_choice
                      CHECK (preferred_llm_provider <> 'openai')`);
    t.after(() => pool.query('ALTER TABLE users DROP CONSTRAINT test_reject_choice'));
    const response = await post({ ...openai, requestId });
    assert.ok(response.status >= 400);
    assert.equal(await reviews.getRequestedJob(1, requestId), undefined);
    assert.deepEqual(await preferences(), ['anthropic', 'anthropic']);
  });

  await t.test('an expired claim can be recovered, while late writes and duplicate claims are ignored', async () => {
    const { job } = await post(launch);
    const id = job.id;
    const attempts = await Promise.all([reviews.claimJob(id), reviews.claimJob(id)]);
    assert.equal(attempts.filter(Boolean).length, 1);
    assert.equal(await reviews.renewLease(id, 1), true);
    assert.deepEqual(await reviews.dispatchableIds(), []);
    await pool.query("UPDATE review_jobs SET lease_until = now() - interval '1 minute' WHERE id = $1", [id]);
    assert.deepEqual(await reviews.dispatchableIds(), [id]);
    assert.equal(await reviews.claimJob(id), 2);
    assert.equal(await reviews.renewLease(id, 1), false);
    assert.equal(await reviews.finishJob(id, 1, null, { exitCode: 0 }), false);
    assert.equal(await reviews.getResult(id), null);
    // A failing result insert must roll back the status change as well.
    await assert.rejects(reviews.finishJob(id, 2, null, { exitCode: 'bad' }), { code: '22P02' });
    assert.equal((await reviews.getJob(id)).status, 'running');
    assert.equal(await reviews.finishJob(id, 2, 'OCR failed', { exitCode: 1 }), true);
    assert.equal((await reviews.getResult(id)).exit_code, 1);
    assert.equal((await reviews.getJob(id)).status, 'failed');
  });

  await t.test('cancelling before dispatch or during execution cannot be undone by redelivery', async () => {
    for (const running of [false, true]) {
      const { job } = await post(launch);
      if (running) await reviews.claimJob(job.id);
      assert.equal((await post({}, '/' + job.id + '/cancel')).status, 200);
      assert.equal(await reviews.finishJob(job.id, 1, null, { exitCode: 0 }), false);
      assert.equal(await reviews.claimJob(job.id), undefined);
      assert.equal((await reviews.getJob(job.id)).status, 'cancelled');
      assert.equal(await reviews.getResult(job.id), null);
    }
    assert.deepEqual(await reviews.dispatchableIds(), []);
  });

  await t.test('a 0.4.0 job with pinned commits records its default model before OCR', async (t) => {
    const { rows: [job] } = await pool.query(`
      INSERT INTO review_jobs (repository_id, user_id, mode, base_branch, feature_branch, base_sha, head_sha)
      VALUES (1, 1, 'branches', 'main', 'topic', $1, $2) RETURNING *`, [baseSha, headSha]);
    checkModel(job, null, null);
    let atStart;
    const original = ocr.run;
    t.mock.method(ocr, 'run', async options => {
      atStart = await reviews.getJob(job.id);
      return original(options);
    });
    await processReview({ data: { reviewJobId: job.id } });
    assert.equal((await reviews.getJob(job.id)).status, 'completed');
    checkModel(atStart, 'anthropic', 'claude-opus-4-6');
    checkRun('anthropic', 'claude-opus-4-6');
  });

  await t.test('a pre-upgrade job keeps its first checkout across retries', async () => {
    const { rows: [job] } = await pool.query(`
      INSERT INTO review_jobs (repository_id, user_id, mode, base_branch, feature_branch)
        VALUES (1, 1, 'branches', 'main', 'topic') RETURNING id`);
    const attempt = await reviews.claimJob(job.id);
    assert.ok(await reviews.pinLegacyJob(job.id, attempt, baseSha, headSha));
    await pool.query("UPDATE review_jobs SET lease_until = NULL WHERE id = $1", [job.id]);
    await processReview({ data: { reviewJobId: job.id } });
    const saved = await reviews.getJob(job.id);
    assert.equal(saved.base_sha, baseSha);
    assert.equal(saved.head_sha, headSha);
    assert.equal(saved.status, 'completed');
    assert.equal(saved.attempt, 2);
  });

  await t.test('a transient write failure retries the result without repeating OCR', async (t) => {
    const { job } = await post(launch);
    const before = runs.length;
    const write = t.mock.method(reviews, 'finishJob');
    write.mock.mockImplementationOnce(async () => { throw new Error('test connection dropped'); });
    await processReview({ data: { reviewJobId: job.id } });
    assert.equal(write.mock.callCount(), 2);
    assert.equal(runs.length, before + 1);
    assert.equal((await reviews.getJob(job.id)).status, 'completed');
    assert.equal((await reviews.getResult(job.id)).total_tokens, 12);
  });

  await t.test('invalid JSONB content falls back to raw output without repeating OCR', async (t) => {
    const { job } = await post(launch);
    const stdout = JSON.stringify({ message: 'unrepresentable\0character' });
    const run = t.mock.method(ocr, 'run', async () => ({ exitCode: 0, stdout, stderr: '' }));
    await processReview({ data: { reviewJobId: job.id } });
    assert.equal((await reviews.getJob(job.id)).status, 'completed');
    assert.equal((await reviews.getResult(job.id)).raw_stdout, stdout);
    assert.equal(run.mock.callCount(), 1);
  });

  await t.test('a disabled provider never redirects an existing review to the default', async (t) => {
    const body = { ...openai, requestId: randomUUID() };
    const { job } = await post(body);
    const savedKey = process.env.LLM_OPENAI_API_KEY;
    t.after(() => { process.env.LLM_OPENAI_API_KEY = savedKey; });
    process.env.LLM_OPENAI_API_KEY = '';
    const before = runs.length;
    const replay = await post(body);
    assert.equal(replay.status, 200);
    assert.equal(replay.job.id, job.id);
    await processReview({ data: { reviewJobId: job.id } });
    const failed = await reviews.getJob(job.id);
    assert.equal(failed.status, 'failed');
    assert.match(failed.error, /no longer configured/);
    checkModel(failed, 'openai', 'gpt-5.4');
    assert.equal(runs.length, before);
    assert.deepEqual(await preferences(), ['openai', 'anthropic']);
  });

  await t.test('the worker stops after three interrupted attempts', async (t) => {
    const { job } = await post(launch);
    const run = t.mock.method(ocr, 'run', () => assert.fail('Unexpected OCR execution'));
    await pool.query("UPDATE review_jobs SET attempt = 3, status = 'running' WHERE id = $1", [job.id]);
    await processReview({ data: { reviewJobId: job.id } });
    assert.equal((await reviews.getJob(job.id)).status, 'failed');
    assert.equal(run.mock.callCount(), 0);
    assert.deepEqual(await reviews.dispatchableIds(), []);
  });
});
