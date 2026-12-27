#!/usr/bin/env node
// bullswarm MCP server — exposes run/health/pools over stdio JSON-RPC 2.0.
// One implementation; every MCP client (Claude Code, Codex, Cursor, …)
// can offload without shell plumbing.

import { createInterface } from 'node:readline';
import { main } from '../src/cli.js';
import { withJsonUsageErrors } from '../src/lib/json-usage-error.js';
import { getVersion } from '../src/lib/version.js';

const VERSION = getVersion();

const TOOLS = [
  {
    name: 'bullswarm_run',
    description:
      'Offload a task to the best available coding-agent pool as a one-step workflow, routed by quota pace and judged by facts. Returns a verdict: ok=true means read outFile; ok=false means the why field names the failure and failureKind its kind; runId names the recorded run; refused=true means no pool had room and nothing started: do not ask again before retryAfter. The worker runs with your account\'s rights in every lane; analyze only asks it not to change files.',
    inputSchema: {
      type: 'object',
      properties: {
        lane: { type: 'string', enum: ['analyze', 'build', 'chore'] },
        task: { type: 'string', description: 'The task text to delegate.' },
        addDir: { type: 'string', description: 'Target repository directory.' },
        timeout: { type: 'number' },
      },
      required: ['lane', 'task'],
    },
  },
  {
    name: 'bullswarm_health',
    description:
      'Re-judge the outputs saved before 0.37.0 against their verdicts; report verify-gate failures. Newer runs are not read.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'bullswarm_pools',
    description: 'Show the meter state and pace position of each pool.',
    inputSchema: { type: 'object', properties: {} },
  },
];

function write(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function result(id, r) {
  write({ jsonrpc: '2.0', id, result: r });
}

let inputClosed = false;
let pendingCalls = 0;

function exitWhenDrained() {
  // Exit once stdout has flushed: a reply over a pipe's 64 KB buffer is still
  // being written when the last call settles, and exiting at once cut it off
  // before its newline (the pools reply crossed 64 KB in 0.38.8).
  if (inputClosed && pendingCalls === 0) process.stdout.write('', () => process.exit(0));
}

// Calls run one at a time: each swaps the process-wide console.log to capture
// its verb's output, and the usage-error state is process-wide too, so two
// calls in flight read each other's output (two tools/call sent together came
// back as one empty verdict).
let callQueue = Promise.resolve();
function callTool(name, args) {
  const next = callQueue.then(() => runTool(name, args));
  callQueue = next.catch(() => {});
  return next;
}

async function runTool(name, args) {
  // Reuse the CLI verbs but capture stdout instead of leaking to our protocol
  // stream: swap console.log for the duration of the call.
  const chunks = [];
  const errors = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...a) => chunks.push(a.join(' '));
  // Kept, not dropped: a refusal that is not a usage error (exit 2 with an
  // empty stdout) says why only here.
  console.error = (...a) => errors.push(a.join(' '));
  try {
    const argv =
      name === 'bullswarm_run'
        ? [
            'run',
            '--lane',
            args.lane,
            '--json',
            ...(args.addDir ? ['--add-dir', args.addDir] : []),
            ...(args.timeout ? ['--timeout', String(args.timeout)] : []),
            // One value, never split, and joined with `=`: the parser takes the
            // next word as a value only when it does not start with `--`, so a
            // task that opens with a flag-shaped word must not be a separate word.
            `--prompt=${String(args.task ?? '')}`,
          ]
        : name === 'bullswarm_health'
          ? ['health']
          : ['pools', '--json'];
    // As bin/bullswarm.js does: with --json, a usage error prints its JSON object.
    const code = await withJsonUsageErrors(argv, () => main(argv));
    let parsed = null;
    try {
      parsed = JSON.parse(chunks.join('\n'));
    } catch {
      parsed = chunks.join('\n');
    }
    const stderr = errors.join('\n').trim();
    const reply = { exitCode: code, verdict: parsed, ...(code !== 0 && stderr ? { stderr } : {}) };
    return { content: [{ type: 'text', text: JSON.stringify(reply, null, 2) }] };
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
}

function handleMessage(line) {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  const { id, method, params } = msg;

  switch (method) {
    case 'initialize':
      result(id, {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'bullswarm', version: VERSION },
      });
      break;
    case 'notifications/initialized':
      break; // no response for notifications
    case 'tools/list':
      result(id, { tools: TOOLS });
      break;
    case 'tools/call':
      pendingCalls += 1;
      callTool(params.name, params.arguments ?? {})
        .then((r) => id != null && result(id, r))
        .catch((err) =>
          id != null &&
          write({
            jsonrpc: '2.0',
            id,
            error: { code: -32603, message: err?.message ?? 'internal error' },
          }),
        )
        .finally(() => {
          pendingCalls -= 1;
          exitWhenDrained();
        });
      break;
    case 'ping':
      result(id, {});
      break;
    default:
      if (id != null) {
        write({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${method}` },
        });
      }
  }
}

const rl = createInterface({ input: process.stdin });
rl.on('line', handleMessage);
rl.on('close', () => {
  inputClosed = true;
  exitWhenDrained();
});
