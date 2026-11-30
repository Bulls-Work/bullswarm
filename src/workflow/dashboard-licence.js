// The retained meter log read as one row per local day (readLicencePerDay):
// each pool's paced window, its daily reading and the days its window reset.
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { readMeterHistoryDays } from '../meters/registry.js';
// N1: a missing measurement never becomes a confident zero. Number(null) is
// 0 and Number.isFinite(0) is true, so every reading below goes through this.
import { finiteOrNull } from '../lib/num.js';

function localDayKey(ms) {
  const date = new Date(ms);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function dayStart(ms) {
  const date = new Date(ms);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 12).getTime();
}

/** The quota window a pool's pacing reads, out of one retained meter sample. */
function pacedWindow(pool, sample) {
  const preferred = pool?.pacingWindow === 'monthly' ? 'monthly'
    : pool?.pacingWindow === 'five_hour' ? 'five_hour' : 'weekly';
  return sample?.[preferred] ?? sample?.weekly ?? sample?.monthly ?? sample?.five_hour;
}

/**
 * Providers restate the same window boundary with sub-second jitter on every
 * read (`12:00:00.645530Z`, then `12:00:00.200253Z`), so two readings count as
 * the same window unless the boundary moves by at least a minute. A real
 * rollover moves it by hours or days.
 */
const RESET_TOLERANCE_MS = 60_000;

/**
 * One reading per local day for a pool, and whether its quota window rolled
 * over on that day. A reset is a recorded `resets_at` moving to a new instant
 * — never a falling utilization, which is also what a refund or a corrected
 * reading looks like. The walk covers every retained sample in order, so a
 * reset that happened between two daily readings still lands on its own day.
 */
function poolDayReadings(pool, days) {
  const readings = new Map();
  let lastResetAtMs = null;
  for (const date of Object.keys(days).sort()) {
    const samples = [...days[date]].sort((a, b) => a.capturedAtMs - b.capturedAtMs);
    const reading = { value: null, resetsAt: null, reset: false };
    for (const sample of samples) {
      const window = pacedWindow(pool, sample);
      const resetsAt = typeof window?.resets_at === 'string' ? window.resets_at
        : typeof window?.resetsAt === 'string' ? window.resetsAt : null;
      const resetAtMs = resetsAt ? Date.parse(resetsAt) : NaN;
      if (Number.isFinite(resetAtMs)) {
        if (lastResetAtMs != null && Math.abs(resetAtMs - lastResetAtMs) >= RESET_TOLERANCE_MS) reading.reset = true;
        lastResetAtMs = resetAtMs;
      }
      const value = finiteOrNull(window?.utilization);
      if (value != null) {
        reading.value = value;
        reading.resetsAt = resetsAt;
      }
    }
    readings.set(date, reading);
  }
  return readings;
}

/**
 * Read the retained per-pool meter log into one real row per local day.
 *
 * Memoized (C4c): every output row is keyed by local calendar day, so the
 * result is correct until the local day changes, a pool's flags, window or
 * subscription change, a history file grows (mtime/size), or — for period
 * 'all' — the rollups array identity moves (readIndex swaps it only when the
 * index moves). On a hit the identical object is returned, which also keeps
 * model.stats.pools.licencePerDay identity-stable for the aggregate cache.
 * The returned object is shared: callers must not mutate it.
 */
const LICENCE_MEMO_MAX = 32;
const licenceMemo = new Map();
const rollupsIds = new WeakMap();
let nextRollupsId = 1;

function rollupsIdentity(rollups) {
  if (!rollups || typeof rollups !== 'object') return 0;
  let id = rollupsIds.get(rollups);
  if (id == null) { id = nextRollupsId++; rollupsIds.set(rollups, id); }
  return id;
}

function licenceMemoKey(bullswarmDir, pools, { period, now, rollups }) {
  try {
    const poolDigest = (Array.isArray(pools) ? pools : []).map((pool) => {
      const name = pool?.name ?? '';
      let file = 'absent';
      try {
        const stat = statSync(join(bullswarmDir, 'meters', 'history', `${name}.jsonl`));
        file = `${stat.mtimeMs}:${stat.size}`;
      } catch { /* absent */ }
      return [
        name,
        pool?.enabled === false ? 0 : 1,
        pool?.pacingWindow ?? '',
        JSON.stringify(pool?.subscription ?? null),
        file,
      ].join('|');
    }).join('\n');
    return JSON.stringify([
      bullswarmDir,
      localDayKey(now),
      period,
      period === 'all' ? rollupsIdentity(rollups) : 0,
      poolDigest,
    ]);
  } catch {
    // A pool carrying something JSON cannot encode (a BigInt in a
    // subscription, a cycle) must not turn the memo into a thrower: fall
    // back to an uncached read.
    return null;
  }
}

export function readLicencePerDay(bullswarmDir, pools, { period = '7d', now = Date.now(), rollups = [] } = {}) {
  const key = licenceMemoKey(bullswarmDir, pools, { period, now, rollups });
  if (key == null) return readLicencePerDayUncached(bullswarmDir, pools, { period, now, rollups });
  const hit = licenceMemo.get(key);
  if (hit) return hit;
  const result = readLicencePerDayUncached(bullswarmDir, pools, { period, now, rollups });
  licenceMemo.set(key, result);
  while (licenceMemo.size > LICENCE_MEMO_MAX) licenceMemo.delete(licenceMemo.keys().next().value);
  return result;
}

/** The unmemoized read; exported so tests can compare and so the memo wraps one reader. */
export function readLicencePerDayUncached(bullswarmDir, pools, { period = '7d', now = Date.now(), rollups = [] } = {}) {
  const enabled = (Array.isArray(pools) ? pools : []).filter((pool) => pool?.name && pool.enabled !== false);
  const histories = enabled.map((pool) => {
    const days = readMeterHistoryDays(pool.name, { dir: join(bullswarmDir, 'meters') });
    return { pool, days, readings: poolDayReadings(pool, days) };
  });
  const recordedDays = histories.flatMap((entry) => Object.keys(entry.days));
  if (!recordedDays.length) return { period, rows: [], reason: 'meter history is not loaded' };

  const nowDay = dayStart(now);
  let requestedStart;
  if (period === '30d') requestedStart = nowDay - 29 * 86_400_000;
  else if (period === 'all') {
    const times = (Array.isArray(rollups) ? rollups : [])
      .map((record) => Date.parse(record?.finishedAt ?? record?.startedAt ?? ''))
      .filter(Number.isFinite);
    requestedStart = times.length ? dayStart(Math.min(...times)) : dayStart(Date.parse(recordedDays.sort()[0]));
  } else requestedStart = nowDay - 6 * 86_400_000;

  const firstRecorded = recordedDays.sort()[0];
  const rows = [];
  for (let at = requestedStart; at <= nowDay; at = new Date(new Date(at).setDate(new Date(at).getDate() + 1)).getTime()) {
    const date = localDayKey(at);
    const segments = [];
    for (const { pool, readings } of histories) {
      const reading = readings.get(date);
      if (!reading || reading.value == null) continue;
      // Stats Pools marks the reset day with `▏`; it needs the fact, not a
      // guess from a value that fell.
      const segment = { name: pool.name, value: reading.value };
      if (reading.resetsAt) segment.resetsAt = reading.resetsAt;
      if (reading.reset) segment.reset = true;
      segments.push(segment);
    }
    rows.push({ date, segments });
  }
  const reason = localDayKey(requestedStart) < firstRecorded
    ? `Meter logs retain data from ${firstRecorded}; earlier days in ${period} are blank.`
    : null;
  return { period, rows, reason };
}
