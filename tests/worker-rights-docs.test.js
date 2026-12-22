import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { helpText } from '../src/help.js';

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

test('the sentence an analyze worker gets is unchanged', () => {
  assert.ok(read('src/workflow/step-prompts.js').includes("'This action is read-only. Do not modify workspace files.'"));
});
