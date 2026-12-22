// A caller that wanted one pool, closed with cap 0, read a refusal naming
// only an unrelated held pool (18 of 60 partial runs in one day). The closed
// pools the step could have used are named first, then the held ones, in a
// real dispatch, in its candidates list and in `run --dry-run`.

import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dispatchV2Action } from '../src/workflow/v2-dispatch.js';
import { previewStepPick } from '../src/workflow/pick-preview.js';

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
  const home = mkdtempSync(join(tmpdir(), 'bs-closed-pool-why-'));
  return Promise.resolve(fn(home)).finally(() => rmSync(home, { recursive: true, force: true }));
}

function dispatch(home, pools, { pickPool } = {}) {
  const work = join(home, 'work');
  mkdirSync(work, { recursive: true });
  const core = { config: { depthLimit: 2 }, pools: {}, incumbents: {}, decisionLog: [] };
  return dispatchV2Action({
    action: step, taskText: 'do the step', targetDir: work,
    paths: (n) => ({ taskFile: join(home, `task-${n}.md`), outFile: join(home, `out-${n}.md`) }),
    pools, bullswarmDir: home, maxMechanicalRetries: 1,
    dependencies: {
      ...(pickPool ? { pickPool } : {}),
      watchOnce: async () => { throw new Error('no attempt expected'); },
      loadState: () => structuredClone(core),
      saveState: (_dir, next) => Object.assign(core, structuredClone(next)),
      now: (() => { let value = Date.parse('2026-11-28T22:04:21Z'); return () => (value += 1000); })(),
      uuid: () => 'session-fixed',
    },
  });
}

test('a closed pool beside a held one: the refusal names the closed pool first, then the held one', () => withHome(async (home) => {
  writeFileSync(join(home, 'caps.json'), JSON.stringify({ pools: { 'pool-a': 0 } }));
  const result = await dispatch(home, [held('pool-c'), connector('pool-a')]);
  assert.equal(result.ok, false);
  assert.equal(result.attempts.length, 0);
  assert.equal(result.failureKind, 'unavailable');
  assert.match(result.verdict.why, /^no pool free: pool-a closed \(pool cap 0\); pool-c held \(trial failed\)/);
  assert.equal(result.verdict.why.match(/pool-a closed/g).length, 1, 'named once');
  // A closed pool does not come back by itself, so no time is promised.
  assert.equal(result.retryAfter ?? result.verdict.retryAfter ?? null, null);
  const candidate = result.routeCandidates.find((entry) => entry.pool === 'pool-a');
  assert.equal(candidate.excluded, 'closed (pool cap 0)');
  assert.doesNotMatch(JSON.stringify(result), /capable, but no pick was made/);
}));

test('a closed pool beside one the router refused: both are named, closed first', () => withHome(async (home) => {
  writeFileSync(join(home, 'caps.json'), JSON.stringify({ pools: { 'pool-a': 0 } }));
  const pickPool = (_lane, candidates) => ({ pick: null, why: ROUTER_WHY, candidates: candidates.map((p) => ({ pool: p.name })) });
  const result = await dispatch(home, [connector('pool-b'), connector('pool-a')], { pickPool });
  assert.equal(result.failureKind, 'unavailable');
  assert.equal(result.verdict.why, `no pool free: pool-a closed (pool cap 0); pool-b not picked: ${ROUTER_WHY}`);
  assert.equal(result.routeCandidates.find((entry) => entry.pool === 'pool-a').excluded, 'closed (pool cap 0)');
}));

test('dry-run names the closed pool the same way dispatch does', () => withHome(async (home) => {
  writeFileSync(join(home, 'caps.json'), JSON.stringify({ pools: { 'pool-a': 0 } }));
  const pools = [held('pool-c'), connector('pool-a')];
  const preview = await previewStepPick({ action: step, pools, bullswarmDir: home, coreState: { decisionLog: [] }, targetDir: home });
  const result = await dispatch(home, pools);
  assert.equal(preview.ok, false);
  assert.equal(preview.failureKind, 'unavailable');
  assert.match(preview.why, /^no pool free: pool-a closed \(pool cap 0\); pool-c held/);
  assert.equal(preview.why, result.verdict.why, 'dry-run says what dispatch says');
}));

test('every pool closed keeps its own wording', () => withHome(async (home) => {
  writeFileSync(join(home, 'caps.json'), JSON.stringify({ pools: { 'pool-a': 0, 'pool-b': 0 } }));
  const result = await dispatch(home, [connector('pool-a'), connector('pool-b')]);
  assert.equal(result.why, 'no pool can take this step: pool-a, pool-b closed (pool cap 0) (bullswarm caps show)');
  assert.equal(result.failureKind, 'unavailable');
}));
