---
title: Getting started
description: Install and set up Bullswarm, run one bounded task, launch a workflow, and open the dashboard.
---

# Getting started

After this page you will have Bullswarm installed, your agent CLIs discovered,
one finished task, one workflow program ready to launch, and the dashboard open.

## Install

Bullswarm runs on Node.js 22.12 or later.

```bash
# install the CLI, then print the installed version
npm i -g bullswarm
bullswarm version
```

Later, `bullswarm update` upgrades that install in place to the latest published version, and `bullswarm update --check` only reports whether a newer one exists.

## Set up the fleet

`bullswarm setup` discovers the agent CLIs installed on this machine, shows
their quota state, and opens the provider/model control center. Its three
effort tiers — `high`, `medium`, and `low` — each resolve to a provider pool,
model, and reasoning level. They are separate from the work lanes `analyze`,
`build`, and `chore`: a lane says what kind of work this is; an effort tier
says which model rung it needs.

```bash
# open the interactive provider/model control center; it first asks whether to
# analyze your agents and recommend models, or to let you choose by hand
bullswarm setup

# agent or CI setup: discover and accept deterministic defaults
bullswarm setup --yes
```

## Check readiness

`bullswarm doctor` reports one line per check — config present, at least one agent CLI discovered, meters reachable, at least one delegate pool enabled — and prints the exact fix command for anything failing.

```bash
# human checklist, with a fix command per failed check
bullswarm doctor
# the same facts as { version, configured, ok, checks[], nextActions[] }
bullswarm doctor --json
# how much of its quota each pool has used, and which are ready
bullswarm pools
```

The exit code is 0 when every check passes and 1 when one fails, so `doctor` works as a gate in a script.

## Or ask your agent to set it up

Bullswarm ships with an agent-facing skill. You can ask your main agent to use
the packaged Bullswarm skill and set up the fleet, or install the integration
yourself. The integration symlinks the skill into each supported agent's global
config and adds the awareness rule that lets it discover Bullswarm. Installed
agents see it as `/bullswarm` (or `$bullswarm`).

```bash
# symlink the skill and append the awareness block
bullswarm integrate install --yes
# report install state per agent
bullswarm integrate status
```

`--agents codex,claude,grok,agy` limits the action to a subset; the default covers `codex`, `claude`, `grok`, plus `agy` when installed. The awareness rule is also what stops an agent Bullswarm launched from re-delegating into a recursive swarm. `bullswarm integrate remove --yes` reverses the install.

## Your first run

Use `bullswarm run` for one bounded outcome. Run this `analyze` example in any
project folder. It asks for a machine-checkable answer, routes it to one eligible pool, and prints the full
verdict. The `analyze` lane asks the worker not to change files; it does not stop it. Every worker runs with your account's rights, see [What a worker can do](https://github.com/Bulls-Work/bullswarm#what-a-worker-can-do).

```bash
# one analysis task, routed to the best pool and verified
bullswarm run --lane analyze --add-dir . --prompt "Print a JSON array of the file names in the top folder of this project, and nothing else." --json
```

The command prints exactly one verdict document when the delegate finishes, trimmed here to the fields this page explains:

```json
{
  "ok": true,
  "why": "all 1 step succeeded",
  "failureKind": null,
  "runId": "wf-mulcn6cq-5b736a",
  "shortId": "u2rxms",
  "pick": {
    "pool": "grok",
    "model": "grok-4.6",
    "command": ["grok", "-p", "{taskFile}"]
  },
  "outFile": "~/.bullswarm/workflows/wf-mulcn6cq-5b736a/out-task-attempt-1.md",
  "answer": null,
  "answerCheck": null,
  "notDone": null,
  "taskFile": "~/.bullswarm/workflows/wf-mulcn6cq-5b736a/task-task-attempt-1.md",
  "meta": { "exitCode": 0, "wallSec": 148.5 },
  "details": "bullswarm workflow runs result u2rxms --json"
}
```

## Reading the verdict

| Field | Meaning |
|---|---|
| `ok` | Whether the step passed by its facts: the exit, its deliverable, and its typed answer when `--answer-schema` gave one. |
| `why` | What decided it; on a failure `failureKind` names the kind (`quota`, `auth`, `schema`, `not-produced`, ...). |
| `runId`, `shortId` | The run's record: a run is a one-step workflow, listed by `bullswarm workflow runs --all`. |
| `answer`, `answerCheck` | With `--answer-schema`: the JSON answer the worker wrote and whether it matched the schema. |
| `notDone` | What the worker's report listed under `## Not done` (`count` and the first five `items`), or `null`. `ok` can be `true` beside it: read the items before calling the work finished. |
| `pick` | The pool and model that ran it (`model` is `null` when the CLI used its own default), and the argv template that was spawned (`{taskFile}` is filled with the task file path). |
| `contentUsableDespiteExit` | `true` when the process exited non-zero but its content still passed; read the output before re-running. |
| `outFile` | The saved delegate output; `taskFile` is the prompt that produced it. |
| `meta` | Exit code, wall time, output bytes, and the reasoning level actually applied. |
| `usage` | A short summary of the whole run: attempts, minutes, tokens, and money with its basis (`tokenSource`). |
| `details` | Always the last field: the command for the run's full record, with per-attempt cost. |

```bash
# read the output: the path is the verdict's outFile
cat ~/.bullswarm/workflows/<runId>/out-task-attempt-1.md
```

::: warning
A delegate exiting 0 is not success. One real run answered a two-line request with `I'll read that scratchpad file first …` plus the two lines, and the gate failed it as `announcement without substance`. When the answer is small, ask for a shape you can check — a JSON array, one fact per line.
:::

## Your first workflow

A workflow starts from a program you author: steps, what each waits for, and how
each is checked. In a git repository, save this one as `plan.json`. The first
step writes a script and Bullswarm runs it; the second step checks the result:

```json
{
  "schemaVersion": "bullswarm.workflow.program.v3",
  "steps": [
    {
      "id": "build",
      "lane": "build",
      "files": ["scripts/status.sh", "README.md"],
      "prompt": "In this repository, write scripts/status.sh: it prints the current git branch and the number of changed files. Describe it in README.md with one example. Change no other file.",
      "evidence": [{ "type": "command", "cmd": "sh scripts/status.sh && grep -q status.sh README.md" }]
    },
    {
      "id": "verify",
      "dependsOn": ["build"],
      "prompt": "In this repository, run `sh scripts/status.sh` and compare what it prints with `git status` and with README.md. List every difference as a problem; passed is true only when there is none. Change no file.",
      "answer": {
        "type": "object",
        "required": ["passed", "problems"],
        "properties": {
          "passed": { "type": "boolean" },
          "problems": { "type": "array", "items": { "type": "string" } }
        }
      }
    }
  ]
}
```

```bash
# check the program before launch; nothing starts
bullswarm workflow plan validate "Add a status command, document it, and verify both" --cwd . --program plan.json --json

# run the steps across the fleet and follow low-noise progress
bullswarm workflow goal "Add a status command, document it, and verify both" --cwd . --program plan.json --watch

# every field a program can have, with two larger examples
bullswarm workflow plan contract --json
```

Next, read [Workflows](/guide/workflows) for parallel steps, gates and loops, then use the
[playbook](/guide/playbook) to decide what belongs with your main agent and
what should fan out.

## Open the dashboard

Once setup exists, bare `bullswarm` opens Home. You can also use the explicit
workflow form, optionally with a run id.

```bash
bullswarm
bullswarm workflow tui
bullswarm workflow tui <runId>
```

Home summarizes current and recent work. Runs opens the catalogue; Run and
Step expose progress and evidence; Budget, Stats, and Fleet explain quota,
history, and routing. The dashboard is read-only for normal browsing, and
quitting it does not stop workflows. See [Observing runs](/guide/observing)
for the screenshots and controls.

## Next steps

- [Run one task](/guide/run) — every `bullswarm run` option and what each verdict asks you to do.
- [Workflows](/guide/workflows) — when one delegate is not enough, author a program for `workflow goal`.
- [Playbook](/guide/playbook) — the day-to-day planning, steering, and sign-off rhythm.
- [Routing](/guide/routing) — why this run went to that pool.
