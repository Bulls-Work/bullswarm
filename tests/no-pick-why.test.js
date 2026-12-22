// A step the router refuses on every open pool, with no hold to explain it,
// says the router's own reason (weekly review 2026-12-05: 259 runs read
// "no pool free: <unrelated held pool>" while the pools that could take the
// step read "capable, but no pick was made"). `run --dry-run` leaves out a
// pool closed by a cap of 0, as dispatch does (grok and cowcow, 5 Dec).

import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dispatchV2Action } from '../src/workflow/v2-dispatch.js';
import { previewStepPick } from '../src/workflow/pick-preview.js';
import { resolveRouteFilter } from '../src/workflow/step-route.js';

const connector = (name, extra = {}) => ({
  name, lanes: ['analyze', 'build', 'chore'], enabled: true, spawn: { cmd: ['fake'] },
  modelSelection: { flag: '--model' }, strategyAssignments: { low: { pool: name, model: 'model-a' } },
  ...extra,
});
const held = (name) => connector(name, {
  hold: { reason: 'trial failed', until: '2027-12-31T00:00:00.000Z', setAt: '2026-11-24T10:16:30.821Z' },
});
const step = { id: 'work', role: 'produce', lane: 'analyze', effort: 'low' };
const ROUTER_WHY = 'router said: every pool past its forecast';

function withHome(fn) {
  const home = mkdtempSync(join(tmpdir(), 'bs-no-pick-why-'));
  return Promise.resolve(fn(home)).finally(() => rmSync(home, { recursive: true, force: true }));
}

async function dispatch(pools, home) {
  const work = join(home, 'work');
  mkdirSync(work, { recursive: true });
  const core = { config: { depthLimit: 2 }, pools: {}, incumbents: {}, decisionLog: [] };
  return dispatchV2Action({
    action: step, taskText: 'do the step', targetDir: work,
    paths: (n) => ({ taskFile: join(home, `task-${n}.md`), outFile: join(home, `out-${n}.md`) }),
    pools, bullswarmDir: home, maxMechanicalRetries: 1,
    dependencies: {
      pickPool: (_lane, candidates) => ({ pick: null, why: ROUTER_WHY, candidates: candidates.map((p) => ({ pool: p.name })) }),
      watchOnce: async () => { throw new Error('no attempt expected'); },
      loadState: () => structuredClone(core),
      saveState: (_dir, next) => Object.assign(core, structuredClone(next)),
      now: (() => { let value = Date.parse('2026-11-28T22:04:21Z'); return () => (value += 1000); })(),
      uuid: () => 'session-fixed',
    },
  });
}

test('no pick: a router refusal with no hold says the router\'s reason, not "no eligible pool"', () => withHome(async (home) => {
  const result = await dispatch([connector('pool-a'), connector('pool-b')], home);
  assert.equal(result.ok, false);
  assert.equal(result.attempts.length, 0);
  assert.match(result.verdict.why, /router said: every pool past its forecast/);
  const text = JSON.stringify(result);
  assert.doesNotMatch(text, /capable, but no pick was made/);
  assert.match(text, /"pool":"pool-a","provider":"[^"]*","excluded":"not picked: router said: every pool past its forecast"/);
}));

test('no pick: a held pool beside pools the router refused names both, the held pool and the router\'s reason', () => withHome(async (home) => {
  const result = await dispatch([connector('pool-a'), held('pool-c'), connector('pool-b')], home);
  assert.equal(result.ok, false);
  assert.match(result.verdict.why, /pool-c held \(trial failed\)/);
  assert.match(result.verdict.why, /pool-a, pool-b not picked: router said: every pool past its forecast/);
  assert.doesNotMatch(JSON.stringify(result), /capable, but no pick was made/);
}));

test('no pick: when every capable pool is held the why stays as before, with no router note', () => withHome(async (home) => {
  const result = await dispatch([held('pool-c')], home);
  assert.equal(result.ok, false);
  assert.doesNotMatch(result.verdict.why, /not picked/);
  assert.match(result.verdict.why, /^no pool free: pool-c held \(trial failed\)/);
}));

test('dry-run: a pool closed by a cap of 0 is left out of the pick, as dispatch leaves it out', () => withHome(async (home) => {
  writeFileSync(join(home, 'caps.json'), JSON.stringify({ pools: { 'pool-a': 0 } }));
  const preview = await previewStepPick({ action: step, pools: [connector('pool-a'), connector('pool-b')], bullswarmDir: home, coreState: { decisionLog: [] }, targetDir: home });
  assert.equal(preview.ok, true);
  assert.equal(preview.pick.pool, 'pool-b');
  assert.match(preview.routeWhy ?? preview.why, /pool-a closed \(pool cap 0\)/);
}));

test('dry-run: every capable pool closed by a cap of 0 fails the preview with the dispatch wording', () => withHome(async (home) => {
  writeFileSync(join(home, 'caps.json'), JSON.stringify({ pools: { 'pool-a': 0, 'pool-b': 0 } }));
  const preview = await previewStepPick({ action: step, pools: [connector('pool-a'), connector('pool-b')], bullswarmDir: home, coreState: { decisionLog: [] }, targetDir: home });
  assert.equal(preview.ok, false);
  assert.equal(preview.failureKind, 'unavailable');
  assert.equal(preview.why, 'no pool can take this step: pool-a, pool-b closed (pool cap 0) (bullswarm caps show)');
}));

test('dry-run: with the only open pool draining and the rest closed by a cap of 0, the preview says what dispatch says', () => withHome(async (home) => {
  // Dispatch keeps a draining pool out before its closed check, so the
  // closed pools are why the step stops (5vs4bs on #137).
  const now = Date.parse('2026-11-28T22:04:21Z');
  const draining = { pacingWindow: 'weekly', paceResetsAt: new Date(now + 3600e3).toISOString(), pace: 10, usedPct: 96, elapsedPct: 50, spend: { pacing: { ratePerMinute: 0.001 } } };
  writeFileSync(join(home, 'caps.json'), JSON.stringify({ pools: { 'pool-a': 0 } }));
  const pools = [connector('pool-a'), connector('pool-b', draining)];
  const preview = await previewStepPick({ action: step, pools, bullswarmDir: home, coreState: { decisionLog: [] }, targetDir: home, now });
  const work = join(home, 'work');
  mkdirSync(work, { recursive: true });
  const core = { config: { depthLimit: 2 }, pools: {}, incumbents: {}, decisionLog: [] };
  const dispatched = await dispatchV2Action({
    action: step, taskText: 'do the step', targetDir: work,
    paths: (n) => ({ taskFile: join(home, `task-${n}.md`), outFile: join(home, `out-${n}.md`) }),
    pools, bullswarmDir: home, maxMechanicalRetries: 1,
    dependencies: {
      watchOnce: async () => { throw new Error('no attempt expected'); },
      loadState: () => structuredClone(core),
      saveState: (_dir, next) => Object.assign(core, structuredClone(next)),
      now: (() => { let value = now; return () => (value += 1000); })(),
      uuid: () => 'session-fixed',
    },
  });
  assert.equal(dispatched.why, 'no pool can take this step: pool-a closed (pool cap 0) (bullswarm caps show)');
  assert.equal(preview.ok, false);
  assert.equal(preview.failureKind, dispatched.failureKind);
  assert.equal(preview.why, dispatched.why);
}));

// Review tndt3i on #159: a step whose only pools with its tier do not serve
// its lane read "no enabled pool has a model on the low tier for analyze
// work", which sends the reader to the tier. Name each pool's lane instead,
// in dispatch and in the dry-run preview alike.
test('no pick: pools with the tier but off the step\'s lane are named with their lanes, in dispatch and dry-run', () => withHome(async (home) => {
  const pools = [connector('pool-a', { lanes: ['build'] }), connector('pool-b', { lanes: ['build', 'chore'] })];
  const result = await dispatch(pools, home);
  assert.equal(result.ok, false);
  const expected = /no eligible pool: no pool with a model on the low tier serves analyze work: pool-a does not serve analyze work: its connector lists build; pool-b does not serve analyze work: its connector lists build, chore/;
  assert.match(result.verdict.why, expected);
  const preview = await previewStepPick({ action: step, pools, bullswarmDir: home, coreState: { decisionLog: [] }, targetDir: home });
  assert.equal(preview.ok, false);
  assert.match(preview.why, expected);
}));

test('no pick: with no pool off the step\'s lane, the tier wording stays as before', () => withHome(async (home) => {
  const result = await dispatch([connector('pool-b', { enabled: false })], home);
  assert.match(result.verdict.why, /^no eligible pool: no enabled pool has a model on the low tier for analyze work/);
  assert.doesNotMatch(result.verdict.why, /does not serve/);
}));

// Review xzg4ws on #162: a route that keeps an off-lane pool with the tier
// and an on-lane pool without it does not exclude anything that could run
// the step, so it is not the reason. Dispatch and dry-run both name the lane.
test('no pick: a route keeping an off-lane pool with the tier and an on-lane pool without it names the lane in dispatch and dry-run', () => withHome(async (home) => {
  const routed = { ...step, route: { providers: { use: ['pa', 'pb'] } } };
  const pools = [
    connector('pool-a', { provider: 'pa', lanes: ['build'] }),
    connector('pool-b', { provider: 'pb', strategyAssignments: {}, strategyConfiguredTiers: ['low', 'high'], strategyModelTiers: { 'pool-b': {} } }),
  ];
  const work = join(home, 'work');
  mkdirSync(work, { recursive: true });
  const core = { config: { depthLimit: 2 }, pools: {}, incumbents: {}, decisionLog: [] };
  const result = await dispatchV2Action({
    action: routed, taskText: 'do the step', targetDir: work,
    paths: (n) => ({ taskFile: join(home, `task-${n}.md`), outFile: join(home, `out-${n}.md`) }),
    pools, bullswarmDir: home, maxMechanicalRetries: 1,
    dependencies: {
      pickPool: (_lane, candidates) => ({ pick: null, why: ROUTER_WHY, candidates: candidates.map((p) => ({ pool: p.name })) }),
      watchOnce: async () => { throw new Error('no attempt expected'); },
      loadState: () => structuredClone(core),
      saveState: (_dir, next) => Object.assign(core, structuredClone(next)),
      now: (() => { let value = Date.parse('2026-11-28T22:04:21Z'); return () => (value += 1000); })(),
      uuid: () => 'session-fixed',
    },
  });
  const preview = await previewStepPick({ action: routed, pools, bullswarmDir: home, coreState: { decisionLog: [] }, targetDir: home });
  assert.equal(preview.ok, false);
  assert.equal(preview.why, result.verdict.why, 'dry-run says what dispatch says');
  assert.match(result.verdict.why, /pool-a does not serve analyze work: its connector lists build/);
}));

// Review p4puw2 on #162: a step that asks for a model no enabled pool can run
// (pools changed after launch, which validate checks) read the tier wording
// in a real run, while dry-run named each pool's reason. Both now say it.
test('no pick: a model no enabled pool can run is named the same way in dispatch and dry-run', () => withHome(async (home) => {
  const pinned = { ...step, model: 'model-z' };
  const pools = [connector('pool-a'), connector('pool-b')];
  const work = join(home, 'work');
  mkdirSync(work, { recursive: true });
  const core = { config: { depthLimit: 2 }, pools: {}, incumbents: {}, decisionLog: [] };
  const result = await dispatchV2Action({
    action: pinned, taskText: 'do the step', targetDir: work,
    paths: (n) => ({ taskFile: join(home, `task-${n}.md`), outFile: join(home, `out-${n}.md`) }),
    pools, bullswarmDir: home, maxMechanicalRetries: 1, preferredModel: 'model-z',
    dependencies: {
      pickPool: (_lane, candidates) => ({ pick: null, why: ROUTER_WHY, candidates: candidates.map((p) => ({ pool: p.name })) }),
      watchOnce: async () => { throw new Error('no attempt expected'); },
      loadState: () => structuredClone(core),
      saveState: (_dir, next) => Object.assign(core, structuredClone(next)),
      now: (() => { let value = Date.parse('2026-11-28T22:04:21Z'); return () => (value += 1000); })(),
      uuid: () => 'session-fixed',
    },
  });
  const preview = await previewStepPick({ action: pinned, pools, bullswarmDir: home, coreState: { decisionLog: [] }, targetDir: home });
  assert.equal(preview.ok, false);
  assert.match(preview.why, /^no pool can run model-z: /);
  assert.equal(result.verdict.why, preview.why, 'dispatch says what dry-run says');
  assert.equal(result.failureKind, preview.failureKind);
}));

// Bug fix 1219: 252 steps pinned to cf:deepseek read "cf:deepseek closed
// (pool cap 0)" and their callers kept pinning it. A pin the caller made on
// every closed pool is named; routing's own reach is worded as before.
const PINNED_CLOSED = (pools) => `no pool can take this step: it is pinned to ${pools}, closed (pool cap 0); drop the pin or ask the pool's owner to reopen it (bullswarm caps show)`;
const GOOD = { ok: true, why: 'done', meta: { exitCode: 0, wallSec: 1, usage: { totalTokens: 10 } } };

async function dispatchStep(home, { action = step, pools, strictPool = null, watchOnce = async () => { throw new Error('no attempt expected'); }, maxMechanicalRetries = 1 }) {
  const work = join(home, 'work');
  mkdirSync(work, { recursive: true });
  const core = { config: { depthLimit: 2 }, pools: {}, incumbents: {}, decisionLog: [] };
  return dispatchV2Action({
    action, taskText: 'do the step', targetDir: work,
    paths: (n) => ({ taskFile: join(home, `task-${n}.md`), outFile: join(home, `out-${n}.md`) }),
    pools, bullswarmDir: home, maxMechanicalRetries, ...(strictPool ? { strictPool } : {}),
    // As the workflow driver resolves it for the step (step-route.js).
    routeFilter: resolveRouteFilter({ attempts: [], intent: { cwd: work } }, action, pools),
    dependencies: {
      watchOnce,
      loadState: () => structuredClone(core),
      saveState: (_dir, next) => Object.assign(core, structuredClone(next)),
      now: (() => { let value = Date.parse('2026-11-28T22:04:21Z'); return () => (value += 1000); })(),
      uuid: () => 'session-fixed',
      sleep: async () => {},
      capsPollMs: 1,
    },
  });
}
const preview = (home, action, pools) => previewStepPick({ action, pools, bullswarmDir: home, coreState: { decisionLog: [] }, targetDir: home });

test('1219: a step whose route pins a closed pool says it is pinned, in dispatch and dry-run alike', () => withHome(async (home) => {
  writeFileSync(join(home, 'caps.json'), JSON.stringify({ pools: { 'pool-a': 0 } }));
  const pinned = { ...step, route: { pools: { use: ['pool-a'] } } };
  const pools = [connector('pool-a'), connector('pool-b')];
  const result = await dispatchStep(home, { action: pinned, pools });
  assert.equal(result.ok, false);
  assert.equal(result.failureKind, 'unavailable');
  assert.equal(result.why, PINNED_CLOSED('pool-a'));
  assert.equal(result.verdict.why, result.why);
  const dry = await preview(home, pinned, pools);
  assert.equal(dry.ok, false);
  assert.equal(dry.failureKind, 'unavailable');
  assert.equal(dry.why, result.why, 'dry-run says what dispatch says');
}));

test('1219: a provider pin (providers.use) on a closed pool is a pin too, in dispatch and dry-run', () => withHome(async (home) => {
  writeFileSync(join(home, 'caps.json'), JSON.stringify({ pools: { 'cf:deepseek': 0 } }));
  const pinned = { ...step, route: { providers: { use: ['cf'] } } };
  const pools = [connector('cf:deepseek'), connector('pool-b')];
  const result = await dispatchStep(home, { action: pinned, pools });
  assert.equal(result.why, PINNED_CLOSED('cf:deepseek'));
  assert.equal(result.failureKind, 'unavailable');
  assert.equal((await preview(home, pinned, pools)).why, result.why);
}));

test('1219: a run pin (--worker-pool) on a closed pool says it is pinned', () => withHome(async (home) => {
  writeFileSync(join(home, 'caps.json'), JSON.stringify({ pools: { 'pool-a': 0 } }));
  const result = await dispatchStep(home, { pools: [connector('pool-a'), connector('pool-b')], strictPool: 'pool-a' });
  assert.equal(result.failureKind, 'unavailable');
  assert.equal(result.why, PINNED_CLOSED('pool-a'));
}));

test('1219: routing that reaches only closed pools on its own keeps the old why word for word', () => withHome(async (home) => {
  writeFileSync(join(home, 'caps.json'), JSON.stringify({ pools: { 'pool-a': 0, 'pool-b': 0 } }));
  const pools = [connector('pool-a'), connector('pool-b')];
  const result = await dispatchStep(home, { pools });
  assert.equal(result.failureKind, 'unavailable');
  assert.equal(result.why, 'no pool can take this step: pool-a, pool-b closed (pool cap 0) (bullswarm caps show)');
  assert.equal((await preview(home, step, pools)).why, result.why);
  // An avoid list narrows routing's choice; it never pins.
  const avoiding = { ...step, route: { pools: { avoid: ['pool-c'] } } };
  const avoided = await dispatchStep(home, { action: avoiding, pools: [...pools, connector('pool-c')] });
  assert.equal(avoided.why, 'no pool can take this step: pool-a, pool-b closed (pool cap 0) (bullswarm caps show)');
}));

test('1219: a gate retry\'s same-pool pick is not a pin: every pool closed before it keeps the old why', () => withHome(async (home) => {
  let calls = 0;
  const watchOnce = async () => {
    calls += 1;
    if (calls > 1) return GOOD;
    writeFileSync(join(home, 'caps.json'), JSON.stringify({ pools: { 'pool-a': 0 } }));
    return { ok: false, why: 'failure pattern: ENOENT: no such file or directory', meta: { exitCode: 0, wallSec: 1 } };
  };
  // One pool only: the gate retry goes back to pool-a, the one closed pool,
  // so a gate pick counted as a pin would turn this into the pinned why.
  const result = await dispatchStep(home, { pools: [connector('pool-a')], watchOnce });
  assert.equal(calls, 1, 'no second attempt ran');
  assert.equal(result.failureKind, 'unavailable');
  assert.equal(result.why, 'no pool can take this step: pool-a closed (pool cap 0) (bullswarm caps show)');
}));
