import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runStepRequest, runStepProgram } from '../src/lib/run-step.js';
import { normaliseProgramV3, stepV3Facts, storedProgramV3, PROGRAM_V3_SCHEMA_VERSION } from '../src/workflow/program-v3.js';
import { argvWithModel, connectorForStep } from '../src/lib/worker-argv.js';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { previewStepPick } from '../src/workflow/pick-preview.js';
import { connectedToolsAdvisories, pinnedPoolIssues } from '../src/workflow/cli-pool-checks.js';
import { noPoolCandidates, tierOffReasons } from '../src/workflow/dispatch-no-pool.js';
import { clonePool } from '../src/provider-kit.js';

const program = (step) => ({ schemaVersion: PROGRAM_V3_SCHEMA_VERSION, steps: [{ id: 'a', prompt: 'x', ...step }] });

test('run --connected-tools puts connectedTools: true on the run step', () => {
  const { request, error } = runStepRequest({ lane: 'analyze', 'add-dir': '.', prompt: 'x', 'connected-tools': true });
  assert.equal(error, undefined);
  assert.equal(runStepProgram(request).steps[0].connectedTools, true);
  const plain = runStepRequest({ lane: 'analyze', 'add-dir': '.', prompt: 'x' }).request;
  assert.equal('connectedTools' in runStepProgram(plain).steps[0], false, 'a run without the flag is the same request as before');
});

test('a v3 step may ask for connected tools with true only, and the stored action keeps it', () => {
  assert.equal(storedProgramV3(program({ connectedTools: true })).actions[0].connectedTools, true);
  assert.throws(() => normaliseProgramV3(program({ connectedTools: 'yes' })),
    (error) => error.issues.includes('steps[0].connectedTools must be true (leave it out to start the worker with no connected tools)'));
});

test('a step that asks for connected tools drops only the arguments its connector lists', () => {
  const connector = { name: 'claude-code:work', spawn: { cmd: ['claude', '-p', '--strict-mcp-config'] }, connectedTools: { offArgs: ['--strict-mcp-config'] } };
  assert.deepEqual(connectorForStep(connector, { connectedTools: true }).spawn.cmd, ['claude', '-p']);
  assert.equal(connectorForStep(connector, {}), connector);
  assert.deepEqual(connector.spawn.cmd, ['claude', '-p', '--strict-mcp-config'], 'the pool itself is unchanged');
});

test('run --dry-run shows the worker argv with the opt-in applied', async () => {
  const home = mkdtempSync(join(tmpdir(), 'bs-dry-connected-'));
  try {
    const pool = {
      name: 'claude-code:work', lanes: ['analyze', 'build', 'chore'], enabled: true,
      spawn: { cmd: ['claude', '-p', '--strict-mcp-config'] }, connectedTools: { offArgs: ['--strict-mcp-config'] },
    };
    const step = { id: 'work', role: 'produce', lane: 'analyze', effort: 'low' };
    const asked = await previewStepPick({ action: { ...step, connectedTools: true }, pools: [pool], bullswarmDir: home, coreState: { decisionLog: [] }, targetDir: home });
    assert.equal(asked.ok, true, asked.why);
    assert.equal(asked.pick.command.includes('--strict-mcp-config'), false, asked.pick.command.join(' '));
    const plain = await previewStepPick({ action: step, pools: [pool], bullswarmDir: home, coreState: { decisionLog: [] }, targetDir: home });
    assert.equal(plain.pick.command.includes('--strict-mcp-config'), true, 'without the opt-in the argv keeps them off');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('plan validate advises when a step asks for connected tools and no enabled pool can start them', () => {
  const named = { name: 'claude-code:work', enabled: true, connectedTools: { offArgs: ['--strict-mcp-config'] } };
  const other = { name: 'codex', enabled: true };
  const actions = [{ id: 'a', connectedTools: true }, { id: 'b' }];
  const advice = connectedToolsAdvisories(actions, [other, { ...named, enabled: false }]);
  assert.deepEqual(advice.map((item) => [item.code, item.actionId]), [['connected-tools-no-pool', 'a']]);
  assert.match(advice[0].message, /no enabled pool can start them: only a named Claude login \(claude-code:<name>\) can/);
  assert.deepEqual(connectedToolsAdvisories(actions, [other, named]), [], 'a named Claude login can take it');
  assert.deepEqual(connectedToolsAdvisories([{ id: 'b' }], [other]), [], 'a step that does not ask gets no advice');
});

const OFF = '--strict-mcp-config';
const LANES = ['analyze', 'build', 'chore'];
const tiered = (name, extra = {}) => ({
  name, enabled: true, lanes: LANES,
  connector: { name, spawn: { cmd: ['fake'] }, modelSelection: { flag: '--model' }, ...extra },
  strategyAssignments: { high: { pool: name, model: 'm' } },
  strategyConfiguredTiers: ['low'], // set up, with no model: the pool lacks the low tier
});
const login = (name) => tiered(name, { connectedTools: { offArgs: [OFF] } });

test('a custom provider cloned from the packaged claude-code connector starts no connected tools', () => {
  const template = JSON.parse(readFileSync(new URL('../src/providers/claude-code/connector.json', import.meta.url), 'utf8'));
  const pool = clonePool(template, { name: 'mygw', model: 'm', env: { CLAUDE_CONFIG_DIR: '/homes/mygw' } });
  const argv = argvWithModel(pool, { taskFile: '/t/task.md', outFile: '/t/out.md', cwd: '/work' });
  assert.equal(argv.filter((arg) => arg === OFF).length, 1, argv.join(' '));
  assert.deepEqual(argv.slice(argv.indexOf('--model'), argv.indexOf('--model') + 2), ['--model', 'm']);
});

test('plan validate advises when several named logins could take the step and its route names none', () => {
  const pools = [tiered('claude-code'), login('claude-code:client'), login('claude-code:work')];
  const step = (route) => ({ id: 'a', lane: 'analyze', effort: 'high', connectedTools: true, ...(route ? { route } : {}) });
  const advice = connectedToolsAdvisories([step(), { id: 'b', lane: 'analyze', effort: 'high' }], pools);
  assert.deepEqual(advice.map((item) => [item.code, item.actionId]), [['connected-tools-any-login', 'a']]);
  assert.match(advice[0].message, /may run on any of claude-code:client, claude-code:work, .*name the login you mean in route\.pools\.use$/);
  assert.deepEqual(connectedToolsAdvisories([step({ pools: { use: ['claude-code:work'] } })], pools), [], 'the route names the login');
  assert.deepEqual(connectedToolsAdvisories([step({ pools: { avoid: ['claude-code:client'] } })], pools), [], 'the route leaves one login');
  assert.deepEqual(connectedToolsAdvisories([step()], pools.slice(0, 2)), [], 'one login only');
  assert.deepEqual(connectedToolsAdvisories([step()], [pools[1], { ...pools[2], enabled: false }]), [], 'the other login is off');
});

test('a pool that cannot start connected tools is named with that reason, not with a missing tier', () => {
  const pools = [tiered('claude-code'), tiered('cheap', { buildsNeedCheck: true })];
  const step = { id: 'a', lane: 'build', effort: 'high', connectedTools: true };
  const reason = (name) => `${name} cannot start its login's connected tools (MCP servers) for a worker`;
  assert.deepEqual(tierOffReasons(pools, step, 'high', {}), [reason('claude-code'), reason('cheap')], 'adding a check would not start the tools');
  assert.deepEqual(tierOffReasons(pools, step, 'low', {}), [], 'a pool without the tier is not named');
  const rows = noPoolCandidates(pools, step, 'high', { lane: 'build', failedProbes: new Set(), onLane: () => true, held: [], now: Date.now() });
  assert.deepEqual(rows.map((row) => row.excluded), [reason('claude-code'), reason('cheap')]);
});

test('run --dry-run says which pools cannot start the connected tools', async () => {
  const home = mkdtempSync(join(tmpdir(), 'bs-dry-connected-none-'));
  try {
    const asked = await previewStepPick({
      action: { id: 'work', role: 'produce', lane: 'analyze', effort: 'high', connectedTools: true },
      pools: [tiered('claude-code')], bullswarmDir: home, coreState: { decisionLog: [] }, targetDir: home,
    });
    assert.equal(asked.ok, false);
    assert.match(asked.why, /^no eligible pool: claude-code cannot start its login's connected tools \(MCP servers\) for a worker; route to a named Claude login/);
    assert.doesNotMatch(asked.why, /has a model on the high tier for/, 'the pool has the tier');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('a run pinned to a pool that cannot start connected tools is refused for that, not for its tier', () => {
  const doc = (pool) => ({ config: { workerRouting: { strictPool: pool } } });
  const steps = { actions: [{ id: 'a', lane: 'analyze', effort: 'high', connectedTools: true }, { id: 'b', lane: 'analyze', effort: 'high' }] };
  const pools = [tiered('claude-code'), login('claude-code:work')];
  const issues = pinnedPoolIssues(doc('claude-code'), steps, pools);
  assert.equal(issues.length, 1);
  assert.match(issues[0], /\(a\) asks for connected tools .*the pinned pool claude-code cannot start .*; pin a named Claude login/);
  assert.deepEqual(pinnedPoolIssues(doc('claude-code:work'), steps, pools), []);
  // The tier is missing too: that is said, since taking the tools off would not help.
  const low = { actions: [{ ...steps.actions[0], effort: 'low' }] };
  assert.match(pinnedPoolIssues(doc('claude-code'), low, pools)[0], /cannot run \(disabled, or no model on the low tier\)/);
});

test('the step facts of plan validate show connectedTools only on a step that asks', () => {
  const [a, b] = storedProgramV3({ schemaVersion: PROGRAM_V3_SCHEMA_VERSION, steps: [{ id: 'a', prompt: 'x', connectedTools: true }, { id: 'b', prompt: 'y' }] }).actions;
  assert.equal(stepV3Facts(a).connectedTools, true);
  assert.equal('connectedTools' in stepV3Facts(b), false);
});
