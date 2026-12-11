// Restricted code: folders whose code may go only to named providers, whatever
// the step's route, tiers or pins say. Per home, in restricted-code.json:
//
//   { "version": 1, "rules": [ { "name": "wealthryse",
//       "paths": ["~/Repo/wealthryse-platform"],
//       "remotes": ["github.com/WealthRyse-HK/"],
//       "providers": ["claude-code"] } ] }
//
// A run's folder matches a rule when it is inside one of `paths`, or when its
// git origin (followed through local clones of clones) contains one of
// `remotes`. The route filter then keeps only `providers` (step-route.js), so
// any other pool is refused: a pin to it finds no eligible pool.

import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { readJsonSafe } from './fsjson.js';

export const RESTRICTED_CODE_FILE = 'restricted-code.json';
const MAX_CLONE_HOPS = 8;

const ruleCache = new Map();
const matchCache = new Map();

function bullswarmHome() {
  return process.env.BULLSWARM_HOME?.trim() || join(homedir(), '.bullswarm');
}

function expand(path) {
  const raw = String(path).trim();
  const abs = raw === '~' ? homedir() : raw.startsWith('~/') ? join(homedir(), raw.slice(2)) : resolve(raw);
  try { return realpathSync(abs); } catch { return abs; }
}

const strings = (list) => (Array.isArray(list) ? list.filter((item) => typeof item === 'string' && item.trim()) : []);

/** The rules of a home, normalised; [] when the file is missing or unreadable. */
export function loadRestrictedRules(home = bullswarmHome()) {
  const key = String(home);
  if (!ruleCache.has(key)) {
    const raw = readJsonSafe(join(key, RESTRICTED_CODE_FILE), {});
    const rules = (Array.isArray(raw?.rules) ? raw.rules : []).map((rule) => ({
      name: typeof rule?.name === 'string' && rule.name.trim() ? rule.name.trim() : 'restricted',
      paths: strings(rule?.paths).map(expand),
      remotes: strings(rule?.remotes).map((remote) => remote.trim().toLowerCase()),
      providers: [...new Set(strings(rule?.providers).map((name) => name.trim().toLowerCase()))],
    })).filter((rule) => rule.providers.length && (rule.paths.length || rule.remotes.length));
    ruleCache.set(key, rules);
  }
  return ruleCache.get(key);
}

export function clearRestrictedCodeCache() {
  ruleCache.clear();
  matchCache.clear();
}

function inside(dir, root) {
  return dir === root || dir.startsWith(root.endsWith(sep) ? root : root + sep);
}

function originOf(dir) {
  try {
    return execFileSync('git', ['-C', dir, 'remote', 'get-url', 'origin'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000,
    }).trim() || null;
  } catch { return null; }
}

/** The origins of a folder: its own, then each local clone's origin in turn. */
export function originChain(dir) {
  const chain = [];
  let at = dir;
  for (let hop = 0; hop < MAX_CLONE_HOPS && at; hop += 1) {
    const url = originOf(at);
    if (!url || chain.includes(url)) break;
    chain.push(url);
    at = isAbsolute(url) ? url : (url.startsWith('file://') ? url.slice('file://'.length) : null);
  }
  return chain;
}

/**
 * The rule a folder falls under, as { name, providers }, or null. Rules are
 * checked in file order; a folder under several takes the first.
 */
export function restrictedCodeFor(cwd, { home = bullswarmHome() } = {}) {
  if (typeof cwd !== 'string' || !cwd.trim()) return null;
  const rules = loadRestrictedRules(home);
  if (!rules.length) return null;
  const dir = expand(cwd);
  const key = `${home}\0${dir}`;
  if (matchCache.has(key)) return matchCache.get(key);
  let origins = null;
  let found = null;
  for (const rule of rules) {
    if (rule.paths.some((root) => inside(dir, root))) { found = rule; break; }
    if (rule.remotes.length) {
      origins ??= originChain(dir).map((url) => url.toLowerCase());
      if (origins.some((url) => rule.remotes.some((remote) => url.includes(remote)))) { found = rule; break; }
    }
  }
  const result = found ? { name: found.name, providers: [...found.providers] } : null;
  matchCache.set(key, result);
  return result;
}
