// `workflow add` and `workflow wait`, wave C of 0.37.0 (design sections 5
// and 9): an append-only v3 revision that never changes what a run has, and
// a read-only wait that returns each named step's, gate's or loop's facts and
// checked answer. Made-up names only.

import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createV2DurableState, createV2GoalDocument, validateV2DurableState } from '../src/workflow/v2-state.js';
import { applyV2PlannerResponse } from '../src/workflow/v2-planner.js';
import { runV2AutonomousWorkflow } from '../src/workflow/v2-runtime.js';
import { dispatchV2Action } from '../src/workflow/v2-dispatch.js';
import { implicitV3Requirements, normaliseProgramV3 } from '../src/workflow/program-v3.js';
import { appendedActionsV3, appendedProgramV3 } from '../src/workflow/revision-v3.js';
import { createRevisionRequest, exportV2Plan, pendingRevisionRequests, planV2Revision, queueRevisionRequest } from '../src/workflow/v2-revision.js';
import { acceptV2Step } from '../src/workflow/cli-step-verbs.js';
import { v2LiveProgramRuntime } from '../src/workflow/v2-state.js';
import { addV3Steps, waitFactLines, waitFacts, waitV3Nodes, wfAdd } from '../src/workflow/cli-steps.js';
import { runGoneCheck } from '../src/workflow/run-gone.js';
import { routeIssuesForPools } from '../src/workflow/step-route.js';
import { renderWatchEvent, runWorkflowWatch } from '../src/workflow/watch-cli.js';
import { v3LaunchInstruction } from '../src/workflow/gates-loops.js';
import { needsYouFacts, needsYouJson, renderNeedsYou } from '../src/workflow/needs-you.js';
import { readEvents } from '../src/workflow/events.js';
import { acquireKernelLease } from '../src/workflow/v2-process.js';
import { v2V3Fixtures } from './fixtures/program-v3-fixtures.mjs';
import { removeSettled } from './fixtures/settled-cleanup.mjs';

const cli = resolve('bin/bullswarm.js');
const V3 = 'bullswarm.workflow.program.v3';
const readState = (run) => JSON.parse(readFileSync(join(run.runDir, 'state.json'), 'utf8'));
const statusOf = (state, id) => state.actions.find((action) => action.id === id)?.status;

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'bullswarm-add-wait-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, 'repo');
  const bullswarmDir = join(root, 'home');
  mkdirSync(workspace); mkdirSync(bullswarmDir);
  execFileSync('git', ['init', '-q', workspace]);
  writeFileSync(join(workspace, 'README.md'), 'acme\n');
  execFileSync('git', ['-C', workspace, 'add', '.']);
  execFileSync('git', ['-C', workspace, '-c', 'user.name=Acme Dev', '-c', 'user.email=dev@example.com', 'commit', '-qm', 'seed']);
  const goal = 'Check the acme findings';
  const goalDocument = createV2GoalDocument({
    goal, cwd: workspace, requirements: implicitV3Requirements(goal),
    settings: { executionMode: 'program', workspaceMode: 'shared', scout: false, plannerMode: 'caller', concurrency: 2 },
  });
  return { root, workspace, bullswarmDir, goalDocument };
}

const response = (program) => ({ schemaVersion: 'bullswarm.workflow.planner-response.v2', kind: 'program', summary: 'Add and wait.', program });

const connector = (name) => ({
  name, lanes: ['analyze', 'build', 'chore'], enabled: true, spawn: { cmd: ['fake'] },
  modelSelection: { flag: '--model' },
  strategyAssignments: Object.fromEntries(['low', 'medium', 'high'].map((tier) => [tier, { pool: name, model: 'acme-model' }])),
});

// The real dispatch with a fake worker; `script(actionId, turn)` returns {answer?, fail?}.
function fakeDispatch(script = () => ({}), { seen = [], pools = null } = {}) {
  const core = { config: { depthLimit: 2 }, pools: {}, incumbents: {}, decisionLog: [] };
  const turns = new Map();
  return (options) => {
    seen.push(options.action.id);
    return dispatchV2Action({
      ...options,
      // Two pools, so a check independent of its finder has somewhere to run.
      pools: pools ?? [connector('acme-pool'), connector('initech-pool')],
      dependencies: {
        watchOnce: async (_pool, task, _targetDir, files, opts) => {
          const turn = (turns.get(options.action.id) ?? 0) + 1;
          turns.set(options.action.id, turn);
          const plan = script(options.action.id, turn) ?? {};
          if (plan.sleepMs) await new Promise((done) => setTimeout(done, plan.sleepMs));
          writeFileSync(files.taskFile, task);
          const named = /to this file: (\S+)/.exec(task)?.[1] ?? null;
          if (named && plan.answer !== undefined) writeFileSync(named, JSON.stringify(plan.answer));
          writeFileSync(files.outFile, `done ${options.action.id} turn ${turn}`);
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

const deps = (dispatch) => ({ refreshPools: async () => null, dispatchV2Action: dispatch, controlPollMs: 20 });
const launch = (f, program, dispatch) => runV2AutonomousWorkflow({
  bullswarmDir: f.bullswarmDir, goalDocument: f.goalDocument, pools: [], parentEnv: {}, initialPlannerResponse: response(program), dependencies: deps(dispatch),
});
const resume = (f, runId, dispatch) => runV2AutonomousWorkflow({
  bullswarmDir: f.bullswarmDir, resumeRunId: runId, pools: [], parentEnv: {}, dependencies: deps(dispatch),
});

const findingsAnswer = {
  type: 'object', required: ['findings'],
  properties: { findings: { type: 'array', items: { type: 'object', required: ['id', 'claim'], properties: { id: { type: 'string' }, claim: { type: 'string' } } } } },
};
const confirmAnswer = { type: 'object', required: ['confirmed'], properties: { confirmed: { type: 'boolean' } } };

// Workflow 1 of the design: find, a gate, then the caller adds one check per finding.
const findProgram = () => ({
  schemaVersion: V3,
  steps: [
    { id: 'find', prompt: 'Find claims in the acme notes.', answer: findingsAnswer },
    { id: 'report', dependsOn: ['review'], prompt: 'Report on the acme findings.' },
  ],
  gates: [{ id: 'review', dependsOn: ['find'], note: 'Add one check per finding, then continue' }],
});
const findings = { findings: [{ id: 'f1', claim: 'acme ships widgets' }, { id: 'f2', claim: 'initech buys widgets' }] };
const checkFragment = (ids = ['f1', 'f2']) => ({
  steps: ids.map((id) => ({
    id: `check-${id}`, dependsOn: ['find'], route: { independentOf: ['find'] },
    prompt: `Check finding ${id}.`, answer: confirmAnswer,
  })),
});
const script = (id) => (id === 'find' ? { answer: findings } : id.startsWith('check-') ? { answer: { confirmed: true } } : {});
const noRelaunch = async (runId) => ({ action: 'goal-resumed', runId });

// --- workflow add ----------------------------------------------------------------

test('add appends checks to a parked run: nothing the run has changes, the checks run on resume, the run parks again', async (t) => {
  const f = fixture(t);
  const seen = [];
  const run = await launch(f, findProgram(), fakeDispatch(script, { seen }));
  assert.deepEqual(run.waiting.map((entry) => entry.id), ['review']);
  const before = readState(run);
  const relaunched = [];
  const added = await addV3Steps({
    bullswarmDir: f.bullswarmDir, token: run.shortId, fragment: checkFragment(), waitMs: 0,
    relaunch: async (runId) => { relaunched.push(runId); return { action: 'goal-resumed', runId }; },
  });
  assert.equal(added.status, 'applied', JSON.stringify(added));
  assert.equal(added.code, 0);
  assert.equal(added.appliedBy, 'offline');
  assert.deepEqual(added.steps, ['check-f1', 'check-f2']);
  assert.deepEqual(added.control, []);
  assert.deepEqual(relaunched, [run.runId]);
  const after = readState(run);
  assert.equal(validateV2DurableState(structuredClone(after)), true);
  assert.deepEqual(after.program.actions.slice(0, 2), before.program.actions, 'the existing steps are byte-identical');
  assert.deepEqual(after.program.control, before.program.control);
  assert.deepEqual(after.actions.slice(0, 2), before.actions, 'their runtime records are untouched');
  const record = after.revisions.at(-1);
  assert.equal(record.source, 'workflow-add');
  assert.deepEqual(record.changes, { added: ['check-f1', 'check-f2'], amended: [], restored: [], removed: [], rerun: [], invalidated: [] });
  assert.deepEqual(after.program.actions.slice(2).map((action) => [action.id, action.dependsOn, action.route]),
    [['check-f1', ['find'], { independentOf: ['find'] }], ['check-f2', ['find'], { independentOf: ['find'] }]]);

  const again = await resume(f, run.runId, fakeDispatch(script, { seen }));
  assert.deepEqual(again.waiting.map((entry) => entry.id), ['review'], 'the gate still waits for the caller');
  assert.deepEqual(seen, ['find', 'check-f1', 'check-f2']);
  assert.equal(statusOf(again.state, 'check-f1'), 'succeeded');
  const finder = again.state.attempts.find((attempt) => attempt.actionId === 'find').pool;
  assert.ok(again.state.attempts.filter((attempt) => attempt.actionId.startsWith('check-')).every((attempt) => attempt.pool !== finder), 'each check ran away from its finder');
  assert.deepEqual(again.state.actions.find((action) => action.id === 'check-f2').answer.value, { confirmed: true });
});

test('add to a running run is applied by its live kernel, and the added step runs in the same run', async (t) => {
  const f = fixture(t);
  const program = { schemaVersion: V3, steps: [{ id: 'slow', prompt: 'Take a while on the acme notes.' }] };
  const seen = [];
  const running = launch(f, program, fakeDispatch((id) => (id === 'slow' ? { sleepMs: 600 } : {}), { seen }));
  let token = null;
  for (let i = 0; i < 100 && !token; i += 1) {
    await new Promise((done) => setTimeout(done, 20));
    try {
      const dir = join(f.bullswarmDir, 'workflows');
      const [name] = readdirSync(dir);
      const state = JSON.parse(readFileSync(join(dir, name, 'state.json'), 'utf8'));
      if (state.actions.some((action) => action.status === 'running')) token = state.runId;
    } catch { /* not written yet */ }
  }
  assert.ok(token, 'the run started');
  const added = await addV3Steps({
    bullswarmDir: f.bullswarmDir, token, fragment: { steps: [{ id: 'tail', dependsOn: ['slow'], prompt: 'Summarise the acme notes.' }] },
    waitMs: 5000, pollMs: 20, relaunch: async () => { throw new Error('a live kernel is never relaunched'); },
  });
  assert.equal(added.status, 'applied', JSON.stringify(added));
  assert.equal(added.appliedBy, 'kernel');
  assert.equal(added.relaunch, null);
  const run = await running;
  assert.equal(run.result.status, 'completed', run.result.reason);
  assert.deepEqual(seen, ['slow', 'tail']);
});

test('add refuses what would change the run, and says so in the fragment\'s words', async (t) => {
  const f = fixture(t);
  const run = await launch(f, findProgram(), fakeDispatch(script));
  const before = readFileSync(join(run.runDir, 'state.json'), 'utf8');
  const refused = async (fragment, pattern) => {
    const result = await addV3Steps({ bullswarmDir: f.bullswarmDir, token: run.shortId, fragment, waitMs: 0, relaunch: noRelaunch });
    assert.equal(result.status, 'rejected', JSON.stringify(result));
    assert.equal(result.code, 2);
    assert.ok(result.issues.some((issue) => pattern.test(issue)), JSON.stringify(result.issues));
  };
  await refused({ steps: [{ id: 'find', prompt: 'Find again.' }] }, /fragment steps\[0\] uses the id "find", which the run already has/);
  await refused({ gates: [{ id: 'review', dependsOn: ['find'] }] }, /fragment gates\[0\] uses the id "review"/);
  await refused({ steps: [{ id: 'fix', prompt: 'Fix it.' }], loops: [{ id: 'again', steps: ['find', 'fix'], until: { step: 'find', field: 'x' }, maxRounds: 2 }] },
    /fragment loops\[0\] names the existing step find/);
  await refused({ steps: [{ id: 'late', prompt: 'Late.', dependsOn: ['nowhere'] }] }, /late\.dependsOn references unknown step, gate or loop "nowhere"/);
  await refused({ steps: [{ id: 'late', prompt: 'Late.', kind: 'check' }] }, /^fragment steps\[0\]\.kind is not a v3 field$/);
  await refused({ steps: [{ id: 'late', prompt: 'Late.', route: { independentOf: ['report'] } }] }, /independentOf/);
  await refused({ steps: [] }, /the fragment adds nothing/);
  await refused({ steps: [{ id: 'late', prompt: 'Late.' }], defaults: { lane: 'build' } }, /fragment\.defaults is not allowed/);
  await refused([], /a fragment must be a JSON object/);
  assert.equal(readFileSync(join(run.runDir, 'state.json'), 'utf8'), before, 'a refusal leaves the run as it was');
});

test('add adds a gate and a loop to a finished run: it reopens, the loop runs to its condition, and the state validates', async (t) => {
  const f = fixture(t);
  const program = { schemaVersion: V3, steps: [{ id: 'draft', prompt: 'Draft the acme brief.' }] };
  const run = await launch(f, program, fakeDispatch());
  assert.equal(run.result.status, 'completed');
  const passed = { type: 'object', required: ['passed'], properties: { passed: { type: 'boolean' } } };
  const fragment = {
    steps: [
      { id: 'fix', dependsOn: ['draft'], prompt: 'Fix the acme brief.' },
      { id: 'check', dependsOn: ['fix'], prompt: 'Check the acme brief.', answer: passed },
      { id: 'post', dependsOn: ['approve'], prompt: 'Post the acme brief.' },
    ],
    loops: [{ id: 'polish', steps: ['fix', 'check'], until: { step: 'check', field: 'passed' }, maxRounds: 3 }],
    gates: [{ id: 'approve', dependsOn: ['polish'], note: 'Read the brief' }],
  };
  const added = await addV3Steps({ bullswarmDir: f.bullswarmDir, token: run.runId, fragment, waitMs: 0, relaunch: noRelaunch });
  assert.equal(added.status, 'applied', JSON.stringify(added));
  assert.equal(added.reopened.previousStatus, 'completed');
  assert.deepEqual(added.control, ['approve', 'polish']);
  const state = readState(run);
  assert.equal(state.lifecycle.status, 'running');
  assert.deepEqual(state.program.control.loops.map((loop) => loop.id), ['polish']);
  assert.deepEqual(state.revisions.at(-1).changes.addedControl, ['approve', 'polish']);
  const rounds = new Map();
  const next = await resume(f, run.runId, fakeDispatch((id) => {
    if (id !== 'check') return {};
    rounds.set(id, (rounds.get(id) ?? 0) + 1);
    return { answer: { passed: rounds.get(id) >= 2 } };
  }));
  assert.deepEqual(next.waiting.map((entry) => entry.id), ['approve']);
  assert.equal(next.state.controlNodes.find((record) => record.id === 'polish').status, 'passed');
  assert.equal(next.state.controlNodes.find((record) => record.id === 'polish').round, 2);
  assert.equal(validateV2DurableState(next.state), true);
});

test('add --from-answer appends the fragment a step answered with; an answer that is not a fragment is refused', async (t) => {
  const f = fixture(t);
  const planAnswer = { type: 'object', required: ['steps'], properties: { steps: { type: 'array' } } };
  const program = {
    schemaVersion: V3,
    steps: [{ id: 'plan', prompt: 'Plan the acme checks as a fragment.', answer: planAnswer }, { id: 'bad', prompt: 'Answer badly.', answer: planAnswer }],
    gates: [{ id: 'hold', dependsOn: ['plan', 'bad'] }],
  };
  const run = await launch(f, program, fakeDispatch((id) => ({
    answer: id === 'plan'
      ? { steps: [{ id: 'check-a', dependsOn: ['plan'], prompt: 'Check a.' }] }
      : { steps: [{ id: 'check-b', prompt: 'Check b.', owner: 'acme' }] },
  })));
  assert.deepEqual(run.waiting.map((entry) => entry.id), ['hold']);
  const bad = await addV3Steps({ bullswarmDir: f.bullswarmDir, token: run.shortId, fromAnswer: 'bad', waitMs: 0, relaunch: noRelaunch });
  assert.equal(bad.status, 'rejected');
  assert.equal(bad.fromAnswer, 'bad');
  assert.ok(bad.issues.some((issue) => /fragment steps\[0\]\.owner is not allowed/.test(issue)), JSON.stringify(bad.issues));
  const none = await addV3Steps({ bullswarmDir: f.bullswarmDir, token: run.shortId, fromAnswer: 'hold', waitMs: 0, relaunch: noRelaunch });
  assert.equal(none.status, 'error');
  assert.match(none.why, /has no step "hold"/);
  const good = await addV3Steps({ bullswarmDir: f.bullswarmDir, token: run.shortId, fromAnswer: 'plan', waitMs: 0, relaunch: noRelaunch });
  assert.equal(good.status, 'applied', JSON.stringify(good));
  assert.deepEqual(good.steps, ['check-a']);
  assert.match(readState(run).revisions.at(-1).summary, /add check-a from the answer of plan/);
});

test('add refuses a v2 run as view-only, and the CLI prints what it added', async (t) => {
  const f = fixture(t);
  const v2 = v2V3Fixtures();
  const state = applyV2PlannerResponse(createV2DurableState(createV2GoalDocument(v2.goal), { runId: 'wf-acme-000020', shortId: 'acme20' }), v2.response);
  const runDir = join(f.bullswarmDir, 'workflows', state.runId);
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, 'state.json'), JSON.stringify(state));
  const refused = await addV3Steps({ bullswarmDir: f.bullswarmDir, token: state.runId, fragment: checkFragment(), waitMs: 0 });
  assert.equal(refused.status, 'error');
  assert.equal(refused.code, 2);
  assert.equal(refused.why, 'run acme20 was started by an earlier Bullswarm and is view-only; start a new run: bullswarm workflow goal "<goal>" --cwd <run folder> --program <file.json>');

  const run = await launch(f, findProgram(), fakeDispatch(script));
  const env = { ...process.env, BULLSWARM_HOME: f.bullswarmDir };
  delete env.BULLSWARM_DEPTH;
  const file = join(f.root, 'checks.json');
  // No route: this home configures no pool, and add checks a route against today's pools.
  writeFileSync(file, JSON.stringify({ steps: [{ id: 'check-f1', dependsOn: ['find'], prompt: 'Check finding f1.' }], blocks: { 'check-f1': ['report'] } }));
  const call = (...args) => spawnSync(process.execPath, [cli, 'workflow', 'add', ...args], { encoding: 'utf8', env });
  let out = call(run.shortId);
  assert.equal(out.status, 2);
  assert.match(out.stderr, /usage: bullswarm workflow add/);
  out = call(run.shortId, '--steps', file, '--from-answer', 'find');
  assert.equal(out.status, 2);
  assert.match(out.stderr, /mutually exclusive/);
  // The live kernel relaunch is replaced by a paused run: the addition applies and nothing starts.
  out = spawnSync(process.execPath, [cli, 'workflow', 'pause', run.shortId, '--json'], { encoding: 'utf8', env });
  assert.equal(out.status, 0, out.stdout + out.stderr);
  out = call(run.shortId, '--steps', file);
  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.match(out.stdout, new RegExp(`✓ added to ${run.shortId} · revision \\d+ \\(applied directly; the run stays paused\\)`));
  assert.match(out.stdout, /added {4}step check-f1/);
  assert.match(out.stdout, /waits {4}step report now also waits for check-f1/);
  assert.match(out.stdout, new RegExp(`wait {5}bullswarm workflow wait ${run.shortId} check-f1`));
});

test('the append-only check backs onto the round trip: a stored step that would renormalise differently is refused, never amended', async (t) => {
  const f = fixture(t);
  const run = await launch(f, findProgram(), fakeDispatch(script));
  const state = readState(run);
  // Every stored step normalises to itself.
  const stored = { schemaVersion: V3, actions: state.program.actions, control: state.program.control };
  assert.deepEqual(normaliseProgramV3(normaliseProgramV3(stored)).steps, state.program.actions);
  // A stored step missing a derived field would come back changed.
  const tampered = structuredClone(state);
  delete tampered.program.actions[0].inputs;
  const live = exportV2Plan(tampered).program.actions;
  const outcome = appendedActionsV3(tampered, appendedProgramV3(tampered, live, checkFragment(['f1'])), v2LiveProgramRuntime(tampered));
  assert.deepEqual(outcome.issues, ['workflow add would change step find of the run; nothing was added']);
  // A request that drops or edits one of the run's steps is refused too.
  const dropped = { ...appendedProgramV3(state, exportV2Plan(state).program.actions, checkFragment(['f1'])) };
  dropped.actions = dropped.actions.slice(1);
  const planned = planV2Revision(state, { program: dropped, append: true, rerun: [], steeringIds: [] });
  assert.equal(planned.ok, false);
  assert.match(planned.issues[0], /workflow add never changes or removes what the run has/);
});

// --- workflow add: blocks (0.38.1) -------------------------------------------------

test('blocks makes a step that has not started also wait for a step the fragment adds; nothing else of the run changes', async (t) => {
  const f = fixture(t);
  const seen = [];
  const run = await launch(f, findProgram(), fakeDispatch(script, { seen }));
  assert.deepEqual(run.waiting.map((entry) => entry.id), ['review']);
  const before = readState(run);
  const added = await addV3Steps({
    bullswarmDir: f.bullswarmDir, token: run.shortId, waitMs: 0, relaunch: noRelaunch,
    fragment: { steps: [{ id: 'tidy', dependsOn: ['find'], prompt: 'Tidy the acme notes.' }], blocks: { tidy: ['report'] } },
  });
  assert.equal(added.status, 'applied', JSON.stringify(added));
  assert.deepEqual(added.steps, ['tidy']);
  assert.deepEqual(added.waits, [{ step: 'report', waitsFor: ['tidy'] }]);
  const after = readState(run);
  assert.equal(validateV2DurableState(structuredClone(after)), true);
  assert.deepEqual(after.program.actions[0], before.program.actions[0], 'a step blocks does not name is byte-identical');
  const { dependsOn, ...rest } = after.program.actions[1];
  const { dependsOn: beforeDeps, ...beforeRest } = before.program.actions[1];
  assert.deepEqual(beforeDeps, ['review']);
  assert.deepEqual(dependsOn, ['review', 'tidy'], 'its dependsOn grows by the added step');
  assert.deepEqual(rest, beforeRest, 'and nothing else of it changes');
  assert.deepEqual(after.program.control, before.program.control);
  assert.equal(statusOf(after, 'report'), 'pending');
  assert.match(after.revisions.at(-1).summary, /add tidy; report waits for tidy/);

  const again = await resume(f, run.runId, fakeDispatch(script, { seen }));
  assert.deepEqual(again.waiting.map((entry) => entry.id), ['review']);
  assert.deepEqual(seen, ['find', 'tidy'], 'the added step runs; the step behind the gate still waits');
  assert.equal(statusOf(again.state, 'report'), 'pending');
});

test('blocks on the steps behind a failed step: they stay blocked, and after step accept they wait for the fix', async (t) => {
  const f = fixture(t);
  const seen = [];
  let failTests = true;
  const dispatch = () => fakeDispatch((id) => (id === 'tests' && failTests ? { fail: 'process' } : {}), { seen });
  const program = {
    schemaVersion: V3,
    steps: [
      { id: 'tests', prompt: 'Run the acme tests.', retry: 0 },
      { id: 'integrate', dependsOn: ['tests'], prompt: 'Integrate the acme work.' },
    ],
  };
  const run = await launch(f, program, dispatch());
  assert.equal(statusOf(run.state, 'tests'), 'failed');
  assert.equal(statusOf(run.state, 'integrate'), 'blocked');
  failTests = false;
  const added = await addV3Steps({
    bullswarmDir: f.bullswarmDir, token: run.shortId, waitMs: 0, relaunch: noRelaunch,
    fragment: { steps: [{ id: 'fix-tests', prompt: 'Fix the acme tests.' }], blocks: { 'fix-tests': ['integrate'] } },
  });
  assert.equal(added.status, 'applied', JSON.stringify(added));
  assert.deepEqual(readState(run).program.actions.find((action) => action.id === 'integrate').dependsOn, ['tests', 'fix-tests']);
  // Waiting for one more step leaves a blocked step blocked, never reset to pending.
  assert.equal(statusOf(readState(run), 'integrate'), 'blocked');
  // The fix runs; integrate is still behind the failed tests.
  const fixed = await resume(f, run.runId, dispatch());
  const blockedEvents = readEvents(run.runDir).filter((event) => event.type === 'action.finished'
    && event.payload.actionId === 'integrate' && event.payload.status === 'blocked');
  assert.equal(blockedEvents.length, 1, 'integrate is blocked once, not again after the revision');
  assert.deepEqual(seen, ['tests', 'fix-tests']);
  assert.equal(statusOf(fixed.state, 'fix-tests'), 'succeeded');
  assert.equal(statusOf(fixed.state, 'integrate'), 'blocked', 'blocks never unblocks a step behind a failed dependency');
  // Accepting the failed step releases integrate, which now also waited for the fix.
  const accepted = await acceptV2Step({
    bullswarmDir: f.bullswarmDir, token: run.shortId, stepId: 'tests', reason: 'the acme fix step repaired them', waitMs: 0, relaunch: noRelaunch,
  });
  assert.equal(accepted.status, 'applied', JSON.stringify(accepted));
  const done = await resume(f, run.runId, dispatch());
  assert.deepEqual(seen, ['tests', 'fix-tests', 'integrate']);
  assert.equal(done.result.status, 'completed', done.result.reason);
});

test('blocks is refused, in the fragment\'s words, on a started step, a gate, a loop step, an id it does not add, or a cycle', async (t) => {
  const f = fixture(t);
  const passed = { type: 'object', required: ['passed'], properties: { passed: { type: 'boolean' } } };
  const program = {
    ...findProgram(),
    steps: [
      ...findProgram().steps,
      { id: 'draft', dependsOn: ['review'], prompt: 'Draft the acme brief.' },
      { id: 'critique', dependsOn: ['draft'], prompt: 'Critique the acme brief.', answer: passed },
    ],
    loops: [{ id: 'polish', steps: ['draft', 'critique'], until: { step: 'critique', field: 'passed' }, maxRounds: 2 }],
  };
  const run = await launch(f, program, fakeDispatch(script));
  assert.deepEqual(run.waiting.map((entry) => entry.id), ['review']);
  const before = readFileSync(join(run.runDir, 'state.json'), 'utf8');
  const fix = { id: 'fix', dependsOn: ['find'], prompt: 'Fix the acme notes.' };
  const refused = async (fragment, pattern) => {
    const result = await addV3Steps({ bullswarmDir: f.bullswarmDir, token: run.shortId, fragment, waitMs: 0, relaunch: noRelaunch });
    assert.equal(result.status, 'rejected', JSON.stringify(result));
    assert.equal(result.code, 2);
    assert.ok(result.issues.some((issue) => pattern.test(issue)), JSON.stringify(result.issues));
  };
  await refused({ steps: [fix], blocks: { fix: ['find'] } },
    /^fragment\.blocks\.fix names step find, which is succeeded after 1 attempt; blocks may name only steps that have not started$/);
  await refused({ steps: [fix], blocks: { fix: ['review'] } }, /^fragment\.blocks\.fix names the gate review; blocks may name only existing steps/);
  await refused({ steps: [fix], blocks: { fix: ['polish'] } }, /^fragment\.blocks\.fix names the loop polish/);
  await refused({ steps: [fix], blocks: { fix: ['draft'] } }, /^fragment\.blocks\.fix names step draft, which is in loop polish; a loop's steps never change$/);
  await refused({ steps: [fix], blocks: { other: ['report'] } }, /^fragment\.blocks\.other names no step the fragment adds/);
  await refused({ steps: [fix], blocks: { fix: ['nowhere'] } }, /^fragment\.blocks\.fix names "nowhere", which is not a step of the run$/);
  await refused({ steps: [fix, { id: 'fix-2', prompt: 'Fix more.' }], blocks: { fix: ['fix-2'] } }, /names fix-2, a step the fragment adds; give fix-2 dependsOn \["fix"\] instead/);
  await refused({ steps: [fix], blocks: { fix: ['report', 'report'] } }, /^fragment\.blocks\.fix names report twice$/);
  await refused({ steps: [fix], blocks: { fix: [] } }, /^fragment\.blocks\.fix must be a non-empty array of existing step ids$/);
  await refused({ steps: [fix], blocks: ['report'] }, /^fragment\.blocks must be an object/);
  await refused({ steps: [{ id: 'fix', dependsOn: ['report'], prompt: 'Fix after the report.' }], blocks: { fix: ['report'] } },
    /^fragment\.blocks\.fix names step report, which fix itself waits for \(a cycle\)$/);
  assert.equal(readFileSync(join(run.runDir, 'state.json'), 'utf8'), before, 'a refusal leaves the run as it was');
});

test('blocks is checked again on the state the applying kernel holds: a target that started since the preview is refused', async (t) => {
  const f = fixture(t);
  const run = await launch(f, findProgram(), fakeDispatch(script));
  const state = readState(run);
  const fragment = { steps: [{ id: 'tidy', dependsOn: ['find'], prompt: 'Tidy the acme notes.' }], blocks: { tidy: ['report'] } };
  const body = { baseRevision: state.program.revision, program: appendedProgramV3(state, exportV2Plan(state).program.actions, fragment), rerun: [], steeringIds: [], append: true };
  const request = createRevisionRequest(body, { source: 'workflow-add' });
  assert.equal(planV2Revision(state, request).ok, true, 'the preview passes while report has not started');
  // Between the preview and the kernel's apply, report is claimed and
  // started: the check planV2Revision runs reads the state it is given.
  const check = (tampered) => appendedActionsV3(tampered, request.program, v2LiveProgramRuntime(tampered));
  assert.deepEqual(check(state).blocks, [{ step: 'report', waitsFor: ['tidy'] }]);
  const started = structuredClone(state);
  Object.assign(started.actions.find((action) => action.id === 'report'), { status: 'running', attempts: 1 });
  assert.deepEqual(check(started).issues, ['fragment.blocks.tidy names step report, which is running after 1 attempt; blocks may name only steps that have not started']);
  const claimed = structuredClone(state);
  claimed.attempts.push({ ...structuredClone(claimed.attempts[0]), id: 'attempt-report-1', actionId: 'report', status: 'running' });
  assert.match(check(claimed).issues[0], /names step report, which is running; blocks may name only steps that have not started/);
  // A step reset for a rerun keeps its earlier attempts and is refused too.
  const rerun = structuredClone(state);
  Object.assign(rerun.actions.find((action) => action.id === 'report'), { status: 'pending', attempts: 2 });
  assert.match(check(rerun).issues[0], /which is pending after 2 attempts/);
  // A request carrying an added edge on a step that changed otherwise is still refused whole.
  const edited = structuredClone(body.program);
  edited.actions[1].prompt = 'Report differently.';
  const refused = planV2Revision(state, { ...request, program: edited });
  assert.equal(refused.ok, false);
  assert.match(refused.issues[0], /workflow add never changes or removes what the run has/);
});

test('two adds queued before the kernel applies either are both applied, in order; a real clash is rejected and says to add again', async (t) => {
  const f = fixture(t);
  const program = { schemaVersion: V3, steps: [{ id: 'a', prompt: 'Read the acme notes.' }], gates: [{ id: 'g', dependsOn: ['a'], note: 'Look, then continue' }] };
  const seen = [];
  const run = await launch(f, program, fakeDispatch(() => ({}), { seen }));
  const step = (id) => ({ steps: [{ id, dependsOn: ['a'], prompt: `Check ${id} in the acme notes.` }] });
  const queue = (fragment) => addV3Steps({ bullswarmDir: f.bullswarmDir, token: run.shortId, fragment, waitMs: 0, relaunch: noRelaunch });
  // A live kernel holds the run, so each add is queued at the same revision.
  const lease = acquireKernelLease(run.runDir);
  let first; let second; let clash;
  try {
    first = await queue(step('b'));
    second = await queue(step('c'));
    clash = await queue(step('b'));
  } finally { lease.release(); }
  assert.deepEqual([first.status, second.status, clash.status], ['queued', 'queued', 'queued']);
  const again = await resume(f, run.runId, fakeDispatch(() => ({}), { seen }));
  const byId = new Map(again.state.revisions.map((record) => [record.id, record]));
  assert.equal(byId.get(first.requestId).status, 'applied');
  assert.equal(byId.get(second.requestId).status, 'applied', JSON.stringify(byId.get(second.requestId)));
  assert.ok(byId.get(second.requestId).programRevision > byId.get(first.requestId).programRevision, 'applied in the order given');
  assert.equal(statusOf(again.state, 'b'), 'succeeded');
  assert.equal(statusOf(again.state, 'c'), 'succeeded');
  const rejected = byId.get(clash.requestId);
  assert.equal(rejected.status, 'rejected');
  assert.match(rejected.issues.join('\n'), /uses the id "b", which the run already has/);
  assert.match(rejected.issues.at(-1), /run bullswarm workflow add again/);
  assert.equal(validateV2DurableState(structuredClone(again.state)), true);
});

test('an add applied with no kernel first applies an earlier add a stopped kernel left queued, in the order given', async (t) => {
  const f = fixture(t);
  const program = { schemaVersion: V3, steps: [{ id: 'a', prompt: 'Read the acme notes.' }], gates: [{ id: 'g', dependsOn: ['a'], note: 'Look, then continue' }] };
  const run = await launch(f, program, fakeDispatch());
  const step = (id) => ({ steps: [{ id, dependsOn: ['a'], prompt: `Check ${id} in the acme notes.` }] });
  const add = (fragment) => addV3Steps({ bullswarmDir: f.bullswarmDir, token: run.shortId, fragment, waitMs: 0, relaunch: noRelaunch });
  // b is queued while a kernel holds the run; that kernel then stops.
  const lease = acquireKernelLease(run.runDir);
  let first;
  try { first = await add(step('b')); } finally { lease.release(); }
  assert.equal(first.status, 'queued');
  const second = await add(step('c'));
  assert.equal(second.status, 'applied', JSON.stringify(second));
  const byId = new Map(readState(run).revisions.map((record) => [record.id, record]));
  assert.equal(byId.get(first.requestId)?.status, 'applied');
  assert.ok(byId.get(first.requestId).programRevision < byId.get(second.requestId).programRevision, 'b is applied before c');
});

test('requests queued in the same millisecond keep the order they were given', (t) => {
  const f = fixture(t);
  const dir = join(f.root, 'run');
  mkdirSync(dir);
  const queuedAt = '2026-12-20T00:00:00.000Z';
  // The later request has the smaller random id: the order, not the id, decides.
  queueRevisionRequest(dir, { id: 'rev-mxzjs4ks-ffffff', queuedAt, order: 1000.25 });
  queueRevisionRequest(dir, { id: 'rev-mxzjs4ks-000000', queuedAt, order: 1000.5 });
  const ids = pendingRevisionRequests({ revisions: [] }, dir).map((entry) => entry.id);
  assert.deepEqual(ids, ['rev-mxzjs4ks-ffffff', 'rev-mxzjs4ks-000000']);
  const one = createRevisionRequest({ program: {} }, { now: () => queuedAt });
  const two = createRevisionRequest({ program: {} }, { now: () => queuedAt });
  assert.ok(one.order <= two.order);
});

test('an add queued by an older Bullswarm (no fragment on the request) is judged as before', async (t) => {
  const f = fixture(t);
  const program = { schemaVersion: V3, steps: [{ id: 'a', prompt: 'Read the acme notes.' }], gates: [{ id: 'g', dependsOn: ['a'], note: 'Look, then continue' }] };
  const run = await launch(f, program, fakeDispatch());
  const state = readState(run);
  const fragment = { steps: [{ id: 'b', dependsOn: ['a'], prompt: 'Check b.' }] };
  const body = { baseRevision: state.program.revision, program: appendedProgramV3(state, exportV2Plan(state).program.actions, fragment), rerun: [], steeringIds: [], append: true };
  const request = createRevisionRequest(body, { source: 'workflow-add' });
  assert.equal(Object.hasOwn(request, 'fragment'), false);
  const moved = { ...structuredClone(state), program: { ...structuredClone(state.program), revision: state.program.revision + 1 } };
  const planned = planV2Revision(moved, request);
  assert.equal(planned.ok, false);
  assert.match(planned.issues[0], /the plan changed since revision/);
  // The same request carrying its fragment is rebased and passes.
  assert.equal(planV2Revision(moved, createRevisionRequest({ ...body, fragment }, { source: 'workflow-add' })).ok, true);
});

// --- workflow wait ---------------------------------------------------------------

test('wait returns each id\'s facts and checked answer; a waiting gate is settled; exit 0', async (t) => {
  const f = fixture(t);
  const run = await launch(f, findProgram(), fakeDispatch(script));
  const result = await waitV3Nodes({ bullswarmDir: f.bullswarmDir, token: run.shortId, ids: ['find', 'review'], pollMs: 10 });
  assert.equal(result.code, 0);
  assert.equal(result.status, 'settled');
  assert.equal(result.run, 'waiting');
  const [find, review] = result.nodes;
  assert.equal(find.status, 'succeeded');
  assert.ok(['acme-pool', 'initech-pool'].includes(find.pool), find.pool);
  assert.equal(find.model, 'acme-model');
  assert.deepEqual(find.answer, findings);
  assert.equal(find.attempts, 1);
  assert.ok(Number.isInteger(find.durationSec));
  assert.deepEqual([review.type, review.status, review.note, review.next],
    ['gate', 'waiting', 'Add one check per finding, then continue', `bullswarm workflow continue ${run.shortId} review`]);

  const env = { ...process.env, BULLSWARM_HOME: f.bullswarmDir };
  delete env.BULLSWARM_DEPTH;
  const call = (...args) => spawnSync(process.execPath, [cli, 'workflow', 'wait', ...args], { encoding: 'utf8', env });
  let out = call(run.shortId, 'find', 'review');
  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.match(out.stdout, /✓ find succeeded · (acme|initech)-pool · acme-model · \d+s/);
  assert.match(out.stdout, /  answer\n {4}\{\n {6}"findings": \[/);
  assert.match(out.stdout, /⧖ gate review waiting · Add one check per finding, then continue/);
  assert.match(out.stdout, new RegExp(`  continue bullswarm workflow continue ${run.shortId} review`));
  out = call(run.shortId, 'find', '--json');
  assert.equal(out.status, 0, out.stdout + out.stderr);
  const document = JSON.parse(out.stdout);
  assert.equal(document.action, 'workflow-wait');
  assert.deepEqual(document.nodes[0].answer, findings);
  out = call(run.shortId, 'nowhere');
  assert.equal(out.status, 2);
  assert.match(out.stderr, /has no step, gate or loop nowhere \(it has find, report, review\)/);
  out = call(run.shortId);
  assert.equal(out.status, 2);
  assert.match(out.stderr, /usage: bullswarm workflow wait/);
});

test('wait exits 1 on a failed step and returns early when the run stops short of an id', async (t) => {
  const f = fixture(t);
  const run = await launch(f, findProgram(), fakeDispatch((id) => (id === 'find' ? { fail: 'provider' } : {})));
  assert.equal(run.result.status, 'partial');
  const failed = await waitV3Nodes({ bullswarmDir: f.bullswarmDir, token: run.shortId, ids: ['find'], pollMs: 10 });
  assert.equal(failed.code, 1);
  assert.equal(failed.status, 'settled');
  assert.equal(failed.nodes[0].status, 'failed');
  assert.equal(failed.nodes[0].answer, null);
  assert.equal(failed.nodes[0].failure.kind, 'provider');

  const parked = await launch(f, findProgram(), fakeDispatch(script));
  const stopped = await waitV3Nodes({ bullswarmDir: f.bullswarmDir, token: parked.shortId, ids: ['report'], pollMs: 10 });
  assert.equal(stopped.code, 1);
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.why, 'the run is waiting');
  assert.equal(stopped.nodes[0].status, 'pending');
});

test('wait ends with exit 1 when its run is deleted, and says so', async (t) => {
  const f = fixture(t);
  const run = await launch(f, findProgram(), fakeDispatch(script));
  const state = readState(run);
  state.lifecycle.status = 'running';
  delete state.lifecycle.waitingFor;
  writeFileSync(join(run.runDir, 'state.json'), JSON.stringify(state));
  const waiting = waitV3Nodes({
    bullswarmDir: f.bullswarmDir, token: run.shortId, ids: ['report'], pollMs: 300,
    liveness: () => ({ checked: true, alive: true, reason: null }),
  });
  const later = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
  const file = join(run.runDir, 'state.json');
  // Two short gaps with good reads between them: the run is still there.
  for (let i = 0; i < 2; i += 1) {
    await later(400);
    renameSync(file, `${file}.away`);
    await later(400);
    renameSync(`${file}.away`, file);
    await later(800);
  }
  const early = await Promise.race([waiting, later(0).then(() => 'still waiting')]);
  assert.equal(early, 'still waiting');
  // Only the state goes; what a starting run leaves behind stays.
  rmSync(file);
  const result = await Promise.race([waiting, new Promise((resolve) => { setTimeout(resolve, 8000, { status: 'still waiting' }).unref(); })]);
  assert.deepEqual([result.code, result.status, result.shortId, result.why],
    [1, 'deleted', run.shortId, 'the run was deleted while it was waited for']);
});

test('a run counts as deleted only after a second without its state file, and never while it cannot be read', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bs-run-gone-'));
  try {
    const file = join(dir, 'state.json');
    let now = 0;
    const gone = runGoneCheck(file, { now: () => now });
    writeFileSync(file, '{');
    assert.equal(gone(), false);
    assert.equal(gone.soon(60_000), 60_000);
    rmSync(file);
    assert.equal(gone(), false);
    assert.equal(gone.soon(60_000), 1000);
    now = 999;
    assert.equal(gone(), false);
    writeFileSync(file, '{}'); // back in time: the second starts again
    now = 5000;
    assert.equal(gone(), false);
    rmSync(file);
    assert.equal(gone(), false);
    now = 6000;
    assert.equal(gone(), true);
    // A path that fails for another reason (here: a file where a folder was).
    writeFileSync(file, '{}');
    const unreadable = runGoneCheck(join(file, 'state.json'), { now: () => now });
    unreadable();
    now = 60_000;
    assert.equal(unreadable(), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('wait times out with exit 2 while a live run has not reached the id', async (t) => {
  const f = fixture(t);
  const run = await launch(f, findProgram(), fakeDispatch(script));
  const state = readState(run);
  state.lifecycle.status = 'running';
  delete state.lifecycle.waitingFor;
  writeFileSync(join(run.runDir, 'state.json'), JSON.stringify(state));
  const started = Date.now();
  const result = await waitV3Nodes({
    bullswarmDir: f.bullswarmDir, token: run.shortId, ids: ['report'], timeoutMs: 150, pollMs: 20,
    liveness: () => ({ checked: true, alive: true, reason: null }),
  });
  assert.equal(result.code, 2);
  assert.equal(result.status, 'timeout');
  assert.ok(Date.now() - started >= 150);
});

// --- watch -----------------------------------------------------------------------

test('watch prints a finished v3 step\'s answer on one line under it, cut to 120 characters; a step with no answer prints none', async (t) => {
  const f = fixture(t);
  const long = { findings: Array.from({ length: 12 }, (_, index) => ({ id: `f${index}`, claim: `acme claim number ${index}` })) };
  const program = {
    schemaVersion: V3,
    steps: [{ id: 'find', prompt: 'Find claims.', answer: findingsAnswer }, { id: 'note', prompt: 'Note it.' }],
    gates: [{ id: 'review', dependsOn: ['find', 'note'] }],
  };
  const run = await launch(f, program, fakeDispatch((id) => (id === 'find' ? { answer: long } : {})));
  let text = '';
  const code = await runWorkflowWatch(f.bullswarmDir, run.shortId, { afterSequence: 0, intervalMs: 10, stale: false, output: { write: (chunk) => { text += chunk; } } });
  assert.equal(code, 0);
  const lines = text.split('\n');
  const at = lines.findIndex((line) => /✓ find finished/.test(line));
  assert.ok(at >= 0, text);
  assert.match(lines[at + 1], /^  answer \{"findings":\[\{"id":"f0","claim":"acme claim number 0"\}/);
  assert.equal([...lines[at + 1].slice('  answer '.length)].length, 120);
  assert.ok(lines[at + 1].endsWith('…'));
  const noteAt = lines.findIndex((line) => /✓ note finished/.test(line));
  assert.ok(noteAt >= 0, text);
  assert.doesNotMatch(lines[noteAt + 1] ?? '', /^  answer /);
  let jsonl = '';
  await runWorkflowWatch(f.bullswarmDir, run.shortId, { afterSequence: 0, jsonl: true, intervalMs: 10, stale: false, output: { write: (chunk) => { jsonl += chunk; } } });
  const finished = jsonl.trim().split('\n').map((line) => JSON.parse(line)).find((line) => line.type === 'action.finished' && line.actionId === 'find');
  assert.ok(finished.answer.startsWith('{"findings":'));
});

// --- what a v3 run hands back ---------------------------------------------------

const cliEnv = (f) => {
  const env = { ...process.env, BULLSWARM_HOME: f.bullswarmDir };
  delete env.BULLSWARM_DEPTH;
  return env;
};

test('a failed v3 step\'s needs-you block and the run\'s result point to workflow add and wait, never to plan export or revise', async (t) => {
  const f = fixture(t);
  const run = await launch(f, findProgram(), fakeDispatch((id) => (id === 'find' ? { fail: 'provider' } : {})));
  assert.equal(run.result.status, 'partial');
  const token = run.shortId;
  // The block a live watch prints (a finished run's watch leaves out `your call:`, the handback follows).
  const failed = readEvents(run.runDir).find((event) => event.type === 'action.finished' && event.payload.status === 'failed');
  const facts = needsYouFacts(run.state, failed, { token, runDir: run.runDir });
  const text = renderNeedsYou(facts).join('\n');
  assert.match(text, /find needs you/);
  assert.equal(needsYouJson(facts).options.addSteps, `bullswarm workflow add ${token} --steps part.json, then bullswarm workflow wait ${token} <added ids>`);
  assert.equal(Object.hasOwn(needsYouJson(facts).options, 'changeStep'), false);
  assert.ok(text.includes(`add steps        bullswarm workflow add ${token} --steps part.json`), text);
  assert.ok(text.includes(`  then wait      bullswarm workflow wait ${token} <added ids>`), text);
  assert.ok(text.includes(`bullswarm workflow step rerun ${token} find`), text);
  assert.doesNotMatch(text, /plan export|plan revise/);

  const human = spawnSync(process.execPath, [cli, 'workflow', 'runs', 'result', token], { encoding: 'utf8', env: cliEnv(f) });
  assert.equal(human.status, 1, human.stdout + human.stderr);
  assert.ok(human.stdout.includes(`  add       bullswarm workflow add ${token} --steps part.json, then bullswarm workflow wait ${token} <added ids>`), human.stdout);
  assert.doesNotMatch(human.stdout, /plan export|plan revise/);
  assert.doesNotMatch(human.stdout, /# requirements|# verified/);
  const summary = JSON.parse(spawnSync(process.execPath, [cli, 'workflow', 'runs', 'result', token, '--summary'], { encoding: 'utf8', env: cliEnv(f) }).stdout);
  assert.equal(Object.hasOwn(summary.handback.options, 'continue'), false);
  assert.match(summary.handback.options.add, /^bullswarm workflow add /);
  const shown = spawnSync(process.execPath, [cli, 'workflow', 'runs', 'show', token], { encoding: 'utf8', env: cliEnv(f) });
  assert.equal(shown.status, 0, shown.stdout + shown.stderr);
  assert.doesNotMatch(shown.stdout, /# requirements/);
  assert.match(shown.stdout, /# actions {2}0\/2 succeeded/);
});

test('plan validate lists a v3 program\'s gates and loops', (t) => {
  const f = fixture(t);
  const plan = join(f.root, 'plan.json');
  writeFileSync(plan, JSON.stringify({
    schemaVersion: V3,
    steps: [
      { id: 'fix', prompt: 'Fix the acme widget.' },
      { id: 'check', dependsOn: ['fix'], prompt: 'Check it.', answer: { type: 'object', required: ['passed'], properties: { passed: { type: 'boolean' } } } },
      { id: 'ship', dependsOn: ['approve'], prompt: 'Ship it.' },
    ],
    loops: [{ id: 'polish', steps: ['fix', 'check'], until: { step: 'check', field: 'passed' }, maxRounds: 3 }],
    gates: [{ id: 'approve', dependsOn: ['polish'], note: 'Read the widget' }],
  }));
  const out = spawnSync(process.execPath, [cli, 'workflow', 'plan', 'validate', 'Ship the acme widget', '--program', plan, '--cwd', f.workspace], { encoding: 'utf8', env: cliEnv(f) });
  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.match(out.stdout, /✓ program v3 valid: 3 steps, 1 gate, 1 loop \(nothing launched\)/);
  assert.match(out.stdout, /  check +analyze\/medium answer after fix\n/);
  assert.match(out.stdout, /  gate approve +after polish · waits for you · Read the widget/);
  assert.match(out.stdout, /  loop polish +steps fix, check · until check\.passed is true · at most 3 rounds/);
  assert.doesNotMatch(out.stdout, /affects|requirement/);
});

test('a detached v3 launch says where the run stops for you and points to workflow add', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'bullswarm-add-launch-'));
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
  writeFileSync(plan, JSON.stringify({
    schemaVersion: V3,
    steps: [{ id: 'draft', prompt: 'Draft the acme brief.' }, { id: 'post', dependsOn: ['approve'], prompt: 'Post it.' }],
    gates: [{ id: 'approve', dependsOn: ['draft'] }],
  }));
  const env = { ...process.env, BULLSWARM_HOME: home, BULLSWARM_DEPTH: '0', BULLSWARM_NO_PACKAGED_PROVIDERS: '1' };
  const out = spawnSync(process.execPath, [cli, 'workflow', 'goal', 'Post the acme brief', '--cwd', workspace, '--program', plan, '--json'], { encoding: 'utf8', env, cwd: workspace, timeout: 60_000 });
  assert.equal(out.status, 0, out.stdout + out.stderr);
  const launched = JSON.parse(out.stdout);
  // Let the detached kernel park before the folder goes away.
  const statePath = join(home, 'workflows', launched.runId, 'state.json');
  for (let i = 0; i < 300; i += 1) {
    try { if (['waiting', 'completed', 'partial', 'failed'].includes(JSON.parse(readFileSync(statePath, 'utf8')).lifecycle.status)) break; } catch { /* mid-write */ }
    await new Promise((done) => setTimeout(done, 50));
  }
  t.after(() => removeSettled(root, { homes: [home] }));
  const token = launched.shortId ?? launched.runId;
  assert.equal(launched.observe.add, `bullswarm workflow add ${token} --steps part.json`);
  assert.equal(Object.hasOwn(launched.observe, 'plan'), false);
  assert.equal(launched.instructions.callerPlanner.command, `bullswarm workflow add ${token} --steps part.json`);
  assert.match(launched.instructions.callerPlanner.purpose, new RegExp(`The run stops for you at gate approve: watch --until trouble wakes you there, and bullswarm workflow continue ${token} <id> moves it on`));
  assert.doesNotMatch(launched.instructions.callerPlanner.purpose, /never waits/);
});

test('advisories ride inside the JSON in --json mode and print once, on stderr, in human mode', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'bullswarm-advisory-'));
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
  writeFileSync(plan, JSON.stringify({
    schemaVersion: V3,
    steps: [{ id: 'docs', prompt: 'Write the acme docs.', lane: 'build', effort: 'high', files: ['README.md'] }],
  }));
  const env = { ...process.env, BULLSWARM_HOME: home, BULLSWARM_DEPTH: '0', BULLSWARM_NO_PACKAGED_PROVIDERS: '1' };
  const run = (...args) => spawnSync(process.execPath, [cli, 'workflow', ...args], { encoding: 'utf8', env, cwd: workspace, timeout: 60_000 });
  const lines = (text) => text.split('\n').filter((line) => line.startsWith('advisory: docs-at-high'));
  const settle = async (runId) => {
    const statePath = join(home, 'workflows', runId, 'state.json');
    for (let i = 0; i < 300; i += 1) {
      try { if (['waiting', 'completed', 'partial', 'failed'].includes(JSON.parse(readFileSync(statePath, 'utf8')).lifecycle.status)) return; } catch { /* mid-write */ }
      await new Promise((done) => setTimeout(done, 50));
    }
  };
  // The detached kernels keep writing after their runs settle.
  t.after(() => removeSettled(root, { homes: [home] }));

  const json = run('goal', 'Write the acme docs', '--cwd', workspace, '--program', plan, '--json');
  assert.equal(json.status, 0, json.stdout + json.stderr);
  const launched = JSON.parse(json.stdout);
  assert.equal(lines(json.stdout + json.stderr).length, 0, 'no advisory text on any stream in --json mode');
  assert.deepEqual(launched.advisories.map((item) => item.code), ['docs-at-high']);
  assert.equal(typeof launched.advisories[0].message, 'string');
  await settle(launched.runId);

  const human = run('goal', 'Write the acme docs', '--cwd', workspace, '--program', plan);
  assert.equal(human.status, 0, human.stdout + human.stderr);
  assert.equal(lines(human.stderr).length, 1, human.stderr);
  assert.equal(lines(human.stdout).length, 0, 'human launch prints advisories on stderr only');
  const token = human.stdout.match(/wf-[a-z0-9-]+/)?.[0];
  if (token) await settle(token);

  const validateJson = run('plan', 'validate', 'Write the acme docs', '--program', plan, '--cwd', workspace, '--json');
  assert.equal(validateJson.status, 0, validateJson.stdout + validateJson.stderr);
  assert.equal(lines(validateJson.stdout + validateJson.stderr).length, 0);
  assert.deepEqual(JSON.parse(validateJson.stdout).advisories.map((item) => item.code), ['docs-at-high']);

  const validateHuman = run('plan', 'validate', 'Write the acme docs', '--program', plan, '--cwd', workspace);
  assert.equal(validateHuman.status, 0, validateHuman.stdout + validateHuman.stderr);
  assert.equal(lines(validateHuman.stderr).length, 1, 'plan validate prints each advisory once, on stderr');
  assert.equal(lines(validateHuman.stdout).length, 0);
});

test('a v3 run with no gate or loop says it never stops for you; a completed v3 run\'s result and resume point to add, never to plan revise', async (t) => {
  const plain = v3LaunchInstruction({ gates: [], loops: [] }, 'acme01');
  assert.match(plain.purpose, /It declares no gate or loop, so it never stops for you/);
  const both = v3LaunchInstruction({ gates: [{ id: 'approve', when: { step: 'merge', field: 'hasUncertain', equals: true } }], loops: [{ id: 'polish', maxRounds: 3 }] }, 'acme01');
  assert.match(both.purpose, /stops for you at gate approve \(unless its condition does not hold\), loop polish if its 3 rounds run out/);
  const f = fixture(t);
  const run = await launch(f, { schemaVersion: V3, steps: [{ id: 'draft', prompt: 'Draft the acme brief.' }] }, fakeDispatch());
  assert.equal(run.result.status, 'completed');
  const human = spawnSync(process.execPath, [cli, 'workflow', 'runs', 'result', run.shortId], { encoding: 'utf8', env: cliEnv(f) });
  assert.equal(human.status, 0, human.stdout + human.stderr);
  assert.doesNotMatch(human.stdout, /# requirements|# verified|plan export|plan revise/);
  const resumed = spawnSync(process.execPath, [cli, 'workflow', 'resume', run.shortId, '--json'], { encoding: 'utf8', env: cliEnv(f) });
  assert.equal(resumed.status, 1, resumed.stdout + resumed.stderr);
  const next = JSON.parse(resumed.stdout).next;
  assert.deepEqual(next, {
    result: `bullswarm workflow runs result ${run.shortId} --json --summary`,
    add: `bullswarm workflow add ${run.shortId} --steps part.json`,
    rerun: `bullswarm workflow step rerun ${run.shortId} <step>`,
  });
});

// --- review fixes ------------------------------------------------------------------

// Every console line a verb prints, while it runs.
async function captured(fn) {
  const out = [];
  const log = console.log;
  const error = console.error;
  console.log = (...args) => out.push(args.join(' '));
  console.error = (...args) => out.push(args.join(' '));
  try { return { code: await fn(), text: out.join('\n') }; } finally { console.log = log; console.error = error; }
}

test('add on a cancelled run never runs again an act step the cancel stopped after its worker started, and says so', async (t) => {
  const f = fixture(t);
  const calls = [];
  let hold = true;
  // An outward step whose worker starts, then is stopped by the cancel.
  const dispatch = async (options) => {
    const files = options.paths(1);
    calls.push(options.action.id);
    const record = { ordinal: 1, pool: 'acme-pool', model: 'acme-model', status: 'running', startedAt: new Date().toISOString(), taskFile: files.taskFile, outFile: files.outFile };
    writeFileSync(files.taskFile, options.taskText);
    options.onAttempt?.('started', record);
    if (options.action.id === 'post' && hold) {
      hold = false;
      writeFileSync(files.outFile, 'partial');
      await new Promise((done) => { const poll = setInterval(() => { if (options.shouldCancel?.()) { clearInterval(poll); done(); } }, 5); });
      Object.assign(record, { status: 'cancelled', finishedAt: new Date().toISOString(), failureKind: 'cancelled', outputFile: files.outFile });
      options.onAttempt?.('finished', record);
      return { ok: false, status: 'cancelled', failureKind: 'cancelled', attempts: [record], verdict: { ok: false, why: 'cancelled' } };
    }
    writeFileSync(files.outFile, `delivered ${options.action.id}`);
    Object.assign(record, { status: 'succeeded', finishedAt: new Date().toISOString() });
    options.onAttempt?.('finished', record);
    return { ok: true, status: 'succeeded', attempts: [record], verdict: { ok: true, outFile: files.outFile } };
  };
  const running = launch(f, { schemaVersion: V3, steps: [{ id: 'post', prompt: 'Post the acme notice.', deliverable: 'outward', retry: 0 }] }, dispatch);
  let runDir = null;
  for (let i = 0; i < 300 && !(runDir && calls.includes('post')); i += 1) {
    await new Promise((done) => setTimeout(done, 10));
    try { runDir = join(f.bullswarmDir, 'workflows', readdirSync(join(f.bullswarmDir, 'workflows'))[0]); } catch { runDir = null; }
  }
  writeFileSync(join(runDir, 'cancellation.json'), JSON.stringify({ requested: true, requestedAt: new Date().toISOString(), reason: 'caller cancelled' }));
  const cancelled = await running;
  assert.equal(cancelled.result.status, 'cancelled');
  assert.equal(statusOf(readState(cancelled), 'post'), 'cancelled');

  const file = join(f.root, 'note.json');
  writeFileSync(file, JSON.stringify({ steps: [{ id: 'note', prompt: 'Note it.' }] }));
  const relaunched = [];
  const printed = await captured(() => wfAdd({ rest: [cancelled.runId], steps: file, wait: '0' }, {
    bullswarmDir: f.bullswarmDir, helpText: () => '', flagErrors: () => null, routeIssues: () => [],
    launchDetachedResume: async (_doc, runId) => { relaunched.push(runId); return { action: 'goal-resumed', runId }; },
  }));
  assert.equal(printed.code, 0, printed.text);
  assert.match(printed.text, /reopened the cancelled run; its earlier result is archived\n/);
  assert.match(printed.text, /not run again \(act step, may have acted\): post/);
  const reopened = readEvents(runDir).findLast((event) => event.type === 'workflow.reopened');
  assert.deepEqual([reopened.payload.requeued, reopened.payload.keptCancelled], [[], ['post']]);
  assert.equal(statusOf(readState(cancelled), 'post'), 'cancelled');

  calls.length = 0;
  await resume(f, cancelled.runId, dispatch);
  assert.deepEqual(calls, ['note']);
  assert.equal(statusOf(readState(cancelled), 'post'), 'cancelled');
});

test('add refuses a check whose independentOf names a step that already ran on the only provider left', async (t) => {
  const f = fixture(t);
  const one = [connector('acme-pool')];
  const run = await launch(f, findProgram(), fakeDispatch(script, { pools: one }));
  assert.deepEqual(run.waiting.map((entry) => entry.id), ['review']);
  const before = readState(run);
  const actionsOf = (fragment) => fragment.steps.map((step) => ({ ...step, lane: 'analyze', effort: 'medium' }));
  // plan revise and step rerun keep their checks: recorded work counts only under a run pin there.
  assert.deepEqual(routeIssuesForPools({ actions: actionsOf(checkFragment(['f1'])) }, one, { state: before }), []);
  const hook = (pools) => (actions, _doc, state) => routeIssuesForPools({ actions }, pools, { state, recordedWork: true });
  const refused = await addV3Steps({ bullswarmDir: f.bullswarmDir, token: run.shortId, fragment: checkFragment(['f1']), waitMs: 0, relaunch: noRelaunch, routeIssues: hook(one) });
  assert.deepEqual([refused.code, refused.status], [2, 'rejected'], JSON.stringify(refused));
  assert.deepEqual(refused.issues, [
    'step check-f1: its route is independent of find, whose work ran on provider acme-pool, and every enabled pool that could run it (analyze/medium work) uses that provider; enable a pool of another provider or drop independentOf',
  ]);
  const after = readState(run);
  assert.equal(after.program.revision, before.program.revision);
  assert.deepEqual(after.actions.map((action) => action.id), before.actions.map((action) => action.id));
  // A second provider leaves a pool, so the same check is added.
  const two = [connector('acme-pool'), connector('initech-pool')];
  const added = await addV3Steps({ bullswarmDir: f.bullswarmDir, token: run.shortId, fragment: checkFragment(['f1']), waitMs: 0, relaunch: noRelaunch, routeIssues: hook(two) });
  assert.equal(added.status, 'applied', JSON.stringify(added));
});

test('the CLI add checks independentOf against the providers that already did the work (exit 2, run unchanged)', async (t) => {
  const f = fixture(t);
  const echo = JSON.parse(readFileSync(new URL('../src/providers/echo/connector.json', import.meta.url), 'utf8'));
  mkdirSync(join(f.bullswarmDir, 'connectors'), { recursive: true });
  writeFileSync(join(f.bullswarmDir, 'connectors', 'echo.json'), JSON.stringify(echo));
  writeFileSync(join(f.bullswarmDir, 'state.json'), JSON.stringify({ version: 1, pools: { echo: { enabled: true } }, incumbents: {}, decisionLog: [], config: { depthLimit: 2 } }));
  // find's work ran on the home's only pool.
  const run = await launch(f, findProgram(), fakeDispatch(script, { pools: [connector('echo')] }));
  const before = readState(run);
  const file = join(f.root, 'checks.json');
  writeFileSync(file, JSON.stringify(checkFragment(['f1'])));
  const env = { ...cliEnv(f), BULLSWARM_NO_PACKAGED_PROVIDERS: '1' };
  const out = spawnSync(process.execPath, [cli, 'workflow', 'add', run.shortId, '--steps', file], { encoding: 'utf8', env });
  assert.equal(out.status, 2, out.stdout + out.stderr);
  assert.match(out.stderr, new RegExp(`✗ nothing added to ${run.shortId} \\(run unchanged\\)`));
  assert.match(out.stderr, /step check-f1: its route is independent of find, whose work ran on provider \S+, and every enabled pool that could run it \(analyze\/medium work\) uses that provider/);
  assert.equal(readState(run).program.revision, before.program.revision);
});

test('a v3 step whose route left no pool is handed back without retry or rerun, pointing to add, accept and another provider', async (t) => {
  const f = fixture(t);
  const program = {
    schemaVersion: V3,
    steps: [
      { id: 'find', prompt: 'Find claims in the acme notes.', answer: findingsAnswer },
      { id: 'check-f1', dependsOn: ['find'], route: { independentOf: ['find'] }, prompt: 'Check finding f1.', answer: confirmAnswer },
    ],
  };
  const run = await launch(f, program, fakeDispatch(script, { pools: [connector('acme-pool')] }));
  assert.equal(run.result.status, 'partial');
  const check = readState(run).actions.find((action) => action.id === 'check-f1');
  assert.equal(check.lastFailure.kind, 'unavailable');
  const human = spawnSync(process.execPath, [cli, 'workflow', 'runs', 'result', run.shortId], { encoding: 'utf8', env: cliEnv(f) });
  assert.equal(human.status, 1, human.stdout + human.stderr); // a partial run's result exits 1
  assert.doesNotMatch(human.stdout, /^ {2}retry /m);
  assert.doesNotMatch(human.stdout, /^ {2}rerun /m);
  assert.match(human.stdout, /^ {2}add {7}bullswarm workflow add /m);
  assert.match(human.stdout, new RegExp(`^ {2}accept {4}bullswarm workflow step accept ${run.shortId} check-f1 `, 'm'));
  assert.match(human.stdout, /^ {2}no pool {3}check-f1: no pool passes its route at its tier, so resume and step rerun fail the same way until the pools change/m);
  const summary = JSON.parse(spawnSync(process.execPath, [cli, 'workflow', 'runs', 'result', run.shortId, '--summary'], { encoding: 'utf8', env: cliEnv(f) }).stdout);
  assert.deepEqual(Object.keys(summary.handback.options), ['add', 'accept', 'noPool', 'takeOver', 'restart']);

  // Any other failure a retry can fix keeps its retry and rerun.
  const g = fixture(t);
  const crashed = await launch(g, program, fakeDispatch((id, turn) => (id === 'check-f1' ? { fail: 'process' } : script(id, turn))));
  const other = JSON.parse(spawnSync(process.execPath, [cli, 'workflow', 'runs', 'result', crashed.shortId, '--summary'], { encoding: 'utf8', env: cliEnv(g) }).stdout);
  assert.deepEqual(Object.keys(other.handback.options), ['add', 'retry', 'rerun', 'accept', 'takeOver', 'restart']);
});

test('wait on a step behind a waiting gate names the gate and its continue command', async (t) => {
  const f = fixture(t);
  const run = await launch(f, findProgram(), fakeDispatch(script));
  const stopped = await waitV3Nodes({ bullswarmDir: f.bullswarmDir, token: run.shortId, ids: ['report'], pollMs: 10 });
  assert.deepEqual([stopped.code, stopped.status], [1, 'stopped']);
  assert.deepEqual(stopped.waitingFor.map((node) => [node.type, node.id, node.status, node.next]),
    [['gate', 'review', 'waiting', `bullswarm workflow continue ${run.shortId} review`]]);
  const human = spawnSync(process.execPath, [cli, 'workflow', 'wait', run.shortId, 'report'], { encoding: 'utf8', env: cliEnv(f) });
  assert.equal(human.status, 1, human.stdout + human.stderr);
  assert.match(human.stdout, /the run is waiting; not every id finished\. See bullswarm workflow runs show \S+\n {2}waiting {2}gate review · Add one check per finding, then continue\n {2}continue bullswarm workflow continue \S+ review\n/);
  const json = JSON.parse(spawnSync(process.execPath, [cli, 'workflow', 'wait', run.shortId, 'report', '--json'], { encoding: 'utf8', env: cliEnv(f) }).stdout);
  assert.equal(json.waitingFor[0].next, `bullswarm workflow continue ${run.shortId} review`);
});

// QA37 (0.37.0): a step added to a phase the run already has joins that
// phase. The stored stage kept its old members, so the new state failed
// validation ("presentation is missing program action ...").
test('add a step whose phase names a phase the run already has: the step joins that phase and the state validates', async (t) => {
  const f = fixture(t);
  const program = {
    schemaVersion: V3,
    steps: [
      { id: 'draft', phase: 'write', prompt: 'Draft the acme brief.' },
      { id: 'review', phase: 'review', dependsOn: ['draft'], prompt: 'Review the acme brief.' },
    ],
  };
  const run = await launch(f, program, fakeDispatch());
  assert.equal(run.result.status, 'completed');
  const fragment = { steps: [{ id: 'review-again', phase: 'review', dependsOn: ['draft'], prompt: 'Review the acme brief again.' }] };
  const added = await addV3Steps({ bullswarmDir: f.bullswarmDir, token: run.shortId, fragment, waitMs: 0, relaunch: noRelaunch });
  assert.equal(added.status, 'applied', JSON.stringify(added));
  const state = readState(run);
  assert.equal(validateV2DurableState(state), true);
  const stage = state.presentation.stages.find((entry) => entry.actionIds.includes('review'));
  assert.deepEqual(stage.actionIds, ['review', 'review-again']);
  assert.equal(stage.completedAt, null);
  const next = await resume(f, run.runId, fakeDispatch());
  assert.equal(next.result.status, 'completed');
  assert.equal(statusOf(readState(run), 'review-again'), 'succeeded');
});

// QA37 (0.37.0): a step no pool took had null routeWhy and routeCandidates in
// result.json, so the reason could not be read from the run's own record.
test('a step whose route left no pool records routeWhy and each pool\'s reason in its failure and in result.json', async (t) => {
  const f = fixture(t);
  const program = {
    schemaVersion: V3,
    steps: [
      { id: 'find', prompt: 'Find claims in the acme notes.', answer: findingsAnswer },
      { id: 'check-f1', dependsOn: ['find'], route: { independentOf: ['find'] }, prompt: 'Check finding f1.', answer: confirmAnswer },
    ],
  };
  const run = await launch(f, program, fakeDispatch(script, { pools: [connector('acme-pool')] }));
  assert.equal(run.result.status, 'partial');
  const check = readState(run).actions.find((action) => action.id === 'check-f1');
  assert.match(check.lastFailure.route.why, /^no eligible pool under the step's route \(independent of find \(providers acme-pool\)\): every pool that could run it \(analyze\/medium work\) shares a provider with find/);
  assert.deepEqual(check.lastFailure.route.candidates, [{ pool: 'acme-pool', provider: 'acme-pool', excluded: 'shares provider acme-pool with find' }]);
  const result = JSON.parse(readFileSync(join(run.runDir, 'result.json'), 'utf8'));
  const step = result.actions.find((action) => action.id === 'check-f1');
  assert.equal(step.routeWhy, check.lastFailure.route.why);
  assert.deepEqual(step.routeCandidates, check.lastFailure.route.candidates);
  assert.equal(step.failure.message, check.lastFailure.message);
});

// QA37 (0.37.0): the summary said `retryable: true` for a step whose route
// left no pool while its noPool option said a rerun fails the same way, and
// `answerChecked: 5` beside an `answerCheckedSteps` of four names.
test('a no-pool step reads retryable false with noPool true in result.json and the summary; answerCheckedSteps names every checked step', async (t) => {
  const f = fixture(t);
  const checks = ['f1', 'f2', 'f3', 'f4', 'f5'].map((id) => ({ id: `check-${id}`, prompt: `Check finding ${id}.`, answer: confirmAnswer }));
  const program = {
    schemaVersion: V3,
    steps: [
      ...checks,
      { id: 'review', dependsOn: ['check-f1'], route: { independentOf: ['check-f1'] }, prompt: 'Review the acme checks.', answer: confirmAnswer },
    ],
  };
  const run = await launch(f, program, fakeDispatch(() => ({ answer: { confirmed: true } }), { pools: [connector('acme-pool')] }));
  assert.equal(run.result.status, 'partial');
  const result = JSON.parse(readFileSync(join(run.runDir, 'result.json'), 'utf8'));
  assert.deepEqual(result.handback.unfinished.map(({ id, retryable, noPool }) => ({ id, retryable, noPool })), [{ id: 'review', retryable: false, noPool: true }]);
  const summary = JSON.parse(spawnSync(process.execPath, [cli, 'workflow', 'runs', 'result', run.shortId, '--summary'], { encoding: 'utf8', env: cliEnv(f) }).stdout);
  const [row] = summary.handback.unfinished;
  assert.deepEqual([row.id, row.retryable, row.noPool], ['review', false, true]);
  assert.equal(summary.proof.answerChecked, 5);
  assert.deepEqual(summary.proof.answerCheckedSteps, checks.map((step) => step.id));
  assert.match(summary.handback.options.noPool, /^review: no pool passes its route at its tier/);
});

test('wait and watch read a step\'s deliverable from its attempt: carried work says carried, never produced', () => {
  const stateWith = (deliverable) => ({
    program: { actions: [{ id: 'draft', deliverable: { type: 'files' } }], control: {} },
    actions: [{ id: 'draft', status: 'succeeded', supersededAttempts: 0 }],
    attempts: [{ actionId: 'draft', ordinal: 1, status: 'succeeded', pool: 'acme-pool', model: 'acme-model', deliverable }],
  });
  const factOf = (deliverable) => waitFacts(stateWith(deliverable), ['draft']).nodes[0];
  const carried = factOf({ type: 'files', gated: false, produced: null, carried: true });
  assert.deepEqual(carried.deliverable, { type: 'files', produced: null, carried: true });
  assert.match(waitFactLines(carried)[0], /deliverable files carried from an earlier attempt/);
  assert.doesNotMatch(waitFactLines(carried)[0], /produced/);
  const made = factOf({ type: 'files', gated: true, produced: true });
  assert.deepEqual(made.deliverable, { type: 'files', produced: true });
  assert.match(waitFactLines(made)[0], /deliverable files produced/);
  // Not gated (no snapshot): nothing was checked, so nothing is claimed.
  const unchecked = factOf({ type: 'files', gated: false, produced: null });
  assert.deepEqual(unchecked.deliverable, { type: 'files', produced: null });
  assert.doesNotMatch(waitFactLines(unchecked)[0], /produced|carried/);

  const line = renderWatchEvent({ type: 'action.finished', actionId: 'draft', status: 'succeeded', durationSec: 5, carried: true });
  assert.match(line, /draft finished · .*deliverable carried from an earlier attempt/);
  assert.doesNotMatch(renderWatchEvent({ type: 'action.finished', actionId: 'draft', status: 'succeeded', durationSec: 5 }), /carried/);
});
