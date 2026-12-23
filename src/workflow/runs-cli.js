import { invalidStateLine, invalidStateWhere, readInvalidStateMarker } from './invalid-state.js';
import { withV2Cancellation } from './v2-cancellation.js';
// bullswarm workflow runs — instance management.
//
//   bullswarm workflow runs                       # list ongoing (default)
//   bullswarm workflow runs --all                 # list ongoing + historical
//   bullswarm workflow runs --historical          # only historical
//   bullswarm workflow runs --name <workflow>     # filter by workflow name
//   bullswarm workflow runs --all --since 7d      # initiated in the last 7 days
//   bullswarm workflow runs --all --since yesterday --until today
//   bullswarm workflow runs --limit N             # cap result count
//   bullswarm workflow runs show <id>             # dump state + report
//   bullswarm workflow runs delete <id> --yes     # remove the run directory
//
// `<id>` is a shortId (6 chars) or a full runId (`wf-...`). The
// resolver in short-id.js maps both to the run directory.
//
// Legacy (pre-0.27.0 authored-graph) runs are read-only history: they list as
// one row marked `legacy`, `show`/`result` print the short summary their own
// files support (legacyRunSummary), and `delete` still removes the directory.

import { existsSync, lstatSync, realpathSync, rmSync, readFileSync } from 'node:fs';
import { terminalLine, terminalText } from '../lib/terminal-text.js';
import { readJsonSafe } from '../lib/fsjson.js';
import { dirname, join } from 'node:path';
import { listRuns, resolveRunId, isOngoing, isLegacyRunDir, v2RunnerLiveness, readKernelStderrTail, runStartingFacts, startingRunLine } from './short-id.js';
import { BULLSWARM_DIR, legacyRunSummary, legacySummaryLines, workerSteerRefusal } from './cli-run-lookup.js';
import { appendRollupIndex, readRollup, rollupIndexPath, writeLegacyRollup, writeRunRollup } from './rollup.js';
import { readGoalCaller, readGoalProject } from './goal.js';
import { goalColumnText } from './goal-column.js';
import { projectName } from '../lib/project.js';
import { endedOutcomeText, isTerminalWorkflowStatus } from './status.js';
import { deserializeV2ResultEnvelope, formatV2HandbackLines, formatV2ProofLine, summarizeV2Result } from './v2-outcome.js';
import { aggregateAttemptUsage } from './rollup.js';
import { helpText, usageLine } from '../help.js';
import { reportUsageError } from '../lib/json-usage-error.js';
import { flagName, unknownFlagExit } from '../lib/cli-flags.js';
import { poolLabel } from '../lib/pool-labels.js';
import { routeSummary } from './step-route.js';
import { parkedFailures, parkedWaitingFor, waitingDocument, waitingOutcomeLines } from './gates-loops.js';
import { isProgramV3 } from './program-v3.js';
import { failedCheckFacts, failedCheckLines } from './evidence-runner.js';
import { resultAnswerLines } from './answers.js';
import { writeCache } from '../lib/pools-cache.js';
import { formatDeadline, isResetHeld } from './reset-wait.js';

// Run text (goals, reasons, notes) is printed without control characters or keys.
const say = (...parts) => console.log(...parts.map((part) => (typeof part === 'string' ? terminalText(part) : part)));

// A v3 run reports facts per step, so its printed result leaves out the v2
// fields the stored envelope still carries: `verified`, the implicit goal
// requirement and the requirement gaps. result.json on disk is unchanged.
function v3ResultView(envelope) {
  const { verified, gaps, ...rest } = envelope;
  return { ...rest, requirements: envelope.requirements.filter((requirement) => requirement.mandatory) };
}

function jsonOut(obj, opts) {
  if (!(opts.json || opts.summary)) return;
  // Summary is budgeted against compact JSON.stringify; --json alone stays pretty.
  console.log(opts.summary ? JSON.stringify(obj) : JSON.stringify(obj, null, 2));
}
function err(msg, code = 1) { console.error(msg); return code; }

// `show` and `result` of a legacy run print the same bounded summary: what
// its files recorded, with minutes and cost it never measured left unknown.
function showLegacy(resolved, opts) {
  const summary = legacyRunSummary(resolved);
  if (opts.json || opts.summary) jsonOut(summary, opts);
  else say(legacySummaryLines(summary).join('\n'));
  return 0;
}

// A run whose kernel has not written state.json yet: one line saying it is
// starting, or that it stopped before it started (with its kernel log). Never
// the legacy summary. `show` exits 0 while it starts; `result` has no result yet.
function showStarting(resolved, facts, opts, { result = false } = {}) {
  const message = startingRunLine(resolved, facts);
  const kernelStderrTail = facts.alive ? [] : readKernelStderrTail(resolved.runDir);
  if (opts.json || opts.summary) {
    jsonOut({
      runId: resolved.runId, shortId: resolved.shortId ?? null, runDir: resolved.runDir, starting: true,
      status: facts.alive ? 'starting' : 'interrupted', ongoing: facts.alive, pid: facts.pid, message,
      ...(kernelStderrTail.length ? { kernelStderrTail } : {}),
    }, opts);
  } else {
    const lines = [message];
    if (kernelStderrTail.length) lines.push('kernel log:', ...kernelStderrTail.map((line) => `  ${line}`));
    (result ? console.error : console.log)(terminalText(lines.join('\n')));
  }
  return !result && facts.alive ? 0 : 1;
}

// `alias` is the help root the caller actually typed: the top-level `runs`
// shorthand renders its own synopsis rather than the canonical one.
export function cmdRuns(args, { alias = ['workflow', 'runs'], ensureHome } = {}) {
  const opts = parseRunsFlags(args);
  const [sub, idToken, ...rest] = opts._positional;
  const SUBS = ['list', 'show', 'result', 'delete'];
  if (sub && !SUBS.includes(sub)) {
    console.error(runsUsage());
    reportUsageError({ message: `"${alias.join(' ')} ${sub}" is not a subcommand`, usage: usageLine(alias) });
    return 2;
  }
  // Same gate as every other command path, against this subcommand's row of
  // the table: `runs list --bogus` is an error, not a silent no-op.
  const path = [...alias, ...(sub ? [sub] : [])];
  const flagExit = unknownFlagExit(opts._flags, path);
  if (flagExit !== null) return flagExit;
  const typedExit = typedFlagErrors(opts, path);
  if (typedExit !== null) return typedExit;
  if (!sub || sub === 'list') return runsList(opts, { ensureHome });
  if (sub === 'show') return runsShow(idToken, opts, { ensureHome });
  if (sub === 'result') return runsResult(idToken, opts, { ensureHome });
  return runsDelete(idToken, opts, rest, { ensureHome });
}

// Typed inputs are validated at the boundary, before any run directory is
// read: `--limit nope` used to parse to NaN, fail the `opts.limit > 0` test
// in runsList(), and quietly return the unlimited list with exit 0.
function typedFlagErrors(opts, path) {
  const problems = [];
  for (const [flag, raw] of Object.entries(opts._values ?? {})) {
    if (raw === true || raw === undefined || raw === '') {
      problems.push(`--${flag} requires a value`);
      continue;
    }
    if (flag === 'limit') {
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1) {
        problems.push(`--limit must be a positive integer (got "${raw}")`);
      }
    }
  }
  if (!problems.length) return null;
  for (const problem of problems) console.error(`✗ ${problem}`);
  console.error(`usage: ${usageLine(path)}`); reportUsageError({ message: problems.join('\n'), usage: usageLine(path) });
  return 2;
}

export function runsUsage() {
  return helpText(['workflow', 'runs']);
}

function parseRunsFlags(argv) {
  const out = { _positional: [], _flags: [], _values: {} };
  const valueFlags = new Map([
    ['name', 'name'],
    ['limit', 'limit'],
    ['since', 'since'],
    ['started-after', 'since'],
    ['from', 'since'],
    ['until', 'until'],
    ['started-before', 'until'],
    ['to', 'until'],
    ['max-age', 'maxAge'],
  ]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const seen = flagName(a);
    if (seen && !out._flags.includes(seen)) out._flags.push(seen);
    if (a === '--json') out.json = true;
    else if (a === '--summary') out.summary = true;
    else if (a === '--all') out.all = true;
    else if (a === '--historical') out.historical = true;
    else if (a === '--yes' || a === '-y') out.yes = true;
    else if (a === '--force') out.force = true;
    else if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const key = a.slice(2, eq > 0 ? eq : undefined);
      const target = valueFlags.get(key);
      if (target) {
        // A value flag whose next token is another flag (or nothing) got the
        // flag itself as its value before; keep the raw text for the boundary
        // check so the error names what was actually typed.
        const next = eq > 0 ? a.slice(eq + 1) : (flagName(argv[i + 1]) ? undefined : argv[++i]);
        out._values[key] = next;
        out[target] = target === 'limit' ? Number(next) : next;
      } else {
        out[key] = eq > 0 ? a.slice(eq + 1) : true;
      }
    }
    else out._positional.push(a);
  }
  return out;
}

/** What plain `workflow runs --json` prints: the ongoing runs, newest first, no filters. */
export function ongoingRunsDoc() {
  const ongoing = markInvalid(listRuns(BULLSWARM_DIR())).filter((r) => r.ongoing || r.invalid);
  return runsDoc(newestFirst(ongoing), { all: false, historical: false, name: null }, {});
}

// A run with an invalid-state marker is shown as invalid, not ongoing: the
// CLI list and the shared cache (ongoingRunsDoc) read it the same way.
function markInvalid(runs) {
  for (const r of runs) {
    const invalid = r.legacy ? null : readInvalidStateMarker(r.runDir);
    if (invalid) { r.invalid = invalid; r.ongoing = false; }
  }
  return runs;
}

function newestFirst(runs) {
  return runs.sort((a, b) => (runStartedAt(b) ?? '').localeCompare(runStartedAt(a) ?? ''));
}

function runsDoc(filtered, opts, initiatedRange) {
  return {
    ongoing: opts.all || !opts.historical,
    historical: opts.all || opts.historical,
    name: opts.name ?? null,
    initiatedRange: {
      field: 'startedAt',
      sinceInclusive: initiatedRange.sinceMs == null
        ? null
        : new Date(initiatedRange.sinceMs).toISOString(),
      untilExclusive: initiatedRange.untilMs == null
        ? null
        : new Date(initiatedRange.untilMs).toISOString(),
    },
    count: filtered.length,
    runs: filtered.map(summarize),
  };
}

function runsList(opts, { ensureHome } = {}) {
  if (opts.maxAge !== undefined) {
    // bin/bullswarm.js answers `workflow runs --json --max-age <s>` from the
    // shared cache before the CLI loads; anything else with it is refused.
    reportUsageError({ message: '--max-age needs whole seconds (1-3600) with --json and no filter', usage: usageLine(['workflow', 'runs']) });
    return err('--max-age needs whole seconds (1-3600) with --json and no filter: it answers from the shared runs cache', 2);
  }
  let initiatedRange;
  try {
    initiatedRange = resolveInitiatedRange(opts);
  } catch (error) {
    reportUsageError({ message: error.message, usage: usageLine(['workflow', 'runs']) });
    return err(error.message, 2);
  }
  ensureHome?.();
  const all = markInvalid(listRuns(BULLSWARM_DIR()));
  let filtered = all;
  if (opts.name) filtered = filtered.filter((r) => (r.legacy ? legacyRunName(r) : r.state?.intent?.goal) === opts.name);
  // Default scope: ongoing only. `--all` includes historical.
  if (!opts.all && !opts.historical) {
    filtered = filtered.filter((r) => r.ongoing || r.invalid);
  } else if (opts.historical) {
    filtered = filtered.filter((r) => !r.ongoing && !r.invalid);
  }
  if (initiatedRange.sinceMs != null) {
    filtered = filtered.filter((r) => {
      const startedMs = Date.parse(runStartedAt(r) ?? '');
      return Number.isFinite(startedMs) && startedMs >= initiatedRange.sinceMs;
    });
  }
  if (initiatedRange.untilMs != null) {
    filtered = filtered.filter((r) => {
      const startedMs = Date.parse(runStartedAt(r) ?? '');
      return Number.isFinite(startedMs) && startedMs < initiatedRange.untilMs;
    });
  }
  // Newest first.
  newestFirst(filtered);
  if (opts.limit && opts.limit > 0) filtered = filtered.slice(0, opts.limit);

  if (opts.json) {
    const doc = runsDoc(filtered, opts, initiatedRange);
    // The unfiltered ongoing list is the shared answer the mods read.
    const unfiltered = !opts.all && !opts.historical && !opts.name && !opts.limit
      && initiatedRange.sinceMs == null && initiatedRange.untilMs == null;
    if (unfiltered) {
      try { writeCache(BULLSWARM_DIR(), 'runs', doc); } catch { /* the answer still stands */ }
    }
    jsonOut(doc, opts);
    return 0;
  }

  if (filtered.length === 0) {
    if (opts.historical) {
      say('no historical runs');
    } else if (opts.all) {
      say('no runs');
    } else {
      say('no ongoing runs (try --all to see historical)');
    }
    return 0;
  }
  for (const r of filtered) {
    if (r.invalid) {
      say(`✗  ${(r.shortId ?? '------').padEnd(8)} ${r.runId.padEnd(28)} invalid state: ${r.invalid.message} (${invalidStateWhere(r.invalid)})`);
      continue;
    }
    if (r.legacy) {
      // One read-only row: no step or action progress is claimed, because
      // 0.27.0 never reads far enough into a legacy state.json to know it.
      say(
        `○  ${(r.shortId ?? '------').padEnd(8)} ${r.runId.padEnd(28)} ` +
        `${terminalLine(String(legacyRunName(r))).slice(0, 28).padEnd(28)} ${String(r.state?.status ?? 'unknown').padEnd(10)} ` +
        `${humanAge(runStartedAt(r))}  legacy`,
      );
      continue;
    }
    if (r.starting) {
      // No state.json yet: nothing to count, only that it is starting.
      const status = r.starting.alive ? 'starting' : 'interrupted';
      say(`${r.ongoing ? '●' : '○'}  ${'------'.padEnd(8)} ${r.runId.padEnd(28)} ${'(no state.json yet)'.padEnd(28)} ${status.padEnd(10)}`);
      continue;
    }
    // lifecycle.status is what the kernel last wrote; if the kernel is gone
    // that word is stale, so say the run stopped rather than repeat it.
    const durable = r.state.lifecycle?.status;
    const status = !r.ongoing && ['queued', 'planning', 'running', 'ready-to-finalize'].includes(durable)
      ? 'interrupted' : durable ?? (r.ongoing ? 'running' : 'unknown');
    const completed = r.state.actions?.filter((action) => ['succeeded', 'failed', 'blocked', 'cancelled'].includes(action.status)).length ?? 0;
    // Steps a plan revision removed are history, not part of the plan's size.
    const total = r.state.actions?.filter((action) => action.status !== 'removed').length ?? 0;
    say(`${r.ongoing ? '●' : '○'}  ${(r.shortId ?? '------').padEnd(8)} ${r.runId.padEnd(28)} ${terminalLine(goalColumnText(r.state.intent?.goal)).slice(0, 28).padEnd(28)} ${status.padEnd(10)} ${`${completed}/${total}`.padStart(5)} actions  ${humanAge(runStartedAt(r))}`);
  }
  return 0;
}

// The name a legacy run is listed under: whatever workflow name it recorded,
// else its goal, else nothing to say.
function legacyRunName(r) {
  return r.state?.name ?? r.state?.goal ?? '?';
}

// One line per program action showing the routing acceptance resolved, with
// `kind` next to lane/effort whenever the author supplied one. Programs
// written before kinds existed print exactly what they printed before.
export function printV2ProgramRouting(state, now = new Date()) {
  const actions = Array.isArray(state?.program?.actions) ? state.program.actions : [];
  if (!actions.length) return;
  const runtimes = new Map((state.actions ?? []).map((entry) => [entry.id, entry]));
  for (const action of actions) {
    const kind = action.kind ? `  kind ${action.kind}` : '';
    const role = action.role ? `  role ${action.role}` : '';
    const runtime = runtimes.get(action.id);
    // A step the caller accepted reads as such (stage-3 D22), not as a success.
    // One a dry loop skipped ran no worker (0.38.12): it reads skipped, not succeeded.
    const status = runtime?.status === 'succeeded' && runtime.acceptance && !Array.isArray(runtime.acceptance.requirements)
      ? 'accepted' : runtime?.status === 'succeeded' && runtime.skipped ? 'skipped (nothing to fix)' : runtime?.status ?? 'unknown';
    const shown = isResetHeld(runtime) ? `pending (waiting for usage reset until ${formatDeadline(runtime.resetWait.notBefore, now)})` : status;
    const route = routeSummary(action.route);
    say(`  ${String(action.id).padEnd(24)} ${action.lane ?? '?'}/${action.effort ?? '?'}${kind}${role}  ${shown}${route ? `  route ${route}` : ''}`);
  }
}

// Advice recorded when the program was accepted. Advisories never changed the
// outcome; they are shown so the author sees what the launch already said.
function printV2Advisories(state) {
  const advisories = Array.isArray(state?.advisories) ? state.advisories : [];
  if (!advisories.length) return;
  say(`# advisories  ${advisories.length}`);
  for (const advisory of advisories) {
    say(`  advisory: ${advisory.code}${advisory.actionId ? ` ${advisory.actionId}` : ''} — ${advisory.message}`);
  }
}

function runsShow(idToken, opts, { ensureHome } = {}) {
  if (!idToken) { reportUsageError({ message: 'missing run id', usage: usageLine(['workflow', 'runs', 'show']) }); return err(`usage: ${usageLine(['workflow', 'runs', 'show'])}`, 2); }
  ensureHome?.();
  const resolved = resolveRunId(BULLSWARM_DIR(), idToken);
  if (!resolved) return err(`no run found for "${idToken}"`);

  const { runId, runDir } = resolved;
  const statePath = join(runDir, 'state.json');
  const reportPath = join(runDir, 'report.json');
  const starting = runStartingFacts(runDir);
  if (starting) return showStarting(resolved, starting, opts);
  if (isLegacyRunDir(runDir)) return showLegacy(resolved, opts);
  // A marker left by a verb or kernel that found the state invalid. Nothing
  // here validates: without a marker this behaves as before.
  const invalid = readInvalidStateMarker(runDir);
  if (invalid) {
    if (opts.json) jsonOut({ runId, shortId: resolved.shortId, runDir, ongoing: false, invalidState: invalid }, opts);
    else {
      say(`# run  ${runId}  (${resolved.shortId ?? 'no shortId'})`);
      say(`# dir  ${runDir}`);
      say('# status  invalid state  (not ongoing)');
      say(`# ${invalid.message} (${invalidStateWhere(invalid)})`);
      say('# nothing can drive this run; its state is not repaired here');
    }
    return 0;
  }
  const state = withV2Cancellation(readJsonSafe(statePath), runDir);
  const report = readJsonSafe(reportPath);
  const ongoing = isOngoing(runDir, state);
  const liveness = v2RunnerLiveness(state, { runDir });
  const kernelStderrTail = !liveness.alive ? readKernelStderrTail(runDir) : [];

  // Who launched it (caller.json); null for a run started before callers were recorded.
  const caller = readGoalCaller(runDir);

  if (opts.json) {
    jsonOut({ runId, shortId: resolved.shortId, runDir, ongoing, caller, state, report, ...(kernelStderrTail.length ? { kernelStderrTail } : {}) }, opts);
    return 0;
  }
  say(`# run  ${runId}  (${resolved.shortId ?? 'no shortId'})`);
  say(`# dir  ${runDir}`);
  say(`# goal  ${state.intent?.goal ?? '?'}`);
  if (caller) say(`# caller  pane ${caller.herdrPane ?? '—'} · session ${caller.claudeSession ?? '—'} · cwd ${caller.cwd ?? '—'}`);
  // A run whose kernel died still says "running" on disk. Report what is
  // true: it stopped, why, and how to continue it.
  const terminal = ['completed', 'partial', 'cancelled', 'failed'].includes(state.lifecycle?.status);
  const stopped = !terminal && liveness.checked && !liveness.alive;
  say(`# status  ${stopped ? 'interrupted' : state.lifecycle?.status ?? 'unknown'}  ${ongoing ? '(ongoing)' : terminal ? '(terminal)' : '(stopped)'}`);
  if (stopped) say(`# kernel  ${liveness.reason}; continue with bullswarm workflow resume ${resolved.shortId ?? runId}`);
  // A v3 run parked at a gate or loop (gates-loops.js).
  for (const line of waitingOutcomeLines(resolved.shortId ?? runId, parkedWaitingFor(state) ?? [], parkedFailures(state)).slice(1)) say(`# ${line}`);
  say(`# started  ${state.lifecycle?.startedAt ?? '?'}`);
  say(`# finished ${state.lifecycle?.finishedAt ?? '—'}`);
  // A v3 run has only its implicit requirement: it reports steps, never requirements.
  if (!isProgramV3(state?.program)) say(`# requirements  ${Object.values(state.ledger?.requirements ?? {}).filter((requirement) => requirement.status === 'passed').length}/${Object.keys(state.ledger?.requirements ?? {}).length} passed`);
  const skippedSteps = (state.actions ?? []).filter((action) => action.status === 'succeeded' && action.skipped && !(action.acceptance && !Array.isArray(action.acceptance.requirements)));
  say(`# actions  ${state.actions?.filter((action) => action.status === 'succeeded').length ?? 0}/${state.actions?.filter((action) => action.status !== 'removed').length ?? 0} succeeded${skippedSteps.length ? ` (${skippedSteps.length} skipped, nothing to fix: ${skippedSteps.map((action) => action.id).join(', ')})` : ''}`);
  printV2ProgramRouting(state);
  // One line per attempt, so the pool, model and the reasoning level it
  // actually ran at are visible in text mode too — --json already carries
  // the whole record. Older runs have no reasoning and print none.
  const attempts = Array.isArray(state.attempts) ? state.attempts : [];
  if (attempts.length) {
    say(`# attempts  ${attempts.length}`);
    for (const attempt of attempts) {
      const applied = attempt.reasoning?.applied;
      const reasoning = applied
        ? `  reasoning ${applied} (${attempt.reasoning.source ?? 'unknown'}${attempt.reasoning.clamped ? ', clamped' : ''})`
        : '';
      // D8: a read-only attempt says how its worker was started.
      const locked = attempt.readOnly?.text ? `  ${attempt.readOnly.text}` : '';
      say(`  ${attempt.actionId ?? '?'} #${attempt.ordinal ?? '?'}  ${attempt.status ?? '?'}  ${attempt.pool ? poolLabel(attempt.pool, BULLSWARM_DIR()) : '—'}  ${attempt.model ?? 'connector model'}${reasoning}${locked}${attemptBytesText(attempt.bytes)}`);
    }
  }
  printV2Advisories(state);
  if (kernelStderrTail.length) {
    say('kernel log:');
    for (const line of kernelStderrTail) say(`  ${line}`);
  }
  return 0;
}

function formatBytes(value) {
  if (!Number.isFinite(value) || value < 0) return '—';
  if (value < 1024) return `${value}B`;
  const units = ['K', 'M', 'G'];
  let scaled = value;
  let unit = 'B';
  for (const next of units) {
    scaled /= 1024;
    unit = next;
    if (scaled < 1024 || next === units.at(-1)) break;
  }
  return `${scaled.toFixed(1).replace(/\.0$/, '')}${unit}`;
}

function attemptBytesText(bytes) {
  if (!bytes || typeof bytes !== 'object') return '';
  const values = [bytes.taskFile, bytes.dependencyInputs, bytes.output];
  if (!values.some((value) => Number.isFinite(value) && value >= 0)) return '';
  return `  in ${formatBytes(bytes.taskFile)}/${formatBytes(bytes.dependencyInputs)} out ${formatBytes(bytes.output)}`;
}

function runsResult(idToken, opts, { ensureHome } = {}) {
  if (!idToken) { reportUsageError({ message: 'missing run id', usage: usageLine(['workflow', 'runs', 'result']) }); return err(`usage: ${usageLine(['workflow', 'runs', 'result'])}`, 2); }
  ensureHome?.();
  const resolved = resolveRunId(BULLSWARM_DIR(), idToken);
  if (!resolved) return err(`no run found for "${idToken}"`);

  const { runId, runDir } = resolved;
  const starting = runStartingFacts(runDir);
  if (starting) return showStarting(resolved, starting, opts, { result: true });
  if (isLegacyRunDir(runDir)) return showLegacy(resolved, opts);
  const invalid = readInvalidStateMarker(runDir);
  if (invalid) return err(invalidStateLine(resolved.shortId ?? runId, invalid));
  const state = withV2Cancellation(readJsonSafe(join(runDir, 'state.json')), runDir);
  const ongoing = isOngoing(runDir, state);
  const liveness = v2RunnerLiveness(state, { runDir });
  const kernelStderrTail = !liveness.alive ? readKernelStderrTail(runDir) : [];
  const stablePath = join(runDir, 'result.json');
  if (!existsSync(stablePath)) {
    if ((opts.json || opts.summary) && kernelStderrTail.length) {
      jsonOut({ runId, shortId: resolved.shortId, status: 'interrupted', reason: liveness.reason, kernelStderrTail }, opts);
      return 1;
    }
    // A v3 run parked at a gate or loop has no result yet (gates-loops.js).
    const waitingFor = parkedWaitingFor(state);
    if (waitingFor) {
      const failed = parkedFailures(state);
      if (opts.json || opts.summary) jsonOut(waitingDocument({ runId, shortId: resolved.shortId, waitingFor, failed }), opts);
      else say(waitingOutcomeLines(resolved.shortId ?? runId, waitingFor, failed).join('\n'));
      return 0;
    }
    if (state.planner?.awaiting) {
      const token = resolved.shortId ?? runId;
      return err(`workflow ${token} was left waiting for its caller planner by an older version (${state.planner.awaiting.boundary} boundary); bullswarm workflow resume ${token} finishes it and hands back what is left, or bullswarm workflow plan submit ${token} --program <file.json> answers it`);
    }
    return err(ongoing ? `workflow ${resolved.shortId ?? runId} is still running; watch it with bullswarm workflow watch ${resolved.shortId ?? runId}` : `V2 result is unavailable for ${resolved.shortId ?? runId}`);
  }
  let stable;
  try { stable = deserializeV2ResultEnvelope(readFileSync(stablePath, 'utf8')); }
  catch (error) { return err(`V2 result is invalid for ${resolved.shortId ?? runId}: ${error.message}`); }
  if (stable.runId !== runId || stable.shortId !== state.shortId || stable.intentId !== state.intentId) {
    return err(`V2 result does not match durable state for ${resolved.shortId ?? runId}`);
  }
  // Old durable envelopes predate cost rollups. Keep them byte-identical on
  // disk, but expose the same totals current envelopes carry when read.
  const historicalAttempts = [
    ...(state?.preflight?.scout?.attempts ?? []),
    ...(state?.planner?.attempts ?? []),
    ...(state?.attempts ?? []),
  ];
  if (stable.usage?.totals === undefined && historicalAttempts.length) {
    stable = {
      ...stable,
      usage: { ...stable.usage, totals: aggregateAttemptUsage(historicalAttempts) },
    };
  }
  if (opts.summary) {
    jsonOut(summarizeV2Result(stable, state, { runDir }), { ...opts, json: true });
    return 0;
  }
  if (opts.json) {
    const shown = isProgramV3(state?.program) ? v3ResultView(stable) : stable;
    jsonOut(kernelStderrTail.length ? { ...shown, kernelStderrTail } : shown, opts);
    return 0;
  }
  say(`# workflow result  ${stable.runId}  (${stable.shortId ?? 'no shortId'})`);
  // Only a completed run has its result ready; a partial one says how much is unfinished.
  const outcomeText = endedOutcomeText(stable.status, state);
  say(`# status  ${stable.status}${outcomeText ? `  ${outcomeText}` : ''}`);
  const v3 = isProgramV3(state?.program);
  if (!v3) say(`# verified  ${stable.verified ? 'yes' : 'no'}`);
  say(`# outcome  ${stable.reason}`);
  const summary = summarizeV2Result(stable, state, { runDir });
  const proofLine = formatV2ProofLine(summary);
  if (proofLine) say(`# proof  ${proofLine.replace(/^proof: /, '')}`);
  if (!v3) say(`# requirements  ${stable.requirements.filter((requirement) => requirement.status === 'passed').length}/${stable.requirements.length} passed`);
  // A v3 run reports facts per step, not requirements: its steps' answers instead of gaps.
  if (!v3 && stable.gaps?.summary) say(`# gaps  ${stable.gaps.summary}`);
  if (v3) for (const line of resultAnswerLines(stable.actions, resolved.shortId ?? runId)) say(line);
  if (v3) for (const action of stable.actions ?? []) if (action.readOnly) say(`# ${action.readOnly}  (step ${action.id})`);
  if (stable.status !== 'completed') for (const line of failedCheckLines(runFailedChecks(state))) say(line);
  for (const line of formatV2HandbackLines(summary)) say(line);
  // The stable envelope records outcomes, not routing. The durable state
  // next to it holds the accepted program, so the routing each action ran
  // on — including its `kind` — is reported from there.
  if (Array.isArray(state?.program?.actions) && state.program.actions.length) {
    const removed = new Set((state.actions ?? []).filter((action) => action.status === 'removed').map((action) => action.id));
    say(`# actions  ${state.program.actions.filter((action) => !removed.has(action.id)).length}`);
    printV2ProgramRouting(state);
  }
  printV2Advisories(state);
  return stable.status === 'completed' ? 0 : 1;
}

// Each failed step's checks, from its last attempt; at most three in all.
function runFailedChecks(state) {
  return (state?.actions ?? []).filter((action) => action.status === 'failed' && action.lastFailure?.kind === 'failed-evidence')
    .flatMap((action) => failedCheckFacts((state.attempts ?? []).findLast((attempt) => attempt.actionId === action.id)?.evidenceResults) ?? [])
    .slice(0, 3);
}

function runsDelete(idToken, opts, rest, { ensureHome } = {}) {
  if (!idToken) { reportUsageError({ message: 'missing run id', usage: usageLine(['workflow', 'runs', 'delete']) }); return err(`usage: ${usageLine(['workflow', 'runs', 'delete'])}`, 2); }
  if (!opts.yes) return err(`refusing to delete run "${idToken}" without --yes`, 2);
  ensureHome?.();
  const resolved = resolveRunId(BULLSWARM_DIR(), idToken);
  if (!resolved) return err(`no run found for "${idToken}"`);
  // Inside a worker, --force does not help: it deletes only a run it started.
  const notOwn = workerSteerRefusal(resolved, opts, 'runs delete');
  if (notOwn !== null) return notOwn;

  const { runId, runDir, shortId } = resolved;
  // Refuse to delete an ongoing run without --force. Half-finished
  // runs are usually a debugging target, not garbage.
  const statePath = join(runDir, 'state.json');
  // Delete guard: an unreadable (mid-write) state means the run may be live —
  // treat it as ongoing rather than deleting a live run; --force still wins.
  let state = null;
  let stateUnreadable = false;
  if (existsSync(statePath)) {
    state = readJsonSafe(statePath, undefined);
    if (state === undefined) { state = null; stateUnreadable = true; }
  }
  const ongoing = stateUnreadable ? true : isOngoing(runDir, state);
  if (ongoing && !opts.force) {
    return err(
      `refusing to delete ongoing run "${runId}" (shortId ${shortId ?? '?'}); ` +
      `pass --force to delete anyway`,
    );
  }
  rmSync(runDir, { recursive: true, force: true });
  const goalDir = runGoalDir(BULLSWARM_DIR(), runId);
  if (goalDir) rmSync(goalDir, { recursive: true, force: true });
  if (opts.json) jsonOut({ ok: true, runId, shortId, runDir, deleted: true }, opts);
  else {
    say(`✓ deleted run ${runId} (${shortId ?? 'no shortId'})${goalDir ? ' and its goal folder' : ''}`);
    say('  kept     its counts in the history and the decision log');
  }
  return 0;
}

/**
 * goals/<runId> of a run (its goal text and result copy), or null. Only a
 * real folder, not a link, whose parent is the home's own goals folder.
 */
export function runGoalDir(home, runId) {
  if (typeof runId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(runId) || runId.includes('..')) return null;
  const goalsRoot = join(home, 'goals');
  const target = join(goalsRoot, runId);
  try {
    if (lstatSync(goalsRoot).isSymbolicLink()) return null;
    const stat = lstatSync(target);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
    if (realpathSync(dirname(target)) !== realpathSync(goalsRoot)) return null;
    return target;
  } catch {
    return null;
  }
}

// bullswarm workflow reindex — backfill the rollup history index.
//
// Every finished run written from 0.33.0 on records its own rollup at finish.
// Runs that finished before that, and any run whose rollup write failed, are
// backfilled here. This is the one place `listRuns` is still the right tool:
// it runs once, by hand, not on the dashboard's 1 s refresh.
//
// Legacy pre-0.27.0 runs have no V2 state.json, so they get the minimal record
// `writeLegacyRollup` builds from the files they do hold — identity, the times
// those files prove, the status word, `legacy: true`, no cost and no pool
// minutes. History is a timeline of every workflow, so all of them join the
// index. A legacy directory nothing can be read from still records nothing and
// raises nothing.
export function cmdReindex(args = [], { bullswarmDir = BULLSWARM_DIR(), silent = false, ensureHome } = {}) {
  const opts = { json: false, force: false };
  for (const arg of args) {
    if (arg === '--json') opts.json = true;
    else if (arg === '--force') opts.force = true;
    else if (arg.startsWith('-')) {
      console.error(`✗ unknown flag ${flagName(arg) ? `--${flagName(arg)}` : arg} for workflow reindex`);
      reportUsageError({ message: `unknown flag ${flagName(arg) ? `--${flagName(arg)}` : arg} for workflow reindex`, usage: usageLine(['workflow', 'reindex']) });
      return 2;
    }
  }
  ensureHome?.();
  const counts = { scanned: 0, written: 0, skipped: 0, legacy: 0, unfinished: 0, present: 0, failed: 0 };
  const failures = [];
  // One git resolution per working directory, not per run: 293 run
  // directories share a handful of checkouts.
  const projectCache = new Map();
  const projectFor = (runDir, cwd) => {
    const recorded = readGoalProject(runDir);
    if (recorded) return recorded.name;
    if (!cwd) return null;
    if (!projectCache.has(cwd)) projectCache.set(cwd, projectName(cwd));
    return projectCache.get(cwd);
  };

  for (const run of listRuns(bullswarmDir)) {
    counts.scanned += 1;
    // A run still starting (or that stopped before state.json) is not history
    // to index, and never a legacy record.
    if (run.starting) {
      counts.unfinished += 1;
      counts.skipped += 1;
      continue;
    }
    const legacy = Boolean(run.legacy) || !run.state || run.state.schemaVersion !== 'bullswarm.workflow.state.v2';
    if (legacy) counts.legacy += 1;
    if (!legacy) {
      // "Finished" is `lifecycle.finishedAt`, not a status word. A run that
      // stamped a finish time finished, and a status the kernel calls terminal
      // (v2-runtime.js TERMINAL, which the shared set now matches) is the
      // kernel saying so: partial runs never get skipped for lacking a time.
      const status = run.state.lifecycle?.status ?? null;
      const finished = Boolean(run.state.lifecycle?.finishedAt) || isTerminalWorkflowStatus(status);
      if (run.ongoing || !finished) {
        counts.unfinished += 1;
        counts.skipped += 1;
        continue;
      }
    }
    const existing = readRollup(run.runDir);
    if (existing && !opts.force) {
      // The record is already written; make sure the index carries it too,
      // which is what repairs an index deleted out from under the runs.
      try {
        const indexed = appendRollupIndex(bullswarmDir, existing);
        if (indexed.appended) counts.written += 1;
        else { counts.present += 1; counts.skipped += 1; }
      } catch (error) {
        counts.failed += 1;
        counts.skipped += 1;
        failures.push({ runId: run.runId, error: error.message });
      }
      continue;
    }
    try {
      if (legacy) {
        // No V2 state to read: the record comes from the run's own report.json
        // and state.json, or from the directory's file times when those say
        // nothing. Never from the clock, so a second reindex writes no new line.
        writeLegacyRollup(run.runDir, {
          runId: run.runId, shortId: run.shortId, project: projectFor(run.runDir, null),
        });
      } else {
        // A run finished before result.json existed, or whose envelope is
        // gone, still has a durable state: its rollup is built from that alone.
        const result = readJsonSafe(join(run.runDir, 'result.json'), null);
        writeRunRollup(run.runDir, run.state, result, { project: projectFor(run.runDir, run.state.intent?.cwd ?? null) });
      }
      counts.written += 1;
    } catch (error) {
      counts.failed += 1;
      counts.skipped += 1;
      failures.push({ runId: run.runId, error: error.message });
    }
  }

  const indexPath = rollupIndexPath(bullswarmDir);
  if (opts.json && !silent) {
    jsonOut({ ok: counts.failed === 0, indexPath, ...counts, failures }, { json: true });
  } else if (!silent) {
    say(
      `✓ reindex: wrote ${counts.written}, skipped ${counts.skipped} `
      + `(${counts.legacy} legacy, ${counts.unfinished} unfinished, ${counts.present} already indexed`
      + `${counts.failed ? `, ${counts.failed} failed` : ''}) of ${counts.scanned} run directories → ${indexPath}`,
    );
    for (const failure of failures) console.error(`✗ ${failure.runId}: ${failure.error}`);
  }
  return counts.failed ? 1 : 0;
}

function summarize(r) {
  if (r.invalid) return {
    runId: r.runId, shortId: r.shortId, legacy: false, workflow: 'autonomous-v2', goal: null,
    status: 'invalid state', ongoing: false, invalidState: r.invalid,
  };
  if (r.legacy) return {
    runId: r.runId, shortId: r.shortId, legacy: true, dir: r.runDir,
    workflow: r.state?.name ?? null, goal: r.state?.goal ?? null,
    status: r.state?.status ?? null, startedAt: r.state?.startedAt ?? null,
    finishedAt: r.state?.finishedAt ?? null, ongoing: false,
  };
  if (r.starting) return {
    runId: r.runId, shortId: null, legacy: false, starting: true, workflow: 'autonomous-v2', goal: null,
    status: r.starting.alive ? 'starting' : 'interrupted', startedAt: null, finishedAt: null,
    ongoing: r.ongoing, actionsSucceeded: 0, actionsTotal: 0,
  };
  return {
    runId: r.runId, shortId: r.shortId, legacy: false, workflow: 'autonomous-v2', goal: r.state.intent?.goal ?? null,
    status: r.state.lifecycle?.status ?? null, startedAt: runStartedAt(r), finishedAt: r.state.lifecycle?.finishedAt ?? null,
    ongoing: r.ongoing, actionsSucceeded: r.state.actions?.filter((action) => action.status === 'succeeded').length ?? 0,
    actionsTotal: r.state.actions?.filter((action) => action.status !== 'removed').length ?? 0,
    // A v3 run parked at a gate or loop lists what it waits at (none: no key).
    ...(parkedWaitingFor(r.state) ? { waitingFor: parkedWaitingFor(r.state) } : {}),
  };
}

function runStartedAt(run) {
  return run.state?.lifecycle?.startedAt ?? run.state?.startedAt ?? run.report?.startedAt ?? null;
}

function resolveInitiatedRange(opts, nowMs = Date.now()) {
  const sinceMs = opts.since == null ? null : parseTimeBound(opts.since, nowMs, '--since');
  const untilMs = opts.until == null ? null : parseTimeBound(opts.until, nowMs, '--until');
  if (sinceMs != null && untilMs != null && sinceMs >= untilMs) {
    throw new Error('initiated-time range is empty: --since must be earlier than --until');
  }
  return { sinceMs, untilMs };
}

function parseTimeBound(value, nowMs, flag) {
  const raw = String(value ?? '').trim();
  if (!raw) throw new Error(`${flag} requires a time value`);
  const normalized = raw.toLowerCase();

  if (normalized === 'now') return nowMs;
  if (['yesterday', 'today', 'tomorrow'].includes(normalized)) {
    const date = new Date(nowMs);
    date.setHours(0, 0, 0, 0);
    if (normalized === 'yesterday') date.setDate(date.getDate() - 1);
    if (normalized === 'tomorrow') date.setDate(date.getDate() + 1);
    return date.getTime();
  }

  const duration = normalized.match(/^(\d+(?:\.\d+)?)(m|h|d|w)$/);
  if (duration) {
    const unitMs = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 }[duration[2]];
    return nowMs - Number(duration[1]) * unitMs;
  }

  const localDate = normalized.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (localDate) {
    const [, year, month, day] = localDate;
    const date = new Date(Number(year), Number(month) - 1, Number(day));
    if (date.getFullYear() !== Number(year)
      || date.getMonth() !== Number(month) - 1
      || date.getDate() !== Number(day)) {
      throw new Error(`${flag} has an invalid calendar date: "${raw}"`);
    }
    return date.getTime();
  }

  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) {
    throw new Error(`${flag} has an invalid time: "${raw}"`);
  }
  return parsed;
}

function humanAge(iso) {
  if (!iso) return '—';
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}
