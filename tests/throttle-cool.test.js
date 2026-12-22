// A transient rate limit cools its pool for every pick (src/lib/throttle-cool.js).
// Pure state objects and a fixed clock; no home, no workers.
import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  COOL_SECONDS, COOL_MAX_MS, COOL_MEMORY_MS, recordThrottle, activeCools, clearCoolLevel, coolText, coolActive,
} from '../src/lib/throttle-cool.js';
import { loadState, updateState } from '../src/lib/state.js';

const T0 = Date.parse('2026-11-28T10:00:00Z');
const S = 1000;
const span = (cool) => Date.parse(cool.until) - Date.parse(cool.at);

test('the ladder is 60, 120, 240 s with 0-25 % jitter', () => {
  assert.deepEqual([...COOL_SECONDS], [60, 120, 240]);
  const state = {};
  let at = T0;
  for (const [level, seconds] of [[0, 60], [1, 120], [2, 240], [2, 240]]) {
    const cool = recordThrottle(state, 'cf:deepseek', at, { jitter: 0 });
    assert.equal(cool.level, level);
    assert.equal(span(cool), seconds * S);
    at = Date.parse(cool.until) + 30 * S;
  }
  assert.equal(span(recordThrottle({}, 'p', T0, { jitter: 0.999999 })), 75 * S);
  assert.equal(span(recordThrottle({}, 'p', T0, { jitter: 5 })), 75 * S, 'jitter is clamped');
});

test('a throttle during a cool-off keeps its level and takes the later end', () => {
  const state = {};
  const first = recordThrottle(state, 'p', T0, { jitter: 0 });
  const second = recordThrottle(state, 'p', T0 + 10 * S, { jitter: 0 });
  assert.equal(second.level, 0);
  assert.equal(second.hits, 2);
  assert.equal(second.at, first.at);
  assert.equal(Date.parse(second.until), T0 + 70 * S);
  // A shorter named wait never shortens it.
  const third = recordThrottle(state, 'p', T0 + 20 * S, { waitMs: 5 * S });
  assert.equal(Date.parse(third.until), T0 + 70 * S);
});

test('escalation only within ten minutes of the end', () => {
  const state = {};
  const first = recordThrottle(state, 'p', T0, { jitter: 0 });
  const late = recordThrottle(state, 'p', Date.parse(first.until) + COOL_MEMORY_MS + S, { jitter: 0 });
  assert.equal(late.level, 0);
  const soon = recordThrottle(state, 'p', Date.parse(late.until) + COOL_MEMORY_MS, { jitter: 0 });
  assert.equal(soon.level, 1);
});

test('a named wait sets the length, capped at 5 minutes, no jitter', () => {
  assert.equal(span(recordThrottle({}, 'p', T0, { waitMs: 30 * S, jitter: 0.9 })), 30 * S);
  assert.equal(span(recordThrottle({}, 'p', T0, { waitMs: 60 * 60 * S })), COOL_MAX_MS);
});

test('a success resets the level but keeps the running cool-off', () => {
  const state = {};
  const first = recordThrottle(state, 'p', T0, { jitter: 0 });
  recordThrottle(state, 'p', Date.parse(first.until) + S, { jitter: 0 });
  assert.equal(state.pools.p.throttleCool.level, 1);
  const until = state.pools.p.throttleCool.until;
  assert.equal(clearCoolLevel(state, ['p', 'q']), true);
  assert.equal(state.pools.p.throttleCool.level, 0);
  assert.equal(state.pools.p.throttleCool.until, until);
  assert.equal(clearCoolLevel(state, ['p']), false);
});

test('only the pool itself cools, never a credential-group mate', () => {
  const state = {};
  recordThrottle(state, 'cf:deepseek', T0, { jitter: 0 });
  const connectors = { 'cf:deepseek': { credentialGroup: 'cf' }, 'cf:glm': { credentialGroup: 'cf' } };
  const cools = activeCools(state.pools, connectors, T0 + S);
  assert.deepEqual(Object.keys(cools), ['cf:deepseek']);
  assert.equal(cools['cf:deepseek'].via, 'cf:deepseek');
  assert.deepEqual(activeCools(state.pools, ['cf:deepseek'], T0 + 60 * S), {}, 'ended at until');
});

test('coolText and coolActive read a fixed clock', () => {
  const cool = recordThrottle({}, 'p', T0, { jitter: 0 });
  assert.equal(coolText(cool, T0 + 40 * S), 'rate-limited 40s ago, cooling until 2026-11-28T10:01:00.000Z');
  assert.equal(coolActive({ throttleCool: cool }, T0 + 59 * S), true);
  assert.equal(coolActive({ throttleCool: cool }, T0 + 60 * S), false);
  assert.equal(coolActive({}, T0), false);
});

test('concurrent locked writes of throttles on one home leave one valid record', async () => {
  const home = mkdtempSync(join(tmpdir(), 'bs-cool-lock-'));
  try {
    await Promise.all(Array.from({ length: 12 }, (_, i) => Promise.resolve().then(() => updateState(home, (state) => {
      recordThrottle(state, 'cf:deepseek', T0 + i * S, { jitter: 0 });
    }))));
    const cool = loadState(home).pools['cf:deepseek'].throttleCool;
    assert.equal(cool.level, 0);
    assert.equal(cool.hits, 12);
    assert.equal(Date.parse(cool.until), T0 + 11 * S + 60 * S);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
