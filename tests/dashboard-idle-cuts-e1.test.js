// E1 (refresh-design4): C1b digest-gated catalogue assignment, C4a providers
// threaded once, C4b state threaded once, C4c the licence read memoized.
// Hermetic: temp homes only, injected readers, never the real usage loader,
// meters or worker CLIs.
import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runTableLines } from '../src/workflow/history-view.js';
import { catalogDigest, catalogVersionDecision } from '../src/workflow/dashboard.js';
import { buildPools, buildPoolsLive, loadConnectors } from '../src/lib/config.js';
import { loadState } from '../src/lib/state.js';
import { loadUsage } from '../src/workflow/usage-view.js';
import { readLicencePerDay } from '../src/workflow/dashboard-licence.js';

const plain = (text) => String(text ?? '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');

function tempHome(prefix) {
  const home = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(home, 'workflows'), { recursive: true });
  return { home, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

function runRow(overrides = {}) {
  const state = {
    lifecycle: { status: 'running', startedAt: '2026-11-30T02:00:00.000Z' },
    goal: 'Audit the tree',
    intent: { goal: 'Audit the tree', project: 'bullswarm', cwd: '/work/bullswarm' },
    project: 'bullswarm',
    actions: [{ id: 'a', status: 'running' }, { id: 'b', status: 'pending' }],
    program: { actions: [{ id: 'a' }, { id: 'b' }] },
    attempts: [{
      id: 'a-1', status: 'running', startedAt: '2026-11-30T02:01:00.000Z',
      usage: { api: { usd: 1.23 }, tokenSource: 'provider-reported' },
    }],
    usage: {
      attempts: 1, pricedAttempts: 1, measuredAttempts: 1,
      apiUsd: 1.23, tokenSource: 'provider-reported',
    },
  };
  return {
    runId: 'wf-e1aaaa', shortId: 'e1aaaa', runDir: '/nonexistent', dir: '/nonexistent',
    legacy: false, ongoing: true, state, stepsOk: 0, stepsTotal: 2,
    ...overrides,
  };
}

const mutate = (row, change) => {
  const copy = structuredClone(row);
  change(copy, copy.state);
  return copy;
};

const digestOf = (row) => catalogDigest([row]);

test('C1b: an unchanged ongoing/waiting catalogue does not bump catalogVersion; a changed one does', () => {
  const running = runRow();
  const waiting = runRow({
    runId: 'wf-e1bbbb', shortId: 'e1bbbb', ongoing: false,
    state: {
      lifecycle: {
        status: 'waiting', startedAt: '2026-11-30T01:00:00.000Z',
        waitingFor: [{ id: 'gate-a', type: 'gate', since: '2026-11-30T01:30:00.000Z' }],
      },
      actions: [{ id: 'a', status: 'succeeded' }],
      program: { actions: [{ id: 'a' }] },
      attempts: [],
    },
    stepsOk: 1, stepsTotal: 1,
  });
  const rows = [running, waiting];
  const first = catalogDigest(rows);
  // The 15 s rebuild produced identical rows: swap, no version bump.
  assert.deepEqual(catalogVersionDecision(first, rows), { digest: first, bump: false });
  assert.equal(catalogVersionDecision(null, rows).bump, true, 'the first digest bumps');
  // A finished row is outside the render surface: its changes never bump.
  const finished = runRow({ runId: 'wf-e1cccc', shortId: 'e1cccc', ongoing: false });
  finished.state.lifecycle.status = 'completed';
  assert.equal(catalogDigest([...rows, finished]), first, 'a finished row is not in the digest');
  const moved = mutate(waiting, (row, state) => {
    state.lifecycle.waitingFor = [{ id: 'gate-b', type: 'gate', since: '2026-11-30T01:40:00.000Z' }];
  });
  assert.equal(catalogVersionDecision(first, [running, moved]).bump, true);
});

test('C1b: every digest field moves the digest, and attempt usage moves the rendered cost cell', () => {
  const base = runRow();
  const changes = [
    ['runId', (row) => { row.runId = 'wf-other'; }],
    ['shortId', (row) => { row.shortId = 'other1'; }],
    ['ongoing', (row) => { row.ongoing = false; row.state.lifecycle.status = 'paused'; }],
    ['legacy', (row) => { row.legacy = true; }],
    ['lifecycle.status', (row, state) => { state.lifecycle.status = 'waiting'; }],
    ['lifecycle.startedAt', (row, state) => { state.lifecycle.startedAt = '2026-11-30T03:00:00.000Z'; }],
    ['goal', (row, state) => { state.goal = 'Audit the other tree'; }],
    ['intent.goal', (row, state) => { state.intent.goal = 'Audit the other tree'; }],
    ['intent.description', (row, state) => { state.intent.description = 'a different goal'; }],
    ['project', (row, state) => { state.project = 'other'; }],
    ['intent.project', (row, state) => { state.intent.project = 'other'; }],
    ['intent.cwd', (row, state) => { state.intent.cwd = '/work/elsewhere'; }],
    ['waitingFor', (row, state) => {
      state.lifecycle.status = 'waiting';
      state.lifecycle.waitingFor = [{ id: 'gate-a', type: 'gate' }];
    }],
    ['actions statuses', (row, state) => { state.actions[0].status = 'failed'; }],
    ['program action count', (row, state) => { state.program.actions.push({ id: 'c' }); }],
    ['stepsOk', (row) => { row.stepsOk = 1; }],
    ['stepsTotal', (row) => { row.stepsTotal = 3; }],
    ['attempt id', (row, state) => { state.attempts[0].id = 'a-2'; }],
    ['attempt status', (row, state) => { state.attempts[0].status = 'failed'; }],
    ['attempt startedAt', (row, state) => { state.attempts[0].startedAt = '2026-11-30T02:02:00.000Z'; }],
    ['attempt endedAt', (row, state) => { state.attempts[0].endedAt = '2026-11-30T02:05:00.000Z'; }],
    ['attempt completedAt', (row, state) => { state.attempts[0].completedAt = '2026-11-30T02:06:00.000Z'; }],
    ['attempt usd', (row, state) => { state.attempts[0].usage.api.usd = 4.56; }],
    ['attempt tokenSource', (row, state) => { state.attempts[0].usage.tokenSource = 'estimated:utf8-bytes/4'; }],
    ['planner attempt', (row, state) => {
      state.planner = { attempts: [{ id: 'p-1', status: 'succeeded' }] };
    }],
    ['scout attempt', (row, state) => {
      state.preflight = { scout: { attempts: [{ id: 's-1', status: 'succeeded' }] } };
    }],
    ['state.usage', (row, state) => { state.usage.apiUsd = 2.34; }],
  ];
  const baseDigest = digestOf(base);
  for (const [name, change] of changes) {
    const next = mutate(base, change);
    assert.notEqual(digestOf(next), baseDigest, `${name} moved the digest`);
  }
  // The rendered cost cell of a row WITH attempts derives from attempt.usage
  // (history-view recordCostInfo), so the same field moves it too.
  const costText = (row) => plain(runTableLines([row], { width: 160, ansi: false }).lines.join('\n'));
  assert.match(costText(base), /\$1\.23/);
  const repriced = mutate(base, (row, state) => { state.attempts[0].usage.api.usd = 4.56; });
  assert.match(costText(repriced), /\$4\.56/);
  // A counts-only state.usage change (pricedAttempts) is not in the cost cell
  // but is in the digest: it still reaches the repaint decision.
  const countsOnly = mutate(base, (row, state) => { state.usage.pricedAttempts = 2; });
  assert.notEqual(digestOf(countsOnly), baseDigest, 'a counts-only usage change moves the digest');
  assert.equal(costText(countsOnly), costText(base), 'a counts-only usage change leaves the cost cell alone');
});

test('C1b smoke: a waiting run re-parked from gate A to gate B renders gate B continue command', () => {
  // This passes before and after E1 (waiting runs repaint through the active
  // rows); it is a smoke test of the rendered surface the digest guards.
  const row = runRow({
    runId: 'wf-e1dddd', shortId: 'e1dddd', ongoing: false,
    state: {
      shortId: 'e1dddd',
      lifecycle: {
        status: 'waiting', startedAt: '2026-11-30T01:00:00.000Z',
        waitingFor: [{ id: 'gate-a', type: 'gate', since: '2026-11-30T01:30:00.000Z' }],
      },
      actions: [{ id: 'a', status: 'succeeded' }],
      program: { actions: [{ id: 'a' }] },
      attempts: [],
    },
    stepsOk: 1, stepsTotal: 1,
  });
  const render = (record) => plain(runTableLines([record], { width: 160, ansi: false }).lines.join('\n'));
  assert.match(render(row), /bullswarm workflow continue e1dddd gate-a/);
  const reparked = mutate(row, (copy, state) => {
    state.lifecycle.waitingFor = [{ id: 'gate-b', type: 'gate', since: '2026-11-30T01:40:00.000Z' }];
  });
  const text = render(reparked);
  assert.match(text, /bullswarm workflow continue e1dddd gate-b/);
  assert.doesNotMatch(text, /gate-a/);
  assert.notEqual(digestOf(reparked), digestOf(row));
});

test('C4a/C4b: threaded buildPools and loadUsage deep-equal the unthreaded build on a two-pool home', async () => {
  const { home, cleanup } = tempHome('bsw-e1-thread-');
  try {
    mkdirSync(join(home, 'connectors'), { recursive: true });
    for (const name of ['pool-a', 'pool-b']) {
      writeFileSync(join(home, 'connectors', `${name}.json`), JSON.stringify({
        name, spawn: { cmd: [name] }, lanes: ['build'], costRank: 1,
      }));
    }
    writeFileSync(join(home, 'state.json'), JSON.stringify({
      version: 1,
      pools: { 'pool-a': { enabled: true }, 'pool-b': { enabled: true } },
      incumbents: {}, decisionLog: [], config: { depthLimit: 2 },
    }));
    const now = Date.parse('2026-11-30T04:00:00Z');
    const unthreaded = buildPools(home, now, {});
    const threaded = buildPools(home, now, {}, {
      connectors: loadConnectors(home),
      state: loadState(home),
    });
    assert.deepEqual(threaded, unthreaded, 'threaded buildPools matches the unthreaded defaults');
    assert.deepEqual(threaded.pools.map((pool) => pool.name).sort(), ['pool-a', 'pool-b']);

    let seenProviders = null;
    let seenNames = null;
    const getReadings = async (names, opts) => {
      seenNames = names;
      seenProviders = opts.providers;
      return {};
    };
    const live = await buildPoolsLive(home, now, { getReadings });
    assert.deepEqual(seenNames.sort(), ['pool-a', 'pool-b']);
    assert.ok(Array.isArray(seenProviders) && seenProviders.length >= 2,
      'getAllMeterReadings receives the providers buildPoolsLive loaded once');
    assert.deepEqual(live.pools, unthreaded.pools);
    assert.deepEqual(live.state, unthreaded.state);
    assert.deepEqual(Object.keys(live.connectors).sort(), ['pool-a', 'pool-b']);

    const usage = await loadUsage(home, now, { getReadings });
    // attachPacing adds forecast fields on top of the build; every field the
    // unthreaded build produced must survive identically.
    assert.deepEqual(usage.pools.map((pool) => pool.name).sort(), ['pool-a', 'pool-b']);
    for (const pool of usage.pools) {
      const expected = unthreaded.pools.find((entry) => entry.name === pool.name);
      for (const key of Object.keys(expected)) {
        assert.deepEqual(pool[key], expected[key], `loadUsage ${pool.name}.${key}`);
      }
    }
  } finally { cleanup(); }
});

test('C4c: readLicencePerDay returns the identical object on a hit and a new one on every real input change', () => {
  const { home, cleanup } = tempHome('bsw-e1-licence-');
  const { home: otherHome, cleanup: otherCleanup } = tempHome('bsw-e1-licence-other-');
  try {
    const historyDir = join(home, 'meters', 'history');
    mkdirSync(historyDir, { recursive: true });
    const line = (iso, utilization) => JSON.stringify({ captured_at: iso, weekly: { utilization } });
    const at = (day, hour) => new Date(2026, 10, day, hour).toISOString();
    writeFileSync(join(historyDir, 'relay.jsonl'), [
      line(at(29, 9), 20),
      line(at(30, 9), 40),
    ].join('\n'));
    mkdirSync(join(otherHome, 'meters', 'history'), { recursive: true });
    writeFileSync(join(otherHome, 'meters', 'history', 'relay.jsonl'), [
      line(at(29, 9), 20),
      line(at(30, 9), 40),
    ].join('\n'));

    const now = new Date(2026, 10, 30, 12).getTime();
    const pools = [{ name: 'relay', enabled: true, pacingWindow: 'weekly' }];
    const first = readLicencePerDay(home, pools, { period: '7d', now });
    assert.equal(readLicencePerDay(home, pools, { period: '7d', now }), first,
      'the identical object comes back on a hit');

    const disabled = readLicencePerDay(home, [{ ...pools[0], enabled: false }], { period: '7d', now });
    assert.notEqual(disabled, first, 'disabling the pool recomputes');
    assert.equal(disabled.rows.length, 0, 'the disabled pool leaves the rows');
    assert.equal(disabled.reason, 'meter history is not loaded');

    appendFileSync(join(historyDir, 'relay.jsonl'), `\n${line(at(30, 10), 55)}`);
    const grown = readLicencePerDay(home, pools, { period: '7d', now });
    assert.notEqual(grown, first, 'a grown history file recomputes');
    const today = grown.rows.at(-1);
    assert.equal(today.segments[0].value, 55, 'the appended reading is the day value');

    const elsewhere = readLicencePerDay(otherHome, pools, { period: '7d', now });
    assert.notEqual(elsewhere, first, 'a different home recomputes');

    const tomorrow = readLicencePerDay(home, pools, { period: '7d', now: now + 24 * 60 * 60_000 });
    assert.notEqual(tomorrow, first, 'the next local day recomputes');
  } finally { cleanup(); otherCleanup(); }
});

test('C4c: the memo never holds more than 32 keys (oldest dropped, newest still a hit)', () => {
  const { home, cleanup } = tempHome('bsw-e1-licence-bound-');
  try {
    const now = new Date(2026, 10, 30, 12).getTime();
    const pool = (index) => [{ name: `pool-${index}`, enabled: true, pacingWindow: 'weekly' }];
    const results = [];
    for (let index = 0; index < 33; index += 1) {
      results.push(readLicencePerDay(home, pool(index), { period: '7d', now }));
    }
    // The newest key is still cached; the oldest of 33 was evicted.
    assert.equal(readLicencePerDay(home, pool(32), { period: '7d', now }), results[32]);
    assert.notEqual(readLicencePerDay(home, pool(0), { period: '7d', now }), results[0]);
  } finally { cleanup(); }
});

test('C1b: the fields the minutes and status cells read move the digest (finishedAt, wallSec, durationMs, row.status)', () => {
  // Real attempt records carry finishedAt and wallSec (attempt-record.js
  // normalizeAttempt), which metrics.js attemptInterval/attemptWallSec read
  // for the minutes cell; history-view statusValue prefers row.status (the
  // liveness/cancellation status) over lifecycle.status. Review qaav5a.
  const base = runRow();
  const baseDigest = digestOf(base);
  for (const [name, change] of [
    ['attempt finishedAt', (row, state) => { state.attempts[0].finishedAt = '2026-11-30T02:07:00.000Z'; }],
    ['attempt wallSec', (row, state) => { state.attempts[0].wallSec = 95; }],
    ['attempt durationMs', (row, state) => { state.attempts[0].durationMs = 95_000; }],
    ['row.status', (row) => { row.status = 'interrupted'; }],
  ]) {
    assert.notEqual(digestOf(mutate(base, change)), baseDigest, `${name} moved the digest`);
  }
  const table = (row) => plain(runTableLines([row], { width: 160, ansi: false }).lines.join('\n'));
  assert.notEqual(table(mutate(base, (row) => { row.status = 'interrupted'; })), table(base), 'row.status is rendered');
});
