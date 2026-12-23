// Every pool enable or disable leaves a record of who, when and why
// (state.json strategy.poolToggles). On 11 Nov a pool was disabled and
// nothing said who did it or why, so a weekly review could not tell.
//
// Every case runs on a throwaway BULLSWARM_HOME holding only the echo test
// pool, with the packaged providers off. Nothing here reaches dispatch.
import './home-guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(ROOT, 'bin', 'bullswarm.js');
const OS_USER = userInfo().username;

function echoHome(pools = { echo: { enabled: true } }, extra = {}) {
  const home = mkdtempSync(join(tmpdir(), 'bs-pool-toggle-'));
  mkdirSync(join(home, 'meters'), { recursive: true });
  mkdirSync(join(home, 'connectors'), { recursive: true });
  writeFileSync(join(home, 'connectors', 'echo.json'), readFileSync(join(ROOT, 'src', 'providers', 'echo', 'connector.json')));
  writeFileSync(join(home, 'connectors', 'echo-worker.mjs'), readFileSync(join(ROOT, 'src', 'providers', 'echo', 'echo-worker.mjs')));
  writeFileSync(join(home, 'state.json'), `${JSON.stringify({
    version: 1,
    pools,
    decisionLog: [],
    config: { depthLimit: 2, testFixturesMigrated: true },
    // A cached report, so strategy commands read it instead of running
    // discovery against installed CLIs.
    strategy: {
      lastReport: {
        capturedAt: new Date().toISOString(),
        subscriptions: [],
        suggestions: {},
        discoveries: { echo: { models: [{ id: 'echo-local', tier: 'low', qualityRank: 1 }] } },
      },
    },
    ...extra,
  }, null, 2)}\n`);
  return home;
}

function run(home, argv, env = {}) {
  return spawnSync(process.execPath, [BIN, ...argv], {
    cwd: ROOT,
    env: {
      ...process.env,
      BULLSWARM_HOME: home,
      BULLSWARM_NO_PACKAGED_PROVIDERS: '1',
      BULLSWARM_DISABLE_CLAUDE_PROFILES: '1',
      ...env,
    },
    encoding: 'utf8',
    input: '',
    timeout: 60_000,
  });
}

// The record is exactly these fields. No environment value (a herdr pane id,
// a Claude Code session id) is ever stored with it.
const RECORD_KEYS = ['at', 'by', 'enabled', 'reason', 'via'];
const CALLER_ENV = { HERDR_PANE_ID: 'w9:p2', CLAUDE_CODE_SESSION_ID: '0f1e2d3c-4b5a-4968-8776-655443322110' };
function assertNoEnvValues(text) {
  for (const value of Object.values(CALLER_ENV)) assert.ok(!text.includes(value), `${value} must not be recorded`);
}

const readState = (home) => JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'));
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

test('set-provider off --reason and on without one each record enabled, at, by, reason and via', () => {
  const home = echoHome();
  try {
    const before = Date.now();
    const off = run(home, ['strategy', 'set-provider', 'echo', 'off', '--yes', '--reason', 'weekly cap reached'], CALLER_ENV);
    assert.equal(off.status, 0, off.stderr);
    let state = readState(home);
    assert.equal(state.pools.echo.enabled, false);
    const first = state.strategy.poolToggles.echo.latest;
    assert.equal(first.enabled, false);
    assert.match(first.at, ISO);
    assert.ok(Date.parse(first.at) >= before - 1000 && Date.parse(first.at) <= Date.now() + 1000);
    assert.equal(first.by, OS_USER);
    assert.equal(first.reason, 'weekly cap reached');
    assert.equal(first.via, 'set-provider');
    assert.deepEqual(Object.keys(first).sort(), RECORD_KEYS);
    assertNoEnvValues(readFileSync(join(home, 'state.json'), 'utf8'));
    assertNoEnvValues(off.stdout);
    // The command's own answer names the record too.
    assert.deepEqual(JSON.parse(off.stdout).toggle, first);

    const on = run(home, ['strategy', 'set-provider', 'echo', 'on', '--yes']);
    assert.equal(on.status, 0, on.stderr);
    state = readState(home);
    const second = state.strategy.poolToggles.echo.latest;
    assert.equal(second.enabled, true);
    assert.equal(second.reason, null, 'no --reason records null');
    assert.equal(second.via, 'set-provider');
    assert.deepEqual(state.strategy.poolToggles.echo.history, [first, second]);
    // The cached report and other strategy keys survive the write.
    assert.ok(state.strategy.lastReport);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('set-provider --reason with no text is a usage error and writes nothing', () => {
  const home = echoHome();
  try {
    const before = readFileSync(join(home, 'state.json'), 'utf8');
    const result = run(home, ['strategy', 'set-provider', 'echo', 'off', '--yes', '--reason', '   ']);
    assert.equal(result.status, 2, result.stdout);
    assert.equal(readFileSync(join(home, 'state.json'), 'utf8'), before);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('the history keeps the last 20 toggles per pool, newest last', async () => {
  const { setPoolEnabled, POOL_TOGGLE_HISTORY } = await import('../src/lib/pool-toggle.js');
  assert.equal(POOL_TOGGLE_HISTORY, 20);
  const state = { pools: {} };
  for (let i = 0; i < 25; i += 1) {
    setPoolEnabled(state, 'echo', i % 2 === 0, {
      via: 'set-provider', reason: `r${i}`, now: Date.UTC(2026, 10, 11, 3, i), by: 'alice',
    });
  }
  const record = state.strategy.poolToggles.echo;
  assert.equal(record.history.length, 20);
  assert.equal(record.history[0].reason, 'r5');
  assert.equal(record.history.at(-1).reason, 'r24');
  assert.deepEqual(record.latest, record.history.at(-1));
  assert.deepEqual(record.latest, {
    enabled: true, at: '2026-11-11T03:24:00.000Z', by: 'alice', reason: 'r24', via: 'set-provider',
  });
  assert.equal(state.pools.echo.enabled, true);
  // Another pool keeps its own history.
  setPoolEnabled(state, 'other', false, { via: 'tui', now: Date.UTC(2026, 10, 11), by: 'bob' });
  assert.equal(state.strategy.poolToggles.other.history.length, 1);
  assert.equal(state.strategy.poolToggles.other.latest.reason, null);
  assert.equal(state.strategy.poolToggles.echo.history.length, 20);
});

test('a write that changes nothing is not recorded when only changes count (configure, setup)', async () => {
  const { setPoolEnabled } = await import('../src/lib/pool-toggle.js');
  const state = { pools: { a: { enabled: true }, fixture: {} } };
  setPoolEnabled(state, 'a', true, { via: 'configure', onlyIfChanged: true });
  setPoolEnabled(state, 'b', true, { via: 'auto-setup', onlyIfChanged: true });
  // A test fixture is off by default, so writing false over nothing is no change.
  setPoolEnabled(state, 'fixture', false, { via: 'auto-setup', onlyIfChanged: true, defaultEnabled: false });
  assert.equal(state.strategy?.poolToggles, undefined);
  setPoolEnabled(state, 'c', false, { via: 'auto-setup', reason: 'first-use: not detected on this machine', onlyIfChanged: true });
  assert.equal(state.pools.c.enabled, false);
  assert.equal(state.strategy.poolToggles.c.latest.via, 'auto-setup');
  assert.equal(state.strategy.poolToggles.c.latest.reason, 'first-use: not detected on this machine');
});

test('by is the OS user name; no environment value is recorded', async () => {
  const { setPoolEnabled, latestPoolToggle } = await import('../src/lib/pool-toggle.js');
  const saved = Object.fromEntries(Object.keys(CALLER_ENV).map((key) => [key, process.env[key]]));
  Object.assign(process.env, CALLER_ENV);
  try {
    const state = { pools: {} };
    setPoolEnabled(state, 'echo', false, { via: 'tui' });
    const record = state.strategy.poolToggles.echo.latest;
    assert.equal(record.by, OS_USER);
    assert.deepEqual(Object.keys(record).sort(), RECORD_KEYS);
    assertNoEnvValues(JSON.stringify(state));
    // A record written by an earlier build with extra fields is read back
    // as the five fields only.
    state.strategy.poolToggles.echo.latest = { ...record, caller: { herdrPane: CALLER_ENV.HERDR_PANE_ID } };
    assert.deepEqual(Object.keys(latestPoolToggle(state, 'echo')).sort(), RECORD_KEYS);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('pools shows who disabled a pool, when and why; pools --json carries the latest record as toggle', () => {
  const home = echoHome();
  try {
    assert.equal(run(home, ['strategy', 'set-provider', 'echo', 'off', '--yes', '--reason', 'weekly cap reached']).status, 0);
    const latest = readState(home).strategy.poolToggles.echo.latest;
    const when = new Date(latest.at);
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const stamp = `${when.getUTCDate()} ${months[when.getUTCMonth()]} ${String(when.getUTCHours()).padStart(2, '0')}:${String(when.getUTCMinutes()).padStart(2, '0')}Z`;

    const text = run(home, ['pools']);
    assert.equal(text.status, 0, text.stderr);
    const line = text.stdout.split('\n').find((row) => row.startsWith('echo '));
    assert.ok(line, text.stdout);
    assert.ok(line.endsWith(` disabled since ${stamp} by ${OS_USER}: weekly cap reached`), line);

    const json = run(home, ['pools', '--json']);
    assert.equal(json.status, 0, json.stderr);
    const echo = JSON.parse(json.stdout).pools.find((pool) => pool.name === 'echo');
    assert.deepEqual(echo.toggle, latest);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a disabled pool with no record shows plain disabled, and toggle is null', () => {
  const home = echoHome({ echo: { enabled: false } });
  try {
    const text = run(home, ['pools']);
    assert.equal(text.status, 0, text.stderr);
    const line = text.stdout.split('\n').find((row) => row.startsWith('echo '));
    assert.ok(line.endsWith(' disabled'), line);
    const echo = JSON.parse(run(home, ['pools', '--json']).stdout).pools.find((pool) => pool.name === 'echo');
    assert.equal(echo.toggle, null);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('pool status text: disabled with a record says since, by and the reason, or that none was recorded', async () => {
  const { poolStatusText } = await import('../src/cli.js');
  const toggle = { enabled: false, at: '2026-11-11T03:00:00.000Z', by: 'alice', reason: null, via: 'set-provider' };
  assert.equal(poolStatusText({ name: 'personal', enabled: false, toggle }), 'disabled since 11 Nov 03:00Z by alice: no reason recorded');
  assert.equal(
    poolStatusText({ name: 'personal', enabled: false, toggle: { ...toggle, reason: 'over budget' } }),
    'disabled since 11 Nov 03:00Z by alice: over budget',
  );
  // An enabled pool says nothing new; a stale "enabled" record on a disabled pool says nothing either.
  assert.equal(poolStatusText({ name: 'personal', enabled: true, toggle: { ...toggle, enabled: true } }), 'ready');
  assert.equal(poolStatusText({ name: 'personal', enabled: false, toggle: { ...toggle, enabled: true } }), 'disabled');
});

test('strategy inventory --json carries the latest toggle on each provider', () => {
  const home = echoHome();
  try {
    assert.equal(run(home, ['strategy', 'set-provider', 'echo', 'on', '--yes', '--reason', 'back on']).status, 0);
    const result = run(home, ['strategy', 'inventory', '--json']);
    assert.equal(result.status, 0, result.stderr);
    const echo = JSON.parse(result.stdout).providers.find((provider) => provider.name === 'echo');
    assert.ok(echo, result.stdout);
    assert.equal(echo.toggle.reason, 'back on');
    assert.equal(echo.toggle.via, 'set-provider');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('the strategy TUI toggle records via tui', async () => {
  const home = echoHome();
  try {
    const { persistProvider } = await import('../src/strategy-dashboard.js');
    persistProvider(home, 'echo', false);
    const latest = readState(home).strategy.poolToggles.echo.latest;
    assert.equal(latest.enabled, false);
    assert.equal(latest.via, 'tui');
    assert.equal(latest.reason, null);
    assert.equal(latest.by, OS_USER);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('strategy configure records via configure for the pools it changes', () => {
  const home = echoHome();
  try {
    const document = join(home, 'strategy.json');
    writeFileSync(document, JSON.stringify({ providers: { echo: false } }));
    const result = run(home, ['strategy', 'configure', '--file', document, '--yes']);
    assert.equal(result.status, 0, result.stderr);
    const latest = readState(home).strategy.poolToggles.echo.latest;
    assert.equal(latest.enabled, false);
    assert.equal(latest.via, 'configure');
    // The same document again changes nothing, so nothing new is recorded.
    assert.equal(run(home, ['strategy', 'configure', '--file', document, '--yes']).status, 0);
    assert.equal(readState(home).strategy.poolToggles.echo.history.length, 1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('set-provider help documents --reason and the record', async () => {
  const { helpText } = await import('../src/help.js');
  const text = helpText(['strategy', 'set-provider']);
  assert.match(text, /--reason/);
  assert.match(text, /bullswarm pools/);
  assert.match(text, /who|by/);
});

// The two setup paths run in a child process on the echo home, with the
// packaged providers off, so discovery sees only the echo fixture.
function runSetup(home, script, input = '') {
  return spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: ROOT,
    env: {
      ...process.env,
      ...CALLER_ENV,
      BULLSWARM_HOME: home,
      BULLSWARM_NO_PACKAGED_PROVIDERS: '1',
      BULLSWARM_DISABLE_CLAUDE_PROFILES: '1',
    },
    encoding: 'utf8',
    input,
    timeout: 60_000,
  });
}

test('automatic setup records via auto-setup and says why it turned the test fixture off', () => {
  const home = echoHome();
  try {
    const setupUrl = new URL('../src/setup.js', import.meta.url).href;
    const result = runSetup(home, `import { autoSetup } from ${JSON.stringify(setupUrl)};
autoSetup(process.env.BULLSWARM_HOME, { reason: 'flag' });`);
    assert.equal(result.status, 0, result.stderr);
    const text = readFileSync(join(home, 'state.json'), 'utf8');
    const latest = JSON.parse(text).strategy.poolToggles.echo.latest;
    assert.deepEqual(Object.keys(latest).sort(), RECORD_KEYS);
    assert.equal(latest.enabled, false);
    assert.equal(latest.via, 'auto-setup');
    assert.equal(latest.by, OS_USER);
    // The echo fixture is found on every machine; it is off because automatic
    // setup never turns a test fixture on, not because it was not detected.
    assert.equal(latest.reason, 'setup --yes: a test fixture, never turned on by automatic setup');
    assertNoEnvValues(text);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup leaves off every pool a person turned off, and names it', async () => {
  const { autoSetup } = await import('../src/setup.js');
  const { setPoolEnabled } = await import('../src/lib/pool-toggle.js');
  const { loadState, saveState } = await import('../src/lib/state.js');
  const home = echoHome({ echo: { enabled: false }, unrecorded: { enabled: false } });
  try {
    const entry = (name, pools = [name]) => ({
      file: name, name, pools, broken: false, discovered: true, installed: true, loggedIn: true, lanes: ['analyze'], costRank: 3, health: 'default', bin: name,
    });
    const found = [entry('refused'), entry('configured'), entry('pair', ['pair', 'pair:two']), entry('gone'), entry('unrecorded'), entry('edited'), entry('two', ['two', 'two:b']), entry('fresh')];
    const state = loadState(home);
    setPoolEnabled(state, 'refused', false, { via: 'set-provider', reason: 'Off for good.', now: Date.parse('2026-12-22T10:26:00Z'), by: 'alice' });
    setPoolEnabled(state, 'configured', false, { via: 'tui' });
    setPoolEnabled(state, 'pair', true, { via: 'setup' });
    setPoolEnabled(state, 'pair:two', false, { via: 'configure' });
    setPoolEnabled(state, 'gone', false, { via: 'auto-setup', reason: 'setup --yes: not detected on this machine' });
    setPoolEnabled(state, 'edited', true, { via: 'auto-setup' });
    state.pools.edited.enabled = false; // by hand: no record says who
    setPoolEnabled(state, 'two', false, { via: 'tui' });
    saveState(home, state);
    const before = readState(home).strategy.poolToggles;
    for (let i = 0; i < 2; i += 1) {
      const r = autoSetup(home, { reason: 'flag', discover: () => found });
      // What automatic setup turned off itself comes back with its program.
      assert.deepEqual(r.enabledPools, ['pair', 'gone', 'two:b', 'fresh']);
      assert.deepEqual(r.leftOff.map((x) => x.pool), ['refused', 'configured', 'pair:two', 'unrecorded', 'edited', 'two']);
      assert.deepEqual(r.leftOff[0].toggle, before.refused.latest);
      assert.equal(r.leftOff[3].toggle, null);
      assert.deepEqual(r.routingTable.analyze.order, ['pair', 'gone', 'two:b', 'fresh']);
    }
    const after = readState(home);
    assert.deepEqual(Object.entries(after.pools).filter(([, p]) => p.enabled).map(([name]) => name).sort(), ['fresh', 'gone', 'pair', 'two:b']);
    for (const pool of ['refused', 'configured', 'pair:two']) assert.deepEqual(after.strategy.poolToggles[pool], before[pool]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a switch edited by hand after automatic setup turned the pool off is respected too', async () => {
  const { autoSetup } = await import('../src/setup.js');
  const { loadState, saveState } = await import('../src/lib/state.js');
  const home = echoHome();
  try {
    const mine = { file: 'mine', name: 'mine', pools: ['mine'], broken: false, discovered: true, installed: true, loggedIn: true, lanes: ['analyze'], costRank: 3, health: 'default', bin: 'mine' };
    const setup = (discovered) => autoSetup(home, { reason: 'flag', discover: () => [{ ...mine, discovered, installed: discovered, loggedIn: discovered }] });
    const byHand = (enabled) => { const state = loadState(home); state.pools.mine.enabled = enabled; saveState(home, state); };
    setup(false);
    byHand(true);
    assert.deepEqual(setup(true).enabledPools, ['mine']);
    byHand(false);
    setup(false); // its program is away for one setup
    assert.deepEqual(setup(true).leftOff.map((x) => x.pool), ['mine']);
    assert.equal(readState(home).pools.mine.enabled, false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a person\'s off is recorded on a pool automatic setup had turned off, by configure and by the wizard', () => {
  const setupUrl = new URL('../src/setup.js', import.meta.url).href;
  const ways = {
    configure: (home) => {
      writeFileSync(join(home, 'cfg.json'), JSON.stringify({ providers: { mine: false } }));
      return run(home, ['strategy', 'configure', '--file', join(home, 'cfg.json'), '--yes']);
    },
    setup: (home) => runSetup(home, `import { runWizard } from ${JSON.stringify(setupUrl)};
process.exitCode = await runWizard(process.env.BULLSWARM_HOME);`, 'n\nn\nagent\nn\n'),
  };
  for (const [via, sayOff] of Object.entries(ways)) {
    const home = echoHome();
    try {
      const own = (bin) => writeFileSync(join(home, 'connectors', 'mine.json'), JSON.stringify({
        name: 'mine', bin, lanes: ['analyze'], costRank: 3, spawn: { cmd: [bin, '--version'] },
      }));
      own('no-such-program-here');
      assert.equal(run(home, ['setup', '--yes']).status, 0);
      assert.equal(readState(home).strategy.poolToggles.mine.latest.via, 'auto-setup');
      own('node');
      const said = sayOff(home);
      assert.equal(said.status, 0, said.stderr);
      assert.equal(readState(home).strategy.poolToggles.mine.latest.via, via);
      assert.match(run(home, ['setup', '--yes']).stdout, /left off: mine, /);
      assert.equal(readState(home).pools.mine.enabled, false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
});

test('setup --yes prints the pools it leaves off; in the wizard Enter leaves them off and y turns them on', () => {
  const home = echoHome();
  try {
    const own = (name, bin) => writeFileSync(join(home, 'connectors', `${name}.json`), JSON.stringify({
      name, bin, lanes: ['analyze'], costRank: 3, spawn: { cmd: [bin, '--version'] },
    }));
    own('mine', 'node');
    const on = () => readState(home).pools.mine.enabled;
    assert.match(run(home, ['setup', '--yes']).stdout, /enabled mine/);
    assert.equal(run(home, ['strategy', 'set-provider', 'mine', 'off', '--reason', 'Off for good.', '--yes']).status, 0);
    const text = run(home, ['setup', '--yes']).stdout;
    assert.match(text, /left off: mine, disabled since .*: Off for good\. · turn on: bullswarm strategy set-provider mine on --yes/);
    assert.equal(on(), false);
    const setupUrl = new URL('../src/setup.js', import.meta.url).href;
    const wizard = (answer) => runSetup(home, `import { runWizard } from ${JSON.stringify(setupUrl)};
process.exitCode = await runWizard(process.env.BULLSWARM_HOME);`, `n\n${answer}\nagent\nn\n`); // n: the echo fixture
    own('later', 'no-such-program-here');
    const kept = wizard('');
    assert.match(kept.stdout, /mine is disabled since .*: Off for good\./);
    assert.equal(on(), false);
    assert.doesNotMatch(readFileSync(join(home, 'routing.json'), 'utf8'), /mine/);
    // The wizard did not ask about a program that is not there, so that is
    // no person's choice: the pool comes on once the program is.
    assert.equal(readState(home).pools.later.enabled, false);
    own('later', 'node');
    assert.match(run(home, ['setup', '--yes']).stdout, /enabled later\n/);
    assert.equal(on(), false);
    rmSync(join(home, 'connectors', 'later.json')); // one question less
    wizard('y');
    assert.equal(on(), true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('the setup wizard records via setup for the pools it changes', () => {
  const home = echoHome({ echo: { enabled: false } });
  try {
    const setupUrl = new URL('../src/setup.js', import.meta.url).href;
    // enable echo: y; worktree isolation: agent; strategy autopilot: n;
    // every later question (tier rungs, integration) reads no answer.
    const result = runSetup(home, `import { runWizard } from ${JSON.stringify(setupUrl)};
process.exitCode = await runWizard(process.env.BULLSWARM_HOME);`, 'y\nagent\nn\n');
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /agent integration: skipped/);
    const text = readFileSync(join(home, 'state.json'), 'utf8');
    const state = JSON.parse(text);
    assert.equal(state.pools.echo.enabled, true);
    const latest = state.strategy.poolToggles.echo.latest;
    assert.deepEqual(Object.keys(latest).sort(), RECORD_KEYS);
    assert.equal(latest.enabled, true);
    assert.equal(latest.via, 'setup');
    assert.equal(latest.reason, null);
    assert.equal(latest.by, OS_USER);
    assertNoEnvValues(text);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
