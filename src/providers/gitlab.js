'use strict';

const { badRequest, assertPrNumber } = require('./validate');

/** Case-insensitive substring match across any of the given fields. */
function matches(search, ...fields) {
  if (!search) return true;
  const q = search.toLowerCase();
  return fields.some((f) => String(f ?? '').toLowerCase().includes(q));
}

function assertRepoId(repoId) {
  if (!/^\d+$/.test(String(repoId))) throw badRequest('Invalid repository id');
}

/**
 * GitLab / self-hosted GitLab API client.
 * Repository ids are numeric GitLab project ids.
 */
class GitLabProvider {
  constructor({ host, token }) {
    this.host = host.replace(/\/+$/, '');
    this.token = token;
    this.apiBase = `${this.host}/api/v4`;
  }

  get name() {
    return 'gitlab';
  }

  async request(path) {
    const res = await fetch(`${this.apiBase}${path}`, {
      headers: { 'PRIVATE-TOKEN': this.token }
    });
    if (!res.ok) {
      const body = await res.text();
      throw new Error(`GitLab API ${res.status} for ${path}: ${body.slice(0, 300)}`);
    }
    return res.json();
  }

  // Projects and branches use GitLab's native `search` parameter.
  async listRepositories(search) {
    const projects = await this.request(
      '/projects?membership=true&per_page=100&order_by=last_activity_at&simple=true' +
        (search ? `&search=${encodeURIComponent(search)}` : '')
    );
    return projects.map((p) => ({
      id: String(p.id),
      name: p.path_with_namespace,
      defaultBranch: p.default_branch,
      private: p.visibility !== 'public'
    }));
  }

  /** Canonical id and name as reported by GitLab. */
  async getRepository(repoId) {
    assertRepoId(repoId);
    const project = await this.request(`/projects/${repoId}`);
    return { id: String(project.id), name: project.path_with_namespace };
  }

  async listBranches(repoId, search) {
    assertRepoId(repoId);
    const branches = await this.request(
      `/projects/${encodeURIComponent(repoId)}/repository/branches?per_page=100` +
        (search ? `&search=${encodeURIComponent(search)}` : '')
    );
    return branches.map((b) => ({ name: b.name }));
  }

  // GitLab's MR `search` only covers title/description, so filter locally
  // to also match iid and branch names.
  async listPullRequests(repoId, search) {
    assertRepoId(repoId);
    const mrs = await this.request(
      `/projects/${encodeURIComponent(repoId)}/merge_requests?state=opened&per_page=100`
    );
    return mrs
      .filter((mr) => matches(search, mr.iid, mr.title, mr.source_branch, mr.target_branch))
      .map((mr) => ({
        number: mr.iid,
        title: mr.title,
        sourceBranch: mr.source_branch,
        targetBranch: mr.target_branch,
        author: mr.author?.username
      }));
  }

  async getPullRequest(repoId, number) {
    assertRepoId(repoId);
    assertPrNumber(number);
    const mr = await this.request(
      `/projects/${encodeURIComponent(repoId)}/merge_requests/${number}`
    );
    return {
      number: mr.iid,
      title: mr.title,
      sourceBranch: mr.source_branch,
      targetBranch: mr.target_branch
    };
  }

  cloneUrl(repoName) {
    return `${this.host}/${repoName}.git`;
  }

  /** Credentials for git over HTTP; kept out of the clone URL so git never stores them. */
  gitCredentials() {
    return { username: 'oauth2', password: this.token };
  }
}

module.exports = GitLabProvider;
