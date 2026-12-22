// The Stats page's arithmetic (src/workflow/stats-model.js).
//
// Doctrine under test:
//   S1. A figure with no source is null, never 0 — Number(null) is 0, and a
//       zero-dollar day is how a dashboard invents spend.
//   S2. Money is the recorded API-equivalent estimate and appears only under
//       `apiEquivalentUsd`. There is no per-model cost to show.
//   S3. A median is a real median, never a mean wearing its name.
//   S4. A period that asks for more history than exists returns what exists
//       and says so.
//   S5. The model names its own nulls so a view can blank them deliberately.
//
// Every fixture builds its own home with mkdtempSync and drives the real
// rollup index through appendRollupIndex/readRollups, so these tests exercise
// the same path the dashboard reads. Nothing touches the developer's real
// ~/.bullswarm and nothing needs the network.

import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendRollupIndex, readRollups, rollupRecord, ROLLUP_SCHEMA_VERSION } from '../src/workflow/rollup.js';
import {
  PERIODS, TREND_METRICS, periodRange, overviewModel, outcomesModel, trendModel,
  poolsModel, modelsModel, projectsModel,
} from '../src/workflow/stats-model.js';

const REAL_G6D6Q2 = JSON.parse(
  readFileSync(new URL('./fixtures/workflows/g6d6q2-state.json', import.meta.url), 'utf8'),
);

const homes = [];
function home() {
  const dir = mkdtempSync(join(tmpdir(), 'bs-stats-'));
  mkdirSync(join(dir, 'workflows'), { recursive: true });
  homes.push(dir);
  return dir;
}
test.after(() => { for (const dir of homes) rmSync(dir, { recursive: true, force: true }); });

// A local instant, so a fixture's day is the same day the model buckets it
// into whatever zone the suite runs in.
function localAt(year, month, day, hour = 12) {
  return new Date(year, month - 1, day, hour, 0, 0, 0).getTime();
}

function record({
  runId, startedAt, finishedAt, status = 'completed', verified = false,
  wall = null, active = wall, span = wall, agent = null, project = 'bullswarm', pools = {}, models = {}, legacy = false, usage,
}) {
  const value = {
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
    minutes: {
      ...(active === undefined ? {} : { active }),
      ...(span === undefined ? {} : { span }),
      wall, agent,
    },
    pools,
    models,
    legacy,
  };
  if (usage !== undefined) value.usage = usage;
  return value;
}

function indexOf(records) {
  const dir = home();
  for (const entry of records) appendRollupIndex(dir, entry);
  return readRollups(dir);
}

// Every number a model hands a view has to be a real number or null. NaN is
// what Number(undefined) and 0/0 produce, and it renders as "NaN" on screen.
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
// The fixture the brief asks for, all in one index:
//   * wf-nocost  — finished, but no attempt recorded an estimate (S1)
//   * wf-legacy  — a legacy record: no pools, no models, no minutes
//   * wf-single  — the only run of its day (a day with a single run)
//   * a stretch of days with no runs at all (a period with no data)
//   * wall minutes chosen so the median and the mean differ (S3)

const NOW = localAt(2026, 9, 16, 15);
const DAY = (n, hour = 12) => localAt(2026, 9, 16 - n, hour);

const CLAUDE_RESULT = JSON.parse(
  readFileSync(new URL('./fixtures/transcripts/claude-result-event.json', import.meta.url), 'utf8'),
);
const GROK_ROWS = readFileSync(new URL('./fixtures/transcripts/grok-unified.jsonl', import.meta.url), 'utf8')
  .trim().split('\n').map((line) => JSON.parse(line));
const GROK_INFERENCE = GROK_ROWS.findLast((entry) => entry.msg === 'shell.turn.inference_done');

function corpus() {
  return [
    // today: one verified run with a recorded estimate
    record({
      runId: 'wf-today', startedAt: DAY(0, 9), finishedAt: DAY(0, 10), verified: true,
      wall: 100, agent: 90,
      pools: { 'claude-code': { attempts: 2, minutes: 40, costUsd: 0.25, tokens: 1000 } },
      models: { 'claude-opus-5': { attempts: 2, minutes: 40 } },
    }),
    // today: a run that recorded NO estimate at all (S1)
    record({
      runId: 'wf-nocost', startedAt: DAY(0, 11), finishedAt: DAY(0, 13), status: 'failed',
      wall: 1, agent: 4,
      pools: { codex: { attempts: 1, minutes: 20, costUsd: null, tokens: null } },
      models: { 'gpt-5.6': { attempts: 1, minutes: 20 } },
    }),
    // yesterday: the only run of its day
    record({
      runId: 'wf-single', startedAt: DAY(1, 9), finishedAt: DAY(1, 10), verified: true,
      wall: 2, agent: 1, project: 'kitdemo',
      pools: { 'claude-code': { attempts: 1, minutes: 30, costUsd: 0.1, tokens: 20 } },
      models: { 'claude-opus-5': { attempts: 1, minutes: 30 } },
    }),
    // three days back: a legacy record — a run, and nothing measured about it
    record({
      runId: 'wf-legacy', startedAt: DAY(3, 9), finishedAt: DAY(3, 9), status: null,
      project: null, legacy: true,
    }),
    // six days back: two pools on one run
    record({
      runId: 'wf-split', startedAt: DAY(6, 8), finishedAt: DAY(6, 9), wall: 3, agent: 2,
      pools: {
        'claude-code': { attempts: 1, minutes: 5, costUsd: 0.02, tokens: 7 },
        grok: { attempts: 3, minutes: 15, costUsd: 0.03, tokens: 9 },
      },
      models: { 'claude-opus-5': { attempts: 1, minutes: 5 }, 'grok-4.6': { attempts: 3, minutes: 15 } },
    }),
  ];
}

const POOLS = [
  {
    name: 'claude-code', enabled: true, usedPct: 41, elapsedPct: 28.9, pace: -12.1,
    pacingWindow: 'weekly', paceResetsAt: new Date(NOW + 3 * 86_400_000).toISOString(),
    resetSource: 'provider', meterSource: 'live',
    meterSnapshot: { monthly_quota: { used: 66.41, limit: 70, unit: 'credits' } },
  },
  // Enabled, metered, and nothing ran on it this period.
  { name: 'idle-pool', enabled: true, usedPct: 5, elapsedPct: 60, pace: 55, pacingWindow: 'weekly', meterSource: 'live' },
  // No meter at all: usedPct stays null rather than becoming 0.
  { name: 'unmetered-pool', enabled: true, usedPct: null, elapsedPct: null, pace: null, meterSource: 'none' },
];

// ------------------------------------------------------------------- exports

test('PERIODS and TREND_METRICS are the frozen lists the toggle and the tab use', () => {
  assert.deepEqual([...PERIODS], ['7d', '30d', 'all']);
  assert.deepEqual([...TREND_METRICS], ['runs', 'spend', 'minutes', 'verified']);
});

// --------------------------------------------------------------- periodRange

test('periodRange: 7d is seven calendar days ending today, all has no lower bound', () => {
  const week = periodRange('7d', NOW);
  assert.equal(week.days, 7);
  assert.equal(week.to, NOW);
  assert.equal(new Date(week.from).getHours(), 0, 'from is local midnight, not now-minus-168h');
  assert.equal(new Date(week.from).getDate(), new Date(localAt(2026, 9, 10)).getDate());

  const all = periodRange('all', NOW);
  assert.equal(all.from, null);
  assert.equal(all.days, null);

  assert.equal(periodRange('30d', NOW).days, 30);
  // The Budget page speaks 'week'; one range function serves both pages.
  assert.equal(periodRange('week', NOW).period, '7d');
  assert.equal(periodRange('week', NOW).days, 7);
  // A typo must not kill a dashboard that repaints every second.
  assert.equal(periodRange('fortnight', NOW).period, '7d');
});

// ------------------------------------------------------------- overviewModel

test('overviewModel: today\'s tiles count the runs that finished today', () => {
  const model = overviewModel(indexOf(corpus()), POOLS, { now: NOW });
  assert.equal(model.today.date, '2026-09-16');
  assert.equal(model.today.finished, 2);
  assert.equal(model.today.verified, 1);
  assert.equal(model.today.verifiedShare, 0.5);
  // Only wf-today recorded an estimate; wf-nocost recorded none, so today has
  // no whole amount (never a fake zero) and the priced subtotal is named.
  assert.equal(model.today.apiEquivalentUsd, null);
  assert.equal(model.today.apiKnownSubtotalUsd, 0.25);
  assert.equal(model.today.pricedRuns, 1);
  assertNoNaN(model);
});

test('overviewModel: a day where nothing recorded an estimate is null, not $0 (S1)', () => {
  const noMoney = corpus().filter((entry) => entry.runId === 'wf-nocost');
  const model = overviewModel(indexOf(noMoney), POOLS, { now: NOW });
  assert.equal(model.today.finished, 1);
  assert.equal(model.today.apiEquivalentUsd, null);
  assert.equal(model.today.pricedRuns, 0);
  assert.ok(model.nulls.includes('today.apiEquivalentUsd'));
});

test('overviewModel: a day with nothing finished has no verified share (S1)', () => {
  const model = overviewModel(indexOf(corpus().filter((e) => e.runId === 'wf-split')), POOLS, { now: NOW });
  assert.equal(model.today.finished, 0);
  assert.equal(model.today.verifiedShare, null, 'a share of nothing is not 0%');
  assert.ok(model.nulls.includes('today.verifiedShare'));
});

test('overviewModel: the licence tile reads the live meters and blanks the unmetered', () => {
  const model = overviewModel(indexOf(corpus()), POOLS, { now: NOW });
  const licence = model.today.licence;
  assert.equal(licence.metered, 2, 'unmetered-pool reports no used% and is not counted');
  assert.equal(licence.total, 3);
  assert.equal(licence.maxUsedPct, 41);
  assert.equal(licence.maxPool, 'claude-code');
  assert.equal(licence.meanUsedPct, 23);
  assert.match(licence.basis, /2 of 3 pools metered/);
});

test('overviewModel: no metered pool at all leaves the licence tile null, with a reason', () => {
  const model = overviewModel(indexOf(corpus()), [{ name: 'unmetered-pool', usedPct: null }], { now: NOW });
  assert.equal(model.today.licence.maxUsedPct, null);
  assert.equal(model.today.licence.meanUsedPct, null);
  assert.equal(model.today.licence.basis, 'no pool reported a licence meter');
  assert.ok(model.nulls.includes('today.licence.maxUsedPct'));
});

test('overviewModel: the breakdown splits the period by pool, model and project', () => {
  const model = overviewModel(indexOf(corpus()), POOLS, { period: '7d', now: NOW });
  const pool = model.breakdown.pools.find((row) => row.name === 'claude-code');
  assert.equal(pool.runs, 3);
  assert.equal(pool.attempts, 4);
  assert.equal(pool.minutes, 75);
  assert.equal(pool.apiEquivalentUsd, 0.37);

  // S2: attempts and minutes per model, and no money anywhere near it.
  const model5 = model.breakdown.models.find((row) => row.name === 'claude-opus-5');
  assert.equal(model5.attempts, 4);
  assert.equal(model5.apiEquivalentUsd, null);

  const project = model.breakdown.projects.find((row) => row.name === 'kitdemo');
  assert.equal(project.runs, 1);
  assert.equal(project.apiEquivalentUsd, 0.1);
});

test('overviewModel: the heat grid is sized to the history that exists', () => {
  const model = overviewModel(indexOf(corpus()), POOLS, { now: NOW });
  // The oldest run is six days back, so the grid covers that history and no
  // months-wide field of blanks.
  assert.ok(model.heat.days.length <= 14, `grid is ${model.heat.days.length} days wide`);
  assert.equal(model.heat.to, '2026-09-16');
  assert.equal(model.heat.max, 2, 'the busiest day had two runs');
  assert.equal(model.heat.truncated, false);
  // Columns line up: the grid opens on a Monday and every column has seven
  // weekday slots, the current week's unreached days left null.
  assert.equal(model.heat.days[0].weekday, 0);
  for (const column of model.heat.weeks) assert.equal(column.length, 7);
  assert.ok(model.heat.weeks.at(-1).includes(null), 'the current week is not over yet');
  const today = model.heat.days.at(-1);
  assert.equal(today.runs, 2);
  assert.equal(today.value, 1);
  assert.equal(today.inHistory, true);
  // Cells before the first run on record are outside the history, not quiet.
  assert.ok(model.heat.days.some((day) => day.inHistory === false));
});

test('overviewModel: an empty corpus has an empty heat grid and no invented keys', () => {
  const model = overviewModel(indexOf([]), POOLS, { now: NOW });
  assert.deepEqual(model.heat.days, []);
  assert.equal(model.heat.max, null);
  assert.equal(model.heat.spanDays, 0);
  assert.equal(model.keys.workflows, 0);
  assert.equal(model.keys.medianRunMinutes, null, 'no runs is not a zero-minute median');
  assert.equal(model.keys.totalAgentMinutes, null);
  assert.equal(model.keys.favouritePool, null);
  assertNoNaN(model);
});

test('overviewModel: the key-value block is a real median and a measured total', () => {
  const model = overviewModel(indexOf(corpus()), POOLS, { period: 'all', now: NOW });
  assert.equal(model.keys.workflows, 5);
  assert.equal(model.keys.activeDays, 4);
  assert.equal(model.keys.favouritePool.name, 'claude-code');
  assert.equal(model.keys.favouriteModel.name, 'claude-opus-5');
  assert.equal(model.keys.busiestProject.name, 'bullswarm');
  // S3: active minutes are 100, 1, 2, 3 (the legacy run recorded none). Sorted
  // that is 1, 2, 3, 100 — a median of 2.5, where the MEAN is 26.5.
  assert.equal(model.keys.medianRunMinutes, 2.5);
  assert.equal(model.keys.longestRunMinutes, 100);
  assert.equal(model.keys.totalAgentMinutes, 97);
});

test('overviewModel: a legacy record is a run and nothing more — no NaN, no zeros', () => {
  const model = overviewModel(indexOf(corpus().filter((e) => e.runId === 'wf-legacy')), [], { period: 'all', now: NOW });
  assert.equal(model.keys.workflows, 1);
  assert.equal(model.keys.medianRunMinutes, null);
  assert.equal(model.keys.totalAgentMinutes, null);
  assert.equal(model.keys.totalWorkerMinutes, null);
  assert.equal(model.keys.favouritePool, null, 'a record with no pools names no favourite pool');
  assert.deepEqual(model.breakdown.pools, []);
  assertNoNaN(model);
});

test('outcomesModel aggregates status, verification, requirements and active duration without inventing values', () => {
  const model = outcomesModel(indexOf(corpus()), { period: '7d', now: NOW });
  assert.deepEqual(model.statusCounts, { completed: 3, failed: 1 });
  assert.equal(model.verified, 2);
  assert.equal(model.verifiedTotal, 5);
  assert.equal(model.verifiedShare, 0.4);
  assert.equal(model.requirementsPassed, 2);
  assert.equal(model.requirementsTotal, 5);
  assert.equal(model.requirementsShare, 0.4);
  assert.equal(model.medianWallMinutes, 2.5);
  assert.equal(model.maxWallMinutes, 100);
  assert.equal(model.period, '7d');
  assert.equal(model.from, periodRange('7d', NOW).from);
  assertNoNaN(model);
});

test('outcomesModel keeps an empty period measurable for counts but null for shares and durations', () => {
  const model = outcomesModel(indexOf([]), { period: '30d', now: NOW });
  assert.deepEqual(model.statusCounts, {});
  assert.equal(model.verified, 0);
  assert.equal(model.verifiedTotal, 0);
  assert.equal(model.verifiedShare, null);
  assert.equal(model.requirementsPassed, null);
  assert.equal(model.requirementsTotal, null);
  assert.equal(model.medianWallMinutes, null);
  assert.equal(model.maxWallMinutes, null);
  assert.ok(model.nulls.includes('verifiedShare'));
  assertNoNaN(model);
});

test('active duration wins over the retained wall span in every Stats duration aggregate', () => {
  // This is the real g6d6q2 snapshot fixture used by the rollup test. Its
  // active union is 360.65m while the retained lifecycle wall alias is
  // 2234.94m.
  const real = rollupRecord(REAL_G6D6Q2, null, { project: 'bulldemo' });
  const rollups = indexOf([real]);
  const statsNow = Date.parse(real.finishedAt) + 60_000;
  const overview = overviewModel(rollups, [], { period: 'all', now: statsNow });
  assert.equal(overview.keys.medianActiveMinutes, 360.65);
  assert.equal(overview.keys.longestActiveMinutes, 360.65);
  assert.equal(overview.keys.medianRunMinutes, 360.65);
  assert.equal(overview.keys.longestRunMinutes, 360.65);
  assert.equal(overview.keys.durationBasis, 'active minutes');
  assert.equal(overview.keys.durationRuns, 1);
  assert.equal(overview.keys.spanRuns, 0);

  const outcomes = outcomesModel(rollups, { period: 'all', now: statsNow });
  assert.equal(outcomes.medianActiveMinutes, 360.65);
  assert.equal(outcomes.maxActiveMinutes, 360.65);
  assert.equal(outcomes.medianDurationMinutes, 360.65);
  assert.equal(outcomes.longestDurationMinutes, 360.65);
  assert.equal(outcomes.medianWallMinutes, 360.65);
  assert.equal(outcomes.maxWallMinutes, 360.65);
  assert.equal(outcomes.durationBasis, 'active minutes');
  assert.equal(outcomes.durationRuns, 1);
  assert.equal(outcomes.spanRuns, 0);
});

test('a duration with no active union falls back to the recorded span and says how many runs did', () => {
  // An index `workflow reprice` has not corrected yet: the older `wall` alias
  // and no attempt-interval union. The figure stays visible, marked as the
  // span it is, instead of every duration reading `not recorded`.
  const real = rollupRecord(REAL_G6D6Q2, null, { project: 'bulldemo' });
  const prerepriced = {
    ...real,
    minutes: { wall: real.minutes.wall, agent: real.minutes.agent },
  };
  const rollups = indexOf([prerepriced]);
  const statsNow = Date.parse(real.finishedAt) + 60_000;

  const outcomes = outcomesModel(rollups, { period: 'all', now: statsNow });
  assert.equal(outcomes.medianDurationMinutes, 2234.93);
  assert.equal(outcomes.longestDurationMinutes, 2234.93);
  assert.equal(outcomes.durationRuns, 1);
  assert.equal(outcomes.spanRuns, 1);
  assert.equal(outcomes.durationBasis, 'span minutes for 1 of 1 runs');
  assert.ok(!outcomes.nulls.includes('medianDurationMinutes'));

  const overview = overviewModel(rollups, [], { period: 'all', now: statsNow });
  assert.equal(overview.keys.medianRunMinutes, 2234.93);
  assert.equal(overview.keys.spanRuns, 1);
  assert.equal(overview.keys.durationBasis, 'span minutes for 1 of 1 runs');

  const pools = poolsModel(rollups, [], { period: 'all', now: statsNow });
  const rows = pools.rows.filter((row) => row.runs > 0);
  assert.ok(rows.length > 0);
  for (const row of rows) {
    assert.equal(row.medianDurationMinutes, 2234.93);
    assert.equal(row.spanRuns, row.durationRuns);
    assert.match(row.durationBasis, /^span minutes for \d+ of \d+ runs$/);
  }
});

test('a period that mixes corrected and uncorrected records names each run\'s own basis', () => {
  const real = rollupRecord(REAL_G6D6Q2, null, { project: 'bulldemo' });
  const prerepriced = { ...real, runId: 'wf-old', minutes: { wall: real.minutes.wall, agent: null } };
  const overview = overviewModel(indexOf([real, prerepriced]), [], {
    period: 'all',
    now: Date.parse(real.finishedAt) + 60_000,
  });
  // 360.65 (active) and 2234.93 (span): the median is over both figures, and
  // the basis names how many of them came from a span.
  assert.equal(overview.keys.durationRuns, 2);
  assert.equal(overview.keys.spanRuns, 1);
  assert.equal(overview.keys.durationBasis, 'span minutes for 1 of 2 runs');
  assert.equal(overview.keys.medianRunMinutes, 1297.79);
});

// ---------------------------------------------------------------- trendModel

test('trendModel: 7d buckets by day and the segments sum to the bucket', () => {
  const model = trendModel(indexOf(corpus()), { metric: 'runs', period: '7d', now: NOW });
  assert.equal(model.bucketBy, 'day');
  assert.equal(model.total, 5);
  assert.equal(model.cumulative.at(-1), 5);
  assert.equal(model.max, 2);
  assert.equal(model.segmentBy, 'pool');
  const today = model.buckets.at(-1);
  assert.equal(today.label, '2026-09-16');
  assert.equal(today.value, 2);
  const summed = today.segments.reduce((sum, segment) => sum + segment.value, 0);
  assert.equal(summed, today.value, 'a stacked bar whose segments do not sum to it is a lie');
  assertNoNaN(model);
});

test('trendModel: a spend bucket with no recorded estimate is null, not zero (S1)', () => {
  const model = trendModel(indexOf(corpus()), { metric: 'spend', period: '7d', now: NOW });
  const byDay = new Map(model.buckets.map((bucket) => [bucket.label, bucket]));
  // wf-nocost finished that day too, unpriced: the day has no whole value,
  // only its priced subtotal.
  assert.equal(byDay.get('2026-09-16').value, null);
  assert.equal(byDay.get('2026-09-16').apiKnownSubtotalUsd, 0.25);
  // Three days back only the legacy run finished, and it recorded nothing.
  assert.equal(byDay.get('2026-09-13').value, null);
  assert.equal(byDay.get('2026-09-13').runs, 1, 'the run happened; only its money is unknown');
  assert.equal(byDay.get('2026-09-13').segments.length, 0);
  // A day with no runs at all is also null, never $0.
  assert.equal(byDay.get('2026-09-14').value, null);
  assert.equal(byDay.get('2026-09-14').runs, 0);
  assert.equal(model.total, null, 'an unpriced attempt in the period leaves no whole total');
  assert.equal(model.apiKnownSubtotalUsd, 0.4);
});

test('trendModel: a period with no data at all has no buckets and no totals', () => {
  const empty = trendModel(indexOf([]), { metric: 'spend', period: '30d', now: NOW });
  assert.deepEqual(empty.buckets, []);
  assert.equal(empty.total, null);
  assert.equal(empty.max, null);
  assert.equal(empty.from, null);
  assert.deepEqual(empty.cumulative, []);
  assertNoNaN(empty);

  // Runs and verified are counts, so an empty window totals a measured 0.
  const counts = trendModel(indexOf([]), { metric: 'runs', period: '7d', now: NOW });
  assert.equal(counts.total, 0);
  assert.deepEqual(counts.buckets, []);
});

test('trendModel: a period longer than the history returns what exists and says so (S4)', () => {
  const model = trendModel(indexOf(corpus()), { metric: 'runs', period: '30d', now: NOW });
  assert.equal(model.buckets.length, 7, 'the oldest run is six days back');
  assert.equal(model.truncated, true);
  assert.ok(model.requestedFrom < model.from, 'requestedFrom says how much more was asked for');
  assert.equal(model.buckets[0].label, '2026-09-10');
});

test('trendModel: all-time buckets by week', () => {
  const model = trendModel(indexOf(corpus()), { metric: 'runs', period: 'all', now: NOW });
  assert.equal(model.bucketBy, 'week');
  assert.equal(model.truncated, false);
  assert.equal(model.total, 5);
  for (const bucket of model.buckets) {
    assert.equal(bucket.weekday, null, 'a week bucket has no weekday');
    assert.equal(bucket.to - bucket.from, 7 * 86_400_000);
  }
});

test('trendModel: minutes split by model, spend by pool, and the split is named', () => {
  const rollups = indexOf(corpus());
  const minutes = trendModel(rollups, { metric: 'minutes', period: '7d', now: NOW });
  assert.equal(minutes.segmentBy, 'model');
  assert.match(minutes.segmentBasis, /worker-minutes per model/);
  const split = minutes.buckets.find((bucket) => bucket.label === '2026-09-10');
  assert.deepEqual(split.segments, [{ name: 'grok-4.6', value: 15 }, { name: 'claude-opus-5', value: 5 }]);
  assert.equal(split.value, 20);

  const spend = trendModel(rollups, { metric: 'spend', period: '7d', now: NOW });
  assert.equal(spend.segmentBy, 'pool');
  assert.match(spend.segmentBasis, /per pool/);

  // A caller may ask for the other axis; a spend-by-model split does not
  // exist and is answered with no segments and a stated reason, not a guess.
  const impossible = trendModel(rollups, { metric: 'spend', period: '7d', now: NOW, segmentBy: 'model' });
  assert.match(impossible.segmentBasis, /cost per pool, not per model/);
  for (const bucket of impossible.buckets) assert.deepEqual(bucket.segments, []);
});

test('trendModel: an unknown metric falls back to runs rather than throwing', () => {
  const model = trendModel(indexOf(corpus()), { metric: 'dollars-per-smile', period: '7d', now: NOW });
  assert.equal(model.metric, 'runs');
});

// -------------------------------------------------------------------- tables

test('poolsModel: a live pool with no runs this period still gets a row', () => {
  const model = poolsModel(indexOf(corpus()), POOLS, { period: '7d', now: NOW });
  const idle = model.rows.find((row) => row.name === 'idle-pool');
  assert.ok(idle, 'a pool at 5% of its licence with nothing to show is still a row');
  assert.equal(idle.runs, 0);
  assert.equal(idle.minutes, null, 'no runs is not zero minutes');
  assert.equal(idle.okShare, null);
  assert.equal(idle.medianWallMinutes, null);
  assert.equal(idle.apiEquivalentUsd, null);
  assert.equal(idle.live.usedPct, 5);

  const claude = model.rows.find((row) => row.name === 'claude-code');
  assert.equal(claude.live.usedPct, 41);
  assert.equal(claude.live.credits.used, 66.41);
  assert.equal(claude.live.resetSource, 'provider');
  assert.equal(model.mostUsed, 'claude-code');
  assertNoNaN(model);
});

test('poolsModel: a pool only in history keeps its row, with no live meter', () => {
  const model = poolsModel(indexOf(corpus()), POOLS, { period: '7d', now: NOW });
  const grok = model.rows.find((row) => row.name === 'grok');
  assert.equal(grok.attempts, 3);
  assert.equal(grok.live, null);
  assert.equal(grok.enabled, null);
});

test('poolsModel: median active minutes is a real median, not a mean (S3)', () => {
  // Active minutes 1, 2, 3, 100 on one pool: median 2.5, mean 26.5.
  const rows = [1, 2, 3, 100].map((wall, index) => record({
    runId: `wf-m${index}`, startedAt: DAY(1, 8), finishedAt: DAY(1, 9), wall,
    pools: { 'claude-code': { attempts: 1, minutes: wall, costUsd: null, tokens: null } },
    models: { 'claude-opus-5': { attempts: 1, minutes: wall } },
  }));
  const model = poolsModel(indexOf(rows), [], { period: '7d', now: NOW });
  assert.equal(model.rows[0].medianWallMinutes, 2.5);

  // And an odd count takes the middle value, not the average of the pair.
  const odd = poolsModel(indexOf(rows.slice(0, 3)), [], { period: '7d', now: NOW });
  assert.equal(odd.rows[0].medianWallMinutes, 2);
});

test('modelsModel: every model\'s apiEquivalentUsd is null, and the model says why (S2)', () => {
  const model = modelsModel(indexOf(corpus()), { period: 'all', now: NOW });
  assert.ok(model.rows.length > 0);
  for (const row of model.rows) {
    assert.equal(row.apiEquivalentUsd, null, `${row.name} must not carry invented money`);
    assert.ok(model.nulls.includes(`rows.${model.rows.indexOf(row)}.apiEquivalentUsd`));
  }
  assert.equal(model.totals.apiEquivalentUsd, null);
  assert.match(model.notes[0], /cost per pool, not per model/);
  assert.equal(model.mostUsed, 'claude-opus-5');
  assert.equal(model.rows[0].attempts, 4);
  assertNoNaN(model);
});

test('modelsModel carries a per-model daily series: worker-minutes and attempts per day', () => {
  const model = modelsModel(indexOf(corpus()), { period: '7d', now: NOW });
  const opus = model.rows.find((row) => row.name === 'claude-opus-5');
  assert.ok(Array.isArray(opus.daily) && opus.daily.length > 0, 'each model row carries a daily series');
  const today = opus.daily.at(-1);
  assert.equal(today.attempts, 2, 'today: wf-today (2); wf-nocost ran gpt-5.6');
  assert.equal(today.minutes, 40, 'wf-today\u2019s measured worker-minutes');
  // The chart series the view draws: one value per day, null where unmeasured.
  assert.ok(opus.daily.every((day) => day.attempts === null || Number.isFinite(day.attempts)));
  assert.ok(opus.daily.every((day) => day.minutes === null || Number.isFinite(day.minutes)));
  assertNoNaN(model);
});

test('modelsModel: the basis says how many rows carried the per-model series', () => {
  const model = modelsModel(indexOf(corpus()), { period: 'all', now: NOW });
  // corpus(): four rows with models maps (wf-today, wf-nocost, wf-single,
  // wf-split) and one legacy record without one.
  assert.equal(model.seriesRows, 4);
  assert.equal(model.seriesTotalRows, 5);
  const last = model.trend.buckets.at(-1).segments.find((s) => s.name === 'claude-opus-5');
  assert.ok(last.minutes === null || Number.isFinite(last.minutes));
});

test('projectsModel: a run with no recorded project lands under "unknown", labelled', () => {
  const model = projectsModel(indexOf(corpus()), { period: 'all', now: NOW });
  const unknown = model.rows.find((row) => row.name === 'unknown');
  assert.equal(unknown.runs, 1, 'the legacy record recorded no project');
  assert.equal(unknown.apiEquivalentUsd, null);
  assert.equal(unknown.minutes, null);
  assert.match(model.notes[0], /recorded no project/);

  const bullswarm = model.rows.find((row) => row.name === 'bullswarm');
  assert.equal(bullswarm.runs, 3);
  assert.equal(bullswarm.apiEquivalentUsd, null, 'wf-nocost priced nothing');
  assert.equal(bullswarm.apiKnownSubtotalUsd, 0.3);
  assert.equal(bullswarm.okShare, 0.6667, 'wf-nocost failed: two of three delivered');
  assert.equal(model.mostUsed, 'bullswarm');
  assertNoNaN(model);
});

test('projectsModel carries a per-project daily series: runs and minutes per day', () => {
  const model = projectsModel(indexOf(corpus()), { period: 'all', now: NOW });
  const bullswarm = model.rows.find((row) => row.name === 'bullswarm');
  assert.ok(Array.isArray(bullswarm.daily) && bullswarm.daily.length > 0, 'each project row carries a daily series');
  // Runs per day is a count, so it measures 0 on a quiet day (S1 does not
  // apply to counts); minutes stay null where nothing measured them.
  assert.ok(bullswarm.daily.every((day) => Number.isFinite(day.runs)));
  assert.ok(bullswarm.daily.every((day) => day.minutes === null || Number.isFinite(day.minutes)));
  const totalRuns = bullswarm.daily.reduce((sum, day) => sum + day.runs, 0);
  assert.equal(totalRuns, bullswarm.runs, 'the daily series sums back to the row');
  // The legacy record has no project: it lands under "unknown" and its day
  // carries runs there, measured as a run and nothing more.
  const unknown = model.rows.find((row) => row.name === 'unknown');
  assert.equal(unknown.daily.reduce((sum, day) => sum + day.runs, 0), 1);
  assertNoNaN(model);
});

test('every model survives a period with no data without a NaN or an invented zero', () => {
  const empty = indexOf([]);
  for (const model of [
    overviewModel(empty, POOLS, { period: '7d', now: NOW }),
    overviewModel(empty, [], { period: 'all', now: NOW }),
    ...TREND_METRICS.flatMap((metric) => PERIODS.map((period) => trendModel(empty, { metric, period, now: NOW }))),
    poolsModel(empty, POOLS, { period: '30d', now: NOW }),
    modelsModel(empty, { period: '30d', now: NOW }),
    projectsModel(empty, { period: '30d', now: NOW }),
  ]) assertNoNaN(model);
});

test('every model survives the full fixture at every period without a NaN', () => {
  const rollups = indexOf(corpus());
  for (const period of [...PERIODS, 'day', 'week']) {
    assertNoNaN(overviewModel(rollups, POOLS, { period, now: NOW }));
    assertNoNaN(poolsModel(rollups, POOLS, { period, now: NOW }));
    assertNoNaN(modelsModel(rollups, { period, now: NOW }));
    assertNoNaN(projectsModel(rollups, { period, now: NOW }));
    for (const metric of TREND_METRICS) assertNoNaN(trendModel(rollups, { metric, period, now: NOW }));
  }
});

test('a malformed index does not crash a page that repaints every second', () => {
  for (const junk of [null, undefined, 'not an array', 42, [null, 'x', {}]]) {
    assertNoNaN(overviewModel(junk, null, { now: NOW }));
    assertNoNaN(trendModel(junk, { metric: 'spend', now: NOW }));
    assertNoNaN(poolsModel(junk, junk, { now: NOW }));
    assertNoNaN(modelsModel(junk, { now: NOW }));
    assertNoNaN(projectsModel(junk, { now: NOW }));
  }
});
test('Stats models carry usage basis and measured attempt counts through every aggregate', () => {
  for (const [tokenSource, measuredAttempts] of [
    ['provider-reported', 2],
    ['transcript-summed', 2],
    ['estimated:utf8-bytes/4', 0],
    ['unknown', 0],
  ]) {
    const rollups = indexOf([record({
      runId: 'wf-basis',
      startedAt: DAY(0, 8),
      finishedAt: DAY(0, 9),
      pools: { 'claude-code': { attempts: 2, minutes: 10, costUsd: 0.4, tokenSource } },
      models: { 'claude-opus-5': { attempts: 2, minutes: 10 } },
    })]);
    const overview = overviewModel(rollups, POOLS, { now: NOW });
    assert.equal(overview.today.tokenSource, tokenSource);
    assert.equal(overview.today.measuredAttempts, measuredAttempts);
    const pool = overview.breakdown.pools.find((row) => row.name === 'claude-code');
    assert.equal(pool.tokenSource, tokenSource);
    assert.equal(pool.measuredAttempts, measuredAttempts);
    const trend = trendModel(rollups, { metric: 'spend', period: '7d', now: NOW });
    assert.equal(trend.tokenSource, tokenSource);
    assert.equal(trend.buckets.at(-1).tokenSource, tokenSource);
  }
});

test('Stats carries strict v2 API/subscription amounts and named partial subtotals', () => {
  const claudeApiUsd = CLAUDE_RESULT.total_cost_usd;
  const claudeSubscriptionUsd = 0.10349075975359343;
  const claudeTokens = {
    standardRead: CLAUDE_RESULT.usage.input_tokens,
    cacheRead: CLAUDE_RESULT.usage.cache_read_input_tokens,
    cacheWrite5m: CLAUDE_RESULT.usage.cache_creation.ephemeral_5m_input_tokens,
    cacheWrite1h: CLAUDE_RESULT.usage.cache_creation.ephemeral_1h_input_tokens,
    cacheWrite: CLAUDE_RESULT.usage.cache_creation.ephemeral_5m_input_tokens
      + CLAUDE_RESULT.usage.cache_creation.ephemeral_1h_input_tokens,
    output: CLAUDE_RESULT.usage.output_tokens - CLAUDE_RESULT.usage.output_tokens_details.thinking_tokens,
    reasoning: CLAUDE_RESULT.usage.output_tokens_details.thinking_tokens,
    totalKnown: 30431,
  };
  const v2Fields = {
    attempts: 1, minutes: 1, tokens: claudeTokens.totalKnown,
    cacheRead: claudeTokens.cacheRead, cacheWrite: claudeTokens.cacheWrite,
    reasoning: claudeTokens.reasoning, apiUsd: claudeApiUsd,
    apiKnownSubtotalUsd: claudeApiUsd, subscriptionUsd: claudeSubscriptionUsd,
    subscriptionKnownSubtotalUsd: claudeSubscriptionUsd, measuredAttempts: 1,
    pricedAttempts: 1, subscriptionPricedAttempts: 1,
    tokenSource: 'provider-reported', subscriptionBasis: 'observed:meter-delta',
  };
  const unknownFields = {
    attempts: 1, minutes: 2, tokens: GROK_INFERENCE.ctx.prompt_tokens,
    cacheRead: GROK_INFERENCE.ctx.cached_prompt_tokens, cacheWrite: null,
    reasoning: GROK_INFERENCE.ctx.reasoning_tokens, apiUsd: null,
    apiKnownSubtotalUsd: null, subscriptionUsd: null, subscriptionKnownSubtotalUsd: null,
    measuredAttempts: 1, pricedAttempts: 0, subscriptionPricedAttempts: 0,
    tokenSource: 'transcript-summed', subscriptionBasis: 'unknown:no-meter',
  };
  const rollups = indexOf([
    record({
      runId: 'wf-v2-claude', startedAt: DAY(0, 8), finishedAt: DAY(0, 9),
      pools: { 'claude-code:acme': { ...v2Fields, costUsd: claudeApiUsd } },
      models: { 'claude-fable-5': { attempts: 1, minutes: 1 } },
      usage: { ...v2Fields },
    }),
    record({
      runId: 'wf-v2-grok', startedAt: DAY(0, 9), finishedAt: DAY(0, 10),
      pools: { grok: { ...unknownFields, costUsd: null } },
      models: { 'grok-4.6': { attempts: 1, minutes: 2 } },
      usage: { ...unknownFields },
    }),
  ]);
  const overview = overviewModel(rollups, POOLS, { period: '7d', now: NOW });
  assert.equal(overview.keys.apiUsd, null, 'a partial v2 period has no strict API total');
  assert.equal(overview.keys.apiKnownSubtotalUsd, claudeApiUsd);
  assert.equal(overview.keys.subscriptionUsd, null, 'a partial v2 period has no strict subscription total');
  assert.equal(overview.keys.subscriptionKnownSubtotalUsd, 0.103491);
  assert.equal(overview.keys.tokenSource, 'transcript-summed');
  assert.equal(overview.keys.subscriptionBasis, 'unknown:no-meter');

  const pools = poolsModel(rollups, [], { period: '7d', now: NOW });
  const claude = pools.rows.find((row) => row.name === 'claude-code:acme');
  const grok = pools.rows.find((row) => row.name === 'grok');
  assert.equal(claude.apiUsd, claudeApiUsd);
  assert.equal(claude.subscriptionUsd, 0.103491);
  assert.equal(grok.apiUsd, null);
  assert.equal(grok.subscriptionUsd, null);
  assert.equal(pools.totals.apiUsd, null);
  assert.equal(pools.totals.apiKnownSubtotalUsd, claudeApiUsd);
  assert.equal(pools.totals.subscriptionUsd, null);
  assert.equal(pools.totals.subscriptionKnownSubtotalUsd, 0.103491);

  const trend = trendModel(rollups, { metric: 'spend', period: '7d', now: NOW });
  assert.equal(trend.apiUsd, null);
  assert.equal(trend.apiKnownSubtotalUsd, claudeApiUsd);
  assert.equal(trend.subscriptionUsd, null);
  assert.equal(trend.subscriptionKnownSubtotalUsd, 0.103491);
  assert.equal(trend.buckets.at(-1).apiUsd, null);
  assert.equal(trend.buckets.at(-1).apiKnownSubtotalUsd, claudeApiUsd);
  assert.equal(trend.buckets.at(-1).subscriptionUsd, null);
  assert.equal(trend.buckets.at(-1).subscriptionKnownSubtotalUsd, 0.103491);
  // The strict day value stays null, and the coverage that produced the
  // recorded subtotal travels with the bucket so a view can print it as the
  // lower bound it is instead of blanking the day.
  assert.equal(trend.buckets.at(-1).value, null);
  assert.deepEqual(trend.buckets.at(-1).apiCoverage, { priced: 1, attempts: 2 });
  // A complete day carries the whole-scope value and its own coverage.
  const complete = trendModel(rollups.filter((record) => record.runId === 'wf-v2-claude'), {
    metric: 'spend', period: '7d', now: NOW,
  }).buckets.at(-1);
  assert.equal(complete.value, claudeApiUsd);
  assert.deepEqual(complete.apiCoverage, { priced: 1, attempts: 1 });
});

test('trendModel: a partly-priced v2 period has no strict total, only a named subtotal', () => {
  const partly = [
    // A v2 run whose attempts were priced in part: no strict `apiUsd`, but a
    // recorded sum over the attempts that did carry a price.
    record({
      runId: 'wf-partial', startedAt: DAY(0, 9), finishedAt: DAY(0, 10), verified: true,
      wall: 60, agent: 60,
      pools: { codex: { attempts: 4, minutes: 60, apiUsd: null, apiKnownSubtotalUsd: 8.5, pricedAttempts: 2, costUsd: null } },
      models: { 'gpt-5.6-luna': { attempts: 4, minutes: 60 } },
      usage: { apiUsd: null, apiKnownSubtotalUsd: 8.5, attempts: 4, pricedAttempts: 2 },
    }),
    // A v2 run on another day where every attempt was priced.
    record({
      runId: 'wf-whole', startedAt: DAY(1, 9), finishedAt: DAY(1, 10),
      wall: 30, agent: 30,
      pools: { codex: { attempts: 2, minutes: 30, apiUsd: 1.25, apiKnownSubtotalUsd: 1.25, pricedAttempts: 2, costUsd: 1.25 } },
      models: { 'gpt-5.6-luna': { attempts: 2, minutes: 30 } },
      usage: { apiUsd: 1.25, apiKnownSubtotalUsd: 1.25, attempts: 2, pricedAttempts: 2 },
    }),
  ];
  const model = trendModel(indexOf(partly), { metric: 'spend', period: '7d', now: NOW });
  assert.equal(model.total, null, 'a period with an unpriced attempt publishes no total');
  assert.equal(model.max, null);
  assert.deepEqual(model.cumulative, model.cumulative.map(() => null));
  assert.equal(model.apiUsd, null);
  assert.equal(model.apiKnownSubtotalUsd, 9.75, 'the recorded sum is still named');
  const byDay = new Map(model.buckets.map((bucket) => [bucket.label, bucket]));
  const partialDay = byDay.get('2026-09-16');
  assert.equal(partialDay.value, null, 'the partly-priced day has no strict value');
  assert.equal(partialDay.apiKnownSubtotalUsd, 8.5);
  assert.deepEqual(partialDay.apiCoverage, { priced: 2, attempts: 4 });
  assert.equal(partialDay.attempts, 4, 'the bucket exports the attempt count the guard reads');
  assert.equal(byDay.get('2026-09-15').value, 1.25, 'a fully priced day keeps its measurement');
  assertNoNaN(model);
});

test('trendModel: a legacy run that measured nothing never nulls a v2 period total', () => {
  // The legacy record recorded no attempt at all, so it adds no attempt to
  // price and the measured days still sum. (wf-nocost has an unpriced attempt
  // and is left out here.)
  const model = trendModel(indexOf(corpus().filter((entry) => entry.runId !== 'wf-nocost')), { metric: 'spend', period: '7d', now: NOW });
  assert.equal(model.total, 0.4);
  const legacyDay = model.buckets.find((bucket) => bucket.label === '2026-09-13');
  assert.equal(legacyDay.value, null);
  assert.equal(legacyDay.runs, 1);
});
