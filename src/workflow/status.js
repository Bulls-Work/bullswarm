export const TERMINAL_WORKFLOW_STATUSES = new Set([
  'completed',
  'completed_with_concerns', // legacy runs
  'blocked',
  'failed',
  'cancelled',
  'interrupted',
  'budget_exhausted', // legacy runs
  // The V2 kernel's own terminal set (v2-runtime.js TERMINAL) has always
  // included partial, and it is not rare: 14 of the 190 V2 runs in the live
  // home finished partial. Leaving it out was the only thing that made a
  // partial run look unfinished to a reader that asked this set.
  'partial',
]);

export function isTerminalWorkflowStatus(status) {
  return TERMINAL_WORKFLOW_STATUSES.has(status);
}

export function isDeliveredWorkflowStatus(status) {
  // Keep replaying pre-qualification runs as delivered.
  return status === 'completed' || status === 'completed_with_concerns';
}

// The V2 kernel's own terminal lifecycle statuses.
export const V2_TERMINAL_STATUSES = new Set(['completed', 'partial', 'cancelled', 'failed']);

/**
 * How an ended run's outcome reads after its status: `result ready` only for
 * a completed run; a partial run names how many steps did not succeed (as
 * v2-outcome.js counts them: removed steps left out), `n of m steps
 * unfinished`; anything else makes no claim. Null when there is nothing to say.
 */
export function endedOutcomeText(status, state) {
  if (status === 'completed') return 'result ready';
  if (status !== 'partial') return null;
  const runtime = new Map((state?.actions ?? []).map((action) => [action.id, action.status]));
  // The program's steps when it has them, else the recorded ones.
  const steps = state?.program?.actions?.length ? state.program.actions : (state?.actions ?? []);
  const live = steps.filter((action) => runtime.get(action.id) !== 'removed');
  if (!live.length) return null;
  const unfinished = live.filter((action) => runtime.get(action.id) !== 'succeeded').length;
  // Partial for another reason (a check of the whole run): `# outcome` says it.
  if (!unfinished) return null;
  return `${unfinished} of ${live.length} step${live.length === 1 ? '' : 's'} unfinished`;
}

/** The planner summary of a run that `bullswarm run` started; saved runs are known by it. */
export const ONE_STEP_SUMMARY = 'bullswarm run: one step.';
