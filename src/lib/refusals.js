// Jobs `bullswarm run` refused at the door: every pool they may use was full,
// held or closed, so no run was started. One short line each in
// history/refusals.jsonl, which holds no task text: enough to tell a program
// that it keeps asking, and to count refusals (bench/eval-suite/scorecard.mjs).
import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { makeOwnerOnlyDir } from './private-dir.js';

/** From this refusal of one job on, the answer says how often it was asked. */
export const REPEAT_AT = 3;
/** From this many refusals on (one job, or one caller within the hour), the answer is held back. */
export const BRAKE_AT = 20;
export const BRAKE_MS = 30_000;
const JOB_WINDOW_MS = 24 * 60 * 60_000;
const CALLER_WINDOW_MS = 60 * 60_000;
// The newest lines are enough for both counts: about 6,500 refusals, where
// the busiest day seen had some 1,300; beyond that a count starts lower.
const TAIL_BYTES = 1024 * 1024;

const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);
const file = (home) => join(home, 'history', 'refusals.jsonl');

/** One caller: its --caller name, as the caps match it, else its agent session, its pane or its folder. */
export function callerKey(caller) {
  return hash(caller?.name ?? caller?.claudeSession ?? caller?.herdrPane ?? caller?.cwd ?? null);
}

/** One job of one caller. The pools it names are left out: a program often asks again on another login. */
export function jobKey(request, caller) {
  const { targetDir, taskText, taskFile, lane, effort, model } = request;
  return hash([callerKey(caller), targetDir, taskText ?? taskFile ?? null, lane ?? null, effort ?? null, model ?? null]);
}

function newestRows(home) {
  let fd;
  try {
    fd = openSync(file(home), 'r');
    const size = fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(size, TAIL_BYTES));
    readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    // A line cut at the start, or half written, does not parse and is skipped.
    return buffer.toString('utf8').split('\n').flatMap((line) => {
      try { const row = JSON.parse(line); return row && typeof row === 'object' ? [row] : []; } catch { return []; }
    });
  } catch { return []; } finally { if (fd !== undefined) closeSync(fd); }
}

/**
 * Records one refusal and returns `{ job, caller }`: how often this job was
 * refused within a day and this caller within the hour, this time included.
 * A home that cannot be written still gets its answer.
 */
export function recordRefusal(home, { request, caller, failureKind, retryAfter }, now = Date.now()) {
  const row = { at: new Date(now).toISOString(), job: jobKey(request, caller), caller: callerKey(caller), failureKind, retryAfter: retryAfter ?? null };
  const since = (past, windowMs) => { const at = Date.parse(past.at); return at - now < 60_000 && now - at < windowMs; };
  // Written first, then counted, so jobs asked at the same moment see each other.
  let rows = null;
  try {
    makeOwnerOnlyDir(join(home, 'history'));
    appendFileSync(file(home), `${JSON.stringify(row)}\n`, { mode: 0o600 });
    rows = newestRows(home);
  } catch { /* the count is a help, not a condition */ }
  rows ??= [...newestRows(home), row];
  return {
    job: Math.max(1, rows.filter((past) => past.job === row.job && since(past, JOB_WINDOW_MS)).length),
    caller: Math.max(1, rows.filter((past) => past.caller === row.caller && since(past, CALLER_WINDOW_MS)).length),
  };
}

/** The text lines under `REFUSED <why>`. */
export function refusalLines({ retryAfter, opens, refusals, stopAsking, neverFits }) {
  if (neverFits) return ['not started, no run recorded · no pool can take this job as it is; asking again helps only once the job or the pools change'];
  return [
    `not started, no run recorded · ${retryAfter ? `room at the earliest ${retryAfter}` : 'no time is known'}`,
    ...opens.map((line) => `opens: ${line}`),
    ...(stopAsking ? [`stop asking: refused ${refusals.job} times today for this job, ${refusals.caller} times this hour for this caller; ${retryAfter ? 'ask again at that time' : 'ask again once one of these pools is open'}, or let the job use other pools`] : []),
  ];
}
