// How long a worker may stay silent before its attempt is stopped as
// `stalled`: the configured clock, or for a free pool the spend-derived
// threshold from its recorded rung median (v2-dispatch.js applies it). And how
// long a writing step may change no file before it is stopped the same way.
import { rungRecord } from '../lib/strategy.js';
import { resolveLeanDecisionLog } from '../lib/state.js';
import { isDurationSample, MIN_DURATION_SAMPLES, MIN_EXPECTED_MINUTES } from '../lib/spend.js';
import { deliverableTypeOf, roleOf } from './step-vocabulary.js';
import { actionWrites } from '../lib/stale.js';

// A worker that writes nothing at all for this long is stalled: its process is
// stopped and the attempt fails as `stalled`. Metered failures use the bounded
// mechanical retry allowance; a free stall can advance through each untried
// eligible pool once without spending that allowance. It bounds silence, not
// run time: the clock restarts on every byte, so an agent that keeps working is
// never cut off. Without it one hung worker kept its whole run open forever.
export const DEFAULT_WORKER_SILENCE_SEC = 60 * 60;
// A free pool is stopped after one recorded rung median of silence. The floor
// remains the spend model's minimum assignment length; callers may pass an
// explicit silenceTimeoutSec (including a short fixture value) to override the
// derived threshold for a probe or operator-directed run.
export const FREE_STALL_P50_FACTOR = 1;

export function workerSilenceTimeoutSec(env = process.env) {
  const raw = Number(env?.BULLSWARM_WORKER_SILENCE_SEC);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_WORKER_SILENCE_SEC;
}

// A step that writes and changes no file for this long is stopped the same
// way, as `stalled`. The silence clock above restarts on any output, so a
// worker that keeps calling read-only tools never reaches it (2026-10: a build
// worker read files for over an hour and changed nothing). This clock
// restarts only on a file change: an edit in the worker's event stream or a
// changed file in its workspace (src/lib/stale.js createFileChangeClock).
const DEFAULT_WORKER_NO_PROGRESS_SEC = 60 * 60;
// Only the lanes that write. An analyze step changes no file by design, an
// `act` step is never stopped and retried once it started, and an outward
// step's work lands outside the workspace.
const NO_PROGRESS_LANES = Object.freeze(['build', 'chore']);

/** The no-progress limit in seconds; 0 turns it off. */
export function workerNoProgressTimeoutSec(env = process.env) {
  const value = env?.BULLSWARM_WORKER_NO_PROGRESS_SEC;
  if (value === undefined || value === null || String(value).trim() === '') return DEFAULT_WORKER_NO_PROGRESS_SEC;
  const raw = Number(value);
  return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_WORKER_NO_PROGRESS_SEC;
}

/**
 * Whether the no-progress limit applies to a step: a build or chore step that
 * is not `act` or outward, and that the watcher treats as a writer
 * (actionWrites). Such a step that keeps running commands looks stale on no
 * file change alone after 40 minutes (stale.js NO_FILE_CHANGE_ALONE), or at
 * its fifth command since its last change when that comes later, so with the
 * default limit its warning comes before the stop; one that ran fewer than 5
 * commands, or a limit below 40 minutes, can be stopped unwarned.
 */
export function noProgressLimitApplies(action) {
  if (!action) return false;
  if (!NO_PROGRESS_LANES.includes(action.lane ?? 'chore')) return false;
  return roleOf(action) !== 'act' && deliverableTypeOf(action.deliverable) !== 'outward' && actionWrites(action);
}

// An analyze step changes no file, so the clock above cannot judge it. This
// one restarts only on new ground (src/lib/new-ground.js): a tool call on a
// target this attempt has not used, a new reply longer than 200 characters, or
// a file change. An analyze worker that keeps re-reading the same files is
// stopped as `stalled` after this long (2026-10-12 benchmark: one kept reading
// for over an hour). It marks the attempt `stalledBy: 'no-new-ground'` and
// records `noNewGroundSec`.
const DEFAULT_WORKER_NO_NEW_GROUND_SEC = 60 * 60;

/** The no-new-ground limit in seconds; 0 turns it off. */
export function workerNoNewGroundTimeoutSec(env = process.env) {
  const value = env?.BULLSWARM_WORKER_NO_NEW_GROUND_SEC;
  if (value === undefined || value === null || String(value).trim() === '') return DEFAULT_WORKER_NO_NEW_GROUND_SEC;
  const raw = Number(value);
  return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_WORKER_NO_NEW_GROUND_SEC;
}

/** Whether the no-new-ground limit applies: an analyze step that is not `act` or outward. */
export function noNewGroundLimitApplies(action) {
  if (!action || action.lane !== 'analyze') return false;
  return roleOf(action) !== 'act' && deliverableTypeOf(action.deliverable) !== 'outward';
}

function recordedRung(decisionLog, poolName, effort) {
  // Only rows that say how long the work takes (isDurationSample: not stopped,
  // not stalled), so `dispatches` below counts real samples and a cancel or a
  // timeout can neither tighten the threshold nor make one run look trusted.
  const usable = resolveLeanDecisionLog(decisionLog).filter(isDurationSample);
  return rungRecord(usable, poolName, effort);
}

export function attemptSilenceTimeoutSec(pool, effort, decisionLog, configuredSilenceSec, explicitOverride = false) {
  if (pool?.free !== true) return configuredSilenceSec;
  const configured = Number(configuredSilenceSec);
  // An explicit value is an operator/test override. The default 3600-second
  // watcher clock is replaced by the spend-derived free-pool threshold below.
  if (explicitOverride && Number.isFinite(configured) && configured > 0) {
    return configured;
  }
  const rung = recordedRung(decisionLog, pool.name, effort);
  const trusted = rung && rung.dispatches >= MIN_DURATION_SAMPLES && rung.medianMinutes != null;
  const medianSec = trusted
    ? Math.round(Number(rung.medianMinutes) * 60 * FREE_STALL_P50_FACTOR)
    : 0;
  return Math.max(MIN_EXPECTED_MINUTES * 60, medianSec);
}
