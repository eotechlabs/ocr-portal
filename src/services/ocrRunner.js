'use strict';

const config = require('../config');
const { withOcrEnv } = require('./ocrEnv');
const { readOcrFailure } = require('./ocrFailure');
const { runProcess } = require('./processRunner');

// A credential echoed by the CLI can span two stderr chunks. Keep a bounded
// line prefix with enough lookahead to redact before trimming the log entry.
function progressLogger(onLog, redact, keyLength) {
  let pending = '';
  return (chunk) => {
    const text = pending + chunk;
    const end = Math.max(text.lastIndexOf('\n'), text.lastIndexOf('\r')) + 1;
    pending = text.slice(end, end + 2000 + keyLength);
    if (!end) return;
    const line = redact(text.slice(0, end)).trim();
    if (line) onLog(`[ocr] ${line.slice(0, 2000)}`);
  };
}

/**
 * OcrRunner isolates all interaction with the Alibaba Open Code Review CLI.
 * It is the only review engine in the MVP; no plugin system exists yet.
 *
 * The worker resolves the selected model and API key for each invocation.
 */
class OcrRunner {
  /**
   * Run `ocr review --from <base SHA> --to <head SHA> --format json`
   * inside the repository directory.
   */
  async run({ cwd, baseSha, headSha, llm, signal, onLog = () => {} }) {
    if (!['anthropic', 'openai'].includes(llm?.id) || !llm.model || !llm.url || !llm.apiKey) {
      throw new Error('Missing or invalid review model configuration');
    }
    const redact = (text) => text.replaceAll(llm.apiKey, '[REDACTED]');
    const onStderr = progressLogger(onLog, redact, llm.apiKey.length);
    const args = [
      'review',
      '--from', baseSha,
      '--to', headSha,
      '--format', 'json',
      '--audience', 'agent' // Human progress can include raw provider errors.
    ];

    onLog(`OCR started: ocr ${args.join(' ')}`);

    let result;
    try {
      result = await withOcrEnv(llm, async (env) => {
        const output = await runProcess('ocr', args, {
          cwd, env, timeoutMs: config.timeouts.ocrMs, signal, onStderr
        });
        if (output.exitCode && !output.timedOut && !signal?.aborted) {
          output.failureReason = await readOcrFailure(env.OCR_HOME);
        }
        return output;
      });
      onStderr('\n'); // Flush any unterminated final line.
    } catch (err) {
      throw new Error(`Failed to start OCR CLI: ${redact(err.message)}`);
    }

    onLog(
      `OCR finished with exit code ${result.exitCode}` +
        `${result.signal ? ` (signal ${result.signal})` : ''}`
    );
    return { ...result, stdout: redact(result.stdout), stderr: redact(result.stderr) };
  }

  /**
   * Try to extract token usage from parsed OCR output.
   *
   * OCR (`ocr review --format json`) reports tokens in the `summary` object:
   *   { "summary": { "total_tokens": N, "input_tokens": N, "output_tokens": N, ... } }
   * (see cmd/opencodereview/output.go in alibaba/open-code-review).
   * Other common locations are checked as a fallback.
   *
   * Returns { inputTokens, outputTokens, totalTokens } or null.
   */
  parseTokenUsage(parsed) {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;

    const candidates = [
      parsed.summary, parsed.usage, parsed.token_usage, parsed.tokenUsage,
      parsed.tokens, parsed.meta?.usage, parsed.stats?.usage
    ];

    const toInt = (v) => {
      const n = Number(v);
      return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
    };

    for (const usage of candidates) {
      if (!usage || typeof usage !== 'object') continue;
      const inputTokens = toInt(
        usage.input_tokens ?? usage.prompt_tokens ?? usage.inputTokens ?? usage.promptTokens ?? usage.input
      );
      const outputTokens = toInt(
        usage.output_tokens ?? usage.completion_tokens ?? usage.outputTokens ?? usage.completionTokens ?? usage.output
      );
      let totalTokens = toInt(usage.total_tokens ?? usage.totalTokens ?? usage.total);
      if (inputTokens == null && outputTokens == null && totalTokens == null) continue;

      totalTokens ??= (inputTokens ?? 0) + (outputTokens ?? 0);
      return { inputTokens, outputTokens, totalTokens };
    }
    return null;
  }

  /** Try to extract the JSON document from OCR stdout. */
  parseOutput(stdout) {
    const text = (stdout || '').trim();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      // Fall back to the first JSON object/array embedded in the output
      const match = text.match(/[\[{][\s\S]*[\]}]/);
      if (match) {
        try {
          return JSON.parse(match[0]);
        } catch {
          return null;
        }
      }
      return null;
    }
  }
}

module.exports = new OcrRunner();
