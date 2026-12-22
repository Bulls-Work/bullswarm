// An agy:claude model id that already names its effort (claude-opus-5-5-high,
// as agy 1.5.22+ lists it and as a discovery stored by 0.41.0 keeps it) must
// not get a second level from --effort: agy 1.5.24 refuses the pair
// ('invalid model selection (--model "claude-opus-5-5-high" --effort
// "medium"): --model claude-opus-5-5-high conflicts with --effort=medium',
// spot-check run yxxnbi, 5 Dec 02:07Z). The base id keeps its --effort, and
// discovery still folds the suffixed ids into base ids with their levels.

import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';

import { discoverConnectorModels } from '../src/lib/strategy.js';
import { argvWithModel } from '../src/lib/worker-argv.js';
import { resolveReasoningLevel } from '../src/lib/reasoning.js';
import * as agyModule from '../src/providers/agy/provider.mjs';

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));
const AGY_DIR = join(REPO, 'src', 'providers', 'agy');
const MODELS_TXT = readFileSync(join(REPO, 'tests', 'fixtures', 'agy', 'models-1.5.22.txt'), 'utf8');
const template = () => JSON.parse(readFileSync(join(AGY_DIR, 'connector.json'), 'utf8'));
const [, claude] = agyModule.connectors({ template: template() });

// What 0.41.0 stored for agy:claude: the ids as listed, with no levels.
const storedBy041 = {
  lastReport: {
    discoveries: {
      'agy:claude': {
        models: ['low', 'medium', 'high'].flatMap((level) => [
          { id: `claude-opus-5-5-${level}` }, { id: `claude-sonnet-5-5-${level}` },
        ]),
      },
    },
  },
};

test('agy:claude: an id that names its effort gets no --effort, whatever the tier asks', () => {
  for (const tier of ['high', 'medium', 'low']) {
    for (const model of ['claude-opus-5-5-high', 'claude-sonnet-5-5-low', 'claude-opus-5-5-medium']) {
      const record = resolveReasoningLevel({ connector: claude, tier, model, strategy: storedBy041 });
      assert.equal(record.applied, null, `${tier} ${model}: ${JSON.stringify(record)}`);
      assert.equal(record.source, 'skipped-model');
      const argv = argvWithModel(claude, { taskFile: '/w/task.md', cwd: '/w' }, model, null, record);
      assert.ok(!argv.includes('--effort'), argv.join(' '));
      assert.equal(argv[argv.indexOf('--model') + 1], model);
    }
  }
});

test('agy:claude: the base id still takes the tier\'s --effort', () => {
  const record = resolveReasoningLevel({ connector: claude, tier: 'medium', model: 'claude-opus-5-5', strategy: {} });
  assert.equal(record.applied, 'medium');
  const argv = argvWithModel(claude, { taskFile: '/w/task.md', cwd: '/w' }, 'claude-opus-5-5', null, record);
  assert.equal(argv[argv.indexOf('--effort') + 1], 'medium');
});

test('agy:claude: discovery still folds the effort ids into base ids with their levels; GPT-OSS ids stay as listed', async () => {
  const provider = { name: 'agy', module: agyModule, ctx: { now: () => Date.now() } };
  const report = await discoverConnectorModels(claude, { provider, providerExecutor: async () => MODELS_TXT });
  const opus = report.models.find((m) => m.id === 'claude-opus-5-5');
  assert.deepEqual(opus?.reasoningLevels, ['low', 'medium', 'high']);
  assert.ok(!report.models.some((m) => /^claude-.+-(?:low|medium|high)$/.test(m.id)), JSON.stringify(report.models.map((m) => m.id)));
  const listed = agyModule.parseAgyModels('gpt-oss-120b-medium\tGPT-OSS 120B (Medium)\n', claude);
  assert.deepEqual(listed.map((m) => [m.id, m.reasoningLevels]), [['gpt-oss-120b-medium', undefined]]);
});
