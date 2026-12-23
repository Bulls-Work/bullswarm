# AGENTS.md — bullswarm

Instructions for AI agents working in this repository.

## What bullswarm is

A CLI that routes bounded tasks to whichever coding-agent CLI subscription
has the most quota headroom, paced by live provider meters, verified by
content. Published as `bullswarm` on npm.

## The redesign (2026-09, landed in 0.37.0 and 0.38.0)

The core was redesigned around facts-only mechanics, four mandatory
principles, caller-chosen options and a pattern library, for any kind of work
rather than code only. The design, the decisions taken and the staged build
plan are in `docs/design/redesign-mechanics-principles-options.md`, and draft
pattern cards are in `docs/design/patterns/`. Each release updates this file.

0.37.0 (program v3, the generic model) landed: a step is a run, and a
workflow composes steps, phases, gates and loops. `bullswarm run` is a
one-step workflow. A step passes by facts (clean exit, deliverable produced,
evidence passed, answer matching its schema), a gate waits for
`workflow continue`, a loop reruns its steps until one condition holds (at
most 5 rounds), and new work is added with `workflow add`, never by editing
the run's steps. v3 reports facts per step and has no requirement IDs,
`evidenceFor` or `verifyRounds`.

0.38.0 (the removals release, `docs/design/0.38.0-removals.md`) deleted the
mechanisms v3 replaced: the preflight scout, the dispatched planner
(`--orchestrator`), the caller-planner gap turn (`plan show`/`plan submit`),
whole-plan revise (`plan export`/`plan revise`), the v2 repair loop, the
kernel-written digest and review tasks, and the old dispatch rules. New
programs are `bullswarm.workflow.program.v3` only; a v2 program is refused
before a run folder exists. Only a run marked `programFormat: 3` is driven.
Every other saved run (v2, stage 1-3, legacy) is view-only: it stays
listable, showable and countable, and every driving command refuses it
before doing anything. Their readers and stored formats are unchanged.

0.38.12 (`docs/design/0.38.12-dry-loops.md`) adds a third condition form for
a loop's until, `{step, dry}`: the loop ends when a review round finds nothing
new, skips its other steps on a clean round, and a review with `areas` runs as
area reviewer steps that rotate (`src/workflow/dry-loops.js`). It came from a
benchmark where a loop until `review.passed` never passed and same-angle
reviewers missed bugs. The same release stops a `build` or `chore` worker
that changes no file for `BULLSWARM_WORKER_NO_PROGRESS_SEC` (failure
`stalled`, one retry elsewhere) and repeats the stale warning each window;
runs the default `claude-code` pool with `CLAUDE_CONFIG_DIR` removed so the
worker uses the keychain login the meter reads (`claudeHomeLaunch`), and with
`--strict-mcp-config` because that makes `claude` read `~/.claude.json`, whose
user-scope MCP servers a worker with skipped permissions must not start (the
flag also leaves it no plugin or claude.ai connector server; since 0.43.10
named homes get the flag too, and only a step with `connectedTools: true` on
one runs without it); and has
a retry that moves pools try the same model, then the same model family,
first, and a failure that recorded no model stays with that provider
(`retryPoolTiers`).

## Non-negotiable doctrine

1. Judge delegate output by what can be checked, never by the delegate's exit code or its own report: the content (`src/lib/verify.js`) and, when a step declares them, the command and schema evidence Bullswarm runs itself (`src/workflow/evidence-runner.js`).
2. Pace by meter surplus = elapsed% (from provider resets_at) − used%.
   Weekly/monthly windows pace; 5h windows are burst gates only (M1–M5 in
   `src/meters/framework.js`). A 5h reading at 99% or more (`FIVE_HOUR_WALL_PCT`), or a weekly or
   monthly reading at 100%, keeps its pool out of every pick until that
   window resets.
3. Provider quirks live in the provider's directory (`src/providers/<name>/`,
   `providers/contrib/<name>/`, or `~/.bullswarm/providers/<name>/`), never in
   core logic (see `docs/reference/providers.md`).
4. A spent or dead pool is never remembered across steps: nothing pauses or
   benches a pool, and every pick reads the live meters. The one fact that
   outlives a step is the 100% refusal marker a usage limit writes when the
   meter cannot be read, and it counts only when its reset was named or
   measured, never guessed (`refusalResetKnown` in `src/meters/framework.js`).
   It sits on the window the notice names, and ends early when a live reading
   shows that window began again (`namedRefusalHolds` in `src/meters/registry.js`).
   Beside it sits one plan fact: `state.strategy.planExcludedModels[pool]`,
   the models a provider said that pool's subscription does not include
   (failure kind `model-not-in-plan`). It is a fact about the plan, like its
   price, not a spent or dead pool: the pool stays pickable with its other
   models, and the record ends when the subscription changes or the operator
   turns the model back on (`src/lib/strategy.js`).
   A sign-in failure at dispatch (failure kind `auth`) is the other outlived
   fact: `state.pools[pool].authHold` holds the pool and its credential group
   out of picks for 15 minutes, then 30 and 60 for each further failure after
   it ends; a successful attempt clears it, a meter read does not, and a pinned
   pool is still dispatched (`src/lib/auth-hold.js`).
   A pool whose latest meter reading is a sign-in failure (a 401, or a 403
   its provider calls an auth error) is out of picks until a later reading
   succeeds; it is that latest reading, not a remembered state.
   Recursion depth is core-owned via env (`BULLSWARM_DEPTH`).
5. Workflow dispatches honor the same guarantees as single runs, in
   `src/workflow/v2-dispatch.js`: `BULLSWARM_DEPTH` is checked and propagated
   (`assertDepthAllowed` and `childDepthEnv` in `dispatchV2Action`), pools at
   a spent window are excluded (`preparePools`, in `dispatch-pools.js`), and a sign-in failure is
   failure kind `auth`: the step's retry skips every pool in the dead
   credential's group (`upstreamGroupOf`), a choice held for that dispatch
   only and never stored. A retry that moves pools tries the pools running
   the failed attempt's model first, then its model family, then the rest.
   When that attempt recorded no model, the model the failed pool would run
   for the tier is used; with none, pools of the same provider
   (`modelFamilyOf`) come before the rest. A named model keeps the order
   above. Pace ranks inside each tier (`retryPoolTiers`, one pick only), after the
   router's own 5-hour wall and near-limit ordering over the whole list. A step's `route`, the run's pin and the step's
   capability tier are hard filters applied before pace ranks what is left. The failure rule is one automatic retry per step (a
   process failure on another eligible pool, a gate failure on the same pool
   with the failure attached), then the caller. A refusal at start (a sign-in
   failure or a model the plan does not include, before any file change or
   tool call) is picked again at once and does not use the step's one retry,
   at most 3 times per step, only for an analyze, build or chore step with a
   retry (never an `act` or `outward` step, nor one with `retry: 0`).
   An `act` step is never retried
   once its worker started. A usage limit (a spent 5-hour or weekly window, or
   no credit left) ends the step and sends it to the caller: no wait, no
   automatic move, no retry. The pool's meter is re-read after it
   (when that read fails, the refusal marker counts the pool as full only until
   a reset the provider named or a reading measured, never a guessed one), so
   a window at its limit (5-hour at 99% or more, weekly or monthly at 100%) keeps that pool out of later steps. Finding no capable pool
   free at the pick sends the step to the caller too. Nothing waits for a
   pool inside a run, except a workflow step whose pool named a reset within 3 hours: it waits for that reset and runs again, at most 3 times (`BULLSWARM_RESET_WAIT_MAX_SEC`; never a started `act` step, never `bullswarm run`); otherwise only a transient rate limit backs off on the same pool,
   at most twice (20 s, then 60 s, or a named wait of at most 2 minutes), then
   goes to the caller.
   Only a failed step's dependents wait.
6. Review is a caller option, recorded as a fact. A check is an ordinary
   step with an `answer` and/or `evidence`, and it passes by facts only.
   Where it runs is the caller's choice through `route` (`independentOf`,
   `providers`, `pools`); Bullswarm never moves a review on its own, and
   records who reviewed (pool, model, provider) and whether that provider
   also wrote the work. A caller's `step accept` is recorded as evidence
   `choice`. Saved v2 runs keep showing their requirement verdicts
   (`evidenceFor`, `verified`) as they were recorded.
7. New goal workflows are caller-planned v3 programs in a shared workspace.
   `bullswarm workflow goal --program` executes the graph; the caller writes
   the plan (or a step whose answer is a list of steps, appended with
   `workflow add --from-answer`). File territories are advisory scheduling
   hints. A check is an ordinary step, and fixing until it passes is a loop
   the caller declares (`loops`, `until` one condition, `maxRounds` 1-5); a
   loop out of rounds ends by itself at its last round (condition not met, a dry
   loop's findings in the result; `--out-of-rounds wait` keeps the wake), a gate
   waits for the caller (`workflow continue`), and a failed step goes to the
   caller through the watcher's needs-you block: rerun elsewhere, add steps
   (`workflow add`), take over, or accept
   anyway. v3 validate refuses `defaults.verifyRounds`. `--isolation` opts
   into strict per-worker worktrees. A saved run that is not v3 is view-only
   (0.38.0): its original semantics are kept for display (`features.json`),
   and nothing drives it again.
8. Historical authored-graph runs remain visible as read-only `legacy` rows,
   and `runs show`/`result`/`watch` print a bounded summary of them. Their
   executor was removed in 0.27.0; driving commands fail closed before
   dispatch and historical run directories remain untouched.

## Development

```bash
npm test            # full suite, no network needed (meters read from cache)
npm test -- tests/router.test.js   # one or more files
node bin/bullswarm.js doctor --json   # readiness report
node bin/bullswarm.js workflow goal "Fix the failing tests" --program plan.json
node bin/bullswarm.js workflow runs   # ongoing workflow instances
node bin/bullswarm.js workflow runs --all   # including historical
# Validate a caller-authored program before launch:
bullswarm workflow plan validate "Fix the failing tests" --program plan.json
# Operate on a run by shortId (6 chars) or full runId (`wf-...`):
bullswarm workflow runs show <shortId>
bullswarm workflow runs delete <shortId> --yes
```

## Using bullswarm from another agent

If you are an agent that wants to offload bounded work via bullswarm,
read `skill/SKILL.md` — that's the agent-facing user guide: a short entry
point that links its references (`recovery.md`, `program.md`, `patterns.md`,
`operations.md`, `providers.md`) for the rest. There are
exactly two ways to start work, and the caller chooses the shape itself: one
bounded outcome goes to `bullswarm run`; parallel territories, integration,
or independent acceptance go to `bullswarm workflow goal` with a program you
author (`bullswarm workflow plan contract` returns the schema). There is no
classifier or preview step. The skill is published alongside the package and
is the canonical reference for the CLI surface.

- Tests run with an empty home folder: `npm test` (scripts/run-tests.mjs) makes
  one and drops variables that point at a real login (`CLAUDE_CONFIG_DIR`,
  `CODEX_HOME`, `BULLSWARM_HOME`, ...). Every `tests/*.test.js` imports
  `./home-guard.mjs` first, which refuses the account's real home, so a bare
  `node --test` with your own HOME fails. A script of your own that imports
  `src/` must also run with HOME set to an empty folder: only Bullswarm's own
  commands (`bin/bullswarm.js`, `mcp/server.mjs`) may read real logins or the
  macOS keychain, or start a worker CLI on them (`src/lib/login-access.js`).
- Zero runtime dependencies. Node >= 22.12 (providers load synchronously
  through `require` of ES modules). Tests must never require network:
  prime `~/.bullswarm/meters/*.json` caches with fresh timestamps if needed.
- Every verb must work non-interactively (no TTY). The interactive wizard is
  a human convenience, never a requirement.
- Version single source: package.json. Release via
  `npm run release -- patch|minor|major [--title "<headline>"]`, then push main and
  the one new tag, never `--tags` (it sends every local tag)
  — CI publishes through npm trusted publishing (OIDC), no tokens.

## Adding a provider

A provider is a directory holding `connector.json` (a pool template checked
against `src/providers/_schema.json`) and/or `provider.mjs`. First-class
providers live in `src/providers/<name>/`, contrib providers in
`providers/contrib/<name>/` (enabled per machine through
`~/.bullswarm/providers.json`), and a user's own in
`~/.bullswarm/providers/<name>/`. Start from
`bullswarm provider scaffold <name> [--from <template>]`, then
`bullswarm provider validate` and `bullswarm provider probe <pool>`. Write a
`readUsage` export only if the vendor exposes a usage API — declared meters
are the fallback, never the goal. The contract is `docs/reference/providers.md`;
the authoring method is `skill/references/providers.md`.

## Releasing

1. All tests green.
2. `npm run release -- patch --title "<headline>"` (dates `## Unreleased`
   in CHANGELOG.md, bumps package.json, creates commit + tag v*).
3. `git push origin HEAD:main`, then `git push origin vX.Y.Z` (the new tag only).
4. GitHub Actions publishes to npm via trusted publishing; verify with
   `npm view bullswarm version`.
