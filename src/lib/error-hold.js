// A pool whose attempts keep ending in provider errors is held out of picks.
//
// On 18 Dec 2026 one pool failed 208 jobs in a row with `provider stream
// reported error` (228 by 19 Dec 00:51Z) and every pick kept sending it work.
// The dispatch now counts, per pool and across every run on the machine,
// attempts that end with failure kind `provider` in a row:
//   state.pools[<pool>].errorHold = { count, at, heldAt?, until?, level?, trial? }
// ERROR_HOLD_AFTER in a row hold the pool (this pool only, never its
// credential-group mates) for 15 minutes, then 30, then 60 (the cap). While
// held no job goes to it, a pin included. When the time is over one job may
// go as a trial, claimed in the state file just before its spawn: its
// success, or a failure that proves the provider answered, ends the hold; a
// `provider` failure holds the pool for the next length; any other end frees
// the claim. A claim lapses when its process is gone, at the latest after
// TRIAL_LAPSE_MS. Duration and speed are never used.
//
// A login the provider refuses outright (a connector's `loginRefusedSignatures`,
// verdict `loginRefused`) holds the pool and its credential-group mates after
// ONE attempt, on the same record with `loginRefused: true`: the same lengths
// and trial rule, ended only by a success or an answered failure.

import { isProcessAlive } from './assignments.js';

export const ERROR_HOLD_AFTER = 8;
export const ERROR_HOLD_MINUTES = Object.freeze([15, 30, 60]);
export const TRIAL_LAPSE_MS = 2 * 60 * 60_000;
// Failures that prove the provider answered: they reset the count like a success.
export const ANSWERED_KINDS = new Set(['failed-evidence', 'bad-citation', 'schema', 'not-produced']);

const toMs = (value) => {
  const ms = typeof value === 'number' ? value : Date.parse(value ?? '');
  return Number.isFinite(ms) ? ms : null;
};

// A malformed record is ignored (read as none).
function recordOf(state, pool) {
  const record = state?.pools?.[pool]?.errorHold;
  return record && typeof record === 'object' && Number.isInteger(record.count) && record.count >= 0 ? record : null;
}

function trialLive(trial, now, alive) {
  const at = toMs(trial?.at);
  return at != null && now - at < TRIAL_LAPSE_MS && alive(trial.pid);
}

/**
 * Record the end of an attempt on `pool` on a state object. `kind` is the
 * attempt's failure kind (null on success), `trialId` the claim it ran under.
 * Returns whether the state changed.
 */
export function recordAttemptEnd(state, pool, { ok = false, kind = null, at, trialId = null, loginRefused = false, message = null } = {}) {
  const record = recordOf(state, pool);
  const hasRaw = state?.pools?.[pool]?.errorHold !== undefined;
  if (ok || ANSWERED_KINDS.has(kind)) {
    return hasRaw ? clearErrorHold(state, pool) : false;
  }
  const until = toMs(record?.until);
  const isTrial = trialId != null && record?.trial?.id === trialId;
  if (kind !== 'provider' && !loginRefused) {
    if (!isTrial) return false;
    delete record.trial;
    return true;
  }
  state.pools ??= {};
  const target = state.pools[pool] ??= {};
  const stamp = new Date(at).toISOString();
  // The last provider error's short message, or the login refusal, names the cause.
  const cause = loginRefused ? { loginRefused: true } : message ? { message } : {};
  if (until == null) {
    const count = (record?.count ?? 0) + 1;
    target.errorHold = count >= ERROR_HOLD_AFTER || loginRefused
      ? { count, at: stamp, heldAt: stamp, until: new Date(at + ERROR_HOLD_MINUTES[0] * 60_000).toISOString(), level: 0, ...cause }
      : { count, at: stamp, ...cause };
    return true;
  }
  // Held: only the trial's own failure lengthens it; jobs that were already
  // running add to the count and nothing else.
  record.count += 1;
  record.at = stamp;
  if (loginRefused) record.loginRefused = true;
  else if (message && !record.loginRefused) record.message = message;
  if (isTrial) {
    const level = Math.min((Number.isInteger(record.level) ? record.level : 0) + 1, ERROR_HOLD_MINUTES.length - 1);
    Object.assign(record, { heldAt: stamp, until: new Date(at + ERROR_HOLD_MINUTES[level] * 60_000).toISOString(), level });
    delete record.trial;
  }
  return true;
}

/**
 * The hold `pool` is under at `now` as a view `{ count, at, until, trial }`
 * (`trial` true while a trial job runs), or null when a job may go to it.
 */
export function errorHoldOf(record, now, alive = isProcessAlive) {
  if (!record || typeof record !== 'object' || !Number.isInteger(record.count)) return null;
  const until = toMs(record.until);
  if (until == null) return null;
  const trial = until <= now && trialLive(record.trial, now, alive);
  if (until <= now && !trial) return null;
  return {
    count: record.count, at: record.at, until: record.until, trial,
    ...(record.loginRefused === true ? { loginRefused: true } : {}),
    ...(typeof record.message === 'string' && record.message ? { message: record.message } : {}),
  };
}

/** `{ [pool]: view }` for each named pool held at `now` (`names`: list or object keyed by name). */
export function activeErrorHolds(records, names, now, alive = isProcessAlive) {
  const held = {};
  for (const name of Array.isArray(names) ? names : Object.keys(names ?? {})) {
    const view = errorHoldOf(records?.[name]?.errorHold, now, alive);
    if (view) held[name] = view;
  }
  return held;
}

/** Whether a pool view carries an error hold at `now`. */
export function errorHoldActive(pool, now = Date.now()) {
  const hold = pool?.errorHold;
  if (!hold) return false;
  if (hold.trial === true) return true;
  const until = toMs(hold.until);
  return until != null && until > now;
}

/**
 * Claim the trial job of `pool` on a state object, just before its spawn.
 * 'none': the pool is not under a hold (no claim needed); 'won': this job is
 * the trial; 'lost': the pool is still held or another job holds the trial.
 */
export function claimTrial(state, pool, { id, pid = process.pid, now, alive = isProcessAlive } = {}) {
  const record = recordOf(state, pool);
  const until = toMs(record?.until);
  if (until == null) return 'none';
  if (until > now || trialLive(record.trial, now, alive)) return 'lost';
  record.trial = { id, pid, at: new Date(now).toISOString() };
  return 'won';
}

/** Remove the hold and the count of `pool` (the operator's `strategy unhold`). */
export function clearErrorHold(state, pool) {
  if (state?.pools?.[pool]?.errorHold === undefined) return false;
  delete state.pools[pool].errorHold;
  if (!Object.keys(state.pools[pool]).length) delete state.pools[pool];
  return true;
}

function ageText(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h${minutes % 60 ? ` ${minutes % 60}m` : ''}`;
}

/**
 * `8 provider errors in a row (MODEL_DOWNGRADE_REJECTED), last 3m ago`, or
 * `login refused (no seat or plan), last 3m ago` (the reason, without when it
 * is tried again).
 */
export function errorHoldReason(hold, now = Date.now()) {
  const at = toMs(hold?.at);
  const last = at == null ? '' : `, last ${ageText(now - at)} ago`;
  if (hold?.loginRefused) return `login refused (no seat or plan)${last}`;
  const short = typeof hold?.message === 'string' ? hold.message.replace(/ \(HTTP \d+\)$/, '').slice(0, 60) : '';
  const message = short ? ` (${short})` : '';
  return `${hold?.count} provider errors in a row${message}${last}`;
}

/** The reason with when it is tried again, or `one trial job running`. */
export function errorHoldText(hold, now = Date.now()) {
  const reason = errorHoldReason(hold, now);
  return hold?.trial ? `${reason}, one trial job running` : `${reason}, trial job after ${new Date(toMs(hold?.until)).toISOString()}`;
}
