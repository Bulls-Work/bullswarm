// The Home page renderer.
//
// The model in home-model.js supplies the width-independent rows. This module
// paints those rows and keeps hit-region registration in the same body builder
// contract used by the dashboard shell.

import { asciiGlyphsPreferred, glyphs } from '../lib/glyphs.js';
import { finiteOrNull } from '../lib/num.js';
import { refusalResetKnown } from '../meters/framework.js';
import { dayKey } from './history.js';
import { meterBar, paceWord, resetPassed, untilText } from './usage-view.js';
import {
  chartRowCount,
  compactRow,
  cut,
  formatDashboardValue,
  periodToggle,
  progressBar,
  rule,
  seriesColor,
} from './dash-kit.js';
import {
  fitTickRows,
  slotLabelLine,
  spendFootnote,
  spendTicks,
  tickText,
} from './stat-kit.js';
import {
  measuredTaskMinutes,
  cardDurationText,
  medianRunDuration,
  isFinishedRun,
  recordMoneyPair,
  runStatusMark,
  todayDateLabel,
  todayLicenceRows,
  todayTopRuns,
  todayRows,
  verifyRoundLabel,
} from './home-model.js';
import { ageText, minutesText, moneyText } from './dashboard-value-text.js';
import { blank, dimText, meterAnsi, strong, tint, visibleLength } from './dashboard-ansi.js';
import { planProgress, planStripParts, runEconomics } from './run-model.js';
import { PERIOD_ITEMS } from './dashboard-pages.js';
import { pushColumns } from './dashboard-frame.js';
import { stateStartedAt, workflowRunLabel } from './dashboard-run-state.js';
import { wrapLines } from './dashboard-agent-detail.js';
import { attemptMetric, tokenSourceOf } from './metrics.js';
import { taskAttempt } from './metrics-legacy.js';
import { apiMoney, formatMoney } from '../lib/usage-basis.js';
import { honestApiTotalText, recordSpendFacts, spendFacts } from './spend-facts.js';
import { taskKey } from '../lib/tasks.js';
import { waitingFacts } from './v3-display.js';
import { formatDeadline, resetWaitingSteps } from './reset-wait.js';

const BUDGET_WEEK_POOLS = 4;
// From this width up the Today band and the period band are each two halves
// of equal width; below it the page is one column: cards, licences, running,
// budget, chart, by pool, by model, by project.
const HALVES_WIDTH = 110;
const HALF_GAP = 2;
// Rows a breakdown section shows before it counts the rest as `+N more`.
const BREAKDOWN_ROWS = 4;
// The weekly-quota bar in the licence table: this wide when there is room, and
// never narrower than the minimum before a column is dropped instead.
const QUOTA_BAR_MAX = 10;
const QUOTA_BAR_MIN = 4;
const TABLE_GAP = 2;
const EIGHTHS = Object.freeze(['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█']);

function taskIdText(task) {
  const raw = String(task?.id ?? task?.taskFile ?? 'task');
  return raw.length > 14 ? raw.slice(-8) : raw;
}

function taskPoolModelText(task) {
  return [task?.pool, task?.model].filter((value) => value != null && String(value).trim()).join(' · ')
    || 'pool/model unavailable';
}

function taskElapsedText(task, nowMs) {
  return ageText(task?.startedAt, nowMs) || 'time pending';
}

/**
 * `parts` joined with ` · ` in lines of at most `width` cells, a line breaking
 * only at a join: a part longer than a whole line wraps at its own spaces.
 */
function joinedLines(parts, width) {
  const lines = [];
  for (const part of parts.map(String).filter(Boolean)) {
    const last = lines.at(-1);
    if (last != null && visibleLength(`${last} · ${part}`) <= width) lines[lines.length - 1] = `${last} · ${part}`;
    else lines.push(...wrapLines([part], width));
  }
  return lines.length ? lines : [''];
}

function todayPadded(value, width) {
  const text = String(value ?? '');
  return `${cut(text, width)}${' '.repeat(Math.max(0, width - visibleLength(cut(text, width))))}`;
}

function cardStatusText(status) {
  const value = String(status ?? '').replaceAll('_', ' ');
  if (value === 'completed') return 'completed';
  if (value === '—') return '—';
  return value || '—';
}

/** A card's money slot: the pair's own words, never a second rendering. */
function cardMoneySlot(raw) {
  const text = String(raw ?? '').trim();
  if (!text || text.startsWith('api unknown') || text.startsWith('sub unknown')) return blank();
  return text.replace(/ api( ·|$)/, '$1');
}

function cardLines(card, width, { task = false } = {}) {
  const inner = Math.max(1, width - 2);
  const goal = cut(String(card.name ?? 'run'), Math.max(1, inner - 3));
  const project = cut(String(card.project ?? blank()), Math.max(1, inner - 9));
  const status = cardStatusText(card.status);
  // A v3 card has no verdict slot (null); a waiting one names its command.
  const verdict = card.verdict === null ? '' : ` · ${String(card.verdict ?? '—')}`;
  const next = card.next ? ` · ${card.next}` : '';
  const duration = cardDurationText(card.minutes) ?? blank();
  const steps = card.steps?.done != null && card.steps?.total != null
    ? `${card.steps.done}/${card.steps.total}` : '—';
  const money = card.money ?? recordMoneyPair(card.record ?? {});
  // Each slot is the pair's own wording — the whole amount with its estimate
  // glyph, or `≥$X` when the run holds attempts that
  // were never priced. The card never re-derives an amount of its own.
  const api = cardMoneySlot(money.apiSlotText ?? money.apiText);
  const subscription = cardMoneySlot(money.subscriptionText);
  const content = [
    task ? ` ${project} · task · ${status}` : ` ${project} · ${status}${verdict}${next}`,
    ` ${duration} · steps ${steps}`,
    ` API ${api} · subscription ${subscription}`,
  ];
  const title = cut(goal, Math.max(1, inner - 3));
  return [
    `┌─ ${title}${'─'.repeat(Math.max(0, width - 4 - visibleLength(title)))}┐`,
    ...content.map((line) => `│${cut(line, inner).padEnd(inner)}│`),
    `└${'─'.repeat(Math.max(0, width - 2))}┘`,
  ].map((line) => `${line.slice(0, width)}${' '.repeat(Math.max(0, width - visibleLength(line)))}`);
}

function taskCardModel(task) {
  const minutes = measuredTaskMinutes(task);
  // The task is one attempt; its money is summed like any run's (metrics.js).
  const record = {
    attemptMetrics: [attemptMetric(taskAttempt(task), { role: 'worker' })],
    tokenSource: task?.tokenSource ?? null,
  };
  return {
    record,
    id: taskKey(task),
    name: String(task?.goal ?? task?.lane ?? task?.id ?? task?.taskFile ?? 'task')
      .split(/\r?\n/).find((line) => line.trim())?.trim() ?? 'task',
    project: task?.project ?? '—',
    status: task?.ok === false ? 'failed' : task?.endedAt || task?.finishedAt ? 'completed' : 'running',
    verdict: '—',
    minutes: { active: minutes, span: minutes, label: 'active' },
    steps: { done: task?.endedAt || task?.finishedAt ? 1 : 0, total: 1 },
    money: recordMoneyPair(record),
    active: !task?.endedAt && !task?.finishedAt,
  };
}

/** Two halves of equal width for a band `width` wide, and the gutter between. */
function bandHalves(width) {
  const half = Math.max(1, Math.floor((width - HALF_GAP) / 2));
  return { half, gap: Math.max(HALF_GAP, width - half * 2) };
}

/**
 * Two stacks of `{ text, action }` lines painted side by side, the right one
 * starting at the same column on every row. A stack that ends first leaves
 * blanks, so the taller one keeps its rows; each line keeps its own action,
 * so a click or a hover lands on the card, pool or chart it belongs to.
 */
function pushHalves(body, left, right, { half, gap }) {
  const rows = Math.max(left.length, right.length);
  for (let index = 0; index < rows; index += 1) {
    const l = left[index] ?? { text: '' };
    const r = right[index] ?? { text: '' };
    const leftText = cut(String(l.text ?? ''), half);
    const rightText = cut(String(r.text ?? ''), half);
    const parts = [{ text: leftText, action: l.action ?? null }];
    if (visibleLength(rightText)) {
      parts.push({ text: ' '.repeat(half - visibleLength(leftText) + gap) });
      parts.push({ text: rightText, action: r.action ?? null });
    }
    body.parts(parts);
  }
}

/** Stacked lines, full width: each clickable line keeps its own action. */
function pushStack(body, lines) {
  for (const line of lines) {
    if (line.action) body.row(line.text, line.action);
    else body.push(line.text);
  }
}

/** A card's painted lines, each carrying the action of the run it opens. */
function cardRows(card, width) {
  const action = card.task
    ? { kind: 'task', taskId: card.id }
    : { kind: 'run', runId: card.record?.runId ?? card.id };
  return cardLines(card, width, { task: card.task }).map((text) => ({ text, action }));
}

/**
 * A money figure as a table cell: two decimals behind the estimate glyph the
 * figure's basis earns, and no `$` — the column header carries the unit. A
 * partly-priced subtotal is always `≈`, whatever the worst token source says.
 * A recorded fraction of a cent reads `<0.01`, never a free-looking `0.00`.
 */
function tableMoney(value, tokenSource = null) {
  const money = value && typeof value === 'object' ? value : { usd: value, partial: false };
  const usd = finiteOrNull(money?.usd);
  if (usd == null) return null;
  const glyph = money.partial ? '≥' : tokenSource === 'estimated:utf8-bytes/4' ? '~' : '';
  return { usd, glyph };
}

const tableMoneyText = (money) => (money == null ? null
  : `${money.glyph}${money.usd > 0 && money.usd < 0.005 ? '<0.01' : money.usd.toFixed(2)}`);

/** The rougher of two estimate glyphs, for a total over both. */
const worseGlyph = (a, b) => (a === '≥' || b === '≥' ? '≥' : a === '~' || b === '~' ? '~' : a === '≈' || b === '≈' ? '≈' : '');

/**
 * One pool's licence facts as table cells, from the model's own fields:
 *
 *   agent min     `workerMinutes`, the pool entry's `minutes` summed over
 *                 today's finished workflows: the wall time their attempts ran
 *                 on this pool (the model's worker-minutes);
 *   weekly quota  `weeklyShare`, the percent of the pool's weekly window that
 *                 work used: the calibration ledger's measured drop, or the
 *                 pool's pace estimate (its measured %/minute rate times the
 *                 minutes), which is marked `≈`; unknown stays unknown;
 *   API $         the API-equivalent price, `≈` when some attempts went
 *                 unpriced and the figure is the priced attempts' subtotal;
 *   unpriced      the attempts that subtotal leaves out;
 *   plan $        the subscription money the rollups recorded.
 *
 * A null cell is unknown and paints as a dim dash.
 */
function licenceCells(row) {
  const minutes = finiteOrNull(row?.workerMinutes);
  const pct = finiteOrNull(row?.weeklyShare);
  const api = row?.apiFacts ? tableMoney(apiMoney(row), row?.tokenSource) : null;
  // A pool's plan money is its share of an account-wide meter: an estimate.
  const plan = tableMoney(row?.subscriptionUsd);
  if (plan) plan.glyph = '≈';
  const unpriced = row?.countsIncomplete || finiteOrNull(row?.attempts) == null
    ? null : finiteOrNull(row?.apiFacts?.unmeasured);
  return {
    minutes,
    minutesText: minutes == null ? null : minutes.toFixed(1),
    pct,
    quotaText: pct == null ? null : `${row?.shareBasis === 'pace' ? '≈' : ''}${pct.toFixed(1)}%`,
    api,
    apiText: tableMoneyText(api),
    unpriced,
    unpricedText: unpriced == null ? null : String(unpriced),
    plan,
    planText: tableMoneyText(plan),
  };
}

/**
 * The licence table's columns. `drop` orders what goes when the half cannot
 * hold them all: the highest first, and a column no pool measured before any
 * column that carries a number. The pool name is never dropped.
 */
const LICENCE_COLUMNS = Object.freeze([
  Object.freeze({ key: 'pool', head: 'pool', drop: 0 }),
  Object.freeze({ key: 'minutes', head: 'agent min', text: 'minutesText', drop: 3 }),
  Object.freeze({ key: 'quota', head: 'weekly quota', text: 'quotaText', drop: 2, bar: true }),
  Object.freeze({ key: 'api', head: 'API $', text: 'apiText', drop: 1 }),
  Object.freeze({ key: 'unpriced', head: 'unpriced', text: 'unpricedText', drop: 5 }),
  Object.freeze({ key: 'plan', head: 'plan $', text: 'planText', drop: 4 }),
]);

/** The total row's cells: a column is summed only when every row knows it. */
function licenceTotals(cells) {
  const all = (key) => cells.length > 1 && cells.every((cell) => cell[key] != null);
  const money = (key) => {
    if (!all(key)) return null;
    return tableMoneyText({
      usd: cells.reduce((sum, cell) => sum + cell[key].usd, 0),
      glyph: cells.reduce((glyph, cell) => worseGlyph(glyph, cell[key].glyph), ''),
    });
  };
  const totals = {
    // Each pool's weekly quota is its own window: a sum of their percents
    // measures nothing, so the quota column never has a total.
    minutesText: all('minutes') ? cells.reduce((sum, cell) => sum + cell.minutes, 0).toFixed(1) : null,
    apiText: money('api'),
    unpricedText: all('unpriced') ? String(cells.reduce((sum, cell) => sum + cell.unpriced, 0)) : null,
    planText: money('plan'),
  };
  return Object.values(totals).some((value) => value != null) ? totals : null;
}

/**
 * The `── licences · today ──` block: a rule in the same style as the page's
 * other blocks, one header row naming each column and its unit, one row per
 * pool that worked today with its name in the colour the `by pool` bars use,
 * numbers right-aligned so their decimals line up, a total row where a column
 * is known for every pool, and one dim legend line. A half too narrow for
 * every column shrinks the quota bar first and then drops whole columns —
 * never a number cut short. Returns `{ text, action }` lines `width` wide.
 */
function licenceTableLines(rows, width) {
  const lines = [{ text: rule('licences · today', null, width) }];
  if (!rows.length) {
    lines.push({ text: dimText(' no measured pool work today', width) });
    return lines;
  }
  const content = Math.max(1, width - 1);
  const cells = rows.map(licenceCells);
  const totals = licenceTotals(cells);
  const textsOf = (column) => [
    ...cells.map((cell) => cell[column.text]),
    ...(totals ? [totals[column.text]] : []),
  ];
  const known = (column) => column.key === 'pool' || cells.some((cell) => cell[column.text] != null);
  const valueWidth = (column) => textsOf(column).reduce((most, text) => Math.max(most, visibleLength(text ?? blank())), 0);
  const anyBar = cells.some((cell) => cell.pct != null);
  const names = rows.map((row) => String(row?.name ?? blank()));
  const nameWidth = Math.max(4, ...names.map((name) => name.length), totals ? 5 : 0);

  // Widest first: every column with the longest bar, then a shorter bar, then
  // one column fewer — the least useful, an all-unknown one before any other.
  let kept = LICENCE_COLUMNS.filter((column) => column.key !== 'unpriced'
    || cells.some((cell) => (cell.unpriced ?? 0) > 0));
  const widthOf = (column, bar) => {
    if (column.key === 'pool') return nameWidth;
    const value = valueWidth(column);
    return Math.max(column.head.length, column.bar && anyBar && bar ? bar + 1 + value : value);
  };
  const total = (columns, bar) => columns.reduce((sum, column, index) => sum + (index ? TABLE_GAP : 0) + widthOf(column, bar), 0);
  let bar = QUOTA_BAR_MAX;
  for (;;) {
    bar = QUOTA_BAR_MAX;
    while (bar > QUOTA_BAR_MIN && total(kept, bar) > content) bar -= 1;
    if (total(kept, bar) <= content || kept.length <= 2) break;
    const rank = (column) => column.drop + (known(column) ? 0 : 10);
    const victim = kept.reduce((worst, column) => (rank(column) > rank(worst) ? column : worst), kept[0]);
    kept = kept.filter((column) => column !== victim);
  }
  if (kept.some((column) => column.bar) && total(kept, bar) > content) bar = 0;
  // The quota bar takes whatever the kept columns leave, up to its cap.
  const spare = content - total(kept, bar);
  if (bar > 0 && spare > 0) bar = Math.min(QUOTA_BAR_MAX, bar + spare);
  const widths = kept.map((column) => widthOf(column, bar));
  // Names only give way when even the two narrowest columns cannot fit.
  const over = total(kept, bar) - content;
  if (over > 0) widths[0] = Math.max(1, widths[0] - over);

  const dash = dimText(blank(), 1);
  const paintRow = (values) => ` ${values.map((value, index) => {
    const text = value ?? dash;
    const fill = ' '.repeat(Math.max(0, widths[index] - visibleLength(text)));
    return `${index ? ' '.repeat(TABLE_GAP) : ''}${index ? `${fill}${text}` : `${text}${fill}`}`;
  }).join('')}`.replace(/ +$/, '');

  lines.push({ text: dimText(paintRow(kept.map((column) => column.head)), width) });
  rows.forEach((row, at) => {
    const cell = cells[at];
    const values = kept.map((column, index) => {
      if (column.key === 'pool') {
        const name = cut(names[at], widths[index]);
        return tint(name, seriesColor(names[at]));
      }
      const text = cell[column.text];
      if (text == null) return null;
      if (!column.bar || !bar || cell.pct == null) return text;
      // One track length for every row, so the bars compare and the
      // percents still line up at the column's right edge.
      const track = tint(progressBar(cell.pct / 100, bar), seriesColor(names[at]));
      return `${track} ${text.padStart(valueWidth(column))}`;
    });
    lines.push({ text: paintRow(values), action: { kind: 'page', page: 'budget', pool: row.name } });
  });
  if (totals) {
    lines.push({ text: paintRow(kept.map((column) => (column.key === 'pool' ? 'total' : totals[column.text] ?? ''))) });
  }
  const legend = ['≈ ~ estimate', '≥ partly priced'];
  let legendText = ` ${legend.join(' · ')}`;
  while (visibleLength(legendText) > width && legend.length > 1) {
    legend.pop();
    legendText = ` ${legend.join(' · ')}`;
  }
  lines.push({ text: dimText(legendText, width) });
  return lines;
}

/**
 * Home's today block. From 110 columns up it is two equal halves: the top
 * three runs stacked on the left, each card as wide as its half, and the
 * licence table on the right. Below that the cards stack full width and the
 * table reads under them.
 */
function homeTodayBand(model, opts, body) {
  const width = Number(opts.width) || 120;
  const narrow = opts.narrow ?? width < 100;
  const nowMs = opts.nowMs ?? Date.now();
  const today = todayRows(model, nowMs);
  const cards = todayTopRuns(model, nowMs, { limit: 3 });
  const used = new Set(cards.map((card) => card.id));
  // Standalone `bullswarm run` records fill an unused card slot only when
  // fewer than three workflows are available. The real snapshot has seven
  // workflows, so it remains workflow-only while a task-only home is useful.
  for (const task of today.tasks) {
    if (cards.length >= 3) break;
    const id = taskKey(task);
    if (used.has(id)) continue;
    const card = taskCardModel(task);
    card.task = true;
    cards.push(card);
    used.add(id);
  }
  const date = todayDateLabel(today.date, { year: !narrow });
  body.push(todayPadded(`Home · Today · ${date} · top ${cards.length} runs (active first)`, width));
  const licenceRows = todayLicenceRows(model, today, nowMs);
  const noCards = { text: dimText(' no runs captured in the real snapshot', width) };
  if (width >= HALVES_WIDTH) {
    const halves = bandHalves(width);
    const left = cards.length ? cards.flatMap((card) => cardRows(card, halves.half)) : [noCards];
    pushHalves(body, left, licenceTableLines(licenceRows, halves.half), halves);
  } else {
    pushStack(body, cards.length ? cards.flatMap((card) => cardRows(card, width)) : [noCards]);
    body.push('');
    pushStack(body, licenceTableLines(licenceRows, width));
  }
  const uniqueRows = (kind, key) => {
    const seen = new Set();
    return body.regions
      .filter((region) => region.action?.kind === kind)
      .map((region) => ({ [key]: region.action[key], y: region.y }))
      .filter((row) => {
        if (row[key] == null || seen.has(row[key])) return false;
        seen.add(row[key]);
        return true;
      });
  };
  body.runRows = uniqueRows('run', 'runId');
  body.taskRows = uniqueRows('task', 'taskId');
  body.cursorAction = body.runRows[0]
    ? { kind: 'run', runId: body.runRows[0].runId }
    : body.taskRows[0] ? { kind: 'task', taskId: body.taskRows[0].taskId } : null;
  const result = {
    workflowCount: today.workflows.length,
    taskCount: today.tasks.length,
    verified: today.workflows.filter((record) => record.verified === true).length,
  };
  Object.defineProperty(result, 'cards', { value: cards, enumerable: false });
  return result;
}

function percentText(value, digits = 0) {
  const amount = Number(value);
  if (value == null || !Number.isFinite(amount)) return null;
  return `${amount.toFixed(digits)}%`;
}

function shareText(value) {
  const amount = Number(value);
  if (value == null || !Number.isFinite(amount)) return null;
  return `${Math.round(amount * 100)}%`;
}

function paceOnly(text) {
  const word = String(text ?? '').replace(/\s*[+\u2212-]\d+pp$/, '').trim();
  return word || blank();
}

function quotaRefusalText(row, nowMs = Date.now()) {
  const marker = row?.quotaRefusal;
  if (row?.meterSource !== 'quota-refusal' && !marker) return null;
  const raw = row?.quotaRefusedAt
    ?? marker?.refusedAt
    ?? marker?.refused_at
    ?? null;
  const at = Date.parse(raw ?? '');
  // A marker whose reset was guessed keeps no pool out (framework.js).
  const known = refusalResetKnown(marker ?? row?.meterSnapshot?.quota_refusal);
  const minutes = Number.isFinite(at) ? Math.max(0, Math.floor((nowMs - at) / 60_000)) : null;
  const age = minutes == null ? 'recently' : minutes < 1 ? 'just now' : `${minutes}m ago`;
  return known ? `blocked · refused ${age}` : `refused ${age} · reset unknown`;
}

/** The assignment a run's step was dispatched under, if one was recorded. */
function assignmentOf(model, runId, actionId) {
  return (model.assignments ?? []).find((entry) => entry.runId === runId && entry.actionId === actionId) ?? null;
}

/** The pool a step's newest attempt ran on, for the `step@pool` label. */
function stepPool(row, actionId) {
  const attempt = (row?.state?.attempts ?? []).findLast((entry) => entry.actionId === actionId);
  return attempt?.pool ?? null;
}

/**
 * `widget-lib@cmd ▇▇▇▇▇▇░░░░ 15m/17m`, the per-step bar the prototype draws
 * beside the plan strip.
 */
function stepBarText(action, assignment, { width = 24, nowMs = Date.now(), pool = null } = {}) {
  const expected = finiteOrNull(assignment?.expectedMinutes);
  const startedMs = Date.parse(assignment?.startedAt ?? action?.startedAt ?? '');
  const elapsed = Number.isFinite(startedMs) ? Math.max(0, (nowMs - startedMs) / 60_000) : null;
  const short = pool == null ? null : String(pool).split(':').pop();
  const actionName = String(action.id);
  const clock = elapsed == null ? blank() : minutesText(elapsed);
  const measured = expected != null && expected > 0 && elapsed != null;
  const timing = `${clock}/${measured ? minutesText(expected) : blank()}`;
  // Pool names are identity labels. Keep the full `action@pool` only when it
  // can fit beside the timing and minimum bar; otherwise drop the pool as a
  // whole instead of letting compactRow paint an `openc…` fragment.
  const fullName = short ? `${actionName}@${short}` : actionName;
  const name = short && visibleLength(fullName) + visibleLength(timing) + 2 + 4 <= width
    ? fullName : actionName;
  const bars = Math.max(4, Math.min(10, width - visibleLength(name) - visibleLength(timing) - 2));
  const bar = measured
    ? tint(progressBar(elapsed / expected, bars), 'green')
    : tint((asciiGlyphsPreferred() ? '.' : '░').repeat(bars), 'dim');
  return {
    measured,
    text: compactRow([
      { text: name, grow: true, min: 1 },
      bar,
      timing,
    ], { width }),
  };
}

/** The `── budget · this week ──` block: one meter row per pool and one dim
 * reset/pace row beneath it. */
function budgetWeekLines(body, model, { width, narrow, nowMs }) {
  const metered = (model.budget?.rows ?? [])
    .filter((row) => row.usedPct != null)
    .sort((a, b) => (b.usedPct ?? 0) - (a.usedPct ?? 0));
  const rows = metered.slice(0, BUDGET_WEEK_POOLS);
  const leftOut = metered.length - rows.length;
  body.push('');
  body.push(rule('budget · this week', null, width));
  if (!rows.length) {
    body.push(dimText(' no pool reported a licence meter · bullswarm doctor checks the meters', width));
    return;
  }
  const nameWidth = Math.min(16, rows.reduce((most, row) => Math.max(most, String(row.name).length), 0));
  const unpriced = [];
  for (const row of rows) {
    const name = cut(String(row.name), nameWidth).padEnd(nameWidth);
    const used = percentText(row.usedPct) ?? blank();
    // After its reset the number is the window before's: said, not drawn as a bar.
    const over = resetPassed(row.resetsAt, nowMs);
    const pace = over ? { text: '' } : paceWord(row.usedPct, row.elapsedPct);
    const refused = quotaRefusalText(row, nowMs);
    const money = row.subscription?.windowUsd == null
      ? blank()
      : formatMoney(row.subscription.windowUsd);
    if (row.subscription?.windowUsd == null) unpriced.push(row.name);
    const fits = row.fits == null
      ? null
      : `${row.fits} medium run${row.fits === 1 ? '' : 's'} fit${row.fits === 1 ? 's' : ''}`;
    const tail = narrow
      ? visibleLength(`${name} ${used} `) + 12
      : visibleLength(`${name} `) + 46;
    // The meter is capped: past 64 cells a longer bar says nothing more, so
    // the extra width at 200 columns goes to the row's words instead.
    const bar = meterBar(over ? 0 : row.usedPct, over ? null : row.elapsedPct, Math.max(4, Math.min(64, width - tail - 2)), { ansi: meterAnsi() });
    const severity = refused ? 'red' : over ? 'green' : row.usedPct >= 80 ? 'red' : row.usedPct >= 50 ? 'amber' : 'green';
    body.row(
      narrow
        ? compactRow([
          { text: ` ${name}`, width: nameWidth + 1 },
          bar,
          { text: strong(used), width: 4, align: 'right' },
          { text: tint(refused ?? paceOnly(pace.text), severity), grow: true, min: 3 },
        ], { width })
        : compactRow([
          { text: ` ${name}`, width: nameWidth + 1 },
          bar,
          { text: `${strong(used)} used`, width: 10, align: 'right', gap: 2 },
          { text: money, width: 8, align: 'right', gap: 2 },
          { text: tint(fits ?? blank(), severity), grow: true, min: 6, gap: 2 },
        ], { width }),
      { kind: 'page', page: 'budget', pool: row.name },
    );
    const reset = over ? 'reset since this reading' : narrow
      ? `resets ${row.resetsAt ? untilText(row.resetsAt, nowMs) : blank()}`
      : `resets ${row.resetsText ?? blank()}`;
    const elapsed = over ? null : percentText(row.elapsedPct);
    body.push(dimText(
      `   ${[reset, ...(narrow ? [row.subscription?.windowUsd == null ? null : money] : [elapsed ? `${elapsed} elapsed` : null, refused ?? pace.text ?? null])].filter(Boolean).join(' · ')}`,
      width,
    ));
  }
  if (leftOut > 0) {
    body.push(dimText(
      ` +${leftOut} more metered pool${leftOut === 1 ? '' : 's'} · b opens Budget`,
      width,
    ));
  }
  if (unpriced.length) {
    if (narrow) {
      body.push(dimText(` ${blank()} money: no declared subscription price`, width));
      body.push(dimText('   bullswarm strategy set-subscription', width));
    } else {
      body.push(dimText(
        ` ${blank()} money: no declared subscription price for ${unpriced.join(', ')} · bullswarm strategy set-subscription <pool> --monthly-usd`,
        width,
      ));
    }
  }
  if (unpriced.length < rows.length) {
    body.push(dimText(' money at the declared subscription price, pro-rated over the window', width));
  }
}

/** The local midnight `days` after the day `ms` falls on. */
function dayStart(ms, days = 0) {
  const date = new Date(ms);
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() + days);
  return date.getTime();
}

/**
 * The chart's slots, oldest first. A day period has one slot for every day in
 * it, today included, so a day nothing ran on is a drawn zero rather than a
 * missing column; `All time` keeps the model's weekly buckets. A slot is
 * `{ from, usd, partial, source, unpriced, unknown }`: `usd` null with
 * `unknown` set is a day whose runs recorded no price at all.
 */
function spendSlots(spend, periodId, nowMs) {
  const buckets = spend?.buckets ?? [];
  const slotOf = (bucket, from) => {
    const money = bucket ? apiMoney(bucket) : null;
    const ran = (bucket?.runs ?? 0) > 0;
    const attempts = finiteOrNull(bucket?.attempts);
    const priced = finiteOrNull(bucket?.pricedAttempts);
    return {
      from,
      usd: money ? money.usd : ran ? null : 0,
      partial: Boolean(money?.partial),
      source: money ? tokenSourceOf(bucket?.tokenSource, money.usd) : null,
      unpriced: money?.partial && attempts != null && priced != null ? Math.max(0, attempts - priced) : 0,
      unknown: !money && ran,
    };
  };
  if (spend?.bucketBy === 'week') return buckets.map((bucket) => slotOf(bucket, bucket.from));
  const days = periodId === '30d' ? 30 : 7;
  const byKey = new Map(buckets.map((bucket) => [String(bucket.key ?? dayKey(bucket.from)), bucket]));
  return Array.from({ length: days }, (_, index) => {
    const from = dayStart(nowMs, index - (days - 1));
    return slotOf(byKey.get(dayKey(from)) ?? null, from);
  });
}

/**
 * The spent-per-day chart, `width` wide: one bar per slot from a $0 baseline,
 * a tick every few rows labelled in whole dollars (`~$400` when the bars are
 * approximate — an estimate, or a day with unpriced attempts left out — and
 * `$400` when every bar is a provider-reported whole), the day under each
 * bar, and at most one dim line saying what the bars leave out.
 *
 * `lines`, when given, is how many lines the chart fills: the half beside the
 * breakdowns asks for their height, so no empty block sits under the chart.
 * Each tick interval then takes a whole number of rows and the bars scale to
 * them; the one or two rows that leave over sit above the top tick as
 * headroom, so every tick still marks its exact amount.
 */
function spendChartLines(model, opts, width, { lines: fill = null } = {}) {
  const spend = model.stats?.spendPerDay ?? null;
  const period = PERIOD_ITEMS.find((item) => item.id === opts.period) ?? PERIOD_ITEMS[0];
  const weekly = spend?.bucketBy === 'week';
  const slots = spendSlots(spend, period.id, opts.nowMs ?? Date.now());
  const drawn = slots.filter((slot) => slot.usd != null && slot.usd > 0);
  if (!drawn.length) {
    return [dimText(slots.some((slot) => slot.unknown)
      ? ' no finished run recorded an estimate'
      : ' no finished run in this period', width)];
  }
  const estimated = drawn.some((slot) => slot.source == null || slot.source === 'unknown' || String(slot.source).startsWith('estimated:'));
  const mark = estimated ? '~' : drawn.some((slot) => slot.partial) ? '≥' : '';
  const ticks = spendTicks(Math.max(...drawn.map((slot) => slot.usd)));
  const top = ticks.at(-1);
  const unpriced = slots.reduce((sum, slot) => sum + slot.unpriced, 0);
  const unknownDays = slots.filter((slot) => slot.unknown).length;
  const notes = [
    spendFootnote(unpriced),
    unknownDays ? `${blank()} no price recorded` : null,
  ].filter(Boolean);
  // The plot's rows: what `lines` leaves after the baseline, the day labels
  // and the note, else the terminal height's share.
  const room = fill == null ? null : fill - 2 - (notes.length ? 1 : 0);
  const fitted = fitTickRows(ticks, room == null ? chartRowCount(opts.height ?? 36) : room, {
    rounding: room == null ? 'round' : 'floor',
  });
  const perTick = fitted.rowsPerTick;
  const scaled = fitted.scaledRows;
  const rows = fitted.rowCount;
  const gutter = Math.max(...ticks.map((tick) => tickText(tick, mark).length));
  const ascii = asciiGlyphsPreferred();
  const plot = Math.max(slots.length, width - gutter - 3);
  const cell = Math.max(1, Math.floor(plot / slots.length));
  const barWidth = cell <= 2 ? 1 : Math.max(1, Math.min(8, Math.round(cell * 0.6)));
  const lead = Math.max(0, Math.floor((cell - barWidth) / 2));
  // A day that spent anything keeps at least one eighth, so it never reads
  // as the zero a day with no run draws.
  const eighths = slots.map((slot) => (slot.usd > 0
    ? Math.max(1, Math.round((slot.usd / top) * scaled * 8)) : 0));
  const lines = [];
  for (let row = rows; row >= 1; row -= 1) {
    const tick = row % perTick === 0 ? ticks[row / perTick] ?? null : null;
    const axis = tick == null ? (ascii ? '|' : '│') : (ascii ? '|' : '┤');
    let line = ` ${(tick == null ? '' : tickText(tick, mark)).padStart(gutter)} ${dimText(axis, 1)}`;
    slots.forEach((slot, index) => {
      const filled = Math.max(0, Math.min(8, eighths[index] - (row - 1) * 8));
      const glyph = filled ? (ascii ? (filled >= 4 ? '#' : '.') : EIGHTHS[filled - 1]) : null;
      let painted = glyph ? tint(glyph.repeat(barWidth), 'cyan') : ' '.repeat(barWidth);
      // A day whose runs recorded no price at all is unknown, not zero.
      if (!glyph && row === 1 && slot.unknown) painted = `${dimText(blank(), 1)}${' '.repeat(barWidth - 1)}`;
      line += `${' '.repeat(lead)}${painted}${' '.repeat(Math.max(0, cell - lead - barWidth))}`;
    });
    lines.push(line.replace(/ +$/, ''));
  }
  const baseline = `${ascii ? '+' : '┼'}${(ascii ? '-' : '─').repeat(cell * slots.length)}`;
  lines.push(` ${tickText(0, mark).padStart(gutter)} ${dimText(baseline, baseline.length)}`);
  lines.push(`${' '.repeat(gutter + 3)}${slotLabelLine(slots, { cell, weekly, room: Math.max(cell * slots.length, plot) })}`);
  if (notes.length) lines.push(dimText(` ${notes.join(' · ')}`, width));
  return lines;
}

/**
 * One breakdown section, `width` wide: its dim label, then up to four rows of
 * name, bar and figure across the whole width, then `+N more` when the period
 * holds more. Pools and models read their share of the period's agent
 * minutes; projects read their run count, the bar that count's share.
 */
function breakdownSection(label, list, { width, role, runs = false, nameWidth }) {
  const shown = list.slice(0, BREAKDOWN_ROWS);
  const more = list.length - shown.length;
  const allRuns = list.reduce((sum, row) => sum + (finiteOrNull(row.runs) ?? 0), 0);
  const figures = shown.map((row) => (runs
    ? (finiteOrNull(row.runs) == null ? null : String(row.runs))
    : shareText(row.minutesShare)));
  const figureWidth = Math.max(4, ...figures.map((text) => visibleLength(text ?? blank())));
  const bars = Math.max(3, width - 1 - nameWidth - 1 - figureWidth - 1);
  const rows = shown.map((row, index) => {
    const name = String(row.name ?? '?');
    const share = runs
      ? (allRuns > 0 ? (finiteOrNull(row.runs) ?? 0) / allRuns : null)
      : finiteOrNull(row.minutesShare);
    const bar = share == null ? ' '.repeat(bars) : tint(progressBar(share, bars), seriesColor(name) ?? role);
    const figure = (figures[index] ?? blank()).padStart(figureWidth);
    return ` ${cut(name, nameWidth).padEnd(nameWidth)} ${bar} ${figure}`;
  });
  return [
    dimText(` ${label}`, width),
    ...(rows.length ? rows : [dimText(' no finished run in this period', width)]),
    ...(more > 0 ? [dimText(` +${more} more`, width)] : []),
  ];
}

/**
 * The period band's cells: the spent-per-day chart, then `by pool`,
 * `by model` and `by project`, each `{ action, rows }` and `cellWidth` wide.
 * The breakdowns share one name column, so their bars start together. With
 * `chartLines` the chart cell is that many lines tall, its label included.
 */
function breakdownCells(model, opts, { cellWidth, chartLines = null }) {
  const breakdown = model.stats?.overview?.breakdown ?? { pools: [], models: [], projects: [] };
  const spend = model.stats?.spendPerDay ?? null;
  const lists = {
    pools: breakdown.pools ?? [], models: breakdown.models ?? [], projects: breakdown.projects ?? [],
  };
  const longest = Object.values(lists)
    .flatMap((list) => list.slice(0, BREAKDOWN_ROWS))
    .reduce((most, row) => Math.max(most, String(row.name ?? '?').length), 6);
  const nameWidth = Math.min(longest, Math.max(6, Math.floor((cellWidth - 1) * 0.45)));
  const section = (label, key, role, tab, runs = false) => ({
    action: { kind: 'tab', tab },
    rows: breakdownSection(label, lists[key], { width: cellWidth, role, runs, nameWidth }),
  });
  return [
    {
      action: { kind: 'trend', metric: 'spend' },
      rows: [
        dimText(` spent per ${spend?.bucketBy === 'week' ? 'week' : 'day'}`, cellWidth),
        ...spendChartLines(model, opts, cellWidth, { lines: chartLines == null ? null : chartLines - 1 }),
      ],
    },
    // The Stats tab each section opens: Spending (by pool), Model and Project
    // views (STATS_TABS in dashboard.js).
    section('by pool · share of agent minutes', 'pools', 'green', 'spending'),
    section('by model · share of agent minutes', 'models', 'purple', 'model'),
    section('by project · runs', 'projects', 'orange', 'project', true),
  ];
}

/**
 * The period band under its toggle: the chart in the left half and the three
 * breakdowns stacked in the right one, a blank row between them; below 110
 * columns the four read one under another. Each line keeps its cell's action,
 * so a click on the chart opens the spend trend and one on a section its tab.
 * In halves the chart is as tall as the stack beside it.
 */
function periodBand(model, opts, body) {
  const { width } = opts;
  const split = width >= HALVES_WIDTH;
  const halves = split ? bandHalves(width) : null;
  const cellWidth = split ? halves.half : width;
  const [, ...sections] = breakdownCells(model, opts, { cellWidth });
  const linesOf = (cell) => cell.rows.map((text) => ({ text, action: cell.action }));
  const stacked = sections.flatMap((cell, index) => [
    ...(index ? [{ text: '' }] : []),
    ...linesOf(cell),
  ]);
  const [chart] = breakdownCells(model, opts, { cellWidth, chartLines: split ? stacked.length : null });
  if (split) pushHalves(body, linesOf(chart), stacked, halves);
  else {
    pushStack(body, linesOf(chart));
    body.push('');
    pushStack(body, stacked);
  }
}

/**
 * The period's median run, with the basis it was measured on: active minutes,
 * or the span a period with no provable active interval falls back to — said
 * as `span`, because a span is never passed off as active time.
 */
function medianRunText(model) {
  const overview = model.stats?.overview ?? null;
  const median = medianRunDuration(model.rollups ?? [], {
    from: overview?.from ?? null,
    to: overview?.to ?? null,
  });
  if (median.minutes == null) return blank();
  return median.basis === 'span' ? `span ${minutesText(median.minutes)}` : minutesText(median.minutes);
}

/** A run row's duration: active minutes, else the span it recorded, said so. */
function recentDurationText(record) {
  const active = finiteOrNull(record?.minutes?.active);
  if (active != null && active >= 0) return minutesText(active);
  const span = finiteOrNull(record?.minutes?.span ?? record?.minutes?.wall);
  return span == null || span < 0 ? blank() : `span ${minutesText(span)}`;
}

/**
 * `Runs: 56 · 43 one-step · 13 workflows`: the total first, then its two
 * kinds, so the figure and the sentence under it name the same number. A v2
 * verified share follows only when no run in the period carries a v3 proof
 * (proofFigure says that instead): one old run must not read as "0% verified".
 */
function runsFigure(total, oneStep, verified, verifiable = total, { proof = null } = {}) {
  const single = Math.max(0, Math.min(total, Number(oneStep) || 0));
  const count = (value) => tint(String(value), 'orange');
  const share = verifiable && !proof ? shareText(verified / verifiable) : null;
  const verdict = verifiable && !proof ? ` · verified ${count(verified)}${share ? ` (${share})` : ''}` : '';
  if (!single) return `Workflows: ${strong(count(total))}${verdict}`;
  if (single === total) return `Runs: ${strong(count(total))}`;
  const workflows = total - single;
  return `Runs: ${strong(count(total))} · ${count(single)} one-step · ${count(workflows)} workflow${workflows === 1 ? '' : 's'}${verdict}`;
}

/** `Steps: 15 proven · 8 answer checked · 2 citations checked · 1 accepted · 30 unproven`, the proof line's words. */
function proofFigure(proof, { plain = false } = {}) {
  if (!proof) return null;
  const count = (value) => (plain ? String(value) : tint(String(value), 'orange'));
  const parts = [
    proof.proven ? `${count(proof.proven)} proven` : null,
    proof.answerChecked ? `${count(proof.answerChecked)} answer checked` : null,
    proof.citationsChecked ? `${count(proof.citationsChecked)} citations checked` : null,
    proof.accepted ? `${count(proof.accepted)} accepted by choice` : null,
    proof.unproven ? `${count(proof.unproven)} unproven` : null,
  ].filter(Boolean);
  return parts.length ? `Steps: ${parts.join(' · ')}` : null;
}

function summaryBand(body, model, opts) {
  const { width, narrow } = opts;
  const overview = model.stats?.overview ?? null;
  const keys = overview?.keys ?? null;
  if (!keys) return;
  const projects = model.stats?.projects ?? null;
  const verified = keys.verifiedRuns ?? (overview.breakdown?.projects ?? []).reduce((sum, row) => sum + (row.verified ?? 0), 0);
  const runs = keys.workflows ?? 0;
  // The period's spend through the shared money rule: the strict total when
  // every attempt was priced, else the recorded subtotal named with its
  // coverage, so this line can never say `unknown` while the chart above it
  // draws three bars.
  const totals = projects?.totals ?? null;
  // The period's spend through the Run spend block's own helper: a partial
  // scope reads `≥$X`, a whole one keeps its
  // provider/estimate words. It can never say `unknown` while the chart
  // above it draws three bars.
  const spentFacts = spendFacts({
    attempts: totals?.attempts ?? null,
    pricedAttempts: totals?.pricedAttempts ?? null,
    measuredAttempts: totals?.measuredAttempts ?? null,
    apiKnownSubtotalUsd: totals?.apiKnownSubtotalUsd ?? null,
    subscriptionKnownSubtotalUsd: totals?.subscriptionKnownSubtotalUsd ?? null,
    subscriptionPricedAttempts: totals?.subscriptionPricedAttempts ?? null,
  });
  const wholePair = moneyText({ ...keys, apiUsd: totals?.apiUsd ?? keys.apiUsd ?? null });
  const wholeApi = wholePair.split(' · ')[0];
  const apiPart = spentFacts ? honestApiTotalText(spentFacts, { whole: wholeApi }) : wholeApi;
  const money = [apiPart, ...wholePair.split(' · ').slice(1)].join(' · ');
  const named = (row) => (row?.name ? String(row.name) : blank());
  const figures = [
    [
      runsFigure(runs, keys.oneStepRuns ?? 0, verified, keys.verifiableRuns ?? runs, { proof: keys.proof ?? null }),
      `Busiest project: ${tint(named(keys.busiestProject), 'orange')}${keys.busiestProject ? ` (${keys.busiestProject.runs})` : ''}`,
    ],
    [
      `Favourite pool: ${tint(named(keys.favouritePool), 'orange')}`,
      `Favourite model: ${tint(named(keys.favouriteModel), 'orange')}`,
    ],
  ];
  const median = `Median run: ${tint(medianRunText(model), 'orange')}`;
  // The amount with its coverage is the longest figure: where its column is
  // too narrow it wraps at its ` · ` joins under its label, never cut short.
  const label = 'Spent: ';
  const spentRows = (own) => joinedLines(money.split(' · '), Math.max(8, own - label.length))
    .map((line, index) => `${index ? ' '.repeat(label.length) : label}${tint(line, 'orange')}`);
  body.push('');
  if (narrow) {
    for (const figure of figures.flat()) body.push(cut(` ${figure}`, width));
    for (const row of [...spentRows(width - 1), median]) body.push(cut(` ${row}`, width));
  } else {
    // Three even columns while every figure fits its third. Past that, which
    // an even split met at 200 columns by cutting the coverage off `Spent`,
    // `Spent` takes the width it needs out of what the other two leave, and
    // they share whatever is over.
    const gap = 2;
    const cells = width - 1;
    const inner = cells - gap * 2;
    const natural = [
      ...figures.map((rows) => Math.max(...rows.map((row) => visibleLength(row)))),
      visibleLength(`${label}${money}`),
    ];
    const even = Math.floor(inner / 3);
    const spentWidth = Math.max(even, Math.min(natural[2], inner - natural[0] - natural[1]));
    const over = inner - spentWidth - natural[0] - natural[1];
    const widths = natural[2] > even && over >= 0
      ? [natural[0] + Math.ceil(over / 2), natural[1] + Math.floor(over / 2), spentWidth]
      : null;
    pushColumns(body, [
      ...figures.map((rows) => ({ rows })),
      { rows: [...spentRows(widths ? spentWidth : even), median] },
    ].map((cell, index) => (widths ? { ...cell, width: widths[index] } : cell)), { width: cells, gap });
  }
  // The period's proof gets the whole row: in a third of it the counts were cut.
  const proofRow = proofFigure(keys.proof ?? null, { plain: true });
  if (proofRow) {
    const [label, ...parts] = proofRow.split(/(?<=^Steps:) | · /);
    for (const [index, line] of joinedLines(parts, Math.max(8, width - 1 - label.length - 1)).entries()) {
      body.push(` ${index ? ' '.repeat(label.length) : label} ${tint(line, 'orange')}`);
    }
  }
  body.push('');
  const priced = apiPart && !/api unknown|not priced/.test(apiPart);
  const sentence = `Your ${runs} run${runs === 1 ? '' : 's'} in this period: ${priced ? `${apiPart.replace(/ api(?= ·|$)/, '')} at API prices` : 'not priced'}`;
  // Wrapped, not cut: a phone would otherwise cut the amount it states.
  for (const line of wrapLines([sentence], Math.max(8, width - 1))) body.push(` ${tint(line, 'purple')}`);
}

function homePage(model, opts, body) {
  const normalized = {
    ...opts,
    width: Number(opts.width) || 120,
    narrow: opts.narrow ?? (Number(opts.width) || 120) < 100,
    nowMs: opts.nowMs ?? Date.now(),
  };
  homeTodayBand(model, normalized, body);
  activeRunLines(model, normalized, body);
  return homeDetails(model, normalized, body);
}

function activeRunLines(model, opts, body, title = 'running') {
  const { width, narrow, nowMs } = opts;
  const tasks = Array.isArray(model.tasks?.inflight) ? model.tasks.inflight : [];
  body.push('');
  // A run parked at a gate or loop waits on the reader: the rule says how
  // many, so it is seen before the rows are read. The rows keep their order,
  // which is the nav's, so 1–9 still open the run they number.
  const needYou = model.runs.filter((run) => waitingFacts(run.state)).length;
  body.push(rule(needYou ? `${title} · ${tint(`${needYou} need${needYou === 1 ? 's' : ''} you`, 'amber')}` : title, null, width));
  if (!model.runs.length && !tasks.length) {
    body.push(dimText(title === 'running'
      ? ' nothing running right now'
      : ' nothing in flight · bullswarm workflow goal "<goal>" launches one', width));
  }
  const unratedPools = new Set();
  model.runs.forEach((run, index) => {
    const progress = planProgress(run, { assignments: model.assignments, nowMs });
    const elapsed = ageText(stateStartedAt(run.state), nowMs);
    // A v3 run parked at a gate or loop says where, and the command that moves it.
    const waiting = waitingFacts(run.state);
    const right = [
      waiting?.label,
      // In its repair loop a run reads `verify round 2/3` before its phase.
      verifyRoundLabel(run.state),
      progress.phases ? `phase ${progress.phase}/${progress.phases}` : null,
      `${progress.done}/${progress.total}`,
      elapsed || null,
    ].filter(Boolean).join(' · ');
    const label = ` ${waiting ? tint(glyphs().waiting, 'amber') : tint(glyphs().ongoing, 'cyan')} ${index < 9 ? `${index + 1}.` : ''}${run.shortId ?? run.runId}`;
    const titleText = `  ${cut(workflowRunLabel(run), Math.max(8, width - visibleLength(label) - visibleLength(right) - 4))}`;
    const head = `${label}${strong('')}${titleText}`;
    body.parts([
      { text: head, action: { kind: 'run', runId: run.runId } },
      { text: ' '.repeat(Math.max(1, width - visibleLength(head) - visibleLength(right) - 1)) },
      { text: dimText(right, width) },
    ]);

    const economics = runEconomics(run, model.pools, nowMs);
    for (const pool of economics.pools) if (pool.sharePct == null) unratedPools.add(pool.name);
    const draw = economics.pools.reduce(
      (sum, pool) => (pool.sharePct == null ? sum : (sum ?? 0) + pool.sharePct),
      null,
    );
    // A live run's own attempts answer for the money: `≥$X` while some
    // attempt has no price yet, through the Run spend block's helper.
    const pair = moneyText(economics);
    const liveFacts = recordSpendFacts(run);
    const money = [honestApiTotalText(liveFacts, { whole: pair.split(' · ')[0] }), ...pair.split(' · ').slice(1)].join(' · ');
    const cost = `${tint(draw == null ? blank() : formatDashboardValue(draw, 'percent'), 'purple')} · ${tint(money ?? blank(), 'purple')}`;

    const live = (run.state?.actions ?? []).filter((action) => action.status === 'running');
    const bars = live.map((action) => {
      const bar = stepBarText(action, assignmentOf(model, run.runId, action.id), {
        width: narrow ? width - 4 : 30, nowMs, pool: stepPool(run, action.id),
      });
      return { action, ...bar };
    });

    if (narrow) {
      // The phone keeps the prototype's shape: the strip, one row per live
      // step, then the run's own draw and cost.
      body.parts([{ text: '   ' }, ...planStripParts(run, { runId: run.runId })]);
      for (const bar of bars) {
        body.row(`   ${bar.text}`, { kind: 'step', runId: run.runId, actionId: bar.action.id });
      }
      body.push(cut(`   ${cost}`, width));
    } else {
      // Two rows per run: the head above, and the strip, the per-step bars
      // and the cost on one band here.
      const strip = planStripParts(run, { runId: run.runId });
      const stripWidth = strip.reduce((sum, part) => sum + visibleLength(part.text), 0);
      const parts = [{ text: '   ' }, ...strip];
      let used = 3 + stripWidth;
      const room = width - visibleLength(cost) - 2;
      for (const bar of bars) {
        const span = visibleLength(bar.text) + 2;
        if (used + span > room) break;
        parts.push({ text: '  ' });
        parts.push({ text: bar.text, action: { kind: 'step', runId: run.runId, actionId: bar.action.id } });
        used += span;
      }
      parts.push({ text: ' '.repeat(Math.max(1, width - used - visibleLength(cost) - 1)) });
      parts.push({ text: cost });
      body.parts(parts);
    }
    // A step waiting for its pool's reset is no live bar: one dim line names it
    // so the run does not read as idle.
    for (const step of resetWaitingSteps(run.state)) {
      body.push(dimText(`   ${step.id} · waiting for usage reset until ${formatDeadline(step.until, new Date(nowMs))}`, width));
    }
    for (const command of waiting?.commands ?? []) body.push(cut(`   ${dimText('next:', 5)} ${command}`, width));
  });
  for (const task of tasks) {
    const label = `${glyphs().inflight} ${task?.lane ?? 'lane unavailable'} · ${taskPoolModelText(task)}`;
    const project = task?.project ? ` · ${task.project}` : '';
    const elapsed = taskElapsedText(task, nowMs);
    const line = compactRow([
      { text: ` ${label}`, grow: true, min: 8 },
      { text: `${taskIdText(task)}${project}`, grow: true, min: 4, gap: 2 },
      { text: elapsed, width: Math.max(5, visibleLength(elapsed)), align: 'right', gap: 2 },
      { text: ' ', width: 1, gap: 0 },
    ], { width });
    body.row(line, { kind: 'task', taskId: taskKey(task) });
  }
  if (unratedPools.size) {
    body.push(dimText(` ${blank()} no measured %/minute rate for ${[...unratedPools].join(', ')}, so no licence draw`, width));
  }
}

/**
 * The rest of Home: the week's budget, the period band below it with the
 * spent-per-day chart and the three breakdown lists, the period's key figures
 * and the recent-run list. Home leads with the today cards and the licence
 * block above all of this.
 */
function homeDetails(model, opts, body) {
  const { width, narrow, nowMs } = opts;
  budgetWeekLines(body, model, { width, narrow, nowMs });

  const period = PERIOD_ITEMS.find((item) => item.id === opts.period) ?? PERIOD_ITEMS[0];
  body.push('');
  const toggle = periodToggle(PERIOD_ITEMS, { active: period.id, width: narrow ? width - 2 : Math.max(10, width - 24) });
  if (narrow) {
    body.push(rule(period.label.toLowerCase(), null, width));
    body.kit({ text: ` ${toggle.text}`, regions: toggle.regions.map((region) => ({ ...region, x: region.x + 1 })) });
  } else {
    const head = rule(period.label.toLowerCase(), null, Math.max(4, width - visibleLength(toggle.text) - 2));
    body.kit({ text: `${head} ${toggle.text} `, regions: toggle.regions.map((region) => ({ ...region, x: region.x + visibleLength(head) + 1 })) });
  }
  periodBand(model, opts, body);

  summaryBand(body, model, opts);

  body.push('');
  body.push(rule('recent', 'history ›', width));
  // Finished runs only: a live run, and a run a plan revision reopened (its
  // index row says running), sit in the running block above, whatever their
  // failed steps or earlier finish.
  const recent = (model.rollups ?? []).filter(isFinishedRun)
    .sort((a, b) => String(b.finishedAt ?? b.startedAt ?? '').localeCompare(String(a.finishedAt ?? a.startedAt ?? '')))
    .slice(0, narrow ? 3 : 5);
  if (!recent.length) {
    body.push(dimText(' no run has been rolled up yet · bullswarm workflow reindex backfills them', width));
  }
  // The duration cell carries the run's basis (`span` when the record proved
  // no active interval) beside its money, so the desktop cell is wider than
  // the bare duration it replaced rather than five columns of truncated money.
  // A partly-priced run's total also has to fit the coverage that makes it a
  // lower bound (`≥$X`), so the cell takes the width
  // its own five records need, bounded so the goal keeps its own column.
  const recentCells = recent.map((record) => {
    const money = recordMoneyPair(record);
    return {
      record,
      duration: recentDurationText(record),
      // One short money phrase at every width (`≥$X`, the phone's
      // since 0.35): the coverage counts and the subscription side are named
      // on the card above and in the period band, and at 140 columns the full
      // pair was cut mid-word (`sub unkno…`) on every row.
      // The phone's cell is shorter still: the phrase alone, never its counts.
      money: narrow ? String(money.apiSlotText ?? blank()).split(' · ')[0] : money.apiSlotText ?? blank(),
    };
  });
  const durationWidth = Math.max(
    narrow ? 16 : 21,
    ...recentCells.map((cell) => visibleLength(`${cell.duration} · ${cell.money}`)),
  );
  const moneyWidth = Math.min(durationWidth, narrow ? 21 : 44);
  for (const { record, duration, money } of recentCells) {
    // The Run page header's own mark for this status (runStatusMark).
    const { glyph, tone } = runStatusMark(record);
    const ok = tone ? tint(glyphs()[glyph], tone) : dimText(glyphs()[glyph], 2);
    body.row(compactRow([
      { text: ` ${ok}`, width: 2 },
      { text: strong(record.shortId ?? record.runId), width: 7 },
      {
        text: cut(`${record.project ?? blank()} · ${String(record.goal ?? '').split('\n')[0]}`, Math.max(6, width - 34 - (moneyWidth - 16))),
        grow: true,
        min: 6,
        gap: 2,
      },
      { text: `${duration} · ${money}`, width: moneyWidth, align: 'right', gap: 2 },
      { text: dimText(`${ageText(record.finishedAt, nowMs)} ago`, 12), width: 11, align: 'right', gap: 2 },
    ], { width }), { kind: 'run', runId: record.runId });
  }
  if (narrow) body.push(dimText(' the spend chart opens Stats', width));
  return ' bullswarm · home';
}

export {
  homePage,
  homeTodayBand,
  cardStatusText,
  cardMoneySlot,
  cardLines,
  taskCardModel,
  licenceCells,
  licenceTableLines,
  homeDetails,
  medianRunText,
  recentDurationText,
  todayPadded,
  paceOnly,
  budgetWeekLines,
  breakdownCells,
  spendChartLines,
  periodBand,
  summaryBand,
  activeRunLines,
  taskIdText,
  taskPoolModelText,
  taskElapsedText,
  stepBarText,
  assignmentOf,
  stepPool,
};
