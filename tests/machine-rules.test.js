// The machine rules every worker is handed (22 Dec 2026: a worker's own loop of
// 64 parallel test suites plus 4 `yes` crashed the machine).

import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { machineRulesBlock, WORKER_RULES_FILE, WORKER_RULES_MAX_BYTES } from '../src/workflow/machine-rules.js';

const REPO = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const BIN = join(REPO, 'bin', 'bullswarm.js');
const BUILT_IN = /Run one test command at a time: never start test runs in parallel \(no `xargs -P`/;

function tempHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'bs-machine-rules-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

test('with no rules file, or a blank one, a worker gets the built-in test rule alone', (t) => {
  const home = tempHome(t);
  const alone = machineRulesBlock(home);
  assert.match(alone, BUILT_IN);
  assert.match(alone, /no `yes`, no busy loops/);
  assert.doesNotMatch(alone, /owner of this machine/);
  writeFileSync(join(home, WORKER_RULES_FILE), ' \n\n');
  assert.equal(machineRulesBlock(home), alone);
});

test('the owner\'s rules follow the built-in one, word for word', (t) => {
  const home = tempHome(t);
  writeFileSync(join(home, WORKER_RULES_FILE), 'Run suites as `/opt/acme/queue <command>`.\n- Second rule.\n');
  assert.match(machineRulesBlock(home), /Rules from the owner of this machine:\nRun suites as `\/opt\/acme\/queue <command>`\.\n- Second rule\.$/);
});

test('rules over the cap are cut at a whole line, and the cut is named', (t) => {
  const home = tempHome(t);
  const line = `${'é'.repeat(49)}\n`; // 99 bytes
  writeFileSync(join(home, WORKER_RULES_FILE), line.repeat(200));
  const block = machineRulesBlock(home);
  const kept = block.split('\n').filter((item) => item.startsWith('é'));
  assert.equal(kept.length, Math.floor(WORKER_RULES_MAX_BYTES / 99));
  assert.ok(kept.every((item) => item === line.trim()));
  assert.ok(block.endsWith(`(cut at ${WORKER_RULES_MAX_BYTES} bytes; the rest is in ${join(home, WORKER_RULES_FILE)})`));
});

test('a rules file that cannot be read is named to the worker and never throws', (t) => {
  const home = tempHome(t);
  mkdirSync(join(home, WORKER_RULES_FILE));
  assert.match(machineRulesBlock(home), /could not read them \(EISDIR\)/);
  assert.match(machineRulesBlock(home), BUILT_IN);
});

test('the first line keeps its indent, and a cut that leaves only blanks is still named', (t) => {
  const home = tempHome(t);
  writeFileSync(join(home, WORKER_RULES_FILE), '\uFEFF\n  \n    indented first\nsecond\n\n');
  assert.ok(machineRulesBlock(home).endsWith('machine:\n    indented first\nsecond'));
  writeFileSync(join(home, WORKER_RULES_FILE), `${'\n'.repeat(WORKER_RULES_MAX_BYTES + 8)}A rule.\n`);
  assert.match(machineRulesBlock(home), /\(cut at 8192 bytes; the rest is in /);
});

// One real `bullswarm run` on the echo worker; returns its task files in order.
function runEcho(t, args, expectStatus) {
  const root = tempHome(t);
  const home = join(root, 'home');
  const work = join(root, 'work');
  mkdirSync(join(home, 'connectors'), { recursive: true });
  mkdirSync(work);
  copyFileSync(join(REPO, 'src/providers/echo/connector.json'), join(home, 'connectors', 'echo.json'));
  copyFileSync(join(REPO, 'src/providers/echo/echo-worker.mjs'), join(home, 'connectors', 'echo-worker.mjs'));
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1, pools: { echo: { enabled: true } }, incumbents: {}, decisionLog: [],
    config: { depthLimit: 2, callerName: 'claude-code', testFixturesMigrated: true },
  }));
  writeFileSync(join(home, WORKER_RULES_FILE), 'Queue every suite through /opt/acme/queue.\n');
  const env = { ...process.env, BULLSWARM_HOME: home, BULLSWARM_NO_PACKAGED_PROVIDERS: '1' };
  delete env.BULLSWARM_DEPTH;
  const run = spawnSync(process.execPath, [BIN, 'run', '--lane', 'build', '--json', '--add-dir', work, ...args], { cwd: work, env, encoding: 'utf8', timeout: 60_000 });
  assert.equal(run.status, expectStatus, run.stderr);
  const runs = join(home, 'workflows');
  const dir = join(runs, readdirSync(runs).find((name) => name.startsWith('wf-')));
  return readdirSync(dir).filter((name) => /^task-task-attempt-\d+\.md$/.test(name)).sort().map((name) => readFileSync(join(dir, name), 'utf8'));
}

test('a real run hands both rules to its worker, after the task and before the time box', (t) => {
  const [text, ...rest] = runEcho(t, ['--prompt', 'Write the notes TOUCH:notes.md'], 0);
  assert.equal(rest.length, 0);
  const order = ['Write the notes TOUCH:notes.md', 'Machine rules.', 'Run one test command at a time', 'Queue every suite through /opt/acme/queue.', 'Time box:'].map((part) => text.lastIndexOf(part));
  assert.ok(order.every((at, i) => at > (order[i - 1] ?? -1)), JSON.stringify(order));
  assert.equal(text.split('Machine rules.').length, 2);
});

test('the automatic retry carries both rules, once each', (t) => {
  const texts = runEcho(t, ['--check', 'exit 1', '--prompt', 'Write the notes TOUCH:notes.md'], 1);
  assert.equal(texts.length, 2);
  for (const text of texts) {
    assert.equal(text.split('Run one test command at a time').length, 2);
    assert.equal(text.split('Queue every suite through /opt/acme/queue.').length, 2);
  }
});
