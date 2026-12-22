// Provider errors in a row hold the pool (src/lib/error-hold.js): the rules
// on a state object, two processes racing for the trial over a real state
// file, and dispatches over a temp home with fake workers (injected
// watchOnce) and an injected clock.
import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  ERROR_HOLD_AFTER, TRIAL_LAPSE_MS, activeErrorHolds, claimTrial, errorHoldOf, errorHoldText, recordAttemptEnd,
} from '../src/lib/error-hold.js';
import { dispatchV2Action } from '../src/workflow/v2-dispatch.js';
import { loadState, updateState } from '../src/lib/state.js';
import { buildPools } from '../src/lib/config.js';
import { poolStatusText } from '../src/cli.js';
import { errorHoldPart } from '../src/workflow/no-pool-why.js';
import { previewStepPick } from '../src/workflow/pick-preview.js';

const MIN = 60_000;
const T0 = Date.parse('2026-12-18T10:00:00Z');
const alive = () => true;
const dead = () => false;
const held = (state, at, isAlive = alive) => errorHoldOf(state.pools?.p?.errorHold, at, isAlive);
const end = (state, kind, at, trialId = null) => recordAttemptEnd(state, 'p', { ok: kind === 'ok', kind: kind === 'ok' ? null : kind, at, trialId });

test('rule 1: eight provider failures in a row hold the pool, seven do not', () => {
  const state = { pools: {} };
  for (let i = 0; i < ERROR_HOLD_AFTER - 1; i += 1) end(state, 'provider', T0 + i * 1000);
  assert.equal(held(state, T0 + 10_000), null);
  end(state, 'provider', T0 + 10_000);
  const hold = held(state, T0 + 11_000);
  assert.equal(hold.count, 8);
  assert.equal(Date.parse(hold.until) - (T0 + 10_000), 15 * MIN);
});

test('rule 2: success and the answered kinds reset; every other kind neither counts nor resets', () => {
  for (const reset of ['ok', 'failed-evidence', 'bad-citation', 'schema', 'not-produced']) {
    const state = { pools: {} };
    for (let i = 0; i < 8; i += 1) end(state, 'provider', T0);
    end(state, reset, T0 + MIN);
    assert.equal(state.pools.p?.errorHold, undefined, reset);
  }
  const state = { pools: {} };
  for (let i = 0; i < 7; i += 1) end(state, 'provider', T0);
  for (const other of ['quota', 'throttle', 'auth', 'cancelled', 'interrupted', 'stalled', 'process', 'unknown']) {
    assert.equal(end(state, other, T0), false, other);
  }
  assert.equal(state.pools.p.errorHold.count, 7);
  end(state, 'provider', T0);
  assert.ok(held(state, T0 + 1));
});

test('rule 2: a mixed pool with runs of 5 provider errors is never held', () => {
  const state = { pools: {} };
  let at = T0;
  for (let round = 0; round < 50; round += 1) {
    for (let i = 0; i < 5; i += 1) { end(state, 'provider', at); at += 1000; }
    end(state, round % 2 ? 'ok' : 'failed-evidence', at);
    end(state, 'throttle', at);
    assert.equal(held(state, at), null);
  }
});

test('rules 3 and 5: the trial ladder is 15, 30, 60, 60 minutes; one trial at a time', () => {
  const state = { pools: {} };
  for (let i = 0; i < 8; i += 1) end(state, 'provider', T0);
  let at = T0;
  for (const minutes of [15, 30, 60, 60]) {
    const until = Date.parse(state.pools.p.errorHold.until);
    assert.equal(until - at, minutes * MIN);
    assert.equal(claimTrial(state, 'p', { id: 'early', now: until - 1, alive }), 'lost', 'still held');
    at = until + 1000;
    assert.equal(claimTrial(state, 'p', { id: `t${minutes}`, now: at, alive }), 'won');
    assert.equal(claimTrial(state, 'p', { id: 'second', now: at, alive }), 'lost', 'one trial only');
    assert.equal(held(state, at).trial, true);
    end(state, 'provider', at, `t${minutes}`);
  }
});

test('rule 5: a trial that ends another way frees the claim; its success or an answered kind ends the hold', () => {
  const state = { pools: {} };
  for (let i = 0; i < 8; i += 1) end(state, 'provider', T0);
  const at = T0 + 16 * MIN;
  claimTrial(state, 'p', { id: 'a', now: at, alive });
  end(state, 'throttle', at, 'a');
  assert.equal(held(state, at), null, 'the next job may be the trial');
  assert.equal(state.pools.p.errorHold.level, 0);
  claimTrial(state, 'p', { id: 'b', now: at, alive });
  end(state, 'not-produced', at, 'b');
  assert.equal(state.pools.p?.errorHold, undefined);
});

test('rule 5: a trial claim lapses when its process is gone, and after 2 hours at the latest', () => {
  const state = { pools: {} };
  for (let i = 0; i < 8; i += 1) end(state, 'provider', T0);
  const at = T0 + 16 * MIN;
  claimTrial(state, 'p', { id: 'a', pid: 999_999, now: at, alive });
  assert.equal(held(state, at, dead), null, 'dead owner');
  assert.equal(claimTrial(state, 'p', { id: 'b', now: at, alive: dead }), 'won');
  assert.equal(held(state, at + TRIAL_LAPSE_MS - 1, alive).trial, true);
  assert.equal(held(state, at + TRIAL_LAPSE_MS, alive), null, '2 hours');
});

test('rule 6: jobs already running do not lengthen the hold; their success removes it', () => {
  const state = { pools: {} };
  for (let i = 0; i < 8; i += 1) end(state, 'provider', T0);
  const before = { ...state.pools.p.errorHold };
  end(state, 'provider', T0 + 5 * MIN);
  end(state, 'provider', T0 + 20 * MIN);
  assert.equal(state.pools.p.errorHold.until, before.until);
  assert.equal(state.pools.p.errorHold.level, 0);
  end(state, 'ok', T0 + 21 * MIN);
  assert.equal(state.pools.p?.errorHold, undefined);
});

test('rule 8: a malformed record is ignored', () => {
  for (const bad of ['x', 3, null, { count: 'many' }, { count: 9, until: 'soon' }]) {
    const state = { pools: { p: { errorHold: bad } } };
    assert.equal(held(state, T0), null);
    assert.deepEqual(activeErrorHolds(state.pools, ['p'], T0), {});
    assert.equal(claimTrial(state, 'p', { id: 'a', now: T0, alive }), 'none');
  }
  const state = { pools: { p: { errorHold: 'x' } } };
  end(state, 'provider', T0);
  assert.equal(state.pools.p.errorHold.count, 1);
});

test('the 18 Dec order: 228 provider errors in a row, one job a minute, send 12 jobs instead of 228', () => {
  // The order as recorded on 18-19 Dec: every job on the pool ended
  // `provider stream reported error`. The jobs' own times are not in this
  // repository, so they are taken as one a minute (228 minutes).
  const order = 'P'.repeat(228);
  const state = { pools: {} };
  let sent = 0;
  for (let i = 0; i < order.length; i += 1) {
    const at = T0 + i * MIN;
    if (held(state, at)) continue;
    const claim = claimTrial(state, 'p', { id: `job${i}`, now: at, alive });
    if (claim === 'lost') continue;
    sent += 1;
    end(state, order[i] === 'P' ? 'provider' : 'ok', at, claim === 'won' ? `job${i}` : null);
  }
  // 8 in a row, then trials at 15, 30, 60 and 60 minutes.
  assert.equal(sent, 12);
});

test('rule 5: two processes racing for the trial over one state file: exactly one wins', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bs-error-hold-race-'));
  try {
    const home = join(root, 'home');
    mkdirSync(home, { recursive: true });
    updateState(home, (state) => { for (let i = 0; i < 8; i += 1) recordAttemptEnd(state, 'p', { kind: 'provider', at: T0 }); });
    const lib = fileURLToPath(new URL('../src/lib/', import.meta.url));
    const script = `
      import { updateState } from ${JSON.stringify(join(lib, 'state.js'))};
      import { claimTrial } from ${JSON.stringify(join(lib, 'error-hold.js'))};
      let claim;
      updateState(process.argv[1], (state) => { claim = claimTrial(state, 'p', { id: process.argv[2], pid: Number(process.argv[3]), now: ${T0 + 16 * MIN} }); return claim === 'won' ? undefined : false; });
      console.log(claim);`;
    const run = promisify(execFile);
    // Each claim names this test process as its owner: a racer exits at once,
    // and a claim whose process is gone lapses by design (rule 5).
    const outs = await Promise.all(['one', 'two', 'three', 'four'].map((id) => run(process.execPath, ['--input-type=module', '-e', script, home, id, String(process.pid)])));
    const claims = outs.map((out) => out.stdout.trim()).sort();
    assert.deepEqual(claims, ['lost', 'lost', 'lost', 'won']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// --- dispatch -------------------------------------------------------------

const action = { id: 'do-work', lane: 'build', effort: 'low' };
const connector = (name) => ({
  name, lanes: ['analyze', 'build', 'chore'], enabled: true, spawn: { cmd: ['fake'] },
  modelSelection: { flag: '--model' }, strategyAssignments: { low: { pool: name, model: 'acme-model' } },
});
const providerError = () => ({ ok: false, failureKind: 'provider', why: 'provider stream reported error', meta: { exitCode: 1, wallSec: 1 } });
const good = ({ paths }) => {
  writeFileSync(paths.outFile, '## Completed\n\nMade the change and verified it: all checks passed.\n');
  return { ok: true, why: 'done', meta: { exitCode: 0, wallSec: 1, usage: { totalTokens: 10 } } };
};

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'bs-error-hold-'));
  const home = join(root, 'home');
  mkdirSync(join(home, 'connectors'), { recursive: true });
  for (const name of ['a', 'b']) writeFileSync(join(home, 'connectors', `${name}.json`), JSON.stringify(connector(name)));
  const clock = { at: T0 };
  let runs = 0;
  const go = async (verdicts, { strictPool = null, preferredPool = 'a', pools = [connector('a'), connector('b')] } = {}) => {
    const dir = join(root, `run-${++runs}`);
    mkdirSync(dir);
    const served = Object.fromEntries(Object.entries(verdicts).map(([name, list]) => [name, [...list]]));
    const sent = [];
    const result = await dispatchV2Action({
      action, taskText: 'do it', targetDir: dir,
      paths: { taskFile: join(dir, 'task.md'), outFile: join(dir, 'out.md') },
      pools, bullswarmDir: home, strictPool, preferredPool, maxMechanicalRetries: 0,
      dependencies: {
        now: () => clock.at,
        uuid: () => 'session-fixed',
        sleep: async (ms) => { clock.at += ms; },
        watchOnce: async (c, _task, _dir, paths) => {
          sent.push(c.name);
          const item = served[c.name]?.shift();
          if (!item) throw new Error(`no verdict left for ${c.name}`);
          return typeof item === 'function' ? item({ paths }) : item;
        },
      },
    });
    return { result, sent };
  };
  const record = () => loadState(home).pools?.a?.errorHold ?? null;
  return { root, home, clock, go, record, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('dispatch: the eighth provider error holds the pool; a pin, a pinned route and preview all keep out and say why', async () => {
  const f = fixture();
  try {
    for (let i = 0; i < 8; i += 1) {
      const { sent } = await f.go({ a: [providerError()] }, { strictPool: 'a', pools: [connector('a')] });
      assert.deepEqual(sent, ['a']);
      f.clock.at += 1000;
    }
    assert.equal(f.record().count, 8);
    f.clock.at = T0 + 3 * MIN;
    // A normal pick goes elsewhere.
    const normal = await f.go({ b: [good] });
    assert.deepEqual(normal.sent, ['b']);
    // A pin ends at once with the reason, sending nothing.
    const pinned = await f.go({}, { strictPool: 'a' });
    assert.deepEqual(pinned.sent, []);
    assert.equal(pinned.result.ok, false);
    assert.match(pinned.result.verdict.why, /a 8 provider errors in a row, last 2m ago, held until 2026-12-18T10:15:07\.000Z/);
    // The pools list and the preview say the same.
    const view = buildPools(f.home, f.clock.at).pools.find((pool) => pool.name === 'a');
    assert.match(poolStatusText(view, f.clock.at), /^held · 8 provider errors in a row, last 2m ago, trial job after 2026-12-18T10:15:07\.000Z/);
    assert.match(errorHoldPart(view, f.clock.at)[0], /8 provider errors in a row/);
    const preview = await previewStepPick({
      action: { ...action, route: { pools: { use: ['a'] } } }, pools: buildPools(f.home, f.clock.at).pools,
      bullswarmDir: f.home, coreState: loadState(f.home), targetDir: f.root, now: f.clock.at,
    });
    assert.equal(preview.pick ?? null, null);
    assert.match(preview.why, /a 8 provider errors in a row, last 2m ago, held until/);
  } finally { f.cleanup(); }
});

test('dispatch: after the hold one trial goes; its success ends the hold', async () => {
  const f = fixture();
  try {
    for (let i = 0; i < 8; i += 1) await f.go({ a: [providerError()] }, { strictPool: 'a', pools: [connector('a')] });
    f.clock.at = T0 + 16 * MIN;
    const trial = await f.go({ a: [good] }, { strictPool: 'a' });
    assert.deepEqual(trial.sent, ['a']);
    assert.equal(trial.result.ok, true);
    assert.equal(f.record(), null);
  } finally { f.cleanup(); }
});

test('dispatch: a trial provider failure holds for 30 minutes; the text says one trial job running while it runs', async () => {
  const f = fixture();
  try {
    for (let i = 0; i < 8; i += 1) await f.go({ a: [providerError()] }, { strictPool: 'a', pools: [connector('a')] });
    f.clock.at = T0 + 16 * MIN;
    let during = null;
    const slow = () => {
      during = errorHoldText(activeErrorHolds(loadState(f.home).pools, ['a'], f.clock.at).a, f.clock.at);
      return providerError();
    };
    await f.go({ a: [slow] }, { strictPool: 'a' });
    assert.match(during, /8 provider errors in a row, last 16m ago, one trial job running/);
    const stored = f.record();
    assert.equal(stored.level, 1);
    assert.equal(Date.parse(stored.until) - f.clock.at, 30 * MIN);
  } finally { f.cleanup(); }
});

test('dispatch: a trial whose attempt throws frees its claim, so the next job may go at once', async () => {
  const f = fixture();
  try {
    let last;
    for (let i = 0; i < 8; i += 1) last = await f.go({ a: [providerError()] }, { strictPool: 'a', pools: [connector('a')] });
    // The attempt that started the hold says so.
    assert.match(last.result.verdict.why, /provider stream reported error · no job goes to a until 2026-12-18T10:15:00\.000Z, then one trial$/);
    f.clock.at = T0 + 16 * MIN;
    const boom = () => { throw new Error('spawn ENOENT'); };
    await assert.rejects(f.go({ a: [boom] }, { strictPool: 'a' }), /spawn ENOENT/);
    assert.equal(f.record().trial, undefined);
    const next = await f.go({ a: [good] }, { strictPool: 'a' });
    assert.deepEqual(next.sent, ['a']);
    assert.equal(f.record(), null);
  } finally { f.cleanup(); }
});

test('pools: a pool both cooling and held reads held, as dispatch treats it', () => {
  const state = { pools: {} };
  for (let i = 0; i < 9; i += 1) end(state, 'provider', T0);
  const at = T0 + 3 * MIN;
  const view = {
    name: 'p', enabled: true, errorHold: held(state, at),
    throttleCool: { at: new Date(T0).toISOString(), until: new Date(T0 + 4 * MIN).toISOString(), level: 1 },
  };
  assert.match(poolStatusText(view, at), /^held · 9 provider errors in a row/);
  assert.match(poolStatusText({ ...view, errorHold: null }, at), /^cooling/);
});
