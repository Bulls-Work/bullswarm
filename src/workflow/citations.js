// Citations checked (0.42, Second Mate 5 Dec 2026). A step whose answer passed
// its schema gets the `path:LINE` references in that answer checked: each must
// name a file and a line inside it. Last week the cwd was often an output or
// scratch folder while the worker read code in another repo, so a cite
// resolves against the cwd and add-dirs first, then against the files the
// worker read or wrote (its stream's tool calls). Line counts are read when
// the check runs, right after the worker, so the tree is the one it saw.
import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import { namedPaths, readPaths } from './outside-writes.js';

export const CITATIONS_MAX_CHECKED = 200;
export const CITATIONS_BAD_KEPT = 10;
const MAX_READ_BYTES = 5 * 1024 * 1024;
const NO_READS = 'no reads recorded';
// Folders and paths named in shell commands (cd targets, rg/sed/cat paths) are
// roots too: codex, command-code and agy workers read through the shell.
const SHELL_ROOTS_MAX = 50;
// A URL is removed before cites are looked for, so `https://x.com/a.js:3` and
// `https://example.com:443` never read as cites.
const URL = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>`]+/gi;
// path:LINE or path:LINE-LINE; the path has a 1-8 alnum extension with a
// letter (not 127.0.0.1:80, not 12:30), may have directories and may be absolute.
const CITE = /(?<![\w./~@+-])((?:~?\/)?(?:[\w.@+-]+\/)*[\w@+-][\w.@+-]*\.([A-Za-z0-9]{1,8})):(\d+)(?:-(\d+))?(?![\w:/])/g;
// host:port with a domain name: example.com:8080. A bare `name.tld` only.
const TLDS = new Set(['com', 'org', 'net', 'io', 'dev', 'ai', 'app', 'co', 'edu', 'gov', 'local', 'internal', 'localhost', 'cloud', 'site', 'xyz', 'me', 'us', 'uk', 'de']);

function strings(value, out = []) {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const item of value) strings(item, out);
  else if (value && typeof value === 'object') for (const item of Object.values(value)) strings(item, out);
  return out;
}

/** Every distinct `path:LINE[-LINE]` in the strings of `value`, in order: `[{ cite, path, start, end }]`. */
export function findCitations(value) {
  const seen = new Map();
  for (const text of strings(value)) {
    for (const match of text.replace(URL, ' ').matchAll(CITE)) {
      const [cite, path, ext, a, b] = match;
      if (!/[A-Za-z]/.test(ext)) continue;
      if (!path.includes('/') && TLDS.has(ext.toLowerCase())) continue;
      if (seen.has(cite)) continue;
      const start = Number(a);
      seen.set(cite, { cite, path, start, end: b === undefined ? start : Number(b) });
    }
  }
  return [...seen.values()];
}

const statOf = (path) => { try { return statSync(path); } catch { return null; } };

function lineCount(path, size) {
  if (size === 0) return 0;
  const fd = openSync(path, 'r');
  try {
    const buffer = Buffer.alloc(64 * 1024);
    let count = 0;
    let last = 0;
    let read;
    while ((read = readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      for (let i = 0; i < read; i += 1) if (buffer[i] === 10) count += 1;
      last = buffer[read - 1];
    }
    return last === 10 ? count : count + 1;
  } finally { closeSync(fd); }
}

// Line counts per file, read once per check.
function counter() {
  const cache = new Map();
  return (path) => {
    if (cache.has(path)) return cache.get(path);
    const stat = statOf(path);
    let result = null;
    if (stat?.isFile()) {
      try { result = stat.size > MAX_READ_BYTES ? { lines: Infinity } : { lines: lineCount(path, stat.size) }; } catch { result = null; }
    }
    cache.set(path, result);
    return result;
  };
}

const expandHome = (path) => (path.startsWith('~/') && process.env.HOME ? join(process.env.HOME, path.slice(2)) : path);

/**
 * Check the citations in `value`. `dirs` are the step's cwd and add-dirs,
 * `calls` the worker's tool calls this attempt (outside-writes.js `toolCalls`);
 * the files they read or wrote are matched by suffix or bare name. Returns the attempt's `citations`
 * record: `{ checked, total, resolved, bad: [{cite, why}] (at most 10), why? }`.
 * `checked: false` (why `no reads recorded`) when a cite did not resolve
 * through the dirs and there were no reads to check it against.
 */
export function checkCitations({ value, dirs = [], calls = [], baseDir = null } = {}) {
  const cites = findCitations(value);
  const base = baseDir ?? dirs[0] ?? null;
  const shell = namedPaths(calls ?? [], base);
  const shellRoots = shell.dirs.slice(0, SHELL_ROOTS_MAX);
  // Files read through a tool, then paths named in commands (a path may be a file).
  const files = [...new Set([...readPaths(calls ?? [], base), ...shellRoots])];
  // A command naming no path (`ls`, relative reads) is not a read we can follow.
  const readSomething = files.length > 0;
  const linesOf = counter();
  let resolved = 0;
  let unresolvedByDirs = 0;
  const bad = [];
  for (const item of cites.slice(0, CITATIONS_MAX_CHECKED)) {
    const path = expandHome(item.path);
    const direct = isAbsolute(path) ? [path] : dirs.filter(Boolean).map((dir) => join(dir, path));
    const fromReads = isAbsolute(path) ? [] : [
      ...files.filter((file) => file === path || file.endsWith(`/${path}`) || (!path.includes('/') && basename(file) === path)),
      ...shellRoots.map((dir) => join(dir, path)),
    ];
    const fits = (candidate) => { const known = linesOf(candidate); return known && item.end <= known.lines && item.start >= 1; };
    if (direct.some(fits)) { resolved += 1; continue; }
    unresolvedByDirs += 1;
    if (fromReads.some(fits)) { resolved += 1; unresolvedByDirs -= 1; continue; }
    const existing = [...direct, ...fromReads].map((candidate) => linesOf(candidate)).find(Boolean);
    const past = item.start < 1 ? item.start : item.end;
    bad.push({ cite: item.cite, why: existing ? `line ${past} past the end (${existing.lines} lines)` : 'no such file' });
  }
  if (unresolvedByDirs > 0 && !readSomething) return { checked: false, total: cites.length, resolved, bad: [], why: NO_READS };
  return { checked: true, total: cites.length, resolved, bad: bad.slice(0, CITATIONS_BAD_KEPT) };
}

/** The failure `why` for a record with bad cites: up to 3 named, then `and N others`. */
export function citationFailureWhy(record) {
  const bad = record?.bad ?? [];
  const count = Math.max(bad.length, Math.min(record?.total ?? 0, CITATIONS_MAX_CHECKED) - (record?.resolved ?? 0));
  const named = bad.slice(0, 3).map((item) => `${item.cite} (${item.why})`).join('; ');
  const others = count - Math.min(3, bad.length);
  return `bad citation${count === 1 ? '' : 's'}: ${named}${others > 0 ? ` and ${others} other${others === 1 ? '' : 's'}` : ''}`;
}

/** Whether an attempt's citations make its step `citations checked`. */
export function citationsHeld(record) {
  return record?.checked === true && record.total > 0 && Array.isArray(record.bad) && record.bad.length === 0;
}

const RECORD_FIELDS = new Set(['checked', 'total', 'resolved', 'bad', 'why']);
const nonNegative = (value) => Number.isInteger(value) && value >= 0;

/** The first issue with a stored `citations` record, or null. */
export function citationsRecordIssue(value, at) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return `${at} must be an object`;
  for (const key of Object.keys(value)) if (!RECORD_FIELDS.has(key)) return `${at}.${key} is not allowed`;
  if (typeof value.checked !== 'boolean') return `${at}.checked must be a boolean`;
  if (!nonNegative(value.total) || !nonNegative(value.resolved) || value.resolved > value.total) return `${at}.total and resolved must be counts, resolved at most total`;
  if (!Array.isArray(value.bad) || value.bad.length > CITATIONS_BAD_KEPT) return `${at}.bad must list at most ${CITATIONS_BAD_KEPT} items`;
  for (const [index, item] of value.bad.entries()) {
    if (!item || typeof item !== 'object' || Object.keys(item).sort().join(',') !== 'cite,why'
      || typeof item.cite !== 'string' || typeof item.why !== 'string') return `${at}.bad[${index}] must hold exactly cite and why strings`;
  }
  if (value.why !== undefined && typeof value.why !== 'string') return `${at}.why must be a string`;
  return null;
}
