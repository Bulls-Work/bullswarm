// Unit tests for src/lib/json-usage-error.js. The spawned CLI cases live in
// tests/cli-json-usage-errors.test.js; these pin the two helpers on their own.
// The module keeps first-report-wins state per process, so each test loads a
// fresh copy (a distinct query string is a distinct module instance).

import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

let copy = 0;
const fresh = () => import(`../src/lib/json-usage-error.js?unit=${copy += 1}`);

// Everything written to stdout while fn runs.
async function stdoutOf(fn) {
  const original = process.stdout.write;
  let text = '';
  process.stdout.write = (chunk) => { text += String(chunk); return true; };
  try { return { result: await fn(), text }; } finally { process.stdout.write = original; }
}

test('wantsJson: --json or --json=true before any --, and nothing else', async () => {
  const { wantsJson } = await fresh();
  assert.equal(wantsJson(['run', '--json']), true);
  assert.equal(wantsJson(['run', '--json=true']), true);
  assert.equal(wantsJson(['run', '--json=false']), false);
  assert.equal(wantsJson(['run', '--jsonl']), false);
  assert.equal(wantsJson(['run', '--', '--json']), false, 'after -- it is task text');
  assert.equal(wantsJson(['run', '--json', '--', 'x']), true);
  assert.equal(wantsJson([]), false);
});

test('withJsonUsageErrors prints the first recorded usage error as one object when the run exits 2 silently', async () => {
  const m = await fresh();
  const { result, text } = await stdoutOf(() => m.withJsonUsageErrors(['x', '--json'], () => {
    m.reportUsageError({ message: 'first', usage: 'bullswarm x' });
    m.reportUsageError({ message: 'second' });
    return 2;
  }));
  assert.equal(result, 2);
  assert.deepEqual(JSON.parse(text), { error: 'usage', message: 'first', usage: 'bullswarm x' });
  assert.equal(m.jsonModeActive(), true);
});

test('withJsonUsageErrors adds nothing when the run already wrote stdout, exits other than 2, or reported nothing', async () => {
  for (const [label, run] of [
    ['wrote', (m) => { m.reportUsageError({ message: 'x' }); process.stdout.write('{"own":true}\n'); return 2; }],
    ['exit 1', (m) => { m.reportUsageError({ message: 'x' }); return 1; }],
    ['nothing reported', () => 2],
  ]) {
    const m = await fresh();
    const { text } = await stdoutOf(() => m.withJsonUsageErrors(['x', '--json'], () => run(m)));
    assert.ok(!text.includes('"error": "usage"'), `${label}: ${text}`);
  }
});

test('without --json, withJsonUsageErrors only runs and never turns JSON mode on', async () => {
  const m = await fresh();
  const { result, text } = await stdoutOf(() => m.withJsonUsageErrors(['x'], () => { m.reportUsageError({ message: 'x' }); return 2; }));
  assert.equal(result, 2);
  assert.equal(text, '');
  assert.equal(m.jsonModeActive(), false);
});
