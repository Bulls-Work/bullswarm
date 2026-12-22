// #75 review 47ch42 nit: tests/claude-cache-5m.test.js checks the dispatcher's
// onAttempt record, not the kernel's attempt.started event (v2-runtime.js).
// Here the real kernel runs a one-step v3 program with a scripted dispatch
// whose attempt carries claudeCache5m; the event must carry it too, and an
// attempt without it must not gain the field.

import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createV2GoalDocument } from '../src/workflow/v2-state.js';
import { runV2AutonomousWorkflow } from '../src/workflow/v2-runtime.js';
import { readEvents } from '../src/workflow/events.js';
import { implicitV3Requirements } from '../src/workflow/program-v3.js';

async function startedEvent(t, cache5m) {
  const root = mkdtempSync(join(tmpdir(), 'bs-cache5m-event-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, 'repo');
  const bullswarmDir = join(root, 'home');
  mkdirSync(workspace); mkdirSync(bullswarmDir);
  const goal = 'Read the repo';
  const goalDocument = createV2GoalDocument({
    goal, cwd: workspace, requirements: implicitV3Requirements(goal),
    settings: { executionMode: 'program', workspaceMode: 'shared', scout: false, plannerMode: 'caller', concurrency: 1 },
  });
  const dispatch = async (options) => {
    const files = options.paths(1);
    const record = {
      ordinal: 1, pool: 'claude-code', model: 'm', status: 'running', startedAt: new Date().toISOString(),
      taskFile: files.taskFile, outFile: files.outFile, ...(cache5m ? { claudeCache5m: cache5m } : {}),
    };
    writeFileSync(files.taskFile, options.taskText);
    options.onAttempt?.('started', record);
    writeFileSync(files.outFile, 'read it');
    Object.assign(record, { status: 'succeeded', finishedAt: new Date().toISOString() });
    options.onAttempt?.('finished', record);
    return { ok: true, status: 'succeeded', attempts: [record], verdict: { ok: true, outFile: files.outFile } };
  };
  const runId = 'wf-cache5mevent-abcdef';
  await runV2AutonomousWorkflow({
    bullswarmDir, goalDocument, pools: [], runId,
    initialPlannerResponse: {
      schemaVersion: 'bullswarm.workflow.planner-response.v2', kind: 'program', summary: 'Read.',
      program: { schemaVersion: 'bullswarm.workflow.program.v3', steps: [{ id: 'read', prompt: 'Read the repo.', lane: 'analyze', effort: 'low' }] },
    },
    dependencies: { dispatchV2Action: dispatch, controlPollMs: 10 },
  });
  const events = readEvents(join(bullswarmDir, 'workflows', runId));
  const list = Array.isArray(events) ? events : events.events;
  return list.find((event) => event.type === 'attempt.started');
}

test('the attempt.started event carries the attempt\'s claudeCache5m', async (t) => {
  const event = await startedEvent(t, 'analyze');
  assert.ok(event, 'an attempt.started event was written');
  assert.equal((event.payload ?? event).claudeCache5m, 'analyze', JSON.stringify(event));
});

test('an attempt without claudeCache5m writes no such field on its event', async (t) => {
  const event = await startedEvent(t, null);
  assert.ok(event);
  assert.equal('claudeCache5m' in (event.payload ?? event), false, JSON.stringify(event));
});
