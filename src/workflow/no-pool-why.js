// Why no pool can take a step now, in one wording (0.37.0).
//
// dispatchV2Action says it when a step fails before, or instead of, an
// attempt; `bullswarm run --dry-run` (pick-preview.js) says the same thing
// before anything runs. A capable pool that cannot take the step is "held",
// with its reason and when it is back; a window at its limit is the first
// reason, so a spent pool never reads as a missing tier model.

import { BURST_BLOCK_PCT, windowSpent } from '../meters/framework.js';
import { authHoldActive, meterSignInDead, meterSignInText } from './dispatch-pools.js';
import { AUTH_HOLD_WORDS, signedInAgain } from '../lib/auth-hold.js';
import { PINNED_ALLOWED, operatorLimits, poolIsPinned } from '../lib/pool-limits.js';
import { checkRefusalWhy } from './check-refusal.js';
import { poolCanRunModel } from '../lib/model-pin.js';
import { coolActive } from '../lib/throttle-cool.js';
import { errorHoldActive, errorHoldReason } from '../lib/error-hold.js';

function toMs(value) {
  if (value == null || value === '') return null;
  const ms = typeof value === 'string' ? Date.parse(value) : Number(value);
  return Number.isFinite(ms) ? ms : null;
}

/** A pool's window at its limit as a held reason `[text, backMs, limit]`, or null. */
export function spentWindowPart(pool, at) {
  const spent = windowSpent(pool, at);
  if (!spent) return null;
  // A 5-hour reading short of 100% is the wall (FIVE_HOUR_WALL_PCT): say the reading.
  const text = spent.window === '5-hour' && spent.usedPct != null && spent.usedPct < BURST_BLOCK_PCT
    ? `5h at ${spent.usedPct}%: not dispatched`
    : `at its ${spent.window} limit`;
  return [text, toMs(spent.resetsAt), true];
}

/**
 * A pool on the hold list, or at its opt-in reserve (pool-limits.js), as a
 * held reason, or null. Neither is a usage limit; a hold is back at its end,
 * a reserve when the reserved window resets. `pins` (pool-limits.js holdPins)
 * are the caller's pins, which an allow-pinned hold lets through.
 */
export function operatorLimitPart(pool, at, pins = null) {
  return operatorLimitParts(pool, at, pins)[0] ?? null;
}

/** The hold and every reserved window at its ceiling, each as a held reason. */
export function operatorLimitParts(pool, at, pins = null) {
  return operatorLimits(pool, at, { pinned: poolIsPinned(pool, pins) }).map((limit) => limitPart(pool, limit));
}

function limitPart(pool, limit) {
  if (limit.kind === 'hold') return [`held (${limit.reason}${limit.allowPinned ? `; ${PINNED_ALLOWED}` : ''})`, toMs(limit.until), false];
  const back = limit.window === '5h' ? toMs(pool.fiveHourResetsAt) : toMs(pool.paceResetsAt);
  return [`at its ${limit.pct}% reserve (${limit.window} ${limit.levelPct}% >= ${limit.ceiling}%)`, back, false];
}

/**
 * A pool whose latest meter read, or a sign-in failure at dispatch still
 * holding it (auth-hold.js), says its sign-in is dead, as a held reason, or
 * null. A dispatch hold alone is back at its end; a failed meter read has no
 * known end (back when a read succeeds).
 */
export function signInPart(pool, at = Date.now()) {
  if (!meterSignInDead(pool, at)) return null;
  const back = pool?.meterSignInFailed === true || !authHoldActive(pool, at) ? null : toMs(pool.authHold.until);
  // heldEntry adds "until <back>", so the hold's own "retry after" goes.
  const text = meterSignInText(pool, at);
  return [back == null ? text : text.replace(`, retry after ${pool.authHold.until}`, ''), back, false];
}

/**
 * A pool cooling after a rate limit (throttle-cool.js) as a held reason,
 * back at the cool-off's end, or null. heldEntry adds "until <back>".
 */
export function coolPart(pool, at = Date.now()) {
  if (!coolActive(pool, at)) return null;
  const since = toMs(pool.throttleCool.at);
  const seconds = since == null ? null : Math.max(0, Math.floor((at - since) / 1000));
  const age = seconds == null ? '' : ` ${seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m`} ago`;
  return [`rate-limited${age}, cooling`, toMs(pool.throttleCool.until), false];
}

/**
 * A pool held after provider errors in a row (error-hold.js) as a held
 * reason, back when its trial job may go, or null. No pin lets it through.
 */
export function errorHoldPart(pool, at = Date.now()) {
  if (!errorHoldActive(pool, at)) return null;
  const reason = errorHoldReason(pool.errorHold, at);
  if (pool.errorHold.trial) return [`${reason}, one trial job running`, null, false];
  return [`${reason}, held`, toMs(pool.errorHold.until), false];
}

/** A pool the forecast says would run out mid-step (`{ until, forecast }`) as a held reason. */
export function drainingPart(view) {
  return [`nearly spent (forecast ${Number(view.forecast).toFixed(1)}%)`, view.until, true];
}

/**
 * One held pool from its reasons (`[text, backMs|null, limit]`): the reason
 * that keeps it out longest when any is timed, else the first. Returns
 * `{ pool, text, limit, back }`, or null when there is no reason.
 */
export function heldEntry(name, parts) {
  if (!parts.length) return null;
  const timed = parts.filter(([, ms]) => ms != null);
  const [reason, back, limit] = timed.length
    ? timed.reduce((latest, part) => (part[1] > latest[1] ? part : latest))
    : parts[0];
  return { pool: name, text: back != null ? `${name} ${reason} until ${new Date(back).toISOString()}` : `${name} ${reason}`, limit, back };
}

/**
 * The capable pools closed with cap 0 (caps.js), named first as
 * `<pool> closed (pool cap 0)`, each once, then the other held pools. A
 * closed pool is no usage limit, so a step stopped by one is `unavailable`.
 */
export function closedFirst(capable, capsPools, held) {
  const closed = capable.filter((pool) => capsPools?.[pool.name] === 0).map((pool) => pool.name);
  const names = new Set(closed);
  return [
    ...[...names].map((name) => ({ pool: name, text: `${name} closed (pool cap 0)`, limit: false, back: null })),
    ...held.filter((entry) => !names.has(entry.pool)),
  ];
}

/** With no attempt: a usage limit on every capable pool reads as quota. */
export function noPoolFailureKind(capableCount, held) {
  return held.length && held.length === capableCount && held.every((entry) => entry.limit) ? 'quota' : 'unavailable';
}

/**
 * The reason no pool can take the step. `capableCount` counts the pools that
 * could run it were none at a limit; `held` the ones that cannot now;
 * `offTier` the reasons a pool that would have the tier lacks it now: free
 * models off for it (`strategy set-free never`), or a plan seen not to
 * include the tier's model (tierOffReasons in v2-dispatch.js). `offLane` the
 * pools that have the tier but do not serve the step's lane, one offLaneText
 * line each (pool-lanes.js).
 */
export function noPoolWhy({ capableCount, held, failureKind, strictPool = null, lane, effort, offTier = [], offLane = [] }) {
  if (!capableCount) {
    // A pool that has the tier refused for want of a check: say so first,
    // not that the tier has no model (biweekly eval 2026-11-28).
    const checkWhy = checkRefusalWhy(offTier);
    if (checkWhy) return `no eligible pool: ${checkWhy}`;
    const off = offTier.length ? `; ${offTier.join('; ')}` : '';
    // Pools that have the tier but do not serve the step's lane: the lane is
    // the reason, not the tier (review tndt3i on #159).
    if (!strictPool && offLane.length) return `no eligible pool: no pool with a model on the ${effort} tier serves ${lane} work: ${offLane.join('; ')}${off}`;
    return strictPool
      ? `no eligible pool: the pinned pool ${strictPool} cannot run ${lane}/${effort} work (it is disabled or has no model on the ${effort} tier)${off}`
      : `no eligible pool: no enabled pool has a model on the ${effort} tier for ${lane} work${off}`;
  }
  const signIn = held.filter((entry) => entry.text.includes(` ${AUTH_HOLD_WORDS}`)).map((entry) => signedInAgain(entry.pool));
  return held.length
    ? `${failureKind === 'quota' ? 'no pool with quota to spare' : 'no pool free'}: ${held.map((entry) => entry.text).join('; ')}${signIn.length ? ` · once signed in again: ${signIn.join(' ; ')}` : ''}`
    : 'no eligible pool';
}

/**
 * The why when a step asks for a model no enabled pool can run (model-pin.js
 * poolCanRunModel, each pool's reason), or null when some pool can run it.
 * The same text in a real run and in `run --dry-run`.
 */
export function modelPinWhy(pools, model) {
  if (typeof model !== 'string' || !model) return null;
  const enabled = (pools ?? []).filter((pool) => pool.enabled !== false);
  if (enabled.some((pool) => poolCanRunModel(pool, model).ok)) return null;
  const reasons = enabled.map((pool) => poolCanRunModel(pool, model).reason);
  return `no pool can run ${model}: ${reasons.join('; ') || 'no pool is enabled'}`;
}
