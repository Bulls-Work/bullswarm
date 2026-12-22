#!/usr/bin/env node
// `npm test`: runs the suite with an empty home folder, so no test can read
// the account's real logins. Arguments pass through to `node --test`.
import { spawn } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { constants, tmpdir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';

// Variables that point a program at a real login or Bullswarm home.
export const LOGIN_ENV_VARS = [
  'BULLSWARM_HOME', 'BULLSWARM_METER_SNAPSHOT_DIR', 'CLAUDE_CONFIG_DIR',
  'CODEX_HOME', 'GROK_HOME', 'COMMANDCODE_HOME', 'LIVE_DECISION_LOG_HOME',
];

function realPath(p) {
  try { return realpathSync.native(p); } catch { return resolve(p); }
}

function accountHome() {
  try { return userInfo().homedir || null; } catch { return null; }
}

const args = process.argv.slice(2);
const env = { ...process.env };
for (const name of LOGIN_ENV_VARS) delete env[name];
// Set inside a Bullswarm worker, where some commands under test refuse to run.
delete env.BULLSWARM_DEPTH;

let made = null;
const home = process.env.HOME;
const account = accountHome();
// With no known account home this HOME could be the real one: also an empty one.
if (!home || !account || realPath(home) === realPath(account)) {
  made = mkdtempSync(join(tmpdir(), 'bullswarm-test-home-'));
  env.HOME = made;
  env.USERPROFILE = made;
}

// Without a file node would search the whole repository, so then the suite is
// named. A bare word after a flag may be the flag's value: it counts as a file
// only after a flag known to take none, so a doubt runs the suite as well.
const NO_VALUE = /^--(test-only|test-force-exit|test-update-snapshots|watch|no-warnings|enable-source-maps|experimental-test-(coverage|module-mocks))$/;
const isValue = (before = '') => before.startsWith('-') && !before.includes('=') && !NO_VALUE.test(before);
const hasFile = args.some((a, i) => !a.startsWith('-') && !isValue(args[i - 1]));
const child = spawn(process.execPath, ['--test', ...args, ...(hasFile ? [] : ['tests/*.test.js'])], { stdio: 'inherit', env });

const forward = (signal) => { child.kill(signal); };
process.on('SIGINT', forward);
process.on('SIGTERM', forward);

child.on('close', (code, signal) => {
  if (made) rmSync(made, { recursive: true, force: true });
  process.exit(signal ? 128 + (constants.signals[signal] ?? 1) : (code ?? 1));
});
