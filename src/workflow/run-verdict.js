// The `bullswarm run` verdict of a one-step v3 workflow run (0.37.0).
//
// Compact and stable (QA37 rerun, N2): a caller that reads the tail of the
// JSON still finds the run. The keys callers already read stay: ok, why,
// failureKind, retryAfter, pick {pool, model, command}, outFile, taskFile,
// meta {exitCode, ..., wallSec, outBytes, reasoning}, and the worker verdict's small
// facts (contentUsableDespiteExit, usageLimit, meterRefresh, ...). New:
// runId, shortId, answer, answerCheck, notDone, a short `usage` summary of
// the whole run, and `details`, the command for the full record (per-attempt
// cost lives in `workflow runs result <id> --json`). Every value comes from
// the run's durable state and the step's last dispatch. The one value read
// from the worker's report is `notDone`, the items it listed under
// `## Not done` (the attempt's `returnedEarly`): what the worker says it
// left, shown beside `ok` and never changing it.

import { closeSync, openSync, readSync } from 'node:fs';
import { terminalLine, terminalText } from '../lib/terminal-text.js';
import { apiMoney, apiMoneyText, formatMoneyPair } from '../lib/usage-basis.js';
import { poolLabel, withPoolLabels } from '../lib/pool-labels.js';
import { refusalLines } from '../lib/refusals.js';
import { failedCheckFacts, failedCheckLines } from './evidence-runner.js';
import { notDoneSummary } from './time-box.js';
import { formatV2ProofLabel, stepProof } from './v2-outcome.js';

// The worker verdict's facts a caller may need, each only when present.
const EXTRAS = [
  'cancelled', 'usageLimit', 'meterRefresh', 'notes', 'outputTruncated', 'outputSource', 'stderrTail',
  'dryRun', 'forecast', 'candidates', 'checkAdvice',
];
const META = ['exitCode', 'signal', 'timedOut', 'stalled', 'cancelled', 'wallSec', 'outBytes', 'reasoning'];
const TOKEN_CLASSES = ['standardRead', 'cacheRead', 'cacheWrite', 'output', 'reasoning'];

function answerFacts(attempt) {
  const recorded = attempt?.answer;
  if (!recorded || typeof recorded !== 'object') return { answer: null, answerCheck: null };
  return {
    answer: recorded.value ?? null,
    answerCheck: { ok: recorded.ok === true, errors: [...(recorded.errors ?? [])], file: recorded.file ?? null },
    // 0.42: the answer's citations record, null when none was checked.
    citations: attempt.citations ? structuredClone(attempt.citations) : null,
  };
}

const finite = (value) => (value != null && Number.isFinite(Number(value)) ? Number(value) : null);

// Tokens, minutes and money over every attempt of the run: the run's own
// totals (result.json) when it has them, else the attempts' records.
function usageSummary(attempts, totals) {
  const tokens = {};
  let total = 0;
  let any = false;
  for (const name of TOKEN_CLASSES) {
    const values = attempts.map((attempt) => finite(attempt?.usage?.tokens?.[name])).filter((value) => value != null);
    tokens[name] = values.length ? values.reduce((sum, value) => sum + value, 0) : null;
  }
  for (const attempt of attempts) {
    const known = finite(attempt?.usage?.tokens?.totalKnown);
    if (known != null) { total += known; any = true; }
  }
  tokens.total = finite(totals?.tokens) ?? (any ? total : null);
  const wall = attempts.map((attempt) => finite(attempt?.wallSec)).filter((value) => value != null);
  const minutes = finite(totals?.minutes) ?? (wall.length ? Math.round(wall.reduce((sum, value) => sum + value, 0) / 6) / 10 : null);
  const tokenSource = totals?.tokenSource ?? attempts.at(-1)?.usage?.tokenSource ?? 'unknown';
  const money = totals ? apiMoney(totals) : null;
  return {
    attempts: finite(totals?.attempts) ?? attempts.length,
    minutes,
    tokens,
    tokenSource,
    apiUsd: money?.usd ?? null,
    money: apiMoneyText(money, tokenSource),
  };
}

// `--check`: what backs the step, worded as a program step's line reads it
// (`proven by command`). Only for a step that declares evidence, so a run
// without --check keeps its verdict exactly.
function proofFacts(state, stepId) {
  const definition = (state.program?.actions ?? []).find((action) => action.id === stepId);
  if (!Array.isArray(definition?.evidence) || !definition.evidence.length) return {};
  return { proof: formatV2ProofLabel(stepProof(state, definition, { atFinish: true })) ?? 'unproven' };
}

// 0.43.20: the last attempt's failed checks, only on a job that failed by them.
function failedChecks(failureKind, last) {
  const facts = failureKind === 'failed-evidence' ? failedCheckFacts(last?.evidenceResults) : null;
  return facts ? { failedChecks: facts } : {};
}

// 0.43.20: what a job that did not succeed leaves its caller to know: the
// files its attempts changed, which stay as they are, and a check that never ran.
function leftBehind(state, stepId, attempts) {
  const changedFiles = [...new Set(attempts.flatMap((attempt) => attempt.changedFiles ?? []))].sort();
  const declared = (state.program?.actions ?? []).find((action) => action.id === stepId)?.evidence;
  return {
    ...(changedFiles.length ? { changedFiles } : {}),
    ...(attempts.length && declared?.length && !attempts.at(-1).evidenceResults ? { checkNotRun: true } : {}),
  };
}

const SHOWN_FILES = 8;

const detailsCommand = (id) => `bullswarm workflow runs result ${id} --json`;

/**
 * `run` is runV2AutonomousWorkflow's return; `dispatched` is the step's last
 * dispatchV2Action result (null when the kernel never dispatched it).
 */
export function runVerdict({ run, dispatched = null, stepId }) {
  const state = run.state ?? {};
  const runtime = (state.actions ?? []).find((action) => action.id === stepId) ?? null;
  const attempts = (state.attempts ?? []).filter((attempt) => attempt.actionId === stepId);
  const last = attempts.at(-1) ?? null;
  const worker = dispatched?.verdict ?? {};
  const ok = runtime?.status === 'succeeded';
  const failure = ok ? null : runtime?.lastFailure ?? null;
  const failureKind = ok ? null : failure?.kind ?? dispatched?.failureKind ?? runtime?.status ?? 'unknown';
  const core = {
    ok,
    // The kernel's facts, never the worker's report or the validator's wording.
    why: ok
      ? run.result?.reason ?? 'the step succeeded'
      : failure?.message ?? worker.why ?? run.result?.reason ?? `the step is ${runtime?.status ?? 'not run'}`,
    failureKind,
    retryAfter: ok ? null : failure?.retryAfter ?? dispatched?.retryAfter ?? null,
    runId: run.runId,
    shortId: run.shortId ?? state.shortId ?? null,
    // The last attempt's pool and model, top-level for callers; `pick` stays.
    pool: last?.pool ?? null,
    model: last?.model ?? null,
    pick: { pool: last?.pool ?? null, model: last?.model ?? null, command: worker.pick?.command ?? null },
    outFile: last?.outputFile ?? null,
    ...answerFacts(last),
    // What the worker's report left undone: a fact beside `ok`, never a
    // change to it (QA-REPORT-3, B1).
    notDone: notDoneSummary(last),
    ...proofFacts(state, stepId),
    ...failedChecks(failureKind, last),
    ...(ok ? {} : leftBehind(state, stepId, attempts)),
    // D8: how a read-only worker was started; only on such a run.
    ...(last?.readOnly?.text ? { readOnly: last.readOnly.text } : {}),
  };
  const lastMeta = worker.meta ?? {};
  const reasoning = last?.reasoning ?? lastMeta.reasoning ?? null;
  const fallback = { wallSec: last?.wallSec ?? null, reasoning, stalled: false, cancelled: false };
  const meta = Object.fromEntries(META.map((key) => [key, lastMeta[key] ?? fallback[key] ?? null]));
  const facts = {
    taskFile: last?.taskFile ?? null,
    attempts: attempts.length,
    routeWhy: last?.routeWhy ?? null,
    reasoning,
    meta,
    usage: usageSummary(attempts, run.result?.usage?.totals ?? null),
    contentUsableDespiteExit: worker.contentUsableDespiteExit === true,
  };
  const extra = Object.fromEntries(EXTRAS.filter((key) => worker[key] !== undefined).map((key) => [key, worker[key]]));
  const id = core.shortId ?? core.runId;
  return { ...core, ...facts, ...extra, ...(id ? { details: detailsCommand(id) } : {}) };
}

const REPORT_LINES = 60;
const REPORT_CHARS = 8000;
// 8000 characters of up to 4 bytes each, and little enough for hideKeys to stay quick.
const REPORT_READ_BYTES = 32 * 1024;
// Longer than any piece of a key too short for hideKeys (terminal-text.js).
const REPORT_READ_EDGE = 64;

/** What the worker of a reading job answered, to print with its verdict: `{ text, more }`, or null. */
export function workerReport(verdict, lane) {
  if (lane !== 'analyze' || !verdict.ok || !verdict.outFile || verdict.answerCheck || verdict.dryRun) return null;
  let fd;
  try {
    fd = openSync(verdict.outFile, 'r');
    const start = Buffer.alloc(REPORT_READ_BYTES + 1);
    const size = readSync(fd, start, 0, start.length, 0);
    const more = size > REPORT_READ_BYTES;
    // Cleaned as a whole, before any cut: a private key spans lines.
    const clean = terminalText(start.toString('utf8', 0, Math.min(size, REPORT_READ_BYTES)));
    const text = (more ? clean.slice(0, -REPORT_READ_EDGE) : clean).replace(/^\s*\n/, '').trimEnd();
    return text || more ? { text, more } : null;
  } catch { return null; } finally { if (fd !== undefined) closeSync(fd); }
}

// Each line behind a mark, so no line of an answer reads as Bullswarm's own,
// or as the verdict's JSON to the Claude Code mod, which looks for `{` at a
// line start (mods/bullswarm/hooks/verdict.ts; to a regular expression a line
// also starts after U+2028 and U+2029).
function shownReport({ text, more }) {
  const all = text.replace(/[\u2028\u2029]/g, '\n');
  const shown = all.slice(0, REPORT_CHARS).split('\n').slice(0, REPORT_LINES);
  return { shown, cut: more || shown.join('\n').length < all.length };
}

const reportCut = (report) => shownReport(report).cut;

function reportLines(report) {
  const { shown, cut } = shownReport(report);
  return ['', ...shown.map((line) => `| ${line}`.trimEnd()),
    ...(cut ? ['… cut here; the whole answer is in the output file'] : []), ''];
}

// The pick's reason as a person reads it. `surplus` is the number the pools
// are ranked by (route.js): the quota left over beside the calendar, less what
// running work is expected to use; 0 also stands for a pool without a meter.
// So the words claim no more than its use. The record and --json keep it.
const plainRoute = (text) => text
  .replace(/\bsurplus (-?\d+(?:\.\d+)?)(?= over )/g, 'quota score $1')
  .replace(/\bsurplus (-?\d+(?:\.\d+)?)/g, 'quota score $1, higher goes first');

/** The human lines for a verdict (without --json). */
export function runVerdictLines(verdict, bullswarmDir, { report = null } = {}) {
  const lines = [];
  const say = (line) => lines.push(withPoolLabels(line, bullswarmDir));
  say([verdict.ok ? 'OK' : verdict.refused ? 'REFUSED' : 'FAIL', verdict.pick?.pool ? `[${verdict.pick.pool}]` : '', verdict.dryRun ? plainRoute(verdict.why ?? '') : verdict.why ?? ''].filter(Boolean).join(' '));
  if (verdict.refused) refusalLines(verdict).forEach(say);
  if (verdict.routeWhy && verdict.routeWhy !== verdict.why) say(`route: ${plainRoute(verdict.routeWhy)}`);
  if (verdict.readOnly) lines.push(verdict.readOnly);
  if (Array.isArray(verdict.pick?.command) && verdict.dryRun) lines.push(`command: ${verdict.pick.command.join(' ')}`);
  // The forecast the pick was made on, so a preview explains itself.
  if (verdict.forecast && verdict.dryRun) {
    const f = verdict.forecast;
    lines.push(`forecast: inflight=${f.inflight} `
      + `5h ${f.projectedFiveHourPct ?? '?'}%->${f.forecastFiveHourPct ?? '?'}% `
      + `expected=${f.expectedMinutes == null ? 'unknown' : `${f.expectedMinutes}m`} `
      + `rate=${f.ratePerMinute == null ? 'unmeasured' : `${f.ratePerMinute}%/min`} `
      + `basis=${f.estimateSource ?? 'none'}`);
  }
  if (verdict.dryRun) for (const item of verdict.checks ?? []) lines.push(`check: ${item.cmd}`);
  if (verdict.dryRun) for (const line of verdict.checkAdvice ?? []) lines.push(`advisory: ${line}`);
  if (verdict.failedChecks) lines.push(...failedCheckLines(verdict.failedChecks));
  if (verdict.changedFiles) {
    const more = verdict.changedFiles.length - SHOWN_FILES;
    lines.push(`changed files, left as they are (undo them before you run the job again): ${verdict.changedFiles.slice(0, SHOWN_FILES).map(terminalLine).join(', ')}${more > 0 ? ` and ${more} more` : ''}`);
  }
  if (verdict.proof) lines.push(`proof: ${verdict.proof}${verdict.checkNotRun ? ' · the check did not run' : ''}`);
  const notDone = verdict.notDone;
  // Said once: a report printed whole below lists these items itself.
  if (notDone?.count > 0 && !(report && !reportCut(report))) {
    const more = notDone.count - (notDone.items?.length ?? 0);
    const listed = [(notDone.items ?? []).join('; '), more > 0 ? `(and ${more} more)` : ''].filter(Boolean).join(' ');
    say(`worker left ${notDone.count} item${notDone.count === 1 ? '' : 's'} not done${listed ? `: ${listed}` : ''}`);
  }
  if (verdict.reasoning?.applied) {
    lines.push(`reasoning: ${verdict.reasoning.applied} (${verdict.reasoning.source}${verdict.reasoning.clamped ? ', clamped' : ''})`);
  }
  if (verdict.answerCheck) {
    lines.push(verdict.answerCheck.ok
      ? `answer: ${JSON.stringify(verdict.answer)}`
      : `answer: failed its schema: ${verdict.answerCheck.errors.join('; ')}`);
  }
  // 0.42: the answer's file:line citations (citations.js).
  const cited = verdict.citations;
  if (cited) {
    lines.push(cited.checked === false
      ? `citations: not checked (${cited.why ?? 'unknown'})`
      : cited.bad?.length
        ? `citations: ${cited.resolved} of ${cited.total} resolved; bad: ${cited.bad.slice(0, 3).map((item) => `${item.cite} (${item.why})`).join('; ')}`
        : `citations: ${cited.resolved} of ${cited.total} resolved`);
  }
  if (verdict.outFile) lines.push(`output: ${verdict.outFile}`);
  if (report) lines.push(...reportLines(report));
  const usage = verdict.usage;
  if (usage) {
    const t = usage.tokens ?? {};
    const minutes = usage.minutes == null ? '? min' : `${usage.minutes} min`;
    lines.push(`usage: ${usage.attempts} attempt${usage.attempts === 1 ? '' : 's'} · ${minutes} · ${t.total ?? '?'} tokens (${usage.tokenSource}) · ${usage.money === 'api unknown' ? 'price at API rates unknown' : usage.money}`);
  } else if (verdict.meta?.usage) {
    // A verdict built elsewhere (a depth refusal carries none).
    lines.push(`cost: ${formatMoneyPair(verdict.meta.usage)}`);
  }
  // Last, so a caller that reads the tail finds the run (QA37 rerun, N2).
  const id = verdict.shortId ?? verdict.runId;
  if (id) lines.push(`run: ${id} · details: bullswarm workflow runs result ${id}`);
  // Worker, provider and check text is printed without control characters or keys.
  return lines.map(terminalText);
}

// JSON with two-space indent, but an array of plain values on one line, so
// an argv or an error list costs one line, not one per item. A short object of
// plain values (a reasoning record) is one line too.
const plain = (item) => item === null || typeof item !== 'object';
function compactJson(value, indent = '') {
  if (Array.isArray(value)) {
    if (value.every(plain)) return JSON.stringify(value);
    const inner = `${indent}  `;
    return `[\n${value.map((item) => `${inner}${compactJson(item, inner)}`).join(',\n')}\n${indent}]`;
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value).filter(([, item]) => item !== undefined);
    if (!entries.length) return '{}';
    if (entries.every(([, item]) => plain(item))) {
      const line = JSON.stringify(Object.fromEntries(entries));
      if (line.length <= 80) return line;
    }
    const inner = `${indent}  `;
    return `{\n${entries.map(([key, item]) => `${inner}${JSON.stringify(key)}: ${compactJson(item, inner)}`).join(',\n')}\n${indent}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** The verdict as --json prints it: the pick carries its display label. */
export function runVerdictJson(verdict, bullswarmDir) {
  const pick = verdict.pick?.pool ? { ...verdict.pick, poolLabel: poolLabel(verdict.pick.pool, bullswarmDir) } : verdict.pick;
  // U+2028 and U+2029 are line breaks to some readers, so no text in a value
  // may bring one: `{` after it would read as a verdict's start.
  return compactJson({ ...verdict, ...(pick ? { pick } : {}) }).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}
