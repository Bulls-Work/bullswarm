import './home-guard.mjs';
// The test runner refuses the account's real home folder: a test that could
// read real logins never starts, and `npm test` gives the suite an empty home.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOME_GUARD_MESSAGE, isRealHome } from './home-guard.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const GUARD = join(ROOT, 'tests', 'home-guard.mjs');
const RUNNER = join(ROOT, 'scripts', 'run-tests.mjs');
// Only the path is used, never read.
const ACCOUNT_HOME = (() => { try { return userInfo().homedir || null; } catch { return null; } })();

function scratch() {
  return mkdtempSync(join(tmpdir(), 'bs-home-guard-'));
}

// A test file that imports only the guard and writes a marker when its body runs.
function guardedTestFile(dir, marker) {
  const file = join(dir, 'guarded.test.mjs');
  writeFileSync(file, `import ${JSON.stringify(GUARD)};\nimport { test } from 'node:test';\nimport { writeFileSync } from 'node:fs';\ntest('body', () => { writeFileSync(${JSON.stringify(marker)}, 'ran'); });\n`);
  return file;
}

function childEnv(extra) {
  const env = { ...process.env, ...extra };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

test('isRealHome compares real paths and never refuses an unknown account home', () => {
  const dir = scratch();
  try {
    assert.equal(isRealHome(dir, dir), true);
    assert.equal(isRealHome(join(dir, '.'), dir), true);
    assert.equal(isRealHome(dir, join(dir, 'other')), false);
    assert.equal(isRealHome(dir, null), false);
    assert.equal(isRealHome(dir, undefined), false);
    assert.equal(isRealHome('', dir), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a guarded test started with the real home fails with the message and never runs its body', { skip: !ACCOUNT_HOME }, () => {
  const dir = scratch();
  try {
    const marker = join(dir, 'marker');
    const file = guardedTestFile(dir, marker);
    const res = spawnSync(process.execPath, ['--test', file], { env: childEnv({ HOME: ACCOUNT_HOME }), encoding: 'utf8' });
    assert.notEqual(res.status, 0);
    assert.match(res.stdout + res.stderr, /refuse to run with your real home folder/);
    assert.equal(existsSync(marker), false, 'the test body must not run');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the same guarded test with an empty home passes', () => {
  const dir = scratch();
  const home = scratch();
  try {
    const marker = join(dir, 'marker');
    const file = guardedTestFile(dir, marker);
    const res = spawnSync(process.execPath, ['--test', file], { env: childEnv({ HOME: home }), encoding: 'utf8' });
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.equal(readFileSync(marker, 'utf8'), 'ran');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('every tests/*.test.js has the guard as its first import', () => {
  const offenders = [];
  for (const name of readdirSync(join(ROOT, 'tests')).filter((n) => n.endsWith('.test.js')).sort()) {
    const src = readFileSync(join(ROOT, 'tests', name), 'utf8');
    const first = src.match(/^[ \t]*import\b[^\n]*/m)?.[0]?.trim();
    if (first !== "import './home-guard.mjs';") offenders.push(name);
  }
  assert.deepEqual(offenders, [], `missing \`import './home-guard.mjs';\` as first import: ${offenders.join(', ')}`);
});

// A tiny test file the runner starts: it records the home and variables it saw.
function probeTestFile(dir, out, exitCode = 0) {
  const file = join(dir, 'probe.test.mjs');
  writeFileSync(file, `import { test } from 'node:test';\nimport { writeFileSync, existsSync, readdirSync } from 'node:fs';\n`
    + `test('probe', () => {\n  const vars = ['BULLSWARM_HOME','BULLSWARM_METER_SNAPSHOT_DIR','CLAUDE_CONFIG_DIR','CODEX_HOME','GROK_HOME','BULLSWARM_DEPTH'].filter((k) => k in process.env);\n`
    + `  writeFileSync(${JSON.stringify(out)}, JSON.stringify({ home: process.env.HOME, profile: process.env.USERPROFILE, empty: existsSync(process.env.HOME) && readdirSync(process.env.HOME).length === 0, vars }));\n`
    + `  if (${exitCode} !== 0) throw new Error('planned failure');\n});\n`);
  return file;
}

const LOGIN_VARS = { BULLSWARM_HOME: '/nonexistent/bs', BULLSWARM_METER_SNAPSHOT_DIR: '/nonexistent/snap', CLAUDE_CONFIG_DIR: '/nonexistent/claude', CODEX_HOME: '/nonexistent/codex', GROK_HOME: '/nonexistent/grok', BULLSWARM_DEPTH: '1' };

test('scripts/run-tests.mjs started with the real HOME gives the child an empty home without login variables, and removes it', { skip: !ACCOUNT_HOME }, () => {
  const dir = scratch();
  try {
    const out = join(dir, 'seen.json');
    const file = probeTestFile(dir, out);
    const res = spawnSync(process.execPath, [RUNNER, file], { cwd: ROOT, env: childEnv({ HOME: ACCOUNT_HOME, ...LOGIN_VARS }), encoding: 'utf8' });
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const seen = JSON.parse(readFileSync(out, 'utf8'));
    assert.notEqual(seen.home, ACCOUNT_HOME);
    assert.equal(isRealHome(seen.home, ACCOUNT_HOME), false);
    assert.equal(seen.profile, seen.home);
    assert.equal(seen.empty, true);
    assert.deepEqual(seen.vars, []);
    assert.equal(existsSync(seen.home), false, 'the runner removes the folder it made');

    const failing = probeTestFile(dir, out, 1);
    const bad = spawnSync(process.execPath, [RUNNER, failing], { cwd: ROOT, env: childEnv({ HOME: ACCOUNT_HOME }), encoding: 'utf8' });
    assert.equal(bad.status, 1, 'a failing suite exits 1');
    assert.equal(existsSync(JSON.parse(readFileSync(out, 'utf8')).home), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('scripts/run-tests.mjs keeps an existing non-real HOME and does not delete it', () => {
  const dir = scratch();
  const home = scratch();
  try {
    mkdirSync(join(home, 'keep'));
    const out = join(dir, 'seen.json');
    const file = probeTestFile(dir, out);
    const res = spawnSync(process.execPath, [RUNNER, file], { cwd: ROOT, env: childEnv({ HOME: home, ...LOGIN_VARS }), encoding: 'utf8' });
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const seen = JSON.parse(readFileSync(out, 'utf8'));
    assert.equal(seen.home, home);
    assert.deepEqual(seen.vars, []);
    assert.equal(existsSync(join(home, 'keep')), true, 'the caller\'s home is kept');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('the guard message tells how to run tests', () => {
  assert.match(HOME_GUARD_MESSAGE, /npm test -- tests\/<file>\.test\.js/);
});

// `--test-reporter tap` style values are not files: without a file the runner
// must name the suite, or node searches the whole repository.
test('scripts/run-tests.mjs tells a flag value from a file', () => {
  const dir = scratch();
  const home = scratch();
  try {
    mkdirSync(join(dir, 'tests'));
    const body = (name, code) => writeFileSync(join(dir, name), `import { test } from 'node:test';\n${code}\n`);
    body('tests/a.test.js', "test('suite one', () => {});");
    writeFileSync(join(dir, 'package.json.log'), '');
    body('stray.test.js', "test('stray', () => {});");
    writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
    const run = (...args) => spawnSync(process.execPath, [RUNNER, ...args], { cwd: dir, env: childEnv({ HOME: home }), encoding: 'utf8' });
    for (const args of [[], ['--test-name-pattern', '/^suite/i'], ['--disable-warning', 'ExperimentalWarning'], ['--redirect-warnings', 'package.json.log'], ['--test-reporter', 'tap', '--test-reporter-destination', join(dir, 'out', '..', 'r.txt')]]) {
      const res = run(...args);
      const seen = res.stdout + res.stderr + (existsSync(join(dir, 'r.txt')) ? readFileSync(join(dir, 'r.txt'), 'utf8') : '');
      assert.equal(res.status, 0, seen);
      assert.match(seen, /suite one/, args.join(' '));
      assert.doesNotMatch(seen, /stray/, args.join(' '));
    }
    assert.match(run('stray.test.js').stdout, /stray/, 'a bare file name is a file');
    assert.doesNotMatch(run('--test-only', 'stray.test.js').stdout, /suite one/, 'nor does a flag without a value hide one');
    assert.notEqual(run('tests/typo.test.js').status, 0, 'a mistyped file is an error');
    assert.match(run('--test-name-pattern', 'stray', 'stray.test.js').stdout, /stray/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

// CI starts test files too: a bare `node --test` there has the real home.
test('no workflow or package script starts a test file without the runner', () => {
  const dir = join(ROOT, '.github', 'workflows');
  const texts = [...readdirSync(dir).map((name) => join(dir, name)), join(ROOT, 'package.json')];
  for (const file of texts) assert.doesNotMatch(readFileSync(file, 'utf8'), /node --test/, file);
});
