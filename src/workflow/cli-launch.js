// Starting a run's kernel from the CLI: in this process (executeGoalDocument,
// which prints the outcome), or as a detached child for a new run or a
// resume, waiting until the child holds the run and then printing how to
// watch it.

import { existsSync, readFileSync, writeFileSync, mkdirSync, openSync, closeSync, fstatSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { newRunId, isProcessAlive } from './short-id.js';
import { isProgramV3 } from './program-v3.js';
import {
  parkedFailures, programControl, v3LaunchInstruction, waitingDocument, waitingOutcomeLines,
} from './gates-loops.js';
import { v2PlannerMode } from './v2-state.js';
import { runV2AutonomousWorkflow } from './v2-runtime.js';
import { formatV2HandbackLines, formatV2ProofLine, summarizeV2Result } from './v2-outcome.js';
import { BULLSWARM_DIR } from './cli-run-lookup.js';
import { callerIdentity } from '../lib/caller.js';
import { makeOwnerOnlyDir } from '../lib/private-dir.js';
import { terminalText } from '../lib/terminal-text.js';

export async function executeGoalDocument({ doc, pools, opts, runId, resumeRunId, initialPlannerResponse = null, advisories = null, caller = null }) {
  const result = await runV2AutonomousWorkflow({
    bullswarmDir: BULLSWARM_DIR(), goalDocument: doc, pools, runId, resumeRunId, initialPlannerResponse, caller,
  });
  if (!result.result && result.state?.lifecycle?.status === 'interrupted') {
    const interrupted = { action: 'workflow-interrupted', runId: result.runId, shortId: result.shortId, status: 'interrupted', next: `bullswarm workflow goal --resume ${result.shortId ?? result.runId}` };
    if (opts.json) console.log(JSON.stringify(interrupted, null, 2));
    else if (!opts.quiet) console.log(`workflow ${result.shortId ?? result.runId} interrupted; edits retained. Resume with: ${interrupted.next}`);
    return 130;
  }
  // A v3 run parked at a gate or an out-of-rounds loop (gates-loops.js).
  if (!result.result && result.waiting) {
    const failed = parkedFailures(result.state);
    const document = waitingDocument({ runId: result.runId, shortId: result.shortId, waitingFor: result.waiting, failed });
    if (opts.json) console.log(JSON.stringify(document, null, 2));
    else if (!opts.quiet) console.log(waitingOutcomeLines(result.shortId ?? result.runId, result.waiting, failed).join('\n'));
    return 0;
  }
  if (!result.result && result.paused) {
    const token = result.shortId ?? result.runId;
    const paused = { action: 'workflow-paused', runId: result.runId, shortId: result.shortId, status: 'paused', mode: result.paused.mode, next: `bullswarm workflow resume ${token}` };
    if (opts.json) console.log(JSON.stringify(paused, null, 2));
    else if (!opts.quiet) console.log(`workflow ${token} paused; nothing new starts until: ${paused.next}`);
    return 0;
  }
  if (opts.json) console.log(JSON.stringify(advisories ? { ...result.result, advisories } : result.result, null, 2));
  else if (!opts.quiet) for (const line of goalResultLines(result, doc)) console.log(line);
  return result.result.status === 'completed' ? 0 : 1;
}

/** The text a foreground `workflow goal` prints when its run ends. */
export function goalResultLines(result, doc) {
  const lines = [`workflow ${result.shortId ?? result.runId} ${result.result.status}; result: bullswarm workflow runs result ${result.shortId ?? result.runId} --json`];
  if (result.result.executionMode === 'program') {
    if (!isProgramV3(result.state?.program)) lines.push(`verification: ${result.result.verified ? 'all mandatory requirements have passing evidence' : 'not independently verified; inspect action outputs and evidence'}`);
    lines.push(`workspace: ${result.result.workspace?.cwd ?? doc?.intent?.cwd}`);
  }
  // The reason and the step lines carry worker text: printed without
  // control characters or keys.
  lines.push(`reason: ${terminalText(result.result.reason)}`);
  const summary = summarizeV2Result(result.result, result.state, { runDir: result.runDir });
  const proofLine = formatV2ProofLine(summary);
  if (proofLine) lines.push(terminalText(proofLine));
  for (const line of formatV2HandbackLines(summary)) lines.push(terminalText(line));
  return lines;
}

function spawnDetachedGoalChild(goalDir, argv, cwd) {
  const stdoutPath = join(goalDir, 'stdout.log');
  const stderrPath = join(goalDir, 'stderr.log');
  const stdoutFd = openSync(stdoutPath, 'a');
  const stderrFd = openSync(stderrPath, 'a');
  let child;
  // Spawn failures (a cwd removed since launch, an unusable node binary) are
  // reported as an 'error' event, not thrown; without a listener they would
  // crash this process after state was already mutated. stderrStart marks
  // where this child's own stderr begins in the shared log.
  const launch = { child: null, stdoutPath, stderrPath, stderrStart: fstatSync(stderrFd).size, error: null, exited: false };
  try {
    child = spawn(process.execPath, [resolve(process.argv[1]), ...argv], {
      cwd,
      env: { ...process.env },
      detached: true,
      stdio: ['ignore', stdoutFd, stderrFd],
    });
    child.once('error', (err) => { launch.error = err; });
    // A child that exits ends the launch's wait for its state.json at once.
    child.once('exit', () => { launch.exited = true; });
    child.unref();
  } finally {
    closeSync(stdoutFd);
    closeSync(stderrFd);
  }
  launch.child = child;
  return launch;
}

// A failed spawn leaves child.pid undefined and emits its 'error' on a later
// tick: a caller whose wait returned without yielding (an undefined pid is
// never alive) would read no error yet. Wait one turn of the event loop first.
async function assertDetachedChildLaunched(launch, runId) {
  if (launch.child?.pid === undefined && !launch.error) await new Promise((done) => setImmediate(done));
  if (!launch.error && launch.child?.pid !== undefined) return;
  throw new Error(`could not launch the detached kernel for ${runId}: ${launch.error?.message ?? 'the process did not start'}; resume it manually with bullswarm workflow goal --resume ${runId}`);
}

// The child's last message in its stderr log, or null: stack frames and the
// `Node.js v…` footer an uncaught exception ends with are skipped.
function childStderrLine(launch) {
  try {
    const lines = readFileSync(launch.stderrPath).subarray(launch.stderrStart ?? 0).toString('utf8').split('\n')
      .map((line) => line.trimEnd()).filter((line) => line && !/^\s+at /.test(line) && !/^Node\.js v\d/.test(line));
    return lines.at(-1) ?? null;
  } catch { return null; } // the log is context for an error already being reported
}

// A relaunched run already has state.json, still naming the kernel that
// stopped. Until the new kernel records itself, a watcher started next would
// see that dead pid and call the run interrupted, so wait for the handover,
// or for the child to die (launchDetachedResume then reports it).
async function waitForKernelTakeover(runId, pid, { attempts = 400 } = {}) {
  const statePath = join(BULLSWARM_DIR(), 'workflows', runId, 'state.json');
  let state = null;
  for (let i = 0; i < attempts; i++) {
    try { state = JSON.parse(readFileSync(statePath, 'utf8')); } catch { /* atomic state write in progress */ }
    if (state?.runner?.pid === pid) return state;
    if (!isProcessAlive(pid)) {
      // It may have taken over and exited since the read above.
      try { state = JSON.parse(readFileSync(statePath, 'utf8')); } catch { /* keep the last read */ }
      return state;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  }
  return state;
}

// How long a launch waits at most for the detached child's first state.json.
// The child writes it after the run's first setup, which can take a minute
// or more (a slow host, a program's first turn); 0.38.21 waited 10 s and
// returned before it, so a watch started at once found no state.
export const LAUNCH_STATE_WAIT_MS = 5 * 60_000;

/**
 * Wait for the detached child's state.json, for as long as the child lives,
 * at most `limitMs`. Returns the state, or null when the child exited first
 * or the limit passed (the launch then reports status `starting`). The clock,
 * the sleep and the child's liveness are injectable for tests.
 */
export async function waitForRunState(runId, {
  bullswarmDir = BULLSWARM_DIR(), childAlive = () => true, limitMs = LAUNCH_STATE_WAIT_MS,
  intervalMs = 25, now = Date.now, sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms)),
} = {}) {
  const statePath = join(bullswarmDir, 'workflows', runId, 'state.json');
  const readState = () => {
    if (!existsSync(statePath)) return null;
    try { return JSON.parse(readFileSync(statePath, 'utf8')); } catch { return null; /* atomic state write in progress */ }
  };
  const deadline = now() + limitMs;
  for (;;) {
    const state = readState();
    if (state) return state;
    // One last read after the child is gone: it may have written and exited.
    if (!childAlive()) return readState();
    if (now() >= deadline) return null;
    // Poll quickly at first (most launches publish within a second), then
    // settle to a slower poll for a long start.
    await sleep(now() - (deadline - limitMs) < 10_000 ? intervalMs : 250);
  }
}

function goalObserveCommands(token, { callerPlanner = false, v3 = false } = {}) {
  return {
    watch: `bullswarm workflow watch ${token}${v3 ? ' --until trouble' : ''}`,
    summary: `bullswarm workflow runs show ${token}`,
    result: `bullswarm workflow runs result ${token} --json`,
    dashboard: `bullswarm workflow tui ${token}`,
    inspect: `bullswarm workflow tui --json ${token}`,
    events: `bullswarm workflow events --json ${token} --after 0`,
    steer: `bullswarm workflow steer ${token} --message "<guidance>"`,
    cancel: `bullswarm workflow cancel ${token} --json`,
    ...(callerPlanner && v3 ? { add: `bullswarm workflow add ${token} --steps part.json` } : {}),
    ...(callerPlanner && !v3 ? { plan: `bullswarm workflow plan export ${token} --out plan.json` } : {}),
  };
}

export async function launchDetachedResume(doc, runId, opts) {
  const goalDir = join(BULLSWARM_DIR(), 'goals', runId);
  makeOwnerOnlyDir(goalDir);
  const spawned = spawnDetachedGoalChild(goalDir, [
    'workflow', 'goal', '--resume', runId, '--json', '--quiet',
  ], doc.intent.cwd);
  const { child, stdoutPath, stderrPath } = spawned;
  writeFileSync(join(goalDir, 'launcher.json'), `${JSON.stringify({
    schemaVersion: 'bullswarm.goal.launcher.v2',
    runId,
    pid: child.pid,
    launchedAt: new Date().toISOString(),
    resume: true,
    stdoutPath,
    stderrPath,
  }, null, 2)}\n`);
  const state = await waitForKernelTakeover(runId, child.pid);
  await assertDetachedChildLaunched(spawned, runId);
  // A child that is gone without ever recording itself as the runner never
  // became the kernel (another kernel holds the lease, the state is invalid).
  if (state?.runner?.pid !== child.pid && !detachedChildAlive(spawned)) {
    throw new Error(`the kernel relaunched for ${runId} exited before it took over the run: ${childStderrLine(spawned) ?? 'it printed nothing'}; its log: ${stderrPath}`);
  }
  const token = state?.shortId ?? runId;
  const control = programControl(state?.program);
  const launch = {
    action: 'goal-resumed',
    runId,
    shortId: state?.shortId ?? null,
    status: state?.lifecycle?.status ?? 'resuming',
    pid: child.pid,
    observe: goalObserveCommands(token, { callerPlanner: v2PlannerMode(doc) === 'caller', v3: Boolean(control) }),
    logs: { stdout: stdoutPath, stderr: stderrPath },
  };
  launch.instructions = goalLaunchInstructions(launch.observe, control && { control, token });
  return launch;
}

// Whether the detached child can still write its state.json: it did not fail
// to spawn, has not exited, and its pid is alive.
export function detachedChildAlive(spawned, { processAlive = isProcessAlive } = {}) {
  return !spawned.error && !spawned.exited && processAlive(spawned.child?.pid);
}

// spawnChild, waitForState and processAlive are injectable for tests, so a
// test exercises the launch without spawning a kernel.
export async function launchDetachedGoal(doc, opts, {
  initialPlannerResponse = null, advisories = null,
  spawnChild = spawnDetachedGoalChild, waitForState = waitForRunState, processAlive = isProcessAlive,
} = {}) {
  const runId = newRunId();
  const goalDir = join(BULLSWARM_DIR(), 'goals', runId);
  makeOwnerOnlyDir(goalDir);
  const requestPath = join(goalDir, 'request.json');
  writeFileSync(requestPath, `${JSON.stringify({
    schemaVersion: 'bullswarm.goal.request.v2',
    runId,
    document: doc,
    ...(initialPlannerResponse ? { initialPlannerResponse } : {}),
    // The detached child starts in the goal's cwd, so the launching
    // process's identity (pane, session, cwd) travels in the request.
    caller: callerIdentity(),
  }, null, 2)}\n`);

  const spawned = spawnChild(goalDir, [
    'workflow', 'goal',
    '--request', requestPath,
    '--run-id', runId,
    '--json', '--quiet',
  ], doc.intent.cwd);
  const { child, stdoutPath, stderrPath } = spawned;
  writeFileSync(join(goalDir, 'launcher.json'), `${JSON.stringify({
    schemaVersion: 'bullswarm.goal.launcher.v2',
    runId,
    pid: child.pid,
    launchedAt: new Date().toISOString(),
    requestPath,
    stdoutPath,
    stderrPath,
  }, null, 2)}\n`);

  const state = await waitForState(runId, {
    childAlive: () => detachedChildAlive(spawned, { processAlive }),
  });
  await assertDetachedChildLaunched(spawned, runId);
  const callerPlanner = v2PlannerMode(doc) === 'caller';
  const token = state?.shortId ?? runId;
  const control = programControl(initialPlannerResponse);
  const launch = {
    action: 'goal-launched',
    runId,
    shortId: state?.shortId ?? null,
    status: state?.lifecycle?.status ?? 'starting',
    pid: child.pid,
    goal: doc.intent.goal,
    cwd: doc.intent.cwd,
    plannerMode: callerPlanner ? 'caller' : 'dispatched',
    requestedOrchestrator: callerPlanner ? 'caller' : (doc.config?.plannerRouting?.preferredPool ?? doc.config?.plannerRouting?.pool ?? 'auto'),
    // Run-wide reasoning depth, echoed so the caller can see what its
    // per-action `reasoning` fields will be overriding. null = not overridden.
    reasoning: {
      worker: doc.config?.workerRouting?.reasoning ?? null,
      planner: doc.config?.plannerRouting?.reasoning ?? null,
    },
    observe: goalObserveCommands(token, { callerPlanner, v3: Boolean(control) }),
    logs: { stdout: stdoutPath, stderr: stderrPath },
    ...(advisories ? { advisories } : {}),
    ...(opts.verifyRoundsMeaning ? { verifyRoundsMeaning: opts.verifyRoundsMeaning } : {}),
  };
  launch.instructions = goalLaunchInstructions(launch.observe, control && { control, token });
  if (!opts.silentLaunch && opts.json) console.log(JSON.stringify(launch, null, 2));
  else if (!opts.silentLaunch) {
    printGoalLaunchInstructions(launch);
  }
  return launch;
}

function goalLaunchInstructions(observe, v3 = null) {
  return {
    // A v3 run: work is added, and the run says where it stops (gates-loops.js).
    ...(observe.add ? { callerPlanner: v3LaunchInstruction(v3?.control, v3?.token) } : {}),
    ...(observe.plan ? {
      callerPlanner: {
        purpose: 'Change the running plan at any time: export it, edit it, then plan revise. The run never waits for you; when it finishes, its result hands back whatever is left.',
        command: observe.plan,
      },
    } : {}),
    agentInspect: {
      purpose: 'Obtain a machine-readable snapshot for an agentic caller.',
      command: observe.inspect,
    },
    watch: {
      purpose: observe.add ? 'Stay quiet until you are needed: a gate waits, a loop runs out of rounds, a step needs you, or the run ends.' : 'Follow low-noise semantic progress until the workflow is terminal.',
      command: observe.watch,
    },
    humanTui: {
      purpose: 'Open the interactive Phase → Agent → Activity browser; q detaches safely.',
      command: observe.dashboard,
    },
    result: {
      purpose: observe.add ? 'After it finishes, obtain the stable result: each step\'s facts and checked answer, and a handback of anything left with your options.' : 'After it finishes, obtain the stable result: verification, and a handback of anything left with your options (continue, retry, take over, restart).',
      command: observe.result,
    },
    cancel: {
      purpose: 'Stop the run cooperatively; a paused run is finalized immediately.',
      command: observe.cancel,
    },
  };
}

export function printGoalLaunchInstructions(launch) {
  console.log(`workflow ${launch.shortId ?? launch.runId} continues independently; next commands:`);
  for (const [name, instruction] of Object.entries(launch.instructions)) {
    console.log(`  ${name.padEnd(13)} ${instruction.command}`);
    console.log(`                 ${instruction.purpose}`);
  }
}
