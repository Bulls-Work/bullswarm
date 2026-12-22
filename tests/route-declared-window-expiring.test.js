import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { expiringSoonView, pickPool } from '../src/lib/route.js';

// Real meters from `bullswarm pools` at 2026-12-08T13:50Z (bs-manus-burn-1208):
// manus is a 72 h event-credit grant (the meter declares window_ms), used
// 14.2% with 36.5% elapsed and about 45 h left; whatever is unused at
// 2026-12-10T11:28Z is lost. agy is a weekly pool, used 9.4% with 33.7%
// elapsed and about 111 h left. The router ranked raw surplus (agy 24.3 over
// manus 22.3) and sent every run to agy while Manus credits ran out of time.
const now = Date.parse('2026-12-08T13:50:00Z');
const H72 = 72 * 3600_000;
const manus = {
  name: 'manus', costRank: 2, lanes: ['analyze', 'build', 'chore'],
  pacingWindow: 'weekly', usedPct: 14.2, elapsedPct: 36.5, pace: 22.3,
  paceResetsAt: '2026-12-10T11:28:00Z',
  meterSnapshot: { seven_day: { utilization: 14.2, resets_at: '2026-12-10T11:28:00Z', window_ms: H72 } },
};
const agy = {
  name: 'agy', costRank: 2, lanes: ['analyze', 'build', 'chore'],
  pacingWindow: 'weekly', usedPct: 9.4, elapsedPct: 33.7, pace: 24.3,
  paceResetsAt: '2026-12-13T05:00:00Z', fiveHourUsedPct: 10,
};

test('a window that states a length shorter than its key is expiring for its whole length', () => {
  const v = expiringSoonView(manus, { now });
  assert.equal(v.expiringSoon, true);
  assert.equal(v.state, 'urgent');
  assert.ok(Math.abs(v.urgency - 22.3 / 0.635) < 1, `urgency ${v.urgency}`);
});

test('with the 13:50Z numbers the pick is manus, not agy with more raw surplus', () => {
  for (const lane of ['analyze', 'build']) {
    const r = pickPool(lane, [agy, manus], { now });
    assert.equal(r.pick.pool, 'manus', `${lane}: ${r.why}`);
    assert.match(r.why, /expiring soon: manus/);
    assert.match(r.why, /of the 72h window left/, 'names the stated window, not a week');
  }
});

test('ahead of its pace the grant is expiring but not urgent, and raw surplus decides again', () => {
  const ahead = { ...manus, usedPct: 40, pace: -3.5, meterSnapshot: { seven_day: { ...manus.meterSnapshot.seven_day, utilization: 40 } } };
  assert.equal(expiringSoonView(ahead, { now }).state, 'normal');
  assert.equal(pickPool('analyze', [agy, ahead], { now }).pick.pool, 'agy');
});

test('unchanged: a weekly window with no stated length is not expiring 45 h before its reset', () => {
  const plain = { ...manus, meterSnapshot: { seven_day: { utilization: 14.2, resets_at: '2026-12-10T11:28:00Z' } } };
  assert.equal(expiringSoonView(plain, { now }).expiringSoon, false);
  const full = { ...manus, meterSnapshot: { seven_day: { utilization: 14.2, resets_at: '2026-12-10T11:28:00Z', window_ms: 7 * 24 * 3600_000 } } };
  assert.equal(expiringSoonView(full, { now }).expiringSoon, false, 'a stated full week keeps the 24 h lead');
});
