// A CLI that refuses the reasoning level it was sent, before any work, is a
// refusal at start: the step picks again at once with the refused level
// corrected, and its one retry stays for a real failure.
// Measured 28 Nov - 5 Dec (Bullswarm weekly review 2026-12-05): command-code
// with deepseek/deepseek-v4.1-flash refused `--effort medium` with
// `Unknown effort "medium". Supported: off, low, high, max.` (exit 1, ~1.6 s),
// and 4 steps spent their one retry on the identical refusal. grok (`max`,
// 24 Nov) and agy (`conflicts with --effort=medium`, 5 Dec) did the same.
import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { watchOnce } from '../src/lib/watch.js';
import { resolveReasoningLevel } from '../src/lib/reasoning.js';
import { argvWithModel } from '../src/lib/worker-argv.js';
import { dispatchV2Action, MAX_REFUSAL_REPICKS } from '../src/workflow/v2-dispatch.js';
import { normalizeAttempt } from '../src/workflow/attempt-record.js';
import {
  countRefusalRepicks, countRetries, failureClassOf, NEEDS_YOU_LABELS, REFUSAL_TEXT,
} from '../src/workflow/step-vocabulary.js';
import * as stepVocabulary from '../src/workflow/step-vocabulary.js';
import { createV2GoalDocument } from '../src/workflow/v2-state.js';
import { runV2AutonomousWorkflow } from '../src/workflow/v2-runtime.js';
import { implicitV3Requirements } from '../src/workflow/program-v3.js';
import { V2_RETRYABLE_FAILURE_KINDS } from '../src/workflow/v2-outcome.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const readConnector = (path) => JSON.parse(readFileSync(join(root, path), 'utf8'));
const commandCode = readConnector('providers/contrib/command-code/connector.json');
const agy = readConnector('src/providers/agy/connector.json');
const grok = readConnector('src/providers/grok/connector.json');

const REFUSAL = 'Unknown effort "medium". Supported: off, low, high, max.\n';
const DEEPSEEK = 'deepseek/deepseek-v4.1-flash';

// --- watch -------------------------------------------------------------------

// A fake worker: optional stdout, optional stderr, an exit code. Never a live CLI.
function fakeWorker(base, { stdout = '', stderr = '', exitCode = 1 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'bs-reasoning-refused-'));
  const worker = join(dir, 'worker.mjs');
  writeFileSync(worker, `process.stdout.write(${JSON.stringify(stdout)}); process.stderr.write(${JSON.stringify(stderr)}); process.exit(${exitCode});\n`);
  return {
    dir,
    connector: { ...base, configDirs: [], spawn: { cmd: [process.execPath, worker, '{taskFile}'], cwdMode: 'cwd' } },
    paths: { taskFile: join(dir, 'task-1.md'), outFile: join(dir, 'out-1.md') },
  };
}

async function watchFake(base, worker, opts = {}) {
  const f = fakeWorker(base, worker);
  try {
    return await watchOnce(f.connector, 'do the step', f.dir, f.paths, {
      poolName: base.name, bullswarmDir: join(f.dir, 'home'), ...opts,
    });
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
}

const sentMedium = { requested: 'medium', applied: 'medium', source: 'connector', clamped: false };

test('watch: command-code refusing --effort medium before any work is reasoning-refused with its supported levels', async () => {
  const verdict = await watchFake(commandCode, { stderr: REFUSAL, exitCode: 1 }, { model: DEEPSEEK, reasoning: sentMedium });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.failureKind, 'reasoning-refused', verdict.why);
  assert.deepEqual(verdict.supportedLevels, ['low', 'high', 'max']);
  assert.equal(verdict.refusedLevel, 'medium');
  assert.match(verdict.why, /^command-code refused reasoning level medium \(provider said "Unknown effort "medium"\. Supported: off, low, high, max\."\)$/);
});

test('watch: a connector refusal pattern with no list gives supportedLevels null and the level sent', async () => {
  const verdict = await watchFake(agy, {
    stderr: 'Error: --model claude-opus-5-5-high conflicts with --effort=medium\n', exitCode: 1,
  }, { model: 'gemini-3-pro', reasoning: sentMedium });
  assert.equal(verdict.failureKind, 'reasoning-refused', verdict.why);
  assert.equal(verdict.supportedLevels, null);
  assert.equal(verdict.refusedLevel, 'medium');
  assert.match(verdict.why, /^agy refused reasoning level medium \(provider said "/);
});

test('watch: grok\'s recorded refusal of max reads as reasoning-refused', async () => {
  const line = '{"type":"error","message":"--effort/--reasoning-effort: unknown effort level \'max\'; use one of: xhigh, high, medium, low"}\n';
  const verdict = await watchFake(grok, { stdout: line, exitCode: 1 }, {
    model: 'grok-4.7', reasoning: { requested: 'max', applied: 'max', source: 'run', clamped: false },
  });
  assert.equal(verdict.failureKind, 'reasoning-refused', verdict.why);
  assert.equal(verdict.refusedLevel, 'max');
});

test('watch: a non-zero exit without the refusal text, or a refusal after the stream shows work, is not reasoning-refused', async () => {
  const crash = await watchFake(commandCode, { stderr: 'Error: something broke\n', exitCode: 1 }, { model: DEEPSEEK, reasoning: sentMedium });
  assert.equal(crash.ok, false);
  assert.notEqual(crash.failureKind, 'reasoning-refused');
  const tool = `${JSON.stringify({ type: 'event', event: { type: 'tool_queued', toolCallId: 't1', toolName: 'read_file', input: { file_path: 'a.txt' } } })}\n`;
  const late = await watchFake(commandCode, { stdout: tool, stderr: REFUSAL, exitCode: 1 }, { model: DEEPSEEK, reasoning: sentMedium });
  assert.equal(late.ok, false);
  assert.notEqual(late.failureKind, 'reasoning-refused', late.why);
  const clean = await watchFake(commandCode, { stderr: REFUSAL, exitCode: 0 }, { model: DEEPSEEK, reasoning: sentMedium });
  assert.notEqual(clean.failureKind, 'reasoning-refused', 'an exit 0 is never a refusal');
});

// --- resolveReasoningLevel ---------------------------------------------------

test('resolveReasoningLevel: refused levels clamp the request; none left means no flag', () => {
  const base = { connector: commandCode, tier: 'medium', model: DEEPSEEK };
  assert.deepEqual(resolveReasoningLevel(base), { requested: 'medium', applied: 'medium', source: 'connector', clamped: false });
  assert.deepEqual(resolveReasoningLevel({ ...base, refusedLevels: undefined }), resolveReasoningLevel(base));
  assert.deepEqual(resolveReasoningLevel({ ...base, refusedLevels: ['low', 'high', 'max'] }), { requested: 'medium', applied: 'low', source: 'connector', clamped: true });
  assert.deepEqual(resolveReasoningLevel({ ...base, refusedLevels: null }), { requested: 'medium', applied: null, source: 'refused', clamped: false });
  assert.deepEqual(resolveReasoningLevel({ ...base, refusedLevels: [] }), { requested: 'medium', applied: null, source: 'refused', clamped: false });
});

// --- vocabulary ----------------------------------------------------------------

test('vocabulary: reasoning-refused sits wherever model-not-in-plan does', () => {
  assert.equal(failureClassOf('reasoning-refused'), failureClassOf('model-not-in-plan'));
  assert.ok(V2_RETRYABLE_FAILURE_KINDS.includes('reasoning-refused'));
  assert.equal(typeof NEEDS_YOU_LABELS['reasoning-refused'], 'string');
  assert.equal(typeof REFUSAL_TEXT['reasoning-refused'], 'string');
});

// --- dispatch ------------------------------------------------------------------

function gitWorkspace(dir) {
  const repo = join(dir, 'repo');
  mkdirSync(repo);
  writeFileSync(join(repo, 'owned.txt'), 'base\n');
  execFileSync('git', ['init', '-q', repo]);
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test']);
  execFileSync('git', ['-C', repo, 'add', 'owned.txt']);
  execFileSync('git', ['-C', repo, 'commit', '-qm', 'base']);
  return repo;
}

const pool = (connector, model) => ({
  ...connector, lanes: ['analyze', 'build', 'chore'], enabled: true,
  strategyAssignments: { medium: { pool: connector.name, model } },
});

const action = { id: 'work', role: 'produce', lane: 'build', effort: 'medium', deliverable: { type: 'files' }, ownedFiles: ['owned.txt'] };
const good = { ok: true, why: 'ok', meta: { exitCode: 0, wallSec: 1 } };
const refused = (supportedLevels, refusedLevel = 'medium') => ({
  ok: false, failureKind: 'reasoning-refused', supportedLevels, refusedLevel,
  why: `refused reasoning level ${refusedLevel}`, meta: { exitCode: 1, wallSec: 1.6 },
});
const crashed = { ok: false, failureKind: 'process', why: 'process exited 1', meta: { exitCode: 1, wallSec: 2 } };

// `watches`: each attempt's verdict, or a function of { repo, files } that may
// write a tool call or a file first. Every attempt's argv is built from the
// level the dispatcher resolved, as watch.js builds it.
async function dispatch({ pools, watches, refusalsAlready = 0, refusedLevelsAlready = undefined }) {
  const dir = mkdtempSync(join(tmpdir(), 'bs-reasoning-refused-dispatch-'));
  const repo = gitWorkspace(dir);
  const home = join(dir, 'home');
  mkdirSync(home);
  const core = { config: { depthLimit: 2 }, pools: {}, incumbents: {}, decisionLog: [] };
  const argvs = [];
  let index = 0;
  try {
    const result = await dispatchV2Action({
      action, taskText: 'do the step', targetDir: repo,
      paths: (ordinal) => ({ taskFile: join(home, `task-${ordinal}.md`), outFile: join(home, `out-${ordinal}.md`) }),
      pools, bullswarmDir: home, maxMechanicalRetries: 1, refusalsAlready, refusedLevelsAlready,
      dependencies: {
        watchOnce: async (connector, _task, _dir, files, opts) => {
          argvs.push(argvWithModel(connector, files, opts.model, null, opts.reasoning));
          const item = watches[index++];
          if (item === undefined) throw new Error('unexpected extra attempt');
          let verdict = typeof item === 'function' ? item({ repo, files }) : item;
          if (!verdict.meta?.streamFile) {
            const file = files.outFile.replace(/\.md$/, '.stream.jsonl');
            writeFileSync(file, `${JSON.stringify({ seq: 1, source: 'stdout', providerType: 'result', kind: 'response', status: 'failed', summary: verdict.why })}\n`);
            verdict = { ...verdict, meta: { ...verdict.meta, streamFile: file } };
          }
          if (verdict.ok) writeFileSync(join(repo, 'owned.txt'), `done ${index}\n`);
          return verdict;
        },
        loadState: () => structuredClone(core),
        saveState: (_dir, next) => Object.assign(core, structuredClone(next)),
        now: (() => { let value = Date.parse('2026-12-05T09:00:00Z'); return () => (value += 1000); })(),
        uuid: () => 'session-fixed',
      },
    });
    return { result, argvs };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const how = (result) => result.attempts.map((attempt) => attempt.retryOf?.how ?? null);
const effortOf = (argv) => (argv.includes('--effort') ? argv[argv.indexOf('--effort') + 1] : null);
const stateOf = (result) => ({
  actions: [{ id: 'work' }],
  attempts: result.attempts.map((record) => normalizeAttempt(record, { id: `work-${record.ordinal}`, actionId: 'work', ordinal: record.ordinal })),
});

test('dispatch: a refused --effort medium is picked again at once on the same pool with --effort low, and keeps the retry', async () => {
  const { result, argvs } = await dispatch({
    pools: [pool(commandCode, DEEPSEEK)],
    watches: [refused(['low', 'high', 'max']), good],
  });
  assert.equal(result.ok, true, JSON.stringify(result.attempts.map((a) => a.why)));
  assert.deepEqual(result.attempts.map((attempt) => attempt.pool), ['command-code', 'command-code']);
  assert.equal(effortOf(argvs[0]), 'medium');
  assert.equal(effortOf(argvs[1]), 'low', argvs[1].join(' '));
  assert.deepEqual(how(result), [null, 'refused']);
  assert.equal(result.attempts[0].failureKind, 'reasoning-refused');
  assert.equal(result.attempts[0].refusedAtStart, true);
  assert.equal(result.attempts[1].reasoning.applied, 'low');
  const state = stateOf(result);
  assert.equal(countRetries(state, 'work'), 0);
  assert.equal(countRefusalRepicks(state, 'work'), 1);
});

test('dispatch: an agy-style refusal with no list is picked again with no --effort flag at all', async () => {
  const { result, argvs } = await dispatch({
    pools: [pool(agy, 'gemini-3-pro')],
    watches: [refused(null, 'high'), good],
  });
  assert.equal(result.ok, true);
  assert.equal(effortOf(argvs[0]), 'high');
  assert.equal(argvs[1].includes('--effort'), false, argvs[1].join(' '));
  assert.equal(result.attempts[1].reasoning.applied, null);
  assert.equal(result.attempts[1].reasoning.source, 'refused');
  assert.deepEqual(how(result), [null, 'refused']);
});

test('dispatch: a plain non-zero exit stays process, and a refusal after the stream shows work is a process failure with the normal retry', async () => {
  const plain = await dispatch({ pools: [pool(commandCode, DEEPSEEK)], watches: [crashed, good] });
  assert.equal(plain.result.attempts[0].failureKind, 'process');
  assert.deepEqual(how(plain.result), [null, 'same-pool']);
  const late = await dispatch({
    pools: [pool(commandCode, DEEPSEEK)],
    watches: [({ files }) => {
      const stream = files.outFile.replace(/\.md$/, '.stream.jsonl');
      writeFileSync(stream, `${JSON.stringify({ kind: 'tool', toolName: 'shell' })}\n`);
      const verdict = refused(['low', 'high', 'max']);
      return { ...verdict, meta: { ...verdict.meta, streamFile: stream } };
    }, good],
  });
  assert.equal(late.result.attempts[0].failureKind, 'process');
  assert.equal(late.result.attempts[0].refusedAtStart, undefined);
  assert.deepEqual(how(late.result), [null, 'same-pool']);
  const changed = await dispatch({
    pools: [pool(commandCode, DEEPSEEK)],
    watches: [({ repo }) => { writeFileSync(join(repo, 'owned.txt'), 'half\n'); return refused(['low', 'high', 'max']); }, good],
  });
  assert.equal(changed.result.attempts[0].failureKind, 'process');
  assert.deepEqual(how(changed.result), [null, 'same-pool']);
});

test('dispatch: 3 refusals in a row stop at MAX_REFUSAL_REPICKS, like model-not-in-plan', async () => {
  const { result } = await dispatch({
    pools: [pool(commandCode, DEEPSEEK)],
    watches: [refused(['low', 'high', 'max']), refused(['high', 'max'], 'low'), refused(['max'], 'high'), refused([], 'max'), good],
  });
  assert.equal(MAX_REFUSAL_REPICKS, 3);
  assert.equal(result.ok, false);
  assert.equal(result.failureKind, 'reasoning-refused');
  assert.equal(result.attempts.length, 4);
  assert.deepEqual(how(result), [null, 'refused', 'refused', 'refused']);
  assert.equal(result.attempts[3].willRetry, false);
  assert.equal(countRetries(stateOf(result), 'work'), 0);
});

test('review #155: a worker that quotes the refusal wording in its own reply is not reasoning-refused (W7)', async () => {
  const reply = '{"type":"text","data":"The earlier attempt failed: --effort/--reasoning-effort: unknown effort level \'max\'; use one of: xhigh, high, medium, low"}\n';
  const verdict = await watchFake(grok, { stdout: reply, exitCode: 1 }, {
    model: 'grok-4.7', reasoning: { requested: 'max', applied: 'max', source: 'run', clamped: false },
  });
  assert.notEqual(verdict.failureKind, 'reasoning-refused', verdict.why);
  // command-code's own wording quoted on stdout is a reply too; its real refusal is on stderr.
  const quoted = await watchFake(commandCode, { stdout: `notes: ${REFUSAL}`, exitCode: 1 }, { model: DEEPSEEK, reasoning: sentMedium });
  assert.notEqual(quoted.failureKind, 'reasoning-refused', quoted.why);
});

// Follow-up 2 (review qr3bes on #155): the levels a refusal listed are kept on
// the attempt, so a kernel restart mid-step rebuilds them from the stored
// attempts, as it rebuilds the re-pick count, and the resumed step sends a
// listed level at once instead of the refused one.
test('restart: a resumed step sends a level the stored refusal listed, not the refused one again', async () => {
  const first = await dispatch({
    pools: [pool(commandCode, DEEPSEEK)],
    watches: [refused(['low', 'high', 'max']), good],
  });
  const state = stateOf(first.result);
  assert.deepEqual(state.attempts[0].supportedLevels, ['low', 'high', 'max']);
  const already = stepVocabulary.refusedReasoningLevels(state, 'work');
  assert.deepEqual(already, [{ pool: 'command-code', model: DEEPSEEK, levels: ['low', 'high', 'max'] }]);
  const resumed = await dispatch({
    pools: [pool(commandCode, DEEPSEEK)],
    watches: [good],
    refusalsAlready: countRefusalRepicks(state, 'work'),
    refusedLevelsAlready: already,
  });
  assert.equal(resumed.result.ok, true);
  assert.equal(effortOf(resumed.argvs[0]), 'low', resumed.argvs[0].join(' '));
});

test('restart: a stored refusal that listed no level resumes with no --effort flag', async () => {
  const first = await dispatch({ pools: [pool(agy, 'gemini-3-pro')], watches: [refused(null, 'high'), good] });
  const state = stateOf(first.result);
  const already = stepVocabulary.refusedReasoningLevels(state, 'work');
  assert.deepEqual(already, [{ pool: 'agy', model: 'gemini-3-pro', levels: [] }]);
  const resumed = await dispatch({ pools: [pool(agy, 'gemini-3-pro')], watches: [good], refusedLevelsAlready: already });
  assert.equal(resumed.argvs[0].includes('--effort'), false, resumed.argvs[0].join(' '));
  assert.equal(resumed.result.attempts[0].reasoning.source, 'refused');
});

test('restart: refusals of a superseded attempt, another step, or another kind are not read back', () => {
  const state = {
    actions: [{ id: 'work', supersededAttempts: 1 }],
    attempts: [
      { actionId: 'work', ordinal: 1, pool: 'command-code', model: DEEPSEEK, failureKind: 'reasoning-refused', supportedLevels: ['max'] },
      { actionId: 'other', ordinal: 1, pool: 'command-code', model: DEEPSEEK, failureKind: 'reasoning-refused', supportedLevels: ['high'] },
      { actionId: 'work', ordinal: 2, pool: 'command-code', model: DEEPSEEK, failureKind: 'process', supportedLevels: ['low'] },
      { actionId: 'work', ordinal: 3, pool: 'command-code', model: DEEPSEEK, failureKind: 'reasoning-refused', supportedLevels: ['low', 'high'] },
      { actionId: 'work', ordinal: 4, pool: 'command-code', model: DEEPSEEK, failureKind: 'reasoning-refused', supportedLevels: ['high'] },
    ],
  };
  assert.deepEqual(stepVocabulary.refusedReasoningLevels(state, 'work'),
    [{ pool: 'command-code', model: DEEPSEEK, levels: ['high'] }]);
});

// The saved state's attempt keys are a closed set (v2-state.js ATTEMPT_FIELDS):
// a refusal's listed levels must pass the real validator, or the first
// refusal would leave the run with an invalid state.json.
test('restart: an attempt carrying the refusal\'s listed levels passes the real state validator; a malformed list does not', async () => {
  const { createV2DurableState, createV2GoalDocument, validateV2DurableState } = await import('../src/workflow/v2-state.js');
  const { applyV2PlannerResponse } = await import('../src/workflow/v2-planner.js');
  const { v2V3Fixtures } = await import('./fixtures/program-v3-fixtures.mjs');
  const v2 = v2V3Fixtures();
  const valid = applyV2PlannerResponse(createV2DurableState(createV2GoalDocument(v2.goal), { runId: 'wf-acme-000031', shortId: 'acme31' }), v2.response);
  const stepId = valid.actions[0].id;
  for (const levels of [['low', 'high', 'max'], []]) {
    const kept = normalizeAttempt({
      status: 'failed', startedAt: '2026-12-05T09:00:00.000Z', finishedAt: '2026-12-05T09:00:02.000Z',
      pool: 'command-code', model: DEEPSEEK, failureKind: 'reasoning-refused', supportedLevels: levels,
    }, { id: `${stepId}-1`, actionId: stepId, ordinal: 1 });
    assert.deepEqual(kept.supportedLevels, levels);
    const state = structuredClone(valid);
    state.attempts.push(kept);
    state.actions[0].attempts = 1;
    assert.equal(validateV2DurableState(structuredClone(state)), true);
    state.attempts.at(-1).supportedLevels = ['low', 7];
    assert.throws(() => validateV2DurableState(structuredClone(state)), /supportedLevels/);
  }
});

// Review mmtnr2 on #158: a pool running its connector's default model (no
// model assignment) records that model on the attempt while dispatch picked
// none; the read-back must still clamp the pick the resolver makes.
test('restart: a pool on its connector default model keeps the clamp across a restart', async () => {
  const bare = { ...agy, lanes: ['analyze', 'build', 'chore'], enabled: true };
  const first = await dispatch({ pools: [bare], watches: [refused(null, 'high'), good] });
  assert.equal(first.argvs[1].includes('--effort'), false, first.argvs[1].join(' '));
  const state = stateOf(first.result);
  const resumed = await dispatch({
    pools: [bare], watches: [good],
    refusedLevelsAlready: stepVocabulary.refusedReasoningLevels(state, 'work'),
  });
  assert.equal(resumed.argvs[0].includes('--effort'), false, resumed.argvs[0].join(' '));
});

// An attempt a kernel stored before refused levels were kept has no list: it
// sets nothing (the step may send the refused level once more), rather than
// being read as "listed none" and dropping the flag.
test('restart: a stored refusal with no supportedLevels field (written before this change) sets no level', () => {
  const state = {
    actions: [{ id: 'work' }],
    attempts: [{ actionId: 'work', ordinal: 1, pool: 'command-code', model: DEEPSEEK, failureKind: 'reasoning-refused' }],
  };
  assert.deepEqual(stepVocabulary.refusedReasoningLevels(state, 'work'), []);
});

// Review 36r992 on #158: the kernel itself rebuilds the clamp on resume. A
// first kernel stores a refusal of --effort medium (listing low, high, max),
// then the step fails; the kernel dies with those attempts stored, and the
// resumed kernel's first pick on the same pool+model sends --effort low.
test('restart: a resumed kernel reads the stored refusal and sends a listed level on its first pick', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'bs-refused-kernel-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = gitWorkspace(root);
  const bullswarmDir = join(root, 'home');
  mkdirSync(bullswarmDir);
  const goalDocument = createV2GoalDocument({
    goal: 'Deliver owned.txt', cwd: workspace, requirements: implicitV3Requirements('Deliver owned.txt'),
    settings: { executionMode: 'program', workspaceMode: 'shared', scout: false, plannerMode: 'caller', concurrency: 1 },
  });
  const pools = [pool(commandCode, DEEPSEEK)];
  const core = { config: { depthLimit: 2 }, pools: {}, incumbents: {}, decisionLog: [] };
  const sent = [];
  let script = [];
  const dispatch = (options) => dispatchV2Action({
    ...options, pools,
    dependencies: {
      watchOnce: async (_pool, task, _dir, files, opts) => {
        writeFileSync(files.taskFile, task);
        sent.push(opts.reasoning?.applied ?? null);
        const verdict = script.shift();
        if (verdict === undefined) throw new Error('unexpected extra attempt');
        const streamFile = files.outFile.replace(/\.md$/, '.stream.jsonl');
        writeFileSync(streamFile, `${JSON.stringify({ seq: 1, source: 'stdout', providerType: 'result', kind: 'response', status: verdict.ok ? 'ok' : 'failed', summary: verdict.why })}\n`);
        if (verdict.ok) { writeFileSync(join(workspace, 'owned.txt'), 'done\n'); writeFileSync(files.outFile, 'done'); }
        return { ...verdict, meta: { ...verdict.meta, streamFile } };
      },
      loadState: () => structuredClone(core),
      saveState: (_dir, next) => Object.assign(core, structuredClone(next)),
      now: () => Date.now(),
      uuid: () => 'session-fixed',
    },
  });
  const runId = 'wf-refkern-abcdef';
  const steps = [{ id: 'work', files: ['owned.txt'], prompt: 'Write owned.txt.', lane: 'build', effort: 'medium' }];
  // First kernel: refused at medium, then two process failures (the re-pick
  // at low, then the step's one retry) end the step failed.
  script = [refused(['low', 'high', 'max']), crashed, crashed];
  await runV2AutonomousWorkflow({
    bullswarmDir, goalDocument, pools: [], runId,
    initialPlannerResponse: { schemaVersion: 'bullswarm.workflow.planner-response.v2', kind: 'program', summary: 'Initial plan.', program: { schemaVersion: 'bullswarm.workflow.program.v3', steps } },
    dependencies: { savedRunTwin: true, dispatchV2Action: dispatch, controlPollMs: 10 },
  });
  const runDir = join(bullswarmDir, 'workflows', runId);
  const read = () => JSON.parse(readFileSync(join(runDir, 'state.json'), 'utf8'));
  let state = read();
  assert.deepEqual(sent, ['medium', 'low', 'low'], 'within one kernel the clamp held');
  const refusedAttempt = state.attempts.find((attempt) => attempt.failureKind === 'reasoning-refused');
  assert.deepEqual(refusedAttempt?.supportedLevels, ['low', 'high', 'max'], 'the listed levels are in state.json');
  // The kernel died with those attempts stored; the resumed kernel picks again.
  Object.assign(state.lifecycle, { status: 'running', finishedAt: null, resultFile: null });
  Object.assign(state.actions[0], { status: 'interrupted', finishedAt: null, lastFailure: { kind: 'interrupted', message: 'kernel interrupted; work retained for resume' } });
  writeFileSync(join(runDir, 'state.json'), JSON.stringify(state));
  rmSync(join(runDir, 'result.json'), { force: true });
  rmSync(join(runDir, 'completion-work.json'), { force: true });
  sent.length = 0;
  script = [good];
  await runV2AutonomousWorkflow({ bullswarmDir, resumeRunId: runId, pools: [], dependencies: { dispatchV2Action: dispatch, controlPollMs: 10 } });
  assert.deepEqual(sent, ['low'], 'the resumed kernel sent a listed level, not medium');
  state = read();
  assert.equal(state.actions[0].status, 'succeeded');
});
