// A workflow step that ends on a usage limit whose reset the provider named
// waits for that reset and runs again, within a horizon, instead of ending
// its run partial (weekly reviews 2026-11-28 rank 5 and 2026-12-05 rank 3:
// 41 and 16 such partial runs; of 70 named resets in two weeks, 37 were within
// 3 hours). `bullswarm run` keeps answering at once: its caller is waiting
// on it.

import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runStepRequest } from '../src/lib/run-step.js';
import { runOneStep } from '../src/workflow/run-one-step.js';
import { pauseV2Run } from '../src/workflow/run-control.js';

const T0 = Date.parse('2026-12-01T03:00:00Z');

/**
 * Runs one analyze step whose dispatches answer from `turns` in order:
 * 'quota:<minutes>' is a usage limit naming a reset that far ahead, 'ok' a
 * success. Returns what the dispatcher saw, the sleeps and the run's events.
 */
async function runWith(turns, { resetWaitMaxSec, onSleep = null, realSleepMs = 0, parentEnv = {} } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bs-reset-wait-')));
  try {
    const repo = join(root, 'repo');
    mkdirSync(repo, { recursive: true });
    const { request, error } = runStepRequest({ lane: 'analyze', prompt: 'look', 'add-dir': repo });
    assert.equal(error, undefined);
    let clock = T0;
    const sleeps = [];
    const calls = [];
    const verdict = await runOneStep({
      bullswarmDir: root, request, pools: [], parentEnv,
      dependencies: {
        ...(resetWaitMaxSec != null ? { resetWaitMaxSec } : {}),
        now: () => new Date(clock).toISOString(),
        sleep: async (ms) => {
          sleeps.push(ms); clock += ms; await onSleep?.(root);
          if (realSleepMs) await new Promise((resolve) => setTimeout(resolve, realSleepMs));
        },
        ...(realSleepMs ? { controlPollMs: 5 } : {}),
        dispatchV2Action: async (options) => {
          const turn = turns[calls.length];
          if (turn === undefined) throw new Error('unexpected extra dispatch');
          const files = options.paths(1);
          calls.push({ taskFile: files.taskFile });
          writeFileSync(files.taskFile, options.taskText);
          const startedAt = new Date(clock).toISOString();
          if (turn === 'ok') {
            writeFileSync(files.outFile, 'looked\n');
            const record = { ordinal: 1, pool: 'pool-a', model: 'm', status: 'succeeded', startedAt, finishedAt: startedAt, taskFile: files.taskFile, outFile: files.outFile, failureKind: null };
            options.onAttempt?.('started', record);
            options.onAttempt?.('finished', record);
            return { ok: true, status: 'succeeded', attempts: [record], verdict: { ok: true, outFile: files.outFile } };
          }
          const minutes = Number(turn.split(':')[1]);
          const retryAfter = new Date(clock + minutes * 60_000).toISOString();
          const why = `usage window spent: provider said "You've reached your 5-hour usage limit." · back at ${retryAfter} (the reset it named)`;
          writeFileSync(files.outFile, `${why}\n`);
          const record = { ordinal: 1, pool: 'pool-a', model: 'm', status: 'failed', startedAt, finishedAt: startedAt, taskFile: files.taskFile, outFile: files.outFile, failureKind: 'quota', why, retryAfter };
          options.onAttempt?.('started', record);
          options.onAttempt?.('finished', record);
          return { ok: false, status: 'failed', failureKind: 'quota', retryAfter, attempts: [record], verdict: { ok: false, failureKind: 'quota', why, outFile: files.outFile } };
        },
      },
    });
    const runs = readdirSync(join(root, 'workflows'));
    const events = readFileSync(join(root, 'workflows', runs[0], 'events.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const state = JSON.parse(readFileSync(join(root, 'workflows', runs[0], 'state.json'), 'utf8'));
    return { verdict, calls, sleeps, events, state };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test('reset wait: a usage limit with a reset 30 minutes ahead waits for it and the step runs again', async () => {
  const { verdict, calls, sleeps, events } = await runWith(['quota:30', 'ok'], { resetWaitMaxSec: 3 * 3600 });
  assert.equal(verdict.ok, true, JSON.stringify(verdict));
  assert.equal(calls.length, 2);
  // The second dispatch is a new attempt: its files never overwrite the first's.
  assert.match(calls[0].taskFile, /attempt-1\.md$/);
  assert.match(calls[1].taskFile, /attempt-2\.md$/);
  const waited = sleeps.reduce((sum, ms) => sum + ms, 0);
  assert.ok(waited >= 30 * 60_000 && waited <= 32 * 60_000, `waited ${waited} ms`);
  const wait = events.find((event) => event.type === 'action.reset_wait');
  assert.ok(wait, events.map((event) => event.type).join(' '));
  assert.equal(wait.payload.actionId, 'task');
  // It runs again a minute after the named reset: meters and providers lag it.
  assert.equal(wait.payload.until, new Date(T0 + 31 * 60_000).toISOString());
  assert.match(wait.payload.why, /usage window spent/);
});

test('reset wait: a reset beyond the horizon ends the step as before, with no wait', async () => {
  const { verdict, calls, sleeps, events } = await runWith(['quota:240'], { resetWaitMaxSec: 3 * 3600 });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.failureKind, 'quota');
  assert.equal(calls.length, 1);
  assert.equal(sleeps.length, 0);
  assert.ok(!events.some((event) => event.type === 'action.reset_wait'));
});

test('reset wait: the horizon counts every wait of the step, so it never waits past it in total', async () => {
  const { verdict, calls } = await runWith(['quota:120', 'quota:120', 'ok'], { resetWaitMaxSec: 3 * 3600 });
  assert.equal(verdict.ok, false);
  assert.equal(calls.length, 2);
});

test('reset wait: bullswarm run answers at once by default, as before, even with BULLSWARM_RESET_WAIT_MAX_SEC set', async () => {
  // The variable would turn the wait on for a workflow; bullswarm run passes 0.
  const { verdict, calls, sleeps } = await runWith(['quota:30'], { parentEnv: { BULLSWARM_RESET_WAIT_MAX_SEC: '10800' } });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.failureKind, 'quota');
  assert.equal(calls.length, 1);
  assert.equal(sleeps.length, 0);
});

test('reset wait: a cancellation while waiting ends the step at once, with no second dispatch', async () => {
  const cancel = (root) => {
    const [run] = readdirSync(join(root, 'workflows'));
    writeFileSync(join(root, 'workflows', run, 'cancellation.json'), JSON.stringify({ requested: true, requestedAt: new Date(T0).toISOString(), reason: 'operator requested stop', source: 'test', requesterPid: process.pid }));
  };
  const { verdict, calls, sleeps } = await runWith(['quota:30', 'ok'], { resetWaitMaxSec: 3 * 3600, onSleep: cancel });
  assert.equal(verdict.ok, false);
  assert.equal(calls.length, 1);
  assert.equal(sleeps.length, 1, 'stops at the first poll after the cancellation');
});

test('reset wait: watch prints the wait with the time the step runs again', async () => {
  const { renderWatchEvent } = await import('../src/workflow/watch-cli.js');
  // Built from local Date parts so the same-day check holds in every time zone.
  const until = new Date(2026, 11, 1, 3, 31);
  const event = { type: 'action.reset_wait', actionId: 'task', until: until.toISOString() };
  const sameDay = renderWatchEvent(event, { now: new Date(2026, 11, 1, 3, 0) });
  assert.ok(sameDay.endsWith("task waiting for its pool's usage reset · runs again at 03:31"), sameDay);
  const otherDay = renderWatchEvent(event, { now: new Date(2026, 11, 2, 3, 0) });
  assert.ok(otherDay.endsWith(`task waiting for its pool's usage reset · runs again at ${until.toISOString()}`), otherDay);
});

test('reset wait: the horizon is 3 hours by default, off under node --test unless named, and set by BULLSWARM_RESET_WAIT_MAX_SEC', async () => {
  const { resetWaitLimitMs } = await import('../src/workflow/v2-runtime.js');
  assert.equal(resetWaitLimitMs(undefined, undefined), 3 * 3600 * 1000);
  assert.equal(resetWaitLimitMs(undefined, undefined, { underTest: true }), 0);
  assert.equal(resetWaitLimitMs(undefined, '600', { underTest: true }), 600_000);
  assert.equal(resetWaitLimitMs(0, '600'), 0);
  assert.equal(resetWaitLimitMs(undefined, 'soon'), 3 * 3600 * 1000);
});

test('reset wait: pause --now while waiting stops the step as paused, so resume runs it again (not a quota failure)', async () => {
  let paused = false;
  const pause = async (root) => {
    if (paused) return;
    paused = true;
    const [run] = readdirSync(join(root, 'workflows'));
    await pauseV2Run({ bullswarmDir: root, runId: run, mode: 'now' });
  };
  const { calls, state } = await runWith(['quota:30', 'ok'], { resetWaitMaxSec: 3 * 3600, onSleep: pause, realSleepMs: 40 });
  assert.equal(calls.length, 1);
  const step = state.actions.find((action) => action.id === 'task');
  assert.notEqual(step.lastFailure?.kind, 'quota', JSON.stringify(step));
  assert.ok(step.status === 'pending' || (step.status === 'cancelled' && step.lastFailure?.kind === 'paused'), JSON.stringify(step));
});

test('reset wait: an act step whose worker started never waits; one whose worker never started may', async () => {
  const { resetWaitAllowed } = await import('../src/workflow/v2-runtime.js');
  const quota = { ok: false, status: 'failed', failureKind: 'quota', verdict: { meta: {} } };
  assert.equal(resetWaitAllowed({ action: { role: 'act' }, result: quota }), false);
  assert.equal(resetWaitAllowed({ action: { role: 'act' }, result: { ...quota, verdict: { meta: { workerNotStarted: true } } } }), true);
  assert.equal(resetWaitAllowed({ action: { role: 'analyze' }, result: quota }), true);
  assert.equal(resetWaitAllowed({ action: {}, result: quota, interrupted: true }), false);
  assert.equal(resetWaitAllowed({ action: {}, result: quota, stop: { kind: 'paused' } }), false);
  assert.equal(resetWaitAllowed({ action: {}, result: { ...quota, status: 'cancelled' } }), false);
  assert.equal(resetWaitAllowed({ action: {}, result: { ...quota, failureKind: 'rate-limit' } }), false);
});

test('reset wait: a reset already past still waits at least a minute, and a step waits at most 3 times', async () => {
  const { resetWaitTarget } = await import('../src/workflow/v2-runtime.js');
  const nowMs = T0;
  const past = new Date(T0 - 10 * 60_000).toISOString();
  assert.equal(resetWaitTarget(past, { nowMs, maxMs: 3 * 3600_000 }), T0 + 60_000);
  assert.equal(resetWaitTarget(past, { nowMs, maxMs: 3 * 3600_000, waits: 3 }), null);
  const { calls } = await runWith(['quota:-10', 'quota:-10', 'quota:-10', 'quota:-10', 'ok'], { resetWaitMaxSec: 3 * 3600 });
  assert.equal(calls.length, 4, 'one first try and three waits, then back to the caller');
});

test('reset wait: watch does not say "back to you" on the usage limit a wait follows', async () => {
  const { notableWatchEvents, renderWatchEvent } = await import('../src/workflow/watch-cli.js');
  const { events, state } = await runWith(['quota:30', 'ok'], { resetWaitMaxSec: 3 * 3600 });
  const out = notableWatchEvents({ events, state, nowMs: T0 });
  const lines = (out.notable ?? out).map((event) => renderWatchEvent(event, T0)).filter(Boolean);
  const quota = lines.find((line) => /usage limit on/.test(line));
  assert.ok(quota, lines.join('\n'));
  assert.doesNotMatch(quota, /back to you/);
  assert.match(quota, /waiting for the reset/);
});

test('reset wait: the default sleep keeps the kernel process alive (its timer is not unref\'d)', async () => {
  const { defaultResetSleep } = await import('../src/workflow/v2-runtime.js');
  let unrefCalled = false;
  let fire = null;
  const done = defaultResetSleep(30_000, { setTimeoutFn: (fn, ms) => { assert.equal(ms, 30_000); fire = fn; return { unref: () => { unrefCalled = true; } }; } });
  assert.equal(unrefCalled, false, 'an unref\'d timer lets node exit mid-wait when nothing else holds the loop');
  fire();
  await done;
});

test('reset wait: watch does not show the attempt after a wait as a move to another pool', async () => {
  const { notableWatchEvents, renderWatchEvent } = await import('../src/workflow/watch-cli.js');
  const { events, state } = await runWith(['quota:30', 'ok'], { resetWaitMaxSec: 3 * 3600 });
  const out = notableWatchEvents({ events, state, nowMs: T0 });
  const lines = (out.notable ?? out).map((event) => renderWatchEvent(event, T0)).filter(Boolean);
  assert.ok(lines.some((line) => /waiting for its pool's usage reset/.test(line)), lines.join('\n'));
  assert.ok(!lines.some((line) => /now on/.test(line)), lines.join('\n'));
});

// --- reset slot: a waiting step gives its concurrency slot back and its wait
// survives a kernel restart (design reset-slot-build, sections 1-3, 6) -------

const V3 = 'bullswarm.workflow.program.v3';

/**
 * A v3 program run in a fresh home with concurrency 1 by default. `turns`
 * maps a step id to its dispatch answers in order ('quota:<min>' or 'ok').
 * `sleep` advances the clock; `onSleep(ctx)` may stop the kernel.
 */
async function kernelWith(program, turns, { concurrency = 1, onSleep = null, resetWaitMaxSec = 3 * 3600, home = null, resumeRunId = null, clockStart = T0 } = {}) {
  const { execFileSync } = await import('node:child_process');
  const { createV2GoalDocument } = await import('../src/workflow/v2-state.js');
  const { implicitV3Requirements } = await import('../src/workflow/program-v3.js');
  const { runV2AutonomousWorkflow } = await import('../src/workflow/v2-runtime.js');
  let root = home;
  if (!root) {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'bs-reset-slot-')));
    const workspace = join(root, 'repo');
    mkdirSync(workspace, { recursive: true });
    mkdirSync(join(root, 'home'));
    execFileSync('git', ['init', '-q', workspace]);
    writeFileSync(join(workspace, 'README.md'), 'acme\n');
    execFileSync('git', ['-C', workspace, 'add', '.']);
    execFileSync('git', ['-C', workspace, '-c', 'user.name=Acme Dev', '-c', 'user.email=dev@example.com', 'commit', '-qm', 'seed']);
  }
  const bullswarmDir = join(root, 'home');
  const ctx = { root, bullswarmDir, clock: clockStart, calls: [], sleeps: [], used: new Map() };
  const goal = 'Deliver the acme brief';
  const goalDocument = createV2GoalDocument({
    goal, cwd: join(root, 'repo'), requirements: implicitV3Requirements(goal),
    settings: { executionMode: 'program', workspaceMode: 'shared', scout: false, plannerMode: 'caller', concurrency },
  });
  const dependencies = {
    refreshPools: async () => null, controlPollMs: 20, resetWaitMaxSec,
    now: () => new Date(ctx.clock).toISOString(),
    sleep: async (ms) => { ctx.sleeps.push(ms); ctx.clock += ms; await onSleep?.(ctx); },
    dispatchV2Action: async (options) => {
      const id = options.action.id;
      const n = ctx.used.get(id) ?? 0;
      ctx.used.set(id, n + 1);
      const turn = turns[id]?.[n] ?? 'ok';
      ctx.calls.push({ id, at: ctx.clock });
      const files = options.paths(1);
      writeFileSync(files.taskFile, options.taskText);
      const startedAt = new Date(ctx.clock).toISOString();
      if (turn === 'ok') {
        writeFileSync(files.outFile, `done ${id}\n`);
        const record = { ordinal: 1, pool: 'pool-a', model: 'm', status: 'succeeded', startedAt, finishedAt: startedAt, taskFile: files.taskFile, outFile: files.outFile, failureKind: null };
        options.onAttempt?.('started', record);
        options.onAttempt?.('finished', record);
        return { ok: true, status: 'succeeded', attempts: [record], verdict: { ok: true, outFile: files.outFile } };
      }
      const minutes = Number(turn.split(':')[1]);
      const retryAfter = new Date(ctx.clock + minutes * 60_000).toISOString();
      const why = `usage window spent · back at ${retryAfter} (the reset it named)`;
      writeFileSync(files.outFile, `${why}\n`);
      const record = { ordinal: 1, pool: 'pool-a', model: 'm', status: 'failed', startedAt, finishedAt: startedAt, taskFile: files.taskFile, outFile: files.outFile, failureKind: 'quota', why, retryAfter };
      options.onAttempt?.('started', record);
      options.onAttempt?.('finished', record);
      return { ok: false, status: 'failed', failureKind: 'quota', retryAfter, attempts: [record], verdict: { ok: false, failureKind: 'quota', why, outFile: files.outFile } };
    },
  };
  ctx.stateOf = () => {
    const [run] = readdirSync(join(bullswarmDir, 'workflows'));
    return JSON.parse(readFileSync(join(bullswarmDir, 'workflows', run, 'state.json'), 'utf8'));
  };
  ctx.run = await runV2AutonomousWorkflow({
    bullswarmDir, pools: [], parentEnv: {}, dependencies,
    ...(resumeRunId ? { resumeRunId } : { goalDocument, initialPlannerResponse: { schemaVersion: 'bullswarm.workflow.planner-response.v2', kind: 'program', summary: 'Reset slot.', program } }),
  });
  return ctx;
}

const twoSteps = { schemaVersion: V3, steps: [{ id: 'alpha', prompt: 'Read the acme notes.' }, { id: 'beta', prompt: 'Read the acme plan.' }] };
const oneStep = { schemaVersion: V3, steps: [{ id: 'alpha', prompt: 'Read the acme notes.' }] };
const stepOf = (state, id) => state.actions.find((action) => action.id === id);
const kernelSignal = () => process.listeners('SIGTERM').at(-1)();

test('reset slot: scheduleV2Actions puts a held step in waiting (usage reset, until) and gives its slot to the next ready step', async () => {
  const { scheduleV2Actions } = await import('../src/workflow/v2-scheduler.js');
  const actions = [{ id: 'alpha', dependsOn: [], ownedFiles: [] }, { id: 'beta', dependsOn: [], ownedFiles: [] }];
  const until = T0 + 30 * 60_000;
  const schedule = scheduleV2Actions(actions, { alpha: 'pending', beta: 'pending' }, { concurrency: 1, holds: new Map([['alpha', until]]), nowMs: T0 });
  assert.deepEqual(schedule.selected, ['beta']);
  assert.deepEqual(schedule.waiting, [{ id: 'alpha', reason: 'usage reset', until: new Date(until).toISOString() }]);
  assert.deepEqual(schedule.deferred, []);
});

test('reset slot: an expired hold is selected as usual', async () => {
  const { scheduleV2Actions } = await import('../src/workflow/v2-scheduler.js');
  const actions = [{ id: 'alpha', dependsOn: [], ownedFiles: [] }, { id: 'beta', dependsOn: [], ownedFiles: [] }];
  const schedule = scheduleV2Actions(actions, { alpha: 'pending', beta: 'pending' }, { concurrency: 1, holds: new Map([['alpha', T0]]), nowMs: T0 });
  assert.deepEqual(schedule.selected, ['alpha']);
});

function savedState(alpha = {}) {
  return import('../src/workflow/v2-state.js').then(({ createV2DurableState, createV2GoalDocument }) => {
    const goal = createV2GoalDocument({ goal: 'Acme', cwd: '/tmp/acme', requirements: [{ id: 'r1', text: 'Summarize the notes' }], settings: { executionMode: 'program' } });
    const state = createV2DurableState(goal, { runId: 'wf-slot', shortId: 'slt123' });
    state.program = {
      schemaVersion: 'bullswarm.workflow.program.v2', revision: 1,
      actions: ['alpha', 'beta'].map((id) => ({ id, purpose: 'Summarize', dependsOn: [], affects: ['r1'], ownedFiles: [], prompt: 'Read.', lane: 'analyze', effort: 'low', evidenceFor: [], inputs: [], produces: [] })),
    };
    state.presentation = { stages: [{ id: 'r1-read', label: 'Read', revision: 1, actionIds: ['alpha', 'beta'], startedAt: null, completedAt: null }] };
    state.actions = [{ id: 'alpha', status: 'pending', attempts: 0, programRevision: 1, ...alpha }, { id: 'beta', status: 'pending', attempts: 0, programRevision: 1 }];
    return state;
  });
}

test('reset slot: state with resetWait validates; a malformed one, or notBefore on a non-pending step, is refused', async () => {
  const { deserializeV2DurableState } = await import('../src/workflow/v2-state.js');
  const wait = { notBefore: '2026-12-01T03:31:00.000Z', since: '2026-12-01T03:00:00.000Z', waitedMs: 0, waits: 1, why: 'usage window spent' };
  const ok = deserializeV2DurableState(JSON.stringify(await savedState({ resetWait: wait })));
  assert.deepEqual(stepOf(ok, 'alpha').resetWait, wait);
  // Spent totals with no hold are kept on a step of any status.
  deserializeV2DurableState(JSON.stringify(await savedState({ status: 'failed', resetWait: { ...wait, notBefore: null, since: null } })));
  for (const bad of [{ ...wait, waits: -1 }, { ...wait, waitedMs: 1.5 }, { ...wait, notBefore: 'soon' }, { ...wait, extra: 1 }, 'later']) {
    const state = await savedState({ resetWait: bad });
    assert.throws(() => deserializeV2DurableState(JSON.stringify(state)), /resetWait/, JSON.stringify(bad));
  }
  const running = await savedState({ status: 'running', resetWait: wait });
  assert.throws(() => deserializeV2DurableState(JSON.stringify(running)), /resetWait/);
});

test('reset slot: a saved state without resetWait loads and schedules as before', async () => {
  const { deserializeV2DurableState } = await import('../src/workflow/v2-state.js');
  const { scheduleV2Actions } = await import('../src/workflow/v2-scheduler.js');
  const state = deserializeV2DurableState(JSON.stringify(await savedState()));
  assert.equal(stepOf(state, 'alpha').resetWait, undefined);
  const schedule = scheduleV2Actions(state.program.actions, state.actions, { concurrency: 1, holds: new Map(), nowMs: T0 });
  assert.deepEqual(schedule.selected, ['alpha']);
});

test('reset slot: with concurrency 1, another ready step runs while the first waits for its reset', async () => {
  const ctx = await kernelWith(twoSteps, { alpha: ['quota:30', 'ok'] });
  try {
    assert.deepEqual(ctx.calls.map((call) => call.id), ['alpha', 'beta', 'alpha']);
    const notBefore = T0 + 31 * 60_000;
    assert.ok(ctx.calls[1].at < notBefore, 'beta ran during the wait');
    assert.ok(ctx.calls[2].at >= notBefore, 'alpha ran again only at its reset');
    assert.equal(ctx.run.state.lifecycle.status, 'completed', ctx.run.state.lifecycle.status);
    assert.equal(stepOf(ctx.run.state, 'alpha').resetWait, undefined, 'a succeeded step keeps no wait');
  } finally { rmSync(ctx.root, { recursive: true, force: true }); }
});

test('reset slot: while it waits, state.json has the step pending with resetWait.notBefore and evaluateV2Progress says running', async () => {
  const { evaluateV2Progress } = await import('../src/workflow/v2-outcome.js');
  const { deserializeV2DurableState } = await import('../src/workflow/v2-state.js');
  const seen = [];
  const ctx = await kernelWith(oneStep, { alpha: ['quota:30', 'ok'] }, {
    onSleep: (c) => { if (!seen.length) seen.push(c.stateOf()); },
  });
  try {
    assert.equal(seen.length, 1, 'the kernel slept');
    const step = stepOf(seen[0], 'alpha');
    assert.equal(step.status, 'pending');
    assert.equal(step.resetWait.notBefore, new Date(T0 + 31 * 60_000).toISOString());
    assert.equal(step.resetWait.waits, 1);
    assert.equal(evaluateV2Progress(deserializeV2DurableState(JSON.stringify(seen[0]))).status, 'running');
  } finally { rmSync(ctx.root, { recursive: true, force: true }); }
});

test('reset slot: a run whose only unfinished step waits sleeps until notBefore and ends completed, never partial', async () => {
  const ctx = await kernelWith(oneStep, { alpha: ['quota:30', 'ok'] });
  try {
    assert.equal(ctx.run.state.lifecycle.status, 'completed');
    assert.equal(ctx.calls.length, 2);
    assert.ok(ctx.calls[1].at >= T0 + 31 * 60_000);
    assert.ok(ctx.sleeps.every((ms) => ms <= 30_000), 'it sleeps in poll slices');
  } finally { rmSync(ctx.root, { recursive: true, force: true }); }
});

test('reset slot: a kernel restart mid-wait keeps notBefore and the spent waits', async () => {
  let stopped = false;
  const first = await kernelWith(oneStep, { alpha: ['quota:30'] }, { onSleep: () => { if (!stopped) { stopped = true; kernelSignal(); } } });
  try {
    const saved = first.stateOf();
    const step = stepOf(saved, 'alpha');
    assert.equal(step.status, 'pending', JSON.stringify(step));
    const notBefore = T0 + 31 * 60_000;
    assert.equal(step.resetWait.notBefore, new Date(notBefore).toISOString());
    const second = await kernelWith(oneStep, { alpha: ['ok'] }, { home: first.root, resumeRunId: first.run.runId, clockStart: first.clock });
    assert.equal(second.calls.length, 1);
    assert.ok(second.calls[0].at >= notBefore, 'the resumed kernel still waits for the reset');
    assert.equal(second.run.state.lifecycle.status, 'completed');
  } finally { rmSync(first.root, { recursive: true, force: true }); }
  // Three waits spent by earlier kernels: a fourth usage limit ends the step.
  let stop2 = false;
  const third = await kernelWith(oneStep, { alpha: ['quota:-10'] }, { onSleep: () => { if (!stop2) { stop2 = true; kernelSignal(); } } });
  try {
    const path = join(third.bullswarmDir, 'workflows', third.run.runId, 'state.json');
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    stepOf(saved, 'alpha').resetWait.waits = 3;
    stepOf(saved, 'alpha').resetWait.notBefore = new Date(third.clock).toISOString();
    writeFileSync(path, JSON.stringify(saved));
    const fourth = await kernelWith(oneStep, { alpha: ['quota:-10'] }, { home: third.root, resumeRunId: third.run.runId, clockStart: third.clock });
    assert.equal(fourth.calls.length, 1);
    assert.equal(stepOf(fourth.run.state, 'alpha').status, 'failed');
  } finally { rmSync(third.root, { recursive: true, force: true }); }
});

test('reset slot: the horizon counts waits made by earlier kernels', async () => {
  let stopped = false;
  const first = await kernelWith(oneStep, { alpha: ['quota:30'] }, { onSleep: () => { if (!stopped) { stopped = true; kernelSignal(); } } });
  try {
    const path = join(first.bullswarmDir, 'workflows', first.run.runId, 'state.json');
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    Object.assign(stepOf(saved, 'alpha').resetWait, { waitedMs: 3 * 3600_000 - 10 * 60_000, notBefore: new Date(first.clock).toISOString(), since: new Date(first.clock).toISOString() });
    writeFileSync(path, JSON.stringify(saved));
    const second = await kernelWith(oneStep, { alpha: ['quota:30'] }, { home: first.root, resumeRunId: first.run.runId, clockStart: first.clock });
    assert.equal(second.calls.length, 1, 'a 31-minute wait would pass the 3-hour horizon');
    assert.equal(stepOf(second.run.state, 'alpha').status, 'failed');
  } finally { rmSync(first.root, { recursive: true, force: true }); }
});

test('reset slot: a hold never lasts past since + the horizon, even if the clock jumps back', async () => {
  const { resetHolds } = await import('../src/workflow/v2-runtime.js');
  const since = new Date(T0).toISOString();
  const state = { actions: [
    { id: 'alpha', status: 'pending', resetWait: { notBefore: new Date(T0 + 10 * 3600_000).toISOString(), since, waitedMs: 0, waits: 1, why: null } },
    { id: 'beta', status: 'failed', resetWait: { notBefore: null, since: null, waitedMs: 5, waits: 1, why: null } },
  ] };
  const holds = resetHolds(state, { maxMs: 3 * 3600_000 });
  assert.deepEqual([...holds], [['alpha', T0 + 3 * 3600_000]]);
});

test('reset slot: cancel while waiting ends the step cancelled with one dispatch and drops its hold', async () => {
  const cancel = (c) => {
    const [run] = readdirSync(join(c.bullswarmDir, 'workflows'));
    writeFileSync(join(c.bullswarmDir, 'workflows', run, 'cancellation.json'), JSON.stringify({ requested: true, requestedAt: new Date(T0).toISOString(), reason: 'operator requested stop', source: 'test', requesterPid: process.pid }));
  };
  const ctx = await kernelWith(oneStep, { alpha: ['quota:30', 'ok'] }, { onSleep: cancel });
  try {
    assert.equal(ctx.calls.length, 1);
    const step = stepOf(ctx.run.state, 'alpha');
    assert.equal(step.status, 'cancelled');
    assert.equal(step.resetWait?.notBefore ?? null, null);
  } finally { rmSync(ctx.root, { recursive: true, force: true }); }
});

test('reset slot: a restarted or rerun step drops its hold and runs now', async () => {
  const { requeueRestartedStep } = await import('../src/workflow/dispatch-restart.js');
  const wait = { notBefore: new Date(T0 + 31 * 60_000).toISOString(), since: new Date(T0).toISOString(), waitedMs: 0, waits: 1, why: null };
  const state = { actions: [{ id: 'alpha', status: 'pending', resetWait: { ...wait } }], attempts: [] };
  assert.equal(requeueRestartedStep(state, { actionId: 'alpha' }).requeued, true);
  assert.equal(state.actions[0].resetWait.notBefore, null);
  assert.equal(state.actions[0].resetWait.since, null);
});

// A revision cannot rerun a pending step (v2-revision.js: "Rerunning a step
// that is still waiting to start changes nothing") and a v3 run refuses
// amends, so a waiting step is reset by amending it in a v2 plan.
test('reset slot: a revision that amends a waiting step drops its wait and runs it now; one that leaves it alone keeps it waiting', async () => {
  const { createRevisionRequest, exportV2Plan, normalizeRevisionInput, planV2Revision, commitV2Revision, queueRevisionRequest } = await import('../src/workflow/v2-revision.js');
  const { deserializeV2DurableState, serializeV2DurableState } = await import('../src/workflow/v2-state.js');
  const wait = { notBefore: new Date(T0 + 31 * 60_000).toISOString(), since: new Date(T0).toISOString(), waitedMs: 0, waits: 1, why: null };
  const state = deserializeV2DurableState(JSON.stringify(await savedState({ resetWait: wait })));
  state.actions[1].resetWait = { ...wait };
  const plan = exportV2Plan(state);
  plan.program.actions.find((action) => action.id === 'alpha').prompt = 'Read again.';
  const request = createRevisionRequest(normalizeRevisionInput(plan, {}), { source: 'cli' });
  const planned = planV2Revision(state, request);
  assert.equal(planned.ok, true, JSON.stringify(planned.issues));
  const runDir = realpathSync(mkdtempSync(join(tmpdir(), 'bs-reset-slot-rev-')));
  try { commitV2Revision(state, planned, { request, runDir, at: new Date(T0).toISOString() }); } finally { rmSync(runDir, { recursive: true, force: true }); }
  assert.equal(stepOf(state, 'alpha').resetWait, undefined, 'an amended step starts a fresh wait budget and runs now');
  assert.deepEqual(stepOf(state, 'beta').resetWait, wait, 'an untouched waiting step keeps its wait');
  serializeV2DurableState(state);
  // In the kernel: a revision that reruns another step leaves the wait alone.
  const revise = (c, rerun) => {
    const live = c.stateOf();
    const body = normalizeRevisionInput(exportV2Plan(live), { rerun });
    queueRevisionRequest(join(c.bullswarmDir, 'workflows', live.runId), createRevisionRequest({ ...body, baseRevision: live.program.revision }, { source: 'cli' }));
  };
  let asked = false;
  const other = await kernelWith(twoSteps, { alpha: ['quota:30', 'ok'], beta: ['ok', 'ok'] }, { onSleep: (c) => { if (!asked) { asked = true; revise(c, ['beta']); } } });
  try {
    assert.equal(other.run.state.revisions?.[0]?.status, 'applied', JSON.stringify(other.run.state.revisions));
    const alphaCalls = other.calls.filter((call) => call.id === 'alpha');
    assert.equal(alphaCalls.length, 2);
    assert.ok(alphaCalls[1].at >= T0 + 31 * 60_000, 'an untouched waiting step keeps its wait');
    assert.equal(other.calls.filter((call) => call.id === 'beta').length, 2, 'the rerun step ran again');
  } finally { rmSync(other.root, { recursive: true, force: true }); }
});

test('reset slot: pause while waiting parks at once; resume still waits until notBefore', async () => {
  const { unpauseV2Run } = await import('../src/workflow/run-control.js');
  let paused = false;
  const first = await kernelWith(oneStep, { alpha: ['quota:30'] }, {
    onSleep: async (c) => { if (!paused) { paused = true; await pauseV2Run({ bullswarmDir: c.bullswarmDir, runId: c.stateOf().runId }); } },
  });
  try {
    assert.equal(first.calls.length, 1);
    assert.equal(first.run.state.lifecycle.status, 'paused');
    assert.ok(first.clock < T0 + 31 * 60_000, 'the pause took effect before the reset');
    unpauseV2Run({ bullswarmDir: first.bullswarmDir, runId: first.run.runId });
    const second = await kernelWith(oneStep, { alpha: ['ok'] }, { home: first.root, resumeRunId: first.run.runId, clockStart: first.clock });
    assert.equal(second.calls.length, 1);
    assert.ok(second.calls[0].at >= T0 + 31 * 60_000, 'resume waits out what is left');
    assert.equal(second.run.state.lifecycle.status, 'completed');
  } finally { rmSync(first.root, { recursive: true, force: true }); }
});

test('reset slot: a v3 run with a waiting gate does not park while a step waits for its reset', async () => {
  const program = {
    schemaVersion: V3,
    steps: [
      { id: 'draft', prompt: 'Draft the acme brief.' },
      { id: 'notes', prompt: 'Read the acme notes.' },
      { id: 'publish', dependsOn: ['approve'], prompt: 'Publish the acme brief.' },
    ],
    gates: [{ id: 'approve', dependsOn: ['draft'], note: 'Read the draft and decide' }],
  };
  const ctx = await kernelWith(program, { notes: ['quota:30', 'ok'] }, { concurrency: 2 });
  try {
    assert.deepEqual(ctx.calls.filter((call) => call.id === 'notes').length, 2, 'the held step ran again before the run parked');
    assert.equal(stepOf(ctx.run.state, 'notes').status, 'succeeded');
    assert.equal(ctx.run.state.lifecycle.status, 'waiting');
  } finally { rmSync(ctx.root, { recursive: true, force: true }); }
});
