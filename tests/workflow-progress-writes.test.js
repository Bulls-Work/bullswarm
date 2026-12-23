// How often a running workflow writes state.json: a fact at once, progress of
// all its steps together at most once every five seconds. Made-up names only.

import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createV2GoalDocument } from '../src/workflow/v2-state.js';
import { runV2AutonomousWorkflow } from '../src/workflow/v2-runtime.js';
import { implicitV3Requirements } from '../src/workflow/program-v3.js';
import { removeSettled } from './fixtures/settled-cleanup.mjs';

const EVERY_MS = 5000;

// Runs three steps at once and calls `body` while all three are running, with
// `steps[id]` (that step's callbacks), `wait(ms)` (moves the steady clock),
// `writes(fn)` (how often `fn` wrote state.json) and `attempt(id)` (on disk).
async function threeBusySteps(t, body) {
  let steady = 1000;
  t.mock.method(performance, 'now', () => steady);
  const root = mkdtempSync(join(tmpdir(), 'bullswarm-progress-writes-'));
  t.after(() => removeSettled(root));
  const workspace = join(root, 'repo');
  const bullswarmDir = join(root, 'home');
  mkdirSync(workspace); mkdirSync(bullswarmDir);
  const ids = ['one', 'two', 'three'];
  const steps = {};
  let stateFile;
  let release;
  const checked = new Promise((resolve, reject) => { release = { resolve, reject }; });
  const readState = () => JSON.parse(readFileSync(stateFile, 'utf8'));
  const stamp = () => { const stat = statSync(stateFile, { bigint: true }); return `${stat.ino}:${stat.mtimeNs}`; };
  const tools = {
    ids, steps, readState,
    runDir: () => dirname(stateFile),
    wait: (ms) => { steady += ms; },
    // Each call is looked at by itself, so two writes never count as one.
    writes: (...calls) => calls.filter((call) => { const before = stamp(); call(); return stamp() !== before; }).length,
    attempt: (id) => readState().attempts.find((item) => item.actionId === id),
  };
  const dispatchV2Action = async (options) => {
    const id = options.action.id;
    const files = options.paths(1);
    stateFile = join(dirname(files.outFile), 'state.json');
    const record = { ordinal: 1, pool: 'fixture', model: 'fixture', status: 'running', startedAt: new Date().toISOString(), taskFile: files.taskFile, outFile: files.outFile };
    writeFileSync(files.taskFile, options.taskText);
    options.onAttempt('started', record);
    steps[id] = options;
    if (Object.keys(steps).length === ids.length) {
      try { release.resolve(body(tools)); } catch (error) { release.reject(error); }
    }
    await checked;
    writeFileSync(files.outFile, `Read the acme notes for ${id}.`);
    Object.assign(record, { status: 'succeeded', finishedAt: new Date().toISOString(), failureKind: null });
    options.onAttempt('finished', record);
    assert.equal(tools.attempt(id).status, 'succeeded', 'a finished step is on disk at once');
    return { ok: true, status: 'succeeded', verdict: { ok: true, outFile: files.outFile }, attempts: [record] };
  };
  const goal = 'Check the acme notes';
  const run = await runV2AutonomousWorkflow({
    bullswarmDir, pools: [], parentEnv: {},
    goalDocument: createV2GoalDocument({
      goal, cwd: workspace, requirements: implicitV3Requirements(goal),
      settings: { executionMode: 'program', workspaceMode: 'shared', scout: false, plannerMode: 'caller', concurrency: ids.length },
    }),
    initialPlannerResponse: {
      schemaVersion: 'bullswarm.workflow.planner-response.v2', kind: 'program', summary: 'Read the notes.',
      program: { schemaVersion: 'bullswarm.workflow.program.v3', steps: ids.map((id) => ({ id, lane: 'analyze', prompt: `Read the acme notes for ${id}.` })) },
    },
    // The ten-second heartbeat stays out of the count.
    dependencies: { dispatchV2Action, refreshPools: async () => null, setInterval: () => ({ unref() {} }), clearInterval: () => {} },
  });
  await checked;
  assert.equal(run.result.status, 'completed');
}

const said = (step, summary) => () => step.onAgentEvent({ at: new Date().toISOString(), kind: 'tool', status: 'running', summary });
const printed = (step) => () => step.onActivity({ at: new Date().toISOString(), bytes: 10 });

test('three busy steps share one clock: their progress writes state.json once per five seconds', async (t) => {
  await threeBusySteps(t, ({ ids, steps, wait, writes, attempt }) => {
    for (const id of ids) assert.equal(attempt(id).status, 'running', 'a started step is on disk at once');
    const busy = (text) => ids.flatMap((id) => [printed(steps[id]), said(steps[id], text)]);
    assert.equal(writes(...busy('first')), 0, 'the starts were just written');
    wait(EVERY_MS - 1);
    assert.equal(writes(...busy('second')), 0);
    wait(1);
    assert.equal(writes(...busy('third')), 1, 'one write for all three steps');
    assert.equal(attempt('two').lastAgentEvent.summary, 'second', 'the write carries what every step last said');
    let total = 0;
    for (let i = 0; i < 200; i += 1) { wait(100); total += writes(...busy(`more ${i}`)); }
    assert.equal(total, 4, '20 seconds of progress, ten times a second for each step');
  });
});

test('a fact is written at once and restarts the clock for progress', async (t) => {
  await threeBusySteps(t, ({ steps, wait, writes, attempt }) => {
    wait(EVERY_MS - 1);
    const check = { index: 1, of: 1, type: 'command', label: 'npm test' };
    assert.equal(writes(() => steps.one.onEvidence({ stage: 'started', ...check })), 1);
    assert.equal(attempt('one').notes.length, 1, 'the check that started is on disk');
    wait(EVERY_MS - 1);
    assert.equal(writes(printed(steps.two)), 0, 'the fact was just written');
    assert.equal(writes(() => steps.one.onEvidence({ stage: 'finished', ...check, status: 'passed' })), 1);
    wait(EVERY_MS);
    assert.equal(writes(printed(steps.two)), 1);
  });
});

test('a computer clock that jumps back an hour does not stop the progress writes', async (t) => {
  await threeBusySteps(t, ({ steps, wait, writes }) => {
    wait(EVERY_MS);
    assert.equal(writes(printed(steps.one)), 1);
    const real = Date.now;
    const mocked = t.mock.method(Date, 'now', () => real() - 3_600_000);
    wait(EVERY_MS);
    assert.equal(writes(printed(steps.one)), 1);
    mocked.mock.restore();
  });
});

test('a progress write that fails is tried again after five seconds, not at every event', { skip: process.getuid?.() === 0 && 'root ignores file modes' }, async (t) => {
  await threeBusySteps(t, ({ steps, wait, writes, attempt, runDir }) => {
    const fails = (call) => { try { call(); return 0; } catch (error) { assert.equal(error.code, 'EACCES'); return 1; } };
    let tries = 0;
    wait(EVERY_MS);
    chmodSync(runDir(), 0o500);
    try {
      for (let i = 0; i < 49; i += 1) { tries += fails(printed(steps.one)); wait(100); }
    } finally { chmodSync(runDir(), 0o700); }
    assert.equal(tries, 1, 'one try in five seconds');
    wait(100);
    assert.equal(writes(said(steps.one, 'the disk has room again')), 1);
    assert.equal(attempt('one').lastAgentEvent.summary, 'the disk has room again');
  });
});
