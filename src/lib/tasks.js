// The single-task ledger consumed by the dashboard and the Mod pane.
//
// A run has two durable surfaces with deliberately different lifetimes:
//   - assignments/*.json is the live, cross-process source while the worker is
//     running;
//   - state.json's decisionLog is the finished source after the assignment is
//     released.
// This module normalizes both into the small row shape UI code needs. It is a
// display reader: missing/torn files and older records produce null fields,
// never an exception or a made-up duration. A missing project is recoverable
// only when the old record also preserved its cwd; records with no cwd stay
// anonymous.

import { readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { readJsonSafe } from './fsjson.js';
import { listAssignments } from './assignments.js';
import { projectName } from './project.js';
import { decisionLogArchivePath, readDecisionLog } from './state.js';

const TASK_KIND = 'run';
const TASK_CACHE_PREFIX = 'tasks:';
const PROMPT_MEMO_LIMIT = 256;

function timeMs(value) {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function nullableString(value) {
  return typeof value === 'string' && value ? value : null;
}

function nullableBoolean(value) {
  return typeof value === 'boolean' ? value : null;
}

function finiteNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function durationMs(entry, startedAt, endedAt) {
  const recorded = finiteNumber(entry?.durationMs);
  if (recorded != null && recorded >= 0) return recorded;
  // `wallSec` is the measured worker interval on the legacy decision-log
  // shape. Prefer it over timestamps, whose ISO precision can be coarser.
  const wallSec = finiteNumber(entry?.wallSec);
  if (wallSec != null && wallSec >= 0) return wallSec * 1000;
  const start = timeMs(startedAt);
  const end = timeMs(endedAt);
  if (start != null && end != null && end >= start) return end - start;
  return null;
}

function projectOf(entry) {
  const recorded = nullableString(entry?.project) ?? nullableString(entry?.projectName);
  if (recorded) return recorded;
  const cwd = nullableString(entry?.cwd);
  return cwd ? projectName(cwd) : null;
}

function memoGet(memo, key) {
  if (!memo.has(key)) return undefined;
  const value = memo.get(key);
  memo.delete(key);
  memo.set(key, value);
  return value;
}

function memoSet(memo, key, value) {
  memo.set(key, value);
  while (memo.size > PROMPT_MEMO_LIMIT) memo.delete(memo.keys().next().value);
}

function taskText(record, home, promptMemo = null) {
  if (typeof record?.taskText === 'string' && record.taskText.trim()) return record.taskText;
  const path = nullableString(record?.taskFile);
  if (!path) return null;
  const candidates = [path, home ? join(home, 'runs', basename(path)) : null].filter(Boolean);
  for (const candidate of candidates) {
    let stat;
    try { stat = statSync(candidate); } catch { continue; }
    if (!stat.isFile()) continue;
    // ctime too: a same-size rewrite with its old mtime put back (cp -p,
    // rsync -a, touch -r) still changes ctime.
    const key = promptMemo ? JSON.stringify([candidate, stat.size, stat.mtimeMs, stat.ctimeMs]) : null;
    if (promptMemo) {
      const cached = memoGet(promptMemo, key);
      if (cached !== undefined) return cached;
    }
    try {
      // Task prompts are bounded at write time. Keep a defensive display-side
      // ceiling so a corrupt ledger pointer cannot make the dashboard ingest
      // an arbitrary large file.
      const text = readFileSync(candidate, 'utf8').slice(0, 256 * 1024);
      const value = text.trim() || null;
      // Memoize only when the file did not move during the read: a rewrite
      // in flight would leave torn text under the old key (review sy927i).
      if (promptMemo) {
        let after = null;
        try { after = statSync(candidate); } catch { /* gone: do not memoize */ }
        if (after && after.size === stat.size && after.mtimeMs === stat.mtimeMs && after.ctimeMs === stat.ctimeMs) {
          memoSet(promptMemo, key, value);
        }
      }
      return value;
    } catch { /* a legacy or disappearing task file remains displayable */ }
  }
  return null;
}

function taskRow(record, home, { withText = true, promptMemo = null } = {}) {
  const usage = record?.usage && typeof record.usage === 'object' ? record.usage : null;
  const prompt = withText ? taskText(record, home, promptMemo) : null;
  const amount = finiteNumber(record?.apiEquivalentUsd
    ?? record?.apiUsd
    ?? record?.costUsd
    ?? usage?.api?.usd
    ?? usage?.cost?.estimatedUsd);
  const tokenSource = nullableString(record?.tokenSource ?? usage?.tokenSource);
  return {
    id: nullableString(record?.id),
    lane: nullableString(record?.lane),
    pool: nullableString(record?.pool ?? record?.picked),
    model: nullableString(record?.model),
    project: projectOf(record),
    startedAt: nullableString(record?.startedAt),
    taskFile: nullableString(record?.taskFile),
    ...(prompt == null ? {} : { taskText: prompt }),
    ...(usage == null ? {} : { usage }),
    ...(amount == null ? {} : { apiEquivalentUsd: amount }),
    ...(tokenSource == null ? {} : { tokenSource }),
    // The out file is the row's only pointer at what the worker actually
    // wrote, and the two surfaces spell it differently: an assignment and the
    // CLI decision log write `outFile`, the workflow attempt shape writes
    // `outputFile`. Both normalize to `outFile` here so the Runs task pane has
    // one field to render; null when the record predates the field.
    outFile: nullableString(record?.outFile ?? record?.outputFile),
    // Same spelling as a workflow attempt: the persisted JSONL capture, or
    // null on records that predate single-task stream persistence.
    streamFile: nullableString(record?.streamFile ?? record?.eventStream ?? record?.streamPath ?? record?.stream),
  };
}

export function isRunEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  // `kind` is the new explicit discriminator. `source` keeps entries written
  // during the transition readable, and the final fallback recognizes the
  // pre-kind CLI shape (picked + outFile) without claiming workflow-v2 rows.
  if (entry.kind === TASK_KIND || entry.source === TASK_KIND) return true;
  return entry.source == null && entry.picked != null && entry.outFile != null;
}

function eventTime(entry) {
  return timeMs(entry?.endedAt) ?? timeMs(entry?.finishedAt)
    ?? timeMs(entry?.startedAt) ?? timeMs(entry?.ts);
}

function sinceAllows(entry, sinceMs) {
  if (sinceMs == null) return true;
  const event = eventTime(entry);
  // Older entries can lack every lifecycle timestamp. Keeping them is the
  // only honest tolerant behavior: absence cannot prove they predate `since`.
  return event == null || event >= sinceMs;
}

/**
 * One finished single-run log entry as a row. `withText: false` skips reading
 * the prompt file, for readers that only count the run.
 */
export function finishedRow(entry, home, { withText = true, promptMemo = null } = {}) {
  const row = taskRow(entry, home, { withText, promptMemo });
  const endedAt = nullableString(entry?.endedAt ?? entry?.finishedAt ?? entry?.ts);
  const reasonValue = entry && Object.hasOwn(entry, 'reason')
    ? entry.reason
    : entry?.ok === false ? entry.why : null;
  return {
    ...row,
    endedAt,
    ok: nullableBoolean(entry?.ok),
    reason: nullableString(reasonValue),
    durationMs: durationMs(entry, row.startedAt, endedAt),
  };
}

// One identity for a finished task row, used everywhere a task can arrive from
// two sources at once (the day's rows AND `tasks.finished`). A task recorded
// before the single-task ledger has neither `id` nor `taskFile`, so keying on
// those alone silently deduplicated nothing and every legacy task was listed
// and counted twice. The fallback is the tuple the decision log always has.
export function taskIdentity(task) {
  const id = task?.id ?? task?.taskFile;
  if (id != null && id !== '') return `id:${id}`;
  const at = task?.endedAt ?? task?.finishedAt ?? task?.ts ?? task?.startedAt ?? '';
  const pool = task?.pool ?? task?.picked ?? '';
  return `at:${at}|${pool}|${task?.lane ?? ''}|${task?.durationMs ?? ''}`;
}

/**
 * The id a task row opens by: its ledger id or task file, else the identity
 * tuple above. Never null: a row keyed `null` equalled the dashboard's "no
 * task selected", so Enter on a workflow row opened the first task that
 * predates the ledger instead (seen on the owner's home, 0.35.2).
 */
export function taskKey(task) {
  const id = task?.id ?? task?.taskFile;
  return id != null && id !== '' ? id : taskIdentity(task);
}

/**
 * List single-task work from a Bullswarm home.
 *
 * @param {{home?: string, since?: string|number|Date, now?: string|number|Date}} options
 * @returns {{inflight: object[], finished: object[]}}
 */
export function listTasks({ home, since = null, now = Date.now() } = {}) {
  if (typeof home !== 'string' || !home) return { inflight: [], finished: [] };
  const sinceMs = timeMs(since);
  const nowMs = timeMs(now) ?? Date.now();

  const inflight = listAssignments(home, { now: nowMs })
    .filter((record) => record?.source === TASK_KIND)
    .map((record) => taskRow(record, home))
    .sort((a, b) => (timeMs(b.startedAt) ?? -Infinity) - (timeMs(a.startedAt) ?? -Infinity));

  const state = readJsonSafe(join(home, 'state.json'), null);
  const entries = readDecisionLog(home, state ?? { decisionLog: [] });
  const finished = entries
    .filter((entry) => isRunEntry(entry) && sinceAllows(entry, sinceMs))
    .map((entry) => finishedRow(entry, home))
    .sort((a, b) => {
      const at = timeMs(a.endedAt) ?? timeMs(a.startedAt) ?? -Infinity;
      const bt = timeMs(b.endedAt) ?? timeMs(b.startedAt) ?? -Infinity;
      return bt - at;
    });

  return { inflight, finished };
}

function fileFingerprint(path) {
  try {
    const stat = statSync(path);
    return `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  } catch {
    return 'absent';
  }
}

function cacheEntryFor(cache, home) {
  const key = `${TASK_CACHE_PREFIX}${home}`;
  let entry = cache.get(key);
  if (!entry) {
    entry = { fingerprint: null, entries: [], prompts: new Map() };
    cache.set(key, entry);
  }
  return entry;
}

/**
 * listTasks with the finished side cached between calls.
 *
 * The inflight side is never cached: listAssignments runs on every call so its
 * per-call liveness, 12 h age cap and orphan unlink are unchanged. The finished
 * side is rebuilt only when state.json or the archived decision log changes
 * size, mtime or ctime (or appears/disappears); prompt text is memoized per
 * file keyed by its size and mtime, with read errors never cached.
 *
 * @param {{home?: string, cache?: Map, since?: string|number|Date, now?: string|number|Date}} options
 * @returns {{inflight: object[], finished: object[]}}
 */
export function listTasksCached({ home, cache = new Map(), since = null, now = Date.now() } = {}) {
  if (typeof home !== 'string' || !home) return { inflight: [], finished: [] };
  if (!(cache instanceof Map)) cache = new Map();
  const sinceMs = timeMs(since);
  const nowMs = timeMs(now) ?? Date.now();

  const inflight = listAssignments(home, { now: nowMs })
    .filter((record) => record?.source === TASK_KIND)
    .map((record) => taskRow(record, home))
    .sort((a, b) => (timeMs(b.startedAt) ?? -Infinity) - (timeMs(a.startedAt) ?? -Infinity));

  const statePath = join(home, 'state.json');
  const fingerprint = `${fileFingerprint(statePath)}|${fileFingerprint(decisionLogArchivePath(home))}`;
  const entry = cacheEntryFor(cache, home);
  if (entry.fingerprint !== fingerprint) {
    const state = readJsonSafe(statePath, null);
    entry.entries = readDecisionLog(home, state ?? { decisionLog: [] });
    entry.fingerprint = fingerprint;
  }
  const finished = entry.entries
    .filter((item) => isRunEntry(item) && sinceAllows(item, sinceMs))
    .map((item) => finishedRow(item, home, { promptMemo: entry.prompts }))
    .sort((a, b) => {
      const at = timeMs(a.endedAt) ?? timeMs(a.startedAt) ?? -Infinity;
      const bt = timeMs(b.endedAt) ?? timeMs(b.startedAt) ?? -Infinity;
      return bt - at;
    });

  return { inflight, finished };
}
