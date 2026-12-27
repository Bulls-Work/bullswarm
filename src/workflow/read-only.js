// Read-only mode for analyze steps (`readOnly: true`, `run --read-only`).
// The worker starts with a connector's locked start command, so it cannot
// change files on this computer. Who enforces it differs by tool: claude-code
// its own rules, agy a macOS lock (sandbox-exec) around the whole process. A
// connector offers the mode with a `readOnly` block:
//   { enforcedBy, limits, minVersion, cmd, tool?, onlyWhenNamed? }
// `tool` is the program whose version counts when `cmd` starts another one
// first. `onlyWhenNamed` says why the pool takes such a step only when the
// caller names it. A pool without the block, or with an older or unknown tool
// version, never gets such a step.

import { holdPins, poolIsPinned } from '../lib/pool-limits.js';
import { readOnlyToolVersion } from '../lib/tool-version.js';

export const READ_ONLY_PLATFORMS = Object.freeze(['darwin']);

/** The connector's read-only block when it is whole, else null. */
export function readOnlyBlock(pool) {
  const connector = pool?.connector ?? pool;
  const block = connector?.readOnly;
  if (!block || typeof block !== 'object' || Array.isArray(block)) return null;
  if (!Array.isArray(block.cmd) || !block.cmd.length || typeof block.minVersion !== 'string') return null;
  return block;
}

// The tool a pool runs, as people know it: the provider part of its name.
export function toolNameOf(pool) {
  return String(pool?.name ?? '').split(':')[0];
}

function versionParts(text) {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(String(text ?? ''));
  return match ? match.slice(1, 4).map(Number) : null;
}

/** -1, 0 or 1; null when either is not a version. */
export function compareToolVersions(a, b) {
  const x = versionParts(a);
  const y = versionParts(b);
  if (!x || !y) return null;
  for (let i = 0; i < 3; i += 1) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

/**
 * Why a pool may not take a read-only step, or null. Asked only for a step
 * with `readOnly: true`. The tool version comes from the pool
 * (`pool.toolVersion` when a caller sets one) or, usually, from the
 * cached read of its tool (src/lib/tool-version.js). `pins` ({strictPool,
 * routeFilter}) is what the caller named; without it the pool counts as named.
 */
export function readOnlyRefusal(pool, action, { versionOf = readOnlyToolVersion, pins = null } = {}) {
  if (action?.readOnly !== true) return null;
  const block = readOnlyBlock(pool);
  if (!block) return `${pool.name} has no read-only mode (not offered)`;
  const version = pool.toolVersion !== undefined ? pool.toolVersion : versionOf(pool);
  if (!versionParts(version)) return `${pool.name} has a read-only mode from version ${block.minVersion}, and its tool version is unknown`;
  if (compareToolVersions(version, block.minVersion) < 0) return `${pool.name} runs version ${versionParts(version).join('.')}; its read-only mode needs ${block.minVersion} or newer`;
  if (block.onlyWhenNamed && pins && !poolIsPinned(pool, holdPins(pins))) return `${pool.name} takes a read-only step only when you name it (--use-pool ${pool.name}): ${block.onlyWhenNamed}`;
  return null;
}

/** True when only the unread version of the pool's tool keeps a read-only step off it. */
export function readOnlyVersionUnknown(pool, action, { versionOf = readOnlyToolVersion } = {}) {
  if (action?.readOnly !== true || !readOnlyBlock(pool)) return false;
  return !versionParts(pool.toolVersion !== undefined ? pool.toolVersion : versionOf(pool));
}

/**
 * Why a step cannot be read-only, as validate issues (empty when it can or
 * does not ask). `at` names the step; `platform` is process.platform.
 */
export function readOnlyStepIssues(raw, { at, lane, deliverable, platform = process.platform }) {
  if (raw?.readOnly === undefined) return [];
  if (raw.readOnly !== true) return [`${at}.readOnly must be true (leave it out for a worker that may change files)`];
  const issues = [];
  const say = (why) => issues.push(`${at}.readOnly: ${why}`);
  if (!READ_ONLY_PLATFORMS.includes(platform)) say(`read-only mode is offered on macOS only for now (this computer is ${platform})`);
  if (lane !== 'analyze') say(`only an analyze step can be read-only (this one is lane ${lane})`);
  if (raw.connectedTools === true) say('a read-only step cannot also ask for connected tools (connectedTools); take one of them off');
  const type = typeof deliverable === 'string' ? deliverable : deliverable?.type;
  // A lane other than analyze is refused above; its default files deliverable is not named again.
  if (lane !== 'analyze') { /* said */ } else if (type && type !== 'report') say(`a read-only worker cannot leave ${/^[aeiou]/.test(type) ? 'an' : 'a'} ${type} deliverable; use an answer or a report`);
  else if (Array.isArray(deliverable?.paths) && deliverable.paths.length) say('a read-only worker cannot write report files (deliverable paths); Bullswarm saves its reply as the report');
  if (Array.isArray(raw.files) && raw.files.length) say('a read-only step changes no file; remove files');
  const written = (Array.isArray(raw.evidence) ? raw.evidence : [])
    .filter((item) => item?.type === 'schema' && item.file !== undefined && item.file !== '$output');
  if (written.length) say(`a schema check of a file needs the worker to write it (${written.map((item) => item.file).join(', ')}); check "$output" or use an answer`);
  return issues;
}

/**
 * The validate and plan preview line: which enabled tools offer the mode and
 * which do not. Null when no step asks for it.
 */
export function readOnlyPreviewLine(actions, pools) {
  if (!(actions ?? []).some((action) => action?.readOnly === true)) return null;
  const tools = new Map();
  for (const pool of pools ?? []) {
    if (pool?.enabled === false) continue;
    const tool = toolNameOf(pool);
    const block = readOnlyBlock(pool);
    if (!tools.has(tool) || (block && !tools.get(tool))) tools.set(tool, block);
  }
  const offered = [...tools].filter(([, block]) => block)
    .map(([tool, block]) => `${tool} (${[block.enforcedBy ?? 'its own rules', block.limits, block.onlyWhenNamed ? 'only when named' : null].filter(Boolean).join('; ')})`);
  const not = [...tools].filter(([, block]) => !block).map(([tool]) => tool);
  return `read-only: ${offered.length ? offered.join(', ') : 'no enabled tool'}${not.length ? `; not offered: ${not.join(', ')}` : ''}`;
}

/**
 * The line for a task that begins with "read-only" and is not locked, or null.
 * Words never lock a worker: the locked mode has no commands and no git,
 * which most such tasks use. A task that only mentions the word gets none.
 */
export function readOnlyWordsHint(text, action, { platform = process.platform } = {}) {
  if (!READ_ONLY_PLATFORMS.includes(platform) || action?.lane !== 'analyze' || action.readOnly === true) return null;
  if (!/^(?:[\s#*_>`"'“‘([+-]|\d+[.)]\s)*read[-\u2010\u2011 ]only\b/i.test(String(text ?? ''))) return null;
  return 'begins with "read-only", but its worker is not locked and could change files';
}

/**
 * The fact a locked attempt records, from the connector it started with
 * (worker-argv.js connectorForStep), or null for any other attempt. `text`
 * is the line the verdict, `runs result` and `runs show` print.
 */
export function readOnlyStartedFact(connector) {
  if (connector?.readOnlyStarted !== true) return null;
  const block = connector.readOnly ?? {};
  const tool = toolNameOf(connector) || 'this tool';
  const started = typeof block.started === 'string' && block.started ? block.started : 'started without shell or edit tools';
  const enforcedBy = typeof block.enforcedBy === 'string' && block.enforcedBy ? block.enforcedBy : 'its own rules';
  return { tool, started, enforcedBy, text: `read-only: ${tool}, ${started} (${enforcedBy})` };
}
