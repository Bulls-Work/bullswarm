// Answers for program v3 steps (0.37.0), ported from the flex branch's
// src/lib/answer.js (proven live there with no false failures, where the
// final-response convention failed correct runs).
//
// A step that declares an `answer` (a JSON schema) is told to write its final
// answer as JSON to answer-<attempt>.json, next to the attempt's output file.
// The check runs inside watchOnce's outputValidator hook, so a mismatch is
// failure kind `schema` and the dispatcher's same-pool correction (worded for
// the answer here) shares the step's one retry. The parsed answer is stored on
// the attempt (`answer`), and on the step as its current answer once the step
// succeeds.
//
// Every v3 step passes by facts only: exit, deliverable, evidence and, when
// declared, the answer. A step without an answer passes an accept-all
// validator, so the prose heuristic (judgeContent) never decides for v3. With
// a validator watchOnce never computes judgeContent's informational flags, so
// "no output" and "no changes" are recorded here, as attempt notes.
//
// The check is the stage-2 schema checker (schema-check.js), so an answer and
// a schema evidence item accept exactly the same schema subset.

import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { checkSchemaFiles, unwrapOneFence } from './schema-check.js';
import { checkCitations, citationFailureWhy } from './citations.js';
import { toolCalls } from './outside-writes.js';
import { ANSWER_ERRORS_NOTE, oneLine } from './worker-text.js';

const NOT_REWRITTEN = 'answer file not rewritten by this run';
const ERRORS_KEPT = 100;
// An answer is stored on its attempt, on the step and in the result, so it
// must stay small: a larger file is refused before it is parsed, and nothing
// of it is stored. Bulk output belongs in a deliverable file.
export const ANSWER_MAX_BYTES = 256 * 1024;
const ANSWER_MAX_LABEL = '256 KiB';

const attemptStem = (outFile) => basename(outFile).replace(/^out-/, '').replace(/\.[^.]+$/, '');

/** answer-<step>-attempt-<n>.json, next to out-<step>-attempt-<n>.md. */
export function answerFileFor(outFile) {
  return join(dirname(outFile), `answer-${attemptStem(outFile)}.json`);
}

// The step's schema, written beside the answer so the check and a caller
// reading the run folder use the same file.
function answerSchemaFileFor(outFile) {
  return join(dirname(outFile), `answer-${attemptStem(outFile)}.schema.json`);
}

/** The paragraph appended to the attempt's task. */
// How a cite must be written to be checked: said up front only when it will be.
const CITATION_HINT = 'If your answer cites code as `path:LINE`, write the whole path, from the top folder of its repository or absolute, never a shortened one: Bullswarm opens each cited file, and a path that fits no file or several fails the answer.';

export function answerInstruction(schemaText, answerFile, { citations = false, readOnly = false } = {}) {
  if (readOnly) return readOnlyAnswerInstruction(schemaText, { citations });
  return [
    '## Required: typed final answer',
    `When you are done, write your final answer as a single JSON value to this file: ${answerFile}`,
    `The file must contain only JSON (no prose, no code fence), be at most ${ANSWER_MAX_LABEL}, and must satisfy this JSON Schema:`,
    '```json',
    schemaText,
    '```',
    'Write the file even if you also answer in prose. Bullswarm checks the file, not your reply.',
    ...(citations ? [CITATION_HINT] : []),
  ].join('\n');
}

// A read-only worker cannot write files: it ends its reply with one fenced
// block labelled bullswarm-answer, and Bullswarm copies that JSON into the
// answer file before the same check.
export const ANSWER_BLOCK_LABEL = 'bullswarm-answer';
const NO_ANSWER_BLOCK = `the reply has no \`\`\`${ANSWER_BLOCK_LABEL} block (a read-only worker gives its answer there)`;

function readOnlyAnswerInstruction(schemaText, { citations }) {
  return [
    '## Required: typed final answer',
    `You cannot write files. End your reply with your final answer as a single JSON value in one fenced block labelled ${ANSWER_BLOCK_LABEL}, like this:`,
    '```' + ANSWER_BLOCK_LABEL,
    '{ ... }',
    '```',
    `The block must contain only JSON, be at most ${ANSWER_MAX_LABEL}, and must satisfy this JSON Schema:`,
    '```json',
    schemaText,
    '```',
    `Bullswarm reads the last ${ANSWER_BLOCK_LABEL} block of your reply; other JSON in the reply is ignored.`,
    ...(citations ? [CITATION_HINT] : []),
  ].join('\n');
}

const ANSWER_BLOCK_OPEN = new RegExp('^[ \\t]*```' + ANSWER_BLOCK_LABEL + '[ \\t]*\\r?$', 'gm');
const FENCE_CLOSE = /^[ \t]*`{3,}[ \t]*\r?$/m;
const UNCLOSED_ANSWER_BLOCK = `the reply ends inside a \`\`\`${ANSWER_BLOCK_LABEL} block that is not closed (the reply was cut off)`;

/**
 * The last ```bullswarm-answer block of a reply as `{ text, unclosed }`:
 * text null when there is none, or when the reply ends before that block's
 * closing fence (`unclosed`). An earlier block never stands in for it.
 */
export function lastAnswerBlock(reply) {
  const text = String(reply ?? '');
  let open = null;
  for (const match of text.matchAll(ANSWER_BLOCK_OPEN)) open = match;
  if (!open) return { text: null, unclosed: false };
  const bodyStart = text.indexOf('\n', open.index + open[0].length);
  if (bodyStart < 0) return { text: null, unclosed: true };
  const body = text.slice(bodyStart + 1);
  const close = FENCE_CLOSE.exec(body);
  return close ? { text: body.slice(0, close.index), unclosed: false } : { text: null, unclosed: true };
}


function answerFileMtime(file) {
  try { return statSync(file).mtimeMs; } catch { return null; }
}

function answerFileBytes(file) {
  try { return statSync(file).size; } catch { return null; }
}

/**
 * Read, parse and schema-check an answer file. Returns
 * `{ answer, answered, answerCheck: { ok, errors, file, why } }`. `answer` is
 * the parsed value even when it breaks the schema, and null when there is
 * nothing to parse. A file that existed before the attempt (`mtimeBefore`)
 * and was not written since is stale, never an answer; a file above
 * ANSWER_MAX_BYTES is refused unread, so its value is never stored.
 */
export function checkAnswer({ answerFile, schemaFile, mtimeBefore = null }) {
  if (mtimeBefore != null && answerFileMtime(answerFile) === mtimeBefore) {
    return { answer: null, answered: false, answerCheck: { ok: false, errors: [NOT_REWRITTEN], file: answerFile, why: NOT_REWRITTEN } };
  }
  const bytes = answerFileBytes(answerFile);
  if (bytes != null && bytes > ANSWER_MAX_BYTES) {
    const why = `answer file too large: ${(bytes / 1024).toFixed(1)} KiB (limit ${ANSWER_MAX_LABEL}); keep the answer small and put bulk content in a file`;
    return { answer: null, answered: false, answerCheck: { ok: false, errors: [why], file: answerFile, why } };
  }
  const result = checkSchemaFiles({ file: answerFile, schema: schemaFile, format: 'json', unfence: true });
  // Exit 2 is "could not check": missing, unreadable, not JSON, or too large.
  let answer = null;
  let answered = false;
  if (result.exit !== 2) {
    try {
      const raw = readFileSync(answerFile, 'utf8');
      answer = JSON.parse(unwrapOneFence(raw) ?? raw);
      answered = true;
    } catch { answer = null; }
  }
  const ok = result.exit === 0;
  return {
    answer,
    answered,
    answerCheck: {
      ok,
      errors: result.errors.length ? result.errors : (ok ? [] : [result.why]),
      file: answerFile,
      why: ok ? null : result.why,
      ...(result.notes.length ? { notes: result.notes } : {}),
    },
  };
}

// The same-pool correction for an answer that failed its check. The next
// attempt's own answer paragraph (with its new file) follows it.
function answerCorrectionTask(verdict, { originalTask, readOnly = false }) {
  if (readOnly) {
    const errors = verdict?.structured?.errors?.length ? verdict.structured.errors : [verdict?.why ?? 'the answer did not match its schema'];
    return `${originalTask}\n\n${ANSWER_ERRORS_NOTE}\nYour ${ANSWER_BLOCK_LABEL} block failed its check:\n${errors.map((error) => `- ${oneLine(error)}`).join('\n')}\nEnd your reply with a corrected ${ANSWER_BLOCK_LABEL} block as described below; keep the rest of your work.`;
  }
  const errors = verdict?.structured?.errors?.length ? verdict.structured.errors : [verdict?.why ?? 'the answer did not match its schema'];
  if (verdict?.failureKind === 'bad-citation') {
    return `${originalTask}\n\n${ANSWER_ERRORS_NOTE}\nYour answer cites files or lines that are not there:\n${errors.slice(1).map((error) => `- ${oneLine(error)}`).join('\n')}\nCheck each file:line you cite against the file, write its whole path (from the top folder of its repository, or absolute), fix or drop the bad ones, and write the corrected answer to the new answer file named below; keep the rest of your work.`;
  }
  return `${originalTask}\n\n${ANSWER_ERRORS_NOTE}\nYour answer file failed its schema check:\n${errors.map((error) => `- ${oneLine(error)}`).join('\n')}\nWrite a corrected answer to the new answer file named below; keep the rest of your work.`;
}

// The stream files of this step's earlier attempts, newest first, at most 5
// (`stream-<step>-attempt-<n>.jsonl` in one run folder).
function earlierStreams(streamFile) {
  const match = /^(.*-attempt-)(\d+)(\.jsonl)$/.exec(streamFile ?? '');
  if (!match) return [];
  const before = Number(match[2]) - 1;
  return Array.from({ length: Math.min(5, Math.max(0, before)) }, (_, i) => `${match[1]}${before - i}${match[3]}`);
}

// The verdict is exit, deliverable and evidence; the reply is not judged.
const acceptAll = () => ({ ok: true, errors: [] });
// It checks no answer, so watchOnce never words its pass as a validated one.
acceptAll.checksNoAnswer = true;

/**
 * The dispatch hooks for one v3 step. `attempt()` returns the attempt record
 * that is running now; the validator stores the checked answer on it.
 * Returns `{ outputValidator, correctionTask, answerBrief, briefBytes }`:
 * `answerBrief({ files })` names this attempt's answer file (and writes the
 * schema beside it) and returns the task paragraph; `briefBytes()` is what
 * that paragraph added to the task, for the byte ledger.
 *
 * 0.42: an answer that passes its schema gets its file:line citations checked
 * (citations.js) against the step's cwd (`answerBrief`'s `targetDir`), `dirs`
 * (add-dirs), and the files the worker read in this
 * attempt's stream or the step's earlier ones. The record goes on
 * the attempt as `citations`; a cite that does not resolve fails the attempt
 * as `bad-citation`. `action.citations === false` or `citations: false` here
 * turns the check off.
 */
export function stepAnswerHooks(action, { attempt = () => null, dirs = [], citations = true } = {}) {
  if (action?.answer === undefined) return { outputValidator: acceptAll, correctionTask: null, answerBrief: null, briefBytes: () => 0 };
  const schemaText = JSON.stringify(action.answer, null, 2);
  let current = null;
  let bytes = 0;
  const checksCitations = citations !== false && action.citations !== false;
  let where = null;
  const readOnly = action.readOnly === true;
  const answerBrief = ({ files, targetDir = null }) => {
    const answerFile = answerFileFor(files.outFile);
    const schemaFile = answerSchemaFileFor(files.outFile);
    writeFileSync(schemaFile, `${schemaText}\n`);
    current = { answerFile, schemaFile, mtimeBefore: readOnly ? null : answerFileMtime(answerFile) };
    where = { streamFile: files.streamFile ?? null, targetDir };
    const text = answerInstruction(schemaText, answerFile, { citations: checksCitations, readOnly });
    bytes = Buffer.byteLength(`\n\n${text}`, 'utf8');
    return text;
  };
  const outputValidator = (reply) => {
    if (!current) return { ok: false, errors: ['no answer file was named for this attempt'] };
    if (readOnly) {
      // The last labelled block of the reply becomes the answer file; none fails as schema.
      const block = lastAnswerBlock(reply);
      if (block.text == null) {
        const why = block.unclosed ? UNCLOSED_ANSWER_BLOCK : NO_ANSWER_BLOCK;
        const target = attempt();
        if (target) target.answer = { file: current.answerFile, ok: false, value: null, errors: [why] };
        return { ok: false, errors: [why], failureKind: 'schema', why: `structured output invalid: ${why}` };
      }
      writeFileSync(current.answerFile, block.text);
    }
    const checked = checkAnswer(current);
    const record = {
      file: current.answerFile,
      ok: checked.answerCheck.ok,
      value: checked.answer,
      errors: checked.answerCheck.errors.slice(0, ERRORS_KEPT).map(String),
    };
    const target = attempt();
    if (target) target.answer = record;
    if (record.ok && checksCitations) {
      const cwd = where?.targetDir ?? null;
      const cited = checkCitations({
        value: checked.answer,
        dirs: [...new Set([cwd, ...dirs].filter(Boolean))],
        calls: where?.streamFile ? toolCalls(where.streamFile) : [],
        // A retry often answers from the first try's reading: the files the
        // step's earlier attempts opened can resolve a cite too.
        earlierCalls: earlierStreams(where?.streamFile).flatMap(toolCalls),
        baseDir: cwd,
      });
      if (target) target.citations = cited;
      if (cited.bad.length) {
        const why = citationFailureWhy(cited);
        return { ok: false, errors: [why, ...cited.bad.map((item) => `${item.cite}: ${item.why}`)], failureKind: 'bad-citation', why };
      }
    }
    return { ok: record.ok, errors: record.errors, ...(record.ok ? { value: checked.answer } : {}) };
  };
  // The validator reads the answer file, not the reply, so a provider stream
  // error after a valid fresh answer is recovered even when the reply is
  // empty (watchOnce canInspectRecoveredOutput).
  // A read-only step reads the reply, so an empty one is never recovered.
  outputValidator.readsFile = !readOnly;
  const correctionTask = readOnly ? (verdict, context) => answerCorrectionTask(verdict, { ...context, readOnly: true }) : answerCorrectionTask;
  return { outputValidator, correctionTask, answerBrief, briefBytes: () => bytes };
}

const FLAGS = Object.freeze({
  'no-output': 'the worker gave no text reply',
  'no-changes': 'the worker changed no file',
});

// judgeContent's flags as facts, never as the verdict.
function recordFlags(attempt, action) {
  if (!attempt.finishedAt) return;
  const kinds = [];
  if (attempt.outputBytes === 0) kinds.push('no-output');
  if ((action.lane === 'build' || action.lane === 'chore') && attempt.changedFileCount === 0) kinds.push('no-changes');
  const had = new Set((attempt.notes ?? []).map((note) => note.kind));
  const fresh = kinds.filter((kind) => !had.has(kind)).map((kind) => ({ at: attempt.finishedAt, kind, text: FLAGS[kind] }));
  if (fresh.length) attempt.notes = [...(attempt.notes ?? []), ...fresh];
}

/**
 * After a v3 step's dispatch: record the informational flags on its attempts,
 * and set the step's current answer from the attempt that finished it (or
 * clear it when the step did not succeed).
 */
export function settleStepAnswer(state, runtime, action, result, firstOrdinal = 0) {
  const attempts = state.attempts.filter((item) => item.actionId === action.id && item.ordinal > firstOrdinal);
  for (const attempt of attempts) recordFlags(attempt, action);
  const last = attempts.findLast((item) => item.status === 'succeeded');
  if (result?.ok && action.answer !== undefined && last?.answer?.ok) {
    runtime.answer = { attemptId: last.id, value: JSON.parse(JSON.stringify(last.answer.value)) };
  } else delete runtime.answer;
}

/**
 * What a dependent step is told about one dependency's answer, beside its
 * output file in the task's dependency artifacts: `{answer: {attemptId, file}}`
 * naming the checked answer file of a dependency that declares an answer
 * (`{answer: null}` when it has no checked answer), and `{}` for a dependency
 * that declares none, so v2 tasks keep their bytes. The file, not the value:
 * the task stays small and the worker reads what it needs.
 */
export function dependencyAnswerField(state, declared, runtime) {
  if (declared?.answer === undefined) return {};
  const current = runtime?.answer;
  if (!current) return { answer: null };
  const file = state.attempts.find((attempt) => attempt.id === current.attemptId)?.answer?.file ?? null;
  return { answer: { attemptId: current.attemptId, file } };
}

/**
 * The result envelope's `answer` for one step: present only on a step that
 * declares an answer (so v2 and answer-less envelopes keep their shape), the
 * step's current checked answer `{attemptId, value}`, or null when no attempt
 * produced a valid one.
 */
export function resultAnswerField(definition, runtime) {
  if (definition?.answer === undefined) return {};
  const current = runtime?.answer;
  return { answer: current ? { attemptId: current.attemptId, value: JSON.parse(JSON.stringify(current.value)) } : null };
}

/** The largest answer (its JSON, in bytes) the result summary and text print in full. */
export const SUMMARY_ANSWER_BYTES = 1024;

/**
 * A result action's answer as `runs result --summary` carries it: the value
 * when its JSON is at most SUMMARY_ANSWER_BYTES, `answerBytes` when it is
 * larger (the full result holds it), null when the step declared an answer
 * but none was checked, and nothing when it declared none.
 */
export function summaryAnswerField(answer) {
  if (answer === undefined) return {};
  if (answer === null) return { answer: null };
  const bytes = Buffer.byteLength(JSON.stringify(answer.value), 'utf8');
  return bytes <= SUMMARY_ANSWER_BYTES ? { answer: answer.value } : { answerBytes: bytes };
}

/** One `# answer  <step>  <json>` line per result action that declared an answer. */
export function resultAnswerLines(actions, token) {
  const lines = [];
  for (const action of actions ?? []) {
    if (action?.answer === undefined) continue;
    if (action.answer === null) { lines.push(`# answer  ${action.id}  none checked`); continue; }
    const text = JSON.stringify(action.answer.value);
    lines.push(Buffer.byteLength(text, 'utf8') <= SUMMARY_ANSWER_BYTES
      ? `# answer  ${action.id}  ${text}`
      : `# answer  ${action.id}  ${Buffer.byteLength(text, 'utf8')} bytes; read it with bullswarm workflow runs result ${token} --json`);
  }
  return lines;
}

/** The issue with a result action's `answer`, or null when it is well formed. */
export function resultAnswerIssue(value, name) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) return `${name}.answer must be null or an object`;
  const keys = Object.keys(value).sort().join(',');
  if (keys !== 'attemptId,value') return `${name}.answer must hold exactly attemptId and value`;
  if (typeof value.attemptId !== 'string' || !value.attemptId) return `${name}.answer.attemptId must be a non-empty string`;
  return null;
}

const SUMMARY_CHARS = 120;

/**
 * The one-line answer summary `watch` prints under a finished v3 step: the
 * checked answer of the latest succeeded attempt finished by `committedAt`,
 * as compact JSON cut to 120 characters. Null for a step that declares no
 * answer or has no checked one, so v2 lines never change.
 */
export function answerSummaryOf(state, actionId, committedAt = null) {
  const definition = (state?.program?.actions ?? []).find((action) => action.id === actionId);
  if (definition?.answer === undefined) return null;
  const at = Date.parse(committedAt ?? '');
  const attempt = (state.attempts ?? []).findLast((entry) => entry.actionId === actionId && entry.status === 'succeeded'
    && entry.answer?.ok === true && (!Number.isFinite(at) || !(Date.parse(entry.finishedAt ?? '') > at)));
  if (!attempt || attempt.answer.value === undefined) return null;
  const chars = [...JSON.stringify(attempt.answer.value)];
  return chars.length > SUMMARY_CHARS ? `${chars.slice(0, SUMMARY_CHARS - 1).join('')}…` : chars.join('');
}
