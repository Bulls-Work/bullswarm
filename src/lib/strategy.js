// Model discovery and tiered subscription strategy.
// Discovery commands, parsing quirks, tier rules, and dated pricing live in
// connector JSON. Core only executes and normalizes those declarations.

import { execFile } from 'node:child_process';
import { assertCliAccess } from './login-access.js';
import { isFreeModel } from './usage.js';
import {
  compareVersions, generationFallback, modelRanking, versionLabelParts,
} from './model-family.js';
import { openRouterMetadata } from './openrouter-models.js';
import { priceBandPick } from './price-band.js';
import {
  isReasoningLevel, REASONING_LEVELS, resolveReasoningLevel, suggestedReasoningLevel,
} from './reasoning.js';
import { attemptWindow, isDurationSample } from './spend.js';
import { resolveLeanDecisionLog } from './state.js';
import { pacingWindowFor, windowSpent } from '../meters/framework.js';
// The canonical lane/effort tables. Imported, never restated: see
// TIER_CONTEXTS below for the tier -> lane derivation they feed.
import { DEFAULT_EFFORT_BY_LANE, KIND_DEFAULTS } from '../workflow/action-validator.js';
import { formatMoney } from './usage-basis.js';
import { withPoolEnv } from './worker-argv.js';
import { lanesOf, rungLanesFor, setRungLanes } from './pool-lanes.js';
import { POOL_TOGGLE_HISTORY, toggleActor } from './pool-toggle.js';

function unique(values) {
  return [...new Set(values.filter(Boolean))];
}

export function normalizeExcludedModels(values = []) {
  return unique((Array.isArray(values) ? values : [values])
    .map((value) => String(value ?? '').trim().toLowerCase())
    .filter(Boolean));
}

export function isModelExcluded(model, excludedModels = []) {
  if (!model) return false;
  const excluded = new Set(normalizeExcludedModels(excludedModels));
  return excluded.has(String(model).trim().toLowerCase());
}

export const STRATEGY_TIERS = Object.freeze(['high', 'medium', 'low']);

export function normalizeModelTiers(value = {}) {
  const normalized = {};
  for (const [pool, models] of Object.entries(value ?? {})) {
    if (!models || typeof models !== 'object') continue;
    const poolModels = {};
    for (const [model, tiers] of Object.entries(models)) {
      const selected = STRATEGY_TIERS.filter((tier) => (Array.isArray(tiers) ? tiers : [tiers]).includes(tier));
      if (selected.length) poolModels[model] = selected;
    }
    if (Object.keys(poolModels).length) normalized[pool] = poolModels;
  }
  return normalized;
}

export function selectedModelsForTier(strategy = {}, pool, tier) {
  if (!(strategy.configuredTiers ?? []).includes(tier)) return null;
  const models = normalizeModelTiers(strategy.modelTiers)[pool] ?? {};
  return Object.entries(models)
    .filter(([, tiers]) => tiers.includes(tier))
    .map(([model]) => model);
}

export function setModelTierSelection(strategy, pool, model, tiers) {
  const selected = STRATEGY_TIERS.filter((tier) => (Array.isArray(tiers) ? tiers : [tiers]).includes(tier));
  strategy.modelTiers = normalizeModelTiers(strategy.modelTiers);
  strategy.modelTiers[pool] ??= {};
  if (selected.length) strategy.modelTiers[pool][model] = selected;
  else delete strategy.modelTiers[pool][model];
  if (!Object.keys(strategy.modelTiers[pool]).length) delete strategy.modelTiers[pool];
  return selected;
}

/**
 * Drop the hard pool pin for one effort tier.
 *
 * `assignments[tier]` and `modelTiers[pool][model]` overlap (audit B5): the
 * first pins a pool, the second allow-lists models. Every writer of the second
 * has to invalidate the first, or the two stores disagree about routing and a
 * stale pin silently wins as `pickPool`'s preferredPool. This is that
 * invalidation, in one place, so no writer can forget it.
 *
 * @param {object} strategy `state.strategy` (may be null/undefined)
 * @param {string} tier     high | medium | low
 * @returns {boolean} whether a pin was actually removed
 */
export function clearTierAssignment(strategy, tier) {
  if (!strategy?.assignments || !(tier in strategy.assignments)) return false;
  delete strategy.assignments[tier];
  return true;
}

// --- tier pins ----------------------------------------------------------------
// A pin sends every dispatch of its tier to one pool, so pace-based routing
// never picks another plan for that tier. Only a person makes one now:
// `strategy assign` writes `source: 'user'`, and apply writes per-pool rungs,
// never a pin.
//
// Up to 0.35.4, apply pinned every tier and recorded the pin it wrote in
// `lastReport.suggestions[tier].assignment`. Such a pin carries no source. It
// is sorted once, while that record still exists (so before any report is
// replaced or dropped):
//   - apply ran in this home and the pin has the recorded pool and model:
//     apply wrote it → `source: 'apply'`, removed by the next apply or
//     auto-refresh (releaseAppliedPins);
//   - anything else (a different pin, no record, apply never ran): the user
//     changed it → `source: 'user'`.
// A `user` pin is never removed automatically.

export const PIN_SOURCES = Object.freeze(['user', 'apply']);

export function samePin(a, b) {
  return Boolean(a?.pool && b?.pool) && a.pool === b.pool && a.model === b.model;
}

/**
 * Give every pin without a source one (see above). Mutates `strategy`.
 * @returns {Array<{tier, pool, model, source}>} the pins it sorted
 */
export function sortLegacyPins(strategy) {
  const sorted = [];
  for (const tier of STRATEGY_TIERS) {
    const pin = strategy?.assignments?.[tier];
    if (!pin || PIN_SOURCES.includes(pin.source)) continue;
    const recorded = strategy.lastAppliedAt
      ? strategy.lastReport?.suggestions?.[tier]?.assignment ?? null
      : null;
    pin.source = samePin(pin, recorded) ? 'apply' : 'user';
    sorted.push({ tier, pool: pin.pool, model: pin.model, source: pin.source });
  }
  return sorted;
}

/**
 * Drop the cached report, sorting older pins first, since the report is the
 * only record of which pins an earlier apply wrote.
 */
export function dropStrategyReport(strategy) {
  if (!strategy) return;
  sortLegacyPins(strategy);
  delete strategy.lastReport;
}

/**
 * The pin step of every apply: remove the pins an earlier apply wrote, keep
 * every other one. Mutates `strategy`.
 * @returns {{ unpinned: Array<{tier, pool, model}>, keptPins: Array<{tier, pool, model, source}> }}
 */
export function releaseAppliedPins(strategy) {
  sortLegacyPins(strategy);
  const unpinned = [];
  const keptPins = [];
  for (const tier of STRATEGY_TIERS) {
    const pin = strategy?.assignments?.[tier];
    if (!pin) continue;
    if (pin.source === 'apply') {
      clearTierAssignment(strategy, tier);
      unpinned.push({ tier, pool: pin.pool, model: pin.model });
    } else {
      keptPins.push({ tier, pool: pin.pool, model: pin.model, source: pin.source });
    }
  }
  return { unpinned, keptPins };
}

/**
 * Make a pin's model its pool's rung for the tier. Once a tier is configured,
 * dispatch reads each pool's model from its rung (resolveDispatchModel), so
 * without this a pin would pick its pool but run that pool's rung model. A
 * tier with no rungs yet reads the pin's model directly: nothing to do.
 */
export function pinRung(strategy, tier, pin) {
  if (!(strategy?.configuredTiers ?? []).includes(tier) || !pin?.pool || !pin?.model) return;
  strategy.modelTiers = normalizeModelTiers(strategy.modelTiers);
  for (const [other, tiers] of Object.entries(strategy.modelTiers[pin.pool] ?? {})) {
    if (other === pin.model || !tiers.includes(tier)) continue;
    setModelTierSelection(strategy, pin.pool, other, tiers.filter((entry) => entry !== tier));
  }
  const existing = strategy.modelTiers[pin.pool]?.[pin.model] ?? [];
  setModelTierSelection(strategy, pin.pool, pin.model, [...existing, tier]);
}

// The models a pool must not run: the ones the operator turned off for it,
// plus the ones its plan was seen not to include (planExclusionsForPool).
export function disabledModelsForPool(strategy = {}, pool) {
  return normalizeExcludedModels([
    ...(strategy?.disabledModels?.[pool] ?? []),
    ...planExclusionsForPool(strategy, pool).map((entry) => entry.model),
  ]);
}

export function setModelDisabled(strategy, pool, model, disabled) {
  strategy.disabledModels ??= {};
  const current = new Set(normalizeExcludedModels(strategy.disabledModels[pool]));
  if (disabled) current.add(String(model).trim().toLowerCase());
  else current.delete(String(model).trim().toLowerCase());
  if (current.size) strategy.disabledModels[pool] = [...current];
  else delete strategy.disabledModels[pool];
  // Turning a model back on is the operator saying the pool runs it now.
  if (!disabled) clearPlanExcludedModels(strategy, pool, model);
}

// --- models a plan does not include ------------------------------------------
// `state.strategy.planExcludedModels = { [pool]: [{ model, at, why, plan }] }`:
// a provider refused a model because this pool's subscription does not
// include it (a connector's `modelPlanSignatures`, failure kind
// `model-not-in-plan`). It is a fact about the subscription, like its price,
// not a spent or dead pool (doctrine 4): the pool stays fully pickable with
// its other models, and only that model is treated as turned off for that
// pool. `plan` is the pool's declared subscription when the refusal was seen;
// once `strategy set-subscription` changes it the entry no longer counts, and
// turning the model back on for the pool (setModelDisabled) removes it.

function subscriptionKey(strategy, pool) {
  const declared = strategy?.subscriptions?.[pool];
  if (!declared || typeof declared !== 'object') return null;
  return JSON.stringify(Object.keys(declared).sort().map((key) => [key, declared[key]]));
}

/** The plan exclusions that still apply to `pool`: `[{ model, at, why }]`. */
export function planExclusionsForPool(strategy = {}, pool) {
  const entries = strategy?.planExcludedModels?.[pool];
  if (!Array.isArray(entries)) return [];
  const plan = subscriptionKey(strategy, pool);
  return entries
    .filter((entry) => typeof entry?.model === 'string' && entry.model.trim())
    .filter((entry) => (entry.plan ?? null) === plan)
    .map((entry) => ({
      model: entry.model.trim().toLowerCase(),
      at: entry.at ?? null,
      why: entry.why ?? null,
    }));
}

/** Record that `pool`'s plan does not include `model` (newest sighting wins). */
export function recordPlanExcludedModel(strategy, pool, model, { at = new Date().toISOString(), why = null } = {}) {
  const id = String(model ?? '').trim().toLowerCase();
  if (!strategy || !pool || !id) return;
  strategy.planExcludedModels ??= {};
  const kept = (strategy.planExcludedModels[pool] ?? [])
    .filter((entry) => String(entry?.model ?? '').trim().toLowerCase() !== id);
  strategy.planExcludedModels[pool] = [...kept, { model: id, at, why, plan: subscriptionKey(strategy, pool) }];
}

/** Forget `pool`'s plan exclusions: every one, or only `model`'s. */
export function clearPlanExcludedModels(strategy, pool, model = null) {
  const entries = strategy?.planExcludedModels?.[pool];
  if (!Array.isArray(entries)) return;
  const id = model == null ? null : String(model).trim().toLowerCase();
  const kept = id == null ? [] : entries.filter((entry) => String(entry?.model ?? '').trim().toLowerCase() !== id);
  if (kept.length) strategy.planExcludedModels[pool] = kept;
  else delete strategy.planExcludedModels[pool];
  if (!Object.keys(strategy.planExcludedModels).length) delete strategy.planExcludedModels;
}

// --- free models -------------------------------------------------------------
// `state.strategy.freeModels = 'allow' | 'never'` for every pool, and
// `state.strategy.freeModelsByPool = { [pool]: 'allow' | 'never' }` for one;
// a pool's own value wins. Absent means allow, today's behaviour. Under
// `never` a free model (isFreeModel: the connector's declaration, else the
// name pattern) is never suggested, applied or dispatched on that pool, and a
// pool left with no other model for a tier is ineligible for it, with the
// reason `free models are off for <pool>`.

export const FREE_MODEL_SETTINGS = Object.freeze(['allow', 'never']);

/** The free-model setting in force for `pool`: 'allow' or 'never'. */
export function freeModelsSetting(strategy = {}, pool = null) {
  const own = pool == null ? undefined : strategy?.freeModelsByPool?.[pool];
  if (FREE_MODEL_SETTINGS.includes(own)) return own;
  return strategy?.freeModels === 'never' ? 'never' : 'allow';
}

export function freeModelsBanned(strategy = {}, pool = null) {
  return freeModelsSetting(strategy, pool) === 'never';
}

/**
 * Write the setting for every pool (`pool` null) or one pool. Every-pool
 * `allow` removes the key, so an unset home stays byte-identical.
 */
export function setFreeModels(strategy, value, { pool = null } = {}) {
  if (!FREE_MODEL_SETTINGS.includes(value)) throw new Error(`free models must be ${FREE_MODEL_SETTINGS.join(' or ')}`);
  if (pool == null) {
    if (value === 'never') strategy.freeModels = 'never';
    else delete strategy.freeModels;
    return;
  }
  strategy.freeModelsByPool ??= {};
  strategy.freeModelsByPool[pool] = value;
}

/** Drop one pool's own setting, so the every-pool setting applies to it again. */
export function resetFreeModels(strategy, { pool } = {}) {
  if (!strategy?.freeModelsByPool) return;
  delete strategy.freeModelsByPool[pool];
  if (!Object.keys(strategy.freeModelsByPool).length) delete strategy.freeModelsByPool;
}

/** `{ default, pools }` for reports: the every-pool value and each pool's own. */
export function freeModelsView(strategy = {}) {
  return {
    default: freeModelsSetting(strategy, null),
    pools: Object.fromEntries(Object.entries(strategy?.freeModelsByPool ?? {})
      .filter(([, value]) => FREE_MODEL_SETTINGS.includes(value))
      .sort(([a], [b]) => a.localeCompare(b))),
  };
}

// --- reasoning depth ---------------------------------------------------------
// The persisted shape is `state.strategy.reasoning = { tiers, pools }`, where
// every value is a common-scale level or the literal 'default'. Absent keys
// fall through to the next layer; nothing is written implicitly, so an empty
// strategy still lets each connector's own per-tier defaults decide.
//
// One writer is not the operator: applying a recommendation that carries a
// level (a newest-generation fallback) writes it into the pool+tier slot, as
// `strategy set-rung --reasoning` would, and marks it in
// `state.strategy.recommendedReasoning = { [pool]: { [tier]: { level, model,
// why } } }`. The mark is what makes the resolver report `recommendation`,
// and what lets the next apply replace or remove its own level. Every operator
// writer below drops the mark it touches, so a user's level is never
// overwritten by a later apply.

function reasoningLevelList() {
  return [...REASONING_LEVELS, 'default'].join(', ');
}

function normalizeReasoningTiers(value) {
  const normalized = {};
  if (!value || typeof value !== 'object') return normalized;
  for (const tier of STRATEGY_TIERS) {
    if (isReasoningLevel(value[tier])) normalized[tier] = value[tier];
  }
  return normalized;
}

// `models` is `{ [pool]: { [model]: { [tier]: level } } }`: one pool's model
// on one tier, above that pool's own level. It is left out of the result when
// empty, so a home that never set one reads exactly as before.
export function getStrategyReasoning(strategy = {}) {
  const raw = strategy?.reasoning ?? {};
  const pools = {};
  for (const [pool, tiers] of Object.entries(raw.pools ?? {})) {
    const normalized = normalizeReasoningTiers(tiers);
    if (Object.keys(normalized).length) pools[pool] = normalized;
  }
  const models = {};
  for (const [pool, byModel] of Object.entries(raw.models ?? {})) {
    for (const [model, tiers] of Object.entries(byModel ?? {})) {
      const normalized = normalizeReasoningTiers(tiers);
      if (Object.keys(normalized).length) (models[pool] ??= {})[model] = normalized;
    }
  }
  return {
    tiers: normalizeReasoningTiers(raw.tiers),
    pools,
    ...(Object.keys(models).length ? { models } : {}),
  };
}

function storeStrategyReasoning(strategy, reasoning) {
  for (const [pool, tiers] of Object.entries(reasoning.pools)) {
    if (!Object.keys(tiers).length) delete reasoning.pools[pool];
  }
  for (const [pool, byModel] of Object.entries(reasoning.models ?? {})) {
    for (const [model, tiers] of Object.entries(byModel)) {
      if (!Object.keys(tiers).length) delete byModel[model];
    }
    if (!Object.keys(byModel).length) delete reasoning.models[pool];
  }
  if (reasoning.models && !Object.keys(reasoning.models).length) delete reasoning.models;
  if (Object.keys(reasoning.tiers).length || Object.keys(reasoning.pools).length || reasoning.models) {
    strategy.reasoning = reasoning;
  } else {
    delete strategy.reasoning;
  }
  return getStrategyReasoning(strategy);
}

export function assertReasoningTier(tier) {
  if (!STRATEGY_TIERS.includes(tier)) {
    throw new Error(`--tier must be ${STRATEGY_TIERS.join(', ')}`);
  }
  return tier;
}

export function assertReasoningLevel(level) {
  if (!isReasoningLevel(level)) throw new Error(`--level must be ${reasoningLevelList()}`);
  return level;
}

/** The recommendation marks, normalized: `{ [pool]: { [tier]: { level, model, why } } }`. */
export function getRecommendedReasoning(strategy = {}) {
  const marks = {};
  for (const [pool, tiers] of Object.entries(strategy?.recommendedReasoning ?? {})) {
    if (!tiers || typeof tiers !== 'object') continue;
    for (const tier of STRATEGY_TIERS) {
      const mark = tiers[tier];
      if (!mark || !REASONING_LEVELS.includes(mark.level)) continue;
      (marks[pool] ??= {})[tier] = {
        level: mark.level,
        model: typeof mark.model === 'string' ? mark.model : null,
        why: typeof mark.why === 'string' ? mark.why : null,
      };
    }
  }
  return marks;
}

function storeRecommendedReasoning(strategy, marks) {
  for (const [pool, tiers] of Object.entries(marks)) {
    if (!Object.keys(tiers).length) delete marks[pool];
  }
  if (Object.keys(marks).length) strategy.recommendedReasoning = marks;
  else delete strategy.recommendedReasoning;
}

/** Drop the recommendation marks `(pool, tier)` matches; returns the dropped ones. */
function dropRecommendedMarks(strategy, matches) {
  const marks = getRecommendedReasoning(strategy);
  const dropped = [];
  for (const [pool, tiers] of Object.entries(marks)) {
    for (const [tier, mark] of Object.entries(tiers)) {
      if (!matches(pool, tier)) continue;
      dropped.push({ pool, tier, ...mark });
      delete tiers[tier];
    }
  }
  if (dropped.length || strategy?.recommendedReasoning) storeRecommendedReasoning(strategy, marks);
  return dropped;
}

/**
 * Set (level) or remove (level null) one tier level: globally, per pool, or
 * for one pool's model (`model` needs `pool`).
 */
export function setStrategyReasoning(strategy, { tier, level, pool = null, model = null } = {}) {
  assertReasoningTier(tier);
  if (level != null) assertReasoningLevel(level);
  const reasoning = getStrategyReasoning(strategy);
  if (model != null) {
    if (!pool) throw new Error('a model reasoning level needs --pool');
    const target = ((reasoning.models ??= {})[pool] ??= {})[model] ??= {};
    if (level == null) delete target[tier];
    else target[tier] = level;
    return storeStrategyReasoning(strategy, reasoning);
  }
  const target = pool ? (reasoning.pools[pool] ??= {}) : reasoning.tiers;
  if (level == null) delete target[tier];
  else target[tier] = level;
  if (pool) {
    // The operator took this slot over, whatever a recommendation wrote there.
    dropRecommendedMarks(strategy, (p, t) => p === pool && t === tier);
  } else if (level != null) {
    // A tier-wide choice is the operator's answer for every pool on that tier,
    // so a recommended per-pool level may not shadow it.
    for (const mark of dropRecommendedMarks(strategy, (_p, t) => t === tier)) {
      if (reasoning.pools[mark.pool]?.[tier] === mark.level) delete reasoning.pools[mark.pool][tier];
    }
  }
  return storeStrategyReasoning(strategy, reasoning);
}

/**
 * Clear everything (no arguments), one pool, one tier, or one pool+tier;
 * with `model` (and `pool`), only that model's own levels. Clearing a pool or
 * a tier also clears the model levels inside it.
 */
export function clearStrategyReasoning(strategy, { tier = null, pool = null, model = null } = {}) {
  if (tier != null) assertReasoningTier(tier);
  if (model != null) {
    if (!pool) throw new Error('a model reasoning level needs --pool');
    const reasoning = getStrategyReasoning(strategy);
    const levels = reasoning.models?.[pool]?.[model];
    if (levels && tier) delete levels[tier];
    else if (levels) delete reasoning.models[pool][model];
    return storeStrategyReasoning(strategy, reasoning);
  }
  if (tier == null && pool == null) {
    delete strategy.reasoning;
    delete strategy.recommendedReasoning;
    return { tiers: {}, pools: {} };
  }
  const reasoning = getStrategyReasoning(strategy);
  const modelLevels = (only) => Object.values(reasoning.models?.[only] ?? {});
  if (pool && tier) {
    delete reasoning.pools[pool]?.[tier];
    for (const tiers of modelLevels(pool)) delete tiers[tier];
  } else if (pool) {
    delete reasoning.pools[pool];
    delete reasoning.models?.[pool];
  } else {
    // A tier reset returns that effort tier to connector defaults everywhere,
    // the same way `strategy reset-tier` clears a tier from every selection.
    delete reasoning.tiers[tier];
    for (const tiers of Object.values(reasoning.pools)) delete tiers[tier];
    for (const p of Object.keys(reasoning.models ?? {})) {
      for (const tiers of modelLevels(p)) delete tiers[tier];
    }
  }
  dropRecommendedMarks(strategy, (p, t) => (pool == null || p === pool) && (tier == null || t === tier));
  return storeStrategyReasoning(strategy, reasoning);
}

/**
 * Write the reasoning levels an applied recommendation carries, never over
 * an operator's. `levels` is `{ [pool]: { [tier]: { level, model, why } } }`.
 *
 *   - A slot holding an operator's level (one without this module's mark),
 *     or a tier the operator set tier-wide, is kept as it is.
 *   - Otherwise the level is written into the pool+tier slot and marked.
 *   - A level an earlier apply wrote that this one no longer carries (a
 *     `gpt-6-terra` appeared, so medium is no longer a fallback) is removed,
 *     so the connector's own default for that tier applies again.
 *
 * Pure, like setRung: the caller saves state once.
 * @returns {{written: object[], kept: object[], cleared: object[]}}
 */
export function applyRecommendedReasoning(strategy, levels = {}) {
  const reasoning = getStrategyReasoning(strategy);
  const previous = getRecommendedReasoning(strategy);
  const marks = {};
  const result = { written: [], kept: [], cleared: [] };
  const wanted = (pool, tier) => {
    const level = levels?.[pool]?.[tier]?.level;
    return REASONING_LEVELS.includes(level) ? level : null;
  };
  for (const [pool, tiers] of Object.entries(previous)) {
    for (const [tier, mark] of Object.entries(tiers)) {
      if (reasoning.pools[pool]?.[tier] !== mark.level || wanted(pool, tier)) continue;
      delete reasoning.pools[pool][tier];
      result.cleared.push({ pool, tier, level: mark.level, model: mark.model });
    }
  }
  for (const pool of Object.keys(levels ?? {})) {
    for (const tier of STRATEGY_TIERS) {
      const level = wanted(pool, tier);
      if (!level) continue;
      const slot = reasoning.pools[pool]?.[tier] ?? null;
      const ours = slot != null && previous[pool]?.[tier]?.level === slot;
      if (slot != null && !ours) {
        result.kept.push({ pool, tier, level: slot, source: 'strategy-pool' });
        continue;
      }
      if (reasoning.tiers[tier] != null) {
        result.kept.push({ pool, tier, level: reasoning.tiers[tier], source: 'strategy-tier' });
        continue;
      }
      const entry = levels[pool][tier];
      const mark = {
        level,
        model: typeof entry.model === 'string' ? entry.model : null,
        why: typeof entry.why === 'string' ? entry.why : null,
      };
      (reasoning.pools[pool] ??= {})[tier] = level;
      (marks[pool] ??= {})[tier] = mark;
      result.written.push({ pool, tier, ...mark });
    }
  }
  storeStrategyReasoning(strategy, reasoning);
  storeRecommendedReasoning(strategy, marks);
  return result;
}

/** Effective `{ [pool]: { [tier]: { level, source } } }` for a pool list. */
export function reasoningEffective(pools, strategy = {}) {
  const effective = {};
  for (const pool of pools) {
    const connector = pool.connector ?? pool;
    effective[pool.name] = Object.fromEntries(STRATEGY_TIERS.map((tier) => {
      const resolved = resolveReasoningLevel({ connector, tier, strategy });
      return [tier, { level: resolved.applied, source: resolved.source }];
    }));
  }
  return effective;
}

export function configuredModel(connector) {
  if (connector.model) return connector.model;
  const index = connector.spawn?.cmd?.indexOf('--model') ?? -1;
  return index >= 0 ? connector.spawn.cmd[index + 1] ?? null : null;
}

// --- ranking -----------------------------------------------------------------
// One quality scale: the connector's quality rank (a family's base rank, or an
// exact row's). Benchmarks never share that scale. They only break ties
// between models of EQUAL rank, and each is compared only with its own kind:
// the datapack's OpenRouter index with other OpenRouter indices, then a
// connector-declared dated score with other declared scores. A model without
// one loses that tie-break and nothing else.
//
// Within one pool and family the newer version always wins. Its comparison
// key is never worse than any older member's in the same candidate list — it
// takes the best of them — so a missing price, benchmark, or local record
// cannot put it below its predecessor. Pace, pool cost, and price still order
// different families and pools; they never reorder one family.

/** Descending lexicographic order of two numeric keys; -1 means `a` first. */
function compareKeys(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const x = a[i] ?? -Infinity;
    const y = b[i] ?? -Infinity;
    if (x > y) return -1;
    if (x < y) return 1;
  }
  return 0;
}

/**
 * Sort `{ pool, model, key }` entries best first, newest first inside each
 * pool+family. Each entry gains `effectiveKey` and `inheritsFrom` (the older
 * family member whose standing a newer model took, or null).
 */
function rankCandidates(entries) {
  const families = new Map();
  for (const entry of entries) {
    const parts = entry.model.family ? versionLabelParts(entry.model.version) : null;
    entry.versionParts = parts;
    entry.groupLabel = parts ? `family:${entry.model.family}` : `model:${entry.model.id}`;
    entry.effectiveKey = entry.key;
    entry.inheritsFrom = null;
    if (!parts) continue;
    const group = JSON.stringify([entry.pool, entry.model.family]);
    if (!families.has(group)) families.set(group, []);
    families.get(group).push(entry);
  }
  for (const members of families.values()) {
    members.sort((a, b) => compareVersions(a.versionParts, b.versionParts));
    let best = null;
    for (let start = 0; start < members.length;) {
      let end = start;
      while (end < members.length
        && compareVersions(members[end].versionParts, members[start].versionParts) === 0) end += 1;
      // Members of one version do not inherit from each other (`x` and
      // `x[1m]`); each inherits only from strictly older versions.
      const batch = members.slice(start, end);
      for (const entry of batch) {
        if (best && compareKeys(best.key, entry.key) < 0) {
          entry.effectiveKey = best.key;
          entry.inheritsFrom = best.model;
        }
      }
      for (const entry of batch) {
        if (!best || compareKeys(entry.effectiveKey, best.key) < 0) {
          best = { key: entry.effectiveKey, model: entry.inheritsFrom ?? entry.model.id };
        }
      }
      start = end;
    }
  }
  return entries.sort((a, b) => compareKeys(a.effectiveKey, b.effectiveKey)
    || String(a.pool).localeCompare(String(b.pool))
    || a.groupLabel.localeCompare(b.groupLabel)
    || compareVersions(b.versionParts, a.versionParts)
    || a.model.id.localeCompare(b.model.id));
}

/** A pool's models by quality rank alone, newest first inside a family. */
function strongestFirst(connector, models) {
  return rankCandidates(models.map((model) => {
    const ranking = modelRanking(connector, model);
    return {
      pool: connector.name ?? '',
      model: { id: model, family: ranking.family, version: ranking.version },
      key: [ranking.qualityRank ?? 0],
    };
  })).map((entry) => entry.model.id);
}

/**
 * Resolve a model under the persisted routing policy. Once any model is
 * excluded, an implicit provider default is not trustworthy: Bullswarm pins
 * an allowed model through the connector-owned modelSelection flag, or marks
 * that pool ineligible when it cannot guarantee the policy.
 *
 * `excludeFree` (the pool's free-model setting is `never`, freeModelsBanned)
 * treats every free model as excluded too, the connector's own default
 * included when it is known to be free; a pool left with none is ineligible
 * with source `free-models-off`.
 */
export function resolveDispatchModel(connector, tier, {
  assignment = null,
  excludedModels = [],
  allowedModels = null,
  excludeFree = false,
} = {}) {
  const excluded = normalizeExcludedModels(excludedModels);
  const freeOff = (model) => excludeFree === true && isFreeModel(connector, model);
  const freeOffResult = {
    eligible: false, model: null, source: 'free-models-off',
    reason: `free models are off for ${connector.name}`,
  };
  if (Array.isArray(allowedModels)) {
    const enabled = unique(allowedModels).filter((model) => !isModelExcluded(model, excluded));
    const allowed = enabled.filter((model) => !freeOff(model));
    if (!allowed.length && enabled.length) return freeOffResult;
    if (!allowed.length) return {
      eligible: false, model: null, source: 'tier-selection-empty',
      reason: `no enabled model is assigned to ${tier}`,
    };
    const configured = configuredModel(connector);
    const candidates = strongestFirst(connector, allowed);
    if (connector.modelSelection?.flag && candidates[0]) {
      return { eligible: true, model: candidates[0], source: 'tier-selection' };
    }
    if (configured && allowed.includes(configured)) {
      return { eligible: true, model: configured, source: 'tier-selection-configured' };
    }
    return {
      eligible: false, model: null, source: 'tier-selection-unsupported',
      reason: `connector ${connector.name} cannot select an assigned ${tier} model`,
    };
  }
  if (assignment?.pool === connector.name && !isModelExcluded(assignment.model, excluded)
    && !freeOff(assignment.model)) {
    return { eligible: true, model: assignment.model, source: 'assignment' };
  }
  const configured = configuredModel(connector);
  // A default that is known to be free cannot be left to the CLI: pin another.
  if (!excluded.length && !freeOff(configured)) return { eligible: true, model: null, source: 'connector-default' };

  const tierModels = strongestFirst(connector, unique([...(connector.knownModels ?? []), configured])
    .filter((model) => !isModelExcluded(model, excluded))
    .filter((model) => modelRanking(connector, model).tier === tier));
  const candidates = tierModels.filter((model) => !freeOff(model));

  // Never fall back onto a model the connector marks never-recommend (such as
  // a premium or double-price variant); the configured model comes next.
  const fallback = candidates.find((model) => modelRanking(connector, model).autoRecommend !== false);
  if (connector.modelSelection?.flag && fallback) {
    return { eligible: true, model: fallback, source: 'exclusion-safe-tier-fallback' };
  }
  if (configured && !isModelExcluded(configured, excluded) && !freeOff(configured)) {
    return { eligible: true, model: configured, source: 'configured-model' };
  }
  if (tierModels.length > candidates.length || freeOff(configured)) return freeOffResult;
  return {
    eligible: false,
    model: null,
    source: 'model-policy-blocked',
    reason: `cannot guarantee an allowed ${tier} model while exclusions are active`,
  };
}

// --- rungs -------------------------------------------------------------------
// A rung is ONE pool's model plus its reasoning level for ONE effort tier —
// the two halves an operator actually chooses together, read and written as
// one row. Nothing new is persisted: the model half stays in
// `strategy.modelTiers[pool][model]` and the reasoning half in
// `strategy.reasoning.pools[pool][tier]`, so a rung view is a projection of
// state that already exists and setRung() is the two existing writers applied
// together. No migration, no schema change.

/**
 * Pool name and effort tier for one decision-log entry. Every writer has used
 * a slightly different shape (`bullswarm run` records no effort tier at all;
 * the V2 dispatcher records it under `routing.effort`), so these mirror the
 * accessors in src/lib/spend.js — a rung's local record counts exactly the
 * attempts expectedMinutesFor() would price for that lane and tier.
 */
function decisionPool(entry) {
  return entry?.picked ?? entry?.pool ?? entry?.poolName ?? null;
}

function decisionEffort(entry) {
  return entry?.effort ?? entry?.effortTier
    ?? entry?.routing?.effort ?? entry?.routing?.effortTier ?? null;
}

function medianOf(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * What this machine actually recorded for one pool on one effort tier:
 * dispatch count, median wall minutes, and ok share. Stopped and stalled
 * dispatches count as dispatches but add no minutes. `null` when nothing
 * matched — an unmeasured rung is unknown, never zero (spend doctrine S3).
 * Wall time comes from spend.js's attemptWindow(), so an entry with no usable
 * duration still counts as a dispatch but contributes no minutes.
 */
export function rungRecord(decisionLog, pool, tier) {
  const rows = resolveLeanDecisionLog(decisionLog)
    .filter((entry) => decisionPool(entry) === pool && decisionEffort(entry) === tier);
  if (!rows.length) return null;
  // Minutes come only from dispatches that ran their course: a stall is a
  // transport failure and a stopped dispatch was cut short (isDurationSample).
  // The dispatcher already drops stalls before it reads p50 for the free-pool
  // silence clock; this is what `bullswarm strategy` and `workflow usage`
  // display. okShare is a separate filter, below.
  const minutes = [];
  for (const row of rows) {
    if (!isDurationSample(row)) continue;
    const window = attemptWindow(row);
    if (window) minutes.push(window.minutes);
  }
  // A dispatch someone stopped (a workflow cancel, a plan revision, a pause) is
  // not a verdict on the pool. Older rows carry no failureKind, only the
  // dispatcher's fixed cancellation message.
  // A failure later shown false (`falseFailure`, e.g. a `not-produced` whose
  // worker wrote its files outside the cwd) is not one either, but it ran its
  // full length, so it keeps its minutes.
  const stopped = (row) => row.failureKind === 'cancelled' || row.why === 'workflow cancellation requested'
    || (typeof row.falseFailure === 'string' && row.falseFailure.length > 0);
  const verdicts = rows.filter((row) => typeof row.ok === 'boolean' && !stopped(row));
  return {
    dispatches: rows.length,
    medianMinutes: minutes.length ? Math.round(medianOf(minutes) * 100) / 100 : null,
    okShare: verdicts.length
      ? Math.round((verdicts.filter((row) => row.ok).length / verdicts.length) * 1000) / 1000
      : null,
  };
}

/**
 * Adapt whatever the caller injected into one `(query) => row|null` lookup.
 * Accepts a plain function or the datapack module's own pair
 * (`{datapack, rungEvidence}`), so core never parses a datapack itself and a
 * missing datapack simply means every rung reports no evidence.
 */
function evidenceLookup(evidence) {
  if (typeof evidence === 'function') return evidence;
  if (evidence && typeof evidence.rungEvidence === 'function') {
    return (query) => evidence.rungEvidence(evidence.datapack ?? null, query);
  }
  return () => null;
}

/**
 * The one-line evidence summary for a rung, or '' when there is no evidence.
 * Callers that need a table cell add their own `no evidence` placeholder; the
 * setup wizard prints nothing at all, which is why this returns an empty
 * string rather than a label.
 */
export function formatRungEvidence(evidence) {
  if (!evidence) return '';
  const parts = [];
  // Display rounding only — the row keeps the datapack's own number.
  if (evidence.blended != null) parts.push(`blended ${Math.round(evidence.blended * 1000) / 1000}`);
  if (evidence.costPerTask != null) parts.push(`${formatMoney(evidence.costPerTask)}/task`);
  if (evidence.tokensPerTask != null) {
    const tokens = Number(evidence.tokensPerTask);
    parts.push(`${tokens >= 1000 ? `${Math.round(tokens / 100) / 10}k` : Math.round(tokens)} tok/task`);
  }
  return parts.join(' \u00b7 ');
}

/** Keep only the three numbers a rung row reports, and only when real. */
function evidenceCells(row) {
  if (!row || typeof row !== 'object') return null;
  const cell = (value) => (value != null && Number.isFinite(Number(value)) ? Number(value) : null);
  const cells = {
    blended: cell(row.blended),
    costPerTask: cell(row.costPerTask),
    tokensPerTask: cell(row.tokensPerTask),
  };
  return Object.values(cells).some((value) => value != null) ? cells : null;
}

/**
 * Every rung: one row per enabled pool and configured effort tier.
 *
 * @param {object} input
 * @param {Array<object>} input.pools        pool views from buildPools()
 * @param {object} [input.connectors]        name -> connector, for pool views without one
 * @param {object} [input.strategy]          core state.strategy
 * @param {Array<object>} [input.decisionLog] core state.decisionLog
 * @param {Function|object|null} [input.evidence] lookup or {datapack, rungEvidence}
 * @param {string|null} [input.pool]         limit to one pool
 */
export function rungsFor({
  pools = [],
  connectors = {},
  strategy = {},
  decisionLog = [],
  evidence = null,
  pool: only = null,
} = {}) {
  const lookup = evidenceLookup(evidence);
  const tiers = STRATEGY_TIERS.filter((tier) => (strategy?.configuredTiers ?? []).includes(tier));
  // A disabled pool cannot take a dispatch, so it has no rung. The packaged
  // echo test fixture is disabled unless someone enabled it on purpose, which
  // is the same rule `strategy inventory` uses to keep it out of sight.
  const visible = pools
    .filter((pool) => pool.enabled !== false)
    .filter((pool) => only == null || pool.name === only)
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));
  const rows = [];
  for (const pool of visible) {
    const connector = pool.connector ?? connectors[pool.name] ?? pool;
    const notInPlan = planExclusionsForPool(strategy, pool.name);
    for (const tier of tiers) {
      const policy = resolveDispatchModel(connector, tier, {
        assignment: strategy?.assignments?.[tier] ?? null,
        excludedModels: [
          ...(strategy?.excludedModels ?? []),
          ...disabledModelsForPool(strategy, pool.name),
        ],
        allowedModels: selectedModelsForTier(strategy, pool.name, tier),
        excludeFree: freeModelsBanned(strategy, pool.name),
      });
      const reasoning = resolveReasoningLevel({
        connector, tier, model: policy.model, strategy: strategy ?? {},
      });
      let found = null;
      if (policy.model) {
        // Evidence is advisory: a broken or half-written datapack reports no
        // evidence rather than taking the whole rung table down with it.
        try {
          found = evidenceCells(lookup({
            pool: pool.name, tier, model: policy.model, reasoning: reasoning.applied,
          }));
        } catch { found = null; }
      }
      // Why a recommendation chose this level, where one did (RS7).
      const why = reasoning.source === 'recommendation'
        ? getRecommendedReasoning(strategy ?? {})[pool.name]?.[tier]?.why ?? null
        : null;
      rows.push({
        pool: pool.name,
        tier,
        model: policy.model,
        modelSource: policy.source,
        eligible: policy.eligible,
        reasoning: {
          applied: reasoning.applied,
          source: reasoning.source,
          requested: reasoning.requested,
          clamped: reasoning.clamped,
          ...(why ? { why } : {}),
        },
        evidence: found,
        record: rungRecord(decisionLog, pool.name, tier),
        // The lanes this rung is limited to (strategy set-rung --lanes); null = every lane.
        lanes: rungLanesFor(strategy, pool.name, tier),
        // The models this rung passed over because the pool's plan does not
        // include them, with when that was seen: the reason, not a pool state.
        ...(notInPlan.length ? { notInPlan } : {}),
      });
    }
  }
  return rows;
}

/**
 * Write one rung into `strategy`: the pool's model selection for that tier
 * and, when a level is given, that pool+tier reasoning level. Pure — the
 * caller saves state exactly once, so a rung can never land half-written.
 * A rung is singular per pool and tier, so the tier moves off whichever model
 * held it before; the model's OTHER tiers are preserved.
 */
export function setRung(strategy, { pool, tier, model, reasoning = null, lanes = undefined } = {}) {
  if (!pool) throw new Error('setRung needs a pool');
  if (!model) throw new Error('setRung needs a model');
  assertReasoningTier(tier);
  if (reasoning != null) assertReasoningLevel(reasoning);
  strategy.modelTiers = normalizeModelTiers(strategy.modelTiers);
  for (const [other, tiers] of Object.entries(strategy.modelTiers[pool] ?? {})) {
    if (other === model || !tiers.includes(tier)) continue;
    setModelTierSelection(strategy, pool, other, tiers.filter((entry) => entry !== tier));
  }
  const existing = normalizeModelTiers(strategy.modelTiers)[pool]?.[model] ?? [];
  setModelTierSelection(strategy, pool, model, [...existing, tier]);
  if (reasoning != null) setStrategyReasoning(strategy, { tier, level: reasoning, pool });
  // `lanes` undefined keeps the rung's lanes; null drops them (all lanes).
  if (lanes !== undefined) setRungLanes(strategy, pool, tier, lanes);
  // A rung configures its tier. Without this the model half is inert
  // (configuredModel ignores tiers outside configuredTiers) and rungsFor
  // never lists the row; `strategy set-model` has always done the same.
  strategy.configuredTiers = [...new Set([...(strategy.configuredTiers ?? []), tier])];
  return strategy;
}

export function parseDiscoveredModels(output, discovery = {}) {
  const parse = discovery.parse ?? 'lines';
  const include = discovery.includePattern ? new RegExp(discovery.includePattern, 'i') : null;
  const ignore = discovery.ignorePattern ? new RegExp(discovery.ignorePattern, 'i') : null;
  const models = [];
  for (const raw of String(output ?? '').split(/\r?\n/)) {
    let line = raw.trim();
    if (!line) continue;
    if (parse === 'bullets') {
      const match = line.match(/^[*+-]\s+(.+)$/);
      if (!match) continue;
      line = match[1].trim().split(/\s+/)[0];
    }
    if (parse === 'columns') line = line.replace(/^[*+-]\s+/, '').split(/\s{2,}|\t/)[0].trim();
    if (ignore?.test(line) || (include && !include.test(line))) continue;
    // `@` is kept where it opens the id or a path segment before a letter or
    // digit (Workers AI `@cf/<vendor>/<model>`), the rule isModelId pins by.
    if (!/^@?[a-zA-Z0-9](?:[a-zA-Z0-9._:/~-]|(?<=\/)@(?=[a-zA-Z0-9]))*$/.test(line)) continue;
    models.push(line);
  }
  return unique(models).slice(0, Number(discovery.maxModels ?? 250));
}

// Asynchronous on purpose: discovery runs every connector at once, and a
// synchronous list command (some take 15 s or more) would freeze the event
// loop while the protocol handshakes of other providers wait on their timers.
function defaultExecutor(command, args, opts) {
  // Starting the real CLI with the real home reads its login.
  assertCliAccess(`Starting ${command} for model discovery`, opts?.env);
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, {
      encoding: 'utf8',
      timeout: opts.timeoutMs,
      env: opts.env,
      maxBuffer: 8 * 1024 * 1024,
    }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
    // Match the old stdin: 'ignore' so a CLI never waits on an open pipe.
    child.stdin?.end();
  });
}

function normalizedDiscoveredModel(entry) {
  if (typeof entry === 'string') return { id: entry };
  if (!entry || typeof entry !== 'object' || typeof entry.id !== 'string') return null;
  const id = entry.id.trim();
  return id ? { ...entry, id } : null;
}

function rankDiscoveredModels(connector, discovered, command, error) {
  const configured = configuredModel(connector);
  const fallback = discovered.length ? [] : unique([
    ...(connector.knownModels ?? []), configured,
  ]).map((id) => ({ id }));
  const seen = new Set();
  const models = [...discovered, ...fallback].filter(({ id }) => {
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  }).map((entry) => {
    const { id } = entry;
    const ranking = modelRanking(connector, id);
    const { profile } = ranking;
    return {
      ...entry,
      id,
      tier: ranking.tier,
      qualityRank: ranking.qualityRank,
      family: ranking.family,
      version: ranking.version,
      // `unranked`: the CLI reported it, but no family rule or profile gives
      // it a tier yet. Listed in the report, never recommended.
      ranking: ranking.ranking,
      rankSource: ranking.rankSource,
      benchmark: profile?.benchmark ?? null,
      benchmarkScore: finiteOr(profile?.benchmark?.score, null),
      pricing: profile?.pricing ?? null,
      pricingSource: profile?.pricingSource ?? null,
      pricingUpdatedAt: profile?.pricingUpdatedAt ?? null,
      autoRecommend: ranking.autoRecommend,
      free: isFreeModel(connector, id),
      configured: id === configured,
    };
  });
  return {
    pool: connector.name,
    source: discovered.length ? 'cli' : (connector.knownModels?.length ? 'connector-fallback' : 'configured-only'),
    command,
    error,
    models,
  };
}

/** Synchronous fallback discovery from a connector's own knownModels + model. */
export function knownModelsDiscovery(connector) {
  return rankDiscoveredModels(connector, [], connector?.modelDiscovery?.cmd ?? null, null);
}

/**
 * True when `pool` is an enabled non-fixture pool that a home with existing
 * tier selections (`configuredTiers`) has never seen or configured yet.
 */
function isUnseededNewPool(strategy = {}, pool) {
  const name = typeof pool === 'string' ? pool : pool?.name;
  if (!name || !(strategy?.configuredTiers ?? []).length) return false;
  if (typeof pool === 'object' && (pool?.enabled === false || pool?.testFixture === true)) return false;
  if (Object.keys(normalizeModelTiers(strategy?.modelTiers)[name] ?? {}).length) return false;
  if ((strategy?.disabledModels?.[name] ?? []).length) return false;
  if (strategy?.lastReport?.discoveries && Object.prototype.hasOwnProperty.call(strategy.lastReport.discoveries, name)) return false;
  if (strategy?.rungSeeds?.[name]) return false;
  return true;
}

/**
 * True when `pool` needs first-time seeding OR was synchronously seeded by
 * `autoSetup` using `connector-fallback` and still awaits its first real CLI
 * discovery (which supplies per-model `reasoningLevels`).
 */
export function needsNewPoolDiscovery(strategy = {}, pool) {
  const name = typeof pool === 'string' ? pool : pool?.name;
  if (!name || !(strategy?.configuredTiers ?? []).length) return false;
  if (typeof pool === 'object' && (pool?.enabled === false || pool?.testFixture === true)) return false;
  if (isUnseededNewPool(strategy, pool)) return true;
  const canDiscoverViaCli = typeof pool === 'object'
    ? Boolean(pool?.hasCliDiscovery ?? pool?.connector?.modelDiscovery?.cmd?.length)
    : true;
  if (!canDiscoverViaCli) return false;
  const prev = strategy?.lastReport?.discoveries?.[name];
  return Boolean(strategy?.rungSeeds?.[name])
    && (!prev || (prev.source === 'connector-fallback' && !prev.error));
}

/** Lightweight pool view for seeding suggestions from a connector. */
export function seedCandidatePool(name, connector, { enabled = true, hasProviderDiscovery = false } = {}) {
  return {
    name,
    connector,
    enabled,
    hasCliDiscovery: Boolean(connector?.modelDiscovery?.cmd?.length || hasProviderDiscovery),
    testFixture: connector?.flags?.testFixture === true,
    pace: 0,
    costRank: connector?.costRank ?? 5,
    lanes: connector?.lanes ?? [],
    capabilities: connector?.capabilities ?? [],
  };
}

/**
 * Fill `state.strategy.modelTiers[pool]` from `report.providerSuggestions[pool]`
 * for pools new to a home that already holds configured tier picks, without
 * touching any other pool's approved picks, and record who/when/why under
 * `state.strategy.rungSeeds[pool]`.
 */
export function seedNewPoolRungs(state, report, candidatePools, {
  via, reason = null, now = Date.now(), by = toggleActor(),
} = {}) {
  state.strategy ??= {};
  const configured = STRATEGY_TIERS.filter((tier) => (state.strategy?.configuredTiers ?? []).includes(tier));
  if (!configured.length) return {};
  const seeded = {};
  for (const candidate of candidatePools ?? []) {
    if (!isUnseededNewPool(state.strategy, candidate)) continue;
    const pool = typeof candidate === 'string' ? candidate : candidate.name;
    const suggestions = report?.providerSuggestions?.[pool];
    if (!suggestions) continue;
    const discovery = report?.discoveries?.[pool];
    const rungs = {};
    const levels = {};
    for (const tier of configured) {
      const recommended = suggestions[tier]?.recommended ?? null;
      const model = recommended?.model ?? null;
      if (!model) continue;
      const existing = state.strategy.modelTiers?.[pool]?.[model] ?? [];
      setModelTierSelection(state.strategy, pool, model, [...existing, tier]);
      rungs[tier] = model;
      if (isReasoningLevel(recommended.reasoning) && recommended.reasoning !== 'default') {
        levels[tier] = { level: recommended.reasoning, model, why: recommended.why ?? null };
      }
    }
    if (!Object.keys(rungs).length) {
      // Skip only when the pool could not be evaluated (spent window or failed
      // discovery with no fallback models); a pool that genuinely has no pick on
      // `configuredTiers` (e.g. agy:claude when only `high` is configured) still
      // records `rungs: {}` so maybeRefreshStrategy does not re-discover it forever.
      if ((typeof candidate === 'object' && windowSpent(candidate))
        || (discovery && discovery.error && !(discovery.models ?? []).length)) {
        continue;
      }
    }
    if (Object.keys(levels).length && !state.strategy.reasoning?.pools?.[pool]) {
      const marks = getRecommendedReasoning(state.strategy);
      for (const [tier, info] of Object.entries(levels)) {
        setStrategyReasoning(state.strategy, { pool, tier, level: info.level });
        (marks[pool] ??= {})[tier] = info;
      }
      storeRecommendedReasoning(state.strategy, marks);
    }
    const record = {
      rungs,
      at: new Date(now).toISOString(),
      by,
      reason: typeof reason === 'string' && reason.trim() ? reason.trim() : null,
      via,
    };
    state.strategy.rungSeeds ??= {};
    const previous = state.strategy.rungSeeds[pool];
    const history = Array.isArray(previous?.history) ? previous.history : [];
    state.strategy.rungSeeds[pool] = {
      latest: record,
      history: [...history, record].slice(-POOL_TOGGLE_HISTORY),
    };
    seeded[pool] = record;
  }
  return seeded;
}

/**
 * Build a scoped strategy report for `pools`, seed any unseeded new pools, and
 * refresh `lastReport.discoveries` for seeded pools (including upgrading an
 * earlier `connector-fallback` entry to real CLI discovery).
 */
export function applyNewPoolSeeds(state, {
  connectors, pools, discoveries, via, reason = null, now = Date.now(), by = toggleActor(),
} = {}) {
  const report = buildStrategy({ connectors, pools, state, discoveries });
  const seeded = seedNewPoolRungs(state, report, pools, { via, reason, now, by });
  const updatedDiscoveries = [];
  for (const pool of pools ?? []) {
    const name = typeof pool === 'string' ? pool : pool?.name;
    if (!name || !discoveries?.[name]) continue;
    const enabledPool = typeof pool !== 'object' || (pool?.enabled !== false && pool?.testFixture !== true);
    if (seeded[name] || state.strategy?.rungSeeds?.[name] || enabledPool) {
      state.strategy ??= {};
      state.strategy.lastReport ??= {};
      if (!state.strategy.lastReport.discoveries || typeof state.strategy.lastReport.discoveries !== 'object') {
        state.strategy.lastReport.discoveries = {};
      }
      state.strategy.lastReport.discoveries[name] = discoveries[name];
      updatedDiscoveries.push(name);
    }
  }
  return { seeded, updatedDiscoveries, report };
}

// A refused login (login-access.js) ends the refresh: recorded as a failed
// discovery it would count as a refresh done and put off the real one.
export async function discoverConnectorModels(connector, {
  executor = defaultExecutor, provider = null, providerExecutor = null,
} = {}) {
  const discovery = connector.modelDiscovery ?? null;
  let discovered = [];
  let error = null;
  let command = discovery?.cmd ?? null;
  let probes = null;
  if (typeof provider?.module?.discoverModels === 'function') {
    try {
      const result = await provider.module.discoverModels(connector, {
        ...(provider.ctx ?? {}),
        ...(providerExecutor ? { executor: providerExecutor } : {}),
      });
      discovered = (result?.models ?? []).map(normalizedDiscoveredModel).filter(Boolean);
      command = result?.command ?? command;
      // A provider that probes each model (command-code's effort levels) says
      // how many it reached; kept so a cut-short pass shows in the report.
      if (result?.probes && typeof result.probes === 'object') probes = result.probes;
    } catch (err) {
      if (err?.code === 'login_access_refused') throw err;
      error = err.message;
    }
  } else if (discovery?.cmd?.length) {
    try {
      const output = await executor(discovery.cmd[0], discovery.cmd.slice(1), {
        timeoutMs: Number(discovery.timeoutMs ?? 20_000),
        env: withPoolEnv(process.env, connector),
      });
      discovered = parseDiscoveredModels(output, discovery).map((id) => ({ id }));
    } catch (err) {
      if (err?.code === 'login_access_refused') throw err;
      error = err.message;
    }
  }
  const ranked = rankDiscoveredModels(connector, discovered, command, error);
  return probes ? { ...ranked, probes } : ranked;
}

function subscriptionView(pool, state) {
  const connector = pool.connector ?? pool;
  const declared = {
    ...(connector.subscription ?? {}),
    ...(state.strategy?.subscriptions?.[pool.name] ?? {}),
  };
  const snapshot = pool.meterSnapshot ?? null;
  const monthlyQuota = snapshot?.monthly_quota ?? null;
  const monthlyPriceUsd = declared.monthlyPriceUsd != null && Number.isFinite(Number(declared.monthlyPriceUsd))
    ? Number(declared.monthlyPriceUsd) : null;
  const includedValueUsd = declared.includedValueUsd != null && Number.isFinite(Number(declared.includedValueUsd))
    ? Number(declared.includedValueUsd) : null;
  return {
    pool: pool.name,
    plan: declared.plan ?? snapshot?.plan_type ?? null,
    monthlyPriceUsd,
    includedValueUsd,
    valueMultiple: monthlyPriceUsd > 0 && includedValueUsd != null
      ? Math.round((includedValueUsd / monthlyPriceUsd) * 100) / 100 : null,
    // `quotaWindow` is the label as declared (it may name several windows,
    // e.g. "weekly+monthly+5h"); `pacingWindow` is the one window routing
    // actually paces this pool by — see src/meters/framework.js.
    quotaWindow: declared.quotaWindow ?? pool.connector?.meter?.window ?? null,
    pacingWindow: pool.pacingWindow
      ?? pacingWindowFor({ connector, subscription: state.strategy?.subscriptions?.[pool.name] }),
    quota: monthlyQuota,
    meterSource: pool.meterSource ?? 'none',
    usedPct: pool.usedPct ?? null,
    elapsedPct: pool.elapsedPct ?? null,
    surplus: pool.pace ?? null,
    // The reset the pacing ran to and where it came from: 'provider' when the
    // meter reported it, 'declared' when the operator did (--resets-at).
    resetsAt: pool.paceResetsAt ?? null,
    resetSource: pool.resetSource ?? null,
    declaredResetsAt: declared.resetsAt ?? null,
    valueSource: state.strategy?.subscriptions?.[pool.name]
      ? 'user-declared' : connector.subscription ? 'connector-default' : 'unknown',
  };
}

function openRouterQuality(metadata) {
  const indices = metadata?.indices ?? {};
  if (['agentic', 'coding', 'intelligence'].some((dimension) => Number.isFinite(Number(indices[dimension])))) {
    return Number(indices.agentic ?? 0) * 5
      + Number(indices.coding ?? 0) * 4
      + Number(indices.intelligence ?? 0) * 2;
  }
  const ranks = metadata?.ranks ?? {};
  const score = (rank, weight) => Number.isFinite(Number(rank))
    ? Math.max(0, 101 - Number(rank)) * weight : 0;
  return score(ranks.agentic, 5)
    + score(ranks.coding, 4)
    + score(ranks.intelligence, 2)
    + score(ranks.popularity, 0.25);
}

function apiPrice(metadata) {
  const input = finiteOr(metadata?.pricing?.inputUsdPerMillion, null);
  const output = finiteOr(metadata?.pricing?.outputUsdPerMillion, null);
  if (input == null && output == null) return null;
  return (input ?? 0) + (output ?? 0);
}

function finiteOr(value, fallback) {
  if (value == null || value === '' || typeof value === 'boolean') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * The comparison key of one model on one tier, best first (see "ranking"
 * above). Quality rank leads; the two benchmark kinds follow as tie-breaks;
 * then the tier's budget term from live pace and pool cost; API price last.
 * An unknown price loses only that last tie-break, and a newer family member
 * inherits its predecessor's key, so the unknown never costs it its place.
 */
function tierKey(model, pool, tier) {
  const rank = finiteOr(model.qualityRank, 0);
  // Presence in OpenRouter is availability evidence, not quality evidence:
  // only a real benchmark index or rank counts (externalQuality is null).
  const external = finiteOr(model.externalQuality, -Infinity);
  const declared = finiteOr(model.benchmarkScore, -Infinity);
  const pace = finiteOr(pool.pace, 0);
  const costRank = finiteOr(pool.costRank, 5);
  const free = model.free ? 1 : 0;
  const price = apiPrice(model) ?? apiPrice(model.openRouter);
  const cheapness = price == null ? -Infinity : -price;
  if (tier === 'high') return [rank, external, declared, pace - costRank, cheapness];
  if (tier === 'medium') return [rank, external, declared, pace * 2 - costRank * 5 + free * 10, cheapness];
  return [free, rank, external, declared, pace - costRank * 20, cheapness];
}

function enrichDiscoveries(discoveries, openRouterCatalog) {
  return Object.fromEntries(Object.entries(discoveries ?? {}).map(([pool, discovery]) => [pool, {
    ...discovery,
    models: (discovery.models ?? []).map((model) => {
      const external = openRouterMetadata(openRouterCatalog, model.id);
      const quality = openRouterQuality(external);
      return {
        ...model,
        ranking: model.ranking ?? (model.tier ? 'ranked' : 'unranked'),
        openRouter: external ? {
          id: external.id,
          indices: external.indices,
          ranks: external.ranks,
          pricing: external.pricing,
          pricingSource: external.pricingSource,
          created: external.created,
        } : null,
        externalQuality: quality > 0 ? Math.round(quality * 100) / 100 : null,
      };
    }),
  }]));
}

/** What a report says about one ranked candidate, and why it sits where it does. */
function candidateView(entry) {
  const { model } = entry;
  return {
    model: model.id,
    tier: model.tier ?? null,
    qualityRank: model.qualityRank ?? null,
    family: model.family ?? null,
    version: model.version ?? null,
    // The older family member whose standing this newer model took.
    inheritsFrom: entry.inheritsFrom,
    benchmarkScore: model.benchmarkScore ?? null,
    externalQuality: model.externalQuality ?? null,
    // A newest-generation stand-in for a stale family (see fallbackEntry).
    ...(entry.fallback ? { fallback: entry.fallback } : {}),
    // The tier's pick inside its price band (see bandEntry).
    ...(entry.priceBand ? { priceBand: entry.priceBand } : {}),
  };
}

/**
 * The recommendation a report stores for a tier's top candidate. A
 * newest-generation stand-in also carries the reasoning level it runs at and
 * why, which `applyStrategyRecommendations` writes as that pool's rung level.
 */
function recommendedView(entry, withPool) {
  if (!entry) return null;
  const standIn = entry.fallback ?? entry.priceBand ?? null;
  return {
    ...(withPool ? { pool: entry.pool } : {}),
    model: entry.model.id,
    ...(standIn ? { reasoning: standIn.reasoning, why: standIn.reason } : {}),
  };
}

/**
 * A tier's newest-generation stand-in (model-family.js generationFallback)
 * as a ranked entry, or null when the connector does not opt the tier in or
 * the serving family is current.
 *
 * It takes the standing of the candidate it replaces — the pool's best for
 * the tier, normally the stale family's newest member — so pools and
 * families of other providers are compared exactly as before. One trailing
 * key component puts it directly above that candidate and moves nothing
 * else. With no candidate to replace, it stands at the stale family's rank.
 * A tier no family serves has no rank of its own there (0): the stand-in is
 * the pool's own pick for it, and the tier-wide pick only where no other pool
 * serves the tier.
 */
function fallbackEntry(pool, connector, eligible, tier, ranked, listed) {
  const found = generationFallback(connector, eligible, tier);
  if (!found) return null;
  const replaced = ranked[0] ?? null;
  // Nothing left to replace (the operator disabled the stale model): the
  // stand-in still speaks for the family, so it takes the standing of that
  // family's newest listed model, and only failing that the family's rank.
  const staleNewest = replaced || !found.staleFamily ? null : listed
    .filter((model) => model.family === found.staleFamily && model.tier === tier)
    .sort((a, b) => compareVersions(versionLabelParts(b.version), versionLabelParts(a.version)))[0] ?? null;
  const base = replaced?.effectiveKey
    ?? tierKey(staleNewest ?? { ...found.model, qualityRank: found.staleRank }, pool, tier);
  const reasoning = suggestedReasoningLevel(connector, found.model, found.reasoning ?? 'max');
  const entry = {
    pool: pool.name,
    poolView: pool,
    model: found.model,
    key: [...base, 1],
    fallback: {
      family: found.family,
      generation: found.generation,
      staleFamily: found.staleFamily,
      staleVersion: found.staleVersion,
      replaces: replaced?.model.id ?? staleNewest?.id ?? null,
      reasoning: reasoning.applied,
      reasoningClamped: reasoning.clamped,
      reason: found.reason,
    },
  };
  entry.effectiveKey = entry.key;
  entry.inheritsFrom = null;
  return entry;
}

function recommendationModels(pool, discovery) {
  const models = discovery?.models ?? [];
  const connector = pool.connector ?? pool;
  const providerId = connector.profile?.providerId ?? null;
  if (!providerId) return models;
  const prefix = `${providerId}/`;
  const configured = configuredModel(connector);
  return models.filter((model) => model.id.startsWith(prefix) || model.id === configured);
}

/**
 * Effort tier -> lane, DERIVED from the canonical lane/effort tables in
 * src/workflow/action-validator.js rather than restated here. Three tables
 * used to describe this one relation (audit B6/C1) and two of them disagreed.
 *
 * The canonical tables run lane -> effort, so inverting them needs a stated
 * rule, because the relation is not one-to-one — `analyze` and `build` both
 * default to `medium`, and no lane defaults to `high`:
 *
 *   1. The tier's lane is the lane KIND_DEFAULTS pairs with that effort most
 *      often. Two of the three `high` kinds (architecture,
 *      adversarial-acceptance) are `analyze`, so high -> analyze.
 *   2. A tie goes to the most specialised lane — the one with the fewest kinds
 *      overall. `analyze` and `build` have one `medium` kind each (check,
 *      implement), and `build` carries two kinds to `analyze`'s four, so
 *      medium -> build. Likewise low -> chore over `analyze`'s io-read.
 *   3. Remaining ties are alphabetical, so the map is total and stable.
 *
 * DEFAULT_EFFORT_BY_LANE supplies the lane universe, so a lane the validator
 * does not know can never appear in a tier context.
 */
// Kernel-owned kinds are excluded from the count above. A `digest` is written
// from a kernel template rather than an author's prompt, so it describes a
// mechanism, not a nature of work that should define which lane a tier routes
// to; counting it would flip low from chore to analyze on the strength of an
// action no planner has to reason about.
const KERNEL_OWNED_KINDS = new Set(['digest']);

function deriveTierLane(tier) {
  const lanes = new Set(Object.keys(DEFAULT_EFFORT_BY_LANE));
  const kinds = Object.entries(KIND_DEFAULTS)
    .filter(([name, kind]) => !KERNEL_OWNED_KINDS.has(name) && lanes.has(kind.lane))
    .map(([, kind]) => kind);
  const totalKinds = (lane) => kinds.filter((kind) => kind.lane === lane).length;
  const atTier = new Map();
  for (const kind of kinds) {
    if (kind.effort !== tier) continue;
    atTier.set(kind.lane, (atTier.get(kind.lane) ?? 0) + 1);
  }
  const ranked = [...atTier.entries()].sort(
    (a, b) => b[1] - a[1] || totalKinds(a[0]) - totalKinds(b[0]) || a[0].localeCompare(b[0]),
  );
  return ranked[0]?.[0] ?? null;
}

/** The derived tier -> lane map. Computed, never typed. */
export const TIER_LANES = Object.freeze(Object.fromEntries(
  STRATEGY_TIERS.map((tier) => [tier, deriveTierLane(tier)]),
));

/**
 * Per-tier routing context. The lane half is derived (above); the capability
 * half is strategy's own — nothing else declares which capabilities an effort
 * tier needs, so it stays stated here.
 */
export const TIER_CONTEXTS = {
  high: {
    lane: TIER_LANES.high,
    capabilities: ['strong-analysis', 'workflow-planning'],
    description: 'analysis and autonomous orchestration',
  },
  medium: {
    lane: TIER_LANES.medium,
    capabilities: ['code-reading', 'file-editing'],
    description: 'implementation and verification',
  },
  low: {
    lane: TIER_LANES.low,
    capabilities: [],
    description: 'bounded chores and low-cost work',
  },
};

/**
 * Whether a pool fits a tier's context. A tier is a level of effort, and work
 * on any lane can run at any tier, so a pool's OWN rungs (`ownRungs`) only
 * need the pool to serve some lane: a lane limit (`strategy set-lanes grok
 * analyze`) decides which work the pool takes, never which tiers it keeps
 * (it used to empty grok's medium and low rungs, 2026-11-17). The tier-wide
 * pick still stands for the tier's typical lane (medium = build) and keeps
 * the strict check. Dispatch enforces the lane itself (pool-lanes.js).
 */
function supportsContext(pool, context, { ownRungs = false } = {}) {
  const lanes = lanesOf(pool, []);
  const capabilities = pool.capabilities ?? pool.connector?.capabilities ?? [];
  const laneFits = ownRungs ? lanes.length > 0 : lanes.includes(context.lane);
  return laneFits
    && context.capabilities.every((capability) => capabilities.includes(capability));
}
/**
 * A tier's pick inside its price band (price-band.js priceBandPick) as a
 * ranked entry, or null when the connector does not opt in, a price is
 * missing, or the pool's best candidate is already that model.
 *
 * Like a generation fallback it takes the standing of the candidate it
 * replaces, one trailing key component above it, so other pools compare
 * against the tier's usual standing. It runs at the connector's reasoning
 * for the tier, which apply writes as that pool's rung level.
 */
function bandEntry(pool, connector, listed, eligible, tier, ranked) {
  const found = priceBandPick(connector, listed, eligible, tier);
  const replaced = ranked[0] ?? null;
  if (!found || replaced?.model.id === found.model.id) return null;
  const base = replaced?.effectiveKey
    ?? tierKey({ ...found.model, qualityRank: found.reference.qualityRank }, pool, tier);
  const reasoning = found.reasoning
    ? suggestedReasoningLevel(connector, found.model, found.reasoning)
    : { applied: null, clamped: false };
  const entry = {
    pool: pool.name,
    poolView: pool,
    model: found.model,
    key: [...base, 1],
    priceBand: {
      generation: found.generation,
      reference: found.reference.id,
      price: found.price,
      band: found.band,
      replaces: replaced?.model.id ?? null,
      reasoning: reasoning.applied,
      reasoningClamped: reasoning.clamped,
      reason: found.reason,
    },
  };
  entry.effectiveKey = entry.key;
  entry.inheritsFrom = null;
  return entry;
}

export function buildStrategy({ connectors, pools, state, discoveries, openRouterCatalog = null }) {
  const rankedDiscoveries = enrichDiscoveries(discoveries, openRouterCatalog);
  const subscriptions = pools.map((pool) => subscriptionView(pool, state));
  const tiers = ['high', 'medium', 'low'];
  const suggestions = {};
  const providerSuggestions = {};
  // pool -> tier -> the newest-generation stand-in, shared by both views.
  const fallbacks = {};
  for (const pool of pools) {
    providerSuggestions[pool.name] = {};
    fallbacks[pool.name] = {};
    const disabled = new Set([
      ...normalizeExcludedModels(state.strategy?.excludedModels),
      ...disabledModelsForPool(state.strategy, pool.name),
    ]);
    // What this pool may recommend on any tier; the newest generation is read
    // from these.
    const listed = recommendationModels(pool, rankedDiscoveries[pool.name]);
    const freeOff = freeModelsBanned(state.strategy, pool.name);
    const enabled = listed
      .filter((model) => model.tier
        && model.autoRecommend !== false
        && !disabled.has(model.id.toLowerCase()));
    const eligible = enabled.filter((model) => !(freeOff && model.free));
    for (const tier of tiers) {
      const context = TIER_CONTEXTS[tier];
      if (pool.enabled === false || windowSpent(pool) || !supportsContext(pool, context, { ownRungs: true })) continue;
      const candidates = rankCandidates(eligible
        .filter((model) => model.tier === tier)
        .map((model) => ({ pool: pool.name, model, key: tierKey(model, pool, tier) })));
      const connector = pool.connector ?? pool;
      const band = bandEntry(pool, connector, listed, eligible, tier, candidates);
      const fallback = band ?? fallbackEntry(pool, connector, eligible, tier, candidates, listed);
      if (fallback) {
        fallbacks[pool.name][tier] = fallback;
        // The band's pick may also be an ordinary candidate of the tier; it
        // is listed once, as the pick.
        if (band) candidates.splice(0, candidates.length,
          ...candidates.filter((entry) => entry.model.id !== band.model.id));
        candidates.unshift(fallback);
      }
      // Nothing left for the tier only because its models are free: say so.
      const freeOnly = !candidates.length && enabled.some((model) => model.tier === tier);
      providerSuggestions[pool.name][tier] = {
        recommended: recommendedView(candidates[0], false),
        candidates: candidates.map((entry) => ({
          ...candidateView(entry),
          openRouter: entry.model.openRouter,
        })),
        ...(freeOnly ? { ineligible: `free models are off for ${pool.name}` } : {}),
      };
    }
  }
  // A model no family rule or profile classifies is still reported, by pool,
  // so a new CLI model is visible the day it appears. It has no tier, so no
  // tier's candidate list can ever recommend it.
  const unranked = pools.flatMap((pool) => recommendationModels(pool, rankedDiscoveries[pool.name])
    .filter((model) => !model.tier)
    .map((model) => ({
      pool: pool.name,
      model: model.id,
      ranking: 'unranked',
      reason: 'new model: no family rule or model profile gives it a tier yet',
    })));
  // Free models lead the low tier only where some pool may still run them.
  const freeModelsFirst = pools.some((pool) => !freeModelsBanned(state.strategy, pool.name));
  for (const tier of tiers) {
    const context = TIER_CONTEXTS[tier];
    const candidates = [];
    const signedOut = [];
    for (const pool of pools) {
      // A pool whose sign-in is dead runs nothing now, so it is not the tier's
      // recommendation. Its own suggestion above stays: apply writes the pool's
      // rungs from it, and they must be there when it is signed in again.
      if (pool.enabled === false) continue;
      if (pool.meterSignInFailed === true) {
        if (supportsContext(pool, context)) signedOut.push(pool.name);
        continue;
      }
      if (windowSpent(pool)) continue;
      if (!supportsContext(pool, context)) continue;
      const discovery = rankedDiscoveries[pool.name];
      // The same exclusions the pool's own suggestion honours, so a tier is
      // never pinned to a model the operator turned off for that pool.
      const disabled = disabledModelsForPool(state.strategy, pool.name);
      for (const model of recommendationModels(pool, discovery)) {
        if (model.tier !== tier) continue;
        if (model.autoRecommend === false) continue;
        if (isModelExcluded(model.id, state.strategy?.excludedModels)) continue;
        if (disabled.includes(model.id.toLowerCase())) continue;
        if (model.free && freeModelsBanned(state.strategy, pool.name)) continue;
        candidates.push({ pool: pool.name, poolView: pool, model, key: tierKey(model, pool, tier) });
      }
      const fallback = fallbacks[pool.name]?.[tier];
      if (fallback?.priceBand) {
        for (let i = candidates.length - 1; i >= 0; i -= 1) {
          if (candidates[i].pool === pool.name && candidates[i].model.id === fallback.model.id) candidates.splice(i, 1);
        }
      }
      if (fallback) candidates.push({ ...fallback });
    }
    rankCandidates(candidates);
    const configured = state.strategy?.assignments?.[tier] ?? null;
    suggestions[tier] = {
      assignment: configured,
      recommended: recommendedView(candidates[0], true),
      requirements: context,
      // Only when the tier has no model because its logins are signed out.
      ...(!candidates.length && signedOut.length ? { signedOut } : {}),
      candidates: candidates.slice(0, 8).map((candidate) => ({
        pool: candidate.pool,
        ...candidateView(candidate),
        benchmark: candidate.model.benchmark,
        free: candidate.model.free,
        pricing: candidate.model.pricing,
        pace: candidate.poolView.pace ?? null,
      })),
      basis: tier === 'high'
        ? 'analysis/workflow-planning capability, then quality rank (the newest version wins inside a family), benchmarks only to break equal ranks, then live quota surplus and cost rank'
        : tier === 'medium'
          ? 'build/editing capability, then quality rank (the newest version wins inside a family), benchmarks only to break equal ranks, then live quota surplus, cost rank, and API price'
          : `chore capability${freeModelsFirst ? ' and free models first' : ' first (free models are off)'}, then quality rank (the newest version wins inside a family), benchmarks only to break equal ranks, then cost rank, live quota surplus, and API price`,
    };
  }
  return {
    schemaVersion: 'bullswarm.strategy.v1',
    capturedAt: new Date().toISOString(),
    subscriptions,
    discoveries: rankedDiscoveries,
    suggestions,
    providerSuggestions,
    unranked,
    openRouter: openRouterCatalog ? {
      capturedAt: openRouterCatalog.capturedAt,
      source: openRouterCatalog.source,
      benchmarksSource: openRouterCatalog.upstream?.benchmarks ?? null,
      rankingsSource: openRouterCatalog.upstream?.rankings ?? null,
      cache: openRouterCatalog.cache,
      error: openRouterCatalog.error ?? null,
    } : null,
    excludedModels: normalizeExcludedModels(state.strategy?.excludedModels),
    // Present only once someone set it, so an unset home's report is unchanged.
    ...(state.strategy?.freeModels !== undefined || state.strategy?.freeModelsByPool !== undefined
      ? { freeModels: freeModelsView(state.strategy) } : {}),
    // pool -> the models its plan was seen not to include: why each pool's
    // suggestions skip them. The pools themselves stay offered.
    notInPlan: Object.fromEntries(pools
      .map((pool) => [pool.name, planExclusionsForPool(state.strategy, pool.name)])
      .filter(([, entries]) => entries.length)),
    caveats: [
      'Model availability comes from local CLI discovery plus connector fallbacks.',
      'Tier and quality rank come from connector family rules and model profiles; inside a family the newest version always ranks first.',
      'Benchmark and pricing fields come from the dated Bullswarm datapack or connector metadata.',
      'OpenRouter agentic, coding, and intelligence indices only break ties between models of equal quality rank.',
      'A discovered model no family rule or profile classifies is listed under unranked and never recommended.',
      'Where a connector opts a tier into generationFallback and the family serving it has no model in the newest generation, that tier takes the next-lower family\'s newest-generation model at the declared reasoning level; a tier no family serves takes the best-ranked family\'s newest model the same way.',
      'Where a connector opts into priceBand, each tier takes the best newest-generation model whose dated API price is no more than what the model serving that tier one generation back cost, at the tier\'s normal reasoning; without both prices the family order decides.',
      'API-equivalent prices may not match subscription quota debits.',
      'Unknown license value, token counters, pricing, or benchmarks remain null; Bullswarm does not invent them.',
    ],
  };
}

export async function discoverAllModels(connectors, opts = {}) {
  const outputs = new Map();
  const baseExecutor = opts.executor ?? defaultExecutor;
  const memoizedExecutor = (command, args, execOpts) => {
    const key = JSON.stringify([command, args, execOpts?.timeoutMs, execOpts?.env]);
    // One run per distinct command, shared by every connector that asks for
    // it; the executor may answer synchronously (tests) or with a promise.
    if (!outputs.has(key)) {
      outputs.set(key, (async () => baseExecutor(command, args, execOpts))());
    }
    return outputs.get(key);
  };
  const providerOutputs = new Map();
  const memoizedProviderExecutor = (providerName, fn) => {
    if (typeof fn !== 'function') return undefined;
    return (request) => {
      const envEntries = Object.entries(request?.env ?? {})
        .filter(([, value]) => value != null)
        .sort(([a], [b]) => a.localeCompare(b));
      const key = JSON.stringify([providerName, request?.command, request?.args, request?.input ?? null, request?.timeoutMs, envEntries]);
      if (!providerOutputs.has(key)) {
        providerOutputs.set(key, (async () => fn(request))());
      }
      return providerOutputs.get(key);
    };
  };
  const entries = await Promise.all(Object.values(connectors).map(async (connector) => {
    const provider = opts.providers?.find((candidate) => candidate.pools?.includes(connector.name)) ?? null;
    const discovery = await discoverConnectorModels(connector, {
      executor: memoizedExecutor,
      provider,
      providerExecutor: memoizedProviderExecutor(provider?.name, opts.providerExecutors?.[provider?.name]),
    });
    return [connector.name, discovery];
  }));
  return Object.fromEntries(entries);
}
