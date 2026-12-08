// A rung may serve only some lanes (strategy set-rung --lanes): on that tier
// the pool is not a candidate for a step on another lane, while its other
// tiers and a caller's exact model pin are untouched. Case: after the Manus
// grant (10 Dec 2026) manus high = manus-standard for analyze only, and agy
// high = gemini-4-neon for analyze only, with builds left to other pools.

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
