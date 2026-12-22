---
title: Configuration
description: The Bullswarm home directory, state.json, strategy models and rungs, local providers, and environment variables the CLI reads.
---

# Configuration

After this page you can point Bullswarm at a home directory, read what `state.json` stores, change model and reasoning rungs without guessing field names, and list every environment variable the running CLI actually reads.

Commands that read or change this home self-initialize it on first use. `--help`, `--version`, and usage errors never read, write, or migrate it.

## Home directory

The home is `$BULLSWARM_HOME` when that variable is a non-empty string, otherwise `~/.bullswarm`. Changing `BULLSWARM_HOME` moves every file below, including local providers.

| Path | What lives there |
|---|---|
| `state.json` | pools, the live decision log (latest 200 rows), `config`, and `strategy` |
| `decision-log-archive.jsonl` | append-only NDJSON archive of older dispatch records overflowed from `state.json`; readers (`stats`, `reprice`, `scorecard`, spend/forecast, task views) read archive + live together |
| `state.lock` | exclusive lock for every read-modify-write of `state.json` and `decision-log-archive.jsonl` |
| `.migrations.json` | lightweight markers (`poolRenameMigrated`, `testFixturesMigrated`) recorded once a home is verified clean or migrated so subsequent commands skip full-state scans |
| `routing.json` | a suggested per-lane order written by `setup`; dispatch does not read it |
| `providers.json` | `{ "enabled": ["command-code"] }` — which contrib providers to load |
| `providers/<name>/` | local providers (always loaded) |
| `worker-rules.md` | optional, written by you: rules for every worker on this machine, such as the command that queues test runs. Read when a step starts (its automatic retry gets the same text) and added to the task after Bullswarm's own rule (one test command at a time, no CPU or memory load on purpose), up to 8 KB. The text goes to whichever provider runs the step, so keep secrets out of it |
| `connectors/*.json` | JSON-only local providers, and the copies of packaged connectors that `setup` made before 0.29.0. An unmodified copy moves to `connectors/retired/` so the packaged connector loads. An edited copy is kept, and `doctor` names its stale fields ([Providers](/reference/providers#copies-in-home-connectors)) |
| `assignments/` | in-flight ledger that `pools` counts as `inflight` |
| `meters/` | cached usage readings |
| `runs/` | `task-*` and `out-*` files from `bullswarm run` |
| `workflows/<runId>/` | durable workflow state, events, attempts |
| `goals/<runId>/` | detached `workflow goal` launcher (`request.json`, `stdout.log`, `stderr.log`) |
| `cache/` | OpenRouter and Epoch benchmark datapacks |
| `maintenance/<job>.json` | the last result of each background job (`prune`, `reprice`): `at`, `trigger`, `ok`, and a one-line summary that `bullswarm home status` prints |
| `pricing/reconcile.json` | the automatic reprice ledger: one entry per attempt it tried (tries, next retry, outcome) plus a per-run cursor, so a second pass repeats no work |
| `pricing/transcript-index/<provider>.json` | cached transcript-store index the reprice pass updates incrementally |
| `pricing/active.json`, `pricing.lock` | the running reprice pass (one at a time); the dashboard reads `active.json` for its `pricing … older records` note |
| `calibration/<pool>.json` | meter samples attributed to runs; Home's `% measured` window share reads them |

```bash
# Initialize the home with discovered agent CLIs and write state.json.
bullswarm setup --yes
```

::: warning
`setup` prints "edit ~/.bullswarm/routing.json to change" the suggested table. Nothing in `src/` reads that file. Enable or disable a pool with `bullswarm strategy set-provider`, and change models with `strategy set-rung` or `strategy set-model`.
:::

## state.json

The file is version `1`. Every write is atomic (temp + rename). Every mutation goes through a locked fresh load, so a long `run` cannot clobber a `strategy set-provider` that happened while the worker ran.

```json
{
  "version": 1,
  "pools": {},
  "decisionLog": [],
  "config": {
    "depthLimit": 2,
    "worktreeIsolation": "agent-decides"
  }
}
```

| Field | Meaning |
|---|---|
| `pools.<name>.enabled` | whether the pool is in the routing set. Test-fixture pools are opt-in (`enabled === true`); every other pool is opt-out (`enabled !== false`) |
| `pools.<name>.quarantine`, `pools.<name>.bench` | left by 0.35.6 and earlier, which paused a pool after a usage limit or a sign-in failure; ignored now, because nothing pauses a pool any more. Routing reads the live meters instead: a window at its limit (5-hour at 99% or more, weekly or monthly at 100%) keeps a pool out until that window resets |
| `retention` | `{ enabled, workspacesDays }`; see [Retention](#retention) |
| `decisionLog` | latest 200 dispatch records (`DECISION_LOG_LIVE_LIMIT`: `ts`, `lane`, `picked`, `ok`, `why`, `wallSec`, `model`, `reasoning`, `usage`, `outFile`, `forecast`); older rows overflow into `decision-log-archive.jsonl` under `state.lock`. An older home may still hold `incumbents` and `keepOnClaude` fields; nothing reads them since 0.37.0 |
| `config.depthLimit` | recursion cap. Core sets `BULLSWARM_DEPTH` on children; callers cannot widen this via flags. Default `2` |
| `config.callerName` | left by 0.36.x and earlier; nothing reads it since 0.37.0, because every pick is made for a worker |
| `config.worktreeIsolation` | `agent-decides` (default), `off`, or `required`. Set by the setup wizard. `workflow goal --isolation` opts a run into per-worker worktrees regardless |

`strategy` is added the first time you assign models, set reasoning, or apply a refresh. Do not hand-edit `state.json` while a command is running; use the `strategy` and `provider` verbs.

## Retention

The home stops growing forever. Isolated workflow actions work in disposable copies under `workflows/<runId>/workspaces/<action>`; once a run is old and finished, those copies are the only bulk left, and they are all Bullswarm removes.

```json
{ "retention": { "enabled": true, "workspacesDays": 7 } }
```

| Field | Meaning |
|---|---|
| `retention.enabled` | `true` (default) lets the automatic background prune run. `false` turns it off; `bullswarm home prune --yes` still works when you ask |
| `retention.workspacesDays` | how many days after a run's own `finishedAt` its `workspaces/` copies are removed. A number greater than 0; default `7` |

The block is optional; an absent key takes the default shown. A value of the wrong type is reported by `home status` and pauses the automatic prune until it is fixed — a background delete never runs on a policy it could not read. Edit the block while no `bullswarm` command is running.

**What goes:** every direct child of `workflows/<runId>/workspaces/`, for runs that are `completed`, `partial`, `cancelled` or `failed`, older than the limit, with no kernel lease held. A git worktree is unregistered with `git worktree remove` before its files go, so no stale `.git/worktrees` entry is left behind.

**What never goes:** `state.json`, `goal.json`, `events.jsonl`, `result*.json`, `report.json`, `rollup.json`, every `task-*`, `out-*`, `diff-*`, `stream-*` and `stdout-*` file, contracts, receipts, workspace baselines, `history/`, `runs/`, and anything of an `interrupted`, paused, waiting, running, legacy or unreadable run. A symlinked run directory, `workspaces` directory or workspace is skipped, and a symlink inside a copy is unlinked, never followed.

```bash
bullswarm home prune --dry-run          # list what would go, with bytes; changes nothing
bullswarm home prune --yes              # remove it
bullswarm home prune --yes --days 3     # this once, with a 3-day limit
bullswarm home status                   # policy, bytes on disk, last prune and last reprice
```

Bare `home prune` only lists. The automatic prune is the same rule run as a detached background process (`home prune --auto`): it honours `enabled`, waits at least six hours after its last result, takes a one-at-a-time lock, and records what it did in `maintenance/prune.json`. It never blocks a kernel finalize or a dashboard paint.

## Strategy models and rungs

A **pool** is one installed agent CLI, or one account of that CLI. Effort tiers are `high`, `medium`, and `low`. A **rung** is one pool's model plus its reasoning level for one effort tier — the two halves you actually choose together. Rungs are a view over `state.strategy.modelTiers` and `state.strategy.reasoning`; the JSON shape did not change when the rung commands landed.

```bash
# Read every enabled pool × configured tier, with evidence and local record.
bullswarm strategy rungs
# Set both halves of one rung in one atomic save.
bullswarm strategy set-rung codex high --model gpt-5.6-sol --reasoning xhigh
```

| `state.strategy` field | Written by | Meaning |
|---|---|---|
| `modelTiers` | `set-model`, `set-rung`, `apply`, `configure` | `{ [pool]: { [model]: ["high","medium"] } }` allow-lists |
| `configuredTiers` | same | which tiers are explicit allow-lists instead of automatic |
| `assignments` | `assign` | `{ pool, model, source }` pin per tier; only `assign` makes one (`source: "user"`), and `apply` never does. A model-tier write clears the pin for that tier; see [Pins](#pins) |
| `reasoning.tiers` | `set-reasoning`, `set-rung`, `configure` | global level per effort tier |
| `reasoning.pools` | `set-reasoning --pool`, `set-rung`, `apply` | per-pool override of that global; `apply` writes one only for a suggestion that carries a level |
| `reasoning.models` | `set-reasoning --pool --model`, `configure`, the setup screen | `{ [pool]: { [model]: { [tier]: level } } }`: one pool's model on one tier, above that pool's level; a pool or tier reset clears it too |
| `recommendedReasoning` | `apply`, `refresh --apply`, `setup --yes --strategy` | `{ [pool]: { [tier]: { level, model, why } } }`: marks a `reasoning.pools` level as written by a recommendation, so it reports source `recommendation` and the next apply may replace or remove it. Any operator write to that slot, or to the tier, removes the mark |
| `excludedModels` | `exclude-model` / `include-model` | blocked from any dispatch |
| `disabledModels` | `set-model ... --tiers off` | per-pool disabled model ids |
| `subscriptions` | `set-subscription` | `{ plan, monthlyPriceUsd, includedValueUsd, quotaWindow, resetsAt }` per pool; overrides the connector |
| `policy` | `apply`, `refresh --apply`, `auto off` | auto-apply-on-refresh cadence |
| `lastReport` | `refresh` / `show` / `apply` | cached discovery report; `suggestions[tier].recommended` is the best pick now (never a pin), and `suggestions[tier].assignment` is the pin in force when the report was saved |
| `pausing` | `set-pausing` in 0.35.6 and earlier | ignored now; the command is gone, and nothing pauses a pool |

Reasoning is a separate dimension from the model: the tier chooses which model runs, reasoning chooses how deeply it thinks. Precedence per attempt: action `reasoning` field → `--worker-reasoning` / `run --reasoning` → strategy per-model (that pool's model on that tier) → strategy per-pool → strategy per-tier → connector default → nothing. `default` means append nothing and let the worker CLI decide. A level a connector cannot express is clamped down, never up.

A suggestion can carry a level. Today that happens only for a newest-generation fallback, such as `medium: gpt-6-luna · max reasoning — no gpt-6 terra yet, newest generation preferred`, or Grok's medium and low, such as `low: grok-4.7 · low reasoning — one Grok line, at each tier's own reasoning` ([Providers](/reference/providers#newest-generation-fallback-generationfallback)). `strategy apply`, `refresh --apply`, `setup --yes --strategy`, the setup wizard, and the TUI's apply key all use the same path. That path writes the level into the pool+tier slot, as `set-rung --reasoning` would, and marks it as the recommendation's. The rung then reports `max (recommendation)`. The level applies only while that rung runs the model it was recommended for. It is never written over a level you set, per pool or per tier. When a later apply no longer carries it (a `gpt-6-terra` appeared), that apply removes it, so the connector's own default for the tier applies again.

`strategy inventory --json` is the agent-readable dump of providers, models, selections, meters, rungs, and effective routes (each route carries `pin`, `null` when the pool was picked by spare quota). `strategy configure --file` applies `providers`, `models`, and `reasoning` in one validated write.

How a pick interacts with pace and 5-hour headroom is in [Routing](/guide/routing). The `strategy` verb flags are in the [CLI reference](/reference/cli).

### Pins

`strategy apply`, `refresh --apply`, `setup --yes --strategy`, the setup wizard, the TUI's apply key, and the daily auto-refresh all set each pool's rungs and pin no tier. Each dispatch then picks its pool by spare quota and runs that pool's rung model and reasoning, so `strategy routes` moves between pools as their pace changes. A tier suggestion such as `high: codex/gpt-6-astra (best now; routing picks by spare quota)` is the best pick right now, for display.

A pin sends a tier's dispatches to one pool while that pool is available. Pins are explicit only: `strategy assign <tier> --pool <p> --model <m>` makes one, marked `source: "user"`, and `strategy clear-assignment <tier>` removes it. A pin you set survives every apply and auto-refresh, and apply keeps its model on that pool's rung so the pin runs the model it names.

Versions up to 0.35.4 pinned every tier on apply and recorded each pin in `lastReport.suggestions[tier].assignment`. Such a pin has no `source`. It is sorted once, before the report that records it is replaced or dropped:

- apply has run in this home and the pin has the recorded pool and model: apply wrote it. It is marked `source: "apply"`, and the next apply or auto-refresh removes it and reports it under `unpinned`;
- anything else (a different pin, no record, or a home where apply never ran): you set it. It is marked `source: "user"` and kept, and apply reports it under `keptPins`.

`strategy show` names each pin with who set it and what removes it.

### Where the benchmark evidence comes from

`strategy rungs` and the discovery in `strategy refresh` read two public datapacks, both published as replaceable assets on the `benchmark-data-latest` GitHub Release and cached under `<home>/cache/`.

| Datapack | Source | How it is fetched |
|---|---|---|
| `epoch-benchmarks.json` | Epoch AI's benchmarking hub — the per-model, per-reasoning-level evidence behind `blended`, `$/task`, and `tok/task` | a fresh cache first, then the bundled `data/epoch-benchmarks.json` when nothing is cached yet, then the release; a stale cache or the bundled copy is the last resort, so a missing network never blocks `setup` |
| `openrouter-benchmarks.json` | OpenRouter's benchmarks and models APIs — the agentic/coding/intelligence indices and API-equivalent pricing used to recommend tiers | cache-or-network only; nothing is bundled, and a cache miss with no network yields an empty catalog |

Installed CLIs download only those two public files and never need an OpenRouter key. A model the datapack does not cover prints `no evidence` rather than an estimate.

Epoch data is used under CC BY 4.0: Epoch AI, 'AI Benchmarking Hub'. Published online at epoch.ai. Retrieved from <https://epoch.ai/benchmarks>. The schema and the refresh job are in [`data/README.md`](https://github.com/Bulls-Work/bullswarm/blob/main/data/README.md).

## Custom providers

A provider is a directory with `connector.json` and/or `provider.mjs`. Three tiers load on every start: first-class in the package, contrib listed in `providers.json`, and local under `<home>/providers/`. Existing `<home>/connectors/*.json` files keep working as JSON-only local providers. A file there that is an unmodified older copy of a packaged connector is retired instead ([Providers](/reference/providers#copies-in-home-connectors)).

```bash
# Write a local provider directory (default ~/.bullswarm/providers/<name>/).
bullswarm provider scaffold relay --from opencode
bullswarm provider validate relay
bullswarm provider probe relay
```

A local provider loads on the next Bullswarm start. A contrib provider loads only after `bullswarm provider enable <name>`. Loading is not routing: `bullswarm strategy set-provider <pool> on|off --yes` still decides whether a loaded pool gets work.

::: warning
The 2026-09-13 design discussion of a short-form `agent` / `quota` / `instances` manifest is not implemented. `bullswarm provider scaffold` writes today's full `connector.json` plus a `provider.mjs` skeleton. There is no `provider add` verb. Put pointers in `env`, never a secret.
:::

The contract (exports, `ctx`, the kit, pool fields) is [Providers](/reference/providers).

## Environment variables

These are the variables `src/` reads. Pool `env` values are merged into the child process as declared by the provider and are not listed here.

| Variable | Read by | Meaning |
|---|---|---|
| `BULLSWARM_HOME` | CLI, setup, meters, workflow | home directory; default `~/.bullswarm` |
| `BULLSWARM_DEPTH` | `src/lib/state.js`, dispatch | recursion counter. Core increments it on children. When it is already set, workers must not re-delegate. Limit is `state.config.depthLimit` (default 2) |
| `BULLSWARM_CALLER` | caps, run records | this process's caller name for the concurrency caps (`bullswarm caps`), as `--caller` gives it for one launch; matched before the herdr pane and the launch directory. A value of the wrong shape is recorded as null |
| `BULLSWARM_WORKER_SILENCE_SEC` | workflow dispatch | stop a worker that writes nothing for this many seconds. Default `3600`. The clock restarts on every byte |
| `BULLSWARM_WORKER_NO_PROGRESS_SEC` | workflow dispatch | stop a `build` or `chore` worker that changes no file for this many seconds, as `stalled` (one retry on another pool). Default `3600`; `0` turns it off. The clock restarts only on a file change (an edit in the worker's event stream, or a changed file in its workspace), so output alone does not reset it |
| `BULLSWARM_WORKER_NO_NEW_GROUND_SEC` | workflow dispatch | stop an `analyze` worker that does nothing new for this many seconds, as `stalled` (one retry on another pool). Default `3600`; `0` turns it off. The clock restarts only on a tool call that is new in this attempt (its tool name or arguments, paths made absolute, were not used before; descriptive fields like `description` are ignored), a new reply longer than 200 characters, or an edit, so a worker that re-reads the same files never resets it. Build and chore steps keep the no-progress limit above |
| `BULLSWARM_RESET_WAIT_MAX_SEC` | workflow runs | a step that ends on a usage limit whose reset the provider named waits for that reset (plus 1 minute) and runs again, while all its waits together stay within this many seconds; the run reads `waiting for its pool's usage reset · runs again at <time>` (event `action.reset_wait`). Default `10800` (3 hours); `0` turns it off. The wait is saved in `state.json` (`resetWait` on the step, status `pending`), so it survives a kernel restart, and the step holds no concurrency slot while it waits. A pause keeps the step waiting (`resume` still waits until the reset); a cancellation ends the wait and the step as cancelled. `runs show`, `workflow wait` and `step show --json` name the wait (`resetWait: { until, why }`); to run the step now, `step rerun <run> <step> --avoid <pool>` changes its route and drops the wait. `bullswarm run` never waits: its usage limit comes straight back with `retryAfter` |
| `BULLSWARM_CLAUDE_CACHE_5M` | workflow dispatch | `analyze` or `all`: a worker attempt on a claude-code pool (for `analyze`, only in the analyze lane) runs with `FORCE_PROMPT_CACHING_5M=1`, so it writes its prompt cache at the 5-minute price instead of the 1-hour price. Default `off`; any other value reads as `off`. Relies on an undocumented Claude Code variable; see [Cost](../guide/cost.md) |
| `BULLSWARM_EVIDENCE_WRAP` | command checks | an absolute path to an executable that runs each command check as `<wrap> /bin/sh -c <cmd>` (a machine's test-slot queue). Unset, relative or not a file: plain `/bin/sh -c <cmd>`. A file that is not executable is kept, so every command check fails to start instead of running outside the queue |
| `BULLSWARM_ASCII` | glyphs | force ASCII table characters. Wins over auto-detection |
| `BULLSWARM_UNICODE` | glyphs | force Unicode table characters when ASCII was not set |
| `BULLSWARM_NO_PACKAGED_PROVIDERS` | provider loader | `1` skips first-class and contrib providers |
| `BULLSWARM_DISABLE_CLAUDE_PROFILES` | claude-code provider | `1` returns only the base Claude pool, no extra `CLAUDE_CONFIG_DIR` accounts. That pool still runs its workers with `CLAUDE_CONFIG_DIR` removed, so they use the `~/.claude` login its meter reads, not the home the caller runs under |
| `HOME` | setup, integrate | expand `~` in `configDirs`; locate `~/.codex`, `~/.claude`, `~/.grok`, `~/.gemini/config` |
| `CLAUDE_CONFIG_DIR` | claude-code provider | extra Claude home used to expand account pools |
| `PWD` | runner | set to the target directory when a pool declares `spawn.cwdMode: "pwd"` |
| `NODE_TEST_CONTEXT` | provider loader, claude-code | set by `node --test`; skips local providers and extra Claude accounts unless a test injects them |
| `LC_ALL`, `LC_CTYPE`, `LANG`, `TERM`, `TERM_PROGRAM` | glyphs | auto-detect ASCII vs Unicode when the two `BULLSWARM_*` overrides are unset |

`provider probe` ignores `BULLSWARM_DEPTH` so a nested agent can still probe a CLI.

## Next steps

- [CLI reference](/reference/cli) — `setup`, `strategy`, and `provider` flags
- [Providers](/reference/providers) — author a local provider
- [Routing](/guide/routing) — how pace and 5-hour headroom use this state
