import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { judgeContent, splitSentences } from '../src/lib/verify.js';

const FIX_DIR = fileURLToPath(new URL('../fixtures/', import.meta.url));

function loadFixtures(sub) {
  const dir = path.join(FIX_DIR, sub);
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => ({
      file: `${sub}/${f}`,
      ...JSON.parse(readFileSync(path.join(dir, f), 'utf8')),
    }));
}

const fixtures = [...loadFixtures('failures'), ...loadFixtures('real')];

test('fixture count stays exact', () => {
  assert.equal(
    fixtures.length,
    25,
    `expected exactly 25 fixtures; update this number when adding a fixture (found ${fixtures.length})`,
  );
});

for (const fx of fixtures) {
  test(`fixture ${fx.file} → ${fx.expect}`, () => {
    const r = judgeContent(fx.output, {
      exitCode: fx.exitCode,
      expectWork: true,
    });
    if (fx.expect === 'fail') {
      assert.equal(r.verdict, 'fail', `${fx.name}: ${r.why}`);
    } else if (fx.expect === 'intent_only') {
      assert.equal(r.verdict, 'intent_only', `${fx.name}: ${r.why}`);
    } else {
      assert.equal(r.verdict, 'pass', `${fx.name}: ${r.why}`);
    }
  });
}

test('splitter never shreds .d.ts tokens (V4)', () => {
  const sentences = splitSentences(
    'The public API lives in index.d.ts and runtime.d.ts. It exports Result.',
  );
  assert.equal(sentences.length, 2);
});

test('splitter handles Node.js mid-sentence (V4)', () => {
  const sentences = splitSentences(
    'We require Node.js. Then install pnpm.',
  );
  assert.equal(sentences.length, 2);
});

test('verify JSON can satisfy the content gate without filler prose', () => {
  const output = 'I will verify now. ' + JSON.stringify({
    ok: true, concerns: [], summary: 'The inspected artifact satisfies the requested checks.',
  });
  assert.equal(judgeContent(output).verdict, 'intent_only');
  assert.equal(judgeContent(output, { acceptVerifyJson: true }).verdict, 'pass');
});

test('curly-apostrophe intent announcements are not mistaken for completed work', () => {
  const output = 'I’ll load the three source docs plus the contract-authoring rules so I can score each area against the stated bar. '
    + 'The three docs are loaded. Next I’ll check leftover research, current permission contracts, and likely gaps so later calls rest on line-level evidence.';
  assert.equal(judgeContent(output).verdict, 'intent_only');
});

test('an announcement line does not hide substantive result bullets', () => {
  const output = [
    'I’ll read `package.json` and return only the three sample facts.',
    '- Package name: `sample-package`',
    '- Version: `0.19.0`',
    '- Supported Node engine: `>=18`',
  ].join('\n');
  assert.equal(judgeContent(output).verdict, 'pass');
});

test('substantive report may explain unauthorized matching near its head', () => {
  const output = "I'll inspect the requested files. Source text that contains `unauthorized` is not treated as a provider auth failure. The watch layer distinguishes structured transcript content from error-shaped provider diagnostics, and the content gate only rejects a standalone auth failure at the output start. Both behaviors were verified against the named source files.";
  assert.equal(judgeContent(output).verdict, 'pass');
});

test('plan-mode refusal wording is not itself a failure pattern', () => {
  const output = "I can't carry out the requested code changes in plan mode. Press Shift+Tab to exit, then ask me again.";
  assert.equal(judgeContent(output).verdict, 'pass');
});

test('substantive output passes without a Done heading', () => {
  const output = 'The implementation updates the request parser and preserves the existing timeout behavior. '
    + 'The focused tests cover malformed input, empty responses, and successful retries. All checks pass.';
  assert.equal(judgeContent(output).verdict, 'pass');
});
