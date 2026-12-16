# Commit-tests switch and "accept this result anyway" Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the user switch a running Superagent job's `commitTests` rule, and accept a result that was rejected only for test files without running the worker again.

**Architecture:** At rejection time the runner judges a test-file-rejected result again under `commitTests: true` and records the verdict plus fingerprints (`override` on `attempt-ended`). Two new events (`job-settings-changed`, `attempt-overridden`) are derived in `store.js`; one pure eligibility helper (`testOverrideOffer`) in `sequencer.js` is shared by reducer, supervisor and view. The supervisor checks the fingerprints and appends; the reducer applies the recorded payload. A new `saved-tests.js` lists saved tests for the worker card so they keep being restored after the switch.

**Tech Stack:** Node.js ESM, `node:test`, vanilla browser JS (no build step).

**Spec:** `docs/superpowers/specs/2026-12-15-commit-tests-override-design.md` (read it first; this plan argues from it).

## Global Constraints

- Branch `feature/commit-tests-override` cut from **`feature/superagent`** (local `main` has no Superagent code), in its own worktree. Copy the spec and this plan into it; they are untracked in the auto-pilot job's worktree and must not be committed there.
- Commits carry no `Co-Authored-By` trailer.
- `npm test` must stay green after every task. Tests may run local `git` in temp repos (the existing harnesses do, with `core.fsmonitor false`); provider CLIs and the SDK stay mocked (`scriptedWorker`, `sessionFactory` from `tests/superagent-helpers.mjs`).
- Error codes, exact: `ERR_BRANCH_HAS_TESTS` (409), `ERR_BRANCH_CHECK_FAILED` (409), `ERR_RESULT_CHANGED` (409), `ERR_INVALID_STATE` (409), `ERR_INVALID_REQUEST` (400), `ERR_FOLDER_CHANGED` (400, existing mapping).
- Messages, exact: `commitTests must be true or false`; `the worker published <status>; use Retry`.
- UI copy, exact: button `Allow test commits and accept this result`; its line `Turns Commit tests on for this job and accepts the worker's last result without running it again. Later steps still run.`; switch label `Commit tests`; badge `accepted by you`.
- Text reaches the DOM only through `textContent`.
- Never touch `src/session.js`. No outcome classification changes (`no-result`, `interrupted` stay as they are).

## Review Focus

1. **Replayed or stale `attempt-overridden`** (wrong attempt id, old or missing `forNeedsYouSeq`, rule still off) is ignored by the reducer. Task 3.
2. **Anything the recorded verdict read changed** (`result.json` bytes, a branch tip, a ledger output) refuses with `ERR_RESULT_CHANGED`. Task 5.
3. **Turning the rule off on a branch with a test commit, or a repo that cannot be read,** refuses. Task 4.
4. **Saved test path also committed on the branch** (including by the commit that broke the rule) is not restored over the committed file. Task 6.
5. **Overridden attempt already snapshotted as failed** is snapshotted again before cleanup. Task 5.

---

### Task 1: Hash in `readResult`, and branch helpers

**Files:**
- Modify: `src/superagent/results.js` (`readResult` ~228, `commitFiles` ~601, new exports beside `branchPathErrors` ~635)
- Test: `tests/superagent-results.test.mjs` (update the whole-object assertion near line 132)

**Interfaces:**
- Produces:
  - `readResult(dir)` returns `hash` (hex SHA-256 of the raw bytes) on `present` and on `unparseable` from bad JSON; `hash: null` for the `EISDIR` case; `missing` has no hash.
  - `export async function commitFiles(sha, { cwd, git })` (exported, unchanged).
  - `export async function branchHeads(job, { git }) -> { ok: true, heads: { [repoId]: string } } | { ok: false, repo, error }` - `git rev-parse --verify --quiet refs/heads/<currentBranch(job)>` per repo; any repo without a worktree or a readable tip fails.
  - `export async function branchTestCommit(job, { git }) -> { ok: true } | { ok: false, code: 'ERR_BRANCH_HAS_TESTS', repo, commit, file } | { ok: false, code: 'ERR_BRANCH_CHECK_FAILED', repo, error }` - scans `<baseSha>..refs/heads/<currentBranch(job)>` per repo with `commitFiles` + `isTestPath(file, job.testPaths)`, ignoring `job.commitTests`.
  - `export function isTestFileError(error) -> boolean` - `error.startsWith('commit includes test files: ')`; `prompts.js` `commitPathHint` switches to it.

- [ ] **Step 1: Write failing tests**: `readResult returns the sha256 of the bytes it read` (BOM file, `hash === sha256(bytes)`); `readResult gives hash null for a directory`; update the existing `readResult` deep-equal to include `hash`; `branchHeads reads each repo's tip` / `fails for a repo without a worktree`; `branchTestCommit finds a test commit` (`{ ok: false, code: 'ERR_BRANCH_HAS_TESTS', repo: 'primary', commit: <full sha>, file: 'tests/a.test.mjs' }`), `is ok on a clean branch`, `refuses a repo with no baseSha` (`ERR_BRANCH_CHECK_FAILED`).
- [ ] **Step 2: Run** `node --test tests/superagent-results.test.mjs` - FAIL.
- [ ] **Step 3: Implement.** Read a Buffer, hash it, decode UTF-8 (BOM strip unchanged).
- [ ] **Step 4: Run** the file, then `npm test` - PASS.
- [ ] **Step 5: Commit** `superagent: result hash, branch heads and branch test-commit scan`.

### Task 2: Runner records the relaxed verdict (`override`)

**Files:**
- Modify: `src/superagent/runner.js` (`judge` ~283, `processTurnEnd` ~443, `reconcile` ~761)
- Modify: `src/superagent/sequencer.js` (new export `overrideOutcomeAllowed`)
- Test: `tests/superagent-runner.test.mjs` (set a non-empty `testPaths` on the fixture job for these tests), `tests/superagent-sequencer.test.mjs`

**Interfaces:**
- Consumes: `readResult(...).hash`, `branchHeads`, `isTestFileError` (Task 1).
- Produces:
  - `export function overrideOutcomeAllowed(job, attempt, payload) -> boolean` (sequencer.js): `payload.outcome === 'done'`, or the attempt's phase has `test: true`, the pipeline has a `per-task` phase, and `payload.outcome === 'failed' && payload.reason === 'failed' && payload.findings?.length > 0`.
  - `attempt-ended` with `reason: 'invalid-result'` and a test-file `detail` carries `override: { payload, resultHash, heads } | { error }` per spec section 2 "What a rejection records"; absent otherwise. Recorded on the two existing invalid-result finishes only: `processTurnEnd` (`finish(live, verdict.invalid)` after a nudge) and `reconcile` (`verdict.invalid`).

- [ ] **Step 1: Write failing tests** (sequencer): `overrideOutcomeAllowed` truth table - done true; tester failed with findings + per-task phase true; same without a per-task phase false; tester failed without findings false; implementer failed false; question false; blocked false.
- [ ] **Step 2: Write failing tests** (runner, scripted worker on a `commitTests: false` job with `testPaths: ['**/tests/**']` whose branch has a `tests/a.test.mjs` commit and whose `result.json` is otherwise valid):
  - `a test-file rejection records the relaxed verdict`: after nudge + second turn end, the `attempt-ended` has `reason 'invalid-result'`, `override.payload.outcome === 'done'`, `override.resultHash === sha256(file)`, `override.heads.primary === <branch tip>`.
  - `a rejection that also fails another check records override.error` (e.g. missing required output) - `override.error` is that error, no payload.
  - `a blocked result records override.error 'the worker published blocked; use Retry'`.
  - `another rejection reason records no override`.
  - `reconcile records the override for a test-file rejection on disk`.
  - `the nudged first rejection records nothing` (no `attempt-ended` yet).
- [ ] **Step 3: Run** both files - FAIL.
- [ ] **Step 4: Implement** one helper `relaxedOverride(attempt, job, context, read)` in `runner.js` that validates `read.value` (the already-parsed object; never re-reads the file) against `{ ...job, commitTests: true }`, builds the payload the way `judge` does, applies `overrideOutcomeAllowed`, then calls `branchHeads`; call it from both finish sites when `isTestFileError(verdict.invalid.detail)`. `judge` returns `read` (with `hash`) as it does now.
- [ ] **Step 5: Run** both files, then `npm test` - PASS.
- [ ] **Step 6: Commit** `superagent runner: record the relaxed verdict of a test-file rejection`.

### Task 3: Events, reducer and the eligibility helper

**Files:**
- Modify: `src/superagent/store.js` (`EVENT_TYPES` ~28, `attempt-started` defaults ~238, `attempt-ended` ~299, new cases)
- Modify: `src/superagent/sequencer.js` (new export beside `attemptsFor`)
- Test: `tests/superagent-store.test.mjs`, `tests/superagent-sequencer.test.mjs`

**Interfaces:**
- Consumes: `override` on `attempt-ended` (Task 2).
- Produces:
  - `EVENT_TYPES` gains `'job-settings-changed'`, `'attempt-overridden'`.
  - Attempt fields `override` (default null) and `overridden` (default false).
  - `export function testOverrideOffer(job) -> { attemptId, error } | null` (sequencer.js), per spec "Eligibility".
  - `export function testOverrideRefusal(job) -> string | null` (sequencer.js): the stuck scope's last attempt's `override.error`, else null.

- [ ] **Step 1: Write failing tests** (store; assert the named fields, not whole-job equality, since ignored events still advance `lastSeq`):
  - `job-settings-changed sets commitTests` (true, false; a non-boolean leaves it).
  - `attempt-overridden applies the recorded payload`: stuck log (last implementer attempt `invalid-result` with `override.payload` done), then `job-settings-changed true`, then `attempt-overridden { attemptId, forNeedsYouSeq }` -> attempt `outcome 'done'`, `overridden true`, `commits`/`outputs` from the payload, `tokens` and `endedAt` unchanged, `state 'running'`, the scope's earlier failed attempt `retried true`, another task's failed attempt untouched.
  - `attempt-overridden on an author phase advances phaseIndex`.
  - `attempt-overridden is ignored when` each of: wrong `attemptId`; stale `forNeedsYouSeq`; missing `forNeedsYouSeq`; `commitTests` still false; attempt has `override.error` only; job not stuck. Assert attempt outcome, `overridden`, `state` unchanged.
- [ ] **Step 2: Write failing tests** (sequencer): `testOverrideOffer` offers the scope's last test-file rejection with a payload; null when the last attempt has only `override.error`, has no `override` (old log), is not the scope's last, on a legacy job, on a merge-stuck why; for a round-scoped phase (e.g. the test phase) an attempt of an earlier feedback round is not offered. `testOverrideRefusal` returns the error text.
- [ ] **Step 3: Run** both files - FAIL.
- [ ] **Step 4: Implement.** Extract the body of `case 'attempt-ended'` into one helper used by both cases. The `attempt-overridden` guard calls `testOverrideOffer(job)` on the job derived so far.
- [ ] **Step 5: Run** both files, then `npm test` - PASS.
- [ ] **Step 6: Commit** `superagent store: job-settings-changed and attempt-overridden events`.

### Task 4: `setCommitTests`, its route and the switch

**Files:**
- Modify: `src/superagent/index.js` (beside `renameJob` ~1776; add to the returned supervisor object)
- Modify: `src/routes/superagent.js` (error table ~30-42, `actions` ~418, validation in the loop ~429)
- Modify: `src/superagent/view-model.js` (`jobDetail`)
- Modify: `public/superagent-job-pane.js` (header ~248), `public/superagent-view.js` (pass the callback, post)
- Test: `tests/superagent.test.mjs`, `tests/superagent-routes.test.mjs`, `tests/superagent-view-model.test.mjs`

**Interfaces:**
- Consumes: `branchTestCommit` (Task 1); `job-settings-changed` reducer (Task 3).
- Produces:
  - `supervisor.setCommitTests(jobId, value) -> Promise<job>`: type check; same value returns the job; state (`provisioning`, `done`, `stopped`, `failed` -> 409 `ERR_INVALID_STATE`) and legacy (400 `ERR_INVALID_REQUEST`) checks; for `false`, `branchTestCommit` and refuse with its code, message naming repo, commit (7 chars) and file, or repo and error; append `{ type: 'job-settings-changed', commitTests: value }` via `appendConfirmed`.
  - `POST /api/superagent/jobs/:id/settings`, body keys exactly `['commitTests']` and a boolean, else 400 `ERR_INVALID_REQUEST` `commitTests must be true or false`; -> `jobSummary`.
  - `jobDetail` gains `commitTests: boolean`, `commitTestsEditable: boolean`.
  - `createJobPane({ ..., onSetCommitTests(jobId, value) -> Promise })`; header `label.sa-check > input[type=checkbox] + span 'Commit tests'`, disabled when `!commitTestsEditable`.

- [ ] **Step 1: Write failing tests** (`superagent.test.mjs`, its default harness is fine here): `setCommitTests turns the rule on`; `same value appends nothing`; `refuses done/stopped/failed` (409) and `a legacy job` (400); `off refuses a branch with a test commit` (`ERR_BRANCH_HAS_TESTS`); `off refuses a repo it cannot check` (`ERR_BRANCH_CHECK_FAILED`).
- [ ] **Step 2: Write failing tests**: routes (`{ commitTests: 'yes' }` and `{ commitTests: true, extra: 1 }` -> 400 with the exact message; `ERR_BRANCH_HAS_TESTS`/`ERR_BRANCH_CHECK_FAILED` -> 409); view-model (`commitTests`/`commitTestsEditable` for a running ledger job, a legacy job, a done job).
- [ ] **Step 3: Run** the three files - FAIL.
- [ ] **Step 4: Implement** method on `withJob`, route, mapping, `jobDetail` fields, checkbox (posts on change; on failure reverts and shows the pane's error line).
- [ ] **Step 5: Run** the three files, then `npm test` - PASS.
- [ ] **Step 6: Hand-verify** with `npm start`: toggle on a running ledger job; turning it off on a branch with a test commit shows the error and reverts.
- [ ] **Step 7: Commit** `superagent: Commit tests switch on running jobs`.

### Task 5: `acceptRejectedResult`, accounting and the stuck-box button

**Files:**
- Modify: `src/superagent/index.js` (beside `retryJob` ~1730), `src/routes/superagent.js` (route beside hand-over), `src/superagent/view-model.js` (`needsYouView` ~309, attempt view), `src/superagent/accounting.js` (new `invalidateSnapshot`)
- Modify: `public/superagent-view.js` (stuck box ~1717-1745), `public/superagent-job-pane.js` (attempt card badge)
- Test: `tests/superagent-pipeline.test.mjs` (milestone-2 harness: has implement + task review + test; advance its clock past back-off), `tests/superagent-inplace.test.mjs`, `tests/superagent-routes.test.mjs`, `tests/superagent-view-model.test.mjs`, `tests/superagent-accounting.test.mjs`

**Interfaces:**
- Consumes: `testOverrideOffer`, `testOverrideRefusal` (Task 3); `readResult`, `branchHeads` (Task 1); `inPlaceGate(job)` (existing, `index.js:256`).
- Produces:
  - `supervisor.acceptRejectedResult(jobId, { needsYouSeq, attemptId }) -> Promise<job>`, spec section 2 "Supervisor" steps 1-6 in order.
  - `POST /api/superagent/jobs/:id/attempts/:attemptId/accept-result`, body `{ needsYouSeq }` (non-integer -> 400 `ERR_INVALID_REQUEST`), -> `jobSummary`; `ERR_RESULT_CHANGED` -> 409.
  - `accounting.invalidateSnapshot(jobId, attemptId) -> Promise<void>`: deletes the attempt from `snapshotted`, drops its `progress` entries and persists through `publish`.
  - `needsYouView(job)` gains `testOverride` and `testOverrideRefused`; attempt views carry `overridden: boolean`.

- [ ] **Step 1: Write failing tests** (`superagent-pipeline.test.mjs`: scripted implementer commits `tests/a.test.mjs` on a `commitTests: false` job and keeps publishing a done result until the task goes stuck):
  - `accept-result continues the job`: `job-settings-changed true` then `attempt-overridden` appended, job running, next launch is the task reviewer.
  - `accept-result refuses a changed result.json`, `a moved branch`, `a changed ledger output` -> `ERR_RESULT_CHANGED`, nothing appended, `commitTests` unchanged.
  - `accept-result refuses a stale or missing needsYouSeq` (`ERR_INVALID_STATE` / `ERR_INVALID_REQUEST`) and `a wrong attemptId` (`ERR_INVALID_STATE`).
  - `accept-result on a tester failure routes a fix task` (tester commits a test file and publishes `failed` with findings) -> `test-routed` follows.
  - `no offer for a blocked result`: `needsYou.testOverride === null`, `testOverrideRefused` is `the worker published blocked; use Retry`.
- [ ] **Step 2: Write failing test** (`superagent-inplace.test.mjs`): `accept-result refuses a changed in-place folder` (switch the folder's branch) -> `ERR_FOLDER_CHANGED`.
- [ ] **Step 3: Write failing tests**: routes (validation, 409 mapping); view-model (`testOverride`, `testOverrideRefused`, `overridden`); accounting (`invalidateSnapshot makes an attempt snapshot again`: snapshot as failed, invalidate, flip to done, enqueue -> a second snapshot runs and `snapshotsSettled` waits for it; usage entries untouched).
- [ ] **Step 4: Run** the five files - FAIL.
- [ ] **Step 5: Implement** the method on `withJob`, the route, mapping, view-model fields, `invalidateSnapshot`, the button with its line (error to the box's error line), the refusal line, the `accepted by you` badge.
- [ ] **Step 6: Run** the five files, then `npm test` - PASS.
- [ ] **Step 7: Hand-verify** with a seeded temp `COCKPIT_HOME` (as `tests/superagent-view-fixture.manual.mjs` does): stuck job shows the button beside Retry; clicking moves the job on; the attempt card shows `accepted by you`.
- [ ] **Step 8: Commit** `superagent: accept a result rejected only for test files`.

### Task 6: `savedTests` on the card and the prompts

**Files:**
- Create: `src/superagent/saved-tests.js`
- Modify: `src/superagent/runner.js` (`launch`, the `buildWorkerPrompt` call ~679), `src/superagent/prompts.js` (`buildWorkerPrompt` ~278, card body ~314)
- Modify: `prompts/superagent/contract.md:30`, `task-reviewer.md:7`, `fix-reviewer.md:7`, `tester.md:5-6`, `verifier-tester.md:5-6`; check `implementer.md:8` and `fixer.md:8` (their save steps stay on `commitTests`; add "never stage a restored file")
- Test: `tests/superagent-saved-tests.test.mjs` (new, real temp repos), `tests/superagent-prompts.test.mjs` (update the restore-wording assertions near lines 362 and 369)

**Interfaces:**
- Produces:
  - `export async function savedTests(job, { git }) -> { list: Array<{ repo: string, path: string, from: string }> } | { error: string }` per spec "Saved tests".
  - `buildWorkerPrompt({ ..., savedTests })` (new optional param, the result above): card gets `savedTests: list` when non-empty, or `savedTests: null` + `savedTestsError` on error; nothing when empty.

- [ ] **Step 1: Write failing tests** (`superagent-saved-tests.test.mjs`): `lists every saved file, later task winning` (tasks A and B both saved `tests/x.test.mjs` -> one entry from B's folder); `leaves out a path a branch commit touched` (including the commit that broke the rule and a commit later reverted); `returns error when git fails` (bad `baseSha`); `empty without saved tests`.
- [ ] **Step 2: Write failing tests** (prompts): card has `savedTests` with `commitTests: true`; `savedTests: null` + `savedTestsError`; no key when empty; each listed prompt's restore/copy sentence names `savedTests`, each commit rule still names `commitTests`.
- [ ] **Step 3: Run** both files - FAIL.
- [ ] **Step 4: Implement** the module, the runner call (compute before `buildWorkerPrompt`), the card fields and the prompt edits.
- [ ] **Step 5: Run** both files, then `npm test` - PASS.
- [ ] **Step 6: Commit** `superagent prompts: saved tests keep running after the rule changes`.

### Task 7: Docs and the full sweep

**Files:**
- Modify: `CLAUDE.md` (Superagent paragraph: switch, override, events, routes, error codes, `savedTests`, `saved-tests.js`), `tests/README.md` (append "Commit-tests switch and override (2026-12-15)": unit-tested vs hand-verified), `backlog.md` (append the two pre-existing issues from the spec)

- [ ] **Step 1: Write the doc changes**, appending, never rewriting existing sections.
- [ ] **Step 2: Sweep**: `grep -rn "'attempt-ended'" src` and check each consumer (`retrospective.js`, `transcripts.js`, `accounting.js`, `history.js`, `view-model.js`) handles an overridden attempt; add a test in `tests/superagent-retrospective.test.mjs` if the retrospective reads attempt outcomes from raw events. `grep -rn "commitTests" src public prompts` and check each hit against the new rules.
- [ ] **Step 3: Run** `npm test` - PASS.
- [ ] **Step 4: Commit** `docs: commit-tests switch and test-file override`.
