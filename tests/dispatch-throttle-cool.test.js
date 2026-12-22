// A transient rate limit cools its pool for later picks (src/lib/throttle-cool.js,
// docs/design/0.42-pool-throttle-cooloff.md): a real state file in a temp home,
// fake workers (injected watchOnce, no CLI is spawned), and an injected clock,
// sleep and random. Each `go` is a separate dispatch over the same home.
import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dispatchV2Action } from '../src/workflow/v2-dispatch.js';
import { loadState, updateState } from '../src/lib/state.js';
import { poolStatusText } from '../src/cli.js';
import { coolPart } from '../src/workflow/no-pool-why.js';

const S = 1000;
const MIN = 60 * S;
const T0 = Date.parse('2026-11-28T10:00:00Z');
const action = { id: 'do-work', lane: 'build', effort: 'low' };
const connector = (name, extra = {}) => ({
  name, lanes: ['analyze', 'build', 'chore'], enabled: true, spawn: { cmd: ['fake'] },
  modelSelection: { flag: '--model' }, strategyAssignments: { low: { pool: name, model: 'acme-model' } },
  ...extra,
});

const throttle = (extra = {}) => ({
  ok: false,
  failureKind: 'throttle',
  throttleWaitMs: null,
  throttleRetrySamePool: true,
  usageLimit: { rule: 'transient', limit: 'throttle', until: null, line: 'AiError: 3040: inference request per min rate reached' },
  why: 'rate limited (transient): "AiError: 3040: inference request per min rate reached" · meter not read',
  meta: { exitCode: 1, wallSec: 0.2 },
  ...extra,
});
const quota = () => ({
  ok: false,
  failureKind: 'quota',
  retryAfter: new Date(T0 + 3 * 3600 * S).toISOString(),
  why: 'usage window spent: provider said "You\'ve hit your session limit"',
  usageLimit: { rule: 'message', limit: 'window', until: T0 + 3 * 3600 * S, line: "You've hit your session limit", why: 'spent' },
  meta: { exitCode: 1, wallSec: 0.2 },
});
const good = ({ paths }) => {
  writeFileSync(paths.outFile, '## Completed\n\nMade the change and verified it: all checks passed.\n');
  return { ok: true, why: 'done', meta: { exitCode: 0, wallSec: 1, usage: { totalTokens: 10 } } };
};

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'bs-throttle-cool-'));
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  const clock = { at: T0 };
  let runs = 0;
  // `verdicts` maps pool name to a list served in order (each a verdict or a function).
  const go = async (verdicts, { pools = [connector('a'), connector('b')], strictPool = null, preferredPool = 'a', act = action, bullswarmDir = home, random = () => 0, extra = {} } = {}) => {
    const dir = join(root, `run-${++runs}`);
    mkdirSync(dir);
    const served = Object.fromEntries(Object.entries(verdicts).map(([name, list]) => [name, [...list]]));
    const slept = [];
    const result = await dispatchV2Action({
      action: act, taskText: 'do it', targetDir: dir,
      paths: { taskFile: join(dir, 'task.md'), outFile: join(dir, 'out.md') },
      pools, bullswarmDir, strictPool, preferredPool, maxMechanicalRetries: 1,
      dependencies: {
        now: () => clock.at,
        random,
        uuid: () => 'session-fixed',
        sleep: async (ms) => { slept.push(ms); clock.at += ms; },
        watchOnce: async (c, _task, _dir, paths) => {
          const item = served[c.name]?.shift();
          if (!item) throw new Error(`no verdict left for ${c.name}`);
          return typeof item === 'function' ? item({ paths }) : item;
        },
        ...extra,
      },
    });
    return { result, slept };
  };
  const cool = (name) => loadState(home).pools?.[name]?.throttleCool ?? null;
  return { root, home, clock, go, cool, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const picked = (result) => result.attempts.map((attempt) => attempt.pool);

test('a throttle writes the cool-off and its own retry sleeps to its end', async () => {
  const f = fixture();
  try {
    const { result, slept } = await f.go({ a: [throttle(), good] });
    assert.equal(result.ok, true);
    assert.deepEqual(picked(result), ['a', 'a'], 'the backoff replays its own cooling pool');
    const stored = f.cool('a');
    assert.equal(stored.at, new Date(T0).toISOString());
    assert.equal(stored.until, new Date(T0 + MIN).toISOString());
    assert.deepEqual(slept, [MIN], 'max(20 s backoff, cool-off end) with no jitter');
    assert.equal(result.attempts[0].coolUntil, new Date(T0 + MIN).toISOString());
    assert.equal(f.cool('b'), null);
  } finally { f.cleanup(); }
});

test('the step jitter adds up to 15 s past the cool-off end', async () => {
  const f = fixture();
  try {
    const { slept } = await f.go({ a: [throttle(), good] }, { random: () => 0.5 });
    // Cool-off 60 s * (1 + 0.5 * 0.25) = 67.5 s, plus 0.5 * 15 s.
    assert.deepEqual(slept, [67_500 + 7_500]);
  } finally { f.cleanup(); }
});

test('a second dispatch in the same home skips the cooling pool and picks another', async () => {
  const f = fixture();
  try {
    await f.go({ a: [throttle(), throttle(), throttle()] }, { pools: [connector('a')] });
    const until = Date.parse(f.cool('a').until);
    f.clock.at = until - 30 * S;
    const { result } = await f.go({ b: [good] });
    assert.equal(result.ok, true);
    assert.deepEqual(picked(result), ['b']);
  } finally { f.cleanup(); }
});

test('throttleRetries still stops at 2; a later cool-off goes up the ladder', async () => {
  const f = fixture();
  try {
    const { result, slept } = await f.go({ a: [throttle(), throttle(), throttle(), good] }, { pools: [connector('a')] });
    assert.equal(result.ok, false);
    assert.equal(result.failureKind, 'throttle');
    assert.deepEqual(picked(result), ['a', 'a', 'a']);
    // 60 s (level 0), then 120 s (level 1, right after the first ended).
    assert.deepEqual(slept, [MIN, 2 * MIN]);
    assert.equal(f.cool('a').level, 2);
  } finally { f.cleanup(); }
});

test('a cool-off longer than 2 minutes is not slept: the step goes to the caller with its end', async () => {
  const f = fixture();
  try {
    // An earlier cool-off at level 1 ended 10 s ago: this throttle cools 240 s.
    updateState(f.home, (state) => {
      state.pools = { a: { throttleCool: { at: new Date(T0 - 130 * S).toISOString(), until: new Date(T0 - 10 * S).toISOString(), level: 1, hits: 1 } } };
    });
    const { result, slept } = await f.go({ a: [throttle()] }, { pools: [connector('a')] });
    assert.equal(result.ok, false);
    assert.equal(result.failureKind, 'throttle');
    assert.deepEqual(slept, []);
    assert.equal(result.attempts.length, 1);
    const until = new Date(T0 + 4 * MIN).toISOString();
    assert.equal(f.cool('a').until, until);
    assert.equal(result.retryAfter, until);
    assert.match(result.verdict.why, new RegExp(`no retry: a rate-limited 0s ago, cooling until ${until.replace(/\./g, '\\.')}`));
  } finally { f.cleanup(); }
});

test('an act step whose worker started writes the cool-off and is not retried', async () => {
  const f = fixture();
  try {
    const { result, slept } = await f.go({ a: [throttle()] }, { act: { ...action, role: 'act' } });
    assert.equal(result.ok, false);
    assert.equal(result.attempts.length, 1);
    assert.deepEqual(slept, []);
    assert.ok(f.cool('a'), 'the pool still cools for others');
  } finally { f.cleanup(); }
});

test('a usage limit writes no cool-off', async () => {
  const f = fixture();
  try {
    const { result } = await f.go({ a: [quota()] }, { pools: [connector('a')] });
    assert.equal(result.failureKind, 'quota');
    assert.equal(f.cool('a'), null);
  } finally { f.cleanup(); }
});

test('a pinned pool is still dispatched while cooling', async () => {
  const f = fixture();
  try {
    await f.go({ a: [throttle(), throttle(), throttle()] }, { pools: [connector('a')] });
    f.clock.at = Date.parse(f.cool('a').until) - 30 * S;
    const { result } = await f.go({ a: [good] }, { strictPool: 'a' });
    assert.equal(result.ok, true);
    assert.deepEqual(picked(result), ['a']);
  } finally { f.cleanup(); }
});

test('a cool-off that cannot be written does not fail the step', async () => {
  // A wholly unwritable home already fails a dispatch at its decision-log
  // append; here only the cool-off write is refused (EACCES).
  const f = fixture();
  try {
    const refuseCool = (dir, mutator) => {
      const probe = loadState(dir);
      mutator(probe);
      if (Object.values(probe.pools ?? {}).some((record) => record?.throttleCool)) {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      }
      return updateState(dir, mutator);
    };
    const { result, slept } = await f.go({ a: [throttle(), good] }, { extra: { updateState: refuseCool } });
    assert.equal(result.ok, true);
    assert.deepEqual(picked(result), ['a', 'a']);
    assert.deepEqual(slept, [20 * S], 'the short backoff alone');
    assert.equal(f.cool('a'), null);
  } finally { f.cleanup(); }
});

test('a new pick whose only pool is cooling waits for its end within 2 minutes, once', async () => {
  const f = fixture();
  try {
    updateState(f.home, (state) => {
      state.pools = { a: { throttleCool: { at: new Date(T0 - 10 * S).toISOString(), until: new Date(T0 + 50 * S).toISOString(), level: 0, hits: 1 } } };
    });
    const { result, slept } = await f.go({ a: [good] }, { pools: [connector('a')] });
    assert.equal(result.ok, true);
    assert.deepEqual(picked(result), ['a']);
    assert.deepEqual(slept, [50 * S]);
  } finally { f.cleanup(); }
});

test('a new pick whose only pool cools past 2 minutes fails unavailable naming the end', async () => {
  const f = fixture();
  try {
    const until = new Date(T0 + 4 * MIN).toISOString();
    updateState(f.home, (state) => {
      state.pools = { a: { throttleCool: { at: new Date(T0).toISOString(), until, level: 2, hits: 1 } } };
    });
    const { result, slept } = await f.go({}, { pools: [connector('a')] });
    assert.equal(result.ok, false);
    assert.equal(result.failureKind, 'unavailable');
    assert.deepEqual(result.attempts, []);
    assert.deepEqual(slept, []);
    assert.match(result.verdict.why, new RegExp(`a rate-limited 0s ago, cooling until ${until.replace(/\./g, '\\.')}`));
  } finally { f.cleanup(); }
});

test('pools status and the held reason name the cool-off', () => {
  const pool = { name: 'cf:deepseek', enabled: true, throttleCool: { at: new Date(T0).toISOString(), until: new Date(T0 + MIN).toISOString(), via: 'cf:deepseek' } };
  assert.equal(poolStatusText(pool, T0 + 40 * S), 'cooling · rate-limited 40s ago, until 2026-11-28T10:01:00.000Z');
  assert.match(poolStatusText(pool, T0 + MIN), /^ready/);
  const part = coolPart(pool, T0 + 40 * S);
  assert.deepEqual(part, ['rate-limited 40s ago, cooling', T0 + MIN, false]);
  assert.equal(coolPart(pool, T0 + MIN), null);
});
