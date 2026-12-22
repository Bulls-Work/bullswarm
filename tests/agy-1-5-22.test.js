// agy 1.5.22 changed its model list (measured 2026-12-03 with `agy models`):
// Gemini 4 Neon is new, Argon and 3.8 Flash are gone, and the Claude group
// now serves Opus 5.5 and Sonnet 5.5 with the effort level in the id
// (claude-sonnet-5-5-low), so agy:claude's old pinned model
// claude-sonnet-4-6 is refused by the CLI ("not recognized as a known
// model"). The fixture is that real `agy models` stdout.

import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';

import { buildStrategy, discoverConnectorModels } from '../src/lib/strategy.js';
import { argvWithModel } from '../src/lib/worker-argv.js';
import { resolveReasoningLevel } from '../src/lib/reasoning.js';
import * as agyModule from '../src/providers/agy/provider.mjs';

const { connectors } = agyModule;
import { logMeterRead } from '../src/meters/registry.js';

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));
const AGY_DIR = join(REPO, 'src', 'providers', 'agy');
const MODELS_TXT = readFileSync(join(REPO, 'tests', 'fixtures', 'agy', 'models-1.5.22.txt'), 'utf8');
const template = () => JSON.parse(readFileSync(join(AGY_DIR, 'connector.json'), 'utf8'));

async function setup() {
  const [agy, claude] = connectors({ template: template() });
  const provider = { name: 'agy', module: agyModule, ctx: { now: () => Date.now() } };
  const executor = async () => MODELS_TXT;
  const discoveries = {
    agy: await discoverConnectorModels(agy, { provider, providerExecutor: executor }),
    'agy:claude': await discoverConnectorModels(claude, { provider, providerExecutor: executor }),
  };
  return { agy, claude, discoveries };
}

const poolFor = (connector) => ({
  name: connector.name, connector, enabled: true, pace: 0, costRank: connector.costRank,
  lanes: connector.lanes, capabilities: connector.capabilities,
});

test('agy 1.5.22 discovery: agy lists Neon, Carbon and Hydrogen; agy:claude folds the Claude 5.5 effort ids', async () => {
  const { discoveries } = await setup();
  const ids = (pool) => discoveries[pool].models.map((m) => m.id).sort();
  assert.deepEqual(ids('agy'), ['gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-4-neon']);
  assert.deepEqual(ids('agy:claude'), ['claude-opus-5-5', 'claude-sonnet-5-5']);
  const sonnet = discoveries['agy:claude'].models.find((m) => m.id === 'claude-sonnet-5-5');
  assert.deepEqual(sonnet.reasoningLevels, ['low', 'medium', 'high']);
});

test('agy:claude pins a model agy 1.5.22 still serves, and sends its effort level', async () => {
  const { claude } = await setup();
  assert.equal(claude.model, 'claude-sonnet-5-5');
  const i = claude.spawn.cmd.indexOf('--model');
  assert.equal(claude.spawn.cmd[i + 1], 'claude-sonnet-5-5');
  const argv = argvWithModel(claude, { taskFile: '/w/task.md', cwd: '/w' }, 'claude-opus-5-5', null, { applied: 'medium' });
  const at = (flag) => argv[argv.indexOf(flag) + 1];
  assert.equal(at('--model'), 'claude-opus-5-5');
  assert.equal(at('--effort'), 'medium');
});

test('agy:claude keeps the 18 Nov rules on 5.5: no high pick, Opus medium, Sonnet low, at a frugal effort', async () => {
  const { agy, claude, discoveries } = await setup();
  const report = buildStrategy({
    connectors: { agy, 'agy:claude': claude },
    pools: [poolFor(agy), poolFor(claude)],
    state: {},
    discoveries,
  });
  const pick = (pool, tier) => report.providerSuggestions[pool][tier].recommended?.model ?? null;
  assert.deepEqual(['high', 'medium', 'low'].map((t) => pick('agy:claude', t)), [null, 'claude-opus-5-5', 'claude-sonnet-5-5']);
  // Gemini stays on Hydrogen; Neon is listed and selectable but not suggested yet.
  assert.deepEqual(['high', 'medium', 'low'].map((t) => pick('agy', t)), ['gemini-4-hydrogen', 'gemini-4-hydrogen', 'gemini-4-hydrogen']);
  const neon = discoveries.agy.models.find((m) => m.id === 'gemini-4-neon');
  assert.equal(neon.autoRecommend, false);
  const level = (tier, model) => resolveReasoningLevel({ connector: claude, tier, model, strategy: { lastReport: { discoveries } } }).applied;
  assert.equal(level('medium', 'claude-opus-5-5'), 'medium');
  assert.equal(level('low', 'claude-sonnet-5-5'), 'low');
});

test('the fallback model list is what agy 1.5.22 lists, folded to base ids', () => {
  const [agy, claude] = connectors({ template: template() });
  assert.deepEqual(agy.knownModels, ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen']);
  assert.deepEqual(claude.knownModels, ['claude-opus-5-5', 'claude-sonnet-5-5']);
});

test('a failed meter read logs its reason next to the code, cut to one short line', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bs-reads-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  logMeterRead(dir, 'agy', { ok: false, error: 'cli_error', detail: `agy /usage exited 1: ${'x'.repeat(300)}\nsecond line` });
  logMeterRead(dir, 'agy', { ok: true });
  const [bad, good] = readFileSync(join(dir, 'reads.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(bad.error, 'cli_error');
  assert.ok(bad.detail.startsWith('agy /usage exited 1: xxx'), bad.detail);
  assert.ok(bad.detail.length <= 160 && !bad.detail.includes('\n'), bad.detail);
  assert.equal('detail' in good, false);
});

test('agy:claude prices the Claude 5.5 models it now runs, at the rates the claude-code connector carries', async () => {
  const { modelProfile } = await import('../src/lib/usage.js');
  const [, claude] = connectors({ template: template() });
  const ref = JSON.parse(readFileSync(join(REPO, 'src', 'providers', 'claude-code', 'connector.json'), 'utf8'));
  for (const model of ['claude-opus-5-5', 'claude-sonnet-5-5']) {
    const row = modelProfile(claude, model);
    assert.ok(row?.pricing, `${model} has no price on agy:claude`);
    assert.deepEqual(row.pricing, modelProfile(ref, model).pricing, model);
  }
  // The pinned default is priced too.
  assert.ok(modelProfile(claude, null)?.pricing);
});
