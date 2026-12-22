// The dashboard relabels pool ids before drawing: whole ids only, so a label
// for `claude-code` does not turn `claude-code:amanda` into `claude-personal:amanda`
// (Charlie's Budget tab, 14 Dec 2026).
import './home-guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderDashboardPage } from '../src/workflow/dashboard-render.js';
import { relabelPoolIds } from '../src/lib/pool-labels.js';

test('relabelPoolIds replaces whole ids only, longest first', () => {
  const labels = [['claude-code', 'claude-personal'], ['claude-code:wati', 'claude-code:w']];
  assert.equal(relabelPoolIds('claude-code', labels), 'claude-personal');
  assert.equal(relabelPoolIds('claude-code:amanda', labels), 'claude-code:amanda');
  assert.equal(relabelPoolIds('claude-code:wati', labels), 'claude-code:w');
  assert.equal(relabelPoolIds('kept out: claude-code, claude-code:cowcow', labels), 'kept out: claude-personal, claude-code:cowcow');
});

test('the dashboard Budget page labels claude-code but leaves claude-code:amanda as it is', () => {
  const row = (name) => ({ name, windows: [], subscription: null, spend: null });
  const model = {
    runs: [],
    pools: [
      { name: 'claude-code', poolLabel: 'claude-personal' },
      { name: 'claude-code:amanda', poolLabel: 'claude-code:amanda' },
    ],
    budget: { rows: [row('claude-code'), row('claude-code:amanda')], notes: [] },
  };
  const { lines } = renderDashboardPage(model, { page: 'budget', width: 130, height: 40 });
  const text = lines.join('\n');
  assert.match(text, /claude-personal/);
  assert.match(text, /claude-code:amanda/);
  assert.doesNotMatch(text, /claude-personal:amanda/);
});
