// `bullswarm pools hide`: a per-home display setting that takes pools off the
// meter views (Budget, the Claude mod's cards). Display only — routing, the
// `pools` rows and every JSON output keep every pool.
import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import {
  POOL_DISPLAY_FILE, clearPoolDisplayCache, hidePool, isPoolHidden, loadHiddenPools, unhidePool,
} from '../src/lib/pool-display.js';
import { clearPoolLabelCache, setPoolLabel } from '../src/lib/pool-labels.js';
import { buildPools } from '../src/lib/config.js';
import { pickPool } from '../src/lib/route.js';
import { budgetModel } from '../src/workflow/budget-model.js';
import { budgetLines } from '../src/workflow/budget-view.js';
import { meterPools, parsePools } from '../mods/bullswarm/hooks/pools.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(ROOT, 'bin', 'bullswarm.js');
const KNOWN = ['opencode', 'cf:inkling', 'claude-code'];
const strip = (value) => String(value).replace(/\x1b\[[0-9;]*m/g, '');

function tempHome() {
  return mkdtempSync(join(tmpdir(), 'bullswarm-pool-display-'));
}

function cliHome() {
  const home = tempHome();
  mkdirSync(join(home, 'meters'), { recursive: true });
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1, pools: { echo: { enabled: true } }, incumbents: {}, decisionLog: [],
    config: { depthLimit: 2, callerName: 'claude-code', testFixturesMigrated: true },
  }));
  return home;
}

function run(home, argv) {
  return spawnSync(process.execPath, [BIN, ...argv], {
    cwd: ROOT,
    env: { ...process.env, BULLSWARM_HOME: home, BULLSWARM_DISABLE_CLAUDE_PROFILES: '1' },
    encoding: 'utf8',
    input: '',
  });
}

test('store round trip: hide writes pool-display.json, a fresh read sees it, unhide removes it', () => {
  const home = tempHome();
  try {
    assert.deepEqual(loadHiddenPools(home), []);
    assert.equal(hidePool(home, 'opencode', KNOWN).changed, true);
    assert.equal(hidePool(home, 'cf:inkling', KNOWN).changed, true);
    assert.equal(hidePool(home, 'opencode', KNOWN).changed, false, 'hiding twice changes nothing');
    assert.deepEqual(JSON.parse(readFileSync(join(home, POOL_DISPLAY_FILE), 'utf8')).hidden, ['cf:inkling', 'opencode']);
    clearPoolDisplayCache(home);
    assert.deepEqual(loadHiddenPools(home), ['cf:inkling', 'opencode']);
    assert.equal(isPoolHidden('opencode', home), true);
    assert.equal(isPoolHidden('claude-code', home), false);
    const cleared = unhidePool(home, 'opencode', KNOWN);
    assert.equal(cleared.changed, true);
    clearPoolDisplayCache(home);
    assert.deepEqual(loadHiddenPools(home), ['cf:inkling']);
    assert.equal(unhidePool(home, 'opencode', KNOWN).changed, false);
  } finally {
    clearPoolDisplayCache(home);
    rmSync(home, { recursive: true, force: true });
  }
});

test('a pool label as input resolves to the pool id, and the id is what is stored', () => {
  const home = tempHome();
  try {
    setPoolLabel(home, 'opencode', 'oc', KNOWN);
    const result = hidePool(home, 'oc', KNOWN);
    assert.equal(result.pool, 'opencode');
    assert.deepEqual(JSON.parse(readFileSync(join(home, POOL_DISPLAY_FILE), 'utf8')).hidden, ['opencode']);
    assert.equal(unhidePool(home, 'oc', KNOWN).pool, 'opencode');
  } finally {
    clearPoolDisplayCache(home);
    clearPoolLabelCache(home);
    rmSync(home, { recursive: true, force: true });
  }
});

test('an unknown pool is refused as a usage error and nothing is written', () => {
  const home = tempHome();
  try {
    assert.throws(() => hidePool(home, 'nosuch', KNOWN), (error) => error.usageError === true && /unknown pool "nosuch"/.test(error.message));
    assert.throws(() => unhidePool(home, 'nosuch', KNOWN), (error) => error.usageError === true);
    assert.deepEqual(loadHiddenPools(home), []);
    const cli = run(home, ['pools', 'hide', 'nosuch']);
    assert.equal(cli.status, 2);
    assert.match(cli.stderr, /unknown pool "nosuch"/);
  } finally {
    clearPoolDisplayCache(home);
    rmSync(home, { recursive: true, force: true });
  }
});

const meterPool = (name, extra = {}) => ({
  name, enabled: true, pacingWindow: 'weekly', usedPct: 30, elapsedPct: 50, pace: 20, ...extra,
});

test('Budget rows drop a hidden pool and the view ends with the hidden line', () => {
  const now = Date.parse('2026-12-10T12:00:00Z');
  const model = budgetModel([
    meterPool('claude-code'),
    meterPool('opencode', { hiddenFromMeter: true }),
    meterPool('cf:inkling', { hiddenFromMeter: true }),
  ], { now });
  assert.deepEqual(model.rows.map((row) => row.name), ['claude-code']);
  assert.deepEqual(model.hiddenPools, ['opencode', 'cf:inkling']);
  assert.equal(model.totals.pools, 1);
  const { lines } = budgetLines(model, { width: 120, ansi: false, nowMs: now });
  assert.equal(strip(lines.at(-1)), 'hidden: opencode, cf:inkling');
  assert.equal(lines.some((line) => /^opencode|^cf:inkling/.test(strip(line))), false);
  // Nothing hidden: no hidden line.
  const plain = budgetLines(budgetModel([meterPool('claude-code')], { now }), { width: 120, ansi: false, nowMs: now });
  assert.equal(plain.lines.some((line) => /^hidden:/.test(strip(line))), false);
});

test('the Claude mod keeps every parsed pool and its meter views drop the hidden ones', () => {
  const stdout = JSON.stringify({ pools: [{ name: 'claude-code', enabled: true }, { name: 'opencode', enabled: true, hiddenFromMeter: true }] });
  const parsed = parsePools(stdout);
  assert.deepEqual(parsed.map((p) => p.name), ['claude-code', 'opencode']);
  assert.deepEqual(meterPools(parsed).map((p) => p.name), ['claude-code']);
});

test('pools --json keeps a hidden pool with hiddenFromMeter true; the pools table keeps its row and names it last', () => {
  const home = cliHome();
  try {
    const hide = run(home, ['pools', 'hide', 'echo']);
    assert.equal(hide.status, 0, hide.stderr);
    assert.equal(hide.stdout, 'echo hidden from meter views; routing and holds unchanged\n');
    const json = run(home, ['pools', '--json', '--pool', 'echo']);
    assert.equal(json.status, 0, json.stderr);
    const echo = JSON.parse(json.stdout).pools.find((p) => p.name === 'echo');
    assert.ok(echo, json.stdout);
    assert.equal(echo.hiddenFromMeter, true);
    const text = run(home, ['pools', '--pool', 'echo']);
    assert.equal(text.status, 0, text.stderr);
    const lines = text.stdout.trimEnd().split('\n');
    assert.ok(lines.some((line) => line.startsWith('echo ')), text.stdout);
    assert.equal(lines.at(-1), 'hidden from meter views: echo');
    const list = run(home, ['pools', 'hide', '--list', '--json']);
    assert.deepEqual(JSON.parse(list.stdout), { hidden: ['echo'] });
    const clear = run(home, ['pools', 'hide', 'echo', '--clear']);
    assert.equal(clear.status, 0, clear.stderr);
    const after = run(home, ['pools', '--json', '--pool', 'echo']);
    assert.equal(Object.hasOwn(JSON.parse(after.stdout).pools.find((p) => p.name === 'echo'), 'hiddenFromMeter'), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('routing is unaffected: a hidden pool is still picked when it is the only open pool', () => {
  const home = cliHome();
  try {
    hidePool(home, 'echo', ['echo']);
    const built = buildPools(home, Date.now(), {}, { packaged: true }).pools.find((p) => p.name === 'echo');
    assert.equal(built.hiddenFromMeter, true, 'the pool build carries the flag');
    const now = Date.parse('2026-12-10T12:00:00Z');
    const open = {
      name: 'opencode', costRank: 4, lanes: ['analyze', 'build', 'chore'], pacingWindow: 'weekly',
      usedPct: 20, elapsedPct: 50, pace: 30, paceResetsAt: '2026-12-14T00:00:00Z', fiveHourUsedPct: 10,
    };
    const shown = pickPool('build', [open], { now });
    const hidden = pickPool('build', [{ ...open, hiddenFromMeter: true }], { now });
    assert.equal(shown.pick?.pool, 'opencode');
    assert.equal(hidden.pick?.pool, 'opencode');
    assert.equal(hidden.why, shown.why);
  } finally {
    clearPoolDisplayCache(home);
    rmSync(home, { recursive: true, force: true });
  }
});
