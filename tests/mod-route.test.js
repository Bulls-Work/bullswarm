import './home-guard.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { argvOf, byPerson, decide, routeToolAnswer, routingOn } from '../mods/bullswarm/hooks/route.ts';

const pools = [
  { name: 'claude-code', enabled: true, quarantine: false },
  { name: 'grok', enabled: true, quarantine: false },
];

// A v3 build run must change a file (run-step.js), so a subagent that only
// answers a question would fail `not-produced`. General subagents read and
// answer on the analyze lane.
test('a general-purpose or untyped subagent with a read-only prompt routes on lane analyze', () => {
  const prompt = 'Where is the pace computed? Answer with the file and function name only.';
  for (const subagent_type of [undefined, '', 'general-purpose', 'claude']) {
    const decision = decide({ prompt, subagent_type }, pools);
    assert.equal(decision.route, true, `subagent_type ${subagent_type}`);
    assert.equal(decision.lane, 'analyze', `subagent_type ${subagent_type}`);
  }
});

test('Explore and Plan still route on lane analyze; other types stay in-session', () => {
  assert.equal(decide({ prompt: 'map the repo', subagent_type: 'Explore' }, pools).lane, 'analyze');
  assert.equal(decide({ prompt: 'plan it', subagent_type: 'Plan' }, pools).lane, 'analyze');
  assert.equal(decide({ prompt: 'x', subagent_type: 'code-reviewer' }, pools).route, false);
});

// The mod's process budget (register.ts RUN_PROCESS_MS, 585 s) holds one
// 540 s attempt, and a failed run already falls back in-session, so the run
// must not start a retry the mod would kill.
test('the routed run asks for one attempt only', () => {
  const argv = argvOf({ lane: 'analyze', cwd: '/tmp/acme', task: 'hi', timeoutSec: 540 });
  assert.ok(argv.includes('--no-retry'), argv.join(' '));
  assert.deepEqual(argv.slice(0, 4), ['bullswarm', 'run', '--lane', 'analyze']);
  assert.equal(argv.at(-1), 'hi');
});

// A routed helper runs with the account's rights, so nobody gets routing
// without asking for it.
test('routing starts off; only a saved "on" turns it on', () => {
  for (const stored of [undefined, null, false, 'true', 1, {}]) assert.equal(routingOn(stored), false, String(stored));
  assert.equal(routingOn(true), true);
  // register.ts draws with JSX and cannot be loaded here: read how it starts.
  const source = readFileSync(new URL('../mods/bullswarm/hooks/register.ts', import.meta.url), 'utf8');
  assert.match(source, /let autoRoute = routingOn\(undefined\)/);
  assert.match(source, /autoRoute = routingOn\(await \$\.store\.get\(STORE_AUTO_ROUTE\)/);
  assert.equal([...source.matchAll(/autoRoute = /g)].length, 4, 'start, saved choice, /bullswarm on|off, the route tool');
  assert.match(source, /else if \(turnOff\) autoRoute = false/);
  assert.match(source, /if \(turnOff && host\) await setAutoRoute\(host, false\)/);
  assert.match(source, /if \(!autoRoute \|\| depth \|\| !h\) return next\(e\)/);
});

// A hostile file or page could ask the model to call its `route` tool.
test("the model's route tool turns routing off, never on", () => {
  assert.deepEqual([false, true].map((routing) => routeToolAnswer({ on: false }, routing).turnOff), [true, true]);
  for (const on of [true, undefined, 'false', 0]) {
    for (const routing of [false, true]) assert.equal(routeToolAnswer({ on }, routing).turnOff, false, `${on} ${routing}`);
  }
  assert.match(routeToolAnswer({ on: true }, false).result, /stays off.*type \/bullswarm on/);
  assert.match(routeToolAnswer({ on: true }, true).result, /already on/);
});

test('/bullswarm on counts only from the person', () => {
  for (const kind of ['composer', 'bridge', 'sdk']) assert.equal(byPerson({ kind }), true, kind);
  for (const kind of ['plugin', 'peer', 'peer-send-message', 'channel', 'scheduled-trigger', 'unclassified', 'new-kind']) {
    assert.equal(byPerson({ kind }), false, kind);
  }
  assert.equal(byPerson(undefined), false);
  // The check stands before the switch in register.ts.
  const source = readFileSync(new URL('../mods/bullswarm/hooks/register.ts', import.meta.url), 'utf8');
  const guard = source.indexOf("if (arg === 'on' && !byPerson(e.origin))");
  assert.ok(guard > 0 && guard < source.indexOf("setAutoRoute(h, arg === 'on')"));
});
