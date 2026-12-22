// From inside a worker (BULLSWARM_DEPTH set), the verbs that steer a run act
// only on a run that worker itself started (src/workflow/cli-run-lookup.js
// workerSteerRefusal); outside a worker nothing changes.
import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { callerIdentity, normalizeCaller } from '../src/lib/caller.js';
import { workerEnv } from '../src/workflow/v2-dispatch.js';
import { GOAL_CALLER_SCHEMA_VERSION } from '../src/workflow/goal.js';
import { requestCancel } from '../src/workflow/dashboard-cancel.js';

const CLI = resolve(import.meta.dirname, '..', 'bin', 'bullswarm.js');
const RUN_ID = 'wf-mxaaaaaa-abcdef';
const OWN = `${RUN_ID}/build`;

function home(caller) {
  const dir = mkdtempSync(join(tmpdir(), 'bs-steer-'));
  const runDir = join(dir, 'workflows', RUN_ID);
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, 'state.json'), JSON.stringify({ runId: RUN_ID, shortId: 'abc234' }));
  if (caller) writeFileSync(join(runDir, 'caller.json'), JSON.stringify({ schemaVersion: GOAL_CALLER_SCHEMA_VERSION, caller, recordedAt: '2026-12-22T00:00:00.000Z' }));
  writeFileSync(join(dir, 'steps.json'), '[]');
  return dir;
}

function cli(dir, args, extra = {}) {
  const env = { ...process.env, BULLSWARM_HOME: dir, ...extra };
  for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
  return spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8', timeout: 30_000 });
}

const VERBS = [
  ['workflow', 'continue', RUN_ID, 'g1'],
  ['workflow', 'step', 'accept', RUN_ID, 's1'],
  ['workflow', 'step', 'rerun', RUN_ID, 's1'],
  ['workflow', 'add', RUN_ID, '--steps', 'STEPS'],
  ['workflow', 'plan', 'revise', RUN_ID],
  ['workflow', 'resume', RUN_ID],
  ['workflow', 'step', 'restart', RUN_ID, 's1'],
  ['workflow', 'steer', RUN_ID, 'do something else'],
  ['workflow', 'pause', RUN_ID],
  ['workflow', 'goal', '--resume', RUN_ID],
  ['workflow', 'cancel', RUN_ID],
  ['workflow', 'cancel', 'abc234'],
  ['workflow', 'runs', 'delete', RUN_ID, '--yes', '--force'],
  ['runs', 'delete', RUN_ID, '--yes', '--force'],
];
const argsFor = (dir, args) => args.map((arg) => (arg === 'STEPS' ? join(dir, 'steps.json') : arg));
const files = (dir) => readdirSync(join(dir, 'workflows', RUN_ID)).sort();

test('inside a worker, every steering verb refuses a run with no worker record, exit 2, one line, nothing written', () => {
  const dir = home({ herdrPane: null, claudeSession: null, cwd: '/tmp' });
  try {
    const before = files(dir);
    for (const args of VERBS) {
      const out = cli(dir, argsFor(dir, args), { BULLSWARM_DEPTH: '1', BULLSWARM_WORKER: OWN });
      assert.equal(out.status, 2, `${args.join(' ')}: ${out.stderr}`);
      const lines = out.stderr.trim().split('\n');
      assert.equal(lines.length, 1, `${args.join(' ')}: ${out.stderr}`);
      assert.match(lines[0], /inside a Bullswarm worker \(BULLSWARM_DEPTH=1\), and run abc234 was not started by this worker/);
      assert.deepEqual(files(dir), before, args.join(' '));
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('inside a worker, a run another worker started is refused; with --json the refusal is one JSON object', () => {
  const dir = home({ herdrPane: null, claudeSession: null, cwd: '/tmp', nested: true, worker: `${RUN_ID}/other` });
  try {
    const out = cli(dir, ['workflow', 'continue', RUN_ID, 'g1', '--json'], { BULLSWARM_DEPTH: '1', BULLSWARM_WORKER: OWN });
    assert.equal(out.status, 2);
    const doc = JSON.parse(out.stdout);
    assert.equal(doc.refused, 'inside-worker');
    assert.equal(doc.verb, 'continue');
    assert.equal(doc.runId, RUN_ID);
    assert.match(doc.message, /not started by this worker/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a worker steers the run it started itself, and outside a worker nothing changes', () => {
  const dir = home({ herdrPane: null, claudeSession: null, cwd: '/tmp', nested: true, worker: OWN });
  try {
    for (const extra of [{ BULLSWARM_DEPTH: '1', BULLSWARM_WORKER: OWN }, { BULLSWARM_DEPTH: undefined, BULLSWARM_WORKER: undefined }]) {
      const out = cli(dir, ['workflow', 'continue', RUN_ID, 'g1'], extra);
      // Past the guard: this bare fixture is not a v3 run, so the next refusal is the view-only one.
      assert.doesNotMatch(out.stderr, /inside a Bullswarm worker/);
      assert.match(out.stderr, /view-only/);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('inside a worker, cancel and runs delete with --json refuse with the same object as the other verbs', () => {
  const dir = home({ herdrPane: null, claudeSession: null, cwd: '/tmp', nested: true, worker: `${RUN_ID}/other` });
  try {
    for (const [verb, args] of [['cancel', ['workflow', 'cancel', RUN_ID, '--json']], ['runs delete', ['runs', 'delete', 'abc234', '--yes', '--force', '--json']]]) {
      const out = cli(dir, args, { BULLSWARM_DEPTH: '1', BULLSWARM_WORKER: OWN });
      assert.equal(out.status, 2, verb);
      const doc = JSON.parse(out.stdout);
      assert.deepEqual([doc.refused, doc.verb, doc.runId, doc.shortId], ['inside-worker', verb, RUN_ID, 'abc234']);
      assert.match(doc.message, /not started by this worker/);
      assert.deepEqual(files(dir), ['caller.json', 'state.json']);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('inside a worker, tui --cancel and requestCancel ask no other run to stop', () => {
  const dir = home({ herdrPane: null, claudeSession: null, cwd: '/tmp' });
  const saved = [process.env.BULLSWARM_DEPTH, process.env.BULLSWARM_WORKER];
  try {
    // Not a legacy state, so tui --cancel gets as far as the ask itself.
    writeFileSync(join(dir, 'workflows', RUN_ID, 'state.json'), JSON.stringify({
      schemaVersion: 'bullswarm.workflow.state.v2', runId: RUN_ID, shortId: 'abc234', lifecycle: { status: 'running' },
    }));
    const out = cli(dir, ['workflow', 'tui', RUN_ID, '--cancel'], { BULLSWARM_DEPTH: '1', BULLSWARM_WORKER: OWN });
    assert.equal(out.status, 2);
    const asJson = cli(dir, ['workflow', 'tui', RUN_ID, '--cancel', '--json'], { BULLSWARM_DEPTH: '1', BULLSWARM_WORKER: OWN });
    assert.equal(asJson.status, 2);
    assert.equal(JSON.parse(asJson.stdout).refused, 'inside-worker');
    assert.match(out.stderr, /^✗ refused: this command runs inside a Bullswarm worker/);
    assert.deepEqual(files(dir), ['caller.json', 'state.json']);
    process.env.BULLSWARM_DEPTH = '1';
    process.env.BULLSWARM_WORKER = OWN;
    // What the dashboard's stop key calls.
    assert.throws(() => requestCancel(dir, 'abc234', { source: 'interactive-tui' }), /^Error: refused: .*run abc234 was not started by this worker/);
    assert.deepEqual(files(dir), ['caller.json', 'state.json']);
  } finally {
    for (const [index, key] of ['BULLSWARM_DEPTH', 'BULLSWARM_WORKER'].entries()) {
      if (saved[index] === undefined) delete process.env[key]; else process.env[key] = saved[index];
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a worker cancels and deletes the run it started, and so does anyone outside a worker', () => {
  for (const extra of [{ BULLSWARM_DEPTH: '1', BULLSWARM_WORKER: OWN }, { BULLSWARM_DEPTH: undefined, BULLSWARM_WORKER: undefined }]) {
    const dir = home({ herdrPane: null, claudeSession: null, cwd: '/tmp', nested: true, worker: OWN });
    try {
      const run = join(dir, 'workflows', RUN_ID);
      writeFileSync(join(run, 'state.json'), JSON.stringify({
        schemaVersion: 'bullswarm.workflow.state.v2', runId: RUN_ID, shortId: 'abc234', lifecycle: { status: 'running' },
      }));
      const cancelled = cli(dir, ['workflow', 'tui', RUN_ID, '--cancel'], extra);
      assert.equal(cancelled.status, 0, cancelled.stderr);
      assert.ok(files(dir).includes('cancellation.json'));
      // The bare fixture's state is not a full one: past the guard, its own refusal.
      assert.doesNotMatch(cli(dir, ['workflow', 'cancel', RUN_ID], extra).stderr, /inside a Bullswarm worker/);
      const deleted = cli(dir, ['runs', 'delete', RUN_ID, '--yes', '--force'], extra);
      assert.equal(deleted.status, 0, deleted.stderr);
      assert.equal(existsSync(run), false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test('reading verbs are not steering verbs', () => {
  const dir = home(null);
  try {
    for (const args of [['workflow', 'runs', 'show', RUN_ID], ['workflow', 'runs']]) {
      const out = cli(dir, args, { BULLSWARM_DEPTH: '1' });
      assert.doesNotMatch(`${out.stdout}${out.stderr}`, /inside a Bullswarm worker/, args.join(' '));
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a worker environment names its run and step, never an outer worker\'s', () => {
  const env = workerEnv({ BULLSWARM_DEPTH: '1', BULLSWARM_WORKER: `${RUN_ID}/outer`, PATH: '/bin' }, 'wf-mxbbbbbb-012345', 'review');
  assert.equal(env.BULLSWARM_DEPTH, '2');
  assert.equal(env.BULLSWARM_WORKER, 'wf-mxbbbbbb-012345/review');
  assert.equal('BULLSWARM_WORKER' in workerEnv({ BULLSWARM_WORKER: OWN }, null, 'x'), false);
});

test('a run started inside a worker records that worker; outside one, no worker is recorded', () => {
  assert.equal(callerIdentity({ env: { BULLSWARM_DEPTH: '1', BULLSWARM_WORKER: OWN }, cwd: '/tmp' }).worker, OWN);
  assert.equal('worker' in callerIdentity({ env: { BULLSWARM_WORKER: OWN }, cwd: '/tmp' }), false);
  assert.equal('worker' in callerIdentity({ env: { BULLSWARM_DEPTH: '1', BULLSWARM_WORKER: 'not an id' }, cwd: '/tmp' }), false);
  assert.equal(normalizeCaller({ nested: true, worker: OWN }).worker, OWN);
  assert.equal('worker' in normalizeCaller({ worker: OWN }), false);
});
