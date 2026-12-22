// A login Claude Code refuses (`oauth_org_not_allowed`, 20 Dec 2026) holds
// the pool and its credential group after ONE attempt with the error hold
// (src/lib/error-hold.js), and a stream error names its message. Fake worker
// CLIs print real-shaped Claude Code stream-json over a temp home, with an
// injected clock; each `go` is a separate dispatch over the same home.
import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dispatchV2Action } from '../src/workflow/v2-dispatch.js';
import { buildPools } from '../src/lib/config.js';
import { loadState, updateState } from '../src/lib/state.js';
import { poolStatusText } from '../src/cli.js';
import { errorHoldReason, recordAttemptEnd } from '../src/lib/error-hold.js';
import { providerErrorMessage, shortProviderMessage } from '../src/lib/provider-errors.js';
import { validateProvider } from '../src/provider-cli.js';

const MIN = 60_000;
const T0 = Date.parse('2026-12-20T13:38:00Z');
const action = { id: 'do-work', lane: 'build', effort: 'low' };
const claude = JSON.parse(readFileSync(new URL('../src/providers/claude-code/connector.json', import.meta.url), 'utf8'));
const REFUSAL = 'Claude Code can\u2019t use your Claude subscription, usually because your organization\u2019s payment is past due, its plan has ended, or you don\u2019t have a seat that includes Claude Code \u00b7 Ask an owner of your organization to check the plan at https://claude.ai/admin-settings';
const WHY = 'Claude refused this login: no seat or plan for Claude Code (oauth_org_not_allowed)';
const line = (value) => JSON.stringify(value);
const text = (body, extra = {}) => line({ type: 'assistant', message: { model: 'claude-opus-5-6', content: [{ type: 'text', text: body }] }, session_id: 's', ...extra });
const DONE = '## Completed\n\nMade the change and verified it: all checks passed with no failures.';

// What each mode of the fake CLI prints, and its exit code.
const MODES = {
  refused: [[text(REFUSAL, { error: 'oauth_org_not_allowed' }), line({ type: 'result', subtype: 'success', is_error: true, api_error_status: 403, result: REFUSAL, session_id: 's' })], 1],
  quoted: [[text(`The provider said: "${REFUSAL}". I fixed the code anyway.\n\n## Completed\n\nMade the change and verified it: all checks passed.`), line({ type: 'result', subtype: 'success', is_error: false, result: 'The provider said: quoted. I fixed the code anyway. All checks passed.', session_id: 's' })], 0],
  'signed-out': [[line({ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in \u00b7 Please run /login', session_id: 's' })], 1],
  limit: [[text('You\u2019ve hit your 5-hour limit \u00b7 resets 6:30pm (Asia/Hong_Kong)', { error: 'rate_limit' }), line({ type: 'result', subtype: 'success', is_error: true, api_error_status: 429, result: 'You\u2019ve hit your 5-hour limit \u00b7 resets 6:30pm (Asia/Hong_Kong)', session_id: 's' })], 1],
};

function fixture(names = ['a', 'b'], extra = {}) {
  const root = mkdtempSync(join(tmpdir(), 'bs-login-refused-'));
  const home = join(root, 'home');
  mkdirSync(join(home, 'connectors'), { recursive: true });
  const modeFile = (name) => join(root, `${name}.mode`);
  const cli = join(root, 'fake-claude.mjs');
  // Prints the stream of the mode in its marker file, else a clean answer.
  writeFileSync(cli, `import { existsSync, readFileSync } from 'node:fs';
const MODES = ${JSON.stringify(MODES)};
const file = process.argv[2];
const mode = existsSync(file) ? readFileSync(file, 'utf8').trim() : '';
if (MODES[mode]) { for (const l of MODES[mode][0]) console.log(l); process.exit(MODES[mode][1]); }
console.log(${JSON.stringify(text(DONE))});
console.log(${JSON.stringify(line({ type: 'result', subtype: 'success', is_error: false, result: DONE, session_id: 's' }))});
`);
  for (const name of names) {
    writeFileSync(join(home, 'connectors', `${name}.json`), JSON.stringify({
      name, lanes: ['build'], costRank: 2, spawn: { cmd: [process.execPath, cli, modeFile(name)] },
      authSignatures: claude.authSignatures, quotaSignatures: claude.quotaSignatures,
      loginRefusedSignatures: claude.loginRefusedSignatures, loginRefusedWhy: claude.loginRefusedWhy,
      outputExtraction: claude.outputExtraction, eventStream: { ...claude.eventStream, args: [] },
      ...extra[name],
    }));
  }
  const mode = (name, value) => (value ? writeFileSync(modeFile(name), value) : rmSync(modeFile(name), { force: true }));
  let runs = 0;
  const go = async (atMs, { strictPool = null, retries = 0 } = {}) => {
    const dir = join(root, `run-${++runs}`);
    mkdirSync(dir);
    const { pools } = buildPools(home, atMs);
    return dispatchV2Action({
      action, taskText: 'do it', targetDir: dir,
      paths: { taskFile: join(dir, 'task.md'), outFile: join(dir, 'out.md') },
      pools, bullswarmDir: home, strictPool, maxMechanicalRetries: retries,
      dependencies: { now: () => atMs, sleep: async () => {} },
    });
  };
  const pool = (name) => loadState(home).pools?.[name] ?? {};
  const view = (name, atMs) => buildPools(home, atMs).pools.find((p) => p.name === name);
  return { root, home, go, mode, pool, view, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const picked = (result) => result.attempts.map((attempt) => attempt.pool);

test('one refused login holds the pool and its credential-group mate; a pin keeps out; a trial that works ends it', async () => {
  const f = fixture(['a', 'a2', 'b'], { a: { credentialGroup: 'login-1', pace: 90 }, a2: { credentialGroup: 'login-1', pace: 80 }, b: { pace: 10 } });
  try {
    f.mode('a', 'refused');
    const first = await f.go(T0, { strictPool: 'a' });
    assert.deepEqual(picked(first), ['a']);
    assert.equal(first.attempts[0].failureKind, 'auth');
    assert.equal(first.attempts[0].why, `${WHY} · no job goes to a until ${f.pool('a').errorHold.until}, then one trial`);
    assert.ok(first.attempts[0].why.length <= 200 && !/https?:/.test(first.attempts[0].why));
    // The error hold, not the sign-in hold, on the pool and its mate.
    for (const name of ['a', 'a2']) {
      assert.equal(f.pool(name).errorHold.loginRefused, true, name);
      assert.equal(Date.parse(f.pool(name).errorHold.until) - T0, 15 * MIN, name);
    }
    assert.equal(f.pool('a').authHold, undefined);
    // A second job and a pinned job are not sent to it.
    const second = await f.go(T0 + 3 * MIN);
    assert.deepEqual(picked(second), ['b']);
    const pinned = await f.go(T0 + 3 * MIN, { strictPool: 'a' });
    assert.deepEqual(pinned.attempts, []);
    assert.match(pinned.verdict.why, /login refused \(no seat or plan\), last 3m ago, held until/);
    assert.equal(poolStatusText(f.view('a', T0 + 3 * MIN), T0 + 3 * MIN), 'held · login refused (no seat or plan), last 3m ago, trial job after 2026-12-20T13:53:00.000Z');
    // A good meter read does not end it; a working trial after the hold does, the mate's too.
    f.mode('a', null);
    const trial = await f.go(T0 + 16 * MIN, { strictPool: 'a' });
    assert.equal(trial.ok, true);
    assert.deepEqual(picked(trial), ['a']);
    assert.equal(f.pool('a').errorHold, undefined);
    assert.equal(f.pool('a2').errorHold, undefined);
  } finally { f.cleanup(); }
});

test('a refused login is picked again at once on another pool', async () => {
  const f = fixture(['a', 'b'], { a: { pace: 90 }, b: { pace: 10 } });
  try {
    f.mode('a', 'refused');
    const run = await f.go(T0, { retries: 1 });
    assert.deepEqual(picked(run), ['a', 'b']);
    assert.equal(run.ok, true);
  } finally { f.cleanup(); }
});

test('as before: an ordinary sign-in failure takes the 15-minute sign-in hold, not the error hold', async () => {
  const f = fixture(['a']);
  try {
    f.mode('a', 'signed-out');
    const run = await f.go(T0);
    assert.equal(run.attempts[0].failureKind, 'auth');
    assert.doesNotMatch(run.attempts[0].why, /refused this login/);
    assert.ok(f.pool('a').authHold);
    assert.equal(f.pool('a').errorHold, undefined);
  } finally { f.cleanup(); }
});

test('as before: a usage limit goes to the caller and holds nothing', async () => {
  const f = fixture(['a']);
  try {
    f.mode('a', 'limit');
    const run = await f.go(T0);
    assert.equal(run.attempts[0].failureKind, 'quota');
    assert.equal(f.pool('a').errorHold, undefined);
    assert.equal(f.pool('a').authHold, undefined);
  } finally { f.cleanup(); }
});

test('as before: a temporary 429 on the meter does not hold the pool', async () => {
  const f = fixture(['a']);
  try {
    const at = T0 + MIN;
    const readings = { a: { ok: false, status: 429, error: 'HTTP 429', retryAfterSec: 960 } };
    const pools = buildPools(f.home, at, readings).pools;
    assert.equal(pools.find((p) => p.name === 'a').errorHold, undefined);
    assert.doesNotMatch(poolStatusText(pools.find((p) => p.name === 'a'), at), /held/);
  } finally { f.cleanup(); }
});

test('a reply that quotes the refusal is no refusal', async () => {
  const f = fixture(['a']);
  try {
    f.mode('a', 'quoted');
    const run = await f.go(T0);
    assert.notEqual(run.attempts[0].failureKind, 'auth');
    assert.equal(f.pool('a').errorHold, undefined);
  } finally { f.cleanup(); }
});

test('the operator hold is shown before the error hold', () => {
  const f = fixture(['a']);
  try {
    updateState(f.home, (state) => {
      state.pools ??= {};
      recordAttemptEnd(state, 'a', { kind: 'auth', loginRefused: true, at: T0 });
      state.pools.a.hold = { until: '2026-12-21T00:00:00.000Z', reason: 'seat being renewed', at: new Date(T0).toISOString() };
    });
    assert.match(poolStatusText(f.view('a', T0 + MIN), T0 + MIN), /^held until 2026-12-21T00:00:00\.000Z \(seat being renewed\)/);
  } finally { f.cleanup(); }
});

test('a stream error names its message, short and redacted; the hold reason shows it', () => {
  const event = line({ type: 'error', sessionID: 'x', error: { name: 'APIError', data: { message: 'MODEL_DOWNGRADE_REJECTED', statusCode: 502 } } });
  assert.equal(providerErrorMessage(event, 'error'), 'MODEL_DOWNGRADE_REJECTED (HTTP 502)');
  assert.equal(providerErrorMessage(line({ type: 'error', sessionID: 'x' }), 'error'), null);
  const secret = shortProviderMessage('bad key sk-ant-abcdef1234567890 for me@example.com, see https://x.example/a?b=c token Zq3xT9pLm2Vb8Nc4Rd7Fg1Hk');
  assert.equal(secret, 'bad key for, see token');
  for (const text of ['see claude.ai/admin-settings?code=SECRETVALUE123', 'api_key=abcdefABCDEFabcdefABCDEFabcdef', 'token: abcdefghij', 'at abcdefABCDEFabcdefABCDEFabcdef', 'host example.com:8443/v1/x']) {
    assert.doesNotMatch(shortProviderMessage(text), /SECRET|abcdef|\.ai|example/, text);
  }
  assert.equal(shortProviderMessage('MODEL_DOWNGRADE_REJECTED'), 'MODEL_DOWNGRADE_REJECTED');
  assert.equal(shortProviderMessage('No capacity: try again'), 'No capacity: try again');
  assert.ok(shortProviderMessage('x'.repeat(300).replace(/x/g, 'word ')).length <= 80);
  const state = { pools: {} };
  for (let i = 0; i < 8; i += 1) recordAttemptEnd(state, 'p', { kind: 'provider', at: T0, message: 'MODEL_DOWNGRADE_REJECTED (HTTP 502)' });
  assert.equal(errorHoldReason(state.pools.p.errorHold, T0 + 3 * MIN), '8 provider errors in a row (MODEL_DOWNGRADE_REJECTED), last 3m ago');
});

test('provider validate refuses a loginRefusedSignatures that is not a list of non-empty strings', () => {
  const home = mkdtempSync(join(tmpdir(), 'bullswarm-login-validate-'));
  try {
    const dir = join(home, 'providers', 'login-fixture');
    mkdirSync(dir, { recursive: true });
    const pool = {
      name: 'login-fixture', spawn: { cmd: ['login-fixture', '{taskFile}'] }, outputExtraction: { strategy: 'stdout' },
      meter: { type: 'none' }, lanes: ['build'],
    };
    const errorsWith = (extra) => {
      writeFileSync(join(dir, 'connector.json'), JSON.stringify({ ...pool, ...extra }));
      return validateProvider(home, dir).pools[0].errors.filter((error) => error.startsWith('loginRefused'));
    };
    assert.deepEqual(errorsWith({}), []);
    assert.deepEqual(errorsWith({ loginRefusedSignatures: claude.loginRefusedSignatures, loginRefusedWhy: claude.loginRefusedWhy }), []);
    assert.equal(errorsWith({ loginRefusedSignatures: 'oauth_org_not_allowed' }).length, 1);
    assert.equal(errorsWith({ loginRefusedSignatures: [''] }).length, 1);
    assert.equal(errorsWith({ loginRefusedWhy: 'x'.repeat(161) }).length, 1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
