// `bullswarm run` refuses a job before anything is recorded when every pool it
// may use is full, held or closed (src/workflow/door.js).
import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cmdRun, parseArgs } from '../src/cli.js';
import { acquireCallerSlot, writeCaps } from '../src/lib/caps.js';
import { scorecard } from '../bench/eval-suite/scorecard.mjs';

const HOUR = 60 * 60_000;
const iso = (ms) => new Date(ms).toISOString();
const connector = (name, extra = {}) => ({
  name, lanes: ['analyze', 'build', 'chore'], enabled: true, spawn: { cmd: ['fake'] },
  modelSelection: { flag: '--model' }, strategyAssignments: { medium: { pool: name, model: 'acme-model' } },
  ...extra,
});
const spentUntil = (at) => ({ meterSnapshot: { seven_day: { utilization: 100, resets_at: iso(at) } } });

function desk(t) {
  const root = mkdtempSync(join(tmpdir(), 'bs-door-'));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  writeFileSync(join(root, 'state.json'), JSON.stringify({
    version: 1, pools: {}, incumbents: {}, decisionLog: [], config: { depthLimit: 2, callerName: 'claude-code', testFixturesMigrated: true },
  }));
  const names = ['BULLSWARM_HOME', 'BULLSWARM_DEPTH', 'BULLSWARM_CALLER', 'CLAUDE_CODE_SESSION_ID', 'HERDR_PANE_ID'];
  const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  const { log, error } = console;
  for (const name of names) delete process.env[name];
  process.env.BULLSWARM_HOME = root;
  t.after(() => {
    Object.assign(console, { log, error });
    for (const name of names) { if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name]; }
    rmSync(root, { recursive: true, force: true });
  });
  const started = [];
  const slept = [];
  const ask = async (pools, args = [], task = 'look') => {
    const out = [];
    console.log = (line) => out.push(String(line));
    console.error = () => {};
    const code = await cmdRun(parseArgs(['--add-dir', repo, '--lane', 'analyze', '--prompt', task, ...args]), {
      buildPools: async () => ({ pools }), refreshStrategy: async () => {},
      runOneStep: async (input) => { started.push(input); return { ok: true, why: 'ok' }; },
      sleep: async (ms) => { slept.push(ms); },
    });
    Object.assign(console, { log, error });
    const text = out.join('\n');
    return { code, text, verdict: args.includes('--json') ? JSON.parse(text) : null };
  };
  return { root, ask, started, slept };
}

test('every pool closed: exit 3, nothing started or recorded, and what would open it', async (t) => {
  const { root, ask, started } = desk(t);
  writeCaps(root, { pools: { 'acme-1': 0 } });
  const { code, verdict } = await ask([connector('acme-1')], ['--json']);
  assert.equal(code, 3);
  assert.deepEqual([verdict.ok, verdict.refused, verdict.failureKind, verdict.retryAfter, verdict.runId], [false, true, 'unavailable', null, null]);
  assert.match(verdict.opens[0], /^acme-1: closed \(pool cap 0\)/);
  assert.equal(verdict.stopAsking, undefined);
  assert.deepEqual(started, []);
  assert.equal(existsSync(join(root, 'workflows')), false);
  const { text } = await ask([connector('acme-1')]);
  assert.match(text, /^REFUSED .*acme-1 closed \(pool cap 0\)/);
  assert.match(text, /not started, no run recorded · no time is known\nopens: acme-1: closed/);
});

test('one pool closed, two spent: the earliest reset is the time', async (t) => {
  const { root, ask } = desk(t);
  writeCaps(root, { pools: { 'acme-1': 0 } });
  const [soon, late] = [Date.now() + 2 * HOUR, Date.now() + 9 * HOUR];
  const { code, verdict } = await ask([connector('acme-1'), connector('acme-2', spentUntil(late)), connector('acme-3', spentUntil(soon))], ['--json']);
  assert.equal(code, 3);
  assert.equal(verdict.retryAfter, iso(soon));
  assert.equal(verdict.opens.length, 1);
});

test('a pool out for two reasons is back when the last one ends, and has no time when one has no end', async (t) => {
  const { ask } = desk(t);
  const [soon, late] = [Date.now() + 2 * HOUR, Date.now() + 9 * HOUR];
  const cooling = { throttleCool: { at: iso(Date.now()), until: iso(late), via: 'acme-1' } };
  const two = await ask([connector('acme-1', { ...spentUntil(soon), ...cooling })], ['--json']);
  assert.equal(two.verdict.retryAfter, iso(late));
  const signedOut = await ask([connector('acme-1', { ...spentUntil(soon), meterSignInFailed: true })], ['--json']);
  assert.equal(signedOut.code, 3);
  assert.equal(signedOut.verdict.retryAfter, null);
  assert.match(signedOut.verdict.opens[0], /^acme-1: .*no time known$/);
});

test('a job that has room, or would only wait, is not refused', async (t) => {
  const { root, ask, started } = desk(t);
  writeCaps(root, { pools: { 'acme-1': 0 } });
  assert.equal((await ask([connector('acme-1'), connector('acme-2')])).code, 0);
  const cool = (ms) => ({ throttleCool: { at: iso(Date.now()), until: iso(Date.now() + ms), via: 'acme-2' } });
  assert.equal((await ask([connector('acme-2', cool(60_000))])).code, 0, 'a short cool-off is waited out by the run');
  assert.equal((await ask([connector('acme-2', cool(10 * 60_000))])).code, 3, 'a long one is not');
  assert.equal((await ask([connector('acme-2')], ['--model', 'nobody-has-it'])).code, 0, 'a model no pool offers is explained by the run');
  assert.equal(started.length, 3);
  assert.equal(readFileSync(join(root, 'history', 'refusals.jsonl'), 'utf8').trim().split('\n').length, 1);
});

test('a caller at its own cap queues as before, also when no pool is open', async (t) => {
  const { root, ask, started } = desk(t);
  writeCaps(root, { callers: { lead: { max: 1 } }, pools: { 'acme-1': 0 } });
  const held = await acquireCallerSlot({ bullswarmDir: root, caller: { name: 'lead', cwd: '/w' }, sleep: async () => {}, pollMs: 1 });
  assert.equal((await ask([connector('acme-1')], ['--caller', 'lead'])).code, 0);
  held.release();
  assert.equal((await ask([connector('acme-1')], ['--caller', 'lead'])).code, 3);
  assert.equal(started.length, 1);
});

test('a job asked again and again is told to stop, then slowed, and runs at once when there is room', async (t) => {
  const { root, ask, started, slept } = desk(t);
  writeCaps(root, { pools: { 'acme-1': 0, 'acme-2': 0 } });
  const pools = [connector('acme-1'), connector('acme-2')];
  for (let i = 1; i <= 19; i += 1) {
    // Another login each time is still the same job.
    const { verdict } = await ask(pools, ['--json', '--use-pool', i % 2 ? 'acme-1' : 'acme-2']);
    assert.equal(verdict.refusals.job, i);
    assert.equal(verdict.stopAsking, i >= 3 ? true : undefined);
  }
  assert.deepEqual(slept, []);
  const { text } = await ask(pools);
  assert.match(text, /stop asking: refused 20 times today for this job/);
  assert.deepEqual(slept, [30_000]);
  writeCaps(root, { pools: { 'acme-1': 0 } });
  assert.equal((await ask(pools)).code, 0);
  assert.equal(started.length, 1);
  assert.equal(slept.length, 1, 'a job with room never waits');
});

test('a caller that goes through many jobs is slowed too, and another caller is not', async (t) => {
  const { root, ask, slept } = desk(t);
  writeCaps(root, { pools: { 'acme-1': 0 } });
  for (let i = 1; i <= 20; i += 1) await ask([connector('acme-1')], ['--caller', 'photos'], `photo ${i}`);
  assert.equal(slept.length, 1);
  const { verdict } = await ask([connector('acme-1')], ['--caller', 'lead', '--json'], 'photo 1');
  assert.deepEqual(verdict.refusals, { job: 1, caller: 1 });
  assert.equal(slept.length, 1);
});

test('the log holds no task text or folder, and the scorecard counts it', async (t) => {
  const { root, ask } = desk(t);
  writeCaps(root, { pools: { 'acme-1': 0 } });
  for (const task of ['secret plan', 'secret plan', 'other']) await ask([connector('acme-1')], [], task);
  const log = readFileSync(join(root, 'history', 'refusals.jsonl'), 'utf8');
  assert.doesNotMatch(log, /secret|repo/);
  const card = scorecard({ home: root, days: 1, until: iso(Date.now() + 1000) });
  assert.deepEqual(card.refused, { refusals: 3, jobs: 2, mostForOneJob: 2 });
  assert.equal(card.runsByKind.all.failed, 0);
  assert.deepEqual(readdirSync(root).filter((name) => name === 'workflows'), []);
});

test('a refusal log that cannot be written or read does not change the answer', async (t) => {
  const { root, ask } = desk(t);
  writeCaps(root, { pools: { 'acme-1': 0 } });
  writeFileSync(join(root, 'history'), 'a file where the folder should be');
  assert.equal((await ask([connector('acme-1')])).code, 3);
});
