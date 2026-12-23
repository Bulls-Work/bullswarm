// A reset time outside the range of dates (1e100, 1.8e18, a ms value read as
// seconds) or no date at all ('soon') is no reset: null, never a throw.

import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isoOrNull } from '../src/lib/num.js';
import { normalizeResetsAt } from '../src/lib/spend.js';
import { meterReadingOf } from '../src/lib/quota.js';
import { windowPace, windowSpent, MeterCache } from '../src/meters/framework.js';
import { refreshMeterAfterQuota } from '../src/meters/registry.js';
import { parseCodexWhamUsage } from '../src/providers/codex/provider.mjs';
import { parseGrokCreditsConfig } from '../src/providers/grok/provider.mjs';

const NOW = Date.parse('2026-12-20T00:00:00Z');

test('isoOrNull: a real date or null', () => {
  assert.equal(isoOrNull(0), '1970-01-01T00:00:00.000Z');
  for (const bad of [1e100, 1.8e18, -1e100, NaN, Infinity, '1', null, undefined]) assert.equal(isoOrNull(bad), null);
});

test('normalizeResetsAt returns null for a number outside the range of dates', () => {
  assert.equal(normalizeResetsAt(1e100), null);
  assert.equal(normalizeResetsAt(1.8e18), null);
  assert.equal(normalizeResetsAt(1800000000), '2027-01-15T08:00:00.000Z');
  assert.equal(normalizeResetsAt(1800000000000), '2027-01-15T08:00:00.000Z');
});

test('codex: a numeric reset in seconds or milliseconds, and one out of range', () => {
  const five = (window) => parseCodexWhamUsage({ rate_limit: { primary_window: { used_percent: 5, limit_window_seconds: 18000, ...window } } }, {}, NOW).five_hour;
  // From 1e12 up a reset is milliseconds (as normalizeResetsAt reads it); one
  // more than a year ahead (1e13 is 2286, 999999999999 s is year 33658) or
  // past the range of dates (1e16) is no reset.
  assert.deepEqual(five({ reset_at: 1e16 }), { utilization: 5, resets_at: null });
  assert.deepEqual(five({ reset_at: 1e13 }), { utilization: 5, resets_at: null });
  assert.deepEqual(five({ reset_at: 999999999999 }), { utilization: 5, resets_at: null });
  assert.deepEqual(five({ reset_after_seconds: 1e13 }), { utilization: 5, resets_at: null });
  assert.equal(five({ reset_at: 1800000000000 }).resets_at, '2027-01-15T08:00:00.000Z');
  assert.equal(five({ reset_at: 1800000000 }).resets_at, '2027-01-15T08:00:00.000Z');
  assert.equal(five({ reset_after_seconds: 60 }).resets_at, new Date(NOW + 60_000).toISOString());
});

test('grok: an unparsable period end keeps the reading with no reset', () => {
  assert.deepEqual(
    parseGrokCreditsConfig({ config: { creditUsagePercent: 10, currentPeriod: { type: 'monthly', end: 'soon' } } }),
    { utilization: 10, resets_at: null, period_type: 'monthly' },
  );
});

test('windowPace, windowSpent and meterReadingOf do not throw on a reset out of range', () => {
  assert.equal(windowPace({ usedPct: 10, resetsAtMs: 1e100, windowMs: 7 * 86_400_000, nowMs: NOW }), null);
  assert.ok(windowPace({ usedPct: 10, resetsAtMs: NOW + 86_400_000, windowMs: 7 * 86_400_000, nowMs: NOW }));
  const spent = windowSpent({ meterSnapshot: { seven_day: { utilization: 100, resets_at: 1e100 } } }, NOW);
  assert.equal(spent?.resetsAt ?? null, null);
  assert.equal(meterReadingOf({ seven_day: { utilization: 10, resets_at: 1e100 } }, { now: NOW }), null);
});

test('a quota refusal with a named reset out of range falls back to the window', async () => {
  const home = mkdtempSync(join(tmpdir(), 'bullswarm-reset-dates-'));
  try {
    new MeterCache(join(home, 'meters')).put('fake-metered', { pool: 'fake-metered', captured_at: new Date(NOW - 60_000).toISOString() });
    const refused = await refreshMeterAfterQuota('fake-metered', {
      bullswarmDir: home,
      connector: { name: 'fake-metered', meter: { type: 'reader', window: 'weekly' }, subscription: { quotaWindow: 'weekly' } },
      nowMs: NOW,
      resetAtMs: 1e100,
      reader: async () => { throw new Error('offline'); },
    });
    assert.equal(refused.quotaRefusal.resetSource, 'guessed');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
