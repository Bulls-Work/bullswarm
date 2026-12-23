// Caps fixes from the strict Opus review khtijs (out/caps-review/spec.md):
// failing-first tests for F1-F5. Every test runs in a throwaway bullswarm dir
// with injected workers; the only child processes are plain `node` processes
// running src/lib/caps.js against that temp dir (never a worker CLI, never
// ~/.bullswarm).
//
// New seams these tests need (the implementer adds exactly these):
//
//   acquireCallerSlot({ listSlotsFn })  F1. Injectable option, default
//       `listSlots`, called as `listSlotsFn(bullswarmDir, { now, alive })` for
//       every slot listing acquireCallerSlot makes while it decides, and
//       awaited inside the critical section, so a test can yield there and
//       let a second acquirer try the lock between the list and the mark.
//       The decide (list, count admitted, find position) and the mark (write
//       `admitted: true`) must run inside one cross-process critical section
//       (a lock in the bullswarm dir). The lock is NOT re-entrant per pid: a
//       second acquirer in the same process waits for it like any other (the
//       deterministic tests run both acquirers in one process), retrying
//       through the injected `sleep`.
//
//   acquireCallerSlot({ noWait: true })  F4. Inside the critical section, a
//       caller with no free slot is refused instead of queued: the call
//       returns `{ refused: true, refusal, group, max }` where `refusal` is the
//       same line noWaitRefusal() prints, leaves no slot file behind, never
//       calls onQueued and never sleeps.
//
//   dispatchV2Action({ noWait: true })  F4. Passes `noWait` to
//       acquireCallerSlot; a refusal ends the dispatch with
//       `{ ok: false, failureKind: 'capped', why: <refusal without "✗ ">,
//       attempts: [] }` and no worker starts. `bullswarm run --no-wait` sets it
//       (the launch check stays as the fast path).
import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  acquireCallerSlot, callerCap, listSlots, normalizeCaps, slotsDir, writeCaps,
} from '../src/lib/caps.js';
import { isProcessAlive, registerAssignment, releaseAssignment } from '../src/lib/assignments.js';
import { pickPool } from '../src/lib/route.js';
import { runStepRequest } from '../src/lib/run-step.js';
import { cmdRun, parseArgs } from '../src/cli.js';
import { dispatchV2Action } from '../src/workflow/v2-dispatch.js';
import { runOneStep } from '../src/workflow/run-one-step.js';
import { recordGoalCaller } from '../src/workflow/goal.js';

const CAPS_URL = new URL('../src/lib/caps.js', import.meta.url).href;
const tick = () => new Promise((resolve) => { setTimeout(resolve, 2); });

function home(prefix = 'bs-caps-review-') {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function caps(callers = {}, pools = {}, extra = {}) {
  return normalizeCaps({ callers, pools, ...extra });
}

/** Env for a child `node`: never nested, never a real home. */
function childEnv(dir, extra = {}) {
  const env = { ...process.env, HOME: dir, BULLSWARM_HOME: dir, NO_COLOR: '1', ...extra };
  delete env.BULLSWARM_DEPTH;
  delete env.BULLSWARM_CALLER;
  return env;
}

/** A child `node` running an ESM snippet; resolves {code, stdout, stderr}. */
function runChild(code, env, { onStdout = null, timeoutMs = 8_000 } = {}) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; onStdout?.(stdout); });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const done = new Promise((resolve) => {
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('exit', (exitCode, signal) => { clearTimeout(timer); resolve({ code: exitCode, signal, stdout, stderr }); });
  });
  return { child, done };
}

// --- F1: cap of 1 never admits two steps that arrive together ---------------------

test('F1: a step whose file lands between another\'s list and mark is not admitted too (deterministic, listSlotsFn seam)', async () => {
  const dir = home();
  try {
    writeCaps(dir, caps({ lead: { max: 1 } }));
    const caller = { name: 'lead', cwd: '/w' };
    // B arrived first (earlier arrival time) but its slot file lands only after
    // A has listed the slots and before A writes its admitted mark.
    let bPromise = null;
    const listSlotsFn = (bullswarmDir, opts) => {
      const seen = listSlots(bullswarmDir, opts);
      if (!bPromise) {
        bPromise = acquireCallerSlot({ bullswarmDir: dir, caller, arrival: () => 1, sleep: tick, pollMs: 1 });
      }
      return seen;
    };
    const a = await acquireCallerSlot({ bullswarmDir: dir, caller, arrival: () => 2, sleep: tick, pollMs: 1, listSlotsFn });
    assert.ok(bPromise, 'acquireCallerSlot lists slots through the injected listSlotsFn seam');
    let bDone = false;
    bPromise.then(() => { bDone = true; });
    for (let i = 0; i < 15; i += 1) await tick();
    const admitted = listSlots(dir).filter((slot) => slot.admitted === true);
    assert.equal(admitted.length, 1, 'cap of 1: exactly one slot is admitted');
    assert.equal(bDone, false, 'the second step waits while the first holds the only slot');
    a.release();
    const b = await bPromise;
    assert.equal(b.group, 'lead');
    assert.equal(b.queued, true, 'the second step started only after the first released');
    b.release();
    assert.equal(listSlots(dir).length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// The red proof of the lock itself, with an explicit yield between list and
// mark. A lists (and sees no B), then awaits a tick inside its critical section
// while B is started. With the lock, B cannot list until A has marked itself
// admitted and released; without it, B lists during A's yield and both admit
// themselves. Probed: with lockSlots made to return null at once, this test
// double-admits every run, as does the earlier seam test (whose list now runs
// inside the same awaited seam).
test('F1: the slots lock keeps a second decider out between the first list and mark (deterministic, async listSlotsFn seam)', async () => {
  const dir = home();
  try {
    writeCaps(dir, caps({ lead: { max: 1 } }));
    const caller = { name: 'lead', cwd: '/w' };
    let bPromise = null;
    const listSlotsFn = async (bullswarmDir, opts) => {
      const seen = listSlots(bullswarmDir, opts);
      if (!bPromise) {
        bPromise = acquireCallerSlot({ bullswarmDir: dir, caller, arrival: () => 1, sleep: tick, pollMs: 1 });
        // B runs here, between A's list and A's mark: only the lock can stop it.
        await tick();
      }
      return seen;
    };
    const a = await acquireCallerSlot({ bullswarmDir: dir, caller, arrival: () => 2, sleep: tick, pollMs: 1, listSlotsFn });
    assert.ok(bPromise, 'acquireCallerSlot lists slots through the injected listSlotsFn seam');
    let bDone = false;
    bPromise.then(() => { bDone = true; });
    for (let i = 0; i < 15; i += 1) await tick();
    const admitted = listSlots(dir).filter((slot) => slot.admitted === true);
    assert.equal(admitted.length, 1, 'the lock held B out of the critical section: exactly one slot is admitted');
    assert.equal(bDone, false, 'B is still waiting, not admitted beside A');
    a.release();
    const b = await bPromise;
    assert.equal(b.group, 'lead');
    assert.equal(b.queued, true, 'B started only after A released');
    b.release();
    assert.equal(listSlots(dir).length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Hold-validation on the fixed build: 8 node processes contending for a cap-1
// slot never hold it together under the lock. On the unfixed build it is a
// probabilistic red proof, not a reliable one: it depends on machine speed and
// load. The review measured it red on 3/3, 5/5 and 5/9 runs against main's
// caps.js (1-3 violations in 96 rounds), but the round-1 fixer saw it pass
// once on d61fffe, so a green stress run on broken code is possible. The
// deterministic async listSlotsFn test above is the guaranteed red proof.
test('F1: 8 node processes at a cap of 1 over several rounds never hold the slot together (stress)', async () => {
  const dir = home('bs-caps-stress-');
  try {
    writeCaps(dir, caps({ lead: { max: 1 } }));
    const PROCS = 8;
    const ROUNDS = 12;
    const ROUND_MS = 180;
    const start = Date.now() + 900;
    const code = `
      import { acquireCallerSlot } from ${JSON.stringify(CAPS_URL)};
      import { closeSync, openSync, unlinkSync } from 'node:fs';
      import { join } from 'node:path';
      const dir = process.env.CAPS_DIR;
      const start = Number(process.env.CAPS_START);
      const rounds = Number(process.env.CAPS_ROUNDS);
      const roundMs = Number(process.env.CAPS_ROUND_MS);
      const holder = join(dir, 'holder');
      const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
      // caps.js sleeps on unref'd timers; keep this process alive while it waits.
      const keepAlive = setInterval(() => {}, 1000);
      let violations = 0; let acquired = 0; let uncapped = 0;
      for (let r = 0; r < rounds; r += 1) {
        const at = start + r * roundMs;
        if (Date.now() < at - 3) await sleep(at - 3 - Date.now());
        while (Date.now() < at) { /* line up the arrivals of every process */ }
        const slot = await acquireCallerSlot({ bullswarmDir: dir, caller: { name: 'lead', cwd: '/w' }, pollMs: 2 });
        if (slot.group !== 'lead') uncapped += 1;
        let mine = false;
        try { closeSync(openSync(holder, 'wx')); mine = true; }
        catch (err) { if (err.code === 'EEXIST') violations += 1; else throw err; }
        acquired += 1;
        await sleep(3);
        if (mine) unlinkSync(holder);
        slot.release();
      }
      clearInterval(keepAlive);
      process.stdout.write(JSON.stringify({ violations, acquired, uncapped }));
    `;
    const env = childEnv(dir, {
      CAPS_DIR: dir, CAPS_START: String(start), CAPS_ROUNDS: String(ROUNDS), CAPS_ROUND_MS: String(ROUND_MS),
    });
    const results = await Promise.all(Array.from({ length: PROCS }, () => runChild(code, env, { timeoutMs: 60_000 }).done)); // only ends a hang: a busy machine needs over 8 s
    let violations = 0; let acquired = 0; let uncapped = 0;
    for (const result of results) {
      assert.equal(result.code, 0, `child exited cleanly: ${result.stderr}`);
      const counts = JSON.parse(result.stdout);
      violations += counts.violations; acquired += counts.acquired; uncapped += counts.uncapped;
    }
    assert.equal(uncapped, 0, 'every child was capped');
    assert.equal(acquired, PROCS * ROUNDS, 'every child got the slot every round');
    assert.equal(violations, 0, 'two processes held the cap-1 slot at the same time');
    assert.equal(listSlots(dir).length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// --- F1: the stale-lock break (dead owner, aged lock) -----------------------------

/** Plant the slots lock with an owner and, optionally, an old mtime. */
function plantLock(dir, owner, { ageMs = 0 } = {}) {
  const lockDir = join(slotsDir(dir), '.lock');
  mkdirSync(lockDir, { recursive: true });
  if (owner) writeFileSync(join(lockDir, 'owner.json'), `${JSON.stringify(owner)}\n`);
  if (ageMs > 0) {
    const when = new Date(Date.now() - ageMs);
    utimesSync(lockDir, when, when);
  }
  return lockDir;
}

test('F1: a lock whose owner pid is dead is broken at once, before any retry sleep', async () => {
  const dir = home();
  try {
    writeCaps(dir, caps({ lead: { max: 1 } }));
    // Above every kernel's pid_max (Linux 2^22, macOS 99998), so it is dead.
    const deadPid = 1 << 30;
    assert.equal(isProcessAlive(deadPid), false, 'the planted pid is dead');
    plantLock(dir, { pid: deadPid, at: Date.now() });
    let sleeps = 0;
    const slot = await acquireCallerSlot({
      bullswarmDir: dir, caller: { name: 'lead', cwd: '/w' }, pollMs: 1,
      shouldCancel: () => sleeps > 50,
      sleep: async () => { sleeps += 1; await tick(); },
    });
    assert.equal(slot.group, 'lead', 'the dead owner\'s lock was broken, not waited out');
    assert.equal(sleeps, 0, 'broken before the first lock retry sleep');
    slot.release();
    assert.equal(listSlots(dir).length, 0);
    assert.equal(existsSync(join(slotsDir(dir), '.lock')), false, 'no lock left behind');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('F1: a lock older than the stale window is broken even when its owner pid is alive', async () => {
  const dir = home();
  try {
    writeCaps(dir, caps({ lead: { max: 1 } }));
    // pid 1 is alive (or EPERM: alive) and is never this process.
    assert.equal(isProcessAlive(1), true, 'pid 1 is alive');
    plantLock(dir, { pid: 1, at: Date.now() - 30_000 }, { ageMs: 30_000 });
    let sleeps = 0;
    const slot = await acquireCallerSlot({
      bullswarmDir: dir, caller: { name: 'lead', cwd: '/w' }, pollMs: 1,
      shouldCancel: () => sleeps > 50,
      sleep: async () => { sleeps += 1; await tick(); },
    });
    assert.equal(slot.group, 'lead', 'the aged lock was broken by age, not waited out');
    assert.equal(sleeps, 0, 'broken before the first lock retry sleep');
    slot.release();
    assert.equal(listSlots(dir).length, 0);
    assert.equal(existsSync(join(slotsDir(dir), '.lock')), false, 'no lock left behind');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('F1: a fresh lock held by a live pid is waited out, never broken', async () => {
  const dir = home();
  try {
    writeCaps(dir, caps({ lead: { max: 1 } }));
    const lockDir = plantLock(dir, { pid: 1, at: Date.now() });
    let sleeps = 0;
    const slot = await acquireCallerSlot({
      bullswarmDir: dir, caller: { name: 'lead', cwd: '/w' }, pollMs: 1,
      shouldCancel: () => sleeps >= 2,
      sleep: async () => { sleeps += 1; await tick(); },
    });
    assert.equal(slot.cancelled, true);
    assert.ok(sleeps >= 2, 'it waited through the lock retry sleeps');
    assert.ok(existsSync(join(lockDir, 'owner.json')), 'the live holder\'s lock was not removed');
    assert.equal(listSlots(dir).length, 0, 'the cancelled slot was removed');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('F1: a fresh lock swapped in during the stale check is restored, not renamed away', async () => {
  const dir = home();
  try {
    writeCaps(dir, caps({ lead: { max: 1 } }));
    const deadPid = 1 << 30;
    const lockDir = plantLock(dir, { pid: deadPid, at: Date.now() });
    const fresh = { pid: 1, at: Date.now() };
    let swapped = false;
    let sleeps = 0;
    const slot = await acquireCallerSlot({
      bullswarmDir: dir, caller: { name: 'lead', cwd: '/w' }, pollMs: 1,
      shouldCancel: () => sleeps >= 2,
      sleep: async () => { sleeps += 1; await tick(); },
      // Swap a fresh live owner in exactly inside the read -> rename window.
      alive: (pid) => {
        if (pid === deadPid && !swapped) {
          swapped = true;
          writeFileSync(join(lockDir, 'owner.json'), `${JSON.stringify(fresh)}\n`);
        }
        return isProcessAlive(pid);
      },
    });
    assert.equal(swapped, true, 'the fresh lock was swapped in during the stale check');
    assert.equal(slot.cancelled, true, 'the acquirer waited on the restored fresh lock');
    assert.ok(sleeps >= 2, 'it slept while the fresh holder kept the lock');
    assert.equal(existsSync(lockDir), true, 'the fresh lock is still there');
    assert.deepEqual(JSON.parse(readFileSync(join(lockDir, 'owner.json'), 'utf8')), fresh);
    assert.equal(listSlots(dir).length, 0, 'the cancelled slot was removed');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('F1: an owner-less lock is broken after a short grace, not the full stale window', async () => {
  const dir = home();
  try {
    writeCaps(dir, caps({ lead: { max: 1 } }));
    plantLock(dir, null, { ageMs: 3_000 });
    let sleeps = 0;
    const slot = await acquireCallerSlot({
      bullswarmDir: dir, caller: { name: 'lead', cwd: '/w' }, pollMs: 1,
      shouldCancel: () => sleeps > 5,
      sleep: async () => { sleeps += 1; await tick(); },
    });
    assert.equal(slot.group, 'lead', 'the owner-less lock was broken, not waited out');
    assert.equal(sleeps, 0, 'broken before the first lock retry sleep');
    slot.release();
    assert.equal(existsSync(join(slotsDir(dir), '.lock')), false, 'no lock left behind');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('F1: a fresh owner-less lock is given its grace, not broken at once', async () => {
  const dir = home();
  try {
    writeCaps(dir, caps({ lead: { max: 1 } }));
    const lockDir = plantLock(dir, null);
    let sleeps = 0;
    const slot = await acquireCallerSlot({
      bullswarmDir: dir, caller: { name: 'lead', cwd: '/w' }, pollMs: 1,
      shouldCancel: () => sleeps >= 1,
      sleep: async () => { sleeps += 1; await tick(); },
    });
    assert.equal(slot.cancelled, true);
    assert.ok(sleeps >= 1, 'it waited through the grace');
    assert.equal(existsSync(lockDir), true, 'the fresh owner-less lock was not removed');
    assert.equal(listSlots(dir).length, 0, 'the cancelled slot was removed');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('F1: a holder whose lock was broken and re-taken does not remove the new holder\'s lock when it unlocks', async () => {
  const dir = home();
  try {
    writeCaps(dir, caps({ lead: { max: 1 } }));
    const caller = { name: 'lead', cwd: '/w' };
    const lockDir = join(slotsDir(dir), '.lock');
    // The second contender's token, as if it broke this holder's stale-looking
    // lock and re-took the same path while the holder was inside its critical
    // section (pid 1 is alive, so the new lock looks fresh).
    const newOwner = { pid: 1, at: 12345 };
    let retaken = false;
    const listSlotsFn = (bullswarmDir, opts) => {
      const seen = listSlots(bullswarmDir, opts);
      if (!retaken) {
        retaken = true;
        writeFileSync(join(lockDir, 'owner.json'), `${JSON.stringify(newOwner)}\n`);
      }
      return seen;
    };
    // Since cf review bqsuz2 a holder that lost its lock before its mark
    // committed takes the mark back and waits; cancel that wait here.
    const holder = await acquireCallerSlot({ bullswarmDir: dir, caller, sleep: tick, pollMs: 1, listSlotsFn, shouldCancel: () => retaken });
    assert.equal(holder.cancelled, true, 'a holder that lost its lock is not admitted');
    assert.equal(retaken, true, 'the lock changed hands inside the holder\'s critical section');
    assert.equal(existsSync(lockDir), true, 'the unlock left the new holder\'s lock in place');
    assert.deepEqual(JSON.parse(readFileSync(join(lockDir, 'owner.json'), 'utf8')), newOwner);
    holder.release();
    assert.equal(listSlots(dir).length, 0, 'the holder\'s own slot file was still released');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// --- dispatch helpers (as tests/caps.test.js) -------------------------------------

const action = { id: 'look', lane: 'analyze', effort: 'low' };
const connector = (name) => ({
  name, lanes: ['analyze', 'build', 'chore'], enabled: true, spawn: { cmd: ['fake'] },
  modelSelection: { flag: '--model' }, strategyAssignments: { low: { pool: name, model: 'gpt-5.6-luna' } },
});
const good = { ok: true, why: 'done', meta: { exitCode: 0, wallSec: 1, usage: { totalTokens: 10 } } };

function deps(watchOnce, extra = {}) {
  const core = { config: { depthLimit: 2 }, pools: {}, incumbents: {}, decisionLog: [] };
  return {
    watchOnce,
    loadState: () => structuredClone(core),
    saveState: (_dir, next) => Object.assign(core, structuredClone(next)),
    uuid: () => 'session-fixed',
    sleep: tick,
    capsPollMs: 1,
    ...extra,
  };
}

function runDirFor(root, name, caller) {
  const runDir = join(root, 'workflows', name);
  mkdirSync(runDir, { recursive: true });
  recordGoalCaller(runDir, caller);
  return runDir;
}

function dispatchArgs(root, runDir, id, extra = {}) {
  return {
    action: { ...action, id }, taskText: 'look', targetDir: root,
    paths: { taskFile: join(root, `task-${id}.md`), outFile: join(root, `out-${id}.md`) },
    pools: [connector('luna-1')], bullswarmDir: root, runDir, maxMechanicalRetries: 0, refreshPools: async () => null, ...extra,
  };
}

// --- F2: pool cap waits when the router refuses every open pool --------------------

/** A router that refuses luna-2 (as if off its lane) and routes luna-1 normally. */
const refusesLuna2 = (lane, pools, opts) => (pools.some((p) => p.name === 'luna-1')
  ? pickPool(lane, pools.filter((p) => p.name === 'luna-1'), opts)
  : { pick: null, why: 'refused: luna-2 cannot take this step (test router)', candidates: [] });

test('F2: a step waits when its pool is at cap and the router refuses every other open pool', async () => {
  const root = home('bs-caps-f2-');
  try {
    writeCaps(root, caps({}, { 'luna-1': 1 }));
    const busy = registerAssignment(root, { pool: 'luna-1', lane: 'analyze', effort: 'low', source: 'run' });
    const queued = [];
    let polls = 0;
    const result = await dispatchV2Action({
      ...dispatchArgs(root, null, 'waits', { pools: [connector('luna-1'), connector('luna-2')] }),
      onQueued: (event) => queued.push(event),
      shouldCancel: () => polls > 50,
      dependencies: deps(async () => good, {
        pickPool: refusesLuna2,
        // The busy attempt on luna-1 ends while this step waits.
        sleep: async () => { polls += 1; if (polls === 2) releaseAssignment(root, busy.id); await tick(); },
      }),
    });
    assert.equal(result.ok, true, `waited instead of failing (got failureKind ${result.failureKind}: ${result.why ?? ''})`);
    assert.equal(result.attempts[0].pool, 'luna-1');
    assert.ok(polls >= 2, 'it slept through the injected sleep');
    assert.deepEqual(queued[0], { kind: 'pool', pools: [{ pool: 'luna-1', running: 1, max: 1 }] });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('F2: with no pool cap, a router that refuses every pool still fails at once (no-cap path unchanged)', async () => {
  const root = home('bs-caps-f2-nocap-');
  try {
    let polls = 0;
    let started = false;
    const result = await dispatchV2Action({
      ...dispatchArgs(root, null, 'refused', { pools: [connector('luna-2')] }),
      shouldCancel: () => polls > 50,
      dependencies: deps(async () => { started = true; return good; }, {
        pickPool: refusesLuna2,
        sleep: async () => { polls += 1; await tick(); },
      }),
    });
    assert.equal(result.ok, false);
    assert.equal(started, false);
    assert.equal(polls, 0, 'no wait without a pool cap');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('F2: a capped pool the router refuses even once its slot frees fails the step at once instead of waiting', async () => {
  const root = home('bs-caps-f2-exit-');
  try {
    writeCaps(root, caps({}, { 'luna-1': 1 }));
    const busy = registerAssignment(root, { pool: 'luna-1', lane: 'analyze', effort: 'low', source: 'run' });
    const queued = [];
    let polls = 0;
    let started = false;
    const result = await dispatchV2Action({
      ...dispatchArgs(root, null, 'exit', { pools: [connector('luna-1'), connector('luna-2')] }),
      onQueued: (event) => queued.push(event),
      shouldCancel: () => polls > 50,
      dependencies: deps(async () => { started = true; return good; }, {
        // The router refuses luna-2 while luna-1 is capped, then refuses the
        // freed luna-1 too: same shape as on the no-cap path.
        pickPool: () => ({ pick: null, why: 'refused: no pool can take this step (test router)', candidates: [] }),
        // The busy attempt on luna-1 ends during the first cap wait.
        sleep: async () => { polls += 1; if (polls === 1) releaseAssignment(root, busy.id); await tick(); },
      }),
    });
    assert.equal(result.ok, false, `stopped waiting and failed (got ok with ${result.attempts.length} attempt(s))`);
    assert.equal(result.status, 'failed', `fails as on the no-cap path (got ${result.status})`);
    assert.equal(result.failureKind, 'unavailable');
    assert.deepEqual(result.attempts, []);
    assert.equal(started, false, 'no worker started');
    // Since review th5dka on #157 the router is asked about luna-1 as it will
    // be once its slot frees; it refuses that too, so the step fails at once
    // instead of waiting one poll first.
    assert.equal(polls, 0, `no wait for a slot the router would refuse (${polls} polls)`);
    assert.deepEqual(queued, []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// Found live on 28 Nov: a personal pool was set to max 0 and a step that
// only that pool could take sat queued for two hours with no wake. A cap of 0
// closes the pool: it never opens, so nothing waits for it.
test('a pool capped at 0 is closed: a step only it could take fails at once instead of waiting', async () => {
  const root = home('bs-caps-zero-');
  try {
    writeCaps(root, caps({}, { 'luna-1': 0 }));
    const queued = [];
    let polls = 0;
    let started = false;
    const result = await dispatchV2Action({
      ...dispatchArgs(root, null, 'closed', { pools: [connector('luna-1')] }),
      onQueued: (event) => queued.push(event),
      shouldCancel: () => polls > 50,
      dependencies: deps(async () => { started = true; return good; }, { sleep: async () => { polls += 1; await tick(); } }),
    });
    assert.equal(polls, 0, 'never waits for a closed pool');
    assert.deepEqual(queued, []);
    assert.equal(started, false);
    assert.equal(result.ok, false);
    assert.equal(result.failureKind, 'unavailable');
    assert.match(result.why ?? result.verdict?.why ?? '', /luna-1.*(closed|cap 0)/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a pool capped at 0 is left out of the pick; the step runs on another pool', async () => {
  const root = home('bs-caps-zero-other-');
  try {
    writeCaps(root, caps({}, { 'luna-1': 0 }));
    let polls = 0;
    const result = await dispatchV2Action({
      ...dispatchArgs(root, null, 'other', { pools: [connector('luna-1'), connector('luna-2')] }),
      shouldCancel: () => polls > 50,
      dependencies: deps(async () => good, { sleep: async () => { polls += 1; await tick(); } }),
    });
    assert.equal(result.ok, true, `${result.failureKind}: ${result.why ?? ''}`);
    assert.equal(result.attempts[0].pool, 'luna-2');
    assert.equal(polls, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// --- F3: an unlisted name falls through to pane, cwd, then default -----------------

test('F3: a --caller name with no entry falls through to the pane, then the cwd prefix, then the default', () => {
  const c = caps({
    pane: { max: 1, panes: ['w6:p1'] },
    repo: { max: 3, cwdPrefixes: ['/r'] },
    named: { max: 4 },
  }, {}, { default: 2 });
  assert.deepEqual(callerCap(c, { name: 'named', herdrPane: 'w6:p1', cwd: '/r/x' }), { group: 'named', max: 4, source: 'name' },
    'a name with an entry still wins');
  assert.deepEqual(callerCap(c, { name: 'unlisted', herdrPane: 'w6:p1', cwd: '/r/x' }), { group: 'pane', max: 1, source: 'pane' },
    'an unlisted name does not escape its pane cap');
  assert.deepEqual(callerCap(c, { name: 'unlisted', herdrPane: 'w9:p9', cwd: '/r/x' }), { group: 'repo', max: 3, source: 'cwd' },
    'an unlisted name does not escape its directory cap');
  assert.deepEqual(callerCap(c, { name: 'unlisted', cwd: '/elsewhere' }), { group: 'unlisted', max: 2, source: 'default' },
    'only then the default cap, keyed by the name');
  const noDefault = caps({ repo: { max: 3, cwdPrefixes: ['/r'] } });
  assert.deepEqual(callerCap(noDefault, { name: 'unlisted', cwd: '/r/x' }), { group: 'repo', max: 3, source: 'cwd' });
  assert.equal(callerCap(noDefault, { name: 'unlisted', cwd: '/elsewhere' }).max, null, 'no match and no default: uncapped');
});

// --- F4: --no-wait is decided inside slot acquisition -------------------------------

test('F4: acquireCallerSlot with noWait refuses instead of queueing and leaves no slot behind', async () => {
  const dir = home();
  try {
    writeCaps(dir, caps({ lead: { max: 1 } }));
    const caller = { name: 'lead', cwd: '/w' };
    const held = await acquireCallerSlot({ bullswarmDir: dir, caller, sleep: tick, pollMs: 1 });
    const queued = [];
    let polls = 0;
    const refused = await acquireCallerSlot({
      bullswarmDir: dir, caller, noWait: true, pollMs: 1,
      sleep: async () => { polls += 1; await tick(); },
      shouldCancel: () => polls > 5,
      onQueued: (event) => queued.push(event),
    });
    assert.equal(refused.refused, true, 'refused, not queued');
    assert.match(refused.refusal ?? '', /not started \(--no-wait\): caller lead already has 1 step running or queued and its cap is 1/);
    assert.deepEqual(queued, [], 'never reported as queued');
    assert.equal(listSlots(dir).length, 1, 'only the held slot remains');
    held.release();
    const free = await acquireCallerSlot({ bullswarmDir: dir, caller, noWait: true, sleep: tick, pollMs: 1 });
    assert.equal(free.group, 'lead', 'with a free slot noWait takes it');
    assert.notEqual(free.refused, true);
    free.release();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('F4: dispatch with noWait ends capped instead of queueing when the caller is at its cap', async () => {
  const root = home('bs-caps-f4-');
  try {
    writeCaps(root, caps({ lead: { max: 1 } }));
    const caller = { name: 'lead', cwd: '/w' };
    const held = await acquireCallerSlot({ bullswarmDir: root, caller, sleep: tick, pollMs: 1 });
    let started = false;
    let polls = 0;
    const result = await dispatchV2Action({
      ...dispatchArgs(root, runDirFor(root, 'r1', caller), 'nowait'),
      noWait: true,
      shouldCancel: () => polls > 5,
      dependencies: deps(async () => { started = true; return good; }, { sleep: async () => { polls += 1; await tick(); } }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.failureKind, 'capped', `ends capped (got ${result.failureKind})`);
    assert.match(result.why ?? '', /not started \(--no-wait\)/);
    assert.deepEqual(result.attempts, []);
    assert.equal(started, false, 'no worker started');
    assert.equal(listSlots(root).length, 1, 'only the held slot remains');
    held.release();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('F4: cmdRun carries --no-wait into runOneStep, and leaves it out without the flag', async () => {
  const root = home('bs-caps-f4-cli-');
  const saved = { home: process.env.BULLSWARM_HOME, depth: process.env.BULLSWARM_DEPTH, log: console.log, error: console.error };
  try {
    const repo = join(root, 'repo');
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(root, 'state.json'), `${JSON.stringify({
      version: 1, pools: {}, incumbents: {}, decisionLog: [],
      config: { depthLimit: 2, callerName: 'claude-code', testFixturesMigrated: true },
    }, null, 2)}\n`);
    process.env.BULLSWARM_HOME = root;
    delete process.env.BULLSWARM_DEPTH;
    console.log = () => {};
    console.error = () => {};
    const calls = [];
    const run = async (args) => {
      const opts = parseArgs(['--add-dir', repo, '--lane', 'analyze', '--prompt', 'look', ...args]);
      const code = await cmdRun(opts, {
        buildPools: async () => ({ pools: [] }),
        refreshStrategy: async () => {},
        runOneStep: async (input) => { calls.push(input); return { ok: true, why: 'ok' }; },
      });
      assert.equal(code, 0);
    };
    await run(['--no-wait']);
    await run([]);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].noWait, true, 'run --no-wait reaches runOneStep');
    assert.equal(Object.hasOwn(calls[1], 'noWait'), false, 'without --no-wait nothing is carried');
  } finally {
    console.log = saved.log;
    console.error = saved.error;
    if (saved.home === undefined) delete process.env.BULLSWARM_HOME; else process.env.BULLSWARM_HOME = saved.home;
    if (saved.depth === undefined) delete process.env.BULLSWARM_DEPTH; else process.env.BULLSWARM_DEPTH = saved.depth;
    rmSync(root, { recursive: true, force: true });
  }
});

test('F4: runOneStep carries noWait into the step dispatch', async () => {
  const root = home('bs-caps-f4-step-');
  try {
    const repo = join(root, 'repo');
    mkdirSync(repo, { recursive: true });
    const { request, error } = runStepRequest({ lane: 'analyze', prompt: 'look', 'add-dir': repo });
    assert.equal(error, undefined);
    const seen = [];
    const result = await runOneStep({
      bullswarmDir: root, request, pools: [], noWait: true,
      dependencies: {
        dispatchV2Action: async (options) => {
          seen.push(options.noWait);
          const files = options.paths(1);
          writeFileSync(files.taskFile, options.taskText);
          writeFileSync(files.outFile, 'looked\n');
          const record = {
            ordinal: 1, pool: 'fake-pool', model: 'fake-model', status: 'succeeded',
            startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
            taskFile: files.taskFile, outFile: files.outFile, failureKind: null,
          };
          options.onAttempt?.('started', record);
          options.onAttempt?.('finished', record);
          return { ok: true, status: 'succeeded', attempts: [record], verdict: { ok: true, outFile: files.outFile } };
        },
      },
    });
    assert.deepEqual(seen, [true], 'noWait reaches dispatchV2Action');
    assert.equal(result.ok, true, result.why);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// --- F5: missing coverage ---------------------------------------------------------

test('F5: a step keeps its caller slot through a mechanical retry and releases it once', async () => {
  const root = home('bs-caps-f5-retry-');
  try {
    writeCaps(root, caps({ lead: { max: 1 } }));
    const caller = { name: 'lead', cwd: '/w' };
    const stalled = { ok: false, failureKind: 'stalled', why: 'stalled: no output', meta: { exitCode: null, wallSec: 2 } };
    let acquires = 0;
    let releases = 0;
    const seen = [];
    const answers = [stalled, good];
    const result = await dispatchV2Action({
      ...dispatchArgs(root, runDirFor(root, 'r1', caller), 'retried', {
        pools: [connector('luna-1'), connector('luna-2')], maxMechanicalRetries: 1,
      }),
      dependencies: deps(async () => {
        seen.push(listSlots(root).filter((slot) => slot.group === 'lead').map((slot) => ({ id: slot.id, admitted: slot.admitted })));
        return answers.shift() ?? good;
      }, {
        acquireCallerSlot: async (args) => {
          acquires += 1;
          const slot = await acquireCallerSlot(args);
          return { ...slot, release() { releases += 1; slot.release(); } };
        },
      }),
    });
    assert.equal(result.ok, true);
    assert.equal(result.attempts.length, 2, 'one stall, one retry');
    assert.equal(seen.length, 2);
    assert.equal(seen[0].length, 1, 'one slot held during the first attempt');
    assert.equal(seen[0][0].admitted, true);
    assert.deepEqual(seen[1], seen[0], 'the same slot held during the retry');
    assert.equal(acquires, 1, 'acquired once');
    assert.equal(releases, 1, 'released once');
    assert.equal(listSlots(root).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('F5: a killed holder\'s slot is freed (dead pid pruned) and a waiter starts', async () => {
  const dir = home('bs-caps-f5-kill-');
  try {
    writeCaps(dir, caps({ lead: { max: 1 } }));
    const code = `
      import { acquireCallerSlot } from ${JSON.stringify(CAPS_URL)};
      const slot = await acquireCallerSlot({ bullswarmDir: process.env.CAPS_DIR, caller: { name: 'lead', cwd: '/w' } });
      process.stdout.write(slot.group === 'lead' ? 'held\\n' : 'uncapped\\n');
      setInterval(() => {}, 1000);
    `;
    let heldResolve;
    const heldSeen = new Promise((resolve) => { heldResolve = resolve; });
    const holder = runChild(code, childEnv(dir, { CAPS_DIR: dir }), { onStdout: (out) => { if (out.includes('\n')) heldResolve(out.trim()); } });
    assert.equal(await heldSeen, 'held', 'the child holds the only slot');
    let started = false;
    const waiter = acquireCallerSlot({ bullswarmDir: dir, caller: { name: 'lead', cwd: '/w' }, sleep: tick, pollMs: 1 })
      .then((slot) => { started = true; return slot; });
    for (let i = 0; i < 10; i += 1) await tick();
    assert.equal(started, false, 'the waiter queues behind the live child');
    holder.child.kill('SIGKILL');
    const exit = await holder.done;
    assert.equal(exit.signal, 'SIGKILL');
    const slot = await waiter;
    assert.equal(slot.group, 'lead');
    assert.equal(slot.queued, true, 'it waited, then started once the dead holder was pruned');
    assert.equal(listSlots(dir).length, 1, 'only the waiter\'s slot remains');
    slot.release();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// cf review rr7k7a (28 Nov): unlockSlots read the owner, then removed the
// directory; a contender that took the path in between lost its lock. The
// hook below makes a new holder take the lock right after unlock reads an
// owner file, the narrowest form of that race.
test('F1: a lock taken by a new holder between unlock\'s owner read and its remove is kept', async () => {
  const { default: fs } = await import('node:fs');
  const { syncBuiltinESMExports } = await import('node:module');
  const dir = home();
  const realRead = fs.readFileSync;
  try {
    writeCaps(dir, caps({ lead: { max: 1 } }));
    const caller = { name: 'lead', cwd: '/w' };
    const lockDir = join(slotsDir(dir), '.lock');
    const newOwner = { pid: 1, at: 777 };
    let armed = false;
    let fired = false;
    fs.readFileSync = function patched(path, ...rest) {
      const out = realRead.call(this, path, ...rest);
      if (armed && !fired && String(path).endsWith('owner.json')) {
        fired = true;
        // A new holder takes the slots lock path: re-taken in place if it is
        // still there, or freshly made if the unlock already moved it away.
        mkdirSync(lockDir, { recursive: true });
        writeFileSync(join(lockDir, 'owner.json'), `${JSON.stringify(newOwner)}\n`);
      }
      return out;
    };
    syncBuiltinESMExports();
    const listSlotsFn = (bullswarmDir, opts) => {
      const seen = listSlots(bullswarmDir, opts);
      armed = true;
      return seen;
    };
    const holder = await acquireCallerSlot({ bullswarmDir: dir, caller, sleep: tick, pollMs: 1, listSlotsFn });
    fs.readFileSync = realRead;
    syncBuiltinESMExports();
    assert.equal(fired, true, 'the unlock read an owner file');
    assert.equal(existsSync(lockDir), true, 'the new holder\'s lock is still there');
    assert.deepEqual(JSON.parse(readFileSync(join(lockDir, 'owner.json'), 'utf8')), newOwner);
    holder.release();
  } finally {
    fs.readFileSync = realRead;
    syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('F4: the capped refusal carries status failed, like the other failure returns', async () => {
  const root = home('bs-caps-f4-');
  try {
    writeCaps(root, caps({ lead: { max: 1 } }));
    const caller = { name: 'lead', cwd: '/w' };
    const held = await acquireCallerSlot({ bullswarmDir: root, caller, sleep: tick, pollMs: 1 });
    const result = await dispatchV2Action({
      ...dispatchArgs(root, runDirFor(root, 'r1', caller), 'nowait-status'),
      noWait: true,
      dependencies: deps(async () => good),
    });
    assert.equal(result.failureKind, 'capped');
    assert.equal(result.status, 'failed');
    held.release();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// cf review 4zggi2 (28 Nov): unlocking a lock that is already another
// holder's (C1, after a stale break) must not move it aside at all: if a third
// contender (C2) takes the freed path in that window, the put-back fails and
// C1's lock would be deleted while C1 still holds it.
test('F1: unlock never moves aside a lock that is already another holder\'s', async () => {
  const { default: fs } = await import('node:fs');
  const { syncBuiltinESMExports } = await import('node:module');
  const dir = home();
  const realRename = fs.renameSync;
  try {
    writeCaps(dir, caps({ lead: { max: 1 } }));
    const caller = { name: 'lead', cwd: '/w' };
    const lockDir = join(slotsDir(dir), '.lock');
    const c1 = { pid: 1, at: 111 };
    const c2 = { pid: 1, at: 222 };
    let retaken = false;
    fs.renameSync = function patched(from, to, ...rest) {
      const out = realRename.call(this, from, to, ...rest);
      if (retaken && String(from) === lockDir && String(to).includes('.unlock.')) {
        mkdirSync(lockDir, { recursive: true });
        writeFileSync(join(lockDir, 'owner.json'), `${JSON.stringify(c2)}\n`);
      }
      return out;
    };
    syncBuiltinESMExports();
    const listSlotsFn = (bullswarmDir, opts) => {
      const seen = listSlots(bullswarmDir, opts);
      if (!retaken) {
        retaken = true;
        writeFileSync(join(lockDir, 'owner.json'), `${JSON.stringify(c1)}\n`);
      }
      return seen;
    };
    const holder = await acquireCallerSlot({ bullswarmDir: dir, caller, sleep: tick, pollMs: 1, listSlotsFn, shouldCancel: () => retaken });
    fs.renameSync = realRename;
    assert.equal(holder.cancelled, true, 'a holder that lost its lock is not admitted (cf review bqsuz2)');
    syncBuiltinESMExports();
    assert.deepEqual(JSON.parse(readFileSync(join(lockDir, 'owner.json'), 'utf8')), c1, 'C1 still holds the lock');
    holder.release();
  } finally {
    fs.renameSync = realRename;
    syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  }
});

// cf release review yq5hmi (28 Nov): poolsAtCap counts every capped pool in
// caps.json, so a closed (cap 0) pool, or a capped pool the step never had,
// kept the F2 wait going forever after the router refused the open pools.
// Only this step's own open candidates at their cap may make it wait.
test('F2: a closed candidate does not make a router-refused step wait; it fails at once', async () => {
  const root = home('bs-caps-f2-closed-');
  try {
    writeCaps(root, caps({}, { 'luna-1': 0 }));
    let polls = 0;
    const queued = [];
    const result = await dispatchV2Action({
      ...dispatchArgs(root, null, 'closed-refused', { pools: [connector('luna-1'), connector('luna-2')] }),
      onQueued: (event) => queued.push(event),
      shouldCancel: () => polls > 5,
      dependencies: deps(async () => good, { pickPool: refusesLuna2, sleep: async () => { polls += 1; await tick(); } }),
    });
    assert.equal(polls, 0, 'never waits on a closed pool');
    assert.deepEqual(queued, []);
    assert.equal(result.ok, false);
    assert.equal(result.failureKind, 'unavailable', `got ${result.failureKind}: ${result.why ?? ''}`);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('F2: a capped pool that is not one of the step\'s candidates never makes it wait', async () => {
  const root = home('bs-caps-f2-other-');
  try {
    writeCaps(root, caps({}, { 'other-pool': 0, 'luna-9': 1 }));
    registerAssignment(root, { pool: 'luna-9', lane: 'analyze', effort: 'low', source: 'run' });
    let polls = 0;
    const result = await dispatchV2Action({
      ...dispatchArgs(root, null, 'not-candidate', { pools: [connector('luna-2')] }),
      shouldCancel: () => polls > 5,
      dependencies: deps(async () => good, { pickPool: refusesLuna2, sleep: async () => { polls += 1; await tick(); } }),
    });
    assert.equal(polls, 0, 'never waits on a pool the step could not use');
    assert.equal(result.ok, false);
    assert.equal(result.failureKind, 'unavailable', `got ${result.failureKind}: ${result.why ?? ''}`);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// cf release review yq5hmi (28 Nov): after one attempt failed and the retry
// moved pools, a remaining pool closed (cap 0) stopped the step with the old
// attempt's why, so the user never saw which pool was closed. The verdict
// names the closed pool and stays unavailable, keeping the attempt's facts.
test('a pool capped at 0 after an attempt is named in the verdict, not the earlier attempt\'s why', async () => {
  const root = home('bs-caps-zero-after-');
  try {
    let calls = 0;
    let closedPool = null;
    const watchOnce = async (pool) => {
      calls += 1;
      if (calls > 1) return good;
      // Before the next pick, close the pool the retry would move to.
      closedPool = pool.name === 'luna-1' ? 'luna-2' : 'luna-1';
      writeCaps(root, caps({}, { [closedPool]: 0 }));
      return { ok: false, why: 'worker exited 1', meta: { exitCode: 1, wallSec: 1 } };
    };
    const result = await dispatchV2Action({
      ...dispatchArgs(root, null, 'closed-after-attempt', {
        pools: [connector('luna-1'), connector('luna-2')], maxMechanicalRetries: 1,
      }),
      dependencies: deps(watchOnce),
    });
    assert.equal(calls, 1, 'the step did not run again on the closed pool');
    assert.equal(result.attempts.length, 1);
    assert.equal(result.ok, false);
    assert.equal(result.failureKind, 'unavailable');
    assert.equal(result.verdict.failureKind, 'unavailable');
    assert.equal(result.verdict.why, result.why, 'the verdict carries the closed-pool reason');
    assert.match(result.verdict.why, new RegExp(`${closedPool}.*closed \\(pool cap 0\\)`),
      `the closed pool is named (got: ${result.verdict.why})`);
    assert.equal(result.verdict.meta?.exitCode, 1, 'the earlier attempt\'s other facts are kept');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// Opus review t9mx6a: an owner-less lock older than the 5 s stale window was
// classed 'age', whose re-check needs an owner, so it was put back and the
// loop retried without sleeping, forever (a synchronous spin no timer can
// interrupt). The acquire runs in a child process so a hang fails this test
// by timeout instead of hanging the suite.
test('F1: an owner-less lock older than the stale window is broken, never spun on', async () => {
  const dir = home();
  try {
    writeCaps(dir, caps({ lead: { max: 1 } }));
    plantLock(dir, null, { ageMs: 60_000 });
    const capsUrl = new URL('../src/lib/caps.js', import.meta.url).href;
    const code = `
      const { acquireCallerSlot } = await import(${JSON.stringify(capsUrl)});
      const slot = await acquireCallerSlot({ bullswarmDir: ${JSON.stringify(dir)}, caller: { name: 'lead', cwd: '/w' }, pollMs: 1 });
      process.stdout.write(slot.group);
      slot.release();
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 5_000);
    const exit = await new Promise((resolve) => child.on('close', (codeValue, signal) => resolve({ codeValue, signal })));
    clearTimeout(timer);
    assert.equal(exit.signal, null, 'the acquire finished instead of spinning until killed');
    assert.equal(out, 'lead', 'the stale owner-less lock was broken and the slot taken');
    assert.equal(existsSync(join(slotsDir(dir), '.lock')), false, 'no lock left behind');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Review dbn8cs: when the stale-lock rename itself keeps failing (a
// read-only or EPERM slots dir), lockSlots retried without sleeping or
// checking cancel, the same spin as the owner-less one. It must sleep and
// honour shouldCancel. Child process, so a spin fails by timeout.
test('F1: a stale lock whose rename keeps failing is retried with sleeps and can be cancelled', async () => {
  const dir = home();
  try {
    writeCaps(dir, caps({ lead: { max: 1 } }));
    plantLock(dir, null, { ageMs: 60_000 });
    const capsUrl = new URL('../src/lib/caps.js', import.meta.url).href;
    const code = `
      const fs = (await import('node:fs')).default;
      const { syncBuiltinESMExports } = await import('node:module');
      const real = fs.renameSync;
      fs.renameSync = (from, to) => {
        if (String(from).endsWith('.lock')) { const err = new Error('EPERM: operation not permitted'); err.code = 'EPERM'; throw err; }
        return real(from, to);
      };
      syncBuiltinESMExports();
      const { acquireCallerSlot } = await import(${JSON.stringify(capsUrl)});
      let sleeps = 0;
      const out = await acquireCallerSlot({
        bullswarmDir: ${JSON.stringify(dir)}, caller: { name: 'lead', cwd: '/w' }, pollMs: 1,
        sleep: async () => { sleeps += 1; },
        shouldCancel: () => sleeps >= 3,
      });
      process.stdout.write(JSON.stringify({ sleeps, cancelled: out == null || out === 'cancelled' || out?.cancelled === true || out?.status === 'cancelled' }));
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 5_000);
    const exit = await new Promise((resolve) => child.on('close', (codeValue, signal) => resolve({ codeValue, signal })));
    clearTimeout(timer);
    assert.equal(exit.signal, null, `the acquire returned instead of spinning until killed ${err}`);
    const result = JSON.parse(out || '{}');
    assert.ok(result.sleeps >= 3, `it slept between failed breaks (${result.sleeps})`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Opus review t9mx6a, reproduced by cf probe wgu3zi: a gate retry is pinned
// to the pool that failed. When that pool is closed (cap 0) before the retry
// pick, it must fall back to an open pool, as a refused pinned pool does.
test('a gate retry whose pinned pool is closed (cap 0) falls back to the open pool', async () => {
  const root = home('bs-caps-gatepin-');
  try {
    let calls = 0;
    const watchOnce = async () => {
      calls += 1;
      if (calls > 1) return good;
      writeCaps(root, caps({}, { 'luna-1': 0 }));
      return { ok: false, why: 'failure pattern: ENOENT: no such file or directory', meta: { exitCode: 0, wallSec: 1 } };
    };
    const result = await dispatchV2Action({
      ...dispatchArgs(root, null, 'gate-cap', { pools: [connector('luna-1'), connector('luna-2')], maxMechanicalRetries: 1 }),
      dependencies: deps(watchOnce),
    });
    assert.equal(result.ok, true, `retry falls back (got ${result.failureKind}: ${result.why ?? ''})`);
    assert.deepEqual(result.attempts.map((attempt) => attempt.pool), ['luna-1', 'luna-2']);
    assert.match(result.attempts[1].routeWhy ?? '', /gate retry moved: luna-1 cannot take work now/);
    assert.match(result.attempts[1].routeWhy ?? '', /closed \(pool cap 0\)/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a gate retry with every pool closed still fails unavailable, naming them', async () => {
  const root = home('bs-caps-gateall-');
  try {
    let calls = 0;
    const watchOnce = async () => {
      calls += 1;
      if (calls > 1) return good;
      writeCaps(root, caps({}, { 'luna-1': 0, 'luna-2': 0 }));
      return { ok: false, why: 'failure pattern: ENOENT: no such file or directory', meta: { exitCode: 0, wallSec: 1 } };
    };
    const result = await dispatchV2Action({
      ...dispatchArgs(root, null, 'gate-all', { pools: [connector('luna-1'), connector('luna-2')], maxMechanicalRetries: 1 }),
      dependencies: deps(watchOnce),
    });
    assert.equal(result.ok, false);
    assert.equal(result.failureKind, 'unavailable');
    assert.equal(calls, 1, 'no second attempt ran');
    assert.match(result.why ?? '', /closed \(pool cap 0\)/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// Follow-up to cf review thkeks (check 6): when the pinned pool and every
// other pool are closed, the unavailable why named only some of them.
test('a gate retry with every pool closed names each closed pool once, the pinned pool first', async () => {
  const root = home('bs-caps-gatenames-');
  try {
    let calls = 0;
    const watchOnce = async () => {
      calls += 1;
      if (calls > 1) return good;
      writeCaps(root, caps({}, { 'luna-1': 0, 'luna-2': 0, 'luna-3': 0 }));
      return { ok: false, why: 'failure pattern: ENOENT: no such file or directory', meta: { exitCode: 0, wallSec: 1 } };
    };
    const result = await dispatchV2Action({
      ...dispatchArgs(root, null, 'gate-names', { pools: [connector('luna-1'), connector('luna-2'), connector('luna-3')], maxMechanicalRetries: 1 }),
      dependencies: deps(watchOnce),
    });
    assert.equal(result.failureKind, 'unavailable');
    assert.equal(calls, 1, 'no second attempt ran');
    const why = result.why ?? '';
    for (const name of ['luna-1', 'luna-2', 'luna-3']) {
      assert.equal(why.split(name).length - 1, 1, `${name} named once in: ${why}`);
    }
    const order = ['luna-1', 'luna-2', 'luna-3'].map((name) => why.indexOf(name));
    assert.deepEqual([...order].sort((x, y) => x - y), order, `pinned pool first, then the others in pool order: ${why}`);
    assert.equal(result.verdict?.why, why);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('F2: a capped pool that is also held is not waited for; the step fails at once naming the hold', async () => {
  const root = home('bs-caps-f2-held-');
  try {
    writeCaps(root, caps({}, { 'luna-1': 1 }));
    registerAssignment(root, { pool: 'luna-1', lane: 'analyze', effort: 'low', source: 'run' });
    const heldLuna1 = { ...connector('luna-1'), hold: { reason: 'operator hold', until: '2027-12-31T00:00:00.000Z', setAt: '2026-12-01T00:00:00.000Z' } };
    let polls = 0;
    let started = false;
    const result = await dispatchV2Action({
      ...dispatchArgs(root, null, 'held', { pools: [heldLuna1, connector('luna-2')] }),
      shouldCancel: () => polls > 50,
      dependencies: deps(async () => { started = true; return good; }, {
        pickPool: refusesLuna2,
        sleep: async () => { polls += 1; await tick(); },
      }),
    });
    assert.equal(result.ok, false);
    assert.equal(started, false);
    assert.equal(polls, 0, 'no wait for a slot on a held pool (review ru5wfi on #154)');
    assert.match(result.verdict?.why ?? '', /luna-1 held/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('F2: a capped pool the router refuses only because of the work holding its slot is still waited for (review w8jcza on #156)', async () => {
  const root = home('bs-caps-f2-inflight-');
  try {
    writeCaps(root, caps({}, { 'luna-1': 1 }));
    const busy = registerAssignment(root, { pool: 'luna-1', lane: 'analyze', effort: 'low', source: 'run' });
    let polls = 0;
    // As a reserve reached only by the projection of luna-1's in-flight work:
    // refused while that work runs, taken once it ends. luna-2 never.
    const inflightRouter = (lane, pools, opts) => {
      const luna1 = pools.find((p) => p.name === 'luna-1');
      if (luna1 && !(luna1.inflight?.count > 0)) return pickPool(lane, [luna1], opts);
      return { pick: null, why: 'luna-1 at its reserve (in-flight projection); luna-2 refused (test router)', candidates: [] };
    };
    const result = await dispatchV2Action({
      ...dispatchArgs(root, null, 'inflight', { pools: [connector('luna-1'), connector('luna-2')] }),
      shouldCancel: () => polls > 50,
      dependencies: deps(async () => good, {
        pickPool: inflightRouter,
        sleep: async () => { polls += 1; if (polls === 1) releaseAssignment(root, busy.id); await tick(); },
      }),
    });
    assert.equal(result.ok, true, `waited for the slot and ran (got ${result.failureKind}: ${result.verdict?.why ?? ''})`);
    assert.equal(result.attempts[0].pool, 'luna-1');
    assert.ok(polls >= 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// Review th5dka on #157: dispatch and the dry-run preview judge a capped pool
// the same way, as it will be once a slot frees. A refusal that a freed slot
// does not lift (a reserve its current reading already reached) fails at
// once, as the preview says "no pool free", instead of waiting and failing.
test('F2: a capped pool the router refuses even with its slot freed is not waited for (review th5dka on #157)', async () => {
  const root = home('bs-caps-f2-stays-');
  try {
    writeCaps(root, caps({}, { 'luna-1': 1 }));
    registerAssignment(root, { pool: 'luna-1', lane: 'analyze', effort: 'low', source: 'run' });
    let polls = 0;
    let started = false;
    const stillRefused = () => ({ pick: null, why: 'luna-1 at its 40% reserve (5h 70% now); luna-2 refused (test router)', candidates: [] });
    const result = await dispatchV2Action({
      ...dispatchArgs(root, null, 'stays', { pools: [connector('luna-1'), connector('luna-2')] }),
      shouldCancel: () => polls > 50,
      dependencies: deps(async () => { started = true; return good; }, {
        pickPool: stillRefused,
        sleep: async () => { polls += 1; await tick(); },
      }),
    });
    assert.equal(result.ok, false);
    assert.equal(started, false);
    assert.equal(polls, 0, 'no wait for a slot that would not help');
    assert.match(result.verdict?.why ?? '', /reserve/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// Follow-up from reviews th5dka and 4e39mi on #157: with no open pool at all
// (every pool the step could use is at its cap), dispatch applies the same
// rule as when open pools remain: it waits only when the router would take a
// capped pool once a slot frees. A lone capped pool under a hold its pins do
// not lift fails at once instead of waiting and then failing.
test('no open pool: a lone capped pool that is held is not waited for; the step fails at once naming the hold', async () => {
  const root = home('bs-caps-noopen-held-');
  try {
    writeCaps(root, caps({}, { 'luna-1': 1 }));
    registerAssignment(root, { pool: 'luna-1', lane: 'analyze', effort: 'low', source: 'run' });
    const heldLuna1 = { ...connector('luna-1'), hold: { reason: 'operator hold', until: '2027-12-31T00:00:00.000Z', setAt: '2026-12-01T00:00:00.000Z' } };
    let polls = 0;
    let started = false;
    const result = await dispatchV2Action({
      ...dispatchArgs(root, null, 'noopen-held', { pools: [heldLuna1] }),
      shouldCancel: () => polls > 50,
      dependencies: deps(async () => { started = true; return good; }, {
        sleep: async () => { polls += 1; await tick(); },
      }),
    });
    assert.equal(result.ok, false);
    assert.equal(started, false);
    assert.equal(polls, 0, 'no wait for a slot on a held pool');
    assert.match(result.verdict?.why ?? '', /luna-1 held/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('no open pool: a lone capped pool refused only because of the work holding its slot is still waited for', async () => {
  const root = home('bs-caps-noopen-inflight-');
  try {
    writeCaps(root, caps({}, { 'luna-1': 1 }));
    const busy = registerAssignment(root, { pool: 'luna-1', lane: 'analyze', effort: 'low', source: 'run' });
    let polls = 0;
    const inflightRouter = (lane, pools, opts) => {
      const luna1 = pools.find((p) => p.name === 'luna-1');
      if (luna1 && !(luna1.inflight?.count > 0)) return pickPool(lane, [luna1], opts);
      return { pick: null, why: 'luna-1 at its reserve (in-flight projection) (test router)', candidates: [] };
    };
    const result = await dispatchV2Action({
      ...dispatchArgs(root, null, 'noopen-inflight', { pools: [connector('luna-1')] }),
      shouldCancel: () => polls > 50,
      dependencies: deps(async () => good, {
        pickPool: inflightRouter,
        sleep: async () => { polls += 1; if (polls === 1) releaseAssignment(root, busy.id); await tick(); },
      }),
    });
    assert.equal(result.ok, true, `waited for the slot and ran (got ${result.failureKind}: ${result.verdict?.why ?? ''})`);
    assert.ok(polls >= 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
