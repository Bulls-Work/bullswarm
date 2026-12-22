// BULLSWARM_METER_SNAPSHOT_DIR (an external sampler's meter files) and the
// single-flight provider read: parallel callers make one usage-endpoint call.

import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getMeterReading, refreshMeterAfterQuota, SNAPSHOT_FRESH_MS,
} from '../src/meters/registry.js';
import { buildPoolsLive } from '../src/lib/config.js';
import { attachSpend } from '../src/lib/spend.js';

const NOW = Date.parse('2026-10-14T19:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();
const DAY = 24 * 3_600_000;

function homes() {
  const root = mkdtempSync(join(tmpdir(), 'bs-meter-hook-'));
  const home = join(root, 'home');
  const snaps = join(root, 'snaps');
  mkdirSync(join(home, 'meters'), { recursive: true });
  mkdirSync(snaps, { recursive: true });
  return { root, home, snaps, done: () => rmSync(root, { recursive: true, force: true }) };
}

function withSnapshotDir(dir, fn) {
  const before = process.env.BULLSWARM_METER_SNAPSHOT_DIR;
  process.env.BULLSWARM_METER_SNAPSHOT_DIR = dir;
  const restore = () => {
    if (before === undefined) delete process.env.BULLSWARM_METER_SNAPSHOT_DIR;
    else process.env.BULLSWARM_METER_SNAPSHOT_DIR = before;
  };
  return Promise.resolve().then(fn).finally(restore);
}

function weekly(capturedMs, used) {
  return {
    captured_at: iso(capturedMs),
    five_hour: { utilization: 10, resets_at: iso(capturedMs + 3_600_000) },
    seven_day: { utilization: used, resets_at: iso(capturedMs + 2 * DAY) },
    monthly: null,
  };
}

function countingReader(snapshot, { delayMs = 0, fail = null } = {}) {
  const reader = async () => {
    reader.calls += 1;
    if (delayMs) await new Promise((r) => { setTimeout(r, delayMs); });
    if (fail) throw fail;
    return snapshot;
  };
  reader.calls = 0;
  return reader;
}

test('a sampler file under 10 minutes old answers without a provider call', async () => {
  const h = homes();
  try {
    writeFileSync(join(h.snaps, 'p.json'), JSON.stringify({ ...weekly(NOW - 9 * 60_000, 42), state: 'ok', error: null }));
    const reader = countingReader(weekly(NOW, 99));
    const r = await withSnapshotDir(h.snaps, () => getMeterReading('p', { bullswarmDir: h.home, reader, nowMs: NOW }));
    assert.equal(reader.calls, 0);
    assert.equal(r.source, 'snapshot');
    assert.equal(r.snapshot.seven_day.utilization, 42);
    assert.equal(r.ageMs, 9 * 60_000);
    assert.equal(SNAPSHOT_FRESH_MS, 10 * 60_000);
  } finally { h.done(); }
});

test('an older, missing or undated sampler file falls back to the live read', async () => {
  const h = homes();
  try {
    for (const body of [weekly(NOW - 11 * 60_000, 42), null, { seven_day: { utilization: 1 } }]) {
      if (body) writeFileSync(join(h.snaps, 'p.json'), JSON.stringify(body));
      else rmSync(join(h.snaps, 'p.json'), { force: true });
      rmSync(join(h.home, 'meters', 'p.json'), { force: true });
      const reader = countingReader(weekly(NOW, 55));
      const r = await withSnapshotDir(h.snaps, () => getMeterReading('p', { bullswarmDir: h.home, reader, nowMs: NOW }));
      assert.equal(reader.calls, 1);
      assert.equal(r.source, 'live');
      assert.equal(r.snapshot.seven_day.utilization, 55);
    }
  } finally { h.done(); }
});

test('a window the sampler file lacks is taken from the cache until it resets', async () => {
  const h = homes();
  try {
    // Seen live: a status-line sample with seven_day missing made a weekly seat look 5h-only.
    writeFileSync(join(h.home, 'meters', 'p.json'), JSON.stringify(weekly(NOW - 3 * 3_600_000, 25)));
    writeFileSync(join(h.snaps, 'p.json'), JSON.stringify({
      captured_at: iso(NOW - 60_000), five_hour: { utilization: 4, resets_at: iso(NOW + 3_600_000) }, seven_day: null,
    }));
    const reader = countingReader(weekly(NOW, 99));
    const r = await withSnapshotDir(h.snaps, () => getMeterReading('p', { bullswarmDir: h.home, reader, nowMs: NOW }));
    assert.equal(reader.calls, 0);
    assert.equal(r.snapshot.five_hour.utilization, 4);
    assert.equal(r.snapshot.seven_day.utilization, 25);
    assert.equal(r.snapshot.seven_day.source, 'cache');
    assert.deepEqual(r.snapshot.filled_from_cache, ['seven_day']);
    assert.equal(r.pacingWindow, 'weekly');

    // A cached window that already reset is not carried over.
    writeFileSync(join(h.home, 'meters', 'p.json'), JSON.stringify({
      ...weekly(NOW - 3 * DAY, 25), seven_day: { utilization: 25, resets_at: iso(NOW - DAY) },
    }));
    const r2 = await withSnapshotDir(h.snaps, () => getMeterReading('p', { bullswarmDir: h.home, reader, nowMs: NOW }));
    assert.equal(r2.snapshot.seven_day, null);
  } finally { h.done(); }
});

test('the sampler error is surfaced; a 401 marks the sign-in failed', async () => {
  const h = homes();
  try {
    writeFileSync(join(h.snaps, 'p.json'), JSON.stringify({ ...weekly(NOW - 60_000, 30), error: '429', state: 'stale' }));
    const r = await withSnapshotDir(h.snaps, () => getMeterReading('p', { bullswarmDir: h.home, reader: countingReader(null), nowMs: NOW }));
    assert.equal(r.source, 'snapshot');
    assert.equal(r.meterError, '429');
    assert.equal(r.signInFailed, undefined);
    writeFileSync(join(h.snaps, 'p.json'), JSON.stringify({ ...weekly(NOW - 60_000, 30), error: '401 sign-in', state: 'broken' }));
    const r2 = await withSnapshotDir(h.snaps, () => getMeterReading('p', { bullswarmDir: h.home, reader: countingReader(null), nowMs: NOW }));
    assert.equal(r2.signInFailed, true);
  } finally { h.done(); }
});

test('a forced read and a newer quota refusal bypass the sampler file', async () => {
  const h = homes();
  try {
    writeFileSync(join(h.snaps, 'p.json'), JSON.stringify(weekly(NOW - 60_000, 30)));
    const reader = countingReader(weekly(NOW, 77));
    const forced = await withSnapshotDir(h.snaps, () => getMeterReading('p', { bullswarmDir: h.home, reader, nowMs: NOW, force: true }));
    assert.equal(reader.calls, 1);
    assert.equal(forced.source, 'live');

    // A refusal recorded after the sampler's capture is the stronger evidence.
    const failing = countingReader(null, { fail: Object.assign(new Error('boom'), { status: 503 }) });
    await refreshMeterAfterQuota('p', {
      bullswarmDir: h.home, reader: failing, nowMs: NOW, resetAtMs: NOW + DAY, reason: 'usage limit',
    });
    const after = await withSnapshotDir(h.snaps, () => getMeterReading('p', { bullswarmDir: h.home, reader: failing, nowMs: NOW + 1000 }));
    assert.equal(after.source, 'quota-refusal');
  } finally { h.done(); }
});

test('parallel forced reads in one process make one provider call', async () => {
  const h = homes();
  try {
    writeFileSync(join(h.home, 'meters', 'p.json'), JSON.stringify(weekly(Date.now() - 10 * 60_000, 20)));
    const reader = countingReader(weekly(Date.now(), 21), { delayMs: 300 });
    const results = await Promise.all(Array.from({ length: 10 }, () => getMeterReading('p', {
      bullswarmDir: h.home, reader, force: true,
    })));
    assert.equal(reader.calls, 1);
    for (const r of results) {
      assert.equal(r.source, 'live');
      assert.equal(r.snapshot.seven_day.utilization, 21);
    }
    assert.equal(results.filter((r) => r.shared).length, 9);
    assert.equal(existsSync(join(h.home, 'meters', 'p.fetch.lock')), false);
    const log = readFileSync(join(h.home, 'meters', 'reads.jsonl'), 'utf8').trim().split('\n');
    assert.equal(log.length, 1);
  } finally { h.done(); }
});

test('a quota refresh does not take a reading from before the refusal', async () => {
  const h = homes();
  try {
    writeFileSync(join(h.home, 'meters', 'p.json'), JSON.stringify(weekly(Date.now() - 5_000, 20)));
    const reader = countingReader(weekly(Date.now(), 100));
    const r = await refreshMeterAfterQuota('p', { bullswarmDir: h.home, reader });
    assert.equal(reader.calls, 1);
    assert.equal(r.snapshot.seven_day.utilization, 100);
  } finally { h.done(); }
});

test('callers that waited take the hold a failed read left, not a second call', async () => {
  const h = homes();
  try {
    writeFileSync(join(h.home, 'meters', 'p.json'), JSON.stringify(weekly(Date.now() - 20 * 60_000, 20)));
    const fail = Object.assign(new Error('rate limited'), { status: 429, retryAfterMs: 60_000 });
    const reader = countingReader(null, { delayMs: 200, fail });
    const results = await Promise.all(Array.from({ length: 8 }, () => getMeterReading('p', {
      bullswarmDir: h.home, reader, force: true,
    })));
    assert.equal(reader.calls, 1);
    for (const r of results) {
      assert.equal(r.source, 'stale');
      assert.equal(r.meterError, '429');
    }
  } finally { h.done(); }
});

test('a lock left by a dead process is taken over', async () => {
  const h = homes();
  try {
    writeFileSync(join(h.home, 'meters', 'p.fetch.lock'), JSON.stringify({ pid: 2 ** 22 + 12345, at: iso(Date.now()) }));
    const reader = countingReader(weekly(Date.now(), 33));
    const started = Date.now();
    const r = await getMeterReading('p', { bullswarmDir: h.home, reader });
    assert.equal(reader.calls, 1);
    assert.equal(r.source, 'live');
    assert.ok(Date.now() - started < 5_000);
  } finally { h.done(); }
});

test('ten processes reading at once make one provider call', async () => {
  const h = homes();
  try {
    const calls = join(h.root, 'calls.log');
    writeFileSync(join(h.home, 'meters', 'p.json'), JSON.stringify(weekly(Date.now() - 10 * 60_000, 20)));
    const registry = new URL('../src/meters/registry.js', import.meta.url).href;
    const child = `
      import { getMeterReading } from ${JSON.stringify(registry)};
      import { appendFileSync } from 'node:fs';
      const reader = async () => {
        appendFileSync(${JSON.stringify(calls)}, process.pid + '\\n');
        await new Promise((r) => setTimeout(r, 400));
        return ${JSON.stringify(weekly(Date.now(), 24))};
      };
      const r = await getMeterReading('p', { bullswarmDir: ${JSON.stringify(h.home)}, reader, force: true });
      process.stdout.write(JSON.stringify({ source: r.source, used: r.snapshot.seven_day.utilization }));
    `;
    const outs = await Promise.all(Array.from({ length: 10 }, () => new Promise((resolve, reject) => {
      const p = spawn(process.execPath, ['--input-type=module', '-e', child], { stdio: ['ignore', 'pipe', 'inherit'] });
      let out = '';
      p.stdout.on('data', (d) => { out += d; });
      p.on('error', reject);
      p.on('close', (code) => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(`exit ${code}`))));
    })));
    assert.equal(readFileSync(calls, 'utf8').trim().split('\n').length, 1);
    for (const o of outs) assert.deepEqual(o, { source: 'live', used: 24 });
  } finally { h.done(); }
});

test('buildPoolsLive reads only the pools named in `only`', async () => {
  const h = homes();
  try {
    let asked = null;
    const { pools } = await buildPoolsLive(h.home, NOW, {
      packaged: true,
      only: ['grok'],
      getReadings: async (names) => { asked = names; return {}; },
    });
    assert.ok(asked.every((name) => name === 'grok'));
    assert.ok(pools.every((p) => p.name === 'grok'));
  } finally { h.done(); }
});

test('a forced read waits out a 429 hold but goes through a sign-in hold', async () => {
  const h = homes();
  try {
    writeFileSync(join(h.home, 'meters', 'p.json'), JSON.stringify(weekly(Date.now() - 20 * 60_000, 20)));
    const hold = (extra) => writeFileSync(join(h.home, 'meters', 'p.hold.json'), JSON.stringify({
      failed_at: iso(Date.now() - 1000), retry_after_ms: 300_000, ...extra,
    }));
    hold({ reason: '429' });
    const reader = countingReader(weekly(Date.now(), 21));
    const limited = await getMeterReading('p', { bullswarmDir: h.home, reader, force: true });
    assert.equal(reader.calls, 0);
    assert.equal(limited.source, 'stale');
    assert.equal(limited.meterError, '429');
    hold({ reason: '401', sign_in_failed: true });
    const signIn = await getMeterReading('p', { bullswarmDir: h.home, reader, force: true });
    assert.equal(reader.calls, 1);
    assert.equal(signIn.source, 'live');
  } finally { h.done(); }
});

// Seen 2026-12-22 21:21Z on a Claude login: its window reset at 21:20, the sampler
// blanked the 100% and marked the file, and `pools` said `5h=?->100%` and
// ranked the login last, minutes after it had opened again.
test('a 5h window the sampler blanked at its reset is open, not on the old forecast', async () => {
  const h = homes();
  try {
    const at = (minutes) => iso(NOW + minutes * 60_000);
    const week = { utilization: 72, resets_at: iso(NOW + 2 * DAY) };
    writeFileSync(join(h.snaps, 'grok.json'), JSON.stringify({
      pool: 'grok', captured_at: at(-3), state: 'ok', error: null, monthly: null, seven_day: week,
      five_hour: { utilization: null, resets_at: at(-1), window_reset: true, last_utilization: 100, note: 'window reset' },
    }));
    mkdirSync(join(h.home, 'meters', 'history'), { recursive: true });
    writeFileSync(join(h.home, 'meters', 'history', 'grok.jsonl'), [-60, -30, -3].map((m, i) => JSON.stringify({
      captured_at: at(m), five_hour: { utilization: 40 + i * 30, resets_at: at(-1) }, weekly: week, monthly: null,
    })).join('\n') + '\n');
    const reader = countingReader(null);
    const { pools: [pool] } = await withSnapshotDir(h.snaps, () => buildPoolsLive(h.home, NOW, {
      packaged: true,
      only: ['grok'],
      getReadings: async () => ({ grok: await getMeterReading('grok', { bullswarmDir: h.home, reader, nowMs: NOW }) }),
    }));
    attachSpend([pool], { historyDir: join(h.home, 'meters', 'history'), nowMs: NOW });
    assert.equal(reader.calls, 0);
    assert.equal(pool.meterSource, 'snapshot');
    assert.equal(pool.projectedPacingPct, 72, 'the history was read');
    assert.equal(pool.fiveHourUsedPct, 0);
    assert.equal(pool.projectedFiveHourPct, 0);
    assert.equal(pool.fiveHourResetsAt, null);
    assert.equal(pool.usedPct, 72, 'the week is as read');
  } finally { h.done(); }
});

test('a week the sampler blanked at its reset is judged like an own reading of a finished week', async () => {
  const h = homes();
  try {
    const resets = iso(NOW - 60_000);
    const five = { utilization: 4, resets_at: iso(NOW + 3_600_000) };
    const blanked = { utilization: null, resets_at: resets, window_reset: true, last_utilization: 72 };
    const read = async (week) => {
      writeFileSync(join(h.snaps, 'p.json'), JSON.stringify({ captured_at: iso(NOW - 3 * 60_000), five_hour: five, seven_day: week, monthly: null }));
      return withSnapshotDir(h.snaps, () => getMeterReading('p', { bullswarmDir: h.home, reader: () => assert.fail('no provider call'), nowMs: NOW }));
    };
    const own = await read({ utilization: 72, resets_at: resets });
    const marked = await read(blanked);
    assert.equal(marked.pacingWindow, 'weekly');
    assert.deepEqual(marked.pacing, own.pacing);
    assert.deepEqual(marked.windows, own.windows);
    assert.equal(marked.burstGate, own.burstGate);
    // Without the mark, the saved number or a passed reset, nothing is put back.
    for (const week of [
      { ...blanked, window_reset: undefined },
      { ...blanked, last_utilization: null },
      { ...blanked, resets_at: iso(NOW + DAY) },
    ]) assert.equal((await read(week)).pacing, null);
  } finally { h.done(); }
});
