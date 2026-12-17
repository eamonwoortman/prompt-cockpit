// Milestone-2 and default-pipeline (brainstorm) integration: createSuperagent
// driven by tick() with scripted fake workers (tests/superagent-helpers.mjs
// scriptedWorker) that write their outputs into the ledger and commit real
// code files in the job's worktrees. One origin
// repo (plus one additional repo) is shared by the whole file; each test gets
// its own store, registry state and job branch.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import * as registry from '../src/session-registry.js';
import { HOLD, IDLE, MIN, T0, deferred, ev, initRepo, missingTranscripts, scriptedWorker, sessionFactory, tempDir } from './superagent-helpers.mjs';
import { createSuperagentStore } from '../src/superagent/store.js';
import { MILESTONE_2_PIPELINE, createSuperagentConfig, defaultConfig } from '../src/superagent/config.js';
import { brainstormLog, testOverrideOffer } from '../src/superagent/sequencer.js';
import { jobDetail } from '../src/superagent/view-model.js';
import { ANSWER_TAGS, artifactPaths } from '../src/superagent/results.js';
import { createSuperagent, pipelineRoles } from '../src/superagent/index.js';
import { workflowsDir } from '../src/superagent/workflows.js';
import { ROUTER_SYSTEM_PROMPT } from '../src/superagent/router.js';
import { HAND_OVER_TEXT } from '../src/superagent/prompts.js';

const quiet = () => {};
// The slowest test takes about 10s; a hung git call fails the test instead of the suite.
const TEST_TIMEOUT_MS = 120_000;
const shared = {};

before(async () => {
  shared.root = await tempDir('sa-pipe-');
  shared.repo = path.join(shared.root, 'repo');
  shared.lib = path.join(shared.root, 'lib');
  await initRepo(shared.repo);
  await initRepo(shared.lib);
});

after(() => fs.rm(shared.root, { recursive: true, force: true }).catch(() => {}));

const task = (id, over = {}) => ({ id, title: `Task ${id}`, repos: ['primary'], dependsOn: [], acceptance: `${id} works`, verify: '', ...over });
// The dependent task is listed first, so only dependsOn keeps T2 waiting.
const TWO_TASKS = [task('T2', { dependsOn: ['T1'] }), task('T1', { verify: 'npm test' })];

const approve = ({ publish }) => publish({ verdict: 'approve', findings: [] });
// Task work needs a code commit in one of the task's repos; the content is
// new on every attempt, so the commit is never empty.
const codeFiles = (card) => ({ [`src/${card.taskId}.js`]: `// ${card.purpose} ${card.attemptId}\n` });
const publishCode = (fields = {}) => ({ card, publish }) => publish(fields, { files: codeFiles(card) });

// Every purpose's minimal valid answer; tests override by purpose or by
// `${phaseId}:${purpose}`.
function handlersWith(over = {}) {
  return {
    'spec:author': ({ publish }) => publish(),
    'plan:author': ({ publish }) => publish({}, { content: { tasks: JSON.stringify(TWO_TASKS, null, 2) } }),
    review: approve,
    'task-review': approve,
    implement: publishCode(),
    test: ({ publish }) => publish(),
    ...over,
  };
}

async function harness({ handlers = handlersWith(), onMessage = null, limits = null, defaults = {}, projects = null, router: firstRouter, budgetCheck, commitOutputs = false, transcripts = missingTranscripts() } = {}) {
  registry._reset();
  const root = await fs.mkdtemp(path.join(shared.root, 'h-'));
  const configFile = path.join(root, 'config.json');
  const fileDefaults = { ...defaults, ...(limits ? { limits } : {}) };
  await fs.writeFile(configFile, JSON.stringify({ allowUnattendedWorkers: true, ...(Object.keys(fileDefaults).length > 0 ? { defaults: fileDefaults } : {}), ...(projects ? { projects } : {}) }));
  const jobsRoot = path.join(root, 'jobs');
  const worktreesRoot = path.join(shared.root, 'worktrees');
  const clock = { t: T0 };

  async function build(router = firstRouter) {
    const store = createSuperagentStore({ rootDir: jobsRoot, now: () => clock.t, logImpl: quiet });
    const config = createSuperagentConfig({ filePath: configFile, home: root });
    await config.load();
    const factory = sessionFactory(registry);
    const worker = scriptedWorker({ factory, handlers, onMessage, commitOutputs });
    const sa = createSuperagent({
      registry: factory.registry,
      store,
      config,
      worktreesRoot,
      now: () => clock.t,
      setIntervalImpl: () => 'timer',
      clearIntervalImpl: () => {},
      stopTickDeadlineMs: 20,
      logImpl: quiet,
      platform: 'linux',
      workflowDirs: { builtin: workflowsDir(), global: path.join(root, 'workflows') },
      transcripts,
      ...(router === undefined ? {} : { router }),
      ...(budgetCheck === undefined ? {} : { budgetCheck }),
    });
    const events = (jobId) => readFileSync(path.join(jobsRoot, jobId, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const h = {
      root, clock, store, factory, worker, sa, events,
      started: (jobId, phase) => events(jobId).filter((e) => e.type === 'attempt-started' && e.dir && (phase === undefined || e.phase === phase)),
      ended: (jobId) => events(jobId).filter((e) => e.type === 'attempt-ended'),
      // One tick per step, the clock moved past any back-off (max 5 minutes)
      // but well inside the 20-minute stall deadline.
      async drive(jobId, until = (job) => job.state !== 'running', maxTicks = 60) {
        for (let i = 0; i < maxTicks; i++) {
          if (until(store.get(jobId), events(jobId))) return store.get(jobId);
          clock.t += 6 * MIN;
          await sa.tick();
        }
        if (until(store.get(jobId), events(jobId))) return store.get(jobId);
        const tail = events(jobId).slice(-6).map((e) => JSON.stringify(e)).join('\n');
        throw new Error(`job ${jobId} did not reach the expected state in ${maxTicks} ticks; worker errors: ${worker.errors.map(String).join('; ')}\n${tail}`);
      },
      async restart({ router } = {}) {
        registry._reset();
        return build(router);
      },
    };
    return h;
  }
  return build();
}

const createJob = (h, over = {}) => h.sa.createJob({ title: 'Add hello', idea: 'Add a hello endpoint.', primaryRepo: shared.repo, fixture: 'milestone-2', ...over });
const steps = (started) => started.map((e) => [e.phase, e.task, e.purpose, e.role]);
const loopSteps = (started) => started.map((e) => [e.purpose, e.round, e.final]);
const lastEvent = (type) => (job, events) => events.at(-1).type === type;
const launchedIn = (phase, task) => (job, events) => events.some((e) => e.type === 'attempt-started' && e.dir && e.phase === phase && (task === undefined || e.task === task));
const endOf = (h, jobId, attemptId) => h.ended(jobId).find((e) => e.attemptId === attemptId);

const FF_ORDER = ['spec', 'spec-review', 'plan', 'plan-review', 'implement'];
const FF_ROLES = { spec: 'spec-writer', plan: 'planner' };

// Puts a fresh job at `phaseId` without running workers for the phases
// before it (the happy path runs them for real): the earlier artifacts are
// written in one go and the earlier phases are recorded as synthetic done
// attempts (dir null, so h.started() leaves them out) and completions.
async function fastForward(h, job, phaseId, { tasks = TWO_TASKS } = {}) {
  const wt = job.repos.find((r) => r.id === 'primary').worktree;
  const paths = artifactPaths(job);
  const upTo = FF_ORDER.indexOf(phaseId);
  const files = { [paths.spec]: '# spec\n' };
  if (upTo > FF_ORDER.indexOf('plan')) Object.assign(files, { [paths.plan]: '# plan\n', [paths.tasks]: JSON.stringify(tasks, null, 2) });
  for (const [rel, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(wt, ...rel.split('/'))), { recursive: true });
    await fs.writeFile(path.join(wt, ...rel.split('/')), text);
  }
  for (const phase of FF_ORDER.slice(0, upTo)) {
    if (FF_ROLES[phase]) {
      const attemptId = randomUUID();
      await h.store.append(job.jobId, { type: 'attempt-started', attemptId, phase, task: null, role: FF_ROLES[phase], model: 'claude-opus-5-5', n: 1, recovery: false, previousAttemptId: null, dir: null, purpose: 'author', round: null, final: false });
      await h.store.append(job.jobId, { type: 'attempt-ended', attemptId, outcome: 'done', summary: 'fast-forwarded', commits: [] });
    } else {
      await h.store.append(job.jobId, ev.phaseCompleted(phase, 1));
    }
  }
  assert.equal(h.store.get(job.jobId).phaseId, phaseId);
}

const BLOCKER = { id: 'B1', severity: 'blocker', text: 'the spec omits error handling' };
const MAJOR = { id: 'M1', severity: 'major', text: 'name the config file' };
const EVIDENCE = 'src/app.js:12 throws on a missing file';
const changes = (finding) => ({ publish }) => publish({ verdict: 'changes', findings: [finding] });
const decline = (finding) => ({ publish }) => publish({ findings: [{ ...finding, disposition: 'declined: out of scope' }] });
const failedTest = (summary, findings) => ({ status: 'failed', artifacts: [], summary, question: null, findings });

test('milestone-2 happy path: spec to accept with two dependent tasks', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const h = await harness();
    const job = await createJob(h);
    const parked = await h.drive(job.jobId);
    assert.deepEqual(h.worker.errors, []);
    assert.deepEqual([parked.state, parked.reason], ['needs-you', 'ready-to-try']);

    const started = h.started(job.jobId);
    assert.deepEqual(steps(started), [
      ['spec', null, 'author', 'spec-writer'],
      ['spec-review', null, 'review', 'spec-reviewer'],
      ['plan', null, 'author', 'planner'],
      ['plan-review', null, 'review', 'plan-reviewer'],
      ['implement', 'T1', 'implement', 'implementer'],
      ['implement', 'T1', 'task-review', 'task-reviewer'],
      ['implement', 'T2', 'implement', 'implementer'],
      ['implement', 'T2', 'task-review', 'task-reviewer'],
      ['test', null, 'test', 'tester'],
    ]);
    assert.deepEqual(started.filter((e) => e.purpose === 'review' || e.purpose === 'task-review').map((e) => e.round), [1, 1, 1, 1]);
    assert.ok(h.ended(job.jobId).every((e) => e.outcome === 'done'), 'every attempt is done');

    // T2 (dependsOn T1) only starts after T1's task review ended.
    const evs = h.events(job.jobId);
    const t1Review = started.find((e) => e.task === 'T1' && e.purpose === 'task-review').attemptId;
    const t1ReviewEnd = evs.findIndex((e) => e.type === 'attempt-ended' && e.attemptId === t1Review);
    const t2Start = evs.findIndex((e) => e.type === 'attempt-started' && e.task === 'T2');
    assert.ok(t1ReviewEnd > 0 && t2Start > t1ReviewEnd);

    assert.deepEqual(evs.filter((e) => e.type === 'tasks-loaded').map((e) => e.tasks.map((t) => [t.id, t.dependsOn])), [[['T2', ['T1']], ['T1', []]]]);
    assert.deepEqual(parked.completions.map((c) => [c.phase, c.visit, c.unresolved]), [['spec-review', 1, []], ['plan-review', 1, []], ['implement', 1, []]]);

    const cards = h.worker.cards();
    const t1Impl = h.worker.log.find((e) => e.card.taskId === 'T1' && e.card.purpose === 'implement');
    assert.deepEqual(t1Impl.body.evidence.checks, [{ cmd: 'npm test', exit: 0 }]);
    const t1ReviewCard = cards.find((c) => c.taskId === 'T1' && c.purpose === 'task-review');
    assert.deepEqual(t1ReviewCard.taskCommits, t1Impl.body.evidence.commits);
    assert.deepEqual(cards.find((c) => c.taskId === 'T2').effectiveTasks.map((t) => t.id), ['T2', 'T1']);
    assert.match(cards.find((c) => c.purpose === 'test').outputs.testReport, /test-report\.md$/);

    const accepted = await h.sa.accept(job.jobId);
    assert.equal(accepted.state, 'done');
    assert.equal(registry.list().length, 0);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('a reviewer that always answers changes stops at the cap: 3 reviewers, 3 fixes, the last final, then the next phase', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const h = await harness({ handlers: handlersWith({ review: changes(MAJOR), fix: decline(MAJOR), 'plan:author': () => HOLD }) });
    const job = await createJob(h);
    await fastForward(h, job, 'spec-review');
    const got = await h.drive(job.jobId, launchedIn('plan'));
    assert.deepEqual(h.worker.errors, []);

    assert.deepEqual(loopSteps(h.started(job.jobId, 'spec-review')), [
      ['review', 1, false], ['fix', 1, false], ['review', 2, false], ['fix', 2, false], ['review', 3, false], ['fix', 3, true],
    ]);
    assert.ok(h.started(job.jobId, 'spec-review').every((e) => e.role === (e.purpose === 'review' ? 'spec-reviewer' : 'spec-writer')));
    assert.equal(h.started(job.jobId).filter((e) => e.purpose === 'verify').length, 0, 'no blocker, no verifier');
    assert.deepEqual(got.completions.find((c) => c.phase === 'spec-review'), {
      phase: 'spec-review', visit: 1, unresolved: [{ ...MAJOR, status: 'declined' }], verification: [],
    });
    assert.deepEqual(steps(h.started(job.jobId).slice(-1)), [['plan', null, 'author', 'planner']]);

    const cards = h.worker.cards().filter((c) => c.phaseId === 'spec-review');
    const reviews = `.superpowers/superagent/${job.jobId}/artifacts/reviews`;
    assert.deepEqual(cards.map((c) => c.previousFindings), [null, `${reviews}/spec-review-r1.md`, `${reviews}/spec-review-r1.md`, `${reviews}/spec-review-r2.md`, `${reviews}/spec-review-r2.md`, `${reviews}/spec-review-r3.md`]);
    assert.ok(cards.every((c) => c.target === artifactPaths(job).spec));
    assert.deepEqual(cards.map((c) => c.final), [false, false, false, false, false, true]);
    await h.sa.stop();
  } finally { registry._reset(); }
});

async function contestedRun(verified) {
  const h = await harness({
    handlers: handlersWith({
      review: changes(BLOCKER),
      fix: decline(BLOCKER),
      verify: ({ card, publish }) => publish({ verified: card.contested.map(({ id }) => ({ id, verified, evidence: EVIDENCE })) }),
      'plan:author': () => HOLD,
    }),
  });
  const job = await createJob(h);
  await fastForward(h, job, 'spec-review');
  const got = await h.drive(job.jobId, (j, events) => j.state !== 'running' || launchedIn('plan')(j, events));
  assert.deepEqual(h.worker.errors, []);
  assert.deepEqual(loopSteps(h.started(job.jobId, 'spec-review')), [
    ['review', 1, false], ['fix', 1, false], ['review', 2, false], ['fix', 2, false], ['review', 3, false], ['fix', 3, true], ['verify', null, false],
  ]);
  const verify = h.started(job.jobId, 'spec-review').at(-1);
  assert.equal(verify.role, 'verifier');
  const card = h.worker.cards().find((c) => c.purpose === 'verify');
  assert.deepEqual(card.contested, [{ id: 'B1', text: BLOCKER.text, disposition: 'declined: out of scope' }]);
  assert.deepEqual(card.outputs, { verify: `.superpowers/superagent/${job.jobId}/artifacts/reviews/spec-review-verify.md` });
  return { h, job, got, verify };
}

test('a contested blocker at the cap reaches the verifier; verified:false proceeds as disputed-not-verified', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const { h, job, got } = await contestedRun(false);
    assert.equal(got.state, 'running');
    assert.deepEqual(got.completions.find((c) => c.phase === 'spec-review'), {
      phase: 'spec-review',
      visit: 1,
      unresolved: [{ ...BLOCKER, status: 'disputed-not-verified' }],
      verification: [{ id: 'B1', verified: false, evidence: EVIDENCE }],
    });
    assert.deepEqual(steps(h.started(job.jobId).slice(-1)), [['plan', null, 'author', 'planner']]);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('a contested blocker the verifier confirms parks the job needs-you with the evidence', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const { h, job, got, verify } = await contestedRun(true);
    assert.deepEqual([got.state, got.reason], ['needs-you', 'question']);
    assert.deepEqual(got.detail, {
      kind: 'blocker',
      text: `The verifier confirmed blocker B1: ${BLOCKER.text}`,
      evidence: `B1: ${EVIDENCE}`,
      attemptId: verify.attemptId,
      phase: 'spec-review',
      task: null,
    });
    assert.equal(got.phaseId, 'spec-review');
    assert.equal(got.completions.some((c) => c.phase === 'spec-review'), false);
    assert.equal(h.started(job.jobId, 'plan').length, 0);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('an approve with an open blocker is invalid-result and is retried, bounded by attemptsPerPhase', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    // repeatedErrorStop above the cap, so the attempt cap is what stops it.
    const h = await harness({
      limits: { repeatedErrorStop: 3 },
      handlers: handlersWith({ review: ({ publish }) => publish({ verdict: 'approve', findings: [BLOCKER] }) }),
    });
    const job = await createJob(h);
    await fastForward(h, job, 'spec-review');
    const got = await h.drive(job.jobId);
    assert.deepEqual(h.worker.errors, []);

    const started = h.started(job.jobId);
    assert.deepEqual(loopSteps(started), [['review', 1, false], ['review', 1, false], ['review', 1, false]]);
    assert.deepEqual(started.map((e) => [e.recovery, e.previousAttemptId]), [[false, null], [true, started[0].attemptId], [true, started[1].attemptId]]);
    for (const e of started) {
      const end = endOf(h, job.jobId, e.attemptId);
      assert.deepEqual([end.outcome, end.reason], ['failed', 'invalid-result']);
      assert.match(end.signature, /approve is not allowed with an open blocker/);
    }
    assert.deepEqual([got.state, got.reason], ['needs-you', 'stuck']);
    assert.deepEqual([got.detail.phase, got.detail.task, got.detail.why, got.detail.lastReason], ['spec-review', null, 'attempt-cap', 'invalid-result']);
    assert.equal(got.completions.some((c) => c.phase === 'spec-review'), false);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('a task review loop: changes, fix, approve completes the task with both commits on the round-2 card; at taskReviewRounds the verifier path is the same', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const byTask = (handlers) => (ctx) => handlers[ctx.card.taskId](ctx);
    const h = await harness({
      handlers: handlersWith({
        'task-review': byTask({
          T1: (ctx) => (ctx.card.round === 1 ? changes(MAJOR)(ctx) : approve(ctx)),
          T2: changes(BLOCKER),
        }),
        fix: byTask({
          T1: publishCode({ findings: [{ ...MAJOR, disposition: 'fixed' }] }),
          T2: publishCode({ findings: [{ ...BLOCKER, disposition: 'declined: out of scope' }] }),
        }),
        verify: ({ publish }) => publish({ verified: [{ id: 'B1', verified: false, evidence: EVIDENCE }] }),
        test: () => HOLD,
      }),
    });
    const job = await createJob(h);
    await fastForward(h, job, 'implement', { tasks: [task('T1'), task('T2', { dependsOn: ['T1'] })] });
    const got = await h.drive(job.jobId, launchedIn('test'));
    assert.deepEqual(h.worker.errors, []);

    const t1 = h.started(job.jobId).filter((e) => e.task === 'T1');
    const t2 = h.started(job.jobId).filter((e) => e.task === 'T2');
    assert.deepEqual(loopSteps(t1), [['implement', null, false], ['task-review', 1, false], ['fix', 1, false], ['task-review', 2, false]]);
    assert.deepEqual(t1.map((e) => e.role), ['implementer', 'task-reviewer', 'implementer', 'task-reviewer']);
    assert.deepEqual(loopSteps(t2), [['implement', null, false], ['task-review', 1, false], ['fix', 1, false], ['task-review', 2, false], ['fix', 2, true], ['verify', null, false]]);
    assert.equal(t2.at(-1).role, 'verifier');
    assert.ok(t2[0].seq > t1.at(-1).seq, 'T2 starts after T1 completed');

    const body = (taskId, purpose) => h.worker.log.find((e) => e.card.taskId === taskId && e.card.purpose === purpose).body;
    const cards = h.worker.cards();
    const round2 = cards.find((c) => c.taskId === 'T1' && c.purpose === 'task-review' && c.round === 2);
    assert.deepEqual(round2.taskCommits, [...body('T1', 'implement').evidence.commits, ...body('T1', 'fix').evidence.commits]);
    assert.equal(round2.taskCommits.length, 2);
    const taskFiles = `.superpowers/superagent/${job.jobId}/artifacts/tasks`;
    assert.equal(round2.previousFindings, `${taskFiles}/T1-review-r1.md`);
    const t1Fix = cards.find((c) => c.taskId === 'T1' && c.purpose === 'fix');
    assert.deepEqual([t1Fix.target, t1Fix.task.id, t1Fix.previousFindings], [null, 'T1', `${taskFiles}/T1-review-r1.md`]);
    const t2Verify = cards.find((c) => c.taskId === 'T2' && c.purpose === 'verify');
    assert.deepEqual(t2Verify.outputs, { taskVerify: `${taskFiles}/T2-verify.md` });
    assert.deepEqual(t2Verify.contested, [{ id: 'B1', text: BLOCKER.text, disposition: 'declined: out of scope' }]);

    assert.deepEqual(got.completions.find((c) => c.phase === 'implement'), {
      phase: 'implement',
      visit: 1,
      unresolved: [{ ...BLOCKER, status: 'disputed-not-verified', task: 'T2' }],
      verification: [{ id: 'B1', verified: false, evidence: EVIDENCE, task: 'T2' }],
    });
    assert.equal(got.phaseId, 'test');
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('two test-failure cycles: a planner task F1 does not collide with the generated fix ids, each implement completion advances to test, a stale visit-1 phase-completed is ignored', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    let runs = 0;
    const h = await harness({
      handlers: handlersWith({
        test: ({ publish }) => {
          runs += 1;
          if (runs === 1) {
            return failedTest('2 tests fail', [
              { id: 'F1', severity: 'major', text: 'GET /hello returns 500' },
              { id: 'F2', severity: 'minor', text: 'the body lacks a newline' },
            ]);
          }
          if (runs === 2) return failedTest('1 test fails', [{ id: 'F1', severity: 'major', text: 'GET /hello still returns 500' }]);
          return publish();
        },
      }),
    });
    const job = await createJob(h);
    await fastForward(h, job, 'implement', { tasks: [task('F1')] });

    let got = await h.drive(job.jobId, lastEvent('test-routed'));
    assert.deepEqual([got.phaseId, got.visits.implement], ['implement', 2]);
    await h.store.append(job.jobId, ev.phaseCompleted('implement', 1));
    got = h.store.get(job.jobId);
    assert.deepEqual([got.phaseId, got.visits.implement], ['implement', 2], 'the stale visit-1 completion is ignored');
    assert.deepEqual(got.completions.filter((c) => c.phase === 'implement').map((c) => c.visit), [1]);

    got = await h.drive(job.jobId);
    assert.deepEqual(h.worker.errors, []);
    assert.deepEqual([got.state, got.reason], ['needs-you', 'ready-to-try']);

    const tests = h.started(job.jobId, 'test');
    assert.deepEqual(tests.map((e) => [e.n, e.recovery, e.previousAttemptId]), [[1, false, null], [2, false, null], [3, false, null]]);
    const fixIds = tests.slice(0, 2).map((e) => `F-${e.attemptId.slice(0, 8)}`);
    assert.deepEqual(got.tasks.map((t) => [t.id, t.origin, t.fromAttemptId]), [
      ['F1', 'plan', null],
      [fixIds[0], 'test', tests[0].attemptId],
      [fixIds[1], 'test', tests[1].attemptId],
    ]);
    assert.equal(got.tasks[1].acceptance, 'GET /hello returns 500\nthe body lacks a newline');
    assert.deepEqual(steps(h.started(job.jobId)), [
      ['implement', 'F1', 'implement', 'implementer'],
      ['implement', 'F1', 'task-review', 'task-reviewer'],
      ['test', null, 'test', 'tester'],
      ['implement', fixIds[0], 'implement', 'implementer'],
      ['implement', fixIds[0], 'task-review', 'task-reviewer'],
      ['test', null, 'test', 'tester'],
      ['implement', fixIds[1], 'implement', 'implementer'],
      ['implement', fixIds[1], 'task-review', 'task-reviewer'],
      ['test', null, 'test', 'tester'],
    ]);
    const evs = h.events(job.jobId);
    assert.equal(evs.filter((e) => e.type === 'test-routed').length, 2);
    const implementDone = evs.filter((e) => e.type === 'phase-completed' && e.phase === 'implement');
    assert.deepEqual(implementDone.map((e) => e.visit), [1, 1, 2, 3], 'the hand-appended stale event is the second');
    assert.deepEqual(got.completions.filter((c) => c.phase === 'implement').map((c) => c.visit), [1, 2, 3]);
    for (const done of [implementDone[0], implementDone[2], implementDone[3]]) {
      const next = evs.find((e) => e.seq > done.seq && e.type === 'attempt-started');
      assert.equal(next.phase, 'test', `implement visit ${done.visit} advances to test`);
    }
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('an additional-repo-only task completes with only an additional-repo commit; a test failure naming that repo routes a fix task whose repos include it', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    let implementRuns = 0;
    let tests = 0;
    const h = await harness({
      handlers: handlersWith({
        implement: ({ commit, publish }) => {
          if (++implementRuns > 1) return HOLD;
          const libSha = commit({ 'src/lib.js': 'export const hello = () => "hello";\n' }, 'lib: hello', 'lib');
          const body = publish();
          body.evidence.commits = [{ repo: 'lib', sha: libSha }];
          return body;
        },
        test: () => {
          tests += 1;
          return failedTest('lib test fails', [{ id: 'X1', severity: 'major', text: 'hello() throws', repo: 'lib' }]);
        },
      }),
    });
    const job = await createJob(h, { additionalRepos: [shared.lib] });
    assert.deepEqual(job.repos.map((r) => r.id), ['primary', 'lib']);
    await fastForward(h, job, 'implement', { tasks: [task('L1', { repos: ['lib'] })] });
    const got = await h.drive(job.jobId, (j, events) => (j.tasks ?? []).length === 2 && launchedIn('implement', j.tasks[1].id)(j, events));
    assert.deepEqual(h.worker.errors, []);

    const l1 = h.started(job.jobId).find((e) => e.task === 'L1' && e.purpose === 'implement');
    const l1End = endOf(h, job.jobId, l1.attemptId);
    assert.equal(l1End.outcome, 'done');
    assert.deepEqual(l1End.commits.map((c) => c.repo), ['lib']);
    const libHead = execFileSync('git', ['log', '-1', '--format=%H %s', job.branch], { cwd: shared.lib, encoding: 'utf8', timeout: 60_000 }).trim();
    assert.equal(libHead, `${l1End.commits[0].sha} lib: hello`);
    const review = h.worker.cards().find((c) => c.taskId === 'L1' && c.purpose === 'task-review');
    assert.deepEqual(review.taskCommits, l1End.commits);
    assert.deepEqual(review.repos.map((r) => r.id), ['primary', 'lib']);
    assert.equal(got.completions.filter((c) => c.phase === 'implement').length, 1);

    assert.equal(tests, 1);
    const fix = got.tasks[1];
    assert.deepEqual([fix.origin, fix.repos], ['test', ['lib']]);
    const fixCard = h.worker.cards().at(-1);
    assert.deepEqual([fixCard.taskId, fixCard.purpose, fixCard.task.repos], [fix.id, 'implement', ['lib']]);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('test failure routing: one F-xxxxxxxx task per failed tester attempt, a restart right after test-routed launches the fix task, and a second failure at the attempt cap parks the job stuck', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const h = await harness({
      limits: { attemptsPerPhase: 2 },
      handlers: handlersWith({
        test: () => failedTest('2 tests fail', [
          { id: 'E1', severity: 'major', text: 'GET /hello returns 500' },
          { id: 'E2', severity: 'minor', text: 'no newline at end of body' },
        ]),
      }),
    });
    const job = await createJob(h);
    await fastForward(h, job, 'implement', { tasks: [task('T1')] });
    await h.drive(job.jobId, lastEvent('test-routed'));
    const [testAttempt] = h.started(job.jobId, 'test');
    const routed = h.events(job.jobId).at(-1);
    assert.equal(routed.attemptId, testAttempt.attemptId);
    assert.match(routed.task.id, /^F-[0-9a-f]{8}$/);
    assert.deepEqual(routed.task, {
      id: `F-${testAttempt.attemptId.slice(0, 8)}`,
      title: `Fix test failures from attempt ${testAttempt.attemptId.slice(0, 8)}`,
      repos: ['primary'],
      dependsOn: [],
      acceptance: 'GET /hello returns 500\nno newline at end of body',
      verify: '',
      origin: 'test',
      fromAttemptId: testAttempt.attemptId,
    });
    await h.sa.stop();

    const fresh = await h.restart();
    await fresh.sa.start();
    await fresh.sa.tick();
    const relaunched = fresh.started(job.jobId).at(-1);
    assert.deepEqual([relaunched.phase, relaunched.task, relaunched.purpose], ['implement', routed.task.id, 'implement']);
    const routedCount = () => fresh.events(job.jobId).filter((e) => e.type === 'test-routed').length;
    assert.equal(routedCount(), 1);

    const got = await fresh.drive(job.jobId);
    assert.deepEqual(fresh.worker.errors, []);
    assert.deepEqual([got.state, got.reason], ['needs-you', 'stuck']);
    assert.deepEqual([got.detail.phase, got.detail.why], ['test', 'attempt-cap']);
    assert.equal(routedCount(), 1, 'the capped failure is not routed');
    assert.deepEqual(steps(fresh.started(job.jobId)), [
      ['implement', 'T1', 'implement', 'implementer'],
      ['implement', 'T1', 'task-review', 'task-reviewer'],
      ['test', null, 'test', 'tester'],
      ['implement', routed.task.id, 'implement', 'implementer'],
      ['implement', routed.task.id, 'task-review', 'task-reviewer'],
      ['test', null, 'test', 'tester'],
    ]);
    await fresh.sa.stop();
  } finally { registry._reset(); }
});

test('a plan-review fix that corrupts tasks.json is invalid-result and retried', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    let fixes = 0;
    let tasksRel = null;
    const revised = [task('T1', { title: 'Task T1 (revised)' })];
    const h = await harness({
      handlers: handlersWith({
        'plan-review:review': (ctx) => (ctx.card.round === 1 ? changes(MAJOR)(ctx) : approve(ctx)),
        'plan-review:fix': ({ card, publish }) => {
          const wt = card.repos.find((r) => r.id === 'primary').worktree;
          writeFileSync(path.join(wt, ...tasksRel.split('/')), ++fixes === 1 ? '[{"id": "T1",' : JSON.stringify(revised, null, 2));
          return publish({ findings: [{ ...MAJOR, disposition: 'fixed' }] });
        },
        implement: () => HOLD,
      }),
    });
    const job = await createJob(h);
    tasksRel = artifactPaths(job).tasks;
    await fastForward(h, job, 'plan-review', { tasks: [task('T1')] });
    const got = await h.drive(job.jobId, launchedIn('implement'));
    assert.deepEqual(h.worker.errors, []);

    const started = h.started(job.jobId, 'plan-review');
    assert.deepEqual(loopSteps(started), [['review', 1, false], ['fix', 1, false], ['fix', 1, false], ['review', 2, false]]);
    assert.deepEqual(started.map((e) => e.role), ['plan-reviewer', 'planner', 'planner', 'plan-reviewer']);
    assert.deepEqual([started[2].recovery, started[2].previousAttemptId], [true, started[1].attemptId]);
    const corrupt = endOf(h, job.jobId, started[1].attemptId);
    assert.deepEqual([corrupt.outcome, corrupt.reason], ['failed', 'invalid-result']);
    assert.match(corrupt.signature, /tasks\.json.*not valid json/);
    assert.equal(endOf(h, job.jobId, started[2].attemptId).outcome, 'done');
    assert.deepEqual(got.completions.find((c) => c.phase === 'plan-review'), { phase: 'plan-review', visit: 1, unresolved: [], verification: [] });
    assert.deepEqual(got.tasks.map((t) => [t.id, t.title]), [['T1', 'Task T1 (revised)']]);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('an invalid tasks.json (cycle) fails the planner attempt as invalid-result and the planner is retried', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    let plans = 0;
    const cyclic = [task('T1', { dependsOn: ['T2'] }), task('T2', { dependsOn: ['T1'] })];
    const h = await harness({
      handlers: handlersWith({
        'plan:author': ({ publish }) => publish({}, { content: { tasks: JSON.stringify(++plans === 1 ? cyclic : TWO_TASKS) } }),
        'plan-review:review': () => HOLD,
      }),
    });
    const job = await createJob(h);
    await fastForward(h, job, 'plan');
    const got = await h.drive(job.jobId, launchedIn('plan-review'));
    assert.deepEqual(h.worker.errors, []);

    const planners = h.started(job.jobId, 'plan');
    assert.equal(planners.length, 2);
    assert.deepEqual(planners.map((e) => [e.n, e.recovery, e.previousAttemptId]), [[1, false, null], [2, true, planners[0].attemptId]]);
    const first = endOf(h, job.jobId, planners[0].attemptId);
    assert.deepEqual([first.outcome, first.reason], ['failed', 'invalid-result']);
    assert.match(first.signature, /dependency cycle/);
    assert.equal(endOf(h, job.jobId, planners[1].attemptId).outcome, 'done');
    assert.deepEqual([got.phaseId, got.tasks], ['plan-review', null]);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('stopJob mid-review-loop closes the live attempt and launches nothing more', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const h = await harness({ handlers: handlersWith({ review: changes(MAJOR), fix: () => HOLD }) });
    const job = await createJob(h);
    await fastForward(h, job, 'spec-review');
    await h.drive(job.jobId, (j) => j.attempts.some((a) => a.purpose === 'fix' && a.sessionId));
    const fix = h.store.get(job.jobId).attempts.at(-1);
    assert.deepEqual([fix.purpose, fix.round, fix.outcome], ['fix', 1, null]);
    assert.equal(registry.list().length, 1);

    const stopped = await h.sa.stopJob(job.jobId);
    assert.equal(stopped.state, 'stopped');
    assert.equal(endOf(h, job.jobId, fix.attemptId).outcome, 'stopped');
    assert.equal(h.events(job.jobId).at(-1).type, 'job-stopped');
    assert.equal(registry.list().length, 0);
    assert.equal(h.factory.impls.get(fix.sessionId).closed, true);

    const count = h.events(job.jobId).length;
    for (let i = 0; i < 3; i++) {
      h.clock.t += 6 * MIN;
      await h.sa.tick();
    }
    assert.equal(h.events(job.jobId).length, count, 'nothing appended after the stop');
    assert.deepEqual(loopSteps(h.started(job.jobId)), [['review', 1, false], ['fix', 1, false]]);
    assert.equal(registry.list().length, 0);
    await h.sa.stop();
  } finally { registry._reset(); }
});

// --- Plan 4: the supervisor's routing step (a fake router, scripted workers) ---

const INVALID = { status: 'maybe', artifacts: [], summary: 'not sure what happened', question: null };
const decision = (action, note = `router says ${action}`) => ({ ok: true, action, note, usage: { inputTokens: 900, outputTokens: 12, totalInputTokens: 900 }, latencyMs: 5, apiKeySource: 'none' });
// The first call of a handler answers `first`, every later one `rest`.
const firstThen = (first, rest = HOLD) => {
  let n = 0;
  return (ctx) => {
    const pick = ++n === 1 ? first : rest;
    if (pick === HOLD) return HOLD;
    return typeof pick === 'function' ? pick(ctx) : pick;
  };
};
const routerEvents = (h, jobId) => h.events(jobId).filter((e) => e.type === 'router-decided');
const tickOnce = async (h) => {
  h.clock.t += 6 * MIN;
  await h.sa.tick();
};
const settle = () => new Promise((resolve) => setImmediate(resolve));
const cardOf = (req) => JSON.parse(req.card);

// Records every request; `answer` is a decide result or (req, n) => result.
function fakeRouter(answer = decision('retry')) {
  const requests = [];
  return {
    requests,
    decide(req) {
      requests.push(req);
      return Promise.resolve(typeof answer === 'function' ? answer(req, requests.length) : answer);
    },
  };
}

// Every call stays pending until resolved by hand; like the real router it
// settles { ok: false, error: 'aborted' } once its signal aborts.
function heldRouter() {
  const requests = [];
  const calls = [];
  return {
    requests,
    calls,
    decide(req) {
      requests.push(req);
      const d = deferred();
      req.signal.addEventListener('abort', () => d.resolve({ ok: false, error: 'aborted', usage: null, latencyMs: 1, apiKeySource: null }), { once: true });
      calls.push({ req, resolve: d.resolve });
      return d.promise;
    },
  };
}

const specStarts = (n) => (j, events) => events.filter((e) => e.type === 'attempt-started' && e.phase === 'spec').length === n;

test('router: a failed attempt is routed, then retried as decided', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const router = fakeRouter(decision('retry'));
    const h = await harness({ router, handlers: handlersWith({ 'spec:author': firstThen(INVALID, ({ publish }) => publish()) }) });
    const job = await createJob(h);
    const got = await h.drive(job.jobId);
    assert.deepEqual(h.worker.errors, []);
    assert.deepEqual([got.state, got.reason], ['needs-you', 'ready-to-try']);

    const specs = h.started(job.jobId, 'spec');
    assert.equal(specs.length, 2);
    assert.deepEqual([endOf(h, job.jobId, specs[0].attemptId).reason, specs[1].recovery, specs[1].previousAttemptId], ['invalid-result', true, specs[0].attemptId]);
    const decided = routerEvents(h, job.jobId);
    assert.equal(decided.length, 1);
    assert.deepEqual(
      [decided[0].forAttemptId, decided[0].ok, decided[0].action, decided[0].note, decided[0].error, decided[0].model, decided[0].latencyMs],
      [specs[0].attemptId, true, 'retry', 'router says retry', null, 'claude-haiku-5-5', 5],
    );
    assert.ok(decided[0].request.estimatedTokens > 0);
    assert.deepEqual(decided[0].request.truncated, []);
    assert.deepEqual(decided[0].usage, decision('retry').usage);
    assert.ok(decided[0].seq < specs[1].seq);

    assert.equal(router.requests.length, 1);
    const [req] = router.requests;
    assert.deepEqual(req.allowed, ['retry', 'escalate']);
    assert.deepEqual([req.model, req.maxOutputTokens, req.allowlist, req.system], ['claude-haiku-5-5', 300, ['claude-haiku-5-5'], ROUTER_SYSTEM_PROMPT]);
    assert.ok(req.signal instanceof AbortSignal);
    assert.deepEqual(cardOf(req).allowed, ['retry', 'escalate']);
    assert.equal(cardOf(req).trigger.attemptId, specs[0].attemptId);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('router: retry-alternate launches the implementer on its alternate model', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const router = fakeRouter(decision('retry-alternate'));
    const h = await harness({ router, handlers: handlersWith({ implement: firstThen(INVALID) }) });
    const job = await createJob(h);
    await fastForward(h, job, 'implement', { tasks: [task('T1')] });
    await h.drive(job.jobId, (j, events) => events.filter((e) => e.type === 'attempt-started' && e.purpose === 'implement').length === 2);
    assert.deepEqual(h.worker.errors, []);

    const impls = h.started(job.jobId, 'implement');
    assert.deepEqual(impls.map((e) => [e.task, e.model]), [['T1', 'claude-sonnet-5-5'], ['T1', 'claude-opus-5-5']]);
    assert.deepEqual(router.requests.map((r) => r.allowed), [['retry', 'retry-alternate', 'escalate']]);
    assert.deepEqual([cardOf(router.requests[0]).trigger.task, cardOf(router.requests[0]).trigger.role], ['T1', 'implementer']);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('router: the trigger carries the failed attempt\'s own model', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const failedAgain = { status: 'failed', artifacts: [], summary: 'the build still breaks', question: null };
    const router = fakeRouter((req, n) => decision(n === 1 ? 'retry-alternate' : 'escalate'));
    const h = await harness({ router, limits: { attemptsPerTask: 3 }, handlers: handlersWith({ implement: firstThen(INVALID, failedAgain) }) });
    const job = await createJob(h);
    await fastForward(h, job, 'implement', { tasks: [task('T1')] });
    const got = await h.drive(job.jobId);
    assert.deepEqual(h.worker.errors, []);
    assert.deepEqual([got.state, got.reason, got.detail.why], ['needs-you', 'stuck', 'router-escalated']);
    assert.deepEqual(h.started(job.jobId, 'implement').map((e) => e.model), ['claude-sonnet-5-5', 'claude-opus-5-5']);
    assert.deepEqual(router.requests.map((r) => cardOf(r).trigger.model), ['claude-sonnet-5-5', 'claude-opus-5-5']);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('router: retry-handoff is offered only when handoff.md exists and passes it on', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const writeHandoff = async ({ card }) => {
      await fs.mkdir(card.attemptDir, { recursive: true });
      await fs.writeFile(path.join(card.attemptDir, 'handoff.md'), '# where I stopped\n');
      return INVALID;
    };
    const router = fakeRouter(decision('retry-handoff'));
    const h = await harness({ router, handlers: handlersWith({ 'spec:author': firstThen(writeHandoff) }) });
    const job = await createJob(h);
    await h.drive(job.jobId, specStarts(2));
    assert.deepEqual(h.worker.errors, []);
    const specs = h.started(job.jobId, 'spec');
    assert.deepEqual(router.requests.map((r) => r.allowed), [['retry', 'retry-handoff', 'escalate']]);
    const handoff = path.join(specs[0].dir, 'handoff.md');
    assert.deepEqual([specs[0].handoff, specs[1].handoff], [null, handoff]);
    assert.equal(h.worker.cards().at(-1).handoff, handoff);
    await h.sa.stop();

    const bare = fakeRouter(decision('escalate'));
    const h2 = await harness({ router: bare, handlers: handlersWith({ 'spec:author': firstThen(INVALID) }) });
    const job2 = await createJob(h2);
    await h2.drive(job2.jobId);
    assert.deepEqual(bare.requests.map((r) => r.allowed), [['retry', 'escalate']]);
    await h2.sa.stop();
  } finally { registry._reset(); }
});

test('router: escalate stops the job as stuck with the note', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const router = fakeRouter(decision('escalate', 'the idea needs a human decision'));
    const h = await harness({ router, handlers: handlersWith({ 'spec:author': firstThen(INVALID) }) });
    const job = await createJob(h);
    const got = await h.drive(job.jobId);
    assert.deepEqual([got.state, got.reason], ['needs-you', 'stuck']);
    assert.deepEqual([got.detail.phase, got.detail.why, got.detail.note, got.detail.lastReason], ['spec', 'router-escalated', 'the idea needs a human decision', 'invalid-result']);
    assert.equal(h.started(job.jobId, 'spec').length, 1);
    assert.equal(router.requests.length, 1);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('router: a router failure escalates the job as stuck with the error, also when decide rejects', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const failures = [
      { decide: () => Promise.resolve({ ok: false, error: 'Not logged in · Please run /login', usage: null, latencyMs: 40, apiKeySource: 'none' }) },
      { decide: () => Promise.reject(new Error('Not logged in · Please run /login (thrown)')) },
    ];
    for (const router of failures) {
      const h = await harness({ router, handlers: handlersWith({ 'spec:author': firstThen(INVALID) }) });
      const job = await createJob(h);
      const got = await h.drive(job.jobId);
      assert.deepEqual([got.state, got.reason, got.detail.why], ['needs-you', 'stuck', 'router-failed']);
      assert.match(got.detail.error, /Not logged in/);
      const [decided] = routerEvents(h, job.jobId);
      assert.deepEqual([decided.ok, decided.action, decided.note], [false, 'escalate', null]);
      assert.match(decided.error, /Not logged in/);
      assert.equal(h.started(job.jobId, 'spec').length, 1);
      await h.sa.stop();
    }
  } finally { registry._reset(); }
});

test('router: an "aborted" error the supervisor did not cause is recorded like any failure', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const router = fakeRouter({ ok: false, error: 'aborted', usage: null, latencyMs: 3, apiKeySource: null });
    const h = await harness({ router, handlers: handlersWith({ 'spec:author': firstThen(INVALID) }) });
    const job = await createJob(h);
    const got = await h.drive(job.jobId);
    assert.deepEqual([got.state, got.reason, got.detail.why, got.detail.error], ['needs-you', 'stuck', 'router-failed', 'aborted']);
    const decided = routerEvents(h, job.jobId);
    assert.equal(decided.length, 1);
    assert.deepEqual([decided[0].ok, decided[0].action, decided[0].error], [false, 'escalate', 'aborted']);
    assert.equal(router.requests.length, 1);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('router: an over-limit request makes no call and is stuck', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const router = fakeRouter();
    const h = await harness({ router, defaults: { routerMaxInputTokens: 700 }, handlers: handlersWith({ 'spec:author': firstThen(INVALID) }) });
    const job = await createJob(h);
    assert.equal(job.router.maxInputTokens, 700);
    const got = await h.drive(job.jobId);
    assert.equal(router.requests.length, 0);
    const decided = routerEvents(h, job.jobId);
    assert.equal(decided.length, 1);
    assert.deepEqual([decided[0].ok, decided[0].action, decided[0].note, decided[0].usage, decided[0].latencyMs, decided[0].model], [false, 'escalate', null, null, 0, 'claude-haiku-5-5']);
    assert.match(decided[0].error, /^over-limit: estimated \d+ tokens > 700$/);
    assert.ok(decided[0].request.estimatedTokens > 700);
    assert.deepEqual([got.state, got.reason, got.detail.why], ['needs-you', 'stuck', 'router-failed']);
    assert.match(got.detail.error, /^over-limit/);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('router: the card built by the supervisor carries status and question', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const blocked = { status: 'blocked', artifacts: [], summary: 'the idea contradicts the README', question: null };
    const router = fakeRouter(decision('escalate'));
    const h = await harness({ router, handlers: handlersWith({ 'spec:author': firstThen(blocked) }) });
    const job = await createJob(h);
    await h.drive(job.jobId);
    const [spec] = h.started(job.jobId, 'spec');
    const { trigger } = cardOf(router.requests[0]);
    assert.deepEqual(
      [trigger.attemptId, trigger.phase, trigger.task, trigger.role, trigger.reason, trigger.status, trigger.question, trigger.summary],
      [spec.attemptId, 'spec', null, 'spec-writer', 'blocked', 'blocked', null, blocked.summary],
    );
    assert.deepEqual([trigger.attemptsUsed, trigger.attemptsLeft, trigger.resultPath], [1, 2, path.join(spec.dir, 'result.json')]);
    assert.deepEqual(trigger.allowed, ['retry', 'escalate']);
    await h.sa.stop();

    // No result at all: the session goes away before result.json exists.
    const router2 = fakeRouter(decision('escalate'));
    const h2 = await harness({ router: router2, handlers: handlersWith({ 'spec:author': () => HOLD }) });
    const job2 = await createJob(h2);
    const live = await h2.drive(job2.jobId, (j) => j.attempts.some((a) => a.sessionId));
    registry.closeSession(live.attempts[0].sessionId);
    await h2.sa.drain();
    await h2.drive(job2.jobId);
    const t2 = cardOf(router2.requests[0]).trigger;
    assert.deepEqual([t2.reason, t2.status, t2.question, t2.summary], ['no-result', null, null, null]);
    await h2.sa.stop();
  } finally { registry._reset(); }
});

test('router: the tick does not wait on the router', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const router = heldRouter();
    const h = await harness({ router, handlers: handlersWith({ 'spec:author': firstThen(INVALID) }) });
    const job = await createJob(h);
    await h.drive(job.jobId, () => router.requests.length === 1);
    const count = h.events(job.jobId).length;
    await tickOnce(h);
    await tickOnce(h);
    assert.equal(h.events(job.jobId).length, count, 'nothing launched or appended while the router call is pending');
    assert.equal(router.requests.length, 1, 'decide is not called again');

    router.calls[0].resolve(decision('retry'));
    await h.sa.drain();
    assert.equal(routerEvents(h, job.jobId).length, 1);
    await tickOnce(h);
    assert.equal(h.started(job.jobId, 'spec').length, 2);
    assert.equal(router.requests.length, 1);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('router: stop aborts an in-flight router call and records nothing', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const router = heldRouter();
    const h = await harness({ router, handlers: handlersWith({ 'spec:author': firstThen(INVALID) }) });
    const job = await createJob(h);
    await h.drive(job.jobId, () => router.requests.length === 1);
    const count = h.events(job.jobId).length;
    await h.sa.stop();
    assert.equal(router.requests[0].signal.aborted, true);
    await settle();
    assert.equal(h.events(job.jobId).length, count);
    assert.equal(routerEvents(h, job.jobId).length, 0);
  } finally { registry._reset(); }
});

test('router: stopJob during a router call leaves no router-decided', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const router = heldRouter();
    const h = await harness({ router, handlers: handlersWith({ 'spec:author': firstThen(INVALID) }) });
    const job = await createJob(h);
    await h.drive(job.jobId, () => router.requests.length === 1);
    const stopping = h.sa.stopJob(job.jobId);
    assert.equal(router.requests[0].signal.aborted, true, 'aborted synchronously');
    const stopped = await stopping;
    assert.equal(stopped.state, 'stopped');
    await h.sa.drain();
    await tickOnce(h);
    assert.equal(routerEvents(h, job.jobId).length, 0);
    assert.equal(h.events(job.jobId).at(-1).type, 'job-stopped');
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('router: stopping one job leaves another job\'s router call intact', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const router = heldRouter();
    let specRuns = 0;
    const h = await harness({ router, handlers: handlersWith({ 'spec:author': () => (++specRuns <= 2 ? INVALID : HOLD) }) });
    const a = await createJob(h, { title: 'Add hello' });
    const b = await createJob(h, { title: 'Add goodbye' });
    for (let i = 0; i < 20 && router.requests.length < 2; i++) await tickOnce(h);
    assert.equal(router.requests.length, 2);
    const attemptOf = (job) => h.started(job.jobId, 'spec')[0].attemptId;
    const callOf = (job) => router.calls.find((c) => cardOf(c.req).trigger.attemptId === attemptOf(job));

    await h.sa.stopJob(a.jobId);
    assert.deepEqual([callOf(a).req.signal.aborted, callOf(b).req.signal.aborted], [true, false]);
    callOf(b).resolve(decision('retry'));
    await h.sa.drain();
    assert.deepEqual([routerEvents(h, a.jobId).length, routerEvents(h, b.jobId).length], [0, 1]);
    await tickOnce(h);
    assert.equal(h.started(b.jobId, 'spec').length, 2);
    assert.equal(h.started(a.jobId, 'spec').length, 1);
    assert.equal(h.store.get(a.jobId).state, 'stopped');
    await h.sa.stop();
  } finally { registry._reset(); }
});

// Ticks without awaiting until the route's budget check is pending, stops,
// then lets the check pass.
async function stopDuringRouteBudgetCheck({ defaults } = {}) {
  const gate = deferred();
  let routeChecks = 0;
  const budgetCheck = ({ action }) => {
    if (action.type !== 'route') return { allow: true };
    routeChecks += 1;
    return gate.promise;
  };
  const router = fakeRouter();
  const h = await harness({ router, budgetCheck, defaults, handlers: handlersWith({ 'spec:author': firstThen(INVALID) }) });
  const job = await createJob(h);
  await h.drive(job.jobId, (j) => j.attempts[0]?.outcome === 'failed');
  h.clock.t += 6 * MIN;
  const ticking = h.sa.tick();
  for (let i = 0; i < 100 && routeChecks === 0; i++) await settle();
  assert.equal(routeChecks, 1);
  const count = h.events(job.jobId).length;
  await h.sa.stop();
  gate.resolve({ allow: true });
  await ticking;
  await h.sa.drain();
  assert.equal(router.requests.length, 0);
  assert.equal(h.events(job.jobId).length, count);
  assert.equal(routerEvents(h, job.jobId).length, 0);
}

test('router: stop during a pending budget check starts no call and appends nothing, also when over-limit', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    await stopDuringRouteBudgetCheck();
    await stopDuringRouteBudgetCheck({ defaults: { routerMaxInputTokens: 700 } });
  } finally { registry._reset(); }
});

test('router: a rejected decision append is retried without a second call', { timeout: TEST_TIMEOUT_MS }, async () => {
  const unhandled = [];
  const spy = (err) => unhandled.push(err);
  process.on('unhandledRejection', spy);
  try {
    for (const mode of ['before-write', 'after-write']) {
      const router = fakeRouter(decision('retry'));
      const h = await harness({ router, handlers: handlersWith({ 'spec:author': firstThen(INVALID) }) });
      const original = h.store.append;
      let failing = true;
      h.store.append = (jobId, event) => {
        if (event.type !== 'router-decided' || !failing) return original(jobId, event);
        failing = false;
        if (mode === 'before-write') return Promise.reject(new Error('disk full'));
        return original(jobId, event).then(() => { throw new Error('fsync reported failure'); });
      };
      const job = await createJob(h);
      await h.drive(job.jobId, specStarts(2));
      assert.equal(failing, false, `${mode}: the append was attempted`);
      assert.equal(router.requests.length, 1, `${mode}: decide is called once`);
      assert.equal(routerEvents(h, job.jobId).length, 1, `${mode}: one router-decided`);
      const specs = h.started(job.jobId, 'spec');
      assert.equal(specs[1].previousAttemptId, specs[0].attemptId);
      await h.sa.stop();
    }
    await settle();
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', spy);
    registry._reset();
  }
});

test('router: restart after a decision launches without calling the router', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const router = heldRouter();
    const h = await harness({ router, handlers: handlersWith({ 'spec:author': firstThen(INVALID) }) });
    const job = await createJob(h);
    await h.drive(job.jobId, () => router.requests.length === 1);
    router.calls[0].resolve(decision('retry'));
    await h.sa.drain();
    await h.sa.stop();
    assert.equal(h.events(job.jobId).at(-1).type, 'router-decided');

    const freshRouter = fakeRouter();
    const fresh = await h.restart({ router: freshRouter });
    await fresh.sa.start();
    await fresh.sa.tick();
    assert.equal(fresh.started(job.jobId, 'spec').length, 2);
    assert.equal(freshRouter.requests.length, 0);
    await fresh.sa.stop();
  } finally { registry._reset(); }
});

test('router: the budget check runs before a router call', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const router = fakeRouter();
    const checked = [];
    const budgetCheck = ({ action }) => {
      checked.push(action.type);
      return action.type === 'route' ? { allow: false, reason: 'job budget spent' } : { allow: true };
    };
    const h = await harness({ router, budgetCheck, handlers: handlersWith({ 'spec:author': firstThen(INVALID) }) });
    const job = await createJob(h);
    const got = await h.drive(job.jobId);
    assert.deepEqual([got.state, got.reason, got.detail], ['needs-you', 'stuck', { phase: 'spec', task: null, why: 'budget', text: 'job budget spent' }]);
    assert.deepEqual(checked, ['launch', 'route']);
    assert.equal(router.requests.length, 0);
    assert.equal(routerEvents(h, job.jobId).length, 0);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('pipelineRoles adds the stand-in for a brainstorm phase', () => {
  const roles = pipelineRoles(defaultConfig().pipeline);
  assert.ok(roles.includes('brainstormer') && roles.includes('stand-in'));
  assert.ok(!pipelineRoles(MILESTONE_2_PIPELINE).includes('stand-in'));
});

// --- Plan 5: the automatic brainstorm and answered questions (default pipeline) ---

const createDefaultJob = (h, over = {}) => createJob(h, { fixture: null, ...over });
const headed = (title) => `# ${title}\n\n## Assumptions made for you\n\n- Q1: port 8080\n\n## Your answers\n\n- Q2: Postgres\n`;
const Q1 = { id: 'Q1', text: 'Which port should it listen on?' };
const Q2 = { id: 'Q2', text: 'Which database should it use?' };
const DB_QUESTION = 'Which database should the hello endpoint use?';
const asks = (questions) => ({ status: 'done', artifacts: [], summary: `asks ${questions.length} questions`, question: null, questions });
const writeBrief = ({ publish }) => publish({ questions: [] }, { content: { brief: headed('Brief') } });
const writeSpec = ({ publish }) => publish({}, { content: { spec: headed('Spec') } });
const standInAnswers = (card, skip = null) => card.openQuestions
  .filter((q) => q.id !== skip)
  .map((q) => ({ id: q.id, tag: 'from-idea', answer: `answer to ${q.id}`, reason: 'the idea says so' }));
const standIn = ({ card }) => ({ status: 'done', artifacts: [], summary: 'answered every question', question: null, answers: standInAnswers(card) });
const escalate = (id) => ({ card }) => ({
  status: 'blocked', artifacts: [], summary: 'only the user knows which database', question: DB_QUESTION, escalated: id, answers: standInAnswers(card, id),
});
// Asks Q1 and Q2 on the first turn, writes the brief on every later one.
const brainstormWith = (answer = standIn) => ({ 'brainstorm:ask': firstThen(() => asks([Q1, Q2]), writeBrief), 'brainstorm:answer': answer });
// One turn: the brief straight away.
const NO_BRAINSTORM = { 'brainstorm:ask': writeBrief, 'spec:author': writeSpec };
const blockedWith = (question) => ({ status: 'blocked', artifacts: [], summary: 'needs a decision', question });
const needsYouCount = (h, jobId) => h.events(jobId).filter((e) => e.type === 'needs-you').length;
const rejectsWith = (promise, code) => assert.rejects(promise, (err) => {
  assert.equal(err.code, code);
  return true;
});

test('automatic brainstorm reaches spec with the brief', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const h = await harness({ handlers: handlersWith({ ...brainstormWith(), 'spec:author': () => HOLD }) });
    const job = await createDefaultJob(h);
    assert.equal(job.pipeline[0].kind, 'brainstorm');
    const got = await h.drive(job.jobId, launchedIn('spec'));
    assert.deepEqual(h.worker.errors, []);
    assert.equal(got.phaseId, 'spec');

    assert.deepEqual(steps(h.started(job.jobId)), [
      ['brainstorm', null, 'ask', 'brainstormer'],
      ['brainstorm', null, 'answer', 'stand-in'],
      ['brainstorm', null, 'ask', 'brainstormer'],
      ['spec', null, 'author', 'spec-writer'],
    ]);
    const cards = h.worker.cards();
    const standInCard = cards.find((c) => c.purpose === 'answer');
    assert.deepEqual([standInCard.resultVia, standInCard.openQuestions], ['final-message', [Q1, Q2]]);
    const brief = artifactPaths(job).brief;
    assert.equal(cards.find((c) => c.phaseId === 'spec').inputs.brief, brief);
    const wt = job.repos.find((r) => r.id === 'primary').worktree;
    assert.equal(readFileSync(path.join(wt, ...brief.split('/')), 'utf8'), headed('Brief'));

    const log = brainstormLog(got);
    assert.deepEqual(log.map((e) => [e.id, e.tag, e.answer]), [['Q1', 'from-idea', 'answer to Q1'], ['Q2', 'from-idea', 'answer to Q2']]);
    assert.ok(log.every((e) => ANSWER_TAGS.includes(e.tag)));
    assert.equal(needsYouCount(h, job.jobId), 0);
    await h.sa.stop();
  } finally { registry._reset(); }
});

// Runs the brainstorm until the stand-in escalates Q2.
async function escalatedJob() {
  const h = await harness({ handlers: handlersWith({ ...brainstormWith(escalate('Q2')), 'spec:author': () => HOLD }) });
  const job = await createDefaultJob(h);
  const parked = await h.drive(job.jobId);
  assert.deepEqual(h.worker.errors, []);
  return { h, job, parked };
}

test('stand-in escalation, answer, resume', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const { h, job, parked } = await escalatedJob();
    assert.deepEqual([parked.state, parked.reason, parked.detail.kind], ['needs-you', 'question', 'stand-in']);
    const standInAttempt = h.started(job.jobId).at(-1);
    assert.deepEqual([standInAttempt.purpose, parked.detail.attemptId, parked.detail.question], ['answer', standInAttempt.attemptId, DB_QUESTION]);
    assert.deepEqual(parked.detail.brainstormQuestion, Q2);
    assert.equal(registry.list().length, 0, 'no live session while the job waits');
    assert.ok([...h.factory.impls.values()].every((impl) => impl.closed));

    const resumed = await h.sa.answerQuestion(job.jobId, 'Postgres');
    assert.equal(resumed.state, 'running');
    assert.deepEqual(resumed.answers.map((a) => [a.forAttemptId, a.answer]), [[standInAttempt.attemptId, 'Postgres']]);
    const answeredEvent = h.events(job.jobId).at(-1);
    assert.deepEqual([answeredEvent.type, answeredEvent.forAttemptId, answeredEvent.answer], ['question-answered', standInAttempt.attemptId, 'Postgres']);

    const got = await h.drive(job.jobId, launchedIn('spec'));
    assert.deepEqual(h.worker.errors, []);
    assert.equal(got.phaseId, 'spec');
    const askCards = h.worker.cards().filter((c) => c.purpose === 'ask');
    assert.equal(askCards.length, 2);
    assert.deepEqual(askCards[1].exchanges.map((e) => [e.id, e.tag, e.answer]), [['Q1', 'from-idea', 'answer to Q1'], ['Q2', 'from-you', 'Postgres']]);
    const lastAsk = h.started(job.jobId, 'brainstorm').at(-1);
    assert.equal(endOf(h, job.jobId, lastAsk.attemptId).outcome, 'done', 'the brief is accepted');
    assert.equal(needsYouCount(h, job.jobId), 1);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('restart after an answer launches the asking scope', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const { h, job } = await escalatedJob();
    await h.sa.answerQuestion(job.jobId, 'Postgres');
    await h.sa.stop();
    const before = h.started(job.jobId).length;

    const fresh = await h.restart();
    await fresh.sa.start();
    await fresh.sa.tick();
    const launched = fresh.started(job.jobId);
    assert.equal(launched.length, before + 1);
    assert.deepEqual(steps(launched.slice(-1)), [['brainstorm', null, 'ask', 'brainstormer']]);
    const [card] = fresh.worker.cards();
    const q2 = card.exchanges.find((e) => e.id === 'Q2');
    assert.deepEqual([q2.tag, q2.answer], ['from-you', 'Postgres']);
    assert.equal(needsYouCount(fresh, job.jobId), 1, 'no needs-you after the restart');
    await fresh.sa.stop();
  } finally { registry._reset(); }
});

test('answerQuestion refuses wrong states, budget stops, repeats and bad text', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const h = await harness({ handlers: handlersWith({ ...brainstormWith(escalate('Q2')), 'spec:author': () => HOLD }) });
    const job = await createDefaultJob(h);
    const lines = () => h.events(job.jobId).length;
    let count = lines();
    await rejectsWith(h.sa.answerQuestion(job.jobId, 'Postgres'), 'ERR_INVALID_STATE');
    assert.equal(lines(), count, 'a running job');

    const parked = await h.drive(job.jobId);
    assert.deepEqual([parked.state, parked.reason, parked.detail.kind], ['needs-you', 'question', 'stand-in']);
    count = lines();
    for (const text of ['', '   ', 'x'.repeat(4001), null, 42]) {
      await rejectsWith(h.sa.answerQuestion(job.jobId, text), 'ERR_INVALID_ANSWER');
      assert.equal(lines(), count, `text ${String(text).slice(0, 20)}`);
    }
    const answered = await h.sa.answerQuestion(job.jobId, `  ${'x'.repeat(4000)}  `);
    assert.deepEqual(answered.answers.map((a) => a.answer), ['x'.repeat(4000)]);
    count = lines();
    await rejectsWith(h.sa.answerQuestion(job.jobId, 'MySQL'), 'ERR_INVALID_STATE');
    assert.equal(lines(), count, 'a second answer');
    await rejectsWith(h.sa.answerQuestion('no-such-job', 'Postgres'), 'ERR_UNKNOWN_JOB');
    await h.sa.stop();

    const b = await harness({ handlers: handlersWith(NO_BRAINSTORM), budgetCheck: () => ({ allow: false, reason: 'job budget spent' }) });
    const budgetJob = await createDefaultJob(b);
    const refused = await b.drive(budgetJob.jobId);
    assert.deepEqual([refused.state, refused.reason, refused.detail.why, refused.detail.text], ['needs-you', 'stuck', 'budget', 'job budget spent']);
    const budgetLines = b.events(budgetJob.jobId).length;
    await rejectsWith(b.sa.answerQuestion(budgetJob.jobId, 'raise it'), 'ERR_INVALID_STATE');
    assert.equal(b.events(budgetJob.jobId).length, budgetLines, 'a budget stop');
    await b.sa.stop();
  } finally { registry._reset(); }
});

test('an answered spec question resumes spec', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const h = await harness({
      handlers: handlersWith({ ...NO_BRAINSTORM, 'spec:author': firstThen(blockedWith('Which port?'), writeSpec), 'spec-review:review': () => HOLD }),
    });
    const job = await createDefaultJob(h);
    const parked = await h.drive(job.jobId);
    const [asking] = h.started(job.jobId, 'spec');
    assert.deepEqual([parked.state, parked.reason, parked.detail], ['needs-you', 'question', { attemptId: asking.attemptId, question: 'Which port?' }]);

    await h.sa.answerQuestion(job.jobId, '8080');
    const got = await h.drive(job.jobId, launchedIn('spec-review'));
    assert.deepEqual(h.worker.errors, []);
    assert.equal(got.phaseId, 'spec-review');
    const specCards = h.worker.cards().filter((c) => c.phaseId === 'spec');
    assert.equal(specCards.length, 2);
    assert.equal('userAnswers' in specCards[0], false);
    assert.deepEqual(specCards[1].userAnswers, [{ question: 'Which port?', answer: '8080' }]);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('the fourth question in a scope is stuck', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    let asked = 0;
    const h = await harness({ handlers: handlersWith({ ...NO_BRAINSTORM, 'spec:author': () => blockedWith(`Question ${++asked}?`) }) });
    const job = await createDefaultJob(h);
    for (let i = 1; i <= 3; i++) {
      const parked = await h.drive(job.jobId);
      assert.deepEqual([parked.state, parked.reason, parked.detail.question], ['needs-you', 'question', `Question ${i}?`]);
      await h.sa.answerQuestion(job.jobId, `answer ${i}`);
    }
    const got = await h.drive(job.jobId);
    assert.deepEqual(h.worker.errors, []);
    assert.deepEqual([got.state, got.reason, got.detail.phase, got.detail.why], ['needs-you', 'stuck', 'spec', 'question-cap']);
    assert.equal(h.started(job.jobId, 'spec').length, 4);
    assert.deepEqual(h.worker.cards().at(-1).userAnswers.map((a) => a.answer), ['answer 1', 'answer 2', 'answer 3']);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('a dismissed blocker closes after the extra round', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const pipeline = defaultConfig().pipeline.map((p) => (p.phase === 'spec-review' ? { ...p, maxRounds: 1 } : p));
    const h = await harness({
      projects: { [shared.repo]: { pipeline } },
      handlers: handlersWith({
        ...NO_BRAINSTORM,
        'spec-review:review': (ctx) => (ctx.card.round === 1 ? changes(BLOCKER)(ctx) : approve(ctx)),
        'spec-review:fix': ({ card, publish }) => (card.round === 1
          ? decline(BLOCKER)({ publish })
          : publish({ findings: [{ ...BLOCKER, disposition: `declined: the user said "${card.userAnswers[0].answer}"` }] })),
        verify: ({ card, publish }) => publish({ verified: card.contested.map(({ id }) => ({ id, verified: true, evidence: EVIDENCE })) }),
        'plan:author': () => HOLD,
      }),
    });
    const job = await createDefaultJob(h);
    assert.equal(job.pipeline.find((p) => p.phase === 'spec-review').maxRounds, 1);
    const parked = await h.drive(job.jobId);
    assert.deepEqual(h.worker.errors, []);
    const verifyAttempt = h.started(job.jobId, 'spec-review').at(-1);
    assert.deepEqual([parked.state, parked.reason, parked.detail.kind, parked.detail.attemptId], ['needs-you', 'question', 'blocker', verifyAttempt.attemptId]);

    await h.sa.answerQuestion(job.jobId, 'leave it');
    const got = await h.drive(job.jobId, launchedIn('plan'));
    assert.deepEqual(h.worker.errors, []);
    assert.deepEqual(loopSteps(h.started(job.jobId, 'spec-review')), [
      ['review', 1, false], ['fix', 1, true], ['verify', null, false], ['fix', 2, true], ['review', 2, false],
    ]);
    const fix2 = h.worker.cards().find((c) => c.purpose === 'fix' && c.round === 2);
    assert.deepEqual(fix2.reviewFindings, [BLOCKER]);
    assert.equal(fix2.previousFindings, null);
    assert.equal(parked.detail.text, `The verifier confirmed blocker B1: ${BLOCKER.text}`);
    assert.deepEqual(fix2.userAnswers, [{ question: parked.detail.text, answer: 'leave it' }]);
    const fix2Body = h.worker.log.find((e) => e.card === fix2).body;
    assert.equal(fix2Body.findings[0].disposition, 'declined: the user said "leave it"');
    assert.deepEqual(got.completions.find((c) => c.phase === 'spec-review'), { phase: 'spec-review', visit: 1, unresolved: [], verification: [] });
    assert.deepEqual(steps(h.started(job.jobId).slice(-1)), [['plan', null, 'author', 'planner']]);
    await h.sa.stop();
  } finally { registry._reset(); }
});

// The default pipeline as Plan 6 recorded it: no phase carries `test`.
const PRE_PLAN_7_PIPELINE = [
  { phase: 'brainstorm', kind: 'brainstorm', role: 'brainstormer', inputs: ['idea'], outputs: ['brief'] },
  { phase: 'spec', kind: 'author', role: 'spec-writer', inputs: ['brief'], outputs: ['spec'] },
  { phase: 'spec-review', kind: 'review', role: 'spec-reviewer', author: 'spec-writer', target: 'spec', maxRounds: 3 },
  { phase: 'plan', kind: 'author', role: 'planner', inputs: ['spec'], outputs: ['plan', 'tasks'] },
  { phase: 'plan-review', kind: 'review', role: 'plan-reviewer', author: 'planner', target: 'plan', inputs: ['spec', 'tasks'], maxRounds: 3 },
  { phase: 'implement', kind: 'per-task', role: 'implementer', taskReview: 'task-reviewer', inputs: ['tasks'] },
  { phase: 'test', kind: 'author', role: 'tester', inputs: ['spec', 'tasks'], outputs: ['testReport'] },
  { phase: 'accept', kind: 'human', inputs: ['testReport'] },
];

test('a pre-Plan-7 job resumes and routes a test failure', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    let tests = 0;
    const h = await harness({
      commitOutputs: true,
      handlers: handlersWith({
        test: ({ publish }) => (++tests === 1 ? failedTest('1 test fails', [{ id: 'E1', severity: 'major', text: 'GET /hello returns 500' }]) : publish()),
      }),
    });
    const job = await createDefaultJob(h);
    await h.sa.stop();
    const [created, ...provisioned] = h.events(job.jobId);
    assert.deepEqual(provisioned.map((e) => e.type), ['worktree-created', 'job-provisioned']);
    const { slug, createdDate } = created;
    const today = {
      brief: `docs/superpowers/jobs/${slug}/brief.md`,
      spec: `docs/superpowers/specs/${createdDate}-${slug}-design.md`,
      plan: `docs/superpowers/plans/${createdDate}-${slug}.md`,
      tasks: `docs/superpowers/jobs/${slug}/tasks.json`,
      testReport: `docs/superpowers/jobs/${slug}/test-report.md`,
    };

    const wt = job.repos.find((r) => r.id === 'primary').worktree;
    const files = { [today.brief]: headed('Brief'), [today.spec]: headed('Spec'), [today.plan]: '# plan\n', [today.tasks]: JSON.stringify([task('T1')], null, 2) };
    for (const [rel, text] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(wt, ...rel.split('/'))), { recursive: true });
      await fs.writeFile(path.join(wt, ...rel.split('/')), text);
    }
    const git = (...args) => execFileSync('git', args, { cwd: wt, encoding: 'utf8', timeout: 60_000 });
    git('add', '--', ...Object.keys(files));
    git('commit', '-q', '-m', 'the job so far');

    // Written field by field, as Plan 6 wrote it: no workflow, artifacts,
    // prompts or test flag, and repos without the in-place fields.
    const oldCreated = {
      seq: created.seq, at: created.at, type: 'job-created', jobId: created.jobId, slug, title: created.title, idea: created.idea, mode: created.mode,
      branch: created.branch, createdDate, repos: created.repos.map(({ id, origin }) => ({ id, origin })), pipeline: PRE_PLAN_7_PIPELINE,
      models: created.models, limits: created.limits, router: created.router, workerPermissionMode: created.workerPermissionMode, copyLocalClaudeSettings: created.copyLocalClaudeSettings,
    };
    const doneAttempt = (phase, role, purpose, started = {}, ended = {}) => {
      const attemptId = randomUUID();
      return [
        { type: 'attempt-started', attemptId, phase, task: null, role, model: 'claude-opus-5-5', n: 1, recovery: false, previousAttemptId: null, dir: null, purpose, round: null, final: false, ...started },
        { type: 'attempt-ended', attemptId, outcome: 'done', summary: 'written by hand', commits: [], ...ended },
      ];
    };
    const later = [
      ...doneAttempt('brainstorm', 'brainstormer', 'ask', {}, { questions: [] }),
      ...doneAttempt('spec', 'spec-writer', 'author'),
      ev.phaseCompleted('spec-review', 1),
      ...doneAttempt('plan', 'planner', 'author'),
      ev.phaseCompleted('plan-review', 1),
      ev.tasksLoaded([{ ...task('T1'), origin: 'plan', fromAttemptId: null }]),
      ...doneAttempt('implement', 'implementer', 'implement', { task: 'T1' }),
      ...doneAttempt('implement', 'task-reviewer', 'task-review', { task: 'T1', round: 1 }, { verdict: 'approve', findings: [] }),
      ev.phaseCompleted('implement', 1),
    ];
    const log = [oldCreated, ...provisioned, ...later.map((e, i) => ({ seq: provisioned.at(-1).seq + 1 + i, at: h.clock.t, ...e }))];
    await fs.writeFile(path.join(h.store.jobDir(job.jobId), 'events.jsonl'), log.map((e) => JSON.stringify(e)).join('\n') + '\n');

    const fresh = await h.restart();
    const resumed = await fresh.store.load(job.jobId);
    assert.deepEqual([resumed.state, resumed.phaseId, resumed.workflow], ['running', 'test', null]);
    assert.deepEqual(resumed.artifacts, today);
    await fresh.sa.start();

    const routed = await fresh.drive(job.jobId, lastEvent('test-routed'));
    assert.deepEqual([routed.phaseIndex, routed.phaseId, routed.visits.implement], [5, 'implement', 2]);
    const got = await fresh.drive(job.jobId);
    assert.deepEqual(fresh.worker.errors, []);
    assert.deepEqual([got.state, got.reason], ['needs-you', 'ready-to-try']);

    const [failed] = fresh.started(job.jobId, 'test');
    const fixId = `F-${failed.attemptId.slice(0, 8)}`;
    assert.deepEqual(steps(fresh.started(job.jobId)), [
      ['test', null, 'test', 'tester'],
      ['implement', fixId, 'implement', 'implementer'],
      ['implement', fixId, 'task-review', 'task-reviewer'],
      ['test', null, 'test', 'tester'],
    ]);
    assert.deepEqual(got.tasks.map((t) => [t.id, t.origin]), [['T1', 'plan'], [fixId, 'test']]);
    assert.equal(got.visits.implement, 2);
    const testerCards = fresh.worker.cards().filter((c) => c.phaseId === 'test');
    assert.equal(testerCards.length, 2);
    for (const c of testerCards) assert.deepEqual([c.inputs, c.outputs], [{ spec: today.spec, tasks: today.tasks }, { testReport: today.testReport }]);
    assert.match(readFileSync(path.join(wt, ...today.testReport.split('/')), 'utf8'), /^# test test /);
    await fresh.sa.stop();
  } finally { registry._reset(); }
});

const createTroubleshooting = (h, over = {}) => createJob(h, { fixture: null, workflow: 'troubleshooting', title: 'Fix hello', idea: 'GET /hello returns 500.', ...over });
const DIAGNOSIS = '# Diagnosis\n\n## Reproduction\n\ncurl /hello\n\n## Evidence\n\nsrc/app.js:12\n\n## Root cause\n\nnull config\n\n## Hypothesis tested\n\nguard the read: 500 gone\n';
const writeDiagnosis = ({ publish }) => publish({}, { content: { diagnosis: DIAGNOSIS, tasks: JSON.stringify([task('T1', { verify: 'npm test' })], null, 2) } });
const troubleshootingHandlers = (over = {}) => ({
  'investigate:author': writeDiagnosis,
  'diagnosis-review:review': approve,
  'fix:implement': publishCode(),
  'fix:task-review': approve,
  'verify:test': ({ publish }) => publish(),
  ...over,
});

test('troubleshooting runs investigate to accept with one routed failure', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    let verifies = 0;
    const h = await harness({
      handlers: troubleshootingHandlers({
        'verify:test': ({ publish }) => (++verifies === 1 ? failedTest('the reproduction still fails', [{ id: 'V1', severity: 'major', text: 'GET /hello still returns 500' }]) : publish()),
      }),
    });
    const job = await createTroubleshooting(h);
    const got = await h.drive(job.jobId);
    assert.deepEqual(h.worker.errors, []);
    assert.deepEqual([got.state, got.reason], ['needs-you', 'ready-to-try']);

    const [failed] = h.started(job.jobId, 'verify');
    const fixId = `F-${failed.attemptId.slice(0, 8)}`;
    assert.deepEqual(steps(h.started(job.jobId)), [
      ['investigate', null, 'author', 'investigator'],
      ['diagnosis-review', null, 'review', 'diagnosis-reviewer'],
      ['fix', 'T1', 'implement', 'fixer'],
      ['fix', 'T1', 'task-review', 'fix-reviewer'],
      ['verify', null, 'test', 'verifier-tester'],
      ['fix', fixId, 'implement', 'fixer'],
      ['fix', fixId, 'task-review', 'fix-reviewer'],
      ['verify', null, 'test', 'verifier-tester'],
    ]);
    assert.deepEqual(got.tasks.map((t) => [t.id, t.origin]), [['T1', 'plan'], [fixId, 'test']]);
    assert.equal(got.visits.fix, 2);
    for (const c of h.worker.cards().filter((card) => card.phaseId === 'fix' && card.purpose === 'implement')) {
      assert.ok('diagnosis' in c.inputs, 'the fixer card lists diagnosis among its inputs');
      assert.equal(c.inputs.diagnosis, got.artifacts.diagnosis);
    }
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('an investigator that cannot reproduce asks the user', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const h = await harness({
      handlers: troubleshootingHandlers({ 'investigate:author': firstThen(blockedWith('Which build shows the 500?'), writeDiagnosis), 'diagnosis-review:review': () => HOLD }),
    });
    const job = await createTroubleshooting(h);
    const parked = await h.drive(job.jobId);
    const [asking] = h.started(job.jobId, 'investigate');
    assert.deepEqual([parked.state, parked.reason, parked.detail], ['needs-you', 'question', { attemptId: asking.attemptId, question: 'Which build shows the 500?' }]);

    await h.sa.answerQuestion(job.jobId, 'the release build');
    const got = await h.drive(job.jobId, launchedIn('diagnosis-review'));
    assert.deepEqual(h.worker.errors, []);
    assert.equal(got.phaseId, 'diagnosis-review');
    const cards = h.worker.cards().filter((c) => c.phaseId === 'investigate');
    assert.equal(cards.length, 2);
    assert.deepEqual(cards[1].userAnswers, [{ question: 'Which build shows the 500?', answer: 'the release build' }]);
    await h.sa.stop();
  } finally { registry._reset(); }
});

// --- Give feedback (step 6): feedback rounds end to end with scripted workers ---

const ledgerOf = (job) => `.superpowers/superagent/${job.jobId}/artifacts`;
const primaryWt = (job) => job.repos.find((r) => r.id === 'primary').worktree;

async function writeRel(job, rel, text) {
  const file = path.join(primaryWt(job), ...rel.split('/'));
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text);
}

async function recordDone(h, job, start, end = {}) {
  const attemptId = randomUUID();
  await h.store.append(job.jobId, { type: 'attempt-started', attemptId, task: null, role: 'fast-forward', model: 'claude-opus-5-5', n: 1, recovery: false, previousAttemptId: null, dir: null, round: null, final: false, ...start });
  await h.store.append(job.jobId, { type: 'attempt-ended', attemptId, outcome: 'done', summary: 'fast-forwarded', commits: [], ...end });
}

// Puts a workflow job at ready-to-try without running workers: every artifact
// and one review file are written, and every phase before the human one is
// recorded as synthetic done attempts (dir null) and completions.
async function readyToTry(h, job, { tasks = [task('T1')] } = {}) {
  for (const [key, rel] of Object.entries(artifactPaths(job))) await writeRel(job, rel, key === 'tasks' ? JSON.stringify(tasks, null, 2) : `# ${key}\n`);
  for (const phase of job.pipeline) {
    if (phase.kind === 'human') break;
    if (phase.kind === 'brainstorm') await recordDone(h, job, { phase: phase.phase, purpose: 'ask' }, { questions: [] });
    else if (phase.kind === 'author') await recordDone(h, job, { phase: phase.phase, purpose: phase.test ? 'test' : 'author' });
    else if (phase.kind === 'review') {
      await writeRel(job, `${ledgerOf(job)}/reviews/${phase.phase}-r1.md`, `# ${phase.phase} approves\n`);
      await h.store.append(job.jobId, ev.phaseCompleted(phase.phase, 1));
    } else if (phase.kind === 'per-task') {
      await h.store.append(job.jobId, ev.tasksLoaded(tasks.map((t) => ({ ...t, origin: 'plan', fromAttemptId: null }))));
      for (const t of tasks) {
        await recordDone(h, job, { phase: phase.phase, task: t.id, purpose: 'implement' });
        if (phase.taskReview) await recordDone(h, job, { phase: phase.phase, task: t.id, purpose: 'task-review', round: 1 }, { verdict: 'approve', findings: [] });
      }
      await h.store.append(job.jobId, ev.phaseCompleted(phase.phase, 1));
    }
  }
  const ready = await h.drive(job.jobId);
  assert.deepEqual([ready.state, ready.reason], ['needs-you', 'ready-to-try']);
  return ready;
}

async function ledgerFiles(job) {
  const root = path.join(primaryWt(job), ...ledgerOf(job).split('/'));
  const out = {};
  for (const rel of await fs.readdir(root, { recursive: true })) {
    const file = path.join(root, rel);
    if ((await fs.stat(file)).isFile()) out[rel.split(path.sep).join('/')] = await fs.readFile(file, 'utf8');
  }
  return out;
}

// Triage answers in its final message (resultVia final-message), never through
// publish(), which would write the card's triage.md itself.
const triageSays = (decision) => () => ({ status: 'done', artifacts: [], question: null, brief: `# Triage\n\n${decision.summary}\n`, ...decision });
const SUBPLAN = { route: 'subplan', summary: 'Plan a goodbye endpoint.', requirementChanges: ['GET /bye says goodbye'] };
const FIX = { route: 'fix', summary: 'One task: say hi.', requirementChanges: ['GET /hello says hi'], task: { title: 'Say hi', repos: ['primary'], acceptance: 'GET /hello says hi', verify: 'npm test' } };
const SEPARATE = { route: 'separate', summary: 'This is its own feature.', requirementChanges: [], idea: 'Build a separate admin page.' };
const roundTasks = (tasks) => ({ publish }) => publish({}, { content: { tasks: JSON.stringify(tasks, null, 2) } });
const createFeature = (h, over = {}) => createJob(h, { fixture: null, workflow: 'feature', ...over });
const roundSteps = (h, jobId, after) => steps(h.started(jobId).filter((e) => e.feedbackRound === after));

async function giveFeedbackAndDrive(h, ready, text = 'Please change it.') {
  const before = await ledgerFiles(ready);
  await h.sa.giveFeedback(ready.jobId, { needsYouSeq: ready.needsYouSeq, text });
  const done = await h.drive(ready.jobId);
  assert.deepEqual(h.worker.errors, []);
  assert.deepEqual([done.state, done.reason], ['needs-you', 'ready-to-try']);
  assert.ok(done.needsYouSeq > ready.needsYouSeq, 'a new needs-you');
  const after = await ledgerFiles(ready);
  for (const [rel, text2] of Object.entries(before)) assert.equal(after[rel], text2, `${rel} is unchanged`);
  return done;
}

test('feature subplan round end to end', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const h = await harness({ handlers: handlersWith({ triage: triageSays(SUBPLAN), 'plan:feedback-plan': roundTasks([task('R1', { dependsOn: ['T1'] })]) }) });
    const job = await createFeature(h);
    const ready = await readyToTry(h, job);
    const before = await ledgerFiles(ready);
    for (const rel of ['plan.md', 'tasks.json', 'test-report.md', 'reviews/plan-review-r1.md', 'reviews/spec-review-r1.md']) assert.ok(rel in before, rel);

    const done = await giveFeedbackAndDrive(h, ready);
    assert.deepEqual(roundSteps(h, job.jobId, 1), [
      ['accept', null, 'triage', 'triage'],
      ['plan', null, 'feedback-plan', 'planner'],
      ['plan-review', null, 'review', 'plan-reviewer'],
      ['implement', 'R1', 'implement', 'implementer'],
      ['implement', 'R1', 'task-review', 'task-reviewer'],
      ['test', null, 'test', 'tester'],
    ]);
    assert.equal(h.started(job.jobId).filter((e) => !e.feedbackRound).length, 0, 'every worker ran in the round');
    assert.deepEqual(h.events(job.jobId).filter((e) => e.type === 'feedback-routed').map((e) => e.route), ['subplan']);
    assert.deepEqual(h.events(job.jobId).filter((e) => e.type === 'tasks-appended').map((e) => e.tasks.map((t) => t.id)), [['R1']]);
    assert.deepEqual(done.tasks.map((t) => [t.id, t.origin]), [['T1', 'plan'], ['R1', 'feedback']]);

    const round = `${ledgerOf(job)}/feedback/round-1`;
    const after = await ledgerFiles(done);
    for (const rel of ['triage.md', 'outputs/plan.md', 'outputs/tasks.json', 'reviews/plan-review-r1.md', 'tests/testReport-1.md']) assert.ok(`feedback/round-1/${rel}` in after, rel);
    assert.match(after['feedback/round-1/triage.md'], /## Requirement changes\n\n- GET \/bye says goodbye\n/);
    const cards = h.worker.cards();
    assert.deepEqual(cards.find((c) => c.purpose === 'feedback-plan').outputs, { plan: `${round}/outputs/plan.md`, tasks: `${round}/outputs/tasks.json` });
    assert.equal(cards.find((c) => c.phaseId === 'plan-review').target, `${round}/outputs/plan.md`);
    assert.deepEqual(cards.find((c) => c.purpose === 'test').outputs, { testReport: `${round}/tests/testReport-1.md` });
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('feature fix round end to end', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const h = await harness({ handlers: handlersWith({ triage: triageSays(FIX) }) });
    const job = await createFeature(h);
    const ready = await readyToTry(h, job);
    const done = await giveFeedbackAndDrive(h, ready);
    const triage = h.started(job.jobId, 'accept').at(-1).attemptId;
    const id = `B1-${triage.slice(0, 8)}`;
    assert.deepEqual(roundSteps(h, job.jobId, 1), [
      ['accept', null, 'triage', 'triage'],
      ['implement', id, 'implement', 'implementer'],
      ['implement', id, 'task-review', 'task-reviewer'],
      ['test', null, 'test', 'tester'],
    ]);
    assert.deepEqual(done.tasks.at(-1), { id, title: 'Say hi', repos: ['primary'], dependsOn: [], acceptance: 'GET /hello says hi', verify: 'npm test', origin: 'feedback', round: 1, fromAttemptId: triage });
    const impl = h.worker.log.find((e) => e.card.taskId === id && e.card.purpose === 'implement');
    assert.deepEqual(impl.body.evidence.checks, [{ cmd: 'npm test', exit: 0 }]);
    assert.equal(h.events(job.jobId).filter((e) => e.type === 'tasks-appended').length, 0);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('separate returns to ready-to-try', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const h = await harness({ handlers: handlersWith({ triage: triageSays(SEPARATE) }) });
    const job = await createFeature(h);
    const ready = await readyToTry(h, job);
    const done = await giveFeedbackAndDrive(h, ready);
    assert.deepEqual(roundSteps(h, job.jobId, 1), [['accept', null, 'triage', 'triage']]);
    const routed = h.events(job.jobId).find((e) => e.type === 'feedback-routed');
    assert.equal(done.needsYouSeq, routed.seq);
    assert.deepEqual(done.detail, { phase: 'accept', feedback: { round: 1 } });
    assert.equal(done.attempts.find((a) => a.purpose === 'triage').triage.idea, 'Build a separate admin page.');
    await h.sa.stop();
  } finally { registry._reset(); }
});

const createTroubleshootingRound = (h) => createJob(h, { fixture: null, workflow: 'troubleshooting', title: 'Fix hello', idea: 'GET /hello returns 500.' });
const REPRO = 'The reproduction is now: GET /hello?name= returns 500';

test('troubleshooting subplan round end to end', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const h = await harness({ handlers: handlersWith({ triage: triageSays({ ...SUBPLAN, requirementChanges: [REPRO] }), 'investigate:feedback-plan': roundTasks([task('R1', { dependsOn: ['T1'] })]) }) });
    const job = await createTroubleshootingRound(h);
    const ready = await readyToTry(h, job);
    await giveFeedbackAndDrive(h, ready);
    assert.deepEqual(roundSteps(h, job.jobId, 1), [
      ['accept', null, 'triage', 'triage'],
      ['investigate', null, 'feedback-plan', 'investigator'],
      ['diagnosis-review', null, 'review', 'diagnosis-reviewer'],
      ['fix', 'R1', 'implement', 'fixer'],
      ['fix', 'R1', 'task-review', 'fix-reviewer'],
      ['verify', null, 'test', 'verifier-tester'],
    ]);
    const round = `${ledgerOf(job)}/feedback/round-1`;
    const cards = h.worker.cards();
    assert.deepEqual(cards.find((c) => c.purpose === 'feedback-plan').outputs, { diagnosis: `${round}/outputs/diagnosis.md`, tasks: `${round}/outputs/tasks.json` });
    assert.equal(cards.find((c) => c.phaseId === 'diagnosis-review').target, `${round}/outputs/diagnosis.md`);
    const verify = cards.find((c) => c.phaseId === 'verify');
    assert.deepEqual(verify.feedback.map((f) => [f.round, f.requirementChanges]), [[1, [REPRO]]]);
    assert.deepEqual(verify.outputs, { testReport: `${round}/tests/testReport-1.md` });
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('troubleshooting fix round end to end', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const h = await harness({ handlers: handlersWith({ triage: triageSays(FIX) }) });
    const job = await createTroubleshootingRound(h);
    const ready = await readyToTry(h, job);
    await giveFeedbackAndDrive(h, ready);
    const id = `B1-${h.started(job.jobId, 'accept').at(-1).attemptId.slice(0, 8)}`;
    assert.deepEqual(roundSteps(h, job.jobId, 1), [
      ['accept', null, 'triage', 'triage'],
      ['fix', id, 'implement', 'fixer'],
      ['fix', id, 'task-review', 'fix-reviewer'],
      ['verify', null, 'test', 'verifier-tester'],
    ]);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('troubleshooting separate', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const h = await harness({ handlers: handlersWith({ triage: triageSays(SEPARATE) }) });
    const job = await createTroubleshootingRound(h);
    const ready = await readyToTry(h, job);
    const done = await giveFeedbackAndDrive(h, ready);
    assert.deepEqual(roundSteps(h, job.jobId, 1), [['accept', null, 'triage', 'triage']]);
    assert.deepEqual(done.detail, { phase: 'accept', feedback: { round: 1 } });
    await h.sa.stop();
  } finally { registry._reset(); }
});

const MINI = {
  format: 1,
  id: 'mini',
  name: 'Plan and build',
  artifacts: { plan: 'plan.md', tasks: 'tasks.json', testReport: 'test-report.md' },
  phases: [
    { phase: 'plan', kind: 'author', role: 'planner', inputs: ['idea'], outputs: ['plan', 'tasks'] },
    { phase: 'implement', kind: 'per-task', role: 'implementer', inputs: ['tasks'] },
    { phase: 'test', kind: 'author', role: 'tester', inputs: ['tasks'], outputs: ['testReport'], test: true },
    { phase: 'accept', kind: 'human', inputs: ['testReport'] },
  ],
};

test('subplan round without a review phase', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const h = await harness({ handlers: handlersWith({ triage: triageSays(SUBPLAN), 'plan:feedback-plan': roundTasks([task('R1')]) }) });
    await fs.mkdir(path.join(h.root, 'workflows'), { recursive: true });
    await fs.writeFile(path.join(h.root, 'workflows', 'mini.json'), JSON.stringify(MINI));
    const job = await createJob(h, { fixture: null, workflow: 'mini' });
    const ready = await readyToTry(h, job);
    await giveFeedbackAndDrive(h, ready);
    assert.deepEqual(roundSteps(h, job.jobId, 1), [
      ['accept', null, 'triage', 'triage'],
      ['plan', null, 'feedback-plan', 'planner'],
      ['implement', 'R1', 'implement', 'implementer'],
      ['test', null, 'test', 'tester'],
    ]);
    const evs = h.events(job.jobId);
    const planEnd = evs.findIndex((e) => e.type === 'attempt-ended' && e.attemptId === h.started(job.jobId, 'plan').at(-1).attemptId);
    assert.equal(evs.slice(planEnd + 1).find((e) => e.type !== 'attempt-session').type, 'tasks-appended');
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('retry on round tasks-invalid reopens authoring', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    let reviews = 0;
    // The first plan review corrupts the round's tasks file after the planner
    // published it, so the append finds a collision.
    const corrupting = ({ card, publish }) => {
      reviews += 1;
      if (reviews === 1) writeFileSync(path.join(card.repos.find((r) => r.id === 'primary').worktree, ...card.inputs.tasks.split('/')), JSON.stringify([task('t1')]));
      return publish({ verdict: 'approve', findings: [] });
    };
    const h = await harness({ handlers: handlersWith({ triage: triageSays(SUBPLAN), 'plan:feedback-plan': roundTasks([task('R1')]), 'plan-review:review': corrupting }) });
    const job = await createFeature(h);
    const ready = await readyToTry(h, job);
    await h.sa.giveFeedback(ready.jobId, { needsYouSeq: ready.needsYouSeq, text: 'Add a goodbye.' });
    const stuck = await h.drive(job.jobId);
    assert.deepEqual(h.worker.errors, []);
    assert.deepEqual([stuck.state, stuck.reason, stuck.detail.why, stuck.detail.round], ['needs-you', 'stuck', 'tasks-invalid', 1]);
    const errors = stuck.detail.errors;
    assert.match(errors[0], /collides with an existing task/);
    const planner = h.started(job.jobId, 'plan').at(-1).attemptId;

    await h.sa.retryJob(job.jobId, { needsYouSeq: stuck.needsYouSeq, note: 'use new ids' });
    const retried = h.events(job.jobId).filter((e) => e.type === 'job-retried').at(-1);
    assert.deepEqual(
      { phase: retried.phase, task: retried.task, feedbackRound: retried.feedbackRound, reopen: retried.reopen, errors: retried.errors, fromAttemptId: retried.fromAttemptId },
      { phase: 'plan', task: null, feedbackRound: 1, reopen: true, errors, fromAttemptId: planner },
    );

    const done = await h.drive(job.jobId);
    assert.deepEqual(h.worker.errors, []);
    assert.deepEqual([done.state, done.reason], ['needs-you', 'ready-to-try']);
    const relaunch = h.started(job.jobId, 'plan').at(-1);
    assert.deepEqual([relaunch.purpose, relaunch.recovery, relaunch.previousAttemptId, relaunch.feedbackRound], ['feedback-plan', true, planner, 1]);
    const card = h.worker.cards().find((c) => c.attemptId === relaunch.attemptId);
    assert.deepEqual(card.retryErrors, errors);
    assert.equal(card.retryNote, 'use new ids');
    assert.deepEqual(roundSteps(h, job.jobId, 1), [
      ['accept', null, 'triage', 'triage'],
      ['plan', null, 'feedback-plan', 'planner'],
      ['plan-review', null, 'review', 'plan-reviewer'],
      ['plan', null, 'feedback-plan', 'planner'],
      ['plan-review', null, 'review', 'plan-reviewer'],
      ['implement', 'R1', 'implement', 'implementer'],
      ['implement', 'R1', 'task-review', 'task-reviewer'],
      ['test', null, 'test', 'tester'],
    ]);
    assert.deepEqual(h.started(job.jobId, 'plan-review').map((e) => e.round), [1, 1]);
    assert.deepEqual(h.events(job.jobId).filter((e) => e.type === 'tasks-appended').map((e) => e.tasks.map((t) => t.id)), [['R1']]);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('retry in a round restores an original artifact a round worker changed', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    let plans = 0;
    // The first round planner also rewrites the job's original plan.md, which
    // the round may not change; every later result in the round is refused.
    const planner = ({ card, publish }) => {
      plans += 1;
      if (plans === 1) writeFileSync(path.join(card.repos.find((r) => r.id === 'primary').worktree, ...`${card.artifactRoot}/plan.md`.split('/')), '# plan, rewritten\n');
      return publish({}, { content: { tasks: JSON.stringify([task('R1')], null, 2) } });
    };
    const h = await harness({ handlers: handlersWith({ triage: triageSays(SUBPLAN), 'plan:feedback-plan': planner }) });
    const job = await createFeature(h);
    const ready = await readyToTry(h, job);
    const original = (await ledgerFiles(ready))['plan.md'];
    await h.sa.giveFeedback(ready.jobId, { needsYouSeq: ready.needsYouSeq, text: 'Add a goodbye.' });
    const stuck = await h.drive(job.jobId);
    assert.deepEqual(h.worker.errors, []);
    assert.deepEqual([stuck.state, stuck.reason], ['needs-you', 'stuck']);
    const refused = h.ended(job.jobId).filter((e) => e.reason === 'invalid-result').map((e) => e.detail);
    assert.ok(refused.length > 0);
    for (const detail of refused) assert.equal(detail, `changed since feedback was given: ${ledgerOf(job)}/plan.md (the user's Retry restores the original)`);

    await h.sa.retryJob(job.jobId, { needsYouSeq: stuck.needsYouSeq });
    assert.equal((await ledgerFiles(job))['plan.md'], original, 'Retry restored the original plan.md byte for byte');
    const done = await h.drive(job.jobId);
    assert.deepEqual(h.worker.errors, []);
    assert.deepEqual([done.state, done.reason], ['needs-you', 'ready-to-try']);
    assert.equal(h.ended(job.jobId).filter((e) => e.attemptId === h.started(job.jobId, 'plan').at(-1).attemptId)[0].outcome, 'done');
    assert.equal((await ledgerFiles(job))['plan.md'], original);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('a triage summary is kept whole on the decision; the attempt summary is still cut', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const summary = Array.from({ length: 80 }, (_, i) => `word${i}`).join(' ');
    const h = await harness({ handlers: handlersWith({ triage: triageSays({ ...SEPARATE, summary }) }) });
    const job = await createFeature(h);
    const ready = await readyToTry(h, job);
    const done = await giveFeedbackAndDrive(h, ready);
    const triage = done.attempts.find((a) => a.purpose === 'triage');
    assert.equal(triage.triage.summary, summary);
    assert.equal(triage.summary.split(' ').length, 60);
    await h.sa.stop();
  } finally { registry._reset(); }
});

// --- Job modes: hand over, Guided checkpoints, live recovery ---

// A live brainstorm needs no brief headings: the brief is written with the user.
const LIVE_BRIEF = { 'brainstorm:ask': ({ publish }) => publish({ questions: [] }) };
const createGuided = (h, over = {}) => createFeature(h, { mode: 'guided', ...over });
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const startedIn = (phase, count) => (job, events) => events.filter((e) => e.type === 'attempt-started' && e.dir && e.phase === phase).length >= count;

async function guidedAtSpecCheckpoint(over = {}) {
  const h = await harness({ handlers: handlersWith({ ...LIVE_BRIEF, ...over }) });
  const job = await createGuided(h);
  const parked = await h.drive(job.jobId);
  assert.deepEqual(h.worker.errors, []);
  assert.deepEqual([parked.state, parked.reason, parked.detail.phase], ['needs-you', 'checkpoint', 'spec-review']);
  return { h, job, parked };
}

test('a guided job stops at the spec checkpoint and continues', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const { h, job, parked } = await guidedAtSpecCheckpoint();
    assert.deepEqual(parked.detail, { phase: 'spec-review', visit: 1, feedback: true, artifacts: ['spec'] });
    assert.deepEqual(steps(h.started(job.jobId)), [
      ['brainstorm', null, 'ask', 'brainstormer'],
      ['spec', null, 'author', 'spec-writer'],
      ['spec-review', null, 'review', 'spec-reviewer'],
    ]);
    assert.equal(h.started(job.jobId, 'brainstorm')[0].live, true);

    const resumed = await h.sa.answerCheckpoint(job.jobId, { needsYouSeq: parked.needsYouSeq, action: 'continue' });
    assert.deepEqual([resumed.state, resumed.checkpoint], ['running', null]);
    const continued = h.events(job.jobId).at(-1);
    assert.deepEqual([continued.type, continued.phase, continued.visit, continued.forNeedsYouSeq], ['checkpoint-continued', 'spec-review', 1, parked.needsYouSeq]);
    assert.equal('text' in continued || 'baseline' in continued, false);

    const next = await h.drive(job.jobId);
    assert.deepEqual(h.worker.errors, []);
    assert.deepEqual([next.state, next.reason, next.detail.phase, next.detail.artifacts], ['needs-you', 'checkpoint', 'plan-review', ['plan', 'tasks']]);
    assert.deepEqual(steps(h.started(job.jobId)).slice(3), [['plan', null, 'author', 'planner'], ['plan-review', null, 'review', 'plan-reviewer']]);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('checkpoint feedback reruns the spec author with the note and a fresh review', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const { h, job, parked } = await guidedAtSpecCheckpoint();
    const specFile = path.join(primaryWt(job), ...artifactPaths(job).spec.split('/'));
    const seen = readFileSync(specFile);
    const got = await h.sa.answerCheckpoint(job.jobId, { needsYouSeq: parked.needsYouSeq, action: 'feedback', text: '  Name the config file.  ' });
    assert.equal(got.state, 'running');
    const fed = h.events(job.jobId).at(-1);
    assert.deepEqual(
      { type: fed.type, phase: fed.phase, visit: fed.visit, forNeedsYouSeq: fed.forNeedsYouSeq, text: fed.text, baseline: fed.baseline },
      { type: 'checkpoint-feedback', phase: 'spec-review', visit: 1, forNeedsYouSeq: parked.needsYouSeq, text: 'Name the config file.', baseline: { spec: sha256(seen) } },
    );

    const again = await h.drive(job.jobId);
    assert.deepEqual(h.worker.errors, []);
    assert.deepEqual([again.state, again.reason, again.detail.phase, again.detail.visit], ['needs-you', 'checkpoint', 'spec-review', 2]);
    assert.deepEqual(steps(h.started(job.jobId)).slice(3), [['spec', null, 'author', 'spec-writer'], ['spec-review', null, 'review', 'spec-reviewer']]);
    const [revise, review] = h.worker.cards().slice(-2);
    assert.equal(revise.checkpointNote, 'Name the config file.');
    assert.equal(review.checkpointNote, undefined);
    assert.equal(review.previousFindings, null, 'nothing from the first visit is read as current');
    assert.ok(Object.values(review.outputs).includes(`${ledgerOf(job)}/reviews/spec-review-c1-r1.md`), JSON.stringify(review.outputs));
    assert.notEqual(sha256(readFileSync(specFile)), sha256(seen), 'the revise changed the spec');
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('hand over sends first and records once', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const h = await harness({ handlers: handlersWith({ 'brainstorm:ask': () => HOLD }) });
    const job = await createFeature(h, { mode: 'semi-automatic' });
    await h.drive(job.jobId, launchedIn('brainstorm'));
    const [{ attemptId, live }] = h.started(job.jobId, 'brainstorm');
    assert.equal(live, true);
    const sent = [];
    let failNext = true;
    const send = h.factory.registry.sendInput;
    h.factory.registry.sendInput = async (id, text) => {
      if (text === HAND_OVER_TEXT) {
        sent.push(id);
        if (failNext) {
          failNext = false;
          throw new Error('the session went away');
        }
      }
      return send(id, text);
    };
    const handovers = () => h.events(job.jobId).filter((e) => e.type === 'attempt-handover');

    await assert.rejects(h.sa.handOver(job.jobId, attemptId), /the session went away/);
    assert.deepEqual(handovers(), [], 'a failed send records nothing');
    assert.deepEqual(await h.sa.handOver(job.jobId, attemptId), { alreadyRequested: false });
    assert.deepEqual(await h.sa.handOver(job.jobId, attemptId), { alreadyRequested: true });
    assert.equal(sent.length, 2, 'the failed send and one more; the repeat sends nothing');
    assert.deepEqual(handovers().map((e) => e.attemptId), [attemptId]);
    assert.equal(h.store.get(job.jobId).attempts.find((a) => a.attemptId === attemptId).handedOver, true);
    await rejectsWith(h.sa.handOver(job.jobId, 'no-such-attempt'), 'ERR_INVALID_STATE');
    await rejectsWith(h.sa.handOver('no-such-job', attemptId), 'ERR_UNKNOWN_JOB');
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('a typed reply reaches a live worker waiting in its chat, once per wait', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const h = await harness({ handlers: handlersWith({ 'brainstorm:ask': () => IDLE }) });
    const job = await createFeature(h, { mode: 'semi-automatic' });
    await h.drive(job.jobId, launchedIn('brainstorm'));
    const [{ attemptId }] = h.started(job.jobId, 'brainstorm');
    await h.drive(job.jobId, () => h.sa.liveTurn(job.jobId)?.status === 'reply');
    const { waitId } = h.sa.liveTurn(job.jobId);
    const sent = [];
    const send = h.factory.registry.sendInput;
    h.factory.registry.sendInput = async (id, text) => { sent.push(text); return send(id, text); };

    await rejectsWith(h.sa.replyLive(job.jobId, attemptId, { waitId, text: '   ' }), 'ERR_INVALID_ANSWER');
    await rejectsWith(h.sa.replyLive(job.jobId, attemptId, { waitId, text: 'x'.repeat(4001) }), 'ERR_INVALID_ANSWER');
    await rejectsWith(h.sa.replyLive(job.jobId, attemptId, { text: 'B' }), 'ERR_INVALID_ANSWER');
    await rejectsWith(h.sa.replyLive(job.jobId, attemptId, { waitId: 't:stale', text: 'B' }), 'ERR_REQUEST_GONE');
    assert.deepEqual(sent, [], 'nothing sent for a refused reply');
    assert.deepEqual(await h.sa.replyLive(job.jobId, attemptId, { waitId, text: '  B, grouped  ' }), { sent: true });
    assert.deepEqual(sent, ['B, grouped']);
    await rejectsWith(h.sa.replyLive(job.jobId, attemptId, { waitId, text: 'B' }), 'ERR_REQUEST_GONE');
    await rejectsWith(h.sa.replyLive(job.jobId, 'no-such-attempt', { waitId, text: 'B' }), 'ERR_INVALID_STATE');
    await rejectsWith(h.sa.replyLive('no-such-job', attemptId, { waitId, text: 'B' }), 'ERR_UNKNOWN_JOB');
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('hand over refuses an attempt that is not a live chat in flight', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const { h, job } = await guidedAtSpecCheckpoint();
    const [brainstorm] = h.started(job.jobId, 'brainstorm');
    const [spec] = h.started(job.jobId, 'spec');
    await rejectsWith(h.sa.handOver(job.jobId, brainstorm.attemptId), 'ERR_INVALID_STATE');
    await rejectsWith(h.sa.handOver(job.jobId, spec.attemptId), 'ERR_INVALID_STATE');
    assert.equal(h.events(job.jobId).some((e) => e.type === 'attempt-handover'), false);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('a stale or missing needsYouSeq is refused through the library', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const { h, job, parked } = await guidedAtSpecCheckpoint();
    const seq = parked.needsYouSeq;
    const count = h.events(job.jobId).length;
    const answer = (opts) => h.sa.answerCheckpoint(job.jobId, opts);
    await rejectsWith(answer({ action: 'continue' }), 'ERR_INVALID_REQUEST');
    await rejectsWith(answer({ needsYouSeq: String(seq), action: 'continue' }), 'ERR_INVALID_REQUEST');
    await rejectsWith(answer({ needsYouSeq: seq - 1, action: 'continue' }), 'ERR_INVALID_STATE');
    await assert.rejects(answer({ needsYouSeq: seq, action: 'skip' }), { code: 'ERR_INVALID_REQUEST', message: 'superagent: action must be continue or feedback' });
    await rejectsWith(answer({ needsYouSeq: seq }), 'ERR_INVALID_REQUEST');
    for (const text of ['', '   ', 'x'.repeat(4001), 5, undefined]) {
      await assert.rejects(answer({ needsYouSeq: seq, action: 'feedback', text }), { code: 'ERR_INVALID_REQUEST', message: 'superagent: feedback must be 1-4000 characters' }, String(text));
    }
    assert.equal(h.events(job.jobId).length, count, 'nothing appended');

    const other = await createFeature(h, { title: 'Ready one' });
    const ready = await readyToTry(h, other);
    await rejectsWith(h.sa.answerCheckpoint(other.jobId, { needsYouSeq: ready.needsYouSeq, action: 'continue' }), 'ERR_INVALID_STATE');

    await answer({ needsYouSeq: seq, action: 'continue' });
    await rejectsWith(answer({ needsYouSeq: seq, action: 'continue' }), 'ERR_INVALID_STATE');
    assert.equal(h.events(job.jobId).filter((e) => e.type === 'checkpoint-continued').length, 1);
    await h.sa.stop();
  } finally { registry._reset(); }
});

const LOOSE = {
  format: 1,
  id: 'loose',
  name: 'Spec, notes, then a late review',
  artifacts: { spec: 'spec.md', notes: 'notes.md' },
  phases: [
    { phase: 'spec', kind: 'author', role: 'spec-writer', inputs: ['idea'], outputs: ['spec'] },
    { phase: 'notes', kind: 'author', role: 'planner', inputs: ['spec'], outputs: ['notes'] },
    { phase: 'spec-review', kind: 'review', role: 'spec-reviewer', author: 'spec-writer', target: 'spec', maxRounds: 3 },
    { phase: 'accept', kind: 'human', inputs: ['spec', 'notes'] },
  ],
};

test('checkpoint feedback is refused where the checkpoint takes none', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const h = await harness({ handlers: handlersWith({ 'notes:author': ({ publish }) => publish() }) });
    await fs.mkdir(path.join(h.root, 'workflows'), { recursive: true });
    await fs.writeFile(path.join(h.root, 'workflows', 'loose.json'), JSON.stringify(LOOSE));
    const job = await createJob(h, { fixture: null, workflow: 'loose', mode: 'guided' });
    let parked = await h.drive(job.jobId);
    for (const phase of ['spec', 'notes']) {
      assert.deepEqual([parked.reason, parked.detail.phase, parked.detail.feedback], ['checkpoint', phase, true]);
      await h.sa.answerCheckpoint(job.jobId, { needsYouSeq: parked.needsYouSeq, action: 'continue' });
      parked = await h.drive(job.jobId);
    }
    assert.deepEqual(h.worker.errors, []);
    assert.deepEqual([parked.reason, parked.detail.phase, parked.detail.feedback], ['checkpoint', 'spec-review', false]);
    const count = h.events(job.jobId).length;
    await assert.rejects(
      h.sa.answerCheckpoint(job.jobId, { needsYouSeq: parked.needsYouSeq, action: 'feedback', text: 'Rename it.' }),
      { code: 'ERR_INVALID_REQUEST', message: 'superagent: this checkpoint takes no feedback' },
    );
    assert.equal(h.events(job.jobId).length, count);
    await h.sa.answerCheckpoint(job.jobId, { needsYouSeq: parked.needsYouSeq, action: 'continue' });
    const ready = await h.drive(job.jobId);
    assert.deepEqual([ready.state, ready.reason], ['needs-you', 'ready-to-try']);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('a checkpoint answer that lands before its append rejects is confirmed, not repeated', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const { h, job, parked } = await guidedAtSpecCheckpoint();
    const append = h.store.append;
    const failures = { before: 0, after: 0 };
    h.store.append = async (jobId, event) => {
      if (event.type === 'checkpoint-continued' && failures.before === 0) {
        failures.before += 1;
        throw new Error('disk full before the write');
      }
      const out = await append.call(h.store, jobId, event);
      if (event.type === 'checkpoint-feedback' && failures.after === 0) {
        failures.after += 1;
        throw new Error('disk full after the write');
      }
      return out;
    };
    const answer = (opts) => h.sa.answerCheckpoint(job.jobId, { needsYouSeq: parked.needsYouSeq, ...opts });

    await assert.rejects(answer({ action: 'continue' }), /disk full before the write/);
    assert.equal(h.store.get(job.jobId).reason, 'checkpoint', 'an append that did not land changes nothing');

    const got = await answer({ action: 'feedback', text: 'Name the config file.' });
    assert.deepEqual(failures, { before: 1, after: 1 });
    assert.equal(got.state, 'running');
    assert.deepEqual(got.checkpointResponses, [{ forNeedsYouSeq: parked.needsYouSeq, action: 'feedback' }]);
    assert.equal(got.visits.spec, 2);
    await rejectsWith(answer({ action: 'feedback', text: 'Name the config file.' }), 'ERR_INVALID_STATE');
    const evs = h.events(job.jobId);
    assert.equal(evs.filter((e) => e.type === 'checkpoint-feedback').length, 1);
    assert.equal(evs.filter((e) => e.type === 'checkpoint-continued').length, 0);
    await h.sa.stop();
  } finally { registry._reset(); }
});

function stubTranscripts() {
  const stub = {
    status: 'found',
    fileFor: (attemptId) => path.join(shared.root, `transcript-${attemptId}.jsonl`),
    find: async (job, attempt) => (stub.status === 'found' ? { status: 'found', file: stub.fileFor(attempt.attemptId), claudeSessionId: 'c1', cwd: shared.root } : { status: 'missing' }),
    usage: async () => { throw new Error('stubTranscripts: no usage in this test'); },
    verify: async () => false,
  };
  return stub;
}

test('a live recovery card names the previous transcript', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const transcripts = stubTranscripts();
    let h = await harness({ handlers: handlersWith({ 'brainstorm:ask': () => HOLD }), transcripts });
    const job = await createFeature(h, { mode: 'semi-automatic' });
    await h.drive(job.jobId, launchedIn('brainstorm'));
    const [first] = h.started(job.jobId, 'brainstorm');
    assert.equal(h.worker.cards()[0].previousTranscript, undefined, 'a first attempt has no previous transcript');

    for (const [n, expected] of [[2, () => transcripts.fileFor(first.attemptId)], [3, () => null]]) {
      if (n === 3) transcripts.status = 'missing';
      await h.sa.stop();
      h = await h.restart();
      await h.sa.start();
      await h.drive(job.jobId, startedIn('brainstorm', n));
      const recovery = h.started(job.jobId, 'brainstorm').at(-1);
      const previous = h.started(job.jobId, 'brainstorm').at(-2);
      assert.deepEqual([recovery.live, recovery.recovery, recovery.previousAttemptId], [true, true, previous.attemptId]);
      assert.equal(h.ended(job.jobId).find((e) => e.attemptId === previous.attemptId).outcome, 'interrupted');
      const [card] = h.worker.cards();
      assert.equal(card.attemptId, recovery.attemptId);
      assert.equal(card.previousTranscript, expected(), `recovery ${n - 1}`);
    }
    await h.sa.stop();
  } finally { registry._reset(); }
});

// --- Job modes end to end: scripted Semi-Automatic and Guided runs of the shipped feature workflow ---

const checkpointPhases = (h, jobId) => h.events(jobId).filter((e) => e.type === 'needs-you' && e.reason === 'checkpoint').map((e) => e.detail.phase);

async function continueAt(h, parked, phase, feedback = true) {
  assert.deepEqual([parked.state, parked.reason, parked.detail.phase, parked.detail.feedback], ['needs-you', 'checkpoint', phase, feedback]);
  await h.sa.answerCheckpoint(parked.jobId, { needsYouSeq: parked.needsYouSeq, action: 'continue' });
  const next = await h.drive(parked.jobId);
  assert.deepEqual(h.worker.errors, []);
  return next;
}

test('semi-automatic: a live brainstorm that idles, then hands over, reaches ready-to-try with no stand-in attempt', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const messages = [];
    const onMessage = (text, { card, publish }) => {
      messages.push([card.phaseId, text]);
      return text === HAND_OVER_TEXT ? publish({ questions: [] }) : HOLD;
    };
    const h = await harness({ handlers: handlersWith({ 'brainstorm:ask': () => IDLE }), onMessage });
    const job = await createFeature(h, { mode: 'semi-automatic' });
    await h.drive(job.jobId, launchedIn('brainstorm'));
    const [{ attemptId }] = h.started(job.jobId, 'brainstorm');
    // 30 minutes with the turn idle and no result, past limits.stallMinutes.
    for (let i = 0; i < 5; i++) await tickOnce(h);
    const waiting = h.store.get(job.jobId);
    assert.equal(waiting.state, 'running');
    assert.deepEqual(['liveChat', 'outcome'].map((k) => waiting.attempts.find((a) => a.attemptId === attemptId)[k]), [true, null]);
    assert.deepEqual(messages, [], 'nothing was sent after the card');

    assert.deepEqual(await h.sa.handOver(job.jobId, attemptId), { alreadyRequested: false });
    const done = await h.drive(job.jobId);
    assert.deepEqual(h.worker.errors, []);
    assert.deepEqual([done.state, done.reason], ['needs-you', 'ready-to-try']);
    assert.deepEqual(messages, [['brainstorm', HAND_OVER_TEXT]], 'the hand-over was the only message after the card');
    assert.equal(done.attempts.some((a) => a.role === 'stand-in'), false);
    assert.deepEqual(done.attempts.filter((a) => a.phase === 'brainstorm').map((a) => [a.attemptId, a.purpose, a.liveChat, a.outcome]), [[attemptId, 'ask', true, 'done']]);
    assert.deepEqual(h.events(job.jobId).filter((e) => e.type === 'attempt-nudged'), []);
    assert.deepEqual(h.events(job.jobId).filter((e) => e.type === 'attempt-handover').map((e) => e.attemptId), [attemptId]);
    assert.deepEqual(h.started(job.jobId).filter((e) => e.live).map((e) => e.attemptId), [attemptId], 'only the creative phase ran live');
    assert.deepEqual(brainstormLog(done), []);
    assert.equal(checkpointPhases(h, job.jobId).length, 0);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('guided: stops at spec, plan and implement checkpoints, one feedback round on spec, then ready-to-try', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const { h, job, parked } = await guidedAtSpecCheckpoint();
    await h.sa.answerCheckpoint(job.jobId, { needsYouSeq: parked.needsYouSeq, action: 'feedback', text: 'Name the config file.' });
    let next = await h.drive(job.jobId);
    assert.deepEqual(h.worker.errors, []);
    assert.equal(next.detail.visit, 2);
    next = await continueAt(h, next, 'spec-review');
    next = await continueAt(h, next, 'plan-review');
    const done = await continueAt(h, next, 'implement');
    assert.deepEqual([done.state, done.reason], ['needs-you', 'ready-to-try']);
    assert.deepEqual(checkpointPhases(h, job.jobId), ['spec-review', 'spec-review', 'plan-review', 'implement']);
    assert.deepEqual(steps(h.started(job.jobId)), [
      ['brainstorm', null, 'ask', 'brainstormer'],
      ['spec', null, 'author', 'spec-writer'],
      ['spec-review', null, 'review', 'spec-reviewer'],
      ['spec', null, 'author', 'spec-writer'],
      ['spec-review', null, 'review', 'spec-reviewer'],
      ['plan', null, 'author', 'planner'],
      ['plan-review', null, 'review', 'plan-reviewer'],
      ['implement', 'T1', 'implement', 'implementer'],
      ['implement', 'T1', 'task-review', 'task-reviewer'],
      ['implement', 'T2', 'implement', 'implementer'],
      ['implement', 'T2', 'task-review', 'task-reviewer'],
      ['test', null, 'test', 'tester'],
    ]);
    const specs = h.started(job.jobId, 'spec');
    assert.deepEqual(specs.map((e) => [e.checkpointRound, e.checkpointNote]), [[undefined, undefined], [1, 'Name the config file.']]);
    const reviews = h.started(job.jobId, 'spec-review');
    const reviewFiles = (attemptId) => Object.values(h.worker.cards().find((c) => c.attemptId === attemptId).outputs);
    assert.ok(reviewFiles(reviews[0].attemptId).includes(`${ledgerOf(job)}/reviews/spec-review-r1.md`));
    assert.ok(reviewFiles(reviews[1].attemptId).includes(`${ledgerOf(job)}/reviews/spec-review-c1-r1.md`));
    const files = await ledgerFiles(done);
    for (const rel of ['reviews/spec-review-r1.md', 'reviews/spec-review-c1-r1.md']) assert.ok(rel in files, rel);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('guided with a creative live failure goes stuck live-ended and Retry relaunches live', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const gaveUp = { status: 'failed', artifacts: [], summary: 'We agreed the idea cannot work as stated.', question: null };
    const router = fakeRouter();
    const h = await harness({ handlers: handlersWith({ 'brainstorm:ask': firstThen(gaveUp, ({ publish }) => publish({ questions: [] })) }), router });
    const job = await createGuided(h);
    const stuck = await h.drive(job.jobId);
    assert.deepEqual(h.worker.errors, []);
    assert.deepEqual([stuck.state, stuck.reason, stuck.detail.why, stuck.detail.phase, stuck.detail.summary], ['needs-you', 'stuck', 'live-ended', 'brainstorm', gaveUp.summary]);
    const [first] = h.started(job.jobId, 'brainstorm');
    assert.equal(first.live, true);
    assert.deepEqual([endOf(h, job.jobId, first.attemptId).outcome, endOf(h, job.jobId, first.attemptId).reason], ['failed', 'failed']);
    assert.equal(router.requests.length, 0, 'no router call');

    await h.sa.retryJob(job.jobId, { needsYouSeq: stuck.needsYouSeq, note: 'Keep it to one endpoint.' });
    const parked = await h.drive(job.jobId);
    assert.deepEqual(h.worker.errors, []);
    assert.deepEqual([parked.reason, parked.detail.phase], ['checkpoint', 'spec-review']);
    const relaunch = h.started(job.jobId, 'brainstorm').at(-1);
    assert.equal(h.started(job.jobId, 'brainstorm').length, 2);
    assert.deepEqual([relaunch.live, relaunch.recovery, relaunch.previousAttemptId, relaunch.retryNote], [true, true, first.attemptId, 'Keep it to one endpoint.']);
    const card = h.worker.cards().find((c) => c.attemptId === relaunch.attemptId);
    assert.deepEqual([card.live, card.retryNote], [true, 'Keep it to one endpoint.']);
    assert.equal(endOf(h, job.jobId, relaunch.attemptId).outcome, 'done');
    assert.equal(router.requests.length, 0);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('guided feedback round: subplan checkpoint is continue-only, then implement runs the round\'s tasks', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const h = await harness({ handlers: handlersWith({ triage: triageSays(SUBPLAN), 'plan:feedback-plan': roundTasks([task('R1', { dependsOn: ['T1'] }), task('R2', { dependsOn: ['R1'] })]) }) });
    const job = await createGuided(h);
    const ready = await readyToTry(h, job);
    await h.sa.giveFeedback(ready.jobId, { needsYouSeq: ready.needsYouSeq, text: 'Add a goodbye endpoint.' });
    const planned = await h.drive(job.jobId);
    assert.deepEqual(h.worker.errors, []);
    assert.deepEqual([planned.state, planned.reason, planned.detail.phase, planned.detail.feedback], ['needs-you', 'checkpoint', 'plan-review', false]);
    assert.deepEqual(roundSteps(h, job.jobId, 1), [
      ['accept', null, 'triage', 'triage'],
      ['plan', null, 'feedback-plan', 'planner'],
      ['plan-review', null, 'review', 'plan-reviewer'],
    ]);
    await assert.rejects(
      h.sa.answerCheckpoint(job.jobId, { needsYouSeq: planned.needsYouSeq, action: 'feedback', text: 'Split R1.' }),
      { code: 'ERR_INVALID_REQUEST', message: 'superagent: this checkpoint takes no feedback' },
    );

    const built = await continueAt(h, planned, 'plan-review', false);
    assert.deepEqual([built.reason, built.detail.phase, built.detail.feedback], ['checkpoint', 'implement', true]);
    assert.deepEqual(built.tasks.map((t) => [t.id, t.origin]), [['T1', 'plan'], ['R1', 'feedback'], ['R2', 'feedback']]);
    assert.deepEqual(roundSteps(h, job.jobId, 1).slice(3), [
      ['implement', 'R1', 'implement', 'implementer'],
      ['implement', 'R1', 'task-review', 'task-reviewer'],
      ['implement', 'R2', 'implement', 'implementer'],
      ['implement', 'R2', 'task-review', 'task-reviewer'],
    ]);
    assert.equal(h.started(job.jobId, 'implement').some((e) => e.task === 'T1'), false, 'the plan task is not run again');

    const done = await continueAt(h, built, 'implement');
    assert.deepEqual([done.state, done.reason], ['needs-you', 'ready-to-try']);
    assert.deepEqual(roundSteps(h, job.jobId, 1).slice(7), [['test', null, 'test', 'tester']]);
    assert.deepEqual(checkpointPhases(h, job.jobId), ['plan-review', 'implement']);
    await h.sa.stop();
  } finally { registry._reset(); }
});

// A result rejected only for committed test files, accepted without a rerun.
const TEST_FILE = 'tests/a.test.mjs';
const withTestFile = (fields = {}) => ({ card, publish }) => publish(fields, { files: { ...codeFiles(card), [TEST_FILE]: `// ${card.attemptId}\n` } });

async function stuckOnTestFile(over = {}) {
  const h = await harness({ handlers: handlersWith({ implement: withTestFile(), ...over }) });
  const job = await createJob(h);
  await fastForward(h, job, 'implement', { tasks: [task('T1')] });
  const stuck = await h.drive(job.jobId);
  assert.deepEqual([stuck.state, stuck.reason, stuck.commitTests], ['needs-you', 'stuck', false]);
  const offer = testOverrideOffer(stuck);
  const attempt = offer ? stuck.attempts.find((a) => a.attemptId === offer.attemptId) : null;
  return { h, job, stuck, offer, attempt };
}

const acceptResult = (h, job, opts) => h.sa.acceptRejectedResult(job.jobId, opts);

test('accept-result continues the job', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const { h, job, stuck, offer } = await stuckOnTestFile();
    assert.ok(offer, 'a test-file rejection is offered');
    const count = h.events(job.jobId).length;
    const sessions = h.factory.calls.length;
    const got = await acceptResult(h, job, { needsYouSeq: stuck.needsYouSeq, attemptId: offer.attemptId });
    const appended = h.events(job.jobId).slice(count);
    assert.deepEqual(appended.map((e) => e.type), ['job-settings-changed', 'attempt-overridden']);
    assert.equal(appended[0].commitTests, true);
    assert.deepEqual([appended[1].attemptId, appended[1].forNeedsYouSeq], [offer.attemptId, stuck.needsYouSeq]);
    assert.deepEqual([got.state, got.commitTests], ['running', true]);
    const overridden = got.attempts.find((a) => a.attemptId === offer.attemptId);
    assert.deepEqual([overridden.outcome, overridden.overridden], ['done', true]);
    assert.equal(h.factory.calls.length, sessions, 'nothing launched by the accept');
    await h.drive(job.jobId, (j, events) => events.some((e) => e.type === 'attempt-started' && e.purpose === 'task-review'));
    assert.deepEqual(steps(h.started(job.jobId)).at(-1), ['implement', 'T1', 'task-review', 'task-reviewer']);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('accept-result refuses a changed result.json, a moved branch and a changed ledger output', { timeout: TEST_TIMEOUT_MS }, async () => {
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const cases = {
    'result.json': async ({ attempt }) => {
      const file = path.join(attempt.dir, 'result.json');
      await fs.writeFile(file, `${await fs.readFile(file, 'utf8')} `);
      return /result\.json/;
    },
    branch: async ({ job }) => {
      git(job.repos[0].worktree, 'commit', '-q', '--allow-empty', '-m', 'moved');
      return /the job branch moved in primary \(was [0-9a-f]{7}, now [0-9a-f]{7}\)/;
    },
    output: async ({ job, attempt }) => {
      const rel = Object.keys(attempt.override.payload.outputs)[0];
      await fs.writeFile(path.join(job.repos[0].worktree, ...rel.split('/')), '# edited\n');
      return new RegExp(rel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    },
    'missing output': async ({ job, attempt }) => {
      const rel = Object.keys(attempt.override.payload.outputs)[0];
      await fs.rm(path.join(job.repos[0].worktree, ...rel.split('/')));
      return new RegExp(rel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    },
  };
  for (const [name, change] of Object.entries(cases)) {
    try {
      const s = await stuckOnTestFile();
      assert.ok(s.offer, name);
      assert.ok(Object.keys(s.attempt.override.payload.outputs).length > 0, 'the implementer has a required output');
      const what = await change(s);
      const count = s.h.events(s.job.jobId).length;
      await assert.rejects(acceptResult(s.h, s.job, { needsYouSeq: s.stuck.needsYouSeq, attemptId: s.offer.attemptId }), (err) => {
        assert.equal(err.code, 'ERR_RESULT_CHANGED', name);
        assert.match(err.message, what, name);
        return true;
      });
      assert.equal(s.h.events(s.job.jobId).length, count, `${name}: nothing appended`);
      assert.equal(s.h.store.get(s.job.jobId).commitTests, false, name);
      await s.h.sa.stop();
    } finally { registry._reset(); }
  }
});

test('accept-result refuses a stale or missing needsYouSeq and a wrong attemptId', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const { h, job, stuck, offer } = await stuckOnTestFile();
    const count = h.events(job.jobId).length;
    await rejectsWith(acceptResult(h, job, { attemptId: offer.attemptId }), 'ERR_INVALID_REQUEST');
    await rejectsWith(acceptResult(h, job, { needsYouSeq: String(stuck.needsYouSeq), attemptId: offer.attemptId }), 'ERR_INVALID_REQUEST');
    await rejectsWith(acceptResult(h, job, { needsYouSeq: stuck.needsYouSeq - 1, attemptId: offer.attemptId }), 'ERR_INVALID_STATE');
    const earlier = stuck.attempts.find((a) => a.phase === 'implement' && a.attemptId !== offer.attemptId);
    assert.ok(earlier, 'an earlier failed implement attempt');
    await rejectsWith(acceptResult(h, job, { needsYouSeq: stuck.needsYouSeq, attemptId: earlier.attemptId }), 'ERR_INVALID_STATE');
    await rejectsWith(acceptResult(h, job, { needsYouSeq: stuck.needsYouSeq, attemptId: 'nope' }), 'ERR_INVALID_STATE');
    assert.equal(h.events(job.jobId).length, count, 'nothing appended');
    assert.equal(h.store.get(job.jobId).commitTests, false);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('accept-result on a tester failure routes a fix task', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const findings = [{ id: 'E1', severity: 'major', text: 'GET /hello returns 500' }];
    const { h, job, stuck, offer } = await stuckOnTestFile({
      implement: publishCode(),
      test: ({ card, publish }) => publish({ status: 'failed', summary: '1 test fails', findings }, { files: { [TEST_FILE]: `// ${card.attemptId}\n` } }),
    });
    assert.equal(stuck.detail.phase, 'test');
    assert.ok(offer, 'a tester failure with findings is offered');
    await acceptResult(h, job, { needsYouSeq: stuck.needsYouSeq, attemptId: offer.attemptId });
    await h.drive(job.jobId, lastEvent('test-routed'));
    const routed = h.events(job.jobId).at(-1);
    assert.equal(routed.attemptId, offer.attemptId);
    assert.equal(routed.task.acceptance, 'GET /hello returns 500');
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('no offer for a blocked result', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const { h, job, stuck, offer } = await stuckOnTestFile({ implement: withTestFile({ status: 'blocked', summary: 'Cannot go on.' }) });
    assert.equal(offer, null);
    const { needsYou } = jobDetail(stuck, { isLive: () => false });
    assert.equal(needsYou.testOverride, null);
    assert.equal(needsYou.testOverrideRefused, 'the worker published blocked; use Retry');
    await rejectsWith(acceptResult(h, job, { needsYouSeq: stuck.needsYouSeq, attemptId: stuck.attempts.at(-1).attemptId }), 'ERR_INVALID_STATE');
    await h.sa.stop();
  } finally { registry._reset(); }
});
