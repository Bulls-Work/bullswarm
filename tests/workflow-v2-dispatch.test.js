import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import {
  MARKED_THROTTLE_MAX_WAIT_MS,
  appliedStepRestart, classifyV2DispatchFailure, deliverableVerdict, dispatchV2Action, durableAttemptHandoff,
  prepareV2DispatchPools, requestStepRestart, snapshotPossible, statDeliverablePaths,
} from '../src/workflow/v2-dispatch.js';
import { trackedStat as trackedDiffStatForTests } from '../src/workflow/dispatch-snapshot.js';
import { countRetries } from '../src/workflow/step-vocabulary.js';
import { storedProgramV3 } from '../src/workflow/program-v3.js';
import { resolveRouteFilter } from '../src/workflow/step-route.js';
import { runV2AutonomousWorkflow } from '../src/workflow/v2-runtime.js';
import { handoffBlock } from '../src/workflow/retry-handoff.js';
import { runStepEvidence } from '../src/workflow/evidence-runner.js';
import { loadState, saveState } from '../src/lib/state.js';
import { listAssignments } from '../src/lib/assignments.js';
import { pickPool } from '../src/lib/route.js';
import { retryPoolTiers, retryTierNote } from '../src/workflow/dispatch-pools.js';
import {
  createV2GoalDocument, createV2DurableState, deserializeV2DurableState,
} from '../src/workflow/v2-state.js';
import { removeSettled } from './fixtures/settled-cleanup.mjs';

const action = { id: 'do-work', lane: 'build', effort: 'low' };
const connector = (name, extra = {}) => ({
  name, lanes: ['analyze', 'build', 'chore'], enabled: true, spawn: { cmd: ['fake'] },
  modelSelection: { flag: '--model' }, strategyAssignments: { low: { pool: name, model: 'gpt-5.6-luna' } },
  ...extra,
});

function harness(verdicts, coreOverrides = {}) {
  const core = { config: { depthLimit: 2 }, pools: {}, incumbents: {}, decisionLog: [], ...coreOverrides };
  let index = 0;
  return {
    dependencies: {
      watchOnce: async (_connector, _task, _dir, paths, opts) => {
        const item = verdicts[index++];
        return typeof item === 'function' ? item({ paths, opts }) : item;
      },
      loadState: () => structuredClone(core),
      saveState: (_dir, next) => Object.assign(core, structuredClone(next)),
      now: (() => { let value = Date.parse('2026-08-31T01:00:00Z'); return () => (value += 1000); })(),
      uuid: () => 'session-fixed',
      // No jitter unless a test asks: the backoff schedule reads exact.
      random: () => 0,
    },
    core,
  };
}

function gitWorkspace(root) {
  const repo = join(root, 'repo');
  mkdirSync(repo);
  writeFileSync(join(repo, 'owned.txt'), 'base\n');
  execFileSync('git', ['init', '-q', repo]);
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test']);
  execFileSync('git', ['-C', repo, 'add', 'owned.txt']);
  execFileSync('git', ['-C', repo, 'commit', '-qm', 'base']);
  return repo;
}

const produceFiles = (extra = {}) => ({
  id: 'write-work', role: 'produce', lane: 'build', effort: 'medium',
  deliverable: { type: 'files' }, ownedFiles: ['owned.txt'], ...extra,
});

// One scripted dispatch against a throwaway git repo, or a plain directory
// when `plain` is set. `watches` are the fake worker verdicts, in order. One
// attempt unless the test says otherwise: these judge the gate, and the
// retry a gate failure gets is the failure rule's (below).
async function withGate(prefix, { action, watches = [() => good], plain = false, prepare, ...dispatch }, check) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const repo = plain ? join(root, 'plain') : gitWorkspace(root);
  if (plain) mkdirSync(repo, { recursive: true });
  const home = join(root, 'home');
  mkdirSync(home);
  try {
    if (prepare) prepare(repo);
    const verdicts = typeof watches === 'function' ? watches(repo) : watches;
    const result = await dispatchV2Action({
      action,
      taskText: 'do the step',
      targetDir: repo,
      paths: {
        taskFile: join(home, `task-${action.id}-attempt-1.md`),
        outFile: join(home, `out-${action.id}-attempt-1.md`),
      },
      pools: [connector('sample-pool')],
      bullswarmDir: home,
      dependencies: harness(verdicts).dependencies,
      maxMechanicalRetries: 0,
      ...dispatch,
    });
    await check({ result, repo, home });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// The free-model liveness probe (src/lib/probe.js) runs before a dispatch to a
// rung that names a free model, and by default it spawns the pool's OWN CLI.
// The staller fixture below never answers anything, so a real probe would burn
// its full 30-second budget and then skip the pool for `probe: timeout` —
// the stall/fallback/handoff behaviour these fixtures exist to test would
// never be reached. Injecting the probe seam declares the free rung live and
// records what was probed, so the probe's own tests (tests/probe.test.js) stay
// the place its liveness logic is checked.
function probeSeam(result = { ok: true, reason: null }) {
  const calls = [];
  return {
    calls,
    probeFreeModel: async ({ pool, model }) => {
      calls.push(`${pool.name}:${model}`);
      return { ...result, at: new Date().toISOString() };
    },
  };
}

const paths = { taskFile: '/tmp/task.md', outFile: '/tmp/out.md' };
const good = { ok: true, why: 'structured output validated', meta: { exitCode: 0, wallSec: 1, usage: { totalTokens: 10 } } };

test('a decision append never overwrites a state change made while the worker ran (D5)', async () => {
  // No loadState/saveState injection: this exercises the REAL locked
  // read-modify-write against a real state.json, which is where the
  // last-writer-wins bug lived.
  const home = mkdtempSync(join(tmpdir(), 'bs-v2-dispatch-state-'));
  try {
    saveState(home, {
      version: 1, config: { depthLimit: 2 },
      pools: { 'luna-1': { enabled: true }, beta: { enabled: true } },
      incumbents: {}, decisionLog: [],
    });
    const result = await dispatchV2Action({
      action, taskText: 'do it', targetDir: home, paths, pools: [connector('luna-1')],
      bullswarmDir: home,
      dependencies: {
        watchOnce: async () => {
          // The operator command, run while the worker is "in flight".
          const live = loadState(home);
          live.pools.beta.enabled = false;
          saveState(home, live);
          return good;
        },
      },
    });
    assert.equal(result.ok, true);
    const state = loadState(home);
    assert.equal(state.pools.beta.enabled, false, 'the concurrent write survived the append');
    assert.equal(state.decisionLog.length, 1, 'and the append itself landed');
    assert.equal(state.decisionLog[0].picked, 'luna-1');
    assert.equal(state.decisionLog[0].source, 'workflow-v2');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('a usage limit appends its decision to the live file and stores no pause on the pool (D5)', async () => {
  const home = mkdtempSync(join(tmpdir(), 'bs-v2-dispatch-limit-'));
  try {
    saveState(home, {
      version: 1, config: { depthLimit: 2 },
      pools: { 'luna-1': { enabled: true }, beta: { enabled: true } },
      incumbents: { build: 'luna-1' }, decisionLog: [],
    });
    await dispatchV2Action({
      action, taskText: 'do it', targetDir: home, paths, pools: [connector('luna-1')],
      bullswarmDir: home,
      dependencies: {
        watchOnce: async () => {
          writeFileSync(join(home, 'marker'), 'worker ran');
          const live = loadState(home);
          live.pools.beta.enabled = false;
          saveState(home, live);
          const until = Date.now() + 3600_000;
          return {
            ok: false, why: 'usage limit reached', failureKind: 'quota', meta: { exitCode: 1 },
            retryAfter: new Date(until).toISOString(),
            usageLimit: {
              rule: 'message', limit: 'window', until,
              line: 'usage limit reached · resets in 1 hour', why: 'usage limit reached',
            },
          };
        },
      },
    });
    assert.equal(readFileSync(join(home, 'marker'), 'utf8'), 'worker ran');
    const state = loadState(home);
    assert.equal(state.pools.beta.enabled, false, 'the concurrent write survived');
    assert.equal(state.decisionLog.length, 1, 'the decision landed');
    assert.equal(state.decisionLog[0].picked, 'luna-1');
    assert.deepEqual(state.pools['luna-1'], { enabled: true }, 'nothing about the limit is stored on the pool');
    assert.equal(state.incumbents.build, 'luna-1', 'incumbency is untouched: the meter gate keeps a spent pool out');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('failure classification does not invent a process crash when exit metadata is absent', () => {
  assert.equal(classifyV2DispatchFailure({ ok: false, why: 'content rejected' }), 'semantic');
  assert.equal(classifyV2DispatchFailure({ ok: false, failureKind: 'schema' }), 'schema');
  assert.equal(classifyV2DispatchFailure({ ok: false, meta: { exitCode: 2 } }), 'process');
  assert.equal(classifyV2DispatchFailure({ ok: false, failureKind: 'provider' }), 'provider');
});

test('literal empty output from a free pool is a provider failure, not semantic work', () => {
  assert.equal(classifyV2DispatchFailure(
    { ok: false, why: 'empty output', meta: { exitCode: 1 } },
    { free: true },
  ), 'provider');
  assert.equal(classifyV2DispatchFailure(
    { ok: false, why: 'empty output', meta: { exitCode: 1 } },
    { free: false },
  ), 'process');
  assert.equal(classifyV2DispatchFailure(
    { ok: false, why: 'announcement without substance', meta: { exitCode: 0 } },
    { free: true },
  ), 'semantic');
});

test('dispatch passes durable same-pool attempts to watch without duplicating the current attempt', async () => {
  let observed = null;
  const h = harness([
    ({ opts }) => { observed = opts.attempts; return good; },
  ]);
  await dispatchV2Action({
    action, taskText: 'do it', targetDir: '/tmp', paths,
    pools: [connector('codex')], bullswarmDir: '/tmp/bullswarm-ledger-dispatch',
    ledgerAttempts: [
      { id: 'prior-1', pool: 'codex', usage: { api: { usd: 1 } } },
      { id: 'other-1', pool: 'grok', usage: { api: { usd: 2 } } },
      { id: 'do-work-1', pool: 'codex', usage: null },
    ],
    dependencies: h.dependencies,
  });
  assert.deepEqual(observed, [
    { id: 'prior-1', pool: 'codex', usage: { api: { usd: 1 } } },
  ]);
});

test('a free pool derives its silence clock from the trusted rung median', async () => {
  let observedSilence = null;
  const h = harness([
    ({ opts }) => { observedSilence = opts.silenceTimeoutSec; return good; },
  ], {
    decisionLog: [
      { picked: 'free-rung', lane: 'build', routing: { effort: 'low' }, ok: true, wallSec: 7 * 60, ts: '2026-08-31T00:10:00Z' },
      { picked: 'free-rung', lane: 'build', routing: { effort: 'low' }, ok: true, wallSec: 8 * 60, ts: '2026-08-31T00:20:00Z' },
      { picked: 'free-rung', lane: 'build', routing: { effort: 'low' }, ok: true, wallSec: 9 * 60, ts: '2026-08-31T00:30:00Z' },
    ],
  });
  const pool = connector('free-rung', {
    model: 'provider/union-free',
    modelProfiles: [{ match: 'union-free', tier: 'medium', free: true }],
    strategyAssignments: { low: { pool: 'free-rung', model: 'provider/union-free' } },
  });
  const result = await dispatchV2Action({
    action, taskText: 'do it', targetDir: '/tmp', paths,
    pools: [pool], bullswarmDir: '/tmp/bs', dependencies: h.dependencies,
  });
  assert.equal(result.ok, true);
  assert.equal(observedSilence, 8 * 60);
});

test('the worker silence environment override still controls a free-pool probe', async () => {
  let observedSilence = null;
  const h = harness([
    ({ opts }) => { observedSilence = opts.silenceTimeoutSec; return good; },
  ]);
  const pool = connector('free-env', {
    model: 'provider/union-free',
    modelProfiles: [{ match: 'union-free', tier: 'medium', free: true }],
    strategyAssignments: { low: { pool: 'free-env', model: 'provider/union-free' } },
  });
  const result = await dispatchV2Action({
    action, taskText: 'do it', targetDir: '/tmp', paths,
    pools: [pool], bullswarmDir: '/tmp/bs', parentEnv: { BULLSWARM_WORKER_SILENCE_SEC: '7' },
    dependencies: h.dependencies,
  });
  assert.equal(result.ok, true);
  assert.equal(observedSilence, 7);
});

test('a usage limit is classified quota, never process, semantic or auth', () => {
  // The real shape: a non-zero exit, which must not win over the usage limit.
  assert.equal(classifyV2DispatchFailure({
    ok: false, failureKind: 'quota', meta: { exitCode: 1 },
  }), 'quota');
  assert.equal(classifyV2DispatchFailure({ ok: false, failureKind: 'quota' }), 'quota');
  assert.equal(classifyV2DispatchFailure({ ok: false, failureKind: 'auth', meta: { exitCode: 1 } }), 'auth');
});

test('an auth failure immediately replaces the pool and stores nothing on it', async () => {
  const h = harness([{ ok: false, why: 'not logged in', failureKind: 'auth', meta: { exitCode: 1 } }, good]);
  const result = await dispatchV2Action({ action, taskText: 'do it', targetDir: '/tmp', paths, pools: [connector('luna-1'), connector('luna-2')], bullswarmDir: '/tmp/bs', dependencies: h.dependencies });
  assert.equal(result.ok, true);
  assert.deepEqual([result.attempts[0].status, result.attempts[0].willRetry], ['failed', true]);
  assert.deepEqual(result.attempts[1].retryOf, { attempt: 'do-work-1', how: 'other-pool' });
  assert.equal(result.attempts[1].wallSec, 1);
  assert.deepEqual(result.attempts.map((attempt) => attempt.pool), ['luna-1', 'luna-2']);
  assert.deepEqual(h.core.pools, {}, 'no pause, bench or strike is written');
  assert.equal(h.core.decisionLog.length, 2);
});

test('a semantic rejection is a gate failure: one retry on the same pool, then the caller', async () => {
  const rejected = { ok: false, why: 'content lacks evidence', meta: { exitCode: 0 } };
  const h = harness([rejected, rejected, good]);
  const result = await dispatchV2Action({ action, taskText: 'do it', targetDir: '/tmp', paths, pools: [connector('luna-1'), connector('luna-2')], bullswarmDir: '/tmp/bs', dependencies: h.dependencies });
  assert.equal(result.failureKind, 'semantic');
  assert.deepEqual(result.attempts.map((attempt) => [attempt.pool, attempt.status, attempt.willRetry]), [['luna-1', 'failed', true], ['luna-1', 'failed', false]]);
  assert.deepEqual(result.attempts[1].retryOf, { attempt: 'do-work-1', how: 'same-pool' });
});

test('a writing action with a successful empty diff snapshot fails as a no-op', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bs-no-op-'));
  const repo = gitWorkspace(root);
  const home = join(root, 'home');
  mkdirSync(home);
  const h = harness([good]);
  try {
    const result = await dispatchV2Action({
      action: { id: 'write-work', lane: 'build', effort: 'low', ownedFiles: ['owned.txt'] },
      taskText: 'make a bounded change', targetDir: repo,
      paths: { taskFile: join(home, 'task-write-work-attempt-1.md'), outFile: join(home, 'out-write-work-attempt-1.md') },
      pools: [connector('sample-pool')], bullswarmDir: home, maxMechanicalRetries: 0, dependencies: h.dependencies,
    });
    assert.equal(result.ok, false);
    assert.equal(result.failureKind, 'not-produced');
    assert.equal(result.attempts[0].failureKind, 'not-produced');
    assert.equal(result.attempts[0].status, 'failed');
    assert.equal(result.attempts[0].why, 'no file changed');
    assert.equal(result.attempts[0].changedFileCount, 0);
    assert.equal(Object.hasOwn(result.attempts[0], 'deliverable'), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('an analyze action with a successful empty diff snapshot still passes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bs-analyze-empty-'));
  const repo = gitWorkspace(root);
  const home = join(root, 'home');
  mkdirSync(home);
  const h = harness([good]);
  try {
    const result = await dispatchV2Action({
      action: { id: 'inspect-work', lane: 'analyze', effort: 'low', ownedFiles: [] },
      taskText: 'inspect without changes', targetDir: repo,
      paths: { taskFile: join(home, 'task-inspect-work-attempt-1.md'), outFile: join(home, 'out-inspect-work-attempt-1.md') },
      pools: [connector('sample-pool')], bullswarmDir: home, dependencies: h.dependencies,
    });
    assert.equal(result.ok, true);
    assert.equal(result.attempts[0].failureKind, null);
    assert.equal(result.attempts[0].changedFileCount, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a build commit step that moves HEAD but changes no file bytes is not a no-op', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bs-commit-step-'));
  const repo = gitWorkspace(root);
  const home = join(root, 'home');
  mkdirSync(home);
  // The integrator left the edit uncommitted; the commit step only records it.
  writeFileSync(join(repo, 'owned.txt'), 'integrated\n');
  const h = harness([() => {
    execFileSync('git', ['-C', repo, 'commit', '-qam', 'integrate']);
    return good;
  }]);
  try {
    const result = await dispatchV2Action({
      action: { id: 'commit', lane: 'build', effort: 'low', ownedFiles: [] },
      taskText: 'commit the integrated change', targetDir: repo,
      paths: { taskFile: join(home, 'task-commit-attempt-1.md'), outFile: join(home, 'out-commit-attempt-1.md') },
      pools: [connector('sample-pool')], bullswarmDir: home, dependencies: h.dependencies,
    });
    const commits = execFileSync('git', ['-C', repo, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).trim();
    assert.equal(commits, '2');
    assert.equal(result.ok, true);
    assert.equal(result.attempts[0].status, 'succeeded');
    assert.equal(result.attempts[0].failureKind, null);
    assert.equal(result.attempts[0].changedFileCount, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a chore step that changes neither files nor HEAD, such as opening a PR, still passes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bs-chore-empty-'));
  const repo = gitWorkspace(root);
  const home = join(root, 'home');
  mkdirSync(home);
  const h = harness([good]);
  try {
    const result = await dispatchV2Action({
      action: { id: 'open-pr', lane: 'chore', effort: 'low', ownedFiles: [] },
      taskText: 'open the pull request', targetDir: repo,
      paths: { taskFile: join(home, 'task-open-pr-attempt-1.md'), outFile: join(home, 'out-open-pr-attempt-1.md') },
      pools: [connector('sample-pool')], bullswarmDir: home, dependencies: h.dependencies,
    });
    assert.equal(result.ok, true);
    assert.equal(result.attempts[0].failureKind, null);
    assert.equal(result.attempts[0].changedFileCount, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// No kind is exempt any more (0.38.0): a stored integration step that
// changes nothing is judged like any other writer.
test('an implement- or integration-kind writer that changes nothing fails as a no-op', async () => {
  for (const kind of ['implement', 'integration']) {
    await withGate('bs-kind-no-op-', {
      action: { id: 'write-work', kind, lane: 'build', effort: 'medium', ownedFiles: [] },
    }, ({ result }) => {
      assert.equal(result.ok, false, kind);
      assert.equal(result.failureKind, 'not-produced');
      assert.equal(result.attempts[0].why, 'no file changed');
    });
  }
});

test('files with no paths fails when nothing changed, and a commit that moves HEAD passes', async () => {
  await withGate('bs-files-none-', { action: produceFiles() }, ({ result }) => {
    assert.equal(result.ok, false);
    assert.equal(result.failureKind, 'not-produced');
    assert.equal(result.attempts[0].why, 'no file changed');
    assert.deepEqual(result.attempts[0].deliverable, { type: 'files', gated: true, produced: false });
  });
  await withGate('bs-files-head-', {
    action: produceFiles({ ownedFiles: [] }),
    prepare: (repo) => writeFileSync(join(repo, 'owned.txt'), 'integrated\n'),
    watches: (repo) => [() => {
      execFileSync('git', ['-C', repo, 'commit', '-qam', 'integrate']);
      return good;
    }],
  }, ({ result, repo }) => {
    const commits = execFileSync('git', ['-C', repo, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).trim();
    assert.equal(commits, '2');
    assert.equal(result.ok, true);
    assert.equal(result.attempts[0].failureKind, null);
    assert.equal(result.attempts[0].changedFileCount, 0);
    assert.deepEqual(result.attempts[0].deliverable, { type: 'files', gated: true, produced: true });
  });
});

test('files with paths: missing fails, a write passes, and an identical rewrite passes on mtime', async () => {
  const action = produceFiles({ deliverable: { type: 'files', paths: ['owned.txt'] } });
  await withGate('bs-files-missing-', {
    action,
    watches: (repo) => [() => {
      rmSync(join(repo, 'owned.txt'));
      return good;
    }],
  }, ({ result }) => {
    assert.equal(result.failureKind, 'not-produced');
    assert.equal(result.attempts[0].why, 'declared files missing: owned.txt');
    assert.deepEqual(result.attempts[0].deliverable, {
      type: 'files', gated: true, produced: false, written: [], missing: ['owned.txt'],
    });
  });
  await withGate('bs-files-written-', {
    action,
    watches: (repo) => [() => {
      writeFileSync(join(repo, 'owned.txt'), 'changed\n');
      return good;
    }],
  }, ({ result }) => {
    assert.equal(result.ok, true);
    assert.deepEqual(result.attempts[0].deliverable, {
      type: 'files', gated: true, produced: true, written: ['owned.txt'], missing: [],
    });
  });
  await withGate('bs-files-mtime-', {
    action,
    prepare: (repo) => utimesSync(join(repo, 'owned.txt'), new Date('2020-01-01T00:00:00Z'), new Date('2020-01-01T00:00:00Z')),
    watches: (repo) => [() => {
      const file = join(repo, 'owned.txt');
      writeFileSync(file, readFileSync(file));
      return good;
    }],
  }, ({ result }) => {
    assert.equal(result.ok, true);
    assert.equal(result.attempts[0].changedFileCount, 0);
    assert.deepEqual(result.attempts[0].deliverable, {
      type: 'files', gated: true, produced: true, written: ['owned.txt'], missing: [],
    });
  });
});

test('a data path under a git-ignored out/ passes and is attributed', async () => {
  await withGate('bs-data-ignored-', {
    action: {
      id: 'summary', role: 'produce', lane: 'build', effort: 'medium', ownedFiles: [],
      deliverable: { type: 'data', paths: ['out/summary.json'] },
    },
    prepare: (repo) => {
      writeFileSync(join(repo, '.gitignore'), 'out/\n');
      execFileSync('git', ['-C', repo, 'add', '.gitignore']);
      execFileSync('git', ['-C', repo, 'commit', '-qm', 'ignore out']);
    },
    watches: (repo) => [() => {
      mkdirSync(join(repo, 'out'));
      writeFileSync(join(repo, 'out', 'summary.json'), '{"jsFiles":2}\n');
      return good;
    }],
  }, ({ result }) => {
    assert.equal(result.ok, true);
    assert.deepEqual(result.attempts[0].deliverable, {
      type: 'data', gated: true, produced: true, written: ['out/summary.json'], missing: [],
    });
    assert.deepEqual(result.attempts[0].changedFiles, ['out/summary.json']);
  });
});

test('a media path that was not created fails as not produced', async () => {
  await withGate('bs-media-missing-', {
    action: {
      id: 'shot', role: 'produce', lane: 'build', effort: 'medium', ownedFiles: ['shot.png'],
      deliverable: { type: 'media', paths: ['shot.png'] },
    },
  }, ({ result }) => {
    assert.equal(result.failureKind, 'not-produced');
    assert.equal(result.attempts[0].why, 'declared media missing: shot.png');
  });
});

test('a non-empty report is produced, and an empty report fails in the verdict helper', async () => {
  await withGate('bs-report-', {
    action: {
      id: 'survey', role: 'investigate', lane: 'analyze', effort: 'medium', ownedFiles: [],
      deliverable: { type: 'report' },
    },
    watches: [({ paths }) => {
      writeFileSync(paths.outFile, 'Two files under src.\n');
      return good;
    }],
  }, ({ result }) => {
    assert.equal(result.ok, true);
    assert.deepEqual(result.attempts[0].deliverable, { type: 'report', gated: true, produced: true });
  });
  const empty = deliverableVerdict({
    action: { role: 'investigate', lane: 'analyze', deliverable: { type: 'report' } },
    verdict: { ok: true },
    outputBytes: 0,
  });
  assert.equal(empty.failWhy, 'report is empty');
  assert.deepEqual(empty.fact, { type: 'report', gated: true, produced: false });
  // A check step with evidenceFor is never judged, even with the report its
  // role writes back (spec section 2).
  const evidence = deliverableVerdict({
    action: { role: 'check', lane: 'analyze', evidenceFor: ['requirement-1'], deliverable: { type: 'report' } },
    verdict: { ok: true },
    outputBytes: 0,
  });
  assert.equal(evidence.failWhy, null);
  assert.deepEqual(evidence.fact, { type: 'report', gated: false, produced: null });
  const many = deliverableVerdict({
    action: { role: 'produce', lane: 'build', deliverable: { type: 'data', paths: ['a', 'b', 'c', 'd'] } },
    verdict: { ok: true },
    snapshotOk: true,
    pathsBefore: new Map(['a', 'b', 'c', 'd'].map((path) => [path, { exists: false, sha1: null, mtimeMs: null }])),
    pathsAfter: new Map(['a', 'b', 'c', 'd'].map((path) => [path, { exists: false, sha1: null, mtimeMs: null }])),
  });
  assert.equal(many.failWhy, 'declared data missing: a, b, c and 1 more');
  const same = { exists: true, sha1: 'abc', mtimeMs: 1 };
  const untouched = deliverableVerdict({
    action: { role: 'produce', lane: 'build', deliverable: { type: 'data', paths: ['out/summary.json'] } },
    verdict: { ok: true },
    snapshotOk: true,
    pathsBefore: new Map([['out/summary.json', same]]),
    pathsAfter: new Map([['out/summary.json', same]]),
  });
  assert.equal(untouched.failWhy, 'declared data not written: out/summary.json');
  assert.equal(untouched.fact.produced, false);
  assert.deepEqual(untouched.fact.written, []);
});

test('an outward act step is not judged, and combine files may change nothing', async () => {
  await withGate('bs-outward-', {
    action: {
      id: 'notify', role: 'act', lane: 'analyze', effort: 'medium', ownedFiles: [],
      deliverable: { type: 'outward' },
    },
  }, ({ result }) => {
    assert.equal(result.ok, true);
    assert.equal(result.attempts[0].changedFileCount, 0);
    assert.deepEqual(result.attempts[0].deliverable, { type: 'outward', gated: false, produced: null });
  });
  await withGate('bs-combine-', {
    action: {
      id: 'merge', role: 'combine', lane: 'build', effort: 'high', ownedFiles: [],
      deliverable: { type: 'files' },
    },
  }, ({ result }) => {
    assert.equal(result.ok, true);
    assert.deepEqual(result.attempts[0].deliverable, { type: 'files', gated: false, produced: null });
  });
  await withGate('bs-integration-files-', {
    action: {
      id: 'integrate', kind: 'integration', lane: 'build', effort: 'high', ownedFiles: [],
      deliverable: { type: 'files' },
    },
  }, ({ result }) => {
    assert.equal(result.ok, true);
    assert.equal(result.attempts[0].failureKind, null);
    assert.deepEqual(result.attempts[0].deliverable, { type: 'files', gated: false, produced: null });
  });
});

test('legacyGate false lets an unchanged build step pass, and a lane-only attempt stores no deliverable', async () => {
  await withGate('bs-legacy-off-', {
    action: { id: 'write-work', lane: 'build', effort: 'low', ownedFiles: ['owned.txt'] },
    legacyGate: false,
  }, ({ result }) => {
    assert.equal(result.ok, true);
    assert.equal(result.attempts[0].failureKind, null);
    assert.equal(Object.hasOwn(result.attempts[0], 'deliverable'), false);
  });
});

test('the step baseline keeps a file written before a stall retry (D19)', async () => {
  const stalled = { ok: false, failureKind: 'stalled', why: 'stalled: no output', meta: { exitCode: null, wallSec: 2 } };
  await withGate('bs-d19-stall-', {
    action: produceFiles(),
    maxMechanicalRetries: 1,
    watches: (repo) => [
      () => {
        writeFileSync(join(repo, 'owned.txt'), 'attempt one\n');
        return stalled;
      },
      () => good,
    ],
  }, ({ result }) => {
    assert.equal(result.ok, true);
    assert.equal(result.attempts.length, 2);
    assert.equal(result.attempts[0].failureKind, 'stalled');
    assert.equal(result.attempts[0].changedFileCount, 1);
    assert.equal(result.attempts[1].changedFileCount, 0);
    assert.equal(result.attempts[1].status, 'succeeded');
    assert.deepEqual(result.attempts[1].deliverable, { type: 'files', gated: true, produced: true });
  });
});

test('earlier work carries a clean dispatch, and a refusal rerun is judged again', async () => {
  await withGate('bs-earlier-files-', {
    action: produceFiles(),
    earlierWork: { produced: true },
  }, ({ result }) => {
    assert.equal(result.ok, true);
    assert.deepEqual(result.attempts[0].deliverable, { type: 'files', gated: false, produced: null, carried: true });
  });
  await withGate('bs-earlier-legacy-', {
    action: { id: 'write-work', lane: 'build', effort: 'low', ownedFiles: ['owned.txt'] },
    earlierWork: { produced: true },
  }, ({ result }) => {
    assert.equal(result.ok, true);
    assert.equal(Object.hasOwn(result.attempts[0], 'deliverable'), false);
  });
  await withGate('bs-earlier-paths-', {
    action: produceFiles({ deliverable: { type: 'data', paths: ['owned.txt'] } }),
    earlierWork: { produced: true },
  }, ({ result }) => {
    assert.equal(result.ok, true);
    assert.deepEqual(result.attempts[0].deliverable, {
      type: 'data', gated: true, produced: true, written: [], missing: [], carried: true,
    });
  });
  await withGate('bs-earlier-gone-', {
    action: {
      id: 'summary', role: 'produce', lane: 'build', effort: 'medium', ownedFiles: [],
      deliverable: { type: 'data', paths: ['out/summary.json'] },
    },
    earlierWork: { produced: true },
  }, ({ result }) => {
    assert.equal(result.ok, false);
    assert.equal(result.failureKind, 'not-produced');
    assert.equal(result.attempts[0].why, 'declared data missing: out/summary.json');
  });
  await withGate('bs-earlier-unknown-', {
    action: produceFiles(),
    earlierWork: { unknown: true },
  }, ({ result }) => {
    assert.equal(result.ok, true);
    assert.equal(result.attempts[0].deliverable.carried, true);
    assert.equal(result.attempts[0].deliverable.produced, null);
  });
  await withGate('bs-earlier-refused-', {
    action: produceFiles(),
    earlierWork: { produced: false },
  }, ({ result }) => {
    assert.equal(result.ok, false);
    assert.equal(result.failureKind, 'not-produced');
    assert.equal(result.attempts[0].why, 'no file changed');
    assert.equal(result.attempts[0].deliverable.carried, undefined);
  });
});

test('a resumed path deliverable carries when only other files changed, and is judged when it was rewritten', async () => {
  const summary = {
    id: 'summary', role: 'produce', lane: 'build', effort: 'medium', ownedFiles: [],
    deliverable: { type: 'data', paths: ['out/summary.json'] },
  };
  // The earlier dispatch wrote out/ (ignored); this one only reruns the checks.
  const prepare = (repo) => {
    writeFileSync(join(repo, '.gitignore'), 'out/\n');
    execFileSync('git', ['-C', repo, 'add', '.gitignore']);
    execFileSync('git', ['-C', repo, 'commit', '-qm', 'ignore out']);
    mkdirSync(join(repo, 'out'));
    writeFileSync(join(repo, 'out', 'summary.json'), '{"jsFiles":2}\n');
  };
  const checksOnly = (repo) => [() => {
    writeFileSync(join(repo, 'check.log'), 'summary.json valid\n');
    return good;
  }];
  for (const earlierWork of [{ produced: true }, { unknown: true }]) {
    await withGate('bs-carry-log-', { action: summary, earlierWork, prepare, watches: checksOnly }, ({ result }) => {
      assert.equal(result.ok, true);
      assert.deepEqual(result.attempts[0].changedFiles, ['check.log']);
      assert.deepEqual(result.attempts[0].deliverable, {
        type: 'data', gated: true, produced: true, written: [], missing: [], carried: true,
      });
    });
  }
  // Without earlier work the same dispatch is judged and fails.
  await withGate('bs-carry-log-none-', { action: summary, prepare, watches: checksOnly }, ({ result }) => {
    assert.equal(result.ok, false);
    assert.equal(result.attempts[0].why, 'declared data not written: out/summary.json');
  });
  // A dispatch that rewrites the path is judged on its own write, not carried.
  await withGate('bs-carry-rewrite-', {
    action: summary, earlierWork: { produced: true }, prepare,
    watches: (repo) => [() => {
      writeFileSync(join(repo, 'out', 'summary.json'), '{"jsFiles":3}\n');
      return good;
    }],
  }, ({ result }) => {
    assert.equal(result.ok, true);
    assert.deepEqual(result.attempts[0].deliverable, {
      type: 'data', gated: true, produced: true, written: ['out/summary.json'], missing: [],
    });
  });
});

test('a workspace in a repository subfolder sees edits to untracked files under workspace paths', async () => {
  const prepare = (repo) => {
    mkdirSync(join(repo, 'packages', 'web'), { recursive: true });
    writeFileSync(join(repo, 'packages', 'web', 'index.ts'), 'export {}\n');
    execFileSync('git', ['-C', repo, 'add', '.']);
    execFileSync('git', ['-C', repo, 'commit', '-qm', 'package']);
    // An earlier step of the same run created this file; it is not committed.
    writeFileSync(join(repo, 'packages', 'web', 'feature.ts'), 'export const v = 1;\n');
  };
  const edits = (repo) => [() => {
    writeFileSync(join(repo, 'packages', 'web', 'feature.ts'), 'export const v = 2;\n');
    writeFileSync(join(repo, 'packages', 'web', 'new.ts'), 'export const w = 1;\n');
    return good;
  }];
  for (const step of [
    { id: 'polish', role: 'produce', lane: 'build', effort: 'medium', ownedFiles: [], deliverable: { type: 'files' } },
    { id: 'polish', kind: 'implement', lane: 'build', effort: 'medium', ownedFiles: [] },
  ]) {
    const root = mkdtempSync(join(tmpdir(), 'bs-subfolder-'));
    const repo = gitWorkspace(root);
    const home = join(root, 'home');
    mkdirSync(home);
    try {
      prepare(repo);
      const pkg = join(repo, 'packages', 'web');
      const result = await dispatchV2Action({
        action: step, taskText: 'polish feature.ts', targetDir: pkg, legacyGate: true,
        paths: { taskFile: join(home, 'task-polish-attempt-1.md'), outFile: join(home, 'out-polish-attempt-1.md') },
        pools: [connector('sample-pool')], bullswarmDir: home,
        dependencies: harness(edits(repo)).dependencies,
      });
      assert.equal(result.ok, true);
      assert.equal(result.attempts[0].failureKind, null);
      assert.deepEqual(result.attempts[0].changedFiles, ['feature.ts', 'new.ts']);
      const diff = readFileSync(result.attempts[0].diffFile, 'utf8');
      assert.match(diff, /^feature\.ts \| \+1 lines \(new\)$/m);
      assert.match(diff, /^new\.ts \| \+1 lines \(new\)$/m);
      assert.doesNotMatch(diff, /packages\/web/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('a workspace its repository ignores is outside git (D21)', async () => {
  const site = (repo) => join(repo, 'scratch', 'site');
  const prepare = (repo) => {
    writeFileSync(join(repo, '.gitignore'), 'scratch/\n');
    execFileSync('git', ['-C', repo, 'add', '.gitignore']);
    execFileSync('git', ['-C', repo, 'commit', '-qm', 'ignore scratch']);
    mkdirSync(site(repo), { recursive: true });
    writeFileSync(join(site(repo), 'index.html'), '<h1>acme</h1>\n');
  };
  const rewrite = (repo) => [() => {
    writeFileSync(join(site(repo), 'index.html'), '<h1>initech</h1>\n');
    writeFileSync(join(site(repo), 'about.html'), '<p>about</p>\n');
    return good;
  }];
  const run = async (step, watches, check) => {
    const root = mkdtempSync(join(tmpdir(), 'bs-ignored-'));
    const repo = gitWorkspace(root);
    const home = join(root, 'home');
    mkdirSync(home);
    try {
      prepare(repo);
      const result = await dispatchV2Action({
        action: step, taskText: 'rewrite the site', targetDir: site(repo), legacyGate: true,
        paths: { taskFile: join(home, `task-${step.id}-attempt-1.md`), outFile: join(home, `out-${step.id}-attempt-1.md`) },
        pools: [connector('sample-pool')], bullswarmDir: home, maxMechanicalRetries: 0,
        dependencies: harness(watches(repo)).dependencies,
      });
      await check({ result, repo });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  const open = { id: 'site', role: 'produce', lane: 'build', effort: 'medium', ownedFiles: [], deliverable: { type: 'files' } };
  await run(open, rewrite, ({ result, repo }) => {
    assert.equal(snapshotPossible(site(repo), open), false);
    assert.equal(result.ok, true);
    assert.deepEqual(result.attempts[0].deliverable, { type: 'files', gated: false, produced: null });
  });
  // The legacy lane rule does not judge a step it cannot see.
  await run({ id: 'site', kind: 'implement', lane: 'build', effort: 'medium', ownedFiles: [] }, () => [good], ({ result }) => {
    assert.equal(result.ok, true);
    assert.equal(result.attempts[0].failureKind, null);
  });
  // Exact owned files are hashed directly, so a refusal still fails.
  const owned = { ...open, ownedFiles: ['index.html'] };
  await run(owned, () => [good], ({ result, repo }) => {
    assert.equal(snapshotPossible(site(repo), owned), true);
    assert.equal(result.ok, false);
    assert.equal(result.attempts[0].why, 'no file changed');
  });
  await run(owned, rewrite, ({ result }) => {
    assert.equal(result.ok, true);
    assert.deepEqual(result.attempts[0].changedFiles, ['index.html']);
    assert.deepEqual(result.attempts[0].deliverable, { type: 'files', gated: true, produced: true });
  });
  // A commit in the repository that ignores the workspace is not the step's work.
  await run(owned, (repo) => [() => {
    writeFileSync(join(repo, 'owned.txt'), 'other\n');
    execFileSync('git', ['-C', repo, 'commit', '-qam', 'unrelated']);
    return good;
  }], ({ result }) => {
    assert.equal(result.ok, false);
    assert.equal(result.attempts[0].why, 'no file changed');
  });
});

test('outside git, exact owned files and data paths are judged and a pathless step with no territory is not (D21)', async () => {
  const owned = {
    id: 'write-work', role: 'produce', lane: 'build', effort: 'medium',
    deliverable: { type: 'files' }, ownedFiles: ['src/a.js'],
  };
  await withGate('bs-d21-refuse-', {
    plain: true,
    action: owned,
    prepare: (repo) => {
      mkdirSync(join(repo, 'src'));
      writeFileSync(join(repo, 'src', 'a.js'), 'export {}\n');
    },
  }, ({ result, repo }) => {
    assert.equal(snapshotPossible(repo, owned), true);
    assert.equal(result.ok, false);
    assert.equal(result.failureKind, 'not-produced');
    assert.equal(result.attempts[0].why, 'no file changed');
  });
  await withGate('bs-d21-write-', {
    plain: true,
    action: owned,
    prepare: (repo) => {
      mkdirSync(join(repo, 'src'));
      writeFileSync(join(repo, 'src', 'a.js'), 'export {}\n');
    },
    watches: (repo) => [() => {
      writeFileSync(join(repo, 'src', 'a.js'), 'export const n = 1;\n');
      return good;
    }],
  }, ({ result }) => {
    assert.equal(result.ok, true);
    assert.deepEqual(result.attempts[0].deliverable, { type: 'files', gated: true, produced: true });
    assert.deepEqual(result.attempts[0].changedFiles, ['src/a.js']);
  });
  await withGate('bs-d21-mtime-', {
    plain: true,
    action: owned,
    prepare: (repo) => {
      mkdirSync(join(repo, 'src'));
      const file = join(repo, 'src', 'a.js');
      writeFileSync(file, 'export {}\n');
      utimesSync(file, new Date('2020-01-01T00:00:00Z'), new Date('2020-01-01T00:00:00Z'));
    },
    watches: (repo) => [() => {
      const file = join(repo, 'src', 'a.js');
      utimesSync(file, new Date('2026-09-24T12:00:00Z'), new Date('2026-09-24T12:00:00Z'));
      return good;
    }],
  }, ({ result }) => {
    assert.equal(result.ok, true);
    assert.equal(result.attempts[0].changedFileCount, 0);
    assert.equal(result.attempts[0].deliverable.produced, true);
  });
  const open = {
    id: 'write-work', role: 'produce', lane: 'build', effort: 'medium',
    deliverable: { type: 'files' }, ownedFiles: [],
  };
  await withGate('bs-d21-open-', {
    plain: true,
    action: open,
  }, ({ result, repo }) => {
    assert.equal(snapshotPossible(repo, open), false);
    assert.equal(result.ok, true);
    assert.deepEqual(result.attempts[0].deliverable, { type: 'files', gated: false, produced: null });
    const stats = statDeliverablePaths(repo, ['missing.txt']);
    assert.deepEqual(stats.get('missing.txt'), { exists: false, sha1: null, mtimeMs: null });
  });
  const data = {
    id: 'summary', role: 'produce', lane: 'build', effort: 'medium', ownedFiles: [],
    deliverable: { type: 'data', paths: ['out/summary.json'] },
  };
  await withGate('bs-d21-data-pass-', {
    plain: true,
    action: data,
    watches: (repo) => [() => {
      mkdirSync(join(repo, 'out'));
      writeFileSync(join(repo, 'out', 'summary.json'), '{"jsFiles":1}\n');
      return good;
    }],
  }, ({ result }) => {
    assert.equal(result.ok, true);
    assert.deepEqual(result.attempts[0].deliverable.written, ['out/summary.json']);
    assert.equal(result.attempts[0].deliverable.produced, true);
  });
  await withGate('bs-d21-data-fail-', { plain: true, action: data }, ({ result }) => {
    assert.equal(result.failureKind, 'not-produced');
    assert.equal(result.attempts[0].why, 'declared data missing: out/summary.json');
  });
});

test('an ignored extraSnapshotPaths file counts as a change for a legacy build step', async () => {
  await withGate('bs-extra-path-', {
    action: { id: 'write-work', lane: 'build', effort: 'low', ownedFiles: [] },
    extraSnapshotPaths: ['out/summary.json'],
    prepare: (repo) => {
      writeFileSync(join(repo, '.gitignore'), 'out/\n');
      execFileSync('git', ['-C', repo, 'add', '.gitignore']);
      execFileSync('git', ['-C', repo, 'commit', '-qm', 'ignore out']);
    },
    watches: (repo) => [() => {
      mkdirSync(join(repo, 'out'));
      writeFileSync(join(repo, 'out', 'summary.json'), '{"ok":true}\n');
      return good;
    }],
  }, ({ result }) => {
    assert.equal(result.ok, true);
    assert.equal(Object.hasOwn(result.attempts[0], 'deliverable'), false);
    assert.ok(result.attempts[0].changedFiles.includes('out/summary.json'));
  });
});

test('diff files remain distinct across dispatch reruns of the same action', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bs-rerun-diff-'));
  const repo = gitWorkspace(root);
  const home = join(root, 'home');
  mkdirSync(home);
  try {
    const first = await dispatchV2Action({
      action: { id: 'write-work', lane: 'build', effort: 'low', ownedFiles: ['owned.txt'] },
      taskText: 'first bounded change', targetDir: repo,
      paths: { taskFile: join(home, 'task-write-work-attempt-4.md'), outFile: join(home, 'out-write-work-attempt-4.md') },
      pools: [connector('sample-pool')], bullswarmDir: home, dependencies: harness([() => {
        writeFileSync(join(repo, 'owned.txt'), 'first change\n');
        return good;
      }]).dependencies,
    });
    const firstDiff = readFileSync(first.attempts[0].diffFile, 'utf8');
    const second = await dispatchV2Action({
      action: { id: 'write-work', lane: 'build', effort: 'low', ownedFiles: ['owned.txt'] },
      taskText: 'second bounded change', targetDir: repo,
      paths: { taskFile: join(home, 'task-write-work-attempt-5.md'), outFile: join(home, 'out-write-work-attempt-5.md') },
      pools: [connector('sample-pool')], bullswarmDir: home, dependencies: harness([() => {
        writeFileSync(join(repo, 'owned.txt'), 'second change\nsecond line\n');
        return good;
      }]).dependencies,
    });
    assert.equal(first.attempts[0].diffFile, join(home, 'diff-write-work-attempt-4.txt'));
    assert.equal(second.attempts[0].diffFile, join(home, 'diff-write-work-attempt-5.txt'));
    assert.notEqual(first.attempts[0].diffFile, second.attempts[0].diffFile);
    assert.match(firstDiff, /1 file changed, 1 insertion\(\+\), 1 deletion\(-\)/);
    assert.equal(readFileSync(first.attempts[0].diffFile, 'utf8'), firstDiff);
    assert.match(readFileSync(second.attempts[0].diffFile, 'utf8'), /1 file changed, 2 insertions\(\+\), 1 deletion\(-\)/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a metered stall still spends the mechanical retry allowance', async () => {
  const stalled = { ok: false, failureKind: 'stalled', why: 'stalled: no output', meta: { exitCode: null, wallSec: 2 } };
  const h = harness([stalled, good]);
  const result = await dispatchV2Action({
    action, taskText: 'do it', targetDir: '/tmp', paths,
    pools: [connector('metered')],
    bullswarmDir: '/tmp/bs', maxMechanicalRetries: 1, dependencies: h.dependencies,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.attempts.map((attempt) => attempt.pool), ['metered', 'metered']);
  assert.equal(result.attempts[0].willRetry, true);
});

test('schema correction is bounded and resumes one physical planner session', async () => {
  const seen = [];
  const pool = connector('luna-1', { conversation: { newArgs: ['--session', '{sessionId}'], resumeArgs: ['--resume', '{sessionId}'] } });
  const h = harness([
    ({ opts }) => { seen.push(opts.conversation); return { ok: false, why: 'invalid', failureKind: 'schema', structured: { errors: ['bad'] }, meta: { exitCode: 0 } }; },
    ({ opts }) => { seen.push(opts.conversation); return good; },
  ]);
  const result = await dispatchV2Action({ action, taskText: 'plan', targetDir: '/tmp', paths, pools: [pool], bullswarmDir: '/tmp/bs', outputValidator: () => ({ ok: true }), correctionTask: () => 'correct it', currentSession: null, dependencies: h.dependencies });
  assert.equal(result.ok, true);
  assert.deepEqual([result.attempts[0].status, result.attempts[0].willRetry], ['failed', true]);
  assert.deepEqual(result.attempts[1].retryOf, { attempt: 'do-work-1', how: 'same-pool' });
  assert.deepEqual(seen, [{ sessionId: 'session-fixed', resume: false }, { sessionId: 'session-fixed', resume: true }]);
  assert.equal(result.attempts.length, 2);
  assert.equal(result.session.sessionId, 'session-fixed');
});

test('a strict pool pin dispatches only to that pool while other pools are eligible', async () => {
  const h = harness([good]);
  const result = await dispatchV2Action({
    action: { ...action, lane: 'analyze' },
    taskText: 'inspect',
    targetDir: '/tmp',
    paths,
    // unrelated-luna first and no preferredPool: only the strict pin can keep dispatch off it.
    pools: [connector('unrelated-luna'), connector('pinned-luna')],
    strictPool: 'pinned-luna',
    bullswarmDir: '/tmp/bs',
    dependencies: h.dependencies,
  });
  assert.equal(result.ok, true);
  assert.equal(result.attempts[0].pool, 'pinned-luna');
});

test('provider-qualified model pins cannot run under another credential pool label', async () => {
  const h = harness([good]);
  const primary = connector('relay', {
    profile: { providerId: 'a' },
    spawn: { cmd: ['fake', '--model', 'a/gpt-5.6-luna'] },
  });
  const second = connector('relay:b', {
    profile: { providerId: 'b' },
    spawn: { cmd: ['fake', '--model', 'b/gpt-5.6-luna'] },
  });
  const result = await dispatchV2Action({
    action: { ...action, lane: 'analyze' }, taskText: 'inspect', targetDir: '/tmp', paths,
    // relay:b first: with nothing pinning the model, dispatch would pick it.
    pools: [second, primary],
    preferredModel: 'a/gpt-5.6-luna', bullswarmDir: '/tmp/bs', dependencies: h.dependencies,
  });
  assert.equal(result.ok, true);
  assert.equal(result.attempts[0].pool, 'relay');
  assert.equal(result.attempts[0].model, 'a/gpt-5.6-luna');
});

test('persisted effort assignment wins while its pool remains eligible', async () => {
  const h = harness([good]);
  const first = connector('luna-1');
  const assigned = connector('luna-2');
  first.strategyAssignments.low = { pool: 'luna-2', model: 'gpt-5.6-luna' };
  assigned.strategyAssignments.low = { pool: 'luna-2', model: 'gpt-5.6-luna' };
  const result = await dispatchV2Action({ action, taskText: 'do it', targetDir: '/tmp', paths, pools: [first, assigned], bullswarmDir: '/tmp/bs', dependencies: h.dependencies });
  assert.equal(result.attempts[0].pool, 'luna-2');
});

test('defensive analyze fallback is medium rather than silently escalating to high', async () => {
  const h = harness([good]);
  const result = await dispatchV2Action({
    action: { id: 'inspect-work', lane: 'analyze' },
    taskText: 'inspect it', targetDir: '/tmp', paths,
    pools: [connector('luna-1')], bullswarmDir: '/tmp/bs', dependencies: h.dependencies,
  });
  assert.equal(result.ok, true);
  assert.equal(result.attempts[0].routing.effort, 'medium');
});

test('workflow dispatch honors the interactive strategy model allow-list', async () => {
  const h = harness([good]);
  const blocked = connector('luna-1', {
    strategyAssignments: {}, strategyConfiguredTiers: ['low'], strategyModelTiers: {},
  });
  const selected = connector('luna-2', {
    strategyAssignments: {}, strategyConfiguredTiers: ['low'],
    strategyModelTiers: { 'luna-2': { 'gpt-5.6-luna': ['low'] } },
  });
  const result = await dispatchV2Action({
    action, taskText: 'do it', targetDir: '/tmp', paths,
    pools: [blocked, selected], bullswarmDir: '/tmp/bs', dependencies: h.dependencies,
  });
  assert.equal(result.ok, true);
  assert.equal(result.attempts[0].pool, 'luna-2');
  assert.equal(result.attempts[0].model, 'gpt-5.6-luna');
});

test('burst-gated pools are not waited on or dispatched', async () => {
  const h = harness([]);
  const result = await dispatchV2Action({ action, taskText: 'do it', targetDir: '/tmp', paths, pools: [connector('luna-1', { burstGate: true })], bullswarmDir: '/tmp/bs', dependencies: h.dependencies });
  // A capable pool at its limit: the step goes to the caller as quota.
  assert.equal(result.failureKind, 'quota');
  assert.equal(result.verdict.why, 'no pool with quota to spare: luna-1 at its 5-hour limit');
  assert.equal(result.attempts.length, 0);
});

// --- usage-limit recovery (requirement 1) --------------------------------

const QUOTA_RESET = Date.parse('2026-08-31T02:20:00Z');
// The verdict watch.js returns for a spent window with its reset named
// (quota.js decideUsageLimit, rule 'message').
const QUOTA_WHY = `usage window spent: provider said "You've hit your session limit · resets 10:20am (Asia/Hong_Kong)" `
  + '· back at 10:20 (the reset it named) · meter not read';
const quotaVerdict = () => ({
  ok: false,
  failureKind: 'quota',
  retryAfter: new Date(QUOTA_RESET).toISOString(),
  why: QUOTA_WHY,
  usageLimit: {
    rule: 'message',
    limit: 'window',
    until: QUOTA_RESET,
    resetsAt: new Date(QUOTA_RESET).toISOString(),
    line: "You've hit your session limit · resets 10:20am (Asia/Hong_Kong)",
    meter: null,
    meterWindow: null,
    why: QUOTA_WHY,
  },
  meta: { exitCode: 1, wallSec: 0.2 },
});

test('a quota failure goes to the caller, never to another pool, and stores no pause on it', async () => {
  const h = harness([quotaVerdict(), good]);
  const result = await dispatchV2Action({
    action, taskText: 'do it', targetDir: '/tmp', paths,
    pools: [connector('luna-1', { fiveHourUsedPct: 12 }), connector('luna-2')],
    bullswarmDir: '/tmp/bs', dependencies: h.dependencies,
  });
  assert.equal(result.ok, false);
  assert.equal(result.failureKind, 'quota');
  assert.deepEqual(result.attempts.map((attempt) => attempt.pool), ['luna-1']);
  assert.deepEqual([result.attempts[0].status, result.attempts[0].willRetry], ['failed', false]);
  assert.equal(result.attempts[0].why, quotaVerdict().why);
  assert.equal(result.attempts[0].routing.fiveHourUsedPct, 12);
  assert.equal(result.retryAfter, new Date(QUOTA_RESET).toISOString());

  assert.deepEqual(h.core.pools, {}, 'nothing about the limit is remembered on either pool');
});

test('a quota failure on the only pool is never retried on that same pool', async () => {
  const h = harness([quotaVerdict(), good]);
  const result = await dispatchV2Action({
    action, taskText: 'do it', targetDir: '/tmp', paths,
    pools: [connector('luna-1')], bullswarmDir: '/tmp/bs', dependencies: h.dependencies,
  });
  assert.equal(result.ok, false);
  assert.equal(result.failureKind, 'quota');
  assert.equal(result.attempts.length, 1);
  assert.equal(result.attempts[0].status, 'failed');
  assert.deepEqual(h.core.pools, {});
});

test('an old quarantine or bench record in core state keeps no pool out', async () => {
  const h = harness([good]);
  // Records an earlier Bullswarm wrote: nothing reads them now.
  h.core.pools['luna-1'] = {
    quarantine: { until: Date.parse('2026-08-31T03:00:00Z'), reason: 'usage limit', kind: 'quota' },
    bench: { until: Date.parse('2026-08-31T03:00:00Z'), reason: 'provider', count: 3 },
    quarantineUntil: Date.parse('2026-08-31T03:00:00Z'),
  };
  const result = await dispatchV2Action({
    action, taskText: 'do it', targetDir: '/tmp', paths,
    pools: [connector('luna-1'), connector('luna-2')],
    bullswarmDir: '/tmp/bs', dependencies: h.dependencies,
  });
  assert.equal(result.ok, true);
  assert.equal(result.attempts[0].pool, 'luna-1');
});

test('a pool whose refreshed meter reads its window at the limit is kept out, whatever the launch-time object said', async () => {
  const h = harness([good]);
  // The single cross-step "spent" fact is the pool's meter, read fresh.
  const result = await dispatchV2Action({
    action, taskText: 'do it', targetDir: '/tmp', paths,
    pools: [connector('luna-1'), connector('luna-2')],
    refreshPools: async () => [
      connector('luna-1', { fiveHourUsedPct: 100, fiveHourResetsAt: '2026-08-31T03:00:00Z' }),
      connector('luna-2'),
    ],
    bullswarmDir: '/tmp/bs', dependencies: h.dependencies,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.attempts.map((attempt) => attempt.pool), ['luna-2']);
});

test('a meter below the limit does not exclude the pool', async () => {
  const h = harness([good]);
  const result = await dispatchV2Action({
    action, taskText: 'do it', targetDir: '/tmp', paths,
    pools: [connector('luna-1', { fiveHourUsedPct: 60, fiveHourResetsAt: '2026-08-31T03:00:00Z' }), connector('luna-2')],
    bullswarmDir: '/tmp/bs', dependencies: h.dependencies,
  });
  assert.equal(result.attempts[0].pool, 'luna-1');
});

test('refreshPools runs before every pick, drives the next pick, and is forced before a gate retry', async () => {
  const crash = { ok: false, why: 'exit 1', meta: { exitCode: 1 } };
  const h = harness([crash, good]);
  const calls = [];
  // luna-3 exists only in the refreshed list: picking it proves the live list
  // replaced the one captured at launch.
  const refreshed = [connector('luna-1'), connector('luna-3')];
  const result = await dispatchV2Action({
    action, taskText: 'do it', targetDir: '/tmp', paths,
    pools: [connector('luna-1'), connector('luna-2')],
    refreshPools: async (opts) => { calls.push(opts); return refreshed; },
    bullswarmDir: '/tmp/bs', dependencies: h.dependencies,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(calls, [{ force: false }, { force: false }]);
  assert.deepEqual(result.attempts.map((attempt) => attempt.pool), ['luna-1', 'luna-3']);
  // A gate retry takes a live look at whether its pool can still take work.
  const gate = harness([{ ok: false, why: 'content lacks evidence', meta: { exitCode: 0 } }, good]);
  const gateCalls = [];
  const retried = await dispatchV2Action({
    action, taskText: 'do it', targetDir: '/tmp', paths, pools: [connector('luna-1')],
    refreshPools: async (opts) => { gateCalls.push(opts); return null; },
    bullswarmDir: '/tmp/bs', dependencies: gate.dependencies,
  });
  assert.equal(retried.ok, true);
  assert.deepEqual(gateCalls, [{ force: false }, { force: true }]);
});

test('a refresher that throws or returns nothing leaves the dispatch on its launch list', async () => {
  const h = harness([good]);
  const result = await dispatchV2Action({
    action, taskText: 'do it', targetDir: '/tmp', paths,
    pools: [connector('luna-1')],
    refreshPools: async () => { throw new Error('meter reader exploded'); },
    bullswarmDir: '/tmp/bs', dependencies: h.dependencies,
  });
  assert.equal(result.ok, true);
  assert.equal(result.attempts[0].pool, 'luna-1');

  const empty = harness([good]);
  const second = await dispatchV2Action({
    action, taskText: 'do it', targetDir: '/tmp', paths,
    pools: [connector('luna-1')],
    refreshPools: async () => [],
    bullswarmDir: '/tmp/bs', dependencies: empty.dependencies,
  });
  assert.equal(second.attempts[0].pool, 'luna-1');
});

// --- reasoning ---------------------------------------------------------------
// One level is resolved PER ATTEMPT, from the connector actually picked, and it
// has to arrive in three places at once: the spawned watch options, the attempt
// record (which is what `attempt.started` carries), and the decision log.

const thinking = (name, reasoning, extra = {}) => connector(name, {
  reasoning: reasoning ?? {
    flag: '--effort',
    levels: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaults: { high: 'xhigh', medium: 'high', low: 'medium' },
  },
  ...extra,
});

async function dispatchWithReasoning({ pools, core = {}, ...rest } = {}) {
  const seen = [];
  const h = harness([({ opts }) => { seen.push(opts.reasoning); return good; }], core);
  const result = await dispatchV2Action({
    action, taskText: 'do it', targetDir: '/tmp', paths,
    pools, bullswarmDir: '/tmp/bs', dependencies: h.dependencies, ...rest,
  });
  return { result, seen, core: h.core };
}

test('an attempt resolves its reasoning level from the connector default for the effort tier', async () => {
  // action.effort is 'low', so the connector's low default is what runs.
  const { result, seen, core } = await dispatchWithReasoning({ pools: [thinking('luna-1')] });
  assert.equal(result.ok, true);
  const expected = { requested: 'medium', applied: 'medium', source: 'connector', clamped: false };
  assert.deepEqual(result.attempts[0].reasoning, expected);
  assert.deepEqual(seen, [expected], 'watchOnce must receive opts.reasoning');
  assert.deepEqual(core.decisionLog[0].reasoning, expected);
});

test('a strategy tier level in live core state outranks the connector default', async () => {
  const { result, seen } = await dispatchWithReasoning({
    pools: [thinking('luna-1')],
    core: { strategy: { reasoning: { tiers: { low: 'high' } } } },
  });
  const expected = { requested: 'high', applied: 'high', source: 'strategy-tier', clamped: false };
  assert.deepEqual(result.attempts[0].reasoning, expected);
  assert.deepEqual(seen, [expected]);
});

test('a strategy per-pool level outranks the strategy tier level', async () => {
  const { result } = await dispatchWithReasoning({
    pools: [thinking('luna-1')],
    core: { strategy: { reasoning: { tiers: { low: 'high' }, pools: { 'luna-1': { low: 'max' } } } } },
  });
  assert.deepEqual(result.attempts[0].reasoning, {
    requested: 'max', applied: 'max', source: 'strategy-pool', clamped: false,
  });
});

test('runReasoning outranks strategy, and reasoningOverride outranks everything', async () => {
  const core = { strategy: { reasoning: { tiers: { low: 'high' }, pools: { 'luna-1': { low: 'max' } } } } };
  const run = await dispatchWithReasoning({ pools: [thinking('luna-1')], core, runReasoning: 'low' });
  assert.deepEqual(run.result.attempts[0].reasoning, {
    requested: 'low', applied: 'low', source: 'run', clamped: false,
  });
  const override = await dispatchWithReasoning({
    pools: [thinking('luna-1')], core, runReasoning: 'low', reasoningOverride: 'xhigh',
  });
  assert.deepEqual(override.result.attempts[0].reasoning, {
    requested: 'xhigh', applied: 'xhigh', source: 'action', clamped: false,
  });
  assert.deepEqual(override.seen, [{
    requested: 'xhigh', applied: 'xhigh', source: 'action', clamped: false,
  }]);
});

test('a program action carrying its own reasoning field is honored as the action override', async () => {
  const seen = [];
  const h = harness([({ opts }) => { seen.push(opts.reasoning); return good; }]);
  const result = await dispatchV2Action({
    action: { ...action, reasoning: 'max' }, taskText: 'do it', targetDir: '/tmp', paths,
    pools: [thinking('luna-1')], runReasoning: 'low',
    bullswarmDir: '/tmp/bs', dependencies: h.dependencies,
  });
  assert.deepEqual(result.attempts[0].reasoning, {
    requested: 'max', applied: 'max', source: 'action', clamped: false,
  });
  assert.deepEqual(seen[0], result.attempts[0].reasoning);
});

test('a request the picked connector cannot express is clamped on the record it ran under', async () => {
  const { result, seen } = await dispatchWithReasoning({
    pools: [thinking('luna-1', {
      args: ['-c', 'model_reasoning_effort={level}'],
      levels: ['low', 'medium', 'high'],
      defaults: { high: 'high', medium: 'medium', low: 'low' },
    })],
    runReasoning: 'max',
  });
  assert.deepEqual(result.attempts[0].reasoning, {
    requested: 'max', applied: 'high', source: 'run', clamped: true,
  });
  assert.deepEqual(seen, [{ requested: 'max', applied: 'high', source: 'run', clamped: true }]);
});

test('a connector without reasoning records unsupported instead of a level it never sent', async () => {
  const { result, seen } = await dispatchWithReasoning({
    pools: [connector('luna-1')], runReasoning: 'max',
  });
  assert.deepEqual(result.attempts[0].reasoning, {
    requested: 'max', applied: null, source: 'unsupported', clamped: false,
  });
  assert.deepEqual(seen, [{ requested: 'max', applied: null, source: 'unsupported', clamped: false }]);
});

test('a model the connector marks as skipped records skipped-model', async () => {
  const { result } = await dispatchWithReasoning({
    pools: [thinking('luna-1', {
      flag: '--effort',
      levels: ['low', 'medium', 'high'],
      defaults: { low: 'medium' },
      skipModels: ['^gpt-5\\.6-luna$'],
    })],
  });
  // The strategy assignment pins gpt-5.6-luna as this pool's model.
  assert.equal(result.attempts[0].model, 'gpt-5.6-luna');
  assert.deepEqual(result.attempts[0].reasoning, {
    requested: 'medium', applied: null, source: 'skipped-model', clamped: false,
  });
});

test('each attempt of one action resolves against the connector it actually landed on', async () => {
  const seen = [];
  const h = harness([
    ({ opts }) => { seen.push(opts.reasoning); return { ok: false, why: 'auth', failureKind: 'auth', meta: { exitCode: 1 } }; },
    ({ opts }) => { seen.push(opts.reasoning); return good; },
  ]);
  const result = await dispatchV2Action({
    action, taskText: 'do it', targetDir: '/tmp', paths,
    // luna-1 accepts the full scale; luna-2 tops out at high.
    pools: [
      thinking('luna-1'),
      thinking('luna-2', { flag: '--effort', levels: ['low', 'medium', 'high'], defaults: { low: 'low' } }),
    ],
    runReasoning: 'xhigh',
    bullswarmDir: '/tmp/bs', dependencies: h.dependencies,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.attempts.map((attempt) => attempt.reasoning), [
    { requested: 'xhigh', applied: 'xhigh', source: 'run', clamped: false },
    { requested: 'xhigh', applied: 'high', source: 'run', clamped: true },
  ]);
  assert.deepEqual(seen, result.attempts.map((attempt) => attempt.reasoning));
  assert.deepEqual(h.core.decisionLog.map((entry) => entry.reasoning), result.attempts.map((a) => a.reasoning));
});

test('the attempt.started notification carries the resolved reasoning record', async () => {
  const started = [];
  const h = harness([good]);
  await dispatchV2Action({
    action, taskText: 'do it', targetDir: '/tmp', paths,
    pools: [thinking('luna-1')], bullswarmDir: '/tmp/bs', dependencies: h.dependencies,
    onAttempt: (phase, record) => { if (phase === 'started') started.push(record.reasoning); },
  });
  assert.deepEqual(started, [{ requested: 'medium', applied: 'medium', source: 'connector', clamped: false }]);
});

// --- routed-why provenance on the durable attempt record --------------------

test('every dispatched attempt records the router reason and candidate table', async () => {
  const h = harness([good]);
  const result = await dispatchV2Action({
    action, taskText: 'do it', targetDir: '/tmp', paths,
    pools: [connector('luna-1'), connector('luna-2')],
    bullswarmDir: '/tmp/bs', dependencies: h.dependencies,
  });
  assert.equal(result.ok, true);
  assert.ok(result.attempts[0].routeWhy, 'routeWhy is the router reason string');
  assert.ok(Array.isArray(result.attempts[0].routeCandidates));
  assert.ok(result.attempts[0].routeCandidates.length >= 1);
  for (const attempt of result.attempts) {
    assert.equal(typeof attempt.routeWhy, 'string');
    for (const candidate of attempt.routeCandidates) {
      assert.equal(typeof candidate.pool, 'string');
      assert.ok('effectiveSurplus' in candidate, 'effectiveSurplus present, null preserved');
      assert.ok('urgencyState' in candidate, 'urgencyState present, null preserved');
      assert.ok('forecastPacingPct' in candidate, 'forecastPacingPct present, null preserved');
    }
    assert.ok(
      attempt.routeCandidates.some((candidate) => candidate.pool === attempt.pool),
      'the picked pool appears among the candidates',
    );
  }
  // The routed pool sits in candidate position zero when it is the best pick.
  assert.equal(result.attempts[0].routeCandidates[0].pool, result.attempts[0].pool);
});

test('a state file whose attempts lack the routing fields still loads', () => {
  const goal = createV2GoalDocument({
    goal: 'Old run without route provenance', cwd: '/tmp/repo',
    requirements: [{ id: 'r1', text: 'Do the thing' }], settings: {},
  });
  const state = createV2DurableState(goal, { runId: 'wf-old', shortId: 'old123' });
  state.program = {
    schemaVersion: 'bullswarm.workflow.program.v2', revision: 1,
    actions: [{
      id: 'do-work', purpose: 'Do the thing', dependsOn: [], affects: [], ownedFiles: [],
      prompt: 'Do the thing.', lane: 'build', effort: 'low', evidenceFor: [], inputs: [], produces: [],
    }],
  };
  state.actions = [{ id: 'do-work', status: 'succeeded', attempts: 1, programRevision: 1 }];
  state.presentation = { stages: [{ id: 'r1-evidence', label: 'Evidence', revision: 1, actionIds: ['do-work'], startedAt: null, completedAt: null }] };
  // An attempt recorded before routeWhy/routeCandidates existed: no fields at all.
  state.attempts = [{
    id: 'do-work-1', actionId: 'do-work', ordinal: 1, status: 'succeeded',
    pool: 'luna-1', model: 'gpt-5.6-luna', startedAt: '2026-08-31T01:00:00.000Z',
    finishedAt: '2026-08-31T01:01:00.000Z',
  }];
  assert.doesNotThrow(() => deserializeV2DurableState(JSON.stringify(state)));
});

test('the attempt.started notification carries the router reason and candidates', async () => {
  const started = [];
  const h = harness([good]);
  await dispatchV2Action({
    action, taskText: 'do it', targetDir: '/tmp', paths,
    pools: [connector('luna-1')], bullswarmDir: '/tmp/bs', dependencies: h.dependencies,
    onAttempt: (phase, record) => { if (phase === 'started') started.push(record); },
  });
  assert.equal(typeof started[0].routeWhy, 'string');
  assert.ok(Array.isArray(started[0].routeCandidates));
});

// --- one dead upstream credential, three pool names -------------------------
// 2026-09-11: the OAuth pool behind a relaying reseller was invalidated at
// 12:24 UTC. Its three pools were three names for it, and the retry of a failed
// action walked from one sibling to the next, burning both attempts on the
// same dead credential and blocking every dependent action. The step's own
// move now skips the whole credential group; nothing about it is stored, so
// the next step starts clean.

const RELAY_GROUP = 'relay:relay.example';
const relayPool = (name) => connector(name, { credentialGroup: RELAY_GROUP });
const upstreamAuthVerdict = () => ({
  ok: false,
  failureKind: 'auth',
  why: 'upstream auth failure: "auth_unavailable" (provider stream error)',
  meta: { exitCode: 1, providerFailureType: 'error', wallSec: 0.9 },
});

test('an upstream auth failure moves the step off its whole credential group, and nothing is stored', async () => {
  const h = harness([upstreamAuthVerdict(), good]);
  const pools = [
    relayPool('relay:c'), relayPool('relay:b'), relayPool('relay'),
    connector('command-code'),
  ];
  const result = await dispatchV2Action({
    action, taskText: 'do it', targetDir: '/tmp', paths, pools,
    // The refresher hands back every pool, siblings included: the group stays
    // out of this step on the step's own memory, never on stored state.
    refreshPools: async () => pools,
    bullswarmDir: '/tmp/bs', dependencies: h.dependencies,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.attempts.map((attempt) => attempt.pool), ['relay:c', 'command-code']);
  assert.deepEqual(h.core.pools, {}, 'no pause, bench or strike is written for any pool');
});

test('a retry left over after every untried pool is spent never falls back onto the dead credential group', async () => {
  // No refresher, and retries to spare once the independent pool has failed
  // too: the pick falls back to the launch-time candidate list, which still
  // names both relay pools. The dead group stays out of it.
  const providerFail = { ok: false, failureKind: 'provider', why: 'provider error', meta: { exitCode: 1, providerFailureType: 'error' } };
  const h = harness([upstreamAuthVerdict(), providerFail, good, good]);
  const result = await dispatchV2Action({
    action, taskText: 'do it', targetDir: '/tmp', paths,
    pools: [relayPool('relay:c'), relayPool('relay:b'), connector('indie')],
    maxMechanicalRetries: 3,
    bullswarmDir: '/tmp/bs', dependencies: h.dependencies,
  });
  const picked = result.attempts.map((attempt) => attempt.pool);
  assert.deepEqual(picked.slice(0, 2), ['relay:c', 'indie']);
  assert.equal(picked.includes('relay:b'), false, `the sibling on the dead credential was picked: ${picked.join(', ')}`);
  assert.equal(picked.filter((pool) => pool === 'relay:c').length, 1, 'the dead pool itself is never picked again');
  assert.deepEqual(h.core.pools, {});
});

test('a group sibling is unreachable for the next attempt even without a refresher', async () => {
  // Two attempts, both auth: with the group skipped there is nowhere left to
  // go, and the action must fail instead of burning the second attempt on
  // another name for the same credential.
  const h = harness([upstreamAuthVerdict(), upstreamAuthVerdict(), good]);
  const result = await dispatchV2Action({
    action, taskText: 'do it', targetDir: '/tmp', paths,
    pools: [relayPool('relay:c'), relayPool('relay:b'), relayPool('relay')],
    bullswarmDir: '/tmp/bs', dependencies: h.dependencies,
  });
  assert.equal(result.ok, false);
  assert.equal(result.failureKind, 'auth');
  assert.deepEqual(result.attempts.map((attempt) => attempt.pool), ['relay:c']);
  assert.equal(result.attempts[0].status, 'failed', 'no recovery was promised that the group could not deliver');
});

test('an auth failure on a pool with no upstream group skips nothing else', async () => {
  const h = harness([upstreamAuthVerdict(), good]);
  const result = await dispatchV2Action({
    action, taskText: 'do it', targetDir: '/tmp', paths,
    pools: [connector('claude-code:alt'), connector('claude-code')],
    bullswarmDir: '/tmp/bs', dependencies: h.dependencies,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.attempts.map((attempt) => attempt.pool), ['claude-code:alt', 'claude-code'], 'a separate seat is a separate credential');
  assert.deepEqual(h.core.pools, {});
});

test('a free stall keeps partial output, falls back, releases the ledger, and is not remembered by the next dispatch', { timeout: 30_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'bs-free-stall-dispatch-'));
  const stallerWorker = new URL('./fixtures/stalling-connector.mjs', import.meta.url).pathname;
  const answererWorker = new URL('./fixtures/answering-connector.mjs', import.meta.url).pathname;
  const fixturePool = (name, worker, model, extra = {}) => ({
    name,
    enabled: true,
    costRank: name === 'staller' ? 1 : 3,
    lanes: ['analyze', 'build', 'chore'],
    capabilities: ['strong-analysis', 'code-reading', 'file-editing', 'workflow-planning'],
    spawn: { cmd: [process.execPath, worker, '{taskFile}'] },
    outputExtraction: { strategy: 'stdout' },
    meter: { type: 'none' },
    model,
    modelSelection: { flag: '--model' },
    strategyAssignments: { low: { pool: name, model } },
    ...extra,
  });
  const staller = fixturePool('staller', stallerWorker, 'zen/union-free', { free: true });
  const answerer = fixturePool('answerer', answererWorker, 'paid/answerer');
  saveState(home, {
    version: 1,
    pools: { staller: { enabled: true }, answerer: { enabled: true } },
    incumbents: {}, decisionLog: [], config: { depthLimit: 2 },
  });
  const pathsFor = (prefix) => (ordinal) => ({
    taskFile: join(home, `${prefix}-task-${ordinal}.md`),
    outFile: join(home, `${prefix}-out-${ordinal}.md`),
  });
  const seam = probeSeam();
  const runOnce = (prefix) => dispatchV2Action({
    action: { id: `stall-fallback-${prefix}`, lane: 'build', effort: 'low' },
    taskText: 'perform the bounded fixture dispatch',
    targetDir: home,
    paths: pathsFor(prefix),
    pools: [staller, answerer],
    bullswarmDir: home,
    silenceTimeoutSec: 2,
    maxMechanicalRetries: 1,
    dependencies: { probeFreeModel: seam.probeFreeModel },
  });
  try {
    const first = await runOnce('first');
    assert.equal(first.ok, true);
    assert.deepEqual(first.attempts.map((attempt) => attempt.pool), ['staller', 'answerer']);
    assert.equal(first.attempts[0].failureKind, 'stalled');
    assert.equal(first.attempts[0].stalled, true);
    assert.equal(first.attempts[0].silentSec, 2);
    assert.equal(first.attempts[0].routeWhy.startsWith('fallback from'), false);
    assert.ok(existsSync(first.attempts[0].partialOutput));
    assert.match(readFileSync(first.attempts[0].partialOutput, 'utf8'), /## Partial/);
    assert.match(first.attempts[1].routeWhy, /^fallback from staller after stall 2s · /);
    assert.deepEqual(listAssignments(home), []);
    assert.deepEqual(loadState(home).pools.staller, { enabled: true }, 'no strike or bench is stored');

    // The next dispatch starts clean: the staller is picked (and probed) again.
    const second = await runOnce('second');
    assert.equal(second.ok, true);
    assert.deepEqual(second.attempts.map((attempt) => attempt.pool), ['staller', 'answerer']);
    assert.equal(second.attempts[0].failureKind, 'stalled');
    assert.deepEqual(loadState(home).pools.staller, { enabled: true });
    assert.deepEqual(listAssignments(home), []);
    assert.deepEqual(seam.calls, ['staller:zen/union-free', 'staller:zen/union-free']);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a stalled attempt survives the durable-state validator with its partial output', () => {
  const goal = createV2GoalDocument({
    goal: 'Free pool stalls', cwd: '/tmp/repo',
    requirements: [{ id: 'r1', text: 'Do the thing' }], settings: {},
  });
  const state = createV2DurableState(goal, { runId: 'wf-stall', shortId: 'stl123' });
  state.program = {
    schemaVersion: 'bullswarm.workflow.program.v2', revision: 1,
    actions: [{
      id: 'do-work', purpose: 'Do the thing', dependsOn: [], affects: [], ownedFiles: [],
      prompt: 'Do the thing.', lane: 'build', effort: 'low', evidenceFor: [], inputs: [], produces: [],
    }],
  };
  state.actions = [{ id: 'do-work', status: 'succeeded', attempts: 2, programRevision: 1 }];
  state.presentation = { stages: [{ id: 'r1-evidence', label: 'Evidence', revision: 1, actionIds: ['do-work'], startedAt: null, completedAt: null }] };
  // The attempt the free pool stalled on, exactly as normalizeAttempt writes it:
  // `stalled`, the partial file kept on disk, and the threshold that ended it.
  state.attempts = [{
    id: 'do-work-1', actionId: 'do-work', ordinal: 1, status: 'interrupted',
    pool: 'staller', model: 'zen/union-free', startedAt: '2026-09-17T02:30:20.000Z',
    finishedAt: '2026-09-17T02:30:28.000Z', failureKind: 'stalled',
    why: 'stalled: the worker wrote nothing for 8 s and was stopped',
    stalled: true, partialOutput: '/tmp/out-do-work-attempt-1.md', silentSec: 8,
  }, {
    id: 'do-work-2', actionId: 'do-work', ordinal: 2, status: 'succeeded',
    pool: 'answerer', model: 'paid/answerer', startedAt: '2026-09-17T02:30:29.000Z',
    finishedAt: '2026-09-17T02:30:30.000Z',
  }];
  const loaded = deserializeV2DurableState(JSON.stringify(state));
  assert.equal(loaded.attempts[0].stalled, true);
  assert.equal(loaded.attempts[0].partialOutput, '/tmp/out-do-work-attempt-1.md');
  assert.equal(loaded.attempts[0].silentSec, 8);
  // An attempt recorded before the stall clock existed carries none of them.
  assert.equal(loaded.attempts[1].stalled, undefined);
});

test('the tracked diff stat keeps every row exactly as git printed it, leading space included', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bs-diffstat-'));
  try {
    const git = (...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' });
    writeFileSync(join(dir, 'doomed.txt'), 'one\ntwo\n');
    writeFileSync(join(dir, 'owned.txt'), 'one\n');
    git('init', '-q'); git('add', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'seed');
    writeFileSync(join(dir, 'doomed.txt'), 'one\n');
    writeFileSync(join(dir, 'owned.txt'), 'one\ntwo\n');
    const stat = trackedDiffStatForTests(dir, ['doomed.txt', 'owned.txt'], execFileSync);
    const rows = stat.split('\n');
    assert.equal(rows.length, 3, stat);
    // git indents every file row and the summary row by one space; the first
    // row used to lose it to a .trim() and sit misaligned against the rest.
    for (const row of rows) assert.match(row, /^ /, JSON.stringify(row));
    assert.match(rows[0], /^ doomed\.txt\s+\|\s+1 -$/);
    assert.match(rows[1], /^ owned\.txt\s+\|\s+1 \+$/);
    assert.match(rows[2], /^ 2 files changed, 1 insertion\(\+\), 1 deletion\(-\)$/);
    assert.doesNotMatch(stat, /\n$/, 'no trailing newline');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('handoffBlock is a pure template over on-disk facts', () => {
  const block = handoffBlock({
    pool: 'staller',
    model: 'zen/union-free',
    startedAt: '2026-09-17T02:30:20.000Z',
    finishedAt: '2026-09-17T02:30:28.000Z',
    failureKind: 'stalled',
    why: 'stalled: the worker wrote nothing for 8 s and was stopped',
    diffStatText: ' owned.txt | 1 +\n 1 file changed, 1 insertion(+)',
    diffFile: '/tmp/run/diff-do-work-attempt-1.txt',
    changedFiles: ['owned.txt'],
    outputFile: '/tmp/run/out-do-work-attempt-1.md',
    outputBytes: 88,
    streamFile: null,
    lastEvents: [
      { at: '2026-09-17T02:30:21.000Z', kind: 'response', summary: 'reading owned.txt' },
      { at: '2026-09-17T02:30:22.000Z', kind: 'response', summary: 'editing owned.txt' },
      { at: '2026-09-17T02:30:23.000Z', kind: 'response', summary: 'going quiet' },
    ],
  });
  assert.match(block, /^## Prior attempt on this step\n/);
  assert.match(block, /^- Pool: staller$/m);
  assert.match(block, /^- Model: zen\/union-free$/m);
  assert.match(block, /^- Duration: 8s$/m);
  assert.match(block, /^- Failure: stalled — stalled: the worker wrote nothing for 8 s and was stopped$/m);
  assert.match(block, /owned\.txt/);
  assert.match(block, /out-do-work-attempt-1\.md \(88 bytes\)/);
  assert.match(block, /Stream file: no stream recorded/);
  assert.match(block, /2026-09-17T02:30:23\.000Z: going quiet/);
  assert.match(block, /Those edits are unverified\. You decide whether to keep, fix or revert them, and you must report which\./);
  assert.doesNotMatch(block, /inlined stream/i);
});

test('handoffBlock identifies connector-default models without guessing a model name', () => {
  assert.match(handoffBlock({ pool: 'codex', model: null }), /^- Model: codex connector default$/m);
  assert.match(handoffBlock({ pool: 'claude-code:acme', model: null }), /^- Model: claude-code:acme connector default$/m);
  assert.match(handoffBlock({ pool: null, model: null }), /^- Model: unknown$/m);
});

test('handoffBlock says why no response events were decoded for a pool without an eventStream', () => {
  const block = handoffBlock({
    pool: 'plain-cli', model: null, startedAt: '2026-09-17T02:30:20.000Z', finishedAt: '2026-09-17T02:30:28.000Z',
    failureKind: 'provider', why: 'provider stream reported error', diffStatText: '', changedFiles: [],
    streamFile: '/tmp/run/stdout-do-work-attempt-1.log', hasEventStream: false, lastEvents: [],
  });
  assert.match(block, /^- Last response events: none decoded \(the plain-cli connector declares no eventStream; see the stream file\)$/m);
  // A pool that does declare one and simply said nothing gets no such line.
  const quiet = handoffBlock({ pool: 'codex', hasEventStream: true, lastEvents: [] });
  assert.doesNotMatch(quiet, /Last response events/);
});

test('a multi-line response stays one list item so it cannot break out of the block', () => {
  const block = handoffBlock({
    pool: 'staller',
    model: 'zen/union-free',
    startedAt: '2026-09-17T02:30:20.000Z',
    finishedAt: '2026-09-17T02:30:28.000Z',
    failureKind: 'stalled',
    why: 'stalled',
    diffStatText: '',
    changedFiles: [],
    streamFile: '/tmp/run/stream-do-work-attempt-1.jsonl',
    lastEvents: [
      { at: '2026-09-17T02:30:23.000Z', kind: 'response', summary: '## Partial\n\nEnumerated 3 files\nbefore going quiet.' },
    ],
  });
  const lines = block.split('\n');
  const heading = lines.filter((line) => line.startsWith('## '));
  assert.deepEqual(heading, ['## Prior attempt on this step'], 'a response heading must not become a block heading');
  assert.ok(lines.includes('  - 2026-09-17T02:30:23.000Z: ## Partial Enumerated 3 files before going quiet.'));
  // The closing sentence is still the last line, not orphaned by a spill.
  assert.match(lines.at(-1), /^- Those edits are unverified\./);
});

test('schema correction keeps its own block and does not append the prior-attempt handoff', async () => {
  const tasks = [];
  const pool = connector('luna-1', { conversation: { newArgs: ['--session', '{sessionId}'], resumeArgs: ['--resume', '{sessionId}'] } });
  const h = harness([
    () => ({ ok: false, why: 'invalid', failureKind: 'schema', structured: { errors: ['bad'] }, meta: { exitCode: 0 } }),
    good,
  ]);
  const inner = h.dependencies.watchOnce;
  h.dependencies.watchOnce = async (c, task, dir, paths, opts) => {
    tasks.push(task);
    return inner(c, task, dir, paths, opts);
  };
  const result = await dispatchV2Action({
    action, taskText: 'plan', targetDir: '/tmp', paths, pools: [pool],
    bullswarmDir: '/tmp/bs', outputValidator: () => ({ ok: true }),
    correctionTask: () => 'correct it', currentSession: null, dependencies: h.dependencies,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(tasks, ['plan', 'correct it']);
  assert.doesNotMatch(tasks[1], /## Prior attempt on this step/);
});

test('a mechanical fallback appends the prior-attempt handoff to the next task', async () => {
  const tasks = [];
  const h = harness([
    { ok: false, failureKind: 'provider', why: 'empty output', meta: { exitCode: 1 } },
    good,
  ]);
  const inner = h.dependencies.watchOnce;
  h.dependencies.watchOnce = async (c, task, dir, paths, opts) => {
    tasks.push(task);
    return inner(c, task, dir, paths, opts);
  };
  const result = await dispatchV2Action({
    action, taskText: 'do it', targetDir: '/tmp', paths,
    pools: [connector('luna-1'), connector('luna-2')],
    bullswarmDir: '/tmp/bs', dependencies: h.dependencies,
  });
  assert.equal(result.ok, true);
  assert.equal(tasks[0], 'do it');
  assert.match(tasks[1], /## Prior attempt on this step/);
  assert.match(tasks[1], /Pool: luna-1/);
  assert.match(tasks[1], /Failure: provider — empty output/);
  assert.match(tasks[1], /Stream file: no stream recorded/);
  assert.match(tasks[1], /Those edits are unverified/);
  assert.equal(result.attempts[1].handoff.from, 'do-work-1');
  assert.ok(result.attempts[1].handoff.bytes > 0);
  assert.equal(result.attempts[1].handoff.bytes, Buffer.byteLength(tasks[1].slice(tasks[1].indexOf('## Prior attempt on this step')), 'utf8'));
});

test('a free stall falls back with a frozen diff snapshot of the prior attempt', { timeout: 30_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'bs-handoff-'));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  mkdirSync(repo);
  mkdirSync(home);
  const stallerWorker = new URL('./fixtures/stalling-connector.mjs', import.meta.url).pathname;
  const answererWorker = new URL('./fixtures/answering-connector.mjs', import.meta.url).pathname;
  const fixturePool = (name, worker, model, extra = {}) => ({
    name,
    enabled: true,
    costRank: name === 'staller' ? 1 : 3,
    lanes: ['analyze', 'build', 'chore'],
    capabilities: ['strong-analysis', 'code-reading', 'file-editing', 'workflow-planning'],
    spawn: { cmd: [process.execPath, worker, '{taskFile}'] },
    outputExtraction: { strategy: 'stdout' },
    meter: { type: 'none' },
    model,
    modelSelection: { flag: '--model' },
    strategyAssignments: { low: { pool: name, model } },
    ...extra,
  });
  execFileSync('git', ['init', '-q', repo]);
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test']);
  writeFileSync(join(repo, 'owned.txt'), 'base\n');
  execFileSync('git', ['-C', repo, 'add', 'owned.txt']);
  execFileSync('git', ['-C', repo, 'commit', '-qm', 'base']);
  saveState(home, {
    version: 1,
    pools: { staller: { enabled: true }, answerer: { enabled: true } },
    incumbents: {}, decisionLog: [], config: { depthLimit: 2 },
  });
  const seam = probeSeam();
  try {
    const result = await dispatchV2Action({
      action: { id: 'do-work', lane: 'build', effort: 'low', ownedFiles: ['owned.txt'] },
      taskText: 'perform the bounded fixture dispatch',
      targetDir: repo,
      paths: (ordinal) => ({
        taskFile: join(home, `task-do-work-attempt-${ordinal}.md`),
        outFile: join(home, `out-do-work-attempt-${ordinal}.md`),
      }),
      pools: [
        fixturePool('staller', stallerWorker, 'zen/union-free', { free: true }),
        fixturePool('answerer', answererWorker, 'paid/answerer'),
      ],
      bullswarmDir: home,
      silenceTimeoutSec: 2,
      maxMechanicalRetries: 1,
      dependencies: { probeFreeModel: seam.probeFreeModel },
      onAttempt: (stage, record) => {
        if (stage === 'started' && record.ordinal === 2) {
          writeFileSync(join(repo, 'owned.txt'), `${readFileSync(join(repo, 'owned.txt'), 'utf8')}answerer edit\n`);
        }
        if (stage === 'finished' && record.ordinal === 1) {
          writeFileSync(join(repo, 'owned.txt'), `${readFileSync(join(repo, 'owned.txt'), 'utf8')}SIBLING EDIT AFTER ATTEMPT END\n`);
          writeFileSync(join(repo, 'later.txt'), 'later sibling\n');
        }
      },
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.attempts.map((attempt) => attempt.pool), ['staller', 'answerer']);
    const task2 = readFileSync(join(home, 'task-do-work-attempt-2.md'), 'utf8');
    assert.match(task2, /## Prior attempt on this step/);
    assert.match(task2, /Pool: staller/);
    assert.match(task2, /owned\.txt/);
    assert.match(task2, /out-do-work-attempt-1\.md/);
    assert.match(task2, /Those edits are unverified/);
    assert.doesNotMatch(task2, /SIBLING EDIT AFTER ATTEMPT END/);
    assert.doesNotMatch(task2, /later\.txt/);
    assert.doesNotMatch(task2, /Your prior final structured output failed/);
    const diff1 = readFileSync(join(home, 'diff-do-work-attempt-1.txt'), 'utf8');
    assert.match(diff1, /owned\.txt/);
    assert.doesNotMatch(diff1, /later\.txt/);
    assert.doesNotMatch(diff1, /SIBLING EDIT AFTER ATTEMPT END/);
    assert.equal(result.attempts[0].diffFile, join(home, 'diff-do-work-attempt-1.txt'));
    assert.ok(result.attempts[0].outputBytes > 0);
    assert.equal(result.attempts[0].outputFile, join(home, 'out-do-work-attempt-1.md'));
    assert.equal(result.attempts[1].handoff.from, 'do-work-1');
    assert.ok(result.attempts[1].handoff.bytes > 0);
    assert.deepEqual(seam.calls, ['staller:zen/union-free'], 'the paid fallback is never probed');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('diff attribution compares bytes, including new, pre-dirty, staged and deleted files, but not outside files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bs-diff-attribution-'));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  mkdirSync(repo);
  mkdirSync(home);
  const tracked = ['owned.txt', 'deleted.txt', 'outside.txt'];
  for (const file of tracked) writeFileSync(join(repo, file), `${file} base\n`);
  execFileSync('git', ['init', '-q', repo]);
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test']);
  execFileSync('git', ['-C', repo, 'add', ...tracked]);
  execFileSync('git', ['-C', repo, 'commit', '-qm', 'base']);

  // This is deliberately dirty before dispatch. The attempt must still be
  // credited for the bytes it adds, rather than subtracting the whole path.
  writeFileSync(join(repo, 'owned.txt'), 'owned.txt base\npre-dirty\n');
  const h = harness([
    ({ paths }) => {
      writeFileSync(join(repo, 'owned.txt'), 'owned.txt base\npre-dirty\nduring-attempt\n');
      // Staging must not hide the byte change from the snapshot.
      execFileSync('git', ['-C', repo, 'add', 'owned.txt']);
      writeFileSync(join(repo, 'new-owned.txt'), 'line one\nline two\n');
      rmSync(join(repo, 'deleted.txt'));
      writeFileSync(join(repo, 'outside.txt'), 'outside changed\n');
      // The stub still returns a normal failed worker verdict; output paths
      // are irrelevant to this diff-only assertion.
      return { ok: false, failureKind: 'provider', why: 'empty output', meta: { exitCode: 1 } };
    },
    () => {
      writeFileSync(join(repo, 'owned.txt'), `${readFileSync(join(repo, 'owned.txt'), 'utf8')}accepted attempt\n`);
      return good;
    },
  ]);
  try {
    const result = await dispatchV2Action({
      action: {
        id: 'diff-work', lane: 'build', effort: 'low',
        ownedFiles: ['owned.txt', 'new-owned.txt', 'deleted.txt'],
      },
      taskText: 'attribute the attempt',
      targetDir: repo,
      paths: {
        taskFile: join(home, 'task-diff-work.md'),
        outFile: join(home, 'out-diff-work.md'),
      },
      pools: [connector('luna-1'), connector('luna-2')],
      bullswarmDir: home,
      dependencies: h.dependencies,
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.attempts[0].changedFileCount, 3);
    const diff = readFileSync(result.attempts[0].diffFile, 'utf8');
    assert.match(diff, /owned\.txt/);
    assert.match(diff, /deleted\.txt/);
    assert.match(diff, /new-owned\.txt \| \+2 lines \(new\)/);
    assert.doesNotMatch(diff, /outside\.txt/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// The two halves as one feature: the sink writes the per-attempt stream, the
// dispatcher records its path, and the handoff block's last-three responses are
// read back out of that same file rather than out of kernel memory.
test('the persisted stream feeds the handoff block on a real fixture fallback', { timeout: 30_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'bs-handoff-stream-'));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  mkdirSync(repo);
  mkdirSync(home);
  const stallerWorker = new URL('./fixtures/stalling-connector.mjs', import.meta.url).pathname;
  const answererWorker = new URL('./fixtures/answering-connector.mjs', import.meta.url).pathname;
  // The codex line shape, verbatim from the shipped manifest: the fixture
  // workers speak it under BULLSWARM_FIXTURE_EVENTS=jsonl.
  const eventStream = JSON.parse(readFileSync(
    new URL('../src/providers/codex/connector.json', import.meta.url), 'utf8',
  )).eventStream;
  const streamingPool = (name, worker, model, extra = {}) => ({
    name,
    enabled: true,
    costRank: name === 'staller' ? 1 : 3,
    lanes: ['analyze', 'build', 'chore'],
    capabilities: ['strong-analysis', 'code-reading', 'file-editing', 'workflow-planning'],
    spawn: { cmd: [process.execPath, worker, '{taskFile}'] },
    outputExtraction: { strategy: 'event-stream' },
    eventStream: { ...eventStream, args: [] },
    meter: { type: 'none' },
    model,
    modelSelection: { flag: '--model' },
    strategyAssignments: { low: { pool: name, model } },
    ...extra,
  });
  execFileSync('git', ['init', '-q', repo]);
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test']);
  writeFileSync(join(repo, 'owned.txt'), 'base\n');
  execFileSync('git', ['-C', repo, 'add', 'owned.txt']);
  execFileSync('git', ['-C', repo, 'commit', '-qm', 'base']);
  saveState(home, {
    version: 1,
    pools: { staller: { enabled: true }, answerer: { enabled: true } },
    incumbents: {}, decisionLog: [], config: { depthLimit: 2 },
  });
  const seam = probeSeam();
  try {
    const result = await dispatchV2Action({
      action: { id: 'do-work', lane: 'build', effort: 'low', ownedFiles: ['owned.txt'] },
      taskText: 'perform the bounded fixture dispatch',
      targetDir: repo,
      paths: (ordinal) => ({
        taskFile: join(home, `task-do-work-attempt-${ordinal}.md`),
        outFile: join(home, `out-do-work-attempt-${ordinal}.md`),
      }),
      pools: [
        streamingPool('staller', stallerWorker, 'zen/union-free', { free: true }),
        streamingPool('answerer', answererWorker, 'paid/answerer'),
      ],
      bullswarmDir: home,
      parentEnv: { ...process.env, BULLSWARM_FIXTURE_EVENTS: 'jsonl' },
      silenceTimeoutSec: 2,
      maxMechanicalRetries: 1,
      dependencies: { probeFreeModel: seam.probeFreeModel },
      onAttempt: (stage, record) => {
        if (stage === 'started' && record.ordinal === 2) {
          writeFileSync(join(repo, 'owned.txt'), `${readFileSync(join(repo, 'owned.txt'), 'utf8')}answerer edit\n`);
        }
      },
    });
    assert.equal(result.ok, true);
    const streamFile = join(home, 'stream-do-work-attempt-1.jsonl');
    assert.equal(result.attempts[0].streamFile, streamFile, 'the dispatcher records the file the sink wrote');
    const rows = readFileSync(streamFile, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line));
    for (const row of rows) {
      for (const key of ['seq', 'at', 'source', 'providerType', 'kind', 'status', 'summary']) {
        assert.ok(Object.hasOwn(row, key), `stream row missing ${key}`);
      }
      assert.match(row.at, /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/);
    }
    const responses = rows.filter((row) => row.kind === 'response');
    assert.ok(responses.length >= 3, 'the fixture speaks at least three responses');
    assert.equal(result.attempts[0].lastResponse, responses.at(-1).summary);

    const task2 = readFileSync(join(home, 'task-do-work-attempt-2.md'), 'utf8');
    assert.match(task2, new RegExp(`- Stream file: ${streamFile.replace(/[.*+?^$()|[\]\\]/g, '\\$&')}$`, 'm'));
    // Every one of the last three responses is in the block, on its own line,
    // with the timestamp the sink stamped.
    for (const row of responses.slice(-3)) {
      assert.ok(
        task2.includes(`  - ${row.at}: ${row.summary.replace(/\s+/g, ' ').trim()}`),
        `block is missing the response at ${row.at}`,
      );
    }
    // The stream is referenced by path, never inlined.
    assert.ok(!task2.includes('"providerType"'), 'the stream must not be inlined into the task');
    assert.deepEqual(seam.calls, ['staller:zen/union-free'], 'the paid fallback is never probed');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// quota.js Q6: a transient limit retries the same pool after a short backoff,
// then falls over for this attempt only; nothing is stored on the pool.

const transientVerdict = (extra = {}) => ({
  ok: false,
  failureKind: 'throttle',
  throttleWaitMs: null,
  throttleRetrySamePool: true,
  usageLimit: { rule: 'transient', limit: 'throttle', until: null, line: 'Error: Rate limit exceeded. Please wait a moment and try again.' },
  why: 'rate limited (transient): "Error: Rate limit exceeded. Please wait a moment and try again." · meter not read, below 95%; no spent window with a reset named',
  meta: { exitCode: 1, wallSec: 0.2 },
  ...extra,
});

test('a transient limit retries the same pool after a short backoff and stores nothing', async () => {
  const h = harness([transientVerdict(), good]);
  const slept = [];
  const result = await dispatchV2Action({
    action, taskText: 'do it', targetDir: '/tmp', paths,
    pools: [connector('luna-1'), connector('luna-2')],
    bullswarmDir: '/tmp/bs', dependencies: { ...h.dependencies, sleep: async (ms) => { slept.push(ms); } },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.attempts.map((attempt) => attempt.pool), ['luna-1', 'luna-1']);
  // Design 0.42: the pool's cool-off end (60 s, then 120 s on the ladder) sets
  // the wait when later than the 20/60 s backoff; the harness clock ticks 1 s per read.
  assert.deepEqual(slept, [57_000]);
  assert.deepEqual(Object.keys(h.core.pools), ['luna-1'], 'a throttle stores only the pool\'s cool-off');
  assert.equal(h.core.pools['luna-1'].throttleCool.level, 0);
});

// --- stage 2: evidence inside dispatch (E4, E13-E17, E30) --------------------
// Fake workers, the real evidence runner (real /bin/sh checks) and throwaway
// git repos or plain folders.

// A report step whose checks read its own final response, so a fake worker
// decides pass or fail by what it writes to the out file.
const reportStep = (evidence, extra = {}) => ({
  id: 'ev-report', role: 'investigate', lane: 'analyze', effort: 'medium',
  deliverable: { type: 'report' }, evidence, ...extra,
});
const failsUntilFixed = { type: 'command', cmd: 'grep -q fixed "$BULLSWARM_STEP_OUTPUT" || (echo \'first run: marker missing\'; exit 1)' };
const answer = (text, verdict = good) => ({ paths }) => {
  writeFileSync(paths.outFile, text);
  return verdict;
};
const textFailure = { ok: false, why: 'failure pattern: ENOENT: no such file or directory', meta: { exitCode: 0, wallSec: 1 } };
const passedRunner = (calls = []) => async (items, opts) => {
  calls.push({ items, opts });
  return {
    results: items.map((item) => ({ type: 'command', cmd: item.cmd, timeoutSec: 120, status: 'passed', exit: 0, durationMs: 1, tail: '', why: null })),
    failed: false, stopped: false, checkFault: false, why: null, createdOutOfScope: [],
  };
};

// One dispatch with its seams recorded: the task each attempt was handed, the
// onAttempt stages, the onEvidence events and the core state.
async function withEvidence(prefix, {
  action: step, watches, pools = [connector('sample-pool')], prepare, plain = false, dependencies: extraDeps = {}, ...dispatch
}, check) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const repo = plain ? join(root, 'plain') : gitWorkspace(root);
  if (plain) mkdirSync(repo, { recursive: true });
  const home = join(root, 'home');
  mkdirSync(home);
  const tasks = [];
  const lifecycle = [];
  const events = [];
  try {
    if (prepare) prepare(repo);
    const verdicts = typeof watches === 'function' ? watches(repo) : watches;
    const h = harness(verdicts);
    const inner = h.dependencies.watchOnce;
    h.dependencies.watchOnce = async (c, task, dir, p, opts) => { tasks.push(task); return inner(c, task, dir, p, opts); };
    const result = await dispatchV2Action({
      action: step,
      taskText: 'do the step',
      targetDir: repo,
      paths: (ordinal) => ({
        taskFile: join(home, `task-${step.id}-attempt-${ordinal}.md`),
        outFile: join(home, `out-${step.id}-attempt-${ordinal}.md`),
      }),
      pools,
      bullswarmDir: home,
      onAttempt: (stage, record) => lifecycle.push({ stage, record }),
      onEvidence: (event) => events.push(event),
      ...dispatch,
      dependencies: { ...h.dependencies, ...extraDeps },
    });
    await check({ result, repo, home, tasks, lifecycle, events, core: h.core, clock: h.dependencies.now });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('evidence: classifyFailure maps failed-evidence, and both schema paths keep their kind', () => {
  assert.equal(classifyV2DispatchFailure({ ok: false, failureKind: 'failed-evidence', why: 'x → exit 1' }), 'failed-evidence');
  assert.equal(classifyV2DispatchFailure({ ok: false, failureKind: 'failed-evidence', why: 'x', meta: { exitCode: 1 } }), 'failed-evidence');
  assert.equal(classifyV2DispatchFailure({ ok: false, cancelled: true, why: 'evidence stopped' }), 'cancelled');
  assert.equal(classifyV2DispatchFailure({ ok: false, failureKind: 'schema', why: 'invalid' }), 'schema');
  assert.equal(classifyV2DispatchFailure(textFailure), 'semantic');
});

test('evidence: a passing check keeps the verdict ok and the attempt carries evidenceResults', async () => {
  await withEvidence('bs-ev-pass-', {
    action: reportStep([{ type: 'command', cmd: 'test "$BULLSWARM_EVIDENCE" = 1 && test "$BULLSWARM_STEP_ID" = ev-report && test -s "$BULLSWARM_STEP_OUTPUT" && echo checked' }]),
    watches: [answer('fixed report\n')],
    plain: true,
  }, ({ result, home, events, lifecycle }) => {
    assert.equal(result.ok, true);
    assert.equal(result.attempts.length, 1);
    const [attempt] = result.attempts;
    assert.equal(attempt.status, 'succeeded');
    assert.equal(attempt.failureKind, null);
    assert.equal(attempt.evidenceResults.length, 1);
    const [item] = attempt.evidenceResults;
    assert.equal(item.status, 'passed');
    assert.equal(item.exit, 0);
    assert.equal(item.why, null);
    assert.equal(item.tail, 'checked');
    assert.equal(item.log, join(home, 'evidence-ev-report-attempt-1-1.log'));
    assert.ok(existsSync(item.log));
    // The completion receipt is written from this verdict (E31).
    assert.deepEqual(result.verdict.evidenceResults, attempt.evidenceResults);
    const finished = lifecycle.find((entry) => entry.stage === 'finished').record;
    assert.deepEqual(finished.evidenceResults, attempt.evidenceResults);
    assert.deepEqual(events.filter((event) => event.stage !== 'running').map((event) => [event.actionId, event.stage, event.index, event.of]), [
      ['ev-report', 'started', 1, 1],
      ['ev-report', 'finished', 1, 1],
    ]);
  });
});

test('evidence: a failed check on an act step goes to the caller at once, with no forced refresh', async () => {
  const refreshCalls = [];
  await withEvidence('bs-ev-act-', {
    action: {
      id: 'announce', role: 'act', lane: 'analyze', effort: 'medium',
      deliverable: { type: 'outward' }, evidence: [{ type: 'command', cmd: 'test -f outbox.txt' }],
    },
    watches: [answer('posted\n'), answer('posted again\n')],
    plain: true,
    refreshPools: async (opts) => { refreshCalls.push(opts); return null; },
  }, ({ result }) => {
    assert.equal(result.failureKind, 'failed-evidence');
    assert.equal(result.attempts.length, 1);
    assert.equal(result.attempts[0].status, 'failed');
    assert.equal(result.attempts[0].why, 'test -f outbox.txt → exit 1 · act steps are not retried');
    assert.deepEqual(refreshCalls, [{ force: false }]);
  });
});

test('evidence: a check that could not run goes to the caller, and a missing data file gets the normal retry', async () => {
  await withEvidence('bs-ev-fault-', {
    action: reportStep([{ type: 'schema', file: 'data.json', schema: 'schemas/event.json' }]),
    watches: [answer('done\n'), answer('done again\n')],
    plain: true,
    prepare: (dir) => writeFileSync(join(dir, 'data.json'), '{"a":1}\n'),
  }, ({ result }) => {
    assert.equal(result.failureKind, 'failed-evidence');
    assert.equal(result.attempts.length, 1);
    assert.equal(result.attempts[0].status, 'failed');
    assert.match(result.attempts[0].why, /^check could not run: schema schemas\/event\.json on data\.json → schema missing/);
    assert.doesNotMatch(result.attempts[0].why, / · /);
    assert.equal(result.attempts[0].evidenceResults[0].fault, 'check');
    assert.equal(result.attempts[0].evidenceResults[0].exit, 2);
  });
  await withEvidence('bs-ev-data-', {
    action: reportStep([{ type: 'schema', file: 'data.json', schema: 'schemas/event.json' }]),
    watches: (dir) => [
      answer('done\n'),
      ({ paths: p }) => { writeFileSync(join(dir, 'data.json'), '{"a":1}\n'); writeFileSync(p.outFile, 'done\n'); return good; },
    ],
    plain: true,
    prepare: (dir) => {
      mkdirSync(join(dir, 'schemas'));
      writeFileSync(join(dir, 'schemas', 'event.json'), '{"type":"object","required":["a"]}\n');
    },
  }, ({ result }) => {
    assert.equal(result.ok, true);
    assert.equal(result.attempts.length, 2);
    assert.equal(result.attempts[0].failureKind, 'failed-evidence');
    assert.match(result.attempts[0].why, /^schema schemas\/event\.json on data\.json → file missing/);
    assert.equal(Object.hasOwn(result.attempts[0].evidenceResults[0], 'fault'), false);
    assert.equal(result.attempts[1].evidenceResults[0].status, 'passed');
  });
});

test('evidence: the gate runs first; a not-produced attempt and a failed worker run no evidence', async () => {
  const calls = [];
  await withEvidence('bs-ev-gate-', {
    action: produceFiles({ evidence: [{ type: 'command', cmd: 'true' }] }),
    watches: [answer('done\n')],
    maxMechanicalRetries: 0,
    dependencies: { runStepEvidence: passedRunner(calls) },
  }, ({ result }) => {
    assert.equal(result.failureKind, 'not-produced');
    assert.equal(calls.length, 0);
    assert.equal(Object.hasOwn(result.attempts[0], 'evidenceResults'), false);
  });
  await withEvidence('bs-ev-worker-', {
    action: produceFiles({ evidence: [{ type: 'command', cmd: 'true' }] }),
    watches: [{ ok: false, failureKind: 'process', why: 'exit 1', meta: { exitCode: 1 } }],
    maxMechanicalRetries: 0,
    dependencies: { runStepEvidence: passedRunner(calls) },
  }, ({ result }) => {
    assert.equal(result.failureKind, 'process');
    assert.equal(calls.length, 0);
    assert.equal(Object.hasOwn(result.attempts[0], 'evidenceResults'), false);
  });
});

test('evidence: a text-only failure verdict does not skip the checks (E30)', async () => {
  // Passing check: the facts outrank the text, and the note says so.
  await withEvidence('bs-ev-text-pass-', {
    action: reportStep([{ type: 'command', cmd: 'true' }]),
    watches: [answer('ENOENT: no such file or directory\n', textFailure)],
    plain: true,
  }, ({ result }) => {
    assert.equal(result.ok, true);
    const [attempt] = result.attempts;
    assert.equal(attempt.status, 'succeeded');
    assert.equal(attempt.why, 'every evidence item passed');
    assert.equal(attempt.notes.length, 1);
    assert.equal(attempt.notes[0].kind, 'text-verdict');
    assert.equal(attempt.notes[0].text, 'the output read as failed (failure pattern: ENOENT: no such file or directory); every evidence item passed');
    assert.equal(typeof attempt.notes[0].at, 'string');
  });
  // Failing check: failed-evidence, and the note stays.
  await withEvidence('bs-ev-text-fail-', {
    action: reportStep([{ type: 'command', cmd: 'false' }]),
    watches: [answer('ENOENT: no such file or directory\n', textFailure)],
    plain: true,
    maxMechanicalRetries: 0,
  }, ({ result }) => {
    assert.equal(result.failureKind, 'failed-evidence');
    assert.equal(result.attempts[0].why, 'false → exit 1');
    assert.equal(result.attempts[0].notes[0].kind, 'text-verdict');
  });
  // A no-op worker on a files deliverable: not-produced, and no checks run.
  const calls = [];
  await withEvidence('bs-ev-text-noop-', {
    action: produceFiles({ evidence: [{ type: 'command', cmd: 'true' }] }),
    watches: [answer('ENOENT: no such file or directory\n', textFailure)],
    maxMechanicalRetries: 0,
    dependencies: { runStepEvidence: passedRunner(calls) },
  }, ({ result }) => {
    assert.equal(result.failureKind, 'not-produced');
    assert.equal(result.attempts[0].why, 'no file changed');
    assert.equal(calls.length, 0);
  });
  // The same output on a step without evidence keeps today's rule.
  await withEvidence('bs-ev-text-none-', {
    action: reportStep(undefined),
    watches: [answer('ENOENT: no such file or directory\n', textFailure)],
    plain: true,
    maxMechanicalRetries: 0,
  }, ({ result }) => {
    assert.equal(result.failureKind, 'semantic');
    assert.equal(Object.hasOwn(result.attempts[0], 'evidenceResults'), false);
    assert.equal(Object.hasOwn(result.attempts[0], 'notes'), false);
  });
});

test('evidence: the retry continues the worker conversation', async () => {
  const seen = [];
  const pool = connector('pool-a', { conversation: { newArgs: ['--session', '{sessionId}'], resumeArgs: ['--resume', '{sessionId}'] } });
  const talk = (text) => ({ paths: p, opts }) => { seen.push(opts.conversation); writeFileSync(p.outFile, text); return good; };
  await withEvidence('bs-ev-session-', {
    action: reportStep([failsUntilFixed]),
    watches: [talk('broken\n'), talk('fixed\n')],
    plain: true,
    pools: [pool],
  }, ({ result }) => {
    assert.equal(result.ok, true);
    assert.equal(result.attempts[1].continued, true);
    assert.deepEqual(seen, [{ sessionId: 'session-fixed', resume: false }, { sessionId: 'session-fixed', resume: true }]);
  });
});

test('evidence: finishedAt is the worker end, and the diff file exists when the checks start (E4, E17)', async () => {
  const seen = [];
  const runner = async (items, opts) => {
    seen.push({ at: opts.now(), diffExists: existsSync(join(dirname(opts.logFileFor(1)), 'diff-write-work-attempt-1.txt')), cwd: opts.cwd, env: opts.env });
    return passedRunner()(items, opts);
  };
  await withEvidence('bs-ev-timing-', {
    action: produceFiles({ evidence: [{ type: 'command', cmd: 'true' }] }),
    watches: (dir) => [({ paths: p }) => { writeFileSync(join(dir, 'owned.txt'), 'work\n'); writeFileSync(p.outFile, 'done\n'); return good; }],
    dependencies: { runStepEvidence: runner },
  }, ({ result, core, repo, home }) => {
    assert.equal(result.ok, true);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].diffExists, true);
    assert.ok(Date.parse(result.attempts[0].finishedAt) < seen[0].at, 'finishedAt is taken before the runner starts');
    assert.equal(core.decisionLog.at(-1).ts, result.attempts[0].finishedAt);
    assert.equal(seen[0].cwd, realpathSync(repo));
    assert.equal(seen[0].env.BULLSWARM_EVIDENCE, '1');
    assert.equal(seen[0].env.BULLSWARM_STEP_ID, 'write-work');
    assert.equal(seen[0].env.BULLSWARM_RUN_DIR, home);
    assert.equal(seen[0].env.BULLSWARM_STEP_OUTPUT, join(home, 'out-write-work-attempt-1.md'));
  });
});

test('evidence: a stop during a check records it stopped and cancelled, never failed or retried', { timeout: 30_000 }, async () => {
  let stop = false;
  await withEvidence('bs-ev-cancel-', {
    action: reportStep([{ type: 'command', cmd: 'sleep 20' }, { type: 'command', cmd: 'true' }]),
    watches: [answer('done\n')],
    plain: true,
    shouldCancel: () => stop,
    onEvidence: (event) => { if (event.stage === 'started' && event.index === 1) setTimeout(() => { stop = true; }, 300); },
  }, ({ result }) => {
    assert.equal(result.status, 'cancelled');
    assert.equal(result.failureKind, 'cancelled');
    assert.equal(result.attempts.length, 1);
    const [attempt] = result.attempts;
    assert.equal(attempt.status, 'cancelled');
    assert.equal(attempt.why, 'evidence stopped');
    assert.equal(attempt.willRetry, false);
    assert.deepEqual(attempt.evidenceResults.map((item) => [item.status, item.why]), [['not-run', 'stopped'], ['not-run', 'stopped']]);
  });
});

test('evidence: a check that aborts on its own is a failed check, never a stop (E16)', { timeout: 30_000 }, async () => {
  await withEvidence('bs-ev-abort-', {
    action: reportStep([{ type: 'command', cmd: `exec "${process.execPath}" -e "process.abort()"` }]),
    watches: [answer('done\n')],
    plain: true,
    shouldCancel: () => false,
    maxMechanicalRetries: 0,
  }, ({ result }) => {
    assert.equal(result.failureKind, 'failed-evidence');
    const [attempt] = result.attempts;
    assert.equal(attempt.status, 'failed');
    assert.equal(attempt.evidenceResults[0].status, 'failed');
    assert.equal(attempt.evidenceResults[0].signal, 'SIGABRT');
    assert.match(attempt.why, /→ killed by SIGABRT/);
  });
});

test('evidence scope: a restricted step fails a check that edits its owned file', async () => {
  await withEvidence('bs-ev-restricted-', {
    action: produceFiles({ evidence: [{ type: 'command', cmd: 'echo more >> owned.txt' }, { type: 'command', cmd: 'true' }] }),
    watches: (dir) => [({ paths: p }) => { writeFileSync(join(dir, 'owned.txt'), 'work\n'); writeFileSync(p.outFile, 'done\n'); return good; }],
    maxMechanicalRetries: 0,
  }, ({ result }) => {
    assert.equal(result.failureKind, 'failed-evidence');
    const items = result.attempts[0].evidenceResults;
    assert.equal(items[0].status, 'failed');
    assert.deepEqual(items[0].changed, ['owned.txt']);
    assert.deepEqual([items[1].status, items[1].why], ['not-run', 'not run: an earlier item changed the deliverable']);
    assert.equal(result.attempts[0].why, 'echo more >> owned.txt → changed the deliverable: owned.txt');
  });
});

test('evidence scope: an unrestricted writer reports untracked by-products and fails an edit to a tracked file', async () => {
  await withEvidence('bs-ev-unrestricted-', {
    action: { id: 'whole', role: 'produce', lane: 'build', effort: 'medium', deliverable: { type: 'files' },
      evidence: [{ type: 'command', cmd: 'echo "<x/>" > junit.xml' }, { type: 'command', cmd: 'echo more >> other.txt' }] },
    prepare: (dir) => {
      writeFileSync(join(dir, 'other.txt'), 'tracked\n');
      execFileSync('git', ['-C', dir, 'add', 'other.txt']);
      execFileSync('git', ['-C', dir, 'commit', '-qm', 'other']);
    },
    watches: (dir) => [({ paths: p }) => { writeFileSync(join(dir, 'owned.txt'), 'work\n'); writeFileSync(p.outFile, 'done\n'); return good; }],
    maxMechanicalRetries: 0,
  }, ({ result, repo }) => {
    const items = result.attempts[0].evidenceResults;
    assert.deepEqual([items[0].status, items[0].touched], ['passed', ['junit.xml']]);
    assert.deepEqual([items[1].status, items[1].changed], ['failed', ['other.txt']]);
    assert.equal(result.failureKind, 'failed-evidence');
    assert.ok(existsSync(join(repo, 'junit.xml')), 'nothing is removed in a shared workspace');
  });
});

test('evidence scope: an analyze step only guards its own output, and a commit is a fact', async () => {
  await withEvidence('bs-ev-other-', {
    action: reportStep([
      { type: 'command', cmd: 'echo more >> owned.txt' },
      { type: 'command', cmd: 'git commit -q --allow-empty -m sibling' },
    ]),
    watches: [answer('done\n')],
  }, ({ result }) => {
    assert.equal(result.ok, true);
    const items = result.attempts[0].evidenceResults;
    assert.equal(items[0].status, 'passed');
    assert.equal(Object.hasOwn(items[0], 'changed'), false);
    assert.equal(items[1].status, 'passed');
    assert.equal(items[1].headMoved, true);
  });
});

test('evidence scope: a private copy removes what a passing check created, and fails an edit to a tracked file', async () => {
  await withEvidence('bs-ev-private-', {
    action: produceFiles({ evidence: [{ type: 'command', cmd: 'mkdir -p test-results && echo "<x/>" > test-results/junit.xml' }] }),
    privateWorkspace: true,
    watches: (dir) => [({ paths: p }) => { writeFileSync(join(dir, 'owned.txt'), 'work\n'); writeFileSync(p.outFile, 'done\n'); return good; }],
  }, ({ result, repo }) => {
    assert.equal(result.ok, true);
    assert.deepEqual(result.attempts[0].evidenceResults[0].touched, ['test-results/junit.xml']);
    assert.equal(existsSync(join(repo, 'test-results', 'junit.xml')), false);
    assert.equal(existsSync(join(repo, 'test-results')), false, 'the emptied folder goes too');
  });
  await withEvidence('bs-ev-private-tracked-', {
    action: produceFiles({ evidence: [{ type: 'command', cmd: 'echo more >> other.txt' }] }),
    privateWorkspace: true,
    prepare: (dir) => {
      writeFileSync(join(dir, 'other.txt'), 'tracked\n');
      execFileSync('git', ['-C', dir, 'add', 'other.txt']);
      execFileSync('git', ['-C', dir, 'commit', '-qm', 'other']);
    },
    watches: (dir) => [({ paths: p }) => { writeFileSync(join(dir, 'owned.txt'), 'work\n'); writeFileSync(p.outFile, 'done\n'); return good; }],
    maxMechanicalRetries: 0,
  }, ({ result }) => {
    assert.equal(result.failureKind, 'failed-evidence');
    assert.deepEqual(result.attempts[0].evidenceResults[0].changed, ['other.txt']);
  });
});

test('evidence: a private copy outside git removes the files a check created', async () => {
  await withEvidence('bs-ev-private-plain-', {
    action: produceFiles({ evidence: [{ type: 'command', cmd: 'echo x > by-product.log' }] }),
    privateWorkspace: true,
    plain: true,
    prepare: (dir) => writeFileSync(join(dir, 'owned.txt'), 'base\n'),
    watches: (dir) => [({ paths: p }) => { writeFileSync(join(dir, 'owned.txt'), 'work\n'); writeFileSync(p.outFile, 'done\n'); return good; }],
  }, ({ result, repo }) => {
    assert.equal(result.ok, true);
    assert.deepEqual(result.attempts[0].evidenceResults[0].touched, ['by-product.log']);
    assert.equal(existsSync(join(repo, 'by-product.log')), false);
    assert.equal(readFileSync(join(repo, 'owned.txt'), 'utf8'), 'work\n');
  });
});

test('evidence: a private copy puts back a pre-existing untracked file a check rewrote or deleted, and names one it could not', async () => {
  const kept = { 'tsconfig.tsbuildinfo': '{"v":1}\n', 'junit.xml': '<old/>\n' };
  await withEvidence('bs-ev-private-restore-', {
    action: produceFiles({ evidence: [{ type: 'command', cmd: 'echo \'{"v":2}\' > tsconfig.tsbuildinfo && rm junit.xml' }] }),
    privateWorkspace: true,
    prepare: (dir) => { for (const [name, text] of Object.entries(kept)) writeFileSync(join(dir, name), text); },
    watches: (dir) => [({ paths: p }) => { writeFileSync(join(dir, 'owned.txt'), 'work\n'); writeFileSync(p.outFile, 'done\n'); return good; }],
  }, ({ result, repo }) => {
    assert.equal(result.ok, true);
    const [attempt] = result.attempts;
    assert.deepEqual(attempt.evidenceResults[0].touched, ['junit.xml', 'tsconfig.tsbuildinfo']);
    for (const [name, text] of Object.entries(kept)) assert.equal(readFileSync(join(repo, name), 'utf8'), text, name);
    assert.equal(Object.hasOwn(result, 'checkByProducts'), false, 'everything was put back');
    assert.equal(Object.hasOwn(attempt, 'notes'), false);
  });
  // Past the kept-bytes bound the file cannot be put back: dispatch names it
  // as a check by-product for the ownership gate instead of leaving it to
  // read as the worker's edit.
  await withEvidence('bs-ev-private-unrestored-', {
    action: produceFiles({ evidence: [{ type: 'command', cmd: 'echo \'{"v":2}\' > tsconfig.tsbuildinfo' }] }),
    privateWorkspace: true,
    prepare: (dir) => writeFileSync(join(dir, 'tsconfig.tsbuildinfo'), '{"v":1}\n'),
    watches: (dir) => [({ paths: p }) => { writeFileSync(join(dir, 'owned.txt'), 'work\n'); writeFileSync(p.outFile, 'done\n'); return good; }],
    dependencies: { runStepEvidence: (items, opts) => runStepEvidence(items, { ...opts, keptBytes: 2 }) },
  }, ({ result, repo }) => {
    assert.equal(result.ok, true);
    assert.deepEqual(result.checkByProducts, ['tsconfig.tsbuildinfo']);
    assert.equal(readFileSync(join(repo, 'tsconfig.tsbuildinfo'), 'utf8'), '{"v":2}\n');
    const [attempt] = result.attempts;
    assert.deepEqual(attempt.notes.map((note) => [note.kind, note.text]), [
      ['check-by-product', 'check by-product not restored: tsconfig.tsbuildinfo'],
    ]);
  });
});

// An isolated program run whose one check rewrites a pre-existing untracked
// tsconfig.tsbuildinfo in the step's private copy. `keptBytes` is passed to
// the runner, so a small bound leaves the file impossible to put back.
async function isolatedByProductRun(prefix, { keptBytes } = {}, check) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  try {
    const repo = gitWorkspace(root);
    const home = join(root, 'home');
    mkdirSync(home);
    writeFileSync(join(repo, 'tsconfig.tsbuildinfo'), '{"v":1}\n');
    const goalDocument = createV2GoalDocument({
      goal: 'Deliver write.txt', cwd: repo,
      requirements: [{ id: 'deliver', text: 'Deliver write.txt and check it.' }],
      settings: { executionMode: 'program', workspaceMode: 'isolated', scout: false, plannerMode: 'caller', concurrency: 1 },
    });
    const pool = {
      ...connector('pool-a'),
      strategyAssignments: Object.fromEntries(['low', 'medium', 'high'].map((tier) => [tier, { pool: 'pool-a', model: 'gpt-5.6-luna' }])),
    };
    const core = { config: { depthLimit: 2 }, pools: {}, incumbents: {}, decisionLog: [] };
    const run = await runV2AutonomousWorkflow({
      bullswarmDir: home, goalDocument, pools: [], runId: 'wf-acme-abc123', parentEnv: {},
      initialPlannerResponse: {
        schemaVersion: 'bullswarm.workflow.planner-response.v2', kind: 'program', summary: 'Write and check.',
        program: {
          schemaVersion: 'bullswarm.workflow.program.v2',
          actions: [{
            id: 'write', purpose: 'Deliver write.txt', dependsOn: [], affects: ['deliver'], ownedFiles: ['write.txt'],
            prompt: 'Write write.txt.', lane: 'build', effort: 'low', evidenceFor: [], inputs: [], produces: [],
            evidence: [{ type: 'command', cmd: 'test -s write.txt && echo \'{"v":2}\' > tsconfig.tsbuildinfo' }],
          }],
        },
      },
      dependencies: { savedRunTwin: true,
        refreshPools: async () => null,
        dispatchV2Action: (options) => dispatchV2Action({
          ...options, pools: [pool],
          dependencies: {
            watchOnce: async (_pool, _task, targetDir, files) => {
              writeFileSync(join(targetDir, 'write.txt'), 'ok\n');
              writeFileSync(files.outFile, 'done\n');
              return good;
            },
            ...(keptBytes != null ? { runStepEvidence: (items, opts) => runStepEvidence(items, { ...opts, keptBytes }) } : {}),
            loadState: () => structuredClone(core),
            saveState: (_dir, next) => Object.assign(core, structuredClone(next)),
            now: () => Date.now(),
            uuid: () => 'session-fixed',
          },
        }),
      },
    });
    await check({ run, repo });
  } finally { removeSettled(root); }
}

test('evidence (runtime): an isolated run whose check rewrites a pre-existing untracked tsconfig.tsbuildinfo succeeds and merges the work back', async () => {
  await isolatedByProductRun('bs-ev-iso-restore-', {}, ({ run, repo }) => {
    const [step] = run.state.actions;
    assert.equal(step.status, 'succeeded', JSON.stringify(step.lastFailure));
    const [item] = run.state.attempts.at(-1).evidenceResults;
    assert.equal(item.status, 'passed');
    assert.deepEqual(item.touched, ['tsconfig.tsbuildinfo']);
    assert.equal(readFileSync(join(repo, 'write.txt'), 'utf8'), 'ok\n');
    assert.equal(readFileSync(join(repo, 'tsconfig.tsbuildinfo'), 'utf8'), '{"v":1}\n');
  });
});

test('evidence (runtime): a check by-product that cannot be put back never fails the ownership gate and never merges back', async () => {
  await isolatedByProductRun('bs-ev-iso-unrestored-', { keptBytes: 2 }, ({ run, repo }) => {
    const [step] = run.state.actions;
    assert.equal(step.status, 'succeeded', JSON.stringify(step.lastFailure));
    const attempt = run.state.attempts.at(-1);
    assert.deepEqual(attempt.notes.map((note) => [note.kind, note.text]), [
      ['check-by-product', 'check by-product not restored: tsconfig.tsbuildinfo'],
    ]);
    assert.equal(readFileSync(join(repo, 'write.txt'), 'utf8'), 'ok\n');
    assert.equal(readFileSync(join(repo, 'tsconfig.tsbuildinfo'), 'utf8'), '{"v":1}\n', 'the by-product stays in the copy');
  });
});

test('evidence: the durable handoff carries evidenceResults only when the attempt ran checks', () => {
  const seen = [];
  const format = (facts) => { seen.push(facts); return 'block'; };
  const attempt = { id: 'ev-report-1', pool: 'pool-a', failureKind: 'failed-evidence', why: 'false → exit 1' };
  durableAttemptHandoff(attempt, null, format);
  durableAttemptHandoff({ ...attempt, evidenceResults: [{ type: 'command', cmd: 'false', timeoutSec: 120, status: 'failed', exit: 1, durationMs: 3, tail: '', why: 'exit 1' }] }, null, format);
  assert.equal(Object.hasOwn(seen[0], 'evidenceResults'), false);
  assert.equal(seen[1].evidenceResults[0].why, 'exit 1');
});

test('evidence scope: a workspace in a repository subfolder uses workspace-relative paths', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bs-ev-subfolder-'));
  const repo = gitWorkspace(root);
  const workspace = join(repo, 'app');
  mkdirSync(workspace);
  writeFileSync(join(workspace, 'tracked.txt'), 'base\n');
  execFileSync('git', ['-C', repo, 'add', 'app/tracked.txt']);
  execFileSync('git', ['-C', repo, 'commit', '-qm', 'app']);
  const home = join(root, 'home');
  mkdirSync(home);
  try {
    const h = harness([({ paths: p }) => { writeFileSync(join(workspace, 'tracked.txt'), 'work\n'); writeFileSync(p.outFile, 'done\n'); return good; }]);
    const result = await dispatchV2Action({
      action: { id: 'app-work', role: 'produce', lane: 'build', effort: 'medium', deliverable: { type: 'files' },
        evidence: [
          { type: 'command', cmd: 'echo x > report.xml && echo y >> ../owned.txt' },
          { type: 'command', cmd: 'echo more >> tracked.txt' },
        ] },
      taskText: 'work in app', targetDir: workspace,
      paths: (ordinal) => ({ taskFile: join(home, `task-app-work-attempt-${ordinal}.md`), outFile: join(home, `out-app-work-attempt-${ordinal}.md`) }),
      pools: [connector('sample-pool')], bullswarmDir: home, dependencies: h.dependencies, maxMechanicalRetries: 0,
    });
    const items = result.attempts[0].evidenceResults;
    assert.deepEqual([items[0].status, items[0].touched], ['passed', ['report.xml']], 'a file outside the workspace is not its deliverable');
    assert.deepEqual([items[1].status, items[1].changed], ['failed', ['tracked.txt']]);
    assert.equal(result.failureKind, 'failed-evidence');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('evidence scope: a workspace its repository ignores only guards the declared paths and the output', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bs-ev-ignored-dir-'));
  const repo = gitWorkspace(root);
  writeFileSync(join(repo, '.gitignore'), 'scratch/\n');
  const workspace = join(repo, 'scratch');
  mkdirSync(workspace);
  writeFileSync(join(workspace, 'notes.txt'), 'base\n');
  const home = join(root, 'home');
  mkdirSync(home);
  try {
    const h = harness([({ paths: p }) => { writeFileSync(join(workspace, 'notes.txt'), 'work\n'); writeFileSync(p.outFile, 'done\n'); return good; }]);
    const result = await dispatchV2Action({
      action: { id: 'scratch', role: 'produce', lane: 'build', effort: 'medium', deliverable: { type: 'files' },
        evidence: [{ type: 'command', cmd: 'echo more >> notes.txt' }] },
      taskText: 'work in scratch', targetDir: workspace,
      paths: (ordinal) => ({ taskFile: join(home, `task-scratch-attempt-${ordinal}.md`), outFile: join(home, `out-scratch-attempt-${ordinal}.md`) }),
      pools: [connector('sample-pool')], bullswarmDir: home, dependencies: h.dependencies,
    });
    assert.equal(result.ok, true);
    const [item] = result.attempts[0].evidenceResults;
    assert.equal(item.status, 'passed');
    assert.equal(Object.hasOwn(item, 'touched'), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('evidence: a schema the worker edited is recorded as schemaChanged (E26)', async () => {
  await withEvidence('bs-ev-schema-changed-', {
    action: reportStep([{ type: 'schema', file: 'data.json', schema: 'schema.json' }]),
    plain: true,
    prepare: (dir) => {
      writeFileSync(join(dir, 'schema.json'), '{"type":"object","required":["b"]}\n');
      writeFileSync(join(dir, 'data.json'), '{"a":1}\n');
    },
    watches: (dir) => [({ paths: p }) => {
      writeFileSync(join(dir, 'schema.json'), '{"type":"object"}\n');
      writeFileSync(p.outFile, 'done\n');
      return good;
    }],
  }, ({ result }) => {
    assert.equal(result.ok, true);
    const [item] = result.attempts[0].evidenceResults;
    assert.equal(item.status, 'passed');
    assert.equal(item.schemaChanged, true);
  });
});

test('evidence: log files carry the run-wide attempt number from the task file, so a resumed step never overwrites earlier logs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bs-ev-lognames-'));
  const home = join(root, 'home');
  mkdirSync(home);
  const workspace = join(root, 'plain');
  mkdirSync(workspace);
  try {
    // The runtime's third attempt of this step is this dispatch's first.
    const runWide = (ordinal) => ({ taskFile: join(home, `task-ev-report-attempt-${ordinal + 2}.md`), outFile: join(home, `out-ev-report-attempt-${ordinal + 2}.md`) });
    const h = harness([answer('broken\n'), answer('fixed\n')]);
    const result = await dispatchV2Action({
      action: reportStep([failsUntilFixed]), taskText: 'resume the step', targetDir: workspace, paths: runWide,
      pools: [connector('sample-pool')], bullswarmDir: home, dependencies: h.dependencies,
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.attempts.map((attempt) => attempt.evidenceResults[0].log), [
      join(home, 'evidence-ev-report-attempt-3-1.log'),
      join(home, 'evidence-ev-report-attempt-4-1.log'),
    ]);
    assert.match(readFileSync(join(home, 'evidence-ev-report-attempt-3-1.log'), 'utf8'), /first run: marker missing/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// --- the failure rule (§2.1): one rule for every dispatch --------------------

const processFail = (why = 'worker exited 1') => ({ ok: false, failureKind: 'process', why, meta: { exitCode: 1, wallSec: 1 } });
const conversational = (name, extra = {}) => connector(name, {
  conversation: { newArgs: ['--session', '{sessionId}'], resumeArgs: ['--resume', '{sessionId}'] }, ...extra,
});
const freePool = (name) => connector(name, {
  model: 'provider/union-free',
  modelProfiles: [{ match: 'union-free', free: true }],
  strategyAssignments: { low: { pool: name, model: 'provider/union-free' } },
});
const stall = { ok: false, failureKind: 'stalled', why: 'stalled: no output', meta: { exitCode: null, wallSec: 2 } };

// A clock the dispatcher's sleeps advance, so a wait of hours takes no time.
function fakeClock(start = Date.parse('2026-08-31T01:00:00Z')) {
  const clock = { t: start, slept: [] };
  clock.now = () => (clock.t += 1);
  clock.sleep = async (ms) => { clock.slept.push(ms); clock.t += ms; };
  return clock;
}

// One dispatch of the plain `action` with its seams recorded.
async function ruleDispatch(verdicts, { dependencies: extra = {}, ...opts } = {}) {
  const h = harness(verdicts);
  const inner = h.dependencies.watchOnce;
  const tasks = [];
  const lifecycle = [];
  const facts = [];
  const result = await dispatchV2Action({
    action, taskText: 'do it', targetDir: '/tmp', paths,
    pools: [connector('luna-1'), connector('luna-2')],
    bullswarmDir: '/tmp/bs',
    onAttempt: (stage, record) => lifecycle.push({ stage, record }),
    handoffBlock: (value) => { facts.push(value); return handoffBlock(value); },
    ...opts,
    dependencies: {
      ...h.dependencies,
      watchOnce: async (c, task, dir, p, o) => { tasks.push(task); return inner(c, task, dir, p, o); },
      ...extra,
    },
  });
  return { result, tasks, lifecycle, facts, core: h.core };
}

const pickedPools = (result) => result.attempts.map((attempt) => attempt.pool);
const retryFacts = (result) => result.attempts.map((attempt) => attempt.retryOf ?? null);

test('failure rule: a process failure with 3 eligible pools is retried once on another pool, then the caller', async () => {
  const { result, lifecycle } = await ruleDispatch([processFail(), processFail(), processFail()], {
    pools: [connector('luna-1'), connector('luna-2'), connector('luna-3')],
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'failed');
  assert.equal(result.failureKind, 'process');
  assert.equal(result.attempts.length, 2, 'no fall-through to the third pool (D10)');
  assert.notEqual(result.attempts[0].pool, result.attempts[1].pool);
  assert.deepEqual(result.attempts[1].retryOf, { attempt: 'do-work-1', how: 'other-pool' });
  assert.equal(Object.hasOwn(result.attempts[0], 'retryOf'), false, 'the failed attempt carries no retry fact');
  assert.deepEqual(result.attempts.map((attempt) => [attempt.status, attempt.willRetry]), [['failed', true], ['failed', false]]);
  // The fact is on the record before onAttempt('started') (D3).
  const started = lifecycle.filter((entry) => entry.stage === 'started').map((entry) => entry.record);
  assert.equal(Object.hasOwn(started[0], 'retryOf'), false);
  assert.deepEqual(started[1].retryOf, { attempt: 'do-work-1', how: 'other-pool' });
  const finished = lifecycle.filter((entry) => entry.stage === 'finished').map((entry) => entry.record);
  assert.equal(Object.hasOwn(finished[0], 'retryOf'), false);
});

test('failure rule: the only candidate gets a same-pool retry, and auth never reuses its pool', async () => {
  const same = await ruleDispatch([processFail(), good], { pools: [connector('luna-1')] });
  assert.equal(same.result.ok, true);
  assert.deepEqual(pickedPools(same.result), ['luna-1', 'luna-1']);
  assert.deepEqual(same.result.attempts[1].retryOf, { attempt: 'do-work-1', how: 'same-pool' });

  const auth = { ok: false, failureKind: 'auth', why: 'auth expired', meta: { exitCode: 1 } };
  const alone = await ruleDispatch([auth, good], { pools: [connector('luna-1')] });
  assert.equal(alone.result.failureKind, 'auth');
  assert.deepEqual(pickedPools(alone.result), ['luna-1']);
  assert.equal(alone.result.attempts[0].willRetry, false);
  const moved = await ruleDispatch([auth, good], { pools: [connector('luna-1'), connector('luna-2')], preferredPool: 'luna-1' });
  assert.equal(moved.result.ok, true);
  assert.deepEqual(pickedPools(moved.result), ['luna-1', 'luna-2']);
  assert.deepEqual(moved.result.attempts[1].retryOf, { attempt: 'do-work-1', how: 'other-pool' });
});

test('failure rule: a sign-in failure moves the step to an independent pool, never a sibling on the same credential, and stores nothing', async () => {
  // relay-a and relay-b are two names for one upstream credential; indie is
  // its own. Left to itself the router would take relay-b next (its pace is
  // the higher), so only the step's own dead-credential skip keeps it out.
  const trio = () => [
    connector('relay-a', { credentialGroup: RELAY_GROUP }),
    connector('relay-b', { credentialGroup: RELAY_GROUP, pace: 90 }),
    connector('indie', { pace: -90 }),
  ];
  assert.equal(pickPool('build', trio().slice(1), { effortTier: 'low' }).pick.pool, 'relay-b');
  const signIn = { ok: false, failureKind: 'auth', why: 'upstream auth failure: "auth_unavailable"', meta: { exitCode: 1, wallSec: 0.2 } };
  const refreshCalls = [];
  const { result, core } = await ruleDispatch([signIn, good], {
    pools: trio(),
    preferredPool: 'relay-a',
    // Every refresh hands back all three pools, the sibling included.
    refreshPools: async (opts) => { refreshCalls.push(opts); return trio(); },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(pickedPools(result), ['relay-a', 'indie']);
  assert.equal(result.attempts[0].failureKind, 'auth');
  assert.deepEqual(result.attempts[1].retryOf, { attempt: 'do-work-1', how: 'other-pool' });
  assert.ok(refreshCalls.length >= 2, 'the second pick read the refreshed list');
  assert.deepEqual(core.pools, {}, 'nothing is written to shared state');
  assert.equal(core.decisionLog.length, 2);
});

// Claude accounts as separate pools (no shared credential), and a different
// vendor whose pace is the best. The families mirror the claude-code connector.
const CLAUDE_FAMILIES = [
  { family: 'opus', match: '^claude-opus-[0-9]', tier: 'high', qualityRank: 5 },
  { family: 'sonnet', match: '^claude-sonnet-[0-9]', tier: 'medium', qualityRank: 4 },
];
const claudePool = (name, model, extra = {}) => connector(name, {
  modelFamilies: CLAUDE_FAMILIES, strategyAssignments: { low: { pool: name, model } }, ...extra,
});
const grokPool = (extra = {}) => connector('grok', {
  strategyAssignments: { low: { pool: 'grok', model: 'grok-5' } }, pace: 90, ...extra,
});
const signInFailure = { ok: false, failureKind: 'auth', why: 'OAuth session expired', meta: { exitCode: 1, wallSec: 0.2 } };

test('failure rule: after a sign-in failure the retry takes another pool on the same model before another vendor', async () => {
  const pools = () => [
    claudePool('claude-code', 'claude-opus-5-5'),
    claudePool('claude-code:kestrel', 'claude-opus-5-5', { pace: -40 }),
    claudePool('claude-code:wren', 'claude-sonnet-5', { pace: 50 }),
    grokPool(),
  ];
  // Left to pace alone, the retry would go to grok.
  assert.equal(pickPool('build', pools().slice(1), { effortTier: 'low' }).pick.pool, 'grok');
  const { result, core } = await ruleDispatch([signInFailure, good], {
    pools: pools(), preferredPool: 'claude-code', refreshPools: async () => pools(),
  });
  assert.equal(result.ok, true);
  assert.deepEqual(pickedPools(result), ['claude-code', 'claude-code:kestrel']);
  assert.equal(result.attempts[1].model, 'claude-opus-5-5');
  assert.match(result.attempts[1].routeWhy, /retry kept to pools running the same model as the failed attempt \(claude-opus-5-5\)/);
  assert.deepEqual(core.pools, {}, 'the preference is not stored');
});

test('failure rule: with no other pool on the same model the retry takes the same model family, then any pool', async () => {
  const family = () => [
    claudePool('claude-code', 'claude-opus-5-5'),
    claudePool('claude-code:kestrel', 'claude-opus-5', { pace: -40 }),
    claudePool('claude-code:wren', 'claude-sonnet-5', { pace: 50 }),
    grokPool(),
  ];
  const first = await ruleDispatch([signInFailure, good], {
    pools: family(), preferredPool: 'claude-code', refreshPools: async () => family(),
  });
  assert.deepEqual(pickedPools(first.result), ['claude-code', 'claude-code:kestrel']);
  assert.match(first.result.attempts[1].routeWhy, /the same model family as the failed attempt/);
  // Nothing of the same family left: pace alone picks among the rest.
  const rest = () => [
    claudePool('claude-code', 'claude-opus-5-5'),
    claudePool('claude-code:wren', 'claude-sonnet-5', { pace: 50 }),
    grokPool(),
  ];
  const second = await ruleDispatch([signInFailure, good], {
    pools: rest(), preferredPool: 'claude-code', refreshPools: async () => rest(),
  });
  assert.deepEqual(pickedPools(second.result), ['claude-code', 'grok']);
  assert.doesNotMatch(second.result.attempts[1].routeWhy, /retry kept to/);
});

test('failure rule: the router\'s 5-hour wall and near-limit order come before the retry\'s same-model preference', async () => {
  // claude-code:kestrel runs the failed model but is near its 5-hour limit,
  // then forecast past its 5-hour wall; grok is behind pace. The router over
  // the whole list puts kestrel last, so the retry does too. (The forecast
  // comes from the meters; the router is handed it here.)
  const forecastPastWall = (lane, list, options) => pickPool(lane, list.map((pool) => (pool.name === 'claude-code:kestrel'
    ? { ...pool, fiveHourUsedPct: 90, projectedFiveHourPct: 130 } : pool)), options);
  for (const [extra, dependencies] of [[{ fiveHourUsedPct: 90 }, {}], [{}, { pickPool: forecastPastWall }]]) {
    const pools = () => [
      claudePool('claude-code', 'claude-opus-5-5'),
      claudePool('claude-code:kestrel', 'claude-opus-5-5', { pace: 50, ...extra }),
      grokPool({ pace: 10 }),
    ];
    const whole = (dependencies.pickPool ?? pickPool)('build', pools().slice(1), { effortTier: 'low' });
    assert.equal(whole.pick.pool, 'grok', JSON.stringify(extra));
    const { result } = await ruleDispatch([signInFailure, good], {
      pools: pools(), preferredPool: 'claude-code', refreshPools: async () => pools(), dependencies,
    });
    assert.deepEqual(pickedPools(result), ['claude-code', 'grok'], JSON.stringify(result.attempts[1].routeCandidates));
    assert.doesNotMatch(result.attempts[1].routeWhy, /retry kept to/);
  }
  // With every same-model pool within its limits the preference still holds.
  const healthy = () => [
    claudePool('claude-code', 'claude-opus-5-5'),
    claudePool('claude-code:kestrel', 'claude-opus-5-5', { pace: 50, fiveHourUsedPct: 10 }),
    grokPool({ pace: 60 }),
  ];
  const { result } = await ruleDispatch([signInFailure, good], {
    pools: healthy(), preferredPool: 'claude-code', refreshPools: async () => healthy(),
  });
  assert.deepEqual(pickedPools(result), ['claude-code', 'claude-code:kestrel']);
});

test('retryPoolTiers orders same model, then same family, then the rest', () => {
  const failed = claudePool('claude-code', 'claude-opus-5-5');
  const list = [
    grokPool(),
    claudePool('a', 'claude-opus-5-5[1m]'),
    claudePool('b', 'claude-opus-5'),
    claudePool('c', 'claude-sonnet-5'),
  ];
  const tiers = retryPoolTiers(list, { pool: failed, model: 'claude-opus-5-5' }, 'low');
  assert.deepEqual(tiers.map((tier) => [tier.match, tier.pools.map((pool) => pool.name)]), [
    ['model', ['a']], ['family', ['b']], ['any', ['grok', 'c']],
  ]);
  // A null recorded model still uses the model this pool would run for the
  // tier, so the order stays the known-model order above. It is not one
  // 'any' tier.
  assert.deepEqual(retryPoolTiers(list, { pool: failed, model: null }, 'low').map((tier) => [tier.match, tier.pools.map((pool) => pool.name)]), [
    ['model', ['a']], ['family', ['b']], ['any', ['grok', 'c']],
  ]);
});

test('retryTierNote says the model was inferred only when the failed attempt recorded none', () => {
  const failed = claudePool('claude-code', 'claude-sonnet-5');
  const model = { match: 'model', failedModel: 'claude-sonnet-5' };
  const family = { match: 'family', failedModel: 'claude-sonnet-5' };
  assert.equal(retryTierNote(model, 'claude-sonnet-5', failed), 'pools running the same model as the failed attempt (claude-sonnet-5)');
  assert.equal(retryTierNote(family, 'claude-sonnet-5', failed), 'pools running the same model family as the failed attempt (claude-sonnet-5)');
  assert.equal(retryTierNote(model, null, failed), 'pools running the model the failed pool would run (claude-sonnet-5); the attempt recorded none');
  assert.equal(retryTierNote(family, null, failed), 'pools running the model family the failed pool would run (claude-sonnet-5); the attempt recorded none');
  assert.equal(retryTierNote(model, 'provider-default', failed), 'pools running the model the failed pool would run (claude-sonnet-5); the attempt recorded none');
});

test('retryPoolTiers: a failure that names a model never yields a provider tier', () => {
  const failed = claudePool('claude-code', 'claude-opus-5-5');
  // The failure names sonnet; a same-provider pool runs opus (other family).
  const list = [grokPool(), claudePool('claude-code:b', 'claude-opus-5-5')];
  const tiers = retryPoolTiers(list, { pool: failed, model: 'claude-sonnet-5' }, 'low');
  assert.ok(!tiers.some((tier) => tier.match === 'provider'), JSON.stringify(tiers.map((tier) => [tier.match, tier.pools.map((pool) => pool.name)])));
  assert.deepEqual(tiers.map((tier) => [tier.match, tier.pools.map((pool) => pool.name)]), [['any', ['grok', 'claude-code:b']]]);
});

test('retryPoolTiers with a null model and no tier model puts the failed pool\'s provider ahead of another vendor', () => {
  // The packaged claude-code connector names no model, and a sign-in failure
  // records none. claude-code:b runs a different model; only the shared
  // provider keeps it ahead of grok.
  const failed = connector('claude-code', { strategyAssignments: {} });
  const sibling = connector('claude-code:b', {
    modelFamilies: CLAUDE_FAMILIES,
    strategyAssignments: { low: { pool: 'claude-code:b', model: 'claude-sonnet-5' } },
    pace: -40,
  });
  const tiers = retryPoolTiers([grokPool(), sibling], { pool: failed, model: null }, 'low');
  const indexOf = (name) => tiers.findIndex((tier) => tier.pools.some((pool) => pool.name === name));
  assert.ok(indexOf('claude-code:b') >= 0 && indexOf('claude-code:b') < indexOf('grok'), JSON.stringify(tiers.map((tier) => [tier.match, tier.pools.map((pool) => pool.name)])));
  assert.notEqual(tiers[indexOf('claude-code:b')].match, 'any');
  assert.notEqual(indexOf('claude-code:b'), indexOf('grok'));
});

test('failure rule: a sign-in failure with no model retries another pool of the same provider before a faster vendor', async () => {
  const unnamed = (name, extra = {}) => connector(name, { strategyAssignments: {}, ...extra });
  const pools = () => [
    unnamed('claude-code'),
    unnamed('claude-code:b', { pace: -40 }),
    grokPool(),
  ];
  // Left to pace alone, the retry would go to grok.
  assert.equal(pickPool('build', pools().slice(1), { effortTier: 'low' }).pick.pool, 'grok');
  const { result } = await ruleDispatch([signInFailure, good], {
    pools: pools(), preferredPool: 'claude-code', refreshPools: async () => pools(),
  });
  assert.equal(result.attempts[0].model, null);
  assert.equal(result.attempts[0].failureKind, 'auth');
  assert.deepEqual(pickedPools(result), ['claude-code', 'claude-code:b']);
});

// Measured 2026-10-03..11-07: a same-pool retry after "no file changed"
// succeeded 1 time in 12, so a not-produced step goes to the caller at once.
test('failure rule: a build step whose gate reads "no file changed" is not retried; the step goes to the caller with the skip reason', async () => {
  const launch = [conversational('pool-a', { pace: 90 }), conversational('pool-b', { pace: -90 })];
  const refreshCalls = [];
  const facts = [];
  await withEvidence('bs-fr-notproduced-', {
    action: produceFiles(),
    watches: (repo) => [() => good, () => { writeFileSync(join(repo, 'owned.txt'), 'changed\n'); return good; }],
    pools: launch,
    refreshPools: async (opts) => { refreshCalls.push(opts); return launch; },
    handoffBlock: (value) => { facts.push(value); return handoffBlock(value); },
  }, ({ result, tasks }) => {
    assert.equal(result.ok, false);
    assert.equal(result.failureKind, 'not-produced');
    assert.deepEqual(pickedPools(result), ['pool-a']);
    assert.equal(tasks.length, 1);
    const [only] = result.attempts;
    assert.deepEqual([only.status, only.willRetry], ['failed', false]);
    assert.match(only.why, / · retry skipped: a step that changed no file rarely does on a rerun$/);
    assert.equal(facts.length, 0, 'no retry prompt was built');
  });
});

test('failure rule: a semantic gate retry keeps the first attempt\'s write (D19) and continues the conversation', async () => {
  const seen = [];
  const facts = [];
  await withEvidence('bs-fr-semantic-', {
    action: produceFiles(),
    watches: (repo) => [
      ({ opts }) => { seen.push(opts.conversation); writeFileSync(join(repo, 'owned.txt'), 'changed\n'); return textFailure; },
      ({ opts }) => { seen.push(opts.conversation); return good; },
    ],
    pools: [conversational('pool-a'), conversational('pool-b')],
    preferredPool: 'pool-a',
    handoffBlock: (value) => { facts.push(value); return handoffBlock(value); },
  }, ({ result }) => {
    assert.equal(result.ok, true, 'attempt 2 changed nothing, but the step wrote its path');
    assert.deepEqual(pickedPools(result), ['pool-a', 'pool-a']);
    assert.equal(result.attempts[0].failureKind, 'semantic');
    assert.deepEqual(result.attempts[1].retryOf, { attempt: 'write-work-1', how: 'same-pool' });
    assert.equal(result.attempts[1].continued, true);
    assert.deepEqual(seen, [{ sessionId: 'session-fixed', resume: false }, { sessionId: 'session-fixed', resume: true }]);
    assert.equal(facts[0].gate, true);
  });
});

test('failure rule: failed evidence gets one same-pool retry in the same conversation, with the check output attached', async () => {
  const facts = [];
  await withEvidence('bs-fr-evidence-', {
    action: reportStep([failsUntilFixed]),
    watches: [answer('broken\n'), answer('fixed\n')],
    plain: true,
    pools: [conversational('pool-a'), conversational('pool-b')],
    preferredPool: 'pool-a',
    handoffBlock: (value) => { facts.push(value); return handoffBlock(value); },
  }, ({ result, tasks }) => {
    assert.equal(result.ok, true);
    assert.deepEqual(pickedPools(result), ['pool-a', 'pool-a']);
    assert.deepEqual(result.attempts[1].retryOf, { attempt: 'ev-report-1', how: 'same-pool' });
    assert.equal(result.attempts[1].continued, true);
    assert.equal(facts[0].gate, true);
    assert.deepEqual(facts[0].evidenceResults, result.attempts[0].evidenceResults);
    assert.match(tasks[1], /Evidence Bullswarm ran after that attempt/);
    assert.match(tasks[1], /first run: marker missing/);
  });
});

test('failure rule: a process retry then failed evidence is exactly 2 attempts: the budget is shared', async () => {
  const run = (options, check) => withEvidence('bs-fr-e14-', {
    action: reportStep([failsUntilFixed]),
    watches: [processFail(), answer('broken\n'), answer('fixed\n')],
    plain: true,
    pools: [connector('pool-a'), connector('pool-b')],
    preferredPool: 'pool-a',
    ...options,
  }, check);
  await run({}, ({ result }) => {
    assert.equal(result.ok, false);
    assert.equal(result.failureKind, 'failed-evidence');
    assert.deepEqual(pickedPools(result), ['pool-a', 'pool-b']);
    assert.deepEqual(retryFacts(result), [null, { attempt: 'ev-report-1', how: 'other-pool' }]);
    assert.equal(result.attempts[1].willRetry, false);
    assert.doesNotMatch(result.attempts[1].why, /no retry/);
  });
});

test('failure rule: the schema correction spends the budget, and a second schema failure goes to the caller', async () => {
  const schema = { ok: false, why: 'invalid', failureKind: 'schema', structured: { errors: ['bad'] }, meta: { exitCode: 0 } };
  const { result, tasks } = await ruleDispatch([schema, schema, good], {
    preferredPool: 'luna-1', outputValidator: () => ({ ok: true }), correctionTask: () => 'correct it',
  });
  assert.equal(result.ok, false);
  assert.equal(result.failureKind, 'schema');
  assert.deepEqual(pickedPools(result), ['luna-1', 'luna-1'], 'no other pool is tried');
  assert.deepEqual(result.attempts[1].retryOf, { attempt: 'do-work-1', how: 'same-pool' });
  assert.match(result.attempts[1].routeWhy, /^pinned to luna-1 \(the same pool \(gate retry\)\)/);
  assert.equal(tasks[1], 'correct it');
  // With the step's retry already spent, a schema failure is not corrected.
  const spent = await ruleDispatch([schema, good], {
    preferredPool: 'luna-1', outputValidator: () => ({ ok: true }), correctionTask: () => 'correct it', retriesAlready: 1,
  });
  assert.equal(spent.result.failureKind, 'schema');
  assert.equal(spent.result.attempts.length, 1);
});

test('failure rule: a gate retry whose pool reached its window limit meanwhile runs elsewhere and records other-pool', async () => {
  const later = '2027-01-01T00:00:00Z';
  const { result, tasks, facts } = await ruleDispatch([textFailure, good], {
    preferredPool: 'luna-1',
    refreshPools: async (opts) => (opts.force
      ? [connector('luna-1', { fiveHourUsedPct: 100, fiveHourResetsAt: later }), connector('luna-2')]
      : [connector('luna-1'), connector('luna-2')]),
  });
  assert.equal(result.ok, true);
  assert.deepEqual(pickedPools(result), ['luna-1', 'luna-2']);
  assert.equal(result.attempts[0].failureKind, 'semantic');
  assert.deepEqual(result.attempts[1].retryOf, { attempt: 'do-work-1', how: 'other-pool' });
  assert.match(result.attempts[1].routeWhy, /^gate retry moved: luna-1 cannot take work now · /);
  assert.match(tasks[1], /## Prior attempt on this step/);
  assert.equal(facts[0].gate, true, 'the same handoff goes to the other pool');
});

test('failure rule: a cancel between a failure and the next start leaves no retry fact and spends nothing', async () => {
  let stop = false;
  const killed = { ok: false, why: 'worker killed', meta: { signal: 'SIGTERM', exitCode: null } };
  const { result } = await ruleDispatch([() => { stop = true; return killed; }, good], {
    shouldCancel: () => stop,
  });
  assert.equal(result.status, 'cancelled');
  assert.equal(result.attempts.length, 1);
  assert.equal(result.attempts[0].failureKind, 'interrupted');
  assert.ok(result.attempts.every((attempt) => !Object.hasOwn(attempt, 'retryOf')));
  const state = {
    actions: [{ id: 'do-work', supersededAttempts: 0 }],
    attempts: result.attempts.map((attempt) => ({ ...attempt, id: `do-work-${attempt.ordinal}`, actionId: 'do-work' })),
  };
  assert.equal(countRetries(state, 'do-work'), 0);
});

// A run killed by its own --timeout is interrupted on every pool. The week to
// 14 Nov recorded the same "timeout after 540s" as process on claude-code
// (the child exits with a code) and interrupted on grok (a signal).
const timeoutKill = (meta) => ({ ok: false, why: 'timeout after 540s', meta: { timedOut: true, wallSec: 540, ...meta } });

test('failure rule: a --timeout kill is interrupted whether the worker exits with a code or a signal', () => {
  assert.equal(classifyV2DispatchFailure(timeoutKill({ exitCode: 143, signal: null })), 'interrupted');
  assert.equal(classifyV2DispatchFailure(timeoutKill({ exitCode: 1, signal: null })), 'interrupted');
  assert.equal(classifyV2DispatchFailure(timeoutKill({ exitCode: null, signal: 'SIGTERM' })), 'interrupted');
  assert.equal(classifyV2DispatchFailure(timeoutKill({ exitCode: null, signal: null })), 'interrupted');
  // Every other kind keeps its classification.
  assert.equal(classifyV2DispatchFailure({ ok: false, why: 'worker exited 1', meta: { exitCode: 1, timedOut: false } }), 'process');
  assert.equal(classifyV2DispatchFailure({ ok: false, why: 'spawn failed: ENOENT', meta: { spawnError: 'ENOENT', exitCode: null, timedOut: false } }), 'provider');
  assert.equal(classifyV2DispatchFailure({ ok: false, why: 'workflow cancellation requested', cancelled: true, meta: { timedOut: true, exitCode: 143 } }), 'cancelled');
});

test('failure rule: a --timeout kill with a non-zero exit records interrupted in the attempt, the decision log and the result, and the retry still runs', async () => {
  const retried = await ruleDispatch([timeoutKill({ exitCode: 143, signal: null }), good]);
  assert.equal(retried.result.ok, true);
  assert.equal(retried.result.attempts[0].failureKind, 'interrupted');
  assert.equal(retried.result.attempts[0].status, 'interrupted');
  assert.equal(retried.result.attempts[0].willRetry, true, 'the one retry still runs');
  assert.equal(retried.result.attempts.length, 2);
  assert.equal(retried.core.decisionLog[0].failureKind, 'interrupted');
  assert.equal(retried.core.decisionLog[0].why, 'timeout after 540s');
  // With no retry left (--no-retry), the step fails as interrupted.
  const once = await ruleDispatch([timeoutKill({ exitCode: 1, signal: null }), good], { maxMechanicalRetries: 0 });
  assert.equal(once.result.ok, false);
  assert.equal(once.result.failureKind, 'interrupted');
  assert.equal(once.result.attempts.length, 1);
  assert.equal(once.result.attempts[0].failureKind, 'interrupted');
  assert.equal(once.result.attempts[0].willRetry, false);
  assert.equal(once.core.decisionLog[0].failureKind, 'interrupted');
});

test('failure rule: an act step is not retried once its worker started (D32), unless it never spawned', async () => {
  const act = { id: 'announce', role: 'act', lane: 'analyze', effort: 'low', deliverable: { type: 'outward' } };
  const failed = await ruleDispatch([processFail(), good], { action: act });
  assert.equal(failed.result.failureKind, 'process');
  assert.equal(failed.result.attempts.length, 1);
  assert.equal(failed.result.attempts[0].willRetry, false);
  const clock = fakeClock();
  const quota = await ruleDispatch([quotaVerdict(), good], { action: act, dependencies: { now: clock.now, sleep: clock.sleep } });
  assert.equal(quota.result.failureKind, 'quota');
  assert.equal(quota.result.attempts.length, 1, 'no move and no wait after a mid-attempt usage limit');
  assert.deepEqual(clock.slept, []);
  const spawn = { ok: false, why: 'spawn fake ENOENT', meta: { spawnError: 'ENOENT', exitCode: null } };
  const neverStarted = await ruleDispatch([spawn, good], { action: act, preferredPool: 'luna-1' });
  assert.equal(neverStarted.result.ok, true);
  assert.deepEqual(pickedPools(neverStarted.result), ['luna-1', 'luna-2']);
  assert.deepEqual(neverStarted.result.attempts[1].retryOf, { attempt: 'announce-1', how: 'other-pool' });
  await withEvidence('bs-fr-act-', {
    action: { ...act, lane: 'analyze', effort: 'medium', evidence: [{ type: 'command', cmd: 'test -f outbox.txt' }] },
    watches: [answer('posted\n'), answer('posted again\n')],
    plain: true,
  }, ({ result }) => {
    assert.equal(result.failureKind, 'failed-evidence');
    assert.equal(result.attempts.length, 1);
    assert.equal(result.attempts[0].why, 'test -f outbox.txt → exit 1 · act steps are not retried');
  });
});

// 0.38.0: no kind is exempt. A digest is an ordinary step the caller writes,
// and an outward step's no-repeat rule reads the `role: 'act'` v3 stores.
test('failure rule: a caller-written digest step is an ordinary report step, and a stored v3 outward step is never repeated', async () => {
  const [gather, digest, announce] = storedProgramV3({
    schemaVersion: 'bullswarm.workflow.program.v3',
    steps: [
      { id: 'gather', prompt: 'List the files under src.', answer: { format: 'text' } },
      { id: 'digest', prompt: 'Summarise what gather found for the next step.', dependsOn: ['gather'] },
      { id: 'announce', prompt: 'Post the summary.', dependsOn: ['digest'], deliverable: { type: 'outward' } },
    ],
  }).actions;
  assert.equal(gather.deliverable, undefined);
  assert.deepEqual([digest.kind, digest.role, digest.deliverable], [undefined, undefined, { type: 'report' }]);
  assert.deepEqual([announce.kind, announce.role], [undefined, 'act']);
  // An empty digest fails its report gate and gets the step's one retry, on
  // the same pool; the retry that writes the summary passes.
  await withEvidence('bs-fr-digest-', {
    action: digest,
    watches: [answer(''), answer('src holds two files: a.js and b.js.\n')],
    plain: true,
    pools: [connector('pool-a'), connector('pool-b')],
    preferredPool: 'pool-a',
  }, ({ result }) => {
    assert.equal(result.ok, true);
    assert.deepEqual(pickedPools(result), ['pool-a', 'pool-a']);
    assert.deepEqual([result.attempts[0].failureKind, result.attempts[0].why], ['not-produced', 'report is empty']);
    assert.deepEqual(result.attempts[1].retryOf, { attempt: 'digest-1', how: 'same-pool' });
    assert.deepEqual(result.attempts[1].deliverable, { type: 'report', gated: true, produced: true });
  });
  // A digest-kind step stored by an earlier Bullswarm has no exemption left.
  await withGate('bs-fr-digest-kind-', {
    action: { id: 'digest', kind: 'digest', lane: 'analyze', effort: 'low', ownedFiles: [], deliverable: { type: 'report' } },
    watches: [answer('')],
  }, ({ result }) => {
    assert.equal(result.failureKind, 'not-produced');
    assert.deepEqual(result.attempts[0].deliverable, { type: 'report', gated: true, produced: false });
  });
  // The outward step failed after its worker started: no second post.
  const posted = await ruleDispatch([processFail(), good], { action: announce });
  assert.equal(posted.result.failureKind, 'process');
  assert.deepEqual(posted.result.attempts.map((attempt) => [attempt.status, attempt.willRetry]), [['failed', false]]);
});

test('failure rule: a free stall spends the budget and never walks the pool list', async () => {
  const none = await ruleDispatch([stall, good], { pools: [freePool('free'), connector('paid')], maxMechanicalRetries: 0 });
  assert.equal(none.result.failureKind, 'stalled');
  assert.deepEqual(pickedPools(none.result), ['free']);
  const one = await ruleDispatch([stall, stall, good], { pools: [freePool('free'), connector('paid'), connector('paid-2')] });
  assert.equal(one.result.failureKind, 'stalled');
  assert.equal(one.result.attempts.length, 2);
  assert.equal(one.result.attempts[0].pool, 'free');
  assert.deepEqual(one.result.attempts[1].retryOf, { attempt: 'do-work-1', how: 'other-pool' });
});

test('failure rule: a usage limit sends the step to the caller at once, even with other pools free', async () => {
  const clock = fakeClock();
  const { result, core, lifecycle } = await ruleDispatch([quotaVerdict(), good], {
    pools: [connector('luna-1'), connector('luna-2'), connector('luna-3')], preferredPool: 'luna-1',
    dependencies: { now: clock.now, sleep: clock.sleep },
  });
  assert.equal(result.ok, false);
  assert.equal(result.failureKind, 'quota');
  assert.deepEqual(pickedPools(result), ['luna-1'], 'no move to a free pool');
  assert.deepEqual([result.attempts[0].status, result.attempts[0].willRetry], ['failed', false]);
  assert.equal(Object.hasOwn(result.attempts[0], 'quotaNext'), false);
  assert.equal(result.retryAfter, new Date(QUOTA_RESET).toISOString(), 'the pool\'s reset, for the caller');
  // Nothing is stored: the next step learns of the spent window from the
  // pool's meter, read fresh.
  assert.deepEqual(core.pools, {});
  assert.deepEqual(clock.slept, [], 'no wait');
  assert.equal(lifecycle.filter((entry) => entry.stage === 'started').length, 1);

  const only = await ruleDispatch([quotaVerdict(), good], { pools: [connector('luna-1')], dependencies: { sleep: async () => { throw new Error('slept'); } } });
  assert.equal(only.result.failureKind, 'quota');
  assert.equal(only.result.attempts.length, 1);
});

// A pool view whose meter reads its 5-hour window at the limit, the one
// cross-step "spent" fact (framework.js windowSpent).
const spentView = (name, until, extra = {}) => connector(name, {
  fiveHourUsedPct: 100, fiveHourResetsAt: new Date(until).toISOString(), ...extra,
});

test('failure rule: before any attempt, a pool whose meter reads a window at its limit sends the step to the caller with its reset', async () => {
  const until = Date.parse('2026-08-31T04:00:00Z');
  const iso = new Date(until).toISOString();
  const { result } = await ruleDispatch([good], {
    pools: [connector('luna-1', { meterSnapshot: { seven_day: { utilization: 100, resets_at: iso } } })],
  });
  assert.equal(result.failureKind, 'quota');
  assert.equal(result.attempts.length, 0);
  assert.equal(result.retryAfter, iso);
  assert.equal(result.verdict.why, `no pool with quota to spare: luna-1 at its weekly limit until ${iso}`);
});

test('failure rule: a refusal marker whose reset was guessed keeps no pool out; one whose reset was named does', async () => {
  const until = Date.parse('2026-09-07T01:00:00Z');
  const marker = (resetSource) => ({
    seven_day: { utilization: 100, resets_at: new Date(until).toISOString(), source: 'quota-refusal', reset_source: resetSource },
  });
  const guessed = await ruleDispatch([good], { pools: [connector('luna-1', { meterSnapshot: marker('guessed') })] });
  assert.equal(guessed.result.ok, true, 'a guessed reset is not a reading');
  assert.deepEqual(pickedPools(guessed.result), ['luna-1']);
  // An older marker carries no reset source: it counts as guessed.
  const legacy = await ruleDispatch([good], { pools: [connector('luna-1', { meterSnapshot: marker(undefined) })] });
  assert.equal(legacy.result.ok, true);
  for (const source of ['named', 'measured']) {
    const known = await ruleDispatch([good], { pools: [connector('luna-1', { meterSnapshot: marker(source) })] });
    assert.equal(known.result.failureKind, 'quota', source);
    assert.equal(known.result.attempts.length, 0);
    assert.equal(known.result.retryAfter, new Date(until).toISOString());
  }
});

// A limit notice as watch.js reports it (quota.js decideUsageLimit): quota
// when its reset is known (named by the provider, or a full meter's), for
// any caller; quota when worded as a spent window for a caller under the
// limits-to-caller rule (every dispatch passes `usageLimitsToCaller`); any
// other a throttle. The fake worker answers by that option.
const asWatched = (verdict) => ({ opts }) => {
  const { throttleWaitMs, throttleRetrySamePool, ...rest } = verdict;
  const until = verdict.usageLimit?.until ?? null;
  const spent = until != null || (opts?.usageLimitsToCaller === true && verdict.usageLimit?.limit === 'window');
  if (!spent) return verdict;
  return { ...rest, failureKind: 'quota', ...(until != null ? { retryAfter: new Date(until).toISOString() } : {}) };
};

// A limit notice: `limit` is its wording, `reset` the reset it named (or a
// full meter's), else null.
const limitNotice = ({ reset = null, limit = 'window', line = "You've hit your limit" } = {}) => asWatched({
  ok: false,
  failureKind: 'throttle',
  throttleWaitMs: null,
  throttleRetrySamePool: true,
  usageLimit: { rule: reset != null ? 'message' : 'transient', limit, line, until: reset },
  why: reset != null ? `usage window spent: provider said "${line}" · back at 09:30 (the reset it named) · meter not read`
    : limit === 'window' ? `usage window spent: provider said "${line}" · no reset named · meter not read`
      : `rate limited (transient): "${line}" · meter not read, below 95%; no spent window with a reset named`,
  meta: { exitCode: 1, wallSec: 0.2 },
});

test('failure rule: a spent window with its reset known is quota: the step goes to the caller with its reset, and nothing is stored', async () => {
  const reset = Date.parse('2026-08-31T01:30:00Z');
  const clock = fakeClock();
  const held = await ruleDispatch([limitNotice({ reset }), good], {
    pools: [connector('luna-1'), connector('luna-2')], preferredPool: 'luna-1', dependencies: { now: clock.now, sleep: clock.sleep },
  });
  assert.equal(held.result.ok, false);
  assert.equal(held.result.failureKind, 'quota');
  assert.equal(held.result.attempts[0].failureKind, 'quota');
  assert.deepEqual(pickedPools(held.result), ['luna-1']);
  assert.equal(held.result.retryAfter, new Date(reset).toISOString());
  assert.deepEqual(held.core.pools, {}, 'nothing is written to shared state');
  assert.deepEqual(clock.slept, []);

  // A full meter behind a throttle-worded notice is a known reset: quota too.
  const meterFull = await ruleDispatch([limitNotice({ reset, limit: 'throttle', line: 'Too many requests' }), good], {
    preferredPool: 'luna-1', dependencies: { sleep: async () => { throw new Error('slept'); } },
  });
  assert.equal(meterFull.result.failureKind, 'quota');
  assert.equal(meterFull.result.retryAfter, new Date(reset).toISOString());

  // A window-worded notice with no reset known is still quota, with no time.
  const windowed = await ruleDispatch([limitNotice(), good], { pools: [connector('luna-1')], dependencies: { sleep: async () => { throw new Error('slept'); } } });
  assert.equal(windowed.result.failureKind, 'quota');
  assert.equal(windowed.result.attempts.length, 1);
  assert.equal(Object.hasOwn(windowed.result, 'retryAfter'), false, 'no reset known');

  // A throttle-worded notice with no reset known is a transient rate limit:
  // it backs off on the same pool.
  const slept = [];
  const transient = await ruleDispatch([limitNotice({ limit: 'throttle', line: 'Too many requests' }), good], {
    preferredPool: 'luna-1', dependencies: { sleep: async (ms) => { slept.push(ms); } },
  });
  assert.equal(transient.result.ok, true);
  assert.equal(transient.result.attempts[0].failureKind, 'throttle');
  assert.deepEqual(pickedPools(transient.result), ['luna-1', 'luna-1'], 'no move to luna-2');
  assert.deepEqual(retryFacts(transient.result).map((fact) => fact?.how ?? null), [null, 'wait']);
  // Design 0.42: the pool's cool-off end (60 s, then 120 s on the ladder) sets
  // the wait when later than the 20/60 s backoff; the harness clock ticks 1 s per read.
  assert.deepEqual(slept, [57_000]);
});

// --- stage 3: usage limits, the transient rate-limit backoff, held pools ----

test('failure rule: a transient "too many requests" backs off twice on its only pool, then the caller, back at the cool-off end', async () => {
  const clock = fakeClock();
  const tooMany = () => limitNotice({ limit: 'throttle', line: 'Error: 429 Too Many Requests' });
  const { result, core } = await ruleDispatch([tooMany(), tooMany(), tooMany(), good], {
    pools: [connector('luna-1')], dependencies: { now: clock.now, sleep: clock.sleep },
  });
  assert.equal(result.ok, false);
  assert.equal(result.failureKind, 'throttle');
  assert.deepEqual(pickedPools(result), ['luna-1', 'luna-1', 'luna-1']);
  assert.deepEqual(result.attempts.map((attempt) => attempt.failureKind), ['throttle', 'throttle', 'throttle']);
  assert.deepEqual(retryFacts(result).map((fact) => fact?.how ?? null), [null, 'wait', 'wait']);
  // Design 0.42: the pool's cool-off end (60 s, then 120 s on the ladder) sets
  // the wait when later than the 20/60 s backoff; the harness clock ticks 1 s per read.
  assert.deepEqual(clock.slept, [59_997, 119_997]);
  // The pool's cool-off end is now when it is back.
  assert.equal(result.retryAfter, core.pools['luna-1'].throttleCool.until);
  assert.equal(result.verdict.why, 'rate limited (transient): "Error: 429 Too Many Requests" · meter not read, below 95%; no spent window with a reset named');
  assert.deepEqual(Object.keys(core.pools), ['luna-1'], 'only the pool\'s cool-off is stored');
});

// Cloudflare Workers AI 3021 (bs-cf-ratelimit-1124): 20 requests a minute per
// model, so many parallel workers hit it together. The backoff stays on the
// same pool, is jittered so they do not all come back in the same second,
// and does not spend the step's one retry.
test('failure rule: a rate limit backs off on the same pool with jitter, and keeps the one retry for a real failure', async () => {
  const cf3021 = () => limitNotice({ limit: 'throttle', line: 'Too Many Requests: rate limiting: inference request per min rate reached (code 3021)' });
  const slept = [];
  const jittered = await ruleDispatch([cf3021(), cf3021(), good], {
    preferredPool: 'luna-1', dependencies: { sleep: async (ms) => { slept.push(ms); }, random: () => 0.5 },
  });
  assert.equal(jittered.result.ok, true);
  assert.deepEqual(pickedPools(jittered.result), ['luna-1', 'luna-1', 'luna-1'], 'never another pool');
  // Design 0.42: the pool's cool-off end (60 s, then 120 s on the ladder) sets
  // the wait when later than the 20/60 s backoff; the harness clock ticks 1 s per read.
  assert.deepEqual(slept, [72_000, 75_000], 'the cool-off end plus its jitter and half the 15 s step spread');

  // After a rate-limit wait, a real provider failure still gets the step's one
  // retry, on another pool.
  const providerFail = { ok: false, failureKind: 'provider', why: 'provider stream reported error', meta: { exitCode: 1, providerFailureType: 'error' } };
  const kept = await ruleDispatch([cf3021(), providerFail, good], {
    preferredPool: 'luna-1', dependencies: { sleep: async () => {} },
  });
  assert.equal(kept.result.ok, true);
  assert.deepEqual(pickedPools(kept.result), ['luna-1', 'luna-1', 'luna-2']);
  assert.deepEqual(kept.result.attempts.map((attempt) => attempt.failureKind), ['throttle', 'provider', null]);
});

test('failure rule: a window-worded notice with no reset is quota: no backoff, no move, no time', async () => {
  const clock = fakeClock();
  const windowed = limitNotice({ line: "You've hit your session limit" });
  const { result } = await ruleDispatch([windowed, good], {
    preferredPool: 'luna-1', dependencies: { now: clock.now, sleep: clock.sleep },
  });
  assert.equal(result.ok, false);
  assert.equal(result.failureKind, 'quota');
  assert.equal(result.attempts[0].failureKind, 'quota');
  assert.deepEqual(pickedPools(result), ['luna-1'], 'no move to luna-2');
  assert.equal(Object.hasOwn(result.attempts[0], 'quotaNext'), false);
  assert.deepEqual(clock.slept, []);
  assert.equal(Object.hasOwn(result, 'retryAfter'), false);
  // A throttle-worded one backs off.
  const worded = await ruleDispatch([transientVerdict(), good], {
    preferredPool: 'luna-1', dependencies: { sleep: async () => {} },
  });
  assert.equal(worded.result.ok, true);
  assert.deepEqual(pickedPools(worded.result), ['luna-1', 'luna-1']);
});

// A pool whose window is spent while the step runs: the refresh at the next
// pick reads its meter at the limit. Nothing is stored between steps.
test('failure rule: a backoff whose pool\'s meter reads its window at the limit by the replay ends at the caller, never on another pool', async () => {
  const clock = fakeClock();
  const until = Date.parse('2026-08-31T03:00:00Z');
  let spentNow = false;
  const { result, lifecycle } = await ruleDispatch([transientVerdict(), good], {
    preferredPool: 'luna-1',
    refreshPools: async () => [spentNow ? spentView('luna-1', until) : connector('luna-1'), connector('luna-2')],
    dependencies: {
      now: clock.now,
      sleep: async (ms) => { await clock.sleep(ms); spentNow = true; },
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.failureKind, 'quota', 'the pool\'s own usage limit');
  assert.equal(result.attempts[0].failureKind, 'throttle', 'the attempt keeps what it hit');
  assert.deepEqual(pickedPools(result), ['luna-1'], 'no uncounted move to luna-2');
  // Design 0.42: the pool's cool-off end (60 s, then 120 s on the ladder) sets
  // the wait when later than the 20/60 s backoff; the harness clock ticks 1 s per read.
  assert.deepEqual(clock.slept, [59_997]);
  assert.equal(result.retryAfter, new Date(until).toISOString());
  const noRetry = ` · no retry: luna-1 at its 5-hour limit until ${new Date(until).toISOString()}`;
  assert.equal(result.verdict.why, `${transientVerdict().why}${noRetry}`);
  // The attempt promised the backoff; it is corrected once none could run.
  assert.deepEqual(lifecycle.map((entry) => [entry.stage, entry.record.status]), [['started', 'running'], ['finished', 'failed'], ['corrected', 'failed']]);
  assert.equal(lifecycle.at(-1).record.why, `${transientVerdict().why}${noRetry}`);
  assert.deepEqual([result.attempts[0].status, result.attempts[0].willRetry], ['failed', false]);

  // Its pool at its 5-hour wall by the replay: the same, with no time known.
  let refreshes = 0;
  const walled = await ruleDispatch([transientVerdict(), good], {
    preferredPool: 'luna-1',
    refreshPools: async () => (++refreshes === 1
      ? [connector('luna-1'), connector('luna-2')]
      : [connector('luna-1', { burstGate: true }), connector('luna-2')]),
    dependencies: { sleep: async () => {} },
  });
  assert.equal(walled.result.failureKind, 'quota');
  assert.deepEqual(pickedPools(walled.result), ['luna-1']);
  assert.equal(Object.hasOwn(walled.result, 'retryAfter'), false);
  assert.equal(walled.result.verdict.why, `${transientVerdict().why} · no retry: luna-1 at its 5-hour limit`);
});

test('failure rule: a backoff is never counted: a process failure after it still gets the step\'s one retry', async () => {
  const { result } = await ruleDispatch([transientVerdict(), processFail(), good], {
    preferredPool: 'luna-1', dependencies: { sleep: async () => {} },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(pickedPools(result), ['luna-1', 'luna-1', 'luna-2']);
  assert.deepEqual(retryFacts(result).map((fact) => fact?.how ?? null), [null, 'wait', 'other-pool']);
});

test('failure rule: a named wait over two minutes is never slept; the caller is told when to try again, and a shorter one is sat out', async () => {
  const clock = fakeClock();
  const { result } = await ruleDispatch([transientVerdict({ throttleWaitMs: 10 * 60_000 }), good], {
    preferredPool: 'luna-1', dependencies: { now: clock.now, sleep: clock.sleep },
  });
  assert.equal(result.ok, false);
  assert.equal(result.failureKind, 'throttle');
  assert.deepEqual(pickedPools(result), ['luna-1'], 'no move');
  assert.deepEqual(clock.slept, []);
  assert.equal(result.retryAfter, new Date(Date.parse(result.attempts[0].finishedAt) + 10 * 60_000).toISOString());
  assert.equal(result.verdict.why, transientVerdict().why);

  const shortClock = fakeClock();
  const short = await ruleDispatch([transientVerdict({ throttleWaitMs: 90_000 }), good], {
    preferredPool: 'luna-1', dependencies: { now: shortClock.now, sleep: shortClock.sleep },
  });
  assert.equal(short.result.ok, true);
  assert.deepEqual(pickedPools(short.result), ['luna-1', 'luna-1']);
  assert.deepEqual(shortClock.slept, [90_000]);
  assert.deepEqual(short.result.attempts[1].retryOf, { attempt: 'do-work-1', how: 'wait' });

  // Exactly two minutes is still sat out; a millisecond more is not.
  const edge = [];
  const atMost = await ruleDispatch([transientVerdict({ throttleWaitMs: MARKED_THROTTLE_MAX_WAIT_MS }), good], {
    preferredPool: 'luna-1', dependencies: { sleep: async (ms) => { edge.push(ms); } },
  });
  assert.equal(MARKED_THROTTLE_MAX_WAIT_MS, 2 * 60_000);
  assert.equal(atMost.result.ok, true);
  assert.deepEqual(edge, [MARKED_THROTTLE_MAX_WAIT_MS]);
  const over = await ruleDispatch([transientVerdict({ throttleWaitMs: MARKED_THROTTLE_MAX_WAIT_MS + 1 }), good], {
    preferredPool: 'luna-1', dependencies: { sleep: async (ms) => { edge.push(ms); } },
  });
  assert.equal(over.result.failureKind, 'throttle');
  assert.deepEqual(pickedPools(over.result), ['luna-1']);
  assert.deepEqual(edge, [MARKED_THROTTLE_MAX_WAIT_MS], 'no second sleep');
});

test('failure rule: with every capable pool held, the step comes back at the earliest known return; an unknown one is skipped', async () => {
  const until = Date.parse('2026-08-31T04:00:00Z');
  const later = Date.parse('2026-08-31T06:00:00Z');
  const iso = (ms) => new Date(ms).toISOString();
  const walled = await ruleDispatch([good], {
    pools: [connector('luna-1', { burstGate: true }), spentView('luna-2', later), spentView('luna-3', until)],
  });
  assert.equal(walled.result.failureKind, 'quota');
  assert.equal(walled.result.attempts.length, 0);
  assert.equal(walled.result.retryAfter, iso(until));
  assert.equal(walled.result.verdict.why, 'no pool with quota to spare: luna-1 at its 5-hour limit; '
    + `luna-2 at its 5-hour limit until ${iso(later)}; luna-3 at its 5-hour limit until ${iso(until)}`);

  // After an attempt: a spent window with no reset known on luna-1, and
  // luna-2 at its limit, gives luna-2's return.
  const windowed = limitNotice({ line: "You've hit your session limit" });
  const spent = await ruleDispatch([windowed, good], {
    pools: [connector('luna-1'), spentView('luna-2', until)],
  });
  assert.equal(spent.result.failureKind, 'quota');
  assert.equal(spent.result.retryAfter, iso(until));
});

test('failure rule: the capable set is the step\'s lane; a pool off it gives no reason and no time', async () => {
  const until = Date.parse('2026-08-31T04:00:00Z');
  const pools = () => [spentView('luna-1', until), connector('luna-2', { lanes: ['analyze'] })];
  const marked = await ruleDispatch([good], { pools: pools() });
  assert.equal(marked.result.failureKind, 'quota');
  assert.equal(marked.result.attempts.length, 0);
  assert.equal(marked.result.retryAfter, new Date(until).toISOString());
  assert.equal(marked.result.verdict.why, `no pool with quota to spare: luna-1 at its 5-hour limit until ${new Date(until).toISOString()}`);
});

test('failure rule: a promised other-pool retry whose pool reached its window limit before the pick keeps the process failure, says why, and gives its return', async () => {
  const until = Date.parse('2026-08-31T04:00:00Z');
  let refreshes = 0;
  const { result, lifecycle } = await ruleDispatch([processFail(), good], {
    preferredPool: 'luna-1',
    refreshPools: async () => (++refreshes === 1
      ? [connector('luna-1'), connector('luna-2')]
      : [connector('luna-1'), spentView('luna-2', until)]),
    dependencies: { sleep: async () => { throw new Error('slept'); } },
  });
  assert.equal(result.ok, false);
  assert.equal(result.failureKind, 'process');
  assert.deepEqual(pickedPools(result), ['luna-1']);
  const why = `worker exited 1 · no retry: luna-1 already failed on this step; luna-2 at its 5-hour limit until ${new Date(until).toISOString()}`;
  assert.equal(result.verdict.why, why);
  assert.equal(result.retryAfter, new Date(until).toISOString());
  assert.deepEqual(lifecycle.map((entry) => [entry.stage, entry.record.status]), [['started', 'running'], ['finished', 'failed'], ['corrected', 'failed']]);
  assert.equal(lifecycle.at(-1).record.why, why);
  assert.equal(result.attempts[0].why, why);
});

test('failure rule: a pool at its 5-hour limit sends the step to the caller before any attempt, with the reset when known', async () => {
  const clock = fakeClock();
  const reset = new Date(clock.t + 10 * 60_000).toISOString();
  const gated = await ruleDispatch([good], {
    pools: [connector('luna-1', { burstGate: true, fiveHourResetsAt: reset })],
    dependencies: { now: clock.now, sleep: clock.sleep },
  });
  assert.equal(gated.result.failureKind, 'quota');
  assert.equal(gated.result.attempts.length, 0);
  assert.equal(gated.result.retryAfter, reset);
  assert.equal(gated.result.verdict.why, `no pool with quota to spare: luna-1 at its 5-hour limit until ${reset}`);
  assert.deepEqual(clock.slept, []);

  const noReset = await ruleDispatch([good], { pools: [connector('luna-1', { burstGate: true })] });
  assert.equal(noReset.result.failureKind, 'quota');
  assert.equal(noReset.result.attempts.length, 0);
  assert.equal(noReset.result.verdict.why, 'no pool with quota to spare: luna-1 at its 5-hour limit');
  assert.equal(Object.hasOwn(noReset.result, 'retryAfter'), false);
  // A free pool is simply picked.
  const free = await ruleDispatch([good], { pools: [connector('luna-1', { burstGate: true }), connector('luna-2')] });
  assert.deepEqual(pickedPools(free.result), ['luna-2']);
});

// A weekly or monthly window at 100% keeps its pool out until
// that window resets, as the 5-hour one does, and the held list names it.
test('failure rule: a pool at its weekly or monthly limit is never picked, and the held list names that window and its reset', async () => {
  const clock = fakeClock();
  const weeklyReset = new Date(clock.t + 3 * 24 * 3600_000).toISOString();
  const monthlyReset = new Date(clock.t + 10 * 24 * 3600_000).toISOString();
  const weekly = () => connector('luna-1', { usedPct: 100, pacingWindow: 'weekly', paceResetsAt: weeklyReset, meterSource: 'live' });
  const monthly = () => connector('luna-2', { meterSnapshot: { monthly: { utilization: 100, resets_at: monthlyReset } } });
  const held = await ruleDispatch([good], {
    pools: [weekly(), monthly()],
    dependencies: { now: clock.now, sleep: clock.sleep },
  });
  assert.equal(held.result.failureKind, 'quota');
  assert.equal(held.result.attempts.length, 0);
  assert.equal(held.result.retryAfter, weeklyReset);
  assert.equal(held.result.verdict.why,
    `no pool with quota to spare: luna-1 at its weekly limit until ${weeklyReset}; luna-2 at its monthly limit until ${monthlyReset}`);
  // luna-1 holds the configured assignment, yet a free pool takes the step.
  const free = await ruleDispatch([good], { pools: [weekly(), connector('luna-3')] });
  assert.deepEqual(pickedPools(free.result), ['luna-3']);
});

// A pool the router calls "expiring but draining": its weekly window resets
// within a day and it is ahead of its clock at or over the 95% line.
const drainingPool = (name, clock, extra = {}) => connector(name, {
  pacingWindow: 'weekly', usedPct: 99, elapsedPct: 95,
  paceResetsAt: new Date(clock.t + 10 * 60 * 60_000).toISOString(), ...extra,
});

test('failure rule: a draining pool is never given the step; another pool takes it, or the step goes to the caller', async () => {
  const clock = fakeClock();
  const reset = new Date(clock.t + 10 * 60 * 60_000).toISOString();
  const alone = await ruleDispatch([good], {
    pools: [drainingPool('luna-1', clock)],
    dependencies: { now: clock.now, sleep: clock.sleep },
  });
  assert.equal(alone.result.failureKind, 'quota');
  assert.equal(alone.result.attempts.length, 0, 'the nearly spent pool is not fed');
  assert.equal(alone.result.retryAfter, reset);
  assert.equal(alone.result.verdict.why, `no pool with quota to spare: luna-1 nearly spent (forecast 99.0%) until ${reset}`);
  assert.deepEqual(clock.slept, [], 'no quiet wait');

  // Another pool takes it now, and the reason names the pool kept off.
  const moved = await ruleDispatch([good], {
    pools: [drainingPool('luna-1', fakeClock()), connector('luna-2')],
  });
  assert.deepEqual(pickedPools(moved.result), ['luna-2']);
  assert.match(moved.result.attempts[0].routeWhy, /expiring but draining \(forecast >= 95% and past its clock\), kept off: luna-1 99\.0% \(95\.0% elapsed\)/);
});

test('failure rule: a rerun after a failure its pool caused starts on another pool, and on that pool only when nothing else can take it', async () => {
  const pools = () => [connector('luna-1', { usedPct: 1 }), connector('luna-2', { usedPct: 40 })];
  const plain = await ruleDispatch([good], { pools: pools() });
  assert.deepEqual(pickedPools(plain.result), ['luna-1'], 'the router prefers luna-1 on its own');

  const moved = await ruleDispatch([good], { pools: pools(), leavePools: [{ pool: 'luna-1', failureKind: 'quota' }] });
  assert.deepEqual(pickedPools(moved.result), ['luna-2']);
  assert.match(moved.result.attempts[0].routeWhy, /^moved off luna-1 \(quota\): an earlier attempt failed there on the pool · /);

  // Every pool it failed on is left while another can take the step.
  const three = [...pools(), connector('luna-3', { usedPct: 80 })];
  const both = await ruleDispatch([good], { pools: three, leavePools: [{ pool: 'luna-1', failureKind: 'quota' }, { pool: 'luna-2', failureKind: 'provider' }] });
  assert.deepEqual(pickedPools(both.result), ['luna-3']);
  assert.match(both.result.attempts[0].routeWhy, /^moved off luna-1 \(quota\), luna-2 \(provider\): earlier attempts failed there on the pool · /);

  // Only the first pick: a failure on luna-2 may come back to luna-1.
  const back = await ruleDispatch([processFail(), good], { pools: pools(), leavePools: [{ pool: 'luna-1', failureKind: 'auth' }] });
  assert.deepEqual(pickedPools(back.result), ['luna-2', 'luna-1']);

  const alone = await ruleDispatch([good], { pools: [connector('luna-1')], leavePools: [{ pool: 'luna-1', failureKind: 'provider' }] });
  assert.deepEqual(pickedPools(alone.result), ['luna-1']);
  assert.doesNotMatch(alone.result.attempts[0].routeWhy, /moved off/);
});

test('failure rule: a draining pool the caller named still runs the step', async () => {
  const pinned = await ruleDispatch([good], { pools: [drainingPool('luna-1', fakeClock())], strictPool: 'luna-1' });
  assert.deepEqual(pickedPools(pinned.result), ['luna-1']);
  const routeOnly = await ruleDispatch([good], {
    pools: [drainingPool('luna-1', fakeClock()), connector('luna-2')],
    routeFilter: { usePools: ['luna-1'], avoidPools: [], useProviders: null, avoidProviders: [], independentProviders: [], independentOf: {}, summary: 'use luna-1' },
  });
  assert.deepEqual(pickedPools(routeOnly.result), ['luna-1']);
});


test('failure rule: no capable pool fails unavailable at once, with no wait', async () => {
  const clock = fakeClock();
  const { result } = await ruleDispatch([good], { pools: [connector('luna-1', { enabled: false })], dependencies: { now: clock.now, sleep: clock.sleep } });
  assert.equal(result.failureKind, 'unavailable');
  assert.equal(result.attempts.length, 0);
  assert.deepEqual(clock.slept, []);
});

test('failure rule: a transient rate limit backs off twice on the same pool, then the step goes to the caller', async () => {
  const slept = [];
  const { result, core } = await ruleDispatch([transientVerdict(), transientVerdict(), transientVerdict(), good], {
    dependencies: { sleep: async (ms) => { slept.push(ms); } },
  });
  assert.equal(result.ok, false);
  assert.equal(result.failureKind, 'throttle');
  assert.deepEqual(pickedPools(result), ['luna-1', 'luna-1', 'luna-1'], 'no move to another pool');
  // Design 0.42: the pool's cool-off end (60 s, then 120 s on the ladder) sets
  // the wait when later than the 20/60 s backoff; the harness clock ticks 1 s per read.
  assert.deepEqual(slept, [57_000, 60_000]);
  assert.deepEqual(retryFacts(result).map((fact) => fact?.how ?? null), [null, 'wait', 'wait']);
  assert.deepEqual(Object.keys(core.pools), ['luna-1'], 'only the pool\'s cool-off is stored');
  // One backoff, then it works.
  const eased = await ruleDispatch([transientVerdict(), good], { dependencies: { sleep: async () => {} } });
  assert.equal(eased.result.ok, true);
  assert.deepEqual(pickedPools(eased.result), ['luna-1', 'luna-1']);
});

test('failure rule: only a transient rate limit\'s backoff records quotaNext (F23)', async () => {
  const limited = await ruleDispatch([quotaVerdict(), good], {
    pools: [connector('luna-1'), connector('luna-2')], preferredPool: 'luna-1',
  });
  assert.deepEqual(limited.result.attempts.map((attempt) => attempt.quotaNext ?? null), [null]);

  // A same-pool throttle backoff is a wait even while other pools are free.
  const backoff = await ruleDispatch([transientVerdict(), good], { dependencies: { sleep: async () => {} } });
  assert.deepEqual(backoff.result.attempts.map((attempt) => attempt.quotaNext ?? null), ['wait', null]);

  // A process failure records no quota decision.
  const crashed = await ruleDispatch([processFail(), good], { pools: [connector('luna-1'), connector('luna-2')] });
  assert.deepEqual(crashed.result.attempts.map((attempt) => attempt.quotaNext ?? null), [null, null]);
});

test('failure rule: the budget is the step\'s; retriesAlready and --retry-attempts 0 leave no retry', async () => {
  const resumed = await ruleDispatch([processFail(), good], { retriesAlready: 1 });
  assert.equal(resumed.result.failureKind, 'process');
  assert.equal(resumed.result.attempts.length, 1);
  const zero = await ruleDispatch([processFail(), good], { maxMechanicalRetries: 0 });
  assert.equal(zero.result.attempts.length, 1);
  const gate = await ruleDispatch([textFailure, good], { maxMechanicalRetries: 0 });
  assert.equal(gate.result.failureKind, 'semantic');
  assert.equal(gate.result.attempts.length, 1);
});

test('route: a hard filter on prepare, the capable set and the no-eligible reason', async () => {
  const pools = () => [connector('codex'), connector('grok'), connector('claude-code:acme'), connector('claude-code')];
  const names = (filter) => prepareV2DispatchPools(pools(), action, 'low', { routeFilter: filter }).map((pool) => pool.name).sort();
  const filter = (extra) => ({
    usePools: null, avoidPools: [], useProviders: null, avoidProviders: [], independentProviders: [], independentOf: {}, summary: '', ...extra,
  });
  assert.deepEqual(names(null), ['claude-code', 'claude-code:acme', 'codex', 'grok']);
  assert.deepEqual(names(filter({ usePools: ['grok'] })), ['grok']);
  assert.deepEqual(names(filter({ avoidPools: ['grok'] })), ['claude-code', 'claude-code:acme', 'codex']);
  assert.deepEqual(names(filter({ useProviders: ['claude-code'] })), ['claude-code', 'claude-code:acme']);
  assert.deepEqual(names(filter({ avoidProviders: ['claude-code'] })), ['codex', 'grok']);
  assert.deepEqual(names(filter({ independentProviders: ['codex', 'grok'] })), ['claude-code', 'claude-code:acme']);

  const routed = (route, attempts = []) => {
    const step = { ...action, route };
    const state = {
      program: { actions: [{ id: 'write-a', lane: 'build' }, step] },
      actions: [{ id: 'write-a', supersededAttempts: 0 }, { id: 'do-work', supersededAttempts: 0 }],
      attempts,
    };
    return resolveRouteFilter(state, step, pools());
  };
  const use = await ruleDispatch([good], { pools: pools(), routeFilter: routed({ pools: { use: ['grok'] } }) });
  assert.deepEqual(pickedPools(use.result), ['grok']);
  assert.match(use.result.attempts[0].routeWhy, / · route: use grok$/);

  const none = await ruleDispatch([good], {
    pools: pools(),
    routeFilter: routed({ pools: { avoid: ['claude-code', 'claude-code:acme', 'codex', 'grok'] } }),
  });
  assert.equal(none.result.failureKind, 'unavailable');
  assert.equal(none.result.verdict.why,
    'no eligible pool under the step\'s route (avoid claude-code, claude-code:acme, codex, grok): no enabled pool left has a model on the low tier for build work');

  const wrote = [{ id: 'write-a-1', actionId: 'write-a', ordinal: 1, status: 'succeeded', pool: 'codex', changedFileCount: 2 }];
  const shared = await ruleDispatch([good], {
    pools: [connector('codex')],
    routeFilter: routed({ independentOf: ['write-a'] }, wrote),
  });
  assert.equal(shared.result.failureKind, 'unavailable');
  assert.equal(shared.result.verdict.why,
    'no eligible pool under the step\'s route (independent of write-a (providers codex)): every pool that could run it (build/low work) shares a provider with write-a (codex); '
    + 'no pool of another provider is enabled for build work; enable one or drop independentOf');
  const independent = await ruleDispatch([good], { pools: pools(), routeFilter: routed({ independentOf: ['write-a'] }, wrote) });
  assert.notEqual(independent.result.attempts[0].pool, 'codex');
});

// QA37 (0.37.0): an independentOf refusal that said "every pool that could
// run it shares a provider" while a pool of another provider was capable one
// tier up. The reason names the tier and those pools, and a step no pool
// could take records why and what each pool was ruled out for.
test('route: an independentOf refusal names the tier and the other providers\' pools that lack it; a no-pool step records routeWhy and routeCandidates', async () => {
  const wrote = [{ id: 'write-a-1', actionId: 'write-a', ordinal: 1, status: 'succeeded', pool: 'codex', changedFileCount: 2 }];
  const mediumOnly = connector('grok', {
    strategyAssignments: {}, strategyConfiguredTiers: ['low', 'medium', 'high'], strategyModelTiers: { grok: { 'grok-4.7': ['medium'] } },
  });
  const pools = [connector('codex'), mediumOnly];
  const step = { ...action, route: { independentOf: ['write-a'] } };
  const state = {
    program: { actions: [{ id: 'write-a', lane: 'build' }, step] },
    actions: [{ id: 'write-a', supersededAttempts: 0 }, { id: 'do-work', supersededAttempts: 0 }],
    attempts: wrote,
  };
  const { result } = await ruleDispatch([good], { pools, routeFilter: resolveRouteFilter(state, step, pools) });
  assert.equal(result.failureKind, 'unavailable');
  const why = 'no eligible pool under the step\'s route (independent of write-a (providers codex)): every pool that could run it (build/low work) '
    + 'shares a provider with write-a (codex); pools of other providers: grok (grok): no model on the low tier for build work (has medium); '
    + 'raise the step\'s effort, give one of them a low-tier model, or drop independentOf';
  assert.equal(result.verdict.why, why);
  assert.equal(result.routeWhy, why);
  assert.deepEqual(result.routeCandidates, [
    { pool: 'codex', provider: 'codex', excluded: 'shares provider codex with write-a' },
    { pool: 'grok', provider: 'grok', excluded: 'no model on the low tier for build work (has medium)' },
  ]);
  // A tier no pool has at all records each pool's reason too.
  const none = await ruleDispatch([good], { pools: [mediumOnly] });
  assert.equal(none.result.failureKind, 'unavailable');
  assert.deepEqual(none.result.routeCandidates, [
    { pool: 'grok', provider: 'grok', excluded: 'no model on the low tier for build work (has medium)' },
  ]);
});

test('route: pinSource reaches the attempt\'s route reason', async () => {
  const { result } = await ruleDispatch([good], { strictPool: 'luna-1', pinSource: 'step restart' });
  assert.match(result.attempts[0].routeWhy, /^pinned to luna-1 \(step restart\)/);
  const plain = await ruleDispatch([good], { strictPool: 'luna-1' });
  assert.match(plain.result.attempts[0].routeWhy, /^pinned to luna-1 \(--worker-pool\)/);
});

test('appliedStepRestart ignores a step-rerun intent whose revision is not applied (D20)', () => {
  const runDir = mkdtempSync(join(tmpdir(), 'bs-step-rerun-intent-'));
  try {
    const failed = { id: 'do-work-1', actionId: 'do-work', ordinal: 1, status: 'failed', pool: 'luna-1', failureKind: 'process', why: 'exit 1' };
    requestStepRestart(runDir, {
      actionId: 'do-work', attemptId: 'do-work-1', source: 'step-rerun', revisionRequestId: 'rev-1',
      appliedAt: '2026-08-31T01:00:00.000Z',
    });
    const state = (revisions) => ({ attempts: [failed], revisions });
    assert.equal(appliedStepRestart(state(undefined), runDir, 'do-work'), null);
    assert.equal(appliedStepRestart(state([{ id: 'rev-1', status: 'rejected' }]), runDir, 'do-work'), null);
    assert.equal(appliedStepRestart(state([{ id: 'rev-2', status: 'applied' }]), runDir, 'do-work'), null);
    const applied = appliedStepRestart(state([{ id: 'rev-1', status: 'applied' }]), runDir, 'do-work');
    assert.equal(applied.request.revisionRequestId, 'rev-1');
    assert.equal(applied.pool, null);
    assert.match(applied.handoff.block, /## Prior attempt on this step/);
    // Other intents keep their rule, and never carry the new key.
    const plain = requestStepRestart(runDir, { actionId: 'do-work', attemptId: 'do-work-1', pool: 'luna-2' });
    assert.equal(Object.hasOwn(plain, 'revisionRequestId'), false);
    assert.equal(appliedStepRestart(state([]), runDir, 'do-work'), null, 'not applied yet');
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
});

test('failure rule: a throttle that names a long wait goes to the caller at once', async () => {
  const clock = fakeClock();
  const long = transientVerdict({ throttleWaitMs: 2 * 3600_000, throttleRetrySamePool: false });
  const { result } = await ruleDispatch([long, good], {
    pools: [connector('luna-1'), connector('luna-2')], dependencies: { now: clock.now, sleep: clock.sleep },
  });
  assert.equal(result.ok, false);
  assert.equal(result.failureKind, 'throttle');
  assert.equal(result.attempts.length, 1);
  assert.deepEqual(clock.slept, []);
  assert.equal(result.retryAfter, new Date(Date.parse(result.attempts[0].finishedAt) + 2 * 3600_000).toISOString(), 'when the provider said to try again');
});

test('failure rule: a promised retry that no pool can take is corrected, and the step goes to the caller', async () => {
  let refreshes = 0;
  const { result, lifecycle } = await ruleDispatch([processFail(), good], {
    preferredPool: 'luna-1',
    // luna-2 is switched off between the decision and the pick.
    refreshPools: async () => (++refreshes === 1
      ? [connector('luna-1'), connector('luna-2')]
      : [connector('luna-1'), connector('luna-2', { enabled: false })]),
  });
  assert.equal(result.ok, false);
  assert.equal(result.failureKind, 'process');
  assert.equal(result.attempts.length, 1);
  assert.deepEqual([result.attempts[0].status, result.attempts[0].willRetry], ['failed', false]);
  const stages = lifecycle.map((entry) => [entry.stage, entry.record.status]);
  assert.deepEqual(stages, [['started', 'running'], ['finished', 'failed'], ['corrected', 'failed']]);
  // luna-2 is off, so it is not a pool that could run the step.
  assert.equal(result.verdict.why, 'worker exited 1 · no retry: luna-1 already failed on this step');
  assert.equal(Object.hasOwn(result, 'retryAfter'), false);
});

test('failure rule: a check that could not run goes to the caller with no retry', async () => {
  await withEvidence('bs-fr-fault-', {
    action: reportStep([{ type: 'schema', file: 'data.json', schema: 'schemas/event.json' }]),
    watches: [answer('done\n'), answer('done again\n')],
    plain: true,
    prepare: (dir) => writeFileSync(join(dir, 'data.json'), '{"a":1}\n'),
  }, ({ result }) => {
    assert.equal(result.failureKind, 'failed-evidence');
    assert.equal(result.attempts.length, 1);
    assert.equal(result.attempts[0].willRetry, false);
    assert.match(result.attempts[0].why, /^check could not run: /);
  });
});

// --- stage 3 fix round: dispatch findings F0-F4, F14 ------------------------

test('failure rule: a worker whose CLI never started is a process failure through the real watcher, retried on another pool even for an act step (F0)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bs-fr-spawn-'));
  const home = join(root, 'home');
  const work = join(root, 'work');
  mkdirSync(home);
  mkdirSync(work);
  try {
    saveState(home, { version: 1, pools: {}, incumbents: {}, decisionLog: [], config: { depthLimit: 2 } });
    const missing = (name) => connector(name, {
      spawn: { cmd: [join(root, `no-such-${name}`), '{taskFile}'] },
      outputExtraction: { strategy: 'stdout' }, meter: { type: 'none' },
    });
    const dispatch = (step, extra = {}) => dispatchV2Action({
      action: step, taskText: 'do it', targetDir: work,
      paths: (ordinal) => ({ taskFile: join(home, `task-${step.id}-${ordinal}.md`), outFile: join(home, `out-${step.id}-${ordinal}.md`) }),
      pools: [missing('pool-a'), missing('pool-b')],
      preferredPool: 'pool-a', bullswarmDir: home, parentEnv: { ...process.env, BULLSWARM_HOME: home },
      ...extra,
    });
    const act = await dispatch({ id: 'announce', role: 'act', lane: 'build', effort: 'low', deliverable: { type: 'outward' } });
    const plain = await dispatch({ id: 'do-work', lane: 'build', effort: 'low' });
    for (const result of [act, plain]) {
      assert.equal(result.failureKind, 'process');
      assert.deepEqual(pickedPools(result), ['pool-a', 'pool-b'], 'another pool, not the same broken one');
      assert.deepEqual(result.attempts.map((attempt) => attempt.failureKind), ['process', 'process']);
      assert.equal(result.attempts[1].retryOf.how, 'other-pool');
      assert.equal(result.attempts[1].willRetry, false);
      assert.match(result.attempts[0].why, /^spawn failed: /);
      assert.equal(result.verdict.meta.workerNotStarted, true);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('failure rule: a step that ends at the caller on a process failure has spent its one retry (F1, p11)', async () => {
  const V = {
    process: () => processFail(),
    stalled: () => stall,
    quota: () => quotaVerdict(),
    throttle: () => transientVerdict({ throttleWaitMs: 2 * 3600_000, throttleRetrySamePool: false }),
  };
  const lost = [];
  for (const poolCount of [2, 3]) {
    for (const a of ['process', 'stalled']) {
      for (const b of ['quota', 'throttle', 'process', 'stalled']) {
        const pools = Array.from({ length: poolCount }, (_, index) => connector(`p${index + 1}`));
        const { result } = await ruleDispatch([V[a](), V[b](), processFail(), good], {
          pools, preferredPool: 'p1', dependencies: { sleep: async () => {} },
        });
        const counted = result.attempts.filter((attempt) => ['other-pool', 'same-pool'].includes(attempt.retryOf?.how)).length;
        assert.ok(counted <= 1, `${poolCount} pools ${a}/${b}: at most one counted retry`);
        if (!result.ok && counted === 0) lost.push(`${poolCount} pools ${a}/${b}`);
        assert.ok(result.attempts.length <= 2, `${poolCount} pools ${a}/${b}: never a third attempt`);
      }
    }
  }
  assert.deepEqual(lost, [], 'no step went to the caller with its retry unspent');
});

test('failure rule: a gate retry stays on its pool, goes to the caller when that pool hits a usage limit, and says it moved only when it lands elsewhere (F3)', async () => {
  // The only pool's meter reads its window at the limit at retry time: no
  // wait, the caller.
  let oneRefreshes = 0;
  const oneUntil = Date.parse('2026-08-31T03:00:00Z');
  const alone = await ruleDispatch([textFailure, good], {
    pools: [connector('luna-1')],
    refreshPools: async () => (++oneRefreshes === 1
      ? [connector('luna-1')]
      : [spentView('luna-1', oneUntil)]),
    dependencies: { sleep: async () => { throw new Error('slept'); } },
  });
  assert.equal(alone.result.ok, false);
  assert.equal(alone.result.failureKind, 'semantic', 'the failure that sent it back stays the step\'s');
  assert.equal(alone.result.attempts.length, 1);
  assert.equal(alone.result.attempts[0].willRetry, false);
  assert.equal(alone.result.verdict.why, `${textFailure.why} · no retry: luna-1 at its 5-hour limit until ${new Date(oneUntil).toISOString()}`);
  assert.equal(alone.result.retryAfter, new Date(oneUntil).toISOString(), 'its only pool\'s return');

  // The router refuses the pinned pool (its live 5h meter is used up): the
  // retry falls back to another pool and says so.
  let gateRefreshes = 0;
  const refused = await ruleDispatch([textFailure, good], {
    preferredPool: 'luna-1',
    refreshPools: async () => (++gateRefreshes === 1
      ? [connector('luna-1'), connector('luna-2')]
      : [connector('luna-1', { fiveHourUsedPct: 100, meterSource: 'live' }), connector('luna-2')]),
  });
  assert.equal(refused.result.ok, true);
  assert.deepEqual(pickedPools(refused.result), ['luna-1', 'luna-2']);
  assert.deepEqual(refused.result.attempts[1].retryOf, { attempt: 'do-work-1', how: 'other-pool' });
  assert.match(refused.result.attempts[1].routeWhy, /^gate retry moved: luna-1 cannot take work now · /);
});

test('failure rule: an old bench or quarantine field on a pool view holds nothing; a sign-in failure still moves to another free pool', async () => {
  const until = Date.parse('2026-08-31T01:20:00Z');
  const old = await ruleDispatch([good], {
    pools: [connector('luna-1', { bench: { until, reason: 'auth', count: 1 }, quarantine: { until, kind: 'quota' } })],
    dependencies: { sleep: async () => { throw new Error('slept'); } },
  });
  assert.equal(old.result.ok, true);
  assert.deepEqual(pickedPools(old.result), ['luna-1']);
  // After a sign-in failure the step still moves to another free pool.
  const signIn = { ok: false, failureKind: 'auth', why: 'not logged in', meta: { exitCode: 1, wallSec: 0.2 } };
  const auth = await ruleDispatch([signIn, good], { pools: [connector('luna-1'), connector('luna-2')], preferredPool: 'luna-1' });
  assert.equal(auth.result.ok, true);
  assert.deepEqual(pickedPools(auth.result), ['luna-1', 'luna-2']);
});


test('every dispatch asks the worker for the limits-to-caller reading (L2)', async () => {
  const seen = [];
  const record = ({ opts }) => { seen.push(opts.usageLimitsToCaller); return good; };
  await ruleDispatch([record]);
  await ruleDispatch([record], { action: { id: 'workflow-planner', lane: 'analyze', effort: 'low' } });
  assert.deepEqual(seen, [true, true]);
});

test('a sign-in failure through the real watcher skips its credential group and stores nothing (L1)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bs-auth-group-'));
  try {
    const home = join(root, 'home');
    saveState(home, loadState(home));
    const worker = (name, script, extra = {}) => ({
      name, lanes: ['build'], enabled: true, costRank: 2, spawn: { cmd: [process.execPath, '-e', script] },
      authSignatures: ['unauthorized'], outputExtraction: { strategy: 'stdout' }, ...extra,
    });
    const signIn = "process.stderr.write('Error: unauthorized. Please login again.\\n'); process.exit(1)";
    const answer = "console.log('## Completed\\n\\nMade the change and verified it: all checks passed with no failures.')";
    const dir = join(root, 'run');
    mkdirSync(dir);
    const result = await dispatchV2Action({
      action, taskText: 'do it', targetDir: dir,
      paths: { taskFile: join(dir, 'task.md'), outFile: join(dir, 'out.md') },
      pools: [
        worker('relay-a', signIn, { credentialGroup: 'relay', pace: 60 }),
        worker('relay-b', signIn, { credentialGroup: 'relay', pace: 50 }),
        worker('solo', answer, { pace: 0 }),
      ],
      bullswarmDir: home, preferredPool: 'relay-a',
    });
    assert.equal(result.attempts[0].failureKind, 'auth', result.attempts[0].why);
    assert.deepEqual(pickedPools(result), ['relay-a', 'solo'], 'never the sibling on the same credential');
    assert.equal(result.ok, true);
    const core = loadState(home);
    for (const [name, record] of Object.entries(core.pools ?? {})) {
      assert.deepEqual(['quarantine', 'bench'].filter((key) => Object.hasOwn(record ?? {}, key)), [], `${name}: nothing stored`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a check that can never run fails the step before any worker starts, with no attempt', async () => {
  let started = 0;
  await withGate('bs-v2-cannotrun-', {
    action: { id: 'cannot-run', role: 'produce', lane: 'chore', effort: 'low', evidence: [{ type: 'command', cmd: 'acme-no-such-tool --x' }] },
    plain: true,
    watches: [() => { started += 1; return good; }],
  }, ({ result }) => {
    assert.equal(result.ok, false);
    assert.equal(result.failureKind, 'unavailable');
    assert.match(result.why, /^check cannot run: "acme-no-such-tool" is not on the PATH \(acme-no-such-tool --x\); fix the check/);
    assert.deepEqual(result.attempts, []);
    assert.equal(started, 0);
  });
});
