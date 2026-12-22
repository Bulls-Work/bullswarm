import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runStepEvidence } from '../src/workflow/evidence-runner.js';
import { evidenceResultsIssues } from '../src/workflow/step-vocabulary.js';

// A machine's test-slot wrapper would stretch the deadline; these tests want none.
delete process.env.BULLSWARM_EVIDENCE_WRAP;
delete process.env.BULLSWARM_EVIDENCE_SLOT_WAIT_SEC;

// A fake spawn: each call takes the next scripted behaviour. 'timeout' never
// exits on its own (the 1 s deadline stops it; the fake then exits on the
// signal's timer); a number exits with that code at once. The pid is one no
// process group has, so the runner's group kill is a no-op.
function fakeSpawn(script) {
  const calls = [];
  const spawn = (command, args, options) => {
    const behaviour = script[calls.length] ?? 0;
    calls.push({ command, args, options });
    const child = new EventEmitter();
    child.pid = 2_147_000_000 + calls.length;
    child.stdout = new EventEmitter(); child.stdout.setEncoding = () => {}; child.stdout.destroy = () => {};
    child.stderr = new EventEmitter(); child.stderr.setEncoding = () => {}; child.stderr.destroy = () => {};
    const end = (code, signal) => setTimeout(() => { child.emit('exit', code, signal); child.emit('close', code, signal); }, 0);
    if (behaviour === 'timeout') setTimeout(() => { child.emit('exit', null, 'SIGTERM'); child.emit('close', null, 'SIGTERM'); }, 1100);
    else end(behaviour, null);
    return child;
  };
  return { spawn, calls };
}

function setup(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'acme-rerun-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const outFile = join(dir, 'out.md');
  writeFileSync(outFile, 'done\n');
  return { dir, outFile, logFileFor: (k) => join(dir, `evidence-step-attempt-1-${k}.log`) };
}

const item = { type: 'command', cmd: 'npm test', timeoutSec: 1 };

test('a check that times out and then passes on a rerun is passed, marked rerunAfterTimeout', async (t) => {
  const { dir, outFile, logFileFor } = setup(t);
  const { spawn, calls } = fakeSpawn(['timeout', 0]);
  const events = [];
  const run = await runStepEvidence([item], { cwd: dir, outFile, logFileFor, spawn, onEvidence: (e) => events.push(e) });
  assert.equal(calls.length, 2);
  const [entry] = run.results;
  assert.equal(entry.status, 'passed');
  assert.equal(entry.rerunAfterTimeout, true);
  assert.equal(typeof entry.firstDurationMs, 'number');
  assert.equal(typeof entry.durationMs, 'number');
  // A command item carries no notes (schema-only); the note goes to the rerun's log.
  assert.equal(entry.notes, undefined);
  assert.match(readFileSync(entry.log, 'utf8'), /passed on a rerun after the first run timed out after 1s/);
  assert.equal(run.failed, false);
  assert.ok(events.filter((e) => e.stage === 'started').length >= 2, 'the rerun shows as started again');
});

test('a check that times out twice fails, and says so', async (t) => {
  const { dir, outFile, logFileFor } = setup(t);
  const { spawn, calls } = fakeSpawn(['timeout', 'timeout', 0]);
  const run = await runStepEvidence([item], { cwd: dir, outFile, logFileFor, spawn });
  assert.equal(calls.length, 2, 'at most one rerun');
  const [entry] = run.results;
  assert.equal(entry.status, 'failed');
  assert.equal(entry.rerunAfterTimeout, true);
  assert.equal(entry.why, 'timed out after 1s, and again on a rerun');
  assert.equal(run.why, 'npm test → timed out after 1s, and again on a rerun');
});

test('a non-zero exit is never rerun', async (t) => {
  const { dir, outFile, logFileFor } = setup(t);
  const { spawn, calls } = fakeSpawn([3, 0]);
  const run = await runStepEvidence([item], { cwd: dir, outFile, logFileFor, spawn });
  assert.equal(calls.length, 1);
  assert.equal(run.results[0].why, 'exit 3');
  assert.equal(run.results[0].rerunAfterTimeout, undefined);
});

test('a cancelled check is never rerun', async (t) => {
  const { dir, outFile, logFileFor } = setup(t);
  const { spawn, calls } = fakeSpawn(['timeout', 0]);
  const run = await runStepEvidence([item], { cwd: dir, outFile, logFileFor, spawn, pollMs: 20, shouldCancel: () => calls.length >= 1 });
  assert.equal(calls.length, 1);
  assert.equal(run.stopped, true);
  assert.equal(run.results[0].status, 'not-run');
});

test('the rerun writes its own log file and the first log stays', async (t) => {
  const { dir, outFile, logFileFor } = setup(t);
  const { spawn } = fakeSpawn(['timeout', 0]);
  const run = await runStepEvidence([item], { cwd: dir, outFile, logFileFor, spawn });
  const first = logFileFor(1);
  const rerun = join(dir, 'evidence-step-attempt-1-1-rerun.log');
  assert.ok(existsSync(first), 'first log kept');
  assert.ok(existsSync(rerun), 'rerun log written');
  assert.equal(run.results[0].log, rerun);
});

// Review kdqi8s: every entry the rerun builds must be one the stored state and
// the result envelope accept (evidenceResultsIssues is their shared validator).
test('a rerun entry, passed or failed, is a valid stored evidence result', async (t) => {
  for (const script of [['timeout', 0], ['timeout', 'timeout'], ['timeout', 3]]) {
    const { dir, outFile, logFileFor } = setup(t);
    const { spawn } = fakeSpawn(script);
    const run = await runStepEvidence([item], { cwd: dir, outFile, logFileFor, spawn });
    assert.equal(run.results[0].rerunAfterTimeout, true, script.join(','));
    assert.deepEqual(evidenceResultsIssues(run.results, 'evidenceResults'), [], script.join(','));
  }
  // The new fields are typed, not free-form.
  const bad = [{ type: 'command', cmd: 'x', status: 'passed', rerunAfterTimeout: 'yes', firstDurationMs: -1 }];
  const issues = evidenceResultsIssues(bad, 'evidenceResults');
  assert.ok(issues.some((issue) => issue.includes('rerunAfterTimeout must be true')), issues.join('; '));
  assert.ok(issues.some((issue) => issue.includes('firstDurationMs must be a non-negative number')), issues.join('; '));
});

// Review yrt5g2: the rerun's own verdict decides the log note; a rerun that
// exits 0 but changes the deliverable is failed, and its log never says passed.
test('a rerun that changes the deliverable is failed and its log does not say passed', async (t) => {
  const { dir, outFile, logFileFor } = setup(t);
  const { spawn } = fakeSpawn(['timeout', 0]);
  let reads = 0;
  // The tree is unchanged through the first run, then the rerun changes made.txt.
  const scope = {
    mode: 'other', git: false, comparesHead: true,
    hash: () => new Map([['made.txt', (reads += 1) <= 2 ? '1' : '2']]),
    head: () => null, observedHead: () => null, untracked: () => null,
  };
  const run = await runStepEvidence([item], { cwd: dir, outFile, logFileFor, spawn, scope });
  const [entry] = run.results;
  assert.equal(entry.rerunAfterTimeout, true);
  assert.equal(entry.status, 'failed');
  assert.match(entry.why, /changed the deliverable: made\.txt/);
  assert.doesNotMatch(readFileSync(entry.log, 'utf8'), /passed on a rerun/);
});

test('a rerun that exits non-zero says both runs', async (t) => {
  const { dir, outFile, logFileFor } = setup(t);
  const { spawn } = fakeSpawn(['timeout', 3]);
  const run = await runStepEvidence([item], { cwd: dir, outFile, logFileFor, spawn });
  assert.equal(run.results[0].status, 'failed');
  assert.equal(run.results[0].why, 'timed out after 1s, then exit 3 on a rerun');
});
