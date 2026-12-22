'use strict';

const ALLOWED_NAMES = new Set([
  'PATH', 'HOME', 'USER', 'SHELL', 'LANG', 'TZ', 'TMPDIR',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS'
]);
const ALLOWED_PREFIXES = ['OCR_', 'ANTHROPIC_', 'OTEL_', 'LC_'];

/**
 * Environment for the OCR CLI. OCR runs an LLM agent over untrusted repository
 * content, so it must not see portal secrets (Git, database, Slack, admin).
 */
function ocrEnv() {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) =>
        ALLOWED_NAMES.has(name.toUpperCase()) || ALLOWED_PREFIXES.some((p) => name.startsWith(p))
    )
  );
}

module.exports = { ocrEnv };
