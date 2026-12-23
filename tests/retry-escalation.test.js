// Retry escalation (src/workflow/escalation.js): a connector names a stronger
// model (`escalation: { "m-std": "m-max" }`); a task-caused failure on the
// weaker model retries once on the stronger one in a fresh session. A check
// that timed out or could not run, a caller pin, or no table keeps today's retry.
// Case: Manus standard by default, Max on escalation (the owner, 9 Dec 2026).

import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { dispatchV2Action } from '../src/workflow/v2-dispatch.js';
import { escalationFor, checkTimedOut } from '../src/workflow/escalation.js';

const ESC = { 'm-std': 'm-max' };

test('escalationFor: task-caused kinds escalate; setup failures, pins, repeats and no table do not', () => {
  const connector = { escalation: ESC };
  assert.equal(escalationFor({ connector, model: 'm-std', kind: 'failed-evidence', evidenceResults: [{ status: 'failed', exit: 1 }] }), 'm-max');
  assert.equal(escalationFor({ connector, model: 'm-std', kind: 'schema' }), 'm-max');
  assert.equal(escalationFor({ connector, model: 'm-std', kind: 'failed-evidence', evidenceResults: [{ status: 'failed', timedOut: true }] }), null);
  assert.equal(escalationFor({ connector, model: 'm-std', kind: 'failed-evidence', evidenceResults: [{ status: 'failed', exit: 124 }] }), null);
  assert.equal(escalationFor({ connector, model: 'm-std', kind: 'failed-evidence', checkFault: true }), null);
  assert.equal(escalationFor({ connector, model: 'm-std', kind: 'process' }), null);
  assert.equal(escalationFor({ connector, model: 'm-std', kind: 'schema', callerModel: 'm-std' }), null);
  assert.equal(escalationFor({ connector, model: 'm-std', kind: 'schema', escalated: true }), null);
  assert.equal(escalationFor({ connector, model: 'm-max', kind: 'schema' }), null);
  assert.equal(escalationFor({ connector: {}, model: 'm-std', kind: 'schema' }), null);
  assert.equal(checkTimedOut([{ status: 'passed', exit: 124 }]), false);
});

// A throwaway git repo; the worker writes owned.txt only on the attempts named
// in `writesOn`, and the step's check greps for that write.
async function dispatch({ writesOn = [2], checkCmd = 'grep -q done owned.txt', timeoutSec = 30, pool, opts = {} }) {
  const root = mkdtempSync(join(tmpdir(), 'bs-escalate-'));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  writeFileSync(join(repo, 'owned.txt'), 'base\n');
  execFileSync('git', ['init', '-q', repo]);
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test']);
  execFileSync('git', ['-C', repo, 'add', 'owned.txt']);
  execFileSync('git', ['-C', repo, 'commit', '-qm', 'base']);
  const core = { config: { depthLimit: 2 }, pools: {}, incumbents: {}, decisionLog: [] };
  const action = { id: 'do-work', lane: 'build', effort: 'low', evidence: [{ type: 'command', cmd: checkCmd, timeoutSec }] };
  let index = 0;
  const seen = [];
  try {
    const result = await dispatchV2Action({
      action, taskText: 'do it', targetDir: repo,
      paths: (ordinal) => ({ taskFile: join(root, `task-${ordinal}.md`), outFile: join(root, `out-${ordinal}.md`) }),
      pools: [pool], bullswarmDir: join(root, 'bs'), ...opts,
      dependencies: {
        watchOnce: async (connector, _task, _dir, files, extra) => {
          index += 1;
          seen.push({ model: extra?.model ?? connector?.model ?? null, conversation: extra?.conversation ?? null });
          writeFileSync(files.outFile, `attempt ${index}\n`);
          const streamFile = files.outFile.replace(/\.md$/, '.stream.jsonl');
          writeFileSync(streamFile, `${JSON.stringify({ seq: 1, source: 'stdout', providerType: 'result', kind: 'response', status: 'completed', summary: 'done' })}\n`);
          writeFileSync(join(repo, 'owned.txt'), writesOn.includes(index) ? `done ${index}\n` : `tried ${index}\n`);
          return { ok: true, why: 'exited 0', meta: { exitCode: 0, wallSec: 1, streamFile } };
        },
        loadState: () => structuredClone(core),
        saveState: (_dir, next) => Object.assign(core, structuredClone(next)),
        now: (() => { let value = Date.parse('2026-12-09T01:00:00Z'); return () => (value += 1000); })(),
        uuid: (() => { let n = 0; return () => `session-${++n}`; })(),
      },
    });
    return { result, seen };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const manus = (extra = {}) => ({
  name: 'manus', lanes: ['analyze', 'build', 'chore'], enabled: true, spawn: { cmd: ['fake'] },
  modelSelection: { flag: '--model' }, discoveredModels: ['m-std', 'm-max'],
  strategyAssignments: { low: { pool: 'manus', model: 'm-std' } }, escalation: ESC, ...extra,
});

test('a wrong result on m-std retries on m-max, and the route says it escalated', async () => {
  const { result } = await dispatch({ pool: manus() });
  assert.equal(result.ok, true, JSON.stringify(result.attempts.map((a) => [a.model, a.status, a.failureKind])));
  assert.deepEqual(result.attempts.map((a) => a.model), ['m-std', 'm-max']);
  assert.match(result.attempts[1].routeWhy ?? '', /escalated to m-max after failed-evidence on m-std/);
});

test('a check stopped by its own timeout wrapper (exit 124) is never escalated', async () => {
  const { result } = await dispatch({ pool: manus(), checkCmd: 'grep -q done owned.txt || exit 124' });
  assert.deepEqual(result.attempts.map((a) => a.model), ['m-std', 'm-std']);
  assert.ok(result.attempts.every((a) => !/escalated/.test(a.routeWhy ?? '')));
});

test('a caller model pin is never escalated', async () => {
  const { result } = await dispatch({ pool: manus(), opts: { preferredModel: 'm-std' } });
  assert.deepEqual(result.attempts.map((a) => a.model), ['m-std', 'm-std']);
});

test('a connector without an escalation table keeps today\'s retry', async () => {
  const { result } = await dispatch({ pool: manus({ escalation: undefined }) });
  assert.deepEqual(result.attempts.map((a) => a.model), ['m-std', 'm-std']);
});

// Review txcpja findings.
import { preparePools } from '../src/workflow/dispatch-pools.js';

test('an outside blocker in the report stops escalation for every kind (schema included)', () => {
  assert.equal(escalationFor({ connector: { escalation: ESC }, model: 'm-std', kind: 'schema', outsideBlocked: true }), null);
});

test('an escalated model is not a caller pin: it keeps the rung lane limit and records connector-escalation', () => {
  const p = manus({ strategyRungLanes: { manus: { low: ['analyze'] } } });
  const build = { id: 'x', lane: 'build' };
  assert.equal(preparePools([p], build, 'low', { preferredModel: 'm-max', pinSource: 'connector-escalation' }).length, 0);
  assert.equal(preparePools([p], build, 'low', { preferredModel: 'm-max' }).length, 1, 'a caller pin still skips the lane limit');
  const [kept] = preparePools([manus()], build, 'low', { preferredModel: 'm-max', pinSource: 'connector-escalation' });
  assert.equal(kept.modelPolicy.source, 'connector-escalation');
});

test('an escalated retry no pool can run says it needed the stronger model, not "clear your pin"', async () => {
  const { result } = await dispatch({ pool: manus({ discoveredModels: ['m-std'] }) });
  assert.equal(result.ok, false);
  assert.deepEqual(result.attempts.map((a) => a.model), ['m-std']);
  assert.match(result.verdict.why, /the escalated retry needs m-max/);
  assert.equal(result.attempts[0].willRetry, false);
});

// Review mt5nms: the no-pool reasons treat an escalated model as one, not a caller pin.
import { tierOffV2DispatchReasons as tierOffReasons } from '../src/workflow/v2-dispatch.js';
import { noPoolCandidates } from '../src/workflow/dispatch-no-pool.js';

test('no-pool reasons keep the rung lane limit for an escalated model', () => {
  const p = manus({ strategyRungLanes: { manus: { low: ['analyze'] } } });
  const build = { id: 'x', lane: 'build' };
  const esc = { preferredModel: 'm-max', pinSource: 'connector-escalation', now: Date.parse('2026-12-09T02:00:00Z') };
  assert.match(tierOffReasons([p], build, 'low', esc).join(' '), /analyze/);
  assert.deepEqual(tierOffReasons([p], build, 'low', { ...esc, pinSource: 'caller-model' }), []);
  const [row] = noPoolCandidates([p], build, 'low', {
    ...esc, lane: 'build', strictPool: null, routeFilter: null, failedProbes: new Set(), onLane: () => true, held: [], ignoreBurstGate: true,
  });
  assert.match(row.excluded ?? '', /analyze/, JSON.stringify(row));
});
