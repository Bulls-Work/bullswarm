// Only Bullswarm itself may read the account's real logins. A script that
// imports Bullswarm's source (a test, a reviewer's helper) must not read the
// real login files, the macOS keychain, or start a real CLI with the real
// home folder.
import { realpathSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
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

const LOGIN_FOLDER = /^\.(claude|codex|grok|commandcode|config)/;

// Pure decision. `path` is a login file or folder, or the home a child CLI
// would get; `keychain` asks for the macOS keychain. Returns null when allowed,
// else the reason it is refused. Bullswarm itself is always allowed, also when
// somebody's own tests start it (NODE_TEST_CONTEXT is inherited).
export function loginAccessRefusal({
  what = 'a login', path = null, keychain = false, argv1, packageRoot = PACKAGE_ROOT, accountHome, home = null,
} = {}) {
  if (isBullswarmEntry(argv1, packageRoot)) return null;
  // The keychain is the same whatever HOME says.
  if (keychain) return `${what}: only Bullswarm itself may read the macOS keychain`;
  if (!path || !accountHome) return null;
  const account = realPath(accountHome);
  const file = realPath(path);
  if (!inside(file, account)) return null;
  // A stand-in home may itself lie in the account's home (TMPDIR=~/tmp): its
  // own files are allowed. A folder above the account's home, or a login folder
  // given as HOME, is no stand-in.
  const own = home ? realPath(home) : account;
  if (own !== account && inside(own, account) && inside(file, own) && !LOGIN_FOLDER.test(relative(account, own))) return null;
  return `${what} (${path}) is in the account's real home folder`;
}

// The one rule for "this is a node test": Node sets NODE_TEST_CONTEXT for
// every process below `node --test`, also for a real Bullswarm that somebody's
// own test starts. That Bullswarm (own command, the account's real home) is not
// a test. Any other script, a stand-in home, or an unknown account home is.
// The keychain follows the same rule: it does not follow HOME, so with a
// stand-in home it would answer with the account's real login.
export function underNodeTest({
  env = process.env, argv1 = process.argv[1], packageRoot = PACKAGE_ROOT,
  accountHome = defaultAccountHome(), home = homedir(),
} = {}) {
  if (!env?.NODE_TEST_CONTEXT) return false;
  if (!isBullswarmEntry(argv1, packageRoot)) return true;
  if (!accountHome) return true;
  return realPath(home) !== realPath(accountHome);
}

export class LoginAccessError extends Error {
  constructor(reason) {
    super(`Refused: ${reason}. Only Bullswarm's own CLI may use real logins. To run this script, set HOME to an empty folder and give it a stand-in for the keychain.`);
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
  });
  if (reason) throw new LoginAccessError(reason);
}

// Variables that point a CLI at a login folder of its own.
const LOGIN_FOLDER_VARS = ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'GROK_HOME', 'COMMANDCODE_HOME'];

// Throws when a CLI started with `env` would find the account's real logins.
// A child without HOME falls back to the account's home, whatever ours is.
export function assertCliAccess(what, env = process.env, deps = {}) {
  const account = 'accountHome' in deps ? deps.accountHome : defaultAccountHome();
  // A relative path is read from the child's folder, which is not known here.
  const sure = (path) => (path && !isAbsolute(path) ? account : path);
  const home = sure(env.HOME) || account;
  for (const path of [home, ...LOGIN_FOLDER_VARS.map((name) => sure(env[name]))]) {
    if (path) assertLoginAccess({ what, path }, { ...deps, accountHome: account, home });
  }
}
