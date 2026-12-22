// Imported first by every test file: tests must never run with the account's
// real home folder, because the code under test could read its logins.
import { homedir, userInfo } from 'node:os';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';

function realPath(p) {
  try { return realpathSync.native(p); } catch { return resolve(p); }
}

// Pure decision: true when `home` is the account's real home folder.
// An unknown account home never refuses.
export function isRealHome(home, accountHome) {
  if (!home || !accountHome) return false;
  return realPath(home) === realPath(accountHome);
}

export const HOME_GUARD_MESSAGE = 'Tests refuse to run with your real home folder, because they could read your logins. '
  + 'Run `npm test`, or `npm test -- tests/<file>.test.js`, which use an empty one.';

function accountHome() {
  try { return userInfo().homedir || null; } catch { return null; }
}

if (isRealHome(homedir(), accountHome())) throw new Error(HOME_GUARD_MESSAGE);
