import path from 'node:path';
import dotenv from 'dotenv';

dotenv.config();

function num(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export const config = {
  port: num(process.env.PORT, 3000),
  apifyToken: (process.env.APIFY_TOKEN || '').trim(),
  apifyBaseUrl: (process.env.APIFY_API_BASE_URL || 'https://api.apify.com/v2').replace(/\/+$/, ''),
  actorId: (process.env.APIFY_ACTOR_ID || 'michael.g/email-verifier-validator').trim(),
  emailField: (process.env.APIFY_INPUT_EMAIL_FIELD || 'emails').trim(),
  emailsAsString: String(process.env.APIFY_INPUT_EMAIL_AS_STRING || 'false').toLowerCase() === 'true',
  batchSize: Math.max(1, num(process.env.APIFY_BATCH_SIZE, 5000)),
  maxEmailsPerJob: Math.max(1, num(process.env.APIFY_MAX_EMAILS_PER_JOB, 250000)),
  maxChargeUsd: process.env.APIFY_MAX_CHARGE_USD ? num(process.env.APIFY_MAX_CHARGE_USD, undefined) : undefined,
  runTimeoutSecs: Math.max(60, num(process.env.APIFY_RUN_TIMEOUT_SECS, 1800)),
  pollIntervalMs: Math.max(1000, num(process.env.POLL_INTERVAL_MS, 3000)),
  maxUploadMb: Math.max(1, num(process.env.MAX_UPLOAD_MB, 40)),
  dataDir: path.resolve(process.cwd(), process.env.DATA_DIR || 'data'),
};

export function isApifyConfigured() {
  return Boolean(config.apifyToken);
}
