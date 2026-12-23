// Folders Bullswarm makes for its own records (the home, a run, a goal, a
// home snapshot) are for the owner only. A folder that exists already keeps
// its rights, and a file system without rights is no error.
import { chmodSync, existsSync, mkdirSync } from 'node:fs';

/** Make `dir` (and missing parents) owner-only when Bullswarm creates it. Returns true when it did. */
export function makeOwnerOnlyDir(dir) {
  if (existsSync(dir)) return false;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // The mode above passes through the umask; set it plainly.
  try { chmodSync(dir, 0o700); } catch { /* no rights on this file system */ }
  return true;
}
