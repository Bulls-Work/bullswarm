// A rung may serve only some lanes (strategy set-rung --lanes): on that tier
// the pool is not a candidate for a step on another lane, while its other
// tiers and a caller's exact model pin are untouched. Case: after the Manus
// grant (10 Dec 2026) manus high = manus-standard for analyze only, and agy
// high = gemini-4-neon for analyze only, with builds left to other pools.

import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { preparePools } from '../src/workflow/dispatch-pools.js';
import { tierOffReasons } from '../src/workflow/dispatch-no-pool.js';
import { setRung } from '../src/lib/strategy.js';
import { rungLanesFor, rungServesLane, parseLanesArg } from '../src/lib/pool-lanes.js';

const NOW = Date.parse('2026-12-10T12:00:00Z');
const mk = (name, over = {}) => ({
  name, enabled: true, lanes: ['analyze', 'build', 'chore'],
  connector: { name, model: 'm', spawn: { cmd: ['fake'] } },
  ...over,
});
const names = (pools) => pools.map((p) => p.name);
const build = { id: 'b', lane: 'build', evidence: [{ type: 'command', cmd: 'true' }] };
const analyze = { id: 'a', lane: 'analyze' };

function strategyWithAnalyzeOnlyHigh() {
  const strategy = {};
  setRung(strategy, { pool: 'manus', tier: 'high', model: 'manus-standard', lanes: ['analyze'] });
  return strategy;
}
const poolsFrom = (strategy) => [
  mk('manus', { strategyRungLanes: strategy.rungLanes ?? {} }),
  mk('opus', { strategyRungLanes: strategy.rungLanes ?? {} }),
];

test('setRung stores the lanes per pool and tier; default (null) drops them', () => {
  const strategy = strategyWithAnalyzeOnlyHigh();
  assert.deepEqual(rungLanesFor(strategy, 'manus', 'high'), ['analyze']);
  assert.equal(rungLanesFor(strategy, 'manus', 'medium'), null);
  setRung(strategy, { pool: 'manus', tier: 'high', model: 'manus-standard', lanes: null });
  assert.equal(rungLanesFor(strategy, 'manus', 'high'), null);
  assert.equal(strategy.rungLanes, undefined);
});

test('setRung without lanes keeps lanes already set on that rung', () => {
  const strategy = strategyWithAnalyzeOnlyHigh();
  setRung(strategy, { pool: 'manus', tier: 'high', model: 'manus-standard', reasoning: 'high' });
  assert.deepEqual(rungLanesFor(strategy, 'manus', 'high'), ['analyze']);
});

test('an analyze-only high rung keeps the pool out of high builds only', () => {
  const pools = poolsFrom(strategyWithAnalyzeOnlyHigh());
  assert.deepEqual(names(preparePools(pools, build, 'high', { now: NOW })), ['opus']);
  assert.deepEqual(names(preparePools(pools, analyze, 'high', { now: NOW })), ['manus', 'opus']);
  assert.deepEqual(names(preparePools(pools, build, 'medium', { now: NOW })), ['manus', 'opus']);
});

test('a caller model pin (--model manus-max) still reaches the pool on a build', () => {
  const pools = poolsFrom(strategyWithAnalyzeOnlyHigh()).map((p) => (p.name === 'manus'
    ? { ...p, discoveredModels: ['manus-max', 'manus-standard'] } : p));
  const picked = names(preparePools(pools, build, 'high', { now: NOW, preferredModel: 'manus-max', strictPool: 'manus' }));
  assert.deepEqual(picked, ['manus']);
});

test('the no-pool reasons name the rung lanes and how to clear them', () => {
  const pools = poolsFrom(strategyWithAnalyzeOnlyHigh());
  const reasons = tierOffReasons(pools, build, 'high', { now: NOW });
  assert.equal(reasons.length, 1);
  assert.match(reasons[0], /manus's high rung serves analyze only/);
  assert.match(reasons[0], /--lanes default/);
});

test('rungServesLane is true with no setting, and parseLanesArg reads the flag', () => {
  assert.equal(rungServesLane(mk('x'), 'high', 'build'), true);
  assert.deepEqual(parseLanesArg('analyze', 'usage'), ['analyze']);
  assert.equal(parseLanesArg('default', 'usage'), null);
});

// Blind review iqj4qs (8 Dec) findings.

test('an action with no lane is held to the limit as chore', () => {
  const strategy = {};
  setRung(strategy, { pool: 'manus', tier: 'medium', model: 'manus-standard', lanes: ['analyze'] });
  const pools = poolsFrom(strategy);
  assert.deepEqual(names(preparePools(pools, { id: 's1' }, 'medium', { now: NOW })), ['opus']);
});

test('setRung stores lanes in lane order and drops an empty list', () => {
  const strategy = {};
  setRung(strategy, { pool: 'manus', tier: 'high', model: 'm1', lanes: ['chore', 'analyze'] });
  assert.deepEqual(strategy.rungLanes.manus.high, ['analyze', 'chore']);
  setRung(strategy, { pool: 'manus', tier: 'high', model: 'm1', lanes: [] });
  assert.equal(strategy.rungLanes, undefined);
});

test('the rung reason is not given for a pool something else keeps out', () => {
  const spent = { fiveHourUsedPct: 100, fiveHourResetsAt: new Date(NOW + 10 * 60e3).toISOString() };
  const pools = poolsFrom(strategyWithAnalyzeOnlyHigh()).map((p) => (p.name === 'manus' ? { ...p, ...spent } : p));
  assert.deepEqual(tierOffReasons(pools, build, 'high', { now: NOW }), []);
});

test('strategy inventory routes leave a limited rung out of the other lanes', async () => {
  const { strategyInventory } = await import('../src/strategy-cli.js');
  const strategy = { configuredTiers: ['high'] };
  setRung(strategy, { pool: 'manus', tier: 'high', model: 'm', lanes: ['analyze'] });
  setRung(strategy, { pool: 'opus', tier: 'high', model: 'm' });
  const pool = (name) => mk(name, { costRank: 1, connector: { name, model: 'm', lanes: ['analyze', 'build', 'chore'], spawn: { cmd: ['fake'] } } });
  const report = { suggestions: { high: { requirements: { lane: 'build', capabilities: [] } } }, discoveries: {} };
  const inv = strategyInventory({ pools: [pool('manus'), pool('opus')], state: { strategy }, report });
  assert.equal(inv.routes.high.pool, 'opus', JSON.stringify(inv.routes.high));
});

// Blind review bbswua (8 Dec): the no-pool listing must not blame the rung
// limit when removing it would not admit the pool either.
test('noPoolCandidates names the rung limit only when it alone keeps the pool out', async () => {
  const { noPoolCandidates } = await import('../src/workflow/dispatch-no-pool.js');
  const base = { lane: 'build', strictPool: null, preferredModel: null, routeFilter: null,
    failedProbes: new Set(), onLane: () => true, held: [], now: NOW, ignoreBurstGate: false };
  const only = poolsFrom(strategyWithAnalyzeOnlyHigh());
  const rungOnly = noPoolCandidates(only, build, 'high', base).find((r) => r.pool === 'manus');
  assert.match(rungOnly.excluded, /high rung serves analyze only/);
  const off = only.map((p) => (p.name === 'manus' ? { ...p, strategyExcludedModels: ['m'] } : p));
  const both = noPoolCandidates(off, build, 'high', base).find((r) => r.pool === 'manus');
  assert.doesNotMatch(both.excluded, /rung serves/);
});
