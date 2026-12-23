// `workflow step cancel`: withdraw a step that has not started from a v3 run.
//
// It goes through the revision queue (a request with `withdraw: [ids]`), so a
// live kernel applies it under its own state; planV2Revision checks it again
// with withdrawIssues, because a step may have started since the request was
// queued. A withdrawn step gets status "removed": it never runs, does not
// count toward the result, and its history stays. A gate or loop never
// changes, and a remaining step's dependency list is never edited.

import { V2_TERMINAL_STATUSES } from './status.js';
import { controlRecords } from './control-nodes.js';

const NOT_STARTED = new Set(['pending', 'ready', 'blocked']);

const asList = (value) => (Array.isArray(value) ? value : []);

function liveSteps(state) {
  const removed = new Set((state.actions ?? []).filter((action) => action.status === 'removed').map((action) => action.id));
  return state.program.actions.filter((action) => !removed.has(action.id));
}

const controlOf = (state) => state.program.control ?? { gates: [], loops: [] };

// Why withdrawing `ids` would leave the run empty, or null.
function emptyRunRefusal(state, ids) {
  if (liveSteps(state).some((step) => !ids.includes(step.id))) return null;
  const id = state.shortId ?? state.runId;
  return `withdrawing ${ids.join(', ')} would leave run ${id} with no step; to stop the whole run: bullswarm workflow cancel ${id}`;
}

// Why `stepId` alone cannot be withdrawn, or null. `alive`: whether a kernel
// runs the state; without one a step stored as running was interrupted.
export function withdrawRefusal(state, stepId, { alive = true } = {}) {
  const id = state.shortId ?? state.runId;
  const runtime = (state.actions ?? []).find((action) => action.id === stepId);
  const definition = state.program.actions.find((action) => action.id === stepId);
  if (!runtime || !definition || runtime.status === 'removed') return `run ${id} has no step "${stepId}"`;
  const running = (state.attempts ?? []).some((attempt) => attempt.actionId === stepId && attempt.status === 'running');
  const active = running || runtime.status === 'running' || runtime.status === 'waiting';
  if (runtime.status === 'interrupted' || (active && !alive)) {
    return `step ${stepId} was interrupted and runs again when the run resumes: bullswarm workflow resume ${id}; to stop the whole run: bullswarm workflow cancel ${id}`;
  }
  if (active) {
    return `step ${stepId} is running; to stop it and run it again: bullswarm workflow step restart ${id} ${stepId}; to stop the whole run: bullswarm workflow cancel ${id}`;
  }
  if (!NOT_STARTED.has(runtime.status)) return `step ${stepId} has already run (${runtime.status}) and cannot be withdrawn`;
  const { gates = [], loops = [] } = controlOf(state);
  if (definition.areaOf) return `step ${stepId} is an area reviewer of ${definition.areaOf.step}; a review's area reviewers never change`;
  const until = loops.find((loop) => loop.until?.step === stepId);
  if (until) return `step ${stepId} is what loop ${until.id}'s until reads; a loop never changes`;
  const loop = loops.find((item) => asList(item.steps).includes(stepId));
  if (loop) return `step ${stepId} is in loop ${loop.id}; a loop's steps never change`;
  const gate = gates.find((item) => item.when?.step === stepId);
  if (gate) return `gate ${gate.id}'s when reads step ${stepId}; a gate never changes`;
  return null;
}

/**
 * The live steps, gates and loops that depend on any of `ids`, directly or
 * through others: [{id, kind: step|gate|loop, status}], in program order.
 * A step that names one in route.independentOf or blindTo depends on it too.
 */
export function withdrawDependents(state, ids) {
  const steps = liveSteps(state);
  const { gates = [], loops = [] } = controlOf(state);
  const statusOf = new Map((state.actions ?? []).map((action) => [action.id, action.status]));
  const controlStatus = new Map(controlRecords(state).map((record) => [record.id, record.status]));
  const nodes = [
    ...steps.map((step) => ({ id: step.id, kind: 'step', on: [...asList(step.dependsOn), ...asList(step.route?.independentOf), ...asList(step.blindTo)] })),
    ...gates.map((gate) => ({ id: gate.id, kind: 'gate', on: [...asList(gate.dependsOn), ...(gate.when?.step ? [gate.when.step] : [])] })),
    ...loops.map((loop) => ({ id: loop.id, kind: 'loop', on: [...asList(loop.steps), ...(loop.until?.step ? [loop.until.step] : [])] })),
  ];
  const reached = new Set(ids);
  let grew = true;
  while (grew) {
    grew = false;
    for (const node of nodes) {
      if (reached.has(node.id) || !node.on.some((dep) => reached.has(dep))) continue;
      reached.add(node.id);
      grew = true;
    }
  }
  return nodes.filter((node) => reached.has(node.id) && !ids.includes(node.id))
    .map((node) => ({ id: node.id, kind: node.kind, status: node.kind === 'step' ? statusOf.get(node.id) ?? 'unknown' : controlStatus.get(node.id) ?? 'pending' }));
}

// Why a dependent cannot go with the step, or null.
function dependentRefusal(state, dependent, options) {
  if (dependent.kind !== 'step') return `${dependent.id} is a ${dependent.kind}, and a ${dependent.kind} never changes`;
  const why = withdrawRefusal(state, dependent.id, options);
  return why ? `${dependent.id}: ${why}` : null;
}

/**
 * The steps to withdraw for `stepId` (with its dependents when asked), or the
 * refusal: {ok, withdraw, dependents} or {ok: false, why, dependents}.
 */
export function planStepWithdrawal(state, stepId, { withDependents = false, alive = true } = {}) {
  const id = state.shortId ?? state.runId;
  const status = state.lifecycle?.status;
  if (V2_TERMINAL_STATUSES.has(status)) return { ok: false, why: `run ${id} is already ${status}; nothing to withdraw`, dependents: [] };
  const own = withdrawRefusal(state, stepId, { alive });
  if (own) return { ok: false, why: own, dependents: [] };
  const dependents = withdrawDependents(state, [stepId]);
  if (!dependents.length) {
    const empty = emptyRunRefusal(state, [stepId]);
    return empty ? { ok: false, why: empty, dependents: [] } : { ok: true, withdraw: [stepId], dependents: [] };
  }
  const names = dependents.map((entry) => `${entry.id} (${entry.kind === 'step' ? entry.status : entry.kind})`).join(', ');
  const blocking = dependents.map((entry) => dependentRefusal(state, entry, { alive })).filter(Boolean);
  if (!withDependents) {
    const how = blocking.length
      ? `; ${blocking.join('; ')}`
      : `; to withdraw them too: bullswarm workflow step cancel ${id} ${stepId} --with-dependents`;
    return { ok: false, why: `${stepId} has dependents: ${names}${how}`, dependents: dependents.map((entry) => entry.id) };
  }
  if (blocking.length) return { ok: false, why: `${stepId} cannot be withdrawn with its dependents: ${blocking.join('; ')}`, dependents: dependents.map((entry) => entry.id) };
  const withdraw = [stepId, ...dependents.map((entry) => entry.id)];
  const empty = emptyRunRefusal(state, withdraw);
  if (empty) return { ok: false, why: empty, dependents: dependents.map((entry) => entry.id) };
  return { ok: true, withdraw, dependents: dependents.map((entry) => entry.id) };
}

/** The issues that reject a queued `withdraw` list on the state as it is now ([] when it applies). */
export function withdrawIssues(state, withdraw) {
  if (!Array.isArray(withdraw) || !withdraw.length || withdraw.some((entry) => typeof entry !== 'string' || !entry)) {
    return ['revision.withdraw must be a non-empty array of step ids'];
  }
  const status = state.lifecycle?.status;
  const id = state.shortId ?? state.runId;
  if (V2_TERMINAL_STATUSES.has(status)) return [`run ${id} is already ${status}; nothing to withdraw`];
  const issues = withdraw.map((stepId) => withdrawRefusal(state, stepId)).filter(Boolean);
  if (issues.length) return issues;
  const left = withdrawDependents(state, withdraw);
  if (left.length) {
    issues.push(`${left.map((entry) => `${entry.id} (${entry.kind === 'step' ? entry.status : entry.kind})`).join(', ')} ${left.length === 1 ? 'depends' : 'depend'} on ${withdraw.join(', ')}; nothing was withdrawn`);
    return issues;
  }
  const empty = emptyRunRefusal(state, withdraw);
  if (empty) issues.push(`${empty}; nothing was withdrawn`);
  return issues;
}
