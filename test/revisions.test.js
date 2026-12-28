'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { test } = require('node:test');

process.env.DATABASE_URL = 'postgresql://unused';
process.env.GIT_CONFIG_GLOBAL = os.devNull;
process.env.GIT_CONFIG_NOSYSTEM = '1';

const config = require('../src/config');
const GitHub = require('../src/providers/github');
const GitLab = require('../src/providers/gitlab');
const RepoCache = require('../src/services/repoCache');

const host = 'https://example.invalid';
const baseSha = 'a'.repeat(40);
const headSha = 'b'.repeat(40);

test('GitHub pins the PR head even when both branches are called main', async () => {
  const provider = new GitHub({ host });
  provider.request = async (url) => {
    if (url === '/repos/org/app/branches/fix%2Flogin') {
      return { name: 'fix/login', commit: { sha: headSha } };
    }
    assert.equal(url, '/repos/org/app/pulls/42');
    return {
      number: 42, title: 'Fix',
      base: { ref: 'main', sha: baseSha },
      head: { ref: 'main', sha: headSha, repo: { full_name: 'dev/app' } }
    };
  };
  assert.equal(await provider.getBranchSha('org/app', 'fix/login'), headSha);
  const pr = await provider.getPullRequest('org/app', 42);
  assert.equal(pr.sourceRepository, 'dev/app');
  assert.equal(pr.baseSha, baseSha);
  assert.equal(pr.headSha, headSha);
});

test('GitLab uses the target branch tip and can review a private fork via its MR', async () => {
  const provider = new GitLab({ host });
  provider.request = async (url) => {
    if (url === '/projects/2') throw new Error('Forbidden');
    if (url === '/projects/1/repository/branches/release%2F1') {
      return { name: 'release/1', commit: { id: baseSha } };
    }
    assert.equal(url, '/projects/1/merge_requests/42');
    return {
      iid: 42, target_branch: 'release/1', source_branch: 'topic', source_project_id: 2,
      sha: headSha, diff_refs: { base_sha: 'c'.repeat(40) }
    };
  };
  const mr = await provider.getPullRequest('1', 42, 'org/app');
  assert.equal(mr.baseSha, baseSha);
  assert.equal(mr.headSha, headSha);
  assert.equal(mr.sourceRepository, 'GitLab project #2');
});

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function commit(cwd, name) {
  fs.writeFileSync(path.join(cwd, name), name);
  git(cwd, 'add', name);
  git(cwd, 'commit', '-m', name);
  return git(cwd, 'rev-parse', 'HEAD');
}

for (const [Provider, ref] of [[GitHub, 'refs/pull/42/head'], [GitLab, 'refs/merge-requests/42/head']]) {
  const provider = new Provider({ host });
  test(`${provider.name}: pinned, moved, missing and legacy revisions`, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-revisions-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const origin = path.join(root, 'origin');
    const fork = path.join(root, 'fork');
    const repoName = 'org/app';
    const oldCacheDir = config.reposCacheDir;
    config.reposCacheDir = path.join(root, 'cache');
    t.after(() => { config.reposCacheDir = oldCacheDir; });
    git(root, 'init', '-b', 'main', origin);
    const base = commit(origin, 'base');
    git(root, 'clone', origin, fork);
    git(fork, 'switch', '-c', 'topic');
    const head = commit(fork, 'fork-only');
    const newerHead = commit(fork, 'later-push');
    git(origin, 'fetch', fork, `topic:${ref}`);
    git(origin, 'switch', '-c', 'topic');
    const other = commit(origin, 'upstream-only');
    git(origin, 'switch', 'main');
    const newerBase = commit(origin, 'new-base');

    // file:// ensures Git only clones advertised branches, without copying loose objects.
    provider.cloneUrl = () => pathToFileURL(origin).href;
    const cache = new RepoCache(provider);
    const cwd = await cache.ensure(repoName);
    const job = {
      repository_name: repoName, mode: 'pr', pr_number: 42,
      base_branch: 'main', feature_branch: 'topic', base_sha: base, head_sha: head
    };
    assert.throws(() => git(cwd, 'cat-file', '-e', head));
    const preview = await cache.preview({ ...job, base_sha: newerBase });
    assert.equal(preview.mergeBaseSha, base);
    assert.equal(preview.fileCount, 1);
    assert.equal(preview.additions, 1);
    assert.equal(preview.deletions, 0);
    assert.equal(preview.truncated, false);
    assert.match(preview.patch, /^diff --git a\/fork-only b\/fork-only/);
    assert.doesNotMatch(preview.patch, /later-push|upstream-only|new-base/);
    assert.equal(git(cwd, 'rev-parse', 'HEAD'), newerBase);
    assert.deepEqual(await cache.checkoutReview(job), { baseSha: base, headSha: head });
    assert.equal(git(cwd, 'rev-parse', 'HEAD'), head);
    assert.equal(git(cwd, 'diff', '--name-only', base, 'HEAD'), 'fork-only');

    git(origin, 'switch', 'topic');
    const current = commit(origin, 'another-push');
    await cache.ensure(repoName);
    const branches = { ...job, mode: 'branches', pr_number: null, head_sha: other };
    assert.deepEqual(await cache.checkoutReview(branches), { baseSha: base, headSha: other });
    assert.equal(git(cwd, 'rev-parse', 'HEAD'), other);

    const legacy = { base_sha: null, head_sha: null };
    await assert.rejects(cache.preview({ ...job, ...legacy }), /valid commit/);
    assert.deepEqual(await cache.checkoutReview({ ...branches, ...legacy }),
      { baseSha: newerBase, headSha: current });
    assert.deepEqual(await cache.checkoutReview({ ...job, ...legacy }),
      { baseSha: newerBase, headSha: newerHead });
    await assert.rejects(cache.checkoutReview({ ...job, head_sha: null }), /valid commit/);
    await assert.rejects(cache.checkoutReview({ ...job, head_sha: 'f'.repeat(40) }), /pinned commit/i);
    assert.equal(git(cwd, 'rev-parse', 'HEAD'), newerHead);
  });
}

function previewFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-preview-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const oldCacheDir = config.reposCacheDir;
  config.reposCacheDir = path.join(root, 'cache');
  t.after(() => { config.reposCacheDir = oldCacheDir; });
  const origin = path.join(root, 'origin');
  git(root, 'init', '-b', 'main', origin);
  const base = commit(origin, 'base');
  git(origin, 'switch', '-c', 'topic');
  const provider = new GitHub({ host });
  provider.cloneUrl = () => pathToFileURL(origin).href;
  const job = {
    repository_name: 'org/app', mode: 'branches', base_branch: 'main', feature_branch: 'topic',
    base_sha: base
  };
  return { origin, provider, job };
}

test('previews share the worker cache without touching its checkout or index', async (t) => {
  const { origin, provider, job } = previewFixture(t);
  const base = job.base_sha;
  const head = commit(origin, 'first');
  job.head_sha = head;
  git(origin, 'switch', 'main');
  const previewer = new RepoCache(provider);
  const worker = new RepoCache(provider);
  const [preview, prepared] = await Promise.all([
    previewer.preview(job),
    worker.prepareReview(job)
  ]);
  const cwd = worker.repoDir(job.repository_name);
  assert.deepEqual(prepared, { cwd, baseSha: base, headSha: head });
  assert.equal(preview.fileCount, 1);
  assert.equal(git(cwd, 'rev-parse', 'HEAD'), head);
  assert.equal(fs.readFileSync(path.join(cwd, 'first'), 'utf8'), 'first');

  const indexLock = path.join(cwd, '.git', 'index.lock');
  fs.writeFileSync(indexLock, 'in use');
  git(origin, 'switch', 'topic');
  git(origin, 'rm', 'first');
  fs.writeFileSync(path.join(origin, 'данные.txt'), 'текст\n\x1b[31mпример\x1b[0m\n');
  fs.writeFileSync(path.join(origin, 'binary'), Buffer.from([0, 1, 2]));
  git(origin, 'add', '.');
  git(origin, 'commit', '-m', 'new content');
  const pinned = git(origin, 'rev-parse', 'HEAD');
  commit(origin, 'extra');
  const moved = await previewer.preview({ ...job, base_sha: head, head_sha: pinned });
  assert.equal(moved.fileCount, 3);
  assert.equal(moved.additions, 2);
  assert.equal(moved.deletions, 1);
  assert.match(moved.patch, /данные\.txt/);
  assert.match(moved.patch, /\+пример/);
  assert.doesNotMatch(moved.patch, /\x1b|extra/);
  assert.equal(fs.readFileSync(indexLock, 'utf8'), 'in use');
  assert.equal(git(cwd, 'rev-parse', 'HEAD'), head);
  assert.equal(fs.readFileSync(path.join(cwd, 'first'), 'utf8'), 'first');

  git(origin, 'switch', '--orphan', 'unrelated');
  const unrelated = commit(origin, 'unrelated');
  await assert.rejects(previewer.preview({ ...job, feature_branch: 'unrelated', head_sha: unrelated }),
    { status: 409 });
  assert.deepEqual(await previewer.preview({ ...job, head_sha: base }), {
    mergeBaseSha: base, fileCount: 0, additions: 0, deletions: 0, patch: '', truncated: false
  });
});

test('a cancelled waiter does not unlock the repository for the next preview', async (t) => {
  const { provider, job } = previewFixture(t);
  const owner = new RepoCache(provider);
  const waiter = new RepoCache(provider);
  const next = new RepoCache(provider);
  const events = [];
  let release;
  owner.ensure = () => new Promise((resolve) => {
    events.push('owner');
    release = resolve;
  });
  owner.checkoutReview = () => ({ baseSha, headSha });
  waiter.ensure = () => events.push('cancelled');
  next.ensure = () => {
    events.push('next');
    throw new Error('test complete');
  };
  const controller = new AbortController();
  const running = owner.prepareReview(job);
  const cancelled = waiter.preview(job, { signal: controller.signal });
  const queued = assert.rejects(next.preview(job), /test complete/);
  controller.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  assert.deepEqual(events, ['owner']);
  release();
  await Promise.all([running, queued]);
  assert.deepEqual(events, ['owner', 'next']);
});

test('preview limits output at UTF-8 and line boundaries but counts all files and lines', async (t) => {
  const { origin, provider, job } = previewFixture(t);
  const cache = new RepoCache(provider);
  fs.writeFileSync(path.join(origin, 'large'), '🪐'.repeat(100000) + '\n');
  git(origin, 'add', 'large');
  const head = commit(origin, 'tail');
  const preview = await cache.preview({ ...job, head_sha: head });
  assert.equal(preview.fileCount, 2);
  assert.equal(preview.additions, 2);
  assert.ok(preview.truncated);
  assert.ok(Buffer.byteLength(preview.patch) <= 256 * 1024);
  assert.match(preview.patch, /🪐$/u);
  assert.doesNotMatch(preview.patch, /\uFFFD/);

  fs.writeFileSync(path.join(origin, 'large'), 'short\n'.repeat(5000));
  git(origin, 'commit', '-am', 'many lines');
  const current = git(origin, 'rev-parse', 'HEAD');
  const many = await cache.preview({ ...job, head_sha: current });
  assert.equal(many.fileCount, 2);
  assert.equal(many.additions, 5001);
  assert.ok(many.truncated);
  assert.equal(many.patch.match(/\n/g).length, 3000);
});
