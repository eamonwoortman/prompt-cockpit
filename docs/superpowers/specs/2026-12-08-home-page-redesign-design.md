# Home page redesign - design

Date: 2026-12-08. Mockups: `.superpowers/brainstorm/33538-1796731559/content/` (`home-layout.html` option A, `home-full-page.html`, `provider-picker.html`, `worktree-folders.html` option 2; git-ignored, local only).

## Intent

The home page (launcher: Start a session, Running now, the resume list) looks unpolished and is hard to scan. The operator mostly comes here to **jump back into the session they just left**, but older days must stay readable too. Goal: a professional, compact look, with Superagent jobs folding out the way they do in the Superagent tab's job pane.

## Goals

- Resume list: Day > Folder > items kept, made compact and scannable (mockup option A, "Tidied tree").
- Jobs: a card with a stage progress bar that folds out into stage groups visually matching the Superagent job pane.
- Start a session and Running now restyled in the same visual language.
- One stage-group component shared by the home list and the Superagent job pane, with each view's own needs kept in its own code.

## Non-goals

- No server or API changes. `/api/resumable`, `/api/superagent/home-jobs`, `/api/sessions`, `/api/providers` keep their shapes.
- No new features: no search/filter, no "Continue" recents strip (mockup option B was rejected), no flat timeline (option C rejected).
- No change to what the Superagent job pane shows or does.

## Anti-goals

- The Superagent job pane must not change in behaviour or look beyond what sharing the component makes unavoidable (it should be pixel-equivalent; stage group open state, Retrospective control, attempt cards, spend facts all unchanged).
- The shared module must not know about sessions, attempts, retrospectives, spend or resume handlers. If the shared component needs an `if (home)` / `if (superagent)` branch, the split is wrong.
- Losing information: anything removed from a row (full path, exact timestamp, worktree id suffix) stays reachable as a tooltip.
- Breaking saved collapse state (`localStorage` `cockpit:homeCollapsed`) or the existing collapse keys.

## Current state (what the builder will touch)

- `public/home-list.js` - pure `groupHome` (Day > Folder > session | job entry) and collapse helpers. Known job entries have `stages[]` (`phase`, `kind`, `state`, `sessions[]`, `extra`; `extra: true` buckets with `state: null` hold sessions whose attempt is not in the job's pipeline), `stageCount` (pipeline stages only) and `stagesDone`; unknown job entries have `stages: null` and a flat `sessions[]`. Collapse state: only toggled keys stored, day/folder keys age out after 60 days, all keys share a 500-entry cap that keeps the most recently toggled. Tested by `tests/home-list.test.mjs`.
- `public/home-view.js` - `renderHomeList` builds the DOM. Every session row repeats `cwd || projectDirName` (for job sessions usually the worktree path).
- `public/style-launcher.css` - `#resumeList li` styles every nested `li` as a bordered flex card; `.home-group` overrides it, but `li.home-stage` does not, which causes the broken nested boxes (stage label left of a bordered box). The new markup must not rely on blanket `li` rules.
- `public/superagent-job-pane.js` `attemptsCard()` (~line 432; not `timeline()`, which builds the step chips) - builds `.sa-stage-group` / `.sa-stage-head` / `.sa-stage-toggle` / `.sa-attempt-list`, grouped by phase **and task** (`groupKey`), open state in `openStages`, toggle updated in place to keep focus. `stageState()` is exported and tested.
- `public/style-superagent.css` - `.sa-stage-*` rules; the `--sa-stage-0..7` hues are declared inside `body.view-superagent #superagentView { ... }`, so they are not available on the home page today. The `.sa-stage-N` colour classes (via `stageClassFor`) are also used by timeline steps, artifact chips and spend rows, so moving the tokens or renaming the classes must keep all of those working.
- `src/superagent/view-model.js` `homeJob` maps phase-chip `running` and `waiting` both to stage state `active` (`STAGE_STATE`); the job-level `status`/`needsYou` is what says the user is needed.
- `public/superagent-format.js` `stageColorIndex(i)`.
- `public/index.html` launcher form (`#startProviderSelect`, `#cwdInput`, `#recentFoldersSelect`, `#browseBtn`, `#startNameInput`, `#startModelSelect`, `#startClaudeEffortSelect`, `#startEffortSelect`, `#startBtn`), `#runningNow`, `#resumeList`.
- `public/app.js`: provider list from `/api/providers` (~line 2095, select hidden for one provider), `fillStartModels`/`fillStartEffort` per provider, `loadRunningNow` (~line 1887).
- Tests have a DOM stub (`tests/helpers/dom-stub.mjs`) used by `tests/superagent-job-pane.test.mjs`.

## Approaches considered

1. **Restyle in place** - rework home CSS/markup only, copy the stage-group look. Smallest diff, no Superagent risk, but the two stage groups drift over time.
2. **Shared stage-group component** - extract the fold shell into one module used by both views. **Picked by the operator**, with the explicit condition that each view's needs are separated in code.
3. **List first, launcher later** - two smaller changes, but a mixed-style page in between.

## Design

### 1. Shared stage-group module (`public/stage-group.js`, new)

Owns only the visual shell and fold mechanics:

- Inputs (all neutral, none view-specific): `className` extra classes for the group and for the header (the caller passes its own, e.g. `sa-stage-N`, or a home `dashed`/`static` treatment class); `toggleContent` nodes placed **inside** the toggle button (the job pane passes name, badge and facts there, as today, so the click target is unchanged); `headExtra` nodes placed in the header **after** the toggle as siblings (Retrospective); `body` an element the caller built (the job pane passes its `ol.sa-attempt-list`); `open` boolean; `titles: { open, closed }` tooltip strings for the toggle (the job pane passes "Hide the attempts"/"Show the attempts"); `onToggle(open)`; `toggleable` boolean (default true; false renders the header with no button and no body, for home's empty pending stages - the home adapter decides when, the module never infers it from state or item count).
- Renders exactly the current job-pane structure: `div` group > `div` head > `button` toggle (+ `headExtra`), then the body. Toggling updates in place: body `hidden`, group `open` class, `aria-expanded`, toggle `title` (keeps keyboard focus).
- Does **not** own open-state storage or colours: the caller maps its state to classes. The job pane keeps its in-memory `openStages` set across pane renders.
- Class names: the module emits only the caller's classes plus neutral structural hooks (`stage-group`, `stage-head`, `stage-toggle`); the job pane keeps passing `sa-stage-group`/`sa-stage-head`/`sa-stage-toggle` so `style-superagent.css` and its tests are untouched. Home's look lives in home CSS on home classes.
- Import-free. Unit-tested with the DOM stub: structure (toggleContent inside button, headExtra as head sibling, body after head), toggle flips `hidden`/`open`/`aria-expanded`/`title` and calls `onToggle`, `toggleable: false` renders no button.
- **Job-pane acceptance:** DOM structure, classes, tooltips, click target, Retrospective placement, attempt list and open-state persistence across polls are identical before and after the extraction; existing `tests/superagent-job-pane.test.mjs` passes unchanged, plus one new test asserting the structure above.

Grouping is the caller's job, not the module's: the job pane keeps grouping by phase and task, the home view by phase.

Each view keeps its own adapter:
- Superagent: `attemptsCard()` builds its toggle content (scope label, `stageState` badge, attempt count, spend), the Retrospective control, the attempt list, the tooltip strings and its `sa-*` classes, and passes them in.
- Home: `home-view.js` builds toggle content (stage name, state badge, "N sessions · <relative time of latest>"), session rows, and picks its own treatment classes: stage hue class, `dashed` for extra buckets and "Your sessions", `toggleable: false` for pending stages with no sessions.

### 2. Stage colours shared

Move the `--sa-stage-0..7` declarations to `:root` in `style-base.css`, keeping the existing contrast comment. The `.sa-stage-N { --sa-stage: ... }` classes stay where they are, so timeline steps, artifact chips and spend rows are unaffected. Home stage groups use `stageColorIndex(position among the pipeline stages)` with home's own hue classes; extra buckets and the "Your sessions" group use the muted colour with a dashed bar.

### 3. Resume list (`home-view.js`, `style-launcher.css`)

- **Day header:** small uppercase section label, count, thin rule to the right, chevron. Same collapse key and defaults as today (Today open).
- **Folder header:** folder icon, last path segment bold, parent path muted and ellipsised, count right-aligned on the same line (never wraps under). Full path as tooltip.
- **Session row:** one line: title / command pill / renamed title, ellipsised; relative time right-aligned (tabular numbers). No cwd line (the folder header shows it). Rename (✎) and View buttons visible on row hover **and** keyboard focus-within. Tooltip: full timestamp and full path; the original label when the row shows a renamed title.
- **Job card:** bordered panel card: chevron, title, workflow name, status badge, "stage X of Y", "· N of your sessions" when any (see 4), "Open job ↗" right-aligned. X is the 1-based position of the first stage that is not `done` (Y when all are done), so an active first stage reads "stage 1 of 8", not 0 *(designer's call; changes today's done-count meaning)*; Y is `stageCount`. Below the title line a segmented stage bar with exactly `stageCount` segments, one per **pipeline** stage (extra buckets never get a segment), coloured by stage hue for `done`, accent for `active`, border colour for `pending`; when the job's `status` is `needs-you` (or `needsYou` is set) the `active` stage segment and badge use the warn colour instead (derived client-side, no API change). Folded by default unless saved state says otherwise (same `job:<id>` key). Unfolded: stage groups (shared component) in pipeline order, then extra buckets, then "Your sessions". Stage group open state is **in memory only** (a module-level set in `home-view.js` keyed `<jobId>|stage|<phase>` / `<jobId>|extra|<phase>` / `<jobId>|own`), surviving re-renders but not reloads, like the job pane's `openStages`; nothing new is written to `cockpit:homeCollapsed`, so existing saved preferences cannot be evicted *(designer's call)*. A stage with no sessions in the listing renders as a non-toggleable header: dimmed with "not started" when pending, otherwise "no sessions listed" (the provider filter can hide a done stage's sessions) *(designer's call)*. "Open job ↗" is a sibling of the card's fold button, never inside it. Stage groups hold one-line session rows labelled `<phase> #<n>`, or `<phase> · <task> #<n>` for task sessions, with n counted per (phase, task) in time order, and the attempt state badge. Unknown jobs (`stages: null`) keep a flat session list inside the card, no bar and no "stage X of Y".
- Remove the blanket `#resumeList li` card rule; style rows by class.

### 4. Your sessions in a job's worktree (`home-list.js`)

In `groupHome`, a non-job session qualifies when its `cwd` equals (folder-key comparison: trailing separators trimmed, case-folded for Windows paths, as `folderKeyOf` does) the `job.primaryWorktree` of worker sessions of **exactly one** job in the same listing. If no job or more than one job claims that path (in-place jobs share the user's folder; collisions are possible), the session stays standalone where it is today *(designer's call)*. A `primaryWorktree` only counts as a claim when it is a Superagent worktree (`folderLabel(path).worktree`), so an in-place job, whose `primaryWorktree` is the user's own checkout, never swallows the user's sessions in that folder *(designer's call, final review)*. A qualifying session is moved into that job's entry as `ownSessions[]` instead of its own folder, rendered as a last group "Your sessions in this worktree" (dashed muted bar). The job entry's `time` becomes the max including these sessions, so a job you just worked in shows under today, where "jump back to what I just left" needs it; the job then sits under that day's folder group for its primary folder, whose open state follows that day's folder key and defaults (Today's folders open) *(designer's call; accepted consequence: a job previously opened under an older day's folder starts with that day's default)*. A worktree session that matches no job stays a normal session; its folder header then shows the worktree name: when the path matches `...\superagent\worktrees\<name>\<repo id>` (either separator; matching `superagent/worktrees` rather than any `worktrees` segment so the user's own folders are never relabelled, *designer's call*), label is `<name>` minus a trailing `-<8 hex>` suffix, with a small "worktree" tag and a branch icon; full path in tooltip. Pure and unit-tested in `tests/home-list.test.mjs`.

### 5. Start a session panel (`index.html`, `style-launcher.css`, `app.js`)

One panel card holding, in order:
- "Project folder" label; row: folder input, recent-folders control (an icon button replacing the visible `…` select; it must offer the same list `#recentFoldersSelect` does today), Browse.
- Row: provider picker, model, effort, thinking, Start (primary, right-aligned). This is a restyle of existing controls: for Claude `#startClaudeEffortSelect` is effort and `#startEffortSelect` is the thinking budget; for Grok `#startEffortSelect` is effort; for any other provider `#startEffortSelect` holds that provider's advertised efforts and is hidden when it advertises none (`fillStartEffort`, `app.js` ~line 2035; launch code ~line 2161). The layout is driven by which selects `fillStartEffort` leaves visible, never by provider name, so a generic provider lays out correctly.
- A collapsed "▸ Session name" disclosure containing `#startNameInput` (same title text about `/ask`).

**Provider picker:** built from `/api/providers` as today. 1 provider: hidden. 2-4: a segmented toggle (`role="radiogroup"`, arrow-key navigation). 5 or more: a dropdown. The underlying value source stays `startProviderSelect`-equivalent so `selectedProvider()`, `fillStartModels`, `fillStartEffort`, the autopilot form, launch code and the resume list's provider filter (`/api/resumable?provider=`, `loadResumable`) keep working, and a change on the toggle fires the same refresh the select's `change` does; selects irrelevant to the provider stay hidden as now. Model/effort/thinking remain dropdowns. Keep every element id `app.js` and tests use, or update every reference.

Missing-folder blink (`cwd-missing`) and validation behaviour unchanged.

### 6. Running now (`app.js` `loadRunningNow`, CSS)

Each live session a highlighted card: status dot, bold title, a muted line `<folder short name> · <provider> · <state>`, "Rejoin →". Click behaviour (`/?attach=`) unchanged. The `/api/sessions` summary (`toSummary`, `src/session-registry.js:551`) carries `state` (`starting | idle | running | error | closed`) but no pending-approval flag, so the mockup's amber "waiting for approval" dot is **dropped** (it would need a server change, a non-goal). Dot mapping *(designer's call)*: `running` green "working", `starting` accent, `idle` muted, `error` red.

## Constraints

- Vanilla ES modules, no build step, no new dependencies. `textContent` only for user text.
- Dark theme tokens from `style-base.css` (`--bg`, `--panel`, `--border`, `--text`, `--muted`, `--accent`, `--ok`, `--warn`, `--error`).
- Accessibility: all toggles are buttons with `aria-expanded`; hover-only actions also show on `:focus-within`; the provider toggle is a keyboard-operable radiogroup.
- `npm test` passes; new pure logic gets unit tests; DOM wiring that can't be tested with the stub is hand-verified and recorded in `tests/README.md`.
- Update `CLAUDE.md`'s home page paragraph and frontend module list for the new module/stylesheet and moved colour tokens.

## Left to the builder

- Exact spacing, font sizes, icons (emoji vs inline SVG; the Superagent tab already uses inline SVG icons via `superagent-btn-icon`).
- How the recent-folders icon button presents its list (popover vs native select styled as icon).
- Responsive behaviour at narrow widths (the launcher max-width is 640px today; may widen slightly).
