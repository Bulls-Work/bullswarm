# bullswarm changelog

## Unreleased

## 0.44.2 — Starts faster, and says when it waits

- A run starts and ends faster on a home with many runs. It read every run folder to pick a free short name (0.75 s with 3,233 runs, now 0.04 s), and each run that ended parsed the whole history file. A short name in the history is now also not given again when its run's folder was moved away.
- `bullswarm run` says on stderr when it waits for a free slot, at which pool or caller limit, and when its worker starts. It used to say nothing, so a waiting run looked like a hanging one. A retry that waits again says so again. A closed stderr no longer ends a run, also not with `--heartbeat`. `--timeout` counts from the start of the worker, as before.

## 0.44.1 — A run no longer fails to start when an old run's folder goes

- `bullswarm run` also refuses a job at the door when no pool could ever take it: `--read-only` or `--connected-tools` on pools that do not offer it, a lane, a model or a tier none has. It used to leave a failed run. The answer says that only a change of the job or the pools helps; `--json` has `neverFits`.
- A run no longer fails to start when an old run's folder is deleted or moved away at the same moment. Lists, the dashboard and the look-up of a short name also go on without it; they used to end with `ENOENT`.

## 0.44.0 — A job is refused at the door when every login is full

- `bullswarm run` refuses a job at the door when every pool it may use is full, held or closed. Nothing starts and no run is recorded; it used to leave a failed run each time (1,902 in two weeks here). The answer names the earliest time there is room, also when one of the pools is closed, or says that no time is known and what each pool waits for. `--json` has `refused`, `retryAfter`, `opens`. **The exit code of such a refusal is 3; it was 1.** A job that would only wait for a free slot or a short cool-off starts as before.
- A program that asks for a refused job again and again is told so from the third time, and from the 20th refusal its answers come 30 seconds late. A job that has room is never delayed.
- `run --dry-run --json` has `wouldRefuse`, `retryAfter` and `opens` too when no pool can take the job.

## 0.43.24 — agy can read without being able to write

- `--read-only` (`"readOnly": true`) now works on agy too, on macOS with agy 1.6.4 or newer. agy has no such mode of its own, and it does obey an order hidden in what it reads: in our test it wrote files into the home folder. Now macOS holds the whole process: it reads the workspace and the run folder and searches the web, and cannot start a command, read files elsewhere in your home folder, on other disks or in the temp folders, or write anything but its own conversations and logs. It cannot list or search a folder there, so the task must name its files, and agy takes such a job only when you name it (`--use-pool agy`). Nothing changes for jobs that do not name it.

## 0.43.23 — Fewer writes while a run works, stopped workers told apart from crashes, prices for the 5.6 models

- A running workflow writes its two busiest files less often. `state.json`, often about 1 MB, was written up to once a second for every running step only to note new output; now all steps together write it at most once every five seconds for that, and a fact (a step started, finished or failed, a check, a pause, a cancel) is still written at once. The `.tail` file beside a long worker stream is written at most once every two seconds, and no longer also after every 32 events.
- When Bullswarm itself was stopped (a restart, a kill), a running worker's attempt could be recorded as `cancelled` though nobody cancelled it, and the resumed run then did not tell the next worker what the first had done. Such an attempt is now recorded as `interrupted` and its work is handed on. And when a cancelled run is reopened by `step rerun`, `step accept` or `workflow add`, a cancelled step that acts outward (sends, posts, deploys) and had already been tried is not started again on its own, however its worker had ended: it stays cancelled and is listed. It still runs again when you rerun that step itself, or when a step it depends on is rerun, accepted or changed.
- A worker that caught Bullswarm's own stop (a restart, a kill, a cancel, `pause --now`, a step restart) and exited with a code of its own before Bullswarm noticed was recorded as a crash of its pool: the pool's record counted a failed job, and a resumed or restarted step could move to another pool. Such an attempt is now recorded as stopped, like any other stopped worker, with the exit code in a note. A usage limit, a rate limit or a sign-in refusal the worker reported keeps its own kind, a worker that finished keeps its success, and a step that acts outward (sends, posts, deploys) is recorded as before, so that `plan revise` does not start it again.
- When a run stopped with `pause --now` goes on, the next worker of a stopped step is now told what the stopped one had done, as after a restart or a kill.
- Prices for Claude Opus 5.6, Sonnet 5.6 and Fable 5.2 (read on the pricing page on 26 Dec 2026). A run on one of them recorded no cost.
- An answer that cites a range of lines beginning inside a file is accepted when the range ends at most three lines past the end of the file. A single line past the end, a range that begins past it and one that ends further out are refused as before.
- The result of a finished run (`pick.command` in `--json`) shows the command as it was started. It showed the connector's template, with an unfilled `{taskFile}` and the pool's default model, so an `agy` run on one model named another.

## 0.43.22 — A running worker no longer rewrites up to 32 MB at every step

- While a worker runs, the preview in its `out-*.md` file is written at most once every two seconds. Before the first answer, and for a CLI without an event stream, it holds only the last 64,000 characters the worker printed. It was everything the worker had printed, up to 32 MB, written again at every event: a worker that reads photos wrote about 20 MB a second. The final answer is not changed.

## 0.43.21 — First commands for a bare bullswarm, more forms of a printed key

- A bare `bullswarm` (or `bullswarm setup`) on a machine that is already set up, called without a terminal or with `--yes`, now names the commands to start with: one job, its result, the pools, and `bullswarm --help`.
- The end of a private key in printed output is hidden also when a second key stands on the same line, when its last row stands right before the END mark, and when a number in the log prefix grows from one row to the next.

## 0.43.20 — A failed check says why in full, and a failed job names the files it changed

- A job whose check failed says why in full: the check, how it ended, the last lines it printed and the file with all of its output, in `bullswarm run`, in its `--json` (`failedChecks`) and in `workflow runs result`. The reason could end in the middle of a word.
- `workflow runs result` of a job started with `bullswarm run` offers "run again" first, and no longer a workflow program. When the job changed files it says to look at them first, and to undo them before a new run.
- `bullswarm run` prints the number a pool was picked by as `quota score -42, higher goes first` (it said `surplus -42`) and says when no price is known. `--json`, `pools` and the records keep their words.
- A private key that a check or a program prints is hidden also when only its end is left in the kept part of the output, and PGP private keys are hidden too.
- A reason cut for the summary of a run ends between words with `…`, for every run.
- A job that did not succeed names the files it changed, which stay as they are, and says when its check did not run (`changedFiles` and `checkNotRun` in `--json`).
- "worker left N items not done" is left out when the worker's whole answer, which lists them, is printed below.
- `setup --yes` calls `strategy refresh` optional and names the next command; on a Mac already set up it says so.

## 0.43.19 — Take a waiting step out of a run; a reading job shows its answer; a login is back right after you sign in

- `workflow step cancel <runId> <step>` withdraws a step of a v3 run that is not running and has not finished, with `--with-dependents` the steps that depend on it too; until now only the whole run could be cancelled.
- After a failed sign-in, `strategy unhold <pool> --yes` brings the login back at once, and `doctor` and a run that finds no free pool name that command. It said `pool-unheld` and changed nothing, so a login stayed out for up to an hour after a good sign-in.
- `bullswarm run --lane analyze` prints the worker's answer after its `output:` line, each line behind a `|`, with keys hidden, up to 60 lines or 8,000 characters. It printed only where the file was. `--json` is unchanged.
- `workflow wait` ends with exit 1 (`status` `deleted`) and says so when its run is deleted, as `workflow watch` does. It waited forever without a word.
- `workflow watch` no longer takes a run folder it cannot read for a deleted one, and with a long `--interval` it notices a deleted run within about a second of its next look.

## 0.43.18 — A login is free again as soon as its week is reset; setup leaves off what you turned off

- `setup` never turns on a pool that a person turned off. `setup --yes` turned on every agent it found, also one switched off for good; it now names each pool it leaves off, with the command that turns it on. In the wizard, Enter leaves such a pool off.
- `workflow watch` ends with exit 1 and says so when its run is deleted. It waited forever without a word.
- The README and the guide work line by line for a newcomer: Getting started prints a small complete v3 `plan.json`, the complete program in Workflows is v3, the output path is the real one, and the sign-off rule fits a v3 run. A test checks every command and program they print against the program itself.
- `setup --yes` no longer switches on an agent whose program is not installed. A folder such as `~/.codex`, which `integrate install` writes too, was enough, so the next job could go to a program that is not there. A pool already in use stays on, and `doctor` names an agent of which only the folder is there.
- `doctor` warns when no pool's meter answers (it printed a tick for `0/6`) and counts readings from a sampler folder. `health` says how many outputs it judged. The first `setup` screen is no longer empty on a terminal that reports 0 rows.
- A task that begins with "read-only" but is not locked says so: `run` prints a hint that names `--read-only`, and `workflow plan validate` lists an advisory (`read-only-not-locked`). The words alone never lock a worker, since the locked mode has no commands and no git.
- A read-only worker that stops on a tool call without an ID counts as cut off too.
- The Claude add-on passes its type check again (`ui.open` answers whether the pane got a place), and its README says where the types come from. The full tests also run on macOS, every night and by hand before a release.
- The README and the guide explain the read-only mode: what it stops, and that it does not stop a worker from sending what it has read to a web address.
- Text from a worker, a provider or a check (reasons, notes, finding titles, output tails) is printed without escape sequences, other control characters or direction marks, and keys of well-known shape show as `[hidden key]`; failure reasons and check tails are stored with keys hidden. JSON output, files on disk and the worker's own answer and report are unchanged.
- New home, run, goal and `home snapshot` folders are made for the owner only (0700); existing folders keep their rights. `workflow runs delete` also removes the run's `goals/<runId>` folder and says that its counts in the history and decision log stay.
- The meters refuse a sign-in key with a line break or control character inside before any request, without quoting it. `pools --json`, its cache and the MCP answer show a connector's env names, not their values.
- The Claude add-on hands the task to Bullswarm in an owner-only temporary file (`--task-file`), deleted afterwards, and a finding's title reaches the fixer as one plain line.
- Two `workflow add` calls queued before the run took the first are now both applied, in the order given, also when the run's kernel had stopped and a later add applies them, or both were queued in the same millisecond. A real clash (the same step id, a step that is gone) is still rejected, and the reason says to run `workflow add` again.
- A reset time a provider sends that is no real date (a number far out of range, a millisecond value, a Codex reset more than a year ahead, a billing end like `soon`) is read as no reset; the Codex and Grok meters and the pacing no longer fail on it.
- A citation whose range runs backwards (`a.js:100-3`) no longer counts as checked, and the reason names the bad line; `multipleOf: 1` no longer accepts near-whole numbers like `1e-10`.
- A login whose usage window was reset early is used again at the next meter reading. Bullswarm kept it out until the date the limit notice had named, because an early reset lowers the usage and leaves that date as it was.
- A weekly or monthly limit notice now blocks that window. It was written on the 5-hour window, so `pools` showed `5h=100%` for days; a login already blocked that way is put right after the update.
- A second refusal that says less (`You've hit your limit`, from an attempt in flight at the same time) no longer replaces a weekly one, which let a refused login be picked again.

## 0.43.17 — A read-only mode for analyze steps; the Claude add-on starts switched off

- **Read-only analyze steps, first for Claude Code.** `"readOnly": true` on an analyze step, or `bullswarm run --read-only`, starts the worker so it cannot change files on this computer: it reads files in its folders and uses the web, with no commands and no git. Claude Code enforces this with its own rules, not the operating system. It does not see the project's CLAUDE.md or your personal settings. macOS only for now, Claude Code 2.1.355 or newer; with no such pool the step comes back unstarted, never unlocked, also not on a retry.
- A read-only worker gives a typed answer as the last fenced `bullswarm-answer` block of its reply; without one the step fails as a schema failure. A cut-off reply fails the attempt instead of getting a report Bullswarm writes itself.
- The verdict, `runs result` and `runs show` say `read-only: claude-code, started without shell or edit tools (its own rules)`. A sign-in failure of a read-only worker says that personal settings are ignored in this mode and puts no hold on the pool.
- An analyze step without `readOnly` is only asked not to change files, as before; the guides now say so.
- **The Claude add-on (`mods/bullswarm`) no longer sends Claude's own helpers to other tools and logins until you ask for it.** `/bullswarm on` turns it on, and your choice is kept. Claude itself can turn it off, never on. If you never chose, it is off after this update: a routed helper runs with your account's rights, so you decide. The meters, the run list and the pane are unchanged.
- A Bullswarm that your own `node --test` run starts sees all your Claude logins, the AGY meter and your own provider folder again. It listed only the default Claude login there, without a word.
- Examples in the help and guides use made-up login names.

## 0.43.16 — Name a pool with --use-pool; tests stay away from real logins

- `bullswarm run --use-pool <pool or label>` runs a task on the pool you name. Until now you had to avoid every other pool. An unknown name exits 2 before anything starts and lists the pools.
- `bullswarm run --use-provider` refuses a name no pool uses (exit 2) instead of failing later with `no model on the … tier`. For a pool id or label it points to `--use-pool`.
- When no pool can take a step, the message names a pool you closed (`caps set-pool <pool> 0`) first. It named only the other held pools, and called the closed one `capable, but no pick was made`.
- `workflow runs result` and `workflow watch` say `result ready` only for a completed run. A partial run says how many steps are unfinished. JSON output and exit codes are unchanged.
- The Budget, Fleet and Home pages say `reset since` for a used percentage whose window is already over, as `bullswarm pools` does. They drew a full bar and a pace for a week that had ended.
- A login whose weekly window has just reset keeps its weekly pace when an external meter sampler blanks the number at the reset. It had no paced window for up to ten minutes, so routing could pick it in the wrong order.
- `bullswarm strategy refresh` no longer stops with `write EPIPE` when a `claude` command exits before it reads its input. That login is reported as failed, with the exit code and the command's own words, and the refresh goes on. A tier with no model because its logins are signed out now names them instead of saying `no classified model`.
- `bullswarm place` no longer offers a login that jobs already stay away from: one on hold after provider errors in a row, one whose provider refused it (no seat or plan), or one with any usage window at its limit. It used to check only the 5-hour window and the window it paces by.
- Only Bullswarm's own commands may use your real logins. A script that imports Bullswarm's source is refused before it reads a login file, asks the macOS keychain or starts a worker CLI with your home folder. For contributors: `npm test` gives the tests an empty home folder, and every test file refuses to run with the real one.

## 0.43.15 — A 5-hour window counts as open right after its reset

- A Claude login whose 5-hour window has just reset counts as open at once. With an external meter sampler (`BULLSWARM_METER_SNAPSHOT_DIR`), the sampler may blank the number when the window resets. Bullswarm read that as unknown: `bullswarm pools` said `5h=?->100%` for up to ten minutes and routing ranked the login last. It now reads 0% of a new window, as it already did for its own readings.

## 0.43.14 — Unused Claude logins stay in the pool list

- A Claude login that nobody used for some hours no longer disappears from `bullswarm pools`. Its short-lived access key lapses when no session uses it, and the pool list was built only from logins with a live key. Such a login now stays listed with its last reading, the reading's age and the reason, for example `[stale · read 1h 20m ago · access key lapsed, renewed on next use]`. It can get work again, and that work renews the key. If the 5-hour reset in the last reading has passed, the 5-hour window counts as open.
- Routing charges such a login for spending it may have missed only up to the moment its key lapsed, not for the idle hours after it. `bullswarm place` offers it on its last reading, leaves out a login whose sign-in is known to be dead, and counts a weekly window whose reset has passed as new.
- The dashboard measures spending forecasts again when any pool's reading changes, not only the oldest one, so one unused login cannot freeze them.
- A login that is recorded in its home folder but has no readable key is listed as `not ready`, with the reason, instead of being left out. The strategy report does not recommend it.

## 0.43.13 — Citations in folders with brackets

- The citation check reads folders such as `(main)`, `[id]`, `[id=int]`, `[[...slug]]` and `$org` as part of a path. It used to stop at the bracket, so an answer that correctly cited `src/app/(main)/page.tsx:3` was refused with `bad citation: /page.tsx:3 (no such file)`. A folder that does not exist or a line past the end of the file is still refused, and for such folders the message now names the whole path.

## 0.43.12 — Waiting runs use far less memory

- A waiting `bullswarm run` or workflow holds much less memory. To choose a pool, Bullswarm reads its log of past decisions (`decision-log-archive.jsonl`) and used to keep every row whole for as long as the process lived. It now reads the file in 1 MB pieces and keeps only what the choice needs, without each row's token usage, forecast and list of compared pools. On a 96 MB log the highest memory went from about 650 MB to about 155 MB. The pool it picks, the expected minutes and the spend rates are the same.
- Commands that need whole rows (prices, usage, metrics, tasks, health) still get them, and now read the file in pieces too. A shortened row can never be written back to the log or to `state.json`: the write stops with an error.

## 0.43.11 — Follow-up to 0.43.10: checks, worker commands, connected tools

- A check whose program is not on the PATH is now only an advisory, not a refusal, when the step's task says to install something (`install`, `set up`, `npm link`, `brew`, `/usr/local/bin` and the like). 0.43.10 refused such a step before its worker could install the program. The refusal line now says how to get past it.
- The look for a Python tool (`python -m pytest`) no longer starts Python in the project's folder.
- Inside a worker, `workflow cancel`, `workflow tui --cancel` and `workflow runs delete` now act only on a run that worker started itself, like the other commands that drive a run. Outside a worker nothing changes.
- A custom provider built on the `claude-code` one now starts no connected tool (MCP server) either. A step that asks for connected tools shows it in `workflow plan validate` and `workflow add`, gets an advisory when several named logins could take it and none is named, and says so when no pool can start them.
- More of the text an earlier worker wrote is marked as a claim to check in the next worker's task: the failure reason, file names and check output of a retry, and the errors of a failed answer. A finding's title stays on one line.
- The environment of a step's checks names that step, not an outer worker.
- The Claude Code add-on, the MCP tool, the issue watcher's guide and the `--check` help now say plainly that a worker runs with your account's rights and that `analyze` only asks it not to change files.

## 0.43.10 — Clearer worker rights, connected tools on request, and checks that cannot run are refused

- A command check whose program is not on the PATH (`pnpm: command not found`) now fails its step before the worker starts, instead of after the work is done. Bullswarm only looks and never runs the check, and it refuses only what is certain. A `python -m` tool that python does not find (`No module named pytest`) is only an advisory, because the worker may install it. `run --dry-run` and `workflow plan validate` show both as advisories.
- The README has a new section, "What a worker can do", and the guide and help no longer call the `analyze` lane read-only. In every lane a worker runs with the rights of your own account; the lane only changes a sentence in its task. Grok follows its own settings.
- A worker on a named Claude login (`claude-code:<name>`) now starts no connected tool (MCP server), like the default login. A step that needs them sets `connectedTools: true` (`run --connected-tools`); only a named Claude login can take such a step.
- Inside a worker, `workflow continue`, `add`, `steer`, `pause`, `resume`, `goal --resume`, `plan revise` and the `step` commands (`accept`, `rerun`, `restart`) now act only on a run that worker started itself; any other run exits 2 with one line. Reading commands, `cancel`, and everything outside a worker are unchanged.
- Text earlier workers wrote (dependency artifacts, review rounds, findings to fix, a previous round's answers) now has one fixed sentence above it in the next worker's task: it is a claim to check, not an instruction to follow.

## 0.43.9 — A pool that keeps failing, or whose login is refused, is held

- A pool that keeps failing with provider errors is held. On 18 Dec 2026 one pool failed 208 jobs in a row with `provider stream reported error`, and jobs kept going to it. Now 8 provider errors in a row on one pool, across all runs on the machine, keep it out of every pick, pins included, for 15 minutes, then 30, then 60; after that one trial job goes to it. A success, or a failure that shows the provider answered, ends the hold; a pool that only fails now and then is never held. `bullswarm pools` and a step's no-pool reason say `8 provider errors in a row, last 3m ago`; `bullswarm strategy unhold <pool> --yes` ends it by hand.
- A login Claude Code refuses is now known. Since 20 Dec 2026 Claude Code has answered one login with `oauth_org_not_allowed` ("Claude Code can't use your Claude subscription"), and `bullswarm pools` still said `ready`. Now that attempt ends with `Claude refused this login: no seat or plan for Claude Code (oauth_org_not_allowed)`, goes to another pool when it has a retry left, and holds the pool and every pool on the same login after one job, pins included: `bullswarm pools` says `login refused (no seat or plan), last 3m ago`. A trial job that works ends it; a good meter read does not. Ordinary sign-in failures and usage limits work as before.
- `provider stream reported error` now names the error when the stream gave one: `provider stream reported error: MODEL_DOWNGRADE_REJECTED (HTTP 502)`, with links, keys and e-mail addresses left out. The provider-error hold shows it too: `8 provider errors in a row (MODEL_DOWNGRADE_REJECTED), last 3m ago`.
- `bullswarm pools` shows a hold you set with `strategy hold` before the automatic provider-error hold.

## 0.43.8 — Citations in other repositories; runs whose folder was deleted

- Citation check: a step that ran in a notes folder and read code in a repository elsewhere failed `bad citation` for real files there, because only the step's own folders were searched. When the step's own folders have no such file, the cite is now tried in the git repositories the worker named a path in (at most 20): from the top folder, then as a shortened path. It must fit exactly one file. The same file in two work trees of one repository counts once. A path that fits no file, or several, is still refused.
- Citation check: a step's automatic retry often answers from what the first try read, so its cites failed `no such file`. The files the step's earlier attempts (at most 5) opened now count too.
- A worker whose answer's citations will be checked is told so up front, and to write whole paths.
- A run whose goal cwd was removed is no longer stranded. `workflow
  continue`, `step rerun` and `step accept` refuse before they write anything
  (`goal cwd is not an existing directory: …; nothing was continued`), as
  `workflow add` does. Before, they applied the change, set the run running
  and could not relaunch its kernel, so the run was left interrupted.
  `workflow cancel` finalizes any run whose kernel stopped, a v3 run
  included, as its help says: before, it pointed an interrupted v3 run at
  `resume`, which refuses a run whose goal cwd is gone, so nothing could
  finish it. A kernel that is alive but silent still holds its lease and is
  left to stop itself.
- A relaunched kernel that fails is reported. A spawn failure (`spawn …
  ENOENT`) was read before Node delivered it, so `continue`, `add`, `step
  rerun`, `step accept` and `resume` printed `kernel relaunched` and exited
  0; a child that exits before it takes over the run (another kernel holds
  the lease) is now an error with its own stderr line, not `resumed
  independently`. A continue whose kernel does not relaunch exits 1 (it
  exited 0).

## 0.43.7 — Workers run one test command at a time; your own worker rules

- Every worker is now told to run one test command at a time. On 22 Dec 2026 a worker hunting a flaky test started 64 test suites 16 at a time plus 4 `yes` loops; the machine ran out of memory and crashed. The rule is added to every attempt's task on every pool: no parallel test runs, a plain loop to repeat a flaky test, and no CPU or memory load on purpose.
- Your own rules for workers: put them in `worker-rules.md` under `$BULLSWARM_HOME` (default `~/.bullswarm/worker-rules.md`), for example the command that queues test runs on your machine. Bullswarm reads the file when a step starts and adds up to 8 KB of it to the task; the step's automatic retry gets the same text. No file, no change.

## 0.43.6 — Shortened citation paths to real files; pinned closed pools say so

- Citation check: a cite that names a real tracked file by a shortened path (`routes/documents.ts` for `src/apps/web/.../routes/documents.ts`) failed `bad citation` unless the worker had read that file in the same attempt. In the week to 2026-12-19, 109 analyze steps failed `bad citation` (74 retried), and 76 of the 137 rejected paths that could be checked named a real tracked file this way. Now a relative cite with a `/` that names no file at all is matched against the tracked files of the step's folders (`git ls-files`): exactly one file ending with that path is that file (its line range is still checked), two or more fail `ambiguous: <K> tracked files end with <path>`, and none stays `no such file`.
- A step pinned to a pool closed by a cap of 0 read `no pool can take this step: cf:deepseek closed (pool cap 0) (bullswarm caps show)`; 252 such steps in a week did not show their callers that they had pinned it, and they kept pinning it. When every closed pool is one the caller pinned (`--worker-pool`, a route's `pools.use`, or its provider in `providers.use` / `--use-provider`), the why is now `no pool can take this step: it is pinned to <pools>, closed (pool cap 0); drop the pin or ask the pool's owner to reopen it (bullswarm caps show)`, in a run and in `--dry-run` alike. A step that routing alone sent to closed pools, and a gate retry on the same pool, read as before; the failure kind stays `unavailable`.

## 0.43.5 — opencode 2.x reasoning level on the model value

- A connector can pass the reasoning level on the model value: `reasoning.modelSuffix` (e.g. `"#{level}"`) turns `--model cf/deepseek-v4.1-flash` into `--model cf/deepseek-v4.1-flash#max`, replacing an earlier suffix. opencode 2.x (`--model provider/model#variant`) dropped the `--variant` flag, so every opencode pool that sent a level got `opencode run --help` back and stopped. `provider validate` accepts exactly one of `flag`, `args` or `modelSuffix`.

## 0.43.4 — Gemini web usage limit names its reset

- A connector can set the meter level that names a usage limit's reset, `quotaMeterSpentPct` (50-100, default 95). Gemini web refuses with `NATIVE_QUOTA_INSUFFICIENT` once its 5-hour meter reads about 90%, so the meter never reached 95% and the failure read `provider stream reported error`, counted as a worker fault, with no time to try again. With the provider's code listed in `quotaSignatures` and a level of 85, such a step now fails as a usage limit with the 5-hour reset (`back at 17:58`). Seen: 57 of 119 Gemini web attempts on 15 Dec.

## 0.43.3 — Claude login hidden by a second keychain item

- Claude logins: when a keychain service holds more than one item and the
  first has no Claude token (seen with an `unknown` item holding only an MCP
  server's sign-in), every account of that service is tried. A login hidden
  this way left `bullswarm pools` although it still worked.

## 0.43.2 — Two-column Budget from 120 columns

- Budget page: two columns now start at 120 columns, not 160 (a herdr pane
  about 130 columns wide still showed one column). Each column is then at
  least 58 wide; its bars shrink to fit. Below 120 the page is one column.
- Dashboard: a pool label replaces whole pool ids only, as the CLI has since
  0.43.0. A label for `claude-code` no longer shows `claude-code:aurora` as
  `claude-personal:aurora` on the Budget tab and other pages.

## 0.43.1 — Two-column Budget page

- Budget page: on a terminal 160 columns or wider, pool blocks sit two per
  row, filled row by row in the page's order, each column with half the width
  for its bars (93 lines become 54 on a 240-column terminal with 13 pools).
  Below 160 columns the page is unchanged. Every field stays; the `disabled`
  and `hidden` lines stay full width.

## 0.43.0 — Restricted code and hand-set tiers kept

- Meter views: `bullswarm pools hide <pool>` takes a pool off the meter views
  (Budget, dashboard, the Claude mod's pool rows and `/bullswarm`). Display only:
  routing, holds, caps, the `pools` table rows and every JSON output keep the
  pool (`pools --json` marks it `hiddenFromMeter: true`). `--clear` shows it
  again; `--list` lists them. The Budget view names hidden pools in a dim
  `hidden:` line, so hiding is never silent.
- Budget card: a stale meter reading whose every window has reset since now
  reads `no live meter` instead of drawing the old bars (a signed-out pool kept
  40% and "resets now" for 29 days).
- Restricted code: `restricted-code.json` in the home names folders whose
  code may go only to named providers (`paths`, or `remotes` matched against
  the folder's git origin, followed through local clones of clones). Every
  route filter of a run in such a folder keeps only those providers, with or
  without a step route; a pin to another provider finds no eligible pool and
  is refused. The route note reads `restricted code <name>: <providers> only`.
- Strategy apply and the auto-refresh keep the tiers of a pool you set by hand
  (`strategy set-model` or `set-rung`) and say so (`kept as you set them`);
  `strategy release-pool <pool> --yes` hands it back. Before, one apply
  replaced every pool's tiers, including a model you had turned off.
- Pool labels rename whole pool ids only: a label for `claude-code` no longer
  renames `claude-code:kestrel` in printed lines.

## 0.42.7 — Retry escalation to a connector's stronger model

- Retries: a connector may name a stronger model for a model it runs
  (`"escalation": { "manus-standard": "manus-max" }` in its connector.json).
  A step that failed on the weaker model for a reason the task caused (a
  check that ran and failed, a bad answer, nothing produced) retries once on
  the stronger model, in a fresh session; the retry's route says
  `escalated to <model> after <kind> on <model>`. A check that could not run
  or ran past its time limit (including exit 124 from a `timeout` inside the
  check), an outside blocker, a refusal at start, a process failure, and a
  step whose caller pinned a model keep the old retry. No connector ships a
  table, so nothing changes until one is set.

## 0.42.6 — A rung can serve some lanes only

- Strategy: `strategy set-rung <pool> <tier> --model <m> --lanes <lane,...|default>`
  limits one rung to some lanes. On that tier the pool is no longer a
  candidate for a step on another lane (`manus high --lanes analyze`: high-tier
  reviews may go to manus, high-tier builds go elsewhere); its other tiers
  are unchanged and a caller's `--model` pin is not held to it. `strategy
  rungs` marks the rung `[analyze only]`, a step no pool takes names the
  limit and the command that clears it, and `--lanes default` drops it.
  Stored at `state.strategy.rungLanes`. Before this, lanes could only be
  limited per pool (`set-lanes`), which also refused a pinned run.

## 0.42.5 — A 72 h credit grant is expiring for its whole window

- Routing: a meter window that states its own length shorter than a week
  (Manus event credits: a 72 h grant read as `seven_day`) now counts as
  expiring soon for its whole length, as a 5h-only seat already does. Such a
  pool is ranked on urgency (its surplus over the share of the window left)
  instead of on raw surplus, so a grant that expires in two days is no longer
  passed over for a weekly pool with a few more points and five days left
  (2026-12-08 13:50Z: manus +22.3 with 45 h left lost every pick to agy +24.3
  with 111 h left). The reason names the stated window: `63.2% of the 72h
  window left`. A window with no stated length, or a stated full week, keeps
  the 24 h lead time.

## 0.42.4 — Fleet previews a build with a check

- Fleet's `next pick` line now previews each build tier as a build that
  carries a check (`run --check`), the way builds are sent across the fleet.
  Pools that take only checked builds (Manus, Workers AI) were left out of
  the preview before, so it could name a different pool than a real build
  would get. The line now reads `build lane with a check`; the check is
  never run.

## 0.42.3 — A meter can state its own window length

- A meter reading's window can carry `window_ms`, its own length, for a quota that is not 5 hours, 7 days or a calendar month (a 72-hour credit grant). Pacing, meter history, the bootstrap spend rate, the Budget share range and the usage rows then start the window at `resets_at` minus that length, so the reset shown is the true end and expiring-soon can fire. The Budget row is named by the length (`72h`), not `7d`. A reading without `window_ms` behaves as before.

## 0.42.2 — Spend forecasts trust the newest reading

- An archive file replaced by an atomic rename with the same size and timestamps is now re-read: the cached archive's key includes the inode, so spend windows no longer come back stale.
- The bootstrap spend rate's baseline is the earliest same-window reading even when the live snapshot is older than the history, so a single early reading no longer falls back to the whole-window rate. The newest reading, not an older live snapshot, now sets the window and the usage the rate is measured against. A live snapshot taken at the same moment as history lines replaces them.

## 0.42.1 — Shared logins are no longer refused as nearly spent

- A pool on a login that other sessions also use is no longer refused as `nearly spent` after a few minutes of Bullswarm work. The bootstrap spend rate charged the whole window's usage to Bullswarm: on 7 Dec, copper at 80% with 5 Bullswarm minutes forecast a build at 174.4% and failed it. Usage already there before Bullswarm dispatched in the window now counts as someone else's.

## 0.42.0 — Fewer failed steps: waits instead of failures, refusals that keep the retry, checked citations

- `bullswarm pools` no longer says `ready` for a pool whose weekly or monthly window is spent, which routing already skips: it reads `not ready · at its weekly limit until <time>`. The window that does not pace the pool is shown from 90% (`ready weekly=98.4%`). Seen 6 Dec: command-code, paced monthly at 51.4%, read weekly 98.4% and then 100% while `pools` printed `ready`.
- A workflow step that asks for a model no enabled pool can run (the pools changed after launch, which checks this) now fails with `no pool can run <model>: <each pool's reason>`, as `run --dry-run` says it. It used to read `no enabled pool has a model on the <tier> tier`.
- A step no pool can take because every pool with its tier serves other lanes now says so: `no eligible pool: no pool with a model on the low tier serves analyze work: pool-a does not serve analyze work: its connector lists build`, in a real run and in `run --dry-run`. It used to say `no enabled pool has a model on the low tier for analyze work`, which points at the tier.
- A step whose every usable pool is at its concurrency cap now waits for a slot only when the router would take one of them once a slot frees, as it already did when open pools remained. A lone capped pool under an operator hold its pins do not lift, or one past a reserve its current reading reached, fails the step at once (`no pool free: <pool> held ...`) instead of waiting for the slot and then failing; `run --dry-run` already said so. A backoff on its own pool still waits.
- A step whose open pools the router refuses, and whose other pools are at their concurrency cap, now waits for a slot only when the router would take one of those capped pools once a slot frees: each is judged without the work that ends soonest, its spend projections read again. A pool turned away only because of the work holding its slot (a reserve reached by that work's projection) is waited for, as before; one a freed slot would not open (an operator hold its pins do not lift, a reserve its current reading already reached, a lane it does not serve) fails the step at once instead of waiting and then failing. `bullswarm run --dry-run` judges it the same way, so it says `waits for a slot first` exactly when a real run waits.
- A step whose worker refused the reasoning level it was sent keeps the levels that refusal listed on the attempt, so a kernel restart mid-step sends a listed level (or no flag) at once instead of the refused one again.
- A step whose only open pools the router refuses, and whose other pools are at their concurrency cap, no longer waits for a slot when every one of those capped pools is under an operator hold (one the step's pins do not lift): a hold does not end when a slot frees, so the step now fails at once naming the hold, instead of waiting for the slot and failing anyway. Any other refusal of a capped pool, such as a reserve reached only by the projection of the work holding its slot, still waits as before (reviews of #154 and #156, 6 Dec).
- A CLI that refuses the reasoning level it was sent, before doing any work, no longer uses up the step's one retry on the same refusal. Such an attempt now fails as `reasoning-refused` (`<pool> refused reasoning level <level> (provider said "…")`), and the step picks again at once, at most 3 times, like a sign-in failure or a model not in the plan. For the rest of the step, that pool and model get only a level the CLI listed, clamped down as usual (Command Code on `deepseek/deepseek-v4.1-flash`: `--effort medium` is refused, so the next try sends `--effort low`), or no level flag when the CLI listed none. Core reads `Unknown effort "<x>". Supported: …`; a connector can add its own wording with `reasoning.refusalPatterns` (agy: `conflicts with --effort`; grok: `unknown effort level '<x>'; use one of: …`). A refusal after the worker made a tool call or changed a file is still a `process` failure. Seen 28 Nov to 5 Dec: Command Code with deepseek-v4.1-flash refused `--effort medium` (`Unknown effort "medium". Supported: off, low, high, max.`, exit 1, about 1.6 s), and 4 steps failed after spending their retry on the identical refusal; grok (`max`, 24 Nov) and agy (5 Dec) failed the same way. Probed levels from discovery only help after a strategy report, so a CLI that changes its levels broke every step again until then.
- `bullswarm run --dry-run` now applies pool caps above 0 as a real run does. A pool already running its cap of attempts sits out the pick (`· at pool cap, sat out: pool-a 1/1`), and a step that only full pools could take shows the pick it would make once a slot frees, with `· waits for a slot first: pool-a 1/1 (pool cap)` and `waitsForSlot` in `--json`. Before, the preview read only a cap of 0 and picked a full pool as if it were open (weekly review 2026-12-05, recommendation 1).
- A step's checked answer now has its file references checked. Every `path:LINE` or `path:LINE-LINE` in an answer that passed its schema (v3 steps with `answer`, `bullswarm run --answer-schema`) must name a file and a line inside it; one that does not fails the attempt as `bad-citation`, retried once on the same pool like a schema mismatch, with the bad cites named (`no such file`, `line 812 past the end (604 lines)`). When every cite resolves the step reads `citations checked` beside `answer checked`, and like it never counts as proven. Last week 333 of 450 checked answers cited file:line, and a check run days later could not resolve 2,839 of 10,057 of those citations; the cwd was often an output or scratch folder while the worker read code in another repo, so a cite resolves against the cwd and `--add-dir` first, then against the files the worker read in that attempt, including absolute folders and paths named in its shell commands (`cd`, `rg`, `sed`, `cat`), since codex, Command Code and agy workers read through the shell. With no such reads in the worker's stream the check is skipped, never failed. A bare dotted name with no `/` that is no file anywhere (`redis.svc:6379`) is read as a host:port and not counted, as are web addresses with or without a scheme and Windows drive paths. The attempt records `citations` (also in `attempt.finished`, the result and `run --json`). `bullswarm run --no-citation-check` and a step's `"citations": false` turn it off. How often the check fails at finish time is not yet measured.
- With `--verbose`, `bullswarm workflow watch` now prints one line for a throttled attempt, the `⚠ <step> throttle on <pool> · pool cooling until …` line, instead of that line plus `<step> retrying · throttle` when the next attempt starts. A throttle with no stored `coolUntil` (an older run) still prints the retrying line.
- A throttled attempt now keeps `coolUntil`, the end of the cool-off its pool was given, in the run's saved state and its `attempt.finished` event, and `bullswarm workflow watch` shows it on the throttled step's line: `⚠ <step> throttle on <pool> · pool cooling until HH:MM:SS · retrying`. Before, the time was worked out but dropped, so the line never appeared.
- A rate limit (`throttle`) now cools its pool for every pick on the machine, so other steps and runs stop sending work to it for a minute or more. From 28 Nov to 5 Dec, 67 attempts were throttled, all on `cf:deepseek`; 40 times the same step's next attempt, 20-30 s later, was throttled again, and 12 steps failed. The same day `cf:glm` ran 229 attempts on the same Cloudflare account with 0 throttles, so only the throttled pool cools, not the others on its account. The cool-off is 60 s, then 120 s and 240 s for a throttle within 10 minutes of the last one ending (each plus up to 25 %), or the provider's named wait, at most 5 minutes. A pinned pool is still dispatched. The throttled step's own backoff now waits until the cool-off ends plus 0-15 s when that is later than its 20 s or 60 s wait, and comes back to you, back at the cool-off's end, when that is more than 2 minutes away; it still backs off at most twice and never spends the retry. A new step whose only pools are cooling waits once for the soonest end within 2 minutes, else fails `unavailable` naming it. `bullswarm pools` shows `cooling · rate-limited <age> ago, until <time>`; a usage limit writes no cool-off.
- A check command that times out is now run once more before it is judged, instead of failing the step and rerunning the whole worker on the retry. The rerun has the same time limit and its own log (`evidence-<step>-attempt-<n>-<k>-rerun.log`), and costs no worker tokens; the run's events (`workflow events`) record a second `started` for the item. If it passes, the item is `passed` with `rerunAfterTimeout: true` and `firstDurationMs`, and its log ends `passed on a rerun after the first run timed out after <n>s` (not when the rerun changed the deliverable, which fails the item as before); if it times out again the reason reads `timed out after <n>s, and again on a rerun`. A non-zero exit, a stop, a cancel, a schema item, or a change to the deliverable is never rerun. `bullswarm run --check` takes the same path. Seen: 18 attempts from 28 Nov to 5 Dec failed `failed-evidence` on `timed out after 600s`, mostly on a loaded machine (one check first waited 774 s for a test slot); the whole-worker retry rescued 3 of 9.
- The log of an evidence check whose working directory is missing now ends `working directory not found after <n>s`, matching the result's reason; it used to end `could not start after <n>s`.
- `bullswarm run --avoid-pool <label>` for a pool that is no longer configured now prints `note: --avoid-pool label "<name>" is pool <id>, which is not configured` and no longer also warns `matches no pool`; the run still avoids that id.
- A meter window whose `utilization` is the text `+80` or `5.` is now no reading, like other text that is not a plain decimal; before it read as 80 and 5. Numbers and plain decimal text (`80`, ` 80 `, `.5`) read as before; the text `-0` is no longer taken for a reading (a numeric -0 is unchanged). The built-in providers report numbers, so none of them changed.
- The overview panel of the Run page now works out the `until HH:MM` of its Next line (a step waiting for its pool's usage reset) from the panel's own clock, not the wall clock, so a snapshot or replay shows the same time as the live-bar line above it.
- The pool-rename migration no longer renames a pool still defined by a connector file (such as `opencode2:acct`) inside the decision-log archive (`decision-log-archive.jsonl`); it already left it alone in `state.json`, routing, providers and meters, so the archive's rows named a pool that no longer matched.
- `bullswarm run --avoid-pool` now accepts a pool's label (from `bullswarm pools label`) as well as its id. It used to treat the label as an unknown pool, so `--avoid-pool=claude-code:w` did not keep a run off `claude-code:wren`. A label is read as its pool id and noted on stderr (`note: --avoid-pool label "claude-code:w" is pool claude-code:wren`); a name that is neither an id nor a label still only warns.
- A step waiting for its pool's usage reset no longer makes a run look idle on Home or in the Run page's short plan strip: Home adds a dim line `<step> · waiting for usage reset until HH:MM` under the run, and the strip draws the waiting glyph (amber) for a phase with such a step instead of the grey pending one.
- A step waiting for its pool's usage reset is now named wherever you look at the run: the run view (`<step> waiting for its pool's usage reset · runs again at <time>` in place of `last finished` and `Starting the next dependency-ready actions`), `runs show`, the step page, `workflow wait` and `step show --json` (`resetWait: { until, why }`), and `workflow step rerun`, which says the step is waiting and how to run it now instead of `has not run yet`.
- `run --dry-run` now gives the same reason as a real run when every open pool is draining (nearly spent before its reset) and the rest are closed by a cap of 0: `no pool can take this step: <pools> closed (pool cap 0)`. It used to blame the draining pool.
- A workflow step that ends on a usage limit whose reset the provider named now waits for that reset and runs again, instead of ending its run partial. The wait is at most 3 hours for all of a step's waits together (`BULLSWARM_RESET_WAIT_MAX_SEC`, `0` turns it off), it starts a minute after the named reset (a minute from now when that reset is already past), a step waits at most 3 times, and watch prints `<step> waiting for its pool's usage reset · runs again at <time>` (the usage-limit line before it says `waiting for the reset`, not `back to you`). An `act` step whose worker started never waits. A cancellation ends the wait; a pause puts the step back in the queue, and `pause --now`, a plan revision or a restart ends it as it ends a running step. `workflow capabilities` names it as `waitsForNamedReset: true`. `bullswarm run` still answers at once, with `retryAfter`, because its caller is waiting. Seen: 41 and 16 runs ended partial this way in the weeks to 28 Nov and 5 Dec; 37 of 70 named resets were within 3 hours.
- A workflow step waiting for its pool's usage reset no longer holds a concurrency slot: it goes back in the queue held until the reset, so the next ready step runs meanwhile, and a run whose only unfinished step waits sleeps until then instead of ending. The wait is saved in the run's `state.json` (`resetWait` on the step), so it survives a kernel restart, and the waits already spent still count toward the 3-hour and 3-wait limits. A pause while it waits takes effect at once and resume still waits out the rest; cancel ends the step cancelled; a plan revision that changes the step runs it now. Older Bullswarm versions refuse a run saved mid-wait (as with `skipped`).
- agy:claude no longer fails at start on a model id that already names its effort. agy lists its Claude models as `claude-opus-5-5-high` and so on; Bullswarm folds them into `claude-opus-5-5` with `--effort`, but a model list stored by 0.41.0 keeps the listed ids, and Bullswarm then sent `--model claude-opus-5-5-high --effort medium`, which agy 1.5.24 refuses (`conflicts with --effort=medium`), using up the retry on the same refusal. Such an id now gets no `--effort`; the base id still does. Seen: 2 of 2 attempts on 5 Dec.
- A step the router turned down on every pool now says why. When no hold explained a pool the router refused, the failure read `no eligible pool`, or named only the held pools, and the step's `ruledOut` list said `capable, but no pick was made`; now those pools are named with the router's own reason (`... not picked: <reason>`). Seen: 259 runs from 28 Nov to 1 Dec ended at once reading `no pool free: cf:gpt-oss-120b held` while cf:deepseek and cf:glm, which could take them, gave no reason. `bullswarm run --dry-run` now leaves out a pool closed by a cap of 0, as dispatch does, and says so; with no pool left open it fails with dispatch's words. Seen: on 5 Dec it printed OK for grok and claude-code:copper, both at cap 0, and the real runs failed at once.
- Command Code steps on DeepSeek v4.1 Flash no longer fail at once with `Unknown effort "medium"`. Since command-code 1.86 each model takes its own `--effort` levels and refuses any other before it runs (DeepSeek v4.1 Flash: off, low, high, max; Gemini 4 Neon: low, medium, high, xhigh; Kimi K2.6 and 26 others: none), while the connector declared one list for all. Model discovery now asks each listed model with an unknown level and records the levels it names, so a level the model lacks is clamped down as on other providers (DeepSeek's medium tier runs at `low`; set `strategy set-reasoning` to choose `high` instead), and a model with no adjustable effort gets no flag. The probe never reaches a model; discovery for this pool takes about 25 to 50 s longer (112 models, 8 at a time, at most 120 s), and the stored discovery says how many models were probed, answered, or skipped for time (`probes`). A model that gives no readable answer keeps the connector's list (today only `typesafe/jev`). Listing headers such as `Stealth` and `Subquadratic` are no longer taken for models. Seen: 14 attempts refused this way from 1 to 4 Dec. The levels take effect after the next strategy report refreshes discovery.
- `bullswarm run --timeout <s>` no longer tells the worker it has longer than it does: the soft time box in the task is capped at 90% of the hard limit (at least 1 minute), so the worker wraps up and writes its report before the kill. Seen: 5 attempts on 4 Dec were told `Time box: 20 minutes` and killed at 540 s; with `--timeout 540` the box is now 8 minutes, wrap-up at 6. The attempt's `timeBox` record carries `capSec` when the cap applied. A limit whose 90% is at least the box changes nothing (with the usual 20-minute box, any `--timeout` of 1334 s or more).
- OpenCode build steps (the `cf` pools) that write files outside the run's folder are now credited instead of failing `no file changed` with no retry. Bullswarm already credits such writes for other agents, by reading the files each tool call names; the OpenCode connector recorded neither the tool name nor its arguments, and OpenCode names the file `filePath`, so nothing was found. Seen: 39 attempts from 27 Nov to 4 Dec (cf:glm, cf:deepseek, cf:inkling), each with completed write or edit calls to a sibling worktree. A relative file path is now read from the worker's folder. A local provider built from the OpenCode template before this release (`~/.bullswarm/providers/<name>/connector.json`) keeps the old rule until its `tool_use` rule gains `"toolNamePaths": ["part.tool"]` and `"argumentsPaths": ["part.state.input"]`.
- The MCP server's `bullswarm_run` passes the task as one value (`--prompt`). It split the task on spaces into command-line words, so a task that mentioned a flag (`Explain the --frobnicate option`) was parsed as that flag and refused, and a task's line breaks and repeated spaces were lost. A refused call now says why: a usage error returns `{error: 'usage', message}` as the CLI's `--json` does, and any failing call also returns its `stderr`; before, it returned `verdict: ""`. Tool calls now run one at a time, because two calls sent together read each other's output.
- A run refused because its `state.json` and `goal.json` describe different goals now names both files, `goal.json` first (`(files: .../goal.json, .../state.json)`), in the refusal of `resume`, `steer`, `cancel`, `continue` and `add`, in `runs show` and in the runs list. It named `state.json` alone, though the kernel never rewrites `goal.json` and an edit there is the usual cause. Other invalid-state refusals still name `state.json`; `--json` keeps `file` and adds `files`.
- The Claude Code mod loads again under Claude Code 2.1.336, whose hook runtime has no `process` global: sessions showed `bullswarm: hooks module did not load: process is not defined` because `register.ts` read `process.env.HERDR_PANE_ID` at load. Hook code now reads the environment only through a guarded `envOf()` (`mods/bullswarm/hooks/env.ts`), and a test fails on any bare `process` read in a hook file.
- agy 1.5.22 works again on `agy:claude`: that agy refuses the pinned `claude-sonnet-4-6` and serves Claude Opus 5.5 and Sonnet 5.5, so `agy:claude` now pins `claude-sonnet-5-5`, folds the new effort-suffixed ids (`claude-sonnet-5-5-low`), and sends `--effort` at each tier's own level (medium `medium`, low `low`). The 18 Nov tier rules stay: no high pick, Opus on medium, Sonnet on low. The new Gemini 4 Neon (`gemini-4-neon`) is listed and runs when pinned, but is never suggested until a benchmark places it. The fallback model list follows 1.5.22 (Argon, 3.8 Flash and GPT-OSS are gone), and `agy:claude` prices the 5.5 models at the rates the `claude-code` connector carries. On an older agy (1.5.10) the Gemini pool, the model family rules and the no-`--effort` handling of the 4.6 Claude ids are unchanged, but `agy:claude`'s default model now needs agy 1.5.22: an unpinned step there gets `--model claude-sonnet-5-5`, which 1.5.10 refuses, so update agy (`agy update`).
- A failed meter read now logs its reason next to its code in `~/.bullswarm/meters/reads.jsonl` (`detail`, the first line, at most 160 characters). From 1 Dec 06:37Z to 3 Dec 00:58Z, 504 agy reads logged only `cli_error`, and the cause could not be recovered.
- The Claude Code mod no longer keeps showing `meters not ready yet` after the meters have loaded: a later quiet read failure (a slow `bullswarm` call, a cache still building) clears that note, and still keeps a real earlier error.
- `run --avoid-provider` with a name that matches no provider now names the known ones in its warning (`known: agy, claude-code, ...`) instead of pointing at `bullswarm pools`, which lists pool names.
- On the Run timeline, a cancelled gate or loop row's glyph is red, as a cancelled step or run is everywhere else on the dashboard (it was dim).
- The Claude Code mod trusts the same shared cache files as the CLI: a `savedAt` up to 60 s ahead of the reader (was 10 s), and only a file whose pools, runs or assignments field is an array. A bad file now makes the mod ask the CLI instead of showing an empty list.
- Stopped and stalled dispatches no longer count as duration samples. One 10-minute run plus two cancels at 20 s showed a median of 0.33 minutes in `bullswarm strategy` and `workflow usage`; it now shows 10. A cancelled dispatch (or one with the fixed cancellation message) and a stalled one add no minutes to `medianMinutes` or to the expected minutes behind the remaining-time and silence clocks, and no longer count toward the 3-sample threshold. Dispatch counts and ok shares are unchanged, and a false failure keeps its minutes (`isDurationSample` in `src/lib/spend.js`).
- A loop that runs out of rounds now ends by itself by default: it settles at its last round with reason `rounds-spent`, reads as `continued-unmet` (condition not met), runs the steps behind it, and hands its findings to the caller in the result (`loops[].findings` on a dry loop); its last watch line reports what the last round found and the areas not reviewed since. `workflow goal --out-of-rounds wait` keeps the old wake for a run that wants to decide. A loop that ends this way, including in a run launched with `--out-of-rounds end` before, now reads `(out of rounds)` in watch, the result reason and the display, and `workflow wait` adds a line saying what its last round found. Evidence: in 14 days to 28 Nov, 99 out-of-rounds wakes; 75 were ended by hand with no more rounds, 21 were given more rounds and 14 of those ran out again, and no run used `--out-of-rounds end`. The 0.38.19 design pre-registered this flip if no caller added rounds (`docs/design/0.38.19-loops-end-themselves.md`); that condition did not hold literally (21 wakes got more rounds), and the flip stands because 14 of those 21 ran out again.
- A caller cap is now decided under a short cross-process lock in the caps directory, so a cap of 1 cannot admit two steps that arrive together. The lock is a directory under `caller-slots/`; one older than a few seconds, or held by a dead process, is broken so a crash never blocks callers, a lock with no readable owner is broken after a short grace, and a stale break re-checks what it renamed so a fresh holder's lock is put back. A deterministic seam test interleaves a second acquirer between the first's list and mark and fails whenever the lock stops excluding; a real multi-process stress test holds 8-way contention under the lock (on the unfixed code it is a probabilistic red proof, timing-dependent).
- A step whose pool is at its cap now waits when the router refuses every other open pool, instead of failing. That is what 0.40.0 promised: a step no other pool can take waits.
- An unlisted `--caller` / `BULLSWARM_CALLER` name no longer escapes pane and directory caps. It falls through to the pane match, then the cwd prefix, and only then to the default cap keyed by the name.
- `bullswarm run --no-wait` now also decides inside slot acquisition: when the slot is taken between the launch check and the real acquisition, the run ends `capped` with the same refusal line instead of queueing. The launch check stays as the fast path; `workflow goal --no-wait` is still a launch check only.
- New tests: a step keeps its caller slot through a mechanical retry and releases it once; a killed holder's slot is pruned so a waiter starts.
- A pool capped at 0 is closed: it leaves the pick, and a step no other pool can take comes back at once (`unavailable`, naming the closed pool); a closed pool never opens, so nothing waits on it. Seen live: a step only one personal pool could take sat queued two hours at its cap of 0.
- The pool cap is read at every pick, so two picks in the same instant can pass it by one.
- When a gate retry's pool and every other pool the step could use are closed (pool cap 0), the `no pool can take this step` reason names each closed pool once, the retried pool first, instead of only the retried one.
- The decision-log archive is re-read after a rewrite that keeps its size and modified time (a `cp -p`, an `rsync -a` or a restore from backup). The panel and the usage figures served the old archive until its size or time changed.
- The dashboard no longer rebuilds a page on every spinner tick when nothing on it spins. A tick whose frame comes out unchanged stops the ticks until a refresh, a key or a resize paints a different frame. Measured on a 1,300-run home: the idle Runs page fell from 11-22% CPU (median 12.5%) to 5-15% (median 9%).
- The dashboard's Home and Runs pages now skip rebuilding a frame on the 1 s refresh, the spinner tick and the 10 s usage reload when nothing they show changed; any key, click or resize still repaints at once, and every other page repaints as before. Stats and Budget figures are computed only on the pages that show them. Idle CPU with a 1,418-run home, measured side by side on one machine: Runs median 6.5% to 4%, Home 6.5% to 3%. Ages such as `5m ago` on a skipped frame can lag by up to 30 s, and a running card's clock by up to 5 s.
- A task whose prompt file is rewritten now shows its new text on Home and Runs; before, the old text stayed until some other field of the task changed.
- A `usage unavailable` line on the dashboard now clears when usage loads again.
- A finished run older than a day is now indexed, not re-fingerprinted: the catalogue checks only its directory mtime, so a settled run costs one stat per rebuild instead of nine (its directory and eight source files). A younger or unsettled run keeps the full fingerprint, and a run removed from the workflows directory drops out. Indexed by fact, no files are moved.
- The decision-log windows are now memoized across usage reloads: a reload with no new decision reuses the merged archive+live window arrays instead of re-copying and re-sorting them once per pair of meter readings (the live tail keeps the last 200 decisions, so on a used home the merge ran warm on every reload; measured 5.2 ms per call at a 250k-row archive against 0.006 ms empty). The archive's window cache also keeps only the current version of each archive file, not one entry per size-and-mtime until 32 pile up (one warmed entry is ~3.9 MB at a 250k-row archive).
- A dashboard Home or Runs page whose build keeps failing shows its `display error:` line and is rebuilt only when something it shows changes or its clock moves on (30 s, or 5 s on Home while runs are active), instead of rebuilding and failing again every second.
- The dashboard's prompt cache keeps a task prompt only when the file did not change while it was read, so a prompt caught mid-rewrite is shown once and read again next time instead of being kept.
- The dashboard no longer crashes when a pool's data cannot be compared for the skip-unchanged check (for example a value JSON cannot serialise); it paints that frame in full instead. The first good frame after a `display error:` no longer keeps the stale error line.
- A `Too Many Requests` notice counts as a rate limit only on a line of at most 300 characters (the limit for every generic notice line; Cloudflare phrases allow 4000).
- Home's by-pool breakdown now opens Stats > Spending.
- In Stats Tokens, an attempt recorded before token sources were labelled has no source and counts as reported.
- Under `BULLSWARM_EVIDENCE_WRAP` with a slot wait, a check that times out now reports its whole deadline, for example `timed out after 2s (check 1s + slot wait 1s)`, in its why, its log header (`timeout: 2s (check 1s + slot wait 1s)`) and the `--try-checks` line, and `--try-checks` still shows a failed wrapped check's first lines; before, they named only the check's own timeout. `BULLSWARM_EVIDENCE_SLOT_WAIT_SEC` takes a whole number of seconds only (`30s` or `1e3` now give 0 instead of 30 or 1).
- The dashboard's run list no longer keeps every run's parsed events in memory for as long as it is open: a listed row carries no events and at most 2 KB of its kernel log, and the Run and Step pages still read both whole.
- An idle dashboard no longer repaints the Runs page on its 15 s catalogue rebuild unless an ongoing or waiting run changed; a usage reload reads the provider registry and state.json once instead of three times; the Budget licence-per-day table is reused until a day, a pool setting or a meter history file changes.
- A build or chore step on an OpenCode-based pool (the cf pools) whose turn ended at the provider's output limit with no file written now gets one same-session continue on the same pool, instead of `not-produced` with no retry. It needs a retry left and a session id the provider reported in its stream; otherwise the step goes to the caller as before. Measured on 28 Nov: GLM 5.3's long build was cut off this way in 4 of 5 runs, and one continue finished both cut-off runs tested. A second cutoff goes to the caller. The continue is used once per step (a new loop round or rerun gets its own) even when the pool could not take it and the retry moved to another pool, in a fresh session. Other retries on such a pool (a bad answer, a failed check, a rate-limit wait after the continue) start a fresh session, as before; codex and agy, which resume by follow-up, keep their session on a correction as before. A pool made from the OpenCode template before this release needs its connector refreshed to declare `conversation` and `eventStream.stopReason`.
- A Cloudflare Workers AI model id such as `cf/@cf/zai-org/glm-5.3` can now be pinned with `bullswarm run --model` or a step's `model`; before, `@` failed validation although discovery listed the id. Discovery also keeps a bare `@cf/...` id.
- The dashboard's 1 s refresh no longer lists every run directory while nothing changed: it re-reads the active runs only, until a run directory appears or goes, a run is reopened, or 60 s pass.
- The cross-process caps lock no longer lets a contender that was paused under load put its owner into the next holder's lock (two steps admitted at a cap of 1), and breaking a stale lock no longer crashes when its remove races a write (`ENOTEMPTY`). An owner-less lock is now broken after 2 s, not 100 ms, and leftovers a crash can leave beside the lock are swept after a minute. A holder now also checks, after marking its slot, that the lock is still the one it took, and takes the mark back if a paused breaker moved it away, so a lost lock can no longer admit two steps. A contender whose owner landed in a lock it did not make no longer deletes it again, which after a pause could delete a live holder's owner.
- routing: a retry after a failure that recorded no model (a sign-in failure before any model event, on a connector that names none) stays with that pool's provider before another vendor. When the failed pool would have run a known model for the tier, that model is used, and the order stays same model, then same model family, then the rest. A failure that already names a model is unchanged. Before, the null model was one pace tier, so Grok could be picked over another Claude login.
- `bullswarm place` answers which Claude Code login a new long-lived caller (a lead, a watcher, or a pipeline stage) should start on, and whether an existing one should move. It changes no routing, state or cache: flags are checked before any meter is read, a pools cache at most `--max-age` seconds old (default 300) answers with no read, and on a miss it does the same unforced read `bullswarm pools --pool <claude pools>` would (which may refresh those pools' meter files), never polling codex, grok or other pools.
- A pre-rename `connectors/opencode2.json` is a copy of the contrib opencode connector. An unmodified copy is retired. An edited copy is kept and reported, and its enabled flag, reasoning, tiers and pins stay on `opencode2`, so `strategy set-provider opencode2 off` turns that pool off, and `providers.json` keeps `opencode2` enabled. A copy that is not valid JSON defines no pool and does not block the rename; it is still reported as broken. Retiring a copy renames the `opencode2` keys on the next load in the same process. `set-provider` fails when the saved flag is not the value it just wrote. (#39)
- A pnpm global install links the skill and the Claude mod through `node_modules/bullswarm`, the path pnpm retargets on upgrade, instead of the versioned `.pnpm/bullswarm@<version>` store directory. A link into another copy of this package, including one whose target has been deleted, is `stale`: `integrate install` replaces it and `integrate remove` deletes it. A real file, or a symlink that is not this package, stays `conflict` and is still left alone. After a pnpm upgrade, `bullswarm update` says to run `integrate install --yes` when status reports stale. (#40)
- A `--max-age` read starts no background process. With nothing cached it waits at most 20s (under the mod's 30s spawn budget) for the one live builder, then exits with `cache not ready` instead of starting a second build. With a stale cache it prints that copy while a live holder builds, and builds in-process when it wins the lock. A lock whose holder is dead is cleared at once. A lock whose holder is alive but older than 5 minutes (a hung meter read, a reused pid) is taken over by the next caller, and the stuck holder can no longer release or overwrite the new holder's lock or cache. The Claude mod keeps the last good meters instead of showing `$.process.run(...) aborted: still running after Nms`, says `meters not ready yet` only when nothing has loaded, and a routed rung that hits that abort says `took too long → running in-session`. The lock takeover renames the lock aside before it deletes it, so it never removes a successor's lock. (#38)
- dispatch: an `analyze` worker that does nothing new for `BULLSWARM_WORKER_NO_NEW_GROUND_SEC` (default 3600 seconds, `0` turns it off) is stopped as `stalled` (`stalled: no new file or command for 60 min, the worker was stopped`) and gets the step's one retry on another pool. The silence limit restarts on any output and the no-progress limit covers only `build` and `chore` steps, so an analyze worker that kept re-reading the same files was never stopped (2026-10-12 benchmark: over an hour). The clock restarts only on a tool call that is new in this attempt (its tool name or arguments, paths resolved against the step's directory, were not used before; descriptive fields like `description`, `timeout` and `run_in_background` are ignored), a new reply longer than 200 characters, or an edit in the event stream. The attempt records `noNewGroundSec`, the run meta `stalledBy: 'no-new-ground'`, and the needs-you header reads `worker kept repeating the same reads`. Build, chore, `act` and outward steps are unchanged.
- The low-yield stop counts a reviewed round that found nothing new. Before, new per round 3, 0, 2 never stopped because the 0 broke the tail of 2 rounds; now the tail may include rounds of 0 as long as it has at least one finding (a tail of all zeros is left to `until.dry`), every area is covered and nothing is reopened.
- A review round no longer gives two reviewers the same area. With more non-functional areas than the one slot for them and fewer other areas than the remaining slots, the rotation repeated an area inside a round (measured: 4 areas at 3 per round took 3 rounds to cover, plain rotation needs 2). The slots now split in two groups, each rotating over its own areas; `coverRounds` follows. One non-functional area rotates exactly as before. The `dry-loop-too-short` advice names an `areasPerRound` only when `coverRounds` for it fits the rounds left (the smallest such value above the current one), and none otherwise; before, it used plain rotation and could name a value that still needed too many rounds.
- herdr showed a Claude pane running bullswarm as idle (#41). Under herdr (`HERDR_PANE_ID` set) the mod's strip now stays within 5 rows, header included, so Claude's spinner stays in the bottom 12 lines herdr reads; the skill tells the model to run `workflow watch` in the foreground with `--timeout` there. The upstream fix is herdr's own Claude integration.
- A placeholder after `outside:` is not a blocker. A report line `- outside: none` (or `n/a`, `na`, `nothing`, `no`, `-`, `nil`, `null`, `none found`, `no blockers`, `no blocker`; any case, trailing punctuation or markdown emphasis) was read as a blocker, so a failed check skipped its one automatic retry and the failure said a blocker sat outside the worker's reach. `outsideBlockers` now drops only those whole-value placeholders; a named blocker, including one that starts with a placeholder word such as `N/A: the repo is read-only`, still skips the retry.
- `workflow continue` no longer crashes the kernel on a bad `rounds`: the 1-5
  limit is checked where the continue is applied, not only in the CLI parser,
  so a continue intent with a value outside it is refused with a reason and
  marked handled. Totals across several continues stay uncapped. A refused
  continue now also wakes `watch --until trouble`, instead of leaving the
  caller waiting for a wake that never came.
- `bullswarm run --timeout` takes a plain decimal number of seconds from 1 to 604800 (7 days); hex, exponents, signs and anything else exit 2. A value above 2147483 s used to make Node clamp the timer to 1 ms and kill the worker right after it started. The worker timer itself now clamps to the same maximum, so the probe's `--timeout` cannot overflow either. `run --heartbeat` takes 1 to 604800 too, and the worker silence timer (`BULLSWARM_WORKER_SILENCE_SEC`), the run heartbeat and the `workflow watch --interval` poll are capped the same way (a huge value used to fire every millisecond).
- `--avoid-pool` and `--avoid-provider` print `warning: --avoid-pool <name> matches no pool (bullswarm pools lists them)` on stderr for each name that matches no configured pool or provider, and the run still goes on (`--json` keeps stdout the verdict).
- A meter window's utilization now reads the same way in every path (`usedPctOf` in `src/meters/framework.js`): a number or a decimal-number string is a reading; `''`, whitespace, booleans, arrays, objects, `NaN`, `Infinity` and anything below 0 are no reading for that window, never 0% used (a weekly `-20` used to rank the pool as almost unused and win routing; `''` and `[]` read as 0%, `true` as 1%). Above 100 is kept and paced as 100. `meterReadingOf`, `windowPace`, `paceSnapshot` and `windowSpent` agree, so a numeric string `'80'` is no longer dropped by pacing. The same rule now covers the 5h fallback in `buildPools`, the refusal-marker path, five-hour-only pacing, the registry's window checks and the history line (garbage stores no number), and also the declared-meter fallback, attempt snapshots, spend rate, budget model and the dashboard. `fiveHourUsedPct` is now capped at 100 for display and routing (150 shows as 100).
- Evidence command runner: a `timeoutSec` outside 1-600 or not an integer now runs with the default 120 s (the validator bound, now shared), a missing working directory fails with `working directory not found: <path>` instead of `spawn /bin/sh ENOENT`, and the header and `docs/reference/program.md` now say only the check's process group is stopped (a `setsid` descendant keeps running) and that a pipe passes on its last stage unless `set -o pipefail;` is used.
- Validate refuses an answer schema no worker can satisfy (empty `enum`, `minLength` above `maxLength`, `minimum` above `maximum`, `minItems`/`minProperties` above their max, a `required` name missing from `properties` under `additionalProperties: false`, a `const` its `enum` or `type` excludes; the bound and `required` checks count only when the `type` allows nothing else), at the top or nested in `properties` and `items`, naming the JSON path. Before, such a step could only fail after a paid worker run.
- A status cache saved in the future, or of the wrong shape, is no cache. `readCache` (`src/lib/pools-cache.js`) used to serve a `savedAt` 10 days ahead of now as fresh (the age came out negative) until the clock caught up, and a `{"pools":"notarray"}` file as a good cache. A `savedAt` more than 60 s ahead of now (allowing for clock skew between processes) or a doc whose `pools`, `runs` or `assignments` field is not an array now makes the caller rebuild.
- `integrate install` and `remove` no longer lose the person's own text in CLAUDE.md or AGENTS.md. The file is parsed into complete Bullswarm blocks and stray markers: a begin marker with no end (or the reverse) changes nothing and is reported as `malformed` with the line, a warning, and exit 1. Only a missing file reads as empty; an unreadable file or a directory is reported `unreadable` and a failed write `unwritable`, and the file is never overwritten. Install replaces the first block in place and removes any further ones (`removedExtra`); remove removes every block. A block from a newer Bullswarm is left alone by install (`newer`) and removed by remove. A CRLF file keeps CRLF, and user lines are not rewritten. Not one byte of the person's text changes (no trimming; the file is read and written as latin1, so a BOM and odd bytes survive). A marker counts only when it is the whole line (trailing spaces or tabs allowed); a marker sharing a line with other text is user text, and a file whose only markers are inline gets a fresh block. Markers between a closed pair of code fences (``` or ~~~) are the person's example and are ignored (an unclosed fence is not a fence). Install appends the original bytes, a line break if the file lacks one, one blank line, then the block; remove deletes the block's lines and that one blank line, so install then remove returns the original bytes exactly when the file ended in a line break, and the original plus one line break when it did not. A bare-CR file is one long line and its bytes are never altered. `integrate status` reads files the same way and prints `awareness unreadable (...)` or `awareness malformed (...)` instead of `missing` (JSON: `awarenessProblem`); it still exits 1 whenever any part is not installed.
- A run whose `state.json` fails validation is now loud instead of looking alive, without making readers validate. Only the verbs that would start or signal a kernel check first: `workflow resume`, `cancel`, `steer`, `add` and `continue` print `✗ run <id> has invalid saved state: <message> (file: <path>)` to stderr, exit 1 and start nothing (before this, `resume` and `cancel` printed a success and exit 0 although the kernel died at once). They, and a kernel that fails to load the state at start, write the marker `state-invalid.json` (`{message, at, by}` plus a size and mtime stamp of `state.json`) in the run directory; a later successful load removes it, and a marker is ignored once `state.json` has changed since it was written. `workflow watch` exits 1 with the same line, `runs result` exits 1, and `runs show` and the runs list say `invalid state`, only when that marker exists. Without a marker they behave as before, so runs saved by older versions are not suddenly reported invalid. The state is never repaired. Code: `src/workflow/invalid-state.js`; test: `tests/workflow-invalid-state.test.js`.
- A kernel that refuses to resume because `goal.json` describes another goal than `state.json` now writes the same invalid-state marker (by `kernel`), so `watch`, `runs show` and `runs result` say why instead of the run looking alive.
- `workflow resume`, `cancel`, `steer`, `continue` and `add` also refuse a run whose `goal.json` describes another goal than its `state.json` (exit 1, `has invalid saved state`), instead of reporting it resumed and clearing the marker.
- Worker argv placeholders (`{cwd}`, `{taskFile}`, `{sessionId}`, `{prompt}`, `{bullswarmDir}`) are now filled in one pass and inserted literally. A value holding `$&`, `$'`, `` $` `` or `$$` used to be rewritten (cwd `/tmp/a$&b` became `/tmp/a{cwd}b`), and a value that held another placeholder's text was substituted again. An unknown `{name}` stays as written.
- An unreadable `state.json` (truncated, a bad byte, or JSON that is not an object) is no longer overwritten by the next write: `updateState` first renames it to `state.json.unreadable-<time>` and prints one line to stderr, then starts a fresh state. Readers still see defaults and never rename. If the rename fails, the write is refused with an error naming the path.
- The fresh state written after a `state.json` holding an array or a string no longer carries that value's index keys (`"0"`, `"1"`, ...).
- `workflow add` warns when an added step can never run. If it waits, directly or through other added steps, on a step that is failed or cancelled, or blocked behind a failed or cancelled step, the add still applies (a person may rerun that step afterwards) and prints one line per dead step it waits on: `⚠ <step> waits on <dependency>, which failed: it stays blocked until you run \`bullswarm workflow step rerun <run> <dependency>\``. Behind a blocked step it names the failed step at the root instead (`which is blocked by <root> (failed)`), since `step rerun` refuses a blocked step. `--json` adds `waitsOnFinished: [{step, dependency, status, blockedBy?}]`. The exit code is unchanged.
- A cancelled run no longer shows its loop or gate as still going. The Run timeline row and the `workflow wait` line read `loop <id> · cancelled with the run in round N of M` with the stopped mark, and no continue command, for a gate or loop the run left pending or waiting. This is display only: `state.json` and `result.json` of a cancelled run are written exactly as before (the node stays pending or waiting, the result's loop outcome stays `pending` or `out-of-rounds`), so an older Bullswarm sharing the same home reads them unchanged, and resume and add behave as before. JSON views keep their values; `docs/reference/result.md` is unchanged.
- `BULLSWARM_CLAUDE_CACHE_5M=analyze|all` (default `off`) makes Claude Code workers write their prompt cache at the 5-minute price by setting the undocumented `FORCE_PROMPT_CACHING_5M=1`; the attempt's start event records it as `claudeCache5m`. See docs/guide/cost.md for the trade-off.
- A run's live pool refresh stays inside the run's own pool set. A refreshed list keeps only the pools the run started with, with their fresh readings; a pool that appears mid-run is not added. Before, the refresh rebuilt the machine-wide list, so a run given a fake pool and a temp home still dispatched to a real login. An empty starting list still gets the live set.
- A dry loop's reviewers are told, from round 2 on, which files the fix before
  their review changed: `Round N-1's fix changed these files: a, b, c.` (the
  union of the fixers' latest attempts' `changedFiles`, at most 30 sorted
  paths, then `(and N more)`), or `Round N-1's fix recorded no changed file.`
  when a fixer succeeded and recorded none. No line when the fix was skipped
  or failed. A reviewer blind to the fixer gets it too: it is a fact about the
  tree, not the fixer's account. Reviewers no longer rediscover the changed
  files themselves.
- fix: a usage error (exit 2: unknown flag, bad value, missing argument) with `--json` on the command line now prints one JSON object on stdout, `{ "error": "usage", "message": ..., "usage": ... }`, instead of leaving stdout empty. The places that produce a usage error mark it at the source (`reportUsageError` in `src/lib/json-usage-error.js`); nothing reads stderr or guesses from text, so refusals, validation issues and I/O failures that also exit 2 still print nothing on stdout. `message` is the reason alone and `usage` the synopsis or `null`. A `--json` after `--` is ignored; a `--json` that is another flag's value still counts (the flag table lists names only). The human text still goes to stderr; without `--json` nothing changes. Every usage exit now reports, including bad values (`--wait`, `--rounds`, `--timeout`, `--max-age`, `--pool`, `--since`), conflicting or removed flags, and unknown `workflow plan`, `workflow runs` and `integrate` subcommands; a file that cannot be read (`--task-file`, `--answer-schema`, a program file) or a missing `--add-dir` stays an input error with empty stdout. On a command whose synopsis has no `--json`, another unknown flag is reported ahead of `unknown flag --json`. tests/cli-json-usage-errors.test.js spawns one usage error per command family as a guard.
- A `state.json` whose `decisionLog` is present but not an array (an object, a string, a number) no longer makes every dispatch throw after the worker ran. The first locked write saves the bad value as `state.decisionLog-<timestamp>.json` next to `state.json` (never overwriting), prints one stderr warning naming it, and starts a new `[]` log. Read-only commands treat it as empty and write nothing.

## 0.41.0 — Lighter dashboard, a Tokens tab and stricter Cloudflare limit wording

- Cloudflare's own rate-limit wording (codes 3021 and 971) now counts only where its error framing sits right before it (an error class or code such as `AiError:`, `Error:` or `429`, also after a log prefix; a JSON `"message"` value; or a leading `Too Many Requests`), or on a line that is the bare phrase; then a long body counts too. Before, a bare or long body was read as a provider failure and hopped pools, and a worker's prose quoting the wording was read as a throttle. A `Too Many Requests:` line that mentions "unauthorized" or "not authenticated" is no longer taken for a sign-in failure.
- A rate-limited attempt whose pool reached its concurrency cap during the backoff now waits for a slot on that pool and retries there. Before, the cap wait dropped the backoff, and the step failed with "no retry: no pool can take it now" after a single wait. Seen on cf:deepseek slices on 24 Nov, with the pool at cap 2 and 4 running.
- Cloudflare's API-level rate limit (code 971, "Please wait and consider throttling your request speed") is now a `throttle`, like 3021. More generally, any `Too Many Requests: {...}` line (HTTP 429's reason phrase with a JSON body) counts as a rate-limit notice, whatever code the provider puts inside.
- A rate-limit `why` quotes the provider's own message from a JSON body, for example "rate limiting: inference request per min rate reached", not the start of the JSON.
- The dashboard (`bullswarm` with no arguments) no longer holds a CPU core. Every paint, including the spinner's every 400 ms, rebuilt the Stats and Budget aggregates and deep-copied the whole model, rollup index and all, to show pool labels. Now the aggregates are rebuilt only when the index, the pools, the prices, the period or the minute change, and each object's labelled copy is reused while the object is unchanged. Measured on a home with 850 runs: Home page 66-86% CPU before, 10-27% after; memory no longer climbs past 500 MB in 3 minutes.
- The dashboard's Runs page and its refresh now read only what changed. The run list re-reads a run directory only when one of its files changes, so a run that finished days ago is parsed once, not on every 15 s rebuild. The usage reload (every 10 s) indexes the decision log once instead of re-reading all of it for each pair of meter readings. A finished run's table row is built once, not on every spinner tick, and day keys are cached. Measured on a home with 1,225 runs (147 MB of run state), side by side with 0.40.4: Runs page 35-114% CPU before, 3-18% after; Home 11-123% before, 2-14% after (median about 6%).
- Stats has a Tokens tab in place of Pool, which showed what Spending shows. It charts input and output tokens per day (per week on `all`), stacked the way Cloudflare's Workers AI chart is, with the input and output totals in the title, and lists tokens by pool, model and project with each share. Input is the uncached read plus cache read and cache write; output includes reasoning. Only counts a provider reported are added: a byte estimate is counted as an estimate, and an attempt with no token data as not reported. Each attempt in the history index now records its uncached input and output; older index lines hold only a total, shown as `not split` until `bullswarm workflow reindex --force` rewrites them.
- Stats Spending is by pool only: the `By Pool` / `By Model` switch (and its `v` key) is gone, because the Model tab already shows the by-model view. The Pool tab's Licence / reset history panel went with it.
- A command check can run under a machine's test-slot queue: `BULLSWARM_EVIDENCE_WRAP` (an absolute path to an executable) runs it as `<wrap> /bin/sh -c <cmd>`, and `BULLSWARM_EVIDENCE_SLOT_WAIT_SEC` (0-3600) adds the longest queue wait to its timeout. Unset, relative or not a file, the check runs as before. Schema checks are never wrapped.

## 0.40.3 — Cloudflare rate limit waits on the same pool

- Cloudflare Workers AI's per-model rate limit (code 3021, `rate limiting: inference request per min rate reached`, HTTP 429) is now a `throttle`: the step backs off on the same pool and keeps its one retry. Before, it read as a provider failure, so each hit spent the retry on another pool (one step went Inkling, DeepSeek, then gpt-oss-120b). A notice line that opens with HTTP 429's reason phrase (`Too Many Requests: {...}`) now counts as a provider notice.
- The throttle backoff is jittered: 20-30 s, then 60-90 s, instead of exactly 20 s and 60 s, so parallel workers that hit one per-minute limit do not all retry in the same second. A wait the provider names is kept as named.
- A long limit notice (a 429 JSON body) is quoted in `why` from the matched phrase, so the line stays short.

## 0.40.2 — Routing fixes for lane-limited and pay-per-token pools

- `strategy set-lanes <pool> analyze` no longer empties the pool's medium and low rungs at the next `strategy apply`. A lane limit decides which work a pool takes, not which effort tiers it keeps. Before, grok (limited to analyze on 17 Nov) took no work at all after the nightly apply, not even analyze at medium.
- New connector field `buildsNeedCheck`: `true` keeps a pool out of build steps that carry no machine check (`--check`, or `command`/`schema` evidence). Unchecked builds go to other pools; analyze and chore work is unaffected. For cheap pay-per-token pools such as Cloudflare Workers AI.
- Model discovery keeps model ids that contain `@`. Every Cloudflare Workers AI id starts with `@cf/`, so such models were silently dropped from a pool's discovered list.

## 0.40.1 — Concurrency caps (fixed)

- 0.40.0 was tagged but never published: its release check caught a race in the caps. Two steps that arrived in the same millisecond were ordered by a random id, so a newcomer could sort ahead of a step already running and both ran at a cap of 1. A slot that may run is now marked admitted, a waiting step never overtakes one, and arrival times are sub-millisecond.

- A herdr pane id whose pane part has capital letters (`w12:pA`, `w6:p5Z`) is now recorded as the caller's pane, accepted by `caps set --pane`, and matched by pane caps. Before, such a caller was recorded with no pane, so only a `--cwd` cap could match it.

## 0.40.0 — Concurrency caps

- Concurrency caps (`bullswarm caps`). A caller (a lead) can be capped at N steps at once; a step over its caller's cap queues in arrival order and starts when a slot frees, instead of all of them running at once. A caller is matched by `--caller <name>` / `BULLSWARM_CALLER`, then its herdr pane, then the longest launch-directory prefix; every workflow step counts, and a worker's nested run never does. A per-pool cap (`caps set-pool claude-code:w 8`) is the backstop: a pool at its cap sits out picks, and a step no other pool can take waits. `run --no-wait` / `workflow goal --no-wait` refuse at launch instead of queueing. `workflow watch` shows the wait. With no caps set nothing changes.

## 0.39.0 — AGY: Google Antigravity as a first-class provider

- `bench/eval-suite/rank.mjs` ranks two or more `run-bench.mjs` output directories on the tasks every label ran: pass rate first, then fewer interventions, lower wall minutes, lower API-equivalent USD (#91).
- New first-class provider `agy`, the Google Antigravity CLI. One AGY login gives two pools, one per AGY quota group: `agy` runs the Gemini models and `agy:claude` runs the Claude and GPT-OSS models AGY also serves. They share the credential group `agy`, so a sign-in failure on one skips the other for that step. Both are paced like any other pool: the meter runs `agy -p /usage --output-format json`, which starts no model turn and spends no quota, and reads the pool's own group's weekly and 5-hour limits. A 5-hour reading at 99% or more keeps the pool out of picks until it resets, as for every pool. `bullswarm run --use-provider agy` pins a step to it.

- Models come from `agy models`. AGY writes the effort level into the id (`gemini-4-carbon-high`), so Bullswarm lists one model per base id with the levels it accepts, and `--effort` is clamped to them. `xhigh` is never sent: `agy models` lists `gemini-4-hydrogen-xhigh`, but AGY's server refuses it (`INVALID_ARGUMENT: Thinking level is unsupported: THINKING_LEVEL_XHIGH`, 2026-11-18), so a request for `xhigh` runs at `high`. The Claude and GPT-OSS models get no `--effort` flag. The orchestrator ids are AGY's own multi-agent mode and are not offered.

- Strategy suggests Gemini 4 Hydrogen on every `agy` tier: high and medium at `high` effort, low at `medium` (the owner's choice after the 2026-11-18 benchmark, where all four Gemini models scored 265/265 and Hydrogen was fastest: 44 min against Carbon's 263, with no interventions). It uses grok's `generationFallback` pattern; each AGY pool now ranks only its own model families, so `agy:claude`'s families no longer block it. Gemini 4 Carbon, Argon and 3.8 Flash are never suggested but run when pinned (`--model`, `strategy set-rung`). On `agy:claude`, there is no `high` pick (high work goes to other pools — Opus 4.6 via `agy:claude` missed full marks on task 3 in the 2026-11-18 eval suite and spent 100% of the group's 5-hour window and 50% of its week, against 19% 5-hour and 5.8% weekly across four Gemini benchmarks): medium is Claude Opus 4.6 and low is Claude Sonnet 4.6; GPT-OSS 120B is unbenchmarked and not suggested (`autoRecommend: false`), though selectable with `strategy set-rung`. Gemini prices are Google's AI Studio rates read on 2026-11-17; the announced Carbon/Argon change on 2026-12-01 and the Flash change on 2027-01-01 are noted in the connector and not applied yet.

- `agy` and `agy:claude` are two ordinary pools that routing paces and drains on their own, with no pin: each is metered by its own AGY quota group and picked when it is the most behind. Setup turns both on when it finds agy, and both off when it does not. Both meters come from one `agy -p /usage` call, shared for 30 seconds, so refreshing both pools runs agy once; the read right after a quota refusal always runs it again. A quota refusal on one pool keeps only that pool out; a sign-in failure keeps both out, since they are one login. `--use-provider agy --model claude-opus-4-6-thinking` runs on `agy:claude`, and a Gemini model always runs on `agy`. On `agy:claude`, medium-effort work runs Claude Opus 4.6 and low-effort work runs Claude Sonnet 4.6, while high-effort work goes to other pools unless a model is pinned. docs/reference/providers.md explains the pattern under "One login, several quota pools".

- The worker reads agy's `stream-json` output: the answer is the `result` line's `response`, tool steps are counted (read, edit, command, search), and tokens are read from the `result` line, or summed from each step's usage when the stream ends early. A visibly cut-off answer gets one follow-up turn in the same AGY conversation (`--conversation <id>`).

- Claude Code mod UI and `agy:claude` rates: the mod keeps `agy:claude` whole instead of shortening it to `agy:c` (while `claude-code:<account>` still shortens to `claude-code:<letter>`), renders pre-response tool steps on the Step page without treating the `result` envelope as a tool row, and prices `claude-opus-4-6-thinking` and `claude-sonnet-4-6` on `agy:claude` from Anthropic's published rate card (`gpt-oss-120b-medium` stays unpriced).

- Upgrade path for new pools and step-level `model` validation: a pool that appears for the first time on a home whose strategy already holds tier selections gets its provider's suggested picks automatically on first discovery or refresh without touching other pools' approved picks, recorded under `strategy.rungSeeds` with who, when and why; `workflow plan validate`, `workflow step rerun --avoid` and route/pin checks also honour a step's own `model` when the pool's tier selection is empty.

- `bullswarm integrate` now supports `agy` (`--agents agy`, and included in the default set when `agy` is installed): `install` creates `~/.gemini/config/skills/bullswarm/` with top-level entry symlinks into the packaged `skill/` (since AGY ignores a symlinked skill directory) and manages the recursion-safe awareness block in `~/.gemini/config/AGENTS.md`; `remove` deletes only Bullswarm-managed entry symlinks (and the directory when empty) and refuses to touch non-Bullswarm folders.

- Faster CLI startup and bounded `state.json`: `--version`, `--help` and usage errors no longer initialize, load or migrate home state; the OpenCode pool-rename check and test-fixture pool migration record a small `.migrations.json` marker once so later CLI invocations skip rescanning or parsing `state.json`; and `state.decisionLog` keeps the most recent 200 entries in `state.json` (one JSON row per line) while moving older entries to the append-only `decision-log-archive.jsonl` read alongside live entries by spend, strategy rungs, tasks, health, legacy metrics and repricing.

## 0.38.22 — pool lanes setting, hold --allow-pinned, starting runs are not legacy, timeouts read interrupted, pool toggle record, build --check hint

- `bullswarm run --lane build` without `--check` prints one hint on stderr before it dispatches (`hint: no --check, so this build can only finish unproven; ...`), and the skill's first single-step example is a build with `--check`. Why: in the week to 14 Nov none of 19 single-step builds used `--check`, and 23 of 49 OK builds were proven by nothing. Not printed for analyze, chore, `--dry-run` or usage exits; `--json` stdout is unchanged (#85).

- Every pool enable or disable records who, when, why and through which command: `strategy set-provider <pool> on|off --yes [--reason <text>]`, the strategy TUI toggle, `strategy configure` and setup store `{enabled, at, by, reason, via}` under `strategy` in state.json (latest per pool plus a capped history). `by` is the OS user name; no environment value is recorded. `bullswarm pools` shows `disabled since <time> by <by>: <reason>`; `pools --json` and `strategy inventory --json` carry a `toggle` field (#86).

- A step stopped by its own `--timeout` is failure kind `interrupted` on every pool, as the help says. `classifyFailure` checked the exit code before `timedOut`, so a Claude worker that exited with a code after SIGTERM read `process` (the same 540 s timeout read `process` on one pool and `interrupted` on another). A non-zero exit without a timeout is still `process` (#87).

- `bullswarm strategy set-lanes <pool> <lane,...|default> --yes` chooses which lanes a pool serves instead of only its `connector.json` lanes, stored at `strategy.laneOverrides[pool]`; `default` clears it. Routing, `bullswarm pools` (`lanes=analyze (set-lanes)`), `workflow capabilities`, `strategy inventory`, stats, setup, plan validate and pick preview all read one resolver. A pinned dispatch for a lane the pool no longer serves is refused before any worker starts, naming the setting and how to clear it (#88).

- bench: the frozen biweekly eval suite (`bench/eval-suite/`: four tasks with hidden tests, `run-bench.mjs`, and the real-use `scorecard.mjs`). The scorecard no longer counts not-produced attempts as stalls, and the runner waits for a launched run's state.json before it watches. Development only; not in the CLI (#71).

- `bullswarm strategy hold <pool> ... --allow-pinned --yes` keeps a pool out
  of every pick routing makes on its own while still letting a run that pins
  it use it. These count as pinned: the run pin (`workflow goal
  --worker-pool`, a step restart onto the pool) and a step route that names
  the pool in `pools.use` or its provider in `providers.use` (`bullswarm run
  --use-provider command-code`). An avoid list (`--avoid-pool`,
  `--avoid-provider`) is not a pin, even when it leaves the held pool the
  only one. The flag takes no value (`--allow-pinned=true` is refused). An
  allow-pinned hold stores `allowPinned: true` (also in `pools --json`); a
  plain hold prints and stores exactly what it did before.
  `bullswarm pools` shows `held until <date> (<reason>) · pinned runs
  allowed`, and the reason on an unpinned pick that kept the pool out says
  the same. One rule (pool-limits.js `holdPins`) serves the router (R14),
  the dispatch's no-pool reason, `run --dry-run` and plan validate. A plain
  hold still keeps pinned runs out, and `workflow plan validate` and
  `workflow goal` now refuse a program pinned (by `--worker-pool` or a route
  that names only held pools) to a pool under a plain hold, since it could
  not start. Holding again without the flag replaces the record.

- A run that is still starting is no longer called legacy. On 0.38.21 `workflow goal --json` returned after waiting 10 s for the detached kernel's state.json, the caller's `workflow watch <id> --until outcome` started at once and printed `legacy authored-graph run wf-...: its executor was removed in 0.27.0`, while the run was starting: its state.json appeared about 38 s after launch (2 of 4 launches in a benchmark). A run folder without state.json now counts as legacy only when nothing in it says a new run is starting (its kernel.lock, features.json with `programFormat: 3`, caller.json, or a live launcher process). `watch` waits for a starting run with one `watching <runId> · starting` line and attaches when state.json appears, or prints `run <runId> stopped before it started` with the kernel log and exits 1 when the kernel is gone first; `runs show`, `runs result`, `runs`, `tui` and the dashboard (its Run and Step pages too) show it as starting, and driving verbs, `cancel` and `tui --cancel` print the starting line and exit 2. The wait for a starting run counts against `watch --timeout`, and without one lasts at most 10 minutes (`STARTING_WAIT_MS`); past it the watch exits 0 with a `next:` relaunch line. A kernel.lock counts as a live starter only while its pid still has the identity the lock recorded, so a lock left by a killed kernel whose pid was reused never keeps a run starting. A launcher that died before the run folder existed is reported as stopped before it started, with its log, not `no run found`. The launch now waits for the state.json for as long as the child lives, at most 5 minutes (`LAUNCH_STATE_WAIT_MS`), so the shortId it returns can be watched at once; the `--json` output is unchanged.

## 0.38.21 — named quota resets hold, sign-in holds, a 99% 5-hour wall, loops that end themselves, saved stale warnings

- A quota reset the provider named now outlives a meter read. Until now the
  next successful live read deleted the refusal marker, so a pool whose
  provider had just said "session limit · resets 2:30am" read 43% and routing
  picked it again for nine more refused dispatches (41 dispatches in 8 waves,
  2026-10-19..21). The marker now stays, in the cache, routing, `pools --json`
  and the dashboard, until its reset, unless the read shows the refused window
  began again. Measured and guessed markers are still replaced by a live read.

- A sign-in failure at dispatch now holds the pool for later runs. On 2026-10-25, 10-27 and 10-28 a scheduled job started six `bullswarm run`s 7-15 s apart and every one picked claude-code and failed with `auth` in 2-9 s (18 failures), because the meter read kept succeeding while the worker was signed out. A failed attempt of kind `auth` now stores `state.pools[pool].authHold`: the pool and every pool in its credential group are out of picks for 15 minutes, 30 after a further failure once it ends, then 60. A successful attempt on the pool clears it; a successful meter read does not. Routing excludes it like a meter sign-in failure and says `sign-in failed at dispatch <age> ago, retry after <time>`, `bullswarm pools` shows it, a run with no other pool comes back with that reason (`sign-in failed at dispatch <age> ago until <time>`, with the hold's end as its `retryAfter`), and a pinned pool is still dispatched with the hold named in its route reason.

- A pool whose 5h meter reads 99% or more is not dispatched to, pinned or not (`FIVE_HOUR_WALL_PCT`, beside `FIVE_HOUR_NEAR_LIMIT_PCT`). Routing skips it like an exhausted pool; when no other pool remains the step does not start and comes back to the caller as a usage limit: `<pool> 5h at 99%: not dispatched`, with `back at <5h reset>` and the wait-for-it rerun when the reset is known. Why: of 12 dispatches picked at 99% from 2026-10-17 to 31, all 12 failed; at 95-98%, 4 of 10; under 70%, 3.7%. Most were the only eligible pool, ranked last and dispatched anyway. An unknown reading, or one whose reset has passed, is unchanged. `bullswarm pools` shows such a pool `BURST-GATED` from 99% too, and strategy tier suggestions skip it while it sits there, as they already skipped a pool at 100%.

- `workflow goal --out-of-rounds <wait|end>` (default `wait`, today's behaviour). With `end`, a loop that reaches `maxRounds` with its condition unmet settles `passed` with reason `rounds-spent` in the same pass (event `loop.passed`, `source: flag`), the steps behind it run, and the run never parks for it; every view reads it like `continued-unmet`. Evidence: in 14 days 16 of 16 loops that ran out of rounds were ended by hand with `workflow continue` (median 0.4 min, nobody added rounds). The setting is saved with the run, so resume and `workflow continue` keep it (`docs/design/0.38.19-loops-end-themselves.md`).

- Stale warnings are saved in the run. The process that runs the attempts now writes `attempt.stale` (same fields the watch printed, at level 1 and each further level) and `attempt.stale_cleared` (`actionId`, `attemptId`, `level`, `staleSec`) to the run's `events.jsonl`, checked every 30 s per running attempt, so a run nobody watched can still be counted. `workflow watch` prints the saved warnings once and no longer works out its own for such a run; an older run with none still gets the watch's own. A run that saves its warnings starts with a `stale.recording` event (the watch's marker; no new key in `state.json`, so 0.38.18 builds still read the run). A silence or no-progress stop now names its limit, `stalledBy: "silence" | "no-progress"`, on its `attempt.finished` event. A watch that attaches shows an attempt's open warning once; the run's end closes every open episode with `attempt.stale_cleared`. The level logic moved to `src/lib/stale-episodes.js`, shared by the recorder (`src/workflow/stale-recorder.js`) and the watch.

## 0.38.20 — prove a run with --check; no blind retry after no file changed

- `bullswarm run --check '<cmd>'` (up to 5, with an optional `--check-timeout <seconds>`): a single-step run can now be proven by a command. Each check is a command evidence item on the run's step, run read-only in `--add-dir` after the worker; exit 0 gives the verdict `proof: proven by command`, a failure is `failed-evidence` with the one same-pool retry, and `--dry-run` lists the checks. In the 2026-11-07 weekly review, 132 of 134 build steps that had no check came from `bullswarm run`, which had no way to declare one. A run without `--check` is unchanged.
- failure rule: a build or chore step that fails `not-produced` because it changed no file ("no file changed"; a declared path missing or not written still retries) is no longer retried automatically on the same pool. It goes to the caller at once through the same needs-you path an `outside:` blocker uses (status `failed`, `willRetry: false`), and its why ends `· retry skipped: a step that changed no file rarely does on a rerun`. Evidence, from real run records 2026-10-03..11-07: after a build or chore attempt failed `not-produced` with no `outside:` blocker, the same-pool retry succeeded 1 time in 12 (7 of 7 failed again in the last week), each costing a full worker run. A `failed-evidence` same-pool retry succeeded 13 of 25 times and keeps its retry; process, schema, semantic, quota, auth and refusal rules are unchanged, and `step rerun` still reruns such a step on request.

## 0.38.19 — who launched it: caller identity on runs and assignments

Why: a run and an in-flight assignment did not say who started them, so a reader watching several terminals could not tell which pane or Claude Code session had asked for the work.

- caller identity: a new run (`bullswarm run`, and `bullswarm workflow goal` where goal.json is first written) records who launched it in `caller.json` beside goal.json: `{"schemaVersion": "bullswarm.workflow.caller.v1", "caller": {"herdrPane", "claudeSession", "cwd"}, "recordedAt"}`. Every record in `~/.bullswarm/assignments/` carries the same `caller` object: the run's recorded caller for a workflow step, this process otherwise. Only two environment variables are read, `HERDR_PANE_ID` and `CLAUDE_CODE_SESSION_ID`; a pane not shaped like `w6:p1` or a session that is not a UUID is recorded as null, and no other env value is read or recorded. A detached `workflow goal` passes the launching directory through its request file, so `cwd` is where the caller ran the command, not the goal's `--cwd`. `bullswarm assignments` prints `caller=<pane>` when a pane is known and `--json` carries the whole object; `workflow runs show` prints `# caller  pane … · session … · cwd …` and `--json` has `caller` (null for a run started before this change).

## 0.38.18 — one shared status-line cache for pools, workflow runs and assignments

Why: every Claude session's mod ran `bullswarm pools --json` on its own timer. On 2026-10-20 there were 11 at once, each a 260-345 MB node process (about 3 GB together), on a Mac close to running out of swap.

- A shared pools cache. `bullswarm pools --json --max-age <seconds>` answers from `<home>/cache/pools.json` when it is at most that old, before the rest of the CLI loads (measured: 46 MB and 0.07 s, against 363 MB and 2.7 s for a rebuild). When the cache is older, one caller takes a file lock (`pools.lock`) and rebuilds it. The others answer at once with the last good set (`cache.source: "stale"`), or wait for the build if there is no cache yet. A lock older than two minutes belongs to a refresher that died and is broken. Every whole-set `pools --json` refreshes the cache. `--max-age` refuses `--pool` and `--force`.
- The mod reads that file directly while it is under 60 s old, so a refresh starts no process. When the file is older it asks `pools --json --max-age 60`. N sessions now cost one meter build a minute, not N.
- The same shared cache for the mod's other two reads, `workflow runs --json` and `assignments --json`, each a full CLI load (~280 MB). On 2026-10-21 there were 14 of each in two minutes across 14 sessions, up to 9 at once. Each cache is its own file (`runs.json`, `assignments.json`, each with its own lock). Their `--max-age` forms print exactly what the plain form prints, plus `cache` on the runs object; `assignments` stays a bare array. Every unfiltered plain `--json` read refreshes its file. A filtered runs list (`--all`, `--name`, …) never touches it, and `--max-age` refuses one.
- The mod takes runs and assignments at most 60 s old while nothing is in flight, 15 s while something is, and 3 s with a running step open, so progress keeps pace with its refresh. Pools stay at 60 s.
- The cache lock, after an independent review (grok, run qnkeas):
  - A lock over two minutes old is broken only when its holder process is gone.
  - A caller releases the lock only while it still holds its own token.
  - A caller that stops waiting for another's build now stores what it built.

## 0.38.17 — one per-round count; the low-yield stop fires at 1 to 3 new

Why: the 0.38.16 benchmark (benchmark-0.38.16-report.md) found 3, 4, 6, 3, 3, 1 new findings a round. The low-yield stop never fired, because it needed two rounds in a row of 1 or 2. The out-of-rounds wake also said "new per round 3, 4, 7, 4", but the result's `findings.rounds` said 3, 4, 6, 3: the event added findings reported still open again, and the result did not.

- One per-round definition. `perRound` counts new findings only, everywhere: the out-of-rounds event, the low-yield `loop.passed` event, the watch lines and the waiting note. It now matches the result's `findings.rounds`. Findings reported still open again are carried beside it as `reopenedPerRound`, which matches the result's `findings.stillOpen`, and are labelled `reopened per round …`. The field is present only when some round reopened one.
- The low-yield stop's default is now `{max: 3, rounds: 2}` (was `{max: 2, rounds: 2}`). The loop ends after 2 reviewed rounds in a row that each found 1 to 3 new findings at or above the floor, with every area reviewed in them. Only new findings count toward `max`. A round in which a finding was reported still open again never counts toward the stop, because a fix that did not hold keeps the loop going. On the benchmark's sequence, with its rounds 3 and 4 reopening one finding each, the loop now stops after round 6 and not before. 3, 4, 6, 5, 4 keeps going. `until.yield: {max, rounds}` and `until.yield: false` work as before.

## 0.38.16 — review areas must be mainly non-functional, a low-yield stop, and pool holds, reserves and 5h-seat routing

Published 2026-10-15. 0.38.12 to 0.38.15 were never published on their own; their notes below ship in this release.

Why: the 0.38.15 benchmark (benchmark-0.38.15-report.md, checked by Second Mate) showed the severity floor works but the loop still never ran dry (9, 4, 2, 4, 3, 5 new a round), the orchestrator extended it to 6 rounds (rounds 5 and 6 alone cost 0.49M worker tokens), and the non-functional area was never added because one word in a mixed area counted.

- A review area counts as non-functional only when it is mainly so: every part of it (split on commas, semicolons, slashes and "and") names performance, structure or tests, by whole words ("structure", "structural", "design", "readability", "refactoring", "code quality", "architecture", "maintainability", "tests" all count; "data structure", "schema design", "table structure" and "database design" do not). The 0.38.15 check was unanchored (`scal` matched "scalar functions", `test` matched "test of NULL handling") and one word anywhere counted, so the benchmark's "errors, constraints, all-or-nothing, transactions, performance" stopped "non-functional: performance, code structure and test quality" from being added. The same rule drives the rotation.
- Low-yield stop: a dry loop also ends after 2 reviewed rounds in a row that each found 1 or 2 new findings at or above the floor, with every area reviewed in them and none still open. The last round's fixer runs first. The loop passes with reason `yield`; the watch prints `stopped on low yield in round N · new per round …`, the result has `findings.yieldIn` and its reason says `ended on low yield`. `until.yield: {max, rounds}` changes it (max 0-10, rounds 2-5) and `until.yield: false` turns it off. It never applies when a fixer runs before the review, and a clean round still counts only toward `dry`.
- A loop out of rounds names its new findings per round and its workers' tokens so far (output plus reasoning, as reported): in the event (`findings.perRound`, `findings.tokens`), the watch line and the waiting note, so an extension is weighed against its cost.
- Every findings field a real run writes (severity, belowFloor, long-title keys, still-open rounds, out of scope) and the new `yieldIn` result field are checked through the durable-state and result checks on a real kernel run, as e12c114 did for `belowFloor`.

## 0.38.15 (not published separately; ships in 0.38.16)

Why: in the 2026-10-14 minisql benchmark on 0.38.12 the orchestrator used the dry review loop with three area reviewers, but the loop never ran dry (38, 23, 15, 16 and 15 new findings a round, the tail mostly obscure), and all three areas were about query results: nobody reviewed speed, structure or the tests, which is where the blind judges ranked the engine last (architecture 3.5, tests 4) and where a 2,000-row update took 24.7 s.

- Dry stop with a severity floor: a finding can carry `severity` (`everyday`, `edge` or `obscure`), and a round is dry when it has no new in-scope finding at or above the loop's floor (`until: {"step": "review", "dry": 1, "floor": "edge"}`, `edge` by default). A finding under the floor is recorded (`loops[i].findings.belowFloor`), handed to the fixer only in a round that runs it anyway (marked minor), and never reopens the loop. A finding with no severity counts as at the floor, so existing programs behave as before; validate warns `review-no-severity`. Every reviewer is told what the three levels mean and which ones keep the loop going; the loop line reads `until review finds nothing new at or above edge`.
- A non-functional review area by default: a review whose `areas` name nothing past correctness (performance, structure, tests, maintainability…) gets `non-functional: performance, code structure and test quality` added (validate says `review-area-added`); a single reviewer without areas is asked about performance, code structure and whether the tests would catch a regression. `until.nonFunctional: false` keeps a review on correctness alone.
- The rotation is never all correctness: with fewer reviewers than areas, the last reviewer takes a non-functional area every round and the others rotate over the rest. The rounds needed to review every area (and validate's maxRounds check and its `areasPerRound` hint) follow that rotation.
- Pattern 6 of the skill and the plan contract's dry-loop example now name a performance/structure/tests area and a `severity` field.
- A build or chore step whose worker wrote its files outside the run's cwd no longer fails `not-produced: no file changed` (Second Mate, 2026-10-14: six runs with a cwd in ~/Repo/second-mate-desk edited ~/Repo/second-mate-hands/atlas/effort-atlas.html by shell commands, and all failed though the work landed). When the cwd shows no change, Bullswarm reads the worker's own tool calls from its stream: the paths its Edit/Write calls name, and the absolute paths and `cd` targets in its shell commands. A named file changed since the attempt started counts; under a named folder, only changed files whose name the worker's commands mention count, so another agent's edit nearby is not credited. Loose scratch files straight in a temp folder do not count. The step succeeds, its deliverable fact lists `outsideCwd`, `watch` prints `changed outside cwd: …`, `runs result` shows `changedOutsideCwd`, and the decision-log row records the count (`src/workflow/outside-writes.js`).
- Those false failures no longer count against a pool: a decision-log row marked `falseFailure` is left out of the ok share, as a cancelled one is. `bullswarm strategy recheck-not-produced` lists old `not-produced` rows whose worker wrote files outside the cwd (and the same-pool retries they caused), and `--yes` marks them; on this machine it finds exactly the 9 rows of those six runs and leaves the 2 real ones.
- The run state accepts the severity floor's own fields (`findings.rounds[].belowFloor`, `known[].severity`, `known[].belowFloor`); before this the kernel stopped on `belowFloor is not allowed` the first time a review round was saved (benchmark run yr6rri).
- `bullswarm pools`: a 5h reading whose reset has passed is 0% of a fresh window, not near its limit and not burst-gated, until a new reading lands (seen at 23:00:41Z: a 22:58 reading of kestrel at 76%, reset 23:00, still showed `5h=76% NEAR-5H-LIMIT`).

## 0.38.14 (not published separately; ships in 0.38.16)

### Routing: hold list, opt-in reserve, fit before reset, stale meters, 5h seats (BS-kernel-5h)

Why: on 2026-10-14 the Kestrel Team seat (`claude-code:kestrel`, a 5h window and no weekly limit) lost 79 points of its 13:00-18:00Z window while weekly pools took the work, command-code had to be switched off by hand to keep it for a preview, and a step went to `claude-code:wren` while its meter was 429-stale at 75% of 5h.

- Hold list: `bullswarm strategy hold <pool> --until <date|24h|3d> --reason <text> --yes` keeps a pool out of routing until that time, after which it is back by itself (`strategy unhold <pool> --yes` ends it early). `bullswarm pools` shows `held until <date> (<reason>)`; a pick's reason and a step no pool can take name the hold and when it ends.
- Reserve, off by default: with none set every pool is burned to 100% by pace, as before. `bullswarm strategy set-reserve <pool> <pct|off> [--window 5h|weekly|monthly|all] --yes` keeps that share unspent: the pool gets no new work while the window's reading, or its projection with work in flight, is at or above 100 - pct. Nothing is time-boxed or stopped; the pool takes work again when the window resets. `pools` shows `reserve 40% (5h)` and, once reached, `at reserve · 5h 76% >= 60%`.
- Fit before reset: an expiring-soon pool's urgency is multiplied by the share of the step's expected minutes that runs before the reset, and a step with less than a quarter before it is not urgent there (it still competes on surplus, and is never refused). The reason says `× 43% of the task before the reset`; candidates carry `fitBeforeReset`.
- A 5h-only seat counts as expiring soon for its whole 5h window (0.38.13: its last 2 hours), so while it is behind pace it ranks ahead of pools whose quota does not expire for days. A one-day replay of 2026-10-14's 247 routing decisions over the real meter history (bullswork/sim/kernel-5h-day.mjs) put the 13:00-18:00Z window's loss at 19 points with this rule, against 79 actually and 67 with the 2-hour rule, with the seat enabled all day.
- Stale meters: a reading more than 10 minutes old is charged the spend it has probably missed (the pool's measured rate × the minutes past 10, per window; 5 points with no measured rate; at most 50), so a pool with a fresh reading wins a close call. The reason says `stale meter charged: claude-code:wren (70m old: 5h +17.3, weekly +1.3)`; candidates carry `staleMeter`.
- Not done: declaring the interactive agents that share a login (order item 7). The meter already counts their burn in the measured rate; a reserve covers the case where an owner needs headroom kept.

### Meter reads

Why: on 2026-10-14 ten or more Bullswarm processes read the same usage endpoint in the same second and got a 429. Each attempt forces a live meter read at its start and end once the cache is a minute old, and every Claude session's mod polls `pools --json`, so parallel runs each made their own call.

- Meter reads are single-flight per pool: one process calls the provider at a time (lock `~/.bullswarm/meters/<pool>.fetch.lock`, taken over after 90 s or when its process is dead). A caller that waited takes the reading or the hold that call left, and a forced read accepts a reading another process took in the last 30 s, so ten attempts starting together make one call. A forced read after a usage limit still makes its own call.
- `BULLSWARM_METER_SNAPSHOT_DIR`: set to a directory an external sampler writes (`<dir>/<pool>.json`, the `readUsage` shape plus `error`/`state`), an unforced read takes that file while it is under 10 minutes old (meter source `snapshot`) and makes no provider call; an older, missing or undated file falls back to the live read above. The file's `error` shows as the meter error (a 401 marks the sign-in failed). A window the file lacks is taken from Bullswarm's own cache until that window resets (a status-line sample can omit `seven_day`, which made a weekly seat look 5h-only), and a quota refusal recorded after the file's capture still wins. From the meter hook by Hands (Second Mate fleet).
- A forced read (an attempt's start or end, `pools --force`) no longer goes through an active 429 hold; it takes the stale reading with the hold's error instead. A sign-in or network hold still lets it through. Measured 2026-10-14: six attempts in a row each forced a call into a 429 hold and got another 429.
- `bullswarm pools --pool a,b`: reads and shows only those pools; the others are not polled. An unknown pool exits 2.
- Every provider usage call appends one line to `~/.bullswarm/meters/reads.jsonl` (time, pool, pid, forced, ok, error), so endpoint load can be counted.

## 0.38.13 (not published separately; ships in 0.38.16)

- A 5h-only seat (a Claude Team seat whose meter has no weekly window, such as `claude-code:kestrel`) now counts as expiring soon in the last 2 hours of its 5h window. Before, only weekly and monthly windows could be, so the router let that seat's unused 5h quota expire every five hours while it sent work to pools with less spare quota. Its urgency (surplus divided by the share of the window left) now ranks it first, `bullswarm pools` tags it `EXPIRING-SOON`, and the route reason says "of the 5h window left".
- Spend rates and subscription attribution for such a seat use its 5h window, not the weekly default.

## 0.38.12 (not published separately; ships in 0.38.16) — review loops stop when a round finds nothing new; a worker that changes no file for an hour is stopped; Claude workers use the login the meter checks

Why: in a benchmark run on 2026-10-12, a fix-and-review loop that waited for the review to pass never ended (each round's reviewer found 12 to 22 new things), every reviewer looked from the same angle so 3 parser bugs got through, and a tests step passed on a compile check alone. This release lets a loop end when its review finds nothing new, spreads reviews over different angles, and warns about each of those program shapes.

- workflows: a loop can stop when its review finds nothing new ("dry"): `until: {"step": "review", "dry": 1}` on a review whose answer lists `findings` (`[{title, inScope, stillOpen?}]`). The loop keeps the known findings, tells every later review what is already known (report a known finding again, `stillOpen: true`, only when its fix did not hold), decides right after each review (a step beside the review that is still running is waited for before the loop passes), and runs its other steps only when the round found something to fix (a new in-scope finding, or a known one reported still open); a step it skips is recorded `skipped (nothing to fix)`, never proven, and a reason that would say `all N steps succeeded` names it instead (`all 6 steps finished: 5 succeeded, 1 skipped (nothing to fix): fix`). It ends `dry` (`loop harden ended dry in round 2 of 3 (1 finding)`), and the result's `loops[i].findings` lists the known titles. A round still merges, and a clean one still skips its fixer, when a step beside the review has failed; a reviewer that answers again (a `step rerun` of it, or of the work it reviews) has its round merged again, even after the loop ended dry or the caller ended it with `workflow continue`: a new finding sends the loop back into that round and the fix runs with it. Only a loop step that can change files (lane `build` or `chore`) counts as a fixer: a reviewer is blinded only to fixers, and a loop whose other steps only check (a lint, a test run) asks no `stillOpen` and can end dry. The "Already known" list names only earlier rounds' findings and lists out-of-scope ones apart; `workflow wait` and the result's `loops[i].findings.stillOpen` count known findings reported still open per round. A build before the review in a loop that also has a fix after it (`[build, review, fix]`) runs in round 1 only and is then skipped; the fix after the review is the only step handed the findings (before, the build was rebuilt every round with the findings the fixer already had). A test run before the review still reruns after each fix. Field and evidence loops run exactly as before. Benchmark 2026-10-12: a loop until `review.passed` found 12, 22, 20 and 19 findings and never passed.
- workflows: a review in a dry loop can take `areas` (2-3 angles) and `areasPerRound` (default: the number of areas, at most 3): it runs as that many ordinary steps `review-area-1` … in parallel, each round from a different area, rotating so every area is read; a dry stop needs every area reviewed after the last finding. In the benchmark every reviewer probed the same angle and 3 parser bugs survived.
- workflows: three fixes to dry loops. A loop that passed (dry, or ended by `workflow continue`) and is reopened by a new finding (a `step rerun` of its review, or of the work it reviews) now resets the steps behind it that already ran, at once, through a gate as well (a gate the caller passed waits again, because the approval was of the old result); if one of those steps is still running, the loop waits for it to finish and then reopens (before, the kernel stopped with `workflow scheduler invalid: active action "ship" has an unfinished dependency` and left the run `interrupted`); before, when the loop was already in its last round nothing reran them, so `ship` kept its result made before the new fix and the run completed with it. A fixer the caller accepted after it failed (`step accept`), and that a later clean round then skips, stays `accepted by choice` in the result, the proof line and `workflow wait`; before, the rerun that starts the round erased the accept and the step read `skipped (nothing to fix)`. `workflow wait` and `runs show` name a step a dry loop skipped (`✓ fix skipped (nothing to fix, loop harden round 2)`) and an accepted one (`accepted by choice after <failure> · <reason>`) and no longer say `deliverable files produced` for either; `runs show` counts the skipped steps apart on its `actions` line.
- validate: five advisories. `compile-check-only`: a step whose only command check compiles or parses the files (`python -m py_compile`, `node --check`, `tsc --noEmit`, `cargo check`, …) proves they parse, not that a test passes (in the benchmark a tests step was accepted on `py_compile` alone). `review-loop-until-passed`, `dry-loop-too-short`, `review-one-area` and `dry-loop-fix-first` (a fix before the review, on work built outside the loop: round 1 runs the fixer with nothing to fix) for review loops. `workflow plan contract` prints the dry form, the findings answer and a second example (`dryLoopExample`); the skill's lesson 6, program.md and a new patterns.md pattern 6 teach it.

- routing: the default `claude-code` pool's workers now run with `CLAUDE_CONFIG_DIR` removed, so they use the same macOS keychain entry the meter checks. Claude Code reads `Claude Code-credentials` only while that variable is unset, and `Claude Code-credentials-<first 8 hex of sha256(path)>` whenever it is set, even to `~/.claude`; workers set to `~/.claude` read the second entry and failed `OAuth session expired` while the pool looked healthy. A caller running under another home (e.g. `CLAUDE_CONFIG_DIR=~/.claude-kestrel`) no longer leaks into the default pool. Named homes (`claude-code:<slug>`) keep their explicit dir and the hashed entry. One function (`claudeHomeLaunch`) now gives both the worker's environment and the entry the meter reads. A pool can list variables to remove in a new field, `unsetEnv` (also with `BULLSWARM_DISABLE_CLAUDE_PROFILES=1`, and in a test process). A pool whose home has no login at all now reads as a sign-in failure (`sign-in failed (meter read no_token)`) and is left out of picks until a login reads, rather than taking steps that all fail sign-in. A home whose token has only lapsed still has a login (Claude Code refreshes it on its next run): the default pool's meter reads `expired`, not `no_token`, and the pool stays pickable. A named home (`claude-code:<slug>`) whose token has lapsed is still not discovered as a pool until a `claude` run on it refreshes the token, as before. Without the variable `claude` also reads its settings from `~/.claude.json`, which lists the user's own MCP servers (a Railway and a WhatsApp server on the author's machine), so the default pool's workers now start with `--strict-mcp-config` (they run with permissions skipped, and a Railway or WhatsApp server must not start in them). That flag ignores every MCP configuration except `--mcp-config`, which Bullswarm never passes, so a default-pool worker now has no MCP server at all: before this release, under `~/.claude`, it read no user-scope server but still loaded the plugin servers in `enabledPlugins` and the claude.ai connectors, and those are gone from it. A named home (`claude-code:<slug>`) keeps its spawn and its connectors, so a step that needs a connector (an `outward` step that publishes through one) should name such a pool in `route.pools.use`. Telling two homes on one account apart now reads the default home's account from `~/.claude.json`, where Claude Code keeps it when the variable is unset, and the login command a meter error prints is quoted for the shell.
- routing: a retry that moves pools (after a sign-in failure or any other) tries the pools that would run the same model first, then the same model family (another Opus), then the rest; pace ranks inside each tier. The router's own order comes first: a pool it ranks last over the whole list (a 5-hour forecast past 100%, or near its 5-hour limit while another pool is behind pace) is not picked for its model while another pool is not. Before, a sign-in failure on one Claude account went to Grok while two other Claude accounts on the same model were healthy. Route, pin, capability tier and spent windows still filter first, and nothing is stored.
- watch: a step that stays stale with no progress (no file change for a step that writes, no output for any other) is warned again each further window, 20 or 10 minutes, as `⚠ <step> still looks stale (warning <n>) · no file change for <time>: <reasons>`, and each warning wakes `--until trouble` again; progress that leaves it stale restarts the window, not the level. A watcher that starts late (or is relaunched with `--since`) on a step that keeps printing while stale prints it at the level an all-along watcher would show (`warning 1`, then `warning 2` a window after the output stops), not one level per window since it went stale; for a step that writes files the level still counts the windows up to its last file change. Before, one stale line per attempt was easy to miss while a build worker read files for over an hour. The `attempt.stale` object keeps its fields and adds `level`, `noProgressSec` and `progressBy`. The lines still stop nothing. A failed edit is not a file change, for the stale score and the stop alike: a worker retrying an Edit that fails (`old_string` not found) changed nothing, but each retry used to move the last-file-change clock, so it was never stopped or warned; an edit still in flight counts from its start, one that finished well counts, and a failed one neither counts nor breaks a command repeat.
- dispatch: a `build` or `chore` worker that changes no file for `BULLSWARM_WORKER_NO_PROGRESS_SEC` (default 3600 seconds, `0` turns it off) is stopped as `stalled` (`stalled: no file change for 60 min, the worker was stopped`) and gets the step's one retry on another pool. The silence limit restarts on any output, so a worker calling read-only tools never reached it. The file change is the one the stale score reads (an edit in the event stream, or a changed file in the workspace); a worker with no event stream, an `analyze`, `act` or outward step is never stopped by it. The attempt records `noProgressSec` and its needs-you header reads `worker changed no file`; every step it can stop is one the stale score treats as writing, and an edit that scrolled out of the stream's rolling tail still counts. A commit counts as a file change (HEAD moving, as the deliverable check counts it), so a worker that writes and commits in one shell command is not stopped while it works. In the stale score, no file change for twice its window (40 minutes) is stale on its own, so a worker that keeps reading different files is warned before the 60-minute stop; with fewer than 5 commands since its last change, or a limit below 40 minutes, the stop can come first.

## 0.38.11 — a 5h-only seat is paced on its 5h window; Claude Haiku 5.5 priced

- routing: a seat whose provider reports only a 5-hour window (a Claude Team seat: the usage API returns no weekly figure) is now paced on that window: surplus = 5h elapsed − 5h used, and a window not yet opened counts as wholly unspent. Before, it read `unmetered surplus=0` and routing reached it only once every other pool had fallen behind, so its 5-hour windows expired unused. `bullswarm pools` reads `5h used 48% elapsed 52.1%`, and Fleet names a `5-hour window`. Pools with a weekly or monthly window keep 5h as a gate only.
- pricing: Claude Haiku 5.5 has a price row (read 2026-10-09): $0.10 input / $0.01 cache hit / $0.125 5m write / $0.20 1h write / $0.50 output, and for a request whose prompt is over 100,000 tokens $0.50 / $0.05 / $0.625 / $1 / $2.50. A row's `longContext.thresholdTokens` now tiers any request no reader tagged, so Claude transcript requests are priced one by one. A provider-reported attempt whose prompts together pass the line takes its transcript's requests when they add up to the same total; otherwise the pricing pass leaves it unpriced rather than charge the low rates.

## 0.38.10 — prices dated by when the attempt ran; Sonnet 5.5 cache reads $0.20 before 7 Oct

- pricing: a rate card can carry dated history (`pricingHistory`: earlier rates, each with the time it ended), and an attempt is priced at the rate in force when it started. Anthropic cut Claude Sonnet 5.5 cache reads from $0.20 to $0.10 per million on 2026-10-07 (release notes); 0.38.9 applied $0.10 to every date. Attempts started before 7 Oct now price at $0.20 (all 48 on the live home), later ones at $0.10.
- pricing: the automatic pricing pass also re-prices an already-priced attempt when the rate in force at its start differs from the card it was priced with. On the live home this corrects 2 Opus 5.5 attempts from 22 Sep that were priced with the card from before 23 Sep, where Opus 5.5 inherited Opus 5's price ($29.26 → $15.20, $13.90 → $7.74). Attempts priced at the right card are left alone.

## 0.38.9 — automatic pricing catches up when a rate card arrives; codex long-context pricing

- pricing: the automatic pricing pass now prices attempts whose token counts were measured but whose model had no rate card yet. It only revisited unknown or byte-estimated attempts, so a model that gained its price in a release (Sonnet 5.5 in 0.38.8, the gpt-6 rows in 0.37.3) stayed `unpriced` until someone ran `reprice --apply`. Such attempts are now priced from their own recorded counts at today's card (no transcript lookup, no ledger tries), and a new package version or a changed connector override re-reads every run once. On the live home this prices 92 attempts (about $63).
- pricing: codex long context. OpenAI charges more for a request with over 272K input tokens; the codex rows for gpt-6-astra, gpt-6.1-sol, gpt-6-luna and gpt-5.6-sol now carry those rates (`longContext`, read 2026-10-09; the page lists none for gpt-6-sol, gpt-5.6-terra or gpt-5.6-luna). Codex's transcript reader records each request from its `last_token_usage` and tags it short or long, so a long request is priced at the long rates — but only when the requests add up exactly to the window's total; otherwise the one combined record (short rates) is kept. Checked on a real gpt-5.6-sol session: 4 of 111 requests were long, adding exactly the hand-computed $0.50 ($11.84 → $12.34). An attempt measured only from codex's stream total stays at the short rates.
- pricing: Claude Sonnet 5.5 cache reads are $0.10 per million (0.05x input, the pricing page's footnote 2, read 2026-10-09); 0.38.8 carried $0.20. Claude Code's own reported cost matched $0.20 on 41 of 45 attempts, so its bundled table differs from the published page; the dashboard's API price follows the page.
- pricing: command-code prices gpt-6-luna ($0.10 / $0.01 / $0.125 / $0.50) and claude-sonnet-5-5 ($2 / $0.20 / $2.50 / $10) at commandcode.ai's published rates (input / cache read / cache write / output); 20 command-code attempts on those models had no price.
- tests: the published-price guard covers codex (short and long context), grok and command-code, not only Claude.
## 0.38.8 — dashboard money says only what its source supports; proof counts on v3 runs

- dashboard: money says only as much as its source supports, in fewer words. An API price built from the provider's own token counts — reported, or summed from its transcript — prints plainly (`$4.01`, was `≈$4.01`): exact arithmetic at the dated rate card, checked on 2026-10-02 against all 251 priced codex attempts and 163 of 167 Claude attempts' own reported cost. `~` stays on prices estimated from text size. A total that leaves attempts out reads `≥$9.52` everywhere (was `at least $9.52 api · 6 unmeasured` or `≈`); the Runs day header and the Run page's spend rule (`25 of 26 attempts priced`) keep the counts. Every plan amount is a share of an account-wide meter, so it always carries `≈`, and a meter that did not move shows `—` (was `≈ $0.000`).
- dashboard: a missing price is named, not a dash. A finished run with nothing priced reads `not priced` on its Home card and `unpriced` in the Runs list; the Step page says `not priced · no rate card` or `not priced · no token counts`. The Run page's rows read `API price` and `plan share`; the Home legend is `≈ ~ estimate · ≥ partly priced`, the chart footnote `66 unpriced`, Stats' note `Money · 83 of 149 attempts priced`, the period sentence `Your 15 runs in this period: ≥$299.87 at API prices`, and a Budget pool with no runs `spent —` (was `api unknown`).
- dashboard: the Run header and timeline say `1 attempt` and `1 phase` (was `1 attempts`).
- dashboard: v3 runs report proof, not a verified share. Run records carry a `proof` count (proven, answer checked, accepted by choice, unproven, the words of the end-of-run proof line); runs indexed before this read it once from their own state and result, and nothing on disk is rewritten. Home says `Steps: 30 proven · 50 answer checked · 4 accepted by choice · 19 unproven`; Stats' outcome panel says `Proven 30/103 steps` and `All proven 23/58 runs`, and its Model panel counts fully proven runs. The old `verified 0 (0%)` came from the one v2 run left in the period. A Run page header shows the run's proof line, and a Runs row's ✓ is amber when a step was unproven or accepted by choice.
- dashboard: one run count. Home reads `Runs: 56 · 43 one-step · 13 workflows` and Stats `56 runs (43 one-step · 13 workflows)`, matching the `Your 56 runs` sentence (the figure used to lead with the one-step count alone).
- dashboard: a step whose check failed and that the caller accepted reads `accepted by choice` on its Step page header and result, not `succeeded`, and its timeline row keeps the ✗ with `check failed · accepted by choice`.
- dashboard: the Runs list's clock is the finish the row is filed and ordered by (a run still going shows its start); it showed the start, so a run begun at 23:48 sat under the next day, out of order. Under 120 columns the goal keeps 30% of the row (the project narrows to 10 and `3/3 steps` to `3/3` first): at 80 it kept 9 cells.
- dashboard: Budget's header says how fresh the newest meter is (`meters read just now · 1 older`) and an old reading is named on its own pool (`codex · meter read 14h ago`); the header used the oldest pool's age, so one stale meter made every fresh one look 14 hours old.
- dashboard: Fleet shows the router's pick right now for each tier (`next pick → claude-code:w · build lane · most-behind capable pool…`), the pick `bullswarm run --dry-run` makes, with no probe or ledger entry; it is read only while Fleet is open, once a minute.
- dashboard: Home's running rule counts the runs waiting on you (`running · 1 needs you`).
- dashboard: on a v3 run, `o` and `v` say the run has no planner instead of opening the v2 planner panel (`Session · pending` on a finished run). Help matches the keys: Step's `a · o · p` are listed, `t` is the Run phase list under 100 columns, the spend chart opens Stats › Spending (there is no Trends tab), the old rebinding note is gone, and the help button reads `? help`.
- dashboard: the Step page's right column grows between 120 and 160 columns (53 at 140, was 40); Stats' licence panel says `reset 17 Oct`, so the shared label column no longer cuts every pool name; Home's recent rows show one money phrase (`at least $9.25 · 1 unmeasured`, the phrase alone under 100 columns) instead of a cut pair; Stats' licence reset date is the local day, as Budget says it; Home's pace word is `fast` as on Budget (JSON `paceWord` unchanged); `1 attempt with a meter reading`; a lower bound of nothing reads `at least $0`; a skipped gate reads `skipped · condition not met: review.passed is false`.
- dashboard: a pool's slice of a Stats spend bar is its known subtotal when one of its attempts went unpriced, as the bar itself is; its whole slice was dropped and drawn as `unallocated` (2 Oct: $41.87 of $45.97).
- pricing: `claude-sonnet-5-5` has a price row ($2 input, $2.50 / $4 cache writes, $0.20 cache reads, $10 output per million, from Anthropic's pricing page on 2026-10-02); 34 attempts in a week had recorded no API-equivalent price although Claude Code reported one. `bullswarm workflow reprice --apply` prices the runs already recorded. A new test pins every dispatched Claude model's row to the published rates.
- pricing: `scripts/check-rate-cards.mjs` compares each attempt's rate-card price with the cost its CLI reported, read only. On the owner's home it agrees for 161 of 165 Claude attempts (a resumed attempt is compared with its session's total, which is what Claude Code reports); grok's CLI reports 0.34x the published xAI price, so Bullswarm keeps the published one.
- mcp: the server exits only after its last reply has been written out. A reply larger than a pipe's 64 KB buffer (`bullswarm_pools` crossed it with this release's price rows) was cut off before its end when the client had already closed its input, so the call never answered.
- docs: README, the guide and the skill say briefly that issues and pull requests are welcome, optional, public, and that an agent asks its human first.

## 0.38.7 — honest reviews by default; dead sign-ins and instant refusals no longer cost a retry

- pick: a pool whose latest meter read was refused for its sign-in (HTTP 401, or a 403 its provider calls an auth error) is out of the pick with the reason `sign-in failed (meter read 401)`, however old its cached numbers are, and `bullswarm pools` and the strategy preview show it as not ready (no tier's route). Nothing is remembered beyond that reading: when its hold ends the next pick reads again, and a successful read makes the pool pickable. A 429 or a network error on the meter read changes nothing.
- retry: a refusal at start (failure kind `auth` or `model-not-in-plan` with no file changed and no tool call) is picked again at once and does not use the step's one automatic retry: a dead sign-in skips that credential's pools, a model the plan does not include lets the same pool run another model of the tier. At most 3 such re-picks per step, counted from its stored attempts so a resume does not reset them; only for an analyze, build or chore step with a retry, never an `act` or `outward` step; any tool-call record in the stream counts as work whatever its name (a codex `mcp_tool_call`, any Claude Code tool, MCP tools included), an empty stream is no work, and a missing or unreadable one is not a refusal; the needs-you try line and the step page read `refused at start: sign-in failed · picked again`.
- guidance: a review is now placed by quota like any step, kept honest by `blindTo` and numbered checks; `route.independentOf` is documented as an opt-in for when you want another provider (which may still serve the same model). Examples in the skill, the docs and `plan contract` no longer use it. No behaviour change.

## 0.38.6 — no import cycles

- internal: no module under `src/` imports itself back through its imports any more (13 import cycles removed by moving four small helpers into their own files; `reprice`'s command-line part is now `src/workflow/reprice-cli.js`). Behaviour is unchanged; a new test fails if a cycle comes back.

## 0.38.5 — plan validate --try-checks (0.38.4 republished)

- release: 0.38.4 was tagged but never published to npm (a test read only the `## Unreleased` changelog section, which the release empties); 0.38.5 ships 0.38.4's changes. The docs site builds again: three wrapped lines that began with a `<placeholder>` were read as HTML.

## 0.38.4 — plan validate --try-checks

- plan validate: `--try-checks` runs each step's command check once, now,
  against the current tree, the way a step runs it (same shell, folder,
  environment and timeout), and prints one `try` line per check with its exit
  and last output line (or `timed out after <n>s`) and the names of any files
  it changed, ignored files and folders outside git included. A check that
  exits non-zero or times out also prints the last 20 lines of its output,
  indented under the try line, so the error is visible. A check that reads the step's output is not tried, and the results never
  change the exit code. Without the flag validate still runs nothing; when the
  program has command checks it now says so (`checks   not run · add
  --try-checks …`, and `checks: {tried: false, commands}` in `--json`). Use it
  for checks that are safe to run now: a missing module or command on a `try`
  line means the check itself is wrong.
- docs: `workflow step accept` on a failed step inside a loop does not end the
  loop; to stop a loop early let it run out of rounds, then
  `workflow continue <run> <loop>` (recorded as condition not met).

## 0.38.3 — Blind reviews and a reorganized skill

- steps: a v3 step may declare `"blindTo": ["<step id>", ...]`, naming steps
  that run before it (directly or through others). Its task still lists each
  named dependency, but without that step's output file or checked answer,
  and a loop's `Previous round` block leaves out that step's answer and output
  (it still says the step ran, its status and its evidence); the step waits
  for it as before. Use it on a review of a build step: in a real run a
  builder's answer explained a deviation away with a credible reason and the
  reviewer passed with no findings, while the same reviewer without the
  answer caught it. Validate and `workflow add` refuse a non-array, an unknown
  id, a step that does not run before it, or the step itself, like
  `route.independentOf`, which is unchanged: it still only picks the provider.
  `plan validate` prints `blind to <ids>` on the step's line.
- docs: the review and critique examples in `patterns.md` and `program.md`
  are strict: the contract as numbered checks, any difference a finding even
  when it looks harmless, intended or justified (the caller decides), and an
  answer with `checks` ({id, holds, evidence}) and `passed`, true only when
  every check holds. Find-then-check stays without `blindTo`, since a check
  works from the list the finder answered.
- skill: reorganized for progressive disclosure. `skill/SKILL.md` is now the
  short entry point a caller reads every time (25,122 bytes before, 12,198
  after): choosing `bullswarm run` or a workflow, one command block for each,
  a "Driving it well" playbook of ten rules from real runs, and a "Read this
  when" index. The rare paths moved to a new `skill/references/recovery.md`
  (15,988 bytes): the failure rule, needs-you blocks and their options, usage
  limits and no free pool, rate-limit backoff, stale steps and `step restart`,
  pause, resume and cancel, and a partial end, with the same real output.
  `operations.md` drops what now lives there (54,517 bytes before, 44,792
  after) and gains the watch modes and the real `add`, `wait` and `continue`
  output; `program.md` gains a "Writing a program" section (18,536 bytes
  before, 21,577 after). Every command, option and output line the old
  entry point named is still in the skill.

## 0.38.2 — Three large files split into one-concept modules

- internal: the three largest workflow files are split into one-concept
  modules, with no behaviour change. `src/workflow/dashboard.js` goes from
  3,613 lines to 2,002 plus 24 `dashboard-*.js` modules (1,837 lines);
  `step-model.js` from 2,540 to 588 plus 18 `step-model-*.js` modules (2,213
  lines); `v2-dispatch.js` from 2,039 to 1,191 plus 8 `dispatch-*.js` modules
  (917 lines). Each old file still exports the names the product reads from
  it; names only tests read are now imported from the module that holds them.

## 0.38.1 — Fewer wasted retries, honest no-pool reasons

- no eligible pool: when a pool lacks a tier only because free models are
  off for it, or because its plan was seen not to include the tier's model,
  the reason now says so (`free models are off for <pool>`, `<pool> has no
  <tier>-tier model its plan includes (plan excludes <models>)`, or `<model>
  is not in <pool>'s plan` for a model the step names), also under a step's
  route and in `run --dry-run`. Before, a routed step read only `no
  enabled pool left has a model on the <tier> tier`.
- dispatch: a worker can mark a blocker it may not change by starting a `##
  Not done` line with `outside:` (`- outside: tests/router.test.js fails on
  main before this change`); work tasks now ask for this. A step that fails
  `failed-evidence`, `not-produced` or `semantic` with such a line skips its
  one automatic retry and comes back to you at once, its `why` ending `retry
  skipped: the worker reported a blocker outside this step: <item>`; the saved
  attempt lists every such item as `outsideBlockers`. `schema` and process
  failures keep their retry.
- workflow add: a fragment may carry `blocks: {"<new step id>": ["<existing
  step id>", ...]}` to make existing steps that have not started also wait for
  a step it adds, for example a fix in front of a report (then `step accept`
  the failed step). It is the one change a fragment may make to an existing
  step; a started step, a loop's step, a gate, a loop or a cycle is refused in
  fragment words. A step already blocked behind a failed step stays blocked
  (it is not reset and blocked again). The output prints `waits    step <id>
  now also waits for <ids>`, and `--json` carries `waits`.
- advisories: a new `suite-wider-than-files` advisory names a step that owns
  files but runs a command check naming none of them (a bare `npm test`),
  because a failure elsewhere in the suite would fail a step that cannot fix
  it. Scope the command, or run the suite in a check step. Like every advisory
  it never refuses a program or changes an exit code.
- advisories: with `--json`, `workflow goal` and `workflow plan validate` no
  longer print advisory text; the advisories are in the JSON as `advisories`
  (the detached launch document always, a foreground result when there are
  any). In human mode `plan validate` now prints them on stderr, as `workflow
  goal` does.
- run --json: the verdict has top-level `pool` and `model`, the last attempt's
  (null when nothing was dispatched). `pick` keeps them too. Small flat
  objects such as the reasoning record now print on one line, so the verdict
  stays within 60 lines.
- workflow runs: the goal column skips constraint sentences that follow a
  dropped leading folder (`Work in /abs/path (git branch x). Do not commit.
  Fix the parser crash.` shows `Fix the parser crash.`); a goal that is only
  constraints shows the folder name.
- strategy: new `bullswarm strategy set-free <allow|never> [--pool <name>]
  --yes` (and `set-free reset --pool <name>`) stops free models being
  suggested, applied or dispatched, for every pool or one; a pool's own
  setting wins. A pool left with only free models for a tier is out of that
  tier with the reason `free models are off for <pool>`: a step no pool can
  take says it in its `why` and `routeCandidates`, `run --dry-run` says it
  too, and `strategy show` prints it under the tier. A model you name
  yourself is still allowed. `strategy show` prints a `free models:` line, and
  the low tier's basis stops putting free models first when every pool has
  them off.
- providers: a connector may list `modelPlanSignatures`, the text its CLI
  prints when the subscription's plan does not include the requested model
  (Command Code: `MODEL_NOT_IN_PLAN`). Only the provider's error output is
  read: stderr, and on an event stream the records the provider flags as
  errors (read even when the worker exits 0), so a worker's reply that quotes
  the code, even on a line starting `Error:` or in a clean final record, is
  still a reply. A hit is the new failure kind
  `model-not-in-plan` (a process failure, labelled `model not in plan`): the
  step's retry goes to another pool, and `state.strategy.planExcludedModels`
  records the model for that pool. The pool keeps running its other models;
  strategy, rungs, pins and dispatch pass that model over on that pool only.
  `strategy show` prints `not in plan: <pool>: <model>`. `strategy
  include-model <model>`, a changed `strategy set-subscription`, or turning
  the model back on for the pool clears it, and `workflow resume` reruns such
  a step.
- command-code: models are ranked by family (astra, sol, gpt, terra, luna,
  mini, fable, opus, sonnet, haiku, grok), so a newly listed model is ranked
  the day it appears and the newer version of a family ranks first
  (`gpt-6.1-sol` above `gpt-5.6-sol`, `claude-opus-5-5` above
  `claude-opus-4-7`). Dated prices and the deliberate overrides (`gpt-5.4` and
  `grok-4.5` medium, `minimax-m3` high) stay as rows; kimi and glm stay
  unranked.

## 0.38.0 — The removals release: v3 only, saved runs view-only, less code

- removed: the mechanisms program v3 replaced (0.37.0) no longer run. The
  preflight scout (`--scout`, `--no-scout`), the dispatched Workflow Planner
  (`--orchestrator`, `--orchestrator-model`, `--orchestrator-strict`,
  `--strict-orchestrator`, `--suggested-plan`, `--planner-reasoning`), the
  caller-planner gap turn (`workflow plan show`, `workflow plan submit`),
  whole-plan revise (`workflow plan export`, `workflow plan revise`),
  `workflow plan contract --v2`, the v2 repair loop (`defaults.verifyRounds`),
  the kernel-written digest and review tasks, and goal requirement
  extraction are gone. For one release each removed flag and verb exits 2
  with one sentence naming its replacement: a first step your later steps
  depend on instead of the scout; a program you write, or a step whose answer
  is a list of steps appended with `workflow add --from-answer`, instead of
  the planner; `workflow add` and `workflow step rerun` instead of revise.
- v2 programs: a `bullswarm.workflow.program.v2` is refused by
  `workflow goal --program` and `workflow plan validate` with exit 2, before
  any run folder exists: `bullswarm.workflow.program.v2 is no longer accepted
  for a new run; write a program.v3 (bullswarm workflow plan contract) and
  check it (bullswarm workflow plan validate --program <file.json>)`.
- saved runs: only a run marked `programFormat: 3` is driven. A run an
  earlier Bullswarm started (v2 and every earlier format, legacy included)
  is view-only: `workflow resume`, `goal --resume`, `pause`, `steer`,
  `step rerun`/`accept`/`restart` and the removed plan verbs exit 2 with
  `run <id> was started by an earlier Bullswarm and is view-only; start a new
  run: …` and change nothing (`workflow add` gives the same sentence with
  exit 1); the kernel refuses to resume one too. `workflow cancel` still finalizes a v2 run left live. Every saved run
  stays listed, shown and counted as before (`runs list --all`, `show`,
  `result`, `--summary`, `watch`, the dashboard, `stats`, History), and a
  saved repair-loop run keeps its recorded `next` text.
- legacy runs: `workflow runs show`, `runs result`, `watch` and `tui` on a
  run from before 0.27 print a bounded read-only summary built from its saved
  files instead of refusing; minutes or cost the files do not hold stay
  unknown.
- dispatch: every step follows the one failure rule: one automatic retry,
  then the caller; a usage limit goes straight to the caller; a transient
  rate limit backs off on its own pool only. The rules older runs used are
  gone with those runs' execution.
- `workflow capabilities` no longer lists `actionRoles` or the dispatched
  planner mode; roles and kinds stay only as the reader of saved v2 runs.
- The text judge (`judgeContent`) stays: `pools probe`, `health` and
  `contentUsableDespiteExit` in `bullswarm run --json` still use it.
- dispatch: a worker a signal stopped (the kernel's SIGTERM, a timeout) is
  recorded as `interrupted`, not as a `process` failure, on v3 steps too.

## 0.37.3 — Price-band model picks, tier-level reasoning, per-step model

- strategy: a connector can opt into a price band (`priceBand: true`; Codex
  does). Each tier then takes the best newest-generation model whose dated
  API price is no more than what served that tier one generation back, at the
  tier's normal reasoning. Codex now suggests gpt-6.1-sol for high (at high
  reasoning) and medium (at medium), since it costs less than gpt-5.6-sol and
  gpt-5.6-terra did; gpt-6-astra costs more than either. Without prices the
  family order decides, as before.
- codex: dated API prices for gpt-6-astra, gpt-6.1-sol, gpt-6-sol and
  gpt-6-luna, with cache writes at 1.25x input as OpenAI's caching guide
  states.
- claude: model discovery reads an alias row's model from its display name
  ("Opus 5.5"), as current Claude Code CLIs send it. Before, Opus 5.5, Sonnet
  5.5 and Haiku 4.5 could go missing, so a tier fell back to an older model or
  had none.
- claude, grok: each tier runs at its own reasoning level by default (high on
  high, medium on medium, low on low), as Codex already did; it was one level
  higher (xhigh, high, medium). A step's `reasoning` or `--reasoning` still
  sets any level.
- model: a v3 step may name an exact `model`, and `bullswarm run` takes
  `--model`. Only pools whose model discovery lists it stay eligible, spare
  quota picks among them, and no other model is substituted; validate, goal
  and `workflow add` refuse a model no enabled pool can run, naming each
  pool's reason. `--worker-model` now keeps the same promise: a pool that
  does not list the pinned model is no longer picked for it.
- workflow step rerun: `--avoid <pool>` works on a program-v3 run. It was
  refused as a step change; now the rerun step's pools route is the one
  change allowed.

## 0.37.2 — Real-use fixes: goal column, v3 result, routed note

- workflow runs: a goal that starts with a labelled folder ("Repo: <path>
  (note). …", as routed subagents write it) is listed by the words after the
  folder, like "Work in <path>".
- runs result: `--json` on a program-v3 run no longer prints `verified`, the
  implicit goal requirement or requirement gaps (v3 reports facts per step).
  The stored `result.json` is unchanged.
- mod: the note on a routed Agent call names what the worker left not done,
  as the note on a `bullswarm run` verdict already did.

## 0.37.1 — The Claude mod loads again

- mod: 0.37.0's `hooks/pools.ts` did not parse (a quote inside a
  single-quoted string), so reloading the Claude mod kept the previous
  version. Fixed, and a test now strips each hooks module's types and
  syntax-checks it.

## 0.37.0 — One model: steps, phases, gates and loops

- 0.37.0 in one line: a step is a run, and a workflow composes steps, phases,
  gates and loops. `bullswarm run` is a one-step workflow; `bullswarm workflow
  goal --program` runs a program you write. New programs are
  `bullswarm.workflow.program.v3`; v2 programs and saved runs still run and
  replay as before.
- workflow: program v3 has four blocks. `steps` (the work: `id`, `prompt`,
  `dependsOn`, and optional `phase`, `label`, `lane`, `effort`, `reasoning`,
  `route`, `answer`, `evidence`, `deliverable`, `files`, `retry` 0 or 1,
  `timeBox`), `phase` (a label that groups steps and changes nothing else),
  `gates` (`{id, dependsOn, when?, note?}`: the steps behind it wait for
  `bullswarm workflow continue <run> <gate>`, or only when its condition
  holds) and `loops` (`{id, steps, until, maxRounds}` 1-5: the steps run again
  until the condition holds). There is one condition form:
  `{step, field, equals?}` on a required boolean of the step's answer, or
  `{step, evidence: "passed"}`. A check is an ordinary step with an `answer`
  schema and/or `evidence`; roles, kinds, requirement IDs, `evidenceFor` and
  `verifyRounds` belong to v2 programs and are refused in v3.
- workflow: `answer` asks a step to write JSON to a file Bullswarm names; the
  file (at most 256 KiB), not the reply, is checked against the schema (a
  mismatch is failure kind `schema`), handed to the steps that depend on it,
  read by conditions and printed by `watch`, `wait` and `runs result`. The
  text of `runs result` on a v3 run prints `# answer  <step>  <json>` for each
  step that declares one (and no `# gaps` line), and `runs result --json
  --summary` carries it as the step's `answer` (`answerBytes` in its place when
  the answer's JSON is over 1 KiB; the full result holds it). A finished step
  whose answer passed its schema reads `answer checked`, not proven: a
  well-formed answer is the worker's claim, and only a command or schema check
  Bullswarm runs itself proves a step (the proof line counts such steps apart,
  `N answer checked: <steps>`).
- workflow: new verbs for v3 runs. `bullswarm workflow add <run> --steps
  part.json` (or `--from-answer <step>`) appends steps, gates and loops without
  changing anything the run has, and reopens a finished run. `bullswarm
  workflow wait <run> <id...>` reads until the named steps, gates or loops
  settle and prints their facts and answers (exit 0, 1 when one failed or the
  run stopped short, 2 on a timeout or unknown id). `bullswarm workflow
  continue <run> <gate|loop> [--rounds <1-5>]` passes a waiting gate or gives
  a loop more rounds. A run with only waiting gates or loops left is parked
  with status `waiting`; `watch --until trouble` wakes on it and prints the
  `continue` command.
- workflow: a v3 run's steps are never edited. `plan revise` on a v3 run
  accepts only reruns and otherwise refuses with "a v3 run's steps cannot be
  added, changed or removed with plan revise in this build; add steps, gates
  or loops with `bullswarm workflow add` …". The needs-you block and the
  refusals on a v3 run offer `add steps` / `then wait` (`bullswarm workflow add
  <run> --steps part.json`, then `bullswarm workflow wait <run> <added ids>`)
  where a v2 run offers `change the step`.
- workflow: a completed v3 run hands nothing back and prints no `your call:`
  (a v3 run is never "verified": every step succeeding is what it reports, and
  its `runs result --json --summary` carries no `verified` field). A
  partial v3 run's `restart` line names the run's folder: `start a new run:
  bullswarm workflow goal "<goal>" --cwd <run folder> --program <file.json>`.
- workflow: `bullswarm workflow plan contract` prints the v3 contract
  (`bullswarm.workflow.contract.v3`: fields, rules and an example that
  validates); `--v2` prints the contract of old programs. `plan validate`'s
  launch line names the absolute path of the program file you gave it.
- workflow: a v3 build or chore step in a folder that is not a git repository
  is now checked for a change: Bullswarm lists the folder before and after the
  worker (up to 5,000 files and 64 MiB, `.git` and `node_modules` skipped), and
  a step that changed nothing fails `not-produced`. In a larger folder the
  change stays unchecked, as before; name the step's `files` there.
- workflow: `bullswarm workflow goal --program` launches print `watch
  --until trouble` for a v3 run, since a gate or loop can stop it for you.
- run: `bullswarm run` is a one-step workflow. Its flags become a one-step
  program that the workflow kernel runs in the foreground, with no scout and no
  planner, and the run is recorded under `workflows/<id>/` with its rollup, so
  `bullswarm workflow runs --all` and `workflow runs show <shortId>` list it
  with the other runs. It no longer writes a separate task entry to the
  decision log: the step's attempt writes the one entry, as every workflow
  step does. The verdict keeps `ok`, `why`, `failureKind`, `retryAfter`,
  `pick` and `outFile`, and adds `runId`, `shortId`, `answer`, `answerCheck`
  and `attempts`; `why` is the run's own fact line (`all 1 step succeeded`, or
  the step's failure). The `--json` verdict is compact (about 50 lines): the
  last attempt's full usage (`meta.usage`, often 200 lines of cost detail) is
  replaced by `usage`, a short summary of the whole run (attempts, minutes,
  tokens, money with its basis), and the last field, `details`, names
  `bullswarm workflow runs result <shortId> --json`, where per-attempt cost
  lives. A caller that reads only the tail still finds its run. The text
  verdict ends with `run: <shortId> · details: bullswarm workflow runs result
  <shortId>`.
- run: a run gets the step's one automatic retry (a crash on another pool
  that can run it, a failed answer check on the same pool with the errors
  attached). `--no-retry` gives one attempt, as before. A usage limit is
  still never retried.
- run: a run passes by facts, as every workflow step does: the exit, its
  deliverable and, with the new `--answer-schema <file>`, a JSON answer the
  worker writes to a file Bullswarm names and Bullswarm checks against the
  schema (a mismatch is failure kind `schema`). A `build` or `chore` run must
  change a file, else it fails `not-produced`; ask a question on
  `--lane analyze`. A file git ignores counts when its bytes change (a
  deliverable in an `out/` that `.gitignore` lists), except tool caches and
  build output (`dist`, `build`, `coverage`, `target`, `*.log`,
  `*.tsbuildinfo`), and no worker prompt names a commit as a way to produce,
  so a retry is never steered into committing.
- workflow: `workflow runs` lists a goal that starts with a folder ("Work in
  /path/proj. Read every ticket…") by the words after the folder, or by the
  next line when the folder is alone on its line, so runs with the same
  lead-in can be told apart. A bare leading file path stays, shown by its
  name ("parser.js: fix …").
- workflow: a `## Not done` line that says `none`, `nothing` or `n/a` and
  then gives a reason or a scope (`- none for this build step. The review
  rounds belong to other actions…`, `- None — all done.`, `- nothing left`)
  is not an unfinished item, so the step no longer reads `returned early · 1
  not done`. A line that goes on to name work (`- none of the tests pass`,
  `- None, except the README update.`) still counts.
- run: new routing flags `--avoid-pool`, `--use-provider` and
  `--avoid-provider` (comma-separated), the same filters a workflow step's
  `route` takes. `--dry-run` prints the kernel's own first pick for the step.
- run: keep-on-caller and incumbency are gone. The calling agent is never a
  pool of its own run, so `keepOnClaude` is no longer in the verdict;
  `--no-caller` is accepted with a one-line notice for this release and
  will be removed. A run at
  the recursion depth limit is a plain refusal: `ok: false`, failure kind
  `depth`. Every step is routed by one rule, so nothing reads or writes
  `incumbents` in `state.json` or `config.callerName` (a new home no longer
  writes it), and the fleet view and the Claude Code mod no longer show
  "incumbent for".
- run: `--timeout <seconds>` kills the worker as before and the verdict reads
  `timeout after <N>s` with failure kind `interrupted` (a process failure), so
  it gets the one automatic retry on another pool; `--no-retry` gives one
  attempt. A new failure kind was not added: `interrupted` already has the
  right retry, and one more kind would change every failure table for one flag.
- mod: routed Claude Code subagents run on lane `analyze` with one attempt: a
  build run must change a file, so a subagent that only answers would fail
  `not-produced`.
- dashboard: a v3 run reads by its blocks. The Run page groups its steps by
  their `phase` (plan boxes and timeline rules carry the phase name), draws each
  gate and loop as a row of its own (`loop polish · passed in round 2 of 3 ·
  check's evidence passed`, `gate approve · waiting for you · <note>` with its
  `continue` command), tags each loop step's attempt with its round, and prints
  each attempt's checked answer under it. A run parked at a gate or loop reads
  `waiting at gate approve` with `next: bullswarm workflow continue <run>
  <gate>` on Run, Runs and Home. A one-step run shows no plan boxes and no
  phase frame. A v3 run or step never reads `verified` or `not verified`; the
  Step page leads its result with the answer. `bullswarm workflow runs --json`
  lists a parked run's `waitingFor`.
- run: the verdict carries `notDone`, `{count, items}` (the first five
  items, each at most 160 characters), when the worker's report listed
  unfinished items under `## Not done`, and `null` otherwise; the text verdict
  prints `worker left 2 items not done: <item>; <item>`. `ok` and `why` are
  unchanged: a step that returned early still succeeded by its facts, and the
  caller now sees what it left. The mod's verdict note and routed-subagent
  notice say the same.
- mod: the verdict note of `bullswarm run --answer-schema` carries the checked
  answer (or the failed check); a launched workflow is pointed at `workflow
  watch <run> --until trouble` instead of `--next`; the strip and prompt
  context list a parked run as `waiting at gate <id>` with its continue
  command; a `workflow watch` or `workflow wait` result gets a note naming a
  waiting gate or loop, the loop's round and the checked answers.
- stats: the totals line and Home's figures name single runs apart from
  workflows (the totals line reads `3 runs · 5 workflows`, Home reads
  `Runs: 3 · workflows 5 · verified 2 (40%)`). Home's verified count and share
  are of the v2 workflows alone, and Home leaves them out when the period has
  no v2 workflow (`Runs: 3 · workflows 2`). The overview carries `oneStepRuns`,
  `verifiableRuns` and `verifiedRuns`, and a v3 rollup carries
  `programFormat: 3` and, for a one-step run, `oneStep: true`.
- stats: single runs count. Stats, Budget and History read the single runs the
  decision log still holds (older ones) and the one-step workflows new runs
  record, so totals from this version on include `bullswarm run` work that
  earlier versions left out.
- stats: one definition of each number on every page. A run belongs to the
  day it finished (History counted it on its start day). A money total exists
  only when every attempt in the scope was priced, and the priced subtotal
  always travels beside it; Budget's `apiEquivalentUsd` is the pool's whole
  amount for the period instead of a sum of per-pool amounts, and History's
  day spend is the priced subtotal, equal to the Stats trend for that day.
  Worker minutes and usage come from one per-attempt record, so Stats numbers
  move only by rounding (up to 0.01 worker-minutes).
- fixed (candidate QA): `workflow add` with a step whose `phase` names a
  phase the run already has failed `presentation is missing program action
  <step>`; the step now joins that phase.
- fixed (candidate QA): a step whose route left no pool said `every pool that
  could run it shares a provider` when a pool of another provider could run
  it one tier up. The reason now names the step's lane and tier and each other
  provider's pool with what ruled it out (`claude-code (claude-code): no model
  on the low tier for analyze work (has high)`), and the step records
  `routeWhy` and `routeCandidates` (`{pool, provider, excluded}`) in its
  failure and in `result.json`, which were null before.
- fixed (candidate QA): the result summary named at most four steps in
  `answerCheckedSteps` beside a larger `answerChecked` count; it now names
  every one (and every `acceptedSteps` entry). A v3 step whose route left no
  pool reads `retryable: false` with `noPool: true` in `handback.unfinished`,
  since resume fails it the same way until a pool passes its route at its
  tier.
- fixed (candidate QA): `bullswarm workflow plan contract` with no goal
  printed a usage error; the v3 contract now prints with `goal: null` and
  `'<goal>'` in its commands. `--v2` still needs the goal.
- fixed (candidate QA): a loop you continued after it ran out of rounds read
  as passed (`✓ loop polish passed`). It now reads `→ loop polish continued by
  the caller after 3 of 3 rounds (condition not met)` in `workflow continue`,
  watch, wait and the Run page; `result.json` records `loops: [{id, outcome,
  rounds, maxRounds}]` (`outcome` is `passed`, `continued-unmet`,
  `out-of-rounds`, `blocked` or `pending`), names a continued loop at the end
  of `reason`, and the summary and proof line carry it.
- fixed (candidate QA): `watch --until trouble|outcome` printed nothing until
  a wake; it now prints one start line, `watching <run> until trouble · <n>
  steps`.
- fixed (candidate QA): in a run under the failure rule, an attempt that
  failed and was retried is recorded as `failed` (its `attempt.finished`
  event says `willRetry: true`), not `interrupted`. Earlier runs keep their
  label.
- fixed (candidate QA): a loop writer that changed no file in round 2 or later
  passed, carrying round 1's work; a loop round is new work now, so it fails
  `not-produced` like round 1. `workflow wait` said `deliverable files
  produced` for a step whose attempt changed nothing and carried earlier work;
  `wait` and `watch` now say `carried from an earlier attempt`.
- workflow: `watch --timeout <seconds>` exits 0 after that long with no wake,
  printing `⧖ watch timed out after <s>s · the run is still <status>` and a
  `next:` line with `--after`, `--since` and `--timeout`, so a foreground watch
  ends before the caller's tool call is killed and loses no wake.
- skill: the run-or-workflow choice comes first. One worker that can hold the
  whole input and make one deliverable (a 40-ticket triage, a research brief,
  one feature) is one `bullswarm run`, with `--answer-schema` for a checkable
  answer; do not split an input into chunks unless one worker cannot hold it.
  A loop's critique asks only for what the sources can show, rounds are capped
  at 2 unless a round is cheap, and a watch runs in the foreground when the
  caller's harness cannot wake it when a background process ends. Pattern 5
  (triage) is one run, or one classify step with a gate for uncertain
  tickets.
- removed: keep-on-caller (`keepOnClaude` in the verdict), incumbency (the
  `incumbents` state and the "incumbent for" lines), and the rule that a run
  never waits for its caller: a v3 run waits at the gates and loops you
  declare, and nowhere else.
- upgrade: nothing to migrate. v2 programs (`bullswarm.workflow.program.v2`)
  still validate and run, `plan contract --v2` prints their contract, and runs
  saved by earlier versions keep their rules when resumed or viewed. Write new
  programs as v3 (`skill/references/patterns.md` has five that validate as
  printed). Scripts that parsed `keepOnClaude` from a `run` verdict, or passed
  `--no-caller`, should drop them; scripts that read a `run` verdict gain
  `runId`, `shortId`, `answer`, `answerCheck` and `attempts`. A `build` or
  `chore` run that changes nothing now fails `not-produced`, in or outside a
  git repository: ask questions on `--lane analyze`.

## 0.36.0 — Usage limits go back to the caller; each account bills itself

- known issues in this release: a limit marker whose reset was guessed still
  counts as a 100% reading in the spend forecast, so it can rank a pool lower
  for up to 5 hours (it never keeps the pool out); the Claude Code mod's pool
  panes still read the removed pausing fields, so a pool held by a usage limit
  can show as ready there; the preflight scout and the dispatched planner can
  make up to three attempts (a correction plus a retry); `strategy
  set-pausing` exits 2 with the general usage text instead of naming the
  removed command.
- workflow: every step gets one automatic retry, then comes back to you. A
  crashed, silent or signed-out worker is retried once on another pool that can
  run the step (the same pool when it is the only one, except after a sign-in
  failure). A failed gate (declared evidence, a deliverable not produced, a
  report in the wrong format, or output judged failed) is retried once on the
  same pool with the failure attached. A usage limit is never retried, moved or
  waited out: the step comes back to you (see below). An `act` step (one that
  changes the outside world) is never retried automatically once its worker has
  started. Steps that do not depend on a failed step keep running.
  `--retry-attempts` (0-3, default 1) sets the retries per step. Runs started
  before this version keep their old retry rules when resumed.
- workflow: when a step needs you, `watch` prints one block: what failed, each
  try, what is still running and what waits on it, and four commands (rerun
  elsewhere, change the step, take over, accept anyway). Two commands are new.
  `bullswarm workflow step rerun <run> <step> --avoid <pool>` runs a step again
  off the pools you name, with its last attempt's handoff; the pools stay in the
  step's route. `bullswarm workflow step accept <run> <step> --reason "…"`
  accepts a failed step, or a check's failing requirements, as your choice: its
  dependents run, the step reads `accepted by choice`, the record says "choice"
  and never counts as proof (the end-of-run proof line counts it apart from
  proven steps), and rerunning the step undoes it. A run that ends with a
  failed step, or with a requirement its review loop left failing, lists
  `rerun` and `accept` under `your call:`; for a requirement they name the
  check that judged it (`--avoid <pool>`, `--requirement <id>`).
- workflow: a usage limit, or no pool free, sends the step back to you; a step
  never waits for a pool. A spent usage window (5-hour, weekly or monthly), or
  no credit left, ends the step at once: no wait, no move to another pool, no
  retry, even for a limit notice that names no reset. The pool's meter is
  then read again at once (when it cannot be read, the pool counts as full
  until its reset only when the provider named that reset or an earlier meter
  reading gave it), so a window it shows at 100% keeps the pool out of later
  steps until that window resets; a single `bullswarm run` does the same.
  When every pool that can run the step is nearly spent, or at a 5-hour,
  weekly or monthly limit, the step stops as well (`no pool with quota to
  spare: <pool> at its 5-hour limit until …`, `<pool> nearly spent (forecast
  …%) until …`, or `no pool free: …`; a pool at its 5-hour limit no longer
  reads as "no enabled pool has a model on the tier"); when another pool is
  free, it takes the step as usual. A
  retry the step was promised that finds no free pool keeps its own failure
  and says why (`· no retry: <pool> <reason>; …`). The rest of the run keeps
  going. When a return time is known, the needs-you block shows `back at
  <time>` (the failed pool's reset, the end of a rate limit's named wait, or
  the earliest known return of the pools that can run the step) and a `wait
  for it` command (`after <time>: bullswarm workflow step rerun <run>
  <step>`); with `--jsonl` they are `backAt` and `options.waitForIt`. The
  watch's usage-limit line ends `back to you`. A short "too many requests"
  rate limit still backs off on the same pool, at most twice (20 s, then 60 s,
  or the wait it names when that is at most 2 minutes), before the step comes
  back to you; a try after one reads `· after a rate-limit backoff`, and the
  block's header says `backed off twice` (never `not retried`: a backoff is
  not the step's retry). One that names a longer wait comes back to you at
  once, and so does one whose pool runs out during the backoff. Runs started
  before this version keep their old rules.
- pools: Bullswarm no longer pauses or benches a pool, and never remembers a
  spent or dead pool from one step to the next. `bullswarm strategy
  set-pausing`, `bullswarm pools resume`, and the `PAUSED`, `BENCHED`,
  `strikes=` and `automatic pausing: off` lines in `bullswarm pools` are gone;
  a pause or bench record an earlier version left in `state.json` is ignored.
  What replaces them: every pick reads the live meters, so a window at 100%
  (5-hour, weekly or monthly) keeps a pool out until that window resets, and
  nothing else does. A usage limit goes back to the caller, and the pool's
  meter is read again at once; when it cannot be read, the pool counts as full
  only until a reset the provider named or an earlier reading gave, and a
  reset nobody knows keeps no pool out (the meter column then reads
  `[refused <age> · reset unknown]`; such a reset used to be guessed as a
  whole window from the refusal, which could keep a pool with no meter reader
  out for up to a week, or a month). After a sign-in failure the step's one
  automatic retry goes to a pool that does not share the dead credential; the
  next step routes as usual. A stall, a provider error or a failed free-model
  probe no longer counts a strike: the step's retry, or the pick, goes to
  another pool. Before, a proven usage limit paused the pool until its reset,
  a sign-in failure paused the pool and every pool sharing its credential for
  10 minutes, and a second stall or failure in a row benched a pool for 10
  minutes, until the pause ran out, `pools resume` lifted it or `set-pausing
  off` turned pausing off. For scripts: `pools --json` drops `pausing`,
  `quarantine` and `pauseWhy`; a `run --json` verdict drops `quarantineHint`,
  `quarantineUntil`, `quarantineSource`, `quarantinedUntil` and
  `quarantinedSiblings`, names its limit decision `usageLimit` (it was
  `quotaPause`), and carries `retryAfter` when a usage limit's reset is
  known; a run no longer writes `pool.benched` events, and `workflow watch`
  skips one a saved run holds, prints no `paused until` or `not paused` on
  its usage-limit line, and with `--jsonl` drops `paused` and `proof` from
  `attempt.quota`; `bullswarm health` no longer reports paused pools
  (`quarantined`, `quarantineCluster`) or exits 1 for them; and neither
  `pools` nor `health` changes `state.json` any more.
- workflow: the dispatched Workflow Planner (`--orchestrator`) and the
  preflight scout (`--scout`, or the scout before a dispatched planner) follow
  the same rule. A usage limit, a rate limit still there after its short
  backoff, or no free pool stops it and tells you; it no longer moves to
  another pool by itself. The run finishes `partial` with `the workflow
  planner stopped on a usage limit: <why> · back at <time> · your call: resume
  after <time> with bullswarm workflow resume <run>, plan it yourself with
  bullswarm workflow plan revise <run> --program <file.json>, or start a new
  run` (`stopped: no pool free` when a pool was out for another reason or no
  pool can run it at all), and `planner.finished` and
  `preflight.scout_finished` carry `retryAfter` (the scout's also
  `runContinues`: whether the run goes on without its report). The watch
  prints the planner's stop as `✗ planner stopped · out of quota on <pool> ·
  back at <time>` (it used to read `× planning attempt rejected · …`). A scout
  with no program after it ends the run the same way (`the preflight scout
  stopped on a usage limit: …`). A scout before your own program lets the run
  go on without its report, and the watch prints `⚠ preflight scout stopped ·
  out of quota on <pool> · back at <time> · the run continues without its
  report`. `--until trouble` wakes on either stop. The Run page's timeline has
  a row for either stop: `[Workflow Planner] planner stopped · <label> on
  <pool> · back at <time>` or `Scout stopped · <label> on <pool> · back at
  <time>` (ending `· the run continues without its report` when the run goes
  on without it), where `<label>` is `out of quota`, `rate limited` or `no
  eligible pool`, as in the watch. A sign-in failure, a provider error or a worker that
  died at start still moves the planner or the scout to another pool.
  `bullswarm run` still stops after its one attempt on a usage limit. Runs
  started before this version keep their old rules.
- workflow: when a usage limit or no free pool stopped the planner or scout
  and ended the run, `workflow resume <run>` runs it again, and the run goes
  on from there. Run it after the `back at` time in the stop reason; it
  prints `✓ reopened the partial run <run>; running again: the workflow
  planner` (or `the preflight scout`). Before that time it can stop the same
  way, and it adds `note: the workflow planner stopped with its pool back at
  <time>; run before then, it can fail the same way again`. When no return
  time is known, the reason says `bullswarm workflow resume <run> once a pool
  is free`. The result's `retry` option names it too (`bullswarm workflow
  resume <run> after <time> (reruns the workflow planner)`). `plan revise`
  with your own program and a new run stay the other choices. A scout the run
  went on without (one before your own program) is not run again. Any run that
  `workflow resume` reopens now reads `run reopened from <status> by workflow
  resume` in the watch; it used to say `by a plan revision` whichever command
  reopened the run.
- workflow: a pool that is nearly spent (the router's "expiring but
  draining": its weekly or monthly window closes soon and the step would push
  it past its limit) is no longer given a step in runs started by this
  version, even when it is the only pool left; the router used to pick it as a
  last resort. The step takes another pool that can run it, or comes back to
  you when none is free (`no pool with quota to spare: <pool> nearly spent
  (forecast …%) until …`). The dispatched planner and the preflight scout
  follow the same rule, and their schema correction, and the one retry on the
  same pool they get when no other pool can run them, never go back to a pool
  that has become nearly spent: the correction moves to another free pool, and
  with none free they stop and tell you, with that pool's `nearly spent`
  reason. A pool the caller pinned is exempt: the run's `--worker-pool` (for a
  step or the scout), a route that allows only that pool (for a step), and
  `--orchestrator <pool> --orchestrator-strict` (for the planner).
- routing: a pool whose weekly or monthly window reads 100% is no longer
  picked until that window resets, by `bullswarm run` or any workflow. Only a
  5-hour window at 100% used to keep a pool out, so a spent week whose reset
  was more than a day away was still given work that then failed on the
  limit. In a workflow started by this version, a step with no other pool free
  comes back to you with `<pool> at its weekly limit until <time>` (or
  `monthly`) in its `why`, and `bullswarm run`
  names such a pool in its reason as `(burst-gated: <pool> at its weekly
  limit)`.
- routing: the last-mile reason no longer promises a retry. A pool near its
  5-hour limit that still gets the work reads `last mile: <pool> 88.1% of 5h,
  a limit mid-attempt goes back to the caller`; it used to end `handoff covers
  the wall`.
- workflow: `step rerun` and `resume` after a failure the pool caused (a
  sign-in failure, a provider error, or a worker that died before it answered
  or changed a file) start on another pool when one can take the step now.
  Before, the rerun's first pick knew nothing of the failure and could go
  straight back to the pool whose sign-in had just failed. A usage limit is
  not one of these: a rerun after one is routed as usual (`--avoid <pool>`
  keeps it off that pool).
- workflow: a step can say where it runs with `route`: `pools` and `providers`
  to use or avoid, and `independentOf` (earlier steps, or "writers" on a check)
  whose providers it must not use. It is applied before quota pacing, and the
  kernel's fix and re-review steps inherit it. Reviews are no longer moved away
  from writers' pools on their own; route a check when you want an independent
  reviewer. Every review records who reviewed (pool, model, provider) and
  whether that provider also wrote the work. Runs started before this version
  keep the automatic placement.
- workflow: a failed check gets one fix step and one re-review, then comes
  back to you. `defaults.verifyRounds` counts those fix cycles (0-3, default
  1; 0 means no automatic fix). A plan file written for an earlier version
  changes meaning: `verifyRounds: 1` used to mean one review round and no fix,
  and now means one fix and one re-review; set 0 for review only. `plan
  validate`, launch and `plan revise` print a note when a plan sets it. The
  fix step also runs the command evidence of the steps it repairs. When every
  step affecting a failed requirement declares a `report`, the repair step is
  a read-only `analyze` step whose deliverable is `report` and which owns no
  files. A requirement an `act` step affects gets no repair: the loop stops
  with `stoppedBy: act-step`. Runs started before this version keep their
  budget of up to 3 review rounds.
- workflow: a program-mode step can say what it does and what it leaves
  behind. `role` is one of `investigate`, `produce`, `transform`, `combine`,
  `check` or `act`, and `deliverable` is `files`, `report`, `data`, `media`
  or `outward` (`data` and `media` name exact `paths`). A role sets lane and
  effort the way `kind` does. Every kind still validates and belongs to one
  role, keeping its own lane, effort and gate: `mechanical` is a
  transform, `io-read` and `architecture` investigate, `implement` produces,
  `integration` and `digest` combine, `check` and `adversarial-acceptance`
  check. A step may give both only when they agree, and then only the kind is
  stored, so annotating an exported plan changes nothing. An `act` step works
  outside the workspace (send, post, publish, deploy): it may not edit
  workspace files, and the kernel never repairs a requirement it affects.
- workflow: a step whose declared deliverable was not produced fails as
  `not-produced`. A `files` deliverable needs a changed file or a new commit.
  A deliverable with `paths` needs every path present and at least one
  written during the step, checked without git, so git-ignored output counts
  in a shared workspace (an isolated run refuses a git-ignored deliverable
  path, and any run refuses a path that names a directory). A `report` must
  not be empty, and that includes a `combine` step's report. `act` steps, and
  `combine` steps with a `files` deliverable and no paths, are not judged.
  The check covers the whole step, so a retry or rerun that finds the work
  already done is not failed; a rerun of a step that failed `not-produced` is
  judged again. A program written only with kinds or lanes
  validates exactly as before. One behavior is new in runs started by this
  version: a build-lane step other than `integration` that changes no file
  and makes no commit fails as `not-produced`; 0.35.6 recorded it as
  succeeded. Chore and analyze steps with no declared deliverable are not
  judged. Runs started before this version keep their original rules when
  resumed. The failure gets one retry on the same pool with the failure
  attached, then comes back to you; `workflow resume` never reruns it. The
  skill and planner rules make the gate a `check` and keep commit and PR steps
  `mechanical`.
- workflow: a program step can declare `evidence`, checks Bullswarm runs
  itself after the worker finishes. `{"type":"command","cmd":"npm test -- tests/x.test.js"}` passes on exit code 0; `{"type":"schema","file":"out/records.json","schema":"schemas/record.json"}` passes when the JSON
  (or JSONL) file matches the schema. Up to 5 per step; each is stopped after
  `timeoutSec` (default 120, at most 600). The worker sees them in its brief.
  They run in the step's workspace once the "not produced" check has passed,
  in their own process group, and their full output is saved next to the
  step's task. A check sees `BULLSWARM_EVIDENCE=1`, `BULLSWARM_STEP_ID`,
  `BULLSWARM_STEP_OUTPUT` and `BULLSWARM_RUN_DIR`; `"file": "$output"`
  checks the step's own final response. A check that changes the step's files
  fails; untracked by-products are reported, not failed, and in an isolated
  copy the ones a check created are removed and the ones it changed are put
  back, so they never reach the merge. A failing check
  fails the attempt as `failed-evidence`: Bullswarm retries once on the same
  pool with the check's output attached, and after that the step fails and
  comes back to you (`workflow resume` does not rerun it). A failed check on an
  act step, and a check that cannot run (a missing or unsupported schema),
  come straight back to you, and so does an act step whose checks were
  stopped, because its worker may already have acted. Only the caller declares
  evidence; a dispatched planner cannot, and review steps and digests take
  none. Each check's result is in `runs result <id> --json` under
  `actions[].evidenceResults`; when the worker fails first, no check runs and
  that value is `null`. Schema checks cover the JSON Schema subset listed in
  the program reference; any other keyword is refused, never skipped, and a
  JSONL file with no records fails.
  `node <package>/bin/check-schema.js <file> <schema>` runs the same check by
  hand.
- workflow: each finished step in a new run says what backs it: `proven by
  command`, `schema` or `review` (a check step passed every requirement the
  step affects), `review pending` while a check step still covers them, or
  `finished · unproven`. `watch`, `runs result` and the
  result summary show it, with a one-line count at the end of the run. Runs
  started before this version show no labels.
- workflow: an attempt's diff file is named from its task file
  (`diff-<action>-attempt-<n>.txt` beside `task-<action>-attempt-<n>.md`), so
  a rerun writes a new diff and leaves the earlier attempt's diff in place.
- providers: running out of credit is a usage limit for every provider, not a
  failure. Claude Code's `Credit balance is too low` used to bench the pool as
  a broken sign-in; Codex (`You're out of credits`, `You hit your spend cap`),
  Command Code (`You have insufficient credits`, `Premium credits exhausted`,
  `You've reached today's limit on …`) and OpenCode (`Quota exceeded. Check
  your plan and billing details.`) messages were not recognised at all, and a
  spent Grok Build balance (`API error (status 402 Payment Required): Grok
  Build usage balance exhausted`, in an error event with exit code 0) was
  accepted as a finished reply, so the step failed on its missing report and
  was retried on grok itself. Each is now read as a usage limit; in a
  workflow started by this version the step comes back to you. HTTP 402
  counts as an error-shaped line for every provider. The phrases come from
  each CLI's own strings (claude 2.1.282, codex 0.155.1, command-code 1.65.0,
  opencode 1.18.31).
- run, workflow: limit and sign-in notices are read only where the provider
  reports them, with their own kind. A long reply that quotes sign-in or limit
  wording (for example a review of the auth checks that mentions
  `unauthorized`) is no longer failed as a sign-in failure or a usage limit:
  Claude Code repeats the whole reply in its final record, and a reply long
  enough to be shortened in the live view was read as the provider's own
  error. A usage-limit or rate-limit notice inside the provider's stream error
  event keeps its limit kind; it used to be read as a provider error.
- workers bill the account of the pool they run on. When the caller itself ran
  under a Claude home (`CLAUDE_CONFIG_DIR` set), every `claude-code` pool
  spawned with the caller's home instead of its own, so every Claude pool
  billed, and hit the limits of, the caller's one account. A pool's own
  settings now win over the caller's environment; Bullswarm's own
  `BULLSWARM_*` variables still come from the caller.
- command-code: headless runs no longer pass `--tools-all`. The default tool
  set still reads, writes, searches and runs shell commands. The flag was what
  added `enter_plan_mode`, so a headless run can no longer switch itself into
  plan mode. `--yolo` is unchanged.
- dashboard: a Run timeline row and the live block label the routing tier as
  `tier <effort>` and, when the attempt recorded one, the applied level as
  `reasoning <level>`. A narrow timeline row keeps the tier and drops the
  model and reasoning; the narrow live block keeps the model and its
  reasoning and drops the tier. The selected timeline row, the live block and
  the Step header list a step's stored not-done items, clipped to the width; a
  collapsed timeline row still shows only `returned early · N not done`.
- planner: the skill, the program reference, and the program-mode planner
  rules say `dependsOn` is how a writer waits for a file or contract it needs,
  that a behavior and its focused test stay in one action, and that the full
  browser gate, the commit, and the PR are separate steps after integration,
  with an explicit `timeBox` on the browser step.
- watch: the stale check for a writing step that owns no files reads the
  changed files `git status` lists, including a file edited again through a
  shell command. A step that declares owned files is still scored from those
  files only. When git cannot be read, that check contributes nothing.
- watch: event mode no longer keeps every new event in memory until the next
  heartbeat. An opted-in heartbeat still prints the event count and the action
  count. Plain `workflow watch <runId>` follows until the outcome.

## 0.35.6 — set reasoning per tier and per model from the setup screen

- setup: the setup screen (`bullswarm setup`, `strategy tui`) can now set
  reasoning. Opening a provider shows each effort tier's model and reasoning
  level with who chose it; ←/→ on a tier steps auto → the levels that CLI
  accepts → "CLI decides", and saves it for that provider as
  `strategy set-rung --reasoning` would. Provider names are no longer cut off,
  and model search now starts with `/`, so typing `f` or `q` in a search no
  longer finishes setup. `strategy inventory --json` lists each provider's
  `reasoningLevels`.

- strategy: reasoning can be set per model. When a tier has more than one
  model on a provider, each can think at its own level:
  `strategy set-reasoning --tier high --level max --pool claude-code --model
  claude-fable-5-1 --yes`, `reasoning.models` in `strategy configure`, or the
  indented model rows on the setup screen. It sits above the provider's level
  and below `run --reasoning`; resolved levels report source
  `strategy-model`, and each model in `strategy inventory --json` carries the
  level it would run at.

- docs: the README keeps two screenshots and a plainer tone, and its quick
  start is now a prompt you paste into your agent; the other dashboard screens
  moved to a new gallery page on the docs site.

## 0.35.5 — model choices come from each CLI, newest version wins, setup stops pinning tiers

- cli: the maintainer-only `release` verb is gone from the CLI and its help;
  maintainers run `npm run release -- patch|minor|major`, which also dates
  the `## Unreleased` changelog section.

- package: the README screenshots and brand images (`docs/public/`) are no
  longer shipped in the npm package; the npm page loads them from GitHub.

- grok: every tier now suggests the newest Grok, and the tiers differ only by reasoning. This is an owner decision: Grok has one model line. One family now covers every plain `grok-N.M`, and the newest version wins. A fresh home suggests `grok-4.7` on all three tiers: high at the connector's `xhigh`, then `medium: grok-4.7 · high reasoning` and `low: grok-4.7 · medium reasoning`, both with the reason `one Grok line, lighter reasoning for lighter tiers`. Before, it suggested `grok-4.6` for high, `grok-4.5` for medium, and nothing for low, and it listed `grok-4.7` as unranked. A `grok-4.8` takes over every tier the day `grok models` lists it. `grok-4.7-build-fast` is the same model at twice the price, so it keeps its base model's rank but is never suggested; `strategy set-rung` still selects it. The tier-wide best pick, the Codex and Claude suggestions, and pace-based routing across pools do not change. grok-4.7 and grok-4.5 now have dated price rows from [xAI's models page](https://docs.x.ai/docs/models), and grok-4.6's row was re-checked there (all on 2026-09-23). build-fast stays unpriced: xAI's Pricing page lists its long-context rates as $6.00 / $1.50 / $18.00 per 1M tokens, which is not twice grok-4.7's. The fallback list (`knownModels`) now matches what `grok models` lists.

- strategy: `generationFallback` now also covers a tier that no family serves. If a connector opts such a tier in and no exact row ranks a model for it, the tier takes the best-ranked family's newest-generation model at the declared reasoning. That stand-in is the pool's rung, and it stands at rank 0 against other pools, so it is the tier-wide pick only when no other pool serves the tier. A tier may also declare `why`, a plain reason that replaces the generated one; `provider validate` rejects an empty one.

- strategy: applying recommendations no longer pins tiers. `strategy apply`, `refresh --apply`, `setup --yes --strategy`, the setup wizard, the TUI's apply key, and the daily auto-refresh now write only each pool's rungs (its model and reasoning per tier). Before, they also pinned every tier to one pool: a fresh `setup --yes --strategy` sent high, medium, and low to Codex even at 100% used, and the auto-refresh pinned them again every 24 hours, so pace-based routing never picked another plan. Now every dispatch picks its pool by spare quota, and `strategy routes` shows each tier moving between pools. `strategy.assignments` stays empty unless you pin a tier yourself. The apply JSON now reports `rungs`, `bestNow` (the tier-wide pick, for display), `unpinned`, and `keptPins`, in place of `applied`.

- strategy: pins are explicit only. `strategy assign` makes one, marked `source: "user"`, and `strategy clear-assignment` removes it. Apply and the auto-refresh never remove a pin you set, and apply now keeps the pin's model on that pool's rung, so the pinned tier runs the model you named instead of the pool's recommended one.

- strategy: if an earlier setup or apply pinned your tiers, the next `strategy apply` or automatic refresh removes those pins and lists them under `unpinned`. A pin is treated as written by apply when it still has the pool and model that apply recorded in the cached report. Pins you set or changed yourself stay (`keptPins`), as does any pin in a home where apply never ran. Run `bullswarm strategy show` to see which pins remain and what removes each one.

- strategy: the tier suggestion reads as a suggestion, not a pin: `high: codex/gpt-6-astra (best now; routing picks by spare quota)` in `strategy show`, `best now (not pins): …` after the wizard and `setup --yes --strategy`, and `Routing now · by spare quota at each dispatch, unless pinned` in the TUI, whose route lines end in `by spare quota` or `pinned to <pool>`. A pinned tier gets its own line in `strategy show`, `pinned to <pool>/<model> by you · high dispatches go there while it is available · strategy clear-assignment high removes it`. `strategy routes` gives each route a `pin` field.

- strategy: `strategy show` counts unranked models instead of listing them. It prints one line, such as `unranked: 312 models (command-code 180, opencode 130, grok 2) · never recommended · strategy show --json lists them`, and the setup review screen prints the same count for each provider. `strategy show --json` keeps the full `unranked` list, and the model pickers keep their `(unranked)` tag.

- strategy: medium now falls back to the newest generation. When the family that serves a tier has no model in a pool's newest generation, a connector that opts the tier in (`generationFallback`) gives it the next-lower family's newest-generation model, at a declared reasoning level clamped to what that model supports. Codex opts medium in, and this is an owner decision, not a benchmark: 168 medium dispatches as luna at max reasoning ran 99% ok. So a fresh home suggests `medium: gpt-6-luna · max reasoning — no gpt-6 terra yet, newest generation preferred`, and medium returns to terra at the normal medium reasoning once a gpt-6 terra is discovered. High, low, and Claude are unchanged. `strategy apply`, `refresh --apply`, `setup --yes --strategy`, the wizard, and the TUI all write that level into the pool's rung, reported as `max (recommendation)`. It is never written over a level you set, and a later apply removes it when the fallback ends. `strategy show` and the setup screens say why. The cross-pool tier pick also skips a model disabled for its pool now, as each pool's own pick already did, so a tier suggestion can no longer name a model you turned off.

- setup, doctor: old copies of packaged connectors in `<home>/connectors/` now follow the package. Those copies were made by installs older than 0.29.0. A copy of a pool the package defines was already ignored, so its old prices (such as Opus 5's on Opus 5.5) never applied; a contrib copy whose provider is not enabled was still used. Every verb now checks each copy against `connector-history.json`, which holds fingerprints of every value each field has shipped with. A copy with no edits moves to `connectors/retired/` so the packaged connector loads, and a contrib provider is enabled first when only the copy defined its pool. A copy you edited is kept, and `bullswarm doctor` (`connector-copies`, a `!` warning) and `strategy show` name its stale fields. The dead copy-to-home step in `setup` is gone.

- strategy: connectors now declare model families (`modelFamilies`: a name pattern with a tier and base rank), and the version read from the model id orders each family. So a newly discovered model is ranked on the day it appears: gpt-6-sol and gpt-6-luna are no longer tierless, and a fresh home suggests gpt-6-luna for low instead of gpt-5.6-luna. Inside a pool and family, the newer version always wins, whatever benchmarks, prices, or pace say. Quality is compared on one scale, the rank, and benchmarks only break equal ranks. A model no rule classifies is listed as `unranked` and never recommended. Claude Code prices now follow the rate card line for each model: Opus 5.5 ($4/$20) and Fable 5.1 (cache hits $0.25) no longer inherit Opus 5's or Fable 5's price, and `provider validate` refuses a price on a family.

- strategy: Claude Code and Codex model choices now come from bounded, no-prompt installed-CLI handshakes per account; Claude discovery suppresses hooks and preserves explicit 1M selectors, Codex pages `model/list` and records per-model reasoning support, and the static lists remain only as failure fallbacks.

- docs: a new README with a banner, the problem, a comparison with the
  alternatives, and dashboard screenshots taken from a made-up demo home;
  a new playbook guide; `scripts/render-readme-shots.sh` rebuilds the
  screenshots and refuses to write them if private terms or source IDs
  survive.

- stats: hyphenated project names keep their complete basename when the panel
  has room instead of being reduced to the suffix after the final hyphen.

- stats: charts share Home's even whole-unit ticks, zero baseline and daily
  weekday labels, while compact money cells use the dashboard-wide source and
  lower-bound glyphs and return the saved width to pool and project names.

- mod: the Step pane follows, selects, and expands the newest turn by default,
  refreshes an open running Step every four seconds, and ticks its projected
  in-flight command name and elapsed time every second without refetching.
- step: `workflow action show --json` and `workflow task show --json` now emit
  compact Step schema v2: one activity per distinct attempt, one canonical
  event array inside each activity, reference markers for aliases, and the
  unchanged display projection used by the dashboard and Claude mod.
- pools: per-home display labels (`bullswarm pools label`) now shorten pool ids
  across human CLI output, progress, the dashboard, and the Claude Mod without
  changing credential, routing, meter, history, or workflow-record keys. Pool
  arguments accept either form; JSON retains `pool` and adds `poolLabel`.

## 0.35.4 — one Runs table for workflows and tasks

- mod: a live single task no longer replaces the selected workflow; each task
  gets its own `task <8-char-tail>` pane button and a real dashboard Step model
  from the read-only `workflow task show` command.
- runs: workflow and task rows share one set of columns — status, id, project,
  what, kind (`7/7 steps` or `task`), active time, cost and start clock — sized
  once for the whole page, so every day section lines up; long project names
  stop at 18 cells with `…`.
- runs: a task says what it is about: its first Markdown heading, else a
  labelled subject line (`Outcome:`, `Goal:`, `Task:`, `Defect:` …), else the
  first sentence that is neither setup (`You are …`, `Workspace: …`) nor a
  standing rule (`Edit only …`, `Do not commit.`, `Never …`).
- runs: tasks recorded before the task ledger show their start clock, their
  project when the cwd was recorded, and a dim `build task on codex`-style
  description instead of a row of dashes.
- runs: money is one cents cell: `$0.32` measured, `≈$4.01` or `~$25.87`
  estimated, `≥$138.12` when some attempts are unpriced, and `~<$0.01` below
  a cent; rows no longer print `API`, `summed`, `estimated`, `unmeasured` or
  `span`. Day rules read `6 runs · 7 tasks · ≥$374.85 · 3 unpriced`, dropping
  the money and then the unpriced count at narrow widths, never the words.
- runs: the description shrinks first, then start, kind and project drop as
  the terminal narrows; status, id, time and cost always stay, and no line is
  wider than the page from 40 to 260 columns.
- runs: the cursor bar is one even inverse band; the grey cost and clock cells
  no longer show as darker blocks inside it.

## 0.35.3 — whole right edges in Ghostty and herdr, Enter opens the row you are on, named phases

- dashboard: every row is erased before it is painted instead of after, so a
  row that fills the terminal keeps its last cell in Ghostty and herdr (both
  cleared it, turning `50%` into `50` and `16` into `1` on Home's right edge).
- home: from 110 columns the spent-per-day chart grows to the height of the
  stacked breakdowns beside it; the summary band sizes `Spent` to its text and
  wraps at ` · ` rather than cutting a figure; the closing sentence wraps too.
- runs: Enter and a click open exactly the row the cursor is on. Tasks recorded
  before the task ledger have no id, and all of them shared one empty key, so
  Enter on a workflow row could open one of those tasks instead.
- run: phase rules name the phase: `Phase 2 · Build · time-box · docs`
  (Build, Integrate, Verify, Digest, Design, Repair from the steps' kinds,
  joined with ` + ` when a phase mixes them); the phase number and name are
  never cut, step names shorten first.
- home: day keys no longer build an `Intl.DateTimeFormat` per call to learn
  the zone (it is cached against `TZ`); a Home paint takes about 40% less time.

## 0.35.2 — the Step page reads like a transcript; prices without a command, honest totals, a home that stops growing

- step: detail is now a scrollable transcript of every turn in order: the full
  response followed by one row per command or tool call; opening a turn or
  tool row still reaches every captured event field, argument, result and exit.
- step: overview opens on the latest ten turns on desktop and five on phones,
  newest at the bottom, with one `turns 1–N · … · click for detail` line for
  earlier work; a followed live window slides until the reader moves it.
- step: `overview · detail` sits in the activity heading, right after the
  heading word, each word a click target; `v`, the footer and Help name the
  same views, and standalone tasks use the same page.
- step: clicking a turn head toggles it exactly like Enter, and hover lights
  only the turn's text rather than its padding or desktop side column.
- run: each timeline attempt row opens Step on that exact attempt; step and
  phase rows that name no attempt continue to open the latest one.
- grok: `tool_call_update` captures merge into the `tool_call` with the same id,
  so a call has one named row and one count instead of extra nameless `agent`
  rows, while every update remains reachable from transcript detail.
- providers: every shipped connector declares `eventStream.toolKinds`, mapping
  its tool vocabulary to command, read, search, edit or other; the Step model
  contains no provider-specific tool-name table.
- design: the Step v2 record adds transcript, latest-turn-window and toggle
  rules with before/after frames at 55 and 200 columns; committed real text and
  colour frames are regenerated from scrubbed fixtures.
- mod: the Claude Code Step pane draws the same v2 header, turns, result, task,
  cost, phone order, colours, transcript toggle and latest-turn window from
  `action show --json`, for workflow steps and standalone tasks alike.
- mod: Usage opens with `u` or a click even with no workflow running, and back
  returns to idle; validated temporary chunks carry large Step records within
  hook limits and are removed immediately.
- reprice: an incremental reconciler prices every terminal attempt that is
  still unknown or a bytes/4 estimate, with no user command. The kernel prices
  its own run at quiet boundaries and before the result and rollup are
  written; a single `bullswarm run` whose usage is unmeasured starts a detached
  pass 30 s after it ends (only when the pool's provider keeps transcripts);
  the dashboard starts one detached, throttled pass (one per 5 minutes, one at
  a time) after its first paint and says `pricing N older records…` while it
  runs. A per-attempt ledger in `pricing/reconcile.json` retries recent
  attempts after 1 and 10 minutes, gives older ones one try, and reopens an
  attempt only when a new or grown transcript covers its window, so a second
  pass does nothing. The automatic pass never makes an attempt worse: no match
  or an ambiguous match leaves it as it was. `workflow reprice` stays the
  manual full backfill and gains `--incremental` (with `--trigger`,
  `--transcript-home`, `--delay-ms`). On a copy of a real home the first pass
  priced 165 of 281 eligible attempts; the second took milliseconds and wrote
  nothing.
- transcripts: Codex and Claude matching tries the session id, then the task
  text (the task-file path or exact text in the first user message), then cwd
  + time window; more than one candidate stays unknown, and the cwd/time step
  skips transcripts that quote a different task file. On the same copy the
  formerly ambiguous attempts resolved by task text: codex 100, claude-code 19,
  claude-code:acme 14. Indexes store prompt paths and hashes, never the text.
  Single tasks are priced too; a task's window now ends at its `endedAt`.
- capture: each attempt records an immutable `capture` block when its worker
  exits — provider session id and its source, model, exclusive token classes,
  provider-reported cost, exit code and signal — before the end meter read and
  the transcript lookup, and persists it at once. Later pricing may upgrade an
  estimate but never downgrades provider-reported usage. Planner and scout
  attempts are captured too.
- grok: the final `end` event is decoded (session id, token classes, cost),
  proven on a real grok 1.0.13 stream checked in scrubbed as
  `tests/fixtures/stream/grok-capture.jsonl`; `"rate limit"` is no longer a
  grok auth signature, so a grok 429 is a throttle, not a 10-minute auth pause.
- command-code: launched without `--no-session`, so its session transcript
  exists afterwards and the reader matches it by session id.
- money: every money total on Home, Runs, Run, Stats and Budget that includes
  unmeasured attempts reads `at least $X · N unmeasured`; a scope with no
  recorded amount reads `api unknown`. Budget prints a `spent …` line per pool,
  and the Stats hover, axis and coverage note use the same words. One month
  length, `DAYS_PER_MONTH = 30.4375` (365.25/12), is used everywhere.
- home: the window-share cell shows the measured share from
  `calibration/<pool>.json` (`5.0% measured`) when samples attribute a window
  drop to today's runs, the labelled pace estimate only when none do, and a
  dash otherwise. The recent list shows finished runs only — a reopened run
  leaves it — and each row's mark is the Run page header's mark; a
  non-terminal run's index row no longer carries a finish time.
- retention: `state.json.retention` `{ "enabled": true, "workspacesDays": 7 }`
  removes the `workspaces/` copies inside terminal runs older than the limit,
  in a detached background sweep started by the kernel, watch completion and
  the dashboard (at most every 6 hours, one at a time, only when a run holds a
  workspace copy). Records, reports, streams, task/out markdown, interrupted
  runs and any leased run are never touched. `bullswarm home prune
  [--dry-run|--yes] [--days n]` lists or removes the same set with bytes, and
  `bullswarm home status` shows the policy, bytes on disk and the last prune
  and reprice results.
- pauses: a limit notice pauses a pool for quota only on proof — the pool's
  own meter at 95% or more on a running window, or a provider line that says a
  usage window is spent and names its reset. Everything else, such as
  `Rate limit exceeded. Please wait a moment and try again.`, is a transient
  throttle: the same pool is retried after 20 s and 60 s (or the wait it
  named), then the attempt moves on, and the pool is never paused. `pools`
  prints `PAUSED until <time> · <proof> · provider: "<line>" · meter then: … ·
  lift now: bullswarm pools resume <pool>`; `bullswarm pools resume <pool>`
  lifts a pause, and `bullswarm strategy set-pausing off|on` turns automatic
  pausing off or back on.
- pauses: `bullswarm strategy set-pausing off` now stops every automatic
  pause, not only quota — auth, the credential-group siblings an auth pause
  benches with it, and the soft bench a second strike writes — so with the
  switch off nothing is taken out of service by a command's own judgement;
  routing still reads meters and a failed attempt still moves to another pool.
  It is stored as `strategy.pausing: "off"`. `pools` opens with `automatic
  pausing: off`, and `pools resume` still lifts a pause that was already in
  place. Quota and auth signatures are matched against the provider's own
  error channel only — its stderr, the events it flags as errors and its
  terminal `result` record — never an assistant's reply or a tool result: on
  2026-09-21 a pool was paused for a sentence an agent wrote about
  `usage_credits_required` in its own report.
- routing: an evidence step may run on the pool that wrote the judged work
  when that pool is urgent; the reason then says `independence waived: <pool>
  resets in <clock>`. Independence is judged by model family, so
  `claude-code` and `claude-code:acme` are the same writer; with nothing
  urgent, independence stays the tie-breaker.
- watch: `bullswarm workflow watch <run> --until outcome|trouble` prints only
  trouble lines (failed, rejected, paused, stalled, stale, steering) and the
  outcome; `trouble` exits at the first one with a `next:` relaunch line. A
  running attempt gets a stale score (quiet with no command running, no file
  change while commands continue, the same command repeated, wall time over 3×
  the expected minutes) and one `⚠ <step> looks stale: <reasons>` line.
  `bullswarm workflow step restart <run> <step> [--pool <pool>]` stops that
  attempt and requeues the step with its durable handoff; nothing restarts on
  its own. The packaged skill teaches one background `--until trouble` watch
  per run and one tool call per wake.
- providers: OpenCode and Command Code expose the same durable-transcript
  reader contract as the first-class providers. OpenCode reads its SQLite
  sessions read-only; Command Code reads persisted project JSONL only when a
  session transcript exists and carries usage.
- reprice: transcript lookup follows the loaded provider registry, so
  `opencode2*`, `opencode2:orbit-*`, and `command-code` pools reach their
  provider-owned readers without a hard-coded provider list. Ambiguous,
  missing, and checkpoint-only records stay unknown rather than becoming
  zero-cost attempts.
- command-code: the 116 historical attempts studied for this release used
  `--no-session`, so their checkpoints are documented as non-recoverable
  history.
- pricing: public model cards are retained only with a source and date (the
  cards were checked 2026-09-20). `orbit/*` and `opencode/union-alpha` relay
  identifiers have no public card, so the underlying OpenAI card is not
  substituted; observed Command Code models use the cited Command Code card.
- evidence: live OpenCode and Command Code streams captured on 2026-09-20 are
  checked in as `tests/fixtures/streams/opencode-hello.jsonl` and
  `tests/fixtures/streams/command-code-hello.jsonl`; each contrib connector
  claims the `eventStream.usage` rules those captures prove.
- tests: detached reprice and prune children never recreate a home that was
  deleted under them, and the OpenCode read-only test runs everywhere against
  the exported rows instead of skipping without a local database.
- time box: every work and evidence step's task ends with a soft time box: the
  box in minutes, the start clock, a wrap-up point at 70% of the box, and an
  invitation to stop and report `## Done`, `## Not done` and `## Suggested next
  step`. The box is the action's `timeBox` (whole minutes, 0-240), else
  `defaults.timeBox`, else 1.5 × the median wall minutes of this home's
  succeeded attempts for the pool and kind (5 or more attempts), else for the
  kind, else 20, rounded to 5 and kept within 10-60; `opencode` attempts never
  feed it, and `timeBox: 0` leaves the paragraph out. It is a guide: timeouts,
  stall detection, cancellation and routing are unchanged and nothing stops at
  the box. On the fixture home the (codex, implement) pair has a median of
  18.86 minutes over 80 attempts, so its box is 30. In an experiment on one
  task (two runs per arm) a 15-minute box ran 10m54s and 10m03s against 23m30s
  and 48m44s without one, with honest partial reports: a direction, not a
  measurement.
- early return: a work step whose `## Not done` lists items still succeeds and
  records `returnedEarly` with the count and the items. The Step page header and
  the Run timeline row read `returned early · N not done`, the Step page shows
  `box 20m · ran 34m` when an attempt ran past its box, `workflow watch` prints
  `◐ <step> returned early · N not done`, and the items reach the verifiers with
  the rest of the evidence.
- verify rounds: a failed verify no longer waits for the caller. The kernel runs
  a bounded repair loop of at most 3 verify rounds (`defaults.verifyRounds`
  1-3, default 3, 1 = the old single round): round 1 judges every requirement,
  each failure starts a kernel `repair-<n>` step built from the verifier's
  evidence, the not-done items and the handoffs of the steps that affect it,
  round 2 re-checks the failures and looks for regressions and the same defect
  elsewhere, and round 3 is final closure. A requirement that passed carries
  forward and is judged again only when a repair changed a file its evidence
  names. There is never a fourth round and a program still cannot declare a
  repair step; the planner contract allows `timeBox` and says the kernel adds
  `repair-<n>` and `verify-round-<n>`.
- verify rounds: the run ends `completed · verified`, or `completed · not
  verified · verify rounds 3/3` with a caller-decision block (each requirement
  still failing, its latest evidence and one suggested next step) in
  `workflow runs result <run> --json --summary`. The result also lists each
  verify round and each repair with its wall minutes, pool and cost. The Run
  page, Home, Runs and `workflow watch` show each round and repair; the events
  are `workflow.verify-round` and `workflow.repair`. A plan revision during the
  loop is still accepted and never adds or refunds a round; its
  `defaults.verifyRounds` sets the cap for the rest of the run, and a revision
  that changes only the cap is accepted.
- docs: the skill, its operations and program references, the program and result
  references and `docs/design/step-economy-0.35.2/README.md` teach `timeBox`,
  `verifyRounds`, the early-return report and the caller-decision block; the
  skill's "Observe and judge" no longer tells the caller to hand-add a fix step
  for an ordinary failed check.

## 0.35.1 — a calmer dashboard with honest active time

- durations: Home, Runs, Run, Step, and Stats use the union-based
  `minutes.active` duration; `minutes.span` remains secondary, worker-minutes
  still sum attempt clocks, and `workflow reprice` corrects stored terminal
  minute fields.
- home: today leads with up to three active-or-most-recent run cards, while the
  licence block uses one plain-word `pool · worker-minutes · weekly share · API
  · subscription` row per pool and keeps Running and Budget visible.
- home: from 120 columns the three cards sit side by side, with the licence
  block beneath them up to 159 columns and to their right from 160; below 120
  they stack full width with the licence block beneath.
- home: the last-7-days band and the five-row recent list are back below
  `budget · this week`, with the `Last 30 days`/`All time` toggle, the spend
  chart, the by-pool/by-model/by-project lists, and the summary lines; the full
  run list still lives only on Runs.
- run: the Run page now follows the Step grammar — `done of total` with running
  and waiting ids, active-of-span clocks, a per-pool attempt mix, a phone glyph
  strip (`p` opens phase boxes), and a live block backed by the selected
  attempt's latest stream turn.
- run: spend is an honest partial subtotal (`at least` when attempts are still
  running or unmeasured, `≈` for estimates) with measured/estimated/running/
  unmeasured coverage and per-pool API splits; the timeline keeps phase rules
  and one routed attempt row per worker, folds middle phases, and removes
  licence bars, `so far`, ETA, and started/completed filler rows.
- money: a run, day, pool or period whose attempts were only partly priced now
  shows the recorded subtotal marked `≈` with its coverage instead of reading
  as unrecorded; strict totals stay strict and a subtotal is never summed into
  one.
- stats: `Median run` and `Longest run` fall back per record to the recorded
  span and say so, and the Spending chart fills its panel on the desktop grid
  instead of drawing six narrow bars beside it.
- charts: a column chart sizes its tick gutter to the widest label the axis
  will actually print, so a money axis reads `≈$160.00` rather than `≈$160.…`.
- step: the page is one header and four blocks — turns, result, task, cost. The
  header says the verdict, the purpose, `pool · model · effort · reasoning`, one
  clock (span only when it differs) and the route sentence once; the overview
  prints one row per turn with only its non-zero counts (`35 commands`, `no
  tools`), the counts at the end of the response on the desk and on their own
  row on the phone, `Enter` expands a turn's full response and its tool rows
  with each clock and measured duration, and the last turn points at the report
  with `→ the report, shown under result`.
- step: the result card reads the report itself — its first lines, the diff's
  changed paths, the step's `Shared-file requests` when its report has that
  heading, and only the artifacts it left (`files` names the run directory once,
  then `task · out · stream (N events) · diff`); the task card shows the
  author's own prompt with `owns`/`after`/`affects` and the kernel wrapper's
  size (`Enter on task: full text 2.4 KB · kernel wrapper 5.1 KB`); cost is two
  plain-word rows (API rate and `<pool> plan`) with token classes under the
  amount, `≈` for estimates, `—` with its reason for unknowns, and a closing
  `measured from the … transcript` line.
- step: at 160 columns the activity takes the left column and result, task and
  cost stack on the right so a finished step fits one screen; 120 narrows the
  right column to 40; below that the page stacks result → activity → task →
  cost, with `now` leading while the step runs. The footer carries the keys
  once (`v detail (every event)`, `t filter`), and a live attempt says when its
  cost will be measured instead of printing a guess.
- tasks: a single `bullswarm run` task uses the same Step model and view through
  an adapter, preserving recorded fields and leaving unavailable effort,
  verification, usage, money, and activity unavailable.
- step: an expanded turn shows its newest three tool rows with a
  `↑ N earlier commands · Space page up` fold; `Space`, `PageUp` and `PageDown`
  walk that window back through the older rows, and opening, collapsing or
  changing the turn resets it.
- step: a tool that is still running keeps a spinner and its elapsed time, stays
  the last expanded row and is counted in the collapsed turn's counts; a
  sub-second tool prints no duration rather than `0s`, and a capture with no
  summary falls back to its event kind instead of `summary unavailable`.
- step: the activity reader reads a capture's `.tail` file as well as its head,
  merges the truncation marker and drops the overlap, so a long attempt's newest
  events are visible instead of ending at the head cap.
- step: `t` cycles the activity lens turns → tools → errors → all and `f`
  follows the tail on this page; Fleet keeps `f` everywhere else.
- codex: a `file_change` item keeps its path and its raw `changes` array, so the
  Step page can name the kind and path of each change (capped at three) instead
  of printing an empty summary.
- durations: every clock is h/m/s — a step or phase past an hour reads `2h04m`,
  not `124m09s`, on the Run page, the Step page and the timeline alike.
- run: the `live` and `spend` columns are one aligned band at 120 columns and
  wider; the running phase is never folded into the `↑ phases a–b` summary; and
  the page keys and the wheel scroll the page body, so a timeline longer than
  the terminal can be read.
- run: a paused run's live block still says `bullswarm workflow resume <id>
  continues it` rather than leaving `last finished` to read as "any moment now".
- mod: `workflow tui --overview` keeps the goal preview and draws its milestone
  rows flush to the pane border, the two shapes the Claude mod's pane parses.
- colour: the Step page, the Run page and the single-task page paint one meaning
  per colour — green for work that went well (`✓`, `succeeded`, `verified`),
  amber for work running now (`▶`, `●`, the spinner, `following ●`), red for
  failures (`✗`, `failed`, an error count above zero), dim for the supporting
  detail (clocks, counts, row labels, basis phrases, block rule dashes, footer
  hints, pending marks), bold for identity and every money amount, and each pool
  in the colour its bar has on Home. Response, task, report and command text
  stay plain, the selected row is inverse, and in ASCII mode only bold, dim and
  inverse remain.
- colour: the frames the records are reviewed against are rendered twice —
  `docs/design/tidy-0.35.1/frames/real-*.txt` as text and
  `docs/design/tidy-0.35.1/frames/colour/` with the escape codes kept, from the
  one snapshot render (`scripts/render-tidy-0.35.1-frames.mjs --colour`), so a
  reviewer can grep for a colour instead of trusting a screenshot.
- tasks: the single-task page names the task the way the Runs list does —
  `<lane> task · <8-char id>` (`analyze task · 3155fb3c`) — instead of the full
  UUID or a six-character prefix.
- home: a card's durations use the same h/m/s clock as the Step and Run pages
  (`58m37s active of 58m38s`, `1h38m active of 1h39m`), never decimal minutes
  like `active 725.95m`.
- runs: the page opens with the cursor on its first row — the first active run
  when one is running — drawn inverse, so `Enter` opens the highlighted row, and
  `Up` on the first row stays there.
- tests: the real-data tests and the frame script now run from a scrubbed
  in-repo fixture, `tests/fixtures/home-351` (2.8 MB), built by
  `scripts/build-test-home.mjs`: every id, time, status, pool, model, token
  count, cost and event kind is as recorded, while goals, prompts, reports,
  responses, commands and paths are marked placeholder text and project names
  are aliases, so the suite needs no copy of anyone's home.

## 0.35.0 — the Step page tells the whole story

- step: the Step page leads with identity and verdict, the selected attempt,
  retry history, route, money pair, activity, outcome, prompt, and artifacts.
- verification: execution success stays separate from the workflow's durable
  `verified` result, so a successful action is not mistaken for accepted work.
- activity: the page follows a bounded per-attempt stream with capture-order
  minimap, selection, filters, and explicit unavailable states instead of
  inferring turns, tools, timing, usage, or subagents from prose.
- usage: API-rate and subscription figures remain a labeled pair; token source,
  unknown values, pending live usage, and estimated bases stay visible across
  retries rather than becoming zero or a bare dollar amount.
- providers: the guide and provider reference now list the optional normalized
  stream fields each shipped capture can actually supply.
- watch: a truncated delegate response now gets one connector-declared recovery turn or a derived workspace/test report, with the recovery source persisted on the attempt.
- meters: a quota refusal forces a fresh meter read and marks the pool blocked until it clears, with the refusal age shown in Pools, Budget, and Usage.
- stats: single `bullswarm run` records retain their working directory so Stats and history derive the project while truly legacy records remain unknown.
- dashboard: the navigation footer keeps active run names visible and adds `+N more` when the terminal is too narrow.
- stats: model labels preserve provider/model identity at narrow widths instead of collapsing to a bare version.
- reprice: transcript matches can back-fill missing cwd and project fields for workflow attempts and single tasks, reporting the project changes.
- money: sub-cent API, subscription, budget, and strategy amounts keep three significant digits instead of rounding to `$0.00`.
- meters: a continuous, window-specific ledger records resolution and source, names each interval, attributes positive quota deltas to each attempt, shares overlaps by API cost, and reconciles same-pool totals at run finish.
- home: `home snapshot` creates a selective dashboard-readable copy of routing, meters, providers, task records, and chosen workflow runs without modifying the source.
- dashboard: the Home, Runs, Run and Step pages now live in their own model and
  view modules; dashboard.js shrinks from 5,996 to 3,494 lines with every saved
  frame rendering identically.

## 0.34.0 — every dollar says how it was measured

- usage: Claude, Codex, and Grok attempts now retain provider-reported or transcript-summed token classes, with the byte estimate and unknown kept as explicit fallbacks.
- pricing: API-rate cost now prices standard reads, cache reads, cache writes, output, and reasoning against the dated model card instead of treating cache writes as free.
- subscription: quota-meter deltas are observed subscription spend, while the calibration ledger supplies a separate calibrated USD-per-percent basis when a meter snapshot is unavailable.
- rollups: Home, Run, Stats, workflow results, and single-run output now aggregate token, API-cost, subscription-cost, and coverage fields through one money-pair formatter.
- reprice: `workflow reprice` can dry-run or apply current cards and transcript matches to terminal V2 attempts without appending historical calibration samples; it defaults to 30 days (`--all` overrides), indexes transcript stores once, and streams progress rows.
- validation: `provider validate` warns when an event stream has no usage rules and when a model profile omits cache-write pricing.
- providers: a new transcript-usage hook lets each provider resolve durable session records without putting provider quirks in core accounting.

## 0.33.2 — one way to draw a chart, and every bar answers

- stats: every Stats page now uses one shared set of panels, charts, legends,
  summary cards, and hover regions; the old page-specific chart drawing is gone.
- stats: Spending puts its dated chart on the left and four real-data breakdowns
  on the right, with a By Pool or By Model switch that changes both sides.
- stats: the tabs are now exactly Spending, Pool, Model, and Project, with the
  same component order and spacing on every tab.
- stats: every Stats bar shows its name, value, and share on hover, and a click
  pins the label until Escape or the next click without recolouring the bar.
- stats: Stats fits 55, 120, and 200 columns without horizontal scrolling, and
  the saved 55- and 120-column Spending frames use real rollup data.
- stats: the guide now explains the four tabs and their controls, and the full
  test suite is required to finish twice without failures or cancellations.
- bars: a reading worth anything at all now draws at least a sliver instead of
  rounding down to an empty track. On a six-cell panel bar `codex` at 4.3%,
  `grok` at 6% and `command-code` at 1% all painted nothing, which reads as a
  pool that was never used. The sliver is one cell in the geometry too, so it
  answers on hover like any other bar, and a true zero is still empty.
- stats: the two-column layout keeps its colour. At 80 columns and up the page
  composes the dated chart on the left and the panel grid on the right, and
  both composition steps padded their cells through the helper that strips the
  colour codes, so every bar came out grey while the legend beside it stayed
  coloured — a chart titled "by pool" painted all five pools identically.
- stats: no two series in one chart share a hue. Colours were hashed per name,
  which put `claude-code:acme` and `codex` on the same blue.

## 0.33.1 — say what a number is, or say you do not know

- budget: the page is the pool meters and nothing else. Every window a pool
  reports gets its own row — a background-coloured bar whose fill says pace,
  a white tick for how much of the window has elapsed, the used share right-
  aligned in one column down the whole page, and a dim line under it with the
  reset and the pace in percentage points. The `by bullswarm`, `other tools`,
  `room for N more medium runs`, `so far ≈ $N` and `biggest` lines are gone:
  the cost audit of 2026-09-18 traced every one of them to worker minutes
  multiplied by a fitted rate, which produced 129% of a whole window for grok,
  and to the byte-estimate money the same audit found 250 to 1,471 times too
  low. Spend by run lives on Home and Stats. Credits stay with the window they
  meter, and a pool that reports credits but no monthly window keeps them.
- accounts: two homes holding the same Anthropic login are now discovered as
  one pool. Discovery deduplicated on the access-token string, but signing one
  account in twice mints two unrelated tokens, so `~/.claude` and a
  `~/.claude-<slug>` home on the same subscription surfaced as two pools —
  each reporting the same usage, between them claiming twice the headroom that
  exists, and letting routing delegate work straight back to the account
  already running the session. Discovery now keys on the `accountUuid` that
  `claude` records in each home's `.claude.json`, falling back to the token
  when a home has no account recorded (a home written before the field, or one
  whose credentials were installed by hand). `discoverClaudeConfigDirs` starts
  at the default home, so first-wins keeps the caller's own login and drops the
  duplicate delegate. Observed on a four-home machine where the default home
  and one extra home were the same account: the extra pool was only absent
  because its token had expired, and would have self-delegated the moment it
  was refreshed. New `accountIdentity(configDir)` export.
- update: a global pnpm install is recognised as its own shape and upgraded with
  `pnpm add -g`, verified through the link under the pnpm global node_modules.
  It used to be read as an npm prefix — but pnpm's `.pnpm/<name>@<version>/`
  is a per-version store directory, so `npm install -g --prefix` wrote into the
  old version's folder and `bullswarm update` could never exit 0. A pnpm
  project dependency is reported as unknown rather than upgraded globally.
- update: `--json` carries `verifiedAt`, the copy `after` was read from.
  `install.root` is where the RUNNING copy was found, which pnpm leaves behind
  on its old per-version store directory, so it cannot also mean "where
  bullswarm lives now".
- workflow: a kernel that has taken SIGTERM or SIGINT can no longer write a
  terminal lifecycle. The progress check reached `finalize()` without asking
  whether the run had been signalled, so a run interrupted in that window was
  recorded `cancelled` with a `finishedAt` and a result.json — terminal, and no
  longer the resumable `interrupted` the durability contract promises. The
  guard now sits in `finalize()` itself, the only place a lifecycle becomes
  terminal, rather than at each call site.
- attempts: the prior-attempt handoff names a connector-default model as
  `<pool> connector default` instead of `unknown`, keeps every `git diff --stat`
  row exactly as git printed it (the first row used to lose its leading space),
  and, when the prior pool declares no `eventStream`, says
  `Last response events: none decoded (…)` instead of dropping the section.
  The `watch` handoff line says `1 file`. An attempt interrupted by a kernel
  `SIGKILL` now carries `outputFile`, `outputBytes`, `streamFile` and `diffFile`
  after resume when those files exist on disk.
- attempts: every attempt now persists the event stream its connector's
  `eventStream` adapter decodes, as `stream-<action>-attempt-<n>.jsonl` in the
  run directory — one JSON object per line with `seq`, `at` (ISO, stamped by
  the kernel), `source`, `providerType`, `kind`, `status`, and `summary`. A
  `response` event keeps its text there up to the response cap; the live pane
  keeps its 180-character summary. A connector with no `eventStream` gets a bounded plain
  `stdout-<action>-attempt-<n>.log` instead. The JSONL file is bounded as a
  head, one `{"truncated":true,"dropped":<n>}` marker line, and a tail; the
  plain stdout fallback is a marker-free bounded tail. Head records are
  appended synchronously, and an over-cap tail is flushed to `.tail` every 32
  events or 2 seconds, whichever comes first, so a kernel `SIGKILL` can lose
  only the unflushed tail window. Core allows 1048576 bytes per file and 64000
  bytes per response, and a connector manifest may override either in an
  optional `eventStream.capture` block that `bullswarm provider validate` now
  accepts — a contributed connector takes part with no code.
- handoff: when an attempt ends without success and the step is retried (on
  another pool or the same one; the schema-correction path is unchanged), the
  task handed to the next attempt ends with a `## Prior attempt on this step`
  block filled from on-disk facts: pool, model, start, end, duration, failure
  kind and `why`; the files whose bytes changed inside the step's territory
  (including new, staged, pre-dirty, and deleted files), with a `git diff
  --stat` for tracked files and `+N lines (new)` for untracked files frozen at
  the moment that worker exited, so a sibling's later edits are never blamed
  on it; the path and byte count of its final or partial output; its last three
  `response` events with timestamps, read back out of the persisted stream; the
  stream's path, never its contents; and the sentence that the edits are
  unverified and the new worker must report whether it kept, fixed, or reverted
  them.
- attempts: the attempt record and the `attempt.finished` event now carry
  `outputFile` with `outputBytes` whenever the file exists — including on
  failure, where `outputFile` used to be `null` with the file sitting on disk —
  plus `streamFile`, `diffFile`, `changedFileCount`, `lastResponse`, and
  `handoff: { from, bytes }` on the receiving attempt. `workflow action show`
  prints all of them, and `workflow watch` prints one line at the handoff
  naming the file count and what the previous worker said last.

- routing: a rung that names a free model is checked for life before any work
  is sent to it. Bullswarm sends the one-word prompt `PONG` through that pool's
  own CLI, waits at most 30 seconds, and caches the answer per pool and model
  for 15 minutes in `cache/free-model-probes.json`. A pool that answers is
  dispatched to as before. A pool that does not is benched with the reason
  (`404`, `provider error` or `timeout`), and the work falls through to the
  metered pools — the reason reads `probe: timeout on <pool>` in `routeWhy`,
  on `bullswarm pools` and on the Fleet page. The probe is deliberately
  narrow: it never runs for a rung left on the CLI default, never for a paid
  model, never asks a provider what other models it has, and never substitutes
  a model of its own choosing.
- attempts: a worker that hits a provider stream error, recovers, and finishes
  its task is no longer failed for the error. When the output it wrote is
  usable the attempt succeeds, and the error is kept on the attempt as a note
  (`kind: "recovered-stream-error"`) so the transport problem is still visible
  without costing a retry.
- run: single `bullswarm run` tasks are visible everywhere workflow steps are.
  Each dispatch's decision-log entry now records the task file, the output file
  and the lane; a task in flight is read from `~/.bullswarm/assignments/*.json`
  (source `run`). The Runs page lists in-flight tasks in its active block and
  finished tasks as rows in the day table — glyph, lane, pool · model, ok or
  reason, duration, time — Home's today band counts them alongside workflow
  runs, and the Mod pane shows the task in flight instead of "No ongoing
  workflow run". A task recorded before these fields existed still appears,
  showing `—` for what it does not have, and is listed and counted once: the
  day page and the task ledger both offer it, and the de-duplication used to
  key on an `id` those rows do not have, so every one of them was drawn twice
  and every day header double-counted them.
- budget: a provider's plan no longer has to be typed in. Each provider reports
  the plan name it can detect for itself (Claude's `subscriptionType` /
  `rateLimitTier` from `~/.claude/.credentials.json`, Codex's `plan_type`,
  Command Code's plan, opencode's plan), and `data/plan-prices.json` maps a
  plan name to a monthly USD figure only where a vendor page was actually read,
  quoting its URL and the exact line the number came from. A plan with no
  citable price stays `null` rather than guessed. Budget spends a detected
  price exactly as it spends a declared one and labels which it is —
  `detected` or `declared` — so an operator's own figure is never confused with
  one bullswarm inferred. The plan table is keyed by provider, not by pool, so a
  discovered per-account pool such as `claude-code:acme` resolves against
  `claude-code`'s plans; it used to ask for `claude-code:acme`'s own plans and
  find nothing, which left exactly the pools with one login per account
  without a price.
- Mod: the pane's `usage` button works with no run in flight — it renders the
  pools page instead of doing nothing — and a `run` assignment in flight is
  shown on the otherwise-empty pane.
- budget: every meter window a pool actually reports is shown, not just the
  first one: the 5-hour, 7-day and monthly windows each with their local reset
  time and their pace. The header says how old the numbers are (`sampled 5m
  ago`) so a stale reading cannot be mistaken for a live one.
- run page: attempts record how many output bytes they had written over time,
  so the Run and Step pages draw a live output sparkline from the durable
  record (bounded at 240 samples per attempt). The plan strip prints a pool
  name whole or leaves it out — never `openc…`. A retry after a kernel restart
  still receives its `## Prior attempt on this step` handoff block, rebuilt
  from the durable attempt record rather than from the lost in-memory one. And
  `medianMinutes` — the p50 on `strategy rungs` and the Usage page — no longer
  counts stalled attempts, so a silence timeout cannot inflate a pool's
  typical duration. Dispatch count and ok share are unchanged.
- run page: the plan section groups its steps by presentation phase instead of
  listing them flat, and Home's licence tile lists every metered pool that did
  work today rather than only the busiest one.
- stats: hovering a bar in a stacked chart labels the slice under the cursor —
  which series, which day, and its value — and Enter pins that slice's detail
  so it can be read without holding the cursor still.
- routing: the last-mile 5-hour guard is relaxed. A step may now run a pool all
  the way to 100% of its 5-hour window, because attempt handoff briefs the
  retry on what the stopped worker had already written, so hitting the wall
  mid-attempt costs a handoff rather than the work. Between 75% and the wall a
  pool is only softly penalised in the ordering while another eligible pool is
  behind pace, and a forecast that runs past the wall sorts last but stays
  eligible. `BURST_BLOCK_PCT` moves from 90 to 100; the reason says
  `last mile: <pool> 94.0% of 5h, handoff covers the wall`.
- home: the today band is rebuilt. Finished work of today is on the left — one
  card-style line per workflow run and per single task, with what it was for
  and its project — and today's measured licence spend per pool is on the
  right, with the share each pool's workflows, single runs and minutes
  depleted. Every figure that is an estimate rather than a measurement says so.
- usage: attempts now record the provider's own numbers instead of inferring
  them. An attempt keeps the token totals, the cost and the session id the
  provider reported, Claude prompt-cache writes are priced rather than treated
  as free, and `tokenSource` widened to name where each figure came from
  (`provider-reported`, `transcript-summed`, `estimated:utf8-bytes/4`,
  `unknown`). The attempt's provider conversation is durable as
  `attempt.session` — pool, model, session id, generation, and when it was
  opened and last used.
- usage: every money figure in the dashboard says what kind of figure it is —
  measured from the provider, summed from a transcript, estimated from bytes,
  or unknown — so a byte estimate can no longer be read as a bill. The views
  also report how many of the attempts behind a total were measured.
- usage: figures recorded before this release stay byte estimates. The 0.33.2
  reprice back-fill will recompute them from the providers' own totals, and
  when it does the spend history will jump by roughly one to two orders of
  magnitude. That jump is the old estimate being corrected, not new spending.

The Budget verdict redesign is not in this release: it remains prototype frames
under `docs/design/prototype-frames-0.33.1/` (`budget-55.txt`,
`budget-120.txt`, `home-today-55.txt`, `home-today-120.txt` and their READMEs),
drawn from the real pool figures of 2026-09-18.

## 0.33.0 — the dashboard release

- dashboard: the phone `Home` no longer hides data behind its width. The
  `budget · this week` block draws every pool the desktop draws — four today —
  or ends with `+N more` when the rows genuinely do not fit, and its names are
  wide enough that `claude-code:acme` and `claude-code` read as two pools
  rather than one truncated one. The by-pool, by-model and by-project lists
  keep at least their top three rows (`+N more` for the rest) and always paint
  the whole percentage, never `24…`. The summary figures sit one per line, so
  `Busiest project` and `Favourite model` are whole at 55 columns, and the
  spent tile's empty state fits the phone row.
- dashboard, **keys corrected**: `h` opens **Home** and `?` opens **Help**.
  In 0.32.0 both opened Help, and an earlier 0.33.0 entry wrongly listed them
  as unchanged. `r` `b` `s` `y` `f` keep the pages they opened. The key table,
  the nav tail (`[Top] [End] [?.Help]`), the Help page, the README and the
  observing guide all say the same thing, and tests pin both bindings.
- dashboard: a finished run the history index has not covered yet is named by
  the project its `goal.json` working directory belongs to — the same
  derivation `bullswarm workflow reindex` uses — instead of reading
  `unknown project`. `unknown project` now means only what it says: no working
  directory was recorded for that run.
- dashboard: the stacked column charts on `Home` (spent per day) and `Stats`
  `Trends` are drawn to eighth-block precision. The top cell of a bar is one of
  `▁▂▃▄▅▆▇█`, so a `≈$2.93` bar sits below its own `≈$3.00` tick instead of
  overshooting it; the axis top and the row count are chosen together so every
  tick label lands on a row with even spacing; and every non-zero pool slice
  gets at least one eighth-block, smallest on top, so `codex` and
  `command-code` appear on any day they spent anything.
- dashboard: `Stats` `Pools` drops the shared unlabelled “licence used per day,
  by pool” line chart. Each pool now carries its own seven-day sparkline on its
  own row — one glyph per day of end-of-day usage, `▏` on a day the quota
  window rolled over — under one caption saying that a drop after `▏` is the
  window resetting. A reset is read from the recorded `resets_at` moving, never
  guessed from a falling reading. The row tails (`≈ $3.06 API`, `✓ 100%`) are
  measured before the meter is sized, so nothing truncates at 170 or 200
  columns.
- dashboard: `Budget` reads in plain words. Each pool is a header
  (`name · weekly plan · resets <day time> (in Nd Nh)`) over four labelled
  rows: `used` (the meter, a whole percent, and `N% of the window gone → on
  track`), `by bullswarm` (this tool's share of the whole plan, with the
  measured minutes and `other tools N%`), `room` (`about N more medium runs
  before the reset`) and `so far` (≈ money and the two biggest workflows).
  Figures are whole numbers. The subscription line appears only where a price
  is declared — the `Subscription rate: —` rows are gone — and
  `workflows 131.24% · rest 0% · workflows exceeds the reported meter` is
  replaced by one footnote in words when the measured share exceeds the meter.
  The page-foot notes are one short block.
- dashboard: **Runs and History are one page.** `Runs` opens on an `active`
  block — every running or waiting run with its plan strip and per-step bar,
  drawn exactly as `Home`'s running section draws it — and History's
  day-grouped table below it: a day header with its count and ≈ total, then one
  row per run with status glyph, short id, project, goal, duration, ≈ cost and
  time, under the selection cursor, so `Enter` and the digits open a run and
  older days load as the reader scrolls. The `agents` and `run it` blocks moved
  to `Help`. The `History` tab is gone from the tab row — the tabs are Home,
  Runs, Budget, Stats, Fleet — and **`y` jumps to the first day header** of
  Runs. The one-second refresh keeps the table cursor where the reader put it
  (it used to snap back to the in-flight run, so `Enter` opened the wrong
  workflow).
- dashboard: the second owner-review round, from phone screenshots of the
  0.33.0 preview. `Stats` `Models` draws stacked columns per day and model
  instead of a three-row line chart that flattened every model under four
  hours onto the zero line (Opus ran 29, 9, 897, 75, 278 and 686 minutes on
  six consecutive days and showed on one). Axis labels mark the bottom of
  their row, so a bar of 15 rises half a row above `14` instead of reading as
  16. Phone columns are equal width and the charts use the rows the screen
  has. A column never lays two colours side by side in one row: slices too
  small for their own eighth merge into one grey `other` slice, counted in the
  legend. Each pool and model keeps one colour on every page and period. Under
  a column, totals keep one blank cell apart and a long duration falls back to
  whole hours. `Budget`: a pool whose meter never moved during its measured
  runs says `share unknown · meter did not move during 32 measured runs`
  instead of `≈ 0%`; credits join the `used` row (`0 of 70 credits`); a pool
  with nothing left says `no room left before the reset`. The Runs day table
  never cuts a duration (`3h21m`, not `3h2…`). The tab row stays five tabs on
  the Help page. Charts draw from fourteen hues and never give two series in
  one chart the same colour (the 30-day Trends had three purples and the
  Models chart seven models in two colours); slices stack smallest at the
  bottom, biggest on top; the legend wraps to name every series instead of
  hiding the rest behind `+N more`. The mouse now lights the clickable row
  under the pointer in reverse video, the way the Mod pane does (a whole row
  when it is the row's only target, just the button when several share a
  row); the TUI asks the terminal for motion reports and releases them on the
  way out. Only list rows light up (a run in the table, a step in a plan);
  chart columns, tiles, meters and tabs do not, and inside a lit row only the
  words reverse — a step's bar and the plan strip's `──○──` connectors keep
  their colours. Home's breakdown percents sit right-aligned in one column, so `2%`
  lines up under `19%`.
- dashboard, **no longer laggy**: a CPU profile of the idle TUI showed it busy
  61% of the time. Every one-second tick re-discovered Claude accounts through
  the macOS keychain (`security`, 100–300 ms, blocking), re-ran the pool-rename
  migration check over the whole state.json, and on Runs re-read all 300 run
  directories. Usage now reloads every 10 s, the keychain read is cached for a
  minute, the migration check is remembered per file fingerprint, the run
  catalogue rebuilds only when an active run changes or 15 s pass, and the
  unknown-project fallback asks `git` once per working directory. Idle busy
  share after: 14%. The painter now rewrites only the rows that changed
  since the last frame (a spinner tick is a few dozen bytes instead of the
  whole 120×40 screen), which is what a phone or a remote terminal feels.
- dashboard: no page draws an empty track where it has no data. The `Run`
  page's budget block is titled `licence this run used`, shows whole percents
  (`≈ 0.4% of the weekly plan`, as a one-cell `▏` sliver rather than an empty
  bar), writes `free model · no licence meter` for an unmetered pool instead of
  a dotted track and a `—`, and collapses to a single sentence when no pool is
  metered. The plan strip's pool row prints the pool name alone when the cell
  cannot hold pool and model. A paused run's live block says
  `paused · bullswarm workflow resume <id> continues it` instead of `waiting for
  the next dispatch`, and the ETA footnote is
  `ETA —: <step> has no recorded duration yet` rather than
  `N of N remaining steps recorded no expected duration`. The same rule removed
  the dotted `meter unavailable` tracks from `Stats` `Pools`.

- dashboard: the visual-fidelity pass now composes `Home` with a four-column
  7-day breakdown and a budget block, `Run` with a plan strip, per-step bars
  and a `budget` / `live` / `so far` band, `Budget` with seven rows per pool
  plus one consolidated footer, coloured stacked columns on `Stats` `Trends`,
  and fixed columns on `History`, reducing its phone form from two rows per run
  to one at 55 columns.
- dashboard: the shared palette keeps its four existing meter colours and adds
  seven named roles, including the four-shade heat ramp; `Help` groups the `r`,
  `b`, `s`, `y`, and `f` keys into 35 body rows at 55 columns (from about 51)
  and drops the nonexistent `Budget` sub-tabs.
- dashboard: the `Run` plan strip closes a fan the way the prototype does —
  each lower branch hangs under the `┬` that opened it, is ruled across to the
  joint, and the last one ends in `┘` under the closing `┬`; it used to draw a
  `┴` with nothing beneath it when the lower branch was the longer name. The
  `Stats` `Models` footnote says `no per-model money` in words instead of
  naming the `apiEquivalentUsd` field.
- dashboard: the phone layouts now put one item on one row where the page is a
  list — `Stats` `Models`, `Stats` `Projects` (with its sparkline beside the
  name), `Stats` `Pools`, `Fleet` and `History`, plus `Home`'s today tiles and
  per-step bars. `Budget`'s seven-row pool block, `Home`'s `budget · this week`
  pool and the `Runs` list keep their extra lines on purpose.
- dashboard: `Stats` `Models` draws a worker-minutes-per-day chart whose series
  are coloured to match the model list beneath it, and `Stats` `Projects` draws
  a sparkline beside every project name. At a 200-column frame a project keeps
  name, sparkline and figures on one row, with the sparkline capped at four
  cells per measured day so seven days read as a shape rather than a
  frame-wide run of repeated glyphs.
- dashboard: `Stats` rows built from the shared `compactRow` now lay their
  fields out on the frame minus their one-cell indent, so the last field no
  longer lost its final character to the frame's own truncation (`p50 5…`
  where `p50 54m` fits).
- dashboard: every page now composes to a 200-column frame instead of stopping
  at the 120-column composition — measured on the real binary, the widest
  painted row is 200 cells on every page except `Fleet`, which reaches 188.
- dashboard: `Run` draws a bar for the running step inside the plan strip, using
  an empty indeterminate bar when the step recorded no expected duration, and
  `Step` keeps its task summary short enough that the `output` and `artifacts`
  sections both start inside a 26-row phone frame rather than below it.
- data: the pass keeps real figures and the `≈`/basis rule. An undeclared
  subscription price, an expected duration, and a per-run licence draw
  deliberately remain blank with their reasons. The months-wide heatmap does
  not move over: `Stats` uses only history that exists and, when there are no
  measured days, renders a blank with `No workflow history yet — the heatmap
  has no measured days.` rather than inventing the prototype's number.
- docs: `README.md` and the observing guide now describe the shipped
  composition and the same data-honesty rule, and name the three places whose
  phone form deliberately keeps more than one row per item rather than claiming
  a universal one-row layout.

- routing: measured pacing rates now charge timed in-flight work at the actual
  `rate × remaining minutes` with no 3-point floor, so an expiring-soon pool
  with a known burn rate is not demoted by a tie-breaker meant for unmeasured
  pools. `config.inflightPenaltyPct` remains the per-agent fallback for pools
  without a measured rate (and for in-flight records with unknown duration).
- workflow: every attempt record now carries `routeWhy` (the router's reason)
  and `routeCandidates` (each pool's effective surplus, urgency state and
  pacing forecast at pick time); `workflow action show --json` and
  `runs result --json` print them, and older state files still load.
- dashboard: the full-screen surface now has eight pages — Home, Runs, Run,
  Step, Budget, Stats, Fleet, and Help (History is the day table inside Runs,
  see above). Home answers what happened today and what is active; Runs is the
  active block over the day-grouped table; the integration actions sit on Help; Run
  and Step explain a workflow and one action; Budget shows quota, measured
  worker-time share, labelled money, fit, and biggest workflows; Stats covers
  Overview, Trends, Pools, Models, and Projects; History is the dated timeline;
  Fleet shows lane/provider rungs; Help names the controls. Home, Stats, and
  History read the rollup index instead of parsing every run directory on each
  refresh.
- workflow: every finished V2 run now records a per-run `rollup.json` and
  appends an idempotent line to `~/.bullswarm/history/runs.jsonl`. On the real
  corpus used for the release, `294` run directories yielded `181` indexed
  finished V2 records; `105` legacy and `8` unfinished directories were left
  out. History spans `15` recorded days, and `94` of the `188` V2 results are
  verified.
- dashboard, **keys rebound** — three keys changed meaning, one is gone, and
  seven are new. Rebound: `r` opened nothing and refreshed the view in 0.32.0
  and now opens **Runs** (the 1 s timer refreshes, so no key needs to);
  `b` was **move out** and now opens **Budget** (`Esc` and `←` are move out);
  `Tab` was **next workflow** and now cycles the current page's **sub-tabs**
  (`Shift+Tab` cycles workflows, as it did). Removed: the Usage page is
  replaced by **Budget** (`b`) and **Fleet** (`f`), so **`u` is gone**, and
  Usage's `l`/`p` lane/provider grouping keys are now **`Tab`** on Fleet.
  New: `s` Stats, `y` History, `f` Fleet, `p` cycles the period, `Home` top,
  `End` bottom, and `ctrl+s` copies the screen. Moved, not rebound: `i`, `/`
  and `a` are **Runs-page** keys now that Home is the prototype's Home.
  Unchanged: `1`–`9`, `Enter`/`→`/`l`, the arrows, `PgUp`, `PgDn` and `q`.
  (Corrected: an earlier draft of this entry said `h`/`?` were unchanged. They
  are not — `h` opened Help in 0.32.0 and now opens **Home**, and `?` alone
  opens **Help**. `y` no longer opens a History page; it opens **Runs** at the
  first day header of its history table. See the two entries below.)
- accounting: money and licence figures are either measured or carry `≈` with
  their basis. API-equivalent estimates use the recorded per-attempt estimate;
  a licence draw uses the measured pool rate multiplied by measured worker-
  minutes and stays blank when no rate is available; an undeclared subscription
  price stays null. On the release corpus, `113` of `188` V2 runs carried a
  cost figure and the other `75` did not, so no zero was manufactured for them.
- workflow: `bullswarm workflow reindex [--json] [--force]` backfills finished
  runs from their durable directories, skips legacy and unfinished runs,
  repairs missing index entries, and can rebuild existing rollups with
  `--force`. The JSON form reports `ok`, `indexPath`, `scanned`, `written`,
  `skipped`, `legacy`, `unfinished`, `present`, `failed`, and `failures[]`.
- docs: the observing guide, README, CLI reference, command help, and Claude
  Mod README now describe the eight pages, the full key map, the measured/
  labelled money rule, and the Mod's smaller Run/Step/Usage-Pools surface.

## 0.32.1 — free models first, with graceful failover

- meters: rate-limited or failed live reads now persist a per-pool negative-cache hold (honouring `Retry-After` or the five-minute freshness window), and `pools`/the Claude Mod identify the stale snapshot's error and retry time.
- rename: the OpenCode pool is now `opencode`; the first run migrates saved
  state, routing, provider, and meter names automatically, while historical
  workflow run records keep their recorded `opencode2` name.
- routing: a pool whose model for the effort tier costs nothing is ranked ahead
  of every metered pool while it is healthy. Free-ness is per (pool, effort
  tier) and comes from the connector — `modelProfiles[].free`, or a model name
  carrying a standalone `free` segment. The free tier sits below the forecast
  gate and the 5-hour headroom tier and above expiring-soon urgency, so an
  expiring metered window can now go unspent while free work runs; the ranking
  among metered pools is unchanged. The reason reads `free pool first: <pool>
  (free model <model>, …) · metered pools ranked below free: <pool> <surplus>`.
- routing: a pool that stalls, returns a server error, or (on a free pool) hands
  back literally empty output takes a strike. The first is recorded; the second
  consecutive one soft-benches the pool for a 10-minute cooldown, after which it
  returns automatically. The strike count survives the cooldown and is cleared
  only by a success. Auth is untouched: an upstream auth failure still
  quarantines and still spreads across a credential group. An answer the
  verifier judged thin but not empty stays semantic and is not retried
  elsewhere.
- workflow: a free pool's silence clock is the median wall time of its own
  recorded runs at that (pool, effort) rung — the `p50`, once 3 runs exist there
  — with a 5-minute floor, instead of the one-hour default a metered pool keeps.
  The multiplier on that median is 1 (`FREE_STALL_P50_FACTOR`): a worker silent
  for as long as the whole rung usually takes has stopped working. Stalled
  attempts are excluded from the median so a pool cannot tighten its own
  threshold by stalling.
- workflow: a stalled attempt ends, keeps its partial output on disk (the retry
  writes a new `-attempt-N` file beside it, never over it), releases its
  in-flight ledger entry, and re-dispatches the same action on the next eligible
  pool in the same run. The attempt record and `attempt.finished` carry
  `stalled`, `partialOutput`, `silentSec` and `willRetry`; a new `pool.benched` event names
  the pool, reason, strike count and deadline; the retry's reason is prefixed
  `fallback from <pool> after stall <n>s`. A free-pool stall (and the
  free-only literally-empty-output provider reclassification) does not spend
  `maxMechanicalRetries`; the tried-set is the bound and each pool is tried at
  most once for the action. A metered-pool stall keeps the mechanical retry
  accounting.
- workflow: evidence and acceptance steps are exempt from the free tier and
  route on pace as before, with one preference — a pool that wrote the work
  being judged is chosen last, and only when no other pool is eligible, which
  the reason then says (`evidence step: only the writer pool <pool> is
  eligible`). This restores, in prefer-not rather than forbid form, the steering
  removed in `eb83b79`; the reason line now names the exception, which its
  absence was half the reason for that removal.
- pools: `bullswarm pools` prints `free=<model>` for a pool whose model costs
  nothing (`free=<tier>:<model>` when it differs per effort tier, since `pools`
  names no lane), `BENCHED until <time> (<reason>, <n> strikes)` for a benched
  pool, and `strikes=<n>(<reason>)` for one carrying an uncounted-out strike. It
  sweeps expired benches the same way it sweeps expired quarantines.
- routing: measured pacing rates now charge timed in-flight work at the actual
  `rate × remaining minutes` with no 3-point floor, so an expiring-soon pool
  with a known burn rate is not demoted by a tie-breaker meant for unmeasured
  pools. `config.inflightPenaltyPct` remains the per-agent fallback for pools
  without a measured rate (and for in-flight records with unknown duration).
- workflow: every attempt record now carries `routeWhy` (the router's reason)
  and `routeCandidates` (each pool's effective surplus, urgency state and
  pacing forecast at pick time); `workflow action show --json` and
  `runs result --json` print them, and older state files still load.

- routing: a pool whose pacing window is about to reset is `draining` only
  when its forecast is at or above 95% *and* ahead of the window's own clock,
  the same clock-relative shape the 5h near-limit line already has. A pool on
  or behind pace keeps spending right up to its reset instead of being ranked
  last by a fixed line (observed 2026-09-16: command-code at 94.9% used with
  98% of the month gone was passed over while +3 points of quota expired).
  The skip reason now reads `expiring but draining (forecast >= 95% and past
  its clock): <pool> <forecast>% (<elapsed>% elapsed)`.
- workflow goal: refuses to launch a duplicate of a run that is already going.
  Before anything is validated or launched, an ongoing run with the same goal
  text and cwd exits 2, naming that run's shortId, age, and watch command
  (JSON: `{"error":"duplicate-goal",...}`); `--again` starts the copy anyway
  (observed 2026-09-16: a caller whose JSON parser failed on the first
  launch's output retried five seconds later and two identical workflows ran
  side by side in the same directory).

## 0.32.0 — the dashboard is the main screen

- wording: a program run's dependency levels are called phases everywhere the
  product prints them (`Phase 2 · integrate`), matching what the planner's runs
  already say; the ids in the events are unchanged.
- dashboard: the full-screen Home, Run, Step, Usage, and Help pages now share
  a sticky header and bottom nav, keyboard shortcuts, mouse clicks, and wheel
  scrolling, so a live workflow can be understood in one place.
- usage and edit: Usage renders every meter window, elapsed mark, reset, pace,
  credit meter, and rung record with the same coloured cells as the status
  view; its read-only note hands `[edit]` to setup and returns with fresh data.
- install: Home's `[install]` action runs the same integration install as
  `bullswarm integrate install --yes`, then shows each agent's skill,
  awareness, and Claude Mod status.
- bare command: after setup, bare `bullswarm` opens the dashboard; the first
  run and `bullswarm --setup` or `bullswarm setup` open setup, while
  `bullswarm workflow tui` remains the explicit dashboard form.
- docs: the README, guides, CLI reference, and Claude Code pages now make the
  dashboard the main screen and describe the Claude Mod as its read-only
  counterpart — the same Run, Step, and Usage pages in the same colours, with
  no edit or install action.

## 0.31.0 — the Claude Mod, and a documentation site

- mod: `mods/bullswarm` puts Bullswarm inside Claude Code's own interface as a
  Claude Mod (function hooks, early access behind
  `CLAUDE_CODE_ENABLE_FUNCTION_HOOKS=1`). Claude's general-purpose subagents
  are routed to the pool with spare quota through `bullswarm run --no-caller`
  and answered with the verified output; the verdict of every `bullswarm run`
  and `workflow goal` the model runs is appended to its Bash result; the pool
  meters are named in the model's context; a strip above the prompt lists
  the ongoing workflow runs; and a docked pane shows one run as
  `bullswarm workflow tui` draws it, every step a button that opens the
  step laid out as the TUI's agent panel. `/bullswarm pools|status|on|off|
  refresh|runs|pane|open <step> [run]|routed` answer from the mod; anything
  else still reaches the packaged skill. The pool rows draw a white mark
  where the window's elapsed time falls, and `usage` in the pane's bottom
  nav opens a page with every meter window of every pool, its reset time
  and pace, the credit meter where there is one, and every pool × tier rung
  with its model, reasoning and record, grouped by lane or by provider. A
  `route` tool lets the model switch routing when the person asks. Pool
  display names come from the
  `poolAliases` option; `strip` picks `runs`, `full` or `off`.
- integrate: `bullswarm integrate install --agents claude --yes` also links
  the mod under `~/.claude/skills/bullswarm-mod` and sets
  `env.CLAUDE_CODE_ENABLE_FUNCTION_HOOKS` to `"1"` in `~/.claude/settings.json`;
  `status` reports both and `remove` undoes both. A `settings.json` that is
  not a JSON object is left alone and reported. `.claude-plugin/marketplace.json`
  at the repository root makes `claude plugin marketplace add Bulls-Work/bullswarm`
  and `claude plugin install bullswarm@bullswarm` work too.
- workflow tui: the Preflight milestone now states the accepted goal (wrapped)
  with the paths of `goal.json` and `initial-planner-response.json`, and the
  planner milestone says how many actions in how many dependency levels the
  plan has. The Live section lists the planner only while it is planning;
  the "waiting for N workers" planner row and the "· N waiting" count are
  gone, since Next already says that. The first plan's own milestone is gone
  too: the levels that follow it say what it planned; plan revisions and
  rejected planning attempts still appear. A goal with several lines wraps
  line by line instead of carrying a line break inside one row. `workflow tui <run> --overview
  [--width <cols>] [--height <rows>]` prints one overview frame (or `--json`)
  for a caller that draws its own.
- docs: the documentation site is now a VitePress site under `docs-site/`,
  built from `docs/` and deployed to GitHub Pages by
  `.github/workflows/docs.yml` at https://bulls-work.github.io/bullswarm/.
  Guide (introduction, getting started, concepts, run, workflows, observing,
  routing), Reference (CLI, workflow program, configuration, providers,
  result envelope) and Integrations (Claude Code, Codex and Grok, issue
  watcher) replace the Jekyll pages; the historical notes are indexed under
  `/notes/`. `tests/unknown-flags.test.js` now checks every command form on
  the new pages against the CLI.

## 0.30.0 — a run never waits: it finishes and hands back what is left

- workflow: a run no longer waits for anyone. Every point where a
  caller-planned run used to hold now finishes it and hands the decision
  back: a `--scout` run with no program, a launch program the kernel could not
  accept, requirements still open with nothing left to run, and steering still
  unread when the last step ended. In a study of 41 caller runs on a real
  project (2026-09-14), one run sat 197 minutes waiting for a caller that had
  moved on.
- result: a new optional `handback` field lists every unfinished step with its
  failure kind, its reason, whether a plain resume runs it again, and
  `retryAfter` when every pool that could run it was paused; every open
  requirement with its latest reason; and steering nobody acted on.
  `runs result --summary` adds `handback.options`, one command each to
  continue (plan revise), retry (resume), take over, or restart. Results
  written before 0.30.0 still validate, and their summaries derive the same
  view.
- result: the reason line says what happened. "all program actions finished
  successfully; consult evidence for verification" read as success on runs
  whose check had failed the work. It now reads, for example, "all 4 steps
  succeeded, but not verified: requirement-2 failed — requirement-2: …" or "2
  of 5 steps did not succeed: build-api failed (stalled), …". A long finding
  quoted there is cut between words and ends in `…`; the full text is in the
  requirement's `why`.
- summary: an open requirement's `why` is no longer blanked to fit the 4 KB
  budget. Concerns, per-step detail and output names shrink first, and a
  passed requirement carries no `why`. The same study found `why` blank in 6
  of 10 unverified runs.
- watch: a finished run prints `outcome: <status> · verified|not verified`,
  `reason:`, one line per unfinished step and open requirement, unread
  steering, and `your call:` with the command for each option. A `--jsonl`
  `finished` object carries `verified`, `reason` and `handback`.
- resume: `workflow resume` on a finished run is a retry. It reopens the run
  for pending and cancelled steps, failed steps whose kind a retry fixes
  (`provider`, `quota`, `auth`, `process`, `unavailable`, `interrupted`,
  `runtime`, `schema`, `stalled`) and the steps blocked behind them, moves the
  result to `result-before-resume-<n>.json`, and relaunches. With nothing
  retryable it prints `nothing to retry`, starts nothing, and exits 1.
- dispatch: with no pool able to run a step, the step fails at once and says
  which case it is: every capable pool is paused until a time (recorded as
  `retryAfter`), the pinned pool cannot run that lane and effort, or no enabled
  pool has a model on that tier.
- workers: a worker that writes nothing for 60 minutes is stopped and fails as
  `stalled`, a mechanical failure retried once. The clock restarts on every
  byte, so a long step that keeps working is never cut off.
  `BULLSWARM_WORKER_SILENCE_SEC` sets the limit.
- kernel: a kernel that throws marks its run `interrupted` with `kernel
  stopped on an error: <message>` instead of leaving it claiming to run, and
  `runs show` reports a run whose kernel died as `interrupted`, with the
  reason and the resume command.
- validate: an `ownedFiles` entry naming a directory (`src/`, or an existing
  `src`) or a glob is refused by `plan validate`, `workflow goal` and
  `plan revise`; it used to pass and then stop the kernel right after launch.
  A pinned worker pool that cannot run a step's lane and effort is refused
  before launch. A new advisory, `requirement-unchecked`, names requirements
  no step checks.
- legacy: runs an older version left waiting still accept `plan show` and
  `plan submit`; `workflow resume` now finishes them with a handback instead
  of pausing again.

## 0.29.1 — a revised cancelled run runs its cancelled steps again

- workflow: revising a cancelled run reopened it but left every step the
  cancellation had stopped as `cancelled`, so the kernel finalized `partial`
  in the same second and nothing ran. Found on a real claude-code run
  (`pxkr7s`, revision 7). Reopening now returns those steps to pending, lists
  them as `reopened.requeued` in the revise output and the `workflow.reopened`
  event, and never counts their earlier attempts as completion. Failed steps
  still wait for an explicit `--rerun`.
- watch: a run waiting for its caller planner now also prints the
  `plan export` / `plan revise` commands next to `plan show`.
- workflow: an attempt stopped by a plan revision or a pause now records
  `failureKind: superseded` or `paused` on the attempt and in
  `attempt.finished`, the same kind `action.finished` already carried. It was
  recorded as a plain `cancelled`, which made deliberate steering look like
  worker failures.
- strategy: `strategy rungs` no longer counts a stopped dispatch against a
  pool's "% ok". On 2026-09-14 all 11 claude-code dispatches recorded as not
  ok were workflow cancellations, plan revisions or pauses, none a worker
  failure. Dispatch records now carry `failureKind`. The share was display
  only; routing never read it.

## 0.29.0 — steer a running workflow, providers become directories, a declared reset date

- workflow: the plan of a caller-planned program run can be changed at any
  time. `bullswarm workflow plan export <id>` writes the live plan as an
  editable revision document, and `bullswarm workflow plan revise <id>
  --program plan.json` replaces it: the kernel matches actions by id and
  applies the difference within about a second while agents keep running. A
  new id is added; an unchanged action keeps its result and its running agent;
  a changed action is stopped if running and starts over with the new
  definition; an id in `rerun` discards its result and runs again; a missing id
  is removed (stopped, never run, reported as `removed` and not counted against
  the result); and every step downstream of a changed or rerun step runs again.
  Evidence from a removed or rerun check stops counting until judged again.
  Revisions carry `baseRevision`, so a revision written against an outdated
  export is rejected instead of silently undoing another change, and an
  invalid revision changes nothing. Revising a finished run reopens it and
  archives the earlier result as `result-before-revision-<n>.json`.
- workflow: `bullswarm workflow pause <id>` stops new work while running agents
  finish (`--now` stops them too and requeues their steps). The kernel exits
  with `outcome: paused`; revisions apply while paused, and `workflow resume`
  is the only way to continue.
- workflow: steering a caller-planned program run no longer halts it at the
  next boundary. Watchers print `steering received`, the export lists the
  pending messages, and a revision delivers them; only a run about to finish
  with steering still unread pauses for the caller.
- watch: new lines for `plan revised`, `plan revision rejected`, pause
  requested/lifted, run reopened, steering received, and steps stopped by a
  revision or a pause.
- skill: SKILL.md gains "Steer a running workflow" and treats every watch
  wake-up as a point to decide whether the plan still fits; operations.md
  documents revision semantics, pause and resume, and steering.

- providers: every coding-agent CLI is now a provider directory holding
  `connector.json`, `provider.mjs`, or both, loaded by one synchronous loader
  (`src/lib/providers.js`) from three tiers. First-class (`src/providers/`)
  always loads and holds claude-code, codex, grok and echo. Contrib
  (`providers/contrib/`) ships in the package but loads only where
  `~/.bullswarm/providers.json` lists it, and holds command-code and the
  generic opencode2 connector. Local (`~/.bullswarm/providers/`) is the
  operator's own and never appears in this repository. A module exports at most
  `name`, `displayName`, `connectors(ctx)`, `readUsage(pool, ctx)` and
  `doctor(ctx)`; everything else stays the connector JSON four CLIs already
  ran through. Echo ships JSON-only and grok keeps its OAuth-refreshing meter
  as real code, so both paths stay exercised.
- providers: `bullswarm provider list|enable|disable|validate|scaffold|probe`.
  `probe` spawns one pool through the dispatcher's own runner with a one-word
  task and then reads its meter once, which is the only evidence that a new
  provider's model flag, event parsing and meter all actually work.
- core: the per-vendor branching is gone. The meter registry resolves a pool's
  reader through its owning provider instead of a name-prefix map, connector
  loading is one call into the loader, setup discovery and the strategy labels
  come from provider entries, and both hard-coded connector expanders are
  deleted. `credentialGroup` is the honest name for `upstreamGroup`, which is
  still read.
- requires Node >= 22.12: the loader reads `provider.mjs` through
  `require(esm)` so `loadConnectors` and `buildPools` stay synchronous for
  their twenty-odd call sites.
- providers: built-in support for one specific reseller was removed entirely.
  It is expressible as a local provider with no repository changes at all,
  which was the point of the tiers.
- setup: `BULLSWARM_NO_PACKAGED_PROVIDERS=1` forces the packaged tiers off, for
  tests that spawn the real CLI against a fixture home and assert an exact pool
  list. Never set it in production.
- workflow: evidence actions are routed like any other action. They used to be
  steered away from the pools that did the work, which bought little
  independence (the judging model is chosen by tier, not by pool) and overrode
  pacing. The `avoidPools` dispatch option is gone.
- codex: the connector runs `codex exec -s danger-full-access`. Codex sandboxes
  writes to its workspace, so a workflow evidence action could do the work and
  still fail with EPERM writing its candidate file into the run's state
  directory under the bullswarm home.
- command-code: the connector passes `--max-turns 10000`. command-code's print
  mode stops after 100 turns by default and exits 8 mid-task, which bullswarm
  could only report as a non-zero exit and retry from scratch on another pool.

- routing: an upstream auth failure reported inside a provider's event stream
  is now the `auth` failure kind with a quarantine hint, and it benches every
  pool that shares the same upstream credential. On 2026-09-11 the pooled Codex
  OAuth account behind `https://relay.example` was invalidated at 12:24 UTC and
  answered every request with
  `{"error":{"message":"Encountered invalidated oauth token for user, failing
  request","type":"authentication_error","code":"auth_unavailable"}}` (401) or
  `auth_unavailable: no auth available (providers=codex, model=gpt-5.6-luna; …)`
  (503); non-GPT models on the same host answered `No available channel for
  model <name> under group default`. `src/lib/watch.js` turned any stream
  `error` event into a bare `provider` verdict before the auth gate ran, so no
  pool was ever benched: a failed action's retry walked
  `opencode2:relay-3` → `opencode2:relay-2` → `opencode2` — three names for the
  one dead credential — and runs m4xiva and ytdsii ended `partial` with their
  integrate/verify actions blocked (failures at 12:24, 12:25, 12:52, 12:53,
  12:54; last good dispatch 11:22). Four upstream phrases now ship as
  `DEFAULT_AUTH_SIGNATURES` (`src/lib/auth-signatures.js`), matched only on a
  stream that already declared a failure and only on an error-shaped line or
  the raw JSON error event itself, so an agent that merely reads auth code is
  still never quarantined. Connectors may declare `upstreamGroup`;
  `src/lib/opencode-relay.js` sets `relay:<host>` on every expanded Relay pool,
  and an auth quarantine now spreads to that group on one shared 10-minute
  deadline in both dispatch paths. Claude account pools get no group — separate
  seats are separate credentials — and a `quota` quarantine never spreads,
  because a sibling's own window still has work in it.

- cli: `bullswarm update [--check] [--json]` upgrades the installation in
  place — the verb a teammate reached for and found missing (2026-09-11). It
  reads the latest version from the npm registry, tells the install shape
  from the running package's real path rather than from `which` or `npm root
  -g` (which can name a different Node install), and acts accordingly: a
  global install gets `npm install -g bullswarm@<latest> --prefix <its own
  prefix>`; a source checkout, including a global `npm link` into one, gets
  `git pull --ff-only` and is refused while it has local changes; anything
  else prints the manual command and exits 1. Success is verified by
  re-reading package.json on disk, never by npm's exit code, and a shell
  whose `bullswarm` resolves elsewhere is called out. `--check` compares
  without changing anything.
- routing: the reasoning level now reaches every model a Relay pool can run,
  not only `gpt-5.6-luna`. opencode forwards `--variant <level>` only when its
  config declares that variant for that exact model, and the config
  `src/lib/opencode-relay.js` injects declared the five levels for luna alone,
  so moving a tier onto `<id>/gpt-5.6-sol` (2026-09-12, when luna had no
  upstream channel left but sol did) would have sent a `--variant medium` that
  opencode silently dropped while `strategy rungs` kept reporting medium.
  Discovery now records each provider's model list from opencode.json and the
  variants are declared on all of them; a provider that lists none keeps the
  luna default.
- meters: a Relay pool's used% is read against its own declared plan total
  (`strategy set-subscription <pool> --included-usd <n>`) before the host-wide
  `RELAY_PLAN_USD` and the $50 default. The wallets differ — relay-4 is a $20
  newcomer plan — and one shared number would have shown a $10 spend on it as
  20% used.
- meters: a pool whose provider reports usage but no reset date can be paced
  from a reset the operator declares —
  `bullswarm strategy set-subscription <pool> --resets-at <iso|unknown>`.
  The Relay token API stopped returning `expires_at` for the `1` and `Moham`
  wallets on 2026-09-03 (the project-n log holds 28 dated snapshots between
  2026-08-31 and 2026-09-03, then only nulls), so `opencode2` and
  `opencode2:relay-3` printed `unmetered` at 73.8% and 10.7% of their $50
  wallets and ranked as neutral. With a declared reset the used% stays the
  provider's, elapsed% runs to the declared date, the date rolls forward one
  calendar month (or week) at a time once it passes, and `bullswarm pools`
  labels the row `[live declared-reset]`; `pools --json` and
  `strategy show` carry `resetSource` (`provider` | `declared`). A window
  the provider does date is never overridden. Doctrine M2 in
  `src/meters/framework.js` and the guide's rule 2 record the operator path.

## 0.28.8 — a README for visitors and a documentation site

- docs: README rewritten for external visitors landing on the GitHub page —
  pitch, why it exists, install, quick start, how routing picks a pool, and
  what a run gives back — with the detailed reference material moved to a
  GitHub Pages site under `docs/`: `guide/entry-points`, `guide/doctrine`,
  `guide/getting-started`, `guide/strategy`, `guide/workflows`,
  `guide/operations`, `guide/dashboard`, `guide/repository-operations`, and
  `guide/routing`. Terms a newcomer would trip on (pool, lane, kernel,
  envelope, rung) are defined on first use; the 5-hour gate is documented as
  clock-relative. The site needs the repository owner to enable Pages
  (Settings → Pages → deploy from branch `main`, folder `/docs`) before
  `https://cowcow02.github.io/bullswarm/` serves it; until then the same pages
  are readable directly under `docs/guide/` in the repository.

## 0.28.7 — pools about to reset spend their leftover first

- routing: quota that expires sooner is worth more. A pool whose pacing window
  resets within 24 hours (weekly) or 3 days (monthly) is now ranked on urgency
  — its effective surplus divided by the fraction of the window still to run —
  ahead of every pool whose window is not about to close, instead of on the
  surplus alone. At 2026-09-11 12:26 HKT the medium lane went to
  `claude-code:acme` (+22.9 points, 13h33m and 8.1% of its week left) over
  `grok` (+13.8 points, 2h02m and 1.2% left, urgency ~1150 against acme's
  ~283), and grok's points expired unspent two hours later; the owner had been
  pinning grok by hand for such runs. Three states for an expiring pool:
  `urgent` (surplus still to spend and a pacing forecast — the reading plus
  in-flight work plus this candidate, each clipped at the reset — below 95%,
  with 5 points of extra headroom demanded when no spend rate was measured),
  which outranks incumbency and a configured effort assignment but never a
  strict pin or the 5-hour rules; `draining` (forecast at/above 95%), ranked
  behind every normal pool so a window about to be emptied is not fed one more
  run; and `normal` (on or ahead of pace), ranked exactly as today. A pool with
  no parsable `paceResetsAt`, a reset already past, or any other window is
  never expiring soon and nothing about it changes. `bullswarm pools` ends an
  expiring pool's line with `resets in 2h02m EXPIRING-SOON urgency=1150`, and
  each routing candidate row carries `paceResetsInMinutes`, `expiringSoon`,
  `urgency`, `forecastPacingPct` and `urgencyState`.

## 0.28.6 — the 5-hour near-limit line reads the clock

- routing: the 5-hour near-limit line is now clock-relative. A pool is
  deprioritized only when its 5h forecast is at/above 75% AND ahead of the
  share of the 5h window that has already elapsed. On 2026-09-10 at 22:19Z a
  high-tier integrator skipped `claude-code:acme` (81% used, 23 minutes to the
  reset — 92.3% of the window elapsed, 88.1% projected) and
  `claude-code:initech` (75.3% projected, 85.7% elapsed) and went to the one
  account already ahead of its weekly pace, while acme still held 34% of its
  weekly quota unspent with 13% of the week left to spend it. Both pools now keep the lane:
  88.1% with 23 minutes left is a pool spending at the clock's pace, not a pool
  about to hit a wall. Pools with no `resets_at`, an unparsable one, or a reset
  already past keep the fixed 75% line, and the 90% burst gate is unchanged —
  it ignores the clock. The routing reason and the `candidates[]` rows say
  which case applied: `5h used 81% -> 88.1% projected, under the clock (92.3%
  elapsed)`, `skipped near 5h limit (projected): claude-code:acme 88.1% (20.0%
  elapsed)`, and a new `fiveHourElapsedPct` field. `bullswarm pools` shows the
  same clock: `5h=81% (92% elapsed)`.
- routing: 5-hour spend is clipped at the reset. Quota spent after the window
  rolls over lands in the next window, so the candidate's minutes and each
  in-flight record's remaining minutes are charged to the 5h forecast only up
  to `fiveHourResetsAt` — 10 minutes from a reset, a 40-minute task at 0.5
  points per minute adds 5 points to the forecast, not 20. The weekly/monthly
  pacing charge is deliberately not clipped: that spend counts against its
  window whichever side of the 5h reset it lands on.

## 0.28.5 — narrow-terminal detail panes use the whole screen

- tui: on a narrow terminal (under 100 columns, e.g. a phone over SSH) the
  agent detail, workflow technical details and planner overview panes wrapped
  their text to the width they would have beside the 34-column sidebar, so a
  60-column screen showed 22-character lines inside a 58-character panel. The
  text now wraps to the pane it occupies: full width when narrow, the right
  column otherwise. Regression test at 60 columns.

## 0.28.4 — the skill says how, the schema file says what

- skill: the method and the schema are now separate files. `skill/SKILL.md`
  (1,345 → 914 words) keeps only what the kernel cannot check: choosing the
  shape, decomposing into territories, dependencies as inputs rather than
  phases, the integrator, evidence, the effort rule (writers are `implement`;
  high belongs to `integration`, `architecture`, `adversarial-acceptance`;
  never `defaults.effort: high`), and an explicit validate → read `advisories`
  → adjust → launch sequence. The new `skill/references/program.md` holds the
  program format: fields, kinds, requirement-ID derivation, enforced rules and
  one example that validates with no advisories. `plan contract` is no longer a
  step in the default flow; operations.md documents it as the live fallback
  and the dispatched planner's brief. Reasoning depth, digest details and the
  watch flags live in operations.md only.

## 0.28.3 — connector upgrades learn new packaged profiles

- command-code: a profile entry for `deepseek/deepseek-v4.1-flash` that
  carries the model's own pricing from
  https://commandcode.ai/docs/resources/pricing-limits (2026-09-11): input
  $0.15, cache read $0.003, output $0.60 per million tokens off peak (the
  peak window is documented in the entry). Tier and rank stay exactly what the
  generic flash catch-all gives; this is not a recommendation, and none will
  be packaged without benchmark evidence. Note for operators: model discovery
  is only re-run by `bullswarm strategy refresh`, so a model a CLI added since
  the last refresh is rejected by `strategy set-rung` until you refresh.
- Connector upgrades now insert packaged `modelProfiles` entries that the
  installed connector lacks (keyed by `match` or `id`) at the position the
  packaged order implies: before the installed generic catch-all a specific
  entry was written to precede, never ahead of a profile the operator
  authored. Profiles the installed connector already holds are never touched.
  Before this, `modelProfiles` was copied only when the installed connector
  had none at all, so existing installations never learned new entries.

## 0.28.2 — terminal glyph fallback, issue watcher, health on a fresh home

- `bullswarm workflow` repainted flashing `?` characters on macOS
  Terminal.app. Cause is font coverage, not encoding: parsing the `cmap` of
  every monospace face Terminal.app offers shows **zero** glyphs in the
  Braille block `U+2800-U+28FF` — Andale Mono, Menlo, SF Mono, Monaco and
  Courier New are all 0/256 — and none of the five has `⧖` (`U+29D6`) or `⟡`
  (`U+27E1`). The dashboard's 10-frame Braille spinner advances every 400ms,
  so every repaint drew a question mark that flashed; the static `✓ ✗ ⊘ ◇ ↳
  ⚠ ● ○ ■ ♡ ◆ ↻ ↺ ▶ ⚙` icons beside it were the steady ones. Terminal.app
  does not substitute another face for these ranges.
- New `src/lib/glyphs.js` holds one table per mode and the detection order:
  `BULLSWARM_ASCII` forces ASCII, `BULLSWARM_UNICODE` forces Unicode and
  overrides detection, then a non-UTF-8 locale, `TERM=dumb`/`TERM=linux`, and
  `TERM_PROGRAM=Apple_Terminal` select ASCII. Every replacement is one column
  of printable ASCII, because panel width maths uses `String#length` and a
  wide substitute would shear the borders. Box drawing, `· › × … ≈ ≥ █` are in
  all five fonts and are left alone, so panels keep their borders.
- Wired through the three live-refreshing renderers only:
  `src/workflow/dashboard.js`, `src/workflow/watch-cli.js` and
  `src/strategy-dashboard.js`. One-shot `✓`/`✗` message prefixes in
  `src/workflow/cli.js`, `src/help.js`, `src/integrate.js`,
  `src/workflow/runs-cli.js`, `src/strategy-cli.js` and
  `src/lib/cli-flags.js` are untouched — they do not flash and are a separate
  change.
- `spinnerGlyph` now parks a non-finite frame counter on frame 0. The previous
  expression `SPINNER_FRAMES[Math.abs(Number(f) || 0) % SPINNER_FRAMES.length]`
  returned `undefined` for `Infinity`, so a repaint could have painted the
  string "undefined" into the frame.
- `tests/glyphs.test.js` covers the detection matrix (including that `''`,
  `'0'` and `'false'` do not switch tables, and that `LC_ALL` outranks
  `LANG`), asserts every Unicode entry has a one-column pure-ASCII twin that
  is never `?`, and renders both dashboards, `renderWatchSnapshot`,
  `renderWatchEvent` over 15 event shapes and `renderAnalysisProgress` at five
  spinner frames, asserting no substituted glyph survives in ASCII mode while
  the Braille spinner still appears in Unicode mode.
- `tests/strategy-cli.test.js`, `tests/workflow-dashboard.test.js` and
  `tests/workflow-watch.test.js` assert the Unicode presentation, so they now
  pin `BULLSWARM_UNICODE=1` and `delete process.env.BULLSWARM_ASCII`; without
  the pin the suite's own output depended on which terminal the developer ran
  it in, and without the delete an ambient `BULLSWARM_ASCII=1` — the very
  workaround the README hands an affected user — outranked the pin and broke
  22 tests.
- The four arrows `↑ ↓ ← →` are deliberately not substituted. They are only
  missing from Monaco, and they live in the frozen `DASHBOARD_KEYS` constant,
  which binds at import time — before any env pin could apply.
- `scripts/issue-watcher/` — a durable GitHub issue watcher for this
  repository, installed as a launchd agent
  (`node scripts/issue-watcher/install.mjs`). Idle costs ZERO model tokens:
  a pass is one `gh issue list` and nothing else. Only when an issue appears
  that is new since install does it delegate — one
  `bullswarm run --lane analyze` to triage (label + plain-words comment),
  and for a bug it judged fixable at confidence >= 0.7 one
  `bullswarm run --lane build` to fix, which the watcher then verifies
  itself (test suite green in its own clone, diff non-empty) before pushing
  `fix/issue-<n>` and opening a pull request. Both delegations run on the
  owner's subscriptions through normal bullswarm routing, never API tokens.
  Capped at 6 triages and 2 fix attempts per UTC day, one fix attempt per
  issue; guarded by a pass lock, a `paused` file, and a 3-attempt triage
  retry cap. Delegates get no GitHub credentials and issue text is quoted as
  untrusted data. It never merges, closes, or releases — a maintainer does.

## 0.28.1 — summary bytes on the wire, monthly pacing

- `workflow runs result <id> --summary` was budgeted by `fitResultSummary`
  against compact `JSON.stringify(summary)` (`RESULT_SUMMARY_BYTE_BUDGET =
  4096` in `src/workflow/v2-outcome.js`) but `jsonOut` printed
  `JSON.stringify(obj, null, 2)`, so the bytes on the wire exceeded the
  budget. `--summary` now prints compact single-line JSON
  (`JSON.stringify(obj)` in `src/workflow/runs-cli.js`); `--json` without
  `--summary` still pretty-prints the full envelope, and `--summary --json`
  stays identical to `--summary`. Measured on
  `tests/fixtures/real-result-ze5xz2.json` through the summariser / CLI:
  compact `--summary` is 3,786 bytes
  (`tests/workflow-result-summary.test.js` prints `result-summary size:
  full=57141 summary=3786`; same figure as
  `Buffer.byteLength(JSON.stringify(summarizeV2Result(fixture)))`); the
  full envelope as `--json` prints it is 60,709 bytes
  (`JSON.stringify(envelope, null, 2)` plus the trailing newline
  `console.log` adds — `tests/workflow-result-summary.test.js` prints
  `result-summary cli: prettyFull=60709`).

- Routing paced every pool by `windows.seven_day ?? windows.monthly`
  (`paceSnapshot` in `src/meters/framework.js`), so command-code — whose real
  budget is a monthly credit allocation — was paced by its weekly rate-limit
  window. Live meter, captured 2026-09-09T10:45:28Z and evaluated at
  2026-09-09T11:09:44.982Z: weekly `used 73.1% elapsed 91.8% surplus +18.7`
  against monthly `used 79.4% elapsed 75.3% surplus -4.1`, with 14.43 of 70
  credits left for the 7.66 days to the 2026-09-17T03:06:55Z reset. Routing
  therefore called it "the most-behind capable pool" and kept sending it work
  while its monthly budget was already 4.1 points overspent. Pacing is now per
  pool: `pacingWindowFor({connector, subscription})` resolves
  `state.strategy.subscriptions[pool].quotaWindow`, then
  `connector.subscription.quotaWindow`, normalised to `weekly` | `monthly` |
  `null` (any other label — including a pre-0.28.1 free-text one — is ignored
  for pacing and keeps the old weekly-first order). `paceSnapshot(snapshot,
  nowMs, {pacingWindow})` takes `monthly` → `windows.monthly ??
  windows.seven_day`, `weekly`/`null` → `windows.seven_day ??
  windows.monthly`, and returns `pacingWindow` naming the window actually
  used. `src/lib/config.js` `buildPools` resolves the choice once per pool
  (where the connector and the state both are) and re-paces `usedPct`,
  `elapsedPct`, `pace` and `paceResetsAt` off `reading.windows`, so cache,
  stale and live readings are paced identically; the pool view carries
  `pacingWindow`. The 5h gate is untouched: `command-code` still gates on 5h
  `25.2%`. Connectors already declared this — `command-code` and the relay
  pools `monthly`, `claude-code`/`codex`/`grok` `weekly`; nothing read it for
  pacing before.
- The spend model follows the pacing window. `WINDOW_KEYS` (framework.js)
  gains `monthly: {snapshot: 'monthly', history: 'monthly', windowMs: null}`,
  and `rateForWindow` (`src/lib/spend.js`) derives the bootstrap window start
  with `meta.windowMs ?? monthlyWindowMs(resetsAtMs)` — the calendar month
  ending at the provider's `resets_at` (M2), never an assumed 30 days.
  `attachSpend` now writes `pool.spend.monthly` and `pool.projectedMonthlyPct`
  next to the fiveHour/weekly fields, plus `pool.spend.pacing = {window,
  ratePerMinute, source, samples}` and `pool.projectedPacingPct` for the
  window that paces the pool (default `weekly`, so a pool that declares
  nothing keeps its old numbers). `inflightLoad` (`src/lib/route.js`) charges
  the in-flight penalty from `spend.pacing?.ratePerMinute ??
  spend.weekly?.ratePerMinute` with that rate's own source label, so the
  surplus and the penalty are measured in the same window; candidate rows gain
  `pacingWindow` and `projectedPacingPct` beside the unchanged
  `projectedWeeklyPct`.
- Operator control and display. `bullswarm strategy set-subscription <pool>
  --quota-window <weekly|monthly>` now selects the window that paces routing
  (help text in `src/help.js`) and validates it: anything else exits 2 with
  `--quota-window must be weekly or monthly (or unknown to clear)`, and
  `unknown` clears the override back to the connector's declaration. Labels
  already stored are ignored for pacing, never rejected on read. `bullswarm
  pools` names the window in the meter column — `cmd-fixture    cost=5
  lanes=chore monthly used 79.4% elapsed 75.3% [cache] surplus=-4.1
  inflight=0 5h=25.2% ready` — and `pools --json` entries carry
  `pacingWindow`. `strategy refresh`/`show` print the window on each
  subscription line (`command-code: GOAT · ... · monthly 79.4% used · surplus
  -4.1`) and carry `pacingWindow` next to the free-text `quotaWindow` label in
  `--json`; `strategy inventory --json` carries it per provider.
- Tests: 738 -> 750, 0 failures. The new behaviour is covered in
  `tests/meters.test.js` (the live command-code snapshot as a fixture, the
  helper's precedence, `buildPools` pacing), `tests/spend.test.js` (monthly
  bootstrap window start, `spend.pacing`/`projectedPacingPct`),
  `tests/route.test.js` (the penalty on the pacing window; weekly-only pools
  unchanged), `tests/strategy-cli.test.js` (`--quota-window` validation) and
  `tests/assignments.test.js` (the `pools` meter column and `--json`
  `pacingWindow`).

## 0.28.0 — context diet

- `workflow runs result <id> --summary` prints a compact status-loop
  envelope, `schemaVersion: "bullswarm.workflow.result-summary.v1"`. It
  carries `runId`, `shortId`, `status`, `verified`, `executionMode`,
  `reason`, `finishedAt`, the goal's first line trimmed to 120 characters
  plus `goalBytes`, each requirement as `{ id, status, mandatory,
  evidenceCount, why }` (`why` is the latest evidence's first line trimmed
  to 200 characters), each action as `{ id, kind, lane, effort, status,
  pool, model, reasoning, wallSec, outFile, bytes }`, `concerns: { count,
  first }` (up to three one-liners), the `usage` block, and `next: { full:
  "bullswarm workflow runs result <id> --json", outputs: [<outFile paths>]
  }`. `--summary` implies JSON with or without `--json`; it is not
  TTY-dependent. The full `bullswarm.workflow.result.v2` envelope is
  unchanged and stays the default. Read the full envelope on a failed or
  partial run, or before judging evidence. Flag, help, and example:
  `src/lib/cli-flags.js`, `src/help.js` (`Usage: bullswarm workflow runs
  result <shortId|runId> [--json] [--summary]`; `--summary` "print the
  compact JSON status-loop envelope; implies --json"). A terminal `workflow
  watch` prints `next: bullswarm workflow runs result <shortId> --json
  --summary`.

- Byte accounting on every action attempt. `state.attempts[].bytes` is
  `{ taskFile, authorPrompt, kernel, dependencyInputs, output }` — the task
  file the kernel wrote, the action's own prompt text as authored, the
  remainder after subtracting that prompt and any embedded requirement
  text, the sum of the dependency output files the task points at (0 when
  there are none; `digestOf` drill-down paths are pointers, not inputs),
  and the durable out file on completion. The result envelope copies the
  last attempt's `bytes` onto `actions[]` and totals `usage.bytes: {
  taskFiles, dependencyInputs, outputs }`. `workflow runs show` appends
  `in <taskFile>/<dependencyInputs> out <output>` per attempt (the unit
  fixture prints `in 3.1K/60.8K out 14.8K`); missing values stay blank /
  null, never guessed. These are UTF-8 byte counts, never tokens.

- `kind: "digest"` (analyze/low) is an extractive condensation of its
  dependencies' outputs so an expensive consumer reads one artifact
  instead of many raw out-files. The kernel writes the whole task: quote
  verbatim (never paraphrase or judge) each source's delivered items,
  validation numbers, commands and their output, unfinished work, and
  every shared-file or integrator request; one section per source headed
  by its absolute output path; no verdicts, no recommendations, no new
  claims; target at most a quarter of the input bytes or 8 KB, whichever
  is larger. The author's prompt is focus guidance only. Validation
  (exit 2 with the reason at `workflow plan validate` and `workflow goal
  --program`): a digest must depend on at least one action, must have
  empty `evidenceFor`, owns no files, needs no `affects`. No evidence
  action may list a digest in `dependsOn` — evidence reads the real
  artifacts. Consumers that depend on a digest receive, in their
  dependency artifacts, the digest entry plus `digestOf: [{ actionId,
  outputFile }]` for each digested source. Use one when three or more
  writers feed a single integrator, or when a consumer's dependency
  outputs would exceed roughly 20 KB; never for evidence.

- The planning contract states the kind. `workflow plan contract --json`
  (`Usage: bullswarm workflow plan contract "<goal>" [--cwd <dir>]
  [--json]`) returns 16 rules; `rules[5]` lists `digest=analyze/low` in
  the kind table and `rules[6]` is the extractive digest rule (when to
  insert one, `digestOf`, empty `evidenceFor` / `ownedFiles`, evidence
  must not depend on a digest).

- The packaged skill's status loop (`skill/SKILL.md`,
  `skill/references/operations.md`) now recommends `bullswarm workflow
  runs result <shortId> --json --summary`. Read the full envelope with
  `--json` alone when the run is failed or partial, or before judging
  evidence.

- Measured numbers, each with its command. On the real 0.27.1 build run
  `ze5xz2` (files under `.diet-inputs/`): `workflow runs result ze5xz2
  --json` is 60,709 bytes on disk (`wc -c .diet-inputs/real-result-ze5xz2.json`;
  the same file is `tests/fixtures/real-result-ze5xz2.json`). The 0.28.0
  goal recorded that envelope's `requirements` as 39,231 bytes and `goal`
  as 11,009 bytes. Re-measuring the same file: `Buffer.byteLength(goal)` =
  10,996 (the summary's `goalBytes`) and `JSON.stringify(requirements)` =
  39,288; compact `JSON.stringify` of the parsed envelope is 57,141.
  `summarizeV2Result` of that fixture is 3,786 bytes —
  `tests/workflow-result-summary.test.js` prints `result-summary size:
  full=57141 summary=3786` (numbers re-measured in 0.28.1). The 0.28.0
  goal recorded the integrator's inputs as 60,790 bytes; `wc -c` of the
  seven dependency out-files under `.diet-inputs/` sums to 46,022
  (out-surface 18,659, out-routing-cleanup
  10,202, out-state-bugs 7,052, out-docs 6,831, out-dead-kernel 1,377,
  out-verify-gate 974, out-dead-code 927) and the integrator task file is
  14,768 (`wc -c .diet-inputs/task-integrate-attempt-1.md`), which
  together are 60,790.

- Fixture measurement, the same goal run twice under a temporary home
  (`tests/workflow-context-diet-measurement.test.js`, which prints both
  lines below). Three writers each padded to a few KB feed one integrator
  directly, then the same three feed a `kind: "digest"` that feeds the
  integrator: the integrator's `bytes.dependencyInputs` falls from
  **12,477 bytes to 63 bytes** (`context diet: integrator dependencyInputs
  without digest=12477 with digest=63`). The 63 is a floor, not a
  condensation ratio — the deterministic fixture worker answers with a
  fixed stub instead of really condensing. The ceiling is the byte target
  the kernel writes into that digest's own task, **8,192 bytes** for this
  input, and the test asserts the saving holds at that ceiling too
  (8,192 < 12,477). The same run's envelopes print as `context diet: run B
  envelope full=<n> summary=<n>` (the full envelope embeds the temporary
  home's absolute paths, so its size varies a few bytes between runs; the
  summary carries one `next.runDir` string plus basenames, so it does not);
  the deterministic envelope comparison to quote is the real-run fixture
  above (57,141 full vs the measured summary).

- `workflow capabilities` now reports the closed kind list at
  `engines.autonomousV2.actionKinds`, cloned from the validator's
  `KIND_DEFAULTS` rather than hand-listed, so `digest` and every future
  kind are discoverable by a probing agent
  (`src/workflow/cli.js`). The planning contract's
  `program.actionFields.kind` description is derived from the same table
  (`src/workflow/v2-planner.js`).

- `TIER_LANES` (`src/lib/strategy.js`) excludes kernel-owned kinds from the
  effort-tier count, so the map stays `{ high: analyze, medium: build,
  low: chore }`. A digest is a mechanism the kernel writes, not a nature of
  work that should define which lane a tier routes to; counting it would
  have flipped low from `chore` to `analyze` on the strength of an action
  no planner has to reason about. No shipped connector's routing changes
  either way — all six declare all three lanes.

- The three Relay-backed OpenCode pools can now run gpt-5.6-luna at a
  chosen reasoning level. `connectors/opencode2.json` declares
  `reasoning: { flag: "--variant", levels: [low, medium, high, xhigh,
  max], defaults: { high: high, medium: medium, low: low } }` — the same
  five levels as `connectors/command-code.json`, which fronts the same
  backend — so rungs for these pools stop printing `— (unsupported)`.
  opencode only forwards a `--variant` its config declares for that
  model, so the flag alone would be silently dropped;
  `expandOpenCodeRelayConnectors` (`src/lib/opencode-relay.js`) therefore
  sets `env.OPENCODE_CONFIG_CONTENT` on the base pool and on every clone
  to the variants for that pool's OWN provider id, via the new pure
  helper `relayVariantsConfig(providerId, model = RELAY_OPENCODE_MODEL)`:
  `{"provider":{"relay-2":{"models":{"gpt-5.6-luna":{"variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"},"xhigh":{"reasoningEffort":"xhigh"},"max":{"reasoningEffort":"max"}}}}}}}`.
  opencode merges that JSON string over the config file, so the API key
  and everything else in `~/.config/opencode/opencode.json` stays in
  force. An `OPENCODE_CONFIG_CONTENT` the operator set by hand in the
  installed connector is never overwritten, on the base pool or on the
  clones. A medium/max dispatch on `opencode2:relay-2` composes
  `opencode run --auto --model relay-2/gpt-5.6-luna <taskFile> --variant
  max --format json`; a level already pinned in the template is replaced,
  not duplicated. Per pool:
  `bullswarm strategy set-rung opencode2 medium --model relay/gpt-5.6-luna --reasoning max`,
  `bullswarm strategy set-rung opencode2:relay-2 medium --model relay-2/gpt-5.6-luna --reasoning max`,
  `bullswarm strategy set-rung opencode2:relay-3 medium --model relay-3/gpt-5.6-luna --reasoning max`.
  Existing installations pick the block up through
  `upgradeConnectorMetadata` (`src/setup.js`), which backfills a missing
  `reasoning` block and leaves a customised one alone. Non-Relay opencode
  installations get no injected variants, so `--variant` is a no-op there
  rather than an error — recorded in the connector's
  `$comment-reasoning`.

- Tests: 713 -> 738, 0 failures
  (`env -u CLAUDE_CONFIG_DIR -u FORCE_COLOR -u NO_COLOR npm test`). Four
  new files carry the new behaviour: `tests/workflow-bytes.test.js`,
  `tests/workflow-digest.test.js`,
  `tests/workflow-result-summary.test.js` (with the
  `tests/fixtures/real-result-ze5xz2.json` envelope it measures) and
  `tests/workflow-context-diet-measurement.test.js`.

## 0.27.1 — audit cleanup

- Deleted the remaining dead symbols the 2026-09-09 audit listed as Tier A:
  `recordAgentAction` and `classifyAgentProgress`, `aggregateUsage`,
  `parseEvidenceOutput`, `fiveHourTier`, `REASONING_DEFAULT_TIERS`, the twelve
  alias re-exports around `runAutonomousV2` /
  `assertV2ResumeCompatible` / `validateEvidenceEnvelope`, and
  `integrationBlock`. `'workflow-v1'` is no longer an assignment source.
  `currentUsedPct` no longer reads a `weeklyUsedPct` field no producer writes,
  and the identical `--json` ternary in `strategy-cli` collapsed to one
  `JSON.stringify`. `fixtures/openrouter/` stays; a new
  `tests/refresh-openrouter-benchmarks.test.js` runs the refresh script against
  those fixtures instead of deleting them.

- `state.json` is no longer last-writer-wins (D5). EVERY state writer goes
  through one locked read-modify-write — take `state.lock`, reload FRESH,
  mutate, atomically replace the file, release. That is `run`, `pools`,
  `health` and the fixture migration plus the twenty-two remaining
  load-mutate-save sites: fifteen in `strategy-cli` (set-rung, set-model,
  reset-tier, set/reset-reasoning, configure, apply, auto off, assign,
  clear-assignment, exclude/include-model, set-subscription and the persisted
  refresh report), three in the strategy TUI, and four in `setup`
  (`setup --yes`, both writing steps of the wizard, and the reasoning step).
  `grep -n 'saveState(' src/` now finds only `src/lib/state.js`, which defines
  it and calls it once, inside `updateState`. Waiters retry for 10 s and a lock
  older than 30 s is taken over so a killed process cannot bench the file
  forever. `run --dry-run` no longer refreshes strategy or hits the network
  (D3). The fixture migration no longer force-disables a pool the operator
  explicitly enabled (D1). Disabled pools are no longer polled (D6). When every
  lane-capable pool was dropped by an empty tier allow-list, the routing reason
  now says so instead of blaming missing capabilities (D7). `pools`, `health`
  and `run --dry-run` leave `state.json` byte-for-byte alone when they have
  nothing to change. `src/workflow/fsjson.js` — the re-export shim that carried
  the workflow importers through the move of the atomic writer into
  `src/lib/fsjson.js` — is deleted; both layers import `src/lib/fsjson.js`
  directly.

- The content gate no longer treats an error-shaped JSON object as an answer,
  and long outputs are scanned at both the head and the tail for failure
  patterns.

- An unrecognized `--flag` is a usage error on every command: Bullswarm prints
  `unknown flag --name` plus that command's synopsis and exits 2, before
  self-initializing, routing, or spawning anything. `--lane` is required on
  `run` (omitting it, or passing anything else, exits 2). `--limit` on
  `workflow runs` must be a positive integer. `health --json` now selects the
  machine-readable report; the default is a human summary of the same facts.
  Help for `run --no-caller`, the always-JSON verbs, and the plan-contract /
  plan-validate worker flags matches what the parsers actually accept.

- A dead kernel is visible: `watch`, `runs show`, `runs result --json`, and the
  TUI surface the last 20 lines of `stderr.log` instead of a silent stall.

- Four small refactors from the audit's C1–C4 list: `TIER_LANES` is derived
  from the 0.26 kind/effort tables so the strategy preview cannot disagree with
  the validator; `clearTierAssignment` is the one writer of a cleared tier pin;
  `finiteOrNull` is the one numeric coercion (blank/null prices and scores stay
  unmeasured instead of becoming 0); quota signatures live in one table.

- The OpenRouter datapack no longer pretends to have a bundled last-resort
  file. Loaders try `~/.bullswarm/cache/` then the rolling GitHub Release; a
  cache miss with no network yields an empty catalog. Epoch still ships
  `data/epoch-benchmarks.json`.

- Documentation made true: README no longer lists `runs cleanup`; bare
  `bullswarm` is a TTY wizard and non-TTY callers self-initialize; the
  OpenRouter/Epoch datapack fallback is described as it actually works; the
  duplicated planning-targets paragraph appears once; `--name` is an exact
  goal/name filter; `--classic` is V2-only and legacy watch exits 2;
  `workflow-v1` is gone from the skill; `workflow goal` is no longer described
  as an LLM-at-every-checkpoint loop; `delegate` is marked historical in the
  2026-09-06 design note; GOAL.md and the ten dated `docs/` files that needed
  a banner carry one.

- Tests: 661 -> 713, 0 failures. Eight new files carry the new behaviour:
  `unknown-flags` (11 — one bogus flag per parser, the two typed inputs, and a
  drift guard that re-extracts every documented command form), `cli-run` (6 —
  the D3/D1/D7 CLI contracts), `config` (5 — D6), `num` (4 — strict
  `finiteOrNull`), `workflow-dead-kernel` (4), `state-race` (1 — an operator
  write during a live run), `state-lock-sites` (3 — two real `strategy`
  processes racing one home, four issued at once, and a `configure` document
  that throws mid-mutation, writing nothing and freeing the lock) and
  `refresh-openrouter-benchmarks` (1 — the refresh script against
  `fixtures/openrouter/`). Existing files lost the
  cases that only covered deleted symbols (`agent-events` 19 -> 13, and the
  `fiveHourTier` case in `route`, which kept its
  `FIVE_HOUR_NEAR_LIMIT_PCT === 75` assertion) and gained coverage for the
  locked state writers, the fixture-migration rule, and the content gate.

## 0.27.0 — one workflow engine

- Fixed: a worker that floods its stdout could kill the kernel. Every chunk of a
  worker's stdout and stderr was appended to one string; a command-code worker
  whose transcript outgrew Node's maximum string length threw
  `RangeError: Invalid string length` inside the stream handler, the kernel died
  as an uncaught exception, and every worker it supervised died with it (seen
  twice on the same action in one day; the trace is in
  `~/.bullswarm/goals/<runId>/stderr.log`). Streams are now captured through a
  bounded buffer that keeps the first and last 16 MiB of each stream, counts what
  it dropped (`captureTruncated` on the attempt observation), and any exception
  raised while reading a worker now fails that attempt instead of the kernel.
  Fatal-signature matching already looked only at the last 4,000 characters, so
  quota and auth detection are unchanged.

- There is now one workflow engine. The authored-graph verbs `workflow run`,
  `validate`, `list`, `draft`, `inspect` and `approval` are gone — each falls to
  the workflow-level unknown-verb message, exits 2 and spawns nothing — and with
  them the eleven V1 modules they drove: `runtime.js` (1,902 lines),
  `runner.js` (1,304), `draft-cli.js` (434), `validate.js` (366),
  `decision.js` (357), `tui.js` (297), `draft.js` (268), `result.js` (239),
  `template.js` (146), `schema.js` (81) and `semaphore.js` (56). The V1 panel
  model, timeline and orchestrator-detail twins came out of `dashboard.js`
  (−965), the V1 branches out of `cli.js` (−291), `runs-cli.js` (−141),
  `short-id.js` (−127) and `watch-cli.js` (−132). `src/workflow/*.js` goes from
  16,941 lines to 10,257. Also deleted: the five saved definitions
  `workflows/adaptive-code-review.json`, `agent-model-comparison.json`,
  `connector-audit.json`, `smoke-two-step.json` and `verify-and-cap.json`
  (257 lines) together with the `workflows/` entry in package.json `files`;
  `scripts/sanity-multi-claude.mjs` (131), which only exercised `runWorkflow`;
  and two more tools that could only reach deleted modules —
  `bin/check-output-schema.js` (30, the V1 `outputSchema` worker preflight) and
  `scripts/planner-contract-probe.mjs` (175, a probe for the V1 `decide`
  planner). `workflow capabilities` now reports `engines.authoredGraphs` as
  `{ retired: '0.27.0', command: null }` instead of advertising a verb that
  exits 2. `bullswarm workflow --help` describes one engine.

- `newRunId` moved from `runner.js` into `src/workflow/short-id.js`, same
  behaviour, exported; `v2-runtime.js` imports it from there.

- Removed the last V1 remnants that no gate caught because they named no
  deleted symbol: the dead authored-graph planner prompt in
  `src/workflow/goal.js` (`AUTONOMOUS_ORCHESTRATOR_PROMPT`,
  `PLANNER_RULES_SECTION`, `PLANNER_EXAMPLES_SECTION` — 36 lines whose only
  consumer was the deleted `runtime.js`, and which still taught `type`,
  `stepTemplate`, `itemsFrom`, `outputSchema`, `covers` and `completion.when`
  to a planner the V2 validator would reject), and the permanently-zero
  `fanout: { total, ok, failed }` counter that `dashboard.js` still put on every
  row and rendered behind an unreachable branch. `outputSchema`, `itemsFrom` and
  `stepTemplate` now appear nowhere in `src/`. The `skill/references/operations.md`
  "Adversarial verification" section described the removed `{ok, concerns,
  summary}` verify verdict; it now documents the `bullswarm.workflow.evidence.v2`
  envelope the kernel actually enforces. `AGENTS.md` doctrine item 5 pointed at
  the deleted `runtime.js` and now points at `v2-dispatch.js`.

- Historical authored-graph runs stay readable, read-only, and nothing tries to
  drive them. A run directory whose `state.json` lacks
  `schemaVersion: 'bullswarm.workflow.state.v2'` is a legacy run: `workflow runs`
  (with `--all` and `--json`) lists it as one row — short id, run id, name or
  goal, status, age — marked `legacy`, reading only those five fields and never
  throwing on a missing one, and the workflow home lists the same row. Every
  driving command — `runs show`, `runs result`, `watch`, `cancel`, `resume`,
  `steer`, `action show`, `tui <runId>` — prints exactly one line, `legacy
  authored-graph run <shortId>: its executor was removed in 0.27.0; files remain
  under <dir>`, and exits 2 before touching anything — including on the older
  directories that hold only a `workflow.json` and never had a `state.json` at
  all; the workflow home shows
  that same line in its detail pane. `events <runId>` still replays the durable
  JSONL and `runs delete <id> --yes` still removes the directory. Historical
  directories are never modified. The stale-owner reconciliation that used to
  run before every dispatch is gone with the V1 liveness model it served.

- Tests: 818 -> 661. Six V1-only files were deleted
  (`workflow-adaptive`, `workflow-gaps`, `workflow-draft`, `workflow-schema`,
  `workflow-validate`, `workflow-run` — 151 tests); `workflow-runs`,
  `workflow-watch`, `assignments`, `workflow-interruption`, `workflow-steering`
  and `workflow-goal` were rewritten onto the V2 kernel keeping every assertion
  about shared behaviour; `workflow-dashboard` went from 48 cases to 35 — 21
  V1-only cases removed and 2 added with the rewrite, then 6 re-added against V2
  fixtures for the rendering behaviours the removal had dropped (blocked-action
  naming, one segment header per phase or dependency level, the mid-segment
  continuation header, parallel levels grouped in declared order, the narrow
  layout, and auto-follow); and a new `workflow-legacy-runs` (11 tests) proves
  the legacy contract against a synthetic legacy `state.json`.
  `tests/manual-dynamic-real.mjs` (330 lines), a
  manual real-provider matrix for authored `run`/`decide` graphs, went with the
  executor; it was never part of the suite count. No test dispatches a real
  provider.

## 0.26.0 — two entry points, kinds and rungs

- There are now exactly two ways to start work, and `bullswarm delegate` is
  gone. `delegate` existed to decide, on the caller's behalf, whether a request
  needed one agent or a workflow — with `--mode auto` it spent a real
  analyze-lane dispatch on a deterministic-then-LLM classifier before doing any
  of the actual work. The calling agent already knows the shape of its own
  request, so that round trip bought latency and quota, not accuracy. `bullswarm
  run` is the single-agent entry point and `bullswarm workflow goal` is the
  workflow entry point; `bullswarm --help` names those two, in that order, and
  `bullswarm delegate` now exits 2 with the standard unknown-verb message and
  dispatches nothing. The packaged skill and the awareness block registered into
  Codex, Claude, and Grok say the same thing in six lines: decide the shape
  yourself, there is no preview step.

- `bullswarm run --lane analyze` now defaults to `medium` effort instead of
  `high`. The V2 validator has always defaulted an analyze action to medium, so
  the same lane meant a different tier depending on which entry point you used.
  `run` and the validator now read one exported `DEFAULT_EFFORT_BY_LANE` table,
  and `run --help` states the corrected default.

- Program actions can now say what they *are* instead of restating how to route
  them. The optional `kind` field takes one of seven values — `mechanical`,
  `io-read`, `check`, `implement`, `integration`, `architecture`,
  `adversarial-acceptance` — and derives `lane` and `effort` from a table
  exported alongside the existing per-lane default. Resolution is per field: an
  explicit action field wins, then the kind table, then a new optional
  program-level `defaults` object (`effort` and `reasoning` only), then the lane
  default. A kind outside the closed list is a validation error with the allowed
  values named, because it is a typo in the program rather than a runtime
  condition. Programs that use neither `kind` nor `defaults` and state
  `lane` and `effort` on every action normalise byte-identically to before;
  `effort` itself is now optional and falls back to the per-lane default
  where it used to be rejected as missing.

- Two non-blocking advisories, never rejections. `all-writers-high` fires when
  three or more build/chore actions run and none is below high effort;
  `docs-at-high` fires when a build/chore action owns only `*.md` files at high
  effort. `workflow plan validate --json` carries them as `advisories` and the
  human output prints `advisory:` lines; `workflow goal --program` prints the
  same lines at launch. Neither changes acceptance or an exit code. The kernel
  records them on the run, and `workflow runs show` lists them.

- `workflow runs result`, `runs show`, and `action show` print `kind` next to
  lane and effort when an action has one. `workflow action show` now understands
  autonomous V2 runs at all — it previously read only the V1 action ledger and
  failed on every V2 run.

- **Rungs: one pool's model plus its reasoning level, for one effort tier, read
  and written as one thing.** `bullswarm strategy rungs [--json] [--pool <name>]`
  prints one row per enabled pool and configured tier with the effective model
  and its source, the effective reasoning level and the layer that chose it, the
  dated Epoch benchmark evidence for that model *at that level* (`blended`, cost
  per task, tokens per task), and the local record from the decision log for that
  pool and tier (dispatches, median wall minutes, ok share). Absent evidence
  prints `no evidence` and an unmeasured tier prints `no dispatches`; neither is
  ever estimated. `strategy inventory --json` gained the same rows under `rungs`.

- `bullswarm strategy set-rung <pool> <tier> --model <model> [--reasoning <level>]
  [--force]` writes both halves of a rung in one atomic state save, so the model
  and the thinking depth can never land separately. A rung is singular per pool
  and tier: the tier moves off whichever model held it, and that model keeps its
  other tiers. A level the connector cannot express is clamped to the strongest
  it accepts and the clamp is printed. An unknown pool or tier exits 2; a model
  absent from the pool's cached discovery exits 2 and lists the known models
  unless `--force` is given. Neither `rungs` nor `set-rung` ever spawns model
  discovery. No state migration: rungs are a projection of `strategy.modelTiers`
  and `strategy.reasoning`, and `~/.bullswarm/state.json` gained no keys.

- The setup wizard's tier step now shows each suggested rung with its benchmark
  evidence line and asks one reasoning question per configured tier. **Behavior
  change:** Enter keeps that connector's own per-tier default and writes nothing,
  where the previous question stored a suggested level (`xhigh`/`high`/`medium`)
  on a blank answer. Connector defaults remain the final fallback, so a pool with
  no configured rung behaves exactly as before. Non-TTY and `--yes` paths are
  unchanged.

- A dated evidence datapack per model *and reasoning level*, from Epoch AI.
  `data/epoch-benchmarks.json` (schema `bullswarm.epoch.benchmarks.v1`) is built
  by the new `scripts/refresh-epoch-benchmarks.mjs` from Epoch's cursorbench,
  deepswe, arc-agi-2, and critpt exports, and `src/lib/epoch-benchmarks.js`
  reads it with the same cache → bundled → URL fallback as the OpenRouter pack.
  `rungEvidence()` returns the mean of whichever of those four scores exist for a
  (model, level) pair as `blended`, with cost and tokens per task from
  cursorbench; `normalizeModelId()` is how connector model ids match the export.
  The data is used under CC BY 4.0 — Epoch AI, 'AI Benchmarking Hub'. Published
  online at epoch.ai. Retrieved from https://epoch.ai/benchmarks.

- The daily refresh job is renamed `.github/workflows/refresh-benchmarks.yml` and
  now refreshes both assets on the rolling `benchmark-data-latest` release: it
  downloads and unzips Epoch's public export, runs the script, runs the new
  tests, and uploads `epoch-benchmarks.json` next to `openrouter-benchmarks.json`.
  The ambiguous `npm run refresh:benchmarks` script is split into
  `refresh:openrouter` and `refresh:epoch`, since only one of the two now
  refreshes "the benchmarks".

- The OpenRouter builder is unchanged, and that is a finding rather than an
  omission: the Artificial Analysis records in the 2026-09-08 capture carry only
  `agentic_index`, `coding_index`, and `intelligence_index` per model, with no
  reasoning-effort marker on any of the `reasoning_effort`, `effort`, `variant`,
  `reasoning`, or `reasoning_level` fields checked, so there is no per-effort row
  to keep. `data/README.md` records the field names inspected.

## 0.25.5 — forecast-aware routing

- Bullswarm now knows what it is already running. Every dispatch registers the
  work it starts in a small ledger on disk (`~/.bullswarm/assignments/`, one
  atomically written file per assignment), and every process reads it: a
  `bullswarm run` in one terminal, a V1 runtime and four concurrent V2 kernel
  actions all see each other's agents instead of each assuming the pool is
  idle. Records whose process is gone, or that are older than 12 hours, are
  pruned on read, so a crash cannot leave phantom load behind. `bullswarm
  assignments` lists what is in flight right now — pool, run, action, how long
  it has been going and how much longer it is expected to take — and
  `bullswarm pools` carries the same count as `inflight=<n>`.

- A spend model turns those records into percentage points. It measures how
  fast a pool actually burns its 5-hour and weekly windows by pairing meter
  readings with the worker-minutes dispatched between them, and how long an
  assignment on a given lane and effort tier usually runs by taking the median
  of real attempts from the decision log. Every number carries its basis —
  `history` (measured), `bootstrap` (one window's usage so far), or the
  documented `default` table — and the sample count behind it. A pool nobody
  has measured reports `null`, never a plausible-looking guess.

- Routing now decides on the forecast instead of on the last reading. Each
  pool's projection (reading + what its in-flight agents will still spend) gets
  the expected consumption of the assignment being routed added on top, and the
  existing thresholds apply to that number: a pool projected at or above 75% of
  its 5-hour window drops to the near-limit tier while its reading is still
  below the line, and one projected at or above 90% is dropped from selection
  as forecast-gated. Nothing is gated on an unknown forecast, and if every
  capable pool is gated, the least loaded of them is still picked — with the
  reason saying exactly that — rather than the action being stranded.

- Parallel work now spreads instead of stacking. Within a tier, a pool's pace
  surplus is reduced by the weekly quota its in-flight agents and this
  assignment are expected to spend, and by at least a flat 3 surplus points
  per in-flight agent (`DEFAULT_INFLIGHT_PENALTY_PCT`, `config.inflightPenaltyPct`
  in state.json, `0` disables it). The floor matters: at measured weekly rates
  a six-minute agent projects to under one point, which would leave a burst on
  one pool. The charge is labeled `penalty` when the floor set it and by its
  measured basis otherwise. Load also beats incumbency: an incumbent carrying
  more in-flight agents than a challenger keeps neither its margin nor its cost
  guard. Four actions launched within the same second land on
  four different providers rather than all on the single most-behind one, and
  the V2 kernel re-reads the ledger before every pick rather than only on its
  throttled meter refresh, so actions launched seconds apart still see each
  other.

- Everything that observes routing shows the new numbers. `bullswarm
  assignments [--json]` is a new command listing the live ledger; `bullswarm
  pools` gained an `inflight=<n>` column and prints its 5-hour cell as
  `5h=<reading>%-><projected>%` when in-flight work is expected to move it,
  with `spend`, `projectedFiveHourPct` and `projectedWeeklyPct` in `--json`;
  `bullswarm run --dry-run` prints the forecast the pick was made on and, being
  a preview, still registers nothing and writes no decision log; and the
  strategy control center shows each provider's in-flight count next to its
  usage. Live meter readings are now retained as a capped per-pool series at
  `~/.bullswarm/meters/history/<pool>.jsonl`, because the snapshot cache keeps
  only the newest reading and a rate needs two.

- A rate is only reported once the dispatch behind it is real: at least five
  worker-minutes must be attributable to a window before its utilization
  counts as percentage-points-per-minute. Without that floor a pool at 26% of
  its 5-hour window with one six-second-old agent measures as 260% per minute
  and forecasts every provider past the burst line, which is the failure this
  model exists to prevent rather than cause.

- All of it is visible after the fact. The routing reason names the in-flight
  counts and projections that moved the pick (`5h used 30% -> 41% projected, 2
  in flight`, `skipped near 5h limit (projected): acme 76%`, `forecast-gated
  at/above 90%: …`, `preferred over busier: …`), every candidate row carries
  `pace`, `effectiveSurplus`, `inflight`, `projectedFiveHourPct`,
  `forecastFiveHourPct`, `projectedWeeklyPct`, `ratePerMinute`,
  `estimateSource` and `forecastGated`, and the decision log records the
  forecast the pick was made on. Pools that carry no ledger or spend fields
  route exactly as they did before.

## 0.25.4 — reasoning levels

- A connector now declares how its own CLI expresses a thinking level, and
  every dispatch resolves exactly one level per attempt. The block is
  `reasoning: { flag | args, levels, defaults, skipModels? }` — `flag` for a
  CLI that takes `--effort <level>`, `args` for one whose control is a config
  override (`-c model_reasoning_effort={level}`). The packaged `claude-code`,
  `codex`, `grok`, and `command-code` templates carry the block read from
  their installed CLIs or an official source (Claude Code and Command Code from
  `--help`, Codex from its config reference, Grok from the binary's own
  validation message); Command Code's model-dependent set stays marked
  UNVERIFIED rather than invented. One shared resolver applies the precedence
  chain — the action's own `reasoning` field, the run-wide override, the
  configured `strategy.reasoning` level for that pool and tier, the same for
  the tier globally, then the connector's default for the effort tier — so
  the first layer that sets a level wins, not the strongest. The level is
  appended to the spawned command exactly as `--model` is appended today;
  nothing is appended for a connector with no block, for the literal level
  `default`, or for a model the connector marks under `skipModels`. A level
  the connector does not accept is clamped to the nearest one it does, never
  dropped and never invented. `{ requested, applied, source, clamped }` is
  recorded on every attempt, in the decision log, in `bullswarm run --json`,
  in the V2 result envelope, and in the new `bullswarm run --dry-run` command
  preview — which builds its argv through the same builder that spawns, so
  preview and dispatch cannot drift.

- `bullswarm setup` asks one reasoning level per effort tier (suggesting
  high=xhigh, medium=high, low=medium, with `default` always offered to leave
  a worker CLI's own setting untouched) and stores the answers under
  `state.strategy.reasoning`. Agents configure the same thing without a
  terminal: `bullswarm strategy set-reasoning --tier <high|medium|low> --level
  <low|medium|high|xhigh|max|default> [--pool <name>] --yes`, `bullswarm
  strategy reset-reasoning [--tier ..] [--pool ..] --yes`, and a `reasoning`
  section in `strategy configure --file <json> --yes` whose invalidity rejects
  the whole document. `bullswarm strategy inventory --json` reports the
  configured levels and, through the resolver dispatch itself uses, the
  effective level and its source for every pool and tier. Installed home
  connectors receive the packaged `reasoning` block additively on upgrade, and
  a block the user has customized is never overwritten.

- A V2 program action accepts an optional `reasoning` field
  (`low|medium|high|xhigh|max|default`) that the calling agent or the
  Workflow Planner can set and that outranks every configured level for that
  one action; `workflow plan contract` documents the field and echoes the
  run-wide levels a launch would apply. `workflow goal` takes
  `--worker-reasoning <level>` for every non-planner dispatch and
  `--planner-reasoning <level>` for a dispatched Workflow Planner, and
  `bullswarm run` takes `--reasoning <level>`; a level off the scale is a
  usage error that launches nothing. The applied level appears next to the
  model in `workflow runs show` (text and `--json`), `workflow runs result
  --json`, the TUI attempt rows and agent pane, so a run that thought more
  cheaply than asked is visible rather than inferred.

## 0.25.3 — usage-limit recovery and headroom-aware routing

- A provider that reports a usage limit is now its own mechanical failure kind,
  `quota` — never `process`, `semantic`, or `auth`. The attempt is killed at
  once instead of waiting out a CLI that printed its limit and then hung, and
  the pool is quarantined until the reset the message named, falling back to
  that pool's cached 5-hour `resets_at` and then to 30 minutes rather than the
  flat 10. The quarantine record carries `kind: 'quota'` and excludes the pool
  from every later dispatch, in that run and in others, until it expires; the
  action moves to another pool with quota and is never retried on the one that
  hit the limit. `bullswarm run`, the V1 runtime, and V2 dispatch all apply the
  same deadline. Detection is shape-gated: an agent report that discusses usage
  limits, or tool output quoting them, is not a limit, and phrases that other
  services also emit (`rate limited`, `too many requests`, `quota exceeded`)
  count only as a bare notice, never as narration about someone else's quota
  ("rate limited by the GitHub API, retrying"). Connectors declare their
  own phrases under `quotaSignatures`; installed connectors receive new ones on
  upgrade.

- Routing avoids pools that are close to their 5-hour limit. A pool at or above
  `FIVE_HOUR_NEAR_LIMIT_PCT` (75) is chosen only when no eligible pool below it
  exists for the lane, ahead of pace, an approved assignment, and incumbency;
  pools at or above 90 stay excluded outright, and a pool with no 5-hour
  reading counts as having headroom. Routing reasons and candidate lists name
  the utilization that decided the pick, and `bullswarm pools` shows it as
  `5h=<n>%` with a `NEAR-5H-LIMIT` label. Meters and quarantines are re-read
  from the meter cache and core state before every action dispatch and before
  every retry inside one — forced live right after a usage limit — so a long
  run no longer dispatches from the pool snapshot frozen at launch.

- `workflow watch` reports a usage-limit retry as a notable event in both
  modes' vocabulary: `⚠ <action> usage limit on <pool> · paused until
  <deadline> · retrying on another pool`, then `↺ <action> now on <pool> ·
  <model>` once the retry lands. Both print without `--verbose`, wake `--next`,
  and appear in `--jsonl` as `attempt.quota` and `attempt.moved`. The new
  `--classic` flag forces the older heartbeat-based watcher (transition-on-change
  snapshots plus a periodic heartbeat, 60 seconds unless `--heartbeat <seconds>`
  is given) for a V2 run; it is a no-op for legacy runs and cannot combine with
  `--next`.

## 0.25.2 — event-based watch

- `workflow watch <run> --next` is safe to relaunch after every wake-up: each
  such exit prints `next: bullswarm workflow watch <id> --next --after <seq>
  --since <time>`; relaunching with those values replays notable events that
  landed while no watcher was attached, reports a level at most once, and does
  not repeat a stall already reported (its recovery line still prints). `--jsonl`
  objects carry `sequence`.

- `workflow watch` for V2 runs is event-based by default: one attach line,
  then one line per notable event (action finished/failed/blocked/cancelled,
  evidence, stage completion, planner turn, stall/recovery, cancellation)
  and silence while work is merely in progress. `--next` prints no attach
  line and exits after the first notable event (0 while the run continues or
  delivered, 1 when it ended without delivering or the kernel is not
  running). `--stall-after <seconds>` (default 300) reports a silent running
  agent; `--heartbeat <seconds>` is opt-in for V2 (legacy still defaults to
  60s). `--jsonl` emits one object per event with a stable `type`. Agent
  starts, mechanical retries, and steering delivery remain `--verbose` only.
  `--once` and legacy (non-V2) transition-plus-heartbeat output are
  unchanged.

## 0.25.0 — shared programs that finish with the graph

- New goal workflows share the target worktree by default. File territories
  guide scheduling; newly created files and edits survive worker failure or
  cancellation. Use `--isolation` for strict per-worker worktrees and exact-file
  ownership. Saved older runs keep their original execution policy.
- Independent actions run concurrently, and dependents start as soon as their
  own inputs finish. An unrestricted integrator (`build`, empty `ownedFiles`)
  runs alone after its writers and can reconcile shared files.
- Programs finish when their graph finishes, without automatic gap-planning
  rounds. `completed` describes execution; `verified` separately records
  passing requirement evidence. Negative evidence stays visible, and further
  repairs use explicitly authored programs.
- Unexpected worker errors become action failures; independent branches keep
  running. Quiet workers retain a kernel heartbeat, dead kernels are identified
  in the TUI, and resume preserves durable successes and published results.
- Cancellation intent survives concurrent kernel writes. Resume uses a kernel
  lease and tracks delegate process groups; SIGTERM/SIGINT produce a resumable
  interruption, and surviving delegates are drained before replacement work.
  Durable completion receipts recover both successful worker output and partial
  isolated integration without replaying the worker.
- Failed/interrupted isolated workspaces are retained, conflicting user edits
  block integration, and submodule file trees no longer break manifest capture.
- Program dashboards show dependency levels instead of keyword-inferred phases,
  including for saved runs. Independent levels can overlap as actions become ready.
- Plain dependencies no longer need artificial artifact declarations. Evidence
  prompts can inspect product JSON/output formats without being mistaken for
  instructions to replace the kernel's verdict format.
- The agent skill now presents one short choose → plan → launch → inspect flow,
  with advanced operations in a separate reference. It distinguishes a planning
  contract from a launch and passing evidence from guaranteed correctness.
- Isolated ownership checks exclude dependency trees at every depth and handle
  literal filenames containing glob metacharacters.

## 0.24.0 — the calling agent is the Workflow Planner

**BREAKING.** `bullswarm workflow goal` now needs a program. Add
`--orchestrator auto` to any existing invocation to keep the previous
behaviour, or pass the program you authored with `--program <file.json>`.

- **Caller-first by default.** `workflow goal "<goal>"` with no
  `--program`, `--scout`, or `--orchestrator` exits 2, launches nothing, and
  prints the commands that come next (`{"error": "program-required", "next":
  {contract, validate, launch, scout, orchestrator}}` under `--json`). The
  kernel never plans on the caller's behalf unless the caller asks for it by
  name. Exit codes are a contract: 0 done or paused durably for the caller
  (nothing running), 1 the run ended without completing, 2 usage or validation
  error with nothing launched.

- `bullswarm workflow goal --program <file.json>` makes the invoking agent the
  Workflow Planner. The kernel validates the caller-authored V2 program against
  the exact requirement ledger before anything launches, executes it with zero
  planner and (by default) zero scout dispatches, and keeps every kernel-owned
  guarantee: quota routing, isolated worktrees and changed-path ownership,
  independent evidence, the requirement ledger, completion, and the stable
  result envelope. This is Bullswarm's equivalent of Claude Code's `Workflow`
  tool: the frontier model writes the program once and is consulted again only
  at a real planning boundary. `--scout` alone has the kernel survey the
  repository first and pause at the initial boundary for the caller's program.

- **Flag surface.** `--planner dispatched|caller` is removed; the presence of
  `--orchestrator auto|<pool>` is the switch. `--strict-orchestrator <pool>`
  becomes `--orchestrator <pool> --orchestrator-strict` and remains as a
  deprecated alias for one release. `--suggested-plan`, `--no-scout`,
  `--orchestrator-model`, and `--orchestrator-strict` are rejected without
  `--orchestrator`: when the caller is the planner, the plan is the program.

- **New commands.** `workflow plan validate "<goal>" --program <file>` dry-runs
  a program against the contract (same validator, same preview state, no run
  created) and exits 0 with the accepted actions or 2 with the issues.
  `workflow cancel <runId>` is a first-class verb that finalizes a run paused
  for its caller planner inline, and `workflow resume <runId>` is the verb form
  of `goal --resume`; `goal --resume` and `tui --cancel` remain as aliases.

- **`delegate`.** For workflow-shaped work it now returns the planning contract
  (`action: "plan-required"`) plus the exact launch line, instead of launching
  an orchestrated run on the caller's behalf. `--orchestrator auto|<pool>`
  passes through for callers that do not want to plan.

- **Requirement granularity is surfaced, never forced.** When a goal collapses
  to a single requirement, `plan contract` adds an `advice.requirements` line
  and `delegate` adds the same text to its `handoff` (printed as
  `Requirements ·`): one requirement means one pass/fail verdict for the whole
  goal, and any gap reopens all of it, so numbering distinct deliverables
  (`1. ... 2. ...`) buys a tracked requirement, a separate verdict, and gap
  rounds scoped to the part that failed. A goal that already splits into
  several requirements never carries the advice, and the text says explicitly
  not to invent clauses to split a genuinely holistic outcome.

- New `bullswarm workflow plan` surface: `plan contract "<goal>"` prints the
  requirement IDs the kernel will derive, the planning rules, the generic action
  fields, the validation it enforces, and a worked example; `plan show <run>`
  prints the durable planner request a paused run left behind (boundary,
  context, consolidated gaps, known actions); `plan submit <run> --program
  <file>` (or `--exhausted --reason <text>`) validates the response against the
  exact durable state, records it as the next program revision with the same
  counters a dispatched planner turn would produce (planner turn, expansion
  round, program revision) plus a `planner.finished` event tagged
  `source: "caller"` (no `planner.started` and no planner attempt is recorded,
  because nothing was dispatched), and relaunches the kernel.

- Caller-planner pauses are authoritative and lossless. A resume without a
  submission re-pauses on the same boundary and turn, even when steering was
  queued meanwhile: the request is refreshed to list the pending steering
  (`pendingSteering`), `plan show` does the same refresh, and a submission
  marks exactly the listed steering delivered; steering queued after that stays
  pending and opens a steering boundary after the resume. A cancellation
  requested while paused refuses every submission and `plan show`, `watch`, and
  the TUI point at the one `workflow goal --resume` that finalizes the
  cancelled result; finalizing always clears the pause record, and the state
  validator rejects a terminal run that still claims to be waiting. A caller
  program supplied at launch is kept in the run directory until applied, so an
  interruption during an opt-in scout does not lose it. Bare value flags
  (`--program` with no file) are usage errors instead of a silent
  dispatched-mode launch, and `plan submit` checks the goal directory before
  touching state.

- Caller-planner runs pause durably instead of dispatching: at a planning
  boundary the kernel writes `planner-request-turn-N.json`, records
  `planner.awaiting` in state, emits `planner.awaiting_caller`, sets the run to
  `waiting`, and exits. `workflow watch` ends at that pause (exit 0) and prints
  the `plan show` command; `runs result` and the TUI Next line explain the
  pause; resuming without a submission re-pauses on the same request. An
  invalid initial program supplied through `--program` at launch is rejected
  synchronously; one that fails only against live state pauses with a
  correction request instead of dispatching anything.

- The dispatched planner prompt and the caller-facing contract now render from
  one shared rulebook (`v2PlannerContractRules`), so the two planning modes
  cannot drift. A durable `exhausted` planner decision now survives resume: the
  kernel finalizes the partial result instead of reopening the boundary.

- `workflow capabilities` reports `plannerModes` and the `callerPlanner`
  feature; the `bullswarm` skill and operations reference document the
  caller-planner loop for frontier agents.

- Fixed (ledger): evidence records now carry the ledger-wide `workspaceRevision`
  they inspected, and semantic evidence recorded on a newer workspace
  supersedes older evidence for the same requirement (`stale: true`,
  `staleReason: "workspace-superseded"`). Before, a cross-cutting requirement
  such as "the full suite passes 19/19" kept its first failed verdict alive
  forever, because no work action listed it in `affects`; a later passing
  verdict then conflicted with it and the requirement stayed `blocked` on every
  gap round. Same-workspace disagreement between two verifiers still blocks,
  and a mechanical (pending) record never supersedes a judgment. Found live
  while driving a caller-planner run.

- Fixed: a one-line goal with inline numbered clauses (`"1. Fix the parser.
  2. Update the docs."`) produced a single requirement; only the
  newline-separated form split. Both forms now yield one requirement per
  clause, so `plan contract` advertises the IDs the run will enforce. Inline
  markers are honored only when the list starts at 1, so prose such as
  "version 2. Then" is not split.

## 0.22.1 — unified workflow dashboard navigation

- The workflow dashboard now keeps V2 runs in the unified list and timeline
  shell on both desktop and narrow terminals, with stable mobile borders and
  the same phase-segmented timeline for current and historical runs.

- Timeline phases are numbered and presented in declared program order, so
  parallel workers finishing out of order cannot place Phase 2 above Phase 1.
  Preflight is selectable and opens the Workflow Planner; Up and Down move
  through Preflight, Phase 1, Phase 2, and later phases, while Enter or Right
  opens the selected planner or phase agents.

## 0.22.0 — autonomous Dynamic Workflow V2

- Autonomous goals now run on the V2 kernel: agents propose bounded programs
  and requirement-scoped evidence, while Bullswarm deterministically owns
  proposal validation, scheduling, workspace ownership, retries, the evidence
  ledger, completion, and the stable result envelope. Retired autonomous V1
  runs are intentionally not migrated; authored graph workflows remain a
  separate supported engine.

- Worker and evidence contracts now use durable candidate files plus local
  schema validators, preventing malformed agent output from entering workflow
  state. Public V2 results are atomically published, recoverable after an
  interrupted terminal write, deeply validated when read, and expose only a
  stable failure summary shape.

- The interactive workflow application now combines the workflow list and
  responsive run browser. Its main view presents a phase-aware timeline,
  Workflow Planner milestones, live workers with their latest streamed event,
  and a concise next action; technical prompts, sessions, usage, and artifact
  paths remain available on demand. Narrow/mobile terminals use the same
  hierarchy without requiring a separate command surface.

- `bullswarm run --heartbeat` and the default workflow watch provide compact,
  interval-based progress instead of streaming raw agent output. Rich help and
  the packaged agent skill document how to inspect, watch, browse, and obtain a
  stable terminal result.

- Autonomous V2 `maxAgents`, `maxActions`, and `maxExpansionRounds` are now
  soft planning targets instead of hard termination or proposal-rejection
  limits. The planner sees usage and remaining-target signals and is urged to
  consolidate optional work, while the kernel continues the smallest essential
  program past a target. `concurrency` remains an execution bound on
  simultaneous work, not on the total program size.

- OpenCode event-stream failures are now classified as transient provider
  interruptions before structured-output validation runs. A recoverable
  transport or schema attempt is recorded as `interrupted` while Bullswarm
  performs its bounded mechanical retry; only an unrecovered final attempt is
  recorded as `failed`, keeping provider instability distinct from agent work
  rejection.

## 0.21.0 — unified TUI shell and LLM-first delegation

- The interactive workflow viewer is now one application shell instead of
  several screens with their own rules. The workflows list, a run, a phase and
  an agent are four depths of one hierarchy: every screen carries the same
  persistent breadcrumb at the top (`Workflows › hdtdxs · timeline-segments ›
  Verify › verify-renderer`), which drops its deepest segments first when the
  terminal is too narrow to hold the whole path. All four depths share key
  bindings generated from a single key-map definition: Up/Down (or k/j) move
  within the current level, Enter and Right (or l) go one level in, Esc and
  Left (or h) go one level out, and Tab/Shift+Tab jump to the next or previous
  workflow, re-entering the sibling at the same depth when the equivalent phase
  exists. The drill-down layout is uniform too — a left sidebar listing the
  current level beside a right pane previewing the highlighted item — at every
  depth and on narrow terminals as well, including the run list, which was a
  full-width table with no preview pane before.

- Workflow timelines now render in phase-segmented sections with continued
  headers for interleaved phases, grouped Preflight scout/planner milestones,
  elapsed or running phase state, and consistent desktop, narrow, and scroll
  continuation behavior without per-line phase prefixes. Phase-completion
  summary rows are retained, so rows such as `└─✓ completed 4/4` remain visible
  beneath their phase headers.

- Non-interactive `workflow tui <run-id>` output now includes the same static
  segmented timeline as the interactive viewer, alongside the historical detail
  tree, so real command output can be used to inspect and verify the layout.

- Documentation now describes concerns as an attribute of a completed
  outcome — `outcome.concerns` on a delivered result — rather than
  presenting `completed_with_concerns` as its own terminal status to handle
  separately from `completed`. Run records that carry the
  `completed_with_concerns` status value, including legacy runs recorded
  before this framing, remain fully readable: `runs result`, the TUI, and
  `workflow watch` still read it exactly like `completed` — a delivered
  result with concerns to review, never a failure.

- Delegation classification now starts with deterministic signals and, in
  automatic execution, lets an LLM refine the choice between a single delegate
  and a workflow. `--dry-run` performs that same bounded low-effort
  classification request (one analyze-lane, low-effort dispatch) before
  printing the plan, so the preview matches what a live run would decide — it
  never dispatches the work itself. `--classify deterministic` bypasses that
  refinement and remains the instant, no-dispatch preview; `--classify llm`
  requires the refinement and fails if no usable LLM decision is available.
  An explicit `--mode single|workflow` remains the caller's choice and bypasses
  automatic LLM classification.

- OpenCode connector portability: `connectors/opencode2.json` no longer
  hardcodes `--model relay/gpt-5.6-luna` in `spawn.cmd`. A plain OpenCode
  install with no Relay provider configured now dispatches with OpenCode's
  own default model instead of failing to resolve a Relay-only model.
  `src/lib/opencode-relay.js` still injects the explicit
  `--model <providerId>/gpt-5.6-luna` for each discovered Relay provider, so
  the primary `opencode2` pool and any extra `opencode2:<id>` pools keep
  dispatching with their pinned per-provider model exactly as before.

## 0.20.0 — common agent delegation entry point

- `/bullswarm` and `bullswarm delegate` now give agents one transparent entry
  point for arbitrary self-contained tasks: classify the request as one bounded
  delegate or an autonomous workflow, show the reason and conceptual plan, then
  execute the selected engine. Explicit mode and lane overrides remain
  available, and `--dry-run --json` exposes the decision after its bounded
  classification request without dispatching the work itself.
- Workflow decisions persist the suggested conceptual plan alongside the
  original intent, while the packaged skill keeps the common path concise and
  moves operational detail into a focused reference.
- Planner context now labels the preflight scout as completion-ineligible and
  requires the first program to contain a real delivery worker plus its
  verifier, preventing an apparently complete scout report from causing a
  rejected completion and redundant recovery round.
- Ready siblings now honor a connector-owned soft concurrency preference. The
  OpenCode route prefers one in-flight worker, so additional parallel work is
  spread across healthy subscriptions instead of risking correlated headless
  session exits; a lone eligible pool still runs rather than failing capacity.
- Agent integration upgrades its managed awareness marker to advertise the
  common interface consistently across Codex, Claude, and Grok.
- Classification now understands negated and instructional mutation language,
  so read-only requests that discuss how to add or write something do not
  accidentally enter the build lane, while a later affirmative implementation
  request still does.
- A trailing `help` token remains contextual and side-effect-free even after
  options, matching `-h` and `--help`; several README and setup/help examples
  were also brought back into sync with the real CLI.
- Historical workflow design documents now identify themselves as dated
  implementation records and list the current `verify`, `decide`, and
  `outputSchema` surfaces instead of presenting resolved gaps as current.
- Extra Relay providers in `~/.config/opencode/opencode.json` (`relay-2`, …)
  become `opencode2:<id>` pools, spawned with `--model <id>/gpt-5.6-luna`.
  Spend is read from `GET /api/usage/token` plus
  `/v1/dashboard/billing/usage` (USD = `total_usage / 100`). The HTML wallet
  page still needs a browser session and is not the key API.

## 0.19.0 — unified workflow dashboard

- Running `bullswarm workflow` on an interactive terminal now opens one
  full-screen home for active and recent runs, with filtering, safe detach,
  and direct navigation into each workflow's timeline, planner, phases,
  agents, and activity.
- Wide terminals pair the run list with a live selected-run preview. Narrow
  phone and SSH terminals use a full-width stacked list before opening the
  selected workflow, preserving readable navigation without duplicating the
  desktop layout.
- Non-interactive callers still receive side-effect-free help, existing JSON
  contracts remain stable, and `workflow tui` remains a compatibility alias.
- Exact-height mobile repainting now preserves the footer while retaining the
  no-flash in-place refresh behavior.

## 0.18.5 — no-flash workflow TUI

- Full-screen workflow views repaint rows in place instead of repeatedly
  clearing the terminal, removing the visible flash on slower mobile and SSH
  sessions.

## 0.18.4 — reliable auto-follow tail

- Timestamp-aligned mobile auto-follow now preserves the newest workflow
  milestone instead of replacing it with a spurious newer-rows marker.

## 0.18.3 — mobile timeline polish

- Auto-follow now begins at a timestamped milestone instead of exposing an
  orphaned detail line when a long timeline is clipped on a small terminal.
- Qualified terminal runs state the number of concerns and direct the user to
  review them in the result envelope.

## 0.18.2 — truthful recovery timeline and verifier cleanup

- Dependency-blocked plan branches now appear as a single skipped phase in the
  workflow timeline instead of several failed agents followed by a
  contradictory completed phase.
- The Live panel ignores stale terminal agent records, and verifier retry
  cleanup now removes the retrying agent as soon as the bounded retry ends.
- Verifier verdict parsing conservatively repairs an otherwise valid JSON
  object truncated only by missing final closing brackets. Malformed content
  still fails closed, while provider truncation no longer forces an expensive
  planner recovery round.

## 0.18.1 — original-goal verification and denser timeline

- Goal workflows now derive a durable requirement ledger from the original
  user goal. Planner verify actions declare which requirements they cover, and
  neither explicit nor program-level completion is accepted until every
  requirement has a successful verifier with specific evidence. The verifier
  receives the original goal from the runtime, so a reduced planner scope can
  no longer silently omit requested APIs, events, tests, or documentation.
- Successful verifier concerns are preserved in a verified
  `completed_with_concerns` result instead of being discarded or triggering
  unnecessary follow-up spending.
- The human timeline calls its first accepted planner decision `plan created`,
  later decisions `plan updated`, and the final one `completion confirmed`.
  Execution milestones are rendered as one dense block without blank rows.
  Finished workflows now say `No agents running · workflow finished` and
  `Workflow finished · result ready` instead of control-plane terminology.

## 0.18.0 — exact routes, cheaper plans, clearer results

- `workflow goal` can now guarantee an exact planner model and a separate exact
  worker route with `--orchestrator-model`, `--worker-pool`, and
  `--worker-model`. The worker lock is runtime-owned and propagates through the
  scout, ordinary actions, fan-out items, verification repairs, reverification,
  and extraction helpers; unsupported or excluded models fail closed instead
  of silently substituting another model.
- An action-bearing planner `proceed` is normalized to the schema-equivalent
  `needs_more_work` program before validation. This removes a redundant
  correction turn without changing the proposed graph or weakening any safety
  check (the prior real run spent four frontier planner turns correcting this
  exact representation mismatch).
- `workflow runs result` now selects the latest successful verifier that
  transitively covers the delivery, so a final suite verifier depending on
  unit verifiers is surfaced ahead of a narrower direct unit check.
- The same result envelope now adds a backward-compatible `deliveries[]`
  frontier for parallel multi-worker outcomes while preserving the singular
  `delivery` field for existing callers.
- The autonomous planner now batches cheap homogeneous edits instead of paying
  for a worker and unit verifier per tiny file; substantial independent units
  still fan out and retain focused verification before the final suite.
- Narrow SSH and phone terminals now open on a full-width workflow timeline;
  `t` toggles between that overview and the phase browser without affecting the
  existing Enter/Esc agent drill-down.
- Goal-level `--orchestrator <pool>` is now a preference with immediate
  fallback when that pool is quota-gated, ineligible, or unavailable. Exact
  provider testing moves to `--strict-orchestrator <pool>`. Quota waits now
  refresh the durable runner heartbeat at least every 30 seconds, preventing a
  live waiting run from being falsely reconciled as interrupted and making
  cooperative cancellation responsive during long meter-poll intervals.

- The runtime now owns the acceptance bar for every verify and re-verify. Each
  verifier's instructions end with a fixed "Acceptance standard (runtime-owned;
  it overrides any stricter rule in the instructions above)": `ok:false` means
  the work is unusable — its acceptance command fails, a required deliverable
  is missing, or the answer is nonsense — and everything else (style, scope,
  cosmetic mismatches, process rules the goal never stated such as append-only,
  files changed by other actions in the shared tree) goes in `concerns` under
  `ok:true`. A re-verify rejects only when the work is still unusable or the
  repair broke the acceptance checks. Direction from the user after `8ebi8a`:
  "unless it is completely nonsense or unable to finish I don't see a reason to
  reject so easily".
- Repair prompts carry a runtime-owned shared-tree rule: edit only the files
  the reviewed work owns; a concern about other files is not the repair's to
  resolve; never revert, checkout or delete other actions' changes. Earned on
  `8ebi8a`: `verify-docs` rejected on a repo-wide `git diff --stat` scope check
  while siblings were writing, and its repair reverted five `src/` files it did
  not own to satisfy the concern.
- Planner contract: rule 2 requires exactly one owner per file, including any
  existing test the change breaks (the `workflow-adaptive.test.js:206` gap for
  the fourth time); rule 7 restates the lenient bar above; the validator line
  now says ids are unique across the whole run, finished and failed actions
  included (turn 2 of `8ebi8a` re-proposed the blocked id `verify-suite` and
  spent a 97 s correction turn on it).
- Goal-4 rerun on `7724da1` (`8ebi8a`, rule 7 + PR #5): 42 min 03 s, three
  planner turns (775 s, 31 %), parallelism 1.34, 23 dispatches (20 on
  `relay/gpt-5.6-luna`), three repair rounds each rejected on re-verify for
  reasons the prompts caused, tail of five actions blocked, recovery program
  auto-completed, 315/315, existing tests +179/−1. Goal-4 line:
  44 → 72 → 37 → 25 → 36 → 42 min.

## 0.17.0 — the timeline tells the execution story

- Workflow timeline (PR #5) hardened after a 16-agent adversarial review against
  real run state (23 findings, 21 confirmed): worker rows now name their phase
  (`├─✓ [Verify] verify-impl`) because concurrent phases interleave in time
  order and the tree glyph alone hung a row under the wrong phase; a phase whose
  actions never started (a blocked tail) is shown as `[Phase: X] blocked`
  instead of vanishing; the header line is truncated so widths down to 20
  columns really hold; PgUp now scrolls the timeline to earlier rows (it was a
  dead key at the newest view) and scroll state resets when the pane changes;
  below 100 columns the footer and status line no longer advertise a timeline
  the narrow layout does not render. Confirmed minors left open are listed on
  PR #5.
- Reworked the autonomous workflow TUI around a human-readable execution story:
  the existing Workflow Planner and phase sidebar now sits beside a timestamped
  timeline of completed preflight, planner, phase, and worker milestones; active
  workers and the waiting/running planner are isolated in a Live section with
  their latest normalized action and stream heartbeat, and future work stays in
  a distinct Next section. `v` keeps raw action-ledger and event evidence one key
  away without mixing it into the default view.
- Rule 7: a verify checks the goal's own acceptance criteria and never adds a
  process rule the goal does not state (append-only, existing tests
  untouched); when the implementation changes what an existing assertion
  pins, a worker must own updating it. Earned three times on goal 4 (attempt
  3, `r2vu9i`, `euh622`): the planner wrote "EXTEND BY APPENDING only" into
  the test worker and its verify while the goal said "do NOT modify existing
  tests except to extend them" and item 5 forced `programFeatures` to grow,
  so the assertion at `workflow-adaptive.test.js:206` had no owner, the
  re-verify rejected the mandated extension, and a planner turn recovered.
- Goal-4 rerun on v0.16.0 (`euh622`): 36 min 00 s, four stage phases in the TUI
  (implement, tests, verify, report) instead of sixteen one-action rows, 22/24
  dispatches on `relay/gpt-5.6-luna`, auto-completed, 319/319; two planner
  turns because of the false rejection above (planner turn 2: "an append-only
  rule that the goal itself makes unsatisfiable").

## 0.16.0 — the planner sets the width; a re-verify judges the repair

- A re-verify after a repair round now receives the concerns it raised and the
  repair's report, and may return ok:false only for an unresolved listed
  concern or a regression; anything newly noticed is informational. Earned on
  `r2vu9i`: `verify-src` round 2 rejected on two concerns round 1 never raised;
  `verify-tests-runtime` round 2 rejected the very edit its round 1 demanded.
  Live-proven on `bizp4s`: the one re-verify rejection was an `ENOENT`
  regression in the acceptance checks, and its verdict opens "the two
  original concerns are repaired".
- A phase is a pipeline stage: rule 3 now says one kebab-case name shared by
  its actions, never one phase per action, and the complete-program example
  uses five phases for eight actions (`verify` holds verify-fix, verify-tests
  and verify-suite). Earned on `bizp4s`: the planner mirrored the example and
  wrote sixteen one-action phases — no scheduling cost (phases never gate;
  `dependsOn` does), but a TUI phase list carrying no information.
- Goal-4 rerun on this release (`bizp4s`, runtime `9af8fdf`, workers on
  `relay/gpt-5.6-luna`): **25 min 13 s** (attempt 3: 44 min; 0.15.0: 72 min;
  audited contract alone: 37 min), one planner turn (247 s, 16 % of wall),
  parallelism 1.77, 3 repair rounds each fixing a real defect, 0 schema
  retries, 0 corrections, auto-completed, 319/319, existing tests +174/−0.
- Goal-4 rerun on the audited contract (`r2vu9i`): 36 min 58 s (attempt 3:
  44 min; 0.15.0: 72 min), 5 parallel writers, parallelism 1.55, tests depend
  on the implementation run rather than its verify, 0 schema retries, 0
  corrections, auto-completed, 314/314.
- Planner contract audited against Claude Code's workflow-authoring reference
  (three-lens review + adversarial verification, run on the real goal-4 task
  text) and rewritten within the same caps (rules 3,999 / examples 2,938
  chars). New in substance: a verdict is never data (depend on the run that
  wrote your files, not on its verify); split to the width the tree allows
  (one worker for N independent files is N chains in series); outputSchema
  only where a later action reads the object, never on prose; a repair edits
  files and cannot rewrite the answer under review; workers run their unit's
  focused command, never the full suite; the planner sets `lane` and `effort`
  per action. The complete-program example is now valid JSON and shows tests
  running beside the src verify. `docs/planner-prompt-audit-2026-08-29.md` §6.
- Planner-proposed `lane`/`effort`/`requiresCapabilities` now survive the
  gate defaults (`runner.js` spread order let `lane: build` overwrite every
  proposal); `lane` is validated like `effort`.
- `outputSchema` output reading tolerates a closing markdown fence after the
  trailing JSON object, and the schema instruction says the object is an
  INSTANCE whose keys are the `properties` names (never the schema itself).
  Earned on the goal-4 rerun `ydpjts` (0.15.0): a stray `"type"` key and then
  a `}\n```` tail spent the single schema retry and a 279 s planner turn on
  an otherwise complete report (≈ 11 min).
- Goal-4 rerun recorded in `docs/experiments/2026-08-29-dogfood-bullswarm-builds-bullswarm.md`:
  0 repairs (attempt 3: 6), planner 17 % of wall (39 %), 326/326 — but 72 min
  vs 44 min because every worker landed on the slowest most-behind pool and
  the program ran serially (parallelism 1.05).

## 0.15.0 — extra Claude Code logins as separate pools

- Claude Code extra logins (`~/.claude-<slug>` / `$CLAUDE_CONFIG_DIR`) become
  their own pools (`claude-code:<slug>`), metered and spawned with
  `CLAUDE_CONFIG_DIR` set. Discovery is dynamic from the filesystem; there
  is no hardcoded extra-profile list. The spawn command for each profile is
  `CLAUDE_CONFIG_DIR=<dir> claude`.

## 0.14.1 — the TUI survives its writer; steering lands or expires truthfully

Proven on a goal-3 re-run (`d7xyg2`): 1 planner turn / 269 s (baseline 0.13.1: 1 / 294 s), planner context 6.2 k chars (from 32.7 k), auto-completed, deliverable verified, zero observation crashes — `docs/experiments/2026-08-29-dogfood-bullswarm-builds-bullswarm.md`.

- Workflow `state.json`/`report.json`/`workflow.json` writes are atomic
  (temp + rename, new `src/workflow/fsjson.js`): a concurrent reader can never
  observe a half-written file. Earned: `workflow tui` crashed with
  "Unterminated string in JSON at position 138968" parsing `state.json`
  mid-write (observed twice, 2026-08-29).
- Observation readers tolerate torn or missing JSON: the TUI keeps painting
  the last good frame of the same run, and a render or key-handler error is
  shown in the message line instead of killing the process and stranding the
  terminal in alt-screen raw mode. Mutating commands (stop, approval) retry
  the read once and then refuse loudly instead of silently dropping the
  operator's command. `runs delete` treats an unreadable `state.json` as
  ongoing (refuses without `--force`) rather than deleting a possibly-live run.
- An action being re-run (repair round, re-verify, schema retry) reads as
  `running` and its phase as `active` even when its previous round recorded
  `ok:false`; a failed mark now means failed-and-not-being-retried. (User
  report: the TUI showed ✗ "2/2 complete" beside a live spinner.)
- Pending operator steering defers program self-completion: a clean program
  with `completion: all-actions-ok` returns to the planner gate (event
  `decision.completion_deferred`), which delivers the steer — instead of
  auto-completing and silently discarding it (defect observed live:
  0 `steering.delivered` events for a queued steer). Steering that can no
  longer reach any gate is marked `expired_undelivered` with event
  `steering.expired` at the terminal transition; interrupted runs keep their
  queue for the resumed run's next gate.
- Resume re-runs an action the interruption cancelled mid-flight instead of
  re-planning around a phantom failure: cancelled actions and the dependents
  blocked only by them are reopened (event `action.reopened`) and the accepted
  program continues from where it stopped. Observed on a SIGTERM-interrupted
  run: 1 cancelled action → 4 "blocked" → a spurious planner turn.
- Planner contract: a verify with several `dependsOn` must set `review`
  (rule 4); the program's last worker must be covered by a successful verify
  (rule 8) — both were the causes of extra planner gates on the goal-3 proof
  run. A corrective turn's `validationFeedback.rejectedResponseExcerpt` is
  capped at 2 000 chars, and the rejected proposal is resent as a skeleton
  (ids, shapes, dependsOn; prompts elided) — the planner's thread already
  holds it verbatim.
- A verify without `review` is no longer grounds to reject a whole program:
  it reviews its single (or last) dependency's artifact, or audits the
  repository directly when it has no `dependsOn` (`reviewScope: repository`).
  Observed on two proof runs: a 9-action program bounced for one field,
  costing a 5-minute correction turn each time.

## 0.14.0 — structured worker output, compact planner contract

- A verify whose reply cannot be parsed as the verdict JSON gets ONE bounded
  re-ask (event `verify.verdict_retry`) before its failure can reach a planner
  boundary — observed on run `ejk9w2`: one unparseable verdict cost a full
  planner turn plus ~8 minutes of re-proving a passing state.
- Planner contract amendments from the same run's observations: a verify is
  scoped to what can be true at its point in the graph (later-scheduled work is
  not a defect; cosmetic mismatches are concerns, never ok:false); when the
  goal's acceptance checks pass the planner returns complete instead of adding
  polish actions; restored the shared-working-tree, redundant-verification,
  and operatorSteering guidance dropped by the contract merge.
- "Full" planner-context excerpts (scout, new-since-last-decision, failing
  verifies) obey the per-excerpt and total budgets again; the compaction must
  never rebuild the 163 k-char contexts it replaced.
- Planner context and contract compacted: complete emitted planner task text up to the durable-context marker, worktree-isolation suffix included **OBSERVED** `16,316 -> 5,208` characters, and a sample turn-2 durable context **COMPUTED** `163,000 -> 23,547` characters by replacing full attempt records with compact ledger rows and retaining full output excerpts only for new/scout or `ok:false` verify actions.
- Planner `run` actions and fan-out `stepTemplate`s may declare an optional
  `outputSchema`, an object-typed JSON-Schema subset. The runtime tells the
  worker to end its output with one matching JSON object, parses and validates
  it, and persists a `run` result as `outputs.<id>.data` with `schemaOk: true`;
  fan-out results store those fields inside each `outputs.<fanoutId>.items[]`
  entry. Successful validation emits `action.output_validated`.
- Schema failures emit `action.output_schema_retry` and receive exactly one
  bounded retry with the validation errors and the previous output tail. If
  that retry also fails, the action remains `ok:false`, records
  `schemaOk:false` and `schemaErrors`, and keeps the output text with the
  reason `output did not match outputSchema: <errors>`. Resumed runs do not
  re-dispatch actions already marked `schemaOk:true`.
- Dependent prompts can render `{{outputs.<id>.data.<field>}}`, and
  `fanout.itemsFrom` accepts `outputs.<id>.data.items` without an extraction
  agent when the array is already present. Planner decision validation rejects
  `outputSchema` on a proposed `verify` because verify has a fixed verdict
  shape.

## 0.13.2 — user text is never a template

- `workflow goal` failed before anything ran when the goal text quoted
  something shaped like a template ref (`{{outputs.x.data.field}}` in a goal
  *about* templates): the goal was spliced into the scout prompt and the
  workflow validator rejected the ref as unresolvable — "autonomous workflow
  invalid (nothing ran)". The goal is now a declared input (`inputs.goal`)
  inserted at render time, so nothing in user text is ever parsed.
- A grammar-valid ref with nothing behind it no longer kills the action at
  render time. It is left literally in the prompt and reported as
  `template.unresolved_ref { actionId, ref }`; planner-authored prompts may
  quote refs as text, and a worker can usually still act on the literal.
  `renderTemplate(str, scope, { strict: true })` keeps the old hard failure.

## 0.13.1 — a repaired verify counts as verification of its repair

- `completionEvidenceGaps` accepted a verify as evidence for the latest worker
  only when the verify depended on that worker. The executor's repair loop
  produces the reverse edge — `<verify>-repair-N` depends on `<verify>`, then
  the same verify re-runs — so after a clean repair round every `complete`
  was rejected with "missing a successful verification of latest worker
  <verify>-repair-1", and 0.13.0's `all-actions-ok` auto-completion would
  have been blocked the same way. Observed on goal-2 run `wf-mtdcghw0`
  (2026-08-28): three extra planner turns and one redundant verify (~11 min)
  to prove what the re-verify had already shown. A verify that ended ok:true
  after its own repair action now verifies that repair.

## 0.13.0 — programs can complete themselves

- A planner may attach `completion: { when: "all-actions-ok", reason }` to a
  program (a `needs_more_work` decision that includes at least one verify).
  When every action of that program — repairs included — finishes ok and the
  completion policy is satisfied, the runtime records the `complete` decision
  itself (`source: "program-completion"`, event `decision.auto_completed`) and
  the run ends without another planner turn. Anything failing emits
  `decision.completion_predicate_unmet` (with the failing action ids) and the
  boundary returns to the planner as before. Measured motivation: in the goal-2
  comparison every clean bullswarm run still paid a final 110–250 s planner
  turn just to say "complete"; Claude's script ends when its code says so.

## 0.12.1 — a burst-gated provider is waited for, never failed on the spot

- `workflow` runs no longer die with `no eligible pool` when every candidate
  pool is burst-gated (provider 5-hour window ≥ 90 % used). The runtime parks
  the dispatch in a new `waiting_for_quota` stage (`state.quotaWait` names the
  pool, its 5h usage and reset time; events `dispatch.waiting_for_quota`,
  `dispatch.quota_available`, `dispatch.quota_wait_expired`), re-reads the
  provider meter every 60 s, and continues the moment the gate lifts. It gives
  up — with the pool, usage and reset time in the failure reason — only after
  the known reset time plus 10 min of grace (5 h when no reset time is known).
  The planner's context is composed after the wait, so it never sees an empty
  pool list. Observed 2026-08-28 19:09 Z: the first 0.12.0 comparison run
  failed in 4 s because the account's Claude 5h window read 91 % (reset
  22:30 Z); Claude Code in the same situation waits on the rate limit.
  Options for embedding callers/tests: `quotaPollMs`, `quotaWaitGraceMs`,
  `quotaWaitUnknownResetMs` on `runWorkflow`; `readMeter` injection.

## 0.12.0 — one decision is a whole program

Completes the convergence on Claude Code's dynamic-workflow mechanics
(`docs/claude-dynamic-workflow-mechanics.md` §1.11 and §4.2): the orchestrator
is positioned as the compiler of the goal into a program the runtime runs to
the end, and it is consulted again only at the program boundary (every action
finished, or the graph blocked).

- Data-driven fan-out in proposals: a planner `fanout` may carry
  `itemsFrom: "outputs.<actionId>.outFile"` instead of inline `items`. The
  producer becomes an implicit `dependsOn` and the runtime resolves the item
  list when the producer finishes, so the planner no longer spends a round trip
  waiting to see how many items discovery found. If the producer's output has
  no parseable JSON array, the runtime runs ONE bounded, read-only extraction
  action (`<fanoutId>-items`, `source: "runtime-extraction"`) over that output
  before failing the fan-out truthfully. Resolved lists above
  `maxItemsPerExpansion` fail the fan-out with the count. Events:
  `action.items_resolved`, `action.items_extraction_requested`,
  `action.items_extracted`.
- Repair policy on verify: `repair: { prompt, maxRounds (1–3), effort? }` on a
  planner `verify`. When the verifier returns `ok:false`, the executor runs a
  fix action (`<verifyId>-repair-<n>`, `source: "repair-policy"`) carrying the
  verifier's concerns verbatim and re-runs the same verify, without a planner
  turn. Dispatch or JSON-parse failures are not repaired. Events:
  `action.repair_started`, `action.reverify_started`, `action.repaired`,
  `action.reverify_rejected`, `action.repair_failed`.
- Fan-out artifact: a fan-out now writes `out-<id>-summary-*.md` (every item's
  verdict plus an output excerpt) and records it as `outputs.<id>.outFile`, so a
  verify can depend on a fan-out directly and `review` is inferred as usual.
- Fix: fan-out outputs stored the success COUNT in `ok`, so a dynamic action
  depending on a fan-out could never become ready ("blocked by failed or
  unresolved dependencies") and a fan-out never counted as a successful worker
  for completion evidence. `ok` is now a boolean and the count moved to
  `succeeded`; `fanoutSucceededCount()` reads pre-0.12 state files.
- Fix: the content gate rejected a worker whose whole answer is a JSON array
  or object as an "announcement without substance", which is exactly what a
  discovery step is told to return. Structured answers now pass
  (`hasStructuredAnswer`).
- `parseJsonArray` prefers the trailing array, so prose containing brackets
  before the list no longer poisons `itemsFrom`.
- Planner prompt: PLANNING DOCTRINE rewritten around "you are compiling the
  goal into a program"; new data-driven fanout and repair skeletons; a
  four-action program skeleton (discover → fanout(itemsFrom) → verify(repair)
  → verify-suite); `executionConstraints.programFeatures` and
  `plannerConsultedOnlyAtProgramBoundary`. The goal orchestrator prompt is
  reframed the same way.
- Literal double braces in prompts no longer kill actions. Only a known root
  followed by dotted identifiers (`{{item}}`, `{{outputs.<id>.outFile}}`,
  `{{inputs.x}}`, `{{runId}}`, `{{wfDir}}`) is a template ref; any other
  `{{…}}` text (a JSDoc type such as `{{maxLength?: number}}`, Mustache, a JS
  object in a template literal) is left exactly as written by the renderer
  and ignored by the validator. Observed in the 0.11.1 comparison run: a
  planner-authored verify prompt containing `{{maxLength?: number}}` failed
  at render time with zero attempts. Relatedly, `verify` no longer
  template-renders the artifact it reviews: only the reviewer instructions
  are a template; the worker's report is appended verbatim.
- Doctrine: an `ok:true` verify is accepted; its concerns are informational.
  The 0.11.1 comparison run spent a whole extra program round (7 actions,
  ~10 min) polishing "non-blocking" nits reported by verifiers that had
  passed, which Claude's fix stage never does.
- Scout before compiling: `workflow goal` now starts with a read-only `scout`
  run action (tree, manifest, test status, units of work with the files each
  owns, shared files, risks; ends with a JSON array of unit names) so the
  orchestrator's first program names real files and commands — the counterpart
  of the inline scouting a Claude Code session does before authoring a
  Workflow script. `--no-scout` skips it. A failed scout is non-fatal: the
  planner still runs and sees `outputs.scout.ok=false` with the reason, and
  the scout never counts as a delivery worker.
- The planner finally sees what workers said: every `outputs.<id>` in the
  durable planner context carries `outputExcerpt` (up to 3 000 chars each,
  36 000 total, newest first) instead of only `ok`/`why`/`outFile`.
- `workflow goal` default `maxItemsPerExpansion` raised 8 → 24 so a
  data-driven fan-out over a medium repository does not fail on the bound.
- Known limitation: `itemsFrom` removes the planner turn, not the stage
  barrier. A verify that depends on a data-driven fan-out waits for all items;
  per-item verify overlap on discovered items would need chained
  `stepTemplate`s (not in this release). For known items keep proposing N fix
  + N verify chains inline, which already overlap under the ready-set
  scheduler.

## 0.11.1 — reliable `--watch` handoff

- `workflow goal --watch` no longer races the detached child: the watcher now
  waits up to 30 s for the run's `state.json` to appear before attaching, and
  `runWorkflowWatch` accepts `waitForRunMs`. The 0.11.0 tag failed to publish
  because this race made the release-gate test fail on the CI runner; 0.11.1
  carries the full 0.11.0 change set below.

## 0.11.0 — plan the whole graph, run it wide

Adopts the driving mechanics of Claude Code's dynamic workflow (documented in
`docs/claude-dynamic-workflow-mechanics.md`) into the autonomous loop.

- Ready-set scheduler: every planner action whose dependencies have succeeded
  starts immediately, and a dependent action starts the moment its own inputs
  finish rather than when the whole round finishes. The global
  `settings.concurrency` limiter caps real parallelism. Verify-B now overlaps
  fix-C exactly like a Claude `pipeline()` stage.
- Planning doctrine: the planner is told to propose the complete dependency
  graph in one decision (per-item fix→verify chains plus one whole-system
  verify), to declare file ownership per action and order same-file edits with
  `dependsOn`, to write self-contained worker prompts, and what a planning round
  trip costs. The goal orchestrator prompt no longer asks for "the smallest
  useful set" of actions. `executionConstraints.concurrency` is exposed.
- `workflow goal` default `--concurrency` is 8 (was 3; max 16).
- The planner prompt's shared-working-tree caution now says what is actually
  unsafe (whole-tree mutation, running the full suite while others edit) and
  states that concurrent workers editing disjoint files is the expected mode;
  the 0.10.9 orchestrator had cited the old wording as its reason not to fan
  out ("Implementation is deliberately NOT fanned out … shared-target mutation
  policy").
- `verify.review` is recovered when a planner puts instructions or a filesystem
  path there: instructions move to `prompt`, the single dependency's artifact is
  inferred, and any `review` that is not `outputs.<actionId>.outFile` is
  rejected at validation (feeding the corrective turn) instead of failing a
  dispatch after a full planning round trip.

## 0.10.9 — planner self-correction and honest silence

- An invalid or non-JSON orchestrator decision no longer fails the run. The
  runtime feeds the exact validator issues, the rejected proposal, and a
  response excerpt back to the same orchestrator thread for bounded corrective
  turns (`settings.maxPlannerCorrections`, default 2, emits
  `decision.correction_requested`), then benches that pool as orchestrator for
  the rest of the run and escalates to one other eligible pool
  (`decision.orchestrator_escalated`), and only then settles on a qualified
  `completed_with_concerns`/`blocked` outcome. The decide action's ledger status
  now agrees with that outcome (`failed_retryable` while correcting,
  `failed_terminal` on exhaustion) instead of reporting `succeeded`.
- The planner prompt now shows complete `run`, `fanout` (`items` +
  `stepTemplate.prompt` with `{{item}}`), and `verify` (`review`) skeletons, so
  the first proposal can match what `decision.js` validates.
- `workflow watch` separates two silences: `quiet` counts durable workflow
  events, and a new `agent output … ago` figure (JSONL `transportQuietForSec`)
  counts raw output from live agents, so a thinking agent and a dead one look
  different on the same heartbeat line.
- Removed the dead thin-leaf help renderer left over from the help unification
  and stopped hard-coding the test count in AGENTS.md.

## 0.10.8 — quieter monitoring and resilient orchestration

- Made `workflow watch` aggregate low-level activity into compact interval
  heartbeats by default, with event/action deltas, quiet duration, prompt
  semantic transitions, terminal result handoff, and `--verbose` drill-down.
- Implemented the documented top-level `run --prompt` form and standardized
  usage errors as exit 2 across run, workflow drafts/runs, and strategy paths.
- Added explicit goal-resume orchestrator pin/unpin behavior and strengthened
  the orchestrator as a control-plane-only decision thread.
- Recognize Claude's exact `Failed to authenticate` response as an auth failure
  and migrate the connector signature additively without replacing local
  connector customization.
- Expanded non-network CLI, health, release, watch, resume, auth, help, and
  documentation coverage. The full suite now contains 271 tests.

## 0.10.7 — clearer orchestration overview

- Replaced the orchestrator trace dump with a summary-first view showing what
  it is doing now, the latest decision and reason, the next action, worker
  progress, and the last three semantic events.
- Added `v` progressive disclosure for provider sessions, checkpoint prompts,
  per-turn usage, full decisions, and artifact paths, keeping audit detail
  available without making it the default human experience.

## 0.10.6 — safe setup and boolean flags

- Marked the deterministic `echo` connector as a test fixture and excluded it
  from automatic setup, routing suggestions, connector readiness, and delegate
  readiness. Existing installations receive a one-time migration that disables
  an accidentally enabled fixture while preserving later explicit choices.
- Interactive setup labels test fixtures and defaults them to disabled;
  `doctor` now requires at least one real enabled delegate instead of treating
  canned fixture output as offload capability.
- Made top-level boolean flags explicit so options such as `--no-caller`,
  `--force`, and `--dry-run` cannot swallow a following positional task.
- Thanks to @kwunlokng for reporting both defect classes and supplying focused
  reproductions in #1, #2, and #3.

## 0.10.4 — durable interactive workflow viewer

- Added `workflow runs result <id> [--json]`, a stable
  `bullswarm.workflow.result.v1` handoff for parent agents. It selects the final
  successful delivery rather than the last orchestrator response, pairs it with
  its dependent verification verdict, and reports progress, step logs, token
  usage, and honest complete-or-partial tool-call counts.
- Goal launches now return and print a four-part operating handoff for agentic
  inspection, low-noise watching, the human TUI, and terminal result retrieval.
- Plain `workflow goal` now launches independently, prints that handoff, and
  returns. The new explicit `--watch` flag follows low-noise progress until the
  terminal state; the human TUI is opened from the printed command.
- `--foreground` retains terminal-owned execution and `--detach` remains an
  explicit backward-compatible spelling of the new default.
- Rebuilt interactive workflow inspection as a responsive Phase → Agent →
  Agent-activity browser: desktop uses two contextual panes while mobile and
  narrow SSH terminals use one full-width level. It includes arrow/Enter/Esc
  navigation, numbered semantic actions, active-agent following, scrolling,
  completed-agent outcomes, total semantic-action counts, terminal agent
  progress, resize handling, safe detach, and confirmed stopping.
- Made the autonomous orchestrator a compact selectable control-plane panel
  stacked above the phase tree. Arrow/Enter or `o` opens its
  durable session, checkpoint decisions, semantic
  activity, usage, prompt, outcomes, and artifacts without counting planner
  turns as phase workers.
- Standardized workflow TUI state marks across orchestrator, phases, agents,
  and semantic activity: `○` pending, animated Braille spinner active, `⧖`
  waiting, `✓` complete, and `✗` failed or interrupted.
- Made `maxExpansionRounds` an advisory convergence target instead of a hard
  failure boundary. Near the target the orchestrator is told to consolidate
  existing evidence and avoid marginal expansion; essential bounded work may
  exceed it and the overage is recorded.
- Added truthful qualified terminal outcomes: planner `stop` now yields
  `completed_with_concerns` with a ready best-effort delivery when useful work
  exists, or `blocked` when it does not. Result envelopes expose `verified`,
  the stopping reason, and unresolved concerns without relabeling failed
  verification as success.
- Made phase and agent status derive from semantic output verdicts, so a
  verifier process that successfully returns `ok:false` is displayed as a
  failed verification rather than a completed check.
- Added persisted `strategy exclude-model` / `include-model` policy. Excluded
  models are removed from strategy recommendations and dispatch assignments;
  connectors pin an allowed same-tier fallback or become ineligible when they
  cannot guarantee the exclusion.
- Let the CLI process drain stdout before exiting, preventing large
  `workflow tui --json` snapshots from being truncated around the platform
  pipe-buffer boundary.
- Expanded `workflow --help` into an operational map for building, observing,
  controlling, and auditing workflows.

## 0.10.3 — contextual help everywhere

- Added side-effect-free `-h` / `--help` handling for the top-level CLI and
  every command and nested subcommand, including workflow drafts, run history,
  approvals, actions, integrations, and strategy policy controls.
- Added a centralized command help tree so contextual help is consistent and
  intercepted before setup, provider discovery, state writes, or destructive
  command execution.

## 0.10.2 — cross-agent skill integration

- Added explicit `bullswarm integrate status|install|remove` support for Codex,
  Claude, and Grok. Installation registers one packaged `bullswarm` skill with
  all selected agents and writes concise marker-delimited global awareness
  rules; removal touches only Bullswarm-managed links and blocks.
- Added recoverable `integrate retire-legacy --yes` migration for the retired
  Claude `offload` skill. Detection is read-only and retirement always moves the
  old skill into `~/.claude/skills-archive/`.
- Added recursion-aware global guidance: a worker with `BULLSWARM_DEPTH` set
  performs its assigned task directly instead of casually spawning another
  swarm.
- Renamed the published agent skill from `bullswarm-setup` to `bullswarm` and
  documented single-task, zero-graph goal, fixed-workflow, observation, and
  integration paths together.
- Corrected README language so agent/time targets are advisory while graph
  expansion limits remain hard safeguards.

## 0.10.1 — initiated-time workflow history search

- Added `workflow runs --since <time> --until <time>` filtering against the
  workflow's initiation timestamp (`startedAt`), with an inclusive lower bound
  and exclusive upper bound.
- Added `--from`/`--to` and `--started-after`/`--started-before` aliases plus
  ISO timestamps, local dates, calendar keywords, and relative durations such
  as `7d`.
- Historical listing now falls back to `report.startedAt` when an older state
  record lacks its initiation timestamp, and JSON output reports the normalized
  range used for the audit.

## 0.10.0 — battle-tested advisory orchestration and agent activity

- Made `maxAgents` and `maxWorkflowSeconds` advisory planning targets instead
  of hard stops. Workflows can exceed them to finish required implementation
  and verification; structural graph-growth limits remain enforced.
- Removed implicit connector and generated-goal wall-clock timeouts. Delegates
  wait for natural completion unless an operator explicitly supplies a timeout,
  requests cancellation, or a definitive auth/quota failure is observed.
- Added compatibility migration for generated 0.9.0 goals carrying Bullswarm's
  former 900-second planner/action timeout defaults.
- Fixed adaptive completion policy, current-action metadata, provider routing
  history, usage aggregation, latest-worker verification, and truthful partial
  token/cost accounting found during the project-b battle test.
- Added connector-owned native JSONL event adapters for Codex, Claude, Grok,
  Command Code, and OpenCode. Workflows now retain and display the latest three
  semantic shell/read/edit/write/response actions for every active agent.
- Added conservative stall evidence: ten minutes without transport, parsed
  event, or semantic action activity is labeled `suspected_stalled` but never
  causes an automatic kill.
- Added a low-noise `workflow watch <id>` progress stream with semantic-change
  updates, heartbeats, last-three agent actions, and terminal per-attempt timing.
- Added optional durable `workflow steer <id> --message ...` guidance delivered
  only at the next planning checkpoint, never injected into an active worker.
- Captured runtime model IDs declared in provider event streams for more complete
  model/cost attribution, preserved Grok tool kinds across name-less updates,
  and enabled Claude's supported forwarded-subagent text stream.
- Taught planners to reuse clean full-suite evidence and isolate mutation/pre-fix
  experiments instead of redundantly or concurrently testing a changing tree.
- Expanded the offline suite to 224 tests. Real bounded CLI probes confirmed
  all five provider event formats, and an exact packaged OpenCode watch smoke
  passed argument injection, action normalization, final-output extraction,
  and the content gate together.

## 0.9.0 — resilient dynamic workflow routing

- Added cooperative `SIGTERM`/`SIGINT` handling, durable `interrupted` states,
  dead/stale owner reconciliation, and clean resume after interruption.
- Added capability-context filtering for model recommendations plus an explicit
  `strategy apply --yes` approval gate and TTL-based automatic refresh.
- Added setup-time worktree policy and strategy-autopilot choices.
- Added per-attempt routing reasons/candidate surplus to durable events, state,
  decision logs, and the printable workflow tree.
- Added top-level `runs` and `--version` aliases, complete `workflow goal`
  budget help, and correct phase/terminal display for completed runs.

## 0.8.0 — autonomous goals, model strategy, and auditable usage

- Added `workflow goal` for bounded observe-plan-execute loops without an
  upfront graph, including planner-owned expansion, completion policy,
  detachment, resume, cancellation, ordered events, and durable action and
  attempt ledgers.
- Added first-class `decide` and adversarial `verify` actions with strict JSON
  contracts, capability-aware routing, bounded retries/escalation, and hard
  expansion/dispatch/time limits.
- Added `strategy refresh/show/set-subscription/assign` to discover models from
  installed CLIs, combine connector-owned dated price/benchmark metadata with
  live quota surplus, and persist high/medium/low effort preferences.
- Added connector-owned model selection plus `--effort` routing for ordinary
  runs and workflow actions. Safety eligibility always overrides preferences.
- Added per-attempt agent/model, standard-read/cache-read/cache-write/output
  token estimates, API-equivalent cost, subscription-normalized quota, and
  honest partial totals when a provider omits model or usage data.
- Added `workflow tui <runId>` as a printable historical phase/action/attempt
  tree in both TTY and non-TTY environments, alongside JSON state/events.
- Expanded the offline suite to 195 tests. A fresh-home real-provider trial
  autonomously fixed and independently verified a failing Node fixture; a
  deliberately undersized dispatch budget also stopped truthfully rather than
  claiming completion.

## 0.7.0 — short run IDs + workflow runs

Workflow runs were opaque (`wf-mtapqmfm-ad9ba7` everywhere) and
there was no way to list or operate on past runs except by
file-system diving. v0.7.0 adds:

- **6-character short IDs** (Crockford-style 32-char alphabet, no
  `0/1/i/l/o` for visual clarity). Every new run gets a `shortId`
  on both `state.json` and `report.json`. The full `wf-...` runId
  stays the durable handle.
- **`bullswarm workflow runs ...`** sub-verb:
  - `runs` (default = ongoing only) — list with a `●`/`○` marker
  - `runs --all` — ongoing + historical
  - `runs --historical` — only historical
  - `runs --name <wf>` — filter by workflow
  - `runs --limit N` — cap result count
  - `runs show <id>` — dump `state.json` + `report.json`. Accepts
    shortId, full runId, or run-dir path.
  - `runs delete <id> --yes` — remove a run directory. Refuses
    ongoing runs without `--force`.
- **Resume by short ID**: `bullswarm workflow run <wf> --resume
  <shortId>` resolves the shortId to the full runId before any
  dispatch. Bogus tokens fail fast, before workflow load.
- **`isOngoing(runDir, state)`** helper: classifies a run as
  ongoing when `state.finishedAt` is unset AND `state.json` was
  modified within the last 90 s. After the 90 s window a run is
  treated as historical even if `finishedAt` was never written
  (e.g. process killed before terminal `persist()`).

### New files

- `src/workflow/short-id.js` — Crockford-style generator, resolver,
  `isOngoing`, `listRuns`
- `src/workflow/runs-cli.js` — `cmdRuns` dispatch
- `tests/workflow-runs.test.js` — 16 new tests

### Tests

- 16 new tests covering shortId generation, resolution, lock-free
  ongoing detection, list filtering, show, delete, and the resume
  pre-flight.
- Full suite is 147 green (131 prior + 16 new), stable across 3
  stress runs.
- Verified end-to-end by `cmd -p --yolo` against a real CLI
  installation: every step of the runbook passed.

## 0.6.0 — incremental workflow drafts (CLI builder)

The static `workflow run <file>` shape required every workflow to be
authored as a JSON file in advance. That's not "dynamic" — it's a script
of record. v0.6.0 introduces `bullswarm workflow draft ...`, a
sub-verb group that lets you build a workflow interactively from the
shell, one mutation at a time. Drafts persist under
`~/.bullswarm/drafts/<name>/` and are promoted to first-class
workflows (discoverable, runnable by name, validatable) the moment
they're created.

### New CLI surface

```
bullswarm workflow draft create <name> [--description ...] [--input k=v]...
bullswarm workflow draft show <name>
bullswarm workflow draft list
bullswarm workflow draft phase add <name> <phase>
bullswarm workflow draft phase remove <name> <phase>
bullswarm workflow draft step add <name> <phase> <step-id> --type run|fanout|verify [--lane ... --prompt ... --add-dir ... --pool ... --items-from ... --review ... --concurrency N --timeout N --on-error ... --step-template <json>]
bullswarm workflow draft step remove <name> <phase> <step-id>
bullswarm workflow draft step set <name> <phase> <step-id> <field> --value <text>
bullswarm workflow draft set <name> <field> --value <text>
bullswarm workflow draft validate <name>
bullswarm workflow draft export <name> <out-file>
bullswarm workflow draft delete <name> --yes
bullswarm workflow draft run <name> [--input k=v]... [--resume id] [--json] [--quiet]
```

- Every mutation re-validates immediately and persists the verdict on
  `meta.json.lastValidation`. `bullswarm workflow list` shows drafts
  with a `(draft)` tag.
- `bullswarm workflow run <draft-name>` and `workflow validate
  <draft-name>` accept a draft name the same way they accept a JSON
  filename — the new `workflowDirs()` entry `~/.bullswarm/drafts/`
  makes drafts first-class.
- `bullswarm workflow draft export <name> <file>` promotes a draft
  to a checked-in JSON for version control.
- Partial drafts (zero phases, or a phase with zero steps) are
  treated as BUILDING, not INVALID — the validator's
  `phases-must-be-non-empty` rule is downgraded to a warning during
  construction. Real schema violations (bad lane, duplicate step id,
  etc.) still return nonzero.
- `delete` requires `--yes` so a stray arrow-key can't nuke a draft.
- The `BULLSWARM_HOME` env var redirects drafts to a sandbox under
  any temp dir, so the same `autoSetup` flow agents use elsewhere
  works here.

### Tests

- 25 new tests in `tests/workflow-draft.test.js`. Two layers:
  module-level (no spawn) for every mutation, CLI-level (spawnSync)
  for the user-facing contract.
- Full suite is now 131 green (106 prior + 25 new).

### Files

- New: `src/workflow/draft.js` — storage, atomic writes, validation hook
- New: `src/workflow/draft-cli.js` — `cmdDraft` dispatch + flag parsing
- New: `tests/workflow-draft.test.js`
- Modified: `src/workflow/cli.js` (added `draft` sub-verb, drafts in
  `workflowDirs()` and `discover()`)

## 0.5.0 — gap-closure release

Workflow parity with Claude Code dynamic workflows plus deep-QA hardening.
All 10 gaps identified in the v0.4.0 audit are closed; 23 new tests
added; full suite is 105 green (82 prior + 23 new).

### Workflow runtime (R-numbered doctrine)

- **R4 — global concurrency limiter**: a real `Semaphore` (`src/workflow/semaphore.js`) is shared by every `runSingle` and every fanout worker. Per-fanout worker count is capped at `min(per-fanout, limiter.permits, items.length)`. A `step.blocked` event fires when items queue behind the cap.
- **R6 — recursion-guard propagation**: every workflow dispatch computes `childDepthEnv(parentEnv)` and passes it to `watchOnce`. The runtime asserts `assertDepthAllowed(coreState, parentEnv)` before each dispatch. A workflow that itself spawns `bullswarm` is refused at the core's depth limit instead of recursing forever. `src/lib/watch.js` now honors caller-supplied `opts.env` so the depth env actually reaches the child.
- **R7 — quarantine + decision log on workflow auth failures**: when a dispatch inside a workflow returns `quarantineHint: true`, the runtime calls `quarantinePool(state, poolName, why, now)` against the core state file and appends a `source: "workflow"` entry to the shared `decisionLog` so `bullswarm health` and `pools` see workflow runs. The live `pools` view is updated so the next dispatch in the same run does not re-select the benched pool.
- **R8 — burst-gate exclusion in workflows**: `preparePools` now drops any pool with `burstGate === true` (5h ≥ 90 %), matching the single-run path.
- **R10 — fingerprint-aligned fanout resume**: every fanout result is now stamped with `sha1(JSON.stringify(item)).slice(0,12)`. On resume, items are matched by fingerprint first; positional alignment is a fallback for state.json from prior versions. Reordering, adding, or removing items no longer breaks resume.
- **R9 — outputText truncation**: `recordOutput` caps `state.outputs[id].outputText` at `OUTPUT_TEXT_CAP_BYTES = 64 KB`. The on-disk outFile always holds the full transcript. Persisted state.json is now bounded.

### New step type: `verify` (skeptic)

- Adversarial review of a prior step. Schema: `{ type: "verify", review: "outputs.<prior>.outFile", lane, prompt?, timeoutSec? }`. The runtime reads the prior outFile, inlines it into a structured prompt asking for `RETURN ONLY {"ok": <bool>, "concerns": [...], "summary": ...}`, dispatches through the standard pool-routed pipeline, and parses the first JSON object in the response. Step is `ok:true` only if dispatch verifies AND the JSON `ok` is `true`. The parsed `verify` object is recorded on `state.outputs[id].verify` so downstream steps can reference `concerns` and `summary`.
- Validated: `review` must resolve to a known prior outFile or a declared input; `inputs.<k>.required` is now type-checked and runtime-enforced.
- See `workflows/verify-and-cap.json` for an end-to-end example.

### New settings

- `settings.maxAgents` — hard cap; a step that would push dispatch count past the cap fails with `why: "spend guard: maxAgents=... reached"`.
- `settings.warnAtAgents` — advisory; a `workflow.large` event fires once when the threshold is crossed. TUI renders it as `⚠ Large workflow: N dispatches ≥ threshold M`.
- `settings.concurrency` is now validated to be `≤ 16`, matching Claude Code's runtime cap.
- `inputs.<k>.required: true` is now a hard pre-flight refusal. `runWorkflow` throws `required input "<k>" missing` before any dispatch.

### New runtime events

- `item.skipped` — emitted by fanout resume; was dropped silently in TTY mode. Now rendered as `⏭ <stepId>[i]   ok from previous run (resume)`.
- `step.blocked` — emitted when items queue behind the global cap; rendered as `⋈ N item(s) queued behind concurrency cap in <stepId>`.
- `workflow.large` — emitted once when the dispatch threshold is crossed.

### CLI

- `BULLSWARM_HOME` env var now overrides the workflow CLI's `BULLSWARM_DIR` (previously hardcoded to `~/.bullswarm`). Matches the meter registry.
- `--input k=v` accepts JSON-encoded values so arrays and objects can be passed: `--input 'items=["a","b"]'`. The legacy string form is unchanged.

### TUI

- `item.skipped`, `step.blocked`, and `workflow.large` are all rendered in human mode (previously `item.skipped` was TTY-invisible).

### Tests

- 23 new tests in `tests/workflow-gaps.test.js`, one per gap closure.
- 105 total tests, all green, no network, ~1 s.

### Files

- New: `src/workflow/semaphore.js`
- New: `tests/workflow-gaps.test.js`
- New: `workflows/verify-and-cap.json`
- New: `CHANGELOG.md`
- Modified: `src/workflow/runtime.js`, `src/workflow/runner.js`, `src/workflow/validate.js`, `src/workflow/tui.js`, `src/workflow/cli.js`, `src/lib/watch.js`
