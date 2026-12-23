import './home-guard.mjs';
import { BoundedCapture } from '../src/lib/bounded-capture.js';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { hideKeys, stripControls, terminalLine, terminalText } from '../src/lib/terminal-text.js';
import { runVerdictLines } from '../src/workflow/run-verdict.js';
import { makeOwnerOnlyDir } from '../src/lib/private-dir.js';
import { runGoalDir } from '../src/workflow/runs-cli.js';
import { BAD_SIGN_IN_KEY, badSignInKey, bearerJson } from '../src/provider-kit.js';
import { poolsWithoutEnvValues } from '../src/lib/pools-cache.js';
import { renderDashboardPage } from '../src/workflow/dashboard-render.js';

// Made-up keys, built from parts.
const filler = 'Q7x' + 'a1B2c3D4e5F6g7H8j9K0mN';
const KEYS = {
  anthropic: 'sk-' + 'ant-' + filler,
  plain: 'sk-' + filler,
  github: 'gh' + 'p_' + filler,
  githubPat: 'github' + '_pat_' + filler,
  aws: 'AK' + 'IA' + 'ABCDEFGHIJKLMNOP',
  slack: 'xo' + 'xb-' + '1234567890-abcdef',
  google: 'AI' + 'za' + 'B'.repeat(35),
  bearer: 'Bear' + 'er ' + filler,
  pem: '-----BEGIN ' + 'PRIVATE KEY-----\nMIIabc\n-----END ' + 'PRIVATE KEY-----',
};

test('worker text is printed without escape sequences, control characters or direction marks', () => {
  const esc = '\u001b';
  const text = `a${esc}[31mred${esc}[0m ${esc}]0;title\u0007${esc}]52;c;Zm9v${esc}\\ ${esc}[2J${esc}Pdcs${esc}\\ x\u202ey\u2066z\r\n\tnext\u0000\u009b1m`;
  assert.equal(stripControls(text), 'ared   xyz\n\tnext');
  assert.equal(terminalLine('one\ntwo\tthree'), 'one two three');
  assert.equal(stripControls('plain words stay: héllo, 日本'), 'plain words stay: héllo, 日本');
});

test('keys of well-known shape are shown as [hidden key]; ordinary text stays', () => {
  for (const [kind, key] of Object.entries(KEYS)) {
    const shown = hideKeys(`before ${key} after`);
    assert.ok(!shown.includes(key), kind);
    assert.match(shown, /\[hidden key\]/, kind);
    assert.match(shown, /^before .*after$/s, kind);
  }
  const ordinary = 'uses sk-learn, commit 3f2a9c1d4b5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a, id 123e4567-e89b-12d3-a456-426614174000, task-abcdefghijklmnopqrstuvwxyz';
  assert.equal(hideKeys(ordinary), ordinary);
  assert.equal(terminalText(`x ${KEYS.anthropic}`), 'x [hidden key]');
});

test('a run verdict prints the worker reason without control characters or keys', () => {
  const lines = runVerdictLines({ ok: false, why: `failed \u001b]0;owned\u0007${KEYS.github}`, notDone: { count: 1, items: ['\u001b[2Jitem'] } });
  const all = lines.join('\n');
  assert.ok(!all.includes('\u001b'), all);
  assert.ok(!all.includes(KEYS.github), all);
  assert.match(all, /FAIL failed \[hidden key\]/);
  assert.match(all, /not done: item/);
});

test('folders Bullswarm makes are owner-only; existing folders keep their rights', () => {
  const root = mkdtempSync(join(tmpdir(), 'owner-only-'));
  try {
    const made = join(root, 'home', 'workflows', 'wf-x');
    assert.equal(makeOwnerOnlyDir(made), true);
    assert.equal(statSync(made).mode & 0o777, 0o700);
    const old = join(root, 'old');
    mkdirSync(old, { mode: 0o755 });
    assert.equal(makeOwnerOnlyDir(old), false);
    assert.equal(statSync(old).mode & 0o777, 0o755);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('runs delete finds goals/<runId> only as a real folder inside the goals folder', () => {
  const home = mkdtempSync(join(tmpdir(), 'goal-dir-'));
  try {
    const goals = join(home, 'goals');
    mkdirSync(join(goals, 'wf-abc-123456'), { recursive: true });
    writeFileSync(join(goals, 'wf-abc-123456', 'request.json'), '{}');
    assert.equal(runGoalDir(home, 'wf-abc-123456'), join(goals, 'wf-abc-123456'));
    assert.equal(runGoalDir(home, 'wf-none-000000'), null);
    assert.equal(runGoalDir(home, '../goals'), null);
    assert.equal(runGoalDir(home, '..'), null);
    const outside = join(home, 'outside');
    mkdirSync(outside);
    symlinkSync(outside, join(goals, 'wf-link-654321'));
    assert.equal(runGoalDir(home, 'wf-link-654321'), null);
    assert.ok(lstatSync(join(goals, 'wf-link-654321')).isSymbolicLink());
    assert.ok(existsSync(outside));
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('a sign-in key with a line break or control character is refused before any request', async () => {
  assert.equal(badSignInKey(`abc\ndef`), true);
  assert.equal(badSignInKey('abc\u0000def'), true);
  assert.equal(badSignInKey('abcdef'), false);
  const realFetch = globalThis.fetch;
  let called = 0;
  globalThis.fetch = async () => { called += 1; throw new Error('no request expected'); };
  try {
    const key = `part-one\r\nX-Extra: part-two`;
    await assert.rejects(bearerJson('https://example.invalid/usage', key), (error) => {
      assert.equal(error.message, BAD_SIGN_IN_KEY);
      assert.ok(!error.message.includes('part-one') && !error.message.includes('part-two'));
      return true;
    });
    assert.equal(called, 0);
  } finally { globalThis.fetch = realFetch; }
});

test('pools --json shows the names of a connector env, not its values', () => {
  const pools = [{ name: 'p1', connector: { bin: 'claude', env: { CLAUDE_CONFIG_DIR: '/home/x/.claude-p1', API_TOKEN: 'value-not-shown' } } }, { name: 'p2', connector: { bin: 'codex' } }];
  const shown = poolsWithoutEnvValues(pools);
  assert.deepEqual(Object.keys(shown[0].connector.env), ['CLAUDE_CONFIG_DIR', 'API_TOKEN']);
  assert.ok(!JSON.stringify(shown).includes('value-not-shown'));
  assert.ok(!JSON.stringify(shown).includes('.claude-p1'));
  assert.equal(shown[0].connector.bin, 'claude');
  assert.deepEqual(shown[1], pools[1]);
  // The live pools are not changed.
  assert.equal(pools[0].connector.env.API_TOKEN, 'value-not-shown');
});

test('the dashboard task page prints a hostile worker stream without escape sequences or keys', () => {
  const root = mkdtempSync(join(tmpdir(), 'hostile-stream-'));
  try {
    const esc = '\u001b';
    const hostile = `ran ${esc}]0;owned\u0007${esc}]52;c;Zm9v\u0007${esc}[2J ${KEYS.github}`;
    writeFileSync(join(root, 'task.md'), 'Run the bounded task.\n');
    writeFileSync(join(root, 'out.md'), 'result text\n');
    writeFileSync(join(root, 'stream.jsonl'), [
      JSON.stringify({ at: '2026-09-19T23:58:10.000Z', kind: 'response', status: 'completed', summary: hostile }),
      JSON.stringify({ at: '2026-09-19T23:58:20.000Z', kind: 'command_execution', status: 'completed', summary: hostile }),
    ].join('\n'));
    const task = {
      id: 'hostile-task', lane: 'build', pool: 'codex', model: 'gpt-5.6-luna',
      taskFile: 'task.md', outFile: 'out.md', streamFile: 'stream.jsonl',
      startedAt: '2026-09-19T23:58:00.000Z', endedAt: '2026-09-20T00:00:00.000Z', ok: true,
    };
    for (const stepView of ['overview', 'events', 'activity']) {
      const text = renderDashboardPage({ task, taskRoot: root, nowMs: Date.parse('2026-09-20T00:01:00Z') }, {
        page: 'task', width: 160, height: 80, stepView, stepExpandedTurn: 0,
      }).lines.join('\n');
      assert.ok(!text.includes(`${esc}]`), `${stepView}: window title or clipboard sequence printed`);
      assert.ok(!text.includes(`${esc}[2J`), `${stepView}: screen clear printed`);
      assert.ok(!text.includes(KEYS.github), `${stepView}: key printed`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('an attempt record stores its failure reason with keys hidden', async () => {
  const { normalizeAttempt } = await import('../src/workflow/attempt-record.js');
  const stored = normalizeAttempt({ status: 'failed', why: `spawn failed: ${KEYS.anthropic}` }, { id: 'a-1', actionId: 'a', ordinal: 1 });
  assert.equal(stored.why, 'spawn failed: [hidden key]');
  assert.equal(normalizeAttempt({ status: 'failed' }, { id: 'a-2', actionId: 'a', ordinal: 1 }).why, null);
});

test('a home first made by the cache or the meters is owner-only', async () => {
  if (process.platform === 'win32') return;
  const { serveCached, writeCache } = await import('../src/lib/pools-cache.js');
  const { MeterCache } = await import('../src/meters/framework.js');
  const root = mkdtempSync(join(tmpdir(), 'cache-home-'));
  const old = process.umask(0o022);
  try {
    const served = join(root, 'served');
    await serveCached({ home: served, name: 'pools', maxAgeMs: 1000, build: async () => ({ pools: [] }) });
    assert.equal(statSync(served).mode & 0o777, 0o700);
    const written = join(root, 'written');
    writeCache(written, 'pools', { pools: [] });
    assert.equal(statSync(written).mode & 0o777, 0o700);
    const metered = join(root, 'metered');
    new MeterCache(join(metered, 'meters'));
    assert.equal(statSync(metered).mode & 0o777, 0o700);
    const existing = join(root, 'existing');
    mkdirSync(existing, { mode: 0o755 });
    writeCache(existing, 'pools', { pools: [] });
    assert.equal(statSync(existing).mode & 0o777, 0o755);
  } finally {
    process.umask(old);
    rmSync(root, { recursive: true, force: true });
  }
});

test('a broken escape sequence keeps the text after it; long kebab-case names are not keys', () => {
  assert.equal(stripControls('before\u001b]0;title and the rest'), 'before0;title and the rest');
  assert.equal(stripControls('price \u009d rest'), 'price  rest');
  assert.equal(stripControls('line1\u001b\nline2'), 'line1\nline2');
  assert.equal(stripControls('a\u001b]0;t\u0007b'), 'ab');
  assert.equal(hideKeys('see sk-learn-compatible-estimators here'), 'see sk-learn-compatible-estimators here');
  assert.equal(hideKeys(`x ${KEYS.plain}`), 'x [hidden key]');
});

test('a foreground workflow goal prints its reason without control characters or keys', async () => {
  const { goalResultLines } = await import('../src/workflow/cli-launch.js');
  const lines = goalResultLines({
    runId: 'wf-test', shortId: 'abc123',
    result: { status: 'failed', requirements: [], actions: [], reason: `step failed \u001b]52;c;Zm9v\u0007${KEYS.github}` },
    state: { actions: [], attempts: [] },
  }, { intent: { cwd: '/tmp' } });
  const text = lines.join('\n');
  assert.ok(!text.includes('\u001b'), text);
  assert.ok(!text.includes(KEYS.github), text);
  assert.match(text, /reason: step failed \[hidden key\]/);
});

test('runs list cleans a goal before cutting it, so the columns stay in line', () => {
  const home = mkdtempSync(join(tmpdir(), 'runs-list-'));
  try {
    const goals = { 'wf-plain': 'word '.repeat(8), 'wf-hostile': '\u001b[31mword\u001b[0m\u0007 '.repeat(8) };
    for (const [id, goal] of Object.entries(goals)) {
      const dir = join(home, 'workflows', id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'state.json'), JSON.stringify({ runId: id, workflow: goal, status: 'completed', startedAt: '2026-01-01T00:00:00.000Z' }));
    }
    const cli = fileURLToPath(new URL('../bin/bullswarm.js', import.meta.url));
    const out = spawnSync(process.execPath, [cli, 'workflow', 'runs', 'list', '--all'], { encoding: 'utf8', env: { ...process.env, BULLSWARM_HOME: home } });
    const rows = out.stdout.split('\n').filter((line) => line.includes('word'));
    assert.equal(rows.length, 2, out.stdout + out.stderr);
    assert.ok(!/[\u0007\u001b]/.test(out.stdout), out.stdout);
    assert.equal(rows[0].indexOf('completed'), rows[1].indexOf('completed'), rows.join('\n'));
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('the end of a private key alone is hidden with the rows above it, also behind a log prefix', () => {
  const end = '-----END OPENSSH PRIVATE KEY-----';
  const row = 'b3BlbnNzaC1rZXktdjEA'.repeat(3);
  assert.equal(hideKeys(`Results\n2024\n${row}\n${row}\nabc=\n${end}FAILED\ndone`), 'Results\n2024\n[hidden key]FAILED\ndone');
  assert.equal(hideKeys(`${row}\r\n${row}\r\nabc=\r\n${end}\r\ndone`), '[hidden key]\ndone');
  for (const prefix of ['| ', 'web-1  | ', '[check] ', '2026-12-23T19:00:00Z ', '    ']) {
    assert.equal(hideKeys(['up', row, row, 'abc=', end, 'done'].map((line) => prefix + line).join('\n')), `${prefix}up\n${prefix}[hidden key]\n${prefix}done`);
  }
  assert.equal(hideKeys(`12:00:01 ${row}\n12:00:01 abc=\n12:00:02 ${end}`), '12:00:02 [hidden key]');
  assert.equal(hideKeys(`${row}\nabcd\n=njUN\n-----END PGP PRIVATE KEY BLOCK-----`), '[hidden key]');
  assert.equal(hideKeys(`a\n-----BEGIN PGP PRIVATE KEY BLOCK-----\n\n${row}\n-----END PGP PRIVATE KEY BLOCK-----\nb`), 'a\n[hidden key]\nb');
  assert.equal(hideKeys(`log: see\\n${row}\\n${end}`), 'log: see\\n[hidden key]');
  assert.equal(hideKeys(`note\n{"key":"${row}\\n${row}\\nabc=\\n${end}\\n", next`), 'note\n{"key":"[hidden key]\\n", next');
});

test('ordinary lines near the END mark of a private key stay', () => {
  const end = '-----END RSA PRIVATE KEY-----';
  const sha = '0123456789abcdef0123456789abcdef01234567';
  for (const text of [
    `The file has no ${end} line.`,
    `PASS\nexpected ${end} at end of key.pem`,
    `commit ${sha}\ncommit ${sha}\ngrep: no ${end} found`,
    `commit ${sha}\n${end}`,
    `sha ${sha} ${end}`,
    `Results\n${end}`,
    `/opt/homebrew/bin/openssl\n${end}`,
    `ok\n    testParsePkcs8PrivateKeyRoundTrip\n    ${end}`,
    `Checking key.pem\n${'='.repeat(40)}\n${end} expected at line 30`,
    `${sha}\n${end} is missing`,
    `id\n12345678901234567890123\n${end}`,
    `"sha: \\n${sha}\\n${end}`,
    `"msg":"x\\n${'='.repeat(48)}\\n${end}`,
    `error: expected\\n${'abcdefghijklmnop'.repeat(3)}\\n${end}`,
    `"out":"ok\\n    at TestParsePkcs8PrivateKeyRoundTripWithPassword\\n${end}`,
    `  received: ${sha}${sha}\n  expected: ${end}`,
    `SHA=${sha}\n    ${end}`,
    `digest:\n${sha}${sha}\nthe file must end with ${end}`,
  ]) assert.equal(hideKeys(text), text);
  assert.equal(hideKeys(`Results\n${'MIIEfak3'.repeat(8)}\n${end}`), 'Results\n[hidden key]');
  const row = 'MIIEfak3'.repeat(8);
  assert.equal(hideKeys(`{"msg":"Step2\\n${row}\\n${end}"}`), '{"msg":"Step2\\n[hidden key]"}');
  assert.equal(hideKeys(`a\nStep2\\n${row}\\n${end}`), 'a\nStep2\\n[hidden key]');
  assert.equal(hideKeys(`${row.slice(0, 20)}\\n${row}\\n${end}`), '[hidden key]');
  const start = Date.now();
  hideKeys(`${`${'MIIEfak3'.repeat(8)}\n`.repeat(16000)}${end}\n${'A'.repeat(1_000_000)} ${end}`);
  hideKeys(`${'AAAA\\n'.repeat(4000)}${end}`);
  assert.ok(Date.now() - start < 2000, `${Date.now() - start} ms`);
});

test('a cut tail starts at a whole line and keeps one that begins at the cut', () => {
  const capture = new BoundedCapture();
  capture.push('aaaa\nbbbb\ncccc\n');
  assert.equal(capture.tailFromLine(10), 'bbbb\ncccc\n');
  assert.equal(capture.tailFromLine(9), 'cccc\n');
  assert.equal(capture.tailFromLine(15), 'aaaa\nbbbb\ncccc\n');
  const one = new BoundedCapture();
  one.push('x'.repeat(30));
  assert.equal(one.tailFromLine(10), 'x'.repeat(10));
});

test('the end of a key is hidden also as a second key on the line, glued to its mark, and behind numbers that grow', () => {
  const end = '-----END RSA PRIVATE KEY-----';
  const row = 'MIIEfak3'.repeat(8);
  const key = `${row}\\n${row}\\nabc=\\n${end}\\n`;
  assert.equal(hideKeys(`{"a":"${key}","b":"${key}","c":1}`), '{"a":"[hidden key]\\n","b":"[hidden key]\\n","c":1}');
  assert.equal(hideKeys(`no ${end} here; "b":"${key}"`), `no ${end} here; "b":"[hidden key]\\n"`);
  assert.equal(hideKeys(`up\n${row}\n${row}\n${end} "b":"${key}"`), 'up\n[hidden key] "b":"[hidden key]\\n"');
  assert.equal(hideKeys(`| up\n| ${row}\n| ${row}${end} {"k":"${key}"}`), '| up\n| [hidden key] {"k":"[hidden key]\\n"}');
  assert.equal(hideKeys(`up\n${row}\n${row}\nabc=${end}\ndone`), 'up\n[hidden key]\ndone');
  assert.equal(hideKeys(`up\n| ${row}\n| ${row}${end}\ndone`), 'up\n| [hidden key]\ndone');
  assert.equal(hideKeys(`"k":"${row}\\n${row}\\nabc=${end}"`), '"k":"[hidden key]"');
  assert.equal(hideKeys(`9:59:58 up\n9:59:59 ${row}\n10:00:00 ${row}\n10:00:00 abc=\n10:00:01 ${end}`), '9:59:58 up\n10:00:01 [hidden key]');
  assert.equal(hideKeys(`[web-9] ${row}\n[web-10] ${row}\n[web-10] ${end}`), '[web-10] [hidden key]');
  assert.equal(hideKeys(`[a] ${row}\n[b] ${end}`), `[a] ${row}\n[b] ${end}`);
  for (const text of [
    `done${end}`,
    `/opt/homebrew/bin/openssl${end}`,
    `Results\nabc=${end}`,
    `0123456789abcdef0123456789abcdef01234567${end}`,
    `"a":"x\\nword${end}","b":"y\\nStep2${end}"`,
    `9:59:59 ready\n10:00:00 ${end}`,
  ]) assert.equal(hideKeys(text), text);
});
