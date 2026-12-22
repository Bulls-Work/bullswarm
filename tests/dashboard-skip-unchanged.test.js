// C4 (paintIfChanged): the one-second refresh and the spinner tick rebuilt
// the whole frame even when nothing they painted had changed. The timer
// paths now compare a frame signature and skip the rebuild when it did not
// move; every interactive path still paints unconditionally, and every page
// but Home and Runs never skips. Each test counts frames with onFrame, which
// fires only when a frame is built, never on a skip.
import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { runDashboard } from '../src/workflow/dashboard.js';
import { createV2GoalDocument, createV2State } from '../src/workflow/v2-state.js';
import { applyV2PlannerResponse } from '../src/workflow/v2-planner.js';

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

// Usage the tests hand the dashboard instead of the real loader: no pools, so
// no connector, credential or meter snapshot is read (review gbawma), and the
// usage arrival lands at once instead of 2-3 s into a counted window.
let usageLoads = 0;
const stubUsage = async () => {
  usageLoads += 1;
  return { pools: [], assignments: [], rungs: [], capturedAt: null };
};

function emptyHome() {
  const home = mkdtempSync(join(tmpdir(), 'bsw-skip-unchanged-'));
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

function v2Actions() {
  return [
    { id: 'audit-files', purpose: 'Audit every file', dependsOn: [], affects: ['requirement-1'], ownedFiles: ['audit.md'], prompt: 'Audit them.', lane: 'build', effort: 'low', evidenceFor: [], inputs: [], produces: ['audit'] },
    { id: 'inspect-audit', purpose: 'Inspect the audit', dependsOn: ['audit-files'], affects: [], ownedFiles: [], prompt: 'Inspect it.', lane: 'analyze', effort: 'low', evidenceFor: ['requirement-1'], inputs: ['audit'], produces: [] },
  ];
}

// state.json the way the kernel writes it: a temp file renamed into place
// inside the run directory. The tests that finish or step a run use the same
// route, so the detectors see what a real writer produces.
function writeRunState(dir, state) {
  const temp = join(dir, `state.json.${process.pid}.tmp`);
  writeFileSync(temp, JSON.stringify(state));
  renameSync(temp, join(dir, 'state.json'));
}

// A live V2 run a real home could hold: a program, a lifecycle, and a runner
// whose pid is this process with a fresh heartbeat, so the run reads as
// ongoing everywhere.
function writeV2Run(home, { runId = 'wf-live', shortId = 'liv123', status = 'running' } = {}) {
  const dir = join(home, 'workflows', runId);
  mkdirSync(dir, { recursive: true });
  const document = createV2GoalDocument({
    goal: 'Audit every file autonomously.',
    cwd: home,
    requirements: [{ id: 'requirement-1', text: 'Every file is audited.', mandatory: true }],
    settings: { scout: false },
  });
  let state = createV2State(document, { runId, shortId });
  state = applyV2PlannerResponse(state, {
    schemaVersion: 'bullswarm.workflow.planner-response.v2', kind: 'program',
    summary: 'Audit then inspect.',
    program: { schemaVersion: 'bullswarm.workflow.program.v2', actions: v2Actions() },
  });
  state.lifecycle = { status, startedAt: new Date().toISOString(), finishedAt: null, resultFile: null };
  state.runner = { pid: process.pid, lastHeartbeatAt: new Date().toISOString() };
  writeRunState(dir, state);
  return { dir, state };
}

// One dashboard under test: temp home, TTY fakes, no reprice/prune children,
// a still clock by default, and onFrame counting every built frame.
function openDashboard(home, { token = null, refreshMs = 80, spinnerMs = 200, now = null } = {}) {
  const input = new FakeInput();
  const output = new FakeOutput();
  let frames = 0;
  let lastLines = [];
  const running = runDashboard(home, {
    input, output, token, refreshMs, spinnerMs,
    autoReprice: false, autoPrune: false, homeDir: home, loadUsage: stubUsage,
    now: now ?? (() => FIXED_NOW),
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

test('an idle Runs page with no active run builds no frame across several refresh ticks', async () => {
  const { home, cleanup } = emptyHome();
  try {
    const dash = openDashboard(home);
    const settled = await openRunsPage(dash);
    assert.ok(settled >= 2, `the opening frame and the Runs page were painted (${settled})`);
    await wait(5 * 80 + 100);
    assert.equal(dash.count(), settled, 'no frame was built across several refresh and spinner ticks');
    assert.equal(await dash.quit(), 0);
  } finally { cleanup(); }
});

test('a run that finishes through the real files changes the frame within two refresh ticks', async () => {
  const { home, cleanup } = emptyHome();
  try {
    const { dir, state } = writeV2Run(home);
    const dash = openDashboard(home);
    const settled = await openRunsPage(dash);
    // Finish the run the way the kernel does: state.json with a completed
    // lifecycle via temp + rename, plus a finished marker (rollup.json).
    state.lifecycle = {
      status: 'completed',
      startedAt: state.lifecycle.startedAt,
      finishedAt: new Date().toISOString(),
      resultFile: null,
    };
    writeRunState(dir, state);
    writeFileSync(join(dir, 'rollup.json'), JSON.stringify({ runId: 'wf-live' }));
    await wait(2 * 80 + 60);
    assert.ok(dash.count() > settled, `a frame was built within two refresh ticks (${dash.count() - settled})`);
    assert.equal(await dash.quit(), 0);
  } finally { cleanup(); }
});

test('an active run whose action moves from pending to running repaints within one refresh, no step succeeding', async () => {
  const { home, cleanup } = emptyHome();
  try {
    const { dir, state } = writeV2Run(home);
    assert.equal(state.actions.filter((action) => action.status === 'succeeded').length, 0,
      'the fixture has no succeeded step');
    const dash = openDashboard(home);
    const settled = await openRunsPage(dash);
    // Real bytes move in state.json: the action's status, written through
    // the temp + rename path. No step succeeds; stepsOk stays 0.
    state.actions[0].status = 'running';
    writeRunState(dir, state);
    await wait(80 + 60);
    assert.ok(dash.count() > settled, `a frame was built within one refresh (${dash.count() - settled})`);
    assert.equal(await dash.quit(), 0);
  } finally { cleanup(); }
});

test('the minute boundary repaints', async () => {
  const { home, cleanup } = emptyHome();
  try {
    // The injected clock sits exactly mid-minute, so the boundary is one
    // controlled step away and cannot be crossed by the real clock.
    let fakeNow = (Math.floor(FIXED_NOW / 60_000) + 0.5) * 60_000;
    const dash = openDashboard(home, { now: () => fakeNow });
    const settled = await openRunsPage(dash);
    await wait(200);
    assert.equal(dash.count(), settled, 'a still clock builds no frame');
    fakeNow += 61_000;
    await wait(80 + 60);
    assert.ok(dash.count() > settled, `the minute boundary built a frame within one refresh (${dash.count() - settled})`);
    assert.equal(await dash.quit(), 0);
  } finally { cleanup(); }
});

test('a key press always repaints', async () => {
  const { home, cleanup } = emptyHome();
  try {
    const dash = openDashboard(home);
    const settled = await openRunsPage(dash);
    await wait(200);
    assert.equal(dash.count(), settled, 'the skipped stretch built no frame');
    // The press is handled synchronously, so the count must move at once.
    dash.input.emit('data', Buffer.from('j'));
    assert.ok(dash.count() > settled, 'the key press repainted at once');
    assert.equal(await dash.quit(), 0);
  } finally { cleanup(); }
});

test('the Run page of an active run keeps repainting every refresh; the same fixture on Home builds none', async () => {
  {
    const { home, cleanup } = emptyHome();
    try {
      writeV2Run(home);
      const dash = openDashboard(home, { token: 'wf-live' });
      await wait(250);
      const settled = dash.count();
      await wait(3 * 80 + 120);
      const painted = dash.count() - settled;
      assert.ok(painted > 2, `the Run page repainted on every refresh tick (${painted} frames)`);
      assert.equal(await dash.quit(), 0);
    } finally { cleanup(); }
  }
  {
    const { home, cleanup } = emptyHome();
    try {
      writeV2Run(home);
      const dash = openDashboard(home);
      await wait(250);
      const settled = dash.count();
      await wait(3 * 80 + 120);
      assert.equal(dash.count(), settled,
        'the same fixture on Home with no change built no frame over the same window');
      assert.equal(await dash.quit(), 0);
    } finally { cleanup(); }
  }
});

test('a run waiting at a gate whose state.json changes repaints within one catalogue refresh', async () => {
  const { home, cleanup } = emptyHome();
  try {
    const { dir, state } = writeV2Run(home, { status: 'waiting' });
    // A caller-planner pause: the run waits at a gate, so the Runs page
    // holds it through the active rows and the catalogue alike.
    state.planner = { ...(state.planner ?? {}), awaiting: 'caller' };
    writeRunState(dir, state);
    const dash = openDashboard(home);
    const settled = await openRunsPage(dash);
    assert.match(dash.lastText(), /liv123/, 'the waiting run renders on the Runs page');
    // Real bytes move in state.json; the repaint must land well inside the
    // catalogue's 15 s refresh window.
    state.actions[0].status = 'running';
    writeRunState(dir, state);
    await wait(2 * 80 + 60);
    assert.ok(dash.count() > settled, `a frame was built within one catalogue refresh (${dash.count() - settled})`);
    assert.equal(await dash.quit(), 0);
  } finally { cleanup(); }
});

// Review i64jji finding 1: a finished task's prompt file rewritten in place
// (no ledger field moves) must reach the Runs page. readTaskLedger used to
// keep the old tasks object whenever its id/time fingerprint matched, so the
// new text never arrived, skip or no skip.
test('a finished task whose prompt file is rewritten shows the new text on the Runs page', async () => {
  const { home, cleanup } = emptyHome();
  try {
    mkdirSync(join(home, 'runs'), { recursive: true });
    const prompt = join(home, 'runs', 'task-rewrite.md');
    writeFileSync(prompt, 'zebra quartz original wording\n');
    const startedAt = new Date(FIXED_NOW - 5 * 60_000).toISOString();
    const endedAt = new Date(FIXED_NOW - 3 * 60_000).toISOString();
    writeFileSync(join(home, 'state.json'), JSON.stringify({ decisionLog: [{
      kind: 'run', id: 'task-rewrite', lane: 'build', pool: 'echo', model: 'echo-local',
      project: 'bullswarm', startedAt, endedAt, ok: true, taskFile: prompt,
    }] }));
    const dash = openDashboard(home);
    await openRunsPage(dash);
    assert.match(dash.lastText(), /zebra quartz original/, 'the task row shows its prompt');
    writeFileSync(prompt, 'walrus prism rewritten wording, longer than before\n');
    await wait(3 * 80 + 60);
    assert.match(dash.lastText(), /walrus prism rewritten/, 'the rewritten prompt reached the Runs page');
    // Once the new text is on screen, the page skips again: a text check
    // that moved on every tick would repaint forever.
    const after = dash.count();
    await wait(4 * 80);
    assert.equal(dash.count(), after, 'no frame was built once the new text was shown');
    assert.equal(await dash.quit(), 0);
  } finally { cleanup(); }
});

// Review i64jji finding 2: Home's per-step progress bar fills continuously
// (elapsed / expected over 4-10 cells), so a short step can cross a cell
// inside one minute. While a run is active, Home's clock member is a 5 s
// floor instead of the minute.
test('Home with an active run repaints when the clock moves 6 s inside one minute', async () => {
  const { home, cleanup } = emptyHome();
  try {
    writeV2Run(home);
    let fakeNow = Math.floor(FIXED_NOW / 60_000) * 60_000 + 10_000;
    const dash = openDashboard(home, { now: () => fakeNow });
    await wait(300);
    const settled = dash.count();
    await wait(200);
    assert.equal(dash.count(), settled, 'a still clock builds no frame');
    fakeNow += 6_000;
    await wait(80 + 60);
    assert.ok(dash.count() > settled, `6 s inside the minute built a frame (${dash.count() - settled})`);
    assert.equal(await dash.quit(), 0);
  } finally { cleanup(); }
});

// Review gbawma: the harness must never reach the real meter layer. The
// dashboard reads usage only through its injected loader.
test('the dashboard reads usage through the injected loader', async () => {
  const { home, cleanup } = emptyHome();
  try {
    const before = usageLoads;
    const dash = openDashboard(home);
    await wait(200);
    assert.ok(usageLoads > before, `the injected usage loader was called (${usageLoads - before})`);
    assert.equal(await dash.quit(), 0);
  } finally { cleanup(); }
});

// Opus review tin7ma: ages round to the nearest minute (ageText), so they
// change 30 s past an event's minute, not at the wall-clock minute. The
// clock member is a 30 s bucket, so a skipped Home/Runs frame is never more
// than 30 s behind an age change.
test('the clock member moves every 30 s, inside one wall-clock minute', async () => {
  const { home, cleanup } = emptyHome();
  try {
    let fakeNow = Math.floor(FIXED_NOW / 60_000) * 60_000 + 1_000;
    const dash = openDashboard(home, { now: () => fakeNow });
    const settled = await openRunsPage(dash);
    await wait(200);
    assert.equal(dash.count(), settled, 'a still clock builds no frame');
    fakeNow += 31_000;
    await wait(80 + 60);
    assert.ok(dash.count() > settled, `31 s inside the same minute built a frame (${dash.count() - settled})`);
    assert.equal(await dash.quit(), 0);
  } finally { cleanup(); }
});

// Review sy927i: the error path of paint() never recorded a signature, so a
// Home page whose build kept throwing was rebuilt (and threw) on every
// refresh tick. The usage stub's `pools` getter throws whenever it is read
// inside paintUnsafe (the page build) and counts each throw; the error frame
// and the signature read it from outside paintUnsafe, so they still work.
test('a Home page whose build keeps throwing is not rebuilt on every idle tick; a real change still rebuilds it', async () => {
  const { home, cleanup } = emptyHome();
  let throws = 0;
  const throwingUsage = async () => ({
    get pools() {
      if (new Error().stack.includes('paintUnsafe')) { throws += 1; throw new Error('home build exploded'); }
      return [];
    },
    assignments: [], rungs: [], capturedAt: null,
  });
  const input = new FakeInput();
  const output = new FakeOutput();
  let written = '';
  output.write = (chunk) => { written += String(chunk); return true; };
  const running = runDashboard(home, {
    input, output, refreshMs: 80, spinnerMs: 200,
    autoReprice: false, autoPrune: false, homeDir: home, loadUsage: throwingUsage,
    now: () => FIXED_NOW,
  });
  try {
    await wait(300);
    // Empty pools leave the signature unchanged, so the usage arrival alone
    // skips the rebuild; a width change makes the timer path build the page.
    output.columns = 110;
    await wait(300);
    assert.match(plain(written), /display error: home build exploded/);
    const settled = throws;
    assert.ok(settled >= 1, 'the throwing build ran');
    await wait(800); // about ten refresh ticks with nothing changed
    assert.ok(throws - settled <= 1, `idle ticks rebuilt the throwing page ${throws - settled} times`);
    const beforeChange = throws;
    output.columns = 100; // a real change the signature sees, without a resize event
    await wait(300);
    assert.ok(throws > beforeChange, 'a changed terminal width rebuilds the page');
  } finally {
    input.emit('data', Buffer.from('q'));
    await running;
    cleanup();
  }
});

// cf review faydpi (pre-existing): paintIfChanged called frameSignature()
// with no guard, so a signature that throws (here JSON.stringify of a BigInt
// in a pool's subscription) escaped the refresh timer and the usage arrival.
test('a frame signature that throws never escapes the timer or the usage arrival; the dashboard keeps running', async () => {
  const { home, cleanup } = emptyHome();
  const poisonedUsage = async () => ({
    pools: [{ name: 'acme-pool', enabled: true, subscription: { price: 10n } }],
    assignments: [], rungs: [], capturedAt: null,
  });
  const input = new FakeInput();
  const output = new FakeOutput();
  const running = runDashboard(home, {
    input, output, refreshMs: 80, spinnerMs: 200,
    autoReprice: false, autoPrune: false, homeDir: home, loadUsage: poisonedUsage,
    now: () => FIXED_NOW,
  });
  try {
    await wait(700); // the usage arrival and several refresh ticks
  } finally {
    input.emit('data', Buffer.from('q'));
    await running;
    cleanup();
  }
});

// cf review faydpi (pre-existing): a good frame after an error frame kept
// the stale `display error:` line.
test('the first good frame after a display error does not show the stale error line', async () => {
  const { home, cleanup } = emptyHome();
  let failing = true;
  const flakyUsage = async () => ({
    get pools() {
      if (failing && new Error().stack.includes('paintUnsafe')) throw new Error('home build exploded');
      return [];
    },
    assignments: [], rungs: [], capturedAt: null,
  });
  const input = new FakeInput();
  const output = new FakeOutput();
  let written = '';
  output.write = (chunk) => { written += String(chunk); return true; };
  let lastGood = '';
  const running = runDashboard(home, {
    input, output, refreshMs: 80, spinnerMs: 200,
    autoReprice: false, autoPrune: false, homeDir: home, loadUsage: flakyUsage,
    now: () => FIXED_NOW,
    onFrame: (frame) => { lastGood = plain(frame.lines.join('\n')); },
  });
  try {
    await wait(300);
    output.columns = 110; // the timer path builds the page, which throws
    await wait(300);
    assert.match(plain(written), /display error: home build exploded/);
    failing = false;
    output.columns = 100; // a real change: the next build succeeds
    await wait(300);
    assert.ok(lastGood, 'a good frame was built');
    assert.doesNotMatch(lastGood, /display error:/);
  } finally {
    input.emit('data', Buffer.from('q'));
    await running;
    cleanup();
  }
});
