// cf review sy927i (obscure): taskText keyed its prompt memo on a stat taken
// before the read, so a prompt file rewritten between that stat and the read
// had its torn text memoized under the old key. The memo now keeps a read
// only when the file's stat after the read matches the stat before it.
// Temp files only; no live meter, no worker CLI.
import './home-guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdtempSync, rmSync, writeFileSync, realpathSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { finishedRow } from '../src/lib/tasks.js';

function tempPrompt(t, body) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'bs-prompt-torn-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'prompt.md');
  writeFileSync(path, body);
  return { dir, path };
}

test('a prompt read while its file is rewritten is shown but not memoized', (t) => {
  const { dir, path } = tempPrompt(t, 'Audit the initech ledger.\n');
  const original = fs.readFileSync;
  fs.readFileSync = function torn(file, ...rest) {
    if (String(file) === path) {
      // A writer rewrites the file while this read is in flight.
      writeFileSync(path, 'Audit the initech ledger and the acme ledger too.\n');
      return 'Audit the ini';
    }
    return original.call(this, file, ...rest);
  };
  syncBuiltinESMExports();
  t.after(() => { fs.readFileSync = original; syncBuiltinESMExports(); });
  const memo = new Map();
  const row = finishedRow({ taskFile: path }, dir, { promptMemo: memo });
  assert.equal(row.taskText, 'Audit the ini', 'this call still shows what it read');
  assert.equal(memo.size, 0, 'the torn read was memoized');
});

test('a prompt read while its file is unchanged is memoized once and served from the memo', (t) => {
  const { dir, path } = tempPrompt(t, 'Audit the initech ledger.\n');
  const memo = new Map();
  assert.equal(finishedRow({ taskFile: path }, dir, { promptMemo: memo }).taskText, 'Audit the initech ledger.');
  assert.equal(memo.size, 1);
  assert.equal(finishedRow({ taskFile: path }, dir, { promptMemo: memo }).taskText, 'Audit the initech ledger.');
  assert.equal(memo.size, 1);
});
