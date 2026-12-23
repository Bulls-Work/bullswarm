// `bullswarm run --timeout 540` killed claude-code:wren workers at 540 s while
// their task told them "Time box: 20 minutes" (5 attempts on 4 Dec, failure
// sweep mitvr2): the soft box ignored the hard limit, so the worker planned
// for 20 minutes and never reached its wrap-up or report. The box is now
// capped at 90% of the hard limit, so the worker is told to stop before it is
// killed; a hard limit longer than the box changes nothing.

import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runStepRequest } from '../src/lib/run-step.js';
import { runOneStep } from '../src/workflow/run-one-step.js';

async function boxFor(timeout) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bs-timebox-')));
  try {
    const repo = join(root, 'repo');
    mkdirSync(repo, { recursive: true });
    const { request, error } = runStepRequest({ lane: 'analyze', prompt: 'look', 'add-dir': repo, ...(timeout ? { timeout: String(timeout) } : {}) });
    assert.equal(error, undefined);
    let box = null;
    let task = '';
    await runOneStep({
      bullswarmDir: root, request, pools: [],
      dependencies: {
        dispatchV2Action: async (options) => {
          const startedAt = new Date().toISOString();
          box = options.timeBox?.({ pool: 'fake-pool', startedAt }) ?? null;
          task = box?.text ?? '';
          const files = options.paths(1);
          writeFileSync(files.taskFile, options.taskText);
          writeFileSync(files.outFile, 'looked\n');
          const record = { ordinal: 1, pool: 'fake-pool', model: 'm', status: 'succeeded', startedAt, finishedAt: startedAt, taskFile: files.taskFile, outFile: files.outFile, failureKind: null };
          options.onAttempt?.('started', record);
          options.onAttempt?.('finished', record);
          return { ok: true, status: 'succeeded', attempts: [record], verdict: { ok: true, outFile: files.outFile } };
        },
      },
    });
    return { record: box?.record ?? null, task };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test('a hard --timeout shorter than the time box caps the box at 90% of it', async () => {
  const { record, task } = await boxFor(540);
  assert.equal(record?.minutes, 8, JSON.stringify(record));
  assert.equal(record.wrapUpMinutes, 6);
  assert.equal(record.capSec, 540);
  assert.match(task, /At 8 minutes/);
});

test('without --timeout, or with one longer than the box, the box is unchanged', async () => {
  const plain = await boxFor(null);
  assert.equal(plain.record?.minutes, 20, JSON.stringify(plain.record));
  assert.equal('capSec' in plain.record, false);
  const long = await boxFor(3600);
  assert.equal(long.record?.minutes, 20, JSON.stringify(long.record));
  assert.equal('capSec' in long.record, false);
});

test('a very short --timeout still leaves a one-minute box', async () => {
  const { record } = await boxFor(30);
  assert.equal(record?.minutes, 1, JSON.stringify(record));
});
