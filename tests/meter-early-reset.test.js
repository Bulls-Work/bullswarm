import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendMeterHistory, getMeterReading, readMeterHistory, refreshMeterAfterQuota } from '../src/meters/registry.js';
import { MeterCache, windowSpent } from '../src/meters/framework.js';
import { buildPools } from '../src/lib/config.js';
import { limitWindowsNamed, meterReadingOf } from '../src/lib/quota.js';
import { watchOnce } from '../src/lib/watch.js';
import { meterSourceLabel, poolStatusText } from '../src/cli.js';
import { budgetModel } from '../src/workflow/budget-model.js';
import { budgetLines } from '../src/workflow/budget-view.js';

// 2026-12-23: a Claude login was refused with "You've hit your weekly limit ·
// resets Dec 26 at 2am (Asia/Hong_Kong)". The owner reset the week by hand:
// its reset date stayed, its usage fell to 0-1%, the provider answered again,
// and Bullswarm still kept the login out until 26 December with "5h=100%".
const NOW = Date.parse('2026-12-23T03:00:00Z');
const WEEK_RESET = Date.parse('2026-12-25T18:00:00Z');
const MIN = 60_000;
const H = 60 * MIN;
const DAY = 24 * H;
const FIVE_RESET = NOW + 3 * H;
const POOL = 'fake-metered';
const WEEKLY_NOTICE = "You've hit your weekly limit · resets Dec 26 at 2am (Asia/Hong_Kong)";
const connector = {
  name: POOL, meter: { type: 'reader', window: 'weekly+5h' }, subscription: { quotaWindow: 'weekly' },
  flags: { testFixture: true }, lanes: ['chore'],
};
const iso = (ms) => new Date(ms).toISOString();
const win = (utilization, resetMs) => ({ utilization, resets_at: resetMs == null ? null : iso(resetMs) });

function reading(at, { five = 12, week = 99, fiveReset = FIVE_RESET, weekReset = WEEK_RESET, ...rest } = {}) {
  return { pool: POOL, captured_at: iso(at), five_hour: win(five, fiveReset), seven_day: win(week, weekReset), monthly: null, ...rest };
}

function fixture(t, before = reading(NOW - MIN)) {
  const home = mkdtempSync(join(tmpdir(), 'bullswarm-early-reset-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, 'connectors'), { recursive: true });
  writeFileSync(join(home, 'connectors', `${POOL}.json`), JSON.stringify(connector));
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1, pools: { [POOL]: { enabled: true } }, incumbents: {}, decisionLog: [], config: { depthLimit: 2 },
  }));
  const cache = new MeterCache(join(home, 'meters'));
  if (before) cache.put(POOL, before);
  const refuse = (opts = {}) => refreshMeterAfterQuota(POOL, {
    bullswarmDir: home, connector, nowMs: NOW, resetAtMs: WEEK_RESET, reason: WEEKLY_NOTICE,
    reader: async () => { throw new Error('meter unavailable'); }, ...opts,
  });
  const live = (at, windows) => getMeterReading(POOL, {
    bullswarmDir: home, nowMs: at, force: true, shareMs: 0, singleFlight: false, reader: async () => reading(at, windows),
  });
  const poolOf = (r, at) => buildPools(home, at, { [POOL]: r }).pools.find((p) => p.name === POOL);
  return { home, cache, refuse, live, poolOf };
}

test('a weekly notice blocks the week, not the 5h window, and every view says so', async (t) => {
  const f = fixture(t);
  const r = await f.refuse();
  assert.equal(r.quotaRefusal.window, 'weekly');
  assert.deepEqual(r.snapshot.five_hour, win(12, FIVE_RESET), 'the 5h window keeps its own reading');
  assert.equal(r.snapshot.seven_day.utilization, 100);
  assert.equal(r.snapshot.seven_day.resets_at, iso(WEEK_RESET));

  const at = NOW + 2 * MIN;
  const pool = f.poolOf(await getMeterReading(POOL, { bullswarmDir: f.home, nowMs: at }), at);
  assert.equal(pool.quotaRefusalWindow, 'weekly');
  assert.equal(pool.fiveHourUsedPct, 12);
  assert.equal(pool.burstGate, false);
  assert.deepEqual(windowSpent(pool, at), { window: 'weekly', resetsAt: iso(WEEK_RESET) });
  assert.equal(poolStatusText(pool, at), `not ready · at its weekly limit until ${iso(WEEK_RESET)}`);
  assert.equal(meterSourceLabel(pool, at), 'blocked · refused 2m ago');
  const row = budgetModel([pool], { now: at }).rows[0];
  assert.equal(row.quotaRefusalWindow, 'weekly');
  assert.deepEqual(row.windows.map((w) => [w.key, w.usedPct]), [['5h', 12], ['7d', 100]]);
  assert.match(budgetLines({ rows: [row] }, { ansi: false, width: 100, nowMs: at }).lines[0], /blocked · refused 2m ago/);
});

test('a week reset early by hand lifts the block, although its reset date stays', async (t) => {
  const f = fixture(t);
  await f.refuse();
  const held = await f.live(NOW + 5 * MIN, { week: 99 });
  assert.equal(held.source, 'quota-refusal', 'refused at 99% and still 99%');
  const at = NOW + 10 * MIN;
  const r = await f.live(at, { week: 1 });
  assert.equal(r.source, 'live');
  assert.equal(r.snapshot.seven_day.utilization, 1);
  assert.equal(f.cache.get(POOL).quota_refusal, undefined);
  const pool = f.poolOf(r, at);
  assert.equal(windowSpent(pool, at), null);
  assert.equal(poolStatusText(pool, at), 'ready');
});

test('watchOnce writes the refusal onto the window the notice names', async (t) => {
  const now = Date.now();
  const f = fixture(t, reading(now - MIN, { fiveReset: now + 3 * H, weekReset: now + 3 * DAY }));
  const child = {
    ...connector,
    spawn: { cmd: [process.execPath, '-e', "console.error(\"You've hit your weekly limit · resets in 3 days\"); process.exit(1)"] },
    outputExtraction: { strategy: 'stdout' }, authSignatures: [], quotaSignatures: ['hit your weekly limit'],
  };
  const v = await watchOnce(child, 'Do the work.', f.home, { taskFile: join(f.home, 't.md'), outFile: join(f.home, 'o.md') }, {
    bullswarmDir: f.home, poolName: POOL, meterReader: async () => { throw new Error('meter unavailable'); },
  });
  assert.equal(v.failureKind, 'quota');
  assert.equal(v.meterRefresh.quotaRefusal.window, 'weekly');
});

for (const [reason, aheadMs, window] of [
  ["You've hit your session limit · resets 2pm", 3 * H, '5h'],
  ["You've hit your 5-hour limit · resets 2pm", 3 * H, '5h'],
  // The week can be hours from its end: the notice names it, the length cannot.
  ["You've hit your weekly limit · resets 2pm", 2 * H, 'weekly'],
  ["You've hit your Opus weekly limit · resets Dec 26 at 2am", 2 * DAY, 'weekly'],
  ["You've hit your weekly Sonnet 4.5 limit · resets Dec 26 at 2am", 2 * DAY, 'weekly'],
  ["You've hit your 7-day limit · resets Dec 26 at 2am", 2 * DAY, 'weekly'],
  ["You've hit your org's monthly usage limit · resets Dec 28", 5 * DAY, 'monthly'],
  ["You've hit your 5-hour limit · weekly limit 80% used", 3 * H, '5h'],
  // No window named: the length of the reset decides, else as before.
  ["You've hit your limit · resets Dec 26 at 2am", 2 * DAY, 'weekly'],
  ["You've hit your limit · resets in 9 days", 9 * DAY, 'monthly'],
  ["You've hit your limit · resets 2pm", 3 * H, '5h'],
  ['Weekly/Monthly Limit Exhausted', 2 * DAY, 'weekly'],
  [null, 2 * DAY, 'weekly'],
]) {
  test(`the refused window of ${JSON.stringify(reason)}, ${aheadMs / H} h ahead, is ${window}`, async (t) => {
    const f = fixture(t);
    const r = await f.refuse({ reason, resetAtMs: NOW + aheadMs });
    assert.equal(r.quotaRefusal.window, window);
    assert.equal(r.snapshot.five_hour.utilization, window === '5h' ? 100 : 12);
  });
}

test('a weekly notice with no reset takes the week\'s own measured reset, not the 5h one', async (t) => {
  const f = fixture(t);
  const r = await f.refuse({ reason: "You've hit your weekly limit", resetAtMs: null });
  assert.equal(r.quotaRefusal.window, 'weekly');
  assert.equal(r.quotaRefusal.resetSource, 'measured');
  assert.equal(r.quotaRefusal.resetsAt, iso(WEEK_RESET));
});

test('the 5h window reset early lifts a session refusal; the full week does not hide it', async (t) => {
  const f = fixture(t, reading(NOW - MIN, { five: 97, week: 60 }));
  const refused = await f.refuse({ reason: "You've hit your session limit · resets 2pm", resetAtMs: FIVE_RESET });
  assert.equal(refused.quotaRefusal.window, '5h');
  const held = await f.live(NOW + 5 * MIN, { five: 97, week: 0 });
  assert.equal(held.source, 'quota-refusal', 'the week falling says nothing about the 5h window');
  // An idle 5h window names no reset.
  const r = await f.live(NOW + 10 * MIN, { five: 0, fiveReset: null, week: 61 });
  assert.equal(r.source, 'live');
});

test('a weekly refusal is not lifted by a fresh 5h window', async (t) => {
  const f = fixture(t, reading(NOW - MIN, { five: 80 }));
  await f.refuse();
  const at = NOW + 4 * H;
  const r = await f.live(at, { five: 0, fiveReset: at + 5 * H, week: 99 });
  assert.equal(r.source, 'quota-refusal');
  assert.equal(r.snapshot.five_hour.utilization, 0, 'the 5h window shows its live number');
  assert.equal(windowSpent(f.poolOf(r, at), at)?.window, 'weekly');
});

test('a meter at 43% whose provider refuses keeps the pool blocked at 43%, 44% and a little less', async (t) => {
  const f = fixture(t, reading(NOW - MIN, { week: 43 }));
  await f.refuse();
  for (const [i, week] of [43, 44, 42.6, 38].entries()) {
    assert.equal((await f.live(NOW + (i + 1) * 5 * MIN, { week })).source, 'quota-refusal', `${week}%`);
  }
  assert.equal((await f.live(NOW + 30 * MIN, { week: 1 })).source, 'live');
});

test('a late meter: the highest usage read since the refusal is what a reset must fall from', async (t) => {
  const f = fixture(t, reading(NOW - MIN, { week: 5 }));
  await f.refuse();
  assert.equal((await f.live(NOW + 5 * MIN, { week: 6 })).source, 'quota-refusal');
  assert.equal((await f.live(NOW + 10 * MIN, { week: 99 })).source, 'quota-refusal');
  assert.equal((await f.live(NOW + 15 * MIN, { week: 98 })).source, 'quota-refusal');
  assert.equal((await f.live(NOW + 20 * MIN, { week: 0 })).source, 'live');
});

test('nothing read before the refusal, or nothing read now, lifts nothing', async (t) => {
  const none = fixture(t, null);
  await none.refuse();
  assert.equal((await none.live(NOW + 5 * MIN, { week: 43 })).source, 'quota-refusal');
  assert.equal((await none.live(NOW + 10 * MIN, { week: 0 })).source, 'live', '43% was read since');

  const f = fixture(t);
  await f.refuse();
  assert.equal((await f.live(NOW + 5 * MIN, { week: null })).source, 'quota-refusal');
  assert.equal((await f.live(NOW + 10 * MIN, { seven_day: null })).source, 'quota-refusal');
  // A provider may hand back an answer it took before the refusal.
  const old = await f.live(NOW + 15 * MIN, { week: 60, captured_at: iso(NOW - 4 * MIN) });
  assert.equal(old.source, 'quota-refusal');
  assert.equal((await f.live(NOW + 20 * MIN, { week: 0 })).source, 'live', 'the usage before is still known');
});

test('a reading of the window before is not the usage before the refusal', async (t) => {
  // The cached 95% belongs to the 5h window that ended 30 s after the refusal.
  const f = fixture(t, reading(NOW - MIN, { five: 95, fiveReset: NOW + 30_000 }));
  await f.refuse({ reason: "You've hit your session limit · resets 4pm", resetAtMs: NOW + 5 * H });
  const r = await f.live(NOW + 10 * MIN, { five: 43, fiveReset: NOW + 5 * H });
  assert.equal(r.source, 'quota-refusal');
});

test('a second refusal while the first holds keeps the usage read before', async (t) => {
  const f = fixture(t);
  await f.refuse();
  await f.refuse({ nowMs: NOW + MIN });
  assert.equal((await f.live(NOW + 5 * MIN, { week: 99 })).source, 'quota-refusal');
  await f.refuse({ nowMs: NOW + 6 * MIN });
  assert.equal((await f.live(NOW + 10 * MIN, { week: 0 })).source, 'live');
});

test("a model's week that resets before the whole week is not lifted by the date the week had all along", async (t) => {
  const f = fixture(t, reading(NOW - MIN, { week: 60 }));
  await f.refuse({ reason: "You've hit your Opus weekly limit · resets Dec 24 at 2am", resetAtMs: WEEK_RESET - 2 * DAY + H });
  assert.equal((await f.live(NOW + 5 * MIN, { week: 61 })).source, 'quota-refusal');
  assert.equal((await f.live(NOW + 10 * MIN, { week: 2, weekReset: WEEK_RESET + 7 * DAY })).source, 'live');
});

// --- markers the code before this one left on disk --------------------------

const oldMarker = (reason, over = {}) => ({
  source: 'quota-refusal', refused_at: iso(NOW), resets_at: iso(WEEK_RESET), reset_source: 'named', window: '5h', reason, ...over,
});
function oldSnapshot(at, { week, reason = WEEKLY_NOTICE, marker = oldMarker(reason) }) {
  return {
    ...reading(at, { week }),
    [marker.window === '5h' ? 'five_hour' : 'seven_day']: {
      utilization: 100, resets_at: marker.resets_at, source: 'quota-refusal', reset_source: 'named',
    },
    source: 'quota-refusal',
    quota_refusal: marker,
  };
}

for (const [name, reason] of [['whose text names the week', WEEKLY_NOTICE], ['whose reset is days ahead', "You've hit your limit"]]) {
  test(`an old 5h marker ${name} is lifted by a free live reading`, async (t) => {
    // As found on disk after live reads: the week at 0%, "5h=100%". That 0%
    // was read after the refusal, so the login is free before the next read.
    const f = fixture(t, oldSnapshot(NOW + 5 * MIN, { week: 0, reason }));
    const at = NOW + 6 * MIN;
    const cached = await getMeterReading(POOL, { bullswarmDir: f.home, nowMs: at });
    assert.equal(cached.quotaRefusal, undefined);
    assert.equal(cached.fiveHourUsedPct, null);
    assert.equal(windowSpent(f.poolOf(cached, at), at), null);
    const r = await f.live(NOW + 10 * MIN, { week: 1 });
    assert.equal(r.source, 'live');
    assert.equal(windowSpent(f.poolOf(r, NOW + 10 * MIN), NOW + 10 * MIN), null);
    assert.equal(f.cache.get(POOL).quota_refusal, undefined);
  });
}

test('an old marker no live read has followed is judged by the week it kept', async (t) => {
  const full = fixture(t, oldSnapshot(NOW, { week: 99 }));
  assert.equal((await full.live(NOW + 5 * MIN, { week: 99 })).quotaRefusal?.window, 'weekly');
  assert.equal((await full.live(NOW + 10 * MIN, { week: 20 })).source, 'live');
  const low = fixture(t, oldSnapshot(NOW, { week: 43 }));
  assert.equal((await low.live(NOW + 5 * MIN, { week: 44 })).source, 'quota-refusal');
});

test('an old marker on the right window stays blocked at 43%', async (t) => {
  const marker = oldMarker("You've hit your session limit · resets 2pm", { resets_at: iso(FIVE_RESET) });
  const f = fixture(t, oldSnapshot(NOW, { week: 20, marker }));
  const r = await f.live(NOW + 5 * MIN, { five: 43, week: 20 });
  assert.equal(r.quotaRefusal?.window, '5h');
});

test('a guessed week is not filled into a sampler file as a reading', async (t) => {
  const f = fixture(t, null);
  await f.refuse({ reason: "You've hit your weekly limit", resetAtMs: null });
  const snaps = join(f.home, 'snaps');
  mkdirSync(snaps);
  const at = NOW + 5 * MIN;
  writeFileSync(join(snaps, `${POOL}.json`), JSON.stringify({ captured_at: iso(at), five_hour: win(4, FIVE_RESET) }));
  process.env.BULLSWARM_METER_SNAPSHOT_DIR = snaps;
  t.after(() => { delete process.env.BULLSWARM_METER_SNAPSHOT_DIR; });
  const r = await getMeterReading(POOL, { bullswarmDir: f.home, nowMs: at });
  assert.equal(r.source, 'snapshot');
  assert.equal(windowSpent(f.poolOf(r, at), at), null);
});

// --- a second refusal while the first one still runs ------------------------

for (const reason of ["You've hit your limit", 'quota exceeded']) {
  for (const meterUp of [false, true]) {
    test(`"${reason}" two minutes after a weekly notice does not replace it (meter ${meterUp ? 'up' : 'down'})`, async (t) => {
      const f = fixture(t, reading(NOW - MIN, { week: 43 }));
      await f.refuse();
      const answer = (at) => ({ reader: async () => reading(at, { week: 43 }) });
      const second = await f.refuse({ reason, resetAtMs: null, nowMs: NOW + 2 * MIN, ...(meterUp ? answer(NOW + 2 * MIN) : {}) });
      assert.deepEqual([second.quotaRefusal.window, second.quotaRefusal.resetSource, second.quotaRefusal.resetsAt], ['weekly', 'named', iso(WEEK_RESET)]);
      assert.equal(second.quotaRefusal.refusedAt, iso(NOW + 2 * MIN));
      assert.equal(second.snapshot.five_hour.utilization, 12);
      for (const minutes of [5, 10, 20]) {
        const at = NOW + minutes * MIN;
        assert.equal(windowSpent(f.poolOf(await f.live(at, { week: 43 }), at), at)?.window, 'weekly');
        await f.refuse({ nowMs: at + MIN, ...answer(at + MIN) });
      }
      assert.equal((await f.live(NOW + 30 * MIN, { week: 0 })).source, 'live');
    });
  }
}

test('a full 5h reading behind a notice that names nothing does not replace the week', async (t) => {
  const f = fixture(t, reading(NOW - MIN, { five: 97, week: 43 }));
  await f.refuse();
  await f.refuse({ reason: "You've hit your limit", resetAtMs: FIVE_RESET, resetSource: 'measured', nowMs: NOW + MIN });
  assert.equal((await f.live(NOW + 5 * MIN, { five: 97, week: 43 })).quotaRefusal?.window, 'weekly');
});

test('with a session and a weekly refusal running, the one that ends last is kept, in either order', async (t) => {
  const session = { reason: "You've hit your session limit · resets 2pm", resetAtMs: FIVE_RESET };
  for (const order of [[{}, session], [session, {}]]) {
    const f = fixture(t, reading(NOW - MIN, { week: 43 }));
    await f.refuse(order[0]);
    const r = await f.refuse({ ...order[1], nowMs: NOW + MIN });
    assert.equal(r.quotaRefusal.window, 'weekly');
    assert.equal(r.snapshot.five_hour.utilization, 100, 'the session limit shows too');
    assert.equal((await f.live(NOW + 4 * H, { five: 0, fiveReset: null, week: 43 })).quotaRefusal?.resetsAt, iso(WEEK_RESET));
  }
});

test('watchOnce: a refusal that names nothing leaves the weekly one in place', async (t) => {
  const now = Date.now();
  const f = fixture(t, reading(now - MIN, { week: 43, fiveReset: now + 3 * H, weekReset: now + 3 * DAY }));
  const { quotaSignatures } = JSON.parse(readFileSync(new URL('../src/providers/claude-code/connector.json', import.meta.url), 'utf8'));
  const say = (line) => watchOnce({
    ...connector, spawn: { cmd: [process.execPath, '-e', `console.error(${JSON.stringify(line)}); process.exit(1)`] },
    outputExtraction: { strategy: 'stdout' }, authSignatures: [], quotaSignatures,
  }, 'Do the work.', f.home, { taskFile: join(f.home, 't.md'), outFile: join(f.home, 'o.md') }, {
    bullswarmDir: f.home, poolName: POOL, usageLimitsToCaller: true, meterReader: async () => { throw new Error('meter unavailable'); },
  });
  await say("You've hit your weekly limit · resets in 3 days");
  assert.equal((await say("You've hit your limit")).meterRefresh.quotaRefusal.window, 'weekly');
});

// --- no reading from before the refusal --------------------------------------

test('with no usage from before, about 0% of the refused window lifts the block, 43% does not', async (t) => {
  const old = { ...oldSnapshot(NOW, { marker: oldMarker(WEEKLY_NOTICE, { window: 'weekly' }) }), five_hour: null };
  for (const week of [0, 1, 2, 43]) {
    const disk = fixture(t, old);
    const fresh = fixture(t, null);
    await fresh.refuse();
    for (const f of [disk, fresh]) {
      const r = await f.live(NOW + 10 * MIN, { week, five_hour: null });
      assert.equal(r.source, week === 43 ? 'quota-refusal' : 'live', `${week}%`);
    }
  }
});

test('a meter that read about 0% before the refusal too proves nothing with 0%', async (t) => {
  const f = fixture(t, reading(NOW - MIN, { week: 1 }));
  await f.refuse();
  assert.equal((await f.live(NOW + 5 * MIN, { week: 0 })).source, 'quota-refusal');
});

for (const [name, reason, namedMs, weekReset] of [
  ['a rounded wait', "You've hit your usage limit. Try again in 2 days 15 hours", NOW + 2 * DAY, NOW + 2 * DAY + 15 * H],
  ['a date two minutes off', WEEKLY_NOTICE, WEEK_RESET, WEEK_RESET + 2 * MIN],
  ["a model's own week", "You've hit your Opus weekly limit · resets Dec 24 at 2am", WEEK_RESET - 2 * DAY, WEEK_RESET],
]) {
  test(`${name}: a later reset of a week that ran before the refusal lifts nothing at 43%`, async (t) => {
    const f = fixture(t, null);
    await f.refuse({ reason, resetAtMs: namedMs });
    assert.equal((await f.live(NOW + 5 * MIN, { week: 43, weekReset })).source, 'quota-refusal');
    assert.equal((await f.live(NOW + 10 * MIN, { week: 44, weekReset })).source, 'quota-refusal');
    assert.equal((await f.live(NOW + 15 * MIN, { week: 20, weekReset })).source, 'live');
  });
}

test('with no usage from before, a week that began after the refusal lifts the block', async (t) => {
  const f = fixture(t, null);
  await f.refuse();
  assert.equal((await f.live(NOW + DAY, { week: 30, weekReset: NOW + H + 7 * DAY })).source, 'live');
});

test("the whole week ending on its date does not lift a model's later week", async (t) => {
  const wholeReset = NOW + 6 * H;
  const f = fixture(t, reading(NOW - MIN, { week: 60, weekReset: wholeReset }));
  await f.refuse({ reason: "You've hit your Opus weekly limit · resets Dec 26 at 2am" });
  for (const [hours, week] of [[7, 1], [8, 2], [30, 9]]) {
    const r = await f.live(NOW + hours * H, { week, weekReset: wholeReset + 7 * DAY });
    assert.equal(r.quotaRefusal?.resetsAt, iso(WEEK_RESET), `${hours} h later`);
  }
});

test('a wait rounded up past the real reset: the early reset is seen, and so is the real one', async (t) => {
  const weekReset = NOW + 2 * DAY + 15 * H;
  const refused = async () => {
    const f = fixture(t, reading(NOW - MIN, { week: 99, weekReset }));
    const reason = "You've hit your weekly limit · resets in 3 days";
    await f.refuse({ reason, resetAtMs: NOW + 3 * DAY });
    await f.refuse({ reason, resetAtMs: NOW + 5 * MIN + 3 * DAY, nowMs: NOW + 5 * MIN });
    assert.equal((await f.live(NOW + 10 * MIN, { week: 99, weekReset })).source, 'quota-refusal');
    return f;
  };
  assert.equal((await (await refused()).live(NOW + 20 * MIN, { week: 0, weekReset })).source, 'live');
  assert.equal((await (await refused()).live(weekReset + MIN, { week: 3, weekReset: weekReset + 7 * DAY })).source, 'live');
});

// --- which window ------------------------------------------------------------

test("a session notice does not take the full week's measured reset", async (t) => {
  const f = fixture(t, reading(NOW - MIN, { five: 60, week: 96 }));
  const r = await f.refuse({ reason: "You've hit your session limit", resetAtMs: WEEK_RESET, resetSource: 'measured' });
  assert.deepEqual([r.quotaRefusal.window, r.quotaRefusal.resetSource, r.quotaRefusal.resetsAt], ['5h', 'measured', iso(FIVE_RESET)]);
  assert.equal(r.snapshot.seven_day.utilization, 96);
});

test('of two windows a notice names, the one its reset fits is the refused one', async (t) => {
  const f = fixture(t);
  const r = await f.refuse({ reason: '5-hour limit ok, weekly limit spent, resets Dec 26 at 2am' });
  assert.equal(r.quotaRefusal.window, 'weekly');
  assert.equal((await f.live(NOW + 5 * MIN, { week: 0 })).source, 'live');
});

test('a week named without a reset, on a pool that never read a week, blocks nothing', async (t) => {
  const f = fixture(t, reading(NOW - MIN, { seven_day: null }));
  const r = await f.refuse({ reason: "You've hit your weekly limit", resetAtMs: null });
  assert.deepEqual([r.quotaRefusal.window, r.quotaRefusal.resetSource], ['weekly', 'guessed']);
  assert.deepEqual(r.snapshot.five_hour, win(12, FIVE_RESET));
  assert.equal(windowSpent(f.poolOf(r, NOW), NOW), null);
});

// --- old markers judged by what this home had read ----------------------------

test('an old 5h marker with the week read at 43% since stays on the week, blocked at 43%', async (t) => {
  const f = fixture(t, oldSnapshot(NOW + 5 * MIN, { week: 43 }));
  const at = NOW + 6 * MIN;
  const cached = await getMeterReading(POOL, { bullswarmDir: f.home, nowMs: at });
  assert.equal(cached.fiveHourUsedPct, null);
  assert.equal(windowSpent(f.poolOf(cached, at), at)?.window, 'weekly');
  assert.equal((await f.live(NOW + 10 * MIN, { week: 43 })).quotaRefusal?.window, 'weekly');
  assert.equal((await f.live(NOW + 15 * MIN, { week: 20 })).source, 'live');
});

test('the reading history gives an old marker the usage from before the refusal', async (t) => {
  // The login was used again after the early reset, before the update.
  const cases = [
    [[[-20, 98], [-1, 99]], 12, 'live'],
    [[[-20, 42], [-1, 43]], 40, 'quota-refusal'],
    // An earlier early reset: 99% was before it, 43% after.
    [[[-90, 99], [-60, 1], [-1, 43]], 40, 'quota-refusal'],
    // 100% may be an older marker's own number.
    [[[-20, 43], [-1, 100]], 40, 'quota-refusal'],
    // After the refusal is not before it.
    [[[2, 99]], 12, 'quota-refusal'],
  ];
  for (const [history, week, source] of cases) {
    for (const marker of [oldMarker(WEEKLY_NOTICE), oldMarker(WEEKLY_NOTICE, { window: 'weekly' })]) {
      const f = fixture(t, oldSnapshot(NOW + 5 * MIN, { week, marker }));
      for (const [minutes, used] of history) {
        appendMeterHistory(POOL, reading(NOW + minutes * MIN, { week: used }), { dir: f.cache.dir });
      }
      assert.equal((await f.live(NOW + 10 * MIN, { week })).source, source, JSON.stringify([history, marker.window]));
    }
  }
});

test('an old marker whose kept week was over at the refusal is not judged by it', async (t) => {
  // The meter had been silent since before that week ended. 43% is the new
  // week, and a model's week named to end a day before it still runs.
  const marker = oldMarker("You've hit your Opus weekly limit · resets Dec 25 at 2am", { resets_at: iso(WEEK_RESET - DAY) });
  const old = oldSnapshot(NOW, { marker });
  old.seven_day = win(99, NOW - H);
  const f = fixture(t, old);
  assert.equal((await f.live(NOW + MIN, { week: 43 })).quotaRefusal?.window, 'weekly');
  assert.equal((await f.live(NOW + 5 * MIN, { week: 1 })).source, 'live');
});

test('an old guessed marker leaves a full week that was really read in place', async (t) => {
  const marker = oldMarker("Weekly limit reached", { reset_source: 'guessed', resets_at: iso(NOW + 5 * H) });
  const f = fixture(t, oldSnapshot(NOW, { week: 100, marker }));
  const at = NOW + MIN;
  const pool = f.poolOf(await getMeterReading(POOL, { bullswarmDir: f.home, nowMs: at }), at);
  assert.equal(windowSpent(pool, at)?.window, 'weekly');
});

// --- second review ------------------------------------------------------------

test("the whole week ending on its date and read as 0% with no date does not lift a model's later week", async (t) => {
  const wholeReset = NOW + 6 * H;
  const fresh = fixture(t, reading(NOW - MIN, { week: 43, weekReset: wholeReset }));
  await fresh.refuse({ reason: "You've hit your Opus weekly limit · resets Dec 26 at 2am" });
  const old = oldSnapshot(NOW, { reason: "You've hit your Opus weekly limit · resets Dec 26 at 2am" });
  old.seven_day = win(43, wholeReset);
  for (const f of [fresh, fixture(t, old)]) {
    assert.equal((await f.live(wholeReset + MIN, { week: 0, weekReset: null })).quotaRefusal?.resetsAt, iso(WEEK_RESET));
  }
  // Before its date, 0% without a date is a week reset by hand.
  const early = fixture(t);
  await early.refuse();
  assert.equal((await early.live(NOW + 5 * MIN, { week: 0, weekReset: null })).source, 'live');
});

test('a second weekly notice with an earlier reset does not shorten the block', async (t) => {
  const f = fixture(t, reading(NOW - MIN, { week: 43 }));
  await f.refuse();
  await f.refuse({ reason: "You've hit your Opus weekly limit · resets Dec 25 at 2am", resetAtMs: WEEK_RESET - DAY, nowMs: NOW + MIN });
  const r = await f.live(WEEK_RESET - DAY + H, { week: 43, fiveReset: WEEK_RESET });
  assert.equal(r.quotaRefusal?.resetsAt, iso(WEEK_RESET));
});

test('the reading history keeps what the meter read, not the 100% of the marker', async (t) => {
  const f = fixture(t, reading(NOW - MIN, { week: 43 }));
  await f.refuse();
  await f.live(NOW + 5 * MIN, { week: 43 });
  await f.live(NOW + 10 * MIN, { week: 44 });
  await f.live(NOW + 15 * MIN, { week: 1 });
  assert.deepEqual(readMeterHistory(POOL, { dir: f.cache.dir }).map((e) => e.weekly?.utilization), [43, 44, 1]);
});

test('behind a running weekly block, the meter still shows the full week to a later refusal', async (t) => {
  const f = fixture(t);
  await f.refuse();
  const windowsOf = () => meterReadingOf(f.cache.get(POOL), { now: NOW + 6 * MIN }).windows.map((w) => [w.window, w.usedPct]);
  assert.deepEqual(windowsOf(), [['5h', 12], ['weekly', 99]]);
  await f.live(NOW + 5 * MIN, { week: 99.4 });
  assert.deepEqual(windowsOf(), [['5h', 12], ['weekly', 99.4]]);
});

for (const reason of ['Weekly usage limits reached', 'You have exceeded your weekly limits', 'weekly quotas exceeded']) {
  test(`"${reason}" names the week`, async (t) => {
    const f = fixture(t);
    assert.equal((await f.refuse({ reason, resetAtMs: null })).quotaRefusal.window, 'weekly');
  });
}

test('words that only stand near each other name no window', () => {
  for (const text of ['weekly build on Windows failed', 'You hit the limit. Monthly billing. Rate limits apply', 'See weekly docs. Limits apply']) {
    assert.deepEqual(limitWindowsNamed(text), [], text);
  }
  assert.deepEqual(limitWindowsNamed('weekly Sonnet 4.5 limit reached'), ['seven_day']);
});

test('a weekly notice without a reset behind a session block keeps the pool out while the meter is silent', async (t) => {
  const f = fixture(t, reading(NOW - MIN, { week: 96 }));
  await f.refuse({ reason: "You've hit your session limit · resets 2pm", resetAtMs: FIVE_RESET });
  await f.refuse({ reason: "You've hit your weekly limit", resetAtMs: WEEK_RESET, resetSource: 'measured', nowMs: NOW + MIN });
  const at = FIVE_RESET + MIN;
  assert.equal(windowSpent(f.poolOf(await getMeterReading(POOL, { bullswarmDir: f.home, nowMs: at }), at), at)?.window, 'weekly');
});
