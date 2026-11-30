import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { parse, out, num } from '../cli.mjs';
import { startFeedServer } from '../feed/server.mjs';
import {
  PROVIDER_REFRESH_DISABLED,
  planFeedRefresh,
  startPullRefresh,
} from '../feed/refresh.mjs';
import { pullCache } from './pull.mjs';
import { getProvider } from '../providers/index.mjs';
import { CACHE_PATH, existsCache, loadData } from '../data.mjs';
import { ROOT } from '../env.mjs';

// Long-running read-only feed for famdash. Prints one JSON line at startup
// (booleans, paths, and the refresh interval — never the API key). Periodic
// refresh lines are counts and booleans only. After that, one counts-only
// line per feed response (items by status, which seal checks tripped).
// Request logs are omitted so we never echo Authorization.
export async function run(argv) {
  const opts = parse(argv, {
    port: { type: 'string' },
    host: { type: 'string' },
    bills: { type: 'string' },
    'allow-non-loopback': { type: 'boolean' },
  });
  // Host policy runs first so a refused bind never depends on the port, and
  // tests can prove the opt-in without listening.
  const allowNonLoopback = feedNonLoopbackAllowed(
    opts['allow-non-loopback'],
    process.env.BUKZ_FEED_ALLOW_NON_LOOPBACK,
  );
  const host = assertFeedHost(opts.host || process.env.BUKZ_FEED_HOST || '127.0.0.1', {
    allowNonLoopback,
  });
  const port = num(opts.port ?? process.env.BUKZ_FEED_PORT, 7801);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`--port must be 1–65535 (got "${opts.port ?? process.env.BUKZ_FEED_PORT}")`);
  }
  // Parse the interval (and honor the provider) before listen so a typo
  // fails the process rather than silently running without a refresh.
  // The raw env value is not echoed. `--in` disables refresh so a
  // fixture is never overwritten, even when the path equals the default
  // cache. A provider that cannot be honored also disables refresh and
  // never cross-writes the cache.
  const plan = serveRefreshPlan(opts);
  const dataPath = plan.dataPath;
  const billsPath = opts.bills
    ? resolve(process.cwd(), opts.bills)
    : resolve(ROOT, 'config', 'bills.json');

  const loopback = isLoopbackHost(host);
  const auth = Boolean(process.env.BUKZ_API_KEY);
  const server = await startFeedServer({ port, host, dataPath, billsPath, log: logFeedDiagnostics });
  const refresh = startPullRefresh({
    intervalHours: plan.intervalHours,
    pull: () => pullForRefresh(plan.provider, dataPath),
  });

  const shownHost = host === '::1' ? '[::1]' : host;
  const note = [
    auth
      ? 'Read-only feed. Ctrl-C to stop.'
      : 'BUKZ_API_KEY is unset; every request returns 401. The key is never printed.',
    loopback
      ? 'Loopback only. A public URL needs Cipher CLEAR — this repo is public.'
      : 'Non-loopback bind was explicitly allowed. Do not publish a URL until Cipher has CLEARED this public repo.',
    plan.reason === 'provider'
      ? 'Background refresh is disabled because the configured provider could not be honored.'
      : '',
  ].filter(Boolean).join(' ');
  if (plan.reason === 'provider') {
    process.stdout.write(`${JSON.stringify(PROVIDER_REFRESH_DISABLED)}\n`);
  }
  const refreshOut = { enabled: refresh.enabled, intervalHours: plan.intervalHours };
  if (plan.reason === 'provider') refreshOut.reason = 'provider';
  out({
    url: `http://${shownHost}:${server.address().port}`,
    host,
    auth,
    data: { path: dataPath, ok: existsSync(dataPath) },
    bills: { path: billsPath, ok: existsSync(billsPath) },
    refresh: refreshOut,
    note,
  });
  await new Promise((resolve) => {
    let closing = false;
    const done = async () => {
      if (closing) return;
      closing = true;
      await refresh.stop();
      server.close(() => resolve());
    };
    process.once('SIGTERM', done);
    process.once('SIGINT', done);
  });
}

// Wiring for feed-serve: resolve `--in` / `--provider` into a refresh plan.
// Exported so tests can prove an explicit `--in` equal to the default
// cache still disables the timer, and that `--provider` is honored.
export function serveRefreshPlan(opts, {
  env = process.env,
  cachePath = CACHE_PATH,
  cwd = process.cwd(),
  getProviderFn = getProvider,
  peekFn = peekCacheProvider,
} = {}) {
  const dataPath = opts.in ? resolve(cwd, opts.in) : cachePath;
  const peeked = opts.in
    ? { cacheExists: false, cacheProvider: null }
    : peekFn(dataPath, { cachePath });
  const plan = planFeedRefresh({
    explicitIn: Boolean(opts.in),
    dataPath,
    envValue: env.BUKZ_PULL_INTERVAL_HOURS,
    cachePath,
    requestedProvider: opts.provider,
    cacheExists: peeked.cacheExists,
    cacheProvider: peeked.cacheProvider,
    getProviderFn,
  });
  return { dataPath, ...plan };
}

export function peekCacheProvider(dataPath, {
  existsCacheFn = existsCache,
  loadDataFn = loadData,
  cachePath = CACHE_PATH,
} = {}) {
  try {
    if (!existsCacheFn(dataPath)) return { cacheExists: false, cacheProvider: null };
    const cache = loadDataFn(dataPath === cachePath ? {} : { in: dataPath });
    const name = typeof cache?.provider === 'string' && cache.provider ? cache.provider : null;
    return { cacheExists: true, cacheProvider: name };
  } catch {
    return { cacheExists: false, cacheProvider: null };
  }
}

// Re-check the on-disk provider at tick start and again immediately
// before the cache rename, so a cache that appeared or switched after
// startup — or during the fetch — is never cross-written. A provider
// abort is tagged so startPullRefresh logs the locked reason line.
// No provider names or error text are echoed.
export async function pullForRefresh(provider, dataPath) {
  if (!provider || typeof provider.fetchTransactions !== 'function') {
    throw providerUnavailable();
  }
  const peeked = peekCacheProvider(dataPath);
  if (peeked.cacheExists && peeked.cacheProvider !== provider.name) {
    throw providerUnavailable();
  }
  return pullCache({
    provider,
    cachePath: dataPath,
    beforeCommit() {
      const again = peekCacheProvider(dataPath);
      if (again.cacheExists && again.cacheProvider !== provider.name) {
        throw providerUnavailable();
      }
    },
  });
}

function providerUnavailable() {
  const err = new Error('refresh provider unavailable');
  err.reason = 'provider';
  return err;
}

// Loopback is the only bind that starts with no extra intent. Anything else
// is a public-repo decision and must be opted into after Cipher CLEAR.
export function isLoopbackHost(host) {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

// `1` is the only accepted env value, with no trimming, so whitespace or a
// typo cannot open the bind. The CLI flag and the env var are independent;
// either one is enough.
export function feedNonLoopbackAllowed(flag, envValue) {
  if (flag) return true;
  return envValue === '1';
}

export function assertFeedHost(rawHost, { allowNonLoopback = false } = {}) {
  const host = assertHost(rawHost);
  if (isLoopbackHost(host) || allowNonLoopback) return host;
  throw new Error(
    `Refusing to bind feed-serve on ${host}: non-loopback hosts are refused ` +
    'unless you pass --allow-non-loopback or set BUKZ_FEED_ALLOW_NON_LOOPBACK=1. ' +
    'This repository is public; Cipher must CLEAR before that flag. ' +
    'Loopback (127.0.0.1, localhost, ::1) needs no flag.',
  );
}

function assertHost(host) {
  if (isLoopbackHost(host)) return host;
  if (typeof host !== 'string' || !/^[A-Za-z0-9.-]+$/.test(host) || host.length > 253 || host.includes('..')) {
    throw new Error('Host must be a hostname or IP (default 127.0.0.1). Set --host or BUKZ_FEED_HOST.');
  }
  return host;
}

// One JSON line per /api/feed/recent response: item counts by status and the
// fixed names of any seal checks that tripped. No values, ids, or headers.
export function logFeedDiagnostics(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}
