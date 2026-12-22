// The stale score (src/lib/stale.js), read from the real attempt streams in
// the scrubbed fixture home (tests/fixtures/home-351): claude-code, grok and
// codex streams exactly as the dispatcher persisted them. Hand-built records
// only appear where a situation has to be staged (a command left in flight, a
// command repeated), and they copy the shape of a real record from the same
// fixture.

import './home-guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_STALE_THRESHOLDS, actionWrites, attemptStreamPath, createFileChangeClock, createStaleProbe, createStreamFactsReader,
  emptyStreamFacts, foldStreamRecord, lastFileChange, ownedFilesChangedAt, staleScore,
} from '../src/lib/stale.js';
import { EVIDENCE_HEARTBEAT_MS } from '../src/workflow/evidence-runner.js';

// Stream facts for a complete list of records, folded the way the live reader
// folds them one at a time.
function streamFacts(records, thresholds = DEFAULT_STALE_THRESHOLDS) {
  const facts = emptyStreamFacts();
  for (const record of records ?? []) foldStreamRecord(facts, record, thresholds);
  return facts;
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HOME = join(ROOT, 'tests', 'fixtures', 'home-351', 'workflows');

// Every persisted stream in the fixture, with the attempt and action it belongs to.
const STREAMS = [
  ['wf-mu6mv62z-cdcd5d', 'stream-accept-attempt-5.jsonl'],
  ['wf-mu8j2hjn-58b8ec', 'stream-verify-attempt-1.jsonl'],
  ['wf-mu8thu2e-27c504', 'stream-integrate-attempt-1.jsonl'],
  ['wf-mu8thu2e-27c504', 'stream-verify-attempt-1.jsonl'],
  ['wf-mu8ni8o4-f9baaf', 'stream-step-view-attempt-1.jsonl'],
  ['wf-mu8ni8o4-f9baaf', 'stream-step-model-attempt-1.jsonl'],
].map(([run, file]) => {
  const runDir = join(HOME, run);
  const state = JSON.parse(readFileSync(join(runDir, 'state.json'), 'utf8'));
  const task = file.replace(/^stream-/, 'task-').replace(/\.jsonl$/, '.md');
  const attempt = state.attempts.find((entry) => entry.taskFile && basename(entry.taskFile) === task);
  const action = state.program.actions.find((entry) => entry.id === attempt.actionId);
  const records = readFileSync(join(runDir, file), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  return { run, file, path: join(runDir, file), state, attempt, action, records };
});
const stream = (run, file) => STREAMS.find((entry) => entry.run === run && entry.file === file);
const ms = (iso) => Date.parse(iso);
const running = (attempt, extra = {}) => ({ ...attempt, status: 'running', finishedAt: null, lastActivityAt: null, lastEventAt: null, ...extra });

function makeGitRepo(t) {
  const dir = mkdtempSync(join(tmpdir(), 'bs-stale-unrestricted-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync('git', ['init', '--quiet', dir], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Example User']);
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'example@example.invalid']);
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src', 'example.js'), 'export const value = 1;\n');
  execFileSync('git', ['-C', dir, 'add', 'src/example.js']);
  execFileSync('git', ['-C', dir, 'commit', '--quiet', '-m', 'initial']);
  headMovedAt(dir, Date.parse('2026-09-01T00:00:00.000Z'));
  return dir;
}

// HEAD's last move as the stale clock reads it: the mtime of its reflog. The
// fixtures' commits are made now, long after the attempts' made-up start.
function headMovedAt(dir, at) {
  utimesSync(join(dir, '.git', 'logs', 'HEAD'), new Date(at), new Date(at));
}

function unrestrictedWriter(dir, startedAt) {
  const facts = {
    lastEventAt: startedAt + 12 * 60_000,
    open: [{ id: 'command-example', kind: 'bash' }],
    commandAts: [2, 4, 6, 8, 10, 12].map((minute) => startedAt + minute * 60_000),
    lastCommandAt: startedAt + 12 * 60_000,
    lastFileChangeAt: startedAt + 60_000,
    streak: null,
  };
  return {
    probe: createStaleProbe({ state: { intent: { cwd: dir } }, readFacts: () => facts }),
    attempt: {
      id: 'attempt-example', actionId: 'integrate', ordinal: 1, status: 'running',
      startedAt: new Date(startedAt).toISOString(),
    },
    action: { id: 'integrate', lane: 'build', ownedFiles: [] },
    nowMs: startedAt + 40 * 60_000,
  };
}

test('every tool call in the real streams pairs with its completion, whatever the provider shape', () => {
  // claude-code (Bash → tool), grok (tool_call → tool_call_update), codex
  // (item.started → item.completed): a finished attempt has nothing in flight.
  const counts = {};
  for (const entry of STREAMS) {
    const facts = streamFacts(entry.records);
    assert.equal(facts.open.length, 0, `${entry.run}/${entry.file}: ${JSON.stringify(facts.open)}`);
    counts[`${entry.attempt.pool}:${entry.attempt.actionId}`] = facts.commandCount;
  }
  assert.deepEqual(counts, {
    'claude-code:accept': 236,
    'grok:verify': 170,
    'codex:integrate': 20,
    'claude-code:verify': 88,
    'codex:step-view': 17,
    'codex:step-model': 120,
  });
  // A codex file_change and a claude Write are file changes; a verifier that
  // only ran commands has none.
  assert.equal(new Date(streamFacts(stream('wf-mu8ni8o4-f9baaf', 'stream-step-model-attempt-1.jsonl').records).lastFileChangeAt).toISOString(), '2026-09-19T18:38:31.023Z');
  assert.equal(streamFacts(stream('wf-mu8thu2e-27c504', 'stream-verify-attempt-1.jsonl').records).lastFileChangeAt, null);
});

test('quiet time excludes a command in flight and counts once nothing is running', () => {
  const { records, attempt } = stream('wf-mu8thu2e-27c504', 'stream-verify-attempt-1.jsonl');
  // Cut the real claude stream right after a Bash call started, before its result.
  const bashAt = records.findIndex((record) => record.kind === 'Bash' && record.status === 'running');
  const inFlight = streamFacts(records.slice(0, bashAt + 1));
  assert.equal(inFlight.open.length, 1);
  const lastAt = ms(records[bashAt].at);
  const thirtyMinutes = lastAt + 30 * 60_000;
  const busy = staleScore({ attempt: running(attempt), facts: inFlight, nowMs: thirtyMinutes });
  assert.equal(busy.signals.some((signal) => signal.id === 'quiet'), false, 'a long command is not quiet');
  // The same stream a moment later: the result came back and nothing runs.
  const closed = streamFacts(records.slice(0, bashAt + 2));
  assert.equal(closed.open.length, 0);
  const idle = staleScore({ attempt: running(attempt), facts: closed, nowMs: ms(records[bashAt + 1].at) + 12 * 60_000 });
  assert.equal(idle.stale, true);
  assert.deepEqual(idle.reasons, ['quiet 12m with no command running']);
  assert.equal(idle.staleSince, ms(records[bashAt + 1].at) + DEFAULT_STALE_THRESHOLDS.quietSec * 1000);
  // Without an event stream, silence is all there is to go on, and it says so.
  const bytesOnly = staleScore({ attempt: running(attempt, { lastActivityAt: records[bashAt + 1].at }), facts: null, nowMs: ms(records[bashAt + 1].at) + 11 * 60_000 });
  assert.deepEqual(bytesOnly.reasons, ['no output for 11m']);
});

test('evidence heartbeats keep a long silent check from reading as quiet (E18)', () => {
  // The worker's stream ends (its result came back, nothing runs), then the
  // kernel runs a silent check for 11 minutes. The runtime's onEvidence handler
  // sets lastActivityAt at the item's start and on every 30 s heartbeat.
  const { records, attempt } = stream('wf-mu8thu2e-27c504', 'stream-verify-attempt-1.jsonl');
  const bashAt = records.findIndex((record) => record.kind === 'Bash' && record.status === 'running');
  const closed = streamFacts(records.slice(0, bashAt + 2));
  assert.equal(closed.open.length, 0);
  const checkStart = ms(records[bashAt + 1].at);
  const end = checkStart + 11 * 60_000;
  let lastActivityAt = checkStart;
  for (let nowMs = checkStart; nowMs <= end; nowMs += 15_000) {
    // Heartbeats land every EVIDENCE_HEARTBEAT_MS while the item runs.
    const beats = Math.floor((nowMs - checkStart) / EVIDENCE_HEARTBEAT_MS);
    lastActivityAt = checkStart + beats * EVIDENCE_HEARTBEAT_MS;
    const score = staleScore({
      attempt: running(attempt, { lastActivityAt: new Date(lastActivityAt).toISOString() }), facts: closed, nowMs,
    });
    assert.equal(score.signals.some((signal) => signal.id === 'quiet'), false, `quiet at +${(nowMs - checkStart) / 1000}s`);
    assert.equal(score.stale, false);
  }
  // The same 11 minutes without the heartbeats is quiet, and stale on its own.
  const silent = staleScore({ attempt: running(attempt), facts: closed, nowMs: end });
  assert.equal(silent.signals.some((signal) => signal.id === 'quiet'), true);
  assert.equal(silent.stale, true);
});

test('a writer whose checks are running never reads as stale; only a stopped check heartbeat does (E18, F15)', () => {
  // The review probe: a restricted build step whose worker ran 0–10 min (last
  // file change at 4 min, then 6 commands), then 20 min of declared checks
  // with heartbeats. The watcher polls at 30 min.
  const T0 = Date.parse('2026-09-24T10:00:00Z');
  const min = (m) => T0 + m * 60_000;
  const iso = (m) => new Date(min(m)).toISOString();
  const attempt = { status: 'running', startedAt: iso(0), lastActivityAt: iso(29.8), routing: { forecast: { expectedMinutes: 9 } } };
  const facts = { lastEventAt: min(10), open: [], lastFileChangeAt: min(4), commandAts: [5, 6, 7, 8, 9, 9.5].map(min), streak: null, lastCommandAt: min(9.5) };
  const input = { facts, fileChangedAt: min(4), writes: true, nowMs: min(30) };
  // Without the phase fact the worker's signals fire on check time.
  const blind = staleScore({ attempt, ...input });
  assert.equal(blind.stale, true);
  assert.deepEqual(blind.signals.map((signal) => signal.id).sort(), ['no-file-change', 'wall']);

  // The kernel's running-checks note (stamped when the first check starts).
  const checking = { ...attempt, notes: [{ at: iso(10), kind: 'evidence-running', text: 'the worker finished; Bullswarm is running the step\'s checks' }] };
  // Progress during the checks is their heartbeat, the last activity.
  assert.deepEqual(staleScore({ attempt: checking, ...input }), {
    score: 0, stale: false, staleSince: null, signals: [], reasons: [],
    progressAt: min(29.8), progressBy: 'output', progressWindowSec: 600,
  });
  // A worker streak (the same command 3× before it exited) no longer counts.
  const streak = { key: 'bash\u0000npm test', kind: 'bash', summary: 'npm test', count: 3, nthAt: min(9) };
  assert.equal(staleScore({ attempt: checking, ...input, facts: { ...facts, streak } }).score, 0);

  // A kernel whose heartbeat stopped is still quiet, even with a tool call the
  // exited worker left open in its stream.
  const hung = staleScore({
    attempt: { ...checking, lastActivityAt: iso(15) }, ...input,
    facts: { ...facts, open: [{ id: 'call-acme', kind: 'bash', at: min(9.5) }] },
  });
  assert.equal(hung.stale, true);
  assert.deepEqual(hung.signals.map((signal) => signal.id), ['quiet']);
  assert.equal(hung.reasons[0], 'no check heartbeat for 15m');
});

test('replaying the real healthy attempts never reads as stale', () => {
  // Every 15 seconds of each real attempt's life, the score sees exactly the
  // records written by then. None of them was stuck; the 49-minute codex step
  // ran past three times its expected 13 minutes, which alone is not stale.
  const fired = {};
  for (const entry of STREAMS) {
    const start = ms(entry.attempt.startedAt);
    const end = ms(entry.attempt.finishedAt);
    const facts = emptyStreamFacts();
    let index = 0;
    for (let now = start; now <= end; now += 15_000) {
      while (index < entry.records.length && ms(entry.records[index].at) <= now) foldStreamRecord(facts, entry.records[index++]);
      const score = staleScore({ attempt: running(entry.attempt), facts, writes: actionWrites(entry.action), nowMs: now });
      assert.equal(score.stale, false, `${entry.run}/${entry.file} at +${Math.round((now - start) / 60000)}m: ${score.reasons.join('; ')}`);
      for (const signal of score.signals) fired[`${entry.attempt.actionId}:${signal.id}`] = true;
    }
  }
  assert.deepEqual(Object.keys(fired), ['step-model:wall']);
});

test('the same command three times in a row is a repeat; a file change in between is progress', () => {
  const { records, attempt } = stream('wf-mu8ni8o4-f9baaf', 'stream-step-view-attempt-1.jsonl');
  const [started, completed] = [records.find((record) => record.status === 'running'), records.find((record) => record.status === 'completed' && record.kind === 'command_execution')];
  const change = stream('wf-mu8ni8o4-f9baaf', 'stream-step-model-attempt-1.jsonl').records.find((record) => record.kind === 'file_change');
  const t0 = ms(attempt.startedAt);
  const at = (minutes) => new Date(t0 + minutes * 60_000).toISOString();
  const run = (minutes) => [{ ...started, at: at(minutes) }, { ...completed, at: at(minutes + 0.5) }];
  const repeated = streamFacts([...run(1), ...run(2), ...run(3)]);
  assert.equal(repeated.streak.count, 3);
  const score = staleScore({ attempt: running(attempt, { routing: { forecast: { expectedMinutes: 1 } } }), facts: repeated, nowMs: t0 + 4 * 60_000 });
  assert.equal(score.stale, true, 'repeat plus 4m over a 1m expectation');
  // Equal weights, equal firing time: they keep the order they were judged in.
  assert.deepEqual(score.signals.map((signal) => signal.id), ['repeat', 'wall']);
  assert.match(score.reasons.find((reason) => reason.startsWith('same command')), /^same command 3× in a row: sample command for step-view-1 /);
  // The streak's third run is when the score reached two.
  assert.equal(score.staleSince, t0 + 3 * 60_000);
  const edited = streamFacts([...run(1), ...run(2), { ...change, at: at(2.7) }, ...run(3)]);
  assert.equal(edited.streak.count, 1);
});

test('no file change while commands continue counts only for a step that writes', () => {
  const { records, attempt, action } = stream('wf-mu8thu2e-27c504', 'stream-integrate-attempt-1.jsonl');
  assert.equal(actionWrites(action), true);
  const change = records.find((record) => record.kind === 'file_change' && record.status === 'completed');
  const [started, completed] = [records.find((record) => record.status === 'running' && record.kind === 'command_execution'), records.find((record) => record.status === 'completed' && record.kind === 'command_execution')];
  const t0 = ms(attempt.startedAt);
  const at = (minutes) => new Date(t0 + minutes * 60_000).toISOString();
  // A change at minute 1, then a different-looking command every four minutes.
  const facts = streamFacts([
    { ...change, at: at(1) },
    ...[5, 9, 13, 17, 21, 25].flatMap((minute, index) => [
      { ...started, summary: `${started.summary} ${index}`, at: at(minute) },
      { ...completed, summary: `${completed.summary} ${index}`, at: at(minute + 0.5) },
    ]),
  ]);
  const nowMs = t0 + 26 * 60_000;
  const writer = staleScore({ attempt: running(attempt, { routing: { forecast: { expectedMinutes: 8 } } }), facts, writes: true, nowMs });
  assert.deepEqual(writer.reasons, ['no file change in 25m while 6 commands ran', 'running 26m, over 3× the expected 8m']);
  assert.equal(writer.stale, true);
  // The fifth command after the change (minute 21) is when it fired.
  assert.equal(writer.signals.find((signal) => signal.id === 'no-file-change').firedAt, t0 + 21 * 60_000);
  // A verifier reads for as long as it likes.
  const reader = staleScore({ attempt: running(attempt, { routing: { forecast: { expectedMinutes: 8 } } }), facts, writes: false, nowMs });
  assert.deepEqual(reader.signals.map((signal) => signal.id), ['wall']);
  assert.equal(reader.stale, false);
  // An owned file touched on disk at minute 20 is progress the stream did not show.
  const touched = staleScore({ attempt: running(attempt), facts, writes: true, fileChangedAt: t0 + 20 * 60_000, nowMs });
  assert.equal(touched.signals.some((signal) => signal.id === 'no-file-change'), false);

  // Progress, for the watcher's repeated warning: a writer's last file change
  // (stream or disk) with the no-file-change window, a reader's last output
  // with the quiet window.
  assert.deepEqual(
    { progressAt: writer.progressAt, progressBy: writer.progressBy, progressWindowSec: writer.progressWindowSec },
    { progressAt: t0 + 60_000, progressBy: 'file-change', progressWindowSec: 1200 },
  );
  assert.equal(touched.progressAt, t0 + 20 * 60_000);
  assert.deepEqual(
    { progressAt: reader.progressAt, progressBy: reader.progressBy, progressWindowSec: reader.progressWindowSec },
    { progressAt: t0 + 25.5 * 60_000, progressBy: 'output', progressWindowSec: 600 },
  );
});

test('the incremental reader folds appended lines and re-reads the tail segment', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bs-stale-reader-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { records } = stream('wf-mu6mv62z-cdcd5d', 'stream-accept-attempt-5.jsonl');
  const file = join(dir, 'stream-accept-attempt-5.jsonl');
  const lines = records.map((record) => `${JSON.stringify(record)}\n`);
  writeFileSync(file, lines.slice(0, 200).join(''));
  const read = createStreamFactsReader();
  assert.equal(read(file).records, 200);
  // A half-written line is held back until its newline arrives.
  appendFileSync(file, lines.slice(200).join('').slice(0, -10));
  assert.equal(read(file).records, records.length - 1);
  appendFileSync(file, lines.at(-1).slice(-10));
  assert.deepEqual(read(file), streamFacts(records));
  // Over its cap the sink writes head + marker + tail to a `.tail` sibling.
  const bash = records.find((record) => record.kind === 'Bash');
  writeFileSync(`${file}.tail`, `{"truncated":true,"dropped":12}\n${JSON.stringify({ ...bash, at: '2026-09-19T21:00:00.000Z' })}\n`);
  const withTail = read(file);
  assert.equal(withTail.truncated, true);
  assert.equal(withTail.open.length, 1, 'the in-flight set restarts at the marker, then sees the tail command');
  assert.equal(new Date(withTail.lastEventAt).toISOString(), '2026-09-19T21:00:00.000Z');
  // A write that ends inside a multi-byte character is held back whole.
  const wide = join(dir, 'stream-wide-attempt-1.jsonl');
  const line = Buffer.from(`${JSON.stringify({ ...bash, summary: 'grep — “quoted” ✓', at: '2026-09-19T21:00:00.000Z' })}\n`);
  const split = line.indexOf(Buffer.from('—')) + 1;
  writeFileSync(wide, line.subarray(0, split));
  const wideReader = createStreamFactsReader();
  assert.equal(wideReader(wide).records, 0);
  appendFileSync(wide, line.subarray(split));
  assert.equal(wideReader(wide).streak.summary, 'grep — “quoted” ✓');
  assert.equal(read(null), null);
  assert.equal(read(join(dir, 'missing.jsonl')), null);
});

test('workspace evidence reads only the files the step owns', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bs-stale-owned-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src', 'mine.js'), '1');
  writeFileSync(join(dir, 'sibling.js'), '1');
  utimesSync(join(dir, 'src', 'mine.js'), new Date('2026-09-19T10:00:00Z'), new Date('2026-09-19T10:00:00Z'));
  utimesSync(join(dir, 'sibling.js'), new Date('2026-09-19T11:00:00Z'), new Date('2026-09-19T11:00:00Z'));
  assert.equal(ownedFilesChangedAt(dir, ['src/mine.js', 'src/not-yet.js']), Date.parse('2026-09-19T10:00:00Z'));
  assert.equal(ownedFilesChangedAt(dir, []), null);
  assert.equal(ownedFilesChangedAt(null, ['src/mine.js']), null);
});

test('an unrestricted writer sees a re-edit to a file already marked modified', (t) => {
  const dir = makeGitRepo(t);
  const startedAt = Date.parse('2026-09-19T10:00:00.000Z');
  const file = join(dir, 'src', 'example.js');
  const writeAt = (value, at) => {
    writeFileSync(file, value);
    utimesSync(file, new Date(at), new Date(at));
  };
  writeAt('export const value = 2;\n', startedAt - 60_000);
  const before = execFileSync('git', ['-C', dir, 'status', '--porcelain=v1'], { encoding: 'utf8' }).trim();
  assert.match(before, /^M src\/example\.js$/);
  writeAt('export const value = 3;\n', startedAt + 25 * 60_000);
  const after = execFileSync('git', ['-C', dir, 'status', '--porcelain=v1'], { encoding: 'utf8' }).trim();
  assert.equal(after, before, 'the file remains modified while its mtime advances');

  const { probe, attempt, action } = unrestrictedWriter(dir, startedAt);
  const score = probe({ attempt, action, nowMs: startedAt + 26 * 60_000 });
  assert.equal(score.signals.some((signal) => signal.id === 'no-file-change'), false, JSON.stringify(score));
  assert.equal(score.stale, false);
});

test('an unrestricted writer with no changed files still gets the no-file-change signal', (t) => {
  const dir = makeGitRepo(t);
  const startedAt = Date.parse('2026-09-19T10:00:00.000Z');
  const { probe, attempt, action, nowMs } = unrestrictedWriter(dir, startedAt);
  const score = probe({ attempt, action, nowMs });
  assert.equal(score.signals.some((signal) => signal.id === 'no-file-change'), true);
});

test('an unrestricted writer that commits each change: HEAD moving counts as a file change', (t) => {
  // A change written and committed in one shell command leaves git status
  // clean and no edit in the stream; the commit moved HEAD.
  const dir = makeGitRepo(t);
  const startedAt = Date.parse('2026-09-19T10:00:00.000Z');
  writeFileSync(join(dir, 'src', 'example.js'), 'export const value = 2;\n');
  execFileSync('git', ['-C', dir, 'commit', '--quiet', '-am', 'change']);
  assert.equal(execFileSync('git', ['-C', dir, 'status', '--porcelain=v1'], { encoding: 'utf8' }).trim(), '');
  headMovedAt(dir, startedAt + 25 * 60_000);
  const { probe, attempt, action, nowMs } = unrestrictedWriter(dir, startedAt);
  const score = probe({ attempt, action, nowMs });
  assert.equal(score.signals.some((signal) => signal.id === 'no-file-change'), false, JSON.stringify(score));
  assert.equal(score.progressAt, startedAt + 25 * 60_000);
  // The dispatcher's no-progress clock reads the same move.
  const clock = createFileChangeClock({ streamFile: 'stream.jsonl', targetDir: dir, action, startedAtMs: startedAt, readFacts: () => ({ lastFileChangeAt: null }) });
  assert.equal(clock(), startedAt + 25 * 60_000);
});

test('a writer that keeps running commands and changes no file is stale on its own after twice its window', () => {
  const startedAt = Date.parse('2026-09-19T10:00:00.000Z');
  const facts = emptyStreamFacts();
  // A different read every 30 s: never quiet, never a repeat, no edit.
  for (let sec = 30; sec < 59 * 60; sec += 30) {
    for (const status of ['running', 'completed']) foldStreamRecord(facts, { at: new Date(startedAt + sec * 1000).toISOString(), kind: 'Read', status, toolCallId: `r${sec}`, summary: `src/file${sec}.py` });
  }
  const attempt = { status: 'running', startedAt: new Date(startedAt).toISOString() };
  const at = (minutes) => staleScore({ attempt: { ...attempt, lastActivityAt: new Date(startedAt + minutes * 60_000 - 20_000).toISOString() }, facts, writes: true, expectedMinutes: 25, nowMs: startedAt + minutes * 60_000 });
  // 30 minutes: the signal fired at 20 but weighs 1, and wall is not due until 75.
  assert.deepEqual([at(30).score, at(30).stale], [1, false]);
  // 40 minutes (twice the 20-minute window): stale on its own, before the 60-minute stop.
  const forty = at(40);
  assert.deepEqual([forty.score, forty.stale, forty.staleSince], [2, true, startedAt + 40 * 60_000]);
  assert.deepEqual(forty.signals.map((signal) => [signal.id, signal.weight]), [['no-file-change', 2]]);
  // With wall also firing (expected 10 minutes, wall at 30), staleSince is when the two met.
  const both = staleScore({ attempt: { ...attempt, lastActivityAt: new Date(startedAt + 45 * 60_000).toISOString() }, facts, writes: true, expectedMinutes: 10, nowMs: startedAt + 45 * 60_000 });
  assert.deepEqual([both.score, both.staleSince], [3, startedAt + 30 * 60_000]);
});

test('an unrestricted writer in a non-git directory reads the folder\'s own files, else the stream', (t) => {
  // Outside git there is no changed-file list: a file a shell command wrote
  // (no edit tool in the stream) still counts, read from the folder itself.
  const dir = mkdtempSync(join(tmpdir(), 'bs-stale-unrestricted-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const startedAt = Date.parse('2026-09-19T10:00:00.000Z');
  const file = join(dir, 'example.js');
  writeFileSync(file, 'export const value = 2;\n');
  utimesSync(file, new Date(startedAt + 25 * 60_000), new Date(startedAt + 25 * 60_000));
  const { probe, attempt, action } = unrestrictedWriter(dir, startedAt);
  const score = probe({ attempt, action, nowMs: startedAt + 40 * 60_000 });
  assert.equal(score.signals.some((signal) => signal.id === 'no-file-change'), false, JSON.stringify(score));
  // A file older than the attempt is not its change: the stream's last edit (+1m) decides.
  utimesSync(file, new Date(startedAt - 60_000), new Date(startedAt - 60_000));
  const fresh = unrestrictedWriter(dir, startedAt).probe;
  const old = fresh({ attempt, action, nowMs: startedAt + 40 * 60_000 });
  assert.equal(old.signals.some((signal) => signal.id === 'no-file-change'), true);
});

test('the probe finds a running attempt\'s stream beside its task file', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'bs-stale-probe-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const entry = stream('wf-mu8thu2e-27c504', 'stream-verify-attempt-1.jsonl');
  const runDir = join(root, entry.run);
  mkdirSync(runDir);
  writeFileSync(join(runDir, entry.file), readFileSync(entry.path));
  const attempt = running(entry.attempt, { taskFile: join(runDir, 'task-verify-attempt-1.md'), streamFile: undefined });
  assert.equal(attemptStreamPath(attempt), join(runDir, entry.file));
  const probe = createStaleProbe({ runDir, state: entry.state });
  const last = ms(entry.records.at(-1).at);
  assert.equal(probe({ attempt, action: entry.action, nowMs: last + 60_000 }).stale, false);
  const later = probe({ attempt, action: entry.action, nowMs: last + 15 * 60_000 });
  assert.equal(later.stale, true);
  // 20.5 real minutes plus 15 quiet ones is still under 3× its expected 13.5.
  assert.equal(entry.attempt.routing.forecast.expectedMinutes, 13.53);
  assert.deepEqual(later.reasons, ['quiet 15m with no command running']);
  // Finished attempts are never scored.
  assert.equal(probe({ attempt: entry.attempt, action: entry.action, nowMs: last + 15 * 60_000 }).score, 0);
});

test('a writing step with an ignored deliverable path that was just written has no no-file-change signal', (t) => {
  const dir = makeGitRepo(t);
  writeFileSync(join(dir, '.gitignore'), 'out/\n');
  execFileSync('git', ['-C', dir, 'add', '.gitignore']);
  execFileSync('git', ['-C', dir, 'commit', '--quiet', '-m', 'ignore out']);
  headMovedAt(dir, Date.parse('2026-09-01T00:00:00.000Z'));
  mkdirSync(join(dir, 'out'));
  const summary = join(dir, 'out', 'summary.json');
  writeFileSync(summary, '{"jsFiles":1}\n');
  const startedAt = Date.parse('2026-09-19T10:00:00.000Z');
  const facts = {
    lastEventAt: startedAt + 12 * 60_000,
    open: [{ id: 'command-example', kind: 'bash' }],
    commandAts: [2, 4, 6, 8, 10, 12].map((minute) => startedAt + minute * 60_000),
    lastCommandAt: startedAt + 12 * 60_000,
    lastFileChangeAt: startedAt + 60_000,
    streak: null,
  };
  const action = {
    id: 'summary', lane: 'build', ownedFiles: [],
    deliverable: { type: 'data', paths: ['out/summary.json'] },
  };
  const attempt = {
    id: 'summary-1', actionId: 'summary', ordinal: 1, status: 'running',
    startedAt: new Date(startedAt).toISOString(),
  };
  const nowMs = startedAt + 40 * 60_000;
  utimesSync(summary, new Date(startedAt + 25 * 60_000), new Date(startedAt + 25 * 60_000));
  const recent = createStaleProbe({ state: { intent: { cwd: dir } }, readFacts: () => facts });
  const recentScore = recent({ attempt, action, nowMs });
  assert.equal(recentScore.signals.some((signal) => signal.id === 'no-file-change'), false, JSON.stringify(recentScore));
  utimesSync(summary, new Date(startedAt - 60_000), new Date(startedAt - 60_000));
  const stale = createStaleProbe({ state: { intent: { cwd: dir } }, readFacts: () => facts });
  const staleScoreResult = stale({ attempt, action, nowMs });
  assert.equal(staleScoreResult.signals.some((signal) => signal.id === 'no-file-change'), true);
});

test('a failed edit is not a file change: the clock, the repeat streak and the facts stay put; an edit in flight or finished well counts', () => {
  const t0 = Date.parse('2026-10-14T10:00:00.000Z');
  const rec = (minutes, extra) => ({ at: new Date(t0 + minutes * 60_000).toISOString(), ...extra });
  const bash = (minutes, id) => [rec(minutes, { kind: 'Bash', status: 'running', toolCallId: id, summary: 'ls' }), rec(minutes + 0.1, { kind: 'tool', status: 'completed', toolCallId: id })];
  // Claude Code: the Edit call opens as running, its result is a generic tool record.
  const open = (minutes, id) => rec(minutes, { kind: 'Edit', status: 'running', toolCallId: id, summary: 'a.txt' });
  const result = (minutes, id, status) => rec(minutes, { kind: 'tool', status, toolCallId: id });
  const stuck = streamFacts([...bash(1, 'b1'), ...bash(2, 'b2'), open(3, 'e1'), result(3.1, 'e1', 'failed'), ...bash(4, 'b3'), open(5, 'e2'), result(5.1, 'e2', 'failed')]);
  assert.equal(lastFileChange(stuck), null, 'two failed edits changed no file');
  assert.equal(stuck.lastFileChangeAt, null);
  assert.equal(stuck.streak.count, 3, 'the same Bash three times, with two failed edits between, is still a repeat');
  // In flight: the outcome is not known yet, so it counts from its start.
  assert.equal(lastFileChange(streamFacts([open(6, 'e3')])), t0 + 6 * 60_000);
  // Finished well: counts from the call's start, and breaks the streak.
  const done = streamFacts([...bash(1, 'b1'), open(6, 'e3'), result(6.1, 'e3', 'completed')]);
  assert.equal(lastFileChange(done), t0 + 6 * 60_000);
  assert.equal(done.lastFileChangeAt, t0 + 6 * 60_000);
  assert.equal(done.streak, null);
  // Grok keeps the edit's own kind on its result: failed does not count, completed does.
  assert.equal(lastFileChange(streamFacts([rec(1, { kind: 'search_replace', status: 'running', toolCallId: 'g1', summary: 'a.txt' }), rec(1.1, { kind: 'search_replace', status: 'failed', toolCallId: 'g1' })])), null);
  assert.equal(lastFileChange(streamFacts([rec(1, { kind: 'write', status: 'completed', toolCallId: 'g2', summary: 'a.txt' })])), t0 + 60_000);
  // An edit open when events were dropped may have finished in the gap: it counts.
  const gap = streamFacts([open(7, 'e4'), { truncated: true }]);
  assert.equal(lastFileChange(gap), t0 + 7 * 60_000);
  // The stale score reads the same: a writer retrying failed edits is flagged, as one reading is.
  const attempt = { id: 'build-1', actionId: 'build', status: 'running', startedAt: new Date(t0).toISOString(), pool: 'claude-code', routing: { forecast: { expectedMinutes: 60 } } };
  const retrying = [];
  for (let m = 1; m <= 25; m += 1) retrying.push(...bash(m, `b${m}`), open(m + 0.2, `f${m}`), result(m + 0.3, `f${m}`, 'failed'));
  const score = staleScore({ attempt, facts: streamFacts(retrying), writes: actionWrites({ id: 'build', lane: 'build' }), nowMs: t0 + 26 * 60_000 });
  assert.equal(score.signals.some((signal) => signal.id === 'no-file-change'), true, JSON.stringify(score.signals.map((signal) => signal.id)));
});
