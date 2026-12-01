// Concurrency caps: how many steps one caller (a lead) may have in flight at
// once, and how many attempts one pool may run at once (the backstop).
//
// Doctrine:
//   C1. One file, <BULLSWARM_HOME>/caps.json, written only through
//       `bullswarm caps` (the fleet's Pacer is its one writer). Every write is
//       atomic: temp file then rename. A missing or unreadable file means no
//       caps at all, never a refusal: caps slow work down, they never break it.
//   C2. A caller's group is found from its recorded identity (src/lib/caller.js):
//       an explicit name (`--caller`, BULLSWARM_CALLER) first, then a herdr pane
//       listed under a group, then the longest matching cwd prefix. No match:
//       the `default` cap when one is set, applied to that caller alone (its
//       pane, else its directory), otherwise uncapped.
//   C3. A capped step holds one slot file under <BULLSWARM_HOME>/caller-slots/
//       from the moment it asks until its dispatch ends (every attempt and
//       retry inside one slot). A slot that may run is marked `admitted` at
//       once, and a waiting slot never overtakes an admitted one: a waiter
//       starts when the admitted slots plus the waiters ahead of it (ordered
//       by arrival time, sub-millisecond, then id) are fewer than `max`.
//       The list, the decision and the mark run in one critical section
//       across processes: a lock directory under caller-slots/ (mkdir is
//       atomic), retried through the injected sleep. A lock older than a few
//       seconds, held by a dead pid, or with no readable owner after a short
//       grace is broken (re-checking what it renamed), so a crash never blocks
//       callers, and the lock is not re-entrant per pid.
//   C4. A crashed process must never hold a slot: a read prunes slots whose
//       kernel pid is gone and slots older than 12 hours, as the in-flight
//       ledger does (assignments.js A3).
//   C5. Nested work (a worker's own `bullswarm run`, BULLSWARM_DEPTH set) is
//       never capped: it would wait on the slot its own parent holds.
//   C6. The pool cap is a backstop read at every pick from the in-flight
//       ledger: a pool at its cap is left out of that pick. It is not
//       slot-ordered, so two picks in the same instant can pass it by one.

import { randomUUID } from 'node:crypto';
import {
  existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { isProcessAlive } from './assignments.js';

export const CAPS_SCHEMA = 'bullswarm.caps.v1';
export const SLOT_MAX_AGE_MS = 12 * 60 * 60 * 1000;
export const DEFAULT_POLL_MS = 5_000;
/** A slots lock this old is broken, so a crashed holder never blocks callers. */
const LOCK_STALE_MS = 5_000;
/**
 * A lock with no readable owner is broken after this grace. A lock is
 * owner-less between its mkdir and the owner link, normally microseconds, but
 * a paused process (a loaded machine) or an older Bullswarm can sit there
 * longer; 100 ms was too short for that on 1 Dec. A crash there leaves it
 * owner-less for good, which this grace then breaks.
 */
const LOCK_OWNER_GRACE_MS = 2_000;
/** How often a contender retries the slots lock; short, because holding is short. */
const LOCK_WAIT_MS = 5;
/** A group or caller name: letters, digits, dot, dash, underscore; `default` is reserved. */
export const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PANE_RE = /^w[A-Za-z0-9]+:p[0-9A-Z]+$/;
const MAX_CAP = 1000;

export function capsPath(bullswarmDir) {
  return join(bullswarmDir, 'caps.json');
}

export function slotsDir(bullswarmDir) {
  return join(bullswarmDir, 'caller-slots');
}

function capNumber(value) {
  // null, undefined and '' mean "no cap", never 0 (Number(null) is 0).
  if (value == null || value === '' || typeof value === 'boolean') return null;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 && n <= MAX_CAP ? n : null;
}

function absolutePrefix(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.includes('\0') || value.length > 4096) return null;
  return value.length > 1 ? value.replace(/\/+$/, '') : value;
}

/** An empty caps document. */
export function emptyCaps() {
  return { schemaVersion: CAPS_SCHEMA, callers: {}, pools: {}, default: null, updatedAt: null };
}

/**
 * The caps document, normalized: unknown keys and invalid entries are dropped
 * (C1). Never throws; a missing or broken file reads as no caps.
 */
export function readCaps(bullswarmDir) {
  let raw = null;
  try { raw = JSON.parse(readFileSync(capsPath(bullswarmDir), 'utf8')); } catch { return emptyCaps(); }
  return normalizeCaps(raw);
}

export function normalizeCaps(raw) {
  const caps = emptyCaps();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return caps;
  for (const [name, entry] of Object.entries(raw.callers ?? {})) {
    if (!NAME_RE.test(name) || name === 'default' || !entry || typeof entry !== 'object') continue;
    const max = capNumber(entry.max);
    if (max == null) continue;
    caps.callers[name] = {
      max,
      cwdPrefixes: [...new Set((Array.isArray(entry.cwdPrefixes) ? entry.cwdPrefixes : []).map(absolutePrefix).filter(Boolean))],
      panes: [...new Set((Array.isArray(entry.panes) ? entry.panes : []).filter((p) => typeof p === 'string' && PANE_RE.test(p)))],
    };
  }
  for (const [pool, value] of Object.entries(raw.pools ?? {})) {
    const max = capNumber(value);
    if (typeof pool === 'string' && pool && pool.length <= 128 && max != null) caps.pools[pool] = max;
  }
  caps.default = capNumber(raw.default);
  caps.updatedAt = typeof raw.updatedAt === 'string' ? raw.updatedAt : null;
  return caps;
}

export function writeCaps(bullswarmDir, caps, { now = Date.now() } = {}) {
  const doc = { ...normalizeCaps(caps), updatedAt: new Date(now).toISOString() };
  mkdirSync(bullswarmDir, { recursive: true });
  const path = capsPath(bullswarmDir);
  const temp = join(bullswarmDir, `.caps.${process.pid}.${randomUUID().slice(0, 8)}.tmp`);
  writeFileSync(temp, `${JSON.stringify(doc, null, 2)}\n`);
  try { renameSync(temp, path); } catch (err) {
    try { unlinkSync(temp); } catch { /* best effort */ }
    throw err;
  }
  return doc;
}

function underPrefix(dir, prefix) {
  if (typeof dir !== 'string') return false;
  return prefix === '/' || dir === prefix || dir.startsWith(`${prefix}/`);
}

/**
 * The group a caller belongs to and its cap (C2), or `{group: null, max: null}`
 * when nothing caps it. `source` says how the group was found.
 *
 * @param {object} caps   normalized caps
 * @param {object|null} caller  {herdrPane, claudeSession, cwd, name?, nested?}
 */
export function callerCap(caps, caller) {
  const none = { group: null, max: null, source: null };
  if (!caller || caller.nested === true) return { ...none, source: caller?.nested ? 'nested' : null };
  const callers = caps?.callers ?? {};
  // The default cap is per caller, never one shared pool of slots: an unnamed
  // caller is its own group, keyed by its pane, else its directory.
  const own = caller.herdrPane ? `pane:${caller.herdrPane}` : caller.cwd ? `cwd:${caller.cwd}` : null;
  const named = typeof caller.name === 'string' && NAME_RE.test(caller.name) ? caller.name : null;
  // F3: a name with an entry wins; a name with none falls through to the pane
  // match, then the cwd prefix, and only then to the default keyed by the name.
  if (named && callers[named]) return { group: named, max: callers[named].max, source: 'name' };
  if (caller.herdrPane) {
    for (const [name, entry] of Object.entries(callers)) {
      if (entry.panes.includes(caller.herdrPane)) return { group: name, max: entry.max, source: 'pane' };
    }
  }
  let best = null;
  for (const [name, entry] of Object.entries(callers)) {
    for (const prefix of entry.cwdPrefixes) {
      if (underPrefix(caller.cwd, prefix) && (!best || prefix.length > best.prefix.length)) best = { name, prefix, max: entry.max };
    }
  }
  if (best) return { group: best.name, max: best.max, source: 'cwd' };
  const group = named ?? own;
  return caps?.default != null && group
    ? { group, max: caps.default, source: 'default' }
    : { ...none, group: named ?? null, source: 'default' };
}

// --- slots -------------------------------------------------------------------

function bySlotArrival(a, b) {
  return (a.at - b.at) || String(a.id).localeCompare(String(b.id));
}

/** Arrival time with sub-millisecond resolution, so two slots rarely tie. */
function arrivalNow() {
  return performance.timeOrigin + performance.now();
}

/** Live slots, every group, in arrival order; prunes dead and stale ones (C4). */
export function listSlots(bullswarmDir, { now = Date.now(), alive = isProcessAlive } = {}) {
  const dir = slotsDir(bullswarmDir);
  if (!existsSync(dir)) return [];
  let files;
  try { files = readdirSync(dir); } catch { return []; }
  const live = [];
  for (const file of files) {
    if (!file.endsWith('.json') || file.startsWith('.')) continue;
    const path = join(dir, file);
    let slot = null;
    try { slot = JSON.parse(readFileSync(path, 'utf8')); } catch { slot = null; }
    if (!slot || typeof slot.group !== 'string' || !Number.isFinite(slot.at)) {
      try { if (now - statSync(path).mtimeMs > SLOT_MAX_AGE_MS) unlinkSync(path); } catch { /* gone */ }
      continue;
    }
    const mine = slot.pid === process.pid;
    if (!mine && (now - slot.at > SLOT_MAX_AGE_MS || !alive(slot.pid))) {
      try { unlinkSync(path); } catch { /* another reader pruned it */ }
      continue;
    }
    live.push(slot);
  }
  return live.sort(bySlotArrival);
}

/** Running and waiting counts per group: a slot runs when it is among the first `max`. */
export function slotSummary(bullswarmDir, caps, opts = {}) {
  const byGroup = new Map();
  for (const slot of listSlots(bullswarmDir, opts)) {
    if (!byGroup.has(slot.group)) byGroup.set(slot.group, []);
    byGroup.get(slot.group).push(slot);
  }
  const out = {};
  for (const [group, slots] of byGroup) {
    const max = caps?.callers?.[group]?.max ?? caps?.default ?? null;
    const running = slots.filter((slot) => slot.admitted === true).length;
    out[group] = { max: max ?? null, running, waiting: slots.length - running, slots };
  }
  return out;
}

function writeSlot(bullswarmDir, slot) {
  const dir = slotsDir(bullswarmDir);
  mkdirSync(dir, { recursive: true });
  const temp = join(dir, `.${slot.id}.${process.pid}.tmp`);
  writeFileSync(temp, `${JSON.stringify(slot)}\n`);
  renameSync(temp, join(dir, `${slot.id}.json`));
}

function removeSlot(bullswarmDir, id) {
  try { unlinkSync(join(slotsDir(bullswarmDir), `${id}.json`)); return true; } catch { return false; }
}

// The cross-process critical section around the slot decide and mark (C3).
function lockDirOf(bullswarmDir) {
  return join(slotsDir(bullswarmDir), '.lock');
}

function readLockOwner(lockDir) {
  try { return JSON.parse(readFileSync(join(lockDir, 'owner.json'), 'utf8')); } catch { return null; }
}

/** A lock leftover (a crash mid-break, mid-unlock or mid-claim) this old is swept. */
const LOCK_LEFTOVER_MS = 60_000;

/**
 * Remove what a crash can leave beside the lock: renamed lock directories
 * (`.lock.stale.*`, `.lock.unlock.*`) and owner temp files (`.owner.*.tmp`).
 * Only ones older than LOCK_LEFTOVER_MS, so a break or claim in progress is
 * left alone unless it has been paused for over a minute; then its temp owner
 * goes, its link fails, and it waits like any contender. Best effort: a sweep
 * never fails the caller.
 */
function sweepLockLeftovers(bullswarmDir) {
  const dir = slotsDir(bullswarmDir);
  let names = [];
  try { names = readdirSync(dir); } catch { return; }
  const now = Date.now();
  for (const name of names) {
    const leftover = (name.startsWith('.lock.') && name !== '.lock')
      || (name.startsWith('.owner.') && name.endsWith('.tmp'));
    if (!leftover) continue;
    const path = join(dir, name);
    try {
      if (now - statSync(path).mtimeMs > LOCK_LEFTOVER_MS) rmSync(path, { recursive: true, force: true });
    } catch { /* gone, or busy: the next sweep tries again */ }
  }
}

/**
 * Take the slots lock. One mkdir wins, so exactly one process enters. A lock
 * whose holder pid is dead, whose directory is older than LOCK_STALE_MS, or
 * which has no readable owner after LOCK_OWNER_GRACE_MS is broken by a rename
 * (only one breaker can win), and a break re-checks what it renamed so a fresh
 * holder's lock is put back. Not re-entrant per pid: a second acquirer in this
 * process waits like any other. Returns the lock with the owner token this
 * holder wrote ({dir, owner}), 'cancelled', or null when the directory cannot
 * be locked (the caller then decides without it: caps never break work).
 */
async function lockSlots({ bullswarmDir, sleep, shouldCancel, alive }) {
  const lockDir = lockDirOf(bullswarmDir);
  try { mkdirSync(slotsDir(bullswarmDir), { recursive: true }); } catch { return null; }
  sweepLockLeftovers(bullswarmDir);
  for (;;) {
    // Claim by mkdir (what every Bullswarm version does, so versions exclude
    // each other), then put the owner in with linkSync from a private temp
    // file. A link never replaces an existing owner.json, and the inode check
    // after it proves the lock is still the directory this mkdir made. Before
    // (1 Dec) the owner was written into whatever sat at the lock path, so a
    // contender paused past the owner-less grace could put its owner into the
    // next holder's fresh lock: two holders at a cap of 1.
    let made = null;
    let claimed = false;
    try {
      mkdirSync(lockDir);
      claimed = true;
    } catch (err) {
      if (err?.code !== 'EEXIST') return null;
    }
    if (claimed) {
      // Broken away between the mkdir and this stat: try the lock again
      // rather than go on without it (cf review 69g372).
      try { made = statSync(lockDir).ino; } catch {
        if (shouldCancel?.()) return 'cancelled';
        await sleep(LOCK_WAIT_MS);
        continue;
      }
    }
    if (made != null) {
      const mine = { pid: process.pid, at: Date.now() };
      const temp = join(slotsDir(bullswarmDir), `.owner.${process.pid}.${randomUUID().slice(0, 8)}.tmp`);
      let linked = false;
      try {
        writeFileSync(temp, `${JSON.stringify(mine)}\n`);
        linkSync(temp, join(lockDir, 'owner.json'));
        linked = true;
      } catch { /* moved away, or someone else's owner is there: not ours */ }
      try { unlinkSync(temp); } catch { /* best effort */ }
      let same = false;
      try { same = statSync(lockDir).ino === made; } catch { same = false; }
      const landed = readLockOwner(lockDir);
      const isMine = Boolean(landed && landed.pid === mine.pid && landed.at === mine.at);
      if (linked && same && isMine) return { dir: lockDir, owner: mine, ino: made };
      // Our owner landed in a lock this mkdir did not make: take it back out
      // so that lock is not held in our name (it becomes owner-less, and the
      // grace breaks it if its maker is gone).
      if (linked && isMine && !same) {
        try { unlinkSync(join(lockDir, 'owner.json')); } catch { /* best effort */ }
      }
    }
    const owner = readLockOwner(lockDir);
    let staleBy = null;
    if (owner && Number.isFinite(owner.pid) && owner.pid !== process.pid && !alive(owner.pid)) {
      staleBy = 'dead';
    } else {
      let stat = null;
      try { stat = statSync(lockDir); } catch { /* gone */ }
      if (stat) {
        const age = Date.now() - stat.mtimeMs;
        // Owner-less first: an owner-less lock past the stale window too must
        // take the owner-less re-check, since the age re-check needs an owner
        // and would put it back forever (Opus review t9mx6a).
        if (!stat.isDirectory()) staleBy = 'not-dir';
        else if (!owner && age > LOCK_OWNER_GRACE_MS) staleBy = 'ownerless';
        else if (age > LOCK_STALE_MS) staleBy = 'age';
      }
    }
    if (staleBy) {
      const moved = `${lockDir}.stale.${process.pid}.${randomUUID().slice(0, 8)}`;
      let movedIt = false;
      try { renameSync(lockDir, moved); movedIt = true; } catch { /* another breaker won */ }
      let putBack = false;
      if (movedIt) {
        // Re-validate what was renamed: another breaker may have freed the
        // stale lock and a fresh contender taken it in the window above.
        const movedOwner = readLockOwner(moved);
        let same = false;
        if (staleBy === 'dead' || staleBy === 'age') {
          same = Boolean(owner && movedOwner && movedOwner.pid === owner.pid && movedOwner.at === owner.at);
          if (same && staleBy === 'dead') same = !alive(movedOwner.pid);
          if (same && staleBy === 'age') {
            try { same = Date.now() - statSync(moved).mtimeMs > LOCK_STALE_MS; } catch { same = false; }
          }
        } else if (staleBy === 'ownerless') {
          try { same = !movedOwner && Date.now() - statSync(moved).mtimeMs > LOCK_OWNER_GRACE_MS; } catch { same = false; }
        } else {
          try { same = !statSync(moved).isDirectory(); } catch { same = false; }
        }
        // A remove can race a straggler's write (ENOTEMPTY): a leftover
        // renamed directory is harmless, a throw here would end the caller.
        if (same) {
          try { rmSync(moved, { recursive: true, force: true }); } catch { /* best effort */ }
        } else {
          // A fresh holder's lock was renamed by mistake: put it back.
          putBack = true;
          // If the path was taken meanwhile, leave the moved copy for the
          // sweep: deleting it could remove a live holder's lock (6sjzu2).
          try { renameSync(moved, lockDir); } catch { /* swept later */ }
        }
      }
      // A put-back means someone holds the lock, and a failed rename means
      // another breaker won or the slots dir refuses renames (EPERM, read
      // only): either way wait like any contender, so no path loops without
      // sleeping or checking cancel (Opus t9mx6a, review dbn8cs).
      if (putBack || !movedIt) {
        if (shouldCancel?.()) return 'cancelled';
        await sleep(LOCK_WAIT_MS);
      }
      continue;
    }
    if (shouldCancel?.()) return 'cancelled';
    await sleep(LOCK_WAIT_MS);
  }
}

/**
 * Remove the slots lock, but only while it is still this holder's: a contender
 * may have broken this holder's stale-looking lock and re-taken the path since
 * lockSlots returned, and removing that lock would break the critical section
 * for the new holder. The owner is read first and a lock that is not this
 * holder's (or has no readable owner) is left untouched. This holder's own
 * lock is renamed aside (atomic) and its owner read again from the renamed
 * copy, so a contender that took the path between the first read and the
 * rename is put back instead of removed. The put-back can still fail if yet
 * another contender took the path in that instant; that window needs a stale
 * break and two contenders inside one rename, and is the same as the one a
 * stale break's own put-back has.
 */
function unlockSlots(lock) {
  const isMine = (owner) => Boolean(owner && owner.pid === lock.owner.pid && owner.at === lock.owner.at);
  if (!isMine(readLockOwner(lock.dir))) return;
  const moved = `${lock.dir}.unlock.${process.pid}.${randomUUID().slice(0, 8)}`;
  try { renameSync(lock.dir, moved); } catch { return; }
  if (isMine(readLockOwner(moved))) {
    try { rmSync(moved, { recursive: true, force: true }); } catch { /* best effort */ }
    return;
  }
  // Path taken meanwhile: leave the moved copy for the sweep (see above).
  try { renameSync(moved, lock.dir); } catch { /* swept later */ }
}

/** True while the lock path is still the directory this holder made, with its owner in it. */
function stillHeld(lock) {
  let ino = null;
  try { ino = statSync(lock.dir).ino; } catch { return false; }
  if (lock.ino != null && ino !== lock.ino) return false;
  const owner = readLockOwner(lock.dir);
  return Boolean(owner && owner.pid === lock.owner.pid && owner.at === lock.owner.at);
}

const defaultSleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref?.(); });

/**
 * Wait for this caller's turn under its group cap (C3) and hold the slot until
 * `release()`. Returns `{release, group, max, waitedMs, queued}`. An uncapped
 * caller gets a no-op release at once. `shouldCancel()` true while waiting
 * gives up the place and returns `{cancelled: true}`.
 *
 * `onQueued({group, max, ahead, running})` is called when the step first has to
 * wait and again whenever its place changes; `onAdmitted({waitedMs})` once when
 * it may start after waiting.
 */
export async function acquireCallerSlot({
  bullswarmDir, caller, runId = null, actionId = null,
  shouldCancel = null, onQueued = null, onAdmitted = null,
  now = Date.now, arrival = arrivalNow, sleep = defaultSleep, pollMs = DEFAULT_POLL_MS, alive = isProcessAlive,
  readCapsFn = readCaps, listSlotsFn = listSlots, noWait = false,
} = {}) {
  const noop = { release() {}, group: null, max: null, waitedMs: 0, queued: false };
  let caps = readCapsFn(bullswarmDir);
  let cap = callerCap(caps, caller);
  if (!cap.group || cap.max == null) return noop;
  const slot = {
    id: randomUUID(), group: cap.group, pid: process.pid, at: arrival(), admitted: false,
    runId, actionId, herdrPane: caller?.herdrPane ?? null,
  };
  try { writeSlot(bullswarmDir, slot); } catch { return noop; }
  const startedWaiting = now();
  let queued = false;
  let lastAhead = null;
  for (;;) {
    // F1: the list, the decision and the mark are one critical section across
    // processes, so a slot whose file lands between another's list and mark is
    // never admitted beside it.
    const lock = await lockSlots({ bullswarmDir, sleep, shouldCancel, alive });
    if (lock === 'cancelled') {
      removeSlot(bullswarmDir, slot.id);
      return { ...noop, cancelled: true, group: slot.group, max: cap.max, waitedMs: now() - startedWaiting, queued };
    }
    let mine = [];
    let admitted = 0;
    let position = 0;
    let vanished = false;
    let take = false;
    try {
      mine = (await listSlotsFn(bullswarmDir, { now: now(), alive })).filter((s) => s.group === slot.group);
      // A slot that vanished (pruned by mistake, a cleared home) is rewritten in place.
      if (!mine.some((s) => s.id === slot.id)) {
        vanished = true;
        try { writeSlot(bullswarmDir, slot); } catch { return noop; }
      } else {
        admitted = mine.filter((s) => s.admitted === true).length;
        const waiters = mine.filter((s) => s.admitted !== true);
        position = waiters.findIndex((s) => s.id === slot.id);
        if (cap.max == null || admitted + position < cap.max) {
          slot.admitted = true;
          try { writeSlot(bullswarmDir, slot); } catch { /* still runs; it just shows as waiting */ }
          take = true;
          // The mark commits only if the lock is still the one this holder
          // took. A breaker paused between deciding and renaming can move a
          // live lock aside, and a third contender take the path before the
          // put-back (cf review bqsuz2); no rename can be made conditional on
          // which lock it hits. A holder that still holds the lock here was
          // the only one inside up to now, so any later holder lists after
          // this mark and sees it; one that lost it takes the mark back.
          if (lock && !stillHeld(lock)) {
            slot.admitted = false;
            try { writeSlot(bullswarmDir, slot); } catch { removeSlot(bullswarmDir, slot.id); }
            take = false;
          }
        }
      }
    } finally {
      if (lock) unlockSlots(lock);
    }
    if (vanished) continue;
    if (take) break;
    if (noWait) {
      // F4: refuse instead of queueing. The decision is made under the lock
      // (the list and the would-take check above); the refusal itself — the
      // slot removal and the return — runs after the unlock.
      removeSlot(bullswarmDir, slot.id);
      const inUse = Math.max(0, mine.length - 1);
      return { refused: true, refusal: noWaitRefusalLine(slot.group, inUse, cap.max), group: slot.group, max: cap.max };
    }
    if (shouldCancel?.()) {
      removeSlot(bullswarmDir, slot.id);
      return { ...noop, cancelled: true, group: slot.group, max: cap.max, waitedMs: now() - startedWaiting, queued };
    }
    // Steps waiting in front of this one (0: it starts at the next free slot).
    const ahead = position;
    if (!queued || ahead !== lastAhead) {
      queued = true;
      lastAhead = ahead;
      try { onQueued?.({ group: slot.group, max: cap.max, ahead, running: admitted }); } catch { /* display only */ }
    }
    await sleep(pollMs);
    // The Pacer may change the cap while this step waits.
    caps = readCapsFn(bullswarmDir);
    const next = callerCap(caps, caller);
    cap = next.group === slot.group ? next : { ...cap, max: null };
  }
  const waitedMs = now() - startedWaiting;
  if (queued) { try { onAdmitted?.({ group: slot.group, max: cap.max, waitedMs }); } catch { /* display only */ } }
  let released = false;
  return {
    release() { if (!released) { released = true; removeSlot(bullswarmDir, slot.id); } },
    group: slot.group, max: cap.max, waitedMs, queued,
  };
}

/** Pools at or over their cap given live in-flight counts: `Map(pool -> {count, max})`. */
export function poolsAtCap(caps, inflightCounts) {
  const full = new Map();
  for (const [pool, max] of Object.entries(caps?.pools ?? {})) {
    const count = Number(inflightCounts.get?.(pool) ?? inflightCounts[pool] ?? 0);
    if (count >= max) full.set(pool, { count, max });
  }
  return full;
}

/**
 * `--caller <name>` on `run` and `workflow goal`: this launch's caller name,
 * set as BULLSWARM_CALLER for the launching process so callerIdentity()
 * records it (src/lib/caller.js). Returns an error line, or null.
 */
export function applyCallerFlag(value, env = process.env) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value === 'default' || !NAME_RE.test(value)) {
    return '✗ --caller takes a name: letters, digits, dot, dash or underscore, up to 64 characters (not "default")';
  }
  env.BULLSWARM_CALLER = value;
  return null;
}

/** The `--no-wait` refusal line, shared by the launch check and slot acquisition. */
function noWaitRefusalLine(group, inUse, max) {
  return `✗ not started (--no-wait): caller ${group} already has ${inUse} step${inUse === 1 ? '' : 's'} running or queued`
    + ` and its cap is ${max} (bullswarm caps show). Run it again without --no-wait to queue it.`;
}

/**
 * `--no-wait`: the refusal line when this caller's group has no free slot now,
 * otherwise null. A launch check only: a workflow's later steps still queue.
 * A single `run --no-wait` also decides inside slot acquisition (F4).
 */
export function noWaitRefusal(bullswarmDir, caller, opts = {}) {
  const caps = (opts.readCapsFn ?? readCaps)(bullswarmDir);
  const cap = callerCap(caps, caller);
  if (!cap.group || cap.max == null) return null;
  const inUse = listSlots(bullswarmDir, opts).filter((slot) => slot.group === cap.group).length;
  if (inUse < cap.max) return null;
  return noWaitRefusalLine(cap.group, inUse, cap.max);
}
