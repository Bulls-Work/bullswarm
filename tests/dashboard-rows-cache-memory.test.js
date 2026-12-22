// G1: the catalogue's cached row stopped retaining each run's parsed
// events.jsonl (and the kernel stderr tail it kept was unbounded). The Runs
// table, filters, search, Home, waiting lines and the detail pages must render
// exactly as before: the list reads no event, and a page that needs events
// reads a fresh detail row.
import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { catalogRows, dashboardRows, detailRow } from '../src/workflow/dashboard-rows.js';
import { dashboardModel, renderDashboardPage, runDashboard } from '../src/workflow/dashboard.js';
import { filterDashboardRows } from '../src/workflow/runs-view.js';
import { runTableLines } from '../src/workflow/history-view.js';
import { createV2GoalDocument, createV2State } from '../src/workflow/v2-state.js';
import { applyV2PlannerResponse } from '../src/workflow/v2-planner.js';

process.env.TZ = 'Asia/Hong_Kong';
process.env.BULLSWARM_UNICODE = '1';
delete process.env.BULLSWARM_ASCII;

const STARTED = '2026-11-20T10:00:00.000Z';
const FINISHED = '2026-11-20T10:01:00.000Z';
const NOW = Date.parse('2026-11-20T12:00:00.000Z');
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
const plain = (value) => String(value ?? '').replace(ANSI, '');

// The Runs table text for the fixture below, captured from the code before
// this cut (catalogRows kept the run's full events array then). It must stay
// byte-for-byte identical: no list column reads an event.
const RUNS_TABLE_FIXTURE = [
  ' ✓ g10000    g1-project  Cut G1 keeps the Runs table unchanged                          1/1 steps    1m  unpriced  18:00',
];

function tempHome() {
  const home = mkdtempSync(join(tmpdir(), 'bs-g1-cache-'));
  const priorHome = process.env.BULLSWARM_HOME;
  process.env.BULLSWARM_HOME = home;
  mkdirSync(join(home, 'workflows'), { recursive: true });
  writeFileSync(join(home, 'config.json'), JSON.stringify({ setupComplete: true }));
  return {
    home,
    cleanup: () => {
      if (priorHome === undefined) delete process.env.BULLSWARM_HOME;
      else process.env.BULLSWARM_HOME = priorHome;
      rmSync(home, { recursive: true, force: true });
    },
  };
}

// One finished v2 run a real home could hold, with a 40-event history. A
// planner stop event is added when asked, because the Run page draws it from
// the events array and from nothing else.
function writeRun(home, index = 0, {
  status = 'completed',
  goal = `Cut G1 run ${index}`,
  plannerStop = false,
} = {}) {
  const runId = `wf-g1-${String(index).padStart(4, '0')}`;
  const shortId = `g1${String(index).padStart(4, '0')}`;
  const dir = join(home, 'workflows', runId);
  mkdirSync(dir, { recursive: true });
  const document = createV2GoalDocument({
    goal,
    cwd: '/tmp/g1-project',
    requirements: [{ id: 'report', text: 'A report exists.', mandatory: true }],
    settings: { scout: false, executionMode: 'program' },
  });
  let state = createV2State(document, { runId, shortId });
  state = applyV2PlannerResponse(state, {
    schemaVersion: 'bullswarm.workflow.planner-response.v2', kind: 'program', summary: 'Audit.',
    program: { schemaVersion: 'bullswarm.workflow.program.v2', actions: [
      { id: 'audit', purpose: 'Audit files', dependsOn: [], affects: [], ownedFiles: [], prompt: 'Audit files.', lane: 'analyze', effort: 'low', evidenceFor: ['report'], inputs: [], produces: [] },
    ] },
  });
  state.actions[0].status = status === 'completed' ? 'succeeded' : 'pending';
  state.attempts.push({ id: 'audit-1', actionId: 'audit', ordinal: 1, status: 'succeeded', pool: 'codex', model: 'gpt-test', startedAt: STARTED, finishedAt: FINISHED });
  state.lifecycle = { status, startedAt: STARTED, finishedAt: status === 'completed' ? FINISHED : null, resultFile: null };
  if (plannerStop) {
    state.planner.attempts.push({ turn: 1, ordinal: 1, status: 'failed', pool: 'codex', model: 'gpt-test', startedAt: STARTED, finishedAt: FINISHED, failureKind: 'quota' });
  }
  writeFileSync(join(dir, 'state.json'), JSON.stringify(state));
  const events = [];
  for (let sequence = 1; sequence <= 40; sequence += 1) {
    events.push({ sequence, type: 'step.progress', schemaVersion: 1, payload: { index: sequence }, committedAt: STARTED });
  }
  if (plannerStop) {
    events.push({
      sequence: 41, type: 'planner.finished', schemaVersion: 1, committedAt: FINISHED,
      payload: { turn: 1, ok: false, failureKind: 'quota', why: 'usage limit reached', retryAfter: '2026-11-20T15:00:00.000Z' },
    });
  }
  writeFileSync(join(dir, 'events.jsonl'), `${events.map((event) => JSON.stringify(event)).join('\n')}\n`);
  if (status === 'completed') writeFileSync(join(dir, 'rollup.json'), JSON.stringify({ runId }));
  return { runId, dir, events };
}

test('a catalogue row keeps no parsed events, however many events.jsonl holds', () => {
  const { home, cleanup } = tempHome();
  try {
    const { runId } = writeRun(home, 0);
    const cache = new Map();
    const rows = catalogRows(home, cache);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].runId, runId);
    assert.deepEqual(rows[0].events, [], 'the returned catalogue row carries no events');
    assert.deepEqual(cache.get(runId).row.events, [], 'the retained cached row carries no events');
    // The page that needs them still reads them fresh.
    assert.equal(detailRow(home, runId).events.length, 40);
  } finally { cleanup(); }
});

test('the Runs table is identical to the text captured before the cut, and to a fresh row', () => {
  const { home, cleanup } = tempHome();
  try {
    writeRun(home, 0, { goal: 'Cut G1 keeps the Runs table unchanged' });
    const options = { width: 120, ansi: false, nowMs: NOW };
    const cached = catalogRows(home, new Map());
    const fresh = dashboardRows(home, { all: true });
    assert.deepEqual(runTableLines(cached, options).lines, RUNS_TABLE_FIXTURE);
    assert.deepEqual(runTableLines(fresh, options).lines, runTableLines(cached, options).lines);
  } finally { cleanup(); }
});

test('the Run page still renders the content it derives from a fresh events array', () => {
  const { home, cleanup } = tempHome();
  try {
    const { runId } = writeRun(home, 0, { plannerStop: true });
    const row = detailRow(home, runId);
    assert.equal(row.events.length, 41, 'the detail row reads events fresh');
    const frame = renderDashboardPage(
      dashboardModel(row, { page: 'run', nowMs: NOW }),
      { page: 'run', width: 200, height: 120, nowMs: NOW },
    );
    const text = frame.lines.map(plain).join('\n');
    assert.match(text, /planner stopped · out of quota on codex · back at 2026-11-20T15:00:00\.000Z/);
  } finally { cleanup(); }
});

test('filterDashboardRows search matches the same rows with and without cached events', () => {
  const { home, cleanup } = tempHome();
  try {
    writeRun(home, 0, { goal: 'Alpha audit' });
    writeRun(home, 1, { goal: 'Beta report', status: 'interrupted' });
    writeRun(home, 2, { goal: 'Gamma review' });
    const cached = catalogRows(home, new Map());
    const fresh = dashboardRows(home, { all: true });
    const ids = (rows, filter, query) => filterDashboardRows(rows, filter, query).map((row) => row.runId).sort();
    for (const query of ['', 'alpha', 'report', 'g1000', 'completed', 'step.progress', 'no such run']) {
      for (const filter of ['all', 'active']) {
        assert.deepEqual(ids(cached, filter, query), ids(fresh, filter, query), `filter=${filter} query=${query}`);
      }
    }
  } finally { cleanup(); }
});

class FakeInput extends EventEmitter {
  isTTY = true;
  setRawMode() {}
  resume() {}
  pause() {}
}
class FakeOutput extends EventEmitter {
  isTTY = true;
  columns = 200;
  rows = 60;
  write() {}
}

test('the live Run page shows events-derived content after the catalogue was built without them', async () => {
  const { home, cleanup } = tempHome();
  try {
    const { runId } = writeRun(home, 0, { plannerStop: true });
    const input = new FakeInput();
    const output = new FakeOutput();
    let lastLines = [];
    const running = runDashboard(home, {
      input, output, token: runId, refreshMs: 1000, spinnerMs: 1000,
      autoReprice: false, autoPrune: false, homeDir: home,
      loadUsage: async () => ({ pools: [], assignments: [], rungs: [], capturedAt: null }),
      now: () => NOW,
      onFrame: (frame) => { lastLines = frame.lines; },
    });
    const text = plain(lastLines.join('\n'));
    assert.match(text, /planner stopped · out of quota on codex · back at 2026-11-20T15:00:00\.000Z/);
    input.emit('data', Buffer.from('q'));
    assert.equal(await running, 0);
  } finally { cleanup(); }
});

test('a catalogue row keeps at most 2 KB of the kernel stderr tail', () => {
  const { home, cleanup } = tempHome();
  try {
    const { runId } = writeRun(home, 0, { status: 'interrupted' });
    const goalDir = join(home, 'goals', runId);
    mkdirSync(goalDir, { recursive: true });
    writeFileSync(join(goalDir, 'stderr.log'), `${'x'.repeat(5000)}\nthe last line survives\n`);
    const row = catalogRows(home).find((entry) => entry.runId === runId);
    assert.ok(row.kernelStderrTail.length > 0, 'the tail is still read');
    assert.ok(Buffer.byteLength(row.kernelStderrTail.join('\n'), 'utf8') <= 2048);
    assert.equal(row.kernelStderrTail.at(-1), 'the last line survives');
  } finally { cleanup(); }
});

test('a stopped-before-start run keeps its whole kernel log on the Run page; only the catalogue caps it', () => {
  const { home, cleanup } = tempHome();
  try {
    const runId = 'wf-g1-stopped-0001';
    const dir = join(home, 'workflows', runId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'features.json'), JSON.stringify({ programFormat: 3 }));
    const goalDir = join(home, 'goals', runId);
    mkdirSync(goalDir, { recursive: true });
    writeFileSync(join(goalDir, 'stderr.log'), `${'y'.repeat(5000)}\nthe last line survives\n`);
    const detail = detailRow(home, runId);
    assert.equal(detail.starting?.alive, false, 'the run stopped before it wrote state.json');
    assert.deepEqual(detail.kernelStderrTail, ['y'.repeat(5000), 'the last line survives'], 'the Run page shows the long line whole');
    const listed = catalogRows(home, new Map()).find((entry) => entry.runId === runId);
    assert.ok(Buffer.byteLength(listed.kernelStderrTail.join('\n'), 'utf8') <= 2048, 'the catalogue row is capped');
    assert.equal(listed.kernelStderrTail.at(-1), 'the last line survives');
  } finally { cleanup(); }
});

test('a single oversize kernel log line is cut on a character boundary and stays within 2 KB', () => {
  const { home, cleanup } = tempHome();
  try {
    const { runId } = writeRun(home, 0, { status: 'interrupted' });
    const goalDir = join(home, 'goals', runId);
    mkdirSync(goalDir, { recursive: true });
    // 3-byte characters, offset by one ASCII byte so a cut at the last 2048
    // bytes lands inside a character.
    writeFileSync(join(goalDir, 'stderr.log'), `a${'€'.repeat(2000)}\n`);
    const row = catalogRows(home).find((entry) => entry.runId === runId);
    const kept = row.kernelStderrTail.join('\n');
    assert.ok(kept.length > 0, 'the tail is still read');
    assert.ok(Buffer.byteLength(kept, 'utf8') <= 2048, `${Buffer.byteLength(kept, 'utf8')} bytes`);
    assert.ok(!kept.includes('�'), 'no character is cut in half');
  } finally { cleanup(); }
});

test('fresh list rows (dashboardRows) keep every event and the whole kernel log', () => {
  const { home, cleanup } = tempHome();
  try {
    const { runId } = writeRun(home, 0, { status: 'interrupted' });
    const goalDir = join(home, 'goals', runId);
    mkdirSync(goalDir, { recursive: true });
    writeFileSync(join(goalDir, 'stderr.log'), `${'z'.repeat(5000)}\nthe last line survives\n`);
    const row = dashboardRows(home, { all: true }).find((entry) => entry.runId === runId);
    assert.equal(row.events.length, 40, 'dashboardRows reads events');
    assert.deepEqual(row.kernelStderrTail, ['z'.repeat(5000), 'the last line survives']);
  } finally { cleanup(); }
});
