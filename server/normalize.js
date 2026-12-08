import { extractEmail } from './csv.js';

function pick(obj, names) {
  for (const name of names) {
    if (obj && obj[name] !== undefined && obj[name] !== null && obj[name] !== '') return obj[name];
  }
  return undefined;
}

export function normalizeStatus(item) {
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
    return 'risky';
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

export function normalizeItem(item, fallbackEmail) {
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

export function dedupeItems(items, requestedEmails) {
  const requested = Array.isArray(requestedEmails) && requestedEmails.length
    ? new Set(requestedEmails)
    : null;
  const byEmail = new Map();
  let index = 0;
  for (const item of items) {
    const fallback = requestedEmails ? requestedEmails[index] : undefined;
    const normalized = normalizeItem(item, fallback);
    const isRequested = requested ? requested.has(normalized.email) : Boolean(normalized.email);
    if (normalized.email && isRequested && !byEmail.has(normalized.email)) {
      byEmail.set(normalized.email, normalized);
    }
    index += 1;
  }
  return [...byEmail.values()];
}
