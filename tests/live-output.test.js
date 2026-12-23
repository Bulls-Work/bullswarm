import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLiveOutput, LIVE_OUTPUT_CHARS } from '../src/lib/live-output.js';
import { runDelegate } from '../src/lib/run-delegate.js';

const pause = (ms) => new Promise((done) => { setTimeout(done, ms); });

test('many changes in a row are one write now and one at the end of the interval, with the newest text', async () => {
  const written = [];
  let text = '';
  let reads = 0;
  const live = createLiveOutput('out.md', () => { reads += 1; return text; }, { everyMs: 60, write: (file, body) => written.push([file, body]) });
  for (let i = 1; i <= 500; i += 1) { text = `step ${i}`; live.changed(); }
  assert.deepEqual(written, [['out.md', 'step 1']], 'the first change is written at once');
  await pause(200);
  assert.deepEqual(written, [['out.md', 'step 1'], ['out.md', 'step 500']]);
  assert.equal(reads, 2, 'the text is put together only when it is written');
  live.changed();
  assert.equal(written.length, 2, 'the same text is not written again');
});

test('close writes what is still due and nothing after it', async () => {
  const written = [];
  let text = 'one';
  const live = createLiveOutput('out.md', () => text, { everyMs: 40, write: (_file, body) => written.push(body) });
  live.changed();
  text = 'two';
  live.changed();
  live.close();
  assert.deepEqual(written, ['one', 'two']);
  text = 'three';
  live.changed();
  live.close();
  await pause(120);
  assert.deepEqual(written, ['one', 'two'], 'the final answer is never overwritten by a late preview');
});

test('a failing write or a missing file name costs nothing', () => {
  const live = createLiveOutput('out.md', () => 'text', { write: () => { throw new Error('disk full'); } });
  live.changed();
  live.close();
  const none = createLiveOutput(null, () => { throw new Error('asked'); });
  none.changed();
  none.close();
});

// 40 photos of 100,000 letters each, then the answer.
const PHOTOS = `
const photo = 'A'.repeat(100000);
let i = 0;
const next = () => {
  if (i < 40) { console.log(JSON.stringify({ type: 'tool', id: 't' + i, name: 'read', command: 'photo ' + i, data: photo })); i += 1; setTimeout(next, 5); }
  else console.log(JSON.stringify({ type: 'response', id: 'r', text: 'Forty photos read.' }));
};
next();`;

function photoReader(strategy) {
  return {
    name: 'fixture-photos',
    spawn: { cmd: [process.execPath, '-e', PHOTOS] },
    authSignatures: [],
    outputExtraction: { strategy },
    ...(strategy === 'event-stream' ? { eventStream: {
      format: 'jsonl',
      rules: [
        { rootMatch: { path: 'type', equals: 'tool' }, idPaths: ['id'], kindPaths: ['name'], summaryPaths: ['command'] },
        { rootMatch: { path: 'type', equals: 'response' }, idPaths: ['id'], kind: 'response', summaryPaths: ['text'], status: 'completed' },
      ],
      output: [{ match: { path: 'type', equals: 'response' }, path: 'text', mode: 'last' }],
    } } : {}),
  };
}

for (const strategy of ['event-stream', 'stdout', 'stdout-tail']) {
  test(`a worker that reads photos does not put them all into its out file (${strategy})`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bullswarm-live-output-'));
    const outFile = join(dir, 'out-act-1.md');
    let largest = 0;
    let looks = 0;
    const look = () => { looks += 1; if (existsSync(outFile)) largest = Math.max(largest, statSync(outFile).size); };
    try {
      const obs = await runDelegate(photoReader(strategy), join(dir, 'task-act-1.md'), dir, {
        timeoutSec: 60, outFile, onAgentEvent: look, onStdoutChunk: look,
      });
      look();
      assert.equal(obs.exitCode, 0, obs.stderr);
      assert.ok(looks > 40, 'looked at every event');
      assert.ok(largest > 0 && largest <= LIVE_OUTPUT_CHARS, `at most ${LIVE_OUTPUT_CHARS}, was ${largest}`);
      assert.ok(obs.stdout.length > 4_000_000, 'the whole record is still there for the final answer');
      const left = readFileSync(outFile, 'utf8');
      if (strategy === 'event-stream') assert.equal(left, 'Forty photos read.');
      else assert.match(left, /Forty photos read\."}\n$/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
