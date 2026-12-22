'use strict';

const config = require('../config');
const { ocrEnv } = require('./ocrEnv');
const { runProcess } = require('./processRunner');

/**
 * OcrRunner isolates all interaction with the Alibaba Open Code Review CLI.
 * It is the only review engine in the MVP; no plugin system exists yet.
 *
 * LLM configuration (OCR_LLM_URL, OCR_LLM_TOKEN, OCR_LLM_MODEL,
 * OCR_USE_ANTHROPIC, OCR_LLM_AUTH_HEADER) is passed through environment
 * variables only and never persisted.
 */
class OcrRunner {
  /**
   * Run `ocr review --from origin/<base> --to <feature> --format json`
   * inside the repository directory.
   */
  async run({ cwd, baseBranch, featureBranch, signal, onLog = () => {} }) {
    const args = [
      'review',
      '--from', `origin/${baseBranch}`,
      '--to', featureBranch,
      '--format', 'json'
    ];

    onLog(`OCR started: ocr ${args.join(' ')}`);

    let result;
    try {
      result = await runProcess('ocr', args, {
        cwd,
        env: ocrEnv(),
        timeoutMs: config.timeouts.ocrMs,
        signal,
        onStderr: (text) => {
          const line = text.trim();
          if (line) onLog(`[ocr] ${line.slice(0, 2000)}`);
        }
      });
    } catch (err) {
      throw new Error(`Failed to start OCR CLI: ${err.message}`);
    }

    onLog(
      `OCR finished with exit code ${result.exitCode}` +
        `${result.signal ? ` (signal ${result.signal})` : ''}`
    );
    return result;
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

    const usage =
      parsed.summary ||
      parsed.usage ||
      parsed.token_usage ||
      parsed.tokenUsage ||
      parsed.tokens ||
      parsed.meta?.usage ||
      parsed.stats?.usage;
    if (!usage || typeof usage !== 'object') return null;

    const toInt = (v) => {
      const n = Number(v);
      return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
    };

    const inputTokens = toInt(
      usage.input_tokens ?? usage.prompt_tokens ?? usage.inputTokens ?? usage.promptTokens ?? usage.input
    );
    const outputTokens = toInt(
      usage.output_tokens ?? usage.completion_tokens ?? usage.outputTokens ?? usage.completionTokens ?? usage.output
    );
    let totalTokens = toInt(usage.total_tokens ?? usage.totalTokens ?? usage.total);
    if (totalTokens == null && (inputTokens != null || outputTokens != null)) {
      totalTokens = (inputTokens || 0) + (outputTokens || 0);
    }

    if (inputTokens == null && outputTokens == null && totalTokens == null) return null;
    return { inputTokens, outputTokens, totalTokens };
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
