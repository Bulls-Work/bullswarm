// The last readers of a raw window utilization read it through usedPctOf:
// garbage is no reading, exactly as a null/absent value (tests/meter-used-pct.test.js).

import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildPools } from '../src/lib/config.js';
import { paceScore, pickPool } from '../src/lib/route.js';
import { monotonicIntervalDelta, windowSpent } from '../src/meters/framework.js';
import { appendMeterHistory } from '../src/meters/registry.js';
import { snapshotPool } from '../src/lib/quota-snapshot.js';
import { spendRateFor } from '../src/lib/spend.js';
import { poolBudget } from '../src/workflow/budget-model.js';
import { readLicencePerDay } from '../src/workflow/dashboard-licence.js';

const NOW = Date.parse('2026-10-09T10:00:00Z');
const FIVE_RESET = '2026-10-09T12:30:00Z';
const WEEK_RESET = '2026-10-12T12:00:00Z';
const GARBAGE = [['-30', -30], ["''", ''], ['true', true], ["'1e2'", '1e2'], ["'0x10'", '0x10']];

function tmp(prefix) { return mkdtempSync(join(tmpdir(), `bullswarm-${prefix}-`)); }

function fixtureHome(meters) {
  const home = tmp('readers');
  mkdirSync(join(home, 'connectors'), { recursive: true });
  for (const [name, meter] of Object.entries(meters)) {
    writeFileSync(join(home, 'connectors', `${name}.json`), JSON.stringify({
      name, bin: 'node',
      spawn: { cmd: ['node', 'x.mjs', '{taskFile}'], cwdMode: 'task-file-dir' },
      outputExtraction: { strategy: 'stdout' },
      meter, costRank: 3, lanes: ['analyze', 'build', 'chore'],
      capabilities: ['code-reading'], model: `${name}-local`, flags: { testFixture: true },
    }));
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    pools: Object.fromEntries(Object.keys(meters).map((n) => [n, { enabled: true }])),
    incumbents: {}, decisionLog: [],
    config: { depthLimit: 2, callerName: 'claude-code', testFixturesMigrated: true },
  }));
  return home;
}

// R1
for (const [name, raw] of GARBAGE) {
  test(`R1: declared meter usedPct ${name} is no reading: no positive pace, routes like no reading`, () => {
    const home = fixtureHome({
      alpha: { type: 'declared', usedPct: raw },
      beta: { type: 'declared', usedPct: 30 },
    });
    try {
      const { pools } = buildPools(home, NOW, {});
      const alpha = pools.find((p) => p.name === 'alpha');
      const beta = pools.find((p) => p.name === 'beta');
      assert.equal(beta.pace, -30);
      assert.ok(!(alpha.pace > 0), `alpha pace ${alpha.pace}`);
      assert.equal(alpha.meterSource, 'none');
      const { pick, why } = pickPool('build', pools, { now: NOW });
      assert.ok(pick, `no pick: ${why}`);
      const nullHome = fixtureHome({
        alpha: { type: 'declared', usedPct: null },
        beta: { type: 'declared', usedPct: 30 },
      });
      try {
        const nullPools = buildPools(nullHome, NOW, {}).pools;
        assert.equal(nullPools.find((p) => p.name === 'alpha').pace, alpha.pace);
        assert.equal(pick.pool, pickPool('build', nullPools, { now: NOW }).pick?.pool);
      } finally { rmSync(nullHome, { recursive: true, force: true }); }
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
}

// R2
for (const [name, raw] of [["''", ''], ['true', true], ['-30', -30]]) {
  test(`R2: windowSpent with burstGate and five_hour ${name} spends like null`, () => {
    const mk = (utilization) => ({
      burstGate: true,
      meterSnapshot: { five_hour: { utilization, resets_at: FIVE_RESET } },
    });
    const viaNull = windowSpent(mk(null), NOW);
    assert.equal(viaNull?.window, '5-hour');
    assert.deepEqual(windowSpent(mk(raw), NOW), viaNull);
  });
}

// R3
for (const [name, raw] of GARBAGE) {
  test(`R3: snapshotPool ignores weekly utilization ${name}`, () => {
    const dir = tmp('snap');
    try {
      mkdirSync(join(dir, 'meters'), { recursive: true });
      writeFileSync(join(dir, 'meters', 'fixture.json'), JSON.stringify({
        captured_at: '2026-10-09T10:00:00.000Z',
        five_hour: { utilization: 30, resets_at: FIVE_RESET },
        seven_day: { utilization: raw, resets_at: WEEK_RESET },
      }));
      const snap = snapshotPool('fixture', { home: dir, now: NOW });
      assert.equal(snap?.window, '5h');
      assert.equal(snap?.usedPct, 30);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

// R4
for (const [name, raw] of [["''", ''], ['true', true], ['[]', []], ['-30', -30]]) {
  test(`R4: stored history value ${name} gives no interval delta`, () => {
    const dir = tmp('hist');
    try {
      mkdirSync(join(dir, 'history'), { recursive: true });
      writeFileSync(join(dir, 'history', 'fixture.jsonl'), `${JSON.stringify({
        captured_at: '2026-10-09T09:00:00.000Z',
        weekly: { used_pct: raw, resets_at: WEEK_RESET },
      })}\n`);
      const entry = appendMeterHistory('fixture', {
        captured_at: '2026-10-09T10:00:00.000Z',
        seven_day: { utilization: 40, resets_at: WEEK_RESET },
      }, { dir });
      assert.ok(entry);
      assert.equal(entry.weekly.delta_pct, null);
      assert.equal(entry.weekly.delta_reason, 'missing-reading');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

// R5
for (const [name, raw] of GARBAGE) {
  test(`R5: spendRateFor snapshot weekly utilization ${name} is no reading`, () => {
    const rate = spendRateFor({ name: 'p' }, {
      nowMs: NOW,
      snapshot: { captured_at: '2026-10-09T10:00:00Z', seven_day: { utilization: raw, resets_at: WEEK_RESET } },
    });
    assert.equal(rate.weekly.windowUsedPct ?? null, null);
  });

  test(`R5: poolBudget model window utilization ${name} is absent`, () => {
    const budget = poolBudget({
      name: 'p', meterSnapshot: { seven_day_opus: { utilization: raw, resets_at: WEEK_RESET } },
    }, { now: NOW });
    const windows = budget?.windows ?? [];
    assert.ok(!windows.some((w) => w.key === 'opus'), JSON.stringify(windows.map((w) => w.key)));
  });

  test(`R5: licence per-day reading ${name} is blank`, () => {
    const dir = tmp('licence');
    try {
      mkdirSync(join(dir, 'meters', 'history'), { recursive: true });
      writeFileSync(join(dir, 'meters', 'history', 'p.jsonl'), `${JSON.stringify({
        captured_at: '2026-10-09T09:00:00.000Z',
        weekly: { utilization: raw, resets_at: WEEK_RESET },
      })}\n`);
      const out = readLicencePerDay(dir, [{ name: 'p' }], { period: '7d', now: NOW });
      assert.ok(out.rows.every((r) => r.segments.length === 0), JSON.stringify(out.rows));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

// review rh33qi (1 Dec): two readers still coerced garbage. poolWindows feeds
// the Budget dashboard; declaredResetPacing can set a pool's pace for routing.
test('poolWindows and declaredResetPacing read utilization through usedPctOf', async () => {
  const { poolWindows } = await import('../src/workflow/usage-view.js');
  const { declaredResetPacing } = await import('../src/meters/framework.js');
  const NOW = Date.parse('2026-12-01T12:00:00Z');
  const resetsAt = new Date(NOW + 3 * 86_400_000).toISOString();
  for (const bad of ['0x10', '1e2', -30]) {
    const pool = { meterSnapshot: { seven_day: { utilization: bad, resets_at: resetsAt } } };
    assert.deepEqual(poolWindows(pool, NOW).filter((w) => w.key === '7d'), [], `poolWindows ${String(bad)}`);
    assert.equal(declaredResetPacing({ seven_day: { utilization: bad } }, { pacingWindow: 'weekly', resetsAt, nowMs: NOW }), null, `declaredResetPacing ${String(bad)}`);
  }
  // A clean reading still counts in both.
  assert.equal(poolWindows({ meterSnapshot: { seven_day: { utilization: 40, resets_at: resetsAt } } }, NOW).filter((w) => w.key === '7d').length, 1);
  assert.notEqual(declaredResetPacing({ seven_day: { utilization: 40 } }, { pacingWindow: 'weekly', resetsAt, nowMs: NOW }), null);
});

test('monotonicIntervalDelta reads utilization through usedPctOf: garbage is a missing reading', () => {
  for (const garbage of [null, '', '1e2', '0x10', -30, true]) {
    assert.deepEqual(monotonicIntervalDelta({ utilization: 10 }, { utilization: garbage }),
      { deltaPct: null, reason: 'missing-reading' }, `current ${JSON.stringify(garbage)}`);
    assert.deepEqual(monotonicIntervalDelta({ utilization: garbage }, { utilization: 20 }),
      { deltaPct: null, reason: 'missing-reading' }, `previous ${JSON.stringify(garbage)}`);
  }
  assert.deepEqual(monotonicIntervalDelta({ utilization: 10 }, { usedPct: 25 }), { deltaPct: 15, reason: null });
});

test('paceScore reads the legacy meter.usedPct through usedPctOf: garbage scores like no reading', () => {
  const meter = (usedPct) => ({ meter: { type: 'declared', usedPct, resetsAt: '2026-12-08T00:00:00Z', windowMs: 7 * 86400000 } });
  const now = Date.parse('2026-12-04T00:00:00Z');
  for (const garbage of ['0x10', '1e2', -30, '', true]) {
    assert.equal(paceScore(meter(garbage), now), 0, `usedPct ${JSON.stringify(garbage)}`);
  }
  assert.equal(paceScore(meter(40), now), paceScore(meter(0), now) - 40);
});
