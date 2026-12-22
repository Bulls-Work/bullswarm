import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fleetPickAction, FLEET_PICK_LANES } from '../src/workflow/usage-view.js';
import { buildCheckRefusal } from '../src/workflow/dispatch-pools.js';

// Standing order 16 (8 Dec 2026): every build carries --check, so Fleet's
// `next pick` previews a checked build. Unchecked, a pool with
// buildsNeedCheck (Manus, Workers AI) was always left out of the preview
// while real builds could go to it.
const checkOnly = { name: 'manus', connector: { buildsNeedCheck: true } };

test('Fleet previews each build tier as a checked build', () => {
  for (const [effort, lane] of Object.entries(FLEET_PICK_LANES)) {
    const action = fleetPickAction(effort, lane);
    assert.equal(action.lane, lane);
    assert.equal(action.effort, effort);
    assert.equal(buildCheckRefusal(checkOnly, action), null, `${effort} ${lane} must not be refused by a check-only pool`);
  }
});

test('the preview check is never run: a command that does nothing', () => {
  const action = fleetPickAction('medium', 'build');
  assert.deepEqual(action.evidence.map((e) => e.type), ['command']);
});

test('chore previews carry no check (the gate is for builds only)', () => {
  assert.equal(fleetPickAction('low', 'chore').evidence, undefined);
});
