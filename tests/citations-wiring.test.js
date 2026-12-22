// Citations checked (0.42), wired: the attempt record passes the real state
// validator and result envelope, `bad-citation` is a gate failure, the proof
// class `citations checked` is its own and never proven, and the answer hook
// fails an attempt whose answer cites a line that is not there. Temp dirs and
// fake streams only.

import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createV2DurableState, createV2GoalDocument, validateV2DurableState } from '../src/workflow/v2-state.js';
import { applyV2PlannerResponse } from '../src/workflow/v2-planner.js';
import { implicitV3Requirements, normaliseProgramV3 } from '../src/workflow/program-v3.js';
import {
  V2_RETRYABLE_FAILURE_KINDS, createV2ResultEnvelope, formatV2ProofLabel, formatV2ProofLine, stepProof, summarizeV2Result,
} from '../src/workflow/v2-outcome.js';
import { failureClassOf } from '../src/workflow/step-vocabulary.js';
import { stepAnswerHooks } from '../src/workflow/answers.js';
import { normalizeAttempt } from '../src/workflow/attempt-record.js';
import { oneStepV3 } from './fixtures/program-v3-fixtures.mjs';

const AT = '2026-12-05T08:00:00.000Z';
const answerSchema = { type: 'object', required: ['where'], properties: { where: { type: 'string' } } };

function finishedState(citations, { answer = { where: 'src/a.js:3' } } = {}) {
  const goal = createV2GoalDocument({
    goal: 'Find it', cwd: '/tmp/acme', requirements: implicitV3Requirements('Find it'),
    settings: { executionMode: 'program', workspaceMode: 'shared', scout: false, plannerMode: 'caller', concurrency: 1 },
  });
  const state = applyV2PlannerResponse(createV2DurableState(goal, { runId: 'wf-cite-000001', shortId: 'cite01' }), {
    schemaVersion: 'bullswarm.workflow.planner-response.v2', kind: 'program', summary: 'Find it.',
    program: oneStepV3({ id: 'find', prompt: 'Find where it is.', answer: answerSchema }),
  }, { boundary: 'initial', workspacePaths: false });
  state.lifecycle.status = 'completed';
  state.lifecycle.startedAt = AT;
  state.lifecycle.finishedAt = AT;
  const step = state.actions.find((action) => action.id === 'find');
  Object.assign(step, { status: 'succeeded', attempts: 1, startedAt: AT, finishedAt: AT, answer: { attemptId: 'find-1', value: answer } });
  state.attempts.push({
    id: 'find-1', actionId: 'find', ordinal: 1, status: 'succeeded', pool: 'acme-pool', model: 'acme-model',
    startedAt: AT, finishedAt: AT, taskFile: '/tmp/task.md', outputFile: '/tmp/out.md', failureKind: null, why: null, usage: null,
    answer: { file: '/tmp/answer-find-attempt-1.json', ok: true, value: answer, errors: [] },
    ...(citations ? { citations } : {}),
  });
  return state;
}

test('a stored attempt with citations passes the real state validator; a malformed one is refused', () => {
  const held = { checked: true, total: 1, resolved: 1, bad: [] };
  assert.equal(validateV2DurableState(finishedState(held)), true);
  assert.equal(validateV2DurableState(finishedState({ checked: false, total: 2, resolved: 1, bad: [], why: 'no reads recorded' })), true);
  assert.throws(() => validateV2DurableState(finishedState({ ...held, extra: 1 })), /citations\.extra/);
  assert.throws(() => validateV2DurableState(finishedState({ ...held, bad: [{ cite: 'a.js:1' }] })), /citations\.bad\[0\]/);
  assert.deepEqual(normalizeAttempt({ status: 'succeeded', citations: held }, { id: 'x', actionId: 'find', ordinal: 1 }).citations, held);
});

test('the result envelope carries citations beside answer and validates', () => {
  const held = { checked: true, total: 1, resolved: 1, bad: [] };
  const result = createV2ResultEnvelope(finishedState(held), { finishedAt: AT });
  const action = result.actions.find((item) => item.id === 'find');
  assert.deepEqual(action.answer, { attemptId: 'find-1', value: { where: 'src/a.js:3' } });
  assert.deepEqual(action.citations, held);
  // A step whose answer cited nothing keeps the envelope it had.
  const plain = createV2ResultEnvelope(finishedState(null), { finishedAt: AT }).actions.find((item) => item.id === 'find');
  assert.equal(Object.hasOwn(plain, 'citations'), false);
});

test('bad-citation is a gate failure kind and retryable', () => {
  assert.equal(failureClassOf('bad-citation'), 'gate');
  assert.ok(V2_RETRYABLE_FAILURE_KINDS.includes('bad-citation'));
});

test('citations checked is its own proof class, shown beside answer checked and never proven', () => {
  const held = finishedState({ checked: true, total: 2, resolved: 2, bad: [] });
  const definition = held.program.actions.find((action) => action.id === 'find');
  const proof = stepProof(held, definition, { features: { proofLabels: 1 } });
  assert.equal(formatV2ProofLabel(proof), 'citations checked');
  // No citations, or a check that could not run: answer checked.
  for (const record of [null, { checked: true, total: 0, resolved: 0, bad: [] }, { checked: false, total: 1, resolved: 0, bad: [], why: 'no reads recorded' }]) {
    const state = finishedState(record);
    assert.equal(formatV2ProofLabel(stepProof(state, definition, { features: { proofLabels: 1 } })), 'answer checked');
  }
  const summary = summarizeV2Result(createV2ResultEnvelope(held, { finishedAt: AT, features: { proofLabels: 1 } }), held, { features: { proofLabels: 1 } });
  assert.equal(summary.proof.proven, 0);
  assert.equal(summary.proof.citationsChecked, 1);
  assert.equal(summary.proof.answerChecked ?? 0, 0);
  assert.match(formatV2ProofLine(summary), /1 citations checked: find/);
});

function hookRun({ value, reads = () => [], citations } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'bs-cite-hook-'));
  const cwd = join(root, 'scratch');
  const repo = join(root, 'repo');
  const runDir = join(root, 'run');
  for (const dir of [cwd, join(repo, 'src'), runDir]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(repo, 'src', 'a.js'), 'one\ntwo\nthree\n');
  const files = { outFile: join(runDir, 'out-find-attempt-1.md'), streamFile: join(runDir, 'stream-find-attempt-1.jsonl') };
  writeFileSync(files.streamFile, `${reads(repo).map((path) => JSON.stringify({ toolName: 'Read', arguments: { file_path: path } })).join('\n')}\n`);
  const attempt = {};
  const hooks = stepAnswerHooks({ id: 'find', answer: answerSchema, ...(citations === false ? { citations: false } : {}) }, { attempt: () => attempt });
  hooks.answerBrief({ files, targetDir: cwd });
  writeFileSync(join(runDir, 'answer-find-attempt-1.json'), JSON.stringify(value));
  return { verdict: hooks.outputValidator(''), attempt };
}

const readRepoFile = (repo) => [join(repo, 'src', 'a.js')];

test('the answer hook fails an attempt whose answer cites a line that is not there, as bad-citation', () => {
  const bad = hookRun({ value: { where: 'see src/a.js:9' }, reads: readRepoFile });
  assert.equal(bad.verdict.ok, false);
  assert.equal(bad.verdict.failureKind, 'bad-citation');
  assert.equal(bad.verdict.why, 'bad citation: src/a.js:9 (line 9 past the end (3 lines))');
  assert.deepEqual(bad.attempt.citations, { checked: true, total: 1, resolved: 0, bad: [{ cite: 'src/a.js:9', why: 'line 9 past the end (3 lines)' }] });
  // The answer itself passed its schema and is kept.
  assert.equal(bad.attempt.answer.ok, true);
});

test('the answer hook resolves through the files the worker read; no reads is not checkable; citations:false skips', () => {
  const good = hookRun({ value: { where: 'src/a.js:2-3' }, reads: readRepoFile });
  assert.equal(good.verdict.ok, true);
  assert.deepEqual(good.attempt.citations, { checked: true, total: 1, resolved: 1, bad: [] });
  const none = hookRun({ value: { where: 'src/a.js:9' } });
  assert.equal(none.verdict.ok, true);
  assert.deepEqual(none.attempt.citations, { checked: false, total: 1, resolved: 0, bad: [], why: 'no reads recorded' });
  const plain = hookRun({ value: { where: 'nowhere in particular' }, reads: readRepoFile });
  assert.deepEqual(plain.attempt.citations, { checked: true, total: 0, resolved: 0, bad: [] });
  const skipped = hookRun({ value: { where: 'src/a.js:99' }, reads: readRepoFile, citations: false });
  assert.equal(skipped.verdict.ok, true);
  assert.equal(skipped.attempt.citations, undefined);
});

test('a v3 step may declare citations: false and nothing else', () => {
  assert.equal(normaliseProgramV3(oneStepV3({ citations: false })).steps[0].citations, false);
  assert.equal(Object.hasOwn(normaliseProgramV3(oneStepV3()).steps[0], 'citations'), false);
  assert.throws(() => normaliseProgramV3(oneStepV3({ citations: true })), (error) => error.issues.some((issue) => /steps\[0\]\.citations/.test(issue)));
});

test('watchOnce keeps a validator\'s bad-citation kind and why (a real child process, no provider)', async () => {
  const { watchOnce } = await import('../src/lib/watch.js');
  const dir = mkdtempSync(join(tmpdir(), 'bs-cite-watch-'));
  const rows = [{ type: 'response', id: 'r1', text: 'done' }];
  const connector = {
    name: 'fixture-events',
    spawn: { cmd: [process.execPath, '-e', `for (const row of ${JSON.stringify(rows)}) console.log(JSON.stringify(row))`] },
    authSignatures: [],
    outputExtraction: { strategy: 'event-stream' },
    eventStream: {
      format: 'jsonl', failureTypes: ['error'],
      rules: [{ rootMatch: { path: 'type', equals: 'response' }, idPaths: ['id'], kind: 'response', summaryPaths: ['text'], status: 'completed' }],
      output: [{ match: { path: 'type', equals: 'response' }, path: 'text', mode: 'last' }],
    },
  };
  const why = 'bad citation: src/a.js:9 (line 9 past the end (3 lines))';
  const validator = () => ({ ok: false, errors: [why], failureKind: 'bad-citation', why });
  const verdict = await watchOnce(connector, 'Find it.', dir, { taskFile: join(dir, 'task.md'), outFile: join(dir, 'out.md') }, { outputValidator: validator });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.failureKind, 'bad-citation');
  assert.equal(verdict.why, why);
  // A plain schema mismatch keeps its kind and wording.
  const schema = await watchOnce(connector, 'Find it.', dir, { taskFile: join(dir, 'task.md'), outFile: join(dir, 'out.md') }, { outputValidator: () => ({ ok: false, errors: ['$.where: required'] }) });
  assert.equal(schema.failureKind, 'schema');
  assert.match(schema.why, /^structured output invalid: \$\.where: required/);
});

test('1222: a retry that re-reads nothing may cite the files the step\'s first try read; the brief says how to cite', () => {
  const root = mkdtempSync(join(tmpdir(), 'bs-cite-retry-'));
  const repo = join(root, 'repo');
  const notes = join(root, 'notes');
  mkdirSync(join(repo, 'src'), { recursive: true });
  mkdirSync(notes);
  writeFileSync(join(repo, 'src', 'a.js'), 'one\ntwo\nthree\n');
  const stream = (n) => join(root, `stream-find-attempt-${n}.jsonl`);
  const read = (path) => `${JSON.stringify({ toolName: 'Read', arguments: { file_path: path } })}\n`;
  writeFileSync(stream(1), read(join(repo, 'src', 'a.js')));
  writeFileSync(stream(2), read(join(root, 'task-find-attempt-2.md')));
  const second = (cite, options = {}) => {
    const record = {};
    const hooks = stepAnswerHooks({ answer: answerSchema }, { attempt: () => record, ...options });
    const outFile = join(root, 'out-find-attempt-2.md');
    const brief = hooks.answerBrief({ files: { outFile, streamFile: stream(2) }, targetDir: notes });
    const answerFile = brief.match(/JSON value to this file: (\S+)/)[1];
    writeFileSync(answerFile, JSON.stringify({ where: cite }));
    return { brief, verdict: hooks.outputValidator(), record };
  };
  assert.deepEqual(second('src/a.js:3').record.citations, { checked: true, total: 1, resolved: 1, bad: [] });
  assert.equal(second('src/gone.js:3').verdict.failureKind, 'bad-citation');
  assert.match(second('src/a.js:3').brief, /write the whole path, from the top folder of its repository or absolute/);
  assert.doesNotMatch(second('src/a.js:3', { citations: false }).brief, /write the whole path/);
});
