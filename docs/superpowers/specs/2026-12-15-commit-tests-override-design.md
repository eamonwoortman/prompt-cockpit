# Commit-tests switch and "accept this result anyway" - design

Date: 2026-12-15. Status: revised after a builder check and two Codex reviews, awaiting the user's approval.

## Intent

A Superagent job created with `commitTests: false` rejects a worker result when the job branch carries a commit touching a test path (`results.js` `forbiddenPathErrors`, applied by `commitPathErrors` and `branchPathErrors` from `validateResult`; merge workers use their own validator and are not affected). `branchPathErrors` checks every commit in `<baseSha>..<branch>`, so one offending commit makes every later attempt fail the same way until a worker rewrites it (the invalid-result nudge tells it to, `prompts.js` `commitPathHint`) - which a worker often does not manage, and cannot when the commit is not its own. In job `b5c157f9` the user's feedback "You are allowed to push the tests files" did not change the rule (seq 179-188), and the job was rescued by hand-editing `events.jsonl` (`events.jsonl.bak-commitTests` sits beside its log).

The user wants:

1. **Change the rule on a running job**: switch `commitTests` after creation.
2. **Get past a rejection caused only by the rule**: when a job is stuck because a result was rejected for test files, re-check that result under the changed rule without another worker run, and let the job carry on.

## Goals

- A per-job "Commit tests" switch, changeable after creation, recorded as an event.
- On a job stuck on a test-file rejection, one action that turns the switch on and applies the verdict the full validator gave the rejected `result.json` under the relaxed rule at rejection time, only when nothing it read has changed since.
- Neither action launches a worker or calls the router.

## Non-goals

- Editing `testPaths` on a running job (the `tests/README.md` false positive). Can come later.
- Committing ledger-saved tests when the switch turns on (they keep being restored for checks instead, see "Saved tests").
- Overriding any other rejection (superagent files, missing outputs, evidence, headings, merge results).
- Live attempts (they never end `invalid-result`; an invalid live result goes back into the chat).
- Legacy jobs (no `artifactRoot`; they commit artifacts and already default `commitTests` to true).
- Changing the router's behaviour on test-file rejections (it still retries before the job goes stuck).

**Pre-existing, out of scope** (found by the Codex review; this change neither adds nor fixes them; add to `backlog.md`):
- The `.superpowers/` commit check is a case-sensitive prefix match (`results.js` `forbiddenPathErrors`); on a case-insensitive filesystem a differently cased path can pass.
- Restoring a repo after putting saved tests back (contract Outputs section) can discard an in-place user's own uncommitted edit to the same path.

## Anti-goals

- The override must never accept a result that fails any other check, or one that changed after it was rejected. The recorded verdict comes from the whole validator; only the setting differs, and the fingerprint check refuses when anything it read has changed.
- This change adds no way around the `.superpowers/` rule.

## Approaches considered

1. **Switch + re-judge the stuck result (chosen by the user).** No extra worker run; later phases still run.
2. **Switch + Retry.** Simpler, but every override costs a worker run. Rejected: does not meet "accept without another run".
3. **One-off skip that keeps the rule on.** Rejected: `branchPathErrors` checks the whole branch, so the next attempt fails on the same commit.

## Design

### 1. The switch

**Event.** `job-settings-changed { commitTests: boolean }`. `deriveJob` (`store.js`) sets `job.commitTests` when the field is a boolean. Register the event type in `store.js`'s known-events list. Shaped so later settings (e.g. `testPaths`) can join the same event.

**Supervisor.** `setCommitTests(jobId, value)` on the job's `withJob` chain, modelled on `renameJob` (`index.js`):
- `value` must be a boolean, else `ERR_INVALID_REQUEST` (400) `commitTests must be true or false`.
- The route body must be exactly `{ commitTests }` (any other key is 400 `ERR_INVALID_REQUEST`).
- Same value as now: returns early, appends nothing (before any git work).
- Refused with `ERR_INVALID_STATE` (409) when the job is `provisioning`, `done`, `stopped` or `failed`, and with `ERR_INVALID_REQUEST` (400) for a legacy job (`artifactRoot !== 'ledger'`).
- Turning it **off** scans each repo's `<baseSha>..refs/heads/<currentBranch(job)>` with `commitFiles`/`isTestPath` from `results.js` and is refused with `ERR_BRANCH_HAS_TESTS` (409) naming the first commit and file when one touches a test path, and with `ERR_BRANCH_CHECK_FAILED` (409) when any repo cannot be checked (no worktree or base, `rev-list` or file listing failed). Otherwise every later result in every scope would fail, including read-only reviewers who cannot rewrite commits.
- Appends via `appendConfirmed(..., (j) => j.commitTests === value)`.

**Route.** `POST /api/superagent/jobs/:id/settings`, body exactly `{ commitTests }`, behind the same gate as rename; returns `jobSummary` like the other job actions. Map `ERR_BRANCH_HAS_TESTS` and `ERR_BRANCH_CHECK_FAILED` to 409 in the route's error table (`routes/superagent.js`), or they come out as 500.

**Effect.** The validator reads `job.commitTests` at judge time, so every result judged after the append follows the new value, including the result of an attempt already running. The running worker's card is not updated and it gets no message: turning the rule on only permits more; turning it off (only on a clean branch) may get that worker's result rejected, and the existing invalid-result nudge explains why. Cards built after the change carry the new `commitTests`.

**Saved tests (user's decision: keep running them, never commit them).** Today the restore-before-checking steps are gated on `commitTests: false` (`prompts/superagent/tester.md:5`, `task-reviewer.md:7`, `verifier-tester.md`, `fix-reviewer.md`, the contract's Outputs section), so after a flip to `true` tests saved by earlier tasks would silently stop being run. Instead:
- A new module `src/superagent/saved-tests.js` computes `savedTests(job, { git }) -> { list: [{ repo, path, from }] } | { error }`: every file under each `tasks/<task>-tests/<repoId>/` folder of the job's ledger artifact root, later tasks (in `job.tasks` order) winning for the same path, **leaving out any path that a commit in `<baseSha>..refs/heads/<branch>` touched** (`git log --name-only --format= <baseSha>..<branch>` per repo, so a commit later reverted still counts). While the rule was on, a committed test on the branch is either the commit that broke the rule or one made after the switch; either way the committed version is the newer one and wins.
- The runner computes it at launch (it has `git`) and passes it into `buildWorkerPrompt`, which puts `savedTests` on the card (absent when the list is empty), or `savedTests: null` plus `savedTestsError` when git failed; the prompts then say to report the error and restore nothing.
- In `prompts/superagent/` and `contract.md`, the steps that put saved tests back before running `verify`/checks, and that copy `## Tests that need updating` into a report, key on `savedTests` (restore exactly the listed files, put the repo back by explicit path afterwards, and never stage a restored file). The steps that **save** new tests to the ledger and the rules about what may be *committed* stay keyed on `commitTests`. The builder greps every prompt for `commitTests` and sorts each mention into one of the two.
- Saved tests are never committed by the engine or by this change.

**View.** `jobDetail` gains `commitTests` (boolean) and `commitTestsEditable` (false for legacy, provisioning, done, stopped, failed). The job pane header shows a "Commit tests" checkbox (the `sa-check` style of the New job dialog) that posts on change and shows a failure in the pane's error line, reverting the box. No confirm dialog.

### 2. Re-check the rejected result

The verdict is computed **when the result is rejected**, not later, so the override never reads the worker's files a second time and the button only appears when it will work.

**What a rejection records.** When the runner ends an attempt `invalid-result` and the first error starts with `commit includes test files: `, it judges the same parsed `result.json` again against `{ ...job, commitTests: true }` (same context, same `git`). `attempt-ended` then also carries `override`:
- `{ payload, resultHash, heads }` when that relaxed judgement is valid and its outcome is allowed (below): `payload` is exactly what `attempt-ended` would have carried for the valid result (summary, artifacts, commits, outputs with their SHA-256s, verdict, findings, outcome, reason, signature, ...); `resultHash` is the SHA-256 of the `result.json` bytes judged; `heads` is `{ <repoId>: <sha> }` read with `git rev-parse` right **after** the judgement, every repo required to have a real SHA.
- `{ error }` (the relaxed judgement's first error, or `the worker published <status>; use Retry`) otherwise, so the view can say why there is no button.
- absent for any other rejection, or when the heads could not all be read.
Only the invalid-result paths that exist today record it (`processTurnEnd`'s finish after a nudge, and `reconcile` when it ends an attempt with `invalid`); no outcome changes classification. Old logs lack it.

**Allowed outcomes** (`overrideOutcomeAllowed(job, attempt, payload)`): `done`; or, in the `test: true` phase of a workflow that has a `per-task` phase, `failed` with reason `failed` and non-empty `findings`, which `routeTestFailure` turns into a fix task before `routeOrApply` is reached. Everything else (`blocked`, a question, any other `failed`) is not offered: `routeOrApply` keys router decisions on the attempt id and would reuse the decision made for the original invalid result. With `attemptsPerPhase: 1` an accepted tester failure goes stuck on the cap again, exactly as a first tester failure would without the override.

**Eligibility.** One pure helper, `testOverrideOffer(job)` (in `sequencer.js`, next to `attemptsFor`), used by the view, the supervisor and the reducer. The offer exists when all hold:
- Ledger job; `job.state === 'needs-you'`, `job.reason === 'stuck'`, `job.detail.why` not in `MERGE_STUCK_WHYS`.
- The last attempt of `attemptsFor(job, detail.phase, detail.task)` (the engine's own scope) has `outcome: 'failed'`, `reason: 'invalid-result'`, and `override.payload`.
It returns `{ attemptId, error }` (`error` = that attempt's `detail`) or `null`. When the last attempt has `override.error` instead, `needsYouView` carries `testOverrideRefused: <error>` for the view.

**Supervisor.** `acceptRejectedResult(jobId, { needsYouSeq, attemptId })` on the job's chain:
1. `requireSeen(job, needsYouSeq, { required: true })`; the offer must exist and name `attemptId`, else 409 `ERR_INVALID_STATE`.
2. Run the in-place gate (`index.js` `inPlaceGate(job)`); a changed folder refuses with `ERR_FOLDER_CHANGED` and its text (400, the route's existing mapping).
3. Fingerprint check, refusing with 409 `ERR_RESULT_CHANGED` and what changed when: the `result.json` bytes no longer hash to `resultHash`; any repo's branch tip is unreadable or differs from `heads`; any required output in `payload.outputs` is missing or no longer hashes to its recorded SHA-256. These are everything the recorded verdict read: git state is pinned by the tips, ledger files by their hashes.
4. If `job.commitTests` is false, append `job-settings-changed { commitTests: true }`.
5. Append `attempt-overridden { attemptId, forNeedsYouSeq }`. The event carries no payload; the reducer applies the recorded `override.payload`.
6. `accounting.invalidateSnapshot(jobId, attemptId)` then `accounting.enqueue([job])` (see Accounting).
Neither step launches a worker or calls the router.

**Store.** Register `job-settings-changed` and `attempt-overridden`. The reducer applies `attempt-overridden` only when `testOverrideOffer(job)` (on the job as derived so far) names `ev.attemptId`, `job.commitTests === true`, and `ev.forNeedsYouSeq` is an integer equal to `job.needsYouSeq`; otherwise it is ignored like other stale events. It applies `override.payload` through the same attempt fields and phase-advance logic as `attempt-ended` (one shared helper), keeps the attempt's `tokens` and `endedAt`, sets `a.overridden = true`, marks every **other** failed attempt in the same `attemptsFor` scope `retried` (as `job-retried` does, so the cap, repeated-error and back-off start fresh), and sets the job `running`.

**Accounting.** `accounting.js` snapshots an attempt's artifacts once, deduped per attempt (the in-memory `snapshotted` set and the persisted per-key `progress` entries in `usage.json`). An overridden attempt becomes the latest writer of its outputs (`view-model.js` `artifactWriters`) after it may already have been processed as failed. `accounting.invalidateSnapshot(jobId, attemptId)` removes that attempt from `snapshotted` and drops its `progress` entries (persisted through the same `publish` gate), so the next `enqueue` snapshots it again and `snapshotsSettled` waits for it. Usage and transcript keys are untouched.

**Route.** `POST /api/superagent/jobs/:id/attempts/:attemptId/accept-result`, body `{ needsYouSeq }` (required integer), returns `jobSummary`. Map `ERR_RESULT_CHANGED` to 409.

**View.**
- `needsYouView` gains `testOverride: testOverrideOffer(job)` and `testOverrideRefused` (text or null); the stuck box shows the refusal as a muted line when there is no button.
- The stuck box adds, beside Retry, a button "Allow test commits and accept this result" with one line under it: "Turns Commit tests on for this job and accepts the worker's last result without running it again. Later steps still run." Its error goes to the box's error line.
- The attempt card shows an "accepted by you" badge for `overridden` attempts.
- The bell entry clears by itself because the job leaves `needs-you`.
- The Recent list (`history.js`) pre-fills the job's current `commitTests` *(author's call: the value the user ended up wanting)*.

### Docs and tests

- `CLAUDE.md` Superagent paragraph, `tests/README.md` and `backlog.md` (the two pre-existing issues above).
- Tests are listed per task in the plan (`docs/superpowers/plans/2026-12-15-commit-tests-override.md`). View wiring is hand-verified, as with the rest of the tab.

## Left to the builder

- The exact factoring of the shared `attempt-ended`/`attempt-overridden` reducer helper.
- Exact placement of the switch in the job pane header.
- Wording of the prompt changes, within the rules above.
