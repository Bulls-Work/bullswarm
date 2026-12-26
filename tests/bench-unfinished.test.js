// run-bench.mjs scores a run only when it has ended with a worker for every
// step. On 2026-12-26 it stopped watching after 90 minutes, waiting time
// included, and wrote 30/77 for a run at its first of three steps; and it put
// the hidden tests beside workers still at work.

import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { rank } from '../bench/eval-suite/rank.mjs';

const SCRIPT = fileURLToPath(new URL('../bench/eval-suite/run-bench.mjs', import.meta.url));

// A stand-in for the bullswarm command: STUB_END says how the run ends, or
// `never`: every watch times out until the run is cancelled.
const STUB = `#!/usr/bin/env node
const { appendFileSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const args = process.argv.slice(2); const end = process.env.STUB_END;
const dir = join(process.env.BULLSWARM_HOME, 'workflows', 'wf-stub'); const file = join(dir, 'state.json');
appendFileSync(join(process.env.BULLSWARM_HOME, 'calls.txt'), args.slice(0, 2).join(' ') + '\\n');
const save = (status, actions = []) => writeFileSync(file, JSON.stringify({ lifecycle: { status, startedAt: '2026-12-26T10:00:00Z', ...(status === 'running' ? {} : { finishedAt: '2026-12-26T10:05:00Z' }) }, actions, attempts: [] }));
if (args[0] === '--version') console.log('0.0.0');
else if (args[1] === 'goal' && end === 'no-start') { console.error('bad flags'); process.exit(2); }
else if (args[1] === 'goal') { mkdirSync(dir, { recursive: true }); save('running'); console.log(JSON.stringify({ runId: 'wf-stub', shortId: 'stub' })); }
else if (args[1] === 'cancel') save('cancelled');
else if (args[1] === 'watch') {
  if (end === 'watch-fails-once' && readFileSync(join(process.env.BULLSWARM_HOME, 'calls.txt'), 'utf8').split('workflow watch').length === 2) { console.error('watch broke'); process.exit(1); }
  if (end === 'watch-fails-once') { save('completed'); console.log('outcome: completed'); }
  else if (end === 'never') console.log(JSON.parse(readFileSync(file, 'utf8')).lifecycle.status === 'running' ? 'watch timed out' : 'outcome: cancelled');
  else {
    save(end === 'completed' ? 'completed' : 'partial', end === 'completed' ? [] : [{ id: 'a', status: 'failed', lastFailure: { kind: end, message: 'the reason' } }]);
    console.log('outcome: ' + end);
  }
}
`;

function bench(t, end, ...flags) {
  const root = mkdtempSync(join(tmpdir(), 'bench-unfinished-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home'); mkdirSync(home);
  const stub = join(root, 'bullswarm.cjs'); writeFileSync(stub, STUB); chmodSync(stub, 0o755);
  // The kit's own `node --test` would answer to this test's runner instead of printing.
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  const run = spawnSync(process.execPath, [SCRIPT, '--out', join(root, 'out'), '--tasks', 't2-review-loop', '--bullswarm', stub, ...flags], { encoding: 'utf8', env: { ...env, BULLSWARM_HOME: home, STUB_END: end } });
  assert.equal(run.status, 0, run.stderr);
  const doc = JSON.parse(readFileSync(join(root, 'out', 'bench.json'), 'utf8'));
  return { result: doc.results[0], text: run.stdout, calls: readFileSync(join(home, 'calls.txt'), 'utf8'), work: join(root, 'out', 'work', 't2-review-loop') };
}

test('a run that ended is scored, in a copy: the hidden tests never enter its work folder', (t) => {
  const { result, work } = bench(t, 'completed');
  assert.equal(result.score.total, 32);
  assert.ok(result.score.passed < 32, 'the untouched fixture does not pass');
  assert.equal(result.unfinished, undefined);
  assert.ok(existsSync(join(work, 'src')));
  assert.equal(existsSync(join(work, 'tests', 'hidden')), false);
});

test('a run still at work at the time limit is cancelled and has no score', (t) => {
  const { result, text, calls, work } = bench(t, 'never', '--max-hours', '0.0003');
  assert.equal(result.score, null);
  assert.match(result.unfinished, /still at work after [\d.]+ hours; cancelled/);
  assert.match(calls, /workflow cancel/);
  assert.equal(result.status, 'cancelled', 'the next task starts only when this one has ended');
  assert.match(text, /\| unfinished \|/);
  assert.equal(existsSync(join(work, 'tests', 'hidden')), false);
});

test('a run whose step got no worker has no score; one whose worker failed has', (t) => {
  for (const kind of ['unavailable', 'quota']) {
    const { result } = bench(t, kind);
    assert.equal(result.score, null, kind);
    assert.match(result.unfinished, /no worker for step a: the reason/);
  }
  assert.equal(bench(t, 'check').result.score.total, 32);
});

test('a run that never started has no score', (t) => {
  const { result } = bench(t, 'no-start');
  assert.equal(result.score, null);
  assert.equal(result.unfinished, 'the run did not start');
  assert.match(result.notes.join(), /launch failed: bad flags/);
});

test('a watch that breaks while the run works on is started again, not taken for the end', (t) => {
  const { result, calls } = bench(t, 'watch-fails-once');
  assert.equal(result.score.total, 32);
  assert.doesNotMatch(calls, /workflow cancel/);
});

test('the ranking treats an unfinished task as not run', () => {
  const done = (id, passed) => ({ id, score: { passed, total: 10 }, interventions: 0, wallMin: 1, tokens: 1, apiUsdEquivalent: 1, attempts: 1 });
  const report = rank([
    { label: 'a', bench: { results: [done('t1', 9), { ...done('t2', 0), score: null, unfinished: 'no worker' }] } },
    { label: 'b', bench: { results: [done('t1', 8), done('t2', 10)] } },
  ]);
  assert.deepEqual(report.commonTasks, ['t1']);
  assert.deepEqual(report.skipped, { t2: ['a'] });
  assert.equal(report.ranking[0].label, 'a');
  assert.equal(report.ranking[0].tasksRun, 1);
});
