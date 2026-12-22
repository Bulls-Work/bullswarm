// The shared pools cache: N Claude sessions asking for `pools --json` at once
// cost one meter build, not N (measured 2026-10-20: 11 concurrent builds at
// 260-345 MB each from the mod's status line).
import './home-guard.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, closeSync, mkdirSync, mkdtempSync, existsSync, openSync, readdirSync, readFileSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  cachePaths, readCache, serveCached, writePoolsCache,
} from '../src/lib/pools-cache.js';
import * as poolsCache from '../src/lib/pools-cache.js';
import { freshPools } from '../mods/bullswarm/hooks/pools.ts';

const { LOCK_CEILING_MS, WAIT_MS } = poolsCache;
const POOLS_CACHE_SCHEMA = 'bullswarm.pools-cache.v1';
const poolsCachePaths = (h) => cachePaths(h, 'pools');
function readPoolsCache(h) {
  const cached = readCache(h, 'pools');
  return cached && { savedAt: cached.savedAt, pools: cached.doc.pools };
}
async function servePools({ build, ...rest }) {
  const served = await serveCached({ ...rest, name: 'pools', build: async () => ({ pools: await build() }) });
  return { savedAt: served.savedAt, pools: served.doc.pools, source: served.source };
}

const BIN = fileURLToPath(new URL('../bin/bullswarm.js', import.meta.url));
const POOLS = [{ name: 'grok', enabled: true, usedPct: 10, elapsedPct: 40, pace: 30 }];

function home() {
  return mkdtempSync(join(tmpdir(), 'bs-pools-cache-'));
}

function counter(pools = POOLS, delayMs = 50) {
  const c = { builds: 0 };
  c.build = async () => {
    c.builds += 1;
    await new Promise((r) => setTimeout(r, delayMs));
    return pools;
  };
  return c;
}

test('a fresh cache is served without a build', async () => {
  const h = home();
  writePoolsCache(h, POOLS, 1_000_000);
  const c = counter();
  const served = await servePools({ home: h, maxAgeMs: 60_000, now: () => 1_030_000, build: c.build });
  assert.equal(c.builds, 0);
  assert.equal(served.source, 'cache');
  assert.deepEqual(served.pools, POOLS);
  assert.equal(served.savedAt, 1_000_000);
});

test('eight concurrent callers on a stale cache cost one build', async () => {
  const h = home();
  writePoolsCache(h, [{ name: 'old' }], 1_000_000);
  const c = counter([{ name: 'new' }], 200);
  const served = await Promise.all(Array.from({ length: 8 }, () =>
    servePools({ home: h, maxAgeMs: 60_000, now: () => 2_000_000, build: c.build })));
  assert.equal(c.builds, 1);
  assert.equal(served.filter((s) => s.source === 'built').length, 1);
  // The others answer at once with the last good result rather than queue a build.
  assert.equal(served.filter((s) => s.source === 'stale').length, 7);
  assert.equal(existsSync(poolsCachePaths(h).lock), false, 'the lock is released');
  assert.deepEqual(readPoolsCache(h).pools, [{ name: 'new' }]);
  assert.equal(readPoolsCache(h).savedAt, 2_000_000);
});

test('with no cache yet, concurrent callers wait for the one build', async () => {
  const h = home();
  const c = counter([{ name: 'first' }], 300);
  const served = await Promise.all(Array.from({ length: 5 }, () =>
    servePools({ home: h, maxAgeMs: 60_000, build: c.build, waitStepMs: 20 })));
  assert.equal(c.builds, 1);
  for (const s of served) assert.deepEqual(s.pools, [{ name: 'first' }]);
});

test('a lock left by a dead refresher is broken after two minutes', async () => {
  const h = home();
  writePoolsCache(h, [{ name: 'old' }], 1_000);
  const { lock } = poolsCachePaths(h);
  writeFileSync(lock, '99999 1000\n');
  const old = new Date(Date.now() - 180_000);
  utimesSync(lock, old, old);
  const c = counter([{ name: 'new' }]);
  const served = await servePools({ home: h, maxAgeMs: 60_000, build: c.build });
  assert.equal(c.builds, 1);
  assert.equal(served.source, 'built');
  assert.equal(existsSync(lock), false);
});

test('a live lock with a stale cache answers stale without building', async () => {
  const h = home();
  writePoolsCache(h, [{ name: 'old' }], 1_000);
  writeFileSync(poolsCachePaths(h).lock, `${process.pid} ${Date.now()}\n`);
  const c = counter();
  const served = await servePools({ home: h, maxAgeMs: 60_000, build: c.build });
  assert.equal(c.builds, 0);
  assert.equal(served.source, 'stale');
  assert.deepEqual(served.pools, [{ name: 'old' }]);
});

// Issue #38: the mod kills a `pools|workflow runs|assignments --max-age`
// spawn at 30s. With no cache and a live lock, the caller must stop inside
// that budget and must not start a second build. A short injected wait keeps
// the test fast.
test('a live lock with no cache settles inside 30s and does not build', async () => {
  const h = home();
  const { dir, lock } = poolsCachePaths(h);
  mkdirSync(dir, { recursive: true });
  writeFileSync(lock, `${process.pid} ${Date.now()} live-token\n`);
  const c = counter();
  const started = Date.now();
  await assert.rejects(
    serveCached({
      home: h,
      name: 'pools',
      maxAgeMs: 60_000,
      build: async () => {
        c.builds += 1;
        return { pools: POOLS };
      },
      waitMs: 80,
      waitStepMs: 20,
    }),
    /cache not ready/,
  );
  assert.equal(c.builds, 0);
  assert.ok(Date.now() - started < 30_000);
});

test('a dead lock holder younger than two minutes does not block the next builder', async () => {
  const h = home();
  const { dir, lock } = poolsCachePaths(h);
  mkdirSync(dir, { recursive: true });
  writeFileSync(lock, '99999 1 dead-token\n');
  const c = counter([{ name: 'rebuilt' }], 0);
  const started = Date.now();
  const served = await servePools({
    home: h, maxAgeMs: 60_000, build: c.build, waitMs: 400, waitStepMs: 20,
  });
  assert.ok(Date.now() - started < 200, `waited ${Date.now() - started}ms`);
  assert.equal(c.builds, 1);
  assert.equal(served.source, 'built');
  assert.deepEqual(served.pools, [{ name: 'rebuilt' }]);
  assert.equal(existsSync(lock), false);
});

test('the default no-cache wait is under the mod 30s process budget', () => {
  assert.ok(Number.isFinite(WAIT_MS) && WAIT_MS < 30_000, `WAIT_MS is ${WAIT_MS}`);
});

test('the hard lock ceiling is five minutes', () => {
  assert.equal(LOCK_CEILING_MS, 300_000);
});

test('a stale cache and eight concurrent callers start one build', async () => {
  const h = home();
  writePoolsCache(h, [{ name: 'old' }], 1_000);
  const c = counter([{ name: 'new' }], 150);
  const runs = await Promise.all(Array.from({ length: 8 }, () => servePools({
    home: h, maxAgeMs: 60_000, build: c.build, waitMs: 400, waitStepMs: 20,
  })));
  assert.equal(c.builds, 1);
  assert.equal(runs.filter((r) => r.source === 'built').length, 1);
  assert.equal(readPoolsCache(h).pools[0].name, 'new');
});

test('a live holder older than the ceiling is taken over and the cache advances', async () => {
  const h = home();
  const { dir, lock } = poolsCachePaths(h);
  mkdirSync(dir, { recursive: true });
  writePoolsCache(h, [{ name: 'old' }], 1_000);
  writeFileSync(lock, `${process.pid} 1 hung-token\n`);
  const old = new Date(Date.now() - 10 * 60_000);
  utimesSync(lock, old, old);
  const c = counter([{ name: 'rebuilt' }], 0);
  const served = await servePools({
    home: h, maxAgeMs: 60_000, build: c.build, waitMs: 100, waitStepMs: 20,
  });
  assert.equal(c.builds, 1);
  assert.equal(served.source, 'built');
  assert.deepEqual(readPoolsCache(h).pools, [{ name: 'rebuilt' }]);
  assert.equal(existsSync(lock), false);
});

test('a live holder inside the ceiling is never taken over', async () => {
  const h = home();
  const { dir, lock } = poolsCachePaths(h);
  mkdirSync(dir, { recursive: true });
  writePoolsCache(h, [{ name: 'old' }], 1_000);
  writeFileSync(lock, `${process.pid} ${Date.now()} live-token\n`);
  const c = counter();
  const served = await servePools({
    home: h, maxAgeMs: 60_000, build: c.build, ceilingMs: 60_000, waitMs: 100, waitStepMs: 20,
  });
  assert.equal(c.builds, 0);
  assert.equal(served.source, 'stale');
  assert.match(readFileSync(lock, 'utf8'), /live-token/);
});

test('a lock with a garbage owner older than the ceiling is taken over', async () => {
  const h = home();
  const { dir, lock } = poolsCachePaths(h);
  mkdirSync(dir, { recursive: true });
  writeFileSync(lock, 'garbage\n');
  const old = new Date(Date.now() - 10 * 60_000);
  utimesSync(lock, old, old);
  const c = counter([{ name: 'rebuilt' }], 0);
  const served = await servePools({ home: h, maxAgeMs: 60_000, build: c.build, waitMs: 100, waitStepMs: 20 });
  assert.equal(c.builds, 1);
  assert.equal(served.source, 'built');
});

test('a stuck holder that wakes after a takeover does not overwrite the new cache or lock', async () => {
  const h = home();
  writePoolsCache(h, [{ name: 'old' }], 1_000);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const stuck = servePools({
    home: h, maxAgeMs: 60_000, build: async () => { await gate; return [{ name: 'stuck' }]; },
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  const c = counter([{ name: 'second' }], 0);
  const second = await servePools({
    home: h, maxAgeMs: 60_000, build: c.build, ceilingMs: 50, waitMs: 100, waitStepMs: 20,
  });
  assert.equal(second.source, 'built');
  release();
  await stuck;
  assert.deepEqual(readPoolsCache(h).pools, [{ name: 'second' }]);
  assert.equal(existsSync(poolsCachePaths(h).lock), false);
});

test('a successor lock that appears between the judgment and the break is left alone', async () => {
  const h = home();
  const { dir, lock } = poolsCachePaths(h);
  mkdirSync(dir, { recursive: true });
  writePoolsCache(h, [{ name: 'old' }], 1_000);
  writeFileSync(lock, `${process.pid} 1 hung-token\n`);
  const old = new Date(Date.now() - 10 * 60_000);
  utimesSync(lock, old, old);
  let fired = 0;
  poolsCache.__testHooks.beforeBreak = () => {
    fired += 1;
    // Another caller breaks the same lock and creates its own live one.
    unlinkSync(lock);
    writeFileSync(lock, `${process.pid} ${Date.now()} successor-token\n`);
  };
  try {
    const c = counter([{ name: 'ours' }], 0);
    const served = await servePools({ home: h, maxAgeMs: 60_000, build: c.build, waitMs: 100, waitStepMs: 20 });
    assert.equal(fired, 1);
    assert.equal(c.builds, 0, 'we do not hold the lock, so we do not build');
    assert.equal(served.source, 'stale');
    assert.match(readFileSync(lock, 'utf8'), /successor-token/);
  } finally {
    poolsCache.__testHooks.beforeBreak = null;
  }
});

test('a break sweeps old .broken files and leaves fresh ones', async () => {
  const h = home();
  const { dir, lock } = poolsCachePaths(h);
  mkdirSync(dir, { recursive: true });
  writePoolsCache(h, [{ name: 'old' }], 1_000);
  const oldBroken = `${lock}.old-token.broken`;
  const freshBroken = `${lock}.fresh-token.broken`;
  writeFileSync(oldBroken, `${process.pid} 1 old-token\n`);
  writeFileSync(freshBroken, `${process.pid} 1 fresh-token\n`);
  // A file's ctime cannot be set; report an old one for the crashed break's leftover.
  poolsCache.__testHooks.statOf = (path) => {
    const real = statSync(path);
    return path === oldBroken ? { ...real, ctimeMs: Date.now() - LOCK_CEILING_MS - 60_000 } : real;
  };
  // A young lock whose holder is dead is broken at once.
  writeFileSync(lock, '999999999 1 dead-token\n');
  const c = counter([{ name: 'ours' }], 0);
  const served = await servePools({ home: h, maxAgeMs: 60_000, build: c.build });
  assert.equal(served.source, 'built');
  assert.equal(c.builds, 1);
  poolsCache.__testHooks.statOf = statSync;
  assert.equal(existsSync(oldBroken), false, 'the old .broken file is swept');
  assert.equal(existsSync(freshBroken), true, 'the fresh .broken file stays');
});

test('a successor lock grabbed by the rename is put back unless a newer lock exists', async () => {
  const h = home();
  const { dir, lock } = poolsCachePaths(h);
  mkdirSync(dir, { recursive: true });
  writePoolsCache(h, [{ name: 'old' }], 1_000);
  writeFileSync(lock, '999999999 1 dead-token\n');
  poolsCache.__testHooks.beforeBreak = () => {
    unlinkSync(lock);
    writeFileSync(lock, `${process.pid} ${Date.now()} s1-token\n`);
  };
  let renamed = 0;
  poolsCache.__testHooks.afterRename = () => {
    renamed += 1;
    // A third caller creates its own lock after our rename, before our link-back.
    writeFileSync(lock, `${process.pid} ${Date.now()} s2-token\n`);
  };
  try {
    const c = counter([{ name: 'ours' }], 0);
    const served = await servePools({ home: h, maxAgeMs: 60_000, build: c.build, waitMs: 100, waitStepMs: 20 });
    assert.equal(renamed, 1);
    assert.equal(c.builds, 0, 'we do not hold the lock, so we do not build');
    assert.equal(served.source, 'stale');
    assert.match(readFileSync(lock, 'utf8'), /s2-token/);
    assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith('.broken')), []);
  } finally {
    poolsCache.__testHooks.beforeBreak = null;
    poolsCache.__testHooks.afterRename = null;
  }
});

test('a rename error on a dead lock answers stale and does not throw', { skip: process.getuid?.() === 0 }, async () => {
  const h = home();
  const { dir, lock } = poolsCachePaths(h);
  mkdirSync(dir, { recursive: true });
  writePoolsCache(h, [{ name: 'old' }], 1_000);
  writeFileSync(lock, '999999999 1 dead-token\n');
  chmodSync(dir, 0o555);
  try {
    const c = counter([{ name: 'ours' }], 0);
    const served = await servePools({ home: h, maxAgeMs: 60_000, build: c.build, waitMs: 100, waitStepMs: 20 });
    assert.equal(c.builds, 0, 'we do not hold the lock, so we do not build');
    assert.equal(served.source, 'stale');
  } finally {
    chmodSync(dir, 0o755);
  }
});

test('a successor lock still empty (between open and write) is not taken for the judged empty lock', async () => {
  const h = home();
  const { dir, lock } = poolsCachePaths(h);
  mkdirSync(dir, { recursive: true });
  writePoolsCache(h, [{ name: 'old' }], 1_000);
  writeFileSync(lock, '');
  const old = new Date(Date.now() - 10 * 60_000);
  utimesSync(lock, old, old);
  let held;
  poolsCache.__testHooks.beforeBreak = () => {
    // Keep the old inode alive so the successor cannot reuse its number.
    held = openSync(lock, 'r');
    unlinkSync(lock);
    writeFileSync(lock, '');
  };
  try {
    const c = counter([{ name: 'ours' }], 0);
    const served = await servePools({ home: h, maxAgeMs: 60_000, build: c.build, waitMs: 100, waitStepMs: 20 });
    assert.equal(c.builds, 0, 'we do not hold the lock, so we do not build');
    assert.equal(served.source, 'stale');
    assert.equal(existsSync(lock), true, 'the successor lock stays');
  } finally {
    poolsCache.__testHooks.beforeBreak = null;
    if (held != null) closeSync(held);
  }
});

test('a successor that reuses the judged inode number is still told apart by mtime and token', async () => {
  const h = home();
  const { dir, lock } = poolsCachePaths(h);
  mkdirSync(dir, { recursive: true });
  writePoolsCache(h, [{ name: 'old' }], 1_000);
  writeFileSync(lock, `${process.pid} 1 hung-token\n`);
  const old = new Date(Date.now() - 10 * 60_000);
  utimesSync(lock, old, old);
  let judged;
  poolsCache.__testHooks.beforeBreak = () => {
    judged = statSync(lock);
    unlinkSync(lock);
    writeFileSync(lock, `${process.pid} ${Date.now()} successor-token\n`);
  };
  // Simulate ext4 reusing the freed inode number: the successor reports the judged dev and ino.
  poolsCache.__testHooks.statOf = (path) => {
    const real = statSync(path);
    if (!path.endsWith('.broken')) return real;
    return { dev: judged.dev, ino: judged.ino, mtimeMs: real.mtimeMs, ctimeMs: real.ctimeMs, size: real.size };
  };
  try {
    const c = counter([{ name: 'ours' }], 0);
    const served = await servePools({ home: h, maxAgeMs: 60_000, build: c.build, waitMs: 100, waitStepMs: 20 });
    assert.equal(c.builds, 0, 'we do not hold the lock, so we do not build');
    assert.equal(served.source, 'stale');
    assert.match(readFileSync(lock, 'utf8'), /successor-token/);
  } finally {
    poolsCache.__testHooks.beforeBreak = null;
    poolsCache.__testHooks.statOf = statSync;
  }
});

test('a .broken file with an old mtime but a fresh ctime (just renamed) is not swept', async () => {
  const h = home();
  const { dir, lock } = poolsCachePaths(h);
  mkdirSync(dir, { recursive: true });
  writePoolsCache(h, [{ name: 'old' }], 1_000);
  const renamedAside = `${lock}.other-token.broken`;
  writeFileSync(renamedAside, `${process.pid} 1 other-token\n`);
  const past = new Date(Date.now() - LOCK_CEILING_MS - 60_000);
  utimesSync(renamedAside, past, past); // old mtime; the change sets ctime to now, as a rename does
  writeFileSync(lock, '999999999 1 dead-token\n');
  const c = counter([{ name: 'ours' }], 0);
  await servePools({ home: h, maxAgeMs: 60_000, build: c.build });
  assert.equal(existsSync(renamedAside), true, 'a file renamed just now is not swept');
});

test('a failed build releases the lock and keeps the old cache', async () => {
  const h = home();
  writePoolsCache(h, [{ name: 'old' }], 1_000);
  await assert.rejects(servePools({
    home: h, maxAgeMs: 60_000, build: async () => { throw new Error('meter down'); },
  }), /meter down/);
  assert.equal(existsSync(poolsCachePaths(h).lock), false);
  assert.deepEqual(readPoolsCache(h).pools, [{ name: 'old' }]);
});

test('the cache file is the pools --json shape plus its schema and time', () => {
  const h = home();
  writePoolsCache(h, POOLS, 5);
  const doc = JSON.parse(readFileSync(poolsCachePaths(h).file, 'utf8'));
  assert.equal(doc.schema, POOLS_CACHE_SCHEMA);
  assert.equal(doc.savedAt, 5);
  assert.deepEqual(doc.pools, POOLS);
});

function cli(h, args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      env: { ...process.env, BULLSWARM_HOME: h, BULLSWARM_DEPTH: '' },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('CLI: eight concurrent `pools --json --max-age 60` on a fresh cache all read it', async () => {
  const h = home();
  mkdirSync(join(h, 'cache'), { recursive: true });
  writePoolsCache(h, POOLS, Date.now());
  const runs = await Promise.all(Array.from({ length: 8 }, () => cli(h, ['pools', '--json', '--max-age', '60'])));
  for (const r of runs) {
    assert.equal(r.code, 0, r.stderr);
    const doc = JSON.parse(r.stdout);
    assert.deepEqual(doc.pools, POOLS);
    assert.equal(doc.cache.source, 'cache');
    assert.equal(doc.cache.file, poolsCachePaths(h).file);
  }
});

test('CLI: --max-age refuses --pool and --force, which are not the shared answer', async () => {
  const h = home();
  for (const extra of [['--pool', 'grok'], ['--force']]) {
    const r = await cli(h, ['pools', '--json', '--max-age', '60', ...extra]);
    assert.equal(r.code, 2, `${extra.join(' ')}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /--max-age/);
  }
  const bad = await cli(h, ['pools', '--json', '--max-age', 'soon']);
  assert.equal(bad.code, 2);
});

test('mod: freshPools takes a cache file only while it is young enough', () => {
  const text = JSON.stringify({ schema: POOLS_CACHE_SCHEMA, savedAt: 1_000_000, pools: POOLS });
  assert.equal(freshPools(text, 1_059_000, 60_000)?.[0]?.name, 'grok');
  assert.equal(freshPools(text, 1_061_000, 60_000), null);
  assert.equal(freshPools('{"pools":[]}', 1_000_000, 60_000), null, 'no schema, no trust');
  assert.equal(freshPools('not json', 1_000_000, 60_000), null);
  // A clock a little behind the writer's still counts as fresh; far ahead of it does not.
  assert.equal(freshPools(text, 995_000, 60_000)?.length, 1);
  assert.equal(freshPools(text, 900_000, 60_000), null);
});

test('mod: freshPools allows the same 60 s clock skew as the CLI and refuses a cache without a pools array', () => {
  const text = JSON.stringify({ schema: POOLS_CACHE_SCHEMA, savedAt: 1_000_000, pools: POOLS });
  // The CLI's readCache takes a savedAt up to 60 s ahead of the reader; so does the mod.
  assert.equal(freshPools(text, 950_000, 60_000)?.length, 1);
  assert.equal(freshPools(text, 939_000, 60_000), null);
  // Like readCache, a doc whose pools is not an array is no cache at all, so
  // the mod asks the CLI instead of showing no pools.
  for (const pools of [null, {}, 'grok']) {
    const bad = JSON.stringify({ schema: POOLS_CACHE_SCHEMA, savedAt: 1_000_000, pools });
    assert.equal(freshPools(bad, 1_000_000, 60_000), null, JSON.stringify(pools));
  }
});

const DAY = 86_400_000;

test('a savedAt 10 days ahead of now is no cache: it is rebuilt', async () => {
  const h = home();
  const now = 1_000_000_000;
  writePoolsCache(h, [{ name: 'future' }], now + 10 * DAY);
  const c = counter([{ name: 'new' }], 0);
  const served = await servePools({ home: h, maxAgeMs: 60_000, now: () => now, build: c.build });
  assert.equal(c.builds, 1);
  assert.equal(served.source, 'built');
  assert.deepEqual(served.pools, [{ name: 'new' }]);
});

test('a savedAt 30 s ahead of now is clock skew: still served from the cache', async () => {
  const h = home();
  const now = 1_000_000_000;
  writePoolsCache(h, POOLS, now + 30_000);
  const c = counter();
  const served = await servePools({ home: h, maxAgeMs: 60_000, now: () => now, build: c.build });
  assert.equal(c.builds, 0);
  assert.equal(served.source, 'cache');
});

test('a doc of the wrong shape is no cache: it is rebuilt', async () => {
  for (const [name, bad] of [['pools', { pools: 'notarray' }], ['runs', { runs: {} }], ['assignments', { assignments: 5 }]]) {
    const h = home();
    mkdirSync(cachePaths(h, name).dir, { recursive: true });
    writeFileSync(cachePaths(h, name).file, JSON.stringify({ schema: `bullswarm.${name}-cache.v1`, savedAt: Date.now(), ...bad }));
    assert.equal(readCache(h, name), null, `${name} wrong shape`);
    const built = await serveCached({ home: h, name, maxAgeMs: 60_000, build: async () => ({ [name]: [] }) });
    assert.equal(built.source, 'built', name);
  }
  const h = home();
  mkdirSync(cachePaths(h, 'pools').dir, { recursive: true });
  writeFileSync(cachePaths(h, 'pools').file, '[1,2]');
  assert.equal(readCache(h, 'pools'), null, 'a non-object doc');
});
