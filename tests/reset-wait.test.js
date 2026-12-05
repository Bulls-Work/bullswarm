// A workflow step that ends on a usage limit whose reset the provider named
// waits for that reset and runs again, within a horizon, instead of ending
// its run partial (weekly reviews 2026-11-28 rank 5 and 2026-12-05 rank 3:
// 41 and 16 such partial runs; of 70 named resets in two weeks, 37 were within
// 3 hours). `bullswarm run` keeps answering at once: its caller is waiting
// on it.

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
