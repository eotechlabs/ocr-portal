'use strict';

const { spawn } = require('child_process');

const KILL_GRACE_MS = 10 * 1000;

const active = new Set();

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
 * Resolves once the process has ended: { exitCode, signal, stdout, stderr, timedOut }.
 * Rejects only when the process cannot be started.
 */
function runProcess(command, args, { cwd, env, timeoutMs, signal, onStderr = () => {} } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      return resolve({ exitCode: null, signal: null, stdout: '', stderr: '', timedOut: false });
    }

    const child = spawn(command, args, {
      cwd,
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    active.add(child);

    let stdout = '';
    let stderr = '';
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

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      const text = chunk.toString();
      stderr += text;
      onStderr(text);
    });
    child.on('error', (err) => {
      cleanup();
      reject(err);
    });
    child.on('close', (exitCode, exitSignal) => {
      cleanup();
      resolve({ exitCode, signal: exitSignal, stdout, stderr, timedOut });
    });
  });
}

/** Detached groups outlive the server unless they are stopped explicitly. */
function killAll() {
  for (const child of active) killGroup(child, 'SIGTERM');
}

module.exports = { runProcess, killAll };
