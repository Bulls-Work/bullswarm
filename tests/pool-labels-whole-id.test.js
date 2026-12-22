import './home-guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { clearPoolLabelCache, setPoolLabel, withPoolLabels } from '../src/lib/pool-labels.js';

test('a label renames only the whole pool id, never a longer pool that starts with it', () => {
  const home = mkdtempSync(join(tmpdir(), 'bullswarm-labels-'));
  try {
    setPoolLabel(home, 'claude-code', 'claude-personal', ['claude-code', 'claude-code:wati', 'claude-code:kipwise']);
    setPoolLabel(home, 'claude-code:wati', 'claude-code:w', ['claude-code', 'claude-code:wati', 'claude-code:kipwise']);
    clearPoolLabelCache(home);
    assert.equal(
      withPoolLabels('OK [claude-code:kipwise] · claude-code:wati busy · claude-code held. route: claude-code only', home),
      'OK [claude-code:kipwise] · claude-code:w busy · claude-personal held. route: claude-personal only',
    );
  } finally { rmSync(home, { recursive: true, force: true }); }
});
