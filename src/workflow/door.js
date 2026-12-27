// The look `bullswarm run` takes before it starts anything: when every pool
// the job may use is full, held or closed, it is refused here and no run is
// recorded (evaluation of 27 Dec 2026: 1,902 such runs in two weeks counted
// as failed work, one job asked 64 times).
import { callerIdentity } from '../lib/caller.js';
import { noWaitRefusal } from '../lib/caps.js';
import { BRAKE_AT, BRAKE_MS, REPEAT_AT, recordRefusal } from '../lib/refusals.js';
import { runStepProgram } from '../lib/run-step.js';
import { previewStepPick, waitsForCool } from './pick-preview.js';
import { normaliseProgramV3 } from './program-v3.js';

/** The exit code of a refused job, as `bullswarm place` uses it when nothing qualifies. */
export const REFUSED_EXIT = 3;

const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * The refusal as a verdict, or null when the job may start: some pool can take
 * it, or a real run would wait for one (a slot, a short cool-off, the caller's
 * own cap), or the job names something no pool offers, which the run explains
 * itself. A fault in the look also lets the job start.
 */
export async function refusedAtDoor({ home, request, pools, coreState, sleep = wait, now = Date.now() }) {
  const caller = callerIdentity();
  let seen;
  try {
    if (noWaitRefusal(home, caller)) return null;
    const [action] = normaliseProgramV3(runStepProgram(request)).steps;
    const look = { action, pools, targetDir: request.targetDir, now };
    seen = await previewStepPick({ ...look, bullswarmDir: home, coreState, runReasoning: request.reasoning });
    if (seen.ok || !seen.shut || waitsForCool(look)) return null;
  } catch { return null; }
  const { failureKind, retryAfter, opens } = seen;
  const asked = recordRefusal(home, { request, caller, failureKind, retryAfter }, now);
  const repeated = asked.job >= REPEAT_AT || asked.caller >= BRAKE_AT;
  // A program in a tight loop is slowed down here. Only a refusal waits: a
  // job that has room was let through above.
  if (Math.max(asked.job, asked.caller) >= BRAKE_AT) await sleep(BRAKE_MS);
  return {
    ok: false, refused: true, why: seen.why, failureKind, retryAfter, opens, refusals: asked,
    ...(repeated ? { stopAsking: true } : {}),
    runId: null, shortId: null, pool: null, model: null, pick: { pool: null, model: null, command: null },
    answer: null, answerCheck: null, notDone: null, attempts: 0, outFile: null, taskFile: null,
  };
}
