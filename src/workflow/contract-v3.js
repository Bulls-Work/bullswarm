// The planning contract for a v3 program (0.37.0): what `workflow plan
// contract` prints by default. A caller reads it once and writes a program of
// steps, gates and loops; `workflow plan validate` checks the file against
// the same rules (program-v3.js) and `workflow goal --program` launches it.
// `plan contract --v2` still prints the old contract (v2-planner.js) for old
// programs.

import { ANSWER_MAX_BYTES } from './answers.js';
import { DEFAULT_EFFORT_BY_LANE, TIME_BOX_MAX_MINUTES } from './action-validator.js';
import {
  CHECKER_PATH, EVIDENCE_DEFAULT_TIMEOUT_SEC, EVIDENCE_ENV_KEYS, EVIDENCE_MAX_ITEMS, EVIDENCE_MAX_TIMEOUT_SEC,
} from './evidence-runner.js';
import { AREAS_MAX, AREAS_PER_ROUND_MAX, DRY_MAX_ROUNDS, LOOP_MAX_ROUNDS, PROGRAM_V3_SCHEMA_VERSION } from './program-v3.js';
import { FINDINGS_ANSWER } from './dry-loops.js';
import { SCHEMA_ASSERTED_KEYWORDS, SCHEMA_IGNORED_KEYWORDS } from './schema-check.js';
import { REASONING_LEVELS } from '../lib/reasoning.js';

export const V3_CONTRACT_SCHEMA_VERSION = 'bullswarm.workflow.contract.v3';

const lanes = Object.entries(DEFAULT_EFFORT_BY_LANE).map(([lane, effort]) => `${lane} ${effort}`).join(', ');

const STEP_FIELDS = Object.freeze({
  id: 'required: a unique kebab-case id; steps, gates and loops share one id space',
  prompt: 'required: self-contained worker instructions; nothing is substituted, so name the absolute workspace path, the outcome, the files and the checks to run',
  dependsOn: 'optional step, gate or loop ids that must finish first (default []); a dependency on a gate waits until you continue it, on a loop until the loop ends',
  phase: 'optional one-line label that groups steps (the dashboard groups by it); it changes nothing else',
  label: 'optional one-line display name (default: the id)',
  lane: 'optional analyze | build | chore (default defaults.lane, else analyze): analyze reads, build and chore change files',
  effort: `optional high | medium | low (default defaults.effort, else by lane: ${lanes}); a chore step is mechanical work and must be low`,
  reasoning: `optional ${[...REASONING_LEVELS, 'default'].join(' | ')}: how hard the picked model thinks on this step; default passes nothing and lets the worker CLI decide`,
  model: 'optional exact model id: the step runs on this model, and only pools whose model discovery lists it stay eligible; nothing substitutes another model, and with no pool able to run it the step comes back to you. Prefer effort, which lets routing choose the model',
  route: 'optional {pools?: {use?, avoid?}, providers?: {use?, avoid?}, independentOf?: [step ids]}: a hard filter applied before quota pacing; independentOf is optional, for when the caller wants another provider than the named steps (directly or through others) used, and another provider may still serve the same model',
  blindTo: 'optional step ids this step depends on (directly or through others) whose own account of their work it is not handed: their output file and checked answer are left out of its task and of a loop\'s Previous round block, while the dependency still orders it. Use it on a review of a build step, so a convincing reason in the builder\'s answer cannot talk the reviewer out of a finding; leave it off a check that must read what the step it checks listed (find, then check). It is separate from route.independentOf, which only picks the provider',
  answer: `optional JSON schema: the worker writes its final answer as JSON to a file Bullswarm names, at most ${ANSWER_MAX_BYTES / 1024} KiB; a mismatch is failure kind schema; its path:LINE citations must name a file and a line inside it (cwd, add-dirs, or a file the worker read), else failure kind bad-citation; the checked answer goes to dependent steps, to workflow wait, and to conditions`,
  citations: 'optional false: do not check the answer\'s path:LINE citations (for an answer that quotes other people\'s references on purpose)',
  connectedTools: 'optional true: let the worker start its login\'s connected tools (MCP servers); only a named Claude login (claude-code:<name>) can, so the step goes to no other pool, and with none free it comes back to you',
  readOnly: 'optional true, lane analyze only, macOS only for now: the worker cannot change files on this computer; it can read files in its folders and use the web, and runs no commands and no git. Only a pool whose tool has a read-only mode takes the step (claude-code by its own rules; agy by a macOS lock, only when you name it and without listing or searching folders, so name the files to read); with none free it comes back to you and never runs unlocked. Not with connectedTools, files, a files/data/media/outward deliverable, report paths, or a schema check of a file the worker would write. Without it an analyze worker is only asked not to change files',
  evidence: `optional up to ${EVIDENCE_MAX_ITEMS} checks Bullswarm runs after the worker: {type:"command", cmd, timeoutSec?} (exit 0 passes) or {type:"schema", file ("$output" = the final response), schema, format?, timeoutSec?}; timeoutSec 1-${EVIDENCE_MAX_TIMEOUT_SEC}, default ${EVIDENCE_DEFAULT_TIMEOUT_SEC}`,
  deliverable: 'optional files | report | data | media | outward, or {type, paths}: what the step must leave behind (default files for build and chore, report for analyze without an answer, none for analyze with an answer); not produced is failure kind not-produced; outward (sending, publishing) is for analyze steps and is never retried once its worker started',
  files: 'optional exact relative paths the step may change (no directories or globs); steps whose files overlap run one after the other',
  retry: 'optional 0 or 1 (default defaults.retry, else 1): the one automatic retry after a failure; 0 for a step that must not repeat',
  timeBox: `optional whole minutes 0-${TIME_BOX_MAX_MINUTES}: the soft time box written into the task (0 leaves it out); a guide, never a timeout`,
  areas: `optional 1-${AREAS_MAX} different one-line angles (at most 80 characters each), only on the review a dry loop's until names (lane analyze, no outward deliverable): the review becomes areasPerRound area reviewers <id>-area-1 … <id>-area-P that run side by side, each round each looking from one area, rotating so every area is covered; other steps and the until keep naming the review's id`,
  areasPerRound: `optional whole number from 1 to the number of areas (at most ${AREAS_PER_ROUND_MAX}), default min(areas, 3): how many area reviewers run each round; fewer than the areas means they rotate`,
});

const GATE_FIELDS = Object.freeze({
  id: 'required: a kebab-case id; steps behind the gate list it in dependsOn',
  dependsOn: 'the step, gate or loop ids the gate follows',
  when: 'optional condition: the gate waits for you only when it holds; when it does not hold the gate passes by itself',
  note: 'optional one line printed when the gate waits: what you should look at before you continue',
});

const LOOP_FIELDS = Object.freeze({
  id: 'required: a kebab-case id; steps after the loop list it in dependsOn, never a step inside it',
  steps: 'the step ids that repeat, in order through their own dependsOn; a step is in at most one loop; no loops inside loops',
  until: 'condition on one of the loop\'s steps: true ends the loop; false runs the next round. The dry form ends a review loop when a round finds nothing new',
  maxRounds: `required whole number 1-${LOOP_MAX_ROUNDS}: rounds used up, the loop ends by itself at its last round, condition not met; only a run whose saved setting is wait (--out-of-rounds wait, or saved before the setting existed) parks there like a gate`,
});

const CONDITION = Object.freeze({
  forms: [
    '{"step": "<id>", "field": "<name>", "equals": true}: a boolean field listed in the required fields of that step\'s object answer schema; equals is true (the default) or false',
    '{"step": "<id>", "evidence": "passed"}: every evidence check of that step passed; inside a loop a failed check on the until step reads as not passed instead of failing the step',
    `{"step": "<id>", "dry": 1, "floor"?: "everyday"|"edge"|"obscure", "nonFunctional"?: false, "yield"?: false|{"max"?, "rounds"?}}: loop until only ("dry": a review round that finds nothing new at or above the floor, default edge; it also ends after 2 reviewed rounds in a row that each found at most 2, unless yield is false or a fixer runs before the review); the step's answer lists findings [{title, inScope, severity?, stillOpen?}]; the loop ends after dry (1-${DRY_MAX_ROUNDS}, 1 recommended) rounds in a row with nothing to fix: no new in-scope finding at or above the floor (a finding with no severity counts) and no known one reported still open (and every area reviewed since the last finding); later reviews are told the known findings and other loop steps run only when there is something to fix. A review is also asked about performance, structure and tests: with areas that name none, a non-functional area is added and taken every round; nonFunctional false keeps it on correctness`,
  ],
  findingsAnswer: 'the smallest answer schema a dry loop\'s review may declare; add your own fields (where, repro, detail) to the items. title is one line naming what is wrong and where (the loop tells new findings from known ones by it); inScope false marks a finding the contract does not require (recorded, never fixed); stillOpen true reports a known finding that is still present (its fix did not hold): like a new one it goes to the fix and keeps the loop going; in a loop with no other step it counts as a repeat',
  note: 'a gate\'s when takes the field or evidence form; a loop\'s until takes any of the three (the dry form is for a loop\'s until only, never a gate). No expressions and no else: anything more is your call, with workflow wait and workflow add',
});

const RULES = Object.freeze([
  'Plan as far ahead as you know: declare steps, gates and loops up front, and add steps later with workflow add where the next part depends on an answer (workflow add <run> --steps part.json, or --from-answer <step> when a step\'s answer is itself a fragment {steps, gates?, loops?, blocks?}). A fragment\'s blocks {"<new step id>": ["<existing step id>", ...]} makes existing steps that have not started, and are in no loop, also wait for a step it adds: to fix a failed step before the steps behind it run, add the fix with blocks naming them, then workflow step accept the failed step (a step already blocked by it stays blocked until then).',
  'A step passes by facts only: its worker ended cleanly, its deliverable was produced, its evidence passed, and its answer (when declared) matched the schema. A worker\'s own report never decides.',
  'The one failure rule: a failed step gets one automatic retry (retry: 1): a process failure on another eligible pool, a failed check (answer, evidence, deliverable) on the same pool with the failure attached; a build or chore step that changed no file (not-produced) gets no automatic retry, other lanes keep it. Then it comes back to you. A step with retry 0, and an outward step whose worker started, comes back at once.',
  'A usage limit (a spent 5-hour, weekly or monthly window, or no credit left) ends the step and sends it to you at once: nothing moves or retries, and nothing waits unless its pool named a reset within 3 hours (then the step waits for it and runs again, at most 3 times; never a started act step). A short rate limit backs off on the same pool at most twice, then comes to you. Finding no capable pool free at the pick also sends the step to you.',
  'Nothing else is automatic: only what you declared runs by itself (the retry, loop rounds, gates that pass because their when does not hold).',
  'A gate stops only the steps behind it; other branches keep running. When only waiting gates or loops are left, the run parks with status waiting; workflow continue <run> <id> moves a gate on, and --rounds N gives a loop that ran out N more rounds.',
  'A loop until a field or evidence condition runs every one of its steps in every round and reads its condition when the round is over, so put the deciding step last, and give every writer in a loop work to do each round: a build or chore step that changes no file fails not-produced (a draft that is rewritten from the critique works; a revise step after a critique that already passed does not).',
  'A dry loop (until {"step": "review", "dry": 1}) is different: put the review first ([review, fix], the build outside the loop); the loop decides right after each review, and its other steps run only when the review found something to fix: a new in-scope finding, or a known one it reports again as still open (stillOpen: true) (a skipped step is recorded skipped, never proven by the round it sat out). It ends after a round with nothing to fix; with areas, only once every area was reviewed after the last finding. A round that finds something costs the reviewers and the fix; a clean round costs only the reviewers.',
  'A failed step blocks only the steps that depend on it; other branches finish.',
  'route.independentOf can only name steps this step depends on (directly or through others): a check that must run on another provider than its source also depends on that source.',
  'Workers share one folder: tell each writer to keep other workers\' edits, and give it the exact files it changes in files.',
  'A v3 run\'s steps, gates and loops are never edited: plan revise refuses any change to them and may only rerun steps, and the one change workflow add makes to an existing step is its fragment\'s blocks, which grows the dependsOn of a step that has not started. Add steps (workflow add), rerun a step (workflow step rerun), accept a failed one (workflow step accept, recorded as your choice), or withdraw a step that has not started (workflow step cancel).',
]);

// The draft, critique, approve, publish workflow: research in parallel, a
// loop that rewrites the brief until an independent critique passes, a gate
// for the caller, then an outward step that must not repeat. It is pattern 3
// of skill/references/patterns.md, with /abs/workspace for /work/acme
// (tests/workflow-v3-docs.test.js keeps the two the same).
const claims = { type: 'object', required: ['claims'], properties: { claims: { type: 'array', items: { type: 'string' } } } };
const EXAMPLE = Object.freeze({
  schemaVersion: PROGRAM_V3_SCHEMA_VERSION,
  defaults: { lane: 'analyze', effort: 'medium' },
  steps: [
    { id: 'search-a', phase: 'research', prompt: 'In /abs/workspace, collect the claims sources/a.md makes about acme widgets.', answer: claims },
    { id: 'search-b', phase: 'research', prompt: 'In /abs/workspace, collect the claims sources/b.md makes about acme widgets.', answer: claims },
    { id: 'draft', phase: 'writing', dependsOn: ['search-a', 'search-b'], lane: 'build', files: ['brief.md'], prompt: 'In /abs/workspace, write brief.md from the claims your dependencies answered. From round 2 on, fix the problems the previous critique listed.' },
    {
      id: 'critique', phase: 'writing', dependsOn: ['draft'], blindTo: ['draft'],
      prompt: 'In /abs/workspace, check brief.md against this contract: 1. every claim in brief.md is stated by a line of sources/; 2. no claim in brief.md contradicts a line of sources/; 3. every number and date in brief.md is as sources/ gives it. Any difference from the contract is a problem, even if it looks harmless, intended or justified by the author: the caller decides. List only problems a line of sources/ shows (quote it); a claim that something is missing from sources/ is not a problem. Record each check as holds true or false with its evidence. Answer passed true when you list none. passed is true only when every check holds.',
      answer: {
        type: 'object', required: ['checks', 'passed', 'problems'], properties: {
          checks: { type: 'array', items: { type: 'object', required: ['id', 'holds', 'evidence'], properties: { id: { type: 'string' }, holds: { type: 'boolean' }, evidence: { type: 'string' } } } },
          passed: { type: 'boolean' }, problems: { type: 'array', items: { type: 'string' } },
        },
      },
    },
    { id: 'post', phase: 'publish', dependsOn: ['approve'], deliverable: 'outward', retry: 0, prompt: 'Publish /abs/workspace/brief.md to the acme wiki, and list the page you created.' },
  ],
  loops: [{ id: 'polish', steps: ['draft', 'critique'], until: { step: 'critique', field: 'passed' }, maxRounds: 2 }],
  gates: [{ id: 'approve', dependsOn: ['polish'], note: 'Read brief.md and decide whether to publish it' }],
});

// The build, then review until dry: three area reviewers each round over four
// areas (one non-functional, taken every round), severity on findings, and a
// fixer that runs only when a round finds something new. It is pattern 6 of
// skill/references/patterns.md, with /abs/workspace for /work/acme
// (tests/workflow-v3-docs.test.js keeps the two the same).
const DRY_EXAMPLE = Object.freeze({
  schemaVersion: PROGRAM_V3_SCHEMA_VERSION,
  steps: [
    { id: 'build', lane: 'build', files: ['src/query/engine.py', 'tests/test_engine.py'],
      prompt: 'In /abs/workspace, implement SPEC.md in src/query/engine.py with tests in tests/test_engine.py.',
      evidence: [{ type: 'command', cmd: 'cd /abs/workspace && python -m pytest tests/test_engine.py', timeoutSec: 300 }] },
    { id: 'review', dependsOn: ['build'], blindTo: ['build'],
      areas: ['grammar and parsing', 'expressions and types', 'joins and aggregates', 'performance, code structure and tests'],
      prompt: 'In /abs/workspace, review src/query/engine.py against SPEC.md. Every way the code breaks SPEC.md is a finding, even if it looks harmless or intended: the caller decides. Try concrete inputs. Change no file.',
      answer: { type: 'object', required: ['findings'], properties: { findings: { type: 'array', items: {
        type: 'object', required: ['title', 'inScope', 'severity', 'where'],
        properties: { title: { type: 'string' }, inScope: { type: 'boolean' }, stillOpen: { type: 'boolean' }, severity: { enum: ['everyday', 'edge', 'obscure'] }, where: { type: 'string' }, repro: { type: 'string' } } } } } } },
    { id: 'fix', dependsOn: ['review'], lane: 'build', files: ['src/query/engine.py', 'tests/test_engine.py'],
      prompt: 'In /abs/workspace, fix every finding in the Findings to fix block in src/query/engine.py, with a regression test for each in tests/test_engine.py. Keep other workers\' edits.',
      evidence: [{ type: 'command', cmd: 'cd /abs/workspace && python -m pytest tests/test_engine.py', timeoutSec: 300 }] },
  ],
  loops: [{ id: 'harden', steps: ['review', 'fix'], until: { step: 'review', dry: 1 }, maxRounds: 3 }],
});

/** The v3 contract document for a goal; `next` holds the validate and launch commands. */
export function buildV3Contract({ goal, cwd, next, workerReasoning = null }) {
  return {
    action: 'plan-contract',
    schemaVersion: V3_CONTRACT_SCHEMA_VERSION,
    goal,
    cwd,
    program: {
      schemaVersion: PROGRAM_V3_SCHEMA_VERSION,
      shape: '{schemaVersion, defaults?, steps: [...], gates?: [...], loops?: [...]}',
      defaults: { allowed: ['lane', 'effort', 'reasoning', 'retry', 'timeBox'], note: 'optional; a step\'s own field outranks it' },
      stepFields: { ...STEP_FIELDS },
      gateFields: { ...GATE_FIELDS },
      loopFields: { ...LOOP_FIELDS },
      condition: { forms: [...CONDITION.forms], findingsAnswer: JSON.parse(JSON.stringify(FINDINGS_ANSWER)), findingsNote: CONDITION.findingsAnswer, note: CONDITION.note },
      evidence: {
        maxItems: EVIDENCE_MAX_ITEMS,
        timeoutSec: { default: EVIDENCE_DEFAULT_TIMEOUT_SEC, max: EVIDENCE_MAX_TIMEOUT_SEC },
        schemaKeywords: [...SCHEMA_ASSERTED_KEYWORDS], schemaIgnored: [...SCHEMA_IGNORED_KEYWORDS],
        schemaFormats: ['json', 'jsonl'], outputFile: '$output', env: [...EVIDENCE_ENV_KEYS], checker: CHECKER_PATH,
        note: 'checks are read-only: a check that changes the deliverable fails; the answer schema and a schema check accept the same keywords; workflow plan validate --try-checks runs each command check once against the current tree before launch (only for checks safe to run now; a check that reads $output is not tried)',
      },
      notV3: 'purpose, affects, evidenceFor, kind, role, inputs, produces and defaults.verifyRounds belong to v2 programs; a check is an ordinary step with an answer and/or evidence',
    },
    rules: [...RULES],
    reasoning: {
      worker: workerReasoning,
      stepField: 'reasoning',
      levels: [...REASONING_LEVELS, 'default'],
      note: 'null means no run-wide override: the configured strategy or connector default applies. A step\'s reasoning outranks both.',
    },
    example: JSON.parse(JSON.stringify(EXAMPLE)),
    // A second example: fix until the review is dry, with area reviewers.
    dryLoopExample: JSON.parse(JSON.stringify(DRY_EXAMPLE)),
    next: { validate: next.validate, launch: next.launch },
  };
}
