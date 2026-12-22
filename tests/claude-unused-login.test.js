// A Claude login nobody uses for some hours: its access key lapses (Claude
// Code renews it on the next use) and it used to leave `bullswarm pools`
// without a word (23 Dec 2026, twice in one night). A login that exists stays
// listed, with its last reading, the reading's age and why it is not fresh.
// Fake homes and keys only; no keychain, no network.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectors, discoverClaudeAccounts, readUsage } from '../src/providers/claude-code/provider.mjs';
import { getAllMeterReadings } from '../src/meters/registry.js';
import { fiveHourFromReading } from '../src/lib/config.js';
import { meterSourceLabel } from '../src/cli.js';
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
  assert.equal(reading.snapshot.captured_at, captured);
  assert.deepEqual(fiveHourFromReading(reading, NOW), { usedPct: 0, resetsAt: null, nearLimit: false, resetPassed: true });
  assert.equal(
    meterSourceLabel({ meterSource: 'stale', meterError: 'expired', meterCapturedAt: captured, meterHoldUntil: NOW + 4 * 60_000 }, NOW),
    'stale · read 1h 20m ago · access key lapsed while unused, renewed on next use, retry in 4m',
  );
}));

const poolRow = (name, over) => ({ name, enabled: true, lanes: ['analyze', 'build', 'chore'], connector: { name }, ...over });

test('an unused login is not charged for hours of spending it cannot have had', () => {
  const old = { pace: 57, usedPct: 17, fiveHourUsedPct: 0, meterCapturedAt: iso(NOW - 4 * HOUR), spend: { pacing: { ratePerMinute: 0.5 }, fiveHour: { ratePerMinute: 1 } } };
  const other = poolRow('b', { pace: 20, usedPct: 30, fiveHourUsedPct: 10 });
  const route = pickPool('build', [poolRow('a', { ...old, meterError: 'expired' }), other], { now: NOW });
  assert.equal(route.pick.pool, 'a');
  assert.deepEqual(route.candidates.find((c) => c.pool === 'a').staleMeter, { minutes: 240, fiveHourPenalty: 5, pacingPenalty: 5 });
  // Any other failed read keeps the charge by measured rate.
  const failed = pickPool('build', [poolRow('a', { ...old, meterError: '429' }), other], { now: NOW });
  assert.equal(failed.candidates.find((c) => c.pool === 'a').staleMeter.pacingPenalty, 50);
});

test('place offers an unused login on its last reading, and still refuses one that cannot be read', () => {
  const login = (name, over) => poolRow(name, {
    usedPct: 17, elapsedPct: 75, fiveHourUsedPct: 0, pacingWindow: 'weekly',
    connector: { name, bin: 'claude', env: { CLAUDE_CONFIG_DIR: `/h/.claude-${name.split(':')[1]}` } }, meterSnapshot: { captured_at: iso(NOW - 2 * HOUR) }, ...over,
  });
  const doc = placeCaller([login('claude-code:unused', { meterError: 'expired' }), login('claude-code:down', { meterError: '401' })], { role: 'lead', now: NOW });
  assert.equal(doc.pick?.login, 'unused');
  assert.match(JSON.stringify(doc), /meter error: 401/);
});
