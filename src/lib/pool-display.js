// Per-home meter display settings: which pools the meter views (Budget, the
// usage cards, the Claude mod's pool rows) leave out. Display only — routing,
// holds, caps, strategy, `bullswarm pools` rows and every JSON output keep
// every pool. Same file pattern as pool-labels.js.

import { join } from 'node:path';
import { readJsonSafe, writeJsonAtomic } from './fsjson.js';
import { resolvePoolId } from './pool-labels.js';

export const POOL_DISPLAY_FILE = 'pool-display.json';

const cache = new Map();

// A bad pool from the caller: the CLI reports it as a usage error. A file
// write that fails is not one, so it stays a plain Error.
function badOperand(message) {
  return Object.assign(new Error(message), { usageError: true });
}

function normalized(raw) {
  const source = Array.isArray(raw?.hidden) ? raw.hidden : [];
  return [...new Set(source.filter((pool) => typeof pool === 'string' && pool))].sort();
}

/** The pool ids hidden from meter views, sorted. */
export function loadHiddenPools(home) {
  const key = String(home);
  if (!cache.has(key)) cache.set(key, normalized(readJsonSafe(join(key, POOL_DISPLAY_FILE), {})));
  return cache.get(key);
}

export function isPoolHidden(pool, home) {
  if (typeof pool !== 'string' || !pool) return false;
  return loadHiddenPools(home).includes(pool);
}

function save(home, hidden) {
  const next = [...new Set(hidden)].sort();
  writeJsonAtomic(join(home, POOL_DISPLAY_FILE), { version: 1, hidden: next });
  // Drop the cached list so the next read is the file just written.
  clearPoolDisplayCache(home);
  return loadHiddenPools(home);
}

/** Hide a pool (its id or its label) from meter views; stores the pool id. */
export function hidePool(home, pool, knownPoolIds) {
  const id = resolvePoolId(pool, home);
  const known = new Set(knownPoolIds ?? []);
  if (typeof id !== 'string' || !id || !known.has(id)) {
    throw badOperand(`unknown pool "${pool}" — bullswarm pools lists them`);
  }
  const current = loadHiddenPools(home);
  const already = current.includes(id);
  const hidden = already ? current : save(home, [...current, id]);
  return { pool: id, hidden: true, changed: !already, hiddenPools: hidden };
}

/** Show a pool in meter views again. A stored id no longer configured may still be cleared. */
export function unhidePool(home, pool, knownPoolIds) {
  const id = resolvePoolId(pool, home);
  const current = loadHiddenPools(home);
  const known = new Set(knownPoolIds ?? []);
  if (typeof id !== 'string' || !id || (!known.has(id) && !current.includes(id))) {
    throw badOperand(`unknown pool "${pool}" — bullswarm pools lists them`);
  }
  const was = current.includes(id);
  const hidden = was ? save(home, current.filter((entry) => entry !== id)) : current;
  return { pool: id, hidden: false, changed: was, hiddenPools: hidden };
}

/** Test/process helper for a home whose files were replaced externally. */
export function clearPoolDisplayCache(home = null) {
  if (home == null) cache.clear();
  else cache.delete(String(home));
}
