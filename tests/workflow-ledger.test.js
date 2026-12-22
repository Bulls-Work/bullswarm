import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  LEDGER_SCHEMA_VERSION,
  REQUIREMENT_STATUSES,
  applyEvidence,
  createLedger,
  deserializeLedger,
  invalidateRequirements,
  resolveRequirement,
  serializeLedger,
} from '../src/workflow/ledger.js';

const action = (overrides = {}) => ({
  actionId: 'check-1', evidenceFor: ['quality'], inspectedRevision: 'r1', eventSequence: 1,
  ...overrides,
});
const pass = (overrides = {}) => ({ status: 'passed', evidence: ['check passed'], concerns: [], ...overrides });

test('creates a deterministic pending V2 ledger', () => {
  const ledger = createLedger([{ id: 'quality' }, { id: 'optional', mandatory: false }], { workRevision: 'r1' });
  assert.deepEqual(ledger, {
    schemaVersion: LEDGER_SCHEMA_VERSION,
    workRevision: 'r1',
    requirements: {
      quality: { id: 'quality', mandatory: true, workRevision: 'r1', status: 'pending', evidence: [] },
      optional: { id: 'optional', mandatory: false, workRevision: 'r1', status: 'pending', evidence: [] },
    },
    evidence: [],
  });
});

test('applies scoped pass, fail, and blocked evidence', () => {
  let ledger = createLedger([{ id: 'quality' }], { workRevision: 'r1' });
  ledger = applyEvidence(ledger, action(), { requirements: { quality: pass() } });
  assert.equal(resolveRequirement(ledger, 'quality'), REQUIREMENT_STATUSES.PASSED);
  ledger = applyEvidence(ledger, action({ actionId: 'check-2', evidenceFor: ['quality'], eventSequence: 2 }), { requirements: { quality: pass({ status: 'failed' }) } });
  assert.equal(resolveRequirement(ledger, 'quality'), 'blocked');
  assert.equal(ledger.evidence.length, 2);
});

test('concerns do not turn a pass into failure and preserves evidence metadata', () => {
  const ledger = applyEvidence(createLedger([{ id: 'quality' }], { workRevision: 'r1' }), action(), { requirements: { quality: pass({ concerns: ['slow test'] }) } });
  assert.equal(ledger.requirements.quality.status, 'passed');
  assert.deepEqual(ledger.evidence[0].concerns, ['slow test']);
  assert.equal(ledger.evidence[0].sourceAction, 'check-1');
  assert.equal(ledger.evidence[0].inspectedRevision, 'r1');
  assert.equal(ledger.evidence[0].eventSequence, 1);
  assert.equal(ledger.evidence[0].schemaVersion, LEDGER_SCHEMA_VERSION);
});

test('mechanical evidence failure records pending evidence without failing requirement', () => {
  const ledger = applyEvidence(createLedger([{ id: 'quality' }], { workRevision: 'r1' }), action(), { requirements: { quality: { status: 'pending', mechanicalFailure: { kind: 'provider', message: 'provider unavailable' } } } });
  assert.equal(ledger.requirements.quality.status, 'pending');
  assert.deepEqual(ledger.evidence[0].mechanicalFailure, { kind: 'provider', message: 'provider unavailable' });
});

test('mechanical pending evidence does not conflict with a semantic judgment', () => {
  let ledger = createLedger([{ id: 'quality' }], { workRevision: 'r1' });
  ledger = applyEvidence(ledger, action({ actionId: 'provider', eventSequence: 1 }), { requirements: { quality: { status: 'pending', mechanicalFailure: { kind: 'provider' } } } });
  ledger = applyEvidence(ledger, action({ actionId: 'reviewer', eventSequence: 2 }), { requirements: { quality: pass() } });
  assert.equal(resolveRequirement(ledger, 'quality'), REQUIREMENT_STATUSES.PASSED);
});

test('rejects invalid evidence scope and input', () => {
  assert.throws(() => applyEvidence(createLedger([{ id: 'quality' }], { workRevision: 'r1' }), action(), { requirements: { other: pass() } }), /not declared/);
  assert.throws(() => createLedger([{ id: '' }], { workRevision: 'r1' }), /non-empty/);
  assert.throws(() => deserializeLedger('{bad'), /valid JSON/);
  assert.throws(() => createLedger([{ id: 'quality' }, { id: 'quality' }], { workRevision: 'r1' }), /duplicate requirement id/);
  assert.throws(() => applyEvidence(createLedger([{ id: 'quality' }], { workRevision: 'r1' }), action({ evidenceFor: ['quality', 'quality'] }), { requirements: { quality: pass() } }), /duplicate evidenceFor/);
  assert.throws(() => applyEvidence(createLedger([{ id: 'quality' }], { workRevision: 'r1' }), action({ evidenceFor: [1] }), { requirements: { quality: pass() } }), /evidenceFor entry/);
  assert.throws(() => applyEvidence(createLedger([{ id: 'quality' }], { workRevision: 'r1' }), action({ evidenceFor: [] }), { requirements: { quality: pass() } }), /not declared/);
  assert.throws(() => applyEvidence(createLedger([{ id: 'quality' }, { id: 'coverage' }], { workRevision: 'r1' }), action({ evidenceFor: ['quality', 'coverage'] }), { requirements: { quality: pass() } }), /was not provided/);
  assert.throws(() => createLedger([{ id: 'quality' }]), /workRevision/);
  assert.throws(() => createLedger([{ id: 'quality', workRevision: '' }], { workRevision: 'r1' }), /quality workRevision/);
  assert.throws(() => applyEvidence(createLedger([{ id: 'quality' }], { workRevision: 'r1' }), action(), { requirements: { quality: { status: 'pending' } } }), /requires mechanicalFailure/);
});

test('invalidates affected evidence, retains history, and accepts newer revision', () => {
  let ledger = applyEvidence(createLedger([{ id: 'quality' }], { workRevision: 'r1' }), action(), { requirements: { quality: pass() } });
  ledger = invalidateRequirements(ledger, ['quality'], 'r2');
  assert.equal(ledger.requirements.quality.status, 'pending');
  assert.equal(ledger.evidence[0].stale, true);
  ledger = applyEvidence(ledger, action({ actionId: 'check-2', inspectedRevision: 'r2', eventSequence: 2 }), { requirements: { quality: pass() } });
  assert.equal(ledger.requirements.quality.status, 'passed');
});

test('invalidates requirements independently and supports per-requirement revisions', () => {
  let ledger = createLedger([{ id: 'quality' }, { id: 'coverage' }], { workRevision: 'r1' });
  ledger = applyEvidence(ledger, action({ evidenceFor: ['quality', 'coverage'] }), { requirements: { quality: pass(), coverage: pass() } });
  ledger = invalidateRequirements(ledger, ['quality'], 'r2');
  assert.equal(resolveRequirement(ledger, 'quality'), REQUIREMENT_STATUSES.PENDING);
  assert.equal(resolveRequirement(ledger, 'coverage'), REQUIREMENT_STATUSES.PASSED);
  ledger = applyEvidence(ledger, action({ actionId: 'mixed', evidenceFor: ['quality', 'coverage'], inspectedRevisions: { quality: 'r2', coverage: 'r1' }, eventSequence: 2 }), { requirements: { quality: pass(), coverage: pass() } });
  assert.equal(resolveRequirement(ledger, 'quality'), REQUIREMENT_STATUSES.PASSED);
  assert.equal(resolveRequirement(ledger, 'coverage'), REQUIREMENT_STATUSES.PASSED);
});

test('invalidation requires a distinct revision and unique affected IDs', () => {
  const ledger = createLedger([{ id: 'quality' }], { workRevision: 'r1' });
  assert.throws(() => invalidateRequirements(ledger, [], 'r2'), /at least one/);
  assert.throws(() => invalidateRequirements(ledger, ['quality'], 'r1'), /differ/);
  assert.throws(() => invalidateRequirements(ledger, ['quality', 'quality'], 'r2'), /duplicate affected/);
  assert.throws(() => invalidateRequirements(ledger, [], undefined), /required/);
});

test('same-revision conflicting evidence blocks and JSON round-trips stably', () => {
  let ledger = createLedger([{ id: 'quality' }], { workRevision: 'r1' });
  ledger = applyEvidence(ledger, action(), { requirements: { quality: pass() } });
  ledger = applyEvidence(ledger, action({ actionId: 'check-2', eventSequence: 2 }), { requirements: { quality: pass({ status: 'failed' }) } });
  assert.equal(ledger.requirements.quality.status, 'blocked');
  const serialized = serializeLedger(ledger);
  assert.equal(serializeLedger(deserializeLedger(serialized)), serialized);
});

test('latest evidence from one source supersedes its earlier judgment', () => {
  let ledger = createLedger([{ id: 'quality' }], { workRevision: 'r1' });
  ledger = applyEvidence(ledger, action(), { requirements: { quality: pass({ status: 'failed' }) } });
  ledger = applyEvidence(ledger, action({ eventSequence: 2 }), { requirements: { quality: pass() } });
  assert.equal(resolveRequirement(ledger, 'quality'), 'passed');
});

test('different sources conflict using only each source latest record', () => {
  let ledger = createLedger([{ id: 'quality' }], { workRevision: 'r1' });
  ledger = applyEvidence(ledger, action(), { requirements: { quality: pass({ status: 'failed' }) } });
  ledger = applyEvidence(ledger, action({ actionId: 'check-2', eventSequence: 2 }), { requirements: { quality: pass() } });
  ledger = applyEvidence(ledger, action({ actionId: 'check-1', eventSequence: 3 }), { requirements: { quality: pass() } });
  ledger = applyEvidence(ledger, action({ actionId: 'check-2', eventSequence: 4 }), { requirements: { quality: pass({ status: 'failed' }) } });
  assert.equal(resolveRequirement(ledger, 'quality'), 'blocked');
});

test('deserialization rejects forged structure, evidence links, and status', () => {
  const ledger = applyEvidence(createLedger([{ id: 'quality' }], { workRevision: 'r1' }), action(), { requirements: { quality: pass() } });
  const cases = [
    { ...ledger, workRevision: null },
    { ...ledger, evidence: [{ ...ledger.evidence[0], eventSequence: -1 }] },
    { ...ledger, requirements: { quality: { ...ledger.requirements.quality, status: 'failed' } } },
    { ...ledger, requirements: { quality: { ...ledger.requirements.quality, evidence: [] } } },
    { ...ledger, evidence: [{ ...ledger.evidence[0], currentRevision: 'r1' }] },
  ];
  for (const candidate of cases) assert.throws(() => deserializeLedger(JSON.stringify(candidate)));
});

test('serialization performs the same consistency validation and rejects unordered evidence', () => {
  let ledger = createLedger([{ id: 'quality' }], { workRevision: 'r1' });
  ledger = applyEvidence(ledger, action({ eventSequence: 1 }), { requirements: { quality: pass() } });
  ledger = applyEvidence(ledger, action({ actionId: 'check-2', eventSequence: 2 }), { requirements: { quality: pass() } });
  const unordered = { ...ledger, evidence: [ledger.evidence[1], ledger.evidence[0]] };
  assert.throws(() => serializeLedger(unordered), /ordered/);
  assert.throws(() => applyEvidence(ledger, action({ actionId: 'check-3', eventSequence: 2 }), { requirements: { quality: pass() } }), /greater/);
});

test('multi-requirement evidence is atomic when a later entry is invalid', () => {
  const ledger = createLedger([{ id: 'quality' }, { id: 'coverage' }], { workRevision: 'r1' });
  assert.throws(() => applyEvidence(ledger, action({ evidenceFor: ['quality', 'coverage'] }), { requirements: { quality: pass(), coverage: { status: 'not-a-status' } } }));
  assert.deepEqual(ledger.evidence, []);
  assert.equal(ledger.requirements.quality.status, 'pending');
});

// --- workspace supersession: cross-cutting requirements ------------------
// A requirement such as "the full suite passes" is changed by work attributed
// to other requirements, so its own inspectedRevision never moves. Evidence
// recorded on a newer workspace must supersede older evidence instead of
// conflicting with it forever.

const crossCutting = () => createLedger([{ id: 'quality' }, { id: 'other' }], { workRevision: 'r1' });

test('evidence on a newer workspace supersedes older conflicting evidence for a cross-cutting requirement', () => {
  let ledger = crossCutting();
  ledger = applyEvidence(ledger, action(), { requirements: { quality: pass({ status: 'failed' }) } });
  assert.equal(ledger.requirements.quality.status, 'failed');
  assert.equal(ledger.evidence[0].workspaceRevision, 'r1');
  // Work on another requirement moves the workspace; quality itself is untouched.
  ledger = invalidateRequirements(ledger, ['other'], 'r2');
  assert.equal(ledger.workRevision, 'r2');
  assert.equal(ledger.requirements.quality.workRevision, 'r1');
  assert.equal(ledger.requirements.quality.status, 'failed');
  ledger = applyEvidence(ledger, action({ actionId: 'check-2', eventSequence: 3 }), { requirements: { quality: pass() } });
  assert.equal(ledger.requirements.quality.status, 'passed');
  assert.equal(ledger.evidence[0].stale, true);
  assert.equal(ledger.evidence[0].staleReason, 'workspace-superseded');
  assert.equal(ledger.evidence[1].stale, false);
  assert.equal(ledger.evidence[1].workspaceRevision, 'r2');
  assert.deepEqual(ledger.requirements.quality.evidence, ledger.evidence.filter((record) => record.requirementId === 'quality'));
  const serialized = serializeLedger(ledger);
  assert.equal(serializeLedger(deserializeLedger(serialized)), serialized);
});

test('a newer-workspace failure supersedes an older pass, so regressions are detected', () => {
  let ledger = crossCutting();
  ledger = applyEvidence(ledger, action(), { requirements: { quality: pass() } });
  ledger = invalidateRequirements(ledger, ['other'], 'r2');
  assert.equal(ledger.requirements.quality.status, 'passed', 'no re-verification is forced by unrelated work alone');
  ledger = applyEvidence(ledger, action({ actionId: 'check-2', eventSequence: 3 }), { requirements: { quality: pass({ status: 'failed' }) } });
  assert.equal(ledger.requirements.quality.status, 'failed');
  assert.equal(ledger.evidence[0].stale, true);
});

test('same-workspace disagreement between sources still blocks after a supersession', () => {
  let ledger = crossCutting();
  ledger = applyEvidence(ledger, action(), { requirements: { quality: pass({ status: 'failed' }) } });
  ledger = invalidateRequirements(ledger, ['other'], 'r2');
  ledger = applyEvidence(ledger, action({ actionId: 'check-2', eventSequence: 3 }), { requirements: { quality: pass() } });
  ledger = applyEvidence(ledger, action({ actionId: 'check-3', eventSequence: 4 }), { requirements: { quality: pass({ status: 'failed' }) } });
  assert.equal(ledger.requirements.quality.status, 'blocked');
  assert.equal(ledger.evidence[1].stale, false);
  assert.equal(ledger.evidence[2].stale, false);
});

test('mechanical pending evidence on a newer workspace never supersedes a semantic judgment', () => {
  let ledger = crossCutting();
  ledger = applyEvidence(ledger, action(), { requirements: { quality: pass() } });
  ledger = invalidateRequirements(ledger, ['other'], 'r2');
  ledger = applyEvidence(ledger, action({ actionId: 'check-2', eventSequence: 3 }), { requirements: { quality: { status: 'pending', evidence: [], concerns: [], mechanicalFailure: { kind: 'timeout' } } } });
  assert.equal(ledger.requirements.quality.status, 'passed');
  assert.equal(ledger.evidence[0].stale, false);
});

test('legacy records without a workspace revision are superseded by current-workspace evidence', () => {
  const legacy = crossCutting();
  legacy.workRevision = 'r2';
  legacy.requirements.other.workRevision = 'r2';
  const base = { inspectedRevision: 'r1', schemaVersion: LEDGER_SCHEMA_VERSION, requirementId: 'quality', concerns: [], stale: false };
  legacy.evidence.push(
    { ...base, sourceAction: 'check-1', eventSequence: 1, status: 'failed', evidence: ['1 test failed'] },
    { ...base, sourceAction: 'check-2', eventSequence: 2, status: 'passed', evidence: ['all tests passed'] },
  );
  legacy.requirements.quality.evidence = [...legacy.evidence];
  legacy.requirements.quality.status = 'blocked';
  let ledger = deserializeLedger(serializeLedger(legacy));
  assert.equal(ledger.requirements.quality.status, 'blocked');
  ledger = applyEvidence(ledger, action({ actionId: 'check-3', eventSequence: 3 }), { requirements: { quality: pass() } });
  assert.equal(ledger.requirements.quality.status, 'passed');
  assert.deepEqual(ledger.evidence.map((record) => record.stale), [true, true, false]);
  assert.throws(() => deserializeLedger(JSON.stringify({ ...ledger, evidence: ledger.evidence.map((record, index) => (index === 2 ? { ...record, staleReason: 'workspace-superseded' } : record)) })), /staleReason requires a stale record/);
});

test('evidence records carry who reviewed and the writers when given, and old records still load', () => {
  const reviewer = { attemptId: 'check-1-1', pool: 'pool-a', model: 'model-x', provider: 'grok' };
  const writers = [
    { actionId: 'build-a', pool: 'claude-code:acme', provider: 'claude-code' },
    { actionId: 'build-a', pool: 'pool-b', provider: null },
  ];
  const base = createLedger([{ id: 'quality' }], { workRevision: 'r1' });
  const ledger = applyEvidence(base, action(), { requirements: { quality: pass() } }, { reviewer, writers });
  assert.deepEqual(ledger.evidence[0].reviewer, reviewer);
  assert.deepEqual(ledger.evidence[0].writers, writers);
  assert.deepEqual(ledger.requirements.quality.evidence[0], ledger.evidence[0]);
  assert.deepEqual(deserializeLedger(serializeLedger(ledger)), ledger);
  // Cloned, not shared with the caller's objects.
  reviewer.pool = 'changed';
  assert.equal(ledger.evidence[0].reviewer.pool, 'pool-a');
  // A null model and an empty writer list are facts too.
  const unknownModel = applyEvidence(base, action(), { requirements: { quality: pass() } }, {
    reviewer: { attemptId: 'check-1-1', pool: 'pool-a', model: null, provider: null }, writers: [],
  });
  assert.deepEqual(deserializeLedger(serializeLedger(unknownModel)).evidence[0].writers, []);
  // Not given: the record has neither key (the stage-2 shape, byte for byte).
  const plain = applyEvidence(base, action(), { requirements: { quality: pass() } });
  assert.equal(Object.hasOwn(plain.evidence[0], 'reviewer'), false);
  assert.equal(Object.hasOwn(plain.evidence[0], 'writers'), false);
  assert.deepEqual(deserializeLedger(serializeLedger(plain)), plain);
  // Only one of them.
  const reviewerOnly = applyEvidence(base, action(), { requirements: { quality: pass() } }, { reviewer: ledger.evidence[0].reviewer });
  assert.equal(Object.hasOwn(reviewerOnly.evidence[0], 'writers'), false);
});

test('malformed reviewer and writers are refused on write and on load', () => {
  const base = createLedger([{ id: 'quality' }], { workRevision: 'r1' });
  const reviewer = { attemptId: 'check-1-1', pool: 'pool-a', model: 'model-x', provider: 'grok' };
  const writer = { actionId: 'build-a', pool: 'pool-b', provider: 'codex' };
  const write = (fields) => applyEvidence(base, action(), { requirements: { quality: pass() } }, fields);
  const bad = [
    [{ reviewer: null }, /reviewer must be an object/],
    [{ reviewer: 'pool-a' }, /reviewer must be an object/],
    [{ reviewer: { ...reviewer, extra: 1 } }, /reviewer\.extra is not allowed/],
    [{ reviewer: { attemptId: 'check-1-1', pool: 'pool-a', model: 'model-x' } }, /reviewer\.provider is required/],
    [{ reviewer: { ...reviewer, attemptId: '' } }, /reviewer\.attemptId must be a non-empty string/],
    [{ reviewer: { ...reviewer, pool: null } }, /reviewer\.pool must be a non-empty string/],
    [{ reviewer: { ...reviewer, model: 3 } }, /reviewer\.model must be null or a non-empty string/],
    [{ writers: writer }, /writers must be an array/],
    [{ writers: [null] }, /writers\[0\] must be an object/],
    [{ writers: [{ ...writer, model: 'm' }] }, /writers\[0\]\.model is not allowed/],
    [{ writers: [{ actionId: 'build-a', pool: 'pool-b' }] }, /writers\[0\]\.provider is required/],
    [{ writers: [writer, { ...writer, actionId: '' }] }, /writers\[1\]\.actionId must be a non-empty string/],
    [{ writers: [{ ...writer, provider: '' }] }, /writers\[0\]\.provider must be null or a non-empty string/],
  ];
  for (const [fields, pattern] of bad) {
    assert.throws(() => write(fields), pattern, JSON.stringify(fields));
    const stored = write({ reviewer, writers: [writer] });
    Object.assign(stored.evidence[0], fields);
    stored.requirements.quality.evidence = [stored.evidence[0]];
    assert.throws(() => deserializeLedger(JSON.stringify(stored)), pattern, `load ${JSON.stringify(fields)}`);
  }
});
