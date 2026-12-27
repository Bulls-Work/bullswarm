// The kernel's first routing pick for one step, without spawning anything
// (`bullswarm run --dry-run`, 0.37.0).
//
// The pick is made the way dispatchV2Action makes a step's first pick in a
// marked run: the same pool preparation (a window at its limit, the step's
// route, the effort tier's models), the same "expiring but draining" rule,
// the same forecast and the same router call with the caller never eligible.
// No probe runs and nothing is written: no ledger entry, no decision log.

import { join } from 'node:path';

import { poolsAtCap, readCaps } from '../lib/caps.js';

import { argvWithModel, connectorForStep } from '../lib/worker-argv.js';
import { expiringSoonView, pickPool, staleAdjusted } from '../lib/route.js';
import { attachForecast, forecastRecord, inflightPenaltyFrom, poolMetersDir } from '../lib/forecast.js';
import { poolsWithSlotFreed } from '../lib/spend.js';
import { resolveLeanDecisionLog } from '../lib/state.js';
import { expectedMinutesFromSpendModel } from '../lib/assignments.js';
import { isReasoningLevel, resolveReasoningLevel } from '../lib/reasoning.js';
import { DEFAULT_EFFORT_BY_LANE } from './action-validator.js';
import { COOL_STEP_JITTER_MS, MARKED_THROTTLE_MAX_WAIT_MS, closedPoolsWhy, tierOffV2DispatchReasons, prepareV2DispatchPools, selectedV2DispatchModel } from './v2-dispatch.js';
import { resolveRouteFilter, routeOffLaneTexts, routeUnavailableWhy } from './step-route.js';
import { lanesOf, offLaneText } from '../lib/pool-lanes.js';
import { holdPins } from '../lib/pool-limits.js';
import { readOnlyBlock, readOnlyVersionUnknown } from './read-only.js';
import { closedFirst, coolPart, drainingPart, errorHoldPart, heldEntry, modelPinWhy, noPoolFailureKind, noPoolWhy, operatorLimitPart, operatorLimitParts, signInPart, spentWindowPart } from './no-pool-why.js';

/**
 * When a capable pool can take the step again: `{ wouldRefuse, retryAfter, opens }`.
 * A pool is back when the last of its reasons ends; one with a reason that
 * has no end still to come (closed, signed out) has no time and is named in
 * `opens`. `wouldRefuse` is what `bullswarm run` does with it (door.js): false
 * when dispatch would wait out a rate-limit cool-off, or no pool is set up.
 * `neverFits` says no pool could take the step on any day (a mode, a lane or a
 * model none offers). A tool version that could not be read is no "never": it
 * is read again a few minutes later (tool-version.js).
 */
function roomAhead({ pools, action, effort, lane, now, routeFilter, forecastOf, drainingAmong, capsPools }) {
  const prepare = (how, list = pools) => prepareV2DispatchPools(list, action, effort, { now, routeFilter, preferredModel: action.model ?? null, ...how });
  const closed = (pool) => capsPools[pool.name] === 0;
  const capable = prepare({ ignoreBurstGate: true }).filter((pool) => lanesOf(pool, [lane]).includes(lane));
  // Asked over every capable pool: one out for another reason can be nearly spent too.
  const viewed = new Map(forecastOf(capable).map((pool) => [pool.name, pool]));
  const draining = drainingAmong([...viewed.values()]);
  const limits = (pool) => operatorLimitParts(pool, now, holdPins({ routeFilter }));
  const reasons = (pool) => [signInPart(pool, now), spentWindowPart(pool, now), ...limits(pool), errorHoldPart(pool, now), coolPart(pool, now)].filter(Boolean);
  // Two more that a later look can judge otherwise: nearly spent, and a
  // reserve reached only as the router sees the pool, with the charge for an
  // old reading (staleAdjusted) and the work in flight: no known end.
  const byForecast = (pool) => [
    ...(draining.has(pool.name) ? [drainingPart(draining.get(pool.name))] : []),
    ...(limits(staleAdjusted(viewed.get(pool.name), now)).length > limits(pool).length ? [['at its reserve by forecast (an old meter reading or work in flight)', null, false]] : []),
  ];
  const opens = [];
  const backs = [];
  for (const pool of capable) {
    if (closed(pool)) {
      opens.push(`${pool.name}: closed (pool cap 0), until its owner raises the cap (bullswarm caps show)`);
      continue;
    }
    const parts = [...reasons(pool), ...byForecast(pool)];
    const untimed = parts.find(([, back]) => back == null || back <= now);
    if (parts.length && !untimed) backs.push(Math.max(...parts.map(([, back]) => back)));
    else opens.push(`${pool.name}: ${untimed ? untimed[0] : 'refused by the router'}, no time known`);
  }
  const unread = pools.filter((pool) => readOnlyVersionUnknown(pool, action));
  const maybe = capable.length ? [] : prepare({ ignoreBurstGate: true }, unread.map((pool) => ({ ...pool, toolVersion: readOnlyBlock(pool).minVersion })))
    .filter((pool) => lanesOf(pool, [lane]).includes(lane));
  for (const pool of maybe) opens.push(`${pool.name}: its tool version could not be read; it is read again within 5 minutes, no time known`);
  // As dispatch, which asks this over the pools of every lane: when all are
  // only cooling, the step waits once for the soonest end within
  // MARKED_THROTTLE_MAX_WAIT_MS and picks again from all of them. Worth it
  // only when one is back by then; as there, the forecast does not count
  // before the second pick.
  const ends = prepare({ ignoreCool: true }).map((pool) => Date.parse(pool.throttleCool?.until ?? ''));
  const soonest = Math.min(...ends);
  const waits = ends.length > 0 && ends.every((end) => end > now) && soonest - now <= MARKED_THROTTLE_MAX_WAIT_MS
    && capable.some((pool) => !closed(pool) && reasons(pool).every(([, back]) => back != null && back <= soonest + COOL_STEP_JITTER_MS));
  return {
    wouldRefuse: pools.length > 0 && !waits,
    ...(pools.length && !capable.length && !maybe.length ? { neverFits: true } : {}),
    retryAfter: backs.length ? new Date(Math.min(...backs)).toISOString() : null,
    opens,
  };
}

/**
 * Why no pool was picked, as dispatchV2Action says it for a marked step that
 * cannot start (no-pool-why.js): a capable pool at a spent window or nearly
 * spent first, then the route, then a missing tier model.
 */
function noPickWhy({ pools, action, lane, effort, now, routeFilter, draining, routerWhy, capsPools = {} }) {
  const preferredModel = action.model ?? null;
  const pinWhy = modelPinWhy(pools, preferredModel);
  if (pinWhy) return { why: pinWhy, failureKind: 'unavailable' };
  const capable = prepareV2DispatchPools(pools, action, effort, { now, routeFilter, preferredModel, ignoreBurstGate: true })
    .filter((pool) => lanesOf(pool, [lane]).includes(lane));
  const held = [];
  for (const pool of capable) {
    const parts = [signInPart(pool, now), spentWindowPart(pool, now), operatorLimitPart(pool, now, holdPins({ routeFilter })), draining.has(pool.name) ? drainingPart(draining.get(pool.name)) : null].filter(Boolean);
    // A cool-off is a reason only when no usage limit holds the pool.
    const cool = parts.some((part) => part[2]) ? null : coolPart(pool, now);
    if (cool) parts.push(cool);
    const errorHeld = errorHoldPart(pool, now);
    if (errorHeld) parts.push(errorHeld);
    if (parts.length) held.push(heldEntry(pool.name, parts));
  }
  // As dispatch: the pools closed with cap 0 are named first.
  held.splice(0, held.length, ...closedFirst(capable, capsPools, held));
  const failureKind = noPoolFailureKind(capable.length, held);
  if (held.length) {
    const why = noPoolWhy({ capableCount: capable.length, held, failureKind, lane, effort });
    // As dispatch: beside a closed pool, the open pools the router refused
    // are named with its reason.
    const heldNames = new Set(held.map((entry) => entry.pool));
    const notPicked = capable.filter((pool) => !heldNames.has(pool.name)).map((pool) => pool.name);
    const closedNamed = held.some((entry) => capsPools[entry.pool] === 0);
    return { why: closedNamed && notPicked.length && routerWhy ? `${why}; ${notPicked.join(', ')} not picked: ${routerWhy}` : why, failureKind };
  }
  if (capable.length) return { why: routerWhy, failureKind };
  const offTier = tierOffV2DispatchReasons(pools, action, effort, { preferredModel, routeFilter, now },
    (pool) => lanesOf(pool, [lane]).includes(lane));
  const offLane = routeOffLaneTexts(pools, routeFilter, lane);
  if (offLane.length) return { why: routeUnavailableWhy(routeFilter, { lane, effort, offLane }), failureKind };
  // As dispatch: the route is the reason only when it kept out a pool that
  // serves the lane and has the tier (review xzg4ws on #162).
  if (routeFilter && prepareV2DispatchPools(pools, action, effort, { now, preferredModel, ignoreBurstGate: true })
    .some((pool) => lanesOf(pool, [lane]).includes(lane))) {
    return { why: routeUnavailableWhy(routeFilter, { lane, effort, offTier }), failureKind };
  }
  const offLaneTiered = prepareV2DispatchPools(pools, action, effort, { now, routeFilter, preferredModel, ignoreBurstGate: true })
    .filter((pool) => !lanesOf(pool, [lane]).includes(lane)).map((pool) => offLaneText(pool, lane));
  return { why: noPoolWhy({ capableCount: 0, held, failureKind, lane, effort, offTier, offLane: offLaneTiered }), failureKind };
}

/**
 * `action` is a normalised v3 step (program-v3.js). `coreState` is the loaded
 * state.json (decision log, strategy, config); `runReasoning` the run-wide level. Returns the preview document:
 * `{ ok, why, routeWhy, routeCandidates, candidates, forecast, pick, reasoning }`
 * (plus `waitsForSlot: [{pool, running, max}]` when only pools at their cap
 * could take the step, so a real run waits for a slot first),
 * with no `pick`, a `failureKind` (quota or unavailable) and roomAhead's
 * `wouldRefuse`, `retryAfter` and `opens` when no pool can take the step now.
 */
export async function previewStepPick({ action, pools, bullswarmDir, coreState, targetDir, runReasoning = null, now = Date.now() }) {
  const lane = action.lane ?? 'chore';
  const effort = action.effort ?? DEFAULT_EFFORT_BY_LANE[lane] ?? 'medium';
  const routeFilter = resolveRouteFilter({ attempts: [], intent: { cwd: targetDir } }, action, pools);
  const decisionLog = resolveLeanDecisionLog(coreState?.decisionLog, bullswarmDir);
  const inflightPenaltyPct = inflightPenaltyFrom(coreState);
  // expectedMinutesFor skips stopped and stalled rows itself (isDurationSample).
  const expected = await expectedMinutesFromSpendModel({ lane, effort }, { decisionLog });
  const prepared = prepareV2DispatchPools(pools, action, effort, { now, routeFilter, preferredModel: action.model ?? null });
  // The kernel keeps a draining pool off a marked step unless the caller named it.
  const named = routeFilter?.usePools?.length === 1 ? routeFilter.usePools[0] : null;
  // As the kernel's drainingAt: pool name -> { until, forecast }.
  const forecastOf = (list) => attachForecast(list.map((pool) => ({ ...pool })), bullswarmDir, { now, decisionLog });
  const drainingAmong = (viewed) => {
    const found = new Map();
    for (const pool of viewed) {
      if (pool.name === named) continue;
      const view = expiringSoonView(pool, { now, candidateMinutes: expected.expectedMinutes, inflightPenaltyPct });
      if (view.state !== 'draining') continue;
      const until = Date.parse(pool.paceResetsAt ?? '');
      found.set(pool.name, { until: Number.isFinite(until) ? until : null, forecast: view.forecast });
    }
    return found;
  };
  const draining = drainingAmong(forecastOf(prepared));
  // As dispatch: a pool capped at 0 is closed and leaves the pick; with no
  // open pool left the step cannot start (caps.js, weekly review 2026-12-05).
  const capsNow = readCaps(bullswarmDir);
  const room = () => roomAhead({ pools, action, effort, lane, now, routeFilter, forecastOf, drainingAmong, capsPools: capsNow.pools });
  // Dispatch keeps the draining pools out before this check, so a step whose
  // only open pools are draining stops on the closed ones there too.
  const undrained = prepared.filter((pool) => !draining.has(pool.name));
  const closedPools = undrained.filter((pool) => capsNow.pools[pool.name] === 0);
  const closed = closedPools.map((pool) => pool.name);
  const routingPools = undrained.filter((pool) => capsNow.pools[pool.name] !== 0);
  if (closed.length && !routingPools.length) {
    // As dispatch: a pin the caller made on every closed pool is named.
    const why = closedPoolsWhy(closedPools, holdPins({ routeFilter }));
    return { ok: false, dryRun: true, why, failureKind: 'unavailable', ...room(), routeWhy: null, routeCandidates: [], candidates: [] };
  }
  attachForecast(routingPools, bullswarmDir, { now, decisionLog });
  const configuredAssignment = pools.find((pool) => pool.strategyAssignments?.[effort])?.strategyAssignments?.[effort] ?? null;
  const routeOn = (list) => pickPool(lane, list, {
    preferredPool: configuredAssignment?.pool ?? null,
    effortTier: effort,
    now,
    candidateMinutes: expected.expectedMinutes,
    inflightPenaltyPct,
    routeNote: routeFilter?.summary || null,
    // The route's use lists are pins an allow-pinned hold lets through (R14).
    routeFilter,
  });
  // As dispatch (caps.js C6, F2): a pool running its cap of attempts sits out
  // the pick. When the step could go only to full pools (none open, or the
  // router refuses the open ones), dispatch waits for a slot and picks again:
  // the preview names the pick it would make among the full pools and says
  // it waits first.
  const names = new Set(routingPools.map((pool) => pool.name));
  const full = new Map([...poolsAtCap(capsNow, new Map(routingPools.map((pool) => [pool.name, pool.inflight?.count ?? 0])))]
    .filter(([name]) => names.has(name)));
  const open = routingPools.filter((pool) => !full.has(pool.name));
  let route = open.length ? routeOn(open) : null;
  let waitsForSlot = null;
  let capNote = '';
  if (full.size && !route?.pick) {
    // As dispatch F2: the router is asked over the full pools as they will
    // be once a slot frees (spend.js poolsWithSlotFreed). A pool refused only
    // for what the work holding its slot projects waits; one a freed slot
    // would not open (a hold, a reserve already reached) is no pool free
    // (reviews n4bcia on #156, th5dka on #157).
    const waiting = routeOn(poolsWithSlotFreed(routingPools.filter((pool) => full.has(pool.name)), { historyDir: poolMetersDir(bullswarmDir), decisionLog, nowMs: now }));
    if (waiting.pick) {
      route = waiting;
      waitsForSlot = [...full].map(([pool, view]) => ({ pool, running: view.count, max: view.max }));
      capNote = ` · waits for a slot first: ${waitsForSlot.map((item) => `${item.pool} ${item.running}/${item.max}`).join(', ')} (pool cap)`;
    }
  } else if (full.size) {
    capNote = ` · at pool cap, sat out: ${[...full].map(([name, view]) => `${name} ${view.count}/${view.max}`).join(', ')}`;
  }
  route ??= routeOn(routingPools);
  if (!route.pick) {
    const { why, failureKind } = noPickWhy({ pools, action, lane, effort, now, routeFilter, draining, routerWhy: route.why, capsPools: capsNow.pools });
    return { ok: false, dryRun: true, why, failureKind, ...room(), routeWhy: route.why, routeCandidates: route.candidates, candidates: route.candidates };
  }
  const pool = route.pick.connector;
  const connector = pool.connector ?? pool;
  const model = selectedV2DispatchModel(pool, effort, action.model ?? null);
  const reasoning = resolveReasoningLevel({
    connector,
    tier: effort,
    model,
    strategy: coreState?.strategy ?? null,
    runOverride: runReasoning,
    actionOverride: isReasoningLevel(action.reasoning) ? action.reasoning : null,
  });
  const notes = `${closed.length ? ` · ${closed.join(', ')} closed (pool cap 0)` : ''}${capNote}`;
  return {
    ok: true,
    dryRun: true,
    why: `${route.why}${notes}`,
    routeWhy: `${route.why}${notes}`,
    ...(waitsForSlot ? { waitsForSlot } : {}),
    routeCandidates: route.candidates,
    forecast: forecastRecord(route, connector.name),
    candidates: route.candidates,
    pick: {
      pool: connector.name,
      // As the attempt record names it (dispatchV2Action).
      model: model ?? connector.model ?? null,
      // The run's id is chosen when it starts; the file name is the first attempt's.
      // As the worker would start: a step that asks for connected tools runs
      // without the arguments that keep them off (connectorForStep).
      command: argvWithModel(connectorForStep(connector, action), {
        taskFile: join(bullswarmDir, 'workflows', '<run>', `task-${action.id}-attempt-1.md`), cwd: targetDir,
      }, model, null, reasoning),
    },
    reasoning,
  };
}
