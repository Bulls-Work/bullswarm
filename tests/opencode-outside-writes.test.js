// OpenCode workers (the cf pools) that write outside the run's cwd failed
// `not-produced: no file changed` with no retry, though their writes landed:
// 39 attempts from 27 Nov to 4 Dec (failure sweep mitvr2, measured). The
// outside-writes rescue reads `toolName` and `arguments` from the stream, and
// the opencode connector's tool_use rule recorded neither, and opencode names
// the file `filePath`, which the rescue did not read. Made-up names only.

import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAgentEventDecoder } from '../src/lib/agent-events.js';
import { outsideWrites } from '../src/workflow/outside-writes.js';

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));
const opencode = JSON.parse(readFileSync(join(REPO, 'providers', 'contrib', 'opencode', 'connector.json'), 'utf8'));

// The shape of an opencode `--format json` tool_use row (part.state.input
// holds the tool's arguments; title is the path relative to the cwd).
const toolUse = (tool, input, title) => ({
  type: 'tool_use',
  timestamp: 1796400000000,
  sessionID: 'ses_example',
  part: { id: `prt_${tool}`, callID: `call_${tool}`, tool, type: 'tool', state: { status: 'completed', input, title } },
});

function streamOf(rows, file) {
  const events = [];
  const decoder = createAgentEventDecoder(opencode.eventStream, { onEvent: (event) => events.push(event) });
  decoder.push(`${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'stdout', new Date().toISOString());
  decoder.finish();
  writeFileSync(file, `${events.map((event) => JSON.stringify(event)).join('\n')}\n`);
  return events;
}

test('opencode tool calls carry their name and arguments into the stream', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bs-oc-')));
  try {
    const events = streamOf([toolUse('write', { filePath: '/w/acme/a.txt', content: 'x' }, '../acme/a.txt')], join(root, 's.jsonl'));
    const call = events.find((event) => event.kind === 'write' || event.kind === 'edit');
    assert.equal(call?.toolName, 'write', JSON.stringify(events));
    assert.equal(call?.arguments?.filePath, '/w/acme/a.txt');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('files an opencode worker wrote outside the cwd are credited, absolute or relative', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bs-oc-')));
  try {
    const cwd = join(root, 'acme-desk', 'proto');
    const other = join(root, 'acme-port', 'backend');
    const run = join(root, 'run');
    for (const dir of [cwd, other, run]) mkdirSync(dir, { recursive: true });
    const startedAtMs = Date.now() - 1000;
    writeFileSync(join(other, 'mutants.py'), 'x = 1\n');
    writeFileSync(join(other, 'notes.md'), 'y\n');
    const streamFile = join(run, 'stream-task-attempt-1.jsonl');
    streamOf([
      toolUse('write', { filePath: join(other, 'mutants.py'), content: 'x = 1\n' }, '../../acme-port/backend/mutants.py'),
      toolUse('edit', { filePath: '../../acme-port/backend/notes.md', oldString: 'a', newString: 'y' }, '../../acme-port/backend/notes.md'),
    ], streamFile);
    assert.deepEqual(outsideWrites({ streamFile, targetDir: cwd, startedAtMs }), [join(other, 'mutants.py'), join(other, 'notes.md')]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// Review a3zfps nit: with arguments now recorded, new ground reads them; the
// same opencode edit spelled relative and absolute is one target, not two.
test('the same opencode edit, relative or absolute, is not new ground twice', async () => {
  const { createNewGroundTracker } = await import('../src/lib/new-ground.js');
  const cwd = '/w/acme-desk/proto';
  let clock = 1000;
  const tracker = createNewGroundTracker({ cwd, startedAtMs: 0, now: () => clock });
  const decoder = createAgentEventDecoder(opencode.eventStream, { onEvent: (event, full) => { clock += 1000; tracker.observe(event, full); } });
  decoder.push(`${JSON.stringify(toolUse('edit', { filePath: '../../acme-port/notes.md', oldString: 'a', newString: 'b' }, 'x'))}\n`, 'stdout', '2026-12-04T00:00:01.000Z');
  const first = tracker.lastAt();
  decoder.push(`${JSON.stringify(toolUse('edit', { filePath: '/w/acme-port/notes.md', oldString: 'a', newString: 'b' }, 'x'))}\n`, 'stdout', '2026-12-04T00:00:02.000Z');
  decoder.finish();
  assert.equal(tracker.lastAt(), first, 'a repeat under another spelling is not new ground');
});
