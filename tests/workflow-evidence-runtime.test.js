// The kernel side of stage-2 evidence (E5, E14, E16, E18, E22, E23, E31):
// runtime wiring through the real dispatch and the real runner, with a fake
// worker (watchOnce), temp git repos and made-up names only.

import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { writeJsonAtomic } from '../src/lib/fsjson.js';
import { readEvents } from '../src/workflow/events.js';
import { createV2GoalDocument, createV2State } from '../src/workflow/v2-state.js';
import { runV2AutonomousWorkflow } from '../src/workflow/v2-runtime.js';
import { pauseV2Run, reviseV2Program, unpauseV2Run } from '../src/workflow/run-control.js';
import { createRevisionRequest, exportV2Plan, normalizeRevisionInput } from '../src/workflow/v2-revision.js';
import { acceptCallerPlannerResponse } from '../src/workflow/caller-planner.js';
import { handoffBlock } from '../src/workflow/retry-handoff.js';
import { dispatchV2Action, requestStepRestart } from '../src/workflow/v2-dispatch.js';
import { STAGE3_RUN_FEATURES, readRunFeatures, withProgramFormat } from '../src/workflow/run-features.js';
import { formatV2ProofLabel, v2RetryPlan } from '../src/workflow/v2-outcome.js';
import { implicitV3Requirements } from '../src/workflow/program-v3.js';
import { staleScore } from '../src/lib/stale.js';
import { removeSettled } from './fixtures/settled-cleanup.mjs';

const REQUIREMENT = { id: 'deliver', text: 'Deliver the requested files and validate them.' };

const connector = (name) => ({
  name, lanes: ['analyze', 'build', 'chore'], enabled: true, spawn: { cmd: ['fake'] },
  modelSelection: { flag: '--model' },
  strategyAssignments: Object.fromEntries(['low', 'medium', 'high'].map((tier) => [tier, { pool: name, model: 'gpt-5.6-luna' }])),
});

function gitRepo(workspace) {
  execFileSync('git', ['init', '-q', workspace]);
  writeFileSync(join(workspace, 'README.md'), 'acme\n');
  execFileSync('git', ['-C', workspace, 'add', '.']);
  execFileSync('git', ['-C', workspace, '-c', 'user.name=Acme Dev', '-c', 'user.email=dev@example.com', 'commit', '-qm', 'seed']);
}

// `v3`: the goal carries the implicit requirement a v3 program needs.
function fixture(t, settings = {}, { v3 = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'bullswarm-evidence-runtime-'));
  // An isolated run starts a detached clean-up that may still be writing.
  t.after(() => removeSettled(root));
  const workspace = join(root, 'repo');
  const bullswarmDir = join(root, 'home');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(bullswarmDir, { recursive: true });
  gitRepo(workspace);
  const goalDocument = createV2GoalDocument({
    goal: 'Deliver the requested files', cwd: workspace,
    requirements: v3 ? implicitV3Requirements('Deliver the requested files') : [REQUIREMENT],
    settings: { executionMode: 'program', workspaceMode: 'shared', scout: false, plannerMode: 'caller', concurrency: 1, ...settings },
  });
  return { root, workspace, bullswarmDir, goalDocument };
}

const step = (over = {}) => ({
  id: 'write', purpose: 'Deliver write', dependsOn: [], affects: ['deliver'], ownedFiles: ['write.txt'],
  prompt: 'Write write.txt.', lane: 'build', effort: 'low', evidenceFor: [], inputs: [], produces: [],
  ...over,
});

const program = (actions) => ({
  schemaVersion: 'bullswarm.workflow.planner-response.v2', kind: 'program', summary: 'Write and check.',
  program: { schemaVersion: 'bullswarm.workflow.program.v2', actions },
});

// The same step as a v3 program writes it. 0.38.0 resumes only v3 runs.
const stepV3 = (over = {}) => ({ id: 'write', files: ['write.txt'], prompt: 'Write write.txt.', lane: 'build', effort: 'low', ...over });
const programV3 = (steps) => ({
  schemaVersion: 'bullswarm.workflow.planner-response.v2', kind: 'program', summary: 'Write and check.',
  program: { schemaVersion: 'bullswarm.workflow.program.v3', steps },
});
const V3_FEATURES = withProgramFormat(STAGE3_RUN_FEATURES, { v3: true });

// The real dispatch with a fake worker. `worker` edits the workspace it is
// handed; `runStepEvidence` replaces the real runner only where a test needs
// to stage a moment (a kernel signal mid-check).
// `raw` returns every verdict the worker gives as it is; `pools` and `core`
// let a test see which pool ran and what the decision log kept.
function realDispatch({ worker = null, runStepEvidence = null, seen = [], raw = false, pools = ['codex'], core = null } = {}) {
  core ??= { config: { depthLimit: 2 }, pools: {}, incumbents: {}, decisionLog: [] };
  return (options) => {
    seen.push(options);
    return dispatchV2Action({
      ...options,
      pools: pools.map(connector),
      dependencies: {
        watchOnce: async (pool, task, targetDir, files) => {
          writeFileSync(files.taskFile, task);
          const verdict = await worker?.({ targetDir, files, task, options, pool });
          if (!existsSync(files.outFile)) writeFileSync(files.outFile, 'done\n');
          if (verdict?.cancelled || (raw && verdict)) return verdict;
          return { ok: true, why: 'ok', meta: { exitCode: 0, wallSec: 1 } };
        },
        loadState: () => structuredClone(core),
        saveState: (_dir, next) => Object.assign(core, structuredClone(next)),
        now: () => Date.now(),
        uuid: () => 'session-fixed',
        ...(runStepEvidence ? { runStepEvidence } : {}),
      },
    });
  };
}

// `steps` launches a v3 program (f from fixture(t, settings, { v3: true })).
function launch(f, { runId, actions, steps, dispatch, dependencies = {} }) {
  return runV2AutonomousWorkflow({
    bullswarmDir: f.bullswarmDir, goalDocument: f.goalDocument, pools: [], runId, parentEnv: {},
    initialPlannerResponse: steps ? programV3(steps) : program(actions),
    dependencies: { savedRunTwin: true, refreshPools: async () => null, dispatchV2Action: dispatch, ...dependencies },
  });
}

const eventsOf = (runDir, type) => readEvents(runDir).filter((event) => event.type === type);

// Only the kernel's own SIGTERM listener, never the test runner's.
function kernelSignalFrom(before) {
  return () => {
    for (const listener of process.listeners('SIGTERM')) if (!before.has(listener)) listener('SIGTERM');
  };
}

test('handoffBlock renders the evidence lines only when the attempt ran its checks', () => {
  const facts = {
    pool: 'codex', model: 'gpt-5.6-luna',
    startedAt: '2026-09-24T10:00:00.000Z', finishedAt: '2026-09-24T10:01:00.000Z',
    failureKind: 'failed-evidence', why: 'node scripts/fail-once.mjs → exit 1: first run: marker missing',
    diffStatText: ' write.txt | 1 +', diffFile: '/tmp/acme-run/diff-write-attempt-1.txt', changedFiles: ['write.txt'],
    outputFile: '/tmp/acme-run/out-write-attempt-1.md', outputBytes: 5, streamFile: '/tmp/acme-run/stream-write-attempt-1.jsonl',
    lastEvents: [],
  };
  const plain = handoffBlock(facts);
  assert.equal(handoffBlock({ ...facts, evidenceResults: [] }), plain, 'an empty list changes nothing');
  assert.doesNotMatch(plain, /Evidence Bullswarm ran/);
  const tail = [...Array.from({ length: 12 }, (_, index) => `line ${index + 1}`), `long ${'x'.repeat(300)}`].join('\n');
  const block = handoffBlock({
    ...facts,
    evidenceResults: [
      { type: 'command', cmd: 'node scripts/fail-once.mjs', timeoutSec: 120, status: 'failed', exit: 1, durationMs: 400, tail, log: '/tmp/acme-run/evidence-write-attempt-1-1.log', why: 'exit 1', touched: ['junit.xml'], headMoved: true },
      { type: 'schema', file: 'out/events.json', schema: 'schemas/event.json', timeoutSec: 120, status: 'passed', exit: 0, durationMs: 1600, tail: '', log: '/tmp/acme-run/evidence-write-attempt-1-2.log', why: null },
      { type: 'schema', file: '$output', schema: 'schemas/report.json', timeoutSec: 120, status: 'failed', exit: 1, durationMs: 90, errorCount: 2, errors: ['$.claims[0] is missing required property "source"'], tail: '{"ok":false}', log: '/tmp/acme-run/evidence-write-attempt-1-3.log', why: 'not valid: 2 errors' },
      { type: 'command', cmd: 'npm test', timeoutSec: 600, status: 'not-run', exit: null, durationMs: 0, tail: '', why: 'stopped' },
      { type: 'command', cmd: 'npm run lint', timeoutSec: 600, status: 'not-run', exit: null, durationMs: 0, tail: '', why: 'not run: an earlier item changed the deliverable' },
    ],
  });
  const lines = block.split('\n');
  const start = lines.indexOf('- Evidence Bullswarm ran after that attempt:');
  assert.equal(lines[start - 1], '- Stream file: /tmp/acme-run/stream-write-attempt-1.jsonl');
  assert.deepEqual(lines.slice(start), [
    '- Evidence Bullswarm ran after that attempt:',
    '  - command `node scripts/fail-once.mjs`: failed · exit 1 · 0s',
    '    output: /tmp/acme-run/evidence-write-attempt-1-1.log',
    '    last lines:',
    ...Array.from({ length: 9 }, (_, index) => `      line ${index + 4}`),
    `      long ${'x'.repeat(194)}…`,
    '    also: touched junit.xml',
    '    also: HEAD moved while it ran (another step may have committed)',
    '  - schema out/events.json against schemas/event.json: passed · 2s',
    '  - schema your final response against schemas/report.json: failed · not valid: 2 errors · 0s',
    '    output: /tmp/acme-run/evidence-write-attempt-1-3.log',
    '    errors:',
    '      $.claims[0] is missing required property "source"',
    '  - command `npm test`: not run · stopped',
    '  - command `npm run lint`: not run · an earlier item changed the deliverable',
    '- Fix the work so every evidence item passes. Do not change what the checks test to make them pass.',
    '- Those edits are unverified. You decide whether to keep, fix or revert them, and you must report which.',
  ]);
  assert.equal(block.startsWith(plain.split('\n- Those edits')[0]), true);
});

test('a passing check: results on the attempt, the receipt and the result; events, outcome and proof', async (t) => {
  const f = fixture(t);
  const runId = 'wf-evpass-abcdef';
  const run = await launch(f, {
    runId,
    actions: [
      step({ evidence: [{ type: 'command', cmd: 'test -s write.txt' }] }),
      step({ id: 'notes', purpose: 'Write notes', ownedFiles: ['notes.txt'], prompt: 'Write notes.txt.' }),
    ],
    dispatch: realDispatch({
      worker: ({ targetDir, options }) => writeFileSync(join(targetDir, `${options.action.id === 'write' ? 'write' : 'notes'}.txt`), 'ok\n'),
    }),
  });
  assert.equal(run.result.status, 'completed');
  const attempt = run.state.attempts.find((entry) => entry.actionId === 'write');
  assert.equal(attempt.status, 'succeeded');
  assert.deepEqual(attempt.evidenceResults.map((item) => [item.type, item.cmd, item.status, item.exit]), [['command', 'test -s write.txt', 'passed', 0]]);
  assert.equal(Object.hasOwn(run.state.attempts.find((entry) => entry.actionId === 'notes'), 'evidenceResults'), false);

  const runDir = run.runDir;
  // A stage-3 launch writes stage 2's keys plus its own (D28).
  assert.deepEqual(readRunFeatures(runDir), { ...STAGE3_RUN_FEATURES });
  const receipt = JSON.parse(readFileSync(join(runDir, 'completion-write.json'), 'utf8'));
  assert.deepEqual(receipt.verdict.evidenceResults, attempt.evidenceResults, 'E31: the receipt carries the results');

  const items = eventsOf(runDir, 'attempt.evidence_item').map((event) => event.payload);
  assert.deepEqual(items.map((item) => item.stage), ['started', 'finished'], 'no running events');
  assert.deepEqual(items[0], { actionId: 'write', attemptId: 'write-1', stage: 'started', index: 1, of: 1, type: 'command', label: 'test -s write.txt' });
  assert.equal(items[1].status, 'passed');
  assert.equal(items[1].why, null);
  assert.equal(Number.isInteger(items[1].durationMs), true);

  const finished = eventsOf(runDir, 'attempt.finished').map((event) => event.payload);
  assert.deepEqual(finished.find((payload) => payload.actionId === 'write').evidenceOutcome, { passed: 1, failed: 0, notRun: 0, why: null });
  assert.equal(Object.hasOwn(finished.find((payload) => payload.actionId === 'notes'), 'evidenceOutcome'), false);

  const actionFinished = Object.fromEntries(eventsOf(runDir, 'action.finished').map((event) => [event.payload.actionId, event.payload]));
  assert.deepEqual(actionFinished.write.proof, { by: ['command'], reviewPending: false });
  // A new run carries the marker, so a step without evidence is labelled too.
  assert.deepEqual(actionFinished.notes.proof, { by: [], reviewPending: false });

  const result = JSON.parse(readFileSync(join(runDir, 'result.json'), 'utf8'));
  const rows = Object.fromEntries(result.actions.map((row) => [row.id, row]));
  assert.deepEqual(rows.write.evidenceResults, attempt.evidenceResults);
  assert.equal(Object.hasOwn(rows.notes, 'evidenceResults'), false);
});

test('stage 3: a failing check is the step\'s one gate retry, forced onto the same pool with the gate line, then the caller', async (t) => {
  const f = fixture(t);
  const seen = [];
  const run = await launch(f, {
    runId: 'wf-evgate-abcdef',
    actions: [step({ evidence: [{ type: 'command', cmd: 'echo "acme check: write.txt says nope" && grep -q ready write.txt' }] })],
    dispatch: realDispatch({ seen, worker: ({ targetDir }) => writeFileSync(join(targetDir, 'write.txt'), 'nope\n') }),
  });
  assert.deepEqual(readRunFeatures(run.runDir), { ...STAGE3_RUN_FEATURES });
  assert.equal(seen[0].retriesAlready, 0);
  const [first, second] = run.state.attempts;
  assert.equal(run.state.attempts.length, 2, 'exactly one retry, never a third attempt');
  // QA37 (0.37.0): the retried attempt failed its check; it reads failed
  // (willRetry true), never interrupted.
  assert.deepEqual([first.status, first.failureKind], ['failed', 'failed-evidence']);
  assert.deepEqual([second.status, second.failureKind], ['failed', 'failed-evidence']);
  assert.equal(second.pool, first.pool);
  assert.match(second.routeWhy, /^pinned to codex \(the same pool \(gate retry\)\)/);
  assert.equal(Object.hasOwn(first, 'retryOf'), false, 'the failed attempt carries no retry fact');
  assert.deepEqual(second.retryOf, { attempt: 'write-1', how: 'same-pool' });
  const task = readFileSync(second.taskFile, 'utf8');
  assert.match(task, /- Failure: failed-evidence — /);
  assert.match(task, /\n- This is the step's one automatic retry: the failure above closed its gate\. Fix what it names; your earlier edits are still in the workspace\.\n- Those edits are unverified\./);
  const attemptFinished = eventsOf(run.runDir, 'attempt.finished').map((event) => event.payload);
  assert.deepEqual(attemptFinished.map((payload) => [payload.willRetry, payload.failureRule]), [[true, true], [false, true]]);
  const finished = eventsOf(run.runDir, 'action.finished').at(-1).payload;
  assert.deepEqual([finished.status, finished.failureKind], ['failed', 'failed-evidence']);
  assert.deepEqual(finished.attemptIds, ['write-1', 'write-2']);
  assert.equal(finished.retries, 1);
  const result = JSON.parse(readFileSync(join(run.runDir, 'result.json'), 'utf8'));
  assert.equal(result.handback.unfinished[0].retries, 1);
});

test('a failing check whose report names an `outside:` blocker skips the gate retry: one attempt, then the caller with the blocker in the why', async (t) => {
  const f = fixture(t);
  const report = '## Done\n- wrote write.txt\n\n## Not done\n- outside: check.sh fails on main before this change\n- a second outside item is not quoted\n\n## Suggested next step\n- fix check.sh\n';
  const run = await launch(f, {
    runId: 'wf-evoutside-abcdef',
    actions: [step({ evidence: [{ type: 'command', cmd: 'echo "acme check: write.txt says nope" && grep -q ready write.txt' }] })],
    dispatch: realDispatch({
      worker: ({ targetDir, files }) => { writeFileSync(join(targetDir, 'write.txt'), 'nope\n'); writeFileSync(files.outFile, report); },
    }),
  });
  assert.equal(run.state.attempts.length, 1, 'the gate retry was skipped');
  const [only] = run.state.attempts;
  assert.deepEqual([only.status, only.failureKind], ['failed', 'failed-evidence']);
  const why = 'echo "acme check: write.txt says nope" && grep -q ready write.txt → exit 1: acme check: write.txt says nope · retry skipped: the worker reported a blocker outside this step: check.sh fails on main before this change';
  assert.equal(only.why, why);
  assert.deepEqual(only.outsideBlockers, ['check.sh fails on main before this change'], 'the saved attempt keeps the blocker list');
  const attemptFinished = eventsOf(run.runDir, 'attempt.finished').map((event) => event.payload);
  assert.deepEqual(attemptFinished.map((payload) => payload.willRetry), [false]);
  const finished = eventsOf(run.runDir, 'action.finished').at(-1).payload;
  assert.deepEqual([finished.status, finished.failureKind, finished.retries], ['failed', 'failed-evidence', 0], 'it still fails: the report never passes it');
  const result = JSON.parse(readFileSync(join(run.runDir, 'result.json'), 'utf8'));
  assert.deepEqual([result.handback.unfinished[0].why, result.handback.unfinished[0].retries], [why, 0]);
});

// A v3 run on disk, interrupted with `attempts`, for the kernel to resume.
async function resumeWithAttempts(t, { runId, attempts, actionState, marker, evidence = [{ type: 'command', cmd: 'true' }] }) {
  const f = fixture(t, {}, { v3: true });
  const runDir = join(f.bullswarmDir, 'workflows', runId);
  mkdirSync(runDir, { recursive: true });
  let state = createV2State(f.goalDocument, { runId, shortId: runId.slice(3, 9) });
  state = acceptCallerPlannerResponse(state, programV3([stepV3({ ...(evidence ? { evidence } : {}) })]), { boundary: 'initial', runDir }).state;
  Object.assign(state.actions[0], { status: 'interrupted', attempts: attempts.length, startedAt: '2026-09-24T10:00:00.000Z', ...actionState });
  state.attempts = attempts;
  state.lifecycle.status = 'interrupted';
  writeFileSync(join(runDir, 'goal.json'), JSON.stringify(f.goalDocument));
  writeFileSync(join(runDir, 'state.json'), JSON.stringify(state));
  writeFileSync(join(runDir, 'features.json'), marker);
  return { f, runDir };
}

test('a resumed run keeps its marker, an extra key included, and labels every step by its proof', async (t) => {
  for (const [runId, evidence, by] of [['wf-evmark-abcdef', null, []], ['wf-evmrk2-abcdef', undefined, ['command']]]) {
    const marker = `${JSON.stringify({ ...V3_FEATURES, acmeFutureKey: 'kept' }, null, 2)}\n`;
    const { f, runDir } = await resumeWithAttempts(t, { runId, attempts: [], marker, evidence });
    const seen = [];
    const run = await runV2AutonomousWorkflow({
      bullswarmDir: f.bullswarmDir, resumeRunId: runId, pools: [], parentEnv: {},
      dependencies: {
        refreshPools: async () => null,
        dispatchV2Action: realDispatch({ seen, worker: ({ targetDir }) => writeFileSync(join(targetDir, 'write.txt'), 'ok\n') }),
      },
    });
    assert.equal(run.state.actions[0].status, 'succeeded');
    assert.equal(seen[0].legacyGate, true);
    assert.equal(readFileSync(join(runDir, 'features.json'), 'utf8'), marker, 'never rewritten');
    assert.deepEqual(readRunFeatures(runDir), { ...V3_FEATURES, acmeFutureKey: 'kept' });
    const finished = eventsOf(runDir, 'action.finished').at(-1).payload;
    assert.equal(finished.status, 'succeeded');
    assert.deepEqual(finished.proof, { by, reviewPending: false }, runId);
  }
});

test('an isolated run checks the copy before integration and rewrites the workspace path in cmd', async (t) => {
  const f = fixture(t, { workspaceMode: 'isolated' });
  const seen = [];
  const cmd = `test -s ${f.workspace}/write.txt && echo '<testsuite/>' > junit.xml`;
  const run = await launch(f, {
    runId: 'wf-evisol-abcdef',
    actions: [step({ evidence: [{ type: 'command', cmd }] })],
    dispatch: realDispatch({ seen, worker: ({ targetDir }) => writeFileSync(join(targetDir, 'write.txt'), 'ok\n') }),
  });
  const options = seen[0];
  assert.equal(options.privateWorkspace, true);
  assert.notEqual(options.targetDir, f.workspace);
  assert.equal(options.action.evidence[0].cmd, `test -s ${options.targetDir}/write.txt && echo '<testsuite/>' > junit.xml`);
  assert.match(options.taskText, new RegExp(`- command: \`test -s ${options.targetDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/write\\.txt`));
  assert.match(options.taskText, /Only your territory files are merged back\./);
  assert.equal(options.taskText.includes(`${f.workspace}/write.txt`), false);
  assert.equal(run.state.program.actions[0].evidence[0].cmd, cmd, 'the stored definition keeps the caller path');

  assert.equal(run.state.actions[0].status, 'succeeded', JSON.stringify(run.state.actions[0].lastFailure));
  const [item] = run.state.attempts[0].evidenceResults;
  assert.equal(item.status, 'passed');
  assert.deepEqual(item.touched, ['junit.xml']);
  assert.equal(readFileSync(join(f.workspace, 'write.txt'), 'utf8'), 'ok\n');
  assert.equal(existsSync(join(f.workspace, 'junit.xml')), false);
  const integrated = eventsOf(run.runDir, 'action.workspace_integrated').at(-1).payload.files;
  assert.equal(integrated.some((file) => String(file).includes('junit.xml')), false);
  assert.equal(integrated.some((file) => String(file).includes('write.txt')), true);
});

test('an isolated run whose check fails never integrates', async (t) => {
  const f = fixture(t, { workspaceMode: 'isolated' });
  const run = await launch(f, {
    runId: 'wf-evisof-abcdef',
    actions: [step({ evidence: [{ type: 'command', cmd: 'grep -q ready write.txt' }] })],
    dispatch: realDispatch({ worker: ({ targetDir }) => writeFileSync(join(targetDir, 'write.txt'), 'nope\n') }),
  });
  assert.equal(run.state.actions[0].status, 'failed');
  assert.equal(run.state.actions[0].lastFailure.kind, 'failed-evidence');
  assert.equal(existsSync(join(f.workspace, 'write.txt')), false, 'the main workspace is unchanged');
  assert.equal(eventsOf(run.runDir, 'action.workspace_integrated').length, 0);
  assert.equal(eventsOf(run.runDir, 'action.workspace_retained').length > 0, true);
});

test('a kernel signal during a check stores the attempt interrupted, and resume hands it on', async (t) => {
  const f = fixture(t, {}, { v3: true });
  const runId = 'wf-evsig1-abcdef';
  const before = new Set(process.listeners('SIGTERM'));
  const signalKernel = kernelSignalFrom(before);
  const stubRunner = async (items, { shouldCancel, onEvidence }) => {
    onEvidence?.({ stage: 'started', index: 1, of: items.length, type: 'command', label: items[0].cmd });
    signalKernel();
    assert.equal(shouldCancel(), true, 'every kernel-ordered stop sets shouldCancel first');
    const results = items.map((item) => ({ type: 'command', cmd: item.cmd, timeoutSec: 120, status: 'not-run', exit: null, durationMs: 0, tail: '', why: 'stopped' }));
    onEvidence?.({ stage: 'finished', index: 1, of: items.length, type: 'command', label: items[0].cmd, status: 'not-run', why: 'stopped', durationMs: 0 });
    return { results, failed: false, stopped: true, checkFault: false, why: 'evidence stopped', createdOutOfScope: [] };
  };
  const first = await launch(f, {
    runId,
    steps: [stepV3({ evidence: [{ type: 'command', cmd: 'node --test tests/write.test.js' }] })],
    dispatch: realDispatch({ runStepEvidence: stubRunner, worker: ({ targetDir }) => writeFileSync(join(targetDir, 'write.txt'), 'ok\n') }),
  });
  assert.equal(first.state.lifecycle.status, 'interrupted');
  const [attempt] = first.state.attempts;
  assert.equal(attempt.status, 'interrupted');
  assert.equal(attempt.failureKind, 'interrupted');
  assert.equal(attempt.why, 'kernel stopped during evidence; the attempt runs again on resume');
  assert.deepEqual(attempt.evidenceResults.map((item) => [item.status, item.why]), [['not-run', 'stopped']]);
  assert.equal(first.state.actions[0].status, 'interrupted');
  const finished = eventsOf(first.runDir, 'attempt.finished').at(-1).payload;
  assert.equal(finished.status, 'interrupted');
  assert.deepEqual(finished.evidenceOutcome, { passed: 0, failed: 0, notRun: 1, why: 'evidence stopped' });

  const seen = [];
  const resumed = await runV2AutonomousWorkflow({
    bullswarmDir: f.bullswarmDir, resumeRunId: runId, pools: [], parentEnv: {},
    dependencies: {
      refreshPools: async () => null,
      dispatchV2Action: realDispatch({
        seen,
        runStepEvidence: async (items) => ({
          results: items.map((item) => ({ type: 'command', cmd: item.cmd, timeoutSec: 120, status: 'passed', exit: 0, durationMs: 5, tail: '', why: null })),
          failed: false, stopped: false, checkFault: false, why: null, createdOutOfScope: [],
        }),
      }),
    },
  });
  assert.match(seen[0].taskText, /## Prior attempt on this step/);
  assert.match(seen[0].taskText, /- Failure: interrupted — kernel stopped during evidence; the attempt runs again on resume/);
  assert.match(seen[0].taskText, /\n {2}- command `node --test tests\/write\.test\.js`: not run · stopped\n- Its checks were stopped before they finished; Bullswarm runs them again after this attempt\.\n/);
  assert.doesNotMatch(seen[0].taskText, /Fix the work so every evidence item passes/, 'F9: no check judged the work');
  assert.equal(resumed.state.actions[0].status, 'succeeded');
  assert.equal(resumed.state.attempts[1].status, 'succeeded');
});

test('a kernel signal seen first as a cancel request stores the worker interrupted, and resume hands it on', async (t) => {
  const f = fixture(t, {}, { v3: true });
  const runId = 'wf-evsig3-abcdef';
  const signalKernel = kernelSignalFrom(new Set(process.listeners('SIGTERM')));
  const first = await launch(f, {
    runId,
    steps: [stepV3()],
    dispatch: realDispatch({
      worker: ({ targetDir, options }) => {
        writeFileSync(join(targetDir, 'write.txt'), 'half\n');
        signalKernel();
        assert.equal(options.shouldCancel(), true, 'the signal sets shouldCancel');
        // What watch.js returns when its poll sees shouldCancel before the worker's end.
        return { ok: false, why: 'workflow cancellation requested', cancelled: true, meta: { wallSec: 1 } };
      },
    }),
  });
  assert.equal(first.state.lifecycle.status, 'interrupted');
  const [attempt] = first.state.attempts;
  assert.equal(attempt.status, 'interrupted');
  assert.equal(attempt.failureKind, 'interrupted');
  assert.equal(eventsOf(first.runDir, 'attempt.finished').at(-1).payload.status, 'interrupted');

  const seen = [];
  const resumed = await runV2AutonomousWorkflow({
    bullswarmDir: f.bullswarmDir, resumeRunId: runId, pools: [], parentEnv: {},
    dependencies: {
      refreshPools: async () => null,
      dispatchV2Action: realDispatch({ seen, worker: ({ targetDir }) => writeFileSync(join(targetDir, 'write.txt'), 'whole\n') }),
    },
  });
  assert.match(seen[0].taskText, /## Prior attempt on this step/);
  assert.match(seen[0].taskText, /- Failure: interrupted — kernel stopped while the worker ran/);
  assert.equal(resumed.state.actions[0].status, 'succeeded');
});

// A worker CLI that catches the kernel's signal and exits with its own code
// before the cancel poll sees it: no `cancelled`, no meta.signal.
const exited143 = { ok: false, why: 'exit code 143', failureKind: 'process', meta: { exitCode: 143, signal: null, wallSec: 1 } };

test('a worker that exits 143 after the kernel signal is stored interrupted, and resume hands it on to the same pool', async (t) => {
  const f = fixture(t, {}, { v3: true });
  const runId = 'wf-evsig5-abcdef';
  const signalKernel = kernelSignalFrom(new Set(process.listeners('SIGTERM')));
  const core = { config: { depthLimit: 2 }, pools: {}, incumbents: {}, decisionLog: [] };
  const first = await launch(f, {
    runId,
    steps: [stepV3()],
    dispatch: realDispatch({
      raw: true, core, pools: ['codex', 'luna'],
      // No file changed and no answer: as a process failure, this would read
      // as caused by the pool, and the resume would move.
      worker: () => {
        signalKernel();
        return structuredClone(exited143);
      },
    }),
  });
  assert.equal(first.state.lifecycle.status, 'interrupted');
  const [attempt] = first.state.attempts;
  assert.equal(first.state.attempts.length, 1);
  assert.equal(attempt.status, 'interrupted');
  assert.equal(attempt.failureKind, 'interrupted');
  assert.deepEqual(core.decisionLog.filter((row) => row.ok === false && row.failureKind !== 'cancelled'), [], 'no failed job for the pool');

  const seen = [];
  const resumed = await runV2AutonomousWorkflow({
    bullswarmDir: f.bullswarmDir, resumeRunId: runId, pools: [], parentEnv: {},
    dependencies: {
      refreshPools: async () => null,
      dispatchV2Action: realDispatch({ seen, core, pools: ['codex', 'luna'], worker: ({ targetDir }) => writeFileSync(join(targetDir, 'write.txt'), 'whole\n') }),
    },
  });
  assert.match(seen[0].taskText, /- Failure: interrupted — kernel stopped while the worker ran/);
  assert.equal(resumed.state.actions[0].status, 'succeeded');
  assert.equal(resumed.state.attempts.at(-1).pool, attempt.pool, 'the resumed step starts on the same pool');
});

test('a worker that exits 143 with no stop ordered stays failed / process', async (t) => {
  const f = fixture(t, {}, { v3: true });
  const run = await launch(f, {
    runId: 'wf-evsig6-abcdef',
    steps: [stepV3({ retry: 0 })],
    dispatch: realDispatch({ raw: true, worker: () => structuredClone(exited143) }),
  });
  const [attempt] = run.state.attempts;
  assert.equal(attempt.status, 'failed');
  assert.equal(attempt.failureKind, 'process');
});

test('a usage limit the worker reports as the kernel signal arrives stays quota', async (t) => {
  const f = fixture(t, {}, { v3: true });
  const signalKernel = kernelSignalFrom(new Set(process.listeners('SIGTERM')));
  const run = await launch(f, {
    runId: 'wf-evsig7-abcdef',
    steps: [stepV3()],
    dispatch: realDispatch({
      raw: true,
      worker: () => {
        signalKernel();
        return { ok: false, why: 'usage limit reached', failureKind: 'quota', meta: { exitCode: 1, signal: null, wallSec: 1 } };
      },
    }),
  });
  const [attempt] = run.state.attempts;
  assert.equal(attempt.failureKind, 'quota');
  assert.notEqual(attempt.status, 'interrupted');
});

test('a worker that succeeds as the kernel signal arrives stays succeeded', async (t) => {
  const f = fixture(t, {}, { v3: true });
  const signalKernel = kernelSignalFrom(new Set(process.listeners('SIGTERM')));
  const run = await launch(f, {
    runId: 'wf-evsig8-abcdef',
    steps: [stepV3()],
    dispatch: realDispatch({
      raw: true,
      worker: ({ targetDir }) => {
        writeFileSync(join(targetDir, 'write.txt'), 'whole\n');
        signalKernel();
        return { ok: true, why: 'ok', meta: { exitCode: 0, wallSec: 1 } };
      },
    }),
  });
  assert.equal(run.state.attempts[0].status, 'succeeded');
  assert.equal(run.state.actions[0].status, 'succeeded');
});

test('a kernel signal right after a real cancel leaves the attempt cancelled', async (t) => {
  const f = fixture(t, {}, { v3: true });
  const runId = 'wf-evsig4-abcdef';
  const signalKernel = kernelSignalFrom(new Set(process.listeners('SIGTERM')));
  const run = await launch(f, {
    runId,
    steps: [stepV3()],
    dispatch: realDispatch({
      worker: ({ options }) => {
        writeFileSync(join(f.bullswarmDir, 'workflows', runId, 'cancellation.json'), JSON.stringify({ requested: true, requestedAt: new Date().toISOString(), reason: 'caller cancelled' }));
        assert.equal(options.shouldCancel(), true, 'the kernel has seen the cancel');
        signalKernel();
        return { ok: false, why: 'workflow cancellation requested', cancelled: true, meta: { wallSec: 1 } };
      },
    }),
  });
  assert.equal(run.state.attempts[0].status, 'cancelled');
});

test('pause --now during a check stores the attempt cancelled / paused, as for a worker', async (t) => {
  const f = fixture(t);
  const runId = 'wf-evpaus-abcdef';
  const stubRunner = async (items, { shouldCancel }) => {
    await pauseV2Run({ bullswarmDir: f.bullswarmDir, runId, mode: 'now' });
    const deadline = Date.now() + 5000;
    while (!shouldCancel() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(shouldCancel(), true);
    const results = items.map((item) => ({ type: 'command', cmd: item.cmd, timeoutSec: 120, status: 'not-run', exit: null, durationMs: 0, tail: '', why: 'stopped' }));
    return { results, failed: false, stopped: true, checkFault: false, why: 'evidence stopped', createdOutOfScope: [] };
  };
  const run = await launch(f, {
    runId,
    actions: [step({ evidence: [{ type: 'command', cmd: 'sleep 1' }] })],
    dispatch: realDispatch({ runStepEvidence: stubRunner, worker: ({ targetDir }) => writeFileSync(join(targetDir, 'write.txt'), 'ok\n') }),
    dependencies: { controlPollMs: 20 },
  });
  const [attempt] = run.state.attempts;
  assert.equal(attempt.status, 'cancelled');
  assert.equal(attempt.failureKind, 'paused');
  assert.equal(run.state.lifecycle.status, 'paused');
});

test('a worker that exits 143 on pause --now is stored cancelled / paused, counts no failed job, and its work is handed on at resume', async (t) => {
  const f = fixture(t, {}, { v3: true });
  const runId = 'wf-evpau2-abcdef';
  const core = { config: { depthLimit: 2 }, pools: {}, incumbents: {}, decisionLog: [] };
  const run = await launch(f, {
    runId,
    steps: [stepV3()],
    dispatch: realDispatch({
      raw: true, core,
      worker: async ({ options }) => {
        await pauseV2Run({ bullswarmDir: f.bullswarmDir, runId, mode: 'now' });
        const deadline = Date.now() + 5000;
        while (!options.shouldCancel() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
        assert.equal(options.shouldCancel(), true);
        return structuredClone(exited143);
      },
    }),
    dependencies: { controlPollMs: 20 },
  });
  const [attempt] = run.state.attempts;
  assert.equal(attempt.status, 'cancelled');
  assert.equal(attempt.failureKind, 'paused');
  assert.deepEqual(core.decisionLog.filter((row) => row.ok === false && row.failureKind !== 'cancelled'), []);
  assert.equal(run.state.lifecycle.status, 'paused');

  assert.equal(unpauseV2Run({ bullswarmDir: f.bullswarmDir, runId }).status, 'unpaused');
  const seen = [];
  const resumed = await runV2AutonomousWorkflow({
    bullswarmDir: f.bullswarmDir, resumeRunId: runId, pools: [], parentEnv: {},
    dependencies: {
      refreshPools: async () => null,
      dispatchV2Action: realDispatch({ seen, worker: ({ targetDir }) => writeFileSync(join(targetDir, 'write.txt'), 'whole\n') }),
    },
  });
  assert.match(seen[0].taskText, /- Failure: paused — /, 'the next worker is told what the paused one did');
  assert.equal(resumed.state.actions[0].status, 'succeeded');
});

// A real workflow cancel, seen by a worker that exits with its own code.
// `before` are steps that finish before the one that sees it.
async function cancelledRun(t, { runId, before = [], over = {}, verdict = exited143 }) {
  const f = fixture(t, {}, { v3: true });
  const core = { config: { depthLimit: 2 }, pools: {}, incumbents: {}, decisionLog: [] };
  const run = await launch(f, {
    runId,
    steps: [...before, stepV3(over)],
    dispatch: realDispatch({
      raw: true, core,
      worker: ({ options, targetDir }) => {
        if (options.action.id !== 'write') {
          writeFileSync(join(targetDir, `${options.action.id}.txt`), 'whole\n');
          return null;
        }
        writeFileSync(join(f.bullswarmDir, 'workflows', runId, 'cancellation.json'), JSON.stringify({ requested: true, requestedAt: new Date().toISOString(), reason: 'caller cancelled' }));
        assert.equal(options.shouldCancel(), true, 'the kernel has seen the cancel');
        return structuredClone(verdict);
      },
    }),
  });
  return { f, run, failedRows: core.decisionLog.filter((row) => row.ok === false && row.failureKind !== 'cancelled') };
}

test('a worker that exits 143 on a workflow cancel is stored cancelled, with its exit code in a note', async (t) => {
  const { run, failedRows } = await cancelledRun(t, { runId: 'wf-evcan1-abcdef' });
  const [attempt] = run.state.attempts;
  assert.equal(attempt.status, 'cancelled');
  assert.equal(run.state.actions[0].status, 'cancelled');
  assert.match(attempt.notes.find((note) => note.kind === 'stopped-exit').text, /exit code 143/);
  assert.deepEqual(failedRows, [], 'no failed job for the pool');
});

test('a worker whose refused level turned into a process failure is stored cancelled on a workflow cancel', async (t) => {
  const { run, failedRows } = await cancelledRun(t, {
    runId: 'wf-evcan2-abcdef',
    verdict: { ok: false, why: 'reasoning level refused', failureKind: 'reasoning-refused', meta: { exitCode: 1, signal: null, wallSec: 1 } },
  });
  assert.equal(run.state.attempts[0].status, 'cancelled');
  assert.deepEqual(failedRows, []);
});

test('an act step whose worker exits 143 on a workflow cancel stays failed, and plan revise --rerun of another step does not start it again', async (t) => {
  const { f, run } = await cancelledRun(t, {
    runId: 'wf-evcan3-abcdef',
    before: [stepV3({ id: 'other', files: ['other.txt'], prompt: 'Write other.txt.' })],
    over: { files: undefined, lane: 'analyze', deliverable: 'outward', prompt: 'Send the note.' },
  });
  const statuses = (state) => Object.fromEntries(state.actions.map((action) => [action.id, action.status]));
  assert.equal(run.result.status, 'cancelled');
  assert.deepEqual(statuses(run.state), { other: 'succeeded', write: 'failed' });
  assert.equal(run.state.attempts.at(-1).failureKind, 'process');
  const request = createRevisionRequest(normalizeRevisionInput(exportV2Plan(run.state), { rerun: ['other'] }));
  const revised = await reviseV2Program({ bullswarmDir: f.bullswarmDir, runId: run.state.runId, request, waitMs: 0 });
  assert.equal(revised.status, 'applied', JSON.stringify(revised.record?.issues ?? null));
  assert.equal(revised.reopened.previousStatus, 'cancelled');
  const state = JSON.parse(readFileSync(join(f.bullswarmDir, 'workflows', run.state.runId, 'state.json'), 'utf8'));
  assert.deepEqual(statuses(state), { other: 'pending', write: 'failed' }, 'only the named step runs again');
});

test("onAttempt('corrected') stores failed and the new why, emits corrected, and adds no usage", async (t) => {
  const f = fixture(t);
  let usageAfterFinish = null;
  let usageAfterCorrect = null;
  let receiptAfterCorrect = null;
  const dispatch = async (options) => {
    const files = options.paths(1);
    const startedAt = new Date().toISOString();
    const record = {
      ordinal: 1, pool: 'codex', model: 'gpt-5.6-luna', status: 'running', startedAt,
      taskFile: files.taskFile, outFile: files.outFile, routing: {},
    };
    options.onAttempt('started', { ...record });
    const evidenceResults = [{ type: 'command', cmd: 'false', timeoutSec: 120, status: 'failed', exit: 1, durationMs: 3, tail: '', why: 'exit 1' }];
    const failed = {
      ...record, status: 'interrupted', willRetry: true, failureKind: 'failed-evidence', why: 'false → exit 1',
      finishedAt: new Date().toISOString(), usage: { tokens: { totalKnown: 40 } }, evidenceResults,
    };
    options.onAttempt('finished', { ...failed }, { ok: false, failureKind: 'failed-evidence', why: failed.why, evidenceResults });
    usageAfterFinish = JSON.parse(readFileSync(join(options.runDir, 'state.json'), 'utf8')).usage;
    const why = 'false → exit 1 · no retry: codex is no longer eligible';
    options.onAttempt('corrected', { ...failed, status: 'failed', willRetry: false, why });
    const state = JSON.parse(readFileSync(join(options.runDir, 'state.json'), 'utf8'));
    usageAfterCorrect = state.usage;
    receiptAfterCorrect = existsSync(join(options.runDir, 'completion-write.json'));
    return { ok: false, status: 'failed', failureKind: 'failed-evidence', attempts: [failed], verdict: { ok: false, failureKind: 'failed-evidence', why } };
  };
  const run = await launch(f, { runId: 'wf-evcorr-abcdef', actions: [step({ evidence: [{ type: 'command', cmd: 'false' }] })], dispatch });
  const [attempt] = run.state.attempts;
  assert.equal(attempt.status, 'failed');
  assert.equal(attempt.why, 'false → exit 1 · no retry: codex is no longer eligible');
  assert.deepEqual(usageAfterCorrect, usageAfterFinish);
  assert.equal(usageAfterFinish.total, 40);
  assert.equal(receiptAfterCorrect, false);
  const finished = eventsOf(run.runDir, 'attempt.finished').map((event) => event.payload);
  assert.equal(finished.length, 2);
  assert.equal(finished[0].willRetry, true);
  assert.equal(Object.hasOwn(finished[0], 'corrected'), false);
  assert.equal(finished[1].corrected, true);
  assert.equal(finished[1].attemptId, 'write-1');
  assert.equal(finished[1].status, 'failed');
  assert.equal(finished[1].willRetry, false);
  assert.equal(finished[1].why, attempt.why);
  assert.equal(finished[1].evidenceOutcome.failed, 1);
  assert.equal(run.state.actions[0].lastFailure.kind, 'failed-evidence');
});

test('a kernel that dies after the receipt recovers the check results on resume (E31)', async (t) => {
  const f = fixture(t, {}, { v3: true });
  const runId = 'wf-evrcpt-abcdef';
  const runDir = join(f.bullswarmDir, 'workflows', runId);
  const snapshot = join(f.root, 'snapshot');
  // The run directory exactly as a kernel killed right after the receipt write
  // leaves it: the receipt is on disk, the attempt is still stored running.
  const writeThenDie = (path, value) => {
    writeJsonAtomic(path, value);
    cpSync(runDir, snapshot, { recursive: true, filter: (source) => basename(source) !== 'kernel.lock' });
  };
  await launch(f, {
    runId,
    steps: [stepV3({ evidence: [{ type: 'command', cmd: 'test -s write.txt' }] })],
    dispatch: realDispatch({ worker: ({ targetDir }) => writeFileSync(join(targetDir, 'write.txt'), 'ok\n') }),
    dependencies: { writeCompletionReceipt: writeThenDie },
  });
  rmSync(runDir, { recursive: true, force: true });
  renameSync(snapshot, runDir);
  const stored = JSON.parse(readFileSync(join(runDir, 'state.json'), 'utf8'));
  assert.equal(stored.attempts[0].status, 'running');
  assert.equal(Object.hasOwn(stored.attempts[0], 'evidenceResults'), false, 'the attempt was never stored finished');
  const receipt = JSON.parse(readFileSync(join(runDir, 'completion-write.json'), 'utf8'));
  assert.equal(receipt.verdict.evidenceResults[0].status, 'passed');

  let dispatched = 0;
  const resumed = await runV2AutonomousWorkflow({
    bullswarmDir: f.bullswarmDir, resumeRunId: runId, pools: [], parentEnv: {},
    dependencies: { refreshPools: async () => null, dispatchV2Action: async () => { dispatched += 1; throw new Error('must not redispatch'); } },
  });
  assert.equal(dispatched, 0);
  const [attempt] = resumed.state.attempts;
  assert.equal(attempt.status, 'succeeded');
  assert.deepEqual(attempt.evidenceResults, receipt.verdict.evidenceResults);
  assert.equal(resumed.state.actions[0].status, 'succeeded');
  const proof = eventsOf(runDir, 'action.finished').at(-1).payload.proof;
  assert.equal(formatV2ProofLabel(proof), 'proven by command');
});

test('onEvidence refreshes lastActivityAt on each heartbeat and persists it; no event per heartbeat', async (t) => {
  const f = fixture(t);
  const runId = 'wf-evbeat-abcdef';
  let clock = Date.parse('2026-09-24T10:00:00.000Z');
  const now = () => new Date(clock).toISOString();
  t.mock.method(performance, 'now', () => clock); // the clock progress is written by
  let onDisk = null;
  let score = null;
  const stubRunner = async (items, { onEvidence }) => {
    const position = { index: 1, of: 1, type: 'command', label: items[0].cmd };
    clock += 60_000;
    onEvidence({ stage: 'started', ...position });
    // Eleven silent minutes of check, one heartbeat every 30 s; each is on disk.
    for (let beat = 0; beat < 22; beat += 1) {
      clock += 30_000;
      onEvidence({ stage: 'running', ...position });
    }
    const state = JSON.parse(readFileSync(join(f.bullswarmDir, 'workflows', runId, 'state.json'), 'utf8'));
    onDisk = state.attempts[0];
    score = staleScore({ attempt: onDisk, nowMs: clock + 15_000 });
    onEvidence({ stage: 'finished', ...position, status: 'passed', why: null, durationMs: 11 * 60_000 });
    return {
      results: [{ type: 'command', cmd: items[0].cmd, timeoutSec: 600, status: 'passed', exit: 0, durationMs: 11 * 60_000, tail: '', why: null }],
      failed: false, stopped: false, checkFault: false, why: null, createdOutOfScope: [],
    };
  };
  await launch(f, {
    runId,
    actions: [step({ evidence: [{ type: 'command', cmd: 'npm test', timeoutSec: 600 }] })],
    dispatch: realDispatch({ runStepEvidence: stubRunner, worker: ({ targetDir }) => writeFileSync(join(targetDir, 'write.txt'), 'ok\n') }),
    dependencies: { now },
  });
  assert.equal(onDisk.status, 'running');
  assert.equal(onDisk.lastActivityAt, new Date(clock).toISOString());
  assert.equal(score.signals.some((signal) => signal.id === 'quiet'), false, JSON.stringify(score));
  const items = eventsOf(join(f.bullswarmDir, 'workflows', runId), 'attempt.evidence_item');
  assert.deepEqual(items.map((event) => event.payload.stage), ['started', 'finished']);
});

test('the evidence log files live beside the task in the run directory', async (t) => {
  const f = fixture(t);
  const run = await launch(f, {
    runId: 'wf-evlogs-abcdef',
    actions: [step({ evidence: [{ type: 'command', cmd: 'echo acme-log-line' }, { type: 'command', cmd: 'true' }] })],
    dispatch: realDispatch({ worker: ({ targetDir }) => writeFileSync(join(targetDir, 'write.txt'), 'ok\n') }),
  });
  const logs = readdirSync(run.runDir).filter((name) => name.startsWith('evidence-')).sort();
  assert.deepEqual(logs, ['evidence-write-attempt-1-1.log', 'evidence-write-attempt-1-2.log']);
  assert.match(readFileSync(join(run.runDir, logs[0]), 'utf8'), /acme-log-line/);
  assert.deepEqual(run.state.attempts[0].evidenceResults.map((item) => item.log), logs.map((name) => join(run.runDir, name)));
});

test('a handoff whose checks were all stopped says they run again, never "fix the work" (F9)', () => {
  const block = handoffBlock({
    pool: 'codex', model: 'gpt-5.6-luna',
    startedAt: '2026-09-24T10:00:00.000Z', finishedAt: '2026-09-24T10:01:00.000Z',
    failureKind: 'interrupted', why: 'kernel stopped during evidence; the attempt runs again on resume',
    diffStatText: ' write.txt | 1 +', diffFile: '/tmp/acme-run/diff-write-attempt-1.txt', changedFiles: ['write.txt'],
    outputFile: '/tmp/acme-run/out-write-attempt-1.md', outputBytes: 5, streamFile: '/tmp/acme-run/stream-write-attempt-1.jsonl',
    lastEvents: [],
    evidenceResults: [
      { type: 'command', cmd: 'npm test', timeoutSec: 600, status: 'not-run', exit: null, durationMs: 0, tail: '', why: 'stopped' },
      { type: 'schema', file: '$output', schema: 'schemas/report.json', timeoutSec: 120, status: 'not-run', exit: null, durationMs: 0, tail: '', why: 'stopped' },
    ],
  });
  const lines = block.split('\n');
  assert.deepEqual(lines.slice(lines.indexOf('- Evidence Bullswarm ran after that attempt:')), [
    '- Evidence Bullswarm ran after that attempt:',
    '  - command `npm test`: not run · stopped',
    '  - schema your final response against schemas/report.json: not run · stopped',
    '- Its checks were stopped before they finished; Bullswarm runs them again after this attempt.',
    '- Those edits are unverified. You decide whether to keep, fix or revert them, and you must report which.',
  ]);
  assert.doesNotMatch(block, /Fix the work/);
});

// An act step (a v3 outward step): its worker sends (counted), and its
// read-back check runs after.
const announce = (over = {}) => ({
  id: 'announce', deliverable: 'outward', lane: 'analyze',
  prompt: 'Post the release announcement.', evidence: [{ type: 'command', cmd: 'grep -q SENT outbox.txt' }], ...over,
});
const stoppedRun = (items) => ({
  results: items.map((item) => ({ type: 'command', cmd: item.cmd, timeoutSec: 120, status: 'not-run', exit: null, durationMs: 0, tail: '', why: 'stopped' })),
  failed: false, stopped: true, checkFault: false, why: 'evidence stopped', createdOutOfScope: [],
});
const ACT_STOP_WHY = / during its checks; the worker had finished and may already have acted, so it runs again only on an explicit plan revise --rerun · act steps are not retried$/;

function assertActWentToCaller(state, runDir, cause) {
  const [attempt] = state.attempts;
  assert.equal(state.attempts.length, 1);
  assert.equal(attempt.status, 'failed');
  assert.equal(attempt.failureKind, 'failed-evidence');
  assert.match(attempt.why, new RegExp(`^${cause}${ACT_STOP_WHY.source}`));
  assert.deepEqual(attempt.evidenceResults.map((item) => [item.status, item.why]), [['not-run', 'stopped']]);
  assert.equal(Object.hasOwn(attempt, 'notes'), false, 'the running-checks note never outlives the attempt');
  const action = state.actions[0];
  assert.equal(action.status, 'failed');
  assert.deepEqual(action.lastFailure, { kind: 'failed-evidence', message: attempt.why });
  const finished = eventsOf(runDir, 'action.finished').at(-1).payload;
  assert.equal(finished.failureKind, 'failed-evidence');
  // failed-evidence is not resume-retryable: `workflow resume` hands it to the caller.
  assert.deepEqual(v2RetryPlan(state), { rerun: [], blocked: [], needsCaller: [{ id: 'announce', status: 'failed', failureKind: 'failed-evidence' }] });
}

async function resumeCounting(f, runId, count) {
  const seen = [];
  const resumed = await runV2AutonomousWorkflow({
    bullswarmDir: f.bullswarmDir, resumeRunId: runId, pools: [], parentEnv: {},
    dependencies: { refreshPools: async () => null, dispatchV2Action: realDispatch({ seen, worker: count }) },
  });
  return { resumed, seen };
}

test('a kernel signal during an act step\'s checks sends it to the caller, and resume never runs its worker again (F14)', async (t) => {
  const f = fixture(t, {}, { v3: true });
  const runId = 'wf-evacts-abcdef';
  const signalKernel = kernelSignalFrom(new Set(process.listeners('SIGTERM')));
  let sends = 0;
  const count = () => { sends += 1; };
  const first = await launch(f, {
    runId,
    steps: [announce()],
    dispatch: realDispatch({
      worker: count,
      runStepEvidence: async (items, { shouldCancel, onEvidence }) => {
        onEvidence?.({ stage: 'started', index: 1, of: items.length, type: 'command', label: items[0].cmd });
        signalKernel();
        assert.equal(shouldCancel(), true);
        return stoppedRun(items);
      },
    }),
  });
  assert.equal(sends, 1);
  assert.equal(first.state.lifecycle.status, 'interrupted');
  assertActWentToCaller(first.state, first.runDir, 'stopped by a kernel signal');

  const { resumed, seen } = await resumeCounting(f, runId, count);
  assert.equal(seen.length, 0, 'resume dispatched nothing');
  assert.equal(sends, 1);
  assertActWentToCaller(resumed.state, first.runDir, 'stopped by a kernel signal');
});

test('pause --now during an act step\'s checks sends it to the caller, and unpause + resume never run its worker again (F14)', async (t) => {
  const f = fixture(t, {}, { v3: true });
  const runId = 'wf-evactp-abcdef';
  let sends = 0;
  const count = () => { sends += 1; };
  const first = await launch(f, {
    runId,
    steps: [announce()],
    dispatch: realDispatch({
      worker: count,
      runStepEvidence: async (items, { shouldCancel, onEvidence }) => {
        onEvidence?.({ stage: 'started', index: 1, of: items.length, type: 'command', label: items[0].cmd });
        await pauseV2Run({ bullswarmDir: f.bullswarmDir, runId, mode: 'now' });
        const deadline = Date.now() + 5000;
        while (!shouldCancel() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
        assert.equal(shouldCancel(), true);
        return stoppedRun(items);
      },
    }),
    dependencies: { controlPollMs: 20 },
  });
  assert.equal(sends, 1);
  assert.equal(first.state.lifecycle.status, 'paused');
  assertActWentToCaller(first.state, first.runDir, 'stopped by workflow pause --now');
  assert.deepEqual(eventsOf(first.runDir, 'workflow.paused').at(-1).payload.requeued, [], 'the pause never requeues it');

  unpauseV2Run({ bullswarmDir: f.bullswarmDir, runId });
  const { resumed, seen } = await resumeCounting(f, runId, count);
  assert.equal(seen.length, 0, 'resume dispatched nothing');
  assert.equal(sends, 1);
  assertActWentToCaller(resumed.state, first.runDir, 'stopped by workflow pause --now');
});

test('a step restart during an act step\'s checks is refused: the step goes to the caller and its worker never runs again (F14)', async (t) => {
  const f = fixture(t, {}, { v3: true });
  const runId = 'wf-evactr-abcdef';
  const runDir = join(f.bullswarmDir, 'workflows', runId);
  let sends = 0;
  const run = await launch(f, {
    runId,
    steps: [announce()],
    dispatch: realDispatch({
      worker: () => { sends += 1; },
      runStepEvidence: async (items, { shouldCancel, onEvidence }) => {
        onEvidence?.({ stage: 'started', index: 1, of: items.length, type: 'command', label: items[0].cmd });
        // Asked once: a rerun worker (the defect) must end the run, not loop.
        if (sends > 1) return { ...stoppedRun(items), stopped: false, why: null, results: stoppedRun(items).results.map((item) => ({ ...item, status: 'passed', exit: 0, why: null })) };
        requestStepRestart(runDir, { actionId: 'announce', attemptId: 'announce-1', id: 'restart-acme0001' });
        const deadline = Date.now() + 5000;
        while (!shouldCancel() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
        assert.equal(shouldCancel(), true);
        return stoppedRun(items);
      },
    }),
    dependencies: { controlPollMs: 20 },
  });
  assert.equal(sends, 1);
  assertActWentToCaller(run.state, run.runDir, 'stopped by workflow step restart');
  const refused = eventsOf(run.runDir, 'step.restart_refused').map((event) => event.payload);
  assert.equal(refused.length, 1);
  assert.equal(refused[0].actionId, 'announce');
  assert.match(refused[0].why, /act step/);
  assert.equal(eventsOf(run.runDir, 'step.restarted').length, 0);
  assert.equal(existsSync(join(run.runDir, 'restart-announce.json')), false, 'the intent is cleared');
});

test('workflow cancel during an act step\'s checks sends it to the caller, so workflow resume never runs its worker again (F14)', async (t) => {
  const f = fixture(t, {}, { v3: true });
  const runId = 'wf-evactc-abcdef';
  let sends = 0;
  const run = await launch(f, {
    runId,
    steps: [announce()],
    dispatch: realDispatch({
      worker: () => { sends += 1; },
      runStepEvidence: async (items, { shouldCancel, onEvidence }) => {
        onEvidence?.({ stage: 'started', index: 1, of: items.length, type: 'command', label: items[0].cmd });
        writeFileSync(join(f.bullswarmDir, 'workflows', runId, 'cancellation.json'), JSON.stringify({ requested: true, requestedAt: '2026-09-24T10:00:05.000Z', reason: 'acme test' }));
        assert.equal(shouldCancel(), true);
        return stoppedRun(items);
      },
    }),
  });
  assert.equal(sends, 1);
  assert.equal(run.state.lifecycle.status, 'cancelled');
  assertActWentToCaller(run.state, run.runDir, 'stopped by workflow cancel');
});

test('a kernel that dies during an act step\'s checks leaves it for the caller on resume; other steps still rerun (F14)', async (t) => {
  for (const [label, action, runId] of [['act', announce(), 'wf-evactd-abcdef'], ['build', stepV3({ evidence: [{ type: 'command', cmd: 'test -s write.txt' }] }), 'wf-evbldd-abcdef']]) {
    const f = fixture(t, {}, { v3: true });
    const runDir = join(f.bullswarmDir, 'workflows', runId);
    const snapshot = join(f.root, 'snapshot');
    let sends = 0;
    const count = ({ targetDir }) => { sends += 1; writeFileSync(join(targetDir, 'write.txt'), 'ok\n'); };
    await launch(f, {
      runId,
      steps: [action],
      dispatch: realDispatch({
        worker: count,
        // The run directory exactly as a kernel killed while its first check
        // ran leaves it (the started event is persisted with the attempt).
        runStepEvidence: async (items, { onEvidence }) => {
          onEvidence?.({ stage: 'started', index: 1, of: items.length, type: 'command', label: items[0].cmd });
          cpSync(runDir, snapshot, { recursive: true, filter: (source) => basename(source) !== 'kernel.lock' });
          return {
            results: items.map((item) => ({ type: 'command', cmd: item.cmd, timeoutSec: 120, status: 'passed', exit: 0, durationMs: 5, tail: '', why: null })),
            failed: false, stopped: false, checkFault: false, why: null, createdOutOfScope: [],
          };
        },
      }),
    });
    rmSync(runDir, { recursive: true, force: true });
    renameSync(snapshot, runDir);
    const stored = JSON.parse(readFileSync(join(runDir, 'state.json'), 'utf8')).attempts[0];
    assert.equal(stored.status, 'running', label);
    assert.deepEqual(stored.notes.map((note) => note.kind), ['evidence-running'], label);

    const { resumed, seen } = await resumeCounting(f, runId, count);
    const [attempt] = resumed.state.attempts;
    assert.equal(Object.hasOwn(attempt, 'notes'), false, label);
    if (label === 'act') {
      assert.equal(seen.length, 0, 'resume dispatched nothing');
      assert.equal(sends, 1);
      assert.equal(attempt.status, 'failed');
      assert.equal(attempt.failureKind, 'failed-evidence');
      assert.match(attempt.why, new RegExp(`^the kernel died${ACT_STOP_WHY.source}`));
      assert.deepEqual(attempt.evidenceResults.map((item) => [item.type, item.cmd, item.status, item.why]), [['command', 'grep -q SENT outbox.txt', 'not-run', 'stopped']]);
      assert.deepEqual(resumed.state.actions[0].lastFailure, { kind: 'failed-evidence', message: attempt.why });
      assert.equal(resumed.state.actions[0].status, 'failed');
      // Watchers read the event log: the resumed kernel says the step failed.
      assert.deepEqual(eventsOf(runDir, 'action.finished').map(({ payload }) => [payload.actionId, payload.status, payload.failureKind, payload.why]),
        [[resumed.state.actions[0].id, 'failed', 'failed-evidence', attempt.why]]);
    } else {
      // Not an act step: E16 as before, the attempt is interrupted and reruns.
      assert.equal(attempt.status, 'interrupted');
      assert.equal(attempt.failureKind, 'interrupted');
      assert.equal(seen.length, 1);
      assert.equal(resumed.state.actions[0].status, 'succeeded');
    }
  }
});

test('while its checks run, a writer\'s attempt carries the running-checks note, so it never reads as stale (F15)', async (t) => {
  const f = fixture(t);
  const runId = 'wf-evstal-abcdef';
  let onDisk = null;
  const run = await launch(f, {
    runId,
    actions: [step({ evidence: [{ type: 'command', cmd: 'test -s write.txt', timeoutSec: 600 }] })],
    dispatch: realDispatch({
      worker: ({ targetDir }) => writeFileSync(join(targetDir, 'write.txt'), 'ok\n'),
      runStepEvidence: async (items, { onEvidence }) => {
        onEvidence?.({ stage: 'started', index: 1, of: 1, type: 'command', label: items[0].cmd });
        onDisk = JSON.parse(readFileSync(join(f.bullswarmDir, 'workflows', runId, 'state.json'), 'utf8')).attempts[0];
        return {
          results: [{ type: 'command', cmd: items[0].cmd, timeoutSec: 600, status: 'passed', exit: 0, durationMs: 5, tail: '', why: null }],
          failed: false, stopped: false, checkFault: false, why: null, createdOutOfScope: [],
        };
      },
    }),
  });
  assert.equal(onDisk.status, 'running');
  assert.deepEqual(onDisk.notes.map((note) => note.kind), ['evidence-running']);
  // The review probe's numbers: last file change long ago, six worker commands
  // after it, and well past three times the expected minutes.
  const startedAt = Date.parse(onDisk.startedAt);
  const facts = { lastEventAt: startedAt, open: [], lastFileChangeAt: startedAt, commandAts: [1, 2, 3, 4, 5, 6].map((m) => startedAt + m * 60_000), streak: null, lastCommandAt: startedAt + 6 * 60_000 };
  const nowMs = startedAt + 30 * 60_000;
  const attempt = { ...onDisk, lastActivityAt: new Date(nowMs - 10_000).toISOString(), routing: { forecast: { expectedMinutes: 9 } } };
  assert.equal(staleScore({ attempt, facts, fileChangedAt: startedAt, writes: true, nowMs }).stale, false);
  const [finished] = run.state.attempts;
  assert.equal(finished.status, 'succeeded');
  assert.equal(Object.hasOwn(finished, 'notes'), false, 'the note is gone once the attempt finishes');
  assert.equal(Object.hasOwn(eventsOf(run.runDir, 'attempt.finished').at(-1).payload, 'notes'), false);
});

// Review 7ikna2 (#151): the runtime itself puts a throttled attempt's
// coolUntil on the attempt.finished event, not only the watch test's payload.
test('a throttled attempt\'s attempt.finished event carries its pool cool-off end', async (t) => {
  const f = fixture(t, {}, { v3: true });
  const core = { config: { depthLimit: 2 }, pools: {}, incumbents: {}, decisionLog: [] };
  let calls = 0;
  const dispatch = (options) => dispatchV2Action({
    ...options,
    pools: [connector('codex')],
    dependencies: {
      watchOnce: async (_pool, task, _targetDir, files) => {
        writeFileSync(files.taskFile, task);
        calls += 1;
        if (calls === 1) {
          return {
            ok: false, failureKind: 'throttle', throttleWaitMs: null, throttleRetrySamePool: true,
            usageLimit: { rule: 'transient', limit: 'throttle', until: null, line: 'Error: 429 Too Many Requests' },
            why: 'rate limited (transient): "Error: 429 Too Many Requests"', meta: { exitCode: 1, wallSec: 0.2 },
          };
        }
        writeFileSync(join(f.workspace, 'write.txt'), 'done\n');
        writeFileSync(files.outFile, 'done\n');
        return { ok: true, why: 'ok', meta: { exitCode: 0, wallSec: 1 } };
      },
      loadState: () => structuredClone(core),
      saveState: (_dir, next) => Object.assign(core, structuredClone(next)),
      now: () => Date.now(), uuid: () => 'session-fixed', sleep: async () => {}, random: () => 0,
    },
  });
  const run = await launch(f, { runId: 'wf-coolend-abcdef', steps: [stepV3()], dispatch });
  const finished = eventsOf(run.runDir, 'attempt.finished').map((event) => event.payload);
  const throttled = finished.find((payload) => payload.failureKind === 'throttle');
  assert.ok(throttled, 'a throttled attempt.finished was emitted');
  assert.equal(typeof throttled.coolUntil, 'string');
  assert.equal(Number.isNaN(Date.parse(throttled.coolUntil)), false);
  const stored = run.state.attempts.find((attempt) => attempt.failureKind === 'throttle');
  assert.equal(stored.coolUntil, throttled.coolUntil);
});
