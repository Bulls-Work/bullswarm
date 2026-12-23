---
title: Run one task
description: Every bullswarm run option, how to read the verdict it prints, and how to re-judge saved outputs.
---

# Run one task

After this page you can dispatch one bounded task with `bullswarm run`, pick the right option for a long prompt, a different working directory, a timeout, or a dry run, and know what to do for each verdict it can print.

## What a run does

`bullswarm run` routes the task to one eligible pool, spawns that agent CLI in the working directory, watches it to completion, saves the output, and prints exactly one verdict. Nothing is left in the background.

```bash
# one analysis task, routed and verified
bullswarm run --lane analyze --add-dir . --prompt "Explain what this project does" --json
```

`--lane` is required: `analyze` for exploration (the worker is asked not to change files, but it keeps your account's rights; see [What a worker can do](https://github.com/Bulls-Work/bullswarm#what-a-worker-can-do)), `build` for edits, `chore` for small mechanical work. Omitting it, or passing anything else, exits 2 before anything is routed or spawned.

## Options

| Flag | Meaning | Default |
|---|---|---|
| `--lane <analyze\|build\|chore>` | Which routing lane to use: analyze (exploratory/large), build (implementation), chore (small/cheap). | required — omitting it exits 2 |
| `--add-dir <dir>` | Working directory the delegate operates in. | current directory |
| `--task-file <file>` | Read the task text from a file instead of trailing words. | — (one task source required) |
| `--prompt <text>` | Pass the task text inline as one flag value. | — (one task source required) |
| `--effort <high\|medium\|low>` | Override the effort tier used for model-tier routing. | derived from `--lane` (analyze→medium, build→medium, chore→low) |
| `--reasoning <low\|medium\|high\|xhigh\|max\|default>` | Run-wide thinking-level override, clamped to what the picked pool's connector accepts; `default` passes nothing. | the strategy reasoning setting for the effort tier, else the connector default |
| `--timeout <seconds>` | Hard wall-clock limit per attempt, a plain number of seconds from 1 to 604800 (7 days; anything else exits 2). The worker is killed after that many seconds and the verdict reads `timeout after <N>s`, failure kind `interrupted`, so the one retry runs unless `--no-retry`. | none — the delegate may run to completion |
| `--heartbeat <seconds>` | Print one compact progress heartbeat to stderr per interval, without streaming delegate output. A plain number of seconds from 1 to 604800; anything else exits 2. | off |
| `--answer-schema <file>` | A JSON schema for a typed answer: the worker writes JSON to a file Bullswarm names; the verdict carries `answer` and `answerCheck`. A mismatch is failure kind `schema`. | none |
| `--read-only` | Start the worker so that it cannot change files on this computer: `analyze` only, on macOS, on a Claude login with Claude Code 2.1.355 or newer. With no such pool the run comes back unstarted. Beginning the task with the words "read-only" does not lock it; the run prints a hint instead. See [Read code you do not trust](#read-code-you-do-not-trust). | off: an analyze worker is only asked not to change files |
| `--check <cmd>` | A command Bullswarm runs in `--add-dir` after the worker finishes. It must not change files: it runs with your account's rights, and a change to the step's files fails the step. Exit 0 proves the step (`proof: proven by command`); a non-zero exit is failure kind `failed-evidence` and gets the one same-pool retry. Up to 5, run in the order given. A command that starts with `--` is given as `--check=--x`. | none |
| `--check-timeout <seconds>` | Time limit for each `--check` command, a whole number of seconds from 1 to 600. Needs `--check`. | 120 s (the evidence default) |
| `--no-retry` | One attempt only. Without it the step gets its one automatic retry; a usage limit is never retried. When the pool's connector names a stronger model for the one that failed (`escalation`, see [Providers](/reference/providers)), a retry after a task-caused failure runs that model. | off — one retry |
| `--avoid-pool <pool,...>` | Never route this task to these pools. Give a pool id or its label (`bullswarm pools label`); a label is read as its pool id and noted on stderr, also when that pool is no longer configured (the note says so, and no warning follows). A name that is neither a pool id nor a label prints a warning on stderr and the run goes on. | — |
| `--use-pool <pool,...>` | Route only to these pools. Give a pool id or its label (`bullswarm pools label`); a label is read as its pool id and noted on stderr. It counts as your pin, as `pools.use` does in a program, so a pool held with `--allow-pinned` still takes it. A name that is no configured pool or label exits 2 before anything starts and lists the pools. With `--avoid-pool`, the avoided pools are taken out; if none is left, it exits 2. | — |
| `--use-provider <provider,...>` | Route only to pools of these providers. A name no configured pool uses exits 2 before anything starts: a pool id or label says to use `--use-pool` instead, anything else lists the providers. With `--use-pool`, both must hold; if no enabled pool is left, it exits 2. | — |
| `--avoid-provider <provider,...>` | Never route to pools of these providers. A name that matches no provider prints a warning on stderr and the run goes on. | — |
| `--dry-run` | Print the kernel's routing pick, the forecast, and the exact command that would be spawned, without spawning, recording a run or registering anything. | off (dispatches for real) |
| `--no-caller` | Accepted and ignored for one release: the calling agent is never a pool of its own run. | removed in 0.37.0 |
| `--json` | Print the compact machine-readable verdict. Its last field, `details`, is the command for the full record and per-attempt cost (`bullswarm workflow runs result <shortId> --json`). | human-readable summary ending with the run id and that command |

The task itself is also accepted as trailing words: `bullswarm run --lane analyze "list every TODO in src/"`.

## Prove a run with a check

Give a build run a command that shows the work is right. Bullswarm runs it after the worker, and the step passes only when it exits 0. Use your own task and your own check:

```bash
bullswarm run --lane build --add-dir . --check 'npm test' "Fix the CSV quoting bug"
```

## Read code you do not trust

```bash
# put the folder you want read after --add-dir
bullswarm run --lane analyze --read-only --add-dir ~/downloads/unknown-project "What does this project do, and what in it is dangerous?"
```

The worker gets tools to read, search and use the web, and nothing else. Claude Code enforces this with its own rules, not the operating system.

| | with `--read-only` | without |
|---|---|---|
| Create, change or delete files | no | yes |
| Run commands | no | yes |
| Read files outside the project, also through a link in it | no | yes |
| Run what the project itself brings: start hooks and the key helper in its `.claude/settings.json` | no | yes, as soon as the worker starts |
| Open web pages | **yes** | yes |

- **What it does not stop: sending.** A web address can carry text. A worker that follows a misleading instruction could put something it has read into an address and open it. Take keys and private data out of the folder first (`.env` files, exports, logs).
- **An answer can still be wrong.** Text in the project can try to talk the worker into a false report. Treat the answer as a claim.
- The worker does not see the project's `CLAUDE.md` rules or your personal settings.

## Long prompts

Use `--task-file` when the prompt is longer than a command line should hold. It is mutually exclusive with `--prompt` and with trailing task words; passing two sources exits 2 rather than guessing.

```bash
# write the task in a file, then hand it to the delegate
echo "Explain in README.md how to run the tests. Change no other file." > /tmp/task.md
bullswarm run --lane build --add-dir . --task-file /tmp/task.md --json
```

## Working directory

`--add-dir` is the directory the delegate is spawned in, so `--add-dir .` analyses the repository you are standing in. With no `--add-dir`, the current directory is used.

## Preview without dispatching

`--dry-run` prints the pick, the forecast the pick was made on, and the resolved argv, then returns without spawning a process, registering an in-flight assignment, or writing the decision log.

```bash
# see which pool would get this build task, and the exact command
bullswarm run --lane build --add-dir . --dry-run "Refactor the loader"
```

```text
OK [grok] most-behind capable pool (quota score 0, higher goes first)
command: grok -p ~/.bullswarm/workflows/<run>/task-task-attempt-1.md --reasoning-effort medium --output-format streaming-json
forecast: inflight=0 5h ?%->?% expected=6m rate=unmeasured basis=none
reasoning: medium (connector)
```

`forecast` is the projection routing decided on: how many agents that pool already carries, where its 5-hour window is expected to land after this task, how many minutes the task is expected to take, the measured burn rate, and where the estimate came from (`none` until there are readings).

## What each verdict asks you to do

| Verdict | What it means | What to do |
|---|---|---|
| `ok: true` | The step passed by its facts. | Read `outFile` (and `answer`, with `--answer-schema`); check it before using it. |
| `ok: false` | `why` says what failed and `failureKind` its kind. | Read `outFile` before re-running — the delegate may still have written something usable. |
| `failureKind: "not-produced"` | A build or chore run changed no file. | Ask for the change, or run it on `--lane analyze` if it is a question. |
| `failureKind: "quota"` | A usage limit; `retryAfter` says when, when it is known. | Run it again later, or `--avoid-pool` that pool. |
| `contentUsableDespiteExit: true` | The process exited non-zero, but the content still verified. | Read `outFile` first; re-run only if it is incomplete. |

```bash
# the human-readable form, when you are watching one run
bullswarm run --lane analyze --add-dir . --prompt "Summarize the verify gate"
```

The human line is `OK`/`FAIL`, the pool, and `why`. An `--lane analyze` run also prints the worker's answer after its `output:` line, each line behind a `|`, cut after 60 lines or 8,000 characters (not with `--answer-schema`; a `build` or `chore` run prints only where the file is). With `--json` you also get `pick`, `meta` (exit code, wall time, token and cost usage, the reasoning level actually applied), and the file paths. A `why` of `announcement without substance` means the delegate promised work instead of doing it — ask for a checkable shape next time.

::: tip
A run is a one-step workflow: `runId` names it, and `bullswarm workflow runs show <shortId>` shows its step, attempts and files.
:::

## Re-judge saved outputs

`bullswarm health` re-runs the verify gate over the `out-*` files in `~/.bullswarm/runs/` and reports outputs logged as failures that now pass. Only versions before 0.37.0 saved there; it does not read the outputs of newer runs, under `~/.bullswarm/workflows/`.

```bash
# human summary
bullswarm health
# the same facts as JSON; exit 1 means unhealthy, not a crash
bullswarm health --json
```

## Next steps

- [Routing](/guide/routing) — why the task went to that pool, in the order the code decides.
- [Workflows](/guide/workflows) — several dependent tasks in one durable run.
- [Concepts](/guide/concepts) — pools, lanes, surplus, and limits in one place.
- [Result envelope](/reference/result) — every field of the verdict, listed.
