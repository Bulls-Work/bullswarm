// A pool that takes build steps only with a check (connector buildsNeedCheck)
// refuses an unchecked build with a reason that matches CHECK_REFUSAL
// (buildCheckRefusal in dispatch-pools.js). When any off-tier reason is such a
// refusal, the step's why leads with the check, not with "no enabled pool has
// a model on the tier", which would send the caller after the wrong fix
// (biweekly eval and strict reviews, 2026-11-28). Its own module so both
// no-pool-why.js and step-route.js can use it without an import cycle.

// read-only.js readOnlyRefusal; kept here so this module imports nothing.
const READ_ONLY_REFUSAL = /has no read-only mode|has a read-only mode from version|its read-only mode needs|takes a read-only step only when you name it/;
export const CHECK_REFUSAL = /takes build steps only with a check/;
// connectedToolsRefusal in dispatch-pools.js: the pool has the tier, so the
// why leads with the tools in the same way.
const TOOLS_REFUSAL = /cannot start its login's connected tools/;

/**
 * The reason text when any of `offTier` is a check refusal, or a refusal of
 * the connected tools the step asks for: those first, then the other off-tier
 * reasons, then the fix. Null when none is.
 */
export function checkRefusalWhy(offTier = []) {
  // A read-only step no pool can lock (read-only.js readOnlyRefusal).
  const locks = offTier.filter((text) => READ_ONLY_REFUSAL.test(text));
  if (locks.length) {
    const others = offTier.filter((text) => !READ_ONLY_REFUSAL.test(text));
    return `${[...locks, ...others].join('; ')}; route to a pool with a read-only mode (claude-code; agy when you name it) with a model on the tier, or take readOnly off the step`;
  }
  const tools = offTier.filter((text) => TOOLS_REFUSAL.test(text));
  if (tools.length) {
    const others = offTier.filter((text) => !TOOLS_REFUSAL.test(text));
    return `${[...tools, ...others].join('; ')}; route to a named Claude login (claude-code:<name>) with a model on the tier, or take connectedTools off the step`;
  }
  const checks = offTier.filter((text) => CHECK_REFUSAL.test(text));
  if (!checks.length) return null;
  const rest = offTier.filter((text) => !CHECK_REFUSAL.test(text));
  return `${[...checks, ...rest].join('; ')}; add a check or route to another pool`;
}
