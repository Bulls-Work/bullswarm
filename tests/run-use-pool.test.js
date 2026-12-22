// `bullswarm run --use-pool <pool,...>` routes only to the named pools: the
// caller's pin, as route.pools.use is in a program. Callers wanting one login
// used to exclude every other one, and one tried `--use-provider <pool label>`
// (18 of 60 partial runs in one day). Real runs go through cmdRun with fake
// pools and a fake runOneStep (no worker, no meters); the dry run spawns the
// CLI on a fixture home with the echo connector.

import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { cmdRun, parseArgs } from '../src/cli.js';
import { runStepProgram } from '../src/lib/run-step.js';
import { holdPins } from '../src/lib/pool-limits.js';
import { normaliseProgramV3 } from '../src/workflow/program-v3.js';
import { resolveRouteFilter } from '../src/workflow/step-route.js';

const REPO = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const BIN = join(REPO, 'bin', 'bullswarm.js');
const STATE = {
  version: 1, pools: { echo: { enabled: true } }, incumbents: {}, decisionLog: [],
  config: { depthLimit: 2, callerName: 'claude-code', testFixturesMigrated: true },
};
const POOLS = [{ name: 'claude-code:work' }, { name: 'claude-code:acme' }, { name: 'codex' }];

function fixture(t, labels) {
  const root = mkdtempSync(join(tmpdir(), 'bs-use-pool-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const repo = join(root, 'repo');
  mkdirSync(join(home, 'connectors'), { recursive: true });
  mkdirSync(repo);
  writeFileSync(join(home, 'connectors', 'echo.json'), readFileSync(join(REPO, 'src', 'providers', 'echo', 'connector.json')));
  writeFileSync(join(home, 'connectors', 'echo-worker.mjs'), readFileSync(join(REPO, 'src', 'providers', 'echo', 'echo-worker.mjs')));
  writeFileSync(join(home, 'state.json'), `${JSON.stringify(STATE, null, 2)}\n`);
  writeFileSync(join(home, 'pool-labels.json'), `${JSON.stringify({ labels })}\n`);
  execFileSync('git', ['init', '-q', repo]);
  return { home, repo };
}

async function realRun(t, args, { json = false, labels = { 'claude-code:work': 'claude-code:w' } } = {}) {
  const f = fixture(t, labels);
  const saved = { home: process.env.BULLSWARM_HOME, depth: process.env.BULLSWARM_DEPTH, log: console.log, error: console.error };
  const stdout = [];
  const stderr = [];
  const calls = [];
  let code;
  process.env.BULLSWARM_HOME = f.home;
  delete process.env.BULLSWARM_DEPTH;
  console.log = (...parts) => { stdout.push(parts.join(' ')); };
  console.error = (...parts) => { stderr.push(parts.join(' ')); };
  try {
    const opts = parseArgs(['--lane', 'analyze', '--add-dir', f.repo, ...(json ? ['--json'] : []), ...args, '--prompt', 'probe'], { lists: ['check'] });
    code = await cmdRun(opts, {
      buildPools: async () => ({ pools: POOLS }),
      refreshStrategy: async () => {},
      runOneStep: async (input) => { calls.push(input); return { ok: true, why: 'ok', pool: 'codex', model: 'm', runId: 'wf-x', shortId: 'x01' }; },
    });
  } finally {
    console.log = saved.log;
    console.error = saved.error;
    if (saved.home === undefined) delete process.env.BULLSWARM_HOME; else process.env.BULLSWARM_HOME = saved.home;
    if (saved.depth !== undefined) process.env.BULLSWARM_DEPTH = saved.depth;
  }
  return { code, stdout, stderr, calls };
}

test('run --use-pool <id> becomes route.pools.use and counts as the caller\'s pin', async (t) => {
  const r = await realRun(t, ['--use-pool', 'codex']);
  assert.equal(r.code, 0);
  const { request } = r.calls[0];
  assert.deepEqual(request.route.pools.use, ['codex']);
  const [step] = normaliseProgramV3(runStepProgram(request)).steps;
  const filter = resolveRouteFilter({ attempts: [], intent: { cwd: request.targetDir } }, step, POOLS);
  assert.deepEqual(holdPins({ routeFilter: filter }).pools, ['codex']);
});

test('run --use-pool <label> resolves to the pool id with a note on stderr', async (t) => {
  for (const json of [false, true]) {
    const r = await realRun(t, ['--use-pool', 'claude-code:w'], { json });
    assert.equal(r.code, 0);
    assert.deepEqual(r.calls[0].request.route.pools.use, ['claude-code:work']);
    assert.ok(r.stderr.includes('note: --use-pool label "claude-code:w" is pool claude-code:work'), r.stderr.join('\n'));
    assert.deepEqual(r.stdout.filter((line) => line.includes('note:')), []);
  }
});

test('run --use-pool with a name that is no pool and no label exits 2 before anything is launched, listing the pools', async (t) => {
  const r = await realRun(t, ['--use-pool', 'no-such']);
  assert.equal(r.code, 2);
  assert.equal(r.calls.length, 0);
  assert.ok(r.stderr.includes('--use-pool no-such matches no pool or pool label (pools: claude-code:acme, claude-code:work, codex)'), r.stderr.join('\n'));
});

test('run --use-pool with --avoid-pool takes the avoided pools out; nothing left exits 2', async (t) => {
  const kept = await realRun(t, ['--use-pool', 'claude-code:w,codex', '--avoid-pool', 'claude-code:work']);
  assert.equal(kept.code, 0);
  assert.deepEqual(kept.calls[0].request.route.pools.use, ['codex']);
  assert.deepEqual(kept.calls[0].request.route.pools.avoid, ['claude-code:work']);
  const none = await realRun(t, ['--use-pool', 'claude-code:w', '--avoid-pool', 'claude-code:work']);
  assert.equal(none.code, 2);
  assert.equal(none.calls.length, 0);
  assert.ok(none.stderr.includes('--use-pool claude-code:w with --avoid-pool claude-code:work leaves no pool to run on'), none.stderr.join('\n'));
  const same = await realRun(t, ['--use-pool', 'codex', '--avoid-pool', 'codex']);
  assert.equal(same.code, 2);
  assert.equal(same.calls.length, 0);
});

test('run --use-provider given a pool label or id exits 2 and points at --use-pool', async (t) => {
  for (const name of ['claude-code:w', 'claude-code:work']) {
    const r = await realRun(t, ['--use-provider', name]);
    assert.equal(r.code, 2);
    assert.equal(r.calls.length, 0);
    assert.ok(r.stderr.includes(`--use-provider takes a provider; "${name}" is a pool: use --use-pool ${name}`), r.stderr.join('\n'));
  }
});

test('run --use-provider with an unknown name exits 2 and lists the providers; a known one runs', async (t) => {
  const bad = await realRun(t, ['--use-provider', 'nope']);
  assert.equal(bad.code, 2);
  assert.equal(bad.calls.length, 0);
  assert.ok(bad.stderr.includes('--use-provider nope matches no provider (known: claude-code, codex)'), bad.stderr.join('\n'));
  const good = await realRun(t, ['--use-provider', 'codex']);
  assert.equal(good.code, 0);
  assert.deepEqual(good.calls[0].request.route.providers.use, ['codex']);
});

test('run --use-pool with --use-provider: both must hold, and no pool left exits 2', async (t) => {
  const both = await realRun(t, ['--use-pool', 'claude-code:w', '--use-provider', 'claude-code']);
  assert.equal(both.code, 0);
  const none = await realRun(t, ['--use-pool', 'codex', '--use-provider', 'claude-code']);
  assert.equal(none.code, 2);
  assert.equal(none.calls.length, 0);
  assert.ok(none.stderr.includes('no enabled pool is left under --use-pool codex --use-provider claude-code'), none.stderr.join('\n'));
});

test('--avoid-provider with an unknown name still only warns', async (t) => {
  const r = await realRun(t, ['--avoid-provider', 'nope']);
  assert.equal(r.code, 0);
  assert.equal(r.calls.length, 1);
  assert.ok(r.stderr.some((line) => line.startsWith('warning: --avoid-provider nope matches no provider')), r.stderr.join('\n'));
});

function dryRun(f, args) {
  const env = { ...process.env, BULLSWARM_HOME: f.home, BULLSWARM_NO_PACKAGED_PROVIDERS: '1' };
  delete env.BULLSWARM_DEPTH;
  return spawnSync(process.execPath, [BIN, 'run', '--lane', 'analyze', '--dry-run', '--json', '--add-dir', f.repo, '--prompt', 'hi', ...args], {
    cwd: f.repo, env, encoding: 'utf8', timeout: 60_000,
  });
}

test('run --dry-run --use-pool <label> routes to that pool; an unknown name exits 2', (t) => {
  const f = fixture(t, { echo: 'e' });
  const r = dryRun(f, ['--use-pool', 'e']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /^note: --use-pool label "e" is pool echo$/m);
  const verdict = JSON.parse(r.stdout);
  assert.equal(verdict.pick.pool, 'echo');
  assert.match(verdict.routeWhy, /use echo/);
  const bad = dryRun(f, ['--use-pool', 'nope']);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /--use-pool nope matches no pool or pool label \(pools: echo\)/);
});
