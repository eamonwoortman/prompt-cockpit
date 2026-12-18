# Backlog

Ordered by **topic**, and within each topic by **severity**:
`[C]` critical / crash / security, `[H]` potentially bad, `[M]` can wait, `[L]` cosmetic.

Last full code review & backlog audit: `2026-12-17` (v0.4.1); `[M]` resolution pass: `2026-12-18`.

## Summary by Topic

| Topic | [C] | [H] | [M] | [L] |
|---|---:|---:|---:|---:|
| [1. Security, Auth & Shell Guards](#1-security-auth--shell-guards) | 0 | 1 | 0 | 2 |
| [2. Providers — Antigravity & Grok (ACP)](#2-providers--antigravity--grok-acp) | 0 | 0 | 4 | 2 |
| [3. Providers — Claude & Codex](#3-providers--claude--codex) | 0 | 0 | 1 | 1 |
| [4. Core Session Registry, Chaining, Delegation & Persistence](#4-core-session-registry-chaining-delegation--persistence) | 0 | 0 | 2 | 3 |
| [5. Usage, Global Stats, Limits & Exports](#5-usage-global-stats-limits--exports) | 0 | 0 | 2 | 1 |
| [6. Frontend UI, WebSocket & UX](#6-frontend-ui-websocket--ux) | 0 | 0 | 2 | 3 |
| [7. Remote Access, Windows Launcher & Roadmap (MVP6 / MVP7)](#7-remote-access-windows-launcher--roadmap-mvp6--mvp7) | 0 | 0 | 3 | 1 |
| [8. Tests, Documentation & Codebase Hygiene](#8-tests-documentation--codebase-hygiene) | 0 | 0 | 1 | 2 |
| **Total** | **0** | **1** | **15** | **15** |

---

## 1. Security, Auth & Shell Guards

- [2026-08-20, updated 2026-12-17] [H] **Session and operator tokens leaked in `/ws` query string (`src/server.js:135-147, 262-263`, `public/app.js`, `public/operator-auth.js:4-5`, `launcher/windows/PromptCockpitServerLauncher.ps1:266`).** `/ws?id&token=&op=` and startup `/?op=` URLs still pass long-lived tokens in the query string. Move WS auth to short-lived tickets or first-message auth before exposing over a tunnel (paired with MVP7). *(Export `?op=` navigation removed via Blob download, URL params `encodeURIComponent`-encoded, body cap 1MB, WS `maxPayload`, `ws.on('error')`, and `timingSafeEqual` are already closed.)*
- [2026-08-24, updated 2026-12-17] [L] **`GROK_BIN` / `CODEX_BIN` / `AGY_BIN` env vars are taken as given (`src/grok-acp.js:44`, `src/codex-app-server.js:53, 64`, `src/antigravity-acp.js:30`).** Local sharp edge (requires local env control), not a network hole.
- [2026-12-17] [L] **Duplicated, diverging shell-parsing logic across `git-commit-guard.js`, `command-rules.js`, and `git-pull-guard.js`.** Consolidating onto one shell tokenizer/unwrapper and replacing `GIT_COMMIT_RE` with `commandHasGit` would eliminate the bypasses above together.

---

## 2. Providers — Antigravity & Grok (ACP)

- [2026-11-15] [M] **Verify Grok's rate-limit behavior for chaining on Windows.** `src/chain-policy.js` (`looksLikeRateLimit`) still matches guessed error phrases; Grok has no structured limit signal in `grok-session.js`/`grok-acp.js`. Capture real raw error text in `.claude/cockpit-chain-log.jsonl`, tighten detection, and verify dead-row chaining (`handleError`) and real hops into/out of Grok.
- [2026-09-02] [M] **Grok (and Codex/Antigravity) have no `/ask` system-prompt append (`src/grok-session.js`, `src/codex-session.js`, `src/antigravity-session.js`).** Only Claude (`src/session.js:27-35, 240`) passes `ASK_SYSTEM_PROMPT_APPEND` anchoring cross-session delegation. Check whether ACP/app-server expose a comparable system-prompt append and wire it if available.
- [2026-12-17, updated 2026-12-18] [M] **Grok extension & CLI parsing bugs (`src/grok-extensions.js:8-12, 96-111, 135`, `src/grok-cli.js:10-24, 70-71`).** `parseJsonOutput` fails on `[INFO]`/`[warn]` prefixes and CLI stdout/stderr buffers are uncapped; `pluginNameFromKey` breaks `@scope/name` by splitting on first `@`; `grok-extensions.js` `inspect()` can overwrite cache after `invalidate()` and `reloadPlugins` hardcodes `mcpServers: []`. *(Antigravity side in `antigravity-cli.js` / `antigravity-extensions.js` is already closed.)*
- [2026-12-17] [M] **`grok-session.js` `session/load` missing replay-suppression guard (`src/grok-session.js:208`) & `grok-rewind.js:11` sort edge case & `coalesceAssistantMessages` in-place mutation (`src/grok-messages.js:148-186`).**
- [2026-12-17] [L] **`stream-join.js:19-23, 66-75` CRLF handling & indented fences, plus minor ACP metadata parity** (`grok-acp.js` host path helpers & `resolveBin` option, `grok-rate-limits.js:45` hardcoded `version: '0'`, `update-check.js:115-126` Antigravity probe never detects updates / Grok prints `undefined`).
- [Out of scope] [L] **Grok backend deliberately out of scope:** file-content rewind (`fileRewind: false`), cross-provider resume, and live MCP reconnect on a running Grok ACP session (toggle persists; start a new session to pick it up).

---

## 3. Providers — Claude & Codex

- [2026-08-18] [M] **MCP "needs-auth" badge "Authenticate" link — not hand-verified live.** Claude `onElicitation` wiring (`src/session.js`, `src/session-registry.js`, `public/mcp-panel.js`) and Codex `mcpOauthLogin` (`src/codex-session.js`) are unit-covered, but never verified against a real OAuth-requiring MCP server.
- [2026-12-17] [L] **Minor Claude/Codex cleanups.** Case-sensitive duplicate check in `src/claude-subscriptions.js:50-53`; unpruned `startupStates` Map in `src/codex-extensions.js:163-168`; `F_OK` vs executable file check in `src/codex-app-server.js:41, 57-58`; `millis()` guards in `src/codex-history.js:10-17`; symlinked dirs hidden in `src/session-launcher.js:149`; `discoverLiveModels()` missing `cwd: tmpdir()`/`persistSession: false` in `src/claude-models.js:55`.

---

## 4. Core Session Registry, Chaining, Delegation & Persistence

- [2026-08-18, updated 2026-12-17] [M] **MVP5 cross-session delegation (`/ask <Name>: <text>`) remaining v1 gaps.**
  - *Shipped since v1:* same-cwd routing (`findTrustedByName`), `/ask` autocomplete (`ask-picker.js`), LLM-initiated `list_sessions`/`ask_session` MCP tools across all 4 providers, and wait-cycle deadlock guard (`waitChain`) for `ask_session`.
  - *Still open:* (a) user-triggered `/ask` only checks direct self-delegation (`target.id === origin.id`), not multi-hop A -> B -> A conversational spirals; (b) relay to origin model is text-only (no tool-call trace forwarded).
- [2026-12-17, updated 2026-12-18] [M] **`src/session-registry.js` god-object size (1,695 lines) & remaining `claudeSessionId` check (`src/session-registry.js:471`).** Split `session-registry.js` by concern (CRUD, WS broadcast, message/task state, rate-limit/auto-continue, chaining) and replace remaining provider-specific branching. *(Hardcoded `row.provider !== 'claude'` rate-limit checks are already replaced by `capabilities.rateLimitEvents`.)*
- [2026-08-20] [L] **Delegated-reply relay (`buildDelegatedHeader` `'result'` branch in `src/delegation.js:152-175, 208-243`) should include target turn cost** alongside the answer.
- [2026-08-20, updated 2026-12-17] [L] **`tag.buffer` (`src/delegation.js:127, 254-285`) is unbounded.** Long delegated turns accumulate every text block in memory without cap or truncation.
- [2026-12-17] [L] **Minor edge-case defenses.** `provider-availability.js:16-21` sticky rejected promise; `scan-cache.js:48` `NaN` limit; `chain-summary.js:44-45` & `chain-transcript.js:50-51` null content blocks; `chain-transcript.js:113` same-ms filename collision; `session-registry.js:597-609` `setSessionName("")` vs `null`; `presence.js:28-31` `lastActivityAt = 0` with mocked clocks.

---

## 5. Usage, Global Stats, Limits & Exports

- [2026-12-17, updated 2026-12-18] [M] **`grok-terminal-output.js` ignores string `rawOutput.output` (`src/grok-terminal-output.js:9, 78`).** *(Non-object JSON handling in `account-limits.js`, `agent-transcript.js`, `update-check.js`, and `terminal-output.js` compression/pagination fixes are already closed.)*
- [2026-08-16] [M] **No warning before a cache-invalidating action.** Tool-set changes (MCP toggle/reconnect, reload-plugins), model switches, and thinking budget/display changes silently invalidate warm prompt caches. `usage.js` already tracks `cacheReadTokens` — warn inline when cached tokens exceed a threshold, naming which tier applies (without crying wolf on 5-minute idle TTL expiry).
- [2026-08-15] [L] **Highlight `.usage-meta` of the single most costly call in the viewable stream area** in `#f0b90b` (matching `turn-chart.js`'s cost bar). Scope/metric tie-breaking TBD. Also escape `title`/`cwd`/`sessionId` in `src/transcript-markdown.js:74-77`.

---

## 6. Frontend UI, WebSocket & UX

- [2026-08-26, updated 2026-12-18] [M] **`public/app.js` maintainability / god-module (3,100+ lines), `public/stream-view.js` (1,157 lines), and `public/detail-pane.js` (956 lines).** Extract DOM lookup block, recent folders, agents list, settings wiring, and WS state machine into owning modules (needs manual browser click-through per `tests/README.md`). *(The `startModelCatalog` TDZ hazard is already closed.)*
- [2026-08-15] [M] **`data-turn-point` positional index coupling across `app.js`, `stream-view.js`, and `turn-chart.js`.** Comment-enforced ordering across 3 files; replace with explicit turn-UUID attributes or a cleaner binding design.
- [2026-08-14, updated 2026-12-17] [L] **Plan mode: open plan `.md` file in default/overridable markdown opener.** *(Appending a note before approving is already shipped via `#planNoteText`.)*
- [2026-08-15] [L] **Add a `/btw` slash command** (idea only; scope/behavior TBD; queue/steer UI prerequisite is shipped).
- [2026-12-17] [L] **Minor frontend polish.** Negative tool durations on clock skew (`stream-view.js:406`, `detail-pane.js:383`); blank agent tooltip `'·'` (`detail-pane.js:819`); `ws.onerror` flashes `'error'` before `'reconnecting'`; operator-token gate gives no invalid-token feedback; sync `alert`/`confirm`/`prompt` freeze WS/spinners; `resizable-panel.js` right-click/blur handling; uncancelled 150ms `blur` timers across pickers; missing `'input'` dispatch for compose autosize; `turn-chart.js` `rect.width <= 0` guard; `prompt-history.js` `Array.isArray` check; `tab-chrome.js` null `faviconEl` guard.

---

## 7. Remote Access, Windows Launcher & Roadmap (MVP6 / MVP7)

- [2026-08-20, updated 2026-12-15 & 2026-12-17] [M] **MVP7: Phone access & remote `/approve` over Tailscale/SSH.**
  - *Already shipped:* operator-token gate on all `/api/*` and `/ws` (`operator-auth.js`, `COCKPIT_OPERATOR_TOKEN`), pending approvals queue (`pendingApprovals[]`), standalone `approval-panel.js`, `<meta name="viewport">`, and `900px`/`720px` responsive breakpoints.
  - *Still open:* (1) bind/allowlist support for Tailscale (`tailscale serve 4317` / tailnet Host+Origin); (2) cross-session approvals API & narrower **approve-only** token scope (today `GET /api/sessions` omits `pendingApprovals` and operator token is all-or-nothing) + one-time pairing flow & WS tickets (closing the `/ws` query-string token item); (3) dedicated `/approve` view + responsive collapse of `#statsPanel` + optional PWA/web push carrying state only; (4) re-check auth and request status at decide time, showing expired state after restart.
- [2026-08-20] [M] **MVP6: Two cockpit processes over SSH tunnel (Windows-hosted remote sessions).** Keep both processes bound to `127.0.0.1` (do not listen on `0.0.0.0` or add peer Origin); represent remote sessions as proxy rows whose `pushInput` calls the peer over the tunnel; stop reusing the delegation handshake secret as a wire credential once remote sessions exist.
- [2026-12-17] [M] **`PromptCockpitServerLauncher.bat:13` drive-root quoting & `RLKillOnCloseJob` handle leak (`launcher/windows/PromptCockpitServerLauncher.ps1:113-120`).** `-RepoPath "%REPO_PATH%"` breaks on drive roots (`X:\`), and `job` handle isn't closed if `SetInformationJobObject`/`AssignProcessToJobObject` throws.
- [2026-08-18] [L] **Project plan/roadmap doc for MVP6 & MVP7.** `~/.claude/plans/claude-prompt-cockpit.md` does not exist; MVP6 and MVP7 design docs need to be written from scratch.

---

## 8. Tests, Documentation & Codebase Hygiene

- [2026-08-15, updated 2026-12-17] [M] **Client-side DOM/UI test coverage (`turn-chart.js` SVG/slider).** Pure helpers in `turn-chart.js` are covered by `tests/turn-chart.test.mjs`, and `tests/helpers/dom-stub.mjs` (`frontend-criticals.test.mjs`, `frontend-panels.test.mjs`) covers panels including `mcp-panel.js`/`plugin-panel.js` race guards, while DOM/SVG interactions in `turn-chart.js` remain hand-verified only (no jsdom harness).
- [2026-09-02] [L] **Minor test gaps:** no path-traversal test (`..` / `..%2F`) against `serveStatic` (`src/static-files.js`); Codex and Antigravity remain unexercised as live `/ask` targets.
- [2026-08-27] [L] **Comment-tone/length pass across the codebase.** Trim overly verbose >4-line comment blocks (430+ blocks across `app.js`, `session-registry.js`, `session.js`, `stream-view.js`, etc.) carefully file-by-file so load-bearing gotcha explanations aren't lost.

---

## Resolved (`2026-12-18`)

- **Closed (18 `[M]` Mediums fully fixed & unit-tested, plus non-Grok/non-refactor scope of 4 partially closed `[M]` items):**
  - *Security, Auth & Guards:* `GET /api/history/:id` and `/markdown` require `cwd` and reject empty/missing `cwd` (`src/routes/history.js`, `public/history-pane.js`, `public/app.js`, `public/operator-auth.js`); session `git-guard` route aligns with global `~/.prompt-cockpit/settings.json` and merges partial updates atomically (`src/git-commit-guard.js`, `src/routes/session-actions.js`, `src/routes/system.js`); `rootFolderGuard` handles PowerShell `New-Item -ItemType:Directory`, `ni` alias, `-Path`/`-Name`, and quoted separators (`src/root-folder-guard.js`); `fileSuggestions` validates `extraFolders` paths and `src/rewind.js` enforces `isSafeSessionId()` (`src/sdk-adapter.js`, `src/rewind.js`); `setPluginEnabled` rejects prototype-pollution keys and `settings-file.js` writes temp files with `mode: 0o600` (`src/plugin-settings.js`, `src/settings-file.js`); `uploads` drains oversized/timed-out bodies (`src/uploads.js`).
  - *Providers & Helpers:* `antigravity-session.js` resets `lastContextUsage` per turn, preserves initial `usage_update` on `session/load`, and syncs `mode` on `config_option_update` (`src/antigravity-session.js`); Antigravity CLI/extension parsing handles `[INFO]`/`[warn]` prefixes, capped stdout/stderr buffers, `@scope/name` plugins, `parseAgyMcpList`, and `reloadPlugins` errors (`src/antigravity-cli.js`, `src/antigravity-extensions.js`, `src/antigravity-acp.js`); Claude/Codex helpers guard null `usage.rate_limits_available`, async storage worker errors, unref'd/30s Codex RPC timers, async `agentMessage` questions, and null `supportedReasoningEfforts` (`src/claude-rate-limits.js`, `src/claude-session-storage*.js`, `src/codex-app-server.js`, `src/codex-messages.js`, `src/codex-models.js`).
  - *Registry, Persistence, MCP & Shutdown:* `sessionDefaults.effort` scoped per-provider (`src/session-defaults.js`, `src/routes/sessions.js`, `src/routes/session-actions.js`); `session-registry.js` replaces hardcoded `claude` rate-limit checks with `capabilities.rateLimitEvents` (`src/provider-registry.js`, `src/session-registry.js`); `queryPassthrough` ordering, `AUTO_CONTINUE_BUFFER_MS`, `rateLimitHit` clearing, and bounds on `scanCache`, `cockpit-chain-log.jsonl`, `sessionTitles`, `pendingTaskOps`, and `row.tasks` (`src/session-registry.js`, `src/scan-cache.js`, `src/chain-log.js`, `src/session-titles.js`); MCP JSON-RPC 2.0 `-32700`/413/500 envelopes, `sanitizeName` newline stripping, and `GET terminal` cursor validation (`src/routes/mcp.js`, `src/cockpit-mcp.js`, `src/delegation.js`, `src/routes/sessions.js`); graceful shutdown closing active sessions and Codex manager on SIGINT/SIGTERM/Ctrl+C (`src/server.js`, `src/session-registry.js`, `src/codex-app-server.js`, `tests/server-shutdown.test.mjs`).
  - *Usage & Terminal Output:* `account-usage-cache.js` falls back to caller `read` when a live reader fails; non-object JSON guards and `terminal-output.js` `compressPast`/`older` fixes (`src/account-limits.js`, `src/agent-transcript.js`, `src/update-check.js`, `src/terminal-output.js`, `tests/agent-transcript.test.mjs`).
  - *Frontend:* `app.js` `startModelCatalog` TDZ fix; `--detail-pane-offset` scoped to live `detailPane`; `detail-pane.js` Changes tab preservation, `followLive`, null guard, and `destroy`; `ask-picker.js`, `model-picker.js`, `list-panel.js`, `mcp-panel.js`, `plugin-panel.js`, `global-stats-panel.js`, `settings.js`, `drop-target.js`, `session-list-pane.js`, and `plan-usage-panel.js` race/error/caret/polling fixes; `Escape` overlay dismissal, WAI-ARIA attributes, `CSS.escape`, bounded `markdown.js` recursion, `Write` line-count parity, `compose.js` drag blur cleanup, and `prependHistory` `delegateView` merge (`tests/frontend-criticals.test.mjs`, `tests/frontend-panels.test.mjs`).
  - *Tests & Docs:* `src/rewind.js` injectable `storageOp` seam and `tests/rewind.test.mjs`; updated `CLAUDE.md` and `tests/README.md` for 4 providers, 3 auth layers, 4th server-wide settings store, `src/routes/mcp.js`, `src/thinking-rules.js`, and newer test suites.
- **Partially closed (remaining scope tracked above):** Grok extension/CLI parsing (`src/grok-extensions.js`, `src/grok-cli.js`); `session-registry.js` god-object split & `claudeSessionId` check; `grok-terminal-output.js` string `rawOutput.output`; `public/app.js` god-module split.

## Resolved (`2026-12-17`)

- **Closed (52 `[H]` Highs fixed & unit-tested across 3 batches):**
  - *Batch 1 (Security, Routes, Registry, Chaining & Persistence):* `readJsonBody` 400/non-object/413 (`src/http-utils.js`), route input validation & `file-size` realpath symlink check & concurrent `POST reset` 409 guard (`src/routes/*`, `src/session-titles.js`), upload concurrency/timeout/random-suffix/realpath (`src/uploads.js`), commit guard `README.md` `-m` false positive / `unwrapShellCommand` / `-F` stat cap (`src/git-commit-guard.js`), Grok extension flag-injection check (`src/grok-extensions.js`), Windows launcher exit code & process targeting (`launcher/windows/PromptCockpitServerLauncher.ps1`), settings-file transient-read & non-object JSON & Windows safe atomic replace (`src/settings-file.js`, `src/server-settings.js`), `result-epoch.js` `clearAbandoned()` & explicit-meta `stamp()`, registry `reconnectMcpServer` guard / chain races / dead-row `chainError` / `chainList` normalization / `createSession` sync cleanup / `loadEarlierHistory` baseline (`src/session-registry.js`), `chain.js` `awaitInit`/`confirmStart`/live settings carry-over, `delegation.js` trusted local namesake & dropped-reply marker guard.
  - *Batch 2 (Providers & Stats/Usage):* Antigravity `supportedAgents`/`reconnectMcpServer`, startup/close/approval hardening, `antigravity-models.js` base-before-effort crash, `antigravity-history.js` `mtimeMs`/coalescing/fail-fast, `usageFromAgyResult` `NaN` safety, Windows `.cmd` `shell: true` fallback (`antigravity-acp.js`, `grok-acp.js`, `codex-app-server.js`); Grok & ACP destroyed-stdin fail-fast, startup/turn/close/interrupt cleanup, `grok-messages.js` finite coercion & `'dontAsk'`, `grok-history.js` `MAX_LINES = 50_000` & `{ model }`; Claude `close()`/`pendingApprovals`/`forceIdle()` race/pre-sentinel `sendNow()`, `claude-models.js` timeout & cache cleanup, `claude-safety-recheck.js` `Set` & caps, `claude-terminal-output.js` trailing drain & `StringDecoder`, `sdk-adapter.js` `untrackedDiff` bounds, `rewind.js`/`session-history.js` `limit: 5000` removal; Codex `close()`/`onClose` cleanup, `/compact` `turnCounter`, `sendNow()`/`interrupt()` during `startPending`, `turn/completed` `applyResultStamp`, `onServerRequest` throw isolation & `commandConfirmation` `plan` mode, `codex-extensions.js` `rateLimitWindow`, `codex-history.js` non-object JSON guard, `codex_usage.py` `DEFAULT_RATES` sync; `usage.js` coercion, `global-stats.js` missing `row.model` & range validation/cache cap & async FS, `hidden-accounts.js` mtime cache, `grok-launcher.js`/`session-launcher.js` async FS, `update-check.js` init race.
  - *Batch 3 (Frontend & Test Coverage):* `app.js` `reconnectTimer` cancel, WS-closed notices, `loadEarlierHistory` gen guard, async fetch & double-submit guards, `returnToLauncher` cleanup, Blob markdown export without `?op=` + `encodeURIComponent`, capability-driven UI; `stream-view.js` `prependHistory` cancel token & keyboard access; `compose.js` `isComposing` guard; `operator-auth.js` `Request` header preservation & same-origin `/api/` prefix; `detail-pane.js` `stopAgentPoll` & keyboard access; `agent-liveness.js` identity guard & `AbortController`; `turn-chart.js` `setEnabled(false)` highlight cleanup; `index.html` `#sessionLabel`/`#chainError`/Antigravity copy; `file-picker.js`/`history-pane.js`/`dir-browser.js`/`session-controls-panel.js`/`chain-ui.js` fetch races & error handling; 4 new unit test suites (`routes-coverage.test.mjs`, `antigravity-modules.test.mjs`, `provider-guards.test.mjs`, `frontend-panels.test.mjs`).
- **Closed (21 `[C]` Criticals fixed & unit-tested):**
  - Server/WS/Registry: malformed WS upgrade URL (`src/server.js`), JSON `null` WS frame (`src/server.js`), unguarded `ws.send` (`src/server.js`, `src/session-registry.js`), unclean `setState('closed')` & unguarded `autoContinueTimer` (`src/session-registry.js`), interrupted delegated turns stranding origins (`src/session-registry.js`).
  - Shell Guards: `shellWords` fail-open / `-lc` / subshells / `GIT_COMMIT_RE` (`src/git-commit-guard.js`, `src/git-pull-guard.js`); `splitHeredocs` / `BACKGROUNDED_SLEEP` / `sudo`+`env` flags / `powershell` args / `heredocWrites` (`src/command-rules.js`).
  - Providers: Antigravity `resolveApproval` `behavior` check & `sendNow` `reorderTail` (`src/antigravity-session.js`), ACP `handleLine` non-object JSON guard (`src/acp-client.js`), Codex `forceIdle()` deadlock (`src/codex-session.js`), Codex RPC `request()` sync-throw timer leak & subscriber error isolation (`src/codex-app-server.js`), `scanTranscript()` stream/dir error hardening (`src/session-launcher.js`).
  - Usage/Exports: `scanCodexUsageSessions()` `cachedScan()` cloning (`src/codex-history.js`), `tool_result` undefined/null handling (`src/transcript-markdown.js`), `codex_usage.py` malformed UTF-8 / `NaN`/`Inf` / unhashable IDs / non-dict pricing hardening.
  - Frontend: `stats-panel.js` `usage.unpriced` XSS escape, `app.js` `ws.onmessage` `JSON.parse` guard & `Shift+Tab` dialog/control scoping, `stream-view.js` `onToolOutput` forwarding, `approval-panel.js` HTTP/network error handling & in-flight button disabling.
- **Closed (from previous `2026-12-15` backlog):** `bypassPermissions` cycle order (`src/permissions.js`), git-commit-guard server-wide multi-provider UI (`src/git-commit-guard.js`), image paste/attachments (`src/uploads.js`, `public/drop-target.js`).
- **Partially closed (updated above):** LLM-initiated delegation (`ask_session` / `list_sessions` + wait-cycle guard), `planNoteText` append-before-approve, `tests/turn-chart.test.mjs` pure helpers, compose WS-closed notice, operator-token gate on `/api/*`, viewport meta & responsive breakpoints.
