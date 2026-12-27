// What ruled each pool out of a step no pool took, and which pools lack
// the step's tier only because free models are off or the plan excludes
// the tier's model.
import { readOnlyRefusal } from './read-only.js';
import { poolCanRunModel } from '../lib/model-pin.js';
import { modelFamilyOf } from '../lib/route.js';
import { windowSpent } from '../meters/framework.js';
import { poolPassesRoute } from './step-route.js';
import { offLaneText, offRungLaneText, rungServesLane, servesLane } from '../lib/pool-lanes.js';
import { buildCheckRefusal, connectedToolsRefusal, meterSignInDead, meterSignInText, planExcludedIds, planExcludes, preparePools } from './dispatch-pools.js';

const STRATEGY_TIER_ORDER = ['low', 'medium', 'high'];

/**
 * The enabled pools that cannot take `effort` work only because free models
 * are off for them (`strategy set-free never`): each is prepared again with
 * free models allowed, and the ones that then qualify are returned.
 */
function freeModelsOffPools(allPools, action, effort, { preferredModel = null, pinSource = 'caller-model', strictPool = null, routeFilter = null, now } = {}) {
  const opts = { preferredModel, pinSource, strictPool, routeFilter, now, ignoreBurstGate: true };
  return allPools.filter((pool) => pool.enabled !== false && pool.strategyFreeModels === 'never'
    && !preparePools([pool], action, effort, opts).length
    && preparePools([{ ...pool, strategyFreeModels: 'allow' }], action, effort, opts).length);
}

/**
 * The enabled pools that cannot take `effort` work only because their plan
 * was seen not to include the tier's model (planExcludedModels): each is
 * prepared again without those plan facts, and the ones that then qualify
 * are returned.
 */
function planExcludedOffPools(allPools, action, effort, { preferredModel = null, pinSource = 'caller-model', strictPool = null, routeFilter = null, now } = {}) {
  const opts = { preferredModel, pinSource, strictPool, routeFilter, now, ignoreBurstGate: true };
  return allPools.filter((pool) => pool.enabled !== false && planExcludedIds(pool).length
    && !preparePools([pool], action, effort, opts).length
    && preparePools([{ ...pool, strategyPlanExcludedModels: [] }], action, effort, opts).length);
}

// A caller's exact model the plan excludes is named as that model, never as
// a missing tier.
function planOffText(pool, effort, preferredModel = null) {
  if (preferredModel && planExcludes(pool, preferredModel)) return `${preferredModel} is not in ${pool.name}'s plan`;
  return `${pool.name} has no ${effort}-tier model its plan includes (plan excludes ${planExcludedIds(pool).join(', ')})`;
}

/**
 * Why each enabled pool (passing `keep`) that would have the tier lacks it
 * now, one text per pool: free models off for it, or its plan without the
 * tier's model.
 */
export function tierOffReasons(allPools, action, effort, opts, keep = () => true) {
  const free = new Set(freeModelsOffPools(allPools, action, effort, opts).filter(keep).map((pool) => pool.name));
  const plan = new Set(planExcludedOffPools(allPools, action, effort, opts).filter(keep).map((pool) => pool.name));
  return allPools.flatMap((pool) => {
    if (free.has(pool.name)) return [`free models are off for ${pool.name}`];
    if (plan.has(pool.name)) return [planOffText(pool, effort, opts.preferredModel)];
    // A pool that has the tier but cannot start the connected tools the step asks for.
    if (keep(pool) && pool.enabled !== false && toolsAloneRefuse(pool, action, effort, opts)) return [connectedToolsRefusal(pool, action)];
    // A pool that has the tier but cannot lock a read-only step.
    if (keep(pool) && pool.enabled !== false && lockAloneRefuses(pool, action, effort, opts)) return [readOnlyRefusal(pool, action, { pins: opts })];
    // A pool that has the tier but takes builds only with a check (cf, 24 Nov).
    if (keep(pool) && pool.enabled !== false && checkWouldAdmit(pool, action, effort, opts)) return [buildCheckRefusal(pool, action)];
    // A pool whose rung for this tier serves other lanes only (set-rung --lanes).
    if (keep(pool) && pool.enabled !== false && rungLaneAlone(pool, action, effort, opts)) return [offRungLaneText(pool, effort)];
    return [];
  });
}

// True when the rung's lane limit is the only thing keeping this pool out: it
// would be admitted with the limit ignored (route, model, holds all as given).
function rungLaneAlone(pool, action, effort, opts) {
  const callerPin = opts.preferredModel && (opts.pinSource ?? 'caller-model') === 'caller-model';
  if (callerPin || rungServesLane(pool, effort, action?.lane ?? 'chore')) return false;
  return preparePools([pool], action, effort, { ...opts, ignoreRungLanes: true }).length > 0;
}

// True when the pool would take the step did it not ask for connected tools. A
// missing check is left out of the look: adding one would not start the tools.
function toolsAloneRefuse(pool, action, effort, opts) {
  if (!connectedToolsRefusal(pool, action)) return false;
  const plain = { ...action, connectedTools: undefined, evidence: [...(action?.evidence ?? []), { type: 'command' }] };
  return preparePools([pool], plain, effort, { ...opts, ignoreBurstGate: true }).length > 0;
}

// True when the pool would take the step were it not read-only.
function lockAloneRefuses(pool, action, effort, opts) {
  if (!readOnlyRefusal(pool, action, { pins: opts })) return false;
  const plain = { ...action, readOnly: undefined, connectedTools: undefined, evidence: [...(action?.evidence ?? []), { type: 'command' }] };
  return preparePools([pool], plain, effort, { ...opts, ignoreBurstGate: true }).length > 0;
}

function checkWouldAdmit(pool, action, effort, opts) {
  if (!buildCheckRefusal(pool, action)) return false;
  const checked = { ...action, evidence: [...(action?.evidence ?? []), { type: 'command' }] };
  return preparePools([pool], checked, effort, { ...opts, ignoreBurstGate: true }).length > 0;
}

/**
 * What ruled each enabled pool out of a step no pool took:
 * [{pool, provider, excluded, tiers, inRoute, onLane}], in pool order. The
 * first reason that applies is named: the pin, the lane, a failed probe, the
 * route's use/avoid lists, a provider the route is independent of, a spent
 * window, the tier (with the tiers the pool has on this lane), then a pool
 * closed with cap 0 (`closed`, a Set of names), then a hold
 * (a usage limit, a draining window), then the router's own reason for a
 * pool it refused (`notPicked`: {pools, why}). `tiers`, `inRoute` and `onLane` let the
 * route refusal name the other providers' pools.
 */
export function noPoolCandidates(allPools, action, effort, {
  lane, strictPool, preferredModel, pinSource = 'caller-model', routeFilter, failedProbes, onLane, held, now, ignoreBurstGate, notPicked = null, closed = null,
}) {
  const heldText = new Map(held.map((entry) => [entry.pool, entry.text]));
  const withoutIndependence = routeFilter ? { ...routeFilter, independentProviders: [] } : null;
  return allPools.filter((pool) => pool.enabled !== false).map((pool) => {
    const provider = modelFamilyOf(pool);
    const tiers = STRATEGY_TIER_ORDER.filter((tier) => preparePools([pool], action, tier, { preferredModel, pinSource, now, strictPool, ignoreBurstGate: true }).length);
    const inRoute = !withoutIndependence || poolPassesRoute(pool, withoutIndependence);
    const lanes = onLane(pool) && servesLane(pool, lane);
    const sharedWith = Object.entries(routeFilter?.independentOf ?? {}).filter(([, providers]) => providers.includes(provider)).map(([step]) => step);
    let excluded;
    if (strictPool && pool.name !== strictPool) excluded = `not the pinned pool ${strictPool}`;
    else if (!lanes) excluded = servesLane(pool, lane) ? `not on the ${lane} lane` : offLaneText(pool, lane);
    else if (failedProbes.has(pool.name)) excluded = 'failed its probe';
    else if (!inRoute) excluded = `outside the route (${routeFilter.summary})`;
    else if (readOnlyRefusal(pool, action, { pins: { strictPool, routeFilter } })) excluded = readOnlyRefusal(pool, action, { pins: { strictPool, routeFilter } });
    else if (connectedToolsRefusal(pool, action)) excluded = connectedToolsRefusal(pool, action);
    else if (buildCheckRefusal(pool, action)) excluded = buildCheckRefusal(pool, action);
    else if (sharedWith.length) excluded = `shares provider ${provider} with ${sharedWith.join(', ')}`;
    else if (meterSignInDead(pool, now)) excluded = meterSignInText(pool, now);
    else if (!ignoreBurstGate && windowSpent(pool, now)) excluded = 'a usage window is at its limit';
    else if (preferredModel && !poolCanRunModel(pool, preferredModel).ok) excluded = poolCanRunModel(pool, preferredModel).reason;
    else if (preferredModel && planExcludes(pool, preferredModel)) excluded = `${preferredModel} is not in ${pool.name}'s plan`;
    else if (!tiers.includes(effort) && freeModelsOffPools([pool], action, effort, { preferredModel, pinSource, now }).length) excluded = `free models are off for ${pool.name}`;
    else if (!tiers.includes(effort) && planExcludedOffPools([pool], action, effort, { preferredModel, pinSource, now }).length) excluded = planOffText(pool, effort, preferredModel);
    else if (!tiers.includes(effort) && rungLaneAlone(pool, action, effort, { preferredModel, pinSource, now, ignoreBurstGate: true })) excluded = offRungLaneText(pool, effort);
    else if (!tiers.includes(effort)) excluded = `no model on the ${effort} tier for ${lane} work (has ${tiers.length ? tiers.join(', ') : 'none'})`;
    else if (closed?.has(pool.name)) excluded = 'closed (pool cap 0)';
    else if (heldText.has(pool.name)) excluded = heldText.get(pool.name);
    else if (notPicked?.pools.includes(pool.name)) excluded = `not picked: ${notPicked.why}`;
    else excluded = 'capable, but no pick was made';
    return { pool: pool.name, provider, excluded, tiers, inRoute, onLane: lanes };
  });
}
