'use strict';

const fs = require('fs');
const path = require('path');
const config = require('../config');
const { runProcess } = require('./processRunner');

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

async function git(args, { cwd, signal, credentials } = {}) {
  const { exitCode, stdout, stderr, timedOut } = await runProcess('git', args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...(credentials && authEnv(credentials)) },
    timeoutMs: config.timeouts.gitMs,
    signal
  });
  if (signal?.aborted) throw new Error(`git ${args[0]} aborted`);
  if (timedOut) {
    throw new Error(`git ${args[0]} timed out after ${config.timeouts.gitMs / 60000} min`);
  }
  if (exitCode !== 0) {
    // Strip credentials that may leak through git error messages
    const safe = (stderr || `exit code ${exitCode}`).replace(/\/\/[^@\s]+@/g, '//***@');
    throw new Error(`git ${args[0]} failed: ${safe.slice(0, 1000)}`);
  }
  return { stdout, stderr };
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
  async ensure(repoName, { log = () => {}, signal } = {}) {
    const dir = this.repoDir(repoName);
    const cloneUrl = this.provider.cloneUrl(repoName);
    const credentials = this.provider.gitCredentials();

    if (fs.existsSync(path.join(dir, '.git'))) {
      log(`Repository cache hit: ${dir}, fetching updates`);
      // A killed git may leave this behind; only one job uses the cache at a time
      fs.rmSync(path.join(dir, '.git', 'index.lock'), { force: true });
      // Also strips the token that older versions stored in the remote URL
      await git(['remote', 'set-url', 'origin', cloneUrl], { cwd: dir, signal });
      await git(['fetch', '--prune', 'origin'], { cwd: dir, signal, credentials });
      log('Fetch completed');
    } else {
      log(`Repository cache miss, cloning into ${dir}`);
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      // Clone aside and rename, so an interrupted clone never looks like a cache hit
      const tmpDir = `${dir}.cloning`;
      fs.rmSync(tmpDir, { recursive: true, force: true });
      await git(['clone', cloneUrl, tmpDir], { signal, credentials });
      fs.renameSync(tmpDir, dir);
      log('Clone completed');
    }
    return dir;
  }

  /**
   * Check out a local branch tracking origin/<branch> so OCR can diff
   * against the working tree state described in the spec.
   */
  async checkoutBranch(repoName, branch, { log = () => {}, signal } = {}) {
    const dir = this.repoDir(repoName);
    await git(['checkout', '-B', branch, `origin/${branch}`], { cwd: dir, signal });
    log(`Checked out branch ${branch}`);
    return dir;
  }
}

module.exports = RepoCache;
