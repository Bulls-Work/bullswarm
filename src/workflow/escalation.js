// Retry escalation: a connector may name a stronger model for a model it runs
// (`escalation: { "manus-standard": "manus-max" }`). A step that failed on the
// weaker model for a reason the task caused retries once on the stronger one,
// in a fresh session (a new model never resumes the old conversation).
//
// Not escalated (the stronger model could not fix it):
//   - a check that could not run (checkFault) or ran past its time limit
//     (timedOut, or exit 124 from a `timeout` wrapper inside the check);
//   - an outside blocker, a refusal at start, a process or pool failure;
//   - a step whose caller pinned a model (the caller chose it);
//   - a step that already escalated once.
// Case: Manus standard by default with Max on escalation (the owner, 9 Dec 2026).
//
// This module imports nothing, so any layer may use it without a cycle.

/** Failure kinds the task caused, which a stronger model may fix. */
export const ESCALATING_KINDS = Object.freeze(['failed-evidence', 'schema', 'bad-citation', 'semantic', 'not-produced']);

/** Whether a failed check run was a time limit rather than a wrong result. */
export function checkTimedOut(evidenceResults) {
  const results = Array.isArray(evidenceResults) ? evidenceResults : [];
  return results.some((result) => result && result.status !== 'passed'
    && (result.timedOut === true || result.exit === 124));
}

/**
 * The model the retry should run, or null to keep today's retry.
 * @param {object} p
 * @param {object} p.connector  the failed pool's connector (reads `escalation`)
 * @param {string} p.model      the model the failed attempt ran
 * @param {string} p.kind       the failure kind
 * @param {Array}  [p.evidenceResults]
 * @param {boolean} [p.checkFault]
 * @param {string|null} [p.callerModel]  a model the caller pinned
 * @param {boolean} [p.escalated]        the step already escalated once
 * @param {boolean} [p.outsideBlocked]   the worker's report names an outside blocker
 */
export function escalationFor({ connector, model, kind, evidenceResults = null, checkFault = false, callerModel = null, escalated = false, outsideBlocked = false } = {}) {
  if (escalated || callerModel || outsideBlocked || !model) return null;
  const table = connector?.escalation;
  if (!table || typeof table !== 'object') return null;
  const target = typeof table[model] === 'string' ? table[model].trim() : '';
  if (!target || target === model) return null;
  if (!ESCALATING_KINDS.includes(kind)) return null;
  if (kind === 'failed-evidence' && (checkFault || checkTimedOut(evidenceResults))) return null;
  return target;
}

/** The route note for an escalated retry. */
export function escalationNote(from, to, kind) {
  return `escalated to ${to} after ${kind} on ${from} (connector escalation)`;
}
