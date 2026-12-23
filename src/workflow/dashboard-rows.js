// Loading run rows for the dashboard: listed and in-flight runs enriched with
// their events, liveness and step counts, and one run's detail row.
import { withV2Cancellation } from './v2-cancellation.js';
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { readJsonSafe } from '../lib/fsjson.js';
import { join } from 'node:path';
import { listRuns, runEntry, resolveRunId, v2RunnerLiveness, isLegacyRunState, isLegacyRunDir, isOngoing, readKernelStderrTail, runStartingFacts } from './short-id.js';
import { readEvents } from './events.js';
import { stateStartedAt } from './dashboard-run-state.js';

/** A run directory that wrote one of these has finished; the index has it. */
const FINISHED_MARKERS = Object.freeze(['rollup.json', 'result.json', 'report.json']);

/** The most bytes of a kernel's stderr tail a catalogue row keeps; detail rows keep it whole. */
const KERNEL_STDERR_TAIL_BYTES = 2 * 1024;

function cappedKernelStderrTail(runDir) {
  const lines = readKernelStderrTail(runDir);
  const kept = [];
  let bytes = 0;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    const size = Buffer.byteLength(line, 'utf8') + (kept.length ? 1 : 0);
    if (bytes + size <= KERNEL_STDERR_TAIL_BYTES) {
      kept.push(line);
      bytes += size;
      continue;
    }
    if (!kept.length) {
      const raw = Buffer.from(line, 'utf8');
      let start = Math.max(0, raw.length - KERNEL_STDERR_TAIL_BYTES);
      // Start on a character boundary: a UTF-8 continuation byte (10xxxxxx)
      // left at the front would decode to U+FFFD and overrun the cap.
      while (start < raw.length && (raw[start] & 0xc0) === 0x80) start += 1;
      kept.push(raw.subarray(start).toString('utf8'));
    }
    break;
  }
  return kept.reverse();
}

/**
 * One listed run, enriched with everything the pages read: its events (unless
 * the caller is the catalogue), its liveness, its step counts and the attempts
 * in flight.
 */
function enrichRunRow(r, { withEvents = true } = {}) {
  // A run whose kernel has not written state.json yet: starting, or stopped
  // before it started. Never a legacy row.
  if (r.starting) return startingRow(r, r.starting, { capTail: !withEvents });
  const state = r.state ?? {};
  // A legacy row is five read-only fields and a marker; its detail pane is
  // one line and it offers nothing to drive. A torn state.json lands here
  // too, which keeps observation non-crashing until the writer settles.
  if (r.legacy || isLegacyRunState(state)) {
    return {
      ...r,
      legacy: true,
      events: [],
      status: state.status ?? 'unknown',
      phase: 'legacy',
      stepsOk: 0,
      stepsTotal: 0,
      activeAgents: [],
      currentPhase: null,
      currentStep: null,
      usage: null,
    };
  }
  const actions = state.actions ?? [];
  const runningAttempts = (state.attempts ?? []).filter((attempt) => attempt.status === 'running');
  const current = actions.find((action) => action.status === 'running') ?? actions.find((action) => ['ready', 'pending'].includes(action.status));
  const stage = state.presentation?.stages?.find((item) => item.actionIds.includes(current?.id))
    ?? state.presentation?.stages?.findLast((item) => item.startedAt)
    ?? null;
  const liveness = v2RunnerLiveness(state, { runDir: r.runDir });
  return {
    ...r,
    events: withEvents ? readEvents(r.runDir) : [],
    liveness,
    kernelStderrTail: liveness.alive ? []
      : withEvents ? readKernelStderrTail(r.runDir) : cappedKernelStderrTail(r.runDir),
    status: state.cancellation?.requested ? 'stopping'
      : liveness.alive ? state.lifecycle.status : 'interrupted',
    phase: stage?.label ?? (state.preflight?.scout?.status === 'running' ? 'Preflight: Scout' : state.planner?.status === 'running' ? 'Workflow Planner' : 'starting'),
    stepsOk: actions.filter((action) => action.status === 'succeeded').length,
    stepsTotal: actions.filter((action) => action.status !== 'removed').length,
    activeAgents: runningAttempts,
    currentPhase: stage,
    currentStep: current ?? null,
    usage: state.usage ?? null,
  };
}

function startingRow(r, starting, { capTail = false } = {}) {
  return {
    ...r,
    legacy: false,
    starting,
    events: [],
    kernelStderrTail: starting.alive ? []
      : capTail ? cappedKernelStderrTail(r.runDir) : readKernelStderrTail(r.runDir),
    status: starting.alive ? 'starting' : 'interrupted',
    phase: 'starting',
    stepsOk: 0,
    stepsTotal: 0,
    activeAgents: [],
    currentPhase: null,
    currentStep: null,
    usage: null,
  };
}

const byNewestStart = (a, b) => {
  if (a.ongoing !== b.ongoing) return a.ongoing ? -1 : 1;
  return String(stateStartedAt(b.state) ?? b.report?.startedAt ?? '')
    .localeCompare(String(stateStartedAt(a.state) ?? a.report?.startedAt ?? ''));
};

export function dashboardRows(bullswarmDir, { all = false } = {}) {
  return listRuns(bullswarmDir)
    .filter((r) => all || r.ongoing)
    .sort(byNewestStart)
    .map((r) => enrichRunRow(r));
}

// The files a listed row is built from. A finished run whose files and
// directory listing are unchanged gives the same row, so it is not read again.
const ROW_SOURCES = Object.freeze(['state.json', 'events.jsonl', 'result.json', 'report.json', 'cancellation.json', ...FINISHED_MARKERS]);

const SETTLED_INDEX_AGE_MS = 24 * 60 * 60 * 1000;

function rowFingerprint(dir) {
  const parts = [];
  let dirMtime = null;
  for (const name of ['', ...ROW_SOURCES]) {
    try {
      const stat = statSync(name ? join(dir, name) : dir);
      if (!name) dirMtime = stat.mtimeMs;
      parts.push(`${stat.mtimeMs}:${stat.size}`);
    } catch { parts.push('-'); }
  }
  return { fingerprint: parts.join('|'), dirMtime };
}

/** The newest finished-marker mtime, or null when no marker is present. */
function finishedMarkerMtime(dir) {
  let newest = null;
  for (const marker of FINISHED_MARKERS) {
    try {
      const stat = statSync(join(dir, marker));
      if (newest == null || stat.mtimeMs > newest) newest = stat.mtimeMs;
    } catch { /* marker absent */ }
  }
  return newest;
}

/**
 * Every run, as `dashboardRows(dir, { all: true })` lists them, re-reading only
 * the run directories that changed since the last call with the same `cache`.
 *
 * The Runs page rebuilds its catalogue every 15 s and whenever an active run
 * changes status. Parsing every state.json and events.jsonl each time held the
 * panel at ~76% CPU with 1,067 runs (27 Nov). A finished run (one that wrote
 * a finished marker and is not ongoing) keeps its row until one of its files
 * changes; a run without a marker is read every time, because its liveness can
 * change with no file changing.
 *
 * A catalogue row carries an empty `events` array and at most 2 KB of the
 * kernel stderr tail: no list path reads either, and retaining every run's
 * parsed events.jsonl held them for the life of the dashboard. A page that
 * needs them reads a fresh detail row, which keeps both whole.
 */
export function catalogRows(bullswarmDir, cache = new Map()) {
  const runsRoot = join(bullswarmDir, 'workflows');
  let entries = [];
  try { entries = existsSync(runsRoot) ? readdirSync(runsRoot, { withFileTypes: true }) : []; } catch { entries = []; }
  // listRuns' order, so rows tied on start time sort the same way.
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const seen = new Set();
  const rows = [];
  const now = Date.now();
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('wf-')) continue;
    const dir = join(runsRoot, entry.name);
    seen.add(entry.name);
    const hit = cache.get(entry.name);
    // A settled run whose finished marker is a day old is re-checked by its
    // directory mtime only, so the hot set stays small (R3, 0.41.0). A
    // younger or unsettled run keeps the full fingerprint, because a file can
    // be rewritten in place without moving the directory.
    if (hit?.settled) {
      const indexed = hit.finishedMtime != null && now - hit.finishedMtime > SETTLED_INDEX_AGE_MS;
      if (indexed) {
        let dirMtime = null;
        try { dirMtime = statSync(dir).mtimeMs; } catch { /* vanished */ }
        if (dirMtime != null && dirMtime === hit.dirMtime) {
          rows.push(hit.row);
          continue;
        }
      } else {
        const { fingerprint } = rowFingerprint(dir);
        if (hit.fingerprint === fingerprint) {
          rows.push(hit.row);
          continue;
        }
      }
    }
    const { fingerprint, dirMtime } = rowFingerprint(dir);
    const listed = runEntry(entry.name, dir);
    const row = enrichRunRow(listed, { withEvents: false });
    const settled = !listed.ongoing && !listed.starting
      && FINISHED_MARKERS.some((marker) => existsSync(join(dir, marker)));
    cache.set(entry.name, {
      fingerprint,
      dirMtime,
      row,
      settled,
      finishedMtime: settled ? finishedMarkerMtime(dir) : null,
    });
    rows.push(row);
  }
  for (const name of [...cache.keys()]) if (!seen.has(name)) cache.delete(name);
  return rows.sort(byNewestStart);
}

// The marker run-control.js rewrites, in place, every time it reopens a
// finished run. It lives beside the run directories and is not one (the scan
// filters entries to directories starting with `wf-`).
const REOPEN_MARKER = '.reopen-seq';

// The idle scan gate. 60 s is the only bound besides the marker: a reopen
// missed by the marker (a future path that forgets it, or a marker write lost
// on a read-only home) shows within 60 s, never later. A new run directory or
// a deleted one moves the workflows/ parent mtime, so those are seen on the
// next call; retention deletes no run directory (it only removes workspaces
// children), so the only run-dir deletion is `workflow runs delete`, which
// moves the parent too. Every finished-to-active path funnels through
// reopenRollup in run-control.js, which writes the marker before returning.
const SCAN_BACKSTOP_MS = 60_000;

// Gate state hangs off the caller's cache under a symbol property, not a Map
// entry: the cache's entries are run directories only, and its sweep, size
// and callers' assertions stay about those.
const SCAN_GATE = Symbol('dashboardRowsScanGate');

function readReopenMarker(runsRoot) {
  // Content, not just mtime+size: two reopens inside one coarse mtime tick
  // (or a counter that does not change the file's length) must still be seen.
  try { return readFileSync(join(runsRoot, REOPEN_MARKER), 'utf8'); } catch { return null; }
}

/**
 * The runs in flight, without parsing every run directory.
 *
 * `listRuns` parses all 293 `state.json` files on this machine — 22 MB and
 * about 100 ms against a 1 s refresh timer — which is why Home, Stats,
 * History and Budget read `~/.bullswarm/history/runs.jsonl` instead. The nav
 * and the running block still need live state, so this walks the same
 * directories and parses only the ones that can still be running: a run that
 * wrote `rollup.json`, `result.json` or `report.json` has finished, and its
 * numbers live in the index.
 *
 * With a `cache` Map held across calls, a directory first seen with a
 * finished marker is remembered finished with its directory mtime, and a
 * later full pass costs exactly one `statSync` of the run directory while
 * that mtime is unchanged — no marker probes, no state.json parse (a gated
 * call costs none at all; see below). A reopen
 * moves the directory mtime (the reopen paths rename the markers aside, and
 * `writeRunState`'s temp+rename lands inside the run directory), so the
 * reopened run is probed in full again on the next call; it is listed once
 * its relaunched kernel has written state that reads live. Two limits: on a
 * filesystem that keeps mtimes to the second, a reopen within the same
 * second as the memo is seen at the kernel's next state write; and a run
 * that still holds a `report.json` stays finished, as it did before the memo. A directory without a finished marker is
 * never recorded: it keeps today's per-call probes and liveness. Entries
 * for directories that no longer exist are dropped.
 *
 * The scan itself is gated (cut F1, design C3): while the workflows/
 * directory's mtime and the reopen marker's content are unchanged, and the
 * 60 s backstop has not elapsed, no `readdirSync` and no per-finished-dir
 * stat happens. The call still re-reads every directory that was not
 * memoised as finished on the last full pass — the active rows and the runs
 * awaiting a kernel's first state write — exactly as before, so a live row's
 * status change is seen on the next call. A full pass runs when the parent
 * mtime moved, the marker changed or appeared, the backstop elapsed, or the
 * cache is new (a null cache never gates, so one-shot callers keep today's
 * behaviour). `now` is injectable so the backstop needs no wall-clock wait.
 */
export function activeDashboardRows(bullswarmDir, cache = null, { now = Date.now } = {}) {
  const runsRoot = join(bullswarmDir, 'workflows');
  if (!existsSync(runsRoot)) {
    // Never serve a gated membership for a directory that is gone.
    if (cache) { cache.clear(); delete cache[SCAN_GATE]; }
    return [];
  }
  let parentMtimeMs;
  try { parentMtimeMs = statSync(runsRoot).mtimeMs; } catch { return []; }
  const marker = readReopenMarker(runsRoot);
  const gate = cache?.[SCAN_GATE];
  const at = now();
  const gated = Boolean(cache) && gate
    && parentMtimeMs === gate.parentMtimeMs
    && marker === gate.marker
    && at - gate.lastPassAt < SCAN_BACKSTOP_MS;

  if (gated) {
    const rows = [];
    const live = [];
    for (const name of gate.liveProbeNames) {
      const row = probeRunDir(join(runsRoot, name), name, cache);
      if (row) rows.push(row);
      // A run that just wrote its finished marker is now memoised and drops
      // out of the per-call probe set; anything else stays as today.
      if (!cache.get(name)?.finished) live.push(name);
    }
    gate.liveProbeNames = live;
    return rows.sort(byNewestStart);
  }

  let entries;
  try { entries = readdirSync(runsRoot, { withFileTypes: true }); } catch { return []; }
  const rows = [];
  const seen = cache ? new Set() : null;
  const liveProbeNames = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('wf-')) continue;
    const dir = join(runsRoot, entry.name);
    if (cache) {
      seen.add(entry.name);
      const memo = cache.get(entry.name);
      if (memo?.finished) {
        // The one stat a finished run costs on a full pass: while the
        // directory is unchanged, nothing of it is read.
        let dirMtime;
        try { dirMtime = statSync(dir).mtimeMs; } catch { dirMtime = null; }
        if (dirMtime != null && dirMtime === memo.dirMtime) continue;
        // The directory moved — a reopen renamed a marker aside or the
        // state write's temp+rename landed inside it — so it is probed
        // and parsed in full again below.
      }
    }
    const row = probeRunDir(dir, entry.name, cache);
    if (row) rows.push(row);
    // A directory not memoised as finished — an active run, or one whose
    // kernel has not written a live state yet — is re-read every call, as
    // today. One this probe just memoised as finished is not.
    if (cache && !cache.get(entry.name)?.finished) liveProbeNames.push(entry.name);
  }
  if (cache) {
    // The vanished-entry sweep runs only on a full pass.
    for (const name of [...cache.keys()]) if (!seen.has(name)) cache.delete(name);
    cache[SCAN_GATE] = {
      parentMtimeMs,
      marker,
      lastPassAt: at,
      liveProbeNames,
    };
  }
  return rows.sort(byNewestStart);
}

/**
 * The per-directory probe: memo check, finished-marker check, then state.json
 * parse and liveness. Returns the active row, or null when the directory is
 * finished, vanished, torn, legacy or not ongoing.
 */
function probeRunDir(dir, name, cache) {
  if (FINISHED_MARKERS.some((marker) => existsSync(join(dir, marker)))) {
    if (cache) {
      try { cache.set(name, { finished: true, dirMtime: statSync(dir).mtimeMs }); }
      catch { /* vanished between the readdir and the stat; the sweep drops it */ }
    }
    return null;
  }
  if (cache) cache.delete(name);
  const statePath = join(dir, 'state.json');
  if (!existsSync(statePath)) return null;
  let raw = null;
  try { raw = JSON.parse(readFileSync(statePath, 'utf8')); } catch { return null; }
  // A legacy run is never ongoing, so it never reaches the running block.
  if (isLegacyRunState(raw)) return null;
  const state = withV2Cancellation(raw, dir);
  if (!isOngoing(dir, state)) return null;
  return enrichRunRow({
    runId: name, shortId: state?.shortId ?? null, runDir: dir, dir,
    legacy: false, state, report: null, ongoing: true,
  });
}

function detailRow(bullswarmDir, token) {
  const resolved = resolveRunId(bullswarmDir, token);
  if (!resolved) throw new Error(`no run found for "${token}"`);
  const starting = runStartingFacts(resolved.runDir);
  if (starting) return startingRow({ ...resolved, state: null, report: null, ongoing: starting.alive }, starting);
  const legacy = isLegacyRunDir(resolved.runDir);
  const state = legacy ? null : withV2Cancellation(readJsonSafe(join(resolved.runDir, 'state.json')), resolved.runDir);
  const report = readJsonSafe(join(resolved.runDir, 'report.json'));
  return {
    ...resolved, legacy, state, report,
    events: legacy ? [] : readEvents(resolved.runDir),
    status: state?.lifecycle?.status,
  };
}

export {
  detailRow,
};
