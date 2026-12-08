import { config } from './config.js';
import * as store from './store.js';
import * as apify from './apify.js';
import { extractEmail } from './csv.js';

const ACTIVE = ['queued', 'starting', 'running'];
const runners = new Map(); // jobId -> controller

/* ------------------------------------------------------------------ */
/* status normalisation                                                */
/* ------------------------------------------------------------------ */

function pick(obj, names) {
  for (const name of names) {
    if (obj && obj[name] !== undefined && obj[name] !== null && obj[name] !== '') return obj[name];
  }
  return undefined;
}

function normalizeStatus(item) {
  const technical = String(
    pick(item, ['technical_status', 'technicalStatus', 'technical', 'smtp_status']) ?? ''
  ).toLowerCase();
  const business = String(
    pick(item, ['status', 'result', 'verdict', 'resultclass', 'resultClass', 'validity']) ?? ''
  ).toLowerCase();

  const truthy = (v) => v === true || String(v).toLowerCase() === 'true';
  const falsy = (v) => v === false || String(v).toLowerCase() === 'false';

  if (['valid', 'deliverable', 'ok', 'safe'].includes(technical)) return 'valid';
  if (['invalid', 'undeliverable', 'bad', 'error'].includes(technical)) return 'invalid';
  if (['catch_all', 'catch-all', 'catchall', 'disposable', 'risky', 'unknown_status'].includes(technical)) {
    return technical === 'disposable' ? 'risky' : 'risky';
  }
  if (technical === 'unknown') return 'unknown';

  if (['good', 'valid', 'deliverable', 'safe', 'ok'].includes(business)) return 'valid';
  if (['bad', 'invalid', 'undeliverable', 'bounced', 'do_not_send'].includes(business)) return 'invalid';
  if (['risky', 'catch_all', 'catch-all', 'accept_all', 'unknown_status', 'disposable'].includes(business)) {
    return 'risky';
  }
  if (['unknown', 'unverified', 'pending'].includes(business)) return 'unknown';

  if (truthy(pick(item, ['is_valid', 'isValid', 'deliverable', 'valid']))) return 'valid';
  if (falsy(pick(item, ['is_valid', 'isValid', 'deliverable', 'valid']))) return 'invalid';

  return 'unknown';
}

function normalizeItem(item, fallbackEmail) {
  const email = extractEmail(
    pick(item, ['email', 'emailAddress', 'email_address', 'address', 'input', 'query']) ?? fallbackEmail
  );
  const status = normalizeStatus(item);
  const scoreRaw = pick(item, ['score', 'quality_score', 'qualityScore', 'deliverability_score']);
  const score = Number.isFinite(Number(scoreRaw)) ? Number(scoreRaw) : null;
  const reason =
    pick(item, ['reason', 'verification_reason', 'primary_reason', 'message', 'error']) ?? null;
  const domain = pick(item, ['domain']) ?? (email.includes('@') ? email.split('@')[1] : null);

  return {
    email,
    status,
    technicalStatus: pick(item, ['technical_status', 'technicalStatus']) ?? null,
    businessStatus: pick(item, ['status', 'result', 'verdict']) ?? null,
    score,
    reason: reason === 'none' || reason === '' ? null : reason,
    domain: domain || null,
    free: pick(item, ['free', 'is_free_provider']) ?? null,
    role: pick(item, ['role', 'is_role_based']) ?? null,
    disposable: pick(item, ['disposable', 'is_disposable']) ?? null,
    catchAll: pick(item, ['catch_all', 'catchAll', 'catch_all_domain']) ?? null,
    hasTag: pick(item, ['has_tag', 'hasTag']) ?? null,
    error: pick(item, ['error']) ?? null,
    raw: item,
  };
}

/* ------------------------------------------------------------------ */
/* job helpers                                                         */
/* ------------------------------------------------------------------ */

function emptySummary(total) {
  return { total, processed: 0, valid: 0, invalid: 0, risky: 0, unknown: 0 };
}

export function summarize(results, total) {
  const summary = emptySummary(total);
  for (const result of results) {
    if (result.status === 'valid') summary.valid += 1;
    else if (result.status === 'invalid') summary.invalid += 1;
    else if (result.status === 'risky') summary.risky += 1;
    else summary.unknown += 1;
  }
  summary.processed = results.length;
  return summary;
}

function publicJob(job) {
  return {
    ...store.toMeta(job),
    // never expose raw verification blobs or the token from job records
  };
}

async function patchJob(jobId, patch) {
  const job = await store.getJob(jobId);
  if (!job) return null;
  Object.assign(job, patch, { updatedAt: new Date().toISOString() });
  await store.saveJob(job);
  return job;
}

/* ------------------------------------------------------------------ */
/* verification runner                                                 */
/* ------------------------------------------------------------------ */

export async function startVerification({ upload, emailColumn }) {
  const column = emailColumn || upload.detectedEmailColumn?.column;
  if (!column || !upload.columns.includes(column)) {
    throw httpError(400, 'Please choose a valid email column before starting verification.');
  }

  const active = await store.findActiveJob(upload.id, column);
  if (active) {
    throw httpError(409, 'A verification job for this file and column is already running.', {
      jobId: active.id,
    });
  }

  const emails = [];
  const seen = new Set();
  for (const row of upload.rows) {
    const email = extractEmail(row[column]);
    if (email && !seen.has(email)) {
      seen.add(email);
      emails.push(email);
    }
  }

  if (!emails.length) {
    throw httpError(400, `No valid email addresses were found in column "${column}".`);
  }
  if (emails.length > config.maxEmailsPerJob) {
    throw httpError(400, `This file has ${emails.length} unique emails, above the ${config.maxEmailsPerJob} limit.`);
  }

  const now = new Date().toISOString();
  const job = {
    id: store.newId('job'),
    uploadId: upload.id,
    filename: upload.filename,
    emailColumn: column,
    actorId: config.actorId,
    status: 'queued',
    stage: 'Queued',
    createdAt: now,
    updatedAt: now,
    startedAt: null,
    completedAt: null,
    runId: null,
    datasetId: null,
    consoleUrl: null,
    totalRows: upload.rows.length,
    totalEmails: emails.length,
    emails,
    results: [],
    summary: emptySummary(emails.length),
    progress: 0,
    error: null,
    warning: null,
  };
  await store.saveJob(job);

  runner(job.id).catch((err) => {
    console.error(`[job ${job.id}] runner crashed:`, err.message);
  });

  return publicJob(job);
}

function httpError(status, message, extra) {
  const err = new Error(message);
  err.statusCode = status;
  err.extra = extra;
  return err;
}

async function runner(jobId) {
  const controller = { cancelled: false };
  runners.set(jobId, controller);
  let job = await store.getJob(jobId);
  if (!job) return;

  try {
    await patchJob(jobId, { status: 'starting', stage: 'Starting Apify Actor' });

    const run = await apify.startActorRun({
      emails: job.emails,
      maxChargeUsd: config.maxChargeUsd,
    });

    job = await patchJob(jobId, {
      status: 'running',
      stage: 'Actor run started',
      runId: run.runId,
      datasetId: run.datasetId,
      consoleUrl: run.consoleUrl,
      startedAt: run.startedAt || new Date().toISOString(),
    });

    let delay = config.pollIntervalMs;
    let lastCount = 0;
    let fetchesSinceProgress = 0;

    for (;;) {
      if (controller.cancelled) {
        await patchJob(jobId, {
          status: 'failed',
          stage: 'Cancelled',
          error: 'Verification was cancelled.',
          completedAt: new Date().toISOString(),
        });
        return;
      }

      await sleep(delay);
      const status = await apify.getRun(job.runId);
      const terminal = ['SUCCEEDED', 'FAILED', 'TIMED-OUT', 'ABORTED'].includes(status.status);

      if (status.datasetId && (terminal || fetchesSinceProgress >= 2)) {
        fetchesSinceProgress = 0;
        try {
          const items = await apify.getDatasetItems(status.datasetId, { limit: job.totalEmails + 1000 });
          const normalized = dedupeItems(items, job.emails);
          if (normalized.length !== lastCount) {
            lastCount = normalized.length;
            await applyResults(jobId, normalized);
          }
        } catch (err) {
          if (terminal) throw err;
          console.warn(`[job ${jobId}] interim dataset fetch failed: ${err.message}`);
        }
      } else {
        fetchesSinceProgress += 1;
      }

      if (terminal) {
        if (status.status !== 'SUCCEEDED') {
          throw new Error(
            status.statusMessage
              ? `Actor run ${status.status}: ${status.statusMessage}`
              : `Actor run ended with status ${status.status}.`
          );
        }
        const items = await apify.getDatasetItems(status.datasetId || job.datasetId, {
          limit: job.totalEmails + 5000,
        });
        const normalized = dedupeItems(items, job.emails);
        if (!normalized.length && job.totalEmails > 0) {
          throw new Error('The Actor finished but returned no verification results.');
        }
        const finished = await applyResults(jobId, normalized);
        const summary = finished.summary;
        const missing = summary.total - summary.processed;
        await patchJob(jobId, {
          status: 'completed',
          stage: 'Completed',
          completedAt: new Date().toISOString(),
          progress: 100,
          warning:
            missing > 0
              ? `${missing} email(s) were not returned by the Actor and are marked Unknown.`
              : null,
        });
        return;
      }

      const cur = await store.getJob(jobId);
      const count = cur?.summary?.processed || 0;
      const ratio = cur?.totalEmails ? count / cur.totalEmails : 0;
      await patchJob(jobId, {
        stage: `Verifying on Apify (${count}/${cur?.totalEmails || 0} results received)`,
        progress: Math.max(cur?.progress || 0, Math.min(95, Math.round(ratio * 100))),
      });

      delay = Math.min(delay + 750, 8000);
    }
  } catch (err) {
    const message = err?.message || 'Verification failed.';
    await patchJob(jobId, {
      status: 'failed',
      stage: 'Failed',
      error: message,
      completedAt: new Date().toISOString(),
    });
    console.error(`[job ${jobId}] failed: ${message}`);
  } finally {
    runners.delete(jobId);
  }
}

function dedupeItems(items, requestedEmails) {
  const requested = new Set(requestedEmails);
  const byEmail = new Map();
  let index = 0;
  for (const item of items) {
    const fallback = requestedEmails[index];
    const normalized = normalizeItem(item, fallback);
    if (normalized.email && requested.has(normalized.email) && !byEmail.has(normalized.email)) {
      byEmail.set(normalized.email, normalized);
    }
    index += 1;
  }
  return [...byEmail.values()];
}

async function applyResults(jobId, normalized) {
  const job = await store.getJob(jobId);
  if (!job) return null;
  const summary = summarize(normalized, job.totalEmails);
  const progress =
    summary.processed >= job.totalEmails ? 100 : Math.round((summary.processed / job.totalEmails) * 95);
  Object.assign(job, {
    results: normalized,
    summary,
    progress: Math.max(job.progress || 0, progress),
    updatedAt: new Date().toISOString(),
  });
  await store.saveJob(job);
  return job;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function cancelJob(jobId) {
  const controller = runners.get(jobId);
  if (controller) controller.cancelled = true;
  return Boolean(controller);
}

/* ------------------------------------------------------------------ */
/* result join (original rows + verification columns)                  */
/* ------------------------------------------------------------------ */

export function buildResultRows(job, upload) {
  const byEmail = new Map((job.results || []).map((r) => [r.email, r]));
  return upload.rows.map((row, index) => {
    const email = extractEmail(row[job.emailColumn]);
    const result = email ? byEmail.get(email) : null;
    return {
      ...row,
      __row: index + 1,
      __email: email,
      __status: result ? result.status : 'unknown',
      __score: result?.score ?? '',
      __technicalStatus: result?.technicalStatus ?? '',
      __reason: result?.reason ?? '',
      __domain: result?.domain ?? '',
      __disposable: result?.disposable ?? '',
      __role: result?.role ?? '',
      __catchAll: result?.catchAll ?? '',
    };
  });
}

export const RESULT_COLUMNS = [
  'Verification Status',
  'Verification Score',
  'Technical Status',
  'Verification Reason',
  'Email Domain',
  'Disposable',
  'Role Account',
  'Catch All',
];

export function rowsForExport(job, upload, statusFilter) {
  const rows = buildResultRows(job, upload).filter(
    (row) => !statusFilter || row.__status === statusFilter
  );
  return rows.map((row) => ({
    ...row,
    'Verification Status': row.__status,
    'Verification Score': row.__score,
    'Technical Status': row.__technicalStatus,
    'Verification Reason': row.__reason,
    'Email Domain': row.__domain,
    Disposable: row.__disposable === '' ? '' : String(row.__disposable),
    'Role Account': row.__role === '' ? '' : String(row.__role),
    'Catch All': row.__catchAll === '' ? '' : String(row.__catchAll),
  }));
}

export { ACTIVE, publicJob };
