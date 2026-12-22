// The Budget page's arithmetic (src/workflow/budget-model.js).
//
// Doctrine under test:
//   B1. Two kinds of money, each named for what it is: `apiEquivalentUsd` is
//       the estimate the runs recorded, `subscription` is money at a DECLARED
//       rate and is null without one. Neither is derived from the other.
//   B2. A licence draw is only ratePerMinute x measured worker-minutes, with
//       its source, and is null when the rate is null.
//   B3. The share bar has two terms, workflows and rest. There is no "you,
//       interactive" term, because the CLI has no source for one.
//   B4. The reset is an absolute date and time in the reader's own resolved
//       zone. No hard-coded zone.
//   B5. A figure with no source is null, never 0, and the model says which.
//
// Fixtures build their own home with mkdtempSync and drive the real rollup
// index. Nothing touches the developer's ~/.bullswarm and nothing needs the
// network. Price fallback tests use their own temporary plan table so the
// bundled vendor data cannot mask an undeclared fixture.

import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { appendRollupIndex, readRollups, ROLLUP_SCHEMA_VERSION } from '../src/workflow/rollup.js';
import { poolBudget, budgetModel, biggestRuns } from '../src/workflow/budget-model.js';
import { budgetLines } from '../src/workflow/budget-view.js';

const REPO = resolve(new URL('..', import.meta.url).pathname);
const homes = [];
function home() {
  const dir = mkdtempSync(join(tmpdir(), 'bs-budget-'));
  mkdirSync(join(dir, 'workflows'), { recursive: true });
  homes.push(dir);
  return dir;
}
test.after(() => { for (const dir of homes) rmSync(dir, { recursive: true, force: true }); });

function localAt(year, month, day, hour = 12) {
  return new Date(year, month - 1, day, hour, 0, 0, 0).getTime();
}
const NOW = localAt(2026, 9, 16, 15);
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const DAY = (n, hour = 12) => localAt(2026, 9, 16 - n, hour);

function record({
  runId, startedAt, finishedAt, status = 'completed', verified = false,
  wall = null, agent = null, project = 'bullswarm', pools = {}, models = {}, legacy = false,
}) {
  return {
    schemaVersion: ROLLUP_SCHEMA_VERSION,
    runId,
    shortId: runId.slice(-6),
    project,
    goal: `goal for ${runId}`,
    cwd: '/tmp/fixture',
    startedAt: new Date(startedAt).toISOString(),
    finishedAt: new Date(finishedAt).toISOString(),
    status,
    verified,
    requirements: { passed: verified ? 1 : 0, total: 1 },
    minutes: { wall, agent },
    pools,
    models,
    legacy,
  };
}

function indexOf(records) {
  const dir = home();
  for (const entry of records) appendRollupIndex(dir, entry);
  return readRollups(dir);
}

function assertNoNaN(value, path = '$') {
  if (typeof value === 'number') {
    assert.ok(Number.isFinite(value), `${path} is not a finite number: ${String(value)}`);
    return;
  }
  if (Array.isArray(value)) { value.forEach((entry, i) => assertNoNaN(entry, `${path}[${i}]`)); return; }
  if (value && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) assertNoNaN(entry, `${path}.${key}`);
  }
}

// ---------------------------------------------------------------- the corpus
//
// Worker-minutes on claude-code: 40, 30, 10, 20 → a median of 25, where the
// mean is also 25 only by accident, so the fit test uses a set where they
// differ. Runs with and without a recorded estimate are both present.

function corpus() {
  return [
    record({
      runId: 'wf-big', startedAt: DAY(0, 8), finishedAt: DAY(0, 10), verified: true, wall: 120, agent: 90,
      pools: { 'claude-code': { attempts: 2, minutes: 40, costUsd: 0.25, tokens: 1000 } },
      models: { 'claude-opus-5': { attempts: 2, minutes: 40 } },
    }),
    // A run that recorded NO estimate at all (B5).
    record({
      runId: 'wf-nocost', startedAt: DAY(1, 8), finishedAt: DAY(1, 9), status: 'failed', wall: 60,
      pools: { 'claude-code': { attempts: 1, minutes: 30, costUsd: null, tokens: null } },
      models: { 'claude-opus-5': { attempts: 1, minutes: 30 } },
    }),
    record({
      runId: 'wf-small', startedAt: DAY(2, 8), finishedAt: DAY(2, 9), wall: 30, project: 'kitdemo',
      pools: {
        'claude-code': { attempts: 1, minutes: 10, costUsd: 0.05, tokens: 12 },
        codex: { attempts: 1, minutes: 7, costUsd: null, tokens: null },
      },
      models: { 'claude-opus-5': { attempts: 1, minutes: 10 }, 'gpt-5.6': { attempts: 1, minutes: 7 } },
    }),
    // A legacy record: a run, and nothing measured about it.
    record({ runId: 'wf-legacy', startedAt: DAY(3, 8), finishedAt: DAY(3, 8), status: null, project: null, legacy: true }),
    // Outside a one-week window: the 30-day period reaches it, 'week' does not.
    record({
      runId: 'wf-old', startedAt: DAY(20, 8), finishedAt: DAY(20, 9), wall: 45,
      pools: { 'claude-code': { attempts: 1, minutes: 99, costUsd: 9.99, tokens: 3 } },
      models: { 'claude-opus-5': { attempts: 1, minutes: 99 } },
    }),
  ];
}

// A metered pool with a measured %/minute rate, resetting three days out.
function metered(overrides = {}) {
  return {
    name: 'claude-code',
    enabled: true,
    usedPct: 40,
    elapsedPct: 28.9,
    pace: -11.1,
    pacingWindow: 'weekly',
    paceResetsAt: new Date(NOW + 3 * 86_400_000).toISOString(),
    resetSource: 'provider',
    meterSource: 'live',
    subscription: { plan: 'max20' },
    spend: { pacing: { window: 'weekly', ratePerMinute: 0.1, source: 'meter-history', samples: 12 } },
    meterSnapshot: { monthly_quota: { used: 66.41, limit: 70, unit: 'credits' } },
    ...overrides,
  };
}

// A pool with a meter but no measured rate: the case where a licence share
// and a fit cannot be computed at all.
function unrated() {
  return {
    name: 'codex',
    enabled: true,
    usedPct: 30,
    elapsedPct: 49,
    pace: 19,
    pacingWindow: 'weekly',
    paceResetsAt: null,
    resetSource: null,
    meterSource: 'live',
    subscription: {},
    spend: { pacing: { window: 'weekly', ratePerMinute: null, source: null, samples: 0 } },
  };
}

// No meter at all.
function unmetered() {
  return { name: 'unmetered-pool', enabled: true, usedPct: null, elapsedPct: null, pace: null, meterSource: 'none', subscription: {} };
}

// ------------------------------------------------------------------ the row

test('poolBudget: the row carries the meter, the money and the fit', () => {
  const row = poolBudget(metered(), { rollups: indexOf(corpus()), now: NOW });
  assert.equal(row.name, 'claude-code');
  assert.equal(row.planType, 'max20');
  assert.equal(row.window, 'weekly');
  assert.equal(row.usedPct, 40);
  assert.equal(row.elapsedPct, 28.9);
  assert.equal(row.paceWord, 'on track', '40 used against 28.9 elapsed is 11.1pp, inside the 15pp band');
  assert.equal(row.resetSource, 'provider');
  assert.deepEqual(row.credits, { used: 66.41, limit: 70, unit: 'credits', remaining: 3.59 });
  // 0.25 + null + 0.05 over the week; wf-old is 20 days back and outside it.
  // One attempt went unpriced, so there is no whole amount (0.37.0: one money
  // rule for every page), and the priced subtotal travels beside it.
  assert.equal(row.apiEquivalentUsd, null);
  assert.equal(row.apiKnownSubtotalUsd, 0.3);
  assert.equal(row.runs, 3);
  assertNoNaN(row);
});

test('poolBudget and budgetModel preserve the worst usage basis and measured count', () => {
  const cases = [
    ['provider-reported', 2],
    ['transcript-summed', 2],
    ['estimated:utf8-bytes/4', 0],
    ['unknown', 0],
  ];
  for (const [tokenSource, measuredAttempts] of cases) {
    const rollups = indexOf([record({
      runId: 'wf-basis',
      startedAt: DAY(0, 8),
      finishedAt: DAY(0, 9),
      pools: {
        'claude-code': { attempts: 2, minutes: 10, costUsd: 0.4, tokenSource },
      },
      models: { 'claude-opus-5': { attempts: 2, minutes: 10 } },
    })]);
    const row = poolBudget(metered(), { rollups, now: NOW });
    assert.equal(row.tokenSource, tokenSource);
    assert.equal(row.measuredAttempts, measuredAttempts);
    const model = budgetModel([metered()], { rollups, now: NOW });
    assert.equal(model.totals.tokenSource, tokenSource);
    assert.equal(model.totals.measuredAttempts, measuredAttempts);
    assert.match(model.notes.join('\n'), new RegExp(`${measuredAttempts} of 2 attempts measured · the rest are byte estimates`));
  }
});

test('poolBudget: paceWord is the word, at the same 15pp thresholds the pool rows use', () => {
  assert.equal(poolBudget(metered({ usedPct: 10, elapsedPct: 60 }), { now: NOW }).paceWord, 'slow');
  assert.equal(poolBudget(metered({ usedPct: 90, elapsedPct: 60 }), { now: NOW }).paceWord, 'hot');
  assert.equal(poolBudget(metered({ usedPct: 50, elapsedPct: 60 }), { now: NOW }).paceWord, 'on track');
  // No elapsed mark, no pace: a word is not invented from used% alone.
  assert.equal(poolBudget(metered({ elapsedPct: null }), { now: NOW }).paceWord, null);
});

test('poolBudget: every reported window carries its own used share, reset clock and directional pace', () => {
  const pool = {
    name: 'windowed', enabled: true, pacingWindow: 'monthly', usedPct: 60, elapsedPct: 50,
    meterSnapshot: {
      captured_at: new Date(NOW - 5 * MINUTE_MS).toISOString(),
      five_hour: { utilization: 12, resets_at: new Date(NOW + 90 * MINUTE_MS).toISOString() },
      seven_day: { utilization: 68, resets_at: new Date(NOW + 2 * DAY_MS).toISOString() },
      monthly: { utilization: 60, resets_at: new Date(NOW + 20 * DAY_MS).toISOString() },
    },
  };
  const row = poolBudget(pool, { now: NOW });
  assert.deepEqual(row.windows.map((window) => window.key), ['5h', '7d', 'mo']);
  assert.deepEqual(row.windows.map((window) => window.label), ['5-hour', '7-day', 'monthly']);
  assert.equal(row.windows[0].usedPct, 12);
  assert.equal(row.windows[2].elapsedPct, 50, 'the pool pacing window keeps the routing elapsed share');
  assert.equal(row.windows[0].paceText, 'slow +58pp');
  assert.match(row.windows[0].resetClock, /^\d{2}:\d{2}/);
  assert.ok(row.windows.every((window) => window.timeZone === row.timeZone));
});

test('poolBudget: a provider reporting one window does not grow fabricated siblings', () => {
  const row = poolBudget({
    name: 'one-window', enabled: true, pacingWindow: 'weekly',
    meterSnapshot: {
      captured_at: new Date(NOW).toISOString(),
      seven_day: { utilization: 33, resets_at: new Date(NOW).toISOString() },
    },
  }, { now: NOW });
  assert.deepEqual(row.windows.map((window) => window.key), ['7d']);
  assert.equal(row.windows[0].usedPct, 33);
  assert.equal(row.windows[0].paceText, 'slow +67pp');
});

test('poolBudget: populated Claude model windows render by family, while null ones stay absent', () => {
  const row = poolBudget({
    name: 'claude-code', enabled: true, pacingWindow: 'weekly', elapsedPct: 48,
    meterSnapshot: {
      seven_day: { utilization: 40, resets_at: new Date(NOW + 2 * DAY_MS).toISOString() },
      seven_day_opus: { utilization: 76, resets_at: new Date(NOW + 2 * DAY_MS).toISOString() },
      seven_day_sonnet: null,
    },
  }, { now: NOW });
  assert.deepEqual(row.windows.map((window) => window.key), ['7d', 'opus']);
  assert.equal(row.windows[1].label, 'opus');
  assert.equal(row.windows[1].usedPct, 76);
  assert.equal(row.windows[1].paceText, 'on track −5pp');
  assert.doesNotMatch(JSON.stringify(row.windows), /sonnet/);
});

test('budgetModel: sample age comes from the meter snapshot and names stale data', () => {
  const capturedAt = new Date(NOW - 15 * MINUTE_MS).toISOString();
  const model = budgetModel([{
    name: 'stale', enabled: true, pacingWindow: 'weekly',
    meterSnapshot: {
      captured_at: capturedAt,
      seven_day: { utilization: 33, resets_at: new Date(NOW + DAY_MS).toISOString() },
    },
  }], { now: NOW });
  assert.equal(model.sampledAt, capturedAt);
  assert.equal(model.sampleAgeText, '15m ago');
  assert.equal(model.rows[0].sampleAgeText, '15m ago');
  const usageTimestamp = new Date(NOW - 5 * MINUTE_MS).toISOString();
  assert.equal(budgetModel([{ name: 'usage-stamped', enabled: true }], {
    sampledAt: usageTimestamp, now: NOW,
  }).sampledAt, usageTimestamp);
  assert.equal(budgetModel([{
    name: 'fresh', enabled: true, meterSnapshot: { captured_at: new Date(NOW - 10_000).toISOString() },
  }], { now: NOW }).sampleAgeText, 'just now');
  assert.equal(budgetModel([], { now: NOW }).sampleAgeText, null);
});

// ------------------------------------------------------------ the reset text

test('poolBudget: resetsText is an absolute date and time, with the zone named (B4)', () => {
  const row = poolBudget(metered(), { now: NOW });
  assert.ok(row.resetsText, 'a pool with a reset time has reset text');
  assert.match(row.resetsText, /\d{2}:\d{2}/, 'an absolute time, not "in 3d"');
  assert.match(row.resetsText, /Sep/);
  assert.ok(row.resetsText.length > 12, `too short to carry a zone: ${row.resetsText}`);
  assert.equal(row.timeZone, Intl.DateTimeFormat().resolvedOptions().timeZone);
  assert.equal(row.resetsInMinutes, 3 * 24 * 60);

  // No reset time, no text — never the word "unknown" dressed as a date.
  const none = poolBudget(metered({ paceResetsAt: null }), { now: NOW });
  assert.equal(none.resetsText, null);
  assert.equal(none.resetsInMinutes, null);
  assert.ok(none.nulls.includes('resetsText'));
});

test('poolBudget: the reset text follows the reader\'s zone, and is not hard-coded (B4)', () => {
  const script = `
    const { poolBudget } = await import(${JSON.stringify(join(REPO, 'src/workflow/budget-model.js'))});
    const row = poolBudget({ name: 'p', paceResetsAt: '2026-09-19T12:00:00.000Z', pacingWindow: 'weekly' },
      { now: Date.parse('2026-09-16T12:00:00.000Z') });
    console.log(JSON.stringify({ text: row.resetsText, zone: row.timeZone }));
  `;
  const run = (TZ) => {
    const out = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8', env: { ...process.env, TZ },
    });
    assert.equal(out.status, 0, out.stderr);
    return JSON.parse(out.stdout.trim());
  };
  const tokyo = run('Asia/Tokyo');
  const newYork = run('America/New_York');
  assert.equal(tokyo.zone, 'Asia/Tokyo');
  assert.equal(newYork.zone, 'America/New_York');
  assert.notEqual(tokyo.text, newYork.text, 'the same instant reads differently in two zones');
  assert.match(tokyo.text, /21:00/, 'noon UTC is 21:00 in Tokyo');
  assert.match(newYork.text, /08:00/, 'noon UTC is 08:00 in New York');
});

// ------------------------------------------------------------- the share bar

test('poolBudget: the share bar is workflows and rest, and nothing else (B3)', () => {
  const row = poolBudget(metered(), { rollups: indexOf(corpus()), now: NOW });
  assert.deepEqual(
    Object.keys(row.share).filter((key) => key === 'you' || key === 'interactive'),
    [], 'there is no "you, interactive" term: the CLI has no source for one',
  );
  // The meter's own window is the reset minus seven days: 2026-09-12 15:00.
  // Inside it: wf-big (40) and wf-nocost (30). wf-small is 2026-09-14... and
  // also inside; wf-old is not.
  assert.equal(row.share.workflowMinutes, 80);
  // B2: 0.1%/min x 80 measured worker-minutes.
  assert.equal(row.share.workflows, 8);
  assert.equal(row.share.rest, 32, 'the rest of the 40% the meter reports');
  assert.equal(row.share.workflows + row.share.rest, row.usedPct);
  assert.equal(row.share.ratePerMinute, 0.1);
  assert.equal(row.share.rateSource, 'meter-history');
  assert.equal(row.share.rateSamples, 12);
  assert.match(row.share.basis, /0\.1%\/min × measured worker-minutes/);
  assert.match(row.share.windowSource, /weekly meter window/);
});

test('poolBudget: no measured rate means no licence share at all (B2)', () => {
  const row = poolBudget(unrated(), { rollups: indexOf(corpus()), now: NOW });
  assert.equal(row.share.workflows, null, 'a share with no rate is null, not 0%');
  assert.equal(row.share.rest, null);
  assert.equal(row.share.ratePerMinute, null);
  assert.equal(row.share.workflowMinutes, 7, 'the minutes are still measured');
  assert.match(row.share.basis, /no measured usage rate yet/);
  assert.ok(row.nulls.includes('share.workflows'));
  assert.ok(row.nulls.includes('share.rest'));
});

test('poolBudget: a zero rate with measured work is unknown, not a real 0% share', () => {
  const row = poolBudget(metered({
    spend: { pacing: { window: 'weekly', ratePerMinute: 0, source: 'meter-history', samples: 32 } },
  }), { rollups: indexOf(corpus()), now: NOW });
  assert.equal(row.share.workflowMinutes, 80);
  assert.equal(row.share.workflows, null);
  assert.equal(row.share.rest, null);
  assert.equal(row.rateNote, 'meter did not move during 32 measured runs');
  assert.equal(row.share.rateNote, row.rateNote);
  assert.match(row.fitsBasis, /meter did not move during 32 measured runs/);
});

test('poolBudget: an unmetered pool reports nulls, not a full or an empty meter', () => {
  const row = poolBudget(unmetered(), { rollups: indexOf(corpus()), now: NOW });
  assert.equal(row.usedPct, null);
  assert.equal(row.elapsedPct, null);
  assert.equal(row.paceWord, null);
  assert.equal(row.credits, null);
  assert.equal(row.remainingPct, null);
  assert.equal(row.fits, null);
  assert.equal(row.share.workflows, null);
  assert.equal(row.apiEquivalentUsd, null, 'nothing ran there, so no estimate was recorded');
  assertNoNaN(row);
});

// ------------------------------------------------------------------- the fit

test('poolBudget: fits is remaining licence over one median run\'s draw (B2)', () => {
  // claude-code worker-minutes over the week: 40, 30, 10 → median 30.
  // 0.1%/min x 30 = 3% per median run; 60% left → 20 runs fit.
  const row = poolBudget(metered(), { rollups: indexOf(corpus()), now: NOW });
  assert.equal(row.medianRunMinutes, 30);
  assert.equal(row.drawPerRunPct, 3);
  assert.equal(row.remainingPct, 60);
  assert.equal(row.fits, 20);
  assert.match(row.fitsBasis, /60% licence left ÷ 3% per median run/);
});

test('poolBudget: fits is null, with the reason, whenever it cannot be computed', () => {
  const rollups = indexOf(corpus());
  const noRate = poolBudget(unrated(), { rollups, now: NOW });
  assert.equal(noRate.fits, null);
  assert.match(noRate.fitsBasis, /no measured usage rate yet/);

  // A rate, but nothing ran there this period: no median run to divide by.
  const noRuns = poolBudget(metered({ name: 'never-used' }), { rollups, now: NOW });
  assert.equal(noRuns.fits, null);
  assert.match(noRuns.fitsBasis, /no run on this pool recorded worker-minutes/);

  // A rate and runs, but no meter: nothing to say how much licence is left.
  const noMeter = poolBudget(metered({ usedPct: null }), { rollups, now: NOW });
  assert.equal(noMeter.fits, null);
  assert.match(noMeter.fitsBasis, /reports no used%/);
});

// ------------------------------------------------------------------- money

test('poolBudget: subscription is null unless a price was declared (B1)', () => {
  const rollups = indexOf(corpus());
  // Nothing declared anywhere, and data/plan-prices.json bundles no prices.
  const undeclared = poolBudget(metered(), { rollups, now: NOW });
  assert.equal(undeclared.subscription, null);
  assert.ok(undeclared.nulls.includes('subscription'));
  assert.equal(undeclared.apiKnownSubtotalUsd, 0.3, 'the recorded estimate is unaffected by a missing price');

  // Declared through the state's subscriptions map.
  const declared = poolBudget(metered(), {
    rollups, now: NOW,
    prices: { 'claude-code': { monthlyPriceUsd: 200, includedValueUsd: 1000 } },
  });
  assert.equal(declared.subscription.monthlyPriceUsd, 200);
  assert.equal(declared.subscription.includedValueUsd, 1000);
  assert.equal(declared.subscription.windowDays, 7);
  // 200 x 7 / 30.4375, on the one exported month length prices.js documents.
  assert.equal(declared.subscription.windowUsd, 45.99589322);
  assert.ok(declared.subscription.basis);
  // B1: the two kinds of money stay separate.
  assert.equal(declared.apiKnownSubtotalUsd, 0.3);
});

test('poolBudget: an includedValueUsd with no monthly price is not a price', () => {
  const row = poolBudget(metered(), {
    rollups: indexOf(corpus()), now: NOW,
    prices: { 'claude-code': { includedValueUsd: 1000 } },
  });
  assert.equal(row.subscription, null, 'included value alone must not become a subscription figure');
});

test('poolBudget: a detected provider plan is the fallback after a declared amount', () => {
  const dir = home();
  const file = join(dir, 'plan-prices.json');
  writeFileSync(file, `${JSON.stringify({
    schemaVersion: 'bullswarm.plan-prices.v1',
    plans: {
      'claude-code:pro': {
        monthlyPriceUsd: 42,
        source: 'https://example.test/claude-pricing',
        quotedLine: 'Pro — $42 / month',
        checkedAt: '2026-09-18',
        plan: 'pro',
      },
    },
  })}\n`);
  const pool = metered({
    subscription: {},
    meterSnapshot: { plan_type: 'pro' },
  });
  const detected = poolBudget(pool, {
    rollups: indexOf(corpus()), now: NOW, prices: { file },
  });
  assert.equal(detected.subscription.monthlyPriceUsd, 42);
  assert.equal(detected.subscription.origin, 'detected');
  assert.equal(detected.subscription.detectedPlan, 'pro');
  assert.equal(detected.detectedPlan, 'pro');
  assert.equal(detected.subscription.quotedLine, 'Pro — $42 / month');

  const declared = poolBudget({ ...pool, subscription: { monthlyPriceUsd: 99 } }, {
    rollups: indexOf(corpus()), now: NOW, prices: { file },
  });
  assert.equal(declared.subscription.monthlyPriceUsd, 99);
  assert.equal(declared.subscription.origin, 'declared');
  assert.equal(declared.subscription.detectedPlan, null);
});

test('poolBudget: an unpriced detected team plan stays unknown in Budget', () => {
  const dir = home();
  const file = join(dir, 'plan-prices.json');
  writeFileSync(file, `${JSON.stringify({
    schemaVersion: 'bullswarm.plan-prices.v1',
    plans: {
      'claude-code:max 5x': {
        monthlyPriceUsd: 100,
        source: 'https://example.test/claude-pricing',
        quotedLine: 'Max 5x: $100 per month',
        checkedAt: '2026-09-18',
        plan: 'max 5x',
      },
    },
  })}\n`);
  const row = poolBudget(metered({
    subscription: {},
    meterSnapshot: {
      plan_name: 'team', plan_type: 'team', subscription_type: 'team',
      rate_limit_tier: 'default_claude_max_5x',
    },
  }), {
    rollups: indexOf(corpus()), now: NOW, prices: { file },
  });
  assert.equal(row.detectedPlan, 'team');
  assert.equal(row.subscription, null);
  const rendered = budgetLines({ rows: [row] }, { width: 120, ansi: false }).lines.join('\n');
  assert.match(rendered, /plan team · price unknown/);
  assert.doesNotMatch(rendered, /\$100\/mo/);
});

test('poolBudget: apiEquivalentUsd is null when no run recorded an estimate (B5)', () => {
  const rollups = indexOf([corpus()[1]]); // wf-nocost only
  const row = poolBudget(metered(), { rollups, now: NOW });
  assert.equal(row.runs, 1);
  assert.equal(row.apiEquivalentUsd, null, 'a run with no estimate is not a $0 run');
  assert.ok(row.nulls.includes('apiEquivalentUsd'));
});

test('poolBudget: the money window follows the period, the share follows the meter', () => {
  const rollups = indexOf(corpus());
  const week = poolBudget(metered(), { rollups, period: 'week', now: NOW });
  const month = poolBudget(metered(), { rollups, period: 'month', now: NOW });
  assert.equal(week.apiKnownSubtotalUsd, 0.3);
  assert.equal(month.apiKnownSubtotalUsd, 10.29, 'the 30-day window reaches wf-old at $9.99');
  // The share is measured over the meter's window either way, so it does not
  // move when the reader changes the page's period.
  assert.equal(week.share.workflows, month.share.workflows);
  assert.equal(week.share.from, month.share.from);
});

// ------------------------------------------------------------- budgetModel

test('budgetModel: one row per pool, with totals that name what is missing', () => {
  const model = budgetModel([metered(), unrated(), unmetered()], { rollups: indexOf(corpus()), now: NOW });
  assert.deepEqual(model.rows.map((row) => row.name), ['claude-code', 'codex', 'unmetered-pool']);
  assert.equal(model.totals.pools, 3);
  assert.equal(model.totals.metered, 2);
  // wf-nocost's attempt was never priced, so the page has no whole amount.
  assert.equal(model.totals.apiEquivalentUsd, null);
  assert.equal(model.totals.apiKnownSubtotalUsd, 0.3);
  // B1: nothing declared a price, so the subscription total is null, not 0.
  assert.equal(model.totals.subscriptionUsd, null);
  assert.deepEqual(model.totals.priced, []);
  assert.deepEqual(model.totals.unpriced, ['claude-code', 'codex', 'unmetered-pool']);
  assert.ok(model.notes.some((note) => /no declared subscription price/.test(note)));
  assert.ok(model.notes.some((note) => /no measured usage rate yet/.test(note) && /codex/.test(note)));
  assert.equal(model.timeZone, Intl.DateTimeFormat().resolvedOptions().timeZone);
  assertNoNaN(model);
});

test('budgetModel: a partial subscription total names the pools it does not cover (B1)', () => {
  const model = budgetModel([metered(), unrated()], {
    rollups: indexOf(corpus()), now: NOW,
    prices: { 'claude-code': { monthlyPriceUsd: 200 } },
  });
  assert.equal(model.totals.subscriptionUsd, 45.995893, 'totals round to the cent-and-then-some, like every other money total');
  assert.deepEqual(model.totals.priced, ['claude-code']);
  assert.deepEqual(model.totals.unpriced, ['codex'], 'a partial total must never read as a whole one');
});

test('budgetModel: no pools and no runs is empty, not zero', () => {
  const model = budgetModel([], { rollups: indexOf([]), now: NOW });
  assert.deepEqual(model.rows, []);
  assert.equal(model.totals.apiEquivalentUsd, null);
  assert.equal(model.totals.subscriptionUsd, null);
  assert.equal(model.totals.workflowMinutes, null);
  assertNoNaN(model);
});

test('budgetModel excludes disabled pools and records them for the dim footer', () => {
  const model = budgetModel([
    metered(),
    { ...unmetered(), name: 'claude-code:initech', enabled: false },
    { ...unmetered(), name: 'echo', enabled: false },
  ], { rollups: indexOf(corpus()), now: NOW });
  assert.deepEqual(model.rows.map((row) => row.name), ['claude-code']);
  assert.deepEqual(model.disabledPools, ['claude-code:initech', 'echo']);
});

// ------------------------------------------------------------- biggestRuns

test('biggestRuns: ranked by worker-minutes and by recorded estimate, each labelled', () => {
  const model = biggestRuns(indexOf(corpus()), { period: 'week', now: NOW, limit: 5 });
  assert.deepEqual(model.byMinutes.map((entry) => entry.runId), ['wf-big', 'wf-nocost', 'wf-small']);
  assert.deepEqual(model.byMinutes.map((entry) => entry.workerMinutes), [40, 30, 17]);
  assert.match(model.byMinutesBasis, /worker-minutes/);

  // B5: a run that recorded no estimate is absent from the money list rather
  // than sorted in at $0, and the count of them is reported.
  // wf-small priced its claude-code attempt and not its codex one: it has no
  // whole amount to rank by.
  assert.deepEqual(model.byApiEquivalentUsd.map((entry) => entry.runId), ['wf-big']);
  assert.equal(model.pricedRuns, 1);
  assert.equal(model.unpricedRuns, 3, 'wf-nocost and wf-legacy recorded none, wf-small only part');
  assert.match(model.byApiEquivalentUsdBasis, /API-equivalent estimate/);
  assertNoNaN(model);
});

test('biggestRuns: never ranked by licence draw, and it says why (B2)', () => {
  const model = biggestRuns(indexOf(corpus()), { period: 'week', now: NOW });
  assert.ok(!('byLicence' in model) && !('byLicenceDraw' in model));
  assert.match(model.notes[0], /estimatedPercent is null on every recorded attempt/);
});

test('biggestRuns: a pool filter measures that pool only', () => {
  const model = biggestRuns(indexOf(corpus()), { pool: 'codex', period: 'week', now: NOW, limit: 5 });
  assert.deepEqual(model.byMinutes.map((entry) => entry.runId), ['wf-small']);
  assert.equal(model.byMinutes[0].workerMinutes, 7, 'codex\'s 7 minutes, not the run\'s 17');
  assert.deepEqual(model.byApiEquivalentUsd, [], 'codex recorded no estimate on that run');
  assert.equal(model.unpricedRuns, 1);
  assert.match(model.byMinutesBasis, /on codex/);
});

test('biggestRuns: the limit is honoured and a period with no data is empty', () => {
  const rollups = indexOf(corpus());
  assert.equal(biggestRuns(rollups, { period: 'all', now: NOW, limit: 2 }).byMinutes.length, 2);
  const none = biggestRuns(indexOf([]), { period: 'week', now: NOW });
  assert.deepEqual(none.byMinutes, []);
  assert.deepEqual(none.byApiEquivalentUsd, []);
  assert.equal(none.runs, 0);
  assertNoNaN(none);
});

// ---------------------------------------------------------------- robustness

test('nothing in the budget model produces a NaN, at any period or shape', () => {
  const rollups = indexOf(corpus());
  const pools = [metered(), unrated(), unmetered(), { name: 'bare' }];
  for (const period of ['day', 'week', 'month', 'all', '7d', '30d', 'nonsense']) {
    assertNoNaN(budgetModel(pools, { rollups, period, now: NOW }));
    assertNoNaN(biggestRuns(rollups, { period, now: NOW }));
    for (const pool of pools) assertNoNaN(poolBudget(pool, { rollups, period, now: NOW }));
  }
  for (const junk of [null, undefined, 'not an array', 42, [null, 'x', {}]]) {
    assertNoNaN(budgetModel(junk, { rollups: junk, now: NOW }));
    assertNoNaN(biggestRuns(junk, { now: NOW }));
    assertNoNaN(poolBudget(junk, { rollups: junk, now: NOW }));
  }
});

// runSpendFacts reads `measuredAttempts` as priced-and-measured: estimated is
// priced minus it. A pool whose tokens were measured but not priced must not
// hide the priced byte estimate beside it.
test('apiFacts: a measured but unpriced attempt does not hide a priced estimate', () => {
  const rollups = indexOf([
    record({
      runId: 'wf-priced-measured', startedAt: DAY(0, 8), finishedAt: DAY(0, 9),
      pools: { 'claude-code': { attempts: 1, minutes: 5, apiUsd: 0.1, apiKnownSubtotalUsd: 0.1, pricedAttempts: 1, measuredAttempts: 1, tokenSource: 'provider-reported' } },
    }),
    record({
      runId: 'wf-measured-unpriced', startedAt: DAY(0, 10), finishedAt: DAY(0, 11),
      pools: { 'claude-code': { attempts: 1, minutes: 5, apiUsd: null, apiKnownSubtotalUsd: null, pricedAttempts: 0, measuredAttempts: 1, tokenSource: 'provider-reported' } },
    }),
    record({
      runId: 'wf-priced-estimate', startedAt: DAY(0, 12), finishedAt: DAY(0, 13),
      pools: { 'claude-code': { attempts: 1, minutes: 5, apiUsd: 0.2, apiKnownSubtotalUsd: 0.2, pricedAttempts: 1, measuredAttempts: 0, tokenSource: 'estimated:utf8-bytes/4' } },
    }),
  ]);
  const row = poolBudget(metered(), { rollups, now: NOW });
  assert.equal(row.attempts, 3);
  assert.equal(row.pricedAttempts, 2);
  assert.equal(row.measuredAttempts, 2, 'the token-measured count the notes quote is unchanged');
  assert.equal(row.apiFacts.measured, 1);
  assert.equal(row.apiFacts.estimated, 1);
  assert.equal(row.apiFacts.unmeasured, 1);
  const model = budgetModel([metered()], { rollups, now: NOW });
  assert.equal(model.totals.apiFacts.measured, 1);
  assert.equal(model.totals.apiFacts.estimated, 1);
  assert.equal(model.totals.apiFacts.unmeasured, 1);
});
