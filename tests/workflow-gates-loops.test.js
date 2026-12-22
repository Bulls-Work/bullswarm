// Gates and loops in the kernel, wave B of 0.37.0 (design section 4): control
// nodes in the scheduler, gates that wait or pass by their `when`, loops that
// rerun their steps until their `until` holds, the waiting lifecycle, and
// `workflow continue`. Made-up names only.

import './home-guard.mjs';
import { WORKER_TEXT_NOTE } from '../src/workflow/worker-text.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createV2DurableState, createV2GoalDocument, validateV2DurableState } from '../src/workflow/v2-state.js';
import { applyV2PlannerResponse } from '../src/workflow/v2-planner.js';
import { runV2AutonomousWorkflow } from '../src/workflow/v2-runtime.js';
import { reopenV2RunForRetry } from '../src/workflow/run-control.js';
import { dispatchV2Action } from '../src/workflow/v2-dispatch.js';
import { readEvents } from '../src/workflow/events.js';
import { implicitV3Requirements } from '../src/workflow/program-v3.js';
import { scheduleV2Actions } from '../src/workflow/v2-scheduler.js';
import { runWorkflowWatch, watchSnapshot, watchTrouble } from '../src/workflow/watch-cli.js';
import {
  applyContinueOffline, controlWatchEvent, previousRoundBlock, readContinueIntents, renderControlEvent, requestContinue, schedulerView,
  waitingDocument, waitingOutcomeLines,
} from '../src/workflow/gates-loops.js';
import { acceptV2Step, rerunV2Step } from '../src/workflow/cli-step-verbs.js';
import { acquireKernelLease } from '../src/workflow/v2-process.js';
import { continueV2Run, waitV3Nodes } from '../src/workflow/cli-steps.js';
import { launchDetachedResume } from '../src/workflow/cli-launch.js';
import { deserializeV2DurableState, serializeV2DurableState } from '../src/workflow/v2-state.js';
import { v2V3Fixtures } from './fixtures/program-v3-fixtures.mjs';

const cli = resolve('bin/bullswarm.js');
const V3 = 'bullswarm.workflow.program.v3';
const types = (run) => readEvents(run.runDir).map((event) => event.type);
const eventsOf = (run, type) => readEvents(run.runDir).filter((event) => event.type === type);
const status = (run, id) => run.state.actions.find((action) => action.id === id)?.status;
const node = (run, id) => run.state.controlNodes.find((record) => record.id === id);

function v3Goal(cwd, goal = 'Deliver the acme brief') {
  return createV2GoalDocument({
    goal, cwd, requirements: implicitV3Requirements(goal),
    settings: { executionMode: 'program', workspaceMode: 'shared', scout: false, plannerMode: 'caller', concurrency: 2 },
  });
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'bullswarm-gates-loops-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, 'repo');
  const bullswarmDir = join(root, 'home');
  mkdirSync(workspace); mkdirSync(bullswarmDir);
  execFileSync('git', ['init', '-q', workspace]);
  writeFileSync(join(workspace, 'README.md'), 'acme\n');
  execFileSync('git', ['-C', workspace, 'add', '.']);
  execFileSync('git', ['-C', workspace, '-c', 'user.name=Acme Dev', '-c', 'user.email=dev@example.com', 'commit', '-qm', 'seed']);
  return { root, workspace, bullswarmDir, goalDocument: v3Goal(workspace) };
}

const response = (program) => ({
  schemaVersion: 'bullswarm.workflow.planner-response.v2', kind: 'program', summary: 'Gates and loops.', program,
});

const connector = (name) => ({
  name, lanes: ['analyze', 'build', 'chore'], enabled: true, spawn: { cmd: ['fake'] },
  modelSelection: { flag: '--model' },
  strategyAssignments: Object.fromEntries(['low', 'medium', 'high'].map((tier) => [tier, { pool: name, model: 'acme-model' }])),
});

// The real dispatch (its evidence checks run for real) with a fake worker.
// `script(actionId, turn, task)` returns {answer?, fail?, sleepMs?, write?}; `turn`
// counts that step's worker runs from 1.
function fakeDispatch(script = () => ({}), { seen = [] } = {}) {
  const core = { config: { depthLimit: 2 }, pools: {}, incumbents: {}, decisionLog: [] };
  const turns = new Map();
  return (options) => {
    seen.push({ actionId: options.action.id, evidenceAsCondition: options.evidenceAsCondition ?? false, task: options.taskText });
    return dispatchV2Action({
      ...options,
      pools: [connector('acme-pool')],
      dependencies: {
        watchOnce: async (_pool, task, targetDir, files, opts) => {
          const turn = (turns.get(options.action.id) ?? 0) + 1;
          turns.set(options.action.id, turn);
          const plan = script(options.action.id, turn, task) ?? {};
          if (plan.sleepMs) await new Promise((done) => setTimeout(done, plan.sleepMs));
          for (const [path, body] of Object.entries(plan.write ?? {})) writeFileSync(join(targetDir, path), body);
          writeFileSync(files.taskFile, task);
          const named = /to this file: (\S+)/.exec(task)?.[1] ?? null;
          if (named && plan.answer !== undefined) writeFileSync(named, JSON.stringify(plan.answer));
          writeFileSync(files.outFile, plan.reply ?? `done ${options.action.id} turn ${turn}`);
          if (plan.fail) return { ok: false, why: 'the acme worker crashed', failureKind: plan.fail, meta: { exitCode: 1, wallSec: 1 } };
          const checked = opts.outputValidator ? opts.outputValidator('') : { ok: true };
          const structured = { ok: checked.ok, errors: checked.errors ?? [], ...(checked.value !== undefined ? { value: checked.value } : {}) };
          return checked.ok
            ? { ok: true, why: 'structured output validated', structured, meta: { exitCode: 0, wallSec: 1 } }
            : { ok: false, why: `structured output invalid: ${structured.errors.join('; ')}`, failureKind: 'schema', structured, meta: { exitCode: 0, wallSec: 1 } };
        },
        loadState: () => structuredClone(core),
        saveState: (_dir, next) => Object.assign(core, structuredClone(next)),
        now: () => Date.now(),
        uuid: () => 'session-fixed',
      },
    });
  };
}

function launch(f, program, dispatch) {
  return runV2AutonomousWorkflow({
    bullswarmDir: f.bullswarmDir, goalDocument: f.goalDocument, pools: [], parentEnv: {},
    initialPlannerResponse: response(program),
    dependencies: { refreshPools: async () => null, dispatchV2Action: dispatch, controlPollMs: 20 },
  });
}

function resume(f, runId, dispatch) {
  return runV2AutonomousWorkflow({
    bullswarmDir: f.bullswarmDir, resumeRunId: runId, pools: [], parentEnv: {},
    dependencies: { refreshPools: async () => null, dispatchV2Action: dispatch, controlPollMs: 20 },
  });
}

// Continue a parked run the way the CLI does with no live kernel.
function continueOffline(run, nodeId, rounds = null) {
  const intent = requestContinue(run.runDir, { nodeId, rounds });
  const lease = acquireKernelLease(run.runDir);
  try {
    const state = deserializeV2DurableState(readFileSync(join(run.runDir, 'state.json'), 'utf8'));
    const outcome = applyContinueOffline(state, intent, { runDir: run.runDir, at: new Date().toISOString() });
    writeFileSync(join(run.runDir, 'state.json'), serializeV2DurableState(state));
    return { outcome, state };
  } finally { lease.release(); }
}

const passedAnswer = { type: 'object', required: ['passed'], properties: { passed: { type: 'boolean' } } };

const gateProgram = (gate = {}) => ({
  schemaVersion: V3,
  steps: [
    { id: 'draft', prompt: 'Draft the acme brief.' },
    { id: 'publish', dependsOn: ['approve'], prompt: 'Publish the acme brief.' },
  ],
  gates: [{ id: 'approve', dependsOn: ['draft'], note: 'Read the draft and decide', ...gate }],
});

const loopProgram = ({ maxRounds = 3, until = { step: 'check', field: 'passed' }, check = {} } = {}) => ({
  schemaVersion: V3,
  steps: [
    { id: 'fix', prompt: 'Fix the acme widget.' },
    { id: 'check', dependsOn: ['fix'], prompt: 'Check the acme widget.', answer: passedAnswer, ...check },
    { id: 'ship', dependsOn: ['polish'], prompt: 'Ship the acme widget.' },
  ],
  loops: [{ id: 'polish', steps: ['fix', 'check'], until, maxRounds }],
});

// --- the scheduler -------------------------------------------------------------

test('control nodes in the scheduler: passed counts as success, waiting and blocked hold, nodes are never listed', () => {
  const actions = [
    { id: 'draft', dependsOn: [], ownedFiles: [] },
    { id: 'publish', dependsOn: ['approve'], ownedFiles: [] },
    { id: 'approve', type: 'gate', dependsOn: ['draft'], ownedFiles: [] },
  ];
  const run = (states) => scheduleV2Actions(actions, states);
  let schedule = run({ draft: 'succeeded', publish: 'pending', approve: 'passed' });
  assert.deepEqual(schedule.selected, ['publish']);
  schedule = run({ draft: 'succeeded', publish: 'pending', approve: 'waiting' });
  assert.deepEqual([schedule.selected, schedule.waiting.map((entry) => entry.id), schedule.blocked], [[], ['publish'], []]);
  schedule = run({ draft: 'failed', publish: 'pending', approve: 'pending' });
  assert.deepEqual(schedule.blocked.map((entry) => entry.id), ['publish'], 'a pending gate behind a failure blocks its dependents');
  schedule = run({ draft: 'pending', publish: 'pending', approve: 'pending' });
  assert.deepEqual(schedule.selected, ['draft'], 'the gate itself is never selected, waiting or blocked');
  assert.equal([...schedule.ready, ...schedule.waiting.map((entry) => entry.id)].includes('approve'), false);
  schedule = run({ draft: 'succeeded', publish: 'pending', approve: 'blocked' });
  assert.deepEqual(schedule.blocked.map((entry) => entry.id), ['publish']);
});

test('the scheduler view of a v2 run is its own lists, untouched', () => {
  const f = v2V3Fixtures();
  const state = applyV2PlannerResponse(createV2DurableState(createV2GoalDocument(f.goal), { runId: 'wf-acme-000009', shortId: 'acme09' }), f.response);
  const view = schedulerView(state);
  assert.equal(view.actions, state.program.actions);
  assert.equal(view.states, state.actions);
});

// --- gates ---------------------------------------------------------------------

test('a gate: its dependency runs, the gate waits, the run parks as waiting; continue passes it and the run finishes', async (t) => {
  const f = fixture(t);
  const seen = [];
  const run = await launch(f, gateProgram(), fakeDispatch(() => ({}), { seen }));
  assert.equal(run.result, null);
  assert.deepEqual(run.waiting.map((entry) => [entry.id, entry.type, entry.note]), [['approve', 'gate', 'Read the draft and decide']]);
  assert.equal(run.state.lifecycle.status, 'waiting');
  assert.deepEqual(run.state.lifecycle.waitingFor.map((entry) => entry.id), ['approve']);
  assert.equal(status(run, 'draft'), 'succeeded');
  assert.equal(status(run, 'publish'), 'pending');
  assert.equal(node(run, 'approve').status, 'waiting');
  assert.deepEqual(seen.map((entry) => entry.actionId), ['draft'], 'nothing behind the gate ran');
  assert.ok(types(run).includes('gate.waiting'));
  assert.ok(types(run).includes('workflow.waiting'));
  assert.equal(existsSync(join(run.runDir, 'result.json')), false, 'a waiting run has no result');
  assert.equal(validateV2DurableState(run.state), true);

  // A resume with nothing to do parks again and dispatches nothing.
  const again = await resume(f, run.runId, fakeDispatch(() => ({}), { seen }));
  assert.deepEqual(again.waiting.map((entry) => entry.id), ['approve']);
  assert.deepEqual(seen.map((entry) => entry.actionId), ['draft']);

  const { outcome, state } = continueOffline(run, 'approve');
  assert.deepEqual(outcome, { applied: true, why: null });
  assert.equal(state.lifecycle.status, 'running');
  assert.equal(state.lifecycle.waitingFor, undefined);
  assert.ok(readContinueIntents(run.runDir)[0].appliedAt);
  const done = await resume(f, run.runId, fakeDispatch(() => ({}), { seen }));
  assert.equal(done.result.status, 'completed', done.result.reason);
  assert.deepEqual(seen.map((entry) => entry.actionId), ['draft', 'publish']);
  assert.equal(node(done, 'approve').status, 'passed');
  assert.equal(done.state.lifecycle.waitingFor, undefined);
  const passed = eventsOf(done, 'gate.passed');
  assert.equal(passed.at(-1).payload.reason, 'continued');
});

test('a gate whose `when` does not hold passes by itself; one whose `when` holds waits', async (t) => {
  const program = {
    schemaVersion: V3,
    steps: [
      { id: 'merge', prompt: 'Merge the acme labels.', answer: { type: 'object', required: ['hasUncertain'], properties: { hasUncertain: { type: 'boolean' } } } },
      { id: 'report', dependsOn: ['rule'], prompt: 'Report the acme labels.' },
    ],
    gates: [{ id: 'rule', dependsOn: ['merge'], when: { step: 'merge', field: 'hasUncertain' } }],
  };
  const f = fixture(t);
  const done = await launch(f, program, fakeDispatch((id) => (id === 'merge' ? { answer: { hasUncertain: false } } : {})));
  assert.equal(done.result.status, 'completed', done.result.reason);
  assert.equal(node(done, 'rule').status, 'passed');
  assert.equal(eventsOf(done, 'gate.passed')[0].payload.reason, 'when-false');
  assert.equal(eventsOf(done, 'gate.waiting').length, 0);

  const g = fixture(t);
  const parked = await launch(g, program, fakeDispatch((id) => (id === 'merge' ? { answer: { hasUncertain: true } } : {})));
  assert.deepEqual(parked.waiting.map((entry) => entry.id), ['rule']);
  assert.equal(status(parked, 'report'), 'pending');
});

test('a gate behind a failed step is blocked: its dependents are blocked and the run ends partial, never waiting', async (t) => {
  const f = fixture(t);
  const run = await launch(f, gateProgram(), fakeDispatch((id) => (id === 'draft' ? { fail: 'provider' } : {})));
  assert.equal(run.result.status, 'partial');
  assert.equal(status(run, 'draft'), 'failed');
  assert.equal(status(run, 'publish'), 'blocked');
  assert.equal(node(run, 'approve').status, 'blocked');
  assert.equal(eventsOf(run, 'gate.waiting').length, 0);
  assert.equal(run.state.lifecycle.waitingFor, undefined);
});

test('gate.waiting is emitted the moment the gate waits, while another branch still runs; the run parks after it', async (t) => {
  const f = fixture(t);
  const program = gateProgram();
  program.steps.push({ id: 'survey', prompt: 'Survey the initech archive.' });
  const run = await launch(f, program, fakeDispatch((id) => (id === 'survey' ? { sleepMs: 600 } : {})));
  assert.deepEqual(run.waiting.map((entry) => entry.id), ['approve']);
  const events = readEvents(run.runDir);
  const waitingAt = events.find((event) => event.type === 'gate.waiting').sequence;
  const surveyDone = events.find((event) => event.type === 'action.finished' && event.payload.actionId === 'survey').sequence;
  assert.ok(waitingAt < surveyDone, 'the gate waits before the other branch finishes');
  assert.equal(status(run, 'survey'), 'succeeded');
  // --until trouble wakes on it while the run is still running.
  assert.equal(watchTrouble({ type: 'gate.waiting' }), 'waiting');
  assert.equal(watchTrouble({ type: 'loop.out-of-rounds' }), 'waiting');
  const running = structuredClone(run.state);
  delete running.lifecycle.waitingFor;
  running.lifecycle.status = 'running';
  running.runner = { pid: process.pid, startedAt: new Date().toISOString(), lastHeartbeatAt: new Date().toISOString() };
  writeFileSync(join(run.runDir, 'state.json'), serializeV2DurableState(running));
  let text = '';
  const code = await runWorkflowWatch(f.bullswarmDir, run.shortId, {
    until: 'trouble', afterSequence: 0, intervalMs: 10, stale: false, output: { write: (chunk) => { text += chunk; } },
  });
  assert.equal(code, 0);
  assert.match(text, new RegExp(`gate approve waiting · Read the draft and decide · continue: bullswarm workflow continue ${run.shortId} approve`));
  assert.match(text, new RegExp(`next: bullswarm workflow watch ${run.shortId} --until trouble --after \\d+`));
  assert.doesNotMatch(text, /outcome: waiting/, 'woken by the event, not by the parked run');
});

test('a continue intent on disk is applied by the next kernel pass', async (t) => {
  const f = fixture(t);
  const run = await launch(f, gateProgram(), fakeDispatch());
  requestContinue(run.runDir, { nodeId: 'approve' });
  const done = await resume(f, run.runId, fakeDispatch());
  assert.equal(done.result.status, 'completed', done.result.reason);
  assert.equal(node(done, 'approve').status, 'passed');
  assert.ok(readContinueIntents(run.runDir)[0].appliedAt);
});

// --- loops ---------------------------------------------------------------------

test('a loop reruns its steps under the same ids until `until` holds, then its dependents run', async (t) => {
  const f = fixture(t);
  const seen = [];
  const run = await launch(f, loopProgram(), fakeDispatch((id, turn) => (id === 'check' ? { answer: { passed: turn >= 2 } } : {}), { seen }));
  assert.equal(run.result.status, 'completed', run.result.reason);
  assert.deepEqual(seen.map((entry) => entry.actionId), ['fix', 'check', 'fix', 'check', 'ship']);
  assert.deepEqual([node(run, 'polish').status, node(run, 'polish').round], ['passed', 2]);
  const check = run.state.actions.find((action) => action.id === 'check');
  assert.equal(check.attempts, 2);
  assert.equal(check.supersededAttempts, 1, 'round 1 is kept as a superseded attempt');
  assert.deepEqual(check.answer.value, { passed: true });
  assert.deepEqual(run.state.program.actions.map((action) => action.id), ['fix', 'check', 'ship'], 'no copied ids');
  assert.deepEqual(eventsOf(run, 'loop.round').map((event) => event.payload.round), [2]);
  assert.equal(eventsOf(run, 'loop.passed')[0].payload.round, 2);
  // Round 2's prompts carry the previous round.
  const round2Fix = seen[2].task;
  assert.match(round2Fix, /## Previous round \(loop polish, now round 2 of 3\)/);
  assert.ok(round2Fix.includes(`${WORKER_TEXT_NOTE}\n- `), 'the note stands above the previous round');
  assert.match(round2Fix, /check\.passed is true did not hold after round 1/);
  assert.match(round2Fix, /answer: \{"passed":false\}/);
  assert.doesNotMatch(seen[0].task, /Previous round/);
});

test('a loop out of rounds waits; continue --rounds gives it more; continue without --rounds passes it', async (t) => {
  const f = fixture(t);
  const never = fakeDispatch((id) => (id === 'check' ? { answer: { passed: false } } : {}));
  const run = await launch(f, loopProgram({ maxRounds: 2 }), never);
  assert.deepEqual(run.waiting.map((entry) => [entry.id, entry.type]), [['polish', 'loop']]);
  assert.match(run.waiting[0].note, /out of rounds \(2 of 2\)/);
  assert.equal(eventsOf(run, 'loop.out-of-rounds').length, 1);
  assert.equal(status(run, 'ship'), 'pending');
  assert.equal(run.state.actions.find((action) => action.id === 'check').attempts, 2);

  const more = continueOffline(run, 'polish', 1);
  assert.equal(more.outcome.applied, true);
  const record = more.state.controlNodes.find((entry) => entry.id === 'polish');
  assert.deepEqual([record.status, record.round, record.maxRounds], ['pending', 3, 3]);
  const third = await resume(f, run.runId, never);
  assert.deepEqual(third.waiting.map((entry) => entry.id), ['polish']);
  assert.equal(third.state.actions.find((action) => action.id === 'check').attempts, 3);

  continueOffline(third, 'polish');
  const done = await resume(f, run.runId, never);
  assert.equal(done.result.status, 'completed', done.result.reason);
  assert.equal(status(done, 'ship'), 'succeeded');
  assert.equal(node(done, 'polish').reason, 'continued');
});

test('a loop writer that changes no file in round 2 fails not-produced: round 1\'s work is not carried into it', async (t) => {
  const f = fixture(t);
  const program = {
    schemaVersion: V3,
    steps: [
      { id: 'draft', lane: 'build', files: ['brief.md'], prompt: 'Write the acme brief.md.' },
      { id: 'critique', dependsOn: ['draft'], prompt: 'Critique the acme brief.', answer: passedAnswer },
    ],
    loops: [{ id: 'polish', steps: ['draft', 'critique'], until: { step: 'critique', field: 'passed' }, maxRounds: 2 }],
  };
  // The writer writes brief.md in its first turn only; the critique never passes.
  const run = await launch(f, program, fakeDispatch((id, turn) => {
    if (id === 'critique') return { answer: { passed: false } };
    return turn === 1 ? { write: { 'brief.md': 'acme brief v1\n' } } : {};
  }));
  const drafts = run.state.attempts.filter((attempt) => attempt.actionId === 'draft');
  assert.equal(drafts[0].status, 'succeeded');
  const round2 = drafts.slice(1);
  assert.ok(round2.length >= 1, 'round 2 dispatched the writer');
  for (const attempt of round2) {
    assert.equal(attempt.failureKind, 'not-produced', `${attempt.id}: ${attempt.status} ${attempt.why}`);
    assert.equal(attempt.deliverable?.carried, undefined, 'round 1 is not carried into round 2');
  }
  assert.equal(status(run, 'draft'), 'failed');
  assert.equal(node(run, 'polish').status, 'blocked');
});

test('an evidence-form until: a failed check reads "checked, not passed" and the next round starts', async (t) => {
  const f = fixture(t);
  const counter = join(f.root, 'check-count.txt');
  const cmd = `"${process.execPath}" -e "const fs=require('fs');const p=${JSON.stringify(counter).replace(/"/g, '\\"')};const n=(fs.existsSync(p)?Number(fs.readFileSync(p,'utf8')):0)+1;fs.writeFileSync(p,String(n));console.log('round '+n);process.exit(n>=2?0:1)"`;
  const program = loopProgram({ until: { step: 'check', evidence: 'passed' }, check: { answer: undefined, evidence: [{ type: 'command', cmd }] } });
  delete program.steps[1].answer;
  const seen = [];
  const run = await launch(f, program, fakeDispatch(() => ({}), { seen }));
  assert.equal(run.result.status, 'completed', run.result.reason);
  assert.deepEqual(seen.map((entry) => [entry.actionId, entry.evidenceAsCondition]), [
    ['fix', false], ['check', true], ['fix', false], ['check', true], ['ship', false],
  ]);
  const checks = run.state.attempts.filter((attempt) => attempt.actionId === 'check');
  assert.deepEqual(checks.map((attempt) => attempt.status), ['succeeded', 'succeeded']);
  assert.equal(checks[0].evidenceResults[0].status, 'failed');
  assert.ok((checks[0].notes ?? []).some((note) => note.kind === 'checked-not-passed'), 'round 1 is recorded checked, not passed');
  assert.equal(checks[0].failureKind, null);
  assert.equal(checks[1].evidenceResults[0].status, 'passed');
  assert.equal(checks.filter((attempt) => attempt.retryOf).length, 0, 'the failed check is not retried as a failure');
  assert.match(seen[2].task, /evidence command `.*`: failed/);
  assert.equal(node(run, 'polish').status, 'passed');
});

test('any other failure in a loop step fails it after its retry, and the loop is blocked', async (t) => {
  const f = fixture(t);
  const run = await launch(f, loopProgram(), fakeDispatch((id) => (id === 'fix' ? { fail: 'provider' } : {})));
  assert.equal(run.result.status, 'partial');
  assert.equal(status(run, 'fix'), 'failed');
  assert.equal(status(run, 'check'), 'blocked');
  assert.equal(status(run, 'ship'), 'blocked');
  assert.equal(node(run, 'polish').status, 'blocked');
  assert.equal(eventsOf(run, 'loop.blocked').length, 1);
});

test('previousRoundBlock is null outside a loop and in round 1', () => {
  const state = { program: { schemaVersion: V3, actions: [], control: { gates: [], loops: [] } }, actions: [], attempts: [] };
  assert.equal(previousRoundBlock(state, { id: 'fix' }), null);
});

// --- continue ----------------------------------------------------------------

test('workflow continue refuses what it cannot move, and applies a waiting node offline, then relaunches', async (t) => {
  const f = fixture(t);
  const run = await launch(f, gateProgram(), fakeDispatch());
  const env = { ...process.env, BULLSWARM_HOME: f.bullswarmDir };
  delete env.BULLSWARM_DEPTH;
  const call = (...args) => spawnSync(process.execPath, [cli, 'workflow', 'continue', ...args], { encoding: 'utf8', env });
  const token = run.shortId;
  let out = call(token, 'nowhere');
  assert.equal(out.status, 1, out.stdout + out.stderr);
  assert.match(out.stderr, /no gate or loop nowhere \(it has gate approve\)/);
  out = call(token, 'approve', '--rounds', '2');
  assert.equal(out.status, 2);
  assert.match(out.stderr, /--rounds applies to a loop; approve is a gate/);
  out = call(token, 'approve', '--rounds', '9');
  assert.equal(out.status, 2);
  assert.match(out.stderr, /--rounds must be a whole number from 1 to 5/);
  out = call(token);
  assert.equal(out.status, 2);
  assert.match(out.stderr, /usage: bullswarm workflow continue/);
  assert.equal(readContinueIntents(run.runDir).length, 0, 'a refusal writes no intent');

  const relaunched = [];
  const result = await continueV2Run({
    bullswarmDir: f.bullswarmDir, token, nodeId: 'approve', waitMs: 0,
    relaunch: async (runId) => { relaunched.push(runId); return { action: 'goal-resumed', runId }; },
  });
  assert.equal(result.code, 0);
  assert.equal(result.status, 'applied');
  assert.equal(result.appliedBy, 'offline');
  assert.deepEqual(relaunched, [run.runId]);
  const state = JSON.parse(readFileSync(join(run.runDir, 'state.json'), 'utf8'));
  assert.equal(state.lifecycle.status, 'running');
  assert.equal(state.controlNodes.find((record) => record.id === 'approve').status, 'passed');
  out = call(token, 'approve');
  assert.equal(out.status, 1);
  assert.match(out.stderr, /gate approve is passed; only a waiting gate or an out-of-rounds loop can be continued/);
});

test('a parked run can be cancelled (finalized at once) or paused (it parks again on resume)', async (t) => {
  const f = fixture(t);
  const env = { ...process.env, BULLSWARM_HOME: f.bullswarmDir };
  delete env.BULLSWARM_DEPTH;
  const call = (...args) => spawnSync(process.execPath, [cli, 'workflow', ...args], { encoding: 'utf8', env });
  const paused = await launch(f, gateProgram(), fakeDispatch());
  let out = call('pause', paused.shortId, '--json');
  assert.equal(out.status, 0, out.stdout + out.stderr);
  let state = JSON.parse(readFileSync(join(paused.runDir, 'state.json'), 'utf8'));
  assert.deepEqual([state.lifecycle.status, state.lifecycle.waitingFor], ['paused', undefined]);
  // Watch hands a paused v3 run the supported recipe: resume, adding steps
  // first if needed; never the removed plan export.
  out = call('watch', paused.shortId);
  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.match(out.stdout, /outcome: paused/);
  assert.match(out.stdout, new RegExp(`next: bullswarm workflow resume ${paused.shortId} \\(add steps first with bullswarm workflow add ${paused.shortId} --steps <file\\.json>\\)`));
  assert.doesNotMatch(out.stdout, /plan export|plan revise/);
  rmSync(join(paused.runDir, 'pause.json'));
  const again = await resume(f, paused.runId, fakeDispatch());
  assert.deepEqual(again.waiting.map((entry) => entry.id), ['approve']);

  const cancelled = await launch(f, gateProgram(), fakeDispatch());
  out = call('cancel', cancelled.shortId, '--json');
  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.equal(JSON.parse(out.stdout).finalized, true);
  state = JSON.parse(readFileSync(join(cancelled.runDir, 'state.json'), 'utf8'));
  assert.equal(state.lifecycle.status, 'cancelled');
  assert.equal(state.lifecycle.waitingFor, undefined);
  assert.equal(state.actions.find((action) => action.id === 'publish').status, 'cancelled');
});

test('workflow continue refuses a run whose goal cwd is gone, before it passes anything', async (t) => {
  const f = fixture(t);
  const run = await launch(f, gateProgram(), fakeDispatch());
  rmSync(f.workspace, { recursive: true, force: true });
  const relaunched = [];
  const result = await continueV2Run({
    bullswarmDir: f.bullswarmDir, token: run.shortId, nodeId: 'approve', waitMs: 0,
    relaunch: async (runId) => { relaunched.push(runId); return { action: 'goal-resumed', runId }; },
  });
  assert.equal(result.code, 1);
  assert.equal(result.status, 'refused');
  assert.match(result.why, /goal cwd is not an existing directory: .*; nothing was continued/);
  assert.deepEqual(relaunched, []);
  assert.equal(readContinueIntents(run.runDir).length, 0, 'the refusal writes no intent');
  const state = JSON.parse(readFileSync(join(run.runDir, 'state.json'), 'utf8'));
  assert.equal(state.lifecycle.status, 'waiting');
  assert.equal(state.controlNodes.find((record) => record.id === 'approve').status, 'waiting');
});

test('a continue whose kernel does not relaunch exits 1 and says so', async (t) => {
  const f = fixture(t);
  const run = await launch(f, gateProgram(), fakeDispatch());
  const result = await continueV2Run({
    bullswarmDir: f.bullswarmDir, token: run.shortId, nodeId: 'approve', waitMs: 0,
    relaunch: async () => { throw new Error('spawn acme ENOENT'); },
  });
  assert.equal(result.code, 1);
  assert.equal(result.status, 'applied');
  assert.match(result.why, /continue applied but the kernel did not relaunch: spawn acme ENOENT/);
});

test('cancel finalizes a v3 run whose kernel died, even with its goal cwd gone', async (t) => {
  const f = fixture(t);
  const run = await launch(f, gateProgram(), fakeDispatch());
  // The gate passed offline, then the kernel relaunch failed: running, no kernel.
  await continueV2Run({ bullswarmDir: f.bullswarmDir, token: run.shortId, nodeId: 'approve', waitMs: 0, relaunch: async () => { throw new Error('spawn acme ENOENT'); } });
  const statePath = join(run.runDir, 'state.json');
  const gone = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  const dead = JSON.parse(readFileSync(statePath, 'utf8'));
  assert.equal(dead.lifecycle.status, 'running');
  dead.runner = { ...(dead.runner ?? {}), pid: Number(gone.stdout), lastHeartbeatAt: new Date().toISOString() };
  writeFileSync(statePath, `${JSON.stringify(dead, null, 2)}\n`);
  rmSync(f.workspace, { recursive: true, force: true });
  const env = { ...process.env, BULLSWARM_HOME: f.bullswarmDir };
  delete env.BULLSWARM_DEPTH;
  const out = spawnSync(process.execPath, [cli, 'workflow', 'cancel', run.shortId, '--json'], { encoding: 'utf8', env });
  assert.equal(out.status, 0, out.stdout + out.stderr);
  const payload = JSON.parse(out.stdout);
  assert.deepEqual([payload.finalized, payload.status], [true, 'cancelled']);
  assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).lifecycle.status, 'cancelled');
  assert.equal(JSON.parse(readFileSync(join(run.runDir, 'result.json'), 'utf8')).status, 'cancelled');
});

test('cancel leaves a live v3 kernel to stop itself, even one silent past its heartbeat', async (t) => {
  const f = fixture(t);
  const run = await launch(f, gateProgram(), fakeDispatch());
  await continueV2Run({ bullswarmDir: f.bullswarmDir, token: run.shortId, nodeId: 'approve', waitMs: 0, relaunch: async () => null });
  const statePath = join(run.runDir, 'state.json');
  const live = JSON.parse(readFileSync(statePath, 'utf8'));
  // This test process stands in for the live kernel and holds its lease. Its
  // heartbeat is stale, so the liveness check alone would call it stopped.
  live.runner = { ...(live.runner ?? {}), pid: process.pid, lastHeartbeatAt: new Date(Date.now() - 10 * 60_000).toISOString() };
  writeFileSync(statePath, `${JSON.stringify(live, null, 2)}\n`);
  const lease = acquireKernelLease(run.runDir);
  t.after(() => lease.release());
  const env = { ...process.env, BULLSWARM_HOME: f.bullswarmDir };
  delete env.BULLSWARM_DEPTH;
  const out = spawnSync(process.execPath, [cli, 'workflow', 'cancel', run.shortId, '--json'], { encoding: 'utf8', env });
  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.equal(JSON.parse(out.stdout).finalized, false);
  assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).lifecycle.status, 'running', 'the live kernel records the cancellation itself');
});

test('a relaunch whose kernel cannot spawn is reported, never returned as a launch', async (t) => {
  const f = fixture(t);
  const run = await launch(f, gateProgram(), fakeDispatch());
  const home = process.env.BULLSWARM_HOME;
  process.env.BULLSWARM_HOME = f.bullswarmDir;
  t.after(() => { if (home === undefined) delete process.env.BULLSWARM_HOME; else process.env.BULLSWARM_HOME = home; });
  const doc = JSON.parse(readFileSync(join(run.runDir, 'goal.json'), 'utf8'));
  doc.intent.cwd = join(f.root, 'gone');
  await assert.rejects(launchDetachedResume(doc, run.runId, {}), /could not launch the detached kernel for wf-\S+: spawn \S+ ENOENT/);
});

test('resume reports a relaunched kernel that exits before it takes over the run', async (t) => {
  const f = fixture(t);
  const run = await launch(f, gateProgram(), fakeDispatch());
  await continueV2Run({ bullswarmDir: f.bullswarmDir, token: run.shortId, nodeId: 'approve', waitMs: 0, relaunch: async () => null });
  const statePath = join(run.runDir, 'state.json');
  const live = JSON.parse(readFileSync(statePath, 'utf8'));
  // This test process stands in for a live kernel and holds the lease, so the
  // kernel resume relaunches stops at once.
  live.runner = { ...(live.runner ?? {}), pid: process.pid, lastHeartbeatAt: new Date().toISOString() };
  writeFileSync(statePath, `${JSON.stringify(live, null, 2)}\n`);
  const lease = acquireKernelLease(run.runDir);
  t.after(() => lease.release());
  const env = { ...process.env, BULLSWARM_HOME: f.bullswarmDir };
  delete env.BULLSWARM_DEPTH;
  const out = spawnSync(process.execPath, [cli, 'workflow', 'resume', run.shortId], { encoding: 'utf8', env, timeout: 60_000 });
  assert.equal(out.status, 1, out.stdout + out.stderr);
  assert.match(out.stderr, /the kernel relaunched for wf-\S+ exited before it took over the run: .*active kernel/);
  assert.doesNotMatch(out.stdout, /resumed independently/);
});

test('step rerun and step accept refuse a run whose goal cwd is gone, before they write anything', async (t) => {
  const f = fixture(t);
  const run = await launch(f, gateProgram(), fakeDispatch((id) => (id === 'draft' ? { fail: 'provider' } : {})));
  assert.equal(status(run, 'draft'), 'failed');
  const statePath = join(run.runDir, 'state.json');
  const before = JSON.parse(readFileSync(statePath, 'utf8'));
  rmSync(f.workspace, { recursive: true, force: true });
  const relaunched = [];
  const relaunch = async (runId) => { relaunched.push(runId); return null; };
  const rerun = await rerunV2Step({ bullswarmDir: f.bullswarmDir, token: run.shortId, stepId: 'draft', waitMs: 0, relaunch });
  assert.equal(rerun.code, 1, JSON.stringify(rerun));
  assert.match(rerun.why, /goal cwd is not an existing directory: .*; nothing was rerun/);
  const accepted = await acceptV2Step({ bullswarmDir: f.bullswarmDir, token: run.shortId, stepId: 'draft', reason: 'acme accepts the draft', waitMs: 0, relaunch });
  assert.equal(accepted.code, 1, JSON.stringify(accepted));
  assert.match(accepted.why, /goal cwd is not an existing directory: .*; nothing was accepted/);
  assert.deepEqual(relaunched, []);
  const after = JSON.parse(readFileSync(statePath, 'utf8'));
  assert.deepEqual([after.program.revision, after.lifecycle.status], [before.program.revision, before.lifecycle.status]);
});

// --- the caller's surfaces ------------------------------------------------------

test('watch ends on a waiting run with the continue command, in every mode', async (t) => {
  const f = fixture(t);
  const run = await launch(f, gateProgram(), fakeDispatch());
  const snapshot = watchSnapshot(run.runDir, run.state);
  assert.deepEqual(snapshot.waiting.map((entry) => entry.id), ['approve']);
  for (const opts of [{}, { until: 'trouble' }, { until: 'outcome' }, { next: true }, { classic: true }]) {
    let text = '';
    const code = await runWorkflowWatch(f.bullswarmDir, run.shortId, { ...opts, intervalMs: 10, stale: false, output: { write: (chunk) => { text += chunk; } } });
    assert.equal(code, 0, JSON.stringify(opts));
    assert.match(text, /outcome: waiting/, JSON.stringify(opts));
    assert.match(text, new RegExp(`next: bullswarm workflow continue ${run.shortId} approve`), JSON.stringify(opts));
  }
  let jsonl = '';
  await runWorkflowWatch(f.bullswarmDir, run.shortId, { jsonl: true, intervalMs: 10, stale: false, output: { write: (chunk) => { jsonl += chunk; } } });
  const last = JSON.parse(jsonl.trim().split('\n').at(-1));
  assert.equal(last.type, 'waiting');
  assert.deepEqual(last.waitingFor.map((entry) => entry.id), ['approve']);
});

test('a v2 watch snapshot carries no waiting key', () => {
  const f = v2V3Fixtures();
  const state = applyV2PlannerResponse(createV2DurableState(createV2GoalDocument(f.goal), { runId: 'wf-acme-000010', shortId: 'acme10' }), f.response);
  assert.equal(Object.hasOwn(watchSnapshot('/tmp/acme-nowhere', state), 'waiting'), false);
});

test('runs result on a waiting run prints the waiting nodes and the continue command, and exits 0', async (t) => {
  const f = fixture(t);
  const run = await launch(f, gateProgram(), fakeDispatch());
  const env = { ...process.env, BULLSWARM_HOME: f.bullswarmDir };
  delete env.BULLSWARM_DEPTH;
  const human = spawnSync(process.execPath, [cli, 'workflow', 'runs', 'result', run.shortId], { encoding: 'utf8', env });
  assert.equal(human.status, 0, human.stdout + human.stderr);
  assert.match(human.stdout, /outcome: waiting/);
  assert.match(human.stdout, /waiting: gate approve · Read the draft and decide/);
  assert.match(human.stdout, new RegExp(`next: bullswarm workflow continue ${run.shortId} approve`));
  const json = spawnSync(process.execPath, [cli, 'workflow', 'runs', 'result', run.shortId, '--json'], { encoding: 'utf8', env });
  assert.equal(json.status, 0, json.stdout + json.stderr);
  assert.equal(JSON.parse(json.stdout).status, 'waiting');
});

test('the stored control nodes validate; unknown ids and v2 programs are refused', async (t) => {
  const f = fixture(t);
  const run = await launch(f, gateProgram(), fakeDispatch());
  assert.equal(validateV2DurableState(run.state), true);
  const refused = (mutate, pattern) => {
    const copy = structuredClone(run.state);
    mutate(copy);
    assert.throws(() => validateV2DurableState(copy), pattern);
  };
  refused((s) => { s.controlNodes[0].id = 'nowhere'; }, /controlNodes\[0\]\.id must name a gate or loop/);
  refused((s) => { s.controlNodes[0].status = 'running'; }, /controlNodes\[0\]\.status must be pending\|waiting\|passed\|blocked/);
  refused((s) => { s.controlNodes[0].extra = 1; }, /controlNodes\[0\]\.extra is not allowed/);
  const v2 = v2V3Fixtures();
  const v2State = applyV2PlannerResponse(createV2DurableState(createV2GoalDocument(v2.goal), { runId: 'wf-acme-000011', shortId: 'acme11' }), v2.response);
  v2State.controlNodes = [];
  assert.throws(() => validateV2DurableState(v2State), /state\.controlNodes needs a v3 program/);
});

test('workflow goal --foreground launches a program with a gate, parks it and prints the continue command', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'bullswarm-gates-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const workspace = join(root, 'acme');
  mkdirSync(join(home, 'connectors'), { recursive: true });
  mkdirSync(workspace);
  const echo = JSON.parse(readFileSync(new URL('../src/providers/echo/connector.json', import.meta.url), 'utf8'));
  writeFileSync(join(home, 'connectors', 'echo.json'), JSON.stringify(echo));
  writeFileSync(join(home, 'state.json'), JSON.stringify({ version: 1, pools: { echo: { enabled: true } }, incumbents: {}, decisionLog: [], config: { depthLimit: 2 } }));
  execFileSync('git', ['init', '-q', workspace]);
  writeFileSync(join(workspace, 'README.md'), 'acme\n');
  execFileSync('git', ['-C', workspace, 'add', '.']);
  execFileSync('git', ['-C', workspace, '-c', 'user.name=Acme Dev', '-c', 'user.email=dev@example.com', 'commit', '-qm', 'seed']);
  const plan = join(root, 'plan.json');
  writeFileSync(plan, JSON.stringify(gateProgram()));
  const env = { ...process.env, BULLSWARM_HOME: home, BULLSWARM_DEPTH: '0', BULLSWARM_NO_PACKAGED_PROVIDERS: '1' };
  const goal = spawnSync(process.execPath, [cli, 'workflow', 'goal', 'Deliver the acme brief', '--cwd', workspace, '--program', plan, '--foreground'], { encoding: 'utf8', env, cwd: workspace, timeout: 60_000 });
  assert.equal(goal.status, 0, goal.stdout + goal.stderr);
  assert.doesNotMatch(goal.stdout + goal.stderr, /next build/);
  assert.match(goal.stdout, /outcome: waiting/);
  assert.match(goal.stdout, /waiting: gate approve · Read the draft and decide/);
  assert.match(goal.stdout, /next: bullswarm workflow continue \S+ approve/);
  // --json (what the detached kernel prints): the waiting document.
  const second = spawnSync(process.execPath, [cli, 'workflow', 'goal', 'Deliver the initech brief', '--cwd', workspace, '--program', plan, '--foreground', '--json'], { encoding: 'utf8', env, cwd: workspace, timeout: 60_000 });
  assert.equal(second.status, 0, second.stdout + second.stderr);
  const document = JSON.parse(second.stdout);
  assert.equal(document.action, 'workflow-waiting');
  assert.equal(document.status, 'waiting');
  assert.deepEqual(document.waitingFor.map((entry) => [entry.id, entry.type, entry.note]), [['approve', 'gate', 'Read the draft and decide']]);
  assert.deepEqual(document.next, [`bullswarm workflow continue ${document.shortId} approve`]);
});

// --- recovering a failed step before a gate or loop --------------------------------
// A step behind a gate or loop runs once the caller recovers the failed step
// before it, by step rerun, step accept or workflow resume.

const draftFails = () => fakeDispatch((id, turn) => (id === 'draft' && turn <= 2 ? { fail: 'provider' } : {}));
const fixFails = () => fakeDispatch((id, turn) => (id === 'fix' && turn <= 2 ? { fail: 'provider' } : id === 'check' ? { answer: { passed: true } } : {}));
const checkPasses = () => fakeDispatch((id) => (id === 'check' ? { answer: { passed: true } } : {}));

async function recoverStep(f, run, how, stepId) {
  if (how === 'rerun') {
    const done = await rerunV2Step({ bullswarmDir: f.bullswarmDir, token: run.runId, stepId, waitMs: 0 });
    assert.equal(done.status, 'applied', JSON.stringify(done));
    return done.changes.invalidated;
  }
  if (how === 'accept') {
    const done = await acceptV2Step({ bullswarmDir: f.bullswarmDir, token: run.runId, stepId, reason: 'the acme draft is fine as it is', waitMs: 0 });
    assert.equal(done.status, 'applied', JSON.stringify(done));
    return done.changes.invalidated;
  }
  const reopened = reopenV2RunForRetry({ bullswarmDir: f.bullswarmDir, runId: run.runId });
  assert.equal(reopened.status, 'reopened');
  return reopened.requeued.filter((id) => id !== stepId);
}

for (const how of ['rerun', 'accept', 'resume']) {
  test(`a gate: ${how} of its failed dependency lets the step behind the gate run`, async (t) => {
    const f = fixture(t);
    const run = await launch(f, gateProgram(), draftFails());
    assert.equal(run.result.status, 'partial');
    assert.equal(status(run, 'publish'), 'blocked');
    assert.equal(node(run, 'approve').status, 'blocked');
    assert.deepEqual(await recoverStep(f, run, how, 'draft'), ['publish']);
    const parked = await resume(f, run.runId, fakeDispatch());
    assert.deepEqual(parked.waiting?.map((entry) => entry.id), ['approve'], parked.result?.reason);
    assert.equal(status(parked, 'draft'), 'succeeded');
    assert.equal(status(parked, 'publish'), 'pending');
    continueOffline(parked, 'approve');
    const done = await resume(f, run.runId, fakeDispatch());
    assert.equal(done.result.status, 'completed', done.result.reason);
    assert.equal(status(done, 'publish'), 'succeeded');
    assert.equal(node(done, 'approve').status, 'passed');
  });

  test(`a loop: ${how} of its failed body step lets the step behind the loop run`, async (t) => {
    const f = fixture(t);
    const run = await launch(f, loopProgram(), fixFails());
    assert.equal(run.result.status, 'partial');
    assert.equal(status(run, 'ship'), 'blocked');
    assert.equal(node(run, 'polish').status, 'blocked');
    assert.deepEqual(await recoverStep(f, run, how, 'fix'), ['check', 'ship']);
    const done = await resume(f, run.runId, checkPasses());
    assert.equal(done.result.status, 'completed', done.result.reason);
    assert.equal(status(done, 'check'), 'succeeded');
    assert.equal(status(done, 'ship'), 'succeeded');
    assert.equal(node(done, 'polish').status, 'passed');
  });
}

test('a rerun before a gate that already passed leaves the steps behind it as they are', async (t) => {
  const f = fixture(t);
  const run = await launch(f, gateProgram(), fakeDispatch());
  continueOffline(run, 'approve');
  const done = await resume(f, run.runId, fakeDispatch());
  assert.equal(done.result.status, 'completed', done.result.reason);
  const rerun = await rerunV2Step({ bullswarmDir: f.bullswarmDir, token: run.runId, stepId: 'draft', waitMs: 0 });
  assert.equal(rerun.status, 'applied', JSON.stringify(rerun));
  assert.deepEqual(rerun.changes.invalidated, []);
});

// --- a parked run with a failed step ------------------------------------------------

const siblingProgram = () => {
  const program = gateProgram();
  program.steps.push({ id: 'survey', prompt: 'Survey the initech archive.' });
  program.steps.push({ id: 'tally', dependsOn: ['survey'], prompt: 'Tally the initech archive.' });
  return program;
};

test('a run parked at a gate while a sibling step failed names the failure and how to recover it', async (t) => {
  const f = fixture(t);
  const run = await launch(f, siblingProgram(), fakeDispatch((id) => (id === 'survey' ? { fail: 'provider' } : {})));
  assert.deepEqual(run.waiting?.map((entry) => entry.id), ['approve']);
  assert.equal(status(run, 'survey'), 'failed');
  assert.equal(status(run, 'tally'), 'blocked');
  const token = run.shortId;
  const rerunLine = `bullswarm workflow step rerun ${token} survey`;
  const acceptLine = `bullswarm workflow step accept ${token} survey --reason "…"`;
  const env = { ...process.env, BULLSWARM_HOME: f.bullswarmDir };
  delete env.BULLSWARM_DEPTH;

  const human = spawnSync(process.execPath, [cli, 'workflow', 'runs', 'result', token], { encoding: 'utf8', env });
  assert.equal(human.status, 0, human.stdout + human.stderr);
  assert.match(human.stdout, /waiting: gate approve · Read the draft and decide/);
  assert.match(human.stdout, /failed: step survey · /);
  assert.match(human.stdout, /blocked: step tally · /);
  assert.ok(human.stdout.includes(rerunLine), human.stdout);
  assert.ok(human.stdout.includes(acceptLine), human.stdout);

  const json = spawnSync(process.execPath, [cli, 'workflow', 'runs', 'result', token, '--json'], { encoding: 'utf8', env });
  assert.equal(json.status, 0, json.stdout + json.stderr);
  const document = JSON.parse(json.stdout);
  assert.equal(document.status, 'waiting');
  assert.deepEqual(document.failed.map((entry) => [entry.id, entry.status]), [['survey', 'failed'], ['tally', 'blocked']]);
  assert.ok(document.next.includes(`bullswarm workflow continue ${token} approve`));
  assert.ok(document.next.includes(rerunLine), JSON.stringify(document.next));
  assert.ok(document.next.includes(acceptLine), JSON.stringify(document.next));

  const shown = spawnSync(process.execPath, [cli, 'workflow', 'runs', 'show', token], { encoding: 'utf8', env });
  assert.equal(shown.status, 0, shown.stdout + shown.stderr);
  assert.match(shown.stdout, /# failed: step survey · /);

  let text = '';
  await runWorkflowWatch(f.bullswarmDir, token, { intervalMs: 10, stale: false, output: { write: (chunk) => { text += chunk; } } });
  assert.match(text, /failed: step survey · /);
  assert.ok(text.includes(rerunLine), text);
  let jsonl = '';
  await runWorkflowWatch(f.bullswarmDir, token, { jsonl: true, intervalMs: 10, stale: false, output: { write: (chunk) => { jsonl += chunk; } } });
  const last = JSON.parse(jsonl.trim().split('\n').at(-1));
  assert.equal(last.type, 'waiting');
  assert.deepEqual(last.failed.map((entry) => entry.id), ['survey', 'tally']);
  assert.ok(last.next.includes(rerunLine), JSON.stringify(last.next));
});

test('a parked run with no failed step prints and documents exactly what it did before', () => {
  const waitingFor = [{ id: 'approve', type: 'gate', since: null, note: 'Read the draft and decide' }];
  assert.deepEqual(waitingOutcomeLines('acme01', waitingFor), [
    'outcome: waiting', 'waiting: gate approve · Read the draft and decide', 'next: bullswarm workflow continue acme01 approve',
  ]);
  assert.deepEqual(Object.keys(waitingDocument({ runId: 'wf-acme', shortId: 'acme01', waitingFor })), ['action', 'runId', 'shortId', 'status', 'waitingFor', 'next']);
});

// --- a wake-up carries the loops that finished since the last one -----------

const loopThenGate = () => {
  const program = loopProgram();
  program.steps = program.steps.filter((step) => step.id !== 'ship');
  program.steps.push({ id: 'ship', dependsOn: ['approve'], prompt: 'Ship the acme widget.' });
  program.gates = [{ id: 'approve', dependsOn: ['polish'], note: 'Read the check and decide' }];
  return program;
};

// The parked run as a live one, so a watch wakes on the gate event itself.
function asRunning(run) {
  const running = structuredClone(run.state);
  delete running.lifecycle.waitingFor;
  running.lifecycle.status = 'running';
  running.runner = { pid: process.pid, startedAt: new Date().toISOString(), lastHeartbeatAt: new Date().toISOString() };
  writeFileSync(join(run.runDir, 'state.json'), serializeV2DurableState(running));
}

async function watchText(f, run, opts) {
  let text = '';
  const code = await runWorkflowWatch(f.bullswarmDir, run.shortId, {
    intervalMs: 10, stale: false, ...opts, output: { write: (chunk) => { text += chunk; } },
  });
  return { code, text };
}

test('--until trouble woken at a gate also prints each loop that finished since the last wake: name, verdict, round of max', async (t) => {
  const f = fixture(t);
  const run = await launch(f, loopThenGate(), fakeDispatch((id, turn) => (id === 'check' ? { answer: { passed: turn >= 2 } } : {})));
  assert.deepEqual(run.waiting.map((entry) => entry.id), ['approve']);
  asRunning(run);
  const { code, text } = await watchText(f, run, { until: 'trouble', afterSequence: 0 });
  assert.equal(code, 0);
  const lines = text.trim().split('\n');
  const loopAt = lines.findIndex((line) => /✓ loop polish passed in round 2 of 3/.test(line));
  const gateAt = lines.findIndex((line) => /gate approve waiting/.test(line));
  assert.ok(loopAt >= 0, text);
  assert.ok(gateAt > loopAt, `the loop line comes before the gate line\n${text}`);
  assert.equal(lines.filter((line) => /loop polish/.test(line)).length, 1, 'one line per finished loop; its rounds are not wake-ups');
  assert.match(lines.at(-1), new RegExp(`next: bullswarm workflow watch ${run.shortId} --until trouble --after \\d+`));

  // Since the last wake: a watch resumed after the loop finished does not repeat it.
  const passedAt = eventsOf(run, 'loop.passed')[0].sequence;
  const later = await watchText(f, run, { until: 'trouble', afterSequence: passedAt });
  assert.doesNotMatch(later.text, /loop polish/);
  assert.match(later.text, /gate approve waiting/);

  // The same line in --jsonl, and --until outcome keeps it too.
  const jsonl = await watchText(f, run, { until: 'trouble', afterSequence: 0, jsonl: true });
  const loopLine = jsonl.text.trim().split('\n').map((line) => JSON.parse(line)).find((line) => line.type === 'loop.passed');
  assert.deepEqual([loopLine.loopId, loopLine.round, loopLine.of], ['polish', 2, 3]);
});

test('a blocked loop names its round of max, in the event and on the wake line', async (t) => {
  const f = fixture(t);
  const run = await launch(f, loopThenGate(), fakeDispatch((id) => (id === 'fix' ? { fail: 'provider' } : {})));
  const blocked = eventsOf(run, 'loop.blocked')[0].payload;
  assert.deepEqual([blocked.loopId, blocked.round, blocked.of], ['polish', 1, 3]);
  const { text } = await watchText(f, run, { until: 'trouble', afterSequence: 0 });
  assert.match(text, /loop polish blocked in round 1 of 3 · fix failed/);
});

test('workflow wait on a gate names each loop before it with its verdict and round of max', async (t) => {
  const f = fixture(t);
  const run = await launch(f, loopThenGate(), fakeDispatch((id, turn) => (id === 'check' ? { answer: { passed: turn >= 2 } } : {})));
  const result = await waitV3Nodes({ bullswarmDir: f.bullswarmDir, token: run.shortId, ids: ['approve'], pollMs: 10 });
  assert.deepEqual([result.code, result.status], [0, 'settled']);
  assert.deepEqual(result.loops.map((loop) => [loop.id, loop.status, loop.round, loop.maxRounds]), [['polish', 'passed', 2, 3]]);
  const env = { ...process.env, BULLSWARM_HOME: f.bullswarmDir };
  delete env.BULLSWARM_DEPTH;
  const human = spawnSync(process.execPath, [cli, 'workflow', 'wait', run.shortId, 'approve'], { encoding: 'utf8', env });
  assert.equal(human.status, 0, human.stdout + human.stderr);
  const lines = human.stdout.trim().split('\n');
  assert.match(lines[0], /^✓ loop polish passed · round 2 of 3$/);
  assert.match(lines[1], /gate approve waiting/);
  // A named loop is not listed twice, and a step behind nothing lists none.
  const named = await waitV3Nodes({ bullswarmDir: f.bullswarmDir, token: run.shortId, ids: ['polish', 'approve'], pollMs: 10 });
  assert.deepEqual(named.loops, []);
  const first = await waitV3Nodes({ bullswarmDir: f.bullswarmDir, token: run.shortId, ids: ['fix'], pollMs: 10 });
  assert.deepEqual(first.loops, []);
});

// QA37 (0.37.0): a loop the caller continued after it ran out of rounds read
// as passed everywhere ("✓ loop polish passed"), and result.json had no loop
// entry. It now reads as continued with its condition not met.
test('a loop continued after its rounds ran out reads as continued-unmet: continue line, watch line, result loops, reason and proof line', async (t) => {
  const f = fixture(t);
  const env = { ...process.env, BULLSWARM_HOME: f.bullswarmDir };
  delete env.BULLSWARM_DEPTH;
  const never = fakeDispatch((id) => (id === 'check' ? { answer: { passed: false } } : {}));
  const run = await launch(f, loopProgram({ maxRounds: 2 }), never);
  assert.deepEqual(run.waiting.map((entry) => entry.id), ['polish']);
  const result = await continueV2Run({ bullswarmDir: f.bullswarmDir, token: run.shortId, nodeId: 'polish', waitMs: 0, relaunch: async (runId) => ({ action: 'goal-resumed', runId }) });
  assert.equal(result.status, 'applied');
  assert.equal(result.line, '→ loop polish continued by the caller after 2 of 2 rounds (condition not met)');
  const passed = readEvents(run.runDir).find((event) => event.type === 'loop.passed');
  assert.equal(renderControlEvent(controlWatchEvent(passed, { token: run.shortId })), '→ loop polish continued by the caller after 2 of 2 rounds (condition not met)');
  const done = await resume(f, run.runId, never);
  assert.equal(done.result.status, 'completed');
  const saved = JSON.parse(readFileSync(join(run.runDir, 'result.json'), 'utf8'));
  assert.deepEqual(saved.loops, [{ id: 'polish', outcome: 'continued-unmet', rounds: 2, maxRounds: 2 }]);
  assert.match(saved.reason, / · loop polish continued by the caller after 2 of 2 rounds \(condition not met\)$/);
  const summary = JSON.parse(spawnSync(process.execPath, [cli, 'workflow', 'runs', 'result', run.shortId, '--summary'], { encoding: 'utf8', env }).stdout);
  assert.deepEqual(summary.loops, saved.loops);
  const human = spawnSync(process.execPath, [cli, 'workflow', 'runs', 'result', run.shortId], { encoding: 'utf8', env });
  assert.match(human.stdout, /^# proof .*loop polish continued after 2 of 2 rounds \(condition not met\)$/m);

  // A loop whose condition held reads as passed.
  const g = fixture(t);
  const second = fakeDispatch((id, turn) => (id === 'check' ? { answer: { passed: turn >= 2 } } : {}));
  const ok = await launch(g, loopProgram({ maxRounds: 3 }), second);
  assert.equal(ok.result.status, 'completed');
  assert.deepEqual(JSON.parse(readFileSync(join(ok.runDir, 'result.json'), 'utf8')).loops, [{ id: 'polish', outcome: 'passed', rounds: 2, maxRounds: 3 }]);
});
