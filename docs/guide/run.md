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
| `--timeout <seconds>` | Hard wall-clock limit per attempt, a plain number of seconds from 1 to 604800 (7 days; anything else exits 2). The worker is killed after that many seconds and the verdict reads `timeout after <N>s`, failure kind `interrupted`, so the one retry runs unless `--no-retry`. Waiting for a free slot does not count: the run says on stderr when it waits, and when its worker starts. | none — the delegate may run to completion |
| `--heartbeat <seconds>` | Print one compact progress heartbeat to stderr per interval, without streaming delegate output. A plain number of seconds from 1 to 604800; anything else exits 2. | off |
| `--answer-schema <file>` | A JSON schema for a typed answer: the worker writes JSON to a file Bullswarm names; the verdict carries `answer` and `answerCheck`. A mismatch is failure kind `schema`. | none |
| `--read-only` | Start the worker so that it cannot change files on this computer: `analyze` only, on macOS, on a Claude login with Claude Code 2.1.355 or newer, or on agy 1.6.4 or newer when you name it. With no such pool the run comes back unstarted. Beginning the task with the words "read-only" does not lock it; the run prints a hint instead. See [Read code you do not trust](#read-code-you-do-not-trust). | off: an analyze worker is only asked not to change files |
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

### With agy

agy (Google's Antigravity CLI, 1.6.4 or newer) has no such mode of its own, so macOS holds it. For the whole process it blocks every write outside agy's own conversations and logs, every other program, connections to this computer itself, and reading what is in files under `/Users`, `/Volumes` and the temp folders, except the workspace, the run folder and agy's own data. It suits reading pictures and documents you can name:

```bash
bullswarm run --lane analyze --read-only --use-pool agy --add-dir ~/photos "Read ~/photos/menu-1.jpg and ~/photos/menu-2.jpg and list the dishes with prices."
```

- **Name the files.** Under the lock agy cannot list or search a folder. For that reason it takes such a job only when you name it.
- It still writes in three folders of `~/.gemini/antigravity-cli`: `brain`, `conversations` and `log`. It can read what is in the rest, its login too, but not change it: not its login, settings, MCP servers, plugins or skills. A later agy session that you ask about an earlier one can read these conversations, so treat them as you treat the files you gave it.
- It can still search the web, so the warning about sending holds here too.

## Check a plan before the build

For a job of a day or more, let one worker compare the plan with the code before anyone builds. It uses `--read-only`, so it needs macOS and a Claude login with Claude Code 2.1.355 or newer.

1. At the top of your repository, make a folder that holds only the plan and the code as it is now. `git archive` copies what is committed, so an untracked `.env` stays out; a committed secret is copied too, and the reader can still open web pages, so take it out first. Submodules are not copied.

```bash
# your plan file in place of PLAN.md; it stops if the folder is left from the last plan: delete it first
mkdir ~/plan-check && mkdir ~/plan-check/code &&
  git archive HEAD | tar -x -C ~/plan-check/code &&
  cp PLAN.md ~/plan-check/THE-PLAN.md
```

2. Save the task as `check-plan.md` in the folder where you are, not in `~/plan-check`:

```text
You read a building plan before anything is built. You did not write it and cannot ask its author.

The plan is THE-PLAN.md in this folder. The code as it stands today, before the build, is under code/. Read only inside this folder. Do not use the web. Change nothing and run nothing.

1. Say the plan in your own words, in at most 200 words: what will be there afterwards that is not there now.
2. Go through the plan against the code and name every decision it leaves to the builder that can go wrong: a case it does not name, a statement about the code that is not true, two sentences that cannot both hold, an order of events or two things at the same moment it did not think of, a limit that will be reached, somebody who should not be allowed.
3. Look whether the code already has something that does a part of this, and what could be left out.

Write at most 15 findings, the most costly first. Each finding names the sentence of the plan it is about, the place in the code (file and line, paths starting with code/), the concrete thing that would go wrong for a user or operator, and the question to answer or the change to make in the plan. Leave out every finding without a place in the code. Leave out taste, wording, missing tests and general advice such as "handle errors". Fewer good findings are better than fifteen.
```

3. Save the form of the answer beside it, as `check-plan.schema.json`. An answer with a finding that names no file and line is refused and asked for once more:

```json
{
  "type": "object",
  "required": ["paraphrase", "findings"],
  "properties": {
    "paraphrase": { "type": "string" },
    "findings": {
      "type": "array",
      "maxItems": 15,
      "items": {
        "type": "object",
        "required": ["title", "kind", "plan_says", "code_place", "what_goes_wrong", "question_or_change"],
        "properties": {
          "title": { "type": "string" },
          "kind": { "enum": ["left to the builder", "wrong about the code", "contradiction", "missing case", "already exists", "can be left out"] },
          "plan_says": { "type": "string" },
          "code_place": { "type": "string", "pattern": "^code/[^:]+:[0-9]+" },
          "what_goes_wrong": { "type": "string" },
          "question_or_change": { "type": "string" }
        }
      }
    }
  }
}
```

4. Start the reader:

```bash
bullswarm run --lane analyze --read-only --effort high --add-dir ~/plan-check --task-file check-plan.md --answer-schema check-plan.schema.json --json
```

Look at `ok` first. `answer.findings` is the list, most costly first. Read `answer.paraphrase` before it: if it is not what you meant, the plan is unclear. Then answer each finding in the plan, or drop it. Bullswarm opens every `file:line` the answer names; if one is not there, the run tries once more and then fails as `bad-citation`, with the answer still in the verdict.

It finds forgotten cases and sentences the code contradicts; it does not find faults of timing, database rights or screens, so it replaces no test. In a small trial on four plans, with a single judge, one worker named about a third of the 45 faults that came out later, and about a quarter of the findings was noise. It took about 3 minutes and 106,000 tokens, not counting what it read again from the cache; the total in the verdict is several times higher.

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
| `refused: true` | No pool the job may use had room, so nothing started and there is no run and no `outFile` (exit 3). | Ask again after `retryAfter`; with none, `opens` says what each pool waits for, or let the job use other pools. With `neverFits: true` waiting does not help: `why` says what no pool offers. |
| `failureKind: "not-produced"` | A build or chore run changed no file. | Ask for the change, or run it on `--lane analyze` if it is a question. |
| `failureKind: "quota"` | A usage limit; `retryAfter` says when, when it is known. | Run it again later, or `--avoid-pool` that pool. |
| `contentUsableDespiteExit: true` | The process exited non-zero, but the content still verified. | Read `outFile` first; re-run only if it is incomplete. |

```bash
# the human-readable form, when you are watching one run
bullswarm run --lane analyze --add-dir . --prompt "Summarize the verify gate"
```

The human line is `OK`/`FAIL`, the pool, and `why`; `REFUSED` when nothing was started. An `--lane analyze` run also prints the worker's answer after its `output:` line, each line behind a `|`, cut after 60 lines or 8,000 characters (not with `--answer-schema`; a `build` or `chore` run prints only where the file is). With `--json` you also get `pick`, `meta` (exit code, wall time, token and cost usage, the reasoning level actually applied), and the file paths. A `why` of `announcement without substance` means the delegate promised work instead of doing it — ask for a checkable shape next time.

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
