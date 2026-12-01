// The slots lock under load (found 1 Dec: the F1 stress test crashed with
// ENOTEMPTY while three full suites ran at once). A contender that made the
// lock directory and was paused past the owner-less grace before writing its
// owner lost the lock to a breaker; its owner write could then land in the
// next holder's fresh lock, and the breaker's remove could race that write.
// Each test runs in a throwaway bullswarm dir; no worker CLI, no ~/.bullswarm.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireCallerSlot, normalizeCaps, slotsDir, writeCaps } from '../src/lib/caps.js';

const tick = () => new Promise((resolve) => { setTimeout(resolve, 2); });
const home = () => realpathSync(mkdtempSync(join(tmpdir(), 'bs-caps-race-')));
const caps = (callers) => normalizeCaps({ callers, pools: {} });

test('breaking a stale lock never throws when its remove races a write (ENOTEMPTY)', async () => {
  const { default: fs } = await import('node:fs');
  const { syncBuiltinESMExports } = await import('node:module');
  const dir = home();
  const realRm = fs.rmSync;
  try {
    writeCaps(dir, caps({ lead: { max: 1 } }));
    const lockDir = join(slotsDir(dir), '.lock');
    mkdirSync(lockDir, { recursive: true });
    const old = new Date(Date.now() - 60_000);
    utimesSync(lockDir, old, old);
    let threw = 0;
    fs.rmSync = function patched(path, ...rest) {
      if (!threw && String(path).includes('.lock.stale.')) {
        threw += 1;
        const err = new Error(`ENOTEMPTY: directory not empty, rmdir '${path}'`);
        err.code = 'ENOTEMPTY';
        throw err;
      }
      return realRm.call(this, path, ...rest);
    };
    syncBuiltinESMExports();
    let sleeps = 0;
    const slot = await acquireCallerSlot({
      bullswarmDir: dir, caller: { name: 'lead', cwd: '/w' }, pollMs: 1,
      shouldCancel: () => sleeps > 50,
      sleep: async () => { sleeps += 1; await tick(); },
    });
    fs.rmSync = realRm;
    syncBuiltinESMExports();
    assert.equal(threw, 1, 'the stale-lock remove raced a write');
    assert.equal(slot.group, 'lead', 'the slot was still taken');
    slot.release();
  } finally {
    fs.rmSync = realRm;
    syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a contender whose new lock was broken before its owner landed never writes into the next holder\'s lock', async () => {
  const { default: fs } = await import('node:fs');
  const { syncBuiltinESMExports } = await import('node:module');
  const dir = home();
  const realWrite = fs.writeFileSync;
  try {
    writeCaps(dir, caps({ lead: { max: 1 } }));
    const lockDir = join(slotsDir(dir), '.lock');
    const next = { pid: process.pid, at: 4242 };
    let fired = false;
    fs.writeFileSync = function patched(path, ...rest) {
      const p = String(path);
      if (!fired && p.startsWith(slotsDir(dir)) && p.includes('owner')) {
        fired = true;
        // A breaker takes this contender's lock away (as it would after the
        // owner-less grace), and the next holder takes a fresh lock with its
        // own owner, all before this contender's owner write lands.
        if (existsSync(lockDir)) renameSync(lockDir, `${lockDir}.stale.test`);
        mkdirSync(lockDir);
        realWrite.call(this, join(lockDir, 'owner.json'), `${JSON.stringify(next)}\n`);
      }
      return realWrite.call(this, path, ...rest);
    };
    syncBuiltinESMExports();
    let sleeps = 0;
    const slot = await acquireCallerSlot({
      bullswarmDir: dir, caller: { name: 'lead', cwd: '/w' }, pollMs: 1,
      shouldCancel: () => sleeps >= 3,
      sleep: async () => { sleeps += 1; await tick(); },
    });
    fs.writeFileSync = realWrite;
    syncBuiltinESMExports();
    assert.equal(fired, true, 'the race was staged');
    assert.ok(existsSync(join(lockDir, 'owner.json')), 'the next holder\'s lock was taken over and removed');
    assert.deepEqual(JSON.parse(readFileSync(join(lockDir, 'owner.json'), 'utf8')), next, 'the next holder still owns its lock');
    assert.equal(slot.cancelled, true, 'the contender waited for the held lock instead of entering');
  } finally {
    fs.writeFileSync = realWrite;
    syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  }
});

// cf review 6sjzu2: a contender that checks for the lock and later renames its
// own into place replaces an older Bullswarm's lock made in between (a rename
// onto an empty directory succeeds). Whatever the contender's first step that
// creates the lock, an older writer that took the path just before it keeps it.
test('an older Bullswarm that takes the lock just before a contender keeps it (no rename over its empty lock)', async () => {
  const { default: fs } = await import('node:fs');
  const { syncBuiltinESMExports } = await import('node:module');
  const dir = home();
  const realMkdir = fs.mkdirSync;
  const realRename = fs.renameSync;
  try {
    writeCaps(dir, caps({ lead: { max: 1 } }));
    const lockDir = join(slotsDir(dir), '.lock');
    let planted = null;
    const plantFirst = () => {
      if (planted) return;
      realMkdir.call(fs, lockDir);
      planted = fs.statSync(lockDir).ino;
    };
    fs.mkdirSync = function patched(path, ...rest) {
      if (String(path) === lockDir) plantFirst();
      return realMkdir.call(this, path, ...rest);
    };
    fs.renameSync = function patched(from, to) {
      if (String(to) === lockDir && !String(from).includes('.lock.stale')) plantFirst();
      return realRename.call(this, from, to);
    };
    syncBuiltinESMExports();
    let sleeps = 0;
    const slot = await acquireCallerSlot({
      bullswarmDir: dir, caller: { name: 'lead', cwd: '/w' }, pollMs: 1,
      shouldCancel: () => sleeps >= 3,
      sleep: async () => { sleeps += 1; await tick(); },
    });
    fs.mkdirSync = realMkdir; fs.renameSync = realRename;
    syncBuiltinESMExports();
    assert.ok(planted, 'the older writer took the lock first');
    assert.equal(fs.statSync(lockDir).ino, planted, 'the older writer\'s lock was not replaced');
    assert.equal(slot.cancelled, true, 'the contender waited instead of entering');
  } finally {
    fs.mkdirSync = realMkdir; fs.renameSync = realRename;
    syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('lock leftovers older than a minute are swept on the next acquire; fresh ones are kept', async () => {
  const dir = home();
  try {
    writeCaps(dir, caps({ lead: { max: 1 } }));
    const sd = slotsDir(dir);
    mkdirSync(sd, { recursive: true });
    const old = new Date(Date.now() - 5 * 60_000);
    const oldStale = join(sd, '.lock.stale.111.aaaa'); mkdirSync(oldStale); utimesSync(oldStale, old, old);
    const oldUnlock = join(sd, '.lock.unlock.111.bbbb'); mkdirSync(oldUnlock); utimesSync(oldUnlock, old, old);
    const oldTmp = join(sd, '.owner.111.cccc.tmp'); writeFileSync(oldTmp, '{}'); utimesSync(oldTmp, old, old);
    const freshStale = join(sd, '.lock.stale.222.dddd'); mkdirSync(freshStale);
    const slot = await acquireCallerSlot({ bullswarmDir: dir, caller: { name: 'lead', cwd: '/w' }, pollMs: 1, sleep: tick });
    slot.release();
    assert.equal(existsSync(oldStale), false, 'an old .lock.stale leftover was swept');
    assert.equal(existsSync(oldUnlock), false, 'an old .lock.unlock leftover was swept');
    assert.equal(existsSync(oldTmp), false, 'an old owner temp file was swept');
    assert.equal(existsSync(freshStale), true, 'a fresh leftover (a break in progress) was kept');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// cf review 69g372: a stat that fails right after this contender's mkdir (the
// lock broken away under it) returned null, and the caller went on uncapped.
test('a lock that vanishes right after this contender made it is retried, not given up', async () => {
  const { default: fs } = await import('node:fs');
  const { syncBuiltinESMExports } = await import('node:module');
  const dir = home();
  const realStat = fs.statSync;
  const realMkdir = fs.mkdirSync;
  try {
    writeCaps(dir, caps({ lead: { max: 1 } }));
    const lockDir = join(slotsDir(dir), '.lock');
    let mkdirs = 0;
    let failed = false;
    fs.mkdirSync = function patched(path, ...rest) {
      if (String(path) === lockDir) mkdirs += 1;
      return realMkdir.call(this, path, ...rest);
    };
    fs.statSync = function patched(path, ...rest) {
      if (!failed && String(path) === lockDir && mkdirs === 1) {
        failed = true;
        rmSync(lockDir, { recursive: true, force: true });
        const err = new Error(`ENOENT: no such file or directory, stat '${path}'`);
        err.code = 'ENOENT';
        throw err;
      }
      return realStat.call(this, path, ...rest);
    };
    syncBuiltinESMExports();
    const slot = await acquireCallerSlot({ bullswarmDir: dir, caller: { name: 'lead', cwd: '/w' }, pollMs: 1, sleep: tick });
    fs.statSync = realStat; fs.mkdirSync = realMkdir;
    syncBuiltinESMExports();
    assert.equal(failed, true, 'the lock vanished after the first mkdir');
    assert.ok(mkdirs >= 2, `the contender tried the lock again (${mkdirs} mkdirs)`);
    slot.release();
  } finally {
    fs.statSync = realStat; fs.mkdirSync = realMkdir;
    syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  }
});
