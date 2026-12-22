// A dispatch and a pick preview read the archived decision log as lean rows
// (state.js leanRow): no usage, no forecast, no routing candidates. A waiting
// `bullswarm run` held 200-320 MB of full rows for as long as it lived.

import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import v8 from 'node:v8';
import vm from 'node:vm';

import {
  DECISION_LOG_ARCHIVE, decisionLogArchivePath, loadState, migratePoolNameHome, readArchivedDecisionLog,
  readDecisionLog, readLeanDecisionLog, resolveDecisionLog, resolveLeanDecisionLog, saveState, updateState,
  writeArchivedDecisionLog,
} from '../src/lib/state.js';
import { attachSpend, expectedMinutesFor, poolWindows } from '../src/lib/spend.js';
import { rungRecord } from '../src/lib/strategy.js';
import { attachForecast } from '../src/lib/forecast.js';
import { attemptSilenceTimeoutSec } from '../src/workflow/dispatch-silence.js';
import { previewStepPick } from '../src/workflow/pick-preview.js';
import { dispatchV2Action } from '../src/workflow/v2-dispatch.js';

const REPO = new URL('..', import.meta.url).pathname;
const HOUR = 3_600_000;
const T0 = Date.parse('2026-12-01T00:00:00.000Z');
const NOW = T0 + 200 * HOUR;
const iso = (ms) => new Date(ms).toISOString();

const heavy = (i) => ({
  usage: { tokens: { totalKnown: 1000 + i }, probe: 'archived-row' },
  forecast: { inflight: i },
});
// Every shape a writer has used, by turns: what the V2 dispatcher writes, then
// older rows that keep the pool, lane, effort or times under another name.
const SHAPES = [
  (i) => ({ ts: iso(T0 + i * HOUR), lane: 'build', picked: 'glm', ok: i % 3 !== 0, why: 'ok', wallSec: 300 + i * 20, failureKind: null, routing: { lane: 'build', effort: 'high', reason: 'r', candidates: [{ pool: 'glm' }] } }),
  (i) => ({ ts: iso(T0 + i * HOUR), pool: 'glm', ok: true, wallSec: 400 + i, routing: { lane: 'build', effortTier: 'high', candidates: [] } }),
  (i) => ({ startedAt: iso(T0 + i * HOUR), finishedAt: iso(T0 + i * HOUR + 700_000), poolName: 'luna', lane: 'analyze', effortTier: 'low', ok: true }),
  (i) => ({ startedAt: iso(T0 + i * HOUR), durationMs: 500_000 + i, pool: 'luna', lane: 'analyze', effort: 'low', ok: false, falseFailure: 'outside-cwd' }),
  (i) => ({ ts: iso(T0 + i * HOUR), picked: 'luna', lane: 'analyze', wallSec: 9_000, ok: false, failureKind: 'stalled', stalled: true, routing: { effort: 'low' } }),
  (i) => ({ ts: iso(T0 + i * HOUR), picked: 'glm', lane: 'build', wallSec: 10, ok: false, why: 'workflow cancellation requested', routing: { effort: 'high' } }),
  (i) => ({ ts: iso(T0 + i * HOUR), picked: 'glm', wallSec: 60, ok: true, routing: 'high' }),
];
const row = (i) => ({ ...SHAPES[i % SHAPES.length](i), ...heavy(i) });
const rows = (n, from = 0) => Array.from({ length: n }, (_, i) => row(from + i));
const body = (list) => list.map((item) => `${JSON.stringify(item)}\n`).join('');

function tempHome(t, archived = rows(140), live = rows(5, 140)) {
  const home = mkdtempSync(join(tmpdir(), 'bs-lean-log-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(decisionLogArchivePath(home), body(archived));
  writeFileSync(join(home, 'state.json'), JSON.stringify({ pools: {}, decisionLog: live, config: { depthLimit: 2, testFixturesMigrated: true } }));
  return home;
}
const leanArchived = (home) => readLeanDecisionLog(home, { decisionLog: [] });
const isLean = (item) => !('usage' in item) && !('forecast' in item) && !item.routing?.candidates;

test('lean and full rows give the same windows, expected minutes, rung records, silence limits and spend', (t) => {
  const home = tempHome(t);
  const state = loadState(home);
  // Untagged copies: poolWindows caches by file identity, so tagged logs would share one answer.
  const lean = [...readLeanDecisionLog(home, state)];
  const full = [...readDecisionLog(home, state)];
  assert.equal(full.length, 145);
  assert.ok(lean.slice(0, 140).every(isLean));

  const windows = poolWindows(full);
  assert.deepEqual([...windows.keys()].sort(), ['glm', 'luna']);
  assert.deepEqual(poolWindows(lean), windows);
  let measured = 0;
  for (const lane of ['build', 'analyze', 'chore', null]) {
    for (const effort of ['high', 'low', 'medium', null]) {
      const expected = expectedMinutesFor({ lane, effort }, { decisionLog: full });
      assert.deepEqual(expectedMinutesFor({ lane, effort }, { decisionLog: lean }), expected, `${lane}/${effort}`);
      if (expected.source === 'history') measured += 1;
    }
  }
  assert.ok(measured >= 2, 'the fixture measures both lanes');
  for (const pool of ['glm', 'luna', 'none']) {
    for (const tier of ['high', 'low', null]) {
      assert.deepEqual(rungRecord(lean, pool, tier), rungRecord(full, pool, tier), `${pool}/${tier}`);
      assert.equal(
        attemptSilenceTimeoutSec({ name: pool, free: true }, tier, lean, 3600),
        attemptSilenceTimeoutSec({ name: pool, free: true }, tier, full, 3600),
      );
    }
  }
  assert.equal(rungRecord(lean, 'glm', 'high').dispatches, 62, 'rows with the effort under routing are counted');

  const history = Array.from({ length: 20 }, (_, k) => ({
    capturedAtMs: T0 + k * 7 * HOUR, weekly: { utilization: k * 4, resets_at: iso(T0 + 160 * HOUR) },
  }));
  const spend = (decisionLog) => attachSpend(
    ['glm', 'luna'].map((name) => ({ name, inflight: { count: 1, records: [{ pool: name, startedAt: iso(NOW - HOUR), expectedMinutes: 90 }] } })),
    { history, decisionLog, nowMs: NOW },
  );
  assert.deepEqual(spend(lean), spend(full));
  assert.ok(spend(full).every((pool) => pool.spend.weekly.ratePerMinute > 0), 'the rates are measured');
});

test('full readers still see usage and routing, whichever reader came first', (t) => {
  for (const order of ['lean first', 'full first']) {
    const home = tempHome(t);
    if (order === 'full first') readArchivedDecisionLog(home);
    assert.ok(leanArchived(home).every(isLean), order);
    assert.deepEqual(readArchivedDecisionLog(home), rows(140), order);
    assert.deepEqual(readDecisionLog(home), rows(145), order);
    assert.deepEqual(resolveDecisionLog(loadState(home).decisionLog), rows(145), order);
    assert.ok(leanArchived(home).every(isLean), order);
    assert.ok(resolveLeanDecisionLog(undefined, home).every(isLean), order);
  }
});

test('a lean row is never written back, nor is a copy of one', (t) => {
  const home = tempHome(t);
  const archive = readFileSync(decisionLogArchivePath(home), 'utf8');
  const state = readFileSync(join(home, 'state.json'), 'utf8');
  const [lean] = leanArchived(home);
  for (const item of [lean, { ...lean, ok: true }]) {
    assert.throws(() => writeArchivedDecisionLog(home, [row(0), item]), /lean decision-log row/);
    assert.throws(() => saveState(home, { decisionLog: [item] }), /lean decision-log row/);
    assert.throws(() => updateState(home, (fresh) => { fresh.decisionLog.push(item); }), /lean decision-log row/);
    // One that would rotate into the archive.
    assert.throws(() => updateState(home, (fresh) => { fresh.decisionLog.unshift(item); fresh.decisionLog.push(...rows(250)); }), /lean decision-log row/);
    // One that would stay in state.json while older rows rotate out.
    assert.throws(() => updateState(home, (fresh) => { fresh.decisionLog.push(...rows(250), item); }), /lean decision-log row/);
  }
  assert.throws(() => structuredClone(lean), /could not be cloned/);
  assert.equal(readFileSync(decisionLogArchivePath(home), 'utf8'), archive);
  assert.equal(readFileSync(join(home, 'state.json'), 'utf8'), state);
});

test('a line and a multi-byte character cut between two pieces are read whole', (t) => {
  // One line longer than two pieces, all three-byte characters: of any two
  // piece ends inside it, at least one falls inside a character.
  const list = [...rows(3), { ...row(3), why: '界'.repeat(1_200_000) }, ...rows(3, 4)];
  const home = tempHome(t, list);
  const bytes = readFileSync(decisionLogArchivePath(home));
  const ends = [];
  const realRead = fs.readSync;
  fs.readSync = (...args) => { const n = realRead(...args); if (typeof args[4] === 'number') ends.push(args[4] + n); return n; };
  syncBuiltinESMExports();
  let lean;
  let full;
  try {
    lean = leanArchived(home);
    full = readArchivedDecisionLog(home);
  } finally { fs.readSync = realRead; syncBuiltinESMExports(); }
  assert.ok(ends.some((end) => end < bytes.length && (bytes[end] & 0xc0) === 0x80), 'a piece ended inside a character');
  assert.deepEqual(full, list);
  assert.equal(lean.length, 7);
  assert.equal(lean[3].why, list[3].why);
});

test('CRLF, a broken line, blank lines, no last newline, an empty and a missing file read as before', (t) => {
  const home = tempHome(t);
  const path = decisionLogArchivePath(home);
  const [a, b, c] = rows(3).map((item) => JSON.stringify(item));
  const at = (item) => item?.ts ?? item?.startedAt ?? item;
  const picked = () => [readArchivedDecisionLog(home), leanArchived(home)].map((list) => list.map(at));
  const cases = [
    [`${a}\r\n${b}\r\n`, 2], [`${a}\n{"broken": \n\n  \n${b}\n`, 2], [`${a}\n${b}\n${c}`, 3],
    [`${a}\n${b.slice(0, 40)}`, 1], ['null\n', 1], ['\n', 0], ['', 0],
  ];
  for (const [text, count] of cases) {
    writeFileSync(`${path}.tmp`, text);
    renameSync(`${path}.tmp`, path);
    const old = text.split('\n').flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
    const [full, lean] = picked();
    assert.equal(old.length, count);
    assert.deepEqual(full, old.map(at), JSON.stringify(text.slice(-20)));
    assert.deepEqual(lean, full);
  }
  rmSync(path);
  assert.deepEqual(picked(), [[], []]);
  assert.equal(leanArchived(home)[DECISION_LOG_ARCHIVE], undefined);
});

test('an append reads only the new lines and a rotation reads the file again, for each kind of row', (t) => {
  const home = tempHome(t, rows(20));
  const path = decisionLogArchivePath(home);
  const lean = leanArchived(home);
  const full = readArchivedDecisionLog(home);
  assert.deepEqual({ ...lean[DECISION_LOG_ARCHIVE], archived: undefined }, { ...full[DECISION_LOG_ARCHIVE], archived: undefined });
  assert.equal(lean[DECISION_LOG_ARCHIVE].archived, 20);
  assert.equal(lean[DECISION_LOG_ARCHIVE].appendedFrom, null);

  // One whole line and the start of the next.
  const next = JSON.stringify(row(21));
  appendFileSync(path, `${JSON.stringify(row(20))}\n${next.slice(0, 30)}`);
  const grown = leanArchived(home);
  assert.equal(grown.length, 21);
  assert.equal(grown[0], lean[0], 'the rows already read are kept');
  assert.equal(grown[DECISION_LOG_ARCHIVE].appendedFrom, 20);
  assert.equal(grown[DECISION_LOG_ARCHIVE].fullKey, lean[DECISION_LOG_ARCHIVE].fullKey);
  appendFileSync(path, `${next.slice(30)}\n`);
  assert.equal(leanArchived(home).length, 22);
  // The full rows catch up from their own place, two lines behind.
  const fullGrown = readArchivedDecisionLog(home);
  assert.deepEqual(fullGrown, rows(22));
  assert.equal(fullGrown[0], full[0]);
  assert.equal(fullGrown[DECISION_LOG_ARCHIVE].appendedFrom, 20);
  assert.ok(leanArchived(home).every(isLean));

  // A rotation (Bullswarm's own rewrite), then a longer rewrite in place.
  writeArchivedDecisionLog(home, rows(4, 50));
  assert.deepEqual(leanArchived(home).map((item) => item.usage ?? null), [null, null, null, null]);
  assert.equal(leanArchived(home)[DECISION_LOG_ARCHIVE].appendedFrom, null);
  writeFileSync(path, body(rows(9, 70).map((item) => ({ ...item, why: 'rewritten in place' }))));
  assert.equal(leanArchived(home).length, 9);
  assert.equal(readArchivedDecisionLog(home).length, 9);
});

// --- the memory guard ----------------------------------------------------------

/**
 * Runs `work` and returns how many archived rows it parsed and how many of
 * their heavy parts can still be reached afterwards. Every `usage` and every
 * candidate list that JSON.parse makes from an archived row is watched through
 * a WeakRef, so it does not matter who holds one: a cache, a closure, a pool.
 */
async function heldAfter(work) {
  v8.setFlagsFromString('--expose-gc');
  const gc = vm.runInNewContext('gc');
  const realParse = JSON.parse;
  const refs = [];
  JSON.parse = (...args) => {
    const value = realParse(...args);
    if (value?.usage?.probe === 'archived-row') {
      refs.push(new WeakRef(value.usage));
      if (value.routing?.candidates) refs.push(new WeakRef(value.routing.candidates));
    }
    return value;
  };
  let kept;
  try { kept = await work(); } finally { JSON.parse = realParse; }
  for (let i = 0; i < 3; i += 1) { await new Promise((resolve) => { setImmediate(resolve); }); gc(); }
  return { parsed: refs.length, held: refs.filter((ref) => ref.deref() !== undefined).length, kept };
}

function addEcho(home) {
  mkdirSync(join(home, 'connectors'), { recursive: true });
  for (const [from, to] of [['connector.json', 'echo.json'], ['echo-worker.mjs', 'echo-worker.mjs']]) {
    writeFileSync(join(home, 'connectors', to), readFileSync(join(REPO, 'src/providers/echo', from)));
  }
}

test('memory guard: the probe sees the full rows a full reader keeps', async (t) => {
  const home = tempHome(t);
  const { parsed, held } = await heldAfter(() => { readDecisionLog(home); });
  assert.ok(parsed >= 140);
  assert.equal(held, parsed);
});

test('memory guard: nothing on the dispatch or preview path keeps usage or candidates of an archived row', async (t) => {
  const saved = Object.fromEntries(['BULLSWARM_HOME', 'BULLSWARM_NO_PACKAGED_PROVIDERS', 'BULLSWARM_DISABLE_CLAUDE_PROFILES'].map((key) => [key, process.env[key]]));
  t.after(() => { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  const pool = {
    name: 'glm', free: true, enabled: true, lanes: ['build', 'analyze', 'chore'],
    capabilities: ['strong-analysis', 'code-reading', 'file-editing'], spawn: { cmd: ['none', '{taskFile}'] }, model: 'glm/model',
  };
  const action = { id: 'work', role: 'produce', lane: 'build', effort: 'high' };
  const paths = {
    // `bullswarm pools` and `place` (livePools in cli.js).
    pools: async (home) => {
      addEcho(home);
      Object.assign(process.env, { BULLSWARM_HOME: home, BULLSWARM_NO_PACKAGED_PROVIDERS: '1', BULLSWARM_DISABLE_CLAUDE_PROFILES: '1' });
      const { liveDocForCache } = await import('../src/cli.js');
      const doc = await liveDocForCache('pools');
      assert.deepEqual(doc.pools.map((item) => item.name), ['echo']);
      return doc;
    },
    forecast: (home) => attachForecast([{ ...pool }], home, { now: NOW }),
    preview: async (home) => {
      const preview = await previewStepPick({ action, pools: [pool], bullswarmDir: home, coreState: loadState(home), targetDir: home, now: NOW });
      assert.equal(preview.ok, true, preview.why);
      return preview;
    },
    // The worker is a stub that asks what is held while it "runs".
    dispatch: async (home) => {
      const result = await dispatchV2Action({
        action, taskText: 'Do it.', targetDir: home, pools: [pool], bullswarmDir: home, maxMechanicalRetries: 0,
        paths: { taskFile: join(home, 'task.md'), outFile: join(home, 'out.md') },
        dependencies: { watchOnce: async () => ({ ok: true, why: 'ok', meta: { exitCode: 0, wallSec: 1 } }) },
      });
      assert.equal(result.attempts.length, 1, result.verdict?.why);
      return result;
    },
  };
  for (const [name, work] of Object.entries(paths)) {
    const home = tempHome(t);
    const { parsed, held } = await heldAfter(() => work(home));
    assert.ok(parsed >= 140, `${name} read the archive (${parsed})`);
    assert.equal(held, 0, `${name} still holds ${held} of ${parsed} heavy parts of archived rows`);
  }
});

test('the pool rename looks at every field of an archived row and keeps none of them', async (t) => {
  // A live pre-rename copy is checked on every state load, not once per home.
  const home = tempHome(t);
  mkdirSync(join(home, 'connectors'));
  writeFileSync(join(home, 'connectors', 'opencode2.json'), JSON.stringify({ name: 'opencode2' }));
  const { parsed, held } = await heldAfter(() => { loadState(home); });
  assert.ok(parsed >= 140);
  assert.equal(held, 0);

  // Only a field that a lean row drops names the old pool.
  const old = tempHome(t, [...rows(2), { ...row(0), routing: { effort: 'high', candidates: [{ pool: 'opencode2' }] } }]);
  assert.equal(migratePoolNameHome(old), true);
  const [, , moved] = readArchivedDecisionLog(old);
  assert.equal(moved.routing.candidates[0].pool, 'opencode');
  assert.deepEqual(moved.usage, heavy(0).usage);
  assert.ok(existsSync(join(old, '.migrations.json')));
});
