import './home-guard.mjs';
// Only Bullswarm's own CLI and MCP server may read the account's real logins;
// a foreign script that imports the source is refused before any read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { assertCliAccess, assertLoginAccess, isBullswarmEntry, LoginAccessError, loginAccessRefusal, testHasOwnHome } from '../src/lib/login-access.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(ROOT, 'bin', 'bullswarm.js');
const MCP = join(ROOT, 'mcp', 'server.mjs');

function scratch() {
  return mkdtempSync(join(tmpdir(), 'bs-login-access-'));
}

test('the decision over who may read which login', () => {
  const dir = scratch();
  try {
    const account = join(dir, 'account');
    const empty = join(dir, 'empty');
    mkdirSync(account); mkdirSync(empty);
    const linkedBin = join(dir, 'bullswarm');
    symlinkSync(BIN, linkedBin);
    const linkedRoot = join(dir, 'linked-root');
    symlinkSync(ROOT, linkedRoot);
    const foreign = join(dir, 'script.mjs');
    writeFileSync(foreign, '');
    const realLogin = join(account, '.claude', '.credentials.json');
    const emptyLogin = join(empty, '.claude', '.credentials.json');
    const base = { packageRoot: ROOT, accountHome: account };
    const rows = [
      ['own bin through a symlink, real login', { argv1: linkedBin, path: realLogin }, false],
      ['own bin through a symlink, keychain', { argv1: linkedBin, keychain: true }, false],
      ['own bin under an npm-linked root', { argv1: join(linkedRoot, 'bin', 'bullswarm.js'), path: realLogin }, false],
      ['mcp server, real login', { argv1: MCP, path: realLogin }, false],
      ['mcp server, keychain', { argv1: MCP, keychain: true }, false],
      ['foreign script, real home', { argv1: foreign, path: realLogin }, true],
      ['foreign script, real home folder itself', { argv1: foreign, path: account }, true],
      ['foreign script, keychain', { argv1: foreign, keychain: true }, true],
      ['foreign script, empty home', { argv1: foreign, path: emptyLogin }, false],
      ['foreign script, empty home, keychain', { argv1: foreign, keychain: true }, true],
      ['foreign script, stand-in home inside the account home', { argv1: foreign, path: join(account, 'tmp', 'h', '.claude'), home: join(account, 'tmp', 'h') }, false],
      ['foreign script, that stand-in home but a real login', { argv1: foreign, path: realLogin, home: join(account, 'tmp', 'h') }, true],
      ['foreign script, HOME above the account home', { argv1: foreign, path: realLogin, home: dir }, true],
      ['foreign script, HOME is the root', { argv1: foreign, path: realLogin, home: '/' }, true],
      ['foreign script, HOME is a login folder', { argv1: foreign, path: realLogin, home: join(account, '.claude') }, true],
      ['unknown account home', { argv1: foreign, path: realLogin, accountHome: null }, false],
      ['unknown account home, keychain', { argv1: foreign, keychain: true, accountHome: null }, true],
      ['node -e with no argv[1], real login', { argv1: undefined, path: realLogin }, true],
      ['node -e with no argv[1], keychain', { argv1: undefined, keychain: true }, true],
      ['another script in bin/ is not the CLI', { argv1: join(ROOT, 'bin', 'check-schema.js'), path: realLogin }, true],
      ['a file beside bin/ is not the CLI', { argv1: join(ROOT, 'src', 'cli.js'), path: realLogin }, true],
    ];
    for (const [name, input, refused] of rows) {
      const reason = loginAccessRefusal({ what: 'X', ...base, ...input });
      assert.equal(Boolean(reason), refused, `${name}: ${reason}`);
    }
    assert.equal(isBullswarmEntry(undefined), false);
    assert.equal(isBullswarmEntry(BIN), true);
    assert.equal(isBullswarmEntry(MCP), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('assertLoginAccess names what was refused and says to use an empty home', () => {
  assert.throws(
    () => assertLoginAccess({ what: 'Reading the test login', keychain: true }, { argv1: undefined }),
    (err) => err instanceof LoginAccessError && /Reading the test login/.test(err.message) && /set HOME to an empty folder/.test(err.message),
  );
});

// A foreign script with a pretend account home: os.userInfo() is replaced
// before the provider loads, and every file read is recorded.
const FOREIGN = `
import os from 'node:os';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const [account, home, provider] = process.argv.slice(2);
os.userInfo = () => ({ username: 'pretend', homedir: account });
const reads = [];
const realRead = fs.readFileSync;
fs.readFileSync = (p, ...rest) => { if (String(p).startsWith(account) || String(p).startsWith(home)) reads.push(String(p)); return realRead(p, ...rest); };
syncBuiltinESMExports();
const claude = await import(provider);
const out = { reads, file: null, keychain: null, creds: null };
try { out.creds = claude.readAccountCredentials(home + '/.claude', { homeDir: home, platform: 'linux' })?.source ?? null; }
catch (e) { out.file = e.name + ': ' + e.message; }
try { claude.readFromMacKeychain('Test-Service-' + Date.now()); }
catch (e) { out.keychain = e.name + ': ' + e.message; }
console.log(JSON.stringify(out));
`;

function runForeign(account, home) {
  const dir = scratch();
  try {
    const script = join(dir, 'foreign.mjs');
    writeFileSync(script, FOREIGN);
    const env = { ...process.env, HOME: home };
    delete env.NODE_TEST_CONTEXT;
    delete env.CLAUDE_CONFIG_DIR;
    const provider = pathToFileURL(join(ROOT, 'src', 'providers', 'claude-code', 'provider.mjs')).href;
    const res = spawnSync(process.execPath, [script, account, home, provider], { env, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout.trim().split('\n').at(-1));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

function writeLogin(home) {
  mkdirSync(join(home, '.claude'), { recursive: true });
  writeFileSync(join(home, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'fake-token', expiresAt: Date.now() + 3_600_000 } }));
}

test('a foreign script importing the claude provider with the (pretend) account home is refused before any file is read', () => {
  const account = scratch();
  try {
    writeLogin(account);
    const out = runForeign(account, account);
    assert.deepEqual(out.reads, []);
    assert.match(out.file, /LoginAccessError: .*Reading the Claude login file.*set HOME to an empty folder/);
    assert.match(out.keychain, /LoginAccessError: .*macOS keychain/);
    assert.equal(out.creds, null);
  } finally { rmSync(account, { recursive: true, force: true }); }
});

test('the same foreign script with an empty home reads that home, but never the keychain', () => {
  const account = scratch();
  const home = scratch();
  try {
    writeLogin(home);
    const out = runForeign(account, home);
    assert.equal(out.file, null);
    assert.equal(out.creds, 'file');
    assert.match(out.keychain, /LoginAccessError: .*macOS keychain/);
  } finally {
    rmSync(account, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('a CLI is not started for a foreign script when its home or login folder is the real one', () => {
  const account = scratch();
  const empty = scratch();
  try {
    const deps = { argv1: join(empty, 'script.mjs'), accountHome: account };
    const refused = (env, own = {}) => { try { assertCliAccess('Starting x', env, { ...deps, ...own }); return false; } catch (err) { return err.code === 'login_access_refused'; } };
    assert.equal(refused({ HOME: account }), true);
    assert.equal(refused({ HOME: '/', CLAUDE_CONFIG_DIR: join(account, '.claude') }), true);
    assert.equal(refused({ HOME: '.' }), true, 'a relative home may turn out to be the real one');
    assert.equal(refused({}), true, 'without HOME the child finds the account home');
    assert.equal(refused({ HOME: empty, CLAUDE_CONFIG_DIR: join(account, '.claude-two') }), true);
    assert.equal(refused({ HOME: empty, CODEX_HOME: join(account, '.codex') }), true);
    assert.equal(refused({ HOME: empty }), false);
    assert.equal(refused({ HOME: join(account, 'tmp', 'h') }), false);
    assert.equal(refused({ HOME: join(account, 'tmp', 'h'), CODEX_HOME: join(account, '.codex') }), true);
    assert.equal(refused({ HOME: account }, { argv1: BIN }), false, 'the CLI itself is never refused');
    assert.equal(refused({}, { argv1: MCP }), false);
  } finally {
    rmSync(account, { recursive: true, force: true });
    rmSync(empty, { recursive: true, force: true });
  }
});

// The refusal is about the script, so it must not mark the login as failing
// for the real Bullswarm, which shares the meters folder.
test('a refused read reaches the account file and a worker start too, and leaves no hold', () => {
  const account = scratch();
  const dir = scratch();
  try {
    writeLogin(account);
    writeFileSync(join(account, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'u-1' } }));
    const script = join(dir, 'foreign.mjs');
    writeFileSync(script, `
import os from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import { existsSync } from 'node:fs';
const [account, dir, root] = process.argv.slice(2);
os.userInfo = () => ({ username: 'pretend', homedir: account });
syncBuiltinESMExports();
const claude = await import(root + '/src/providers/claude-code/provider.mjs');
const { getMeterReading } = await import(root + '/src/meters/registry.js');
const { runDelegate } = await import(root + '/src/lib/run-delegate.js');
const agy = await import(root + '/src/providers/agy/provider.mjs');
const { discoverConnectorModels } = await import(root + '/src/lib/strategy.js');
const code = async (fn) => { try { await fn(); return 'allowed'; } catch (err) { return err.code; } };
console.log(JSON.stringify({
  account: await code(() => claude.accountIdentity(account + '/.claude', { homeDir: account })),
  meter: await code(() => getMeterReading('claude-code')),
  hold: existsSync(dir + '/bs/meters/claude-code.hold.json'),
  agy: await code(() => agy.readUsage({ name: 'agy', bin: 'touch' })),
  models: await code(() => discoverConnectorModels({ name: 'x', modelDiscovery: { cmd: ['touch', dir + '/started'] } })),
  worker: await code(() => runDelegate({ name: 'x', bin: 'touch' }, dir + '/task', dir, { argv: ['touch', dir + '/started'] })),
  started: existsSync(dir + '/started'),
}));
`);
    const env = { ...process.env, HOME: account, BULLSWARM_HOME: join(dir, 'bs') };
    delete env.NODE_TEST_CONTEXT;
    const res = spawnSync(process.execPath, [script, account, dir, pathToFileURL(ROOT).href], { env, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    const refused = 'login_access_refused';
    assert.deepEqual(JSON.parse(res.stdout.trim().split('\n').at(-1)), { account: refused, meter: refused, hold: false, agy: refused, models: refused, worker: refused, started: false });
  } finally {
    rmSync(account, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

// A person's own node:test run may start Bullswarm: it must keep its logins
// there. Only a stand-in home has no business with the real keychain.
test('Bullswarm started by a test keeps its logins, and a stand-in home has no keychain', () => {
  const account = scratch();
  const home = scratch();
  try {
    assert.equal(loginAccessRefusal({ argv1: BIN, path: join(account, '.claude'), accountHome: account }), null);
    assert.equal(testHasOwnHome({ accountHome: account, home, testContext: true }), true);
    assert.equal(testHasOwnHome({ accountHome: account, home: account, testContext: true }), false);
    assert.equal(testHasOwnHome({ accountHome: account, home, testContext: false }), false, 'outside tests nothing changes');
    assert.equal(testHasOwnHome({ accountHome: null, home, testContext: true }), false);
  } finally {
    rmSync(account, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});
