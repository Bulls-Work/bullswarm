// Pool toggle records: who turned a pool on or off for routing, when, and why.
//
// Every writer of `state.pools[<pool>].enabled` goes through setPoolEnabled()
// inside its own updateState() mutator (state.js S5), so the record lands in
// the same locked, atomic write as the toggle itself. The record lives in
// state.json under `strategy.poolToggles[<pool>]`:
//
//   { latest: <record>, history: [<record>, ...] }   (history: last 20, newest last)
//   record = { enabled, at (ISO), by, reason|null, via }
//
// `by` is the OS user name. Bullswarm has no caller name of its own; the
// caller identity in caller.js is a pane id and a session id read from the
// environment, so it is not used here. No environment value is recorded.

import { userInfo } from 'node:os';

export const POOL_TOGGLE_HISTORY = 20;

/** The OS user name, or null when the system cannot say. */
export function toggleActor() {
  try {
    const name = userInfo().username;
    return typeof name === 'string' && name ? name : null;
  } catch {
    return null;
  }
}

/**
 * Set a pool's routing switch on a state loaded under the lock, and record
 * the change. `onlyIfChanged` skips the record when the
 * pool is already in that state (configure and setup rewrite every pool),
 * except when a person says off to a pool automatic setup had turned off:
 * from then on it is their choice, and setup keeps to it (keptOff); and when
 * the last record says the opposite, because the switch was edited by hand;
 * `defaultEnabled` is what an unset switch means (false for a test fixture).
 *
 * @returns the record written, or null when nothing changed.
 */
export function setPoolEnabled(state, pool, enabled, {
  via, reason = null, onlyIfChanged = false, defaultEnabled = true,
  now = Date.now(), by = toggleActor(),
} = {}) {
  state.pools ??= {};
  state.pools[pool] ??= {};
  const current = state.pools[pool].enabled;
  const before = typeof current === 'boolean' ? current : defaultEnabled;
  // The switch is written either way, as every writer did before records.
  state.pools[pool].enabled = enabled;
  const confirmsOff = enabled === false && via !== 'auto-setup' && current === false && !keptOff(state, pool);
  const recorded = latestPoolToggle(state, pool)?.enabled;
  const outdated = typeof recorded === 'boolean' && recorded !== enabled;
  if (onlyIfChanged && before === enabled && !confirmsOff && !outdated) return null;
  const record = {
    enabled,
    at: new Date(now).toISOString(),
    by,
    reason: typeof reason === 'string' && reason.trim() ? reason.trim() : null,
    via,
  };
  state.strategy ??= {};
  state.strategy.poolToggles ??= {};
  const previous = state.strategy.poolToggles[pool];
  const history = Array.isArray(previous?.history) ? previous.history : [];
  state.strategy.poolToggles[pool] = {
    latest: record,
    history: [...history, record].slice(-POOL_TOGGLE_HISTORY),
  };
  return record;
}

/**
 * The latest toggle record for a pool, or null when none was ever written.
 * Only the five record fields are read back, so a field an older build wrote
 * never reaches `pools --json` or `strategy inventory --json`.
 */
export function latestPoolToggle(state, pool) {
  const latest = state?.strategy?.poolToggles?.[pool]?.latest;
  if (!latest || typeof latest !== 'object' || Array.isArray(latest)) return null;
  const { enabled, at, by, reason, via } = latest;
  return { enabled, at, by, reason, via };
}

/**
 * Off, and not because automatic setup turned it off: a person did, or nobody
 * knows (a switch older than the records). Setup leaves such a pool off.
 */
export function keptOff(state, pool) {
  if (state?.pools?.[pool]?.enabled !== false) return false;
  const latest = latestPoolToggle(state, pool);
  return !(latest?.enabled === false && latest.via === 'auto-setup');
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** `11 Nov 03:00Z` for an ISO time, in UTC; null when it does not parse. */
export function toggleStamp(at) {
  const when = new Date(at);
  if (Number.isNaN(when.getTime())) return null;
  const hh = String(when.getUTCHours()).padStart(2, '0');
  const mm = String(when.getUTCMinutes()).padStart(2, '0');
  return `${when.getUTCDate()} ${MONTHS[when.getUTCMonth()]} ${hh}:${mm}Z`;
}

/**
 * What `bullswarm pools` adds after `disabled` for a pool whose latest record
 * is the disable: ` since 11 Nov 03:00Z by alice: <reason>`. Empty otherwise.
 */
export function disabledSinceText(toggle) {
  if (!toggle || toggle.enabled !== false) return '';
  const stamp = toggleStamp(toggle.at);
  const since = stamp ? ` since ${stamp}` : '';
  const by = toggle.by ? ` by ${toggle.by}` : '';
  return `${since}${by}: ${toggle.reason || 'no reason recorded'}`;
}
