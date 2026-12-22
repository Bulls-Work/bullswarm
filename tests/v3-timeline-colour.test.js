// The Run timeline's gate and loop rows colour their glyph by role. A
// cancelled row is red, as a cancelled step or run is everywhere else on the
// dashboard (run-view.js, step-view.js, home-model.js), not dim like a
// row with no role.

import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.BULLSWARM_UNICODE = '1';
delete process.env.BULLSWARM_ASCII;
const { controlRowLines } = await import('../src/workflow/v3-timeline.js');
const { tint } = await import('../src/workflow/dashboard-ansi.js');

const row = (role, type = 'gate') => ({ type, role, glyph: '■', text: `gate approve · ${role}`, at: '2026-12-01T10:00:00.000Z' });

test('a cancelled gate or loop row paints its glyph red, like a blocked one', () => {
  const red = tint('■', 'red');
  assert.notEqual(red, '■', 'colour is on in this test');
  assert.ok(controlRowLines(row('blocked'), 80)[0].text.includes(red));
  assert.ok(controlRowLines(row('cancelled'), 80)[0].text.includes(red), JSON.stringify(controlRowLines(row('cancelled'), 80)[0].text));
});

test('a cancelled loop row is red too: the colour does not depend on the row type', () => {
  const red = tint('■', 'red');
  assert.ok(controlRowLines(row('cancelled', 'loop'), 80)[0].text.includes(red));
});

