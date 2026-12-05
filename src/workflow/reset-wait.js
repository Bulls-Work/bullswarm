// A step waiting for its pool's usage reset is stored as status `pending`
// with `resetWait.notBefore` set (v2-runtime.js resetHolds). Every screen and
// output that names such a step reads it through here, so they agree on what
// "waiting" means and on how the time reads.

/** Whether this step's runtime record is waiting for its pool's reset. */
export function isResetHeld(runtime) {
  return runtime?.status === 'pending' && Boolean(runtime?.resetWait?.notBefore);
}

/** The steps waiting for a reset, in state order: [{ id, until, why }]. */
export function resetWaitingSteps(state) {
  return (state?.actions ?? []).filter(isResetHeld).map((runtime) => ({
    id: runtime.id,
    until: runtime.resetWait.notBefore,
    why: runtime.resetWait.why ?? null,
  }));
}

// Human deadline: HH:MM local when the deadline falls on the same calendar
// day as `now`, else the full ISO timestamp so the date is never ambiguous.
export function formatDeadline(untilIso, now, { seconds = false } = {}) {
  if (!untilIso) return 'unknown';
  const until = new Date(untilIso);
  if (Number.isNaN(until.getTime())) return 'unknown';
  const reference = now instanceof Date ? now : new Date(now);
  const sameDay = until.getFullYear() === reference.getFullYear()
    && until.getMonth() === reference.getMonth()
    && until.getDate() === reference.getDate();
  if (!sameDay) return untilIso;
  const clock = `${String(until.getHours()).padStart(2, '0')}:${String(until.getMinutes()).padStart(2, '0')}`;
  return seconds ? `${clock}:${String(until.getSeconds()).padStart(2, '0')}` : clock;
}

/** `<step> waiting for its pool's usage reset · runs again at <time>` */
export function resetWaitText(step, now = new Date()) {
  return `${step.id} waiting for its pool's usage reset · runs again at ${formatDeadline(step.until, now)}`;
}
