# Changelog

All notable changes to this project are documented here.

## [Unreleased]
- Auto-pilot: scheduled unattended sessions, with a Pilots and Logs pane, a daily spend cap and failure back-off
- Superagent: a tab that runs a job (brainstorm, spec, plan, implement, test) through a workflow in git worktrees, with Automatic, Semi-Automatic and Guided modes, templates, attachments and merge on accept
- Home page: sessions grouped by day and folder, job cards with stage bars, Running now, and command pills
- Superagent: accept never pushes a parent branch that already had unpushed commits; a merge agent's resolution comes back to Ready to try for review before it is merged and pushed
- Superagent: the first job asks for a one-time opt-in to unattended workers; an optional per-job spend cap (`budget.perJobUsd`) stops a job, and a hidden Claude default account blocks launches
- Auto-pilot: new pilots start switched off, a new or changed run gate must be confirmed, an optional per-run spend cap, the daily cap counts runs in flight, and pilots on a hidden account are skipped

## [0.4.1]
- Antigravity: auto-continue after a rate limit is now available, including
  after an individual quota hit (the Resets in countdown is read from the
  quota reply or error)
- Antigravity: Plan usage counts requests from agy transcripts instead of
  showing "None recorded"
- Changes tab: files are grouped in a collapsible folder tree with rolled-up
  edit and line totals
- Accounts: Settings > Server can hide providers and accounts everywhere
  (launcher, plan usage, stats, auto-chain); running sessions keep working
- Plan usage: the request chart covers a rolling 7 days ending today, and
  quota bars mark the even-pace position
- Stats: a Claude projects folder shared between accounts is counted once,
  with usage credited to the session-owner account
- Pricing: gpt-5.6-sol and the gpt-5.6 alias updated; gpt-6.3-astra added
- Session list: a signed-out page no longer shows "undefined sessions"
- Windows launcher: stops orphaned servers from holding the port, replaces
  only this repo's server, and passes its exit code through
- Codex on Windows: the first PATH directory wins, so npm codex.cmd beats a
  later codex.exe
- Dependencies: Claude Agent SDK 0.3.351

## [0.4.0]
- Antigravity: new fourth provider (`agy acp`), with resume and transcripts,
  live model list, effort picker, plan quota, and MCP and plugin toggles. No
  rewind, thinking budget, auto-continue or project-scoped always-allow
- Terminal: a new view in the side pane shows each session's command output
- Server console: press v to check for CLI and SDK updates; CLIs that are not
  installed are left out, and the static update line at startup is gone
- Settings: the gear button is available on the launcher screen
- Command checks: the git add -A check is now off by default; saved choices
  are kept
- Effort: dropdowns with named levels only offer those the selected model
  supports
- Requires Node.js 22.15.0 or later
- Dependencies: Claude Agent SDK 0.3.337

## [0.3.4]
- Command checks: Cockpit blocks or asks before risky shell commands (sed -i,
  heredoc file writes, discarding git work, git add -A, kill by name, force
  push, long sleeps, whole-drive find). Each has its own switch in Settings >
  Server; all are on by default except the whole-drive find check
- Git pull guard: git pull and git fetch without --no-recurse-submodules are
  blocked, with a popup (on by default)
- Claude: in auto mode, a call refused by a safety check is now put to you for
  approval
- Stop: queued prompts that are dropped come back to the compose box
- Queued prompts appear in the transcript when their turn starts, not when sent
- Plan usage: one compact row per account, with a Monday-to-Sunday chart of
  this week's requests
- Grok: a git push is still put to you after the commit guard has checked it
- Settings: checkboxes on the Server tab are left-aligned, and each command
  check has a ? explanation

## [0.3.3]
- Plan usage: new header button and Settings tab with 5-hour and weekly quota
  per account, reset date and time with a countdown, and the Claude usage
  report on demand
- Diff: the Diff button opens the detail pane's Changes tab instead of a modal;
  click or Shift-click line numbers and add the excerpt to the prompt
- Stats: usage history is split into Activity and Cost by model views, with a
  daily token chart by provider; account limits moved to Plan usage
- Settings: font, text scale, reading size and line spacing options
- Tab title: sessions can be marked as via SSH in the rename dialog
- Reset and Close session no longer add a browser confirm popup after the
  second click
- Compose: pasting text that contains @ no longer opens the file picker
- Dependencies: Claude Agent SDK 0.3.335

## [0.3.2]
- Root folder guard: Claude, Codex and Grok sessions can no longer create a
  folder at the root of a Windows drive; the denial reason goes back to the
  agent so it can retry elsewhere
- Codex: live command output streams into the detail pane
- Codex: /compact now works (the Compact button was a no-op)
- Codex: retryable errors and async question messages show in the transcript
- Codex: sessions resume after a usage limit resets; Git guard denial reasons
  reach the active turn
- Grok: weekly usage pool shown in the launcher and sessions (7d chip)
- Grok: the cockpit MCP server is passed to Grok sessions, so ask_session
  works there; a JSON-RPC Internal error keeps its real cause (e.g. 402)
- Sessions that end show readable text (e.g. exhausted balance) instead of a
  stack
- ask_session: only true cycles are refused; asks queue behind busy targets
  and are released when the caller disconnects
- Update check: launcher dialog when a newer Claude, Grok or Codex CLI is
  available, with a copy button and 1 day / 1 week snooze that survives restart
- Git guard: wrapped commits (powershell -Command, bash -c) are validated;
  blocks explain why
- Compose: typed text stays in the box when a send is not delivered
- UI: bypassPermissions is last in the mode cycle; Reset and Close session
  need a second click; approval banner and transcript have ARIA roles
- UI: Compact, Copy reply and Export .md moved to the agents bar row; header
  shows the Prompt Cockpit logo
- Pricing: gpt-6.2-sol and gpt-6.2-astra added; verified dates refreshed
- Dependencies: Claude Agent SDK 0.3.330

## [0.3.1]
- Chain: the full transcript goes to the new session as a private temp file
  (tool results capped); the first message is a pointer plus the last
  exchange. Falls back to the inline recap if the file cannot be written
- Chained sessions open in a new browser tab; the source tab stays put
- Chain: the auto permission mode carries over reliably, applied after the
  provider reports its own init
- Chain: "I'm away now" checkbox in Settings > Project replaces the Away
  button in the activity bar; Report state moves to a Diagnostics row
- Codex: rate-limit reset time shown when a 5h or 7d window is exhausted;
  auto-continue enabled
- Codex: MCP tool-call approvals show Allow and Deny instead of being declined
- Sessions can ask each other with the ask_session and list_sessions MCP tools
- Settings: checkbox to hide the built-in ListAgents and SendMessage tools
  (new Claude sessions)
- Launcher: one provider:account dropdown replaces the separate provider and
  subscription selects; the last pick is remembered
- /ask: backspacing the command keeps the picker open; Tab brings the name back
- Tab title: the state emoji is the favicon and the title stays clean
- Stats panel: session cost rounds up to the next cent
- Git guard: titles accept comma-separated scopes; blank lines between bullets
  are rejected with the fix explained
- Pricing: gpt-6.1-terra added to the Codex table
- Dependencies: zod declared as a direct dependency; lockfile refreshed for
  hono and @hono/node-server

## [0.3.0]
- Chain: continue a session in a new session on another provider or Claude
  login folder, from "Chain to..." or automatically on a rate limit
  (Settings > Project; per folder). A text summary of the conversation is sent
  as the first message; the original session stays open
- Drop and paste files or screenshots into the compose box; files outside the
  project are saved under .claude/cockpit-uploads/ and referenced with @path
- Tab title shows a state emoji (approval waiting, finished, running, error)
- Tool-call visibility setting: show all, hide successful, or hide all, with a
  button to reveal hidden calls for the detail pane
- Detail pane: Changes tab gains git sources (unstaged, staged, HEAD) and net
  +/- counts
- Claude effort is shown as "default" when unset instead of assuming High
- Pricing: long-context tiers, Haiku 5.5, Fable 5.2, Mythos 5.2, more Grok and
  Codex models, Sonnet 5.5 cache-read fix
- Installs skip dependency scripts (.npmrc); Claude Agent SDK 0.3.300

## [0.2.2]
- Detail pane: new Changes tab with a per-file table of edits (+/- lines,
  totals); click a row to open that file's last edit
- Fixed a server crash on startup when the Claude quota lookup closed its
  query mid-request (unhandled "Query closed before response received")
- Claude Agent SDK 0.3.289

## [0.2.1]
- Multiple Claude accounts: pick a subscription in the launcher (extra
  accounts via `claudeSubscriptions`); sessions keep it through resume,
  history, reset, and rewind
- Claude and Codex 5h/7d quota in the launcher and live sessions
- Thinking Off and token budgets gated by model
- Reset keeps model, effort, and thinking settings
- Folded tool groups summarize each call; settings modal is resizable
- Optional git guard for scoped commit messages and push confirmation
- Fixed `[]` in non-Grok model names and a storage worker exit race
- Pricing: claude-sonnet-5-5, gpt-6.1-sol
- Claude Agent SDK 0.3.288, ws 8.22.0

## [0.2.0]
- Global Stats heatmap now colors cells by provider (Claude/Grok/Codex) and
  adds an on-demand last-7-day cost split by provider
- Usage-stats scanning cached and bounded: mtime-keyed memoization across
  Claude, Grok, and Codex transcripts, stale-while-revalidate, no more
  blocking rescans
- Streaming render performance: markdown re-renders coalesced to one rAF
  per block, `cockpit:usage` broadcasts throttled, history prepends chunked
  across animation frames to stop full-tab freezes on large sessions
- Tool result syntax highlighting improved, including PowerShell and batch
  detection
- Turn-chart axis and cost labels switched to a nice-scale, 4-decimal
  format for Grok-scale (sub-dollar) bars
- New offline `codex_usage.py`: reads Codex rollout JSONL directly for a
  cost/token report with no server or network involved
- Pricing kept current: GPT-6 Astra/Sol/Luna, GPT-6.1 Sol, Claude Opus 5.5,
  Fable 5.1, Mythos 5/5.1, and Grok 4.7 all added as each became available

## [0.1.7]
- Codex reaches feature parity with Claude and Grok: rewind (forks through
  the selected completed turn, including its response), native MCP and
  plugin controls, MCP OAuth login, and slash commands from `skills/list`
- Codex models discovered live from `model/list` instead of a static
  catalog; the effort picker narrows to what the selected model supports
- Codex token usage normalized into the shared cost accounting, with
  cumulative thread totals converted to per-turn deltas and a resume
  baseline so a resumed thread is not charged twice
- Codex plan quota shown in the cost strip, alongside a new 7-day window
  chip for every provider
- Approvals: `requestUserInput` questions, legacy exec/patch approval
  shapes, and cross-tab resolution so a decision in one tab clears the
  banner in the others
- Tool rows stream live on `item/started` and close on `item/completed`
  instead of appearing only once finished
- Windows tool rows show the real command and basename instead of an
  escaped path or a `powershell.exe -Command` prefix
- Turn ownership hardened for multiple sessions sharing one Codex thread:
  no dropped events during the `turn/start` race, no cross-session
  interrupts, and bounded retention of turn/item ids
- `pricing_codex.json` gained gpt-5.5 and gpt-5.6 rates
- Renamed from `claude-prompt-cockpit` to `prompt-cockpit`: the npm package
  name and Grok's ACP handshake both dropped the `claude-` prefix left over
  from before Grok and Codex existed. Both Grok and Codex now read their
  reported version from `package.json` instead of a hardcoded copy

## [0.1.6]
- Security: CSP/X-Frame-Options/nosniff headers, 1MB request/WS payload
  caps, timing-safe token comparisons
- `pricing_codex.json` added: Codex cost/tokens now show instead of
  dropping silently for unpriced models; Global Stats tab labeled
  Claude-only
- Grok Stop button now drains queued prompts, not just the in-flight turn
- Task/Agent panes folded into the docked detail pane, replacing the old
  `agent-view.html` pop-out tab
- Edit/Write/Bash tool payloads syntax-highlighted (Prism.js); Edit/MultiEdit
  diffs rendered CLI-style with a gutter and block tint
- Subagent-aware spinner and highlighting; turn-chart keeps a
  chart-selected tool group open
- `/healthz` liveness check and `/api/system/memory` introspection added
- `session-registry.js`/`app.js` split into focused modules
  (`delegation.js`, `approval-panel.js`, per-concern CSS files, etc.)
- `result-epoch.js` unifies turn-tracking, replacing duplicated FIFO logic
  between `session-registry.js` and each provider's handle
- `session-actions.js` refactored from a 520-line if-chain to a
  lookup-table dispatcher; dead code and duplicate `escapeHtml` removed

## [0.1.5]
- Widened slash-command dropdown; sorted alphabetically, substring match
- Fixed account-limits tests hanging on Windows (injectable execFile)
- Gate every `/api` and `ws` route behind a process operator token
- `/ask` delegation trust anchor and picker; settings modal split into tabs

**Note:** commit history on `main` was rewritten (all commit messages
reformatted to scoped-commit style) for this release. If you already have
a clone, sync it with:
```
git fetch origin
git checkout main
git reset --hard origin/main
```
Any local branches based on the old commits will need rebasing onto the
new history, or just re-cloning.

## [0.1.4]
- Codex added as a third session provider, alongside Claude and Grok
- Provider architecture refactored; Codex wired into launcher and UI
- Codex session lifecycle, rewind, and effort-validation fixes
- Security review fixes: ReDoS, delegation FIFO desync, route hammering

## [0.1.3]
- Cross-session delegation: relay, message rendering, handshake secret
- Per-tool cost breakdown, session-count fixes, tooltips
- Split server routing; stuck-session recovery and debug tooling

## [0.1.2]
- Grok fork/effort support, MVP5 `/ask` delegation, Grok stream fixes
- Live Grok turn cost forwarded via `session_notification`
- Markdown renderer extensions; MCP "needs auth" Authenticate link
- General quality-of-life improvements

## [0.1.1]
- Grok-CLI-parity session controls: cancel turn, `/compact`, visible input
  queue, permission always-allow, plan review, persisted prompt history
- Claude replies rendered as Markdown
- Redesigned tool-call rendering with a docked detail pane
- Fixed `@` file picker gap and cost-graph slider; closed test gaps
- README cleanup (screenshot added, Plan section removed)

## [0.1.0] - Initial release
- Local browser UI for driving a Claude Code session against a project folder
- Initial README with Run instructions
