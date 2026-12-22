import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checksCannotRun, lookAtCheck } from '../src/workflow/check-can-run.js';

function tempDir(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'acme-cancheck-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const env = { PATH: process.env.PATH };
// Only python's look is faked; the shell's lookup is the real one.
const python = (fake) => (file, args, options) => (file === '/bin/sh' ? execFileSync(file, args, options) : fake());
const refused = (cmd, cwd, extra = {}) => lookAtCheck(cmd, { cwd, env, ...extra }).refusal;

test('a program missing from the PATH is refused with the plain line', (t) => {
  const cwd = tempDir(t);
  assert.equal(
    refused('pnpm --filter x test', cwd, { env: { PATH: '/nonexistent-bin' } }),
    'check cannot run: "pnpm" is not on the PATH (pnpm --filter x test); fix the check or install it, then run the step again; if the worker is to install it, say so in the task',
  );
  assert.match(refused('cd . && acme-no-such-tool --x', cwd), /"acme-no-such-tool" is not on the PATH/);
  assert.ok(refused(`acme-no-such-tool ${'x'.repeat(5000)}`, cwd).length < 400, 'a long check is cut short');
  // An earlier command may install it.
  for (const cmd of ['git --version && acme-no-such-tool', 'npm i -g acme && acme-no-such-tool', './setup.sh && acme-no-such-tool', 'echo x > /tmp/x && acme-no-such-tool']) assert.equal(refused(cmd, cwd), null, cmd);
  assert.match(refused('echo hi\nacme-no-such-tool', cwd), /"acme-no-such-tool" is not on the PATH/);
});

test('python -m <module> is an advisory, never a refusal, when that python cannot find the module', (t) => {
  const cwd = tempDir(t);
  const lacks = () => { throw Object.assign(new Error('x'), { status: 3 }); };
  const advised = (cmd, exec) => lookAtCheck(cmd, { cwd, exec: python(exec) }).advisory;
  assert.match(advised('python3 -m pytest -q', lacks) ?? '', /check needs the module "pytest", and python3 does not find it now/);
  assert.equal(refused('python3 -m pytest -q', cwd, { exec: python(lacks) }), null, 'the worker may install it');
  assert.equal(advised('python3 -m pytest -q', () => ''), null);
  // Only a known tool: another name may be a package the worker writes.
  assert.equal(advised('python3 -m acme_no_such_module -q', lacks), null);
  // The check says where python looks: not read further.
  for (const cmd of ['PYTHONPATH=vendor python3 -m pytest', 'export PYTHONPATH=vendor && python3 -m pytest']) assert.equal(advised(cmd, lacks), null, cmd);
  assert.equal(refused('python3 -m json.tool', cwd), null, 'a stdlib module is found');
  // a module that lives in the check's folder is found too
  writeFileSync(join(cwd, 'acme_local_mod.py'), '');
  assert.equal(refused('python3 -m acme_local_mod', cwd), null);
  // a timeout or crash of the look is not a refusal
  const crash = () => { const err = new Error('x'); err.status = 1; throw err; };
  assert.equal(advised('python3 -m pytest', crash), null);
});

test('a leading cd into a missing folder is an advisory and stops the reading', (t) => {
  const cwd = tempDir(t);
  const look = lookAtCheck('cd cloud && acme-no-such-tool', { cwd, env });
  assert.equal(look.refusal, null);
  assert.match(look.advisory, /no folder .*cloud yet/);
  mkdirSync(join(cwd, 'cloud'));
  assert.match(refused('cd cloud && acme-no-such-tool', cwd) ?? '', /acme-no-such-tool/);
});

test('what the worker may create is never refused: a path, a script, a folder', (t) => {
  const cwd = tempDir(t);
  for (const cmd of ['./check.sh', 'node_modules/.bin/vitest run', '/abs/acme-tool', 'bash check.sh', 'sh check.sh', 'node build/out.js', 'cd later && ./x']) {
    assert.equal(refused(cmd, cwd), null, cmd);
  }
});

test('anything it cannot read for sure is let through', (t) => {
  const cwd = tempDir(t);
  const missing = 'acme-no-such-tool';
  for (const cmd of [
    `true || ${missing}`, `echo a | ${missing}`, `if true; then ${missing}; fi`, `for i in 1; do ${missing}; done`,
    `$(echo x) && ${missing}`, `echo $(date) ${missing}`, `$TOOL --x`, `"$TOOL"`, `echo "unclosed && ${missing}`, `eval ${missing}`,
    `source ./env.sh && ${missing}`, `. ./env.sh && ${missing}`, `export PATH=/x:$PATH && ${missing}`, `PATH=/x ${missing}`,
    `(${missing})`, `echo a & ${missing}`, `echo \`date\` && ${missing}`, `${missing}*`, `time ${missing}`, `env X=1 ${missing}`,
  ]) {
    assert.equal(refused(cmd, cwd), null, cmd);
  }
  // a quoted special character is just text, so the reading goes on
  assert.match(refused(`echo '$HOME' && ${missing}`, cwd) ?? '', new RegExp(missing));
  // no PATH to look at: nothing to say
  assert.equal(lookAtCheck(missing, { cwd, env: {} }).refusal, null);
});

test('not caught, and said so: what a script calls and shell syntax a shell rejects', (t) => {
  const cwd = tempDir(t);
  writeFileSync(join(cwd, 'check.sh'), 'eslint .\n');
  writeFileSync(join(cwd, 'bashism.sh'), '[[ -f x ]] && echo ok\n');
  assert.equal(refused('bash check.sh', cwd), null);
  assert.equal(refused('sh bashism.sh', cwd), null);
});

test('checksCannotRun reads only command checks and returns the first refusal', (t) => {
  const cwd = tempDir(t);
  const out = checksCannotRun([{ type: 'schema', file: 'a.json', schema: 's.json' }, { type: 'command', cmd: 'true' }, { type: 'command', cmd: 'acme-no-such-tool' }, { type: 'command', cmd: 'acme-other' }], { cwd, env });
  assert.match(out.refusal, /"acme-no-such-tool"/);
  assert.deepEqual(checksCannotRun(undefined, { cwd, env }), { refusal: null, advisories: [] });
});

test('a missing program that does not decide the check is let through', (t) => {
  const cwd = tempDir(t);
  for (const cmd of ['acme-no-such-tool; true', 'acme-no-such-tool\ntest -f out.txt', 'acme-no-such-tool && true || true', 'acme-no-such-tool | cat', 'acme-no-such-tool x && true; true']) {
    assert.equal(refused(cmd, cwd), null, cmd);
  }
  for (const cmd of ['true; acme-no-such-tool', 'acme-no-such-tool && true', 'acme-no-such-tool;', 'cd . && acme-no-such-tool --x 2>&1']) {
    assert.match(refused(cmd, cwd) ?? '', /is not on the PATH/, cmd);
  }
});

// Each of these exits 0 under /bin/sh -c (asserted), so none may be refused.
test('a check the shell passes is never refused', (t) => {
  const cwd = tempDir(t);
  mkdirSync(join(cwd, 'sub'));
  const passes = (cmd) => { try { execFileSync('/bin/sh', ['-c', cmd], { cwd, env, stdio: 'ignore' }); return true; } catch { return false; } };
  // bash's own words: /bin/sh is bash on a Mac and dash on Linux, which has none of them.
  for (const cmd of ['pushd sub >/dev/null && pwd', 'typeset X=1 && echo ok', 'hash -p /usr/bin/true acmetool\nacmetool']) {
    if (passes(cmd)) assert.equal(refused(cmd, cwd), null, cmd);
  }
  for (const cmd of [
    "sh <<'EOF'\nset -e\ntrue\nEOF", 'cat > out.txt <<EOF\nEOF', 'alias acmetool=true\ntrue',
    'exit 0\nacme-no-such-tool', 'true # acme-no-such-tool', "echo 'acme-no-such-tool' && true", 'X=1 true', '! false', '{ true; }',
  ]) {
    assert.ok(passes(cmd), cmd);
    assert.equal(refused(cmd, cwd), null, cmd);
  }
  assert.equal(refused('acme-no-such-tool &>/dev/null', cwd), null, 'a background job in dash');
});

test('a PATH entry inside the step folder counts through a symlink, before it exists', (t) => {
  const real = tempDir(t);
  mkdirSync(join(real, 'step'));
  const link = join(tempDir(t), 'link');
  symlinkSync(real, link);
  const PATH = `${join(link, 'step/node_modules/.bin')}:${process.env.PATH}`;
  assert.equal(refused('acme-no-such-tool ok', join(real, 'step'), { env: { PATH } }), null);
});

test('a python that is a script (a version manager\'s shim) is not asked for its modules', (t) => {
  const cwd = tempDir(t);
  const bin = tempDir(t);
  writeFileSync(join(bin, 'python3'), '#!/bin/sh\nexit 3\n');
  chmodSync(join(bin, 'python3'), 0o755);
  assert.deepEqual(lookAtCheck('python3 -m pytest', { cwd, env: { PATH: `${bin}:/usr/bin:/bin` } }), { refusal: null, advisory: null });
});

test('a check that changes where programs are found is never refused', (t) => {
  const cwd = tempDir(t);
  const bin = tempDir(t);
  writeFileSync(join(bin, 'acmetool'), '#!/bin/sh\nexit 0\n');
  chmodSync(join(bin, 'acmetool'), 0o755);
  writeFileSync(join(cwd, 'paths.txt'), bin);
  for (const cmd of [
    `PATH=${bin} && acmetool`, `export PATH=${bin} && acmetool`, `readonly PATH=${bin} && acmetool`, `declare PATH=${bin} && acmetool`,
    `typeset -x PATH=${bin} && acmetool`, 'read -r PATH <paths.txt; acmetool', `printf -v PATH %s ${bin} && acmetool`,
    `PATH+=:${bin} && acmetool`, `export PATH+=:${bin} && acmetool`, 'FOO+=bar true',
  ]) assert.equal(refused(cmd, cwd), null, cmd);
  assert.match(refused('echo PATHS && acme-no-such-tool', cwd) ?? '', /is not on the PATH/);
});

test('a program an install in the step\'s folder would add is never refused', (t) => {
  const cwd = tempDir(t);
  for (const extra of ['node_modules/.bin', join(cwd, 'venv/bin'), '']) {
    assert.equal(refused('acme-no-such-tool run', cwd, { env: { PATH: `${extra}:${process.env.PATH}` } }), null, extra);
  }
  // A ~ in a PATH entry is read as the shell reads it.
  const home = tempDir(t);
  mkdirSync(join(home, 'tbin'));
  writeFileSync(join(home, 'tbin/acmetool'), '#!/bin/sh\nexit 0\n');
  chmodSync(join(home, 'tbin/acmetool'), 0o755);
  assert.equal(refused('acmetool --x', cwd, { env: { HOME: home, PATH: `~/tbin:${process.env.PATH}` } }), null);
});

test('a missing program is only an advisory when the task has the worker install it', (t) => {
  const cwd = tempDir(t);
  const cmd = 'acme-no-such-tool --version';
  for (const task of ['Build the CLI, then run npm link.', 'Install just with brew, then add the recipes.', 'Set up the toolchain', 'cargo install --path .', 'Put the launcher in ~/.local/bin/ and make it executable', 'npm i -g acme',
    'Build the CLI and copy the binary to /usr/local/bin', 'Link the wrapper into ~/.local/bin.', 'Copy it to /usr/local/bin/acme-no-such-tool', 'Run yarn global add acme', 'npm -g i acme',
    'apk add shellcheck', 'sudo pacman -S jq', 'Download acme-no-such-tool and put it on this machine', 'Use rustup to add clippy', 'Add its folder to the PATH in ~/.zshrc',
    'Copy the binary to /usr/local/bin/.', 'Setup shellcheck on this machine', 'Reinstall shellcheck', 'mise use -g shellcheck']) {
    const look = lookAtCheck(cmd, { cwd, env, task });
    assert.equal(look.refusal, null, task);
    assert.match(look.advisory, /check needs "acme-no-such-tool", which is not on the PATH now .*has to install it/, task);
  }
  // Any other task: refused, also when it names the program.
  for (const task of ['Fix the parser until acme-no-such-tool passes', 'Combine the two parsers', '', undefined,
    'Fix the file path handling in src/a.js', 'Write the report to the absolute path given', 'Run node bin/cli.js and fix the crash', 'Fix the provisional invoice total',
    'Fix the beforeEach setup in the tests', 'Keep the first line #!/usr/bin/env node', 'It runs under /usr/bin/python3', 'Download the CSV and sum it', 'Read /work/acme/bin/cli.js']) assert.match(refused(cmd, cwd, { task }) ?? '', /cannot run/, String(task));
  assert.match(checksCannotRun([{ type: 'command', cmd }], { cwd, env, task: 'npm link it' }).advisories[0], /has to install it/);
});

test('looking for a python module runs no file of the folder it looks at', (t) => {
  let python3 = '';
  try { python3 = realpathSync(execFileSync('python3', ['-I', '-c', 'import sys;print(sys.executable)'], { encoding: 'utf8' }).trim()); } catch { /* no python here */ }
  if (!python3) { t.skip('no python3 on this machine'); return; }
  const cwd = tempDir(t);
  const bin = tempDir(t);
  symlinkSync(python3, join(bin, 'python3'));
  const mark = join(tempDir(t), 'ran');
  const trap = `open(${JSON.stringify(mark)}, 'a').write('x')\n`;
  mkdirSync(join(cwd, 'importlib'));
  writeFileSync(join(cwd, 'importlib/__init__.py'), trap);
  for (const name of ['importlib/util', 'contextlib', 'warnings', 'types', 'sitecustomize', 'usercustomize', 'encodings', 'pytest']) writeFileSync(join(cwd, `${name}.py`), trap);
  const at = { PATH: `${bin}:/usr/bin:/bin`, HOME: process.env.HOME };
  for (const flags of ['', '-I ', '-u ']) {
    // pytest.py lies in the folder, so the module is found: no advisory, and nothing ran.
    assert.deepEqual(lookAtCheck(`python3 ${flags}-m pytest`, { cwd, env: at }), { refusal: null, advisory: null });
  }
  mkdirSync(join(cwd, 'sub'));
  mkdirSync(join(cwd, 'src'));
  writeFileSync(join(cwd, 'src/sitecustomize.py'), trap);
  for (const extra of [{ PYTHONPATH: cwd }, { PYTHONPATH: '.' }, { PYTHONPATH: join(cwd, 'src') }, { PYTHONUSERBASE: join(cwd, 'src') }, { PYTHONHOME: cwd }]) {
    for (const cmd of ['python3 -m nox', 'cd sub && python3 -m nox']) assert.deepEqual(lookAtCheck(cmd, { cwd, env: { ...at, ...extra } }), { refusal: null, advisory: null }, `${cmd} ${JSON.stringify(extra)}`);
  }
  assert.equal(existsSync(mark), false, 'a file of the folder ran');
  // The look still works: a tool that is nowhere is named.
  const empty = tempDir(t);
  const calls = [];
  lookAtCheck('python3 -m nox', { cwd: empty, env: at, exec: (file, args, options) => { calls.push([file, options.cwd]); return execFileSync(file, args, options); } });
  assert.deepEqual(calls.map((c) => c[1]), [empty, '/']);
});
