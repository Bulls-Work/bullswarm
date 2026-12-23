// Workflow verbs that act on one part of a v3 run (0.37.0, design section 5):
// `workflow continue`, `workflow add` and `workflow wait`.
//
// `workflow continue <run> <gate-or-loop> [--rounds N]` passes a waiting gate,
// or gives an out-of-rounds loop N more rounds (without --rounds the steps
// behind the loop run, and it is recorded as continued, condition not met). It writes a durable intent next to the run. A live
// kernel applies it on its next pass; with no live kernel this command applies
// it under the run's lease, sets the lifecycle back to running itself, and
// relaunches the kernel detached, as `plan revise` does.
//
// `workflow add <run> --steps part.json | --from-answer <step>` appends a v3
// fragment {steps, gates?, loops?} through the revision path in its
// append-only mode (revision-v3.js): nothing the run has changes. A finished
// run reopens and its kernel is relaunched, as `plan revise` does.
//
// `workflow wait <run> <id...>` reads state.json until every named step, gate
// or loop is finished, failed, blocked or waiting, then prints each one's
// status, facts and checked answer. It changes nothing.

import { V2_TERMINAL_STATUSES } from './status.js';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { writeJsonAtomic } from '../lib/fsjson.js';
import { glyphs } from '../lib/glyphs.js';
import { usageLine } from '../help.js';
import { reportUsageError } from '../lib/json-usage-error.js';
import {
  CONTINUE_MAX_ROUNDS, CONTINUED_MARK, applyContinueOffline, isUnmetEnd, lastFixText, continueRefusal, continuedLoopText, dryLoopText, loopOutcome, loopOutcomes, parkedWaitingFor, readContinueIntents, requestContinue,
} from './gates-loops.js';
import { isProgramV3 } from './program-v3.js';
import { waitsOnFinishedLine, waitsOnFinishedSteps } from './add-dead-waits.js';
import { showsCancelled } from './control-nodes.js';
import { appendedProgramV3, blocksIssues, fragmentShapeIssues } from './revision-v3.js';
import { isProgramV3Run, readRunFeatures, runFeatureFlags } from './run-features.js';
import { isLegacyRunDir, resolveRunId, v2RunnerLiveness, runStartingFacts, startingRunLine } from './short-id.js';
import { drivableRunRefusal, goalCwdIssue, viewOnlyRunLine } from './cli-run-lookup.js';
import { createRevisionRequest, exportV2Plan, planV2Revision } from './v2-revision.js';
import { workspacePathIssues } from './v2-planner.js';
import { acquireKernelLease } from './v2-process.js';
import { reviseV2Program } from './run-control.js';
import { deserializeV2DurableState, serializeV2DurableState } from './v2-state.js';
import { invalidStateRefusal } from './invalid-state.js';
import { formatDuration } from './format-duration.js';
import { isResetHeld } from './reset-wait.js';
import { runGoneCheck } from './run-gone.js';
import { terminalText } from '../lib/terminal-text.js';

function readState(runDir) {
  return deserializeV2DurableState(readFileSync(join(runDir, 'state.json'), 'utf8'));
}

function tryLease(runDir) {
  try { return acquireKernelLease(runDir); } catch { return null; }
}

// 0.38.0 (D1): continue and add drive a run, so a run without the
// programFormat 3 marker (v2, stage 1/2/3, legacy) is view-only. The check
// reads only the marker and the name resolveRunId found, before the state
// validator, so an older run's state is never read or changed.
function viewOnlyRefusal(resolved, status) {
  // A run still starting has no state to drive yet: say so, never view-only.
  const starting = runStartingFacts(resolved.runDir);
  if (starting) {
    return {
      code: 2, status, starting: true, why: startingRunLine(resolved, starting),
      runId: resolved.runId, shortId: resolved.shortId ?? null,
    };
  }
  if (!isLegacyRunDir(resolved.runDir) && isProgramV3Run(readRunFeatures(resolved.runDir))) return null;
  return {
    code: 2, status, viewOnly: true, why: viewOnlyRunLine(resolved.shortId ?? resolved.runId),
    runId: resolved.runId, shortId: resolved.shortId ?? null,
  };
}

/** Parse --rounds: a whole number from 1 to 5, or null when absent. Throws with the usage message. */
export function parseContinueRounds(value) {
  if (value === undefined) return null;
  const text = String(value);
  const rounds = /^\d+$/.test(text) ? Number(text) : NaN;
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > CONTINUE_MAX_ROUNDS) {
    throw new Error(`--rounds must be a whole number from 1 to ${CONTINUE_MAX_ROUNDS}`);
  }
  return rounds;
}

/**
 * Continue one waiting gate or loop. Resolves {code, status, ...}: status
 * `applied` (appliedBy offline|kernel), `queued` (a live kernel has not taken
 * it within waitMs), or `refused` with `why`. `relaunch(runId)` starts the
 * kernel again after an offline apply.
 */
export async function continueV2Run({
  bullswarmDir, token, nodeId, rounds = null,
  waitMs = 120_000, pollMs = 250, now = () => new Date().toISOString(), relaunch = null,
} = {}) {
  const resolved = resolveRunId(bullswarmDir, token);
  if (!resolved) return { code: 1, status: 'refused', why: `no run found for "${token}"` };
  const viewOnly = viewOnlyRefusal(resolved, 'refused');
  if (viewOnly) return { ...viewOnly, node: nodeId, rounds };
  const { runDir } = resolved;
  let state;
  try { state = readState(runDir); } catch (err) { return { code: 1, status: 'refused', why: `cannot read the run state: ${err.message}` }; }
  const base = { runId: state.runId, shortId: state.shortId ?? null, node: nodeId, rounds };
  const id = state.shortId ?? state.runId;
  const refusal = continueRefusal(state, nodeId, rounds);
  if (refusal) return { code: /^--rounds/.test(refusal) ? 2 : 1, status: 'refused', why: refusal, ...base };
  if (V2_TERMINAL_STATUSES.has(state.lifecycle.status)) {
    return { code: 1, status: 'refused', why: `the run is ${state.lifecycle.status}; start a new run or reopen it with bullswarm workflow resume ${id}`, ...base };
  }
  // Checked before the intent is written, as add does: applied offline, the
  // continue sets the run running, and a kernel cannot relaunch in a removed cwd.
  const cwdIssue = goalCwdIssue(runDir, id);
  if (cwdIssue) return { code: 1, status: 'refused', why: `${cwdIssue}; nothing was continued (restore it, or stop the run with bullswarm workflow cancel ${id})`, ...base };
  const intent = requestContinue(runDir, { nodeId, rounds, source: 'cli', now });
  const features = runFeatureFlags(readRunFeatures(runDir));
  const settledByKernel = () => {
    const current = readContinueIntents(runDir).find((entry) => entry.id === intent.id);
    if (!current?.appliedAt) return null;
    return current.refused
      ? { code: 1, status: 'refused', why: current.refused, appliedBy: 'kernel', ...base }
      : { code: 0, status: 'applied', appliedBy: 'kernel', ...base };
  };
  const applyOffline = () => {
    const lease = tryLease(runDir);
    if (!lease) return null;
    try {
      const settled = settledByKernel();
      if (settled) return settled;
      const current = readState(runDir);
      const outcome = applyContinueOffline(current, intent, { runDir, at: now(), features });
      serializeV2DurableState(current);
      writeJsonAtomic(join(runDir, 'state.json'), current);
      if (!outcome.applied) return { code: 1, status: 'refused', why: outcome.why, ...base };
      return { code: 0, status: 'applied', appliedBy: 'offline', lifecycle: current.lifecycle.status, ...base };
    } finally { lease.release(); }
  };
  let result = applyOffline();
  const deadline = Date.now() + Math.max(0, waitMs);
  while (!result) {
    result = settledByKernel() ?? applyOffline();
    if (result) break;
    if (Date.now() >= deadline) return { code: 0, status: 'queued', appliedBy: null, ...base };
    await new Promise((done) => setTimeout(done, pollMs));
  }
  const line = continuedLine(bullswarmDir, { ...result, runId: state.runId });
  if (line) result.line = line;
  if (result.status === 'applied' && result.appliedBy === 'offline' && result.lifecycle === 'running' && typeof relaunch === 'function') {
    try { result.relaunch = await relaunch(state.runId); }
    catch (err) { return { ...result, code: 1, why: `continue applied but the kernel did not relaunch: ${err.message}` }; }
  }
  return result;
}

function describe(result, type) {
  if (result.rounds != null) return `loop ${result.node} gets ${result.rounds} more round${result.rounds === 1 ? '' : 's'}`;
  return `${type ?? 'node'} ${result.node} passed`;
}

// A loop continued with no more rounds never met its condition: the line
// says so rather than "passed" (QA37).
function continuedLine(bullswarmDir, result) {
  if (result.status !== 'applied' || result.rounds != null) return null;
  let record = null;
  try { record = (readState(resolveRunId(bullswarmDir, result.runId).runDir).controlNodes ?? []).find((entry) => entry.id === result.node) ?? null; } catch { record = null; }
  if (record?.type !== 'loop' || loopOutcome(record) !== 'continued-unmet') return null;
  return `${CONTINUED_MARK} ${continuedLoopText(record.id, record.round, record.maxRounds)}`;
}

/** `bullswarm workflow continue <runId> <gate-or-loop> [--rounds N] [--wait s] [--json]`. */
export async function wfContinue(opts, { bullswarmDir, ensureHome, helpText, flagErrors, launchDetachedResume }) {
  const path = ['workflow', 'continue'];
  if (opts.help) { console.log(helpText(path)); return 0; }
  const flagExit = flagErrors(opts, path);
  if (flagExit !== null) return flagExit;
  const [token, nodeId] = opts.rest;
  if (!token || !nodeId || opts.rest.length > 2) { console.error(`usage: ${usageLine(path)}`); reportUsageError({ message: 'missing or invalid arguments', usage: usageLine(path) }); return 2; }
  let rounds;
  try { rounds = parseContinueRounds(opts.rounds); } catch (err) { console.error(`✗ ${err.message}`); reportUsageError({ message: err.message, usage: usageLine(path) }); return 2; }
  const waitSec = opts.wait === undefined ? 120 : Number(opts.wait);
  if (!Number.isFinite(waitSec) || waitSec < 0) { console.error('✗ --wait must be a non-negative number of seconds'); reportUsageError({ message: '--wait must be a non-negative number of seconds', usage: usageLine(path) }); return 2; }
  ensureHome?.();
  const viewOnly = drivableRunRefusal(token, opts, 'continue');
  if (viewOnly !== null) return viewOnly;
  const invalid = invalidStateRefusal(bullswarmDir, token, 'continue');
  if (invalid !== null) return invalid;
  const resolved = resolveRunId(bullswarmDir, token);
  let type = null;
  try { type = resolved ? readState(resolved.runDir).program?.control?.gates?.some((gate) => gate.id === nodeId) ? 'gate' : 'loop' : null; } catch { type = null; }
  const relaunch = async (runId) => {
    const doc = JSON.parse(readFileSync(join(bullswarmDir, 'workflows', runId, 'goal.json'), 'utf8'));
    return launchDetachedResume(doc, runId, opts);
  };
  const result = await continueV2Run({ bullswarmDir, token, nodeId, rounds, waitMs: waitSec * 1000, relaunch });
  const { code, ...payload } = result;
  if (opts.json) console.log(JSON.stringify({ action: 'workflow-continue', ...payload }, null, 2));
  if (result.status === 'refused') {
    if (!opts.json) console.error(`✗ ${result.why}`);
    return code;
  }
  if (opts.json) return code;
  const id = result.shortId ?? result.runId;
  if (result.status === 'queued') {
    console.log(`✓ continue ${nodeId} queued for ${id}; its running kernel applies it at its next check`);
  } else if (result.appliedBy === 'kernel') {
    console.log(result.line ? `${result.line} · ${id} (applied by its running kernel)` : `✓ ${describe(result, type)} in ${id} (applied by its running kernel)`);
  } else {
    console.log(result.line ? `${result.line} · ${id}${result.relaunch ? '; kernel relaunched' : ''}` : `✓ ${describe(result, type)} in ${id}${result.relaunch ? '; kernel relaunched' : ''}`);
    if (result.why) console.error(`✗ ${result.why}`);
  }
  console.log(`  watch    bullswarm workflow watch ${id} --until trouble`);
  return code;
}

// --- workflow add --------------------------------------------------------------

function readFragmentFile(path) {
  let raw;
  try { raw = readFileSync(resolve(path), 'utf8'); }
  catch (err) { throw new Error(`cannot read the steps file ${path}: ${err.message}`); }
  try { return JSON.parse(raw); }
  catch (err) { throw new Error(`the steps file ${path} is not valid JSON: ${err.message}`); }
}

/**
 * The fragment a `--from-answer <step>` names: that step's current checked
 * answer, or {refusal}. The answer is then checked like a file fragment.
 */
export function fragmentFromAnswer(state, stepId) {
  const id = state.shortId ?? state.runId;
  const definition = state.program.actions.find((action) => action.id === stepId);
  const runtime = state.actions.find((action) => action.id === stepId);
  if (!definition || !runtime || runtime.status === 'removed') return { refusal: `run ${id} has no step "${stepId}"` };
  if (definition.answer === undefined) return { refusal: `step ${stepId} declares no answer; --from-answer reads a step's checked answer` };
  if (!runtime.answer) {
    return { refusal: `step ${stepId} has no checked answer yet (it is ${runtime.status}); bullswarm workflow wait ${id} ${stepId} shows it once it has one` };
  }
  return { fragment: JSON.parse(JSON.stringify(runtime.answer.value)) };
}

/**
 * Append a v3 fragment to a run. Resolves {code, status: applied|queued|
 * rejected|error, ...}. `routeIssues(actions, doc, state)` checks the routes
 * of the added steps against today's pools; `relaunch(runId)` starts the
 * kernel after an offline apply.
 */
export async function addV3Steps({
  bullswarmDir, token, fragment = null, fromAnswer = null, summary = null,
  routeIssues = () => [], waitMs = 120_000, pollMs = 250, now = () => new Date().toISOString(), relaunch = null,
} = {}) {
  const resolved = resolveRunId(bullswarmDir, token);
  if (!resolved) return { code: 1, status: 'error', why: `no run found for "${token}"` };
  const viewOnly = viewOnlyRefusal(resolved, 'error');
  if (viewOnly) return viewOnly;
  let state;
  try { state = readState(resolved.runDir); } catch (err) { return { code: 1, status: 'error', why: `cannot read the run state: ${err.message}` }; }
  const id = state.shortId ?? state.runId;
  const base = { runId: state.runId, shortId: state.shortId ?? null };
  if (!isProgramV3(state.program)) {
    return { code: 2, status: 'error', viewOnly: true, why: viewOnlyRunLine(id), ...base };
  }
  let source = fragment;
  if (fromAnswer) {
    const read = fragmentFromAnswer(state, fromAnswer);
    if (read.refusal) return { code: 1, status: 'error', why: read.refusal, ...base };
    source = read.fragment;
  }
  const shape = fragmentShapeIssues(source);
  if (!shape.length) shape.push(...blocksIssues(state, source));
  if (shape.length) return { code: 2, status: 'rejected', issues: shape, ...base, ...(fromAnswer ? { fromAnswer } : {}) };
  let doc;
  try { doc = JSON.parse(readFileSync(join(resolved.runDir, 'goal.json'), 'utf8')); }
  catch (err) { return { code: 1, status: 'error', why: `cannot read the durable goal for ${id}: ${err.message}`, ...base }; }
  const cwd = doc?.intent?.cwd;
  if (typeof cwd !== 'string' || !existsSync(cwd) || !statSync(cwd).isDirectory()) {
    return { code: 1, status: 'error', why: `goal cwd is not an existing directory: ${cwd ?? '(missing)'}; nothing was added`, ...base };
  }
  const live = exportV2Plan(state).program.actions;
  const names = (list) => (Array.isArray(list) ? list : []).map((item) => item?.id).filter((item) => typeof item === 'string');
  // The existing steps the fragment's blocks make wait, each with what it now also waits for.
  const waits = [];
  for (const [key, targets] of Object.entries(source.blocks ?? {})) {
    for (const stepId of targets) {
      const entry = waits.find((item) => item.step === stepId);
      if (entry) entry.waitsFor.push(key); else waits.push({ step: stepId, waitsFor: [key] });
    }
  }
  const waitText = waits.map((entry) => `; ${entry.step} waits for ${entry.waitsFor.join(', ')}`).join('');
  const body = {
    summary: summary ?? `add ${[...names(source.steps), ...names(source.gates), ...names(source.loops)].join(', ')}${fromAnswer ? ` from the answer of ${fromAnswer}` : ''}${waitText}`,
    baseRevision: state.program.revision,
    program: appendedProgramV3(state, live, source),
    rerun: [], steeringIds: [], append: true, fragment: source,
  };
  const features = runFeatureFlags(readRunFeatures(resolved.runDir));
  const precheck = planV2Revision(state, body, { features });
  if (precheck.ok) {
    const added = new Set(precheck.changes.added);
    const actions = precheck.desired.filter((action) => added.has(action.id));
    const issues = [
      ...workspacePathIssues({ actions }, cwd, { isolated: state.config.settings.workspaceMode === 'isolated' }),
      ...routeIssues(actions, doc, state),
    ];
    if (issues.length) Object.assign(precheck, { ok: false, issues });
  }
  if (!precheck.ok) return { code: 2, status: 'rejected', issues: precheck.issues, ...base, ...(fromAnswer ? { fromAnswer } : {}) };
  // Named in the result: such a step runs with its login's connected tools.
  const withTools = precheck.desired.filter((action) => action.connectedTools === true && precheck.changes.added.includes(action.id)).map((action) => action.id);
  const request = createRevisionRequest(body, { source: 'workflow-add', now });
  let outcome;
  try { outcome = await reviseV2Program({ bullswarmDir, runId: state.runId, request, waitMs, pollMs, now }); }
  catch (err) { return { code: 1, status: 'error', why: err.message, ...base }; }
  const result = {
    ...base, requestId: request.id, ...(fromAnswer ? { fromAnswer } : {}),
    steps: [...precheck.changes.added], control: [...(precheck.changes.addedControl ?? [])],
    ...(withTools.length ? { connectedTools: withTools } : {}),
    ...(waits.length ? { waits } : {}),
  };
  if (outcome.status === 'rejected') return { code: 2, status: 'rejected', issues: outcome.record?.issues ?? [], ...result };
  if (outcome.status === 'queued') {
    const queuedWaits = waitsOnFinishedSteps(state, precheck.desired.filter((action) => precheck.changes.added.includes(action.id)));
    return { code: 0, status: 'queued', programRevision: null, appliedBy: null, relaunch: null, ...result, ...(queuedWaits.length ? { waitsOnFinished: queuedWaits } : {}) };
  }
  const paused = outcome.state?.lifecycle?.status === 'paused';
  const waitsOnFinished = waitsOnFinishedSteps(outcome.state ?? state, precheck.desired.filter((action) => precheck.changes.added.includes(action.id)));
  if (waitsOnFinished.length) result.waitsOnFinished = waitsOnFinished;
  let relaunched = null;
  if (outcome.appliedBy === 'offline' && !paused && typeof relaunch === 'function') {
    try { relaunched = await relaunch(state.runId); }
    catch (err) { return { code: 1, status: 'error', why: `the steps were added to ${id} (revision ${outcome.record.programRevision}) but ${err.message}`, ...result }; }
  }
  return {
    code: 0, status: 'applied', programRevision: outcome.record.programRevision, appliedBy: outcome.appliedBy,
    reopened: outcome.reopened ?? null, paused, relaunch: relaunched, ...result,
  };
}

// What was added, with its type, for the caller's next `wait`.
function addedLines(result, state) {
  const gates = new Set((state?.program?.control?.gates ?? []).map((gate) => gate.id));
  return [
    ...result.steps.map((stepId) => `step ${stepId}${result.connectedTools?.includes(stepId) ? " (starts its login's connected tools)" : ''}`),
    ...result.control.map((nodeId) => `${gates.has(nodeId) ? 'gate' : 'loop'} ${nodeId}`),
  ];
}

/** `bullswarm workflow add <runId> --steps <file.json> | --from-answer <step> [--summary s] [--wait s] [--json]`. */
export async function wfAdd(opts, { bullswarmDir, ensureHome, helpText, flagErrors, launchDetachedResume, routeIssues }) {
  const path = ['workflow', 'add'];
  if (opts.help) { console.log(helpText(path)); return 0; }
  const flagExit = flagErrors(opts, path);
  if (flagExit !== null) return flagExit;
  const [token] = opts.rest;
  const fromFile = typeof opts.steps === 'string' ? opts.steps : null;
  const fromAnswer = typeof opts['from-answer'] === 'string' ? opts['from-answer'] : null;
  if (!token || opts.rest.length > 1 || (!fromFile && !fromAnswer)) { console.error(`usage: ${usageLine(path)}`); reportUsageError({ message: 'missing or invalid arguments', usage: usageLine(path) }); return 2; }
  if (fromFile && fromAnswer) { console.error('✗ --steps and --from-answer are mutually exclusive: add from a file or from a step\'s answer'); reportUsageError({ message: '--steps and --from-answer are mutually exclusive: add from a file or from a step\'s answer', usage: usageLine(path) }); return 2; }
  const waitSec = opts.wait === undefined ? 120 : Number(opts.wait);
  if (!Number.isFinite(waitSec) || waitSec < 0) { console.error('✗ --wait must be a non-negative number of seconds'); reportUsageError({ message: '--wait must be a non-negative number of seconds', usage: usageLine(path) }); return 2; }
  const viewOnly = drivableRunRefusal(token, opts, 'add');
  if (viewOnly !== null) return viewOnly;
  const invalid = invalidStateRefusal(bullswarmDir, token, 'add');
  if (invalid !== null) return invalid;
  let fragment = null;
  if (fromFile) {
    try { fragment = readFragmentFile(fromFile); } catch (err) { console.error(`✗ ${err.message}`); return 2; }
  }
  ensureHome?.();
  const relaunch = async (runId) => {
    const doc = JSON.parse(readFileSync(join(bullswarmDir, 'workflows', runId, 'goal.json'), 'utf8'));
    return launchDetachedResume(doc, runId, opts);
  };
  const result = await addV3Steps({
    bullswarmDir, token, fragment, fromAnswer, summary: typeof opts.summary === 'string' ? opts.summary : null,
    routeIssues, waitMs: waitSec * 1000, relaunch,
  });
  const { code, ...payload } = result;
  const id = result.shortId ?? result.runId ?? token;
  const ids = [...(result.steps ?? []), ...(result.control ?? [])];
  if (result.status === 'applied' || result.status === 'queued') {
    payload.next = { wait: `bullswarm workflow wait ${id} ${ids.join(' ')}`, watch: `bullswarm workflow watch ${id} --until trouble` };
  }
  if (opts.json) { console.log(JSON.stringify({ action: 'workflow-add', ...payload }, null, 2)); return code; }
  if (result.status === 'error') { console.error(`✗ ${result.why}`); return code; }
  if (result.status === 'rejected') {
    console.error(`✗ nothing added to ${id}${fromAnswer ? ` from the answer of ${fromAnswer}` : ''} (run unchanged)`);
    for (const issue of result.issues ?? []) console.error(`  - ${issue}`);
    return code;
  }
  if (result.status === 'queued') {
    console.log(`✓ add queued for ${id}; its running kernel applies it at its next check, and watch prints "plan revised"`);
  } else {
    const by = result.appliedBy === 'kernel' ? 'applied by its running kernel'
      : result.paused ? 'applied directly; the run stays paused' : 'applied directly; kernel relaunched';
    console.log(`✓ added to ${id}${fromAnswer ? ` from the answer of ${fromAnswer}` : ''} · revision ${result.programRevision} (${by})`);
    if (result.reopened) {
      const requeued = result.reopened.requeued ?? [];
      console.log(`  reopened the ${result.reopened.previousStatus} run; its earlier result is archived${requeued.length ? `; running again: ${requeued.join(', ')}` : ''}`);
      if (result.reopened.keptCancelled?.length) console.log(`  not run again (act step, may have acted): ${result.reopened.keptCancelled.join(', ')}`);
    }
  }
  let state = null;
  try { state = readState(resolveRunId(bullswarmDir, id)?.runDir ?? ''); } catch { state = null; }
  for (const line of addedLines(result, state)) console.log(`  added    ${terminalText(line)}`);
  for (const entry of result.waits ?? []) console.log(`  waits    step ${entry.step} now also waits for ${entry.waitsFor.join(', ')}`);
  for (const entry of result.waitsOnFinished ?? []) console.log(waitsOnFinishedLine(entry, (dependency) => `bullswarm workflow step rerun ${id} ${dependency}`));
  if (result.paused) console.log(`  resume   bullswarm workflow resume ${id}`);
  console.log(`  wait     ${payload.next.wait}`);
  return code;
}

// --- workflow wait -------------------------------------------------------------

// Where a step or a node stops for the caller.
const STEP_SETTLED = new Set(['succeeded', 'failed', 'blocked', 'cancelled', 'removed']);
const NODE_SETTLED = new Set(['passed', 'waiting', 'blocked']);
const UNSUCCESSFUL = new Set(['failed', 'blocked', 'cancelled', 'removed']);
// A run in one of these states moves nothing by itself.
const STOPPED = new Set([...V2_TERMINAL_STATUSES, 'waiting', 'paused', 'interrupted']);

function currentAttempts(state, runtime) {
  return (state.attempts ?? [])
    .filter((attempt) => attempt.actionId === runtime.id && attempt.ordinal > (runtime.supersededAttempts ?? 0))
    .sort((left, right) => left.ordinal - right.ordinal);
}

function secondsBetween(from, to) {
  const start = Date.parse(from ?? '');
  const end = Date.parse(to ?? '');
  return Number.isFinite(start) && Number.isFinite(end) && end >= start ? Math.round((end - start) / 1000) : null;
}

function evidenceFacts(results) {
  if (!Array.isArray(results)) return null;
  return results.map((item) => ({
    type: item?.type ?? null,
    ...(item?.type === 'schema' ? { file: item.file ?? null, schema: item.schema ?? null } : { cmd: item?.cmd ?? null }),
    status: item?.status ?? null,
    ...(item?.status && item.status !== 'passed' && item.why ? { why: String(item.why) } : {}),
  }));
}

// Whether the step's deliverable was produced, read from the attempt's own
// fact: work carried from an earlier attempt, or a promise no snapshot could
// check, is never reported as produced. An attempt with no fact (an older
// run) falls back to the step's status.
function deliverableOutcome(runtime, failure, last) {
  if (failure?.kind === 'not-produced' && runtime.status !== 'succeeded') return { produced: false };
  if (runtime.status !== 'succeeded') return { produced: null };
  // Settled with no attempt that succeeded: skipped by a dry loop, or accepted
  // by the caller after it failed. Nothing was produced by a worker.
  if ((runtime.skipped || acceptedByChoice(runtime)) && last?.status !== 'succeeded') return { produced: null };
  const fact = last?.status === 'succeeded' ? last.deliverable : null;
  if (!fact || typeof fact !== 'object' || !Object.hasOwn(fact, 'produced')) return { produced: true };
  return {
    produced: fact.carried === true ? null : fact.produced ?? null,
    ...(fact.carried === true ? { carried: true } : {}),
    ...(Array.isArray(fact.outsideCwd) && fact.outsideCwd.length ? { changedOutsideCwd: [...fact.outsideCwd] } : {}),
  };
}

// A step the caller accepted (not a check's requirement acceptance).
const acceptedByChoice = (runtime) => Boolean(runtime?.acceptance) && !Array.isArray(runtime.acceptance.requirements);

function stepFacts(state, definition, runtime) {
  const attempts = currentAttempts(state, runtime);
  const last = attempts.findLast((attempt) => attempt.status === 'succeeded') ?? attempts.at(-1) ?? null;
  const failure = runtime.lastFailure ?? null;
  const deliverable = definition.deliverable === undefined ? null
    : typeof definition.deliverable === 'string' ? { type: definition.deliverable } : JSON.parse(JSON.stringify(definition.deliverable));
  const fact = {
    id: definition.id, type: 'step', status: runtime.status,
    pool: last?.pool ?? null, model: last?.model ?? null,
    durationSec: secondsBetween(runtime.startedAt, runtime.finishedAt),
    attempts: attempts.length,
    evidence: evidenceFacts(last?.evidenceResults),
    deliverable: deliverable ? { ...deliverable, ...deliverableOutcome(runtime, failure, last) } : null,
    outputFile: runtime.outputFile ?? null,
    ...(acceptedByChoice(runtime) ? { acceptance: { reason: runtime.acceptance.reason, failureKind: runtime.acceptance.failureKind ?? null } } : {}),
    ...(isResetHeld(runtime) ? { resetWait: { until: runtime.resetWait.notBefore, why: runtime.resetWait.why ?? null } } : {}),
    ...(runtime.skipped ? { skipped: { loopId: runtime.skipped.loopId, round: runtime.skipped.round, why: runtime.skipped.why } } : {}),
    ...(failure && runtime.status !== 'succeeded' ? { failure: { kind: failure.kind ?? null, why: failure.message ?? null } } : {}),
  };
  if (definition.answer !== undefined) {
    fact.answer = runtime.answer ? JSON.parse(JSON.stringify(runtime.answer.value)) : null;
    const checked = last?.answer;
    if (!runtime.answer && checked && checked.ok === false) fact.answerErrors = [...(checked.errors ?? [])];
  }
  return fact;
}

function nodeFacts(state, id) {
  const gate = (state.program.control?.gates ?? []).find((entry) => entry.id === id);
  const loop = (state.program.control?.loops ?? []).find((entry) => entry.id === id);
  const record = (state.controlNodes ?? []).find((entry) => entry.id === id) ?? null;
  const token = state.shortId ?? state.runId;
  const status = record?.status ?? 'pending';
  const fact = { id, type: gate ? 'gate' : 'loop', status, since: record?.at ?? null };
  if (gate?.note) fact.note = gate.note;
  if (loop) Object.assign(fact, { round: record?.round ?? 1, maxRounds: record?.maxRounds ?? loop.maxRounds });
  if (record?.reason) fact.reason = record.reason;
  // A dry loop's findings so far (gates-loops.js loopOutcomes).
  const findings = loop ? loopOutcomes(state).find((entry) => entry.id === id)?.findings : undefined;
  if (findings) fact.findings = findings;
  if (status === 'waiting') {
    fact.next = gate ? `bullswarm workflow continue ${token} ${id}` : `bullswarm workflow continue ${token} ${id} --rounds <1-${CONTINUE_MAX_ROUNDS}>`;
  }
  return fact;
}

/** The named ids with a dry loop's review group id read as its area reviewers (0.38.12). */
function withReviewers(state, ids) {
  return [...new Set(ids.flatMap((id) => {
    const reviewers = state.program.actions.filter((action) => action.areaOf?.step === id).map((action) => action.id);
    return reviewers.length && !state.program.actions.some((action) => action.id === id) ? reviewers : [id];
  }))];
}

/** Each named id's facts, or {unknown} naming the ids the run does not have. */
export function waitFacts(state, named) {
  const ids = withReviewers(state, named);
  const definitions = new Map(state.program.actions.map((action) => [action.id, action]));
  const runtimes = new Map(state.actions.map((action) => [action.id, action]));
  const control = new Set([...(state.program.control?.gates ?? []), ...(state.program.control?.loops ?? [])].map((node) => node.id));
  const unknown = ids.filter((id) => !(definitions.has(id) && runtimes.has(id)) && !control.has(id));
  if (unknown.length) return { unknown };
  return {
    nodes: ids.map((id) => (control.has(id) ? nodeFacts(state, id) : stepFacts(state, definitions.get(id), runtimes.get(id)))),
  };
}

const settled = (fact) => (fact.type === 'step' ? STEP_SETTLED : NODE_SETTLED).has(fact.status);

/**
 * The loops the named ids wait behind (through dependsOn, and a loop through
 * its steps) that have finished or stopped, each with its verdict and round:
 * what a watch woken at a gate prints, so a wait on the gate says it too.
 * A named loop is left out; it is among the nodes already.
 */
function loopsBefore(state, ids) {
  const control = state.program.control ?? {};
  const loops = new Map((control.loops ?? []).map((loop) => [loop.id, loop]));
  const depends = new Map([
    ...state.program.actions.map((action) => [action.id, action.dependsOn ?? []]),
    ...(control.gates ?? []).map((gate) => [gate.id, gate.dependsOn ?? []]),
    ...(control.loops ?? []).map((loop) => [loop.id, loop.steps ?? []]),
  ]);
  const seen = new Set();
  const found = [];
  const visit = (id) => {
    for (const dep of depends.get(id) ?? []) {
      if (seen.has(dep)) continue;
      seen.add(dep);
      visit(dep);
      if (loops.has(dep) && !ids.includes(dep)) found.push(dep);
    }
  };
  for (const id of ids) visit(id);
  return found.map((id) => nodeFacts(state, id)).filter((fact) => NODE_SETTLED.has(fact.status));
}

/**
 * Poll the run until every named id is settled, the run stops moving them,
 * is deleted, or the timeout passes. Resolves {code, status: settled|stopped|
 * deleted|timeout|error, run, nodes}. Exit code: 0 when none failed or was blocked, 1 when
 * one did or the run stopped short of one, 2 on timeout or unknown ids.
 */
export async function waitV3Nodes({
  bullswarmDir, token, ids, timeoutMs = null, pollMs = 1000, liveness = v2RunnerLiveness,
} = {}) {
  const resolved = resolveRunId(bullswarmDir, token);
  if (!resolved) return { code: 2, status: 'error', why: `no run found for "${token}"` };
  if (isLegacyRunDir(resolved.runDir)) return { code: 2, status: 'error', why: `run "${token}" is a legacy run; nothing drives it` };
  const deadline = timeoutMs == null ? Infinity : Date.now() + Math.max(0, timeoutMs);
  const gone = runGoneCheck(join(resolved.runDir, 'state.json'));
  let seen = false;
  for (;;) {
    const deleted = gone();
    let state = null;
    try { state = readState(resolved.runDir); } catch { state = null; }
    if (state) {
      seen = true;
      const base = { runId: state.runId, shortId: state.shortId ?? null, run: state.lifecycle.status };
      const facts = waitFacts(state, ids);
      if (facts.unknown) {
        const known = [...state.program.actions.map((action) => action.id), ...(state.program.control?.gates ?? []).map((gate) => gate.id), ...(state.program.control?.loops ?? []).map((loop) => loop.id)];
        return { code: 2, status: 'error', why: `run ${state.shortId ?? state.runId} has no step, gate or loop ${facts.unknown.join(', ')} (it has ${known.join(', ') || 'none'})`, ...base };
      }
      const failed = facts.nodes.some((fact) => UNSUCCESSFUL.has(fact.status));
      base.loops = loopsBefore(state, withReviewers(state, ids));
      if (facts.nodes.every(settled)) return { code: failed ? 1 : 0, status: 'settled', ...base, nodes: facts.nodes };
      const alive = liveness(state, { runDir: resolved.runDir });
      const stopped = STOPPED.has(state.lifecycle.status) || (alive.checked && !alive.alive);
      if (stopped) {
        const why = alive.checked && !alive.alive && !STOPPED.has(state.lifecycle.status) ? alive.reason : `the run is ${state.lifecycle.status}`;
        // A run parked at a gate or loop: each one it waits on, with the
        // command that moves it, since that is what the named ids wait behind.
        const parked = parkedWaitingFor(state);
        const waitingFor = parked ? { waitingFor: parked.map((entry) => nodeFacts(state, entry.id)) } : {};
        return { code: 1, status: 'stopped', why, ...base, nodes: facts.nodes, ...waitingFor };
      }
      if (Date.now() >= deadline) return { code: 2, status: 'timeout', ...base, nodes: facts.nodes };
    } else {
      // A run that stopped before it wrote state.json will never settle.
      // Once its state was read, a run is not starting any more.
      const starting = seen ? null : runStartingFacts(resolved.runDir);
      if (starting && !starting.alive) return { code: 1, status: 'stopped', why: startingRunLine(resolved, starting) };
      if (!starting && deleted) {
        return { code: 1, status: 'deleted', runId: resolved.runId, shortId: resolved.shortId ?? null, why: 'the run was deleted while it was waited for' };
      }
      if (Date.now() >= deadline) return { code: 2, status: 'timeout', why: 'the run state could not be read' };
    }
    await new Promise((done) => setTimeout(done, gone.soon(pollMs)));
  }
}

/** A dry loop's findings line under a `workflow wait` fact. */
function findingsLine({ known, outOfScope = [], rounds = [], stillOpen, unreviewed, lastRound }) {
  // A loop that ended at its last round: what that round found, and its fix.
  const found = lastRound ? lastRound.new + lastRound.reopened : 0;
  const fixText = found ? lastFixText(lastRound.fix) : null;
  const last = !lastRound ? ''
    : found ? ` · round ${lastRound.round} found ${lastRound.new} new${lastRound.reopened ? `, ${lastRound.reopened} still open` : ''}${fixText ? ` (${fixText})` : ''}`
      : ` · round ${lastRound.round} found nothing new`;
  // A known finding reported again as still open keeps the loop going too.
  return `  findings ${known.length} known${outOfScope.length ? `, ${outOfScope.length} out of scope` : ''} · new per round ${rounds.join(', ')}${stillOpen ? ` · still open per round ${stillOpen.join(', ')}` : ''}${unreviewed?.length ? ` · not reviewed since: ${unreviewed.join(', ')}` : ''}${last}`;
}

/** The printed lines of one `workflow wait` fact. */
export function waitFactLines(fact, { runStatus } = {}) {
  const g = glyphs();
  if (fact.type === 'loop' && fact.status === 'passed' && isUnmetEnd(fact.reason)) {
    const line = `${CONTINUED_MARK} ${continuedLoopText(fact.id, fact.round, fact.maxRounds, { reason: fact.reason })}`;
    // A loop that ended at its last round keeps the dry facts the old wake printed.
    return fact.findings ? [line, findingsLine(fact.findings)] : [line];
  }
  if (fact.type === 'loop' && (fact.findings?.dryIn !== undefined || fact.findings?.yieldIn !== undefined)) {
    const yieldStop = fact.findings.yieldIn !== undefined;
    return [`${g.ok} ${dryLoopText(fact.id, fact.findings.dryIn ?? fact.findings.yieldIn, fact.maxRounds, fact.findings.known.length, { yieldStop })}`];
  }
  if (fact.type !== 'step' && showsCancelled(runStatus, fact.status)) {
    const round = fact.type === 'loop' ? ` · round ${fact.round} of ${fact.maxRounds}` : '';
    return [`${g.stopped} ${fact.type} ${fact.id} cancelled${round}${fact.note ? ` · ${fact.note}` : ''}`];
  }
  if (fact.type !== 'step') {
    const mark = fact.status === 'passed' ? g.ok : fact.status === 'waiting' ? g.waiting : fact.status === 'blocked' ? g.blocked : g.pending;
    const round = fact.type === 'loop' ? ` · round ${fact.round} of ${fact.maxRounds}` : '';
    const note = fact.note ? ` · ${fact.note}` : '';
    const reason = fact.reason ? ` · ${fact.reason}` : '';
    const lines = [`${mark} ${fact.type} ${fact.id} ${fact.status}${round}${note}${reason}`];
    // A dry loop: what its reviews found so far.
    if (fact.findings) {
      lines.push(findingsLine(fact.findings));
    }
    return [...lines, ...(fact.next ? [`  continue ${fact.next}`] : [])];
  }
  const mark = fact.status === 'succeeded' ? g.ok : fact.status === 'blocked' ? g.blocked
    : UNSUCCESSFUL.has(fact.status) ? g.fail : g.pending;
  // The caller's accept, then a dry loop's skip, outrank "succeeded": no worker's result backs the step.
  const word = fact.acceptance ? `accepted by choice${fact.acceptance.failureKind ? ` after ${fact.acceptance.failureKind}` : ''} · ${fact.acceptance.reason}`
    : fact.skipped ? `skipped (nothing to fix, loop ${fact.skipped.loopId} round ${fact.skipped.round})` : fact.status;
  const parts = [`${mark} ${fact.id} ${word}`];
  if (fact.pool) parts.push(`${fact.pool}${fact.model ? ` · ${fact.model}` : ''}`);
  if (fact.durationSec != null) parts.push(formatDuration(fact.durationSec));
  if (fact.evidence?.length) parts.push(`evidence ${fact.evidence.filter((item) => item.status === 'passed').length}/${fact.evidence.length} passed`);
  if (fact.deliverable) {
    const { type, produced, carried } = fact.deliverable;
    parts.push(`deliverable ${type}${carried ? ' carried from an earlier attempt' : produced === true ? ' produced' : produced === false ? ' not produced' : ''}`);
  }
  const lines = [parts.join(' · ')];
  if (fact.failure) lines.push(`  why      ${fact.failure.kind ?? 'failed'}: ${fact.failure.why ?? 'no reason recorded'}`);
  for (const item of fact.evidence ?? []) if (item.status !== 'passed') lines.push(`  evidence ${item.type === 'schema' ? `schema ${item.file}` : `\`${item.cmd}\``}: ${item.status}${item.why ? ` · ${item.why}` : ''}`);
  if (fact.outputFile) lines.push(`  output   ${fact.outputFile}`);
  if (Object.hasOwn(fact, 'answer')) {
    if (fact.answer === null) lines.push(`  answer   none checked${fact.answerErrors?.length ? ` · ${fact.answerErrors.join('; ')}` : ''}`);
    else lines.push('  answer', ...JSON.stringify(fact.answer, null, 2).split('\n').map((line) => `    ${line}`));
  }
  return lines;
}

/** `bullswarm workflow wait <runId> <id...> [--timeout <seconds>] [--json]`. */
export async function wfWait(opts, { bullswarmDir, ensureHome, helpText, flagErrors }) {
  const path = ['workflow', 'wait'];
  if (opts.help) { console.log(helpText(path)); return 0; }
  const flagExit = flagErrors(opts, path);
  if (flagExit !== null) return flagExit;
  const [token, ...ids] = opts.rest;
  if (!token || !ids.length) { console.error(`usage: ${usageLine(path)}`); reportUsageError({ message: 'missing or invalid arguments', usage: usageLine(path) }); return 2; }
  const timeoutSec = opts.timeout === undefined ? null : Number(opts.timeout);
  if (timeoutSec !== null && (!Number.isFinite(timeoutSec) || timeoutSec < 0)) { console.error('✗ --timeout must be a non-negative number of seconds'); reportUsageError({ message: '--timeout must be a non-negative number of seconds', usage: usageLine(path) }); return 2; }
  ensureHome?.();
  const result = await waitV3Nodes({ bullswarmDir, token, ids: [...new Set(ids)], timeoutMs: timeoutSec === null ? null : timeoutSec * 1000 });
  const { code, ...payload } = result;
  if (opts.json) { console.log(JSON.stringify({ action: 'workflow-wait', ...payload }, null, 2)); return code; }
  if (result.status === 'error') { console.error(`✗ ${result.why}`); return code; }
  const id = result.shortId ?? result.runId ?? token;
  for (const fact of [...(result.loops ?? []), ...(result.nodes ?? [])]) for (const line of waitFactLines(fact, { runStatus: result.run })) console.log(line);
  if (result.status === 'timeout') console.log(`${glyphs().waiting} timed out after ${timeoutSec}s; the run is ${result.run ?? 'unreadable'}. Wait again: bullswarm workflow wait ${id} ${ids.join(' ')}`);
  if (result.status === 'deleted') console.log(`${glyphs().fail} ${id} · ${result.why}`);
  if (result.status === 'stopped') {
    console.log(`${glyphs().stopped} ${result.why}; not every id finished. See bullswarm workflow runs show ${id}`);
    for (const node of result.waitingFor ?? []) {
      console.log(`  waiting  ${node.type} ${node.id}${node.note ? ` · ${node.note}` : ''}`);
      if (node.next) console.log(`  continue ${node.next}`);
    }
  }
  return code;
}
