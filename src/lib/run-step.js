// `bullswarm run` flags -> a one-step program v3 (0.37.0, design section 6).
//
// A single run is a one-step workflow: this module reads the run flags, says
// what is wrong with them (a usage error, exit 2), and builds the program and
// the goal document the kernel runs. It never routes and never runs anything.
//
// Deliberate differences from 0.36: the step default `retry: 1` applies to a
// run (`--no-retry` gives one attempt); the step passes by facts only, as
// every v3 step does (a build or chore run must change a file); and there is
// no keep-on-caller, so `--no-caller` is accepted and ignored for one release.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { MAX_TIMEOUT_SEC } from './run-delegate.js';
import { modelFamilyOf } from './route.js';
import { isReasoningLevel, REASONING_DEFAULT, REASONING_LEVELS } from './reasoning.js';
import { DEFAULT_EFFORT_BY_LANE } from '../workflow/action-validator.js';
import { readOnlyWordsHint } from '../workflow/read-only.js';
import { poolPassesRoute } from '../workflow/step-route.js';
import { implicitV3Requirements, normaliseProgramV3, PROGRAM_V3_SCHEMA_VERSION } from '../workflow/program-v3.js';
import { createV2GoalDocument } from '../workflow/v2-state.js';
import { EVIDENCE_MAX_ITEMS, EVIDENCE_MAX_TIMEOUT_SEC } from '../workflow/evidence-runner.js';

export const RUN_STEP_ID = 'task';
export const NO_CALLER_NOTICE = 'bullswarm run: --no-caller is ignored; the calling agent is never a pool of its own run (removed in 0.37.0)';

const LANES = ['analyze', 'build', 'chore'];
const EFFORTS = ['high', 'medium', 'low'];
const LABEL_MAX = 200;

const missing = (value) => value === true;

/** The step label and the run's goal: the task's first line, at most 200 characters. */
export function runStepLabel(taskText) {
  const line = String(taskText).split(/\r?\n/).map((part) => part.replace(/\s+/g, ' ').trim()).find(Boolean) ?? 'task';
  return line.length <= LABEL_MAX ? line : `${line.slice(0, LABEL_MAX - 1).trimEnd()}…`;
}

// A comma-separated list flag: `--avoid-pool grok,codex`.
function listFlag(opts, flag, what) {
  const value = opts[flag];
  if (value === undefined) return { list: null };
  if (missing(value) || typeof value !== 'string') return { error: `--${flag} requires ${what}` };
  const list = [...new Set(value.split(',').map((item) => item.trim()).filter(Boolean))];
  return list.length ? { list } : { error: `--${flag} requires ${what}` };
}

// `--check '<cmd>'` (repeatable, parseArgs collects it) and `--check-timeout`:
// command evidence items on the run's step, in the order given. Returns
// `{ checks }` (null without --check) or `{ error }`. The timeout is checked
// here so its error names the flag; the command length stays the v3 validator's.
function checksFlag(opts) {
  const raw = opts.check;
  const hasTimeout = opts['check-timeout'] !== undefined;
  if (raw === undefined) return hasTimeout ? { error: '--check-timeout needs --check' } : { checks: null };
  const values = Array.isArray(raw) ? raw : [raw];
  if (values.some((value) => typeof value !== 'string' || !value.trim())) return { error: '--check requires a command' };
  if (values.length > EVIDENCE_MAX_ITEMS) return { error: `--check may be given at most ${EVIDENCE_MAX_ITEMS} times (got ${values.length})` };
  let timeoutSec = null;
  if (hasTimeout) {
    timeoutSec = missing(opts['check-timeout']) ? NaN : Number(opts['check-timeout']);
    if (!(Number.isInteger(timeoutSec) && timeoutSec >= 1 && timeoutSec <= EVIDENCE_MAX_TIMEOUT_SEC)) {
      return { error: `--check-timeout must be a whole number of seconds from 1 to ${EVIDENCE_MAX_TIMEOUT_SEC}` };
    }
  }
  return { checks: values.map((cmd) => ({ type: 'command', cmd, ...(timeoutSec == null ? {} : { timeoutSec }) })) };
}

function readSchemaFile(path) {
  let text;
  try { text = readFileSync(resolve(path), 'utf8'); }
  catch (error) { return { error: `cannot read --answer-schema ${path}: ${error.message}`, input: true }; }
  try { return { schema: JSON.parse(text) }; }
  catch (error) { return { error: `--answer-schema ${path} is not valid JSON: ${error.message}`, input: true }; }
}

/**
 * `--avoid-pool` takes a pool id or a pool's display label (`bullswarm pools
 * label`), as `workflow step rerun --avoid` does. A label becomes its pool id
 * (one note each); an id, or a name that is neither, stays as typed, so
 * `unknownAvoidWarnings` still warns about the last kind. A label whose pool
 * is no longer configured still becomes its id (avoiding a missing pool is
 * harmless) with a note saying so; its id is returned in `unconfigured` so the
 * caller can skip the unknown-pool warning for it (one message per name).
 * `labels` maps pool id to label. Returns `{ request, notes, unconfigured }`.
 */
export function resolveAvoidPoolLabels(request, pools, labels) {
  const avoid = request.route?.pools?.avoid;
  if (!avoid?.length) return { request, notes: [], unconfigured: [] };
  const ids = new Set((pools ?? []).map((pool) => pool?.name));
  const idByLabel = new Map(Object.entries(labels ?? {}).map(([poolId, label]) => [label, poolId]));
  const notes = [];
  const unconfigured = [];
  const resolved = [];
  for (const name of avoid) {
    const poolId = ids.has(name) ? null : idByLabel.get(name);
    if (poolId) {
      const configured = ids.has(poolId);
      notes.push(`note: --avoid-pool label "${name}" is pool ${poolId}${configured ? '' : ', which is not configured'}`);
      if (!configured) unconfigured.push(poolId);
      if (!resolved.includes(poolId)) resolved.push(poolId);
    } else if (!resolved.includes(name)) resolved.push(name);
  }
  const route = { ...request.route, pools: { ...request.route.pools, avoid: resolved } };
  return { request: { ...request, route }, notes, unconfigured };
}

function noPoolLeftError(use, avoid) {
  return `--use-pool ${use.join(',')} with --avoid-pool ${avoid.join(',')} leaves no pool to run on`;
}

/**
 * `--use-pool` and `--use-provider` against the configured pools, before
 * anything is launched. A --use-pool name is a pool id or a pool's display
 * label (`bullswarm pools label`), as --avoid-pool takes; a label becomes its
 * id with one note each. A name that is no configured pool, a --use-provider
 * name no pool uses (compared as routing compares, modelFamilyOf), or lists
 * that leave no enabled pool is an error (exit 2). Run after
 * resolveAvoidPoolLabels. Returns `{ request, notes }` or `{ error }`.
 */
export function resolveUseLists(request, pools, labels) {
  const configured = (pools ?? []).map((pool) => pool?.name).filter((name) => typeof name === 'string');
  const ids = new Set(configured);
  const idByLabel = new Map(Object.entries(labels ?? {}).map(([poolId, label]) => [label, poolId]));
  const known = configured.length ? `pools: ${[...configured].sort().join(', ')}` : 'no pool is configured';
  const notes = [];
  let route = request.route;
  const use = route?.pools?.use;
  if (use?.length) {
    const resolved = [];
    for (const name of use) {
      const poolId = ids.has(name) ? name : idByLabel.get(name);
      if (!poolId || !ids.has(poolId)) return { error: `--use-pool ${name} matches no pool or pool label (${known})` };
      if (poolId !== name) notes.push(`note: --use-pool label "${name}" is pool ${poolId}`);
      if (!resolved.includes(poolId)) resolved.push(poolId);
    }
    const avoid = route.pools.avoid ?? [];
    const left = resolved.filter((name) => !avoid.includes(name));
    if (!left.length) return { error: noPoolLeftError(use, avoid) };
    route = { ...route, pools: { ...route.pools, use: left } };
  }
  const providers = [...new Set((pools ?? []).map((pool) => modelFamilyOf(pool)).filter(Boolean))].sort();
  for (const name of route?.providers?.use ?? []) {
    if (providers.includes(name)) continue;
    if (ids.has(name) || idByLabel.has(name)) return { error: `--use-provider takes a provider; "${name}" is a pool: use --use-pool ${name}` };
    return { error: `--use-provider ${name} matches no provider (${providers.length ? `known: ${providers.join(', ')}` : 'no provider is known'})` };
  }
  // As a program's route: the lists together must leave an enabled pool.
  if (route?.pools?.use || route?.providers?.use) {
    const filter = {
      usePools: route.pools?.use ?? null, avoidPools: route.pools?.avoid ?? [],
      useProviders: route.providers?.use ?? null, avoidProviders: route.providers?.avoid ?? [],
    };
    if (!(pools ?? []).some((pool) => pool?.enabled !== false && poolPassesRoute(pool, filter))) {
      return { error: `no enabled pool is left under ${routeFlagsText(route)}` };
    }
  }
  return { request: route === request.route ? request : { ...request, route }, notes };
}

function routeFlagsText(route) {
  return [
    route.pools?.use ? `--use-pool ${route.pools.use.join(',')}` : null,
    route.pools?.avoid?.length ? `--avoid-pool ${route.pools.avoid.join(',')}` : null,
    route.providers?.use ? `--use-provider ${route.providers.use.join(',')}` : null,
    route.providers?.avoid?.length ? `--avoid-provider ${route.providers.avoid.join(',')}` : null,
  ].filter(Boolean).join(' ');
}

/**
 * One warning per --avoid-pool / --avoid-provider name that matches no pool
 * or provider here. The run goes on: a caller may pass one list to several machines.
 * `skipPools` names pools already noted elsewhere (an unconfigured label's id).
 */
export function unknownAvoidWarnings(request, pools, skipPools = []) {
  const names = new Set((pools ?? []).map((pool) => pool?.name));
  const providers = new Set((pools ?? []).map((pool) => modelFamilyOf(pool)));
  const warn = (flag, list, known, what, hint) => (list ?? []).filter((name) => !known.has(name))
    .map((name) => `warning: --${flag} ${name} matches no ${what} (${hint})`);
  // Pool names are what `bullswarm pools` prints; provider families are not
  // printed anywhere, so the warning names the ones this check knows.
  const knownProviders = [...providers].filter(Boolean).sort();
  return [
    ...warn('avoid-pool', request.route?.pools?.avoid, new Set([...names, ...skipPools]), 'pool', 'bullswarm pools lists them'),
    ...warn('avoid-provider', request.route?.providers?.avoid, providers, 'provider',
      knownProviders.length ? `known: ${knownProviders.join(', ')}` : 'no provider is known'),
  ];
}

/**
 * Read `bullswarm run` options (parseArgs output). Returns `{ request }`, or
 * `{ error }` for a usage error, `{ error, input: true }` for a file that cannot be read. `answerSchema` stands in for reading the
 * `--answer-schema` file.
 */
export function runStepRequest(opts, { cwd = process.cwd(), answerSchema } = {}) {
  const lane = opts.lane;
  if (lane === undefined || missing(lane)) return { error: `--lane is required (${LANES.join('|')})` };
  if (!LANES.includes(lane)) return { error: `--lane must be ${LANES.join(', ')} (got "${lane}")` };
  const heartbeatSec = opts.heartbeat == null || missing(opts.heartbeat) ? null : Number(opts.heartbeat);
  if (missing(opts.heartbeat) || (heartbeatSec != null && !(/^\d+(\.\d+)?$/.test(String(opts.heartbeat))
    && heartbeatSec >= 1 && heartbeatSec <= MAX_TIMEOUT_SEC))) {
    return { error: `--heartbeat must be a number of seconds from 1 to ${MAX_TIMEOUT_SEC}` };
  }
  const effort = opts.effort ?? DEFAULT_EFFORT_BY_LANE[lane] ?? 'medium';
  if (!EFFORTS.includes(effort)) return { error: '--effort must be high, medium, or low' };
  if (missing(opts.reasoning)) return { error: 'usage: --reasoning requires a value' };
  if (opts.reasoning != null && !isReasoningLevel(opts.reasoning)) {
    return { error: `--reasoning must be one of ${[...REASONING_LEVELS, REASONING_DEFAULT].join(', ')}` };
  }
  if (missing(opts.model)) return { error: 'usage: --model requires a model id' };
  const timeoutSec = opts.timeout == null ? null : Number(opts.timeout);
  if (missing(opts.timeout)
    || (timeoutSec != null && !(/^\d+(\.\d+)?$/.test(String(opts.timeout)) && timeoutSec >= 1 && timeoutSec <= MAX_TIMEOUT_SEC))) {
    return { error: `--timeout must be a number of seconds from 1 to ${MAX_TIMEOUT_SEC}` };
  }
  if (missing(opts['add-dir'])) return { error: 'usage: --add-dir requires a directory' };

  const taskFile = opts['task-file'];
  if (missing(taskFile) || missing(opts.prompt)
    || (taskFile != null && typeof taskFile !== 'string') || (opts.prompt != null && typeof opts.prompt !== 'string')) {
    return { error: 'usage: --prompt and --task-file require a value' };
  }
  const rest = opts.rest ?? [];
  if (taskFile && opts.prompt != null) return { error: 'usage: choose one of --prompt, --task-file, or trailing task text' };
  if (taskFile && rest.length) return { error: 'usage: choose one of --task-file or trailing task text' };
  if (opts.prompt != null && rest.length) return { error: 'usage: choose one of --prompt or trailing task text' };

  const pools = listFlag(opts, 'avoid-pool', 'a pool name');
  const usePools = listFlag(opts, 'use-pool', 'a pool name');
  const useProviders = listFlag(opts, 'use-provider', 'a provider name');
  const avoidProviders = listFlag(opts, 'avoid-provider', 'a provider name');
  const listError = usePools.error ?? pools.error ?? useProviders.error ?? avoidProviders.error;
  if (listError) return { error: listError };
  // A pool named in both lists is avoided: the route may not hold it twice.
  const useLeft = usePools.list ? usePools.list.filter((name) => !(pools.list ?? []).includes(name)) : null;
  if (useLeft && !useLeft.length) return { error: noPoolLeftError(usePools.list, pools.list) };
  const checks = checksFlag(opts);
  if (checks.error) return { error: checks.error };

  let answer = answerSchema;
  if (answer === undefined && opts['answer-schema'] !== undefined) {
    if (missing(opts['answer-schema'])) return { error: '--answer-schema requires a file (a JSON schema)' };
    const read = readSchemaFile(opts['answer-schema']);
    if (read.error) return { error: read.error, input: true };
    answer = read.schema;
  }

  let taskText;
  if (taskFile) {
    try { taskText = readFileSync(taskFile, 'utf8'); }
    catch (error) { return { error: `cannot read --task-file ${taskFile}: ${error.message}`, input: true }; }
  } else taskText = opts.prompt ?? rest.join(' ');
  if (!taskText.trim()) return { error: 'empty task: pass --task-file, --prompt, or the task as arguments' };

  const route = {};
  if (useLeft || pools.list) {
    route.pools = {
      ...(useLeft ? { use: useLeft } : {}),
      ...(pools.list ? { avoid: pools.list } : {}),
    };
  }
  if (useProviders.list || avoidProviders.list) {
    route.providers = {
      ...(useProviders.list ? { use: useProviders.list } : {}),
      ...(avoidProviders.list ? { avoid: avoidProviders.list } : {}),
    };
  }
  const request = {
    lane, effort, taskText,
    targetDir: resolve(opts['add-dir'] ?? cwd),
    reasoning: opts.reasoning ?? null,
    model: opts.model ?? null,
    retry: opts['no-retry'] === true ? 0 : 1,
    route: Object.keys(route).length ? route : null,
    answer: answer === undefined ? null : answer,
    timeoutSec, heartbeatSec,
    dryRun: opts['dry-run'] === true,
    noCaller: opts['no-caller'] === true,
    // Only with --check, so a run without one is the same request as before.
    ...(checks.checks ? { checks: checks.checks } : {}),
    // 0.42: only with --no-citation-check (an answer quoting others' references).
    ...(opts['no-citation-check'] === true ? { citations: false } : {}),
    // Only with --connected-tools: the worker may start its login's MCP servers.
    ...(opts['connected-tools'] === true ? { connectedTools: true } : {}),
    // Only with --read-only: the worker starts locked (workflow/read-only.js).
    ...(opts['read-only'] === true ? { readOnly: true } : {}),
  };
  // The v3 validator decides what the program may hold (the answer schema's
  // subset, the route lists), with its own wording.
  try { normaliseProgramV3(runStepProgram(request)); }
  catch (error) {
    const issues = Array.isArray(error?.issues) ? error.issues : [error.message];
    return { error: `invalid run: ${issues.join('; ')}` };
  }
  return { request };
}

/**
 * The one stderr line a build run without --check gets before dispatch: it
 * can only finish unproven. Null for analyze and chore, and with --check.
 */
export function runCheckHint(request) {
  if (request.lane !== 'build' || request.checks?.length) return null;
  return "hint: no --check, so this build can only finish unproven; add --check '<command>' (for example your test command) to prove it";
}

/** The stderr line of a run whose task begins with "read-only" without --read-only, or null. */
export function runReadOnlyHint(request, runtime) {
  const hint = readOnlyWordsHint(request.taskText, request, runtime);
  return hint && `hint: the task ${hint}; add --read-only to lock it (no commands, no git)`;
}

/** The one-step v3 program a run request stands for. */
export function runStepProgram(request) {
  const step = {
    id: RUN_STEP_ID,
    label: runStepLabel(request.taskText),
    prompt: request.taskText,
    lane: request.lane,
    effort: request.effort,
    retry: request.retry,
    ...(request.model ? { model: request.model } : {}),
    ...(request.route ? { route: request.route } : {}),
    ...(request.answer != null ? { answer: request.answer } : {}),
    ...(request.citations === false ? { citations: false } : {}),
    ...(request.connectedTools === true ? { connectedTools: true } : {}),
    ...(request.readOnly === true ? { readOnly: true } : {}),
    ...(request.checks?.length ? { evidence: request.checks } : {}),
  };
  return { schemaVersion: PROGRAM_V3_SCHEMA_VERSION, steps: [step] };
}

/** The goal document of a run: program mode, shared workspace, no scout, the caller as planner. */
export function runStepGoal(request) {
  const goal = runStepLabel(request.taskText);
  return createV2GoalDocument({
    goal,
    cwd: request.targetDir,
    requirements: implicitV3Requirements(goal),
    settings: { executionMode: 'program', workspaceMode: 'shared', scout: false, plannerMode: 'caller', concurrency: 1, outOfRounds: 'end' },
    // `--reasoning` is the run-wide level, as in 0.36 (source "run").
    workerRouting: request.reasoning ? { reasoning: request.reasoning } : null,
  });
}
