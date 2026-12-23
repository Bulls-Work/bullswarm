import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ACTION_KINDS, DEFAULT_EFFORT_BY_LANE, KIND_DEFAULTS, validateActionProgram } from '../src/workflow/action-validator.js';
import { EVIDENCE_ENV_KEYS, EVIDENCE_MAX_TIMEOUT_SEC, runStepEvidence } from '../src/workflow/evidence-runner.js';
import { SCHEMA_ASSERTED_KEYWORDS, SCHEMA_IGNORED_KEYWORDS } from '../src/workflow/schema-check.js';
import { FAILURE_CLASSES, KIND_ROLES, ROLES, ROLE_DEFAULT_DELIVERABLE, STEP_EVIDENCE_TYPES, evidenceResultsIssues, poolCausedFailure, roleRouting } from '../src/workflow/step-vocabulary.js';
import { formatV2HandbackLines, formatV2ProofLabel, formatV2ProofLine, stepProof, summarizeV2Result } from '../src/workflow/v2-outcome.js';
import { needsYouFacts, needsYouJson, renderNeedsYou } from '../src/workflow/needs-you.js';
import { notableWatchEvents, renderWatchEvent } from '../src/workflow/watch-cli.js';
import { readEvents } from '../src/workflow/events.js';
import { createV2GoalDocument } from '../src/workflow/v2-state.js';
import { runV2AutonomousWorkflow } from '../src/workflow/v2-runtime.js';
import { THROTTLE_BACKOFF_MS, THROTTLE_MAX_WAIT_MS } from '../src/lib/quota.js';
import { STAGE3_RUN_FEATURES } from '../src/workflow/run-features.js';
import { deliverableVerdict, snapshotPossible } from '../src/workflow/v2-dispatch.js';
import * as dispatchModule from '../src/workflow/v2-dispatch.js';
import { v2PlannerContractRules } from '../src/workflow/v2-planner.js';
import { VERIFY_LOOP_STOPS } from '../src/workflow/legacy-verification.js';
import { HELP_PATHS, helpText } from '../src/help.js';
import { pickPool } from '../src/lib/route.js';

// Stage 1 docs drift check: the role, kind and difference tables in the docs
// must say what the code tables say, and the example programs must validate.

const read = (path) => readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), 'utf8');

// The skill's program.md is the v3 reference since 0.37.0 (no roles or
// kinds); the v2 tables live in the repository's program reference.
const TABLE_DOCS = [
  'docs/reference/program.md',
  'skill/references/operations.md',
  'docs/guide/workflows.md',
];
const PROGRAM_REFERENCES = ['docs/reference/program.md'];
const KIND_TABLE_DOCS = PROGRAM_REFERENCES;
const ALIAS_DOCS = [...TABLE_DOCS, 'skill/SKILL.md', 'docs/guide/concepts.md', 'docs/reference/result.md'];

const ROLE_HEADER = ['role', 'default deliverable', 'files', 'data or media', 'report', 'outward'];
const KIND_HEADER = ['kind', 'role', 'lane', 'effort', 'use for'];
const DIFFERENCE_HEADER = ['kind', 'role', 'kind: lane/effort', 'role alone: lane/effort (default deliverable)', 'kind gate', 'role gate'];

const cellsOf = (line) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim().replaceAll('`', ''));

function tables(text) {
  const found = [];
  let block = [];
  for (const line of [...text.split('\n'), '']) {
    if (line.trim().startsWith('|')) block.push(line);
    else if (block.length) {
      if (block.length >= 2) {
        found.push({
          header: cellsOf(block[0]).map((cell) => cell.toLowerCase()),
          rows: block.slice(2).map(cellsOf),
        });
      }
      block = [];
    }
  }
  return found;
}

function tablesWithHeader(path, header) {
  return tables(read(path)).filter((table) => JSON.stringify(table.header) === JSON.stringify(header));
}

const route = (routing) => (routing ? `${routing.lane}/${routing.effort}` : '—');

test('each doc carries one role table that matches ROLE_ROUTING and the default deliverables', () => {
  for (const path of TABLE_DOCS) {
    const found = tablesWithHeader(path, ROLE_HEADER);
    assert.equal(found.length, 1, `${path}: expected one role table`);
    const { rows } = found[0];
    assert.deepEqual(rows.map((row) => row[0]), [...ROLES], `${path}: role rows`);
    for (const [role, deliverable, files, dataOrMedia, report, outward] of rows) {
      const at = `${path} ${role}`;
      assert.equal(deliverable, ROLE_DEFAULT_DELIVERABLE[role] ?? '(required)', `${at}: default deliverable`);
      assert.equal(files, route(roleRouting(role, 'files')), `${at}: files`);
      assert.deepEqual(roleRouting(role, 'data'), roleRouting(role, 'media'), `${at}: data and media route alike`);
      assert.equal(dataOrMedia, route(roleRouting(role, 'data')), `${at}: data or media`);
      assert.equal(report, route(roleRouting(role, 'report')), `${at}: report`);
      assert.equal(outward, route(roleRouting(role, 'outward')), `${at}: outward`);
    }
  }
});

test('the kind tables match KIND_DEFAULTS and KIND_ROLES', () => {
  for (const path of KIND_TABLE_DOCS) {
    const found = tablesWithHeader(path, KIND_HEADER);
    assert.equal(found.length, 1, `${path}: expected one kind table`);
    const { rows } = found[0];
    assert.deepEqual(rows.map((row) => row[0]), [...ACTION_KINDS], `${path}: kind rows`);
    for (const [kind, role, lane, effort] of rows) {
      assert.equal(role, KIND_ROLES[kind], `${path} ${kind}: role`);
      assert.equal(lane, KIND_DEFAULTS[kind].lane, `${path} ${kind}: lane`);
      assert.equal(effort, KIND_DEFAULTS[kind].effort, `${path} ${kind}: effort`);
    }
  }
});

test('each doc carries one kind and role difference table that matches the code and the other docs', () => {
  const byDoc = new Map();
  for (const path of TABLE_DOCS) {
    const found = tablesWithHeader(path, DIFFERENCE_HEADER);
    assert.equal(found.length, 1, `${path}: expected one difference table`);
    const { rows } = found[0];
    assert.deepEqual(rows.map((row) => row[0]).sort(), [...ACTION_KINDS].sort(), `${path}: kind rows`);
    for (const [kind, role, kindRoute, roleAlone] of rows) {
      const at = `${path} ${kind}`;
      assert.equal(role, KIND_ROLES[kind], `${at}: role`);
      const { lane, effort } = KIND_DEFAULTS[kind];
      assert.ok(kindRoute === `${lane}/${effort}` || kindRoute.startsWith(`${lane}/${effort},`), `${at}: kind lane/effort is ${kindRoute}`);
      const defaultDeliverable = ROLE_DEFAULT_DELIVERABLE[role];
      if (defaultDeliverable) {
        assert.equal(roleAlone, `${route(roleRouting(role, defaultDeliverable))} (${defaultDeliverable})`, `${at}: role alone`);
      } else {
        assert.doesNotMatch(roleAlone, /(analyze|build|chore)\//, `${at}: a role with no default deliverable has no default route`);
      }
    }
    byDoc.set(path, rows.map((row) => row.join(' | ')).join('\n'));
  }
  const [first, ...rest] = [...byDoc.entries()];
  for (const [path, rows] of rest) assert.equal(rows, first[1], `${path} differs from ${first[0]}`);
});

test('no doc calls a kind an alias', () => {
  const kindWords = new RegExp(`\\bkinds?\\b|\\broles?\\b|${ACTION_KINDS.map((kind) => `\`${kind}\``).join('|')}`, 'i');
  for (const path of ALIAS_DOCS) {
    const sentences = read(path).replace(/\n+/g, ' ').split(/(?<=[.!?])\s+/);
    const offenders = sentences.filter((sentence) => /\balias(es|ed)?\b/i.test(sentence) && kindWords.test(sentence));
    assert.deepEqual(offenders, [], `${path} calls a kind or role an alias`);
  }
});

function examplePrograms(path) {
  return [...read(path).matchAll(/```json\n([\s\S]*?)```/g)]
    .map((match) => JSON.parse(match[1]))
    .filter((value) => value?.schemaVersion === 'bullswarm.workflow.program.v2');
}

test('the example programs in the program reference validate in program mode', () => {
  // The guide's complete program is v3 (tests/guide-commands.test.js).
  for (const path of PROGRAM_REFERENCES) {
    const programs = examplePrograms(path);
    assert.ok(programs.length >= 1, `${path}: no example program`);
    for (const program of programs) {
      const requirements = [...new Set(program.actions.flatMap((action) => [...action.affects, ...action.evidenceFor]))];
      const accepted = validateActionProgram(structuredClone(program), { relaxedGraph: true, requirements });
      assert.equal(accepted.actions.length, program.actions.length, path);
      // The example is written with roles: three produce steps, one combine
      // that merges files, and one check at high effort. The full ordered
      // list is pinned, so a moved, added or dropped step fails here.
      const actions = accepted.actions;
      assert.deepEqual(
        actions.map((action) => [action.id, action.role, action.deliverable?.type, action.lane, action.effort, action.dependsOn, action.affects, action.evidenceFor, action.route]),
        [
          ['since-flag', 'produce', 'files', 'build', 'medium', [], ['requirement-1'], [], undefined],
          ['readme', 'produce', 'files', 'build', 'medium', [], ['requirement-2'], [], undefined],
          ['records', 'produce', 'data', 'build', 'medium', [], ['requirement-3'], [], undefined],
          ['integrate', 'combine', 'files', 'build', 'high', ['since-flag', 'readme'], ['requirement-1', 'requirement-2'], [], undefined],
          ['verify', 'check', 'report', 'analyze', 'high', ['since-flag', 'readme', 'records', 'integrate'], [], ['requirement-1', 'requirement-2', 'requirement-3'], { independentOf: ['since-flag'] }],
        ],
        path,
      );
      assert.ok(program.actions.every((action) => action.kind === undefined), `${path}: the example uses roles, not kinds`);
      // One command item and one schema item, each on a step whose prompt
      // makes the file the check reads.
      assert.deepEqual(
        actions.filter((action) => action.evidence).map((action) => [action.id, action.evidence]),
        [
          ['since-flag', [{ type: 'command', cmd: 'node --test tests/runs-list.test.js' }]],
          ['records', [{ type: 'schema', file: 'out/records.json', schema: 'schemas/record.json' }]],
        ],
        `${path}: example evidence`,
      );
      const records = actions.find((action) => action.id === 'records');
      assert.deepEqual(records.deliverable, { type: 'data', paths: ['out/records.json'] }, `${path}: schema example data deliverable`);
      assert.match(records.prompt, /write out\/records\.json/, `${path}: the records prompt writes the file its check reads`);
      const goal = read(path).match(/Goal: `([^`]+)`/)[1];
      assert.equal(goal.match(/(?:^|\s)\d+[.)]\s+/g)?.length, 3, `${path}: the goal numbers every requirement the example uses`);
      for (const action of actions.filter((item) => item.evidence)) {
        assert.ok(action.evidence.every((item) => STEP_EVIDENCE_TYPES.includes(item.type)), `${path}: normalized evidence types`);
      }
    }
  }
});

// Review findings docs-privacy-0..5: each claim below is checked against the
// code first, then against the docs that state it.

const flat = (path) => read(path).replace(/\s+/g, ' ');
// The skill as a whole (0.38.3): the entry point SKILL.md and every reference.
const SKILL_FILES = ['skill/SKILL.md', ...readdirSync(fileURLToPath(new URL('../skill/references/', import.meta.url))).filter((name) => name.endsWith('.md')).sort().map((name) => `skill/references/${name}`)];
const skillWide = () => SKILL_FILES.map(flat).join(' ');
const program = (actions) => ({ schemaVersion: 'bullswarm.workflow.program.v2', actions });
function validate(actions) {
  const check = { id: 'verify', purpose: 'v', prompt: 'inspect', role: 'check', dependsOn: actions.map((action) => action.id), affects: [], ownedFiles: [], evidenceFor: ['requirement-1'] };
  try {
    return validateActionProgram(program([...actions, check]), { relaxedGraph: true, requirements: ['requirement-1'] });
  } catch (error) {
    throw new Error((error.issues ?? [error.message]).join('; '));
  }
}
const step = { purpose: 'p', prompt: 'x', dependsOn: [], affects: ['requirement-1'], ownedFiles: [], evidenceFor: [] };

test('program references document evidence keywords and the public command environment', () => {
  const keywordTable = (path, heading) => {
    const text = read(path);
    const start = text.indexOf(heading);
    assert.notEqual(start, -1, `${path}: evidence section`);
    const end = text.indexOf('## ', start + heading.length);
    return text.slice(start, end < 0 ? undefined : end);
  };
  for (const path of PROGRAM_REFERENCES) {
    const section = keywordTable(path, '## Evidence: command and schema');
    for (const keyword of SCHEMA_ASSERTED_KEYWORDS) assert.ok(section.includes(`\`${keyword}\``), `${path}: asserted ${keyword}`);
    for (const keyword of SCHEMA_IGNORED_KEYWORDS) assert.ok(section.includes(`\`${keyword}\``), `${path}: ignored ${keyword}`);
    assert.deepEqual([...section.matchAll(/`(BULLSWARM_[A-Z_]+)(?:=1)?`/g)].map((match) => match[1]), EVIDENCE_ENV_KEYS, `${path}: public evidence env`);
    for (const type of STEP_EVIDENCE_TYPES) assert.ok(section.includes(`\`${type}\``), `${path}: evidence type ${type}`);
  }
});

test('the changelog and operations reference say what is new against 0.35.6', () => {
  // The code: a lane-only build step that changed nothing fails in a run started by this version.
  const buildStep = { ...step, lane: 'build', ownedFiles: ['a.js'] };
  assert.equal(deliverableVerdict({ action: buildStep, verdict: { ok: true }, snapshotOk: true }).failWhy, 'no file changed');
  assert.equal(deliverableVerdict({ action: buildStep, verdict: { ok: true }, snapshotOk: true, legacyGate: false }).failWhy, null);
  const truth = [
    'A program written only with kinds or lanes validates exactly as before.',
    'One behavior is new in runs started by this version: a build-lane step other than `integration` that changes no file and makes no commit fails as `not-produced`; 0.35.6 recorded it as succeeded.',
    'Runs started before this version keep their original rules when resumed.',
  ];
  for (const path of ['CHANGELOG.md', 'skill/references/operations.md']) {
    const text = flat(path);
    for (const sentence of truth) assert.ok(text.includes(sentence), `${path}: ${sentence}`);
    assert.doesNotMatch(text, /keeps the lane rule|runs exactly as before|still works unchanged/, path);
  }
});

test('the changelog exempts only combine steps with a files deliverable and no paths', () => {
  const combine = { ...step, role: 'combine' };
  assert.equal(deliverableVerdict({ action: { ...combine, lane: 'analyze', deliverable: { type: 'report' } }, verdict: { ok: true }, outputBytes: 0, snapshotOk: true }).failWhy, 'report is empty');
  assert.equal(deliverableVerdict({ action: { ...combine, lane: 'build', deliverable: { type: 'files' } }, verdict: { ok: true }, snapshotOk: true }).failWhy, null);
  const text = flat('CHANGELOG.md');
  assert.ok(text.includes('`combine` steps with a `files` deliverable and no paths, are not judged'));
  assert.doesNotMatch(text, /`combine` steps without paths/);
});

test('changing a role in an exported plan needs the written-back deliverable deleted too', () => {
  const [exported] = validate([{ ...step, id: 'study', role: 'produce', ownedFiles: ['notes.md'] }]).actions;
  assert.deepEqual(exported.deliverable, { type: 'files' });
  const changed = { ...structuredClone(exported), role: 'investigate', ownedFiles: [] };
  delete changed.lane; delete changed.effort;
  // Deleting only lane and effort keeps the old files deliverable and its build routing.
  assert.equal(validate([structuredClone(changed)]).actions[0].lane, 'build');
  delete changed.deliverable;
  const [redone] = validate([changed]).actions;
  assert.deepEqual([redone.lane, redone.effort, redone.deliverable], ['analyze', 'medium', { type: 'report' }]);
  const advice = [
    ['docs/reference/program.md', 'When you change `role` in an exported plan, delete the written-back `lane`, `effort` and `deliverable` too'],
  ];
  for (const [path, sentence] of advice) {
    assert.ok(flat(path).includes(sentence), `${path}: ${sentence}`);
    assert.doesNotMatch(flat(path), /delete the written-back `lane` and `effort` too/, path);
  }
});

test('the repair rules for act and report steps are documented', () => {
  const source = read('src/workflow/legacy-verification.js');
  const template = source.match(/next = `(an act step affects \$\{id\}; [^`]*)`/)[1];
  const actNext = template.replace('${id}', '<id>').replace('${runToken}', '<shortId>');
  assert.ok(flat('docs/reference/result.md').includes(actNext), 'result.md quotes the act next text');
  assert.ok(VERIFY_LOOP_STOPS.includes('act-step'));
  for (const path of ['docs/reference/result.md', 'skill/references/operations.md', 'docs/reference/program.md', 'CHANGELOG.md']) {
    const text = flat(path);
    assert.match(text, /read-only `analyze` step (with|whose) deliverable (is )?`report`/, `${path}: report repair`);
    // result.md tells it as a saved run's rule (0.38.0 removed the repair loop).
    assert.match(text, /act` step (affects (is never repaired|gets no repair)|affected was never repaired)/, `${path}: no act repair`);
  }
});

test('the enforced rules and field rows name the deliverable path refusals', () => {
  assert.throws(() => validate([{ ...step, id: 'a', role: 'produce', ownedFiles: ['README.md'], deliverable: { type: 'files', paths: ['CHANGELOG.md'] } }]), /deliverable\.paths must be listed in ownedFiles/);
  for (const path of PROGRAM_REFERENCES) {
    // The v2 part of the reference (the v3 part comes first since 0.37.0).
    const whole = flat(path);
    const text = whole.slice(whole.indexOf('## v2 programs'));
    const rules = text.slice(text.indexOf('## Enforced rules'), text.indexOf('## Example'));
    assert.ok(rules.includes('A deliverable path must be an exact file, not a directory.'), `${path}: directory rule`);
    assert.ok(rules.includes('every deliverable path, `files` paths included, must be listed in it'), `${path}: ownedFiles rule`);
    assert.ok(rules.includes('An isolated run refuses a git-ignored deliverable path'), `${path}: git-ignored rule`);
    const row = text.match(/\| `deliverable` \| no \| [^\n]*?\|(?= \|)/)[0];
    assert.match(row, /not a directory/, `${path}: field row`);
    assert.match(row, /`files` paths too/, `${path}: field row`);
    assert.match(row, /git-ignored/, `${path}: field row`);
    assert.ok(text.includes('so a git-ignored file counts in a shared workspace; an isolated run refuses'), `${path}: gate table`);
  }
});

test('not-produced covers a build-lane step that changed nothing, and stoppedBy lists every stop', () => {
  const result = flat('docs/reference/result.md');
  assert.ok(result.includes('`not-produced` (a declared deliverable was not produced, or, in a run started by this version, a build-lane step with no declared deliverable changed no file, files git ignores included, and made no commit)'));
  // F18: help and the result reference list the same not-rerun cases (stage 3
  // reworded the list; 0.38.0 points to step rerun, step accept or workflow add).
  const notRerun = '(declared evidence, a deliverable not produced, a check that failed it, output judged failed, or a build-lane step with no declared deliverable that changed nothing) is not rerun';
  assert.ok(helpText(['workflow', 'resume']).includes(`${notRerun}; use step rerun, step accept, or workflow add`));
  assert.ok(result.includes(`${notRerun} by \`workflow resume\``));
  const row = result.match(/\| `stoppedBy` \| ([^\n]*) \|/)[1];
  const listed = [...row.matchAll(/`([a-z-]+)` \(/g)].map((match) => match[1]);
  assert.deepEqual(listed, [...VERIFY_LOOP_STOPS]);
  // Each entry after the first follows a comma or the final "or".
  const gaps = row.split(/`(?:passed|rounds|revision|step-failed|act-step)` \(/).slice(1, -1).map((part) => part.slice(part.lastIndexOf(')')));
  for (const gap of gaps) assert.match(gap, /^\)(, | or )$/, `stoppedBy separator: ${JSON.stringify(gap)}`);
});

test('a rerun after not-produced is judged again, and a workspace git cannot see is judged only on ownedFiles', () => {
  const data = { ...step, id: 'd', role: 'produce', ownedFiles: ['out/d.json'], deliverable: { type: 'data', paths: ['out/d.json'] } };
  const unchanged = { 'out/d.json': { exists: true, sha1: 'x', mtimeMs: 1 } };
  const judge = (earlierWork) => deliverableVerdict({ action: data, verdict: { ok: true }, snapshotOk: true, pathsBefore: unchanged, pathsAfter: unchanged, earlierWork });
  assert.equal(judge({ produced: false, unknown: false }).failWhy, 'declared data not written: out/d.json');
  assert.equal(judge({ produced: true, unknown: false }).fact.carried, true);
  const plain = mkdtempSync(join(tmpdir(), 'bullswarm-docs-plain-'));
  try {
    assert.equal(snapshotPossible(plain, { ...step, role: 'produce', deliverable: { type: 'files' } }), false);
    assert.equal(snapshotPossible(plain, { ...step, role: 'produce', ownedFiles: ['a.txt'], deliverable: { type: 'files' } }), true);
  } finally {
    rmSync(plain, { recursive: true, force: true });
  }
  for (const path of PROGRAM_REFERENCES) {
    const text = flat(path);
    assert.ok(text.includes('A rerun of a step that failed `not-produced` is judged again. In an isolated run, only work from a step that succeeded counts.'), `${path}: rerun rule`);
    assert.ok(text.includes('a workspace git cannot see (not a repository, or a folder the repository ignores) is judged only on exact `ownedFiles`'), `${path}: files row`);
  }
  assert.ok(flat('CHANGELOG.md').includes('a rerun of a step that failed `not-produced` is judged again'));
});

test('program references document the failure classes and validate routed examples', () => {
  for (const path of PROGRAM_REFERENCES) {
    const [table] = tablesWithHeader(path, ['failure', 'automatic action', 'then']);
    assert.ok(table, `${path}: failure-rule table`);
    assert.deepEqual(table.rows.map((row) => row[0]), Object.keys(FAILURE_CLASSES), `${path}: failure classes`);
    for (const [failureClass, kinds] of Object.entries(FAILURE_CLASSES)) {
      assert.ok(table.rows.find((row) => row[0] === failureClass), `${path}: ${failureClass}`);
      for (const kind of kinds) assert.ok(flat(path).includes(`\`${kind}\``), `${path}: ${kind}`);
    }
    for (const example of examplePrograms(path)) {
      const verified = example.actions.find((action) => action.id === 'verify');
      assert.deepEqual(verified.route, { independentOf: ['since-flag'] }, `${path}: routed check example`);
      assert.ok(verified.dependsOn.includes('since-flag'), `${path}: route target is a dependency`);
    }
    const text = flat(path);
    assert.ok(text.includes('one automatic retry in total'), `${path}: retry budget`);
    assert.ok(text.includes('Only its dependents wait; other steps keep running.'), `${path}: dependents`);
  }
});

// Stage-2 docs review (F22-F34, F19) and the fresh-caller run: each claim is
// checked against the code first, then against the docs that state it.

const EVIDENCE_HEADING = '## Evidence: command and schema';
const issuesOf = (actions, options) => {
  try {
    validateActionProgram(program(actions), options);
    return '';
  } catch (error) {
    return (error.issues ?? [error.message]).join('; ');
  }
};
function evidenceSection(path) {
  const text = read(path);
  const start = text.indexOf(EVIDENCE_HEADING);
  assert.notEqual(start, -1, `${path}: evidence section`);
  const end = text.indexOf('\n## ', start + EVIDENCE_HEADING.length);
  return text.slice(start, end < 0 ? undefined : end).replace(/\s+/g, ' ');
}

test('the design doc replay table carries the measured counts and states the counting rule', () => {
  const path = 'docs/design/redesign-mechanics-principles-options.md';
  const [table] = tablesWithHeader(path, ['run', 'defects', 'caught, observed', 'caught, argued', 'not caught', 'inconclusive']);
  assert.ok(table, `${path}: replay table`);
  assert.deepEqual(table.rows, [
    ['a 23-step release batch', '9', '5', '1', '1', '2'],
    ['a 9-writer prototype', '6', '3', '0', '3', '0'],
    ['a 27-step dashboard tidy-up', '44', '11', '12', '20', '1'],
    ['Total', '59', '19', '13', '24', '3'],
  ]);
  const numbers = table.rows.map((row) => row.slice(1).map(Number));
  for (const [defects, ...parts] of numbers) assert.equal(parts.reduce((a, b) => a + b, 0), defects, 'each row adds up');
  for (let column = 0; column < 5; column += 1) assert.equal(numbers.slice(0, 3).reduce((sum, row) => sum + row[column], 0), numbers[3][column], 'totals add up');
  const text = flat(path);
  assert.doesNotMatch(text, /Observed replay counts: pending|section 7\.6|stage-2 spec/, `${path}: no pending line or pointer to an untracked spec`);
  assert.ok(text.includes('A defect counts as caught, observed only when a check that could have been declared when the owning step ran failed on the defect tree and passed on the fixed tree; argued when no tree pair exists or the check depends on a file the fix changed; not caught when it needs a browser or a judgment or no step owned the file; and inconclusive when the fixed tree fails too.'), `${path}: counting rule`);
  assert.ok(text.includes('The earlier estimates (7 of 7; 5 caught and 1 not; 25 caught and 6 not) were not supported by the replay.'), `${path}: estimates retracted`);
  assert.ok(text.includes('18 of the 19 observed catches needed a new check the caller would write from the step\'s prompt, and only 1 came from a check already in the repository.'), `${path}: where catches came from`);
});

test('review steps and digests take no evidence, and the docs say where to put reviewer commands', () => {
  const review = { ...step, id: 'rev', role: 'check', affects: [], evidenceFor: ['requirement-1'], evidence: [{ type: 'command', cmd: 'true' }] };
  assert.match(issuesOf([{ ...step, id: 'w', role: 'produce', ownedFiles: ['a.js'] }, { ...review, dependsOn: ['w'] }], { relaxedGraph: true, requirements: ['requirement-1'] }),
    /review steps \(evidenceFor\) take no evidence; put the commands the reviewer must run in its prompt/);
  const digest = { ...step, id: 'dg', kind: 'digest', affects: [], dependsOn: ['w'], evidence: [{ type: 'command', cmd: 'true' }] };
  assert.throws(() => validate([{ ...step, id: 'w', role: 'produce', ownedFiles: ['a.js'] }, digest]), /digest steps take no evidence/);
  assert.match(issuesOf([{ ...step, id: 'w', lane: 'build', ownedFiles: ['a.js'], evidence: [{ type: 'command', cmd: 'true' }] }], { requirements: ['requirement-1'] }), /evidence needs a program-mode run/);
  // A separate check step with evidence and no evidenceFor is accepted.
  const [, reprove] = validate([{ ...step, id: 'w', role: 'produce', ownedFiles: ['a.js'] }, { ...step, id: 'reprove', role: 'check', affects: [], dependsOn: ['w'], evidence: [{ type: 'command', cmd: 'npm test' }] }]).actions;
  assert.deepEqual(reprove.evidence, [{ type: 'command', cmd: 'npm test' }]);
  for (const path of PROGRAM_REFERENCES) {
    const section = evidenceSection(path);
    assert.ok(section.includes('`evidence` is refused on a review step (one with `evidenceFor`), on a `digest` (the kernel writes its report), in a run that is not program mode, and from a dispatched planner'), `${path}: where evidence is refused`);
    assert.ok(section.includes('Put the commands a reviewer must run in its prompt, or add a separate `check` step with `evidence` and an empty `evidenceFor`.'), `${path}: what to do instead`);
    assert.match(flat(path), /\| `evidence` \| no \| [^\n]*refused on review and digest steps \|/, `${path}: field row`);
  }
  assert.ok(flat('docs/guide/workflows.md').includes('A review step (one with `evidenceFor`) and a digest take no evidence'));
});

test('the docs say where each check result is', () => {
  const where = /`(?:bullswarm workflow )?runs result <id> --json`[^.]* under `actions\[\]\.evidenceResults`/;
  for (const path of ['skill/references/program.md', ...PROGRAM_REFERENCES, 'skill/references/operations.md', 'docs/guide/workflows.md', 'CHANGELOG.md']) {
    assert.match(flat(path), where, `${path}: result location`);
  }
  for (const path of ['skill/references/program.md', ...PROGRAM_REFERENCES, 'skill/references/operations.md']) {
    assert.match(flat(path), /`(?:bullswarm )?workflow action show <id> <step>`/, `${path}: action show`);
  }
  assert.match(flat('skill/references/program.md'), /`actions\[\]\.evidenceResults` \(`status`, `exit`, `tail`, `why`\)/);
});

test('evidence not run: the docs name the display line and the null result field', () => {
  // The result field: a step that declares evidence and whose worker failed
  // first carries evidenceResults: null (E15).
  assert.match(read('src/workflow/v2-outcome.js'), /evidenceResults: clone\(attempt\?\.evidenceResults \?\? null\)/);
  // The display: the handback line and watch's failed line (E15).
  assert.match(read('src/workflow/v2-outcome.js'), /' · evidence not run'/);
  assert.match(read('src/workflow/watch-cli.js'), /' · evidence not run'/);
  const skill = skillWide();
  assert.doesNotMatch(skill, /the result says `evidence not run`/);
  assert.ok(skill.includes("If the worker fails first, no check runs: the step's handback line and watch's failed line read `evidence not run`, and the result has `evidenceResults: null`."));
  for (const path of PROGRAM_REFERENCES) assert.ok(evidenceSection(path).includes("If the worker fails first, no check runs: the step's handback line and watch's failed line read `evidence not run`, and the result has `evidenceResults: null`."), path);
  assert.ok(flat('docs/reference/result.md').includes('when the worker failed first and no check ran, the value is `null`, and the step\'s handback line reads `evidence not run`'));
});

test('the Evidence section follows the act and digest paragraphs in both program references', () => {
  for (const path of PROGRAM_REFERENCES) {
    const text = read(path);
    const roles = text.indexOf('## Roles and deliverables');
    const act = text.indexOf('An `act` step works outside the workspace.');
    const evidence = text.indexOf(EVIDENCE_HEADING);
    const requirements = text.indexOf('## Requirement IDs');
    assert.ok(roles < act && act < evidence && evidence < requirements, `${path}: act paragraph under Roles and deliverables, then Evidence, then Requirement IDs`);
    const digest = text.indexOf('Use a `digest` when');
    if (digest !== -1) assert.ok(roles < digest && digest < evidence, `${path}: digest paragraph under Roles and deliverables`);
  }
  // A step that declares evidence may depend on a digest; the rule is about review steps.
  const writers = ['a', 'b', 'c'].map((id) => ({ ...step, id, role: 'produce', ownedFiles: [`${id}.js`] }));
  const dg = { ...step, id: 'dg', kind: 'digest', affects: [], dependsOn: ['a', 'b', 'c'] };
  const merge = { ...step, id: 'merge', role: 'combine', deliverable: 'files', dependsOn: ['dg'], evidence: [{ type: 'command', cmd: 'npm test' }] };
  const review = { ...step, id: 'verify', role: 'check', affects: [], evidenceFor: ['requirement-1'] };
  assert.equal(issuesOf([...writers, dg, merge, { ...review, dependsOn: ['a', 'b', 'c', 'merge'] }], { relaxedGraph: true, requirements: ['requirement-1'] }), '');
  assert.match(issuesOf([...writers, dg, merge, { ...review, dependsOn: ['a', 'b', 'c', 'dg', 'merge'] }], { relaxedGraph: true, requirements: ['requirement-1'] }), /must not depend on digest dg/);
  for (const path of [...PROGRAM_REFERENCES, ...SKILL_FILES, 'docs/guide/workflows.md']) {
    assert.doesNotMatch(flat(path), /Evidence never depends on a digest/, `${path}: digest rule names review steps`);
  }
  assert.ok(flat('docs/reference/program.md').includes('No review step depends on a digest.'));
});

test('the operations handback list names unreadSteering once, before the failed-evidence paragraph', () => {
  const text = read('skill/references/operations.md');
  assert.equal(text.split('- `handback.unreadSteering[]`').length - 1, 1);
  assert.ok(text.indexOf('- `handback.unreadSteering[]`') < text.indexOf('A `failed-evidence` result means'));
});

test('proof labels for a step without evidence read as stepProof computes them', () => {
  const def = { id: 'w', role: 'produce', affects: ['requirement-1'], ownedFiles: ['a.js'], evidenceFor: [], dependsOn: [] };
  const reviewer = { id: 'rev', role: 'check', affects: [], ownedFiles: [], evidenceFor: ['requirement-1'], dependsOn: ['w'] };
  const state = (requirementStatus) => ({
    actions: [{ id: 'w', status: 'succeeded' }, { id: 'rev', status: 'pending' }],
    attempts: [{ actionId: 'w', status: 'succeeded' }],
    ledger: { requirements: { 'requirement-1': { status: requirementStatus } } },
    program: { actions: [def, reviewer] },
  });
  const features = { proofLabels: 1 };
  assert.equal(formatV2ProofLabel(stepProof(state('passed'), def, { features })), 'proven by review');
  assert.equal(formatV2ProofLabel(stepProof(state('pending'), def, { atFinish: true, features })), 'review pending');
  assert.equal(formatV2ProofLabel(stepProof({ ...state('pending'), program: { actions: [def] } }, def, { atFinish: true, features })), 'unproven');
  // Runs without the proofLabels marker show no label on a step without evidence.
  assert.equal(stepProof(state('passed'), def, { features: {} }), null);
  assert.ok(flat('skill/SKILL.md').includes('`finished · unproven`'));
  for (const path of [...PROGRAM_REFERENCES, 'skill/references/operations.md', 'docs/design/redesign-mechanics-principles-options.md', 'CHANGELOG.md']) {
    const text = flat(path);
    assert.ok(text.includes('`review pending`'), `${path}: review pending`);
    assert.ok(text.includes('`finished · unproven`'), `${path}: unproven`);
    assert.doesNotMatch(text, /Older runs keep their saved labels|Without evidence, a finished step in a new run reads `finished · unproven`\./, `${path}: labels are derived`);
  }
  for (const path of PROGRAM_REFERENCES) {
    assert.ok(evidenceSection(path).includes('A step without evidence reads `proven by review` once that review passes, `review pending` at the end of the run while a review step still covers its requirements, and `finished · unproven` otherwise.'), path);
    assert.ok(evidenceSection(path).includes('Labels are derived, not saved: runs started before this version show labels only on steps that declare evidence.'), path);
  }
});

test('both Evidence sections cover item outcomes, headMoved and the fault split', async () => {
  // The code: the runner's item outcomes, the headMoved fact, and fault: check.
  const runner = read('src/workflow/evidence-runner.js');
  for (const fact of ['timed out after', 'killed by ${signal}', 'could not start: ', 'not run: an earlier item changed the deliverable', 'changed the deliverable: ', "entry.headMoved = true", "fault === 'check'"]) {
    assert.ok(runner.includes(fact), `runner: ${fact}`);
  }
  const dir = mkdtempSync(join(tmpdir(), 'bullswarm-docs-fault-'));
  try {
    writeFileSync(join(dir, 'd.json'), '{}');
    const noSchema = await runStepEvidence([{ type: 'schema', file: 'd.json', schema: 'missing.json' }], { cwd: dir, outFile: join(dir, 'o.md') });
    assert.equal(noSchema.results[0].fault, 'check');
    assert.equal(noSchema.checkFault, true);
    const noData = await runStepEvidence([{ type: 'schema', file: 'absent.json', schema: 'd.json' }], { cwd: dir, outFile: join(dir, 'o.md') });
    assert.equal(noData.results[0].fault, undefined);
    assert.equal(noData.checkFault, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  for (const path of PROGRAM_REFERENCES) {
    const section = evidenceSection(path);
    for (const phrase of ['`exit <n>`', '`timed out after <n>s`', '`killed by <SIGNAL>`', '`could not start: <message>`', '`changed the deliverable: <paths>`', '`not run: an earlier item changed the deliverable`', '`stopped`', '`headMoved: true`', '`touched`', '`fault: "check"`', '`check could not run:`', '`file missing: out/x.json`']) {
      assert.ok(section.includes(phrase), `${path}: ${phrase}`);
    }
  }
});

test('the evidenceResults example in the result reference is a real runner result', async () => {
  const block = read('docs/reference/result.md').match(/```json\n(\{"type":"schema"[^\n]*\})\n```/)[1];
  const documented = JSON.parse(block);
  assert.deepEqual(evidenceResultsIssues([documented], 'evidenceResults'), []);
  const dir = mkdtempSync(join(tmpdir(), 'bullswarm-docs-result-'));
  try {
    mkdirSync(join(dir, 'out'));
    mkdirSync(join(dir, 'schemas'));
    writeFileSync(join(dir, 'out/records.json'), '[{"date":20260901}]\n');
    writeFileSync(join(dir, 'schemas/record.json'), JSON.stringify({ type: 'array', items: { type: 'object', properties: { date: { type: 'string' } } } }));
    const { results } = await runStepEvidence([{ type: 'schema', file: 'out/records.json', schema: 'schemas/record.json' }], {
      cwd: dir, outFile: join(dir, 'o.md'), logFileFor: (k) => join(dir, `evidence-records-attempt-1-${k}.log`),
    });
    const real = { ...results[0], log: `<runDir>/${results[0].log.split('/').pop()}` };
    assert.deepEqual({ ...documented, durationMs: 0 }, { ...real, durationMs: 0 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The newest changelog section with entries: `## Unreleased` while it has
// some, else the release it was just dated into, so a release commit (which
// leaves `## Unreleased` empty) still checks the text that ships.
function latestChangelogSection(text) {
  const sections = text.split(/\n(?=## )/).filter((part) => part.startsWith('## '));
  return sections.find((part) => /^- /m.test(part)) ?? '';
}

test('the changelog describes what ships, without internal stage names', () => {
  const latest = latestChangelogSection(read('CHANGELOG.md'));
  assert.ok(/^- /m.test(latest), 'the newest changelog section is read');
  assert.doesNotMatch(latest, /\bstage[ -]?[0-9]\b/i);
});

test('the e2e gate advice names the 600-second cap', () => {
  assert.equal(EVIDENCE_MAX_TIMEOUT_SEC, 600);
  assert.throws(() => validate([{ ...step, id: 'gate', role: 'check', affects: [], evidence: [{ type: 'command', cmd: 'npm run e2e', timeoutSec: 601 }] }]), /timeoutSec must be an integer from 1 to 600/);
  for (const path of [...PROGRAM_REFERENCES, 'skill/references/program.md']) assert.ok(evidenceSection(path).includes('A suite that runs longer than 600 seconds cannot be one item'), path);
});

test("program.md's Reviewer effort bullet names the analyze lane's real default effort", () => {
  const bullet = read('skill/references/program.md').match(/^- \*\*Reviewer effort\*\*:[\s\S]*?(?=^- \*\*|\n\n)/m)?.[0];
  assert.ok(bullet, 'the "**Reviewer effort**" bullet is in program.md');
  const claimed = bullet.replace(/\s+/g, ' ').match(/default `effort` \(`(\w+)`\s+for the analyze lane\)/)?.[1];
  assert.equal(claimed, 'medium');
  assert.equal(DEFAULT_EFFORT_BY_LANE.analyze, claimed, 'the doc default is the analyze lane default in the validator');
});

test('every JSON example with evidence in the docs validates on a program step', () => {
  // v2 examples; the skill's v3 examples are validated in workflow-v3-docs.test.js.
  const docs = ['docs/reference/program.md', 'docs/guide/workflows.md', 'docs/design/redesign-mechanics-principles-options.md'];
  let checked = 0;
  for (const path of docs) {
    for (const [, body] of read(path).matchAll(/```json\n([\s\S]*?)```/g)) {
      const value = JSON.parse(body);
      // v3 programs in the public docs are validated in workflow-v3-docs.test.js.
      if (value.schemaVersion === 'bullswarm.workflow.program.v3') continue;
      const steps = value.schemaVersion ? value.actions : [value];
      for (const example of steps.filter((item) => item.evidence)) {
        const writer = { ...step, id: 'w', role: 'produce', ownedFiles: ['out/records.json', 'tests/probe.test.js'], deliverable: { type: 'data', paths: ['out/records.json'] }, evidence: example.evidence };
        assert.deepEqual(validate([writer]).actions[0].evidence, example.evidence, `${path}: ${JSON.stringify(example.evidence)}`);
        checked += 1;
      }
    }
  }
  assert.equal(checked, 3, 'two evidence steps in the program example, and the design doc fragment');
});

test('the docs carry the fix round: no-record JSONL, $ref targets, on-disk schema messages, act-step stops, restored by-products, the check heartbeat', () => {
  // Each documented string is one the code really prints.
  const source = (path) => read(path);
  assert.match(source('src/workflow/schema-check.js'), /why: 'no records'/);
  assert.match(source('src/workflow/v2-planner.js'), /schema is not a supported schema \(/);
  assert.match(source('src/workflow/v2-planner.js'), /schema is git-ignored \("\$\{item\.schema\}"\); the isolated copy will not contain it, so the check could not run/);
  assert.match(source('src/workflow/v2-dispatch.js'), /check by-product not restored: /);
  assert.match(source('src/lib/stale.js'), /no check heartbeat for /);
  assert.match(source('src/workflow/v2-outcome.js'), /evidenceNotRun: true/);
  for (const path of PROGRAM_REFERENCES) {
    const section = evidenceSection(path);
    for (const phrase of [
      'every `$ref` target is checked as a schema',
      'a JSONL file with no records fails with `no records`',
      'put `--` before a path that starts with `-`',
      '`…schema is not a supported schema ("P"): <reason>`',
      '`…schema is git-ignored ("P"); the isolated copy will not contain it, so the check could not run`',
      'An `act` step is the exception',
      'a `step restart` during its checks is refused',
      '`check by-product not restored: <paths>`',
    ]) assert.ok(section.includes(phrase), `${path}: ${phrase}`);
  }
  for (const path of ['skill/references/recovery.md', 'docs/guide/observing.md']) {
    assert.ok(flat(path).includes("While Bullswarm runs a step's declared checks, only quiet counts, read from the checks' heartbeat"), path);
    assert.ok(flat(path).includes('no check heartbeat for <N>m'), path);
  }
  assert.ok(flat('docs/reference/result.md').includes('adds `evidenceNotRun: true`'));
  assert.ok(flat('docs/guide/concepts.md').includes('`review pending` while a review step still covers them'), 'concepts: labels as stepProof computes them (F27)');
  assert.ok(flat('skill/SKILL.md').includes("quote the run's proof line as printed"), 'Run E: the caller quotes the proof line');
});

// Stage-3 fix round (F31, F33-F38): every option the skill tells a caller to
// choose is printed by the code with those words, in the order a caller meets
// them: the needs-you block, a usage limit's block, the end-of-run handback,
// and the accept that is a choice, never proof.

// A skill section: from its heading to the next heading of the same depth.
function section(path, heading) {
  const text = read(path);
  const start = text.indexOf(`\n${heading}\n`);
  assert.ok(start >= 0, `${path}: ${heading}`);
  const depth = heading.match(/^#+/)[0];
  const after = text.slice(start + heading.length + 2);
  const end = after.search(new RegExp(`\\n${depth} `));
  return (end < 0 ? after : after.slice(0, end)).replace(/\s+/g, ' ');
}

// The `your call:` lines of a needs-you block as [label, command] pairs.
function blockOptions(lines) {
  const from = lines.indexOf('  your call:');
  return lines.slice(from + 1).filter((line) => /^ {4}\S/.test(line) || /^ {6}then/.test(line))
    .map((line) => [line.slice(4, 21).trim(), line.slice(21)]);
}

// The skill documents v3 runs since 0.37.0; the guide keeps the v2 block.
const V3_PROGRAM = 'bullswarm.workflow.program.v3';
function needsYouState(candidates, { v3 = false } = {}) {
  return {
    runId: 'wf-docs', shortId: '<shortId>',
    program: { ...(v3 ? { schemaVersion: V3_PROGRAM } : {}), actions: [{ id: '<step>', kind: 'implement', dependsOn: [] }] },
    actions: [{ id: '<step>', status: 'failed' }],
    attempts: [{
      id: 'a1', actionId: '<step>', ordinal: 1, pool: '<pool>', model: 'model-a', routeCandidates: candidates,
      startedAt: '2026-09-24T01:00:00.000Z', finishedAt: '2026-09-24T01:05:00.000Z', outputFile: '<path>',
    }],
  };
}

test('the skill names the needs-you options renderNeedsYou prints, with the commands it prints', () => {
  const skill = section('skill/references/recovery.md', '## When a step needs you');
  const event = { type: 'action.finished', committedAt: '2026-09-24T01:06:00.000Z', payload: { actionId: '<step>', status: 'failed', failureKind: 'process', why: 'exit 1' } };
  const render = (candidates) => {
    const facts = needsYouFacts(needsYouState(candidates, { v3: true }), event, { features: STAGE3_RUN_FEATURES });
    return blockOptions(renderNeedsYou(facts, { next: 'bullswarm workflow watch <shortId> --until trouble' }));
  };
  const elsewhere = render(['<pool>', 'pool-b']);
  const here = render(['<pool>']);
  assert.deepEqual(elsewhere.map(([label]) => label), ['rerun elsewhere', 'add steps', 'then wait', 'take over', 'accept anyway']);
  assert.equal(here[0][0], 'retry here');
  for (const [label, command] of [...elsewhere, here[0]]) {
    if (label !== 'then wait') assert.ok(skill.includes(`\`${label}\``), `the skill names the printed option \`${label}\``);
    if (label === 'take over') continue; // the path is the run's own output file
    assert.ok(skill.includes(`\`${command}\``), `the skill gives the printed command for ${label}: ${command}`);
  }
  assert.ok(skill.includes('`then wait`'));
  // A v3 block never offers to edit the step; a v2 block still does.
  assert.ok(!skill.includes('change the step'));
  const v2 = blockOptions(renderNeedsYou(needsYouFacts(needsYouState(['<pool>', 'pool-b']), event, { features: STAGE3_RUN_FEATURES })));
  assert.deepEqual(v2.map(([label]) => label), ['rerun elsewhere', 'change the step', 'then edit it', 'take over', 'accept anyway']);
  // The review variant's extra check (v2) is named as printed in the operations reference.
  assert.ok(flat('skill/references/recovery.md').includes('`also judged by'));
  assert.match(read('src/workflow/needs-you.js'), /`    also judged by \$\{other\.step\}:`/);
});

test('the workflows guide shows the needs-you block exactly as renderNeedsYou prints it', () => {
  const guide = read('docs/guide/workflows.md');
  const example = guide.slice(guide.indexOf('## The failure rule and needs-you block')).match(/```text\n([\s\S]*?)\n```/)[1];
  const facts = {
    variant: 'step', token: '<id>', actionId: 'variants', label: 'command evidence failed', retries: 1, notRetried: null,
    evidence: [{ type: 'command', cmd: 'node check-assets.mjs out/', exit: 1, why: 'exit 1', tail: 'banner-b.png has the wrong dimensions' }],
    attempts: [
      { pool: 'pool-a', model: 'image model', durationSec: 660, files: 3 },
      { pool: 'pool-a', model: 'image model', durationSec: 420, files: 3, retryOf: 'same-pool' },
    ],
    stillRunning: ['copy'], waitingOnThis: ['pick'],
    options: {
      rerunElsewhere: 'bullswarm workflow step rerun <id> variants --avoid pool-a',
      addSteps: 'bullswarm workflow add <id> --steps part.json, then bullswarm workflow wait <id> <added ids>',
      takeOver: 'output: <absolute output path>',
      acceptAnyway: 'bullswarm workflow step accept <id> variants --reason "…"',
    },
  };
  assert.equal(example, renderNeedsYou(facts, { next: 'bullswarm workflow watch <id> --until trouble --after <sequence> --since <iso>' }).join('\n'));
});

// A marked run's step that a usage limit (or no free pool) sent back to the
// caller, with placeholder names: the facts needsYouFacts builds from the
// step's finish event. `attempts: false` is a step no pool could take.
const BACK_AT = '2026-09-25T14:00:00.000Z';
function limitFacts({ stepId = '<step>', token = '<shortId>', failureKind = 'quota', why = '<the provider\'s limit notice>', attempts = true, v3 = false } = {}) {
  const state = {
    runId: 'wf-docs', shortId: token,
    program: { ...(v3 ? { schemaVersion: V3_PROGRAM } : {}), actions: [{ id: stepId, kind: 'implement', dependsOn: [] }] },
    actions: [{ id: stepId, status: 'failed' }],
    attempts: attempts ? [{
      id: 'a1', actionId: stepId, ordinal: 1, pool: 'pool-a', model: 'model-a', routeCandidates: ['pool-a', 'pool-b'],
      status: 'failed', failureKind, changedFileCount: 0, outputFile: '<absolute output path>',
      startedAt: '2026-09-25T09:00:00.000Z', finishedAt: '2026-09-25T09:04:00.000Z',
    }] : [],
  };
  const event = {
    type: 'action.finished', committedAt: '2026-09-25T09:05:00.000Z',
    payload: { actionId: stepId, status: 'failed', failureKind, why, retryAfter: BACK_AT },
  };
  return needsYouFacts(state, event, { token, features: STAGE3_RUN_FEATURES });
}

// The same sentence in every page that explains the transient backoff.
const THROTTLE_SENTENCE = 'backs off on the same pool at most twice (20-30 s, then 60-90 s with random jitter, or the wait it names when that is at most 2 minutes), then comes back to you';

test('the skill says a usage limit or no free pool comes back to you, with the back-at time and the options the block prints', () => {
  const skill = section('skill/references/recovery.md', '## A usage limit or no free pool');
  const whole = skillWide();
  // A usage limit: straight back to the caller, not retried, with its return time.
  const lines = renderNeedsYou(limitFacts({ v3: true }), { next: 'bullswarm workflow watch <shortId> --until trouble' });
  assert.match(lines[0], / <step> needs you · out of quota · not retried$/);
  assert.ok(whole.includes('`✗ <step> needs you · out of quota …`'));
  assert.ok(skill.includes('The step comes straight back to you'));
  assert.ok(skill.includes('Nothing moves to another pool or retries by itself, and the rest of the run keeps going. The one wait: in a workflow, a step whose pool named a reset within 3 hours waits for it and runs again, at most 3 times'));
  assert.ok(lines.includes(`  back at   ${BACK_AT}`));
  assert.ok(skill.includes('`back at <time>`'));
  // Every option the block prints is named, and the new ones give the printed command.
  const options = new Map(blockOptions(lines));
  assert.deepEqual([...options.keys()], ['rerun elsewhere', 'wait for it', 'add steps', 'then wait', 'take over', 'accept anyway']);
  for (const label of ['rerun elsewhere', 'wait for it', 'accept anyway', 'add steps', 'take over']) {
    assert.ok(skill.includes(`\`${label}\``), `the section names \`${label}\``);
  }
  const placeholders = (command) => command.replace(BACK_AT, '<time>').replace('--avoid pool-a', '--avoid <pool>');
  for (const label of ['rerun elsewhere', 'wait for it', 'accept anyway']) {
    assert.ok(skill.includes(`\`${placeholders(options.get(label))}\``), `the section gives ${label}: ${options.get(label)}`);
  }
  for (const label of ['add steps', 'then wait']) assert.ok(whole.includes(`\`${options.get(label)}\``), label);
  assert.ok(skill.includes('`bullswarm workflow cancel <shortId>`'));
  // The machine form carries the same time and command.
  const json = needsYouJson(limitFacts());
  assert.equal(json.backAt, BACK_AT);
  assert.equal(json.options.waitForIt, `after ${BACK_AT}: bullswarm workflow step rerun <shortId> <step>`);
  // No pool free: the why names each pool's reason, as the dispatcher words it
  // (the no-pool wording lives in no-pool-why.js, shared with --dry-run).
  const dispatch = `${read('src/workflow/v2-dispatch.js')}\n${read('src/workflow/no-pool-why.js')}`;
  for (const words of ["'no pool with quota to spare'", "'no pool free'", '· no retry: ']) {
    assert.ok(dispatch.includes(words), `the dispatcher writes ${words}`);
  }
  // No pool is paused or benched any more, so no reason says so.
  for (const words of ['paused for quota', "'benched'"]) assert.ok(!dispatch.includes(words), `the dispatcher no longer writes ${words}`);
  assert.ok(skill.includes('`· no retry: <pool> <reason>; …`'));
  assert.ok(skill.includes('`no pool with quota to spare: <pool> at its 5-hour limit until <time>; …`'));
  assert.ok(skill.includes('`no pool free: …`'));
  const noPool = renderNeedsYou(limitFacts({ attempts: false, why: `no pool with quota to spare: pool-a at its 5-hour limit until ${BACK_AT}` }));
  assert.match(noPool[0], / <step> needs you · out of quota · not retried$/);
  assert.ok(noPool.includes(`  back at   ${BACK_AT}`));
  const notFree = renderNeedsYou(limitFacts({ attempts: false, failureKind: 'unavailable', why: 'no pool free: pool-a already failed on this step' }));
  assert.match(notFree[0], / <step> needs you · no eligible pool · not retried$/);
  assert.ok(skill.includes('the header then reads `no eligible pool`'));
  // A transient rate limit is not a usage limit: two bounded backoffs, then the caller.
  assert.deepEqual(THROTTLE_BACKOFF_MS, [20_000, 60_000]);
  // A marked run sits out a named wait of at most 2 minutes; the 15-minute cap
  // is the one runs started earlier keep.
  assert.equal(dispatchModule.MARKED_THROTTLE_MAX_WAIT_MS, 2 * 60_000);
  assert.equal(THROTTLE_MAX_WAIT_MS, 15 * 60_000);
  assert.ok(skill.includes(`It ${THROTTLE_SENTENCE}`));
  // There is no pausing switch to name any more.
  assert.ok(!skill.includes('pausing'));
  assert.ok(skill.includes('even when the notice names no reset'));
  assert.ok(skill.includes('One that names a longer wait comes back to you at once, with `back at` at the end of that wait.'));
  // A backoff whose pool is out comes back at once, with that pool's own return.
  const backoffLost = 'One whose pool is no longer free for the backoff (at its 5-hour, weekly or monthly limit, or nearly spent in the meantime) comes back to you at once too: as `out of quota` when that pool is out on a usage limit, with `back at` its return when that is known.';
  // A process failure retries by itself, on the same pool when it is the only
  // one (except after a sign-in failure): the pages never say it always moves.
  const processRetry = 'A sign-in failure, a provider error or a worker that died at start still gets the step\'s one automatic retry by itself, on another free pool when there is one.';
  for (const [path, text] of [['skill/references/recovery.md', skill], ['docs/guide/workflows.md', flat('docs/guide/workflows.md')]]) {
    assert.ok(text.includes(backoffLost), path);
    assert.ok(text.includes(processRetry), path);
    assert.ok(!text.includes('still moves to another free pool by itself'), path);
  }
});

test('the workflows guide shows a usage limit\'s block exactly as renderNeedsYou prints it, and names every choice', () => {
  const guide = read('docs/guide/workflows.md');
  const from = guide.indexOf('A usage limit ends the step');
  assert.ok(from > guide.indexOf('## The failure rule and needs-you block'), 'the usage-limit paragraph is in the failure-rule section');
  const example = guide.slice(from).match(/```text\n([\s\S]*?)\n```/)[1];
  const facts = limitFacts({ stepId: 'build', token: '<id>', v3: true });
  assert.equal(example, renderNeedsYou(facts, { next: 'bullswarm workflow watch <id> --until trouble --after <sequence> --since <iso>' }).join('\n'));
  const text = flat('docs/guide/workflows.md');
  assert.ok(text.includes('`bullswarm workflow step rerun <id> <step> --avoid <pool>`'));
  assert.ok(text.includes('nothing reruns it for you'));
  assert.ok(text.includes('`bullswarm workflow cancel <id>`'));
  assert.ok(text.includes(`It ${THROTTLE_SENTENCE}`));
  assert.ok(flat('skill/references/recovery.md').includes(`It ${THROTTLE_SENTENCE}`));
  // back at: the earliest known return; a pool with none is skipped.
  assert.ok(text.includes('`back at` is then the earliest known return among those pools; a pool whose return is unknown is skipped.'));
  assert.ok(text.includes('A limit notice that names no reset ends the step too; its block then prints `back at` only when every pool that can run the step is out and one of them has a known return.'));
  // A rerun leaves a pool only after a sign-in, provider or died-at-start
  // failure; a usage limit is routed as usual.
  assert.ok(text.includes('Pool-caused failures are a sign-in failure, a provider error, or a worker that exited with an error before it answered or changed a file.'));
  assert.ok(text.includes('A usage limit is not one of these: a rerun after one is routed as usual'));
  const attempt = (failureKind) => ({ pool: 'pool-a', status: 'failed', failureKind });
  assert.equal(poolCausedFailure(attempt('quota')), false);
  assert.equal(poolCausedFailure(attempt('throttle')), false);
  for (const kind of ['auth', 'provider', 'process']) assert.equal(poolCausedFailure(attempt(kind)), true, kind);
});

test('the watch pages give the usage-limit line and the needs-you JSONL fields the code prints', async () => {
  const quotaLine = (fields) => renderWatchEvent({ type: 'attempt.quota', actionId: '<step>', pool: '<pool>', willRetry: false, failureRule: true, ...fields });
  // No pool is paused, so the line names no pause: `back at` when the watch
  // knows when the pool is back (a time the why names, or one the event
  // carries), else nothing between the pool and the tail.
  assert.match(quotaLine({ until: BACK_AT }), / <step> usage limit on <pool> · back at \S+ · back to you$/);
  assert.match(quotaLine({ until: null, backAt: BACK_AT }), new RegExp(` <step> usage limit on <pool> · back at ${BACK_AT} · back to you$`));
  assert.match(quotaLine({ until: null }), / <step> usage limit on <pool> · back to you$/);
  for (const until of [BACK_AT, null]) assert.ok(!/paused/.test(quotaLine({ until })), 'the line names no pause');
  // A real marked run whose step hit a usage limit with its return time
  // known: the attempt's event carries no return time, so the line names
  // none, and the needs-you block after it carries `back at`.
  const run = await limitStopRun();
  const stepEvents = run.events.filter((event) => event.payload?.actionId === 'write-report');
  const attemptFinished = stepEvents.find((event) => event.type === 'attempt.finished');
  assert.equal(Object.hasOwn(attemptFinished.payload, 'retryAfter'), false, 'attempt events carry no retryAfter');
  const [limitNotable] = notableWatchEvents({ events: [attemptFinished], state: run.state, features: STAGE3_RUN_FEATURES }).notable;
  assert.equal(renderWatchEvent(limitNotable).replace(/^\S+ /, '⚠ '), '⚠ write-report usage limit on pool-a · back to you');
  const stepFinished = stepEvents.find((event) => event.type === 'action.finished');
  assert.equal(stepFinished.payload.retryAfter, BACK_AT);
  assert.ok(renderNeedsYou(needsYouFacts(run.state, stepFinished, { token: '<id>', features: STAGE3_RUN_FEATURES })).includes(`  back at   ${BACK_AT}`));
  assert.ok(flat('skill/references/recovery.md').includes('After a usage limit a full watch prints `⚠ <step> usage limit on <pool> · back to you` (the attempt carries no return time, so the line names none; it ends `waiting for the reset` instead when a reset wait follows in the same read), then the needs-you block, which carries the return time as `back at <time>` when it is known.'));
  assert.ok(flat('docs/guide/observing.md').includes('The attempt\'s event carries no return time, so the line reads `⚠ <actionId> usage limit on <pool> · back to you`; the needs-you block that follows carries the time instead, as its `back at <time>` line, when it is known.'));
  assert.ok(helpText(['workflow', 'watch']).replace(/\s+/g, ' ').includes('an `⚠ ... usage limit on <pool>` line, with `back at <time>` in it when the watch knows when the pool is back. In a run started by this version it ends `back to you` and a needs-you block follows: nothing moves the step, and the block carries `back at <time>` and a `wait for it` rerun when the reset is known. When the pool named a reset within 3 hours the line ends `waiting for the reset` instead, and the step waits for it and runs again, at most 3 times (`<step> waiting for its pool\'s usage reset · runs again at <time>`).'));
  for (const text of [flat('skill/references/operations.md'), flat('skill/references/recovery.md'), flat('docs/guide/observing.md'), helpText(['workflow', 'watch'])]) {
    assert.ok(!text.includes('not paused') && !text.includes('pause deadline'), 'no page names a pause on the usage-limit line');
  }
  // A saved stage-3 attempt that promised a retry.
  assert.match(renderWatchEvent({ type: 'attempt.quota', actionId: '<step>', pool: '<pool>', until: null, willRetry: true, failureRule: true }), / · no retry spent$/);
  assert.ok(flat('skill/references/recovery.md').includes('`backAt` and `options.waitForIt`'));
  const observing = flat('docs/guide/observing.md');
  assert.ok(observing.includes('the line ends `back to you`'));
  assert.ok(observing.includes('reads `no retry spent`'));
  assert.ok(observing.includes('`waitForIt` (`after <time>: step rerun <id> <step>`)'));
  assert.ok(observing.includes('carries `backAt`'));
});

test('the pages give the try line a rate-limit backoff prints, and back at only in runs started by this version', () => {
  const stepId = '<step>';
  const tries = (secondPool) => ({
    runId: 'wf-docs', shortId: '<shortId>',
    program: { actions: [{ id: stepId, kind: 'implement', dependsOn: [] }] },
    actions: [{ id: stepId, status: 'failed' }],
    attempts: [
      { id: 'a1', actionId: stepId, ordinal: 1, pool: 'pool-a', model: 'model-a', status: 'failed', failureKind: 'throttle', changedFileCount: 0, startedAt: '2026-09-25T09:00:00.000Z', finishedAt: '2026-09-25T09:01:00.000Z' },
      { id: 'a2', actionId: stepId, ordinal: 2, pool: secondPool, model: 'model-a', status: 'failed', failureKind: 'throttle', changedFileCount: 0, retryOf: { how: 'wait' }, startedAt: '2026-09-25T09:01:20.000Z', finishedAt: '2026-09-25T09:02:00.000Z' },
    ],
  });
  const event = { type: 'action.finished', committedAt: '2026-09-25T09:03:00.000Z', payload: { actionId: stepId, status: 'failed', failureKind: 'throttle', why: '<the provider\'s rate-limit notice>', retryAfter: BACK_AT } };
  const marked = needsYouFacts(tries('pool-a'), event, { token: '<shortId>', features: STAGE3_RUN_FEATURES });
  const lines = renderNeedsYou(marked);
  assert.match(lines[0], / <step> needs you · rate limited/);
  assert.match(lines.find((line) => line.startsWith('  try 2 ')), / · after a rate-limit backoff$/);
  // A rate limit that named a longer wait carries its return: back at, in a marked run only.
  assert.ok(lines.includes(`  back at   ${BACK_AT}`));
  assert.equal(needsYouJson(marked).options.waitForIt, `after ${BACK_AT}: bullswarm workflow step rerun <shortId> <step>`);
  const earlier = needsYouFacts(tries('pool-a'), event, { token: '<shortId>', features: {} });
  assert.equal(earlier.backAt, undefined);
  assert.ok(!renderNeedsYou(earlier).some((line) => line.startsWith('  back at') || line.includes('wait for it')));
  // A saved stage-3 run's move after a usage limit keeps its own words.
  assert.match(renderNeedsYou(needsYouFacts(tries('pool-b'), event, { token: '<shortId>', features: STAGE3_RUN_FEATURES })).find((line) => line.startsWith('  try 2 ')), / · moved after a usage limit$/);
  for (const path of ['skill/references/recovery.md', 'docs/guide/workflows.md', 'docs/guide/observing.md']) {
    assert.ok(flat(path).includes('`· after a rate-limit backoff`'), path);
  }
  // A backoff is never the step's retry: the header counts the backoffs.
  assert.match(lines[0], / <step> needs you · rate limited · backed off once$/);
  const twice = { ...tries('pool-a') };
  twice.attempts = [...twice.attempts, { ...twice.attempts[1], id: 'a3', ordinal: 3 }];
  assert.match(renderNeedsYou(needsYouFacts(twice, event, { token: '<shortId>', features: STAGE3_RUN_FEATURES }))[0], / <step> needs you · rate limited · backed off twice$/);
  assert.ok(flat('skill/references/recovery.md').includes('(`✗ <step> needs you · rate limited · backed off twice`)'));
  assert.ok(flat('docs/guide/workflows.md').includes('Its header reads `rate limited · backed off twice` (`once` after one backoff; a backoff is never counted as the retry)'));
  assert.ok(flat('skill/references/recovery.md').includes('the block\'s header counts the backoffs (`backed off twice`)'));
  assert.ok(flat('skill/references/recovery.md').includes('When a return time is known, for this or any other failure, the block prints `back at <time>`'));
  assert.ok(flat('skill/references/recovery.md').includes('Runs started earlier print no `back at`.'));
});

test('workflow capabilities states the failure rule the docs give', { timeout: 60_000 }, () => {
  const home = mkdtempSync(join(tmpdir(), 'bullswarm-docs-caps-'));
  try {
    const cli = fileURLToPath(new URL('../bin/bullswarm.js', import.meta.url));
    const run = spawnSync(process.execPath, [cli, 'workflow', 'capabilities'], {
      encoding: 'utf8', timeout: 60_000, env: { ...process.env, BULLSWARM_HOME: home, BULLSWARM_DEPTH: '0' },
    });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const rule = JSON.parse(run.stdout).routing.failureRule;
    // 0.38.0 removed the dispatched planner and the preflight scout, and with
    // them the rule's planner-and-scout entry and the dispatched planner mode.
    assert.deepEqual(Object.keys(rule), ['retriesPerStep', 'processFailure', 'gateFailure', 'quota', 'throttle', 'noFreePool', 'then', 'savedRuns']);
    assert.deepEqual(Object.keys(JSON.parse(run.stdout).engines.autonomousV2.plannerModes), ['caller']);
    // The guides say the same: a draining pool is never fed, not even last.
    assert.ok(flat('docs/guide/workflows.md').includes('The dispatched planner and the preflight scout are never given such a pool either; only a pool you pinned is exempt (`--orchestrator <pool> --orchestrator-strict` for the planner, `--worker-pool` for the scout).'));
    assert.ok(flat('docs/guide/routing.md').includes('In a workflow started by this version a `draining` pool does not go last: it is never given a step, the dispatched planner or the preflight scout, even as the only pool left, unless you pinned it.'));
    assert.match(rule.quota, /ends the step and goes to the caller at once, never moved or retried; retryAfter is the reset when it is known, else the earliest known return when no capable pool is free; the one exception: a workflow step whose pool named a reset within 3 hours \(BULLSWARM_RESET_WAIT_MAX_SEC\) waits for it plus a minute and runs again, at most 3 times, never an act step whose worker started and never bullswarm run$/);
    assert.ok(!Object.values(rule).some((text) => /paus|bench/.test(String(text))), 'the failure rule names no pause or bench');
    assert.match(rule.quota, /with or without a reset, or a full meter/);
    assert.match(rule.throttle, /backs off on the same pool at most twice without spending the retry \(20-30 s, then 60-90 s with random jitter, or a named wait of at most 2 minutes\), then goes to the caller/);
    assert.match(rule.throttle, /a longer named wait goes to the caller at once, with retryAfter at its end; a backoff whose pool is no longer free goes to the caller at once, as quota when that pool is out on a usage limit, with retryAfter its known return$/);
    assert.match(rule.noFreePool, /the step goes to the caller, as quota when every reason is a usage limit, else unavailable; why names each pool and its reason; retryAfter is the earliest known return; /);
    // A promised retry keeps its own kind (the dispatcher's no-retry tail).
    assert.match(rule.noFreePool, /a promised retry that finds no free pool keeps the last failure's kind and its why ends "· no retry: <pool> <reason>; …"$/);
    assert.equal(rule.savedRuns, 'keep their original retry and review rules');
    for (const [key, text] of Object.entries(rule)) {
      assert.ok(!/wait for a known return time|move without spending the retry/.test(String(text)), key);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('no skill page, guide, reference or help text describes a step that waits for a pool', () => {
  const stale = [
    'waiting for quota', 'waiting for a pool', 'quota wait', 'wait for a known return time', 'waits for a known return time',
    'makes the step wait', 'already waiting', 'more than 30 min', 'starts again by itself', 'Quota moves to another eligible pool',
    'move to another eligible pool without spending the retry', 'never fails for quota', 'waits for one to come back',
    'the step becomes `waiting`', 'including `waiting`', 'waits on a paused pool', 'waited on a pool', 'up to 15 minutes',
    'printed only when each of them has a known return time', 'when every one is known', 'resuming before then fails it again at once',
    'while a return time is known', 'moves the step by itself',
  ];
  const pages = [
    ...SKILL_FILES, 'docs/reference/program.md',
    'docs/guide/workflows.md', 'docs/guide/observing.md', 'docs/guide/routing.md', 'docs/reference/cli.md',
    'docs/reference/result.md', 'AGENTS.md',
  ];
  for (const path of pages) {
    const text = flat(path);
    for (const phrase of stale) assert.ok(!text.includes(phrase), `${path}: ${phrase}`);
  }
  const changelog = latestChangelogSection(read('CHANGELOG.md')).replace(/\s+/g, ' ');
  assert.ok(changelog.includes(' - '), 'the newest changelog section is read');
  for (const phrase of stale) assert.ok(!changelog.includes(phrase), `CHANGELOG newest section: ${phrase}`);
  // The contract a planner reads, and the resume note, say the same.
  const contract = v2PlannerContractRules({ executionMode: 'program', plannerMode: 'caller' }).join(' ');
  for (const phrase of [...stale, 'A pool out of quota makes the step wait']) assert.ok(!contract.includes(phrase), `planner contract: ${phrase}`);
  for (const file of readdirSync(fileURLToPath(new URL('../src/workflow/', import.meta.url))).filter((name) => /^cli.*\.js$/.test(name))) {
    assert.ok(!read(`src/workflow/${file}`).includes('waited on a pool'), file);
  }
  const watch = helpText(['workflow', 'watch']);
  for (const phrase of stale) assert.ok(!watch.includes(phrase), `workflow watch --help: ${phrase}`);
  assert.ok(watch.includes('it ends `back to you` and a needs-you block follows'));
});

test('the pages give the limit rules the code applies: the last-mile reason, any spent window, a sign-in failure with nothing paused', async () => {
  const { BURST_BLOCK_PCT, windowSpent } = await import('../src/meters/framework.js');
  const pages = [
    ...SKILL_FILES, 'docs/reference/program.md',
    'docs/guide/workflows.md', 'docs/guide/observing.md', 'docs/guide/routing.md', 'docs/guide/concepts.md',
    'docs/reference/cli.md', 'docs/reference/result.md', 'docs/reference/configuration.md', 'AGENTS.md',
  ];
  // The router's last-mile reason, as pickPool prints it, promises no retry.
  const near = { name: 'claude-code:acme', costRank: 2, lanes: ['analyze', 'build', 'chore'], pace: -5, fiveHourUsedPct: 88.1 };
  const { why } = pickPool('build', [near], { now: 1_000_000_000_000 });
  const clause = why.split(' · ').find((part) => part.startsWith('last mile: '));
  assert.equal(clause, 'last mile: claude-code:acme 88.1% of 5h, a limit mid-attempt goes back to the caller');
  assert.ok(flat('docs/guide/routing.md').includes(`\`${clause}\``));
  const generic = clause.replace('claude-code:acme', '<pool>');
  assert.ok(flat('skill/references/operations.md').includes(`\`${generic}\``));
  assert.ok(flat('CHANGELOG.md').includes(`\`${generic}\``));
  for (const path of pages) {
    for (const phrase of ['handoff covers the wall', 'handoff retry covers', 'deterministic retry if the wall', 'limit notices are retried']) {
      assert.ok(!flat(path).includes(phrase), `${path}: ${phrase}`);
    }
  }
  // A window at its limit (5-hour at 99%, weekly or monthly at 100%) keeps its
  // pool out until the reset, and the
  // held list names that window.
  assert.equal(BURST_BLOCK_PCT, 100);
  const resetsAt = '2026-09-28T00:00:00.000Z';
  assert.deepEqual(windowSpent({ meterSnapshot: { seven_day: { utilization: 100, resets_at: resetsAt } } }, Date.parse('2026-09-25T00:00:00Z')), { window: 'weekly', resetsAt });
  assert.equal(windowSpent({ meterSnapshot: { seven_day: { utilization: 100, resets_at: resetsAt } } }, Date.parse('2026-09-29T00:00:00Z')), null);
  assert.equal(windowSpent({ meterSnapshot: { monthly: { utilization: 100, resets_at: resetsAt } } }, Date.parse('2026-09-25T00:00:00Z')).window, 'monthly');
  assert.ok(read('src/workflow/no-pool-why.js').includes('`at its ${spent.window} limit`'));
  assert.ok(read('src/workflow/v2-dispatch.js').includes('spentWindowPart(pool, endAt)'));
  for (const path of ['skill/references/recovery.md', 'docs/guide/workflows.md', 'docs/guide/routing.md']) {
    assert.ok(flat(path).includes('at its weekly limit until <time>'), `${path}: weekly limit`);
  }
  assert.ok(flat('CHANGELOG.md').includes('`<pool> at its weekly limit until <time>` (or `monthly`)'));
  const concepts = flat('docs/guide/concepts.md');
  assert.ok(concepts.includes('at 99% or more (`FIVE_HOUR_WALL_PCT`) the pool is not dispatched at all'));
  assert.ok(concepts.includes('A 5-hour reading at 99% or more, or a weekly or monthly reading at 100%, keeps the pool out of every pick until that window resets.'));
  // PR #72 moved the 5-hour wall to 99%: no page an agent or reader routes by
  // still says a 5-hour window gates at 100% (blind review 9ba2wi).
  const routedBy = ['docs/guide/routing.md', 'docs/guide/concepts.md', 'docs/guide/workflows.md', 'docs/guide/index.md',
    'docs/reference/cli.md', 'docs/reference/configuration.md', 'docs/reference/program.md', 'skill/references/recovery.md',
    'skill/references/operations.md', 'AGENTS.md', 'src/help.js'];
  for (const path of routedBy) {
    for (const stale of ['a window at 100% keeps', 'a window it shows at 100%', 'Any metered window at 100%']) {
      assert.ok(!flat(path).includes(stale), `${path}: ${stale}`);
    }
  }
  for (const [path, stale] of [
    ['docs/guide/routing.md', 'no metered window at 100%'],
    ['docs/guide/routing.md', 'A recorded reading at 100% (`BURST_BLOCK_PCT`) means the pool is at its limit until the window resets, and the same holds'],
    ['AGENTS.md', 'Any metered window at 100% (5h, weekly or monthly)'],
    ['skill/references/operations.md', 'A pool with any metered window at 100% (5-hour, weekly or monthly)'],
    ['src/meters/framework.js', 'a 100% reading blocks dispatch outright'],
    ['src/lib/route.js', 'the 5-hour, weekly or monthly window at 100% until its reset'],
  ]) assert.ok(!flat(path).includes(stale), `${path}: ${stale}`);
  assert.ok(!concepts.includes('90%'));
  // The meter read after a usage limit keeps the pool out only when it shows
  // a window at 100%: a fresh 97% reading leaves the pool eligible, so no page
  // promises that later steps never get the pool.
  assert.equal(windowSpent({ fiveHourUsedPct: 97, fiveHourResetsAt: resetsAt }, Date.parse('2026-09-25T00:00:00Z')), null);
  const reread = [...pages, 'skill/references/program.md', 'docs/reference/providers.md', 'CHANGELOG.md'];
  for (const path of reread) {
    for (const phrase of ['so later steps are not given', 'so later work is not given', 'Routing then keeps the pool out of later steps', 'routing keeps it out of later steps until']) {
      assert.ok(!flat(path).includes(phrase), `${path}: ${phrase}`);
    }
  }
  // Nothing pauses or benches a pool (owner decision, 2026-09-25): the switch,
  // pools resume and the bench are gone from the command tree, every help
  // text and every page. configuration.md names the old state keys only to
  // say they are ignored, and the CHANGELOG says what was removed.
  const paths = HELP_PATHS.map((path) => path.join(' '));
  for (const gone of ['strategy set-pausing', 'pools resume']) assert.ok(!paths.includes(gone), gone);
  const pauseWords = ['set-pausing', 'pools resume', 'automatic pausing', 'pausing switch', 'PAUSED', 'BENCHED', 'strikes=', 'soft bench', 'soft-bench', 'quarantine', 'Quarantine'];
  for (const path of HELP_PATHS) {
    const text = helpText(path);
    for (const phrase of pauseWords) assert.ok(!text.includes(phrase), `${path.join(' ') || '(root)'} --help: ${phrase}`);
    assert.ok(!/\bbenched\b/.test(text), `${path.join(' ') || '(root)'} --help names a benched pool`);
  }
  const noPausePages = [...pages.filter((path) => path !== 'docs/reference/configuration.md'), 'skill/references/program.md', 'docs/reference/providers.md', 'docs/guide/index.md', 'docs/guide/run.md', 'docs/guide/playbook.md', 'docs/integrations/claude-code.md'];
  for (const path of noPausePages) {
    const text = flat(path);
    for (const phrase of pauseWords) assert.ok(!text.includes(phrase), `${path}: ${phrase}`);
    assert.ok(!/\bbenched\b/.test(text), `${path} names a benched pool`);
  }
  const configuration = flat('docs/reference/configuration.md');
  assert.ok(configuration.includes('| `pools.<name>.quarantine`, `pools.<name>.bench` | left by 0.35.6 and earlier, which paused a pool after a usage limit or a sign-in failure; ignored now, because nothing pauses a pool any more.'));
  assert.ok(flat('CHANGELOG.md').includes('`bullswarm strategy set-pausing`, `bullswarm pools resume`, and the `PAUSED`, `BENCHED`, `strikes=` and `automatic pausing: off` lines in `bullswarm pools` are gone'));
  // A sign-in failure: the step's retry skips the dead credential's group,
  // for that step only; nothing is stored for the next step.
  assert.ok(flat('docs/guide/routing.md').includes('every pool in the same credential group (`credentialGroup` in the connector) is skipped for the rest of that step, so the retry never walks from one name to the next on the same dead credential. Nothing is stored: the next step routes as usual and can pick that pool again.'));
  for (const path of ['skill/references/recovery.md', 'docs/guide/workflows.md']) {
    assert.ok(flat(path).includes('After a sign-in failure that retry skips every pool that shares the credential; nothing is stored, so a later step can pick that pool again.'), path);
  }
  // A single run is a one-step workflow: its files are in the run's own folder.
  assert.ok(concepts.includes('Each `bullswarm run` has its own folder, `~/.bullswarm/workflows/<runId>/`'));
});

// A marked program run with one failed retryable step, one failed gate step,
// and a requirement the review loop left failing, all with placeholder names.
function handbackEnvelope({ accepted = false } = {}) {
  return {
    runId: 'wf-docs', shortId: '<shortId>', status: 'partial', verified: false, executionMode: 'program',
    reason: 'not verified', finishedAt: '2026-09-24T01:10:00Z', goal: 'Ship the acme report',
    requirements: [{
      id: '<id>', text: 'totals are right', mandatory: true, status: 'failed', workRevision: 2,
      evidence: [{ sourceAction: '<check>', status: 'failed', evidence: ['the empty week still totals 1'], reviewer: { pool: '<pool>', model: 'model-b', provider: null } }],
      ...(accepted ? { accepted: { step: '<check>', reason: '<reason>', at: '2026-09-24T01:20:00Z' } } : {}),
    }],
    actions: [
      { id: '<step>', status: 'failed', outputFile: '/runs/acme/out-step-attempt-2.md' },
      { id: '<check>', status: 'succeeded', outputFile: '/runs/acme/out-check-attempt-1.md' },
    ],
    usage: { total: 2, byPool: { 'pool-a': 1, 'pool-b': 1 } },
    verifyRounds: { max: 2, used: 2, stoppedBy: 'rounds', phases: [] },
    ...(accepted ? {} : {
      callerDecision: { verifyRounds: '2/2', requirements: [{ id: '<id>', status: 'failed', round: 2, evidence: 'the empty week still totals 1', next: 'fix it with a step' }] },
    }),
    handback: {
      unfinished: [{ id: '<step>', status: 'failed', failureKind: 'process', why: 'exit 1', retryable: true, retries: 1 }],
      unresolvedRequirements: [{ id: '<id>', status: 'failed', why: 'the empty week still totals 1' }], unreadSteering: [],
    },
  };
}

// The runnable command inside one handback option text.
function optionCommands(key, text) {
  const bare = text.replace(/ \([^()]*\)$/, '');
  if (key === 'continue') return bare.split(', edit it, then ');
  if (key === 'add') return bare.split(', then ');
  if (key === 'retry') return [bare.replace(/ after \S+$/, '')];
  if (key === 'takeOver') return [bare.match(/(bullswarm workflow runs result \S+ --json)/)[1]];
  if (key === 'restart') return [bare.replace(/^start a new run: /, '')];
  return [bare];
}

test('the skill and the result reference list the handback options formatV2HandbackLines prints', () => {
  const summary = summarizeV2Result(handbackEnvelope(), null, { runDir: '/runs/acme', features: STAGE3_RUN_FEATURES });
  const options = summary.handback.options;
  assert.deepEqual(Object.keys(options), ['continue', 'retry', 'rerun', 'accept', 'rerunReview', 'acceptRequirement', 'takeOver', 'restart']);
  const lines = formatV2HandbackLines(summary);
  const printed = lines.slice(lines.indexOf('your call:') + 1).map((line) => line.slice(2, 11).trim());
  assert.deepEqual(printed, ['continue', 'retry', 'rerun', 'accept', 'rerun', 'accept', 'take over', 'restart']);
  const finish = section('skill/references/recovery.md', '## When it finishes');
  const result = flat('docs/reference/result.md');
  const operations = flat('skill/references/operations.md');
  // The skill documents a v3 run's options (0.37.0); the v2 ones stay in the references.
  const v3Envelope = { ...handbackEnvelope(), requirements: [], workspace: { cwd: '/runs/acme' }, callerDecision: undefined };
  const v3Options = summarizeV2Result(v3Envelope, { program: { schemaVersion: V3_PROGRAM }, actions: [] }, { runDir: '/runs/acme', features: STAGE3_RUN_FEATURES }).handback.options;
  assert.deepEqual(Object.keys(v3Options), ['add', 'retry', 'rerun', 'accept', 'takeOver', 'restart']);
  const v3Printed = { add: 'add', retry: 'retry', rerun: 'rerun', accept: 'accept', takeOver: 'take over', restart: 'restart' };
  for (const [key, text] of Object.entries(v3Options)) {
    assert.ok(finish.includes(`| \`${v3Printed[key]}\` |`), `the skill's your-call table has a \`${v3Printed[key]}\` row`);
    for (const command of optionCommands(key, text)) {
      const shown = command.replace('--cwd /runs/acme', '--cwd <dir>');
      assert.ok(finish.includes(`\`${shown}\``), `the skill gives ${key}: ${shown}`);
    }
  }
  assert.ok(!finish.includes('| `continue` |'), 'a v3 run offers add, never continue');
  Object.entries(options).forEach(([key, text], index) => {
    assert.ok(result.includes(`| \`${key}\` | ${printed[index]} |`), `result.md lists ${key}, printed as ${printed[index]}`);
    if (key !== 'retry') assert.ok(result.includes(`\`${text}\``), `result.md gives ${key} as printed: ${text}`);
    assert.ok(operations.includes(`\`${key}\``), `operations.md lists ${key}`);
  });
  assert.ok(!result.includes('`changeStep`'), 'no handback option is called changeStep');
  // The retry guidance stays with the retry row.
  for (const path of ['skill/references/recovery.md', 'docs/guide/workflows.md', 'docs/reference/result.md']) {
    assert.ok(flat(path).includes('`nothing to retry`'), path);
  }
  assert.match(read('src/workflow/v2-outcome.js'), /its pool is back at \$\{entry\.retryAfter\}/);
  assert.ok(flat('skill/references/recovery.md').includes('`its pool is back at <time>`'));
  // The needs-you options are not the end-of-run options (F33).
  assert.ok(!finish.includes('`rerun elsewhere`') && !finish.includes('`accept anyway`'));
  // Order: the needs-you block, a usage limit's block, the end of the run, the accept.
  const skill = read('skill/references/recovery.md');
  const at = ['## When a step needs you', '## A usage limit or no free pool', '## When it finishes', '**An accept is a choice, never proof.**'].map((text) => skill.indexOf(text));
  assert.ok(at.every((index, i) => index > 0 && (i === 0 || index > at[i - 1])), `skill order: ${at}`);
});

test('an accept reads as the code prints it and the skill says it is a choice, never proof', () => {
  const summary = summarizeV2Result(handbackEnvelope({ accepted: true }), null, { runDir: '/runs/acme', features: STAGE3_RUN_FEATURES });
  const line = formatV2HandbackLines(summary).find((text) => text.includes('accepted by choice'));
  assert.equal(line, '  requirement <id>: failed · accepted by choice "<reason>"');
  const proof = formatV2ProofLine({ proof: { proven: 0, byType: {}, unproven: 0, unprovenSteps: [], accepted: 1, acceptedSteps: ['<steps>'] } });
  assert.equal(proof, 'proof: 1 accepted by choice: <steps>');
  assert.equal(formatV2ProofLabel({ by: ['choice'] }), 'accepted by choice');
  const skill = flat('skill/references/recovery.md');
  assert.ok(skill.includes('**An accept is a choice, never proof.**'));
  assert.ok(skill.includes('`N accepted by choice: <steps>`'));
  assert.ok(skill.includes('reads `accepted by choice`'));
  // The requirement line is a v2 result's; the skill documents v3 runs.
  for (const path of ['docs/guide/workflows.md', 'skill/references/operations.md']) assert.ok(flat(path).includes(`\`${line.trim()}\``), path);
});

test('the result reference reads independent and requirements[].next as the code computes them (F34, F35)', () => {
  const result = flat('docs/reference/result.md');
  assert.ok(result.includes("`independent` is `true` when no provider that did work on the judged steps is the reviewer's provider, `false` when one is, and `null` when no writer is known or the reviewer's or a writer's provider is unknown."));
  assert.ok(!result.includes('says whether its provider also did work'));
  const outcome = read('src/workflow/v2-outcome.js');
  assert.match(outcome, /if \(reviewer\?\.provider && writers\.some\(\(writer\) => writer\?\.provider === reviewer\.provider\)\) return false;/);
  assert.match(outcome, /if \(!reviewer\?\.provider \|\| writers\.some\(\(writer\) => !writer\?\.provider\)\) return null;/);
  // The marked `next` text, from the template in legacy-verification.js.
  const source = read('src/workflow/legacy-verification.js');
  const fill = (text) => text.replace(/\$\{runToken\}/g, '<shortId>').replace(/\$\{reviewer\}/g, '<check>').replace(/\$\{pool\}/g, '<pool>').replace(/\$\{id\}/g, '<id>');
  const fix = fill(source.match(/const fix = `(fix it with a step \([^`]*\))`;/)[1]);
  const rerun = fill(source.match(/const rerun = `(rerun the review elsewhere \([^`]*\))`;/)[1]);
  const accept = fill(source.match(/\? `\$\{fix\}, \$\{rerun\}, (or accept it \([^`]*\))`/)[1]);
  assert.ok(result.includes(`\`${fix}, ${rerun}, ${accept}\``), `${fix}, ${rerun}, ${accept}`);
  assert.ok(!result.includes('add a step that fixes'));
  assert.ok(!source.includes('add a step that fixes'));
});

test('docs do not overstate the failure rule: not-produced gets its gate retry except on build and chore, a usage limit goes to the caller (F31, F36, F38)', () => {
  for (const path of PROGRAM_REFERENCES) {
    const text = flat(path);
    assert.ok(!/not-produced`\. That failure is not retried automatically/.test(text), path);
    assert.ok(text.includes('A build or chore step that changed no file comes back to you at once with no automatic retry. Every other `not-produced` (an empty report, a declared path missing or not written) gets one retry on the same pool in a fresh session with the failure attached, then comes back to you.'), path);
    assert.ok(!text.includes('Quota never fails only because it is exhausted'), path);
    // A usage limit, or no free pool, goes to the caller; only a rate limit backs off.
    assert.ok(text.includes('`quota`: none. A usage limit (a spent 5-hour or weekly window, or no credit left) ends the step at once, unless its pool named a reset within 3 hours: then a workflow step waits for that reset plus a minute and runs again, at most 3 times (`BULLSWARM_RESET_WAIT_MAX_SEC`; never an `act` step whose worker started, never `bullswarm run`). `throttle`: at most two short backoffs on the same pool (20-30 s, then 60-90 s with random jitter, or a named wait of at most 2 minutes), without spending the retry'), path);
    assert.ok(text.includes('Apart from that reset wait, nothing waits for a pool, and nothing about a failed pool is remembered. A limit notice is `quota` when it says a usage window, a quota or a balance is spent, with or without a reset named, or when the pool\'s meter shows the window full'), path);
    assert.ok(text.includes('the step comes back to you as `quota` when every reason is a usage limit, else as `unavailable`'), path);
    assert.ok(text.includes('If a route leaves no free pool, the step comes back to you at once'), path);
  }
  // The planner contract says the same (program mode, either planner).
  for (const plannerMode of ['caller', 'dispatched']) {
    const rules = v2PlannerContractRules({ executionMode: 'program', plannerMode }).join(' ');
    assert.ok(rules.includes('A usage limit (a spent 5-hour or weekly window, or no credit left), or no free pool that can run the step, sends it back to you at once, with the time its pool is back when that is known, unless its pools named a reset within 3 hours: then the step waits for that reset and runs again, at most 3 times (never an act step whose worker started); a usage limit never moves a step to another pool by itself. A transient rate limit (too many requests) backs off on the same pool at most twice, then comes back to you.'), plannerMode);
    assert.ok(rules.includes('a step it leaves without a free pool comes back to you at once (no eligible pool, or each pool\'s reason) and never waits for one, except for a reset named within 3 hours when every pool is at a usage limit.'), plannerMode);
  }
  const operations = flat('skill/references/operations.md');
  assert.ok(!operations.includes('A run never waits: not for its caller, not for a paused pool'));
  // No step waits inside a run for a pool (owner decision, 2026-09-25).
  assert.ok(!operations.includes('A step may wait inside the run for a pool whose return time is known'));
  // A v3 run waits for its caller only at a gate or loop the caller declared (0.37.0).
  assert.ok(operations.includes('A run never waits for a silent worker, and for a pool to come back only when a workflow step\'s pool named a reset within 3 hours (at most 3 times); a v2 run never waits for its caller either; a v3 run waits for you only at a gate you declared, or at a loop out of rounds in a run whose saved setting is `wait`.'));
  assert.ok(operations.includes('retryable, noPool?, retries?}'));
  // The same-pool process retry is never used after a sign-in failure.
  assert.match(read('src/workflow/v2-dispatch.js'), /soleCandidate && kind !== 'auth'\) next = \{ how: 'same-pool'/);
  const changelog = flat('CHANGELOG.md');
  assert.ok(changelog.includes('(the same pool when it is the only one, except after a sign-in failure)'));
  assert.ok(!changelog.includes('A pool out of quota is not a failure'));
  const agents = flat('AGENTS.md');
  assert.ok(!agents.includes('never fail, whatever the pausing switch'));
  assert.ok(!agents.includes('it never fails for quota while a return time is known'));
  assert.ok(agents.includes('ends the step and sends it to the caller: no wait, no automatic move, no retry.'));
  assert.ok(!agents.includes('pausing'), 'AGENTS.md names no pausing switch');
});

// A marked run whose one step a usage limit stopped, run through the real
// kernel with a dispatcher that answers every dispatch with the same limit.
async function limitStopRun() {
  const root = mkdtempSync(join(tmpdir(), 'bullswarm-docs-limit-'));
  const bullswarmDir = join(root, 'home');
  const workspace = join(root, 'repo');
  mkdirSync(bullswarmDir);
  mkdirSync(workspace);
  const goalDocument = createV2GoalDocument({
    goal: 'Deliver a correct report', cwd: workspace, requirements: [{ id: 'report-correct', text: 'report.md exists' }],
    settings: { concurrency: 1, executionMode: 'program', scout: false, plannerMode: 'caller' },
  });
  const dispatch = async (options) => {
    const files = options.paths(1);
    const startedAt = '2026-09-01T09:00:00.000Z';
    options.onAttempt?.('started', { ordinal: 1, pool: 'pool-a', model: 'model-a', status: 'running', startedAt, taskFile: files.taskFile, outFile: files.outFile, routing: {} });
    const record = {
      ordinal: 1, pool: 'pool-a', model: 'model-a', status: 'failed', startedAt, finishedAt: '2026-09-01T09:01:00.000Z',
      taskFile: files.taskFile, outFile: files.outFile, failureKind: 'quota', why: '<why>', usage: null, wallSec: 60, routing: {},
    };
    options.onAttempt?.('finished', record);
    return { ok: false, status: 'failed', failureKind: 'quota', retryAfter: BACK_AT, attempts: [record], verdict: { ok: false, why: '<why>' } };
  };
  const program = {
    schemaVersion: 'bullswarm.workflow.program.v2',
    actions: [{ id: 'write-report', purpose: 'Write the report', dependsOn: [], affects: ['report-correct'], ownedFiles: ['report.md'], prompt: 'Write READY to report.md.', lane: 'build', effort: 'low', evidenceFor: [], inputs: [], produces: [] }],
  };
  try {
    const run = await runV2AutonomousWorkflow({
      bullswarmDir, goalDocument, pools: [], runId: 'wf-docslimit-abcdef', dependencies: { savedRunTwin: true, dispatchV2Action: dispatch },
      initialPlannerResponse: { schemaVersion: 'bullswarm.workflow.planner-response.v2', kind: 'program', summary: 'Write the report.', program },
    });
    const events = readEvents(run.runDir);
    return { state: run.state, events };
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}
