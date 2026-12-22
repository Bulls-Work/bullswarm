// A connector's own meter level (quotaMeterSpentPct). 15 Dec: Gemini web
// (opencode:gemini) refused every turn with `NATIVE_QUOTA_INSUFFICIENT` once
// its 5-hour meter read about 90%, never 95%, so each failure read "provider
// stream reported error" with no reset. The error event below is the real
// shape opencode wrote (ids shortened).

import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decideUsageLimit, findQuotaFailure, meterSpentPctFor, QUOTA_METER_SPENT_PCT } from '../src/lib/quota.js';
import { providerErrorRecords } from '../src/lib/provider-errors.js';

const NOW = Date.parse('2026-12-15T11:21:00Z');
const RESET = '2026-12-15T12:58:46.000Z';
const ERROR_EVENT = JSON.stringify({
  type: 'error', timestamp: 1797333712948, sessionID: 'ses_x',
  error: { type: 'provider.rate-limit', message: 'NATIVE_QUOTA_INSUFFICIENT', status: 429,
    response: { body: '{"error":{"message":"NATIVE_QUOTA_INSUFFICIENT","type":"rate_limit_error","param":null,"code":"NATIVE_QUOTA_INSUFFICIENT","quota_fallback":true,"quota_reason":"GXU_BUDGET_LOW"}}' } },
});
// The error channel run-delegate builds from the stream (opencode declares `error` a failure type).
const CHANNEL = providerErrorRecords(`${ERROR_EVENT}\n`, new Set(['error']), {});
const meter = (pct) => ({ captured_at: '2026-12-15T11:20:00Z', five_hour: { utilization: pct, resets_at: RESET }, seven_day: { utilization: 26, resets_at: '2026-12-16T03:58:46Z' } });
const gemini = { name: 'opencode', quotaSignatures: ['NATIVE_QUOTA_INSUFFICIENT'], quotaMeterSpentPct: 85 };

test('meterSpentPctFor: the connector value in 50-100, else the default', () => {
  assert.equal(meterSpentPctFor(null), QUOTA_METER_SPENT_PCT);
  assert.equal(meterSpentPctFor({}), QUOTA_METER_SPENT_PCT);
  assert.equal(meterSpentPctFor({ quotaMeterSpentPct: 85 }), 85);
  assert.equal(meterSpentPctFor({ quotaMeterSpentPct: 10 }), QUOTA_METER_SPENT_PCT);
  assert.equal(meterSpentPctFor({ quotaMeterSpentPct: 'x' }), QUOTA_METER_SPENT_PCT);
});

test('the Gemini error is a limit notice once its code is a quota signature', () => {
  assert.equal(findQuotaFailure({ name: 'opencode', quotaSignatures: [] }, CHANNEL), null);
  assert.equal(findQuotaFailure(gemini, CHANNEL)?.signature, 'NATIVE_QUOTA_INSUFFICIENT');
});

test('with quotaMeterSpentPct 85, a meter at 90% names the 5-hour reset', () => {
  const failure = findQuotaFailure(gemini, CHANNEL);
  const result = decideUsageLimit({ connector: gemini, failure, meter: meter(90), now: NOW, timeZone: 'UTC' });
  assert.equal(result.rule, 'meter');
  assert.equal(result.resetsAt, RESET);
  assert.match(result.why, /^usage window spent: meter reads 5h 90% \(>= 85%\) · back at 12:58/);
});

test('without it, the same meter stays below 95% and names no reset', () => {
  const connector = { name: 'opencode', quotaSignatures: ['NATIVE_QUOTA_INSUFFICIENT'] };
  const failure = findQuotaFailure(connector, CHANNEL);
  const result = decideUsageLimit({ connector, failure, meter: meter(90), now: NOW, timeZone: 'UTC' });
  assert.equal(result.rule, 'transient');
  assert.equal(result.until, null);
  assert.match(result.why, /no reset named/);
});

test('below the connector level the reset is still not guessed', () => {
  const failure = findQuotaFailure(gemini, CHANNEL);
  const result = decideUsageLimit({ connector: gemini, failure, meter: meter(80), now: NOW, timeZone: 'UTC' });
  assert.equal(result.rule, 'transient');
  assert.equal(result.until, null);
});
