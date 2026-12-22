// `run --dry-run` applies pool caps above 0 as dispatch does (weekly review
// 2026-12-05, recommendation 1): a pool running its cap of attempts sits out
// the pick with dispatch's note, and a step only full pools could take
// names the pick it would make once a slot frees, saying it waits first.
// Before, the preview read only cap 0 and picked a full pool as if open.

import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerAssignment } from '../src/lib/assignments.js';
import { previewStepPick } from '../src/workflow/pick-preview.js';

const connector = (name) => ({
  name, lanes: ['analyze', 'build', 'chore'], enabled: true, spawn: { cmd: ['fake'] },
  modelSelection: { flag: '--model' }, strategyAssignments: { low: { pool: 'pool-a', model: 'model-a' } },
});
const step = { id: 'work', role: 'produce', lane: 'analyze', effort: 'low' };

async function preview(caps, busy) {
  const home = mkdtempSync(join(tmpdir(), 'bs-dry-caps-'));
  try {
    writeFileSync(join(home, 'caps.json'), JSON.stringify({ pools: caps }));
    for (const pool of busy) registerAssignment(home, { pool, lane: 'analyze', effort: 'low', source: 'run' });
    return await previewStepPick({ action: step, pools: [connector('pool-a'), connector('pool-b')], bullswarmDir: home, coreState: { decisionLog: [] }, targetDir: home });
  } finally { rmSync(home, { recursive: true, force: true }); }
}

test('dry-run: a pool running its cap sits out the pick, with dispatch\'s note', async () => {
  const result = await preview({ 'pool-a': 1 }, ['pool-a']);
  assert.equal(result.ok, true);
  assert.equal(result.pick.pool, 'pool-b');
  assert.match(result.why, /at pool cap, sat out: pool-a 1\/1/);
  assert.equal(result.waitsForSlot, undefined);
});

test('dry-run: when every pool is at its cap the step would wait, and the preview says so with the pick it would make', async () => {
  const result = await preview({ 'pool-a': 1, 'pool-b': 2 }, ['pool-a', 'pool-b', 'pool-b']);
  assert.equal(result.ok, true);
  assert.equal(result.pick.pool, 'pool-a');
  assert.match(result.why, /waits for a slot first: pool-a 1\/1, pool-b 2\/2 \(pool cap\)/);
  assert.deepEqual(result.waitsForSlot, [{ pool: 'pool-a', running: 1, max: 1 }, { pool: 'pool-b', running: 2, max: 2 }]);
});

test('dry-run: a cap not reached changes nothing', async () => {
  const result = await preview({ 'pool-a': 2 }, ['pool-a']);
  assert.equal(result.pick.pool, 'pool-a');
  assert.doesNotMatch(result.why, /sat out|waits for a slot/);
});

test('dry-run: a capped pool refused only for its in-flight reserve projection previews as waiting for a slot, as dispatch waits (review n4bcia on #156)', async () => {
  const home = mkdtempSync(join(tmpdir(), 'bs-dry-caps-reserve-'));
  try {
    const now = Date.now();
    writeFileSync(join(home, 'caps.json'), JSON.stringify({ pools: { 'pool-a': 1 } }));
    // 60 minutes in flight at a bootstrap 1 %/min: 5h projects to 70%, past
    // the 60% ceiling of a 40% reserve; with the slot freed it reads 10%.
    registerAssignment(home, { pool: 'pool-a', lane: 'analyze', effort: 'low', source: 'run', expectedMinutes: 60 });
    const snapshot = { captured_at: new Date(now - 10_000).toISOString(), pool: 'pool-a', five_hour: { utilization: 10, resets_at: new Date(now + 4 * 3600_000).toISOString() } };
    const poolA = { ...connector('pool-a'), fiveHourUsedPct: 10, meterSnapshot: snapshot, reserve: { pct: 40, window: '5h' } };
    const decisionLog = [{ ts: new Date(now - 20 * 60_000).toISOString(), picked: 'pool-a', lane: 'analyze', ok: true, wallSec: 600 }];
    const result = await previewStepPick({ action: step, pools: [poolA], bullswarmDir: home, coreState: { decisionLog }, targetDir: home, now });
    assert.equal(result.ok, true, result.why);
    assert.equal(result.pick.pool, 'pool-a');
    assert.deepEqual(result.waitsForSlot, [{ pool: 'pool-a', running: 1, max: 1 }]);
    assert.match(result.why, /waits for a slot first: pool-a 1\/1 \(pool cap\)/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('dry-run: a capped pool that is also held still previews as no pool free (a hold does not end when a slot frees)', async () => {
  const home = mkdtempSync(join(tmpdir(), 'bs-dry-caps-held-'));
  try {
    writeFileSync(join(home, 'caps.json'), JSON.stringify({ pools: { 'pool-a': 1 } }));
    registerAssignment(home, { pool: 'pool-a', lane: 'analyze', effort: 'low', source: 'run' });
    const held = { ...connector('pool-a'), hold: { reason: 'operator hold', until: '2027-12-31T00:00:00.000Z', setAt: '2026-12-01T00:00:00.000Z' } };
    const result = await previewStepPick({ action: step, pools: [held], bullswarmDir: home, coreState: { decisionLog: [] }, targetDir: home });
    assert.equal(result.ok, false);
    assert.equal(result.waitsForSlot, undefined);
    assert.match(result.why, /pool-a held/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
