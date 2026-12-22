import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runStepRequest, runStepProgram } from '../src/lib/run-step.js';
import { normaliseProgramV3, storedProgramV3, PROGRAM_V3_SCHEMA_VERSION } from '../src/workflow/program-v3.js';
import { connectorForStep } from '../src/lib/worker-argv.js';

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
