# Tests

`npm test` runs every `tests/*.test.mjs` file (85+ and growing - see the
directory listing rather than a hand-maintained list here, which drifted
stale in an earlier version of this doc) via Node's built-in test runner.
Fast, free, no network calls, no Claude/Grok/Codex/Antigravity CLI spawned - the
registry tests inject a stubbed `startSessionImpl`, and `session.test.mjs`
injects a stubbed `queryImpl` (same pattern, one level deeper -
`startSession` now takes it the same way `createSession` takes
`startSessionImpl`) instead of the real SDK-backed ones.

## Claude subscriptions

`claude-subscriptions.test.mjs` verifies config parsing, automatic default
folder resolution, opt-in accounts, account ID validation, per-session
environments, and actual SDK history/fork operations against temporary
transcripts in two config directories, including duplicate session IDs
and concurrent reads. It also covers subagent lookup and earlier-history
account propagation. Registry tests check that reset preserves Gmail;
model tests check per-account discovery caching. `launcher-subscriptions.test.mjs`
exercises the single agent-and-account dropdown (provider:account values,
hidden with one choice, remembered target, fallback for an obsolete one),
provider switching, and stale model responses
with a DOM stub. Server route tests reject unknown or unsupported selections.
These tests do not launch Claude or use either account's credentials.

`account-usage-cache.test.mjs` checks shared quota snapshots, concurrent
request deduplication, the 60-second minimum refresh interval across turns,
account isolation, failure backoff, stale-value preservation, timeouts,
subscribers and reuse of live account readers. Claude and
Codex rate-limit tests verify that live turns and launcher reads share this
cache. Claude's fallback lookup also checks zero model turns, account
credentials and CLI cleanup. Registry tests verify quota broadcasts across
sessions, cached snapshots for newly joined sessions, and account isolation.
Server route tests verify that the launcher fetches quota once when the
snapshot is missing or older than 60 seconds, serves a fresh snapshot without
a lookup, and keeps the last good value when a refresh fails.
`subscription-limits.test.mjs` covers the compact dropdown labels, local
reset formatting, minute polling, hidden-screen suppression, partial failures,
selection preservation and stale responses. Grok's weekly pool comes
from the agent's `_x.ai/billing` call and is stored as the shared
`seven_day` window. Grok has no 5-hour window. Its token and cost
tracking stays separate from that quota.

`codex-live.manual.mjs` is deliberately outside that glob. Run it by hand
after changing Codex wiring: `node tests/codex-live.manual.mjs`. It uses the
signed-in Codex account, so its approval and rewind probes are opt-in via
`CODEX_LIVE_APPROVAL=1` and `CODEX_LIVE_REWIND=1`.

Codex live command output and retry notices: `codex-messages.test.mjs` covers
the `item/commandExecution/outputDelta` translation and the retryable `error`
notice (a terminal error stays silent). `codex-session.test.mjs` covers the
100 ms coalescing and the flush-before-result ordering. `tool-call-store.test.mjs`
covers the pending-only accumulator and its 64 KB tail cap. Hand-verified only:
that a real Codex turn emits `item/commandExecution/outputDelta` while a command
runs (the name comes from the generated app-server schema, not a live capture),
and the detail pane's Result tab updating in a browser (no jsdom here).

## MVP4 - live stats panel

`usage.test.mjs` covers `src/usage.js` directly: `costForUsage` against the
copied `src/pricing.json` (input/output/cache-read/cache-write, the legacy
`cache_creation_input_tokens` field, an unpriced model returning its real
token breakdown with `cost: null` rather than guessing a price or dropping
the tokens - `costForUsage` itself only returns `null` when `usage` is
missing entirely), and `createUsageAccumulator`'s running totals and
cache hit rate. `session-registry.test.mjs` covers the wiring one layer up:
an assistant message with `usage` broadcasts `cockpit:usage` with updated
totals, a fresh `attachClient` gets a zeroed snapshot immediately (not a
blank panel until the first message), and an unpriced model's tokens still
accumulate but get flagged in `usage.unpriced` instead of costing silently
at $0.

**Not covered by unit tests, hand-verified only:** `refreshContextUsage`'s
`getContextUsage()` round trip and `loadEarlierHistory()`'s `getSessionMessages`
round trip (both call the SDK's `Query`/storage functions directly rather than
through an injectable stub; `src/rewind.js` now takes an injectable `storageOp`
and is covered by `rewind.test.mjs`). In the frontend, `stats-panel.js`
formatting/thresholds/XSS escaping and `history-pane.js` missing-`cwd` guards
and Blob export are now unit-tested in `frontend-criticals.test.mjs` and
`frontend-panels.test.mjs`, while live WebSocket updates and full browser
rendering remain hand-verified: cost/tokens/context percentage track a live
turn and the header strip updates as it runs; two sessions open at once each
show their own numbers; `/api/history/:sessionId` renders a past (non-resumed)
session read-only via the resume list's "View" button, with no rewind affordance
since there's no live registry row backing it.

## Auto-compact status precision

`context-usage.test.mjs` covers the pure transform in `src/context-usage.js`
directly: `normalizeAutoCompactThreshold`'s three unit interpretations
(fraction, percent, absolute token count via `maxTokens`), its
plausibility-band rejection (both an out-of-band percent and an
out-of-band token/maxTokens conversion), the one-time-warn latch, and
`contextPayload`'s `source: 'sdk' | 'fallback'` branching. The round trip
one layer up (`refreshContextUsage` calling the real SDK `getContextUsage()`,
and `usagePayload` forwarding its result) is still hand-verified only, per
the MVP4 note above - only the transform itself is unit-covered. Verified
by hand: `compactBtn`'s red state and tooltip, and `stats-panel.js`'s
context bar color, both track `context.autoCompact.warnPercent` instead of
the old independently-hardcoded 80/20/50 constants.

## Turn-chart y-axis scale

`turn-chart.test.mjs` covers the pure helpers behind the cost-graph axis
(`niceScaleMax`, `formatAxisTick` in `public/turn-chart.js`): rounding a raw
bar-max onto 1/2/2.5/5/10 (including fractional dollar amounts and
thousands of tokens), and compact `$` / `K` / `M` tick labels. The DOM
drawing (gridlines, left-side labels, metric switching) is client-side and
hand-verified only, same convention as the rest of `public/*.js`.

**Not covered by unit tests, hand-verified only:** that the axis tracks the
metric dropdown (cost vs tokens in/out/cached), that "exclude cache misses
from scale" still sets the labeled max, and that the viewport slider does
not rescale the axis (it is a transcript-scroll thumb, not a zoom).

## Message timestamps toggle

Entirely client-side (`public/settings.js`, `public/stream-view.js`,
`public/app.js`, `public/history-pane.js`) - hand-verified only, per the
"hand-verified only" convention above. Checked: the Settings checkbox
retroactively stamps/unstamps every message already on screen (a CSS class
toggle, not a re-render); a resumed live Claude session shows real
per-message clock times with the full date in the tooltip; a live Grok
session (no `timestamp` field on its messages) shows receive-time instead;
a past session opened via the resume list's "View" button shows real times
when the transcript has them and none when it doesn't (no fabricated "now"
on old messages); the setting persists across a reload.

## Copy-last-reply / export-session

`transcript-markdown.test.mjs` covers `src/transcript-markdown.js`'s
`messagesToMarkdown` directly: every message type (user text, assistant
text/thinking/tool_use, tool_result, a result error, an unknown type),
heading structure, the truncation marker, and fence-widening when content
already contains a run of backticks. `server-auth.test.mjs` covers the
`/api/history/:sessionId/markdown` route's content-type and
content-disposition headers and its graceful-empty behavior on an unknown
session id (same as the underlying SDK read - it doesn't throw, so neither
does this route).

**Not covered by unit tests, hand-verified only:** `#copyLastBtn` (`public/app.js`).
`#exportBtn` and `public/history-pane.js` Blob-based markdown export (without
`?op=`) and missing-`cwd` guards are covered by `frontend-criticals.test.mjs`
and `frontend-panels.test.mjs`. Verified via Playwright against this session's
own real transcript: the export fetch carries the right session
id/cwd/provider and downloading it returns real transcript content with
the correct headers; copy-last-reply reads the *last* `.msg.assistant
.body` node specifically (not the first) and writes its exact text to the
clipboard. Copy reads `dataset.rawText` when the body was markdown-rendered
(so block structure is not smashed by `textContent`), falling back to
`textContent` for non-markdown bodies.

## Tool result syntax highlighting

`lang-from.test.mjs` covers `public/lang-from.js`: extension-to-Prism mapping
(including json/js/cpp/hpp/h/sh/bat/ps1), path fields on Read-like inputs,
shell-command inference (content filters like sed/cat/head on one language,
not python/grep/echo or mixed-language argv), powershell `-Command` unwrap,
JSON sniffing of result text, and `langForToolResult`'s precedence (path,
then shell command, then JSON; Grep/Glob/WebFetch stay plain).

**Not covered by unit tests, hand-verified only:** the detail pane Result
tab actually running Prism on that `{ code, lang }` shape
(`public/detail-pane.js` + `renderBody` in `stream-view.js`). Same
client-side convention as the rest of `public/*.js`.

## Markdown rendering (assistant replies)

`markdown.test.mjs` covers `public/markdown.js`'s `renderMarkdown` directly,
via a hand-rolled DOM stub (`tests/helpers/dom-stub.mjs` - this project
ships no jsdom dependency, so the stub implements just the handful of DOM
primitives markdown.js actually touches: createElement/createTextNode/
createDocumentFragment, textContent, append, classList.add, dataset,
style.textAlign). Covered: paragraphs and paragraph breaks, bold/italic/
inline-code (including nesting, e.g. bold containing code, and `***` as
bold+italic), links (target/rel set, GFM title stripped from href), image
markup as a labeled link (never `<img>`, no leftover `!`), fenced code
blocks (verbatim, no inline parsing inside, language in `data-lang`,
including tags like `c++` that are not just word chars, plus `~~~` tilde
fences that do not close a backtick fence), a fence opener with extra text
after the first token recovered as the first code line rather than a
language tag, ATX headings h1-h6, horizontal rules, blockquotes, flat
unordered/ordered lists, nested sub-lists under both list types, GFM
task-list checkboxes (checked and unchecked), GFM strikethrough, backslash-
escaped markers, word-boundary-only underscore italic/bold (so
`file_name_here` stays literal), GFM pipe tables (column alignment, escaped-pipe cells, and
that a bare pipe-containing line without a delimiter row stays a plain
paragraph instead of misfiring as a table), and the safety property the
module's own top comment calls out - text is built via textContent, never
innerHTML, so literal `<img onerror=...>`-shaped text renders as escaped
text, not markup, both in prose and inside inline code spans.

**Not covered by unit tests, hand-verified only:** the actual browser
integration in `stream-view.js` (that assistant text blocks and delegated
`/ask` replies get run through `renderMarkdown` and mounted under
`.markdown-body`; tool args/results/thinking/plain user messages do not)
and the CSS in `style-transcript.css` (`.markdown-body p`'s `white-space: pre-wrap`,
which is what makes multi-line paragraphs break visually - the renderer
itself just joins lines with `\n` and relies on that CSS, so a
soft-break-vs-hard-break distinction was deliberately not implemented; see
git history for the reasoning). Verified by hand: real streamed replies with tables, checklists,
and nested bullets render correctly in the app itself. `joinStreamText`
is a single shared module (`src/stream-join.js`, re-exported from
`grok-messages.js`, imported by `stream-view.js` as `/stream-join.js`);
`grok-messages.test.mjs` covers it, then re-rendered here. Also
covers a fenced directory listing streamed one row per chunk - those rows
are not markdown structure, so they used to flatten into one `<pre>` line.

## Persistent session title

`session-titles.test.mjs` covers `src/session-titles.js` directly:
`setSessionTitle`/`getSessionTitle` round-trip (with trimming and a
120-char cap), an empty/whitespace title deleting the entry rather than
storing `""`, sibling `sessionDefaults`/`enabledPlugins` keys surviving a
title write, a concurrency case interleaving `setSessionTitle` with
`setSessionDefaults`/`setPluginEnabled` on the same cwd (same shape as
`session-defaults.test.mjs`'s own), and `attachTitles`'s join logic in
isolation (matching session, no titles for that cwd, `cwd: null`, unknown
session id within a cwd that has other titles). `server-auth.test.mjs`
covers both new routes: `POST /api/sessions/:id/title`'s 401 (parametrized
alongside the other newer routes), 409 when `claudeSessionId` isn't known
yet, and its happy path persisting to `settings.local.json`; and
`POST /api/session-title`'s 400 on an invalid cwd and its happy path for a
past session with no live registry row.

**Not covered by unit tests, hand-verified only:** the resume list's rename
button and the live-session rename prompt (`public/app.js`). Verified via
Playwright against this session's own real transcript: renaming from the
resume list updates the primary line immediately, survives a full page
reload (confirmed both in the DOM and by reading the resulting
`settings.local.json` directly), and the original transcript-derived label
survives as the row's tooltip rather than being discarded.

## Permission always-allow, wider scope

`permission-rules.test.mjs` covers `src/permission-rules.js` directly:
`formatRule`'s bare-vs-parenthesized shapes, `addAllowRule`/`readAllowRules`
round-trip, dedupe on exact string match, `removeAllowRule` (including the
no-op case for an unknown rule), `permissions.deny`/`ask` and
`sessionDefaults` surviving a write, and a concurrency case interleaving
`addAllowRule` with `setSessionDefaults` on the same cwd (same shape as
`session-defaults.test.mjs`/`session-titles.test.mjs`'s own). `session.test.mjs`
extends the existing `canUseTool`/`resolveApproval` coverage for both new
scope strings (`'session'` and `'project'` both auto-allow in-session
immediately; the legacy boolean `true` still coerces to `'session'`; a
deny never carries a scope even if `alwaysAllow` were set; an unknown
requestId returns `false`). `server-auth.test.mjs` covers the route layer:
401 on the two new `permissions` routes (parametrized alongside the other
newer routes for `approval-decision`, plus dedicated GET/DELETE 401
coverage since the shared parametrized list is POST-only), 400 on an
invalid `alwaysAllow` value, 404 on an unknown approval requestId, and that
`alwaysAllow: 'project'` persists a rule to `settings.local.json` while
`'session'` does not.

**Not covered by unit tests, hand-verified only (partially):** the live end-to-end
flow against a real CLI session (choosing "always in this project" on a real
approval, seeing it land in the Settings list, revoking it). The approval
banner's `<select>` and question form live in `public/approval-panel.js`
(`frontend-criticals.test.mjs` covers in-flight button disabling and error
banners), and the Settings revoke list lives in `public/session-controls-panel.js`
(`frontend-panels.test.mjs` covers rendering and revoking rules); Playwright
also confirmed both render with the correct structure, and every step of the
server-side flow (scope persistence, the list GET, the revoke DELETE) is
exercised by the integration tests above against the real `server.js` route
dispatch with a stubbed session.

Root cause (found by an investigation agent, confirmed against the running
process and the CLI's own tool definition): `AskUserQuestion` is an ordinary
`canUseTool` round trip whose answer rides back as `updatedInput.answers`,
keyed by the *exact* question text - it isn't special-cased by the SDK at
all. Two bugs compounded: `AUTO_ALLOW_MODES` (acceptEdits, bypassPermissions,
etc.) auto-allowed it like any other tool, passing `input` straight back
unmodified - which the tool reads as an empty `answers`, i.e. "the user did
not answer the questions" - and even in `default`/`plan` mode, the client's
approval banner rendered a generic allow/deny with no questions or options
visible, so a click still sent no `updatedInput`. Net effect: calls either
parked forever (nothing ever resolved them) or resolved to an empty answer.

`session.test.mjs` covers the fix at the `canUseTool` layer: `AskUserQuestion`
always reaches `onApprovalRequest` regardless of mode (a new test drives this
under `acceptEdits` specifically, the mode most likely to have silently
swallowed it), while every other tool's auto-allow behavior is unchanged
(also directly tested, so the fix couldn't accidentally widen into "nothing
auto-allows anymore"). **Not covered by unit tests, hand-verified only:**
`public/approval-panel.js`'s `renderQuestionForm` (the actual question/option UI,
single- vs multi-select toggling, the free-text "Other" fallback, and that
`answers` is built keyed by exact question text - `frontend-criticals.test.mjs`
covers submit/skip disabling and failure notices). Verify by hand: trigger a real `AskUserQuestion`
call and confirm the form renders with real options, an answer round-trips
correctly, and Skip denies cleanly instead of parking.

Auto-mode safety-check refusals (`src/claude-safety-recheck.js`): the CLI
denies a call such as a dangerous `rm` without ever asking an SDK host, so
Cockpit has the model re-issue it and evaluates that one call in `default`
mode, where it is an ordinary untimed ask. `session.test.mjs` covers the
hook and `canUseTool` wiring with a fake handle, including that safety-check
asks (including ones nested in a compound command) are never auto-allowed,
that retry notes are capped per turn, and that Stop/force-idle return dropped
queued prompts (the browser putting them back in the compose box is
hand-verified only). **Hand-verified only** (CLI 2.1.335, relies on
undocumented behavior, so re-check on SDK bumps): that the refusal arrives as
`permission_denied` with `decision_reason_type: "safetyCheck"`, that
`PostToolBatch` fires after it, and that a mode switch inside `PreToolUse`
applies to that same call. Not verified: refusals inside a subagent. To
check by hand, in auto mode ask Claude to run, unmodified,
`D="$(mktemp -d)"; rm -rf "$D"/*` and confirm the approval banner appears.

Queued prompts are echoed into the transcript only when the provider takes
them (`queued-echo.test.mjs` for Claude and the delegated-reply button,
plus one test each in the Codex and Grok session files). Grok does not feed
the queue panel, so a Grok prompt that is waiting shows nowhere until sent.

## MVP3 - reconnect, tab chrome

`event-log.test.mjs` covers `src/event-log.js` directly: seq assignment,
replay-from-seq, the byte-cap eviction, and the gap case (`sinceSeq` older
than what the log still holds - the caller gets a full resend instead of a
replay with a hole in it). `session-registry.test.mjs` covers the same
thing one layer up: `attachClient(id, ws, sinceSeq)` sends only the delta
on a reconnect, and a fresh attach still gets everything. `server-auth.test.mjs`
covers the new `GET /api/sessions/:id` route's auth (used by the client to
check a remembered session is still live before rejoining it) and its 404
on an unknown id.

**Not covered by unit tests, hand-verified only:** everything client-side -
`public/app.js`'s actual websocket reconnect-with-backoff loop,
`localStorage`-based rejoin-on-reload (`cockpit:activeSession`), and
`public/tab-chrome.js`'s title/favicon/needs-attention behavior. These need
a real browser (jsdom doesn't cover WebSocket/localStorage/document.hidden
convincingly enough to be worth the harness). Manually verified per the
plan's MVP3 Verification section: closing and reopening a tab mid-turn
rejoins the same session with no gap or duplicate messages; a killed
connection auto-reconnects with backoff and catches up; two tabs on one
session both render and either can send; an unfocused tab whose turn
finishes shows the needs-attention favicon/title, cleared on refocus.

**Not covered by unit tests:** `registry.loadEarlierHistory()`'s SDK
`getSessionMessages` round trip (unlike `startSessionImpl` and `rewind.js`'s
`storageOp`, it calls `getSessionMessages` directly without an injectable stub),
and the live `canUseTool`/plan-mode wiring in `src/session.js` itself.
(`src/rewind.js` is now unit-tested via `storageOp` in `rewind.test.mjs`,
alongside `codex-rewind.test.mjs` and `grok-rewind.test.mjs`.) Both
were verified by hand against a real session while building MVP2 - see the
session.js comment above `canUseTool` for what was confirmed live (default
mode auto-denies with no callback configured; `acceptEdits`/`bypassPermissions`
resolve without ever calling the callback; every gated tool call routes
through it now, not just `ExitPlanMode`). `countWithinTokenBudget` (the
pure logic behind the resume tail) and `createSession`'s seeding *are*
covered - only the actual `getSessionMessages` fetch inside
`loadEarlierHistory` isn't. Worth a scripted regression test if this area
gets touched again.

The turn-index math `resolveTurnUuid` depends on **is** covered even though
`resolveTurnUuid` itself isn't: `isRealUserTurn`/`countRealUserTurns`
(`session-history.test.mjs`) is the shared definition of "what counts as a
turn" that both it and `session.js`'s `turnCounter` seeding must agree on,
and `createSession`'s `turnIndexOffset` threading is asserted directly
(`session-registry.test.mjs`). That was the actual bug (turnCounter reset
to 0 on every resume, drifting out of sync with the full-transcript index)
- the untested part now is only the `getSessionMessages` fetch plumbing
around it, same as `loadEarlierHistory`.

Two residual edges on the turn-index fix, known and accepted rather than
silently unhandled: a resumed session whose history fetch fails (network
blip, wrong cwd) is caught and flagged `turnIndexUnreliable` - `rewind()`
refuses to run on it rather than mistargeting, covered in
`session-registry.test.mjs`. A `/clear` mid-session resets `turnCounter`
in `session.js` on the SDK's `conversation_reset` message - covered now in
`session.test.mjs` (added the `queryImpl` injection point specifically for
this). What that test does **not** verify - because it's a property of the
real SDK's transcript storage, not of this code - is whether
`resolveTurnUuid`'s `getSessionMessages` read is itself scoped to the
post-clear conversation or still spans pre-clear history too; see the
comment in `session.js` for what's actually unverified there. Worth a
manual check against a real session if rewind-after-`/clear` matters in
practice.

`integration.manual.mjs` is **not** part of `npm test`. It spawns a real
Haiku session through the actual Claude Agent SDK, so it costs a few cents
and takes ~10-20s. Run it by hand after touching `src/session.js`:

```
node tests/integration.manual.mjs
```

It's the regression test for the streaming-input priming-sentinel fix (see
the comment in `src/session.js`): without it, `system/init` never arrives
when `query()` is fed an `AsyncIterable` prompt, and the session hangs
forever. It also checks the compose box's most interesting failure mode
per the plan's Verification section - sending a second message while the
first turn is still running queues it rather than dropping or interleaving it.

`ask-session.manual.mjs` is likewise manual-only (~2 live Haiku sessions, a few
cents). It checks that a session's own model calls the `ask_session` tool
(`src/cockpit-tools.js`) when told to consult a sibling session, and relays the
answer. The tool's plumbing (peer listing, answer-as-tool-result, deadlock
guard) is unit-tested in `delegation.test.mjs`; only the model actually choosing
the tool needs a real session.

Codex reaches the same tools through the cockpit's own MCP endpoint
(`src/cockpit-mcp.js`, `src/routes/mcp.js`): `mcp-endpoint.test.mjs` covers the
JSON-RPC handling, the per-session bearer auth and the thread config, and
`codex-session.test.mjs` covers the MCP tool-call approval prompt.
`ask-session-codex.manual.mjs` (a live Codex thread plus a live Haiku session
and the server in-process, a few cents) is the end-to-end check; run it with
`ASKER_MODE=default` to also exercise the approval prompt.

Session-ending errors: `session-error.test.mjs` covers the classifier (an
exhausted balance or HTTP 402 reads as a plain explanation quoting the provider,
anything else shows its message and never the stack), `session-registry.test.mjs`
covers that the browser broadcast carries no stack frames, and `grok-acp.test.mjs`
covers keeping the cause from a JSON-RPC `error.data`. Hand-verified only: how the
text renders in the transcript's error block.

The ask deadlock guard is covered in `delegation.test.mjs` (it refuses only a
real wait cycle: a mutual wait names the asker, a three-session loop names the
chain, and an ask to a target blocked on a third session queues instead; an
aborted or pre-aborted ask releases the asker) and `mcp-endpoint.test.mjs` (a
dropped `/mcp` connection frees the session). Hand-verified only: that a real Codex interrupt or tool
timeout actually closes its HTTP connection to `/mcp/:id`. A cancelled ask
still runs on the target and its answer is discarded.

## Model-aware thinking controls

`src/thinking-rules.js` (shared verbatim with the browser) decides, per
model, whether Off works (always / only at low-high effort / never) and
whether the 4k/10k/32k presets mean anything. Unit-tested in
`thinking-rules.test.mjs`. The `thinking` and `effort` routes reject an Off
or effort choice the rules block (`routes-coverage.test.mjs` and
`server-auth.test.mjs` exercise HTTP route dispatch with stubbed sessions);
the `public/app.js` dropdown wiring (`applyThinkingRules`, the "thinking on
(off ignored)" badge) is hand-verified only - no jsdom.

Three manual probes back the rules; none run in `npm test`, each costs a few
cents, and from WSL they need Windows node (`node_modules` only holds the
win32 native binary):

- `thinking-default-probe.manual.mjs` - unset thinking is adaptive-on (Opus 5).
- `thinking-off-sonnet55-probe.manual.mjs [effort]` - Off on Sonnet 5.5: works
  at high, silently ignored at xhigh, never a 400.
- `thinking-updates-display-probe.manual.mjs` - the SDK rejects the `updates`
  display at runtime, so the display dropdown stays summarized/omitted.

## Changes tab: net diff + git sources

Unit-tested:
- `changes-model.test.mjs` - folding Edit/MultiEdit/Write calls into one net
  diff per file (chained edits merge, undone edits vanish, Write resets),
  region headers, and `git diff` text split into per-file sections with counts.
- `sdk-adapter.test.mjs` - `workspaceDiff` modes (unstaged / staged / HEAD)
  against a real temp git repo, rejection of unknown modes, and the
  header-only stub for an untracked file whose diff overflows the buffer.
- `changes-model.test.mjs` also covers `diffFromResponse` (non-OK / non-JSON
  `/diff` replies become errors, never "No changes.") and the no-phantom-line
  rule for Write content ending in a newline.

`frontend-panels.test.mjs` covers `detail-pane.js` Changes-tab scroll/focus/diff
preservation, `followLive`, `showWorkspaceDiff` null guarding, and listener
teardown. Hand-verified only: the full browser layout, source dropdown click-through,
and Refresh button in `detail-pane.js`. The session net diff is rebuilt from the
edit calls, not read from disk, so edits made by Bash or outside the session only
show under the Git sources.

## Drop/paste uploads

`uploads.test.mjs` covers `src/uploads.js`: filename sanitizing (path
traversal, odd characters, length), the self-ignoring `.gitignore` in
`.claude/cockpit-uploads/`, and the raw-body size cap. `routes-coverage.test.mjs`
covers `POST /api/sessions/:id/upload` (auth, 413 over-limit, 400 empty body,
symlink safety, and saving valid files), and `frontend-panels.test.mjs` covers
`public/drop-target.js` caret preservation and session-switch token guards.

**Hand-verified only (no jsdom):** live browser drag/drop and clipboard paste
interactions in `public/drop-target.js`.

## Tab title states and tool-call visibility

No unit tests: both are pure client-side DOM behavior (no jsdom here).

**Hand-verified only:** `public/tab-chrome.js`'s favicon emoji priority
(pending approval/question, then needs-attention, then error, then running;
idle has none) and `approval-panel.js` driving `setPendingApproval` from the
queue (stays set until the request resolves, not cleared on focus). The Settings >
Display "Tool calls in the transcript" select and the activity bar's "Show tool
calls" reveal button, whose hiding is CSS-only (`:has()` keeps running or failed
groups in Hide successful) in `style-transcript.css`.

## Chain

`chain-transcript.test.mjs` covers `src/chain-transcript.js` (the full markdown transcript: numbered turns, capped tool results, thinking dropped; the pointer-plus-last-exchange handoff and its whole-read vs search threshold; the 0600 temp file and week-old pruning). Hand-verified only: that a real Claude session reads the temp file without a permission prompt via `additionalDirectories`, and that Codex/Grok can read it at all (they ignore `additionalDirectories` today).
`chain-summary.test.mjs` covers `src/chain-summary.js` (now only the fallback recap when the transcript file cannot be written; kept text including
multi-line replies, one line per tool call, dropped tool results/thinking,
merged assistant chunks, newest-first budget with an omitted count, empty
history). `chain-policy.test.mjs` covers the pure rules: list order and no
revisits (`nextTargets`), option validation, the rate-limit phrase match for
Grok/Codex, and `presence.js` (away after the threshold, the forced switch).
`chain.test.mjs` covers the registry against a stubbed session: ask offers,
chain while away, offer-then-chain once the user leaves (mock timers), the
ask-when-present switch, skipping an account that fails to start, the stop at
the end of the list, an account never reused, Codex's structured limit cause, Grok error-text
detection and its recovery, one in-flight chain per session, reset keeping the policy,
the chain log, and `chain.js`'s session start (same folder, the folder's
permission mode or inherit, accounts-used list passed on).

`routes-coverage.test.mjs` covers `POST chain` / `POST chain-policy` /
`GET chain-log`, and `frontend-panels.test.mjs` covers `public/chain-ui.js`
target encoding/decoding, state rendering, list editing, chain-now, and log
loading. **Hand-verified only:** a real rate limit, a real cross-provider start,
the Grok/Codex limit wording (neither CLI was installed when this was written),
and the presence pings from real tab activity.

## `@` file picker triggering

`file-picker.test.mjs` covers when an `input` event starts a file search: typed
`@`, pasted text containing `@` (ignored), and a query pasted after a typed `@`.
Dropdown rendering and keyboard selection are hand-verified only.

Git pull guard (`src/git-pull-guard.js`): `git-pull-guard.test.mjs` covers
command recognition, the Claude hook and the server-wide switch, and
`routes-coverage.test.mjs` covers `/api/pull-guard`. `provider-guards.test.mjs`
covers Codex, Grok, and Antigravity session enforcement; the popup and settings
checkbox are hand-verified only. The check reads command text, so scripts and
aliases can get past it.

Git commit guard (`src/git-commit-guard.js`) and root-folder guard
(`src/root-folder-guard.js`): `git-commit-guard.test.mjs` covers attribution
blocking, scoped `/commit` validation, shell-wrapper unwrapping (`-c`/`-F`),
git push detection, and global persistence in `~/.prompt-cockpit/settings.json`;
`root-folder-guard.test.mjs` covers literal/PowerShell (`New-Item`, `ni`,
`-Path`/`-Name`, quoted separators) directory checks. `provider-guards.test.mjs`
verifies enforcement in Codex, Grok, and Antigravity sessions, and
`routes-coverage.test.mjs` covers `/api/git-guard`.

Command checks (`src/command-rules.js`): `command-rules.test.mjs` covers
recognition, the server-wide switches and the Claude hooks; `routes-coverage.test.mjs`
covers `/api/command-rules`, and `provider-guards.test.mjs` covers Codex, Grok,
and Antigravity session enforcement. The dialog and settings checkboxes are
hand-verified only. Codex and Grok only see commands they ask permission for,
and do not report background runs, so a backgrounded sleep sent for approval
there is blocked too.

## Antigravity

- `antigravity.test.mjs` covers binary/shim resolution (`AGY_BIN`, Windows `.cmd`
  `shell: true` fallback), safe arg checks, `parseAntigravityModels`, quota
  conversion (`agyUsageToPanel`), mode mapping, `agyUpdateToMessages` /
  `usageFromAgyResult` / `contextUsageFromAgyUpdate`, session listing/history
  helpers, and pricing via `costForUsage`.
- `antigravity-session.test.mjs` covers `startAntigravitySession` lifecycle:
  init, model/effort/mode updates, `session/load` replay suppression while
  preserving initial `usage_update`, `config_option_update` mode sync, turn
  `lastContextUsage` reset, `sendNow` tail reordering, `resolveApproval`,
  `supportedAgents`/`reconnectMcpServer`, and error/close guards.
- `antigravity-modules.test.mjs` covers `antigravity-cli.js` (`parseJsonOutput`
  log prefixes/trailing logs, `maxBuffer`), `antigravity-extensions.js`
  (`@scope/name` plugins, `parseAgyMcpList`, CLI error surfacing, partial reload
  counts), `antigravity-history.js` brain transcript discovery/parsing,
  `antigravity-terminal-output.js`, and `antigravity-rate-limits.js`.

## Rewind

- `rewind.test.mjs` covers Claude `resolveTurnUuid`, `forkConversation` (via
  injectable `storageOp`), `isSafeSessionId` enforcement, and `rewindFiles`.
- `codex-rewind.test.mjs` covers `resolveCodexRewindTurn` and
  `rewindCodexConversation` (dry-run preview, boundary verification, error
  propagation, multi-prompt turn rejection).
- `grok-rewind.test.mjs` covers `resolveGrokPromptIndex`.

## Auth, shutdown & route coverage

- `operator-auth.test.mjs` covers `tokensEqual`, `resolveOperatorToken` (env vs
  persisted file vs minting), and `patchFetch` attaching `X-Cockpit-Operator`
  only to same-origin `/api/` URLs while preserving `Request` headers.
- `server-shutdown.test.mjs` covers `closeAllSessions`, `createShutdownHandler`
  (teardown ordering, double-Ctrl+C idempotency, safety exit timeout), and
  `closeCodexAppServerManager`.
- `routes-coverage.test.mjs` covers `src/routes/*` HTTP route behavior with
  stubbed registry/deps: `/api/sessions/:id/upload`, `/chain` / `chain-policy` /
  `chain-log`, `/api/stats`, `/api/hidden-accounts`, `/api/git-guard` /
  `/api/pull-guard` / `/api/command-rules`, `/api/sessions/:id/terminal`,
  `file-suggestions` / `file-size` symlink/traversal guards, per-provider
  `effort` defaults, and `/mcp/:id` JSON-RPC 2.0 error envelopes.

## Global stats, hidden accounts, terminal output & updates

- `global-stats.test.mjs` covers `aggregateGlobalStats`, `computeStreaks`,
  range filtering, `getCachedStats` staleness/dedupe/cache cap, and
  `computeGlobalStats` across Claude accounts, Grok, Codex, and Antigravity
  transcripts (plus `/api/stats` range validation).
- `hidden-accounts.test.mjs` covers `hidden-accounts.js` visibility rules,
  at-least-one-visible validation, stats/chain filtering, and mtime/size cache
  invalidation against `server-settings.js`.
- `plan-usage-panel.test.mjs` covers `public/plan-usage-panel.js` pure helpers
  (`paceMark`, `weekShares`, `formatResetCountdown`, `oldestReadingMs`).
- `terminal-output.test.mjs` covers `src/terminal-output.js` and
  `createClaudeTerminalOutput` (eviction, UTF-8 multi-byte decoding, `older`
  pagination on empty pages, concurrent compression) and
  `agent-transcript.test.mjs` covers `src/agent-transcript.js` (non-object
  `.meta.json` and malformed JSONL filtering).
- `update-check.test.mjs` covers version comparison, 4h quiet-window caching,
  snooze persistence, concurrent `check()` sharing, and non-object JSON probe
  rejection.

## Frontend criticals & panels (DOM stub)

- `frontend-criticals.test.mjs` and `frontend-panels.test.mjs` use
  `tests/helpers/dom-stub.mjs` (plus stubbed `fetch`/`WebSocket`/`localStorage`)
  to test `app.js`, `stream-view.js`, `approval-panel.js`, `detail-pane.js`,
  `stats-panel.js`, `history-pane.js`, `global-stats-panel.js`,
  `plan-usage-panel.js`, `session-controls-panel.js`, `session-list-pane.js`,
  `chain-ui.js`, `ask-picker.js`, `model-picker.js`, `list-panel.js`,
  `mcp-panel.js`, `plugin-panel.js`, `settings.js`, `drop-target.js`,
  `dir-browser.js`, `prompt-history.js`, `agent-liveness.js`, and `index.html`
  WAI-ARIA attributes. Uncovered without jsdom: `turn-chart.js` SVG/slider DOM
  interactions and full browser layout/focus behavior.
