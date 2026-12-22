import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runStepRequest, runStepProgram } from '../src/lib/run-step.js';
import { normaliseProgramV3, storedProgramV3, PROGRAM_V3_SCHEMA_VERSION } from '../src/workflow/program-v3.js';
import { connectorForStep } from '../src/lib/worker-argv.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { previewStepPick } from '../src/workflow/pick-preview.js';
import { connectedToolsAdvisories } from '../src/workflow/cli-pool-checks.js';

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
