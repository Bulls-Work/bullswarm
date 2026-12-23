// The dashboard relabels pool ids before drawing: whole ids only, so a label
// for `claude-code` does not turn `claude-code:aurora` into `claude-personal:aurora`
// (the owner's Budget tab, 14 Dec 2026).
import './home-guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderDashboardPage } from '../src/workflow/dashboard-render.js';
import { relabelPoolIds } from '../src/lib/pool-labels.js';

test('relabelPoolIds replaces whole ids only, longest first', () => {
  const labels = [['claude-code', 'claude-personal'], ['claude-code:wren', 'claude-code:w']];
  assert.equal(relabelPoolIds('claude-code', labels), 'claude-personal');
  assert.equal(relabelPoolIds('claude-code:aurora', labels), 'claude-code:aurora');
  assert.equal(relabelPoolIds('claude-code:wren', labels), 'claude-code:w');
  assert.equal(relabelPoolIds('kept out: claude-code, claude-code:copper', labels), 'kept out: claude-personal, claude-code:copper');
});

test('the dashboard Budget page labels claude-code but leaves claude-code:aurora as it is', () => {
  const row = (name) => ({ name, windows: [], subscription: null, spend: null });
  const model = {
    runs: [],
    pools: [
      { name: 'claude-code', poolLabel: 'claude-personal' },
      { name: 'claude-code:aurora', poolLabel: 'claude-code:aurora' },
    ],
    budget: { rows: [row('claude-code'), row('claude-code:aurora')], notes: [] },
  };
  const { lines } = renderDashboardPage(model, { page: 'budget', width: 130, height: 40 });
  const text = lines.join('\n');
  assert.match(text, /claude-personal/);
  assert.match(text, /claude-code:aurora/);
  assert.doesNotMatch(text, /claude-personal:aurora/);
});
