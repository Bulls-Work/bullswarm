// `workflow step cancel`: withdraw a step that has not started from a v3 run,
// through the revision queue. Made-up names only.

import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createV2GoalDocument, validateV2DurableState } from '../src/workflow/v2-state.js';
import { runV2AutonomousWorkflow } from '../src/workflow/v2-runtime.js';
import { dispatchV2Action } from '../src/workflow/v2-dispatch.js';
import { implicitV3Requirements } from '../src/workflow/program-v3.js';
import { createRevisionRequest, exportV2Plan, planV2Revision } from '../src/workflow/v2-revision.js';
import { planStepWithdrawal } from '../src/workflow/step-withdraw.js';
import { acceptV2Step, cancelV2Step, rerunV2Step } from '../src/workflow/cli-step-verbs.js';
import { addV3Steps, continueV2Run, waitV3Nodes } from '../src/workflow/cli-steps.js';
import { FINDINGS_ANSWER } from '../src/workflow/dry-loops.js';
import { pauseV2Run, reviseV2Program, unpauseV2Run } from '../src/workflow/run-control.js';

const cli = resolve('bin/bullswarm.js');
const V3 = 'bullswarm.workflow.program.v3';
const readState = (run) => JSON.parse(readFileSync(join(run.runDir, 'state.json'), 'utf8'));
const statusOf = (state, id) => state.actions.find((action) => action.id === id)?.status;
const noRelaunch = async (runId) => ({ action: 'goal-resumed', runId });

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'bullswarm-step-cancel-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, 'repo');
  const bullswarmDir = join(root, 'home');
  mkdirSync(workspace); mkdirSync(bullswarmDir);
  execFileSync('git', ['init', '-q', workspace]);
  writeFileSync(join(workspace, 'README.md'), 'acme\n');
  execFileSync('git', ['-C', workspace, 'add', '.']);
  execFileSync('git', ['-C', workspace, '-c', 'user.name=Acme Dev', '-c', 'user.email=dev@example.com', 'commit', '-qm', 'seed']);
  const goal = 'Check the acme notes';
  const goalDocument = createV2GoalDocument({
    goal, cwd: workspace, requirements: implicitV3Requirements(goal),
    settings: { executionMode: 'program', workspaceMode: 'shared', scout: false, plannerMode: 'caller', concurrency: 2 },
  });
  return { root, workspace, bullswarmDir, goalDocument };
}

const response = (program) => ({ schemaVersion: 'bullswarm.workflow.planner-response.v2', kind: 'program', summary: 'Withdraw a step.', program });

const connector = (name) => ({
  name, lanes: ['analyze', 'build', 'chore'], enabled: true, spawn: { cmd: ['fake'] },
  modelSelection: { flag: '--model' },
  strategyAssignments: Object.fromEntries(['low', 'medium', 'high'].map((tier) => [tier, { pool: name, model: 'acme-model' }])),
});

// The real dispatch with a fake worker; `script(actionId, turn)` returns {answer?, fail?, sleepMs?}.
function fakeDispatch(script = () => ({}), { seen = [] } = {}) {
  const core = { config: { depthLimit: 2 }, pools: {}, incumbents: {}, decisionLog: [] };
  const turns = new Map();
  return (options) => {
    seen.push(options.action.id);
    return dispatchV2Action({
      ...options,
      pools: [connector('acme-pool'), connector('initech-pool')],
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
const cliEnv = (f) => {
  const env = { ...process.env, BULLSWARM_HOME: f.bullswarmDir };
  delete env.BULLSWARM_DEPTH;
  return env;
};
const cancel = (f, token, step, extra = {}) => cancelV2Step({ bullswarmDir: f.bullswarmDir, token, stepId: step, waitMs: 0, relaunch: noRelaunch, ...extra });

// find, then a gate the caller passes, then report and extra behind it.
const parkedProgram = () => ({
  schemaVersion: V3,
  steps: [
    { id: 'find', prompt: 'Find claims in the acme notes.' },
    { id: 'report', dependsOn: ['review'], prompt: 'Report on the acme claims.' },
    { id: 'extra', dependsOn: ['review'], prompt: 'Add more on the acme claims.' },
  ],
  gates: [{ id: 'review', dependsOn: ['find'], note: 'Look, then continue' }],
});

// Waits until the run has a running step; returns its runId.
async function runningRun(f) {
  for (let i = 0; i < 200; i += 1) {
    await new Promise((done) => setTimeout(done, 20));
    try {
      const dir = join(f.bullswarmDir, 'workflows');
      const [name] = readdirSync(dir);
      const state = JSON.parse(readFileSync(join(dir, name, 'state.json'), 'utf8'));
      if (state.actions.some((action) => action.status === 'running')) return state.runId;
    } catch { /* not written yet */ }
  }
  throw new Error('the run never started a step');
}

test('a pending step of a parked run is withdrawn at once: status removed, the state validates, the run finishes without it', async (t) => {
  const f = fixture(t);
  const seen = [];
  const run = await launch(f, parkedProgram(), fakeDispatch(() => ({}), { seen }));
  assert.deepEqual(run.waiting.map((entry) => entry.id), ['review']);
  const relaunched = [];
  const result = await cancel(f, run.shortId, 'extra', { relaunch: async (runId) => { relaunched.push(runId); return { action: 'goal-resumed', runId }; } });
  assert.equal(result.status, 'applied', JSON.stringify(result));
  assert.equal(result.code, 0);
  assert.equal(result.appliedBy, 'offline');
  assert.deepEqual(result.withdrawn, ['extra']);
  assert.deepEqual(result.dependents, []);
  assert.deepEqual(relaunched, [run.runId]);
  const state = readState(run);
  assert.equal(validateV2DurableState(structuredClone(state)), true);
  assert.equal(statusOf(state, 'extra'), 'removed');
  assert.equal(state.revisions.at(-1).source, 'step-cancel');
  assert.deepEqual(state.revisions.at(-1).changes.removed, ['extra']);
  const passed = await continueV2Run({ bullswarmDir: f.bullswarmDir, token: run.shortId, nodeId: 'review', waitMs: 0, relaunch: noRelaunch });
  assert.equal(passed.code, 0, JSON.stringify(passed));
  const done = await resume(f, run.runId, fakeDispatch(() => ({}), { seen }));
  assert.equal(done.result.status, 'completed', done.result.reason);
  assert.deepEqual(seen, ['find', 'report'], 'extra never ran');
});

test('a pending step of a live run is withdrawn by its kernel, and the run completes without it', async (t) => {
  const f = fixture(t);
  const seen = [];
  const program = { schemaVersion: V3, steps: [{ id: 'slow', prompt: 'Take a while on the acme notes.' }, { id: 'tail', dependsOn: ['slow'], prompt: 'Summarise the acme notes.' }] };
  const running = launch(f, program, fakeDispatch((id) => (id === 'slow' ? { sleepMs: 800 } : {}), { seen }));
  const runId = await runningRun(f);
  const result = await cancelV2Step({ bullswarmDir: f.bullswarmDir, token: runId, stepId: 'tail', waitMs: 5000, pollMs: 20, relaunch: async () => { throw new Error('a live kernel is never relaunched'); } });
  assert.equal(result.status, 'applied', JSON.stringify(result));
  assert.equal(result.appliedBy, 'kernel');
  const run = await running;
  assert.equal(run.result.status, 'completed', run.result.reason);
  assert.deepEqual(seen, ['slow']);
  assert.equal(statusOf(run.state, 'tail'), 'removed');
});

test('a running step and a finished step are refused with exit 1, and nothing changes', async (t) => {
  const f = fixture(t);
  const program = { schemaVersion: V3, steps: [{ id: 'slow', prompt: 'Take a while on the acme notes.' }, { id: 'tail', dependsOn: ['slow'], prompt: 'Summarise the acme notes.' }] };
  const running = launch(f, program, fakeDispatch((id) => (id === 'slow' ? { sleepMs: 600 } : {})));
  const runId = await runningRun(f);
  const busy = await cancel(f, runId, 'slow');
  assert.equal(busy.code, 1);
  assert.equal(busy.status, 'error');
  assert.match(busy.why, /step slow is running; to stop it and run it again: bullswarm workflow step restart \S+ slow; to stop the whole run: bullswarm workflow cancel \S+/);
  const run = await running;
  assert.equal(run.result.status, 'completed');
  const g = fixture(t);
  const parked = await launch(g, parkedProgram(), fakeDispatch());
  const before = readFileSync(join(parked.runDir, 'state.json'), 'utf8');
  const ran = await cancelV2Step({ bullswarmDir: g.bullswarmDir, token: parked.shortId, stepId: 'find', waitMs: 0, relaunch: noRelaunch });
  assert.equal(ran.code, 1);
  assert.match(ran.why, /step find has already run \(succeeded\) and cannot be withdrawn/);
  assert.equal(readFileSync(join(parked.runDir, 'state.json'), 'utf8'), before);
  // A finished run is refused whole.
  const finished = await cancel(f, run.shortId, 'tail');
  assert.equal(finished.code, 1);
  assert.match(finished.why, /is already completed; nothing to withdraw/);
});

test('a depended-on step is refused without --with-dependents, naming them; with it they go too in one revision', async (t) => {
  const f = fixture(t);
  const program = parkedProgram();
  program.steps.push({ id: 'more', dependsOn: ['extra'], prompt: 'More.' }, { id: 'last', dependsOn: ['more'], prompt: 'Last.' });
  const run = await launch(f, program, fakeDispatch());
  const before = readFileSync(join(run.runDir, 'state.json'), 'utf8');
  const refused = await cancel(f, run.shortId, 'extra');
  assert.equal(refused.code, 1);
  assert.equal(refused.why, `extra has dependents: more (pending), last (pending); to withdraw them too: bullswarm workflow step cancel ${run.shortId} extra --with-dependents`);
  assert.deepEqual(refused.dependents, ['more', 'last']);
  assert.equal(readFileSync(join(run.runDir, 'state.json'), 'utf8'), before, 'nothing changed');
  const out = spawnSync(process.execPath, [cli, 'workflow', 'step', 'cancel', run.shortId, 'extra', '--json'], { encoding: 'utf8', env: cliEnv(f) });
  assert.equal(out.status, 1, out.stderr);
  const document = JSON.parse(out.stdout);
  assert.equal(document.action, 'workflow-step-cancel');
  assert.equal(document.status, 'error');
  assert.deepEqual(document.dependents, ['more', 'last']);
  const taken = await cancel(f, run.shortId, 'extra', { withDependents: true });
  assert.equal(taken.status, 'applied', JSON.stringify(taken));
  assert.deepEqual(taken.withdrawn, ['extra', 'more', 'last']);
  const state = readState(run);
  assert.deepEqual(['extra', 'more', 'last'].map((id) => statusOf(state, id)), ['removed', 'removed', 'removed']);
  assert.equal(state.revisions.filter((record) => record.source === 'step-cancel').length, 1);
  assert.deepEqual(state.program.actions.find((action) => action.id === 'report').dependsOn, ['review'], 'a remaining step\'s dependsOn is never edited');
});

test('a gate or a loop that depends on the step is refused, with and without --with-dependents', async (t) => {
  const f = fixture(t);
  const passed = { type: 'object', required: ['passed'], properties: { passed: { type: 'boolean' } } };
  const program = parkedProgram();
  program.steps.push({ id: 'fix', dependsOn: ['extra'], prompt: 'Fix.' }, { id: 'check', dependsOn: ['fix'], prompt: 'Check.', answer: passed });
  program.gates.push({ id: 'signoff', dependsOn: ['report'], note: 'Sign off' });
  program.loops = [{ id: 'polish', steps: ['fix', 'check'], until: { step: 'check', field: 'passed' }, maxRounds: 2 }];
  const run = await launch(f, program, fakeDispatch());
  const before = readFileSync(join(run.runDir, 'state.json'), 'utf8');
  const gate = await cancel(f, run.shortId, 'report', { withDependents: true });
  assert.equal(gate.code, 1);
  assert.match(gate.why, /report cannot be withdrawn with its dependents: signoff is a gate, and a gate never changes/);
  const plainGate = await cancel(f, run.shortId, 'report');
  assert.match(plainGate.why, /^report has dependents: signoff \(gate\); signoff is a gate, and a gate never changes$/);
  const loop = await cancel(f, run.shortId, 'extra', { withDependents: true });
  assert.equal(loop.code, 1);
  assert.match(loop.why, /fix: step fix is in loop polish; a loop's steps never change/);
  assert.match(loop.why, /polish is a loop, and a loop never changes/);
  const member = await cancel(f, run.shortId, 'fix');
  assert.match(member.why, /^step fix is in loop polish; a loop's steps never change$/);
  const until = await cancel(f, run.shortId, 'check');
  assert.match(until.why, /^step check is what loop polish's until reads; a loop never changes$/);
  assert.equal(readFileSync(join(run.runDir, 'state.json'), 'utf8'), before, 'nothing changed');
});

test('a request queued while its step starts is rejected when the kernel applies it, and nothing changes', async (t) => {
  const f = fixture(t);
  const seen = [];
  const program = { schemaVersion: V3, steps: [{ id: 'first', prompt: 'Read the acme notes.' }, { id: 'second', dependsOn: ['first'], prompt: 'Summarise the acme notes.' }] };
  const running = launch(f, program, fakeDispatch((id) => ({ sleepMs: id === 'first' ? 300 : 900 }), { seen }));
  const runId = await runningRun(f);
  const runDir = join(f.bullswarmDir, 'workflows', readdirSync(join(f.bullswarmDir, 'workflows'))[0]);
  const queuedAt = JSON.parse(readFileSync(join(runDir, 'state.json'), 'utf8'));
  assert.equal(statusOf(queuedAt, 'second'), 'pending');
  const body = { baseRevision: queuedAt.program.revision, program: exportV2Plan(queuedAt).program, rerun: [], steeringIds: [], withdraw: ['second'] };
  const request = createRevisionRequest(body, { source: 'step-cancel' });
  assert.deepEqual(request.withdraw, ['second']);
  assert.equal(planV2Revision(queuedAt, request).ok, true, 'the preview passes while second has not started');
  // The kernel reads the request only once second has started.
  let started = null;
  for (let i = 0; i < 200 && !started; i += 1) {
    await new Promise((done) => setTimeout(done, 20));
    const state = JSON.parse(readFileSync(join(runDir, 'state.json'), 'utf8'));
    if (statusOf(state, 'second') === 'running') started = state;
  }
  assert.ok(started, 'second started');
  const outcome = await reviseV2Program({ bullswarmDir: f.bullswarmDir, runId, request, waitMs: 5000, pollMs: 20 });
  assert.equal(outcome.status, 'rejected');
  assert.equal(outcome.appliedBy, 'kernel');
  assert.match(outcome.record.issues[0], /^step second is running; to stop it and run it again: bullswarm workflow step restart \S+ second/);
  const run = await running;
  assert.equal(run.result.status, 'completed', run.result.reason);
  assert.equal(statusOf(run.state, 'second'), 'succeeded', 'the step ran to its end');
  assert.equal(run.state.program.revision, queuedAt.program.revision, 'the plan did not change');
  assert.deepEqual(seen, ['first', 'second']);
  // A request without the field carries none.
  assert.equal(Object.hasOwn(createRevisionRequest({ ...body, withdraw: undefined }), 'withdraw'), false);
});

test('after a withdrawal, rerun, accept, add, export, continue, wait and result work; the withdrawn id cannot be added again', async (t) => {
  const f = fixture(t);
  const program = parkedProgram();
  program.steps.push({ id: 'flaky', dependsOn: ['find'], prompt: 'Try the acme notes.', retry: 0 });
  const run = await launch(f, program, fakeDispatch((id) => (id === 'flaky' ? { fail: 'process' } : {})));
  assert.equal(statusOf(readState(run), 'flaky'), 'failed');
  const withdrawn = await cancel(f, run.shortId, 'extra');
  assert.equal(withdrawn.status, 'applied', JSON.stringify(withdrawn));

  const exported = exportV2Plan(readState(run));
  assert.deepEqual(exported.program.actions.map((action) => action.id), ['find', 'report', 'flaky']);
  const again = await addV3Steps({ bullswarmDir: f.bullswarmDir, token: run.shortId, fragment: { steps: [{ id: 'extra', dependsOn: ['find'], prompt: 'Again.' }] }, waitMs: 0, relaunch: noRelaunch });
  assert.equal(again.status, 'rejected', JSON.stringify(again));
  assert.deepEqual(again.issues, ['fragment steps[0] uses the id "extra" of a step withdrawn from the run; a withdrawn id is never used again, so give it a new id']);
  const added = await addV3Steps({ bullswarmDir: f.bullswarmDir, token: run.shortId, fragment: { steps: [{ id: 'extra-2', dependsOn: ['review'], prompt: 'Again.' }] }, waitMs: 0, relaunch: noRelaunch });
  assert.equal(added.status, 'applied', JSON.stringify(added));
  const accepted = await acceptV2Step({ bullswarmDir: f.bullswarmDir, token: run.shortId, stepId: 'flaky', reason: 'the acme notes are out of scope', waitMs: 0, relaunch: noRelaunch });
  assert.equal(accepted.status, 'applied', JSON.stringify(accepted));
  const rerun = await rerunV2Step({ bullswarmDir: f.bullswarmDir, token: run.shortId, stepId: 'find', waitMs: 0, relaunch: noRelaunch });
  assert.equal(rerun.status, 'applied', JSON.stringify(rerun));

  const resumed = await resume(f, run.runId, fakeDispatch());
  assert.deepEqual(resumed.waiting.map((entry) => entry.id), ['review']);
  const passed = await continueV2Run({ bullswarmDir: f.bullswarmDir, token: run.shortId, nodeId: 'review', waitMs: 0, relaunch: noRelaunch });
  assert.equal(passed.code, 0, JSON.stringify(passed));
  const seen = [];
  const done = await resume(f, run.runId, fakeDispatch(() => ({}), { seen }));
  assert.equal(done.result.status, 'completed', done.result.reason);
  assert.deepEqual(seen.sort(), ['extra-2', 'report']);
  const waited = await waitV3Nodes({ bullswarmDir: f.bullswarmDir, token: run.shortId, ids: ['report', 'extra-2'], pollMs: 10 });
  assert.equal(waited.code, 0, JSON.stringify(waited));
  assert.equal(validateV2DurableState(structuredClone(readState(run))), true);
  for (const args of [['runs', 'result', run.shortId], ['runs', 'show', run.shortId], ['watch', run.shortId], ['wait', run.shortId, 'report']]) {
    const out = spawnSync(process.execPath, [cli, 'workflow', ...args], { encoding: 'utf8', env: cliEnv(f) });
    assert.equal(out.status, 0, `${args.join(' ')}: ${out.stdout}${out.stderr}`);
  }
});

test('withdrawing the last open step of a paused run keeps it paused; resumed, the run completes and the step does not count', async (t) => {
  const f = fixture(t);
  const seen = [];
  const program = { schemaVersion: V3, steps: [{ id: 'slow', prompt: 'Take a while on the acme notes.' }, { id: 'tail', dependsOn: ['slow'], prompt: 'Summarise the acme notes.' }] };
  const running = launch(f, program, fakeDispatch((id) => (id === 'slow' ? { sleepMs: 400 } : {}), { seen }));
  const runId = await runningRun(f);
  await pauseV2Run({ bullswarmDir: f.bullswarmDir, runId, mode: 'drain' });
  const first = await running;
  assert.equal(first.state.lifecycle.status, 'paused');
  const out = spawnSync(process.execPath, [cli, 'workflow', 'step', 'cancel', first.shortId, 'tail'], { encoding: 'utf8', env: cliEnv(f) });
  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.equal(out.stdout, `– tail withdrawn before it started\n  resume   bullswarm workflow resume ${first.shortId}\n`);
  assert.equal(readState(first).lifecycle.status, 'paused');
  unpauseV2Run({ bullswarmDir: f.bullswarmDir, runId });
  const done = await resume(f, runId, fakeDispatch(() => ({}), { seen }));
  assert.equal(done.result.status, 'completed', done.result.reason);
  assert.deepEqual(seen, ['slow']);
  const result = JSON.parse(readFileSync(done.state.lifecycle.resultFile, 'utf8'));
  assert.notEqual(result.status, 'partial');
  assert.equal(JSON.stringify(result.counts ?? result.proof ?? {}).includes('"removed"'), false);
});

test('help names step cancel in the step overview and has its own page', () => {
  const env = { ...process.env };
  delete env.BULLSWARM_DEPTH;
  const overview = spawnSync(process.execPath, [cli, 'workflow', 'step', '--help'], { encoding: 'utf8', env });
  assert.equal(overview.status, 0);
  assert.match(overview.stdout, /cancel <runId> <step>/);
  const page = spawnSync(process.execPath, [cli, 'workflow', 'step', 'cancel', '--help'], { encoding: 'utf8', env });
  assert.equal(page.status, 0);
  assert.match(page.stdout, /bullswarm workflow step cancel <runId> <step> \[--with-dependents\] \[--wait <seconds>\] \[--json\]/);
  const usage = spawnSync(process.execPath, [cli, 'workflow', 'step', 'cancel', 'ab12cd'], { encoding: 'utf8', env });
  assert.equal(usage.status, 2);
});

// Repairs after an outside reading (findings 1 to 10).

const cliRun = (f, args, extraEnv = {}) => spawnSync(process.execPath, [cli, 'workflow', ...args], { encoding: 'utf8', env: { ...cliEnv(f), ...extraEnv } });

test('a worker may not withdraw a step of a run it did not start: exit 2, nothing changed', async (t) => {
  const f = fixture(t);
  const run = await launch(f, parkedProgram(), fakeDispatch());
  const before = readFileSync(join(run.runDir, 'state.json'), 'utf8');
  const out = cliRun(f, ['step', 'cancel', run.shortId, 'extra'], { BULLSWARM_DEPTH: '1', BULLSWARM_WORKER: 'wf-other-aaaaaa/some-step' });
  assert.equal(out.status, 2, out.stdout + out.stderr);
  assert.match(out.stderr, /refused: this command runs inside a Bullswarm worker/);
  assert.equal(readFileSync(join(run.runDir, 'state.json'), 'utf8'), before);
});

test('an unknown flag or an extra word after the step is a usage error: exit 2, nothing changed', async (t) => {
  const f = fixture(t);
  const run = await launch(f, parkedProgram(), fakeDispatch());
  const before = readFileSync(join(run.runDir, 'state.json'), 'utf8');
  const flag = cliRun(f, ['step', 'cancel', run.shortId, 'extra', '--dry-run']);
  assert.equal(flag.status, 2, flag.stdout + flag.stderr);
  assert.match(flag.stderr, /unknown flag --dry-run/);
  const word = cliRun(f, ['step', 'cancel', run.shortId, 'extra', 'report']);
  assert.equal(word.status, 2, word.stdout + word.stderr);
  assert.match(word.stderr, /usage: bullswarm workflow step cancel/);
  assert.equal(readFileSync(join(run.runDir, 'state.json'), 'utf8'), before);
});

test('a withdrawal that would leave no live step is refused, in the CLI check and when the kernel applies it', async (t) => {
  const f = fixture(t);
  const program = { schemaVersion: V3, steps: [{ id: 'only', dependsOn: ['go'], prompt: 'Read the acme notes.' }, { id: 'next', dependsOn: ['only'], prompt: 'Summarise.' }], gates: [{ id: 'go', note: 'Start when ready' }] };
  const run = await launch(f, program, fakeDispatch());
  const before = readFileSync(join(run.runDir, 'state.json'), 'utf8');
  const refused = await cancel(f, run.shortId, 'only', { withDependents: true });
  assert.equal(refused.code, 1, JSON.stringify(refused));
  assert.match(refused.why, new RegExp(`bullswarm workflow cancel ${run.shortId}`));
  assert.equal(readFileSync(join(run.runDir, 'state.json'), 'utf8'), before, 'nothing changed');
  const state = readState(run);
  const request = createRevisionRequest({ baseRevision: state.program.revision, program: exportV2Plan(state).program, rerun: [], steeringIds: [], withdraw: ['only', 'next'] }, { source: 'step-cancel' });
  const plan = planV2Revision(state, request);
  assert.equal(plan.ok, false);
  assert.ok(plan.issues.some((issue) => issue.includes(`bullswarm workflow cancel ${run.shortId}`)), plan.issues.join('; '));
  const one = await cancel(f, run.shortId, 'next');
  assert.equal(one.status, 'applied', 'one live step remains');
});

test('queued withdrawals are judged on the plan as it is now, never on their own copy of it', async (t) => {
  const f = fixture(t);
  const run = await launch(f, parkedProgram(), fakeDispatch());
  const queuedAt = readState(run);
  const request = (ids) => createRevisionRequest({ baseRevision: queuedAt.program.revision, program: exportV2Plan(queuedAt).program, rerun: [], steeringIds: [], withdraw: ids }, { source: 'step-cancel' });
  const apply = (req) => reviseV2Program({ bullswarmDir: f.bullswarmDir, runId: run.runId, request: req, waitMs: 0 });
  const first = await apply(request(['report']));
  assert.equal(first.status, 'applied', JSON.stringify(first.record));
  const second = await apply(request(['extra']));
  assert.equal(second.status, 'applied', JSON.stringify(second.record));
  const twice = await apply(request(['extra']));
  assert.equal(twice.status, 'rejected');
  assert.deepEqual(twice.record.issues, [`run ${run.shortId} has no step "extra"`]);
  // A step added meanwhile that depends on the withdrawn one.
  const g = fixture(t);
  const other = await launch(g, parkedProgram(), fakeDispatch());
  const at = readState(other);
  const late = createRevisionRequest({ baseRevision: at.program.revision, program: exportV2Plan(at).program, rerun: [], steeringIds: [], withdraw: ['extra'] }, { source: 'step-cancel' });
  const added = await addV3Steps({ bullswarmDir: g.bullswarmDir, token: other.shortId, fragment: { steps: [{ id: 'n1', dependsOn: ['extra'], prompt: 'More.' }] }, waitMs: 0, relaunch: noRelaunch });
  assert.equal(added.status, 'applied', JSON.stringify(added));
  const rejected = await reviseV2Program({ bullswarmDir: g.bullswarmDir, runId: other.runId, request: late, waitMs: 0 });
  assert.equal(rejected.status, 'rejected');
  assert.match(rejected.record.issues.join('; '), /n1 \(pending\) depends on extra/);
  for (const issue of [...twice.record.issues, ...rejected.record.issues]) assert.doesNotMatch(issue, /export|plan revise/);
});

test('when the withdrawal applied but the relaunch failed, the result keeps withdrawn, dependents, programRevision and next', async (t) => {
  const f = fixture(t);
  const run = await launch(f, parkedProgram(), fakeDispatch());
  const result = await cancel(f, run.shortId, 'extra', { relaunch: async () => { throw new Error('the kernel did not start'); } });
  assert.equal(result.code, 1);
  assert.equal(result.status, 'error');
  assert.match(result.why, /the kernel did not start/);
  assert.deepEqual(result.withdrawn, ['extra']);
  assert.deepEqual(result.dependents, []);
  assert.equal(result.programRevision, readState(run).program.revision);
  assert.equal(result.next.watch, `bullswarm workflow watch ${run.shortId} --until trouble`);
});

test('a refusal for an unknown or already withdrawn step carries runId, shortId, step, withdrawn and dependents', async (t) => {
  const f = fixture(t);
  const run = await launch(f, parkedProgram(), fakeDispatch());
  assert.equal((await cancel(f, run.shortId, 'extra')).status, 'applied');
  for (const step of ['extra', 'nope']) {
    const result = await cancel(f, run.shortId, step);
    assert.equal(result.code, 1);
    assert.equal(result.why, `run ${run.shortId} has no step "${step}"`);
    assert.equal(result.runId, run.runId);
    assert.equal(result.shortId, run.shortId);
    assert.equal(result.step, step);
    assert.deepEqual(result.withdrawn, []);
    assert.deepEqual(result.dependents, []);
  }
});

test('withdrawn steps count in no total: rollup, runs show, runs result and runs --json', async (t) => {
  const f = fixture(t);
  const run = await launch(f, parkedProgram(), fakeDispatch());
  assert.equal((await cancel(f, run.shortId, 'extra')).status, 'applied');
  await continueV2Run({ bullswarmDir: f.bullswarmDir, token: run.shortId, nodeId: 'review', waitMs: 0, relaunch: noRelaunch });
  const done = await resume(f, run.runId, fakeDispatch());
  assert.equal(done.result.status, 'completed', done.result.reason);
  const rollup = JSON.parse(readFileSync(join(run.runDir, 'rollup.json'), 'utf8'));
  assert.deepEqual(rollup.steps, { done: 2, total: 2 });
  const show = cliRun(f, ['runs', 'show', run.shortId]);
  assert.match(show.stdout, /# actions {2}2\/2 succeeded/);
  assert.match(show.stdout, /extra/, 'the step list still shows it');
  const result = cliRun(f, ['runs', 'result', run.shortId]);
  assert.match(result.stdout, /# actions {2}2\n/);
  const [listed] = JSON.parse(cliRun(f, ['runs', '--all', '--json']).stdout).runs;
  assert.deepEqual([listed.shortId, listed.actionsSucceeded, listed.actionsTotal], [run.shortId, 2, 2]);
});

test('a withdrawn step with earlier attempts says they stay in the record, singular and plural', async (t) => {
  const { withdrawnLine } = await import('../src/workflow/cli-step-verbs.js');
  assert.equal(withdrawnLine('a', 0), '– a withdrawn before it started');
  assert.equal(withdrawnLine('a', 1), '– a withdrawn; its 1 earlier attempt stays in the record');
  assert.equal(withdrawnLine('a', 2), '– a withdrawn; its 2 earlier attempts stay in the record');
  const f = fixture(t);
  const program = parkedProgram();
  program.steps.push({ id: 'flaky', dependsOn: ['find'], prompt: 'Try the acme notes.', retry: 0 });
  const run = await launch(f, program, fakeDispatch((id) => (id === 'flaky' ? { fail: 'process' } : {})));
  assert.equal((await rerunV2Step({ bullswarmDir: f.bullswarmDir, token: run.shortId, stepId: 'flaky', waitMs: 0, relaunch: noRelaunch })).status, 'applied');
  const result = await cancel(f, run.shortId, 'flaky');
  assert.equal(result.status, 'applied', JSON.stringify(result));
  assert.deepEqual(result.earlierAttempts, { flaky: 1 });
});

test('an added review whose area steps would take a withdrawn id is refused, and nothing is added', async (t) => {
  const f = fixture(t);
  const program = parkedProgram();
  program.steps.push({ id: 'rev-area-1', dependsOn: ['review'], prompt: 'Look at the acme tables.' });
  const run = await launch(f, program, fakeDispatch());
  assert.equal((await cancel(f, run.shortId, 'rev-area-1')).status, 'applied');
  const before = readState(run);
  const fragment = (id) => ({
    steps: [
      { id, dependsOn: ['find'], prompt: 'Review the acme notes.', answer: JSON.parse(JSON.stringify(FINDINGS_ANSWER)), areas: ['grammar', 'types'] },
      { id: `${id}-fix`, dependsOn: [id], prompt: 'Fix the acme notes.' },
    ],
    loops: [{ id: `${id}-loop`, steps: [id, `${id}-fix`], until: { step: id, dry: 1, nonFunctional: false, yield: false }, maxRounds: 2 }],
  });
  const add = (id) => addV3Steps({ bullswarmDir: f.bullswarmDir, token: run.shortId, fragment: fragment(id), waitMs: 0, relaunch: noRelaunch });
  const refused = await add('rev');
  assert.equal(refused.status, 'rejected', JSON.stringify(refused));
  assert.deepEqual(refused.issues, ['the fragment\'s rev makes a step "rev-area-1", the id of a step withdrawn from the run; a withdrawn id is never used again, so give it a new id']);
  assert.deepEqual(readState(run).actions, before.actions);
  const other = await add('second');
  assert.equal(other.status, 'applied', JSON.stringify(other));
});

test('a step whose kernel is gone, or that is stored as interrupted, is refused with the resume command', async (t) => {
  const f = fixture(t);
  const run = await launch(f, parkedProgram(), fakeDispatch());
  const file = join(run.runDir, 'state.json');
  const parked = readState(run);
  for (const status of ['running', 'interrupted']) {
    const state = JSON.parse(JSON.stringify(parked));
    state.actions.find((action) => action.id === 'extra').status = status;
    const plan = planStepWithdrawal(state, 'extra', { alive: false });
    assert.equal(plan.ok, false);
    assert.equal(plan.why, `step extra was interrupted and runs again when the run resumes: bullswarm workflow resume ${run.shortId}; to stop the whole run: bullswarm workflow cancel ${run.shortId}`);
  }
  const live = JSON.parse(JSON.stringify(parked));
  live.actions.find((action) => action.id === 'extra').status = 'running';
  assert.match(planStepWithdrawal(live, 'extra', { alive: true }).why, /^step extra is running; .*step restart/);
  // The command itself asks whether the run's kernel lives: this one was killed.
  const dead = spawnSync(process.execPath, ['-e', '0']).pid;
  live.lifecycle = { ...live.lifecycle, status: 'running' };
  delete live.lifecycle.waitingFor;
  live.runner = { ...live.runner, pid: dead, lastHeartbeatAt: new Date().toISOString() };
  writeFileSync(file, JSON.stringify(live));
  const refused = await cancel(f, run.shortId, 'extra');
  assert.equal(refused.code, 1);
  assert.match(refused.why, /^step extra was interrupted and runs again when the run resumes: bullswarm workflow resume /);
});

test('the group id of a review with areas is refused at once, without pointing at its reviewers', async (t) => {
  const f = fixture(t);
  const program = parkedProgram();
  program.steps.push(
    { id: 'rev', dependsOn: ['review'], prompt: 'Review the acme notes.', answer: JSON.parse(JSON.stringify(FINDINGS_ANSWER)), areas: ['grammar', 'types'] },
    { id: 'fix', dependsOn: ['rev'], prompt: 'Fix the acme notes.' },
  );
  program.loops = [{ id: 'harden', steps: ['rev', 'fix'], until: { step: 'rev', dry: 1, nonFunctional: false, yield: false }, maxRounds: 2 }];
  const run = await launch(f, program, fakeDispatch());
  const refused = await cancel(f, run.shortId, 'rev');
  assert.equal(refused.code, 1);
  assert.equal(refused.why, 'rev is a group of area reviewers (rev-area-1 to rev-area-2); they never change, so none can be withdrawn');
});
