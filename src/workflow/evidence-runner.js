// The stage-2 evidence runner (spec E5-E12, E16, E19, E26; §2.4-§2.7).
//
// After a program step's worker finishes, the kernel runs the step's declared
// checks itself: a shell command that must exit 0, or a JSON file that must
// match a schema (bin/check-schema.js in a child process). Checks run one at
// a time, asynchronously (the kernel heartbeat must keep beating), each in its
// own process group that is always killed when the shell exits, so a
// background process the check leaves in that group is stopped. A process that
// starts its own session (setsid, a daemon) is not in the group and keeps
// running. A command passes on the shell's last exit code, so in
// `npm test | tee log` only `tee` counts unless the command sets pipefail.
//
// Imports only Node built-ins, BoundedCapture, clipUtf8 and the worker id.

import { spawn as nodeSpawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync, chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmdirSync, rmSync,
  statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BoundedCapture } from '../lib/bounded-capture.js';
import { clipUtf8 } from '../lib/attempt-stream.js';
import { WORKER_ENV, workerId } from '../lib/caller.js';
import { hideKeys, terminalLine, terminalText } from '../lib/terminal-text.js';

export const EVIDENCE_MAX_ITEMS = 5;
export const EVIDENCE_DEFAULT_TIMEOUT_SEC = 120;
export const EVIDENCE_MAX_TIMEOUT_SEC = 600;
export const EVIDENCE_TAIL_BYTES = 2048;
export const EVIDENCE_LOG_BYTES = 1024 * 1024;
export const EVIDENCE_HEARTBEAT_MS = 30_000;
export const EVIDENCE_CANCEL_POLL_MS = 250;
export const EVIDENCE_KILL_GRACE_MS = 2000;
export const CHECKER_PATH = fileURLToPath(new URL('../../bin/check-schema.js', import.meta.url));
export const EVIDENCE_ENV_KEYS = Object.freeze(['BULLSWARM_EVIDENCE', 'BULLSWARM_STEP_ID', 'BULLSWARM_STEP_OUTPUT', 'BULLSWARM_RUN_DIR']);
export const EVIDENCE_OUTPUT_FILE = '$output';

const MAX_LISTED_PATHS = 20;
const MAX_STORED_ERRORS = 5;
const MAX_ERROR_CHARS = 200;
const MAX_STORED_NOTES = 3;
const LABEL_CHARS = 80;
const WHY_LINE_CHARS = 100;
const WHY_CHARS = 240;
// What the check and how it ended may take of it beside a quote of the worker.
const LEAD_CHARS = 180;
const LEAD_LABEL_CHARS = 90;
const ITEM_WHY_CHARS = 1000;
const DEPTH_ENV = 'BULLSWARM_DEPTH';
const GIT_OPTS = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000, maxBuffer: 64 * 1024 * 1024 };
const IGNORED_TREES = new Set(['node_modules']);
// The most bytes of pre-existing out-of-scope files a private copy keeps at
// item 1 so a check that rewrites or deletes one can be undone (E11).
export const EVIDENCE_KEPT_BYTES = 16 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Text helpers

const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

export function stripAnsi(text) {
  return String(text ?? '').replace(ANSI, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/**
 * The end of `text` in at most `bytes` UTF-8 bytes, never splitting a
 * character, and cut at a line start when the window holds a line break.
 */
export function tailLines(text, bytes = EVIDENCE_TAIL_BYTES) {
  const source = String(text ?? '');
  if (Buffer.byteLength(source, 'utf8') <= bytes) return source;
  let lo = 0;
  let hi = source.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (Buffer.byteLength(source.slice(mid), 'utf8') <= bytes) hi = mid;
    else lo = mid + 1;
  }
  if (lo < source.length && /[\uDC00-\uDFFF]/.test(source[lo])) lo += 1;
  const window = source.slice(lo);
  if (lo > 0 && source[lo - 1] !== '\n') {
    const newline = window.indexOf('\n');
    if (newline >= 0 && newline < window.length - 1) return window.slice(newline + 1);
  }
  return window;
}

function cutChars(text, max) {
  const value = String(text ?? '');
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

function cutAtWord(text, max) {
  const value = String(text ?? '');
  if (value.length <= max) return value;
  const head = value.slice(0, max - 1);
  const space = head.lastIndexOf(' ');
  return `${(space >= max / 2 ? head.slice(0, space) : head).trimEnd()}…`;
}

// POSIX-quote a word only when the shell would split or expand it.
function shellWord(value) {
  const text = String(value ?? '');
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(text) ? text : `'${text.replaceAll("'", `'"'"'`)}'`;
}

function listPaths(paths) {
  return [...paths].slice(0, MAX_LISTED_PATHS);
}

const isOutputItem = (item) => item?.type === 'schema' && item.file === EVIDENCE_OUTPUT_FILE;

export function evidenceItemFormat(item) {
  if (item?.format === 'json' || item?.format === 'jsonl') return item.format;
  if (isOutputItem(item)) return 'json';
  return /\.(jsonl|ndjson)$/i.test(String(item?.file ?? '')) ? 'jsonl' : 'json';
}

// The program validator enforces 1-EVIDENCE_MAX_TIMEOUT_SEC, but a stored
// program may skip revalidation, so the runner applies the same bound itself.
export function evidenceItemTimeoutSec(item) {
  const value = item?.timeoutSec;
  return Number.isInteger(value) && value >= 1 && value <= EVIDENCE_MAX_TIMEOUT_SEC ? value : EVIDENCE_DEFAULT_TIMEOUT_SEC;
}

/** The cut `cmd`, or `schema <schema> on <file>` (`on your final response` for `$output`). */
export function evidenceItemLabel(item) {
  if (item?.type === 'schema') {
    return `schema ${item.schema} on ${isOutputItem(item) ? 'your final response' : item.file}`;
  }
  return cutAtWord(item?.cmd ?? '', LABEL_CHARS);
}

// ---------------------------------------------------------------------------
// Brief and env

/** The §2.11 brief paragraph and its conditional lines. */
export function evidenceBriefLines(items, { targetDir, checkerPath = CHECKER_PATH, role = null, privateWorkspace = false, readOnly = false } = {}) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return [];
  const lines = [`Bullswarm will run these after you finish, in ${targetDir}, and fails this step if any of them fails:`];
  for (const item of list) {
    const timeoutSec = evidenceItemTimeoutSec(item);
    if (item.type === 'command') {
      lines.push(`- command: \`${item.cmd}\` (passes on exit code 0; stopped after ${timeoutSec}s)`);
    } else if (isOutputItem(item)) {
      const what = evidenceItemFormat(item) === 'jsonl' ? 'only JSON Lines, one record per line,' : 'only JSON';
      lines.push(`- schema: your final response must be ${what} that matches the JSON schema ${item.schema}; Bullswarm checks the saved response`);
    } else {
      const format = evidenceItemFormat(item);
      const byName = /\.(jsonl|ndjson)$/i.test(item.file) ? 'jsonl' : 'json';
      const flag = format === byName ? '' : ` --format ${format}`;
      // `--` only when a path starts with '-', so the usual line stays short.
      const dashes = [item.file, item.schema].some((path) => String(path).startsWith('-')) ? ' --' : '';
      const self = `node ${shellWord(checkerPath)}${flag}${dashes} ${shellWord(item.file)} ${shellWord(item.schema)}`;
      lines.push(readOnly ? `- schema: ${item.file} must match the JSON schema ${item.schema}` : `- schema: ${item.file} must match the JSON schema ${item.schema} (check it yourself: ${self})`);
    }
  }
  // A read-only worker cannot run them (D7).
  if (!readOnly) lines.push('Run them yourself before you finish and fix what fails. Do not change what they check (tests, schemas, scripts) to make them pass. A check that modifies your deliverable fails.');
  if (list.some((item) => isOutputItem(item) || (item.type === 'command' && String(item.cmd).includes('BULLSWARM_STEP_OUTPUT')))) {
    lines.push('Checks that read your final response ($BULLSWARM_STEP_OUTPUT) can only run after you finish; make your final response exactly what they expect.');
  }
  if (role === 'act') {
    lines.push('Never repeat an action to make a check pass; a failed check goes to the caller, not back to you.');
  }
  if (privateWorkspace && !readOnly) {
    lines.push('Only your territory files are merged back. Delete any file a check you ran created outside them before you finish, or the step fails as out of scope.');
  }
  return lines;
}

function realPath(path) {
  try { return realpathSync(path); } catch { return resolve(path); }
}

/** The E6 env: the kernel's own env with the depth raised by one, and the four BULLSWARM_* variables.
 * BULLSWARM_WORKER names this run and step, as for the step's own worker
 * (workerEnv in v2-dispatch.js): a check steers only runs this step started.
 * The id of an outer worker, which a nested run's kernel inherits, never
 * passes through; with no run (`plan validate --try-checks`) there is none.
 */
export function evidenceEnv(parentEnv = process.env, { cwd, runId = null, stepId, outFile, runDir } = {}) {
  const depth = Number.parseInt(parentEnv?.[DEPTH_ENV] ?? '0', 10);
  const { [WORKER_ENV]: _outer, ...inherited } = parentEnv ?? {};
  const worker = workerId(`${runId}/${stepId}`);
  return {
    ...inherited,
    ...(worker ? { [WORKER_ENV]: worker } : {}),
    [DEPTH_ENV]: String((Number.isFinite(depth) && depth >= 0 ? depth : 0) + 1),
    PWD: realPath(cwd),
    BULLSWARM_EVIDENCE: '1',
    BULLSWARM_STEP_ID: String(stepId ?? ''),
    BULLSWARM_STEP_OUTPUT: resolve(outFile),
    BULLSWARM_RUN_DIR: resolve(runDir),
  };
}

/**
 * BULLSWARM_EVIDENCE_WRAP: an absolute path to an executable that runs a
 * command check as `<wrap> /bin/sh -c <cmd>` (a machine's test-slot queue).
 * Unset, relative or not a file: the plain `/bin/sh -c <cmd>`. A file that
 * is not executable is kept, so every command check fails to start (EACCES)
 * instead of silently running outside the machine's slot queue.
 */
function evidenceWrapBin(env) {
  const bin = String(env?.BULLSWARM_EVIDENCE_WRAP ?? '').trim();
  if (!bin || !bin.startsWith('/')) return '';
  try { return statSync(bin).isFile() ? bin : ''; } catch { return ''; }
}

/**
 * BULLSWARM_EVIDENCE_SLOT_WAIT_SEC: the longest a wrapped check may queue,
 * added to its timeout. A whole number of seconds, at most 3600; anything
 * else ('30s', '1e3', '2.9', '-5') is 0.
 */
export function evidenceSlotWaitSec(env) {
  const raw = String(env?.BULLSWARM_EVIDENCE_SLOT_WAIT_SEC ?? '').trim();
  return /^\d+$/.test(raw) ? Math.min(3600, Number(raw)) : 0;
}

/** In an isolated run, replace the caller's cwd inside each `cmd` with the copy (the prompt's rule). */
export function rewriteEvidenceCwd(items, fromDir, toDir) {
  if (!Array.isArray(items) || !fromDir || !toDir || fromDir === toDir) return items;
  return items.map((item) => (item?.type === 'command' && typeof item.cmd === 'string'
    ? { ...item, cmd: item.cmd.split(fromDir).join(toDir) }
    : item));
}

// ---------------------------------------------------------------------------
// One item

function parseCheckerReport(text) {
  const lines = String(text ?? '').split('\n');
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim();
    if (!line.startsWith('{')) continue;
    try {
      const value = JSON.parse(line);
      if (value && typeof value === 'object' && Number.isInteger(value.exit)) return value;
    } catch { /* not the report line */ }
  }
  return null;
}

function seconds(ms) {
  return `${(ms / 1000).toFixed(1)}s`;
}

function writeLog(logFile, { header, body, footer }) {
  if (!logFile) return null;
  try {
    mkdirSync(dirname(logFile), { recursive: true });
    const text = body ? (body.endsWith('\n') ? body : `${body}\n`) : '';
    writeFileSync(logFile, `${header.join('\n')}\n${text}${footer}\n`);
    return resolve(logFile);
  } catch {
    return null;
  }
}

/**
 * Run one evidence item. Resolves to
 * `{ status, exit, timedOut?, deadlineSec?, signal?, stopped?, durationMs, tail, log, why,
 *    errorCount?, errors?, notes?, fault? }` (§2.4, §2.6). `status` is
 * `passed`, `failed`, or `not-run` with `stopped: true` (E16).
 */
export function runEvidenceItem(item, {
  cwd, env = process.env, outFile, logFile, onSpawn = null, onWorkerExit = null,
  shouldCancel = () => false, onHeartbeat = null, spawn = nodeSpawn, now = Date.now,
  killGrace = EVIDENCE_KILL_GRACE_MS, heartbeatMs = EVIDENCE_HEARTBEAT_MS, pollMs = EVIDENCE_CANCEL_POLL_MS,
  checkerPath = CHECKER_PATH, execPath = process.execPath,
} = {}) {
  const timeoutSec = evidenceItemTimeoutSec(item);
  const realCwd = realPath(cwd);
  const schemaItem = item?.type === 'schema';
  const wrapBin = schemaItem ? '' : evidenceWrapBin(env);
  const slotWaitSec = wrapBin ? evidenceSlotWaitSec(env) : 0;
  const command = schemaItem ? execPath : (wrapBin || '/bin/sh');
  const args = schemaItem
    ? [checkerPath, '--json', '--format', evidenceItemFormat(item), ...(isOutputItem(item) ? ['--unfence'] : []), '--',
      isOutputItem(item) ? resolve(outFile) : item.file, item.schema]
    : (wrapBin ? ['/bin/sh', '-c', item.cmd] : ['-c', item.cmd]);
  const childEnv = schemaItem ? checkerEnv(env) : env;
  const shown = schemaItem ? `${command} ${args.join(' ')}` : item.cmd;
  const deadlineSec = timeoutSec + slotWaitSec;
  const header = [`$ ${clipUtf8(shown, 8192)}`, `cwd: ${realCwd}`, `timeout: ${slotWaitSec ? `${deadlineSec}s (check ${timeoutSec}s + slot wait ${slotWaitSec}s)` : `${timeoutSec}s`}`];
  const capture = new BoundedCapture(EVIDENCE_LOG_BYTES);
  const startedAt = now();

  return new Promise((resolvePromise) => {
    let child;
    let pid = null;
    let killedFor = null;
    let exited = false;
    let settled = false;
    const timers = new Set();
    const later = (fn, ms) => { const timer = setTimeout(() => { timers.delete(timer); fn(); }, ms); timers.add(timer); return timer; };
    const clearAll = () => { for (const timer of timers) { clearTimeout(timer); clearInterval(timer); } timers.clear(); };
    const killGroup = (signal) => {
      if (!pid) return;
      try { process.kill(-pid, signal); } catch { /* ESRCH: the group is gone */ }
    };
    const stopGroup = (reason) => {
      if (killedFor || exited) return;
      killedFor = reason;
      killGroup('SIGTERM');
      later(() => killGroup('SIGKILL'), killGrace);
    };

    const finish = (result, footer) => {
      if (settled) return;
      settled = true;
      clearAll();
      const durationMs = Math.max(0, now() - startedAt);
      const raw = capture.text();
      const log = writeLog(logFile, { header, body: raw, footer: `${footer} after ${seconds(durationMs)}` });
      // A key in the output is hidden before the tail is stored or handed on.
      const tail = tailLines(hideKeys(stripAnsi(capture.tailFromLine(EVIDENCE_TAIL_BYTES * 4))), EVIDENCE_TAIL_BYTES).replace(/\s+$/, '');
      resolvePromise({ ...result, durationMs, tail, log });
    };

    const couldNotStart = (error) => finish(
      { status: 'failed', exit: null, why: `could not start: ${error?.message ?? String(error)}` },
      'could not start',
    );

    let cwdIsDirectory = false;
    try { cwdIsDirectory = statSync(realCwd).isDirectory(); } catch { /* missing */ }
    if (!cwdIsDirectory) {
      finish({ status: 'failed', exit: null, why: `working directory not found: ${cwd}` }, 'working directory not found');
      return;
    }
    try {
      child = spawn(command, args, { cwd: realCwd, env: childEnv, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      couldNotStart(error);
      return;
    }
    pid = child.pid ?? null;
    if (pid) {
      try { onSpawn?.(pid); } catch { /* registry errors never stop a check */ }
    }
    for (const stream of [child.stdout, child.stderr]) {
      if (!stream) continue;
      stream.setEncoding('utf8');
      stream.on('data', (chunk) => capture.push(chunk));
      stream.on('error', () => {});
    }

    child.on('error', (error) => {
      if (exited) return;
      exited = true;
      if (pid) { killGroup('SIGKILL'); try { onWorkerExit?.(pid); } catch { /* ignore */ } }
      couldNotStart(error);
    });

    if (!pid) return; // the 'error' event follows

    later(() => stopGroup('timeout'), deadlineSec * 1000);
    const poll = setInterval(() => {
      let cancel = false;
      try { cancel = Boolean(shouldCancel()); } catch { cancel = false; }
      if (cancel) stopGroup('cancel');
    }, pollMs);
    timers.add(poll);
    if (onHeartbeat && heartbeatMs > 0) {
      const beat = setInterval(() => { try { onHeartbeat({ stage: 'running' }); } catch { /* ignore */ } }, heartbeatMs);
      timers.add(beat);
    }

    child.on('exit', (code, signal) => {
      if (exited) return;
      exited = true;
      clearAll();
      // Always kill the group: a background child must not outlive the check
      // or hold the output pipes open.
      killGroup('SIGKILL');
      try { onWorkerExit?.(pid); } catch { /* ignore */ }
      let closed = false;
      const done = () => {
        if (closed) return;
        closed = true;
        child.stdout?.destroy();
        child.stderr?.destroy();
        let cancelled = false;
        try { cancelled = Boolean(shouldCancel()); } catch { cancelled = false; }
        if (killedFor === 'cancel' || cancelled) {
          finish({ status: 'not-run', exit: null, stopped: true, why: 'stopped' }, 'stopped');
          return;
        }
        if (killedFor === 'timeout') {
          const why = slotWaitSec
            ? `timed out after ${deadlineSec}s (check ${timeoutSec}s + slot wait ${slotWaitSec}s)`
            : `timed out after ${timeoutSec}s`;
          finish({ status: 'failed', exit: null, timedOut: true, deadlineSec, why }, 'timed out');
          return;
        }
        if (signal) {
          finish({ status: 'failed', exit: null, signal, why: `killed by ${signal}` }, `killed by ${signal}`);
          return;
        }
        const exit = code ?? null;
        if (schemaItem) {
          const text = capture.text();
          finish(schemaOutcome(exit, parseCheckerReport(text), text), `exit ${exit}`);
          return;
        }
        finish(exit === 0
          ? { status: 'passed', exit: 0, why: null }
          : { status: 'failed', exit, why: `exit ${exit}` }, `exit ${exit}`);
      };
      child.once('close', done);
      const graceTimer = setTimeout(done, killGrace);
      child.once('close', () => clearTimeout(graceTimer));
    });
  });
}

/**
 * The checker's env: the kernel's, without NODE_* variables. A preload
 * (`NODE_OPTIONS=--require …`) that resolves from the kernel's cwd but not
 * the workspace would crash the checker before it reports (F2).
 */
export function checkerEnv(env = process.env) {
  return Object.fromEntries(Object.entries(env ?? {}).filter(([key]) => !key.startsWith('NODE_')));
}

function schemaOutcome(exit, report, text = '') {
  const extra = {};
  if (report) {
    if (report.errorCount > 0) extra.errorCount = report.errorCount;
    const errors = Array.isArray(report.errors) ? report.errors.slice(0, MAX_STORED_ERRORS).map((error) => cutChars(error, MAX_ERROR_CHARS)) : [];
    if (errors.length) extra.errors = errors;
    const notes = Array.isArray(report.notes) ? report.notes.slice(0, MAX_STORED_NOTES).map((note) => cutChars(note, MAX_ERROR_CHARS)) : [];
    if (notes.length) extra.notes = notes;
  }
  if (exit === 0) return { status: 'passed', exit: 0, why: null, ...extra };
  if (report && (exit === 1 || exit === 2) && report.exit === exit && report.why) {
    return { status: 'failed', exit, why: String(report.why), ...extra, ...(exit === 2 && report.fault === 'check' ? { fault: 'check' } : {}) };
  }
  if (!report) {
    // The checker died before its report: the check never ran (E19).
    const line = lastTailLine(stripAnsi(text));
    return { status: 'failed', exit, why: `checker produced no report: ${line ?? `exit ${exit}`}`, fault: 'check' };
  }
  return { status: 'failed', exit, why: `exit ${exit}`, ...extra };
}

// ---------------------------------------------------------------------------
// Side-effect scope (E11, §2.5)

function sha1Bytes(bytes) {
  return createHash('sha1').update(bytes).digest('hex');
}

function sha1File(absolutePath) {
  try { return sha1Bytes(readFileSync(absolutePath)); } catch { return null; }
}

function gitText(execFile, args, cwd) {
  try { return execFile('git', args, { cwd, ...GIT_OPTS }); } catch { return null; }
}

const inIgnoredTree = (path) => path.split('/').some((segment) => IGNORED_TREES.has(segment));

// Null when git cannot see the workspace (not a repository, or the workspace
// folder is itself ignored). Paths are relative to the workspace, which may be
// a subfolder of the repository.
function gitTracked(cwd, execFile) {
  const output = gitText(execFile, ['ls-files', '-z'], cwd);
  if (output == null) return null;
  if (gitText(execFile, ['check-ignore', '-q', '.'], cwd) != null) return null;
  return output.split('\0').filter(Boolean);
}

function gitUntracked(cwd, execFile) {
  const output = gitText(execFile, ['ls-files', '--others', '--exclude-standard', '-z'], cwd);
  return output == null ? [] : output.split('\0').filter((path) => path && !inIgnoredTree(path));
}

function gitHead(cwd, execFile) {
  return gitText(execFile, ['rev-parse', '--verify', '-q', 'HEAD'], cwd)?.trim() || null;
}

function walkFiles(root) {
  const files = [];
  const walk = (directory) => {
    let entries;
    try { entries = readdirSync(directory, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name === '.git' || IGNORED_TREES.has(entry.name)) continue;
      const absolute = join(directory, entry.name);
      if (entry.isDirectory()) walk(absolute);
      else if (entry.isFile() || entry.isSymbolicLink()) files.push(relative(root, absolute).split(sep).join('/'));
    }
  };
  walk(root);
  return files.sort();
}

const unique = (paths) => [...new Set(paths.filter((path) => typeof path === 'string' && path))];

/**
 * The §2.5 scope for one step. `mode` is `private`, `restricted`,
 * `unrestricted` or `other`. The listing is frozen at the first `hash()`
 * (item 1). `head()` returns the commit only where HEAD is compared
 * (unrestricted, private with git), otherwise null; `observedHead()` always
 * returns it (null outside git) for the `headMoved` fact. `untracked()`
 * returns a Map of unignored untracked files outside the scope → sha1 for
 * `private` and `unrestricted`, else null.
 */
export function evidenceScope({ mode, cwd, ownedFiles = [], declaredPaths = [], extraPaths = [], outFile = null, execFile = execFileSync } = {}) {
  const root = realPath(cwd);
  const tracked = gitTracked(root, execFile);
  const git = tracked != null;
  let effective = ['private', 'restricted', 'unrestricted', 'other'].includes(mode) ? mode : 'other';
  if (effective === 'unrestricted' && !git) effective = 'other';
  const out = outFile ? resolve(outFile) : null;
  let frozen = null;

  const freeze = () => {
    if (frozen) return frozen;
    let paths;
    if (effective === 'restricted') paths = [...ownedFiles, ...declaredPaths, ...extraPaths];
    else if (effective === 'unrestricted') paths = [...(gitTracked(root, execFile) ?? []), ...declaredPaths];
    else if (effective === 'private') paths = [...(git ? (gitTracked(root, execFile) ?? []) : walkFiles(root)), ...ownedFiles, ...declaredPaths];
    else paths = [...declaredPaths];
    frozen = unique([...paths, ...(out ? [out] : [])]);
    return frozen;
  };
  const inScope = () => new Set(freeze());
  const absolute = (path) => (isAbsolute(path) ? path : join(root, path));
  const comparesHead = git && (effective === 'unrestricted' || effective === 'private');
  const listsUntracked = effective === 'unrestricted' || effective === 'private';

  return {
    mode: effective,
    git,
    comparesHead,
    cwd: root,
    paths: () => [...freeze()],
    hash() {
      const hashes = new Map();
      for (const path of freeze()) hashes.set(path, sha1File(absolute(path)));
      return hashes;
    },
    head: () => (comparesHead ? gitHead(root, execFile) : null),
    observedHead: () => (git ? gitHead(root, execFile) : null),
    untracked() {
      if (!listsUntracked) return null;
      const scope = inScope();
      const listing = git ? gitUntracked(root, execFile) : walkFiles(root);
      const result = new Map();
      for (const path of listing) if (!scope.has(path)) result.set(path, sha1File(absolute(path)));
      return result;
    },
  };
}

/**
 * E26: `{ <schema path>: sha1 | null }` for each schema item, taken at the
 * step baseline. runStepEvidence compares with the same hashing, so dispatch
 * should build `schemaBaseline` with this.
 */
export function evidenceSchemaBaseline(items, cwd) {
  const root = realPath(cwd);
  const baseline = {};
  for (const item of Array.isArray(items) ? items : []) {
    if (item?.type === 'schema' && typeof item.schema === 'string' && !Object.hasOwn(baseline, item.schema)) {
      baseline[item.schema] = sha1File(join(root, item.schema));
    }
  }
  return baseline;
}

// A key that appears or disappears is a change even when its hash is null
// (a directory entry such as a nested repository's `fixture/`).
function changedKeys(before, after) {
  const keys = new Set([...(before?.keys() ?? []), ...(after?.keys() ?? [])]);
  return [...keys].filter((key) => Boolean(before?.has(key)) !== Boolean(after?.has(key))
    || (before?.get(key) ?? null) !== (after?.get(key) ?? null)).sort();
}

const exists = (path) => { try { lstatSync(path); return true; } catch { return false; } };

/**
 * Delete the files a check created outside a private copy's scope, then any
 * directory that became empty (never `cwd` itself). A directory entry (git
 * lists an untracked nested repository as `name/`) is removed with its
 * contents. Returns `{ removed, unremoved }`: `unremoved` holds the entries
 * still present afterwards (or outside `cwd`).
 */
export function removeCreatedOutOfScope(cwd, paths) {
  const root = realPath(cwd);
  const removed = [];
  const unremoved = [];
  const parents = new Set();
  for (const path of paths ?? []) {
    const target = resolve(root, path);
    if (target === root || !target.startsWith(`${root}${sep}`)) { unremoved.push(path); continue; }
    if (!exists(target)) continue;
    try { rmSync(target, { force: true, recursive: String(path).endsWith('/') }); } catch { /* checked below */ }
    if (exists(target)) { unremoved.push(path); continue; }
    removed.push(path);
    for (let dir = dirname(target); dir !== root && dir.startsWith(`${root}${sep}`); dir = dirname(dir)) parents.add(dir);
  }
  for (const dir of [...parents].sort((a, b) => b.length - a.length)) {
    try { rmdirSync(dir); } catch { /* not empty */ }
  }
  return { removed, unremoved };
}

// The bytes (or link target) and mode of each pre-existing out-of-scope file,
// in path order, until EVIDENCE_KEPT_BYTES; a file past the bound is not kept.
function keepOutOfScope(root, listing, maxBytes) {
  const kept = new Map();
  let total = 0;
  for (const path of [...listing.keys()].sort()) {
    if (path.endsWith('/')) continue;
    const absolute = join(root, path);
    try {
      const stat = lstatSync(absolute);
      if (stat.isSymbolicLink()) { kept.set(path, { link: readlinkSync(absolute) }); continue; }
      if (!stat.isFile() || total + stat.size > maxBytes) continue;
      const bytes = readFileSync(absolute);
      if (total + bytes.length > maxBytes) continue;
      total += bytes.length;
      kept.set(path, { bytes, mode: stat.mode & 0o7777 });
    } catch { /* gone or unreadable: not kept */ }
  }
  return kept;
}

/**
 * Put back the pre-existing unignored untracked files outside a private
 * copy's scope that the checks changed or deleted (E11), from the bytes
 * runStepEvidence kept at item 1. Call it with the runStepEvidence result.
 * Returns `{ restored, unrestored }`: `unrestored` holds each changed path
 * that could not be put back byte-identical (over the kept-bytes bound, a
 * directory entry, or a failed write); it is still changed in the copy.
 */
export function restoreChangedOutOfScope(cwd, evidenceRun) {
  const root = realPath(cwd);
  const kept = evidenceRun?.keptOutOfScope instanceof Map ? evidenceRun.keptOutOfScope : new Map();
  const before = evidenceRun?.untrackedAtStart instanceof Map ? evidenceRun.untrackedAtStart : new Map();
  const restored = [];
  const unrestored = [];
  for (const path of evidenceRun?.changedOutOfScope ?? []) {
    const target = resolve(root, path);
    const copy = kept.get(path);
    if (!copy || target === root || !target.startsWith(`${root}${sep}`)) { unrestored.push(path); continue; }
    try {
      if (exists(target)) rmSync(target, { recursive: true, force: true });
      mkdirSync(dirname(target), { recursive: true });
      if (copy.link != null) symlinkSync(copy.link, target);
      else { writeFileSync(target, copy.bytes); chmodSync(target, copy.mode); }
    } catch { /* checked below */ }
    const same = copy.link != null
      ? (() => { try { return readlinkSync(target) === copy.link; } catch { return false; } })()
      : sha1File(target) === (before.get(path) ?? sha1Bytes(copy.bytes));
    (same ? restored : unrestored).push(path);
  }
  return { restored, unrestored };
}

// ---------------------------------------------------------------------------
// The step

function baseEntry(item) {
  if (item?.type === 'schema') {
    return {
      type: 'schema', file: item.file, schema: item.schema,
      ...(item.format ? { format: item.format } : {}),
      timeoutSec: evidenceItemTimeoutSec(item),
    };
  }
  return { type: 'command', cmd: item?.cmd, timeoutSec: evidenceItemTimeoutSec(item) };
}

function notRunEntry(item, why) {
  // Never started, so there is no log: the key is absent, not null.
  return { ...baseEntry(item), status: 'not-run', exit: null, durationMs: 0, tail: '', why };
}

// `evidence-step-attempt-1-2.log` -> `evidence-step-attempt-1-2-rerun.log`.
function rerunLogFile(logFile) {
  return logFile ? String(logFile).replace(/(\.[^./\\]+)?$/, '-rerun$1') : logFile;
}

function displayPath(path, root) {
  if (!isAbsolute(path)) return path;
  const rel = relative(root, path);
  return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel.split(sep).join('/') : path;
}

/**
 * Run a step's evidence items in order (E10). Resolves to
 * `{ results, failed, stopped, checkFault, why, createdOutOfScope,
 *    changedOutOfScope }`; the last two are private-copy paths for
 * removeCreatedOutOfScope and restoreChangedOutOfScope.
 * `why` is the §2.7 step why when an item failed, `evidence stopped` on a stop.
 */
export async function runStepEvidence(items, {
  cwd, env = process.env, outFile, logFileFor = () => null, scope = null, schemaBaseline = null,
  onSpawn = null, onWorkerExit = null, shouldCancel = () => false, onEvidence = null,
  spawn = nodeSpawn, now = Date.now, killGrace, heartbeatMs, pollMs, checkerPath, execPath,
  keptBytes = EVIDENCE_KEPT_BYTES,
} = {}) {
  const list = Array.isArray(items) ? items.slice(0, EVIDENCE_MAX_ITEMS) : [];
  const root = realPath(cwd);
  const results = [];
  const emit = (event) => { try { onEvidence?.(event); } catch { /* observers never stop checks */ } };
  const cancelled = () => { try { return Boolean(shouldCancel()); } catch { return false; } };
  let stop = null;

  let prevHash = scope ? scope.hash() : null;
  let prevHead = scope ? scope.head() : null;
  const firstUntracked = scope ? scope.untracked() : null;
  let prevUntracked = firstUntracked;
  const kept = scope?.mode === 'private' && firstUntracked && list.length ? keepOutOfScope(root, firstUntracked, keptBytes) : new Map();

  for (let index = 0; index < list.length; index += 1) {
    const item = list[index];
    if (stop === 'changed') { results.push(notRunEntry(item, 'not run: an earlier item changed the deliverable')); continue; }
    if (stop === 'stopped' || cancelled()) { stop = 'stopped'; results.push(notRunEntry(item, 'stopped')); continue; }

    const label = evidenceItemLabel(item);
    const position = { index: index + 1, of: list.length, type: item.type, label };
    emit({ stage: 'started', ...position });

    let schemaChanged = false;
    if (item.type === 'schema' && schemaBaseline) {
      const baseline = schemaBaseline instanceof Map ? schemaBaseline : new Map(Object.entries(schemaBaseline));
      if (baseline.has(item.schema)) schemaChanged = baseline.get(item.schema) !== sha1File(join(root, item.schema));
    }
    const observedBefore = scope ? scope.observedHead() : null;

    const execute = (logFile) => runEvidenceItem(item, {
      cwd: root, env, outFile, logFile, onSpawn, onWorkerExit, shouldCancel,
      onHeartbeat: () => emit({ stage: 'running', ...position }), spawn, now,
      ...(killGrace != null ? { killGrace } : {}),
      ...(heartbeatMs != null ? { heartbeatMs } : {}),
      ...(pollMs != null ? { pollMs } : {}),
      ...(checkerPath ? { checkerPath } : {}),
      ...(execPath ? { execPath } : {}),
    });

    let run = await execute(logFileFor(index + 1));

    // A command that hit its time limit gets one more run before it is
    // judged: a loaded machine is the usual cause, and a rerun costs no
    // worker tokens. Not after a stop or a cancel, not for a schema item, and
    // not once the first run changed the deliverable (same scope check as
    // below, so the rerun judges the tree the first run judged).
    let firstRun = null;
    if (item.type !== 'schema' && run.timedOut && !run.stopped && !cancelled()
      && !(scope && (changedKeys(prevHash, scope.hash()).length || scope.head() !== prevHead))) {
      firstRun = run;
      emit({ stage: 'started', ...position, rerun: true });
      run = await execute(rerunLogFile(logFileFor(index + 1)));
    }

    const entry = { ...baseEntry(item), status: run.status, exit: run.exit };
    if (run.timedOut) entry.timedOut = true;
    if (run.signal) entry.signal = run.signal;
    entry.durationMs = run.durationMs;
    if (run.errorCount != null) entry.errorCount = run.errorCount;
    if (run.errors) entry.errors = run.errors;
    if (run.notes) entry.notes = run.notes;
    let why = run.why;
    const facts = [];
    let rerunPassNote = null;
    if (firstRun) {
      entry.rerunAfterTimeout = true;
      entry.firstDurationMs = firstRun.durationMs;
      if (run.status === 'passed') {
        // A command item carries no notes (schema-only, step-vocabulary.js):
        // rerunAfterTimeout says it, and the note goes to the rerun's log
        // once the entry's own verdict (scope check below) is still passed.
        rerunPassNote = `passed on a rerun after the first run timed out after ${firstRun.deadlineSec ?? evidenceItemTimeoutSec(item)}s`;
      } else if (run.timedOut) {
        why = `${firstRun.why}, and again on a rerun`;
      } else if (run.status === 'failed') {
        why = `${firstRun.why}, then ${run.why} on a rerun`;
      }
    }

    if (run.stopped) {
      stop = 'stopped';
    } else if (scope) {
      const hash = scope.hash();
      const changed = changedKeys(prevHash, hash).map((path) => displayPath(path, root));
      const head = scope.head();
      if (head !== prevHead) changed.push('HEAD');
      prevHash = hash;
      prevHead = head;
      if (!scope.comparesHead && scope.git) {
        const observedAfter = scope.observedHead();
        if (observedAfter !== observedBefore) { entry.headMoved = true; facts.push('also: HEAD moved while it ran (another step may have committed)'); }
      }
      const untracked = scope.untracked();
      if (untracked && prevUntracked) {
        const touched = changedKeys(prevUntracked, untracked);
        if (touched.length) { entry.touched = listPaths(touched); facts.push(`also: touched ${entry.touched.join(', ')}`); }
      }
      if (untracked) prevUntracked = untracked;
      if (changed.length) {
        entry.status = 'failed';
        entry.changed = listPaths(changed);
        const files = changed.filter((path) => path !== 'HEAD');
        const parts = [...files.slice(0, MAX_LISTED_PATHS), ...(changed.includes('HEAD') ? ['HEAD moved'] : [])];
        why = `changed the deliverable: ${parts.join(', ')}`;
        stop = 'changed';
      }
    }
    if (schemaChanged) entry.schemaChanged = true;
    if (run.fault) entry.fault = run.fault;
    entry.tail = run.tail;
    if (run.log) entry.log = run.log;
    entry.why = entry.status === 'passed' ? null : cutChars(why, ITEM_WHY_CHARS);
    if (rerunPassNote && entry.status === 'passed') facts.unshift(rerunPassNote);
    if (run.stopped) { entry.status = 'not-run'; entry.exit = null; entry.why = 'stopped'; }
    if (facts.length && run.log) {
      try { appendFileSync(run.log, `${facts.join('\n')}\n`); } catch { /* the log is best effort */ }
    }
    results.push(entry);
    emit({ stage: 'finished', ...position, status: entry.status, why: entry.why, durationMs: entry.durationMs });
  }

  let createdOutOfScope = [];
  let changedOutOfScope = [];
  if (scope?.mode === 'private' && firstUntracked) {
    const finalListing = scope.untracked() ?? new Map();
    createdOutOfScope = [...finalListing.keys()].filter((path) => !firstUntracked.has(path)).sort();
    changedOutOfScope = [...firstUntracked.keys()]
      .filter((path) => !finalListing.has(path) || finalListing.get(path) !== firstUntracked.get(path)).sort();
  }
  const failed = results.some((result) => result.status === 'failed');
  const stopped = stop === 'stopped';
  const checkFault = results.some((result) => result.status === 'failed' && result.fault === 'check');
  const outcome = {
    results,
    failed,
    stopped,
    checkFault,
    why: stopped ? 'evidence stopped' : (failed ? evidenceFailureWhy(results) : null),
    createdOutOfScope,
    changedOutOfScope,
  };
  // What restoreChangedOutOfScope needs, kept off the enumerable result.
  Object.defineProperty(outcome, 'keptOutOfScope', { value: kept, enumerable: false });
  Object.defineProperty(outcome, 'untrackedAtStart', { value: firstUntracked ?? new Map(), enumerable: false });
  return outcome;
}

function lastTailLine(tail) {
  const lines = String(tail ?? '').split('\n').map((line) => line.trim()).filter(Boolean);
  return lines.length ? cutChars(lines[lines.length - 1], WHY_LINE_CHARS) : null;
}

// The label on one line, with its keys hidden before it is cut: a cut could
// leave a part of one that no longer looks like a key.
const failedLabel = (result) => evidenceItemLabel({
  ...result, ...Object.fromEntries(['cmd', 'schema', 'file'].filter((name) => result[name] != null).map((name) => [name, terminalLine(String(result[name]))])),
});

const SHOWN_FAILED = 3;
const SHOWN_TAIL_LINES = 12;

/**
 * What a person needs of each failed check, up to three: `{ check, why, tail,
 * log }`, `tail` its last twelve non-empty lines and `log` the file that holds
 * all of its output. Null when none failed.
 */
export function failedCheckFacts(results) {
  const failed = (results ?? []).filter((result) => result?.status === 'failed').slice(0, SHOWN_FAILED);
  if (!failed.length) return null;
  return failed.map((result) => ({
    check: failedLabel(result),
    why: terminalLine(String(result.why ?? 'failed')),
    tail: terminalText(String(result.tail ?? '')).split(/[\n\u2028\u2029]/).map((line) => line.trimEnd()).filter(Boolean).slice(-SHOWN_TAIL_LINES),
    log: result.log == null ? null : terminalLine(result.log),
  }));
}

/** The same as printed lines, the check's own words behind a mark. */
export function failedCheckLines(facts) {
  return (facts ?? []).flatMap((item) => [
    `failed check: ${item.check} → ${item.why}`,
    ...item.tail.map((line) => `| ${line}`),
    ...(item.log ? [`its whole output: ${item.log}`] : []),
  ]);
}

/**
 * The §2.7 step why: `<label> → <item why>[: <detail>][ (+N more failed)]`,
 * led by the first check fault when any (`check could not run: ` first),
 * else the first failure, cut to 240 characters
 * before `suffix` (` · act steps are not retried`, ` · no retry: …`), which
 * is always kept. With `cutSuffix` (a suffix that quotes the worker) the
 * check and how it ended stay whole and the suffix is cut instead.
 */
export function evidenceFailureWhy(results, { suffix = '', cutSuffix = false } = {}) {
  const failures = (results ?? []).filter((result) => result?.status === 'failed');
  if (!failures.length) return null;
  // A check that could not run is why there is no retry, so it leads.
  const first = failures.find((result) => result.fault === 'check') ?? failures[0];
  const itemWhy = String(first.why ?? 'failed');
  let detail = '';
  if (/^exit -?\d+$/.test(itemWhy) || /^killed by /.test(itemWhy)) {
    const line = lastTailLine(first.tail);
    if (line) detail = `: ${line}`;
  } else if (/^not valid:/.test(itemWhy) && first.errors?.length) {
    detail = `: ${first.errors[0]}`;
  }
  const fault = first.fault === 'check' ? 'check could not run: ' : '';
  const label = failedLabel(first);
  const body = `${fault}${label} → ${itemWhy}${detail}`;
  const more = failures.length > 1 ? ` (+${failures.length - 1} more failed)` : '';
  if (cutSuffix) {
    let lead = `${fault}${label} → ${itemWhy}`;
    if (lead.length > LEAD_CHARS) lead = cutChars(`${fault}${cutAtWord(label, LEAD_LABEL_CHARS)} → ${itemWhy}`, LEAD_CHARS);
    const quoted = cutChars(suffix, WHY_CHARS - lead.length - more.length);
    const room = WHY_CHARS - more.length - quoted.length;
    return `${body.startsWith(lead) && room > lead.length + 3 ? cutChars(body, room) : lead}${more}${quoted}`;
  }
  const kept = `${more}${suffix ?? ''}`;
  const room = Math.max(1, WHY_CHARS - kept.length);
  return `${cutChars(body, room)}${kept}`;
}
