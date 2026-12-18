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

## Process ownership, shutdown, and orphan reaping

**Run the suite as `node --test tests/`.** Node 20's `--test` has no glob
support, so `package.json`'s `node --test tests/*.test.mjs` only works where
the *shell* expands the glob (bash/zsh) - in PowerShell or cmd it is passed
through literally and the runner finds nothing. Naming the directory works
everywhere; it also picks up `*.test.mjs` only, so the `*.manual.mjs` files
stay excluded either way. **Never run a `*.manual.mjs` file to "check the
suite"** - several spawn real, paid CLI sessions.

Four files cover this feature, and the split between them is deliberate:

- `json-store.test.mjs` - the atomic write/queue helper. `updateJson` mutates
  in place and refuses a corrupt file; `replaceJson` returns the value to
  write and replaces one (that is `runtime.json`, where refusing would mean
  silently not recording PIDs). Also pins the two properties `child-tracker`
  leans on: writes land in call order, and awaiting one is a full flush of
  everything queued before it.
- `child-tracker.test.mjs` - the registry, ref-counting for Codex's shared
  app-server, start-time tolerance, the four `verifyEntry` verdicts, the
  owner discriminator, and refuse-to-kill-when-unverifiable. Every probe and
  kill is injected, so nothing is spawned and nothing is killed.
- `shutdown.test.mjs` - ordering, idempotence, the grace period, and one bad
  hook not stranding the CLIs, all against fakes.
- `shutdown-integration.test.mjs` - the seam between the three. This one
  exists because every critical found in the final review of this feature was
  invisible to the three files above: they fake each other's boundaries, and
  `shutdown.test.mjs` in particular models `tracker.list()` as independent of
  `registry.closeSession()` when in production closing a session was exactly
  what emptied the tracker. It drives the **real** registry, tracker, Codex
  app-server manager and shutdown against bare `process.execPath -e
  'setInterval(...)'` children, and asserts the properties those bugs broke:
  a survivor of the grace period is really killed, `runtime.json` really ends
  `[]`, a child that dies on its own releases its entry, and an entry owned by
  a still-live cockpit PID is left alone. The kill is the real OS kill
  (`taskkill /t /f` on Windows, `process.kill` elsewhere) - the point is that
  the process is gone, not that a stub was called. No provider CLI, no
  network, no cost. Only the OS start-time probe is injected, since the real
  one shells out to PowerShell/`ps` and nothing here is testing PowerShell.

**Not covered by unit tests, hand-verified only** - all three are the parts
that cannot be faked without testing the fake instead:

- **The real Ctrl-C path.** `process.stdin.setRawMode(true)` means the OS
  never delivers `SIGINT`, so the TTY keypress handler in `server.js` is the
  only Ctrl-C the process sees. Verify by hand: `npm start`, open a Grok
  session and send one message, note the pid in
  `~/.prompt-cockpit/runtime.json`, press Ctrl-C. Expect `shutting down
  (keypress-ctrl-c)…`, a terminal that still echoes (that is
  `setRawMode(false)`), `Get-Process -Id <pid>` finding nothing, and
  `runtime.json` back to `[]`. Repeat with one Codex session, and with two
  Codex sessions open (one shared app-server pid, killed once). Repeat once
  more pressing Ctrl-C twice, which must exit immediately rather than wait.
- **The real `taskkill` tree-kill.** Only `shutdown-integration.test.mjs`
  exercises the actual kill, and only against a plain node child - not
  against a Windows `.cmd` shim with a grandchild under it, which is the case
  `/t` exists for. Verify by hand whenever the Grok or Codex launcher changes
  how it resolves a binary.
- **The real PowerShell/`ps` start-time probe.** Its output parsing (`Date.parse`
  over `Get-Process | StartTime.ToUniversalTime().ToString('o')` and over `ps
  -o lstart=`) is fake-driven in every test, because a real probe makes the
  suite spawn a shell and vary by OS. The 3s tolerance exists precisely
  because those two formats round differently, so re-check it by hand after
  `taskkill /f`-ing a cockpit: the next start must either reap the orphaned
  CLI or log a refusal naming the pid. A silent no-op means the probe is
  returning something `Date.parse` cannot read.

## Superagent core (Plan 2)

`src/superagent/` is a library (wired into `src/server.js` by Plan 6, below); the `author`, `brainstorm`, `review`, `per-task` and `human` phase kinds run (the `milestone-1` and `milestone-2` fixtures, and since Plan 5 the default pipeline, which starts with the brainstorm). One test file per module:

| Module | Test file |
|---|---|
| `config.js` | `superagent-config.test.mjs` |
| `store.js` (`events.jsonl` truth, `state.json` cache) | `superagent-store.test.mjs` |
| `worktree.js` | `superagent-worktree.test.mjs` |
| `results.js` (attempt results, validation) | `superagent-results.test.mjs` |
| `prompts.js` (role templates, job card, prompt-surface test) | `superagent-prompts.test.mjs` |
| `sequencer.js` | `superagent-sequencer.test.mjs` |
| `runner.js` | `superagent-runner.test.mjs` |
| `index.js` (`createSuperagent`) | `superagent.test.mjs` |
| `milestone-2` pipeline end to end (Plan 3), the default pipeline's brainstorm and answered questions (Plan 5) | `superagent-pipeline.test.mjs` |

The runner and end-to-end tests use the real `session-registry.js` with one `fakeStartSession` per session (`sessionFactory` in `superagent-helpers.mjs`, which spreads the real registry and overrides only `createSession`) and real `git` in temp repos. No model, no network, no cost.

`superagent-pipeline.test.mjs` drives `createSuperagent` with `tick()` and `scriptedWorker` (`superagent-helpers.mjs`): a fake worker that reads the job card from a session's first `sendInput`, runs a per-purpose handler that commits real files in the job's worktrees, and publishes `result.json`. Only the happy path runs every phase with workers; the other `milestone-2` scenarios fast-forward the earlier phases through the store and run just the loop under test, and the Plan 5 scenarios run the default pipeline from its brainstorm with workers. About 80s, nearly all of it git process spawns. `initRepo` sets `core.fsmonitor false`, because a machine-wide `core.fsmonitor=true` leaves one daemon running per temp repo.

**Not covered by unit tests, hand-verified only (not yet run):** all three are observed by `tests/superagent-two-phase.manual.mjs`, which needs the user's approval to run (floor estimate about $0.50; Plan 1's probes cost 10-30x their header estimates).

- **Real `auto`-mode behaviour.** Whether the SDK calls `canUseTool` for an ordinary tool such as Bash when a worker runs in `auto` with `sdkOptions.interceptEveryPermission`. `src/session.js` says it skips it; spike S1 saw it only for `AskUserQuestion`. Until observed, the unattended-denial path is proven only against the fake. **Resolved by the 2026-11-04 probe run: the SDK skipped canUseTool for Bash in auto; commits succeed and the deny rule does not constrain ordinary tools.**
- **`maxTurns` semantics.** Whether it counts per prompt or per session in streaming input, and the real `error_max_turns` subtype.
- **PreCompact through `sdkOptions.hooks`.** Whether a real firing reaches `events.jsonl` as a `precompact` line.

Not built (as of Plan 5: the router, the automatic brainstorm and `answerQuestion` now exist, see below): manual mode, usage ledger and caps, UI, server wiring, worktree removal.

## Superagent pipeline (Plan 3)

Unit and integration tested (no model, no network):

- `superagent-pipeline.test.mjs` scenarios: the `milestone-2` happy path (spec to accept with two dependent tasks), a contested blocker reaching the verifier (`verified:false` proceeds as disputed-not-verified; confirmed parks `needs-you` with the evidence), the task review loop (changes, fix, approve; the verifier path at `taskReviewRounds`), and test-failure routing into fix tasks.
- Results validator rules (`superagent-results.test.mjs`): review verdict/findings and dispositions, `tasks.json` shape (ids of at most 12 characters, no deadlocking dependencies), per-purpose required outputs, implement report and commit evidence.
- Sequencer loop rules (`superagent-sequencer.test.mjs`): review loop rounds and the failed-attempt cap, final-pass blocker rule, per-task launch order, test routing.

Only observed by the manual probe `tests/superagent-pipeline.manual.mjs` (not yet run; no cost cap beyond a 40-minute deadline and the attempt limits; every role runs Sonnet 5.5 (the installed SDK's bundled Claude Code rejects claude-opus-5-5, so the probe overrides the Opus roles; PROBE_KEEP_MODELS=1 skips that); maxRounds stays at the fixture default of 3 review rounds per review phase because config cannot override it):

- Whether real reviewers produce a parseable verdict/findings with the dispositions the validator wants.
- Whether real planners produce a valid `tasks.json` with ids of at most 12 characters.
- Whether the real implementer reports the `verify` check.
- Whether `auto` mode lets workers commit in every phase.
- How long a full pipeline takes.

## Superagent router (Plan 4)

Unit tested (no model, no network; the router's `query` is always injected):

- `superagent-router.test.mjs` (`router.js`): the pure parts (`estimateTokens`, `allowedActions`, `buildRouterRequest` with its truncation order and over-limit refusal, `validateRouterOutput` including the output cap and missing usage) and `createRouter().decide` against a fake `query` (isolation options, `apiKeyHelper` passthrough, the settings `env` block merged into the spawn env, allowlist, timeout, abort, isolation-breach guard, usage totals).
- Sequencer routing (`superagent-sequencer.test.mjs`): the `route` action for eligible failures after the attempt cap, repeated-error and back-off checks, and applying a `router-decided` decision (`retry`, `retry-alternate`, `retry-handoff`, `escalate`, stuck why `router-escalated` / `router-failed`).
- Supervisor routing (`superagent-pipeline.test.mjs`): non-blocking per-job routing, per-job cancellation on `stopJob`/`stop`, confirmed decision appends with retry and no second model call, and no router injected keeps the code-only retries.

Only observed by the manual probes (not yet run; they spend real money):

- `tests/superagent-router.manual.mjs` makes three real Haiku calls through `createRouter().decide`: a worst-case ASCII card, the same in CJK, and a 50-token output cap. It checks that the real total input stays at or below the pre-send estimate and under 6000, and whether `CLAUDE_CODE_MAX_OUTPUT_TOKENS` is honoured (unverified at SDK 0.3.318; the post-call check stays either way).
- `tests/superagent-pipeline.manual.mjs` now injects `createRouter()` and prints each `router-decided` (action, note, estimated vs real input tokens, latency), which shows whether a real router picks sensible actions in a full job.

Why manual: the real SDK call, the CLI's auth and the real tokenizer are not injectable. The notification-text router call is not built.

### Router after the 2026-11-05 probe (final fix wave)

The first real run of `superagent-router.manual.mjs` failed; its findings are in `.superpowers/sdd/2026-11-05-superagent-p4-router/router-probe-findings.md`. What changed, and where it is tested:

- `CLAUDE_CODE_MAX_OUTPUT_TOKENS` is a hard API max, not a soft cap: a reply over it fails the call ("exceeded the N output token maximum"). Haiku 5.5 thinks on every call and thinking counts as output, so the env cap is now `routerMaxOutputTokens + ROUTER_THINKING_ALLOWANCE` (1000), and `routerMaxOutputTokens` (at most 4000, `superagent-config.test.mjs`) limits the ANSWER: `result.usage.output_tokens` less `output_tokens_details.thinking_tokens`, checked after the call (`superagent-router.test.mjs`).
- `usage` keeps the router's own request (`requestInputTokens`, `requestOutputTokens`, `thinkingTokens`, from `result.usage`) apart from the spend (`inputTokens`, `outputTokens`, cache fields, `totalInputTokens`, `costUsd`, from `modelUsage[model]`, which folds in a hidden ~2,951-token request). The router probe's gate is on request input: `usage.requestInputTokens <= estimatedTokens <= 6000`.
- Fail-closed additions in `superagent-router.test.mjs`: a non-positive-integer `maxOutputTokens` (`bad-limit: maxOutputTokens`, no call), a result before any `system/init` or an init without its `tools` / `mcp_servers` / `plugins` list (`isolation-breach`), character caps for space-free text (cards and the 300-character note limit).
- `superagent-pipeline.test.mjs`: an `aborted` error the supervisor did not cause is recorded as a router failure, and the trigger's `model` is the failed attempt's own model. `superagent-sequencer.test.mjs`: the per-task cap and a review scope's repeated error win over routing.
- The router probe now makes four calls; the fourth (`thinkingAllowance: 0`) shows the API failing at a 50-token env cap. Both new informational calls still never fail the run.

## Superagent brainstorm and answers (Plan 5)

Unit and integration tested (no model, no network; scripted workers):

- `superagent-config.test.mjs`: the default pipeline's first phase has kind `brainstorm` (first and unique, with a `stand-in` model), and `limits.questionsPerScope` defaults to 3.
- `superagent-store.test.mjs`: `question-answered` sets the job running again only when it answers the open question, and replays the same way; `attempt-ended` keeps `questions`, `answers`, `escalated` and `tokens`; the brainstorm phase advances only on an `ask` with no questions.
- `superagent-results.test.mjs`: the `ask` and `answer` schemas (at most 5 new questions, a final ask may not ask, the stand-in answers exactly the open questions or escalates one), the brief and spec headings check, and the `-r<round>` verifier paths of an extra round.
- `superagent-prompts.test.mjs`: card fields `exchanges`, `openQuestions`, `maxQuestions`, `resultVia` and `userAnswers` (scoped to the asking phase or task), a phase review's `previousResponse` (the previous round's response, or its own round's in an extra round), the `brainstormer.md` and `stand-in.md` templates, and the contract's `ask`/`answer` carve-outs.
- `superagent-sequencer.test.mjs`: the brainstorm turns (`brainstormAction`, the exchange and token caps), `brainstormLog`, the stand-in escalation detail, an interrupted stand-in relaunching on the same batch, answered questions relaunching their scope without consuming the attempt cap, the question cap (its detail names the tripping `attemptId` and `question`), and the extra review round after an answered confirmed blocker with its carried findings.
- `superagent-runner.test.mjs`: every ask is denied, the brainstormer's included; the stand-in launches with `tools`/`disallowedTools`, and its final message is parsed and materialised as `result.json` on the first scan (with the documented loss window when the row goes before any scan); `tokens` from the row's usage totals.
- `superagent-pipeline.test.mjs`: on the default pipeline, the automatic brainstorm reaching `spec` with the brief; a stand-in escalation answered with `answerQuestion` and resumed, also across a supervisor restart; `answerQuestion`'s refusals (wrong state, a budget question, a repeat, bad text, an unknown job) with `events.jsonl` unchanged; an answered spec question; the fourth question in a scope stuck as `question-cap`; and a dismissed verifier-confirmed blocker closing after the extra round (a project config sets spec-review `maxRounds: 1`, since the `milestone-2` fixture is frozen at 3).
- `superagent.test.mjs`: `createJob({ mode: 'manual' })` refused with `ERR_MODE_UNSUPPORTED` on a pipeline with a brainstorm, and accepted on `milestone-1`. Superseded by job modes (2026-11-27): `'manual'` is now refused on every pipeline with `ERR_INVALID_REQUEST`, see "Superagent job modes" below.

A dismissed blocker on a task whose `repos` exclude `primary` still needs a commit in a task repo plus the `verify` check (Plan 3's task-fix evidence rule), so a "leave it" answer may force a token commit.

Hand-verified only (not yet probed; the user deferred every probe to the end of the plans): whether the real SDK honours the stand-in's `tools: ['Read', 'Grep', 'Glob']` and `disallowedTools: ['mcp__*']`, and whether a real stand-in returns a parseable result as its final message. Both are proven only against `fakeStartSession`.

Token counts are an under-count only for attempts finished by reconcile after a restart (`tokens: null`, counted as 0); a removed attempt records the last scanned snapshot of its row.

## Superagent view (Plan 6)

Unit-tested (all in `npm test`, no network, no real session):

- `superagent-owner-lock.test.mjs`: first acquire, a live owner refused, a dead owner taken over, simultaneous acquire and simultaneous stale takeover each with exactly one winner, the put-back of a fresh lock moved by mistake, a claim emptied after a successful rename, a rename refused while racing an unlink (retried once), a failed identity write publishing nothing, leftover `*.tmp`/`*.claim` files ignored, an unparseable lock occupied, and release removing only our own lock. The races run against an injected fs; they are interleavings, not real parallel processes. The three-contender and mid-takeover-error residuals in the file header are not tested (see `backlog.md`).
- `superagent-host.test.mjs`: the host lifecycle (off, init loading config before the supervisor, `error` on a corrupt config, `not-owner` with and without a port, router on only with an `apiKeyHelper`), `admit`/`read`, `stop()` blocking launches and waiting for admitted actions, the shared 2500 ms `stop()`/`afterClose()` budget, shutdown during initialisation, a supervisor that fails to start, the real default factories under a temp root (including the default supervisor reading global workflows from `<root>/workflows`), `notificationsReady()` false while off, initialising, waiting on `supervisor.start()`, `not-owner`, `error` and stopped, and true once `start()` has resolved (ready, and stopping after that), and `wireSuperagent` registering both hooks before init.
- `superagent-routes.test.mjs`: `GET /api/superagent` and job detail, job creation (defaults, a missing folder, coded errors as 400), a repeated answer as 409, an answer without a `needsYouSeq` as 400 and a stale one as 409, accept and stop, an unavailable host, the artifact route's error mapping and the merged `/api/notifications` (with `superagentReady`, and one throwing source logged while the other is still served). `superagent.test.mjs` checks that `answerQuestion`/`accept` with a stale `needsYouSeq` append nothing. `autopilot-routes.test.mjs` checks the server's real `/api/notifications` body. `ERR_DUPLICATE_REPO` is covered here and in `superagent.test.mjs`.
- `watch-only.test.mjs`: every mutating session action, `DELETE /api/sessions/:id` and the ws input types refused for a superagent worker session (token checked first), reads and other sessions unaffected, and attach-token reporting `watchOnly`.
- `superagent-view-model.test.mjs`, `superagent-artifacts.test.mjs`: the pure job summary, phase chips, attempt caps, `needsYou.answerable`, notification entries and keys, a corrupt job summarised without throwing, and `readArtifact` including real-path containment (a linked file or parent directory pointing outside is refused, large files truncated). The file-symlink case skips on Windows without symlink privilege (the 1 skipped test).
- `notify-dedupe.test.mjs`: first poll records without notifying, one notification per new entry, two tabs' overlapping claims notifying once (Web Lock) and the tag-only fallback without locks, storage errors, `keep` preserving `superagent:` keys across a restart (ready with a key, a not-ready poll without it, ready again: not re-notified, while a non-superagent entry is still claimed), and the module being served to the browser verbatim.

Hand-verified only. There is no jsdom, so `public/superagent-view.js`, `entry.js` and `notifications-panel.js` have no automated coverage. Task 11's Playwright run against a Cockpit on a temp `COCKPIT_HOME` (seeded by `tests/superagent-view-fixture.manual.mjs`, which proves with a fake registry that nothing launches and exits non-zero otherwise) verified: status states, refused-folder errors (not a repo, no commits, duplicate repo, missing folder, path too long), the three panes, the artifact viewer, the bell and badge, an `<img onerror>` question rendered as text only, Accept, Stop, a second tab's stale Accept giving a 409, one browser notification per new entry across two tabs, and reload.

Final fix wave, same setup (temp `COCKPIT_HOME`, `CLAUDE_CONFIG_DIR` empty so the router was off, port 4399, fixture's NO-LAUNCH CHECK PASSED first, server stopped after; no answer sent, no job created): a bell entry clicked in a regular tab, and in the Superagent tab itself, selected the job in the existing Superagent tab without reloading it (a `window` marker survived, no third tab) and kept both a typed New job idea and a typed answer draft; `superagentReady: true` from the real server; a stale and a missing `needsYouSeq` answered 409 and 400 by curl with `events.jsonl` unchanged; with `/api/notifications` routed to `superagentReady: false` in both tabs the `cockpit:notifiedKeys` record kept all three keys, and the next ready poll with one extra key showed exactly one (stubbed) notification; and the fixture with a corrupt `config.json` printed the DO NOT START banner and exited 1. Not verified: whether the browser actually raises the found Superagent tab on `focus()`.

Plan 7 Task 9, same setup (the fixture now also seeds a Troubleshooting job at `ready-to-try`, an in-place Feature job paused at `folder-changed` on `<repoDir>-inplace`, and an invalid global `workflows/broken.json`; NO-LAUNCH CHECK PASSED over the six jobs first): the Workflow select listing Feature, Troubleshooting and the broken file disabled with its first error on hover and below; a primary folder with a project workflow adding it on refetch while keeping a still-valid selection; an invalid project `feature` override as the default leaving "Choose a workflow" selected (submit blocked) with the default's first error shown; `defaultNote` from a `config.json` naming an unknown workflow (needs a restart: the config is read at boot); the in-place checkbox and note on the primary and an added folder, and the request body's `inPlace`/`workflow` (captured by a page-level `fetch` stub, not sent); an in-place create on a dirty temp folder refused inline with `ERR_FOLDER_DIRTY`, with the folder's status, HEAD, branches and exclude file unchanged (since 2026-11-18 a dirty folder is admitted with its paths recorded as `pendingChanges`, so this refusal is no longer reachable from the view and was not re-verified); the workflow name in the job list and detail; the Troubleshooting job's Ready to try showing `testReport` (no brief block) while the Plan 6 job still shows Test report and assumptions; the paused job shown as `paused`, its folder-changed text in a non-terminal Paused box, its `in place` marker, and its gated attempts labelled "paused before launch"; and, after stopping that job, "This folder is still on the job's branch.". `superagent-view-model.test.mjs` covers `pausedBeforeLaunch` and gated attempts listing no artifacts.

Plan 7 final fix wave, NOT hand-verified (no browser was run): Create refusing with `Wait for the workflow list to load.` while the list is loading or was listed for another folder (it then starts the fetch), and with `The workflow list could not be loaded; pick the primary folder again to retry.` after a failed fetch, and the last settled workflow choice surviving rapid primary-folder changes.

Task 10, watch-only: the `Superagent worker — watch only` banner and the hidden controls were checked with Playwright against a mocked session (`GET /api/sessions/:id` and the WebSocket faked through `page.route`/`page.routeWebSocket`), not against a real worker session.

Stubbed only (a faked `/api/superagent` or `window.Notification`): the initialising/stopping/off copy, a budget question, a denied permission, and an inherited saved session in the opener.

Not verified: the real OS permission prompt, an OS-level notification click, the **open** link for a live attempt, a corrupt-job row in the view, the narrow (900 px or less) layout, and rejoining a real live session after a reload. No real-model run was made for the view.

If you set `COCKPIT_HOME` for the fixture or a real run on Windows, keep it short: a long path makes every job fail with `ERR_PATH_TOO_LONG`.

## Superagent workflows and in-place folders (Plan 7)

Unit-tested (all in `npm test`, no network, no real model; temp `COCKPIT_HOME`, temp repos through `initRepo`):

- `superagent-workflows.test.mjs`: the validator's refusing cases (format, id pattern and the reserved `config-pipeline`, phase and artifact rules, reserved namespaces, review producers, `test` placement, one per-task/brainstorm/test phase, last phase `human`), the shipped `feature` file producing today's default pipeline and `troubleshooting` being valid, the loader's three sources and precedence, same-source duplicates, case-insensitive ids (a project `Feature` overriding `feature`, `fix`/`Fix` as duplicates, `Config-Pipeline` reserved, a configured default in another case), an unreadable workflows folder (injected `EACCES`) listed as one invalid entry, unparseable files, an invalid override shadowing a lower one, default selection by scope with the `defaultNote` fallback, `config-pipeline` appearing only for a raw `pipeline`, `resolvePromptPath`'s lookup order and the four-layer model merge.
- `superagent-store.test.mjs`, `superagent-results.test.mjs`, `superagent-sequencer.test.mjs`, `superagent-view-model.test.mjs`: phase-property keying (`test: true` routing, per-job `artifactPaths`, the brief-heading rule on the first brief-consuming author phase), a real pre-Plan-7 event log replayed through `deriveJob` as `feature`, `folder-changed`/`folder-restored` replay, gated attempts left out of counts and artifacts.
- `superagent-prompts.test.mjs`, `superagent-runner.test.mjs`: the deny message following the `brainstorm` kind; an in-place repo carrying `inPlace: true` on the card, the contract's in-place rule and no role prompt implying a tree-wide cleanup; a vanished recorded prompt ending `stuck` with `prompt-missing`; the gate before every launch (the tasks.json read included) and uncommitted changes not tripping it.
- `superagent-inplace.test.mjs`: each check's code with the folder left unchanged, `provisionInPlace` (same HEAD, no `.gitignore`, clean status, exclude line with a newline boundary, `check-ignore` failing on a nested negation), the recheck before the switch, `checkGate`, a paused folder refreshed once when it comes back with a different problem, the folder reservation (overlapping creates, rebuild at start, worktree origins coexisting), orphan listing skipping in-place repos, and the path-length check from the folder.
- `superagent-stop-provisioning.test.mjs`, `superagent-worktree.test.mjs`: Stop during provisioning. `createGit`'s abort kills the git process tree (an injected `killTree`, and once against a real hanging `git hash-object --stdin`), an already-aborted signal spawns nothing, an abort after git has exited kills nothing (its pid may be reused), and `removeAbortedWorktree` (a locked half-made worktree and its branch removed, a branch past `baseSha` kept, an unregistered leftover folder deleted, never a `git worktree prune`, nothing outside the worktrees root by path or junction, a junction to a sibling job's worktree refused, a throwing git turned into notes). Through `createSuperagent`: Stop during `worktree add` kills, cleans up without a prune and records `job-stopped` with no session and the reservation released, a cleanup failure is only logged, a stop between repos keeps the finished worktree and skips the next in-place repo, and a stop during an in-place `switch -c` waits for it, runs nothing in the folder and archives the ledger as any stop does. The `Stopping…` label and the provisioning wording of the Stop confirm are not tested (no DOM tests here) and have not been hand-verified.
- `superagent.test.mjs`, `superagent-pipeline.test.mjs`: `createJob` with a workflow and `inPlace`, a scripted-worker run of troubleshooting with one routed failure back into fix, an in-place job pausing and resuming on its own, and an edited workflow file not changing an existing job after a restart.
- `superagent-routes.test.mjs`: `GET /api/superagent/workflows` (project source, invalid files, `defaultNote`), create with `workflow` and `inPlace`, and the new error codes.

Hand-verified only. Troubleshooting's prompts were never run against a real model, and nothing in this plan launches one. Task 9 (the view) was checked with Playwright on a temp `COCKPIT_HOME` seeded by `tests/superagent-view-fixture.manual.mjs` (NO-LAUNCH CHECK first), as recorded under "Superagent view (Plan 6)" above. The narrow (900 px or less) layout was not verified, and a successful create was deliberately never made, since it would launch a paid worker. Large-repo behaviour of in-place provisioning (a double full `git status`, post-checkout hooks, `index.lock`) was not exercised.

## Superagent Retry on a stuck job and the router's settings env (2026-11-18)

Unit-tested (all in `npm test`, no network, no real model):

- `superagent-sequencer.test.mjs`: `job-retried` on an attempt-capped phase marks its failed attempts `retried`, empties `attemptsFor`, and the next launch is n 1 with `recovery: true`, the stuck attempt as `previousAttemptId`, the retry's `handoff` and `retryNote`; the retry is consumed by the next `attempt-started` in the scope, after which back-off and numbering are ordinary again; a retry after `repeated-error` or a router verdict launches without consulting the router; `job-retried` is ignored unless the job is `stuck`, and a per-task retry forgets only its own task's attempts.
- `superagent.test.mjs`: `retryJob` refuses a running job, a stale `needsYouSeq`, a non-text or over-4000-character note, and a second retry of the same entry, all without appending; it records the last attempt's `handoff.md` only when the file exists, and a blank note as `null`.
- `superagent-routes.test.mjs`: `POST .../retry` requires an integer `needsYouSeq` (400 `ERR_INVALID_REQUEST`) and maps `ERR_INVALID_STATE` to 409 and `ERR_INVALID_ANSWER` to 400.
- `superagent-runner.test.mjs`, `superagent-prompts.test.mjs`, `superagent-view-model.test.mjs`: `retryNote` on `attempt-started` and the attempt, on the card only when given, the contract explaining it; `needsYou.retryable` only for `stuck`; `attempts[].retried`.
- `superagent-router.test.mjs`: the `~/.claude/settings.json` `env` block (string values only) merged into the router's spawn env over the process env, under its own `CLAUDE_CODE_MAX_OUTPUT_TOKENS`.

Hand-verified: the Retry button and note box were clicked with Playwright on a temp `COCKPIT_HOME` seeded by `tests/superagent-view-fixture.manual.mjs` (its stuck "Rename settings" job), with `CLAUDE_CONFIG_DIR` pointing at an empty folder so the launched worker was "Not logged in" (0 output tokens). The job went `running`, the three old spec attempts showed "retried, not counted", and attempt n 1 started with `recovery: true`, the stuck attempt as `previousAttemptId` and the note on its card. The fixture's attempts have no `dir`, so `previousAttemptDir` and a real `handoff.md` were not exercised there. The router fix was verified with real Haiku calls: with the gateway variables removed from the environment the call timed out at 90 s before the fix and returned in 3.2 s after it.

## Superagent view UX, spend, inspect and retrospective (2026-11-19)

Unit-tested (all in `npm test`, no network, no real model):

- `superagent-transcripts.test.mjs`: finding an attempt's transcript by its job card (found, missing, ambiguous, fallback scan with the transcript's own `cwd`), usage deduped by `message.id`, `anthropic.`-prefixed model ids priced as the bare id and sharing its By-model row, zero-token `<synthetic>` rows left out, unpriced models and truncation marking the result incomplete, the fingerprint changing when a subagent file is added or deleted while the match is reused, `verify`, and every stream opened being destroyed.
- `superagent-accounting.test.mjs`: the queue's provisional to final states, final-unknown after repeated misses, a pruned history keeping its final spend, the abort and shutdown rules (a stalled item cannot write after its budget or after `stop`, `stop` uses the caller's absolute deadline), snapshots independent of usage, a failed copy retried, and the latest writer winning when an older writer's copy is retried last.
- `superagent-artifacts.test.mjs`, `superagent-view-model.test.mjs`, `superagent-routes.test.mjs`: `artifactStates` (workspace, snapshot, gone, pending; `gone` only for a writer that ended `done`), `artifactWriters` attribution, `jobDetail` money as `{ usd, complete }` (mixed priced and unpriced, all unpriced, genuine zero, two router models), the transcript route's 200/404/409 and the host gate, and the Retrospective route with a fake registry and fake supervisor (selector validation, name collision picking `#2`, a send failure closing the session, the exact `additionalDirectories`, with only worktree job folders exempt from the forbidden roots and an in-place folder inside or containing one dropped, the clone search's excluded roots, the operator-token boundary).
- `superagent-retrospective.test.mjs`: plugin reference extraction, remote normalisation, dev-clone resolution (including its deadline, directory cap and excluded roots, each cut short to the ask-the-operator line), snapshot contents, `grantedDirectories` (junction, a forbidden root itself, a folder containing one, a similar-prefix sibling, the snapshot and job-folder exceptions, a missing path) and the first prompt. The file-symlink snapshot guard test is skipped on Windows without symlink privilege.
- `markdown.test.mjs`, `superagent-format.test.mjs`, `superagent-job-pane.test.mjs`, `superagent-handoff.test.mjs`: link chips and bare-URL autolinking (default rendering unchanged, a balanced closing parenthesis kept), the formatters, the job pane against the DOM stub (timeline, attempt expansion and its survival across a changed re-render, money texts, artifact chips, `renderArtifactBody`, Inspect enabled and disabled, the router decision cards), and both sides of the handoff with separate storage objects (ack only after read-back, foreign origin or window ignored, blocked popup keeps one session, the 10 s no-ack timeout, `handoff-failed`, reopen without a second POST).

Hand-verified only, or not verified:

- Layout, colours, attempt expansion and scroll persistence across a real poll were checked in a browser on a seeded temp `COCKPIT_HOME` at 1920 and 900 px.
- The router decision cards have only the DOM-stub test; they were never checked in a browser.
- Inspect of a finished attempt was checked only with Playwright route mocks. The real transcript index and the history route against real transcripts were not exercised together.
- The Retrospective route end to end (snapshot, grants, a real `sendInput`) is covered with a fake registry only and was never run against a model: no paid run was made, so the retrospective prompt has never been seen by a real session.
- The handoff's 10 s no-ack timeout is unit-tested only. The normal handoff, a blocked popup then Open (no second POST) and the inline error were checked in a real browser with the POST intercepted.
- `inspect()` in `public/superagent-view.js` has no client test.

Follow-up (2026-11-20): workflow emoji, folded stage groups, Spend last, resizable panes, artifact Download.

- Unit-tested: `workflowLabel` (`superagent-format.test.mjs`); stage groups folded by default, a click opening one and it staying open across a poll but not onto another job, `stageState`, Spend as the last card, and `artifactFileName`/`artifactMimeType` (`superagent-job-pane.test.mjs`); `readPaneWidths`'s defaults and bad stored values (`superagent-panes.test.mjs`).
- Hand-verified only, in a browser on a seeded temp `COCKPIT_HOME` at 2000 and 800 px: the middle/right even split before any drag, a drag of the middle splitter resizing the panes and persisting `cockpit:superagentPaneWidths`, the splitters hidden in the narrow layout, and Download saving a snapshot artifact byte-identical to its stored copy (and disabled for a gone one). The splitters' keyboard and double-click reset, and a truncated (over 1 MB) artifact's disabled Download, were not exercised.

Rename (2026-11-20):

- Unit-tested: `job-renamed` in `deriveJob` and `store.append` (title only, slug and branch kept, an empty title ignored; `superagent-store.test.mjs`), `renameJob` (empty, over 200 characters, non-text and unknown job refused with nothing appended, trimmed, a same-title rename appending nothing, a stopped job renamed; `superagent.test.mjs`), the route (non-text title refused before the supervisor, 400 and 404 mapped; `superagent-routes.test.mjs`) and the pane's Rename button (`superagent-job-pane.test.mjs`).
- Hand-verified only, in a browser on a seeded temp `COCKPIT_HOME`: the dialog prefilled with the current title, a blank title showing the 400 inline with the dialog left open, Enter saving, the pane title and job list updating, the branch unchanged, and the `job-renamed` line in `events.jsonl`. A renamed title reaching a later worker's job card was not run against a real worker.

Artifacts out of git, tests not committed (2026-11-24):

- Unit-tested (all in `npm test`): `ledgerArtifactRoot` and the ledger-prefixed `deriveJob` artifacts (`superagent-store.test.mjs`, `superagent-results.test.mjs`); validation of a ledger job without artifact commits, `outputs` hashes, `commitPathErrors` (`commit includes superagent files: <path>`, `commit includes test files: <path>` only when `commitTests` is false, non-ASCII paths) and `branchPathErrors` (unlisted commits on the job branch, named by sha, merges against their first parent, a rewritten commit passing, each commit reported once) and the lib-only-task evidence rule (`superagent-results.test.mjs`); reserved paths `.git/`, `.superpowers/`, `reviews/`, `tasks/` (`superagent-workflows.test.mjs`); `commitTests`/`testPaths` defaults, validation and precedence (`superagent-config.test.mjs`), `isTestPath` including case-sensitivity and `.meta` (`superagent-test-paths.test.mjs`), the route's `commitTests must be true or false` (`superagent-routes.test.mjs`), a scripted troubleshooting job leaving only code on the branch (`superagent.test.mjs`, `superagent-pipeline.test.mjs`); the job card fields and the prompt wording (`superagent-prompts.test.mjs`).
- Not covered: the "Commit tests" checkbox (no jsdom); `config-pipeline` jobs still declare the long legacy artifact paths (now under the ledger).
- Run 2026-11-25 with the user's go-ahead: `node tests/superagent-two-phase.manual.mjs` (milestone-1, spec-writer on `claude-sonnet-5-5`) reached `needs-you`/`ready-to-try` in one attempt (~45 s). The spec-writer wrote `.superpowers/superagent/<jobId>/artifacts/spec.md`, published `done` with `commits: []`, and `attempt-ended.outputs` held that path with the file's SHA-256 (checked with `sha256sum`). The job branch had no commit after `init` and `git status --porcelain` in the worktree was empty (the ledger is ignored). One small job is thin evidence: per-task attempts (saved tests, put-back, `## Tests that need updating`), reviewers and the branch-wide commit check have still only run under scripted workers, and `tests/superagent-pipeline.manual.mjs` has not been re-run.

Branch name at accept (2026-11-24):

- Unit-tested (all in `npm test`): `branchTemplates` config (a case-variant key overriding the layer below) and `templateFor` (`superagent-config.test.mjs`), `ticketFromIdea`/`describe`/`suggestBranch` (including the `finalBranch` fallback)/`isValidBranchName` (`superagent-branch-name.test.mjs`), `branchSuggestion`/`finalBranch` in `jobDetail`, `accept` with a branch (rename in every repo, rollback, `branch-renamed`, error codes) and the route body (`superagent.test.mjs`, `superagent-routes.test.mjs`), and the branches card showing `finalBranch` (`superagent-job-pane.test.mjs`).
- Not covered: the ready-to-try Branch input and the Accept payload in `public/superagent-view.js` (no jsdom), and the inline display of accept errors.
- Verified 2026-11-24 by hand on a temp `COCKPIT_HOME` seeded with `tests/superagent-view-fixture.manual.mjs` (no-launch check passed), `PORT` 4399: accepting the Troubleshooting ready-to-try job with `bugfix/1234-guard-the-empty-header` renamed the repo branch, appended `branch-renamed` then `job-accepted`, and the branches card showed the new name; accepting a second ready-to-try job with the same name showed "branch … already exists in primary" in the box and left the job unchanged. (The hand-seeded jobs have no `branchTemplate`, so the field was pre-filled with the `superagent/...` name.)

Merge, push and clean up on accept (2026-12-02):

- Unit-tested (all in `npm test`): `mergeOffer`, `mergeRepo` (fast-forward in the origin checkout, a merge commit when the parent moved, up to date, a conflict aborted with the parent unchanged, uncommitted changes in the way, a parent checked out nowhere by ref and by temporary worktree, an in-place folder switched back), `undoMerge`, `pushParent` (no upstream, a bare upstream, a rejected push, the no-prompt env and signal, a timed-out push) and `removeJobBranch` (kept for pending snapshots, an unmerged branch kept, worktree and branch removed, in place) against real temp repos (`superagent-merge.test.mjs`); `parentBranch` on `worktree-created` and `mergeOffer` in `jobDetail`, accept with `merge: true` across two repos (merged, pushed to bare remotes, worktrees and branch gone, ledger archived first), a failed push keeping everything, a conflict in the second repo handed to a merge worker with the first repo undone (see "Merge agent" below), an old job without a parent refused with `ERR_MERGE_UNAVAILABLE` and a bad `merge` refused, and `mergeOnAccept` recorded per workflow (`superagent.test.mjs`); the in-place `parentBranch` (`superagent-inplace.test.mjs`); `mergeOnAccept` config (`superagent-config.test.mjs`); the route's `merge` validation and error statuses (`superagent-routes.test.mjs`).
- Not covered: the ready-to-try checkbox and the Accept payload (no jsdom; the Branches card merge lines are covered in `superagent-job-pane.test.mjs`); a push against a real hosted remote (credential failures are only simulated by a fake `git push`); `snapshotsDone` timing out with snapshots still pending in a real run.

Merge agent on a conflicting accept (2026-12-04):

- Unit-tested (all in `npm test`): `prepareResolve` (the conflict left in a detached checkout of the parent's tip, neither branch nor the origin's checkout touched, a second prepare starting from scratch, a merge that now goes through thrown away), `removeResolve`, `resolutionErrors` (uncommitted merge, conflict markers left, not a two-parent merge of the prepared tips, tracked changes left over, a clean resolution), `mergeRepo` from a resolution commit (fast-forward, the job branch then deletable; an unknown commit refused) and `manualMergeSteps` against real temp repos (`superagent-merge.test.mjs`); `merge-requested` applying only to the needs-you it names, from ready-to-try or a stuck merge (`superagent-store.test.mjs`); the merge card (`superagent-prompts.test.mjs`); the stuck-merge wording (`superagent-merge-help.test.mjs`); the bell text (`superagent-view-model.test.mjs`); and end to end with a scripted merger across two repos (`superagent.test.mjs`): accept with `merge: true` on a conflict appends `merge-requested` with the Sonnet default and merges nothing, the worker gets a card for the conflicting repo only and a session in its folder, its resolution comes back as ready-to-try for review (since 2026-12-17, see Review guard rails) and a second accept fast-forwards it into the parent, accepts the job and attempts the push, the resolve folder removed; a failing worker leaves the job stuck (`merge-conflict`) with conflicts and manual steps, Retry relaunches it with the note and the previous failure, and accept with `merge: false` from the stuck state finishes with nothing merged; a commit that keeps conflict markers is nudged with the reason, then failed.
- Not covered: a real Sonnet merger (no `.manual.mjs` probe yet); the stuck-merge card, its Accept without merging button and the "A merge agent is resolving" note in `public/superagent-view.js` (no jsdom); a parent that moves between the resolution and the merge (`merge-failed` with `ERR_MERGE_CONFLICT`, which Retry turns into a new `merge-requested`) and a git failure while preparing are exercised only by reading the code; a restart while the merger runs (reconcile judges its result the usual way, an interrupted one relaunches with fresh folders).

Plain folders and repos with no commits (2026-11-25):

- Unit-tested (all in `npm test`): `ensureRepo` (`superagent-worktree.test.mjs`): an empty and a non-empty plain folder initialised and committed with `.gitignore` honoured, a repo with no commits committed under its own identity, a repo with commits and a missing folder left alone, a folder inside a parent repo with no commits left alone (and still `ERR_NO_COMMITS`), and only the missing half of the identity filled in. `createJob` running a worktree job from a plain folder plus a repo with no commits, the files reaching the worktrees, and still refusing a folder inside a parent repo with no commits (`superagent.test.mjs`); an in-place job from each, on the job branch with no pending changes (`superagent-inplace.test.mjs`).
- Not covered: a real worker in such a repo, a machine with no git identity at all (the fallback is checked through a fake `git config` only), and large folders (`git add --all` has no timeout, like every superagent git call).

Several user folders for workflows and prompts (2026-11-27):

- Unit-tested (all in `npm test`): `resolveUserFolders` (unset and `null` give the default, `[]` none, legacy `userFolder` as one item, `userFolders` winning, per-entry errors, a non-array setting as one invalid entry, duplicates case-folded on win32), `planUserFolders` (stored strings claimed once and kept as-is, only new items checked, a duplicate new item refused, a Windows path quoted without escaped backslashes), `setUserFolders` and `save()` writing only `userFolders` (`superagent-config.test.mjs`); one workflow layer per folder with folder 0 winning, an invalid or duplicated higher copy still shadowing, duplicates in a losing folder staying invalid, a user folder shadowing global, the `shadowed` report, `resolvePromptPath` over `userPromptsDirs` (`superagent-workflows.test.mjs`); `deriveJob`'s `userFolders` fallback for old logs and the first folder with the role winning at launch (`superagent-store.test.mjs`, `superagent-prompts.test.mjs`); `createJob` recording `userFolders`, `settings()` rows and statuses, `setUserFolders` keeping stored entries, refusing a duplicate, leaving `config.json` untouched when a folder cannot be created, serialising overlapping calls, and a case-only prompt clash on win32 (`superagent.test.mjs`); the POST body (`superagent-routes.test.mjs`); `settingsSummary`, `listIndex` and the list edits (`superagent-settings.test.mjs`). The supervisor harnesses in `superagent.test.mjs`, `superagent-pipeline.test.mjs`, `superagent-inplace.test.mjs` and `superagent-stop-provisioning.test.mjs` now pass a temp `home`, so they no longer read the real `~/.prompt-cockpit`.
- Hand-verified only (no jsdom), 2026-11-27 with Playwright on a temp `COCKPIT_HOME`, `PORT` 4399: the global row listing a seeded workflow as used; adding a folder from the default state keeping the default; the lower copy of a workflow and a prompt reading "Shadowed by ..." and flipping after a move; a case-different duplicate refused in the error line; nine rows scrolling inside the modal with the footer visible; remove dropping the entry from `config.json` while the folder stays on disk. Not exercised: keyboard use of the row buttons, a stored non-string entry's remove, and a folder whose `prompts/` cannot be read.

Settings dialog: load guard and Browse (2026-11-27):

- Unit-tested: `editFolders` refusing any edit before a successful load, `browseStartPath` (last usable folder, else the default), and a duplicate reported on the later of two new items (`superagent-settings.test.mjs`, `superagent-config.test.mjs`).
- Hand-verified only, with Playwright on a temp `COCKPIT_HOME`, `PORT` 4399: a forced 503 on the settings GET leaving Add and the field disabled with the error shown, then enabled after a good load; Browse opening the directory browser on top of the Settings dialog, a picked folder added in one action (created with `workflows/` and `prompts/`, appended after the existing folders), and picking a folder already listed refused with that folder named.

## Superagent job modes (2026-11-27)

Unit-tested (all in `npm test`, no network, no real model; scripted workers on the real registry):

- `superagent-modes.test.mjs`, `superagent-workflows.test.mjs`, `superagent.test.mjs`, `superagent-routes.test.mjs`: `jobMode`, `workflowModes`, `liveKind`, `stageAt` and `checkpointAfter`; the `live` marker validated per phase kind and set on the built-in creative phases; `listWorkflows` `modes`; `createJob` refusing an unknown mode and Semi-Automatic on a workflow without creative phases before touching the folder; the create, checkpoint and hand-over routes' bodies.
- `superagent-store.test.mjs`, `superagent-sequencer.test.mjs`: the checkpoint set at a stage's end (not after a live brainstorm, nor in Automatic), `checkpoint-continued`/`checkpoint-feedback` and their replay guards, the `C-<n>` checkpoint task, the task-writing checkpoint taking no feedback inside a Give-feedback round, `attempt-live`/`attempt-handover`; live launches for every purpose, the concurrency exemption, `live-ended` without routing, a promoted attempt routing as usual, checkpoint rounds in `attemptsFor`'s scope, and checkpoint notes keyed on the feedback round.
- `superagent-results.test.mjs`, `superagent-prompts.test.mjs`: no `blocked` question from a live attempt, no brief headings after a live brainstorm, `unchanged` on an identical revise, `-c<n>` review paths, reserved `C-<n>` ids; the card's live, checkpoint and transcript fields, `contract.md`'s live sections, and the hand-over, live-start and live-invalid texts.
- `superagent-runner.test.mjs`: a live attempt surviving idle turns and the stall limit, an invalid live result sent back into the chat, a removed live attempt with an invalid result `interrupted`, `live-request.json` promotion (and `result.json` winning, a non-on-request phase ignoring it, a rejected `attempt-live` append), the capability notifications, asks reaching the user, `liveCount` and `handOver`.
- `watch-only.test.mjs`, `server-auth.test.mjs`, `session-registry.test.mjs`, `superagent-host.test.mjs`: the live allowlist (ws `input` and queue frames, HTTP `approval-decision` (allow-once, `alwaysAllow` ignored) and `interrupt` only; `delegate`, `DELETE` and every other action refused), `live` in the session summary and attach-token, the `cockpit:capabilities` frame on attach and across promotion and end, and `host.isLiveChat` false unless ready.
- `superagent-view-model.test.mjs`, `superagent-job-pane.test.mjs`, `superagent-format.test.mjs`: your-turn and checkpoint entries (keys, copy, the bell feed), the waiting chip, `lastUnchanged`, checkpoint-round review chips, the mode badge, the Your turn card against the DOM stub, and the picker's pure helpers (`pickAvailable`, `modeLabel`, `MODE_OPTIONS`).
- `superagent-pipeline.test.mjs`, end to end on the shipped `feature` workflow: a Semi-Automatic live brainstorm that idles past the stall limit with nothing sent, then hands over, reaching ready-to-try with no stand-in, no nudge and one `attempt-handover`; a Guided run stopping at the spec, spec (after one feedback round, its review writing `spec-review-c1-r1.md`), plan and implement checkpoints, then ready-to-try; a Guided creative live failure going `stuck` (`live-ended`, no router call) and Retry relaunching it live; a Guided Give-feedback `subplan` round whose plan-review checkpoint is Continue-only, then the round's tasks and the implement checkpoint. Also the single-step scenarios: the spec checkpoint, checkpoint feedback with a fresh review, hand over sending first, stale `needsYouSeq`, and a live recovery card's previous transcript.

Hand-verified only (no jsdom): the New job modal (open, close, draft survival, reset after a create), the mode picker (sliding highlight, keyboard, no animation on first open, Semi-Automatic disabled with its tooltip), the mode badge in the list, the Your turn card's and Hand over button's states in the real view, the checkpoint box, and the chat tab's `cockpit:capabilities` handling and live-worker mode in `public/app.js`. As of this commit those browser checks and a real-model run of a Semi-Automatic or Guided job have not been made yet; the app has a dark theme only.

## Superagent prompt history and templates (2026-12-01)

Unit-tested (all in `npm test`, no network, temp folders):

- `superagent-history.test.mjs`: `historyEntries` newest first with `createdAt: null` last, dedupe by trimmed idea keeping the newest, blank and corrupt-placeholder jobs skipped, the cap applied after dedupe, a renamed title, and a legacy job (`workflow: null`, unknown mode to `automatic`, `commitTests` true).
- `superagent-job-templates.test.mjs`: `parseTemplate` with and without front matter, CRLF, quoted and bare values and every field error; the `serializeTemplate`/`parseTemplate` round trip; `isTemplateId` and `templateIdFromName` (device names, empty names); `loadTemplates` precedence (project > user folders in order > global, case-insensitive ids, an invalid file still winning its id, duplicates in one layer, an unreadable folder as one invalid entry, `shadowed`) and the file helpers `templateFiles`, `findTemplateFile` and `refuseLinks`.
- `json-store.test.mjs`: `writeTextAtomic` writes exactly the text and replaces an existing file.
- `superagent.test.mjs` (supervisor): `promptHistory` marking a missing folder and dropping a config-added additional folder; `listJobTemplates` with and without a project; `settings()` templates per row with `used`/`shadowed`/`invalid`, `templatesDir` and `workflowIds`; `setUserFolders` creating `templates/`; create, update and delete (id derivation, same-folder collisions also in another case, the same id in another folder, missing ids, an unknown, missing or non-existent folder, a link target (skipped without the privilege) and two overlapping creates).
- `superagent-routes.test.mjs`: the history and templates GETs, the body checks of the three template POSTs (extra keys, wrong types) and the status of `ERR_INVALID_TEMPLATE` (400), `ERR_UNKNOWN_TEMPLATE` (404) and `ERR_TEMPLATE_EXISTS` (409).
- `superagent-new-job.test.mjs`: `historyLabel`, `fillPlaceholders`, `historyPreset`, `templatePreset` and `resolvePreset` (notes, case-insensitive workflow match, unsupported mode, a null `commitTests` left out).
- `superagent-settings.test.mjs`: templates, `templatesDir` and `canWriteTemplates` in `settingsSummary`, the global row title `<root> (global)`, and the `templateFormValues`/`templatePayload` round trip with unset fields omitted.

Hand-verified only (no jsdom), with Playwright on a temp `COCKPIT_HOME` seeded by `tests/superagent-view-fixture.manual.mjs` (NO-LAUNCH CHECK passed, create POST stubbed at page level, server stopped afterwards):

- New job: the Recent and Template selects and their labels; a template with an empty Idea (no confirmation), with `{{ticket}}` selected in the Idea box, defaults filled, the primary in-place checkbox set and the unfilled-placeholder note, workflow and mode applied once the folder's workflow list was ready (pending preset); the replace confirmation with a non-empty Idea and Cancel changing nothing; a template with an unavailable workflow keeping the current workflow with its note; a Recent pick filling Idea, Title, in-place, workflow and mode with `commitTests: true` sent explicitly; a template with `commitTests: false` sending `"commitTests":false` and an unchecked box with no pick sending no key; Create resetting both selects and the notes.
- Settings: New template in a user folder and in the global row, a name collision (`ticket FIX` against `Ticket fix`) shown in the editor with it kept open, Edit prefilled and saved (file on disk updated), Delete with Cancel changing nothing.
- Not hand-checked: Recent with additional folders, the moved-away-folder note, a failed workflow list, the New job template list refreshing after a Settings save (the modal Settings dialog cannot be open with New job), and an editor row for a stored workflow id that is not installed.

## Home page redesign (2026-12-08)

Task 4, job pane on the shared stage-group shell. Unit-tested: `superagent-job-pane-stage-group.test.mjs` pins the stage group DOM (head holds `button.sa-stage-toggle` with name, badge and facts plus the `span.sa-retro` sibling, list follows the head, folded title and `aria-expanded`, open after a click, still open after a re-render); it passed before and after the refactor.

Hand-verified with Playwright on the seeded temp `COCKPIT_HOME` (port 4399, nothing launched, server stopped afterwards), job "Fix CSV export": the full-page "after" shots (`shots/after-job-pane-folded.png`, `shots/after-job-pane-opened.png`, git-ignored) match the "before" shots from Task 3 (same Attempts, Artifacts, Tasks and Branches layout, stage hues, timeline chips; the opened `spec-review` group shows the same attempt card), and an opened group's computed styles are as expected (head left border `rgb(79, 209, 197)`, 28px head, list `padding-left` 13px). The only differences are seed-run noise (job id, created time, a second seed batch in the job list). Not compared: the Spend card rows pixel by pixel (below the fold of the shots).

Task 5, resume list rendering (`public/home-view.js`, `public/style-launcher.css`). No unit test: `home-view.js` imports by absolute URL (`/home-list.js`, `/home-format.js`, `/stage-group.js`, `/command-pill.js`), so it only loads in the browser; the pure parts it uses are covered by `home-format.test.mjs`, `home-list-own.test.mjs`, `home-list.test.mjs` and `stage-group.test.mjs`. Hand-verified with Playwright on the seeded temp `COCKPIT_HOME` (port 4399, nothing launched, no session row's resume area clicked, server stopped afterwards), with `/api/resumable`, `/api/superagent/home-jobs` and `/api/sessions` fulfilled by synthetic JSON (one known `needs-you` Feature job with done/active/pending stages, a done stage with no sessions, an extra `merge` bucket and one own `/clear` session in its worktree; one unknown job; plain sessions incl. a command, a long prompt and a renamed one; an older day). Shots `shots/task5-*.png` (git-ignored):
- Day header (uppercase label, count, rule) and folder header (📁 / 🌿 + `worktree` tag, bold name, muted parent, count right) stay one line (28px) at 1100px and 420px viewports; a long worktree parent path ellipsises.
- Folding the Downloads folder and an older day writes `folder:`/`day:` keys to `cockpit:homeCollapsed` and both survive a reload; Today stays open by default; job cards keep their `job:<id>` fold across reload.
- Row actions: `opacity` 0 idle, 1 on hover, 1 when Tab moves focus from the row's resume button to ✎ (`:focus-within`).
- Known job card: `stage 4 of 6`, `· 1 of your sessions`, "Open job ↗" is a sibling of the fold button (no `a` inside a `button`); clicking it opened `/?view=superagent&job=job-a` in a new tab and left the card open.
- Stage bar: 6 segments, done ones in `--sa-stage-0..2`, the active one `--warn` (`rgb(224, 179, 77)`) because the job needs you, pending ones `--border`; the active stage badge has class `warn` in the same colour. Stage heads take the hue on their left border; extra bucket and "Your sessions in this worktree" have a dashed muted border.
- Stage groups fold out to `<phase> #n` / `<phase> · <task> #n` rows with attempt badges (e.g. `spec-review #1 failed`, `implement · T1 #2 active`); the empty done `spec` stage reads "no sessions listed", empty pending stages read "not started", are dimmed (opacity 0.6) and have no button; the own group shows the `/clear` pill row.
- Unknown job (home-jobs answered 500): flat list of worker rows labelled as before, no bar, no "stage X of Y", the own group still last.
Not verified: stage-group open state surviving an in-page re-render (e.g. after a rename), since that needs a real rename POST; it is a module-level `Set`, lost on reload by design.

Task 6, Start a session panel and provider picker (`public/index.html`, `public/app.js`, `public/style-launcher.css`). No unit test: the toggle wiring is DOM-only in `app.js`; the count rule it uses (`providerPickerKind`) is covered by `home-format.test.mjs`. Hand-verified with Playwright on the seeded temp `COCKPIT_HOME` (port 4399, server stopped afterwards). No session was started: the `POST /api/sessions` was fulfilled by a Playwright route with a fake `{ id, token }`, the fake session's follow-up calls were fulfilled with 500 and its WebSocket closed by `routeWebSocket`. Shots `shots/task6-*.png` (git-ignored):
- Real `/api/providers` (Claude, Codex): toggle shown, select hidden, Claude `aria-checked=true` / `tabindex=0`, Codex `false` / `-1`. Clicking Codex set the select to `codex`, refilled models (`Default model`) and efforts (Codex's advertised list, effort select shown), hid `#startClaudeEffortSelect`, and refetched `/api/resumable?provider=codex`.
- Keyboard: ArrowRight and ArrowLeft move the selection and focus, wrapping at both ends; Tab from Browse lands on the checked radio only, the next Tab on `#startModelSelect`.
- Routed `/api/providers`, one page load each: 1 provider, toggle and select both hidden; 4 providers, toggle with 4 radios; 5 providers, native select shown, toggle hidden; a generic provider with no `launch.efforts` (Gemini, from the 4-provider case) hides `#startEffortSelect`; one advertising `['fast']` (Mistral, picked in the 5-provider select) shows it with `Default effort|fast`.
- Start with an empty folder adds `cwd-missing` and focuses `#cwdInput`; the 🕘 recent-folders select lists `cockpit:recentFolders`, fills the folder field and resets to its placeholder.
- Start with Claude, Opus, effort High, thinking 10k and name "Tester" (typed in the opened Session name disclosure) sent `{ cwd, model: 'opus', provider: 'claude', name: 'Tester', effort: 'high' }`; a second start with thinking Off sent `POST /api/sessions/<id>/thinking` `{ maxThinkingTokens: 0 }`.
- At 520px the row wraps (thinking and Start on a second line, Start still right-aligned).
Found, not changed: the chosen provider does not survive a reload. After picking Grok (toggle) or Grok in the 5-provider select (the unchanged native-select path) a reload comes back on Claude; nothing stores the launcher's provider, so this is the existing behaviour, not a regression.

Task 7, Running now cards (`public/app.js` `loadRunningNow`, `public/style-launcher.css`). No unit test (DOM-only; `runningDot`/`folderLabel` are covered by `home-format.test.mjs`). A real live session was NOT used (paid CLI): on the seeded temp `COCKPIT_HOME` (port 4399, server stopped afterwards) `GET /api/sessions` was fulfilled by a Playwright route with four synthetic rows (running, starting, idle, error). Shot `shots/task7-running-now.png` (git-ignored):
- Dots: `working` `rgb(94, 201, 141)` (`--ok`), `starting` `rgb(91, 140, 255)` (`--accent`), `idle` `rgb(138, 143, 152)` (`--muted`), `error` `rgb(255, 107, 107)` (`--error`).
- Muted line reads `proj-a · Claude · running` (folder name, provider label, state); title falls back to the row id when there is no name; the button `title` is the full `cwd`. The hover tooltip itself was read from the attribute, not rendered.
- Rejoin: clicking a card requested `/?attach=s2`; that navigation was aborted by a route, so nothing attached. The card is a snapshot from `loadResumable` and does not update live (not exercised).

Unit-test files for this redesign (Tasks 1-4): `home-format.test.mjs` (folder labels, `jobNeedsYou`, `stageProgress`, `sessionOrdinals`, `providerPickerKind`, `runningDot`), `home-list-own.test.mjs` (`ownSessions` grouping and time lift in `groupHome`), `stage-group.test.mjs` (the shared fold shell) and `superagent-job-pane-stage-group.test.mjs` (the job pane on that shell); `home-list.test.mjs` and `superagent-job-pane.test.mjs` keep their earlier coverage. Everything DOM-only (`home-view.js`, the Start panel, Running now cards) stays hand-verified as described above.

Final-review fix wave: `tests/home-list.test.mjs` cited above is the earlier home-listing job's saved test, not part of this branch (it is uncommitted here and was only run, never edited). The `ownSessions` rule now claims a path only for a Superagent worktree (`folderLabel(path).worktree`), pinned by the in-place case in `home-list-own.test.mjs`. Hand-verified on the seeded temp home (port 4399, routed `/api/resumable` and `/api/superagent/home-jobs`, nothing launched, server stopped): an in-place worker and a plain session in the same folder stayed separate rows; every `li.home-session` carries the full-timestamp `title`; the active stage badge and its bar segment both read `warn` for a needs-you job; with the real `/api/providers` ArrowDown/ArrowUp on the provider toggle moved Claude to Codex, Codex to Claude, Claude to Codex (wrapping).

## Superagent typed reply and companion asks (2026-12-04)

Unit-tested (all in `npm test`, no network, no real model; scripted workers on the real registry):

- `superagent-live-turn.test.mjs` (DOM stub): a `reply` wait's card has a reply box whose Send stays disabled until there is text, sends the trimmed text by click and by Ctrl+Enter, re-enables after a failed send, stays locked after a sent one, and keeps its draft under `replyDraftKey` across a rebuild; the companion note only while a companion runs; no reply box on a working turn.
- `superagent-runner.test.mjs`: `runner.reply` refusing another attempt and an ended chat (`refused`), a wait that has not started or another `waitId` (`gone`), keeping the wait after a failed send, sending once and refusing a second reply to the same wait.
- `superagent-pipeline.test.mjs`: `replyLive` on a Semi-Automatic live brainstorm idling in `reply`: empty, over-long and missing-`waitId` bodies refused with `ERR_INVALID_ANSWER` before any send, a stale `waitId` `ERR_REQUEST_GONE`, the trimmed text sent once, a repeat `ERR_REQUEST_GONE`, an unknown attempt `ERR_INVALID_STATE` and an unknown job `ERR_UNKNOWN_JOB`.
- `superagent-routes.test.mjs`: the reply route's body checks before the supervisor (400 `ERR_INVALID_REQUEST`) and the status of `ERR_INVALID_ANSWER` (400) and `ERR_REQUEST_GONE` (409).

Hand-verified only: nothing yet. Not checked in a browser: the reply box in the real Superagent tab, the companion filling the right pane's height (`.sa-companion-slot`, CSS only), and whether a real worker follows `contract.md`'s new rule to ask about each companion screen through `AskUserQuestion` (prompt-only, no real-model run).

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

## Merge of main into feature/superagent (2026-12-10)

Unit-tested:

- `session.test.mjs`: `sdkOptions.noPeers` leaves out the cockpit MCP server, a worker's `disallowedTools` add to the hidden peer tools, and `additionalDirectories` from the server and from `sdkOptions` add up; the baseline option keys now include main's unconditional `env` and `additionalDirectories`.
- `superagent-runner.test.mjs`: a live worker's Git-push review is never auto-allowed (`onApprovalRequest` returns null).

Second merge of main (2026-12-11): main's hooks are now the auto-mode safety recheck, the pull guard and command checks, and the root-folder / command and Git-push review / commit guard hook, all ahead of `sdkOptions.hooks`; `session.test.mjs`'s two hook-shape tests compare against that layout. A safety-check ask carries `safetyCheck: true` (`session.test.mjs`) and a live worker never auto-allows it (`superagent-runner.test.mjs`). Main's command-check dialog reuses `approvalKind: 'git-push'`, so it reaches the user from a live worker too. Not run for real: a safety-check refusal or command check inside a live worker session, and the terminal output panel for a worker session.
- `autopilot.test.mjs`: a rate limit on another Claude account does not stop a default-account pilot.
- `session-registry.test.mjs`: a crash (`onStateChange('error')` then `onError`) fires the removed listener exactly once with `'error'`; the rate-limit event carries `subscription`.
- `launcher-subscriptions.test.mjs`: the toggle shows one radio per target for 2-4 targets with the select hidden, and both hide for one target.
- `superagent-transcripts.test.mjs`: the `anthropic.` fallback case now uses `claude-fable-5-2`, since main's pricing lists `anthropic.claude-opus-5-5` itself.

Not checked in a browser: the launcher toggle with two Claude accounts (quota labels, switching account reloads the home list), the Git-push modal next to the live-worker stepper, live-question cancellation, and reconnect.

## Visual companion iframe CSP (2026-12-11)

The companion iframe in the Superagent tab showed "This content is blocked": Cockpit's page CSP had no `frame-src`, so frames fell back to `default-src 'self'` and the companion's proxy (another loopback port) was refused. `server.js`'s CSP now carries `frame-src 'self' http://127.0.0.1:* http://localhost:*` (a wildcard port, since each proxy's port is ephemeral and opens after the page has loaded).

- `server-auth.test.mjs`: `GET /` answers a CSP whose `frame-src` is exactly those three sources, with `frame-ancestors 'none'` and `default-src 'self'` unchanged.

Not checked in a browser yet: the companion rendering inside the tab after the fix. Pre-existing and unrelated: 9 tests fail on HEAD's `server.js` exactly as with this change (`npm test`: 2429 tests, 2417 pass, 9 fail, 3 skipped): `server-auth.test.mjs` "attach-token refuses a hand-driven session that is not pilot-owned", `watch-only.test.mjs` "attach-token admits a supervisor-owned session and reports watchOnly", `superagent-routes.test.mjs` "POST /api/superagent/jobs passes fields through and defaults the title", `superagent-history.test.mjs` "entry shape: folders, workflow, mode, commitTests, renamed title", `superagent-prompts.test.mjs` "hand over, live start and live invalid texts", `superagent-view-model.test.mjs` "notifications include your-turn and checkpoint entries with action-aware copy" and "your turn appears only once the live attempt has a session", `superagent.test.mjs` "promptHistory is empty without jobs", `superagent-job-pane.test.mjs` "the Your turn card names the phase and why, opens the session and hands over once".

## Commit-tests switch and override (2026-12-15)

Unit-tested:
- `superagent-results.test.mjs`: `readResult` returns the SHA-256 of the bytes (`hash` null for a directory), `branchHeads` (each tip, failure without a worktree), `branchTestCommit` (finds a test commit, clean branch, no `baseSha`), `isTestFileError`.
- `superagent-runner.test.mjs`: a test-file rejection records `override.payload`/`resultHash`/`heads`, a second failing check or a blocked result records `override.error`, any other rejection records none, `reconcile` records it too, the nudged first rejection records nothing.
- `superagent-store.test.mjs`: `job-settings-changed` sets `commitTests` (non-boolean ignored); `attempt-overridden` applies the payload to a per-task attempt and advances an author phase, and is ignored when stale, off the last attempt, `override.error` only, rule off, or the job is not stuck.
- `superagent-sequencer.test.mjs`: `overrideOutcomeAllowed`, `testOverrideOffer` (offered, and null for each excluded case), `testOverrideRefusal`.
- `superagent.test.mjs`: `setCommitTests` on, same value appends nothing, refused for stopped and legacy jobs, off refused for a branch with a test commit or an unreadable repo.
- `superagent-pipeline.test.mjs`: `accept-result` continues the job, refuses a changed `result.json`, moved branch or changed output, a stale `needsYouSeq` or wrong attempt, routes a tester failure to a fix task, offers nothing for a blocked result; `superagent-inplace.test.mjs`: it refuses a changed in-place folder.
- `superagent-routes.test.mjs`: `settings` and `accept-result` bodies, 400 before the supervisor, 409 mapping of `ERR_BRANCH_HAS_TESTS`, `ERR_BRANCH_CHECK_FAILED` and `ERR_RESULT_CHANGED`.
- `superagent-accounting.test.mjs`: `invalidateSnapshot` re-snapshots an attempt, an enqueue during it starts no snapshot, a running snapshot is aborted and none starts until it is done.
- `superagent-saved-tests.test.mjs`: `savedTests` lists every file with later tasks winning, leaves out paths a branch commit touched, returns `error` when git fails, is empty without saved tests and for legacy jobs; `superagent-prompts.test.mjs`: the card carries `savedTests`/`savedTestsError` whatever `commitTests` says.
- `superagent-saved-tests.test.mjs`: a test path only a merge commit brought onto the branch is not listed (`--diff-merges=first-parent`).
- `superagent-runner.test.mjs`: a launch after a task that saved a test carries `savedTests` on the card (the `buildWorkerPrompt` wiring).
- `superagent-view-model.test.mjs`: `jobDetail.commitTests`/`commitTestsEditable`, `needsYou.testOverride`/`testOverrideRefused`, an overridden attempt is marked.

Not hand-verified yet (client DOM only, no jsdom): the job pane "Commit tests" checkbox (post on change, revert and error line on refusal), the stuck-box button "Allow test commits and accept this result" with its line and refusal text, the "accepted by you" badge. The prompt wording changes (restore keyed on `savedTests`) have no real-model check.

## Auto-pilot UI renewal (2026-12-15)

Unit-tested (all in `npm test`; the last full run was 2429 tests, 0 failures):

- `autopilot.test.mjs`: finished, closed-externally (with the cached `providerSessionId` and without one before a heartbeat), blocked and timed-out entries carry `provider`/`cwd` (and the id when seen); `fired` carries `provider`/`cwd`; the createSession-failure `errored` entry is unchanged.
- `autopilot-log.test.mjs`: `runHistory` (last 12 oldest first, blocked deduped against a later ending entry and `excludeSessionIds`, `open` only with all three fields, `lastCost`/`weekCost` money rules, the rotated `.1` file, `carry-forward` making `weekCost.complete` false, an empty map on a read error); `tail` and `dailyCostUsd` unchanged.
- `autopilot-routes.test.mjs`: `?history=1` adds `history` and the bare URL does not, live sessions excluded; `/api/autopilot-folders` merges pilot and Superagent folders, dedupes, caps at 10, orders newest first, survives a throwing source, and both routes 401 without the operator token.
- `autopilot-format.test.mjs`: `stateBadge`, `formatElapsed`, `squareKind`, `squareTitle` (never `$0.00` for an unknown cost), `logEventBadge`, `groupLogsByDay`, `modeCards` (unattended flag equals `AUTO_ALLOW_MODES`), `upcomingRuns` and `describeUpcoming` (midnight, weekday window, unreachable and non-advancing schedules).

Stale tests fixed along the way (existing tests that lagged behind earlier behaviour, not caused by this work): `server-auth`, `watch-only` (attach-token answers every live row), `superagent-view-model` (your-turn key per `waitId`), `superagent-history`, `superagent`, `superagent-routes`, `superagent-prompts`, `superagent-job-pane` (Your turn card moved to `superagent-live-turn`).

Hand checks (Chromium via Playwright against a throwaway Cockpit with a temp `COCKPIT_HOME`):

- Ran, task `form-layout`: two columns, Agent radios, six mode cards, unattended warning under the cards, gate warning under the gate row, Grok hides the question policy, one column at 700 px. The modal still scrolls by about 44 px at 1280 x 800 with every warning showing.
- Ran, task `form-preview`: preview text, live update on typing, blank interval message, window preview, 1-minute refresh, draft kept over Cancel, Esc and Edit-then-Cancel, cleared by a successful create, Edit keeps none, edited pilot shows the stored schedule. Not run: back-off in the preview for a pilot with `consecutiveFailures > 0` (covered by the `upcomingRuns` unit tests only).
- NOT run in a browser: pilot cards (idle, running, needs input, disabled), switch revert on failure, strip clicks (live opens `/?attach=`, finished opens the transcript, old entries not clickable), spend text including unpriced, the more-actions menu by mouse and keyboard, the empty state button, the 10 s poll keeping an open menu and focus, Logs day headers and badges, the recent-folders list (history button, ArrowUp, greyed missing folders, Esc order) and Browse's starting folder, light/dark and forced-colors.

## Review guard rails (2026-12-17)

Unit-tested (all in `npm test`; the last full run was 2544 tests, 0 failures, 3 skipped):

- `superagent-merge.test.mjs`: `pushParent` with `before` does not push a parent that already had a commit its upstream lacked (the remote keeps its old tip, the local parent keeps the merge) and refuses when the tracking ref is gone; a parent that matched its upstream is pushed.
- `superagent.test.mjs`: a conflicting accept's merge agent comes back as `ready-to-try` with `detail.resolution` and nothing merged, `resolutionFor` returns the `--remerge-diff` text, the second accept with merge merges the resolution commit without a second agent and removes the resolve folders; accept without merging throws a resolution away. The first job is refused with `ERR_UNATTENDED_NOT_ALLOWED` before the folder is touched and `acknowledgeUnattended: true` saves the opt-in; a job at `budget.perJobUsd` goes stuck `budget` without launching and Retry after raising the cap (config reread) launches; a live attempt is stopped once the cap is lowered under its spend; a hidden Claude default account makes the job stuck `account-hidden`.
- `superagent-routes.test.mjs`: `GET .../resolution` (200, 409, 404); `acknowledgeUnattended` validation, pass-through and the 400 for `ERR_UNATTENDED_NOT_ALLOWED`.
- `superagent-config.test.mjs`: `budget.perJobUsd` must be `null` or a non-negative number.
- `superagent-merge-help.test.mjs` (`mergeResolutionView`) and `superagent-view-model.test.mjs` (bell text for a resolution to review, `budget` and `account-hidden`).
- `autopilot-store.test.mjs`: a new pilot is saved disabled; a new or changed gate command needs `gateConfirmed` (never stored), a timeout-only change and removal do not; `runCostCapUsd` validation. `autopilot-format.test.mjs`: `gateNeedsConfirm`, `gateConfirmText`.
- `autopilot.test.mjs`: the daily cap counts a run in flight; the per-run cap closes a run as `timed-out` with its reason and cost, and a null one never does; a pilot on a hidden default account is skipped. Its `pilotInput` helper now passes `enabled: true` and `gateConfirmed: true`, and the superagent harnesses write `allowUnattendedWorkers: true`, since those tests are not about the new defaults.

Code-review follow-ups (same day, also in `npm test`):

- `autopilot.test.mjs`: a run that finished with its cost past `runCostCapUsd` is logged `finished`, not `timed-out`; a close that throws at the cap is retried on the next heartbeat.
- `autopilot-store.test.mjs`: a hand-edited invalid settings field falls back to its own default and the pilots are still read.
- `superagent.test.mjs`: a `budget.perJobUsd` hand-edited to a string after the job exists makes Retry go stuck `budget` with its own reason instead of hanging; a commit on the job branch while a resolution waits makes the second accept drop it, request a fresh merge agent, and the parent ends up with the commit.
- `superagent-merge.test.mjs`: `mergeOffer.default` is true while a resolution waits, even with `mergeOnAccept: false`.
- `superagent-format.test.mjs`: `artifactsShownKey` (the ready-to-try box's rebuild key) changes when an inline artifact goes pending, loaded or failed, and not when a retry fails the same way, so a missing artifact retried every poll no longer rebuilds the box.

Not covered (no jsdom): the ready-to-try resolution block and its View resolution button, the New job dialog's unattended warning box, and the pilot form's gate confirm dialog and "saved switched off" note. Not run against a real model: a Sonnet merger whose resolution is then reviewed and accepted.

Hand-verified in a browser on 2026-12-17 (temp `COCKPIT_HOME`, Claude's default account hidden through a temp `COCKPIT_SETTINGS_FILE` so nothing launched): a seeded two-repo job's resolution box (lead, summary, files, merge box ticked although the job's `mergeOnAccept` was false), View resolution showing the `--remerge-diff` and keeping it across polls, and Accept merging the resolution commit into both parents (not pushed: no upstream); the New job dialog's unattended warning, Create refused without the tick and nothing saved, the tick saving `allowUnattendedWorkers` and the job then going stuck `account-hidden` with no attempt; the pilot form's "saved switched off" note and gate warning, the confirm dialog naming the command and folder, Cancel saving nothing, OK saving the pilot `enabled: false` without `gateConfirmed`.
## PR #3 review fixes (2026-12-18)

Unit-tested (all in `npm test`; the full run was 2571 tests, 0 failures, 3 skipped):

- `superagent-workflows.test.mjs`: a role `prompt` that is absolute, has a drive letter or contains `..` makes the workflow invalid; `resolvePromptPath` returns null for a prompt outside the workflow file's folder and still resolves a recorded absolute prompt; darwin folds case like win32 for reserved artifact paths and collisions.
- `superagent-results.test.mjs`: a ledger output reached through a directory link (a junction on Windows) out of the worktree is refused with `output resolves outside the worktree` and not read.
- `superagent-companion.test.mjs` (new): `findCompanion` accepts only an `http:` url on `127.0.0.1`/`localhost`; a proxy that `closeAll()` or `close()` hits while it is still opening is torn down and not kept, and the other attempts are left alone.
- `superagent-merge.test.mjs`: `removeResolve` removes only its own worktree and leaves a missing worktree of the user's repo listed (no `git worktree prune`).
- `superagent-routes.test.mjs`: the transcript, resolution and artifact routes look the job up and read in one `host.read`.
- `superagent-config.test.mjs`: `limits.backoffMinutes` refuses an infinite value from a hand-edited `1e999`.
- `child-tracker.test.mjs`: the start-time probe reads its output on `'close'` (both fakes now fire `close`); a reaped child pid recycled later by another live cockpit keeps that cockpit's row; on POSIX `killProcessTree` signals the process group first and falls back to the pid alone; `spawnCliOptions` and `signalCliGroup`.
- `autopilot.test.mjs`: `fire()` re-checks the daily cap after the preconditions; a session that dies during the `attachPilot` await still has its pilot detached.
- `autopilot-log.test.mjs`: a carry-forward write that fails puts the live file back, so the day's spend survives.
- `autopilot-routes.test.mjs`: toggle answers 400, not 500, when the pilot is deleted between its lookup and the write.
- `autopilot-store.test.mjs` and `autopilot-format.test.mjs`: moving a gated pilot to another folder needs `gateConfirmed` again (server) and re-prompts (client); a gateless one does not.
- `session-registry.test.mjs`: a successful non-Claude turn that clears a provider-error rate limit notifies the rate-limit listeners.
- `superagent-live-turn.test.mjs`: Allow once / Deny and Approve / Request changes lock while a decision is sent, unlock only after a failure, and drop a second click.
- `question-stepper.test.mjs` (new): Enter on a focused button is left to the button; Enter elsewhere still moves to the next step.
- Follow-ups to close the gaps the first pass left: `superagent-workflows.test.mjs` (a workflow prompt reached through a junction out of the workflow's folder resolves to null), `superagent-live-turn.test.mjs` (the companion block links only an http(s) url: no link for `javascript:`, `data:` or a missing url), `superagent-config.test.mjs` (`budget.perJobTokens` must be `null`, unset or a non-negative integer), `watch-only.test.mjs` (a refusal for a socket that already closed is dropped; the fake socket now carries `readyState`/`OPEN`).

Not covered (no jsdom), and not yet checked in a browser: the Logs tab re-rendering its cached entries after a failed fetch (`autopilot-panel.js`), the pilot form keeping the saved provider and effort when it opens before `/api/providers` resolves (`autopilot-form.js`), the `?attach=` retry once the operator token is saved and the immediate companion poll on the capabilities frame (`app.js`), and errors that land after another job was selected staying off it (`superagent-view.js`). The POSIX process-group kill was only run through fakes on Windows; no real Grok or Codex CLI was spawned detached on Linux or macOS.

## Merge of upstream main (2026-12-18)

`upstream/main` (36 commits past the merge base `5f919fd`) was merged into `feature/superagent`, resolving 22 conflicted files. Test changes that came with it:

- `server-shutdown.test.mjs`: the three `createShutdownHandler` tests and the `server.js` import were removed, since that second teardown path was left out (`shutdown.js` stays the one door, and `closeCodexAppServerManager` now runs as an after-close hook); the `closeAllSessions` and `closeCodexAppServerManager` tests stay.
- `frontend-criticals.test.mjs`: `app.js` is read with CRLF folded to LF; the `sliceApp` end markers moved to `function targetValue(providerId, accountId)` and `adoptAttachedSession().then`; the keydown contexts carry `body.classList` and `isSupervisedWorker`, the `returnToLauncher` context `setWatchOnly`/`setLiveWorker`; the ARIA test now counts 4 tablists and includes `autopilotResizeHandle` (vertical), which gained `role="separator"`, and the auto-pilot tabs gained `aria-controls`.
- `helpers/dom-stub.mjs` and the `file-picker.test.mjs` fake element gained `after(...nodes)`.
- `session-registry.test.mjs`: the rate-limit `resetsAt` expectation adds upstream's `AUTO_CONTINUE_BUFFER_MS` (60 s).
- `markdown.test.mjs`: both sides' tests kept.

Full `npm test` after the merge: 2810 tests, 2799 pass, 7 fail, 4 skipped. All 7 also fail on plain `upstream/main` on the same Windows machine, in a separate worktree: `frontend-panels` stats-panel (the locale prints `$0,07`), `routes-coverage` upload and file-suggestions, `session-titles.test.mjs:297` and `uploads.test.mjs` (symlink creation gives `EPERM` without Developer Mode), the launcher quota endpoint in `server-auth`, and `listResumableSessions skips unreadable transcript files` (expects 1 entry, gets 2; Windows has no unreadable mode).

Checked in a browser (Playwright against a temp-home Cockpit), before and again after the merge: the pilot form switches from the default to the saved `codex`/`high` once `/api/providers` resolves; a gated pilot moved to another folder shows the confirm dialog naming the new folder; the Logs tab keeps its cached rows when the logs fetch fails; `?attach=` retries once with the saved operator token (401 then 404) and not again; a failed Retry's error stays on its own job and does not land on the job selected meanwhile; Allow once locks both buttons while pending, sends one POST for a double click and unlocks after a failure; the companion block links an `http:` url but not `javascript:`; the stepper's Enter on a focused Back/Next/Edit moves one step and Edit does not submit; and the session page polls `/companion` within a few ms of the `cockpit:capabilities` frame and shows the Companion tab. Before the merge only, the API check that dismissing the gate confirm left the pilot's folder unchanged. Hand-checked with curl after the merge: unparseable JSON to `/api/autopilots` answers 400, and a non-object body to `POST /api/superagent/settings` answers 400 `ERR_INVALID_REQUEST`.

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
- `server-shutdown.test.mjs` covers `closeAllSessions` and
  `closeCodexAppServerManager`. Teardown ordering, double Ctrl+C and the
  safety exit are `shutdown.js`'s (`shutdown.test.mjs`); main's own
  `createShutdownHandler` was dropped in the 2026-12-18 merge.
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
