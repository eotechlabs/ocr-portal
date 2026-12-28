'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

process.env.DATABASE_URL = 'postgresql://unused';
const config = require('../src/config');
const ocr = require('../src/services/ocrRunner');
const { buildSuggestions } = require('../src/services/suggestionDiff');

const baseSha = 'a'.repeat(40);
const headSha = 'b'.repeat(40);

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
  process.env = {
    PATH: cwd, OCR_LLM_TOKEN: 'test-llm', GIT_TOKEN: 'test-git',
    DATABASE_URL: 'postgresql://unused', SLACK_BOT_TOKEN: 'test-slack',
    APP_SECRET: 'test-secret', ADMIN_PASSWORD: 'test-password'
  };
  config.timeouts.ocrMs = timeoutMs;
  return { cwd, baseSha, headSha };
}

test('OCR gets pinned SHAs, runs inside the checkout and receives only its own credentials', async (t) => {
  const options = fakeOcr(t, `
    console.log(JSON.stringify({
      args: process.argv.slice(2), cwd: process.cwd(),
      token: process.env.OCR_LLM_TOKEN, keys: Object.keys(process.env)
    }));
    console.error('progress');
  `);
  const logs = [];
  const result = await ocr.run({ ...options, onLog: (message) => logs.push(message) });
  assert.equal(result.exitCode, 0);
  assert.equal(result.stderr.trim(), 'progress');
  assert.ok(logs.includes('[ocr] progress'));
  assert.doesNotMatch(logs.join('\n'), /test-llm/);
  const { args, cwd, token, keys } = JSON.parse(result.stdout);
  assert.deepEqual(args, ['review', '--from', baseSha, '--to', headSha, '--format', 'json']);
  assert.equal(cwd, fs.realpathSync(options.cwd));
  assert.equal(token, 'test-llm');
  for (const key of ['GIT_TOKEN', 'DATABASE_URL', 'SLACK_BOT_TOKEN', 'APP_SECRET', 'ADMIN_PASSWORD']) {
    assert.ok(!keys.includes(key), key);
  }
});

const slowOcr = "console.error('ready'); setTimeout(() => {}, 4000);";

test('OCR timeout stops the process and sets timedOut', async (t) => {
  const result = await ocr.run(fakeOcr(t, slowOcr, 200));
  assert.equal(result.timedOut, true);
  assert.equal(result.signal, 'SIGTERM');
});

test('cancelling a running OCR process is distinct from a timeout', async (t) => {
  const controller = new AbortController();
  const result = await ocr.run({
    ...fakeOcr(t, slowOcr),
    signal: controller.signal,
    onLog: (line) => { if (line === '[ocr] ready') controller.abort(); }
  });
  assert.equal(result.timedOut, false);
  assert.equal(result.signal, 'SIGTERM');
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
