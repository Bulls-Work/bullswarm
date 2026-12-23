// `bullswarm run --avoid-pool` takes a pool id or a pool's display label
// (`bullswarm pools label`), like `workflow step rerun --avoid`. A label
// resolves to its id with a note on stderr; a name that is neither still only
// warns. Real runs go through cmdRun with fake pools and a fake runOneStep
// (no worker, no meters); the dry run spawns the CLI on a fixture home with the
// echo connector. stdout stays clean in every case.

import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { cmdRun, parseArgs } from '../src/cli.js';

const REPO = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const BIN = join(REPO, 'bin', 'bullswarm.js');
const STATE = {
  version: 1, pools: { echo: { enabled: true } }, incumbents: {}, decisionLog: [],
  config: { depthLimit: 2, callerName: 'claude-code', testFixturesMigrated: true },
};

function fixture(t, labels) {
  const root = mkdtempSync(join(tmpdir(), 'bs-avoid-label-'));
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

async function realRun(t, args, json, labels = { 'claude-code:wren': 'claude-code:w' }) {
  const f = fixture(t, labels);
  const saved = { home: process.env.BULLSWARM_HOME, depth: process.env.BULLSWARM_DEPTH, log: console.log, error: console.error };
  const stdout = [];
  const stderr = [];
  const calls = [];
  process.env.BULLSWARM_HOME = f.home;
  delete process.env.BULLSWARM_DEPTH;
  console.log = (...parts) => { stdout.push(parts.join(' ')); };
  console.error = (...parts) => { stderr.push(parts.join(' ')); };
  try {
    const opts = parseArgs(['--lane', 'analyze', '--add-dir', f.repo, ...(json ? ['--json'] : []), ...args, '--prompt', 'probe'], { lists: ['check'] });
    await cmdRun(opts, {
      buildPools: async () => ({ pools: [{ name: 'claude-code:wren' }, { name: 'codex' }] }),
      refreshStrategy: async () => {},
      runOneStep: async (input) => { calls.push(input); return { ok: true, why: 'ok', pool: 'codex', model: 'm', runId: 'wf-x', shortId: 'x01' }; },
    });
  } finally {
    console.log = saved.log;
    console.error = saved.error;
    if (saved.home === undefined) delete process.env.BULLSWARM_HOME; else process.env.BULLSWARM_HOME = saved.home;
    if (saved.depth !== undefined) process.env.BULLSWARM_DEPTH = saved.depth;
  }
  return { stdout, stderr, calls };
}

for (const json of [false, true]) {
  const mode = json ? '--json' : 'plain';
  test(`run --avoid-pool <label> avoids that pool id and notes it on stderr (${mode})`, async (t) => {
    const r = await realRun(t, ['--avoid-pool', 'claude-code:w'], json);
    assert.deepEqual(r.calls[0].request.route.pools.avoid, ['claude-code:wren']);
    assert.ok(r.stderr.includes('note: --avoid-pool label "claude-code:w" is pool claude-code:wren'), r.stderr.join('\n'));
    assert.deepEqual(r.stderr.filter((line) => line.startsWith('warning:')), []);
    assert.deepEqual(r.stdout.filter((line) => line.includes('note:')), []);
    if (json) assert.doesNotThrow(() => JSON.parse(r.stdout.join('\n')));
  });

  test(`run --avoid-pool keeps an id as is and warns on a name that is neither id nor label (${mode})`, async (t) => {
    const r = await realRun(t, ['--avoid-pool', 'claude-code:wren,no-such'], json);
    assert.deepEqual(r.calls[0].request.route.pools.avoid, ['claude-code:wren', 'no-such']);
    assert.deepEqual(r.stderr.filter((line) => /^(note|warning):/.test(line)),
      ['warning: --avoid-pool no-such matches no pool (bullswarm pools lists them)']);
    assert.deepEqual(r.stdout.filter((line) => /^(note|warning):/.test(line)), []);
  });

  test(`run --avoid-pool <label> of a pool that is no longer configured notes it once, with no unknown-pool warning (${mode})`, async (t) => {
    const r = await realRun(t, ['--avoid-pool', 'gone-label'], json, { 'claude-code:gone': 'gone-label' });
    assert.deepEqual(r.calls[0].request.route.pools.avoid, ['claude-code:gone']);
    assert.deepEqual(r.stderr.filter((line) => /^(note|warning):/.test(line)),
      ['note: --avoid-pool label "gone-label" is pool claude-code:gone, which is not configured']);
    assert.deepEqual(r.stdout.filter((line) => /^(note|warning):/.test(line)), []);
  });
}

function dryRun(f, args, json) {
  const env = { ...process.env, BULLSWARM_HOME: f.home, BULLSWARM_NO_PACKAGED_PROVIDERS: '1' };
  delete env.BULLSWARM_DEPTH;
  return spawnSync(process.execPath, [BIN, 'run', '--lane', 'analyze', '--dry-run', ...(json ? ['--json'] : []), '--add-dir', f.repo, '--prompt', 'hi', ...args], {
    cwd: f.repo, env, encoding: 'utf8', timeout: 60_000,
  });
}

test('run --dry-run --avoid-pool <label> routes with the pool id and notes it on stderr only', (t) => {
  const f = fixture(t, { echo: 'e' });
  const r = dryRun(f, ['--avoid-pool', 'e'], true);
  assert.match(r.stderr, /^note: --avoid-pool label "e" is pool echo$/m);
  assert.doesNotMatch(r.stderr, /warning:/);
  const verdict = JSON.parse(r.stdout);
  assert.match(verdict.routeWhy, /avoid echo/);
  assert.doesNotMatch(r.stdout, /note:/);
});

test('run --dry-run warns on an unknown --avoid-pool name, plain and --json, stdout clean', (t) => {
  const f = fixture(t, {});
  for (const json of [false, true]) {
    const r = dryRun(f, ['--avoid-pool', 'no-such-pool'], json);
    assert.match(r.stderr, /^warning: --avoid-pool no-such-pool matches no pool \(bullswarm pools lists them\)$/m);
    assert.doesNotMatch(r.stdout, /warning:/);
    if (json) JSON.parse(r.stdout);
  }
});
