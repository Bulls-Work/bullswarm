// A transient rate limit on a pool cools that pool for every pick.
//
// On 28 Nov 2026, 67 attempts failed `throttle` on cf:deepseek; 40 times the
// same step's next attempt, 20-30 s later, was throttled again inside the same
// per-minute window, and other steps kept picking the pool. A throttle now
// writes a cool-off into the state file, next to the sign-in hold:
//   state.pools[<pool>].throttleCool = { at, until, level, hits }
// Until `until`, picks on this machine leave the pool out (dispatch-pools.js
// preparePools), except the caller's pin and the throttled step's own
// backoff, which sleeps to the cool-off's end. The pool only: never its
// credential-group mates (owner ruling 2, 5 Dec: cf:glm ran 229 attempts on
// the same account with 0 throttles that day). It ends by itself.

export const COOL_SECONDS = Object.freeze([60, 120, 240]);
export const COOL_JITTER_SHARE = 0.25;
export const COOL_MAX_MS = 5 * 60_000;
export const COOL_MEMORY_MS = 10 * 60_000;

const toMs = (value) => {
  const ms = typeof value === 'number' ? value : Date.parse(value ?? '');
  return Number.isFinite(ms) ? ms : null;
};

const clamp01 = (value) => (Number.isFinite(Number(value)) ? Math.min(Math.max(Number(value), 0), 1) : 0);

/**
 * Record a throttle of `pool` at `at` (epoch ms) on a state object and return
 * the record. A wait the provider named sets the length (capped at
 * COOL_MAX_MS, no jitter); else COOL_SECONDS[level] plus 0-25 % jitter. A
 * throttle during a running cool-off keeps its level and takes the later end;
 * one within COOL_MEMORY_MS after it ended goes up a level (cap 2); later
 * starts again at 0.
 */
export function recordThrottle(state, pool, at, { waitMs = null, jitter = 0 } = {}) {
  state.pools ??= {};
  const record = state.pools[pool] ??= {};
  const earlier = record.throttleCool;
  const earlierUntil = toMs(earlier?.until);
  const earlierLevel = Number.isInteger(earlier?.level) ? earlier.level : null;
  let level = 0;
  let running = false;
  if (earlierLevel != null && earlierUntil != null) {
    if (at < earlierUntil) { level = earlierLevel; running = true; }
    else if (at - earlierUntil <= COOL_MEMORY_MS) level = Math.min(earlierLevel + 1, COOL_SECONDS.length - 1);
  }
  const named = Number(waitMs);
  const length = Number.isFinite(named) && named > 0
    ? Math.min(named, COOL_MAX_MS)
    : Math.round(COOL_SECONDS[level] * 1000 * (1 + clamp01(jitter) * COOL_JITTER_SHARE));
  const until = running ? Math.max(earlierUntil, at + length) : at + length;
  record.throttleCool = {
    at: new Date(running ? toMs(earlier.at) ?? at : at).toISOString(),
    until: new Date(until).toISOString(),
    level,
    hits: (running && Number.isInteger(earlier?.hits) ? earlier.hits : 0) + 1,
  };
  return record.throttleCool;
}

/**
 * A success on the pool: the next cool-off starts at the first level again.
 * A running cool-off is not ended (one success says nothing about the
 * minute's budget). Returns whether anything changed.
 */
export function clearCoolLevel(state, pools) {
  let changed = false;
  for (const name of pools) {
    const cool = state.pools?.[name]?.throttleCool;
    if (cool && cool.level !== 0) {
      cool.level = 0;
      changed = true;
    }
  }
  return changed;
}

/**
 * The cool-off each named pool is under at `now`: `{ [pool]: { at, until, via } }`.
 * Pools not cooling are absent. Only a pool's own record counts.
 * `names` is a list of pool names or an object keyed by them.
 */
export function activeCools(records, names, now) {
  const list = Array.isArray(names) ? names : Object.keys(names ?? {});
  const cooled = {};
  for (const name of list) {
    const cool = records?.[name]?.throttleCool;
    const until = toMs(cool?.until);
    if (until != null && until > now) cooled[name] = { at: cool.at, until: cool.until, via: name };
  }
  return cooled;
}

/** Whether a pool view carries a cool-off still running at `now`. */
export function coolActive(pool, now = Date.now()) {
  const until = toMs(pool?.throttleCool?.until);
  return until != null && until > now;
}

function ageText(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m`;
}

/** `rate-limited 40s ago, cooling until 2026-12-05T18:51:05.000Z` */
export function coolText(cool, now = Date.now()) {
  const at = toMs(cool?.at);
  const age = at == null ? '' : ` ${ageText(now - at)} ago`;
  return `rate-limited${age}, cooling until ${new Date(toMs(cool?.until)).toISOString()}`;
}
