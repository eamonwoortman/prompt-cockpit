# Superagent: job modes (Automatic, Semi-Automatic, Guided) and the New job modal

Status: design, 2026-11-27. Reviewed by a builder check and by Codex (2026-11-27); their findings are folded in, the calls made on the user's behalf marked "my call". Parent: `2026-11-03-superagent-design.md` ("Two start modes", Decision 2; "Manual-mode brainstorm"). Replaces the backlog entry "Manual mode on the New job form, and **Hand over**" (`backlog.md`, Superagent - planned for later plans).

## Intent

Every job today runs fully automatically: the stand-in answers the brainstormer, and the user only hears back when the job is blocked or ready to try. That is right for small, well-understood work, but it produces thin designs where the design itself is the point. The user's examples: the "custom workflow folders" feature came out meagre because the user was not part of its design, and the user's own `custom-flow` workflow (a game level, `~/.prompt-cockpit/superagent/workflows/custom-flow.json`) needs real collaboration on the concept and spec, and sometimes the user's hands during the playtest.

So a job gets a **mode**, picked when it is created:

- **Automatic**: today's behaviour. The user is asked only when the job is blocked.
- **Semi-Automatic**: the user works with the agent during the workflow's creative stages, in a normal live chat, and hands over when happy; the rest runs automatically.
- **Guided**: Semi-Automatic plus a checkpoint after every stage, where the user can continue or send feedback that the stage acts on before the job moves on. The closest Superagent gets to a normal code session.

The New job form also moves out of the narrow left pane into its own modal, with the mode picked through a sliding "Inline icon cards" radio group.

## Goals

- Three modes on every job, fixed at creation, recorded on `job-created` (the field exists: `mode`, today always `'automatic'`, `src/routes/superagent.js:292`).
- Workflow files mark which phases are live, per phase (Workflow format below).
- A **live attempt** is a worker session the user chats in through the normal Cockpit chat tab. It never fails for going quiet, takes the user's input, and lets `AskUserQuestion` and other permission asks reach the user. It ends when the worker publishes its result, which the user can prompt with **Hand over**.
- **Live on request**: a phase that runs unattended but, in Semi-Automatic and Guided, may call the user into the same session when it hits something the user could solve.
- **Guided checkpoints**: after every stage, the job stops with the stage's artifacts and offers **Continue** and **Send feedback**.
- The New job form becomes a modal (`+ New job` opens it), with the mode picker at the top.

## Non-goals

- Changing the mode of a running job.
- Remembering the last-used mode. Default is Automatic every time (decision below).
- Making non-live phases interactive. Reviewers, implementers and testers stay watch-only in every mode.
- Guided checkpoints inside the per-task phase (after each task). Implement is one stage.
- Budget or turn limits for live attempts.
- A Hand over button inside the Cockpit chat tab (`app.js`). Hand over lives in the Superagent tab (decision below).

## Anti-goals

- A live session that the runner fails, nudges or kills while the user is thinking (overnight is fine).
- A Guided job that silently runs on past a stage, or an Automatic job that silently stops at one.
- Breaking Give feedback (`src/superagent/feedback.js`) for any mode. `feedbackShape` locates phases by position (`feedback.js:18-27`), so the recorded pipeline must stay exactly as the workflow file wrote it.

## Decisions

### Which phases are live (user's decisions)

| Workflow | Live phases | Kind of live |
|---|---|---|
| Feature (built-in) | `brainstorm` | creative |
| Troubleshooting (built-in) | `investigate` | creative |
| `custom-flow` (user's own file, edited by the user) | `concept`, `spec` | creative |
| `custom-flow` | `playtest` | on request |

### What each mode does with a live phase

| Phase marker | Automatic | Semi-Automatic | Guided |
|---|---|---|---|
| none | unattended | unattended | unattended, then checkpoint |
| `"live": "creative"` | unattended (today's behaviour; Feature's brainstorm keeps the stand-in) | live attempt | live attempt |
| `"live": "on-request"` | unattended; the worker can still escalate one question (`needs-you`/`question`) as today | unattended, may switch to live | unattended, may switch to live |

A workflow with no `"live": "creative"` phase cannot run Semi-Automatic; the modal disables that card with a tooltip ("This workflow has no creative stages"). Guided stays available on every workflow. `createJob` refuses a mode the workflow cannot run with `ERR_MODE_UNSUPPORTED` (the code exists, `src/superagent/index.js:1099`; today it refuses `'manual'` only for a pipeline with a brainstorm, and only through the library, since the route hard-codes `'automatic'`). The mode checks run before any repository preparation (`ensureRepo` can `git init` and commit, `index.js:1094-1108`), so a refused mode never touches a folder.

### Mode values

`mode` is one of `'automatic'`, `'semi-automatic'`, `'guided'`, validated in `createJob` (library) as well as at the route. The route accepts an optional `mode` (default `'automatic'`), refusing anything else with 400 `ERR_INVALID_REQUEST` `mode must be automatic, semi-automatic or guided`; `createJob` refuses the same with `ERR_INVALID_REQUEST`. `'manual'` (the parent spec's name) is dropped. A job without `mode` derives as `'automatic'`; any other recorded value (e.g. `'manual'` from a library call) runs as Automatic and its badge shows the recorded text.

**Workflow listing.** `listWorkflows` today strips `doc` (`index.js:884-886`), so the browser cannot see the markers. Each valid listed workflow gains `modes`, the modes it can run (`['automatic', 'guided']` plus `'semi-automatic'` when it has a `"live": "creative"` phase), computed on the server; the picker reads only that.

## Workflow format

A phase may carry `"live"`:

- `"creative"`: allowed on `author` and `brainstorm` phases.
- `"on-request"`: allowed on `author` phases (including `test: true`).
- Refused on `review`, `per-task` and `human` phases, and any other value refused, through `workflows.js`'s normal per-phase validation (an invalid file is listed invalid, as today).

`feature.json` gets `"live": "creative"` on `brainstorm`; `troubleshooting.json` on `investigate`. `createJob` records the pipeline (with `live`) on `job-created` as today, so a later edit of the file does not change a running job.

## Live attempts

**Engine shape (approach 1, user's pick).** A live attempt is a normal attempt with `live: true` on its `attempt-started` (or turned live later, see Live on request). Everything else about attempts (one `attempt-ended`, result validation, caps, Retry, accounting, Inspect, retrospective) stays as it is.

**Runner exemptions for a live attempt** (`src/superagent/runner.js`):
- No nudge and no failure when its turn goes idle without a result (today: one nudge, then `turn-cap`/`no-result`, `runner.js:6-9`, `:330-334`). The attempt finishes only when a turn ends with a `result.json` present, and validation still runs: an invalid result is reported back into the chat as today's invalid-result nudge text, without counting toward a failure.
- No stall failure (today `limits.stallMinutes`, `runner.js:370-372`).
- No `maxTurns` passed to a session launched live.
- Permission asks are not denied. Every worker session keeps `interceptEveryPermission` (so launched-live and promoted sessions behave the same); while an attempt is live the runner's interceptor (`runner.js` `onApprovalRequest`, today always deny) allows what the job's `workerPermissionMode` would auto-allow (`AUTO_ALLOW_MODES`, `src/permissions.js:23`) except `AskUserQuestion`, and returns no decision for the rest, so `AskUserQuestion` and any other ask reach the user through the normal approval path.

**Result shapes** (my call; the schema is `status` `done|blocked|failed` with `question` only on `blocked`, `results.js:35`, `:527-540`). For an attempt that is live (launched live or promoted):
- `done` ends it as today.
- `blocked` with a `question` is invalid (the user is in the chat; the invalid-result text says to ask them there), reported back into the chat without counting toward a failure.
- `blocked` without a question, or `failed` (e.g. user and investigator agree the bug cannot be reproduced): see Failure policy.

**Failure policy** (my call). Precedence is decided before caps, routing and back-off:
- A **creative** live attempt that ends `blocked`/`failed` sends the job straight to `stuck` (`why: 'live-ended'`, the worker's summary as detail): no router call, no automatic retry, since the user was present when it gave up. Retry on that stuck job starts a new live attempt.
- A **promoted on-request** attempt's final result is judged exactly as its phase judges any result (e.g. an on-request tester's failing report still routes a fix task through test routing, `sequencer.js:221-228`).
- When the chat is gone (session removed, or reconcile after a restart), a live attempt is classified once, the same way on both paths: a valid result on disk finishes it by the rules above (done is done; blocked/failed follow the policy for the attempt's kind); a missing, unparseable or invalid result ends it `interrupted` (never a failure, so it touches no cap, routing or back-off, since there is no chat left to correct it in), and the next launch follows Which launches are live.
- Spend guards still apply: the supervisor's `budgetCheck` hook runs for a live launch as for any other. Only the concurrency limit exempts live attempts (Concurrency, below).

**Which launches are live** (my call, except where marked). A launch of a `"live": "creative"` phase is live in Semi-Automatic and Guided whatever its purpose: the first attempt, a recovery after restart, a Retry, and the revise attempt after a Guided checkpoint's Send feedback (user's decision: live, so the author can ask for more context; the note is on its card and the user gets a new Your turn). A promoted on-request attempt does not carry its promotion forward: its recovery or Retry launches unattended again (with `previousAttemptId`) and may request live again.

**Server: a live capability, not "not watch-only"** (Codex review). Today `isWatchOnly` (`src/server.js:64-79`) gates the session actions, `DELETE /api/sessions/:id` (`src/routes/sessions.js:176-182`) and the ws input types (`src/ws-input.js`), and the session-action dispatcher also exposes rewind and force-idle (`src/routes/session-actions.js`), which would create an ordinary session in the worker's folder or change the idle state the runner judges completion by (`runner.js:366-367`). So supervisor ownership stays as it is, and a live attempt's session gains an explicit allowlist, applied to HTTP and ws alike: ws `input`, `queue-remove`, `queue-reorder`, `queue-send-now`, approval decisions and `interrupt` (user decision 2026-11-30: an interrupted live turn ends without a result.json, which the runner ignores). Approval decisions are allow-once in a live session, `alwaysAllow` is ignored (user decision 2026-11-30). Everything else stays refused with 403 / `cockpit:watch-only` as today: `DELETE`, rewind, force-idle, `delegate`, and every other session action. The attach-token gate and the existing `/?attach=` flow open it.

**Tab capability.** A chat tab sets watch-only from the session summary and on a refusal (`public/app.js:2441`, `:2710-2730`), so a tab opened before promotion would stay read-only. The session summary at attach and reconnect carries `live: true|false`, and the server pushes a `{ type: 'cockpit:capabilities', live }` frame when an attempt becomes live or ends; the tab applies it to the composer, the queue panel and the approval controls.

**Job state while live.** The job stays `running` with the live attempt in flight. The Superagent tab and the bell show a **Your turn** entry for it ("Your turn: concept"), keyed per attempt as `superagent:<jobId>:live:<attemptId>` (the browser treats `superagent:` keys as opaque, so it sits beside the existing `superagent:<jobId>:<needsYouSeq>`). The feed (`src/superagent/notifications.js:12-24`, today filtering a needs-you type whitelist and keying by `needsYouSeq`) and `view-model.js` gain explicit `your-turn` and `checkpoint` entry types with their own copy, shared by the bell and the job pane. A Your turn entry appears only once the attempt has a session (`attempt-session` recorded), so it is always attachable; it notifies once and goes away when the attempt ends.

**Your turn card** (job pane): the phase name, why it is the user's turn (creative stage, or the worker's live request reason), **Open session** (the `/?attach=` flow Inspect already uses for a live attempt) and **Hand over**.

**Hand over.** `POST /api/superagent/jobs/:id/attempts/:attemptId/hand-over` (no body) sends the worker a fixed message asking it to write its outputs and `result.json` now (through `registry.sendInput`, so it queues behind a running turn), then records `attempt-handover { attemptId }`. Sending first means a failed send records nothing and the user can press it again; a send whose record then fails at worst lets a later press send a second, harmless copy. One per attempt: a repeat returns 200 `{ alreadyRequested: true }` and sends nothing. It runs on the job's chain (`withJob`), ordered against the tick and Stop. 409 `ERR_INVALID_STATE` if the attempt is not live and in flight. Completion is unchanged: the runner judges only at idle with an empty queue (`runner.js:366`), so any queued hand-over or user input runs before the result is judged; Stop closes the session and queued input is dropped with it. The worker may also publish on its own, and the live prompt tells it to do so when the user says they are done.

**Concurrency.** A live attempt does not count toward `maxConcurrentSessions`, and a creative live launch is not held back by it either (an on-request phase is, until promoted): it can wait on the user for hours, and the parent spec already reserves room for interactive work (parent spec, "maxConcurrentSessions").

**Restart.** A Cockpit restart with no result on disk ends the live attempt as `interrupted` (reconcile, as today). The next launch of a creative phase is a live recovery attempt (`recovery: true`, `previousAttemptId`). Its card carries the previous attempt's transcript path when the transcript index finds exactly one (`src/superagent/transcripts.js`), else says the transcript is not available and the worker starts from the artifacts and any `handoff.md`; the Your turn entry reappears for it.

**Prompts** (my call; Codex found the contradictions). The job card gains `live: true` (and, for a promoted attempt, the reason), and `contract.md` gains a live-attempt section: the user is present and can be asked anything directly; work with them; publish the result when they say they are done or on Hand over; never publish a `blocked` question. `contract.md`'s current "ask never blocks" line (`:56`) and the on-request offer (write `live-request.json`, below) are stated per mode. Built-in role prompts that contradict a live chat get a branch keyed on the card's `live` field:
- `brainstormer.md`: no `questions` batches, no `exchanges`, no brief headings; write the brief with the user, publish `questions: []`.
- `investigator.md` (`:12` tells workers to publish a blocked question): in a live attempt, ask the user in the chat.
- `spec-writer.md` (`:8` always carries the brief's unattended headings forward): only when the card says the brainstorm ran unattended.
- `tester.md` / `verifier-tester.md`: none needed (no built-in test phase is on request).

User-folder and project prompt overrides apply as today; `custom-flow`'s own prompts are the user's to adjust (its `playtest` prompt should say when to write `live-request.json`).

### The Feature brainstorm, live

In Semi-Automatic and Guided, Feature's brainstorm runs as one live attempt by the brainstormer. It keeps purpose `ask` with `final: true`, writes `brief.md` and publishes `done` with `questions: []`, which is exactly the result the reducer already advances on (`store.js:265`). A non-empty `questions` is an invalid result for a live brainstorm, so the stand-in branch in `sequencer.js`'s `brainstormTurn` is never reached. No stand-in runs and `limits.brainstormExchanges`/`brainstormTokens` do not apply. The brief headings rule (`BRIEF_HEADINGS`, `src/superagent/results.js:32`: `## Assumptions made for you`, `## Your answers`) and the matching rule on the first spec that reads `brief` apply only when the brainstorm ran unattended; a live brief has no heading requirement. `brainstormLog(job)` returns `[]` for a live brainstorm.

### Live on request

In Semi-Automatic and Guided, a worker on a `"live": "on-request"` phase that hits something the user could solve writes **`live-request.json`** (`{ "reason": "..." }`, 1-1000 characters) in its attempt directory, not a `result.json`, and ends its turn. A separate file keeps the request out of every result consumer (live finish, reconcile, session removal, `results.js:836`), so no crash window can turn a request into a failed result (Codex review). At a turn end with `live-request.json` present, no `result.json`, and the attempt not yet live, the runner appends `attempt-live { attemptId, reason }` (deriveJob ignores a second one) and from then treats the attempt as live (no nudge, no stall, interceptor stops denying). The file stays for the record; a turn end that finds it on an already-live attempt does nothing. Promotion happens only when the result read finds no `result.json` at all (an unparseable one is a result, judged as usual). Because the job card was the session's first message, the runner then sends the worker one message saying the user is joining and restating the live rules (ask directly, publish when they say they are done, never a `blocked` question). The worker stays in the same session; the user opens it, they sort it out together, and the attempt ends with the worker's next `result.json`. If both files exist, `result.json` wins and the request is ignored (logged). On restart before `attempt-live` landed, the attempt is reconciled like any attempt without a result (`interrupted`) and relaunches unattended. In Automatic, the prompt does not offer `live-request.json` and the runner ignores the file (the normal nudge applies).

**Launch options for on-request phases** (my call). `maxTurns` and `interceptEveryPermission` are fixed at `createSession` (`runner.js:570-574`, `src/session.js:175`, `:342`), and whether `maxTurns` counts per turn or across a streaming-input session is unverified (`docs/superpowers/plans/2026-11-03-superagent-p2-core-runner.md:65`). So: the session keeps `interceptEveryPermission`, and the runner's interceptor stops denying once the attempt is live (as above). The SDK's own doc ("Maximum number of conversation turns before the query stops", `sdk.d.ts`) does not settle whether a streaming session's count resets per user message, so on-request phases in Semi-Automatic and Guided launch without `maxTurns`; the stall check still guards the unattended part. In Automatic they keep it.

## Guided checkpoints

**Stages.** A stage is an `author` or `brainstorm` phase together with the `review` phase that targets its output when that review comes directly after it; a `per-task` phase is one stage; each other phase (including a review that does not directly follow its author, which workflow validation allows, `workflows.js:154-172`) is its own stage. The checkpoint comes after the stage's last phase completes.

**Which checkpoints take feedback** (my call). Send feedback is offered after an author(+review) stage and after the per-task stage. Any other stage shape (a standalone review) gets a Continue-only checkpoint. Inside a Give feedback round, the task-writing stage's checkpoint is also Continue-only: the checkpoint comes before `load-round-tasks` (only `perTaskAction` emits it, `sequencer.js:544`), so the tasks are appended after Continue, but accepting feedback there would need the no-change baseline to use the feedback round's artifact paths and `sameAsBaseline` to cover `feedback-*` purposes, and neither exists. Feedback on those tasks is given at the implement checkpoint instead.

**No checkpoint** after:
- a stage that is a single live attempt with no review after it (Hand over was the sign-off);
- the `test: true` phase (ready-to-try follows it and already has Give feedback);
- the `human` phase.

For Feature that is: brainstorm (live, none), spec + spec-review (checkpoint), plan + plan-review (checkpoint), implement (checkpoint), test (none), accept. For `custom-flow`: concept (live, none), spec (live) + spec-review (checkpoint), build-plan + review (checkpoint), build (checkpoint), playtest (none), accept.

**Durable identity** (Codex review). By the next `nextAction` the cursor has already moved: a done author or brainstorm attempt advances `phaseIndex` inside `attempt-ended` (`store.js:264-265`), a review or per-task phase inside `phase-completed` (`store.js:333-336`). So `deriveJob` records the pending checkpoint at that same boundary: for a Guided job, whenever one of those advances completes a phase that ends a stage needing a checkpoint, it sets `job.checkpoint = { phase, visit, feedback: true|false }` (the stage's last phase and its visit). `nextAction` returns `needs-you` with reason `checkpoint` and `detail: { phase, visit, feedback, artifacts }` (the stage's output keys) while `job.checkpoint` is set, before anything else for that job, including the supervisor's task-loading step (`loadTasksStep`, `index.js:390`) and test routing. The supervisor appends that `needs-you`, whose `seq` becomes the checkpoint's `needsYouSeq`.

A feedback round's re-entry (`feedback-routed`) and test routing (`test-routed`) re-enter phases at a new visit, so their stages get checkpoints again, as a fresh pass would.

**The checkpoint box** (needs-you pane): the stage name, chips for its artifacts (opening the existing artifact modal), and **Continue**; when `feedback` is true, also a feedback text area and **Send feedback**. A revise that changed nothing shows its `unchanged` reason (below).

**Continue.** `POST /api/superagent/jobs/:id/checkpoint` with `{ needsYouSeq, action: 'continue' }` appends `checkpoint-continued { phase, visit, forNeedsYouSeq }`, which clears `job.checkpoint` and sets the job running.

**Replay safety.** Both response events carry `forNeedsYouSeq`, and `deriveJob` applies one only when `job.checkpoint` matches its `phase`/`visit` and `forNeedsYouSeq` equals `job.needsYouSeq`; otherwise it is ignored. An append that rejects after landing and is retried therefore never advances the cursor twice or appends a second task. Both actions run on the job's chain (`withJob`), ordered against the tick and Stop.

**Send feedback.** The same route with `{ needsYouSeq, action: 'feedback', text }` (1-4000 characters after trim; 400 `ERR_INVALID_REQUEST` when `feedback` is false for this checkpoint) appends `checkpoint-feedback { phase, visit, forNeedsYouSeq, text }`, which clears `job.checkpoint` and re-enters the stage at a new visit:
- an author (+ review) stage: `phaseIndex` goes back to the author phase and the author and review phases get `visits + 1`. The author runs a revise attempt of its own outputs with the note on its card (as `checkpointNote`, like `retryNote` today), live when the author phase is `"live": "creative"` (user's decision); the review loop then runs again with a fresh round cap.
- the per-task stage: one task is appended carrying the note (the same shape `feedback-routed` appends for its `fix` route, with `origin: 'checkpoint'`) and the per-task phase gets `visits + 1`. My call: the task is built like `buildFixTask` (`sequencer.js:233`): id `C-<needsYouSeq>` (task ids matching `C-<digits>` become reserved in `parseTasks`; an older log that already has the id gets a `-2`, `-3`... suffix), the note as its acceptance, `repos` set to every repo of the job (not just `primary`, so a multi-repo job does not point the implementer at the wrong one), empty `verify`.

**Fresh caps and fresh files** (my call, sharpened by Codex). Visits alone do not reset anything: `attemptsFor` scopes by phase, task and feedback round, not visit (`sequencer.js:46-60`), so an old `approve` would complete the review loop at once. And the review machinery derives findings, response and revision file paths from round numbers (`prompts.js:165-228`), so restarting rounds at 1 would reuse the previous visit's files. So each `checkpoint-feedback` opens a **checkpoint round** `c` for the stage (1, 2, ...), handled like a feedback round:
- it is part of `attemptsFor`'s scope key, so attempt caps, review rounds, repeated-error and back-off start fresh, and the earlier attempts drop out of scope while staying in the record and the view;
- review findings, responses and revision evidence for the stage go under a checkpoint-round-specific path, so nothing from an earlier visit is read as current;
- the previous visit's artifacts (the stage's outputs as they stand) are inputs to the revise; earlier review files are not.

**No-change revise.** The supervisor hashes the stage author's outputs as they stand when Send feedback is accepted and records them on `checkpoint-feedback` (`baseline`), so the comparison point is what the user actually looked at, including any review fix, and survives a restart. The revise's outputs are hashed (SHA-256, as `attempt-ended.outputs` already does for required outputs) and compared with that baseline. Identical outputs are valid only with an `unchanged` field in the result (1-1000 characters, why nothing needed changing); without it the result is invalid ("you were given feedback but did not change the file"). The next checkpoint box shows the reason.

The job comes back to the same checkpoint when the stage completes again. No cap on checkpoint feedback rounds.

`needsYouSeq` is required on both actions; a stale one is refused 409 `ERR_INVALID_STATE` before appending, as `answerQuestion`/`retryJob` do. Missing or unknown `action` and bad `text` are 400 `ERR_INVALID_REQUEST`. A checkpoint is answerable (not terminal) and appears in the bell like other needs-you entries.

## New job modal

`+ New job` opens `#superagentNewJobModal`; the left pane keeps the heading, `+ New job`, Settings and the job list. The modal holds, top to bottom: the mode picker, Idea (multi-line text area, taller than today's `rows = 4`, vertically resizable), Title, primary folder with Browse and In place, + Add folder, Workflow select with its description and notes, Commit tests, and Cancel / Create job. All existing field behaviour (`public/superagent-view.js:149-330`: the workflow refetch on folder change, the stale-response guard, invalid-workflow notes, in-place notes) is moved, not rewritten. The form is still built once, so closing and reopening the modal keeps the draft; a successful create closes and resets it, as the inline form resets today.

**Mode picker.** A port of the "Inline icon cards" variant (`compact-icon`) from `C:\workspace\codex\sliding-radio-button\` (`modes.js`, `styles.css`) into `public/superagent-mode-picker.js`: a `role="radiogroup"` of three labelled radio inputs, each card an icon (↯ Automatic, ◈ Semi-Automatic, ◎ Guided), the name and a one-line description ("Runs automatically. Asks only when blocked." / "Asks during creative stages like brainstorming and ideation." / "Pauses after each stage for feedback."), with a sliding highlight positioned from the checked card's offsets by a `ResizeObserver`, and transitions only after the first layout (the reference's `ready` class). Its colours map to Cockpit's existing theme variables so it works in light and dark. Keyboard behaviour comes from the native radios. Default: Automatic, on every open after a create.

The picker re-checks the selected workflow's `modes` (Workflow listing above): when it lacks `'semi-automatic'`, that card is disabled with its tooltip, and a selected Semi-Automatic falls back to Automatic.

**Mode on the job.** A small badge with the mode's icon and name on each job row and in the job pane header.

## Constraints

- Plain Node and vanilla ES modules, no bundler; `public/` modules dependency-injected by import as today.
- `events.jsonl` is append-only and derived by `deriveJob`; new events (`attempt-live`, `attempt-handover`, `checkpoint-continued`, `checkpoint-feedback`) must be idempotent under replay like the existing ones (`store.js`, e.g. `feedback-given`'s guards) and are added to `EVENT_TYPES` (`store.js:26`).
- Jobs created before this keep working unchanged (`mode` absent means Automatic, pipeline phases without `live` are unattended).
- `auto` mode does not route Bash through `canUseTool` (CLAUDE.md), so in a live session Bash runs without asks, exactly as in a normal Cockpit session.
- Tests: `npm test` must stay fast and offline; the sequencer, store, results and route changes are unit-testable with scripted workers as the existing superagent suites do. The modal and picker are client DOM, hand-verified (no jsdom), with any pure helpers unit-tested.

## Approaches considered

1. **Mode as a job-level rule read by the sequencer and runner (picked).** Live attempts are flagged attempts; Guided adds a checkpoint gate in `nextAction`. Changes are spread across sequencer, runner, server and view but each is small, and the recorded pipeline stays as the workflow file wrote it.
2. **Compile the mode into the pipeline at creation** (a `live-author` kind, inserted `checkpoint` phases). Rejected: `feedbackShape` locates per-task, test and human by position (`feedback.js:18-27`), so inserted phases break Give feedback for Guided jobs, and validation would have to allow phases no one wrote.
3. **Keep live work outside the job** (a plain chat before `createJob`, its brief passed as the idea). Rejected: covers only a first phase, not `custom-flow`'s `spec`, live on request, or Guided.

## Left to the builder

- Event field details beyond those named, internal function names and module split.
- How the runner tells "live" from "unattended" internally, and how the live-request `result.json` is moved aside.
- Exact copy for the live-attempt `contract.md` section, the Hand over message and tooltips.
- Exact styling of the picker, modal, badge, Your turn card and checkpoint box within the existing stylesheets.
- `CLAUDE.md`, `tests/README.md` and `backlog.md` updates (the backlog entry for manual mode is replaced by this).
