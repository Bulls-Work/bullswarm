// The README and the guide are read by people who type what they see. Every
// command in them must exist in the program's own help, and every program
// they print must validate. Nothing here starts a worker.
import './home-guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { HELP_PATHS, helpText } from '../src/help.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const V3 = 'bullswarm.workflow.program.v3';
const PAGES = ['README.md', ...readdirSync(join(ROOT, 'docs', 'guide')).filter((name) => name.endsWith('.md')).sort().map((name) => `docs/guide/${name}`)];
const read = (path) => readFileSync(join(ROOT, path), 'utf8');
const blocks = (text) => [...text.matchAll(/^```(\w*)\n([\s\S]*?)^```$/gm)].map(([, lang, body]) => ({ lang, body }));

// Words as a shell splits them; a quoted text is one word marked as quoted.
function words(command) {
  const found = [];
  for (const [, double, single, bare] of command.matchAll(/"([^"]*)"|'([^']*)'|([^\s"']+)/g)) {
    if (bare === undefined) found.push({ text: double ?? single, quoted: true });
    else if (/^(#|[|;>&]+$)/.test(bare)) break;
    else found.push({ text: bare, quoted: false });
  }
  return found;
}

// Command lines (bash blocks), commands inside printed output (text blocks),
// and commands named in a sentence (`bullswarm …`).
function commandsOf(text) {
  const found = [];
  for (const { lang, body } of blocks(text)) {
    if (lang !== 'bash' && lang !== 'text') continue;
    for (const line of body.replace(/\\\n\s*/g, ' ').split('\n')) {
      if (line.trim().startsWith('#') || line.includes('`')) continue;
      const at = line.match(lang === 'bash' ? /^\s*(?:[A-Z_]+=\S+ )*(bullswarm(?: .*)?)$/ : /(?:^|\s)(bullswarm .*)$/);
      if (at) found.push(at[1]);
    }
  }
  for (const [, span] of text.replace(/^```(?:bash|json)\n[\s\S]*?^```$/gm, '').matchAll(/`(bullswarm [^`]+)`/g)) found.push(span.replace(/\s+/g, ' '));
  return found;
}

const helpKeys = new Set(HELP_PATHS.map((path) => path.join(' ')));

// What is wrong with one command line, or null.
function commandProblem(command) {
  const args = words(command).slice(1);
  const path = [];
  for (const word of args) {
    if (word.quoted || !helpKeys.has([...path, word.text].join(' '))) break;
    path.push(word.text);
  }
  const help = helpText(path);
  const name = ['bullswarm', ...path].join(' ');
  if (/^Removed in /.test(help.split('\n\n')[1])) return `${name} was removed`;
  const next = args[path.length];
  const hasChildren = [...helpKeys].some((key) => key.startsWith(path.length ? `${path.join(' ')} ` : '') && key !== path.join(' '));
  if (hasChildren && next && !next.quoted && /^[a-z][a-z-]*$/.test(next.text)) return `${name} has no subcommand ${next.text}`;
  for (const word of args) {
    const flag = word.quoted ? null : word.text.match(/^\[?--([a-z][\w-]*)/)?.[1];
    if (flag && !new RegExp(`--${flag}(?![\\w-])`).test(help)) return `${name} has no flag --${flag}`;
  }
  return null;
}

test('every command in the README and the guide exists in the help, with every flag', () => {
  let checked = 0;
  const problems = [];
  for (const page of PAGES) {
    for (const command of commandsOf(read(page))) {
      checked += 1;
      const problem = commandProblem(command);
      if (problem) problems.push(`${page}: ${command}\n    ${problem}`);
    }
  }
  assert.deepEqual(problems, []);
  assert.ok(checked >= 120, `commands checked: ${checked}`);
});

test('a made-up flag, a made-up subcommand and a removed command are found', () => {
  const page = (line) => `Text.\n\n\`\`\`bash\n# a note about --nothing\n${line}\n\`\`\`\n`;
  const problem = (line) => commandProblem(commandsOf(page(line))[0]);
  assert.equal(problem('bullswarm run --lane analyze --add-dir . --prompt "Use --nothing here" --json'), null);
  assert.equal(problem('bullswarm run --lane analyze --made-up "x"'), 'bullswarm run has no flag --made-up');
  assert.equal(problem('bullswarm workflow goal "x" \\\n  --porgram plan.json'), 'bullswarm workflow goal has no flag --porgram');
  assert.equal(problem('bullswarm workflow lanuch "x"'), 'bullswarm workflow has no subcommand lanuch');
  assert.equal(problem('bullswarm docter'), 'bullswarm has no subcommand docter');
  assert.equal(problem('BULLSWARM_ASCII=1 bullswarm workflow plan export ab12cd --out plan.json'), 'bullswarm workflow plan export was removed');
  assert.equal(commandProblem(commandsOf('Run `bullswarm pools --mad-up` now.')[0]), 'bullswarm pools has no flag --mad-up');
  assert.equal(commandProblem(commandsOf('```text\n  next: bullswarm workflow watch ab12cd --utnil trouble\n```\n')[0]), 'bullswarm workflow watch has no flag --utnil');
});

// `workflow plan validate` starts nothing; it runs with empty homes here.
function validate(program) {
  const root = mkdtempSync(join(tmpdir(), 'bullswarm-guide-'));
  try {
    for (const name of ['home', 'account', 'work']) mkdirSync(join(root, name));
    writeFileSync(join(root, 'work', 'plan.json'), JSON.stringify(program));
    const env = { ...process.env, HOME: join(root, 'account'), BULLSWARM_HOME: join(root, 'home'), BULLSWARM_NO_PACKAGED_PROVIDERS: '1' };
    delete env.BULLSWARM_DEPTH;
    delete env.CLAUDE_CONFIG_DIR;
    const run = spawnSync(process.execPath, [join(ROOT, 'bin', 'bullswarm.js'), 'workflow', 'plan', 'validate', 'Guide example', '--cwd', '.', '--program', 'plan.json', '--json'], { cwd: join(root, 'work'), env, encoding: 'utf8' });
    return { status: run.status, output: `${run.stdout}${run.stderr}` };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// The programs a page prints. A fragment for `workflow add` ({steps, …})
// becomes a program once the steps it waits for exist.
function programsOf(text) {
  return blocks(text).filter(({ lang, body }) => lang === 'json' && /"(?:steps|actions|schemaVersion)":/.test(body))
    .map(({ body }) => {
      const value = JSON.parse(body);
      if (value.schemaVersion) return value;
      const own = new Set(value.steps.map((step) => step.id));
      const earlier = [...new Set(value.steps.flatMap((step) => step.dependsOn ?? []))].filter((id) => !own.has(id));
      return { schemaVersion: V3, ...value, steps: [...earlier.map((id) => ({ id, prompt: 'An earlier step.' })), ...value.steps] };
    });
}

test('every program the README and the guide print validates', { timeout: 120_000 }, () => {
  const printed = new Map();
  for (const page of PAGES) {
    for (const program of programsOf(read(page))) {
      const result = validate(program);
      assert.equal(result.status, 0, `${page}: ${JSON.stringify(program).slice(0, 120)}\n${result.output}`);
      assert.equal(JSON.parse(result.output).action, 'plan-valid', page);
      printed.set(page, (printed.get(page) ?? 0) + 1);
    }
  }
  assert.deepEqual([...printed], [['docs/guide/getting-started.md', 1], ['docs/guide/playbook.md', 1], ['docs/guide/routing.md', 1], ['docs/guide/workflows.md', 2]]);
});

test('a broken program is found', () => {
  const [program] = programsOf(read('docs/guide/getting-started.md'));
  const broken = structuredClone(program);
  broken.steps[1].dependsOn = ['bulid'];
  const result = validate(broken);
  assert.equal(result.status, 2, result.output);
  assert.match(result.output, /bulid/);
  const old = validate({ schemaVersion: 'bullswarm.workflow.program.v2', actions: [] });
  assert.equal(old.status, 2, old.output);
  assert.match(old.output, /program-v2-refused/);
});
