// The spinner tick (every 400 ms) rebuilt the whole page even when nothing on
// it spins: on an idle Runs page that was most of the dashboard's idle CPU
// (profile 28 Nov: Runs page 11-22%, target under 10%). A tick now paints only
// when the last frame shows a spinner.
import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { runDashboard } from '../src/workflow/dashboard.js';

class FakeInput extends EventEmitter {
  isTTY = true;
  setRawMode() {}
  resume() {}
  pause() {}
}
class FakeOutput extends EventEmitter {
  isTTY = true;
  columns = 120;
  rows = 30;
  write() {}
}
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function emptyHome() {
  const home = mkdtempSync(join(tmpdir(), 'bsw-idle-spin-'));
  mkdirSync(join(home, 'workflows'), { recursive: true });
  // A configured home: the dashboard opens on Home instead of setup.
  writeFileSync(join(home, 'config.json'), JSON.stringify({ setupComplete: true }));
  return { home, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

test('an idle Runs page is not rebuilt on every spinner tick', async () => {
  const { home, cleanup } = emptyHome();
  try {
    const input = new FakeInput();
    const output = new FakeOutput();
    let frames = 0;
    const running = runDashboard(home, {
      input, output, refreshMs: 60_000, spinnerMs: 20,
      autoReprice: false, autoPrune: false, openSetupTui: async () => {},
      // The temp home stands in for HOME too, so integrationStatus reads no
      // real ~/.claude, ~/.codex or ~/.gemini file (Opus review tin7ma).
      homeDir: home,
      // No real meter reads (review gbawma).
      loadUsage: async () => ({ pools: [], assignments: [], rungs: [], capturedAt: null }),
      onFrame: () => { frames += 1; },
    });
    await wait(50);
    input.emit('data', Buffer.from('r'));
    await wait(30);
    const before = frames;
    await wait(300);
    const ticksPainted = frames - before;
    input.emit('data', Buffer.from('q'));
    assert.equal(await running, 0);
    assert.ok(before >= 2, `the opening frame and the Runs page were painted (${before})`);
    assert.ok(ticksPainted <= 1, `about 15 spinner ticks rebuilt the idle page ${ticksPainted} times`);
  } finally { cleanup(); }
});

// cf review nchnti (28 Nov): onFrame is an observer; one that throws must not
// turn a healthy frame into the 'display error' fallback.
test('a throwing onFrame observer does not turn a frame into an error frame', async () => {
  const { home, cleanup } = emptyHome();
  try {
    const input = new FakeInput();
    const output = new FakeOutput();
    let text = '';
    output.write = (chunk) => { text += chunk; };
    let calls = 0;
    const running = runDashboard(home, {
      input, output, refreshMs: 60_000, spinnerMs: 60_000,
      autoReprice: false, autoPrune: false, openSetupTui: async () => {},
      // The temp home stands in for HOME too, so integrationStatus reads no
      // real ~/.claude, ~/.codex or ~/.gemini file (Opus review tin7ma).
      homeDir: home,
      // No real meter reads (review gbawma).
      loadUsage: async () => ({ pools: [], assignments: [], rungs: [], capturedAt: null }),
      onFrame: () => { calls += 1; throw new Error('observer broke'); },
    });
    await wait(50);
    input.emit('data', Buffer.from('r'));
    await wait(30);
    input.emit('data', Buffer.from('q'));
    assert.equal(await running, 0);
    assert.ok(calls >= 2, `the observer saw the frames (${calls})`);
    assert.doesNotMatch(text, /display error/);
  } finally { cleanup(); }
});
