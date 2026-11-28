export const DEFAULT_PULL_INTERVAL_HOURS = 3;
// One week. 168 hours is 604_800_000 ms, which is under 2^31-1, so
// setTimeout receives a delay it can represent.
export const MAX_PULL_INTERVAL_HOURS = 168;
export const MS_PER_HOUR = 60 * 60 * 1000;
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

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
export function startPullRefresh({
  intervalHours,
  pull,
  log = defaultRefreshLog,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
} = {}) {
  const hours = intervalHours ?? 0;
  if (!hours) {
    return { enabled: false, stop() {} };
  }
  if (typeof pull !== 'function') {
    throw new Error('startPullRefresh requires a pull function');
  }

  const intervalMs = pullIntervalMs(hours);
  let timer = null;
  let stopped = false;
  let inFlight = false;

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

  async function tick() {
    if (stopped || inFlight) return;
    inFlight = true;
    try {
      const result = await pull();
      log(refreshLog(result, true));
    } catch {
      log(refreshLog(null, false));
    } finally {
      inFlight = false;
    }
  }

  schedule();

  return {
    enabled: true,
    stop() {
      stopped = true;
      if (timer != null) {
        clearTimeoutFn(timer);
        timer = null;
      }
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

// Default cache only. `--in FILE` is a static snapshot (fixtures) and
// must not be overwritten by a background pull.
export function refreshHoursFor({ dataPath, envValue, cachePath } = {}) {
  if (dataPath !== cachePath) return 0;
  return parsePullIntervalHours(envValue);
}

function defaultRefreshLog(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}
