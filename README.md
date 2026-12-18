# Prompt Cockpit

A local browser UI for driving a Claude Code, Grok, Codex, or Antigravity session against a project folder. You pick a provider and a directory, type in the compose box, and the cockpit renders the stream, tool calls, diffs, and a live cost/token strip. It talks to the CLIs over their APIs. It does not wrap a terminal.

![Prompt Cockpit session view with live cost graph](docs/screenshot.jpg)

## What you need

- **Node.js 22.15.0 or later**
- At least one logged-in coding agent on this machine:
  - **Claude**: [Claude Code](https://docs.anthropic.com/en/docs/claude-code) installed, then `claude login`
  - **Grok**: the `grok` binary on `PATH` (or set `GROK_BIN`), then `grok login`
  - **Codex**: the [Codex CLI](https://developers.openai.com/codex/cli/) on `PATH` (or set `CODEX_BIN`) and signed in
  - **Antigravity**: the `agy` binary on `PATH` or in its default install folder (or set `AGY_BIN`), signed in
- The cockpit does not store API keys. It drives whatever login the CLI already has.

The server binds to `127.0.0.1` only. Do not expose it to the network.

## Run

```
npm install   # first time only
npm start
```

Open the URL printed in the console - `http://localhost:4317/?op=<KEYSTRING>` - not the bare `localhost:4317`. The `op=` value is a per-process operator token; the page reads it once, stores it in `localStorage`, and strips it from the address bar. Without it, `/api/*` calls come back `401`. Set `PORT` if 4317 is taken (`PORT=4318 npm start`).

**If you already have a clone from before 0.1.5:** commit history on `main` was rewritten to scoped-commit messages. Sync with `git fetch origin && git checkout main && git reset --hard origin/main` (rebase or drop any local branches based on the old commits).

## First session

1. Choose **Claude**, **Grok**, **Codex**, or **Antigravity** in the launcher.
   Claude uses its default login folder automatically (`CLAUDE_CONFIG_DIR` when set, otherwise `~/.claude`). Its **Subscription** dropdown shows account usage when available and remembers the last choice in this browser. Codex also shows its signed-in account's quota.
2. Point it at a project folder (type a path, pick a recent one, or Browse).
3. Optionally name the session (needed later if another session will `/ask` it) and pick a model. Leave the model on Default to use the CLI's usual one. Claude's, Codex's, and Antigravity's model lists are read live from the CLI, so they reflect whatever that install actually offers; Grok uses a built-in list.
4. Click **Start**.
5. Type a prompt and send. Approvals (plan exit, gated tools) show up as a banner above the compose box.

**Resume** lists past sessions for the selected provider. **Start** resumes live; **View** opens the transcript read-only.

Claude's resume list, model discovery, history, and exports use the selected subscription. A running session keeps that account through reconnect, reset, and rewind; sessions on both accounts can run together. The account is shown in the session header and session list.

## Claude account configuration

Add extra Claude login folders to `~/.prompt-cockpit/settings.json`, alongside
any other Cockpit settings already there. With no `claudeSubscriptions` key,
or an empty array, only the default account is used.
Additional folders are never guessed from their names.

```json
{
  "claudeSubscriptions": [
    { "id": "gmail", "label": "Gmail", "configDir": "~/.claudegmail" }
  ]
}
```

To set up a second account step by step:

1. Log in once with that folder: `CLAUDE_CONFIG_DIR=~/.claudempg claude`, then `/login`.
2. Add an entry to `claudeSubscriptions` as above (an existing `~/.claudempg` folder works as-is).
3. Restart Cockpit, then pick the account in the launcher beside **Default**.

If an account is missing from the picker, the key is absent from the settings
file, or the file is invalid JSON (the default account still works either way).

Each entry adds a choice beside **Default**. `id` must be unique (`default`
is reserved); `label` is optional and falls back to the ID. `configDir`
accepts an absolute path, `~/` (or `~\`) for your home folder, or a path
relative to the settings file. Each directory must already have its own
Claude login. Cockpit uses that saved login rather than inherited API keys
or OAuth tokens.

Subscription options include percentages already used, such as
`Gmail - 42% 5h (resets 04:50PM), 71% 7d (resets 2026-10-05)`.
Claude and Codex quota snapshots are shared across all sessions and launcher
tabs on the server. Completed turns and the launcher both go through it: a
value under 60 seconds old is reused, otherwise it is refreshed. Concurrent
requests are combined, so another session's fresh value prevents an upstream
request. The launcher polls every minute while visible. A refresh reuses a live
session's CLI for that account when one exists and otherwise starts a short
zero-turn CLI (no model request), so quota shows even before an account's
first turn or right after a server restart. Grok reports a weekly usage
pool (no 5-hour window), shown on the 7d quota chip. Antigravity quota comes
from `agy usage`; for each window the cockpit shows the most used pool.

`COCKPIT_SETTINGS_FILE` can point to a different settings file. See
[`cockpit-settings.example.json`](cockpit-settings.example.json) for a complete
example. Refresh the launcher after editing the file; account IDs and folders
used by running sessions should stay in the config until those sessions close.

Tabs using different providers can run at the same time. A session keeps the provider it was started with, and transcripts can only be resumed by their original provider.

## Once you are in a session

- **Mode cycle** (Shift+Tab on the compose box, or the mode control) - default / plan / accept-edits and the rest of the CLI's modes.
- **Rewind** on a user turn - opens a new session forked at that point. The original stays. Claude can also revert files when this process started the session fresh. Grok is conversation-only (files on disk stay as they are). Codex forks through the selected completed turn, including its response; files on disk stay as they are. Codex requires a CLI with `thread/fork.lastTurnId` support. Antigravity sessions do not support rewind.
- **`@`** in the compose box - file autocomplete in the project.
- **Cost strip** - spend, tokens in/out, cache hit rate, context used. Grok, Codex, and Antigravity have an effort picker instead of Claude's thinking-token budget.
- **Diff** - the header button shows uncommitted workspace changes in the detail pane's Changes tab. Click a line number (Shift-click for a range), then **Add to prompt** to quote those lines in your next message.
- **Plan usage** - the header button shows each account's 5-hour and weekly quota where the provider reports it, one row per account, with reset times and a countdown (hover for the full date). A vertical tick on each bar shows how much of the window has elapsed: a fill left of it is under an even pace (hover the bar for the position). Quotas are re-read every 5 minutes while the tab is open; **Refresh** reads them again sooner. Each row also has a small chart of the requests over the last 7 days (today on the right), counted from local session files (this machine only).
- **Tab title** - the browser tab shows a state emoji plus the session name (or the folder name if you haven't named it): 🔔 an approval or question is waiting, ❗ a turn finished while the tab was unfocused, 🔄 running, ❌ error. Idle has no emoji. The rename dialog can also mark a session as via SSH, which appends 📶.
- **Tool-call visibility** (Settings > Display) - Show all, Hide successful (keeps groups that are running or have a failed call), or Hide all. Per browser. The "Show tool calls" button in the activity bar reveals hidden groups so you can still open a call in the detail pane. Approvals, questions and errors always show.
- **Chain** - continue a session's work in a new session on another provider or Claude login folder, from **Chain to...** in the activity bar or automatically when a session hits a rate limit. Settings > Project holds the choice ("When a rate limit hits": Do nothing, Wait and resume, Ask me to chain, Chain automatically), an ordered chain list of your accounts (for example Claude account 1, Claude account 2, Grok, Codex), and the options below; all of it is stored per folder. A hop goes to the next account in the list, never back, and every account is used at most once, so when the list runs out the chain stops (and says so). The new session starts in the same folder at the target's default model and effort, and a text summary of the conversation (about 32k characters, newest first) is sent as its first message. It includes your messages, the replies, and one line per tool call, so shell commands and file paths go to the target provider; tool output and thinking are not carried over. The original session stays open and idle.
  - **Overnight use:** with Chain automatically, the chain waits for you to be away. While you are using the cockpit a limit only shows a "Chain to ... now" button, and it chains on its own once you have been idle for the set number of minutes (default 10) or you tick **I'm away now** in Settings > Project (temporary, global, shown only with Chain automatically). Pick the permission mode for chained sessions (same as the source, default, accept-edits, bypass and so on): with the default, an unattended chain stops at its first edit and waits for you. The chain log (Settings > Project > Show log, stored in `.claude/cockpit-chain-log.jsonl`) records every limit, hop, skip and stop.
  - **Detection:** Claude reports a rate limit directly. Codex reports the cause of a failed turn (usage limit or rate limit) in its app-server protocol, which the cockpit reads. Grok and Antigravity failures are matched on their error text against common limit phrases; that wording is not yet verified against either real CLI, and the log keeps the raw text so the match can be tightened. Antigravity's "Individual quota reached ... Resets in 2h19m1s" message is also read from a reply that starts with it, and its countdown sets when auto-continue fires.
- **`/ask Name: …`** - send a task to another named session in the same folder. The answer comes back as a queued turn.
- **Command checks** (Settings > Server) - server-wide checks on shell commands. Some block with a reason the agent can act on (`sed -i`, heredocs that write files, sleeps of 30s or more, and a whole-drive `find`, which is off by default); others ask you first (discarding git work, `git add -A` / `.`, killing processes by name, force push). The git pull guard on the same tab blocks `git pull` and `git fetch` without `--no-recurse-submodules`. Codex, Grok, and Antigravity commands are checked only when they ask Cockpit to approve them. The checks read command text, so scripts, aliases and shell variables can get past them.
- **Stop** - queued prompts that Stop discards are put back in the compose box (delegated `/ask` prompts are not).

Settings (gear) covers MCP servers, plugins, permission rules, and UI prefs. On Grok, MCP/plugin toggles go through the Grok CLI (`grok inspect` / `grok mcp` / `grok plugin`) and may need a new session before the agent picks them up. On Codex, current app-server builds provide native MCP/plugin status and config writes; plugin changes are shown immediately but take effect for a new session. On Antigravity, the toggles go through `agy mcp` / `agy plugin` and may also need a new session.

## Status

MVP1-MVP5 shipped (session in a browser, plan/rewind/`@`/diffs, reconnect, live stats, Grok backend, cross-session `/ask`). Codex is a full third provider as of 0.1.7: rewind, native MCP and plugin controls, live model discovery, and plan quota all work, and its remaining gaps (thinking budget, project-scoped always-allow) are ones the CLI itself does not offer. 0.2.1 adds multiple Claude accounts and Claude/Codex quota in the launcher. 0.4.0 adds Antigravity as the fourth provider, over `agy acp`; it has no rewind, thinking budget, or project-scoped always-allow. MVP6-MVP7 (Windows-hosted sessions over SSH, phone approvals) are not started. Auto-pilot and the Superagent view (below) are shipped on the `feature/superagent` branch.

**Auto-pilot** (scheduled unattended sessions). A pilot is a saved configuration
plus a schedule; each firing starts a *new* session in a configured folder,
sends one stored prompt, runs under a chosen permission mode, and is
force-closed when the work is done. Configured from the header's Auto-pilot
pane (Pilots and Logs tabs); notifications for anything needing a human land in
the bell beside it. A global daily spend cap (it also counts what runs still in
flight have spent), an optional per-run spend cap that closes a run once its
live cost reaches it (`runCostCapUsd` via `POST /api/autopilot-settings`, off
by default; such a run is logged as timed-out with the reason), and a per-pilot
failure back-off (auto-disable after 5 consecutive failures) are the guard
rails. A new pilot is saved switched off; turn it on in the list once you have
checked it. A pilot whose provider's default account is hidden in Settings >
Server > Accounts is skipped. On Claude, a pilot can optionally auto-answer the
agent's own `AskUserQuestion` prompts by taking the recommended option.

**Run gates are shell commands.** A gate runs its command in a shell in the
project folder before every firing, outside permission modes and command
checks. The form asks you to confirm a new or changed gate command, showing it
in full, and the API refuses one without `gateConfirmed: true`. That flag only
catches a client that skipped the confirm step: anything that can read
`~/.prompt-cockpit/operator-token` (any process running as you, an agent with
Bash included) can still set it.

![Pilots pane](docs/autopilot/pilots.png)

Pilot cards show the next run, agent and mode, folder, a run-history strip and spend; the Logs tab groups every run by day (`docs/autopilot/logs.png`, `docs/autopilot/new-pilot.png`).

Four limitations, by design or by available signal:

- **Pilots do not run while the cockpit is down.** They live and die with the
  process - there is no OS cron registration, deliberately. "Cron" invites the
  opposite assumption, so: closing the cockpit stops every pilot.
- **The spend cap is best-effort.** `costForUsage` returns `null` rather than
  guessing for a model with no pricing entry, so runs on an unpriced model
  contribute nothing to the total and can carry it past the cap. The pane says
  so when it happens.
- **The stall timeout is a runaway backstop, not a hang detector.** Only
  `sdk:message` events advance the progress counter, so a single long tool call
  (a build, a test suite, an `npm install`) looks identical to a hang. The
  default is 60 minutes for that reason; anything shorter force-closes healthy
  runs.
- **Rate-limit back-off is best-effort.** The signal is polled and
  self-clearing, so a short limit window can be missed entirely.

Unattended agents in `acceptEdits` or `bypassPermissions` on a timer means
unsupervised writes to real repositories. Run-now, the run log, the visible
pane and the failure auto-disable are the mitigations; the git-commit-guard
covers only its own narrow case.

See `tests/README.md` for automated vs hand-verified coverage, and `backlog.md` for open follow-ups.

## Superagent view (Plan 6)

The **Superagent** button in the header opens a separate tab (`/?view=superagent`) for the superagent supervisor: you give it an idea and one or more git folders, and it runs the job's workflow (the default **Feature** brainstorms, writes a spec and plan, implements and tests; **Troubleshooting** diagnoses and fixes a bug, see Plan 7 below) and stops at **ready to try**, in a worktree per folder or in the folder itself when it is marked in place, with a router picking retries. The tab lists jobs, shows phases, branches, tasks, attempts and artifacts, and puts anything that needs you (a question, a ready-to-try job, a stuck job) in a pane on the right. The job controls are **Accept**, **Stop job** and, on a stuck job, **Retry**, which runs the stuck step again: its earlier failed attempts stop counting toward the caps, and the next attempt continues from the last one's `handoff.md` (when it wrote one) and gets the optional note you typed as an instruction. An answer, Accept or Retry sent from a view that is out of date (the job has since moved on to another question or state) is refused rather than applied to what the job needs now. The bell beside the button lists jobs that need you, and with browser notifications enabled a new entry produces one notification across all open tabs, and none again after a Cockpit restart. Clicking an entry focuses the Superagent tab and selects the job without reloading it, so a draft answer or New job form survives.

![Superagent job ready to try](docs/superagent/job-ready-to-try.png)

A failed step goes to the router first; when the attempt cap is reached the job stops as **stuck** (`docs/superagent/job-stuck-router.png`).

- **One owner per machine.** The first Cockpit to start takes `~/.prompt-cockpit/superagent/owner.lock` and runs the supervisor. A second Cockpit's tab says `Superagent is running in the Cockpit on port <N>` and links to it; it has no read-only view of its own.
- **Worker sessions are watch only.** Open one from an attempt's **open** link to watch it. The server refuses its session actions, such as mode changes or interrupting, and closing it (403 `ERR_WATCH_ONLY`), and answers typed input, queue changes and delegation on its socket with a `cockpit:watch-only` frame instead of acting on them, because anything you typed would become part of the attempt the code then judges.
- **Each repo once per job.** Naming the same repository twice in one job is refused (`ERR_DUPLICATE_REPO`). Separate worktree jobs on the same repository are allowed; each works in its own worktree and branch. A folder used in place belongs to that one job until it finishes (`ERR_FOLDER_IN_USE`).
- **The router needs an `apiKeyHelper`.** Without one in `~/.claude/settings.json` the router is off (the view says `Router off: no apiKeyHelper`) and failed attempts get the code-only retries. The router reads none of your settings files except that helper and the file's `env` block (so a gateway `ANTHROPIC_BASE_URL` set there applies to it too).
- **Keep `COCKPIT_HOME` short on Windows.** A long path makes every job fail with `ERR_PATH_TOO_LONG`. Jobs and worktrees live under `<COCKPIT_HOME or home>/.prompt-cockpit/superagent`.
- **Spend, Inspect and Retrospective.** The job pane shows a workflow timeline, per-attempt cost and tokens, and a Spend card (total, by stage, by task, and by model, with router decisions as their own rows) read from Claude's transcripts; an unpriced model shows "not available" and a partial figure "at least $X". **Inspect** on an attempt opens its transcript (a live attempt opens the watch tab). Artifacts are kept as snapshots in the job folder, so one a worker later deleted still opens, marked as such. **Retrospective** on a stage or attempt starts a normal Claude session in Cockpit's own repo with a snapshot of that run's transcripts and artifacts, to review the prompts, workflows, skills and plugins that produced it; it opens in a new tab and costs a real session.
- **Workers run unattended, so the first job asks you once.** Workers run in a permission mode that asks nothing for Bash, file edits and other ordinary tool calls (`workerPermissionMode`, default `auto`); the job's worktree isolates git state, not the machine. Until you agree, creating a job is refused (`ERR_UNATTENDED_NOT_ALLOWED`) before any folder is touched, and the New job dialog shows the warning with an **I understand** box; ticking it and creating the job saves `allowUnattendedWorkers: true` to the superagent `config.json`, and you are not asked again.
- **Spend cap per job.** `budget.perJobUsd` in the superagent `config.json` (`defaults` or `projects[<path>]`; `null`, the default, is no cap) limits what a job may spend: its workers' transcript spend plus its router calls, unpriced models counting as $0. A launch or router call at the cap, or a running attempt that passes it, makes the job **stuck** with `budget` (the attempt is stopped, which counts toward no cap); raise or clear the cap in `config.json` and press Retry, which rereads the file.
- **Hidden accounts.** Workers run on Claude's default account; while it (or Claude) is hidden in Settings > Server > Accounts, every launch makes the job stuck with `account-hidden` until you show it again and press Retry.
- **Not in the view yet:** pause/resume and editing the spend cap from the tab. Each is listed with its later plan in `backlog.md` under "Superagent - planned for later plans".
- **Not probed with a real model in this plan.** `tests/superagent-view-fixture.manual.mjs <cockpitHome> <repoDir>` seeds six jobs into a temp home and checks that nothing would launch before you run a Cockpit on it.

## Superagent workflows and in-place folders (Plan 7)

**Choosing a workflow.** The New job form has a **Workflow** select. **Feature** is the default flow (brainstorm, spec, spec review, plan, plan review, implement, test, accept; the stand-in that answers the brainstorm now runs Sonnet instead of Opus). **Troubleshooting** reproduces a bug, writes a diagnosis, has it reviewed (up to 3 rounds), fixes with a failing test first, verifies and stops at accept, with no human checkpoint before accept; it still stops for you on a bug it cannot reproduce or a reviewer blocker the verifier confirms. An invalid workflow file is listed greyed out with its first error. A `workflow` in `config.json` (also per project) pre-selects one; an unknown or invalid one falls back to `feature` and the form says why. A job keeps the workflow it was created with, so editing or deleting a file never changes a running job. A workflows folder Cockpit cannot read is listed as one invalid entry and the other workflows still load. **Create** waits until the list for the current primary folder has loaded (`Wait for the workflow list to load.`), so a job never silently gets the default instead of your choice.

**Writing one.** A workflow is a JSON file with `format: 1`, an `id` (letters, digits and `-`, up to 24 characters; `config-pipeline` is reserved), `name`, `description`, `artifacts`, `phases` and optional `roles`. Put it in `<COCKPIT_HOME or home>/.prompt-cockpit/superagent/workflows/` (global) or `<primary folder>/.superpowers/superagent/workflows/` (project); the shipped ones are in `workflows/`. The project source beats global, which beats built-in, by `id` (ignoring case, so `Feature` overrides `feature`, and `fix` and `Fix` in one folder are duplicates); a broken override is shown as invalid and still hides the lower one rather than being replaced by it. `artifacts` maps each key the phases use to a path inside the repo; only `{slug}` and `{date}` may appear in it, paths must be unique, and `.git/`, `.superpowers/superagent/` and the generated review and task report paths are reserved. `phases` uses the five kinds `author`, `brainstorm`, `review`, `per-task` and `human`; the last phase is `human`, there is at most one `per-task` and one `brainstorm` phase, and an `author` phase with `"test": true` (at most one, directly after the `per-task` phase when there is one) sends its failures back into the `per-task` phase. A role's prompt is `<primary folder>/.superpowers/superagent/prompts/<role>.md` if present, else the role's `prompt` file (relative to the workflow file and inside its folder; an absolute path or `..` makes the workflow invalid), else the shipped `prompts/superagent/<role>.md`, so a custom workflow can reuse every shipped role by name. A role's model comes from the built-in defaults, then the workflow's `roles.<role>`, then `config.json` `defaults.models`, then the project's `models`; the engine roles `verifier`, `stand-in` and `router` are set in `config.json` only. A recorded workflow prompt file that is deleted before a launch makes the job `stuck` with `prompt-missing`. The `pipeline` key in `config.json` still works as a workflow called `custom (config.json)` but is deprecated in favour of a global workflow file.

**In-place folders.** Ticking **Use this folder directly (no new worktree)** on a folder row makes the job switch that folder to its own `superagent/<slug>` branch with `git switch -c` and work there, instead of creating a worktree (a worktree of a very large repo can take about an hour). Don't work in the folder while the job runs. Workers are told the folder is your own checkout (`inPlace` on their job card) and must not run `git clean`, `reset --hard`, `stash` or tree-wide `checkout`/`restore` there, switch branches or create worktrees; nothing enforces this, since `auto` mode does not route Bash through the permission check. Your own uncommitted and untracked changes may stay in the folder: they carry over onto the job's branch, their paths are listed on the workers' card (`pendingChanges`, at most 200), and workers are told to stage only their own files by explicit path and never touch yours (also prompt-only, so check the job's commits before you accept). The create is refused with nothing touched when the folder has a detached HEAD or a rebase, merge, cherry-pick or bisect in progress (`ERR_FOLDER_BUSY_GIT`), is used by another job that is not finished, in place or as the origin of a worktree (`ERR_FOLDER_IN_USE`), or is still on a `superagent/*` branch from an earlier job (`ERR_FOLDER_ON_JOB_BRANCH`; a worktree job from such a folder is refused too). Provisioning checks again right before the switch, adds the job's ledger directory to the repo's local `info/exclude` (it writes no `.gitignore`) and verifies it is ignored. Before every worker launch the folder must still be on the job's branch with no git operation in progress; otherwise nothing launches and the job shows a **paused** `folder-changed` notice with what was found, and it continues by itself once you switch the folder back; if the folder comes back in a different bad state (say on the branch but mid-merge) the notice changes to the new problem, which shows as a new bell entry. That pause is not counted toward any attempt cap. After the job (done, stopped or failed) the folder stays on the job's branch for you to review; Cockpit never switches it back, and it does not detect your own sessions in it.

## Superagent job modes, templates and merge on accept

![New job](docs/superagent/new-job.png)

**Modes.** The New job dialog picks a mode: **Automatic** (unattended, asks only when blocked), **Semi-Automatic** (you chat with the worker in the workflow's creative stages, such as brainstorming, and the rest runs unattended) or **Guided** (Semi-Automatic plus a checkpoint after every stage where you can continue or send feedback). A live stage shows a **Your turn** entry with Hand over; the worker's questions appear one at a time, and the visual companion, when one is running, appears beside it. A workflow that has no creative stage cannot run Semi-Automatic.

**Starting a job.** *Recent ideas* and *Template* pre-fill the form. A template is a Markdown file with optional front matter (`name`, `title`, `workflow`, `mode`, `inPlace`, `commitTests`) in a `templates/` folder, managed from the Superagent **Settings** dialog, which also lists the folders Cockpit reads your own workflows, prompts and templates from. The idea field takes pasted or dropped images, text files and PDFs (at most 10, 10 MB each); workers open them with Read.

**Accepting.** Job artifacts stay in a git-ignored ledger, not in your commits. Tests are not committed unless **Commit tests** is on (a switch on the job, changeable while it runs; if a worker's commit is rejected only because it contains test files you can allow it and accept the result). Accept can rename the branch to your project's template (`feature/<description>`, `bugfix/<ticket>-<description>`) and, with the **Merge into <parent> and push** checkbox ticked, merge it into the branch it started from; a push that fails keeps the job accepted with the merge and branch intact. The parent is pushed only when it matched its upstream before the merge: if it already had commits of yours that were not pushed, it is merged but not pushed (they would have gone out with the job), and the Branches card says so. A conflict goes to a merge agent; when it has resolved the conflicts the job comes back to **Ready to try** with the resolution (the files it resolved and **View resolution**, each commit against git's own conflicted re-merge, `git show --remerge-diff`), and nothing is merged or pushed until you accept again with merge ticked.

**Home page.** The launcher groups past sessions by day and folder, shows each Superagent job as a card with a stage bar (your own sessions in its worktree sit inside it), lists live sessions under **Running now**, and shows `/command` messages as pills.

## License

MIT - see `LICENSE`. Use at your own risk.
