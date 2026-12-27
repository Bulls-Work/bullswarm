import './home-guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { scorecard } from '../bench/eval-suite/scorecard.mjs';

const UNTIL = '2026-12-27T02:00:00.000Z';
const AT = '2026-12-26T02:30:00.000Z';

function home(t, runs, rows = []) {
  const dir = mkdtempSync(join(tmpdir(), 'bs-scorecard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  runs.forEach(([status, attempts, at = AT], i) => {
    const run = join(dir, 'workflows', `wf-${i}`);
    mkdirSync(run, { recursive: true });
    writeFileSync(join(run, 'state.json'), JSON.stringify({
      shortId: `r${i}`, intent: { goal: 'x', cwd: `/w/${i}` }, actions: [{ id: 'task' }],
      lifecycle: { status, startedAt: at, finishedAt: status === 'running' ? null : at },
      attempts: attempts.map((s, n) => ({ id: `task-${n}`, actionId: 'task', pool: 'p', status: s, startedAt: at, finishedAt: at })),
    }));
    writeFileSync(join(run, 'events.jsonl'), `${JSON.stringify({ type: 'run.started', at })}\n`);
  });
  writeFileSync(join(dir, 'decision-log-archive.jsonl'), rows.map((row) => `${JSON.stringify({ ts: AT, ...row })}\n`).join(''));
  return dir;
}

test('scorecard: a run that never got a worker is counted apart from work that failed', (t) => {
  const dir = home(t, [
    ['completed', ['completed']], ['completed', ['failed', 'completed']], ['completed', ['completed']],
    ['partial', ['failed']], ['partial', []], ['partial', []], ['interrupted', []], ['cancelled', []],
  ]);
  const all = scorecard({ home: dir, days: 14, until: UNTIL }).runsByKind.all;
  assert.deepEqual([all.runs, all.success, all.failed, all.neverStarted, all.cancelled], [8, 3, 4, 3, 1]);
  assert.equal(all.successRateOnceStarted, 0.75);
  const run = spawnSync(process.execPath, [fileURLToPath(new URL('../bench/eval-suite/scorecard.mjs', import.meta.url)), '--home', dir, '--days', '14', '--until', UNTIL], { encoding: 'utf8' });
  assert.match(run.stdout, /\| all \| 8 \| 3 \| 4 \| 3 \| 75% \| 1 \|/);
  const table = run.stdout.split('\n').filter((line) => /^\| (kind|all) |^\|---/.test(line)).slice(0, 3);
  assert.equal(new Set(table.map((line) => line.split('|').length)).size, 1, 'the table has as many headings as cells');
});

test('scorecard: a run still open is in neither figure; one abandoned before its first worker never got one', (t) => {
  const dir = home(t, [['completed', ['completed']], ['running', []], ['running', [], '2026-12-20T02:00:00.000Z']]);
  const all = scorecard({ home: dir, days: 14, until: UNTIL }).runsByKind.all;
  assert.deepEqual([all.runs, all.open, all.failed, all.neverStarted, all.successRateOnceStarted], [3, 1, 1, 1, 1]);
});

test('scorecard: nothing started gives no rate, and an older scorecard shows none in the trend', (t) => {
  const dir = home(t, [['partial', []]]);
  const card = scorecard({ home: dir, days: 14, until: UNTIL, previous: null });
  assert.equal(card.runsByKind.all.successRateOnceStarted, null);
  const old = structuredClone(card);
  delete old.runsByKind.all.neverStarted;
  delete old.runsByKind.all.successRateOnceStarted;
  const { trend } = scorecard({ home: dir, days: 14, until: UNTIL, previous: old });
  assert.deepEqual(trend.neverStarted, { previous: null, current: 1 });
});

test('scorecard: the router\'s "expiring soon" rule is found behind other notes', (t) => {
  const candidates = [{ pool: 'a', effectiveSurplus: 5 }, { pool: 'b', effectiveSurplus: 20 }];
  const row = (reason) => ({ picked: 'a', ok: true, routing: { candidates, reason } });
  const dir = home(t, [], [
    row('expiring soon: a resets in 3h'),
    row('grok closed (pool cap 0) · at pool cap, sat out: agy 2/2 · expiring soon: a resets in 3h'),
    row('most-behind capable pool with 5h headroom (surplus 5)'),
    row('route: use a · expiring but draining (forecast >= 95%), kept off: c'),
  ]);
  assert.deepEqual(scorecard({ home: dir, days: 14, until: UNTIL }).routing.notMatchedByRule, { 'expiring-soon': 2, '5h-headroom': 1, other: 1 });
});
