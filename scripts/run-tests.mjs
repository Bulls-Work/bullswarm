#!/usr/bin/env node
// `npm test`: runs the suite with an empty home folder, so no test can read
// the account's real logins. Arguments pass through to `node --test`.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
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

// A bare word is a file when it looks like one and is not the value of the flag
// before it. Without a file node would search the whole repository, so then the
// suite is named.
const VALUE_FLAG = /^(--(test-(name-pattern|skip-pattern|reporter|reporter-destination|concurrency|timeout|shard|global-setup|isolation|coverage-\w+)|import|require|loader|experimental-loader|conditions|env-file(-if-exists)?|watch-path|localstorage-file|disable-warning|input-type|title)|-[rC])$/;
const hasFile = args.some((a, i) => !a.startsWith('-') && (/[*?]|\.[cm]?[jt]s$/.test(a) || existsSync(a)) && !VALUE_FLAG.test(args[i - 1] ?? ''));
const child = spawn(process.execPath, ['--test', ...args, ...(hasFile ? [] : ['tests/*.test.js'])], { stdio: 'inherit', env });

const forward = (signal) => { child.kill(signal); };
process.on('SIGINT', forward);
process.on('SIGTERM', forward);

child.on('close', (code, signal) => {
  if (made) rmSync(made, { recursive: true, force: true });
  process.exit(signal ? 128 + (constants.signals[signal] ?? 1) : (code ?? 1));
});
