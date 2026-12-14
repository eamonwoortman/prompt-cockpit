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

MVP1-MVP5 shipped (session in a browser, plan/rewind/`@`/diffs, reconnect, live stats, Grok backend, cross-session `/ask`). Codex is a full third provider as of 0.1.7: rewind, native MCP and plugin controls, live model discovery, and plan quota all work, and its remaining gaps (thinking budget, project-scoped always-allow) are ones the CLI itself does not offer. 0.2.1 adds multiple Claude accounts and Claude/Codex quota in the launcher. 0.4.0 adds Antigravity as the fourth provider, over `agy acp`; it has no rewind, thinking budget, or project-scoped always-allow. MVP6-MVP7 (Windows-hosted sessions over SSH, phone approvals) are not started.

See `tests/README.md` for automated vs hand-verified coverage, and `backlog.md` for open follow-ups.

## License

MIT - see `LICENSE`. Use at your own risk.
