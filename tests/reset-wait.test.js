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

const T0 = Date.parse('2026-12-01T03:00:00Z');

/**
 * Runs one analyze step whose dispatches answer from `turns` in order:
 * 'quota:<minutes>' is a usage limit naming a reset that far ahead, 'ok' a
 * success. Returns what the dispatcher saw, the sleeps and the run's events.
 */
async function runWith(turns, { resetWaitMaxSec, onSleep = null } = {}) {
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
      bullswarmDir: root, request, pools: [],
      dependencies: {
        ...(resetWaitMaxSec != null ? { resetWaitMaxSec } : {}),
        now: () => new Date(clock).toISOString(),
        sleep: async (ms) => { sleeps.push(ms); clock += ms; onSleep?.(root); },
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
    return { verdict, calls, sleeps, events };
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

test('reset wait: bullswarm run answers at once by default, as before', async () => {
  const { verdict, calls, sleeps } = await runWith(['quota:30']);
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
  const line = renderWatchEvent({ type: 'action.reset_wait', actionId: 'task', until: '2026-12-01T03:31:00.000Z' });
  assert.match(line, /task waiting for its pool's usage reset · runs again at 2026-12-01T03:31:00.000Z/);
});

test('reset wait: the horizon is 3 hours by default, off under node --test unless named, and set by BULLSWARM_RESET_WAIT_MAX_SEC', async () => {
  const { resetWaitLimitMs } = await import('../src/workflow/v2-runtime.js');
  assert.equal(resetWaitLimitMs(undefined, undefined), 3 * 3600 * 1000);
  assert.equal(resetWaitLimitMs(undefined, undefined, { underTest: true }), 0);
  assert.equal(resetWaitLimitMs(undefined, '600', { underTest: true }), 600_000);
  assert.equal(resetWaitLimitMs(0, '600'), 0);
  assert.equal(resetWaitLimitMs(undefined, 'soon'), 3 * 3600 * 1000);
});
