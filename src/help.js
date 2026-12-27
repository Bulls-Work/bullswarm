// Central CLI help tree — the single source of truth for every command's
// synopsis, positional arguments, aliases, and public options. Both the
// `--help`/`-h`/`help` renderer below AND the real argument parsers in
// src/cli.js, src/strategy-cli.js, src/integrate.js, and src/workflow/*.js
// read usage text from this tree via usageLine()/helpText() instead of
// hand-typing their own copies, so the two can no longer drift apart.
//
// Help is resolved before setup or command dispatch (see helpForArgs() and
// its caller in src/cli.js's main()) so `--help` is side-effect free even
// for commands that normally touch state. This module must stay free of
// filesystem/network imports and side effects at load time to preserve that
// guarantee — it only builds plain strings from literals.

// --- rich-leaf renderer -----------------------------------------------------
// Used for the "core surface" commands (root, setup, integrate, run,
// strategy) per the CLI help richness bar: every leaf gets a purpose, its
// positional arguments, every public option (with default where
// applicable), safety/side-effect notes, a runnable example, and the
// natural next command. Hidden/internal flags are never listed here.

function fmtList(items) {
  if (!items.length) return '  (none)';
  const width = Math.max(...items.map((i) => i.label.length));
  return items.map((i) => `  ${i.label.padEnd(width)}  ${i.desc}`).join('\n');
}

function fmtOptions(options) {
  return fmtList(options.map((o) => ({
    label: o.flag,
    desc: o.default != null ? `${o.desc} (default: ${o.default})` : o.desc,
  })));
}

function fmtBullets(lines) {
  return lines.map((l) => `  - ${l}`).join('\n');
}

function fmtExamples(examples) {
  return examples.map((e) => `  $ ${e.cmd}${e.note ? `\n    # ${e.note}` : ''}`).join('\n');
}

function rich({ usage, purpose, argsTitle = 'Arguments', args = [], options = [], safety, examples, next }) {
  return [
    `Usage: ${usage}`,
    purpose,
    `${argsTitle}:\n${fmtList(args.map((a) => ({ label: a.name, desc: a.desc })))}`,
    `Options:\n${fmtOptions(options)}`,
    `Safety:\n${fmtBullets(Array.isArray(safety) ? safety : [safety])}`,
    `Example:\n${fmtExamples(examples)}`,
    `Next: ${next}`,
  ].join('\n\n');
}

// --- root -------------------------------------------------------------------

const top = rich({
  usage: 'bullswarm <command> [options]',
  purpose: 'Route work across coding-agent subscriptions and judge the result by facts before treating '
    + 'it as done. There are exactly two ways to start work: `bullswarm run` runs one bounded task as a '
    + 'one-step workflow, and `bullswarm workflow goal --program` runs a workflow you write from four '
    + 'blocks: steps (one agent task each, with an optional checked JSON answer), phases (a label that '
    + 'groups steps), gates (the run stops there for you) and loops (steps that repeat until an answer '
    + 'says stop, or until a review finds nothing new). Bare `bullswarm` opens the dashboard — '
    + 'Home, Runs, Run, Step, Budget, Stats, Fleet, Help — once this machine is configured, and the setup control '
    + "center when it is not. Reach for a specific command's --help for full options.",
  argsTitle: 'Commands',
  args: [
    { name: 'setup', desc: 'discover and configure installed coding agents' },
    { name: 'integrate', desc: 'register Bullswarm guidance with Codex, Claude, Grok, and AGY' },
    { name: 'run', desc: 'run one bounded task as a one-step workflow' },
    { name: 'health', desc: 're-judge saved delegate outputs' },
    { name: 'pools', desc: 'show routing pools, meters, load, and spent windows; label manages display names, hide takes pools off the meter views' },
    { name: 'place', desc: 'choose the Claude Code login a long-lived caller should start on' },
    { name: 'assignments', desc: 'list the work in flight right now across every Bullswarm process' },
    { name: 'caps', desc: 'show or set how many steps each caller and each pool may run at once (over a cap, steps queue)' },
    { name: 'strategy', desc: 'discover models and manage each pool\'s model per tier' },
    { name: 'provider', desc: 'list, enable, validate, scaffold, and probe the providers that define pools' },
    { name: 'doctor', desc: 'report installation readiness' },
    { name: 'home', desc: 'make a selective, dashboard-readable snapshot of a Bullswarm home' },
    { name: 'workflow', desc: 'write, run, watch and steer workflows of steps, phases, gates and loops' },
    { name: 'runs', desc: 'alias for workflow runs' },
    { name: 'version', desc: 'print the installed version' },
    { name: 'update', desc: 'upgrade the installed package to the latest published version' },
  ],
  options: [
    { flag: '--yes', desc: 'bare `bullswarm` only: skip the dashboard and the interactive wizard and auto-initialize with discovered defaults. It takes the `bullswarm setup` path, so it accepts every option that command documents', default: 'prompts on a TTY; auto-initializes for a non-TTY caller' },
    { flag: '--setup', desc: 'bare `bullswarm` only: open the interactive setup control center even when this machine is already configured', default: 'off — a configured terminal opens the dashboard' },
  ],
  safety: [
    'every command below except a --help/-h/help invocation self-initializes ~/.bullswarm/state.json (or $BULLSWARM_HOME) on first use',
    '--help/-h/help never reads or writes state, calls a network endpoint, or spawns a process, on any command',
    'an unrecognized option is a usage error on every command: Bullswarm prints "unknown flag --name" plus that '
      + "command's synopsis and exits 2, before self-initializing, routing, or spawning anything — a typo can no "
      + 'longer launch a run',
    'malformed option values are rejected at the same boundary with exit 2 (for example a missing --lane, or a '
      + '--limit that is not a positive integer)',
  ],
  examples: [
    { cmd: 'bullswarm', note: 'open the dashboard once this machine is configured; an unconfigured machine opens setup instead' },
    { cmd: 'bullswarm --setup && bullswarm workflow tui --json', note: 'force setup on a configured machine, then read the dashboard\'s run list non-interactively' },
    { cmd: 'bullswarm setup --yes && bullswarm run --lane analyze "audit this repo for TODOs"', note: 'one-time initialization, then one bounded task' },
    { cmd: 'bullswarm workflow goal "Fix the parser and add tests" --cwd . --program plan.json', note: 'run a program you wrote; bullswarm workflow plan contract prints the format' },
  ],
  next: "bullswarm <command> --help for that command's full arguments, options, and defaults.",
});

// --- setup --------------------------------------------------------------------

const setupText = rich({
  usage: 'bullswarm setup [--wizard] [--yes] [--strategy] [--integrate] [--agents <list>] [--json]',
  purpose: 'Discover installed agent CLIs (codex, claude, grok, agy, ...) and initialize local '
    + 'routing state. Bare setup on a TTY opens the provider/model control center; agents '
    + 'and CI retain deterministic non-interactive setup. On a machine that is already '
    + 'configured, bare `bullswarm` opens the dashboard instead — `bullswarm --setup` forces '
    + 'this setup path from there, and the dashboard\'s Usage page reaches it with [edit].',
  args: [],
  options: [
    { flag: '--wizard', desc: 'open the comprehensive question-based wizard for worktree, reasoning-depth, and integration settings', default: 'off; bare setup opens the provider/model control center' },
    { flag: '--yes', desc: 'skip interactive setup and initialize with discovered defaults', default: 'interactive control center on a TTY' },
    { flag: '--strategy', desc: 'discover models, set each pool\'s recommended model per effort tier (its rungs; no tier is pinned), and enable strategy autopilot; requires --yes', default: 'off' },
    { flag: '--integrate', desc: 'also install agent integration (skill symlink + awareness block); requires --yes', default: 'off' },
    { flag: '--agents <list>', desc: 'comma-separated agent list for --integrate (codex, claude, grok, agy)', default: 'codex, claude, grok, plus agy when installed' },
    { flag: '--json', desc: 'print a machine-readable result instead of human summary lines', default: 'human summary' },
  ],
  safety: [
    'writes ~/.bullswarm/state.json and routing.json (or $BULLSWARM_HOME equivalents)',
    'with --integrate --yes, also writes symlinks and awareness-block markers under each selected agent\'s global config directory (~/.codex, ~/.claude, ~/.grok, ~/.gemini/config)',
    'a non-TTY caller (the common case for an agent) auto-applies discovered defaults without prompting, even without --yes',
    'a pool that a person turned off stays off: setup names it with the command that turns it on (--json: leftOff), and the wizard asks about it with [y/N], or lists it and leaves it off when other pools of the same provider are on',
    '--wizard shows each suggested rung with its benchmark evidence and asks one reasoning level per configured effort tier; Enter keeps that connector\'s own default and writes nothing, and agents set the same values with bullswarm strategy set-reasoning or set-rung',
  ],
  examples: [
    { cmd: 'bullswarm --setup', note: 'open this same control center from a machine where bare `bullswarm` would open the dashboard' },
    { cmd: 'bullswarm setup', note: 'browse providers, models, effort tiers, meters, and effective routes interactively; open a provider and use ←/→ on a tier to set its reasoning level' },
    { cmd: 'bullswarm setup --wizard', note: 'use the broader question-based configuration flow, including reasoning depth per effort tier' },
    { cmd: 'bullswarm setup --yes --integrate --agents claude,codex', note: 'non-interactive initialization plus agent integration; safe in CI or from an agent' },
  ],
  next: 'bullswarm doctor to confirm readiness, then bullswarm run or bullswarm workflow goal to dispatch work.',
});

// --- home ---------------------------------------------------------------------

const homeText = rich({
  usage: 'bullswarm home <command> [options]',
  purpose: 'Keep the Bullswarm home small and inspectable. `home snapshot` makes a compact, '
    + 'safe copy for dashboard tests and bug reports (the source home is read-only); '
    + '`home prune` removes the disposable workspace copies of old finished runs; '
    + '`home status` shows the retention policy and what background maintenance last did.',
  argsTitle: 'Commands',
  args: [
    { name: 'snapshot <dest>', desc: 'copy routing, meters, providers, the single-task ledger, and a selected set of workflow run directories' },
    { name: 'prune', desc: 'list (--dry-run) or remove (--yes) the workspaces/ copies inside finished runs older than the retention limit' },
    { name: 'status', desc: 'retention policy, workspace bytes on disk, and the last result of each background job (prune, reprice)' },
  ],
  options: [],
  safety: [
    'never writes the source home; the destination must be outside both the source and ~/.bullswarm',
    'the copied history index is rebuilt from the selected workflow directories so Home, Runs, and Stats agree about what is present',
    'single-task records remain available through the copied state, assignments, and runs surfaces; workflow directories are the trimmed surface',
  ],
  examples: [
    { cmd: 'bullswarm home snapshot /tmp/bsw-snapshot --recent 3 --no-streams --json', note: 'make a small dashboard fixture from the current home' },
    { cmd: 'bullswarm home prune --dry-run', note: 'list the workspaces that would go and how many bytes they hold' },
    { cmd: 'bullswarm home status', note: 'retention policy and the last prune / reprice results' },
  ],
  next: 'bullswarm home snapshot <dest> --help for selection and stream-retention options; bullswarm home prune --help for the retention rules.',
});

const homePruneText = rich({
  usage: 'bullswarm home prune [--dry-run|--yes] [--days <n>] [--json]  (background: --auto [--trigger <name>])',
  purpose: 'Remove the disposable `workspaces/` copies inside finished workflow runs older than '
    + 'the retention limit. `state.json.retention` sets the limit — `{ "enabled": true, '
    + '"workspacesDays": 7 }` are the defaults — and the same rule runs automatically in the '
    + 'background after runs finish and when the dashboard opens. With neither --dry-run nor '
    + '--yes the command only lists.',
  options: [
    { flag: '--dry-run', desc: 'list the workspaces that would be removed and their bytes; change nothing', default: 'on unless --yes is given' },
    { flag: '--yes', desc: 'remove them; each run is leased and rechecked first, git worktrees are unregistered before their files go', default: 'list only' },
    { flag: '--days <n>', desc: 'use this age limit instead of state.json.retention.workspacesDays for this command', default: 'the configured limit, 7 if unset' },
    { flag: '--auto', desc: 'what the background job runs: honours retention.enabled, waits out the last result (6 hours), takes the prune lock, applies, records the result', default: 'off' },
    { flag: '--trigger <name>', desc: 'label recorded with an --auto result (kernel, dashboard, watch)', default: 'auto' },
    { flag: '--json', desc: 'print the policy, candidates with paths and bytes, skipped runs, removed counts and failures as JSON', default: 'human summary' },
  ],
  safety: [
    'only `workflows/<run>/workspaces/<action>` is removed; state, results, reports, events, streams, task/out/diff files, contracts, receipts and history are never touched',
    'only completed, partial, cancelled or failed runs qualify, measured from their own finishedAt; interrupted, paused, running, legacy and unreadable runs are kept, and so is any run whose kernel lease is held',
    'a symlinked run directory, workspaces directory or workspace is skipped; a symlink inside a copy is unlinked, never followed',
    'the result is recorded under <home>/maintenance/prune.json and shown by `bullswarm home status`',
  ],
  examples: [
    { cmd: 'bullswarm home prune --dry-run --json', note: 'machine-readable list of what would go, with bytes' },
    { cmd: 'bullswarm home prune --yes --days 3', note: 'remove workspaces of runs finished more than 3 days ago' },
  ],
  next: 'bullswarm home status to see the last prune result.',
});

const homeStatusText = rich({
  usage: 'bullswarm home status [--json]',
  purpose: 'Show the home\'s retention policy, how many bytes the workspaces/ copies hold and how many '
    + 'are reclaimable now, and the last recorded result of each background job (prune, reprice) with '
    + 'its time and trigger. Read-only.',
  options: [
    { flag: '--json', desc: 'print the policy, workspace totals and every recorded job result as JSON', default: 'human summary' },
  ],
  safety: [
    'never writes the home; results come from <home>/maintenance/<job>.json',
  ],
  examples: [
    { cmd: 'bullswarm home status', note: 'is the background prune on, and when did it last run' },
  ],
  next: 'bullswarm home prune --dry-run to list what is reclaimable.',
});

const homeSnapshotText = rich({
  usage: 'bullswarm home snapshot <dest> [--runs <shortId,...>|--recent <n>] [--since <date>] [--no-streams] [--json]',
  purpose: 'Copy a selected slice of a Bullswarm home into a new directory. The default '
    + 'keeps the three newest workflow runs, copies the routing/meter/provider state and '
    + 'the single-task ledger, then rebuilds history rollups and the index in the copy.',
  args: [
    { name: '<dest>', desc: 'new destination directory; it must be empty or not exist and must not be inside ~/.bullswarm' },
  ],
  options: [
    { flag: '--runs <shortId,...>', desc: 'copy these workflow runs by short id or full wf-... run id; comma-separated', default: 'three newest runs' },
    { flag: '--recent <n>', desc: 'copy the newest n workflow runs', default: '3' },
    { flag: '--since <date>', desc: 'only select runs started at or after this ISO/date-only bound (durations such as 7d are also accepted)', default: 'unbounded' },
    { flag: '--no-streams', desc: 'omit stream-*.jsonl and stdout-*.log files from copied workflow directories', default: 'keep stream and stdout files' },
    { flag: '--json', desc: 'print the destination, byte size, and selected run list as JSON', default: 'human summary' },
  ],
  safety: [
    'reads the source home without modifying it; refuses a destination inside the source or the live ~/.bullswarm',
    'refuses a non-empty destination rather than deleting or overwriting existing data',
    'rebuilds history/runs.jsonl and each selected run rollup from the copied workflow directories; unfinished runs remain visible but are not indexed as finished',
  ],
  examples: [
    { cmd: 'bullswarm home snapshot /tmp/bsw-snap-test --recent 3 --json', note: 'machine-readable size and run list for a three-run fixture' },
    { cmd: 'bullswarm home snapshot /tmp/bsw-failure --runs ab12cd,ef34gh --no-streams', note: 'copy two explicit runs without large stream artifacts' },
  ],
  next: 'BULLSWARM_HOME=/tmp/bsw-snap-test bullswarm workflow tui --json to inspect exactly the copied workflow catalogue; ordinary homes use --all for historical runs.',
});

// --- integrate ----------------------------------------------------------------

const integrateText = rich({
  usage: 'bullswarm integrate <status|install|remove|retire-legacy> [options]',
  purpose: 'Manage the packaged Bullswarm skill and a short recursion-safe awareness rule '
    + "inside each installed coding agent's global configuration, so agents can discover "
    + 'Bullswarm on their own.',
  argsTitle: 'Commands',
  args: [
    { name: 'status', desc: 'report install state per agent (default when no subcommand is given)' },
    { name: 'install', desc: 'symlink the skill and append the awareness block; for Claude also link the Claude Mod and enable function hooks' },
    { name: 'remove', desc: 'remove only the Bullswarm-managed symlinks, awareness block and hooks flag' },
    { name: 'retire-legacy', desc: 'recoverably archive the retired pre-Bullswarm offload skill' },
  ],
  options: [
    { flag: '--agents codex,claude,grok,agy', desc: 'restrict the action to specific agents', default: 'codex, claude, grok, plus agy when installed' },
    { flag: '--json', desc: 'machine-readable output' },
  ],
  safety: [
    'install/remove write outside this repo, under each agent\'s home-dir config (~/.codex, ~/.claude, ~/.grok, ~/.gemini/config); status only reads integration files, though the common CLI bootstrap may initialize ~/.bullswarm state on a fresh machine',
    'for Claude, install links ~/.claude/skills/bullswarm-mod to the packaged Claude Mod and sets env.CLAUDE_CODE_ENABLE_FUNCTION_HOOKS to "1" in ~/.claude/settings.json (function hooks are early access in Claude Code); remove unlinks the mod and clears that key',
    'the Claude Mod shows runs and usage; it routes Claude\'s own subagents only after you type /bullswarm on',
    'for AGY, install creates ~/.gemini/config/skills/bullswarm/ with top-level entry symlinks into skill/ (AGY ignores a symlinked skill directory) and manages ~/.gemini/config/AGENTS.md',
    'install refuses to replace a non-Bullswarm file found at the same path',
    'retire-legacy renames (moves), never deletes, the legacy skill directory',
  ],
  examples: [
    { cmd: 'bullswarm integrate status', note: 'check which agents already have the skill, awareness block and (for Claude) the mod installed' },
  ],
  next: 'bullswarm integrate install --yes to install for all discovered agents.',
});

const integrateStatusText = rich({
  usage: 'bullswarm integrate status [--agents codex,claude,grok,agy] [--json]',
  purpose: 'Report, per agent, whether the packaged skill symlink and the awareness block are '
    + 'installed (for Claude, also the Claude Mod link and the function-hooks flag), and whether '
    + 'a legacy pre-Bullswarm offload skill needs retiring.',
  args: [],
  options: [
    { flag: '--agents codex,claude,grok,agy', desc: 'restrict the report to specific agents', default: 'codex, claude, grok, plus agy when installed' },
    { flag: '--json', desc: 'machine-readable output', default: 'human summary lines' },
  ],
  safety: ['does not change agent integration files; the common CLI bootstrap may initialize ~/.bullswarm state on a fresh machine'],
  examples: [{ cmd: 'bullswarm integrate status --json' }],
  next: 'bullswarm integrate install --yes if anything reported is missing.',
});

const integrateInstallText = rich({
  usage: 'bullswarm integrate install [--agents codex,claude,grok,agy] --yes [--json]',
  purpose: "Symlink the packaged Bullswarm skill and append the awareness block marker into "
    + "each selected agent's global instructions file. For Claude, also link the Claude Mod "
    + "(mods/bullswarm) under ~/.claude/skills and set CLAUDE_CODE_ENABLE_FUNCTION_HOOKS in "
    + "~/.claude/settings.json so Claude Code loads it in every session. The Mod's routing of "
    + "Claude's own subagents starts off; /bullswarm on turns it on.",
  args: [],
  options: [
    { flag: '--agents codex,claude,grok,agy', desc: 'restrict install to specific agents', default: 'codex, claude, grok, plus agy when installed' },
    { flag: '--yes', desc: 'required — approves writing global agent configuration', default: 'none; the command refuses without it' },
    { flag: '--json', desc: 'machine-readable output' },
  ],
  safety: [
    "writes/symlinks under each agent's global config directory (~/.codex, ~/.claude, ~/.grok, ~/.gemini/config)",
    'refuses to replace a non-Bullswarm skill path instead of overwriting it',
    'edits only the env.CLAUDE_CODE_ENABLE_FUNCTION_HOOKS key of ~/.claude/settings.json and leaves a file that is not a JSON object alone, reporting it',
    'idempotent: re-running after a successful install makes no further changes',
  ],
  examples: [{ cmd: 'bullswarm integrate install --agents codex,claude --yes' }],
  next: 'bullswarm integrate status to confirm the install.',
});

const integrateRemoveText = rich({
  usage: 'bullswarm integrate remove [--agents codex,claude,grok,agy] --yes [--json]',
  purpose: 'Remove only the Bullswarm-managed skill symlink and awareness marker block, '
    + "leaving any other content in the agent's configuration untouched.",
  args: [],
  options: [
    { flag: '--agents codex,claude,grok,agy', desc: 'restrict removal to specific agents', default: 'codex, claude, grok, plus agy when installed' },
    { flag: '--yes', desc: 'required — approves editing global agent configuration', default: 'none; the command refuses without it' },
    { flag: '--json', desc: 'machine-readable output' },
  ],
  safety: [
    "writes under each agent's global config directory (~/.codex, ~/.claude, ~/.grok, ~/.gemini/config)",
    'only deletes the Bullswarm symlink and strips the marker block; a conflicting non-symlink path is left untouched, not deleted',
  ],
  examples: [{ cmd: 'bullswarm integrate remove --yes' }],
  next: 'bullswarm integrate status to confirm removal.',
});

const integrateRetireLegacyText = rich({
  usage: 'bullswarm integrate retire-legacy --yes [--json]',
  purpose: 'Recoverably archive the retired pre-Bullswarm ~/.claude/skills/offload skill so it '
    + 'stops shadowing Bullswarm guidance for Claude.',
  args: [],
  options: [
    { flag: '--yes', desc: 'required — approves moving a user skill directory', default: 'none; the command refuses without it' },
    { flag: '--json', desc: 'machine-readable output' },
  ],
  safety: [
    'renames (moves) the directory into ~/.claude/skills-archive/; it is never deleted',
    'a no-op, reported as such, if the legacy skill is not installed',
  ],
  examples: [{ cmd: 'bullswarm integrate retire-legacy --yes' }],
  next: 'bullswarm integrate status to confirm.',
});

// --- run ------------------------------------------------------------------------

const runText = rich({
  usage: 'bullswarm run --lane <analyze|build|chore> --add-dir <dir> (--task-file <file> | --prompt <text> | <task text...>) [options]',
  purpose: 'Run one bounded task as a one-step workflow: the kernel routes it to the pool with '
    + 'the most quota headroom, judges it by facts (exit, deliverable, and the typed answer when '
    + '--answer-schema is given), records it under workflows/<id>/, and prints the verdict. Without --json an analyze run prints the '
    + 'worker\'s answer too, each line behind a `|`, up to 60 lines (not with --answer-schema).',
  args: [
    { name: '<task text...>', desc: 'the task prompt, as trailing words; mutually exclusive with --prompt and --task-file' },
  ],
  options: [
    { flag: '--lane <analyze|build|chore>', desc: 'which routing lane to use: analyze (exploratory/large; asks the worker not to change files, it keeps your account\'s rights), build (implementation), chore (small/cheap)', default: 'required — omitting it, or passing anything else, exits 2' },
    { flag: '--add-dir <dir>', desc: 'working directory the delegate operates in', default: 'current directory' },
    { flag: '--task-file <file>', desc: 'read the task text from a file instead of trailing words' },
    { flag: '--prompt <text>', desc: 'pass the task text inline as one flag value' },
    { flag: '--effort <high|medium|low>', desc: 'override the effort tier used for model-tier routing', default: 'derived from --lane (analyze→medium, build→medium, chore→low)' },
    { flag: '--reasoning <low|medium|high|xhigh|max|default>', desc: "run-wide thinking-level override, clamped to what the picked pool's connector accepts; `default` passes nothing and lets the delegate CLI's own configuration decide", default: 'strategy reasoning setting for the effort tier, else the connector default' },
    { flag: '--model <model>', desc: "run on exactly this model: only pools whose last model discovery (strategy refresh) lists it stay eligible, spare quota picks among them, and nothing substitutes another model; with none able to run it the run comes back to you with each pool's reason. Prefer --effort, which lets routing choose the model", default: "the effort tier's model on the picked pool" },
    { flag: '--answer-schema <file>', desc: 'a JSON schema for a typed answer: the worker writes its answer as JSON to a file Bullswarm names, and the verdict carries `answer` and `answerCheck`; a mismatch is failure kind schema. A valid answer\'s file:line citations are checked against the cwd, --add-dir and the files the worker read: one that is not there fails as bad-citation, and the verdict carries `citations`', default: 'none — no typed answer' },
    { flag: '--no-citation-check', desc: 'with --answer-schema: do not check the answer\'s file:line citations (for an answer that quotes other people\'s references on purpose)', default: 'off — citations are checked' },
    { flag: '--connected-tools', desc: 'let the worker start its login\'s connected tools (MCP servers); only a named Claude login (claude-code:<name>) can, so the run goes to no other pool and, with none free, comes back to you', default: 'off — a worker on a Claude login starts none; other tools start whatever their own configuration lists' },
    { flag: '--read-only', desc: 'start the worker so it cannot change files on this computer (analyze only, macOS only for now): it reads files in its folders and uses the web, with no commands and no git; only a pool whose tool has a read-only mode takes it (claude-code, its own rules; agy, a macOS lock, only when you name it with --use-pool agy, and with the files to read named in the task; agy still writes its own conversations and logs), and with none the run comes back unstarted' },
    { flag: '--check <cmd>', desc: 'a command Bullswarm runs in --add-dir after the worker finishes; it must not change files: it runs with your account\'s rights, and a change to the step\'s files fails the step; exit 0 proves the step (the verdict reads `proof: proven by command`), a non-zero exit fails it as failure kind failed-evidence with the command\'s tail and gets the one same-pool retry; repeat it for up to 5 checks, run in the order given; a check that cannot run as things are now (its program is not on the PATH) fails the step before the worker starts, unless the task says to install something, and --dry-run shows it as an advisory; a command that starts with -- is given as --check=--x', default: 'none — the step passes by its facts alone, and a build run says so first with one hint line on stderr: it can only finish unproven' },
    { flag: '--check-timeout <seconds>', desc: 'the time limit for each --check command, a whole number of seconds from 1 to 600 (needs --check)', default: '120 s (the evidence default)' },
    { flag: '--no-retry', desc: 'one attempt only; without it the step gets its one automatic retry (a usage limit is never retried)', default: 'off — one retry' },
    { flag: '--caller <name>', desc: "this launch's caller name for the concurrency caps (`bullswarm caps`); without it the caller is found from BULLSWARM_CALLER, the herdr pane, or the launch directory", default: 'found from the pane or directory' },
    { flag: '--no-wait', desc: 'refuse at once (exit 1) when this caller already has as many steps running or queued as its cap allows; the launch check is a fast path and the slot is also checked when it is taken, so the run never queues; without it the run is queued and starts when a slot frees', default: 'off — queue over the cap' },
    { flag: '--use-pool <pool,...>', desc: 'route only to these pools (a pool id or its `pools label` label; a label is noted on stderr as its pool id); it counts as your pin, so a pool held with --allow-pinned still takes it; a name that is no configured pool or label exits 2 before anything starts and lists the pools; with --avoid-pool the avoided pools are taken out, and if none is left it exits 2' },
    { flag: '--avoid-pool <pool,...>', desc: 'never route this task to these pools (a pool id or its `pools label` label; a label is noted on stderr as its pool id, also when that pool is no longer configured); a name that is neither a pool id nor a label prints a warning on stderr and the run goes on' },
    { flag: '--use-provider <provider,...>', desc: 'route only to pools of these providers; a name no configured pool uses exits 2 before anything starts and lists the providers (a pool id or label says to use --use-pool instead); with --use-pool both must hold, and if no enabled pool is left it exits 2' },
    { flag: '--avoid-provider <provider,...>', desc: 'never route to pools of these providers; a name that matches no provider prints a warning on stderr and the run goes on' },
    { flag: '--timeout <seconds>', desc: 'hard wall-clock limit per attempt, a plain number of seconds from 1 to 604800 (7 days; anything else exits 2): the worker is killed after that many seconds, the verdict reads `timeout after <N>s` with failure kind interrupted (a process failure, so the one retry runs unless --no-retry)', default: 'none — the delegate is allowed to run to completion' },
    { flag: '--heartbeat <seconds>', desc: 'print one compact progress heartbeat to stderr per interval without streaming delegate output; a plain number of seconds from 1 to 604800 (anything else exits 2)', default: 'off' },
    { flag: '--dry-run', desc: 'print the kernel\'s routing pick, the forecast it was made on, and the exact command that would be spawned (including the resolved reasoning flag, and with --connected-tools without the argument that keeps them off) without spawning it, recording a run, registering an in-flight assignment, or writing the decision log', default: 'off (dispatches for real)' },
    { flag: '--no-caller', desc: 'accepted and ignored for one release: the calling agent is never a pool of its own run', default: 'removed in 0.37.0; a notice is printed' },
    { flag: '--json', desc: 'print the compact machine-readable verdict; top-level `pool` and `model` name the last attempt\'s pool and model (null when nothing was dispatched; `pick` carries them too); its last field, details, is the command for the full record and per-attempt cost (bullswarm workflow runs result <shortId> --json)', default: 'human-readable summary ending with the run id and that command' },
  ],
  safety: [
    'spawns a real external coding-agent CLI process rooted at --add-dir (never with --dry-run)',
    'the worker runs with the rights of your own account in every lane (Grok follows its own settings): it can read, change and send what your account can and use the internet; --lane analyze only asks it not to change files',
    'records the run under ~/.bullswarm/workflows/<id>/ (see bullswarm workflow runs --all) and each attempt in the decision log; --dry-run writes neither',
    'registers the picked pool in the shared in-flight ledger (~/.bullswarm/assignments/) for the life of each attempt and releases it when the attempt ends; --dry-run registers nothing',
    'a build or chore run must change a file (else failure kind not-produced), as every workflow step must; files its worker wrote outside the cwd, named in its own tool calls, count and are listed as changed outside cwd; files git ignores count too, except caches and build output (dist, build, coverage, target, *.log); outside a git repository Bullswarm lists the folder (up to 5,000 files and 64 MiB, .git and node_modules skipped) to see it',
    'when every pool the job may use is full, held or closed, or none could ever take it (no read-only mode, no such lane, model or tier), nothing starts and no run is recorded: exit 3, `REFUSED` with the earliest time there is room (--json: refused, retryAfter, opens, neverFits); from the third refusal of a job in a day the answer says to stop asking, from the 20th (or 20 of one caller in an hour) it comes 30 seconds late',
    'one automatic retry (a process failure on another pool, a failed answer check or --check on the same pool) unless --no-retry; a usage limit exits 1 with no retry, and the pool\'s meter is read again at once so a window it shows at its limit (5-hour at 99% or more, weekly or monthly at 100%) keeps the pool out of later picks until that window resets; nothing else about a failed pool is remembered',
  ],
  examples: [
    { cmd: 'bullswarm run --lane analyze --add-dir . "List every TODO comment in src/ with file:line"', note: 'routes one bounded analysis task and prints the verdict' },
    { cmd: 'bullswarm run --lane build --add-dir . --reasoning max --dry-run --json "Refactor the loader"', note: 'shows the exact argv, including the clamped reasoning flag, without dispatching' },
    { cmd: 'bullswarm run --lane build --add-dir . --dry-run "Refactor the loader"', note: 'prints a `forecast:` line — inflight count, projected 5h percent before and after this assignment, its expected minutes, the measured burn rate, and the basis of that estimate' },
    { cmd: "bullswarm run --lane build --add-dir . --check 'npm test' \"Fix the CSV quoting bug\"", note: 'the step is proven only when npm test exits 0 after the worker' },
    { cmd: 'bullswarm run --lane analyze --add-dir . --answer-schema count.schema.json --json "Count the TODO comments in src/"', note: 'the verdict carries the checked answer' },
  ],
  next: 'bullswarm health to re-judge saved outputs, or bullswarm pools to check routing/quota state before the next run.',
});

// --- version & release ---------------------------------------------------------
// Not part of item 4's five core surfaces, but classified THIN in the
// inventory (cli-help-inventory.md §2), so brought up to the same bar here.

const versionText = rich({
  usage: 'bullswarm version',
  purpose: 'Print the installed bullswarm package version. `bullswarm --version` is an '
    + 'equivalent alias handled the same way by the command dispatcher.',
  args: [],
  options: [],
  safety: ['self-initializes ~/.bullswarm/state.json (or $BULLSWARM_HOME) on first use, like every other non-help command — see the root command\'s Safety note'],
  examples: [{ cmd: 'bullswarm version' }],
  next: 'bullswarm doctor to check installation readiness.',
});

const updateText = rich({
  usage: 'bullswarm update [--check] [--json]',
  purpose: 'Upgrade this installation of bullswarm to the latest version published on npm, in '
    + 'place. A global npm install is upgraded with `npm install -g bullswarm@<latest> --prefix '
    + '<its own prefix>`, so the copy that is running is the one replaced even when several Node '
    + 'installs are on PATH. A global pnpm install lives in a per-version store directory that is '
    + 'not a prefix, so it is upgraded with `pnpm add -g bullswarm@<latest>` and verified through '
    + 'the link under the pnpm global node_modules. A source checkout (a clone, or a global '
    + 'install that is an `npm link` into one) is pulled with `git pull --ff-only` instead and is '
    + 'refused while it has local changes. The result is verified by re-reading package.json on '
    + 'disk, never by the package manager\'s exit code.',
  args: [],
  options: [
    { flag: '--check', desc: 'only compare the installed version with the latest published one; changes nothing', default: 'off (upgrades)' },
    { flag: '--json', desc: 'machine-readable result: install {kind: global|pnpm-global|checkout|unknown, root, prefix}, verifiedAt (the copy `after` was read from — install.root is where the RUNNING copy was found, which pnpm leaves on its old store directory), before, latest, after, upToDate, updated, error, notes[]', default: 'human-readable lines' },
  ],
  safety: [
    'reads https://registry.npmjs.org/bullswarm/latest (8s timeout); without --check, runs npm install -g into the running install\'s own prefix, pnpm add -g for a pnpm global install, or git pull --ff-only in a source checkout',
    'a source checkout with uncommitted changes is left untouched and the exit is 1',
    'exit 0 = at the latest published version afterwards (or --check reported); exit 1 = registry, npm, pnpm or git refused, or the install shape is unknown',
    'the running process keeps its old version; the next bullswarm command runs the new one',
  ],
  examples: [
    { cmd: 'bullswarm update --check', note: 'is a newer version published?' },
    { cmd: 'bullswarm update', note: 'upgrade in place' },
  ],
  next: 'bullswarm version to confirm. If `bullswarm integrate status` reports a skill or mod as stale, run `bullswarm integrate install --yes`.',
});

// --- health, pools, doctor -----------------------------------------------------
// Classified "RICH (minimal)" in the inventory (already had a one-line body,
// not THIN/MISSING/SHADOWED), but the goal is every leaf at the same bar and
// each of these three has an undocumented state-write side effect — worth
// disclosing even though this trio wasn't the task's explicit trigger list.

const healthText = rich({
  usage: 'bullswarm health [--json]',
  purpose: 'Re-judge the outputs saved before 0.37.0 against the real verify gate and report where '
    + 'a logged FAIL verdict re-judges as a pass (the "gate ate real work" signal).',
  args: [],
  options: [
    { flag: '--json', desc: 'print the machine-readable health report', default: 'human-readable summary of the same facts' },
  ],
  safety: [
    'reads every out-* file under ~/.bullswarm/runs/ and re-runs the verify judge over each — cost scales with run history size',
    'reads state.json for the decision log and never changes it (beyond the first-use setup every command does)',
  ],
  examples: [
    { cmd: 'bullswarm health' },
    { cmd: 'bullswarm health --json', note: 'the same facts as a JSON document; exit 1 means unhealthy, not a crash' },
  ],
  next: 'bullswarm pools to see current routing and meter state directly.',
});

const poolsText = rich({
  usage: 'bullswarm pools [label ... | hide ...] [--pool <name,...>] [--force] [--json] [--max-age <seconds>]',
  purpose: 'Show every configured pool: cost rank, lanes, live meter usage/elapsed percentage, '
    + 'pace surplus, in-flight assignment count, projected 5-hour utilization, and whether a '
    + 'window is spent. The status after the columns is `disabled`, or `ready` followed by '
    + '`BURST-GATED` when the 5-hour window is at 99% or more and `NEAR-5H-LIMIT` when it is near its '
    + 'line; a weekly or monthly window at 100% keeps the pool out of routing until that window '
    + 'resets and reads `not ready · at its <window> limit until <time>`, and the meter column shows '
    + 'the pacing window\'s reading. The window that does not pace the pool (a monthly-paced pool\'s '
    + 'weekly window) is shown after `ready` from 90%: `weekly=98.4%`. After a usage limit whose '
    + 'forced meter read failed, the meter source reads `[blocked · refused <age>]` when the '
    + 'provider or an earlier reading gave the reset (the pool counts as full until then), and '
    + '`[refused <age> · reset unknown]` when nobody did (the pool is not kept out). A spent '
    + 'window comes back by itself when it resets. A pool whose last 8 attempts all ended in a provider '
    + 'error, or whose login the provider refused, reads `held · <reason>, trial job after <time>`: no job, '
    + 'a pinned one included, goes to it until then, one trial job goes next, and '
    + '`strategy unhold <pool>` ends it at once. The 5-hour column reads `5h=<reading>%` alone when '
    + 'nothing is in flight and `5h=<reading>%-><projected>%` when in-flight work is '
    + 'expected to push the window further; routing decides on the right-hand number. '
    + 'A trailing `(<n>% elapsed)` is how much of that 5-hour window has already run: '
    + 'routing only deprioritizes a near-limit pool whose usage is ahead of its clock. '
    + 'A pool whose weekly window resets within 24 hours, whose monthly window resets within 3 days, or (a 5h-only seat with no weekly limit) any time in its 5h window, '
    + 'ends its line with `resets in <Nd Nh|Nh Nm|Nm> EXPIRING-SOON '
    + 'urgency=<n>`: quota about to be lost, scored as surplus divided by the fraction '
    + 'of the window still to run, which is what routing ranks it on. '
    + 'Pools taken off the meter views with `pools hide` keep their row here, and a last line '
    + '`hidden from meter views: <pools>` names them.',
  args: [],
  options: [
    { flag: '--pool', desc: 'read and show only these pools (comma-separated ids); the others are not polled', default: 'every enabled pool' },
    { flag: '--force', desc: 'bypass the meter cache and the snapshot directory and re-read live usage for every pool read; parallel forced reads of one pool share a single provider call', default: 'off (cached meter readings reused within their TTL)' },
    { flag: '--json', desc: 'machine-readable { pools } (every pool; one hidden with `pools hide` adds hiddenFromMeter: true), each pool carrying inflight {count, minutes, remainingMinutes, unknownExpected, records[]}, spend {fiveHour, weekly, monthly, pacing} rates with their source and sample count, pacingWindow, paceResetsAt, resetSource (provider | declared | null), and projectedFiveHourPct / projectedWeeklyPct / projectedMonthlyPct / projectedPacingPct', default: 'human-readable aligned table' },
    { flag: '--max-age <seconds>', desc: 'with --json only (no --pool, no --force): answer from the shared pools cache (<home>/cache/pools.json) when it is at most this old, without loading the rest of the CLI. When it is older, one caller takes the cache lock and rebuilds while the others answer at once with the last good set; the reply adds cache {source: cache | built | stale, savedAt, file}. Every whole-set pools --json refreshes the cache. This is what the Claude mod asks on its timer, so N sessions cost one meter read', default: 'off (every call reads live)' },
  ],
  safety: [
    'calls each connector\'s live usage meter (network request per metered pool) to compute used/elapsed percentages, unless the reading is cached; one process per pool calls it at a time and the rest take its reading',
    'with env BULLSWARM_METER_SNAPSHOT_DIR set to a directory, reads <dir>/<pool>.json (written by an external sampler) instead, meter source `snapshot`, while the file is under 10 minutes old; an older or missing file falls back to the live read',
    'appends one line per provider usage call to ~/.bullswarm/meters/reads.jsonl',
    'reads state.json and never changes it (beyond the first-use setup every command does)',
    'reading the in-flight ledger prunes entries left behind by crashed processes (dead pids, or older than 12 hours)',
  ],
  examples: [
    { cmd: 'bullswarm pools --force' },
    { cmd: 'bullswarm pools --json --force --pool grok,claude-code:kestrel', note: 'a sampler refreshing just the pools it has no other source for' },
    { cmd: 'bullswarm pools --json', note: 'the same facts, with each pool\'s meter snapshot and spend rates' },
    { cmd: 'bullswarm pools --json --max-age 60', note: 'a status line: the shared answer, rebuilt at most once a minute across every caller' },
  ],
  next: 'bullswarm assignments to see which run and action each in-flight entry belongs to.',
});

const poolsLabelText = rich({
  usage: 'bullswarm pools label <pool> <label> | <pool> --clear | --list [--json]',
  purpose: 'Set, remove, or list per-home display labels for pools. Human-facing CLI, dashboard, '
    + 'progress, and Claude Mod views use the label while durable records and JSON pool fields keep the pool id.',
  args: [
    { name: '<pool>', desc: 'known pool id, or its current label when clearing or replacing it' },
    { name: '<label>', desc: 'unique display label with no spaces; it may not equal another pool id' },
  ],
  options: [
    { flag: '--list', desc: 'list configured pool id to label mappings' },
    { flag: '--clear', desc: 'remove the selected pool label' },
    { flag: '--json', desc: 'machine-readable result' },
  ],
  safety: [
    'writes only pool-labels.json under $BULLSWARM_HOME (default ~/.bullswarm)',
    'never renames a pool id or rewrites state, meters, history, workflow records, credentials, or routing pins',
    'unknown pools, spaces, duplicate labels, and labels equal to another pool id are refused',
  ],
  examples: [
    { cmd: 'bullswarm pools label claude-code:acme claude-code:a' },
    { cmd: 'bullswarm pools label --list' },
    { cmd: 'bullswarm pools label claude-code:acme --clear' },
  ],
  next: 'bullswarm pools to see the label in human output; use either the id or label as command input.',
});

const poolsHideText = rich({
  usage: 'bullswarm pools hide <pool> | <pool> --clear | --list [--json]',
  purpose: 'Take a pool off the meter views, put it back, or list the hidden pools. Display only: '
    + 'the Budget page and the Claude Mod\'s usage and pool rows leave a hidden pool out, and the '
    + 'Budget view ends with `hidden: <pools>` so it is never silent. Routing, holds, caps, '
    + 'strategy, the `bullswarm pools` rows and every JSON output keep every pool.',
  args: [
    { name: '<pool>', desc: 'known pool id, or its `pools label` label; the pool id is stored' },
  ],
  options: [
    { flag: '--list', desc: 'list the pools hidden from meter views' },
    { flag: '--clear', desc: 'show the selected pool in meter views again' },
    { flag: '--json', desc: 'machine-readable result' },
  ],
  safety: [
    'writes only pool-display.json under $BULLSWARM_HOME (default ~/.bullswarm)',
    'never changes routing, holds, caps, strategy, state, meters, history, or credentials',
    'unknown pools are refused',
  ],
  examples: [
    { cmd: 'bullswarm pools hide opencode' },
    { cmd: 'bullswarm pools hide --list' },
    { cmd: 'bullswarm pools hide opencode --clear' },
  ],
  next: 'bullswarm pools to see every pool, with a last line naming the hidden ones.',
});

const capsText = rich({
  usage: 'bullswarm caps [show | set | set-pool | set-default | clear] [--json]',
  purpose: 'Concurrency caps: how many steps one caller (a lead) may have running at once, and how many attempts one pool may run at once. '
    + 'A step over its caller\'s cap waits in arrival order and starts when a slot frees; a pool at its cap sits out picks, and a step with no other pool waits; a pool capped at 0 is closed, so a step no other pool can take comes back to you at once instead of waiting. '
    + 'A caller is matched by --caller / BULLSWARM_CALLER, then by herdr pane, then by the longest matching launch directory; a name with no entry falls through to the pane, then the directory, then the default. '
    + 'The pool cap is read at every pick, so two picks in the same instant can pass it by one.',
  options: [{ flag: '--json', desc: 'machine-readable view' }],
  safety: [
    'reads caps.json, caller-slots/ and assignments/ under $BULLSWARM_HOME; changes nothing',
    'no caps file means no caps: every step dispatches as before',
  ],
  examples: [{ cmd: 'bullswarm caps' }, { cmd: 'bullswarm caps --json' }],
  next: 'bullswarm caps set <group> <n> --cwd <dir> to cap a lead.',
});

const capsShowText = rich({
  usage: 'bullswarm caps show [--json]',
  purpose: 'Each caller group with its cap, what matches it, and how many of its steps run and wait now; each capped pool with its running attempts.',
  options: [{ flag: '--json', desc: 'machine-readable view' }],
  safety: ['read-only'],
  examples: [{ cmd: 'bullswarm caps show --json' }],
  next: 'bullswarm caps set to change one.',
});

const capsSetText = rich({
  usage: 'bullswarm caps set <group> <n> [--cwd <dir>]... [--pane <wN:pM>]... [--json]',
  purpose: 'Cap one caller group at <n> steps running at once (0 holds all its new steps in the queue). '
    + 'Matchers given replace the group\'s matchers; none given keeps them.',
  args: [
    { name: '<group>', desc: 'group name: letters, digits, dot, dash, underscore (also what --caller names)' },
    { name: '<n>', desc: 'steps running at once, 0 to 1000' },
  ],
  options: [
    { flag: '--cwd <dir>', desc: 'a launch directory prefix that belongs to this group; repeatable' },
    { flag: '--pane <wN:pM>', desc: 'a herdr pane that belongs to this group; repeatable' },
    { flag: '--json', desc: 'machine-readable result' },
  ],
  safety: [
    'writes only caps.json under $BULLSWARM_HOME',
    'a step already running keeps running; a lower cap holds back the next ones',
  ],
  examples: [{ cmd: 'bullswarm caps set wren-lead 2 --cwd /Users/me/Repo/wren' }],
  next: 'bullswarm caps to see it applied.',
});

const capsSetPoolText = rich({
  usage: 'bullswarm caps set-pool <pool> <n> [--json]',
  purpose: 'The backstop: at most <n> attempts run on <pool> at once, across every caller. A pool at its cap sits out picks; a step no other pool can take waits.',
  args: [{ name: '<pool>', desc: 'pool id as bullswarm pools prints it' }, { name: '<n>', desc: 'attempts at once, 0 to 1000' }],
  options: [{ flag: '--json', desc: 'machine-readable result' }],
  safety: ['writes only caps.json under $BULLSWARM_HOME', 'read at every pick, so two picks in the same instant can pass it by one'],
  examples: [{ cmd: 'bullswarm caps set-pool claude-code:w 8' }],
  next: 'bullswarm caps to see it applied.',
});

const capsSetDefaultText = rich({
  usage: 'bullswarm caps set-default <n|off> [--json]',
  purpose: 'A cap for each caller that no group matches, applied to that caller alone (its herdr pane, else its launch directory).',
  args: [{ name: '<n|off>', desc: 'steps at once per unmatched caller, or off' }],
  options: [{ flag: '--json', desc: 'machine-readable result' }],
  safety: ['writes only caps.json under $BULLSWARM_HOME'],
  examples: [{ cmd: 'bullswarm caps set-default 2' }],
  next: 'bullswarm caps to see it applied.',
});

const capsClearText = rich({
  usage: 'bullswarm caps clear <group> | --pool <pool> [--json]',
  purpose: 'Remove one caller group\'s cap, or one pool\'s cap.',
  args: [{ name: '<group>', desc: 'the caller group to uncap' }],
  options: [{ flag: '--pool <pool>', desc: 'remove this pool\'s cap instead' }, { flag: '--json', desc: 'machine-readable result' }],
  safety: ['writes only caps.json under $BULLSWARM_HOME'],
  examples: [{ cmd: 'bullswarm caps clear wren-lead' }, { cmd: 'bullswarm caps clear --pool claude-code:w' }],
  next: 'bullswarm caps to see what is left.',
});

const placeText = rich({
  usage: 'bullswarm place --role <lead|stage|watcher> [--current <login>] [--pin <login>] [--avoid <login,...>] [--five-hour-cap <pct>] [--max-age <seconds>] [--json]',
  purpose: 'Answer which Claude Code login a new long-lived caller session — a lead, a watcher, or a pipeline '
    + 'stage — should start on, and whether an existing session should move. The caller passes the printed model '
    + 'on its own launch (`claude --model <id>`). Bullswarm never sends /model, which would rewrite that login\'s default.',
  args: [],
  options: [
    { flag: '--role <lead|stage|watcher>', desc: 'lead uses the high-tier model, stage the medium-tier model, watcher the low-tier model' },
    { flag: '--current <login>', desc: 'login (or pool name) the caller is already on; adds a move or stay line', default: 'no move signal' },
    { flag: '--pin <login>', desc: 'consider only this login. an excluded pin is still the answer, with a warning', default: 'every Claude login' },
    { flag: '--avoid <login,...>', desc: 'comma-separated logins or pool names to skip' },
    { flag: '--five-hour-cap <pct>', desc: 'skip a login whose 5-hour window is used at or above this percentage', default: '70' },
    { flag: '--max-age <seconds>', desc: 'use the shared pools cache when it is at most this old; 0 always reads the meters', default: '300' },
    { flag: '--json', desc: 'machine-readable { role, pick, candidates, excluded, current?, warning?, source, cacheAgeSeconds? }; source is cache or live' },
  ],
  safety: [
    'changes no routing, state or cache, and never writes the pools cache',
    'a fresh pools cache answers with no meter read; on a miss it does the same unforced read as `bullswarm pools --pool <claude pools>`, which may refresh those pools\' own meter files',
    'only Claude pools are read; codex, grok and other pools are never polled',
    'flags are checked before any meter is read, so a usage error reads nothing',
    'on a new home it creates no setup, state, routing or connector files (a live meter read may create <home>/meters/)',
    'with --current and no eligible login: no move is suggested, and the reason says the current login is past its limit and nothing better is free, with its 5-hour numbers',
    'exit 0 with a pick, exit 3 when nothing qualifies, exit 2 on bad usage',
  ],
  examples: [
    { cmd: 'bullswarm place --role lead' },
    { cmd: 'bullswarm place --role stage --current personal --json' },
    { cmd: 'bullswarm place --role watcher --pin claude-code:work --five-hour-cap 60' },
  ],
  next: 'Start the caller with CLAUDE_CONFIG_DIR unset for the default login, or set to the printed directory, and pass --model.',
});

const assignmentsText = rich({
  usage: 'bullswarm assignments [--json] [--max-age <seconds>]',
  purpose: 'List the work in flight RIGHT NOW across every Bullswarm process — one line per '
    + 'live assignment with its pool, lane/effort, source, run/action, age in minutes, expected '
    + 'duration, and worker pid. This is the shared ledger `bullswarm pools` counts as '
    + 'inflight=<n>, so a run started by another terminal or kernel appears here too.',
  args: [],
  options: [
    { flag: '--json', desc: 'machine-readable array of live assignment records', default: 'one human-readable line per assignment' },
    { flag: '--max-age <seconds>', desc: 'with --json only: answer from the shared cache (<home>/cache/assignments.json) when it is at most this old, without loading the rest of the CLI; when it is older one caller takes the lock and rebuilds while the others answer with the last good list. Same array shape. Every assignments --json refreshes the cache. This is what the Claude mod asks on its timer', default: 'off (every call reads the ledger)' },
  ],
  safety: [
    'reads ~/.bullswarm/assignments/ only — no meters, no network, no pool build',
    'prunes entries whose kernel and worker processes are both gone, and entries older than 12 hours, so a crashed process leaves no phantom load',
  ],
  examples: [
    { cmd: 'bullswarm assignments' },
    { cmd: 'bullswarm assignments --json', note: 'each record carries pool, source, runId, actionId, kernelPid, workerPid, startedAt, elapsedMinutes, expectedMinutes, remainingMinutes' },
  ],
  next: 'bullswarm pools to see that same load next to each pool\'s meter and pace surplus.',
});

const doctorText = rich({
  usage: 'bullswarm doctor [--json]',
  purpose: 'Report installation readiness — config present, at least one agent CLI discovered, '
    + 'meters reachable, at least one delegate pool enabled — with the exact fix command for '
    + 'anything failing, and warn about any edited copy of a packaged connector left in '
    + '<home>/connectors/ by an install older than 0.29.0. The meters check only warns when pools '
    + 'are on and none of their meters answers.',
  args: [],
  options: [
    { flag: '--json', desc: 'machine-readable { version, configured, ok, checks[], nextActions[] }', default: 'human-readable checklist with ✓/!/✗ per check' },
  ],
  safety: [
    'self-heals: if ~/.bullswarm is not yet configured, runs the same auto-setup as any other verb before reporting, so it writes state.json/connector files on a fresh machine',
    'like every verb, first moves an unmodified older copy of a packaged connector from <home>/connectors/ to <home>/connectors/retired/; an edited copy is kept and shown as a ! warning that never fails readiness',
    'calls each connector\'s live usage meter to populate the "meters" check (network request per metered pool)',
    'exit code is 0 when every check passes, 1 if any check fails',
  ],
  examples: [{ cmd: 'bullswarm doctor --json' }],
  next: 'bullswarm setup --yes to apply the fix commands doctor prints under nextActions.',
});

// --- strategy -----------------------------------------------------------------

const strategyText = rich({
  usage: 'bullswarm strategy [command] [options]',
  purpose: 'Open the provider/model strategy control center on a terminal. Toggle whole providers, '
    + 'assign each detected model to any combination of high/medium/low effort, and preview the live route.',
  argsTitle: 'Commands',
  args: [
    { name: 'tui', desc: 'open the interactive strategy control center (default on a TTY)' },
    { name: 'inventory', desc: 'machine-readable providers, models, selections, meters, and effective routes' },
    { name: 'routes', desc: 'print only the currently effective high/medium/low choices' },
    { name: 'rungs', desc: 'list every pool/tier rung with its model, reasoning, evidence, and local record' },
    { name: 'set-provider', desc: 'enable or disable one provider pool non-interactively' },
    { name: 'hold', desc: 'take one pool out of routing for a reason until a date (the hold list); --allow-pinned keeps pinned runs on it' },
    { name: 'unhold', desc: 'end a pool\'s hold now' },
    { name: 'set-reserve', desc: 'opt-in: keep a share of one pool\'s window unspent by routing' },
    { name: 'set-lanes', desc: 'choose which lanes one pool serves, in place of its connector\'s lanes' },
    { name: 'recheck-not-produced', desc: 'find old not-produced failures whose worker wrote files outside the cwd, and stop counting them' },
    { name: 'set-model', desc: 'assign one model to multiple effort tiers or turn it off' },
    { name: 'set-rung', desc: 'set one pool/tier model and reasoning level in one atomic write' },
    { name: 'reset-tier', desc: 'return one tier from an explicit allow-list to automatic routing' },
    { name: 'release-pool', desc: 'let strategy apply set a pool you set by hand again' },
    { name: 'set-reasoning', desc: 'set how hard one effort tier thinks, globally or for one pool' },
    { name: 'reset-reasoning', desc: 'return reasoning depth to the connector defaults' },
    { name: 'configure', desc: 'atomically apply an agent-authored JSON strategy file' },
    { name: 'refresh', desc: 'discover models and recommend tiers (recommend is an alias)' },
    { name: 'apply', desc: 'approve the last recommendations: each pool\'s model per tier, never a pin' },
    { name: 'show', desc: 'print the last captured strategy report' },
    { name: 'assign', desc: 'pin an explicit pool/model for one tier' },
    { name: 'clear-assignment', desc: 'remove one tier pin' },
    { name: 'exclude-model', desc: 'persistently block a model from any dispatch' },
    { name: 'include-model', desc: 'remove a model exclusion' },
    { name: 'set-subscription', desc: 'record known plan economics for a pool' },
    { name: 'set-free', desc: 'never suggest or pick a free model, for every pool or one' },
    { name: 'auto', desc: 'inspect or disable the auto-apply-on-refresh policy' },
  ],
  options: [
    { flag: '--json', desc: 'machine-readable output where the subcommand supports it' },
  ],
  safety: [
    'refresh/apply/assign/clear-assignment/exclude-model/include-model/set-subscription/set-free/set-lanes/set-reasoning/reset-reasoning/set-rung all mutate ~/.bullswarm/state.json',
    'refresh (and a cold show) perform live discovery calls against every installed agent CLI and the public OpenRouter model API',
  ],
  examples: [
    { cmd: 'bullswarm strategy', note: 'browse and configure interactively' },
    { cmd: 'bullswarm strategy inventory --json', note: 'inspect everything from another agent' },
  ],
  next: 'Use arrows and Enter in the TUI, or inventory --json plus configure --file for an agent.',
});

const strategyTuiText = rich({
  usage: 'bullswarm strategy tui',
  purpose: 'Open the full-screen provider and model strategy control center. Analysis previews one OpenRouter-backed default per provider/tier before Y applies it.', args: [], options: [],
  safety: ['Provider Space toggles and model-tier Enter toggles persist immediately; select Finish setup or press F to exit'],
  examples: [{ cmd: 'bullswarm strategy tui' }], next: 'Use bullswarm strategy routes --json to inspect the effective result.',
});
const strategyInventoryText = rich({
  usage: 'bullswarm strategy inventory [--refresh]',
  purpose: 'Return detected provider pools, models, selections, live meters, and effective routes for an agentic caller. The output is always JSON.', args: [],
  options: [{ flag: '--json', desc: 'accepted so agents can pass it uniformly; it selects nothing, because this command has no human renderer', default: 'output is always JSON, with or without the flag' }, { flag: '--refresh', desc: 'rerun model discovery and meters' }],
  safety: ['read-only apart from refreshing the cached discovery report'], examples: [{ cmd: 'bullswarm strategy inventory --json --refresh' }],
  next: 'Use set-provider, set-model, or configure --file to change the policy.',
});
const strategyRoutesText = rich({
  usage: 'bullswarm strategy routes [--refresh]', purpose: 'Show the live effective choice for high/analyze, medium/build, and low/chore. The output is always JSON.',
  args: [], options: [{ flag: '--json', desc: 'accepted so agents can pass it uniformly; it selects nothing, because this command has no human renderer', default: 'output is always JSON, with or without the flag' }, { flag: '--refresh', desc: 'refresh meters first' }],
  safety: ['read-only apart from refreshing cached discovery'], examples: [{ cmd: 'bullswarm strategy routes --json' }], next: 'Run bullswarm strategy to adjust the choices.',
});
const strategySetProviderText = rich({
  usage: 'bullswarm strategy set-provider <pool> <on|off> [--reason <text>] --yes',
  purpose: 'Enable or disable one detected provider/account as a whole. '
    + 'Every change is recorded with who made it (the OS user name), when, why and from where (set-provider, the strategy screen, configure or setup). '
    + '`bullswarm pools` shows a disabled pool as `disabled since <date> by <user>: <reason>`, '
    + 'and `pools --json` and `strategy inventory --json` carry the latest record as `toggle`.',
  args: [{ name: '<pool>', desc: 'exact pool name from strategy inventory' }, { name: '<on|off>', desc: 'new state' }],
  options: [
    { flag: '--reason', desc: 'why you are turning the pool on or off, kept with the record', default: 'no reason recorded' },
    { flag: '--yes', desc: 'required approval' },
  ],
  safety: ['changes routing immediately for new dispatches', 'the record keeps the last 20 changes per pool in state.json (strategy.poolToggles)'],
  examples: [{ cmd: 'bullswarm strategy set-provider relay:b off --reason "weekly cap reached" --yes' }], next: 'Use strategy routes --json to confirm.',
});
const strategyHoldText = rich({
  usage: 'bullswarm strategy hold <pool> --until <date|24h|3d> --reason <text> [--allow-pinned] --yes',
  purpose: 'Put one pool on the hold list: routing gives it no work until the date, then it is back by itself. '
    + '`bullswarm pools` shows `held until <date> (<reason>)`, and a step no pool can take names the hold and when it ends. '
    + 'Unlike set-provider off, a hold carries its reason and ends without a command. '
    + 'With --allow-pinned the pool stays out of every pick routing makes on its own, but a run that pins it on purpose may still use it; '
    + '`bullswarm pools` then adds `· pinned runs allowed`. These count as pinned: the run pin (workflow goal --worker-pool, '
    + 'a step restart onto the pool) and a step route that names the pool in pools.use or its provider in providers.use '
    + '(run --use-pool, run --use-provider command-code). An avoid list (--avoid-pool, --avoid-provider, pools.avoid, providers.avoid) is not a pin, '
    + 'even when it leaves the held pool the only one, and neither is a gate retry on the pool a step already ran on. '
    + 'A plain hold keeps pinned runs out too. Holding the pool again replaces the hold, so leaving out --allow-pinned turns it off.',
  args: [{ name: '<pool>', desc: 'pool id or label' }],
  options: [
    { flag: '--until', desc: 'when the hold ends: an ISO date/time, or a duration from now (90m, 24h, 3d)' },
    { flag: '--reason', desc: 'why the pool is held, shown wherever the hold is' },
    { flag: '--allow-pinned', desc: 'let a run that pins this pool (workflow goal --worker-pool, or a route naming the pool or its provider) use it during the hold; takes no value' },
    { flag: '--yes', desc: 'required approval' },
  ],
  safety: [
    'changes routing immediately for new dispatches; work already running is not stopped',
    'with --allow-pinned, any caller who pins the pool spends its quota during the hold; plan validate and workflow goal refuse a pinned program only under a plain hold',
  ],
  examples: [
    { cmd: 'bullswarm strategy hold command-code --until 2026-10-16T12:00:00Z --reason "Kestrel #767 review" --yes' },
    { cmd: 'bullswarm strategy hold command-code --until 3d --reason "pinned work only" --allow-pinned --yes' },
  ],
  next: 'bullswarm pools to see the hold; strategy unhold <pool> --yes ends it early.',
});
const strategyUnholdText = rich({
  usage: 'bullswarm strategy unhold <pool> --yes', purpose: 'End a pool\'s hold now: your own, one after provider errors in a row or a refused login, and one after a failed sign-in (also when it stands on another pool of the same sign-in). `ended` lists which.',
  args: [{ name: '<pool>', desc: 'pool id or label' }], options: [{ flag: '--yes', desc: 'required approval' }],
  safety: ['changes routing immediately for new dispatches'], examples: [{ cmd: 'bullswarm strategy unhold command-code --yes' }],
  next: 'bullswarm pools to confirm.',
});
const strategySetReserveText = rich({
  usage: 'bullswarm strategy set-reserve <pool> <pct|off> [--window 5h|weekly|monthly|all] --yes',
  purpose: 'Opt-in owner reserve. Off by default: every pool is burned to 100% by pace. With a reserve of <pct>, routing gives the pool '
    + 'no new work while the chosen window\'s reading, or its projection with the work already in flight, is at or above 100 - <pct> '
    + '(for example, a reserve of 40 stops at 60%). `all` (the default) covers the 5h window and the pacing window. A step '
    + 'already running is not stopped and nothing is time-boxed before a reset; the pool takes work again when the window resets.',
  args: [{ name: '<pool>', desc: 'pool id or label' }, { name: '<pct|off>', desc: 'share of the window to keep, 0 < pct < 100; off (or 0) clears it' }],
  options: [{ flag: '--window', desc: 'which window the reserve covers', default: 'all' }, { flag: '--yes', desc: 'required approval' }],
  safety: ['changes routing immediately for new dispatches'],
  examples: [{ cmd: 'bullswarm strategy set-reserve claude-code:kestrel 40 --window 5h --yes', note: 'keep 40% of each 5h window for the seat\'s owner' }],
  next: 'bullswarm pools shows `reserve 40% (5h)` and, once reached, `at reserve`.',
});
const strategySetLanesText = rich({
  usage: 'bullswarm strategy set-lanes <pool> <lane,...|default> --yes',
  purpose: 'Choose which lanes one pool serves. By default a pool serves the lanes its connector ships; this setting '
    + 'replaces them everywhere: routing, `bullswarm pools` (marked `(set-lanes)`), workflow capabilities, strategy inventory '
    + 'and the workflow pin and route checks. A step on a lane the pool no longer serves never goes to it, and a run pinned '
    + 'to it for that lane is refused with the reason and the command that clears it.',
  args: [
    { name: '<pool>', desc: 'pool id or label' },
    { name: '<lane,...|default>', desc: 'one or more of analyze, build, chore, comma-separated; default drops the setting so the connector\'s lanes apply' },
  ],
  options: [{ flag: '--yes', desc: 'required approval' }, { flag: '--json', desc: 'accepted; the output is always JSON' }],
  safety: ['writes state.json (state.strategy.laneOverrides) and invalidates the cached strategy report; changes routing immediately for new dispatches; work already running is not stopped'],
  examples: [
    { cmd: 'bullswarm strategy set-lanes grok analyze --yes', note: 'grok takes analyze work only' },
    { cmd: 'bullswarm strategy set-lanes grok default --yes', note: 'back to the lanes its connector lists' },
  ],
  next: 'bullswarm pools shows `lanes=analyze (set-lanes)`; strategy inventory lists `lanesSource`.',
});
const strategyRecheckNotProducedText = rich({
  usage: 'bullswarm strategy recheck-not-produced [--yes]',
  purpose: 'Find decision-log rows that failed not-produced although their worker wrote files outside the run\'s cwd (recorded before '
    + 'Bullswarm looked there), and the same-pool retries those caused. Without --yes it lists them; with --yes it marks them '
    + '`falseFailure`, so ok-share stats no longer count them against the pool. The recorded verdict is kept.',
  options: [{ flag: '--yes', desc: 'write the marks (without it, nothing is written)' }],
  safety: ['reads each row\'s stream file and the files it names; writes only the marks into state.json'],
  examples: [{ cmd: 'bullswarm strategy recheck-not-produced', note: 'list what would be marked' }],
  next: 'bullswarm strategy rungs shows the ok share without them.',
});
const strategySetModelText = rich({
  usage: 'bullswarm strategy set-model <pool> <model> --tiers <high,medium,low|off> --yes', purpose: 'Assign one model to one or more effort tiers.',
  args: [{ name: '<pool>', desc: 'exact pool name' }, { name: '<model>', desc: 'exact detected model ID' }],
  options: [{ flag: '--tiers <list|off>', desc: 'comma-separated multi-selection or off' }, { flag: '--yes', desc: 'required approval' }],
  safety: ['a configured tier becomes an allow-list; leaving it with no enabled models makes that tier unavailable'],
  examples: [{ cmd: 'bullswarm strategy set-model relay a/gpt-5.6-sol --tiers high,medium,low --yes' }], next: 'Use strategy routes --json to confirm.',
});
const strategyConfigureText = rich({
  usage: 'bullswarm strategy configure --file <json> --yes',
  purpose: 'Atomically apply provider toggles, model tier combinations, and reasoning depth from an agent-authored JSON file.',
  args: [],
  options: [
    { flag: '--file <json>', desc: 'object with optional providers, models, and reasoning maps; '
      + 'reasoning is { "tiers": { "high": "xhigh" }, "pools": { "codex": { "high": "high" } } } '
      + 'where each level is low, medium, high, xhigh, max, default, or null to remove it' },
    { flag: '--yes', desc: 'required approval' },
  ],
  safety: [
    'validates the complete document before saving routing state',
    'an invalid reasoning section rejects the whole document; nothing is written',
  ],
  examples: [{ cmd: 'bullswarm strategy configure --file strategy.json --yes' }], next: 'Use strategy inventory --json to verify the applied state.',
});
const strategyReleasePoolText = rich({
  usage: 'bullswarm strategy release-pool <pool> --yes', purpose: 'Hand a pool whose tiers you set by hand (strategy set-model or set-rung) back to strategy apply and the auto-refresh.',
  args: [{ name: '<pool>', desc: 'the pool to hand back' }], options: [{ flag: '--yes', desc: 'required approval' }],
  safety: ['changes nothing now: the next strategy apply or auto-refresh sets the pool from its recommendations'],
  examples: [{ cmd: 'bullswarm strategy release-pool command-code --yes' }], next: 'Use strategy apply to set it now.',
});
const strategyResetTierText = rich({
  usage: 'bullswarm strategy reset-tier <high|medium|low> --yes', purpose: 'Remove the explicit model allow-list for one effort tier and return it to automatic routing.',
  args: [{ name: '<high|medium|low>', desc: 'tier to restore' }], options: [{ flag: '--yes', desc: 'required approval' }],
  safety: ['removes that tier from every model selection and clears its legacy pin'],
  examples: [{ cmd: 'bullswarm strategy reset-tier low --yes' }], next: 'Use strategy routes --json to confirm the automatic route.',
});

const strategySetReasoningText = rich({
  usage: 'bullswarm strategy set-reasoning --tier <high|medium|low> --level <low|medium|high|xhigh|max|default> [--pool <name> [--model <id>]] --yes',
  purpose: 'Set how hard one effort tier thinks. This is a separate dimension from the model: '
    + 'the tier chooses WHICH model runs, reasoning chooses HOW DEEPLY it thinks before answering.',
  args: [],
  options: [
    { flag: '--tier <high|medium|low>', desc: 'effort tier to configure' },
    { flag: '--level <level>', desc: 'low, medium, high, xhigh, max, or default (pass nothing and let the worker CLI decide)' },
    { flag: '--pool <name>', desc: 'apply to one provider pool only', default: 'every pool' },
    { flag: '--model <id>', desc: 'apply only when that pool runs this model on the tier; beats the pool level', default: 'every model' },
    { flag: '--yes', desc: 'required approval' },
  ],
  safety: [
    'changes what every later dispatch on that tier sends to the worker CLI',
    'a level a CLI cannot express is clamped down to the strongest level it accepts, never up',
  ],
  examples: [
    { cmd: 'bullswarm strategy set-reasoning --tier high --level xhigh --yes' },
    { cmd: 'bullswarm strategy set-reasoning --tier high --level max --pool claude-code --model claude-fable-5-1 --yes', note: 'one model on one provider' },
  ],
  next: 'Use strategy inventory --json to see the effective level and its source per pool.',
});

const strategyResetReasoningText = rich({
  usage: 'bullswarm strategy reset-reasoning [--tier <high|medium|low>] [--pool <name> [--model <id>]] --yes',
  purpose: 'Remove configured reasoning levels so the affected tiers fall back to each connector\'s own defaults.',
  args: [],
  options: [
    { flag: '--tier <high|medium|low>', desc: 'clear one effort tier everywhere', default: 'every tier' },
    { flag: '--pool <name>', desc: 'clear one provider pool only, including its model levels', default: 'the global tier defaults too' },
    { flag: '--model <id>', desc: 'with --pool, clear only that model\'s own levels' },
    { flag: '--yes', desc: 'required approval' },
  ],
  safety: [
    'with no --tier and no --pool this clears every configured reasoning level at once',
    '--tier alone also removes that tier from every per-pool override',
  ],
  examples: [{ cmd: 'bullswarm strategy reset-reasoning --tier low --yes' }],
  next: 'Use strategy routes --json to confirm the level each tier now resolves to.',
});

const strategyRungsText = rich({
  usage: 'bullswarm strategy rungs [--json] [--pool <name>]',
  purpose: 'List every rung: one pool\'s model plus its reasoning level for one effort tier, with the '
    + 'dated benchmark evidence for that exact pair and what this machine actually recorded for it.',
  args: [],
  options: [
    { flag: '--json', desc: 'machine-readable rows (the same rows strategy inventory --json carries under "rungs")' },
    { flag: '--pool <name>', desc: 'limit the table to one provider pool', default: 'every enabled pool' },
  ],
  safety: [
    'read-only: writes no state, spawns no model discovery, and downloads no meter or datapack',
    'a rung with no benchmark row prints "no evidence" and one with no matching attempt prints "no dispatches" — neither is ever estimated',
  ],
  examples: [
    { cmd: 'bullswarm strategy rungs' },
    { cmd: 'bullswarm strategy rungs --json --pool codex', note: 'one pool, machine-readable' },
  ],
  next: 'bullswarm strategy set-rung <pool> <tier> --model <model> --reasoning <level> to change one.',
});

const strategySetRungText = rich({
  usage: 'bullswarm strategy set-rung <pool> <tier> --model <model> [--reasoning <low|medium|high|xhigh|max|default>] [--lanes <lane,...|default>] [--force]',
  purpose: 'Set one rung — the model AND the reasoning level a pool uses for one effort tier — in a single '
    + 'atomic state save, so the two halves can never land separately.',
  args: [
    { name: '<pool>', desc: 'exact pool name from strategy rungs or strategy inventory' },
    { name: '<tier>', desc: 'effort tier: high, medium, or low' },
  ],
  options: [
    { flag: '--model <model>', desc: 'model to run on that tier; must appear in the pool\'s cached discovery unless --force' },
    { flag: '--reasoning <level>', desc: 'low, medium, high, xhigh, max, or default (append nothing and let the worker CLI decide)', default: 'leaves the configured level untouched' },
    { flag: '--lanes <lane,...|default>', desc: 'limit this rung to analyze, build and/or chore: on this tier the pool takes no step on another lane (a caller --model pin is not held to it); default drops the limit', default: 'leaves the rung\'s lanes untouched' },
    { flag: '--force', desc: 'accept a model the cached discovery has not seen', default: 'off' },
  ],
  safety: [
    'changes what every later dispatch on that pool and tier sends to the worker CLI',
    'a rung is singular per pool and tier: the tier moves off whichever model held it, and that model keeps its other tiers',
    'a level the connector cannot express is clamped down to the strongest level it accepts, and the clamp is printed under "notes"',
    'never spawns model discovery — an unknown pool, tier, or model exits 2 instead',
  ],
  examples: [
    { cmd: 'bullswarm strategy set-rung codex high --model gpt-5.6-sol --reasoning xhigh' },
    { cmd: 'bullswarm strategy set-rung manus high --model manus-standard --lanes analyze', note: 'high-tier reviews on manus, high-tier builds elsewhere' },
  ],
  next: 'bullswarm strategy rungs to read the rung back with its evidence and local record.',
});

const strategyRefreshText = rich({
  usage: 'bullswarm strategy refresh [--json] [--apply --yes] [--refresh-hours <n>]',
  purpose: 'Run live model discovery against every installed agent CLI and recompute '
    + 'high/medium/low tier recommendations from capability and cost.',
  args: [],
  options: [
    { flag: '--json', desc: 'print the full report as JSON', default: 'human-readable summary' },
    { flag: '--apply', desc: 'also approve and persist the resulting recommendations; requires --yes', default: 'off (discovery only)' },
    { flag: '--yes', desc: 'required alongside --apply — approves changing routing', default: 'none; --apply refuses without it' },
    { flag: '--refresh-hours <n>', desc: 'auto-refresh cadence to record when combined with --apply', default: '24' },
  ],
  safety: [
    'executes each installed agent CLI\'s discovery/list command and live meter/usage network calls',
    'writes the resulting report to state.json; with --apply --yes also writes each pool\'s recommended rungs, the reasoning level a suggestion carries (never over one you set), and enables the auto-refresh policy; it pins no tier (see strategy apply --help)',
  ],
  examples: [{ cmd: 'bullswarm strategy refresh --json' }],
  next: 'bullswarm strategy show to review, or add --apply --yes to approve immediately.',
});

const strategyRecommendText = rich({
  usage: 'bullswarm strategy recommend [--json] [--apply --yes] [--refresh-hours <n>]',
  purpose: 'Alias for strategy refresh — identical options and behavior.',
  args: [],
  options: [
    { flag: '--json', desc: 'print the full report as JSON', default: 'human-readable summary' },
    { flag: '--apply', desc: 'also approve and persist the resulting recommendations; requires --yes', default: 'off (discovery only)' },
    { flag: '--yes', desc: 'required alongside --apply — approves changing routing', default: 'none; --apply refuses without it' },
    { flag: '--refresh-hours <n>', desc: 'auto-refresh cadence to record when combined with --apply', default: '24' },
  ],
  safety: ['identical to strategy refresh — see bullswarm strategy refresh --help'],
  examples: [{ cmd: 'bullswarm strategy recommend --apply --yes' }],
  next: 'bullswarm strategy show to review what was applied.',
});

const strategyApplyText = rich({
  usage: 'bullswarm strategy apply --yes [--refresh-hours <n>]',
  purpose: 'Approve and persist the most recently discovered recommendations (from the last '
    + 'refresh or show) without running discovery again.',
  args: [],
  options: [
    { flag: '--yes', desc: 'required — approves changing routing', default: 'none; the command refuses without it' },
    { flag: '--refresh-hours <n>', desc: 'auto-refresh cadence to record', default: '24' },
  ],
  safety: [
    'writes each pool\'s recommended model per tier (state.strategy.modelTiers, the pool\'s rungs) and the auto-refresh policy; every dispatch still picks its pool by spare quota',
    'never pins a tier: it removes a pin an earlier version\'s apply wrote (reported as unpinned) and keeps a pin you set with strategy assign (reported as keptPins)',
    'writes the reasoning level a suggestion carries (a newest-generation fallback such as codex medium at max) into that pool+tier rung, marked as the recommendation\'s; a level you set per pool or per tier is never overwritten',
  ],
  examples: [{ cmd: 'bullswarm strategy apply --yes' }],
  next: 'bullswarm strategy rungs to see each pool\'s model per tier, and strategy routes to see what routing picks now.',
});

const strategyShowText = rich({
  usage: 'bullswarm strategy show [--json]',
  purpose: 'Print the last captured strategy report (subscriptions, tier suggestions, '
    + 'exclusions); runs a first discovery pass automatically if none is cached yet.',
  args: [],
  options: [{ flag: '--json', desc: 'print the full report as JSON', default: 'human-readable summary' }],
  safety: ['does not change routing; a cold cache runs model discovery and persists the resulting strategy report'],
  examples: [{ cmd: 'bullswarm strategy show --json' }],
  next: 'a tier suggestion is the best pick now, not a pin; bullswarm strategy assign <tier> --pool <pool> --model <model> pins a tier.',
});

const strategyAssignText = rich({
  usage: 'bullswarm strategy assign <high|medium|low> --pool <pool> --model <model>',
  purpose: 'Pin one pool/model for an effort tier: dispatches of that tier go to that pool, running '
    + 'that model, while the pool is available, instead of the pool with the most spare quota.',
  args: [{ name: '<high|medium|low>', desc: 'the effort tier to pin' }],
  options: [
    { flag: '--pool <pool>', desc: 'connector/pool name to assign', default: 'required; no default' },
    { flag: '--model <model>', desc: 'exact model identifier to assign', default: 'required; no default' },
  ],
  safety: [
    'writes state.strategy.assignments[tier] with source "user", makes the model that pool\'s rung for the tier when the tier has rungs, and invalidates the cached report',
    'a pin you set is never removed by strategy apply or the auto-refresh; only clear-assignment (or set-model, reset-tier, configure for that tier) removes it',
  ],
  examples: [{ cmd: 'bullswarm strategy assign high --pool claude-code --model claude-opus-5' }],
  next: 'bullswarm strategy clear-assignment high to release the pin later.',
});

const strategyClearAssignmentText = rich({
  usage: 'bullswarm strategy clear-assignment <high|medium|low>',
  purpose: 'Remove a tier pin, so dispatches of that tier go back to the pool with the most '
    + 'spare quota, running that pool\'s rung model.',
  args: [{ name: '<high|medium|low>', desc: 'the effort tier to unpin' }],
  options: [],
  safety: ['writes state and invalidates the cached report'],
  examples: [{ cmd: 'bullswarm strategy clear-assignment high' }],
  next: 'bullswarm strategy routes to see which pool that tier picks now.',
});

const strategyExcludeModelText = rich({
  usage: 'bullswarm strategy exclude-model <model>',
  purpose: 'Persistently prevent this exact model from orchestration and worker dispatch, even '
    + 'if it would otherwise be recommended or assigned.',
  args: [{ name: '<model>', desc: 'exact model identifier to block' }],
  options: [],
  safety: ['writes state.strategy.excludedModels and invalidates the cached report'],
  examples: [{ cmd: 'bullswarm strategy exclude-model gpt-5.4-mini' }],
  next: 'bullswarm strategy include-model <model> to reverse it.',
});

const strategyIncludeModelText = rich({
  usage: 'bullswarm strategy include-model <model>',
  purpose: 'Remove a previously persisted model exclusion, and forget any pool\'s record that its plan does not include the model.',
  args: [{ name: '<model>', desc: 'exact model identifier to unblock' }],
  options: [],
  safety: ['writes state.strategy.excludedModels and state.strategy.planExcludedModels, and invalidates the cached report'],
  examples: [{ cmd: 'bullswarm strategy include-model gpt-5.4-mini' }],
  next: 'bullswarm strategy show to confirm.',
});

const strategySetSubscriptionText = rich({
  usage: 'bullswarm strategy set-subscription <pool> [--plan <name>] [--monthly-usd <n|unknown>] [--included-usd <n|unknown>] [--quota-window <weekly|monthly|unknown>] [--resets-at <iso|unknown>]',
  purpose: "Record known subscription pricing for a pool so refresh's value-multiple math "
    + '(included value vs. monthly cost) is accurate, choose the quota window '
    + 'routing paces this pool by, and declare when that window ends for a '
    + 'provider that reports usage but no reset date.',
  args: [{ name: '<pool>', desc: 'connector/pool name to record economics for' }],
  options: [
    { flag: '--plan <name>', desc: 'plan label to record', default: 'unchanged' },
    { flag: '--monthly-usd <n|unknown>', desc: 'monthly subscription price', default: 'unchanged' },
    { flag: '--included-usd <n|unknown>', desc: 'estimated included usage value', default: 'unchanged' },
    { flag: '--quota-window <weekly|monthly>', desc: 'the subscription window that PACES routing for this pool (used% vs elapsed% of it); unknown clears it back to the connector default', default: 'unchanged' },
    { flag: '--resets-at <iso|unknown>', desc: 'the date-time this pool\'s quota window next ends, used ONLY when the provider reports usage but no reset (for example a reseller wallet whose usage endpoint reports no reset date); pacing rolls it forward one window at a time once it passes and bullswarm pools labels the row declared-reset. A provider-reported reset always wins; unknown clears it', default: 'unchanged' },
  ],
  safety: ['writes state.strategy.subscriptions[pool] and invalidates the cached report'],
  examples: [
    { cmd: 'bullswarm strategy set-subscription claude --plan max --monthly-usd 200 --included-usd 1000' },
    { cmd: 'bullswarm strategy set-subscription opencode --resets-at 2026-09-17T01:46:01Z', note: 'a wallet whose usage is reported but whose refill date is not' },
  ],
  next: 'bullswarm strategy refresh to recompute recommendations with the new economics.',
});

const strategySetFreeText = rich({
  usage: 'bullswarm strategy set-free <allow|never|reset> [--pool <name>] [--yes]',
  purpose: 'Choose whether strategy may suggest, apply or dispatch a free model (a connector '
    + 'model declared free, or an id like openrouter/x:free). The default is allow. Under never, '
    + 'a pool left with no other model for a tier is ineligible for it, with the reason '
    + '"free models are off for <pool>". A pool\'s own setting wins over the every-pool one.',
  argsTitle: 'Commands',
  args: [
    { name: 'allow', desc: 'free models may be picked (the default)' },
    { name: 'never', desc: 'no free model is suggested, applied or dispatched' },
    { name: 'reset', desc: 'drop one pool\'s own setting (needs --pool), so the every-pool one applies' },
  ],
  options: [
    { flag: '--pool <name>', desc: 'set it for this pool only', default: 'every pool' },
    { flag: '--yes', desc: 'approve the routing change (allow and never)' },
  ],
  safety: ['writes state.strategy.freeModels / freeModelsByPool and invalidates the cached report; with autopilot on, its next check re-picks every rung'],
  examples: [
    { cmd: 'bullswarm strategy set-free never --yes' },
    { cmd: 'bullswarm strategy set-free never --pool openrouter --yes', note: 'other pools keep their free models' },
    { cmd: 'bullswarm strategy set-free reset --pool openrouter' },
  ],
  next: 'bullswarm strategy show prints the setting; bullswarm strategy rungs shows a tier left with no model.',
});

const strategyAutoText = rich({
  usage: 'bullswarm strategy auto <status|off> [--yes]',
  purpose: 'Inspect or disable the policy that re-applies discovery recommendations '
    + 'automatically on a cadence, set by a prior apply or refresh --apply.',
  argsTitle: 'Commands',
  args: [
    { name: 'status', desc: 'show whether the policy is enabled and its cadence' },
    { name: 'off', desc: 'disable the policy; requires --yes' },
  ],
  options: [{ flag: '--yes', desc: 'required for off — approves changing routing policy', default: 'not needed for status' }],
  safety: ['status is read-only; off writes state.strategy.policy'],
  examples: [{ cmd: 'bullswarm strategy auto status' }],
  next: 'bullswarm strategy auto off --yes to disable, or bullswarm strategy apply --yes to (re)enable via a fresh approval.',
});

const strategyAutoStatusText = rich({
  usage: 'bullswarm strategy auto status',
  purpose: 'Show whether auto-apply-on-refresh is enabled and its refresh cadence.',
  args: [],
  options: [],
  safety: ['read-only'],
  examples: [{ cmd: 'bullswarm strategy auto status' }],
  next: 'bullswarm strategy auto off --yes to disable it.',
});

const strategyAutoOffText = rich({
  usage: 'bullswarm strategy auto off --yes',
  purpose: 'Disable the auto-apply-on-refresh policy; the last-applied rungs and any pins you '
    + 'set are kept as-is.',
  args: [],
  options: [{ flag: '--yes', desc: 'required — approves changing routing policy', default: 'none; the command refuses without it' }],
  safety: ['writes state.strategy.policy'],
  examples: [{ cmd: 'bullswarm strategy auto off --yes' }],
  next: 'bullswarm strategy apply --yes to re-enable later.',
});

// --- workflow -------------------------------------------------------------------
// A few leaves below document an option (`--json`) that the real parser accepts
// without error but the command body never reads, so it has no effect — the
// underlying implementation already always prints JSON. Rather than hide the
// flag (which would make `--json` look like a parse error, and it isn't), each
// such leaf says so explicitly: "accepted ... but has no effect". Confirmed by
// reading src/workflow/cli.js (wfCapabilities, wfEvents, wfAction) — none of
// them branch on opts.json.

const workflowText = rich({
  usage: 'bullswarm workflow [<command>] [options]',
  purpose: 'Write, run, watch and steer durable multi-agent workflows. A workflow is a program of four '
    + 'blocks: steps (one agent task each, passed by facts: a clean exit, its deliverable, its evidence '
    + 'and its checked answer), phases (a label that groups steps), gates (the run stops there for you, '
    + 'or only when an answer says so) and loops (steps that repeat until one step\'s answer says stop, '
    + 'or until a review round finds nothing new, at most 5 rounds). New programs are v3 (bullswarm.workflow.program.v3; workflow plan contract '
    + 'prints the format); a v2 program is refused, and a run an earlier Bullswarm started is view-only. Extend a v3 run with workflow add, read a step\'s '
    + 'answer with workflow wait, and move a waiting gate or loop on with workflow continue. With no command on a TTY, opens the dashboard '
    + '(Home, Runs, Run, Step, Budget, Stats, Fleet, Help) — the same screen bare `bullswarm` opens on a '
    + 'configured machine.',
  argsTitle: 'Commands',
  args: [
    { name: 'goal "<goal>"', desc: 'run a program you wrote (--program): steps start when their dependencies finish, a gate or a loop out of rounds stops the run for you until workflow continue (a loop only in a run whose saved setting is wait: --out-of-rounds wait, or a run saved before the setting existed; by default it ends by itself at its last round, condition not met, and the steps behind it run), and the run finishes when nothing more can run, handing back what is left' },
    { name: 'plan ...', desc: 'plan contract prints the v3 format, plan validate checks your file without launching' },
    { name: 'pause <runId>', desc: 'stop starting new steps (--now also stops running ones); resume continues' },
    { name: 'cancel <runId>', desc: 'stop a run cooperatively; a run stopped by pause, or left waiting by an older version, is finalized immediately' },
    { name: 'resume <runId>', desc: 'lift a pause, continue an interrupted run, or retry a finished run\'s retryable steps, with its durable planner mode and routing' },
    { name: 'capabilities', desc: 'show pools, lanes, models, meters, and routing constraints' },
    { name: 'runs ...', desc: 'search ongoing and historical workflow instances' },
    { name: 'reindex', desc: 'backfill the run-rollup history index, including minimal legacy records' },
    { name: 'reprice', desc: 'recompute past attempts\' tokens and money from provider totals or transcripts; a dry run unless --apply' },
    { name: 'tui [runId]', desc: 'open the dashboard (Home, Runs, Run, Step, Budget, Stats, Fleet, Help) or one run timeline; bare `bullswarm` opens the same dashboard once configured, and bare workflow is equivalent on a TTY' },
    { name: 'watch <runId>', desc: 'follow low-noise progress until terminal; --until outcome|trouble prints only what needs you' },
    { name: 'step restart <runId> <step>', desc: 'stop a running step and run it again with its handoff, optionally on another pool; nothing restarts on its own' },
    { name: 'step rerun <runId> <step>', desc: 'run a failed or finished step again with its last attempt\'s handoff; --avoid keeps it off pools and stays in the step\'s route' },
    { name: 'step accept <runId> <step>', desc: 'accept a failed step, or a check\'s failing requirements, by your choice (--reason); dependents run; recorded as evidence "choice", never proof' },
    { name: 'step cancel <runId> <step>', desc: 'withdraw a step of a v3 run that is not running and has not finished; --with-dependents takes the steps that depend on it too' },
    { name: 'continue <runId> <id>', desc: 'pass a gate that waits for you, or give a loop out of rounds more rounds (--rounds) in a run whose saved setting is wait; relaunches the kernel when none is running' },
    { name: 'add <runId>', desc: 'append steps, gates or loops to a v3 run (--steps <file.json> or --from-answer <step>); never changes what the run has; reopens a finished run' },
    { name: 'wait <runId> <id...>', desc: 'block until the named steps, gates or loops finish, fail, block or wait; print their facts and checked answers' },
    { name: 'events <runId>', desc: 'replay durable events after a sequence cursor' },
    { name: 'steer <runId>', desc: 'queue guidance for a running v3 run: watch prints it, and you act on it (workflow add)' },
    { name: 'action show ...', desc: 'inspect one action and all of its attempts' },
    { name: 'task show <taskId>', desc: 'read one standalone task through the dashboard Step model' },
  ],
  options: [],
  safety: [
    'bare bullswarm workflow opens a read-only active/recent run dashboard only when stdin and '
      + 'stdout are TTYs; non-interactive callers receive this help text instead',
    'goal dispatches real coding-agent CLI processes and writes durable state under '
      + '~/.bullswarm/workflows/<runId>/',
    'capabilities, tui, watch, wait, events, action show, and task show are read-only; cancel, steer, step restart, step rerun, '
      + 'step accept, step cancel, add, continue, and runs delete are the exceptions — see their own --help',
    'legacy authored-graph runs are read-only; driving commands fail closed before dispatch',
    'plan contract and plan validate are read-only; a run an earlier Bullswarm started is view-only, and every driving command refuses it with exit 2',
    'pause writes a pause request the kernel honors within about a second; resume lifts it',
    'inside a worker (BULLSWARM_DEPTH set), continue, add, steer, pause, resume, goal --resume, every step command, cancel and runs delete act only on a run that worker started itself; any other run exits 2 with one line before anything is written (--json: {"refused":"inside-worker",…}); reading commands are unchanged',
  ],
  examples: [
    { cmd: 'bullswarm workflow', note: 'open the human workflow home: runs, live preview, timeline, agents, and activity' },
    { cmd: 'bullswarm workflow plan contract "Audit this repository for TODOs" --cwd . --json', note: 'the v3 format: step, gate and loop fields, the condition form, and an example that validates' },
    { cmd: 'bullswarm workflow goal "Audit this repository for TODOs" --cwd . --program plan.json', note: 'launched detached; prints the short id; goal needs --program or it exits 2' },
    { cmd: 'bullswarm workflow watch ab12cd --until trouble', note: 'quiet until a gate waits, a loop out of rounds in a run whose saved setting is wait, a step needs you, or the run ends' },
    { cmd: 'bullswarm workflow continue ab12cd approve', note: 'go past the gate approve; the steps behind it start' },
    { cmd: 'bullswarm workflow runs --all --since 7d', note: 'list every run started in the last week' },
  ],
  next: "bullswarm workflow <command> --help for that command's full arguments, options, and defaults.",
});

const workflowGoalText = rich({
  usage: 'bullswarm workflow goal "<goal>" --program <file.json> '
    + '[--cwd <dir>] [--watch|--foreground] [--json] [planning options] [--again]  ·  bullswarm workflow goal --resume <shortId|runId>',
  purpose: 'Run a program you wrote, end to end. Write it from `workflow plan contract` (a v3 program: steps, '
    + 'phases, gates and loops) and check it with `workflow plan validate`; goal validates it again (exit 2 '
    + 'with the issues and nothing launched when invalid), launches it detached and prints its short id. '
    + 'Steps start when their dependencies finish, up to --concurrency at once, in one shared folder (file '
    + 'lists guide scheduling; exact-file enforcement and worktree copies need --isolation). A step passes by '
    + 'facts: a clean exit, its deliverable produced, its evidence passed and its answer matching its schema. '
    + 'A failed step gets one automatic retry, then comes back to you; a usage limit comes back at once. A gate '
    + 'stops the steps behind it until you run workflow continue; a loop repeats its steps until its condition '
    + 'holds, and when its rounds run out it ends by itself at its last round, condition not met, and the steps '
    + 'behind it run. Only a run whose saved setting is wait (--out-of-rounds wait, or one saved before the setting '
    + 'existed) waits there for workflow continue. A dry loop (until {"step": "review", "dry": 1}) '
    + 'stops after a review round that finds nothing new: each later review is told what is already known, '
    + 'the loop\'s other steps run only when there is something to fix, and a review with areas runs one '
    + 'reviewer per area each round (at most 3 unless areasPerRound says more; more areas take turns). '
    + 'Add steps at any time with workflow add. '
    + 'When nothing more can run the run finishes, and its result hands back every unfinished step and '
    + 'unread steering with your options; a completed v3 run hands nothing back. '
    + 'A bullswarm.workflow.program.v2 is refused (exit 2, nothing launched). Without a program the command '
    + 'refuses the same way and prints the next commands; to survey first, make the survey your first step. '
    + 'Launches independently by default so the caller is not blocked. Launching the same goal text in the '
    + 'same cwd while that run is still going is refused (exit 2, nothing launched) with the running run\'s '
    + 'shortId and its watch command; --again starts the copy anyway.',
  args: [
    { name: '"<goal>"', desc: 'the goal text, as one argument; not used (and not required) with --resume or the internal --request relaunch mode' },
  ],
  options: [
    { flag: '--cwd <dir>', desc: 'working directory the goal executes in', default: 'current directory' },
    { flag: '--isolation', desc: 'opt into per-worker worktrees and strict exact-file ownership checks; saved runs retain their original workspace policy on resume', default: 'off (shared workspace, advisory territories)' },
    { flag: '--watch', desc: 'immediately follow low-noise progress until terminal; only valid for a new human-readable independent launch — cannot combine with --detach, --foreground, --json, --resume, or --request', default: 'off' },
    { flag: '--foreground', desc: 'keep execution attached to this terminal instead of detaching', default: 'off (detaches into a background process)' },
    { flag: '--json', desc: 'print the launch/report document as JSON', default: 'human-readable launch instructions' },
    { flag: '--program <file.json>', desc: 'your program: a bare bullswarm.workflow.program.v3 document, or one inside a bullswarm.workflow.planner-response.v2 envelope; a bullswarm.workflow.program.v2 is refused; validated before anything launches (exit 2 with the issues and nothing launched when invalid)', default: 'required' },
    { flag: '--summary <text>', desc: 'one-line summary recorded for a bare --program document', default: 'derived from the action purposes' },
    { flag: '--worker-pool <pool|auto>', desc: 'pin every dispatch, work and evidence steps alike, to one pool', default: 'auto (normal routing)' },
    { flag: '--worker-model <model|auto>', desc: 'pin the exact model for every dispatch; only pools that can guarantee it remain eligible', default: 'auto (effort-tier strategy or connector default)' },
    { flag: '--worker-reasoning <level>', desc: 'run-wide reasoning depth for every dispatch: low|medium|high|xhigh|max, or default to pass nothing and let each worker CLI decide; outranks the configured strategy level, and a per-action `reasoning` field outranks this; clamped to the nearest level the picked connector supports', default: 'the configured strategy level, else the connector default' },
    { flag: '--max-agents <n>', desc: 'soft planning target for total work, evidence, and correction dispatches; essential work may exceed it', default: '30' },
    { flag: '--max-expansion-rounds <n>', desc: 'legacy planning target retained for compatibility; new programs do not generate gap rounds', default: '2' },
    { flag: '--max-actions <n>', desc: 'soft planning target for total steps, added steps included; essential steps may exceed it', default: '100' },
    { flag: '--concurrency <n>', desc: 'max parallel dispatches; dependency-ready file-disjoint actions run concurrently up to this cap', default: '4' },
    { flag: '--retry-attempts <0..3>', desc: 'automatic retries per step before it comes back to you (process failures on another pool, gate failures on the same pool with the failure attached; a build or chore step that changed no file (not-produced) comes back at once)', default: '1' },
    { flag: '--out-of-rounds <wait|end>', desc: 'what a loop does when it runs out of rounds: end (the default) settles the loop with its condition unmet (rounds-spent), puts a dry loop\'s findings in the result and runs the steps behind it; wait parks the run for `workflow continue`', default: 'end' },
    { flag: '--resume <shortId|runId>', desc: 'resume a v3 run; a run an earlier Bullswarm started is view-only and exits 2 before dispatch; mutually exclusive with new goal text', default: 'starts a new goal' },
    { flag: '--detach', desc: 'rarely needed — explicitly requests the default independent-launch behavior; cannot combine with --watch', default: 'the default launch already detaches' },
    { flag: '--caller <name>', desc: "this launch's caller name for the concurrency caps (`bullswarm caps`); without it the caller is found from BULLSWARM_CALLER, the herdr pane, or the launch directory", default: 'found from the pane or directory' },
    { flag: '--no-wait', desc: 'refuse at once (exit 1) when this caller already has as many steps running or queued as its cap allows; without it its steps queue and starts when a slot frees; only the launch is checked, later steps still queue', default: 'off — queue over the cap' },
    { flag: '--again', desc: 'start another copy even when an ongoing run already has the same goal text in the same --cwd; the lookup happens before anything is validated or launched, and only a new launch is checked', default: 'off (a duplicate of an ongoing goal is refused)' },
  ],
  safety: [
    'default launch writes ~/.bullswarm/goals/<runId>/ (request.json, launcher.json, stdout.log, '
      + 'stderr.log) and spawns a detached background '
      + '`bullswarm workflow goal --request ... --run-id ...` child process that keeps running '
      + 'after this command returns',
    'the launch returns once the child has written the run\'s state.json, so the shortId it prints can be '
      + 'watched at once; it waits for as long as the child lives, at most 5 minutes, and reports status '
      + '`starting` (no shortId yet) if that passes first',
    'writes durable workflow state under ~/.bullswarm/workflows/<runId>/ throughout execution '
      + '(state.json, events, attempts)',
    'dispatches real coding-agent CLI processes per generic action, the same as bullswarm run',
    'the goal, action graph, routing lanes, and any declared structured evidence are validated; shared workspace file territories are advisory',
    'workers keep their edits even when their action fails; failed dependencies skip downstream actions and independent branches finish',
    'a resumed v3 run keeps its original completion and isolation policy',
    'a run an earlier Bullswarm started (v2, stage 1-3, legacy) is view-only: resuming it exits 2 and dispatches nothing',
  ],
  examples: [
    { cmd: 'bullswarm workflow goal "Fix src/parser.js and update the docs" --cwd . --program plan.json', note: 'write plan.json from `workflow plan contract`, check it with `workflow plan validate`, then launch; watch it with bullswarm workflow watch <shortId> --until trouble' },
    { cmd: 'bullswarm workflow goal "1. Fix src/parser.js. 2. Update docs." --cwd . --program plan.json --worker-reasoning high --json', note: 'every worker thinks at high unless an action sets its own reasoning field' },
  ],
  next: 'bullswarm workflow watch <shortId> --until trouble to be woken only when you are needed (at a gate, a loop out of rounds in a run whose saved setting is wait, a step that needs you, or the end), bullswarm workflow wait <shortId> <step> for one step\'s answer, or bullswarm workflow runs result <shortId> --json --summary once it finishes.',
});

// --- workflow plan ---------------------------------------------------------
// The caller-as-planner surface. A capable calling agent (Claude Code, Codex,
// any frontier model with the repository in context) authors the v3 program
// directly. The kernel
// keeps everything it owns: validation, routing, ownership, evidence, ledger,
// completion, and the stable result envelope.

const workflowPlanText = rich({
  usage: 'bullswarm workflow plan <contract|validate> [options]',
  purpose: 'You write the program. contract prints the v3 format before any run exists (step, gate and loop '
    + 'fields, the condition form, the rules, an example, and the run-wide reasoning level a step\'s '
    + '`reasoning` field would override); validate checks a program without launching. Launch it with '
    + 'workflow goal --program and extend the run with workflow add.',
  argsTitle: 'Commands',
  args: [
    { name: 'contract ["<goal>"]', desc: 'print the v3 program format: step, gate and loop fields, the condition form, rules, an example that validates, and the validate and launch lines' },
    { name: 'validate "<goal>" --program <file>', desc: 'dry-run a program against the contract: exit 0 with the accepted steps, or exit 2 with the validator issues; nothing is launched' },
  ],
  options: [],
  safety: ['contract and validate never change run state, launch or dispatch anything'],
  examples: [
    { cmd: 'bullswarm workflow plan contract "Fix the parser and update the docs" --cwd . --json' },
    { cmd: 'bullswarm workflow plan validate "Fix the parser and update the docs" --cwd . --program plan.json --json' },
  ],
  next: 'bullswarm workflow goal "<goal>" --program <file.json> to launch with your program.',
});

const workflowPlanValidateText = rich({
  usage: 'bullswarm workflow plan validate "<goal>" --program <file.json> [--cwd <dir>] [--summary <text>] [--try-checks] [--json]',
  purpose: 'Check a program you authored against the exact contract a launch would enforce, without '
    + 'creating a run: the same validator and the same preview state as '
    + 'workflow goal --program. Exit 0 prints the accepted actions and the launch line; exit 2 prints '
    + 'every validator issue so you can fix the file and re-run. A bullswarm.workflow.program.v2 is refused '
    + '(exit 2), as a launch refuses it. Command checks are not run unless you add --try-checks, but a check whose program is missing now is named as an advisory, and so is a step with connectedTools: true that no enabled pool can start them for (connected-tools-no-pool), or that several named logins could take while its route.pools.use names none (connected-tools-any-login). The row of such a step ends "connected tools".',
  args: [{ name: '"<goal>"', desc: 'the goal text exactly as it will be passed to workflow goal' }],
  options: [
    { flag: '--program <file.json>', desc: 'a bare bullswarm.workflow.program.v3 document, or one inside a planner response envelope', default: 'required' },
    { flag: '--cwd <dir>', desc: 'working directory the goal will execute in (must exist)', default: 'current directory' },
    { flag: '--summary <text>', desc: 'one-line summary recorded for a bare program document', default: 'derived from the action purposes' },
    { flag: '--try-checks', desc: 'run each step\'s command check once now, in --cwd, the way a step runs it, and print a try line per check (exit, last output line when it passes, and any files it changed; a check that fails or times out also shows the last 20 lines of its output); a check that reads the step\'s output is not tried. Only for checks that are safe to run now: it may take time, touch the network or cost money, and a check that writes changes your tree (nothing is restored). The results never change the exit code', default: 'off (checks are counted, not run)' },
    { flag: '--json', desc: 'print the acceptance document ({action: "plan-valid", requirements, program, checks?, next}) or the refusal ({error: "program-invalid", issues, next}) as JSON', default: 'human summary' },
    { flag: '--isolation', desc: 'validate against strict per-worker worktree isolation', default: 'off (shared workspace)' },
    { flag: '--worker-pool <pool|auto>', desc: 'pin the worker pool the preview routes with', default: 'auto (routing decides per action)' },
    { flag: '--worker-model <model|auto>', desc: 'pin the worker model the preview routes with', default: 'auto' },
    { flag: '--worker-reasoning <level>', desc: 'run-wide worker thinking level for the preview', default: 'the strategy setting for the action effort tier' },
    { flag: '--max-agents <n>', desc: 'advisory dispatch target for the previewed run', default: '30' },
    { flag: '--max-actions <n>', desc: 'advisory action target for the previewed run', default: '100' },
    { flag: '--max-expansion-rounds <n>', desc: 'advisory gap-round target for the previewed run', default: '2' },
    { flag: '--concurrency <n>', desc: 'execution concurrency for the previewed run', default: '4' },
    { flag: '--retry-attempts <0..3>', desc: 'automatic retries per step before it comes back to you (process failures on another pool, gate failures on the same pool with the failure attached; a build or chore step that changed no file (not-produced) comes back at once)', default: '1' },
    { flag: '--out-of-rounds <wait|end>', desc: 'what a loop does when it runs out of rounds: end (the default) settles the loop with its condition unmet (rounds-spent), puts a dry loop\'s findings in the result and runs the steps behind it; wait parks the run for `workflow continue`', default: 'end' },
  ],
  safety: [
    'read-only without --try-checks — nothing is launched, dispatched, or written; the exit code is the verdict (0 valid, 2 invalid, 1 bad cwd)',
    'with --try-checks it runs your command checks in --cwd (never a worker, never in the run home); whatever they do, they do: use it only for checks that are safe to run now',
  ],
  examples: [
    { cmd: 'bullswarm workflow plan validate "1. Fix the parser. 2. Update the docs." --cwd . --program plan.json --json' },
    { cmd: 'bullswarm workflow plan validate "Fix the parser" --cwd . --program plan.json --try-checks', note: 'a missing module or command on a try line means the check itself is wrong' },
  ],
  next: 'bullswarm workflow goal "<same goal>" --cwd <dir> --program plan.json once it validates.',
});

const workflowCancelText = rich({
  usage: 'bullswarm workflow cancel <runId> [--json]',
  purpose: 'Stop a run. A running kernel is asked to stop cooperatively and does so at its next safe '
    + 'checkpoint (active workers are never killed mid-write). A run with no kernel alive — stopped by '
    + 'workflow pause, left waiting for its caller, or interrupted (its kernel stopped, even with its goal cwd removed) — is finalized here and now: the cancelled result '
    + 'envelope is written, the pause record is cleared, and no program can be submitted afterwards. A plan '
    + 'revision can still reopen a cancelled run.',
  args: [{ name: '<runId>', desc: 'shortId (6 chars) or full wf-... runId' }],
  options: [{ flag: '--json', desc: 'print {action: "cancel", finalized, status, result|next} as JSON', default: 'one human line' }],
  safety: [
    'writes the cancellation request into state.json and an event; for a run with no live kernel it also writes result.json (status cancelled) without dispatching anything',
    'idempotent: an already-terminal run reports alreadyFinished and exits 0',
    'inside a worker it exits 2 for a run that worker did not start',
  ],
  examples: [{ cmd: 'bullswarm workflow cancel ab12cd --json' }],
  next: 'bullswarm workflow watch <runId> for a running kernel, or bullswarm workflow runs result <runId> --json once finalized.',
});

const workflowResumeText = rich({
  usage: 'bullswarm workflow resume <runId> [--foreground|--watch] [--json]',
  purpose: 'Resume a v3 run with its durable program and routing: a run stopped by workflow pause '
    + 'continues (a pause still draining is withdrawn and its live kernel carries on), an interrupted kernel '
    + 'continues where its state says, and a run with a pending cancellation records the cancelled result. '
    + 'On a finished run (completed, partial, or cancelled) resume is a retry: it reopens the run for its '
    + 'pending and cancelled steps, failed steps whose failure kind a retry fixes (provider, quota, throttle, '
    + 'auth, process, unavailable, interrupted, runtime, schema, stalled), and the steps blocked behind them; the '
    + 'previous result moves to result-before-resume-<n>.json. With nothing retryable it prints nothing to '
    + 'retry, starts nothing, and exits 1. A run an earlier Bullswarm started is view-only: resume exits 2 '
    + 'with one sentence and changes nothing. '
    + 'Detaches by default like workflow goal; this is the verb form of workflow goal --resume.',
  args: [{ name: '<runId>', desc: 'shortId (6 chars) or full wf-... runId of a v3 run' }],
  options: [
    { flag: '--foreground', desc: 'run the kernel attached to this terminal; combines with --json to print the result or pause document', default: 'off (detaches)' },
    { flag: '--watch', desc: 'detach, then follow human-readable progress until terminal or paused; cannot combine with --foreground or --json', default: 'off' },
    { flag: '--json', desc: 'print the relaunch document (or, with --foreground, the final result or pause document) as JSON', default: 'human launch instructions' },
  ],
  safety: [
    'the program, routing pins, and settings are durable; --program and --isolation are rejected here (add steps with workflow add)',
    'dispatches real coding-agent CLI processes for any unfinished actions, the same as workflow goal',
    'a failed step whose failure is about the work itself (declared evidence, a deliverable not produced, a check that failed it, output judged failed, or a build-lane step with no declared deliverable that changed nothing) is not rerun; use step rerun, step accept, or workflow add',
  ],
  examples: [
    { cmd: 'bullswarm workflow resume ab12cd --watch' },
    { cmd: 'bullswarm workflow resume ab12cd --json', note: 'retry a partial run whose step failed on a usage limit, once the handback\'s retryAfter time has passed' },
  ],
  next: 'bullswarm workflow watch <runId>, then bullswarm workflow runs result <runId> --json when terminal.',
});

const workflowPlanContractText = rich({
  usage: 'bullswarm workflow plan contract ["<goal>"] [--cwd <dir>] [--json]',
  purpose: 'Print everything you need to write a v3 program (bullswarm.workflow.program.v3) for a goal: the '
    + 'step, gate and loop fields, the condition forms (a gate\'s when takes the field or evidence form; a '
    + 'loop\'s until takes those or the dry form, which is for a loop only), the '
    + 'evidence checks Bullswarm runs after a step, the rules the kernel keeps (a step passes by facts; one '
    + 'retry, then you; a usage limit comes to you at once), two worked examples that validate (example: '
    + 'draft, critique, approve, publish; dryLoopExample: build, then review from three areas and fix until a '
    + 'review round finds nothing new), the findings answer a dry loop\'s review declares, and the '
    + 'validate and launch commands.',
  args: [{ name: '"<goal>"', desc: 'optional (without it the contract prints goal null and <goal> in its commands); the goal text exactly as it will be passed to workflow goal' }],
  options: [
    { flag: '--cwd <dir>', desc: 'working directory the goal will execute in', default: 'current directory' },
    { flag: '--isolation', desc: 'describe strict per-worker worktree isolation and retain the flag in launch guidance', default: 'off (shared workspace)' },
    { flag: '--json', desc: 'accepted for consistency; the contract is always printed as JSON', default: 'JSON' },
    { flag: '--max-agents <n>', desc: 'advisory dispatch target recorded in the contract settings', default: '30' },
    { flag: '--max-actions <n>', desc: 'advisory action target recorded in the contract settings', default: '100' },
    { flag: '--max-expansion-rounds <n>', desc: 'advisory gap-round target recorded in the contract settings', default: '2' },
    { flag: '--concurrency <n>', desc: 'execution concurrency recorded in the contract settings', default: '4' },
    { flag: '--retry-attempts <0..3>', desc: 'automatic retries per step before it comes back to you (process failures on another pool, gate failures on the same pool with the failure attached; a build or chore step that changed no file (not-produced) comes back at once)', default: '1' },
    { flag: '--out-of-rounds <wait|end>', desc: 'what a loop does when it runs out of rounds: end (the default) settles the loop with its condition unmet (rounds-spent), puts a dry loop\'s findings in the result and runs the steps behind it; wait parks the run for `workflow continue`', default: 'end' },
    { flag: '--worker-pool <pool|auto>', desc: 'pin the worker pool the contract echoes back', default: 'auto (routing decides per action)' },
    { flag: '--worker-model <model|auto>', desc: 'pin the worker model the contract echoes back', default: 'auto' },
    { flag: '--worker-reasoning <level>', desc: 'run-wide worker thinking level the contract echoes back', default: 'the strategy setting for the action effort tier' },
  ],
  safety: [
    'read-only — derives the contract from the goal text and local state; nothing is launched, dispatched, or written',
    'rejects the launch-only --program so the contract cannot silently describe a different run',
  ],
  examples: [
    { cmd: 'bullswarm workflow plan contract', note: 'the v3 format, no goal needed' },
    { cmd: 'bullswarm workflow plan contract "Fix the parser and update the docs" --cwd . --json' },
  ],
  next: 'write plan.json, check it with bullswarm workflow plan validate "<same goal>" --cwd <dir> --program plan.json, then launch it with bullswarm workflow goal "<same goal>" --cwd <dir> --program plan.json',
});

// D8: the plan verbs 0.38.0 removed keep a help node for one release, because
// a saved run's hints still name them. Each exits 2 with one sentence.
function removedPlanVerbText(verb, replacement, example) {
  return rich({
    usage: `bullswarm workflow plan ${verb} <runId>`,
    purpose: `Removed in 0.38.0. plan ${verb} exits 2 with one sentence: ${replacement}. On a run an earlier `
      + 'Bullswarm started it prints the view-only sentence instead: read the run with workflow runs show, and '
      + 'start a new one with workflow goal --program.',
    args: [{ name: '<runId>', desc: 'shortId (6 chars) or full wf-... runId' }],
    options: [],
    safety: ['changes nothing: no run state, no file, no kernel'],
    examples: [{ cmd: example }],
    next: 'bullswarm workflow plan contract to write a v3 program.',
  });
}

const workflowPlanShowText = removedPlanVerbText('show', 'runs no longer wait for a caller program; append steps with workflow add', 'bullswarm workflow add ab12cd --steps steps.json');
const workflowPlanSubmitText = removedPlanVerbText('submit', 'runs no longer wait for a caller program; append steps with workflow add', 'bullswarm workflow add ab12cd --steps steps.json');
const workflowPlanExportText = removedPlanVerbText('export', 'a v3 run\'s steps are never edited; append steps with workflow add, or run one again with workflow step rerun', 'bullswarm workflow step rerun ab12cd write-docs');
const workflowPlanReviseText = removedPlanVerbText('revise', 'a v3 run\'s steps are never edited; append steps with workflow add, or run one again with workflow step rerun', 'bullswarm workflow step rerun ab12cd write-docs');

const workflowPauseText = rich({
  usage: 'bullswarm workflow pause <runId> [--now] [--json]',
  purpose: 'Pause a run: the kernel starts no new step. By default running agents finish first and their results '
    + 'are kept; with --now they are stopped and those steps run again after resume. Once nothing is running the '
    + 'kernel records the pause and exits. bullswarm workflow resume continues.',
  args: [{ name: '<runId>', desc: 'shortId (6 chars) or full wf-... runId' }],
  options: [
    { flag: '--now', desc: 'stop running agents instead of letting them finish, and wait up to 60s for the pause to take effect', default: 'off (running agents finish)' },
    { flag: '--json', desc: 'print {status: paused|pausing, mode, appliedBy, next}', default: 'one human line' },
  ],
  safety: [
    'writes pause.json in the run directory; a run with no live kernel is marked paused immediately',
    '--now stops agents mid-step; files they already changed stay in the workspace',
    'refuses a terminal run',
  ],
  examples: [
    { cmd: 'bullswarm workflow pause ab12cd' },
    { cmd: 'bullswarm workflow pause ab12cd --now --json' },
  ],
  next: 'bullswarm workflow resume <runId> to continue.',
});

const workflowReindexText = rich({
  usage: 'bullswarm workflow reindex [--json] [--force]',
  purpose: 'Backfill the append-only run-rollup history index from finished workflow run directories. '
    + 'Runs completed before 0.33.0, or whose finish-time rollup write failed, are included; legacy '
    + 'authored-graph runs get a minimal record marked legacy; only unfinished runs are skipped. The '
    + 'dashboard reads this index instead of parsing every state.json on each refresh.',
  args: [],
  options: [
    { flag: '--json', desc: 'print `{ ok, indexPath, scanned, written, skipped, legacy, unfinished, present, failed, failures[] }`', default: 'human summary line' },
    { flag: '--force', desc: 'rebuild rollups that already exist, then refresh their index entries', default: 'leave existing rollups in place' },
  ],
  safety: [
    'writes <runDir>/rollup.json and ~/.bullswarm/history/runs.jsonl (or the equivalent $BULLSWARM_HOME paths)',
    'legacy runs get a minimal record marked legacy; only unfinished runs are skipped without an index entry; failures are reported and return exit 1',
    'safe to run again: an already indexed run is counted as present rather than duplicated',
  ],
  examples: [
    { cmd: 'bullswarm workflow reindex', note: 'backfill finished runs and print the counts' },
    { cmd: 'bullswarm workflow reindex --json --force', note: 'rebuild every existing rollup and return the machine-readable counts' },
  ],
  next: 'bullswarm workflow tui for the dashboard, or bullswarm workflow runs --all to inspect the indexed history.',
});

const workflowRepriceText = rich({
  usage: 'bullswarm workflow reprice [--apply] [--since <date>|--all] [--pool <name>] [--json] | --incremental [--json]',
  purpose: 'Recompute historical workflow attempt token and money records from provider totals or durable transcripts. '
    + 'The command builds one lightweight transcript-store index, reads only matched transcripts in full, and is a dry run unless --apply is passed.',
  args: [],
  options: [
    { flag: '--apply', desc: 'write changed attempts, result envelopes, rollups, and the history index', default: 'off (dry run)' },
    { flag: '--dry-run', desc: 'explicitly select the read-only preview', default: 'on' },
    { flag: '--since <date>', desc: 'only attempts at or after this ISO-compatible date', default: '30 days ago' },
    { flag: '--all', desc: 'scan all retained attempts instead of the default 30-day window; cannot combine with --since', default: 'off' },
    { flag: '--pool <name>', desc: 'only attempts dispatched to this exact pool', default: 'all pools' },
    { flag: '--json', desc: 'emit one JSON row per decided attempt followed by a JSON summary', default: 'human table rows and summary' },
    { flag: '--incremental', desc: 'the automatic pass, run by hand: price only attempts still unknown or estimated, skip what the ledger already tried, and apply', default: 'off' },
    { flag: '--transcript-home <dir>', desc: 'read provider transcripts (.codex, .claude…) under this directory instead of the home directory', default: 'the home directory' },
    { flag: '--trigger <name>', desc: 'with --incremental: the name recorded for the pass in bullswarm home status', default: 'manual' },
    { flag: '--delay-ms <n>', desc: 'with --incremental: wait this long before the pass (used by the detached child a finished task starts)', default: '0' },
  ],
  safety: [
    'dry-run is read-only; --apply writes only the copied/current BULLSWARM_HOME selected by the caller',
    'ambiguous or missing transcripts become unknown with null API cost instead of a guessed zero',
    'provider transcripts may be pruned, so old attempts can remain unknown',
    '--incremental never downgrades: a missing or ambiguous match leaves the attempt as it was, and $BULLSWARM_HOME/pricing/reconcile.json records the try',
  ],
  examples: [
    { cmd: 'bullswarm workflow reprice --json', note: 'preview the last 30 days' },
    { cmd: 'bullswarm workflow reprice --all --pool codex --apply', note: 'apply every retained Codex match' },
    { cmd: 'bullswarm workflow reprice --incremental', note: 'price what the automatic pass has not yet priced, now' },
  ],
  next: 'bullswarm workflow runs result <runId> --json to inspect the rewritten totals.',
});

const workflowCapabilitiesText = rich({
  usage: 'bullswarm workflow capabilities',
  purpose: 'Report the workflow engine, step roles, current routing policy, and live '
    + 'pool/model/meter state.',
  args: [],
  options: [{ flag: '--json', desc: 'accepted so agents can pass it uniformly; it selects nothing, because this command has no human renderer', default: 'output is always JSON, with or without the flag' }],
  safety: ['read-only — performs live pool discovery to populate pool/meter state; nothing is written'],
  examples: [{ cmd: 'bullswarm workflow capabilities' }],
  next: 'bullswarm workflow goal "<goal>" to plan and execute a workflow, or bullswarm strategy show to review the model tier suggestions.',
});


const workflowTuiText = rich({
  usage: 'bullswarm workflow tui [<runId>] [--json] [--all] [--show <runId>] [--cancel <runId>] [--overview [--width <cols>] [--height <rows>]]',
  purpose: 'Open the dashboard — the same screen bare `bullswarm` opens on a configured terminal, here as the '
    + 'explicit command. A sticky header names the selected run and a sticky bottom nav keeps the page and run '
    + 'controls visible. The pages are Home (today\'s tiles, active/recent workflows, and pool/model/project '
    + 'breakdown), Runs (the workflow catalogue, integration status, and commands), Run (plan, Live, Next, ETA, '
    + 'and budget), Step (one action\'s full panel), Budget (quota, measured worker-time share, labelled money, '
    + 'fit, and biggest workflows), Stats (Overview, Trends, Pools, Models, Projects), Fleet (lane/provider '
    + 'rungs), and Help. The tab row is Home, Runs, Budget, Stats, Fleet; History is the day table inside Runs. '
    + 'Runs interleaves workflows and single tasks in one table: status, id, project, what, steps/task, active time, compact cost, and start. '
    + 'Keys: h Home, r Runs, b Budget, s Stats, y the first day of the Runs history, f Fleet, '
    + '? Help, 1–9 open a run, Tab cycles sub-tabs, Shift+Tab cycles workflows, p cycles the period, '
    + 'Esc or the left arrow moves out, arrows move one line, PgUp/PgDn scroll a screen, Home/End jump to '
    + 'top/bottom, ctrl+s copies the screen, and q quits. Enter, the right arrow, or l opens a selection. In '
    + '0.33.0, r no longer refreshes, b no longer moves out, Tab no longer cycles workflows, and h opens Home '
    + 'rather than Help; the view refreshes itself, Esc/left moves out, and Shift+Tab still cycles workflows. '
    + 'The mouse clicks tabs, tiles, bars, runs, steps, dates, and controls; a non-interactive caller gets a '
    + 'static/JSON snapshot instead.',
  args: [{ name: '[<runId>]', desc: 'shortId or runId to open directly in detail view; omit to see the run picker' }],
  options: [
    { flag: '--json', desc: "print a JSON snapshot instead of opening the interactive browser (list of ongoing runs, or one run's state/report/events when a runId is given)", default: "opens the interactive browser on a TTY; without a TTY, a given runId instead prints one static text detail tree" },
    { flag: '--all', desc: 'print the JSON run list including historical (finished) runs; implies --json and cannot be combined with a runId', default: 'ongoing only' },
    { flag: '--show <runId>', desc: 'equivalent to passing <runId> positionally; forces the --json code path for that one run', default: 'none' },
    { flag: '--cancel <runId>', desc: 'request cooperative cancellation of that run instead of viewing it', default: 'none' },
    { flag: '--overview', desc: "print one static frame of the run's overview panel (Workflow timeline, Live, Next) as plain text with no escape codes, sized by --width and --height, for a caller that embeds it; with --json, the same lines in a document with the run ids; needs a runId", default: 'off' },
    { flag: '--width <cols>', desc: 'columns of the --overview frame, at least 40', default: '100' },
    { flag: '--height <rows>', desc: 'rows of the --overview frame, at least 12', default: '30' },
  ],
  safety: [
    'interactive mode and the --json/--show/--all/--overview views are read-only',
    '--cancel writes state.json (cancelRequested=true, status=cancelling) — cooperative, not a force-kill: the workflow stops at its next safe checkpoint',
    'inside the interactive browser, q detaches without stopping the underlying workflow; c requests the same cancellation with a confirmation prompt',
    'the mouse (SGR reporting, 1000h/1006h) is enabled on entry and released on exit, so a detach never leaves the terminal capturing clicks',
    '[edit] on the Usage page hands the terminal to the same provider/model control center `bullswarm setup` opens and returns to the Usage page when it exits; [install] on Home runs the same install as `bullswarm integrate install --yes`',
    'the default timeline is derived from durable state and events; press v for raw action-ledger and event evidence',
    'below 100 columns the timeline remains full-width; press t to toggle Timeline and Phases, then Enter/Esc to drill into agents and activity',
  ],
  examples: [
    { cmd: 'bullswarm', note: 'the dashboard by its shortest name, once this machine is configured' },
    { cmd: 'bullswarm workflow tui', note: 'the explicit form of the same dashboard' },
    { cmd: 'bullswarm workflow tui --json --all' },
    { cmd: 'bullswarm workflow tui ab12cd --overview --width 90 --height 24', note: 'one plain-text frame of the timeline, live and next sections' },
  ],
  next: 'bullswarm workflow watch <runId> for a low-noise non-interactive follow, or bullswarm workflow runs result <runId> --json once it finishes.',
});

const workflowWatchText = rich({
  usage: 'bullswarm workflow watch <runId> [--until outcome|trouble] [--classic] [--interval <seconds>] [--heartbeat <seconds>] [--stall-after <seconds>] [--next [--after <sequence>] [--since <iso-timestamp>]] [--timeout <seconds>] [--jsonl] [--once] [--verbose]',
  purpose: "Follow one run (v2 or v3) by printing one attach line, then one line per notable event "
    + '(action finished/failed/blocked/cancelled, evidence, stage completion, stall/recovery, planning, '
    + 'cancellation, and in a v3 run its gate and loop lines) and staying silent while work is merely in '
    + 'progress. A v3 gate that starts waiting prints `⧖ gate <id> waiting · <note> · continue: bullswarm '
    + 'workflow continue <shortId> <id>`, and, in a run whose saved setting is wait, a loop out of rounds '
    + 'prints `⧖ loop <id> out of rounds (<n> of <n>) · <condition> did not hold · continue: bullswarm workflow '
    + 'continue <shortId> <id> --rounds <n>`. '
    + 'Plain `workflow watch <runId>` follows until the outcome (a terminal status, a v3 run parked `waiting` '
    + 'at a gate or loop, a caller-planner wait, or an operator pause); a parked run prints `outcome: '
    + 'waiting`, a `waiting:` line for each gate or loop, and the `continue` commands as `next:`. '
    + 'A usage-limit failure always '
    + 'prints, verbose or not: an `⚠ ... usage limit on <pool>` line, with `back at <time>` in it when the '
    + 'watch knows when the pool is back. In a run started by this version it ends `back to you` and a '
    + 'needs-you block follows: nothing moves the step, and the block carries '
    + '`back at <time>` and a `wait for it` rerun when the reset is known.'
    + " When the pool named a reset within 3 hours the line ends `waiting for the reset` instead, and the step waits for it and runs again, at most 3 times (`<step> waiting for its pool's usage reset · runs again at <time>`). "
    + 'A run saved by an earlier version replays its own lines, which this version no longer produces for '
    + 'new work: its usage-limit line may end `retrying on another pool`, then an `↺ ... now on <pool> · '
    + '<model>` line; a preflight '
    + 'scout it stopped on a usage limit, a rate limit or no free pool prints `⚠ preflight scout stopped · '
    + '<label> on <pool> · back at <time>`, ending `· the run continues without its report` when the run '
    + 'has your program. A dispatched planner stopped the same way prints '
    + '`✗ planner stopped · <label> on <pool> · back at <time>` and the run finishes; any other planner '
    + 'failure still prints `× planning attempt rejected · <why>`. The scout\'s or the planner\'s own usage-limit '
    + 'line ends `no retry left`, and no needs-you block follows it. '
    + '`--classic` forces the older heartbeat-based watcher instead (transition-on-change snapshots plus '
    + 'a periodic heartbeat); it applies only to V2 runs. A legacy authored-graph run has nothing to '
    + 'follow: the watcher prints its summary once (goal, status, start and finish, minutes it can show) '
    + 'and exits 0 before polling (`--jsonl` prints it as one object). A run folder with no state.json is '
    + 'legacy only when nothing says a new run is starting there (its kernel.lock, its features.json with '
    + 'programFormat 3, its caller.json, or a live launcher); a run still starting prints one `watching '
    + '<runId> · starting` line and is followed once its kernel writes state.json, and one whose kernel is '
    + 'gone first prints `run <runId> stopped before it started`, the kernel log, and exits 1. The wait for a '
    + 'starting run counts against `--timeout`; without one it lasts at most 10 minutes. Either way, a run '
    + 'still starting then prints `⧖ watch timed out after <s>s · the run is still starting` and a `next:` '
    + 'relaunch line (no `--after`, since no event was read) and exits 0. `--next` and `--until` wait '
    + 'through the start: starting is not an event. `--next` prints no '
    + 'attach line and returns after the first notable event, or immediately at a pause or terminal status '
    + '(event mode only — it cannot combine with `--classic`). '
    + 'Every `--next` exit that leaves the run going prints a `next:` relaunch line carrying `--after` and '
    + '`--since`; pass those two values back on the relaunch so events committed while no watcher was '
    + 'attached are printed instead of skipped and an already-reported stall does not fire again. '
    + '`--heartbeat` is opt-in for event mode; `--classic` keeps the historical 60s heartbeat by '
    + 'default. A running step whose stale score crosses the threshold (quiet with no command running, no '
    + 'file change while commands continue, the same command repeated, wall time over 3x the expected '
    + 'minutes) prints `⚠ <step> looks stale: <reasons>`, then, while it shows no progress (no file change '
    + 'for a step that writes: one that owns files, or a build or chore step; no output for any other), one '
    + 'more line each further window (20 minutes for a writer, 10 otherwise), one level higher even after '
    + 'progress that left it stale (a reading that is no longer stale ends it: a later one starts at warning 1), `⚠ <step> still looks stale (warning <n>) · no file change for <time>: <reasons>`, '
    + 'each a trouble line that wakes the caller again; these lines stop nothing, the caller decides '
    + '(`workflow step restart`). Separately, the dispatcher stops a worker as stalled (one retry on another '
    + 'pool) after BULLSWARM_WORKER_SILENCE_SEC (default 3600) seconds with no output, or, for a build or '
    + 'chore step, after BULLSWARM_WORKER_NO_PROGRESS_SEC (default 3600, 0 turns it off) seconds with no file '
    + 'change, or, for an analyze step, after BULLSWARM_WORKER_NO_NEW_GROUND_SEC (default 3600, 0 turns it off) '
    + 'seconds with no new tool call, reply or edit. `--until outcome` prints only trouble lines (needs you, failed, rejected, '
    + 'scout stopped, planner stopped (saved runs only), paused, stalled, stale, steering, a gate waiting, a loop out of rounds in a run whose saved setting is wait) '
    + 'and the outcome, and exits at the outcome; in a v3 run it also prints one line per loop that finished '
    + '(`✓ loop <id> passed in round 2 of 3`, or blocked), without exiting, so a wake at a gate carries it; '
    + '`--until trouble` also exits at the first trouble line with a `next:` relaunch line. In a program '
    + 'run a failed step prints one needs-you block (what failed, each try, and your options: step rerun, '
    + 'change the step by adding steps with workflow add, take over, step accept; a saved v2 run\'s block '
    + 'keeps the plan revise hint it was written with, and that verb now exits 2); blocked '
    + 'dependents are listed inside the needs-you block as '
    + '"waiting on this" and are not trouble of their own. Distinct from the full-screen tui and the '
    + 'machine-oriented events replay.',
  args: [{ name: '<runId>', desc: 'shortId or runId' }],
  options: [
    { flag: '--until outcome|trouble', desc: 'the standard background watch: print only trouble lines, each v3 loop that finished (its verdict and round, not a wake-up) and the outcome, no attach line; outcome exits at the outcome, trouble also exits at the first needs you, failed, rejected, paused, stalled, stale or steering line (a usage limit or no free pool is a needs-you block), at a gate waiting, a loop out of rounds or a refused continue in a v3 run, or, in a run saved by an earlier version, at a planner or preflight scout stopped on a usage limit; a loop out of rounds wakes only in a run whose saved setting is wait (--out-of-rounds wait, or one saved before the setting existed); blocked dependents are listed inside the needs-you block; cannot combine with --next, --once, --classic or --heartbeat', default: 'off (follow until terminal)' },
    { flag: '--classic', desc: 'force the older heartbeat-based watcher (transition-on-change snapshots plus a periodic heartbeat) instead of event mode; V2 runs only; cannot combine with --next', default: 'off (event mode)' },
    { flag: '--interval <seconds>', desc: 'poll interval while following', default: '2' },
    { flag: '--heartbeat <seconds>', desc: 'print a periodic heartbeat line when nothing has changed; opt-in for V2, must be >= 1', default: 'off in event mode, 60 with --classic' },
    { flag: '--stall-after <seconds>', desc: 'report a running agent as silent after this many seconds without activity; must be >= 1, and below 15 a busy agent can be reported too, because its activity is saved only every 5 to 10 seconds', default: '300' },
    { flag: '--next', desc: 'print no attach line; exit after the first poll that printed a notable event, or immediately at a pause or terminal status', default: 'off (follows until terminal or pause)' },
    { flag: '--after <sequence>', desc: 'start from this durable event sequence instead of the current high-water mark, so events committed since the previous watcher exited are printed; use the value from the previous `next:` line (in --jsonl, the `sequence` field of the last object)', default: 'attach at the current high-water mark' },
    { flag: '--since <iso-timestamp>', desc: 'the previous watcher\'s exit time; a running agent already silent at attach is reported only if its silence crossed --stall-after at or after this time, so no duplicate stall line prints (its recovery still does); use the value from the previous `next:` line', default: 'report every agent silent past --stall-after at attach' },
    { flag: '--timeout <seconds>', desc: 'for a foreground watch whose tool call is killed after a few minutes: exit 0 after this many seconds with no wake, printing `⧖ watch timed out after <s>s · the run is still <status>` and a `next:` relaunch line carrying `--after`, `--since` and `--timeout`, so a wake that lands before the relaunch still prints (in --jsonl, a `timeout` object with the `sequence`); set it below your tool timeout; event mode only, cannot combine with --once or --classic; must be >= 1', default: 'none (follow until a wake or the outcome)' },
    { flag: '--jsonl', desc: 'emit one JSON object per line instead of human text; every object carries the `sequence` it was emitted at, and the `next:` relaunch line is not printed', default: 'off (human text)' },
    { flag: '--once', desc: 'print a single current snapshot and exit immediately instead of following', default: 'off (follows until terminal)' },
    { flag: '--verbose', desc: 'include started, retry, and steering-delivered lines in event mode, and per-agent action detail with --classic', default: 'off (compact)' },
  ],
  safety: [
    'read-only — polls durable state/events on a timer; writes nothing',
    'exits 0 if the run reaches a delivered status (or on --once), 1 if it reaches a non-delivered terminal status or is deleted meanwhile',
    '--next exits 0 while the run continues or when it delivered, 1 when it ended without delivering or the kernel is not running',
    'for a V2 run, a --next exit that leaves the run going ends with `next: bullswarm workflow watch <shortId> --next --after <sequence> --since <iso>`; pause, terminal and interrupted exits keep their own outcome/next lines',
    '--classic --next is rejected with exit 2: --next only applies to event mode',
    '--until trouble exits 0 at a trouble line while the run continues, printing `next: bullswarm workflow watch <shortId> --until trouble --after <sequence> --since <iso>` and, for a stale step, `or restart: bullswarm workflow step restart <shortId> <step>`',
    '--timeout exits 0 when it passes with no wake, printing `next: bullswarm workflow watch <shortId> [--until <mode>|--next] --after <sequence> --since <iso> --timeout <s>`',
    'a legacy authored-graph run prints its summary once and exits 0 before any polling; nothing drives it',
    'a run still starting is waited for while its kernel lives, at most --timeout or else 10 minutes (then exit 0 with a `next:` line); one that stopped before writing state.json exits 1, never as legacy',
  ],
  examples: [
    { cmd: 'bullswarm workflow watch ab12cd --until trouble', note: 'the standard background watch: one per run, silent until something needs you' },
    { cmd: 'bullswarm workflow watch ab12cd --until trouble --timeout 100', note: 'the foreground watch when your tool call is killed at 2 minutes: rerun the `next:` line it prints until a wake' },
    { cmd: 'bullswarm workflow watch ab12cd --next', note: 'print the next notable event and exit; relaunch until outcome reports a pause or a terminal status' },
    { cmd: 'bullswarm workflow watch ab12cd --next --after 42 --since 2026-09-08T10:15:00.000Z', note: 'the relaunch: copy both values from the `next:` line the previous exit printed' },
    { cmd: 'bullswarm workflow watch ab12cd --stall-after 120 --heartbeat 30' },
    { cmd: 'bullswarm workflow watch ab12cd --classic', note: 'the older heartbeat-based watcher instead of event mode' },
  ],
  next: 'bullswarm workflow runs result <runId> --json once it finishes, or bullswarm workflow tui <runId> for the interactive view.',
});

const workflowEventsText = rich({
  usage: 'bullswarm workflow events <runId> [--after <sequence>] [--json]',
  purpose: "Replay one run's durable, ordered event log from a sequence cursor — the "
    + 'machine-oriented alternative to watch/tui.',
  args: [{ name: '<runId>', desc: 'shortId or runId' }],
  options: [
    { flag: '--after <sequence>', desc: 'only return events with a sequence number greater than this cursor', default: '0 (all events)' },
    { flag: '--json', desc: 'accepted for consistency with other commands, but has no effect', default: 'output is always JSON' },
  ],
  safety: ['read-only — writes nothing'],
  examples: [{ cmd: 'bullswarm workflow events ab12cd --after 0' }],
  next: 'increase --after with the last returned sequence number to page through further events, or bullswarm workflow watch <runId> for a human-friendly view.',
});

const workflowSteerText = rich({
  usage: 'bullswarm workflow steer <runId> --message <guidance> [--json]',
  purpose: "Queue free-text guidance for a running v3 run without interrupting the currently active "
    + 'step. The guidance never halts work and no planner reads it: watch prints it at once, and the '
    + 'caller acts on it, for example with workflow add. A run that finishes before anyone acts on it '
    + 'lists it as steering not acted on.',
  args: [{ name: '<runId>', desc: 'shortId or runId' }],
  options: [
    { flag: '--message <guidance>', desc: 'the guidance text; if omitted, all words after <runId> are joined and used instead', default: 'required, in one of the two forms' },
    { flag: '--json', desc: 'machine-readable confirmation', default: 'human-readable confirmation line' },
  ],
  safety: [
    "appends an entry to the run's steering log; the currently active worker or action is unaffected",
    'refuses if the run is already terminal, and refuses a run started by an earlier Bullswarm (v2, legacy) with the view-only sentence and exit 2',
  ],
  examples: [{ cmd: 'bullswarm workflow steer ab12cd --message "Focus only on the auth module"' }],
  next: 'bullswarm workflow watch <runId> to see when the guidance takes effect.',
});

const workflowActionText = rich({
  usage: 'bullswarm workflow action <command> ...',
  purpose: 'Inspect one dispatched action and every attempt made at it.',
  argsTitle: 'Commands',
  args: [{ name: 'show <runId> <actionId>', desc: "print the action record, its attempts, output, and related events" }],
  options: [],
  safety: ['read-only'],
  examples: [{ cmd: 'bullswarm workflow action show ab12cd act-3' }],
  next: 'bullswarm workflow action show <runId> <actionId> for the full detail.',
});

const workflowActionShowText = rich({
  usage: 'bullswarm workflow action show <runId> <actionId> [--json]',
  purpose: "Print one action's full record — its ledger entry, every dispatch attempt, its "
    + 'saved output, and the events tied to it.',
  args: [
    { name: '<runId>', desc: 'shortId or runId' },
    { name: '<actionId>', desc: "action id from the run's action ledger (see workflow runs show or tui)" },
  ],
  options: [{ flag: '--json', desc: 'accepted for consistency with other commands, but has no effect', default: 'output is always JSON' }],
  safety: ['read-only'],
  examples: [{ cmd: 'bullswarm workflow action show ab12cd act-3' }],
  next: 'bullswarm workflow watch <runId> or bullswarm workflow tui <runId> to see actions in context.',
});

const workflowTaskText = rich({
  usage: 'bullswarm workflow task <command> ...',
  purpose: 'Inspect one standalone bullswarm run task through the dashboard Step model.',
  argsTitle: 'Commands',
  args: [{ name: 'show <taskId>', desc: 'print the task record and its read-only Step model' }],
  options: [],
  safety: ['read-only — reads the single-task ledger and persisted task artifacts'],
  examples: [{ cmd: 'bullswarm workflow task show f1e2d3c4 --json' }],
  next: 'bullswarm workflow task show <taskId> --json for the compact versioned Step document.',
});

const workflowTaskShowText = rich({
  usage: 'bullswarm workflow task show <taskId> [--json]',
  purpose: 'Print a standalone task using compact Step schema v2, including its task text, event-stream turns, result, and recorded cost.',
  args: [{ name: '<taskId>', desc: 'full assignment id or an unambiguous id suffix (the pane shows its last 8 characters)' }],
  options: [{ flag: '--json', desc: 'accepted for consistency; output is always JSON', default: 'output is always JSON' }],
  safety: ['read-only — follows task artifacts only through the selected Bullswarm home runs directory'],
  examples: [{ cmd: 'bullswarm workflow task show f1e2d3c4 --json' }],
  next: 'bullswarm assignments --json to list tasks still in flight.',
});

const workflowStepText = rich({
  usage: 'bullswarm workflow step <command> ...',
  purpose: 'Act on one step of a workflow: restart a running step, run a failed or finished step again, '
    + 'accept a failed step by your choice, or withdraw a step that is not running and has not finished. These are the caller\'s answers: nothing '
    + 'restarts, reruns, accepts, or withdraws a step on its own.',
  argsTitle: 'Commands',
  args: [
    { name: 'restart <runId> <step>', desc: 'stop the running step and run it again with its handoff' },
    { name: 'rerun <runId> <step>', desc: 'run a failed or finished step again with its last attempt\'s handoff; --avoid keeps it off pools and stays in the step\'s route' },
    { name: 'accept <runId> <step>', desc: 'accept a failed step, or a check\'s failing requirements, by your choice (--reason); dependents run; recorded as evidence "choice", never proof' },
    { name: 'cancel <runId> <step>', desc: 'withdraw a step of a v3 run that is not running and has not finished; it never runs and does not count toward the result' },
  ],
  options: [],
  safety: [
    'restart stops a running agent; rerun, accept and cancel are plan revisions (recorded in the run, applied by its kernel or directly); see each one\'s --help',
  ],
  examples: [
    { cmd: 'bullswarm workflow step restart ab12cd write-report' },
    { cmd: 'bullswarm workflow step rerun ab12cd write-report --avoid pool-a' },
    { cmd: 'bullswarm workflow step accept ab12cd write-report --reason "the flaky check is known upstream"' },
    { cmd: 'bullswarm workflow step cancel ab12cd check-f2' },
  ],
  next: 'bullswarm workflow step restart <runId> <step> after a watch line says the step looks stale; step rerun or step accept after a needs-you block.',
});

const workflowStepCancelText = rich({
  usage: 'bullswarm workflow step cancel <runId> <step> [--with-dependents] [--wait <seconds>] [--json]',
  purpose: 'Withdraw a step that is not running and has not finished (pending, ready or blocked) from a v3 run, for example one '
    + 'you added with workflow add and no longer need. It never runs, its status becomes removed, it does '
    + 'not count toward the result, and its history (earlier attempts included) stays. It is a plan revision (source step-cancel): the '
    + 'running kernel applies it, or it is applied directly and the kernel relaunched. Withdrawing the last '
    + 'unfinished step lets the run finish.',
  args: [
    { name: '<runId>', desc: 'shortId or runId of a v3 run that has not finished' },
    { name: '<step>', desc: 'the step (action id) to withdraw' },
  ],
  options: [
    { flag: '--with-dependents', desc: 'also withdraw every step that depends on it, directly or through others, in the same revision', default: 'refuse when anything depends on it' },
    { flag: '--wait <seconds>', desc: 'how long to wait for a running kernel to apply the revision before reporting it queued', default: '120' },
    { flag: '--json', desc: 'print {action: "workflow-step-cancel", status, runId, shortId, step, withdrawn, dependents, programRevision, next}', default: 'human text' },
  ],
  safety: [
    'refused (exit 1, nothing written) on a step that is running (use step restart, or workflow cancel for the whole run), on a step that has already run, and on a finished run',
    'refused on a step in a loop, a loop\'s until step, an area reviewer, and a step a gate\'s when reads: a gate or loop never changes',
    'refused when steps, gates or loops depend on it, naming each; with --with-dependents the dependent steps go too, but never a gate, a loop, or a step that is running or has finished; a remaining step\'s dependsOn is never edited',
    'checked again when the kernel applies it: a step that started in between is not withdrawn and the run is unchanged',
    'refused when it would leave the run with no step: bullswarm workflow cancel <runId> stops the whole run',
    'a withdrawn id is never used again: workflow add refuses it',
  ],
  examples: [
    { cmd: 'bullswarm workflow step cancel ab12cd check-f2' },
    { cmd: 'bullswarm workflow step cancel ab12cd check-f2 --with-dependents --json' },
  ],
  next: 'bullswarm workflow watch <runId> --until trouble to follow the run.',
});

const workflowStepRestartText = rich({
  usage: 'bullswarm workflow step restart <runId> <step> [--pool <pool>] [--wait <seconds>] [--json]',
  purpose: "Stop one running step's attempt and put the step back in the queue. Its next attempt "
    + 'carries the stopped attempt\'s handoff block (pool, time, files changed, diff stat, output and '
    + 'last words) exactly like a mechanical retry, on --pool when given. This is the caller\'s answer to '
    + 'a `looks stale` watch line: nothing ever restarts a step on its own.',
  args: [
    { name: '<runId>', desc: 'shortId or runId of a running workflow' },
    { name: '<step>', desc: 'the running step (action id)' },
  ],
  options: [
    { flag: '--pool <pool>', desc: 'run the next attempt on this configured pool only; it fails with no eligible pool rather than move elsewhere. A pool the step\'s route does not allow exits 2 and names the pools it allows', default: 'normal routing' },
    { flag: '--wait <seconds>', desc: 'how long to wait for the kernel to stop the attempt and requeue the step', default: '60' },
    { flag: '--json', desc: 'machine-readable result', default: 'human text' },
  ],
  safety: [
    'stops the running agent process of that step only; the rest of the run carries on',
    'writes one intent next to the run (restart-<step>.json); the live kernel applies it within about a second and removes it when the next attempt starts',
    'exits 1 when the run is finished, the step is not running, or its kernel is not running (resume restarts interrupted steps with their handoff)',
    'in a shared workspace the stopped attempt\'s edits stay; in an isolated one its workspace is retained for review and the next attempt starts fresh with the handoff',
  ],
  examples: [
    { cmd: 'bullswarm workflow step restart ab12cd write-report', note: 'same routing, with the handoff' },
    { cmd: 'bullswarm workflow step restart ab12cd write-report --pool codex', note: 'move it to another pool' },
  ],
  next: 'bullswarm workflow watch <runId> --until trouble to follow the restarted step.',
});

const workflowStepRerunText = rich({
  usage: 'bullswarm workflow step rerun <runId> <step> [--avoid <pool>]... [--wait <seconds>] [--json]',
  purpose: 'Run a failed, cancelled, interrupted, or finished step of a program run again (also a waiting step, '
    + 'which only a run saved by an earlier version can have). Its next '
    + 'attempt carries the last failed attempt\'s handoff block (what it did, its failure, its evidence), and '
    + 'its automatic retry is available again. --avoid adds pools to the step\'s route (route.pools.avoid), '
    + 'so this attempt, its automatic retry, and later reruns stay off them. On a step that has not run yet, '
    + '--avoid only changes its route. It is a plan revision (source step-rerun): the running kernel applies '
    + 'it, or it is applied directly and the kernel relaunched.',
  args: [
    { name: '<runId>', desc: 'shortId or runId of a program-mode run' },
    { name: '<step>', desc: 'the step (action id) to run again' },
  ],
  options: [
    { flag: '--avoid <pool>', desc: 'keep the step off this configured pool (a pool label resolves to its id); repeat it or give a comma list', default: 'no change to the route' },
    { flag: '--wait <seconds>', desc: 'how long to wait for a running kernel to apply the revision before reporting it queued', default: '120' },
    { flag: '--json', desc: 'print {action: "step-rerun", status, avoid, handoffFrom, programRevision, changes, appliedBy, relaunch, next}', default: 'human text' },
  ],
  safety: [
    'writes a plan revision into the run and one restart intent (restart-<step>.json) carrying the handoff; a rejected revision leaves the run unchanged and removes the intent',
    'refused on a running step (use step restart), on a blocked step (act on the failed dependency first), and on a step that has not run yet unless --avoid is given',
    'refused (exit 1, nothing written) when the run\'s goal cwd no longer exists: its kernel could not start there',
    'exit 2 when a pool is unknown, when avoiding it leaves the step\'s route.pools.use empty, or when no configured pool could run the step after avoiding it',
    'the step\'s route is checked against the configured pools on every rerun, with or without --avoid: a pool or provider that is not configured, or a route no pool can run, is rejected with exit 2 and nothing is written',
    'dispatches the step again (and anything that depends on it) on the run\'s kernel',
  ],
  examples: [
    { cmd: 'bullswarm workflow step rerun ab12cd write-report', note: 'same routing, with the last attempt\'s handoff' },
    { cmd: 'bullswarm workflow step rerun ab12cd write-report --avoid pool-a', note: 'the needs-you "rerun elsewhere" option' },
    { cmd: 'bullswarm workflow step rerun ab12cd write-report --avoid pool-a,pool-b --json' },
  ],
  next: 'bullswarm workflow watch <runId> --until trouble to follow the step.',
});

const workflowStepAcceptText = rich({
  usage: 'bullswarm workflow step accept <runId> <step> --reason "<why>" [--requirement <id>]... [--wait <seconds>] [--json]',
  purpose: 'Accept a failed step of a program run by your choice: it becomes succeeded with evidence '
    + '"choice", its output is the accepted attempt\'s output, and the steps blocked behind it run. On a '
    + 'check step (or a kernel verify-round step) whose requirements are failing, it accepts those '
    + 'requirements instead (all of them, or the ones named with --requirement): the review loop and the '
    + 'result\'s callerDecision stop asking about them, and they stay not verified. A choice is recorded as a '
    + 'choice, never as proof. It is a plan revision (source step-accept); rerunning the step undoes it.',
  args: [
    { name: '<runId>', desc: 'shortId or runId of a program-mode run' },
    { name: '<step>', desc: 'the failed step, or the check step whose failing requirements you accept' },
  ],
  options: [
    { flag: '--reason <text>', desc: 'why you accept it, one line of at most 500 characters; recorded as the evidence', default: 'required' },
    { flag: '--requirement <id>', desc: 'accept only this failing requirement of a check step; repeat it for several', default: 'every failing requirement the step checks' },
    { flag: '--wait <seconds>', desc: 'how long to wait for a running kernel to apply the revision before reporting it queued', default: '120' },
    { flag: '--json', desc: 'print {action: "step-accept", status, reason, requirements, programRevision, changes, appliedBy, relaunch, next}', default: 'human text' },
  ],
  safety: [
    'writes a plan revision into the run; the durable result shows the step as accepted by choice, never as proven or verified',
    'refused on a step that is running, waiting, pending, blocked, cancelled, or interrupted, on a succeeded step with nothing failing, and on a writer of an isolated run whose work was never merged back',
    'refused (exit 1, nothing written) when the run\'s goal cwd no longer exists: its kernel could not start there',
    'undo: bullswarm workflow step rerun <runId> <step>',
  ],
  examples: [
    { cmd: 'bullswarm workflow step accept ab12cd write-report --reason "the flaky upstream test is tracked separately"', note: 'the needs-you "accept anyway" option' },
    { cmd: 'bullswarm workflow step accept ab12cd check-report --requirement requirement-2 --reason "out of scope for this release"' },
  ],
  next: 'bullswarm workflow watch <runId> --until trouble to follow the dependents that now run.',
});

const workflowContinueText = rich({
  usage: 'bullswarm workflow continue <runId> <gate-or-loop> [--rounds <n>] [--wait <seconds>] [--json]',
  purpose: 'Move a v3 run past a gate or loop that waits for you. A gate waits once its dependencies '
    + 'succeeded (or passes by itself when its `when` condition does not hold); continue passes it and '
    + 'the steps behind it run. A loop waits when its rounds ran out and its `until` condition still does '
    + 'not hold in a run whose saved setting is wait (--out-of-rounds wait, or one saved before the setting '
    + 'existed; the default ends it by itself); continue --rounds <n> '
    + 'gives it n more rounds, and continue without --rounds passes it as it stands. In a dry loop the fix runs '
    + 'only when there is something to fix (a new in-scope finding, '
    + 'or a known one a review reports still open): with the fix after the review ([review, fix]) each '
    + 'extra round starts with the review and the fix runs when that review finds some; with the fix '
    + 'before it ([fix, review]) the extra round starts with the fix when the round before found some. A run where only waiting gates or loops are left parks as waiting: goal, watch and runs '
    + 'print this command for each one. With a live kernel the request is applied at its next check; with '
    + 'none, it is applied here, the run goes back to running, and its kernel is relaunched in the background.',
  args: [
    { name: '<runId>', desc: 'shortId or runId of a v3 program run' },
    { name: '<gate-or-loop>', desc: 'the id of a waiting gate, or of a loop out of rounds' },
  ],
  options: [
    { flag: '--rounds <n>', desc: 'for a loop out of rounds: run it n more rounds (1 to 5)', default: 'none: the steps behind the loop run, and it is recorded as continued, condition not met (a loop waits for this only in a run whose saved setting is wait: --out-of-rounds wait, or a run saved before the setting)' },
    { flag: '--wait <seconds>', desc: 'how long to wait for a running kernel to apply the request before reporting it queued', default: '120' },
    { flag: '--json', desc: 'print {action: "workflow-continue", status, node, rounds, appliedBy, relaunch}', default: 'human text' },
  ],
  safety: [
    'writes a continue request next to the run; refused (exit 1, nothing written) for a gate or loop that is not waiting or a run whose goal cwd no longer exists, and (exit 2) for --rounds on a gate',
    'relaunches the run\'s kernel when none is running; the steps behind the gate or the next rounds dispatch real coding-agent CLI processes',
  ],
  examples: [
    { cmd: 'bullswarm workflow continue ab12cd approve', note: 'pass the gate approve' },
    { cmd: 'bullswarm workflow continue ab12cd polish --rounds 2', note: 'two more rounds of the loop polish' },
  ],
  next: 'bullswarm workflow watch <runId> --until trouble to follow what runs next.',
});

const workflowAddText = rich({
  usage: 'bullswarm workflow add <runId> (--steps <file.json> | --from-answer <step>) [--summary <text>] [--wait <seconds>] [--json]',
  purpose: 'Append to a v3 run. The fragment is a JSON object {steps, gates?, loops?} written like the same '
    + 'lists of a v3 program; its items may name the run\'s existing steps, gates and loops in dependsOn, '
    + 'route.independentOf and blindTo (a step named there has to run before it, so depend on it too). '
    + 'Nothing the run has changes: an id the run already has, a new loop around an existing step, or any '
    + 'change to an existing step is refused, except blocks: {"<new step id>": ["<existing step id>", ...]} '
    + 'makes existing steps that have not started (and are in no loop) also wait for a step the fragment '
    + 'adds, for example a fix in front of a report; then step accept the failed step. A running run takes the addition at its next check; a parked '
    + 'or finished run takes it here, reopens, and its kernel is relaunched. --from-answer reads a step\'s '
    + 'current checked answer as the fragment (preview it with workflow wait first). Built-in defaults '
    + 'apply to the added steps (lane analyze, retry 1): set lane, effort and retry on each step.',
  args: [
    { name: '<runId>', desc: 'shortId or runId of a v3 program run' },
  ],
  options: [
    { flag: '--steps <file.json>', desc: 'the fragment to append' },
    { flag: '--from-answer <step>', desc: 'append the fragment that step\'s checked answer holds' },
    { flag: '--summary <text>', desc: 'the revision summary', default: '"add <ids>"' },
    { flag: '--wait <seconds>', desc: 'how long to wait for a running kernel to apply the addition before reporting it queued', default: '120' },
    { flag: '--json', desc: 'print {action: "workflow-add", status, steps, control, programRevision, appliedBy, relaunch, next}, plus waits [{step, waitsFor}] when blocks was used', default: 'human text' },
  ],
  safety: [
    'append-only: refused (exit 2, run unchanged) when the fragment is invalid or would change an existing step, gate or loop; a run an earlier Bullswarm started is refused (exit 1) as view-only',
    'relaunches the run\'s kernel when none is running; the added steps dispatch real coding-agent CLI processes',
  ],
  examples: [
    { cmd: 'bullswarm workflow add ab12cd --steps checks.json', note: 'append the steps in checks.json' },
    { cmd: 'bullswarm workflow add ab12cd --from-answer plan', note: 'append the steps the plan step answered with' },
  ],
  next: 'bullswarm workflow wait <runId> <ids> to get the added steps\' facts and answers.',
});

const workflowWaitText = rich({
  usage: 'bullswarm workflow wait <runId> <id...> [--timeout <seconds>] [--json]',
  purpose: 'Block until every named step, gate or loop of a v3 run is settled: a step succeeded, failed, was '
    + 'blocked or cancelled; a gate or loop passed, is waiting for you, or was blocked. Then print each one\'s '
    + 'status and facts (pool, model, duration, evidence, deliverable, output file) and its checked answer. '
    + 'Returns early when the run stops short of an id (it finished, parked, paused, or its kernel is not '
    + 'running); when it parked, each gate or loop it waits on is printed with its continue command. '
    + 'A review with areas is named by its own id: the wait covers each of its area reviewers, and a dry '
    + 'loop\'s line adds its findings so far. '
    + 'Reads state.json by polling; changes nothing.',
  args: [
    { name: '<runId>', desc: 'shortId or runId of a v3 program run' },
    { name: '<id...>', desc: 'step, gate or loop ids of the run' },
  ],
  options: [
    { flag: '--timeout <seconds>', desc: 'stop waiting after this long', default: 'no limit' },
    { flag: '--json', desc: 'print {action: "workflow-wait", status: settled|stopped|deleted|timeout, run, nodes: [{id, type, status, pool, model, durationSec, evidence, deliverable, answer, ...}], waitingFor?: [{id, type, status, next, ...}] when the run parked}', default: 'human text' },
  ],
  safety: [
    'exit 0 when no named id failed or was blocked (each succeeded, passed, or waits for you); 1 when one failed, was blocked or cancelled, or the run stopped short of one or was deleted; 2 on a timeout or an id the run does not have',
    'read-only',
  ],
  examples: [
    { cmd: 'bullswarm workflow wait ab12cd find', note: 'the facts and answer of step find' },
    { cmd: 'bullswarm workflow wait ab12cd check-a check-b --timeout 1800 --json' },
  ],
  next: 'bullswarm workflow add <runId> --steps <file.json> to act on an answer, or bullswarm workflow continue <runId> <gate> to pass a waiting gate.',
});

// --- workflow runs ----------------------------------------------------------

const workflowRunsListOptions = [
  { flag: '--all', desc: 'include both ongoing and historical runs', default: 'ongoing only' },
  { flag: '--historical', desc: 'only historical (finished) runs', default: 'ongoing only' },
  { flag: '--name <goal>', desc: 'filter by exact goal text (a legacy row matches on its recorded workflow name)', default: 'no filter' },
  { flag: '--since <time>', desc: 'lower bound on start time (inclusive); aliases --from, --started-after', default: 'no lower bound' },
  { flag: '--until <time>', desc: 'upper bound on start time (exclusive); aliases --to, --started-before', default: 'no upper bound' },
  { flag: '--limit <n>', desc: 'cap the number of results; must be a positive integer, and anything else exits 2', default: 'no cap' },
  { flag: '--json', desc: 'machine-readable output', default: 'human-readable one-line-per-run summary' },
  { flag: '--max-age <seconds>', desc: 'with --json and no filter (the ongoing list): answer from the shared cache (<home>/cache/runs.json) when it is at most this old, without loading the rest of the CLI; when it is older one caller takes the lock and rebuilds while the others answer with the last good list. The reply adds cache {source: cache | built | stale, savedAt, file}. Every unfiltered runs --json refreshes the cache. This is what the Claude mod asks on its timer', default: 'off (every call reads the run directories)' },
];

const runsTimeFilterNote = 'Time filters compare each run\'s initiation timestamp and accept ISO '
  + 'timestamps, local dates (YYYY-MM-DD), today/yesterday/tomorrow/now, or relative durations '
  + 'such as 30m, 24h, 7d, 2w.';
const legacyRunNote = 'Legacy authored-graph runs are listed as read-only rows marked `legacy`; every '
  + 'driving command prints `legacy authored-graph run <shortId>: its executor was removed in 0.27.0; '
  + 'files remain under <dir>` and exits 2. A run whose kernel has not written state.json yet is no '
  + 'legacy row: it is listed as `starting` (`interrupted` once its kernel is gone), show prints '
  + '`run <id> is starting: ...` and exits 0, result has no result yet and exits 1, a run that stopped '
  + 'before it started also prints the kernel log, and driving commands and cancel print that line and exit 2.';

const workflowRunsText = rich({
  usage: 'bullswarm workflow runs [list] [--all|--historical] [--name <goal>] [--since <time>] [--until <time>] [--limit <n>] [--json] [--max-age <seconds>]',
  purpose: 'Search ongoing and historical workflow run instances, including read-only legacy '
    + `rows, or drill into one with show/result/delete. ${legacyRunNote} ${runsTimeFilterNote}`,
  argsTitle: 'Commands',
  args: [
    { name: 'list', desc: 'search/list runs (default when no subcommand is given)' },
    { name: 'show <shortId|runId>', desc: "dump one run's state and report" },
    { name: 'result <shortId|runId>', desc: 'print the stable caller-facing delivery/verification/usage envelope' },
    { name: 'delete <shortId|runId>', desc: "remove a run's directory" },
  ],
  options: workflowRunsListOptions,
  safety: ['read-only (list/show/result); delete is irreversible — see workflow runs delete --help'],
  examples: [{ cmd: 'bullswarm workflow runs --all --since 7d' }],
  next: 'bullswarm workflow runs show <shortId> to inspect one, or bullswarm workflow runs result <shortId> --json once it is done.',
});

const workflowRunsListText = rich({
  usage: 'bullswarm workflow runs list [--all|--historical] [--name <goal>] [--since <time>] [--until <time>] [--limit <n>] [--json] [--max-age <seconds>]',
  purpose: 'Search ongoing and/or historical workflow runs, including read-only legacy rows, by '
    + `name and initiation-time window. ${legacyRunNote} Explicit form of the runs default. ${runsTimeFilterNote}`,
  args: [],
  options: workflowRunsListOptions,
  safety: ['read-only'],
  examples: [{ cmd: 'bullswarm workflow runs list --historical --limit 20' }],
  next: 'bullswarm workflow runs show <shortId> to inspect one result.',
});

const workflowRunsShowText = rich({
  usage: 'bullswarm workflow runs show <shortId|runId> [--json]',
  purpose: "Show one run's durable state and status summary. V2 reports the goal, requirements, "
    + `and generic actions; a legacy row reports its read-only status. ${legacyRunNote}`,
  args: [{ name: '<shortId|runId>', desc: 'run identifier' }],
  options: [{ flag: '--json', desc: 'print the full state/report as JSON', default: 'human-readable summary lines' }],
  safety: ['read-only'],
  examples: [{ cmd: 'bullswarm workflow runs show ab12cd' }],
  next: 'bullswarm workflow runs result ab12cd --json for the stable delivery/verification envelope.',
});

const workflowRunsResultText = rich({
  usage: 'bullswarm workflow runs result <shortId|runId> [--json] [--summary]',
  purpose: 'Print the stable caller envelope. V2 returns the kernel-computed goal, requirement '
    + `ledger, action outcomes, and unresolved gaps; a legacy row remains read-only. ${legacyRunNote} `
    + 'This is the intended integration point for scripts and agents. Use --summary for the compact status-loop envelope; read the full envelope on failed or partial runs and before judging evidence.',
  args: [{ name: '<shortId|runId>', desc: 'run identifier' }],
  options: [
    { flag: '--json', desc: 'print the full versioned result document as JSON', default: 'human-readable result summary' },
    { flag: '--summary', desc: 'print the compact JSON status-loop envelope; implies --json', default: 'full result envelope' },
  ],
  safety: ['read-only'],
  examples: [
    { cmd: 'bullswarm workflow runs result ab12cd --json' },
    { cmd: 'bullswarm workflow runs result ab12cd --json --summary', note: 'compact status-loop result; read the full envelope for failed/partial runs or before judging evidence' },
  ],
  next: 'bullswarm workflow runs delete ab12cd --yes once you no longer need the run directory.',
});

const workflowRunsDeleteText = rich({
  usage: 'bullswarm workflow runs delete <shortId|runId> --yes [--force] [--json]',
  purpose: "Permanently remove one run's directory (state, report, events, logs) and its goals/<runId> folder (goal text, result copy). Its counts in the history and the decision log stay.",
  args: [{ name: '<shortId|runId>', desc: 'run identifier' }],
  options: [
    { flag: '--yes', desc: 'required — approves the deletion', default: 'none; the command refuses without it' },
    { flag: '--force', desc: 'also delete an ongoing run', default: 'refuses to delete an ongoing run' },
    { flag: '--json', desc: 'machine-readable confirmation', default: 'human confirmation line' },
  ],
  safety: ['irreversible — recursively deletes ~/.bullswarm/workflows/<runId>/ and ~/.bullswarm/goals/<runId>/ from disk (a goals path that is a link or lies outside goals/ is left alone); refuses on an ongoing run unless --force is also given', 'inside a worker it exits 2 for a run that worker did not start, also with --force'],
  examples: [{ cmd: 'bullswarm workflow runs delete ab12cd --yes' }],
  next: 'bullswarm workflow runs --historical to confirm it is gone.',
});

// --- HELP tree ----------------------------------------------------------------

// --- provider -----------------------------------------------------------------

const providerText = rich({
  usage: 'bullswarm provider <list|enable|disable|validate|scaffold|probe> [options]',
  purpose: 'Manage providers, the plugins that define pools. A provider is a directory with a connector.json '
    + 'and/or a provider.mjs: first-class ones ship in src/providers/, contrib ones in providers/contrib/ and load '
    + 'only once enabled, local ones live in ~/.bullswarm/providers/. Bare `bullswarm provider` runs list.',
  argsTitle: 'Commands',
  args: [
    { name: 'list', desc: 'every provider with its tier, loading state, pools, skipped pools, and load error' },
    { name: 'enable', desc: 'load a contrib provider (writes ~/.bullswarm/providers.json)' },
    { name: 'disable', desc: 'stop loading a contrib provider' },
    { name: 'validate', desc: 'check a provider directory against the contract and the pool schema' },
    { name: 'scaffold', desc: 'write a commented provider directory to start from' },
    { name: 'probe', desc: 'spawn one pool with a one-word task and read its usage once' },
  ],
  options: [
    { flag: '--json', desc: 'machine-readable output where the subcommand supports it' },
  ],
  safety: [
    'enable and disable write only ~/.bullswarm/providers.json (or $BULLSWARM_HOME), never state.json',
    'loading is not routing: whether a loaded pool gets work stays bullswarm strategy set-provider <pool> on|off --yes',
    'probe spawns a real agent CLI once and reads its usage meter once',
  ],
  examples: [
    { cmd: 'bullswarm provider list', note: 'see what loaded and what failed' },
    { cmd: 'bullswarm provider scaffold relay && bullswarm provider validate relay && bullswarm provider probe relay', note: 'author a local provider' },
  ],
  next: 'bullswarm provider <command> --help for its arguments and options.',
});
const providerListText = rich({
  usage: 'bullswarm provider list [--json]',
  purpose: 'Show every provider, first-class, contrib, and local, with its tier, whether it is loaded, the pools it '
    + 'returned, the pools the loader skipped (name outside its prefix, or already defined), its load error, and '
    + 'whether it exports readUsage.',
  args: [],
  options: [{ flag: '--json', desc: 'print the report as JSON', default: 'human table' }],
  safety: ['read-only; loads every provider module and calls connectors() for the loaded ones'],
  examples: [{ cmd: 'bullswarm provider list --json' }],
  next: 'bullswarm provider enable <name> for a contrib provider, or bullswarm provider validate <name> for one that failed.',
});
const providerEnableText = rich({
  usage: 'bullswarm provider enable <name>',
  purpose: 'Load a contrib provider: add its directory name to ~/.bullswarm/providers.json. Its pools appear on the '
    + 'next bullswarm start.',
  args: [{ name: '<name>', desc: 'a directory name under providers/contrib/' }],
  options: [],
  safety: [
    'writes ~/.bullswarm/providers.json (or $BULLSWARM_HOME) only; state.json is never touched',
    'refuses a name with no contrib directory, and a name a local provider already claims',
    'enabling loads the pools; routing them stays bullswarm strategy set-provider <pool> on|off --yes',
  ],
  examples: [{ cmd: 'bullswarm provider enable command-code' }],
  next: 'bullswarm provider list to confirm its pools loaded.',
});
const providerDisableText = rich({
  usage: 'bullswarm provider disable <name>',
  purpose: 'Stop loading a contrib provider: remove its name from ~/.bullswarm/providers.json.',
  args: [{ name: '<name>', desc: 'a contrib provider name listed in providers.json' }],
  options: [],
  safety: ['writes ~/.bullswarm/providers.json (or $BULLSWARM_HOME) only; a name that is not listed writes nothing'],
  examples: [{ cmd: 'bullswarm provider disable command-code' }],
  next: 'bullswarm provider list to confirm.',
});
const providerValidateText = rich({
  usage: 'bullswarm provider validate <dir|name> [--json]',
  purpose: 'Import a provider directory, check name and the export types, call connectors() with the real shipped '
    + 'templates, and check the prefix rule and every returned pool against src/providers/_schema.json (required '
    + 'fields and allowed values), reporting per pool.',
  args: [{ name: '<dir|name>', desc: 'a provider directory path, or a provider name looked up in the local, contrib, then first-class directories' }],
  options: [{ flag: '--json', desc: 'print the report as JSON', default: 'human report' }],
  safety: ['runs the provider\'s module and its connectors(); never spawns the CLI or reads usage', 'exits 2 on any failure; warnings alone exit 0'],
  examples: [{ cmd: 'bullswarm provider validate ~/.bullswarm/providers/relay' }],
  next: 'bullswarm provider probe <pool> to run it for real.',
});
const providerScaffoldText = rich({
  usage: 'bullswarm provider scaffold <name> [--from <template>] [--dir <path>]',
  purpose: 'Write a commented provider directory: a provider.mjs skeleton showing every export and, with --from, a '
    + 'connector.json copied from that shipped template and renamed. The result passes validate unchanged.',
  args: [{ name: '<name>', desc: 'provider name: lowercase letters, digits, and dashes' }],
  options: [
    { flag: '--from <template>', desc: 'copy this shipped provider\'s connector.json (a reader meter is set to none until you export readUsage)', default: 'no connector.json; the pool is written inline' },
    { flag: '--dir <path>', desc: 'the provider directory to create', default: '~/.bullswarm/providers/<name>/' },
  ],
  safety: ['writes only inside the target directory, and refuses one that already exists and is not empty'],
  examples: [{ cmd: 'bullswarm provider scaffold relay --from opencode', note: 'a reseller that runs through opencode' }],
  next: 'bullswarm provider validate <name>, then bullswarm provider probe <name>.',
});
const providerProbeText = rich({
  usage: 'bullswarm provider probe <pool> [--json] [--timeout <sec>]',
  purpose: 'Spawn one pool\'s CLI directly with the task "Reply with the single word PONG and nothing else" through '
    + 'the dispatcher\'s own runner, then, when its provider exports readUsage, read usage once with the pool\'s '
    + 'declared subscription. Prints the argv, the extracted output, the elapsed time, and the snapshot or error. '
    + 'This is the acceptance step for a provider.',
  args: [{ name: '<pool>', desc: 'a pool name; contrib providers are probed even when not enabled' }],
  options: [
    { flag: '--json', desc: 'print the result as JSON', default: 'human report' },
    { flag: '--timeout <sec>', desc: 'kill the CLI after this many seconds', default: '300' },
  ],
  safety: [
    'spawns the real CLI once in a throwaway directory, with no routing, quota gate, or assignment ledger, and ignores BULLSWARM_DEPTH',
    'values from the pool\'s env are redacted from everything printed',
    'exits 1 when the reply does not contain PONG or readUsage threw',
  ],
  examples: [{ cmd: 'bullswarm provider probe relay:b --json' }],
  next: 'bullswarm provider enable <name> for a contrib provider, then bullswarm strategy set-provider <pool> on --yes.',
});

const HELP = {
  _text: top,
  setup: { _text: setupText },
  integrate: {
    _text: integrateText,
    status: { _text: integrateStatusText },
    install: { _text: integrateInstallText },
    remove: { _text: integrateRemoveText },
    'retire-legacy': { _text: integrateRetireLegacyText },
  },
  run: { _text: runText },
  health: { _text: healthText },
  pools: { _text: poolsText, label: { _text: poolsLabelText }, hide: { _text: poolsHideText } },
  place: { _text: placeText },
  assignments: { _text: assignmentsText },
  caps: {
    _text: capsText,
    show: { _text: capsShowText },
    set: { _text: capsSetText },
    'set-pool': { _text: capsSetPoolText },
    'set-default': { _text: capsSetDefaultText },
    clear: { _text: capsClearText },
  },
  doctor: { _text: doctorText },
  home: {
    _text: homeText,
    snapshot: { _text: homeSnapshotText },
    prune: { _text: homePruneText },
    status: { _text: homeStatusText },
  },
  version: { _text: versionText },
  update: { _text: updateText },
  strategy: {
    _text: strategyText,
    tui: { _text: strategyTuiText },
    inventory: { _text: strategyInventoryText },
    routes: { _text: strategyRoutesText },
    'set-provider': { _text: strategySetProviderText },
    hold: { _text: strategyHoldText },
    unhold: { _text: strategyUnholdText },
    'set-reserve': { _text: strategySetReserveText },
    'set-lanes': { _text: strategySetLanesText },
    'recheck-not-produced': { _text: strategyRecheckNotProducedText },
    'set-model': { _text: strategySetModelText },
    'reset-tier': { _text: strategyResetTierText },
    'release-pool': { _text: strategyReleasePoolText },
    'set-reasoning': { _text: strategySetReasoningText },
    rungs: { _text: strategyRungsText },
    'set-rung': { _text: strategySetRungText },
    'reset-reasoning': { _text: strategyResetReasoningText },
    configure: { _text: strategyConfigureText },
    refresh: { _text: strategyRefreshText },
    recommend: { _text: strategyRecommendText },
    apply: { _text: strategyApplyText },
    show: { _text: strategyShowText },
    assign: { _text: strategyAssignText },
    'clear-assignment': { _text: strategyClearAssignmentText },
    'exclude-model': { _text: strategyExcludeModelText },
    'include-model': { _text: strategyIncludeModelText },
    'set-subscription': { _text: strategySetSubscriptionText },
    'set-free': { _text: strategySetFreeText },
    auto: {
      _text: strategyAutoText,
      status: { _text: strategyAutoStatusText },
      off: { _text: strategyAutoOffText },
    },
  },
  provider: {
    _text: providerText,
    list: { _text: providerListText },
    enable: { _text: providerEnableText },
    disable: { _text: providerDisableText },
    validate: { _text: providerValidateText },
    scaffold: { _text: providerScaffoldText },
    probe: { _text: providerProbeText },
  },
  workflow: {
    _text: workflowText,
    goal: { _text: workflowGoalText },
    plan: {
      _text: workflowPlanText,
      contract: { _text: workflowPlanContractText },
      validate: { _text: workflowPlanValidateText },
      show: { _text: workflowPlanShowText },
      submit: { _text: workflowPlanSubmitText },
      export: { _text: workflowPlanExportText },
      revise: { _text: workflowPlanReviseText },
    },
    pause: { _text: workflowPauseText },
    reindex: { _text: workflowReindexText },
    reprice: { _text: workflowRepriceText },
    capabilities: { _text: workflowCapabilitiesText },
    tui: { _text: workflowTuiText },
    watch: { _text: workflowWatchText },
    events: { _text: workflowEventsText },
    steer: { _text: workflowSteerText },
    cancel: { _text: workflowCancelText },
    resume: { _text: workflowResumeText },
    continue: { _text: workflowContinueText },
    add: { _text: workflowAddText },
    wait: { _text: workflowWaitText },
    action: {
      _text: workflowActionText,
      show: { _text: workflowActionShowText },
    },
    task: {
      _text: workflowTaskText,
      show: { _text: workflowTaskShowText },
    },
    step: {
      _text: workflowStepText,
      restart: { _text: workflowStepRestartText },
      rerun: { _text: workflowStepRerunText },
      accept: { _text: workflowStepAcceptText },
      cancel: { _text: workflowStepCancelText },
    },
    runs: runsHelp(),
  },
};

// Top-level `runs` is a documented alias. Keep its content aligned while
// rendering the syntax the caller actually invoked.
HELP.runs = aliasRunsHelp(HELP.workflow.runs);

export const HELP_PATHS = Object.freeze(collectPaths(HELP));

export function helpForArgs(argv) {
  const positionalHelp = argv.at(-1) === 'help';
  const wantsHelp = argv.includes('--help') || argv.includes('-h') || argv[0] === 'help' || positionalHelp;
  if (!wantsHelp) return null;
  if (argv.includes('--version')) return HELP.version._text;
  const tokens = argv[0] === 'help' ? argv.slice(1) : argv;
  let node = HELP;
  for (const token of tokens) {
    if (token === 'help' || token === '--help' || token === '-h' || token.startsWith('-')) continue;
    if (!node[token]) break;
    node = node[token];
  }
  return node._text ?? HELP._text;
}

// Canonical usage-line lookup for the real argument parsers. Every hand-typed
// `usage: bullswarm ...` string in src/cli.js, src/strategy-cli.js,
// src/integrate.js, and src/workflow/*.js should instead call this (or
// helpText() for a full multi-command block) so there is exactly one place
// that declares a command's synopsis. Returns the first line of the node's
// _text with the "Usage: " prefix stripped, e.g. `bullswarm strategy show
// [--json]`. Unlike helpForArgs() (user input, must degrade gracefully),
// this is only ever called with a hardcoded path, so an unknown path is a
// bug in the caller and throws immediately instead of silently rendering
// the wrong command's text.
export function usageLine(path) {
  return helpText(path).split('\n')[0].replace(/^Usage:\s*/, '');
}

// Full canonical help text for a path — used where a duplicate site prints
// an entire command-list block (e.g. on an unrecognized subcommand) rather
// than a single synopsis line.
export function helpText(path) {
  let node = HELP;
  for (const token of path) {
    if (!node[token]) throw new Error(`help.js: no such help path "${path.join(' ')}"`);
    node = node[token];
  }
  return node._text;
}

function runsHelp() {
  return {
    _text: workflowRunsText,
    list: { _text: workflowRunsListText },
    show: { _text: workflowRunsShowText },
    result: { _text: workflowRunsResultText },
    delete: { _text: workflowRunsDeleteText },
  };
}

function aliasRunsHelp(node) {
  return Object.fromEntries(Object.entries(node).map(([key, value]) => [
    key,
    key === '_text'
      ? value.replaceAll('bullswarm workflow runs', 'bullswarm runs')
      : aliasRunsHelp(value),
  ]));
}

function collectPaths(node, prefix = []) {
  const paths = prefix.length ? [prefix] : [[]];
  for (const [name, child] of Object.entries(node)) {
    if (name === '_text') continue;
    paths.push(...collectPaths(child, [...prefix, name]));
  }
  return paths;
}
