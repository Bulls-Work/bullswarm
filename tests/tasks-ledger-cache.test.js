// listTasksCached keeps the finished task ledger between calls while the live
// side keeps listAssignments' per-call liveness, age cap and orphan unlink.

import './home-guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs, {
  existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listTasks, listTasksCached } from '../src/lib/tasks.js';
import { registerAssignment } from '../src/lib/assignments.js';
import { decisionLogArchivePath } from '../src/lib/state.js';

const NOW = Date.parse('2026-11-28T12:00:00.000Z');

function fixtureHome() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'bullswarm-tasks-cache-')));
  mkdirSync(join(home, 'assignments'), { recursive: true });
  mkdirSync(join(home, 'runs'), { recursive: true });
  return home;
}

function writeState(home, decisionLog) {
  writeFileSync(join(home, 'state.json'), `${JSON.stringify({ decisionLog }, null, 2)}\n`);
}

function finishedEntry(over = {}) {
  return {
    kind: 'run', id: 'done-1', lane: 'build', pool: 'echo', model: 'echo-local',
    project: 'bullswarm', startedAt: '2026-11-28T11:40:00.000Z',
    endedAt: '2026-11-28T11:42:00.000Z', ok: true,
    ...over,
  };
}

function spyReadFile() {
  const original = fs.readFileSync;
  const calls = [];
  fs.readFileSync = function spied(path, ...rest) {
    calls.push(String(path));
    return original.call(this, path, ...rest);
  };
  syncBuiltinESMExports();
  return {
    calls,
    restore() {
      fs.readFileSync = original;
      syncBuiltinESMExports();
    },
  };
}

test('an unchanged home reads neither state.json nor the decision-log archive on the second call', () => {
  const home = fixtureHome();
  try {
    const prompt = join(home, 'runs', 'task-one.md');
    writeFileSync(prompt, 'first prompt\n');
    writeState(home, [finishedEntry({ taskFile: prompt })]);
    const archive = decisionLogArchivePath(home);
    writeFileSync(archive, `${JSON.stringify(finishedEntry({
      id: 'archived-1', endedAt: '2026-11-28T10:00:00.000Z', taskFile: null,
    }))}\n`);

    const cache = new Map();
    const first = listTasksCached({ home, cache, now: NOW });
    assert.equal(first.finished.length, 2);

    const spy = spyReadFile();
    let second;
    try { second = listTasksCached({ home, cache, now: NOW }); } finally { spy.restore(); }

    assert.deepEqual(second, first);
    const finishedReads = spy.calls.filter((path) => (
      path === join(home, 'state.json') || path === archive || path === prompt
    ));
    assert.deepEqual(finishedReads, []);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('a dead assignment disappears on the next call and its file is unlinked', () => {
  const home = fixtureHome();
  try {
    writeState(home, []);
    const record = registerAssignment(home, {
      id: 'live-task', pool: 'echo', lane: 'build', source: 'run',
      startedAt: new Date(NOW).toISOString(), workerPid: process.pid,
    });
    const cache = new Map();
    assert.equal(listTasksCached({ home, cache, now: NOW }).inflight.length, 1);

    const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
    const file = join(home, 'assignments', 'live-task.json');
    writeFileSync(file, `${JSON.stringify({ ...record, kernelPid: deadPid, workerPid: deadPid })}\n`);

    const next = listTasksCached({ home, cache, now: NOW });
    assert.deepEqual(next.inflight, []);
    assert.equal(existsSync(file), false);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('a decision appended to state.json appears as finished on the next call', () => {
  const home = fixtureHome();
  try {
    writeState(home, [finishedEntry()]);
    const cache = new Map();
    assert.deepEqual(
      listTasksCached({ home, cache, now: NOW }).finished.map((row) => row.id),
      ['done-1'],
    );

    writeState(home, [
      finishedEntry(),
      finishedEntry({ id: 'done-2', endedAt: '2026-11-28T11:50:00.000Z' }),
    ]);
    assert.deepEqual(
      listTasksCached({ home, cache, now: NOW }).finished.map((row) => row.id),
      ['done-2', 'done-1'],
    );
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('an edited prompt file shows its new text on the next call', () => {
  const home = fixtureHome();
  try {
    const prompt = join(home, 'runs', 'task-edit.md');
    writeFileSync(prompt, 'old prompt\n');
    writeState(home, [finishedEntry({ taskFile: prompt })]);
    const cache = new Map();
    assert.equal(listTasksCached({ home, cache, now: NOW }).finished[0].taskText, 'old prompt');

    writeFileSync(prompt, 'new prompt text, longer than before\n');
    assert.equal(
      listTasksCached({ home, cache, now: NOW }).finished[0].taskText,
      'new prompt text, longer than before',
    );
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('the prompt memo never holds more than 256 entries', () => {
  const home = fixtureHome();
  try {
    const entries = [];
    for (let i = 0; i < 300; i += 1) {
      const file = join(home, 'runs', `task-${i}.md`);
      writeFileSync(file, `prompt ${i}\n`);
      entries.push(finishedEntry({ id: `done-${i}`, taskFile: file }));
    }
    writeState(home, entries);

    const cache = new Map();
    listTasksCached({ home, cache, now: NOW });
    const entry = [...cache.values()].find((value) => value?.prompts instanceof Map);
    assert.ok(entry);
    assert.equal(entry.prompts.size, 256);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('listTasksCached deep-equals listTasks for a home with inflight and finished tasks', () => {
  const home = fixtureHome();
  try {
    const prompt = join(home, 'runs', 'task-live.md');
    writeFileSync(prompt, 'live prompt\n');
    writeState(home, [finishedEntry({ taskFile: prompt })]);
    registerAssignment(home, {
      id: 'live-1', pool: 'echo', lane: 'build', source: 'run', taskFile: prompt,
      startedAt: '2026-11-28T11:50:00.000Z', workerPid: process.pid,
    });

    const cache = new Map();
    const cached = listTasksCached({ home, cache, now: NOW });
    const plain = listTasks({ home, now: NOW });
    assert.deepEqual(cached, plain);
    assert.deepEqual(listTasksCached({ home, cache, now: NOW }), plain);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

// cf review y879ea (28 Nov): the prompt memo keyed on size and mtime only, so
// a same-size rewrite with its old mtime put back (cp -p, rsync -a, touch -r)
// kept the old text. ctime changes on any write, so it joins the key.
test('a prompt rewritten with the same size and its old mtime shows the new text', () => {
  const home = fixtureHome();
  try {
    const prompt = join(home, 'runs', 'task-same-size.md');
    writeFileSync(prompt, 'AAAAAAAAAA\n');
    const fixed = new Date('2026-11-20T00:00:00.000Z');
    fs.utimesSync(prompt, fixed, fixed);
    writeState(home, [finishedEntry({ taskFile: prompt })]);
    const cache = new Map();
    assert.equal(listTasksCached({ home, cache, now: NOW }).finished[0].taskText, 'AAAAAAAAAA');
    writeFileSync(prompt, 'BBBBBBBBBB\n');
    fs.utimesSync(prompt, fixed, fixed);
    assert.equal(listTasksCached({ home, cache, now: NOW }).finished[0].taskText, 'BBBBBBBBBB');
    assert.deepEqual(listTasksCached({ home, cache, now: NOW }), listTasks({ home, now: NOW }));
  } finally { rmSync(home, { recursive: true, force: true }); }
});

// Guard (same review): the archive half of the rebuild condition had no test.
test('a decision appended to the archive shows up as a finished task on the next call', () => {
  const home = fixtureHome();
  try {
    writeState(home, [finishedEntry({ id: 'live-1' })]);
    const archive = decisionLogArchivePath(home);
    fs.mkdirSync(join(archive, '..'), { recursive: true });
    writeFileSync(archive, `${JSON.stringify(finishedEntry({ id: 'arch-1', endedAt: '2026-11-27T01:00:00.000Z' }))}\n`);
    const cache = new Map();
    const before = listTasksCached({ home, cache, now: NOW }).finished.length;
    fs.appendFileSync(archive, `${JSON.stringify(finishedEntry({ id: 'arch-2', endedAt: '2026-11-27T02:00:00.000Z' }))}\n`);
    const after = listTasksCached({ home, cache, now: NOW });
    assert.equal(after.finished.length, before + 1);
    assert.deepEqual(after, listTasks({ home, now: NOW }));
  } finally { rmSync(home, { recursive: true, force: true }); }
});
