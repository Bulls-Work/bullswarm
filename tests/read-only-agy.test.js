// agy's read-only mode: macOS holds agy (sandbox-exec), and agy takes such a
// step only when the caller names it. The lock itself is tried with plain
// shell commands in a stand-in home: the packaged profile, with leave to start
// programs added, so each command shows what the lock lets through.

import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { argvWithModel, connectorForStep, followUpArgv } from '../src/lib/worker-argv.js';
import { preparePools } from '../src/workflow/dispatch-pools.js';
import { noPoolCandidates, tierOffReasons } from '../src/workflow/dispatch-no-pool.js';
import { checkRefusalWhy } from '../src/workflow/check-refusal.js';
import { readOnlyPreviewLine, readOnlyRefusal, readOnlyStartedFact } from '../src/workflow/read-only.js';
import { readOnlyToolVersion, toolVersionsFile } from '../src/lib/tool-version.js';
import { readOnlyBlockErrors } from '../src/provider-cli.js';
import { connectors } from '../src/providers/agy/provider.mjs';

const packaged = JSON.parse(readFileSync(new URL('../src/providers/agy/connector.json', import.meta.url), 'utf8'));
const claude = JSON.parse(readFileSync(new URL('../src/providers/claude-code/connector.json', import.meta.url), 'utf8'));
const block = packaged.readOnly;
const step = { id: 'look', lane: 'analyze', effort: 'high', readOnly: true };
const pool = (connector, name, toolVersion) => ({
  name, enabled: true, lanes: ['analyze', 'build'], toolVersion, connector: { ...connector, name },
  strategyAssignments: { high: { pool: name, model: 'm' } },
});
const agy = pool(packaged, 'agy', '1.6.4');
const cc = pool(claude, 'claude-code', '2.1.356');
const profileOf = (cmd) => cmd[cmd.indexOf('-p') + 1];

test('the locked command starts sandbox-exec, then agy without its shared server, with real paths for the lock', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bs-agy-argv-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'work')); mkdirSync(join(dir, 'run'));
  symlinkSync(join(dir, 'work'), join(dir, 'link'));
  const runtime = connectorForStep(packaged, step);
  const argv = argvWithModel(runtime, { taskFile: join(dir, 'run', 'task.md'), cwd: join(dir, 'link') }, 'gemini-4-carbon', null, { level: 'high' });
  assert.equal(argv[0], '/usr/bin/sandbox-exec');
  const given = (name) => argv.find((arg, i) => argv[i - 1] === '-D' && arg.startsWith(`${name}=`)).slice(name.length + 1);
  assert.equal(given('CWD'), realpathSync(join(dir, 'work')), 'the lock compares real paths');
  assert.equal(given('RUN'), realpathSync(join(dir, 'run')));
  assert.equal(given('HOME'), realpathSync(homedir()));
  const tool = argv.slice(argv.indexOf('agy'));
  assert.ok(tool.includes('--no-server'), 'a shared server would run its tools outside the lock');
  assert.deepEqual(tool.flatMap((arg, i) => (arg === '--add-dir' ? [tool[i + 1]] : [])), [join(dir, 'link'), join(dir, 'run')]);
  assert.equal(tool.filter((arg) => arg === '--model').length, 1);
  assert.equal(tool[tool.indexOf('--model') + 1], 'gemini-4-carbon');
  assert.ok(!argv.join('\n').match(/\{\w+\}/), 'every placeholder is filled');
  assert.equal(followUpArgv(runtime, { taskFile: '/t', cwd: '/w', sessionId: 's', prompt: 'p' }), null, 'no unlocked follow-up');
  assert.deepEqual(readOnlyBlockErrors(block), []);
  assert.match(readOnlyStartedFact({ ...runtime, name: 'agy' }).text, /^read-only: agy, started with every command, .* blocked \(a macOS lock\)$/);
});

test('both agy pools have the mode, each with its own default model', () => {
  const [gemini, other] = connectors({ template: packaged });
  const modelOf = (connector) => connector.readOnly.cmd[connector.readOnly.cmd.lastIndexOf('--model') + 1];
  assert.equal(modelOf(gemini), 'gemini-4-hydrogen');
  assert.equal(modelOf(other), other.model);
  assert.equal(profileOf(other.readOnly.cmd), profileOf(block.cmd));
});

test('agy takes a read-only step only when it is named; claude-code still takes any', () => {
  const names = (opts) => preparePools([agy, cc], step, 'high', opts).map((entry) => entry.name);
  assert.deepEqual(names({}), ['claude-code'], 'not by itself');
  assert.deepEqual(names({ strictPool: 'agy' }).includes('agy'), true);
  assert.ok(names({ routeFilter: { usePools: ['agy'] } }).includes('agy'));
  assert.ok(preparePools([agy], { ...step, readOnly: undefined }, 'high').length, 'an ordinary step is not affected');
  const why = 'agy takes a read-only step only when you name it (--use-pool agy): it cannot list or search folders there, so the task must name the files to read';
  const opts = { lane: 'analyze', failedProbes: new Set(), onLane: () => true, held: [], now: Date.now() };
  assert.deepEqual(noPoolCandidates([agy], step, 'high', opts).map((row) => row.excluded), [why]);
  assert.deepEqual(tierOffReasons([agy], step, 'high', {}), [why]);
  assert.match(checkRefusalWhy([why]), /route to a pool with a read-only mode \(claude-code; agy when you name it\)/);
  assert.equal(readOnlyRefusal({ ...agy, toolVersion: '1.6.3' }, step), 'agy runs version 1.6.3; its read-only mode needs 1.6.4 or newer');
  assert.equal(readOnlyPreviewLine([step], [agy]), 'read-only: agy (a macOS lock; no commands, no git, no folder listing or search; only when named)');
});

test('the version that counts is agy\'s, not the lock program\'s', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bs-agy-version-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const asked = [];
  readOnlyToolVersion({ connector: packaged }, { bullswarmDir: dir, read: (bin) => { asked.push(bin); return '1.6.4'; } });
  assert.deepEqual(asked, ['agy']);
  assert.ok(JSON.parse(readFileSync(toolVersionsFile(dir), 'utf8')).agy);
});

test('the lock: what a program under it can and cannot do', { skip: process.platform !== 'darwin' && 'macOS only' }, (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bs-agy-lock-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home'); const own = join(home, '.gemini', 'antigravity-cli');
  for (const dir of ['work', 'run', 'other', 'home/.gemini/config/projects', 'home/.gemini/antigravity-cli/mcp', 'home/.gemini/antigravity-cli/conversations']) mkdirSync(join(root, dir), { recursive: true });
  for (const file of ['work/a.txt', 'run/task.md', 'other/secret.txt', 'other/agy-notes', 'home/plain.txt', 'home/.gemini/antigravity-cli/mcp/x.json', 'home/.gemini/antigravity-cli/settings.json']) writeFileSync(join(root, file), 'content');
  symlinkSync(join(root, 'other', 'secret.txt'), join(root, 'work', 'link.txt'));
  const run = (sh, extra = '\n(allow process-exec*)') => spawnSync('/usr/bin/sandbox-exec', ['-D', `HOME=${home}`, '-D', `CWD=${join(root, 'work')}`, '-D', `RUN=${join(root, 'run')}`, '-p', profileOf(block.cmd) + extra, '/bin/sh', '-c', sh], { encoding: 'utf8', cwd: '/' });
  const ok = (sh, why) => { const got = run(sh); assert.equal(got.status, 0, `${why}: ${got.stderr}`); return got.stdout; };
  const no = (sh, why) => { const got = run(sh); assert.notEqual(got.status, 0, why); assert.match(got.stderr, /not permitted|denied/i, why); };

  assert.equal(ok(`cat '${root}/work/a.txt' '${root}/run/task.md'`, 'reads its two folders'), 'contentcontent');
  ok(`echo x > '${own}/conversations/c.db' && echo x > '${own}/conversation_summaries.db-wal' && echo x > '${own}/antigravity-oauth-token.1.tmp'`, 'writes what agy needs');

  no(`echo x > '${root}/work/new.txt'`, 'no write in the workspace');
  no(`echo x > '${root}/run/new.txt'`, 'no write in the run folder');
  no(`echo x > '${home}/new.txt'`, 'no write in the home folder');
  no(`echo x > '${root}/new.txt'`, 'no write in the temp folder');
  no(`rm '${root}/work/a.txt'`, 'no delete');
  no(`mv '${root}/work/a.txt' '${own}/conversations/a.txt'`, 'no move out of the workspace');
  no(`echo x > '${own}/settings.json'`, 'not its settings');
  no(`mkdir '${own}/skills'`, 'no new folder that steers a later session');
  no(`mkdir '${own}/SKILLS'`, 'nor in other letters: the disk ignores case');
  no(`echo x > '${own}/AGENTS.md'`, 'no rules file');
  no(`echo x > '${own}/mcp/y.json'`, 'no MCP server');
  no(`ln -s '${home}/plain.txt' '${own}/skills'`, 'no link under a new name');
  no(`cat '${root}/other/secret.txt'`, 'no other folder');
  no(`cat '${root}/work/link.txt'`, 'nor through a link in the workspace');
  no(`cat '${root}/other/agy-notes'`, 'a file that only begins with agy is not agy');
  no(`cat '${home}/plain.txt'`, 'not the home folder');
  no(`ls '${root}/other'`, 'no listing of another folder');
  no(`cat '${own}/mcp/x.json'`, 'not its MCP servers');
  // A link agy may write points outside: the lock follows it to the real file.
  ok(`ln -s '${home}/plain.txt' '${own}/conversations/out'`, 'a link in its own folder');
  no(`echo x > '${own}/conversations/out'`, 'does not open the file it points to');
  assert.equal(readFileSync(join(home, 'plain.txt'), 'utf8'), 'content');
  for (const file of ['work/new.txt', 'run/new.txt', 'home/new.txt', 'new.txt']) assert.equal(existsSync(join(root, file)), false, file);

  const bare = run('true', '');
  assert.notEqual(bare.status, 0, 'as shipped, not even a shell starts');
  assert.match(bare.stderr, /not permitted/);
});
