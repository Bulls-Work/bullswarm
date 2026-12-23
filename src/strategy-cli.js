import { activeHold, parseHoldUntil, RESERVE_WINDOWS } from './lib/pool-limits.js';
import { markOutsideFalseFailures } from './workflow/outside-writes.js';
import { loadState, readArchivedDecisionLog, readDecisionLog, updateState, writeArchivedDecisionLog } from './lib/state.js';
import { latestPoolToggle, setPoolEnabled } from './lib/pool-toggle.js';
import { loadConnectors, loadPoolProviders, buildPools, buildPoolsLive, poolEnabled } from './lib/config.js';
import { activeAuthHolds, authHoldOwners, clearAuthHolds } from './lib/auth-hold.js';
import { errorHoldOf } from './lib/error-hold.js';
import { providerFor } from './lib/providers.js';
import { getAllMeterReadings } from './meters/registry.js';
import { PACING_WINDOWS } from './meters/framework.js';
import {
  discoverAllModels, buildStrategy, normalizeExcludedModels, resolveDispatchModel,
  selectedModelsForTier, setModelTierSelection, STRATEGY_TIERS,
  disabledModelsForPool, setModelDisabled,
  getStrategyReasoning, setStrategyReasoning, clearStrategyReasoning,
  reasoningEffective, assertReasoningTier, assertReasoningLevel,
  rungsFor, setRung, configuredModel, formatRungEvidence,
  TIER_LANES, clearTierAssignment, applyRecommendedReasoning, getRecommendedReasoning,
  sortLegacyPins, dropStrategyReport, releaseAppliedPins, pinRung,
  FREE_MODEL_SETTINGS, freeModelsBanned, freeModelsView, setFreeModels, resetFreeModels,
  planExclusionsForPool, clearPlanExcludedModels,
  needsNewPoolDiscovery, seedCandidatePool, seedNewPoolRungs, applyNewPoolSeeds,
} from './lib/strategy.js';
import {
  connectorReasoningLevels, isReasoningLevel, REASONING_LEVELS, resolveReasoningLevel,
} from './lib/reasoning.js';
import { pickPool } from './lib/route.js';
import { meterSignInDead, meterSignInText } from './workflow/dispatch-pools.js';
import { attachForecast, inflightPenaltyFrom } from './lib/forecast.js';
import { expectedMinutesFor } from './lib/spend.js';
import { helpText, usageLine } from './help.js';
import { flagName, unknownFlagExit } from './lib/cli-flags.js';
import { UsageFault, reportUsageError } from './lib/json-usage-error.js';
import { startStrategyDashboard } from './strategy-dashboard.js';
import { loadOpenRouterCatalog } from './lib/openrouter-models.js';
import { loadEpochBenchmarks, rungEvidence } from './lib/epoch-benchmarks.js';
import { priceFor } from './lib/prices.js';
import { formatMoney } from './lib/usage-basis.js';
import { poolLabel, resolvePoolId, withPoolLabel, withPoolLabels } from './lib/pool-labels.js';
import { connectorCopyWarnings, inspectConnectorCopies } from './lib/connector-copies.js';
import { lanesOf, parseLanesArg, resolvePoolLanes, rungLanesFor, rungServesLane, setLaneOverride } from './lib/pool-lanes.js';

// Strategy operates on what ships with the package plus what the operator
// installed, so the packaged tiers load here even under node:test, where the
// loader otherwise hides them so a fixture home stays isolated.
const PACKAGED = Object.freeze({ packaged: true });

function parseFlags(argv) {
  const flags = { rest: [], _flags: [] };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) { flags.rest.push(token); continue; }
    const seen = flagName(token);
    if (seen && !flags._flags.includes(seen)) flags._flags.push(seen);
    const [raw, inline] = token.slice(2).split(/=(.*)/s, 2);
    if (inline !== undefined) flags[raw] = inline;
    else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) flags[raw] = argv[++i];
    else flags[raw] = true;
  }
  return flags;
}

// The help path whose usage line explains this strategy verb, or null when
// the verb has no help node — cmdStrategy already answers those with the full
// command list and exit 2.
function strategyHelpPath(sub, opts) {
  if (sub === 'auto') {
    const mode = opts.rest[0];
    return ['status', 'off'].includes(mode) ? ['strategy', 'auto', mode] : ['strategy', 'auto'];
  }
  const LEAVES = [
    'tui', 'inventory', 'routes', 'set-provider', 'set-model', 'reset-tier', 'release-pool',
    'set-reasoning', 'rungs', 'set-rung', 'reset-reasoning', 'configure',
    'refresh', 'recommend', 'apply', 'show', 'assign', 'clear-assignment',
    'exclude-model', 'include-model', 'set-subscription', 'set-free',
    'hold', 'unhold', 'set-reserve', 'set-lanes', 'recheck-not-produced',
  ];
  return LEAVES.includes(sub) ? ['strategy', sub] : null;
}

function numberOrNull(value, label) {
  if (value === undefined) return undefined;
  if (value === 'unknown' || value === 'null') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${label} must be a non-negative number or unknown`);
  return n;
}

/**
 * `--quota-window` is no longer a free-text label: it selects the window that
 * PACES this pool (src/meters/framework.js pacingWindowFor), so a value
 * pacing cannot act on is refused instead of being stored and ignored.
 * `unknown`/`null` clears it, exactly like the price flags, which is the way
 * back for a pre-0.28.1 label that is neither window.
 */
function quotaWindowValue(value) {
  if (value === undefined) return undefined;
  if (value === 'unknown' || value === 'null') return null;
  const name = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!PACING_WINDOWS.includes(name)) {
    throw new Error(
      `--quota-window must be ${PACING_WINDOWS.join(' or ')} (or unknown to clear)`,
    );
  }
  return name;
}

/**
 * `--resets-at` declares WHEN this pool's quota window ends, for a provider
 * that reports usage but no reset (a relay wallet that reports only used USD).
 * Stored as ISO-8601; pacing rolls it forward one window at a time once it
 * passes (src/meters/framework.js rollResetForward) and labels the result
 * declared-reset. `unknown`/`null` clears it. A provider-reported reset is
 * never overridden by this.
 */
function resetsAtValue(value) {
  if (value === undefined) return undefined;
  if (value === 'unknown' || value === 'null') return null;
  const ms = typeof value === 'string' ? Date.parse(value.trim()) : NaN;
  if (!Number.isFinite(ms)) {
    throw new Error(
      '--resets-at must be an ISO-8601 date-time such as 2026-09-17T01:46:01Z (or unknown to clear)',
    );
  }
  return new Date(ms).toISOString();
}

function refreshHoursValue(value) {
  const hours = Number(value ?? 24);
  if (!Number.isFinite(hours) || hours <= 0) throw new Error('refresh-hours must be a positive number');
  return hours;
}

function subscriptionValueText(sub) {
  const monthly = sub?.monthlyPriceUsd;
  const included = sub?.includedValueUsd;
  const basis = sub?.priceBasis ?? sub?.priceSource ?? 'declared subscription';
  if (monthly != null && included != null) {
    return `${formatMoney(monthly)}/mo → ${formatMoney(included)} included (${basis})`;
  }
  if (monthly != null) {
    return `${formatMoney(monthly)}/mo · included value unavailable (${basis})`;
  }
  return sub?.priceReason
    ?? 'price unavailable: no published or operator-declared monthly price'
    + ' (use strategy set-subscription --monthly-usd)';
}

/**
 * ` · max reasoning — no gpt-6 terra yet, newest generation preferred` for a
 * suggestion that carries a level and a reason (a newest-generation
 * fallback); empty for an ordinary one.
 */
export function fallbackNote(recommended) {
  const { level, why } = fallbackParts(recommended);
  return why ? `${level} — ${why}` : '';
}

function fallbackParts(recommended) {
  if (!recommended?.why) return { level: '', why: '' };
  return {
    level: recommended.reasoning ? ` · ${recommended.reasoning} reasoning` : '',
    why: recommended.why,
  };
}

// A copy of a packaged connector an older install left in <home>/connectors/
// that is not the package (src/lib/connector-copies.js), one line each.
function copyWarnings(bullswarmDir) {
  try {
    return connectorCopyWarnings(inspectConnectorCopies(bullswarmDir));
  } catch {
    return [];
  }
}

/**
 * `pinned to claude-code/claude-opus-5 by you · high dispatches go there while
 * it is available · strategy clear-assignment high removes it`. A pin
 * overrides the pace pick for its tier, so it names who made it and how it
 * goes away; one an earlier setup wrote goes on the next apply.
 */
export function pinLine(tier, pin) {
  const target = `${pin.pool}/${pin.model}`;
  const by = pin.source === 'apply' ? ' by an earlier setup' : pin.source === 'user' ? ' by you' : '';
  const removal = pin.source === 'apply'
    ? 'the next strategy apply removes it'
    : `strategy clear-assignment ${tier} removes it`;
  return `pinned to ${target}${by} · ${tier} dispatches go there while it is available · ${removal}`;
}

/**
 * `unranked: 312 models (command-code 180, opencode 130, grok 2) · never
 * recommended · strategy show --json lists them`. A pool with no family rules
 * can list hundreds of models, so people get the count; --json keeps the list.
 */
export function unrankedLine(unranked = []) {
  if (!unranked.length) return null;
  const counts = new Map();
  for (const entry of unranked) counts.set(entry.pool, (counts.get(entry.pool) ?? 0) + 1);
  const pools = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([pool, count]) => `${pool} ${count}`).join(', ');
  const noun = unranked.length === 1 ? 'model' : 'models';
  return `unranked: ${unranked.length} ${noun} (${pools}) · never recommended · strategy show --json lists them`;
}

/**
 * `free models: never (all pools)` / `free models: allow (all pools) · openrouter: never`,
 * from the home's current state, which a cached report may predate.
 */
export function freeModelsLine(strategy = {}) {
  const view = freeModelsView(strategy);
  const pools = Object.entries(view.pools).map(([pool, value]) => `${pool}: ${value}`);
  return `free models: ${view.default} (all pools)${pools.length ? ` · ${pools.join(' · ')}` : ''}`;
}

/**
 * `not in plan: command-code: gpt-6-astra` — models a pool's plan refused
 * (failure kind model-not-in-plan), from current state. The pool itself stays
 * offered with its other models.
 */
export function notInPlanLine(strategy = {}) {
  const pools = Object.keys(strategy?.planExcludedModels ?? {})
    .map((pool) => [pool, planExclusionsForPool(strategy, pool).map((entry) => entry.model)])
    .filter(([, models]) => models.length)
    .map(([pool, models]) => `${pool}: ${models.join(', ')}`);
  return pools.length ? `not in plan: ${pools.join(' · ')} (strategy include-model <model> clears it)` : null;
}

function render(report, reasoning = null, copies = [], pins = {}, free = null, notInPlan = null) {
  const lines = [`bullswarm strategy · ${report.capturedAt}`, '', 'subscriptions:'];
  for (const sub of report.subscriptions) {
    const value = subscriptionValueText(sub);
    // Which window paces this pool is the difference between "behind" and
    // "overspent" for the same reading, so the line names it.
    const paced = sub.pacingWindow ? `${sub.pacingWindow} ` : '';
    // A reset the operator declared (the provider reported none) is named so
    // the surplus is read as running to that date, not a provider's.
    const reset = sub.resetSource === 'declared' ? ` · declared reset ${sub.resetsAt}` : '';
    lines.push(`  ${sub.pool}: ${sub.plan ?? 'plan unknown'} · ${value} · ${paced}${sub.usedPct ?? '?'}% used · surplus ${sub.surplus ?? '?'}${reset}`);
  }
  lines.push('', 'tier suggestions:');
  for (const [tier, suggestion] of Object.entries(report.suggestions)) {
    const recommended = suggestion.recommended ?? null;
    // The pin in force now, from state: the report's copy is as old as the report.
    const pin = pins?.[tier] ?? null;
    // `medium: codex/gpt-6-luna · max reasoning (best now; routing picks by
    // spare quota) — no gpt-6 …`. The suggestion is never a pin: each dispatch
    // picks its pool by spare quota, and only a pin overrides that.
    const { level, why } = fallbackParts(recommended);
    const note = pin ? ' (best now)' : ' (best now; routing picks by spare quota)';
    const none = suggestion.signedOut?.length
      ? `no model to recommend: signed out: ${suggestion.signedOut.join(', ')} (bullswarm doctor names the sign-in command)`
      : 'no classified model';
    lines.push(`  ${tier}: ${recommended ? `${recommended.pool}/${recommended.model}${level}${note}` : none}`
      + `${why ? ` — ${why}` : ''}`);
    if (pin) lines.push(`    ${pinLine(tier, pin)}`);
    // A pool left with only free models for the tier while free models are
    // off for it: `    echo: free models are off for echo`.
    for (const [pool, tiers] of Object.entries(report.providerSuggestions ?? {})) {
      if (tiers?.[tier]?.ineligible) lines.push(`    ${pool}: ${tiers[tier].ineligible}`);
    }
    // Another pool's own pick for this tier that is a fallback too: its rung
    // gets the level on apply, so it is named even when it is not best now.
    for (const [pool, tiers] of Object.entries(report.providerSuggestions ?? {})) {
      const own = tiers?.[tier]?.recommended;
      if (!own?.why || pool === recommended?.pool) continue;
      lines.push(`    ${pool} rung: ${own.model}${fallbackNote(own)}`);
    }
    lines.push(`    ${suggestion.basis}`);
  }
  // A model the CLI listed that no family rule or profile classifies yet: it
  // is counted here instead of vanishing, and never suggested for a tier.
  const unranked = unrankedLine(report.unranked);
  if (unranked) lines.push('', unranked);
  lines.push('', `excluded models: ${report.excludedModels?.length ? report.excludedModels.join(', ') : 'none'}`);
  if (free) lines.push(free);
  if (notInPlan) lines.push(notInPlan);
  if (reasoning) lines.push('', ...reasoningLines(reasoning));
  if (copies.length) {
    lines.push('', 'connector copies that differ from the package (bullswarm doctor has the fix):',
      ...copies.map((line) => `  ${line}`));
  }
  lines.push('', 'Use --json for models, pricing sources, benchmarks, and caveats.');
  return lines.join('\n');
}

// Reasoning depth is a routing fact, so the human report states both what the
// user configured and what each pool would actually receive — a configured
// level a CLI cannot express is visible here, not only in --json.
function reasoningLines(reasoning) {
  // A null level means two different things: the CLI takes no reasoning flag,
  // or someone answered `default` on purpose. Say which.
  const configured = (pool, tier) => reasoning.pools?.[pool]?.[tier] ?? reasoning.tiers?.[tier] ?? null;
  const cell = (pool, tier, entry) => {
    const source = entry?.source ?? 'none';
    if (entry?.level) return `${entry.level} (${source})`;
    if (configured(pool, tier) === 'default' && source !== 'unsupported' && source !== 'skipped-model') {
      return `CLI decides (${source})`;
    }
    return `\u2014 (${source})`;
  };
  const lines = ['reasoning levels:'];
  lines.push(`  configured tiers: ${STRATEGY_TIERS
    .map((tier) => `${tier}=${reasoning.tiers?.[tier] ?? 'connector default'}`).join(' \u00b7 ')}`);
  for (const [pool, tiers] of Object.entries(reasoning.pools ?? {})) {
    // A level the recommendation wrote is named as such: it is replaced by
    // the next apply, where an operator's own level is not.
    const mark = (tier) => (reasoning.recommended?.[pool]?.[tier]?.level === tiers[tier] ? ' (recommendation)' : '');
    lines.push(`  ${pool} override: ${STRATEGY_TIERS.filter((tier) => tiers[tier])
      .map((tier) => `${tier}=${tiers[tier]}${mark(tier)}`).join(' \u00b7 ')}`);
  }
  for (const [pool, byModel] of Object.entries(reasoning.models ?? {})) {
    for (const [model, tiers] of Object.entries(byModel)) {
      lines.push(`  ${pool}/${model} override: ${STRATEGY_TIERS.filter((tier) => tiers[tier])
        .map((tier) => `${tier}=${tiers[tier]}`).join(' \u00b7 ')}`);
    }
  }
  const width = Math.max(0, ...Object.keys(reasoning.effective ?? {}).map((pool) => pool.length));
  for (const [pool, tiers] of Object.entries(reasoning.effective ?? {})) {
    lines.push(`  ${pool.padEnd(width)}  ${STRATEGY_TIERS
      .map((tier) => `${tier}=${cell(pool, tier, tiers[tier])}`).join(' \u00b7 ')}`);
  }
  return lines;
}

// The human `strategy show`/`refresh` text, read against the home's current
// state: reasoning levels, connector copies, and the pins in force.
function humanReport(report, bullswarmDir) {
  const strategy = loadState(bullswarmDir).strategy ?? {};
  const pins = strategy.assignments ?? {};
  return withPoolLabels(render(report, reasoningReport(bullswarmDir), copyWarnings(bullswarmDir), pins,
    freeModelsLine(strategy), notInPlanLine(strategy)), bullswarmDir);
}

function reasoningReport(bullswarmDir) {
  const state = loadState(bullswarmDir);
  const connectors = loadConnectors(bullswarmDir, PACKAGED);
  const pools = Object.values(connectors)
    .map((connector) => ({ name: connector.name, connector }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return {
    ...getStrategyReasoning(state.strategy),
    recommended: getRecommendedReasoning(state.strategy),
    effective: reasoningEffective(pools, state.strategy ?? {}),
  };
}

// An agent-authored strategy document is validated in full before anything is
// written, so a typo in one tier cannot leave half a policy applied. `null`
// removes a level, which is how a document expresses "back to the default".
function validateReasoningSection(section, connectors) {
  if (section == null) return null;
  const levels = [...REASONING_LEVELS, 'default'].join(', ');
  if (typeof section !== 'object' || Array.isArray(section)) {
    throw new Error('reasoning must be an object with optional tiers and pools maps');
  }
  const tierMap = (value, label) => {
    if (value == null) return {};
    if (typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`${label} must map high, medium, or low to a reasoning level`);
    }
    const out = {};
    for (const [tier, level] of Object.entries(value)) {
      if (!STRATEGY_TIERS.includes(tier)) {
        throw new Error(`${label}.${tier} is not an effort tier (${STRATEGY_TIERS.join(', ')})`);
      }
      if (level === null) { out[tier] = null; continue; }
      if (!isReasoningLevel(level)) throw new Error(`${label}.${tier} must be ${levels}`);
      out[tier] = level;
    }
    return out;
  };
  const pools = {};
  if (section.pools != null) {
    if (typeof section.pools !== 'object' || Array.isArray(section.pools)) {
      throw new Error('reasoning.pools must map a pool name to its tier levels');
    }
    for (const [pool, value] of Object.entries(section.pools)) {
      if (!connectors[pool]) throw new Error(`unknown pool "${pool}"`);
      pools[pool] = tierMap(value, `reasoning.pools.${pool}`);
    }
  }
  const models = {};
  if (section.models != null) {
    if (typeof section.models !== 'object' || Array.isArray(section.models)) {
      throw new Error('reasoning.models must map a pool name to { model: tier levels }');
    }
    for (const [pool, byModel] of Object.entries(section.models)) {
      if (!connectors[pool]) throw new Error(`unknown pool "${pool}"`);
      if (!byModel || typeof byModel !== 'object' || Array.isArray(byModel)) {
        throw new Error(`reasoning.models.${pool} must map a model id to its tier levels`);
      }
      for (const [model, value] of Object.entries(byModel)) {
        (models[pool] ??= {})[model] = tierMap(value, `reasoning.models.${pool}.${model}`);
      }
    }
  }
  return { tiers: tierMap(section.tiers, 'reasoning.tiers'), pools, models };
}

function applyReasoningSection(strategy, reasoning) {
  if (!reasoning) return;
  for (const [tier, level] of Object.entries(reasoning.tiers)) {
    setStrategyReasoning(strategy, { tier, level, pool: null });
  }
  for (const [pool, tiers] of Object.entries(reasoning.pools)) {
    for (const [tier, level] of Object.entries(tiers)) {
      setStrategyReasoning(strategy, { tier, level, pool });
    }
  }
  for (const [pool, byModel] of Object.entries(reasoning.models ?? {})) {
    for (const [model, tiers] of Object.entries(byModel)) {
      for (const [tier, level] of Object.entries(tiers)) {
        setStrategyReasoning(strategy, { tier, level, pool, model });
      }
    }
  }
}

function reasoningFlag(value, sub) {
  if (value === undefined) return null;
  if (typeof value !== 'string') throw new UsageFault('missing or invalid arguments', usageLine(['strategy', sub]));
  return value.trim().toLowerCase();
}

function strategyUsage() {
  return helpText(['strategy']);
}

// The synopsis is never hand-typed here: src/help.js owns it and the drift
// guard in tests/help.test.js proves it.
function rungUsage(missing) {
  return `${missing}: ${usageLine(['strategy', 'set-rung'])}`;
}

/**
 * A pool's label for progress lines: its owning provider's displayName, with
 * the pool's `:<suffix>` in parentheses; the pool name when no provider owns it.
 */
function providerLabel(name, providers, bullswarmDir) {
  const pool = String(name ?? '');
  const configured = poolLabel(pool, bullswarmDir);
  if (configured !== pool) return configured;
  const owner = providerFor(providers, pool);
  if (!owner?.displayName) return pool;
  return pool === owner.name ? owner.displayName : `${owner.displayName} (${pool.slice(owner.name.length + 1)})`;
}

export async function refreshStrategy(bullswarmDir, {
  executor, providerExecutors, loaderOpts = PACKAGED, getReadings = getAllMeterReadings, onProgress = () => {},
  useOpenRouter = false, openRouterCatalog = null, openRouterLoader = loadOpenRouterCatalog,
} = {}) {
  const state = loadState(bullswarmDir);
  const { connectors, providers } = loadPoolProviders(bullswarmDir, loaderOpts);
  const providerCount = Object.keys(connectors).length;
  onProgress(`[0/${providerCount}] Preparing provider usage checks`);
  const { pools } = await buildPoolsLive(bullswarmDir, Date.now(), {
    ...loaderOpts,
    getReadings,
    onProviderProgress: ({ stage, pool, index, completed, total }) => {
      onProgress(stage === 'start'
        ? `[${index}/${total}] Checking usage for ${providerLabel(pool, providers, bullswarmDir)}`
        : `[${completed}/${total}] Usage checked for ${providerLabel(pool, providers, bullswarmDir)}`);
    },
  });
  onProgress('Discovering available models');
  const discoveries = await discoverAllModels(connectors, {
    providers,
    ...(executor ? { executor } : {}),
    ...(providerExecutors ? { providerExecutors } : {}),
  });
  let externalCatalog = openRouterCatalog;
  if (useOpenRouter && !externalCatalog) {
    onProgress('Downloading the public Bullswarm benchmark datapack');
    externalCatalog = await openRouterLoader({ bullswarmDir, force: true });
  }
  onProgress('Comparing capability, quality, budget, and quota');
  const built = buildStrategy({
    connectors, pools, state, discoveries, openRouterCatalog: externalCatalog,
  });
  const report = resolveReportPrices(built, state);
  // Under the lock (S5): discovery and live meter calls above take seconds, so
  // the copy loaded at the top of this function is stale by now. Only the two
  // report fields (plus initial rungs for any pool brand-new to an already
  // configured home) are written, onto a FRESH load — a `strategy set-provider`
  // that landed meanwhile survives. The report being replaced is the only
  // record of which pins an earlier apply wrote, so those are sorted first.
  updateState(bullswarmDir, (fresh) => {
    fresh.strategy ??= {};
    sortLegacyPins(fresh.strategy);
    seedNewPoolRungs(fresh, report, pools, {
      via: 'strategy-refresh',
      reason: 'new pool seeded with provider suggestions on first refresh',
    });
    for (const tier of STRATEGY_TIERS) {
      if (report.suggestions?.[tier]) report.suggestions[tier].assignment = fresh.strategy.assignments?.[tier] ?? null;
    }
    fresh.strategy.lastReport = report;
    fresh.strategy.lastRefreshedAt = report.capturedAt;
  });
  return report;
}

function resolveReportPrices(report, state) {
  const subscriptions = state?.strategy?.subscriptions ?? {};
  return {
    ...report,
    subscriptions: (report.subscriptions ?? []).map((entry) => {
      const resolved = priceFor(entry.pool, { subscriptions });
      if (resolved) {
        return {
          ...entry,
          ...resolved,
          valueMultiple: resolved.monthlyPriceUsd > 0 && resolved.includedValueUsd != null
            ? Math.round((resolved.includedValueUsd / resolved.monthlyPriceUsd) * 100) / 100
            : null,
          priceSource: resolved.source,
          priceUpdatedAt: resolved.updatedAt,
          priceBasis: resolved.basis,
          priceReason: null,
        };
      }
      // Connector metadata predates the table and remains valid when the
      // operator has not explicitly overridden its price fields.
      const override = subscriptions[entry.pool];
      const suppressConnector = override && (
        Object.prototype.hasOwnProperty.call(override, 'monthlyPriceUsd')
        || Object.prototype.hasOwnProperty.call(override, 'includedValueUsd')
      );
      if (!suppressConnector && entry.monthlyPriceUsd != null) {
        return {
          ...entry,
          priceSource: entry.valueSource ?? 'connector',
          priceUpdatedAt: null,
          priceBasis: 'connector-declared subscription price',
          priceReason: null,
        };
      }
      return {
        ...entry,
        monthlyPriceUsd: null,
        includedValueUsd: null,
        valueMultiple: null,
        priceSource: null,
        priceUpdatedAt: null,
        priceBasis: null,
        priceReason: 'price unavailable: no published or operator-declared monthly price',
      };
    }),
  };
}

function modelsForPool(pool, discovery, state) {
  const providerId = pool.connector?.profile?.providerId ?? null;
  const modelIndex = pool.connector?.spawn?.cmd?.indexOf('--model') ?? -1;
  const configured = modelIndex >= 0 ? pool.connector.spawn.cmd[modelIndex + 1] ?? null : null;
  let models = discovery?.models ?? [];
  if (providerId) {
    const prefix = `${providerId}/`;
    models = models.filter((model) => model.id.startsWith(prefix) || model.id === configured);
  }
  const explicit = state.strategy?.modelTiers?.[pool.name] ?? {};
  const disabledModels = disabledModelsForPool(state.strategy, pool.name);
  const freeBanned = freeModelsBanned(state.strategy, pool.name);
  return models.map((model) => {
    const tiers = STRATEGY_TIERS.filter((tier) => (explicit[model.id] ?? []).includes(tier));
    const disabled = disabledModels.includes(model.id.toLowerCase());
    // A free model under `strategy set-free never` runs on no tier.
    const freeOff = freeBanned && model.free === true;
    const effectiveTiers = disabled || freeOff ? [] : STRATEGY_TIERS.filter((tier) => (
      (state.strategy?.configuredTiers ?? []).includes(tier) ? tiers.includes(tier) : model.tier === tier
    ));
    return { ...model, tiers, effectiveTiers, disabled, ...(freeOff ? { freeOff } : {}) };
  });
}

// --- rungs -------------------------------------------------------------------
// One read/write view over the two halves of a tier choice: which model runs
// and how hard it thinks. Reading never spawns discovery — a rung table is
// assembled from persisted state, the connector files, and the decision log.

/**
 * The dated benchmark datapack, when it is installed. A missing or unreadable
 * datapack is not an error here: every rung simply reports `no evidence`.
 */
export async function loadRungEvidence(bullswarmDir) {
  try {
    // Offline on purpose: a rung table is a read-only view, so it uses the
    // cached or bundled datapack and never downloads one. Refreshing the
    // datapack is scripts/refresh-epoch-benchmarks.mjs's job.
    const datapack = await loadEpochBenchmarks({ bullswarmDir, fetchImpl: null });
    if (!datapack) return null;
    return { datapack, rungEvidence };
  } catch {
    return null;
  }
}

/** Every rung, or one pool's rungs. Read-only: no discovery, no meter calls. */
export async function rungRows(bullswarmDir, { pool = null, loaderOpts = PACKAGED } = {}) {
  const { state, connectors, pools } = buildPools(bullswarmDir, Date.now(), {}, loaderOpts);
  if (pool != null && !connectors[pool]) throw new Error(`unknown pool "${pool}"`);
  return rungsFor({
    pools,
    connectors,
    strategy: state.strategy ?? {},
    decisionLog: readDecisionLog(bullswarmDir, state),
    evidence: await loadRungEvidence(bullswarmDir),
    pool,
  });
}

/**
 * The models set-rung will accept without --force: whatever the last
 * persisted discovery report saw for this pool, plus what the connector file
 * itself declares. `configure` refreshes a cold cache through
 * loadStrategyInventory(); set-rung deliberately does not, so writing one
 * rung can never fan out into live CLI calls.
 */
function cachedPoolModels(state, connector) {
  const cached = state.strategy?.lastReport?.discoveries?.[connector.name]?.models ?? [];
  return [...new Set([
    ...cached.map((model) => model.id),
    ...(connector.knownModels ?? []),
    configuredModel(connector),
  ].filter(Boolean))];
}

function rungEvidenceCell(evidence) {
  return formatRungEvidence(evidence) || 'no evidence';
}

function rungRecordCell(record) {
  if (!record?.dispatches) return 'no dispatches';
  return [
    `${record.dispatches} dispatch${record.dispatches === 1 ? '' : 'es'}`,
    record.medianMinutes != null ? `p50 ${record.medianMinutes}m` : 'p50 unknown',
    record.okShare != null ? `${Math.round(record.okShare * 100)}% ok` : 'ok unknown',
  ].join(' · ');
}

// A configured level the connector cannot express is a routing fact, so the
// cell says what was actually applied and who decided it — never the level
// someone asked for.
function rungReasoningCell(reasoning) {
  if (reasoning?.applied) {
    return `${reasoning.applied} (${reasoning.source})${reasoning.clamped ? ', clamped' : ''}`;
  }
  return `— (${reasoning?.source ?? 'none'})`;
}

export function renderRungs(rows) {
  if (!rows.length) {
    return 'no rungs yet: enable a provider pool and configure an effort tier '
      + '(strategy set-model or strategy apply --yes), then run strategy rungs again.';
  }
  const header = ['pool', 'tier', 'model', 'reasoning', 'evidence', 'record'];
  const body = rows.map((row) => [
    row.pool,
    row.tier,
    (row.model ?? `— (${row.modelSource})`) + (row.lanes ? ` [${row.lanes.join(',')} only]` : ''),
    rungReasoningCell(row.reasoning),
    rungEvidenceCell(row.evidence),
    rungRecordCell(row.record),
  ]);
  const widths = header.map((label, index) => Math.max(
    label.length,
    ...body.map((cells) => cells[index].length),
  ));
  const line = (cells) => cells
    .map((cell, index) => (index === cells.length - 1 ? cell : cell.padEnd(widths[index])))
    .join('  ')
    .trimEnd();
  return [line(header), ...body.map(line)].join('\n');
}

// What each selected model would be sent on each of its tiers, resolved with
// the model so a per-model level, a clamp, or a skipped model shows as it will run.
function withModelReasoning(model, pool, strategy) {
  const tiers = model.disabled ? [] : (model.effectiveTiers ?? []);
  if (!tiers.length) return model;
  const reasoning = {};
  for (const tier of tiers) {
    const resolved = resolveReasoningLevel({ connector: pool.connector ?? pool, tier, model: model.id, strategy });
    reasoning[tier] = { level: resolved.applied, source: resolved.source };
  }
  return { ...model, reasoning };
}

export function strategyInventory({ pools, state, report, evidence = null }) {
  const visible = pools
    .filter((pool) => !(pool.testFixture === true && pool.enabled === false))
    .sort((a, b) => a.name.localeCompare(b.name));
  const providers = visible
    .map((pool) => ({
      name: pool.name,
      enabled: pool.enabled !== false,
      // Who last turned this pool on or off, when and why (pool-toggle.js).
      toggle: pool.toggle ?? latestPoolToggle(state, pool.name),
      usedPct: pool.usedPct ?? null,
      surplus: pool.pace ?? null,
      // The window `usedPct` and `surplus` are measured in, and that routing
      // paces this pool by (weekly | monthly | null = weekly-first default).
      pacingWindow: pool.pacingWindow ?? null,
      // How many agents this pool is running right now, across every
      // Bullswarm process — the same count `bullswarm pools` reports.
      inflight: pool.inflight?.count ?? 0,
      projectedFiveHourPct: pool.projectedFiveHourPct ?? null,
      meterSource: pool.meterSource,
      lanes: lanesOf(pool, []),
      // 'override' when strategy set-lanes chose them, else 'connector'.
      lanesSource: pool.lanesSource ?? 'connector',
      capabilities: pool.capabilities ?? [],
      // The levels the setup screen offers when you change a tier's reasoning.
      reasoningLevels: connectorReasoningLevels(pool.connector ?? pool),
      models: modelsForPool(pool, report.discoveries?.[pool.name], state)
        .map((model) => withModelReasoning(model, pool, state.strategy ?? {})),
    }));
  const routes = {};
  for (const tier of STRATEGY_TIERS) {
    // No report yet: fall back to the derived tier -> lane map (C1) rather than
    // a third hand-written copy of it. Capabilities stay empty here on purpose
    // — with no suggestions to read, the preview must not invent requirements
    // that would make every pool look ineligible.
    const context = report.suggestions?.[tier]?.requirements
      ?? { lane: TIER_LANES[tier], capabilities: [] };
    const assignment = state.strategy?.assignments?.[tier] ?? null;
    // The same exclusion as a dispatch (dispatch-pools.js preparePools): a
    // pool whose latest meter read says its sign-in failed is no tier's route.
    // ... and a pool whose rung for this tier serves other lanes (set-rung --lanes).
    const candidates = pools.filter((pool) => !meterSignInDead(pool)
      && rungServesLane({ ...pool, strategyRungLanes: state.strategy?.rungLanes }, tier, context.lane)).map((pool) => ({
      ...pool,
      modelPolicy: resolveDispatchModel(pool.connector ?? pool, tier, {
        assignment,
        excludedModels: [
          ...(state.strategy?.excludedModels ?? []),
          ...disabledModelsForPool(state.strategy, pool.name),
        ],
        allowedModels: selectedModelsForTier(state.strategy, pool.name, tier),
        excludeFree: freeModelsBanned(state.strategy, pool.name),
      }),
    }));
    // Not pre-filtered on modelPolicy.eligible: pickPool applies that filter
    // itself and needs the rejects to tell an empty candidate list caused by
    // the tier allow-list apart from one caused by capabilities (D7).
    const route = pickPool(context.lane, candidates, {
      requiredCapabilities: context.capabilities,
      preferredPool: assignment?.pool ?? null,
      effortTier: tier,
      // The preview routes on the same forecast a real dispatch would (the
      // caller attaches it to `pools` before building the inventory), so the
      // control center never shows a pick the next dispatch would not make.
      candidateMinutes: expectedMinutesFor({ lane: context.lane, effort: tier }, {
        decisionLog: state.decisionLog ?? [],
      }).minutes,
      inflightPenaltyPct: inflightPenaltyFrom(state),
    });
    // The tier's pin, when a person set one; null means the pool below was
    // picked by spare quota, as every unpinned dispatch is.
    const pin = assignment
      ? { pool: assignment.pool, model: assignment.model, source: assignment.source ?? null }
      : null;
    if (!route.pick) {
      const dead = pools.filter((pool) => meterSignInDead(pool)).map((pool) => `${pool.name} ${meterSignInText(pool)}`);
      const reason = dead.length ? `${route.why}; ${dead.join('; ')}` : route.why;
      routes[tier] = { lane: context.lane, pool: null, model: null, reasoning: null, pin, reason };
      continue;
    }
    const picked = route.pick.connector;
    const model = picked.modelPolicy?.model ?? null;
    // Report the depth the picked pool would actually receive, including the
    // selected model, so a skipped or clamped level is visible in the route.
    const reasoning = resolveReasoningLevel({
      connector: picked.connector ?? picked, tier, model, strategy: state.strategy ?? {},
    });
    routes[tier] = {
      lane: context.lane,
      pool: route.pick.pool,
      model,
      surplus: picked.pace ?? null,
      reasoning: { level: reasoning.applied, source: reasoning.source },
      pin,
      reason: route.why,
    };
  }
  return {
    schemaVersion: 'bullswarm.strategy.inventory.v1',
    capturedAt: report.capturedAt,
    configuredTiers: state.strategy?.configuredTiers ?? [],
    providers,
    routes,
    // The same rows `strategy rungs` prints, so one inventory call answers
    // both "what would route" and "what did each rung actually cost".
    rungs: rungsFor({
      pools: visible,
      strategy: state.strategy ?? {},
      decisionLog: state.decisionLog ?? [],
      evidence,
    }),
    reasoning: {
      ...getStrategyReasoning(state.strategy),
      effective: reasoningEffective(visible, state.strategy ?? {}),
    },
    recommendations: report.providerSuggestions ?? {},
    openRouter: report.openRouter ?? null,
    excludedModels: normalizeExcludedModels(state.strategy?.excludedModels),
  };
}

export async function loadStrategyInventory(bullswarmDir, {
  force = false, executor, getReadings = getAllMeterReadings, onProgress = () => {},
  useOpenRouter = false, openRouterCatalog = null, openRouterLoader = loadOpenRouterCatalog,
} = {}) {
  let state = loadState(bullswarmDir);
  const report = force || !state.strategy?.lastReport
    ? await refreshStrategy(bullswarmDir, {
      executor, getReadings, onProgress, useOpenRouter, openRouterCatalog, openRouterLoader,
    })
    : state.strategy.lastReport;
  state = loadState(bullswarmDir);
  const { pools } = buildPools(bullswarmDir, Date.now(), {}, PACKAGED);
  const subscriptions = Object.fromEntries((report.subscriptions ?? []).map((entry) => [entry.pool, entry]));
  for (const pool of pools) {
    const live = subscriptions[pool.name];
    if (!live) continue;
    pool.usedPct = live.usedPct;
    pool.pace = live.surplus;
    pool.meterSource = live.meterSource;
    // The report's numbers came from a window; carry its name with them so
    // the inventory view does not label them with a different one.
    pool.pacingWindow = live.pacingWindow ?? pool.pacingWindow ?? null;
  }
  // The control center previews real routing, so it reads the same live
  // in-flight ledger and spend rates every dispatch path does.
  attachForecast(pools, bullswarmDir, { decisionLog: readDecisionLog(bullswarmDir, state) });
  return strategyInventory({
    pools, state, report, evidence: await loadRungEvidence(bullswarmDir),
  });
}

// The hold list (pool-limits.js): a pool out of routing for a reason until a
// date, after which it is back by itself. Written under the state lock, as
// set-provider is. A new hold replaces the old record whole, so a re-hold
// without --allow-pinned drops allowPinned. Only an allow-pinned hold writes
// the key: a plain hold prints and stores what it did before the flag.
function setPoolHold(bullswarmDir, pool, hold) {
  const connectors = loadConnectors(bullswarmDir, PACKAGED);
  if (!connectors[pool]) throw new Error(`unknown pool "${pool}"`);
  const now = Date.now();
  const ended = [];
  updateState(bullswarmDir, (state) => {
    ended.length = 0;
    state.pools[pool] ??= {};
    if (hold) state.pools[pool].hold = { ...hold, setAt: new Date().toISOString() };
    else {
      // unhold also ends a hold after provider errors in a row
      // (error-hold.js) and one after a failed sign-in (auth-hold.js), which
      // may stand on another pool of the same sign-in. `ended` names those
      // that stood; a record that has run out only goes.
      if (activeHold(state.pools[pool], now)) ended.push('hold');
      if (errorHoldOf(state.pools[pool].errorHold, now)) ended.push('provider errors');
      if (activeAuthHolds(state.pools, connectors, now)[pool]) ended.push('failed sign-in');
      clearAuthHolds(state, authHoldOwners(state.pools, connectors, pool));
      delete state.pools[pool].hold;
      delete state.pools[pool].errorHold;
    }
  });
  return hold ? { action: 'pool-held', pool, ...hold } : { action: 'pool-unheld', pool, ended };
}

// An opt-in reserve (pool-limits.js): routing never takes the pool's window
// to or above 100 - pct. Null clears it, back to burning to 100% by pace.
function setPoolReserve(bullswarmDir, pool, reserve) {
  const connectors = loadConnectors(bullswarmDir, PACKAGED);
  if (!connectors[pool]) throw new Error(`unknown pool "${pool}"`);
  updateState(bullswarmDir, (state) => {
    state.pools[pool] ??= {};
    if (reserve) state.pools[pool].reserve = reserve;
    else delete state.pools[pool].reserve;
  });
  return reserve
    ? { action: 'reserve-set', pool, ...reserve, ceiling: 100 - reserve.pct }
    : { action: 'reserve-cleared', pool };
}

function setProviderEnabled(bullswarmDir, pool, enabled, reason = null) {
  const connectors = loadConnectors(bullswarmDir, PACKAGED);
  if (!connectors[pool]) throw new Error(`unknown pool "${pool}"`);
  // Under the lock (S5): this is the writer an operator reaches for while a
  // run is in flight, and it is the exact out-of-band write the D5 race test
  // uses. Loading outside the lock would let a concurrent post-worker update
  // land between this load and its save, silently dropping one of the two.
  // The who/when/why record (pool-toggle.js) lands in the same write.
  let toggle = null;
  updateState(bullswarmDir, (state) => {
    toggle = setPoolEnabled(state, pool, enabled, { via: 'set-provider', reason });
  });
  // The next load renames pool keys. Report the flag that load actually
  // keeps, not the value this call asked to write.
  const saved = loadState(bullswarmDir).pools?.[pool]?.enabled;
  if (saved !== enabled) {
    throw new Error(`pool "${pool}" enabled flag did not stick (saved ${saved}, wanted ${enabled})`);
  }
  return { action: 'provider-updated', pool, enabled, toggle };
}

function materializeTier(strategy, inventory, tier) {
  if ((strategy.configuredTiers ?? []).includes(tier)) return;
  for (const provider of inventory.providers) {
    for (const candidate of provider.models) {
      if (!candidate.effectiveTiers.includes(tier) || candidate.disabled) continue;
      const existing = strategy.modelTiers?.[provider.name]?.[candidate.id] ?? [];
      setModelTierSelection(strategy, provider.name, candidate.id, [...existing, tier]);
    }
  }
}

/**
 * Marks a pool's tiers as set by the operator (strategy set-model or
 * set-rung): strategy apply and the auto-refresh keep that pool's model per
 * tier as it is, until strategy release-pool hands it back.
 */
export function markOperatorPool(strategy, pool) {
  strategy.operatorPools ??= {};
  strategy.operatorPools[pool] = new Date().toISOString();
}

function setModelTiers(bullswarmDir, pool, model, tiers, inventory) {
  const connectors = loadConnectors(bullswarmDir, PACKAGED);
  if (!connectors[pool]) throw new Error(`unknown pool "${pool}"`);
  if (!tiers.length) {
    updateState(bullswarmDir, (state) => {
      state.strategy ??= {};
      setModelDisabled(state.strategy, pool, model, true);
      setModelTierSelection(state.strategy, pool, model, []);
      markOperatorPool(state.strategy, pool);
    });
    return { action: 'model-tiers-updated', pool, model, tiers: [], disabled: true };
  }
  // The caller spent a full inventory load getting here; the selection is
  // written under the lock (S5) on a fresh load so that wait cannot cost a
  // concurrent operator's write.
  let selected = [];
  updateState(bullswarmDir, (state) => {
    state.strategy ??= {};
    setModelDisabled(state.strategy, pool, model, false);
    for (const tier of tiers) materializeTier(state.strategy, inventory, tier);
    selected = setModelTierSelection(state.strategy, pool, model, tiers);
    state.strategy.configuredTiers = [...new Set([...(state.strategy.configuredTiers ?? []), ...tiers])];
    for (const tier of tiers) clearTierAssignment(state.strategy, tier);
    markOperatorPool(state.strategy, pool);
  });
  return { action: 'model-tiers-updated', pool, model, tiers: selected };
}

/**
 * The one path every "adopt the suggestions" caller takes: `strategy apply`,
 * `strategy refresh --apply`, `setup --yes --strategy`, the setup wizard's
 * autopilot answer, the TUI's apply key, and the daily auto-refresh. It
 * selects each pool's suggested model per tier (the pool's rungs) and writes
 * the reasoning level a suggestion carries (a newest-generation fallback)
 * into that pool+tier rung, marked as the recommendation's and never over a
 * level the operator set (applyRecommendedReasoning in src/lib/strategy.js).
 *
 * It never pins a tier: every dispatch still picks its pool by spare quota,
 * from each pool's rung. A pin an earlier apply wrote is removed (`unpinned`);
 * a pin the user made stays (`keptPins`, releaseAppliedPins). `bestNow` is the
 * tier-wide pick of the report, for display only.
 *
 * A pool the operator set by hand (strategy set-model or set-rung,
 * `operatorPools`) keeps its model per tier and gets no recommendation
 * (`keptOperatorPools`); strategy release-pool hands it back.
 */
export function applyStrategyRecommendations(bullswarmDir, report, {
  refreshHours = 24, enableAutoRefresh = true,
} = {}) {
  const approvedRefreshHours = enableAutoRefresh ? refreshHoursValue(refreshHours) : null;
  const bestNow = {};
  for (const tier of STRATEGY_TIERS) {
    const recommended = report?.suggestions?.[tier]?.recommended ?? null;
    if (recommended) bestNow[tier] = { ...recommended };
  }
  const rungs = {};
  let pins = { unpinned: [], keptPins: [] };
  let reasoning = { written: [], kept: [], cleared: [] };
  let keptOperatorPools = [];
  // Under the lock (S5): apply always follows a refresh (seconds of discovery)
  // or a TUI session, so it rewrites the rungs on a fresh load and reports
  // the policy the mutator actually wrote.
  const written = updateState(bullswarmDir, (state) => {
    state.strategy ??= {};
    state.strategy.assignments ??= {};
    // Against the stored report, which is replaced below.
    pins = releaseAppliedPins(state.strategy);
    const operator = Object.keys(state.strategy.operatorPools ?? {}).sort();
    const keptTiers = {};
    for (const pool of operator) keptTiers[pool] = structuredClone(state.strategy.modelTiers?.[pool] ?? {});
    keptOperatorPools = operator;
    state.strategy.modelTiers = {};
    state.strategy.configuredTiers = [...STRATEGY_TIERS];
    const levels = {};
    for (const [pool, tiers] of Object.entries(report?.providerSuggestions ?? {})) {
      if (operator.includes(pool)) continue;
      for (const tier of STRATEGY_TIERS) {
        const recommended = tiers?.[tier]?.recommended ?? null;
        const model = recommended?.model ?? null;
        if (!model) continue;
        const existing = state.strategy.modelTiers?.[pool]?.[model] ?? [];
        setModelTierSelection(state.strategy, pool, model, [...existing, tier]);
        (rungs[pool] ??= {})[tier] = model;
        if (isReasoningLevel(recommended.reasoning) && recommended.reasoning !== 'default') {
          (levels[pool] ??= {})[tier] = { level: recommended.reasoning, model, why: recommended.why ?? null };
        }
      }
    }
    for (const pool of operator) {
      if (Object.keys(keptTiers[pool]).length) state.strategy.modelTiers[pool] = keptTiers[pool];
      for (const [model, tiers] of Object.entries(keptTiers[pool])) {
        for (const tier of tiers) (rungs[pool] ??= {})[tier] = model;
      }
    }
    // A kept pin runs its own model: with the tier configured, dispatch reads
    // the model from the pool's rung, so the pinned pool's rung is the pin's.
    for (const pin of pins.keptPins) {
      pinRung(state.strategy, pin.tier, pin);
      (rungs[pin.pool] ??= {})[pin.tier] = pin.model;
      if (levels[pin.pool]?.[pin.tier] && levels[pin.pool][pin.tier].model !== pin.model) {
        delete levels[pin.pool][pin.tier];
      }
    }
    reasoning = applyRecommendedReasoning(state.strategy, levels);
    state.strategy.policy = {
      ...(state.strategy.policy ?? {}),
      autoApplyRecommendations: enableAutoRefresh,
      refreshHours: approvedRefreshHours,
      approvedAt: new Date().toISOString(),
      source: 'explicit-user-approval',
    };
    state.strategy.lastAppliedAt = new Date().toISOString();
    // Keep the persisted report aligned with the pins still in force.
    if (report) {
      for (const tier of STRATEGY_TIERS) {
        if (report.suggestions?.[tier]) report.suggestions[tier].assignment = state.strategy.assignments?.[tier] ?? null;
      }
      state.strategy.lastReport = report;
    }
  });
  return { bestNow, rungs, ...pins, keptOperatorPools, reasoning, policy: written.strategy.policy };
}

/**
 * What an apply did, for people, one line each: that no tier is pinned, the
 * best pick per tier now, and every pin it removed or kept. Shared by
 * `setup --yes --strategy` and the setup wizard.
 */
export function applySummaryLines(result, { refreshHours = result?.policy?.refreshHours } = {}) {
  const lines = [];
  const pools = Object.keys(result?.rungs ?? {}).sort();
  lines.push(`strategy autopilot: set each pool's model per tier (${pools.length ? pools.join(', ') : 'no pool had a suggestion'})`
    + ' · no tier is pinned; routing picks the pool by spare quota'
    + `${refreshHours ? ` · refresh every ${refreshHours}h` : ''}`);
  const best = STRATEGY_TIERS.filter((tier) => result?.bestNow?.[tier]).map((tier) => {
    const pick = result.bestNow[tier];
    return `${tier} ${pick.pool}/${pick.model}${pick.why && pick.reasoning ? ` · ${pick.reasoning} reasoning` : ''}`;
  });
  if (best.length) lines.push(`best now (not pins): ${best.join(', ')}`);
  for (const pin of result?.unpinned ?? []) {
    lines.push(`unpinned: ${pin.tier} ${pin.pool}/${pin.model} (an earlier setup pinned it)`);
  }
  if (result?.keptOperatorPools?.length) {
    lines.push(`kept as you set them: ${result.keptOperatorPools.join(', ')} (strategy release-pool <pool> --yes hands one back)`);
  }
  for (const pin of result?.keptPins ?? []) {
    lines.push(`kept pin: ${pin.tier} ${pin.pool}/${pin.model} (you set it; strategy clear-assignment ${pin.tier} removes it)`);
  }
  return lines;
}

export async function maybeRefreshStrategy(bullswarmDir, opts = {}) {
  const state = loadState(bullswarmDir);
  const policy = state.strategy?.policy ?? {};
  const loaderOpts = opts.loaderOpts ?? PACKAGED;
  const hours = refreshHoursValue(policy.refreshHours);
  const captured = Date.parse(state.strategy?.lastRefreshedAt ?? '');
  const stale = policy.autoApplyRecommendations === true
    && (!Number.isFinite(captured) || (Date.now() - captured) >= hours * 3600_000);
  if (stale) {
    try {
      const report = await refreshStrategy(bullswarmDir, { useOpenRouter: true, ...opts, loaderOpts });
      return {
        report,
        ...applyStrategyRecommendations(bullswarmDir, report, { refreshHours: hours }),
      };
    } catch (err) {
      // Discovery is advisory and must never turn an otherwise routable run into
      // an outage. Keep the last approved assignments and expose the failure.
      const failed = updateState(bullswarmDir, (fresh) => {
        fresh.strategy ??= {};
        fresh.strategy.policy ??= policy;
        fresh.strategy.policy.lastRefreshErrorAt = new Date().toISOString();
        fresh.strategy.policy.lastRefreshError = err.message;
      });
      return { error: err.message, retainedAssignments: failed.strategy.assignments ?? {} };
    }
  }
  // Even with auto-apply off or a fresh report, a pool brand-new to an already
  // configured home gets its own suggested picks once without touching any
  // other pool's approved picks.
  if (!(state.strategy?.configuredTiers ?? []).length) return null;
  try {
    const { connectors, providers } = loadPoolProviders(bullswarmDir, loaderOpts);
    const newPools = Object.entries(connectors)
      .map(([name, conn]) => {
        const provider = providers?.find((candidate) => candidate.pools?.includes(name)) ?? null;
        return seedCandidatePool(name, conn, {
          enabled: poolEnabled(conn, state.pools?.[name]),
          hasProviderDiscovery: typeof provider?.module?.discoverModels === 'function',
        });
      })
      .filter((pool) => needsNewPoolDiscovery(state.strategy, pool));
    if (!newPools.length) return null;
    const onlyConnectors = Object.fromEntries(newPools.map((pool) => [pool.name, pool.connector]));
    const discoveries = await discoverAllModels(onlyConnectors, {
      providers,
      ...(opts.executor ? { executor: opts.executor } : {}),
      ...(opts.providerExecutors ? { providerExecutors: opts.providerExecutors } : {}),
    });
    let outcome = null;
    updateState(bullswarmDir, (fresh) => {
      outcome = applyNewPoolSeeds(fresh, {
        connectors: onlyConnectors,
        pools: newPools,
        discoveries,
        via: 'auto-refresh-new-pool',
        reason: 'new pool seeded with provider suggestions on first discovery',
      });
    });
    return outcome && (Object.keys(outcome.seeded).length || outcome.updatedDiscoveries.length) ? outcome : null;
  } catch (err) {
    const failed = updateState(bullswarmDir, (fresh) => {
      fresh.strategy ??= {};
      fresh.strategy.policy ??= policy;
      fresh.strategy.policy.lastRefreshErrorAt = new Date().toISOString();
      fresh.strategy.policy.lastRefreshError = err.message;
    });
    return { error: err.message, retainedAssignments: failed.strategy.assignments ?? {} };
  }
}

export async function cmdStrategy(args, {
  bullswarmDir, ensureHome, input = process.stdin, output = process.stdout,
} = {}) {
  // A leading flag means no subcommand was given: `strategy --json` reads the
  // default report, it does not name a subcommand called "--json".
  const [head, ...tail] = args;
  const sub = head === undefined || flagName(head) ? 'show' : head;
  const opts = parseFlags(head !== undefined && flagName(head) ? args : tail);
  // Every CLI pool input accepts the per-home display label. Resolution is
  // done once here; all strategy internals and persisted state keep the id.
  if (typeof opts.pool === 'string') opts.pool = resolvePoolId(opts.pool, bullswarmDir);
  for (const flag of ['worker-pool']) {
    if (typeof opts[flag] === 'string' && opts[flag] !== 'auto') opts[flag] = resolvePoolId(opts[flag], bullswarmDir);
  }
  if (['set-rung', 'set-provider', 'set-model', 'set-subscription', 'hold', 'unhold', 'set-reserve', 'set-lanes'].includes(sub) && typeof opts.rest[0] === 'string') {
    opts.rest[0] = resolvePoolId(opts.rest[0], bullswarmDir);
  }
  try {
    if (sub === 'help' || sub === '--help' || opts.help) {
      console.log(strategyUsage());
      return 0;
    }
    const helpPath = strategyHelpPath(sub, opts);
    if (!helpPath) throw new UsageFault(`unknown command "strategy ${sub}"`, usageLine(['strategy']), strategyUsage());
    const flagExit = unknownFlagExit(opts._flags, helpPath);
    if (flagExit !== null) return flagExit;
    if (sub === 'tui') {
      if (!input.isTTY || !output.isTTY) throw new Error('strategy tui requires an interactive terminal');
      ensureHome?.();
      return await startStrategyDashboard({
        bullswarmDir, input, output,
        loadInventory: ({ force, onProgress, analyze }) => loadStrategyInventory(bullswarmDir, {
          force, onProgress, useOpenRouter: analyze,
        }),
        applyRecommendations: () => {
          const report = loadState(bullswarmDir).strategy?.lastReport;
          if (report) applyStrategyRecommendations(bullswarmDir, report);
        },
      });
    }
    if (sub === 'rungs') {
      const pool = opts.pool === undefined ? null : String(opts.pool).trim();
      if (pool === '') throw new Error('missing --pool name for strategy rungs');
      ensureHome?.();
      const rows = await rungRows(bullswarmDir, { pool });
      console.log(opts.json
        ? JSON.stringify({
          schemaVersion: 'bullswarm.strategy.rungs.v1',
          capturedAt: new Date().toISOString(),
          rungs: rows.map((row) => withPoolLabel(row, bullswarmDir)),
        }, null, 2)
        : withPoolLabels(renderRungs(rows), bullswarmDir));
      return 0;
    }
    if (sub === 'set-rung') {
      const [pool, tier] = opts.rest;
      if (!pool || !tier) throw new Error(rungUsage('missing <pool> and <tier>'));
      if (!STRATEGY_TIERS.includes(tier)) {
        throw new Error(`unknown tier "${tier}" (${STRATEGY_TIERS.join(', ')})`);
      }
      const model = typeof opts.model === 'string' ? opts.model.trim() : '';
      if (!model) throw new Error(rungUsage('missing --model <model>'));
      let level = null;
      if (opts.reasoning !== undefined) {
        level = typeof opts.reasoning === 'string' ? opts.reasoning.trim().toLowerCase() : '';
        if (!isReasoningLevel(level)) {
          throw new Error(`--reasoning must be ${[...REASONING_LEVELS, 'default'].join(', ')}`);
        }
      }
      // --lanes analyze[,build,chore] limits this rung to those lanes; default drops it.
      const lanes = opts.lanes === undefined ? undefined
        : parseLanesArg(typeof opts.lanes === 'string' ? opts.lanes : '', rungUsage('missing --lanes <lane,...|default>'));
      const connectors = loadConnectors(bullswarmDir, PACKAGED);
      if (!connectors[pool]) throw new Error(`unknown pool "${pool}"`);
      ensureHome?.();
      // Validated before the lock is taken, on its own read of the cached
      // discovery report: a rejected model must not make a waiter queue.
      const known = cachedPoolModels(loadState(bullswarmDir), connectors[pool]);
      if (!known.includes(model) && opts.force !== true) {
        throw new Error(`unknown model "${model}" for pool "${pool}" — cached discovery knows `
          + `${known.length ? known.join(', ') : 'no models yet; run bullswarm strategy refresh'}`
          + '. Pass --force to select it anyway.');
      }
      // One atomic save under the lock (S5): the model half and the reasoning
      // half of a rung can never land separately, and the notes below report
      // the state the mutator actually wrote.
      const state = updateState(bullswarmDir, (fresh) => {
        fresh.strategy ??= {};
        setRung(fresh.strategy, { pool, tier, model, reasoning: level, lanes });
        markOperatorPool(fresh.strategy, pool);
      });
      const applied = resolveReasoningLevel({
        connector: connectors[pool], tier, model, strategy: state.strategy,
      });
      const notes = [];
      if (level != null && applied.clamped) {
        notes.push(`${pool} cannot set ${level}; clamped to ${applied.applied}`);
      }
      if (level != null && level !== 'default' && applied.source === 'unsupported') {
        notes.push(`${pool} declares no reasoning levels, so ${level} is recorded but nothing is appended to its CLI`);
      }
      if (level != null && applied.source === 'skipped-model') {
        notes.push(`${pool} skips the reasoning flag for model ${model}`);
      }
      if (!known.includes(model)) notes.push(`${model} is not in the cached discovery for ${pool} (--force)`);
      if (!(state.strategy.configuredTiers ?? []).includes(tier)) {
        notes.push(`tier "${tier}" is not a configured allow-list yet, so ${tier} routing still picks models automatically`);
      }
      if (disabledModelsForPool(state.strategy, pool).includes(model.toLowerCase())) {
        notes.push(`${model} is disabled for ${pool}; strategy set-model re-enables it`);
      }
      console.log(JSON.stringify({
        action: 'rung-set',
        pool,
        tier,
        model,
        lanes: rungLanesFor(state.strategy, pool, tier),
        reasoning: {
          requested: level,
          applied: applied.applied,
          source: applied.source,
          clamped: applied.clamped,
        },
        modelTiers: state.strategy.modelTiers?.[pool] ?? {},
        notes,
      }, null, 2));
      return 0;
    }
    if (sub === 'inventory' || sub === 'routes') {
      ensureHome?.();
      const inventory = await loadStrategyInventory(bullswarmDir, {
        force: opts.refresh === true, useOpenRouter: opts.refresh === true,
      });
      const value = sub === 'routes' ? { capturedAt: inventory.capturedAt, routes: inventory.routes } : inventory;
      // Always JSON: `--json` is accepted for agents that pass it, but there is
      // no human renderer for either verb, so it selects nothing.
      console.log(JSON.stringify(value, null, 2));
      return 0;
    }
    if (sub === 'set-provider') {
      if (opts.yes !== true) throw new Error('set-provider changes routing; pass --yes to approve');
      const pool = opts.rest[0];
      const mode = opts.rest[1];
      if (!pool || !['on', 'off'].includes(mode)) throw new UsageFault('missing or invalid arguments', usageLine(['strategy', 'set-provider']));
      let reason = null;
      if (opts.reason !== undefined) {
        reason = typeof opts.reason === 'string' ? opts.reason.trim() : '';
        if (!reason) throw new UsageFault('missing or invalid arguments', usageLine(['strategy', 'set-provider']));
      }
      ensureHome?.();
      console.log(JSON.stringify(setProviderEnabled(bullswarmDir, pool, mode === 'on', reason), null, 2));
      return 0;
    }
    if (sub === 'hold' || sub === 'unhold' || sub === 'set-reserve') {
      if (opts.yes !== true) throw new Error(`${sub} changes routing; pass --yes to approve`);
      const pool = opts.rest[0];
      if (!pool) throw new UsageFault('missing or invalid arguments', usageLine(['strategy', sub]));
      let result;
      if (sub === 'hold') {
        const until = parseHoldUntil(opts.until);
        const reason = typeof opts.reason === 'string' ? opts.reason.trim() : '';
        if (until == null || until <= Date.now()) throw new Error('--until must be a future date/time or a duration such as 24h or 3d');
        if (!reason) throw new UsageFault('missing or invalid arguments', usageLine(['strategy', 'hold']));
        // A bare flag only: `--allow-pinned=true` (or a word after it) must
        // not quietly turn into a plain hold.
        const allowPinned = opts['allow-pinned'];
        if (allowPinned !== undefined && allowPinned !== true) {
          throw new Error(`--allow-pinned takes no value (got "${allowPinned}"); pass --allow-pinned alone, or leave it out for a plain hold`);
        }
        ensureHome?.();
        result = setPoolHold(bullswarmDir, pool, {
          reason, until: new Date(until).toISOString(), ...(allowPinned === true ? { allowPinned: true } : {}),
        });
      } else if (sub === 'unhold') {
        ensureHome?.();
        result = setPoolHold(bullswarmDir, pool, null);
      } else {
        const raw = String(opts.rest[1] ?? '').trim().toLowerCase();
        const pct = raw === 'off' ? 0 : Number(raw);
        const window = opts.window === undefined ? 'all' : String(opts.window).trim().toLowerCase();
        if (!raw || !Number.isFinite(pct) || pct < 0 || pct >= 100) throw new UsageFault('missing or invalid arguments', usageLine(['strategy', 'set-reserve']));
        if (!RESERVE_WINDOWS.includes(window)) throw new Error(`--window must be ${RESERVE_WINDOWS.join(', ')}`);
        ensureHome?.();
        result = setPoolReserve(bullswarmDir, pool, pct === 0 ? null : { pct, window });
      }
      console.log(JSON.stringify(result, null, 2));
      return 0;
    }
    if (sub === 'set-lanes') {
      const [pool, raw] = opts.rest;
      const usage = `usage: ${usageLine(['strategy', 'set-lanes'])}`;
      if (!pool || raw === undefined || opts.rest.length > 2) throw new Error(usage);
      // Input first, so a bad lane fails before anything is read or locked.
      const lanes = parseLanesArg(raw, usage);
      if (opts.yes !== true) throw new Error('set-lanes changes routing; pass --yes to approve');
      const connectors = loadConnectors(bullswarmDir, PACKAGED);
      if (!connectors[pool]) throw new Error(`unknown pool "${pool}"`);
      ensureHome?.();
      const state = updateState(bullswarmDir, (fresh) => {
        fresh.strategy ??= {};
        setLaneOverride(fresh.strategy, pool, lanes);
        dropStrategyReport(fresh.strategy);
      });
      const view = resolvePoolLanes(connectors[pool], state.strategy, pool);
      const result = {
        action: 'lanes-updated',
        pool,
        lanes: view.lanes ?? [],
        source: view.source,
        connectorLanes: connectors[pool].lanes ?? [],
      };
      // Always JSON, like the other set-* commands; --json is accepted for agents.
      console.log(JSON.stringify(result, null, 2));
      return 0;
    }
    if (sub === 'recheck-not-produced') {
      ensureHome?.();
      const preview = readDecisionLog(bullswarmDir);
      const found = structuredClone(preview);
      markOutsideFalseFailures(found);
      const rows = found.filter((row, i) => row?.falseFailure && !preview[i]?.falseFailure)
        .map((row) => ({ ts: row.ts, pool: row.picked, run: row.outFile?.split('/').at(-2) ?? null, falseFailure: row.falseFailure }));
      if (opts.yes === true && rows.length) {
        updateState(bullswarmDir, (state) => {
          const archived = readArchivedDecisionLog(bullswarmDir);
          if (archived.length) {
            const archivedBefore = JSON.stringify(archived);
            markOutsideFalseFailures(archived);
            if (JSON.stringify(archived) !== archivedBefore) writeArchivedDecisionLog(bullswarmDir, archived);
          }
          markOutsideFalseFailures(state.decisionLog ?? []);
        });
      }
      console.log(JSON.stringify({ action: opts.yes === true ? 'marked' : 'preview', count: rows.length, rows }, null, 2));
      return 0;
    }
    if (sub === 'set-model') {
      if (opts.yes !== true) throw new Error('set-model changes routing; pass --yes to approve');
      const [pool, model] = opts.rest;
      const raw = String(opts.tiers ?? '').trim().toLowerCase();
      if (!pool || !model || !raw) throw new UsageFault('missing or invalid arguments', usageLine(['strategy', 'set-model']));
      const tiers = raw === 'off' ? [] : raw.split(',').map((tier) => tier.trim());
      if (tiers.some((tier) => !STRATEGY_TIERS.includes(tier))) throw new Error('--tiers must be high,medium,low or off');
      ensureHome?.();
      const inventory = await loadStrategyInventory(bullswarmDir);
      const provider = inventory.providers.find((entry) => entry.name === pool);
      if (!provider?.models.some((entry) => entry.id === model)) throw new Error(`unknown model "${model}" for pool "${pool}"`);
      console.log(JSON.stringify(setModelTiers(bullswarmDir, pool, model, tiers, inventory), null, 2));
      return 0;
    }
    if (sub === 'release-pool') {
      if (opts.yes !== true) throw new Error('release-pool changes routing; pass --yes to approve');
      const pool = opts.rest[0];
      if (!pool) throw new UsageFault('missing or invalid arguments', usageLine(['strategy', 'release-pool']));
      ensureHome?.();
      let was = false;
      updateState(bullswarmDir, (state) => {
        state.strategy ??= {};
        was = Boolean(state.strategy.operatorPools?.[pool]);
        if (was) delete state.strategy.operatorPools[pool];
      });
      console.log(JSON.stringify({ action: 'pool-released-to-apply', pool, wasOperatorSet: was }, null, 2));
      return 0;
    }
    if (sub === 'reset-tier') {
      if (opts.yes !== true) throw new Error('reset-tier changes routing; pass --yes to approve');
      const tier = opts.rest[0];
      if (!STRATEGY_TIERS.includes(tier)) throw new UsageFault('missing or invalid arguments', usageLine(['strategy', 'reset-tier']));
      ensureHome?.();
      updateState(bullswarmDir, (state) => {
        state.strategy ??= {};
        state.strategy.configuredTiers = (state.strategy.configuredTiers ?? []).filter((entry) => entry !== tier);
        for (const [pool, models] of Object.entries(state.strategy.modelTiers ?? {})) {
          for (const [model, tiers] of Object.entries(models)) {
            setModelTierSelection(state.strategy, pool, model, tiers.filter((entry) => entry !== tier));
          }
        }
        clearTierAssignment(state.strategy, tier);
      });
      console.log(JSON.stringify({ action: 'tier-reset-to-automatic', tier }, null, 2));
      return 0;
    }
    if (sub === 'set-reasoning' || sub === 'reset-reasoning') {
      if (opts.yes !== true) throw new Error(`strategy ${sub} changes routing; pass --yes to approve`);
      const pool = reasoningFlag(opts.pool, sub);
      // Model ids keep their case; only pool, tier and level are lowercased.
      if (opts.model === true) throw new UsageFault('missing or invalid arguments', usageLine(['strategy', sub]));
      const model = typeof opts.model === 'string' && opts.model.trim() ? opts.model.trim() : null;
      if (model && !pool) throw new Error(`strategy ${sub} --model needs --pool`);
      if (pool !== null && !loadConnectors(bullswarmDir, PACKAGED)[pool]) throw new Error(`unknown pool "${pool}"`);
      if (sub === 'set-reasoning') {
        const tier = assertReasoningTier(reasoningFlag(opts.tier, sub));
        const level = assertReasoningLevel(reasoningFlag(opts.level, sub));
        ensureHome?.();
        let reasoning = null;
        updateState(bullswarmDir, (state) => {
          state.strategy ??= {};
          reasoning = setStrategyReasoning(state.strategy, { tier, level, pool, model });
        });
        console.log(JSON.stringify({
          action: 'reasoning-updated', tier, level, pool, ...(model ? { model } : {}), reasoning,
        }, null, 2));
        return 0;
      }
      const tier = opts.tier === undefined ? null : assertReasoningTier(reasoningFlag(opts.tier, sub));
      ensureHome?.();
      let reasoning = null;
      updateState(bullswarmDir, (state) => {
        state.strategy ??= {};
        reasoning = clearStrategyReasoning(state.strategy, { tier, pool, model });
      });
      console.log(JSON.stringify({
        action: 'reasoning-reset', tier, pool, ...(model ? { model } : {}), reasoning,
      }, null, 2));
      return 0;
    }
    if (sub === 'configure') {
      if (opts.yes !== true) throw new Error('strategy configure changes routing; pass --yes to approve');
      if (!opts.file) throw new UsageFault('missing or invalid arguments', usageLine(['strategy', 'configure']));
      ensureHome?.();
      const { readFileSync } = await import('node:fs');
      const config = JSON.parse(readFileSync(opts.file, 'utf8'));
      const connectors = loadConnectors(bullswarmDir, PACKAGED);
      const reasoning = validateReasoningSection(config.reasoning, connectors);
      const inventory = await loadStrategyInventory(bullswarmDir);
      // The whole document is validated INSIDE the mutator (S5): a throw
      // half way through aborts before updateState writes anything, so a
      // typo in one tier still cannot leave half a policy applied — and
      // the load it validates against is the one it writes back.
      const written = updateState(bullswarmDir, (state) => {
        state.strategy ??= {};
        for (const [pool, enabled] of Object.entries(config.providers ?? {})) {
          if (!connectors[pool]) throw new Error(`unknown pool "${pool}"`);
          if (typeof enabled !== 'boolean') throw new Error(`provider ${pool} must be true or false`);
          setPoolEnabled(state, pool, enabled, {
            via: 'configure', onlyIfChanged: true, defaultEnabled: connectors[pool].flags?.testFixture !== true,
          });
        }
        const configured = new Set(state.strategy.configuredTiers ?? []);
        for (const [pool, models] of Object.entries(config.models ?? {})) {
          if (!connectors[pool]) throw new Error(`unknown pool "${pool}"`);
          const detected = new Set(inventory.providers.find((entry) => entry.name === pool)?.models.map((entry) => entry.id) ?? []);
          for (const [model, value] of Object.entries(models ?? {})) {
            if (!detected.has(model)) throw new Error(`unknown model "${model}" for pool "${pool}"`);
            const tiers = value === 'off' ? [] : value;
            if (!Array.isArray(tiers) || tiers.some((tier) => !STRATEGY_TIERS.includes(tier))) {
              throw new Error(`model ${pool}/${model} tiers must be an array of high, medium, low or "off"`);
            }
            if (!tiers.length) {
              setModelDisabled(state.strategy, pool, model, true);
              setModelTierSelection(state.strategy, pool, model, []);
            } else {
              setModelDisabled(state.strategy, pool, model, false);
              setModelTierSelection(state.strategy, pool, model, tiers);
              for (const tier of tiers) configured.add(tier);
            }
          }
        }
        state.strategy.configuredTiers = [...configured];
        for (const tier of configured) clearTierAssignment(state.strategy, tier);
        applyReasoningSection(state.strategy, reasoning);
      });
      console.log(JSON.stringify({
        action: 'strategy-configured',
        configuredTiers: written.strategy.configuredTiers,
        reasoning: getStrategyReasoning(written.strategy),
      }, null, 2));
      return 0;
    }
    if (sub === 'refresh' || sub === 'recommend') {
      if (opts.apply && opts.yes !== true) throw new Error('--apply changes routing; pass --yes to approve');
      const refreshHours = opts.apply ? refreshHoursValue(opts['refresh-hours']) : null;
      ensureHome?.();
      const report = await refreshStrategy(bullswarmDir, { useOpenRouter: true });
      const applied = opts.apply
        ? applyStrategyRecommendations(bullswarmDir, report, { refreshHours }) : null;
      console.log(opts.json
        ? JSON.stringify(applied ? { report, ...applied } : report, null, 2)
        : humanReport(report, bullswarmDir));
      return 0;
    }
    if (sub === 'show') {
      ensureHome?.();
      const state = loadState(bullswarmDir);
      const cached = state.strategy?.lastReport ?? await refreshStrategy(bullswarmDir, { useOpenRouter: true });
      const report = state.strategy?.lastReport ? resolveReportPrices(cached, state) : cached;
      console.log(opts.json ? JSON.stringify(report, null, 2) : humanReport(report, bullswarmDir));
      return 0;
    }
    if (sub === 'set-subscription') {
      const pool = opts.rest[0];
      if (!pool) throw new UsageFault('missing or invalid arguments', usageLine(['strategy', 'set-subscription']));
      // Flag validation first, so a bad number fails before any lock is taken.
      const monthlyPriceUsd = numberOrNull(opts['monthly-usd'], 'monthly-usd');
      const includedValueUsd = numberOrNull(opts['included-usd'], 'included-usd');
      const quotaWindow = quotaWindowValue(opts['quota-window']);
      const resetsAt = resetsAtValue(opts['resets-at']);
      const connectors = loadConnectors(bullswarmDir, PACKAGED);
      if (!connectors[pool]) throw new Error(`unknown pool "${pool}"`);
      ensureHome?.();
      const state = updateState(bullswarmDir, (fresh) => {
        fresh.strategy ??= {};
        fresh.strategy.subscriptions ??= {};
        const current = fresh.strategy.subscriptions[pool] ?? {};
        fresh.strategy.subscriptions[pool] = {
          ...current,
          ...(opts.plan !== undefined ? { plan: opts.plan } : {}),
          ...(monthlyPriceUsd !== undefined ? { monthlyPriceUsd } : {}),
          ...(includedValueUsd !== undefined ? { includedValueUsd } : {}),
          ...(quotaWindow !== undefined ? { quotaWindow } : {}),
          ...(resetsAt !== undefined ? { resetsAt } : {}),
        };
        dropStrategyReport(fresh.strategy);
      });
      console.log(JSON.stringify({ action: 'subscription-updated', pool, subscription: state.strategy.subscriptions[pool] }, null, 2));
      return 0;
    }
    if (sub === 'set-free') {
      const value = opts.rest[0];
      if (![...FREE_MODEL_SETTINGS, 'reset'].includes(value) || opts.pool === true) {
        throw new UsageFault('missing or invalid arguments', usageLine(['strategy', 'set-free']));
      }
      const pool = typeof opts.pool === 'string' && opts.pool.trim() ? opts.pool.trim() : null;
      if (value === 'reset' && !pool) throw new Error('strategy set-free reset needs --pool');
      if (value !== 'reset' && opts.yes !== true) throw new Error('strategy set-free changes routing; pass --yes to approve');
      if (pool && !loadConnectors(bullswarmDir, PACKAGED)[pool]) throw new Error(`unknown pool "${pool}"`);
      ensureHome?.();
      let reapply = false;
      const state = updateState(bullswarmDir, (fresh) => {
        fresh.strategy ??= {};
        if (value === 'reset') resetFreeModels(fresh.strategy, { pool });
        else setFreeModels(fresh.strategy, value, { pool });
        dropStrategyReport(fresh.strategy);
        // Autopilot rungs may hold a free model: the next autopilot check
        // refreshes and re-applies instead of waiting out its cadence.
        reapply = fresh.strategy.policy?.autoApplyRecommendations === true;
        if (reapply) delete fresh.strategy.lastRefreshedAt;
      });
      console.log(JSON.stringify({
        action: 'free-models-updated',
        value,
        pool,
        freeModels: freeModelsView(state.strategy),
        notes: reapply
          ? ['strategy autopilot re-picks every rung at its next check']
          : ['rungs you set keep their models; a pool whose only model for a tier is free is ineligible for it'],
      }, null, 2));
      return 0;
    }
    if (sub === 'assign') {
      const tier = opts.rest[0];
      if (!['high', 'medium', 'low'].includes(tier)) throw new UsageFault('missing or invalid arguments', usageLine(['strategy', 'assign']));
      if (!opts.pool || !opts.model) throw new Error('assignment needs --pool and --model');
      const connectors = loadConnectors(bullswarmDir, PACKAGED);
      if (!connectors[opts.pool]) throw new Error(`unknown pool "${opts.pool}"`);
      ensureHome?.();
      // `source: 'user'` marks the pin as the user's, so no apply or
      // auto-refresh ever removes it (releaseAppliedPins).
      const state = updateState(bullswarmDir, (fresh) => {
        fresh.strategy ??= {};
        fresh.strategy.assignments ??= {};
        fresh.strategy.assignments[tier] = { pool: opts.pool, model: opts.model, source: 'user' };
        pinRung(fresh.strategy, tier, fresh.strategy.assignments[tier]);
        dropStrategyReport(fresh.strategy);
      });
      console.log(JSON.stringify({ action: 'tier-assigned', tier, assignment: state.strategy.assignments[tier] }, null, 2));
      return 0;
    }
    if (sub === 'exclude-model' || sub === 'include-model') {
      const model = opts.rest[0];
      if (!model) throw new UsageFault('missing or invalid arguments', usageLine(['strategy', sub]));
      ensureHome?.();
      const normalized = String(model).trim().toLowerCase();
      const state = updateState(bullswarmDir, (fresh) => {
        fresh.strategy ??= {};
        const current = normalizeExcludedModels(fresh.strategy.excludedModels);
        fresh.strategy.excludedModels = sub === 'exclude-model'
          ? normalizeExcludedModels([...current, normalized])
          : current.filter((entry) => entry !== normalized);
        // Including a model is the operator saying it runs now, so a plan
        // refusal recorded for it on any pool is forgotten too.
        if (sub === 'include-model') {
          for (const pool of Object.keys(fresh.strategy.planExcludedModels ?? {})) {
            clearPlanExcludedModels(fresh.strategy, pool, normalized);
          }
        }
        dropStrategyReport(fresh.strategy);
      });
      console.log(JSON.stringify({
        action: sub === 'exclude-model' ? 'model-excluded' : 'model-included',
        model: normalized,
        excludedModels: state.strategy.excludedModels,
      }, null, 2));
      return 0;
    }
    if (sub === 'apply') {
      if (opts.yes !== true) throw new Error('strategy apply changes routing; pass --yes to approve');
      const refreshHours = refreshHoursValue(opts['refresh-hours']);
      ensureHome?.();
      const state = loadState(bullswarmDir);
      const report = state.strategy?.lastReport ?? await refreshStrategy(bullswarmDir, { useOpenRouter: true });
      const result = applyStrategyRecommendations(bullswarmDir, report, { refreshHours });
      console.log(JSON.stringify({ action: 'strategy-applied', ...result }, null, 2));
      return 0;
    }
    if (sub === 'auto') {
      const mode = opts.rest[0] ?? 'status';
      if (mode === 'off') {
        if (opts.yes !== true) throw new Error('strategy auto off changes routing policy; pass --yes to approve');
        ensureHome?.();
        const written = updateState(bullswarmDir, (state) => {
          state.strategy ??= {};
          state.strategy.policy ??= {};
          state.strategy.policy.autoApplyRecommendations = false;
          state.strategy.policy.disabledAt = new Date().toISOString();
        });
        console.log(JSON.stringify({ action: 'strategy-auto', policy: written.strategy.policy }, null, 2));
        return 0;
      }
      if (mode !== 'status') throw new UsageFault('missing or invalid arguments', usageLine(['strategy', 'auto']));
      ensureHome?.();
      // `status` writes nothing, so it stays a plain read and never queues
      // behind the lock: the empty policy it reports is a default, not a save.
      console.log(JSON.stringify({
        action: 'strategy-auto',
        policy: loadState(bullswarmDir).strategy?.policy ?? {},
      }, null, 2));
      return 0;
    }
    if (sub === 'clear-assignment') {
      const tier = opts.rest[0];
      if (!['high', 'medium', 'low'].includes(tier)) throw new UsageFault('missing or invalid arguments', usageLine(['strategy', 'clear-assignment']));
      ensureHome?.();
      updateState(bullswarmDir, (state) => {
        clearTierAssignment(state.strategy, tier);
        dropStrategyReport(state.strategy);
      });
      console.log(JSON.stringify({ action: 'tier-assignment-cleared', tier }, null, 2));
      return 0;
    }
    throw new UsageFault(`unknown command "strategy ${sub}"`, usageLine(['strategy']), strategyUsage());
  } catch (err) {
    console.error(`✗ ${err.message}`);
    if (err instanceof UsageFault) reportUsageError({ message: err.reason, usage: err.usage });
    const usage = /^(usage:|missing |assignment needs |--apply changes|(?:strategy )?(?:apply|auto off|configure|set-provider|set-model|reset-tier|release-pool|set-reasoning|reset-reasoning|set-free|hold|unhold|set-reserve|set-lanes) changes|--until must be|--window must be|free models must be|--tiers? must be|--level must be|--reasoning must be|--quota-window must be|--resets-at must be|reasoning(?:\.|\s)|refresh-hours must be|.* must be a non-negative number|.* needs --pool|unknown phase|unknown command|unknown pool|unknown lane|unknown tier|unknown model)/i.test(err.message);
    // Main decides exit 2 from the message (the pattern above); a usage error
    // thrown without UsageFault reports under that same rule (first report wins).
    if (usage && !(err instanceof UsageFault)) {
      let line = null;
      try { line = usageLine(['strategy', sub]); } catch { line = usageLine(['strategy']); }
      // A bare "usage: <synopsis>" throw carries no reason of its own; the
      // synopsis goes in usage, so the message names what went wrong.
      const message = /^usage:/i.test(err.message) ? 'missing or invalid arguments' : err.message;
      reportUsageError({ message, usage: line });
    }
    return usage ? 2 : 1;
  }
}
