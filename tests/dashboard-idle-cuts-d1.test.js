// Cut D1 (plan refresh-design3, C1(a) + C2 + C5): the 10 s usage arrival
// painted unconditionally and dashboardModel built BOTH aggregates on every
// page, keyed on object identity that every reload replaced. The arrival now
// routes through paintIfChanged with assignment, per-pool and meter-history
// digests in the signature; the aggregates are built only for the pages
// that render them, over a content-keyed cache; the signature is computed
// once per paint decision and passed through to the build.
//
// Old-code status (verified against `git show HEAD:src/workflow/dashboard.js`
// in a scratch copy, never by stashing): only the two tests marked "fails on
// the old code" below fail there — (1) the idle-arrival skip and (5) the
// Runs-page aggregate gate. The assignment, error, page-switch, toggle and
// key tests are acceptance coverage: they pass on the old code too, because
// the old arrival painted unconditionally, the old Budget page always
// painted, and every page switch paints at once. The plan's rung test (3)
// is dropped: nothing on Home or Runs renders model.rungs (Fleet only,
// which never skips).
import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { runDashboard, dashboardModel } from '../src/workflow/dashboard.js';

class FakeInput extends EventEmitter {
  isTTY = true;
  setRawMode() {}
  resume() {}
  pause() {}
}
class FakeOutput extends EventEmitter {
  isTTY = true;
  columns = 120;
  rows = 30;
  write() {}
}
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const plain = (text) => String(text ?? '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');

// The dashboard's clock stands still at this instant, so a test's frame
// counts cannot be flipped by a real minute boundary. The minute member of
// the frame signature reads the injected `now`, not Date.now().
const FIXED_NOW = Date.now();

// The usage the tests hand the dashboard instead of the real loader: no
// connectors, credentials or meter snapshots are ever read. Every call
// returns NEW objects with the configured content, the way loadUsage does,
// so a content-equal arrival is never also identity-equal.
function usageStub() {
  const state = {
    loads: 0,
    usage: { pools: [], assignments: [], rungs: [], capturedAt: null },
    error: null,
  };
  const clone = (value) => (Array.isArray(value)
    ? value.map((entry) => ({ ...entry }))
    : value && typeof value === 'object' ? { ...value } : value);
  return {
    state,
    load: async () => {
      state.loads += 1;
      if (state.error) throw state.error;
      return {
        pools: clone(state.usage.pools),
        assignments: clone(state.usage.assignments),
        rungs: clone(state.usage.rungs),
        capturedAt: state.usage.capturedAt,
      };
    },
    set: (usage) => { state.usage = usage; },
    fail: (error) => { state.error = error; },
  };
}

function emptyHome() {
  const home = mkdtempSync(join(tmpdir(), 'bsw-idle-cuts-d1-'));
  // home-model reads BULLSWARM_HOME (else ~/.bullswarm) for the calibration
  // ledger and run dirs; pin it to the temp home so no fixture can reach the
  // real one (review 8kc2ya).
  const priorHome = process.env.BULLSWARM_HOME;
  process.env.BULLSWARM_HOME = home;
  mkdirSync(join(home, 'workflows'), { recursive: true });
  // A configured home: the dashboard opens on Home instead of setup.
  writeFileSync(join(home, 'config.json'), JSON.stringify({ setupComplete: true }));
  return {
    home,
    cleanup: () => {
      if (priorHome === undefined) delete process.env.BULLSWARM_HOME; else process.env.BULLSWARM_HOME = priorHome;
      rmSync(home, { recursive: true, force: true });
    },
  };
}

// One dashboard under test: temp home, TTY fakes, no reprice/prune children,
// a still injected clock, onFrame counting every built frame, and the usage
// stub above (never the real loader).
function openDashboard(home, { loadUsage, onAggregateBuild = null } = {}) {
  const input = new FakeInput();
  const output = new FakeOutput();
  let frames = 0;
  let lastLines = [];
  const running = runDashboard(home, {
    input, output, refreshMs: 80, spinnerMs: 200,
    autoReprice: false, autoPrune: false, homeDir: home,
    loadUsage, onAggregateBuild,
    now: () => FIXED_NOW,
    onFrame: (frame) => { frames += 1; lastLines = frame.lines; },
  });
  return {
    input,
    running,
    quit: async () => {
      input.emit('data', Buffer.from('q'));
      return running;
    },
    count: () => frames,
    lastText: () => plain(lastLines.join('\n')),
  };
}

// Open the Runs page and let the opening frame, the usage arrival and a few
// refresh ticks settle, so counting starts from a page that is already
// skipping. Returns the settled frame count.
const openRunsPage = async (dash) => {
  await wait(150);
  dash.input.emit('data', Buffer.from('r'));
  await wait(300);
  return dash.count();
};

// (1) — fails on the old code. Usage arrivals are gated by USAGE_EVERY_MS on
// Date.now(), not the injected clock, so the test mocks Date (node:test
// timers, the tests/workflow-dashboard.test.js precedent) and ticks it past
// the gate; the real 80 ms refresh ticks then fire the arrival. Never a
// 20 s wall-clock wait. The tick stays under the catalogue's 15 s TTL so a
// catalogue rebuild (which legitimately repaints through catalogVersion)
// cannot pollute the count.
test('an idle Runs page builds no frame across a usage arrival returning equal content in a new object', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { home, cleanup } = emptyHome();
  try {
    const stub = usageStub();
    const dash = openDashboard(home, { loadUsage: stub.load });
    const settled = await openRunsPage(dash);
    const loadsBefore = stub.state.loads;
    t.mock.timers.tick(10_500);
    await wait(250);
    assert.ok(stub.state.loads > loadsBefore, `a second usage arrival landed (${stub.state.loads - loadsBefore})`);
    assert.equal(dash.count(), settled, 'the equal-content arrival built no frame');
    await wait(400);
    assert.equal(dash.count(), settled, 'no frame across it and several more refresh ticks');
    assert.equal(await dash.quit(), 0);
  } finally { cleanup(); }
});

// (2) — acceptance. An arrival whose only change is an assignment appearing
// or disappearing repaints Home: the assignment digest moved.
test('an arrival whose only change is a new or removed assignment repaints Home', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { home, cleanup } = emptyHome();
  try {
    const stub = usageStub();
    const dash = openDashboard(home, { loadUsage: stub.load });
    await wait(300);
    const settled = dash.count();
    // Assignments carry no status field (pre-flight q2nnvs): id, runId,
    // actionId, startedAt, expectedMinutes and pool are the digest members.
    stub.set({
      pools: [], rungs: [], capturedAt: null,
      assignments: [{
        id: 'asg-1', runId: 'wf-live', actionId: 'audit-files',
        startedAt: '2026-11-29T09:00:00.000Z', expectedMinutes: 12, pool: 'cf:inkling',
      }],
    });
    t.mock.timers.tick(10_500);
    await wait(250);
    assert.ok(dash.count() > settled, 'a new assignment repainted Home');
    const afterAdd = dash.count();
    stub.set({ pools: [], rungs: [], capturedAt: null, assignments: [] });
    t.mock.timers.tick(10_500);
    await wait(250);
    assert.ok(dash.count() > afterAdd, 'the assignment being removed repainted Home');
    assert.equal(await dash.quit(), 0);
  } finally { cleanup(); }
});

// (4) — acceptance. The error path still paints: the message it sets is a
// signature member, so paintIfChanged repaints it.
test('a usage error sets the message and repaints', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { home, cleanup } = emptyHome();
  try {
    const stub = usageStub();
    const dash = openDashboard(home, { loadUsage: stub.load });
    await wait(300);
    const settled = dash.count();
    stub.fail(new Error('meters unreachable'));
    t.mock.timers.tick(10_500);
    await wait(250);
    assert.ok(dash.count() > settled, 'the usage error repainted');
    assert.match(dash.lastText(), /usage unavailable: meters unreachable/, 'the message line shows the error');
    assert.equal(await dash.quit(), 0);
  } finally { cleanup(); }
});

// (5) — fails on the old code (both halves). Left: dashboardModel with
// page 'runs' builds no aggregate at all, witnessed by rollup records that
// count every read (the tests/dashboard-paint-cost.test.js pattern) and by
// the injected aggregateCache staying empty. Right: the live dashboard,
// where paintUnsafe hands the open page to dashboardModel, witnessed by the
// injected onAggregateBuild counter.
test('dashboardModel builds no Stats or Budget aggregate for the Runs page', () => {
  const usage = { pools: [], assignments: [], rungs: [], capturedAt: null };
  const counter = { reads: 0 };
  const rollups = Array.from({ length: 5 }, (_, index) => {
    const record = {};
    for (const [key, value] of Object.entries({ runId: `wf-${index}`, pool: 'echo' })) {
      Object.defineProperty(record, key, {
        enumerable: true,
        get() { counter.reads += 1; return value; },
      });
    }
    return record;
  });
  const cache = {};
  const runsModel = dashboardModel(null, {
    usage, rollups, nowMs: FIXED_NOW, aggregateCache: cache, page: 'runs',
  });
  assert.equal(counter.reads, 0, 'no aggregate read the rollups');
  assert.equal(runsModel.stats, null, 'the Runs page builds no Stats aggregate');
  assert.equal(runsModel.budget, null, 'the Runs page builds no Budget aggregate');
  assert.equal(cache.stats, undefined, 'nothing was stored for a later page');
  assert.equal(cache.budget, undefined);

  // The pages that render an aggregate still build it — their own alone. All
  // three calls share one rollups array: the cache key uses its identity
  // (readIndex replaces it only when the index changed), the way the live
  // dashboard holds one array across ticks.
  const sharedRollups = [];
  const statsModel = dashboardModel(null, {
    usage, rollups: sharedRollups, nowMs: FIXED_NOW, aggregateCache: cache, page: 'stats',
  });
  assert.ok(statsModel.stats, 'the Stats page builds its aggregate');
  assert.equal(statsModel.budget, null, 'the Stats page builds no Budget aggregate');
  const budgetModel2 = dashboardModel(null, {
    usage, rollups: sharedRollups, nowMs: FIXED_NOW, aggregateCache: cache, page: 'budget',
  });
  assert.ok(budgetModel2.budget, 'the Budget page builds its aggregate');
  assert.equal(budgetModel2.stats, null, 'the Budget page builds no Stats aggregate');
  // Home reuses what the two built under the same content key.
  let homeBuilds = 0;
  const homeModel = dashboardModel(null, {
    usage, rollups: sharedRollups, nowMs: FIXED_NOW, aggregateCache: cache, page: 'home',
    onAggregateBuild: () => { homeBuilds += 1; },
  });
  assert.ok(homeModel.stats && homeModel.budget, 'Home holds both aggregates');
  assert.equal(homeBuilds, 0, 'Home reused the content-keyed cache, building nothing');
  // And a caller that passes no page keeps today's both-aggregates behaviour.
  const noPageModel = dashboardModel(null, { usage, rollups: [] });
  assert.ok(noPageModel.stats && noPageModel.budget, 'without a page both aggregates are built');
});

test('the live Runs page builds no Stats or Budget aggregate across arrivals and ticks', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { home, cleanup } = emptyHome();
  try {
    const stub = usageStub();
    let builds = 0;
    const dash = openDashboard(home, {
      loadUsage: stub.load,
      onAggregateBuild: () => { builds += 1; },
    });
    await wait(150);
    assert.ok(builds >= 1, `the opening Home paint built the aggregates (${builds})`);
    dash.input.emit('data', Buffer.from('r'));
    await wait(300);
    const settled = dash.count();
    const settledBuilds = builds;
    t.mock.timers.tick(10_500);
    await wait(400);
    assert.equal(dash.count(), settled, 'the idle Runs page built no frame');
    assert.equal(builds, settledBuilds, 'no aggregate was built while Runs was open');
    assert.equal(await dash.quit(), 0);
  } finally { cleanup(); }
});

// (6) — acceptance. The Stats and Budget pages render their aggregates.
test('switching to Stats and to Budget shows their aggregates', async () => {
  const { home, cleanup } = emptyHome();
  try {
    const stub = usageStub();
    const dash = openDashboard(home, { loadUsage: stub.load });
    await wait(200);
    dash.input.emit('data', Buffer.from('s'));
    await wait(150);
    assert.match(dash.lastText(), /Stats ·/, 'the Stats page opened');
    dash.input.emit('data', Buffer.from('b'));
    await wait(150);
    assert.match(dash.lastText(), /Budget ·/, 'the Budget page opened');
    assert.equal(await dash.quit(), 0);
  } finally { cleanup(); }
});

// (7) — acceptance. A pool toggled from enabled to disabled with the same
// captured_at changes the Budget page within one refresh: enabled is a
// member of the per-pool digest (both signature and cache key), so the
// budget aggregate is rebuilt and the page names the disabled pool beside
// the row of the pool that is still enabled.
test('a pool toggled to disabled with the same captured_at changes the Budget page within one refresh', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { home, cleanup } = emptyHome();
  try {
    const stub = usageStub();
    const pool = (name, enabled) => ({
      name, poolLabel: name, enabled,
      meterSnapshot: { captured_at: '2026-11-29T09:00:00.000Z' },
    });
    stub.set({
      pools: [pool('alpha', true), pool('echo', true)],
      assignments: [], rungs: [], capturedAt: '2026-11-29T09:00:00.000Z',
    });
    const dash = openDashboard(home, { loadUsage: stub.load });
    await wait(200);
    dash.input.emit('data', Buffer.from('b'));
    await wait(300);
    assert.match(dash.lastText(), /alpha/, 'the enabled pools render on the Budget page');
    assert.doesNotMatch(dash.lastText(), /disabled:/, 'no pool is disabled yet');
    stub.set({
      pools: [pool('alpha', true), pool('echo', false)],
      assignments: [], rungs: [], capturedAt: '2026-11-29T09:00:00.000Z',
    });
    t.mock.timers.tick(10_500);
    await wait(300);
    assert.match(dash.lastText(), /disabled: echo/, 'the Budget page names the disabled pool within one refresh');
    assert.match(dash.lastText(), /alpha/, 'the still-enabled pool keeps its row');
    assert.equal(await dash.quit(), 0);
  } finally { cleanup(); }
});

// (8) — acceptance. Interactive paths still paint at once, never through the
// gate.
test('a key press still repaints at once', async () => {
  const { home, cleanup } = emptyHome();
  try {
    const stub = usageStub();
    const dash = openDashboard(home, { loadUsage: stub.load });
    const settled = await openRunsPage(dash);
    await wait(200);
    assert.equal(dash.count(), settled, 'the skipped stretch built no frame');
    // The press is handled synchronously, so the count must move at once.
    dash.input.emit('data', Buffer.from('j'));
    assert.ok(dash.count() > settled, 'the key press repainted at once');
    assert.equal(await dash.quit(), 0);
  } finally { cleanup(); }
});

// Review 8kc2ya: a usage error line must clear once usage loads again; the
// arrival goes through the signature, so a message nobody clears stayed on
// screen until some unrelated input moved.
test('a later successful usage arrival clears the usage-unavailable line', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { home, cleanup } = emptyHome();
  try {
    const stub = usageStub();
    const dash = openDashboard(home, { loadUsage: stub.load });
    await wait(300);
    stub.fail(new Error('meters unreachable'));
    t.mock.timers.tick(10_500);
    await wait(250);
    assert.match(dash.lastText(), /usage unavailable: meters unreachable/, 'the error line shows first');
    stub.fail(null);
    t.mock.timers.tick(10_500);
    await wait(250);
    assert.doesNotMatch(dash.lastText(), /usage unavailable/, 'the next good arrival cleared the line');
    assert.equal(await dash.quit(), 0);
  } finally { cleanup(); }
});
