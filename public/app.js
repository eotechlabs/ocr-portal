'use strict';

/* ===== API helpers ===== */

async function api(path, options = {}) {
  const res = await fetch(`/api${path}`, {
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    ...options
  });
  if (res.status === 401 && location.hash !== '#/login') {
    state.user = null;
    navigate('#/login');
    throw new Error('Not authenticated');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw Object.assign(new Error(data.error || `Request failed (${res.status})`), {
      status: res.status, code: data.code
    });
  }
  return data;
}

const state = { user: null, pollTimer: null, versions: null, dashboardPage: 1, page: null };

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])
  );
}

// European format: DD/MM/YYYY, 24-hour time (e.g. 11/06/2026, 17:19:21)
function fmtDate(d) {
  return d ? new Date(d).toLocaleString('en-GB') : '—';
}

function fmtTokens(input, output, total) {
  if (input == null && output == null && total == null) return 'N/A';
  const n = (v) => Number(v).toLocaleString('en-GB');
  const parts = [];
  if (input != null) parts.push(`${n(input)} in`);
  if (output != null) parts.push(`${n(output)} out`);
  if (total != null) parts.push(`${n(total)} total`);
  return parts.join(' / ');
}

function providerLabel({ name, model }) {
  return `${name} (${model})`;
}

// Historical reviews keep their original model even when a provider is reconfigured.
function renderJobProvider({ llm_provider: id, llm_model: model }, compact = false) {
  if (!id || !model) return '—';
  const name = id === 'anthropic' ? 'Anthropic' : id === 'openai' ? 'OpenAI' : id;
  return compact
    ? `${esc(name)}<div class="muted provider-model">${esc(model)}</div>`
    : esc(providerLabel({ name, model }));
}

function badge(status) {
  return `<span class="badge ${esc(status)}">${esc(status)}</span>`;
}

function navigate(hash) {
  if (location.hash === hash) render();
  else location.hash = hash;
}

/* ===== Layout ===== */

function versionLine(label, value) {
  return `<div><span class="version-label">${esc(label)}</span> ${esc(value ?? 'N/A')}</div>`;
}

function layout(active, content) {
  const isAdmin = state.user?.role === 'admin';
  const isViewer = state.user?.role === 'viewer';
  const link = (href, label, key) =>
    `<a class="nav-link ${active === key ? 'active' : ''}" href="${href}">${label}</a>`;
  return `
    <div class="layout">
      <nav class="sidebar">
        <div class="brand">AI <span>Review</span> Hub</div>
        ${link('#/', 'Dashboard', 'dashboard')}
        ${isViewer ? '' : link('#/new', 'New Review', 'new')}
        ${isAdmin ? link('#/admin', 'Administration', 'admin') : ''}
        <div class="spacer"></div>
        <div class="user-box">
          ${esc(state.user?.email || '')}<br/>
          <span class="muted">role: ${esc(state.user?.role || '')}</span>
          <button class="secondary" id="logout-btn">Sign out</button>
        </div>
        <div class="version-box">
          ${versionLine('ocr-portal', state.versions?.portal)}
          ${versionLine('open-code-review', state.versions?.ocr)}
        </div>
      </nav>
      <main class="content"><div class="content-inner">${content}</div></main>
    </div>`;
}

function bindLogout() {
  document.getElementById('logout-btn')?.addEventListener('click', async () => {
    await api('/auth/logout', { method: 'POST' });
    state.user = null;
    state.versions = null;
    navigate('#/login');
  });
}

async function loadVersions() {
  if (!state.user || state.versions) return;
  try {
    state.versions = await api('/auth/version');
  } catch {
    state.versions = { portal: null, ocr: null };
  }
}

/* ===== Pages ===== */

function renderLogin() {
  // The first unauthenticated load renders twice; keep the form the browser may have autofilled
  if (document.getElementById('login-form')) return;

  document.getElementById('app').innerHTML = `
    <div class="login-wrap">
      <div class="login-box panel">
        <h1>AI <span>Review</span> Hub</h1>
        <form id="login-form" method="post" action="/">
          <label for="email">Email</label>
          <input type="email" id="email" name="email" autocomplete="username" required />
          <label for="password">Password</label>
          <input type="password" id="password" name="password" autocomplete="current-password" required />
          <button type="submit">Sign in</button>
          <div class="error-msg" id="login-error"></div>
        </form>
      </div>
    </div>`;

  document.getElementById('login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('login-error');
    errEl.textContent = '';
    try {
      state.user = await api('/auth/login', {
        method: 'POST',
        body: JSON.stringify({
          email: document.getElementById('email').value,
          password: document.getElementById('password').value
        })
      });
      navigate('#/');
    } catch (err) {
      errEl.textContent = err.message;
    }
  });
}

async function renderDashboard(page = state.dashboardPage || 1) {
  const { signal } = state.page;
  const app = document.getElementById('app');
  app.innerHTML = layout('dashboard', '<h1>Dashboard</h1><div class="muted">Loading…</div>');
  bindLogout();

  state.dashboardPage = page;
  let data;
  try {
    data = await api(`/reviews?page=${page}`, { signal });
  } catch (err) {
    if (signal.aborted) return;
    app.innerHTML = layout('dashboard', `<h1>Dashboard</h1><div class="panel error-msg">${esc(err.message)}</div>`);
    bindLogout();
    return;
  }
  if (signal.aborted) return;
  const jobs = data.items || [];
  const stats = data.stats || {};
  const totalPages = Math.max(1, Math.ceil((data.total || 0) / (data.limit || 1)));

  const rows = jobs
    .map(
      (j) => `
      <tr class="clickable" data-id="${j.id}">
        <td>#${j.id}</td>
        <td>${esc(j.repository_name)}</td>
        <td>${
          j.mode === 'pr'
            ? `PR #${j.pr_number}`
            : `${esc(j.base_branch)} → ${esc(j.feature_branch)}`
        }</td>
        <td>${badge(j.status)}</td>
        <td>${renderJobProvider(j, true)}</td>
        <td>${esc(j.user_email)}</td>
        <td>${fmtDate(j.created_at)}</td>
        <td>${j.duration_seconds != null ? j.duration_seconds + 's' : '—'}</td>
        <td>${j.total_tokens != null ? Number(j.total_tokens).toLocaleString('en-GB') : 'N/A'}</td>
      </tr>`
    )
    .join('');

  const pagination =
    data.total > 0
      ? `<div class="pagination">
           <button class="secondary" id="page-prev" ${data.page <= 1 ? 'disabled' : ''}>Previous</button>
           <span class="page-info">Page ${data.page} of ${totalPages}</span>
           <button class="secondary" id="page-next" ${data.page >= totalPages ? 'disabled' : ''}>Next</button>
         </div>`
      : '';

  app.innerHTML = layout(
    'dashboard',
    `<h1>Dashboard</h1>
     <div class="stats">
       <div class="stat"><div class="num">${stats.total ?? 0}</div><div class="label">Total</div></div>
       <div class="stat"><div class="num">${stats.active ?? 0}</div><div class="label">Active</div></div>
       <div class="stat"><div class="num">${stats.completed ?? 0}</div><div class="label">Completed</div></div>
       <div class="stat"><div class="num">${stats.failed ?? 0}</div><div class="label">Failed</div></div>
     </div>
     <div class="panel">
       <h2 style="margin-top:0">Reviews</h2>
       ${
         data.total
           ? `<div class="reviews-table">
                <table>
                  <thead><tr><th>ID</th><th>Repository</th><th>Diff</th><th>Status</th><th>Provider</th><th>User</th><th>Created</th><th>Duration</th><th>Tokens</th></tr></thead>
                  <tbody>${rows}</tbody>
                </table>
              </div>
              ${pagination}`
           : '<div class="empty">No reviews yet. Create your first one!</div>'
       }
     </div>`
  );
  bindLogout();
  app.querySelectorAll('tr.clickable').forEach((tr) =>
    tr.addEventListener('click', () => navigate(`#/review/${tr.dataset.id}`))
  );
  document.getElementById('page-prev')?.addEventListener('click', () => renderDashboard(data.page - 1));
  document.getElementById('page-next')?.addEventListener('click', () => renderDashboard(data.page + 1));
}

/**
 * Searchable combobox: a text input with a server-filtered dropdown.
 * loadOptions(search, signal) must return [{ value, label, data? }].
 */
function createCombobox(root, { placeholder, emptyText, loadOptions, onSelect }) {
  root.classList.add('combobox');
  root.innerHTML = `
    <input id="${root.id}-input" type="text" autocomplete="off" spellcheck="false" placeholder="${esc(placeholder || '')}" />
    <div class="combo-list" style="display:none"></div>`;
  const input = root.querySelector('input');
  const list = root.querySelector('.combo-list');

  let selected = null;
  let options = [];
  let debounceTimer = null;
  let search = null;
  let activeIdx = -1;

  const isOpen = () => list.style.display !== 'none';
  const open = () => { list.style.display = ''; };
  function close() {
    clearTimeout(debounceTimer);
    search?.abort();
    list.style.display = 'none';
    activeIdx = -1;
  }
  state.page.signal.addEventListener('abort', close, { once: true });

  function renderList() {
    activeIdx = -1;
    if (!options.length) {
      list.innerHTML = `<div class="combo-empty">${esc(emptyText || 'No matches')}</div>`;
      return;
    }
    list.innerHTML = options
      .slice(0, 200)
      .map((o, i) => `<div class="combo-item" data-i="${i}">${esc(o.label)}</div>`)
      .join('');
  }

  async function fetchOptions(query) {
    search?.abort();
    search = new AbortController();
    const { signal } = search;
    list.innerHTML = '<div class="combo-empty">Loading…</div>';
    open();
    try {
      const result = await loadOptions(query, signal);
      if (signal.aborted) return;
      options = result;
      renderList();
    } catch (err) {
      if (signal.aborted) return;
      options = [];
      list.innerHTML = `<div class="combo-empty error-msg" style="margin:0">${esc(err.message)}</div>`;
    }
  }

  function choose(option) {
    selected = option;
    input.value = option.label;
    close();
    onSelect?.(option);
  }

  input.addEventListener('focus', () => {
    // Show the unfiltered list when re-opening on an existing selection
    const q = input.value.trim();
    fetchOptions(selected && q === selected.label ? '' : q);
  });

  input.addEventListener('input', () => {
    if (selected) {
      selected = null;
      onSelect?.(null);
    }
    close();
    debounceTimer = setTimeout(() => fetchOptions(input.value.trim()), 250);
  });

  input.addEventListener('keydown', (e) => {
    const items = list.querySelectorAll('.combo-item');
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!isOpen() || !items.length) return;
      e.preventDefault();
      activeIdx =
        e.key === 'ArrowDown'
          ? Math.min(activeIdx + 1, items.length - 1)
          : Math.max(activeIdx - 1, 0);
      items.forEach((el, i) => el.classList.toggle('active', i === activeIdx));
      items[activeIdx].scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter') {
      if (isOpen() && activeIdx >= 0 && options[activeIdx]) {
        e.preventDefault();
        choose(options[activeIdx]);
      }
    } else if (e.key === 'Escape') {
      close();
    }
  });

  // The list selects on mousedown and prevents focus leaving the input.
  input.addEventListener('blur', close);

  list.addEventListener('mousedown', (e) => {
    const item = e.target.closest('.combo-item');
    if (!item) return;
    e.preventDefault();
    choose(options[parseInt(item.dataset.i, 10)]);
  });

  return {
    getSelected: () => selected,
    setSelected(option) {
      selected = option;
      input.value = option ? option.label : '';
      close();
    },
    setDisabled(disabled) {
      input.disabled = disabled;
      root.classList.toggle('disabled', disabled);
      if (disabled) close();
    },
    reset() {
      selected = null;
      options = [];
      input.value = '';
      close();
    }
  };
}

function sourceBranchLabel(pr, repo) {
  if (pr.sourceRepository && pr.sourceRepository !== repo.label) {
    return `${pr.sourceRepository}:${pr.sourceBranch}`;
  }
  if (pr.sourceProjectId != null && String(pr.sourceProjectId) !== String(repo.value)) {
    return `GitLab project #${pr.sourceProjectId}:${pr.sourceBranch}`;
  }
  return pr.sourceBranch;
}

// randomUUID requires a secure context. getRandomValues also works on HTTP intranets.
function reviewRequestId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return Array.from(bytes, (b, i) =>
    ([4, 6, 8, 10].includes(i) ? '-' : '') + b.toString(16).padStart(2, '0')
  ).join('');
}

function renderDiffPreview(diff, feature) {
  const { baseBranch, baseSha, headSha, mergeBaseSha, fileCount, additions, deletions } = diff;
  const diverged = mergeBaseSha && mergeBaseSha !== baseSha;
  return `
    <div class="preview-header">
      <h2>Diff preview</h2>
      <span>${esc(fileCount)} ${fileCount === 1 ? 'file' : 'files'} changed</span>
      <span class="additions">+${esc(additions)}</span>
      <span class="deletions">−${esc(deletions)}</span>
    </div>
    <div class="preview-commits">
      <span class="muted">Base</span><code>${esc(baseBranch)}</code><code class="commit-sha">${esc(baseSha)}</code>
      <span class="muted">Head</span><code>${esc(feature)}</code><code class="commit-sha">${esc(headSha)}</code>
      ${diverged ? `<span class="muted">Merge base</span><code class="commit-sha">${esc(mergeBaseSha)}</code>` : ''}
    </div>
    ${diverged ? `<p class="preview-warning">The base tip is not an ancestor of the head commit.
      This diff starts at their common ancestor (merge base).</p>` : ''}
    ${diff.truncated ? '<p class="preview-warning">Preview truncated. The counts above include all changes.</p>' : ''}
    ${fileCount === 0
      ? '<p class="empty">No changes to review. Choose another comparison or refresh the diff.</p>'
      : renderDiffHtml(diff.patch, true)}`;
}

async function renderNewReview() {
  const app = document.getElementById('app');
  const { signal } = state.page;

  app.innerHTML = layout(
    'new',
    `<h1>New Review</h1>
     <fieldset class="panel review-form" id="review-form">
       <label for="repo-combo-input">Repository</label>
       <div id="repo-combo"></div>

       <div class="mode-toggle">
         <button type="button" id="mode-pr" class="active">Pull / Merge Request</button>
         <button type="button" id="mode-branches">Branch comparison</button>
       </div>

       <div id="branches-form" style="display:none">
         <label for="base-combo-input">Base branch</label>
         <div id="base-combo"></div>
         <label for="feature-combo-input">Feature branch</label>
         <div id="feature-combo"></div>
       </div>

       <div id="pr-form">
         <label for="pr-combo-input">Pull / Merge Request</label>
         <div id="pr-combo"></div>
       </div>

       <label for="llm-provider">Review provider</label>
       <select id="llm-provider" aria-describedby="provider-notice" disabled>
         <option value="">Loading providers…</option>
       </select>
       <p id="provider-notice" class="preview-warning" role="status" hidden></p>

       <div class="btn-row">
         <button id="preview-btn" disabled>Preview diff</button>
         <button id="stop-preview-btn" class="secondary" hidden>Cancel</button>
       </div>

       <section id="diff-preview" aria-label="Diff preview" hidden></section>
       <div id="confirm-box" class="confirm-box" style="display:none">
         <div class="confirm-title">Before you launch</div>
         <p id="confirm-provider"></p>
         <p id="confirm-text"></p>
         <p>Otherwise, unrelated changes may affect the review.</p>
         <div class="btn-row">
           <button id="confirm-launch-btn" disabled>I confirm — launch review</button>
           <button class="secondary" id="cancel-launch-btn">Cancel</button>
         </div>
       </div>

       <div class="error-msg" id="new-error" role="alert"></div>
     </fieldset>`
  );
  bindLogout();

  let mode = 'pr';
  let repo = null;
  let providers = [];
  let previewRequest = null;
  let pendingBody = null;
  const form = document.getElementById('review-form');
  const providerSelect = document.getElementById('llm-provider');
  const providerNotice = document.getElementById('provider-notice');
  const confirmProvider = document.getElementById('confirm-provider');
  const previewBtn = document.getElementById('preview-btn');
  const stopBtn = document.getElementById('stop-preview-btn');
  const preview = document.getElementById('diff-preview');
  const confirmBox = document.getElementById('confirm-box');
  const confirmText = document.getElementById('confirm-text');
  const confirmBtn = document.getElementById('confirm-launch-btn');
  const errEl = document.getElementById('new-error');

  // Changing only the provider reuses the Git preview but starts a distinct launch.
  function updateProvider() {
    const provider = providers.find((p) => p.id === providerSelect.value);
    confirmBtn.disabled = !pendingBody || !provider;
    confirmProvider.textContent = provider
      ? `Review with ${providerLabel(provider)}`
      : providerNotice.textContent || 'Loading providers…';
    if (!provider || !pendingBody || pendingBody.llmProvider === provider.id) return;
    errEl.textContent = '';
    pendingBody = {
      ...pendingBody, llmProvider: provider.id, expectedLlmModel: provider.model,
      requestId: reviewRequestId()
    };
  }
  providerSelect.addEventListener('change', updateProvider);

  function disableProviders(message) {
    providers = [];
    providerSelect.disabled = true;
    providerSelect.innerHTML = '<option value="">No providers available</option>';
    providerNotice.hidden = false;
    providerNotice.textContent = message;
    updateProvider();
  }

  const searchSuffix = (search) => (search ? `?search=${encodeURIComponent(search)}` : '');

  const branchLoader = async (search, signal) => {
    if (!repo) return [];
    const branches = await api(
      `/repositories/${encodeURIComponent(repo.value)}/branches${searchSuffix(search)}`, { signal }
    );
    return branches.map((b) => ({ value: b.name, label: b.name }));
  };

  createCombobox(document.getElementById('repo-combo'), {
    placeholder: 'Type to search repositories…',
    emptyText: 'No repositories found',
    loadOptions: async (search, signal) => {
      const repos = await api(`/repositories${searchSuffix(search)}`, { signal });
      return repos.map((r) => ({ value: r.id, label: r.name, data: r }));
    },
    onSelect: (option) => {
      repo = option;
      [baseCombo, featCombo, prCombo].forEach((c) => {
        c.reset();
        c.setDisabled(!option);
      });
      if (option?.data?.defaultBranch) {
        baseCombo.setSelected({ value: option.data.defaultBranch, label: option.data.defaultBranch });
      }
      resetPreview();
    }
  });

  const baseCombo = createCombobox(document.getElementById('base-combo'), {
    placeholder: 'Type to search branches…',
    emptyText: 'No branches found',
    loadOptions: branchLoader,
    onSelect: resetPreview
  });

  const featCombo = createCombobox(document.getElementById('feature-combo'), {
    placeholder: 'Type to search branches…',
    emptyText: 'No branches found',
    loadOptions: branchLoader,
    onSelect: resetPreview
  });

  const prCombo = createCombobox(document.getElementById('pr-combo'), {
    placeholder: 'Type to search by number, title or branch…',
    emptyText: 'No open PRs / MRs found',
    loadOptions: async (search, signal) => {
      const target = repo;
      if (!target) return [];
      const prs = await api(
        `/repositories/${encodeURIComponent(target.value)}/pull-requests${searchSuffix(search)}`, { signal }
      );
      return prs.map((p) => ({
        value: p.number,
        label: `#${p.number} — ${p.title} (${sourceBranchLabel(p, target)} → ${p.targetBranch})`,
        data: p
      }));
    },
    onSelect: resetPreview
  });

  [baseCombo, featCombo, prCombo].forEach((c) => c.setDisabled(true));

  function setMode(m) {
    if (m === mode) return;
    mode = m;
    resetPreview();
    document.getElementById('mode-branches').classList.toggle('active', m === 'branches');
    document.getElementById('mode-pr').classList.toggle('active', m === 'pr');
    document.getElementById('branches-form').style.display = m === 'branches' ? '' : 'none';
    document.getElementById('pr-form').style.display = m === 'pr' ? '' : 'none';
  }
  document.getElementById('mode-branches').addEventListener('click', () => setMode('branches'));
  document.getElementById('mode-pr').addEventListener('click', () => setMode('pr'));

  function selection() {
    if (!repo) return null;
    const repositoryId = repo.value;
    if (mode === 'pr') {
      const prNumber = prCombo.getSelected()?.value;
      return prNumber ? { repositoryId, mode, prNumber } : null;
    }
    const baseBranch = baseCombo.getSelected()?.value;
    const featureBranch = featCombo.getSelected()?.value;
    if (!baseBranch || !featureBranch) return null;
    if (baseBranch === featureBranch) {
      errEl.textContent = 'Select two different branches.';
      return null;
    }
    return { repositoryId, mode, baseBranch, featureBranch };
  }

  function resetPreview() {
    previewRequest?.abort();
    previewRequest = null;
    pendingBody = null;
    preview.hidden = true;
    preview.replaceChildren();
    confirmBox.style.display = 'none';
    confirmBtn.disabled = true;
    errEl.textContent = '';
    stopBtn.hidden = true;
    previewBtn.textContent = 'Preview diff';
    previewBtn.disabled = !selection();
  }

  signal.addEventListener('abort', () => previewRequest?.abort(), { once: true });
  stopBtn.addEventListener('click', resetPreview);
  document.getElementById('cancel-launch-btn').addEventListener('click', resetPreview);

  previewBtn.addEventListener('click', async () => {
    const body = selection();
    if (!body || previewRequest || form.disabled) return;
    resetPreview();
    previewRequest = new AbortController();
    const requestSignal = previewRequest.signal;
    previewBtn.disabled = true;
    previewBtn.textContent = 'Loading diff…';
    stopBtn.hidden = false;
    try {
      const diff = await api('/reviews/preview', {
        method: 'POST', body: JSON.stringify(body), signal: requestSignal
      });
      if (requestSignal.aborted) return;
      if (!diff.baseSha || !diff.headSha || !Number.isInteger(diff.fileCount)) {
        throw new Error('Incomplete diff preview. Please try again.');
      }
      const feature = sourceBranchLabel({
        sourceRepository: diff.sourceRepository, sourceBranch: diff.featureBranch
      }, repo);
      preview.innerHTML = renderDiffPreview(diff, feature);
      preview.hidden = false;
      if (diff.fileCount > 0) {
        pendingBody = { ...body, previewBaseSha: diff.baseSha, previewHeadSha: diff.headSha };
        updateProvider();
        confirmText.innerHTML = `Confirm that <strong>${esc(diff.baseBranch)}</strong> has already
          been merged into <strong>${esc(feature)}</strong>.`;
        confirmBox.style.display = '';
      }
      previewRequest = null;
      previewBtn.disabled = false;
      previewBtn.textContent = 'Refresh diff';
      stopBtn.hidden = true;
      preview.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (err) {
      if (requestSignal.aborted) return;
      resetPreview();
      errEl.textContent = err.message;
    }
  });

  // Keep the preview's request ID on a retry if the launch response was lost.
  confirmBtn.addEventListener('click', async () => {
    if (!pendingBody?.llmProvider || form.disabled || confirmBtn.disabled) return;
    form.disabled = true;
    confirmBtn.textContent = 'Launching…';
    errEl.textContent = '';
    const body = { ...pendingBody, baseMergedConfirmed: true };
    try {
      const job = await api('/reviews', { method: 'POST', body: JSON.stringify(body), signal });
      if (!job.id) throw new Error('No review ID received. Please retry the launch.');
      if (!signal.aborted) navigate(`#/review/${job.id}`);
    } catch (err) {
      if (signal.aborted) return;
      form.disabled = false;
      confirmBtn.textContent = 'I confirm — launch review';
      if (err.status === 409 && err.code === 'LLM_PROVIDER_CHANGED') {
        disableProviders('Review provider settings changed. Reload this page before launching a review.');
      } else if (err.status === 409) {
        resetPreview();
        errEl.textContent = `${err.message} Preview the latest diff before launching.`;
      } else {
        errEl.textContent = err.message;
      }
    }
  });

  // A slow or unavailable provider list must not block diff previews.
  try {
    const data = await api('/llm-providers', { signal, cache: 'no-store' });
    if (signal.aborted) return;
    if (!data.providers?.length) {
      disableProviders('You can preview diffs. Ask an administrator to configure a provider to launch reviews.');
      return;
    }
    providers = data.providers;
    providerSelect.innerHTML = providers
      .map((p) => `<option value="${esc(p.id)}">${esc(providerLabel(p))}</option>`)
      .join('');
    const selected = providers.find((p) => p.id === data.selectedProvider)
      || providers.find((p) => p.id === data.defaultProvider)
      || providers[0];
    providerSelect.value = selected.id;
    providerSelect.disabled = false;
    updateProvider();
  } catch (err) {
    if (!signal.aborted) {
      disableProviders('Could not load review providers. You can preview diffs or reload the page to try again.');
    }
  }
}

function extractFindings(parsed) {
  if (!parsed) return null;
  const list = Array.isArray(parsed)
    ? parsed
    : parsed.comments || parsed.issues || parsed.results;
  return Array.isArray(list) && list.length > 0 ? list : null;
}

function findingLocation(f) {
  const file = f.path || f.file || f.filename || '';
  if (!file) return '';
  const start = f.start_line ?? f.line ?? f.lineNumber;
  const end = f.end_line;
  let loc = file;
  if (start != null) {
    loc += `:${start}`;
    if (end != null && end !== start) loc += `-${end}`;
  }
  return loc;
}

function findingText(f) {
  return f.content || f.comment || f.message || f.body || f.description || '';
}

/**
 * Content lines of a unified diff with metadata (---/+++/@@) stripped.
 * Shared by the Review Details rendering and "Copy review".
 */
function diffContentLines(diff) {
  return String(diff)
    .split('\n')
    .filter(
      (line) => !line.startsWith('--- ') && !line.startsWith('+++ ') && !line.startsWith('@@')
    );
}

/** Plain-text representation of a single finding, used by "Copy review". */
function findingToPlainText(f, suggestion) {
  const parts = [`─── ${findingLocation(f) || 'general'} ───`, ''];
  const text = findingText(f);
  if (text) parts.push(text, '');
  if (suggestion) {
    parts.push('Suggested change:', diffContentLines(suggestion.diff).join('\n'), '');
  } else {
    if (f.existing_code) parts.push('Existing code:', f.existing_code, '');
    if (f.suggestion_code) parts.push('Suggestion code:', f.suggestion_code, '');
  }
  return parts.join('\n').trimEnd();
}

function buildReviewText(findings, diffByFinding) {
  return findings.map((f, i) => findingToPlainText(f, diffByFinding?.get(i))).join('\n\n');
}

/** Plain text for diffs recovered from raw (non-JSON) OCR output. */
function buildSuggestionsText(suggestions) {
  return suggestions
    .map((s) => {
      const parts = [`─── ${s.location || 'general'} ───`, ''];
      if (s.text) parts.push(s.text, '');
      parts.push('Suggested change:', diffContentLines(s.diff).join('\n'));
      return parts.join('\n').trimEnd();
    })
    .join('\n\n');
}

/** Full Git patches keep file and hunk headers. OCR suggestions show only code. */
function renderDiffHtml(diff, showHeaders = false) {
  const lines = showHeaders ? diff.replace(/\n$/, '').split('\n') : diffContentLines(diff);
  let inHunk = !showHeaders;
  const html = lines.map((line) => {
    let cls = '';
    if (showHeaders && line.startsWith('diff --git ')) {
      cls = 'file';
      inHunk = false;
    } else if (showHeaders && line.startsWith('@@')) {
      cls = 'hunk';
      inHunk = true;
    } else if (!inHunk) cls = 'muted';
    else if (line.startsWith('+')) cls = 'add';
    else if (line.startsWith('-')) cls = 'del';
    return `<span class="diff-line ${cls}">${esc(line) || ' '}</span>`;
  });
  return `<pre class="code diff"${showHeaders ? ' tabindex="0"' : ''}>${html.join('')}</pre>`;
}

function renderFindings(findings, diffByFinding) {
  return findings
    .map((f, i) => {
      const loc = findingLocation(f);
      const text = findingText(f) || JSON.stringify(f, null, 2);
      const suggestion = diffByFinding?.get(i);
      const codeHtml = suggestion
        ? `<div class="code-label">Suggested change:</div>${renderDiffHtml(suggestion.diff)}`
        : `${f.existing_code ? `<div class="code-label">Existing code:</div><pre class="code">${esc(f.existing_code)}</pre>` : ''}
           ${f.suggestion_code ? `<div class="code-label">Suggestion code:</div><pre class="code suggestion">${esc(f.suggestion_code)}</pre>` : ''}`;
      return `<div class="finding">
        ${loc ? `<div class="loc">─── ${esc(loc)} ───</div>` : ''}
        <div class="body">${esc(text)}</div>
        ${codeHtml}
      </div>`;
    })
    .join('');
}

/** Suggestion cards for diffs recovered from raw (non-JSON) OCR output. */
function renderTextSuggestions(suggestions) {
  return suggestions
    .map(
      (s) => `<div class="finding">
        ${s.location ? `<div class="loc">─── ${esc(s.location)} ───</div>` : ''}
        ${s.text ? `<div class="body">${esc(s.text)}</div>` : ''}
        <div class="code-label">Suggested change:</div>
        ${renderDiffHtml(s.diff)}
      </div>`
    )
    .join('');
}

async function copyToClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Fallback for non-secure contexts
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  }
}

async function renderReviewDetails(id) {
  const app = document.getElementById('app');
  const { signal } = state.page;

  async function load() {
    let job;
    try {
      job = await api(`/reviews/${id}`, { signal });
      if (signal.aborted) return;
    } catch (err) {
      if (signal.aborted) return;
      app.innerHTML = layout('dashboard', `<h1>Review #${esc(id)}</h1><div class="panel error-msg">${esc(err.message)}</div>`);
      bindLogout();
      return;
    }

    const isActive = ['pending', 'running'].includes(job.status);
    const canCancel =
      isActive &&
      state.user.role !== 'viewer' &&
      (state.user.role === 'admin' || job.user_id === state.user.id);
    const result = job.result;
    const parsed = result?.ocr_output_json;
    const findings = extractFindings(parsed);

    const diffByFinding = new Map();
    const textSuggestions = [];
    if (Array.isArray(result?.suggestions_json)) {
      for (const s of result.suggestions_json) {
        if (s.findingIndex != null) diffByFinding.set(s.findingIndex, s);
        else textSuggestions.push(s);
      }
    }

    const findingsHtml = findings
      ? renderFindings(findings, diffByFinding)
      : textSuggestions.length
        ? renderTextSuggestions(textSuggestions)
        : null;
    const copyText = findings
      ? buildReviewText(findings, diffByFinding)
      : textSuggestions.length
        ? buildSuggestionsText(textSuggestions)
        : (result?.raw_stdout || '').trim();

    app.innerHTML = layout(
      'dashboard',
      `<h1>${isActive ? '<span class="spinner"></span>' : ''}Review #${job.id} ${badge(job.status)}</h1>
       <div class="panel">
         <div class="meta-grid">
           <div class="k">Repository</div><div>${esc(job.repository_name)}</div>
           <div class="k">Review provider</div><div>${renderJobProvider(job)}</div>
           <div class="k">Mode</div><div>${job.mode === 'pr' ? `PR/MR #${job.pr_number}${job.pr_title ? ` — ${esc(job.pr_title)}` : ''}` : 'Branch comparison'}</div>
           <div class="k">Base branch</div><div>${esc(job.base_branch)}</div>
           ${job.base_sha ? `<div class="k">Base SHA</div><code class="commit-sha">${esc(job.base_sha)}</code>` : ''}
           ${job.source_repository && job.source_repository !== job.repository_name
             ? `<div class="k">Source repository</div><div>${esc(job.source_repository)}</div>` : ''}
           <div class="k">Feature branch</div><div>${esc(job.feature_branch)}</div>
           ${job.head_sha ? `<div class="k">Head SHA</div><code class="commit-sha">${esc(job.head_sha)}</code>` : ''}
           <div class="k">Requested by</div><div>${esc(job.user_email)}</div>
           <div class="k">Created</div><div>${fmtDate(job.created_at)}</div>
           <div class="k">Started</div><div>${fmtDate(job.started_at)}</div>
           <div class="k">Finished</div><div>${fmtDate(job.finished_at)}</div>
           <div class="k">Duration</div><div>${job.duration_seconds != null ? job.duration_seconds + 's' : '—'}</div>
           <div class="k">Tokens</div><div>${fmtTokens(result?.input_tokens, result?.output_tokens, result?.total_tokens)}</div>
           ${job.error ? `<div class="k">Error</div><div class="error-msg" style="margin:0">${esc(job.error)}</div>` : ''}
         </div>
         ${canCancel ? `<div class="btn-row"><button class="danger" id="cancel-btn">Cancel review</button></div>` : ''}
       </div>

       ${
         result
           ? `<div class="result-head">
                <h2>Result ${result.exit_code != null ? `<span class="muted">(exit code ${result.exit_code})</span>` : ''}</h2>
                ${copyText ? '<button class="secondary" id="copy-review-btn">Copy review</button>' : ''}
              </div>
              ${result.summary ? `<div class="panel">${esc(result.summary)}</div>` : ''}
              ${
                findingsHtml
                  ? `<div>${findingsHtml}</div>`
                  : result.raw_stdout
                    ? `<pre class="logs">${esc(result.raw_stdout.slice(0, 50000))}</pre>`
                    : '<div class="panel muted">No output captured.</div>'
              }`
           : ''
       }

       <h2>Execution logs</h2>
       <pre class="logs" id="job-logs">${esc(job.logs || 'No logs yet.')}</pre>`
    );
    bindLogout();

    const copyBtn = document.getElementById('copy-review-btn');
    copyBtn?.addEventListener('click', async () => {
      const ok = await copyToClipboard(copyText);
      copyBtn.textContent = ok ? 'Copied!' : 'Copy failed';
      setTimeout(() => { copyBtn.textContent = 'Copy review'; }, 1500);
    });

    document.getElementById('cancel-btn')?.addEventListener('click', async () => {
      try {
        await api(`/reviews/${id}/cancel`, { method: 'POST', signal });
        if (!signal.aborted) load();
      } catch (err) {
        if (!signal.aborted) alert(err.message);
      }
    });

    if (isActive) {
      state.pollTimer = setTimeout(load, 2500);
    }
  }

  await load();
}

async function renderAdmin() {
  const app = document.getElementById('app');
  const { signal } = state.page;
  app.innerHTML = layout('admin', '<h1>Administration</h1><div class="muted">Loading…</div>');
  bindLogout();

  try {
    const [users, repos, settings] = await Promise.all([
      api('/admin/users', { signal }),
      api('/admin/repositories', { signal }),
      api('/admin/settings', { signal })
    ]);
    if (signal.aborted) return;

    app.innerHTML = layout(
      'admin',
      `<h1>Administration</h1>

       <div class="panel">
         <h2 style="margin-top:0">Provider settings <span class="muted">(read-only, configured via environment)</span></h2>
         <div class="meta-grid">
           <div class="k">Git provider</div><div>${esc(settings.gitProvider)}</div>
           <div class="k">Git host</div><div>${esc(settings.gitHost)}</div>
           <div class="k">Git token</div><div>${settings.gitTokenConfigured ? 'configured' : '<span class="error-msg">not configured</span>'}</div>
         </div>
         <h2>Review providers</h2>
         <table>
           <thead><tr><th>Provider</th><th>Model</th><th>API key</th><th>Default</th></tr></thead>
           <tbody>
             ${(settings.llmProviders || []).map((p) => `
               <tr>
                 <td>${esc(p.name)}${p.keyConfigured && !p.configured ? ' <span class="muted">(unavailable)</span>' : ''}</td>
                 <td>${esc(p.model || '—')}</td>
                 <td>${p.keyConfigured ? 'Configured' : '<span class="muted">Not configured</span>'}</td>
                 <td>${p.id === settings.defaultLlmProvider ? 'Yes' : '—'}</td>
               </tr>`).join('') || '<tr><td class="muted" colspan="4">No review providers configured.</td></tr>'}
           </tbody>
         </table>
       </div>

       <div class="panel">
         <h2 style="margin-top:0">Users</h2>
         <table>
           <thead><tr><th>ID</th><th>Email</th><th>Role</th><th>Created</th><th></th></tr></thead>
           <tbody>
             ${users
               .map((u) => {
                 const self = u.id === state.user.id;
                 return `<tr>
                   <td>${u.id}</td>
                   <td>${esc(u.email)}${self ? ' <span class="muted">(you)</span>' : ''}</td>
                   <td>
                     <select class="role-select" data-id="${u.id}" ${self ? 'disabled title="You cannot change your own role"' : ''} style="width:auto">
                       <option value="user" ${u.role === 'user' ? 'selected' : ''}>user</option>
                       <option value="admin" ${u.role === 'admin' ? 'selected' : ''}>admin</option>
                       <option value="viewer" ${u.role === 'viewer' ? 'selected' : ''}>viewer</option>
                     </select>
                   </td>
                   <td>${fmtDate(u.created_at)}</td>
                   <td style="text-align:right; white-space:nowrap">
                     <button class="secondary reset-pw-btn" data-id="${u.id}" data-email="${esc(u.email)}">Reset password</button>
                     ${self ? '' : `<button class="danger delete-user-btn" data-id="${u.id}" data-email="${esc(u.email)}">Delete</button>`}
                   </td>
                 </tr>`;
               })
               .join('')}
           </tbody>
         </table>

         <h2>Add user</h2>
         <form id="add-user-form" class="add-user-form">
           <div>
             <label>Email</label>
             <input type="email" id="new-user-email" required />
           </div>
           <div>
             <label>Password <span class="muted">(min 8 chars)</span></label>
             <input type="password" id="new-user-password" minlength="8" autocomplete="new-password" required />
           </div>
           <div>
             <label>Role</label>
             <select id="new-user-role">
               <option value="user" selected>user</option>
               <option value="admin">admin</option>
               <option value="viewer">viewer</option>
             </select>
           </div>
           <div>
             <button type="submit">Add user</button>
           </div>
         </form>
         <div class="error-msg" id="admin-users-error"></div>
       </div>

       <div class="panel">
         <h2 style="margin-top:0">Known repositories</h2>
         ${
           repos.length
             ? `<table>
                  <thead><tr><th>ID</th><th>Name</th><th>Provider</th><th>First used</th></tr></thead>
                  <tbody>
                    ${repos.map((r) => `<tr><td>${r.id}</td><td>${esc(r.name)}</td><td>${esc(r.provider)}</td><td>${fmtDate(r.created_at)}</td></tr>`).join('')}
                  </tbody>
                </table>`
             : '<div class="empty">No repositories used yet.</div>'
         }
       </div>`
    );
    bindLogout();

    const errEl = document.getElementById('admin-users-error');
    const showError = (msg) => { errEl.textContent = msg || ''; };

    document.getElementById('add-user-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      showError('');
      try {
        await api('/admin/users', {
          method: 'POST',
          body: JSON.stringify({
            email: document.getElementById('new-user-email').value,
            password: document.getElementById('new-user-password').value,
            role: document.getElementById('new-user-role').value
          })
        });
        render();
      } catch (err) {
        showError(err.message);
      }
    });

    app.querySelectorAll('.role-select').forEach((sel) =>
      sel.addEventListener('change', async () => {
        showError('');
        try {
          await api(`/admin/users/${sel.dataset.id}`, {
            method: 'PATCH',
            body: JSON.stringify({ role: sel.value })
          });
        } catch (err) {
          showError(err.message);
          render();
        }
      })
    );

    app.querySelectorAll('.reset-pw-btn').forEach((btn) =>
      btn.addEventListener('click', async () => {
        showError('');
        const password = prompt(`New password for ${btn.dataset.email} (min 8 chars):`);
        if (!password) return;
        try {
          await api(`/admin/users/${btn.dataset.id}`, {
            method: 'PATCH',
            body: JSON.stringify({ password })
          });
        } catch (err) {
          showError(err.message);
        }
      })
    );

    app.querySelectorAll('.delete-user-btn').forEach((btn) =>
      btn.addEventListener('click', async () => {
        showError('');
        if (!confirm(`Delete user ${btn.dataset.email}?`)) return;
        try {
          await api(`/admin/users/${btn.dataset.id}`, { method: 'DELETE' });
          render();
        } catch (err) {
          showError(err.message);
        }
      })
    );
  } catch (err) {
    if (signal.aborted) return;
    app.innerHTML = layout('admin', `<h1>Administration</h1><div class="panel error-msg">${esc(err.message)}</div>`);
    bindLogout();
  }
}

/* ===== Router ===== */

async function render() {
  clearTimeout(state.pollTimer);
  state.page?.abort();
  state.page = new AbortController();
  const { signal } = state.page;

  if (!state.user) {
    try {
      state.user = await api('/auth/me');
    } catch {
      // not logged in
    }
  }

  if (signal.aborted) return;
  const hash = location.hash || '#/';

  if (!state.user) {
    renderLogin();
    return;
  }

  await loadVersions();
  if (signal.aborted) return;

  if (hash === '#/login') {
    navigate('#/');
    return;
  }

  const reviewMatch = hash.match(/^#\/review\/(\d+)$/);
  if (hash === '#/') await renderDashboard();
  else if (hash === '#/new') {
    if (state.user.role === 'viewer') navigate('#/');
    else await renderNewReview();
  } else if (hash === '#/admin') await renderAdmin();
  else if (reviewMatch) await renderReviewDetails(reviewMatch[1]);
  else navigate('#/');
}

window.addEventListener('hashchange', render);
render();
