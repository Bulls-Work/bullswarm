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

import { argvWithModel } from '../lib/worker-argv.js';
import { expiringSoonView, pickPool } from '../lib/route.js';
import { attachForecast, forecastRecord, inflightPenaltyFrom, poolMetersDir } from '../lib/forecast.js';
import { attachSpend, remainingMinutesOf } from '../lib/spend.js';
import { resolveDecisionLog } from '../lib/state.js';
import { expectedMinutesFromSpendModel } from '../lib/assignments.js';
import { isReasoningLevel, resolveReasoningLevel } from '../lib/reasoning.js';
import { DEFAULT_EFFORT_BY_LANE } from './action-validator.js';
import { tierOffV2DispatchReasons, prepareV2DispatchPools, selectedV2DispatchModel } from './v2-dispatch.js';
import { resolveRouteFilter, routeOffLaneTexts, routeUnavailableWhy } from './step-route.js';
import { poolCanRunModel } from '../lib/model-pin.js';
import { lanesOf } from '../lib/pool-lanes.js';
import { holdPins } from '../lib/pool-limits.js';
import { coolPart, drainingPart, heldEntry, noPoolFailureKind, noPoolWhy, operatorLimitPart, signInPart, spentWindowPart } from './no-pool-why.js';

/**
 * Why no pool was picked, as dispatchV2Action says it for a marked step that
 * cannot start (no-pool-why.js): a capable pool at a spent window or nearly
 * spent first, then the route, then a missing tier model.
 */
function noPickWhy({ pools, action, lane, effort, now, routeFilter, draining, routerWhy }) {
  const preferredModel = action.model ?? null;
  if (preferredModel && !pools.some((pool) => pool.enabled !== false && poolCanRunModel(pool, preferredModel).ok)) {
    const reasons = pools.filter((pool) => pool.enabled !== false).map((pool) => poolCanRunModel(pool, preferredModel).reason);
    return { why: `no pool can run ${preferredModel}: ${reasons.join('; ') || 'no pool is enabled'}`, failureKind: 'unavailable' };
  }
  const capable = prepareV2DispatchPools(pools, action, effort, { now, routeFilter, preferredModel, ignoreBurstGate: true })
    .filter((pool) => lanesOf(pool, [lane]).includes(lane));
  const held = [];
  for (const pool of capable) {
    const parts = [signInPart(pool, now), spentWindowPart(pool, now), operatorLimitPart(pool, now, holdPins({ routeFilter })), draining.has(pool.name) ? drainingPart(draining.get(pool.name)) : null].filter(Boolean);
    // A cool-off is a reason only when no usage limit holds the pool.
    const cool = parts.some((part) => part[2]) ? null : coolPart(pool, now);
    if (cool) parts.push(cool);
    if (parts.length) held.push(heldEntry(pool.name, parts));
  }
  const failureKind = noPoolFailureKind(capable.length, held);
  if (held.length) return { why: noPoolWhy({ capableCount: capable.length, held, failureKind, lane, effort }), failureKind };
  if (capable.length) return { why: routerWhy, failureKind };
  const offTier = tierOffV2DispatchReasons(pools, action, effort, { preferredModel, routeFilter, now },
    (pool) => lanesOf(pool, [lane]).includes(lane));
  const offLane = routeOffLaneTexts(pools, routeFilter, lane);
  if (offLane.length) return { why: routeUnavailableWhy(routeFilter, { lane, effort, offLane }), failureKind };
  if (routeFilter && prepareV2DispatchPools(pools, action, effort, { now, preferredModel, ignoreBurstGate: true }).length) {
    return { why: routeUnavailableWhy(routeFilter, { lane, effort, offTier }), failureKind };
  }
  return { why: noPoolWhy({ capableCount: 0, held, failureKind, lane, effort, offTier }), failureKind };
}

// Copies of `pools` as they will be once one slot frees: the in-flight
// attempt that ends soonest is gone and the spend projections are read again
// (spend.js reads `inflight.records`). Best effort: a failed read keeps the
// copy's current view.
function withSlotFreed(pools, { bullswarmDir, decisionLog, now }) {
  const copies = pools.map((pool) => {
    const records = [...(pool.inflight?.records ?? [])]
      .sort((a, b) => (remainingMinutesOf(a, now) ?? Infinity) - (remainingMinutesOf(b, now) ?? Infinity))
      .slice(1);
    return { ...pool, inflight: { ...(pool.inflight ?? {}), count: Math.max(0, (pool.inflight?.count ?? 0) - 1), records } };
  });
  try { attachSpend(copies, { historyDir: poolMetersDir(bullswarmDir), decisionLog, nowMs: now }); } catch { /* the copies keep their view */ }
  return copies;
}

/**
 * `action` is a normalised v3 step (program-v3.js). `coreState` is the loaded
 * state.json (decision log, strategy, config); `runReasoning` the run-wide level. Returns the preview document:
 * `{ ok, why, routeWhy, routeCandidates, candidates, forecast, pick, reasoning }`
 * (plus `waitsForSlot: [{pool, running, max}]` when only pools at their cap
 * could take the step, so a real run waits for a slot first),
 * with no `pick` and a `failureKind` (quota or unavailable) when no pool can
 * take the step now.
 */
export async function previewStepPick({ action, pools, bullswarmDir, coreState, targetDir, runReasoning = null, now = Date.now() }) {
  const lane = action.lane ?? 'chore';
  const effort = action.effort ?? DEFAULT_EFFORT_BY_LANE[lane] ?? 'medium';
  const routeFilter = action.route ? resolveRouteFilter({ attempts: [] }, action, pools) : null;
  const decisionLog = resolveDecisionLog(coreState?.decisionLog, bullswarmDir);
  const inflightPenaltyPct = inflightPenaltyFrom(coreState);
  // expectedMinutesFor skips stopped and stalled rows itself (isDurationSample).
  const expected = await expectedMinutesFromSpendModel({ lane, effort }, { decisionLog });
  const prepared = prepareV2DispatchPools(pools, action, effort, { now, routeFilter, preferredModel: action.model ?? null });
  // The kernel keeps a draining pool off a marked step unless the caller named it.
  const named = routeFilter?.usePools?.length === 1 ? routeFilter.usePools[0] : null;
  const viewed = attachForecast(prepared.map((pool) => ({ ...pool })), bullswarmDir, { now, decisionLog });
  // As the kernel's drainingAt: pool name -> { until, forecast }.
  const draining = new Map();
  for (const pool of viewed) {
    if (pool.name === named) continue;
    const view = expiringSoonView(pool, { now, candidateMinutes: expected.expectedMinutes, inflightPenaltyPct });
    if (view.state !== 'draining') continue;
    const until = Date.parse(pool.paceResetsAt ?? '');
    draining.set(pool.name, { until: Number.isFinite(until) ? until : null, forecast: view.forecast });
  }
  // As dispatch: a pool capped at 0 is closed and leaves the pick; with no
  // open pool left the step cannot start (caps.js, weekly review 2026-12-05).
  const capsNow = readCaps(bullswarmDir);
  // Dispatch keeps the draining pools out before this check, so a step whose
  // only open pools are draining stops on the closed ones there too.
  const undrained = prepared.filter((pool) => !draining.has(pool.name));
  const closed = undrained.filter((pool) => capsNow.pools[pool.name] === 0).map((pool) => pool.name);
  const routingPools = undrained.filter((pool) => capsNow.pools[pool.name] !== 0);
  if (closed.length && !routingPools.length) {
    const why = `no pool can take this step: ${closed.join(', ')} closed (pool cap 0) (bullswarm caps show)`;
    return { ok: false, dryRun: true, why, failureKind: 'unavailable', routeWhy: null, routeCandidates: [], candidates: [] };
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
    // The router is asked over the full pools as they will be once a slot
    // frees: each without its soonest-ending in-flight attempt, its spend
    // projections recomputed. Their current view counts the work holding the
    // slot, so a pool refused only for a reserve that work projects past
    // would read as refused, while dispatch waits for it and runs it (review
    // n4bcia on #156). A hold still refuses it, as dispatch fails at once.
    const waiting = routeOn(withSlotFreed(routingPools.filter((pool) => full.has(pool.name)), { bullswarmDir, decisionLog, now }));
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
    const { why, failureKind } = noPickWhy({ pools, action, lane, effort, now, routeFilter, draining, routerWhy: route.why });
    return { ok: false, dryRun: true, why, failureKind, routeWhy: route.why, routeCandidates: route.candidates, candidates: route.candidates };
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
      command: argvWithModel(connector, {
        taskFile: join(bullswarmDir, 'workflows', '<run>', `task-${action.id}-attempt-1.md`), cwd: targetDir,
      }, model, null, reasoning),
    },
    reasoning,
  };
}
