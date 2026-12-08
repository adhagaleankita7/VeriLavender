import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from './config.js';

const jobsDir = path.join(config.dataDir, 'jobs');
const uploadsDir = path.join(config.dataDir, 'uploads');
const settingsFile = path.join(config.dataDir, 'settings.json');
const indexFile = path.join(jobsDir, 'index.json');

let indexLock = Promise.resolve();

export async function initStore() {
  await fs.mkdir(jobsDir, { recursive: true });
  await fs.mkdir(uploadsDir, { recursive: true });
  try {
    await fs.access(indexFile);
  } catch {
    await writeJsonAtomic(indexFile, []);
  }
}

async function writeJsonAtomic(file, data) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data), 'utf8');
  try {
    await fs.rename(tmp, file);
  } catch {
    await fs.rm(file, { force: true });
    await fs.rename(tmp, file);
  }
}

async function readJson(file, fallback = null) {
  try {
    const raw = await fs.readFile(file, 'utf8');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function withIndexLock(fn) {
  const run = indexLock.then(fn, fn);
  indexLock = run.catch(() => {});
  return run;
}

export function newId(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

/* ---------------- uploads ---------------- */

export async function saveUpload(upload) {
  await writeJsonAtomic(path.join(uploadsDir, `${upload.id}.json`), upload);
  return upload;
}

export async function getUpload(id) {
  if (!/^[a-zA-Z0-9_-]+$/.test(String(id))) return null;
  return readJson(path.join(uploadsDir, `${id}.json`), null);
}

/* ---------------- jobs ---------------- */

export async function readJobIndex() {
  return (await readJson(indexFile, [])) || [];
}

export async function listJobs() {
  const index = await readJobIndex();
  return index
    .slice()
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
}

export async function getJobMeta(id) {
  const index = await readJobIndex();
  return index.find((j) => j.id === id) || null;
}

export async function getJob(id) {
  if (!/^[a-zA-Z0-9_-]+$/.test(String(id))) return null;
  return readJson(path.join(jobsDir, `${id}.json`), null);
}

export async function saveJob(job) {
  await writeJsonAtomic(path.join(jobsDir, `${job.id}.json`), job);
  await withIndexLock(async () => {
    const index = await readJobIndex();
    const meta = toMeta(job);
    const pos = index.findIndex((j) => j.id === job.id);
    if (pos >= 0) index[pos] = meta;
    else index.push(meta);
    await writeJsonAtomic(indexFile, index);
  });
  return job;
}

export async function findActiveJob(uploadId, emailColumn) {
  const index = await readJobIndex();
  return (
    index.find(
      (j) =>
        j.uploadId === uploadId &&
        j.emailColumn === emailColumn &&
        ['queued', 'starting', 'running'].includes(j.status)
    ) || null
  );
}

export function toMeta(job) {
  return {
    id: job.id,
    uploadId: job.uploadId,
    filename: job.filename,
    emailColumn: job.emailColumn,
    actorId: job.actorId,
    status: job.status,
    stage: job.stage || null,
    createdAt: job.createdAt,
    startedAt: job.startedAt || null,
    completedAt: job.completedAt || null,
    updatedAt: job.updatedAt || job.createdAt,
    runId: job.runId || null,
    datasetId: job.datasetId || null,
    totalEmails: job.totalEmails || 0,
    totalRows: job.totalRows || 0,
    summary: job.summary || { total: 0, processed: 0, valid: 0, invalid: 0, risky: 0, unknown: 0 },
    progress: job.progress || 0,
    error: job.error || null,
    warning: job.warning || null,
  };
}

export async function getDashboardStats() {
  const jobs = await listJobs();
  const finished = jobs.filter((j) => j.status === 'completed');
  const totals = {
    totalEmailsUploaded: 0,
    totalVerified: 0,
    valid: 0,
    invalid: 0,
    risky: 0,
    unknown: 0,
    totalRows: 0,
    jobs: jobs.length,
    completedJobs: finished.length,
    activeJobs: jobs.filter((j) => ['queued', 'starting', 'running'].includes(j.status)).length,
    failedJobs: jobs.filter((j) => j.status === 'failed').length,
  };
  for (const job of jobs) {
    totals.totalEmailsUploaded += job.totalEmails || 0;
    totals.totalRows += job.totalRows || 0;
    const s = job.summary || {};
    totals.valid += s.valid || 0;
    totals.invalid += s.invalid || 0;
    totals.risky += s.risky || 0;
    totals.unknown += s.unknown || 0;
  }
  // Verified = emails whose verification has actually been processed across jobs
  totals.totalVerified = jobs.reduce((sum, job) => sum + (job.summary?.processed || 0), 0);
  return totals;
}

/* ---------------- settings ---------------- */

export async function readSettings() {
  return (await readJson(settingsFile, {})) || {};
}

export async function saveSettings(patch) {
  const current = await readSettings();
  const next = { ...current, ...patch };
  await writeJsonAtomic(settingsFile, next);
  return next;
}
