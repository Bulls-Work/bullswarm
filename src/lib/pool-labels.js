// Per-home display labels for pool ids. Pool ids remain the durable routing,
// credential and history keys; this module is the only presentation/input
// translation boundary.

import { join } from 'node:path';
import { readJsonSafe, writeJsonAtomic } from './fsjson.js';

export const POOL_LABELS_FILE = 'pool-labels.json';

const cache = new Map();

// A bad pool or label from the caller: the CLI reports it as a usage error.
// A file write that fails is not one, so it stays a plain Error.
function badOperand(message) {
  return Object.assign(new Error(message), { usageError: true });
}

function normalized(raw) {
  const source = raw?.labels && typeof raw.labels === 'object' && !Array.isArray(raw.labels)
    ? raw.labels : {};
  return Object.fromEntries(Object.entries(source)
    .filter(([pool, label]) => typeof pool === 'string' && pool && typeof label === 'string' && label));
}

export function loadPoolLabels(home) {
  const key = String(home);
  if (!cache.has(key)) cache.set(key, normalized(readJsonSafe(join(key, POOL_LABELS_FILE), {})));
  return cache.get(key);
}

export function poolLabel(poolId, home) {
  if (typeof poolId !== 'string' || !poolId) return poolId;
  return loadPoolLabels(home)[poolId] ?? poolId;
}

/** Resolve either a durable pool id or its unique per-home display label. */
export function resolvePoolId(value, home) {
  if (typeof value !== 'string' || !value) return value;
  const labels = loadPoolLabels(home);
  if (Object.prototype.hasOwnProperty.call(labels, value)) return value;
  return Object.entries(labels).find(([, label]) => label === value)?.[0] ?? value;
}

export function poolLabelEntries(home) {
  return Object.entries(loadPoolLabels(home))
    .map(([pool, label]) => ({ pool, poolLabel: label }))
    .sort((a, b) => a.pool.localeCompare(b.pool));
}

export function setPoolLabel(home, pool, label, knownPoolIds) {
  const known = new Set(knownPoolIds ?? []);
  if (!known.has(pool)) throw badOperand(`unknown pool "${pool}" — bullswarm pools lists them`);
  if (typeof label !== 'string' || !label || /\s/.test(label)) {
    throw badOperand('pool label must be non-empty and contain no spaces');
  }
  if (known.has(label) && label !== pool) {
    throw badOperand(`pool label "${label}" is another pool's id`);
  }
  const labels = { ...loadPoolLabels(home) };
  const collision = Object.entries(labels).find(([id, existing]) => id !== pool && existing === label);
  if (collision) throw badOperand(`pool label "${label}" is already used by ${collision[0]}`);
  labels[pool] = label;
  writeJsonAtomic(join(home, POOL_LABELS_FILE), { version: 1, labels });
  cache.set(String(home), labels);
  return { pool, poolLabel: label };
}

export function clearPoolLabel(home, pool, knownPoolIds) {
  const labels = { ...loadPoolLabels(home) };
  const known = new Set(knownPoolIds ?? []);
  if (!known.has(pool) && !Object.prototype.hasOwnProperty.call(labels, pool)) {
    throw badOperand(`unknown pool "${pool}" — bullswarm pools lists them`);
  }
  const removed = labels[pool] ?? null;
  delete labels[pool];
  writeJsonAtomic(join(home, POOL_LABELS_FILE), { version: 1, labels });
  cache.set(String(home), labels);
  return { pool, poolLabel: removed, cleared: removed !== null };
}

/** Replace pool ids inside human prose, longest first to avoid prefix damage. */
export function withPoolLabels(text, home) {
  return relabelPoolIds(text, Object.entries(loadPoolLabels(home)));
}

/**
 * Replace whole pool ids in text with their labels, in one pass: a label for
 * `claude-code` must not rename `claude-code:kestrel`, and a label already
 * written is not relabelled. Longest id first, so `a:b` wins over `a`.
 * `labels` is an iterable of [poolId, label] pairs.
 */
export function relabelPoolIds(text, labels) {
  const out = String(text ?? '');
  const byId = new Map([...labels].filter(([pool, label]) => pool && label && pool !== label));
  if (!byId.size) return out;
  const ids = [...byId.keys()].sort((a, b) => b.length - a.length).map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const pattern = new RegExp(`(?<![\\w:-])(${ids.join('|')})(?![\\w:-]|\\.\\w)`, 'g');
  return out.replace(pattern, (id) => byId.get(id) ?? id);
}

/** Add a sibling poolLabel without changing a JSON contract's pool id. */
export function withPoolLabel(record, home, field = 'pool') {
  if (!record || typeof record !== 'object' || typeof record[field] !== 'string') return record;
  return { ...record, [`${field}Label`]: poolLabel(record[field], home) };
}

/** Test/process helper for a home whose files were replaced externally. */
export function clearPoolLabelCache(home = null) {
  if (home == null) cache.clear();
  else cache.delete(String(home));
}
