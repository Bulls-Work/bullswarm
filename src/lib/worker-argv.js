// How a connector's worker is started: its argv (task file, cwd, model,
// reasoning and conversation arguments substituted into the connector's
// command, and the follow-up turn's), and its environment.

import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appliedReasoningLevel, reasoningArgs } from './reasoning.js';
import { toolPath } from './tool-version.js';

const BULLSWARM_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

// Every placeholder is replaced in one pass with a function replacer, so a
// value is inserted literally: JavaScript's replacement patterns ($&, $', $`,
// $$) in it are not expanded and it is never rescanned for another name.
function fillPlaceholders(text, values) {
  return text.replace(/\{(\w+)\}/g, (whole, name) => (
    Object.hasOwn(values, name) ? String(values[name]) : whole
  ));
}

// The path the operating system sees (macOS /tmp is /private/tmp): a lock
// outside the tool compares real paths. A path that does not exist stays as given.
function realPath(path) {
  try { return realpathSync(path); } catch { return resolve(path); }
}

export function substituteArgv(cmdTemplate, { taskFile, cwd }, tool = null) {
  // {taskDir}: the run folder holding the task file (a read-only worker's second folder).
  const values = { taskFile, bullswarmDir: BULLSWARM_DIR, cwd, ...(taskFile ? { taskDir: dirname(taskFile) } : {}) };
  // {toolPath}: the one program file a macOS lock lets start; the bare name when it is not found, which no lock lets start.
  if (tool) values.toolPath = toolPath(tool) ?? tool;
  // {home}, {realCwd}, {realTaskDir}: for a macOS lock (agy's readOnly.cmd).
  if (cmdTemplate.some((a) => /\{(?:home|realCwd|realTaskDir)\}/.test(a))) {
    values.home = realPath(homedir());
    if (cwd) values.realCwd = realPath(cwd);
    if (taskFile) values.realTaskDir = realPath(dirname(taskFile));
  }
  return cmdTemplate.map((a) => fillPlaceholders(a, values));
}

function substituteFollowUpArgv(cmdTemplate, { taskFile, cwd, sessionId, prompt }) {
  const values = { taskFile, bullswarmDir: BULLSWARM_DIR, cwd, sessionId, prompt };
  return cmdTemplate.map((arg) => fillPlaceholders(String(arg), values));
}

export function followUpArgv(connector, { taskFile, cwd, sessionId, prompt }) {
  const followUp = connector.conversation?.followUp;
  if (!Array.isArray(followUp?.cmd) || !followUp.cmd.length || !sessionId) return null;
  const argv = substituteFollowUpArgv(followUp.cmd, { taskFile, cwd, sessionId, prompt });
  const streamArgs = Array.isArray(followUp.eventStreamArgs)
    ? followUp.eventStreamArgs
    : (connector.eventStream?.args ?? []);
  return argv.concat(streamArgs.map(String));
}

/**
 * Build the argv this connector is spawned with.
 *
 * `reasoning` is the resolved record from resolveReasoningLevel (or a bare
 * level string). Its level is appended exactly like the model flag — after
 * the model and the conversation arguments, before the event-stream args —
 * and nothing is appended when the resolver applied no level.
 */
/**
 * The connector a step runs on. A step that asks for connected tools
 * (`action.connectedTools`) runs without the arguments its connector lists in
 * `connectedTools.offArgs`; any other step runs the connector as it is.
 */
export function connectorForStep(connector, action) {
  if (action?.readOnly === true) return lockedConnector(connector);
  const off = connector?.connectedTools?.offArgs;
  if (action?.connectedTools !== true || !Array.isArray(off) || !Array.isArray(connector.spawn?.cmd)) return connector;
  return { ...connector, spawn: { ...connector.spawn, cmd: connector.spawn.cmd.filter((arg) => !off.includes(arg)) } };
}

/**
 * A read-only step (`action.readOnly`) starts with the connector's locked
 * command (`readOnly.cmd`), never its normal one, and has no follow-up of its
 * own (a follow-up would start unlocked). A connector without the block
 * throws: the step must never start a worker with full rights.
 */
function lockedConnector(connector) {
  const cmd = connector?.readOnly?.cmd;
  if (!Array.isArray(cmd) || !cmd.length) {
    throw new Error(`${connector?.name ?? 'this pool'} has no read-only mode (not offered); a read-only step is never started without it`);
  }
  const conversation = connector.conversation ? { ...connector.conversation } : connector.conversation;
  if (conversation) delete conversation.followUp;
  // The block's own rules for a reply that hit the output limit (watch.js, D6).
  const cutOff = connector.readOnly.cutOff;
  const eventStream = cutOff ? { ...(connector.eventStream ?? {}), stopReason: cutOff } : connector.eventStream;
  return { ...connector, spawn: { ...(connector.spawn ?? {}), cmd: [...cmd] }, conversation, eventStream, readOnlyStarted: true };
}

export function argvWithModel(connector, paths, model = null, conversation = null, reasoning = null) {
  const argv = substituteArgv(connector.spawn.cmd, paths, connector.readOnlyStarted ? connector.readOnly?.tool : null);
  if (model && connector.modelSelection?.flag) {
    const flag = connector.modelSelection.flag;
    const index = argv.indexOf(flag);
    if (index >= 0) {
      if (index + 1 < argv.length) argv[index + 1] = model;
      else argv.push(model);
    } else {
      argv.push(flag, model);
    }
  }
  if (conversation?.sessionId && connector.conversation) {
    const template = conversation.resume
      ? connector.conversation.resumeArgs
      : connector.conversation.newArgs;
    argv.push(...(template ?? []).map((arg) => fillPlaceholders(String(arg), { sessionId: conversation.sessionId })));
  }
  const reasoningLevel = appliedReasoningLevel(reasoning);
  const suffix = connector.reasoning?.modelSuffix;
  if (reasoningLevel && typeof suffix === 'string' && suffix.includes('{level}')) {
    // opencode 2.x takes the level inside the model value
    // (`--model provider/model#variant`); its 1.x `--variant` flag is gone.
    // The level goes on the model the argv already carries; with no model
    // flag there is nothing to attach it to, so nothing is added.
    const modelFlag = connector.modelSelection?.flag;
    const index = typeof modelFlag === 'string' && modelFlag ? argv.indexOf(modelFlag) : -1;
    if (index >= 0 && index + 1 < argv.length) {
      const marker = suffix.slice(0, suffix.indexOf('{level}'));
      const value = String(argv[index + 1]);
      const cut = marker ? value.lastIndexOf(marker) : -1;
      argv[index + 1] = `${cut >= 0 ? value.slice(0, cut) : value}${suffix.replaceAll('{level}', reasoningLevel)}`;
    }
  } else if (reasoningLevel) {
    const flag = connector.reasoning?.flag;
    const index = typeof flag === 'string' && flag ? argv.indexOf(flag) : -1;
    if (index >= 0) {
      // Replace-or-append, like the model flag: a connector template that
      // already pins a level must end up with ONE level, not two.
      if (index + 1 < argv.length) argv[index + 1] = reasoningLevel;
      else argv.push(reasoningLevel);
    } else {
      argv.push(...reasoningArgs(connector, reasoningLevel));
    }
  }
  argv.push(...(connector.eventStream?.args ?? []));
  return argv;
}

/**
 * `env` with a pool's own settings applied: its `env` values set, then every
 * name in its `unsetEnv` removed. Removal is how a pool says "run without
 * this variable", which a set value cannot say (claude-code's default home
 * needs CLAUDE_CONFIG_DIR absent, not empty). Every place that launches a
 * pool's CLI goes through this, so the worker and model discovery see the
 * same environment.
 */
export function withPoolEnv(env, connector) {
  const out = { ...(env ?? {}), ...(connector?.env ?? {}) };
  for (const key of connector?.unsetEnv ?? []) delete out[key];
  return out;
}

/**
 * The environment a worker runs with, lowest precedence first:
 * - this process's environment;
 * - the caller's (`callerEnv`, usually a full copy of the parent's);
 * - the pool's own settings (`connector.env`), which say which account the
 *   pool bills, such as claude-code's CLAUDE_CONFIG_DIR. They must win over
 *   the caller's copy: a caller running under one Claude home used to send
 *   every claude-code pool to that one account. Names in the pool's
 *   `unsetEnv` are then removed, whichever layer set them;
 * - Bullswarm's own keys from the caller (`BULLSWARM_*`, among them the
 *   BULLSWARM_DEPTH recursion guard), which no pool setting may override;
 * - PWD, always the spawned directory (a stale PWD is the wrong-repo hazard).
 */
export function workerEnv(connector, callerEnv = {}, cwd = process.cwd(), base = process.env) {
  const caller = callerEnv ?? {};
  const own = Object.fromEntries(Object.entries(caller).filter(([key]) => key.startsWith('BULLSWARM_')));
  return { ...withPoolEnv({ ...base, ...caller }, connector), ...own, PWD: cwd };
}
