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

// F1 (out/refresh-design3/plan.md C3): activeDashboardRows gates its idle
// directory scan on the workflows/ parent mtime and the .reopen-seq marker,
// with a 60 s backstop. All cases run on temp homes (nothing from the real
// ~/.bullswarm, no worker CLI); the backstop uses an injected clock, never a
// wall-clock wait.
//
// The fs spy replaces the sync functions on the node:fs object and calls
// module.syncBuiltinESMExports(), which updates the named ESM imports
// src/workflow/dashboard-rows.js and short-id.js already hold, exactly as
// tests/rv041-fixes.test.js and tests/dashboard-active-rows-cache.test.js do.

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

/** Moves the workflows/ parent mtime deterministically (coarse-fs safe). */
let stamp = Date.now();
function touchParent(home) {
  stamp += 1_000;
  const at = new Date(stamp);
  utimesSync(join(home, 'workflows'), at, at);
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

const home = () => realpathSync(mkdtempSync(join(tmpdir(), 'bs-dsg-')));
const ids = (rows) => rows.map((row) => row.runId);

test('nothing changed: the second call does no readdirSync and returns equal rows', () => {
  const dir = home();
  try {
    const finished = seedRun(dir, 'wf-gate10-000001');
    const live = seedRun(dir, 'wf-gate10-000002', { status: 'running', markers: [] });
    const cache = new Map();
    const first = activeDashboardRows(dir, cache);
    assert.deepEqual(ids(first), [live.name], 'only the running run is active');

    const spy = spyFs();
    let second;
    try { second = activeDashboardRows(dir, cache); } finally { spy.restore(); }
    assert.deepEqual(second, first, 'the gated call returns the last pass\'s rows');
    const readdirs = spy.calls.filter((call) => call.name === 'readdirSync' && call.path === join(dir, 'workflows'));
    assert.equal(readdirs.length, 0, `the workflows directory must not be read, saw ${readdirs.length}`);
    assert.equal(spy.on(finished.dir).length, 0, 'the finished run is not statted either');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a new run directory appears on the next call (parent mtime moved)', () => {
  const dir = home();
  try {
    seedRun(dir, 'wf-gate20-000001');
    const cache = new Map();
    assert.deepEqual(activeDashboardRows(dir, cache), [], 'only a finished run so far');

    const added = seedRun(dir, 'wf-gate20-000002', { status: 'running', markers: [] });
    touchParent(dir);
    assert.deepEqual(ids(activeDashboardRows(dir, cache)), [added.name], 'the new run is listed');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a deleted run directory disappears on the next call (parent mtime moved)', () => {
  const dir = home();
  try {
    const live = seedRun(dir, 'wf-gate30-000001', { status: 'running', markers: [] });
    const cache = new Map();
    assert.deepEqual(ids(activeDashboardRows(dir, cache)), [live.name]);

    rmSync(live.dir, { recursive: true, force: true });
    touchParent(dir);
    assert.deepEqual(activeDashboardRows(dir, cache), [], 'the deleted run has no row, and no throw');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a finished run reopened by the real reopenV2RunForRetry reappears on the next call', async () => {
  const { runV2AutonomousWorkflow } = await import('../src/workflow/v2-runtime.js');
  const { reopenV2RunForRetry } = await import('../src/workflow/run-control.js');
  const { createV2GoalDocument } = await import('../src/workflow/v2-state.js');
  const { readFileSync } = await import('node:fs');
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bs-dsg-reopen-')));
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
    const runId = 'wf-dsgro1-abcdef';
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
    assert.ok(fs.existsSync(join(bullswarmDir, 'workflows', '.reopen-seq')), 'reopenRollup wrote the scan marker');
    // The marker moved, so the next call is a full pass: the memo is dropped
    // and the run is probed in full again.
    assert.deepEqual(activeDashboardRows(bullswarmDir, cache).map((row) => row.runId), [runId], 'the reopened run is in flight again');
    assert.equal(cache.has(runId), false, 'the finished memo is gone');

    // The relaunched kernel's first persist: this process stands in as the
    // live kernel, writing state.json through a temp file renamed in place.
    const runDir = join(bullswarmDir, 'workflows', runId);
    const state = JSON.parse(readFileSync(join(runDir, 'state.json'), 'utf8'));
    state.runner = { ...(state.runner ?? {}), pid: process.pid, lastHeartbeatAt: new Date().toISOString() };
    writeFileSync(join(runDir, '.state.tmp'), JSON.stringify(state));
    renameSync(join(runDir, '.state.tmp'), join(runDir, 'state.json'));
    assert.deepEqual(activeDashboardRows(bullswarmDir, cache).map((row) => row.runId), [runId], 'still in flight on a gated call');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a reopen that writes no marker is seen once the 60 s backstop elapses', () => {
  const dir = home();
  try {
    const run = seedRun(dir, 'wf-gate50-000001');
    const cache = new Map();
    let clock = Date.parse('2026-11-30T00:00:00.000Z');
    const now = () => clock;
    assert.deepEqual(activeDashboardRows(dir, cache, { now }), [], 'a finished run is not in flight');

    // The reopen by hand: markers renamed aside, state written back to
    // running. reopenRollup (and so the marker) is deliberately bypassed.
    renameSync(join(run.dir, 'result.json'), join(run.dir, 'result-before-resume-1.json'));
    renameSync(join(run.dir, 'rollup.json'), join(run.dir, 'rollup-before-resume-1.json'));
    const state = JSON.parse(fs.readFileSync(join(run.dir, 'state.json'), 'utf8'));
    Object.assign(state.lifecycle, { status: 'running', finishedAt: null, resultFile: null });
    state.runner = { pid: process.pid, lastHeartbeatAt: new Date().toISOString() };
    writeFileSync(join(run.dir, 'state.json'), JSON.stringify(state));

    clock += 59_999;
    assert.deepEqual(ids(activeDashboardRows(dir, cache, { now })), [], 'the marker-less reopen is not seen before the backstop');
    clock += 1;
    assert.deepEqual(ids(activeDashboardRows(dir, cache, { now })), [run.name], 'the backstop full pass re-admits it');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an active run\'s state change is seen on every call, gated or not', () => {
  const dir = home();
  try {
    const live = seedRun(dir, 'wf-gate60-000001', { status: 'running', markers: [] });
    const cache = new Map();
    let clock = Date.parse('2026-11-30T00:00:00.000Z');
    const now = () => clock;
    const first = activeDashboardRows(dir, cache, { now });
    assert.equal(first[0]?.status, 'running');

    const state = JSON.parse(fs.readFileSync(join(live.dir, 'state.json'), 'utf8'));
    state.lifecycle.status = 'paused';
    state.runner.lastHeartbeatAt = new Date().toISOString();
    writeFileSync(join(live.dir, 'state.json'), JSON.stringify(state));
    clock += 1;

    const second = activeDashboardRows(dir, cache, { now });
    assert.equal(second[0]?.status, 'paused', 'the per-call re-read sees the new state');
    assert.deepEqual(ids(second), [live.name]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
