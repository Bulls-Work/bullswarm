import './home-guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs, {
  mkdtempSync, mkdirSync, writeFileSync, renameSync, rmSync, utimesSync, realpathSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';

import { activeDashboardRows } from '../src/workflow/dashboard-rows.js';

// C2 (out/refresh-design2/plan.md): activeDashboardRows keeps a per-run-
// directory memo of finished runs. The five mandated cases, all on temp
// homes (nothing from the real ~/.bullswarm, no worker CLI):
//  1. a finished run costs exactly one statSync per later call while its
//     directory mtime is unchanged — no marker probe, no state.json parse;
//  2. a finished run reopened the way run-control.js does it (result.json
//     and rollup.json renamed aside, state.json written back to running
//     through a temp file renamed inside the run dir) reappears on the next
//     call;
//  3. the same reopen when the run has NO result.json or rollup.json — the
//     state.json temp+rename is the only thing that moves the directory
//     mtime — also reappears on the next call;
//  4. a removed run directory drops out;
//  5. without a cache the result and the per-call probes are exactly
//     today's.
//
// The fs spy replaces the sync functions on the node:fs object and calls
// module.syncBuiltinESMExports(), which updates the named ESM imports
// src/workflow/dashboard-rows.js and short-id.js already hold, exactly as
// tests/rv041-fixes.test.js does for R3.

const V2 = 'bullswarm.workflow.state.v2';
const TERMINAL = ['completed', 'partial', 'cancelled', 'failed', 'interrupted'];

function v2State(runId, status) {
  const at = new Date().toISOString();
  return {
    schemaVersion: V2,
    runId,
    shortId: runId.slice(-6),
    lifecycle: { status, startedAt: at, finishedAt: TERMINAL.includes(status) ? at : null },
    intent: { goal: `goal ${runId}`, cwd: '/tmp' },
    actions: [],
    attempts: [],
    planner: { status: 'waiting', turns: 0, attempts: [] },
    presentation: { stages: [] },
    ledger: { requirements: {} },
    // A live kernel's facts: this process is the fake runner, its heartbeat
    // is fresh, so v2RunnerLiveness says alive without anything injected.
    runner: { pid: process.pid, lastHeartbeatAt: at },
  };
}

/** Seeds `<home>/workflows/<name>` with a state.json and optional markers. */
function seedRun(home, name, { status = 'completed', markers = ['rollup.json', 'result.json'] } = {}) {
  const dir = join(home, 'workflows', name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'state.json'), JSON.stringify(v2State(name, status)));
  writeFileSync(join(dir, 'events.jsonl'), '');
  for (const marker of markers) writeFileSync(join(dir, marker), '{}');
  return { name, dir };
}

/**
 * The reopen as run-control.js performs it (commitRevisionUnderLease and
 * reopenV2RunForRetry): result.json and rollup.json are archived beside the
 * run when they exist, the lifecycle goes back to running, and state.json is
 * written through a temp file renamed inside the run directory —
 * writeRunState's writeJsonAtomic, the write that has to move the directory
 * mtime even when no marker is there to rename.
 */
function reopenRun(run) {
  const before = fs.statSync(run.dir).mtimeMs;
  if (fs.existsSync(join(run.dir, 'result.json'))) {
    renameSync(join(run.dir, 'result.json'), join(run.dir, 'result-before-revision-1.json'));
  }
  if (fs.existsSync(join(run.dir, 'rollup.json'))) {
    renameSync(join(run.dir, 'rollup.json'), join(run.dir, 'rollup-before-revision-1.json'));
  }
  const state = JSON.parse(fs.readFileSync(join(run.dir, 'state.json'), 'utf8'));
  Object.assign(state.lifecycle, { status: 'running', finishedAt: null, resultFile: null });
  state.runner = { pid: process.pid, lastHeartbeatAt: new Date().toISOString() };
  const tmp = join(run.dir, 'state.json.tmp-reopen');
  writeFileSync(tmp, JSON.stringify(state));
  renameSync(tmp, join(run.dir, 'state.json'));
  // The directory mtime is the memo's only input, so it must really move:
  // the temp+rename above does it, and a filesystem whose resolution would
  // hide that gets an explicit utimesSync.
  if (fs.statSync(run.dir).mtimeMs === before) {
    const later = new Date(Date.now() + 60_000);
    utimesSync(run.dir, later, later);
  }
  return state;
}

const SPIED = ['statSync', 'lstatSync', 'existsSync', 'readFileSync', 'readdirSync', 'openSync'];

function spyFs() {
  const originals = Object.fromEntries(SPIED.map((name) => [name, fs[name]]));
  const calls = [];
  for (const name of SPIED) {
    fs[name] = function spied(path, ...rest) {
      calls.push({ name, path: String(path) });
      return originals[name].call(this, path, ...rest);
    };
  }
  syncBuiltinESMExports();
  return {
    calls,
    on: (dir) => calls.filter((call) => call.path === dir || call.path.startsWith(`${dir}${sep}`)),
    restore() {
      for (const name of SPIED) fs[name] = originals[name];
      syncBuiltinESMExports();
    },
  };
}

const home = () => realpathSync(mkdtempSync(join(tmpdir(), 'bs-dact-')));
const ids = (rows) => rows.map((row) => row.runId);

test('an unchanged finished run costs no fs call per later call under the scan gate', () => {
  const dir = home();
  try {
    const finished = seedRun(dir, 'wf-cach10-000001');
    const live = seedRun(dir, 'wf-cach10-000002', { status: 'running', markers: [] });
    const cache = new Map();
    const first = activeDashboardRows(dir, cache);
    assert.deepEqual(ids(first), [live.name], 'only the running run is active');

    // F1 (design C3): while the workflows/ mtime and the reopen marker are
    // unchanged, the idle call does not even readdir the workflows directory,
    // so the finished run's directory is not statted at all — not one stat as
    // under C2. A reopen the marker misses, and any change that moves no
    // parent mtime, is bounded by the 60 s backstop.
    const spy = spyFs();
    let second;
    try { second = activeDashboardRows(dir, cache); } finally { spy.restore(); }
    assert.deepEqual(ids(second), [live.name], 'the finished run stays out and the live one stays in');
    const calls = spy.on(finished.dir);
    assert.equal(calls.length, 0, `the finished run's directory must cost no fs call, saw ${calls.length}: ${calls.map((call) => `${call.name} ${call.path.slice(finished.dir.length) || '.'}`).join(', ')}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a finished run reopened by the run-control renames reappears once the 60 s backstop elapses', () => {
  const dir = home();
  try {
    const run = seedRun(dir, 'wf-cach20-000001');
    const cache = new Map();
    let clock = Date.parse('2026-11-30T00:00:00.000Z');
    const now = () => clock;
    assert.deepEqual(activeDashboardRows(dir, cache, { now }), [], 'a finished run is not in the running block');
    assert.ok(cache.get(run.name)?.finished, 'its directory is memoised as finished');

    // The reopen below moves only the run directory (the marker is not
    // written because reopenRollup is bypassed): the workflows/ parent mtime
    // and the marker are unchanged, so the gate serves the last pass until
    // the backstop. That is the documented bound for a missed marker.
    reopenRun(run);

    clock += 59_999;
    assert.deepEqual(ids(activeDashboardRows(dir, cache, { now })), [], 'still gated one millisecond before the backstop');
    clock += 1;
    const rows = activeDashboardRows(dir, cache, { now });
    assert.deepEqual(ids(rows), [run.name], 'the backstop full pass re-admits the reopened run');
    assert.equal(rows[0].status, 'running');
    assert.equal(cache.get(run.name), undefined, 'the finished memo is gone once the marker is');
    assert.deepEqual(ids(activeDashboardRows(dir, cache, { now })), [run.name], 'and it stays in on later calls');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the same reopen without result.json or rollup.json reappears on the next call', () => {
  const dir = home();
  try {
    // No markers at all: nothing is renamed aside, so the state.json
    // temp+rename inside the run directory is the only thing that moves its
    // mtime — the safety net a future in-place state writer would lose.
    // A directory without a finished marker is never memoised, so the scan
    // gate must keep probing it every call: that live probe is what sees the
    // reopen without waiting for the backstop.
    const run = seedRun(dir, 'wf-cach30-000001', { markers: [] });
    const cache = new Map();
    let clock = Date.parse('2026-11-30T00:00:00.000Z');
    const now = () => clock;
    const before = fs.statSync(run.dir).mtimeMs;
    assert.deepEqual(activeDashboardRows(dir, cache, { now }), [], 'a terminal run without markers is not ongoing');

    reopenRun(run);
    assert.notEqual(fs.statSync(run.dir).mtimeMs, before, 'the state write moved the directory mtime');

    clock += 1;
    const rows = activeDashboardRows(dir, cache, { now });
    assert.deepEqual(ids(rows), [run.name], 'the per-call live probe re-admits the reopened run');
    assert.equal(rows[0].status, 'running');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a removed run directory drops out of the rows and the memo', () => {
  const dir = home();
  try {
    const gone = seedRun(dir, 'wf-cach40-000001');
    const live = seedRun(dir, 'wf-cach40-000002', { status: 'running', markers: [] });
    const cache = new Map();
    assert.deepEqual(ids(activeDashboardRows(dir, cache)), [live.name]);
    assert.ok(cache.has(gone.name), 'the finished run is memoised before it vanishes');

    rmSync(gone.dir, { recursive: true, force: true });
    rmSync(live.dir, { recursive: true, force: true });

    assert.deepEqual(activeDashboardRows(dir, cache), [], 'no row for a removed directory, and no throw');
    assert.equal(cache.size, 0, 'entries for directories that no longer exist are dropped');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('without a cache the result and the probes are exactly today\'s', () => {
  const dir = home();
  try {
    const finished = seedRun(dir, 'wf-cach50-000001');
    const live = seedRun(dir, 'wf-cach50-000002', { status: 'running', markers: [] });
    // A torn state.json (a read mid-write) keeps today's skip.
    const torn = seedRun(dir, 'wf-cach50-000003', { status: 'running', markers: [] });
    writeFileSync(join(torn.dir, 'state.json'), '{"schemaVersion":"bullswarm.workflow.state.v2","lifecycle');

    const withoutCache = activeDashboardRows(dir);
    assert.deepEqual(ids(withoutCache), [live.name], 'finished and torn runs stay out, the live one is in');
    assert.deepEqual(activeDashboardRows(dir), withoutCache, 'every call re-reads, as today');

    // With a fresh cache the same home gives the same rows.
    const withCache = activeDashboardRows(dir, new Map());
    assert.deepEqual(withCache, withoutCache, 'a first cache call equals a no-cache call');

    // And the fs pattern keeps today's shape: without a cache every call
    // probes the finished run's markers; the memo never gates it.
    const spy = spyFs();
    try { activeDashboardRows(dir); } finally { spy.restore(); }
    const plainCalls = spy.on(finished.dir);
    assert.ok(plainCalls.length >= 1 && plainCalls.every((call) => call.name === 'existsSync'), 'no cache: the finished run is marker-probed, not stat-gated');
    assert.ok(plainCalls.some((call) => call.path === join(finished.dir, 'rollup.json')), 'the first marker is probed');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// cf review m3r3h2 (28 Nov): the tests above emulate the reopen by hand. This
// guard runs a real partial run through the kernel (dispatch stubbed, no
// worker CLI), memoizes it as finished, reopens it with the REAL
// reopenV2RunForRetry, and checks the memo is invalidated by the reopen alone
// (no utimesSync), then that the run reappears once its relaunched kernel has
// written its first state.
test('a finished run reopened by the real reopenV2RunForRetry leaves the memo and reappears', async () => {
  const { runV2AutonomousWorkflow } = await import('../src/workflow/v2-runtime.js');
  const { reopenV2RunForRetry } = await import('../src/workflow/run-control.js');
  const { createV2GoalDocument } = await import('../src/workflow/v2-state.js');
  const { readFileSync } = await import('node:fs');
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bs-dact-reopen-')));
  try {
    const bullswarmDir = join(root, 'home');
    const workspace = join(root, 'repo');
    mkdirSync(workspace); mkdirSync(bullswarmDir);
    const work = (id) => ({
      id, purpose: `Deliver ${id}`, dependsOn: [], affects: ['deliver'], ownedFiles: [`${id}.txt`],
      prompt: `Write ${id}.txt.`, lane: 'build', effort: 'low', evidenceFor: [], inputs: [], produces: [],
    });
    // Step `a` fails, so the run ends partial and can be reopened for retry.
    const dispatchV2Action = async (options) => {
      const files = options.paths(1);
      const record = { ordinal: 1, pool: 'fixture', model: 'fixture', status: 'running', startedAt: new Date().toISOString(), taskFile: files.taskFile, outFile: files.outFile };
      writeFileSync(files.taskFile, options.taskText);
      options.onAttempt?.('started', record);
      if (options.action.id === 'a') {
        const why = 'stalled: the worker wrote nothing for 60 min and was stopped';
        Object.assign(record, { status: 'failed', finishedAt: new Date().toISOString(), failureKind: 'stalled', why });
        options.onAttempt?.('finished', record);
        return { attempts: [record], ok: false, status: 'failed', failureKind: 'stalled', verdict: { ok: false, why, meta: { exitCode: null } } };
      }
      writeFileSync(join(options.targetDir, `${options.action.id}.txt`), 'done');
      writeFileSync(files.outFile, `delivered ${options.action.id}`);
      Object.assign(record, { status: 'succeeded', finishedAt: new Date().toISOString() });
      options.onAttempt?.('finished', record);
      return { ok: true, status: 'succeeded', attempts: [record], verdict: { ok: true, outFile: files.outFile } };
    };
    const runId = 'wf-dactro1-abcdef';
    const first = await runV2AutonomousWorkflow({
      bullswarmDir, pools: [], runId, dependencies: { savedRunTwin: true, dispatchV2Action },
      goalDocument: createV2GoalDocument({
        goal: 'Deliver the requested files', cwd: workspace,
        requirements: [{ id: 'deliver', text: 'Deliver the requested files and validate them.' }],
        settings: { executionMode: 'program', workspaceMode: 'shared', scout: false, plannerMode: 'caller', concurrency: 2 },
      }),
      initialPlannerResponse: {
        schemaVersion: 'bullswarm.workflow.planner-response.v2', kind: 'program', summary: 'Initial plan.',
        program: { schemaVersion: 'bullswarm.workflow.program.v2', actions: [work('a'), work('b')] },
      },
    });
    assert.equal(first.result.status, 'partial');

    const cache = new Map();
    assert.deepEqual(activeDashboardRows(bullswarmDir, cache).map((row) => row.runId), [], 'finished: not in flight');
    assert.equal(cache.get(runId)?.finished, true, 'remembered finished');

    const reopened = reopenV2RunForRetry({ bullswarmDir, runId });
    assert.equal(reopened.status, 'reopened');
    // The reopen alone must invalidate the memo: the run is probed in full
    // again (it stays out of the block until a live kernel owns it).
    activeDashboardRows(bullswarmDir, cache);
    assert.equal(cache.has(runId), false, 'the reopen moved the run directory, so the memo let it go');

    // The relaunched kernel's first persist: this process stands in as the
    // live kernel, writing state.json through a temp file renamed in place.
    const runDir = join(bullswarmDir, 'workflows', runId);
    const state = JSON.parse(readFileSync(join(runDir, 'state.json'), 'utf8'));
    state.runner = { ...(state.runner ?? {}), pid: process.pid, lastHeartbeatAt: new Date().toISOString() };
    writeFileSync(join(runDir, '.state.tmp'), JSON.stringify(state));
    renameSync(join(runDir, '.state.tmp'), join(runDir, 'state.json'));
    assert.deepEqual(activeDashboardRows(bullswarmDir, cache).map((row) => row.runId), [runId], 'the reopened run is in flight again');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
