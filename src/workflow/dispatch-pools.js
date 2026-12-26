// The pools that can take a step now, each with the model it would run:
// the enabled pools outside a spent window that pass the step's route, the
// caller's exact model and the pool's plan exclusions, with the tier's model
// resolved per pool (preparePools, selectedModel).
import { readOnlyRefusal } from './read-only.js';
import { modelBaseId, poolCanRunModel } from '../lib/model-pin.js';
import { modelFamily } from '../lib/model-family.js';
import { isFree, modelFamilyOf } from '../lib/route.js';
import { windowSpent } from '../meters/framework.js';
import { authHoldText } from '../lib/auth-hold.js';
import { coolActive } from '../lib/throttle-cool.js';
import { errorHoldActive } from '../lib/error-hold.js';
import { disabledModelsForPool, resolveDispatchModel, selectedModelsForTier } from '../lib/strategy.js';
import { poolPassesRoute } from './step-route.js';
import { rungServesLane } from '../lib/pool-lanes.js';

// The models this pool's plan was seen not to include (config.js attaches
// strategy.js planExclusionsForPool): passed over like a model turned off for
// this pool only. The pool itself stays pickable (doctrine 4).
export function planExcludedIds(pool) {
  return (Array.isArray(pool?.strategyPlanExcludedModels) ? pool.strategyPlanExcludedModels : [])
    .map((entry) => String(entry?.model ?? '').trim().toLowerCase())
    .filter(Boolean);
}

// A context-window selector (`[1m]`) runs the same model, so the plan's
// refusal of the base id covers it (model-pin.js modelBaseId).
export function planExcludes(pool, model) {
  const wanted = String(model ?? '').trim().toLowerCase();
  return planExcludedIds(pool).some((id) => id === wanted || modelBaseId(id) === modelBaseId(wanted));
}

// The pool's latest meter read said its sign-in is dead (a 401, or a 403 its
// provider called an auth error; config.js meterSignInFailed). It is out of
// this pick however old its cached numbers are, and back as soon as a read
// succeeds: nothing is remembered beyond that reading (doctrine 4).
export function meterSignInDead(pool, now = null) {
  return pool?.meterSignInFailed === true || authHoldActive(pool, now);
}

// A sign-in failure at dispatch (auth-hold.js) holds the pool for later runs,
// whatever the meter says; the list builder drops it once it has run out.
export function authHoldActive(pool, now = null) {
  const until = Date.parse(pool?.authHold?.until ?? '');
  return Number.isFinite(until) && (now == null || until > now);
}

export function meterSignInText(pool, now = Date.now()) {
  const parts = [];
  if (pool?.meterSignInFailed === true) parts.push(`sign-in failed (meter read ${pool?.meterError || 'auth'})`);
  if (authHoldActive(pool, now)) parts.push(authHoldText(pool.authHold, now));
  return parts.join(' · ') || `sign-in failed (meter read ${pool?.meterError || 'auth'})`;
}

function providerIdFromModel(model) {
  if (typeof model !== 'string') return null;
  const slash = model.indexOf('/');
  // `@cf/...` is a Workers AI namespace, not a provider id.
  if (slash <= 0 || model.startsWith('@')) return null;
  return model.slice(0, slash);
}

/**
 * Why a pool may not take this step because it takes build steps only with a
 * machine check (connector `buildsNeedCheck: true`), or null. A check is a
 * `command` or `schema` evidence item on the step (`run --check`, a program
 * step's `evidence`). Other lanes, and pools without the setting, are never
 * refused here. Added for the Cloudflare Workers AI pools (2026-11-24).
 */
export function buildCheckRefusal(pool, action) {
  const connector = pool?.connector ?? pool;
  if (connector?.buildsNeedCheck !== true || action?.lane !== 'build') return null;
  const checked = (action.evidence ?? []).some((item) => item?.type === 'command' || item?.type === 'schema');
  return checked ? null : `${pool.name} takes build steps only with a check (--check or command/schema evidence)`;
}

/**
 * Why a pool may not take a step that asks for its login's connected tools
 * (`connectedTools: true`, `run --connected-tools`), or null. Only a pool
 * whose connector declares `connectedTools` (the arguments that keep them
 * off) can turn them on; every other pool is left out, so the step goes to
 * the caller with this reason instead of running without them.
 */
export function connectedToolsRefusal(pool, action) {
  if (action?.connectedTools !== true) return null;
  const connector = pool?.connector ?? pool;
  return Array.isArray(connector?.connectedTools?.offArgs)
    ? null
    : `${pool.name} cannot start its login's connected tools (MCP servers) for a worker`;
}

export function preparePools(pools, action, effort, {
  preferredModel = null, strictPool = null, now = Date.now(),
  // Which pools COULD run this action were none at its limit: a pool with a
  // window at its limit (framework.js windowSpent) is still capable (it comes
  // back at its reset). Used to say when work can be retried, and to refuse
  // a pin or a route that can never run it.
  ignoreBurstGate = false,
  // The step's route (step-route.js resolveRouteFilter): a hard filter on
  // every list this builds, before any ranking (D18).
  routeFilter = null,
  // The pool a throttle backoff replays: its own cool-off must not block it
  // (throttle-cool.js); every other pick leaves a cooling pool out.
  coolExempt = null,
  // Leave cooling pools in: which pools a step would have were no pool
  // cooling (v2-dispatch.js, a pick that waits for a cool-off to end).
  ignoreCool = false,
  // Leave rung lane limits out: whether the limit alone keeps a pool out (dispatch-no-pool.js).
  ignoreRungLanes = false,
  // Who chose preferredModel: 'caller-model' (a pin) or 'connector-escalation'
  // (a retry moved to the connector's stronger model, escalation.js). Only a
  // caller pin skips a rung's lane limit.
  pinSource = 'caller-model',
} = {}) {
  const available = [];
  for (const pool of pools) {
    // A held pool, or one at its opt-in reserve (pool-limits.js), is left in:
    // the router drops it (route.js R14) and its reason names it, which a
    // filter here would hide ("why this pool").
    // A pinned pool is dispatched through a dispatch-time sign-in hold (the
    // caller chose it); its route reason names the hold (v2-dispatch.js).
    const signInDead = pool.meterSignInFailed === true || (authHoldActive(pool, now) && pool.name !== strictPool);
    // A pool cooling after a rate limit (throttle-cool.js) is out the same
    // way, except the caller's pin and the backoff replaying it.
    const cooling = !ignoreCool && coolActive(pool, now) && pool.name !== strictPool && pool.name !== coolExempt;
    // A pool held after provider errors in a row (error-hold.js) is out of
    // every pick, a pin, a gate retry and a backoff replay included.
    const errorHeld = errorHoldActive(pool, now);
    if (pool.enabled === false || (!ignoreBurstGate && (windowSpent(pool, now) || signInDead || cooling || errorHeld))) continue;
    if (routeFilter && !poolPassesRoute(pool, routeFilter)) continue;
    if (buildCheckRefusal(pool, action)) continue;
    if (connectedToolsRefusal(pool, action)) continue;
    // A read-only step goes only to a pool that can lock it (read-only.js).
    if (readOnlyRefusal(pool, action, { pins: { strictPool, routeFilter } })) continue;
    // A rung limited to some lanes (strategy set-rung --lanes) leaves the pool
    // out of this tier for other lanes; a caller's exact model pin is not held to it.
    // An action with no lane runs as chore, as everywhere else (v2-dispatch.js, pick-preview.js).
    if ((!preferredModel || pinSource !== 'caller-model') && !ignoreRungLanes && !rungServesLane(pool, effort, action?.lane ?? 'chore')) continue;
    const connector = pool.connector ?? pool;
    // A discovered provider clone represents one concrete credential and its
    // meter. Retargeting it to another provider-qualified model would make the
    // pool label and quota attribution untrue. An exact
    // model pin may therefore use only the clone for that provider ID.
    const pinnedProvider = providerIdFromModel(preferredModel);
    if (pinnedProvider && connector.profile?.providerId
      && connector.profile.providerId !== pinnedProvider) continue;
    // An exact model the caller asked for (a step's model, the run's pin)
    // replaces the tier's model: a pool runs it only when it can say it
    // runs that model (model-pin.js), whatever its tier selection holds.
    if (preferredModel && !poolCanRunModel(pool, preferredModel).ok) continue;
    if (preferredModel && planExcludes(pool, preferredModel)) continue;
    const assignment = pool.strategyAssignments?.[effort] ?? null;
    const modelPolicy = preferredModel ? { eligible: true, model: preferredModel, source: pinSource } : resolveDispatchModel(connector, effort, {
      assignment,
      excludedModels: [
        ...(pool.strategyExcludedModels ?? []),
        ...disabledModelsForPool({ disabledModels: pool.strategyDisabledModels }, pool.name),
        ...planExcludedIds(pool),
      ],
      allowedModels: selectedModelsForTier({
        modelTiers: pool.strategyModelTiers,
        configuredTiers: pool.strategyConfiguredTiers,
      }, pool.name, effort),
      excludeFree: pool.strategyFreeModels === 'never',
    });
    if (!modelPolicy.eligible) continue;
    // Free-ness is a property of the model selected for THIS effort tier, not
    // of the connector's launch-time default. The pool list may have been
    // built without an effortTier (workflow refreshes do that), so re-evaluate
    // against the resolved policy before the stall clock and router see it.
    const selectedModelForTier = modelPolicy.model ?? pool.freeModel ?? connector.model ?? null;
    const free = selectedModelForTier == null
      ? pool.free === true
      : isFree({
        ...pool,
        free: undefined,
        freeModel: selectedModelForTier,
        modelPolicy,
      });
    available.push({ ...pool, modelPolicy, free, freeModel: selectedModelForTier });
  }
  // A strict pin defines the complete dispatch universe.
  return strictPool
    ? available.filter((pool) => pool.name === strictPool)
    : available;
}

export function selectedModel(pool, effort, preferredModel = null) {
  if (preferredModel && !(pool.strategyExcludedModels ?? []).includes(preferredModel)) return preferredModel;
  const assignment = pool.strategyAssignments?.[effort] ?? null;
  return pool.modelPolicy?.model
    ?? (assignment?.pool === pool.name ? assignment.model : null)
    ?? null;
}

/**
 * The order a retry that moves pools tries them in, closest to what failed
 * first: (1) pools that would run the same model the failed attempt ran,
 * (2) pools that would run a model of the same family (`modelFamilies` in
 * the connector, e.g. another Opus), (3) every other pool. A sign-in failure
 * on one Claude account so goes to another Claude account on that model
 * before a different vendor. Pace still ranks the pools inside a tier, and
 * the dispatcher passes only the pools the router does not put last over the
 * whole list (a 5-hour forecast past 100%, near the 5-hour limit). The
 * list is already hard-filtered (route, pin, tier, spent windows); this is a
 * preference for one pick, never stored (doctrine 4).
 *
 * A failure that records no model (a sign-in that dies before any model
 * event; the packaged claude-code connector names none) uses the model the
 * failed pool would run for this tier, when that model is known. The order
 * is then the same as a known model. When it is not, pools of the same
 * provider (`modelFamilyOf`) come before the rest. A known model never
 * gains that provider tier: its order stays model, family, any.
 *
 * `failed` is `{ pool, model }` for the failed attempt (pool as picked).
 * Returns the non-empty tiers as `{ match, pools, failedModel }` (match:
 * 'model', 'family', 'provider' or 'any'). `failedModel` is the model the
 * tiers were built from, including one read off the failed pool.
 */
export function retryPoolTiers(pools, failed, effort, preferredModel = null) {
  const list = Array.isArray(pools) ? pools : [];
  const modelOf = (pool) => selectedModel(pool, effort, preferredModel) ?? (pool?.connector ?? pool)?.model ?? null;
  let failedModel = failed?.model && failed.model !== 'provider-default' ? failed.model : null;
  if (!failedModel && failed?.pool) {
    const tierModel = modelOf(failed.pool);
    if (tierModel && tierModel !== 'provider-default') failedModel = tierModel;
  }
  if (!list.length) return [];
  if (!failedModel && !failed?.pool) return [{ match: 'any', pools: list, failedModel: null }];
  const familyOf = (pool, model) => modelFamily(pool?.connector ?? pool, model)?.family ?? null;
  const failedBase = failedModel ? modelBaseId(failedModel) : null;
  const failedFamily = failedModel ? familyOf(failed.pool, failedModel) : null;
  // A known model keeps today's order. The provider tier exists only while
  // the model stays unknown.
  const failedProvider = failedModel ? null : modelFamilyOf(failed.pool);
  const tiers = { model: [], family: [], provider: [], any: [] };
  for (const pool of list) {
    const model = modelOf(pool);
    if (failedBase && model && modelBaseId(model) === failedBase) tiers.model.push(pool);
    else if (failedFamily && model && familyOf(pool, model) === failedFamily) tiers.family.push(pool);
    else if (failedProvider && modelFamilyOf(pool) === failedProvider) tiers.provider.push(pool);
    else tiers.any.push(pool);
  }
  return ['model', 'family', 'provider', 'any']
    .filter((match) => tiers[match].length)
    .map((match) => ({ match, pools: tiers[match], failedModel }));
}

/**
 * What the retry was kept to, for the route note ("retry kept to <this>").
 * A failure that recorded no model had its model read off the failed pool's
 * tier (`tier.failedModel`); the note says so rather than claiming the
 * attempt ran it.
 */
export function retryTierNote(tier, recordedModel, failedPool) {
  if (tier.match === 'provider') return `pools of the same provider as the failed attempt (${modelFamilyOf(failedPool)})`;
  const shown = tier.failedModel ?? recordedModel;
  const recorded = Boolean(recordedModel) && recordedModel !== 'provider-default';
  const what = tier.match === 'family' ? 'model family' : 'model';
  return recorded
    ? `pools running the same ${what} as the failed attempt (${shown})`
    : `pools running the ${what} the failed pool would run (${shown}); the attempt recorded none`;
}
