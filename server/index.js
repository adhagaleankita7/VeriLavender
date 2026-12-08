import express from 'express';
import multer from 'multer';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config, isApifyConfigured, setRuntimeApifyToken, getApifyTokenState } from './config.js';
import { parseCsvBuffer, sendCsv } from './csv.js';
import * as store from './store.js';
import * as apify from './apify.js';
import { startVerification, cancelJob, buildResultRows, rowsForExport, publicJob } from './verify.js';
import { startJob, pollJob } from './verify-core.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const publicDir = path.join(rootDir, 'public');

const STANDARD_COLUMNS = [
  { label: 'Name', aliases: ['name', 'full name', 'fullname', 'first name', 'firstname', 'contact name', 'contact person', 'contact'] },
  { label: 'Email', aliases: ['email', 'e-mail', 'email address', 'work email', 'business email', 'contact email', 'mail'] },
  { label: 'Company', aliases: ['company', 'company name', 'organization', 'organisation', 'business', 'business name', 'firm'] },
  { label: 'Website', aliases: ['website', 'web site', 'url', 'site', 'web', 'company website', 'domain', 'homepage'] },
];

function normHeader(value) {
  return String(value ?? '').trim().toLowerCase().replace(/[_\-.]+/g, ' ').replace(/\s+/g, ' ');
}

/**
 * Builds the ordered column mapping: Name, Email, Company, Website first
 * (matched case/alias-insensitively), then any remaining original columns.
 * Missing standard columns are returned with a null source so they render
 * as empty columns, keeping export structure consistent.
 */
function orderedColumnMapping(columns) {
  const used = new Set();
  const matches = [];
  for (const std of STANDARD_COLUMNS) {
    const aliasSet = new Set(std.aliases.map(normHeader));
    let found = null;
    for (const col of columns) {
      if (used.has(col)) continue;
      if (aliasSet.has(normHeader(col))) { found = col; break; }
    }
    if (found) {
      used.add(found);
      matches.push({ label: std.label, sourceKey: found });
    } else {
      matches.push({ label: std.label, sourceKey: null });
    }
  }
  const remainder = columns.filter((c) => !used.has(c)).map((c) => ({ label: c, sourceKey: c }));
  return [...matches, ...remainder];
}

const RESULT_COLUMN_DEFS = [
  { key: '__status', label: 'Verification Status' },
  { key: '__score', label: 'Verification Score' },
  { key: '__technicalStatus', label: 'Technical Status' },
  { key: '__reason', label: 'Verification Reason' },
  { key: '__domain', label: 'Email Domain' },
  { key: '__disposable', label: 'Disposable' },
  { key: '__role', label: 'Role Account' },
  { key: '__catchAll', label: 'Catch All' },
];

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));

function publicUpload(upload, previewLimit = 100) {
  return {
    id: upload.id,
    filename: upload.filename,
    size: upload.size,
    uploadedAt: upload.uploadedAt,
    columns: upload.columns,
    emailCounts: upload.emailCounts,
    detectedEmailColumn: upload.detectedEmailColumn,
    totalRows: upload.totalRows,
    preview: (upload.rows || []).slice(0, previewLimit),
  };
}

function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

/* ------------------------------- meta ------------------------------- */

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, apifyConfigured: isApifyConfigured() });
});

app.get('/api/config', async (_req, res) => {
  let actor = null;
  if (isApifyConfigured()) {
    try {
      actor = await apify.getActorInfo();
    } catch (err) {
      actor = { error: err.message };
    }
  }
  res.json({
    apifyConfigured: isApifyConfigured(),
    actorId: config.actorId,
    actor,
    maxUploadMb: config.maxUploadMb,
    maxEmailsPerJob: config.maxEmailsPerJob,
    pollIntervalMs: config.pollIntervalMs,
  });
});

/* --------------------------- apify token ---------------------------- */

// Reports whether a token is configured and where it came from — never the token itself.
app.get('/api/apify/token', (_req, res) => {
  const { source } = getApifyTokenState();
  res.json({
    configured: isApifyConfigured(),
    source,
  });
});

// Save a token from the dashboard. The token is stored server-side only and
// is never returned in any response.
app.put('/api/apify/token', asyncRoute(async (req, res) => {
  const token = String(req.body?.token ?? '').trim();
  if (!token) return res.status(400).json({ error: 'Enter an Apify API token.' });
  if (!/^[A-Za-z0-9_-]{20,}$/.test(token)) {
    return res.status(400).json({ error: 'That does not look like a valid Apify API token.' });
  }

  // Validate against Apify before persisting so bad tokens are not saved.
  setRuntimeApifyToken(token);
  const test = await apify.testConnection();
  if (!test.connected) {
    setRuntimeApifyToken('');
    return res.status(400).json({ error: test.message || 'Could not validate the token with Apify.' });
  }

  await store.saveSettings({ apifyToken: token });
  res.json({ configured: true, source: 'saved', user: test.user || null });
}));

app.delete('/api/apify/token', asyncRoute(async (_req, res) => {
  setRuntimeApifyToken('');
  await store.saveSettings({ apifyToken: null });
  res.json({ configured: isApifyConfigured(), source: getApifyTokenState().source });
}));

/* ------------------------------ apify ------------------------------- */

app.get('/api/apify/status', asyncRoute(async (req, res) => {
  const result = await apify.testConnection(req.query?.token || undefined);
  res.status(200).json(result);
}));

app.post('/api/apify/test', asyncRoute(async (req, res) => {
  const result = await apify.testConnection(req.body?.token || undefined);
  res.json(result);
}));

app.get('/api/apify/balance', asyncRoute(async (req, res) => {
  const token = req.query?.token || undefined;
  if (!token && !isApifyConfigured()) {
    return res.status(503).json({
      error: 'No Apify token configured. Add your token in the dashboard.',
      type: 'not-configured',
    });
  }
  try {
    const balance = await apify.getAccountBalance(token);
    res.json(balance);
  } catch (err) {
    res.status(err.status && err.status >= 400 ? err.status : 502).json({
      error: err.message,
      type: err.type || 'error',
    });
  }
}));

app.post('/api/apify/balance', asyncRoute(async (req, res) => {
  const token = req.body?.token || undefined;
  if (!token && !isApifyConfigured()) {
    return res.status(503).json({
      error: 'No Apify token configured. Add your token in the dashboard.',
      type: 'not-configured',
    });
  }
  try {
    const balance = await apify.getAccountBalance(token);
    res.json(balance);
  } catch (err) {
    res.status(err.status && err.status >= 400 ? err.status : 502).json({
      error: err.message,
      type: err.type || 'error',
    });
  }
}));

/* ------------------------- stateless verify ------------------------- */

app.post('/api/verify/start', asyncRoute(async (req, res) => {
  const token = req.body?.token || undefined;
  if (!token && !isApifyConfigured()) {
    return res.status(503).json({ error: 'No Apify token configured. Add your token in the dashboard.', type: 'not-configured' });
  }
  try {
    const job = await startJob({ emails: req.body?.emails || [], token });
    res.status(201).json(job);
  } catch (err) {
    res.status(err.statusCode || err.status || 500).json({ error: err.message });
  }
}));

app.post('/api/verify/poll', asyncRoute(async (req, res) => {
  const token = req.body?.token || undefined;
  const body = req.body || {};
  if (!token && !isApifyConfigured()) {
    return res.status(503).json({ error: 'No Apify token configured.', type: 'not-configured' });
  }
  if (!body.runId) return res.status(400).json({ error: 'runId is required.' });
  try {
    const result = await pollJob({
      runId: body.runId,
      datasetId: body.datasetId || null,
      emails: body.emails || [],
      token,
    });
    res.json(result);
  } catch (err) {
    res.status(err.status && err.status >= 400 ? err.status : 502).json({ error: err.message });
  }
}));

/* ------------------------------ stats ------------------------------- */

app.get('/api/stats', asyncRoute(async (_req, res) => {
  const stats = await store.getDashboardStats();
  res.json(stats);
}));

/* ------------------------------ uploads ----------------------------- */

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: config.maxUploadMb * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    const name = (file.originalname || '').toLowerCase();
    const okType = [
      'text/csv',
      'application/csv',
      'application/vnd.ms-excel',
      'text/plain',
      'application/octet-stream',
    ].includes(file.mimetype);
    if (name.endsWith('.csv') || okType) return cb(null, true);
    cb(new Error('Only CSV files are supported.'));
  },
});

app.post('/api/uploads', (req, res, next) => {
  upload.single('file')(req, res, (err) => {
    if (err) {
      const message =
        err.code === 'LIMIT_FILE_SIZE'
          ? `File is too large. Maximum size is ${config.maxUploadMb} MB.`
          : err.message || 'Upload failed.';
      return res.status(400).json({ error: message });
    }
    next();
  });
}, asyncRoute(async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No file was uploaded. Please choose a CSV file.' });
  }
  let parsed;
  try {
    parsed = parseCsvBuffer(req.file.buffer);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  const record = {
    id: store.newId('upl'),
    filename: req.file.originalname,
    size: req.file.size,
    uploadedAt: new Date().toISOString(),
    columns: parsed.columns,
    rows: parsed.rows,
    emailCounts: parsed.emailCounts,
    detectedEmailColumn: parsed.detectedEmailColumn,
    totalRows: parsed.totalRows,
  };
  await store.saveUpload(record);
  res.status(201).json(publicUpload(record));
}));

app.get('/api/uploads/:id', asyncRoute(async (req, res) => {
  const record = await store.getUpload(req.params.id);
  if (!record) return res.status(404).json({ error: 'Upload not found.' });
  res.json(publicUpload(record));
}));

app.patch('/api/uploads/:id', asyncRoute(async (req, res) => {
  const record = await store.getUpload(req.params.id);
  if (!record) return res.status(404).json({ error: 'Upload not found.' });
  const { emailColumn } = req.body || {};
  if (!emailColumn || !record.columns.includes(emailColumn)) {
    return res.status(400).json({ error: 'Please choose a valid email column.' });
  }
  record.detectedEmailColumn = {
    column: emailColumn,
    confidence: 'manual',
    reason: 'Selected manually',
  };
  await store.saveUpload(record);
  res.json(publicUpload(record));
}));

/* ------------------------------- jobs ------------------------------- */

app.get('/api/jobs', asyncRoute(async (_req, res) => {
  const jobs = await store.listJobs();
  res.json({ jobs });
}));

app.post('/api/jobs', asyncRoute(async (req, res) => {
  if (!isApifyConfigured()) {
    return res.status(503).json({
      error: 'Apify is not configured. Add APIFY_TOKEN to the server .env file before starting verification.',
      type: 'not-configured',
    });
  }
  const { uploadId, emailColumn } = req.body || {};
  if (!uploadId) return res.status(400).json({ error: 'uploadId is required.' });
  const record = await store.getUpload(uploadId);
  if (!record) return res.status(404).json({ error: 'Upload not found.' });

  try {
    const job = await startVerification({ upload: record, emailColumn });
    res.status(201).json(job);
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message, ...(err.extra || {}) });
  }
}));

app.get('/api/jobs/:id', asyncRoute(async (req, res) => {
  const job = await store.getJob(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found.' });
  res.json(publicJob(job));
}));

app.post('/api/jobs/:id/cancel', asyncRoute(async (req, res) => {
  const job = await store.getJob(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found.' });
  const cancelled = cancelJob(req.params.id);
  if (!cancelled) {
    return res.status(409).json({ error: 'This job is not currently running.' });
  }
  res.json({ cancelled: true });
}));

app.get('/api/jobs/:id/results', asyncRoute(async (req, res) => {
  const job = await store.getJob(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found.' });
  const record = await store.getUpload(job.uploadId);
  if (!record) return res.status(404).json({ error: 'Original upload data is no longer available.' });

  const page = Math.max(1, Number(req.query.page) || 1);
  const pageSize = Math.min(500, Math.max(1, Number(req.query.pageSize) || 50));
  const status = String(req.query.status || '').toLowerCase();
  const search = String(req.query.search || '').trim().toLowerCase();

  const statusCounts = { valid: 0, invalid: 0, risky: 0, unknown: 0 };
  for (const r of job.results || []) {
    if (statusCounts[r.status] !== undefined) statusCounts[r.status] += 1;
  }

  let rows = buildResultRows(job, record);
  if (search) {
    rows = rows.filter((row) =>
      record.columns.some((col) => String(row[col] ?? '').toLowerCase().includes(search))
    );
  }
  if (['valid', 'invalid', 'risky', 'unknown'].includes(status)) {
    rows = rows.filter((row) => row.__status === status);
  }

  const total = rows.length;
  const start = (page - 1) * pageSize;
  const pageRows = rows.slice(start, start + pageSize);

  res.json({
    columns: record.columns,
    columnOrder: orderedColumnMapping(record.columns),
    resultColumns: RESULT_COLUMN_DEFS,
    rows: pageRows,
    total,
    page,
    pageSize,
    statusCounts,
    jobStatus: job.status,
  });
}));

app.get('/api/jobs/:id/export', asyncRoute(async (req, res) => {
  const job = await store.getJob(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found.' });
  const record = await store.getUpload(job.uploadId);
  if (!record) return res.status(404).json({ error: 'Original upload data is no longer available.' });

  const filter = String(req.query.filter || 'all').toLowerCase();
  const statusFilter = ['valid', 'invalid', 'risky', 'unknown'].includes(filter) ? filter : '';
  const rows = rowsForExport(job, record, statusFilter);

  const mapping = orderedColumnMapping(record.columns);
  // Remap each row onto the ordered column labels; missing standard columns are blank.
  const orderedRows = rows.map((row) => {
    const out = {};
    for (const m of mapping) out[m.label] = m.sourceKey ? row[m.sourceKey] ?? '' : '';
    for (const def of RESULT_COLUMN_DEFS) out[def.label] = row[def.label] ?? '';
    return out;
  });

  const base = (record.filename.replace(/\.csv$/i, '') || 'verilavender').replace(/[^a-zA-Z0-9_-]+/g, '_');
  const label = statusFilter ? statusFilter : 'complete';
  const filename = `${base}-${label}.csv`;
  const columns = [...mapping.map((m) => m.label), ...RESULT_COLUMN_DEFS.map((c) => c.label)];
  sendCsv(res, filename, columns, orderedRows);
}));

/* ------------------------------ static ------------------------------ */

app.use(express.static(publicDir, { extensions: ['html'] }));

app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/')) return next();
  res.sendFile(path.join(publicDir, 'index.html'));
});

/* --------------------------- error handling ------------------------- */

app.use((req, res) => {
  res.status(404).json({ error: 'Not found.' });
});

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, _next) => {
  console.error('[error]', err.message);
  const status = err.statusCode || err.status || 500;
  res.status(status).json({ error: err.message || 'Internal server error.' });
});

/* ------------------------------- boot ------------------------------- */

async function boot() {
  await store.initStore();
  // A token saved from the dashboard takes precedence over the .env value.
  const settings = await store.readSettings();
  if (settings.apifyToken) setRuntimeApifyToken(settings.apifyToken);
  app.listen(config.port, () => {
    console.log(`VeriLavender running at http://localhost:${config.port}`);
    console.log(`Apify token: ${isApifyConfigured() ? 'configured' : 'NOT configured'}`);
    if (!isApifyConfigured()) {
      console.warn('Add an Apify token from the dashboard, or set APIFY_TOKEN in .env.');
    }
  });
}

boot().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
