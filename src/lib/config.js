// bullswarm config — merge connectors + state into runtime pool views.
//
// Meter precedence (doctrine M1):
//   1. live/cached provider reading (meter reader exists)
//   2. declared meter from state.json (labeled "declared")
//   3. unmetered (pace 0, neutral)
//
// Pace source (doctrine M2): the pacing object carries elapsed% computed
// from the provider's resets_at. Declared meters fall back to the local
// elapsed estimate and are visibly labeled.
//
// Declared reset (doctrine M2, operator path): a provider reading that
// carries usage but no reset for the pacing window is paced from
// `state.strategy.subscriptions[pool].resetsAt` when the operator declared
// one (`strategy set-subscription --resets-at`). The used% stays the
// provider's; only the window's end is declared, and `p.resetSource` says
// 'declared' (else 'provider') so every view can label it.
//
// Pacing window (doctrine M3): WHICH window paces a pool is the pool's own
// subscription window — `state.strategy.subscriptions[pool].quotaWindow`,
// else `connector.subscription.quotaWindow` — resolved here, where both the
// state and the connector are in hand, so a cache, stale or live reading is
// paced identically. `p.pacingWindow` names the window the numbers on the
// pool view actually came from.

import { activeAuthHolds } from './auth-hold.js';
import { activeCools } from './throttle-cool.js';
import { activeErrorHolds } from './error-hold.js';
import { loadState } from './state.js';
import { latestPoolToggle } from './pool-toggle.js';
import {
  FIVE_HOUR_NEAR_LIMIT_PCT, pacingWindowFor, pickPacingWindow, declaredResetPacing,
  guessedRefusalWindow, refusalResetKnown, windowPace, usedPctOf, WINDOW_MS,
} from '../meters/framework.js';
import { loadProviders } from './providers.js';
import { isFreeModel } from './usage.js';
import {
  configuredModel, disabledModelsForPool, freeModelsBanned, freeModelsSetting, planExclusionsForPool,
  resolveDispatchModel, selectedModelsForTier, STRATEGY_TIERS,
} from './strategy.js';
import { poolLabel } from './pool-labels.js';
import { isPoolHidden } from './pool-display.js';
import { resolvePoolLanes } from './pool-lanes.js';

/**
 * Every pool by name, from every loaded provider (src/lib/providers.js).
 * A provider that fails to load contributes nothing and never crashes a run;
 * `bullswarm setup` and `bullswarm provider list` surface its error.
 */
export function loadConnectors(bullswarmDir, opts = {}) {
  return loadProviders(bullswarmDir, opts).connectors;
}

/**
 * The same load as loadConnectors, keeping the provider entries (tier,
 * enabled, pools, error, displayName) for callers that report per provider.
 *
 * @returns {{ connectors: Record<string, object>, providers: object[] }}
 */
export function loadPoolProviders(bullswarmDir, opts = {}) {
  return loadProviders(bullswarmDir, opts);
}

/**
 * Whether a connector's pool is enabled, by the one rule both buildPools and
 * buildPoolsLive apply: a test-fixture pool is opt-IN (it must be switched on
 * explicitly), every other pool is opt-out.
 */
export function poolEnabled(conn, poolState) {
  return conn?.flags?.testFixture === true
    ? poolState?.enabled === true
    : poolState?.enabled !== false;
}

/**
 * Resolve the model that a pool would run for an effort tier, then expose the
 * connector-owned free declaration on the runtime view. Dispatch attaches the
 * full model policy again at its pick site; this projection is for pool views,
 * previews, and callers that build a list before dispatch.
 */
function freeSelection(connector, state, poolName, effortTier = null) {
  const strategy = state.strategy ?? {};
  const assignment = effortTier ? strategy.assignments?.[effortTier] ?? null : null;
  const policy = effortTier
    ? resolveDispatchModel(connector, effortTier, {
      assignment,
      excludedModels: [
        ...(strategy.excludedModels ?? []),
        ...disabledModelsForPool(strategy, poolName),
      ],
      allowedModels: selectedModelsForTier(strategy, poolName, effortTier),
      excludeFree: freeModelsBanned(strategy, poolName),
    })
    : null;
  const model = policy?.model
    ?? (assignment?.pool === poolName ? assignment.model : null)
    ?? configuredModel(connector);
  // Free models off for this pool: it never runs one, so it shows none.
  if (freeModelsBanned(strategy, poolName) && isFreeModel(connector, model)) return { model: null, free: false };
  return { model, free: isFreeModel(connector, model) };
}

/**
 * Free-ness is a property of (pool, effort tier), not of the pool: the same
 * pool can hold a free model on `medium` and a paid one on `high`. A caller
 * that names no tier still needs to see that — `bullswarm pools` is read
 * before any lane is chosen — so every tier is resolved for the view. Display
 * only: routing reads `pool.free`, the answer for the tier it is routing.
 */
function freeTiersFor(connector, state, poolName) {
  const tiers = {};
  for (const tier of STRATEGY_TIERS) {
    const { model, free } = freeSelection(connector, state, poolName, tier);
    if (free && model) tiers[tier] = model;
  }
  return tiers;
}

/**
 * Build the runtime pool list: connector + state + meter reading.
 * Meter readings are injected by the caller (async — readers poll the
 * network); this function stays sync so tests can build pools without I/O.
 */
export function buildPools(bullswarmDir, now = Date.now(), readings = {}, opts = {}) {
  // opts.state and opts.connectors let a caller that already loaded them hand
  // them in (buildPoolsLive); the defaults keep every other caller identical.
  // The state is read-only for this call.
  const state = opts?.state ?? loadState(bullswarmDir);
  const connectors = opts?.connectors ?? loadConnectors(bullswarmDir, opts);
  const effortTier = opts?.effortTier ?? null;
  const pools = [];
  for (const [name, conn] of Object.entries(connectors)) {
    const ps = state.pools[name] ?? {};
    const selected = freeSelection(conn, state, name, effortTier);
    // The lanes it serves: `strategy set-lanes` when set, else the connector's.
    const lanes = resolvePoolLanes(conn, state.strategy, name);
    const pool = {
      name,
      poolLabel: poolLabel(name, bullswarmDir),
      // `pools hide` (pool-display.js): meter views leave this pool out;
      // routing and every JSON output keep it. Present only when true.
      ...(isPoolHidden(name, bullswarmDir) ? { hiddenFromMeter: true } : {}),
      connector: conn,
      testFixture: conn.flags?.testFixture === true,
      enabled: poolEnabled(conn, ps),
      // Who last turned this pool on or off, when and why (pool-toggle.js);
      // null when no toggle was ever recorded.
      toggle: latestPoolToggle(state, name),
      // Operator limits (pool-limits.js): the hold list and the opt-in
      // reserve. Routing filters on them; views say why.
      hold: ps.hold && typeof ps.hold === 'object' ? { ...ps.hold } : null,
      reserve: ps.reserve && typeof ps.reserve === 'object' ? { ...ps.reserve } : null,
      // When the reading routing uses was taken (stale-meter decay, route.js).
      meterCapturedAt: null,
      costRank: conn.costRank ?? 5,
      lanes: lanes.lanes,
      lanesSource: lanes.source,
      capabilities: conn.capabilities ?? [],
      free: selected.free,
      freeModel: selected.model ?? null,
      freeTiers: freeTiersFor(conn, state, name),
      // meter fields filled below
      meterSource: 'none',
      usedPct: null,
      elapsedPct: null,
      pace: null,
      // Where the pacing reset came from: 'provider' | 'declared' | null.
      resetSource: null,
      // The subscription window that paces this pool, before any reading:
      // the operator's setting, else the connector's declaration, else null
      // (default order). Replaced below by the window a reading really used.
      pacingWindow: pacingWindowFor({
        connector: conn,
        subscription: state.strategy?.subscriptions?.[name] ?? null,
      }),
      burstGate: false,
      // 5h window (doctrine M3): gates routing, never paces it.
      fiveHourUsedPct: null,
      fiveHourResetsAt: null,
      nearFiveHourLimit: false,
      meterSnapshot: null,
      // A provider refusal can be stronger than the last readable meter. The
      // marker is persisted in that snapshot and projected here so every view
      // can say why the pool is blocked and when the next read may clear it.
      quotaRefusal: null,
      quotaRefusedAt: null,
      quotaRefusalResetsAt: null,
      quotaRefusalWindow: null,
      // A failed reader is still useful context when the snapshot is stale;
      // the CLI and Mod surface these without serializing an Error object.
      meterError: null,
      meterHoldUntil: null,
      subscription: {
        ...(conn.subscription ?? {}),
        ...(state.strategy?.subscriptions?.[name] ?? {}),
      },
      strategyAssignments: state.strategy?.assignments ?? {},
      strategyExcludedModels: state.strategy?.excludedModels ?? [],
      strategyModelTiers: state.strategy?.modelTiers ?? {},
      strategyConfiguredTiers: state.strategy?.configuredTiers ?? [],
      strategyRungLanes: state.strategy?.rungLanes ?? {},
      strategyDisabledModels: state.strategy?.disabledModels ?? {},
      // The models this pool's plan does not include (model-not-in-plan):
      // dispatch passes them over on this pool only.
      strategyPlanExcludedModels: planExclusionsForPool(state.strategy ?? {}, name),
      // 'allow' | 'never' (strategy set-free): under never, dispatch passes
      // resolveDispatchModel excludeFree so this pool never runs a free model.
      strategyFreeModels: freeModelsSetting(state.strategy ?? {}, name),
      // What the last `strategy refresh` found this pool can run (model-pin.js).
      discoveredModels: (state.strategy?.lastReport?.discoveries?.[name]?.models ?? [])
        .map((model) => model?.id).filter((id) => typeof id === 'string' && id),
    };
    pools.push(pool);
  }

  // A sign-in failure at dispatch holds the pool and its credential group
  // (auth-hold.js); the meter reading below never clears it.
  const authHolds = activeAuthHolds(state.pools, connectors, now);
  for (const p of pools) {
    if (authHolds[p.name]) p.authHold = authHolds[p.name];
  }
  // A rate limit cools the pool itself for a minute or more (throttle-cool.js).
  const cools = activeCools(state.pools, connectors, now);
  for (const p of pools) {
    if (cools[p.name]) p.throttleCool = cools[p.name];
  }
  // Provider errors in a row hold the pool itself (error-hold.js).
  const errorHolds = activeErrorHolds(state.pools, connectors, now);
  for (const p of pools) {
    if (errorHolds[p.name]) p.errorHold = errorHolds[p.name];
  }

  for (const p of pools) {
    if (!p.enabled) continue;
    const ps = state.pools[p.name] ?? {};
    const reading = readings[p.name] ?? null;
    if (reading) {
      p.meterCapturedAt = typeof reading.snapshot?.captured_at === 'string' ? reading.snapshot.captured_at : null;
      p.meterError = typeof reading.meterError === 'string' && reading.meterError
        ? reading.meterError
        : shortMeterError(reading.error);
      p.meterHoldUntil = Number.isFinite(reading.holdUntil) ? reading.holdUntil : null;
      // The latest meter read said the sign-in is dead (a 401, or an auth
      // 403): the pool is out of every pick until a read succeeds
      // (dispatch-pools.js meterSignInDead). Nothing outlives that reading.
      if (reading.signInFailed === true) p.meterSignInFailed = true;
      // meterError 'expired': when the login's access key lapsed.
      if (Number.isFinite(reading.keyExpiresAt)) p.meterKeyExpiresAt = new Date(reading.keyExpiresAt).toISOString();
      p.quotaRefusal = reading.quotaRefusal ?? reading.snapshot?.quota_refusal ?? null;
      if (p.quotaRefusal && typeof p.quotaRefusal === 'object') {
        p.quotaRefusedAt = p.quotaRefusal.refusedAt ?? p.quotaRefusal.refused_at ?? null;
        p.quotaRefusalResetsAt = p.quotaRefusal.resetsAt ?? p.quotaRefusal.resets_at ?? null;
        p.quotaRefusalWindow = p.quotaRefusal.window ?? null;
      }
    }
    // The 5h gate is independent of the pacing window: a reading may carry a
    // 5h utilization with no weekly/monthly window to pace by, and routing
    // still has to see that the pool is close to its 5h limit.
    if (reading) {
      const fiveHour = fiveHourFromReading(reading, now);
      p.fiveHourUsedPct = fiveHour.usedPct;
      p.fiveHourResetsAt = fiveHour.resetsAt;
      p.nearFiveHourLimit = fiveHour.nearLimit;
      p.burstGate = fiveHour.resetPassed ? false : reading.burstGate === true;
    }
    const paced = pacedReading(reading, p.pacingWindow)
      // Provider usage with no provider reset: the operator-declared reset
      // ends the window (M2, operator path). Provider truth stays first.
      ?? declaredResetPacing(reading?.snapshot, {
        pacingWindow: p.pacingWindow,
        resetsAt: p.subscription?.resetsAt ?? null,
        nowMs: now,
      });
    if (paced) {
      // Provider-truth path (M1/M2)
      p.meterSource = reading.source; // live | cache | stale
      p.resetSource = paced.resetSource ?? 'provider';
      p.usedPct = paced.pacing.usedPct;
      p.elapsedPct = paced.pacing.elapsedPct;
      p.pace = paced.pacing.surplus; // surplus = elapsed − used
      p.paceResetsAt = paced.pacing.resetsAt;
      p.pacingWindow = paced.window;
      p.meterSnapshot = reading.snapshot ?? null;
    } else if (reading?.source === 'quota-refusal') {
      // A five-hour-only provider has no pacing score, but its synthetic 100%
      // gate is still authoritative when its reset was named or measured.
      // Keep the refusal source and snapshot so the Budget page and `bullswarm
      // pools` do not fall back to a stale declared percentage or call this
      // pool unmetered. A marker whose reset was guessed says the pool was
      // refused and nothing more: no 100% is projected from it.
      p.meterSource = 'quota-refusal';
      p.meterSnapshot = reading.snapshot ?? null;
      p.burstGate = reading.burstGate === true;
      if (refusalResetKnown(p.quotaRefusal)
        && (p.quotaRefusalWindow === 'weekly' || p.quotaRefusalWindow === 'monthly')) {
        const selected = p.quotaRefusalWindow === 'monthly'
          ? reading.snapshot?.monthly
          : reading.snapshot?.seven_day;
        p.usedPct = usedPctOf(selected?.utilization) ?? 100;
        p.pacingWindow = p.quotaRefusalWindow;
        p.elapsedPct = null;
        p.pace = -100;
        p.paceResetsAt = selected?.resets_at ?? p.quotaRefusalResetsAt;
      }
    } else if (fiveHourOnlyPace(reading, now)) {
      // A seat whose provider reports a 5h window and nothing longer (a Claude
      // Team seat: `seven_day` null) loses whatever a 5h window leaves unused,
      // so that window paces it — the one exception to "5h only gates" (M3).
      // A window not yet opened, or one already reset, is wholly unspent.
      const fiveHour = fiveHourOnlyPace(reading, now);
      p.meterSource = reading.source;
      p.resetSource = 'provider';
      p.usedPct = fiveHour.usedPct;
      p.elapsedPct = fiveHour.elapsedPct;
      p.pace = fiveHour.surplus;
      p.paceResetsAt = fiveHour.resetsAt;
      p.pacingWindow = '5h';
      p.meterSnapshot = reading.snapshot ?? null;
    } else {
      // Declared / unmetered fallback
      const meter = { ...(p.connector.meter ?? {}), ...(ps.meter ?? {}) };
      const declaredUsed = usedPctOf(meter.usedPct);
      if (meter.type !== 'none' && declaredUsed != null) {
        p.meterSource = 'declared';
        p.usedPct = declaredUsed;
        // Without resets_at, elapsed is unknown → surplus is just −used,
        // which still ranks pools by remaining headroom honestly.
        p.pace = -declaredUsed;
      } else {
        p.meterSource = 'none';
        p.pace = 0;
      }
    }
  }
  return { state, connectors, pools };
}

function shortMeterError(error) {
  const status = Number(error?.status);
  if (Number.isFinite(status) && status > 0) return String(Math.trunc(status));
  if (typeof error?.code === 'string' && error.code.trim()) return error.code.trim();
  const message = error?.message ? String(error.message).trim() : '';
  if (!message) return null;
  return message.length > 80 ? `${message.slice(0, 77)}…` : message;
}

/**
 * The window of a reading that paces this pool, and its name.
 *
 * `reading.windows` carries every window the provider reported, so the choice
 * is made here rather than re-deriving it: 'monthly' takes monthly and falls
 * back to weekly, anything else keeps the historical weekly-first order.
 * A reading assembled without `windows` (a hand-built one, or an older code
 * path) still carries `pacing`, which is used as-is — its window name is
 * whatever the producer labeled, else the pool's declaration.
 *
 * @returns {{pacing: object, window: 'weekly'|'monthly'|null}|null}
 */
function pacedReading(reading, pacingWindow) {
  if (!reading) return null;
  if (reading.windows) {
    const chosen = pickPacingWindow(reading.windows, pacingWindow);
    if (chosen.pacing) return chosen;
  }
  if (!reading.pacing) return null;
  return { pacing: reading.pacing, window: reading.pacingWindow ?? pacingWindow ?? null };
}

/**
 * The pace of a pool whose provider reported a 5h window and no weekly or
 * monthly one, or null. An idle window (no reset named, or the named reset
 * already passed) reads used 0 and surplus 100: none of it has been spent.
 */
export function fiveHourOnlyPace(reading, nowMs = Date.now()) {
  const snapshot = reading?.snapshot;
  if (!snapshot || reading.source === 'quota-refusal') return null;
  const reported = (window) => window && typeof window === 'object'
    && (usedPctOf(window.utilization) != null || (window.resets_at ?? null) != null);
  if (reported(snapshot.seven_day) || reported(snapshot.monthly)) return null;
  const raw = guessedRefusalWindow(snapshot.five_hour) ? null : snapshot.five_hour;
  const usedPct = usedPctOf(raw?.utilization);
  const resetsAtMs = Date.parse(raw?.resets_at ?? '');
  // No number, unless the sampler blanked it because the window has reset.
  if (usedPct == null && !(resetsAtMs <= nowMs)) return null;
  if (!Number.isFinite(resetsAtMs) || resetsAtMs <= nowMs) {
    return { usedPct: 0, elapsedPct: null, surplus: 100, resetsAt: null };
  }
  return windowPace({ usedPct, resetsAtMs, windowMs: WINDOW_MS['5h'], nowMs });
}

/**
 * 5h window fields from a meter reading. Prefers the flat fields paceSnapshot
 * produces and falls back to the raw snapshot, so a reading assembled by an
 * older code path still reports a real 5h number instead of null.
 */
export function fiveHourFromReading(reading, nowMs = Date.now()) {
  // A refusal marker's guessed 5h window is not a reading (framework.js).
  const raw5h = guessedRefusalWindow(reading?.snapshot?.five_hour) ? null : reading?.snapshot?.five_hour;
  // Capped at 100 for display and routing: 150 is a pool over its limit, shown as 100.
  const rawUsed = usedPctOf(reading?.fiveHourUsedPct) ?? usedPctOf(raw5h?.utilization);
  const usedPct = rawUsed == null ? null : Math.min(100, rawUsed);
  const raw = reading?.fiveHourResetsAt ?? raw5h?.resets_at ?? null;
  const resetsMs = typeof raw === 'string' ? Date.parse(raw) : NaN;
  // The reading's window has reset since it was taken (seen 2026-10-14
  // 23:00:41Z: a 22:58 reading of kipwise at 76% with resets_at 23:00 kept it
  // NEAR-5H-LIMIT): until a new reading lands it is 0% of a fresh window,
  // whose reset nobody has reported yet. A sampler may blank the number at that
  // moment and keep the past reset (`window_reset`, seen 2026-12-22
  // 21:21Z): the same window, so the same answer. Read as unknown, it left the
  // login on the old window's forecast (100%), ranked last just when it opened.
  if (Number.isFinite(resetsMs) && resetsMs <= nowMs) {
    return { usedPct: 0, resetsAt: null, nearLimit: false, resetPassed: true };
  }
  return {
    usedPct,
    resetsAt: Number.isFinite(resetsMs) ? new Date(resetsMs).toISOString() : null,
    nearLimit: usedPct != null && usedPct >= FIVE_HOUR_NEAR_LIMIT_PCT,
  };
}

/**
 * Async variant that fetches live readings for pools with readers.
 */
export async function buildPoolsLive(bullswarmDir, now = Date.now(), {
  force = false, getReadings, onProviderProgress, packaged = false, effortTier = null, only = null,
} = {}) {
  const state = loadState(bullswarmDir);
  // One provider-registry scan for the whole call: the same object feeds the
  // meter readers (getAllMeterReadings honours opts.providers) and the pool
  // build, instead of each loading the registry again.
  const { providers, connectors } = loadPoolProviders(bullswarmDir, { packaged });
  // Poll only the pools whose readings can be used (D6). The loop above
  // already skips disabled pools when it applies readings, so asking for
  // theirs read a credential and called a provider usage endpoint for a
  // number that was thrown away — on every `pools`, every `run` and every
  // 15-second V2 refresh.
  // `only` (pools --pool) narrows the reads to the named pools, so a sampler
  // that already holds the others does not make the provider calls again.
  const wanted = Array.isArray(only) && only.length ? new Set(only) : null;
  const names = Object.keys(connectors)
    .filter((name) => poolEnabled(connectors[name], state.pools?.[name] ?? {}))
    .filter((name) => !wanted || wanted.has(name));
  const readings = getReadings
    ? await getReadings(names, {
      force, nowMs: now, onProgress: onProviderProgress,
      // A pool's declared subscription (set-subscription) reaches its
      // provider's readUsage as ctx.subscription, e.g. the plan total a
      // used-USD figure is read against; see readerFor.
      subscriptions: state.strategy?.subscriptions ?? {},
      bullswarmDir,
      providers,
    })
    : {};
  // Forward the loader options: the pool list this returns must come from the
  // same tiers the polling decision above was made against, or a caller that
  // asked for the packaged tiers would poll them and then get none back.
  const built = buildPools(bullswarmDir, now, readings, { packaged, effortTier, connectors, state });
  return wanted ? { ...built, pools: built.pools.filter((p) => wanted.has(p.name)) } : built;
}
