// A command check that can never run (0.43.8): read the leading commands of
// each `evidence` command, before the step's worker starts, and refuse the step
// when one of them certainly cannot start: its program is not on the PATH, or
// `python -m <tool>` names a known tool (PYTHON_TOOLS) that python cannot find.
//
// It only looks. It never runs the check or any part of it; the one process it
// starts is `python -c "find_spec(...)"`, for a module, with a 5 s limit.
// It refuses only what is certain: the reading stops at the first thing it
// cannot read for sure (`||`, `|`, `$(...)`, a variable or glob in the program
// position, a quote it cannot parse, `if`/`for`, `eval`, `source`, a PATH
// change). A command decides the check only when no `;` or newline follows it
// and the whole text was read: `pnpm x; true` and `pnpm x && y || true` pass
// without pnpm. A program given as a path, a script file and the folder of a `cd`
// may be made by the worker, so they are never refused. A missing `cd` folder
// is an advisory and ends the reading. A fault in this look gives no finding.
// Not caught: what a script calls inside (`bash check.sh`) or shell syntax the
// shell rejects (`sh check.sh` with bash-only lines).

import { accessSync, constants, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';

// Tools a project installs, never a package the worker writes for this step.
const PYTHON_TOOLS = new Set(['pytest', 'mypy', 'ruff', 'black', 'isort', 'flake8', 'pylint', 'pyright', 'coverage', 'tox', 'nox']);
// Assignments that change which program or module is found.
const CHANGES_LOOKUP = /^(PATH|PYTHON\w*|VIRTUAL_ENV)=/;
const MODULE_LOOK_MS = 5000;
const BUILTINS = new Set([
  ':', 'cd', 'echo', 'printf', 'true', 'false', 'test', '[', 'pwd', 'read', 'shift', 'exit', 'return', 'umask',
  'wait', 'ulimit', 'type', 'hash', 'getopts', 'set', 'unset', 'export', 'readonly', 'local', 'alias', 'unalias',
  'times', 'break', 'continue', 'command',
]);
// Read no further after these: they change what runs next, or run another program.
const STOPPERS = new Set([
  'if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'until', 'do', 'done', 'case', 'esac', 'select', 'function',
  '{', '}', '!', 'eval', 'exec', 'source', '.', 'trap', 'env', 'time', 'nohup', 'sudo', 'xargs', 'timeout', 'nice',
  'builtin', 'command',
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
    } else if (ch === '|') {
      return stop();
    } else if (ch === '&') {
      if (cmd[i + 1] === '&') { endCommand(); i += 2; continue; }
      // `2>&1`, `>&2`, `&>file` belong to a redirect; a lone `&` backgrounds.
      if (cmd[i - 1] === '>' || cmd[i - 1] === '<' || cmd[i + 1] === '>') { word = `${word ?? ''}&`; i += 1; continue; }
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

function onPath(program, pathValue, cwd) {
  for (const entry of pathValue.split(':')) {
    const file = join(entry === '' ? cwd : (isAbsolute(entry) ? entry : resolve(cwd, entry)), program);
    try {
      if (statSync(file).isFile()) { accessSync(file, constants.X_OK); return file; }
    } catch { /* not here */ }
  }
  return null;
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
      cwd, env, timeout: MODULE_LOOK_MS, stdio: 'ignore',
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
    let dir = cwd;
    const { commands, complete, decides } = splitLeading(cmd);
    for (const [index, words] of commands.entries()) {
      const certain = complete && index >= decides;
      let at = 0;
      // `VAR=x cmd`: an assignment of PATH, or of anything with an expansion, ends the reading.
      while (at < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[at])) {
        if (CHANGES_LOOKUP.test(words[at]) || hasExpansion(words[at].replace(/^[^=]*=/, ''))) return none;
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
      if (program === 'export' && args.some((arg) => CHANGES_LOOKUP.test(arg))) return none;
      if (BUILTINS.has(program) || program.includes('/')) continue;
      const found = onPath(program, env.PATH, dir);
      if (!found && !certain) return none;
      if (!found) return { refusal: `check cannot run: "${program}" is not on the PATH (${cmd}); ${fix}`, advisory: null };
      if (certain && PYTHON.test(program)) {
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
  for (const item of Array.isArray(items) ? items : []) {
    if (item?.type !== 'command') continue;
    const { refusal, advisory } = lookAtCheck(item.cmd, options);
    if (refusal) return { refusal, advisories };
    if (advisory) advisories.push(advisory);
  }
  return { refusal: null, advisories };
}
