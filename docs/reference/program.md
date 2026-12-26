---
title: Workflow program
description: The plan.json fields and rules that workflow plan validate and workflow goal --program enforce - program v3 (steps, phases, gates, loops) for new work, and the v2 roles, kinds, deliverables and requirement IDs that old programs use.
---

# Workflow program

After this page you can author a `plan.json` that `bullswarm workflow plan validate` accepts, and know which field or rule would make launch exit 2.

`plan.json` is the program `bullswarm workflow goal --program` executes. New programs are v3 (`bullswarm.workflow.program.v3`): steps, with phases as labels, gates and loops. Old v2 programs (`bullswarm.workflow.program.v2`, with actions, roles, kinds and requirement IDs) are refused since 0.38.0, before any run folder exists; runs they started are view-only and still list, show, replay and count as before. They are described from [v2 programs](#v2-programs) on, so you can read a saved run. How to plan a goal is in [Workflows](/guide/workflows).

Validate a file against the running kernel before launch. Exit 2 lists the `issues`; fix the file yourself. Exit 0 prints each step, gate and loop and the launch line.

```bash
# The v3 format, its rules and an example that validates, as JSON (the goal is optional).
bullswarm workflow plan contract
bullswarm workflow plan contract "Make the acme tests pass" --cwd /abs/path/to/acme --json
```

A v2 program given to `workflow goal --program` or `plan validate` exits 2 with `bullswarm.workflow.program.v2 is no longer accepted for a new run; write a program.v3 (bullswarm workflow plan contract) and check it (bullswarm workflow plan validate --program <file.json>)`. `plan contract --v2` was removed in 0.38.0 and exits 2 with one sentence.

## Program v3

| Field | Required | Value |
|---|---|---|
| `schemaVersion` | yes | exactly `bullswarm.workflow.program.v3` |
| `steps` | yes | a non-empty array of steps |
| `gates` | no | an array of gates |
| `loops` | no | an array of loops |
| `defaults` | no | `lane`, `effort`, `reasoning`, `retry`, `timeBox`; a step's own field outranks it |

Steps, gates and loops share one id space: an id is kebab-case and used once.

### Step

| Field | Required | Value |
|---|---|---|
| `id` | yes | kebab-case, unique |
| `prompt` | yes | the self-contained task; nothing is substituted, so write the absolute workspace path in |
| `dependsOn` | no | step, gate or loop ids that must finish first (default `[]`); depend on a loop by its id, never on a step inside it |
| `phase` | no | one-line label that groups steps on the dashboard; it changes nothing else |
| `label` | no | one-line display name (default: the id) |
| `lane` | no | `analyze` (asked to read only; the default), `build` (changes files), `chore` (mechanical changes) |
| `effort` | no | `high`, `medium`, `low`; default by lane: analyze medium, build medium, chore low; a chore step must be low |
| `reasoning` | no | `low`, `medium`, `high`, `xhigh`, `max`, or `default` (pass nothing): how hard the picked model thinks |
| `route` | no | `{pools: {use, avoid}, providers: {use, avoid}, independentOf: [step ids]}`: a hard filter applied before quota pacing; `independentOf` names steps this step depends on (directly or through others) whose providers it must not use |
| `blindTo` | no | step ids this step depends on (directly or through others) whose output file and checked answer it is not handed, in its task or a loop's `Previous round` block; the dependency still orders it. Use it on a review of a build step; leave it off a check that must read the list it checks |
| `answer` | no | a JSON schema: the worker writes its final answer as JSON to a file Bullswarm names (at most 256 KiB), and that file is checked; a mismatch is failure kind `schema`; the checked answer goes to dependent steps, conditions, `workflow wait`, `watch` and `runs result`. Its `path:LINE` citations are checked too (below) |
| `citations` | no | `false` turns off the check of the answer's `path:LINE` citations, for an answer that quotes other people's references on purpose |
| `connectedTools` | no | `true` lets the worker start its login's connected tools (MCP servers). Without it a worker on a Claude login starts none; other tools (Codex, Grok, AGY and the rest) start whatever their own configuration lists. Only a named Claude login (`claude-code:<name>`) can turn them on, so the step goes to no other pool (the automatic retry too); with none free it comes back to you. The default login cannot: its config file `~/.claude.json` is your own. Name the login you mean in `route.pools.use`: each has its own accounts behind its tools. `workflow plan validate` gives the advisory `connected-tools-no-pool` when no enabled pool can, and `connected-tools-any-login` when several named logins could and `route.pools.use` names none; the step's row there ends `connected tools`, and `workflow add` names such a step too |
| `evidence` | no | up to 5 checks Bullswarm runs after the worker, as in [Evidence](#evidence-command-and-schema) |
| `deliverable` | no | `files`, `report`, `data`, `media`, `outward`, or `{type, paths}` (default `files` for build and chore, `report` for analyze without an answer, none for analyze with an answer); not produced is failure kind `not-produced` |
| `files` | no | exact relative paths the step may change (no directory, no glob); steps whose files overlap run one after the other |
| `retry` | no | `1` (default) or `0`: the one automatic retry after a failure |
| `timeBox` | no | whole minutes 0-240: the soft time box written into the task (0 leaves it out); a guide, never a timeout |
| `areas` | no | 1-8 angles a review looks from (one line each, at most 80 characters); only on the review a dry loop's `until` names, as in [Fix until the review is dry](#fix-until-the-review-is-dry) |
| `areasPerRound` | no | how many area reviewers run each round: 1 to the number of areas (at most 5); default the smaller of the number of areas and 3 |

Validate refuses an `answer` schema with any part no value can satisfy, even a nested part the parent could leave out, and names its JSON path (e.g. `steps[2].answer.properties.ok.enum`): an empty `enum`, a lower bound above its upper bound (`minLength`, `minimum`, `minItems`, `minProperties`, exclusive forms), a `required` name missing from `properties` (or with no `properties`) under `additionalProperties: false`, or a `const` its `enum` or `type` rules out, at the top or nested in `properties` and `items`. The bound and `required` checks count only when the node's `type` allows nothing else: `["string","number"]` with `minimum` above `maximum` is satisfiable by a string, and a node with no `type` allows every type.

`purpose`, `affects`, `evidenceFor`, `kind`, `role`, `inputs`, `produces` and `defaults.verifyRounds` belong to v2 programs, and validate refuses them in v3 (`program.defaults.verifyRounds is not allowed; defaults take lane, effort, reasoning, retry and timeBox`). A check is an ordinary step with an `answer` and/or `evidence`.

### Gate

| Field | Required | Value |
|---|---|---|
| `id` | yes | kebab-case; steps behind the gate list it in `dependsOn` |
| `dependsOn` | no | the steps, gates or loops the gate follows |
| `when` | no | a condition: the gate waits only when it holds, and passes by itself otherwise |
| `note` | no | one line printed when it waits: what to look at before you continue |

When its dependencies succeeded, a gate waits for `bullswarm workflow continue <run> <gate>`. Only the steps behind it wait; other branches keep running. When a dependency failed, the gate is blocked like any dependent.

### Loop

| Field | Required | Value |
|---|---|---|
| `id` | yes | kebab-case; later steps depend on the loop id |
| `steps` | yes | the step ids that repeat, in order through their own `dependsOn`; a step is in at most one loop; no loop inside a loop |
| `until` | yes | a condition on one of the loop's steps: true ends the loop; the dry form ends a review loop when a round finds nothing new |
| `maxRounds` | yes | 1-5 |

With a field or evidence `until`, every step of the loop runs in every round, and the condition is read when the round is over: put the deciding step last, and give every writer work each round (a build or chore step that changes no file fails `not-produced`). From round 2 on, each step's task carries a `Previous round` block with the last round's answers and evidence. When the rounds run out, the loop ends by itself at its last round by default, recorded as `continued-unmet` in `result.json` and read `ended at its last round (N of N), condition not met (out of rounds)`, never as passed. A run whose saved setting is `wait` parks there instead: `bullswarm workflow continue <run> <loop> --rounds <1-5>` gives it more; without `--rounds` the steps behind it run, and the loop reads `continued by the caller after N of N rounds (condition not met)`. A step in the loop that fails (after its retry) blocks the loop.

A dry loop (its `until` is the dry form below) is different: the review runs first, the loop decides right after each review, and its other steps run only when that review found something to fix. A step it skips is recorded `skipped (nothing to fix)`, never proven. See [Fix until the review is dry](#fix-until-the-review-is-dry).

### The condition forms

A gate's `when` takes the first two forms; a loop's `until` takes any of the three (the dry form is for a loop's `until` only, and validate refuses it on a gate):

- `{"step": "<id>", "field": "<name>", "equals": true}`: a boolean field that the step's object answer schema lists in `required`; `equals` is `true` (the default) or `false`.
- `{"step": "<id>", "evidence": "passed"}`: every evidence check of that step passed. When a loop's `until` is this form, a failed check on that step reads as "not passed" and the loop goes on; with the field form, a failed check fails the step as it would outside a loop.
- `{"step": "<id>", "dry": 1}`: the review found nothing new. "Dry" means a review round with nothing to fix: no new in-scope finding, and no known finding reported again as still open. `dry` (1-3, 1 recommended) is how many such rounds in a row end the loop. The step's answer must list `findings`, an array of objects whose required fields include `title` (string) and `inScope` (boolean); `stillOpen` (boolean) is optional.

A gate's condition step must run before the gate, and a loop's must be one of its steps. There are no expressions and no else: anything more is your call, with `workflow wait` and `workflow add`.

### Fix until the review is dry

A strict review of a large change rarely answers `passed: true`: it finds something new each round, so a loop until `passed` runs out of rounds. To fix until the review is clean, loop `[review, fix]` (the build outside the loop) with `until: {"step": "review", "dry": 1}`:

- Each round the review runs first. Its findings are merged into the loop's **known list**: a finding whose title is already known counts as repeated, not new. Titles are compared ignoring case, extra spaces and a final period. From round 2 on, every review prompt lists the findings of earlier rounds: a reviewer reports only findings not on the list, and reports a listed in-scope finding again (its exact title, with `stillOpen: true`) only when it is still present. Findings marked `inScope: false` are listed apart: they were recorded and never fixed.
- When the round found something to fix, the fix runs with a "Findings to fix" block: each finding in full, and each reviewer's answer file. When it found nothing, the fix is skipped and the loop ends dry. A loop step that changes no file (lane `analyze`, such as a lint or a test run) gets the list for reference only.
- A reviewer is never handed a fixer's answer or output: in `[fix, review]` order the fix is listed as a blind dependency. A read-only step the review depends on (a test run) is handed to it as usual.
- A **fixer** is a loop step that can change files (lane `build` or `chore`). In a loop with no fixer (its only step is the review, or its other steps only check), nothing fixes a known finding between rounds, so reviews are not asked for `stillOpen` and a finding still present counts as a repeat.
- A reviewer that answers again after its round was merged (a `step rerun` of it, or of the work it reviews) has that round merged again, even after the loop ended dry: a new finding then sends the loop back into that round, and the fix runs with it.

Give the review `areas` (2-3 angles, such as "grammar and parsing" or "joins and aggregates") to look from several angles. The review becomes `areasPerRound` ordinary steps `review-area-1` … `review-area-P` that run in parallel, one area each; `dependsOn`, `blindTo` and `route.independentOf` that name `review` name them all, and the loop's `until` keeps naming `review`. With fewer reviewers than areas they take turns, and a dry stop also needs every area reviewed after the last finding. `workflow wait <run> review` waits for all of them; `step rerun` and `step accept` name one reviewer.

A loop's findings are in `result.json` under `loops[i].findings`: `{known (in-scope titles), outOfScope (titles), rounds (new findings per round), stillOpen? (known findings reported still open, per round), dryIn?, unreviewed? (area names)}`. `bullswarm workflow plan contract` prints a whole dry-loop program as `dryLoopExample`.

### Rules the kernel keeps

- A step passes by facts only: its worker ended cleanly, its deliverable was produced, its evidence passed, and its answer (when declared) matched the schema and its citations resolved.
- Citations checked: every `path:LINE` or `path:LINE-LINE` in the strings of an answer that passed its schema (a path with a 1-8 character extension; not URLs, times or `host:port`; a bare path is not checked) must name a file and a line inside it; a range must begin inside the file and may end at most 3 lines past its end. A cite resolves against the step's cwd and add-dirs, then against the files the worker read or wrote in that attempt or the step's earlier ones (a read path ending in `/` + the cited path, or the same file name), then as a shortened path to a tracked file of the cwd or add-dirs, then as a whole path from the top of each git repository the worker named a path in (at most 20), then as a shortened path to a tracked file of those. The first of these last three that finds a file decides: exactly one file resolves the cite, two or more fail `ambiguous` (two work trees of one repository count once). A cite that does not resolve fails the attempt as `bad-citation` (a gate failure, retried on the same pool like `schema`; the `why` names up to 3 bad cites, `no such file` or `line 812 past the end (604 lines)`, and the count of others). When every cite resolves the step reads `citations checked`, its own class next to `answer checked` and never proven; an answer with no cites stays `answer checked`. What the earlier attempts opened is used only for a cite that fails without it. With no file reads in the worker's stream, a cite the cwd cannot resolve is not checked (`citations: { checked: false, why: "no reads recorded" }`). At most 200 cites per answer are checked; a file over 5 MB counts when it exists.
- A failed step gets one automatic retry: a process failure on another eligible pool, a failed check (answer, evidence, deliverable) on the same pool with the failure attached. A build or chore step that changed no file (`not-produced`) comes back at once with no automatic retry; every other `not-produced` keeps that retry. Then it comes back to you. A usage limit sends the step to you at once.
- A command check that cannot run as things are now fails its step before the worker starts, with failure kind `unavailable` (no attempt, no retry): `check cannot run: "pnpm" is not on the PATH (pnpm --filter x test); fix the check or install it, then run the step again; if the worker is to install it, say so in the task`. Bullswarm only looks, never runs the check. It judges the check's first real command, after any `cd`, `echo`, `printf`, `test`, `[`, `true`, `pwd` or plain `NAME=value`, in the check's folder and environment: it asks `/bin/sh` whether it knows the program (`command -v`). Later commands are not judged, because an earlier one may install what they need. It refuses nothing when that command's failure does not decide the check (a `;`, newline, `||` or `|` follows), at anything it cannot read for sure (a here-document, `if`, `$(...)`, a variable as the program, `eval`), when the check names `PATH`, `PYTHON...` or `VIRTUAL_ENV`, or when a PATH entry is relative or inside the step's folder (`node_modules/.bin`, a venv), where the worker's install would put the program. A program given as a path, a script file and the folder of a `cd` may be made by the worker, so they are never refused; a leading `cd` into a missing folder is one advisory line, and so is `python -m <tool>` (pytest, mypy, ruff and other known tools) when that python, not a version manager's shim, does not find the tool. When the step's task speaks of an install (`install`, `set up`, `npm link`, `brew`, `apt`, the variable `PATH`, a folder like `/usr/local/bin` or `~/.local/bin`, `download <the program>` and the like), a missing program is only an advisory, because the worker may put it on the PATH; otherwise it is refused while it is missing. Not caught: a script that calls a missing tool inside (`bash check.sh` calling eslint). `bullswarm run --dry-run` and `workflow plan validate` show the same line as an advisory, exit code unchanged.
- When only waiting gates or loops are left, the run parks with status `waiting` until you run `workflow continue`.
- A v3 run's steps, gates and loops are never edited. Add work with `bullswarm workflow add <run> --steps part.json` (or `--from-answer <step>` when a step's answer is itself a fragment `{steps, gates?, loops?}`). The one change a fragment may make to an existing step is `blocks: {"<new step id>": ["<existing step id>", ...]}`: those steps, which must not have started and must be in no loop, also wait for the new step. A step already blocked behind a failed step stays blocked; `step accept` the failed step to release it.

### A v3 example

```json
{
  "schemaVersion": "bullswarm.workflow.program.v3",
  "steps": [
    {
      "id": "count",
      "phase": "research",
      "prompt": "Count the lines of /private/tmp/v37fix/proj/README.md. Change no file. Answer with {\"lines\": <number>, \"short\": <true when under 10 lines>}.",
      "answer": {
        "type": "object",
        "required": ["lines", "short"],
        "properties": { "lines": { "type": "integer" }, "short": { "type": "boolean" } }
      }
    },
    {
      "id": "post",
      "phase": "publish",
      "lane": "build",
      "dependsOn": ["approve"],
      "files": ["DONE.md"],
      "prompt": "In /private/tmp/v37fix/proj create DONE.md with one line: 'approved'. Change no other file."
    }
  ],
  "gates": [
    { "id": "approve", "dependsOn": ["count"], "note": "Read the count and decide whether to write DONE.md" }
  ]
}
```

```text
$ bullswarm workflow plan validate "Count and publish" --cwd=/private/tmp/v37fix/proj --program=/private/tmp/v37fix/gate.json
✓ program v3 valid: 2 steps, 1 gate, 0 loops (nothing launched)
  count                    analyze/medium answer
  post                     build/medium deliverable=files after approve
  gate approve             after count · waits for you · Read the count and decide whether to write DONE.md
  launch   bullswarm workflow goal 'Count and publish' --cwd /private/tmp/v37fix/proj --program /private/tmp/v37fix/gate.json --json
```

## v2 programs

Everything from here on describes v2 programs (`bullswarm.workflow.program.v2`), so you can read a run one started. Since 0.38.0 a new run refuses a v2 program, and a saved v2 run is view-only: nothing below runs again. The dispatched planner, the preflight scout, the verify loop, the kernel-written digest and review tasks, and `plan export`/`plan revise` that this part names were removed in 0.38.0; a saved run still shows what they did. Present-tense rules below say how those runs were planned, dispatched and judged.

## Program

No other top-level field is accepted.

| Field | Required | Value |
|---|---|---|
| `schemaVersion` | yes | exactly `bullswarm.workflow.program.v2` |
| `actions` | yes | non-empty array of actions |
| `defaults` | no | object with only `effort` (`high`, `medium`, `low`), `reasoning` (`low`, `medium`, `high`, `xhigh`, `max`, `default`), `timeBox` (whole minutes, 0–240) and `verifyRounds` (0–3); `effort`, `reasoning` and `timeBox` apply where neither the action nor its role or kind sets the field. `verifyRounds` counts fix-and-re-review cycles (default 1; 0 means review only); saved runs keep their original 1–3 review-round limit |

You may also wrap the same program in a planner-response envelope (`schemaVersion: "bullswarm.workflow.planner-response.v2"`, `kind: "program"`, `summary`, `program`). `workflow goal --program` and `plan validate` accept either shape. `--summary` names a bare program.

## Action

Any other field is rejected. Resolution per field: the action's own `lane` or `effort`, then the kind table, else the role table, then `defaults`, then the lane default (`analyze` → `medium`, `build` → `medium`, `chore` → `low`). Reasoning on the action outranks `defaults.reasoning`, then the run-wide `--worker-reasoning`, then strategy, then the connector default.

| Field | Required | Value |
|---|---|---|
| `id` | yes | kebab-case, unique in the program |
| `purpose` | yes | one line: what this action delivers |
| `dependsOn` | yes | ids of actions whose outputs this one reads or whose files/contracts a writer needs first; `[]` if none |
| `affects` | yes | requirement IDs this action's work contributes to; an action with `ownedFiles` must list at least one |
| `ownedFiles` | yes | repo-relative paths this action may edit; `[]` on a build-lane action means no territory limit (the integrator); analyze-lane actions edit nothing |
| `prompt` | yes | the self-contained task text with the absolute workspace path written in (nothing is substituted); for a `digest`, one line of focus appended to the kernel-written task |
| `evidenceFor` | yes | requirement IDs this action judges; `[]` unless it is a review step |
| `role` | role, kind or lane | one of the roles below; program-mode runs only |
| `kind` | role, kind or lane | one of the kinds below; each belongs to one role and keeps its own routing and gate (table below) |
| `lane` | role, kind or lane | `analyze` (asked to read only), `build` (edits), `chore` (mechanical edits); only when there is no role or kind |
| `deliverable` | no | `files`, `report`, `data`, `media`, `outward`, or `{type, paths}`; data and media need `paths`; every path must be an exact file, not a directory, and be listed in `ownedFiles` when it is not empty (`files` paths too); an isolated run refuses a git-ignored path |
| `route` | no | `{pools:{use,avoid}, providers:{use,avoid}, independentOf}` — where the step may run; a hard filter before pacing; program-mode runs only; lane stays its own field |
| `evidence` | no | up to 5 checks Bullswarm runs after the worker: `{type: "command", cmd, timeoutSec?}` or `{type: "schema", file, schema, format?, timeoutSec?}`; `$output` checks the step's final response; `format` is `json` or `jsonl`; refused on review and digest steps |
| `effort` | no | `high`, `medium`, `low`; overrides the role's or kind's effort |
| `reasoning` | no | `low`, `medium`, `high`, `xhigh`, `max`, `default`; how hard the picked model thinks |
| `timeBox` | no | whole minutes, 0–240: the soft time box written into this step's task; `0` leaves the paragraph out. Omit it to take `defaults.timeBox`, else the box computed from this home's recorded attempts |
| `inputs`, `produces` | no | artifact IDs, kebab-case: the producer lists an ID in `produces`, its consumer in `inputs`; omit for ordinary dependencies. `produces` wires data between steps; it is not the deliverable |

`dependsOn` is an input dependency: list an action when a writer needs its files or contract before it can compile or prove its change. It makes the writer wait for that input; it does not represent a phase. Keep each behavior and its focused test in one writer action, and have writers run the checks they own. After integration, put the full browser/e2e gate, commit, and PR in separate ordered steps, in that sequence. Give the browser/e2e step an explicit `timeBox` sized for the full suite. Make the browser/e2e gate a `check` step, and the commit and PR steps `kind: mechanical` (not judged, and with empty ownedFiles they run alone). A step whose declared deliverable was not produced fails as `not-produced`, and so does a build-lane step with no declared deliverable that changes no file and makes no commit. An integrator is not judged by files, so a clean integrator still passes. An `act` step is for outward actions such as sending messages; it is never judged by files.

## Failure and routing rules

| Failure | Automatic action | Then |
|---|---|---|
| `process` | `auth`, `provider`, `process`, `interrupted`, `stalled`, `model-not-in-plan`, `reasoning-refused`: one retry on another eligible pool; the same pool if it is the only candidate (except `auth`, whose retry also skips every pool that shares its credential, and `model-not-in-plan`, whose retry never goes back to the pool whose plan refused the model). `reasoning-refused` is a CLI that exited non-zero refusing the reasoning level it was sent, before any work; like a sign-in failure or a model not in the plan before any work, the step picks again at once (at most 3 times) without spending its retry, and the rest of the step sends that pool and model only a level it listed, or no level flag when it listed none | You decide |
| `gate` | `not-produced`, `failed-evidence`, `schema`, `semantic`: one retry on the same pool with the failure attached, except `not-produced` on a build or chore step (no file changed), which gets no automatic retry | You decide |
| `wait` | `quota`: none. A usage limit (a spent 5-hour or weekly window, or no credit left) ends the step at once, unless its pool named a reset within 3 hours: then a workflow step waits for that reset plus a minute and runs again, at most 3 times (`BULLSWARM_RESET_WAIT_MAX_SEC`; never an `act` step whose worker started, never `bullswarm run`). `throttle`: at most two short backoffs on the same pool (20-30 s, then 60-90 s with random jitter, or a named wait of at most 2 minutes), without spending the retry. The wait is saved in `state.json` as `resetWait` on the step (status `pending`), survives a kernel restart, holds no concurrency slot, and a pause keeps the step waiting; a cancel ends it cancelled. | You decide; the block shows `back at <time>` when the pool's return time is known |
| `caller` | `ownership`, `ownership-conflict`, `runtime`, `unavailable`, or any unknown kind: no automatic retry | You decide |
| `stop` | `cancelled`, `paused`, `restarted`, `superseded`: no failure retry | The caller controls what runs next |

Apart from that reset wait, nothing waits for a pool, and nothing about a failed pool is remembered. A
limit notice is `quota` when it says a usage window, a quota or a balance is
spent, with or without a reset named, or when the pool's meter shows the
window full; a `too many requests` notice is `throttle`. After a `quota` the
pool's meter is read again at once (when it cannot be read, the pool counts as full until its reset only when the provider named that reset or an earlier meter reading gave it), and a window it shows at its limit (5-hour at 99% or more,
weekly or monthly at 100%) keeps the pool out of later steps until that window
resets. A throttle that names a wait longer
than 2 minutes, or whose pool is no longer free for its backoff, comes back to
you at once. When no pool that can run the step is free at its pick (nearly
spent, or at its 5-hour, weekly or monthly limit), the step comes back to you as
`quota` when every reason is a usage limit, else as `unavailable`, and its
`why` names each pool and its reason.
Two facts about a pool do outlive a step. A sign-in failure at dispatch holds
the pool and its credential group for 15 minutes, then 30, then 60; a pinned
pool is still dispatched. Eight attempts in a row that end `provider` on one
pool, counted across every run on the machine, hold that pool (never its
credential-group mates) for 15 minutes, then 30, then 60. A success, or a
failure that shows the provider answered (`failed-evidence`, `bad-citation`,
`schema`, `not-produced`), sets the count back to 0; other kinds neither count
nor reset it. While held, no job goes to the pool, a pin, a route allowing only
it and a same-pool retry included: a step pinned to it fails `unavailable` at
once with `8 provider errors in a row, last 3m ago, held until <time>`. When the
time is over one job goes as a trial (`one trial job running`): its success
ends the hold, a `provider` failure holds the pool for the next length, any
other end lets the next job be the trial. `bullswarm pools` shows `held · ...`,
and `bullswarm strategy unhold <pool> --yes` ends the hold by hand; a hold the
operator set with `strategy hold` is shown first. The reason names the last
stream error's message when it had one (`8 provider errors in a row
(MODEL_DOWNGRADE_REJECTED), last 3m ago`), and the attempt's why carries it too
(`provider stream reported error: MODEL_DOWNGRADE_REJECTED (HTTP 502)`, at most
160 characters, URLs, keys and addresses left out). A login the provider refuses
outright (the connector's `loginRefusedSignatures`; Claude Code's
`oauth_org_not_allowed`) ends the attempt `auth` and takes this hold after ONE
attempt, for the pool and its credential-group mates, instead of the sign-in
hold: pins are kept out, the reason reads `login refused (no seat or plan), last
3m ago`, and only a trial that works, a failure that shows the provider
answered, or `strategy unhold` ends it; a good meter read does not.
The dispatched planner and the preflight scout follow the same rule: a
usage limit, a rate limit still there after its backoff, or no free pool
stops it and the run tells you, with no move to another pool.

An `act` step is never retried after its worker starts. A check that cannot run
also comes to you without a retry. A failed check in a new run gets one fix
step and one re-review; `defaults.verifyRounds` is 0–3 fix cycles, default 1.
Saved runs keep their original rules.

One step gets one automatic retry in total. Only its dependents wait; other
steps keep running. Saved runs keep their rules in `features.json`.

## Placing a step

Use `route` in program-mode runs to constrain which pools or providers may run a
step. `pools.use` and `providers.use` are allow-lists; `pools.avoid` and
`providers.avoid` are exclusions. `independentOf` names earlier steps whose
providers must not run this step, or uses `"writers"` on a step with
`evidenceFor` to exclude the providers of the work it reviews. A provider is
the model family; relay pools from one provider count as one. These are hard
filters before pacing. `route.lane` is not allowed: set the step's own `lane`.
If a route leaves no free pool, the step comes back to you at once: as no
eligible pool when no pool passes the route, else with each pool's reason. It
never waits for one, except for a reset named within 3 hours when every pool is
at a usage limit (the `wait` row above).

`independentOf` is an opt-in, not the default for a review: add it only for
your own reason (you want a different model family's view, the owner asked, a
compliance rule). Another provider may still serve the same model, so name
`providers` or `pools` when the model family matters. Without it, Bullswarm
places the review by quota like any step; `blindTo` plus numbered checks is what
makes it hold. For example, a check you want elsewhere can use
`route: { "independentOf": ["write-docs"] }`.

`independentOf` names an earlier dependency, so include that step in
`dependsOn` directly or through another step. Pool lists use configured pool
ids, not display labels. Pool/provider names cannot appear in both `use` and
`avoid`; `writers` is accepted only on a step with `evidenceFor`. A route that
names an unknown or later step is rejected. An empty route is dropped.

A repair step the kernel adds takes the routes of the steps it repairs: the
avoid lists together, and a `use` list only when every one of those steps has
one, as the names they share. When they share no name, the kernel refuses its
own repair (`program.revision_rejected`, `route cannot be inherited: …`) and
the loop stops at `revision` rather than widen the route; change one of those
routes or accept the requirement. Under a `--worker-pool` pin every step runs
on the pinned pool, so a route with `independentOf` is refused at validate,
launch and revise when a step it names did or will do its work on that pool's
provider.

::: warning
Never set `defaults.effort` to `high`. High belongs to a `combine` step that merges written code, a design step (`kind: architecture`), and an independent check (`kind: adversarial-acceptance`). A study that reads code and writes markdown is a `produce` step.
:::

## Time box

Every dispatched step's task (work, digest and evidence) ends with a time-box paragraph: the box in minutes, the start clock, a wrap-up point at 70% of the box, and an invitation to stop and write three sections, `## Done`, `## Not done` (one line per unfinished item, or `- none`) and `## Suggested next step`. It is a guide, not a limit. Hard timeouts, stall detection, cancellation and routing are unchanged, and nothing is stopped at the box. Planner turns and the scout get no paragraph. A digest carries one like any other step, and a `## Not done` section in a digest's output is a quotation of its sources, so a digest never counts as returned early.

The box for an attempt is the first of these that applies:

1. the action's `timeBox`, in minutes (`0` leaves the paragraph out for that action);
2. `defaults.timeBox`;
3. 1.5 × the median wall minutes of the succeeded attempts in this home for the same pool and kind (or role, for a step with no kind), when that pair has at least 5, else for the kind or role alone when it has at least 5, else 20. It is rounded to a multiple of 5 and kept within 10–60. `opencode` attempts never feed it, because that pool runs a slow free model.

The box is resolved for each attempt, so a retry on another pool gets its own clock. A step whose report lists items under `## Not done` still succeeds. Its attempt records `returnedEarly` with the count and the items, the Step page reads `returned early · N not done` (and `box 20m · ran 34m` when the attempt ran past its box) and lists the stored items in the header, the selected Run timeline row and the Run live block list them too, `workflow watch` prints `◐ <step> returned early · N not done`, and the items are quoted to the verifiers that judge the requirements the step affects.

A work task's paragraph also asks the worker to start a blocker it may not change with `outside:` (`- outside: tests/router.test.js fails on main before this change`). When a step fails `failed-evidence`, `not-produced` or `semantic` and its report lists such an item, its one automatic retry is skipped, because the same pool would hit the same blocker: the step comes back to you at once and its `why` ends `retry skipped: the worker reported a blocker outside this step: <first item>`, and the saved attempt lists every such item as `outsideBlockers`. `schema` failures keep their correction retry and process failures their retry on another pool.

## Verify rounds

When a mandatory requirement fails its review step, the kernel does not wait for you. It runs a bounded repair loop: by default one fix and one re-review (`defaults.verifyRounds` fix cycles, so at most 4 verify rounds in all), then you:

| Round | What it judges | What follows a failure |
|---|---|---|
| 1 | every declared requirement: those a review step names are judged; one no review step names is recorded as `not judged · no evidence step covers it` | a `repair-1` step: the failed requirements with the verifier's evidence, the not-done items and handoffs of the steps that affect them, and ownership of the union of those steps' `ownedFiles`; when every affecting step declares a `report`, a read-only `analyze` step with deliverable `report` and no files instead. A requirement an `act` step affects gets no repair and comes back to you; when only those fail, the loop stops with `stoppedBy: act-step` |
| a middle round (`verify-round-2` and on, only when `verifyRounds` is 2 or more) | the failed requirements again, plus any passed requirement whose evidence names a file the repair changed; it also looks for regressions in the repaired files and the same defect elsewhere | the next `repair-<n>` step, which also fixes what the round discovered |
| the last round (`verify-round-2` by default) | final closure: the failed requirements again, plus any passed requirement whose evidence names a file the repair changed; it checks only whether each now passes and looks for nothing new | none: what still fails comes back to you |

`defaults.verifyRounds` counts fix-and-re-review cycles (0–3, default 1; 0 means review only). The kernel adds one fix step and one re-review for each cycle, then hands remaining failures to you. Saved runs keep their original 1–3 review rounds (default 3). A requirement that passed carries forward and is not judged again unless a repair touched a file its evidence names.

A requirement no review step covers is never judged and never counts as passed. Round 1 records it as `not judged · no evidence step covers it`, it does not start a repair by itself (only a failed or blocked requirement does), and it appears in the `callerDecision` block of the [result](/reference/result) and in `runs result --summary` when the run ends. A mandatory one keeps the run from being `verified`; an optional one leaves the verdict to the mandatory requirements, and the block still names it. To have it judged, add a review step whose `evidenceFor` names it.

The `repair-<n>` and `verify-round-<n>` steps are ordinary program steps that the kernel adds, so they appear in `plan export`, cost and pages like any other step. You never write one, and a `repair` field or type is rejected. A plan revision during the loop is still accepted, but only the kernel counts rounds: a revision never adds, resets or refunds one, and deleting the kernel step in progress stops the loop. `defaults.verifyRounds` in a revision sets the cap for the rest of the run, never below the rounds already closed, and a revision that changes only the cap is accepted.

## Roles and deliverables

A `role` says what a step does, and a `deliverable` says what it leaves behind. Both are optional and work only in program-mode runs. In new programs, give work steps a role and a deliverable. Use a kind for commit, formatter and PR steps (`mechanical`), for `digest`, or when you want a kind's exact routing.

- `investigate`: find something out and report it.
- `produce`: make new work: code, documents, data or media.
- `transform`: reshape existing work.
- `combine`: merge or condense the work of earlier steps.
- `check`: judge work; the step that names requirements in `evidenceFor`.
- `act`: act outside the workspace: send, post, publish, deploy.

A role-only step takes its lane and effort from the role and its deliverable (omit `deliverable` to take the default):

| Role | Default deliverable | files | data or media | report | outward |
|---|---|---|---|---|---|
| `investigate` | report | build/medium | build/medium | analyze/medium | — |
| `produce` | files | build/medium | build/medium | analyze/medium | — |
| `transform` | files | chore/low | chore/low | analyze/low | — |
| `combine` | (required) | build/high | build/medium | analyze/medium | — |
| `check` | report | — | — | analyze/medium | — |
| `act` | outward | — | — | — | analyze/medium |

A `combine` step must name its deliverable: `files` to merge written work, `data` or `media` to merge data or assemble media, or `report` to condense or compare results. A dash means the role does not take that deliverable. `files`, `data` and `media` need lane `build` or `chore`; `report` and `outward` need lane `analyze`, whatever set the lane. Do not restate `lane` or `effort` on a step with a role or kind. When you change `role` in an exported plan, delete the written-back `lane`, `effort` and `deliverable` too, unless you mean to keep that deliverable. When you change `deliverable`, delete `lane` and `effort`.

Each kind belongs to one role and keeps its own lane, effort and gate:

| Kind | Role | Lane | Effort | Use for |
|---|---|---|---|---|
| `mechanical` | `transform` | chore | low | renames, formatting, generated edits, commit and PR steps |
| `io-read` | `investigate` | analyze | low | fetch or read something and report it |
| `digest` | `combine` | analyze | low | condense dependency outputs verbatim; the kernel writes its task |
| `check` | `check` | analyze | medium | an inspection with a report |
| `implement` | `produce` | build | medium | ordinary edits and writing, including docs written from code study |
| `integration` | `combine` | build | high | the sole writer after parallel writers; `ownedFiles: []` |
| `architecture` | `investigate` | analyze | high | a cross-cutting judgment; its report feeds a later action |
| `adversarial-acceptance` | `check` | analyze | high | independent evidence; empty `affects` and `ownedFiles`, `evidenceFor` set |

So a kind and its role alone do not always route or gate the same way:

| Kind | Role | Kind: lane/effort | Role alone: lane/effort (default deliverable) | Kind gate | Role gate |
|---|---|---|---|---|---|
| `mechanical` | `transform` | chore/low | chore/low (files) | not judged | judged: a file change or a commit |
| `io-read` | `investigate` | analyze/low | analyze/medium (report) | not judged | report not empty |
| `architecture` | `investigate` | analyze/high | analyze/medium (report) | not judged | report not empty |
| `implement` | `produce` | build/medium | build/medium (files) | a file change or a commit | a file change or a commit |
| `integration` | `combine` | build/high | needs a deliverable | exempt | files: exempt; data/media: paths; report: not empty |
| `digest` | `combine` | analyze/low, kernel-written task | — | not judged | a role step never gets the digest task |
| `check` | `check` | analyze/medium | analyze/medium (report) | not judged | not judged with evidenceFor, else report not empty |
| `adversarial-acceptance` | `check` | analyze/high | analyze/medium (report) | not judged | same as check |

A step may give both a kind and a role only when the role is the kind's own; then only the kind is stored. The kind gate for `implement` applies to runs started by this version.

When a step ends, Bullswarm checks its deliverable. A step that did not produce it fails as `not-produced`. A build or chore step that changed no file comes back to you at once with no automatic retry. Every other `not-produced` (an empty report, a declared path missing or not written) gets one retry on the same pool in a fresh session with the failure attached, then comes back to you. `workflow resume` never reruns it: use `step rerun`, `step accept` or plan revise.

| Deliverable | Produced when |
|---|---|
| none (kind or lane only) | a build-lane step other than `integration` changed a file or made a commit; other steps are not judged |
| `files` | a file changed (the `ownedFiles`, or any workspace file when there are none) or a commit was made; a `combine` step is not judged; a workspace git cannot see (not a repository, or a folder the repository ignores) is judged only on exact `ownedFiles` |
| `files`, `data` or `media` with `paths` | every path exists at the end, and at least one was written during the step; checked without git, so a git-ignored file counts in a shared workspace; an isolated run refuses a git-ignored deliverable path at validate |
| `report` | the step's final response is not empty |
| `outward` | not judged yet |

A step with `evidenceFor`, and a `digest`, are never judged. The rule for a step with no deliverable applies only to runs started by this version; saved runs keep their original rules when resumed. "During the step" covers every attempt of the step, so a retry, resume or rerun that finds its work already done is not failed (`workflow wait` and `watch` say its deliverable was carried from an earlier attempt). A loop round is new work: an earlier round's work is never carried into it. A rerun of a step that failed `not-produced` is judged again. In an isolated run, only work from a step that succeeded counts.

An `act` step works outside the workspace. It runs on lane `analyze`, its `ownedFiles` and `evidenceFor` are empty, and its deliverable is `outward`. Its task says not to modify workspace files and not to stage, commit, stash, check out or reset anything, and to list every action it took. It is never judged by files. It may list requirements in `affects`, but the kernel never repairs a requirement an act step affects: a failing one comes back to you. It is allowed in a read-only goal, because it does not change the workspace.

Use a `digest` when three or more writers feed one reader, or a reader's inputs would exceed about 20 KB. The reader depends on the digest, not the raw writers, and receives `digestOf` links to them. No review step depends on a digest.

## Evidence: command and schema

A program step may declare up to five checks in `evidence`. Bullswarm runs them in order after the worker and after the `not-produced` gate passes. If the worker fails first, no check runs: the step's handback line and watch's failed line read `evidence not run`, and the result has `evidenceResults: null`. Otherwise every item runs unless an earlier item changed the deliverable or the run was stopped. A failed check gives `failed-evidence` and one retry on the same pool with its output attached. After the retry, the step waits for you. A failed check on an `act` step, or a check that cannot run, goes straight to you without a retry. `workflow resume` does not retry `failed-evidence`.

`evidence` is refused on a review step (one with `evidenceFor`), on a `digest` (the kernel writes its report), in a run that is not program mode, and from a dispatched planner: only the caller declares checks. So a review step and a digest take no `evidence`. Put the commands a reviewer must run in its prompt, or add a separate `check` step with `evidence` and an empty `evidenceFor`.

| Type | Passes when | Fields |
|---|---|---|
| `command` | The one-line shell command exits 0 | `cmd`; optional `timeoutSec` |
| `schema` | The file matches the supported JSON Schema subset | `file`, `schema`; optional `format` (`json` or `jsonl`) and `timeoutSec` |

`timeoutSec` is an integer from 1 to 600, default 120. A top-level action `timeoutSec` is refused. Schema files use the subset in this section: asserted keywords `type`, `enum`, `const`, `properties`, `required`, `additionalProperties`, `minProperties`, `maxProperties`, `items`, `minItems`, `maxItems`, `uniqueItems`, `minLength`, `maxLength`, `pattern`, `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `multipleOf`, `allOf`, `anyOf`, `oneOf`, `not`, and `$ref`. Ignored annotations and containers are `$schema`, `$id`, `$comment`, `$defs`, `definitions`, `title`, `description`, `default`, `examples`, `deprecated`, `readOnly`, `writeOnly` and `format`. Local `#` references work, and every `$ref` target is checked as a schema. `format` is not checked; unsupported keywords and non-local references are refused, never skipped. `jsonl` checks each non-empty line; a JSONL file with no records fails with `no records`, so a step that may produce nothing should declare a JSON array. `file: "$output"` checks the step's saved final response; one fenced JSON block is unwrapped. Run the checker by hand with `node <package>/bin/check-schema.js <file> <schema>`; put `--` before a path that starts with `-`.

Validate, launch and revise read each schema file. A refused keyword reads `…schema uses unsupported keyword …`; any other problem reads `…schema is not a supported schema ("P"): <reason>`. With `--isolation`, a git-ignored path is refused, because the isolated copy will not contain it: `…schema is git-ignored ("P"); the isolated copy will not contain it, so the check could not run`, and, for a `file` other than `$output`, `…file is git-ignored ("P"); the isolated copy will not contain it, and an isolated run copies back only files git would track`.

Each item ends with a `status` and a `why`:

- `passed`: the command exited 0, or the file matched the schema, and the deliverable did not change. A command that timed out and passed on its one rerun is `passed` with `rerunAfterTimeout: true` and `firstDurationMs` (the timed-out run); its log ends with `passed on a rerun after the first run timed out after <n>s`.
- `failed`: `exit <n>`; `timed out after <n>s` (a command that times out is run once more before it is judged, with the same limit and its own log, `…-<k>-rerun.log`; a second timeout reads `timed out after <n>s, and again on a rerun`, a rerun that fails otherwise `timed out after <n>s, then exit <n> on a rerun`, and the item records `rerunAfterTimeout: true`; no rerun after a non-zero exit, a stop, a cancel, or a change to the deliverable, and never for a schema item; on a machine whose checks run under a test-slot wrapper with a slot wait: `timed out after <n>s (check <t>s + slot wait <w>s)`); `killed by <SIGNAL>` (a crash such as `SIGABRT`, never a kernel stop, pause or revision); `could not start: <message>`; the schema checker's reason, such as `not valid: 1 error`; or `changed the deliverable: <paths>`.
- `not-run`: `not run: an earlier item changed the deliverable`, or `stopped` when a pause, revision, cancel or kernel stop ended the checks. A kernel stop leaves the step `interrupted`, and `workflow resume` runs it again. An `act` step is the exception, because its worker may already have acted: when a kernel stop or crash, `pause --now`, `step restart` or `workflow cancel` ends its checks, it comes back to you as `failed-evidence`. `workflow resume` does not rerun it, a `step restart` during its checks is refused, and `plan revise --rerun` runs it again.

A schema item that cannot be checked is split by whose fault it is. A missing or unparsable data file (`file missing: out/x.json`, `not JSON: …`) is the worker's: the item fails and the step gets its same-pool retry. A missing, unreadable or unsupported schema, or a file too large to check, is the check's: the item records `fault: "check"`, the step's reason starts `check could not run:`, and the step comes straight to you without a retry. Fix the check with `plan revise`.

Checks receive `BULLSWARM_EVIDENCE=1`, `BULLSWARM_STEP_ID`, `BULLSWARM_STEP_OUTPUT` (absolute path to this attempt's response), and `BULLSWARM_RUN_DIR`. The kernel's depth limit also applies to commands. In an isolated run, commands run in the isolated copy.

Checks must be read-only. Before the first item and after each one, Bullswarm hashes the deliverable: the step's `ownedFiles`, declared deliverable paths and saved response, plus every tracked file and HEAD in an isolated copy or for a build or chore step with no `ownedFiles` (it runs alone). A change fails the item with `changed the deliverable: …`, and the later items do not run. Untracked by-products there are recorded as `touched` rather than failed; declare a new file as a deliverable path when it must be protected. In an isolated copy, after the last item, Bullswarm removes the files the checks created and puts back untracked files they rewrote or deleted (up to 16 MB in total), so none of them is merged back. One it cannot put back is named in an attempt note, `check by-product not restored: <paths>`, and is left out of the ownership check and the merge-back. Elsewhere HEAD is not compared: when it moves while an item runs (another step may have committed), the item records `headMoved: true` as a fact and does not fail.

A command passes on its last exit code, as under `/bin/sh -c`: in `npm test | tee log` only `tee` counts, so a failing suite passes. Use `set -o pipefail;` (bash) or avoid pipes when an earlier stage must fail the check. When a command ends, Bullswarm stops its process group; a process that starts its own session (`setsid`, a daemon) is not stopped and keeps running. A `timeoutSec` outside 1-600 that reaches the runner (a hand-edited stored program) runs with the default 120. A working directory that does not exist fails the check with `working directory not found: <path>`.

Scope a command to its step. Put a whole-suite command on a step that runs alone or last, and pass `--run` or `CI=1` yourself when a test runner watches files. Run every check once before launch (`workflow plan validate --try-checks` runs each command check once in the workspace, for checks that are safe to run now) and give it a generous timeout: changing a wrong check amends the step and reruns its worker. A suite that runs longer than 600 seconds cannot be one item: split it into several items or keep it in the step's prompt. To prove finished work without rerunning it, add a `check` step with its own `evidence`; it does not rerun the work. An old kernel refuses `evidence`; pause, revise, then resume.

Each check's result is in the full `bullswarm workflow runs result <id> --json` envelope (not `--summary`) under `actions[].evidenceResults`: `status`, `exit`, `tail`, `why` and the log path. `bullswarm workflow action show <id> <step>` shows the same for each attempt under `attempts[].evidenceResults`. Each item's full output is in `evidence-<step>-attempt-<n>-<k>.log` in the run directory.

Each finished step in a new run carries a proof label. Passing checks label it `proven by command` or `proven by schema`, and a review that passes every requirement the step affects adds `review`. A step without evidence reads `proven by review` once that review passes, `review pending` at the end of the run while a review step still covers its requirements, and `finished · unproven` otherwise. A v3 step whose answer passed its schema adds `answer checked` (alone, when nothing else backs it): a well-formed answer is the worker's claim, not proof, so it never makes a step proven. A step that did not pass a check is not labelled proven. Labels are derived, not saved: runs started before this version show labels only on steps that declare evidence.

## Requirement IDs

The kernel derives requirements from the goal text. Each numbered item, `1.` or `1)` at the start of a line or inline in one line counting from 1, becomes `requirement-N` in order. A goal with no numbered items is one `requirement-1`. Number distinct deliverables in the goal to get one verdict each, and use exactly the same goal text for validate and launch.

A requirement needs no writer: coverage by `evidenceFor` alone is accepted, and evidence itself is optional. `verified` on the [result envelope](/reference/result) is separate from every action succeeding.

## Enforced rules

Validate and launch apply the same rules. A kind outside the table, a lane outside `analyze|build|chore`, or an effort outside `high|medium|low` exits 2 before anything runs. So does a role outside the six, a role that disagrees with the kind, a deliverable a role does not take, a deliverable whose lane does not fit, or a data or media deliverable without paths, and `role` or `deliverable` in a run that is not program mode.

- A goal that starts with `read-only`, or says repository files must not be modified, may not declare files to change: every `ownedFiles` must be `[]`. Each worker is asked not to change any; nothing stops one that does (see [What a worker can do](https://github.com/Bulls-Work/bullswarm#what-a-worker-can-do)).
- Kind `digest`, the kernel-written combine, needs at least one `dependsOn`, empty `evidenceFor`, empty `ownedFiles`, and no review step may list it in `dependsOn`. Only the direct dependency is checked; a review step may depend on an action that itself read a digest.
- A review step's prompt describes what to inspect only. A directive such as "return only JSON" is rejected; the kernel owns the evidence format.
- `ownedFiles` must name exact files, not a directory or a glob. Validate also refuses a pinned pool that cannot run a step.
- A deliverable path must be an exact file, not a directory. When `ownedFiles` is not empty, every deliverable path, `files` paths included, must be listed in it. An isolated run refuses a git-ignored deliverable path, because it copies back only files git would track.
- `timeBox` is a whole number of minutes from 0 to 240 and `verifyRounds` a whole number from 0 to 3; anything else, and any `repair` field, exits 2.

Exit 0 always carries `advisories`. `all-writers-high` and `docs-at-high` name an action whose effort is above what its work warrants. `requirement-unchecked` names a requirement no step lists in `evidenceFor`: the run can finish but never verify it. `suite-wider-than-files` names a step that owns files and runs a command check naming none of them (no path, glob or file-name stem among its arguments, such as a bare `npm test`): a failure elsewhere in the suite would fail a step that cannot fix it, so scope the command or move the whole-suite run to a check step. In human mode each advisory prints once on stderr; with `--json`, `plan validate` and `workflow goal` print none and carry them in the JSON as `advisories`.

## Example

Goal: `1. Add --since to runs list. 2. Document it in README. 3. Write the run records file.` Replace `<cwd>` in each prompt with the absolute workspace path; nothing is substituted at dispatch.

```json
{
  "schemaVersion": "bullswarm.workflow.program.v2",
  "actions": [
    {
      "id": "since-flag",
      "role": "produce",
      "purpose": "Add --since to runs list with a unit test",
      "dependsOn": [],
      "affects": ["requirement-1"],
      "ownedFiles": ["src/workflow/runs-cli.js", "tests/runs-list.test.js"],
      "evidence": [{ "type": "command", "cmd": "node --test tests/runs-list.test.js" }],
      "evidenceFor": [],
      "prompt": "In <cwd>, add a --since <time> flag to `bullswarm workflow runs list` in src/workflow/runs-cli.js with a unit test in tests/runs-list.test.js. Others share this tree: preserve their edits and report any file you need outside your territory. Run `npm test` and quote the summary line."
    },
    {
      "id": "readme",
      "role": "produce",
      "purpose": "Document --since in README",
      "dependsOn": [],
      "affects": ["requirement-2"],
      "ownedFiles": ["README.md"],
      "evidenceFor": [],
      "prompt": "In <cwd>, document the --since <time> flag of `bullswarm workflow runs list` in the runs section of README.md, matching the style of the neighbouring flags. Edit README.md only."
    },
    {
      "id": "records",
      "role": "produce",
      "deliverable": { "type": "data", "paths": ["out/records.json"] },
      "purpose": "Write records that match the documented format",
      "dependsOn": [],
      "affects": ["requirement-3"],
      "ownedFiles": ["out/records.json"],
      "evidence": [{ "type": "schema", "file": "out/records.json", "schema": "schemas/record.json" }],
      "evidenceFor": [],
      "prompt": "In <cwd>, write out/records.json as records that match schemas/record.json."
    },
    {
      "id": "integrate",
      "role": "combine",
      "deliverable": "files",
      "purpose": "Reconcile both edits and run the full suite",
      "dependsOn": ["since-flag", "readme"],
      "affects": ["requirement-1", "requirement-2"],
      "ownedFiles": [],
      "evidenceFor": [],
      "prompt": "In <cwd>, read both dependency outputs, resolve any shared-file requests they raised, make the README wording match the flag as implemented, run `npm test`, and quote the summary line."
    },
    {
      "id": "verify",
      "role": "check",
      "route": { "independentOf": ["since-flag"] },
      "effort": "high",
      "purpose": "Independently confirm the flag works and is documented, and the records file exists",
      "dependsOn": ["since-flag", "readme", "records", "integrate"],
      "affects": [],
      "ownedFiles": [],
      "evidenceFor": ["requirement-1", "requirement-2", "requirement-3"],
      "prompt": "In <cwd>, exercise `bullswarm workflow runs list --since <time> --json` against a fixture home with runs on both sides of the bound, check that README.md describes the flag and its accepted time forms, and check that out/records.json exists. Inspect only; try to break it."
    }
  ]
}
```

```bash
# Dry-run the program against the same contract launch will enforce.
bullswarm workflow plan validate "1. Add --since to runs list. 2. Document it in README. 3. Write the run records file." --cwd . --program plan.json --json
```

## Next steps

- [Workflows](/guide/workflows) — how to author the graph this format describes
- [CLI reference](/reference/cli) — `workflow plan` and `workflow goal` flags
- [Result envelope](/reference/result) — what a finished run returns
