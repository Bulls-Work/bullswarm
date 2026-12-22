// loadUsage takes its meter reader as an option, so the dashboard tests can
// build pools from a temp home's config without reading any live meter,
// credential or shared snapshot.
import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadUsage } from '../src/workflow/usage-view.js';

test('loadUsage reads meters through an injected getReadings', async () => {
  const home = mkdtempSync(join(tmpdir(), 'bsw-load-usage-'));
  try {
    mkdirSync(join(home, 'assignments'), { recursive: true });
    writeFileSync(join(home, 'config.json'), JSON.stringify({ setupComplete: true }));
    const calls = [];
    const getReadings = async (names, opts) => { calls.push({ names, opts }); return {}; };
    const usage = await loadUsage(home, Date.now(), { getReadings });
    assert.equal(calls.length, 1, 'the injected reader was called once');
    assert.ok(Array.isArray(calls[0].names), 'it got the enabled pool names');
    assert.equal(calls[0].opts.bullswarmDir, home);
    for (const key of ['pools', 'assignments', 'rungs', 'capturedAt']) assert.ok(key in usage, `usage has ${key}`);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('loadFleetPicks reads meters through an injected getReadings', async () => {
  const { loadFleetPicks } = await import('../src/workflow/usage-view.js');
  const home = mkdtempSync(join(tmpdir(), 'bsw-load-fleet-'));
  try {
    mkdirSync(join(home, 'assignments'), { recursive: true });
    writeFileSync(join(home, 'config.json'), JSON.stringify({ setupComplete: true }));
    let calls = 0;
    await loadFleetPicks(home, Date.now(), { getReadings: async () => { calls += 1; return {}; } });
    assert.equal(calls, 1, 'the injected reader was called once');
  } finally { rmSync(home, { recursive: true, force: true }); }
});
