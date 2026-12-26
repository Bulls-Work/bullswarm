// Citations checked (0.42): which strings in an answer are file:line
// citations, and how each resolves against the cwd, the add-dirs and the
// files the worker read. Temp dirs and fake streams only; no worker runs.

import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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

test('review #153: a ./ cite to a file read in another repo resolves', () => {
  const { cwd, repo } = tree();
  const read = [readCall(join(repo, 'src', 'lib', 'watch.js'))];
  const dot = checkCitations({ value: 'see ./src/lib/watch.js:2 and ./lib/watch.js:3', dirs: [cwd], calls: read, baseDir: cwd });
  assert.deepEqual([dot.resolved, dot.bad], [2, []]);
  // a real bad ./ cite is still bad.
  assert.deepEqual(checkCitations({ value: './src/lib/watch.js:900', dirs: [cwd], calls: read, baseDir: cwd }).bad, [{ cite: './src/lib/watch.js:900', why: 'line 900 past the end (604 lines)' }]);
});

// Bug fix 1219: 76 of 137 rejected cites in a week named a real tracked file
// by a shortened path, in a file the worker never opened.
function gitTree(files, untracked = {}) {
  const root = mkdtempSync(join(tmpdir(), 'bs-cite-git-'));
  for (const [path, n] of Object.entries({ ...files, ...untracked })) {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), lines(n));
  }
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { stdio: 'ignore' });
  git('init', '-q');
  git('add', '--', ...Object.keys(files));
  return root;
}
const someRead = (root) => [readCall(join(root, 'README.md'))];

test('1219: a shortened path to exactly one tracked file resolves, with no read of that file', () => {
  const repo = gitTree({ 'README.md': 3, 'src/apps/web/server/routes/documents.ts': 40 });
  const record = checkCitations({ value: 'see routes/documents.ts:12-40', dirs: [repo], calls: someRead(repo), baseDir: repo });
  assert.deepEqual(record, { checked: true, total: 1, resolved: 1, bad: [] });
  // a dir inside the work tree lists its own tracked files.
  const sub = checkCitations({ value: 'server/routes/documents.ts:1', dirs: [join(repo, 'src', 'apps')], calls: someRead(repo) });
  assert.deepEqual([sub.resolved, sub.bad], [1, []]);
  // the same file reached through two dirs counts once.
  const twice = checkCitations({ value: 'routes/documents.ts:2', dirs: [repo, join(repo, 'src')], calls: someRead(repo) });
  assert.deepEqual([twice.resolved, twice.bad], [1, []]);
});

test('1219: a shortened path to one tracked file with a line past the end is bad with the line why', () => {
  const repo = gitTree({ 'README.md': 3, 'src/apps/web/routes/documents.ts': 40 });
  const record = checkCitations({ value: 'routes/documents.ts:41', dirs: [repo], calls: someRead(repo) });
  assert.deepEqual(record.bad, [{ cite: 'routes/documents.ts:41', why: 'line 41 past the end (40 lines)' }]);
});

test('1219: two tracked files ending with the cited path are ambiguous, never picked', () => {
  const repo = gitTree({ 'README.md': 3, 'apps/web/routes/a.ts': 20, 'apps/api/routes/a.ts': 20 });
  const record = checkCitations({ value: 'routes/a.ts:3', dirs: [repo], calls: someRead(repo) });
  assert.equal(record.resolved, 0);
  assert.deepEqual(record.bad, [{ cite: 'routes/a.ts:3', why: 'ambiguous: 2 files end with routes/a.ts' }]);
});

test('1219: a dir with no git, a non-segment suffix, and an untracked file stay "no such file"', () => {
  // no git: the same tree, never committed.
  const plain = mkdtempSync(join(tmpdir(), 'bs-cite-plain-'));
  mkdirSync(join(plain, 'src', 'routes'), { recursive: true });
  writeFileSync(join(plain, 'src', 'routes', 'a.ts'), lines(5));
  writeFileSync(join(plain, 'README.md'), lines(3));
  assert.deepEqual(checkCitations({ value: 'routes/a.ts:1', dirs: [plain], calls: someRead(plain) }).bad, [{ cite: 'routes/a.ts:1', why: 'no such file' }]);
  // `xroutes/a.ts` does not end with the segment `routes/a.ts`.
  const repo = gitTree({ 'README.md': 3, 'src/xroutes/a.ts': 5 }, { 'src/other/routes/a.ts': 5 });
  const record = checkCitations({ value: 'routes/a.ts:1', dirs: [repo], calls: someRead(repo) });
  // ...and the untracked `src/other/routes/a.ts` does not count.
  assert.deepEqual(record.bad, [{ cite: 'routes/a.ts:1', why: 'no such file' }]);
  // a bare name and a ../ path are not looked up.
  const named = gitTree({ 'README.md': 3, 'src/deep/a.ts': 5 });
  assert.deepEqual(checkCitations({ value: '../deep/a.ts:1', dirs: [named], calls: someRead(named) }).bad, [{ cite: '../deep/a.ts:1', why: 'no such file' }]);
  assert.equal(checkCitations({ value: 'a.ts:1', dirs: [named], calls: someRead(named) }).total, 0);
});

test('1219: with no reads, a shortened cite resolves as a direct match does; an ambiguous one stays checked: false', () => {
  // A2: the one tracked file is used exactly like a direct match, which needs no read.
  const repo = gitTree({ 'src/apps/web/routes/a.ts': 10 });
  assert.deepEqual(checkCitations({ value: 'routes/a.ts:3', dirs: [repo], calls: [] }), { checked: true, total: 1, resolved: 1, bad: [] });
  assert.deepEqual(checkCitations({ value: 'src/apps/web/routes/a.ts:3', dirs: [repo], calls: [] }), { checked: true, total: 1, resolved: 1, bad: [] });
  // A5: a cite that does not resolve, with no reads, is `checked: false` as before.
  const two = gitTree({ 'web/routes/a.ts': 10, 'api/routes/a.ts': 10 });
  assert.deepEqual(checkCitations({ value: 'routes/a.ts:3', dirs: [two], calls: [] }), { checked: false, total: 1, resolved: 0, bad: [], why: 'no reads recorded' });
});

test('1219: a file the old rules found with the line past its end keeps that error (no tracked lookup)', () => {
  // routes/a.ts is a direct match (10 lines); src/routes/a.ts (60 lines) also
  // ends with the path, but a file exists where the cite points, so it is not
  // looked up (lead review 19 Dec: a deeper file must not rescue a wrong line).
  const repo = gitTree({ 'README.md': 3, 'routes/a.ts': 10, 'src/routes/a.ts': 60 });
  assert.deepEqual(checkCitations({ value: 'routes/a.ts:50', dirs: [repo], calls: someRead(repo) }).bad, [{ cite: 'routes/a.ts:50', why: 'line 50 past the end (10 lines)' }]);
  // A read file too short keeps its own line error too.
  const two = gitTree({ 'README.md': 3, 'web/routes/a.ts': 5, 'api/routes/a.ts': 60 });
  const record = checkCitations({ value: 'routes/a.ts:50', dirs: [two], calls: [readCall(join(two, 'web/routes/a.ts'))] });
  assert.deepEqual(record.bad, [{ cite: 'routes/a.ts:50', why: 'line 50 past the end (5 lines)' }]);
  // A cite the old rules resolve is never looked up.
  assert.deepEqual(checkCitations({ value: 'routes/a.ts:4', dirs: [two], calls: [readCall(join(two, 'web/routes/a.ts'))] }).bad, []);
});

test('1219: one repo reached by two names (a symlink, /var and /private/var) counts its file once', () => {
  const repo = gitTree({ 'README.md': 3, 'src/routes/a.ts': 5 });
  const link = join(mkdtempSync(join(tmpdir(), 'bs-cite-link-')), 'repo');
  symlinkSync(repo, link);
  for (const dirs of [[repo, link], [repo, realpathSync(repo)]]) {
    assert.deepEqual(checkCitations({ value: 'routes/a.ts:1', dirs, calls: someRead(repo) }), { checked: true, total: 1, resolved: 1, bad: [] });
  }
});

test('1219 (lead review): a file that exists where the cite points keeps its line error; a deeper file with the same tail never rescues it', () => {
  const repo = gitTree({ 'README.md': 3, 'src/a.js': 10, 'pkg/src/a.js': 100 });
  const record = checkCitations({ value: 'src/a.js:50', dirs: [repo], calls: someRead(repo) });
  assert.equal(record.resolved, 0);
  assert.deepEqual(record.bad, [{ cite: 'src/a.js:50', why: 'line 50 past the end (10 lines)' }]);
  // the deeper file is still found when nothing sits at the cited path itself.
  assert.deepEqual(checkCitations({ value: 'pkg/src/a.js:50', dirs: [repo], calls: someRead(repo) }).bad, []);
});

test('1219 (review 7ini5a): a tracked file deleted from the work tree is no candidate, so it neither resolves a cite nor makes one ambiguous', () => {
  const repo = gitTree({ 'README.md': 3, 'a/routes/x.ts': 10, 'b/routes/x.ts': 10 });
  rmSync(join(repo, 'b', 'routes', 'x.ts'));
  assert.deepEqual(checkCitations({ value: 'routes/x.ts:3', dirs: [repo], calls: someRead(repo) }).bad, []);
  rmSync(join(repo, 'a', 'routes', 'x.ts'));
  assert.deepEqual(checkCitations({ value: 'routes/x.ts:3', dirs: [repo], calls: someRead(repo) }).bad, [{ cite: 'routes/x.ts:3', why: 'no such file' }]);
});

// Bug fix 1222: 7 of 13 failed answers in a day cited real files of a
// repository the step did not run in.
function notesAndRepo(files) {
  const notes = realpathSync(mkdtempSync(join(tmpdir(), 'bs-cite-notes-')));
  return { notes, repo: gitTree(files) };
}
const checkFrom = (notes, value, calls) => checkCitations({ value, dirs: [notes], calls, baseDir: notes });

test('1222: a step in a notes folder may cite the repository its worker read, by whole or shortened path', () => {
  const { notes, repo } = notesAndRepo({ 'README.md': 3, 'src/web/routes/workspace.ts': 40 });
  assert.deepEqual(checkFrom(notes, 'src/web/routes/workspace.ts:40, routes/workspace.ts:12', someRead(repo)), { checked: true, total: 2, resolved: 2, bad: [] });
  // Named only in a shell command.
  assert.deepEqual(checkFrom(notes, 'routes/workspace.ts:12', [{ tool: 'Bash', args: { command: `cd ${repo} && git log -1` } }]).bad, []);
});

test('1222: in that repository an invented path, a line past the end and a path that fits two files are still refused', () => {
  const { notes, repo } = notesAndRepo({ 'README.md': 3, 'src/a/view.ts': 9, 'src/b/view.ts': 90, 'src/x/a/view.ts': 90 });
  const why = (cite) => checkFrom(notes, cite, someRead(repo)).bad[0]?.why;
  assert.equal(why('src/a/gone.ts:1'), 'no such file');
  assert.equal(why('made/up/view.ts:1'), 'no such file');
  assert.equal(why('a/view.ts:50'), 'ambiguous: 2 files end with a/view.ts');
  // The whole path is that file: src/x/a/view.ts, long enough, does not rescue it.
  assert.equal(why('src/a/view.ts:50'), 'line 50 past the end (9 lines)');
});

test('1222: a repository the worker never named is not searched', () => {
  const { notes, repo } = notesAndRepo({ 'README.md': 3 });
  const other = gitTree({ 'src/only/here.ts': 9 });
  assert.equal(checkFrom(notes, 'src/only/here.ts:1', someRead(repo)).bad[0].why, 'no such file');
  assert.deepEqual(checkFrom(notes, 'src/only/here.ts:1', [readCall(join(other, 'src/only/here.ts'))]).bad, []);
});

test('1222: one file in two work trees of a repository is one file; in two repositories it is ambiguous', () => {
  const { notes, repo } = notesAndRepo({ 'README.md': 3, 'src/lib/one.ts': 9 });
  execFileSync('git', ['-C', repo, '-c', 'user.name=Acme Dev', '-c', 'user.email=dev@example.com', 'commit', '-qm', 'seed']);
  const linked = join(realpathSync(mkdtempSync(join(tmpdir(), 'bs-cite-wt-'))), 'wt');
  execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', '--detach', linked]);
  assert.deepEqual(checkFrom(notes, 'lib/one.ts:9', [...someRead(repo), ...someRead(linked)]).bad, []);
  const stranger = gitTree({ 'README.md': 3, 'src/lib/one.ts': 9 });
  assert.equal(checkFrom(notes, 'lib/one.ts:9', [...someRead(repo), ...someRead(stranger)]).bad[0].why, 'ambiguous: 2 files end with lib/one.ts');
});

test('1222: another repository the worker opened never changes what the step\'s own folder answers', () => {
  const own = realpathSync(gitTree({ 'README.md': 3, 'src/routes/documents.ts': 20, 'notes/deep/lib/a.js': 100, 'lib/a.js': 10, 'notes/x.md': 1 }));
  const other = gitTree({ 'README.md': 3, 'app/routes/documents.ts': 20, 'routes/documents.ts': 20 });
  assert.deepEqual(checkFrom(own, 'routes/documents.ts:5', someRead(other)).bad, []);
  // From a subfolder: its own tracked file, not the one at the repository's top.
  const read = [{ tool: 'Read', args: { file_path: join(own, 'notes/x.md') } }];
  assert.deepEqual(checkFrom(join(own, 'notes'), 'lib/a.js:50', read).bad, []);
});

test('1222: a whole path that two repositories have is ambiguous, and neither rescues the other', () => {
  const { notes, repo } = notesAndRepo({ 'README.md': 3, 'src/a.js': 10 });
  const other = gitTree({ 'README.md': 3, 'src/a.js': 3 });
  for (const line of [2, 5]) {
    assert.match(checkFrom(notes, `src/a.js:${line}`, [...someRead(repo), ...someRead(other)]).bad[0].why, /^ambiguous: 2 /);
  }
  assert.match(checkFrom(notes, 'src/a.js:5', someRead(other)).bad[0].why, /line 5 past the end \(3 lines\)/);
});

test('1222: a file only an earlier attempt read can resolve a cite, never refuse it', () => {
  const own = gitTree({ 'README.md': 3, 'pkg/src/a.js': 100 });
  const other = gitTree({ 'src/a.js': 10 });
  const read = [{ tool: 'Read', args: { file_path: join(other, 'src/a.js') } }];
  const check = (line) => checkCitations({ value: `src/a.js:${line}`, dirs: [own], baseDir: own, calls: someRead(own), earlierCalls: read });
  assert.deepEqual(check(50), { checked: true, total: 1, resolved: 1, bad: [] });
  assert.deepEqual(check(5).bad, []);
  assert.match(check(500).bad[0].why, /past the end \(100 lines\)/);
});

test('1222: a file of a submodule seen in two work trees of one repository is one file; a .git that is no file or folder is left alone', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bs-cite-sub-')));
  const tree = (name, gitdir) => {
    mkdirSync(join(root, name, 'sub', 'lib'), { recursive: true });
    writeFileSync(join(root, name, 'sub', '.git'), `gitdir: ${gitdir}\n`);
    writeFileSync(join(root, name, 'sub', 'lib', 'q.js'), 'one\ntwo\n');
    return { tool: 'Read', args: { file_path: join(root, name, 'sub', 'lib', 'other.js') } };
  };
  mkdirSync(join(root, 'main/.git/modules/sub'), { recursive: true });
  mkdirSync(join(root, 'main/.git/worktrees/two/modules/sub'), { recursive: true });
  writeFileSync(join(root, 'main/.git/worktrees/two/commondir'), '../..\n');
  // A bare repository's folder is not named `.git`.
  for (const name of ['b1', 'b2']) {
    mkdirSync(join(root, `bare.git/worktrees/${name}/modules/sub`), { recursive: true });
    writeFileSync(join(root, `bare.git/worktrees/${name}/commondir`), '../..\n');
  }
  const calls = [tree('main', join(root, 'main/.git/modules/sub')), tree('two', '../../main/.git/worktrees/two/modules/sub')];
  const notes = mkdtempSync(join(tmpdir(), 'bs-cite-notes-'));
  assert.deepEqual(checkFrom(notes, 'lib/q.js:2', calls).bad, []);
  const bare = ['b1', 'b2'].map((name) => tree(name, join(root, `bare.git/worktrees/${name}/modules/sub`)));
  assert.deepEqual(checkFrom(notes, 'lib/q.js:2', bare).bad, []);
  assert.match(checkFrom(notes, 'lib/q.js:2', [calls[0], bare[0]]).bad[0].why, /^ambiguous: 2 /);
  for (const name of ['p', 'r']) { mkdirSync(join(root, name, 'lib'), { recursive: true }); writeFileSync(join(root, name, 'lib', 's.js'), 'one\n'); execFileSync('mkfifo', [join(root, name, '.git')]); }
  const fifo = ['p', 'r'].map((name) => ({ tool: 'Read', args: { file_path: join(root, name, 'x') } }));
  assert.equal(checkFrom(notes, 'lib/s.js:1', fifo).bad.length, 1);
});

test('1222: earlier attempts never make a cite worse: another repository, a shorter file of that name, no reads of its own', () => {
  const { notes, repo } = notesAndRepo({ 'README.md': 3, 'src/x.js': 10, 'src/lib/y.js': 10 });
  const other = gitTree({ 'other.md': 1, 'src/x.js': 10, 'pkg/lib/y.js': 10, 'config.yaml': 3 });
  const earlierCalls = ['other.md', 'config.yaml'].map((name) => ({ tool: 'Read', args: { file_path: join(other, name) } }));
  const check = (value, calls) => { const base = { value, dirs: [notes], baseDir: notes, calls }; return [checkCitations(base), checkCitations({ ...base, earlierCalls })]; };
  for (const value of ['src/x.js:5', 'lib/y.js:5', 'config.yaml:40 and README.md:1']) {
    const [alone, withEarlier] = check(value, someRead(repo));
    assert.deepEqual(alone.bad, [], value);
    assert.deepEqual(withEarlier, alone, value);
  }
  const [alone, withEarlier] = check('zz/none.js:2', []);
  assert.equal(alone.checked, false);
  assert.deepEqual(withEarlier, alone);
  // It still helps: only the earlier attempt knows the repository.
  assert.deepEqual(checkCitations({ value: 'pkg/lib/y.js:5', dirs: [notes], baseDir: notes, calls: someRead(repo), earlierCalls }).bad, []);
});

test('23 Dec 2026: folders in brackets or with a dollar sign belong to the path (Next.js and other file routers)', () => {
  const { cwd, repo } = tree();
  const put = (path, n) => { mkdirSync(join(cwd, path, '..'), { recursive: true }); writeFileSync(join(cwd, path), lines(n)); };
  put('src/app/(main)/dev-login/client.tsx', 335);
  put('src/app/[id]/page.tsx', 20);
  put('src/app/[[...slug]]/page.tsx', 7);
  put('src/app/(main)/[id]/view.tsx', 9);
  put('src/routes/$org/settings.tsx', 9);
  const calls = [readCall(join(cwd, 'notes.md'))];
  const good = ['src/app/(main)/dev-login/client.tsx:232-249', 'src/app/[id]/page.tsx:20', 'src/app/[[...slug]]/page.tsx:7', 'src/app/(main)/[id]/view.tsx:9', 'src/routes/$org/settings.tsx:9'];
  assert.deepEqual(findCitations(good).map((c) => c.cite), good);
  assert.deepEqual(checkCitations({ value: good, dirs: [cwd], calls }), { checked: true, total: 5, resolved: 5, bad: [] });
  // In prose and in brackets of its own; absolute.
  const prose = `Each button (src/app/(main)/dev-login/client.tsx:232-249, from GET /x) and ${cwd}/src/app/[id]/page.tsx:3.`;
  assert.deepEqual(checkCitations({ value: prose, dirs: [cwd], calls }), { checked: true, total: 2, resolved: 2, bad: [] });
  // Still strict: a line past the end, another folder, and the whole path is named.
  const bad = checkCitations({ value: ['src/app/[id]/page.tsx:21', 'src/app/(other)/dev-login/client.tsx:3'], dirs: [cwd], calls });
  assert.deepEqual(bad.bad, [
    { cite: 'src/app/[id]/page.tsx:21', why: 'line 21 past the end (20 lines)' },
    { cite: 'src/app/(other)/dev-login/client.tsx:3', why: 'no such file' },
  ]);
  // A bracket that is not part of the path changes nothing.
  assert.deepEqual(checkCitations({ value: `(see)${repo}/README.md:3`, dirs: [cwd], calls }), { checked: true, total: 1, resolved: 1, bad: [] });
  // The shorter reading (`org/s.tsx` of `$org/s.tsx`) never blocks the real file or names the reason.
  put('org/s.tsx', 3); put('x/one/org/two.tsx', 9); put('y/one/org/two.tsx', 9);
  mkdirSync(join(repo, '$org'), { recursive: true }); writeFileSync(join(repo, '$org', 's.tsx'), lines(9));
  const both = [...calls, readCall(join(repo, '$org', 's.tsx'))];
  assert.deepEqual(checkCitations({ value: '$org/s.tsx:9', dirs: [cwd], calls: both }), { checked: true, total: 1, resolved: 1, bad: [] });
  assert.deepEqual(checkCitations({ value: 'src/$org/two.tsx:2', dirs: [cwd], calls }).bad, [{ cite: 'src/$org/two.tsx:2', why: 'no such file' }]);
  // Dropped before (a host and port, a bare name), dropped now; a Windows path is never the posix one.
  for (const value of ['tcp/$redis.svc:6379', 'redis/(internal)redis.svc:6379', `C:${cwd}/src/app/(main)/dev-login/client.tsx:3`]) {
    assert.deepEqual(checkCitations({ value, dirs: [cwd], calls }), { checked: true, total: 0, resolved: 0, bad: [] }, value);
  }
  // Only the tail of the path is readable: it must not pass as a shortened path.
  const read = [readCall(join(cwd, 'src/app/(main)/dev-login/client.tsx'))];
  for (const value of ['invented/日本(main)/dev-login/client.tsx:3', 'app/[a b](main)/dev-login/client.tsx:3']) {
    assert.equal(checkCitations({ value, dirs: [cwd], calls: read }).bad.length, 1, value);
  }
  for (const lead of ['%', '{x}', 'a,', '!', 'e\u0301', 'हिन्दी']) {
    assert.equal(checkCitations({ value: `invented/${lead}(main)/dev-login/client.tsx:3`, dirs: [cwd], calls: read }).bad.length, 1, lead);
  }
  // A bracket glued to a bare name: still checked, right or wrong.
  assert.deepEqual(checkCitations({ value: '(see)notes.md:3', dirs: [cwd], calls }), { checked: true, total: 1, resolved: 1, bad: [] });
  assert.deepEqual(checkCitations({ value: '$notes.md:99', dirs: [cwd], calls }).bad, [{ cite: '$notes.md:99', why: 'line 99 past the end (10 lines)' }]);
  // The same cite quoted with a space in its path, and again after a bracket.
  put('my dir/sub/a.js', 5);
  assert.deepEqual(checkCitations({ value: '"my dir/sub/a.js:3" and (see)dir/sub/a.js:3', dirs: [cwd], calls }), { checked: true, total: 2, resolved: 2, bad: [] });
  put('src/app/($lang)/page.tsx', 4); put('src/app/[id=int]/page.tsx', 4);
  assert.equal(checkCitations({ value: ['src/app/($lang)/page.tsx:4', '见src/app/[id=int]/page.tsx:4'], dirs: [cwd], calls }).resolved, 2);
  const long = findCitations(`${'(a)/[b]'.repeat(20000)}/x.js:3`);
  assert.equal(long.length, 1);
});

test('a reversed line range resolves only when it is a real range', () => {
  const { cwd } = tree();
  const read = [readCall(join(cwd, 'notes.md'))];
  // start past the end of a 10-line file: that line is named.
  assert.deepEqual(checkCitations({ value: 'notes.md:100-1', dirs: [cwd], calls: read }).bad, [{ cite: 'notes.md:100-1', why: 'line 100 past the end (10 lines)' }]);
  // both inside the file, start after end: named as reversed.
  assert.deepEqual(checkCitations({ value: 'notes.md:8-3', dirs: [cwd], calls: read }).bad, [{ cite: 'notes.md:8-3', why: 'reversed range: line 8 comes after line 3' }]);
  assert.deepEqual(checkCitations({ value: 'notes.md:3-8', dirs: [cwd], calls: read }).bad, []);
});

test('26 Dec 2026: a range that begins inside the file may end up to three lines past its end; nothing else may', () => {
  const { cwd } = tree();
  const anyRead = [readCall(join(cwd, 'notes.md'))];
  const bad = (value) => checkCitations({ value, dirs: [cwd], calls: anyRead, baseDir: cwd }).bad.map((item) => item.why);
  assert.deepEqual(bad('notes.md:4-13'), [], 'three lines past the end');
  assert.deepEqual(bad('notes.md:10-11'), [], 'from the last line');
  assert.deepEqual(bad('notes.md:4-14'), ['line 14 past the end (10 lines)'], 'four lines past the end');
  assert.deepEqual(bad('notes.md:11'), ['line 11 past the end (10 lines)'], 'one line, past the end');
  assert.deepEqual(bad('notes.md:11-12'), ['line 11 past the end (10 lines)'], 'a range that begins past the end');
  assert.deepEqual(bad('notes.md:0-12'), ['line 0 past the end (10 lines)'], 'a range that begins before the first line');
});
