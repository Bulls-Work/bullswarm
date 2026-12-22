// A Claude login nobody uses for some hours: its access key lapses (Claude
// Code renews it on the next use) and it used to leave `bullswarm pools`
// without a word (23 Dec 2026, twice in one night). A login that exists stays
// listed, with its last reading, the reading's age and why it is not fresh.
// Fake homes and keys only; no keychain, no network.

import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectors, discoverClaudeAccounts, readUsage } from '../src/providers/claude-code/provider.mjs';
import { getAllMeterReadings } from '../src/meters/registry.js';
import { fiveHourFromReading } from '../src/lib/config.js';
import { meterSourceLabel } from '../src/cli.js';
import { paceSnapshot } from '../src/meters/framework.js';
import { loadUsage } from '../src/workflow/usage-view.js';
import { applyStrategyRecommendations, refreshStrategy } from '../src/strategy-cli.js';
import { loadState } from '../src/lib/state.js';
import { pickPool } from '../src/lib/route.js';
import { placeCaller } from '../src/lib/place.js';

const HOUR = 3_600_000;
const NOW = Date.now();
const iso = (ms) => new Date(ms).toISOString();
const template = JSON.parse(readFileSync(new URL('../src/providers/claude-code/connector.json', import.meta.url), 'utf8'));

// `logins`: { slug: { key: ms from now | null, account } }; slug '' is ~/.claude.
function fakeHome(logins) {
  const home = mkdtempSync(join(tmpdir(), 'bs-unused-'));
  for (const [slug, { key = null, account = null }] of Object.entries(logins)) {
    const dir = join(home, slug ? `.claude-${slug}` : '.claude');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'settings.json'), '{}');
    if (key != null) writeFileSync(join(dir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: `fake-${slug}`, expiresAt: NOW + key } }));
    writeFileSync(slug ? join(dir, '.claude.json') : join(home, '.claude.json'), JSON.stringify(account ? { oauthAccount: { accountUuid: account } } : {}));
  }
  return home;
}
const optsOf = (home) => ({ homeDir: home, envConfigDir: '', platform: 'linux' });
const poolsOf = (home) => connectors({ template: structuredClone(template), home, env: {}, opts: optsOf(home) }).map((c) => c.name);

async function withHome(logins, run) {
  const home = fakeHome(logins);
  const realFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error('network must not be reached'); };
  try { return await run(home); } finally { globalThis.fetch = realFetch; rmSync(home, { recursive: true, force: true }); }
}

test('a login whose key lapsed while unused stays a pool, with its own home', () => withHome({
  '': { key: HOUR, account: 'a0' }, busy: { key: HOUR, account: 'a1' }, unused: { key: -HOUR, account: 'a2' },
}, (home) => {
  assert.deepEqual(poolsOf(home), ['claude-code', 'claude-code:busy', 'claude-code:unused']);
  const unused = connectors({ template: structuredClone(template), home, env: {}, opts: optsOf(home) }).find((c) => c.name === 'claude-code:unused');
  assert.equal(unused.env.CLAUDE_CONFIG_DIR, join(home, '.claude-unused'));
}));

test('a recorded login with no readable key stays listed too; a home that never signed in does not appear', () => withHome({
  '': { key: HOUR, account: 'a0' }, nokey: { account: 'a1' }, never: {},
}, async (home) => {
  assert.deepEqual(poolsOf(home), ['claude-code', 'claude-code:nokey']);
  const err = await readUsage('claude-code:nokey', { home, env: {}, opts: optsOf(home) }).catch((e) => e);
  assert.equal(err.code, 'no_token');
  assert.match(err.message, /\.claude-nokey/, 'names the home to sign in');
}));

test('one account in two homes: the home with a live key is the pool, whichever is lapsed', () => withHome({
  '': { key: HOUR, account: 'a0' }, one: { key: -HOUR, account: 'same' }, two: { key: HOUR, account: 'same' },
}, (home) => {
  assert.deepEqual(poolsOf(home), ['claude-code', 'claude-code:two']);
  rmSync(join(home, '.claude-two', '.credentials.json'));
  assert.deepEqual(poolsOf(home), ['claude-code', 'claude-code:one'], 'a lapsed key goes before no key');
  writeFileSync(join(home, '.claude-two', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'fake-two', expiresAt: NOW + HOUR } }));
  // The usage reader's own search is unchanged: live keys only by default.
  assert.deepEqual(discoverClaudeAccounts(optsOf(home)).map((a) => a.pool), ['claude-code', 'claude-code:two']);
}));

test('the reading of a lapsed login: last numbers, age and reason; a passed 5-hour reset counts as open', () => withHome({
  unused: { key: -HOUR, account: 'a2' },
}, async (home) => {
  const bullswarmDir = join(home, 'bs');
  mkdirSync(join(bullswarmDir, 'meters'), { recursive: true });
  const captured = iso(NOW - 80 * 60_000);
  writeFileSync(join(bullswarmDir, 'meters', 'claude-code:unused.json'), JSON.stringify({
    captured_at: captured, pool: 'claude-code:unused',
    five_hour: { utilization: 96, resets_at: iso(NOW - 5 * 60_000) },
    seven_day: { utilization: 17, resets_at: iso(NOW + 24 * HOUR) }, monthly: null,
  }));
  const reader = () => readUsage('claude-code:unused', { home, env: {}, opts: optsOf(home) });
  const { 'claude-code:unused': reading } = await getAllMeterReadings(['claude-code:unused'], { bullswarmDir, reader, nowMs: NOW });
  assert.equal(reading.source, 'stale');
  assert.equal(reading.meterError, 'expired');
  assert.equal(reading.signInFailed, undefined);
  assert.equal(reading.keyExpiresAt, NOW - HOUR);
  assert.equal(reading.holdUntil, NOW + 60_000, 'looked at again within a minute: the next use renews the key');
  const { 'claude-code:unused': held } = await getAllMeterReadings(['claude-code:unused'], { bullswarmDir, reader: () => assert.fail('held'), nowMs: NOW + 30_000 });
  assert.equal(held.keyExpiresAt, NOW - HOUR, 'the hold keeps the moment the key lapsed');
  assert.equal(reading.snapshot.captured_at, captured);
  assert.deepEqual(fiveHourFromReading(reading, NOW), { usedPct: 0, resetsAt: null, nearLimit: false, resetPassed: true });
  assert.equal(
    meterSourceLabel({ meterSource: 'stale', meterError: 'expired', meterCapturedAt: captured, meterHoldUntil: NOW + 4 * 60_000 }, NOW),
    'stale · read 1h 20m ago · access key lapsed, renewed on next use',
  );
}));

const poolRow = (name, over) => ({ name, enabled: true, lanes: ['analyze', 'build', 'chore'], connector: { name }, ...over });

test('an unused login is charged by its rate only up to the moment its key lapsed', () => {
  const old = { pace: 57, usedPct: 17, fiveHourUsedPct: 0, meterCapturedAt: iso(NOW - 4 * HOUR), spend: { pacing: { ratePerMinute: 0.5 }, fiveHour: { ratePerMinute: 1 } } };
  const other = poolRow('b', { pace: 20, usedPct: 30, fiveHourUsedPct: 10 });
  const route = pickPool('build', [poolRow('a', { ...old, meterError: 'expired', meterKeyExpiresAt: iso(NOW - 4 * HOUR + 60_000) }), other], { now: NOW });
  assert.equal(route.pick.pool, 'a');
  assert.deepEqual(route.candidates.find((c) => c.pool === 'a').staleMeter, { minutes: 240, fiveHourPenalty: 5, pacingPenalty: 5 });
  // It may have worked for hours between the last reading and the lapse.
  const worked = pickPool('build', [poolRow('a', { ...old, meterError: 'expired', meterKeyExpiresAt: iso(NOW - 3 * HOUR) }), other], { now: NOW });
  assert.deepEqual(worked.candidates.find((c) => c.pool === 'a').staleMeter, { minutes: 240, fiveHourPenalty: 50, pacingPenalty: 30 });
  // Any other failed read keeps the charge by measured rate.
  const failed = pickPool('build', [poolRow('a', { ...old, meterError: '429' }), other], { now: NOW });
  assert.equal(failed.candidates.find((c) => c.pool === 'a').staleMeter.pacingPenalty, 50);
});

const claudeLogin = (name, over) => poolRow(name, {
  usedPct: 17, elapsedPct: 75, fiveHourUsedPct: 0, pacingWindow: 'weekly', paceResetsAt: iso(NOW + 24 * HOUR),
  connector: { name, bin: 'claude', env: { CLAUDE_CONFIG_DIR: `/h/.claude-${name.split(':')[1]}` } }, meterSnapshot: { captured_at: iso(NOW - 2 * HOUR) }, ...over,
});

test('place never picks a login whose sign-in is known to be dead', () => {
  const dead = claudeLogin('claude-code:dead', { usedPct: 1, meterError: 'expired', authHold: { until: iso(NOW + 15 * 60_000) } });
  const doc = placeCaller([dead, claudeLogin('claude-code:good', { usedPct: 60 })], { role: 'lead', now: NOW });
  assert.equal(doc.pick.login, 'good');
  assert.deepEqual(doc.excluded.map((x) => x.login), ['dead']);
});

test('place counts a weekly window whose reset has passed as open and new', () => {
  const over = { meterError: 'expired', elapsedPct: 100, paceResetsAt: iso(NOW - 2 * HOUR) };
  const spent = placeCaller([claudeLogin('claude-code:a', { ...over, usedPct: 100 })], { role: 'lead', now: NOW });
  assert.equal(spent.pick.login, 'a');
  assert.equal(spent.pick.usedPct, 0);
  // And a low old number does not outrank a login that must be used up now.
  const ranked = placeCaller([claudeLogin('claude-code:a', over), claudeLogin('claude-code:b', { elapsedPct: 80 })], { role: 'lead', now: NOW });
  assert.equal(ranked.pick.login, 'b');
});

test('one unused login does not freeze the forecast of the other pools', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bs-unused-dash-'));
  try {
    mkdirSync(join(dir, 'connectors'), { recursive: true });
    for (const name of ['idle', 'busy']) writeFileSync(join(dir, 'connectors', `${name}.json`), JSON.stringify({ name, costRank: 2, lanes: ['build'], meter: { type: 'reader', window: 'weekly' } }));
    const reading = (at, used) => {
      const snapshot = { captured_at: iso(at), seven_day: { utilization: used, resets_at: iso(NOW + 48 * HOUR) } };
      return { snapshot, source: 'cache', ...paceSnapshot(snapshot, NOW) };
    };
    const tick = async (at, used) => (await loadUsage(dir, at, {
      getReadings: async (names) => Object.fromEntries(names.map((n) => [n, n === 'idle' ? reading(NOW - 9 * HOUR, 5) : reading(at, used)])),
    })).pools.find((p) => p.name === 'busy');
    assert.equal((await tick(NOW, 20)).projectedPacingPct, 20);
    assert.equal((await tick(NOW + 60_000, 80)).projectedPacingPct, 80);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('place offers an unused login on its last reading, and still refuses one that cannot be read', () => {
  const doc = placeCaller([claudeLogin('claude-code:unused', { meterError: 'expired' }), claudeLogin('claude-code:down', { meterError: '401' })], { role: 'lead', now: NOW });
  assert.equal(doc.pick?.login, 'unused');
  assert.match(JSON.stringify(doc), /meter error: 401/);
});

test('a strategy refresh while a login is signed out keeps its models for later, and recommends another pool', async () => {
  for (const [title, state] of [
    ['applied', {}],
    ['a new pool in a configured home', { strategy: { configuredTiers: ['high', 'medium', 'low'], modelTiers: { y: { 'claude-sonnet-5': ['medium'] } }, policy: {} } }],
  ]) {
    const dir = mkdtempSync(join(tmpdir(), 'bs-unused-strategy-'));
    try {
      mkdirSync(join(dir, 'connectors'), { recursive: true });
      for (const name of ['x', 'y']) writeFileSync(join(dir, 'connectors', `${name}.json`), JSON.stringify({ ...template, name, modelDiscovery: undefined }));
      writeFileSync(join(dir, 'state.json'), JSON.stringify({ version: 1, pools: {}, config: {}, ...state }));
      const report = await refreshStrategy(dir, {
        loaderOpts: { packaged: false }, openRouterLoader: async () => null, executor: () => { throw new Error('no cli'); },
        getReadings: async (names) => Object.fromEntries(names.map((n) => [n, n === 'x'
          ? { snapshot: null, source: 'error', meterError: 'no_token', signInFailed: true, pacing: null, windows: {} }
          : { snapshot: null, source: 'none', windows: {} }])),
      });
      assert.equal(report.suggestions.high.recommended.pool, 'y', title);
      if (title === 'applied') applyStrategyRecommendations(dir, report);
      const { strategy } = loadState(dir);
      assert.deepEqual(Object.values(strategy.modelTiers.x ?? {}).flat().sort(), ['high', 'low', 'medium'], title);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});
