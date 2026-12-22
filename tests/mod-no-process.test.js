// Claude Code 2.1.336 (installed 2026-12-03 19:27Z) runs mod hooks without a
// `process` global: sessions showed "bullswarm: hooks module did not load:
// process is not defined" from 19:52Z (register.ts read
// process.env.HERDR_PANE_ID at load). Hook code must reach the environment
// only through a guarded globalThis.process.
import './home-guard.mjs';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

const HOOKS = new URL('../mods/bullswarm/hooks/', import.meta.url);

test('no mod hook reads the bare process global', () => {
  const bare = [];
  // Recursive, so a hook file in a future subdirectory is checked too.
  for (const name of readdirSync(HOOKS, { recursive: true }).filter((f) => /\.tsx?$/.test(f))) {
    readFileSync(new URL(name, HOOKS), 'utf8').split('\n').forEach((line, i) => {
      const code = line.replace(/\/\/.*$/, '').replace(/^\s*\*.*$/, '');
      // `$.process.run`, `beneath.process.run` and `globalThis ... .process` are properties, not the global.
      if (/(^|[^.\w$])process\s*(\.|\?\.|\[)/.test(code)) bare.push(`${name}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(bare, []);
});

test('envOf() answers {} when the runtime has no process global', async () => {
  const { envOf } = await import('../mods/bullswarm/hooks/env.ts');
  const real = globalThis.process;
  Object.defineProperty(globalThis, 'process', { value: undefined, configurable: true, writable: true });
  let env;
  try { env = envOf(); } finally {
    Object.defineProperty(globalThis, 'process', { value: real, configurable: true, writable: true });
  }
  assert.deepEqual(env, {});
  assert.equal(envOf(), real.env);
});
