// Only Bullswarm itself may read the account's real logins. A script that
// imports Bullswarm's source (a test, a reviewer's helper) must not read the
// real login files, the macOS keychain, or start a real CLI with the real
// home folder.
import { realpathSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

// The real path of the nearest folder that exists, so a login file not yet
// made still compares right (macOS /var is /private/var).
function realPath(p) {
  let head = resolve(p);
  const tail = [];
  for (;;) {
    // .native also gives the disk's own letter case (macOS, Windows).
    try { return join(realpathSync.native(head), ...tail); } catch { /* not there yet */ }
    const up = dirname(head);
    if (up === head) return resolve(p);
    tail.unshift(basename(head));
    head = up;
  }
}

function inside(child, parent) {
  return child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
}

function defaultAccountHome() {
  try { return userInfo().homedir || null; } catch { return null; }
}

// True when the running script is Bullswarm's own CLI or MCP server (the two
// commands of package.json). Real paths, so symlinked installs, npx and
// `npm link` count.
export function isBullswarmEntry(argv1, packageRoot = PACKAGE_ROOT) {
  if (!argv1) return false;
  const script = realPath(argv1);
  const root = realPath(packageRoot);
  return script === join(root, 'bin', 'bullswarm.js') || script === join(root, 'mcp', 'server.mjs');
}

// Pure decision. `path` is a login file or folder, or the home a child CLI
// would get; `keychain` asks for the macOS keychain. Returns null when allowed,
// else the reason it is refused.
export function loginAccessRefusal({
  what = 'a login', path = null, keychain = false,
  argv1, packageRoot = PACKAGE_ROOT, accountHome, home, testContext = false,
} = {}) {
  const own = isBullswarmEntry(argv1, packageRoot);
  if (own && !testContext) return null;
  const account = accountHome ? realPath(accountHome) : null;
  const underReal = (p) => Boolean(account && p && inside(realPath(p), account));
  if (keychain) {
    // The keychain is the same whatever HOME says.
    if (!own) return `${what}: only Bullswarm itself may read the macOS keychain`;
    return underReal(home) ? `${what}: a Bullswarm child under node:test may not read the macOS keychain with the real home folder` : null;
  }
  if (underReal(path)) return `${what} (${path}) is in the account's real home folder`;
  if (own && underReal(home)) return `${what}: a Bullswarm child under node:test runs with the real home folder`;
  return null;
}

export class LoginAccessError extends Error {
  constructor(reason) {
    super(`Refused: ${reason}. Only Bullswarm's own CLI may read real logins; set HOME to an empty folder to run this script.`);
    this.name = 'LoginAccessError';
    this.code = 'login_access_refused';
  }
}

// Throws LoginAccessError when the running program may not have what it asks
// for. `deps` exists for tests.
export function assertLoginAccess({ what, path = null, keychain = false } = {}, deps = {}) {
  const reason = loginAccessRefusal({
    what, path, keychain,
    argv1: 'argv1' in deps ? deps.argv1 : process.argv[1],
    packageRoot: deps.packageRoot ?? PACKAGE_ROOT,
    accountHome: 'accountHome' in deps ? deps.accountHome : defaultAccountHome(),
    home: deps.home ?? homedir(),
    testContext: deps.testContext ?? Boolean(process.env.NODE_TEST_CONTEXT),
  });
  if (reason) throw new LoginAccessError(reason);
}

// Variables that point a CLI at a login folder of its own.
const LOGIN_FOLDER_VARS = ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'GROK_HOME', 'COMMANDCODE_HOME'];

// Throws when a CLI started with `env` would find the account's real logins.
// A child without HOME falls back to the account's home, whatever ours is.
export function assertCliAccess(what, env = process.env, deps = {}) {
  const account = 'accountHome' in deps ? deps.accountHome : defaultAccountHome();
  for (const path of [env.HOME || account, ...LOGIN_FOLDER_VARS.map((name) => env[name])]) {
    if (path) assertLoginAccess({ what, path }, { ...deps, accountHome: account });
  }
}
