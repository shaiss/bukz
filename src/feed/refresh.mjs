export const DEFAULT_PULL_INTERVAL_HOURS = 3;
// One week. 168 hours is 604_800_000 ms, which is under 2^31-1, so
// setTimeout receives a delay it can represent.
export const MAX_PULL_INTERVAL_HOURS = 168;
export const MS_PER_HOUR = 60 * 60 * 1000;
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

// Locked shape for the startup line when a configured provider cannot
// be used for a background pull. Counts/booleans/reason only — no
// provider names, paths, or error text.
export const PROVIDER_REFRESH_DISABLED = Object.freeze({
  ok: false,
  refresh: false,
  reason: 'provider',
});

// Integer hours. Unset or empty uses the default. 0 disables. 1–168 are
// accepted. The raw value is never echoed — it might have been a secret
// pasted into the wrong variable.
export function parsePullIntervalHours(raw, fallback = DEFAULT_PULL_INTERVAL_HOURS) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const text = typeof raw === 'number' && Number.isInteger(raw) && raw >= 0
    ? String(raw)
    : typeof raw === 'string' ? raw : null;
  if (text === null || !/^\d+$/.test(text)) {
    throw new Error('BUKZ_PULL_INTERVAL_HOURS must be a non-negative integer (0 disables).');
  }
  const hours = Number(text);
  if (hours > MAX_PULL_INTERVAL_HOURS) {
    throw new Error('BUKZ_PULL_INTERVAL_HOURS must be 0–168');
  }
  return hours;
}

export function pullIntervalMs(hours) {
  if (!Number.isInteger(hours) || hours < 1 || hours > MAX_PULL_INTERVAL_HOURS) {
    throw new Error('BUKZ_PULL_INTERVAL_HOURS must be 0–168');
  }
  const ms = hours * MS_PER_HOUR;
  if (ms > MAX_TIMEOUT_MS) {
    throw new Error('BUKZ_PULL_INTERVAL_HOURS must be 0–168');
  }
  return ms;
}

// Scheduled pull for feed-serve. The HTTP handler still never calls YNAB;
// only this timer does. Cadence is wall-clock (the next tick is scheduled
// before the pull starts). A tick already in flight is skipped, so pulls
// never overlap. Failures are swallowed so the last cache stays in place.
// stop() waits for an in-flight pull so a cache write cannot land after
// the caller has closed the HTTP server.
export function startPullRefresh({
  intervalHours,
  pull,
  log = defaultRefreshLog,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
} = {}) {
  const hours = intervalHours ?? 0;
  if (!hours) {
    return { enabled: false, async stop() {} };
  }
  if (typeof pull !== 'function') {
    throw new Error('startPullRefresh requires a pull function');
  }

  const intervalMs = pullIntervalMs(hours);
  let timer = null;
  let stopped = false;
  let inFlight = false;
  let inFlightPromise = null;

  function schedule() {
    if (stopped) return;
    timer = setTimeoutFn(onInterval, intervalMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  function onInterval() {
    if (stopped) return;
    schedule();
    return tick();
  }

  function tick() {
    if (stopped || inFlight) return;
    inFlight = true;
    inFlightPromise = runPull();
    return inFlightPromise;
  }

  async function runPull() {
    try {
      const result = await pull();
      log(refreshLog(result, true));
    } catch (err) {
      // Locked shape only. A mid-refresh provider change uses the same
      // reason line as a startup disable; other failures stay { ok: false }.
      log(err?.reason === 'provider' ? PROVIDER_REFRESH_DISABLED : refreshLog(null, false));
    } finally {
      inFlight = false;
      inFlightPromise = null;
    }
  }

  schedule();

  return {
    enabled: true,
    async stop() {
      stopped = true;
      if (timer != null) {
        clearTimeoutFn(timer);
        timer = null;
      }
      const pending = inFlightPromise;
      if (pending) await pending;
    },
  };
}

// Counts and booleans only. No paths, no provider names, no dates, no
// error text (provider errors can include tokens or account identifiers).
export function refreshLog(result, ok) {
  if (!ok) return { ok: false };
  return {
    ok: true,
    fetched: result?.fetched ?? 0,
    total: result?.total ?? 0,
    incremental: result?.mode === 'incremental',
  };
}

// Default cache only. An explicit `--in` (even when the resolved path
// equals the default cache) is a static snapshot and must not be
// overwritten by a background pull.
export function refreshHoursFor({ dataPath, envValue, cachePath, explicitIn = false } = {}) {
  if (explicitIn || dataPath !== cachePath) return 0;
  return parsePullIntervalHours(envValue);
}

// Honor the serve's configured provider for a background pull. If the
// name is unknown or an existing cache belongs to a different provider,
// refresh is disabled so we never cross-write. The raw requested name
// is never echoed.
export function honorRefreshProvider({
  requested,
  cacheExists = false,
  cacheProvider = null,
  getProviderFn,
} = {}) {
  if (typeof getProviderFn !== 'function') {
    return { ok: false, provider: null };
  }
  let provider;
  try {
    provider = getProviderFn(requested);
  } catch {
    return { ok: false, provider: null };
  }
  if (!provider || typeof provider.fetchTransactions !== 'function' || typeof provider.name !== 'string' || !provider.name) {
    return { ok: false, provider: null };
  }
  if (cacheExists && cacheProvider !== provider.name) {
    return { ok: false, provider: null };
  }
  return { ok: true, provider };
}

// Combine interval + provider rules into one plan. intervalHours is 0
// when refresh is disabled for any reason. reason is 'provider' only
// when the configured provider could not be honored (the case that
// needs a clear log line). Other disable reasons stay silent.
export function planFeedRefresh({
  explicitIn = false,
  dataPath,
  envValue,
  cachePath,
  requestedProvider,
  cacheExists = false,
  cacheProvider = null,
  getProviderFn,
} = {}) {
  const hours = refreshHoursFor({ dataPath, envValue, cachePath, explicitIn });
  if (!hours) {
    return { intervalHours: 0, enabled: false, provider: null, reason: null };
  }
  const honored = honorRefreshProvider({
    requested: requestedProvider,
    cacheExists,
    cacheProvider,
    getProviderFn,
  });
  if (!honored.ok) {
    return { intervalHours: 0, enabled: false, provider: null, reason: 'provider' };
  }
  return { intervalHours: hours, enabled: true, provider: honored.provider, reason: null };
}

function defaultRefreshLog(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}
