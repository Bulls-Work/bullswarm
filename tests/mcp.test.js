import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = join(ROOT, 'mcp/server.mjs');

function rpc(messages, timeoutMs = 8000, env = {}) {
  return new Promise((resolveP, rejectP) => {
    const child = spawn('node', [SERVER], {
      stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env },
    });
    let buf = '';
    const lines = [];
    child.stdout.on('data', (d) => {
      buf += d;
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (line.trim()) lines.push(JSON.parse(line));
      }
    });
    let stderr = '';
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', rejectP);
    child.stdin.write(messages.map((m) => `${JSON.stringify(m)}\n`).join(''));
    child.stdin.end();
    let settled = false;
    let poll;
    const finish = (value, error = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(poll);
      child.kill();
      if (error) rejectP(error);
      else resolveP(value);
    };
    const timer = setTimeout(() => {
      finish(null, new Error(`MCP timeout after ${timeoutMs}ms; received ids: ${lines.map((line) => line.id).filter((id) => id != null).join(', ') || 'none'}. stderr: ${stderr}`));
    }, timeoutMs);
    // settle early once every non-notification has a response
    poll = setInterval(() => {
      const ids = messages.filter((m) => m.id != null).map((m) => m.id);
      if (ids.every((id) => lines.some((l) => l.id === id))) {
        finish(lines);
      }
    }, 50);
  });
}

test('MCP handshake: initialize -> tools/list', async () => {
  const res = await rpc([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
  ]);
  const init = res.find((r) => r.id === 1);
  assert.equal(init.result.serverInfo.name, 'bullswarm');
  const tools = res.find((r) => r.id === 2);
  assert.deepEqual(
    tools.result.tools.map((t) => t.name),
    ['bullswarm_run', 'bullswarm_health', 'bullswarm_pools'],
  );
});

test('MCP pools tool returns structured JSON', async () => {
  // Prime an isolated meter cache so the pools call never hits the network
  // and the offline suite never writes to the user's real Bullswarm home.
  const { MeterCache } = await import('../src/meters/framework.js');
  const bullswarmHome = mkdtempSync(join(tmpdir(), 'bullswarm-mcp-'));
  try {
    const cache = new MeterCache(join(bullswarmHome, 'meters'));
    for (const p of ['codex', 'grok', 'command-code', 'claude-code']) {
      // Overwrite unconditionally: a cache older than FRESH_MS (5min) would
      // trigger live polls inside the MCP child and flake the test.
      cache.put(p, {
        captured_at: new Date().toISOString(),
        pool: p,
        five_hour: { utilization: null, resets_at: null },
        seven_day: {
          utilization: 0,
          resets_at: new Date(Date.now() + 86_400_000).toISOString(),
        },
        monthly: null,
      });
    }

    const res = await rpc([
      { jsonrpc: '2.0', id: 10, method: 'initialize', params: {} },
      {
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: { name: 'bullswarm_pools', arguments: {} },
      },
    ], 30000, {
      BULLSWARM_HOME: bullswarmHome,
      BULLSWARM_DISABLE_CLAUDE_PROFILES: '1',
    });
    const call = res.find((r) => r.id === 11);
    const payload = JSON.parse(call.result.content[0].text);
    assert.equal(payload.exitCode, 0);
    assert.ok(Array.isArray(payload.verdict.pools));
  } finally {
    rmSync(bullswarmHome, { recursive: true, force: true });
  }
}, { timeout: 40000 });

// bullswarm_run passed the task split on spaces as argv words, so a task that
// mentions a flag (`--frobnicate`) was parsed as one and the run was refused;
// and the refusal came back as `verdict: ""`, because the server swallowed
// stderr and never asked for the --json usage object. Both calls here are
// refused on the lane before any routing, so nothing is dispatched.
test('MCP run passes the task as one value and returns each usage error', async () => {
  const bullswarmHome = mkdtempSync(join(tmpdir(), 'bullswarm-mcp-'));
  try {
    const res = await rpc([
      { jsonrpc: '2.0', id: 20, method: 'initialize', params: {} },
      { jsonrpc: '2.0', id: 21, method: 'tools/call', params: { name: 'bullswarm_run', arguments: { lane: 'bogus', task: 'Explain what the --frobnicate option of ls does' } } },
      { jsonrpc: '2.0', id: 22, method: 'tools/call', params: { name: 'bullswarm_run', arguments: { lane: 'bogus2', task: 'Say hi' } } },
      // Review zai792: a task that starts with a flag-shaped word is still text.
      { jsonrpc: '2.0', id: 23, method: 'tools/call', params: { name: 'bullswarm_run', arguments: { lane: 'bogus3', task: '--frobnicate is broken: explain it' } } },
    ], 30000, { BULLSWARM_HOME: bullswarmHome, BULLSWARM_DISABLE_CLAUDE_PROFILES: '1' });
    const first = JSON.parse(res.find((r) => r.id === 21).result.content[0].text);
    assert.equal(first.exitCode, 2);
    assert.equal(first.verdict.error, 'usage', JSON.stringify(first));
    assert.match(first.verdict.message, /--lane must be .*got "bogus"/);
    assert.doesNotMatch(JSON.stringify(first), /frobnicate/);
    // The second call reports its own error, not the first one's.
    const second = JSON.parse(res.find((r) => r.id === 22).result.content[0].text);
    assert.equal(second.verdict.error, 'usage', JSON.stringify(second));
    assert.match(second.verdict.message, /got "bogus2"/);
    const third = JSON.parse(res.find((r) => r.id === 23).result.content[0].text);
    assert.equal(third.verdict.error, 'usage', JSON.stringify(third));
    assert.match(third.verdict.message, /got "bogus3"/, JSON.stringify(third));
  } finally {
    rmSync(bullswarmHome, { recursive: true, force: true });
  }
}, { timeout: 40000 });
