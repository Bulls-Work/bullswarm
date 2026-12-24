// Dispatch one workflow step: pick a pool, run its attempts, gate them, and
// apply the failure rule. The pools, snapshot, deliverable verdict, attempt
// files, handoff, step restart and no-pool reasons live in dispatch-*.js.
import { hideKeys } from '../lib/terminal-text.js';
import { clone } from '../lib/clone.js';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { dirname } from 'node:path';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { handoffBlock } from './retry-handoff.js';
import { escalationFor, escalationNote } from './escalation.js';
import { outsideBlockers } from './time-box.js';
import {
  PACING_FORECAST_BLOCK_PCT, expiringSoonView, pickPool,
} from '../lib/route.js';
import {
  assertDepthAllowed, childDepthEnv, loadState, resolveLeanDecisionLog, updateState, upstreamGroupOf,
} from '../lib/state.js';
import { isReasoningLevel, resolveReasoningLevel } from '../lib/reasoning.js';
import { watchOnce } from '../lib/watch.js';
import { connectorForStep } from '../lib/worker-argv.js';
import { readOnlyStartedFact } from './read-only.js';
import { MAX_THROTTLE_RETRIES, throttleBackoffMs } from '../lib/quota.js';
import {
  expectedMinutesFromSpendModel, registerAssignment, releaseAssignment, updateAssignment,
  withLedger,
} from '../lib/assignments.js';
import { readGoalCaller } from './goal.js';
import { WORKER_ENV, workerId } from '../lib/caller.js';
import { acquireCallerSlot, DEFAULT_POLL_MS as CAPS_POLL_MS, poolsAtCap, readCaps } from '../lib/caps.js';
import { attachForecast, forecastRecord, inflightPenaltyFrom, poolMetersDir } from '../lib/forecast.js';
import { poolsWithSlotFreed } from '../lib/spend.js';
import { probeFreeModel, shouldProbeFreeModel } from '../lib/probe.js';
import { DEFAULT_EFFORT_BY_LANE } from './action-validator.js';
import { REFUSAL_TEXT, declaredDeliverable, declaredEvidence, deliverableTypeOf, failureClassOf, roleOf } from './step-vocabulary.js';
import { poolPassesRoute, routeOffLaneTexts, routeUnavailableWhy } from './step-route.js';
import { holdPins, poolIsPinned } from '../lib/pool-limits.js';
import { closedFirst, coolPart, drainingPart, errorHoldPart, heldEntry, modelPinWhy, noPoolFailureKind, noPoolWhy, operatorLimitPart, signInPart, spentWindowPart } from './no-pool-why.js';
import { isV3Step } from './program-v3.js';
import {
  evidenceEnv, evidenceFailureWhy, evidenceSchemaBaseline, evidenceScope, removeCreatedOutOfScope,
  restoreChangedOutOfScope, runStepEvidence,
} from './evidence-runner.js';
import { checksCannotRun } from './check-can-run.js';
import {
  attemptSilenceTimeoutSec, noNewGroundLimitApplies, noProgressLimitApplies, workerNoNewGroundTimeoutSec,
  workerNoProgressTimeoutSec, workerSilenceTimeoutSec,
} from './dispatch-silence.js';
import { claudeCache5mFor, CLAUDE_CACHE_5M_VARIABLE } from './claude-cache-5m.js';
import { createFileChangeClock } from '../lib/stale.js';
import { authHoldActive, preparePools, retryPoolTiers, retryTierNote, selectedModel } from './dispatch-pools.js';
import { activeCools, clearCoolLevel, recordThrottle } from '../lib/throttle-cool.js';
import { authHoldText, clearAuthHolds, recordAuthFailure } from '../lib/auth-hold.js';
import { ANSWERED_KINDS, activeErrorHolds, claimTrial, errorHoldOf, recordAttemptEnd } from '../lib/error-hold.js';
import { createNewGroundTracker } from '../lib/new-ground.js';
import { attemptPaths, evidenceLogFile, fileBytes, runIdFromPaths, withAttemptArtifacts } from './dispatch-attempt-files.js';
import {
  captureDiffSnapshot, hashTerritory, headCommit, statDeliverablePaths, territoryFiles, trackedFiles, uniquePaths,
} from './dispatch-snapshot.js';
import { deliverableVerdict, gateBaselinePaths, NO_FILE_CHANGED_WHY } from './dispatch-deliverable.js';
import { outsideWrites } from './outside-writes.js';
import { durableHandoff, lastResponseEvents, streamShowsWork } from './dispatch-handoff.js';
import { noPoolCandidates, tierOffReasons } from './dispatch-no-pool.js';
import { offLaneText, servesLane } from '../lib/pool-lanes.js';

export { workerSilenceTimeoutSec } from './dispatch-silence.js';
export { attemptArtifactsOnDisk } from './dispatch-attempt-files.js';
export { snapshotPossible } from './dispatch-snapshot.js';
export { durableAttemptHandoff } from './dispatch-handoff.js';
export {
  appliedStepRestart, clearStepRestart, markStepRestartApplied, readStepRestarts, requestStepRestart,
  requeueRestartedStep,
} from './dispatch-restart.js';
export { handoffBlock, deliverableVerdict, statDeliverablePaths };

/**
 * Why a step stops when every pool it could still use is closed (pool cap 0).
 * When the caller pinned every one of them (`pins` from holdPins: the run's
 * pin, a route's `pools.use` or `providers.use`) the why says so, since the
 * pin is theirs to drop (bug fix 1219: 252 steps pinned to a closed pool in a
 * week, and the callers kept pinning it). Both keep `closed (pool cap 0)`.
 */
export function closedPoolsWhy(closedPools, pins) {
  const names = closedPools.map((pool) => pool.name).join(', ');
  if (closedPools.length && closedPools.every((pool) => poolIsPinned(pool, pins))) {
    return `no pool can take this step: it is pinned to ${names}, closed (pool cap 0); drop the pin or ask the pool's owner to reopen it (bullswarm caps show)`;
  }
  return `no pool can take this step: ${names} closed (pool cap 0) (bullswarm caps show)`;
}

export const GATE_RETRY_PIN_SOURCE = 'the same pool (gate retry)';
// Gate failures whose one retry a report's `outside:` blocker cancels. A
// schema correction and every process failure keep their retry.
const OUTSIDE_SKIPS_RETRY = new Set(['failed-evidence', 'not-produced', 'semantic']);
const OUTSIDE_WHY_CHARS = 160;
// Why a not-produced step went to the caller with no automatic retry.
const NOT_PRODUCED_SKIP_SUFFIX = ' · retry skipped: a step that changed no file rarely does on a rerun';
// The lanes whose deliverable is a changed file: their not-produced has no automatic retry.
const FILE_WRITING_LANES = new Set(['build', 'chore']);
// The one line a length-cutoff continue adds after the handoff: the worker
// already did the reading and planning in the same session, so the remaining
// work is to write, not to explain.
const CONTINUE_INSTRUCTION = 'Continue the same conversation: write each remaining file with a tool call before you finish.';

// The `outside:` blockers in an attempt's out file; an unreadable or missing
// file (a killed worker) names none.
function readOutsideBlockers(outFile) {
  if (!outFile) return [];
  try { return outsideBlockers(readFileSync(outFile, 'utf8')); } catch { return []; }
}

function cutChars(text, limit) {
  const value = String(text ?? '');
  return value.length <= limit ? value : `${value.slice(0, limit - 1).trimEnd()}…`;
}
// The longest wait a provider may name for a transient rate limit that is
// still sat out on the same pool. A longer one goes to the caller, told when
// the provider said to try again.
export const MARKED_THROTTLE_MAX_WAIT_MS = 2 * 60_000;
// Steps released by one pool cool-off (throttle-cool.js) come back spread
// over up to this much past its end, not in the same second.
export const COOL_STEP_JITTER_MS = 15_000;

// A refusal at start (a sign-in failure, a model the plan does not include,
// or a reasoning level the CLI refused, before any work) is picked again at
// once and never spends the
// step's one retry, at most this many times per step (counted from its
// stored attempts, so a resume does not reset it).
export const MAX_REFUSAL_REPICKS = 3;
const REFUSAL_KINDS = new Set(['auth', 'model-not-in-plan', 'reasoning-refused']);
const REFUSAL_LANES = new Set(['analyze', 'build', 'chore']);

function classifyFailure(verdict, pool = null) {
  if (verdict?.ok) return null;
  if (verdict?.cancelled || verdict?.meta?.cancelled) return 'cancelled';
  if (verdict?.failureKind === 'not-produced') return 'not-produced';
  if (verdict?.failureKind === 'failed-evidence') return 'failed-evidence';
  // A usage limit is a healthy credential with an empty window, and only it
  // carries a real reset.
  if (verdict?.failureKind === 'quota') return 'quota';
  if (verdict?.failureKind === 'throttle') return 'throttle';
  if (verdict?.failureKind === 'auth') return 'auth';
  // The pool's plan does not include the model (a connector's
  // modelPlanSignatures): a fact about that pool and model, not a dead pool.
  if (verdict?.failureKind === 'model-not-in-plan') return 'model-not-in-plan';
  // The CLI refused the reasoning level it was sent, before any work
  // (watch.js): corrected at once on the next pick of the step.
  if (verdict?.failureKind === 'reasoning-refused') return 'reasoning-refused';
  if (verdict?.failureKind === 'stalled' || verdict?.meta?.stalled) return 'stalled';
  // A worker killed by its own --timeout was interrupted on every pool, the
  // help's promise: some CLIs report the kill as a signal, others exit with a
  // code (143, 1), which read process before (the week to 14 Nov).
  if (verdict?.meta?.timedOut && !verdict.meta.spawnError) return 'interrupted';
  if (verdict?.failureKind === 'provider' || verdict?.meta?.providerFailureType) return 'provider';
  if (verdict?.failureKind === 'schema') return 'schema';
  if (verdict?.failureKind === 'bad-citation') return 'bad-citation';
  // A free endpoint that returned literally no answer is indistinguishable
  // from a dead provider for routing purposes. Keep semantic announcements and
  // other verifier judgments intact; only the explicit empty-output verdict is
  // eligible for the provider retry path. Check this before a non-zero
  // exit-code classification because some connectors terminate after emitting
  // an empty response and still need the provider fallback.
  if (pool?.free === true && verdict?.why === 'empty output') return 'provider';
  // A worker a signal stopped (the kernel's SIGTERM, a timeout) was
  // interrupted, even when the step's output validator already called the
  // missing answer a process failure (watch.js), as it does for every v3 step.
  if (verdict?.meta?.signal) return 'interrupted';
  if (verdict?.failureKind === 'process' || (verdict?.meta?.exitCode != null && verdict.meta.exitCode !== 0)) return 'process';
  if (verdict?.meta?.spawnError) return 'provider';
  return 'semantic';
}

// A worker whose CLI never started did nothing, so its failure is a process
// failure (another pool, D4) and the one retry an act step may get (D32).
// classifyFailure keeps reading it as saved runs do.
export function workerNeverStarted(verdict) {
  return verdict?.meta?.workerNotStarted === true || Boolean(verdict?.meta?.spawnError);
}

// A spent usage window arrives as `quota` from the worker's verdict itself:
// every dispatch asks watchOnce for the limits-to-caller reading
// (`usageLimitsToCaller`).
function failureKindOf(verdict, pool = null) {
  const kind = classifyFailure(verdict, pool);
  if (kind && kind !== 'cancelled' && workerNeverStarted(verdict) && failureClassOf(kind) !== 'process') return 'process';
  return kind;
}

// When a rate limit names a wait too long to sit out, the time the provider
// said to try again (never slept), else null.
function longThrottleReturn(kind, verdict, finishedMs) {
  const wait = kind === 'throttle' && Number(verdict?.throttleWaitMs) > 0 ? Number(verdict.throttleWaitMs) : null;
  return wait != null && wait > MARKED_THROTTLE_MAX_WAIT_MS ? finishedMs + wait : null;
}

function toMs(value) {
  if (value == null || value === '') return null;
  const ms = typeof value === 'string' ? Date.parse(value) : Number(value);
  return Number.isFinite(ms) ? ms : null;
}

function writeFileIfChanged(path, body) {
  try {
    if (readFileSync(path, 'utf8') === body) return;
  } catch { /* first write */ }
  try { writeFileSync(path, body); } catch { /* best effort */ }
}

// A worker's environment: one level deeper (BULLSWARM_DEPTH) and naming the
// run and step it works for (BULLSWARM_WORKER, src/lib/caller.js), which a
// nested run it starts records so that this worker alone may steer that run.
// An id inherited from an outer worker never passes through.
export function workerEnv(parentEnv, runId, stepId) {
  const env = childDepthEnv(parentEnv);
  delete env[WORKER_ENV];
  const id = workerId(`${runId}/${stepId}`);
  if (id) env[WORKER_ENV] = id;
  return env;
}

/**
 * Append this attempt's decision to shared core state. Concurrent actions in
 * one workflow all write this file, so the whole read-modify-write happens
 * inside updateCoreState's cross-process lock on a fresh load — a plain
 * load/push/save dropped sibling entries (S5, D5). The decision log is all a
 * dispatch writes there: no pool is paused or benched (state.js S1).
 */
function appendDecision(bullswarmDir, record, { updateCoreState } = {}) {
  updateCoreState(bullswarmDir, (state) => {
    state.decisionLog ??= [];
    state.decisionLog.push(record);
  });
}

function sessionFor(connector, pool, model, current, now, uuid) {
  if (!connector.conversation) return null;
  if (current?.pool === pool.name && current?.model === (model ?? current.model)) {
    return {
      durable: clone(current),
      invocation: { sessionId: current.sessionId, resume: true },
    };
  }
  const at = new Date(now).toISOString();
  const durable = {
    pool: pool.name,
    model: model ?? connector.model ?? 'provider-default',
    sessionId: uuid(),
    generation: Number(current?.generation ?? 0) + 1,
    startedAt: at,
    lastUsedAt: at,
  };
  return { durable, invocation: { sessionId: durable.sessionId, resume: false } };
}

/**
 * Dispatch one autonomous V2 action.
 *
 * The dispatcher owns only mechanical concerns. Semantic rejection is
 * returned after one observation; it never creates a repair/retry loop.
 */
/**
 * Dispatch one step under the concurrency caps (src/lib/caps.js): the step
 * first waits for its caller's slot (C3), holds it through every attempt and
 * retry, and gives it up when the dispatch ends. With no caps file this is a
 * no-op and the step dispatches exactly as before. `onQueued(event)` reports a
 * wait (`{kind: 'caller', group, max, ahead, running}` or `{kind: 'pool',
 * pools}`) and `{kind: 'admitted', waitedMs}` when a caller wait ends.
 */
export async function dispatchV2Action(options = {}) {
  const {
    bullswarmDir, runDir = null, runId = null, shouldCancel = null, onQueued = null, dependencies = {}, noWait = false,
  } = options;
  if (typeof bullswarmDir !== 'string' || !bullswarmDir || !options.action) return dispatchFreeingTrial(options);
  const acquire = dependencies.acquireCallerSlot ?? acquireCallerSlot;
  let caller = null;
  try { caller = runDir ? readGoalCaller(runDir) : null; } catch { caller = null; }
  const slot = await acquire({
    bullswarmDir, caller, runId, actionId: options.action.id, shouldCancel,
    ...(noWait ? { noWait: true } : {}),
    ...(dependencies.sleep ? { sleep: dependencies.sleep } : {}),
    ...(dependencies.capsPollMs != null ? { pollMs: dependencies.capsPollMs } : {}),
    onQueued: (event) => onQueued?.({ kind: 'caller', ...event }),
    onAdmitted: (event) => onQueued?.({ kind: 'admitted', ...event }),
  });
  if (slot?.refused) {
    // F4: the slot was taken before the real acquisition; the run ends capped
    // with the same refusal line the launch check prints. The verdict carries
    // the line so the kernel records it as the step's why.
    const why = String(slot.refusal ?? '').replace(/^✗ /, '');
    return { ok: false, status: 'failed', failureKind: 'capped', why, verdict: { ok: false, failureKind: 'capped', why }, attempts: [] };
  }
  if (slot?.cancelled) return { ok: false, status: 'cancelled', failureKind: 'cancelled', attempts: [], verdict: null };
  try {
    return await dispatchFreeingTrial(options);
  } finally {
    slot?.release?.();
  }
}

// An error-hold trial this dispatch claimed (error-hold.js) and did not end,
// because something threw after the claim, is freed: a claim left behind keeps
// the pool shut for as long as this process lives.
async function dispatchFreeingTrial(options) {
  const openTrial = { free: null };
  try {
    return await dispatchUncapped(options, openTrial);
  } finally {
    openTrial.free?.();
  }
}

async function dispatchUncapped({
  action,
  taskText,
  targetDir,
  paths,
  pools,
  refreshPools = null,
  bullswarmDir,
  runId = null,
  parentEnv = process.env,
  preferredPool = null,
  preferredModel = null,
  strictPool = null,
  reasoningOverride = null,
  runReasoning = null,
  outputValidator = null,
  correctionTask = null,
  // Program v3 (answers.js): `({ files, ordinal }) => text | null`, the answer
  // paragraph naming this attempt's answer file. Composed per attempt, like
  // the time box, and never kept in `nextTask`.
  answerBrief = null,
  handoffBlock: formatHandoff = handoffBlock,
  currentSession = null,
  maxMechanicalRetries = 1,
  silenceTimeoutSec = null,
  // Seconds a build or chore step may change no file before its worker is
  // stopped as `stalled`; null reads BULLSWARM_WORKER_NO_PROGRESS_SEC, 0 is off.
  noProgressTimeoutSec = null,
  noNewGroundTimeoutSec = null,
  shouldCancel = null,
  onAttempt = null,
  onSpawn = null,
  onWorkerExit = null,
  onActivity = null,
  onAgentEvent = null,
  onAgentProgress = null,
  evidence = null,
  ledgerAttempts = [],
  // Attempts of this step from earlier loop rounds, reruns or revisions
  // (runtime.supersededAttempts): they do not use up its one continue.
  supersededAttempts = 0,
  dependencies = {},
  resumeAttempt = null,
  resumeHandoff = null,
  runDir = null,
  // `({ pool, startedAt }) => ({ text, record }) | null`: the soft time box
  // for one attempt (src/workflow/time-box.js). Resolved per attempt, because
  // a retry can land on another pool and always starts its own clock.
  timeBox = null,
  // The D16 marker. Saved runs pass false and keep the old unjudged lane rule.
  legacyGate = true,
  earlierWork = { produced: false, unknown: false },
  extraSnapshotPaths = [],
  // Program v3 (gates-loops.js): this step's evidence is its loop's `until`
  // condition, so a failed check is recorded "checked, not passed" and the
  // attempt succeeds; a check that could not run still fails it.
  evidenceAsCondition = false,
  // `(event) => void` for each evidence item's started / running / finished.
  onEvidence = null,
  // The step runs in an isolated copy of its own (E5): the private-copy scope.
  privateWorkspace = false,
  // Counted retries (`retryOf.how` other-pool or same-pool) the step's current
  // definition already started, so a kernel resume never refunds the budget.
  retriesAlready = 0,
  // Refusal re-picks (`retryOf.how` refused) the step already made, so a
  // resume never resets the bound.
  refusalsAlready = 0,
  // The levels earlier refusals of this step listed, per pool+model
  // (step-vocabulary.js refusedReasoningLevels), so a resume keeps the clamp.
  refusedLevelsAlready = [],
  // step-route.js resolveRouteFilter: a hard filter on every pool list (D18).
  routeFilter = null,
  // Who pinned `strictPool` (D30): null reads `--worker-pool`.
  pinSource = null,
  // `[{pool, failureKind}]`, the pools the step's earlier attempts
  // failed on because of the pool (step-vocabulary.js poolCausedPools). The
  // first pick of this dispatch takes another pool when one can take the
  // step now.
  leavePools = null,
  // `(event) => void`: a pool-cap wait (see dispatchV2Action above).
  onQueued = null,
} = {}, openTrial = {}) {
  if (!action || typeof action.id !== 'string') throw new TypeError('action is required');
  if (typeof taskText !== 'string' || !taskText) throw new TypeError('taskText is required');
  if (!Array.isArray(pools)) throw new TypeError('pools must be an array');
  if (typeof bullswarmDir !== 'string' || !bullswarmDir) throw new TypeError('bullswarmDir is required');
  const watch = dependencies.watchOnce ?? watchOnce;
  const runEvidence = dependencies.runStepEvidence ?? runStepEvidence;
  const choosePool = dependencies.pickPool ?? pickPool;
  const execFile = dependencies.execFile ?? execFileSync;
  const loadCoreState = dependencies.loadState ?? loadState;
  // Injectable for tests; the default is the locked read-modify-write. A test
  // that only stubs loadState/saveState still gets a locked update built from
  // its own stubs, so its recorded writes stay observable.
  const updateCoreState = dependencies.updateState
    ?? (dependencies.loadState || dependencies.saveState
      ? (dir, mutator) => {
        const state = loadCoreState(dir);
        if (mutator(state) !== false) (dependencies.saveState ?? (() => {}))(dir, state);
        return state;
      }
      : updateState);
  const now = dependencies.now ?? Date.now;
  const uuid = dependencies.uuid ?? randomUUID;
  const backoff = dependencies.sleep ?? ((ms) => new Promise((resolve) => {
    const started = Date.now();
    const tick = setInterval(() => {
      if (Date.now() - started >= ms || shouldCancel?.()) {
        clearInterval(tick);
        resolve();
      }
    }, Math.min(250, Math.max(1, ms)));
  }));
  const callerSilenceOverride = silenceTimeoutSec !== null && silenceTimeoutSec !== undefined;
  const envSilenceOverride = Number.isFinite(Number(parentEnv?.BULLSWARM_WORKER_SILENCE_SEC))
    && Number(parentEnv.BULLSWARM_WORKER_SILENCE_SEC) > 0;
  const silenceOverride = callerSilenceOverride || envSilenceOverride;
  const configuredSilenceTimeoutSec = callerSilenceOverride
    ? silenceTimeoutSec
    : workerSilenceTimeoutSec(parentEnv);
  const noProgressSec = noProgressLimitApplies(action)
    ? (noProgressTimeoutSec !== null && noProgressTimeoutSec !== undefined
      ? Number(noProgressTimeoutSec)
      : workerNoProgressTimeoutSec(parentEnv))
    : 0;
  const noNewGroundSec = noNewGroundLimitApplies(action)
    ? (noNewGroundTimeoutSec !== null && noNewGroundTimeoutSec !== undefined
      ? Number(noNewGroundTimeoutSec)
      : workerNoNewGroundTimeoutSec(parentEnv))
    : 0;
  const effort = action.effort ?? DEFAULT_EFFORT_BY_LANE[action.lane] ?? 'medium';
  const failedProbes = new Set();
  // Credential groups a sign-in failure in THIS dispatch showed dead: no
  // later pick of this dispatch takes a pool in one, however many pool names
  // front it (the 2026-09-11 bug: a retry walked three names for one dead
  // credential). This set lives only for this dispatch; later dispatches
  // learn of the failure from the stored sign-in hold (holdSignIn,
  // auth-hold.js), which keeps the pool and its credential group out.
  const deadGroups = new Set();
  const inLiveGroup = (pool) => !deadGroups.size || !deadGroups.has(upstreamGroupOf(pool));
  // A pool the router calls "expiring but draining" (its pacing window closes
  // soon and this step would take it past the wall) is never given the step,
  // even when nothing else can take it; the router alone would pick it as a
  // last resort. The step goes to another pool, or to the caller when none
  // can take it, and the picture is read again at every pick. A pool the
  // caller named (the run's pin, or a route that allows only it) is exempt.
  // Map: pool name -> {until, forecast, elapsed}.
  const namedPool = strictPool ?? (routeFilter?.usePools?.length === 1 ? routeFilter.usePools[0] : null);
  // The pins an allow-pinned hold lets through (pool-limits.js holdPins).
  const holdPinsHere = holdPins({ strictPool, routeFilter });
  const drainingAt = (poolList, at) => {
    const found = new Map();
    if (!poolList.length) return found;
    const viewed = attachForecast(poolList.map((pool) => ({ ...pool })), bullswarmDir, { now: at, decisionLog: coreDecisionLog() });
    for (const pool of viewed) {
      if (pool.name === namedPool) continue;
      const view = expiringSoonView(pool, { now: at, candidateMinutes: expected.expectedMinutes, inflightPenaltyPct });
      if (view.state !== 'draining') continue;
      const elapsed = Number(pool.elapsedPct);
      found.set(pool.name, { until: toMs(pool.paceResetsAt), forecast: view.forecast, elapsed: Number.isFinite(elapsed) ? elapsed : null });
    }
    return found;
  };
  // The draining pools the last prepare() kept out, for the pick's reason.
  let keptOffDraining = new Map();
  // The live pool cool-offs (throttle-cool.js) laid on a pool list: the
  // list may be cached from before another step's throttle, so the state
  // file is read once per pick. A home that cannot be read adds none.
  // Error holds (error-hold.js) are read live the same way, and a hold
  // that ended since the list was built leaves the pool view.
  const withLiveCools = (poolList, at) => {
    if (!bullswarmDir) return poolList;
    let cools;
    let errorHolds;
    try {
      const records = loadCoreState(bullswarmDir)?.pools;
      const names = poolList.map((pool) => pool.name);
      cools = activeCools(records, names, at);
      errorHolds = activeErrorHolds(records, names, at);
    } catch { return poolList; }
    return poolList.map((pool) => {
      let view = cools[pool.name] && pool.throttleCool?.until !== cools[pool.name].until
        ? { ...pool, throttleCool: cools[pool.name] } : pool;
      const errorHold = errorHolds[pool.name] ?? null;
      if (errorHold || view.errorHold) {
        view = { ...view, errorHold };
        if (!errorHold) delete view.errorHold;
      }
      return view;
    });
  };
  // The pools that can take work now, read live, less the draining ones.
  // `coolExempt` names the pool a throttle backoff replays.
  // Pools whose error-hold trial another job claimed first (error-hold.js).
  const errorTrialLost = new Set();
  const prepare = (poolList, { coolExempt = null } = {}) => {
    const at = now();
    const prepared = preparePools(withLiveCools(poolList, at), action, effort, {
      preferredModel, pinSource: pinSourceNow(), strictPool, now: at, routeFilter, coolExempt,
    }).filter((pool) => !failedProbes.has(pool.name) && !errorTrialLost.has(pool.name) && inLiveGroup(pool));
    keptOffDraining = drainingAt(prepared, at);
    return keptOffDraining.size ? prepared.filter((pool) => !keptOffDraining.has(pool.name)) : prepared;
  };
  // Store (or, on a success, clear) the dispatch-time sign-in hold of a pool
  // and its credential group in the Bullswarm home. A home that cannot be
  // written must not fail the step.
  const groupNames = (pool) => {
    const group = upstreamGroupOf(pool);
    return [pool.name, ...allPools
      .filter((other) => group && other.name !== pool.name && upstreamGroupOf(other) === group)
      .map((other) => other.name)];
  };
  const holdSignIn = (pool, failed) => {
    if (!bullswarmDir) return;
    const names = groupNames(pool);
    try {
      if (!failed && !names.some((name) => loadState(bullswarmDir).pools?.[name]?.authHold)) return;
      updateState(bullswarmDir, (state) => {
        if (failed) recordAuthFailure(state, pool.name, now());
        else if (!clearAuthHolds(state, names)) return false;
      });
    } catch { /* the in-dispatch dead group still applies */ }
  };
  // A transient rate limit cools the pool for every pick on this machine
  // (throttle-cool.js); returns the cool-off's end (epoch ms), or null. A
  // success resets the ladder, never a running cool-off. A home that cannot
  // be written must not fail the step.
  const random = dependencies.random ?? Math.random;
  const coolPool = (pool, verdict) => {
    if (!bullswarmDir) return null;
    try {
      let until = null;
      updateCoreState(bullswarmDir, (state) => {
        until = recordThrottle(state, pool.name, now(), { waitMs: verdict?.throttleWaitMs ?? null, jitter: random() }).until;
      });
      return toMs(until);
    } catch { return null; }
  };
  // Provider errors in a row hold the pool (error-hold.js). The trial job
  // after a hold is claimed in the state file just before its spawn ('none',
  // 'won' or 'lost'; a home that cannot be read or written claims nothing).
  const claimErrorTrial = (pool, id) => {
    if (!bullswarmDir) return 'none';
    try {
      if (!loadCoreState(bullswarmDir)?.pools?.[pool.name]?.errorHold) return 'none';
      let claim = 'none';
      updateCoreState(bullswarmDir, (state) => {
        claim = claimTrial(state, pool.name, { id, now: now() });
        return claim === 'won' ? undefined : false;
      });
      if (claim === 'won') openTrial.free = () => countProviderErrors(pool, null, 'interrupted', id);
      return claim;
    } catch { return 'none'; }
  };
  // A login the provider refused (verdict `loginRefused`) holds the pool and
  // its credential-group mates at once; a success or an answered failure on
  // the login ends the mates' login hold too.
  // Returns the hold when this attempt's end started or lengthened it.
  const countProviderErrors = (pool, verdict, kind, trialId) => {
    openTrial.free = null;
    if (!bullswarmDir) return null;
    try {
      const ok = Boolean(verdict?.ok);
      const loginRefused = !ok && verdict?.loginRefused === true;
      const names = groupNames(pool);
      const records = loadCoreState(bullswarmDir)?.pools;
      const answered = ok || ANSWERED_KINDS.has(kind);
      const mates = names.slice(1).filter((name) => loginRefused || (answered && records?.[name]?.errorHold?.loginRefused));
      if (kind !== 'provider' && !loginRefused && trialId == null && !records?.[pool.name]?.errorHold && !mates.length) return null;
      const at = now();
      const message = kind === 'provider' ? verdict?.providerMessage ?? null : null;
      let hold = null;
      updateCoreState(bullswarmDir, (state) => {
        const before = state?.pools?.[pool.name]?.errorHold?.until ?? null;
        let changed = recordAttemptEnd(state, pool.name, { ok, kind, at, trialId, loginRefused, message });
        for (const name of mates) changed = recordAttemptEnd(state, name, { ok, kind, at, loginRefused }) || changed;
        const after = state?.pools?.[pool.name]?.errorHold;
        if (after?.until && after.until !== before) hold = errorHoldOf(after, at);
        return changed ? undefined : false;
      });
      return hold;
    } catch { return null; /* a home that cannot be written never fails a step */ }
  };
  const resetCoolLevel = (pool) => {
    if (!bullswarmDir) return;
    try {
      if (!(Number(loadCoreState(bullswarmDir)?.pools?.[pool.name]?.throttleCool?.level) > 0)) return;
      updateCoreState(bullswarmDir, (state) => (clearCoolLevel(state, [pool.name]) ? undefined : false));
    } catch { /* the next cool-off only starts a level higher */ }
  };
  // §7: a new pick whose only capable pools are out for cool-offs waits once
  // for the soonest end when it is within MARKED_THROTTLE_MAX_WAIT_MS.
  let coolWaited = false;
  const safeCoreState = () => {
    try { return loadCoreState(bullswarmDir); } catch { return null; }
  };
  const coreDecisionLog = () => resolveLeanDecisionLog(safeCoreState()?.decisionLog, bullswarmDir);
  // Operator-configurable, read once: the flat surplus cost of an in-flight
  // agent on a pool whose pacing-window spend rate nobody has measured yet.
  const inflightPenaltyPct = inflightPenaltyFrom(safeCoreState());
  // One expectation for the whole action: lane and effort do not change
  // between attempts, and the spend model is memoized per process anyway. The
  // decision log makes it a measured median instead of a documented default.
  // expectedMinutesFor skips stopped and stalled rows itself (isDurationSample).
  const spendDecisionLog = coreDecisionLog();
  const expected = await expectedMinutesFromSpendModel(
    { lane: action.lane ?? 'chore', effort },
    { decisionLog: spendDecisionLog },
  );
  // The models a pool refused as not in its plan during this step, as
  // {pool, model}. Laid on every pool list the step picks from, a refreshed
  // one included (a refresher's cached list may predate the plan record), so
  // a refused model is never picked again on that pool in this step.
  const refusedModels = [];
  // The reasoning levels a pool+model said it accepts when it refused the
  // level it was sent during this step (failure kind reasoning-refused),
  // keyed `${pool}\u0000${model}`; an empty list when it listed none. Every
  // later pick of this step on that pool+model resolves its level from them.
  const refusedLevels = new Map();
  const refusedLevelsKey = (poolName, modelId) => `${poolName}\u0000${modelId ?? ''}`;
  for (const entry of Array.isArray(refusedLevelsAlready) ? refusedLevelsAlready : []) {
    if (typeof entry?.pool !== 'string') continue;
    refusedLevels.set(refusedLevelsKey(entry.pool, entry.model ?? null), Array.isArray(entry.levels) ? [...entry.levels] : []);
  }
  const withRefusedModels = (list) => (refusedModels.length ? list.map((candidate) => {
    const refused = refusedModels.filter((entry) => entry.pool === candidate.name);
    return refused.length ? {
      ...candidate,
      strategyPlanExcludedModels: [
        ...(Array.isArray(candidate.strategyPlanExcludedModels) ? candidate.strategyPlanExcludedModels : []),
        ...refused.map((entry) => ({ model: entry.model })),
      ],
    } : candidate;
  }) : list);
  // The unfiltered list, kept current across refreshes.
  let allPools = pools;
  const configuredAssignment = pools.find((pool) => pool.strategyAssignments?.[effort])
    ?.strategyAssignments?.[effort] ?? null;
  const effectivePreferredPool = preferredPool ?? configuredAssignment?.pool ?? null;
  const attempts = [];
  let throttleRetries = 0;
  let nextTask = taskText;
  let last = null;
  const tried = new Set();
  let forceRefresh = false;
  let replayPool = null;
  let fallbackWhy = null;
  // Retry escalation (escalation.js): the model the caller pinned, if any, and
  // whether this step already moved to a connector's stronger model once.
  const callerModel = preferredModel;
  let escalated = false;
  const pinSourceNow = () => (escalated && !callerModel ? 'connector-escalation' : 'caller-model');
  let lastPool = null;
  // The prior attempt's durable facts, carried into the next attempt's task as
  // a `## Prior attempt on this step` handoff block. Null on the first attempt.
  const resumedHandoff = resumeHandoff ?? (resumeAttempt ? durableHandoff(resumeAttempt, runDir, formatHandoff) : null);
  const resumedSuffix = resumedHandoff ? `\n\n${resumedHandoff.block}` : '';
  const baseTaskText = resumedSuffix && taskText.endsWith(resumedSuffix)
    ? taskText.slice(0, -resumedSuffix.length)
    : taskText;
  let priorHandoff = resumedHandoff ? { from: resumedHandoff.from, bytes: resumedHandoff.bytes } : null;
  if (resumedHandoff && !nextTask.includes(resumedHandoff.block)) nextTask = `${nextTask}\n\n${resumedHandoff.block}`;
  // Step baseline (D19): HEAD and path stats once, at the first attempt.
  // `stepChanged` is the union the gate judges. Each attempt still records
  // its own diff.
  const declaredForSnapshot = declaredDeliverable(action);
  const snapshotExtras = uniquePaths([
    ...(declaredForSnapshot?.paths ?? []),
    ...(Array.isArray(extraSnapshotPaths) ? extraSnapshotPaths : []),
  ]);
  const territoryOptions = { directWhenUngit: declaredForSnapshot != null, walkWhenUngit: isV3Step(action) };
  const stepEarlier = {
    produced: earlierWork?.produced === true,
    unknown: earlierWork?.unknown === true,
  };
  let stepHeadBefore = null;
  let baselinePaths = [];
  let stepPathsBefore = new Map();
  const stepChanged = new Set();
  let stepBaselineReady = false;
  // Evidence (E14): the checks and the schema hashes at the step baseline
  // (E26). A failed check is a gate failure: the rule below decides its retry.
  const evidenceItems = declaredEvidence(action);
  let schemaBaseline = null;
  // Paths the checks left changed in a private copy that could not be put
  // back (E11): the ownership gate reads them as check by-products, not as
  // the worker's edits.
  const checkByProducts = new Set();
  // The one rule (§2.1). The budget is the step's, not this call's: it
  // starts from the counted retries already stored and is spent when a
  // counted retry STARTS. `pendingRetry` ({attempt, pool, how}) is the retry
  // decided after a failure; the next attempt's record carries it as
  // `retryOf`, and the failed attempt never does. `leftAfterProcessFailure`
  // are pools the step left after a process-class failure (a crash, a stall,
  // a provider error, a sign-in failure and that credential's siblings): a
  // retry never goes back to them. `gatePin` is a gate retry's pool until an
  // attempt starts: the pick is forced onto it whenever it can take work (D5,
  // decided at the pick that starts the retry); `gateBlocked` is set when the
  // router refused it. A step never waits for a pool here except the pool-cap
  // backstop (C6; the runtime's reset wait, v2-runtime.js, comes after): a usage limit, or a refusal with no pool sat out for its
  // cap, sends it to the caller (owner decision, 2026-09-25); only a transient
  // rate limit backs off, on the same pool and only while that pool can take
  // the step. `backoffBlocked` names the pool
  // whose backoff could not be taken or replayed; `namedReturn` is when a
  // provider said to try again after a wait too long to sit out.
  const retryBudget = Math.max(0, (Number(maxMechanicalRetries) || 0) - (Number(retriesAlready) || 0));
  let retriesStarted = 0;
  // A length-cutoff continue is a one-time rescue for the step, not one per
  // counted retry: with retry: 2 the budget allows a second counted retry,
  // but a second cutoff after the continue goes to the caller (design risks).
  // A prior dispatch of the step records the continue as a note on the
  // attempt that decided it, so a resume does not grant it again.
  let lengthContinued = (Array.isArray(ledgerAttempts) ? ledgerAttempts : []).some((attempt) => (
    attempt?.actionId === action.id
    && !(Number(attempt.ordinal) <= (Number(supersededAttempts) || 0))
    && Array.isArray(attempt.notes)
    && attempt.notes.some((note) => note?.kind === 'length-cutoff-continue')
  ));
  // Refusal re-picks the step already made, counted from its stored attempts.
  let refusalRepicks = Math.max(0, Number(refusalsAlready) || 0);
  let pendingRetry = null;
  let promisedRecord = null;
  const leftAfterProcessFailure = new Set();
  let gatePin = null;
  let gateBlocked = false;
  let backoffBlocked = null;
  let namedReturn = null;
  // The router's own reason when it refused every pool left at the last
  // pick: the failure names it for the capable pools no hold explains
  // (weekly review 2026-12-05).
  let routerRefusal = null;
  let leaveFirst = Array.isArray(leavePools) && leavePools.length
    ? new Map(leavePools.map((entry) => [entry.pool, entry.failureKind ?? null]))
    : null;

  // A check that cannot run as things are now (check-can-run.js) fails the step before its
  // first worker starts: no attempt, no retry. Kind `unavailable`: the caller's
  // to fix. Any fault in the look lets the step go on.
  if (evidenceItems.length && !attempts.length && !(Array.isArray(ledgerAttempts) ? ledgerAttempts : []).some((a) => a?.actionId === action.id)) {
    const realTarget = (() => { try { return realpathSync(targetDir); } catch { return targetDir; } })();
    const { refusal } = checksCannotRun(evidenceItems, { cwd: realTarget, env: parentEnv, task: action.prompt });
    if (refusal) return { ok: false, status: 'failed', failureKind: 'unavailable', why: refusal, attempts, verdict: { ok: false, failureKind: 'unavailable', why: refusal } };
  }

  for (;;) {
    if (shouldCancel?.()) return { ok: false, status: 'cancelled', failureKind: 'cancelled', attempts, verdict: last };
    const replay = replayPool;
    replayPool = null;
    // This pick replays a transient rate limit's backoff.
    const backoffReplay = replay != null && pendingRetry?.how === 'wait';
    // Meters move while an action is in flight. Re-read them
    // before every pick so a pool that just hit its limit — here or in another
    // run — is no longer a candidate.
    if (typeof refreshPools === 'function') {
      let refreshed = null;
      try { refreshed = await refreshPools({ force: forceRefresh }); }
      catch { refreshed = null; }
      forceRefresh = false;
      if (Array.isArray(refreshed) && refreshed.length) allPools = withRefusedModels(refreshed);
    }
    // The pick's pool list, rebuilt from the live picture every time
    // (prepare() re-reads the meters). A gate retry is forced onto its
    // pool whenever that pool can take work at this pick, and otherwise this
    // pick falls back to the untried eligible pools; the pin stays until an
    // attempt starts. A backoff replays its own pool only: when that pool can
    // no longer take the step (a window at its limit, or draining)
    // the step goes to the caller, never to another pool.
    const candidates = prepare(allPools, { coolExempt: backoffReplay ? replay.name : null });
    const remaining = [];
    const replayed = replay ? candidates.find((candidate) => candidate.name === replay.name) : null;
    if (backoffReplay && !replayed) {
      backoffBlocked = replay.name;
      break;
    }
    if (replayed) remaining.push(replayed);
    for (const candidate of backoffReplay ? [] : candidates) {
      if (candidate.name !== replayed?.name && !tried.has(candidate.name)) remaining.push(candidate);
    }
    const pinned = gatePin && !gateBlocked
      ? candidates.find((candidate) => candidate.name === gatePin)
      : null;
    const gatePick = pinned ? pinned.name : null;
    // A rerun after a failure the pool caused starts elsewhere when it can;
    // the same pool is used only when nothing else can take the step now.
    const left = leaveFirst && !pinned && remaining.some((candidate) => !leaveFirst.has(candidate.name))
      ? remaining.filter((candidate) => leaveFirst.has(candidate.name)).map((candidate) => candidate.name)
      : [];
    if (left.length) {
      for (let i = remaining.length - 1; i >= 0; i -= 1) if (leaveFirst.has(remaining[i].name)) remaining.splice(i, 1);
      const note = `moved off ${left.map((name) => `${name} (${leaveFirst.get(name) ?? 'pool'})`).join(', ')}: `
        + `${left.length === 1 ? 'an earlier attempt' : 'earlier attempts'} failed there on the pool`;
      if (!fallbackWhy?.includes(note)) fallbackWhy = fallbackWhy ? `${note} · ${fallbackWhy}` : note;
    }
    const routePools = pinned ? [pinned] : remaining;
    // Nothing can take the step now: it goes to the caller with each capable
    // pool's reason and return time (the failure below), never a wait. The
    // one exception (design 0.42 §7): every pool the step could take is out
    // only for a rate-limit cool-off and the soonest ends within
    // MARKED_THROTTLE_MAX_WAIT_MS; the step waits for it once (not a retry)
    // and picks again.
    if (!routePools.length) {
      if (!backoffReplay && !gatePin && !coolWaited && bullswarmDir) {
        const at = now();
        const wouldTake = preparePools(withLiveCools(allPools, at), action, effort, {
          preferredModel, pinSource: pinSourceNow(), strictPool, now: at, routeFilter, ignoreCool: true,
        }).filter((pool) => !failedProbes.has(pool.name) && inLiveGroup(pool) && !tried.has(pool.name));
        const ends = wouldTake.map((pool) => toMs(pool.throttleCool?.until));
        if (wouldTake.length && ends.every((end) => end != null && end > at)) {
          const wait = Math.min(...ends) - at;
          if (wait <= MARKED_THROTTLE_MAX_WAIT_MS) {
            coolWaited = true;
            await backoff(wait + Math.floor(random() * COOL_STEP_JITTER_MS));
            continue;
          }
        }
      }
      break;
    }
    const pickStrictPool = gatePick ?? strictPool;
    const pickAt = now();
    let routingPools = routePools.filter((candidate) => !failedProbes.has(candidate.name));
    // The ledger is re-read HERE, before every pick and every retry, not on
    // the refresher's 15s throttle: up to four kernel actions start within
    // milliseconds of each other, and each has to see the assignments the
    // others just registered. Cheap by construction — a directory read, no
    // meter poll and no network.
    attachForecast(routingPools, bullswarmDir, { now: pickAt, decisionLog: coreDecisionLog() });
    // The pool backstop (caps.js C6): a pool already running its cap of
    // attempts sits out this pick. When every pool the step could use is at
    // its cap, the step waits and picks again; it never fails for it. A pick
    // that sat pools out for their cap waits too when the router refuses every
    // pool left (F2), so the 0.40.0 promise holds: a step no other pool can
    // take waits.
    const routeOptions = {
      preferredPool: effectivePreferredPool,
      // `routingPools` is already filtered to the pin; the router needs the
      // name so routeWhy says the pick was pinned, not compared.
      strictPool: pickStrictPool,
      effortTier: effort,
      now: pickAt,
      candidateMinutes: expected.expectedMinutes,
      inflightPenaltyPct,
      evidence,
      pinSource: gatePick ? GATE_RETRY_PIN_SOURCE : pinSource,
      routeNote: routeFilter?.summary || null,
      // An allow-pinned hold lets the caller's own pins through (R14): the
      // run or step pin and the route's use lists, never a gate retry's
      // same-pool pick, which routing chose.
      pins: holdPinsHere,
    };
    const capsNow = readCaps(bullswarmDir);
    let cappedPools = [];
    // The pools sat out for their cap at this pick, as candidates (F2 asks
    // the router whether it would take one of them once a slot frees).
    let fullCandidates = [];
    // A pool capped at 0 is closed: it never opens, so it leaves the pick
    // instead of making the step wait for it.
    const closed = routingPools.filter((candidate) => capsNow.pools[candidate.name] === 0);
    if (closed.length) {
      const closedNote = `${closed.map((candidate) => candidate.name).join(', ')} closed (pool cap 0)`;
      routingPools = routingPools.filter((candidate) => capsNow.pools[candidate.name] !== 0);
      if (!routingPools.length) {
        // A gate retry pinned to a pool that is now closed falls back to the
        // untried open pools, exactly as a refused pinned pool does (the
        // gateBlocked path below); only a step with no open pool left stops
        // here (Opus review t9mx6a, cf probe wgu3zi).
        if (gatePick && remaining.some((candidate) => capsNow.pools[candidate.name] !== 0)) {
          if (!fallbackWhy?.includes(closedNote)) fallbackWhy = fallbackWhy ? `${fallbackWhy} · ${closedNote}` : closedNote;
          gateBlocked = true;
          continue;
        }
        // Name every closed pool the step could still have used: a gate
        // retry's pick holds only the pinned pool, so the untried closed
        // pools are added after it, each once (cf review thkeks check 6).
        const closedByName = new Map();
        for (const candidate of [...closed, ...remaining]) {
          if (capsNow.pools[candidate.name] === 0 && !closedByName.has(candidate.name)) closedByName.set(candidate.name, candidate);
        }
        // A gate retry's same-pool pick is not a pin (holdPinsHere leaves it out).
        const why = closedPoolsWhy([...closedByName.values()], holdPinsHere);
        // The closed pools are why this step stops, so they own the verdict's
        // why and kind even after an earlier attempt failed: that attempt's
        // other facts stay for the readers of the result's verdict.
        // An attempt that promised a retry is settled first (review txcpja).
        if (promisedRecord?.willRetry) {
          Object.assign(promisedRecord, { status: 'failed', willRetry: false, why: `${promisedRecord.why ?? promisedRecord.failureKind} · no retry: ${why}` });
          onAttempt?.('corrected', clone(promisedRecord));
          promisedRecord = null;
        }
        return {
          ok: false, status: 'failed', failureKind: 'unavailable', why, attempts,
          verdict: { ...(last ?? {}), ok: false, failureKind: 'unavailable', why },
        };
      }
      if (!fallbackWhy?.includes(closedNote)) fallbackWhy = fallbackWhy ? `${fallbackWhy} · ${closedNote}` : closedNote;
    }
    if (Object.keys(capsNow.pools).length) {
      // Only this step's own open candidates count: caps.json lists every
      // capped pool, and one the step cannot use (or a closed one, removed
      // above) must never make it wait.
      const candidateNames = new Set(routingPools.map((candidate) => candidate.name));
      const full = new Map([...poolsAtCap(capsNow, new Map(routingPools.map((candidate) => [candidate.name, candidate.inflight?.count ?? 0])))]
        .filter(([name]) => candidateNames.has(name)));
      if (full.size) {
        cappedPools = [...full].map(([name, view]) => ({ pool: name, running: view.count, max: view.max }));
        const open = routingPools.filter((candidate) => !full.has(candidate.name));
        // With no open pool, the same rule as F2 below: wait only when the
        // router would take a capped pool once a slot frees (a backoff keeps
        // its pool and waits). A pool a freed slot would not open (a hold its
        // pins do not lift, a reserve its current reading reached) is routed
        // as it will be, so the refusal below names why, and the step fails
        // at once (reviews th5dka and 4e39mi on #157).
        const freed = !open.length && routingPools.length && !backoffReplay
          ? poolsWithSlotFreed(routingPools, { historyDir: poolMetersDir(bullswarmDir), decisionLog: coreDecisionLog(), nowMs: pickAt })
          : null;
        const freedRefused = Boolean(freed) && !choosePool(action.lane ?? 'chore', freed, routeOptions).pick;
        if (!freedRefused && !open.length && routingPools.length) {
          try { onQueued?.({ kind: 'pool', pools: cappedPools }); } catch { /* display only */ }
          if (shouldCancel?.()) return { ok: false, status: 'cancelled', failureKind: 'cancelled', attempts, verdict: last };
          await (dependencies.sleep ?? ((ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref?.(); })))(dependencies.capsPollMs ?? CAPS_POLL_MS);
          // The next pass picks the same thing again: a backoff or a
          // same-pool replay keeps its pool. Without this, a rate-limited
          // attempt whose pool filled up during its backoff lost the
          // backoff here and failed "no pool can take it now" (2026-11-24).
          replayPool = replay;
          continue;
        }
        const note = `at pool cap, sat out: ${[...full].map(([name, view]) => `${name} ${view.count}/${view.max}`).join(', ')}`;
        if (!fallbackWhy?.includes(note)) fallbackWhy = fallbackWhy ? `${fallbackWhy} · ${note}` : note;
        fullCandidates = routingPools.filter((candidate) => full.has(candidate.name));
        // A refused freed pick is routed over the freed pools, so the router's
        // refusal names their reasons; F2 below then fails it at once.
        routingPools = freedRefused ? freed : open;
      }
    }
    // A retry that moves pools (after a sign-in failure or any other) tries
    // the pools running the failed attempt's model first, then its model
    // family, then the rest. A failure that recorded no model uses the model
    // that pool would run for the tier; with none, the same provider comes
    // before the rest (retryPoolTiers). Pace ranks inside each tier.
    // The router's own ordering comes first: a pool it puts behind the others
    // over the whole list (a 5-hour forecast past 100%, or near its 5-hour
    // limit while another pool is behind pace) is kept out of the tiers while
    // any pool is not. Held for this pick only. A gate retry or a backoff
    // keeps its own pool.
    const failedAttempt = attempts.at(-1) ?? null;
    let route = null;
    let tierNote = null;
    let whole = null;
    if (failedAttempt && lastPool && !gatePick && !backoffReplay) {
      whole = choosePool(action.lane ?? 'chore', routingPools, routeOptions);
      const behind = (candidate) => (candidate.forecastOverLimit ? 2 : candidate.nearFiveHourPenalty ? 1 : 0);
      const rank = new Map((whole.candidates ?? []).map((candidate) => [candidate.pool, behind(candidate)]));
      const best = Math.min(...rank.values());
      const tierable = rank.size ? routingPools.filter((candidate) => rank.get(candidate.name) === best) : routingPools;
      for (const tier of retryPoolTiers(tierable, { pool: lastPool, model: failedAttempt.model }, effort, preferredModel)) {
        if (tier.match === 'any') break;
        const tierRoute = choosePool(action.lane ?? 'chore', tier.pools, routeOptions);
        if (!tierRoute.pick) continue;
        route = tierRoute;
        if (tier.pools.length < routingPools.length) {
          const kept = retryTierNote(tier, failedAttempt.model, lastPool);
          tierNote = `retry kept to ${kept}`;
        }
        break;
      }
    }
    route ??= whole ?? choosePool(action.lane ?? 'chore', routingPools, routeOptions);
    if (route.pick && tierNote) route.why = [route.why, tierNote].filter(Boolean).join(' · ');
    if (route.pick && keptOffDraining.size) {
      // The router never saw the pools kept off above; say so in its words.
      const kept = [...keptOffDraining].map(([name, view]) => `${name} ${Number(view.forecast).toFixed(1)}%${
        view.elapsed != null ? ` (${view.elapsed.toFixed(1)}% elapsed)` : ''}`).join(', ');
      route.why = `${route.why} · expiring but draining (forecast >= ${PACING_FORECAST_BLOCK_PCT}% and past its clock), kept off: ${kept}`;
    }
    // The router refused the gate retry's pool (off its lane, or its live
    // meter is at its limit): the retry falls back to the other untried pools
    // at the next pick.
    if (!route.pick && gatePick) {
      gateBlocked = true;
      continue;
    }
    if (!route.pick) {
      // The router refused a backoff's own pool (off the lane, or a live
      // window at its limit): the caller, as above.
      if (backoffReplay) backoffBlocked = replay.name;
      // F2: this pick sat out pools for their cap and the router refuses every
      // pool left. Wait for a capped pool, as when no pool was open. The no-cap
      // path keeps failing at once.
      // Only when the router would take a capped pool once a slot frees: each
      // asked as it will be then (spend.js poolsWithSlotFreed), so a refusal
      // that comes from the work holding its slot (a reserve reached by its
      // in-flight projection) still waits (review w8jcza on #156), while one a
      // freed slot does not lift (an operator hold its pins do not lift, a
      // reserve its current reading reached, off its lane) fails at once, as
      // the dry-run preview says (reviews ru5wfi on #154, th5dka on #157).
      const opensWithSlot = () => Boolean(choosePool(action.lane ?? 'chore', poolsWithSlotFreed(fullCandidates, {
        historyDir: poolMetersDir(bullswarmDir), decisionLog: coreDecisionLog(), nowMs: pickAt,
      }), routeOptions).pick);
      if (!backoffReplay && cappedPools.length && opensWithSlot()) {
        try { onQueued?.({ kind: 'pool', pools: cappedPools }); } catch { /* display only */ }
        if (shouldCancel?.()) return { ok: false, status: 'cancelled', failureKind: 'cancelled', attempts, verdict: last };
        await (dependencies.sleep ?? ((ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref?.(); })))(dependencies.capsPollMs ?? CAPS_POLL_MS);
        continue;
      }
      if (!backoffReplay) routerRefusal = { why: route.why ?? null, pools: routingPools.map((candidate) => candidate.name) };
      break;
    }
    routerRefusal = null;
    const pool = route.pick.connector;
    lastPool = pool;
    const connector = pool.connector ?? pool;
    const model = selectedModel(pool, effort, preferredModel);
    // A pool whose error hold is over takes one trial job, claimed
    // before a free model's probe asks the provider anything: a pick that loses
    // the claim finds the pool held at the next pick and picks again.
    const errorTrialId = `${process.pid}-${randomUUID()}`;
    const errorTrial = claimErrorTrial(pool, errorTrialId);
    if (errorTrial === 'lost') {
      errorTrialLost.add(pool.name);
      continue;
    }
    const probe = dependencies.probeFreeModel ?? probeFreeModel;
    // A caller-supplied watchOnce is the dispatcher's worker-test seam. It is
    // not the provider CLI that a liveness probe must exercise, so leave
    // probes disabled for those legacy harnesses unless they explicitly
    // inject a probe function of their own.
    const probeEnabled = !dependencies.watchOnce || typeof dependencies.probeFreeModel === 'function';
    if (probeEnabled && shouldProbeFreeModel(pool, model)) {
      const liveness = await probe({
        pool,
        model,
        home: bullswarmDir,
        timeoutMs: 30_000,
        now: pickAt,
      });
      if (!liveness.ok) {
        const reason = `probe: ${liveness.reason}`;
        openTrial.free?.();
        failedProbes.add(pool.name);
        tried.add(pool.name);
        // A backoff never moves to another pool: its step goes to the caller.
        if (backoffReplay) {
          backoffBlocked = pool.name;
          break;
        }
        // A gate retry's pool that fails its probe cannot take work: this
        // step never picks it again, so the retry moves.
        fallbackWhy = fallbackWhy
          ? `${fallbackWhy} · ${reason} on ${pool.name}`
          : `${reason} on ${pool.name}`;
        last = { ok: false, why: reason, failureKind: 'provider', meta: { exitCode: null } };
        continue;
      }
    }
    const ordinal = attempts.length + 1;
    const files = withAttemptArtifacts(attemptPaths(paths, ordinal));
    const territory = territoryFiles(targetDir, action.ownedFiles, execFile, snapshotExtras, territoryOptions);
    const beforeAttempt = hashTerritory(targetDir, territory);
    // A workspace git cannot see (D21) has no HEAD of its own; a commit in
    // the repository that ignores it is not this step's work.
    const seesHead = territory.git !== false;
    const headAtStart = seesHead ? headCommit(targetDir, execFile) : null;
    let headAfter = headAtStart;
    if (!stepBaselineReady) {
      stepHeadBefore = headAtStart;
      baselinePaths = gateBaselinePaths(action, territory.git === true);
      stepPathsBefore = statDeliverablePaths(targetDir, baselinePaths);
      // E26: a schema file that changes after this point is recorded as a fact.
      schemaBaseline = evidenceItems.length ? evidenceSchemaBaseline(evidenceItems, targetDir) : null;
      stepBaselineReady = true;
    }
    const incomingHandoff = priorHandoff;
    priorHandoff = null;
    const session = sessionFor(connector, pool, model, currentSession, now(), uuid);
    const coreState = loadCoreState(bullswarmDir);
    assertDepthAllowed(coreState, parentEnv);
    const attemptSilenceSec = attemptSilenceTimeoutSec(
      pool,
      effort,
      resolveLeanDecisionLog(coreState?.decisionLog, bullswarmDir),
      configuredSilenceTimeoutSec,
      silenceOverride,
    );
    // Resolved per attempt, not per action: a retry lands on another pool with
    // another connector and another model, so the level is recomputed against
    // whatever this attempt actually spawns, reading the LIVE core strategy.
    const reasoning = resolveReasoningLevel({
      connector,
      tier: effort,
      model,
      strategy: coreState.strategy ?? null,
      runOverride: runReasoning,
      actionOverride: reasoningOverride
        ?? (isReasoningLevel(action.reasoning) ? action.reasoning : null),
      // Keyed on the model the attempt records (the connector default when
      // none was picked), the one a restart reads back.
      refusedLevels: refusedLevels.get(refusedLevelsKey(pool.name, model ?? connector.model ?? null)),
    });
    const startedAt = new Date(now()).toISOString();
    // A gate retry that starts on another pool says so (D5): the move is a
    // fact of the pick that starts it, not of an earlier look.
    const gateMoved = gatePin && pool.name !== gatePin
      ? `gate retry moved: ${gatePin} cannot take work now`
      : null;
    // A pinned pool is dispatched through a sign-in hold; say so.
    const pinnedHold = strictPool && pool.name === strictPool && authHoldActive(pool, now())
      ? `${pool.name} pinned, dispatched despite ${authHoldText(pool.authHold, now())}`
      : null;
    const routeWhy = [gateMoved, fallbackWhy, route.why, pinnedHold].filter(Boolean).join(' · ');
    fallbackWhy = null;
    // The box paragraph closes this attempt's task, after any handoff or
    // correction block, and never enters `nextTask`: the next attempt gets a
    // paragraph with its own clock instead of two. A guide only — nothing
    // below reads it to stop, time out or reroute the attempt.
    const box = typeof timeBox === 'function' ? timeBox({ pool: pool.name, startedAt }) : null;
    const answerText = typeof answerBrief === 'function' ? answerBrief({ files, ordinal, targetDir }) : null;
    // A requested continue is told to the worker only when this attempt
    // really resumes the session; a retry that moved starts fresh and works
    // from the handoff alone.
    const continuing = pendingRetry?.continue === true && session?.invocation?.resume === true;
    const taskBody = continuing ? `${nextTask}\n\n${CONTINUE_INSTRUCTION}` : nextTask;
    const briefed = answerText ? `${taskBody}\n\n${answerText}` : taskBody;
    const attemptTask = box?.text ? `${briefed}\n\n${box.text}` : briefed;
    // D3: the retry becomes a fact only when its attempt starts. A counted
    // retry is `same-pool` when it landed where the failure happened (a
    // planned same-pool retry that fell back reads `other-pool`).
    const retryOf = pendingRetry
      ? {
        attempt: pendingRetry.attempt,
        how: pendingRetry.how === 'wait' || pendingRetry.how === 'refused'
          ? pendingRetry.how
          : pool.name === pendingRetry.pool ? 'same-pool' : 'other-pool',
      }
      : null;
    const cache5m = claudeCache5mFor({ env: parentEnv, pool, action });
    const record = {
      ordinal, pool: pool.name, model: model ?? connector.model ?? null,
      routeWhy,
      routeCandidates: route.candidates.map((candidate) => ({
        pool: candidate.pool,
        effectiveSurplus: candidate.effectiveSurplus,
        urgencyState: candidate.urgencyState,
        forecastPacingPct: candidate.forecastPacingPct,
      })),
      startedAt, finishedAt: null, status: 'running', taskFile: files.taskFile,
      outFile: files.outFile, outputFile: files.outFile, reasoning,
      ...(incomingHandoff ? { handoff: { from: incomingHandoff.from, bytes: incomingHandoff.bytes } } : {}),
      ...(retryOf ? { retryOf } : {}),
      ...(cache5m ? { claudeCache5m: cache5m } : {}),
      ...(box?.record ? { timeBox: clone(box.record) } : {}),
      routing: {
        reason: routeWhy, candidates: route.candidates, effort,
        lane: action.lane ?? 'chore', fiveHourUsedPct: pool.fiveHourUsedPct ?? null,
        // What this attempt was routed on: the pool's load and where its 5h
        // window is projected to land once this assignment has run.
        forecast: forecastRecord(route, pool.name),
      },
      ...(session ? { session: clone(session.durable), continued: session.invocation.resume } : {}),
    };
    // D8: a locked attempt records how it was started, for the verdict and runs show/result.
    const lockedFact = action.readOnly === true ? readOnlyStartedFact(connectorForStep(connector, action)) : null;
    if (lockedFact) record.readOnly = lockedFact;
    attempts.push(record);
    tried.add(pool.name);
    if (retryOf && retryOf.how !== 'wait' && retryOf.how !== 'refused') retriesStarted += 1;
    pendingRetry = null;
    promisedRecord = null;
    gatePin = null;
    leaveFirst = null;
    onAttempt?.('started', clone(record));
    // A 5h-only seat is paced on, and spends, its 5h window (config.js
    // fiveHourOnlyPace): attribute its attempts to that window, not the plan
    // family's declared weekly one.
    const baseSubscription = pool.subscription ?? connector.subscription ?? null;
    const attemptSubscription = pool.pacingWindow === '5h'
      ? { ...(baseSubscription ?? {}), window: '5h', quotaWindow: '5h' }
      : baseSubscription;
    // A step that asks for its login's connected tools runs without the
    // arguments that keep them off (worker-argv.js connectorForStep).
    const runtimeConnector = connectorForStep({ ...connector, subscription: attemptSubscription }, action);
    // In-flight the instant the pool is picked — before the spawn, so four
    // concurrent kernel actions cannot all read this pool as idle.
    const ledgerEntry = withLedger(() => registerAssignment(bullswarmDir, {
      pool: pool.name, model: record.model, lane: action.lane ?? 'chore', effort,
      source: 'workflow-v2', runId: runId ?? runIdFromPaths(files),
      actionId: action.id, attempt: ordinal, startedAt, ...expected,
      // The caller the run recorded at launch; none (a direct dispatch, or a run
      // started before callers were recorded) records this process instead.
      caller: runDir ? readGoalCaller(runDir) : null,
    }));
    let workerPid = null;
    // Analyze steps: the last new tool target, new analysis text or edit.
    const newGround = noNewGroundSec > 0 ? createNewGroundTracker({ cwd: targetDir, startedAtMs: Date.parse(startedAt) }) : null;
    const editClock = newGround ? createFileChangeClock({ streamFile: files.streamFile, targetDir: null, action, startedAtMs: Date.parse(startedAt) }) : null;
    let verdict;
    let snapshot = { ok: false, statText: '', changedFiles: [] };
    let deliverableFact = null;
    // The deliverable gate said "no file changed" (the case the skip below measured).
    let noFileChanged = false;
    try {
      verdict = await watch(runtimeConnector, attemptTask, targetDir, files, {
        env: cache5m ? { ...workerEnv(parentEnv, runId ?? runIdFromPaths(files), action.id), [CLAUDE_CACHE_5M_VARIABLE]: '1' } : workerEnv(parentEnv, runId ?? runIdFromPaths(files), action.id),
        model,
        reasoning,
        conversation: session?.invocation ?? null,
        shouldCancel,
        silenceTimeoutSec: attemptSilenceSec,
        // The same file-change signal the watcher's stale score reads.
        ...(noProgressSec > 0 ? {
          noProgressTimeoutSec: noProgressSec,
          fileChangedAt: createFileChangeClock({
            streamFile: files.streamFile, targetDir, action, startedAtMs: Date.parse(startedAt),
          }),
        } : {}),
        ...(newGround ? {
          newGroundTimeoutSec: noNewGroundSec,
          newGroundAt: () => Math.max(newGround.lastAt(), editClock() ?? 0),
        } : {}),
        processGroup: true,
        onSpawn: (pid) => {
          workerPid = pid;
          if (ledgerEntry) withLedger(() => updateAssignment(bullswarmDir, ledgerEntry.id, { workerPid: pid }));
          onSpawn?.(pid);
        },
        outputValidator,
        onActivity,
        onAgentEvent: newGround ? (event, fullSummary) => { newGround.observe(event, fullSummary); onAgentEvent?.(event, fullSummary); } : onAgentEvent,
        onAgentProgress,
        bullswarmDir,
        poolName: pool.name,
        // A spent usage window is `quota`, even with no reset named.
        usageLimitsToCaller: true,
        runId: runId ?? runIdFromPaths(files),
        attemptId: `${action.id}-${ordinal}`,
        startedAt,
        subscription: attemptSubscription,
        attempts: (Array.isArray(ledgerAttempts) ? ledgerAttempts : [])
          .filter((attempt) => attempt?.id !== `${action.id}-${ordinal}`
            && (!attempt?.pool || attempt.pool === pool.name)),
        onCapture: (capture, usage) => {
          record.capture = clone(capture);
          onAttempt?.('captured', clone({ ...record, ...(usage ? { usage } : {}) }));
        },
      });
      // Capture before releasing the in-flight ledger entry or invoking the
      // worker-exit callback. Either can let a sibling begin editing this
      // territory, which must not be attributed to the attempt that ended.
      snapshot = captureDiffSnapshot(targetDir, action.ownedFiles, beforeAttempt, execFile, snapshotExtras, territoryOptions);
      headAfter = seesHead ? headCommit(targetDir, execFile) : null;
    } finally {
      if (ledgerEntry) withLedger(() => releaseAssignment(bullswarmDir, ledgerEntry.id));
      if (workerPid) onWorkerExit?.(workerPid);
    }
    // The worker's end (E17): spend, time boxes and phase minutes read the
    // attempt window, and the checks below must not inflate it.
    const workerFinishedAt = new Date(now()).toISOString();
    if (snapshot.ok) {
      for (const file of snapshot.changedFiles) stepChanged.add(file);
    }
    // The saved file is the attribution record; later sibling edits are not
    // replayed into it. Written before the gate and the checks (E4), so a
    // kernel that dies mid-check still leaves it for the durable handoff.
    if (snapshot.ok) writeFileIfChanged(files.diffFile, snapshot.statText ? `${snapshot.statText}\n` : '');
    const outputBytes = fileBytes(files.outFile);
    const pathsAfter = statDeliverablePaths(targetDir, baselinePaths);
    // E30: on a step that declares evidence, a verdict whose only failure is
    // the text heuristic does not skip the checks; the facts decide.
    const textVerdictWhy = evidenceItems.length && failureKindOf(verdict, pool) === 'semantic'
      ? String(verdict?.why ?? 'no reason recorded')
      : null;
    const gateVerdict = textVerdictWhy != null ? { ...verdict, ok: true } : verdict;
    // Read only when the cwd shows no change: a worker that edited files
    // elsewhere (its own tool calls name them) produced its work there.
    const outsideChanged = gateVerdict?.ok && snapshot.ok && stepChanged.size === 0 && headAfter === stepHeadBefore
      ? outsideWrites({ streamFile: files.streamFile, targetDir, startedAtMs: Date.parse(startedAt) })
      : [];
    const judged = deliverableVerdict({
      action,
      verdict: gateVerdict,
      legacyGate,
      snapshotOk: snapshot.ok,
      changed: [...stepChanged].sort(),
      headBefore: stepHeadBefore,
      headAfter,
      pathsBefore: stepPathsBefore,
      pathsAfter,
      outputBytes,
      earlierWork: stepEarlier,
      outsideChanged,
    });
    if (gateVerdict?.ok && judged.failWhy) {
      noFileChanged = judged.failWhy === NO_FILE_CHANGED_WHY;
      verdict = { ...verdict, ok: false, why: judged.failWhy, failureKind: 'not-produced' };
    }
    deliverableFact = judged.fact;
    // Evidence (E4, E15): only when the verdict is still (provisionally) ok.
    // A stop that arrived as the worker finished records every item as
    // stopped instead of letting the step succeed with its checks unrun.
    let evidenceRun = null;
    if (evidenceItems.length && gateVerdict?.ok && !judged.failWhy) {
      const realTarget = (() => { try { return realpathSync(targetDir); } catch { return targetDir; } })();
      const owned = Array.isArray(action.ownedFiles) ? action.ownedFiles.filter(Boolean) : [];
      const lane = action.lane ?? 'chore';
      const mode = privateWorkspace
        ? 'private'
        : owned.length
          ? 'restricted'
          : (lane === 'build' || lane === 'chore') && trackedFiles(realTarget, execFile) != null
            ? 'unrestricted'
            : 'other';
      const taskDir = dirname(files.taskFile);
      evidenceRun = await runEvidence(evidenceItems, {
        cwd: realTarget,
        env: evidenceEnv(parentEnv, { cwd: realTarget, runId: runId ?? runIdFromPaths(files), stepId: action.id, outFile: files.outFile, runDir: taskDir }),
        outFile: files.outFile,
        logFileFor: (k) => evidenceLogFile(files.taskFile, action.id, ordinal, k),
        scope: evidenceScope({
          mode,
          cwd: realTarget,
          ownedFiles: owned,
          declaredPaths: declaredDeliverable(action)?.paths ?? [],
          extraPaths: uniquePaths(Array.isArray(extraSnapshotPaths) ? extraSnapshotPaths : []),
          outFile: files.outFile,
          execFile,
        }),
        schemaBaseline,
        // The kernel's own registry, not the ledger wrapper: a kernel stop
        // must reach a running check's process group.
        onSpawn,
        onWorkerExit,
        shouldCancel: () => Boolean(shouldCancel?.()),
        onEvidence: onEvidence ? (event) => onEvidence({ actionId: action.id, ...event }) : null,
        now,
      });
      // What the checks created outside a private copy's scope never reaches
      // the ownership gate or the merge-back, and a pre-existing untracked
      // file they rewrote or deleted is put back (E11). The step is alone in
      // its copy, so neither can undo a sibling's work.
      let leftover = [];
      if (mode === 'private') {
        const removal = evidenceRun.createdOutOfScope?.length
          ? removeCreatedOutOfScope(realTarget, evidenceRun.createdOutOfScope)
          : null;
        const restoral = evidenceRun.changedOutOfScope?.length
          ? restoreChangedOutOfScope(realTarget, evidenceRun)
          : null;
        leftover = uniquePaths([...(removal?.unremoved ?? []), ...(restoral?.unrestored ?? [])]).sort();
        for (const path of leftover) checkByProducts.add(path);
      }
      const results = clone(evidenceRun.results ?? []);
      const note = textVerdictWhy != null
        ? {
          at: new Date(now()).toISOString(),
          kind: 'text-verdict',
          text: evidenceRun.failed
            ? `the output read as failed (${textVerdictWhy}); the evidence ran anyway, and an item failed`
            : `the output read as failed (${textVerdictWhy}); every evidence item passed`,
        }
        : null;
      if (evidenceRun.stopped) {
        verdict = { ...verdict, ok: false, cancelled: true, why: 'evidence stopped', evidenceResults: results };
      } else if (evidenceRun.failed && evidenceAsCondition && !evidenceRun.checkFault) {
        const why = `checked, not passed: ${evidenceRun.why ?? evidenceFailureWhy(results)}`;
        verdict = {
          ...verdict, ok: true, why, evidenceResults: results,
          notes: [...(Array.isArray(verdict.notes) ? verdict.notes : []), { at: new Date(now()).toISOString(), kind: 'checked-not-passed', text: why }],
        };
      } else if (evidenceRun.failed) {
        verdict = {
          ...verdict, ok: false, failureKind: 'failed-evidence',
          why: evidenceRun.why ?? evidenceFailureWhy(results), evidenceResults: results,
        };
      } else {
        // A text-only failure the checks overruled keeps its reason in the
        // note, not as the why of a succeeded attempt.
        verdict = {
          ...verdict, ok: true, evidenceResults: results,
          ...(textVerdictWhy != null ? { why: 'every evidence item passed' } : {}),
        };
      }
      // The note says the facts outranked the text; it stays on a failure too.
      if (note && !evidenceRun.stopped) {
        verdict.notes = [...(Array.isArray(verdict.notes) ? verdict.notes : []), note];
      }
      if (leftover.length) {
        verdict.notes = [...(Array.isArray(verdict.notes) ? verdict.notes : []), {
          at: new Date(now()).toISOString(),
          kind: 'check-by-product',
          text: `check by-product not restored: ${leftover.join(', ')}`,
        }];
      }
    }
    const evidenceResults = evidenceRun ? verdict.evidenceResults : null;
    const streamFile = verdict?.meta?.streamFile
      ?? (files.streamFile && existsSync(files.streamFile) ? files.streamFile : null)
      ?? (files.stdoutFile && existsSync(files.stdoutFile) ? files.stdoutFile : null);
    const lastEvents = lastResponseEvents(streamFile);
    const finishedAt = workerFinishedAt;
    // A refused reasoning level is a refusal only before any work: once the
    // worker changed a file or its stream shows a tool call (or the stream
    // cannot be read), it failed as a process, with the normal retry.
    if (!verdict.ok && verdict.failureKind === 'reasoning-refused'
      && !(snapshot.ok && snapshot.changedFiles.length === 0 && streamShowsWork(streamFile, pool.name) === false)) {
      verdict = { ...verdict, failureKind: 'process' };
    }
    // A stop the kernel ordered (a signal, a cancel, pause --now, a step
    // restart) can end the worker before the cancel poll sees it: a CLI that
    // catches the signal exits with its own code (143, 1) and reads as a
    // process failure, blamed on the pool. It is the same stop as when the
    // poll wins. Only a plain process failure of a started worker: a usage
    // limit, rate limit, sign-in or model refusal it reported keeps its kind.
    // An act step keeps it too: `plan revise` runs a cancelled step again, and
    // this one may already have acted (D32).
    if (!verdict.ok && !workerNeverStarted(verdict) && roleOf(action) !== 'act'
      && failureKindOf(verdict, pool) === 'process' && shouldCancel?.()) {
      const exitCode = verdict.meta?.exitCode;
      verdict = {
        ...verdict, cancelled: true, why: 'workflow cancellation requested',
        ...(exitCode != null ? {
          notes: [...(Array.isArray(verdict.notes) ? verdict.notes : []), {
            at: new Date(now()).toISOString(), kind: 'stopped-exit', text: `the worker ended with exit code ${exitCode} as it was stopped`,
          }],
        } : {}),
      };
    }
    const kind = failureKindOf(verdict, pool);
    // A provider-measured output cutoff on a file-writing step that produced
    // no file: the turn ended at the provider's output cap, not because the
    // work was impossible. The connector declares the signal
    // (eventStream.stopReason), watch records meta.stopReason, and only a
    // provider-reported session id makes a same-session continue possible.
    // The capture's source says who minted the id: a workflow-assigned uuid
    // names a session the provider never created, and resuming it would
    // spend the step's one retry on a guaranteed failure.
    const lengthCutoff = kind === 'not-produced' && noFileChanged
      && verdict.meta?.stopReason === 'length'
      && FILE_WRITING_LANES.has(action.lane ?? 'chore')
      && verdict.meta?.capture?.sessionSource === 'provider-stream'
      && Boolean(verdict.meta?.usage?.sessionId)
      && connector.conversation != null;
    // D5: failed checks are a gate failure and take the rule below; an act
    // step's failed checks still say why they go to the caller.
    if (kind === 'failed-evidence' && roleOf(action) === 'act' && !evidenceRun?.checkFault) {
      const suffix = ' · act steps are not retried';
      verdict = { ...verdict, why: evidenceFailureWhy(evidenceResults, { suffix }) ?? `${verdict.why ?? 'failed evidence'}${suffix}` };
    }
    // One dead upstream credential is ONE outage however many pool names front
    // it: the next attempt of THIS action must not walk from one pool name to
    // the next sibling on the same credential into the same failure, as it
    // did on 2026-09-11. prepare() keeps the group out of every later pick of
    // this dispatch, a refresh included (`deadGroups`).
    const deadGroup = kind === 'auth' ? upstreamGroupOf(pool) : null;
    if (deadGroup) deadGroups.add(deadGroup);
    // Later runs learn of it too: the pool and its credential group are held
    // out of their picks (auth-hold.js). A success clears the hold.
    // A refused login is held with the error hold instead (countProviderErrors).
    // D9: a read-only start ignores personal settings, so a sign-in or
    // provider kept only in a settings file is missing. The failure is named
    // for this step and never holds the pool for other work.
    const readOnlyAuth = kind === 'auth' && !verdict.ok && action.readOnly === true;
    if (readOnlyAuth) verdict = { ...verdict, readOnlySettings: true, why: `${verdict.why ?? 'sign-in failed'} · read-only mode ignores personal settings; a sign-in kept only there is missing (pool not held)` };
    if (kind === 'auth' && !verdict.ok && !verdict.loginRefused && !readOnlyAuth) holdSignIn(pool, true);
    else if (verdict.ok) holdSignIn(pool, false);
    // Every throttle cools the pool for other picks, an act step's and a
    // long named wait's included (throttle-cool.js); a usage limit never.
    const coolUntil = kind === 'throttle' && !verdict.ok ? coolPool(pool, verdict) : null;
    const holdStarted = readOnlyAuth ? null : countProviderErrors(pool, verdict, kind, errorTrial === 'won' ? errorTrialId : null);
    if (holdStarted) verdict = { ...verdict, why: `${verdict.why ?? kind} · no job goes to ${pool.name} until ${holdStarted.until}, then one trial` };
    if (verdict.ok) resetCoolLevel(pool);
    // A refusal at start: the provider refused the sign-in or the model before
    // the worker changed a file or made a tool call. It did no work, so the
    // pick is made again at once with the new fact applied, and the step's
    // one retry stays for a real failure. Only for an analyze, build or
    // chore step with a retry: never an act step (D32) or an outward one,
    // and never when the stream cannot be read (no proof of no work).
    const refusalAtStart = !verdict.ok && REFUSAL_KINDS.has(kind)
      && Number(maxMechanicalRetries) > 0
      && REFUSAL_LANES.has(action.lane ?? 'chore')
      && roleOf(action) !== 'act'
      && deliverableTypeOf(action.deliverable) !== 'outward'
      && snapshot.ok && snapshot.changedFiles.length === 0
      && streamShowsWork(streamFile, pool.name) === false;
    const refusedAtStart = refusalAtStart && refusalRepicks < MAX_REFUSAL_REPICKS;
    if (!verdict.ok && kind === 'model-not-in-plan') {
      // The plan record (watch.js) excludes the model for later dispatches;
      // the step lays it on every list it picks from, so the same pool may
      // run another model of the tier but never this one again.
      const refusedModel = verdict.planModel ?? record.model;
      if (refusedModel) {
        refusedModels.push({ pool: pool.name, model: refusedModel });
        allPools = withRefusedModels(allPools);
      }
    }
    if (!verdict.ok && kind === 'reasoning-refused') {
      // The rest of this step sends this pool+model only a level it listed,
      // or no flag when it listed none (resolveReasoningLevel refusedLevels).
      const listed = Array.isArray(verdict.supportedLevels) ? [...verdict.supportedLevels] : [];
      refusedLevels.set(refusedLevelsKey(pool.name, record.model), listed);
      // Kept on the attempt, so a kernel restart rebuilds the clamp from it.
      record.supportedLevels = [...listed];
    }
    // The pools that can take work now, read live once for what follows this
    // failure.
    let liveNow = null;
    // The failed pool's own cool-off never blocks its backoff.
    const pickableLive = () => (liveNow ??= prepare(allPools, { coolExempt: pool.name }));
    // One decision for a rate limit. A wait the provider named that is too
    // long to sit out is never slept: the caller is told when to try again. A
    // transient one backs off on the same pool, never counted, only while that
    // pool can still take the work; otherwise the caller, with that pool's
    // reason. A usage limit is never retried or moved here: the caller decides
    // (owner decision, 2026-09-25); the runtime may wait out a reset named within
    // its horizon (v2-runtime.js resetWaitTarget). An act step whose worker started
    // is not backed off either (D32).
    let limitsBackoffNow = false;
    if (!verdict.ok && kind !== 'cancelled') {
      namedReturn = longThrottleReturn(kind, verdict, toMs(workerFinishedAt) ?? now());
      backoffBlocked = null;
      const actStarted = roleOf(action) === 'act' && !workerNeverStarted(verdict);
      if (kind === 'throttle' && namedReturn == null && throttleRetries < MAX_THROTTLE_RETRIES && !actStarted) {
        // A cool-off running past MARKED_THROTTLE_MAX_WAIT_MS is not sat
        // out: the step goes to the caller, back at the cool-off's end.
        if (coolUntil != null && coolUntil - now() > MARKED_THROTTLE_MAX_WAIT_MS) {
          backoffBlocked = pool.name;
        } else if (!leftAfterProcessFailure.has(pool.name) && pickableLive().some((candidate) => candidate.name === pool.name)) {
          limitsBackoffNow = true;
        } else {
          backoffBlocked = pool.name;
        }
      }
    }
    // §2.1: what follows this failure, decided before the record is built so
    // the stored attempt never promises a retry that does not happen. Null
    // sends the step to the caller (D10).
    let next = null;
    // The `outside:` items of a failed gate attempt's report, when they
    // cancelled its retry.
    let blockers = [];
    // F23: a transient rate limit's short backoff on the same pool records
    // `quotaNext: 'wait'` on the attempt. A usage limit records none: it goes
    // to the caller.
    let quotaNext = null;
    if (!verdict.ok && kind !== 'cancelled') {
      const failureClass = failureClassOf(kind);
      const hasBudget = retriesStarted < retryBudget;
      if (deadGroup) {
        for (const candidate of allPools) {
          if (candidate.name !== pool.name && upstreamGroupOf(candidate) === deadGroup) {
            leftAfterProcessFailure.add(candidate.name);
            tried.add(candidate.name);
          }
        }
      }
      // The pools the next pick could take now (§2.1): the live untried
      // candidates, plus the pool that just failed unless the step left it
      // after a process failure. `others`, the sole-candidate rule and the
      // backoff read the same set (D2, D4).
      const pickableNow = pickableLive().filter((candidate) => (candidate.name === pool.name
        ? !leftAfterProcessFailure.has(candidate.name)
        : !tried.has(candidate.name)));
      const others = pickableNow.filter((candidate) => candidate.name !== pool.name);
      const soleCandidate = pickableNow.length === 1 && pickableNow[0].name === pool.name;
      // A refusal at start picks again among the pools free now: for a dead
      // sign-in, outside its credential group; for a model the plan does not
      // include, the same pool too (with another model of the tier); for a
      // refused reasoning level, the same pool too (with a level it listed).
      const refusalPicks = refusedAtStart
        ? pickableLive().filter((candidate) => (candidate.name === pool.name
          ? kind === 'model-not-in-plan' || kind === 'reasoning-refused'
          : !tried.has(candidate.name) && !leftAfterProcessFailure.has(candidate.name)))
        : [];
      if (refusalPicks.length) {
        next = { how: 'refused' };
      } else if (refusalAtStart && !refusedAtStart) {
        // Out of refusal re-picks: the caller, with each refused try listed.
        next = null;
      } else if (roleOf(action) === 'act' && !workerNeverStarted(verdict)) {
        // D32: once its worker started, an act step may have acted.
        next = null;
      } else if (kind === 'failed-evidence' && evidenceRun?.checkFault) {
        // E19: the worker cannot fix a check that could not run.
        next = null;
      } else if (hasBudget && OUTSIDE_SKIPS_RETRY.has(kind) && (blockers = readOutsideBlockers(files.outFile)).length) {
        // The worker's own report names a blocker outside what the step may
        // change: the same-pool retry could not fix it, so the step goes to
        // the caller now. It still fails; the report only cancels the retry.
        next = null;
        const suffix = ` · retry skipped: the worker reported a blocker outside this step: ${cutChars(hideKeys(blockers[0]), OUTSIDE_WHY_CHARS)}`;
        verdict = {
          ...verdict,
          why: (kind === 'failed-evidence' ? evidenceFailureWhy(evidenceResults, { suffix, cutSuffix: true }) : null)
            ?? `${verdict.why ?? kind}${suffix}`,
        };
      } else if (failureClass === 'process') {
        if (hasBudget && others.length) next = { how: 'other-pool' };
        // A plan without the model is never replayed on the same pool, like a
        // dead sign-in: the same model would be refused again.
        else if (kind === 'model-not-in-plan') next = null;
        else if (hasBudget && soleCandidate && kind !== 'auth') next = { how: 'same-pool', replay: true };
      } else if (failureClass === 'gate') {
        if (hasBudget && (kind === 'schema' || kind === 'bad-citation')) {
          if (typeof correctionTask === 'function') next = { how: 'same-pool', correction: true };
        } else if (hasBudget && lengthCutoff && !lengthContinued) {
          // The provider's own output cap ended a turn that changed no file.
          // One continue in the same provider session, on the same pool: the
          // conversation already holds the work, so a fresh session would
          // repeat the same long turn from nothing.
          lengthContinued = true;
          next = { how: 'same-pool', gate: true, fresh: false, continue: true };
          verdict = {
            ...verdict,
            why: `${verdict.why ?? kind} · a same-session continue is requested: the provider stopped at its output limit`,
            notes: [...(Array.isArray(verdict.notes) ? verdict.notes : []), {
              at: new Date(now()).toISOString(),
              kind: 'length-cutoff-continue',
              text: `the provider reported stopReason ${verdict.meta.stopReason} with no file changed; a same-session continue was requested for the step's one retry (session ${verdict.meta.usage.sessionId} on ${pool.name}); the retry's own record says whether it resumed`,
            }],
          };
        } else if (hasBudget && kind === 'not-produced' && FILE_WRITING_LANES.has(action.lane ?? 'chore')
          && noFileChanged) {
          // A build or chore step whose deliverable gate read "no file
          // changed" rarely changes one on a rerun (1 in 12 over
          // 2026-10-03..11-07): it goes to the caller now, like a reported
          // blocker. It still fails; only the automatic retry is skipped.
          // Every other not-produced (an empty report, declared paths missing
          // or not written) keeps the retry.
          next = null;
          verdict = { ...verdict, why: `${verdict.why ?? kind}${NOT_PRODUCED_SKIP_SUFFIX}` };
        } else if (hasBudget) {
          next = { how: 'same-pool', gate: true, fresh: kind === 'not-produced' };
        }
      } else if (limitsBackoffNow) {
        // The transient rate limit's backoff decided above.
        next = { how: 'wait', sameBackoff: true };
        quotaNext = 'wait';
      }
    }
    const willRecover = next != null;
    Object.assign(record, {
      finishedAt,
      // An attempt the dispatcher retries failed; `willRetry` says a retry
      // follows. It is recorded as failed (QA37: a retried check failure read
      // "interrupted"), unless a signal or a kernel stop cut it (kind
      // `interrupted`); older runs keep the "interrupted" label they were
      // written with. Nothing replays on the label: resume, handoff and retry
      // counting read willRetry, retryOf and failureKind, and treat failed
      // and interrupted alike.
      status: verdict.ok
        ? 'succeeded'
        : kind === 'cancelled'
          ? 'cancelled'
          : willRecover && kind === 'interrupted'
            ? 'interrupted'
            : 'failed',
      failureKind: kind,
      why: verdict.why ?? null,
      // The end of the cool-off this throttle wrote or extended (throttle-cool.js).
      ...(coolUntil != null ? { coolUntil: new Date(coolUntil).toISOString() } : {}),
      usage: clone(verdict.meta?.usage ?? null),
      wallSec: verdict.meta?.wallSec ?? null,
      willRetry: willRecover,
      ...(next?.how === 'refused' ? { refusedAtStart: true } : {}),
      ...(quotaNext ? { quotaNext } : {}),
      outputFile: files.outFile,
      ...(outputBytes != null ? { outputBytes } : {}),
      ...(deliverableFact ? { deliverable: deliverableFact } : {}),
      // Only when the checks ran (E15): absence is the exact fact.
      ...(evidenceResults ? { evidenceResults: clone(evidenceResults) } : {}),
      ...(streamFile ? { streamFile } : {}),
      // The path list itself (at most 200; the count stays complete): the
      // repair loop's carry-forward rule and the durable handoff read it.
      ...(snapshot.ok ? { diffFile: files.diffFile, changedFileCount: snapshot.changedFiles.length, changedFiles: snapshot.changedFiles.slice(0, 200) } : {}),
      lastResponse: lastEvents.at(-1)?.summary ?? null,
      ...(verdict.outputTruncated === true ? {
        outputTruncated: true,
        ...(verdict.outputSource ? { outputSource: verdict.outputSource } : {}),
      } : {}),
      ...(Array.isArray(verdict.notes) && verdict.notes.length ? { notes: clone(verdict.notes) } : {}),
      ...(!next && blockers.length ? { outsideBlockers: blockers } : {}),
      ...(kind === 'stalled'
        ? {
          stalled: true, partialOutput: files.outFile,
          // The limit that stopped it: silence, no file change, or no new ground.
          ...(verdict?.meta?.stalledBy === 'no-progress'
            ? { stalledBy: 'no-progress', noProgressSec }
            : verdict?.meta?.stalledBy === 'no-new-ground'
              ? { stalledBy: 'no-new-ground', noNewGroundSec }
              : { stalledBy: 'silence', silentSec: attemptSilenceSec }),
        }
        : {}),
    });
    // The provider's own session id (when its stream/transcript reports one)
    // is the durable lookup key. Conversation-capable connectors already have
    // a generated session record; update that record in place so reprice can
    // resolve the same provider session without guessing by time window.
    const measuredSessionId = verdict.meta?.usage?.sessionId ?? null;
    if (measuredSessionId && record.session) {
      record.session.sessionId = measuredSessionId;
    }
    // A schema-invalid answer still completed a real provider turn. Resume
    // that same physical conversation for the bounded correction instead of
    // opening a second session and losing the model's immediate context.
    // A failed check follows a finished worker turn too: its retry continues
    // that conversation with the check output attached.
    // A connector whose provider picks the session id (no `{sessionId}` in its
    // newArgs: opencode) resumes only for a length-cutoff continue, which
    // checked the id was provider-measured; its other retries start fresh as
    // before the cutoff change (Opus re-check, 2026-11-28).
    // Only a connector that starts without an id and resumes by one counts:
    // a follow-up-only connector (codex, agy: no newArgs, no resumeArgs)
    // keeps the old rule (Opus final check 26knws).
    const conversation = connector.conversation ?? {};
    const providerPicksId = Array.isArray(conversation.newArgs)
      && !conversation.newArgs.some((arg) => String(arg).includes('{sessionId}'))
      && (conversation.resumeArgs ?? []).some((arg) => String(arg).includes('{sessionId}'));
    const sessionEstablished = providerPicksId
      ? lengthCutoff
      : verdict.ok || kind === 'schema' || kind === 'bad-citation' || kind === 'semantic' || kind === 'failed-evidence';
    if (session && sessionEstablished) {
      record.session.lastUsedAt = finishedAt;
      currentSession = clone(record.session);
    } else if (session && providerPicksId) {
      // The cutoff's session serves its one continue only: any later retry
      // on the pool (a throttle wait, a check retry) starts fresh.
      currentSession = null;
    }
    last = verdict;
    appendDecision(bullswarmDir, {
      ts: finishedAt, lane: action.lane ?? 'chore', picked: pool.name,
      ok: verdict.ok, failureKind: verdict.ok ? null : kind, why: verdict.why ?? null,
      wallSec: verdict.meta?.wallSec ?? null, model: record.model,
      reasoning: clone(reasoning),
      usage: verdict.meta?.usage ?? null, routing: record.routing,
      forecast: record.routing.forecast,
      outFile: files.outFile, source: 'workflow-v2', actionId: action.id,
      ...(deliverableFact?.outsideCwd?.length ? { changedOutsideCwd: deliverableFact.outsideCwd.length } : {}),
    }, { updateCoreState });
    onAttempt?.('finished', clone(record), verdict);
    if (verdict.ok) {
      return {
        ok: true, status: 'succeeded', attempts, verdict, session: currentSession,
        ...(checkByProducts.size ? { checkByProducts: [...checkByProducts].sort() } : {}),
      };
    }
    if (kind === 'cancelled') return { ok: false, status: 'cancelled', failureKind: kind, attempts, verdict };
    // D10: a failure that will not be retried goes to the caller; the
    // dispatcher never walks on to another pool by itself.
    if (!next) break;
    pendingRetry = { attempt: `${action.id}-${ordinal}`, pool: pool.name, how: next.how, ...(next.continue ? { continue: true } : {}) };
    promisedRecord = record;
    if (next.how === 'refused') {
      // The refused try did no work: the next pick gets the same task, no
      // handoff, and the step's retry budget is untouched.
      refusalRepicks += 1;
      if (kind === 'model-not-in-plan' || kind === 'reasoning-refused') tried.delete(pool.name);
      else leftAfterProcessFailure.add(pool.name);
      fallbackWhy = `picked again: ${pool.name} refused at start (${REFUSAL_TEXT[kind]})`;
      continue;
    }
    // A task-caused failure on a model its connector can escalate retries on
    // the stronger model, in a fresh session (escalation.js).
    const upgrade = escalationFor({
      connector, model: record.model ?? model, kind, evidenceResults,
      checkFault: evidenceRun?.checkFault === true, callerModel, escalated,
      outsideBlocked: readOutsideBlockers(files.outFile).length > 0,
    });
    if (upgrade) {
      escalated = true;
      preferredModel = upgrade;
      currentSession = null;
      const note = escalationNote(record.model ?? model, upgrade, kind);
      fallbackWhy = fallbackWhy ? `${fallbackWhy} · ${note}` : note;
    }
    if (failureClassOf(kind) === 'process' && !next.replay) leftAfterProcessFailure.add(pool.name);
    if (next.correction) {
      // `schema`: today's same-conversation correction, now the step's one
      // retry, forced onto the same pool.
      nextTask = correctionTask(verdict, { originalTask: baseTaskText, attempt: ordinal });
      gatePin = pool.name;
      forceRefresh = true;
      continue;
    }
    const block = formatHandoff({
      pool: pool.name,
      model: record.model,
      startedAt,
      finishedAt,
      failureKind: kind,
      why: verdict.why ?? null,
      diffStatText: snapshot.statText,
      diffFile: snapshot.ok ? files.diffFile : null,
      changedFiles: snapshot.changedFiles,
      outputFile: files.outFile,
      partialOutput: kind === 'stalled' ? files.outFile : null,
      outputBytes,
      streamFile,
      hasEventStream: connector.eventStream != null,
      lastEvents,
      ...(evidenceResults ? { evidenceResults: clone(evidenceResults) } : {}),
      // §2.3: the gate retry's extra line.
      ...(next.gate ? { gate: true } : {}),
    });
    nextTask = `${baseTaskText}\n\n${block}`;
    priorHandoff = {
      from: `${action.id}-${ordinal}`,
      bytes: Buffer.byteLength(block, 'utf8'),
    };
    if (next.gate) {
      // D5: the same pool, forced, after a live look at whether it can
      // still take work. `not-produced` that keeps its retry (an empty
      // report, a declared path missing or not written) starts a fresh session (D7).
      gatePin = pool.name;
      forceRefresh = true;
      if (next.fresh) currentSession = null;
    } else if (next.replay) {
      replayPool = pool;
    } else if (next.sameBackoff) {
      throttleRetries += 1;
      replayPool = pool;
      // The short backoff is the floor; the pool's cool-off end (read fresh:
      // another step may have extended it) plus a 0-15 s spread wins when
      // later. Waiting out a cool-off is not a retry (throttleRetries counts
      // only this step's own throttled attempts).
      const own = throttleBackoffMs(throttleRetries, { waitMs: verdict.throttleWaitMs, jitter: random() });
      let coolEnd = coolUntil;
      try { coolEnd = toMs(loadCoreState(bullswarmDir)?.pools?.[pool.name]?.throttleCool?.until) ?? coolUntil; } catch { /* the written end stands */ }
      const coolWait = coolEnd == null ? 0 : coolEnd - now() + Math.floor(random() * COOL_STEP_JITTER_MS);
      await backoff(Math.max(own, coolWait));
    } else if (kind === 'stalled') {
      fallbackWhy = verdict?.meta?.stalledBy === 'no-progress'
        ? `fallback from ${pool.name} after no file change for ${Math.round(noProgressSec)}s`
        : verdict?.meta?.stalledBy === 'no-new-ground'
          ? `fallback from ${pool.name} after no new file or command for ${Math.round(noNewGroundSec)}s`
          : `fallback from ${pool.name} after stall ${Math.round(attemptSilenceSec)}s`;
    }
  }

  // The step fails now rather than waiting for a pool: a run never sits open
  // on quota. The failure names each capable pool's reason (a usage limit, a
  // window at its limit, nearly spent, a process failure here) and when it is
  // back, takes a spent usage window as quota, and says why a promised retry
  // or a backoff did not happen.
  const lane = action.lane ?? 'chore';
  // A pool with a window at its limit is still capable: it comes back at
  // that window's reset, so the reason is the limit, never a missing tier
  // (§2.1). A pool off the step's lane is not capable there.
  const onLane = (pool) => servesLane(pool, lane);
  const capable = preparePools(withLiveCools(allPools, now()), action, effort, {
    preferredModel, pinSource: pinSourceNow(), strictPool, now: now(), routeFilter, ignoreBurstGate: true,
  }).filter((pool) => !failedProbes.has(pool.name) && onLane(pool));
  const endAt = now();
  const lastKind = last ? failureKindOf(last, lastPool) : null;
  // The failed pool's own reset, when its usage window is spent and the
  // reset is known (quota.js Q6).
  const lastReset = lastKind === 'quota' && lastPool
    ? toMs(last.retryAfter) ?? toMs(last.usageLimit?.until)
    : null;
  const draining = drainingAt(capable, endAt);
  // Reserves read the projection with in-flight work, as the router does.
  const viewedCapable = new Map(attachForecast(capable.map((pool) => ({ ...pool })), bullswarmDir, { now: endAt, decisionLog: coreDecisionLog() })
    .map((pool) => [pool.name, pool]));
  // Each capable pool that cannot take the step now, as {pool, text, limit
  // (a usage limit), back (when it is back)}: a
  // spent window (known reset or not), a metered window at its limit and a
  // nearly spent window keep the pool out, even when their return is unknown.
  const held = [];
  for (const pool of capable) {
    const parts = [];
    if (pool.name === lastPool?.name && lastKind === 'quota') {
      if (lastReset == null) parts.push(['out of quota', null, true]);
      else if (lastReset > endAt) parts.push(['out of quota', lastReset, true]);
    }
    const signIn = signInPart(pool, endAt);
    if (signIn) parts.push(signIn);
    const spent = spentWindowPart(pool, endAt);
    if (spent) parts.push(spent);
    const limited = operatorLimitPart(viewedCapable.get(pool.name) ?? pool, endAt, holdPinsHere);
    if (limited) parts.push(limited);
    if (draining.has(pool.name)) parts.push(drainingPart(draining.get(pool.name)));
    // A rate-limit cool-off (throttle-cool.js) is a reason only when no usage
    // limit holds the pool (that outranks a minute's cool-off, known end or
    // not); a pinned pool is dispatched through it.
    const cool = pool.name === strictPool || parts.some((part) => part[2]) ? null : coolPart(pool, endAt);
    if (cool) parts.push(cool);
    const errorHeld = errorHoldPart(pool, endAt);
    if (errorHeld) parts.push(errorHeld);
    if (!parts.length) {
      // A pool the step left after a process failure cannot take its retry.
      if (leftAfterProcessFailure.has(pool.name)) held.push({ pool: pool.name, text: `${pool.name} already failed on this step`, limit: false, back: null });
      continue;
    }
    held.push(heldEntry(pool.name, parts));
  }
  // No capable pool can take the step now: the earliest known return among
  // them (a pool whose return is unknown is skipped).
  const known = held.map((entry) => entry.back).filter((ms) => ms != null);
  const comesBack = capable.length && held.length === capable.length && known.length ? Math.min(...known) : null;
  // The pool a backoff could not be taken or replayed on: its usage limit
  // makes the step's failure quota, and its return is when to try again.
  const blocked = backoffBlocked ? held.find((entry) => entry.pool === backoffBlocked) ?? null : null;
  // A pool closed with cap 0 left the pick before the router saw the rest:
  // the refusal names it first, so the caller sees the pool it may have meant.
  // Only after the return times: a closed pool does not come back by itself.
  const capsAtEnd = readCaps(bullswarmDir);
  held.splice(0, held.length, ...closedFirst(capable, capsAtEnd.pools, held));
  const returnAt = lastReset ?? namedReturn ?? blocked?.back ?? comesBack;
  const retryAfter = returnAt == null ? null : new Date(returnAt).toISOString();
  // No attempt: a usage limit on every capable pool reads as quota.
  const failureKind = last ? (blocked?.limit ? 'quota' : lastKind) : noPoolFailureKind(capable.length, held);
  // A promised retry, or a backoff, that no pool could take keeps the
  // attempt's failure and says why nothing ran after it.
  let noRetry = null;
  if (last && (backoffBlocked || promisedRecord?.willRetry)) {
    const texts = held.map((entry) => entry.text);
    if (backoffBlocked && !blocked) texts.unshift(`${backoffBlocked} cannot take work now`);
    if (escalated && !callerModel) {
      texts.unshift(`the escalated retry needs ${preferredModel}: ${modelPinWhy(allPools, preferredModel) ?? 'no pool can run it now'}`);
    }
    noRetry = ` · no retry: ${texts.length ? texts.join('; ') : 'no pool can take it now'}`;
  }
  // An attempt that promised a retry no pool could take is corrected (the
  // step goes to the caller); it adds no usage and settles nothing.
  if (promisedRecord?.willRetry) {
    Object.assign(promisedRecord, {
      status: 'failed', willRetry: false, ...(noRetry ? { why: `${promisedRecord.why ?? promisedRecord.failureKind}${noRetry}` } : {}),
    });
    onAttempt?.('corrected', clone(promisedRecord));
    promisedRecord = null;
  }
  const offTier = capable.length ? [] : tierOffReasons(allPools, action, effort, {
    preferredModel, pinSource: pinSourceNow(), strictPool, routeFilter, now: endAt,
  }, (pool) => !failedProbes.has(pool.name) && onLane(pool));
  const offLane = capable.length || strictPool ? [] : preparePools(withLiveCools(allPools, endAt), action, effort, {
    preferredModel, pinSource: pinSourceNow(), strictPool, now: endAt, routeFilter, ignoreBurstGate: true,
  }).filter((pool) => !failedProbes.has(pool.name) && !onLane(pool)).map((pool) => offLaneText(pool, lane));
  let why = noPoolWhy({ capableCount: capable.length, held, failureKind, strictPool, lane, effort, offTier, offLane });
  // Capable pools the router refused that no hold explains: name them with
  // the router's own reason, after any held pools.
  const heldNames = new Set(held.map((entry) => entry.pool));
  const notPicked = routerRefusal?.why
    ? capable.filter((pool) => !heldNames.has(pool.name) && routerRefusal.pools.includes(pool.name)).map((pool) => pool.name)
    : [];
  if (notPicked.length) {
    const note = `${notPicked.join(', ')} not picked: ${routerRefusal.why}`;
    why = held.length ? `${why}; ${note}` : `no pool free: ${note}`;
  }
  // A pinned pool that does not serve the step's lane (its connector's lanes,
  // or `strategy set-lanes`) says so, and how to clear an override.
  const pinnedPool = strictPool ? allPools.find((pool) => pool.name === strictPool && pool.enabled !== false) : null;
  if (!capable.length && pinnedPool && !servesLane(pinnedPool, lane)) {
    why = `no eligible pool: the pinned pool ${offLaneText(pinnedPool, lane)}`;
  }
  // A step no pool took records what ruled each enabled pool out, so its
  // result says why without re-deriving the pick (QA37).
  const ruledOut = last ? null : noPoolCandidates(allPools, action, effort, {
    lane, strictPool, preferredModel, pinSource: pinSourceNow(), routeFilter, failedProbes, onLane, held, now: endAt, ignoreBurstGate: true,
    closed: new Set(capable.filter((pool) => capsAtEnd.pools[pool.name] === 0).map((pool) => pool.name)),
    notPicked: notPicked.length ? { pools: notPicked, why: routerRefusal.why } : null,
  });
  const routeOffLane = !capable.length && routeFilter && !pinnedPool ? routeOffLaneTexts(allPools, routeFilter, lane) : [];
  if (routeOffLane.length) {
    // The route keeps only pools off the step's lane: name each and who set its lanes.
    why = routeUnavailableWhy(routeFilter, { lane, effort, offLane: routeOffLane });
  } else if (!capable.length && routeFilter) {
    // §2.4: the route, not the tier or the pin, emptied the capable set.
    const unrouted = preparePools(allPools, action, effort, {
      preferredModel, pinSource: pinSourceNow(), strictPool, now: now(), ignoreBurstGate: true,
    }).filter((pool) => !failedProbes.has(pool.name) && onLane(pool));
    if (unrouted.length) {
      const withoutIndependence = { ...routeFilter, independentProviders: [] };
      const sharedProvider = (routeFilter.independentProviders ?? []).length > 0
        && unrouted.some((pool) => poolPassesRoute(pool, withoutIndependence));
      const independent = new Set(routeFilter.independentProviders ?? []);
      const others = (ruledOut ?? []).filter((entry) => !independent.has(entry.provider) && entry.inRoute && entry.onLane);
      why = routeUnavailableWhy(routeFilter, { lane, effort, sharedProvider, others, offTier });
    }
  }
  // A model no enabled pool can run is the reason before any other, as
  // `run --dry-run` says it (review p4puw2 on #162). Launch refuses such a
  // pin; this is reached when the pools changed after.
  const pinWhy = !capable.length && !(escalated && !callerModel) ? modelPinWhy(allPools, preferredModel) : null;
  if (pinWhy) why = pinWhy;
  return {
    ok: false,
    status: 'failed',
    failureKind,
    // A return time for any failure: it is set only when trying again then
    // is the real next step.
    ...(retryAfter ? { retryAfter } : {}),
    attempts,
    verdict: last
      ? noRetry ? { ...last, why: `${last.why ?? lastKind}${noRetry}` } : last
      : { ok: false, why, meta: { exitCode: null } },
    ...(ruledOut ? { routeWhy: why, routeCandidates: ruledOut.map(({ pool, provider, excluded }) => ({ pool, provider, excluded })) } : {}),
  };
}

export { classifyFailure as classifyV2DispatchFailure, tierOffReasons as tierOffV2DispatchReasons, preparePools as prepareV2DispatchPools, selectedModel as selectedV2DispatchModel };
