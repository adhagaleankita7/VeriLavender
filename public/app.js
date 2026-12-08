'use strict';

/* ------------------------------------------------------------------ */
/* state                                                              */
/* ------------------------------------------------------------------ */

const state = {
  view: 'dashboard',
  apifyConfigured: false,
  upload: null,
  activeJobId: null,
  job: null,
  pollTimer: null,
  results: { page: 1, pageSize: 25, status: '', search: '', total: 0 },
  lastRenderedJobStatus: null,
};

const STATUS_ORDER = ['valid', 'invalid', 'risky', 'unknown'];

/* ------------------------------------------------------------------ */
/* helpers                                                            */
/* ------------------------------------------------------------------ */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

function fmt(n) {
  if (n === null || n === undefined || n === '') return '—';
  return Number(n).toLocaleString('en-US');
}

function fmtUsd(n) {
  if (n === null || n === undefined || Number.isNaN(Number(n))) return '—';
  return '$' + Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function fmtDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('en-US', {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
  });
}

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function badge(status) {
  const s = String(status || 'unknown').toLowerCase();
  const cls = STATUS_ORDER.includes(s) ? s : s;
  const label = s.charAt(0).toUpperCase() + s.slice(1);
  return `<span class="badge ${esc(cls)}">${esc(label)}</span>`;
}

function toast(message, type = 'info') {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  $('#toasts').appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transform = 'translateY(10px)';
    el.style.transition = 'all 0.25s ease';
    setTimeout(() => el.remove(), 260);
  }, 4200);
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: options.body && !(options.body instanceof FormData)
      ? { 'Content-Type': 'application/json' }
      : undefined,
    ...options,
  });
  let data = null;
  const text = await res.text();
  if (text) { try { data = JSON.parse(text); } catch { data = null; } }
  if (!res.ok) {
    const err = new Error(data?.error || `Request failed (${res.status})`);
    err.status = res.status;
    err.payload = data;
    throw err;
  }
  return data;
}

/* ------------------------------------------------------------------ */
/* navigation                                                         */
/* ------------------------------------------------------------------ */

const VIEW_META = {
  dashboard: { title: 'Dashboard', sub: 'Overview of your email verification activity' },
  upload: { title: 'Upload CSV', sub: 'Upload a lead file and detect the email column' },
  verify: { title: 'Verification', sub: 'Live progress and verification results' },
  history: { title: 'History', sub: 'Previously verified files and exports' },
};

function switchView(view) {
  state.view = view;
  $$('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  $$('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${view}`));
  const meta = VIEW_META[view] || VIEW_META.dashboard;
  $('#viewTitle').textContent = meta.title;
  $('#viewSub').textContent = meta.sub;
  $('#sidebar').classList.remove('open');
  if (view === 'history') loadHistory();
  if (view === 'dashboard') loadDashboard();
}

/* ------------------------------------------------------------------ */
/* dashboard                                                          */
/* ------------------------------------------------------------------ */

async function loadDashboard() {
  try {
    const stats = await api('/api/stats');
    $('#statUploaded').textContent = fmt(stats.totalEmailsUploaded);
    $('#statVerified').textContent = fmt(stats.totalVerified);
    $('#statValid').textContent = fmt(stats.valid);
    $('#statInvalid').textContent = fmt(stats.invalid);
    $('#statRisky').textContent = fmt(stats.risky);
    $('#statUnknown').textContent = fmt(stats.unknown);
  } catch (err) {
    toast(err.message, 'error');
  }
  loadRecentHistory();
}

async function loadRecentHistory() {
  try {
    const { jobs } = await api('/api/jobs');
    const tbody = $('#dashHistory tbody');
    if (!jobs.length) {
      tbody.innerHTML = '<tr><td colspan="5" class="empty">No verifications yet.</td></tr>';
      return;
    }
    tbody.innerHTML = jobs.slice(0, 5).map((job) => {
      const s = job.summary || {};
      return `<tr>
        <td class="cell-truncate" title="${esc(job.filename)}">${esc(job.filename)}</td>
        <td>${esc(fmtDate(job.createdAt))}</td>
        <td>${fmt(job.totalEmails)}</td>
        <td>${badge(job.status)}</td>
        <td><span class="summary-mini">
          <span>Valid <b>${fmt(s.valid)}</b></span>
          <span>Invalid <b>${fmt(s.invalid)}</b></span>
          <span>Risky <b>${fmt(s.risky)}</b></span>
          <span>Unknown <b>${fmt(s.unknown)}</b></span>
        </span></td>
      </tr>`;
    }).join('');
  } catch {
    /* ignore */
  }
}

async function loadBalance() {
  const valueEl = $('#balanceValue');
  const metaEl = $('#balanceMeta');
  const fill = $('#usageFill');
  if (!state.apifyConfigured) {
    valueEl.textContent = 'Not configured';
    metaEl.textContent = 'Add APIFY_TOKEN to the server .env file.';
    fill.style.width = '0%';
    return;
  }
  valueEl.textContent = '…';
  metaEl.textContent = 'Fetching from Apify…';
  try {
    const b = await api('/api/apify/balance');
    valueEl.textContent = b.remainingMonthlyUsageUsd !== null
      ? fmtUsd(b.remainingMonthlyUsageUsd)
      : fmtUsd(b.maxMonthlyUsageUsd);
    const parts = [];
    if (b.maxMonthlyUsageUsd !== null) {
      parts.push(`${fmtUsd(b.usedMonthlyUsageUsd)} used of ${fmtUsd(b.maxMonthlyUsageUsd)}`);
    }
    if (b.cycleEnd) parts.push(`renews ${fmtDate(b.cycleEnd)}`);
    metaEl.textContent = parts.join(' · ') || 'Remaining monthly usage budget';
    fill.style.width = `${b.usagePercent ? Math.round(b.usagePercent) : 0}%`;
  } catch (err) {
    valueEl.textContent = '—';
    metaEl.textContent = err.message;
    fill.style.width = '0%';
    toast(err.message, 'error');
  }
}

/* ------------------------------------------------------------------ */
/* apify connection                                                   */
/* ------------------------------------------------------------------ */

function setConn(stateName, text) {
  const dot = $('#connPill .dot');
  dot.dataset.state = stateName;
  $('#connText').textContent = text;
  const sideDot = $('#sideStatus .dot');
  sideDot.dataset.state = stateName;
  $('#sideStatusText').textContent = text;
}

async function checkConnection(manual = false) {
  setConn('checking', 'Apify: checking…');
  try {
    const res = await api('/api/apify/test', { method: 'POST' });
    state.apifyConfigured = Boolean(res.configured);
    if (res.connected) {
      const name = res.user?.username ? `@${res.user.username}` : '';
      setConn('connected', `Apify: connected ${name}`.trim());
      if (manual) toast('Connected to Apify successfully.', 'success');
      return res;
    }
    setConn('disconnected', `Apify: ${res.configured ? 'error' : 'not configured'}`);
    if (manual) toast(res.message || 'Could not connect to Apify.', 'error');
    return res;
  } catch (err) {
    state.apifyConfigured = false;
    setConn('disconnected', 'Apify: unavailable');
    if (manual) toast(err.message, 'error');
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* apify api key                                                      */
/* ------------------------------------------------------------------ */

async function loadKeyStatus() {
  try {
    const info = await api('/api/apify/token');
    state.apifyConfigured = Boolean(info.configured);
    const statusEl = $('#keyStatus');
    const removeBtn = $('#removeKeyBtn');
    const input = $('#apiKeyInput');
    if (info.configured) {
      const label = info.source === 'saved' ? 'Saved from dashboard' : 'Configured via .env';
      statusEl.textContent = `Configured — ${label}`;
      statusEl.classList.remove('muted');
      removeBtn.hidden = false;
      input.placeholder = '•••••••••••• (key saved)';
    } else {
      statusEl.textContent = 'Not configured';
      statusEl.classList.add('muted');
      removeBtn.hidden = true;
      input.placeholder = 'apify_api_xxxxxxxxxxxxxxxxxxxx';
    }
  } catch {
    /* ignore */
  }
}

function showKeyAlert(message, type = 'error') {
  const el = $('#keyAlert');
  if (!message) { el.hidden = true; return; }
  el.hidden = false;
  el.className = `alert ${type === 'info' ? 'info' : ''}`.trim();
  el.textContent = message;
}

async function saveApiKey() {
  const input = $('#apiKeyInput');
  const btn = $('#saveKeyBtn');
  const token = input.value.trim();
  showKeyAlert('');
  if (!token) {
    showKeyAlert('Enter your Apify API token first.');
    return;
  }
  btn.disabled = true;
  const original = btn.textContent;
  btn.textContent = 'Validating…';
  try {
    const res = await api('/api/apify/token', {
      method: 'PUT',
      body: JSON.stringify({ token }),
    });
    input.value = '';
    toast(`Key saved${res.user?.username ? ` (@${res.user.username})` : ''}.`, 'success');
    await loadKeyStatus();
    await checkConnection(false);
    loadBalance();
    loadDashboard();
  } catch (err) {
    showKeyAlert(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = original;
  }
}

async function removeApiKey() {
  const btn = $('#removeKeyBtn');
  btn.disabled = true;
  try {
    await api('/api/apify/token', { method: 'DELETE' });
    toast('API key removed.', 'info');
    showKeyAlert('');
    await loadKeyStatus();
    await checkConnection(false);
    loadBalance();
  } catch (err) {
    showKeyAlert(err.message);
  } finally {
    btn.disabled = false;
  }
}

/* ------------------------------------------------------------------ */
/* upload                                                             */
/* ------------------------------------------------------------------ */

function setupUpload() {
  const dz = $('#dropzone');
  const input = $('#fileInput');

  $('#browseBtn').addEventListener('click', (e) => { e.stopPropagation(); input.click(); });
  dz.addEventListener('click', () => input.click());

  ['dragenter', 'dragover'].forEach((ev) =>
    dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add('dragover'); }));
  ['dragleave', 'drop'].forEach((ev) =>
    dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove('dragover'); }));

  dz.addEventListener('drop', (e) => {
    const file = e.dataTransfer.files?.[0];
    if (file) handleFile(file);
  });
  input.addEventListener('change', () => {
    const file = input.files?.[0];
    if (file) handleFile(file);
    input.value = '';
  });
}

async function handleFile(file) {
  if (!file.name.toLowerCase().endsWith('.csv')) {
    toast('Please choose a .csv file.', 'error');
    return;
  }
  $('#uploadProgress').hidden = false;
  $('#uploadResult').hidden = true;
  const fd = new FormData();
  fd.append('file', file);
  try {
    const upload = await api('/api/uploads', { method: 'POST', body: fd });
    state.upload = upload;
    renderUpload(upload);
    toast('File parsed successfully.', 'success');
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    $('#uploadProgress').hidden = true;
  }
}

function renderUpload(upload) {
  $('#uploadResult').hidden = false;
  $('#uploadFileChip').textContent = upload.filename;
  $('#metaRows').textContent = fmt(upload.totalRows);
  $('#metaColumns').textContent = fmt(upload.columns.length);

  const select = $('#emailColumnSelect');
  select.innerHTML = upload.columns.map((col) => {
    const entry = upload.emailCounts.find((e) => e.column === col);
    const count = entry ? entry.count : 0;
    return `<option value="${esc(col)}">${esc(col)} (${fmt(count)} emails)</option>`;
  }).join('');

  const detected = upload.detectedEmailColumn?.column;
  if (detected) select.value = detected;

  updateDetectedMeta(upload, detected);
  renderPreview(upload);

  select.onchange = async () => {
    try {
      const updated = await api(`/api/uploads/${upload.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ emailColumn: select.value }),
      });
      state.upload = updated;
      updateDetectedMeta(updated, select.value, true);
    } catch (err) {
      toast(err.message, 'error');
    }
  };

  $('#startVerifyBtn').onclick = startVerification;
}

function updateDetectedMeta(upload, column, manual = false) {
  const entry = upload.emailCounts.find((e) => e.column === column);
  $('#metaValidEntries').textContent = fmt(entry ? entry.count : 0);
  $('#metaDetected').textContent = column || '—';
  const hint = $('#detectHint');
  const conf = upload.detectedEmailColumn?.confidence;
  if (manual) {
    hint.textContent = 'Email column selected manually.';
  } else if (conf === 'high') {
    hint.textContent = 'Auto-detected with high confidence.';
  } else if (conf === 'medium') {
    hint.textContent = 'Auto-detected — please confirm this is correct.';
  } else if (conf === 'low') {
    hint.textContent = 'Low confidence — please verify the email column.';
  } else {
    hint.textContent = 'No email column detected automatically. Choose one.';
  }
}

function renderPreview(upload) {
  const table = $('#previewTable');
  const cols = upload.columns;
  $('#previewNote').textContent = `Showing ${upload.preview.length} of ${fmt(upload.totalRows)} rows · all columns preserved`;
  table.querySelector('thead').innerHTML = `<tr>${cols.map((c) => `<th>${esc(c)}</th>`).join('')}</tr>`;
  table.querySelector('tbody').innerHTML = upload.preview.map((row) =>
    `<tr>${cols.map((c) => `<td class="cell-truncate" title="${esc(row[c])}">${esc(row[c])}</td>`).join('')}</tr>`
  ).join('');
}

async function startVerification() {
  if (!state.upload) return;
  const btn = $('#startVerifyBtn');
  if (!state.apifyConfigured) {
    const res = await checkConnection(false);
    if (!res || !res.connected) {
      toast('Apify is not connected. Check APIFY_TOKEN in .env.', 'error');
      return;
    }
  }
  btn.disabled = true;
  const original = btn.innerHTML;
  btn.innerHTML = '<span class="spinner" style="border-top-color:#fff;border-color:rgba(255,255,255,0.3)"></span> Starting…';
  try {
    const job = await api('/api/jobs', {
      method: 'POST',
      body: JSON.stringify({ uploadId: state.upload.id, emailColumn: $('#emailColumnSelect').value }),
    });
    state.activeJobId = job.id;
    toast('Verification started.', 'success');
    switchView('verify');
    renderJob(job);
    startPolling(job.id);
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.innerHTML = original;
  }
}

/* ------------------------------------------------------------------ */
/* verification + polling                                             */
/* ------------------------------------------------------------------ */

function startPolling(jobId) {
  stopPolling();
  state.activeJobId = jobId;
  state.pollTimer = setInterval(async () => {
    try {
      const job = await api(`/api/jobs/${jobId}`);
      renderJob(job);
      if (['completed', 'failed'].includes(job.status)) {
        stopPolling();
        loadDashboard();
      }
    } catch (err) {
      stopPolling();
    }
  }, 2500);
}

function stopPolling() {
  if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
}

function renderJob(job) {
  state.job = job;
  $('#verifyEmpty').hidden = true;
  $('#verifyPanel').hidden = false;
  $('#jobFile').textContent = job.filename || 'Verification';
  $('#jobStatus').innerHTML = badge(job.status) + (job.stage ? ` <span class="muted">${esc(job.stage)}</span>` : '');

  const s = job.summary || {};
  const processed = s.processed || 0;
  const total = job.totalEmails || s.total || 0;
  $('#pTotal').textContent = fmt(total);
  $('#pProcessed').textContent = fmt(processed);
  $('#pRemaining').textContent = fmt(Math.max(0, total - processed));
  $('#pValid').textContent = fmt(s.valid || 0);
  $('#pInvalid').textContent = fmt(s.invalid || 0);
  $('#pRisky').textContent = fmt(s.risky || 0);
  $('#pUnknown').textContent = fmt(s.unknown || 0);

  const pct = job.progress || (total ? Math.round((processed / total) * 100) : 0);
  $('#jobPercent').textContent = `${pct}%`;
  $('#jobFill').style.width = `${pct}%`;
  $('#jobStage').textContent = job.stage || job.status;

  const alertEl = $('#jobAlert');
  if (job.error) {
    alertEl.hidden = false;
    alertEl.className = 'alert';
    alertEl.textContent = job.error;
  } else if (job.warning) {
    alertEl.hidden = false;
    alertEl.className = 'alert info';
    alertEl.textContent = job.warning;
  } else {
    alertEl.hidden = true;
  }

  const running = ['queued', 'starting', 'running'].includes(job.status);
  $('#cancelJobBtn').hidden = !running;
  const done = job.status === 'completed';
  $('#viewResultsBtn').hidden = !done;

  // auto-open results once when complete
  if (done && state.lastRenderedJobStatus !== 'completed') {
    loadResults(1);
  }
  state.lastRenderedJobStatus = job.status;
}

/* ------------------------------------------------------------------ */
/* results + export                                                   */
/* ------------------------------------------------------------------ */

function setupResults() {
  $('#viewResultsBtn').addEventListener('click', () => loadResults(1));

  let searchTimer;
  $('#resultSearch').addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.results.search = e.target.value.trim();
      loadResults(1);
    }, 300);
  });

  $$('#statusFilters .filter-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      $$('#statusFilters .filter-chip').forEach((c) => c.classList.remove('active'));
      chip.classList.add('active');
      state.results.status = chip.dataset.status;
      loadResults(1);
    });
  });

  $$('[data-export]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!state.activeJobId) return;
      window.location.href = `/api/jobs/${state.activeJobId}/export?filter=${btn.dataset.export}`;
    });
  });
}

async function loadResults(page = 1) {
  if (!state.activeJobId) {
    toast('No job selected.', 'error');
    return;
  }
  $('#resultsPanel').hidden = false;
  state.results.page = page;
  const params = new URLSearchParams({
    page: String(page),
    pageSize: String(state.results.pageSize),
  });
  if (state.results.status) params.set('status', state.results.status);
  if (state.results.search) params.set('search', state.results.search);

  try {
    const data = await api(`/api/jobs/${state.activeJobId}/results?${params}`);
    renderResults(data);
  } catch (err) {
    toast(err.message, 'error');
  }
}

function renderResults(data) {
  const { columns, columnOrder, resultColumns, rows, total, page, pageSize } = data;
  state.results.total = total;

  const mapping = columnOrder && columnOrder.length
    ? columnOrder
    : columns.map((c) => ({ label: c, sourceKey: c }));

  const headers = [
    '#',
    ...mapping.map((m) => m.label),
    ...resultColumns.map((c) => c.label),
  ];
  $('#resultsTable thead').innerHTML = `<tr>${headers.map((h) => `<th>${esc(h)}</th>`).join('')}</tr>`;

  if (!rows.length) {
    $('#resultsTable tbody').innerHTML = `<tr><td colspan="${headers.length}" class="empty">No matching rows.</td></tr>`;
  } else {
    $('#resultsTable tbody').innerHTML = rows.map((row) => {
      const cells = [
        `<td>${fmt(row.__row)}</td>`,
        ...mapping.map((m) => {
          const v = m.sourceKey ? row[m.sourceKey] : '';
          return `<td class="cell-truncate" title="${esc(v)}">${esc(v)}</td>`;
        }),
        ...resultColumns.map((c) => {
          if (c.key === '__status') return `<td>${badge(row.__status)}</td>`;
          if (c.key === '__score') {
            return `<td>${row.__score === '' ? '—' : esc(row.__score)}</td>`;
          }
          const v = row[c.key];
          return `<td>${v === '' || v === null || v === undefined ? '—' : esc(String(v))}</td>`;
        }),
      ];
      return `<tr>${cells.join('')}</tr>`;
    }).join('');
  }

  renderPager(total, page, pageSize);
}

function renderPager(total, page, pageSize) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const pager = $('#resultsPager');
  pager.innerHTML = `
    <span>${fmt(total)} rows · page ${page} of ${pages}</span>
    <button ${page <= 1 ? 'disabled' : ''} data-page="${page - 1}">Prev</button>
    <button ${page >= pages ? 'disabled' : ''} data-page="${page + 1}">Next</button>`;
  $$('button[data-page]', pager).forEach((btn) => {
    btn.addEventListener('click', () => loadResults(Number(btn.dataset.page)));
  });
}

/* ------------------------------------------------------------------ */
/* history                                                            */
/* ------------------------------------------------------------------ */

async function loadHistory() {
  const tbody = $('#historyTable tbody');
  try {
    const { jobs } = await api('/api/jobs');
    if (!jobs.length) {
      tbody.innerHTML = '<tr><td colspan="6" class="empty">No verification jobs yet.</td></tr>';
      return;
    }
    tbody.innerHTML = jobs.map((job) => {
      const s = job.summary || {};
      const hasResults = job.status === 'completed';
      const downloads = hasResults
        ? `<div class="export-group">
             <button class="btn btn-light btn-sm" data-hist-export="${job.id}" data-filter="all">Complete</button>
             <button class="btn btn-light btn-sm" data-hist-export="${job.id}" data-filter="valid">Valid</button>
             <button class="btn btn-light btn-sm" data-hist-export="${job.id}" data-filter="invalid">Invalid</button>
             <button class="btn btn-light btn-sm" data-hist-export="${job.id}" data-filter="risky">Risky</button>
           </div>`
        : `<button class="btn btn-light btn-sm" data-open-job="${job.id}">View</button>`;
      return `<tr>
        <td class="cell-truncate" title="${esc(job.filename)}">${esc(job.filename)}</td>
        <td>${esc(fmtDate(job.createdAt))}</td>
        <td>${fmt(job.totalEmails)}</td>
        <td>${badge(job.status)}</td>
        <td><span class="summary-mini">
          <span>Valid <b>${fmt(s.valid)}</b></span>
          <span>Invalid <b>${fmt(s.invalid)}</b></span>
          <span>Risky <b>${fmt(s.risky)}</b></span>
          <span>Unknown <b>${fmt(s.unknown)}</b></span>
        </span></td>
        <td>${downloads}</td>
      </tr>`;
    }).join('');

    $$('[data-hist-export]', tbody).forEach((btn) => {
      btn.addEventListener('click', () => {
        window.location.href = `/api/jobs/${btn.dataset.histExport}/export?filter=${btn.dataset.filter}`;
      });
    });
    $$('[data-open-job]', tbody).forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          const job = await api(`/api/jobs/${btn.dataset.openJob}`);
          state.activeJobId = job.id;
          state.lastRenderedJobStatus = null;
          switchView('verify');
          renderJob(job);
          if (['queued', 'starting', 'running'].includes(job.status)) startPolling(job.id);
        } catch (err) {
          toast(err.message, 'error');
        }
      });
    });
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="6" class="empty">${esc(err.message)}</td></tr>`;
  }
}

/* ------------------------------------------------------------------ */
/* init                                                               */
/* ------------------------------------------------------------------ */

function init() {
  $$('.nav-item').forEach((btn) => btn.addEventListener('click', () => switchView(btn.dataset.view)));
  $$('[data-goto]').forEach((btn) => btn.addEventListener('click', () => switchView(btn.dataset.goto)));
  $('#menuBtn').addEventListener('click', () => $('#sidebar').classList.toggle('open'));
  $('#testConnBtn').addEventListener('click', async () => {
    const res = await checkConnection(true);
    if (res?.connected) loadBalance();
  });
  $('#refreshBalanceBtn').addEventListener('click', () => { loadBalance(); });
  $('#refreshHistoryBtn').addEventListener('click', loadHistory);
  $('#saveKeyBtn').addEventListener('click', saveApiKey);
  $('#removeKeyBtn').addEventListener('click', removeApiKey);
  $('#apiKeyInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') saveApiKey();
  });
  $('#cancelJobBtn').addEventListener('click', async () => {
    if (!state.activeJobId) return;
    try {
      await api(`/api/jobs/${state.activeJobId}/cancel`, { method: 'POST' });
      toast('Cancellation requested.', 'info');
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  setupUpload();
  setupResults();

  // restore most recent active job on load
  (async () => {
    await checkConnection(false);
    await loadKeyStatus();
    loadDashboard();
    loadBalance();
    try {
      const { jobs } = await api('/api/jobs');
      const active = jobs.find((j) => ['queued', 'starting', 'running'].includes(j.status));
      if (active) {
        state.activeJobId = active.id;
        const job = await api(`/api/jobs/${active.id}`);
        renderJob(job);
        startPolling(active.id);
      }
    } catch { /* ignore */ }
  })();

  switchView('dashboard');
}

document.addEventListener('DOMContentLoaded', init);
