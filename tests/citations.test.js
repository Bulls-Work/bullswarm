// Citations checked (0.42): which strings in an answer are file:line
// citations, and how each resolves against the cwd, the add-dirs and the
// files the worker read. Temp dirs and fake streams only; no worker runs.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkCitations, citationFailureWhy, findCitations } from '../src/workflow/citations.js';
import { readPaths, toolCalls } from '../src/workflow/outside-writes.js';

const lines = (n) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join('\n') + '\n';

function tree() {
  const root = mkdtempSync(join(tmpdir(), 'bs-cite-'));
  const cwd = join(root, 'scratch');
  const repo = join(root, 'other-repo');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(join(repo, 'src', 'lib'), { recursive: true });
  writeFileSync(join(cwd, 'notes.md'), lines(10));
  writeFileSync(join(repo, 'src', 'lib', 'watch.js'), lines(604));
  writeFileSync(join(repo, 'README.md'), lines(3));
  return { root, cwd, repo };
}

const readCall = (path) => ({ tool: 'Read', args: { file_path: path } });

test('findCitations walks every string and keeps path:LINE and path:LINE-LINE only', () => {
  const cites = findCitations({
    summary: 'See src/lib/watch.js:12 and /abs/x/y.ts:3-9; README.md:2.',
    items: [{ where: 'pkg/a.py:40' }, 'bare/path/only.js', 'https://example.com:443/a.js:3', 'at 12:30 we met', 'localhost:3000', 'example.com:8080', '127.0.0.1:80'],
    n: 5,
  });
  assert.deepEqual(cites.map((c) => c.cite), ['src/lib/watch.js:12', '/abs/x/y.ts:3-9', 'README.md:2', 'pkg/a.py:40']);
  assert.deepEqual(cites[1], { cite: '/abs/x/y.ts:3-9', path: '/abs/x/y.ts', start: 3, end: 9 });
});

test('a cite resolves through the cwd, an add-dir, or a file the worker read', () => {
  const { cwd, repo } = tree();
  const value = { a: 'notes.md:10', b: 'src/lib/watch.js:600-604', c: 'README.md:3', d: `${repo}/README.md:1` };
  // add-dir
  const viaDir = checkCitations({ value, dirs: [cwd, repo], calls: [] });
  assert.deepEqual(viaDir, { checked: true, total: 4, resolved: 4, bad: [] });
  // read files: suffix match and bare-name match
  const viaReads = checkCitations({ value, dirs: [cwd], calls: [readCall(join(repo, 'src/lib/watch.js')), readCall(join(repo, 'README.md'))] });
  assert.deepEqual(viaReads, { checked: true, total: 4, resolved: 4, bad: [] });
});

test('a line past the end and a missing file are bad, with the why the owner asked for', () => {
  const { cwd, repo } = tree();
  const value = ['src/lib/watch.js:812', 'gone/nope.js:3', 'src/lib/watch.js:600-700', 'notes.md:1'];
  const record = checkCitations({ value, dirs: [cwd], calls: [readCall(join(repo, 'src/lib/watch.js'))] });
  assert.equal(record.checked, true);
  assert.equal(record.total, 4);
  assert.equal(record.resolved, 1);
  assert.deepEqual(record.bad, [
    { cite: 'src/lib/watch.js:812', why: 'line 812 past the end (604 lines)' },
    { cite: 'gone/nope.js:3', why: 'no such file' },
    { cite: 'src/lib/watch.js:600-700', why: 'line 700 past the end (604 lines)' },
  ]);
  assert.equal(citationFailureWhy(record), 'bad citations: src/lib/watch.js:812 (line 812 past the end (604 lines)); gone/nope.js:3 (no such file); src/lib/watch.js:600-700 (line 700 past the end (604 lines))');
  const many = { ...record, bad: [...record.bad, { cite: 'x.js:1', why: 'no such file' }, { cite: 'y.js:1', why: 'no such file' }] };
  assert.match(citationFailureWhy(many), /\(line 700 past the end \(604 lines\)\) and 2 others$/);
});

test('with no reads recorded an unresolved cite is not checkable, never a failure', () => {
  const { cwd } = tree();
  const record = checkCitations({ value: 'src/lib/watch.js:12 and notes.md:2', dirs: [cwd], calls: [{ tool: 'Bash', args: { command: 'ls' } }] });
  assert.deepEqual(record, { checked: false, total: 2, resolved: 1, bad: [], why: 'no reads recorded' });
  // Rule 1 alone resolving everything still checks.
  assert.deepEqual(checkCitations({ value: 'notes.md:2', dirs: [cwd], calls: [] }), { checked: true, total: 1, resolved: 1, bad: [] });
});

test('no citations: total 0; at most 200 are checked; bad lists at most 10', () => {
  const { cwd } = tree();
  assert.deepEqual(checkCitations({ value: { a: 'no refs here' }, dirs: [cwd], calls: [] }), { checked: true, total: 0, resolved: 0, bad: [] });
  const value = Array.from({ length: 250 }, (_, i) => `src/missing${i}.js:1`);
  const record = checkCitations({ value, dirs: [cwd], calls: [readCall(join(cwd, 'notes.md'))] });
  assert.equal(record.total, 250);
  assert.equal(record.resolved, 0);
  assert.equal(record.bad.length, 10);
  assert.match(citationFailureWhy(record), / and 197 others$/);
});

test('a file over 5 MB is not read and counts as resolved when it exists', () => {
  const { cwd } = tree();
  writeFileSync(join(cwd, 'big.log'), Buffer.alloc(5 * 1024 * 1024 + 1, 0x61));
  assert.deepEqual(checkCitations({ value: 'big.log:999999', dirs: [cwd], calls: [] }), { checked: true, total: 1, resolved: 1, bad: [] });
});

test('toolCalls and readPaths read the worker stream (read and write tools, filePath/file_path/path)', () => {
  const { root, cwd } = tree();
  const stream = join(root, 'stream.jsonl');
  writeFileSync(stream, [
    JSON.stringify({ toolName: 'Read', arguments: { file_path: '/r/a.js' } }),
    JSON.stringify({ toolName: 'read', arguments: { filePath: 'rel/b.ts' } }),
    JSON.stringify({ toolName: 'view', arguments: { path: '/r/c.md' } }),
    JSON.stringify({ toolName: 'Bash', arguments: { command: 'cat /r/d.js' } }),
    '{"toolName": torn',
  ].join('\n'));
  assert.deepEqual(readPaths(toolCalls(stream), cwd), ['/r/a.js', join(cwd, 'rel/b.ts'), '/r/c.md']);
});

test('a cite resolves through folders and files named in the worker shell commands (rg, sed, cat)', () => {
  const { cwd, repo } = tree();
  const shell = (command) => ({ tool: 'Bash', args: { command } });
  // cd into another repo, then a relative cite from there.
  const viaCd = checkCitations({ value: 'see src/lib/watch.js:600', dirs: [cwd], calls: [shell(`cd ${repo} && rg -n retry src`)], baseDir: cwd });
  assert.deepEqual([viaCd.checked, viaCd.resolved, viaCd.bad], [true, 1, []]);
  // an absolute file path in a command, cited by its tail.
  const viaPath = checkCitations({ value: 'lib/watch.js:3', dirs: [cwd], calls: [shell(`sed -n 1,20p ${join(repo, 'src', 'lib', 'watch.js')}`)], baseDir: cwd });
  assert.deepEqual([viaPath.checked, viaPath.resolved, viaPath.bad], [true, 1, []]);
  // shell reads count as reads: a missing file is bad, not "not checkable".
  const missing = checkCitations({ value: 'src/nope.js:1', dirs: [cwd], calls: [shell(`cd ${repo} && ls`)], baseDir: cwd });
  assert.equal(missing.checked, true);
  assert.deepEqual(missing.bad, [{ cite: 'src/nope.js:1', why: 'no such file' }]);
  // past the end through a shell root is still bad.
  const past = checkCitations({ value: 'README.md:9', dirs: [cwd], calls: [shell(`cat ${join(repo, 'README.md')}`)], baseDir: cwd });
  assert.deepEqual(past.bad, [{ cite: 'README.md:9', why: 'line 9 past the end (3 lines)' }]);
});

test('review #153: host:port, schemeless URLs, quoted paths with spaces, drive paths and Grep folders never fail a correct answer', () => {
  const { cwd, repo } = tree();
  const anyRead = [readCall(join(cwd, 'notes.md'))];
  // 1. a bare dotted name that is no file anywhere is a host:port, not a cite.
  const hosts = checkCitations({ value: 'The cache is at redis.svc:6379 and DB at db.primary:5432. Served on api.myhost:8080.', dirs: [cwd], calls: anyRead, baseDir: cwd });
  assert.deepEqual([hosts.checked, hosts.total, hosts.bad], [true, 0, []]);
  // ...but a bare name that is a file is still checked.
  assert.deepEqual(checkCitations({ value: 'notes.md:99', dirs: [cwd], calls: anyRead, baseDir: cwd }).bad, [{ cite: 'notes.md:99', why: 'line 99 past the end (10 lines)' }]);
  // 2. a schemeless URL is not a cite.
  assert.deepEqual(findCitations('See github.com/org/repo/blob/main/src/x.js:3 and raw.githubusercontent.com/o/r/main/a.js:3'), []);
  // 3. a quoted path with a space resolves whole; a drive path is not read as posix.
  mkdirSync(join(cwd, 'file with space'), { recursive: true });
  writeFileSync(join(cwd, 'file with space', 'a.js'), lines(5));
  const spaced = checkCitations({ value: 'see "file with space/a.js:3"', dirs: [cwd], calls: anyRead, baseDir: cwd });
  assert.deepEqual([spaced.resolved, spaced.bad], [1, []]);
  assert.deepEqual(findCitations('C:/repo/src/a.js:3').map((c) => c.cite), []);
  // 4. a folder searched with the Grep tool is a root.
  const grep = checkCitations({ value: 'src/lib/watch.js:600', dirs: [cwd], calls: [{ tool: 'Grep', args: { pattern: 'retry', path: repo } }], baseDir: cwd });
  assert.deepEqual([grep.checked, grep.resolved, grep.bad], [true, 1, []]);
});

test('review #153: a ./ cite to a file read in another repo resolves; a ../ cite is not rewritten', () => {
  const { cwd, repo } = tree();
  const read = [readCall(join(repo, 'src', 'lib', 'watch.js'))];
  const dot = checkCitations({ value: 'see ./src/lib/watch.js:2 and ./lib//watch.js:3', dirs: [cwd], calls: read, baseDir: cwd });
  assert.deepEqual([dot.resolved, dot.bad], [2, []]);
  // a real bad ./ cite is still bad.
  assert.deepEqual(checkCitations({ value: './src/lib/watch.js:900', dirs: [cwd], calls: read, baseDir: cwd }).bad, [{ cite: './src/lib/watch.js:900', why: 'line 900 past the end (604 lines)' }]);
});
