import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { helpText } from '../src/help.js';
import { contextText } from '../mods/bullswarm/hooks/pools.ts';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(REPO, p), 'utf8');

test('README says what a worker can do, in every lane', () => {
  const readme = read('README.md');
  const at = readme.indexOf('## What a worker can do');
  assert.ok(at > 0, 'README has a "What a worker can do" section');
  const section = readme.slice(at, readme.indexOf('\n## ', at + 5));
  assert.match(section, /rights of your own account/);
  assert.match(section, /internet/);
  assert.match(section, /Grok is the exception/);
  assert.match(section, /connected tools \(MCP servers\) unless/);
});

test('the guide links to it and no longer calls a lane read-only', () => {
  for (const p of ['docs/guide/concepts.md', 'docs/guide/getting-started.md', 'docs/guide/run.md']) {
    const text = read(p);
    assert.match(text, /#what-a-worker-can-do/, `${p} links to the README section`);
    assert.doesNotMatch(text, /read-only (exploration|analysis task|example)/, `${p} promises no read-only lane`);
  }
  assert.doesNotMatch(read('docs/integrations/claude-code.md'), /runs read-only \(lane analyze/);
});

test('bullswarm run --help says the worker keeps the account rights', () => {
  const text = helpText(['run']).replace(/\s+/g, ' ');
  assert.match(text, /rights of your own account in every lane/);
  assert.match(text, /--lane analyze only asks it not to change files/);
});

test('the Claude add-on says a moved helper is asked, not stopped, and keeps the account rights', () => {
  const context = contextText([], true, 0);
  const readme = read('mods/bullswarm/README.md');
  for (const text of [context, readme.split('\n').find((line) => line.startsWith('| `tool.call` on `Agent`'))]) {
    assert.match(text, /asked not to change files/);
    assert.match(text, /with your account's rights/);
    assert.doesNotMatch(text, /read-only/);
  }
});

test('the MCP tool and its table say what a worker may do', () => {
  for (const p of ['mcp/server.mjs', 'docs/integrations/claude-code.md']) {
    assert.match(read(p).replace(/\\'/g, "'").replaceAll('`', ''), /The worker runs with your account's rights in every lane; analyze only asks it not to change files/, p);
  }
});

test('the issue watcher does not promise that a worker cannot reach GitHub as you', () => {
  for (const p of ['docs/integrations/issue-watcher.md', 'scripts/issue-watcher/README.md']) {
    const text = read(p);
    assert.doesNotMatch(text, /no GitHub credentials|has no credentials/, p);
    assert.match(text, /stored sign-ins/, p);
    assert.match(text, /#what-a-worker-can-do/, p);
  }
});

test('a check and a read-only goal are described as asked, not enforced', () => {
  for (const text of [helpText(['run']).replace(/\s+/g, ' '), read('docs/reference/cli.md'), read('docs/guide/run.md')]) {
    assert.match(text, /must not change files: it runs with your account's rights, and a change to the step's files fails the step/);
    assert.doesNotMatch(text, /Bullswarm runs, read-only|finishes, read-only/);
  }
  assert.doesNotMatch(read('docs/reference/program.md'), /forbids mutation/);
});

test('connected tools: off by default for Claude logins only, and a publishing step asks and names its login', () => {
  const row = (p) => read(p).split('\n').find((line) => line.startsWith('| `connectedTools` |'));
  assert.equal(row('docs/reference/program.md'), row('skill/references/program.md'), 'the two copies are the same');
  assert.match(row('skill/references/program.md'), /a worker on a Claude login starts none; other tools .* start whatever their own configuration lists/);
  assert.match(row('skill/references/program.md'), /`connected-tools-any-login`/);
  for (const text of [helpText(['run']).replace(/\s+/g, ' '), read('docs/reference/cli.md')]) {
    assert.match(text, /a worker on a Claude login starts none; other tools start whatever their own configuration lists/);
  }
  assert.match(read('skill/references/program.md').replace(/\s+/g, ' '), /publishes through one sets `"connectedTools": true` and names the login in `route\.pools\.use`/);
  assert.doesNotMatch(read('AGENTS.md').replace(/\s+/g, ' '), /named homes keep theirs/);
});

test('cancel and runs delete are listed with the commands a worker may use only on its own runs', () => {
  assert.match(read('docs/reference/cli.md'), /`cancel` \(`tui --cancel` too\) and `runs delete` act only on a run that worker started itself/);
  assert.match(helpText(['workflow']).replace(/\s+/g, ' '), /cancel and runs delete act only on a run that worker started itself/);
  assert.match(read('skill/SKILL.md').replace(/\s+/g, ' '), /You steer, cancel or delete only runs you started/);
});

test('the sentence an analyze worker gets is unchanged', () => {
  assert.ok(read('src/workflow/step-prompts.js').includes("'This action is read-only. Do not modify workspace files.'"));
});

test('the guides say what the read-only mode does not stop', () => {
  const guide = read('docs/guide/run.md');
  assert.match(guide, /## Read code you do not trust/);
  assert.match(guide, /What it does not stop: sending/);
  assert.match(guide, /its own rules, not the operating system/);
  assert.match(read('README.md'), /could send out what it has read: keep secrets out of the folder/);
});
