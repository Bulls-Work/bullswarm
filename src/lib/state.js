// bullswarm state — one JSON file at ~/.bullswarm/state.json.
//
// Doctrine:
//   S1. No pool is paused, benched or struck out here (owner decision,
//       2026-09-25): a spent or dead pool is never remembered from one step
//       to the next. Old `quarantine` and `bench` records in a saved
//       state.json are left as they are and read by nothing.
//   S2. Incumbency per lane persists so picks don't flap between runs.
//   S3. Every run appends to the decision log — routing telemetry is the
//       substrate for burn-rate learning later.
//   S4. Recursion depth is owned by the CORE: the guard counter lives in
//       state, incremented by env var handshake, never trusted from args.
//   S5. state.json is a SHARED file: every write is atomic (temp+rename) and
//       every read-modify-write goes through updateState(), which holds a
//       cross-process lock over a FRESH load. A command that runs for minutes
//       must never save the copy it loaded at the start — that silently
//       discarded a concurrent `strategy set-provider beta off --yes`
//       (audit finding D5, 2026-09-09).

import {
  appendFileSync, closeSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync,
  readSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync,
} from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteFileSync } from './fsjson.js';

export const RENAMED_POOL_FROM = 'opencode2';
export const RENAMED_POOL_TO = 'opencode';

/**
 * The OpenCode pool was called `opencode2` before the CLI was renamed. Pool
 * names are hierarchical (`opencode2:<account-slug>`), so only the exact
 * name and its colon-prefixed children are migrated.
 */
export function migratedPoolName(value) {
  if (typeof value !== 'string') return value;
  if (value === RENAMED_POOL_FROM || value.startsWith(`${RENAMED_POOL_FROM}:`)) {
    return `${RENAMED_POOL_TO}${value.slice(RENAMED_POOL_FROM.length)}`;
  }
  return value;
}

function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a == null || b == null) return false;
  if (Array.isArray(a)) {
    return Array.isArray(b) && a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  }
  if (typeof a !== 'object') return false;
  const ak = Object.keys(a).sort();
  const bk = Object.keys(b).sort();
  return ak.length === bk.length && ak.every((key, i) => key === bk[i] && deepEqual(a[key], b[key]));
}

const POOL_VALUE_KEYS = new Set([
  'pool', 'picked', 'poolName', 'preferredPool', 'strictPool',
  'requestedPool', 'workerPool', 'orchestrator',
]);

/**
 * Pool names still defined by a connector file in `<home>/connectors/`.
 * The rename migration must leave those keys and references alone: an edited
 * pre-rename `opencode2.json` is a live pool, and moving its settings onto
 * `opencode` makes every later read miss them.
 */
function legacyConnectorPoolNames(bullswarmDir) {
  const names = new Set();
  const dir = join(bullswarmDir, 'connectors');
  let files;
  try { files = readdirSync(dir); } catch { return names; }
  for (const file of files) {
    if (!file.endsWith('.json') || file.startsWith('_') || file.startsWith('.')) continue;
    let parsed;
    // An unparsable copy defines no pool: the loader skips it, so it must not
    // block the rename. The connector-copy warnings still report it as broken.
    try { parsed = JSON.parse(readFileSync(join(dir, file), 'utf8')); } catch { continue; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    names.add(file.slice(0, -'.json'.length));
    if (typeof parsed.name === 'string' && parsed.name) names.add(parsed.name);
  }
  return names;
}

function isPreservedPoolName(value, preserved) {
  if (!preserved || preserved.size === 0 || typeof value !== 'string') return false;
  if (preserved.has(value)) return true;
  const colon = value.indexOf(':');
  return colon > 0 && preserved.has(value.slice(0, colon));
}

/**
 * Rename pool-keyed objects and the pool references nested in state reports
 * and routing telemetry. This deliberately does not touch arbitrary prose,
 * model ids, paths, or workflow run records. A name in `preserved` is still
 * a connector loaded from `<home>/connectors/` and is left as it is.
 */
function migratePoolReferences(value, filePath, warnings, parentKey = '', preserved = null) {
  let changed = false;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (POOL_VALUE_KEYS.has(parentKey) && typeof value[i] === 'string') {
        if (isPreservedPoolName(value[i], preserved)) continue;
        const next = migratedPoolName(value[i]);
        if (next !== value[i]) {
          value[i] = next;
          changed = true;
        }
      } else {
        changed = migratePoolReferences(value[i], filePath, warnings, parentKey, preserved) || changed;
      }
    }
    return changed;
  }
  if (!value || typeof value !== 'object') return false;

  const originalKeys = Object.keys(value);
  for (const key of originalKeys) {
    if (isPreservedPoolName(key, preserved)) continue;
    const target = migratedPoolName(key);
    if (target !== key) {
      if (Object.prototype.hasOwnProperty.call(value, target)) {
        if (deepEqual(value[key], value[target])) {
          delete value[key];
          changed = true;
        } else {
          warnings.add(filePath);
        }
      } else {
        value[target] = value[key];
        delete value[key];
        changed = true;
      }
    }
  }

  for (const [key, child] of Object.entries(value)) {
    if (POOL_VALUE_KEYS.has(key) && typeof child === 'string') {
      if (!isPreservedPoolName(child, preserved)) {
        const next = migratedPoolName(child);
        if (next !== child) {
          value[key] = next;
          changed = true;
        }
      }
      continue;
    }
    // incumbents is lane -> poolName rather than poolName -> record.
    if (parentKey === 'incumbents' && typeof child === 'string') {
      if (!isPreservedPoolName(child, preserved)) {
        const next = migratedPoolName(child);
        if (next !== child) {
          value[key] = next;
          changed = true;
        }
      }
      continue;
    }
    changed = migratePoolReferences(child, filePath, warnings, key, preserved) || changed;
  }
  return changed;
}

function parseJson(path) {
  if (!existsSync(path)) return null;
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

function normalizedState(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return {
    ...structuredClone(DEFAULT_STATE),
    ...raw,
    config: { ...DEFAULT_STATE.config, ...(raw.config ?? {}) },
  };
}

function migrateStateFile(bullswarmDir, warnings) {
  const path = join(bullswarmDir, 'state.json');
  const raw = parseJson(path);
  const state = normalizedState(raw);
  if (!state) return { state: null, changed: false };
  const changed = migratePoolReferences(state, path, warnings, '', legacyConnectorPoolNames(bullswarmDir));
  if (changed) saveState(bullswarmDir, state);
  return { state, changed };
}

function migrateRoutingFile(bullswarmDir, warnings) {
  const path = join(bullswarmDir, 'routing.json');
  const value = parseJson(path);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const preserved = legacyConnectorPoolNames(bullswarmDir);
  let changed = false;
  for (const lane of Object.values(value)) {
    if (!Array.isArray(lane?.order)) continue;
    const next = [];
    for (const pool of lane.order) {
      const renamed = isPreservedPoolName(pool, preserved) ? pool : migratedPoolName(pool);
      if (renamed !== pool) changed = true;
      if (!next.includes(renamed)) next.push(renamed);
    }
    lane.order = next;
  }
  if (changed) atomicWriteFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
  return changed;
}

function migrateProvidersFile(bullswarmDir) {
  const path = join(bullswarmDir, 'providers.json');
  const value = parseJson(path);
  if (!value || typeof value !== 'object' || !Array.isArray(value.enabled)) return false;
  const preserved = legacyConnectorPoolNames(bullswarmDir);
  const next = [];
  let changed = false;
  for (const provider of value.enabled) {
    const renamed = isPreservedPoolName(provider, preserved) ? provider : migratedPoolName(provider);
    if (renamed !== provider) changed = true;
    if (!next.includes(renamed)) next.push(renamed);
  }
  if (changed) {
    value.enabled = next;
    atomicWriteFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
  }
  return changed;
}

function migrateMeterContents(content, extension, preserved = null) {
  if (extension === '.json') {
    try {
      const value = JSON.parse(content);
      const warnings = new Set();
      const changed = migratePoolReferences(value, '<meter>', warnings, '', preserved);
      return { content: changed ? `${JSON.stringify(value, null, 2)}\n` : content, value };
    } catch {
      return { content, value: null };
    }
  }
  if (extension === '.jsonl') {
    const lines = content.split('\n');
    let changed = false;
    const next = lines.map((line) => {
      if (!line.trim()) return line;
      try {
        const value = JSON.parse(line);
        const warnings = new Set();
        if (migratePoolReferences(value, '<meter>', warnings, '', preserved)) changed = true;
        return JSON.stringify(value);
      } catch {
        return line;
      }
    });
    return { content: changed ? next.join('\n') : content, value: null };
  }
  return { content, value: null };
}

function equivalentMeterContents(oldContent, targetContent, extension, preserved = null) {
  const oldMigrated = migrateMeterContents(oldContent, extension, preserved);
  if (extension === '.json' && oldMigrated.value != null) {
    try { return deepEqual(oldMigrated.value, JSON.parse(targetContent)); } catch { return false; }
  }
  if (extension === '.jsonl') {
    try {
      const left = oldMigrated.content.split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line));
      const right = targetContent.split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line));
      return deepEqual(left, right);
    } catch { return oldMigrated.content === targetContent; }
  }
  return oldContent === targetContent;
}

function migrateMeterFiles(bullswarmDir, warnings) {
  const meters = join(bullswarmDir, 'meters');
  const dirs = [meters, join(meters, 'history')];
  const preserved = legacyConnectorPoolNames(bullswarmDir);
  let changed = false;
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    let files;
    try { files = readdirSync(dir); } catch { continue; }
    for (const file of files) {
      const extension = dir === join(meters, 'history') ? '.jsonl' : '.json';
      if (!(file.endsWith(extension))) continue;
      const stem = file.slice(0, -extension.length);
      // A meter file for a connector that is still loaded keeps its name.
      if (isPreservedPoolName(stem, preserved)) continue;
      const renamedStem = migratedPoolName(stem);
      if (renamedStem === stem) continue;
      const oldPath = join(dir, file);
      const targetPath = join(dir, `${renamedStem}${extension}`);
      let oldContent;
      try { oldContent = readFileSync(oldPath, 'utf8'); } catch { continue; }
      if (existsSync(targetPath)) {
        let targetContent;
        try { targetContent = readFileSync(targetPath, 'utf8'); } catch { targetContent = null; }
        if (targetContent != null && equivalentMeterContents(oldContent, targetContent, extension, preserved)) {
          try { unlinkSync(oldPath); changed = true; } catch { /* best effort */ }
        } else {
          warnings.add(targetPath);
        }
        continue;
      }
      const migrated = migrateMeterContents(oldContent, extension, preserved);
      try {
        renameSync(oldPath, targetPath);
        if (migrated.content !== oldContent) atomicWriteFileSync(targetPath, migrated.content);
        changed = true;
      } catch {
        // A concurrent meter writer may have won the rename. The next command
        // will retry, and no pool data is discarded here.
      }
    }
  }
  return changed;
}

function containsMigratablePoolReference(value, parentKey = '', preserved = null) {
  if (Array.isArray(value)) {
    return value.some((child) => (
      POOL_VALUE_KEYS.has(parentKey) && typeof child === 'string'
        ? migratedPoolName(child) !== child && !isPreservedPoolName(child, preserved)
        : containsMigratablePoolReference(child, parentKey, preserved)
    ));
  }
  if (!value || typeof value !== 'object') {
    return (POOL_VALUE_KEYS.has(parentKey) || parentKey === 'incumbents')
      && typeof value === 'string' && migratedPoolName(value) !== value
      && !isPreservedPoolName(value, preserved);
  }
  return Object.entries(value).some(([key, child]) => (
    (migratedPoolName(key) !== key && !isPreservedPoolName(key, preserved))
    || ((POOL_VALUE_KEYS.has(key) || parentKey === 'incumbents')
      && typeof child === 'string' && migratedPoolName(child) !== child
      && !isPreservedPoolName(child, preserved))
    || containsMigratablePoolReference(child, key, preserved)
  ));
}

const MIGRATIONS_MARKER_FILE = '.migrations.json';
const DECISION_LOG_ARCHIVE_FILE = 'decision-log-archive.jsonl';
export const DECISION_LOG_LIVE_LIMIT = 200;
const LIVE_DECISION_LOG_HOME = Symbol('bullswarm.liveDecisionLogHome');

/**
 * Archive identity attached (non-enumerably) to a combined decision log by
 * readDecisionLog / resolveDecisionLog and their lean forms: `{path, key, cacheKey, fullKey,
 * appendedFrom, archived}`. spend.js uses it to cache the archived rows'
 * windows by file identity and walk only the live tail on a reload (R2,
 * 0.41.0). `fullKey` names the last full parse of this generation; after an
 * append it also merges only the new archive lines (`appendedFrom` is the
 * archived row count before those lines, null when the read was a full parse).
 * Both facts persist for the whole cache generation, so a read that follows
 * the one that first saw the append still knows the prefix is unchanged.
 */
export const DECISION_LOG_ARCHIVE = Symbol('bullswarm.decisionLogArchive');

export function decisionLogArchivePath(bullswarmDir) {
  return join(bullswarmDir, DECISION_LOG_ARCHIVE_FILE);
}

// Parsed snapshots per archive path, one per KIND of row (`full`, `lean`, and
// the rename check's answers): `{size, mtimeMs, ctimeMs, ino, rows, fullKey,
// appendedFrom}`. The kinds never share an entry. `size` is the byte offset of
// the last COMPLETE line committed to `rows`, so an append that left a partial
// line is picked up by the next read. The inode tells an append (same file,
// grown) from an atomic rewrite (new inode via temp+rename); a plain
// truncate-and-rewrite that keeps the inode is caught by the boundary byte
// check below. `fullKey`/`appendedFrom` describe this generation and are reset
// only by a full parse.
const archivedLogCache = new Map();
const archiveKey = ({ size, mtimeMs, ctimeMs, ino }) => `${size}:${mtimeMs}:${ctimeMs}:${ino}`;

function tagArchivedRows(rows, p, key, fullKey, appendedFrom) {
  Object.defineProperty(rows, DECISION_LOG_ARCHIVE, {
    value: { path: p, key, cacheKey: `${p}:${key}`, fullKey, appendedFrom },
    enumerable: false,
    configurable: true,
  });
  return rows;
}

function refuseLeanWrite() {
  throw new Error('a lean decision-log row cannot be written back: read full rows with readArchivedDecisionLog');
}

/**
 * The row a dispatch or a pick preview reads: everything except `usage`,
 * `forecast` and the candidates under `routing`, which are most of the
 * archive's bytes. `routing` keeps the lane and effort that the readers in
 * spend.js and strategy.js fall back to. `toJSON` makes a lean row, or a
 * spread copy of one, throw instead of being written to a file.
 */
function leanRow(row) {
  if (!isStateObject(row)) return row;
  const { usage, forecast, routing, ...lean } = row;
  if (isStateObject(routing)) {
    lean.routing = { lane: routing.lane, effort: routing.effort, effortTier: routing.effortTier };
  }
  lean.toJSON = refuseLeanWrite;
  return lean;
}

function parseArchiveLines(text, pick, rows) {
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; /* skip malformed line */ }
    rows.push(pick(row));
  }
}

const ARCHIVE_PIECE_BYTES = 1 << 20;

/**
 * The rows between byte `from` and `size`, read in pieces and passed through
 * `pick` one at a time, so the file is never held as one string. A piece is
 * decoded only up to its last newline byte, so no line and no multi-byte
 * character is ever cut. Returns `{rows, end, rest}`: `end` is the offset after
 * the last complete line and `rest` the text after it. Null on a read error,
 * or when `from` is not a line start (the file was rewritten in place).
 */
function readArchiveRows(p, from, size, pick) {
  let fd;
  try {
    fd = openSync(p, 'r');
    const piece = Buffer.allocUnsafe(Math.max(1, Math.min(ARCHIVE_PIECE_BYTES, size - from)));
    if (from > 0 && (readSync(fd, piece, 0, 1, from - 1) !== 1 || piece[0] !== 0x0a)) return null;
    const rows = [];
    let held = [];
    let at = from;
    let end = from;
    while (at < size) {
      const read = readSync(fd, piece, 0, Math.min(piece.length, size - at), at);
      if (read <= 0) break;
      const cut = piece.subarray(0, read).lastIndexOf(0x0a) + 1;
      if (cut > 0) {
        parseArchiveLines(Buffer.concat([...held, piece.subarray(0, cut)]).toString('utf8'), pick, rows);
        held = [];
        end = at + cut;
      }
      if (cut < read) held.push(Buffer.from(piece.subarray(cut, read)));
      at += read;
    }
    return { rows, end, rest: Buffer.concat(held).toString('utf8') };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* best effort */ } }
  }
}

function readArchiveKind(bullswarmDir, kind, pick) {
  if (typeof bullswarmDir !== 'string' || !bullswarmDir) return [];
  const p = decisionLogArchivePath(bullswarmDir);
  const kinds = archivedLogCache.get(p) ?? new Map();
  let cached = kinds.get(kind);
  if (!cached && kinds.has('full')) {
    // A process that already holds the full rows takes the others from them.
    readArchivedDecisionLog(bullswarmDir);
    const full = kinds.get('full');
    cached = { ...full, rows: full.rows.map((row) => pick(row)) };
    kinds.set(kind, cached);
  }
  let stat;
  try { stat = statSync(p); } catch { return []; }
  const answer = (entry) => {
    kinds.set(kind, entry);
    archivedLogCache.set(p, kinds);
    return tagArchivedRows(entry.rows.slice(), p, archiveKey(entry), entry.fullKey, entry.appendedFrom);
  };
  // ctime too: a rewrite that keeps size and mtime (cp -p, rsync -a, a
  // restore) still changes ctime, which no tool can set back.
  // (On a filesystem without a real ctime, such as FAT or exFAT, the inode
  // check still catches a restore by rename; an in-place one is not seen.)
  if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs
      && cached.ino === stat.ino && cached.ctimeMs === stat.ctimeMs) return answer(cached);
  const identity = { mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, ino: stat.ino };
  if (cached && cached.ino === stat.ino && stat.size > cached.size) {
    // Null when the file was rewritten in place rather than appended to:
    // parse it whole.
    const tail = readArchiveRows(p, cached.size, stat.size, pick);
    if (tail) {
      // Nothing complete was appended yet: keep the snapshot we have.
      if (tail.end === cached.size) return answer(cached);
      return answer({
        ...identity, size: tail.end, rows: cached.rows.concat(tail.rows),
        fullKey: cached.fullKey, appendedFrom: cached.rows.length,
      });
    }
  }
  const whole = readArchiveRows(p, 0, stat.size, pick);
  if (!whole) return [];
  parseArchiveLines(whole.rest, pick, whole.rows);
  return answer({ ...identity, size: stat.size, rows: whole.rows, fullKey: archiveKey(stat), appendedFrom: null });
}

/** Every archived row, whole: for readers of usage or routing, and for writers. */
export function readArchivedDecisionLog(bullswarmDir) {
  return readArchiveKind(bullswarmDir, 'full', (row) => row);
}

/** Every archived row without its heavy fields (leanRow): dispatch and pick previews. */
function readLeanArchivedDecisionLog(bullswarmDir) {
  return readArchiveKind(bullswarmDir, 'lean', leanRow);
}

function tagCombinedLog(combined, archived) {
  const info = archived?.[DECISION_LOG_ARCHIVE];
  if (!info) return combined;
  Object.defineProperty(combined, DECISION_LOG_ARCHIVE, {
    value: { ...info, archived: archived.length },
    enumerable: false,
    configurable: true,
  });
  return combined;
}

export function writeArchivedDecisionLog(bullswarmDir, rows) {
  const p = decisionLogArchivePath(bullswarmDir);
  mkdirSync(bullswarmDir, { recursive: true });
  const body = Array.isArray(rows) && rows.length
    ? `${rows.map((row) => JSON.stringify(row) ?? 'null').join('\n')}\n`
    : '';
  atomicWriteFileSync(p, body);
  archivedLogCache.delete(p);
}

function combinedLog(archived, live) {
  return archived.length ? tagCombinedLog([...archived, ...live], archived) : live;
}

function liveRows(bullswarmDir, liveState) {
  const state = liveState ?? loadState(bullswarmDir);
  return Array.isArray(state?.decisionLog) ? state.decisionLog.slice() : [];
}

export function readDecisionLog(bullswarmDir, liveState = null) {
  return combinedLog(readArchivedDecisionLog(bullswarmDir), liveRows(bullswarmDir, liveState));
}

/** readDecisionLog with lean archived rows (leanRow), for a dispatch or a pick preview. */
export function readLeanDecisionLog(bullswarmDir, liveState = null) {
  return combinedLog(readLeanArchivedDecisionLog(bullswarmDir), liveRows(bullswarmDir, liveState));
}

function resolveLog(decisionLog, bullswarmDir, readArchived) {
  const list = Array.isArray(decisionLog) ? decisionLog : [];
  const taggedHome = Array.isArray(decisionLog) ? decisionLog[LIVE_DECISION_LOG_HOME] : null;
  const home = taggedHome ?? (decisionLog === undefined ? bullswarmDir : null);
  return home ? combinedLog(readArchived(home), list) : list;
}

export function resolveDecisionLog(decisionLog, bullswarmDir = null) {
  return resolveLog(decisionLog, bullswarmDir, readArchivedDecisionLog);
}

/** resolveDecisionLog with lean archived rows (leanRow): the spend model and every pick. */
export function resolveLeanDecisionLog(decisionLog, bullswarmDir = null) {
  return resolveLog(decisionLog, bullswarmDir, readLeanArchivedDecisionLog);
}

function tagLiveDecisionLog(state, bullswarmDir) {
  if (state && Array.isArray(state.decisionLog) && typeof bullswarmDir === 'string' && bullswarmDir) {
    Object.defineProperty(state.decisionLog, LIVE_DECISION_LOG_HOME, {
      value: bullswarmDir,
      enumerable: false,
      configurable: true,
    });
  }
  return state;
}

const READONLY_FIXTURES_ROOT = resolve(fileURLToPath(new URL('../../tests/fixtures', import.meta.url)));

function isReadOnlyHome(bullswarmDir) {
  if (typeof bullswarmDir !== 'string' || !bullswarmDir) return true;
  if (existsSync(join(bullswarmDir, '.snapshot.json'))) return true;
  const resolved = resolve(bullswarmDir);
  return resolved === READONLY_FIXTURES_ROOT || resolved.startsWith(`${READONLY_FIXTURES_ROOT}${sep}`);
}

export function readHomeMigrations(bullswarmDir) {
  if (typeof bullswarmDir !== 'string' || !bullswarmDir) return {};
  const raw = parseJson(join(bullswarmDir, MIGRATIONS_MARKER_FILE));
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
}

export function recordHomeMigrations(bullswarmDir, patch) {
  if (typeof bullswarmDir !== 'string' || !bullswarmDir || !existsSync(bullswarmDir) || isReadOnlyHome(bullswarmDir)) return;
  try {
    const current = readHomeMigrations(bullswarmDir);
    const next = { ...current, ...patch };
    atomicWriteFileSync(join(bullswarmDir, MIGRATIONS_MARKER_FILE), `${JSON.stringify(next)}\n`);
  } catch { /* best-effort cache marker */ }
}

function homeHasAnySurface(bullswarmDir) {
  return ['state.json', 'routing.json', 'providers.json', 'meters'].some((name) => existsSync(join(bullswarmDir, name)));
}

function homeJsonSurfacesReadable(bullswarmDir) {
  return ['state.json', 'routing.json', 'providers.json'].every((name) => {
    const p = join(bullswarmDir, name);
    return !existsSync(p) || parseJson(p) !== null;
  });
}

// The check parses state.json (hundreds of decision-log entries) and walks
// every value; every state load asks it. Once a home has been verified clean
// or migrated, `.migrations.json` skips the scan across future CLI processes.
// Within one process the answer is remembered per file fingerprint, which
// includes the connector copies the check is made against.
const migrationCheckCache = new Map();
function homeMigrationFingerprint(bullswarmDir) {
  const stamp = (path) => {
    try {
      const stat = statSync(path);
      return `${stat.size}:${stat.mtimeMs}`;
    } catch { return 'absent'; }
  };
  const files = ['state.json', 'routing.json', 'providers.json']
    .map((name) => stamp(join(bullswarmDir, name)));
  let copies = 'absent';
  try {
    copies = readdirSync(join(bullswarmDir, 'connectors'))
      .filter((file) => file.endsWith('.json'))
      .sort()
      .map((file) => `${file}=${stamp(join(bullswarmDir, 'connectors', file))}`)
      .join(',');
  } catch { /* no connectors directory */ }
  return `${files.join('|')}|${copies}`;
}

function hasLiveLegacyCopy(bullswarmDir) {
  return [...legacyConnectorPoolNames(bullswarmDir)].some((name) => migratedPoolName(name) !== name);
}

function homeMigrationNeeded(bullswarmDir) {
  const fingerprint = homeMigrationFingerprint(bullswarmDir);
  const cached = migrationCheckCache.get(bullswarmDir);
  if (cached && cached.fingerprint === fingerprint) return cached.needed;
  // A live pre-rename copy (opencode2.json) keeps its names only while it is
  // there; once it is retired its keys must be renamed, so a clean marker is
  // cleared while one is live instead of skipping that rename for good (#39).
  const legacyLive = hasLiveLegacyCopy(bullswarmDir);
  const marker = readHomeMigrations(bullswarmDir);
  if (legacyLive && marker.poolRenameMigrated === true) {
    recordHomeMigrations(bullswarmDir, { poolRenameMigrated: false });
  } else if (!legacyLive && marker.poolRenameMigrated === true) {
    migrationCheckCache.set(bullswarmDir, { fingerprint, needed: false });
    return false;
  }
  if (!homeHasAnySurface(bullswarmDir)) {
    migrationCheckCache.set(bullswarmDir, { fingerprint, needed: false });
    return false;
  }
  const needed = homeMigrationNeededUncached(bullswarmDir);
  // Not recorded while a legacy copy is live (see above).
  if (!needed && homeJsonSurfacesReadable(bullswarmDir) && !legacyLive) {
    recordHomeMigrations(bullswarmDir, { poolRenameMigrated: true });
  }
  migrationCheckCache.set(bullswarmDir, { fingerprint, needed });
  return needed;
}

function homeMigrationNeededUncached(bullswarmDir) {
  const preserved = legacyConnectorPoolNames(bullswarmDir);
  const state = parseJson(join(bullswarmDir, 'state.json'));
  if (state && containsMigratablePoolReference(state, '', preserved)) return true;
  // Every field of a row is looked at, but only the answer is kept: this runs
  // on a state load, so a dispatch must not be left holding the rows.
  if (readArchiveKind(bullswarmDir, `rename:${JSON.stringify([...preserved].sort())}`,
    (row) => containsMigratablePoolReference(row, '', preserved)).some(Boolean)) return true;
  const routing = parseJson(join(bullswarmDir, 'routing.json'));
  if (routing && Object.values(routing).some((lane) =>
    Array.isArray(lane?.order) && lane.order.some((pool) =>
      migratedPoolName(pool) !== pool && !isPreservedPoolName(pool, preserved)))) return true;
  const providers = parseJson(join(bullswarmDir, 'providers.json'));
  if (providers?.enabled?.some?.((pool) =>
    migratedPoolName(pool) !== pool && !isPreservedPoolName(pool, preserved))) return true;
  for (const dir of [join(bullswarmDir, 'meters'), join(bullswarmDir, 'meters', 'history')]) {
    try {
      if (readdirSync(dir).some((file) => {
        const extension = file.endsWith('.jsonl') ? '.jsonl' : file.endsWith('.json') ? '.json' : '';
        if (!extension) return false;
        const stem = file.slice(0, -extension.length);
        if (isPreservedPoolName(stem, preserved)) return false;
        return file === `${RENAMED_POOL_FROM}.json`
          || file.startsWith(`${RENAMED_POOL_FROM}:`) && (file.endsWith('.json') || file.endsWith('.jsonl'))
          || file === `${RENAMED_POOL_FROM}.jsonl`
          || containsMigratablePoolReference(parseJson(join(dir, file)), '', preserved);
      })) return true;
    } catch { /* absent/unreadable */ }
  }
  return false;
}

function migrateArchiveFile(bullswarmDir) {
  const path = decisionLogArchivePath(bullswarmDir);
  if (!existsSync(path)) return false;
  let content;
  try { content = readFileSync(path, 'utf8'); } catch { return false; }
  const migrated = migrateMeterContents(content, '.jsonl', legacyConnectorPoolNames(bullswarmDir));
  if (migrated.content === content) return false;
  atomicWriteFileSync(path, migrated.content);
  archivedLogCache.delete(path);
  return true;
}

function migrateHomeLocked(bullswarmDir) {
  const warnings = new Set();
  const stateResult = migrateStateFile(bullswarmDir, warnings);
  const archiveChanged = migrateArchiveFile(bullswarmDir);
  const routingChanged = migrateRoutingFile(bullswarmDir, warnings);
  const providersChanged = migrateProvidersFile(bullswarmDir);
  const metersChanged = migrateMeterFiles(bullswarmDir, warnings);
  const changed = stateResult.changed || archiveChanged || routingChanged || providersChanged || metersChanged;
  for (const file of warnings) {
    console.warn(`pool rename migration kept both names in ${file}`);
  }
  if (warnings.size === 0 && !homeMigrationNeededUncached(bullswarmDir) && homeJsonSurfacesReadable(bullswarmDir)
    && !hasLiveLegacyCopy(bullswarmDir)) {
    recordHomeMigrations(bullswarmDir, { poolRenameMigrated: true });
    migrationCheckCache.set(bullswarmDir, { fingerprint: homeMigrationFingerprint(bullswarmDir), needed: false });
  }
  return { ...stateResult, changed };
}

/**
 * Run the OpenCode pool migration for a home directory. State loads call this
 * automatically; meter-only entry points call it explicitly as well. The
 * state lock covers state, routing/providers config, and meter file renames.
 */
export function migratePoolNameHome(bullswarmDir) {
  if (!homeMigrationNeeded(bullswarmDir)) return false;
  const lock = acquireStateLock(bullswarmDir);
  try {
    return migrateHomeLocked(bullswarmDir).changed;
  } finally {
    releaseStateLock(lock);
  }
}

export const DEFAULT_STATE = {
  version: 1,
  pools: {},        // name -> {enabled, meter:{type,windowStart?,usedPct?,declaredBy}}
  // `incumbents` (lane -> pool) is gone in 0.37.0: routing never reads it and
  // nothing writes it. An old home keeps the key, still migrated below.
  decisionLog: [],  // {ts, lane, picked, ok, why, wallSec, ...}
  config: {
    depthLimit: 2,
    worktreeIsolation: 'agent-decides',
  },
};

/**
 * Home retention (`state.json.retention`). Absent keys take these defaults.
 * It is deliberately not part of DEFAULT_STATE: an untouched home never gains a
 * `retention` block just because something loaded and saved its state.
 */
export const DEFAULT_RETENTION = Object.freeze({ enabled: true, workspacesDays: 7 });

/**
 * The effective retention policy of a loaded state. A value of the wrong type
 * is reported in `invalid` and pauses the AUTOMATIC prune (`enabled: false`):
 * a destructive background job never runs on a policy it could not read. The
 * days still fall back to the default so an explicit `home prune` has a limit.
 */
export function resolveRetention(state) {
  const raw = state?.retention;
  const invalid = [];
  let enabled = DEFAULT_RETENTION.enabled;
  let workspacesDays = DEFAULT_RETENTION.workspacesDays;
  if (raw != null && (typeof raw !== 'object' || Array.isArray(raw))) {
    invalid.push('retention must be an object');
  } else if (raw) {
    if (raw.enabled !== undefined) {
      if (typeof raw.enabled === 'boolean') enabled = raw.enabled;
      else invalid.push('retention.enabled must be true or false');
    }
    if (raw.workspacesDays !== undefined) {
      if (typeof raw.workspacesDays === 'number' && Number.isFinite(raw.workspacesDays) && raw.workspacesDays > 0) {
        workspacesDays = raw.workspacesDays;
      } else {
        invalid.push('retention.workspacesDays must be a number greater than 0');
      }
    }
  }
  return { enabled: invalid.length ? false : enabled, workspacesDays, invalid };
}

// A decisionLog that is present but not an array (object, string, number) would
// make every append throw. Readers see it as empty; only the locked writer in
// updateState sets the bad value aside on disk.
function badDecisionLog(state) {
  return state.decisionLog !== undefined && !Array.isArray(state.decisionLog);
}

/** A parsed state.json value the state can be built from: an object, not an array or a scalar. */
function isStateObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readState(bullswarmDir, { skipMigration = false } = {}) {
  const p = join(bullswarmDir, 'state.json');
  if (!skipMigration && homeMigrationNeeded(bullswarmDir)) migratePoolNameHome(bullswarmDir);
  if (!existsSync(p)) return { state: tagLiveDecisionLog(structuredClone(DEFAULT_STATE), bullswarmDir), badLog: undefined };
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8'));
    // Only an object's fields carry over: an array or a string would spread
    // index keys into the state (the file itself is set aside before a write).
    const raw = isStateObject(parsed) ? parsed : {};
    const state = {
      ...structuredClone(DEFAULT_STATE),
      ...raw,
      config: { ...DEFAULT_STATE.config, ...(raw.config ?? {}) },
    };
    if (!badDecisionLog(state)) return { state: tagLiveDecisionLog(state, bullswarmDir), badLog: undefined };
    const badLog = state.decisionLog;
    state.decisionLog = [];
    return { state: tagLiveDecisionLog(state, bullswarmDir), badLog: { value: badLog } };
  } catch {
    return { state: tagLiveDecisionLog(structuredClone(DEFAULT_STATE), bullswarmDir), badLog: undefined };
  }
}

export function loadState(bullswarmDir, opts = {}) {
  return readState(bullswarmDir, opts).state;
}

/** Save a non-array decisionLog next to state.json, never overwriting; warn once. */
function setAsideDecisionLog(bullswarmDir, value) {
  mkdirSync(bullswarmDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  for (let n = 0; ; n += 1) {
    const name = `state.decisionLog-${stamp}${n ? `-${n}` : ''}.json`;
    try {
      writeFileSync(join(bullswarmDir, name), `${JSON.stringify(value, null, 2) ?? 'null'}\n`, { flag: 'wx' });
      process.stderr.write(`bullswarm: state.json decisionLog was not an array; saved it as ${name} and started a new log\n`);
      return name;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }
  }
}

export function serializeState(state) {
  const log = state?.decisionLog;
  if (!Array.isArray(log) || log.length === 0) return `${JSON.stringify(state, null, 2)}\n`;
  const lines = JSON.stringify({ ...state, decisionLog: [] }, null, 2).split('\n');
  const at = lines.findIndex((l) => l === '  "decisionLog": []' || l === '  "decisionLog": [],');
  if (at < 0) return `${JSON.stringify(state, null, 2)}\n`;
  const comma = lines[at].endsWith(',') ? ',' : '';
  lines[at] = `  "decisionLog": [\n${log.map((r) => `    ${JSON.stringify(r) ?? 'null'}`).join(',\n')}\n  ]${comma}`;
  return `${lines.join('\n')}\n`;
}

export function saveState(bullswarmDir, state) {
  mkdirSync(bullswarmDir, { recursive: true });
  const serialized = serializeState(state);
  // Temp file + rename (S5): a reader mid-write sees the previous complete
  // file, never a truncated one.
  atomicWriteFileSync(
    join(bullswarmDir, 'state.json'),
    serialized,
  );
  if (!serialized.includes(RENAMED_POOL_FROM)
    && !['routing.json', 'providers.json', 'meters'].some((name) => existsSync(join(bullswarmDir, name)))) {
    migrationCheckCache.set(bullswarmDir, { fingerprint: homeMigrationFingerprint(bullswarmDir), needed: false });
  }
}

/**
 * A state.json that exists but is not a JSON object (truncated, one bad byte,
 * an array, null) reads as defaults, so saving over it would erase every pool
 * record, log row and setting. updateState asks unreadableStateReason under
 * the lock before the mutator (a file that cannot be opened throws there, so
 * nothing runs), and only when a write follows does keepUnreadableState move
 * the file aside as state.json.unreadable-<time> and say so. If the move
 * fails, it throws, so nothing is written over it. Readers never call these.
 */
function unreadableStateReason(bullswarmDir) {
  const path = join(bullswarmDir, 'state.json');
  if (!existsSync(path)) return null;
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    // Not a damaged file but one that cannot be opened (permissions, a
    // directory): moving it aside would hide it, so refuse the write.
    throw new Error(`state.json at ${path} could not be opened: ${err.code ?? err.message}`);
  }
  let reason = null;
  try {
    const raw = JSON.parse(text);
    if (!isStateObject(raw)) {
      reason = `expected a JSON object, found ${raw === null ? 'null' : Array.isArray(raw) ? 'an array' : typeof raw}`;
    }
  } catch (err) {
    reason = err.message;
  }
  return reason;
}

function keepUnreadableState(bullswarmDir, reason) {
  const path = join(bullswarmDir, 'state.json');
  const stamp = new Date().toISOString().replaceAll(':', '-');
  // link + unlink rather than rename: link fails on a name already taken, so
  // an earlier unreadable copy with the same timestamp is never replaced.
  let name = null;
  try {
    for (let n = 1; name === null; n += 1) {
      const candidate = `state.json.unreadable-${stamp}${n > 1 ? `-${n}` : ''}`;
      try {
        linkSync(path, join(bullswarmDir, candidate));
        name = candidate;
      } catch (err) {
        if (err.code !== 'EEXIST' || n >= 100) throw err;
      }
    }
    unlinkSync(path);
  } catch (err) {
    throw new Error(`state.json at ${path} could not be read (${reason}) and could not be moved aside: ${err.message}`);
  }
  process.stderr.write(`bullswarm: state.json could not be read (${reason}); kept it as ${name} and started a fresh state\n`);
}

// --- locked read-modify-write (S5) ----------------------------------------

/** How long a lock file may exist before a waiter declares its holder dead. */
export const STATE_LOCK_STALE_MS = 30_000;
/** How long a waiter blocks before giving the command back to the operator. */
export const STATE_LOCK_WAIT_MS = 10_000;
/** Gap between acquisition attempts. */
export const STATE_LOCK_POLL_MS = 25;

export function stateLockPath(bullswarmDir) {
  return join(bullswarmDir, 'state.lock');
}

/** Blocking sleep: the state writers are synchronous, so the wait must be too. */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Take the exclusive state.json lock. `wx` makes creation the atomic test —
 * only one process can win. Waiters retry for STATE_LOCK_WAIT_MS and then
 * fail loudly rather than write over the holder.
 *
 * Stale-lock takeover: a process killed between acquire and release would
 * otherwise lock state.json forever, so a lock file older than
 * STATE_LOCK_STALE_MS (30 s — orders of magnitude longer than any legitimate
 * load/mutate/write, which is a few milliseconds) is removed and retried.
 */
export function acquireStateLock(bullswarmDir, {
  staleMs = STATE_LOCK_STALE_MS,
  waitMs = STATE_LOCK_WAIT_MS,
  pollMs = STATE_LOCK_POLL_MS,
  sleep = sleepSync,
} = {}) {
  mkdirSync(bullswarmDir, { recursive: true });
  const path = stateLockPath(bullswarmDir);
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      const fd = openSync(path, 'wx');
      try {
        writeSync(fd, `${JSON.stringify({ pid: process.pid, at: new Date().toISOString() })}\n`);
      } finally {
        closeSync(fd);
      }
      return path;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      let ageMs = null;
      try { ageMs = Date.now() - statSync(path).mtimeMs; } catch { ageMs = null; }
      if (ageMs != null && ageMs > staleMs) {
        // Best effort: if another waiter takes it over first, we just retry.
        try { rmSync(path, { force: true }); } catch { /* raced */ }
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `state.json is locked by another bullswarm process (${path}, waited ${waitMs}ms); retry the command`,
        );
      }
      sleep(pollMs);
    }
  }
}

export function releaseStateLock(path) {
  try { rmSync(path, { force: true }); } catch { /* already released */ }
}

/**
 * The only safe way to change state.json (S5): lock, load FRESH, mutate,
 * write atomically, release. The mutator mutates the state it is handed in
 * place; returning `false` aborts the write, so an observation command can
 * persist only the changes it actually made. Returns the state the mutator saw.
 */
function archiveDecisionLogOverflowLocked(bullswarmDir, state, limit = DECISION_LOG_LIVE_LIMIT) {
  if (!Array.isArray(state?.decisionLog) || state.decisionLog.length <= limit) return 0;
  // A lean row throws when it is written. Ask every row before the first append,
  // or the refused save would leave the overflow in both files.
  for (const row of state.decisionLog) if (typeof row?.toJSON === 'function') row.toJSON();
  const overflow = state.decisionLog.splice(0, state.decisionLog.length - limit);
  mkdirSync(bullswarmDir, { recursive: true });
  const archivePath = decisionLogArchivePath(bullswarmDir);
  appendFileSync(archivePath, `${overflow.map((row) => JSON.stringify(row) ?? 'null').join('\n')}\n`);
  // The cache entry is kept: the next read sees the same inode and a larger
  // size, parses only these appended lines, and hands spend.js their count so
  // it merges just their windows (R2, 0.41.0).
  return overflow.length;
}

export function compactDecisionLog(bullswarmDir, { limit = DECISION_LOG_LIVE_LIMIT } = {}) {
  if (isReadOnlyHome(bullswarmDir)) return 0;
  let moved = 0;
  updateState(bullswarmDir, (state) => {
    if (!Array.isArray(state?.decisionLog) || state.decisionLog.length <= limit) return false;
    moved = archiveDecisionLogOverflowLocked(bullswarmDir, state, limit);
    return moved > 0;
  });
  return moved;
}

export function updateState(bullswarmDir, mutator, opts = {}) {
  const lock = acquireStateLock(bullswarmDir, opts);
  try {
    // Refuse before the mutator runs when state.json cannot be opened; a
    // damaged one is moved aside only if a write follows.
    const damaged = unreadableStateReason(bullswarmDir);
    // The caller already owns the S5 lock. State migration must therefore run
    // inline instead of trying to acquire the same lock a second time.
    if (homeMigrationNeeded(bullswarmDir)) migrateHomeLocked(bullswarmDir);
    const { state, badLog } = readState(bullswarmDir, { skipMigration: true });
    if (badLog) setAsideDecisionLog(bullswarmDir, badLog.value);
    // Save even when the mutator aborts, so a set-aside value is not set aside again.
    if (mutator(state) !== false || badLog) {
      if (damaged !== null) keepUnreadableState(bullswarmDir, damaged);
      archiveDecisionLogOverflowLocked(bullswarmDir, state);
      saveState(bullswarmDir, state);
    }
    tagLiveDecisionLog(state, bullswarmDir);
    return state;
  } finally {
    releaseStateLock(lock);
  }
}

// --- credential groups ----------------------------------------------------

/**
 * The credential group a pool view or a bare connector declares:
 * `credentialGroup`, else the legacy spelling `upstreamGroup`. Pools in one
 * credential group share one upstream credential, so after a sign-in failure
 * on one of them the same dispatch never moves to another (v2-dispatch.js).
 */
export function upstreamGroupOf(pool) {
  const connector = pool?.connector ?? pool;
  for (const group of [connector?.credentialGroup, connector?.upstreamGroup]) {
    if (typeof group === 'string' && group) return group;
  }
  return null;
}

// --- recursion ------------------------------------------------------------

export const DEPTH_ENV = 'BULLSWARM_DEPTH';

export function currentDepth(env = process.env) {
  const n = Number.parseInt(env[DEPTH_ENV] ?? '0', 10);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

/**
 * Throws when a delegate would exceed the configured depth limit.
 * The limit lives in core config — callers cannot widen it via args.
 */
export function assertDepthAllowed(state, env = process.env) {
  const depth = currentDepth(env);
  if (depth >= (state.config.depthLimit ?? 2)) {
    throw new Error(
      `recursion guard: delegate chain already at depth ${depth} ` +
      `(limit ${state.config.depthLimit}); offload refused`,
    );
  }
}

export function childDepthEnv(env = process.env) {
  return { ...env, [DEPTH_ENV]: String(currentDepth(env) + 1) };
}
