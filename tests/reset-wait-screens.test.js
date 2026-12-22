// A step waiting for its pool's usage reset (status `pending`, resetWait.notBefore
// set; v2-runtime.js resetHolds) is named by the screens and outputs that read
// the run, not shown as a bare `pending` with a failed attempt. Each test builds
// a held step with the real kernel up to its first reset sleep (no real waits,
// no worker CLI), then calls the render or JSON function on that state.

import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runStepRequest } from '../src/lib/run-step.js';
import { runOneStep } from '../src/workflow/run-one-step.js';
import { rerunV2Step } from '../src/workflow/cli-step-verbs.js';
import { waitFacts } from '../src/workflow/cli-steps.js';
import { v2ActionJson } from '../src/workflow/cli-inspect.js';
import { printV2ProgramRouting } from '../src/workflow/runs-cli.js';
import { renderWorkflowOverviewPanel, runLiveLinesV2, runLivePresentation, workflowLiveLines, workflowNextLines } from '../src/workflow/run-view.js';
import { stepPageModel } from '../src/workflow/step-model.js';
import { homePage } from '../src/workflow/home-view.js';
import { renderWorkflowTui } from '../src/workflow/dashboard.js';
import { glyphs } from '../src/lib/glyphs.js';

const T0 = Date.parse('2026-12-01T03:00:00Z');
// Local-time parts, so the expected `HH:MM` holds in any time zone.
const UNTIL = new Date(2031, 0, 1, 14, 5, 0).toISOString();
const SAME_DAY = new Date(2031, 0, 1, 9, 0, 0);
const OTHER_DAY = new Date(2031, 0, 3, 9, 0, 0);
const WAIT_TEXT = "task waiting for its pool's usage reset · runs again at 14:05";

/** Runs one analyze step to its first reset sleep and hands `inspect` the held run. */
async function heldRun(inspect) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bs-reset-screens-')));
  try {
    const repo = join(root, 'repo');
    mkdirSync(repo, { recursive: true });
    const { request } = runStepRequest({ lane: 'analyze', prompt: 'look', 'add-dir': repo });
    let clock = T0;
    let seen = null;
    let calls = 0;
    await runOneStep({
      bullswarmDir: root, request, pools: [], parentEnv: {},
      dependencies: {
        resetWaitMaxSec: 3 * 3600,
        now: () => new Date(clock).toISOString(),
        sleep: async (ms) => {
          clock += ms;
          if (seen) return;
          const runDir = join(root, 'workflows', readdirSync(join(root, 'workflows'))[0]);
          const path = join(runDir, 'state.json');
          const state = JSON.parse(readFileSync(path, 'utf8'));
          state.actions[0].resetWait.notBefore = UNTIL;
          writeFileSync(path, JSON.stringify(state));
          seen = { root, runDir, state, resolved: { runId: state.runId, shortId: state.shortId ?? null, runDir } };
          seen.result = await inspect(seen);
        },
        dispatchV2Action: async (options) => {
          const files = options.paths(1);
          writeFileSync(files.taskFile, options.taskText);
          const startedAt = new Date(clock).toISOString();
          calls += 1;
          const ok = calls > 1;
          const retryAfter = new Date(clock + 30 * 60_000).toISOString();
          const why = `usage window spent · back at ${retryAfter}`;
          writeFileSync(files.outFile, ok ? 'looked\n' : `${why}\n`);
          const record = { ordinal: 1, pool: 'pool-a', model: 'm', status: ok ? 'succeeded' : 'failed', startedAt, finishedAt: startedAt, taskFile: files.taskFile, outFile: files.outFile, failureKind: ok ? null : 'quota', ...(ok ? {} : { why, retryAfter }) };
          options.onAttempt?.('started', record);
          options.onAttempt?.('finished', record);
          return ok
            ? { ok: true, status: 'succeeded', attempts: [record], verdict: { ok: true, outFile: files.outFile } }
            : { ok: false, status: 'failed', failureKind: 'quota', retryAfter, attempts: [record], verdict: { ok: false, failureKind: 'quota', why, outFile: files.outFile } };
        },
      },
    });
    assert.ok(seen, 'the step never reached its reset wait');
    return seen;
  } finally { rmSync(root, { recursive: true, force: true }); }
}

const modelOf = (state) => ({ state, row: { state, liveness: { alive: true } }, orchestrator: { active: false } });

test('run view live pane names the waiting step instead of `last finished`', async () => {
  const { state } = await heldRun(async () => null);
  const model = modelOf(state);
  const lines = runLiveLinesV2(runLivePresentation(model, { nowMs: SAME_DAY.getTime() }), 160, { nowMs: SAME_DAY.getTime(), now: SAME_DAY });
  const text = lines.join('\n');
  assert.ok(text.includes(WAIT_TEXT), text);
  assert.ok(!text.includes('last finished'), text);
});

test('run view Next and live lines name the waiting step when only held steps are left', async () => {
  const { state } = await heldRun(async () => null);
  const model = modelOf(state);
  const next = workflowNextLines(model, 160, SAME_DAY.getTime()).join('\n');
  assert.ok(next.includes(WAIT_TEXT), next);
  assert.ok(!next.includes('Starting the next dependency-ready actions'), next);
  const live = workflowLiveLines(model, 160, 0, SAME_DAY.getTime()).lines.join('\n');
  assert.ok(live.includes(WAIT_TEXT), live);
  assert.ok(!live.includes('Waiting for the next dispatch'), live);
  // Another day: the full ISO time, never an ambiguous HH:MM.
  assert.ok(workflowNextLines(model, 200, OTHER_DAY.getTime()).join('\n').includes(`runs again at ${UNTIL}`));
});

test('the overview panel reads the wait against the panel clock, not the wall clock', async () => {
  const { state } = await heldRun(async () => null);
  const model = modelOf(state);
  const panel = (nowMs) => plain([renderWorkflowOverviewPanel(model, 200, 30, 0, 0, null, nowMs)].flat().join('\n'));
  // The live section and the Next line both name the wait. Same day as the
  // reset: HH:MM in both. Another day: the full ISO time in both.
  const count = (text, needle) => text.split(needle).length - 1;
  const same = panel(SAME_DAY.getTime());
  assert.equal(count(same, WAIT_TEXT), 2, same);
  const other = panel(OTHER_DAY.getTime());
  assert.equal(count(other, `runs again at ${UNTIL}`), 2, other);
});

test('runs show reads the step as waiting for the usage reset until the time', async () => {
  const { state } = await heldRun(async () => null);
  const printed = [];
  const original = console.log;
  console.log = (...args) => printed.push(args.join(' '));
  try { printV2ProgramRouting(state, SAME_DAY); } finally { console.log = original; }
  assert.ok(printed.some((line) => line.includes('pending (waiting for usage reset until 14:05)')), printed.join('\n'));
});

test('the step page header names the wait', async () => {
  const { state, resolved } = await heldRun(async () => null);
  const step = stepPageModel({ ...resolved, state }, { actionId: 'task', nowMs: SAME_DAY.getTime() });
  const header = step.presentation.header;
  assert.ok([header.resetWaitText, ...(header.notDoneItems ?? [])].some((item) => String(item ?? '').includes("waiting for its pool's usage reset")), JSON.stringify(header));
});

test('workflow wait facts and step show --json carry resetWait { until, why }', async () => {
  const { state, resolved } = await heldRun(async () => null);
  const fact = waitFacts(state, ['task']).nodes[0];
  assert.equal(fact.status, 'pending');
  assert.equal(fact.resetWait?.until, UNTIL);
  assert.match(fact.resetWait?.why ?? '', /usage window spent/);
  const record = v2ActionJson(resolved, state, 'task').actionRecord;
  assert.equal(record.resetWait?.until, UNTIL);
  assert.match(record.resetWait?.why ?? '', /usage window spent/);
  // A step that is not waiting carries no resetWait key.
  state.actions[0].resetWait.notBefore = null;
  assert.equal('resetWait' in waitFacts(state, ['task']).nodes[0], false);
  assert.equal('resetWait' in v2ActionJson(resolved, state, 'task').actionRecord, false);
});

test('step rerun on a waiting step says it waits for the reset and how to run it now', async () => {
  const { result } = await heldRun(async ({ root, state }) => rerunV2Step({
    bullswarmDir: root, token: state.shortId ?? state.runId, stepId: 'task', pools: [], now: () => SAME_DAY.toISOString(), waitMs: 0,
  }));
  assert.equal(result.code, 1);
  assert.ok(result.why.includes("waiting for its pool's usage reset until"), result.why);
  assert.ok(!result.why.includes('has not run yet'), result.why);
  assert.ok(result.why.includes('--avoid'), result.why);
});

// Two-step run: `first` is done, `task` waits for its pool's reset. The strip and
// Home read this state; the held step is the run's only unfinished one.
function twoStepModel(state, extra = {}) {
  const held = state.actions[0];
  const done = { ...held, id: 'first', status: 'succeeded', resetWait: null, attempts: [] };
  const next = { ...state, actions: [done, held], program: { ...(state.program ?? {}), actions: [{ id: 'first', dependsOn: [] }, { id: 'task', dependsOn: ['first'] }] } };
  return { next, model: { ...modelOf(next), ...extra } };
}
const plain = (text) => String(text).replace(/\x1b\[[0-9;]*m/g, '');

test('Home names the waiting step with a dim line, at every width', async () => {
  const { state } = await heldRun(async () => null);
  const { next } = twoStepModel(state);
  const run = { ...next, runId: next.runId, shortId: next.shortId ?? 'abc123', state: next, liveness: { alive: true } };
  for (const width of [55, 80, 120]) {
    const lines = [];
    const body = { lines, regions: [], kit: ({ text = '' } = {}) => lines.push(text), push: (l) => lines.push(l), row: (l) => lines.push(l), parts: (parts) => lines.push(parts.map((p) => p.text).join('')) };
    homePage({ runs: [run], assignments: [], pools: [], rollups: [], days: [], tasks: { inflight: [], finished: [] }, budget: null, stats: null },
      { width, narrow: width < 100, nowMs: SAME_DAY.getTime(), period: '7d' }, body);
    const text = lines.map(plain).join('\n');
    assert.ok(text.includes('task · waiting for usage reset until 14:05'), `${width}\n${text}`);
    assert.ok(lines.map(plain).every((line) => [...line].length <= width), `${width}: overflow\n${text}`);
  }
});

test('the Run glyph strip draws the waiting glyph for a stage with a held step', async () => {
  const { state } = await heldRun(async () => null);
  const { next, model } = twoStepModel(state);
  const strip = () => plain(renderWorkflowTui(model.row, { page: 'run', width: 60, height: 40, rows: [model.row], allRows: [model.row], selectedRunId: model.row.runId, nowMs: SAME_DAY.getTime() }))
    .split('\n').find((line) => line.trimStart().startsWith('plan ')) ?? '';
  const held = strip();
  assert.ok(held.includes(`${glyphs().ok}${'──'}${glyphs().waiting}`) || held.includes(glyphs().waiting), held);
  assert.ok(!held.includes(glyphs().pending), held);
  // A pending step that is not held stays the pending glyph.
  next.actions[1].resetWait = null;
  assert.ok(strip().includes(glyphs().pending), strip());
});
