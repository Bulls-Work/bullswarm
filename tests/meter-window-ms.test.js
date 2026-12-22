// A meter may declare its own window length (`window_ms`) on a window, for a
// quota that is not 5 h, 7 days or a calendar month (a 72 h credit grant).
// The reading's resets_at stays the true end, and pacing derives the start
// from resets_at - window_ms (bs-manus-eval-1208, 8 Dec 2026).
import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { paceSnapshot } from '../src/meters/framework.js';
import { meterHistoryEntry } from '../src/meters/registry.js';
import { spendRateFor } from '../src/lib/spend.js';

const H = 3600_000;
const START = Date.parse('2026-12-08T01:58:56Z');
const END = START + 72 * H;
const NOW = START + 6 * H; // 8.3% of the 72 h window

test('a declared window_ms sets elapsed from the true reset', () => {
  const p = paceSnapshot({
    captured_at: new Date(NOW).toISOString(),
    seven_day: { utilization: 5, resets_at: new Date(END).toISOString(), window_ms: 72 * H },
  }, NOW);
  const w = p.windows.seven_day;
  assert.equal(Math.round(w.elapsedPct * 10) / 10, 8.3);
});

test('without window_ms the weekly window keeps its 7 days', () => {
  const p = paceSnapshot({
    captured_at: new Date(NOW).toISOString(),
    seven_day: { utilization: 5, resets_at: new Date(END).toISOString() },
  }, NOW);
  // 66 h left of 168 h: 60.7% elapsed.
  assert.equal(Math.round(p.windows.seven_day.elapsedPct * 10) / 10, 60.7);
});

test('a bad window_ms is ignored, never a zero-length window', () => {
  for (const bad of [0, -5, 'x', null, Infinity]) {
    const p = paceSnapshot({
      captured_at: new Date(NOW).toISOString(),
      seven_day: { utilization: 5, resets_at: new Date(END).toISOString(), window_ms: bad },
    }, NOW);
    assert.equal(Math.round(p.windows.seven_day.elapsedPct * 10) / 10, 60.7, String(bad));
  }
});

test('meter history keeps a declared window_ms', () => {
  const e = meterHistoryEntry({
    captured_at: new Date(NOW).toISOString(),
    pool: 'manus',
    seven_day: { utilization: 5, resets_at: new Date(END).toISOString(), window_ms: 72 * H },
  });
  assert.equal(e.weekly.window_ms, 72 * H);
  const plain = meterHistoryEntry({
    captured_at: new Date(NOW).toISOString(),
    pool: 'x',
    seven_day: { utilization: 5, resets_at: new Date(END).toISOString() },
  });
  assert.equal('window_ms' in plain.weekly, false);
});

test('the bootstrap rate starts at resets_at - window_ms', () => {
  const asked = [];
  const rate = spendRateFor('manus', {
    history: [],
    snapshot: {
      captured_at: new Date(NOW).toISOString(),
      seven_day: { utilization: 5, resets_at: new Date(END).toISOString(), window_ms: 72 * H },
    },
    workerMinutesBetween: (from, to) => { asked.push([from, to]); return from === START ? 100 : 0; },
    nowMs: NOW,
  });
  assert.ok(asked.some(([from]) => from === START), 'asked from the grant start');
  assert.equal(rate.weekly.source, 'bootstrap');
  assert.equal(rate.weekly.ratePerMinute, 0.05);
});

test('the Budget share window starts at resets_at - window_ms', async () => {
  const { poolBudget } = await import('../src/workflow/budget-model.js');
  const seven = { utilization: 5, resets_at: new Date(END).toISOString(), window_ms: 72 * H };
  const pool = {
    name: 'manus', pacingWindow: 'weekly', paceResetsAt: seven.resets_at,
    usedPct: 5, elapsedPct: 8.3, pace: 3.3,
    meterSnapshot: { captured_at: new Date(NOW).toISOString(), seven_day: seven },
  };
  const b = poolBudget(pool, { now: NOW });
  assert.equal(new Date(b.share.from).toISOString(), new Date(START).toISOString());
  const plain = poolBudget({ ...pool, meterSnapshot: { seven_day: { utilization: 5, resets_at: seven.resets_at } } }, { now: NOW });
  assert.equal(plain.share.from, END - 7 * 24 * H);
});

test('usage windows other than the pacing one use their declared window_ms', async () => {
  const { poolWindows } = await import('../src/workflow/usage-view.js');
  const mo = { utilization: 5, resets_at: new Date(END).toISOString(), window_ms: 72 * H };
  const rows = poolWindows({ pacingWindow: 'weekly', elapsedPct: 50, meterSnapshot: {
    seven_day: { utilization: 10, resets_at: new Date(NOW + 24 * H).toISOString() }, monthly: mo } }, NOW);
  const m = rows.find((r) => r.key === 'mo');
  assert.equal(Math.round(m.elapsedPct * 10) / 10, 8.3);
});

test('the Budget row names a declared 72 h window "72h", not "7d"', async () => {
  const { poolBudget } = await import('../src/workflow/budget-model.js');
  const seven = { utilization: 5.6, resets_at: new Date(END).toISOString(), window_ms: 72 * H };
  const pool = {
    name: 'manus', pacingWindow: 'weekly', paceResetsAt: seven.resets_at,
    usedPct: 5.6, elapsedPct: 8.3, pace: 2.7,
    meterSnapshot: { captured_at: new Date(NOW).toISOString(), seven_day: seven },
  };
  const w = poolBudget(pool, { now: NOW }).windows.find((x) => x.usedPct === 5.6);
  assert.equal(w.key, '72h');
  assert.equal(w.label, '72-hour');
  const plain = poolBudget({ ...pool, meterSnapshot: { seven_day: { utilization: 5.6, resets_at: seven.resets_at } } }, { now: NOW });
  assert.equal(plain.windows.find((x) => x.usedPct === 5.6).key, '7d');
});
