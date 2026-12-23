// The repository is public: examples, tests and the changelog use made-up
// login and client names (acme, work, kestrel). The real ones that once stood
// here are kept as hashes, so this file does not spell them out again.
import './home-guard.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const REAL_NAMES = new Set([
  '4bf78466d54988d0',
  '52e8e47b38e85458',
  'e8dea487c94b3126',
  'de5d4bc377bf747e',
  '7ad658dab04917ba',
  '01cf9f56a3003b21',
]);
const hash = (word) => createHash('sha256').update(word).digest('hex').slice(0, 16);

test('no tracked file names a real login or client', () => {
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' }).split('\0').filter(Boolean);
  assert.ok(files.length > 100, 'the file list was read');
  const seen = new Map(); // word -> is it a real name
  const found = [];
  for (const file of files) {
    let text;
    try { text = readFileSync(`${ROOT}${file}`, 'utf8'); } catch { continue; } // a deleted file or a link to a folder
    text.split('\n').forEach((line, i) => {
      // Also the words inside camelCase and next to a digit or underscore.
      for (const word of line.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().match(/[a-z0-9]+/g) ?? []) {
        if (!seen.has(word)) seen.set(word, REAL_NAMES.has(hash(word)));
        if (seen.get(word)) found.push(`${file}:${i + 1}`);
      }
    });
  }
  assert.deepEqual(found, [], 'use a made-up name');
});
