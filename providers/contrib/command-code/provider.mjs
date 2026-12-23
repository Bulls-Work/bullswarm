// bullswarm contrib provider: command-code — Command Code alpha billing
// endpoints (the same ones the CLI's /usage overlay calls). Monthly credits
// plus 5-hour and weekly rate-limit windows. The pool itself is
// connector.json; this module adds the meter and the durable transcript hook.
//
// Command Code's persisted sessions contain authoritative usage on assistant
// message rows. Historical Bullswarm attempts used connector.json's
// --no-session flag, so their checkpoint files do not carry that usage and
// remain unknown; since 0.35.2 persisted sessions are indexed by the transcript
// reader below. Live streams carry usage too: connector.json's
// eventStream.usage rule reads the final `result` line (inclusive inputTokens
// minus the cache classes), proven on 2026-09-20 against
// tests/fixtures/streams/command-code-hello.jsonl.

import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { MeterError } from '../../../src/provider-kit.js';
import { retryAfterMsFromHeaders } from '../../../src/meters/framework.js';
import { REASONING_LEVELS } from '../../../src/lib/reasoning.js';
import { parseDiscoveredModels } from '../../../src/lib/strategy.js';
import { withPoolEnv } from '../../../src/lib/worker-argv.js';
import { assertCliAccess, assertLoginAccess, underNodeTest } from '../../../src/lib/login-access.js';
import {
  buildTranscriptIndex as buildCommandCodeTranscriptIndex,
  readTranscriptUsage as readCommandCodeTranscriptUsage,
} from '../../../src/lib/transcripts/command-code.js';
import { BAD_SIGN_IN_KEY, badSignInKey } from '../../../src/lib/sign-in-key.js';

export const name = 'command-code';
export const displayName = 'Command Code';

export function buildTranscriptIndex(args = {}) {
  return buildCommandCodeTranscriptIndex(args);
}

export function readTranscriptUsage(args = {}) {
  return readCommandCodeTranscriptUsage(args);
}

const DEFAULT_API_BASE = 'https://api.commandcode.ai';
const CREDITS_PATH = '/alpha/billing/credits';
const SUBSCRIPTIONS_PATH = '/alpha/billing/subscriptions';

const PLAN_NAMES = {
  'individual-go': 'Go',
  'individual-goat': 'GOAT',
  'individual-pro': 'Pro',
  'individual-pro-v1': 'Pro',
  'individual-provider': 'Provider',
  'individual-max': 'Max',
  'individual-ultra': 'Ultra',
  'teams-pro': 'Teams Pro',
};

const PLAN_CREDITS = {
  'individual-go': 10,
  'individual-goat': 70,
  'individual-pro': 30,
  'individual-pro-v1': 80,
  'individual-provider': 15,
  'individual-max': 150,
  'individual-ultra': 300,
  'teams-pro': 40,
};

// --- model discovery with per-model effort levels ---------------------------
//
// Command Code takes a different set of --effort levels per model and refuses
// any other one before the model runs (measured 2026-12-04, command-code
// 1.86.3): deepseek-v4.1-flash `Unknown effort "x". Supported: off, low, high,
// max.`, gemini-4-neon `... low, medium, high, xhigh.`, kimi-k2.6 `Kimi K2.6 has
// no adjustable reasoning effort.` (exit 1). One connector-wide list sent
// `--effort medium` to deepseek-v4.1-flash and every such step failed at once.
// So discovery lists the models as before, then asks each one with a level no
// model has; the refusal names its levels, which src/lib/reasoning.js clamps
// to. A probe never reaches a model (0.6 s, no credits); `--max-turns 1` and
// `--no-session` bound it should a future CLI accept the level anyway.

export const EFFORT_PROBE_LEVEL = 'bullswarm-probe';
const PROBE_CONCURRENCY = 8;
const PROBE_TIMEOUT_MS = 10_000;
const PROBE_BUDGET_MS = 120_000;
const LIST_TIMEOUT_MS = 20_000;

/**
 * The common-scale levels a model takes, from its `--effort <unknown>`
 * refusal: [] when it has no adjustable effort (the flag must be left off),
 * null when the text is neither (keep the connector's declared levels).
 */
export function parseEffortProbe(text) {
  const output = String(text ?? '');
  if (/has no adjustable reasoning effort/i.test(output)) return [];
  const match = output.match(/Unknown effort "[^"\n]*"\.?\s*Supported:\s*([a-z, ]+)/i);
  if (!match) return null;
  const said = match[1].split(',').map((level) => level.trim().toLowerCase()).filter(Boolean);
  return REASONING_LEVELS.filter((level) => said.includes(level));
}

function runCommandCode({ command, args, env, timeoutMs }) {
  // Starting the real CLI with the real home reads its login.
  assertCliAccess('Starting cmd', env);
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, {
      env, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (error && typeof error.code !== 'number') reject(error);
      else resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), exitCode: error ? error.code : 0 });
    });
    // Nothing is ever answered on stdin.
    child.stdin?.end();
  });
}

export async function discoverModels(connector, {
  executor = null, concurrency = PROBE_CONCURRENCY, budgetMs = PROBE_BUDGET_MS, now = Date.now,
} = {}) {
  if (!executor && underNodeTest()) {
    throw new Error('command-code model discovery is not run under node --test without an injected executor');
  }
  const run = executor ?? runCommandCode;
  const command = connector?.bin ?? 'command-code';
  const env = withPoolEnv(process.env, connector);
  const listArgs = ['--list-models'];
  const listed = await run({
    command, args: listArgs, env,
    timeoutMs: Number(connector?.modelDiscovery?.timeoutMs) || LIST_TIMEOUT_MS,
  });
  if (listed?.exitCode) throw new Error(`command-code --list-models exited ${listed.exitCode}`);
  const ids = parseDiscoveredModels(listed?.stdout ?? listed, connector?.modelDiscovery ?? {});
  if (!ids.length) throw new Error('command-code --list-models listed no model');

  const deadline = now() + budgetMs;
  const models = ids.map((id) => ({ id }));
  let next = 0;
  let answered = 0;
  let started = 0;
  const worker = async () => {
    while (next < models.length && now() < deadline) {
      const model = models[next++];
      started += 1;
      try {
        const probe = await run({
          command,
          args: ['-p', '--model', model.id, '--effort', EFFORT_PROBE_LEVEL, '--max-turns', '1',
            '--skip-onboarding', '--no-session', 'x'],
          env,
          timeoutMs: PROBE_TIMEOUT_MS,
        });
        const levels = parseEffortProbe(`${probe?.stderr ?? ''}\n${probe?.stdout ?? ''}`);
        if (levels) {
          model.reasoningLevels = levels;
          answered += 1;
        }
      } catch {
        // No answer: the connector's declared levels stay in charge for it.
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, models.length)) }, worker));
  // A model left unprobed or unanswered keeps the connector's declared levels;
  // the counts say how many, so a cut-short discovery is visible in the report.
  const probes = { total: models.length, answered, unanswered: started - answered, skippedForTime: models.length - started };
  return { command: [command, ...listArgs], models, probes };
}

export class CommandCodeMeterError extends MeterError {
  constructor(message, code, options = {}) {
    super(message, code, options); // no_auth | http | parse | network
    this.name = 'CommandCodeMeterError';
  }
}

function authPath({ env = process.env, home = os.homedir() } = {}) {
  const dir = env?.COMMANDCODE_HOME?.trim() || path.join(home, '.commandcode');
  return path.join(dir, 'auth.json');
}

export function loadApiKey(ctx) {
  const p = authPath(ctx);
  assertLoginAccess({ what: 'Reading the Command Code login file', path: p });
  if (!existsSync(p)) {
    throw new CommandCodeMeterError('Command Code not logged in. Run `cmd login`.', 'no_auth');
  }
  let raw;
  try {
    raw = JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    throw new CommandCodeMeterError('Command Code auth.json unreadable.', 'no_auth');
  }
  const key = typeof raw.apiKey === 'string' ? raw.apiKey.trim() : '';
  if (!key) {
    throw new CommandCodeMeterError('Command Code auth has no API key.', 'no_auth');
  }
  return key;
}

// --- pure decoders ---------------------------------------------------------------

export function parseCommandCodeCredits(body) {
  if (!body || typeof body !== 'object') {
    throw new CommandCodeMeterError('credits response missing body', 'parse');
  }
  const credits = body.credits;
  if (!credits || typeof credits !== 'object') {
    throw new CommandCodeMeterError('credits response missing credits object', 'parse');
  }
  const asCredit = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return {
    remaining: asCredit(credits.monthlyCredits),
    purchased: asCredit(credits.purchasedCredits) ?? 0,
    free: asCredit(credits.freeCredits) ?? 0,
    planId: typeof credits.planId === 'string' && credits.planId.trim() ? credits.planId.trim() : null,
  };
}

export function parseCommandCodeWindow(raw) {
  if (!raw || typeof raw !== 'object') return { utilization: null, resets_at: null };
  const used = Number(raw.used);
  const cap = Number(raw.cap);
  let utilization = null;
  if (Number.isFinite(used) && Number.isFinite(cap) && cap > 0) {
    utilization = Math.min(100, Math.max(0, (used / cap) * 100));
  }
  let resets_at = null;
  const resetAt = Number(raw.resetAt);
  if (Number.isFinite(resetAt) && resetAt > 0) {
    const iso = new Date(resetAt).toISOString();
    resets_at = Number.isNaN(Date.parse(iso)) ? null : iso;
  }
  return { utilization, resets_at };
}

export function parseCommandCodeWindows(body) {
  const empty = { utilization: null, resets_at: null };
  const limits = body?.windowLimits;
  if (!limits || typeof limits !== 'object') return { five_hour: empty, seven_day: empty };
  return {
    five_hour: parseCommandCodeWindow(limits.fiveHour),
    seven_day: parseCommandCodeWindow(limits.weekly),
  };
}

export function planMonthlyCredits(planId) {
  if (typeof planId !== 'string' || !planId.trim()) return null;
  const key = planId.trim().toLowerCase().replace(/_/g, '-');
  if (PLAN_CREDITS[key] !== undefined) return PLAN_CREDITS[key];
  const match = Object.keys(PLAN_NAMES)
    .sort((a, b) => b.length - a.length)
    .find((p) => key.startsWith(p));
  return match ? PLAN_CREDITS[match] ?? null : null;
}

export function parseCommandCodeSubscription(body) {
  const data = body?.data;
  const planId = typeof data?.planId === 'string' && data.planId.trim() ? data.planId.trim() : null;
  const periodEnd = data?.currentPeriodEnd;
  return {
    planId,
    plan_type: planId ? (PLAN_NAMES[planId.toLowerCase()] ?? planId) : null,
    currentPeriodEnd:
      typeof periodEnd === 'string' && Number.isFinite(Date.parse(periodEnd))
        ? new Date(periodEnd).toISOString()
        : null,
  };
}

/** Monthly window from remaining credits + plan allocation. */
export function computeMonthly({ credits, subscription }) {
  const planId = subscription.planId ?? credits.planId;
  const limit = planMonthlyCredits(planId);
  const remaining = credits.remaining;
  let used = null;
  let utilization = null;
  if (limit != null && limit > 0 && remaining != null) {
    used = Math.round(Math.max(0, limit - remaining) * 100) / 100;
    utilization = Math.min(100, Math.max(0, (used / limit) * 100));
  }
  return {
    monthly: { utilization, resets_at: subscription.currentPeriodEnd },
    monthly_quota: {
      used,
      limit,
      remaining: remaining == null ? null : Math.round(Math.max(0, remaining) * 100) / 100,
      unit: 'credits',
    },
    plan_type: subscription.plan_type,
  };
}

// --- live fetch -----------------------------------------------------------------

async function fetchJson(url, key) {
  if (badSignInKey(key)) throw new MeterError(BAD_SIGN_IN_KEY, 'no_auth');
  let res;
  try {
    res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${key}`,
        Accept: 'application/json',
        'User-Agent': 'bullswarm',
      },
    });
  } catch (err) {
    throw new CommandCodeMeterError(`Network error reaching Command Code billing: ${err.message}`, 'network');
  }
  const retryAfterMs = retryAfterMsFromHeaders(res.headers);
  let body = null;
  try {
    body = await res.json();
  } catch {
    /* leave null */
  }
  return { status: res.status, body, retryAfterMs };
}

/**
 * Provider meter. `pool` is the pool name (a pool object is accepted too);
 * `ctx.env` and `ctx.home` locate the CLI's auth.json and API base.
 */
export async function readUsage(pool = name, ctx = {}) {
  const poolName = typeof pool === 'string' ? pool : (pool?.name ?? name);
  const env = ctx.env ?? process.env;
  const key = loadApiKey({ env, home: ctx.home ?? os.homedir() });
  const base = (env?.COMMANDCODE_API_URL?.trim() || DEFAULT_API_BASE).replace(/\/$/, '');

  const creditsRes = await fetchJson(`${base}${CREDITS_PATH}`, key);
  if (creditsRes.status === 401 || creditsRes.status === 403) {
    throw new CommandCodeMeterError(`Command Code credits HTTP ${creditsRes.status}`, 'no_auth', {
      status: creditsRes.status,
      retryAfterMs: creditsRes.retryAfterMs,
    });
  }
  if (creditsRes.status < 200 || creditsRes.status >= 300) {
    throw new CommandCodeMeterError(`Command Code credits HTTP ${creditsRes.status}`, 'http', {
      status: creditsRes.status,
      retryAfterMs: creditsRes.retryAfterMs,
    });
  }

  const credits = parseCommandCodeCredits(creditsRes.body);
  const windows = parseCommandCodeWindows(creditsRes.body);

  let subscription = { planId: null, plan_type: null, currentPeriodEnd: null };
  try {
    const subRes = await fetchJson(`${base}${SUBSCRIPTIONS_PATH}`, key);
    if (subRes.status >= 200 && subRes.status < 300) {
      subscription = parseCommandCodeSubscription(subRes.body);
    }
  } catch {
    /* best-effort */
  }

  const monthly = computeMonthly({ credits, subscription });
  return {
    captured_at: new Date().toISOString(),
    pool: poolName,
    five_hour: windows.five_hour,
    seven_day: windows.seven_day,
    monthly: monthly.monthly,
    monthly_quota: monthly.monthly_quota,
    plan_type: monthly.plan_type,
  };
}
