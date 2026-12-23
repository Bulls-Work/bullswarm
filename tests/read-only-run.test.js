// Read-only mode end to end (part 2): a stub `claude` records its arguments
// and replies; the real dispatcher, watcher and answer check run on it with
// the packaged claude-code connector's locked start command. Also the locked
// worker's prompt (D7), its answer block (D5), a cut-off reply (D6), a sign-in
// failure (D9) and the words of the verdict (D8).

import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { saveState, loadState } from '../src/lib/state.js';
import { dispatchV2Action } from '../src/workflow/v2-dispatch.js';
import { lastAnswerBlock, stepAnswerHooks } from '../src/workflow/answers.js';
import { evidenceBriefLines } from '../src/workflow/evidence-runner.js';
import { readOnlyStartedFact } from '../src/workflow/read-only.js';
import { connectorForStep } from '../src/lib/worker-argv.js';
import { runVerdict, runVerdictLines } from '../src/workflow/run-verdict.js';

const packaged = JSON.parse(readFileSync(new URL('../src/providers/claude-code/connector.json', import.meta.url), 'utf8'));
const LOCK_FLAGS = ['--restricted', '--tools', 'Read,Grep,Glob,WebFetch,WebSearch', '--allowedTools', 'WebFetch,WebSearch', '--permission-mode', 'dontAsk', '--strict-mcp-config', '--settings', '{"disableAllHooks":true}'];
const TEXT = 'Read the files under src and found the one place that sets the limit; listed what I could not check below.';

// The stub: appends its arguments to calls.jsonl, then plays the next reply
// of replies.json (one per call): exit code, final text, and whether it ends
// on a tool call with no reply (a cut-off turn), optionally after its result.
const STUB = `
const { appendFileSync, readFileSync } = require('node:fs');
const dir = process.env.STUB_DIR;
appendFileSync(dir + '/calls.jsonl', JSON.stringify(process.argv.slice(2)) + '\\n');
const n = readFileSync(dir + '/calls.jsonl', 'utf8').trim().split('\\n').length;
const plan = JSON.parse(readFileSync(dir + '/replies.json', 'utf8'))[n - 1] ?? { text: 'done' };
const say = (event) => console.log(JSON.stringify(event));
if (plan.stream) { for (const event of plan.stream) say(event); process.exit(plan.exit ?? 0); }
say({ type: 'assistant', uuid: 'u1', message: { id: 'm1', content: [{ type: 'text', text: plan.preText ?? 'Looking at the files.' }] } });
say({ type: 'assistant', uuid: 'u2', message: { id: 'm2', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'a.js' } }] } });
if (plan.toolResult) say({ type: 'user', uuid: 'u2r', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'x', is_error: false }] } });
if (plan.text != null) {
  if (!plan.resultOnly) say({ type: 'assistant', uuid: 'u3', message: { id: 'm3', content: [{ type: 'text', text: plan.text }] } });
  say({ type: 'result', result: plan.text });
}
process.exitCode = plan.exit ?? 0;
`;

function fixture(t, replies) {
  const dir = mkdtempSync(join(tmpdir(), 'bs-read-only-run-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stub = join(dir, 'claude-stub.cjs');
  writeFileSync(stub, STUB);
  writeFileSync(join(dir, 'replies.json'), JSON.stringify(replies));
  process.env.STUB_DIR = dir;
  const pool = (name) => ({
    ...structuredClone(packaged), name, enabled: true, toolVersion: '2.1.356',
    meter: { type: 'none' },
    // The normal start command must never run for a read-only step.
    spawn: { ...packaged.spawn, cmd: [process.execPath, '-e', 'process.exit(9)', '--', 'UNLOCKED'] },
    readOnly: { ...packaged.readOnly, cmd: [process.execPath, stub, ...packaged.readOnly.cmd.slice(1)] },
    strategyAssignments: { low: { pool: name, model: 'claude-sonnet-5-6' } },
  });
  saveState(dir, { version: 1, pools: { 'claude-code': { enabled: true }, 'claude-code:b': { enabled: true } }, incumbents: {}, decisionLog: [], config: { depthLimit: 2 } });
  const calls = () => (existsSync(join(dir, 'calls.jsonl')) ? readFileSync(join(dir, 'calls.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []);
  return { dir, pools: [pool('claude-code'), pool('claude-code:b')], calls };
}

async function run(f, { answer = undefined, retries = 1 } = {}) {
  const action = { id: 'look', lane: 'analyze', effort: 'low', readOnly: true, ...(answer ? { answer } : {}) };
  const hooks = stepAnswerHooks(action, { citations: false });
  return dispatchV2Action({
    action, taskText: 'Find where the limit is set.', targetDir: f.dir,
    paths: (o) => ({ taskFile: join(f.dir, `task-look-attempt-${o}.md`), outFile: join(f.dir, `out-look-attempt-${o}.md`) }),
    pools: f.pools, bullswarmDir: f.dir, silenceTimeoutSec: 30, noProgressTimeoutSec: 0, noNewGroundTimeoutSec: 0,
    maxMechanicalRetries: retries, failureRule: true,
    outputValidator: hooks.outputValidator, correctionTask: hooks.correctionTask, answerBrief: hooks.answerBrief,
  });
}

const assertLocked = (argv) => {
  for (const flag of LOCK_FLAGS) assert.ok(argv.includes(flag), `missing ${flag} in ${argv.join(' ')}`);
  assert.ok(!argv.includes('--dangerously-skip-permissions'), 'never skips permissions');
  assert.ok(!argv.includes('UNLOCKED'));
  // Two folders: the project and the run folder that holds the task file.
  const dirs = argv.flatMap((arg, i) => (arg === '--add-dir' ? [argv[i + 1]] : []));
  assert.equal(dirs.length, 2, argv.join(' '));
};

test('D4: the locked command starts every attempt, a retry on another pool too, with the model flag added', { timeout: 30_000 }, async (t) => {
  const f = fixture(t, [{ exit: 1, text: 'crashed' }, { text: TEXT }]);
  const result = await run(f);
  assert.equal(result.ok, true, result.attempts.at(-1)?.why);
  const calls = f.calls();
  assert.equal(calls.length, 2, 'a first attempt and one retry');
  calls.forEach(assertLocked);
  assert.ok(calls[1].includes('--model'), 'the model flag rides on the locked command');
  assert.notEqual(result.attempts[0].pool, result.attempts[1].pool, 'the retry moved pools');
  for (const attempt of result.attempts) {
    assert.equal(attempt.readOnly?.text, 'read-only: claude-code, started without shell or edit tools (its own rules)');
  }
});

test('D5: a reply that quotes other JSON and ends with the labelled block passes; the last block counts', { timeout: 30_000 }, async (t) => {
  const reply = `${TEXT}\n\n\`\`\`json\n{"where": 7}\n\`\`\`\n\n\`\`\`bullswarm-answer\n{"where": "old"}\n\`\`\`\n\nOn second look:\n\n\`\`\`bullswarm-answer\n{"where": "src/limit.js"}\n\`\`\`\n`;
  const f = fixture(t, [{ text: reply }]);
  const result = await run(f, { answer: { type: 'object', required: ['where'], properties: { where: { type: 'string' } } } });
  assert.equal(result.ok, true, result.attempts.at(-1)?.why);
  const answerFile = join(f.dir, 'answer-look-attempt-1.json');
  assert.deepEqual(JSON.parse(readFileSync(answerFile, 'utf8')), { where: 'src/limit.js' });
  const task = readFileSync(join(f.dir, 'task-look-attempt-1.md'), 'utf8');
  assert.match(task, /End your reply with your final answer as a single JSON value in one fenced block labelled bullswarm-answer/);
  assert.doesNotMatch(task, /write your final answer as a single JSON value to this file/);
});

test('D5: without the labelled block the step fails as a schema failure that says so', { timeout: 30_000 }, async (t) => {
  const f = fixture(t, [{ text: `${TEXT}\n\`\`\`json\n{"where": "src/limit.js"}\n\`\`\`` }]);
  const result = await run(f, { answer: { type: 'object', required: ['where'] }, retries: 0 });
  assert.equal(result.ok, false);
  assert.equal(result.attempts[0].failureKind, 'schema');
  assert.match(result.attempts[0].why, /no ```bullswarm-answer block/);
  f.calls().forEach(assertLocked);
});

test('D6: a cut-off reply is a failed attempt, never a derived report, and nobody is asked again', { timeout: 30_000 }, async (t) => {
  const f = fixture(t, [{ text: null }]);
  const result = await run(f, { retries: 0 });
  assert.equal(result.ok, false, JSON.stringify(result.attempts[0]));
  assert.match(result.attempts[0].why, /cut off/);
  assert.equal(f.calls().length, 1, 'no follow-up turn');
  assertLocked(f.calls()[0]);
});

test('D6: a turn cut off after a tool result is recorded as cut off and the run state still saves', { timeout: 30_000 }, async (t) => {
  const f = fixture(t, [{ text: null, toolResult: true }]);
  const result = await run(f, { retries: 0 });
  assert.equal(result.ok, false, JSON.stringify(result.attempts[0]));
  assert.match(result.attempts[0].why, /cut off/);
  assert.equal(f.calls().length, 1, 'no follow-up turn');
  assertLocked(f.calls()[0]);
  // The cut-off attempt must save: the run's state.json is checked against
  // the closed attempt fields, and a value it refuses breaks the whole run.
  assert.equal(result.attempts[0].outputSource, 'cut-off');
  const { createV2DurableState, createV2GoalDocument, validateV2DurableState, serializeV2DurableState, deserializeV2DurableState } = await import('../src/workflow/v2-state.js');
  const { applyV2PlannerResponse } = await import('../src/workflow/v2-planner.js');
  const { normalizeAttempt } = await import('../src/workflow/attempt-record.js');
  const { v2V3Fixtures } = await import('./fixtures/program-v3-fixtures.mjs');
  const v2 = v2V3Fixtures();
  const state = applyV2PlannerResponse(createV2DurableState(createV2GoalDocument(v2.goal), { runId: 'wf-ro-000006', shortId: 'ro0006' }), v2.response);
  const stepId = state.actions[0].id;
  state.attempts.push(normalizeAttempt(result.attempts[0], { id: `${stepId}-1`, actionId: stepId, ordinal: 1 }));
  state.actions[0].attempts = 1;
  assert.equal(validateV2DurableState(structuredClone(state)), true);
  const reloaded = deserializeV2DurableState(serializeV2DurableState(state));
  assert.equal(reloaded.attempts.at(-1).outputSource, 'cut-off');
  assert.equal(reloaded.attempts.at(-1).outputTruncated, true);
});

test('D6: a long reply cut off on a tool call still fails; length has no bearing', { timeout: 30_000 }, async (t) => {
  const f = fixture(t, [{ text: null, toolResult: true, preText: `${TEXT} `.repeat(9) }]);
  const result = await run(f, { retries: 0 });
  assert.equal(result.ok, false, JSON.stringify(result.attempts[0]));
  assert.match(result.attempts[0].why, /cut off/);
  assert.equal(result.attempts[0].outputSource, 'cut-off', JSON.stringify(result.attempts[0]));
  assert.equal(f.calls().length, 1, 'no follow-up turn');
});

test('D6: a turn cut off on a tool call without an ID is seen, whatever the tool is called', { timeout: 30_000 }, async (t) => {
  for (const name of ['Read', 'WebFetch', 'SomethingNew']) {
    const f = fixture(t, [{ stream: [
      { type: 'assistant', uuid: 'a1', message: { id: 'm1', content: [{ type: 'text', text: `${TEXT} `.repeat(9) }] } },
      { type: 'assistant', uuid: 'a2', message: { id: 'm2', content: [{ type: 'tool_use', name, input: { file_path: 'a.js' } }] } },
    ] }]);
    const result = await run(f, { retries: 0 });
    assert.equal(result.ok, false, name);
    assert.equal(result.attempts[0].outputSource, 'cut-off', name);
  }
});

test('D6: a long reply that ends with text after its last tool call passes', { timeout: 30_000 }, async (t) => {
  const f = fixture(t, [{ text: `${TEXT} `.repeat(9), toolResult: true, preText: `${TEXT} `.repeat(9) }]);
  const result = await run(f, { retries: 0 });
  assert.equal(result.ok, true, result.attempts.at(-1)?.why);
});

test('D6: a complete reply followed only by a late tool result is not cut off', { timeout: 30_000 }, async (t) => {
  const use = (id) => ({ type: 'tool_use', id, name: 'Read', input: { file_path: `${id}.js` } });
  const back = (id) => ({ type: 'user', uuid: `r${id}`, message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'x', is_error: false }] } });
  const f = fixture(t, [{ stream: [
    { type: 'assistant', uuid: 'a1', message: { id: 'm1', content: [use('t1')] } },
    { type: 'assistant', uuid: 'a2', message: { id: 'm2', content: [use('t2')] } },
    back('t1'),
    { type: 'assistant', uuid: 'a3', message: { id: 'm3', content: [{ type: 'text', text: TEXT.repeat(6) }] } },
    back('t2'),
    { type: 'result', result: TEXT.repeat(6), stop_reason: 'end_turn' },
  ] }]);
  const result = await run(f, { retries: 0 });
  assert.equal(result.ok, true, result.attempts.at(-1)?.why);
});

test('D6: a complete reply followed only by a late tool result without an ID is not cut off', { timeout: 30_000 }, async (t) => {
  const f = fixture(t, [{ stream: [
    { type: 'assistant', uuid: 'a1', message: { id: 'm1', content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'a.js' } }] } },
    { type: 'assistant', uuid: 'a2', message: { id: 'm2', content: [{ type: 'text', text: TEXT.repeat(6) }] } },
    { type: 'user', uuid: 'r1', message: { content: [{ type: 'tool_result', content: 'x', is_error: false }] } },
    { type: 'result', result: TEXT.repeat(6), stop_reason: 'end_turn' },
  ] }]);
  const result = await run(f, { retries: 0 });
  assert.equal(result.ok, true, result.attempts.at(-1)?.why);
});

test('D6: a reply that hit the output limit fails, however long it is', { timeout: 30_000 }, async (t) => {
  const long = `${TEXT} `.repeat(9);
  const reply = (text, more = {}) => ({ type: 'assistant', uuid: `u${text.length}`, message: { id: `m${text.length}`, content: [{ type: 'text', text }] }, ...more });
  const endings = [
    // As Claude Code 2.1.356 ended it live (2026-12-23), and the same with exit 0.
    ...[1, 0].map((exit) => ({ exit, stream: [reply(long), reply("API Error: Claude's response exceeded the 120 output token maximum.", { error: 'max_output_tokens' }), { type: 'result', subtype: 'success', is_error: true, stop_reason: 'stop_sequence', result: "API Error: Claude's response exceeded the 120 output token maximum." }] })),
    { stream: [reply(long), { type: 'result', subtype: 'success', is_error: false, stop_reason: 'max_tokens', result: long }] },
  ];
  for (const ending of endings) {
    const result = await run(fixture(t, [ending]), { retries: 0 });
    assert.equal(result.ok, false, JSON.stringify(ending).slice(-160));
  }
});

test('D9: a sign-in failure of a locked worker is named and puts no hold on the pool', { timeout: 30_000 }, async (t) => {
  const f = fixture(t, [{ exit: 1, text: 'Not logged in · Please run /login', resultOnly: true }]);
  const result = await run(f, { retries: 0 });
  assert.equal(result.ok, false);
  assert.equal(result.attempts[0].failureKind, 'auth');
  assert.match(result.attempts[0].why, /read-only mode ignores personal settings/);
  const pools = loadState(f.dir).pools ?? {};
  assert.equal(Object.values(pools).some((record) => record?.authHold), false, 'no sign-in hold for other work');
});

test('D5: lastAnswerBlock takes the last labelled block and ignores other fences', () => {
  assert.deepEqual(lastAnswerBlock('```json\n{"a":1}\n```'), { text: null, unclosed: false });
  assert.equal(lastAnswerBlock('x\n```bullswarm-answer\n{"a":1}\n```\ny\n```bullswarm-answer\n{"b":2}\n```\n').text.trim(), '{"b":2}');
  // A reply cut off inside its last block has no answer: the earlier block is stale.
  assert.deepEqual(lastAnswerBlock('x\n```bullswarm-answer\n{"a":1}\n```\nOn second look:\n```bullswarm-answer\n{"a":2'), { text: null, unclosed: true });
  assert.deepEqual(lastAnswerBlock('```bullswarm-answer\n{"a":1}'), { text: null, unclosed: true });
});

test('D5/D6: a reply ending inside an unclosed answer block fails and says the block is not closed', { timeout: 30_000 }, async (t) => {
  const f = fixture(t, [{ text: `${TEXT}\n\n\`\`\`bullswarm-answer\n{"where": "old"}\n\`\`\`\n\nOn second look:\n\n\`\`\`bullswarm-answer\n{"where": "src/li` }]);
  const result = await run(f, { answer: { type: 'object', required: ['where'] }, retries: 0 });
  assert.equal(result.ok, false);
  assert.equal(result.attempts[0].failureKind, 'schema');
  assert.match(result.attempts[0].why, /not closed/);
});

test('D7: the time box, the machine rules and the shared-tree line ask a locked worker to run or write nothing', async () => {
  const { timeBoxForAttempt } = await import('../src/workflow/time-box.js');
  const { machineRulesBlock } = await import('../src/workflow/machine-rules.js');
  const startedAt = new Date().toISOString();
  const open = timeBoxForAttempt({ action: { id: 'a', lane: 'analyze' }, startedAt }).text;
  const lockedBox = timeBoxForAttempt({ action: { id: 'a', lane: 'analyze', readOnly: true }, startedAt }).text;
  assert.match(open, /tests passing/);
  assert.doesNotMatch(lockedBox, /tests passing|consistent|date \+%T/);
  assert.match(lockedBox, /## Not done/);
  const home = mkdtempSync(join(tmpdir(), 'bs-ro-rules-'));
  try {
    writeFileSync(join(home, 'worker-rules.md'), 'Run tests through the slot.');
    assert.match(machineRulesBlock(home), /Run one test command at a time/);
    assert.equal(machineRulesBlock(home, { readOnly: true }), '');
  } finally { rmSync(home, { recursive: true, force: true }); }
  const { buildWorkTask } = await import('../src/workflow/step-prompts.js');
  const { createV2DurableState, createV2GoalDocument } = await import('../src/workflow/v2-state.js');
  const { applyV2PlannerResponse } = await import('../src/workflow/v2-planner.js');
  const { v2V3Fixtures } = await import('./fixtures/program-v3-fixtures.mjs');
  const v2 = v2V3Fixtures();
  const state = applyV2PlannerResponse(createV2DurableState(createV2GoalDocument(v2.goal), { runId: 'wf-ro-000007', shortId: 'ro0007' }), v2.response);
  const action = { ...state.program.actions[0], lane: 'analyze', readOnly: true };
  const task = buildWorkTask(state, action);
  assert.doesNotMatch(task, /copy the files|git stash|run the focused checks/);
  assert.match(task, /You run in read-only mode/);
  assert.match(buildWorkTask(state, { ...action, readOnly: undefined }), /copy the files to a temporary directory/);
});

test('D7: a locked worker is not told to run the checks or to check a file itself', () => {
  const items = [{ type: 'command', cmd: 'npm test' }, { type: 'schema', file: '$output', schema: 's.json' }];
  const open = evidenceBriefLines(items, { targetDir: '/w' }).join('\n');
  const locked = evidenceBriefLines(items, { targetDir: '/w', readOnly: true }).join('\n');
  assert.match(open, /Run them yourself/);
  assert.doesNotMatch(locked, /Run them yourself/);
  assert.match(locked, /npm test/, 'it is still told what Bullswarm will run');
});

test('D8: the verdict and its JSON say how a read-only worker was started; other runs say nothing new', () => {
  const fact = readOnlyStartedFact(connectorForStep({ ...packaged }, { readOnly: true }));
  assert.equal(fact.text, 'read-only: claude-code, started without shell or edit tools (its own rules)');
  assert.equal(readOnlyStartedFact(connectorForStep({ ...packaged }, {})), null);
  const state = (attempt) => ({ actions: [{ id: 'run', status: 'succeeded' }], attempts: [{ id: 'run-1', actionId: 'run', ordinal: 1, status: 'succeeded', ...attempt }] });
  const verdict = runVerdict({ run: { runId: 'wf-ro-1', shortId: 'ro1', state: state({ readOnly: fact }) }, stepId: 'run' });
  assert.equal(verdict.readOnly, fact.text);
  assert.ok(runVerdictLines(verdict, '/tmp/none').includes(fact.text));
  const plain = runVerdict({ run: { runId: 'wf-ro-2', shortId: 'ro2', state: state({}) }, stepId: 'run' });
  assert.equal('readOnly' in plain, false);
});
