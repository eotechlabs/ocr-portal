'use strict';

const { spawn } = require('child_process');
const { StringDecoder } = require('string_decoder');

const KILL_GRACE_MS = 10 * 1000;

const active = new Set();

// Drain the pipe even when the caller only wants a bounded prefix. Do not
// flush an incomplete UTF-8 sequence at the byte limit.
function capture(stream, maxBytes, onText) {
  const result = { text: '', truncated: false };
  let remaining = maxBytes;
  stream.setEncoding('utf8');
  stream.on('data', (text) => {
    if (result.truncated) return;
    if (Number.isFinite(remaining)) {
      const size = Buffer.byteLength(text);
      if (size > remaining) {
        text = new StringDecoder('utf8').write(Buffer.from(text).subarray(0, remaining));
        result.truncated = true;
      }
      remaining -= size;
    }
    result.text += text;
    if (text) onText?.(text);
  });
  return result;
}

/** Signal the whole process group, so children of CLI wrappers are stopped too. */
function killGroup(child, sig) {
  try {
    process.kill(-child.pid, sig);
  } catch {
    // The group has already exited
  }
}

/**
 * Run a command in its own process group.
 * On abort or timeout the group gets SIGTERM, then SIGKILL after a grace period.
 * maxOutputBytes limits each output stream independently (unlimited by default).
 * Rejects only when the process cannot be started.
 */
function runProcess(command, args, { cwd, env, timeoutMs, signal, onStderr, maxOutputBytes = Infinity } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      return resolve({
        exitCode: null, signal: null, stdout: '', stderr: '', timedOut: false, stdoutTruncated: false
      });
    }

    const child = spawn(command, args, {
      cwd,
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    active.add(child);

    const stdout = capture(child.stdout, maxOutputBytes);
    const stderr = capture(child.stderr, maxOutputBytes, onStderr);
    let timedOut = false;
    let killTimer = null;

    const stop = () => {
      if (killTimer) return;
      killGroup(child, 'SIGTERM');
      killTimer = setTimeout(() => killGroup(child, 'SIGKILL'), KILL_GRACE_MS);
    };
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs);
    signal?.addEventListener('abort', stop, { once: true });

    const cleanup = () => {
      clearTimeout(timeoutTimer);
      clearTimeout(killTimer);
      signal?.removeEventListener('abort', stop);
      active.delete(child);
    };

    child.on('error', (err) => {
      cleanup();
      reject(err);
    });
    child.on('close', (exitCode, exitSignal) => {
      cleanup();
      resolve({
        exitCode, signal: exitSignal, timedOut,
        stdout: stdout.text, stderr: stderr.text, stdoutTruncated: stdout.truncated
      });
    });
  });
}

/** Detached groups outlive the server unless they are stopped explicitly. */
function killAll() {
  for (const child of active) killGroup(child, 'SIGTERM');
}

module.exports = { runProcess, killAll };
