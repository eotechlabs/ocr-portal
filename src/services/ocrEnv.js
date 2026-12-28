'use strict';

const { mkdtemp, rm } = require('fs/promises');
const os = require('os');
const path = require('path');

const ALLOWED_NAMES = new Set([
  'PATH', 'USER', 'SHELL', 'LANG', 'TZ', 'TMPDIR',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS'
]);

function childEnv(allow) {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    ALLOWED_NAMES.has(name.toUpperCase()) || name.startsWith('LC_') || allow(name)
  ));
}

// Git receives credentials separately through a host-scoped extraHeader.
function gitEnv() {
  return childEnv((name) =>
    ['HOME', 'XDG_CONFIG_HOME', 'SSH_AUTH_SOCK'].includes(name) ||
    (name.startsWith('GIT_') && name !== 'GIT_TOKEN')
  );
}

// Never inherit provider credentials or legacy model settings. Only a review
// gets the explicitly selected provider's configuration, never --version.
function ocrEnv(llm) {
  const env = childEnv((name) =>
    name.startsWith('OTEL_') ||
    (name.startsWith('OCR_') && !/^OCR_(LLM_|USE_ANTHROPIC|ANTHROPIC_|OPENAI_)/i.test(name))
  );
  if (!llm) return env;
  const anthropic = llm.id === 'anthropic';
  env.OCR_LLM_URL = llm.url;
  env.OCR_LLM_PROTOCOL = anthropic ? 'anthropic' : 'openai';
  if (!anthropic) {
    const url = new URL(llm.url);
    // Astra needs Responses for OCR's function tools. Migrate the original
    // OpenAI endpoint only, never reinterpret a custom gateway's chat route.
    if (url.origin === 'https://api.openai.com' && /^\/v1\/chat\/completions\/?$/.test(url.pathname)
        && /^gpt-6(?:\.\d+)?-astra(?:-|$)/.test(llm.model)) {
      url.pathname = '/v1/responses';
      env.OCR_LLM_URL = url.href;
    }
    if (/\/responses\/?$/.test(url.pathname)) env.OCR_LLM_PROTOCOL = 'openai-responses';
  }
  env.OCR_LLM_MODEL = llm.model;
  env.OCR_LLM_TOKEN = llm.apiKey;
  env.OCR_USE_ANTHROPIC = String(anthropic);
  if (anthropic) env.OCR_LLM_AUTH_HEADER = llm.authHeader || 'x-api-key';
  return env;
}

// A user's ~/.opencodereview/config.json takes precedence over environment
// settings. Give every CLI invocation an empty, private home directory.
async function withOcrEnv(llm, run) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'ocr-home-'));
  try {
    return await run({ ...ocrEnv(llm), HOME: home, OCR_HOME: path.join(home, '.opencodereview') });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

module.exports = { gitEnv, withOcrEnv };
