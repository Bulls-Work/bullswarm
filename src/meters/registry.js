// bullswarm meter registry — pool name → live reader, cache-first.

import { join } from 'node:path';
import { homedir } from 'node:os';
import {
  appendFileSync, existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import {
  LAPSED_KEY_ERROR,
  MeterCache, paceSnapshot, FRESH_MS, STALE_MS, WINDOW_MS,
  normalizePacingWindow, meterResolutionPct, usedPctOf, monotonicIntervalDelta, refusalResetKnown,
  declaredWindowMs, guessedRefusalWindow, monthlyWindowMs,
} from './framework.js';
import { limitWindowsNamed, QUOTA_METER_SPENT_PCT } from '../lib/quota.js';
import { loadProviders, providerFor } from '../lib/providers.js';
import { migratePoolNameHome } from '../lib/state.js';
import { isoOrNull } from '../lib/num.js';

export const METERS_DIR = () =>
  process.env.BULLSWARM_HOME?.trim() || join(homedir(), '.bullswarm');

/**
 * Directory of meter snapshots written by an external sampler (meterd), from
 * env BULLSWARM_METER_SNAPSHOT_DIR. One JSON file per pool:
 * `<dir>/<pool>.json`, the shape `readUsage` returns (`captured_at`,
 * `five_hour`, `seven_day`, `monthly`) plus the sampler's `error`/`state`.
 * A file younger than SNAPSHOT_FRESH_MS answers an unforced read without a
 * provider call; a missing, undated or older file falls back to the
 * cache-first live path, whose provider call is single-flight per pool.
 */
export const SNAPSHOT_FRESH_MS = 10 * 60_000;

export function meterSnapshotDir() {
  const raw = process.env.BULLSWARM_METER_SNAPSHOT_DIR;
  const dir = typeof raw === 'string' ? raw.trim() : '';
  return dir || null;
}

function readSnapshotFile(dir, pool) {
  try {
    const snapshot = JSON.parse(readFileSync(join(dir, `${pool}.json`), 'utf8'));
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return null;
    return snapshot;
  } catch {
    return null;
  }
}

const SNAPSHOT_WINDOWS = ['five_hour', 'seven_day', 'monthly'];

export function windowUsable(window, nowMs) {
  if (!window || typeof window !== 'object') return false;
  const reset = Date.parse(window.resets_at ?? '');
  return usedPctOf(window.utilization) != null && Number.isFinite(reset) && reset > nowMs;
}

/**
 * A weekly or monthly window as last read. At its reset the sampler blanks the
 * number and keeps it as `last_utilization`; without a number the pool has no
 * paced window. Put back beside its past reset, it is judged as this home's own
 * reading of a finished window is. The 5h window needs no number once its
 * reset has passed (config.js fiveHourFromReading).
 */
function windowBeforeReset(window, nowMs) {
  const last = usedPctOf(window.last_utilization);
  if (window.window_reset !== true || usedPctOf(window.utilization) != null || last == null) return window;
  return Date.parse(window.resets_at ?? '') <= nowMs ? { ...window, utilization: last } : window;
}

/**
 * A reading from a sampler file, or null when the file cannot answer (absent,
 * undated, older than SNAPSHOT_FRESH_MS, or older than a quota refusal this
 * home recorded, which stays the stronger evidence). A status-line sample can
 * omit a window the pool has (seen: `seven_day` missing for some sessions);
 * dropping it would make a weekly seat look 5h-only, so a window the file
 * lacks is taken from this home's cache while that window has not reset.
 */
function snapshotReading(external, cached, nowMs) {
  if (!external) return null;
  const capturedMs = Date.parse(external.captured_at ?? '');
  if (!Number.isFinite(capturedMs)) return null;
  const ageMs = nowMs - capturedMs;
  if (ageMs > SNAPSHOT_FRESH_MS) return null;
  const refusal = quotaRefusalOf(cached);
  if (refusal && Date.parse(refusal.refusedAt ?? '') > capturedMs) return null;
  const snapshot = { ...external };
  const filled = [];
  for (const key of SNAPSHOT_WINDOWS) {
    if (snapshot[key] && typeof snapshot[key] === 'object') {
      if (key !== 'five_hour') snapshot[key] = windowBeforeReset(snapshot[key], nowMs);
      continue;
    }
    if (windowUsable(cached?.[key], nowMs) && !guessedRefusalWindow(cached[key])) {
      snapshot[key] = { ...cached[key], source: 'cache' };
      filled.push(key);
    }
  }
  if (filled.length) snapshot.filled_from_cache = filled;
  const meterError = typeof external.error === 'string' && external.error.trim()
    ? external.error.trim()
    : null;
  return {
    snapshot,
    source: 'snapshot',
    ageMs: Math.max(0, ageMs),
    ...(meterError ? { meterError } : {}),
    ...(meterError && /^401\b|sign-in/i.test(meterError) ? { signInFailed: true } : {}),
    ...paceSnapshot(snapshot, nowMs),
  };
}

// --- single-flight provider reads -----------------------------------------

/** A lock older than this, or held by a dead pid, is taken over. */
const FETCH_LOCK_STALE_MS = 90_000;
/** How long a caller waits for another process's provider read. */
const FETCH_LOCK_WAIT_MS = 60_000;
const FETCH_LOCK_POLL_MS = 150;
/** A forced read accepts a reading another process took this recently. */
export const FORCED_SHARE_MS = 30_000;

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
}

/**
 * Take `<meters>/<pool>.fetch.lock` (O_EXCL). Returns { waited, release }:
 * `waited` is true when another process held it first, so the caller should
 * look for that process's reading before calling the provider itself.
 * `timedOut` means the holder never finished; the caller then reads without
 * the lock rather than hang.
 */
async function acquireFetchLock(dir, pool) {
  const path = join(dir, `${pool}.fetch.lock`);
  const started = Date.now();
  let waited = false;
  for (;;) {
    try {
      writeFileSync(path, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), { flag: 'wx' });
      return { waited, release() { try { unlinkSync(path); } catch { /* already gone */ } } };
    } catch (error) {
      if (error?.code !== 'EEXIST') return { waited, release() {} };
    }
    let holder = null;
    let ageMs = 0;
    try {
      ageMs = Date.now() - statSync(path).mtimeMs;
      holder = JSON.parse(readFileSync(path, 'utf8'));
    } catch { /* removed or half-written: look again */ }
    if (ageMs > FETCH_LOCK_STALE_MS || (holder && !pidAlive(Number(holder.pid)))) {
      try { unlinkSync(path); } catch { /* someone else took it over */ }
      continue;
    }
    if (Date.now() - started > FETCH_LOCK_WAIT_MS) return { waited: true, timedOut: true, release() {} };
    waited = true;
    await sleep(FETCH_LOCK_POLL_MS);
  }
}

/** The operator-declared subscription record for one pool, or null. */
export function declaredSubscription(subscriptions, pool) {
  const record = subscriptions?.[pool];
  return record && typeof record === 'object' ? record : null;
}

/**
 * The live reader for a pool: a closure over its owning provider's
 * `readUsage(poolName, ctx)`, or null when no provider owns the pool or the
 * owner exports no readUsage (the pool then falls to a declared meter or
 * unmetered, in src/lib/config.js).
 *
 * @param {string} pool
 * @param {{
 *   bullswarmDir?: string,
 *   providers?: object[],
 *   subscription?: object|null,
 *   subscriptions?: Record<string, object>,
 * }} [readerOpts]
 *   bullswarmDir   the home providers load from (default METERS_DIR())
 *   providers      loadProviders(...).providers, to skip a second load
 *   subscription   the pool's declared subscription, else looked up in
 *   subscriptions  state.strategy.subscriptions
 */
export function readerFor(pool, readerOpts = {}) {
  const providers = readerOpts.providers
    ?? loadProviders(readerOpts.bullswarmDir ?? METERS_DIR()).providers;
  const owner = providerFor(providers, pool);
  const readUsage = owner?.module?.readUsage;
  if (typeof readUsage !== 'function') return null;
  const subscription = readerOpts.subscription !== undefined
    ? readerOpts.subscription
    : declaredSubscription(readerOpts.subscriptions, pool);
  // `maxAgeMs`: the oldest answer a provider may share between its pools
  // (agy reads both quota groups with one call); 0 means read now.
  return (read = {}) => readUsage(pool, {
    ...owner.ctx,
    subscription,
    ...(Number.isFinite(read?.maxAgeMs) ? { maxAgeMs: read.maxAgeMs } : {}),
    ...(Number.isFinite(read?.nowMs) && !owner.ctx?.now ? { now: () => read.nowMs, nowMs: read.nowMs } : {}),
  });
}

/** A compact, safe-to-display reason for a failed meter read. */
export function meterErrorText(error) {
  const status = Number(error?.status);
  if (Number.isFinite(status) && status > 0) return String(Math.trunc(status));
  if (typeof error?.code === 'string' && error.code.trim()) return error.code.trim();
  const message = error?.message ? String(error.message).trim() : String(error ?? '').trim();
  if (!message) return 'error';
  return message.length > 80 ? `${message.slice(0, 77)}…` : message;
}

/**
 * Whether a failed meter read says the pool's sign-in is dead: an HTTP 401,
 * or an error its provider marked `signInFailed` (a 403 whose body or code is
 * an auth error, in the provider's own wording). A 429 or a network error is
 * not one.
 */
export function meterSignInFailed(error) {
  return error?.signInFailed === true || Number(error?.status) === 401;
}

function holdUntilOf(hold) {
  const failedAt = Date.parse(hold?.failed_at);
  const retryAfterMs = Number(hold?.retry_after_ms);
  if (!Number.isFinite(failedAt) || !Number.isFinite(retryAfterMs) || retryAfterMs < 0) return null;
  return failedAt + retryAfterMs;
}

function errorFromHold(hold) {
  const reason = typeof hold?.reason === 'string' && hold.reason ? hold.reason : 'meter poll failed';
  const error = new Error(reason);
  error.name = 'MeterError';
  // HTTP reasons are persisted as their status string, so a later process can
  // still expose the same status even though Error objects are not serializable.
  if (/^\d+$/.test(reason)) error.status = Number(reason);
  if (typeof hold?.code === 'string' && hold.code) error.code = hold.code;
  if (hold?.sign_in_failed === true || error.status === 401) error.signInFailed = true;
  error.retryAfterMs = Number.isFinite(Number(hold?.retry_after_ms))
    ? Number(hold.retry_after_ms)
    : null;
  return error;
}

/**
 * How long a lapsed access key is taken as read. It is found on this machine
 * without a provider call, and the login's next use renews it, so the pool
 * must not show old numbers for a whole FRESH_MS after that.
 */
const LAPSED_KEY_HOLD_MS = 60_000;

function holdForError(error, nowMs) {
  const lapsed = error?.code === LAPSED_KEY_ERROR;
  const retryAfterMs = lapsed ? LAPSED_KEY_HOLD_MS : Number(error?.retryAfterMs);
  // A zero/negative server hint is not a useful negative cache for a
  // rate-limited endpoint; retain the named freshness window rather than
  // immediately hammering it again. Positive Retry-After values are honored.
  const retry = Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? retryAfterMs : FRESH_MS;
  const reason = meterErrorText(error);
  return {
    failed_at: new Date(nowMs).toISOString(),
    retry_after_ms: retry,
    reason,
    ...(meterSignInFailed(error) ? { sign_in_failed: true } : {}),
    ...(lapsed && Number.isFinite(error.keyExpiresAt) ? { key_expires_at: error.keyExpiresAt } : {}),
  };
}

function decorateError(error, hold, holdUntil) {
  if (error && (typeof error === 'object' || typeof error === 'function')) {
    error.holdUntil = holdUntil;
    error.meterError = typeof hold?.reason === 'string' ? hold.reason : meterErrorText(error);
    if (hold?.sign_in_failed === true) error.signInFailed = true;
    if (Number.isFinite(hold?.key_expires_at)) error.keyExpiresAt = hold.key_expires_at;
  }
  return error;
}

/**
 * A cached snapshot can be synthetic: when a provider refuses an attempt and
 * its meter endpoint is unavailable, the refusal itself is the strongest
 * evidence we have. Keep that marker on the snapshot so every process that
 * reads the cache (routing, pools, and the dashboard) sees the same fact.
 */
function quotaRefusalOf(snapshot) {
  const marker = snapshot?.quota_refusal;
  if (!marker || typeof marker !== 'object') return null;
  const refusedAt = typeof marker.refused_at === 'string' ? marker.refused_at : null;
  const resetsAt = typeof marker.resets_at === 'string' ? marker.resets_at : null;
  const window = typeof marker.window === 'string' ? marker.window : null;
  if (!refusedAt && !resetsAt && !window) return null;
  return {
    source: 'quota-refusal',
    refusedAt,
    resetsAt,
    // named | measured | guessed; a marker written before this was recorded
    // has none, and routing reads it as guessed (framework.js refusalResetKnown).
    resetSource: typeof marker.reset_source === 'string' ? marker.reset_source : null,
    window,
    reason: typeof marker.reason === 'string' ? marker.reason : null,
  };
}

const MARKER_WINDOW_KEYS = Object.freeze({ '5h': 'five_hour', weekly: 'seven_day', monthly: 'monthly' });
const NEW_WINDOW_SLACK_MS = 60_000;

/**
 * How far a reading of the refused window must fall, in percentage points, to
 * prove that the window began again. Usage only grows inside a window, but two
 * readings can still disagree a little: rounding is 1 point, and an answer a
 * few minutes late is a few points behind under heavy use. A window reset
 * early falls to about 0 from near its limit.
 */
const RESET_DROP_PCT = 10;
/** A refused window that reads this little began again (0-1% on 2026-12-23), unless it read as little before. */
const ABOUT_EMPTY_PCT = 2;

/** Is reset `a` later than reset `b` by more than a rounding? False when either is unknown. */
function resetLater(a, b) {
  return a != null && b != null && a > b + NEW_WINDOW_SLACK_MS;
}

/**
 * The marker's `window_seen` is the refused window as last read before the
 * refusal: `{used_pct, resets_at}`, or null without a reading of a window that
 * was running then. While an earlier marker still covers this window, its own
 * `window_seen` stands.
 */
function windowSeenBefore(cached, key, nowMs) {
  const window = cached?.[key];
  if (window?.source === 'quota-refusal') {
    const prior = cached.quota_refusal;
    return MARKER_WINDOW_KEYS[prior?.window] === key && finiteMs(prior.resets_at) > nowMs ? prior.window_seen ?? null : null;
  }
  return windowUsable(window, nowMs) ? { used_pct: usedPctOf(window.utilization), resets_at: window.resets_at } : null;
}

/** `window_seen` after one more reading that did not lift the marker: the newest window, at its highest usage. */
function windowSeenAfter(seen, window) {
  const usedPct = usedPctOf(window?.utilization);
  if (usedPct == null) return seen;
  const readMs = finiteMs(window.resets_at);
  const seenMs = finiteMs(seen?.resets_at);
  if (!seen || resetLater(readMs, seenMs)) return { used_pct: usedPct, resets_at: window.resets_at ?? null };
  if (resetLater(seenMs, readMs) || usedPct <= seen.used_pct) return seen;
  return { used_pct: usedPct, resets_at: seen.resets_at ?? window.resets_at ?? null };
}

/**
 * Does this reading, taken after the refusal, prove that the refused window
 * began again? Either of two facts does:
 * - its reset is later than the named one and than the one read before, by so
 *   much that the window began after the refusal. A reset that is only later
 *   than the named one proves nothing: a notice may round its wait, and one
 *   model's week can end before the whole week the meter reads.
 * - its usage fell by RESET_DROP_PCT, or to about nothing. A window reset
 *   early by hand keeps its reset date, so only the usage shows it.
 */
function windowBeganAgain(marker, reading, nowMs) {
  const key = MARKER_WINDOW_KEYS[marker.window];
  const window = reading?.[key];
  const refusedMs = finiteMs(marker.refused_at) ?? 0;
  if (!window || (finiteMs(reading.captured_at) ?? nowMs) < refusedMs) return false;
  const namedMs = finiteMs(marker.resets_at);
  const readMs = finiteMs(window.resets_at);
  let seen = marker.window_seen ?? null;
  const seenEndMs = finiteMs(seen?.resets_at);
  if (resetLater(namedMs, seenEndMs) && (readMs == null ? nowMs >= seenEndMs : resetLater(readMs, seenEndMs))) {
    // The window read before ended ahead of the named reset. If the reading is
    // now of the window the notice named, the old usage says nothing about it.
    // If the old window was not full and ended on its own date, the refused
    // one is another that the meter does not show (one model's week), and it
    // still runs. An unused window can read 0% with no date at all.
    if (readMs != null && !resetLater(readMs, namedMs)) seen = null;
    else if (nowMs >= seenEndMs && seen.used_pct < QUOTA_METER_SPENT_PCT) return false;
  }
  const seenMs = finiteMs(seen?.resets_at);
  const lengthMs = declaredWindowMs(window) ?? QUOTA_WINDOWS[key].ms ?? monthlyWindowMs(readMs);
  if (resetLater(readMs, Math.max(namedMs, seenMs ?? 0)) && readMs - lengthMs >= refusedMs - NEW_WINDOW_SLACK_MS) return true;
  const usedPct = usedPctOf(window.utilization);
  // A window that is over, or older than the one read before, is no news.
  if (usedPct == null || (readMs != null && readMs <= nowMs) || resetLater(seenMs, readMs)) return false;
  const seenPct = usedPctOf(seen?.used_pct);
  if (usedPct <= ABOUT_EMPTY_PCT) return seenPct == null || seenPct > ABOUT_EMPTY_PCT;
  return seenPct != null && usedPct <= seenPct - RESET_DROP_PCT;
}

/** The cached marker while the reset its provider named is still ahead, else null. */
function runningNamedMarker(cached, nowMs) {
  const marker = cached?.quota_refusal;
  return marker?.reset_source === 'named' && MARKER_WINDOW_KEYS[marker.window] && finiteMs(marker.resets_at) > nowMs
    ? marker
    : null;
}

/**
 * Does the cached refusal marker still hold against a successful live read?
 * Only one whose reset the provider named does, until that reset or until the
 * live reading shows the refused window began again.
 */
function namedRefusalHolds(cached, live, nowMs) {
  const marker = runningNamedMarker(cached, nowMs);
  return marker != null && !windowBeganAgain(marker, live, nowMs);
}

/** The live reading with the cached marker and its refused window put back. */
function withNamedRefusal(live, cached) {
  const marker = cached.quota_refusal;
  const key = MARKER_WINDOW_KEYS[marker.window];
  return {
    ...live,
    source: 'quota-refusal',
    quota_refusal: { ...marker, window_seen: windowSeenAfter(marker.window_seen ?? null, live[key]) },
    [key]: { ...(live[key] ?? {}), ...cached[key] },
  };
}

/**
 * The refused window's usage from before the refusal, out of the reading
 * history: the highest since that window last fell. A 100 is left out, since
 * an older marker may have written it.
 */
function windowSeenInHistory(pool, dir, key, refusedMs) {
  const name = HISTORY_WINDOWS.find(([, source]) => source === key)[0];
  let seen = null;
  for (const entry of readMeterHistory(pool, { dir, untilMs: refusedMs })) {
    const window = entry[name];
    const usedPct = usedPctOf(window?.utilization);
    if (usedPct == null || usedPct >= 100 || !(finiteMs(window.resets_at) > refusedMs)) continue;
    seen = windowSeenAfter(seen && usedPct <= seen.used_pct - RESET_DROP_PCT ? null : seen, window);
  }
  return seen;
}

/**
 * The pool's cached snapshot, with a named marker of 0.43.17 or older put
 * right (the next live read replaces any other). That code wrote every refusal
 * onto the 5h window when the pool had one, and kept no `window_seen`. The
 * notice's text, or a reset further away than the window is long, shows the
 * wrong window; the usage before the refusal comes from the reading history.
 * The week the old snapshot kept is either from before the refusal
 * (`captured_at` is then the refusal's own time) or from a live read after it,
 * which can already show that the login is free.
 */
function readCached(cache, pool) {
  const cached = cache.get(pool);
  const marker = cached?.quota_refusal;
  const from = MARKER_WINDOW_KEYS[marker?.window];
  const refusedMs = finiteMs(marker?.refused_at);
  const resetMs = finiteMs(marker?.resets_at);
  if (!from || refusedMs == null || resetMs == null || marker.reset_source !== 'named' || marker.window_seen !== undefined) return cached;
  const { reason } = marker;
  const key = limitWindowsNamed(reason).length || !windowFits(cached, from, resetMs - refusedMs)
    ? quotaWindowFor(cached, null, null, { reason, resetMs, nowMs: refusedMs })
    : from;
  const fixed = { ...marker, window: QUOTA_WINDOWS[key].name, window_seen: windowSeenInHistory(pool, cache.dir, key, refusedMs) };
  if (key === from) return { ...cached, quota_refusal: fixed };
  const moved = { ...cached, [from]: { utilization: null, resets_at: null } };
  const capturedMs = finiteMs(cached.captured_at);
  if (cached[key]?.source !== 'quota-refusal') {
    if (capturedMs > refusedMs && windowBeganAgain(fixed, cached, capturedMs)) {
      delete moved.quota_refusal;
      delete moved.source;
      return moved;
    }
    // A week that was over at the refusal says nothing about the refused one.
    if (windowUsable(cached[key], refusedMs)) fixed.window_seen = windowSeenAfter(fixed.window_seen, cached[key]);
  }
  return {
    ...moved,
    [key]: {
      ...(cached[key] ?? {}),
      utilization: 100,
      resets_at: marker.resets_at,
      source: 'quota-refusal',
      reset_source: marker.reset_source,
    },
    quota_refusal: fixed,
  };
}

function readingWithMarker(result, snapshot = result?.snapshot) {
  const marker = quotaRefusalOf(snapshot);
  return marker ? { ...result, source: 'quota-refusal', quotaRefusal: marker } : result;
}

function staleResult(cached, nowMs, error, holdUntil, reason) {
  const capturedMs = Date.parse(cached?.captured_at);
  const ageMs = Number.isFinite(capturedMs) ? nowMs - capturedMs : null;
  const meterError = reason ?? meterErrorText(error);
  return readingWithMarker({
    snapshot: cached,
    source: 'stale',
    error,
    meterError,
    holdUntil,
    ...(meterSignInFailed(error) ? { signInFailed: true } : {}),
    ...(Number.isFinite(error?.keyExpiresAt) ? { keyExpiresAt: error.keyExpiresAt } : {}),
    ageMs,
    ...paceSnapshot(cached, nowMs),
  }, cached);
}

/**
 * Get a usable meter reading for a pool:
 *   1. an active persisted hold (unless forced) → stale cache, no poll
 *   2. fresh cache hit (<= FRESH_MS old) → use it
 *   3. live poll → cache + use, clearing any hold
 *   4. poll failed → persist a hold and use a stale cache, else the error
 * Never fabricates numbers. Every live poll is also appended to the pool's
 * reading history (see appendMeterHistory) so spend rates have a series.
 *
 * opts.reader overrides the provider's reader — used by tests to exercise the
 * live path without touching a provider. opts.subscriptions is
 * state.strategy.subscriptions, so a pool's declared subscription reaches its
 * provider's readUsage; opts.bullswarmDir and opts.providers are passed on to
 * readerFor.
 */
export async function getMeterReading(pool, opts = {}) {
  const { force = false, nowMs = Date.now() } = opts;
  // A meter command may be the first command after an upgrade and can be
  // called without a preceding state load. Keep the same idempotent home
  // migration guarantee for cache/history files in that path.
  const home = opts.bullswarmDir ?? METERS_DIR();
  migratePoolNameHome(home);
  const cache = new MeterCache(join(home, 'meters'));
  const cached = readCached(cache, pool);

  // An external sampler owns the network read: a fresh file answers an
  // unforced read with no provider call. A forced read (an attempt's start
  // or end, a quota refusal, `pools --force`) still goes live below, where
  // parallel callers share one provider call.
  const snapshotDir = force ? null : meterSnapshotDir();
  if (snapshotDir) {
    const fromSnapshot = snapshotReading(readSnapshotFile(snapshotDir, pool), cached, nowMs);
    if (fromSnapshot) return fromSnapshot;
  }

  // A persisted hold is checked before the ordinary freshness path: a failed
  // poll is a reason to say stale even if another process happened to refresh
  // the snapshot while this process was starting. `force` reaches the reader
  // through a sign-in or network hold (either may have been fixed), but not
  // through a 429 hold: a call inside one only gets another 429 and extends
  // it (2026-10-14: six attempts in a row did exactly that).
  {
    const hold = cache.getHold(pool);
    const holdUntil = holdUntilOf(hold);
    const blocksForce = hold?.reason === '429';
    if (holdUntil != null && nowMs < holdUntil && (!force || blocksForce)) {
      const error = decorateError(errorFromHold(hold), hold, holdUntil);
      if (cached) return staleResult(cached, nowMs, error, holdUntil, hold.reason);
      // Keep the historical no-cache contract (throw), but do not poll again;
      // getAllMeterReadings turns this into a structured `source: error` row.
      throw error;
    }
  }

  if (!force && cached && nowMs - Date.parse(cached.captured_at) <= FRESH_MS) {
    return readingWithMarker({ snapshot: cached, source: 'cache', ...paceSnapshot(cached, nowMs) }, cached);
  }

  const reader = opts.reader ?? readerFor(pool, {
    bullswarmDir: opts.bullswarmDir,
    providers: opts.providers,
    subscription: opts.subscription,
    subscriptions: opts.subscriptions,
  });
  if (!reader) {
    // No programmatic reader for this pool. A cached snapshot is still a real
    // recorded reading, so a FORCED refresh must not blank it — that call is
    // the post-quota-failure path, exactly when routing needs the 5h numbers
    // most. Same age ladder as the reader-failure branch below. With no
    // usable cache, declared meters (state.json) remain the fallback and are
    // handled by config.js; signal that here.
    if (cached) {
      const ageMs = nowMs - Date.parse(cached.captured_at);
      // A quota-refusal marker is an explicit routing wall, not an ordinary
      // stale measurement. Keep it visible until a successful live read below
      // 100% replaces it, even when the provider has been unreachable longer
      // than STALE_MS.
      if (quotaRefusalOf(cached) || (Number.isFinite(ageMs) && ageMs <= STALE_MS)) {
        return readingWithMarker({
          snapshot: cached,
          source: ageMs <= FRESH_MS ? 'cache' : 'stale',
          ageMs,
          ...paceSnapshot(cached, nowMs),
        }, cached);
      }
    }
    return { snapshot: null, source: 'none', pacing: null, burstGate: false, windows: {} };
  }

  // Single flight: one process per pool calls the provider at a time. A
  // caller that waited takes the reading (or the hold) that process left
  // instead of calling again, and a forced read shares a reading taken in the
  // last FORCED_SHARE_MS: ten attempts starting together make one call.
  const lock = opts.singleFlight === false
    ? { waited: false, release() {} }
    : await acquireFetchLock(cache.dir, pool);
  try {
    const shared = sharedReading(cache, pool, cached, {
      force, nowMs, waited: lock.waited, shareMs: opts.shareMs ?? FORCED_SHARE_MS,
    });
    if (shared) return shared;
    try {
      let rawSnapshot;
      try {
        // The same freshness this read promises its caller: a forced read
        // shares nothing older than shareMs (0 after a quota refusal).
        rawSnapshot = await reader({ maxAgeMs: force ? (opts.shareMs ?? FORCED_SHARE_MS) : FRESH_MS, nowMs });
        logMeterRead(cache.dir, pool, { force, ok: true });
      } catch (readErr) {
        // A lapsed key is found before any provider call; the log counts calls.
        if (readErr?.code !== LAPSED_KEY_ERROR) {
          logMeterRead(cache.dir, pool, {
            force, ok: false, error: meterErrorText(readErr), detail: readErr?.message ?? null,
          });
        }
        throw readErr;
      }
      // A provider reader is authoritative, with one exception: a refusal
      // marker whose reset the provider NAMED outlives a successful live read
      // until that reset, unless the read proves the window began again
      // (namedRefusalHolds). Otherwise the pool reads 43% while its provider
      // keeps refusing, and routing picks it again. Any other marker is
      // cleared here, including one a test adapter or an older provider
      // returned by reference.
      let snapshot = rawSnapshot && typeof rawSnapshot === 'object'
        ? { ...rawSnapshot }
        : rawSnapshot;
      let measured = snapshot;
      const heldMarker = snapshot && typeof snapshot === 'object'
        ? namedRefusalHolds(cached, snapshot, nowMs)
        : false;
      if (heldMarker) {
        snapshot = withNamedRefusal(snapshot, cached);
      } else if (snapshot && typeof snapshot === 'object' && quotaRefusalOf(snapshot)) {
        delete snapshot.quota_refusal;
        if (snapshot.source === 'quota-refusal') delete snapshot.source;
        measured = snapshot;
      }
      cache.put(pool, snapshot);
      try { cache.clearHold(pool); } catch { /* a later live read can retry cleanup */ }
      // The cache keeps only the latest reading; the spend model needs the
      // series, so every LIVE reading is also appended to the history log, as
      // the provider gave it: a held marker's 100% was never measured.
      appendMeterHistory(pool, measured, {
        dir: cache.dir,
        source: force ? 'forced' : 'live',
      });
      const result = { snapshot, source: 'live', ...paceSnapshot(snapshot, nowMs) };
      return heldMarker ? readingWithMarker(result, snapshot) : result;
    } catch (err) {
      // Refused to a program that is not Bullswarm: says nothing about the
      // login, so no hold may keep the real Bullswarm from reading it.
      if (err?.code === 'login_access_refused') throw err;
      const hold = holdForError(err, nowMs);
      const holdUntil = nowMs + hold.retry_after_ms;
      try { cache.putHold(pool, hold); } catch { /* negative cache is best effort */ }
      decorateError(err, hold, holdUntil);
      if (cached) {
        const ageMs = nowMs - Date.parse(cached.captured_at);
        if (quotaRefusalOf(cached) || ageMs <= STALE_MS || nowMs < holdUntil) {
          return staleResult(cached, nowMs, err, holdUntil, hold.reason);
        }
      }
      throw err;
    }
  } finally {
    lock.release();
  }
}

/**
 * What a caller that reached the provider lock can use without a provider
 * call: a reading another process stored since this caller first looked, a
 * hold another process stored while this caller waited, or (forced) a reading
 * no older than shareMs. Null means call the provider.
 */
function sharedReading(cache, pool, cachedBefore, { force, nowMs, waited, shareMs }) {
  const after = readCached(cache, pool);
  const afterMs = Date.parse(after?.captured_at ?? '');
  const beforeMs = Date.parse(cachedBefore?.captured_at ?? '');
  const changed = Number.isFinite(afterMs) && (!Number.isFinite(beforeMs) || afterMs > beforeMs);
  if (waited) {
    const hold = cache.getHold(pool);
    const holdUntil = holdUntilOf(hold);
    if (holdUntil != null && nowMs < holdUntil && !changed) {
      const error = decorateError(errorFromHold(hold), hold, holdUntil);
      if (cachedBefore) return { ...staleResult(cachedBefore, nowMs, error, holdUntil, hold.reason), shared: true };
      throw error;
    }
  }
  if (!after || !Number.isFinite(afterMs)) return null;
  const ageMs = nowMs - afterMs;
  const usable = changed || (force ? shareMs > 0 && ageMs <= shareMs : ageMs <= FRESH_MS);
  if (!usable) return null;
  // A forced caller asked for a provider observation; a reading another
  // process just took is one, so it is reported as live (watch.js accepts
  // only live/forced as the attempt's start/end reading).
  return readingWithMarker({
    snapshot: after,
    source: force ? 'live' : 'cache',
    shared: true,
    ageMs: Math.max(0, ageMs),
    ...paceSnapshot(after, nowMs),
  }, after);
}

/**
 * One line per provider usage call in `<meters>/reads.jsonl`, so the load a
 * fleet puts on a usage endpoint can be counted. A failed read keeps its
 * reason (`detail`, the first line of the error, cut to READ_DETAIL_MAX)
 * beside its code: a code alone (`cli_error`) left a two-day agy outage
 * undiagnosable. Kept to the last READ_LOG_KEEP lines; best effort, never
 * blocks a read.
 */
const READ_LOG_KEEP = 20_000;
const READ_DETAIL_MAX = 160;
export function logMeterRead(dir, pool, { force = false, ok = true, error = null, detail = null } = {}) {
  try {
    const path = join(dir, 'reads.jsonl');
    const reason = typeof detail === 'string' ? detail.trim().split(/\r?\n/)[0].slice(0, READ_DETAIL_MAX) : '';
    const line = JSON.stringify({
      at: new Date().toISOString(), pool, pid: process.pid, force, ok,
      ...(error ? { error } : {}),
      ...(!ok && reason && reason !== error ? { detail: reason } : {}),
    });
    appendFileSync(path, `${line}\n`);
    if (Math.random() < 0.01) {
      const lines = readFileSync(path, 'utf8').split('\n').filter(Boolean);
      if (lines.length > READ_LOG_KEEP) writeFileSync(path, `${lines.slice(-READ_LOG_KEEP).join('\n')}\n`);
    }
  } catch { /* counting is never a precondition for reading */ }
}

// --- quota refusal refresh -------------------------------------------------

const QUOTA_WINDOWS = Object.freeze({
  five_hour: { name: '5h', pacing: null, ms: WINDOW_MS['5h'] },
  seven_day: { name: 'weekly', pacing: 'weekly', ms: WINDOW_MS.weekly },
  monthly: { name: 'monthly', pacing: 'monthly', ms: null },
});

function finiteMs(value) {
  if (value instanceof Date) return value.getTime();
  // A number outside the range of dates (1e100) is no reset at all.
  if (typeof value === 'number') return isoOrNull(value) ? value : null;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** Can the reset of this window be `aheadMs` away? Not when the window is shorter. */
function windowFits(snapshot, key, aheadMs) {
  const lengthMs = declaredWindowMs(snapshot?.[key]) ?? QUOTA_WINDOWS[key].ms;
  return aheadMs == null || lengthMs == null || aheadMs <= lengthMs + NEW_WINDOW_SLACK_MS;
}

function windowDeclaredByConnector(connector, subscription, fits) {
  const raw = connector?.meter?.window;
  const values = typeof raw === 'string' ? raw.toLowerCase().split(/[+,_\s]+/) : [];
  if (fits('five_hour') && (values.includes('5h') || values.includes('five_hour') || values.includes('five-hour'))) return 'five_hour';
  if (values.includes('weekly') || values.includes('7d') || values.includes('seven_day')) return 'seven_day';
  if (values.includes('monthly') || values.includes('mo')) return 'monthly';
  const pacing = normalizePacingWindow(subscription?.quotaWindow ?? connector?.subscription?.quotaWindow);
  return pacing === 'monthly' ? 'monthly' : pacing === 'weekly' ? 'seven_day' : null;
}

export function windowHasData(snapshot, key) {
  const window = snapshot?.[key];
  if (!window || typeof window !== 'object') return false;
  return usedPctOf(window.utilization) != null || finiteMs(window.resets_at) != null;
}

/** The window whose own last read reset is this one, if any. */
function windowWithReset(snapshot, resetMs) {
  return resetMs == null ? undefined : Object.keys(QUOTA_WINDOWS).find((key) => {
    const readMs = snapshot?.[key]?.source === 'quota-refusal' ? null : finiteMs(snapshot?.[key]?.resets_at);
    return readMs != null && Math.abs(readMs - resetMs) <= NEW_WINDOW_SLACK_MS;
  });
}

/**
 * The window a refusal is about: the first one the notice names; else the one
 * whose last read reset is the refusal's own; else the shortest the pool has.
 * Always one long enough for a reset that far ahead (`resetMs`, when known).
 */
function quotaWindowFor(snapshot, connector, subscription, { reason = null, resetMs = null, nowMs } = {}) {
  const sameReset = windowWithReset(snapshot, resetMs);
  const fits = (key) => key === sameReset || windowFits(snapshot, key, resetMs == null ? null : resetMs - nowMs);
  const named = limitWindowsNamed(reason).find(fits);
  if (named) return named;
  if (sameReset) return sameReset;
  // The provider snapshot is the most concrete declaration. A present 5h
  // field with actual usage/reset data wins. Normalized weekly-only provider
  // snapshots still carry a null-shaped five_hour field, which is not a real
  // shorter quota and must not turn a weekly refusal into a fictitious 5h wall.
  if (fits('five_hour') && windowHasData(snapshot, 'five_hour')) return 'five_hour';
  const declared = windowDeclaredByConnector(connector, subscription, fits);
  if (declared && fits(declared)) return declared;
  if (fits('seven_day') && windowHasData(snapshot, 'seven_day')) return 'seven_day';
  if (windowHasData(snapshot, 'monthly')) return 'monthly';
  return fits('seven_day') ? 'seven_day' : 'monthly';
}

function addCalendarMonth(ms) {
  const date = new Date(ms);
  const day = date.getUTCDate();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() + 1);
  const last = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
  date.setUTCDate(Math.min(day, last));
  return date.getTime();
}

/**
 * The next reset of a window nobody named, and where it came from: the last
 * reading's own reset while it is still ahead is `measured` (a reading of this
 * window said so; a marker's reset keeps the source it was written with).
 * Rolled forward from a reading whose reset passed, or a whole window from
 * now with no reading at all, it is `guessed`, and routing does not count a
 * guessed marker (framework.js windowSpent). So a notice that names the week
 * without a reset, on a pool whose week was never read, keeps no pool out: the
 * 5h reset is known then, but it is not the week's.
 */
function nextResetForWindow(windowKey, prior, nowMs) {
  const info = QUOTA_WINDOWS[windowKey] ?? QUOTA_WINDOWS.seven_day;
  const entry = prior?.[windowKey];
  let reset = finiteMs(entry?.resets_at);
  if (reset != null && reset > nowMs) {
    const known = entry?.source !== 'quota-refusal' || refusalResetKnown(entry);
    return {
      resetsAtMs: reset,
      resetSource: !known ? 'guessed' : entry?.source === 'quota-refusal' ? entry.reset_source : 'measured',
    };
  }
  if (reset != null) {
    for (let count = 0; count < 2400 && reset <= nowMs; count += 1) {
      reset = windowKey === 'monthly' ? addCalendarMonth(reset) : reset + info.ms;
    }
    if (reset > nowMs) return { resetsAtMs: reset, resetSource: 'guessed' };
  }
  return {
    resetsAtMs: windowKey === 'monthly' ? addCalendarMonth(nowMs) : nowMs + info.ms,
    resetSource: 'guessed',
  };
}

function quotaRefusalSnapshot(pool, {
  cached, connector, subscription, nowMs, resetAtMs, resetSource = 'named', reason,
} = {}) {
  const givenReset = finiteMs(resetAtMs);
  let knownReset = givenReset != null && givenReset > nowMs ? givenReset : null;
  const named = limitWindowsNamed(reason);
  // A measured reset is that of the fullest window on the meter, which need
  // not be the one the notice names.
  if (resetSource === 'measured' && named.length) {
    const measuredOn = windowWithReset(cached, knownReset);
    if (measuredOn && measuredOn !== named[0]) knownReset = null;
  }
  const windowKey = quotaWindowFor(cached, connector, subscription, { reason, resetMs: knownReset, nowMs });
  const info = QUOTA_WINDOWS[windowKey] ?? QUOTA_WINDOWS.seven_day;
  const next = knownReset != null
    ? { resetsAtMs: knownReset, resetSource: resetSource === 'measured' ? 'measured' : 'named' }
    : nextResetForWindow(windowKey, cached, nowMs);
  const resetsAt = new Date(next.resetsAtMs).toISOString();
  const refusedAt = new Date(nowMs).toISOString();
  const snapshot = cached && typeof cached === 'object' ? { ...cached } : {};
  snapshot.pool ??= pool;
  snapshot.captured_at = refusedAt;
  snapshot.source = 'quota-refusal';
  // There is one marker. A running one whose reset was named gives way only to
  // a named reset that is later. Attempts in flight together are refused
  // together, and the second notice can say no more than "You've hit your
  // limit", or name a model's week that ends sooner.
  const running = runningNamedMarker(cached, nowMs);
  const runningKey = MARKER_WINDOW_KEYS[running?.window];
  const replaces = !running || (next.resetSource === 'named' && resetLater(next.resetsAtMs, finiteMs(running.resets_at)));
  snapshot.quota_refusal = replaces
    ? {
      source: 'quota-refusal',
      refused_at: refusedAt,
      resets_at: resetsAt,
      reset_source: next.resetSource,
      window: info.name,
      window_seen: windowSeenBefore(cached, windowKey, nowMs),
      reason: reason ? String(reason).slice(0, 300) : null,
    }
    : { ...running, refused_at: refusedAt };
  // Behind the running marker, another window is shown full only when this
  // notice was about it, and only until the next live reading.
  const shown = replaces || (windowKey !== runningKey && next.resetSource !== 'guessed'
    && (named.includes(windowKey) || next.resetSource === 'named'));
  if (shown) {
    snapshot[windowKey] = {
      ...(snapshot[windowKey] && typeof snapshot[windowKey] === 'object' ? snapshot[windowKey] : {}),
      utilization: 100,
      resets_at: resetsAt,
      source: 'quota-refusal',
      reset_source: next.resetSource,
    };
  }
  return { snapshot, marker: quotaRefusalOf(snapshot), windowKey };
}

/**
 * Refresh a pool immediately after a quota refusal. The forced read bypasses
 * FRESH_MS. A live reading wins and naturally replaces any prior marker; when
 * the reader is absent or fails, the refusal is persisted as a synthetic 100%
 * reading for the refused window (quotaWindowFor) so stale low usage cannot
 * route another attempt back to the refused pool. `resetAtMs` is the limit's known
 * reset and `resetSource` how it is known: `named` (the provider's notice,
 * the default) or `measured` (a meter reading). With neither the marker's
 * reset is guessed, and the marker then keeps no pool out
 * (framework.js windowSpent).
 */
export async function refreshMeterAfterQuota(pool, opts = {}) {
  const nowMs = finiteMs(opts.nowMs) ?? Date.now();
  const reader = opts.reader ?? opts.meterReader ?? opts.readMeter;
  let reading = null;
  try {
    reading = await getMeterReading(pool, {
      ...opts,
      reader,
      force: true,
      // A reading from before the refusal must not stand in for one after it.
      shareMs: 0,
      nowMs,
    });
  } catch {
    reading = null;
  }
  if (reading?.source === 'live') return reading;

  const home = opts.bullswarmDir ?? opts.home ?? METERS_DIR();
  migratePoolNameHome(home);
  const cache = new MeterCache(join(home, 'meters'));
  const cached = readCached(cache, pool);
  const marker = quotaRefusalSnapshot(pool, {
    cached,
    connector: opts.connector ?? null,
    subscription: opts.subscription ?? null,
    nowMs,
    resetAtMs: opts.resetAtMs ?? opts.resetsAt ?? null,
    resetSource: opts.resetSource ?? 'named',
    reason: opts.reason ?? opts.message ?? null,
  });
  cache.put(pool, marker.snapshot);
  // A quota refusal is an authoritative routing wall. The normal meter hold
  // only controls when a provider is retried, so do not let it relabel this
  // synthetic snapshot as a generic stale HTTP error.
  try { cache.clearHold(pool); } catch { /* best effort */ }
  return {
    snapshot: marker.snapshot,
    source: 'quota-refusal',
    quotaRefusal: marker.marker,
    ...paceSnapshot(marker.snapshot, nowMs),
  };
}

/** Best-effort reading for all pools that have readers; never throws. */
export async function getAllMeterReadings(poolNames, opts = {}) {
  const out = {};
  // Load providers once for the whole batch, not once per pool.
  if (!opts.reader && !opts.providers && poolNames.length) {
    try {
      opts = { ...opts, providers: loadProviders(opts.bullswarmDir ?? METERS_DIR()).providers };
    } catch { /* each pool then reports its own error below */ }
  }
  let completed = 0;
  await Promise.all(
    poolNames.map(async (p, index) => {
      opts.onProgress?.({ stage: 'start', pool: p, index: index + 1, total: poolNames.length });
      try {
        out[p] = await getMeterReading(p, opts);
      } catch (err) {
        out[p] = {
          snapshot: null,
          source: 'error',
          error: err,
          meterError: err?.meterError ?? meterErrorText(err),
          holdUntil: Number.isFinite(err?.holdUntil) ? err.holdUntil : null,
          ...(meterSignInFailed(err) ? { signInFailed: true } : {}),
          ...(Number.isFinite(err?.keyExpiresAt) ? { keyExpiresAt: err.keyExpiresAt } : {}),
          pacing: null,
          burstGate: false,
          windows: {},
        };
      } finally {
        completed += 1;
        opts.onProgress?.({ stage: 'complete', pool: p, completed, total: poolNames.length });
      }
    }),
  );
  return out;
}

// --- reading history --------------------------------------------------------
//
// MeterCache keeps ONE snapshot per pool, so nothing in the tree could answer
// "how fast is this pool burning its window?" — that needs two readings and
// the work dispatched between them. Every live reading is therefore also
// appended to `<meters dir>/history/<pool>.jsonl`, one JSON object per line,
// oldest first. The log is best-effort: a failure to record history never
// fails a meter read, and a rate with no series stays null rather than
// becoming an invented number.

/** Lines kept when the log is rewritten. */
export const MAX_HISTORY_LINES = 500;
/** Line count above which the log is rewritten down to MAX_HISTORY_LINES. */
export const HISTORY_REWRITE_AT = 600;

/** Snapshot window key → history window key. `weekly` is the spend-model name. */
const HISTORY_WINDOWS = [
  ['five_hour', 'five_hour'],
  ['weekly', 'seven_day'],
  ['monthly', 'monthly'],
];

// `captured_at` is stored as an ISO instant. Grouping for a dashboard is in
// the machine's local zone, matching the workflow history view rather than
// silently treating UTC midnight as the operator's day boundary.
const HISTORY_DAY_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  year: 'numeric', month: '2-digit', day: '2-digit',
});

function historyDayKey(capturedAtMs) {
  return HISTORY_DAY_FORMATTER.format(new Date(capturedAtMs));
}

/** Default meters directory — the same one MeterCache writes snapshots into. */
export function metersDir() {
  return join(METERS_DIR(), 'meters');
}

/** History log path. Pool → filename exactly as MeterCache names snapshots. */
export function meterHistoryPath(pool, dir = metersDir()) {
  return join(dir, 'history', `${pool}.jsonl`);
}

/**
 * The one history line a snapshot is worth: its capture time plus every
 * window it actually reported. A snapshot with no readable window produces
 * null — an empty line would only pad the log.
 */
export function meterHistoryEntry(snapshot, opts = {}) {
  if (!snapshot?.captured_at) return null;
  const providerAt = snapshot.provider_at ?? snapshot.provider_timestamp
    ?? snapshot.providerAt ?? snapshot.captured_at;
  const entry = {
    captured_at: snapshot.captured_at,
    provider_at: providerAt,
    providerAt,
    source: typeof opts.source === 'string' && opts.source.trim()
      ? opts.source.trim()
      : (typeof snapshot.source === 'string' && snapshot.source.trim()
        ? snapshot.source.trim() : 'live'),
  };
  let hasWindow = false;
  for (const [key, source] of HISTORY_WINDOWS) {
    const window = snapshot[source];
    const raw = window?.utilization;
    // M4: a window the provider did not report is absent from the line, never
    // a zero — Number(null) is 0 and that zero would read as "spent nothing".
    const utilization = usedPctOf(raw);
    if (utilization == null) continue;
    hasWindow = true;
    const resolutionPct = meterResolutionPct({
      pool: opts.pool ?? snapshot.pool,
      window,
      value: utilization,
      snapshot,
    });
    entry[key] = {
      // Keep the original fields consumed by src/lib/spend.js and older
      // history files, while adding explicit ledger vocabulary for new code.
      utilization,
      used_pct: utilization,
      usedPct: utilization,
      resets_at: window.resets_at ?? null,
      resetsAt: window.resets_at ?? null,
      window: key,
      resolution_pct: resolutionPct,
      resolutionPct,
    };
    const windowMs = declaredWindowMs(window);
    if (windowMs != null) entry[key].window_ms = windowMs;
  }
  return hasWindow ? entry : null;
}

function historyWindowValue(entry, key) {
  const value = entry?.[key];
  if (!value || typeof value !== 'object') return null;
  const usedPct = usedPctOf(value.used_pct ?? value.usedPct ?? value.utilization);
  if (usedPct == null) return null;
  return {
    usedPct,
    resetsAt: value.resets_at ?? value.resetsAt ?? null,
  };
}

function annotateIntervals(entry, previous, pool = null) {
  if (!entry || typeof entry !== 'object') return entry;
  const deltas = {};
  for (const [key] of HISTORY_WINDOWS) {
    const current = historyWindowValue(entry, key);
    if (!current) continue;
    const prior = historyWindowValue(previous, key);
    const delta = monotonicIntervalDelta(prior, current);
    const resolutionPct = Number(entry[key]?.resolution_pct
      ?? entry[key]?.resolutionPct);
    const resolution = Number.isFinite(resolutionPct) && resolutionPct > 0
      ? resolutionPct
      : meterResolutionPct({ pool, window: entry[key], value: current.usedPct });
    entry[key].resolution_pct = resolution;
    entry[key].resolutionPct = resolution;
    entry[key].delta_pct = delta.deltaPct;
    entry[key].deltaPct = delta.deltaPct;
    entry[key].delta_reason = delta.reason;
    deltas[key] = {
      deltaPct: delta.deltaPct,
      resolutionPct: resolution,
      reason: delta.reason,
      from: previous?.captured_at ?? null,
      to: entry.captured_at ?? null,
    };
  }
  entry.deltas = deltas;
  return entry;
}

/**
 * Append one reading to the pool's history log, capping the file.
 * Returns the appended entry, or null when nothing was recorded (unusable
 * snapshot, duplicate capture time, or an I/O failure).
 */
export function appendMeterHistory(pool, snapshot, opts = {}) {
  const entry = meterHistoryEntry(snapshot, { ...opts, pool });
  if (!entry) return null;
  const path = meterHistoryPath(pool, opts.dir ?? metersDir());
  const line = JSON.stringify(entry);
  try {
    mkdirSync(join(path, '..'), { recursive: true });
    const raw = existsSync(path) ? readFileSync(path, 'utf8') : '';
    const lines = raw.split('\n').filter((l) => l.trim());
    // The same snapshot can be handed to us twice (a cached reading re-put by
    // a caller); a repeated capture time is not a second observation.
    if (lines.length && capturedAtOf(lines[lines.length - 1]) === entry.captured_at) return null;
    const previous = latestHistoryEntry(lines, entry.captured_at);
    annotateIntervals(entry, previous, pool);
    if (lines.length + 1 > HISTORY_REWRITE_AT) {
      writeFileSync(path, `${[...lines, line].slice(-MAX_HISTORY_LINES).join('\n')}\n`);
    } else {
      appendFileSync(path, raw && !raw.endsWith('\n') ? `\n${line}\n` : `${line}\n`);
    }
    return entry;
  } catch {
    // History is an optimization for routing, never a precondition for it.
    return null;
  }
}

function capturedAtOf(line) {
  try {
    return JSON.parse(line)?.captured_at ?? null;
  } catch {
    return null;
  }
}

function latestHistoryEntry(lines, beforeCapturedAt = null) {
  const beforeMs = beforeCapturedAt == null ? Infinity : Date.parse(beforeCapturedAt);
  let latest = null;
  let latestMs = -Infinity;
  for (const line of lines) {
    try {
      const value = JSON.parse(line);
      const at = Date.parse(value?.captured_at ?? '');
      if (!Number.isFinite(at) || at >= beforeMs || at < latestMs) continue;
      latest = value;
      latestMs = at;
    } catch { /* torn rows are skipped */ }
  }
  return latest;
}

/**
 * Read a pool's recorded readings, oldest first. Unparseable or undated lines
 * are skipped rather than throwing — a truncated write must not blind routing.
 *
 * @param {string} pool
 * @param {{dir?: string, sinceMs?: number|null}} [opts]
 * @returns {Array<{captured_at: string, capturedAtMs: number}>}
 */
export function readMeterHistory(pool, opts = {}) {
  const {
    dir = metersDir(), sinceMs = null, untilMs = null,
    day = null, date = null,
  } = opts;
  const wantedDay = day ?? date;
  let raw;
  try {
    raw = readFileSync(meterHistoryPath(pool, dir), 'utf8');
  } catch {
    return [];
  }
  const out = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;
    const capturedAtMs = Date.parse(entry.captured_at);
    if (!Number.isFinite(capturedAtMs)) continue;
    if (sinceMs != null && capturedAtMs < sinceMs) continue;
    if (untilMs != null && capturedAtMs > untilMs) continue;
    if (wantedDay != null && historyDayKey(capturedAtMs) !== historyDayKeyFor(wantedDay)) continue;
    out.push({ ...entry, capturedAtMs });
  }
  out.sort((a, b) => a.capturedAtMs - b.capturedAtMs);
  let previous = null;
  for (const entry of out) {
    // Older rows predate the ledger metadata. Enrich them in memory so a
    // caller can replay the complete series without rewriting user files.
    if (entry.source == null) entry.source = 'legacy';
    if (entry.provider_at == null) entry.provider_at = entry.captured_at;
    if (entry.providerAt == null) entry.providerAt = entry.provider_at;
    annotateIntervals(entry, previous, pool);
    previous = entry;
  }
  return out;
}

/**
 * Turn retained readings into consecutive, monotonic meter intervals. Missing
 * windows simply have no interval; a reset/decrease is represented with a
 * null delta and reason rather than a negative spend observation. Zero deltas
 * remain measurable rows and carry the meter resolution so callers can label
 * them as below-resolution instead of treating them as exact zero spend.
 */
export function meterHistoryIntervals(pool, opts = {}) {
  const history = readMeterHistory(pool, opts);
  const intervals = [];
  for (let i = 1; i < history.length; i += 1) {
    const previous = history[i - 1];
    const current = history[i];
    for (const [window] of HISTORY_WINDOWS) {
      const from = historyWindowValue(previous, window);
      const to = historyWindowValue(current, window);
      if (!from || !to) continue;
      const delta = monotonicIntervalDelta(from, to);
      const resolutionPct = Number(to.resolution_pct ?? to.resolutionPct)
        || meterResolutionPct({ pool, window: to, value: to.usedPct });
      intervals.push({
        pool,
        window,
        from: previous.captured_at,
        at: current.captured_at,
        providerAt: current.provider_at ?? current.captured_at,
        source: current.source ?? 'legacy',
        fromUsedPct: from.usedPct,
        usedPct: to.usedPct,
        resetsAt: to.resetsAt ?? null,
        deltaPct: delta.deltaPct,
        resolutionPct,
        reason: delta.reason,
        row: i,
      });
    }
  }
  return intervals;
}

function historyDayKeyFor(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return historyDayKey(value);
  if (value instanceof Date && Number.isFinite(value.getTime())) return historyDayKey(value.getTime());
  const text = String(value ?? '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? historyDayKey(parsed) : text;
}

/**
 * Group a pool's retained readings by local day. The returned object only has
 * days present in the capped log; it never fabricates older empty days.
 */
export function readMeterHistoryDays(pool, opts = {}) {
  const grouped = {};
  for (const entry of readMeterHistory(pool, opts)) {
    const day = historyDayKey(entry.capturedAtMs);
    (grouped[day] ??= []).push(entry);
  }
  return grouped;
}

export { FRESH_MS, STALE_MS };
