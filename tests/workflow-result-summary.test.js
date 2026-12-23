import './home-guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  deserializeV2ResultEnvelope, formatV2HandbackLines, formatV2ProofLine, summarizeV2Result, validateV2ResultEnvelope,
} from '../src/workflow/v2-outcome.js';

const ROOT = resolve(new URL('..', import.meta.url).pathname);
const BIN = join(ROOT, 'bin', 'bullswarm.js');
const fixture = JSON.parse(readFileSync(join(ROOT, 'tests', 'fixtures', 'real-result-ze5xz2.json'), 'utf8'));

function cli(home, args) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd: ROOT,
    env: { ...process.env, BULLSWARM_HOME: home },
    encoding: 'utf8',
  });
}

test('summary is a compact schema-checked status envelope', () => {
  validateV2ResultEnvelope(fixture);
  const summary = summarizeV2Result(fixture);
  const compact = JSON.stringify(summary);
  const fullBytes = Buffer.byteLength(JSON.stringify(fixture), 'utf8');
  const summaryBytes = Buffer.byteLength(compact, 'utf8');
  const prettyFullBytes = Buffer.byteLength(`${JSON.stringify(fixture, null, 2)}\n`, 'utf8');
  console.log(`result-summary size: full=${fullBytes} summary=${summaryBytes}`);
  console.log(`result-summary cli: prettyFull=${prettyFullBytes}`);
  assert.equal(compact.includes('\n'), false, 'summariser compact serialisation is one line');
  assert.ok(summaryBytes < 4096, `summary ${summaryBytes} bytes must stay below 4096; full envelope is ${fullBytes} bytes`);
  assert.ok(fullBytes > 50_000, `full envelope is only ${fullBytes} bytes`);
  assert.deepEqual(Object.keys(summary).sort(), [
    'actions', 'concerns', 'executionMode', 'finishedAt', 'goal', 'goalBytes',
    'next', 'reason', 'requirements', 'runId', 'schemaVersion', 'shortId',
    'status', 'usage', 'verified',
  ].sort());
  assert.equal(summary.schemaVersion, 'bullswarm.workflow.result-summary.v1');
  assert.equal(summary.goal, fixture.goal.split(/\r?\n/, 1)[0].trim().slice(0, 120));
  assert.equal(summary.goalBytes, Buffer.byteLength(fixture.goal, 'utf8'));
  assert.equal(summary.requirements[0].evidenceCount, 1);
  const whySource = fixture.requirements[0].evidence.at(-1).evidence[0].split(/\r?\n/, 1)[0].trim();
  assert.ok(summary.requirements[0].why === null || whySource.startsWith(summary.requirements[0].why));
  assert.ok((summary.requirements[0].why ?? '').length <= 200);
  assert.equal(summary.concerns.count, fixture.requirements.flatMap((requirement) => requirement.evidence.flatMap((entry) => entry.concerns ?? [])).length);
  assert.ok(summary.concerns.first.length <= 3);
  assert.equal(summary.next.full, `bullswarm workflow runs result ${fixture.shortId} --json`);
  assert.deepEqual(summary.next.outputs, fixture.actions.map((action) => action.outputFile.split('/').at(-1)), 'outputs are basenames');
  assert.equal(summary.next.runDir, fixture.actions[0].outputFile.slice(0, fixture.actions[0].outputFile.lastIndexOf('/')), 'runDir is derived from the output paths when the caller gives none');
  for (const action of summary.actions) assert.ok(!String(action.outFile ?? '').includes('/'), `outFile is a basename: ${action.outFile}`);
});

test('summary fills action routing and attempt fields from durable state', () => {
  const state = {
    program: { actions: [{ id: fixture.actions[0].id, kind: 'implement', lane: 'build', effort: 'medium' }] },
    attempts: [{
      actionId: fixture.actions[0].id,
      pool: 'echo', model: 'fixture-model', wallSec: 7,
      outputFile: '/run/out-attempt.md',
      bytes: { taskFile: 100, authorPrompt: 20, kernel: 80, dependencyInputs: 30, output: 40 },
    }],
  };
  const action = summarizeV2Result(fixture, state).actions[0];
  assert.deepEqual(action, {
    id: fixture.actions[0].id,
    kind: fixture.actions[0].kind,
    lane: 'build', effort: 'medium', status: fixture.actions[0].status,
    pool: 'echo', model: 'fixture-model', reasoning: fixture.actions[0].reasoning.applied,
    wallSec: 7, outFile: 'out-dead-code-attempt-1.md',
    bytes: { taskFile: 100, authorPrompt: 20, kernel: 80, dependencyInputs: 30, output: 40 },
  });
});

test('runs result --summary and --summary --json produce the same completed JSON', () => {
  const home = mkdtempSync(join(tmpdir(), 'bullswarm-result-summary-'));
  const runDir = join(home, 'workflows', fixture.runId);
  mkdirSync(runDir, { recursive: true });
  try {
    const state = {
      schemaVersion: 'bullswarm.workflow.state.v2',
      runId: fixture.runId,
      shortId: fixture.shortId,
      intentId: fixture.intentId,
      intent: { goal: fixture.goal },
      lifecycle: {
        status: fixture.status,
        startedAt: fixture.finishedAt,
        finishedAt: fixture.finishedAt,
        resultFile: join(runDir, 'result.json'),
      },
    };
    writeFileSync(join(runDir, 'state.json'), JSON.stringify(state));
    writeFileSync(join(runDir, 'result.json'), JSON.stringify(fixture));
    const implicit = cli(home, ['workflow', 'runs', 'result', fixture.shortId, '--summary']);
    const explicit = cli(home, ['workflow', 'runs', 'result', fixture.shortId, '--summary', '--json']);
    assert.equal(implicit.status, 0, implicit.stderr);
    assert.equal(explicit.status, 0, explicit.stderr);
    assert.equal(implicit.stderr, '');
    assert.equal(explicit.stderr, '');
    assert.equal(implicit.stdout, explicit.stdout);
    const summary = summarizeV2Result(fixture, state, { runDir });
    const compact = JSON.stringify(summary);
    assert.equal(implicit.stdout, `${compact}\n`);
    assert.equal(implicit.stdout.replace(/\n$/, '').split('\n').length, 1);
    assert.equal(Buffer.byteLength(compact, 'utf8'), Buffer.byteLength(JSON.stringify(summary), 'utf8'));
    assert.ok(Buffer.byteLength(compact, 'utf8') < 4096, `CLI --summary ${Buffer.byteLength(compact, 'utf8')} bytes must stay below 4096`);
    assert.equal(JSON.parse(implicit.stdout).schemaVersion, 'bullswarm.workflow.result-summary.v1');
    const full = cli(home, ['workflow', 'runs', 'result', fixture.shortId, '--json']);
    assert.equal(full.status, 0, full.stderr);
    assert.equal(full.stdout, `${JSON.stringify(fixture, null, 2)}\n`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('old result envelopes without byte fields remain valid', () => {
  const old = structuredClone(fixture);
  for (const action of old.actions) delete action.bytes;
  delete old.usage.bytes;
  assert.equal(deserializeV2ResultEnvelope(JSON.stringify(old)).schemaVersion, 'bullswarm.workflow.result.v2');
});

// The real envelope's program as durable state: every writer affects one
// requirement, `verify` reviews all of them, and `docs` also declares a
// command check that passed.
function proofState() {
  const requirementIds = fixture.requirements.map((requirement) => requirement.id);
  return {
    program: { actions: fixture.actions.map((action) => (action.id === 'verify'
      ? { id: action.id, kind: action.kind, affects: [], evidenceFor: requirementIds }
      : { id: action.id, kind: action.kind, affects: [requirementIds[0]], evidenceFor: [], ...(action.id === 'docs' ? { evidence: [{ type: 'command', cmd: 'npm run docs:check' }] } : {}) })) },
    actions: fixture.actions.map((action) => ({ id: action.id, status: action.status })),
    attempts: [{ id: 'docs-1', actionId: 'docs', status: 'succeeded', evidenceResults: [{ type: 'command', cmd: 'npm run docs:check', status: 'passed', exit: 0, durationMs: 900, tail: '', log: '/runs/acme/evidence-docs-attempt-1-1.log', why: null }] }],
    ledger: { requirements: Object.fromEntries(fixture.requirements.map((requirement) => [requirement.id, { id: requirement.id, status: requirement.status }])) },
  };
}

test('summary proof: rows carry what backs each step, the top level counts them, and the line reads them', () => {
  const summary = summarizeV2Result(fixture, proofState(), { features: { deliverableGate: 1, proofLabels: 1 } });
  assert.deepEqual(summary.actions.map((action) => [action.id, action.proof]), [
    ['dead-code', ['review']], ['state-bugs', ['review']], ['routing-cleanup', ['review']], ['verify-gate', ['review']],
    ['surface', ['review']], ['dead-kernel', ['review']], ['docs', ['command', 'review']], ['integrate', ['review']], ['verify', undefined],
  ]);
  assert.deepEqual(summary.proof, { proven: 8, byType: { command: 1, schema: 0, review: 8 }, unproven: 0, unprovenSteps: [] });
  assert.equal(formatV2ProofLine(summary), 'proof: 8 steps proven (command 1, review 8)');
  assert.ok(Buffer.byteLength(JSON.stringify(summary), 'utf8') < 4096);
  // The key order: proof sits after actions, and rows carry it after status.
  assert.deepEqual(Object.keys(summary).slice(Object.keys(summary).indexOf('actions'), Object.keys(summary).indexOf('actions') + 2), ['actions', 'proof']);
  assert.deepEqual(Object.keys(summary.actions[0]).slice(0, 5), ['id', 'kind', 'status', 'proof', 'reasoning']);
  // Without the marker only the step that declares evidence is labelled.
  const unmarked = summarizeV2Result(fixture, proofState(), { features: {} });
  assert.deepEqual(unmarked.actions.filter((action) => action.proof).map((action) => action.id), ['docs']);
  assert.equal(formatV2ProofLine(unmarked), 'proof: 1 step proven (command 1, review 1)');
});

test('a new run whose proof pushes the summary over budget sheds only the null per-step usage fields; a saved run reads as before', () => {
  // A per-step usage row as the kernel writes it for an unmetered pool.
  const step = {
    attempts: 1, minutes: 0, tokens: 1573, cacheRead: null, cacheWrite: null, reasoning: null, apiUsd: 0, apiKnownSubtotalUsd: 0,
    subscriptionUsd: null, subscriptionKnownSubtotalUsd: null, measuredAttempts: 0, pricedAttempts: 1, subscriptionPricedAttempts: 0,
    tokenSource: 'estimated:utf8-bytes/4', subscriptionBasis: 'unknown:no-price', subscriptionDeltaPct: null, subscriptionWindow: null, subscriptionWindows: {},
  };
  const many = { ...structuredClone(fixture), usage: { ...fixture.usage, steps: Object.fromEntries(fixture.actions.slice(0, 6).map((action) => [action.id, step])) } };
  const state = {
    program: { actions: fixture.actions.map((action) => ({ id: action.id, kind: action.kind, affects: [], evidenceFor: [] })) },
    actions: fixture.actions.map((action) => ({ id: action.id, status: action.status })),
    attempts: [], ledger: { requirements: {} },
  };
  const size = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8');
  // Without the marker nothing is labelled, and the over-budget summary is the one earlier versions printed.
  const saved = summarizeV2Result(many, state, { features: {} });
  assert.equal(Object.hasOwn(saved, 'proof'), false);
  assert.ok(size(saved) >= 4096, `the saved-run case must be over budget to prove anything: ${size(saved)}`);
  assert.deepEqual(saved.usage.steps['dead-code'], step);
  // With the marker the top-level proof stays, and the unknown usage fields go instead.
  const fresh = summarizeV2Result(many, state, { features: { deliverableGate: 1, proofLabels: 1 } });
  assert.ok(size(fresh) < 4096, `summary ${size(fresh)} must fit`);
  assert.equal(fresh.proof.unproven, fixture.actions.length);
  const known = Object.fromEntries(Object.entries(step).filter(([, value]) => value !== null));
  for (const row of Object.values(fresh.usage.steps)) assert.deepEqual(row, known);
  assert.deepEqual(fresh.usage.totals, saved.usage.totals);
});

test('runs result prints `# proof` after `# outcome` only for a run with the marker', () => {
  const home = mkdtempSync(join(tmpdir(), 'bullswarm-result-proof-'));
  try {
    const run = 'wf-mu8thu2e-27c504';
    const runDir = join(home, 'workflows', run);
    cpSync(join(ROOT, 'tests', 'fixtures', 'home-351', 'workflows', run), runDir, { recursive: true });
    const before = cli(home, ['workflow', 'runs', 'result', 'euqrni']);
    assert.equal(before.status, 0, before.stderr);
    assert.equal(before.stdout.includes('# proof'), false, 'a saved run without the marker reads as before');
    writeFileSync(join(runDir, 'features.json'), JSON.stringify({ deliverableGate: 1, proofLabels: 1 }));
    const after = cli(home, ['workflow', 'runs', 'result', 'euqrni']);
    assert.equal(after.status, 0, after.stderr);
    const lines = after.stdout.split('\n');
    const outcome = lines.findIndex((line) => line.startsWith('# outcome  '));
    assert.equal(lines[outcome + 1], '# proof  4 steps proven (review 4)');
    assert.equal(after.stdout.replace('# proof  4 steps proven (review 4)\n', ''), before.stdout, 'nothing else changes');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// F16: the verifier's shape. A partial program run (one step finished, one
// failed on quota, one blocked) padded until its unlabelled summary sits just
// under the budget. The marker adds `proof`, which must not cost a handback line.
function nearBudgetRun(padding, { loop = false } = {}) {
  const quotaWhy = 'usage limit: "You\'ve hit your session limit · resets 10:30pm (UTC)" while writing the integration notes for the acme release branch and its checks';
  const envelope = {
    runId: 'wf-test-nearbudget', shortId: 'near01', status: 'partial', verified: false, executionMode: 'program',
    reason: 'integrate failed (quota); verify blocked', finishedAt: '2026-09-24T01:10:00Z', goal: 'Ship the acme command-line release',
    requirements: [
      { id: 'r1', status: 'unresolved', mandatory: true, evidence: [{ evidence: ['The integration step did not run to the end, so the release notes and the combined checks were never produced for review.'] }] },
      { id: 'r2', status: 'unresolved', mandatory: true, evidence: [{ evidence: ['Nothing verified the command-line output against the documented examples because the verify step was blocked by integrate.'] }] },
    ],
    actions: ['cli', 'integrate', 'verify'].map((id) => ({
      id, kind: id === 'verify' ? 'review' : 'implement', status: { cli: 'succeeded', integrate: 'failed', verify: 'blocked' }[id],
      outputFile: `/runs/acme/out-${id}-attempt-1.md`, reasoning: 'medium', bytes: { output: 2048, prompt: 4096 },
    })),
    usage: { total: 3, byPool: { [`acme-${'x'.repeat(padding)}`]: 3 } },
    ...(loop ? {
      verifyRounds: { max: 2, used: 2, stoppedBy: 'rounds', phases: [1, 2].flatMap((round) => [
        { kind: 'verify', round, steps: ['verify'], judged: 2, failed: ['r1'], wallMinutes: 4, pools: ['acme-pool'], apiUsd: null, unmeasured: 1, cost: 'subscription' },
        { kind: 'repair', round, steps: ['integrate'], requirements: ['r1'], wallMinutes: 6, pools: ['acme-pool'], apiUsd: null, unmeasured: 1, cost: 'subscription' },
      ]) },
      callerDecision: { verifyRounds: '2/2', requirements: [{ id: 'r1', status: 'unresolved', round: 2, evidence: 'The release notes were still missing after the second repair round, and the combined checks never ran.', next: 'bullswarm workflow plan revise near01 --program plan.json' }] },
    } : {}),
    handback: {
      unfinished: [
        { id: 'integrate', status: 'failed', failureKind: 'quota', why: quotaWhy, retryable: true },
        { id: 'verify', status: 'blocked', failureKind: 'dependency', why: 'blocked by integrate, which failed before it produced the combined checks this review needs', retryable: true },
      ],
      unresolvedRequirements: [], unreadSteering: [],
    },
  };
  const state = {
    program: { actions: [
      { id: 'cli', kind: 'implement', affects: ['r1'], evidenceFor: [] },
      { id: 'integrate', kind: 'implement', affects: ['r1'], evidenceFor: [] },
      { id: 'verify', kind: 'review', affects: [], evidenceFor: ['r1', 'r2'] },
    ] },
    actions: [{ id: 'cli', status: 'succeeded' }, { id: 'integrate', status: 'failed' }, { id: 'verify', status: 'blocked' }],
    attempts: [], ledger: { requirements: { r1: { id: 'r1', status: 'unresolved' }, r2: { id: 'r2', status: 'unresolved' } } },
  };
  return { envelope, state };
}

test('F16: near the byte budget, the proof object never costs a handback line', () => {
  const size = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8');
  // Sweep the padding across every fit level: wherever the unlabelled summary
  // lands, the marked one prints the same handback lines and still fits.
  let fullReason = 0;
  for (const loop of [false, true]) for (let padding = 0; padding <= 3000; padding += 10) {
    const { envelope, state } = nearBudgetRun(padding, { loop });
    const saved = summarizeV2Result(envelope, state, { runDir: '/runs/acme', features: {} });
    const fresh = summarizeV2Result(envelope, state, { runDir: '/runs/acme', features: { deliverableGate: 1, proofLabels: 1 } });
    assert.equal(Object.hasOwn(saved, 'proof'), false);
    assert.equal(fresh.proof.unproven, 1, `padding ${padding}: the proof counts stay`);
    assert.equal(fresh.proof.proven, 0);
    // Where the run without labels is already at its smallest levels, the
    // summary may run over, by no more than the proof's own bytes.
    const proofBytes = Buffer.byteLength(`,"proof":${JSON.stringify(fresh.proof)}`, 'utf8');
    if (size(saved) < 4096) assert.ok(size(fresh) < 4096 + proofBytes, `padding ${padding}: ${size(fresh)} bytes`);
    if (size(saved) < 4096 - proofBytes) assert.ok(size(fresh) < 4096, `padding ${padding}: ${size(fresh)} bytes must fit`);
    const lines = formatV2HandbackLines(saved);
    assert.deepEqual(formatV2HandbackLines(fresh), lines, `padding ${padding}: the same handback lines with and without the marker`);
    if (lines.includes(`  step integrate: failed (quota) — ${envelope.handback.unfinished[0].why}`)) fullReason += 1;
  }
  assert.ok(fullReason > 0, 'some paddings keep the whole quota reason');
});

// Stage 3 (§2.9): a marked run's handback carries each failed step's retries
// and the rerun/accept verbs wherever the summary has room for them, and the
// proof never costs a handback line where stage 2's summary fits. F32: the
// stage-3 fields never push the summary over the budget where the same run's
// stage-2 summary fits, and never past it where that one runs over; they are
// shed before a handback line is.
test('stage 3: retries and the caller verbs are kept where there is room, shed before a handback line, never over the stage-2 size', () => {
  const STAGE3 = { deliverableGate: 1, proofLabels: 1, failureRule: 1, reviewPlacement: 'caller' };
  const size = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8');
  let kept = 0;
  let shed = 0;
  for (const loop of [false, true]) for (let padding = 0; padding <= 3000; padding += 10) {
    const { envelope, state } = nearBudgetRun(padding, { loop });
    const stage2 = summarizeV2Result(envelope, state, { runDir: '/runs/acme', features: { deliverableGate: 1, proofLabels: 1 } });
    envelope.handback.unfinished[0].retries = 1;
    const unlabelled = summarizeV2Result(envelope, state, { runDir: '/runs/acme', features: { failureRule: 1, reviewPlacement: 'caller' } });
    const fresh = summarizeV2Result(envelope, state, { runDir: '/runs/acme', features: STAGE3 });
    if (size(stage2) < 4096) assert.ok(size(fresh) < 4096, `padding ${padding}: ${size(fresh)} bytes must fit where stage 2's ${size(stage2)} does`);
    else assert.ok(size(fresh) <= size(stage2), `padding ${padding}: ${size(fresh)} bytes, stage 2 ${size(stage2)}`);
    // The stage-3 fields go before a handback line: the same steps as stage 2 lists.
    assert.deepEqual(fresh.handback.unfinished.map((entry) => entry.id), stage2.handback.unfinished.map((entry) => entry.id), `padding ${padding}`);
    const lines = formatV2HandbackLines(fresh);
    // Stage 2's lines: the stage-3 verbs and retry counts are what gives way.
    const steps = (list) => list.filter((line) => !/^ {2}(rerun|accept) /.test(line)).map((line) => line.replace(/ after \d+ retr(?:y|ies)/, ''));
    if (size(stage2) < 4096) assert.deepEqual(steps(lines), steps(formatV2HandbackLines(unlabelled)), `padding ${padding}: the same handback lines with and without proof labels`);
    // With room for them, the verbs and the count stay whole.
    if (size(stage2) + 250 < 4096) {
      kept += 1;
      assert.equal(fresh.handback.unfinished.find((entry) => entry.id === 'integrate').retries, 1, `padding ${padding}`);
      assert.equal(fresh.handback.options.rerun, "bullswarm workflow step rerun near01 integrate [--avoid <pool>] (runs it again with its last attempt's handoff)");
      assert.equal(fresh.handback.options.accept, 'bullswarm workflow step accept near01 integrate --reason "…" (recorded as your choice, never proof)');
      assert.match(lines.find((line) => line.startsWith('  step integrate:')), /^ {2}step integrate: failed \(quota\) after 1 retry/);
    }
    if (!fresh.handback.options.rerun) shed += 1;
    // A failed step is never hidden in the text (L2).
    assert.ok(lines.some((line) => line.startsWith('  step integrate: failed')), `padding ${padding}`);
  }
  assert.ok(kept > 0 && shed > 0, `both cases are exercised (${kept} kept, ${shed} shed)`);
});

// L2 (a real stage-3 run, 2026-09-25): 5 steps, 1 failed, 5 pending
// requirements and ~560 bytes of usage per step came out at 5075 bytes; the
// per-step usage stayed and the failed step went from the handback, with its
// rerun/accept verbs. A stage-3 run sheds the per-step usage first.
const STAGE3_FEATURES = { deliverableGate: 1, proofLabels: 1, failureRule: 1, reviewPlacement: 'caller' };
const REFUSE_WHY = 'the step finished without writing out/refuse.txt, the deliverable it declares';

function stepUsage(attempts, tokens) {
  return {
    attempts, minutes: 0.81, tokens, cacheRead: tokens - 24000, cacheWrite: 21096, reasoning: 519, apiUsd: 0.266213, apiKnownSubtotalUsd: 0.266213,
    subscriptionUsd: null, subscriptionKnownSubtotalUsd: 0.005664, measuredAttempts: attempts, pricedAttempts: attempts, subscriptionPricedAttempts: 1,
    tokenSource: 'provider-reported', subscriptionBasis: 'unknown:below-resolution', subscriptionDeltaPct: 0.024628, subscriptionWindow: 'weekly',
    subscriptionWindows: { weekly: 0.02462788983174387, session: 0.13571428571428573 }, unpricedAttempts: 0, unmeasuredAttempts: 0,
  };
}

function stepsRun(ids, failed, { accepted = [] } = {}) {
  const runDir = '/private/tmp/acme-scratch/0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0/scratchpad/stage3-e2e/home2/workflows/wf-mugg7y5o-ad5557';
  const requirements = ids.slice(0, 5).map((_, index) => ({ id: `requirement-${index + 1}`, status: 'pending', mandatory: true, evidence: [] }));
  const envelope = {
    runId: 'wf-mugg7y5o-ad5557', shortId: 'ezpvzs', status: 'partial', verified: false, executionMode: 'program',
    reason: `${failed.length} of ${ids.length} steps did not succeed: ${failed.map((id) => `${id} failed (not-produced)`).join(', ')} · 1 step accepted by choice`,
    finishedAt: '2026-09-25T04:18:13.567Z',
    goal: 'Stage 3 probe A3. 1. Write out/flaky.txt. 2. Write out/stubborn.txt. 3. List the headings of notes.md. 4. Run a slow command and report.',
    requirements,
    actions: ids.map((id) => ({
      id, kind: 'implement', status: failed.includes(id) ? 'failed' : 'succeeded', outputFile: `${runDir}/out-${id}-attempt-1.md`,
      ...(accepted.includes(id) ? { acceptance: { reason: 'the file is fine as written' } } : {}),
    })),
    usage: {
      total: 690056, byPool: { 'pool-a': 690056 }, bytes: { taskFiles: 30633, dependencyInputs: 1567, outputs: 9394 },
      totals: { ...stepUsage(8, 690056), minutes: 4.3 },
      steps: Object.fromEntries(ids.map((id) => [id, stepUsage(failed.includes(id) ? 2 : 1, 153003)])),
    },
    handback: {
      unfinished: failed.map((id) => ({ id, status: 'failed', failureKind: 'not-produced', why: REFUSE_WHY, retryable: false, retries: 1 })),
      unresolvedRequirements: requirements.map(({ id }) => ({ id, status: 'pending', why: 'no evidence recorded for the current work' })),
      unreadSteering: [],
    },
  };
  return { envelope, runDir };
}

const exampleRun = () => stepsRun(['flaky', 'stubborn', 'refuse', 'slow', 'after-stubborn'], ['refuse'], { accepted: ['stubborn'] });
const summaryBytes = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8');

test('L2: a stage-3 run sheds its per-step usage before the failed step and its rerun/accept verbs', () => {
  const { envelope, runDir } = exampleRun();
  for (const row of Object.values(envelope.usage.steps)) assert.ok(summaryBytes(row) > 520 && summaryBytes(row) < 600, `${summaryBytes(row)} bytes per step`);
  const summary = summarizeV2Result(envelope, null, { runDir, features: STAGE3_FEATURES });
  assert.ok(summaryBytes(summary) < 4096, `summary ${summaryBytes(summary)} bytes must fit`);
  assert.deepEqual(summary.handback.unfinished, [{ id: 'refuse', status: 'failed', failureKind: 'not-produced', why: REFUSE_WHY, retryable: false, retries: 1 }]);
  assert.equal(Object.hasOwn(summary.handback, 'unfinishedOmitted'), false);
  assert.equal(summary.handback.options.rerun, "bullswarm workflow step rerun ezpvzs refuse [--avoid <pool>] (runs it again with its last attempt's handoff)");
  assert.equal(summary.handback.options.accept, 'bullswarm workflow step accept ezpvzs refuse --reason "…" (recorded as your choice, never proof)');
  const lines = formatV2HandbackLines(summary);
  assert.ok(lines.includes(`  step refuse: failed (not-produced) after 1 retry — ${REFUSE_WHY}`), lines.join('\n'));
  assert.ok(lines.includes(`  rerun     ${summary.handback.options.rerun}`));
  assert.ok(lines.includes(`  accept    ${summary.handback.options.accept}`));
  // Only the per-step rows gave way; totals and byPool stay whole.
  assert.deepEqual(summary.usage.totals, envelope.usage.totals);
  assert.deepEqual(summary.usage.byPool, envelope.usage.byPool);
  for (const row of Object.values(summary.usage.steps)) assert.deepEqual(Object.keys(row), ['attempts', 'minutes', 'tokens']);
  // Every open requirement keeps its reason.
  for (const requirement of summary.requirements) assert.equal(requirement.why, 'no evidence recorded for the current work');
});

test('L2: a 25-step stage-3 run with 3 failed steps keeps all 3 in the handback', () => {
  const ids = Array.from({ length: 25 }, (_, index) => `step-${String(index + 1).padStart(2, '0')}`);
  const failed = ['step-04', 'step-13', 'step-22'];
  const { envelope, runDir } = stepsRun(ids, failed);
  const summary = summarizeV2Result(envelope, null, { runDir, features: STAGE3_FEATURES });
  assert.deepEqual(summary.handback.unfinished.map((entry) => entry.id), failed);
  assert.equal(Object.hasOwn(summary.handback, 'unfinishedOmitted'), false);
  assert.deepEqual(summary.usage.steps, {});
  assert.equal(summary.usage.stepsOmitted, true);
  assert.deepEqual(summary.usage.totals, envelope.usage.totals);
  assert.ok(summaryBytes(summary) < 4096, `summary ${summaryBytes(summary)} bytes must fit`);
  const lines = formatV2HandbackLines(summary);
  for (const id of failed) assert.ok(lines.some((line) => line.startsWith(`  step ${id}: failed (not-produced) after 1 retry — `)), `${id}\n${lines.join('\n')}`);
});

test('L2: saved runs (no marker, stage 1, stage 2) keep their summary byte for byte; only a stage-3 run sheds usage', () => {
  const { envelope, runDir } = exampleRun();
  const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  // Pinned from the summaries 041ef73 printed for this shape, before per-step usage could be shed.
  const pinned = {
    none: [5422, '51a4a2cfa7dfae72d43db200a5b7f6383e6f3d1f85e96722e56a9c945fe39976'],
    stage1: [5422, '51a4a2cfa7dfae72d43db200a5b7f6383e6f3d1f85e96722e56a9c945fe39976'],
    stage2: [5422, '51a4a2cfa7dfae72d43db200a5b7f6383e6f3d1f85e96722e56a9c945fe39976'],
  };
  const markers = { none: {}, stage1: { deliverableGate: 1 }, stage2: { deliverableGate: 1, proofLabels: 1 } };
  for (const [label, features] of Object.entries(markers)) {
    const saved = summarizeV2Result(structuredClone(envelope), null, { runDir, features });
    assert.deepEqual([summaryBytes(saved), digest(saved)], pinned[label], label);
    // As before: at most the unknown (null) fields go, never a known one or a row.
    for (const [id, row] of Object.entries(envelope.usage.steps)) {
      assert.deepEqual(saved.usage.steps[id], Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null)), `${label}: ${id}`);
    }
    assert.equal(Object.hasOwn(saved.usage, 'stepsOmitted'), false);
  }
  // The same run under the stage-3 marker is the one that changes.
  const stage2 = summarizeV2Result(structuredClone(envelope), null, { runDir, features: markers.stage2 });
  const stage3 = summarizeV2Result(structuredClone(envelope), null, { runDir, features: STAGE3_FEATURES });
  assert.notDeepEqual(stage3.usage.steps, stage2.usage.steps);
  assert.deepEqual(stage3.handback.unfinished.map((entry) => entry.id), ['refuse']);
});

// 12 steps on a spent pool used to keep every one of their handback lines
// (each with a 200-character reason): 7 KB. Many failed steps ran over on
// their step rows alone. Both now fit, and the caller still reads the count,
// the first failed steps with their reasons, "and N more" and every option.
test('a summary of 1, 12, 60 or 200 failed steps with long ids and reasons stays below 4096 bytes', () => {
  for (const waiting of [false, true]) {
    for (const n of [1, 12, 60, 200]) {
      const big = structuredClone(fixture);
      big.status = 'partial';
      big.verified = false;
      const id = (i) => `a-rather-long-step-identifier-for-the-database-migration-part-${i}`;
      big.actions = Array.from({ length: n }, (_, i) => ({
        ...fixture.actions[0], id: id(i), status: 'failed',
        failure: { kind: waiting ? 'quota' : 'process', message: `step ${i} failed: ${'the worker reported a long reason '.repeat(12)}` },
      }));
      if (waiting) {
        big.handback = {
          unfinished: big.actions.map((action) => ({ id: action.id, status: 'failed', failureKind: 'quota', why: action.failure.message, retryAfter: '2026-09-14T10:30:00.000Z', retryable: true })),
          unresolvedRequirements: [],
          unreadSteering: [],
        };
      }
      const summary = summarizeV2Result(big);
      const bytes = Buffer.byteLength(JSON.stringify(summary), 'utf8');
      assert.ok(bytes < 4096, `${n} failed steps (waiting: ${waiting}): ${bytes} bytes`);
      const text = formatV2HandbackLines(summary).join('\n');
      assert.match(text, new RegExp(`step ${id(0)}: failed \\(\\w+\\) — step 0 failed: the worker`), text);
      if (n >= 60) assert.match(text, /… and \d+ more unfinished step\(s\)/, text);
      if (n >= 60) assert.match(text, new RegExp(`; ${n} step\\(s\\) failed in all`), text);
      const shown = text.split('\n').filter((line) => /^ {2}step /.test(line)).length;
      const more = Number(text.match(/… and (\d+) more/)?.[1] ?? 0);
      assert.equal(shown + more, n, text);
      for (const key of ['continue', 'retry', 'takeOver', 'restart']) assert.ok(summary.handback.options[key], `${n}: option ${key}`);
      assert.match(text, /^your call:$/m);
    }
  }
});
