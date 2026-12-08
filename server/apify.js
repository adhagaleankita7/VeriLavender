import { config, isApifyConfigured } from './config.js';

export class ApifyError extends Error {
  constructor(message, { status, type } = {}) {
    super(message);
    this.name = 'ApifyError';
    this.status = status || null;
    this.type = type || null;
  }
}

function resolveToken(token) {
  return (token || config.apifyToken || '').trim();
}

function authHeaders(token) {
  const t = resolveToken(token);
  if (!t) {
    throw new ApifyError(
      'Apify API token is not configured. Add your token in the dashboard or set APIFY_TOKEN on the server.',
      { status: 503, type: 'not-configured' }
    );
  }
  return {
    Authorization: `Bearer ${t}`,
    'Content-Type': 'application/json',
  };
}

async function apifyFetch(path, { method = 'GET', body, timeoutMs = 30000, token } = {}) {
  const url = `${config.apifyBaseUrl}${path}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  try {
    response = await fetch(url, {
      method,
      headers: authHeaders(token),
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (err) {
    if (err.name === 'AbortError') {
      throw new ApifyError('Apify request timed out. Please try again.', { type: 'timeout' });
    }
    throw new ApifyError(`Could not reach Apify: ${err.message}`, { type: 'network' });
  } finally {
    clearTimeout(timer);
  }

  const text = await response.text();
  let payload = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }

  if (!response.ok) {
    const apiError = payload?.error;
    const message =
      apiError?.message ||
      `Apify returned HTTP ${response.status} ${response.statusText || ''}`.trim();
    throw new ApifyError(message, {
      status: response.status,
      type: apiError?.type || 'http-error',
    });
  }

  return payload;
}

export function actorPath(actorId) {
  // Apify accepts username~actor-name or the internal actor id.
  return encodeURIComponent(actorId.trim().replace('/', '~'));
}

export async function testConnection(token) {
  if (!resolveToken(token)) {
    return {
      configured: false,
      connected: false,
      message: 'No Apify API token is configured.',
    };
  }
  try {
    const payload = await apifyFetch('/users/me', { timeoutMs: 15000, token });
    const user = payload?.data || {};
    return {
      configured: true,
      connected: true,
      user: {
        username: user.username || null,
        userId: user.userId || user.id || null,
        email: user.email || null,
        plan: user.plan?.id || user.plan?.name || user.plan || null,
      },
      message: 'Connected to Apify',
    };
  } catch (err) {
    return {
      configured: true,
      connected: false,
      message: err.message,
      errorType: err.type || 'error',
      status: err.status || null,
    };
  }
}

/**
 * Apify does not expose a literal prepaid "wallet balance" in the public API,
 * so the most accurate account-balance figure we can show is the remaining
 * monthly usage budget from GET /v2/users/me/limits.
 */
export async function getAccountBalance(token) {
  const payload = await apifyFetch('/users/me/limits', { timeoutMs: 20000, token });
  const data = payload?.data || {};
  const cycle = data.monthlyUsageCycle || {};
  const limits = data.limits || {};
  const current = data.current || {};

  const maxUsd = Number(limits.maxMonthlyUsageUsd);
  const usedUsd = Number(current.monthlyUsageUsd);
  const hasValues = Number.isFinite(maxUsd) && Number.isFinite(usedUsd);

  return {
    currency: 'USD',
    source: 'apify.users.me.limits',
    maxMonthlyUsageUsd: Number.isFinite(maxUsd) ? maxUsd : null,
    usedMonthlyUsageUsd: Number.isFinite(usedUsd) ? usedUsd : null,
    remainingMonthlyUsageUsd: hasValues ? Math.max(0, maxUsd - usedUsd) : null,
    usagePercent: hasValues && maxUsd > 0 ? Math.min(100, (usedUsd / maxUsd) * 100) : null,
    cycleStart: cycle.startAt || null,
    cycleEnd: cycle.endAt || null,
    fetchedAt: new Date().toISOString(),
  };
}

export async function startActorRun({ emails, maxChargeUsd, token }) {
  const input = {};
  if (config.emailsAsString) {
    input[config.emailField] = emails.join('\n');
  } else {
    input[config.emailField] = emails;
  }

  const params = new URLSearchParams();
  params.set('timeout', String(config.runTimeoutSecs));
  if (Number.isFinite(maxChargeUsd) && maxChargeUsd > 0) {
    params.set('maxTotalChargeUsd', String(maxChargeUsd));
  }

  const payload = await apifyFetch(
    `/acts/${actorPath(config.actorId)}/runs?${params.toString()}`,
    { method: 'POST', body: input, timeoutMs: 60000, token }
  );
  const run = payload?.data;
  if (!run?.id) {
    throw new ApifyError('Apify did not return a run id.', { type: 'invalid-response' });
  }
  return {
    runId: run.id,
    datasetId: run.defaultDatasetId || null,
    status: run.status,
    consoleUrl: run.consoleUrl || `https://console.apify.com/view/runs/${run.id}`,
    startedAt: run.startedAt || null,
  };
}

export async function getRun(runId, token) {
  const payload = await apifyFetch(`/actor-runs/${encodeURIComponent(runId)}`, {
    timeoutMs: 20000,
    token,
  });
  const run = payload?.data || {};
  return {
    runId: run.id,
    datasetId: run.defaultDatasetId || null,
    status: run.status,
    statusMessage: run.statusMessage || null,
    startedAt: run.startedAt || null,
    finishedAt: run.finishedAt || null,
    usageTotalUsd: run.usageTotalUsd ?? null,
    consoleUrl: run.consoleUrl || `https://console.apify.com/view/runs/${run.id}`,
  };
}

export async function getDatasetItems(datasetId, { limit = 100000, offset = 0, token } = {}) {
  if (!datasetId) return [];
  const all = [];
  let skip = offset;
  const pageSize = 1000;
  // Dataset API has no hard cap per request, but paging keeps responses small.
  for (;;) {
    const remaining = limit - all.length;
    if (remaining <= 0) break;
    const take = Math.min(pageSize, remaining);
    const payload = await apifyFetch(
      `/datasets/${encodeURIComponent(datasetId)}/items?format=json&clean=1&offset=${skip}&limit=${take}`,
      { timeoutMs: 60000, token }
    );
    const items = Array.isArray(payload) ? payload : Array.isArray(payload?.data?.items) ? payload.data.items : [];
    all.push(...items);
    if (items.length < take) break;
    skip += items.length;
  }
  return all;
}

export async function getActorInfo(token) {
  const payload = await apifyFetch(`/acts/${actorPath(config.actorId)}`, { timeoutMs: 15000, token });
  const actor = payload?.data || {};
  return {
    id: actor.id || null,
    name: actor.name || null,
    username: actor.username || null,
    title: actor.title || null,
    pricingModel: actor.pricingInfos?.[0]?.pricingModel || null,
  };
}

export { isApifyConfigured };
