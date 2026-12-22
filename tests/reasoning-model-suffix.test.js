// reasoning.modelSuffix: opencode 2.x (v2.5.1, 15 Dec) has no --variant flag;
// a run given `--variant max` printed `opencode run --help` and stopped. The
// level now rides on the model value: `--model cf/deepseek-v4.1-flash#max`.

import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { argvWithModel } from '../src/lib/worker-argv.js';
import { reasoningArgs } from '../src/lib/reasoning.js';

const opencode = (cmd = ['opencode', 'run', '--standalone', '--auto', '--model', 'cf/deepseek-v4.1-flash', '{taskFile}']) => ({
  spawn: { cmd },
  modelSelection: { flag: '--model', mode: 'replace-or-append' },
  reasoning: { modelSuffix: '#{level}', levels: ['low', 'medium', 'high', 'xhigh', 'max'] },
  eventStream: { args: ['--format', 'json'] },
});
const paths = { taskFile: '/t/task.md', cwd: '/w' };

test('the level goes on the model value, and no --variant is added', () => {
  const argv = argvWithModel(opencode(), paths, null, null, 'max');
  assert.ok(argv.includes('cf/deepseek-v4.1-flash#max'));
  assert.ok(!argv.includes('--variant'));
  assert.ok(!argv.includes('max'));
});

test('with a model chosen for the assignment, the suffix follows that model', () => {
  const argv = argvWithModel(opencode(), paths, 'cf/deepseek-v4.1-flash-low', null, 'low');
  assert.equal(argv[argv.indexOf('--model') + 1], 'cf/deepseek-v4.1-flash-low#low');
});

test('a level already on the model is replaced, not doubled', () => {
  const connector = opencode(['opencode', 'run', '--model', 'cf/x#high', '{taskFile}']);
  const argv = argvWithModel(connector, paths, null, null, 'medium');
  assert.equal(argv[argv.indexOf('--model') + 1], 'cf/x#medium');
});

test('no level, or no model flag: the argv is left alone', () => {
  assert.ok(argvWithModel(opencode(), paths, null, null, null).includes('cf/deepseek-v4.1-flash'));
  const bare = argvWithModel(opencode(['opencode', 'run', '--auto', '{taskFile}']), paths, null, null, 'high');
  assert.deepEqual(bare, ['opencode', 'run', '--auto', '/t/task.md', '--format', 'json']);
});

test('reasoningArgs adds nothing for the model-suffix form', () => {
  assert.deepEqual(reasoningArgs(opencode(), 'high'), []);
});
