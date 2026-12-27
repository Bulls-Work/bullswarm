---
title: Concepts
description: The vocabulary Bullswarm uses — pools, lanes, surplus, windows, verdicts, limits, and run files.
---

# Concepts

After this page you can read a `bullswarm pools` line or a verdict without guessing: each term below is defined where it first appears, in the order the tool uses it.

## Pool

A **pool** is one installed agent CLI, or one account of that CLI. Two Claude accounts are two pools, named `claude-code` and `claude-code:<home>`, and routing treats them as separate quota budgets. Pools come from provider plugins: `bullswarm provider list` shows what loaded, `bullswarm pools` shows what each one currently has left.

## Lane

A **lane** is the nature of the work, never a pool. `analyze` asks the worker only to read and report, `build` is implementation that edits files, and `chore` is small mechanical edits. The lane is a sentence in the worker's task, not a limit: every worker runs with your account's rights in all three lanes (see [What a worker can do](https://github.com/Bulls-Work/bullswarm#what-a-worker-can-do)). `bullswarm run` requires one with `--lane`, and the router picks among the pools whose connector declares that lane — there is no fixed lane-to-pool table.

## Role and deliverable

In a workflow program, a step's **role** says what it does — `investigate`, `produce`, `transform`, `combine`, `check` or `act` — and its **deliverable** says what it leaves behind: `files`, a `report`, `data` or `media` at exact paths, or `outward` actions such as a sent message. The role and deliverable set the step's lane and effort. A step whose declared deliverable was not produced fails as `not-produced`. Each kind (`implement`, `check`, …) belongs to one role and keeps its own routing. [Program format](/reference/program#roles-and-deliverables) has the tables.

## Evidence

**Evidence** is a command or schema check Bullswarm runs after a workflow
worker finishes. A passing check backs the step's `proven by command` or
`proven by schema` label. A v3 step whose answer passed its schema reads
`answer checked`: the answer is well formed, but it is still the worker's
claim, so it is not counted as proven. In new runs, a finished step without evidence reads
`proven by review` once a review passes every requirement it affects,
`review pending` while a review step still covers them, and
`finished · unproven` otherwise. Review remains a separate check step. A caller may accept a failed step or
failing requirement as `choice`; that records a decision, never proof.
[Program format](/reference/program#evidence-command-and-schema) explains the
check rules and result details.

## Quota pace and surplus

**Surplus** is `elapsed% − used%` for a pool's own subscription window, both numbers read from the provider's usage meter. A positive surplus means quota is piling up unspent, and quota that is not spent by the reset is lost — so the pool furthest behind its pace wins the lane. `bullswarm pools` prints it as `surplus=`.

## The two windows

Every pool has a **pacing window** — weekly or monthly, declared by its connector — and a **5-hour window**. Only the pacing window chooses who wins. The 5-hour window is a gate: at or above 75% it deprioritizes the pool when another eligible pool is behind pace, at 99% or more (`FIVE_HOUR_WALL_PCT`) the pool is not dispatched at all, and a pool with no 5-hour reading counts as having headroom. A 5-hour reading at 99% or more, or a weekly or monthly reading at 100%, keeps the pool out of every pick until that window resets. See [Routing](/guide/routing) for the clock-relative rule behind the 75%.

## Verdict

A run ends with one **verdict** object. A run is a one-step workflow, so `runId` and `shortId` name its record under `workflows/<id>/`. `ok` says whether the step passed by its facts (the exit, its deliverable, and its typed answer when `--answer-schema` gave one), and `why` and `failureKind` say what decided it. `contentUsableDespiteExit: true` is the case where the process exited non-zero but the content still passed — read it before re-running. [Run one task](/guide/run) walks through every field.

## Limits and failed pools

Bullswarm never remembers a spent or dead pool from one step to the next: nothing pauses or benches a pool. Each step, and each `bullswarm run`, routes on the live meters, so a window at its limit (5-hour at 99% or more, weekly or monthly at 100%) keeps a pool out until that window resets, and a pool that failed one step is a candidate for the next whenever its meters allow it.

A **usage limit** is a limit notice that says a usage window, a quota or a balance is spent (with or without a reset named), or a meter showing the window full. It goes to the caller: in a workflow started by this version the step comes back to you at once, with no wait, no move to another pool and no retry, and a single `bullswarm run` exits 1 (3 when every pool it may use was full before it started: then nothing ran). The pool's meter is then read again at once, so the next pick sees a window it shows at its limit (5-hour at 99% or more, weekly or monthly at 100%); when it cannot be read, the pool counts as full until its reset only when the provider named that reset or an earlier meter reading gave it. A **throttle** (too many requests, no usage window spent) backs off on the same pool at most twice (20-30 s, then 60-90 s with random jitter, or a named wait of at most 2 minutes) before it comes back to you too; it also cools that pool (only that pool) out of every other pick for 60 s or more, and the backoff waits for the cool-off to end (see [routing](routing.md)). Neither ever moves to another pool, for a step, the dispatched planner or the preflight scout. Only a workflow started by an earlier version gives them a short bounded same-pool retry, then another pool for that attempt only.

A **sign-in failure** (failure kind `auth`) gets the step's one automatic retry on a pool that does not share the dead credential: every pool in the same credential group is skipped for the rest of that step. Nothing is stored, so a later step can pick that pool again.

## Concurrency caps

`bullswarm caps` limits how many steps one caller (a lead) may have running at once. A step over its caller's cap waits in arrival order and starts when a slot frees. The slot list, the decision and the admitted mark are taken under one short cross-process lock in the caps directory, so two steps that arrive together never share the last slot, and a lock held by a dead process is broken. A caller is matched by `--caller` / `BULLSWARM_CALLER` name first; a name with no entry falls through to its herdr pane, then its launch directory, then the default cap keyed by the name. A per-pool cap is a backstop read at every pick: a pool at its cap sits out, and a step no other pool can take waits. A pool capped at 0 is closed: a step no other pool can take comes back at once instead of waiting. The pool cap is not slot-ordered, so two picks in the same instant can pass it by one. `run --no-wait` refuses instead of queueing when the slot is taken; `workflow goal --no-wait` checks only the launch.

## The run directory

Each `bullswarm run` has its own folder, `~/.bullswarm/workflows/<runId>/`. Every attempt leaves there `task-task-attempt-<n>.md`, the prompt handed to the delegate; `out-task-attempt-<n>.md`, the output it produced; and the CLI's raw capture — `stream-task-attempt-<n>.jsonl` for a CLI that streams JSON events, `stdout-task-attempt-<n>.log` for any other. The verdict's `taskFile` and `outFile` are the first two paths. In a workflow the step's id stands in place of the second `task`.

## Next steps

- [Run one task](/guide/run) — the options and the outcomes.
- [Routing](/guide/routing) — the order in which the numbers above are compared.
- [Workflows](/guide/workflows) — the same concepts applied to a multi-step program.
