import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runReadOnlyHint, runStepRequest, runStepProgram } from '../src/lib/run-step.js';
import { normaliseProgramV3, stepV3Facts, storedProgramV3, PROGRAM_V3_SCHEMA_VERSION } from '../src/workflow/program-v3.js';
import { argvWithModel, connectorForStep, followUpArgv } from '../src/lib/worker-argv.js';
import { preparePools } from '../src/workflow/dispatch-pools.js';
import { noPoolCandidates, tierOffReasons } from '../src/workflow/dispatch-no-pool.js';
import { previewStepPick } from '../src/workflow/pick-preview.js';
import { pinnedPoolIssues, readOnlyWordsAdvisories } from '../src/workflow/cli-pool-checks.js';
import { readOnlyPreviewLine, readOnlyRefusal, readOnlyStepIssues } from '../src/workflow/read-only.js';
import { cachedToolVersion, toolVersionsFile } from '../src/lib/tool-version.js';
import { buildV3Contract } from '../src/workflow/contract-v3.js';

const MAC = { platform: 'darwin' };
const program = (step) => ({ schemaVersion: PROGRAM_V3_SCHEMA_VERSION, steps: [{ id: 'a', prompt: 'x', ...step }] });
const packaged = JSON.parse(readFileSync(new URL('../src/providers/claude-code/connector.json', import.meta.url), 'utf8'));
const LANES = ['analyze', 'build', 'chore'];
const pool = (name, extra = {}, toolVersion = '2.1.356') => ({
  name, enabled: true, lanes: LANES, toolVersion,
  connector: { name, spawn: { cmd: ['fake', '-p', '{taskFile}'] }, modelSelection: { flag: '--model' }, ...extra },
  strategyAssignments: { high: { pool: name, model: 'm' } },
});
const locked = (name, version) => pool(name, { readOnly: packaged.readOnly }, version);
const step = { id: 'a', lane: 'analyze', effort: 'high', readOnly: true };

test('D1: a v3 step may be read-only with true only, analyze only, and the stored action keeps it', () => {
  assert.equal(storedProgramV3(program({ readOnly: true }), MAC).actions[0].readOnly, true);
  assert.equal('readOnly' in storedProgramV3(program({}), MAC).actions[0], false, 'off by default');
  const refused = (raw, pattern) => assert.throws(() => normaliseProgramV3(program(raw), MAC),
    (error) => error.issues.some((issue) => pattern.test(issue)), JSON.stringify(raw));
  refused({ readOnly: 'yes' }, /^steps\[0\]\.readOnly must be true/);
  refused({ readOnly: true, lane: 'build' }, /only an analyze step can be read-only \(this one is lane build\)/);
  refused({ readOnly: true, connectedTools: true }, /cannot also ask for connected tools/);
  refused({ readOnly: true, deliverable: 'files' }, /cannot leave a files deliverable/);
  refused({ readOnly: true, deliverable: 'outward' }, /cannot leave an outward deliverable/);
  refused({ readOnly: true, deliverable: { type: 'report', paths: ['out.md'] } }, /cannot write report files/);
  refused({ readOnly: true, files: ['a.txt'] }, /changes no file; remove files/);
  refused({ readOnly: true, evidence: [{ type: 'schema', file: 'out.json', schema: 'out.schema.json' }] }, /schema check of a file needs the worker to write it \(out\.json\)/);
  assert.doesNotThrow(() => normaliseProgramV3(program({ readOnly: true, evidence: [{ type: 'schema', file: '$output', schema: 'out.schema.json' }] }), MAC));
  assert.doesNotThrow(() => normaliseProgramV3(program({ readOnly: true, answer: { type: 'object' } }), MAC));
});

test('D1: read-only is refused off macOS, before anything starts', () => {
  assert.throws(() => normaliseProgramV3(program({ readOnly: true }), { platform: 'linux' }),
    (error) => error.issues.some((issue) => /offered on macOS only for now \(this computer is linux\)/.test(issue)));
  assert.deepEqual(readOnlyStepIssues({}, { at: 'steps[0]', lane: 'analyze', platform: 'win32' }), [], 'a step without it says nothing');
});

test('D1: run --read-only puts readOnly on the run step; a build run with it is refused', () => {
  const { request, error } = runStepRequest({ lane: 'analyze', 'add-dir': '.', prompt: 'x', 'read-only': true });
  if (process.platform === 'darwin') {
    assert.equal(error, undefined);
    assert.equal(runStepProgram(request).steps[0].readOnly, true);
  } else assert.match(error, /macOS only/);
  const plain = runStepRequest({ lane: 'analyze', 'add-dir': '.', prompt: 'x' }).request;
  assert.equal('readOnly' in runStepProgram(plain).steps[0], false, 'a run without the flag is the same request as before');
  assert.match(runStepRequest({ lane: 'build', 'add-dir': '.', prompt: 'x', 'read-only': true }).error, /only an analyze step can be read-only/);
});

test('D1: plan validate step facts show readOnly only on a step that has it; the contract names it', () => {
  const [a, b] = storedProgramV3({ schemaVersion: PROGRAM_V3_SCHEMA_VERSION, steps: [{ id: 'a', prompt: 'x', readOnly: true }, { id: 'b', prompt: 'y' }] }, MAC).actions;
  assert.equal(stepV3Facts(a).readOnly, true);
  assert.equal('readOnly' in stepV3Facts(b), false);
  assert.match(JSON.stringify(buildV3Contract({ goal: 'g', cwd: '/w', next: { validate: 'v', launch: 'l' } })), /"readOnly":"optional true, lane analyze only/);
});

test('D2: the packaged claude-code connector carries the read-only block with the D4 start command', () => {
  const block = packaged.readOnly;
  assert.equal(block.minVersion, '2.1.355');
  assert.equal(block.enforcedBy, 'its own rules');
  for (const arg of ['--restricted', '--permission-mode', 'dontAsk', '--strict-mcp-config', '{cwd}', '{taskDir}']) assert.ok(block.cmd.includes(arg), arg);
  assert.ok(block.cmd.some((arg) => arg.includes('{taskFile}')));
  assert.equal(block.cmd[block.cmd.indexOf('--tools') + 1], 'Read,Grep,Glob,WebFetch,WebSearch');
  assert.equal(block.cmd[block.cmd.indexOf('--allowedTools') + 1], 'WebFetch,WebSearch');
  assert.equal(block.cmd[block.cmd.indexOf('--settings') + 1], '{"disableAllHooks":true}');
  assert.equal(block.cmd.includes('--dangerously-skip-permissions'), false);
  for (const name of ['codex', 'grok', 'agy']) {
    let other = null;
    try { other = JSON.parse(readFileSync(new URL(`../src/providers/${name}/connector.json`, import.meta.url), 'utf8')); } catch { continue; }
    assert.equal(other.readOnly, undefined, `${name} does not offer it`);
  }
});

test('D2/D3: a locked step starts with the block command; a connector without the block throws', () => {
  const connector = { ...packaged, name: 'claude-code', conversation: { ...packaged.conversation, followUp: { cmd: ['claude', '--resume', '{sessionId}', '-p', '{prompt}'] } } };
  const runtime = connectorForStep(connector, step);
  const argv = argvWithModel(runtime, { taskFile: '/runs/wf-1/task-a-attempt-1.md', cwd: '/work' }, 'claude-opus-5');
  assert.equal(argv.includes('--dangerously-skip-permissions'), false, argv.join(' '));
  assert.deepEqual(argv.slice(argv.indexOf('--add-dir'), argv.indexOf('--add-dir') + 4), ['--add-dir', '/work', '--add-dir', '/runs/wf-1']);
  assert.ok(argv.includes('--restricted'));
  assert.equal(followUpArgv(runtime, { taskFile: '/t', cwd: '/w', sessionId: 's', prompt: 'p' }), null, 'no unlocked follow-up');
  const resumed = argvWithModel(runtime, { taskFile: '/t/task.md', cwd: '/w' }, null, { sessionId: 's', resume: true });
  assert.ok(resumed.includes('--restricted') && !resumed.includes('--dangerously-skip-permissions'), 'a resume stays locked');
  assert.throws(() => connectorForStep({ name: 'codex', spawn: { cmd: ['codex', 'exec'] } }, step), /codex has no read-only mode/);
  assert.equal(connectorForStep(connector, { id: 'b', lane: 'analyze' }), connector, 'a step without it runs as today');
});

test('D3: tool version decides: none, older or unknown is refused with the reason', () => {
  assert.equal(readOnlyRefusal(locked('claude-code', '2.1.356'), step), null);
  assert.equal(readOnlyRefusal(locked('claude-code', '2.1.355'), step), null);
  assert.equal(readOnlyRefusal(locked('claude-code', '2.1.354'), step), 'claude-code runs version 2.1.354; its read-only mode needs 2.1.355 or newer');
  assert.equal(readOnlyRefusal(locked('claude-code', null), step), 'claude-code has a read-only mode from version 2.1.355, and its tool version is unknown');
  assert.equal(readOnlyRefusal(pool('codex'), step), 'codex has no read-only mode (not offered)');
  assert.equal(readOnlyRefusal(pool('codex'), { ...step, readOnly: undefined }), null);
});

test('D3: pool selection leaves out every pool that cannot lock; no pool names each reason', () => {
  const pools = [pool('codex'), locked('claude-code', '2.1.300'), locked('claude-code:work', '2.1.356')];
  assert.deepEqual(preparePools(pools, step, 'high').map((entry) => entry.name), ['claude-code:work']);
  assert.equal(preparePools(pools, { ...step, readOnly: undefined }, 'high').length, 3, 'without it all three');
  const rows = noPoolCandidates(pools.slice(0, 2), step, 'high', { lane: 'analyze', failedProbes: new Set(), onLane: () => true, held: [], now: Date.now() });
  assert.deepEqual(rows.map((row) => row.excluded), ['codex has no read-only mode (not offered)', 'claude-code runs version 2.1.300; its read-only mode needs 2.1.355 or newer']);
  assert.deepEqual(tierOffReasons(pools.slice(0, 2), step, 'high', {}), ['codex has no read-only mode (not offered)', 'claude-code runs version 2.1.300; its read-only mode needs 2.1.355 or newer']);
});

test('D3: --dry-run with no pool able to lock says why and shows no command', async () => {
  const home = mkdtempSync(join(tmpdir(), 'bs-dry-readonly-'));
  try {
    const none = await previewStepPick({ action: { ...step, role: 'produce' }, pools: [pool('codex')], bullswarmDir: home, coreState: { decisionLog: [] }, targetDir: home });
    assert.equal(none.ok, false);
    assert.match(none.why, /^no eligible pool: codex has no read-only mode \(not offered\); route to a pool with a read-only mode .*or take readOnly off the step/);
    const one = await previewStepPick({ action: { ...step, role: 'produce' }, pools: [locked('claude-code', '2.1.356')], bullswarmDir: home, coreState: { decisionLog: [] }, targetDir: home });
    assert.equal(one.ok, true, one.why);
    assert.ok(one.pick.command.includes('--restricted'), one.pick.command.join(' '));
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('D3: a run pinned to a pool without the mode is refused for that', () => {
  const doc = (name) => ({ config: { workerRouting: { strictPool: name } } });
  const steps = { actions: [step, { id: 'b', lane: 'analyze', effort: 'high' }] };
  const pools = [pool('codex'), locked('claude-code', '2.1.356')];
  const issues = pinnedPoolIssues(doc('codex'), steps, pools);
  assert.equal(issues.length, 1);
  assert.match(issues[0], /\(a\) is read-only \(readOnly: true\), and the pinned pool codex has no read-only mode \(not offered\)/);
  assert.deepEqual(pinnedPoolIssues(doc('claude-code'), steps, pools), []);
});

test('D8: validate and preview say which tools offer the mode', () => {
  const pools = [locked('claude-code', '2.1.356'), locked('claude-code:work', '2.1.356'), pool('codex'), pool('grok'), { ...pool('agy'), enabled: false }];
  assert.equal(readOnlyPreviewLine([step], pools), 'read-only: claude-code (its own rules; no commands, no git); not offered: codex, grok');
  assert.equal(readOnlyPreviewLine([{ id: 'b' }], pools), null, 'nothing new without the setting');
});

test('a task that begins with "read-only" and is not locked gets a hint; the words alone lock nothing', () => {
  const ask = (taskText, more = {}) => runReadOnlyHint({ lane: 'analyze', taskText, ...more }, MAC);
  for (const text of ['Read-only: look at the diff.', 'read only review of src', '  **READ-ONLY** task', '# Read-only\nLook.', '“Read-only”: look.', '- read-only review', '1. Read\u2011only look']) {
    assert.equal(ask(text), 'hint: the task begins with "read-only", but its worker is not locked and could change files; add --read-only to lock it (no commands, no git)', text);
  }
  for (const text of ['Explain the read-only mode.', 'Read-onlyish words', 'Read the only file', 'Review; read-only please']) assert.equal(ask(text), null, text);
  assert.equal(ask('Read-only: look.', { readOnly: true }), null, 'already locked');
  assert.equal(ask('Read-only: look.', { lane: 'build' }), null, 'a build step cannot be locked');
  assert.equal(runReadOnlyHint({ lane: 'analyze', taskText: 'Read-only: look.' }, { platform: 'linux' }), null, 'no lock to offer off macOS');
  const { request } = runStepRequest({ lane: 'analyze', 'add-dir': '.', prompt: 'Read-only: look.' });
  assert.equal(request.readOnly, undefined);
});

test('validate lists the steps whose text or goal begins with "read-only" and that are not locked', () => {
  const actions = [
    { id: 'a', lane: 'analyze', prompt: 'Read-only: look.' }, { id: 'b', lane: 'analyze', prompt: 'Look.' },
    { id: 'c', lane: 'analyze', prompt: 'Read-only: look.', readOnly: true }, { id: 'd', lane: 'build', prompt: 'Read-only text on the page.' },
  ];
  const own = readOnlyWordsAdvisories('Check the parser', actions, MAC);
  assert.deepEqual(own.map((item) => [item.code, item.actionId]), [['read-only-not-locked', 'a']]);
  assert.match(own[0].message, /^step a begins with "read-only", .*add "readOnly": true to the step/);
  const all = readOnlyWordsAdvisories('Read-only check of the parser', actions, MAC);
  assert.deepEqual(all.map((item) => item.actionId), ['a', 'b']);
  assert.match(all[1].message, /^the goal of step b begins with "read-only"/);
});

test('D3: the tool version is a cached read; a stale or missing entry is unknown under a test', () => {
  const home = mkdtempSync(join(tmpdir(), 'bs-tool-version-'));
  try {
    const now = Date.now();
    assert.equal(cachedToolVersion(home, 'claude-a', { now }), null, 'nothing cached, nothing started');
    writeFileSync(toolVersionsFile(home), JSON.stringify({ 'claude-b': { version: '2.1.356', at: now } }));
    assert.equal(cachedToolVersion(home, 'claude-b', { now }), '2.1.356');
    let reads = 0;
    const read = () => { reads += 1; return '2.1.360'; };
    assert.equal(cachedToolVersion(home, 'claude-c', { now, read }), '2.1.360');
    assert.equal(cachedToolVersion(home, 'claude-c', { now: now + 1000, read }), '2.1.360');
    assert.equal(reads, 1, 'read once, then from the file');
    assert.equal(cachedToolVersion(home, 'claude-d', { now, read: () => { throw new Error('hung'); } }), null);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('D3: the tool version is read again when the tool file changes; an unknown read is kept only briefly', async () => {
  const { chmodSync, symlinkSync, unlinkSync } = await import('node:fs');
  const home = mkdtempSync(join(tmpdir(), 'bs-tool-version-swap-'));
  try {
    const now = Date.now();
    const v1 = join(home, 'v1');
    const v2 = join(home, 'v2');
    writeFileSync(v1, '#!/bin/sh\n');
    writeFileSync(v2, '#!/bin/sh\n# newer\n');
    chmodSync(v1, 0o755); chmodSync(v2, 0o755);
    const bin = join(home, 'claude');
    symlinkSync(v1, bin);
    let answer = '2.1.356';
    let reads = 0;
    const read = () => { reads += 1; return answer; };
    assert.equal(cachedToolVersion(home, bin, { now, read }), '2.1.356');
    assert.equal(cachedToolVersion(home, bin, { now: now + 1000, read }), '2.1.356');
    assert.equal(reads, 1);
    // A downgrade swaps the file the command points at: read again at once.
    unlinkSync(bin); symlinkSync(v2, bin); answer = '2.1.300';
    assert.equal(cachedToolVersion(home, bin, { now: now + 2000, read }), '2.1.300');
    assert.equal(reads, 2);
    // A failed or slow read is unknown for minutes, not hours.
    const failing = () => { reads += 1; return null; };
    const other = join(home, 'other');
    writeFileSync(other, '#!/bin/sh\n'); chmodSync(other, 0o755);
    assert.equal(cachedToolVersion(home, other, { now, read: failing }), null);
    assert.equal(cachedToolVersion(home, other, { now: now + 60 * 60 * 1000, read }), answer, 'an unknown read is tried again within the hour');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('D3: a swapped tool is noticed at once, also by a process that asked a moment ago', async () => {
  const { chmodSync, symlinkSync, unlinkSync } = await import('node:fs');
  const { execFileSync } = await import('node:child_process');
  const home = mkdtempSync(join(tmpdir(), 'bs-tool-version-memo-'));
  try {
    const make = (name, version) => { const file = join(home, name); writeFileSync(file, `#!/bin/sh\necho ${version}\n`); chmodSync(file, 0o755); return file; };
    const bin = join(home, 'claude');
    symlinkSync(make('v-new', '2.1.400'), bin);
    // A process of its own, not under a node test: it really runs the stub.
    const script = `
      import { cachedToolVersion } from ${JSON.stringify(new URL('../src/lib/tool-version.js', import.meta.url).href)};
      import { symlinkSync, unlinkSync } from 'node:fs';
      const ask = () => cachedToolVersion(${JSON.stringify(home)}, ${JSON.stringify(bin)});
      const first = ask();
      unlinkSync(${JSON.stringify(bin)}); symlinkSync(${JSON.stringify(make('v-older-tool', '2.1.300'))}, ${JSON.stringify(bin)});
      console.log(first, ask());`;
    const env = { ...process.env }; delete env.NODE_TEST_CONTEXT;
    assert.equal(execFileSync(process.execPath, ['--input-type=module', '-e', script], { env, encoding: 'utf8' }).trim(), '2.1.400 2.1.300');
    unlinkSync(bin);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('D1: a stored program re-read (workflow add, export) keeps readOnly and its refusals', () => {
  const stored = storedProgramV3(program({ readOnly: true }), MAC);
  const again = storedProgramV3(stored, MAC);
  assert.equal(again.actions[0].readOnly, true);
  assert.throws(() => storedProgramV3({ ...stored, actions: [{ ...stored.actions[0], lane: 'build' }] }, MAC),
    (error) => error.issues.some((issue) => /only an analyze step can be read-only/.test(issue)));
});
