import './home-guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { clearRestrictedCodeCache, restrictedCodeFor } from '../src/lib/restricted-code.js';
import { poolPassesRoute, resolveRouteFilter } from '../src/workflow/step-route.js';

function git(dir, ...args) { execFileSync('git', ['-C', dir, ...args], { stdio: 'ignore' }); }

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'bullswarm-restricted-'));
  const home = join(root, 'home');
  mkdirSync(home);
  const secret = join(root, 'secret-repo');
  mkdirSync(secret);
  git(secret, 'init', '-q');
  git(secret, 'remote', 'add', 'origin', 'https://github.com/Client-Co/platform.git');
  // A local clone of a local clone, as worktree copies are made.
  const clone = join(root, 'wt', 'copy');
  mkdirSync(join(root, 'wt'));
  execFileSync('git', ['clone', '-q', secret, clone], { stdio: 'ignore' });
  const listed = join(root, 'listed');
  mkdirSync(join(listed, 'sub'), { recursive: true });
  const open = join(root, 'open');
  mkdirSync(open);
  writeFileSync(join(home, 'restricted-code.json'), JSON.stringify({
    version: 1,
    rules: [{ name: 'client', paths: [listed], remotes: ['github.com/client-co/'], providers: ['claude-code'] }],
  }));
  const before = process.env.BULLSWARM_HOME;
  process.env.BULLSWARM_HOME = home;
  clearRestrictedCodeCache();
  return {
    home, secret, clone, listed, open,
    cleanup() {
      if (before === undefined) delete process.env.BULLSWARM_HOME; else process.env.BULLSWARM_HOME = before;
      clearRestrictedCodeCache();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test('a folder is restricted by path, by its git origin, and through a clone of a clone', () => {
  const f = fixture();
  try {
    assert.deepEqual(restrictedCodeFor(join(f.listed, 'sub')), { name: 'client', providers: ['claude-code'] });
    assert.deepEqual(restrictedCodeFor(f.secret), { name: 'client', providers: ['claude-code'] });
    assert.deepEqual(restrictedCodeFor(f.clone), { name: 'client', providers: ['claude-code'] });
    assert.equal(restrictedCodeFor(f.open), null);
    assert.equal(restrictedCodeFor(`${f.listed}-other`), null, 'a sibling whose name starts the same is not inside');
  } finally { f.cleanup(); }
});

test('the route filter of a run in restricted code keeps only the named providers, route or not', () => {
  const f = fixture();
  try {
    const plain = resolveRouteFilter({ attempts: [], intent: { cwd: f.clone } }, { id: 's', route: undefined, lane: 'build' }, []);
    assert.deepEqual(plain.onlyProviders, ['claude-code']);
    assert.match(plain.summary, /restricted code client: claude-code only/);
    assert.equal(poolPassesRoute({ name: 'claude-code:kipwise', provider: 'claude-code' }, plain), true);
    assert.equal(poolPassesRoute({ name: 'command-code', provider: 'command-code' }, plain), false);
    // A pin to another provider leaves no pool: refused, not routed off Claude.
    const pinned = resolveRouteFilter({ attempts: [], intent: { cwd: f.clone } },
      { id: 's', lane: 'build', route: { providers: { use: ['command-code'] } } }, []);
    assert.equal(poolPassesRoute({ name: 'command-code', provider: 'command-code' }, pinned), false);
    assert.equal(poolPassesRoute({ name: 'claude-code', provider: 'claude-code' }, pinned), false);
    // Outside restricted code nothing changes.
    assert.equal(resolveRouteFilter({ attempts: [], intent: { cwd: f.open } }, { id: 's', lane: 'build' }, []), null);
  } finally { f.cleanup(); }
});
