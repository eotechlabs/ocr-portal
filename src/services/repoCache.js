'use strict';

const fs = require('fs');
const path = require('path');
const { stripVTControlCharacters } = require('util');
const config = require('../config');
const { isCommitSha } = require('../providers/validate');
const { gitEnv } = require('./ocrEnv');
const { runProcess } = require('./processRunner');

const PREVIEW_BYTES = 256 * 1024;
const PREVIEW_LINES = 3000;

// The HTTP routes and worker have separate RepoCache instances in one process.
// Queue operations per directory so they cannot race over clone, refs or index.
const locks = new Map();
async function withRepoLock(dir, signal, task) {
  signal?.throwIfAborted();
  const previous = locks.get(dir) || Promise.resolve();
  let onAbort;
  const operation = previous.then(() => {
    if (onAbort) signal.removeEventListener('abort', onAbort);
    signal?.throwIfAborted();
    return task();
  });
  const release = () => {
    if (locks.get(dir) === tail) locks.delete(dir);
  };
  const tail = operation.then(release, release);
  locks.set(dir, tail);
  if (!signal) return operation;
  // Stop waiting immediately on cancellation, without letting the next job
  // enter before the current owner has finished cleaning up.
  const cancelled = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  return Promise.race([operation, cancelled]);
}

/**
 * Pass credentials to a single git command as a header scoped to the Git host.
 * Environment-based config is neither written to .git/config nor visible in argv.
 */
function authEnv({ username, password }) {
  if (!password) return {};
  const basic = Buffer.from(`${username}:${password}`).toString('base64');
  const index = Number(process.env.GIT_CONFIG_COUNT) || 0;
  return {
    GIT_CONFIG_COUNT: String(index + 1),
    [`GIT_CONFIG_KEY_${index}`]: `http.${config.git.host.replace(/\/+$/, '')}/.extraHeader`,
    [`GIT_CONFIG_VALUE_${index}`]: `Authorization: Basic ${basic}`
  };
}

async function git(args, { cwd, signal, credentials, allowMissing = false } = {}) {
  const { exitCode, stdout, stderr, stdoutTruncated, timedOut } = await runProcess('git', args, {
    cwd,
    env: { ...gitEnv(), LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', ...(credentials && authEnv(credentials)) },
    maxOutputBytes: PREVIEW_BYTES,
    timeoutMs: config.timeouts.gitMs,
    signal
  });
  if (signal?.aborted) throw new Error(`git ${args[0]} aborted`);
  if (timedOut) {
    throw new Error(`git ${args[0]} timed out after ${config.timeouts.gitMs / 60000} min`);
  }
  if (exitCode !== 0 && !(allowMissing && exitCode === 1)) {
    // Strip credentials that may leak through git error messages
    const safe = (stderr || `exit code ${exitCode}`).replace(/\/\/[^@\s]+@/g, '//***@');
    throw Object.assign(new Error(`git ${args[0]} failed: ${safe.slice(0, 1000)}`), { exitCode });
  }
  return { stdout, stderr, stdoutTruncated };
}

async function resolveCommit(ref, { cwd, signal }) {
  const { stdout } = await git(
    ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`],
    { cwd, signal, allowMissing: true }
  );
  return stdout.trim();
}

// A PR ref can advance while queued. Fetching it brings its history into the
// cache, but only the exact saved commit is eligible for checkout.
async function ensureCommit(sha, requestRef, options, log) {
  if ((await resolveCommit(sha, options)) === sha) return;
  if (requestRef) {
    try {
      await git(['fetch', '--no-tags', 'origin', requestRef], options);
    } catch (err) {
      if (!err.exitCode) throw err; // Do not retry cancellation, timeout or spawn errors.
      log(`Could not fetch ${requestRef}, trying the pinned SHA directly`);
    }
    if ((await resolveCommit(sha, options)) === sha) return;
  }
  try {
    await git(['fetch', '--no-tags', 'origin', sha], options);
  } catch (err) {
    throw new Error(`Cannot fetch pinned commit ${sha}: ${err.message}`);
  }
  if ((await resolveCommit(sha, options)) !== sha) {
    throw new Error(`Pinned commit ${sha} is unavailable`);
  }
}

// Git prints the complete C-locale shortstat before the patch, so the counts
// stay exact even when the output capture stops retaining patch bytes.
async function previewDiff(cwd, baseSha, headSha, signal) {
  const mergeBase = await git(['merge-base', baseSha, headSha], { cwd, signal, allowMissing: true });
  const mergeBaseSha = mergeBase.stdout.trim();
  if (!isCommitSha(mergeBaseSha)) {
    throw Object.assign(new Error('The review commits have no common ancestor'), { status: 409 });
  }
  const { stdout, stdoutTruncated } = await git([
    '-c', 'core.quotePath=false', 'diff', '--no-color', '--no-ext-diff', '--no-textconv',
    '--shortstat', '--patch', mergeBaseSha, headSha, '--'
  ], { cwd, signal });
  if (!stdout) {
    return { mergeBaseSha, fileCount: 0, additions: 0, deletions: 0, patch: '', truncated: false };
  }
  const headerEnd = stdout.indexOf('\n');
  const stats = stdout.slice(0, headerEnd);
  const fileCount = Number.parseInt(stats, 10);
  if (!Number.isInteger(fileCount)) throw new Error('Could not read Git diff statistics');
  const additions = Number(stats.match(/(\d+) insertion/)?.[1] || 0);
  const deletions = Number(stats.match(/(\d+) deletion/)?.[1] || 0);
  const patch = stripVTControlCharacters(stdout.slice(headerEnd + 1).replace(/^\n/, ''));
  let end = 0;
  for (let line = 0; line < PREVIEW_LINES; line++) {
    end = patch.indexOf('\n', end) + 1;
    if (!end) break;
  }
  const truncated = stdoutTruncated || (end > 0 && end < patch.length);
  return { mergeBaseSha, fileCount, additions, deletions, patch: end ? patch.slice(0, end) : patch, truncated };
}

/**
 * Repository cache under REPOS_CACHE_DIR (/data/repos/<provider>/<owner>/<repo>).
 * Clones on first use, fetches on subsequent runs. Never re-clones an existing repo.
 */
class RepoCache {
  constructor(provider) {
    this.provider = provider;
  }

  repoDir(repoName) {
    const root = path.resolve(config.reposCacheDir, this.provider.name);
    const dir = path.resolve(root, repoName);
    if (!dir.startsWith(root + path.sep)) throw new Error('Invalid repository name');
    return dir;
  }

  /**
   * Ensure the repository exists locally and is up to date.
   * Returns the local repository path.
   */
  async ensure(repoName, { log = () => {}, signal, preview = false } = {}) {
    const dir = this.repoDir(repoName);
    const cloneUrl = this.provider.cloneUrl(repoName);
    const credentials = this.provider.gitCredentials();

    if (fs.existsSync(path.join(dir, '.git'))) {
      log(`Repository cache hit: ${dir}, fetching updates`);
      // Only a worker checkout needs the index. A preview never touches it,
      // even when an OCR process is already using the working tree.
      if (!preview) fs.rmSync(path.join(dir, '.git', 'index.lock'), { force: true });
      // Also strips the token that older versions stored in the remote URL
      await git(['remote', 'set-url', 'origin', cloneUrl], { cwd: dir, signal });
      if (!preview) {
        await git(['fetch', '--prune', 'origin'], { cwd: dir, signal, credentials });
        log('Fetch completed');
      }
    } else {
      log(`Repository cache miss, cloning into ${dir}`);
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      // Clone aside and rename, so an interrupted clone never looks like a cache hit
      const tmpDir = fs.mkdtempSync(`${dir}.cloning-`);
      try {
        await git(['clone', '--no-checkout', cloneUrl, tmpDir], { signal, credentials });
        fs.renameSync(tmpDir, dir);
      } catch (err) {
        fs.rmSync(tmpDir, { recursive: true, force: true });
        throw err;
      }
      log('Clone completed');
    }
    return dir;
  }

  async resolveReview(job, { log = () => {}, signal, preview = false } = {}) {
    const cwd = this.repoDir(job.repository_name);
    const options = { cwd, signal, credentials: this.provider.gitCredentials() };
    const requestRef = job.mode === 'pr' ? this.provider.pullRequestRef(job.pr_number) : null;
    let { base_sha: baseSha, head_sha: headSha } = job;

    if (!preview && baseSha == null && headSha == null) {
      // Only pre-migration jobs may resolve moving refs at execution time.
      log('Legacy job without pinned commits, resolving current revisions');
      baseSha = await resolveCommit(`refs/remotes/origin/${job.base_branch}`, options);
      if (requestRef) await git(['fetch', '--no-tags', 'origin', requestRef], options);
      headSha = await resolveCommit(
        requestRef ? 'FETCH_HEAD' : `refs/remotes/origin/${job.feature_branch}`, options
      );
    }
    if (!isCommitSha(baseSha) || !isCommitSha(headSha)) {
      throw new Error('Review requires two valid commit SHAs');
    }
    // Warm previews only fetch refs whose pinned commits are missing.
    const branchRef = (name) => preview ? `refs/heads/${name}` : null;
    await ensureCommit(baseSha, branchRef(job.base_branch), options, log);
    await ensureCommit(headSha, requestRef || branchRef(job.feature_branch), options, log);
    return { baseSha, headSha };
  }

  async checkoutReview(job, { log = () => {}, signal } = {}) {
    const cwd = this.repoDir(job.repository_name);
    const { baseSha, headSha } = await this.resolveReview(job, { log, signal });
    await git(['checkout', '--detach', headSha], { cwd, signal });
    if ((await resolveCommit('HEAD', { cwd, signal })) !== headSha) {
      throw new Error(`Checked out HEAD does not match pinned commit ${headSha}`);
    }
    log(`Checked out commit ${headSha}`);
    return { baseSha, headSha };
  }

  async prepareReview(job, { log, signal } = {}) {
    return withRepoLock(this.repoDir(job.repository_name), signal, async () => {
      const cwd = await this.ensure(job.repository_name, { log, signal });
      const { baseSha, headSha } = await this.checkoutReview(job, { log, signal });
      return { cwd, baseSha, headSha };
    });
  }

  async preview(job, { signal } = {}) {
    return withRepoLock(this.repoDir(job.repository_name), signal, async () => {
      const cwd = await this.ensure(job.repository_name, { signal, preview: true });
      const { baseSha, headSha } = await this.resolveReview(job, { signal, preview: true });
      return previewDiff(cwd, baseSha, headSha, signal);
    });
  }
}

module.exports = RepoCache;
