// `bullswarm run` refuses a job before anything is recorded when every pool it
// may use is full, held or closed (src/workflow/door.js).
import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cmdRun, parseArgs } from '../src/cli.js';
import { registerAssignment } from '../src/lib/assignments.js';
import { acquireCallerSlot, writeCaps } from '../src/lib/caps.js';
import { spawn } from 'node:child_process';
import { recordRefusal } from '../src/lib/refusals.js';
import { refusedAtDoor } from '../src/workflow/door.js';
import { scorecard } from '../bench/eval-suite/scorecard.mjs';

const HOUR = 60 * 60_000;
const iso = (ms) => new Date(ms).toISOString();
const connector = (name, extra = {}) => ({
  name, lanes: ['analyze', 'build', 'chore'], enabled: true, spawn: { cmd: ['fake'] },
  modelSelection: { flag: '--model' }, strategyAssignments: { medium: { pool: name, model: 'acme-model' } },
  ...extra,
});
const spentUntil = (at) => ({ meterSnapshot: { seven_day: { utilization: 100, resets_at: iso(at) } } });

function desk(t) {
  const root = mkdtempSync(join(tmpdir(), 'bs-door-'));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  writeFileSync(join(root, 'state.json'), JSON.stringify({
    version: 1, pools: {}, incumbents: {}, decisionLog: [], config: { depthLimit: 2, callerName: 'claude-code', testFixturesMigrated: true },
  }));
  const names = ['BULLSWARM_HOME', 'BULLSWARM_DEPTH', 'BULLSWARM_CALLER', 'CLAUDE_CODE_SESSION_ID', 'HERDR_PANE_ID'];
  const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  const { log, error } = console;
  for (const name of names) delete process.env[name];
  process.env.BULLSWARM_HOME = root;
  t.after(() => {
    Object.assign(console, { log, error });
    for (const name of names) { if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name]; }
    rmSync(root, { recursive: true, force: true });
  });
  const started = [];
  const slept = [];
  const ask = async (pools, args = [], task = 'look') => {
    const out = [];
    console.log = (line) => out.push(String(line));
    console.error = () => {};
    const code = await cmdRun(parseArgs(['--add-dir', repo, '--lane', 'analyze', '--prompt', task, ...args]), {
      buildPools: async () => ({ pools }), refreshStrategy: async () => {},
      runOneStep: async (input) => { started.push(input); return { ok: true, why: 'ok' }; },
      sleep: async (ms) => { slept.push(ms); },
    });
    Object.assign(console, { log, error });
    const text = out.join('\n');
    return { code, text, verdict: args.includes('--json') ? JSON.parse(text) : null };
  };
  return { root, ask, started, slept };
}

test('every pool closed: exit 3, nothing started or recorded, and what would open it', async (t) => {
  const { root, ask, started } = desk(t);
  writeCaps(root, { pools: { 'acme-1': 0 } });
  const { code, verdict } = await ask([connector('acme-1')], ['--json']);
  assert.equal(code, 3);
  assert.deepEqual([verdict.ok, verdict.refused, verdict.failureKind, verdict.retryAfter, verdict.runId], [false, true, 'unavailable', null, null]);
  assert.match(verdict.opens[0], /^acme-1: closed \(pool cap 0\)/);
  assert.equal(verdict.stopAsking, undefined);
  assert.deepEqual(started, []);
  assert.equal(existsSync(join(root, 'workflows')), false);
  const { text } = await ask([connector('acme-1')]);
  assert.match(text, /^REFUSED .*acme-1 closed \(pool cap 0\)/);
  assert.match(text, /not started, no run recorded · no time is known\nopens: acme-1: closed/);
});

test('one pool closed, two spent: the earliest reset is the time', async (t) => {
  const { root, ask } = desk(t);
  writeCaps(root, { pools: { 'acme-1': 0 } });
  const [soon, late] = [Date.now() + 2 * HOUR, Date.now() + 9 * HOUR];
  const { code, verdict } = await ask([connector('acme-1'), connector('acme-2', spentUntil(late)), connector('acme-3', spentUntil(soon))], ['--json']);
  assert.equal(code, 3);
  assert.equal(verdict.retryAfter, iso(soon));
  assert.equal(verdict.opens.length, 1);
});

test('a pool out for two reasons is back when the last one ends, and has no time when one has no end', async (t) => {
  const { ask } = desk(t);
  const [soon, late] = [Date.now() + 2 * HOUR, Date.now() + 9 * HOUR];
  const cooling = { throttleCool: { at: iso(Date.now()), until: iso(late), via: 'acme-1' } };
  const two = await ask([connector('acme-1', { ...spentUntil(soon), ...cooling })], ['--json']);
  assert.equal(two.verdict.retryAfter, iso(late));
  const signedOut = await ask([connector('acme-1', { ...spentUntil(soon), meterSignInFailed: true })], ['--json']);
  assert.equal(signedOut.code, 3);
  assert.equal(signedOut.verdict.retryAfter, null);
  assert.match(signedOut.verdict.opens[0], /^acme-1: .*no time known$/);
});

test('a job that has room, or would only wait, is not refused', async (t) => {
  const { root, ask, started } = desk(t);
  writeCaps(root, { pools: { 'acme-1': 0 } });
  assert.equal((await ask([connector('acme-1'), connector('acme-2')])).code, 0);
  const cool = (ms) => ({ throttleCool: { at: iso(Date.now()), until: iso(Date.now() + ms), via: 'acme-2' } });
  assert.equal((await ask([connector('acme-2', cool(60_000))])).code, 0, 'a short cool-off is waited out by the run');
  assert.equal((await ask([connector('acme-2', cool(10 * 60_000))])).code, 3, 'a long one is not');
  assert.equal(started.length, 2);
  assert.equal(readFileSync(join(root, 'history', 'refusals.jsonl'), 'utf8').trim().split('\n').length, 1);
});

test('a caller at its own cap queues as before, also when no pool is open', async (t) => {
  const { root, ask, started } = desk(t);
  writeCaps(root, { callers: { lead: { max: 1 } }, pools: { 'acme-1': 0 } });
  const held = await acquireCallerSlot({ bullswarmDir: root, caller: { name: 'lead', cwd: '/w' }, sleep: async () => {}, pollMs: 1 });
  assert.equal((await ask([connector('acme-1')], ['--caller', 'lead'])).code, 0);
  held.release();
  assert.equal((await ask([connector('acme-1')], ['--caller', 'lead'])).code, 3);
  assert.equal(started.length, 1);
});

test('a job asked again and again is told to stop, then slowed, and runs at once when there is room', async (t) => {
  const { root, ask, started, slept } = desk(t);
  writeCaps(root, { pools: { 'acme-1': 0, 'acme-2': 0 } });
  const pools = [connector('acme-1'), connector('acme-2')];
  for (let i = 1; i <= 19; i += 1) {
    // Another login each time is still the same job.
    const { verdict } = await ask(pools, ['--json', '--use-pool', i % 2 ? 'acme-1' : 'acme-2']);
    assert.equal(verdict.refusals.job, i);
    assert.equal(verdict.stopAsking, i >= 3 ? true : undefined);
  }
  assert.deepEqual(slept, []);
  const { text } = await ask(pools);
  assert.match(text, /stop asking: refused 20 times today for this job/);
  assert.deepEqual(slept, [30_000]);
  writeCaps(root, { pools: { 'acme-1': 0 } });
  assert.equal((await ask(pools)).code, 0);
  assert.equal(started.length, 1);
  assert.equal(slept.length, 1, 'a job with room never waits');
});

test('a caller that goes through many jobs is slowed too, and another caller is not', async (t) => {
  const { root, ask, slept } = desk(t);
  writeCaps(root, { pools: { 'acme-1': 0 } });
  for (let i = 1; i <= 20; i += 1) await ask([connector('acme-1')], ['--caller', 'photos'], `photo ${i}`);
  assert.equal(slept.length, 1);
  const { verdict } = await ask([connector('acme-1')], ['--caller', 'lead', '--json'], 'photo 1');
  assert.deepEqual(verdict.refusals, { job: 1, caller: 1 });
  assert.equal(slept.length, 1);
});

test('the log holds no task text or folder, and the scorecard counts it', async (t) => {
  const { root, ask } = desk(t);
  writeCaps(root, { pools: { 'acme-1': 0 } });
  for (const task of ['secret plan', 'secret plan', 'other']) await ask([connector('acme-1')], ['--caller', 'wren-lead'], task);
  const log = readFileSync(join(root, 'history', 'refusals.jsonl'), 'utf8');
  for (const line of log.trim().split('\n')) {
    const row = JSON.parse(line);
    assert.deepEqual(Object.keys(row), ['at', 'job', 'caller', 'failureKind', 'retryAfter']);
    assert.match(`${row.job} ${row.caller}`, /^[0-9a-f]{16} [0-9a-f]{16}$/);
  }
  const card = scorecard({ home: root, days: 1, until: iso(Date.now() + 1000) });
  assert.deepEqual(card.refused, { refusals: 3, jobs: 2, mostForOneJob: 2 });
  assert.equal(card.runsByKind.all.failed, 0);
  assert.deepEqual(readdirSync(root).filter((name) => name === 'workflows'), []);
});

test('a refusal log that cannot be written or read does not change the answer', async (t) => {
  const { root, ask } = desk(t);
  writeCaps(root, { pools: { 'acme-1': 0 } });
  writeFileSync(join(root, 'history'), 'a file where the folder should be');
  assert.equal((await ask([connector('acme-1')])).code, 3);
});

test('a hold, each reserved window, an error hold and a nearly spent week all count for the time', async (t) => {
  const { ask } = desk(t);
  const now = Date.now();
  const [h1, h2, h72] = [now + HOUR, now + 2 * HOUR, now + 72 * HOUR];
  const meter = (five, week, weekReset = h72) => ({
    // The readings as src/lib/config.js puts them on a pool.
    meterSnapshot: { five_hour: { utilization: five, resets_at: iso(h2) }, seven_day: { utilization: week, resets_at: iso(weekReset) } },
    fiveHourUsedPct: five, fiveHourResetsAt: iso(h2), usedPct: week, pacingWindow: 'weekly', paceResetsAt: iso(weekReset),
  });
  const reserve = { reserve: { pct: 30, window: 'all' } };
  const hold = { hold: { until: iso(h1), reason: 'kept for tests', at: iso(now) } };
  const timeOf = async (extra) => { const { code, verdict } = await ask([connector('acme-1', extra)], ['--json']); assert.equal(code, 3, verdict.why); return verdict.retryAfter; };
  assert.equal(await timeOf(hold), iso(h1));
  assert.equal(await timeOf({ ...hold, ...meter(10, 80), ...reserve }), iso(h72), 'the reserve behind the hold');
  assert.equal(await timeOf({ ...meter(80, 80), ...reserve }), iso(h72), 'the weekly window behind the 5-hour one');
  assert.equal(await timeOf({ ...meter(80, 10), ...reserve }), iso(h2));
  assert.equal(await timeOf({ authHold: { until: iso(h2), at: iso(now) } }), iso(h2), 'a sign-in failure at dispatch');
  assert.equal(await timeOf({ errorHold: { until: iso(h1), at: iso(now), count: 5, kind: 'provider', trial: true } }), null, 'a trial job has no known end');
  const soonWeek = now + 3 * HOUR;
  assert.equal(await timeOf(meter(100, 99.5, soonWeek)), iso(soonWeek), 'nearly spent behind a spent 5-hour window');
  assert.equal(await timeOf({ ...meter(10, 99.5, soonWeek), throttleCool: { at: iso(now), until: iso(now + 300_000), via: 'x' } }), iso(soonWeek), 'nearly spent behind a cool-off');
  assert.equal(await timeOf({ errorHold: { until: iso(h1), at: iso(now), count: 5, kind: 'provider' } }), iso(h1));
  assert.equal(await timeOf(meter(10, 99.5, now + 3 * HOUR)), iso(now + 3 * HOUR), 'a week that is nearly spent and ends soon');
});

test('a time already past is no time', async (t) => {
  const { ask } = desk(t);
  const past = iso(Date.now() - HOUR);
  const { code, verdict } = await ask([connector('acme-1', {
    reserve: { pct: 30, window: 'all' }, meterSnapshot: { seven_day: { utilization: 80, resets_at: past } }, usedPct: 80, pacingWindow: 'weekly', paceResetsAt: past,
  })], ['--json']);
  assert.deepEqual([code, verdict.retryAfter], [3, null], verdict.why);
  assert.match(verdict.opens[0], /^acme-1: at its 30% reserve .*no time known$/);
});

test('a closed or held pool in a short cool-off is refused at once; an open one beside it is waited for', async (t) => {
  const { root, ask, started } = desk(t);
  writeCaps(root, { pools: { 'acme-1': 0 } });
  const cool = (seconds) => ({ throttleCool: { at: iso(Date.now()), until: iso(Date.now() + seconds * 1000), via: 'x' } });
  const hold = { hold: { until: iso(Date.now() + HOUR), reason: 'kept for tests', at: iso(Date.now()) } };
  assert.equal((await ask([connector('acme-1', cool(60))])).code, 3);
  assert.equal((await ask([connector('acme-2', { ...cool(60), ...hold })])).code, 3);
  assert.equal((await ask([connector('acme-1', cool(60)), connector('acme-3', cool(65))])).code, 0);
  assert.equal(started.length, 1);
});

test('a pool whose other reason ends within the wait for a cool-off is waited for', async (t) => {
  const { root, ask, started } = desk(t);
  writeCaps(root, { pools: { 'acme-1': 0 } });
  const at = (seconds) => iso(Date.now() + seconds * 1000);
  const cool = (seconds) => ({ throttleCool: { at: at(0), until: at(seconds), via: 'x' } });
  const hold = (seconds) => ({ hold: { until: at(seconds), reason: 'kept for tests', at: at(0) } });
  const failing = { errorHold: { until: at(30), at: at(0), count: 5, kind: 'provider' } };
  assert.equal((await ask([connector('acme-2', { ...cool(90), ...hold(60) })])).code, 0);
  assert.equal((await ask([connector('acme-1', cool(90)), connector('acme-2', failing)])).code, 0);
  assert.equal((await ask([connector('acme-2', { ...cool(90), ...hold(3600) }), connector('acme-3', { meterSnapshot: { five_hour: { utilization: 100, resets_at: at(60) } } })])).code, 0);
  assert.equal(started.length, 3);
  assert.equal((await ask([connector('acme-2', { ...cool(60), ...hold(115) })])).code, 3, 'back only after the wait');
  assert.equal((await ask([connector('acme-2', cool(115))])).code, 0, 'dispatch waits up to two minutes');
  assert.equal((await ask([connector('acme-2', cool(135))])).code, 3, 'and no longer');
});

test('what a later look can judge otherwise: nearly spent does not stop the wait, an old reading gives no time', async (t) => {
  const { ask, started } = desk(t);
  const at = (minutes) => iso(Date.now() + minutes * 60_000);
  const nearly = { meterSnapshot: { five_hour: { utilization: 98, resets_at: at(7) } }, fiveHourUsedPct: 98, fiveHourResetsAt: at(7), usedPct: 98, pacingWindow: '5h', paceResetsAt: at(7), elapsedPct: 97.7 };
  assert.equal((await ask([connector('acme-1', nearly), connector('acme-2', nearly)], ['--json'])).code, 3, 'nearly spent');
  assert.equal((await ask([connector('acme-1', { ...nearly, throttleCool: { at: at(0), until: at(1), via: 'x' } })])).code, 0);
  assert.equal(started.length, 1);
  const old = { reserve: { pct: 30, window: 'weekly' }, usedPct: 67, pacingWindow: 'weekly', paceResetsAt: at(3000), meterCapturedAt: at(-60) };
  const { code, verdict } = await ask([connector('acme-1', { ...old, hold: { until: at(30), reason: 'kept for tests', at: at(0) } })], ['--json']);
  assert.deepEqual([code, verdict.retryAfter], [3, null]);
  assert.match(verdict.opens[0], /^acme-1: at its reserve by forecast \(an old meter reading or work in flight\), no time known$/);
});

test('work in flight that brings a pool to its reserve gives no time, also at the rate it is measured to spend', async (t) => {
  const at = (minutes) => iso(Date.now() + minutes * 60_000);
  const held = (extra) => connector('acme-1', {
    reserve: { pct: 30, window: 'weekly' }, pacingWindow: 'weekly', paceResetsAt: at(72 * 60), meterCapturedAt: at(0),
    hold: { until: at(5), reason: 'kept for tests', at: at(0) },
    // The rate is measured from the reading itself.
    meterSnapshot: { captured_at: extra.meterCapturedAt ?? at(0), seven_day: { utilization: extra.usedPct, resets_at: at(72 * 60) } }, ...extra,
  });
  const backOf = async (extra, job) => {
    const { root, ask } = desk(t);
    if (job) registerAssignment(root, { pool: 'acme-1', lane: 'analyze', effort: 'medium', source: 'run', startedAt: at(-job.ran), expectedMinutes: job.expected });
    const { code, verdict } = await ask([held(extra)], ['--json']);
    assert.equal(code, 3);
    return verdict.retryAfter;
  };
  assert.ok(await backOf({ usedPct: 60 }), 'with nothing in flight the end of the hold');
  assert.equal(await backOf({ usedPct: 60 }, { ran: 60, expected: 180 }), null, 'the job still running');
  assert.ok(await backOf({ usedPct: 55, meterCapturedAt: at(-60) }), 'the flat charge for an old reading stays below');
  assert.equal(await backOf({ usedPct: 55, meterCapturedAt: at(-60) }, { ran: 90, expected: 60 }), null, 'the measured rate over the old reading');
});

test('a cooling pool of another lane is part of the wait, as in dispatch', async (t) => {
  const { ask, started } = desk(t);
  const at = (seconds) => iso(Date.now() + seconds * 1000);
  const back = connector('acme-1', { meterSnapshot: { five_hour: { utilization: 100, resets_at: at(50) } } });
  const other = (extra) => connector('acme-2', { lanes: ['build'], ...extra });
  assert.equal((await ask([back, other({ throttleCool: { at: at(0), until: at(60), via: 'x' } })])).code, 0);
  assert.equal((await ask([back, other()])).code, 3, 'nothing to wait for');
  assert.equal((await ask([back])).code, 3);
  assert.equal(started.length, 1);
});

test('a pool the caller names: a hold that lets pins through does not count, and nearly spent does not refuse', async (t) => {
  const { ask, started } = desk(t);
  const at = (minutes) => iso(Date.now() + minutes * 60_000);
  const pinned = { hold: { until: at(72 * 60), reason: 'kept for tests', at: at(0), allowPinned: true } };
  const cooling = { throttleCool: { at: at(0), until: at(1), via: 'x' } };
  assert.equal((await ask([connector('acme-1', { ...pinned, ...cooling })])).code, 3, 'without the pin the hold counts');
  assert.equal((await ask([connector('acme-1', { ...pinned, ...cooling })], ['--use-pool', 'acme-1'])).code, 0);
  const spent = { meterSnapshot: { five_hour: { utilization: 100, resets_at: at(120) } } };
  const { verdict } = await ask([connector('acme-1', { ...pinned, ...spent })], ['--use-pool', 'acme-1', '--json']);
  assert.ok(Math.abs(Date.parse(verdict.retryAfter) - Date.now() - 2 * HOUR) < 10_000, verdict.retryAfter);
  const nearly = { meterSnapshot: { seven_day: { utilization: 99.5, resets_at: at(180) } }, usedPct: 99.5, pacingWindow: 'weekly', paceResetsAt: at(180) };
  assert.equal((await ask([connector('acme-1', nearly)])).code, 3);
  assert.equal((await ask([connector('acme-1', nearly)], ['--use-pool', 'acme-1'])).code, 0);
  assert.equal(started.length, 2);
});

// --read-only is offered on macOS only; these tests hold on every computer.
function onMac(t) {
  const real = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...real, value: 'darwin' });
  t.after(() => Object.defineProperty(process, 'platform', real));
}

test('a job no pool can ever take is refused with the reason, and told that only a change helps', async (t) => {
  onMac(t);
  const { root, ask, started } = desk(t);
  const locked = { toolVersion: '3.0.0', readOnly: { enforcedBy: 'its own rules', minVersion: '2.0.0', cmd: ['fake', '{taskFile}'] } };
  const cases = [
    ['no read-only mode', [connector('acme-1')], ['--read-only', '--use-pool', 'acme-1'], /acme-1 has no read-only mode/],
    ['too old for it', [connector('acme-1', { ...locked, toolVersion: '1.9.0' })], ['--read-only'], /its read-only mode needs 2\.0\.0/],
    ['no connected tools', [connector('acme-1')], ['--connected-tools'], /cannot start its login's connected tools/],
    ['a lane none serves', [connector('acme-1', { lanes: ['build'] })], [], /acme-1/],
    ['a pool that builds only with a check', [connector('acme-1', { buildsNeedCheck: true, ...spentUntil(Date.now() + HOUR) })], ['--lane', 'build'], /takes build steps only with a check/],
    ['the pool named lacks the lane, another has it', [connector('acme-1', { lanes: ['build'] }), connector('acme-2')], ['--use-pool', 'acme-1'], /acme-1/],
    ['a tier none has', [connector('acme-1', { strategyAssignments: {}, strategyConfiguredTiers: ['medium', 'high'], strategyModelTiers: { 'acme-1': {} } })], [], /no enabled pool has a model on the medium tier/],
    ['a model none offers', [connector('acme-1', { knownModels: ['acme-model'] })], ['--model', 'nobody-has-it'], /nobody-has-it/],
  ];
  for (const [what, pools, args, reason] of cases) {
    const { code, text } = await ask(pools, args, what);
    assert.equal(code, 3, what);
    assert.match(text, /^REFUSED /, what);
    assert.match(text, reason, what);
    assert.match(text, /not started, no run recorded · no pool can take this job as it is; asking again helps only once the job or the pools change/, what);
    assert.doesNotMatch(text, /no time is known|stop asking/, what);
    const { verdict } = await ask(pools, [...args, '--json'], what);
    assert.deepEqual([verdict.neverFits, verdict.stopAsking, verdict.retryAfter, verdict.opens, verdict.runId], [true, true, null, [], null], what);
  }
  assert.equal(started.length, 0);
  assert.equal(readFileSync(join(root, 'history', 'refusals.jsonl'), 'utf8').trim().split('\n').length, 2 * cases.length);
});

test('with no pool set up at all the run says so itself', async (t) => {
  const { ask, started } = desk(t);
  assert.equal((await ask([])).code, 0);
  const { verdict } = await ask([], ['--dry-run', '--json']);
  assert.deepEqual([verdict.wouldRefuse, verdict.neverFits], [false, undefined]);
  assert.equal(started.length, 1);
});

test('a job one pool can take starts, and one it could take later names the time, whatever the other pools lack', async (t) => {
  onMac(t);
  const { ask, started } = desk(t);
  const locked = { toolVersion: '3.0.0', readOnly: { enforcedBy: 'its own rules', minVersion: '2.0.0', cmd: ['fake', '{taskFile}'] } };
  assert.equal((await ask([connector('acme-1'), connector('acme-2', locked)], ['--read-only'])).code, 0);
  assert.equal(started.length, 1);
  const back = Date.now() + 2 * HOUR;
  const { code, verdict } = await ask([connector('acme-1'), connector('acme-2', { ...locked, ...spentUntil(back) })], ['--read-only', '--json']);
  assert.deepEqual([code, verdict.retryAfter, verdict.neverFits, verdict.stopAsking], [3, iso(back), undefined, undefined]);
  const named = connector('acme-3', { ...locked, readOnly: { ...locked.readOnly, onlyWhenNamed: 'it cannot list folders' }, ...spentUntil(back) });
  const pinned = await ask([connector('acme-1'), named], ['--read-only', '--use-pool', 'acme-3', '--json']);
  assert.deepEqual([pinned.code, pinned.verdict.retryAfter, pinned.verdict.neverFits], [3, iso(back), undefined]);
});

test('a tool version that could not be read is no "never": it is read again in minutes', async (t) => {
  onMac(t);
  const { ask } = desk(t);
  const unread = { toolVersion: null, readOnly: { enforcedBy: 'its own rules', minVersion: '2.0.0', cmd: ['fake', '{taskFile}'] } };
  const { code, verdict } = await ask([connector('acme-1', unread), connector('acme-2')], ['--read-only', '--json']);
  assert.deepEqual([code, verdict.neverFits, verdict.stopAsking, verdict.retryAfter], [3, undefined, undefined, null]);
  assert.deepEqual(verdict.opens, ['acme-1: its tool version could not be read; it is read again within 5 minutes, no time known']);
  assert.equal((await ask([connector('acme-1', { ...unread, lanes: ['build'] })], ['--read-only', '--json'])).verdict.neverFits, true, 'another lane stays never');
});

test('jobs asked at the same moment by several processes all count', async (t) => {
  const { root } = desk(t);
  const start = Date.now() + 1500;
  const url = new URL('../src/lib/refusals.js', import.meta.url).href;
  const code = `import(${JSON.stringify(url)}).then(({ recordRefusal }) => { while (Date.now() < ${start}); console.log(recordRefusal(${JSON.stringify(root)}, { request: { taskText: 'x' }, caller: { name: 'lead' }, failureKind: 'quota' }).job); })`;
  const counts = await Promise.all(Array.from({ length: 6 }, () => new Promise((resolve) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code]);
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.on('close', () => resolve(Number(out)));
  })));
  counts.sort((a, b) => a - b).forEach((count, i) => assert.ok(count >= i + 1, `each sees the ones before it: ${counts}`));
  assert.equal(readFileSync(join(root, 'history', 'refusals.jsonl'), 'utf8').trim().split('\n').length, 6);
});

test('a job refused for the 20th time in a day is slowed though its caller is quiet this hour', async (t) => {
  const { root } = desk(t);
  writeCaps(root, { pools: { 'acme-1': 0 } });
  const request = { targetDir: root, taskText: 'look', lane: 'analyze', effort: 'medium', model: null };
  const slept = [];
  const now = Date.now();
  const ask = (at) => refusedAtDoor({ home: root, request, pools: [connector('acme-1')], coreState: { decisionLog: [] }, sleep: async (ms) => { slept.push(ms); }, now: at });
  let last;
  for (let i = 0; i < 20; i += 1) last = await ask(now - (19 - i) * 1.1 * HOUR);
  assert.deepEqual([last.refusals, slept], [{ job: 20, caller: 1 }, [30_000]]);
});

test('a job that waits for a slot of a busy pool starts, and so does one whose look fails', async (t) => {
  const { root, ask, started } = desk(t);
  writeCaps(root, { pools: { 'acme-1': 1 } });
  registerAssignment(root, { pool: 'acme-1', lane: 'analyze', effort: 'medium', source: 'run' });
  const preview = await ask([connector('acme-1')], ['--dry-run', '--json']);
  assert.deepEqual(preview.verdict.waitsForSlot, [{ pool: 'acme-1', running: 1, max: 1 }], 'the pool is busy');
  assert.equal((await ask([connector('acme-1')])).code, 0);
  const broken = connector('acme-2');
  Object.defineProperty(broken, 'strategyAssignments', { enumerable: true, get() { throw new Error('unreadable'); } });
  assert.equal((await ask([broken])).code, 0);
  assert.equal(started.length, 2);
});

test('the same job is told apart by caller, folder, task, lane, effort and model; counts end after a day and an hour', (t) => {
  const { root } = desk(t);
  const request = { targetDir: '/w/a', taskText: 'look', lane: 'analyze', effort: 'low', model: null };
  const now = Date.parse('2026-12-27T12:00:00Z');
  const count = (extra = {}, caller = { name: 'lead', claudeSession: 's1' }, at = now) => recordRefusal(root, { request: { ...request, ...extra }, caller, failureKind: 'quota', retryAfter: null }, at);
  assert.deepEqual(count({}, undefined, now - 25 * HOUR), { job: 1, caller: 1 });
  assert.deepEqual(count({}, undefined, now - 23 * HOUR), { job: 2, caller: 1 });
  assert.deepEqual(count({}, undefined, now), { job: 2, caller: 1 });
  for (const [i, extra] of [{ targetDir: '/w/b' }, { taskText: 'other' }, { lane: 'build' }, { effort: 'high' }, { model: 'm' }].entries()) {
    assert.deepEqual(count(extra), { job: 1, caller: 2 + i }, JSON.stringify(extra));
  }
  assert.deepEqual(count({ route: { pools: { use: ['acme-1'] } } }).job, 3, 'the pools it names do not matter');
  assert.deepEqual(count({}, { name: 'photos', claudeSession: 's1' }), { job: 1, caller: 1 }, 'the --caller name goes first');
  assert.deepEqual(count({}, { claudeSession: 's2', cwd: '/w' }), { job: 1, caller: 1 });
  assert.deepEqual(count({}, { claudeSession: 's3', cwd: '/w' }), { job: 1, caller: 1 }, 'else the session, not the folder');
});

test('a run a worker starts is refused too, and --dry-run says what a real run would do', async (t) => {
  const { root, ask } = desk(t);
  writeCaps(root, { pools: { 'acme-1': 0 } });
  process.env.BULLSWARM_DEPTH = '1';
  assert.equal((await ask([connector('acme-1')])).code, 3);
  const { code, verdict } = await ask([connector('acme-1')], ['--dry-run', '--json']);
  assert.deepEqual([code, verdict.wouldRefuse, verdict.refused], [1, true, undefined]);
  assert.equal(readFileSync(join(root, 'history', 'refusals.jsonl'), 'utf8').trim().split('\n').length, 1, 'a preview is not counted');
});
