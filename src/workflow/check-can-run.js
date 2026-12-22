// A command check that can never run (0.43.8): read the leading commands of
// each `evidence` command, before the step's worker starts, and refuse the step
// when one of them certainly cannot start: its program is not on the PATH, or
// `python -m <tool>` names a known tool (PYTHON_TOOLS) that python cannot find.
//
// It only looks. It never runs the check or any part of it. It asks the shell
// that will run the check whether it knows a name (`command -v`), and python
// whether it finds a module (`find_spec`), each killed after LOOK_MS.
// It refuses only what is certain: the reading stops at the first thing it
// cannot read for sure (`||`, `|`, `$(...)`, a variable or glob in the program
// position, a quote it cannot parse, a here-document, `if`/`for`, `eval`, `alias`,
// `exit`, `source`, a PATH change). A command decides the check only when no `;` or newline follows it
// and the whole text was read: `pnpm x; true` and `pnpm x && y || true` pass
// without pnpm. A program given as a path, a script file and the folder of a `cd`
// may be made by the worker, so they are never refused; nor is any program when
// a PATH entry is relative or inside the step's folder, where an install puts it. A missing `cd` folder
// is an advisory and ends the reading. A fault in this look gives no finding.
// Not caught: what a script calls inside (`bash check.sh`) or shell syntax the
// shell rejects (`sh check.sh` with bash-only lines).

import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';

// Tools a project installs, never a package the worker writes for this step.
const PYTHON_TOOLS = new Set(['pytest', 'mypy', 'ruff', 'black', 'isort', 'flake8', 'pylint', 'pyright', 'coverage', 'tox', 'nox']);
// A check that names one of these anywhere, or uses `+=`, may change which
// program or module is found, in more ways than are worth reading (`export`,
// `readonly`, `read PATH <file`, `printf -v PATH`): it is not looked at.
const CHANGES_LOOKUP = /(?<![A-Za-z0-9_])(PATH|PYTHON[A-Z0-9_]*|VIRTUAL_ENV)(?![A-Za-z0-9_])|\+=/;
const LOOK_MS = 3000;
// The looks of one step start no later than this after the first.
const STEP_LOOKS_MS = 6000;
// Read no further after these: they change what runs next, or run another program.
const STOPPERS = new Set([
  'if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'until', 'do', 'done', 'case', 'esac', 'select', 'function',
  '{', '}', '!', 'eval', 'exec', 'source', '.', 'trap', 'env', 'time', 'nohup', 'sudo', 'xargs', 'timeout', 'nice',
  'builtin', 'command', 'alias', 'unalias', 'hash', 'exit', 'return', 'enable', 'shopt', 'set', 'pushd', 'popd', 'break', 'continue',
]);
const PYTHON = /^python(\d+(\.\d+)?)?$/;
const SKIPPABLE_PYTHON_FLAGS = new Set(['-u', '-B', '-I', '-O', '-OO', '-E', '-s', '-S', '-q', '-b', '-bb', '-d', '-v']);

// Split a check into simple commands (lists of words) joined by `&&`, `;` or a
// newline, from the start. Returns { commands, complete, decides }: the readable
// ones, whether the whole text was read, and the index of the first command
// after the last `;` or newline (a failure before it does not fail the check).
function splitLeading(cmd) {
  const commands = [];
  let words = [];
  let word = null;
  let i = 0;
  let ended = 0;
  let decides = 0;
  const endWord = () => { if (word !== null) { words.push(word); word = null; } };
  const endCommand = () => { endWord(); if (words.length) { decides = ended; commands.push(words); } words = []; };
  const stop = () => ({ commands, complete: false, decides });
  while (i < cmd.length) {
    const ch = cmd[i];
    if (ch === "'") {
      const close = cmd.indexOf("'", i + 1);
      if (close < 0) return stop();
      // A quoted piece is literal: mark its special characters so the `$`/glob test skips them.
      word = `${word ?? ''}${mark(cmd.slice(i + 1, close))}`;
      i = close + 1;
    } else if (ch === '"') {
      const close = cmd.indexOf('"', i + 1);
      if (close < 0) return stop();
      const inner = cmd.slice(i + 1, close);
      if (/[$`\\]/.test(inner)) return stop();
      word = `${word ?? ''}${mark(inner)}`;
      i = close + 1;
    } else if (ch === '\\' || ch === '`' || ch === '(' || ch === ')') {
      return stop();
    } else if (ch === '$') {
      if (cmd[i + 1] === '(' || cmd[i + 1] === '{') return stop();
      word = `${word ?? ''}$`;
      i += 1;
    } else if (ch === '|' || (ch === '<' && cmd[i + 1] === '<')) {
      return stop();
    } else if (ch === '&') {
      if (cmd[i + 1] === '&') { endCommand(); i += 2; continue; }
      // `2>&1`, `>&2` belong to a redirect; a lone `&` backgrounds.
      // (`&>` is a redirect in bash and a background job in dash: not read.)
      if (cmd[i - 1] === '>' || cmd[i - 1] === '<') { word = `${word ?? ''}&`; i += 1; continue; }
      return stop();
    } else if (ch === ';') {
      if (cmd[i + 1] === ';') return stop();
      endCommand();
      ended = commands.length;
      i += 1;
    } else if (ch === '\n') {
      endCommand();
      ended = commands.length;
      i += 1;
    } else if (ch === ' ' || ch === '\t') {
      endWord();
      i += 1;
    } else if (ch === '#' && word === null) {
      while (i < cmd.length && cmd[i] !== '\n') i += 1;
    } else {
      word = `${word ?? ''}${ch}`;
      i += 1;
    }
  }
  endCommand();
  return { commands, complete: true, decides };
}

const mark = (value) => value.replace(/[$`*?[~{\\]/g, (m) => `\u0001${m}`);
const unquote = (value) => value.replace(/\u0001/g, '');
const hasExpansion = (value) => /[$`*?[~{]/.test(value.replace(/\u0001./g, ''));

const realOf = (path) => { try { return realpathSync(path); } catch { return path; } };
const inside = (path, folder) => { const rel = relative(folder, path); return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel)); };

// Whether what the worker does in its folder could put a program on this PATH.
const workerCanAdd = (pathValue, cwd) => pathValue.split(':')
  .some((entry) => !isAbsolute(entry) || inside(resolve(entry), cwd) || inside(realOf(entry), realOf(cwd)));

// Where the check's own shell finds `program` (a path, or the name of a
// builtin or function), '' when it does not, null when that is not known.
function shellFinds(program, { cwd, env, exec }) {
  try {
    return String(exec('/bin/sh', ['-c', 'command -v "$1"', 'sh', program], {
      cwd, env, timeout: LOOK_MS, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'ignore'],
    })).trim() || null;
  } catch (err) {
    return (err?.status === 1 || err?.status === 127) && !err.signal ? '' : null;
  }
}

function pythonLacks(python, args, { cwd, env, exec }) {
  let at = 0;
  while (at < args.length && SKIPPABLE_PYTHON_FLAGS.has(args[at])) at += 1;
  if (args[at] !== '-m') return null;
  const module = args[at + 1];
  if (!module || !/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)*$/.test(module)) return null;
  const top = module.split('.')[0];
  if (!PYTHON_TOOLS.has(top)) return null;
  try {
    exec(python, ['-c', 'import importlib.util,sys;sys.exit(0 if importlib.util.find_spec(sys.argv[1]) else 3)', top], {
      cwd, env, timeout: LOOK_MS, killSignal: 'SIGKILL', stdio: 'ignore',
    });
    return null;
  } catch (err) {
    // Only python's own "not found" code counts; a timeout, a crash or any other code is unknown.
    return err?.status === 3 && !err?.signal ? top : null;
  }
}

/**
 * Look at one command check. Returns `{ refusal, advisory }`, each a line or
 * null. `refusal` is the step's why, `check cannot run: ...`.
 */
export function lookAtCheck(cmd, { cwd, env = process.env, exec = execFileSync } = {}) {
  const none = { refusal: null, advisory: null };
  try {
    if (typeof cmd !== 'string' || !cmd.trim() || !cwd || typeof env.PATH !== 'string') return none;
    const fix = 'fix the check or install it, then run the step again';
    if (CHANGES_LOOKUP.test(cmd) || workerCanAdd(env.PATH, cwd)) return none;
    let dir = cwd;
    const began = Date.now();
    const { commands, complete, decides } = splitLeading(cmd);
    for (const [index, words] of commands.entries()) {
      const certain = complete && index >= decides;
      let at = 0;
      // `VAR=x cmd`: an assignment with an expansion ends the reading.
      while (at < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[at])) {
        if (hasExpansion(words[at].replace(/^[^=]*=/, ''))) return none;
        at += 1;
      }
      if (at === words.length) continue; // only plain assignments
      const raw = words[at];
      if (hasExpansion(raw) || /[<>]/.test(raw)) return none;
      const program = unquote(raw);
      if (STOPPERS.has(program)) return none;
      const args = words.slice(at + 1).map(unquote);
      if (program === 'cd') {
        const target = args[0];
        if (target === undefined || target === '-' || target.startsWith('-') || words.slice(at + 1).some(hasExpansion)) return none;
        const next = resolve(dir, target);
        let isDir = false;
        try { isDir = statSync(next).isDirectory(); } catch { /* missing */ }
        if (!isDir) return { refusal: null, advisory: `check reads "cd ${target}", but there is no folder ${next} yet (${cmd}); nothing more was looked at` };
        dir = next;
        continue;
      }
      if (program.includes('/')) continue;
      // A name that does not decide the check needs no look.
      if (!certain) continue;
      if (Date.now() - began > STEP_LOOKS_MS) return none;
      const found = shellFinds(program, { cwd: dir, env, exec });
      if (found === null) return none;
      if (found === '') return { refusal: `check cannot run: "${program}" is not on the PATH (${cmd}); ${fix}`, advisory: null };
      if (PYTHON.test(program)) {
        if (!isAbsolute(found) || inside(realOf(found), realOf(cwd))) return none;
        const missing = pythonLacks(found, args, { cwd: dir, env, exec });
        if (missing) return { refusal: `check cannot run: ${program} cannot find the module "${missing}" (${cmd}); ${fix}`, advisory: null };
      }
    }
    return none;
  } catch {
    return none;
  }
}

/** The first refusal among a step's command checks, or null; `advisories` are the other lines. */
export function checksCannotRun(items, options = {}) {
  const advisories = [];
  const started = Date.now();
  for (const item of Array.isArray(items) ? items : []) {
    if (item?.type !== 'command') continue;
    if (Date.now() - started > STEP_LOOKS_MS) break;
    const { refusal, advisory } = lookAtCheck(item.cmd, options);
    if (refusal) return { refusal, advisories };
    if (advisory) advisories.push(advisory);
  }
  return { refusal: null, advisories };
}
