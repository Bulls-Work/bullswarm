// Command Code accepts a different set of --effort levels per model, and
// refuses any other level before the model runs. Measured 2026-12-04 against
// command-code 1.86.3 (`--effort bogus` on each listed model):
//   deepseek/deepseek-v4.1-flash  Unknown effort "bogus". Supported: off, low, high, max.
//   google/gemini-4-neon          Unknown effort "bogus". Supported: low, medium, high, xhigh.
//   moonshotai/kimi-k2.6          Kimi K2.6 has no adjustable reasoning effort.   (exit 1)
// The connector declared one list for every model (low..max), so a medium-tier
// step on deepseek-v4.1-flash sent `--effort medium` and failed at once
// (14 attempts, 1-4 Dec). Discovery now asks each model and records its levels.

import './home-guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  discoverModels,
  parseEffortProbe,
} from '../providers/contrib/command-code/provider.mjs';
import { resolveReasoningLevel } from '../src/lib/reasoning.js';
import { argvWithModel } from '../src/lib/worker-argv.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const connector = JSON.parse(readFileSync(path.join(here, '../providers/contrib/command-code/connector.json'), 'utf8'));
const listing = readFileSync(path.join(here, 'fixtures/command-code/list-models-1.86.3.txt'), 'utf8');

const PROBES = {
  'deepseek/deepseek-v4.1-flash': { stdout: '', stderr: 'Unknown effort "bullswarm-probe". Supported: off, low, high, max.\n', exitCode: 1 },
  'google/gemini-4-neon': { stdout: '', stderr: 'Unknown effort "bullswarm-probe". Supported: low, medium, high, xhigh.\n', exitCode: 1 },
  'moonshotai/kimi-k2.6': { stdout: '', stderr: 'Kimi K2.6 has no adjustable reasoning effort.\n', exitCode: 1 },
};

function fakeExecutor(calls) {
  return async (request) => {
    calls.push(request);
    if (request.args.includes('--list-models')) return { stdout: listing, stderr: '', exitCode: 0 };
    const model = request.args[request.args.indexOf('--model') + 1];
    if (PROBES[model]) return PROBES[model];
    if (model === 'tencent/hy4') throw new Error('timeout');
    return { stdout: 'something else', stderr: '', exitCode: 0 };
  };
}

test('parseEffortProbe reads the CLI refusal onto the common scale', () => {
  assert.deepEqual(parseEffortProbe(PROBES['deepseek/deepseek-v4.1-flash'].stderr), ['low', 'high', 'max']);
  assert.deepEqual(parseEffortProbe(PROBES['google/gemini-4-neon'].stderr), ['low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(parseEffortProbe(PROBES['moonshotai/kimi-k2.6'].stderr), []);
  assert.deepEqual(parseEffortProbe('Unknown effort "x". Supported: off, high.'), ['high']);
  assert.equal(parseEffortProbe('OK'), null);
  assert.equal(parseEffortProbe(''), null);
});

test('discoverModels lists the models and records each one\'s effort levels', async () => {
  const calls = [];
  const result = await discoverModels(connector, { executor: fakeExecutor(calls) });
  const byId = Object.fromEntries(result.models.map((model) => [model.id, model]));
  assert.ok(result.models.length > 80, `listed ${result.models.length}`);
  assert.deepEqual(byId['deepseek/deepseek-v4.1-flash'].reasoningLevels, ['low', 'high', 'max']);
  assert.deepEqual(byId['google/gemini-4-neon'].reasoningLevels, ['low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(byId['moonshotai/kimi-k2.6'].reasoningLevels, []);
  // A probe that failed or said something unexpected leaves the connector's list in charge.
  assert.equal('reasoningLevels' in byId['tencent/hy4'], false);
  assert.equal('reasoningLevels' in byId['xai/grok-4.7'], false);
  assert.equal(byId.cmd, undefined);
  assert.deepEqual(result.command, ['command-code', '--list-models']);
  // Every probe is a refused level: it never reaches a model, and caps itself at one turn anyway.
  const probes = calls.filter((call) => call.args.includes('--effort'));
  assert.equal(probes.length, result.models.length);
  for (const probe of probes) {
    assert.equal(probe.args[probe.args.indexOf('--effort') + 1], 'bullswarm-probe');
    assert.equal(probe.args[probe.args.indexOf('--max-turns') + 1], '1');
    assert.ok(probe.args.includes('--no-session'));
  }
});

test('discoverModels refuses to spawn the real CLI under node --test', async () => {
  await assert.rejects(discoverModels(connector), /not run under node --test/);
});

test('a medium step on deepseek-v4.1-flash is clamped down, not sent as medium', () => {
  const strategy = {
    reasoning: { pools: { 'command-code': { medium: 'medium' } } },
    lastReport: { discoveries: { 'command-code': { models: [
      { id: 'deepseek/deepseek-v4.1-flash', reasoningLevels: ['low', 'high', 'max'] },
      { id: 'moonshotai/kimi-k2.6', reasoningLevels: [] },
    ] } } },
  };
  const ds = resolveReasoningLevel({ connector, tier: 'medium', model: 'deepseek/deepseek-v4.1-flash', strategy });
  assert.deepEqual(ds, { requested: 'medium', applied: 'low', source: 'strategy-pool', clamped: true });
  const kimi = resolveReasoningLevel({ connector, tier: 'medium', model: 'moonshotai/kimi-k2.6', strategy });
  assert.equal(kimi.applied, null);
  const argv = argvWithModel(connector, { taskFile: '/t/task.md', cwd: '/t' }, 'moonshotai/kimi-k2.6', null, kimi);
  assert.equal(argv.includes('--effort'), false, argv.join(' '));
});

test('section headers in the listing are not taken for models', async () => {
  const result = await discoverModels(connector, { executor: fakeExecutor([]) });
  const ids = result.models.map((model) => model.id);
  for (const header of ['Stealth', 'Amazon', 'Subquadratic', 'Google', 'cmd']) {
    assert.equal(ids.includes(header), false, header);
  }
  assert.ok(ids.includes('claude-sonnet-5-5'));
  assert.ok(ids.includes('gpt-6-luna'));
});

test('a probe budget that runs out is reported, not silent', async () => {
  let clock = 0;
  const executor = async (request) => {
    if (request.args.includes('--list-models')) return { stdout: listing, stderr: '', exitCode: 0 };
    clock += 1000; // each probe takes a second on this fake clock
    return PROBES['deepseek/deepseek-v4.1-flash'];
  };
  const result = await discoverModels(connector, { executor, concurrency: 1, budgetMs: 5000, now: () => clock });
  assert.equal(result.probes.total, result.models.length);
  assert.equal(result.probes.answered, 5);
  assert.equal(result.probes.skippedForTime, result.models.length - 5);
  const full = await discoverModels(connector, { executor: fakeExecutor([]) });
  assert.equal(full.probes.skippedForTime, 0);
  assert.equal(full.probes.answered + full.probes.unanswered, full.probes.total);
});

test('the strategy discovery keeps the probe summary', async () => {
  const { discoverConnectorModels } = await import('../src/lib/strategy.js');
  const discovery = await discoverConnectorModels(connector, {
    provider: { module: { discoverModels } },
    providerExecutor: fakeExecutor([]),
  });
  assert.equal(discovery.error, null);
  assert.equal(discovery.probes.total, discovery.models.length);
  assert.deepEqual(discovery.models.find((model) => model.id === 'deepseek/deepseek-v4.1-flash').reasoningLevels, ['low', 'high', 'max']);
});
