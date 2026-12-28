'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

process.env.DATABASE_URL = 'postgresql://unused';
const config = require('../src/config');
const ocr = require('../src/services/ocrRunner');
const RepoCache = require('../src/services/repoCache');
const { getVersions } = require('../src/services/versionInfo');
const { buildSuggestions } = require('../src/services/suggestionDiff');

const baseSha = 'a'.repeat(40);
const headSha = 'b'.repeat(40);
const anthropic = {
  id: 'anthropic', model: 'claude-test', apiKey: 'test-anthropic-key',
  url: 'https://anthropic.example.invalid/v1/messages'
};
const openai = {
  id: 'openai', model: 'gpt-test', apiKey: 'test-openai-key',
  url: 'https://openai.example.invalid/v1/chat/completions', authHeader: 'ignored'
};

function fakeOcr(t, script, timeoutMs = 5000) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-cli-'));
  const env = process.env;
  const oldTimeout = config.timeouts.ocrMs;
  t.after(() => {
    process.env = env;
    config.timeouts.ocrMs = oldTimeout;
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  // Only the stub and this Node executable can be found on PATH.
  fs.symlinkSync(process.execPath, path.join(cwd, 'node'));
  fs.writeFileSync(path.join(cwd, 'ocr'), '#!/usr/bin/env node\n' + script, { mode: 0o755 });
  const home = path.join(cwd, 'portal-home');
  fs.mkdirSync(path.join(home, '.opencodereview'), { recursive: true });
  fs.writeFileSync(path.join(home, '.opencodereview', 'config.json'), '{"model":"wrong"}');
  process.env = {
    PATH: cwd, HOME: home, TMPDIR: cwd, HTTPS_PROXY: 'http://proxy.invalid',
    OCR_LLM_TOKEN: 'legacy', OCR_LLM_MODEL: 'legacy', OCR_LLM_URL: 'legacy',
    OCR_LLM_AUTH_HEADER: 'legacy', OCR_LLM_EXTRA: 'legacy', OCR_USE_ANTHROPIC: 'legacy',
    OCR_OPENAI_API_KEY: 'legacy', OCR_ANTHROPIC_API_KEY: 'legacy',
    LLM_DEFAULT: 'legacy', LLM_OPENAI_API_KEY: openai.apiKey, LLM_ANTHROPIC_API_KEY: anthropic.apiKey,
    ANTHROPIC_API_KEY: 'legacy', ANTHROPIC_BASE_URL: 'legacy', OPENAI_API_KEY: 'legacy',
    OCR_HOME: home, OCR_LLM_PROTOCOL: 'legacy',
    OCR_LOG_LEVEL: 'warn', OTEL_SERVICE_NAME: 'ocr', GIT_TOKEN: 'test-git',
    DATABASE_URL: 'postgresql://unused', SLACK_BOT_TOKEN: 'test-slack',
    APP_SECRET: 'test-secret', ADMIN_PASSWORD: 'test-password'
  };
  config.timeouts.ocrMs = timeoutMs;
  return { cwd, baseSha, headSha, llm: anthropic };
}

test('concurrent OCR runs use the selected provider and a fresh home per invocation', async (t) => {
  const options = fakeOcr(t, `
    const fs = require('node:fs');
    const path = require('node:path');
    const env = process.env;
    const settings = path.join(env.HOME, '.opencodereview', 'config.json');
    if (fs.existsSync(settings)) throw new Error('inherited configuration');
    fs.mkdirSync(path.dirname(settings), { recursive: true });
    fs.writeFileSync(settings, '{}');
    console.log(JSON.stringify({
      args: process.argv.slice(2), cwd: process.cwd(), env,
      correctKey: env.OCR_LLM_TOKEN === (env.OCR_USE_ANTHROPIC === 'true'
        ? 'test-anthropic-key' : 'test-openai-key')
    }));
    console.error('progress');
  `);
  const providers = [anthropic, openai, { ...anthropic, authHeader: 'authorization' }];
  const results = await Promise.all(providers.map(llm => ocr.run({ ...options, llm })));
  const homes = new Set();
  for (const [index, result] of results.entries()) {
    const llm = providers[index];
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stderr.trim(), 'progress');
    assert.doesNotMatch(result.stdout, /legacy|test-anthropic-key|test-openai-key/);
    const { args, cwd, env, correctKey } = JSON.parse(result.stdout);
    assert.deepEqual(args, ['review', '--from', baseSha, '--to', headSha, '--format', 'json', '--audience', 'agent']);
    assert.equal(cwd, fs.realpathSync(options.cwd));
    assert.ok(correctKey);
    assert.equal(env.OCR_LLM_TOKEN, '[REDACTED]');
    assert.equal(env.OCR_LLM_URL, llm.url);
    assert.equal(env.OCR_LLM_PROTOCOL, llm.id);
    assert.equal(env.OCR_HOME, path.join(env.HOME, '.opencodereview'));
    assert.equal(env.OCR_LLM_MODEL, llm.model);
    assert.equal(env.OCR_USE_ANTHROPIC, String(llm.id === 'anthropic'));
    assert.equal(env.OCR_LLM_AUTH_HEADER, llm.id === 'anthropic' ? llm.authHeader || 'x-api-key' : undefined);
    assert.equal(env.OCR_LOG_LEVEL, 'warn');
    assert.equal(env.OTEL_SERVICE_NAME, 'ocr');
    assert.equal(env.HTTPS_PROXY, 'http://proxy.invalid');
    for (const key of ['GIT_TOKEN', 'DATABASE_URL', 'SLACK_BOT_TOKEN', 'APP_SECRET', 'ADMIN_PASSWORD']) {
      assert.ok(!(key in env), key);
    }
    homes.add(env.HOME);
    assert.equal(fs.existsSync(env.HOME), false);
  }
  assert.equal(homes.size, providers.length);
  assert.equal(process.env.OCR_LLM_TOKEN, 'legacy');
  assert.ok(fs.existsSync(path.join(process.env.HOME, '.opencodereview', 'config.json')));
});

test('Astra uses Responses on OpenAI while custom endpoints retain their protocol', async (t) => {
  const options = fakeOcr(t, `
    const {OCR_LLM_URL: url, OCR_LLM_PROTOCOL: protocol, OCR_LLM_MODEL: model} = process.env;
    console.log(JSON.stringify({url, protocol, model}));
  `);
  const astra = 'gpt-6.3-astra';
  const oldUrl = 'https://api.openai.com/v1/chat/completions';
  const newUrl = 'https://api.openai.com/v1/responses';
  const gateway = 'https://proxy.invalid/v1/responses';
  for (const [model, url, target, protocol] of [
    [astra, oldUrl, newUrl, 'openai-responses'],
    [astra, newUrl, newUrl, 'openai-responses'],
    ['gpt-5.4', oldUrl, oldUrl, 'openai'],
    [astra, openai.url, openai.url, 'openai'],
    [astra, gateway, gateway, 'openai-responses']
  ]) {
    const result = await ocr.run({ ...options, llm: { ...openai, url, model } });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { url: target, protocol, model });
  }
});

test('failed reviews report safe HTTP metadata before private OCR sessions are deleted', async (t) => {
  const options = fakeOcr(t, `
    const fs = require('node:fs');
    const path = require('node:path');
    const repo = path.join(process.env.OCR_HOME, 'sessions', 'repo');
    fs.mkdirSync(repo, {recursive:true});
    const message = 'private source and ' + process.env.OCR_LLM_TOKEN;
    const error = 'POST "https://private.invalid": 400 Bad Request ' +
      JSON.stringify({message, type:'invalid_request_error', code:'secret-code', param:'reasoning_effort'});
    const records = [
      {type:'llm_request', messages:[message.repeat(10000)]},
      {type:'llm_error', taskType:'main_task', error},
      {type:'llm_error', taskType:'plan_task', error:'POST "private": 401 Unauthorized'}
    ];
    fs.writeFileSync(path.join(repo, 'run.jsonl'), records.map(r => JSON.stringify(r)).join('\\n') + '\\n{');
    console.error('review failed');
    process.exitCode = 1;
  `);
  const logs = [];
  const result = await ocr.run({ ...options, llm: openai, onLog: msg => logs.push(msg) });
  assert.equal(result.exitCode, 1);
  assert.equal(result.failureReason, 'HTTP 400, invalid_request_error, parameter reasoning_effort');
  assert.doesNotMatch(JSON.stringify({ result, logs }), /secret-code|private|test-openai-key/);
  assert.ok(!fs.readdirSync(options.cwd).some(name => name.startsWith('ocr-home-')));
});

test('logs and CLI output redact credentials even across stderr chunks', async (t) => {
  const options = fakeOcr(t, `
    const key = process.env.OCR_LLM_TOKEN;
    process.stderr.write('token=' + key.slice(0, 7));
    setTimeout(() => {
      console.error(key.slice(7));
      process.stderr.write('retry ' + key);
      console.log(JSON.stringify({ message: key + ' and ' + key }));
      process.exitCode = 1;
    }, 20);
  `);
  const logs = [];
  const result = await ocr.run({ ...options, onLog: (message) => logs.push(message) });
  assert.equal(result.exitCode, 1);
  assert.equal(result.failureReason, null);
  assert.equal(result.stderr, 'token=[REDACTED]\nretry [REDACTED]');
  assert.equal(JSON.parse(result.stdout).message, '[REDACTED] and [REDACTED]');
  assert.ok(logs.includes('[ocr] token=[REDACTED]'));
  assert.ok(logs.includes('[ocr] retry [REDACTED]'));
  assert.doesNotMatch(logs.join('\n'), /test-an|thropic-key/);
});

test('version lookup and Git inherit no model configuration or portal credentials', async (t) => {
  const { cwd } = fakeOcr(t, `
    const fs = require('node:fs');
    const path = require('node:path');
    const version = process.argv[2] === '--version';
    fs.writeFileSync(path.join(process.env.PATH, version ? 'version.json' : 'git.json'),
      JSON.stringify(process.env));
    if (version) console.log('ocr v1.2.3');
  `);
  fs.symlinkSync(path.join(cwd, 'ocr'), path.join(cwd, 'git'));
  const oldCacheDir = config.reposCacheDir;
  config.reposCacheDir = path.join(cwd, 'cache');
  t.after(() => { config.reposCacheDir = oldCacheDir; });
  const cache = new RepoCache({
    name: 'github', cloneUrl: () => 'https://git.example.invalid/org/app',
    gitCredentials: () => ({ username: 'test', password: 'test-git' })
  });
  await cache.ensure('org/app');
  assert.equal((await getVersions()).ocr, 'v1.2.3');
  for (const file of ['git.json', 'version.json']) {
    const env = JSON.parse(fs.readFileSync(path.join(cwd, file), 'utf8'));
    assert.equal(env.HTTPS_PROXY, 'http://proxy.invalid');
    assert.doesNotMatch(Object.keys(env).join(' '),
      /LLM_|ANTHROPIC|OPENAI_|GIT_TOKEN|DATABASE_URL|SLACK_|APP_SECRET|ADMIN_PASSWORD/);
    if (file === 'version.json') {
      assert.equal(fs.existsSync(env.HOME), false);
      assert.equal(env.GIT_CONFIG_VALUE_0, undefined);
    } else {
      assert.match(env.GIT_CONFIG_VALUE_0, /^Authorization: Basic /);
    }
  }
});

test('missing provider settings never fall back to inherited credentials, spawn failures clean up', async (t) => {
  const options = fakeOcr(t, 'process.exit(1);');
  await assert.rejects(ocr.run({ ...options, llm: undefined }), /model configuration/);
  await assert.rejects(ocr.run({ ...options, llm: { ...openai, apiKey: '' } }), /model configuration/);
  process.env.PATH = path.join(options.cwd, 'missing');
  await assert.rejects(ocr.run(options), /Failed to start OCR CLI/);
  assert.ok(!fs.readdirSync(options.cwd).some(name => name.startsWith('ocr-home-')));
});

const slowOcr = "console.error('ready'); setTimeout(() => {}, 4000);";

test('OCR timeout stops the process and sets timedOut', async (t) => {
  const options = fakeOcr(t, slowOcr, 200);
  const result = await ocr.run(options);
  assert.equal(result.timedOut, true);
  assert.equal(result.signal, 'SIGTERM');
  assert.ok(!fs.readdirSync(options.cwd).some(name => name.startsWith('ocr-home-')));
});

test('cancelling a running OCR process is distinct from a timeout', async (t) => {
  const controller = new AbortController();
  const options = fakeOcr(t, slowOcr);
  const result = await ocr.run({
    ...options,
    signal: controller.signal,
    onLog: (line) => { if (line === '[ocr] ready') controller.abort(); }
  });
  assert.equal(result.timedOut, false);
  assert.equal(result.signal, 'SIGTERM');
  assert.ok(!fs.readdirSync(options.cwd).some(name => name.startsWith('ocr-home-')));
});

test('OCR suggestions preserve finding indexes and line ranges in mixed output', () => {
  const json = JSON.stringify({
    summary: { input_tokens: 0, output_tokens: 3, total_tokens: 3 },
    comments: [
      { content: 'No patch' },
      { path: 'a.js', start_line: 2, end_line: 3, existing_code: 'old', suggestion_code: 'new' },
      { existing_code: 'same', suggestion_code: 'same' }
    ]
  });
  const parsed = ocr.parseOutput('Starting review\n' + json + '\nDone');
  assert.deepEqual(ocr.parseTokenUsage(parsed), { inputTokens: 0, outputTokens: 3, totalTokens: 3 });
  const suggestions = buildSuggestions({ parsed });
  assert.equal(suggestions.length, 1);
  assert.equal(suggestions[0].findingIndex, 1);
  assert.equal(suggestions[0].location, 'a.js:2-3');
  assert.equal(suggestions[0].diff, '--- a/a.js\n+++ b/a.js\n@@ -1,1 +1,1 @@\n-old\n+new');
});

test('missing token counts in summary fall back to usage when available', () => {
  assert.equal(ocr.parseTokenUsage({ summary: { input_tokens: 'unknown' } }), null);
  const usage = { prompt_tokens: 5, completion_tokens: 2 };
  assert.deepEqual(ocr.parseTokenUsage({ summary: { findings: 3 }, usage }),
    { inputTokens: 5, outputTokens: 2, totalTokens: 7 });
});

test('plain text suggestions are recovered when JSON parsing fails', () => {
  const rawStdout = 'EXISTING CODE:\nbefore\nSUGGESTION CODE:\nafter';
  const parsed = ocr.parseOutput(rawStdout);
  assert.equal(parsed, null);
  const [suggestion] = buildSuggestions({ parsed, rawStdout });
  assert.equal(suggestion.findingIndex, null);
  assert.match(suggestion.diff, /\n-before\n\+after$/);
  assert.equal(buildSuggestions({ parsed, rawStdout: 'no patch' }), null);
});
