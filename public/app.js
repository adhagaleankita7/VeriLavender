'use strict';

/* VeriLavender — stateless frontend (Vercel-friendly).
 * CSV parsing, job history and export all happen in the browser.
 * The only server calls are Apify proxies (token is sent per-request and
 * stored only in this browser's localStorage). */

const state = {
  view: 'dashboard',
  token: '',
  upload: null,
  activeJob: null,   // { id, runId, datasetId, filename, emailColumn, emails, rows, columns, summary, status, createdAt }
  pollTimer: null,
  results: { page: 1, pageSize: 25, status: '', search: '' },
  lastJobStatus: null,
  history: [],
};

const LS_TOKEN = 'verilavender.token';
const LS_JOBS = 'verilavender.jobs';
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
  return d.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}
function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function badge(status) {
  const s = String(status || 'unknown').toLowerCase();
  const label = s.charAt(0).toUpperCase() + s.slice(1);
  return `<span class="badge ${esc(s)}">${esc(label)}</span>`;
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

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  if (text) { try { data = JSON.parse(text); } catch { data = null; } }
  if (!res.ok) {
    const err = new Error(data?.error || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

/* ------------------------------------------------------------------ */
/* token + connection                                                 */
/* ------------------------------------------------------------------ */

function loadToken() {
  try { state.token = localStorage.getItem(LS_TOKEN) || ''; } catch { state.token = ''; }
}

function setToken(token) {
  state.token = token || '';
  try {
    if (state.token) localStorage.setItem(LS_TOKEN, state.token);
    else localStorage.removeItem(LS_TOKEN);
  } catch { /* ignore */ }
}

function setConn(stateName, text) {
  const dot = $('#connPill .dot');
  dot.dataset.state = stateName;
  $('#connText').textContent = text;
  const sideDot = $('#sideStatus .dot');
  sideDot.dataset.state = stateName;
  $('#sideStatusText').textContent = text;
}

async function checkConnection(manual = false) {
  if (!state.token) {
    setConn('disconnected', 'Apify: not configured');
    if (manual) toast('Add your Apify API key first.', 'error');
    return { configured: false, connected: false };
  }
  setConn('checking', 'Apify: checking…');
  try {
    const res = await api('/api/apify/test', { method: 'POST', body: { token: state.token } });
    if (res.connected) {
      const name = res.user?.username ? `@${res.user.username}` : '';
      setConn('connected', `Apify: connected ${name}`.trim());
      if (manual) toast('Connected to Apify successfully.', 'success');
      return res;
    }
    setConn('disconnected', 'Apify: connection error');
    if (manual) toast(res.message || 'Could not connect to Apify.', 'error');
    return res;
  } catch (err) {
    setConn('disconnected', 'Apify: unavailable');
    if (manual) toast(err.message, 'error');
    return { configured: true, connected: false };
  }
}

async function loadBalance() {
  const valueEl = $('#balanceValue');
  const metaEl = $('#balanceMeta');
  const fill = $('#usageFill');
  if (!state.token) {
    valueEl.textContent = 'Not configured';
    metaEl.textContent = 'Add your Apify API key below.';
    fill.style.width = '0%';
    return;
  }
  valueEl.textContent = '…';
  metaEl.textContent = 'Fetching from Apify…';
  try {
    const b = await api('/api/apify/balance', { method: 'POST', body: { token: state.token } });
    valueEl.textContent = b.remainingMonthlyUsageUsd !== null
      ? fmtUsd(b.remainingMonthlyUsageUsd)
      : fmtUsd(b.maxMonthlyUsageUsd);
    const parts = [];
    if (b.maxMonthlyUsageUsd !== null) parts.push(`${fmtUsd(b.usedMonthlyUsageUsd)} used of ${fmtUsd(b.maxMonthlyUsageUsd)}`);
    if (b.cycleEnd) parts.push(`renews ${fmtDate(b.cycleEnd)}`);
    metaEl.textContent = parts.join(' · ') || 'Remaining monthly usage budget';
    fill.style.width = `${b.usagePercent ? Math.round(b.usagePercent) : 0}%`;
  } catch (err) {
    valueEl.textContent = '—';
    metaEl.textContent = err.message;
    fill.style.width = '0%';
  }
}

/* ------------------------------------------------------------------ */
/* api key panel                                                      */
/* ------------------------------------------------------------------ */

function renderKeyPanel() {
  const statusEl = $('#keyStatus');
  const removeBtn = $('#removeKeyBtn');
  const input = $('#apiKeyInput');
  if (state.token) {
    statusEl.textContent = 'Configured — stored in this browser';
    statusEl.classList.remove('muted');
    removeBtn.hidden = false;
    input.placeholder = '•••••••••••• (key saved)';
  } else {
    statusEl.textContent = 'Not configured';
    statusEl.classList.add('muted');
    removeBtn.hidden = true;
    input.placeholder = 'apify_api_xxxxxxxxxxxxxxxxxxxx';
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
  if (!token) { showKeyAlert('Enter your Apify API token first.'); return; }
  btn.disabled = true;
  const original = btn.textContent;
  btn.textContent = 'Validating…';
  try {
    const res = await api('/api/apify/test', { method: 'POST', body: { token } });
    if (!res.connected) throw new Error(res.message || 'Token could not be validated.');
    setToken(token);
    input.value = '';
    renderKeyPanel();
    toast(`Key saved${res.user?.username ? ` (@${res.user.username})` : ''}.`, 'success');
    await checkConnection(false);
    loadBalance();
  } catch (err) {
    showKeyAlert(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = original;
  }
}

function removeApiKey() {
  setToken('');
  renderKeyPanel();
  showKeyAlert('');
  setConn('disconnected', 'Apify: not configured');
  loadBalance();
  toast('API key removed.', 'info');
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
/* history (localStorage)                                             */
/* ------------------------------------------------------------------ */

function loadJobs() {
  try {
    const raw = localStorage.getItem(LS_JOBS);
    state.history = raw ? JSON.parse(raw) : [];
  } catch { state.history = []; }
}

function saveJobs() {
  try { localStorage.setItem(LS_JOBS, JSON.stringify(state.history)); } catch { /* ignore */ }
}

function upsertJob(job) {
  const idx = state.history.findIndex((j) => j.id === job.id);
  if (idx >= 0) state.history[idx] = job;
  else state.history.unshift(job);
  // trim to 50 most recent
  state.history = state.history.slice(0, 50);
  saveJobs();
}

/* ------------------------------------------------------------------ */
/* dashboard                                                          */
/* ------------------------------------------------------------------ */

function loadDashboard() {
  loadJobs();
  const totals = { totalEmailsUploaded: 0, totalVerified: 0, valid: 0, invalid: 0, risky: 0, unknown: 0 };
  for (const job of state.history) {
    totals.totalEmailsUploaded += job.totalEmails || 0;
    const s = job.summary || {};
    totals.totalVerified += s.processed || 0;
    totals.valid += s.valid || 0;
    totals.invalid += s.invalid || 0;
    totals.risky += s.risky || 0;
    totals.unknown += s.unknown || 0;
  }
  $('#statUploaded').textContent = fmt(totals.totalEmailsUploaded);
  $('#statVerified').textContent = fmt(totals.totalVerified);
  $('#statValid').textContent = fmt(totals.valid);
  $('#statInvalid').textContent = fmt(totals.invalid);
  $('#statRisky').textContent = fmt(totals.risky);
  $('#statUnknown').textContent = fmt(totals.unknown);
  loadRecentHistory();
}

function loadRecentHistory() {
  const jobs = state.history;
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
}

/* ------------------------------------------------------------------ */
/* CSV parsing (browser)                                              */
/* ------------------------------------------------------------------ */

function parseCsv(text) {
  const rowsRaw = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let i = 0;
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  for (; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += c;
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ',') {
      row.push(field); field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.length > 1 || row[0] !== '') rowsRaw.push(row);
      row = [];
    } else {
      field += c;
    }
  }
  if (field !== '' || row.length) { row.push(field); rowsRaw.push(row); }
  if (!rowsRaw.length) throw new Error('The CSV file is empty.');

  const headerRow = rowsRaw[0];
  const width = rowsRaw.reduce((m, r) => Math.max(m, r.length), 0);
  const columns = [];
  for (let c = 0; c < width; c++) {
    let name = (headerRow[c] ?? '').toString().trim() || `Column ${c + 1}`;
    let base = name, suffix = 2;
    while (columns.includes(name)) { name = `${base} (${suffix})`; suffix++; }
    columns.push(name);
  }
  const rows = rowsRaw.slice(1).map((r) => {
    const obj = {};
    columns.forEach((col, idx) => { obj[col] = r[idx] === undefined ? '' : String(r[idx]); });
    return obj;
  });

  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
  const emailCounts = columns.map((col) => {
    let count = 0;
    for (const r of rows) if (EMAIL_RE.test(String(r[col] || '').trim())) count++;
    return { column: col, count };
  });
  const detectedEmailColumn = detectEmailColumn(columns, emailCounts, rows);
  return { columns, rows, emailCounts, detectedEmailColumn, totalRows: rows.length };
}

function detectEmailColumn(columns, emailCounts, rows) {
  const byName = columns.find((c) => /^(e-?mail|email.?address|work.?email|business.?email|contact.?email|email1)$/i.test(c.trim()));
  const sampleSize = Math.max(1, Math.min(rows.length, 200));
  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
  const scored = emailCounts.map((entry) => {
    let hits = 0;
    for (let i = 0; i < sampleSize; i++) if (EMAIL_RE.test(String(rows[i]?.[entry.column] || '').trim())) hits++;
    return { ...entry, sampleRatio: hits / sampleSize };
  }).sort((a, b) => b.sampleRatio - a.sampleRatio || b.count - a.count);

  const best = scored[0];
  if (!best || best.count === 0) {
    if (byName) return { column: byName, confidence: 'low', reason: 'Matched by column name only' };
    return { column: null, confidence: 'none', reason: 'No email-like values found' };
  }
  if (byName && byName === best.column) return { column: best.column, confidence: 'high', reason: 'Column name and values both look like emails' };
  if (best.sampleRatio >= 0.5) {
    return { column: best.column, confidence: best.sampleRatio >= 0.9 ? 'high' : 'medium', reason: `${best.count} rows contain a valid email in "${best.column}"` };
  }
  if (byName) return { column: byName, confidence: 'low', reason: 'Matched by column name only' };
  return { column: best.column, confidence: 'low', reason: `Only ${best.count} rows look like emails` };
}

function extractEmail(value) {
  if (value === null || value === undefined) return '';
  const raw = String(value).trim();
  if (!raw) return '';
  if (/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(raw)) return raw.toLowerCase();
  const m = raw.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
  return m ? m[0].toLowerCase() : '';
}

/* ------------------------------------------------------------------ */
/* upload                                                             */
/* ------------------------------------------------------------------ */

function setupUpload() {
  const dz = $('#dropzone');
  const input = $('#fileInput');
  $('#browseBtn').addEventListener('click', (e) => { e.stopPropagation(); input.click(); });
  dz.addEventListener('click', () => input.click());
  ['dragenter', 'dragover'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add('dragover'); }));
  ['dragleave', 'drop'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove('dragover'); }));
  dz.addEventListener('drop', (e) => { const f = e.dataTransfer.files?.[0]; if (f) handleFile(f); });
  input.addEventListener('change', () => { const f = input.files?.[0]; if (f) handleFile(f); input.value = ''; });

  // Upload mode tabs
  $$('#modeTabs .mode-tab').forEach((tab) => {
    tab.addEventListener('click', () => switchUploadMode(tab.dataset.mode));
  });
  $('#manualEmails').addEventListener('input', updateManualCount);
  $('#startManualBtn').addEventListener('click', startManualVerification);
}

function switchUploadMode(mode) {
  $$('#modeTabs .mode-tab').forEach((t) => t.classList.toggle('active', t.dataset.mode === mode));
  $('#csvPanel').hidden = mode !== 'csv';
  $('#manualPanel').hidden = mode !== 'manual';
  $('#uploadResult').hidden = mode !== 'csv' || !state.upload;
}

function updateManualCount() {
  const { emails, dupeCount } = parseManualEmails($('#manualEmails').value);
  $('#manualCount').textContent = `${emails.length} email${emails.length === 1 ? '' : 's'}`;
  $('#manualDupe').textContent = dupeCount > 0 ? `· ${dupeCount} duplicate${dupeCount === 1 ? '' : 's'} removed` : '';
}

async function handleFile(file) {
  if (!file.name.toLowerCase().endsWith('.csv')) { toast('Please choose a .csv file.', 'error'); return; }
  $('#uploadProgress').hidden = false;
  $('#uploadResult').hidden = true;
  try {
    const text = await file.text();
    const parsed = parseCsv(text);
    state.upload = { filename: file.name, size: file.size, ...parsed };
    renderUpload(state.upload);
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
    return `<option value="${esc(col)}">${esc(col)} (${fmt(entry ? entry.count : 0)} emails)</option>`;
  }).join('');

  const detected = upload.detectedEmailColumn?.column;
  if (detected) select.value = detected;

  updateDetectedMeta(upload, detected, false);
  renderPreview(upload);

  select.onchange = () => updateDetectedMeta(upload, select.value, true);
  $('#startVerifyBtn').onclick = startVerification;
}

function updateDetectedMeta(upload, column, manual) {
  const entry = upload.emailCounts.find((e) => e.column === column);
  $('#metaValidEntries').textContent = fmt(entry ? entry.count : 0);
  $('#metaDetected').textContent = column || '—';
  const hint = $('#detectHint');
  const conf = upload.detectedEmailColumn?.confidence;
  if (manual) hint.textContent = 'Email column selected manually.';
  else if (conf === 'high') hint.textContent = 'Auto-detected with high confidence.';
  else if (conf === 'medium') hint.textContent = 'Auto-detected — please confirm this is correct.';
  else if (conf === 'low') hint.textContent = 'Low confidence — please verify the email column.';
  else hint.textContent = 'No email column detected automatically. Choose one.';
}

function renderPreview(upload) {
  const table = $('#previewTable');
  const cols = upload.columns;
  const preview = upload.rows.slice(0, 100);
  $('#previewNote').textContent = `Showing ${preview.length} of ${fmt(upload.totalRows)} rows · all columns preserved`;
  table.querySelector('thead').innerHTML = `<tr>${cols.map((c) => `<th>${esc(c)}</th>`).join('')}</tr>`;
  table.querySelector('tbody').innerHTML = preview.map((row) =>
    `<tr>${cols.map((c) => `<td class="cell-truncate" title="${esc(row[c])}">${esc(row[c])}</td>`).join('')}</tr>`
  ).join('');
}

/* ------------------------------------------------------------------ */
/* verification                                                       */
/* ------------------------------------------------------------------ */

async function startVerification() {
  if (!state.upload) return;
  if (!state.token) { toast('Add your Apify API key on the Dashboard first.', 'error'); switchView('dashboard'); return; }
  const column = $('#emailColumnSelect').value;
  const emails = [];
  const seen = new Set();
  for (const row of state.upload.rows) {
    const e = extractEmail(row[column]);
    if (e && !seen.has(e)) { seen.add(e); emails.push(e); }
  }
  if (!emails.length) { toast(`No valid emails found in "${column}".`, 'error'); return; }

  await beginVerification({
    emails,
    filename: state.upload.filename,
    emailColumn: column,
    rows: state.upload.rows,
    columns: state.upload.columns,
    btn: $('#startVerifyBtn'),
  });
}

function parseManualEmails(text) {
  const tokens = String(text || '').split(/[\s,;]+/);
  const seen = new Set();
  const valid = [];
  let dupeCount = 0;
  for (const token of tokens) {
    const email = extractEmail(token);
    if (!email) continue;
    if (seen.has(email)) { dupeCount++; continue; }
    seen.add(email);
    valid.push(email);
  }
  return { emails: valid, dupeCount };
}

async function startManualVerification() {
  if (!state.token) { toast('Add your Apify API key on the Dashboard first.', 'error'); switchView('dashboard'); return; }
  const { emails } = parseManualEmails($('#manualEmails').value);
  if (!emails.length) { toast('Paste at least one valid email address.', 'error'); return; }

  const rows = emails.map((e) => ({ Email: e }));
  await beginVerification({
    emails,
    filename: `manual-${emails.length}-emails`,
    emailColumn: 'Email',
    rows,
    columns: ['Email'],
    btn: $('#startManualBtn'),
  });
}

async function beginVerification({ emails, filename, emailColumn, rows, columns, btn }) {
  const original = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner" style="border-top-color:#fff;border-color:rgba(255,255,255,0.3)"></span> Starting…';

  const job = {
    id: `job_${Date.now().toString(36)}`,
    filename,
    emailColumn,
    createdAt: new Date().toISOString(),
    totalEmails: emails.length,
    status: 'starting',
    summary: { total: emails.length, processed: 0, valid: 0, invalid: 0, risky: 0, unknown: 0 },
    progress: 0,
    error: null,
  };
  state.activeJob = job;

  try {
    const start = await api('/api/verify/start', { method: 'POST', body: { token: state.token, emails } });
    Object.assign(state.activeJob, {
      runId: start.runId,
      datasetId: start.datasetId,
      consoleUrl: start.consoleUrl,
      status: 'running',
      emails,
      rows,
      columns,
      results: [],
    });
    upsertJob(stripJob(state.activeJob));
    switchView('verify');
    renderJob(state.activeJob);
    startPolling();
    toast('Verification started.', 'success');
  } catch (err) {
    job.status = 'failed';
    job.error = err.message;
    toast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.innerHTML = original;
  }
}

function stripJob(job) {
  // Keep history small: drop the heavy rows/results, keep summary.
  const { rows, results, ...rest } = job;
  return rest;
}

function startPolling() {
  stopPolling();
  state.pollTimer = setInterval(async () => {
    const job = state.activeJob;
    if (!job || !job.runId) { stopPolling(); return; }
    try {
      const poll = await api('/api/verify/poll', {
        method: 'POST',
        body: { token: state.token, runId: job.runId, datasetId: job.datasetId, emails: job.emails },
      });
      job.results = poll.results || [];
      job.summary = poll.summary;
      job.progress = poll.progress;
      job.stage = poll.status;
      job.consoleUrl = poll.consoleUrl || job.consoleUrl;

      if (poll.status === 'SUCCEEDED') {
        job.status = 'completed';
        job.completedAt = new Date().toISOString();
      } else if (poll.terminal) {
        job.status = 'failed';
        job.error = poll.statusMessage ? `${poll.status}: ${poll.statusMessage}` : `Run ended with status ${poll.status}.`;
      }
      renderJob(job);
      if (poll.terminal) {
        stopPolling();
        upsertJob(stripJob(job));
        loadDashboard();
      } else {
        upsertJob(stripJob(job));
      }
    } catch (err) {
      stopPolling();
      job.status = 'failed';
      job.error = err.message;
      renderJob(job);
    }
  }, 3000);
}

function stopPolling() {
  if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
}

function renderJob(job) {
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
  if (job.error) { alertEl.hidden = false; alertEl.className = 'alert'; alertEl.textContent = job.error; }
  else { alertEl.hidden = true; }

  const running = ['queued', 'starting', 'running'].includes(job.status);
  $('#cancelJobBtn').hidden = !running;
  $('#viewResultsBtn').hidden = job.status !== 'completed';

  if (job.status === 'completed' && state.lastJobStatus !== 'completed') loadResults(1);
  state.lastJobStatus = job.status;
}

/* ------------------------------------------------------------------ */
/* results + export                                                   */
/* ------------------------------------------------------------------ */

const STANDARD_COLUMNS = [
  { label: 'Name', aliases: ['name', 'full name', 'fullname', 'first name', 'firstname', 'contact name', 'contact person', 'contact'] },
  { label: 'Email', aliases: ['email', 'e-mail', 'email address', 'work email', 'business email', 'contact email', 'mail'] },
  { label: 'Company', aliases: ['company', 'company name', 'organization', 'organisation', 'business', 'business name', 'firm'] },
  { label: 'Website', aliases: ['website', 'web site', 'url', 'site', 'web', 'company website', 'domain', 'homepage'] },
];
const RESULT_LABELS = ['Verification Status', 'Verification Score', 'Technical Status', 'Verification Reason', 'Email Domain', 'Disposable', 'Role Account', 'Catch All'];

function normHeader(v) { return String(v ?? '').trim().toLowerCase().replace(/[_\-.]+/g, ' ').replace(/\s+/g, ' '); }

function orderedMapping(columns) {
  const used = new Set();
  const matches = STANDARD_COLUMNS.map((std) => {
    const set = new Set(std.aliases.map(normHeader));
    const found = columns.find((c) => !used.has(c) && set.has(normHeader(c)));
    if (found) { used.add(found); return { label: std.label, sourceKey: found }; }
    return { label: std.label, sourceKey: null };
  });
  const rest = columns.filter((c) => !used.has(c)).map((c) => ({ label: c, sourceKey: c }));
  return [...matches, ...rest];
}

function buildRows(job) {
  const byEmail = new Map((job.results || []).map((r) => [r.email, r]));
  return job.rows.map((row, i) => {
    const email = extractEmail(row[job.emailColumn]);
    const r = email ? byEmail.get(email) : null;
    return {
      ...row,
      __row: i + 1,
      __status: r ? r.status : 'unknown',
      __score: r?.score ?? '',
      __technicalStatus: r?.technicalStatus ?? '',
      __reason: r?.reason ?? '',
      __domain: r?.domain ?? '',
      __disposable: r?.disposable ?? '',
      __role: r?.role ?? '',
      __catchAll: r?.catchAll ?? '',
    };
  });
}

function setupResults() {
  $('#viewResultsBtn').addEventListener('click', () => loadResults(1));
  let t;
  $('#resultSearch').addEventListener('input', (e) => {
    clearTimeout(t);
    t = setTimeout(() => { state.results.search = e.target.value.trim(); loadResults(1); }, 300);
  });
  $$('#statusFilters .filter-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      $$('#statusFilters .filter-chip').forEach((c) => c.classList.remove('active'));
      chip.classList.add('active');
      state.results.status = chip.dataset.status;
      loadResults(1);
    });
  });
  $$('[data-export]').forEach((btn) => btn.addEventListener('click', () => exportCsv(btn.dataset.export)));
}

function loadResults(page) {
  const job = state.activeJob;
  if (!job || !job.rows) { toast('No job selected.', 'error'); return; }
  state.results.page = page;
  $('#resultsPanel').hidden = false;
  let rows = buildRows(job);
  const search = state.results.search.toLowerCase();
  if (search) rows = rows.filter((row) => job.columns.some((c) => String(row[c] ?? '').toLowerCase().includes(search)));
  if (['valid', 'invalid', 'risky', 'unknown'].includes(state.results.status)) rows = rows.filter((r) => r.__status === state.results.status);
  renderResults(job, rows, page);
}

function renderResults(job, rows, page) {
  const mapping = orderedMapping(job.columns);
  const headers = ['#', ...mapping.map((m) => m.label), ...RESULT_LABELS];
  $('#resultsTable thead').innerHTML = `<tr>${headers.map((h) => `<th>${esc(h)}</th>`).join('')}</tr>`;

  const total = rows.length;
  const pageSize = state.results.pageSize;
  const pageRows = rows.slice((page - 1) * pageSize, page * pageSize);

  if (!pageRows.length) {
    $('#resultsTable tbody').innerHTML = `<tr><td colspan="${headers.length}" class="empty">No matching rows.</td></tr>`;
  } else {
    $('#resultsTable tbody').innerHTML = pageRows.map((row) => {
      const cells = [
        `<td>${fmt(row.__row)}</td>`,
        ...mapping.map((m) => { const v = m.sourceKey ? row[m.sourceKey] : ''; return `<td class="cell-truncate" title="${esc(v)}">${esc(v)}</td>`; }),
        `<td>${badge(row.__status)}</td>`,
        `<td>${row.__score === '' ? '—' : esc(row.__score)}</td>`,
        ...['__technicalStatus', '__reason', '__domain', '__disposable', '__role', '__catchAll'].map((k) => {
          const v = row[k];
          return `<td>${v === '' || v === null || v === undefined ? '—' : esc(String(v))}</td>`;
        }),
      ];
      return `<tr>${cells.join('')}</tr>`;
    }).join('');
  }

  const pages = Math.max(1, Math.ceil(total / pageSize));
  const pager = $('#resultsPager');
  pager.innerHTML = `<span>${fmt(total)} rows · page ${page} of ${pages}</span>
    <button ${page <= 1 ? 'disabled' : ''} data-page="${page - 1}">Prev</button>
    <button ${page >= pages ? 'disabled' : ''} data-page="${page + 1}">Next</button>`;
  $$('button[data-page]', pager).forEach((b) => b.addEventListener('click', () => loadResults(Number(b.dataset.page))));
}

function exportCsv(filter) {
  const job = state.activeJob;
  if (!job || !job.rows) { toast('No results to export.', 'error'); return; }
  let rows = buildRows(job);
  if (['valid', 'invalid', 'risky', 'unknown'].includes(filter)) rows = rows.filter((r) => r.__status === filter);

  const mapping = orderedMapping(job.columns);
  const header = [...mapping.map((m) => m.label), ...RESULT_LABELS];
  const csvRows = [header];
  for (const row of rows) {
    const out = mapping.map((m) => (m.sourceKey ? row[m.sourceKey] ?? '' : ''));
    out.push(row.__status, row.__score, row.__technicalStatus, row.__reason, row.__domain,
      row.__disposable === '' ? '' : String(row.__disposable),
      row.__role === '' ? '' : String(row.__role),
      row.__catchAll === '' ? '' : String(row.__catchAll));
    csvRows.push(out);
  }
  const csv = csvRows.map((r) => r.map(csvCell).join(',')).join('\r\n');
  const blob = new Blob([`\uFEFF${csv}`], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const base = (job.filename.replace(/\.csv$/i, '') || 'verilavender').replace(/[^a-zA-Z0-9_-]+/g, '_');
  const a = document.createElement('a');
  a.href = url;
  a.download = `${base}-${filter || 'complete'}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function csvCell(value) {
  const s = String(value ?? '');
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  if (/[",\r\n]/.test(safe)) return `"${safe.replace(/"/g, '""')}"`;
  return safe;
}

/* ------------------------------------------------------------------ */
/* history view                                                       */
/* ------------------------------------------------------------------ */

function loadHistory() {
  loadJobs();
  const tbody = $('#historyTable tbody');
  if (!state.history.length) {
    tbody.innerHTML = '<tr><td colspan="6" class="empty">No verification jobs yet.</td></tr>';
    return;
  }
  tbody.innerHTML = state.history.map((job) => {
    const s = job.summary || {};
    const done = job.status === 'completed';
    const downloads = done
      ? `<div class="export-group">
           <button class="btn btn-light btn-sm" data-open-job="${job.id}">Open</button>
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

  $$('[data-open-job]', tbody).forEach((btn) => {
    btn.addEventListener('click', () => {
      const job = state.history.find((j) => j.id === btn.dataset.openJob);
      if (!job) return;
      // History only stores summary, not full rows — reopen shows what we have.
      state.activeJob = job;
      state.lastJobStatus = null;
      switchView('verify');
      renderJob(job);
      if (job.rows) loadResults(1);
      else toast('Full row data is not stored in history. Export was available at completion.', 'info');
    });
  });
}

/* ------------------------------------------------------------------ */
/* init                                                               */
/* ------------------------------------------------------------------ */

function init() {
  loadToken();
  loadJobs();

  $$('.nav-item').forEach((btn) => btn.addEventListener('click', () => switchView(btn.dataset.view)));
  $$('[data-goto]').forEach((btn) => btn.addEventListener('click', () => switchView(btn.dataset.goto)));
  $('#menuBtn').addEventListener('click', () => $('#sidebar').classList.toggle('open'));
  $('#testConnBtn').addEventListener('click', async () => { const r = await checkConnection(true); if (r?.connected) loadBalance(); });
  $('#refreshBalanceBtn').addEventListener('click', loadBalance);
  $('#refreshHistoryBtn').addEventListener('click', loadHistory);
  $('#saveKeyBtn').addEventListener('click', saveApiKey);
  $('#removeKeyBtn').addEventListener('click', removeApiKey);
  $('#apiKeyInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') saveApiKey(); });
  $('#cancelJobBtn').addEventListener('click', () => { stopPolling(); toast('Stopped polling. The Apify run continues on the server.', 'info'); });

  setupUpload();
  setupResults();
  renderKeyPanel();
  checkConnection(false);
  loadDashboard();
  loadBalance();
  switchView('dashboard');
}

document.addEventListener('DOMContentLoaded', init);
