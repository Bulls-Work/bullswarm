import type { BullswarmLane, BullswarmPool } from '../types'

/** The Agent tool's arguments as the tool.call event carries them. */
export type AgentArgs = {
  prompt?: unknown
  description?: unknown
  subagent_type?: unknown
  isolation?: unknown
  run_in_background?: unknown
  fork?: unknown
  model?: unknown
}

/**
 * Which bullswarm lane a subagent type maps to; a missing entry keeps it
 * in-session. General subagents go to analyze: a build run must change a
 * file (run-step.js), so a subagent that only answers would fail
 * `not-produced` there, and a routed subagent's value is its answer.
 */
const LANE_OF: Record<string, BullswarmLane> = {
  '': 'analyze',
  'general-purpose': 'analyze',
  claude: 'analyze',
  Explore: 'analyze',
  Plan: 'analyze',
}

/**
 * Whether Agent calls may leave the session. Off until the person turns it
 * on: a routed helper runs with the account's rights. `stored` is the saved
 * choice, or undefined when none was ever made.
 */
export function routingOn(stored: unknown): boolean {
  return stored === true
}

/**
 * Whether a `/bullswarm on` was the person's own: typed at the prompt, sent
 * from their phone or web client, or given to `claude -p`. Claude Code stamps
 * where a command came from; another plugin, another session, a schedule or
 * an unknown source does not count.
 */
export function byPerson(origin: { kind?: string } | undefined): boolean {
  return origin?.kind === 'composer' || origin?.kind === 'bridge' || origin?.kind === 'sdk'
}

/**
 * What the model's own `route` tool may do: turn routing off, never on. Text
 * in a file or page could talk the model into it, so only the person turns
 * routing on, with `/bullswarm on`.
 */
export function routeToolAnswer(args: { on?: unknown }, routing: boolean): { turnOff: boolean; result: string } {
  if (args.on === false)
    return { turnOff: true, result: 'bullswarm auto-route is now off: subagents run in-session (the person can type /bullswarm on).' }
  return {
    turnOff: false,
    result: routing
      ? 'bullswarm auto-route is already on.'
      : 'bullswarm auto-route stays off: only the person can turn it on. Ask them to type /bullswarm on.',
  }
}

export type RouteDecision =
  | { route: true; lane: BullswarmLane; task: string }
  | { route: false; reason: string }

/**
 * Decides whether an Agent call may leave the session: only plain subagent
 * types, with a text prompt, not forked, not background, not isolated.
 */
export function decide(args: AgentArgs, pools: readonly BullswarmPool[]): RouteDecision {
  const type = typeof args.subagent_type === 'string' ? args.subagent_type : ''
  const lane = LANE_OF[type]
  if (!lane) return { route: false, reason: `subagent_type ${type} stays in-session` }
  if (typeof args.prompt !== 'string' || !args.prompt.trim())
    return { route: false, reason: 'no prompt text' }
  if (args.fork === true) return { route: false, reason: 'forked agents need this conversation' }
  if (args.run_in_background === true)
    return { route: false, reason: 'background agents report back later' }
  if (typeof args.isolation === 'string' && args.isolation)
    return { route: false, reason: `isolation ${args.isolation} is a session feature` }

  const candidates = pools.filter(
    p => p.enabled && !p.quarantine && p.name !== 'claude-code',
  )
  if (candidates.length === 0)
    return { route: false, reason: 'no enabled, unquarantined delegate pool' }

  return { route: true, lane, task: args.prompt }
}

/**
 * Writes the task to a new owner-only temporary file (mktemp makes it 0600
 * and umask 077 keeps it so) and prints its path. The task arrives on
 * standard input, so it never stands on a command line.
 */
export const TASK_FILE_ARGV: readonly string[] = [
  'sh',
  '-c',
  'umask 077 && f=$(mktemp "${TMPDIR:-/tmp}/bullswarm-task.XXXXXX") && cat > "$f" && printf %s "$f"',
]

/** Deletes the task file once the run is over, also after a failure. */
export function removeTaskFileArgv(path: string): string[] {
  return ['rm', '-f', '--', path]
}

/**
 * The argv `$.process.run` spawns; no shell, the task in an owner-only file
 * (`--task-file`), never on the command line. `--no-retry`: the mod's process
 * budget holds one attempt, and a failed run already falls back to running
 * the subagent in-session.
 */
export function argvOf(input: {
  lane: BullswarmLane
  cwd: string
  taskFile: string
  timeoutSec: number
}): string[] {
  return [
    'bullswarm',
    'run',
    '--lane',
    input.lane,
    '--add-dir',
    input.cwd,
    '--json',
    '--no-retry',
    '--timeout',
    String(input.timeoutSec),
    '--task-file',
    input.taskFile,
  ]
}
