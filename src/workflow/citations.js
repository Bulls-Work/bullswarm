// Citations checked (0.42, Second Mate 5 Dec 2026). A step whose answer passed
// its schema gets the `path:LINE` references in that answer checked: each must
// name a file and a line inside it. Last week the cwd was often an output or
// scratch folder while the worker read code in another repo, so a cite
// resolves against the cwd and add-dirs first, then against the files the
// worker read or wrote (its stream's tool calls). Line counts are read when
// the check runs, right after the worker, so the tree is the one it saw.
import { execFileSync } from 'node:child_process';
import { closeSync, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, normalize, relative, resolve } from 'node:path';
import { namedPaths, readPaths } from './outside-writes.js';

export const CITATIONS_MAX_CHECKED = 200;
export const CITATIONS_BAD_KEPT = 10;
const MAX_READ_BYTES = 5 * 1024 * 1024;
// A range that begins inside the file may end this many lines past its end
// (26 Dec 2026: `run_state.py:522-540` for a file of 537 lines): the place is
// right and only the count at the end is off. One line past the end stays bad.
const RANGE_END_SLACK = 3;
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
// Folders such as `(main)`, `[id]`, `[[...slug]]` or `$org` (Next.js and other
// file routers): CITE stops at the bracket, so `app/(main)/a.tsx:3` was read as
// the absolute `/a.tsx` and a real file refused (23 Dec 2026). This reads the
// part of the path that ends right where such a match begins.
const ROUTE_FOLDER_END = /[)\]$]$/;
const ROUTE_FOLDERS = /(?:[\w.@+$~/-]|\([\w.@+$=-]+\)|\[[\w.@+$=-]+\]|\[\[[\w.@+$=-]+\]\])+$/;
const ROUTE_FOLDERS_MAX = 400;
// Text right before those folders that shows the path began earlier, in
// characters not read here (`x/日本(main)/a.js`, `x/%(main)/a.js`): only its
// tail is known, so it is tried as written and never as a shortened path.
const PATH_GOES_ON = /(?:[\p{L}\p{M}\p{N})\]]|\/[^\s"'`<>(]*)$/u;
// host:port with a domain name: example.com:8080. A bare `name.tld` only.
// A web address with no scheme: github.com/o/r/blob/main/a.js:3 (host's last label in TLDS).
const SCHEMELESS = /(?<![\w./@~-])(?:[a-z0-9-]+\.)+([a-z]{2,})\/[^\s"'<>`]*/gi;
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
  for (const raw of strings(value)) {
    const text = raw.replace(URL, ' ').replace(SCHEMELESS, (url, tld) => (TLDS.has(tld.toLowerCase()) ? ' ' : url));
    for (const match of text.matchAll(CITE)) {
      const [cite, path, ext, a, b] = match;
      if (!/[A-Za-z]/.test(ext)) continue;
      if (!path.includes('/') && TLDS.has(ext.toLowerCase())) continue;
      // `C:/repo/a.js:3` is a Windows drive path, never the posix `/repo/a.js`.
      const lead = routeFolders(text, match.index);
      const from = match.index - lead.length;
      if (/(?:^|[^\w])[A-Za-z]:$/.test(text.slice(Math.max(0, from - 3), from))) continue;
      const whole = `${lead}${cite}`;
      if (seen.has(whole)) continue;
      const start = Number(a);
      const item = { cite: whole, path: `${lead}${path}`, start, end: b === undefined ? start : Number(b) };
      // `"dir with space/a.js:3"`: the regex stops at the space, so the quoted
      // whole is kept as another path to try.
      const quoted = spacedQuote(text, from);
      if (quoted) item.alt = `${quoted}${item.path}`;
      if (lead) {
        // What CITE read by itself, judged after the whole path. The same cite
        // earlier in the text, quoted with a space in its path, lends that path.
        const alt = seen.get(cite)?.alt;
        item.short = { path, ...(alt ? { alt } : {}), start, end: item.end };
        if (PATH_GOES_ON.test(text.slice(Math.max(0, from - 200), from))) item.tailOnly = true;
      }
      seen.set(whole, item);
    }
  }
  return [...seen.values()];
}

// The part of a path before `index` that CITE cannot read, or ''.
function routeFolders(text, index) {
  const before = text.slice(Math.max(0, index - ROUTE_FOLDERS_MAX), index);
  return ROUTE_FOLDER_END.test(before) ? (ROUTE_FOLDERS.exec(before)?.[0] ?? '') : '';
}

// The text from an opening quote on the same line up to `index`, when it holds a space.
function spacedQuote(text, index) {
  const before = text.slice(0, index);
  const open = Math.max(before.lastIndexOf('"'), before.lastIndexOf("'"), before.lastIndexOf('`'));
  if (open < 0) return null;
  const inside = before.slice(open + 1);
  // Only when the cite starts right after a space inside the quote; an extra
  // candidate that resolves nowhere changes nothing.
  if (inside.includes('\n') || !/ $/.test(inside)) return null;
  return inside;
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

// A shortened path to a tracked file (bug fix 1219: 76 of 137 rejected cites
// in a week named a real file by its tail, `routes/documents.ts` for
// `src/apps/web/.../routes/documents.ts`, in files the worker never opened).
const LS_FILES_TIMEOUT_MS = 5000;
const LS_FILES_MAX_BYTES = 32 * 1024 * 1024;

// The git work trees the worker worked in (bug fix 1222: a review that ran in
// a notes folder and read code in a worktree elsewhere was failed for citing
// real files there). Found by walking up to a `.git`, from each file or folder
// the worker named; at most REPOS_MAX.
const REPOS_MAX = 20;
function repoFinder() {
  const cache = new Map();
  return (path) => {
    const passed = [];
    let dir = statOf(path)?.isDirectory() ? path : dirname(path);
    let top = null;
    while (true) {
      if (cache.has(dir)) { top = cache.get(dir); break; }
      passed.push(dir);
      if (statOf(join(dir, '.git'))) { top = dir; break; }
      const up = dirname(dir);
      if (up === dir) break;
      dir = up;
    }
    for (const item of passed) cache.set(item, top);
    return top;
  };
}

// What two work trees of one repository share: its common `.git` folder. The
// `.git` of a linked work tree or a submodule is a file, `gitdir: <folder>`.
// A linked work tree's folder names the common one in `commondir`; a submodule
// checked out in a linked work tree lives in `worktrees/<name>/modules/`.
const GIT_POINTER_MAX_BYTES = 8 * 1024;
const smallFile = (path) => { const stat = statOf(path); return stat?.isFile() && stat.size <= GIT_POINTER_MAX_BYTES ? readFileSync(path, 'utf8') : null; };
function commonGitDir(top) {
  const git = join(top, '.git');
  try {
    if (statOf(git)?.isDirectory()) return realpathSync(git);
    const named = smallFile(git)?.match(/^gitdir:\s*(.+?)\s*$/m)?.[1];
    if (named) {
      const folder = realpathSync(resolve(top, named));
      const common = smallFile(join(folder, 'commondir'))?.trim();
      if (common) return realpathSync(resolve(folder, common));
      const [, tree, modules] = /^(.*\/worktrees\/[^/]+)(\/modules\/.*)$/.exec(folder) ?? [];
      const shared = tree && smallFile(join(tree, 'commondir'))?.trim();
      return shared ? `${realpathSync(resolve(tree, shared))}${modules}` : folder;
    }
  } catch { /* no readable .git: the tree stands for itself */ }
  return git;
}

// The files on disk among `paths`, as one list of copies per file: the same
// path in two work trees of one repository is one file, seen twice.
function fileGrouper(repoOf) {
  const commons = new Map();
  const identity = (file) => {
    const top = repoOf(file);
    if (!top) return file;
    if (!commons.has(top)) commons.set(top, commonGitDir(top));
    return `${commons.get(top)}\0${relative(top, file)}`;
  };
  return (paths) => {
    const files = new Map();
    for (const file of new Set(paths)) {
      if (!statOf(file)?.isFile()) continue;
      const key = identity(file);
      files.set(key, [...(files.get(key) ?? []), file]);
    }
    return [...files.values()];
  };
}

// The tracked files of each dir inside a git work tree, listed at most once
// per check (`git ls-files`, relative to the dir). A dir with no git, or any
// error, lists nothing.
function trackedLister(dirs, group, cache, run = execFileSync) {
  // Per dir: tracked paths grouped by their last segment, so a cite only
  // compares paths with its own file name (final review 7ini5a: a linear scan
  // per cite took ~3 s for 200 cites over 500k files, inside a sync validator).
  const list = (dir) => {
    if (cache.has(dir)) return cache.get(dir);
    const byName = new Map();
    try {
      const out = run('git', ['-C', dir, 'ls-files', '-z'], {
        encoding: 'utf8', timeout: LS_FILES_TIMEOUT_MS, maxBuffer: LS_FILES_MAX_BYTES, stdio: ['ignore', 'pipe', 'ignore'],
      });
      for (const rel of String(out).split('\0')) {
        if (!rel) continue;
        const name = rel.slice(rel.lastIndexOf('/') + 1);
        const same = byName.get(name);
        if (same) same.push(rel); else byName.set(name, [rel]);
      }
    } catch { byName.clear(); }
    cache.set(dir, byName);
    return byName;
  };
  // A dir reached by two names (a symlink, macOS /var and /private/var) is
  // one dir: each is keyed by its real path.
  const real = (dir) => { try { return realpathSync(dir); } catch { return dir; } };
  const roots = [...new Set(dirs.filter(Boolean).map(real))];
  // The tracked files, on disk, whose path ends with `/<path>` (a whole
  // segment), as one list of copies per file.
  return (path) => {
    const found = new Set();
    const name = path.slice(path.lastIndexOf('/') + 1);
    for (const dir of roots) {
      for (const rel of list(dir).get(name) ?? []) if (rel.endsWith(`/${path}`)) found.add(join(dir, rel));
    }
    // A tracked file deleted from the work tree is not a file to cite: only
    // files on disk count, so it neither resolves a cite nor makes one ambiguous.
    return group(found);
  };
}

const shortenedCandidate = (path) => !isAbsolute(path) && path.includes('/') && !path.startsWith('../');

const expandHome = (path) => (path.startsWith('~/') && process.env.HOME ? join(process.env.HOME, path.slice(2)) : path);

/**
 * Check the citations in `value`. `dirs` are the step's cwd and add-dirs,
 * `calls` the worker's tool calls this attempt and `earlierCalls` the step's
 * earlier attempts' (outside-writes.js `toolCalls`); the files they read or
 * wrote are matched by suffix or bare name. A relative cite with a `/` that still names no file
 * is matched against the tracked files (`git ls-files`) of `dirs`; if none,
 * tried from the top of each git work tree the worker named a path in; if
 * none, matched against the tracked files of those. One file decides, two or
 * more are bad (`ambiguous`). Returns the attempt's `citations`
 * record: `{ checked, total, resolved, bad: [{cite, why}] (at most 10), why? }`.
 * `checked: false` (why `no reads recorded`) when a cite did not resolve
 * through the dirs and there were no reads to check it against.
 */
export function checkCitations({ value, dirs = [], calls = [], earlierCalls = [], baseDir = null } = {}) {
  const cites = findCitations(value);
  const context = { dirs, base: baseDir ?? dirs[0] ?? null, linesOf: counter(), repoOf: repoFinder(), lists: new Map() };
  const own = judgeCites(cites.slice(0, CITATIONS_MAX_CHECKED), calls ?? [], context);
  // This attempt's own calls judge first. What earlier attempts opened is only
  // asked about the cites that failed, and only to resolve them: it can never
  // make a cite worse.
  const failed = own.verdicts.filter((verdict) => verdict.why);
  if (failed.length && earlierCalls?.length) {
    const again = judgeCites(failed.map((verdict) => verdict.item), [...(calls ?? []), ...earlierCalls], context);
    again.verdicts.forEach((verdict, index) => { if (verdict.resolved) delete failed[index].why; });
  }
  const bad = own.verdicts.filter((verdict) => verdict.why).map(({ item, why }) => ({ cite: item.cite, why }));
  const dropped = own.verdicts.filter((verdict) => verdict.dropped).length;
  const total = cites.length - dropped;
  const resolved = own.verdicts.length - dropped - bad.length;
  if (bad.length && !own.readSomething) return { checked: false, total, resolved, bad: [], why: NO_READS };
  return { checked: true, total, resolved, bad: bad.slice(0, CITATIONS_BAD_KEPT) };
}

// Each cite against the dirs and the files `calls` opened:
// `{ item, resolved }`, `{ item, dropped }` or `{ item, why }`, in order.
function judgeCites(cites, calls, { dirs, base, linesOf, repoOf, lists }) {
  // Files read through a tool, then paths named in commands (a path may be a file).
  const files = [...new Set([...readPaths(calls, base), ...namedPaths(calls, base).dirs.slice(0, SHELL_ROOTS_MAX)])];
  // Folders the worker searched (Grep/Glob `path`, `cd` targets) are roots.
  const roots = files.filter((file) => statOf(file)?.isDirectory()).slice(0, SHELL_ROOTS_MAX);
  const group = fileGrouper(repoOf);
  let searches = null;
  // Where a cite that names no file is looked for, in turn: a shortened path
  // in the step's own dirs; then, in the repositories the worker named a path
  // in, the whole path from the top, and a shortened path. The first that
  // finds a file decides, so a second repository never changes what the
  // step's own dirs already answer.
  const searchesInTurn = () => {
    const tops = [...new Set(files.map(repoOf).filter(Boolean))].slice(0, REPOS_MAX);
    return [trackedLister(dirs, group, lists), (path) => group(tops.map((top) => join(top, path))), trackedLister(tops, group, lists)];
  };
  const judgeOne = (item) => {
    // `./src/a.js` matches a read `/repo/src/a.js`; a leading `../` stays.
    const paths = [item.path, item.alt].filter(Boolean).map(expandHome).map((path) => (isAbsolute(path) ? path : normalize(path)));
    const direct = paths.flatMap((path) => (isAbsolute(path) ? [path] : dirs.filter(Boolean).map((dir) => join(dir, path))));
    const fromReads = paths.flatMap((path) => (isAbsolute(path) || item.tailOnly ? [] : [
      ...files.filter((file) => file === path || file.endsWith(`/${path}`) || (!path.includes('/') && basename(file) === path)),
      ...roots.map((dir) => join(dir, path)),
    ]));
    const fits = (candidate) => {
      const known = linesOf(candidate);
      if (!known || item.start < 1 || item.start > item.end || item.start > known.lines) return false;
      return item.end <= known.lines + (item.end > item.start ? RANGE_END_SLACK : 0);
    };
    if (direct.some(fits) || fromReads.some(fits)) return { resolved: true };
    let existing = [...direct, ...fromReads].map((candidate) => linesOf(candidate)).find(Boolean);
    // Not resolved by the rules above (no file, or a line past its end): a
    // shortened path to exactly one tracked file is that file; two or more
    // are ambiguous, never guessed. None leaves the why as it was.
    // Only when no file is found at all: a file that exists where the cite
    // points, with a line past its end, stays that file's error (a deeper
    // file with the same tail must not rescue it).
    const shortened = existing || item.tailOnly ? [] : paths.filter(shortenedCandidate);
    let candidates = [];
    if (shortened.length) {
      searches ??= searchesInTurn();
      for (const search of searches) {
        candidates = shortened.map(search).find((found) => found.length) ?? [];
        if (candidates.length) break;
      }
    }
    if (candidates.length > 1) return { why: `ambiguous: ${candidates.length} files end with ${item.path}` };
    if (candidates.length === 1) {
      if (candidates[0].some(fits)) return { resolved: true };
      existing = candidates[0].map((candidate) => linesOf(candidate)).find(Boolean);
    }
    // A bare dotted name that is no file anywhere (`redis.svc:6379`,
    // `api.myhost:8080`) is a host:port, not a cite.
    if (!existing && !item.path.includes('/')) return { dropped: true };
    if (!existing) return { why: 'no such file' };
    // The bad bound is named: a start below 1 or past the end first, then a
    // reversed range (start after end), then an end past the end.
    const past = item.start < 1 || item.start > existing.lines ? item.start : item.end;
    if (past === item.end && item.start > item.end) return { why: `reversed range: line ${item.start} comes after line ${item.end}` };
    return { why: `line ${past} past the end (${existing.lines} lines)` };
  };
  // The whole path first. The shorter reading of a path with bracket folders is
  // what was judged before 23 Dec 2026. It may resolve or drop a cite whose
  // whole path is bad, and never supplies the reason; it decides alone when the
  // whole is no path at all (`(see)README.md:3`).
  const judge = (item) => {
    const whole = judgeOne(item);
    if (whole.resolved || !item.short) return whole;
    const short = judgeOne(item.short);
    return whole.dropped || !short.why ? short : whole;
  };
  // A command naming no path (`ls`, relative reads) is not a read we can follow.
  return { verdicts: cites.map((item) => ({ item, ...judge(item) })), readSomething: files.length > 0 };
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
