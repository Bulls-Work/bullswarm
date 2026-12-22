// Citations checked (0.42) on `bullswarm run`: --no-citation-check turns the
// check off in the one-step program, and the --json verdict carries the
// attempt's `citations` beside `answer`. No worker runs.

import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runStepProgram, runStepRequest } from '../src/lib/run-step.js';
import { runVerdict, runVerdictLines } from '../src/workflow/run-verdict.js';
import { knownFlags } from '../src/lib/cli-flags.js';

const schema = { type: 'object', required: ['where'], properties: { where: { type: 'string' } } };

test('--no-citation-check puts citations: false on the run step; without it the step has no citations key', () => {
  const off = runStepRequest({ lane: 'analyze', prompt: 'find it', 'no-citation-check': true }, { cwd: '/tmp', answerSchema: schema });
  assert.equal(off.error, undefined);
  assert.equal(runStepProgram(off.request).steps[0].citations, false);
  const on = runStepRequest({ lane: 'analyze', prompt: 'find it' }, { cwd: '/tmp', answerSchema: schema });
  assert.equal(Object.hasOwn(runStepProgram(on.request).steps[0], 'citations'), false);
  assert.ok(knownFlags('run').has?.('no-citation-check') ?? knownFlags('run').includes('no-citation-check'));
});

test('the run verdict carries citations beside answer, and its text says how many resolved', () => {
  const citations = { checked: true, total: 2, resolved: 2, bad: [] };
  const run = {
    runId: 'wf-cite-1', shortId: 'cite1',
    state: {
      actions: [{ id: 'run', status: 'succeeded' }],
      attempts: [{ id: 'run-1', actionId: 'run', ordinal: 1, status: 'succeeded', answer: { file: '/tmp/a.json', ok: true, value: { where: 'a.js:1' }, errors: [] }, citations }],
    },
  };
  const verdict = runVerdict({ run, stepId: 'run' });
  assert.deepEqual(verdict.citations, citations);
  assert.ok(runVerdictLines(verdict, '/tmp/none').some((line) => line === 'citations: 2 of 2 resolved'));
  const plain = runVerdict({ run: { ...run, state: { ...run.state, attempts: [{ ...run.state.attempts[0], citations: undefined }] } }, stepId: 'run' });
  assert.equal(plain.citations, null);
});
