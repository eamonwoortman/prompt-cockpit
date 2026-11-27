# Superagent: job modes and the New job modal - Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Jobs run in one of three modes: **Automatic** (today), **Semi-Automatic** (the workflow's creative phases become live chats) and **Guided** (Semi-Automatic plus a checkpoint after every stage). The New job form moves into a modal with an "Inline icon cards" mode picker.

**Architecture:** Approach 1 of the spec: the mode is a job-level rule.
- The pure engine (`modes.js`, `store.js`, `sequencer.js`, `results.js`, `prompts.js`) reads it.
- A live attempt is a normal attempt flagged `live`. The runner exempts it from nudge, stall, deny and the concurrency limit.
- Guided checkpoints are recorded by `deriveJob` at the same event that advances `phaseIndex`, and the sequencer gates on them. A checkpoint feedback round is a scope key, like a Give feedback round.
- The server gives a live attempt's session an explicit allowlist (`sessionPolicy`) instead of the watch-only refusal, and pushes it on every socket attach.

**Tech Stack:** Node.js ESM, `node:test`, vanilla JS frontend, no build step.

**Spec:** `docs/superpowers/specs/2026-11-27-superagent-job-modes-design.md`

**Reviews folded in:** Codex plan review 2026-11-27 (`.superpowers/sdd/job-modes/codex-plan-review.md`, 18 findings, all addressed below).

## Global Constraints

- **Modes.** `'automatic' | 'semi-automatic' | 'guided'`. A missing or unknown recorded mode runs as Automatic; its badge shows the recorded text.
- **Phase marker** `"live"`. `"creative"` is allowed on `author` and `brainstorm` phases. `"on-request"` is allowed on `author` phases only.
- **Built-in markers.** `feature.json` `brainstorm` and `troubleshooting.json` `investigate`, both `"creative"`.
- **Names.** The worker-facing card and the `attempt-started` event use `live: true`. Internally (derived attempt, launch action, runner, view) the flag is `liveChat`, because the attempt view already has a `live` field meaning "session in flight" (`view-model.js:411`). The plan uses `liveChat` everywhere except the card and the event field.
- **Live attempt rules.**
  - It never fails for idling or stalling, and it never gets a nudge.
  - An invalid result goes back into the chat and does not count as a failure.
  - It must not publish `blocked` with a `question`.
  - When the chat is gone (removal or reconcile), only a valid result finishes it. Anything else is `interrupted`.
- **Live failures.** A creative live attempt that ends `blocked`/`failed` goes to `stuck` with `why: 'live-ended'`: no router, no automatic retry. A promoted on-request attempt is judged like any attempt in its phase.
- **Live launches.** A `"creative"` phase in Semi-Automatic or Guided launches live for every purpose. A promoted on-request attempt's recovery or Retry launches unattended.
- **Limits.**
  - Live and on-request launches in Semi-Automatic and Guided get no `maxTurns`.
  - Creative live launches skip the concurrency limit.
  - `budgetCheck` still runs for every launch.
- **Text limits.** The checkpoint feedback `text` is 1-4000 characters after trim (`ANSWER_MAX_CHARS`). The `live-request.json` `reason` and the result's `unchanged` are each 1-1000 characters.
- **Bell keys.** Your turn uses `superagent:<jobId>:live:<attemptId>`. A checkpoint uses `superagent:<jobId>:<needsYouSeq>`.
- **Live session allowlist.**
  - Allowed: the ws frames `input`, `queue-remove`, `queue-reorder` and `queue-send-now`, and the HTTP action `approval-decision`.
  - Refused as today: everything else, including `interrupt`, `rewind`, `force-idle`, `delegate` and `DELETE`.
- **Repo rules.** Do not add a Co-Authored-By trailer to commits. Do not commit `package-lock.json`. `npm test` stays offline and spawns no CLI. The superagent tests never read the real `~/.prompt-cockpit`.

## Review Focus

1. **Restart mid-chat.** A creative live attempt with no result reconciles to `interrupted`. It relaunches live with `previousAttemptId` and a transcript path or `null`, and a new Your turn key appears. Covered by Task 3 `an interrupted creative live attempt relaunches live as a recovery` and Task 6 `a live recovery card names the previous transcript`.
2. **Retried response appends.** A checkpoint response whose append landed and was then retried must not advance twice or add a second task. Covered by Task 2 `a replayed checkpoint response is ignored` and Task 6 `a checkpoint answer that lands before its append rejects is confirmed, not repeated`.
3. **Both files present.** If `result.json` exists (even unparseable) and `live-request.json` also exists, the attempt does not go live. Covered by Task 5 `result.json beats live-request.json`.
4. **Tab opened before promotion, and socket reconnects.** Capability arrives on every attach. A refused `delegate` does not flip a live tab to watch-only. Covered by Task 7 `the same socket follows the policy across promotion and end` and `attach sends the current capability`.
5. **Guided job plus a Give feedback round.** The task-writing checkpoint inside a round is Continue-only, and implement then runs the round's tasks. Covered by Task 2 `a task-writing checkpoint inside a feedback round takes no feedback` and Task 10 `guided feedback round: subplan checkpoint is continue-only, then implement`.

---

### Task 1: Modes, the workflow marker, the listing and `createJob`'s mode check

**Files:**
- Create: `src/superagent/modes.js`
- Modify:
  - `src/superagent/config.js`: the per-phase loop in the pipeline validator, ~262-300.
  - `workflows/feature.json` and `workflows/troubleshooting.json`.
  - `src/superagent/index.js`: `listWorkflows` ~884 and `createJob` ~1094-1100.
  - `src/routes/superagent.js`: `validateCreate` ~60 and the create route ~281-300.
- Test: `tests/superagent-modes.test.mjs` (new), `tests/superagent-workflows.test.mjs`, `tests/superagent-routes.test.mjs`, `tests/superagent.test.mjs`

**Interfaces:**
- Produces (`src/superagent/modes.js`, pure):
  - `MODES` is `['automatic', 'semi-automatic', 'guided']`, frozen.
  - `jobMode(job)` returns `job.mode` when it is in `MODES`, otherwise `'automatic'`.
  - `workflowModes(phases)` returns all three modes when any phase has `live === 'creative'`, otherwise `['automatic', 'guided']`.
  - `liveKind(job, phase)` returns `phase.live ?? null` when `jobMode(job) !== 'automatic'`, otherwise `null`.
  - `stageAt(pipeline, index)` returns `{ phases: number[], kind: 'author' | 'per-task' | 'other' }`:
    - An `author` or `brainstorm` phase, together with the `review` directly after it when that review's `target` is one of its outputs, has `kind: 'author'`. A standalone author or brainstorm is also `kind: 'author'`, with one phase.
    - A `per-task` phase is `kind: 'per-task'`.
    - A review that is not directly after its author, a `human` phase, and anything else is a one-phase `'other'`.
  - `checkpointAfter(job, index, { liveCompleted = false } = {})` returns `null | { feedback: boolean }`. It returns `null` when any of these holds:
    - the mode is not Guided;
    - `index` is not the last phase of its stage;
    - the phase is `test: true` or `human`;
    - the stage is a single phase and `liveCompleted` is true (the completing attempt was live, creative or promoted).

    Otherwise `feedback` is `true` for `'author'`/`'per-task'` stages, `false` for `'other'`, and `false` when `job.feedbackRound > 0` and the stage holds the phase whose `outputs` include `'tasks'`.
- `listWorkflows(primary)`: every entry gains `modes: string[]`. A valid entry gets `workflowModes(doc.phases)`; an invalid one gets `[]`.
- `createJob({ mode })` refuses:
  - a mode not in `MODES`, with `ERR_INVALID_REQUEST` `superagent: mode must be automatic, semi-automatic or guided`;
  - a mode the workflow cannot run (not in `workflowModes(pipeline)`), with `ERR_MODE_UNSUPPORTED` `superagent: workflow "<id or fixture>" cannot run <mode>`.

  Both checks replace the `'manual'` line (`index.js:1099`) and run before `reserve`/`admitJob`.

- [ ] **Step 1: Write the failing tests**
  - `tests/superagent-modes.test.mjs`:
    - `jobMode falls back to automatic`: `{}` and `{ mode: 'manual' }` give `'automatic'`.
    - `workflowModes lists semi-automatic only with a creative phase`: use `workflows/feature.json`, then the same phases with `live` stripped.
    - `liveKind is null in automatic`.
    - `stageAt`, using feature phases:
      - index 1 gives `{ phases: [1, 2], kind: 'author' }`;
      - index 0 gives `{ phases: [0], kind: 'author' }`;
      - index 5 gives `{ phases: [5], kind: 'per-task' }`;
      - a review that is not directly after its author gives `'other'`.
    - `checkpointAfter for feature in guided`:
      - index 0 with `liveCompleted: true` gives `null`;
      - index 0 with `liveCompleted: false` gives `{ feedback: true }`;
      - index 1 gives `null`;
      - indexes 2, 4 and 5 give `{ feedback: true }`;
      - indexes 6 and 7 give `null`;
      - with `feedbackRound: 1`, index 4 gives `{ feedback: false }`;
      - in `'automatic'`, every index gives `null`.
    - `a standalone on-request author checkpoints unless it was promoted`: `liveCompleted: true` gives `null`, `false` gives `{ feedback: true }`.
  - `tests/superagent-workflows.test.mjs`:
    - `live is validated per kind`: `"on-request"` on a brainstorm, the value `"x"`, and any `live` on a review are all invalid.
    - `the built-in workflows mark their creative phases`.
  - `tests/superagent-routes.test.mjs`: `create passes mode through and refuses an unknown one`. An unknown mode is a 400 `ERR_INVALID_REQUEST`; an omitted mode reaches the supervisor as `'automatic'`.
  - `tests/superagent.test.mjs`:
    - **Replace** the existing manual-mode test (`superagent.test.mjs:814`, which covers both the Feature and fixture cases) with `createJob refuses an unknown mode before touching the folder` (`'manual'` gives `ERR_INVALID_REQUEST` and no `.git` is created).
    - Add `createJob refuses semi-automatic on a workflow without creative phases before touching the folder`. Write a valid temp project workflow with no marker into the primary folder's `.superpowers/superagent/workflows/` and use `fixture: null, workflow: '<id>'`. Expect `ERR_MODE_UNSUPPORTED`, and the folder has no `.git`.
    - Add `listWorkflows reports modes`.
  - `tests/superagent-store.test.mjs`: `a legacy job-created with mode manual still derives` (`job.mode === 'manual'`).
- [ ] **Step 2: Run them, expect failures**: `node --test tests/superagent-modes.test.mjs tests/superagent-workflows.test.mjs tests/superagent-routes.test.mjs tests/superagent.test.mjs tests/superagent-store.test.mjs`
- [ ] **Step 3: Implement**:
  - `modes.js`.
  - The `config.js` `live` check, at path `phases[i].live`, with the messages `live must be "creative" or "on-request"` and `live: "<v>" is not allowed on <kind> phases`.
  - The markers in the two built-in workflows.
  - `listWorkflows` and `createJob`.
  - `validateCreate` refuses an unknown mode, and the route passes `body.mode ?? 'automatic'`.
- [ ] **Step 4: Run them, expect PASS**, then `npm test`
- [ ] **Step 5: Commit** `feat(superagent): job modes and the live phase marker`

### Task 2: `deriveJob`, live attempts, hand-over and checkpoints

**Files:**
- Modify: `src/superagent/store.js`:
  - `EVENT_TYPES` :26;
  - the initial job ~54-104;
  - `attempt-started` ~186;
  - `attempt-ended` ~242-266;
  - `phase-completed` ~333;
  - new cases.
- Modify: `src/superagent/results.js`: reserve `C-<digits>` in `parseTasks` next to `FIX_TASK_ID_RE` :136.
- Test: `tests/superagent-store.test.mjs`, `tests/superagent-results.test.mjs`

**Interfaces:**
- Consumes: `checkpointAfter`, `stageAt` (Task 1).
- Produces (derived fields):
  - On the attempt:
    - `liveChat` is `true` when `attempt-started.live === true`, or when `attempt-live` applied.
    - `liveRequest`: `string | null`.
    - `handedOver`: `boolean`.
    - `checkpointRound`: `attempt-started.checkpointRound ?? 0`.
    - `unchanged`: `attempt-ended.unchanged ?? null`.
  - On the job:
    - `job.checkpoint`: `null | { phase, visit, feedback }`.
    - `job.checkpointRounds`: `{ [phaseId]: number }`.
    - `job.checkpointNotes`: an array of `{ phase, round, text, baseline, at }`. `baseline` is `{ [outputKey]: sha256 }` from the event.
    - `job.checkpointResponses`: an array of `{ forNeedsYouSeq, action }`. Task 6's `appendConfirmed` predicate reads it.
- New events:
  - `attempt-live { attemptId, reason }`. It applies only to an attempt that is in flight and not already `liveChat`.
  - `attempt-handover { attemptId }`. It sets `handedOver` and is idempotent.
  - `checkpoint-continued { phase, visit, forNeedsYouSeq }`.
  - `checkpoint-feedback { phase, visit, forNeedsYouSeq, text, baseline }`.

  The two checkpoint events apply only when all of these hold: `state === 'needs-you'`, `reason === 'checkpoint'`, `job.checkpoint` matches `phase`/`visit`, and `forNeedsYouSeq === job.needsYouSeq`. Otherwise they are ignored.
- Rules:
  - **Setting the checkpoint.** When `attempt-ended` advances past index `i`, set `job.checkpoint` from `checkpointAfter(job, i, { liveCompleted: a.liveChat })`. When `phase-completed` advances past `i`, use `checkpointAfter(job, i)`.
  - **Responses.** Both responses clear `job.checkpoint`, push to `checkpointResponses` and set `running`.
  - **Feedback re-entry.** `checkpoint-feedback` then re-enters the stage:
    - `'author'` stage: set `phaseIndex` to the stage's first index. Every stage phase gets `visits + 1` and `checkpointRounds + 1`. Push a note `{ phase: <first stage phase>, round, text, baseline }`.
    - `'per-task'` stage: append the task `{ id, title: 'Checkpoint feedback <seq>', repos: <every job repo id>, dependsOn: [], acceptance: text, verify: '', origin: 'checkpoint' }`. The `id` is `C-<seq>`, or `C-<seq>-<n>` for the first `n >= 2` free case-insensitively among `job.tasks`. Then set `phaseIndex` to that phase and add `visits + 1`.
  - **Reserved ids.** `parseTasks` reserves `/^C-\d+(-\d+)?$/i` with the error `<at>.id: "<id>" is reserved for checkpoint feedback tasks (C-<n>)`.

- [ ] **Step 1: Write the failing tests** (feature pipeline, `mode: 'guided'`):
  - `a done spec review sets the checkpoint` (it deep-equals `{ phase: 'spec-review', visit: 1, feedback: true }`).
  - `a live brainstorm sets no checkpoint, an unattended one in guided does`.
  - `automatic jobs never set a checkpoint`.
  - `checkpoint-continued clears it and runs`. Expect `phaseIndex === 3` and one `checkpointResponses` entry.
  - `checkpoint feedback re-enters an author stage`:
    - `phaseIndex === 1`;
    - visits `{ spec: 2, 'spec-review': 2 }`;
    - `checkpointRounds` `{ spec: 1, 'spec-review': 1 }`;
    - the note carries `text` and `baseline`.
  - `checkpoint feedback on implement appends a checkpoint task`. Expect id `C-<N>`, all repo ids and visit + 1. A pre-existing `C-<N>` makes it `C-<N>-2`.
  - `a replayed checkpoint response is ignored`: the same event twice gives one note and one visit.
  - `a stale forNeedsYouSeq is ignored`.
  - `a task-writing checkpoint inside a feedback round takes no feedback`.
  - `attempt-live marks an in-flight attempt only`.
  - `attempt-handover is idempotent`.
  - results test: `checkpoint task ids are reserved`.
- [ ] **Step 2: Run, expect FAIL**: `node --test tests/superagent-store.test.mjs tests/superagent-results.test.mjs`
- [ ] **Step 3: Implement**
- [ ] **Step 4: Run, expect PASS**, then `npm test`
- [ ] **Step 5: Commit** `feat(superagent): derive live attempts and guided checkpoints`

### Task 3: Sequencer, the checkpoint gate, live launches, checkpoint rounds and `live-ended`

**Files:**
- Modify: `src/superagent/sequencer.js`:
  - `inScope` :53, `attemptsFor` :58, `answeredInScope` :100;
  - `launch` :256, `authorAction` :367, `scopeAction` :445;
  - `brainstormAction` :586, `attemptContext` :632, `nextAction` :681.
- Modify: `src/superagent/index.js` `routeStale` :478.
- Test: `tests/superagent-sequencer.test.mjs`

**Interfaces:**
- Consumes: `liveKind`, `stageAt` (Task 1), and the Task 2 fields.
- Produces:
  - `inScope(job, phase, task, round, checkpointRound)` additionally requires `(a.checkpointRound ?? 0) === checkpointRound`.
  - `attemptsFor(job, phase, task = null, round = currentRound(job), checkpointRound = job.checkpointRounds?.[phase] ?? 0)`. Callers that hold a specific attempt or action pass its rounds explicitly: `attemptContext` (the attempt's own `checkpointRound`) and `routeStale` (the action's `checkpointRound`). `answeredInScope` uses the current checkpoint round, so the question cap and earlier answers start fresh.
  - The launch action gains:
    - `liveChat`: `liveKind === 'creative'`;
    - `liveOnRequest`: `liveKind === 'on-request'`;
    - `maxTurns: null` when either is true;
    - `checkpointRound` when it is greater than 0;
    - `checkpointNote` and `checkpointBaseline`: on the stage's first phase only, when `checkpointRound > 0`, taken from the matching `checkpointNotes` entry.
  - **Concurrency.** The `liveSessions >= maxConcurrentSessions` wait is skipped when `liveChat` is true. This applies in `authorAction`, `brainstormAction` and `scopeAction`.
  - **Checkpoint gate.** `nextAction` first returns `{ type: 'needs-you', reason: 'checkpoint', detail: { phase, visit, feedback, artifacts } }` whenever `job.checkpoint` is set. `artifacts` lists the outputs of the checkpoint's stage.
  - **`live-ended`.** A creative live attempt whose last outcome is `failed` with reason `'blocked'` or `'failed'` returns `stuckAction(..., 'live-ended', last, { summary: last.summary })`. The check runs before the cap, `routeOrApply` and `retryGuard`, in `authorAction`, `brainstormAction` and `scopeAction`.
  - **Brainstorm launches.** A live brainstorm, or any brainstorm launch with `checkpointRound > 0`, launches `{ role: phase.role, purpose: 'ask', final: true, openQuestions: null, askedIds: [] }`. It never launches the stand-in.
  - `attemptContext(job, attempt)` adds `liveChat`, `liveOnRequest` (from the phase's `liveKind`), `checkpointRound`, and `checkpointBaseline` (from the attempt's note entry, or `null`).

- [ ] **Step 1: Write the failing tests** (feature pipeline):
  - `a set checkpoint is the next action` (`artifacts` deep-equals `['spec']`).
  - `semi-automatic launches the brainstorm live and final`. Expect `liveChat: true`, role `brainstormer`, purpose `ask`, `final: true` and `maxTurns: null`.
  - `automatic keeps the stand-in relay`.
  - `a creative live launch ignores the concurrency limit` (with `liveSessions: 3`, `max: 3`).
  - `an on-request launch still waits for a slot`.
  - `a creative live failure goes stuck without routing`. With `routing: true`, expect `stuck` with `live-ended`, not `route`.
  - `a promoted on-request failure routes as usual`. A troubleshooting-shaped pipeline with `live: 'on-request'` on its test phase, whose attempt failed with findings, gives `route-test-failure`.
  - `an interrupted creative live attempt relaunches live as a recovery`.
  - `checkpoint round scopes out earlier attempts`. The spec author launches with `n: 1`, `recovery: false`, `checkpointRound: 1`, `checkpointNote` and `checkpointBaseline`. The old `approve` does not complete the loop, and an earlier answered question does not count toward the cap.
  - `routeStale uses the action's checkpoint round` (index harness, or a pure check through `attemptsFor`).
- [ ] **Step 2: Run, expect FAIL**: `node --test tests/superagent-sequencer.test.mjs`
- [ ] **Step 3: Implement**
- [ ] **Step 4: Run, expect PASS**, then `npm test`
- [ ] **Step 5: Commit** `feat(superagent): sequence live launches and guided checkpoints`

### Task 4: Results, review paths, artifact keys, the job card and prompt text

**Files:**
- Modify: `src/superagent/results.js`:
  - `reviewPaths` :76 and `requiredOutputs` / `outputErrors` ~110, ~679;
  - `askErrors` :389, `purposeErrors` :474, `schemaErrors` :525;
  - `headingsTarget`, `validateResult` :805, `outcomeForResult` :836.
- Modify: `src/superagent/prompts.js`:
  - `keyedOutputs` ~69, `userAnswersFor` :86, `purposeFields` :165, `buildWorkerPrompt` :240;
  - add `HAND_OVER_TEXT`, `LIVE_START_TEXT(reason)` and `liveInvalidText`.
- Modify: `src/superagent/view-model.js`: phase-level artifact keys, parsing, writer lookup and snapshot keys ~73, ~149, ~211.
- Modify: `src/superagent/runner.js`: only the `attempt-started` and `contextOf` pass-through.
- Modify prompts: `prompts/superagent/contract.md` (:3, :50, :56), `brainstormer.md`, `investigator.md` (:12), `spec-writer.md` (:8).
- Test: `tests/superagent-results.test.mjs`, `tests/superagent-prompts.test.mjs`, `tests/superagent-view-model.test.mjs`

**Interfaces:**
- Consumes: the launch and `attemptContext` fields (Task 3).
- Produces:
  - **Review paths.**
    - `reviewPaths(job, { phase, round, taskId, feedbackRound, checkpointRound = 0 })`. When `checkpointRound > 0`, the phase-scoped `review`, `response` and `verify` names gain `-c<n>` before `-r<round>` (and `verify` becomes `-c<n>-verify`). Task paths are unchanged.
    - Every caller passes the attempt's `checkpointRound`: the four direct callers in `prompts.js`/`results.js`, and both `requiredOutputs` chains (prompt `keyedOutputs` and result `outputErrors`).
    - The view-model's phase-level review artifact keys include the checkpoint round (round 0 keys are unchanged), and so do their parse, writer lookup and snapshot file names.
  - **Validation when `attempt.liveChat`.**
    - `blocked` with a `question` is rejected: `ask the user in the chat instead of publishing a question`.
    - A live `ask` may block without a question. Non-empty `questions` are rejected: `a live brainstorm writes the brief with the user, not questions`.
    - `headingsTarget` returns `null` for a live `ask`. For the brief-reading author it returns `null` when the brainstorm phase's `liveKind` is `'creative'`.
  - **`unchanged`.** When present it must be a string of 1-1000 characters. When an author attempt with a `checkpointBaseline` publishes `done` with `outputs` equal to the baseline for every key, it must carry `unchanged`. Without it the result is rejected: `you were given checkpoint feedback but no output changed: change it, or set unchanged to say why not`. `outcomeForResult` passes `unchanged` through.
  - **Card fields.**
    - `live: true` (when `liveChat`).
    - `liveOffer: true` (`liveOnRequest` and not live).
    - `checkpointNote`.
    - `briefLive: boolean` on the spec writer (the brainstorm phase's `liveKind` is `'creative'`).
    - `previousTranscript: string | null`, carried on `attempt` from Task 6.
    - `userAnswers` comes from `userAnswersFor`, filtered to the attempt's checkpoint round.
  - **Texts.**
    - `HAND_OVER_TEXT`: `The user is handing over. Write your outputs now and publish result.json in the attempt folder (result.json.tmp, then rename).`
    - `LIVE_START_TEXT(reason)`: `The user is joining this session (you asked: <reason>). From now on they are here: ask them directly, work it out together, and publish result.json when they say they are done. Never publish a blocked question.`
    - `liveInvalidText(error, dir)`: today's invalid-result nudge plus `Tell the user what you are fixing.`
  - **Runner pass-through.**
    - `attempt-started` records `live: true` when `liveChat`, `checkpointRound` (when greater than 0) and `checkpointNote`.
    - `contextOf(live)` carries `liveChat`, `liveOnRequest`, `checkpointRound`, `checkpointBaseline` and `previousTranscript`, copied from the action into the live record.
- **Prompt text** (wording is the builder's; the content is fixed):
  - `contract.md`:
    - `:3`: "you run unattended" becomes "unattended unless the card says `live`".
    - `:50`/`:56`: the brainstormer's never-blocked and ask-never-blocks rules apply when not live.
    - A **Live attempts** section: the user is present, ask directly, publish when they say done or on hand-over, never a `blocked` question.
    - A **Live on request** section, only when `liveOffer`: write `live-request.json` `{ "reason" }` and end your turn.
    - A **Checkpoint feedback** line, when `checkpointNote` is set: revise your existing outputs to address it, or set `unchanged`.
  - `brainstormer.md`: a live branch with no batches, no `exchanges` and no headings, finishing with `questions: []`.
  - `investigator.md`: in a live attempt, ask in the chat.
  - `spec-writer.md`: carry the brief's headings only when `briefLive` is false.

- [ ] **Step 1: Write the failing tests**
  - results:
    - `a live attempt may not publish a question`;
    - `a live brainstorm may block without a question but not ask questions`;
    - `a live brief needs no headings, nor the spec after a live brainstorm`;
    - `an unchanged checkpoint revise needs unchanged` (also: accepted with a reason; the length is checked);
    - `reviewPaths adds the checkpoint round` (`spec-review-c1-r1.md`, `spec-review-c1-r1-response.md`, `spec-review-c1-verify.md`; `c0` adds nothing);
    - `required outputs of a checkpoint-round review name that round's file`.
  - prompts:
    - `the card carries live, offer, checkpoint, briefLive and transcript fields`;
    - `a checkpoint-round fix and verifier read that round's findings and response`;
    - `earlier checkpoint rounds' answers stay off the card`;
    - `contract.md has the live sections`.
  - view-model: `review artifacts from two checkpoint rounds are separate chips and snapshots`.
- [ ] **Step 2: Run, expect FAIL**: `node --test tests/superagent-results.test.mjs tests/superagent-prompts.test.mjs tests/superagent-view-model.test.mjs`
- [ ] **Step 3: Implement**
- [ ] **Step 4: Run, expect PASS**, then `npm test`
- [ ] **Step 5: Commit** `feat(superagent): validate and brief live attempts and checkpoint revises`

### Task 5: Runner, live chat, live on request, interception and client notices

**Files:**
- Modify: `src/superagent/runner.js`:
  - the live record ~460-494;
  - `removed` :152, `processTurnEnd` :326, `review` :355;
  - `launch` `createSession` :563, `finish`;
  - `reconcile` :604, `onApprovalRequest` :636;
  - the API :650.
- Modify: `src/session-registry.js` (add `notifyClients`).
- Modify: `tests/superagent-helpers.mjs` (scripted-worker extension).
- Test: `tests/superagent-runner.test.mjs`, `tests/session-registry.test.mjs`

**Interfaces:**
- Consumes: the launch fields (Task 3), and the texts and validation (Task 4).
- Produces:
  - **Registry.** `session-registry.js` exports `notifyClients(id, frame)`. It broadcasts to the row's clients, does nothing for an unknown id, and throws unless `frame.type` starts with `'cockpit:'`.
  - **Scripted-worker harness** (`tests/superagent-helpers.mjs`):
    - A handler may return `IDLE`, which emits a result-free SDK turn: a `result` message, with no `result.json` written.
    - `scriptedWorker` accepts `onMessage(text, ctx)` for later user turns. It returns a result, `IDLE` or `HOLD`, so a test can answer a hand-over or a promotion message.
  - **Runner API.**
    - `liveCount()` counts only lives that are not `liveChat`.
    - `isLiveChat(sessionId)` is true only while the attempt is `liveChat` and `!live.finishing`, so the capability is revoked before close.
    - `async handOver(jobId, attemptId)` returns `false` unless a live chat for that attempt is in flight with a row. Otherwise it awaits `registry.sendInput(row.id, HAND_OVER_TEXT)`; a rejection propagates.
  - **One classification for a live attempt** (`classifyLive(verdict)`):
    - At a live turn end: a valid payload finishes the attempt. Invalid or unparseable sends `liveInvalidText` and appends no nudge event. Missing does nothing. In all three non-finishing cases `sawResult` is reset.
    - On `removed` and in `reconcile`: a valid payload finishes the attempt. Anything else finishes it as `{ outcome: 'interrupted', detail: <why> }`.
    - The stall check is skipped.
  - **Live on request.** This applies when `liveOnRequest` is set and the attempt is not yet live:
    1. At a turn end, if the result read state is `missing`, a readable `live-request.json` with a valid `reason` triggers promotion. Any other result state is judged as usual, and the case where both files exist is logged.
    2. Promotion appends `attempt-live` with reload-and-confirm on a rejected append (as `appendConfirmed` does). On real failure it does not promote and logs.
    3. Then it sets `liveChat`, resets `sawResult`, keeps the file, and sends `LIVE_START_TEXT(reason)`.
    4. An invalid `live-request.json` counts as a missing result (the normal nudge).
  - **Notices.** The runner calls `registry.notifyClients(sessionId, { type: 'cockpit:capabilities', live })`:
    - `live: true` after a live session is created, and on promotion;
    - `live: false` at the start of `finish` for a live attempt, before the row is closed.
  - **Interception.** `onApprovalRequest({ row, request })` for a live chat's session returns `{ behavior: 'allow', updatedInput: request.input }` when `AUTO_ALLOW_MODES.has(job.workerPermissionMode)` and `request.toolName !== 'AskUserQuestion'`. Otherwise it returns `null`. Other sessions are denied as today.
  - **`maxTurns`.** `createSession` passes `maxTurns: action.maxTurns ?? undefined`.

- [ ] **Step 1: Write the failing tests** (runner harness; the harness step goes first):
  - `a live attempt survives idle turns with no result`: two `IDLE` turns, no nudge, then a result gives `done`.
  - `a live attempt is never stalled`.
  - `an invalid live result is sent back into the chat` (second message contains the error; no `attempt-nudged`, no failure).
  - `a removed live attempt with an invalid result is interrupted, not failed` (and the same through `reconcile`).
  - `live-request.json promotes the attempt and tells the worker` (an `attempt-live` event, then the `LIVE_START_TEXT` message).
  - `result.json beats live-request.json` (including an unparseable `result.json`).
  - `live-request.json is ignored for a phase that is not on-request`.
  - `going live and ending notify the session's clients` (`live: false` arrives before the row closes).
  - `a live session's asks reach the user`: drive it through the fake session's approval callback so the registry's `{ row, request }` envelope is exercised. `AskUserQuestion` is not decided; `Edit` is allowed under `auto` with `updatedInput`; a non-live session is denied.
  - `liveCount excludes live chats`.
  - `handOver sends once asked and reports a missing chat`.
  - registry: `notifyClients sends to attached clients and refuses non-cockpit frames`.
- [ ] **Step 2: Run, expect FAIL**: `node --test tests/superagent-runner.test.mjs tests/session-registry.test.mjs`
- [ ] **Step 3: Implement**
- [ ] **Step 4: Run, expect PASS**, then `npm test`
- [ ] **Step 5: Commit** `feat(superagent): run live chats and live-on-request attempts`

### Task 6: Supervisor and routes, hand over, checkpoint answers, live recovery transcript

**Files:**
- Modify: `src/superagent/index.js`:
  - `launchStep` :369;
  - new `handOver`, `answerCheckpoint` and `checkpointBaseline`;
  - the API :1423.
- Modify: `src/superagent-host.js` ~236.
- Modify: `src/routes/superagent.js`: the actions map ~306, plus the new hand-over route.
- Test: `tests/superagent-pipeline.test.mjs` (the supervisor-level scenarios use its scripted-worker harness and the shipped `feature` workflow), `tests/superagent-routes.test.mjs`, `tests/superagent-host.test.mjs`

**Interfaces:**
- Consumes: `runner.handOver` / `isLiveChat` (Task 5), and the events and `checkpointResponses` (Task 2).
- Produces:
  - `handOver(jobId, attemptId)` returns `{ alreadyRequested: boolean }` and runs on `withJob`.
    - If the attempt is not in flight with `liveChat`, it throws `ERR_INVALID_STATE` (409).
    - If the attempt is already `handedOver`, it returns `{ alreadyRequested: true }`.
    - Otherwise it calls `await runner.handOver(...)` first. `false` throws `ERR_INVALID_STATE`; a rejection propagates (500) and nothing is recorded.
    - After a successful send it calls `appendConfirmed(jobId, { type: 'attempt-handover', attemptId }, (j) => j.attempts.find(...)?.handedOver)` and returns `{ alreadyRequested: false }`.
  - `answerCheckpoint(jobId, { needsYouSeq, action, text })` runs on `withJob`.
    - It calls `requireSeen(job, needsYouSeq, { required: true })`.
    - The job must be in `needs-you` with reason `checkpoint`; otherwise `ERR_INVALID_STATE`.
    - `action` must be `'continue'` or `'feedback'`; otherwise `ERR_INVALID_REQUEST` `action must be continue or feedback`.
    - For `'feedback'`:
      - if `job.checkpoint.feedback` is false, `ERR_INVALID_REQUEST` `this checkpoint takes no feedback`;
      - the trimmed text must be 1-`ANSWER_MAX_CHARS` characters, else `ERR_INVALID_REQUEST` `feedback must be 1-4000 characters`;
      - `baseline` is `await checkpointBaseline(job)`: the SHA-256 of each output of the stage's first phase, read from the primary worktree. An unreadable file is left out.
    - It appends the event with `forNeedsYouSeq: job.needsYouSeq` through `appendConfirmed` with the predicate `(j) => j.checkpointResponses.some((r) => r.forNeedsYouSeq === seq)`.
  - `launchStep`: when an action has `liveChat && recovery && previousAttemptId`, it awaits `transcriptFor(jobId, previousAttemptId)` and sets `action.previousTranscript` to `found.file` on `status === 'found'`, otherwise `null`. The runner copies that into the live record and the card (Task 4).
  - The supervisor API gains `handOver`, `answerCheckpoint` and `isLiveChat`. The host gains `isLiveChat(id)`, guarded like `ownsSession`.
  - Routes:
    - `POST /api/superagent/jobs/:id/checkpoint` with the body `{ needsYouSeq, action, text? }`.
      - A non-integer `needsYouSeq` gets 400 `ERR_INVALID_REQUEST` `needsYouSeq is required: the checkpoint this answer was written for`.
      - With `action: 'feedback'`, a non-string `text` gets 400 `text must be text`.
      - Success returns 200 with `jobSummary`.
    - `POST /api/superagent/jobs/:id/attempts/:attemptId/hand-over` returns 200 `{ alreadyRequested }`.

- [ ] **Step 1: Write the failing tests**
  - `tests/superagent-pipeline.test.mjs`:
    - `a guided job stops at the spec checkpoint and continues`;
    - `checkpoint feedback reruns the spec author with the note and a fresh review` (asserts the card's `checkpointNote` and the review's `-c1-r1` path);
    - `hand over sends first and records once` (two calls give one message and one event, and the second returns `alreadyRequested: true`; a rejecting `sendInput` records nothing);
    - `a stale or missing needsYouSeq is refused through the library`;
    - `checkpoint feedback is refused where the checkpoint takes none`;
    - `a checkpoint answer that lands before its append rejects is confirmed, not repeated` (inject a store whose `append` writes and then throws once);
    - `a live recovery card names the previous transcript` (a transcript index stub returns `found` with `file`, then `missing`).
  - `tests/superagent-routes.test.mjs`: `checkpoint route validates its body`, `hand-over route returns alreadyRequested`.
  - `tests/superagent-host.test.mjs`: `isLiveChat is false unless ready`.
- [ ] **Step 2: Run, expect FAIL**: `node --test tests/superagent-pipeline.test.mjs tests/superagent-routes.test.mjs tests/superagent-host.test.mjs`
- [ ] **Step 3: Implement**
- [ ] **Step 4: Run, expect PASS**, then `npm test`
- [ ] **Step 5: Commit** `feat(superagent): hand over and answer guided checkpoints`

### Task 7: Server, the live session policy, and the chat tab's capability

**Files:**
- Modify:
  - `src/server.js`: :64-79 and the per-message `handleClientMessage` call :192, plus the ws attach next to it.
  - `src/routes/sessions.js`: :44-48, :173, :182, :222.
  - `src/routes/session-actions.js`: :20-38.
  - `src/ws-input.js`: :3-14.
  - `public/app.js`:
    - `setWatchOnly` :2709, the `cockpit:watch-only` handler :2438 and rejoin :2730;
    - the attach path that reads `watchOnly`, and the interrupt button and shortcut.
  - `public/index.html`: add `#liveWorkerBanner` beside `#watchOnlyBanner`.
  - `public/style-autopilot.css`: add `body.live-worker` beside `body.watch-only`.
- Test: `tests/watch-only.test.mjs`

**Interfaces:**
- Consumes: `host.isLiveChat(id)` (Task 6).
- Produces:
  - **`server.js`.**
    - `sessionPolicy(id)` returns `'live'` when the host owns the session and it is a live chat, `'watch-only'` when the host owns it otherwise, and `'normal'` for everything else.
    - It replaces `isWatchOnly` in the three registrations and in the `handleClientMessage` call. The option is `sessionPolicy`, defaulting to `() => 'normal'`.
    - After `registry.attachClient`, the ws handler sends `{ type: 'cockpit:capabilities', live: policy === 'live', watchOnly: policy === 'watch-only' }` on every attach and reconnect.
  - **`sessions.js`.** The summary and the attach-token body carry `watchOnly` and `live`. `DELETE` is refused when the policy is not `'normal'`.
  - **`session-actions.js`.** A non-GET request is refused when the policy is `'watch-only'`, or when it is `'live'` and the action is not in `LIVE_ACTIONS = new Set(['approval-decision'])`.
  - **`ws-input.js`.**
    - `'watch-only'` refuses the `WATCH_ONLY_TYPES` frames as today.
    - `'live'` refuses only `delegate`, with the frame `{ type: 'cockpit:live-refused', error: 'live superagent sessions cannot delegate' }`.
  - **`app.js`.**
    - `setLiveWorker(on)` toggles `body.live-worker` and `#liveWorkerBanner` ("Live Superagent session: hand over from the Superagent tab").
    - `body.live-worker` hides rewind, force-idle, interrupt (button and shortcut guard), close-session and the plugins tab.
    - Attach and rejoin apply both `summary.watchOnly` and `summary.live`.
    - `cockpit:capabilities` calls `setWatchOnly(payload.watchOnly === true)` and `setLiveWorker(payload.live === true)`.
    - `cockpit:live-refused` renders an error line and does not change the mode.

- [ ] **Step 1: Write the failing tests** in `tests/watch-only.test.mjs`. Migrate it to `sessionPolicy` and update the attach-token deep-equal (the test at `:167`) to include `live`. Then add:
  - `a live session accepts input and queue frames but not delegate`;
  - `a live session allows approval-decision only` (`interrupt`, `rewind`, `force-idle` and `mode` all give 403);
  - `DELETE is refused for a live session`;
  - `the session summary reports live for a live attempt`;
  - `the same socket follows the policy across promotion and end`: one fake `ws` with the policy function switching `watch-only` → `live` → `watch-only` gets `input` refused, then accepted, then refused;
  - `attach sends the current capability` (exercise the extracted attach helper, or `server.js`'s exported attach function if one is added for the test).
- [ ] **Step 2: Run, expect FAIL**: `node --test tests/watch-only.test.mjs`
- [ ] **Step 3: Implement**
- [ ] **Step 4: Run, expect PASS**, then `npm test`
- [ ] **Step 5: Commit** `feat(superagent): live worker sessions take input through an allowlist`

### Task 8: View model and notifications, Your turn, checkpoints and mode

**Files:**
- Modify: `src/superagent/view-model.js`:
  - `NEEDS_YOU_TYPES` :14, `jobSummary` :24;
  - the phase timeline ~51, `needsYouView` :252, the attempt view ~411, `jobDetail`.
- Modify: `src/superagent/notifications.js`
- Test: `tests/superagent-view-model.test.mjs`

**Interfaces:**
- Consumes: the Task 2 fields.
- Produces:
  - `needsYouType` adds `'checkpoint'`. For a checkpoint, `needsYouView` adds `checkpoint: { phase, visit, feedback, artifacts }` and `actions: { continue: true, feedback }`, with `answerable` and `retryable` both false.
  - The phase timeline marks `checkpoint.phase` as waiting while a checkpoint is set, not the cursor phase.
  - `jobSummary` gains `mode: job.mode ?? 'automatic'`.
  - `yourTurn(job)` returns `null` or `{ key, attemptId, phase, sessionId, reason: 'creative' | 'requested', requestReason, handedOver }` for the in-flight `liveChat` attempt that has a `sessionId`. `jobDetail` gains `yourTurn` and `lastUnchanged`.
  - Attempt views gain `liveChat`.
  - **Bell and pane copy.** One shared `yourTurnText(job)` / `checkpointText(job)` serves both the bell and the pane:
    - Your turn: `"<title>": your turn in <phase>`, plus ` (<requestReason>)` when requested.
    - Checkpoint: `"<title>" finished <phase>: continue or send feedback`, or `"<title>" finished <phase>: continue when ready` when `feedback` is false.
  - `superagentNotifications` emits `type: 'your-turn'` entries for running jobs with `yourTurn`, and covers `checkpoint`.

- [ ] **Step 1: Write the failing tests**:
  - `a checkpoint needs-you is typed, keyed by seq and lists its actions`;
  - `the timeline marks the checkpoint phase waiting`;
  - `your turn appears only once the live attempt has a session`;
  - `the summary carries the recorded mode`;
  - `notifications include your-turn and checkpoint entries with action-aware copy`.
- [ ] **Step 2: Run, expect FAIL**: `node --test tests/superagent-view-model.test.mjs`
- [ ] **Step 3: Implement**
- [ ] **Step 4: Run, expect PASS**, then `npm test`
- [ ] **Step 5: Commit** `feat(superagent): show your-turn and checkpoint entries`

### Task 9: Frontend, the New job modal, mode picker, badge, Your turn card and checkpoint box

**Files:**
- Create: `public/superagent-mode-picker.js`
- Modify:
  - `public/index.html`: add `<dialog id="superagentNewJobModal" class="modal">` next to :255.
  - `public/superagent-view.js`: the form ~149-330 moves into the dialog; `buildNeedsYou` ~860; the list rows ~410.
  - `public/superagent-job-pane.js`: the header badge and the Your turn card.
  - `public/style-superagent.css`
- Test: `tests/superagent-format.test.mjs`

**Interfaces:**
- Consumes:
  - `listWorkflows` `modes` (Task 1);
  - `jobSummary.mode`, `yourTurn` and the checkpoint `needsYou` (Task 8);
  - the routes from Task 6.
- Produces (`public/superagent-mode-picker.js`):
  - `MODE_OPTIONS` (verbatim copy):
    - `{ value: 'automatic', icon: '↯', name: 'Automatic', text: 'Runs automatically. Asks only when blocked.' }`
    - `{ value: 'semi-automatic', icon: '◈', name: 'Semi-Automatic', text: 'Asks during creative stages like brainstorming and ideation.' }`
    - `{ value: 'guided', icon: '◎', name: 'Guided', text: 'Pauses after each stage for feedback.' }`
  - `pickAvailable(current, semiAllowed)` returns `current`, unless `current === 'semi-automatic'` and `!semiAllowed`, in which case it returns `'automatic'`.
  - `modeLabel(mode)` returns `{ icon, name }`. Unknown text gives `{ icon: '', name: String(mode) }`.
  - `createModePicker({ name, onChange })` returns `{ element, value(), setValue(mode), setSemiAllowed(bool), measure() }`:
    - It is a `role="radiogroup"` of three `<label class="option"><input type="radio">` cards plus a `.slider`.
    - `measure()` positions the slider from the checked card's offsets. A `ResizeObserver` calls it, and so does the dialog's open.
    - `ready` is added on the first `measure()` that sees a non-zero `offsetWidth`, so the first open does not animate from 0.
    - `setSemiAllowed(false)` disables only the Semi-Automatic card, with the `title` `This workflow has no creative stages`.
    - It ports `compact-icon` from `C:\workspace\codex\sliding-radio-button\` (`modes.js`, `styles.css`), mapping its colour variables to `style-base.css`'s.
- View (hand-verified):
  - **Modal.** `+ New job` calls `showModal()` and then `picker.measure()`. The left pane keeps `+ New job`, Settings and the list.
  - **Draft.** The form is built once. The draft survives Close; a successful create resets it, and the picker returns to `'automatic'`.
  - **Fields.** The idea textarea gets `rows = 8` and resizes vertically. The picker is the first field.
  - **Workflow changes.** On a workflow change, call `setSemiAllowed(chosen.modes.includes('semi-automatic'))`. An invalid workflow keeps today's disabled Create button and does not disable the picker. The create POST sends `mode`.
  - **Badge.** `modeLabel(summary.mode)` shows as a badge on job rows and in the pane header.
  - **Your turn card.** It shows the phase and the why (creative stage, or the request reason), with two buttons:
    - **Open session** calls `window.open('/?attach=' + sessionId)`.
    - **Hand over** uses its own `fetch` POST to `/api/superagent/jobs/<id>/attempts/<attemptId>/hand-over`, not `act`, and shows "Hand-over sent" (also on `alreadyRequested`). Errors go in the pane's error line.
  - **Checkpoint box** (in `buildNeedsYou`): the stage name, artifact chips (the existing modal), `lastUnchanged`, and **Continue**. When `actions.feedback` is set it adds a textarea (draft in `answerDrafts` under the needs-you key) and **Send feedback**. Both buttons use `act('checkpoint', …, { needsYouSeq, action, text })`.

- [ ] **Step 1: Write the failing tests** in `tests/superagent-format.test.mjs`:
  - `pickAvailable falls back to automatic only for semi-automatic`;
  - `modeLabel shows unknown modes as text`;
  - `MODE_OPTIONS copy matches the spec`.
- [ ] **Step 2: Run, expect FAIL**: `node --test tests/superagent-format.test.mjs`
- [ ] **Step 3: Implement**
- [ ] **Step 4: Run, expect PASS**, then `npm test`
- [ ] **Step 5: Commit** `feat(superagent): New job modal with the mode picker, your-turn card and checkpoint box`

### Task 10: End-to-end scripted runs, hand verification and docs

**Files:**
- Modify: `tests/superagent-pipeline.test.mjs`, `CLAUDE.md` (Superagent paragraph), `tests/README.md`, `backlog.md` (replace the "Manual mode on the New job form, and **Hand over**" entry)

**Interfaces:**
- Consumes: everything above, and the Task 5 harness extension (`IDLE`, `onMessage`).

- [ ] **Step 1: Write the failing tests** (the scripted-worker harness and the shipped `feature` workflow):
  - `semi-automatic: a live brainstorm that idles, then hands over, reaches ready-to-try with no stand-in attempt`. Assert there is no attempt with role `stand-in`, the brainstorm attempt has `liveChat` and no nudges, and exactly one `attempt-handover` exists.
  - `guided: stops at spec, plan and implement checkpoints, one feedback round on spec, then ready-to-try`:
    - the checkpoint phase order is `spec-review`, `spec-review`, `plan-review`, `implement`;
    - the second spec author attempt has `checkpointNote`;
    - its review wrote `-c1-r1`.
  - `guided with a creative live failure goes stuck live-ended and Retry relaunches live`.
  - `guided feedback round: subplan checkpoint is continue-only, then implement runs the round's tasks`. Give feedback at ready-to-try with triage routed to `subplan`, then:
    - expect the plan-review checkpoint with `feedback: false`;
    - Continue;
    - expect the implement attempts for the appended round tasks, then the implement checkpoint.
- [ ] **Step 2: Run** `node --test tests/superagent-pipeline.test.mjs`, fix any gap in the owning module, and re-run until it passes.
- [ ] **Step 3: Hand-verify in the browser.** Run `npm start`, open the Superagent tab and use a scratch folder. Point `config.json` `projects[<scratch>].models` at Haiku for a cheap real run, and **ask the user before any paid run**. Check:
  1. The modal opens and closes, and the draft survives.
  2. The picker works with keyboard and mouse, in light and dark, and the first open does not animate from 0.
  3. Semi-Automatic is disabled for a workflow without creative phases. An invalid workflow keeps Create disabled.
  4. A Semi-Automatic Feature job shows Your turn. Open session gives a chat tab that takes input and approvals, with no rewind, interrupt or close.
  5. Hand over works, and the tab drops to watch-only when the attempt ends, including after a reload mid-chat.
  6. A Guided job shows the checkpoint box, and both Continue and Send feedback work.
- [ ] **Step 4: Update docs**:
  - `CLAUDE.md` Superagent paragraph:
    - the modes and the `live` marker;
    - live attempts (the allowlist, `sessionPolicy`, `live-request.json`, hand-over and the classification);
    - Guided checkpoints and checkpoint rounds (`-c<n>` review files, `C-<n>` tasks);
    - the New job modal.

    Drop "manual mode ... do not exist yet".
  - `tests/README.md`: what is unit-tested versus hand-verified (the modal, the picker, the `app.js` capability).
  - `backlog.md`: remove the manual-mode entry and add the residuals:
    - a Hand over button inside the chat tab;
    - live attempts' spend is unlimited apart from `budgetCheck`;
    - mode changes mid-job;
    - a live attempt finished `interrupted` with an invalid result loses that result's text except in its detail.
- [ ] **Step 5: Run** `npm test`. Expected: all pass.
- [ ] **Step 6: Commit** `test(superagent): scripted semi-automatic and guided runs; docs`
