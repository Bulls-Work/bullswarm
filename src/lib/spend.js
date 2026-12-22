// bullswarm spend model — how fast a pool burns its window, from real records.
//
// Doctrine (extends the meter doctrine in src/meters/framework.js):
//   S1. Every number here is derived from something that was recorded: two
//       meter readings and the worker-minutes dispatched between them, or a
//       decision-log attempt with a real wall time. Nothing is assumed.
//   S2. Every estimate carries its basis — `source: history | bootstrap |
//       default` plus the sample count behind it. A caller that cannot see
//       the basis cannot tell a measurement from a guess.
//   S3. No usable record means `null`, never a plausible-looking number. A
//       pool nobody measured is unknown, not cheap and not expensive.
//   S4. Utilization only rises inside a window. A drop, or a changed
//       resets_at, means the window rolled over: that pair is not a rate
//       observation and is dropped rather than smoothed.

import {
  WINDOW_KEYS,
  declaredWindowMs,
  monthlyWindowMs,
  normalizePacingWindow,
  projectedUtilization,
  usedPctOf,
} from '../meters/framework.js';
import { readMeterHistory } from '../meters/registry.js';
// One strict numeric coercion for the whole codebase (src/lib/num.js): a
// missing measurement stays null instead of becoming a confident zero.
import { finiteOrNull as num } from './num.js';
import { DECISION_LOG_ARCHIVE, resolveLeanDecisionLog } from './state.js';

/**
 * Floor on any expected duration. Under-estimating an assignment's length
 * under-books the quota it will spend, which is the failure this model
 * exists to prevent; five minutes is the shortest assignment worth booking.
 */
export const MIN_EXPECTED_MINUTES = 5;

/**
 * Documented fallbacks, in minutes, when the decision log has too few
 * matching attempts to take a median. Raised to MIN_EXPECTED_MINUTES on the
 * way out, so `build/low` reports 5 rather than its table value of 4.
 */
export const DEFAULT_EXPECTED_MINUTES = {
  build: { high: 10, medium: 6, low: 4 },
  analyze: { high: 5, medium: 5, low: 5 },
  chore: { high: 5, medium: 5, low: 5 },
};

/** Matching attempts required before a median beats the documented default. */
export const MIN_DURATION_SAMPLES = 3;
/** Usable reading pairs required before a fitted rate beats the bootstrap. */
export const MIN_RATE_PAIRS = 2;

/**
 * Worker-minutes that must be attributable to a window before the utilization
 * observed over it counts as a RATE (S3).
 *
 * A rate is percentage points per worker-minute, so the denominator is the
 * dispatch that produced them. A pool can be at 26% of its 5-hour window with
 * six seconds of Bullswarm dispatch recorded against it — the quota was spent
 * by the operator's own interactive session, not by us — and 26 ÷ 0.1 is not a
 * measurement of anything: it is 260% per minute, which forecasts every pool
 * past the burst line the instant it takes its first assignment. Below this
 * floor the rate is null (unknown), so routing falls back to the flat
 * in-flight penalty instead of a number the denominator cannot support. Five
 * minutes is MIN_EXPECTED_MINUTES: one assignment's worth of real dispatch.
 */
export const MIN_RATE_MINUTES = MIN_EXPECTED_MINUTES;

// --- small helpers -----------------------------------------------------------

function round(value, digits) {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Canonicalise a provider reset timestamp for window identity comparisons.
 *
 * Some providers (notably Claude) return a freshly generated timestamp with
 * milliseconds on every poll even while the quota window is unchanged. A
 * reset is a window boundary, not a sub-second measurement, so S4 compares
 * these values at whole-second resolution. Values that cannot be parsed stay
 * null so callers can treat the reset as unknown rather than displaying a
 * fabricated timestamp.
 */
export function normalizeResetsAt(value) {
  if (value == null || value === '') return null;
  const parsed = value instanceof Date
    ? value.getTime()
    : typeof value === 'number'
      ? value
      : Date.parse(String(value));
  if (!Number.isFinite(parsed)) return null;
  // Numeric reset values in provider payloads are normally epoch
  // milliseconds. Accept epoch seconds as a small convenience without
  // changing the ISO strings emitted by the readers.
  const milliseconds = typeof value === 'number' && Math.abs(parsed) < 1e12
    ? parsed * 1000
    : parsed;
  return new Date(Math.floor(milliseconds / 1000) * 1000).toISOString();
}

/** Pool name from a name, a pool view, or a connector. */
export function poolNameOf(pool) {
  if (typeof pool === 'string') return pool;
  return pool?.name ?? pool?.pool ?? null;
}

function laneOf(entry) {
  return entry?.lane ?? entry?.routing?.lane ?? null;
}

/**
 * `bullswarm run` logs no effort tier; the V2 dispatcher records it under
 * `routing.effort` (src/workflow/v2-dispatch.js). Accept every shape a writer
 * has used rather than silently dropping the samples.
 */
function effortOf(entry) {
  return entry?.effort ?? entry?.effortTier
    ?? entry?.routing?.effort ?? entry?.routing?.effortTier ?? null;
}

function poolOf(entry) {
  return entry?.picked ?? entry?.pool ?? entry?.poolName ?? null;
}

/**
 * The wall-clock interval one recorded attempt occupied.
 *
 * Decision-log entries carry `ts` (the moment the attempt finished) and
 * `wallSec`; attempt records carry `startedAt`/`finishedAt`. Both are
 * accepted. Token counts are deliberately ignored — they are
 * `estimated:utf8-bytes/4` in this log and would not survive S1.
 *
 * @returns {{startMs: number, endMs: number, minutes: number}|null}
 */
export function attemptWindow(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const startMs = num(Date.parse(entry.startedAt ?? ''));
  const endMs = num(Date.parse(entry.finishedAt ?? entry.ts ?? ''));
  const wallSec = num(entry.wallSec);
  const durationMs = num(entry.durationMs)
    ?? (wallSec != null ? wallSec * 1000 : null)
    ?? (startMs != null && endMs != null ? endMs - startMs : null);
  if (durationMs == null || durationMs <= 0) return null;
  const start = startMs ?? (endMs != null ? endMs - durationMs : null);
  const end = endMs ?? (startMs != null ? startMs + durationMs : null);
  if (start == null || end == null || end <= start) return null;
  return { startMs: start, endMs: end, minutes: (end - start) / 60_000 };
}

function overlapMinutes(startMs, endMs, fromMs, toMs) {
  const overlap = Math.min(endMs, toMs) - Math.max(startMs, fromMs);
  return overlap > 0 ? overlap / 60_000 : 0;
}

/**
 * In-flight records for one pool out of whatever the ledger writer attached.
 * Tolerated shapes: an array of records, `{records: [...]}`, or a map keyed by
 * pool name holding either of those. Records carrying a pool name that is not
 * this pool are dropped; records with no pool name are kept, so a list already
 * scoped to one pool still works.
 */
export function inflightRecordsFor(pool, inflight) {
  const name = poolNameOf(pool);
  const mine = (records) => (Array.isArray(records) ? records : []).filter((r) => {
    const owner = poolOf(r);
    return owner == null || owner === name;
  });
  if (!inflight) return [];
  if (Array.isArray(inflight)) return mine(inflight);
  if (typeof inflight !== 'object') return [];
  const keyed = name != null ? inflight[name] : null;
  if (keyed) return mine(Array.isArray(keyed) ? keyed : keyed.records);
  if (Array.isArray(inflight.records)) return mine(inflight.records);
  return [];
}

/**
 * Minutes an in-flight record still has to run, or null when nobody recorded
 * enough to say. An unknown remainder is left out of a forecast rather than
 * filled in — src/lib/route.js charges those agents its own flat penalty and
 * labels it `penalty`.
 */
export function remainingMinutesOf(record, nowMs = Date.now()) {
  const recorded = num(record?.remainingMinutes);
  if (recorded != null) return Math.max(0, recorded);
  const expected = num(record?.expectedMinutes);
  const startedAt = num(Date.parse(record?.startedAt ?? ''));
  if (expected == null || startedAt == null) return null;
  return Math.max(0, expected - (nowMs - startedAt) / 60_000);
}

// --- expected duration -------------------------------------------------------

/**
 * Whether a recorded dispatch says how long the work takes. A dispatch someone
 * stopped (failureKind `cancelled`, or the dispatcher's fixed cancellation
 * message on older rows) was cut short, and a stalled one (`stalled: true` or
 * failureKind `stalled`) is a transport failure: neither is a duration sample.
 * A failure later shown false (`falseFailure`) ran its full length and keeps
 * its minutes. Dispatch counts and ok shares are decided elsewhere and do not
 * use this.
 */
export function isDurationSample(row) {
  if (!row || typeof row !== 'object') return false;
  if (row.stalled === true || row.failureKind === 'stalled') return false;
  if (row.failureKind === 'cancelled' || row.why === 'workflow cancellation requested') return false;
  return true;
}

/**
 * How long an assignment on this lane and effort tier is expected to run.
 *
 * History wins when the decision log holds at least MIN_DURATION_SAMPLES
 * matching attempts with a real positive wall time (stopped and stalled
 * dispatches are not samples, see isDurationSample): the median of those, never
 * below MIN_EXPECTED_MINUTES. Otherwise the documented default for the pair.
 *
 * @param {{lane?: string, effort?: string, effortTier?: string}} assignment
 * @param {{decisionLog?: Array<object>}} [opts]
 * @returns {{minutes: number, source: 'history'|'default', samples: number}}
 */
export function expectedMinutesFor(assignment = {}, opts = {}) {
  const lane = assignment.lane ?? null;
  const effort = assignment.effort ?? assignment.effortTier ?? null;
  const log = resolveLeanDecisionLog(opts.decisionLog, opts.bullswarmDir);

  const minutes = [];
  for (const entry of log) {
    if (laneOf(entry) !== lane) continue;
    if (effortOf(entry) !== effort) continue;
    if (!isDurationSample(entry)) continue;
    const window = attemptWindow(entry);
    if (window) minutes.push(window.minutes);
  }

  if (minutes.length >= MIN_DURATION_SAMPLES) {
    return {
      minutes: Math.max(MIN_EXPECTED_MINUTES, round(median(minutes), 2)),
      source: 'history',
      samples: minutes.length,
    };
  }
  const fallback = DEFAULT_EXPECTED_MINUTES[lane]?.[effort] ?? MIN_EXPECTED_MINUTES;
  return {
    minutes: Math.max(MIN_EXPECTED_MINUTES, fallback),
    source: 'default',
    samples: minutes.length,
  };
}

// --- worker minutes ----------------------------------------------------------

// Each decision log's attempt windows, per pool and sorted by start, built
// once per log. rateForWindow asks for minutes once per pair of meter
// readings; re-parsing the whole log (archive included) for each pair held
// the panel's usage reload at seconds of CPU (28 Nov profile). The entry
// count and the last entry tell a log that was appended to since.
//
// The archive part is cached by the archive file's identity (path + size +
// mtimeMs), not by the combined array: readDecisionLog builds a fresh array
// every reload, so keying by array identity walked and sorted the whole
// archive every 10 s (R2, 0.41.0). A reload now walks only the live tail and
// merges its numeric windows with the cached archive's. When the archive is
// appended to (rotation is a rewrite and rebuilds), state.js hands us the
// count before the new lines and we walk only those (R2, 0.41.0 follow-up).
//
// The MERGED result is memoized too: mergeWindows spread-copies and re-sorts
// the archive's per-pool arrays, so recomputing it per workerMinutesForPool
// call re-sorted the archive k times per reload for as long as the live tail
// was non-empty (it keeps the last 200 decisions, so on a used home it always
// is). The memo key is the archive's cacheKey plus the live tail's length and
// last row, so a reload that appended nothing sorts nothing, while a reload
// with a new decision (fresh row objects from loadState, content compared)
// still rebuilds.
const POOL_WINDOWS = new WeakMap();
// One entry per archive PATH, holding only that file's current cacheKey: a
// superseded key is dead the moment the file changes, and one warmed entry
// retains the archive's window arrays (~3.9 MB at a 250k-row archive), so
// piling up dead versions of one home cost ~125 MB before the entry cap
// stabilized. The path cap bounds the map across homes.
const ARCHIVE_WINDOWS = new Map();
const ARCHIVE_WINDOWS_MAX = 32;
const MERGED_WINDOWS = new Map();
const MERGED_WINDOWS_MAX = 32;

function windowsByPool(entries) {
  const raw = new Map();
  for (const entry of entries) {
    const owner = poolOf(entry);
    if (owner == null) continue;
    const window = attemptWindow(entry);
    if (!window) continue;
    if (!raw.has(owner)) raw.set(owner, []);
    raw.get(owner).push(window);
  }
  const byPool = new Map();
  for (const [owner, list] of raw) {
    list.sort((a, b) => a.startMs - b.startMs);
    let maxMs = 0;
    for (const window of list) maxMs = Math.max(maxMs, window.endMs - window.startMs);
    byPool.set(owner, {
      starts: list.map((window) => window.startMs),
      ends: list.map((window) => window.endMs),
      maxMs,
    });
  }
  return byPool;
}

function mergeWindows(archived, live) {
  if (!live.size) return archived;
  if (!archived.size) return live;
  const byPool = new Map(archived);
  for (const [owner, windows] of live) {
    const base = byPool.get(owner);
    if (!base) { byPool.set(owner, windows); continue; }
    const starts = [...base.starts, ...windows.starts];
    const ends = [...base.ends, ...windows.ends];
    const order = starts.map((_, index) => index).sort((a, b) => starts[a] - starts[b]);
    byPool.set(owner, {
      starts: order.map((index) => starts[index]),
      ends: order.map((index) => ends[index]),
      maxMs: Math.max(base.maxMs, windows.maxMs),
    });
  }
  return byPool;
}

function archiveWindows(decisionLog, meta) {
  const cached = ARCHIVE_WINDOWS.get(meta.path);
  if (cached && cached.cacheKey === meta.cacheKey) return cached.byPool;
  const archived = decisionLog.slice(0, meta.archived);
  let byPool;
  // An append (state.js saw the same inode grow) lets us walk only the lines
  // added since the cached snapshot and merge their windows, instead of
  // re-walking and re-sorting the whole archive. `fullKey` must match the
  // generation our snapshot came from (a rotation resets it) and
  // `appendedFrom` (the archived count before those lines) must be at or
  // after our own count, so the prefix we already hold is unchanged. A
  // rewrite (rotation) always rebuilds.
  if (cached && meta.fullKey != null && meta.fullKey === cached.fullKey
      && meta.appendedFrom != null && meta.appendedFrom >= cached.count
      && meta.archived >= cached.count) {
    byPool = mergeWindows(cached.byPool, windowsByPool(archived.slice(cached.count)));
  } else {
    byPool = windowsByPool(archived);
  }
  if (!ARCHIVE_WINDOWS.has(meta.path) && ARCHIVE_WINDOWS.size >= ARCHIVE_WINDOWS_MAX) {
    ARCHIVE_WINDOWS.delete(ARCHIVE_WINDOWS.keys().next().value);
  }
  ARCHIVE_WINDOWS.set(meta.path, {
    cacheKey: meta.cacheKey, fullKey: meta.fullKey, count: meta.archived, byPool,
  });
  return byPool;
}

/**
 * The memo key for a live tail: '' when empty, null when unserializable.
 * Only the last row is read, so a reload with nothing new never walks the
 * live rows (0.41 spec R2). An edit to an EARLIER live row is therefore not
 * seen until the tail grows or rotates; nothing in Bullswarm makes one (the
 * log only appends, v2-dispatch.js, and rotates its oldest rows into the
 * archive, state.js), which changes the key. Reviewed 28 Nov (gr5eca, nchnti).
 */
function lastRowKey(row) {
  if (!row) return '';
  try { return JSON.stringify(row); } catch { return null; }
}

/**
 * A decision log's attempt windows per pool, sorted by start — memoized so a
 * reload with no new decision neither walks the archive nor re-sorts the
 * merged arrays. Exported as the seam the R2 guard observes: the same merged
 * object across reloads is the memo, a changed archive or live tail is not.
 */
export function poolWindows(decisionLog) {
  const meta = decisionLog[DECISION_LOG_ARCHIVE];
  if (meta && meta.archived > 0) {
    const live = decisionLog.slice(meta.archived);
    const lastKey = lastRowKey(live[live.length - 1]);
    const cached = lastKey === null ? null : MERGED_WINDOWS.get(meta.cacheKey);
    if (cached && cached.liveLength === live.length && cached.lastKey === lastKey) return cached.byPool;
    const byPool = mergeWindows(archiveWindows(decisionLog, meta), windowsByPool(live));
    if (lastKey !== null) {
      for (const [key, entry] of MERGED_WINDOWS) {
        if (entry.path === meta.path) MERGED_WINDOWS.delete(key);
      }
      if (MERGED_WINDOWS.size >= MERGED_WINDOWS_MAX) MERGED_WINDOWS.delete(MERGED_WINDOWS.keys().next().value);
      MERGED_WINDOWS.set(meta.cacheKey, { path: meta.path, liveLength: live.length, lastKey, byPool });
    }
    return byPool;
  }
  const last = decisionLog[decisionLog.length - 1];
  const cached = POOL_WINDOWS.get(decisionLog);
  if (cached && cached.length === decisionLog.length && cached.last === last) return cached.byPool;
  const byPool = windowsByPool(decisionLog);
  POOL_WINDOWS.set(decisionLog, { length: decisionLog.length, last, byPool });
  return byPool;
}

/** The first index whose value is >= target, in an ascending array. */
function lowerBound(values, target) {
  let lo = 0;
  let hi = values.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (values[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Worker-minutes dispatched to a pool inside [fromMs, toMs] — the denominator
 * of every spend rate. Finished attempts contribute the part of their run that
 * falls inside the interval; in-flight records contribute startedAt..now.
 *
 * @param {string|object} pool
 * @param {number} fromMs
 * @param {number} toMs
 * @param {{decisionLog?: Array<object>, inflight?: any, nowMs?: number}} [opts]
 * @returns {number} minutes (0 when nothing overlaps)
 */
export function workerMinutesForPool(pool, fromMs, toMs, opts = {}) {
  const name = poolNameOf(pool);
  const from = num(fromMs);
  const to = num(toMs);
  if (name == null || from == null || to == null || to <= from) return 0;
  const { inflight = null, nowMs = Date.now() } = opts;
  const decisionLog = resolveLeanDecisionLog(opts.decisionLog, opts.bullswarmDir);

  let minutes = 0;
  const windows = poolWindows(decisionLog).get(name);
  if (windows) {
    // Sorted by start, and no window is longer than maxMs, so only the ones
    // starting in [from - maxMs, to) can overlap.
    const { starts, ends, maxMs } = windows;
    for (let i = lowerBound(starts, from - maxMs); i < starts.length && starts[i] < to; i += 1) {
      minutes += overlapMinutes(starts[i], ends[i], from, to);
    }
  }
  for (const record of inflightRecordsFor(name, inflight)) {
    const startedAt = num(Date.parse(record?.startedAt ?? ''));
    if (startedAt == null) continue;
    minutes += overlapMinutes(startedAt, nowMs, from, to);
  }
  return round(minutes, 4);
}

// --- spend rate --------------------------------------------------------------

/** One window's readings out of a history log, oldest first. */
function seriesFor(history, meta) {
  const out = [];
  for (const entry of Array.isArray(history) ? history : []) {
    const window = entry?.[meta.history] ?? entry?.[meta.snapshot];
    const usedPct = usedPctOf(window?.utilization);
    if (usedPct == null) continue;
    const capturedAtMs = num(entry.capturedAtMs) ?? num(Date.parse(entry.captured_at ?? ''));
    if (capturedAtMs == null) continue;
    out.push({ capturedAtMs, usedPct, resetsAt: window.resets_at ?? null, windowMs: declaredWindowMs(window) });
  }
  out.sort((a, b) => a.capturedAtMs - b.capturedAtMs);
  return out;
}

/** The current reading for one window out of a live snapshot. */
function currentFor(snapshot, meta, nowMs) {
  const window = snapshot?.[meta.snapshot] ?? snapshot?.[meta.history];
  const usedPct = usedPctOf(window?.utilization);
  if (usedPct == null) return null;
  return {
    capturedAtMs: num(Date.parse(snapshot?.captured_at ?? '')) ?? nowMs,
    usedPct,
    resetsAt: window.resets_at ?? null,
    windowMs: declaredWindowMs(window),
  };
}

function rateForWindow(meta, { history, snapshot, workerMinutesBetween, nowMs }) {
  const series = seriesFor(history, meta);
  const current = currentFor(snapshot, meta, nowMs);
  // The live reading is normally already the last history line; add it only
  // when it is genuinely newer, so it is never counted twice.
  if (current && (!series.length || current.capturedAtMs > series[series.length - 1].capturedAtMs)) {
    series.push(current);
  }
  // The newest reading defines the window and its usage, whichever source it
  // came from: a live snapshot older than the history is only an earlier
  // reading. The snapshot wins a tie.
  const last = series[series.length - 1] ?? null;
  const latest = current && (!last || current.capturedAtMs >= last.capturedAtMs) ? current : last;
  const windowUsedPct = latest?.usedPct ?? null;
  const minutesBetween = typeof workerMinutesBetween === 'function' ? workerMinutesBetween : null;

  // 1. Fitted rate: utilization gained per worker-minute, pooled over every
  //    usable consecutive pair. Pooling (Σdelta / Σminutes) rather than
  //    averaging per-pair rates keeps long observations weighted as such.
  let deltaPct = 0;
  let workerMinutes = 0;
  let pairs = 0;
  for (let i = 1; i < series.length; i += 1) {
    const from = series[i - 1];
    const to = series[i];
    const fromReset = normalizeResetsAt(from.resetsAt);
    const toReset = normalizeResetsAt(to.resetsAt);
    // Keep the old equality behavior for two equally absent/invalid raw
    // values, while distinct malformed provider values still break the pair.
    if (fromReset === null || toReset === null
      ? from.resetsAt !== to.resetsAt
      : fromReset !== toReset) {
      continue; // S4: the window rolled over
    }
    if (to.usedPct < from.usedPct) continue; // S4: utilization only rises
    const minutes = minutesBetween ? num(minutesBetween(from.capturedAtMs, to.capturedAtMs)) : null;
    if (minutes == null || minutes <= 0) continue; // nothing was dispatched
    deltaPct += to.usedPct - from.usedPct;
    workerMinutes += minutes;
    pairs += 1;
  }
  if (pairs >= MIN_RATE_PAIRS && workerMinutes >= MIN_RATE_MINUTES) {
    return {
      ratePerMinute: round(deltaPct / workerMinutes, 6),
      source: 'history',
      samples: pairs,
      windowUsedPct,
    };
  }

  // 2. Bootstrap: the whole window so far — current utilization over the
  //    worker-minutes dispatched since the window opened (M2: the start comes
  //    from the provider's resets_at, never from a locally assumed start).
  //    A window with no constant length (monthly) takes its length from that
  //    same resets_at — the calendar month ending on it — so the start is
  //    still the provider's, never a 30-day assumption.
  const resetsAtMs = num(Date.parse(latest?.resetsAt ?? ''));
  const windowMs = latest?.windowMs ?? meta.windowMs ?? (resetsAtMs != null ? monthlyWindowMs(resetsAtMs) : null);
  if (latest && resetsAtMs != null && num(windowMs) != null && latest.usedPct > 0 && minutesBetween) {
    const windowStartMs = resetsAtMs - windowMs;
    // The bootstrap charges the window's whole usage to Bullswarm's dispatch.
    // Usage already there at a reading taken before Bullswarm had dispatched
    // an assignment's worth of work in this window is not Bullswarm's (a
    // shared login: 82% spent by other sessions, divided by ~10 of our
    // minutes, forecast a 10-minute build past 150%, 2026-12-06). Measure
    // from the earliest such reading instead of from the window start.
    // A single reading is its own baseline: until the window grows past it
    // there is nothing of Bullswarm's to measure. Baseline and end point are
    // the earliest and newest same-window readings of the history and the
    // live snapshot together, so a snapshot older than the history still
    // counts. The match is by window and time, never by object: the snapshot
    // and a history line can be two objects for one reading (review paiii2).
    const resetsKey = normalizeResetsAt(latest.resetsAt);
    const inWindow = current && normalizeResetsAt(current.resetsAt) === resetsKey;
    // On a tie in time the snapshot is the reading (it sets latest and
    // windowUsedPct), so it replaces every history line taken at that moment.
    const readings = series.filter((entry) => normalizeResetsAt(entry.resetsAt) === resetsKey
      && !(inWindow && entry.capturedAtMs === current.capturedAtMs));
    if (inWindow) readings.push(current);
    readings.sort((a, b) => a.capturedAtMs - b.capturedAtMs);
    const first = readings[0] ?? latest;
    const end = readings[readings.length - 1] ?? latest;
    const before = num(minutesBetween(windowStartMs, first.capturedAtMs));
    if (before != null && before < MIN_RATE_MINUTES) {
      const spent = end.usedPct - first.usedPct;
      const since = num(minutesBetween(first.capturedAtMs, nowMs));
      if (spent > 0 && since != null && since >= MIN_RATE_MINUTES) {
        return { ratePerMinute: round(spent / since, 6), source: 'bootstrap', samples: 1, windowUsedPct };
      }
      // Nothing of Bullswarm's to measure yet (S3).
      return { ratePerMinute: null, source: null, samples: pairs, windowUsedPct };
    }
    const minutes = num(minutesBetween(windowStartMs, nowMs));
    if (minutes != null && minutes >= MIN_RATE_MINUTES) {
      return {
        ratePerMinute: round(latest.usedPct / minutes, 6),
        source: 'bootstrap',
        samples: 1,
        windowUsedPct,
      };
    }
  }

  // 3. Nothing usable was recorded (S3).
  return { ratePerMinute: null, source: null, samples: pairs, windowUsedPct };
}

/**
 * Spend rate per window for one pool, in percent of the window per
 * worker-minute, with the basis that produced it.
 *
 * @param {string|object} pool
 * @param {{history?: Array<object>,
 *          workerMinutesBetween?: (fromMs: number, toMs: number) => number,
 *          nowMs?: number, snapshot?: object|null}} [opts]
 * @returns {{fiveHour: object, weekly: object, monthly: object}} each
 *   `{ratePerMinute, source: 'history'|'bootstrap'|null, samples, windowUsedPct}`
 */
export function spendRateFor(pool, opts = {}) {
  const {
    history = [],
    workerMinutesBetween = null,
    nowMs = Date.now(),
    snapshot = null,
  } = opts;
  const out = {};
  for (const [key, meta] of Object.entries(WINDOW_KEYS)) {
    out[key] = rateForWindow(meta, { history, snapshot, workerMinutesBetween, nowMs });
  }
  return out;
}

// --- attaching to pool views -------------------------------------------------

function historyResolver({ history = null, readHistory = null, historyFor = null, historyDir = null }) {
  const reader = [readHistory, historyFor, typeof history === 'function' ? history : null]
    .find((fn) => typeof fn === 'function') ?? null;
  return (name) => {
    if (name == null) return [];
    if (reader) return reader(name) ?? [];
    if (history && typeof history === 'object' && !Array.isArray(history)) return history[name] ?? [];
    if (Array.isArray(history)) return history;
    try {
      return readMeterHistory(name, historyDir ? { dir: historyDir } : {});
    } catch {
      return [];
    }
  };
}

/**
 * Current utilization for one window of a pool view.
 *
 * The weekly and monthly branches read the rate's own window utilization
 * only: no producer has ever written `pool.weeklyUsedPct` — buildPools writes
 * `usedPct` (the pacing window) and `fiveHourUsedPct` — so reading it first
 * only made the fall-through look conditional when it never was.
 */
function currentUsedPct(pool, key, rate) {
  if (key === 'fiveHour') return num(pool?.fiveHourUsedPct) ?? rate.windowUsedPct ?? null;
  return rate.windowUsedPct ?? null;
}

/**
 * Attach the spend model to pool views in place:
 *
 *   pool.spend.fiveHour / .weekly / .monthly = {ratePerMinute, source, samples}
 *   pool.spend.pacing = {window, ratePerMinute, source, samples} — the same
 *       numbers for the window that PACES this pool (`pool.pacingWindow`,
 *       default weekly), so the surplus routing compares and the load it
 *       charges are measured in the same window.
 *   pool.projectedFiveHourPct / pool.projectedWeeklyPct /
 *   pool.projectedMonthlyPct / pool.projectedPacingPct
 *       = current utilization + rate × the remaining minutes of the pool's
 *         in-flight work (this candidate is NOT included — src/lib/route.js
 *         adds the assignment being routed on top).
 *
 * A pool with nothing in flight projects exactly its current reading. A pool
 * with work in flight and no measured rate projects null: unknown, not zero.
 *
 * @param {Array<object>} pools
 * @param {{history?: object|Function, readHistory?: Function, historyFor?: Function,
 *          historyDir?: string, decisionLog?: Array<object>, inflight?: any,
 *          nowMs?: number}} [opts]
 * @returns {Array<object>} the same pools
 */
export function attachSpend(pools, opts = {}) {
  const list = Array.isArray(pools) ? pools : [];
  const { inflight = null, nowMs = Date.now() } = opts;
  const decisionLog = resolveLeanDecisionLog(opts.decisionLog, opts.bullswarmDir);
  const historyOf = historyResolver(opts);

  for (const pool of list) {
    const name = poolNameOf(pool);
    // Ledger-attached records win; the caller-supplied ledger is the fallback,
    // so this never double-counts one agent. The same resolved list feeds both
    // the denominator (minutes already burned) and the forecast (minutes left).
    const attached = Array.isArray(pool?.inflight?.records) ? pool.inflight.records : null;
    const records = attached ?? inflightRecordsFor(name, inflight);

    const rates = spendRateFor(name, {
      history: historyOf(name),
      workerMinutesBetween: (fromMs, toMs) =>
        workerMinutesForPool(name, fromMs, toMs, { decisionLog, inflight: records, nowMs }),
      nowMs,
      snapshot: pool?.meterSnapshot ?? pool?.snapshot ?? null,
    });

    let remainingMinutes = 0;
    for (const record of records) {
      remainingMinutes += remainingMinutesOf(record, nowMs) ?? 0;
    }

    // The window this pool is paced by decides which rate routing charges.
    // Default weekly: that is what every pool was paced by before 0.28.1, so
    // a pool that declares nothing keeps exactly its old numbers.
    // A 5h-only seat is paced on its 5h window (config.js fiveHourOnlyPace):
    // charge and attribute it on that window, not the weekly default.
    const pacingWindow = String(pool?.pacingWindow ?? '').trim().toLowerCase() === '5h'
      ? '5h'
      : normalizePacingWindow(pool?.pacingWindow) ?? 'weekly';
    const pacingKey = pacingWindow === '5h' ? 'fiveHour' : pacingWindow;
    const rateOf = (key) => ({
      ratePerMinute: rates[key].ratePerMinute,
      source: rates[key].source,
      samples: rates[key].samples,
    });

    pool.spend = {
      fiveHour: rateOf('fiveHour'),
      weekly: rateOf('weekly'),
      monthly: rateOf('monthly'),
      pacing: { window: pacingWindow, ...rateOf(pacingKey) },
    };

    for (const [key, field] of [
      ['fiveHour', 'projectedFiveHourPct'],
      ['weekly', 'projectedWeeklyPct'],
      ['monthly', 'projectedMonthlyPct'],
      [pacingKey, 'projectedPacingPct'],
    ]) {
      const projection = projectedUtilization({
        usedPct: currentUsedPct(pool, key, rates[key]),
        ratePerMinute: rates[key].ratePerMinute,
        inflightRemainingMinutes: remainingMinutes,
        candidateMinutes: 0,
      });
      pool[field] = projection?.projectedPct ?? null;
    }
  }
  return list;
}

/**
 * Copies of `pools` as they will be once one slot frees: each without its
 * in-flight record that ends soonest, its count one lower, and its spend
 * projections read again (attachSpend reads `inflight.records`). The caller's
 * pool objects are never changed. Best effort: a failed read keeps a copy's
 * current view. Used by dispatch's cap wait (v2-dispatch.js F2) and the
 * dry-run preview (pick-preview.js), so both judge a capped pool the same way.
 */
export function poolsWithSlotFreed(pools, { historyDir, decisionLog, nowMs = Date.now() } = {}) {
  const copies = pools.map((pool) => {
    const records = [...(pool.inflight?.records ?? [])]
      .sort((a, b) => (remainingMinutesOf(a, nowMs) ?? Infinity) - (remainingMinutesOf(b, nowMs) ?? Infinity))
      .slice(1);
    return { ...pool, inflight: { ...(pool.inflight ?? {}), count: Math.max(0, (pool.inflight?.count ?? 0) - 1), records } };
  });
  try { attachSpend(copies, { historyDir, decisionLog, nowMs }); } catch { /* the copies keep their view */ }
  return copies;
}
