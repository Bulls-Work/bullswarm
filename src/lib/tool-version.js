// The version of a worker tool, for the read-only mode's lowest version.
// Read with `<bin> --version` and kept in <BULLSWARM_HOME>/tool-versions.json
// with the tool file it came from (its resolved path, size and change time):
// an upgrade or downgrade swaps that file, so the next pick reads again. A
// known version is otherwise kept CACHE_MS; a read that fails or takes longer
// than READ_TIMEOUT_MS is unknown for UNKNOWN_CACHE_MS only. Under a node test
// nothing is started: a test primes the file or passes `read`.

import { spawnSync } from 'node:child_process';
import { accessSync, constants, readFileSync, realpathSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { homedir } from 'node:os';
import { writeJsonAtomic } from './fsjson.js';
import { underNodeTest } from './login-access.js';

export const CACHE_MS = 6 * 60 * 60 * 1000;
const UNKNOWN_CACHE_MS = 5 * 60 * 1000;
const READ_TIMEOUT_MS = 3000;

// The file a command runs, followed through links: {path, stat}, or null when
// it cannot be found.
function toolFile(bin) {
  const candidates = isAbsolute(bin) || bin.includes('/') ? [bin]
    : String(process.env.PATH ?? '').split(delimiter).filter(Boolean).map((dir) => join(dir, bin));
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      const real = realpathSync(candidate);
      const stat = statSync(real);
      if (!stat.isFile()) continue;
      return { path: real, stat };
    } catch { /* next */ }
  }
  return null;
}

/** The real path of the file `bin` runs, or null when it cannot be found. */
export function toolPath(bin) {
  return bin ? toolFile(bin)?.path ?? null : null;
}

// That file as `path|size|mtime`; null when it cannot be found (then only the
// clock decides).
function toolIdentity(bin) {
  const found = toolFile(bin);
  return found ? `${found.path}|${found.stat.size}|${found.stat.mtimeMs}` : null;
}

export function toolVersionsFile(bullswarmDir) {
  return join(bullswarmDir, 'tool-versions.json');
}

function readCache(file) {
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch { return {}; }
}

function defaultRead(bin) {
  const result = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: READ_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'] });
  if (result.error || result.status !== 0) return null;
  const match = /(\d+\.\d+\.\d+)/.exec(result.stdout ?? '');
  return match ? match[1] : null;
}

// One process reads the file once a minute at most: a pick asks per pool and tier.
const memo = new Map();
const MEMO_MS = 60_000;

/**
 * The cached version of `bin` (a string like "2.1.356") or null when unknown.
 * Starts `bin --version` only when the cache entry is missing or older than
 * CACHE_MS, and never under a node test.
 */
export function cachedToolVersion(bullswarmDir, bin, { now = Date.now(), read = null } = {}) {
  if (!bullswarmDir || !bin) return null;
  const file = toolVersionsFile(bullswarmDir);
  const key = `${file}\n${bin}`;
  const kept = read ? null : memo.get(key);
  const identity = toolIdentity(bin);
  // The tool file is looked at on every ask, so a swapped tool is noticed at once.
  if (kept && now - kept.at < MEMO_MS && kept.identity === identity) return kept.version;
  const version = readThrough(file, bin, { now, read, identity });
  memo.set(key, { version, at: now, identity });
  return version;
}

function readThrough(file, bin, { now, read, identity }) {
  const cache = readCache(file);
  const entry = cache[bin];
  if (entry && typeof entry === 'object' && Number.isFinite(entry.at)) {
    const known = typeof entry.version === 'string';
    const fresh = now - entry.at < (known ? CACHE_MS : UNKNOWN_CACHE_MS);
    const sameTool = (entry.tool ?? null) === identity;
    if (fresh && sameTool) return known ? entry.version : null;
  }
  if (!read && underNodeTest()) return entry?.version ?? null;
  let version = null;
  try { version = (read ?? defaultRead)(bin); } catch { version = null; }
  cache[bin] = { version, at: now, ...(identity ? { tool: identity } : {}) };
  try { writeJsonAtomic(file, cache); } catch { /* an unwritable home reads again next time */ }
  return version;
}

function defaultHome() {
  const home = process.env.BULLSWARM_HOME?.trim();
  return home || join(homedir(), '.bullswarm');
}

/** The version for a pool that carries none: of the program its locked command starts (`tool` when a lock is started first), through the cache. */
export function readOnlyToolVersion(pool, { bullswarmDir = defaultHome(), ...opts } = {}) {
  const connector = pool?.connector ?? pool;
  const bin = connector?.readOnly?.tool ?? connector?.readOnly?.cmd?.[0] ?? connector?.bin ?? connector?.spawn?.cmd?.[0] ?? null;
  return cachedToolVersion(bullswarmDir, bin, opts);
}
