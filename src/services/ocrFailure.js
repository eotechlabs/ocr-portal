'use strict';

const { open, readdir } = require('node:fs/promises');
const path = require('node:path');

// Session records can contain source code, endpoint URLs and API key fragments.
// Only report recognized identifiers, never the provider's raw error message.
const SAFE_CODES = new Set([
  'invalid_request_error', 'unsupported_parameter', 'unsupported_value', 'context_length_exceeded',
  'invalid_api_key', 'authentication_error', 'permission_error', 'insufficient_permissions',
  'model_not_found', 'not_found_error', 'rate_limit_error', 'rate_limit_exceeded',
  'insufficient_quota', 'credit_balance_exhausted', 'organization_spend_limit_exceeded',
  'project_spend_limit_exceeded', 'api_key_spend_limit_exceeded', 'organization_usage_limit_exceeded',
  'overloaded_error', 'server_error', 'api_error'
]);

function describeError(error) {
  const match = /^POST "[^"]+": ([45]\d\d)\b/.exec(error);
  if (!match) return null;
  const parts = [`HTTP ${match[1]}`];
  try {
    const body = JSON.parse(error.slice(error.indexOf('{')));
    const { code, type, param } = body.error || body;
    const reason = [code, type].find(value => SAFE_CODES.has(value));
    if (reason) parts.push(reason);
    if (['reasoning_effort', 'reasoning.effort', 'model', 'tools', 'max_completion_tokens',
      'max_output_tokens', 'temperature'].includes(param)) parts.push(`parameter ${param}`);
  } catch {
    // Non-JSON gateway error. The HTTP status alone is still useful.
  }
  return parts.join(', ');
}

// One private OCR home per invocation. Inspect only the tail of the session
// before cleanup, and keep the original CLI failure if diagnostics are missing.
async function readOcrFailure(ocrHome) {
  try {
    const sessions = path.join(ocrHome, 'sessions');
    for (const dir of await readdir(sessions, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      const repo = path.join(sessions, dir.name);
      for (const file of await readdir(repo, { withFileTypes: true })) {
        if (!file.isFile() || !file.name.endsWith('.jsonl')) continue;
        const handle = await open(path.join(repo, file.name), 'r');
        try {
          const { size } = await handle.stat();
          const tail = Buffer.alloc(Math.min(size, 256 * 1024));
          await handle.read(tail, 0, tail.length, size - tail.length);
          for (const line of tail.toString().split('\n').reverse()) {
            if (!line.includes('"llm_error"')) continue;
            let record;
            try { record = JSON.parse(line); } catch { continue; }
            if (record?.type !== 'llm_error' || record.taskType !== 'main_task') continue;
            const reason = describeError(record.error);
            if (reason) return reason;
          }
        } finally {
          await handle.close();
        }
      }
    }
  } catch {
    // Diagnostics are optional.
  }
  return null;
}

module.exports = { readOcrFailure };
