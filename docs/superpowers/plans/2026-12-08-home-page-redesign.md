# Home Page Redesign Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Restyle the launcher home page (Start panel, Running now, resume list) into the approved "tidied tree" look, with Superagent jobs folding out through a stage-group shell shared with the Superagent job pane.

**Architecture:** New import-free modules hold the shared fold shell (`public/stage-group.js`) and home-only pure formatting (`public/home-format.js`); `home-list.js` gains worktree-session matching; `home-view.js` and `superagent-job-pane.js` are thin adapters that pass their own content and classes into the shell. Launcher HTML/CSS is reworked; `app.js` changes only for the provider toggle and Running now cards. No server change.

**Tech Stack:** Vanilla ES modules, plain CSS, `node --test` with `tests/helpers/dom-stub.mjs`.

**Spec:** `docs/superpowers/specs/2026-12-08-home-page-redesign-design.md` (read it first; this plan cites its sections as "Spec §n").

## Global Constraints

- No build step, no new dependencies, no server/API change (`/api/resumable`, `/api/superagent/home-jobs`, `/api/sessions`, `/api/providers` unchanged).
- User text only via `textContent`.
- Theme tokens from `style-base.css`: `--bg`, `--panel`, `--border`, `--text`, `--muted`, `--accent`, `--ok`, `--warn`, `--error`; stage hues `--sa-stage-0..7`.
- The Superagent job pane's DOM structure, classes, tooltips, click targets and behaviour must not change.
- `stage-group.js` and `home-format.js` import nothing; `stage-group.js` contains no home- or superagent-specific names, strings or rules.
- `cockpit:homeCollapsed` keys and defaults unchanged; nothing new written to it.
- Toggles are `button`s with `aria-expanded`; hover-revealed actions also show on `:focus-within`.
- Do not add a `Co-Authored-By` trailer to commits.
- `npm test` passes after every task.

## Review Focus

1. A worktree path claimed by two jobs (or by an in-place job and a worktree job): the session must stay standalone, never land in the wrong job. Pinned in Task 2.
2. Job pane regression from the extraction (tooltip text, Retrospective placement, open state across polls). Pinned in Task 4 by the existing suite plus a structure test.
3. Provider counts of 1, 2-4 and 5+ (and a generic provider with and without advertised efforts): picker must be hidden / toggle / select, and a previously chosen provider must survive a reload (`providerCatalog.validate`). Pinned in Task 1 (`providerPickerKind`) and hand-verified per count, one page load each, in Task 6.
4. Folder paths with trailing separators, mixed case on Windows, POSIX paths, and `superagent/worktrees` paths using `/`: labels must still split correctly. Pinned in Task 1 (`folderLabel`).
5. A job whose every stage is done, and one with zero stages (corrupt): "stage X of Y" and the bar must not show `stage 9 of 8` or an empty bar with a label. Pinned in Task 1 (`stageProgress`).

---

### Task 1: Home-only pure formatters (`public/home-format.js`)

**Files:**
- Create: `public/home-format.js`
- Test: `tests/home-format.test.mjs`

**Interfaces:**
- Produces:
  - `folderLabel(path: string) -> { name: string, parent: string, worktree: boolean, full: string }`
  - `jobNeedsYou(entry) -> boolean`: `entry.info?.status === 'needs-you' || !!entry.info?.needsYou` (either alone suffices). The one warn predicate; Task 5 uses it for the active stage's badge as well as the bar.
  - `stageProgress(entry) -> { current: number, total: number, segments: Array<{ phase: string, state: 'done'|'active'|'pending', colorIndex: number, warn: boolean }> } | null` (null for `stages: null` or `stageCount === 0`; `warn` = `state === 'active' && jobNeedsYou(entry)`)
  - `sessionOrdinals(sessions: Array<{ session: { mtimeMs }, label: string }>) -> string[]` (same order as input)
  - `providerPickerKind(count: number) -> 'hidden'|'toggle'|'select'`
  - `runningDot(state: string) -> 'working'|'starting'|'idle'|'error'`

- [ ] **Step 1: Write the failing tests**

```js
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { folderLabel, jobNeedsYou, stageProgress, sessionOrdinals, providerPickerKind, runningDot } from '../public/home-format.js';

test('folderLabel splits last segment, trims trailing separators', () => {
  assert.deepEqual(folderLabel('C:\\workspace\\git\\app\\'), { name: 'app', parent: 'C:\\workspace\\git', worktree: false, full: 'C:\\workspace\\git\\app\\' });
  assert.deepEqual(folderLabel('/home/u/proj'), { name: 'proj', parent: '/home/u', worktree: false, full: '/home/u/proj' });
  assert.equal(folderLabel('C:\\').name, 'C:\\');
  assert.equal(folderLabel('').name, '(unknown folder)');
});

test('folderLabel names superagent worktrees by worktree, id suffix dropped', () => {
  const w = folderLabel('C:\\Users\\E\\.prompt-cockpit\\superagent\\worktrees\\choose-browser-windows-implementatio-f765f0e3\\primary');
  assert.equal(w.name, 'choose-browser-windows-implementatio');
  assert.equal(w.worktree, true);
  assert.equal(w.parent, 'C:\\Users\\E\\.prompt-cockpit\\superagent\\worktrees');
  assert.equal(folderLabel('/h/.prompt-cockpit/superagent/worktrees/x-0123abcd/primary').name, 'x');
  assert.equal(folderLabel('C:\\code\\worktrees\\mine\\primary').worktree, false);
});

test('stageProgress: current is first non-done stage, 1-based; all done gives total', () => {
  const entry = (states, extra = {}) => ({ stageCount: states.length, stages: states.map((state, i) => ({ phase: `p${i}`, state, extra: false })), info: { status: 'running', needsYou: null }, ...extra });
  assert.deepEqual(stageProgress(entry(['active', 'pending'])).current, 1);
  assert.deepEqual(stageProgress(entry(['done', 'done'])), { current: 2, total: 2, segments: [
    { phase: 'p0', state: 'done', colorIndex: 0, warn: false }, { phase: 'p1', state: 'done', colorIndex: 1, warn: false }] });
  assert.equal(stageProgress({ stages: null }), null);
  assert.equal(stageProgress({ stages: [], stageCount: 0 }), null);
});

test('stageProgress ignores extra buckets and warns the active stage when the job needs you', () => {
  const e = { stageCount: 2, info: { status: 'needs-you', needsYou: { type: 'question' } },
    stages: [{ phase: 'a', state: 'done', extra: false }, { phase: 'b', state: 'active', extra: false }, { phase: 'zz', state: null, extra: true }] };
  const p = stageProgress(e);
  assert.equal(p.segments.length, 2);
  assert.deepEqual(p.segments.map((s) => s.warn), [false, true]);
  assert.equal(p.current, 2);
});

test('jobNeedsYou: status alone or needsYou alone is enough', () => {
  assert.equal(jobNeedsYou({ info: { status: 'needs-you', needsYou: null } }), true);
  assert.equal(jobNeedsYou({ info: { status: 'running', needsYou: { type: 'checkpoint' } } }), true);
  assert.equal(jobNeedsYou({ info: { status: 'running', needsYou: null } }), false);
  assert.equal(jobNeedsYou({ info: null }), false);
});

test('sessionOrdinals counts per label in time order', () => {
  const s = (label, mtimeMs) => ({ label, session: { mtimeMs } });
  assert.deepEqual(sessionOrdinals([s('plan-review', 3), s('plan-review', 1), s('implement · T1', 2)]), ['plan-review #2', 'plan-review #1', 'implement · T1 #1']);
});

test('providerPickerKind thresholds', () => {
  assert.deepEqual([0, 1, 2, 4, 5, 9].map(providerPickerKind), ['hidden', 'hidden', 'toggle', 'toggle', 'select', 'select']);
});

test('runningDot maps registry states', () => {
  assert.deepEqual(['running', 'starting', 'idle', 'error', 'closed', 'weird'].map(runningDot), ['working', 'starting', 'idle', 'error', 'idle', 'idle']);
});
```

- [ ] **Step 2: Run to verify failure**

Run: `node --test tests/home-format.test.mjs`
Expected: FAIL, cannot find module `../public/home-format.js`.

- [ ] **Step 3: Implement `public/home-format.js`**

Import-free. Worktree detection: case-insensitive match of `[\\/]superagent[\\/]worktrees[\\/]<name>[\\/]<repo>$` after trimming trailing separators; strip `-[0-9a-f]{8}$` from `<name>`; `parent` is the `...worktrees` path. Separator for `parent` is whichever the path uses. `colorIndex` is the stage's index among pipeline (non-extra) stages modulo 8 (same rule as `stageColorIndex` in `superagent-format.js`; do not import it). `warn` is true only for the `active` segment when `info.status === 'needs-you'` or `info.needsYou` is truthy. Ordinals: rank by ascending `mtimeMs` within equal `label`.

- [ ] **Step 4: Run to verify pass**

Run: `node --test tests/home-format.test.mjs`
Expected: PASS (8 tests).

- [ ] **Step 5: Commit**

```bash
git add public/home-format.js tests/home-format.test.mjs
git commit -m "feat: pure home-page formatters (folder labels, stage progress, picker kind)"
```

---

### Task 2: Your sessions in a job's worktree (`public/home-list.js`)

**Files:**
- Modify: `public/home-list.js` (`groupHome`, `buildJobEntry`)
- Test: `tests/home-list.test.mjs` (append)

**Interfaces:**
- Produces: known and unknown job entries gain `ownSessions: Array<{ session, attempt: null, label: string }>` (oldest first, `label` = session title or label) and `entry.time = max(worker times, own times)`. Entries without matches have `ownSessions: []`. All other fields unchanged.

- [ ] **Step 1: Write the failing tests** (reuse the file's `plain`/`worker`/`at`/`NOW` helpers; worker sessions use `primaryWorktree: 'C:\\wt\\primary'`)

```js
test('a plain session in exactly one job worktree moves into that job and lifts its time', () => {
  const days = groupHome([
    worker('w1', at(7, 9), 'J1', 'spec', 'a1'),
    plain('mine', at(8, 11), 'c:\\WT\\primary\\'),
  ], {}, { now: NOW });
  assert.equal(days.length, 1);
  assert.equal(days[0].key, '2026-12-08');
  const job = days[0].folders[0].entries[0];
  assert.equal(job.type, 'job');
  assert.deepEqual(job.ownSessions.map((o) => o.session.sessionId), ['mine']);
  assert.equal(job.time, at(8, 11));
});

test('a worktree path claimed by two jobs leaves the session standalone', () => {
  const days = groupHome([
    worker('w1', at(8, 9), 'J1', 'spec', 'a1'),
    worker('w2', at(8, 9), 'J2', 'spec', 'a2'),
    plain('mine', at(8, 11), 'C:\\wt\\primary'),
  ], {}, { now: NOW });
  const all = days.flatMap((d) => d.folders.flatMap((f) => f.entries));
  assert.ok(all.some((e) => e.type === 'session' && e.session.sessionId === 'mine'));
  const jobs = all.filter((e) => e.type === 'job');
  assert.equal(jobs.length, 2);
  assert.ok(jobs.every((e) => e.ownSessions.length === 0));
});

test('a known job lifted to today stays under its primaryFolder', () => {
  const info = { jobId: 'J1', title: 'T', status: 'running', needsYou: null, workflow: null, primaryFolder: 'C:\\repo', stages: [{ phase: 'spec', kind: 'author', state: 'active' }], attempts: [{ attemptId: 'a1', phase: 'spec', task: null, state: 'active' }] };
  const days = groupHome([worker('w1', at(7, 9), 'J1', 'spec', 'a1'), plain('mine', at(8, 11), 'C:\\wt\\primary')], { J1: info }, { now: NOW });
  assert.equal(days.length, 1);
  assert.equal(days[0].folders[0].path, 'C:\\repo');
  assert.equal(days[0].folders[0].entries[0].ownSessions.length, 1);
});

test('no match keeps ownSessions empty', () => {
  const days = groupHome([worker('w1', at(8, 9), 'J1', 'spec', 'a1'), plain('x', at(8, 10), 'C:\\elsewhere')], {}, { now: NOW });
  const job = days[0].folders.flatMap((f) => f.entries).find((e) => e.type === 'job');
  assert.deepEqual(job.ownSessions, []);
});
```

- [ ] **Step 2: Run to verify failure**

Run: `node --test tests/home-list.test.mjs`
Expected: the four new tests FAIL (the first and fourth at `days.length`, 2 vs 1; the others on `ownSessions` being undefined); existing tests PASS.

- [ ] **Step 3: Implement**

In `groupHome`, before building entries: map `folderKeyOf(primaryWorktree)` → set of jobIds from worker sessions; a plain session whose `folderKeyOf(cwd)` maps to a set of size 1 is held back and passed to that job's `buildJobEntry`; everything else stays a `session` entry. Spec §4.

- [ ] **Step 4: Run to verify pass**

Run: `node --test tests/home-list.test.mjs`
Expected: PASS, all tests.

- [ ] **Step 5: Commit**

```bash
git add public/home-list.js tests/home-list.test.mjs
git commit -m "feat: home list groups your own worktree sessions under their job"
```

---

### Task 3: Shared stage-group shell and shared stage hues

**Files:**
- Create: `public/stage-group.js`
- Modify: `public/style-base.css` (`:root`: add `--sa-stage-0..7` with the contrast comment), `public/style-superagent.css:15-26` (remove those declarations from the `#superagentView` rule)
- Test: `tests/stage-group.test.mjs`

**Interfaces:**
- Produces: `createStageGroup({ groupClass = '', headClass = '', toggleClass = '', toggleContent = [], headExtra = [], body = null, open = false, titles = null, toggleable = true, onToggle = () => {} }) -> { group: Element, head: Element, toggle: Element | null, setOpen(open: boolean): void }`
  - Class options are space-separated strings, split on whitespace before `classList.add` (Task 4 passes `'sa-stage-head sa-stage-3'`).
  - `toggleContent` and `headExtra` are arrays of nodes **and strings**, appended in order (the job pane relies on a literal `' '` between name and badge).
  - The group is returned detached; the caller appends it.
  - Structure: `div.stage-group.<groupClass>` > `div.stage-head.<headClass>` > (`button.stage-toggle.<toggleClass>[type=button]` containing `toggleContent`) then `headExtra`; then `body` appended to the group.
  - `setOpen(open)`: `body.hidden = !open`, group `open` class, toggle `aria-expanded`, toggle `title` from `titles.open`/`titles.closed` when `titles` given. Called once with `open` at creation.
  - Click on toggle: `setOpen(!current)` then `onToggle(newOpen)`.
  - `toggleable: false`: no button; `toggleContent` goes straight into the head; `body` is not appended; `setOpen` is a no-op.

- [ ] **Step 0: Capture "before" screenshots** of the Superagent tab's job pane (`npm start`, `?view=superagent`, one job): a folded and an opened stage group, the timeline steps, artifact chips and spend rows. Save them outside the repo; Task 4 Step 5 compares against them.

- [ ] **Step 1: Write the failing tests** (`installDomStub()` before the dynamic import, as `superagent-job-pane.test.mjs` does)

```js
test('structure: content inside the toggle, extras beside it, body after the head', () => {
  const body = document.createElement('ol');
  const extra = document.createElement('button');
  const { group, head, toggle } = createStageGroup({ groupClass: 'g', headClass: 'h sa-stage-3', toggleClass: 't', toggleContent: ['spec', ' ', document.createElement('span')], headExtra: [extra], body });
  assert.ok(group.classList.contains('stage-group') && group.classList.contains('g'));
  assert.ok(head.classList.contains('stage-head') && head.classList.contains('h') && head.classList.contains('sa-stage-3'));
  assert.ok(toggle.classList.contains('stage-toggle') && toggle.classList.contains('t'));
  assert.equal(group.children[0], head);
  assert.equal(group.children[1], body);
  assert.equal(head.children[0], toggle);
  assert.equal(head.children[1], extra);
  assert.equal(toggle.textContent, 'spec ');
  assert.equal(toggle.type, 'button');
});

test('toggling flips hidden, open class, aria-expanded and title, and reports', () => {
  const seen = [];
  const body = document.createElement('ol');
  const { group, toggle } = createStageGroup({ body, titles: { open: 'Hide', closed: 'Show' }, onToggle: (o) => seen.push(o) });
  assert.equal(body.hidden, true);
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(toggle.title, 'Show');
  toggle.click();
  assert.equal(body.hidden, false);
  assert.ok(group.classList.contains('open'));
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(toggle.title, 'Hide');
  toggle.click();
  assert.equal(body.hidden, true);
  assert.ok(!group.classList.contains('open'));
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(toggle.title, 'Show');
  assert.deepEqual(seen, [true, false]);
});

test('toggleable false renders a static header and no body', () => {
  const body = document.createElement('ol');
  const { group, head, toggle } = createStageGroup({ toggleable: false, toggleContent: ['plan'], body });
  assert.equal(toggle, null);
  assert.equal(group.children.length, 1);
  assert.equal(head.textContent, 'plan');
});
```

- [ ] **Step 2: Run to verify failure**

Run: `node --test tests/stage-group.test.mjs`
Expected: FAIL, module not found. (The stub already supports `title`, `getAttribute`, `click()` and string appends.)

- [ ] **Step 3: Implement `public/stage-group.js`** per the Interfaces block. Import-free; no strings other than class hooks.

- [ ] **Step 4: Move the hue tokens** from `style-superagent.css` to `:root` in `style-base.css`, comment kept verbatim.

- [ ] **Step 5: Run all tests**

Run: `npm test`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add public/stage-group.js tests/stage-group.test.mjs public/style-base.css public/style-superagent.css
git commit -m "feat: shared stage-group shell; stage hues on :root"
```

---

### Task 4: Job pane uses the shared shell

**Files:**
- Modify: `public/superagent-job-pane.js` (`attemptsCard`, ~lines 432-481)
- Test: `tests/superagent-job-pane.test.mjs` (append one test)

**Interfaces:**
- Consumes: `createStageGroup` (Task 3).

- [ ] **Step 1: Write the structure test** (it should pass before and after the change, pinning the DOM)

Test name: `'stage group DOM: toggle holds name, badge and facts; Retrospective wrapper is its sibling; list follows the head'`. Build the pane with one job holding one done `spec` attempt, using the fixtures and render call of the existing test at `tests/superagent-job-pane.test.mjs:159` (grouping) and the re-render pattern of the poll test (~line 621). Use element-only children (filter out text nodes, which the stub keeps in `children`) and `querySelectorAll`. Assertions:
- the first `div.sa-stage-group`'s element children are `[div.sa-stage-head, ol.sa-attempt-list]`;
- the head's element children are `[button.sa-stage-toggle, span.sa-retro]`, and `span.sa-retro` contains a `button.sa-retro-btn`;
- inside the toggle, in order: `span.sa-stage-name` with text `spec`, `span.sa-badge`, `span.sa-stage-facts`; toggle `textContent` starts with `'spec '`;
- the list is hidden and the toggle `title` is `'Show the attempts'`, `aria-expanded` `'false'`;
- after `toggle.click()`: list not hidden, group has class `open`, title `'Hide the attempts'`, `aria-expanded` `'true'`;
- after rendering the same detail again, **re-query** the new first `.sa-stage-group`: it has class `open` and its list is not hidden.

- [ ] **Step 2: Run it against the current code**

Run: `node --test tests/superagent-job-pane.test.mjs`
Expected: PASS (pins current behaviour).

- [ ] **Step 3: Replace the hand-built group** in `attemptsCard`. Build, in the job pane, exactly the nodes it builds today: `name = span.sa-stage-name`, `badge = span.sa-badge <state.className>`, `facts = span.sa-stage-facts` (with its spend append), and the `ol.sa-attempt-list` with its attempt cards. Then:

```js
const { group } = createStageGroup({
  groupClass: 'sa-stage-group',
  headClass: `sa-stage-head ${stageClass(g.phase)}`,
  toggleClass: 'sa-stage-toggle',
  toggleContent: [name, ' ', badge, facts],
  headExtra: [retroControl(detail.jobId, selector, 'Retrospective', "Start a retrospective session on this stage's attempts")],
  body: list,
  open: openStages.has(groupKey),
  titles: { open: 'Hide the attempts', closed: 'Show the attempts' },
  onToggle: (open) => { if (open) openStages.add(groupKey); else openStages.delete(groupKey); },
});
box.append(group);
```

`createStageGroup` adds the structural hooks `stage-group`/`stage-head`/`stage-toggle` alongside the `sa-*` classes; nothing in `style-superagent.css` targets those hooks, so the look is unchanged. Grouping, ordering, `stageState`, spend and retro logic stay in the job pane.

- [ ] **Step 4: Run tests**

Run: `npm test`
Expected: PASS, including every existing job-pane test unchanged.

- [ ] **Step 5: Browser comparison.** Compare against the "before" screenshots taken in Task 3 Step 0: screenshot the Superagent tab's job pane for one job with a folded and an opened stage group, plus its timeline steps, artifact chips and spend rows (the other `.sa-stage-N` hue consumers, checking the `:root` token move). The before/after pairs must be identical; record the check in `tests/README.md`.

- [ ] **Step 6: Commit**

```bash
git add public/superagent-job-pane.js tests/superagent-job-pane.test.mjs tests/README.md
git commit -m "refactor: job pane stage groups use the shared stage-group shell"
```

---

### Task 5: Resume list rendering and styles

**Files:**
- Modify: `public/home-view.js` (rewrite `renderHomeList`, `sessionRow`), `public/style-launcher.css` (replace the `#resumeList` block, lines ~78-148)
- Hand-verify; record in `tests/README.md` under a new "Home page redesign (2026-12-08)" heading.

**Interfaces:**
- Consumes: `folderLabel`, `jobNeedsYou`, `stageProgress`, `sessionOrdinals` (Task 1); `ownSessions` (Task 2); `createStageGroup` (Task 3).
- Produces: `renderHomeList(listEl, days, handlers, opts)` signature unchanged.

- [ ] **Step 1: Implement** per Spec §3 and the mockup `home-full-page.html`:
  - **Day header** (`home-day`): small uppercase label, count, thin rule to the right, chevron; existing `group()` wiring and `day:` keys and defaults (Today open).
  - **Folder header** (`home-folder`): 📁 icon (🌿 plus a "worktree" tag when `folderLabel(path).worktree`), bold `name`, muted ellipsised `parent`, count right-aligned on the same line, `title` = `full`; existing `folder:` keys.
  - **Session row** (unchanged title logic: renamed title, command pill via `renderCommandText`, label): one line, no cwd line, relative time right-aligned; `title` attribute = full timestamp + full path (+ original label when renamed); ✎/View in `.home-row-actions`, shown on `:hover` and `:focus-within`. In job stages the label is `sessionOrdinals` output followed by the attempt state badge (existing `ATTEMPT_CLASS` mapping).
  - **Job card** (no longer built by `group()`'s all-in-one button header): `li.home-job` > `div.home-job-head` holding a fold `button.home-job-toggle` (chevron, title, workflow, status badge, `stage X of Y` from `stageProgress` when not null, `· N of your sessions` when `ownSessions.length`) and, as a **sibling** of that button, the "Open job ↗" link (no interactive element inside a button). Under the head and outside the collapsible body, `div.home-stage-bar` (only when `stageProgress` is not null) of `span`s with `home-hue-<colorIndex>` plus `done`/`active`/`pending` and `warn`. The body `ul.home-job-body` is shown/hidden with the existing `job:<id>` key through `isExpanded`/`toggle`/`saveCollapsed`.
  - **Stage groups** inside the job body: each wrapped in its own `li`, built with `createStageGroup` and home classes (`home-stage-group`, `home-hue-<i>` for pipeline stages, `dashed` for extra buckets and the own group). Toggle content: stage name, state badge (class `warn` instead of the accent class when `state === 'active' && jobNeedsYou(entry)`), facts `N sessions · <relative time of the newest>`. A stage with no sessions in this listing is `toggleable: false`; its facts read `not started` when `state === 'pending'` (and the header gets a `dimmed` class) and `no sessions listed` otherwise (the provider filter can hide a done stage's sessions); no time is shown for it. Open state in a module-level `Set` keyed `<jobId>|stage|<phase>`, `<jobId>|extra|<phase>`, `<jobId>|own`. Order: pipeline stages, extra buckets, then "Your sessions in this worktree" (own group, ordinary session rows so pills and rename work).
  - **Unknown job** (`stages: null`): same card head without bar and without `stage X of Y`; body lists its worker sessions flat (ordinary rows labelled as today), then the own group when `ownSessions.length`.
  - **CSS:** drop the blanket `#resumeList li` card rule; every rule targets a class. `.home-hue-0..7 { --stage: var(--sa-stage-N) }`.

- [ ] **Step 2: Run tests**

Run: `npm test`
Expected: PASS.

- [ ] **Step 3: Hand-verify in a browser** (`npm start`, http://localhost:4317, Playwright or manual) and record results in `tests/README.md`: day/folder fold and persistence across reload; long folder path stays one line; hover and Tab reveal ✎/View; a known job card folds out to stages, a stage folds out to `#n` rows, an empty pending stage is not clickable, "Open job ↗" opens the Superagent tab without folding the card; a needs-you job shows the warn colour on both its active bar segment and its active stage badge; a job with a matching own session shows the dashed "Your sessions in this worktree" group and "· 1 of your sessions"; unknown job (stop the superagent host or block `/api/superagent/home-jobs`) shows a flat list with no bar.

- [ ] **Step 4: Commit**

```bash
git add public/home-view.js public/style-launcher.css tests/README.md
git commit -m "feat: tidied home resume list with job stage cards"
```

---

### Task 6: Start a session panel and provider picker

**Files:**
- Modify: `public/index.html` (launcher form, lines ~55-87), `public/app.js` (provider loading ~2095-2117, `startProviderSelect` change listener ~2081), `public/style-launcher.css` (launcher form rules)
- Hand-verify; record in `tests/README.md`.

**Interfaces:**
- Consumes: `providerPickerKind` (Task 1).
- Produces: new element `#startProviderToggle` (`div[role=radiogroup][aria-label="Provider"]`, `hidden` in the HTML until providers load; one `button[role=radio]` per provider). `#startProviderSelect` remains the single source of truth; clicking a radio, or ArrowLeft/ArrowRight (wrapping) on the group, sets the select's `value` and dispatches a `change` event so `fillStartModels`, `fillStartEffort`, `loadResumable` and the autopilot form keep working. One function `syncProviderToggle()` sets every radio's `aria-checked` and roving `tabindex` (`0` on the checked one, `-1` elsewhere) from `startProviderSelect.value`; it runs after every rebuild and from the select's `change` listener.

- [ ] **Step 1: Restructure `index.html`** into one `.start-panel`: "Project folder" label; row `#cwdInput`, `#recentFoldersSelect`, `#browseBtn`; row `#startProviderToggle`, `#startProviderSelect`, `#startModelSelect`, `#startClaudeEffortSelect`, `#startEffortSelect`, `#startBtn`; then `<details id="startNameDetails"><summary>Session name</summary>` holding `#startNameInput` with its current `title`. Every existing id and the select's visually-hidden label kept. The recent-folders select stays a native select styled as a square icon button: change its placeholder option text from `…` to `🕘` in **both** `index.html` and `renderRecentFolders()` (`app.js:582`), which rebuilds it.

- [ ] **Step 2: Wire the picker in `app.js`**: after providers load (the existing block ~2095-2117, which already restores the selection through `providerCatalog.validate`), `kind = providerPickerKind(providers.length)`; `startProviderSelect.hidden = kind !== 'select'`; `#startProviderToggle.hidden = kind !== 'toggle'`, rebuilt from `providers`, then `syncProviderToggle()`. Row layout follows which effort selects `fillStartEffort` leaves visible, never provider names.

- [ ] **Step 3: Style** per the mockup `home-full-page.html` / `provider-picker.html`: panel card on `--panel`, segmented toggle, Start primary right-aligned (`margin-left: auto`), row wraps gracefully below ~560 px. Keep the `cwd-missing` animation.

- [ ] **Step 4: Run tests**

Run: `npm test`
Expected: PASS.

- [ ] **Step 5: Hand-verify and record**: with the real `/api/providers` (2-3 providers) the toggle shows and switching refills model/effort/thinking and the resume list; with a Playwright route on `/api/providers`, one page load per case, check 1 provider (hidden), 4 (toggle), 5 (dropdown), a generic provider with advertised efforts (effort select shown) and without (hidden), and that a selected non-default provider is still selected after a reload; arrow keys move the selection and Tab lands on the checked radio only; a Claude session starts with the chosen model/effort/thinking; Start with an empty folder still blinks; recent-folders select still fills the field; session name still reaches the created session.

- [ ] **Step 6: Commit**

```bash
git add public/index.html public/app.js public/style-launcher.css tests/README.md
git commit -m "feat: Start a session panel with provider toggle"
```

---

### Task 7: Running now cards

**Files:**
- Modify: `public/app.js` (`loadRunningNow`, ~1887-1912), `public/style-launcher.css`
- Hand-verify; record in `tests/README.md`.

**Interfaces:**
- Consumes: `runningDot`, `folderLabel` (Task 1).

- [ ] **Step 1: Implement**: keep the `ul > li > button` structure; the button gets class `running-card` and `title` = full `row.cwd`, and holds `span.running-dot.<runningDot(row.state)>`, bold title (unchanged title source), muted line `${folderLabel(row.cwd).name} · ${providerCatalog.label(row.provider)} · ${row.state}`, and "Rejoin →"; click unchanged. CSS per Spec §6 colours (`working` `--ok`, `starting` `--accent`, `idle` `--muted`, `error` `--error`).

- [ ] **Step 2: Run tests**

Run: `npm test`
Expected: PASS.

- [ ] **Step 3: Hand-verify and record**: start a session, go home via the title link while a turn runs: green dot; reload after the turn ends: muted dot (the card is a snapshot from `loadResumable`, it does not update live); hover shows the full path; Rejoin attaches.

- [ ] **Step 4: Commit**

```bash
git add public/app.js public/style-launcher.css tests/README.md
git commit -m "feat: Running now cards with state dots"
```

---

### Task 8: Docs sweep

**Files:**
- Modify: `CLAUDE.md` (home page paragraph and frontend module list: `stage-group.js`, `home-format.js`, hues on `:root`, `ownSessions`, provider toggle), `tests/README.md` (check the new section lists each new test file and what stays hand-verified)

- [ ] **Step 1: Update both files** (append/edit only the relevant paragraphs; existing content survives).
- [ ] **Step 2: Sweep** with `git grep -n "home-stage\|resume-info\|startProviderSelect\|--sa-stage-"` for stale references in code, CSS, tests and docs; fix any.
- [ ] **Step 3: Run** `npm test`; expected PASS.
- [ ] **Step 4: Commit**

```bash
git add CLAUDE.md tests/README.md
git commit -m "docs: home page redesign modules and coverage"
```
