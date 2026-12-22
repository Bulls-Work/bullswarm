// From inside a worker (BULLSWARM_DEPTH set), the verbs that steer a run act
// only on a run that worker itself started (src/workflow/cli-run-lookup.js
// workerSteerRefusal); outside a worker nothing changes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { callerIdentity, normalizeCaller } from '../src/lib/caller.js';
import { workerEnv } from '../src/workflow/v2-dispatch.js';
import { GOAL_CALLER_SCHEMA_VERSION } from '../src/workflow/goal.js';

const CLI = resolve(import.meta.dirname, '..', 'bin', 'bullswarm.js');
const RUN_ID = 'wf-mxaaaaaa-abcdef';
const OWN = `${RUN_ID}/build`;

function home(caller) {
  const dir = mkdtempSync(join(tmpdir(), 'bs-steer-'));
  const runDir = join(dir, 'workflows', RUN_ID);
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, 'state.json'), JSON.stringify({ runId: RUN_ID, shortId: 'abc123' }));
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
      assert.match(lines[0], /inside a Bullswarm worker \(BULLSWARM_DEPTH=1\), and run abc123 was not started by this worker/);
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

test('reading verbs and cancel are not steering verbs', () => {
  const dir = home(null);
  try {
    for (const args of [['workflow', 'runs', 'show', RUN_ID], ['workflow', 'cancel', RUN_ID]]) {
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
