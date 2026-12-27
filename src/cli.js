// bullswarm CLI — verbs: setup (wizard), run, health, pools.

import { checksCannotRun } from './workflow/check-can-run.js';
import { activeHold, holdText, reserveOf, reserveReached } from './lib/pool-limits.js';
import { disabledSinceText } from './lib/pool-toggle.js';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { expiringSoonView, fiveHourElapsedPct, formatResetsIn } from './lib/route.js';
import { loadState, readDecisionLog, readLeanDecisionLog, assertDepthAllowed } from './lib/state.js';
import { buildPoolsLive, loadConnectors } from './lib/config.js';
import { getAllMeterReadings } from './meters/registry.js';
import { LAPSED_KEY_ERROR, guessedRefusalWindow, refusalResetKnown, usedPctOf, windowSpent } from './meters/framework.js';
import { judgeContent } from './lib/verify.js';
import { poolsWithoutEnvValues, readCache, writeCache, writePoolsCache } from './lib/pools-cache.js';
import { getVersion } from './lib/version.js';
import { runUpdate } from './lib/update.js';
import { cmdWorkflow } from './workflow/cli.js';
import { cmdStrategy, maybeRefreshStrategy } from './strategy-cli.js';
import { cmdIntegrate, installIntegration } from './integrate.js';
import { cmdProvider } from './provider-cli.js';
import { helpForArgs, usageLine } from './help.js';
import { flagNames, unknownFlagExit } from './lib/cli-flags.js';
import { UsageFault, reportUsageError } from './lib/json-usage-error.js';
import { describeAssignment, listAssignments } from './lib/assignments.js';
import { attachForecast } from './lib/forecast.js';
import {
  clearPoolLabel, loadPoolLabels, poolLabel, poolLabelEntries, resolvePoolId, setPoolLabel, withPoolLabels,
} from './lib/pool-labels.js';
import { hidePool, loadHiddenPools, unhidePool } from './lib/pool-display.js';
import { NO_CALLER_NOTICE, runCheckHint, runReadOnlyHint, runStepProgram, resolveAvoidPoolLabels, resolveUseLists, runStepRequest, unknownAvoidWarnings } from './lib/run-step.js';
import { normaliseProgramV3 } from './workflow/program-v3.js';
import { authHoldActive, meterSignInDead, meterSignInText } from './workflow/dispatch-pools.js';
import { signedInAgain } from './lib/auth-hold.js';
import { previewStepPick } from './workflow/pick-preview.js';
import { REFUSED_EXIT, refusedAtDoor } from './workflow/door.js';
import { runOneStep } from './workflow/run-one-step.js';
import { runVerdictJson, runVerdictLines, workerReport } from './workflow/run-verdict.js';
import { poolLanesText } from './lib/pool-lanes.js';
import { callerIdentity } from './lib/caller.js';
import { applyCallerFlag, noWaitRefusal } from './lib/caps.js';
import { coolActive, coolText } from './lib/throttle-cool.js';
import { errorHoldActive, errorHoldText } from './lib/error-hold.js';

// The lanes column of `bullswarm pools`, marked when strategy set-lanes chose it.
export { poolLanesText };
import { formatPlace, placeCaller } from './lib/place.js';
import { makeOwnerOnlyDir } from './lib/private-dir.js';

export function getBullswarmDir() {
  const h = process.env.BULLSWARM_HOME?.trim();
  return h && h.length ? h : join(homedir(), '.bullswarm');
}

const BOOLEAN_FLAGS = new Set([
  'overview',
  'json', 'force', 'no-caller', 'no-retry', 'no-citation-check', 'connected-tools', 'read-only', 'yes', 'setup', 'strategy', 'integrate', 'dry-run',
  'wizard', 'check', 'allow-pinned', 'no-wait',
]);

// `lists` names flags that take a value and may repeat (`run --check`): each
// occurrence is collected in order into an array, a missing value as `true`.
// Every other flag keeps its last value, as before.
export function parseArgs(argv, { lists = [] } = {}) {
  const args = {};
  const rest = [];
  const listed = new Set(lists);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const eq = argv[i].indexOf('=');
      const key = argv[i].slice(2, eq > 0 ? eq : undefined);
      if (listed.has(key)) {
        let value = true;
        if (eq > 0) value = argv[i].slice(eq + 1);
        else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) value = argv[++i];
        (args[key] ??= []).push(value);
      } else if (BOOLEAN_FLAGS.has(key)) args[key] = true;
      else if (eq > 0) args[key] = argv[i].slice(eq + 1);
      else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) args[key] = argv[++i];
      else args[key] = true;
    } else rest.push(argv[i]);
  }
  // `_flags` is what the caller literally typed, in order: the unknown-flag
  // gate needs the raw names, not the normalized `args` keys (which lose the
  // difference between an unknown flag and a value that happens to collide).
  return { ...args, rest, _flags: flagNames(argv) };
}

// --- pools ----------------------------------------------------------------

/** Why a meter could not be read, in words where its code says little. */
function meterErrorWords(code) {
  return code === LAPSED_KEY_ERROR ? 'access key lapsed, renewed on next use' : code;
}

/** The bracketed meter source shown by `bullswarm pools`. */
export function meterSourceLabel(pool, nowMs = Date.now()) {
  const source = pool?.meterSource ?? 'none';
  if (source === 'quota-refusal' || pool?.quotaRefusal) {
    const refusedAt = Date.parse(
      pool?.quotaRefusedAt
        ?? pool?.quotaRefusal?.refusedAt
        ?? pool?.quotaRefusal?.refused_at
        ?? '',
    );
    const ageMs = Number.isFinite(refusedAt) ? Math.max(0, nowMs - refusedAt) : null;
    let age = 'recently';
    if (ageMs != null) {
      const minutes = Math.floor(ageMs / 60_000);
      if (minutes < 1) age = 'just now';
      else if (minutes < 60) age = `${minutes}m ago`;
      else {
        const hours = Math.floor(minutes / 60);
        age = hours < 24 ? `${hours}h ago` : `${Math.floor(hours / 24)}d ago`;
      }
    }
    // A marker whose reset was guessed keeps no pool out (framework.js).
    return refusalResetKnown(pool?.quotaRefusal ?? pool?.meterSnapshot?.quota_refusal)
      ? `blocked · refused ${age}`
      : `refused ${age} · reset unknown`;
  }
  if (source === 'stale' && pool?.meterError) {
    const holdUntil = Number(pool.meterHoldUntil);
    const remainingMs = holdUntil - nowMs;
    // Waiting does not renew a lapsed key, so it names no retry time.
    const retry = pool.meterError !== LAPSED_KEY_ERROR && Number.isFinite(remainingMs) && remainingMs > 0
      ? `, retry in ${remainingMs < 60_000
        ? `${Math.ceil(remainingMs / 1000)}s`
        : `${Math.ceil(remainingMs / 60_000)}m`}`
      : '';
    const readMs = nowMs - Date.parse(pool.meterCapturedAt ?? '');
    const minutes = Number.isFinite(readMs) ? Math.max(0, Math.floor(readMs / 60_000)) : null;
    const read = minutes == null ? '' : `read ${minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`} ago · `;
    return `stale · ${read}${meterErrorWords(pool.meterError)}${retry}`;
  }
  const resetTag = pool?.resetSource === 'declared' ? ' declared-reset' : '';
  return `${source}${resetTag}`;
}

// The reading from which a window that does not pace a pool is shown on its
// `pools` line: it gates the pool at 100% (windowSpent) but its used% is
// printed nowhere else.
const OFF_PACE_SHOWN_PCT = 90;

/** ` weekly=98.4%` (a reading under 100 never shows as 100) for the window that does not pace the pool, once near its limit and before its reset; else ''. */
function offPaceNearText(p, nowMs) {
  const pacing = p.pacingWindow === 'monthly' ? 'monthly' : p.pacingWindow === 'weekly' ? 'weekly' : null;
  if (!pacing) return '';
  const [key, window] = pacing === 'monthly' ? ['seven_day', 'weekly'] : ['monthly', 'monthly'];
  const reading = p.meterSnapshot?.[key];
  // A refusal marker whose reset was guessed is not a reading (windowSpent ignores it too).
  if (guessedRefusalWindow(reading)) return '';
  // A reading whose window has reset since says nothing about the new window.
  const resetMs = Date.parse(reading?.resets_at ?? '');
  if (Number.isFinite(resetMs) && resetMs <= nowMs) return '';
  const used = usedPctOf(reading?.utilization);
  return used != null && used >= OFF_PACE_SHOWN_PCT ? ` ${window}=${used < 100 ? Math.min(99.9, Math.round(used * 10) / 10) : Math.round(used * 10) / 10}%` : '';
}

/**
 * A pool's status word: `disabled` (with since, by and why when recorded),
 * `not ready` for a dead sign-in or a weekly/monthly window at its limit,
 * `cooling`, a hold or a reserve, else `ready` with the 5-hour flags and an
 * off-pacing window near its limit.
 */
export function poolStatusText(p, nowMs = Date.now()) {
  // Who disabled it, when and why, when a toggle was recorded (pool-toggle.js).
  if (!p.enabled) return `disabled${disabledSinceText(p.toggle)}`;
  // A dead sign-in seen by the latest meter read: not pickable, whatever the
  // cached numbers say (dispatch-pools.js meterSignInDead).
  if (meterSignInDead(p, nowMs)) return `not ready · ${meterSignInText(p, nowMs)}`;
  // Provider errors in a row or a refused login (error-hold.js) keep pins out
  // too, unlike a cool-off; the operator's own hold is shown before it.
  const hold = activeHold(p, nowMs);
  if (!hold && errorHoldActive(p, nowMs)) return `held · ${errorHoldText(p.errorHold, nowMs)}`;
  // A rate limit cooling the pool (throttle-cool.js): left out of picks until it ends.
  if (coolActive(p, nowMs)) return `cooling · ${coolText(p.throttleCool, nowMs).replace(', cooling until ', ', until ')}`;
  // The hold list and an opt-in reserve (pool-limits.js, route.js R14): the
  // operator's own text comes first.
  if (hold) return `${holdText(hold)}${errorHoldActive(p, nowMs) ? ` · also ${errorHoldText(p.errorHold, nowMs)}` : ''}`;
  // A weekly or monthly window at its limit keeps the pool out of every pick
  // (framework.js windowSpent), whichever window paces it: say so here, so
  // `pools` never reads ready on a pool routing skips (command-code, paced
  // monthly, read weekly 100% under `ready`, 2026-12-06). The 5-hour wall
  // keeps its BURST-GATED flag below.
  const spent = windowSpent(p, nowMs);
  if (spent && spent.window !== '5-hour') return `not ready · at its ${spent.window} limit ${spent.resetsAt ? `until ${spent.resetsAt}` : 'with no known reset'}`;
  const reserve = reserveOf(p);
  const reached = reserveReached(p);
  if (reached) return `at reserve · ${reached.window} ${reached.levelPct}% >= ${reached.ceiling}% (reserve ${reached.pct}%)`;
  const burst = p.burstGate ? ' BURST-GATED' : '';
  const nearLimit = p.nearFiveHourLimit === true ? ' NEAR-5H-LIMIT' : '';
  const reserveTag = reserve ? ` reserve ${reserve.pct}% (${reserve.window})` : '';
  return `ready${burst}${nearLimit}${offPaceNearText(p, nowMs)}${reserveTag}`;
}

function knownPoolIds(home) {
  return [...new Set([
    ...Object.keys(loadConnectors(home, { packaged: true })),
    ...Object.keys(loadState(home).pools ?? {}),
  ])];
}

function cmdPoolsLabel(opts, { ensureHome } = {}) {
  const home = getBullswarmDir();
  if (opts.list === true) {
    if (opts.rest.length !== 1) {
      console.error(`usage: ${usageLine(['pools', 'label'])}`);
      reportUsageError({ message: 'wrong number of arguments', usage: usageLine(['pools', 'label']) });
      return 2;
    }
    ensureHome?.();
    const entries = poolLabelEntries(home);
    if (opts.json) console.log(JSON.stringify({ labels: entries }, null, 2));
    else if (!entries.length) console.log('no pool labels configured');
    else for (const entry of entries) console.log(`${entry.pool}  ${entry.poolLabel}`);
    return 0;
  }
  const typed = opts.rest[1];
  try {
    let result;
    if (opts.clear === true) {
      if (!typed || opts.rest.length !== 2) throw new UsageFault('wrong number of arguments', usageLine(['pools', 'label']));
      ensureHome?.();
      const pool = resolvePoolId(typed, home);
      result = clearPoolLabel(home, pool, knownPoolIds(home));
      if (opts.json) console.log(JSON.stringify(result, null, 2));
      else console.log(result.cleared ? `cleared label for ${pool}` : `${pool} had no label`);
      return 0;
    }
    const label = opts.rest[2];
    if (!typed || !label || opts.rest.length !== 3) throw new UsageFault('wrong number of arguments', usageLine(['pools', 'label']));
    ensureHome?.();
    const pool = resolvePoolId(typed, home);
    result = setPoolLabel(home, pool, label, knownPoolIds(home));
    if (opts.json) console.log(JSON.stringify(result, null, 2));
    else console.log(`${result.pool} displays as ${result.poolLabel}`);
    return 0;
  } catch (error) {
    console.error(`✗ ${error.message}`);
    // Every pools label error exits 2, but only a bad argument (a UsageFault,
    // or an unknown pool or bad label from pool-labels.js) is a usage error;
    // a failed write is not, so stdout stays empty for it.
    if (error instanceof UsageFault) reportUsageError({ message: error.reason, usage: error.usage });
    else if (error.usageError === true) reportUsageError({ message: error.message, usage: usageLine(['pools', 'label']) });
    return 2;
  }
}

// `pools hide`: take a pool off the meter views (pool-display.js). Display
// only — routing, holds, caps and every JSON output keep the pool.
function cmdPoolsHide(opts, { ensureHome } = {}) {
  const home = getBullswarmDir();
  const usage = usageLine(['pools', 'hide']);
  if (opts.list === true) {
    if (opts.rest.length !== 1 || opts.clear === true) {
      console.error(`usage: ${usage}`);
      reportUsageError({ message: 'wrong number of arguments', usage });
      return 2;
    }
    ensureHome?.();
    const hidden = loadHiddenPools(home);
    if (opts.json) console.log(JSON.stringify({ hidden }, null, 2));
    else if (!hidden.length) console.log('no pools hidden from meter views');
    else for (const pool of hidden) console.log(pool);
    return 0;
  }
  const typed = opts.rest[1];
  try {
    if (!typed || opts.rest.length !== 2) throw new UsageFault('wrong number of arguments', usage);
    ensureHome?.();
    if (opts.clear === true) {
      const result = unhidePool(home, typed, knownPoolIds(home));
      if (opts.json) console.log(JSON.stringify(result, null, 2));
      else console.log(result.changed ? `${result.pool} shown in meter views again` : `${result.pool} was not hidden`);
      return 0;
    }
    const result = hidePool(home, typed, knownPoolIds(home));
    if (opts.json) console.log(JSON.stringify(result, null, 2));
    else console.log(`${result.pool} hidden from meter views; routing and holds unchanged`);
    return 0;
  } catch (error) {
    console.error(`✗ ${error.message}`);
    // As pools label: every error exits 2, but only a bad argument is a usage
    // error; a failed write leaves stdout empty.
    if (error instanceof UsageFault) reportUsageError({ message: error.reason, usage: error.usage });
    else if (error.usageError === true) reportUsageError({ message: error.message, usage });
    return 2;
  }
}

async function livePools(now, { force = false, only = null } = {}) {
  const { state, pools } = await buildPoolsLive(getBullswarmDir(), now, {
    packaged: true,
    force,
    getReadings: getAllMeterReadings,
    only,
  });
  // Current cross-process load, from the shared ledger rather than this
  // process's own memory: work another Bullswarm started still shows here —
  // plus the spend rates that turn that load into a projected utilization.
  attachForecast(pools, getBullswarmDir(), { now, decisionLog: readLeanDecisionLog(getBullswarmDir(), state) });
  return pools;
}

/** One shared cache's rebuild (bin's `--json --max-age` path): the doc the plain form prints. */
export async function liveDocForCache(name) {
  const { ensureSetup } = await import('./setup.js');
  ensureSetup(getBullswarmDir());
  if (name === 'pools') return { pools: poolsWithoutEnvValues(await livePools(Date.now())) };
  if (name === 'assignments') return { assignments: assignmentsJson(Date.now()) };
  if (name === 'runs') return (await import('./workflow/runs-cli.js')).ongoingRunsDoc();
  throw new Error(`no cache named ${name}`);
}

async function cmdPools(opts, { ensureHome } = {}) {
  if (opts.rest[0] === 'label') return cmdPoolsLabel(opts, { ensureHome });
  if (opts.rest[0] === 'hide') return cmdPoolsHide(opts, { ensureHome });
  if (opts['max-age'] !== undefined) {
    // bin/bullswarm.js answers the valid form from the cache before the CLI
    // loads; reaching here means the form is not one the cache can answer.
    console.error('✗ --max-age needs whole seconds (1-3600) with --json, and no --pool or --force: '
      + 'it answers from the shared pools cache, which holds the whole set as last read');
    reportUsageError({ message: '--max-age needs whole seconds (1-3600) with --json, and no --pool or --force', usage: usageLine(['pools']) });
    return 2;
  }
  if (opts.rest.length) {
    console.error(`✗ unknown pools subcommand "${opts.rest[0]}"`);
    console.error(`usage: ${usageLine(['pools'])}`);
    reportUsageError({ message: `unknown pools subcommand "${opts.rest[0]}"`, usage: usageLine(['pools']) });
    return 2;
  }
  let only = null;
  if (opts.pool !== undefined) {
    only = typeof opts.pool === 'string'
      ? [...new Set(opts.pool.split(',').map((name) => name.trim()).filter(Boolean))]
      : [];
    const known = new Set(Object.keys(loadConnectors(getBullswarmDir(), { packaged: true })));
    const unknown = only.filter((name) => !known.has(name));
    if (!only.length || unknown.length) {
      console.error(only.length
        ? `✗ unknown pool${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')} (bullswarm pools lists them)`
        : '✗ --pool needs a pool name or a comma-separated list');
      reportUsageError({
        message: only.length
          ? `unknown pool${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}`
          : '--pool needs a pool name or a comma-separated list',
        usage: usageLine(['pools']),
      });
      return 2;
    }
  }
  ensureHome?.();
  const now = Date.now();
  const pools = await livePools(now, { force: opts.force === true, only });
  if (opts.json) {
    // Every whole-set read refreshes the shared cache the mods read.
    if (!only) {
      try { writePoolsCache(getBullswarmDir(), pools, now); } catch { /* the answer still stands */ }
    }
    // Env settings show their names, never their values.
    console.log(JSON.stringify({ pools: poolsWithoutEnvValues(pools) }, null, 2));
    return 0;
  }
  for (const p of pools) {
    const src = p.meterSource;
    // Name the window the numbers came from: `used`/`elapsed` mean different
    // things for a weekly-paced and a monthly-paced pool, and the surplus
    // routing compares is this window's. Only a real window reading is
    // labeled — a declared meter has a number but no window.
    const window = p.pacingWindow && p.elapsedPct != null ? `${p.pacingWindow} ` : '';
    // A window whose end the operator declared (the provider reported none)
    // is paced from that date and says so; the used% is still the provider's.
    const meter = src === 'none'
      ? (!p.meterError ? 'unmetered'
        // A last reading can exist and name no weekly or monthly window.
        : p.meterCapturedAt ? `no paced window [${meterSourceLabel({ ...p, meterSource: 'stale' }, now)}]`
          : `no reading [${meterErrorWords(p.meterError)}]`)
      : `${window}used ${p.usedPct ?? '?'}%${Date.parse(p.paceResetsAt ?? '') <= now ? ' (reset since)' : ''} elapsed ${p.elapsedPct ?? '?'}% [${meterSourceLabel(p, now)}]`;
    // 5h is a gate, never a pace (doctrine M3): show the reading and whether
    // routing now deprioritizes this pool for it. When in-flight work makes
    // the projection differ from the reading, both are shown — routing decides
    // on the right-hand number.
    const readingPct = p.fiveHourUsedPct == null ? null : Math.round(p.fiveHourUsedPct * 10) / 10;
    const projectedPct = p.projectedFiveHourPct == null
      ? null
      : Math.round(p.projectedFiveHourPct * 10) / 10;
    // R10: the same reading means different things at different points in the
    // window, so show where the window stands when the provider reported it.
    const elapsed = fiveHourElapsedPct(p);
    const clock = elapsed == null ? '' : ` (${Math.round(elapsed)}% elapsed)`;
    const fiveHour = readingPct == null
      ? (projectedPct == null ? '' : ` 5h=?->${projectedPct}%${clock}`)
      : ` 5h=${readingPct}%${projectedPct != null && projectedPct !== readingPct ? `->${projectedPct}%` : ''}${clock}`;
    // R11: a pacing window about to reset is quota about to be lost, so say
    // when it closes and how urgent what is left has become. Pools whose
    // window is not closing soon print nothing extra.
    const expiring = expiringSoonView(p, { now });
    const expiringNote = expiring.expiringSoon
      ? ` resets in ${formatResetsIn(expiring.minutesToReset)} EXPIRING-SOON`
        + ` urgency=${Math.round(expiring.urgency)}`
      : '';
    // R12: the model this pool would run costs nothing, so routing puts it
    // ahead of every metered pool while it is healthy. `pools` names no lane
    // and therefore no effort tier, and free-ness is per tier — so the tiers
    // that hold a free model are named one by one rather than collapsed into a
    // single claim that would be untrue on the others.
    const freeTiers = Object.entries(p.freeTiers ?? {});
    const free = p.free === true
      ? ` free=${p.freeModel ?? '?'}`
      : freeTiers.length
        ? ` free=${freeTiers.map(([tier, model]) => `${tier}:${model}`).join(',')}`
        : '';
    const display = p.poolLabel ?? poolLabel(p.name, getBullswarmDir());
    const status = poolStatusText(p);
    console.log(
      `${display.padEnd(14)} cost=${p.costRank} lanes=${poolLanesText(p)} ${meter} surplus=${p.pace ?? '-'} inflight=${p.inflight?.count ?? 0}${fiveHour}${free} ${status}${expiringNote}`,
    );
  }
  // Every pool keeps its row above; the ones `pools hide` took off the meter
  // views are named once, so the two never silently disagree.
  const hidden = loadHiddenPools(getBullswarmDir());
  if (hidden.length) console.log(`hidden from meter views: ${hidden.join(', ')}`);
  return 0;
}

// --- assignments --------------------------------------------------------------
// The in-flight ledger, read straight from disk: no meters, no network, no
// pool build — just what is running right now across every Bullswarm process.

/** What `assignments --json` prints: every in-flight record with its label and timing. */
function assignmentsJson(now) {
  return listAssignments(getBullswarmDir(), { now })
    .map((r) => ({ ...r, poolLabel: poolLabel(r.pool, getBullswarmDir()), ...describeAssignment(r, now) }));
}

function cmdAssignments(opts, { ensureHome } = {}) {
  if (opts['max-age'] !== undefined) {
    // bin/bullswarm.js answers the valid form from the cache before the CLI loads.
    console.error('✗ --max-age needs whole seconds (1-3600) with --json: it answers from the shared assignments cache');
    reportUsageError({ message: '--max-age needs whole seconds (1-3600) with --json', usage: usageLine(['assignments']) });
    return 2;
  }
  ensureHome?.();
  const now = Date.now();
  if (opts.json) {
    const records = assignmentsJson(now);
    // Every --json read refreshes the shared cache the mods read.
    try { writeCache(getBullswarmDir(), 'assignments', { assignments: records }, now); } catch { /* the answer still stands */ }
    console.log(JSON.stringify(records, null, 2));
    return 0;
  }
  const records = listAssignments(getBullswarmDir(), { now });
  if (!records.length) {
    console.log('no in-flight assignments');
    return 0;
  }
  for (const r of records) {
    const view = describeAssignment(r, now);
    const work = `${r.lane ?? '?'}/${r.effort ?? '?'}`;
    const target = [r.runId, r.actionId].filter(Boolean).join('/') || '-';
    const expected = view.expectedMinutes == null ? 'unknown' : `${view.expectedMinutes}m`;
    console.log(
      `${poolLabel(r.pool, getBullswarmDir()).padEnd(14)} ${work.padEnd(14)} ${(r.source ?? '-').padEnd(11)} ${target} `
      + `age=${view.elapsedMinutes ?? '?'}m expected=${expected} `
      + `worker=${r.workerPid ?? 'spawning'}`
      + (r.caller?.herdrPane ? ` caller=${r.caller.herdrPane}` : ''),
    );
  }
  return 0;
}

// --- place ------------------------------------------------------------------
// Which Claude Code login a long-lived caller should start on. It changes no
// routing, state or cache. Flags are checked before any meter is read; the
// pools come from the shared cache when it is young enough, else from the same
// unforced read `pools --pool <claude pools>` does (which may refresh those
// pools' own meter files). A non-Claude pool is never polled.

function placeFlag(opts, name) {
  if (opts[name] === undefined) return null;
  if (typeof opts[name] !== 'string' || !opts[name].trim()) {
    return { error: `✗ --${name} needs a value` };
  }
  return opts[name].trim();
}

// A place usage error: the reason and the synopsis on stderr, and under --json
// the one JSON object on stdout (reportUsageError).
function placeUsage(text) {
  console.error(text);
  console.error(`usage: ${usageLine(['place'])}`);
  reportUsageError({ message: String(text).replace(/^✗ /, ''), usage: usageLine(['place']) });
  return 2;
}

async function cmdPlace(opts) {
  if (opts.rest.length) {
    return placeUsage(`✗ unknown place argument "${opts.rest[0]}"`);
  }
  const role = placeFlag(opts, 'role');
  if (role?.error) return placeUsage(role.error);
  if (!role) return placeUsage('✗ --role is required (lead, stage, or watcher)');
  if (!['lead', 'stage', 'watcher'].includes(role)) {
    return placeUsage(`✗ unknown role "${role}" (lead, stage, or watcher)`);
  }
  const current = placeFlag(opts, 'current');
  if (current?.error) return placeUsage(current.error);
  const pin = placeFlag(opts, 'pin');
  if (pin?.error) return placeUsage(pin.error);
  let avoid = [];
  if (opts.avoid !== undefined) {
    if (typeof opts.avoid !== 'string' || !opts.avoid.trim()) {
      return placeUsage('✗ --avoid needs a comma-separated login list');
    }
    avoid = opts.avoid.split(',').map((token) => token.trim()).filter(Boolean);
    if (!avoid.length) {
      return placeUsage('✗ --avoid needs a comma-separated login list');
    }
  }
  let fiveHourCap = 70;
  if (opts['five-hour-cap'] !== undefined) {
    if (typeof opts['five-hour-cap'] !== 'string' || !/^\d+(\.\d+)?$/.test(opts['five-hour-cap'].trim())) {
      return placeUsage('✗ --five-hour-cap needs a percentage from 0 to 100');
    }
    fiveHourCap = Number(opts['five-hour-cap']);
  }
  let maxAge = 300;
  if (opts['max-age'] !== undefined) {
    if (typeof opts['max-age'] !== 'string' || !/^\d+$/.test(opts['max-age'].trim())) {
      return placeUsage('✗ --max-age needs whole seconds (0 reads the meters again)');
    }
    maxAge = Number(opts['max-age']);
  }
  const now = Date.now();
  const home = getBullswarmDir();
  const cached = maxAge > 0 ? readCache(home, 'pools') : null;
  const ageMs = cached ? Math.max(0, now - cached.savedAt) : null;
  let pools;
  let source;
  if (cached && Array.isArray(cached.doc.pools) && ageMs <= maxAge * 1000) {
    pools = cached.doc.pools.filter((pool) => pool?.connector?.bin === 'claude');
    source = { source: 'cache', cacheAgeSeconds: Math.floor(ageMs / 1000) };
  } else {
    const connectors = loadConnectors(home, { packaged: true });
    const only = Object.keys(connectors).filter((name) => connectors[name]?.bin === 'claude');
    pools = only.length ? await livePools(now, { only }) : [];
    source = { source: 'live' };
  }
  try {
    const doc = { ...placeCaller(pools, { role, current, pin, avoid, fiveHourCap, now }), ...source };
    if (opts.json) console.log(JSON.stringify(doc, null, 2));
    else {
      console.log(formatPlace(doc));
      console.log(doc.source === 'cache' ? `meters: cache, ${doc.cacheAgeSeconds}s old` : 'meters: live read');
    }
    return doc.pick ? 0 : 3;
  } catch (error) {
    if (error?.code !== 'PLACE_USAGE') throw error;
    return placeUsage(`✗ ${error.message}`);
  }
}

// --- run --------------------------------------------------------------------
// A one-step v3 workflow (0.37.0): src/lib/run-step.js reads the flags,
// src/workflow/run-one-step.js runs the kernel, run-verdict.js prints.

// `dependencies` lets tests stand in for strategy refresh, pool building and
// runOneStep (and hand runOneStep its own dependencies); the CLI passes none.
export async function cmdRun(opts, dependencies = {}) {
  const parsed = runStepRequest(opts);
  if (parsed.error) {
    console.error(parsed.error);
    // A file that cannot be read is an input error, not a usage error.
    if (!parsed.input) {
      const flagged = /^usage: /.test(parsed.error);
      reportUsageError({
        message: parsed.error.replace(/^usage: /, ''),
        usage: flagged ? usageLine(['run']) : null,
      });
    }
    return 2;
  }
  let { request } = parsed;
  if (!existsSync(request.targetDir) || !statSync(request.targetDir).isDirectory()) {
    console.error(`--add-dir is not an existing directory: ${request.targetDir}`);
    return 2;
  }
  const callerError = applyCallerFlag(opts.caller);
  if (callerError) { console.error(callerError); reportUsageError({ message: String(callerError).replace(/^✗ /, ''), usage: usageLine(['run']) }); return 2; }
  dependencies.ensureHome?.();
  if (request.noCaller) console.error(NO_CALLER_NOTICE);
  const home = getBullswarmDir();
  // The concurrency caps (src/lib/caps.js): --no-wait refuses instead of queueing.
  if (opts['no-wait'] && !request.dryRun) {
    const refusal = noWaitRefusal(home, callerIdentity());
    if (refusal) {
      emitRun({ ok: false, failureKind: 'capped', why: refusal.replace(/^✗ /, '') }, opts);
      return 1;
    }
  }
  // Recursion guard FIRST — core-owned, env handshake.
  const state = loadState(home);
  try {
    assertDepthAllowed(state);
  } catch (err) {
    emitRun({ ok: false, failureKind: 'depth', why: err.message }, opts);
    return 1;
  }
  const buildPools = dependencies.buildPools
    ?? (() => buildPoolsLive(home, Date.now(), { getReadings: getAllMeterReadings }));
  let verdict;
  // Said before the start and in a preview, on stderr as the hint below.
  const lockHint = runReadOnlyHint(request);
  if (lockHint) console.error(lockHint);
  if (request.dryRun) {
    // A preview is a pure read (D3): no strategy refresh, no ledger entry, no
    // decision log, no run folder. It dispatches nothing, so no --check hint.
    const { pools } = await buildPools();
    request = withAvoidLabelsResolved(request, pools, home);
    if (!request) return 2;
    const [action] = normaliseProgramV3(runStepProgram(request)).steps;
    verdict = await previewStepPick({
      action, pools, bullswarmDir: home, coreState: state, targetDir: request.targetDir, runReasoning: request.reasoning,
    });
    // The checks the run would prove itself by, after the worker.
    if (request.checks) {
      verdict = { ...verdict, checks: request.checks };
      // A check that cannot run as things are now, as an advisory (exit code unchanged).
      const look = checksCannotRun(request.checks, { cwd: request.targetDir, task: request.taskText });
      const advice = [...(look.refusal ? [look.refusal] : []), ...look.advisories];
      if (advice.length) verdict = { ...verdict, checkAdvice: advice };
    }
  } else {
    // A build without --check can only finish unproven: say so once, on
    // stderr so --json stdout stays one object, before anything is dispatched.
    const hint = runCheckHint(request);
    if (hint) console.error(hint);
    // Only an explicitly approved strategy policy may change assignments.
    await (dependencies.refreshStrategy ?? maybeRefreshStrategy)(home);
    const { pools } = await buildPools();
    request = withAvoidLabelsResolved(request, pools, home);
    if (!request) return 2;
    const refused = await refusedAtDoor({ home, request, pools, coreState: state, ...(dependencies.sleep ? { sleep: dependencies.sleep } : {}) });
    if (refused) { emitRun(refused, opts); return REFUSED_EXIT; }
    verdict = await (dependencies.runOneStep ?? runOneStep)({
      bullswarmDir: home, request, pools,
      ...(opts['no-wait'] ? { noWait: true } : {}),
      ...(dependencies.stepDependencies ? { dependencies: dependencies.stepDependencies } : {}),
    });
  }
  emitRun(verdict, opts);
  return verdict.ok ? 0 : 1;
}

// --avoid-pool and --use-pool take a label too: resolve each to the pool id
// and note it on stderr. An unknown avoid name only warns; an unknown
// --use-pool or --use-provider name, or lists that leave no pool, is a usage
// error before anything is launched (null: the caller exits 2).
function withAvoidLabelsResolved(request, pools, home) {
  const labels = loadPoolLabels(home);
  const resolved = resolveAvoidPoolLabels(request, pools, labels);
  for (const line of resolved.notes) console.error(line);
  for (const line of unknownAvoidWarnings(resolved.request, pools, resolved.unconfigured)) console.error(line);
  const used = resolveUseLists(resolved.request, pools, labels);
  if (used.error) {
    console.error(used.error);
    reportUsageError({ message: used.error });
    return null;
  }
  for (const line of used.notes) console.error(line);
  return used.request;
}

function emitRun(verdict, opts) {
  if (opts.json) console.log(runVerdictJson(verdict, getBullswarmDir()));
  else for (const line of runVerdictLines(verdict, getBullswarmDir(), { report: workerReport(verdict, opts.lane) })) console.log(line);
}

// --- health -----------------------------------------------------------------

function cmdHealth(opts) {
  // An observation command: it reads state.json and never writes it.
  const home = getBullswarmDir();
  const state = loadState(home);
  const decisionLog = readDecisionLog(home, state);
  const runsDir = join(home, 'runs');
  const findings = [];

  // Correlate each logged decision with its saved output: the doctrine
  // signal is "verdict said FAIL but the file re-judges OK" — that means
  // the verify gate ate real work. Verdict-FAIL files that still re-judge
  // pass are exactly the planted case; verdict-OK files are expected passes.
  if (existsSync(runsDir)) {
    const byOut = new Map(
      decisionLog
        .filter((d) => d.outFile)
        .map((d) => [d.outFile, d]),
    );
    for (const f of readdirSync(runsDir)) {
      if (!f.startsWith('out-')) continue;
      const outPath = join(runsDir, f);
      const out = readFileSync(outPath, 'utf8');
      if (!out.trim()) continue;
      const j = judgeContent(out);
      const decision = byOut.get(outPath);
      findings.push({
        file: f,
        savedVerdict: decision ? (decision.ok ? 'OK' : 'FAIL') : 'unlogged',
        rejudge: j.verdict,
        gateAteWork:
          decision != null && decision.ok === false && j.verdict === 'pass',
      });
    }
  }

  const report = {
    // Healthy is the absence of the defect this command can actually see: a
    // verify gate that ate real work. An empty decision log means nothing has
    // been dispatched yet, which is a fresh home rather than a fault, so it
    // is reported (below) but never counted against health.
    healthy: findings.every((f) => !f.gateAteWork),
    gateFailures: findings.filter((f) => f.gateAteWork),
    decisionLogSize: decisionLog.length,
    // Only outputs saved in <home>/runs, by versions before 0.37.0, are read.
    outputsJudged: findings.length,
  };
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
    return report.healthy ? 0 : 1;
  }
  // Same facts as the JSON document, one line each, so `--json` selects a
  // format instead of being the inert flag it used to be.
  console.log(`bullswarm health — ${report.healthy ? 'HEALTHY' : 'UNHEALTHY'}`);
  console.log(`  decision log: ${report.decisionLogSize} entr${report.decisionLogSize === 1 ? 'y' : 'ies'}`);
  console.log(`  outputs judged again: ${report.outputsJudged} (only those saved before 0.37.0)`);
  console.log(`  gate failures: ${report.gateFailures.length}`);
  for (const f of report.gateFailures) {
    console.log(`    ✗ ${f.file}: saved ${f.savedVerdict}, re-judges ${f.rejudge} — the verify gate ate real work`);
  }
  if (!report.healthy) console.log('  fix: bullswarm health --json for the machine-readable report');
  return report.healthy ? 0 : 1;
}

// --- setup ------------------------------------------------------------------

/**
 * What bare `bullswarm` does, as a pure decision so the dispatch is testable
 * without a terminal. `tty` means both streams are terminals (the dashboard
 * cannot be drawn otherwise); `configured` is state.json existing BEFORE this
 * invocation self-initialized, else a fresh machine could never reach setup.
 * Returns:
 *   dashboard  — configured interactive terminal: the dashboard's Home page
 *   setup      — not configured yet, or --setup: the interactive control center
 *   setup-auto — --yes or no terminal: discovered defaults, never prompts
 */
export function decideBareCommand({
  tty = false, yes = false, setup = false, configured = false,
} = {}) {
  if (setup) return 'setup';
  if (yes || !tty) return 'setup-auto';
  return configured ? 'dashboard' : 'setup';
}

async function cmdSetup(opts, { wasConfigured = false } = {}) {
  const { runWizard, autoSetup, openSetupTui } = await import('./setup.js');
  // Agent-friendly: --yes (or no TTY on stdin) initializes with discovered
  // defaults and never prompts.
  if (opts.yes || !process.stdin.isTTY) {
    const r = autoSetup(getBullswarmDir(), { reason: opts.yes ? 'flag' : 'non-tty' });
    let strategy = null;
    if (opts.yes && opts.strategy) {
      const { refreshStrategy, applyStrategyRecommendations } = await import('./strategy-cli.js');
      const report = await refreshStrategy(getBullswarmDir(), { useOpenRouter: true });
      strategy = applyStrategyRecommendations(getBullswarmDir(), report);
    }
    let integration = null;
    if (opts.yes && opts.integrate) {
      integration = installIntegration({
        agents: opts.agents,
        approved: true,
      });
    }
    if (opts.json) console.log(JSON.stringify({ ok: true, mode: 'auto', ...r, strategy, integration }, null, 2));
    else {
      console.log(withPoolLabels(`${wasConfigured ? 'already set up; checked again' : 'setup complete'}: enabled ${r.enabledPools.join(', ')}`, getBullswarmDir()));
      for (const { pool, toggle } of r.leftOff) {
        console.log(withPoolLabels(`left off: ${pool}, disabled${disabledSinceText(toggle)} · turn on: bullswarm strategy set-provider ${pool} on --yes`, getBullswarmDir()));
      }
      if (r.repaired.length) console.log(`retired older connector copies (the packaged connectors load instead): ${r.repaired.join(', ')}`);
      console.log(`optional: ${r.strategyCommand} looks up which models each agent offers; jobs run without it`);
      console.log('next: bullswarm doctor');
      if (wasConfigured) {
        // A machine already set up has nothing left to configure: name the
        // commands one starts with instead (all four exist; see --help).
        console.log('one job: bullswarm run --lane analyze --add-dir . "<task>"');
        console.log('its result: bullswarm runs result <shortId>');
        console.log('the pools: bullswarm pools');
        console.log('every command: bullswarm --help');
      }
      if (strategy) {
        const { applySummaryLines } = await import('./strategy-cli.js');
        for (const line of applySummaryLines(strategy)) console.log(withPoolLabels(line, getBullswarmDir()));
        const { recommendedReasoningLines } = await import('./setup.js');
        for (const line of recommendedReasoningLines(strategy.reasoning)) console.log(line);
      }
      if (integration) console.log('agent integration: installed (inspect with bullswarm integrate status)');
    }
    return 0;
  }
  if (!opts.json && !opts.wizard && !opts.integrate) {
    // The control center's own options live in src/setup.js (openSetupTui) so
    // the dashboard's `[edit]` hand-off opens the same screen with the same
    // title, analysis prompt, inventory loader and apply hook — no second copy
    // to drift.
    return openSetupTui({
      bullswarmDir: getBullswarmDir(), input: process.stdin, output: process.stdout,
    });
  }
  return runWizard(getBullswarmDir(), opts);
}

// --- doctor -------------------------------------------------------------------
// Machine-readable readiness report for agents: what works, what's missing,
// exactly which command fixes each gap. Never prompts.

async function cmdDoctor(opts) {
  const { discoverConnectors, isConfigured, autoSetup, programMissing } = await import('./setup.js');
  const checks = [];
  let configured = isConfigured(getBullswarmDir());

  checks.push({
    id: 'config',
    ok: configured,
    detail: configured ? `${getBullswarmDir()}/state.json present` : 'no config yet',
    fix: 'bullswarm setup --yes   # or run any verb; it self-initializes',
  });

  // Self-heal before reporting when not configured — an agent calling
  // doctor should end up ready-to-use in the same invocation.
  if (!configured) {
    autoSetup(getBullswarmDir(), { reason: 'doctor' });
    configured = true;
    checks[0] = { ...checks[0], ok: true, detail: `initialized at ${getBullswarmDir()} (was missing)` };
  }

  const discovered = discoverConnectors();
  const found = discovered.filter((d) => d.discovered && !d.broken && !d.testFixture);
  checks.push({
    id: 'connectors',
    ok: found.length > 0,
    detail: `${found.length} agent CLI(s) found: ${found.map((d) => (programMissing(d) ? `${d.name} (only its folder, no program on the PATH)` : d.name)).join(', ') || '(none)'}`,
    fix: found.length ? null : 'install at least one agent CLI (codex, grok, opencode…)',
  });

  // Copies of packaged connectors an older install left in <home>/connectors/
  // (src/lib/connector-copies.js). Unmodified ones were retired by the
  // first-use pass that ran before this verb; an edited copy is kept, and
  // this check names its stale fields. A warning, never a failed readiness.
  try {
    const {
      inspectConnectorCopies, connectorCopyWarnings, retiredConnectorCopies,
    } = await import('./lib/connector-copies.js');
    const copies = inspectConnectorCopies(getBullswarmDir());
    const warnings = connectorCopyWarnings(copies);
    const retired = retiredConnectorCopies(getBullswarmDir());
    checks.push({
      id: 'connector-copies',
      ok: true,
      warn: warnings.length > 0,
      detail: warnings.length
        ? `${warnings.length} connector cop${warnings.length === 1 ? 'y' : 'ies'} in ${getBullswarmDir()}/connectors ${warnings.length === 1 ? 'differs' : 'differ'} from the package`
        : `no copies of packaged connectors in use${retired.length ? `; retired: ${retired.join(', ')} (connectors/retired/)` : ''}`,
      lines: warnings,
      fix: warnings.length
        ? 'compare each copy with the packaged connector.json; move it into connectors/retired/ to use the package'
        : null,
      copies: copies.map(({ file, provider, pool, status, staleFields, editedFields, read, servedBy }) => ({
        file, provider, pool, status, staleFields, editedFields, read, servedBy,
      })),
      retired,
    });
  } catch (err) {
    checks.push({ id: 'connector-copies', ok: true, warn: true, detail: `could not inspect connector copies: ${err.message}`, fix: null });
  }

  try {
    const { pools } = await buildPoolsLive(getBullswarmDir(), Date.now(), {
    packaged: true,
      getReadings: getAllMeterReadings,
    });
    const live = pools.filter((p) => ['live', 'cache', 'snapshot'].includes(p.meterSource));
    const enabled = pools.filter((p) => p.enabled);
    const delegates = enabled.filter((p) => !p.testFixture && !meterSignInDead(p));
    const signedOut = enabled.filter((p) => !p.testFixture && meterSignInDead(p));
    // Not where your own hold stands: unhold would end that one too.
    const heldOut = signedOut.filter((p) => authHoldActive(p, Date.now()) && !activeHold(p));
    checks.push({
      id: 'meters',
      ok: enabled.length > 0,
      warn: enabled.length > 0 && live.length === 0,
      detail: `${live.length}/${pools.length} pools with provider meters; ${enabled.length} enabled`,
      fix: enabled.length
        ? (live.length ? null : 'bullswarm pools   # says why no meter answers')
        : found.length && found.every(programMissing)
          ? `install the program of ${found.map((d) => d.name).join(' or ')}, then: bullswarm setup --yes`
          : 'bullswarm setup --yes',
    });
    checks.push({
      id: 'offload-capable',
      ok: delegates.length > 0,
      detail: `enabled delegate pools: ${delegates.map((p) => p.name).join(', ') || 'none'}`
        + (signedOut.length ? ` · not usable: ${signedOut.map((p) => `${p.name} ${meterSignInText(p)}`).join(', ')}` : '')
        + (delegates.length && heldOut.length ? ` · once signed in again: ${heldOut.map((p) => signedInAgain(p.name)).join(' ; ')}` : ''),
      fix: delegates.length ? null
        : signedOut.length ? `sign in: ${signedOut.map((p) => p.connector?.profile?.command ?? p.name).join(' ; ')}`
          + (heldOut.length ? ` ; then: ${heldOut.map((p) => signedInAgain(p.name)).join(' ; ')}` : '')
          : 'install an agent CLI and run bullswarm setup --yes',
    });
  } catch (err) {
    checks.push({ id: 'meters', ok: false, detail: err.message, fix: 'check network / re-run' });
  }

  const report = {
    version: getVersion(),
    configured,
    ok: checks.every((c) => c.ok),
    checks,
    nextActions: checks.filter((c) => !c.ok && c.fix).map((c) => c.fix),
  };
  if (opts.json) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(`bullswarm doctor (v${report.version}) — ${report.ok ? 'READY' : 'DEGRADED'}`);
    for (const c of checks) {
      console.log(withPoolLabels(`  ${c.ok ? (c.warn ? '!' : '✓') : '✗'} ${c.id}: ${c.detail}`, getBullswarmDir()));
      for (const line of c.lines ?? []) console.log(withPoolLabels(`      ${line}`, getBullswarmDir()));
      if ((!c.ok || c.warn) && c.fix) console.log(`      fix: ${c.fix}`);
    }
  }
  return report.ok ? 0 : 1;
}

// --- main ---------------------------------------------------------------------

// Which help path explains the verb this argv is dispatching to, i.e. which
// row of the known-flag table applies. Returns null for the verbs that own
// their own parser (workflow/runs/strategy/provider/home) and for an unrecognized verb,
// which the dispatcher already answers with exit 2.
function topLevelHelpPath(verb, opts) {
  const OWN_PARSER = new Set(['workflow', 'runs', 'strategy', 'provider', 'home', 'caps']);
  if (verb === undefined) return [];
  if (verb === '--version') return ['version'];
  if (OWN_PARSER.has(verb)) return null;
  if (verb === 'pools' && opts.rest[0] === 'label') return ['pools', 'label'];
  if (verb === 'pools' && opts.rest[0] === 'hide') return ['pools', 'hide'];
  if (verb === 'integrate') {
    const sub = opts.rest[0] ?? 'status';
    return ['status', 'install', 'remove', 'retire-legacy'].includes(sub)
      ? ['integrate', sub]
      : ['integrate'];
  }
  return [verb];
}

export async function main(argv) {
  // Bare `bullswarm workflow` is the human workflow home on a terminal.
  // Non-TTY callers still receive side-effect-free help, exactly as before.
  const bareWorkflowDashboard = argv.length === 1
    && argv[0] === 'workflow'
    && process.stdin.isTTY
    && process.stdout.isTTY;
  const bareStrategyDashboard = argv.length === 1
    && argv[0] === 'strategy'
    && process.stdin.isTTY
    && process.stdout.isTTY;
  const help = bareWorkflowDashboard || bareStrategyDashboard ? null : helpForArgs(argv);
  if (help) {
    console.log(help);
    return 0;
  }
  // A leading flag means the root command: `bullswarm --yes` is bare
  // bullswarm with its documented option, not a verb named "--yes".
  const [head, ...tail] = argv;
  const verb = head !== undefined && /^--[A-Za-z]/.test(head) && head !== '--version'
    ? undefined
    : head;
  const opts = parseArgs(verb === undefined && head !== undefined ? argv : tail, { lists: verb === 'run' ? ['check'] : [] });

  // Unknown flags are a usage error before anything else happens — before
  // setup self-initializes, before a pool is built, before a delegate is
  // spawned. `workflow`, `runs`, `strategy`, `provider` and `home` re-parse their own argv, so
  // they run the same gate inside their own dispatchers.
  const flagExit = unknownFlagExit(opts._flags, topLevelHelpPath(verb, opts));
  if (flagExit !== null) return flagExit;

  if (verb === 'version' || verb === '--version') {
    console.log(getVersion());
    return 0;
  }
  if (verb === 'update') {
    // Registry, npm and git are the sources of truth; the exit code says
    // whether the package is at the latest published version afterwards.
    return runUpdate({
      check: opts.check === true, json: opts.json === true, currentVersion: getVersion(),
    });
  }
  if (verb === 'caps') {
    const { cmdCaps } = await import('./caps-cli.js');
    return cmdCaps(tail, { bullswarmDir: getBullswarmDir() });
  }
  if (verb === 'home') {
    const { cmdHome } = await import('./home-cli.js');
    return cmdHome(tail, { bullswarmDir: getBullswarmDir() });
  }
  const KNOWN_VERBS = new Set([
    undefined, 'setup', 'run', 'health', 'pools', 'place', 'assignments',
    'doctor', 'workflow', 'runs', 'strategy', 'integrate', 'provider',
  ]);
  if (!KNOWN_VERBS.has(verb)) {
    console.error(`unknown verb "${verb}". Run "bullswarm --help" for the list of commands.`);
    reportUsageError({ message: `unknown verb "${verb}"`, usage: usageLine([]) });
    return 2;
  }

  const { ensureSetup, isConfigured } = await import('./setup.js');
  let homeEnsured = false;
  const ensureHome = () => {
    if (!homeEnsured) {
      homeEnsured = true;
      makeOwnerOnlyDir(getBullswarmDir());
      ensureSetup(getBullswarmDir());
    }
  };

  switch (verb) {
    case undefined: {
      // Read BEFORE ensureHome() below: that call self-initializes a fresh home,
      // and a home that only exists because of this very invocation has not been
      // configured by anyone yet — that difference is exactly what decides between
      // setup and the dashboard for a bare `bullswarm`.
      const wasConfigured = isConfigured(getBullswarmDir());
      ensureHome();
      // Bare bullswarm: the dashboard on a configured terminal, the setup
      // control center when nothing is configured, and the historical
      // auto-setup for --yes or any non-TTY caller (agents, scripts).
      const decision = decideBareCommand({
        tty: process.stdin.isTTY === true && process.stdout.isTTY === true,
        yes: opts.yes === true,
        setup: opts.setup === true,
        configured: wasConfigured,
      });
      if (decision === 'dashboard') {
        // Lazy: a terminal UI no other verb needs, and nothing a non-dashboard
        // caller should pay to load.
        const { runDashboard } = await import('./workflow/dashboard.js');
        return runDashboard(getBullswarmDir(), { input: process.stdin, output: process.stdout });
      }
      if (decision === 'setup-auto') return cmdSetup({ ...opts, yes: true }, { wasConfigured });
      return cmdSetup(opts, { wasConfigured });
    }
    case 'setup': {
      const wasConfigured = isConfigured(getBullswarmDir());
      ensureHome();
      return cmdSetup(opts, { wasConfigured });
    }
    case 'run':
      return cmdRun(opts, { ensureHome });
    case 'health':
      ensureHome();
      return cmdHealth(opts);
    case 'pools':
      return cmdPools(opts, { ensureHome });
    case 'place':
      return cmdPlace(opts);
    case 'assignments':
      return cmdAssignments(opts, { ensureHome });
    case 'doctor':
      ensureHome();
      return cmdDoctor(opts);
    case 'workflow':
      return cmdWorkflow(tail, { ensureHome });
    case 'runs':
      return cmdWorkflow(['runs', ...tail], { runsAlias: ['runs'], ensureHome });
    case 'strategy':
      return cmdStrategy(bareStrategyDashboard ? ['tui'] : tail, {
        bullswarmDir: getBullswarmDir(), ensureHome, input: process.stdin, output: process.stdout,
      });
    case 'integrate':
      return cmdIntegrate(opts, { ensureHome });
    case 'provider':
      return cmdProvider(tail, { bullswarmDir: getBullswarmDir(), ensureHome });
    default:
      console.error(`unknown verb "${verb}". Run "bullswarm --help" for the list of commands.`);
      reportUsageError({ message: `unknown verb "${verb}"`, usage: usageLine([]) });
      return 2;
  }
}
