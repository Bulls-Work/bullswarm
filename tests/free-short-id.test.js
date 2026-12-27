import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { freeShortId } from '../src/workflow/free-short-id.js';
import { isShortId } from '../src/workflow/short-id.js';
import { appendRollupIndex, readRollupIndex, rollupIndexPath } from '../src/workflow/rollup.js';

function home(t) {
  const dir = mkdtempSync(join(tmpdir(), 'bs-shortid-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = (id, shortId, { finished = false, state = JSON.stringify({ runId: id, shortId }) } = {}) => {
    const folder = join(dir, 'workflows', id); mkdirSync(folder, { recursive: true });
    if (state !== null) writeFileSync(join(folder, 'state.json'), state);
    if (finished) writeFileSync(join(folder, 'rollup.json'), '{}');
  };
  // Hands out the names in this order, as generateShortId: never one that is known to be taken.
  const inOrder = (...ids) => ({ existing }) => ids.find((id) => !new Set(existing).has(id));
  return { dir, run, inOrder };
}

test('a short name is free only when no run has it: one going, one finished, one whose folder is gone', (t) => {
  const { dir, run, inOrder } = home(t);
  run('wf-a-aaaaaa', 'aaa222');
  run('wf-b-bbbbbb', 'bbb222', { finished: true });
  appendRollupIndex(dir, { runId: 'wf-b-bbbbbb', shortId: 'bbb222' });
  appendRollupIndex(dir, { runId: 'wf-c-cccccc', shortId: 'ccc222' });
  assert.equal(freeShortId(dir, { make: inOrder('aaa222', 'bbb222', 'ccc222', 'ddd222') }), 'ddd222');
});

test('a finished run in the history is not opened, and without a history every folder is', (t) => {
  const { dir, run, inOrder } = home(t);
  run('wf-a-aaaaaa', 'aaa222', { finished: true });
  assert.equal(freeShortId(dir, { make: inOrder('aaa222', 'bbb222') }), 'bbb222', 'no history: the folder says it');
  appendRollupIndex(dir, { runId: 'wf-a-aaaaaa', shortId: 'zzz222' });
  assert.equal(freeShortId(dir, { make: inOrder('aaa222', 'bbb222') }), 'aaa222', 'with its line: the state file is not read');
});

test('a finished run whose history line is lost, torn or written another way still keeps its name', (t) => {
  for (const line of ['', '{"runId":"wf-a-aaaaaa","shortId":"aaa', '{"runId": "wf-a-aaaaaa", "shortId": "aaa222"}\n']) {
    const { dir, run, inOrder } = home(t);
    run('wf-a-aaaaaa', 'aaa222', { finished: true });
    appendRollupIndex(dir, { runId: 'wf-b-bbbbbb', shortId: 'bbb222', goal: 'find "runId":"wf-a-aaaaaa","shortId":"xxx222"' });
    appendFileSync(rollupIndexPath(dir), line);
    assert.equal(freeShortId(dir, { make: inOrder('aaa222', 'bbb222', 'ccc222') }), 'ccc222', line);
  }
});

test('the first run of a home, a run still starting and a torn state do not stop it', (t) => {
  const { dir, run } = home(t);
  assert.ok(isShortId(freeShortId(dir)));
  run('wf-a-aaaaaa', null, { state: null }); run('wf-b-bbbbbb', null, { state: '{"shortId":"bb' });
  assert.ok(isShortId(freeShortId(dir)));
  appendRollupIndex(dir, { runId: 'wf-c-cccccc', shortId: 'ccc222' });
});

test('a run is written again to the history without touching a run that only mentions it', (t) => {
  const { dir } = home(t);
  appendRollupIndex(dir, { runId: 'wf-a-aaaaaa', n: 1 });
  appendRollupIndex(dir, { runId: 'wf-b-bbbbbb', goal: 'read what wf-a-aaaaaa found' });
  assert.deepEqual(appendRollupIndex(dir, { runId: 'wf-a-aaaaaa', n: 2 }), { runId: 'wf-a-aaaaaa', appended: true, replaced: true });
  assert.deepEqual(readRollupIndex(dir), [{ runId: 'wf-b-bbbbbb', goal: 'read what wf-a-aaaaaa found' }, { runId: 'wf-a-aaaaaa', n: 2 }]);
});

test('an id that JSON writes with escapes is found again too', (t) => {
  const { dir } = home(t);
  appendRollupIndex(dir, { runId: 'a"b', n: 1 });
  assert.equal(appendRollupIndex(dir, { runId: 'a"b', n: 2 }).replaced, true);
  assert.deepEqual(readRollupIndex(dir), [{ runId: 'a"b', n: 2 }]);
});
