import { config } from './config.js';
import { extractEmail } from './csv.js';
import * as apify from './apify.js';
import { dedupeItems } from './normalize.js';

export function uniqueEmails(rawEmails) {
  const seen = new Set();
  const out = [];
  for (const raw of rawEmails) {
    const email = extractEmail(raw);
    if (email && !seen.has(email)) {
      seen.add(email);
      out.push(email);
    }
  }
  return out;
}

export function summarize(results, total) {
  const summary = { total, processed: results.length, valid: 0, invalid: 0, risky: 0, unknown: 0 };
  for (const r of results) {
    if (summary[r.status] !== undefined) summary[r.status] += 1;
    else summary.unknown += 1;
  }
  return summary;
}

export async function startJob({ emails, token }) {
  const unique = uniqueEmails(emails || []);
  if (!unique.length) {
    const err = new Error('No valid email addresses were found.');
    err.statusCode = 400;
    throw err;
  }
  if (unique.length > config.maxEmailsPerJob) {
    const err = new Error(`This file has ${unique.length} unique emails, above the ${config.maxEmailsPerJob} limit.`);
    err.statusCode = 400;
    throw err;
  }
  const run = await apify.startActorRun({
    emails: unique,
    maxChargeUsd: config.maxChargeUsd,
    token,
  });
  return { ...run, totalEmails: unique.length, emails: unique };
}

export async function pollJob({ runId, datasetId, emails, token }) {
  const unique = uniqueEmails(emails || []);
  const status = await apify.getRun(runId, token);
  const dsId = status.datasetId || datasetId;

  let results = [];
  if (dsId) {
    const items = await apify.getDatasetItems(dsId, { limit: unique.length + 1000, token });
    results = dedupeItems(items, unique);
  }

  const terminal = ['SUCCEEDED', 'FAILED', 'TIMED-OUT', 'ABORTED'].includes(status.status);
  const summary = summarize(results, unique.length);

  return {
    runId,
    status: status.status,
    terminal,
    statusMessage: status.statusMessage || null,
    consoleUrl: status.consoleUrl || null,
    results,
    summary,
    progress: unique.length ? Math.min(100, Math.round((summary.processed / unique.length) * 100)) : 0,
  };
}
