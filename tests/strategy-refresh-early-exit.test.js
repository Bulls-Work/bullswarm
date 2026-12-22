// `bullswarm strategy refresh` died with "write EPIPE" when a claude command
// exited before it read its input (23 Dec 2026), and a tier whose logins are
// signed out only said "no classified model". Temporary folders and stub
// command files only: no real claude, no keychain, no network.

import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildStrategy, discoverAllModels } from '../src/lib/strategy.js';
import { cmdStrategy } from '../src/strategy-cli.js';
import { autoSetup } from '../src/setup.js';
import { loadState, saveState } from '../src/lib/state.js';
import * as claudeModule from '../src/providers/claude-code/provider.mjs';

const PROVIDER = fileURLToPath(new URL('../src/providers/claude-code/provider.mjs', import.meta.url));

const INIT_ANSWER = `${JSON.stringify({
  type: 'control_response',
  response: {
    subtype: 'success',
    response: { models: [{ value: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', description: 'Opus 4.6' }] },
  },
})}\n`;

// The folder must outlive an async body, so it is removed after the await.
async function tempDir(run) {
  const dir = mkdtempSync(join(tmpdir(), 'bs-early-exit-'));
  try { return await run(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

function stub(dir, name, body) {
  const file = join(dir, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}

// Closes its stdin at once and exits a little later.
const EARLY_EXIT = 'exec 0<&-\nsleep 0.6\necho "not signed in" >&2\nexit 1';

// A child node process: an uncaught EPIPE shows as a non-zero exit there,
// instead of taking this test runner down. A small input is written the moment
// the process starts, before the stub has closed its stdin, so no EPIPE would
// show; the child delays the write by 300 ms to make it certain.
function discoverInChild(dir, command) {
  const script = join(dir, 'run.mjs');
  writeFileSync(script, `
import { Socket } from 'node:net';
import { discoverModels } from ${JSON.stringify(PROVIDER)};
const end = Socket.prototype.end;
Socket.prototype.end = function delayedEnd(...args) {
  if (this.readable) return end.apply(this, args);
  setTimeout(() => end.apply(this, args), 300);
  return this;
};
try {
  await discoverModels({ bin: ${JSON.stringify(command)}, modelDiscovery: { timeoutMs: 5000 } });
  console.log('RESULT: resolved');
} catch (error) {
  console.log('RESULT: ' + error.message);
}
`);
  return spawnSync(process.execPath, [script], { encoding: 'utf8', timeout: 20_000 });
}

test('a claude command that exits before reading its input is reported by exit code and stderr, not by EPIPE', () => tempDir((dir) => {
  const run = discoverInChild(dir, stub(dir, 'claude-early', EARLY_EXIT));
  assert.equal(run.status, 0, `the process must not die on an uncaught error:\n${run.stderr}`);
  assert.match(run.stdout, /RESULT: Claude Code model discovery exited 1: not signed in/);
  assert.doesNotMatch(run.stdout, /EPIPE/);
}));

test('a command that exits 0 without an answer still gets the existing "no initialize models" error', () => tempDir((dir) => {
  const run = discoverInChild(dir, stub(dir, 'claude-silent', 'exec 0<&-\nsleep 0.6\nexit 0'));
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /RESULT: Claude Code did not return initialize models/);
}));

test('one login failing discovery does not stop the others: both are reported', () => tempDir(async (dir) => {
  const bad = stub(dir, 'claude-bad', EARLY_EXIT);
  const good = stub(dir, 'claude-good', `cat >/dev/null\nprintf '%s' '${INIT_ANSWER.trim()}'\nprintf '\\n'`);
  const connectors = {
    'claude-code': { name: 'claude-code', bin: bad, modelDiscovery: { timeoutMs: 5000 } },
    'claude-code:other': { name: 'claude-code:other', bin: good, modelDiscovery: { timeoutMs: 5000 } },
  };
  const provider = { name: 'claude-code', module: claudeModule, pools: Object.keys(connectors) };
  const found = await discoverAllModels(connectors, { providers: [provider] });
  assert.match(found['claude-code'].error, /exited 1: not signed in/);
  assert.ok(found['claude-code:other'].models.some((model) => model.id === 'claude-opus-4-6'), JSON.stringify(found['claude-code:other']));
  assert.equal(found['claude-code:other'].error ?? null, null);
}));

// --- the words ---------------------------------------------------------------

function pool(name, extra = {}) {
  return {
    name, enabled: true, pace: 0, costRank: 1, lanes: ['analyze', 'build', 'chore'],
    capabilities: ['strong-analysis', 'code-reading', 'file-editing', 'workflow-planning', 'bounded-chores'],
    connector: { name }, ...extra,
  };
}
function reportFor(pools) {
  const discoveries = Object.fromEntries(pools.map((p) => [p.name, {
    models: [{ id: 'claude-opus-4-6', tier: 'high' }, { id: 'claude-sonnet-4-6', tier: 'medium' }, { id: 'claude-haiku-4-5', tier: 'low' }],
    error: null,
  }]));
  return buildStrategy({
    connectors: Object.fromEntries(pools.map((p) => [p.name, p.connector])), pools, state: {}, discoveries,
  });
}

test('a tier left empty by signed-out logins names them, in pool order', () => {
  const report = reportFor([pool('claude-code', { meterSignInFailed: true }), pool('claude-code:b', { meterSignInFailed: true })]);
  for (const tier of ['high', 'medium', 'low']) {
    assert.equal(report.suggestions[tier].recommended, null);
    assert.deepEqual(report.suggestions[tier].signedOut, ['claude-code', 'claude-code:b']);
  }
});

test('the field is absent when the tier has a recommendation or no login is signed out', () => {
  const mixed = reportFor([pool('claude-code', { meterSignInFailed: true }), pool('claude-code:b')]);
  const normal = reportFor([pool('claude-code'), pool('claude-code:b')]);
  const disabled = reportFor([pool('claude-code', { enabled: false })]);
  for (const report of [mixed, normal, disabled]) {
    for (const tier of ['high', 'medium', 'low']) assert.equal('signedOut' in report.suggestions[tier], false);
  }
  assert.ok(mixed.suggestions.high.recommended);
});

async function show(dir) {
  const out = [];
  const log = console.log;
  console.log = (...parts) => out.push(parts.join(' '));
  try {
    assert.equal(await cmdStrategy(['show'], { bullswarmDir: dir }), 0);
  } finally { console.log = log; }
  return out.join('\n');
}

test('strategy show says "signed out" for such a tier, and keeps "no classified model" for an old report', () => tempDir(async (dir) => {
  autoSetup(dir, { reason: 'test' });
  const signedOut = reportFor([pool('claude-code', { meterSignInFailed: true })]);
  const state = loadState(dir);
  state.strategy ??= {};
  state.strategy.lastReport = signedOut;
  saveState(dir, state);
  assert.match(await show(dir),
    /^ {2}high: no model to recommend: signed out: claude-code \(bullswarm doctor names the sign-in command\)$/m);

  // An old saved report has no field at all.
  const old = structuredClone(signedOut);
  for (const tier of Object.keys(old.suggestions)) delete old.suggestions[tier].signedOut;
  const again = loadState(dir);
  again.strategy.lastReport = old;
  saveState(dir, again);
  const text = await show(dir);
  assert.match(text, /^ {2}high: no classified model$/m);
  assert.doesNotMatch(text, /signed out/);
}));
