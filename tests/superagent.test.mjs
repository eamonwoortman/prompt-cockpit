import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import * as registry from '../src/session-registry.js';
import { tempDir, initRepo, sessionFactory, scriptedWorker, jobCreated, deferred, taskCreated, ev, missingTranscripts, T0, MIN } from './superagent-helpers.mjs';
import { createSuperagentStore } from '../src/superagent/store.js';
import { createSuperagentConfig, defaultConfig, MILESTONE_1_PIPELINE, MILESTONE_2_PIPELINE } from '../src/superagent/config.js';
import { RESULT_FILE, artifactPaths, attemptDir } from '../src/superagent/results.js';
import { createWorktree, defaultGit, slugify } from '../src/superagent/worktree.js';
import { createSuperagent, TICK_MS } from '../src/superagent/index.js';
import { workflowsDir } from '../src/superagent/workflows.js';
import { jobDetail } from '../src/superagent/view-model.js';

const quiet = () => {};
const gitIn = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const branchExists = (repo, branch) => {
  try {
    gitIn(repo, 'show-ref', '--verify', '--quiet', `refs/heads/${branch}`);
    return true;
  } catch {
    return false;
  }
};

async function harness({ configJson = {}, ...over } = {}) {
  registry._reset();
  const root = await tempDir('sa-index-');
  const repo = path.join(root, 'repo');
  const baseSha = await initRepo(repo);
  const configFile = path.join(root, 'config.json');
  await fs.writeFile(configFile, JSON.stringify({ allowUnattendedWorkers: true, ...(typeof configJson === 'function' ? configJson(repo) : configJson) }));
  const jobsRoot = path.join(root, 'jobs');
  const worktreesRoot = path.join(root, 'worktrees');
  const globalWorkflows = path.join(root, 'workflows');
  const clock = { t: T0 };

  async function build({ storeOpts = {}, ...opts } = {}) {
    const store = createSuperagentStore({ rootDir: jobsRoot, now: () => clock.t, logImpl: quiet, ...storeOpts });
    const config = createSuperagentConfig({ filePath: configFile, home: root });
    await config.load();
    const factory = sessionFactory(registry);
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
      workflowDirs: { builtin: workflowsDir(), global: globalWorkflows },
      transcripts: missingTranscripts(),
      ...opts,
    });
    const events = (jobId) => readFileSync(path.join(jobsRoot, jobId, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const inputs = () => [...factory.impls.values()].flatMap((impl) => impl.allInputs ?? []);
    return {
      root, repo, baseSha, jobsRoot, worktreesRoot, globalWorkflows, configFile, clock, store, config, factory, sa, events, inputs,
      dirFor: (job, attemptId) => attemptDir(job.repos[0].worktree, { jobId: job.jobId, phase: 'spec', task: null, attemptId }),
      started: (jobId) => events(jobId).filter((e) => e.type === 'attempt-started'),
      async restart(opts2 = {}) {
        registry._reset();
        return build(opts2);
      },
    };
  }
  return build(over);
}

// Plays the spec-writer: writes the spec in the worktree (a ledger job commits
// no artifact) and publishes a valid result.json via result.json.tmp + rename.
async function publishSpec(job, attempt) {
  const wt = job.repos[0].worktree;
  const rel = artifactPaths(job).spec;
  await fs.mkdir(path.dirname(path.join(wt, ...rel.split('/'))), { recursive: true });
  await fs.writeFile(path.join(wt, ...rel.split('/')), '# Hello design\n');
  await fs.mkdir(attempt.dir, { recursive: true });
  const body = {
    jobId: job.jobId,
    phaseId: 'spec',
    taskId: null,
    attemptId: attempt.attemptId,
    status: 'done',
    artifacts: [rel],
    summary: 'Wrote the hello design.',
    question: null,
  };
  await fs.writeFile(path.join(attempt.dir, `${RESULT_FILE}.tmp`), JSON.stringify(body));
  await fs.rename(path.join(attempt.dir, `${RESULT_FILE}.tmp`), path.join(attempt.dir, RESULT_FILE));
}

function rejectionSpy() {
  const seen = [];
  const on = (reason) => seen.push(reason);
  process.on('unhandledRejection', on);
  return {
    seen,
    async stop() {
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      process.off('unhandledRejection', on);
    },
  };
}

const create = (h, over = {}) => h.sa.createJob({ title: 'Add hello', idea: 'Add hello.txt', primaryRepo: h.repo, fixture: 'milestone-1', ...over });

test('the heartbeat is 15 seconds', () => {
  assert.equal(TICK_MS, 15_000);
});

test('reconcile: started without a result becomes interrupted and relaunches uncounted', async () => {
  try {
    const h = await harness();
    const job = await h.sa.createJob({ title: 'Add hello', idea: 'Add hello.txt', primaryRepo: h.repo, fixture: 'milestone-1' });
    // Crash right after attempt-started: no session was ever created.
    await h.store.append(job.jobId, { type: 'attempt-started', attemptId: 'a1', phase: 'spec', task: null, role: 'spec-writer', model: 'claude-opus-5-5', n: 1, recovery: false, previousAttemptId: null, dir: h.dirFor(job, 'a1') });
    const fresh = await h.restart();
    await fresh.sa.start();
    assert.equal(fresh.events(job.jobId).at(-1).type, 'attempt-ended');
    assert.equal(fresh.events(job.jobId).at(-1).outcome, 'interrupted');
    await fresh.sa.tick();
    const started = fresh.events(job.jobId).filter((e) => e.type === 'attempt-started');
    assert.equal(started.length, 2);
    assert.deepEqual([started[1].n, started[1].recovery, started[1].previousAttemptId], [1, true, 'a1']);
    assert.match(fresh.inputs().at(-1), /check every worktree's git status and log/);
    await fresh.sa.stop();
  } finally { registry._reset(); }
});

test('two-phase pipeline end to end: spec-writer to ready-to-try to done', async () => {
  try {
    const h = await harness();
    const job = await create(h);
    const wtEvents = h.events(job.jobId).filter((e) => e.type === 'worktree-created');
    assert.equal(wtEvents.length, 1);
    assert.equal(wtEvents[0].settingsCopy, 'absent');
    assert.equal(wtEvents[0].baseSha, h.baseSha);
    assert.equal(wtEvents[0].branch, job.branch);
    assert.equal(job.state, 'running');
    assert.deepEqual(job.pipeline, JSON.parse(JSON.stringify(MILESTONE_1_PIPELINE)));

    await h.sa.tick();
    assert.equal(registry.list().length, 1);
    const attempt = h.store.get(job.jobId).attempts.at(-1);
    await publishSpec(job, attempt);
    const impl = h.factory.impls.get(attempt.sessionId);
    impl.emitMessage({ type: 'result', subtype: 'success' });
    impl.emitState('idle');

    await h.sa.tick();
    const tail = h.events(job.jobId).slice(-2);
    assert.equal(tail[0].type, 'attempt-ended');
    assert.equal(tail[0].outcome, 'done');
    assert.equal(tail[1].type, 'needs-you');
    assert.equal(tail[1].reason, 'ready-to-try');
    assert.equal(h.sa.getJob(job.jobId).state, 'needs-you');
    assert.equal(registry.list().length, 0);

    const accepted = await h.sa.accept(job.jobId);
    assert.equal(accepted.state, 'done');
    assert.ok(existsSync(path.join(h.jobsRoot, job.jobId, 'ledger', 'attempts', 'spec', attempt.attemptId, RESULT_FILE)));
    assert.ok(existsSync(job.repos[0].worktree));
    assert.ok(branchExists(h.repo, job.branch));
    assert.deepEqual(await h.sa.orphanWorktrees(), []);
    await assert.rejects(h.sa.accept(job.jobId), { code: 'ERR_INVALID_STATE' });
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('stopJob closes the live attempt and archives the ledger', async () => {
  try {
    const h = await harness();
    const job = await create(h);
    await h.sa.tick();
    assert.equal(registry.list().length, 1);
    const stopped = await h.sa.stopJob(job.jobId);
    assert.equal(stopped.state, 'stopped');
    const evs = h.events(job.jobId);
    const ended = evs.filter((e) => e.type === 'attempt-ended');
    assert.equal(ended.length, 1);
    assert.equal(ended[0].outcome, 'stopped');
    assert.equal(evs.at(-1).type, 'job-stopped');
    assert.equal(registry.list().length, 0);
    assert.ok(existsSync(path.join(h.jobsRoot, job.jobId, 'ledger')));
    await h.sa.tick();
    assert.equal(h.started(job.jobId).length, 1);
    assert.equal(registry.list().length, 0);
    await h.sa.stop();
  } finally { registry._reset(); }
});

const until = async (cond, what) => {
  for (let i = 0; i < 200; i++) {
    if (await cond()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
};

test('tick enqueues every known job, including finished ones', async () => {
  try {
    const seen = [];
    const transcripts = { ...missingTranscripts(), async find(job, attempt) { seen.push([job.jobId, job.state, attempt.attemptId]); return { status: 'missing' }; } };
    const h = await harness({ transcripts });
    const job = await create(h);
    await h.sa.tick();
    const { attemptId } = h.store.get(job.jobId).attempts.at(-1);
    await h.sa.stopJob(job.jobId);
    assert.deepEqual(seen, [], 'nothing is queued outside a tick');
    await h.sa.tick();
    await until(() => seen.length > 0, 'the finished job to be accounted');
    assert.deepEqual(seen, [[job.jobId, 'stopped', attemptId]]);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('accounting keeps an attempt provisional while its worker row is live, and the supervisor serves its usage and transcript', async () => {
  try {
    const file = path.join(await tempDir('sa-tx-'), 'claude-1.jsonl');
    await fs.writeFile(file, '{}\n');
    let usageCalls = 0;
    const transcripts = {
      find: async () => ({ status: 'found', claudeSessionId: 'claude-1', file, cwd: '/wt' }),
      usage: async () => {
        usageCalls += 1;
        return { knownCostUsd: 0.5, inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, byModel: {}, unpricedModels: [], complete: true, conflicts: 0, fingerprint: 'fp' };
      },
      verify: async () => true,
    };
    const factory = sessionFactory(registry);
    const h = await harness({ registry: { ...factory.registry, closeSession: () => false }, transcripts });
    const job = await create(h);
    await h.sa.tick();
    const { attemptId, sessionId } = h.store.get(job.jobId).attempts.at(-1);
    await h.sa.stopJob(job.jobId);
    assert.ok(registry.get(sessionId), 'the row lingers');
    assert.equal(h.sa.jobDir(job.jobId), path.join(h.jobsRoot, job.jobId));
    const entry = () => {
      try {
        return JSON.parse(readFileSync(path.join(h.sa.jobDir(job.jobId), 'usage.json'), 'utf8')).attempts[attemptId];
      } catch {
        return undefined;
      }
    };
    await h.sa.tick();
    await until(() => entry()?.state === 'provisional', 'a provisional entry');
    await h.sa.tick();
    await until(() => usageCalls === 2, 'the second scan');
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(entry().state, 'provisional', 'a live row keeps it provisional');
    registry.closeSession(sessionId);
    await h.sa.tick();
    await until(() => entry()?.state === 'final', 'the final entry');

    const usage = await h.sa.usageForJob(job.jobId);
    assert.equal(usage.get(attemptId).usage.state, 'final');
    assert.equal(usage.get(attemptId).usage.knownCostUsd, 0.5);
    assert.deepEqual(usage.get(attemptId).transcript, { available: true, claudeSessionId: 'claude-1', cwd: '/wt' });
    assert.deepEqual(await h.sa.transcriptFor(job.jobId, attemptId), { status: 'found', claudeSessionId: 'claude-1', file, cwd: '/wt' });
    await assert.rejects(h.sa.transcriptFor(job.jobId, 'no-such-attempt'), { code: 'ERR_UNKNOWN_ATTEMPT' });
    await assert.rejects(h.sa.usageForJob('no-such-job'), { code: 'ERR_UNKNOWN_JOB' });
    await assert.rejects(h.sa.transcriptFor('no-such-job', attemptId), { code: 'ERR_UNKNOWN_JOB' });
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('the supervisor snapshots an ended attempt\'s artifacts and reports their states', async () => {
  try {
    const h = await harness();
    const job = await create(h);
    await h.sa.tick();
    const attempt = h.store.get(job.jobId).attempts.at(-1);
    await publishSpec(job, attempt);
    const impl = h.factory.impls.get(attempt.sessionId);
    impl.emitMessage({ type: 'result', subtype: 'success' });
    impl.emitState('idle');
    await h.sa.tick();
    assert.equal(h.sa.getJob(job.jobId).state, 'needs-you');
    const snapshot = path.join(h.sa.jobDir(job.jobId), 'artifacts', 'spec');
    await h.sa.tick();
    await until(() => existsSync(snapshot), 'the spec snapshot');
    assert.equal(readFileSync(snapshot, 'utf8'), '# Hello design\n');
    assert.deepEqual(Object.fromEntries(await h.sa.artifactStates(job.jobId)), { spec: 'workspace' });
    await fs.rm(path.join(job.repos[0].worktree, artifactPaths(job).spec));
    assert.deepEqual(Object.fromEntries(await h.sa.artifactStates(job.jobId)), { spec: 'snapshot' });
    await assert.rejects(h.sa.artifactStates('no-such-job'), { code: 'ERR_UNKNOWN_JOB' });
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('stop drains the accounting queue within stopTickDeadlineMs', async () => {
  try {
    const called = { done: false };
    const transcripts = { ...missingTranscripts(), find: () => { called.done = true; return new Promise(() => {}); } };
    const h = await harness({ transcripts, stopTickDeadlineMs: 100 });
    const job = await create(h);
    await h.sa.tick();
    await h.sa.stopJob(job.jobId);
    await h.sa.tick();
    await until(() => called.done, 'the accounting item to start');
    const t0 = Date.now();
    await h.sa.stop();
    const elapsed = Date.now() - t0;
    assert.ok(elapsed >= 80 && elapsed < 1500, `stop took ${elapsed} ms`);
  } finally { registry._reset(); }
});

test('stop gives the in-flight tick and the accounting queue one shared deadline', async () => {
  const spy = rejectionSpy();
  try {
    const called = { done: false };
    const asked = deferred();
    let hold = false;
    const transcripts = { ...missingTranscripts(), find: () => { called.done = true; return new Promise(() => {}); } };
    const budgetCheck = () => {
      if (!hold) return { allow: true };
      asked.resolve();
      return new Promise(() => {});
    };
    // A running clock: the harness's frozen one would hand each wait the full budget.
    const h = await harness({ transcripts, budgetCheck, stopTickDeadlineMs: 150, now: () => Date.now() });
    const first = await create(h);
    await h.sa.tick();
    await h.sa.stopJob(first.jobId);
    await h.sa.tick();
    await until(() => called.done, 'the accounting item to start');
    hold = true;
    await create(h, { title: 'Add bye' });
    h.sa.tick();
    await asked.promise;
    const t0 = Date.now();
    await h.sa.stop();
    const elapsed = Date.now() - t0;
    assert.ok(elapsed >= 130 && elapsed < 290, `stop took ${elapsed} ms for a 150 ms deadline`);
  } finally {
    await spy.stop();
    registry._reset();
  }
  assert.deepEqual(spy.seen, []);
});

test('createJob refuses pipelines this plan cannot run', async () => {
  try {
    const h = await harness({ configJson: (repo) => ({ projects: { [repo]: { models: { 'spec-writer': { provider: 'grok' } } } } }) });
    // The config's models feed the default workflow's validation.
    await assert.rejects(create(h, { fixture: undefined }), { code: 'ERR_INVALID_WORKFLOW' });
    await assert.rejects(create(h, { fixture: 'milestone-9' }), { code: 'ERR_UNKNOWN_FIXTURE' });
    await assert.rejects(create(h), { code: 'ERR_INVALID_CONFIG' });

    const plain = await harness();
    await assert.rejects(create(plain, { fixture: 'milestone-9' }), { code: 'ERR_UNKNOWN_FIXTURE' });
    for (const jobsRoot of [h.jobsRoot, plain.jobsRoot]) {
      const entries = await fs.readdir(jobsRoot).catch((err) => (err.code === 'ENOENT' ? [] : Promise.reject(err)));
      assert.deepEqual(entries, []);
    }
    assert.deepEqual(plain.sa.listJobs(), []);
  } finally { registry._reset(); }
});

test('a provisioning failure records job-failed and keeps the worktrees already made', async () => {
  try {
    const root = await tempDir('sa-index-extra-');
    const extra = path.join(root, 'lib');
    await initRepo(extra);
    const git = async (args, opts) => {
      if (args[0] === 'worktree' && args[1] === 'add' && path.resolve(opts.cwd) === path.resolve(extra)) return { code: 128, stdout: '', stderr: 'fatal: injected' };
      return defaultGit(args, opts);
    };
    const h = await harness({ git });
    const job = await create(h, { additionalRepos: [extra] });
    assert.equal(job.state, 'failed');
    assert.match(job.detail.error, /git worktree add failed: fatal: injected/);
    assert.ok(existsSync(path.join(h.worktreesRoot, job.slug, 'primary')));
    assert.ok(branchExists(h.repo, job.branch));
    await h.sa.tick();
    assert.equal(h.started(job.jobId).length, 0);
  } finally { registry._reset(); }
});

test('provisioning gate: a tick during worktree creation launches nothing', async () => {
  try {
    const gate = deferred();
    const reached = deferred();
    const git = async (args, opts) => {
      if (args[0] === 'worktree' && args[1] === 'add') {
        reached.resolve();
        await gate.promise;
      }
      return defaultGit(args, opts);
    };
    const h = await harness({ git });
    const creating = create(h);
    await reached.promise;
    const [jobId] = await h.store.listJobIds();
    assert.equal(h.events(jobId)[0].type, 'job-created');
    await h.sa.tick();
    assert.equal(h.started(jobId).length, 0);
    assert.equal(h.sa.getJob(jobId).state, 'provisioning');
    gate.resolve();
    const job = await creating;
    assert.equal(job.state, 'running');
    assert.ok(h.events(jobId).some((e) => e.type === 'job-provisioned'));
    await h.sa.tick();
    assert.equal(h.started(jobId).length, 1);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('restart during provisioning fails the job and keeps its worktrees', async () => {
  try {
    const h = await harness();
    const second = path.join(h.root, 'lib');
    await initRepo(second);
    await h.store.append('ja', jobCreated({ jobId: 'ja', slug: 'a-ja', branch: 'superagent/a-ja', repos: [{ id: 'primary', origin: h.repo }] }));
    const repos = [{ id: 'primary', origin: h.repo }, { id: 'lib', origin: second }];
    await h.store.append('jb', jobCreated({ jobId: 'jb', slug: 'b-jb', branch: 'superagent/b-jb', repos }));
    const worktree = path.join(h.worktreesRoot, 'b-jb', 'primary');
    const made = await createWorktree({ origin: h.repo, worktree, branch: 'superagent/b-jb', copyLocalClaudeSettings: true });
    await h.store.append('jb', { type: 'worktree-created', repo: 'primary', ...made });

    const fresh = await h.restart();
    await fresh.sa.start();
    for (const jobId of ['ja', 'jb']) {
      assert.equal(fresh.events(jobId).at(-1).type, 'job-failed');
      assert.equal(fresh.sa.getJob(jobId).state, 'failed');
    }
    assert.ok(existsSync(worktree));
    assert.ok(branchExists(h.repo, 'superagent/b-jb'));
    await fresh.sa.tick();
    assert.equal(fresh.started('ja').length + fresh.started('jb').length, 0);
    assert.equal(registry.list().length, 0);
    await fresh.sa.stop();
  } finally { registry._reset(); }
});

test('stop while a budget check is pending launches nothing', async () => {
  const spy = rejectionSpy();
  try {
    const budget = deferred();
    const asked = deferred();
    const h = await harness({ budgetCheck: () => { asked.resolve(); return budget.promise; } });
    const job = await create(h);
    const t = h.sa.tick();
    await asked.promise;
    // The check is still pending: stop() can only return through its deadline.
    await h.sa.stop();
    budget.resolve({ allow: true });
    await t;
    await h.sa.drain();
    assert.equal(h.started(job.jobId).length, 0);
    assert.equal(registry.list().length, 0);
  } finally {
    await spy.stop();
    registry._reset();
  }
  assert.deepEqual(spy.seen, []);
});

test('stopJob while a budget check is pending: no attempt-started, job stopped', async () => {
  const spy = rejectionSpy();
  try {
    const budget = deferred();
    const asked = deferred();
    const h = await harness({ budgetCheck: () => { asked.resolve(); return budget.promise; } });
    const job = await create(h);
    const t = h.sa.tick();
    await asked.promise;
    const s = h.sa.stopJob(job.jobId);
    budget.resolve({ allow: true });
    const [, stopped] = await Promise.all([t, s]);
    assert.equal(h.started(job.jobId).length, 0);
    assert.equal(h.events(job.jobId).at(-1).type, 'job-stopped');
    assert.equal(stopped.state, 'stopped');
    assert.equal(h.sa.getJob(job.jobId).state, 'stopped');
    assert.equal(registry.list().length, 0);
    await h.sa.stop();
  } finally {
    await spy.stop();
    registry._reset();
  }
  assert.deepEqual(spy.seen, []);
});

test('overlapping ticks launch one attempt', async () => {
  try {
    const h = await harness();
    const job = await create(h);
    const first = h.sa.tick();
    const second = h.sa.tick();
    assert.equal(first, second, 'a tick while one is in flight joins it');
    await Promise.all([first, second]);
    assert.equal(h.started(job.jobId).length, 1);
    assert.equal(registry.list().length, 1);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('reconcile: started with a valid result is processed, not re-run', async () => {
  try {
    const h = await harness();
    const job = await create(h);
    const dir = h.dirFor(job, 'a1');
    await h.store.append(job.jobId, { type: 'attempt-started', attemptId: 'a1', phase: 'spec', task: null, role: 'spec-writer', model: 'claude-opus-5-5', n: 1, recovery: false, previousAttemptId: null, dir });
    await h.store.append(job.jobId, { type: 'attempt-session', attemptId: 'a1', sessionId: 's-gone' });
    await publishSpec(job, { attemptId: 'a1', dir });
    const other = await create(h, { title: 'Other job' });
    await h.store.append(other.jobId, { type: 'needs-you', reason: 'question', detail: { attemptId: null, question: 'Which colour?' } });
    const otherCount = h.events(other.jobId).length;

    const fresh = await h.restart();
    await fresh.sa.start();
    assert.equal(fresh.events(other.jobId).length, otherCount, 'a needs-you job is left as it is');
    await fresh.sa.tick();
    const evs = fresh.events(job.jobId);
    const ended = evs.filter((e) => e.type === 'attempt-ended');
    assert.equal(ended.length, 1);
    assert.equal(ended[0].attemptId, 'a1');
    assert.equal(ended[0].outcome, 'done');
    assert.equal(evs.at(-1).type, 'needs-you');
    assert.equal(evs.at(-1).reason, 'ready-to-try');
    assert.equal(fresh.started(job.jobId).length, 1);
    assert.equal(fresh.events(other.jobId).length, otherCount);
    assert.equal(registry.list().length, 0);
    await fresh.sa.stop();
  } finally { registry._reset(); }
});

test('budget denial before launch makes the job stuck on the budget and starts nothing', async () => {
  try {
    const h = await harness({ budgetCheck: () => ({ allow: false, reason: 'job budget of $5 reached' }) });
    const job = await create(h);
    await h.sa.tick();
    const last = h.events(job.jobId).at(-1);
    assert.equal(last.type, 'needs-you');
    assert.equal(last.reason, 'stuck');
    assert.deepEqual(last.detail, { phase: 'spec', task: null, why: 'budget', text: 'job budget of $5 reached' });
    assert.equal(h.started(job.jobId).length, 0);
    assert.equal(registry.list().length, 0);
    assert.equal(h.sa.getJob(job.jobId).state, 'needs-you');
  } finally { registry._reset(); }
});

test('a rejected attempt-started that landed is reconciled, never launched beside', async () => {
  const spy = rejectionSpy();
  try {
    let armed = 0;
    let failNextAppend = false;
    // The line reaches the file, then datasync fails: the store rejects and
    // keeps serving the last good state until something re-reads.
    const openImpl = async (file, flags) => {
      const fh = await fs.open(file, flags);
      if (flags !== 'a' || !failNextAppend) return fh;
      failNextAppend = false;
      return {
        write: (buf) => fh.write(buf),
        datasync: async () => {
          await fh.datasync();
          throw new Error('injected datasync failure');
        },
        close: () => fh.close(),
      };
    };
    const h = await harness({
      storeOpts: { openImpl },
      budgetCheck: () => {
        if (armed++ === 0) failNextAppend = true;
        return { allow: true };
      },
    });
    const job = await create(h);
    await h.sa.tick();
    const [first] = h.started(job.jobId);
    assert.equal(h.started(job.jobId).length, 1, 'the rejected attempt-started is on disk');
    assert.equal(registry.list().length, 0, 'no session for it');
    assert.equal(h.sa.getJob(job.jobId).attempts.length, 1, 'the job was reloaded after the rejection');

    await h.sa.tick();
    const evs = h.events(job.jobId);
    const ended = evs.filter((e) => e.type === 'attempt-ended');
    assert.deepEqual(ended.map((e) => [e.attemptId, e.outcome]), [[first.attemptId, 'interrupted']]);
    const started = h.started(job.jobId);
    assert.equal(started.length, 2);
    assert.deepEqual([started[1].n, started[1].recovery, started[1].previousAttemptId], [1, true, first.attemptId]);
    assert.equal(registry.list().length, 1);
    await h.sa.tick();
    assert.equal(h.started(job.jobId).length, 2, 'the live attempt is not launched beside');
    await h.sa.stop();
  } finally {
    await spy.stop();
    registry._reset();
  }
  assert.deepEqual(spy.seen, []);
});

test('start, stop and dispose are idempotent and own exactly one interceptor until disposed', async () => {
  try {
    const counts = { interceptors: 0, interceptorAdds: 0, removalAdds: 0, timers: 0, cleared: 0 };
    const factory = sessionFactory(registry);
    const reg = {
      ...factory.registry,
      addApprovalInterceptor(fn) {
        counts.interceptorAdds++;
        counts.interceptors++;
        const off = registry.addApprovalInterceptor(fn);
        let done = false;
        return () => {
          if (done) return;
          done = true;
          counts.interceptors--;
          off();
        };
      },
      addSessionRemovedListener(fn) {
        counts.removalAdds++;
        return registry.addSessionRemovedListener(fn);
      },
    };
    const h = await harness({
      registry: reg,
      setIntervalImpl: () => { counts.timers++; return 'timer'; },
      clearIntervalImpl: () => { counts.cleared++; },
    });
    assert.equal(counts.removalAdds, 1, 'the removal listener is registered once, in the constructor');
    await Promise.all([h.sa.start(), h.sa.start()]);
    await h.sa.start();
    assert.deepEqual([counts.interceptors, counts.interceptorAdds, counts.timers], [1, 1, 1]);
    await h.sa.stop();
    await h.sa.stop();
    assert.deepEqual([counts.interceptors, counts.cleared], [1, 1], 'stop keeps the interceptor');
    h.sa.dispose();
    h.sa.dispose();
    assert.equal(counts.interceptors, 0);
    await h.sa.start();
    assert.deepEqual([counts.interceptors, counts.interceptorAdds, counts.timers], [1, 2, 2]);
    await h.sa.stop();
    h.sa.dispose();
    assert.equal(counts.interceptors, 0);
    assert.equal(counts.removalAdds, 1);
  } finally { registry._reset(); }
});

test('an ask during stop is denied until dispose', async () => {
  try {
    const h = await harness();
    const job = await create(h);
    await h.sa.start();
    await h.sa.tick();
    const { sessionId } = h.store.get(job.jobId).attempts.at(-1);
    const worker = h.factory.impls.get(sessionId);
    await h.sa.stop();
    assert.ok(registry.get(sessionId), 'stop leaves the row for shutdown to close');
    const asked = worker.emitApprovalRequest({ questions: [{ question: 'Which?' }] }, 'AskUserQuestion');
    assert.equal(registry.get(sessionId).pendingApprovals.length, 0, 'nothing reaches the human during stop');
    assert.equal((await asked).behavior, 'deny');
    h.sa.dispose();
    worker.emitApprovalRequest({ questions: [{ question: 'Which?' }] }, 'AskUserQuestion');
    assert.equal(registry.get(sessionId).pendingApprovals.length, 1, 'after dispose the registry default applies');
  } finally { registry._reset(); }
});

test('ownsSession is true from launch until removal', async () => {
  try {
    const factory = sessionFactory(registry);
    const h = await harness({ registry: { ...factory.registry, closeSession: () => false } });
    const job = await create(h);
    await h.sa.start();
    assert.equal(h.sa.ownsSession('not-a-session'), false);
    await h.sa.tick();
    const attempt = h.store.get(job.jobId).attempts.at(-1);
    assert.ok(h.events(job.jobId).some((e) => e.type === 'attempt-session' && e.sessionId === attempt.sessionId));
    assert.equal(h.sa.ownsSession(attempt.sessionId), true);
    await h.sa.stopJob(job.jobId);
    assert.ok(registry.get(attempt.sessionId), 'the row lingers');
    assert.equal(h.sa.ownsSession(attempt.sessionId), true);
    registry.closeSession(attempt.sessionId);
    assert.equal(h.sa.ownsSession(attempt.sessionId), false);
    await h.sa.stop();
    h.sa.dispose();
  } finally { registry._reset(); }
});

test('a corrupt job is listed as failed and never appended to', async () => {
  try {
    const h = await harness();
    const job = await create(h);
    const file = path.join(h.jobsRoot, job.jobId, 'events.jsonl');
    await fs.appendFile(file, 'not json\n{"seq":99}\n');
    const before = await fs.readFile(file, 'utf8');
    const fresh = await h.restart();
    await fresh.sa.start();
    assert.deepEqual(fresh.sa.getJob(job.jobId), { jobId: job.jobId, state: 'failed', reason: 'corrupt-events' });
    assert.deepEqual(fresh.sa.listJobs(), [{ jobId: job.jobId, state: 'failed', reason: 'corrupt-events' }]);
    await fresh.sa.tick();
    await fresh.sa.stop();
    assert.equal(await fs.readFile(file, 'utf8'), before);
  } finally { registry._reset(); }
});

const createM2 = (h, over = {}) => create(h, { fixture: 'milestone-2', ...over });

let synthetic = 0;
const syntheticId = () => `${(++synthetic).toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`;

// Records a finished attempt straight into the store, as if a worker had run.
async function recordAttempt(h, job, { phase, purpose = 'author', round = null, final = false, task = null, outcome = 'done', feedbackRound = 0, ...end }) {
  const attemptId = syntheticId();
  await h.store.append(job.jobId, { type: 'attempt-started', attemptId, phase, task, role: 'stand-in', model: 'claude-opus-5-5', n: 1, recovery: false, previousAttemptId: null, dir: null, purpose, round, final, ...(feedbackRound > 0 && { feedbackRound }) });
  await h.store.append(job.jobId, { type: 'attempt-ended', attemptId, outcome, ...end });
  return attemptId;
}

const M2_STEPS = {
  spec: (h, job) => recordAttempt(h, job, { phase: 'spec' }),
  'spec-review': (h, job) => h.store.append(job.jobId, ev.phaseCompleted('spec-review', 1)),
  plan: (h, job) => recordAttempt(h, job, { phase: 'plan' }),
  'plan-review': (h, job) => h.store.append(job.jobId, ev.phaseCompleted('plan-review', 1)),
  implement: async (h, job) => {
    await h.store.append(job.jobId, ev.tasksLoaded([taskCreated('T1')]));
    await h.store.append(job.jobId, ev.phaseCompleted('implement', 1));
  },
};

async function advanceTo(h, job, phaseId) {
  while (h.store.get(job.jobId).phaseId !== phaseId) await M2_STEPS[h.store.get(job.jobId).phaseId](h, job);
}

const BLOCKER = { id: 'B1', severity: 'blocker', text: 'the spec omits error handling' };
const MAJOR = { id: 'M1', severity: 'major', text: 'name the config file' };

// Three review rounds whose fixes decline both findings, then one verifier.
async function reviewToVerdict(h, job, verified) {
  for (let round = 1; round <= 3; round++) {
    await recordAttempt(h, job, { phase: 'spec-review', purpose: 'review', round, verdict: 'changes', findings: [BLOCKER, MAJOR] });
    await recordAttempt(h, job, {
      phase: 'spec-review',
      purpose: 'fix',
      round,
      final: round === 3,
      findings: [{ ...BLOCKER, disposition: 'declined: out of scope' }, { ...MAJOR, disposition: 'declined: kept as is' }],
    });
  }
  await recordAttempt(h, job, { phase: 'spec-review', purpose: 'verify', verified: [{ id: 'B1', verified, evidence: 'src/app.js:12 throws on a missing file' }] });
}

function failingAppendOpen() {
  const arm = { next: false };
  const openImpl = async (file, flags) => {
    const fh = await fs.open(file, flags);
    if (flags !== 'a' || !arm.next) return fh;
    arm.next = false;
    return {
      write: (buf) => fh.write(buf),
      datasync: async () => {
        await fh.datasync();
        throw new Error('injected datasync failure');
      },
      close: () => fh.close(),
    };
  };
  return { arm, openImpl };
}

const noJobDirs = async (jobsRoot) => {
  const entries = await fs.readdir(jobsRoot).catch((err) => (err.code === 'ENOENT' ? [] : Promise.reject(err)));
  assert.deepEqual(entries, []);
};

const writeTasksFile = async (job, text) => {
  const file = path.join(job.repos[0].worktree, ...artifactPaths(job).tasks.split('/'));
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text);
};

test('createJob with the milestone-2 fixture provisions and validates', async () => {
  try {
    const h = await harness();
    const job = await createM2(h);
    assert.equal(job.state, 'running');
    assert.equal(job.pipeline.length, 7);
    assert.deepEqual(job.pipeline, JSON.parse(JSON.stringify(MILESTONE_2_PIPELINE)));
    assert.deepEqual(h.events(job.jobId)[0].pipeline, job.pipeline);
    assert.equal(job.phaseId, 'spec');
  } finally { registry._reset(); }
});

test('createJob rejects a pipeline whose role has no template with ERR_NO_TEMPLATE, and the default pipeline passes the template check', async () => {
  try {
    const plain = await harness();
    assert.equal((await create(plain, { fixture: undefined })).state, 'running');

    const ghost = { provider: 'claude', model: 'claude-opus-5-5', maxTurns: 10 };
    const pipeline = defaultConfig().pipeline.map((p) => {
      if (p.phase === 'spec-review') return { ...p, author: 'ghost-writer' };
      if (p.phase === 'implement') return { ...p, taskReview: 'ghost-reviewer' };
      return p;
    });
    const h = await harness({ configJson: (repo) => ({ projects: { [repo]: { pipeline, models: { 'ghost-writer': ghost, 'ghost-reviewer': ghost } } } }) });
    await assert.rejects(create(h, { fixture: undefined }), (err) => {
      assert.equal(err.code, 'ERR_NO_TEMPLATE');
      assert.deepEqual(err.roles, ['ghost-writer', 'ghost-reviewer']);
      return true;
    });
    await noJobDirs(h.jobsRoot);
    assert.deepEqual(h.sa.listJobs(), []);
  } finally { registry._reset(); }
});

const plainFolder = async (h) => {
  const plain = path.join(h.root, 'plain');
  await fs.mkdir(plain, { recursive: true });
  return plain;
};

test('createJob refuses an unknown mode before touching the folder', async () => {
  try {
    const h = await harness();
    const plain = await plainFolder(h);
    await assert.rejects(create(h, { primaryRepo: plain, fixture: undefined, mode: 'manual' }), { code: 'ERR_INVALID_REQUEST', message: 'superagent: mode must be automatic, semi-automatic or guided' });
    await assert.rejects(create(h, { primaryRepo: plain, mode: 'manual' }), { code: 'ERR_INVALID_REQUEST' });
    assert.equal(existsSync(path.join(plain, '.git')), false);
    await noJobDirs(h.jobsRoot);
    assert.deepEqual(h.sa.listJobs(), []);
  } finally { registry._reset(); }
});

test('a project override template satisfies the check', async () => {
  try {
    const h = await harness();
    const overrides = path.join(h.repo, '.superpowers', 'superagent', 'prompts');
    await fs.mkdir(overrides, { recursive: true });
    await fs.writeFile(path.join(overrides, 'spec-writer.md'), '# Custom spec writer');
    const job = await create(h, { fixture: undefined });
    assert.equal(job.state, 'running');
    assert.equal(job.pipeline[0].role, 'brainstormer');
  } finally { registry._reset(); }
});

// --- Plan 7: jobs are created from a workflow ---

const NOTE_PROMPT = '# Note writer\n\nNOTE-WRITER-MARKER\n';
const QUICK = {
  format: 1,
  id: 'quick',
  name: 'Quick note',
  artifacts: { note: 'docs/notes/{date}-{slug}.md' },
  phases: [
    { phase: 'write', kind: 'author', role: 'note-writer', inputs: ['idea'], outputs: ['note'] },
    { phase: 'accept', kind: 'human', inputs: ['note'] },
  ],
  roles: { 'note-writer': { prompt: 'prompts/note-writer.md', model: 'claude-sonnet-5-5', maxTurns: 12 } },
};

async function writeWorkflow(dir, doc, { file = `${doc.id}.json`, prompts = { 'note-writer.md': NOTE_PROMPT } } = {}) {
  await fs.mkdir(path.join(dir, 'prompts'), { recursive: true });
  await fs.writeFile(path.join(dir, file), JSON.stringify(doc));
  for (const [name, text] of Object.entries(prompts)) await fs.writeFile(path.join(dir, 'prompts', name), text);
}

const projectWorkflows = (repo) => path.join(repo, '.superpowers', 'superagent', 'workflows');
const createFrom = (h, workflow, over = {}) => create(h, { fixture: null, workflow, ...over });
// As a pre-Plan-7 config.json wrote it: no `test` flag.
const shortPipeline = () => defaultConfig().pipeline.map(({ test, ...p }) => (p.phase === 'spec-review' ? { ...p, maxRounds: 1 } : p));

test('createJob with a workflow records it', async () => {
  try {
    const h = await harness({
      configJson: (repo) => ({
        defaults: { models: { 'note-writer': { maxTurns: 30 } } },
        projects: { [repo]: { models: { 'note-writer': { alternate: 'claude-opus-5-5' } } } },
      }),
    });
    await writeWorkflow(h.globalWorkflows, QUICK);
    const job = await createFrom(h, 'quick');
    assert.equal(job.state, 'running');
    const created = h.events(job.jobId)[0];
    assert.deepEqual(created.workflow, { id: 'quick', name: 'Quick note', source: 'global', file: path.join(h.globalWorkflows, 'quick.json') });
    assert.deepEqual(created.artifacts, { note: `docs/notes/${created.createdDate}-${job.slug}.md` });
    assert.deepEqual(created.prompts, { 'note-writer': path.join(h.globalWorkflows, 'prompts', 'note-writer.md') });
    assert.deepEqual(created.pipeline, QUICK.phases);
    assert.deepEqual(created.models['note-writer'], { provider: 'claude', model: 'claude-sonnet-5-5', maxTurns: 30, alternate: 'claude-opus-5-5' });
    assert.deepEqual(created.models['spec-writer'], defaultConfig().models['spec-writer']);
    assert.deepEqual([job.workflow, job.artifacts, job.prompts], [created.workflow, { note: `.superpowers/superagent/${job.jobId}/artifacts/${created.artifacts.note}` }, created.prompts]);

    await h.sa.tick();
    assert.equal(h.started(job.jobId).at(-1).role, 'note-writer');
    assert.match(h.factory.calls.at(-1).sdkOptions.appendSystemPrompt, /NOTE-WRITER-MARKER/);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('a declared workflow prompt shadowed by a project override is still recorded', async () => {
  try {
    const h = await harness();
    await writeWorkflow(h.globalWorkflows, QUICK, { prompts: {} });
    const overrides = path.join(h.repo, '.superpowers', 'superagent', 'prompts');
    await fs.mkdir(overrides, { recursive: true });
    await fs.writeFile(path.join(overrides, 'note-writer.md'), '# Override\n');
    const job = await createFrom(h, 'quick');
    assert.deepEqual(h.events(job.jobId)[0].prompts, { 'note-writer': path.join(h.globalWorkflows, 'prompts', 'note-writer.md') });
  } finally { registry._reset(); }
});

test('createJob finds a workflow by id in any case and records the listed spelling', async () => {
  try {
    const h = await harness();
    await writeWorkflow(h.globalWorkflows, QUICK);
    const job = await createFrom(h, 'QUICK');
    assert.equal(h.events(job.jobId)[0].workflow.id, 'quick');
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('createJob refuses an unknown or invalid workflow before the job exists', async () => {
  try {
    const h = await harness();
    await writeWorkflow(h.globalWorkflows, { ...QUICK, id: 'broken', phases: QUICK.phases.slice(0, 1) });
    await assert.rejects(createFrom(h, 'nope'), { code: 'ERR_UNKNOWN_WORKFLOW' });
    await assert.rejects(createFrom(h, 'broken'), (err) => {
      assert.equal(err.code, 'ERR_INVALID_WORKFLOW');
      assert.ok(err.errors.length > 0);
      return true;
    });

    // A broken project `feature` shadows the built-in, also when it is the default.
    await writeWorkflow(projectWorkflows(h.repo), { ...QUICK, id: 'feature', phases: QUICK.phases.slice(0, 1) });
    await assert.rejects(createFrom(h, null), { code: 'ERR_INVALID_WORKFLOW' });
    await assert.rejects(createFrom(h, 'feature'), { code: 'ERR_INVALID_WORKFLOW' });
    await noJobDirs(h.jobsRoot);
    assert.deepEqual(h.sa.listJobs(), []);
  } finally { registry._reset(); }
});

test('createJob refuses semi-automatic on a workflow without creative phases before touching the folder', async () => {
  try {
    const h = await harness();
    const plain = await plainFolder(h);
    await writeWorkflow(projectWorkflows(plain), QUICK);
    await writeWorkflow(projectWorkflows(h.repo), QUICK);
    await assert.rejects(createFrom(h, 'quick', { primaryRepo: plain, mode: 'semi-automatic' }), { code: 'ERR_MODE_UNSUPPORTED', message: 'superagent: workflow "quick" cannot run semi-automatic' });
    assert.equal(existsSync(path.join(plain, '.git')), false);
    await noJobDirs(h.jobsRoot);
    assert.deepEqual(h.sa.listJobs(), []);
    assert.equal((await createFrom(h, 'quick', { mode: 'guided' })).mode, 'guided');
  } finally { registry._reset(); }
});

test('listWorkflows reports modes', async () => {
  try {
    const h = await harness();
    await writeWorkflow(projectWorkflows(h.repo), QUICK);
    await writeWorkflow(projectWorkflows(h.repo), { ...QUICK, id: 'broken', phases: QUICK.phases.slice(0, 1) });
    const { workflows } = await h.sa.listWorkflows(h.repo);
    const modes = Object.fromEntries(workflows.map((w) => [w.id, w.modes]));
    assert.deepEqual(modes.feature, ['automatic', 'semi-automatic', 'guided']);
    assert.deepEqual(modes.troubleshooting, ['automatic', 'semi-automatic', 'guided']);
    assert.deepEqual(modes.quick, ['automatic', 'guided']);
    assert.deepEqual(modes.broken, []);
  } finally { registry._reset(); }
});

test('a raw config pipeline is offered and pre-selected', async () => {
  try {
    const plain = await harness();
    const none = await plain.sa.listWorkflows(plain.repo);
    assert.equal(none.workflows.some((w) => w.id === 'config-pipeline'), false);
    assert.equal(none.default, 'feature');
    assert.ok(none.workflows.every((w) => !('doc' in w)));

    const global = await harness({ configJson: { defaults: { pipeline: defaultConfig().pipeline } } });
    const listed = await global.sa.listWorkflows(global.repo);
    const entry = listed.workflows.find((w) => w.id === 'config-pipeline');
    assert.deepEqual([entry.name, entry.valid, listed.default], ['custom (config.json)', true, 'config-pipeline']);
    assert.ok(listed.workflows.some((w) => w.id === 'feature'));

    const scoped = await harness({ configJson: (repo) => ({ defaults: { workflow: 'feature' }, projects: { [repo]: { pipeline: shortPipeline() } } }) });
    assert.equal((await scoped.sa.listWorkflows(scoped.repo)).default, 'config-pipeline');
    const job = await createFrom(scoped, 'config-pipeline');
    const created = scoped.events(job.jobId)[0];
    assert.equal(created.pipeline.find((p) => p.phase === 'spec-review').maxRounds, 1);
    assert.deepEqual(created.workflow, { id: 'config-pipeline', name: 'custom (config.json)', source: 'config', file: null });
    assert.equal(created.artifacts.spec, `docs/superpowers/specs/${created.createdDate}-${job.slug}-design.md`);
    assert.equal(created.pipeline.find((p) => p.phase === 'test').test, true);
  } finally { registry._reset(); }
});

test('createJob without workflow uses the default', async () => {
  try {
    const h = await harness();
    const job = await createFrom(h, undefined);
    const created = h.events(job.jobId)[0];
    assert.deepEqual(created.workflow, { id: 'feature', name: 'Feature', source: 'built-in', file: path.join(workflowsDir(), 'feature.json') });
    assert.deepEqual(created.pipeline.map(({ live, ...p }) => p), JSON.parse(JSON.stringify(defaultConfig().pipeline)));
    assert.equal(created.pipeline[0].live, 'creative');
    assert.equal(created.artifacts.brief, 'brief.md');
    assert.equal(job.artifacts.brief, `.superpowers/superagent/${job.jobId}/artifacts/brief.md`);
    assert.ok(Object.keys(created.prompts).includes('spec-writer'));
    assert.ok(Object.values(created.prompts).every((p) => p === null));
  } finally { registry._reset(); }
});

test('a new job keeps its artifacts in the ledger and off the branch', async () => {
  try {
    const h = await harness();
    const approve = ({ publish }) => publish({ verdict: 'approve', findings: [] });
    const diagnosis = '# Diagnosis\n\n## Reproduction\n\ncurl /hello\n';
    const worker = scriptedWorker({
      factory: h.factory,
      handlers: {
        'investigate:author': ({ publish }) => publish({}, { content: { diagnosis, tasks: JSON.stringify([taskCreated('T1')], null, 2) } }),
        'diagnosis-review:review': approve,
        'fix:implement': ({ publish }) => publish({}, { files: { 'src/hello.js': 'export const hello = () => 200;\n' } }),
        'fix:task-review': approve,
        'verify:test': ({ publish }) => publish(),
      },
    });
    const job = await createFrom(h, 'troubleshooting', { title: 'Fix hello', idea: 'GET /hello returns 500.' });
    const created = h.events(job.jobId)[0];
    assert.equal(created.artifactRoot, 'ledger');
    for (let i = 0; i < 40 && h.store.get(job.jobId).state === 'running'; i++) {
      h.clock.t += 6 * MIN;
      await h.sa.tick();
    }
    assert.deepEqual(worker.errors, []);
    const got = h.store.get(job.jobId);
    assert.deepEqual([got.state, got.reason], ['needs-you', 'ready-to-try']);

    const primary = got.repos[0];
    const rel = `.superpowers/superagent/${job.jobId}/artifacts/diagnosis.md`;
    assert.equal(got.artifacts.diagnosis, rel);
    assert.equal(readFileSync(path.join(primary.worktree, ...rel.split('/')), 'utf8'), diagnosis);
    const investigate = h.started(job.jobId).find((e) => e.phase === 'investigate');
    const ended = h.events(job.jobId).find((e) => e.type === 'attempt-ended' && e.attemptId === investigate.attemptId);
    assert.equal(ended.outputs[rel], createHash('sha256').update(diagnosis).digest('hex'));

    const touched = gitIn(primary.worktree, 'log', '--name-only', '--format=', `${primary.baseSha}..${job.branch}`).split('\n').filter(Boolean);
    assert.deepEqual(touched, ['src/hello.js']);
    assert.ok(touched.every((p) => !p.startsWith('docs/superpowers/') && !p.startsWith('.superpowers/')));
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('createJob with fixture keeps the legacy shape', async () => {
  try {
    const h = await harness();
    await writeWorkflow(h.globalWorkflows, QUICK);
    const job = await create(h, { workflow: 'quick' });
    const created = h.events(job.jobId)[0];
    for (const key of ['workflow', 'artifacts', 'prompts']) assert.equal(key in created, false, key);
    assert.deepEqual(created.pipeline, JSON.parse(JSON.stringify(MILESTONE_1_PIPELINE)));
    assert.equal(job.workflow, null);
  } finally { registry._reset(); }
});

test('an edited workflow file does not change an existing job', async () => {
  try {
    const h = await harness();
    await writeWorkflow(h.globalWorkflows, QUICK);
    const job = await createFrom(h, 'quick');
    const edited = { ...QUICK, phases: [{ ...QUICK.phases[0], phase: 'draft' }, QUICK.phases[1]], roles: { 'note-writer': { ...QUICK.roles['note-writer'], maxTurns: 99 } } };
    await writeWorkflow(h.globalWorkflows, edited);
    const fresh = await h.restart();
    await fresh.sa.start();
    const got = fresh.sa.getJob(job.jobId);
    assert.deepEqual(got.pipeline, QUICK.phases);
    assert.equal(got.models['note-writer'].maxTurns, 12);
    await fresh.sa.stop();
  } finally { registry._reset(); }
});

// The win32 guard's arithmetic, written out independently of index.js:
// <root>/<slug>/primary/.superpowers/superagent/<jobId>/attempts/<phase>
// [/<12-char task>]/<36-char attempt id>/result.json.tmp. milestone-1's
// longest phase is spec; milestone-2's is implement with a task segment.
const FIXED_JOB = '0123abcd-0000-4000-8000-000000000000';
const M1_LONGEST = ['spec'];
const M2_LONGEST = ['implement', 'f'.repeat(12)];
const longestPath = (root, slug, segments) => path.join(path.resolve(root), slug, 'primary', '.superpowers', 'superagent', FIXED_JOB, 'attempts', ...segments, 'f'.repeat(36), 'result.json.tmp').length;
// A root under the harness's temp dir for which the longest path is `length`.
const rootFor = (base, slug, segments, length) => {
  const pad = length - longestPath(base, slug, segments) - 1;
  assert.ok(pad > 0, 'the temp dir leaves room for the boundary root');
  const root = path.join(base, 'w'.repeat(pad));
  assert.equal(longestPath(root, slug, segments), length);
  return root;
};
const win32 = (worktreesRoot) => harness({ platform: 'win32', worktreesRoot, idImpl: () => FIXED_JOB });

test('createJob on win32: an attempt path of exactly 259 characters passes and 260 is refused', async () => {
  try {
    const probe = await harness();
    const slug = 'abcdefgh-0123abcd';
    const atLimit = rootFor(probe.root, slug, M1_LONGEST, 259);
    const fits = await win32(atLimit);
    const job = await create(fits, { title: 'abcdefgh' });
    assert.equal(job.state, 'running');
    assert.equal(job.slug, slug);

    const over = await win32(`${atLimit}w`);
    await assert.rejects(create(over, { title: 'abcdefgh' }), (err) => {
      assert.equal(err.code, 'ERR_PATH_TOO_LONG');
      assert.deepEqual([err.length, err.limit], [260, 259]);
      assert.match(err.message, /COCKPIT_HOME/);
      return true;
    });
    await noJobDirs(over.jobsRoot);
  } finally { registry._reset(); }
});

test('createJob on win32 cuts a long title to fit the root and creates the job', async () => {
  try {
    const probe = await harness();
    const title = 'Add a hello endpoint and wire it into the router with tests';
    // Twelve title characters fit: the cut lands after "hello-", which is trimmed.
    const root = rootFor(probe.root, '-0123abcd', M1_LONGEST, 259 - 12);
    const h = await win32(root);
    const job = await create(h, { title });
    assert.equal(job.state, 'running');
    assert.equal(job.slug, 'add-a-hello-0123abcd');
    assert.ok(longestPath(root, job.slug, M1_LONGEST) <= 259);
    assert.equal(job.branch, 'superagent/add-a-hello-0123abcd');
  } finally { registry._reset(); }
});

test('createJob on win32 with a 59-character worktrees root (the default COCKPIT_HOME here) accepts milestone-2 with a normal title', async (t) => {
  const probe = await harness();
  const pad = 59 - path.resolve(probe.root).length - 1;
  if (pad < 1) {
    t.skip(`the temp dir ${probe.root} is longer than a 59-character root`);
    return;
  }
  try {
    const root = path.join(path.resolve(probe.root), 'w'.repeat(pad));
    assert.equal(root.length, 59);
    const title = 'Add a hello endpoint and wire it into the router with tests';
    const h = await win32(root);
    const job = await createM2(h, { title });
    assert.equal(job.state, 'running');
    const maxBase = 259 - longestPath(root, '-0123abcd', M2_LONGEST);
    assert.ok(maxBase >= 30 && maxBase < 40, `${maxBase} title characters fit`);
    assert.equal(job.slug, slugify(title, FIXED_JOB, maxBase));
    assert.ok(longestPath(root, job.slug, M2_LONGEST) <= 259);
  } finally { registry._reset(); }
});

test('createJob on win32 refuses a root too long for an 8-character title, writing nothing', async () => {
  try {
    const probe = await harness();
    // Seven title characters would fit: one short of the minimum.
    const tight = await win32(rootFor(probe.root, '-0123abcd', M1_LONGEST, 259 - 7));
    await assert.rejects(create(tight), { code: 'ERR_PATH_TOO_LONG', length: 260, limit: 259 });
    await noJobDirs(tight.jobsRoot);

    const longRoot = path.join(probe.root, 'x'.repeat(150), 'worktrees');
    const long = await win32(longRoot);
    await assert.rejects(create(long), (err) => {
      assert.equal(err.code, 'ERR_PATH_TOO_LONG');
      assert.match(err.message, /COCKPIT_HOME/);
      return true;
    });
    await noJobDirs(long.jobsRoot);
    assert.deepEqual(long.sa.listJobs(), []);

    // Off win32 the preflight is skipped and the job is created (on a Windows
    // host its provisioning then fails on the real path limit).
    const elsewhere = await harness({ worktreesRoot: longRoot });
    assert.ok(['running', 'failed'].includes((await create(elsewhere)).state));
    assert.equal((await elsewhere.store.listJobIds()).length, 1);
  } finally { registry._reset(); }
});

test('tick: a finished review loop appends phase-completed and the phase index advances', async () => {
  try {
    const h = await harness();
    const job = await createM2(h);
    await advanceTo(h, job, 'spec-review');
    await recordAttempt(h, job, { phase: 'spec-review', purpose: 'review', round: 1, verdict: 'approve', findings: [] });
    await h.sa.tick();
    const last = h.events(job.jobId).at(-1);
    assert.equal(last.type, 'phase-completed');
    assert.deepEqual({ phase: last.phase, visit: last.visit, unresolved: last.unresolved, verification: last.verification }, { phase: 'spec-review', visit: 1, unresolved: [], verification: [] });
    const got = h.sa.getJob(job.jobId);
    assert.equal(got.phaseIndex, 2);
    assert.equal(got.phaseId, 'plan');
    assert.deepEqual(got.completions, [{ phase: 'spec-review', visit: 1, unresolved: [], verification: [] }]);
    assert.equal(h.started(job.jobId).length, 2, 'the completing tick launches nothing');
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('tick: load-tasks appends tasks-loaded once; an invalid tasks.json parks the job needs-you stuck with the errors', async () => {
  try {
    const h = await harness();
    const job = await createM2(h);
    await advanceTo(h, job, 'implement');
    await writeTasksFile(job, JSON.stringify([{ id: 'T1', title: 'One', repos: ['primary'], dependsOn: [], acceptance: 'it works', verify: '' }]));
    await h.sa.tick();
    const loaded = () => h.events(job.jobId).filter((e) => e.type === 'tasks-loaded');
    assert.equal(loaded().length, 1);
    assert.deepEqual(loaded()[0].tasks, [taskCreated('T1', { title: 'One' })]);
    assert.deepEqual(h.sa.getJob(job.jobId).tasks, [taskCreated('T1', { title: 'One' })]);

    await h.sa.tick();
    assert.equal(loaded().length, 1);
    const launched = h.started(job.jobId).at(-1);
    assert.deepEqual([launched.phase, launched.task, launched.purpose], ['implement', 'T1', 'implement']);
    await h.sa.stop();

    const missing = await harness();
    const missingJob = await createM2(missing);
    await advanceTo(missing, missingJob, 'implement');
    await missing.sa.tick();
    const parked = missing.events(missingJob.jobId).at(-1);
    assert.deepEqual([parked.type, parked.reason, parked.detail.why], ['needs-you', 'stuck', 'tasks-invalid']);
    assert.equal(parked.detail.errors.length, 1);
    assert.match(parked.detail.errors[0], /tasks\.json/);
    assert.equal(missing.sa.getJob(missingJob.jobId).state, 'needs-you');

    const bad = await harness();
    const badJob = await createM2(bad);
    await advanceTo(bad, badJob, 'implement');
    await writeTasksFile(badJob, '{"id":"T1"}');
    await bad.sa.tick();
    const invalid = bad.events(badJob.jobId).at(-1);
    assert.deepEqual([invalid.type, invalid.reason, invalid.detail], ['needs-you', 'stuck', { why: 'tasks-invalid', errors: ['tasks.json must be a JSON array'] }]);
    assert.equal(bad.events(badJob.jobId).filter((e) => e.type === 'tasks-loaded').length, 0);
    assert.equal(bad.sa.getJob(badJob.jobId).tasks, null);
  } finally { registry._reset(); }
});

test('tick: a tasks.json read error other than a missing file is logged and retried, not parked', async () => {
  try {
    const logs = [];
    const h = await harness({ logImpl: (line) => logs.push(line) });
    const job = await createM2(h);
    await advanceTo(h, job, 'implement');
    // A directory where the file should be: readFile fails with EISDIR.
    const file = path.join(job.repos[0].worktree, ...artifactPaths(job).tasks.split('/'));
    await fs.mkdir(file, { recursive: true });
    const before = h.events(job.jobId).length;
    await h.sa.tick();
    assert.equal(h.events(job.jobId).length, before, 'nothing appended');
    assert.equal(h.sa.getJob(job.jobId).state, 'running');
    assert.ok(logs.some((line) => /tick failed for job/.test(line) && /EISDIR/.test(line)), logs.join('\n'));

    await fs.rm(file, { recursive: true });
    await writeTasksFile(job, JSON.stringify([{ id: 'T1', title: 'One', repos: ['primary'], dependsOn: [], acceptance: 'it works', verify: '' }]));
    await h.sa.tick();
    assert.equal(h.events(job.jobId).at(-1).type, 'tasks-loaded');
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('tick: route-test-failure appends one test-routed event; replaying the tick after a rejected-but-landed append appends nothing more', async () => {
  const spy = rejectionSpy();
  try {
    const { arm, openImpl } = failingAppendOpen();
    const h = await harness({ storeOpts: { openImpl } });
    const job = await createM2(h);
    await advanceTo(h, job, 'test');
    const findings = [{ id: 'F1', severity: 'major', text: 'GET /hello returns 500' }];
    const testAttempt = await recordAttempt(h, job, { phase: 'test', purpose: 'test', outcome: 'failed', reason: 'failed', signature: 'failed|tests fail', findings });

    arm.next = true;
    await h.sa.tick();
    assert.equal(arm.next, false, 'the injected failure fired');
    const routed = () => h.events(job.jobId).filter((e) => e.type === 'test-routed');
    assert.equal(routed().length, 1);
    assert.equal(routed()[0].attemptId, testAttempt);
    const short = testAttempt.slice(0, 8);
    assert.deepEqual(routed()[0].task, {
      id: `F-${short}`,
      title: `Fix test failures from attempt ${short}`,
      repos: ['primary'],
      dependsOn: [],
      acceptance: 'GET /hello returns 500',
      verify: '',
      origin: 'test',
      fromAttemptId: testAttempt,
    });
    const got = h.sa.getJob(job.jobId);
    assert.equal(got.phaseId, 'implement');
    assert.equal(got.visits.implement, 2);
    assert.equal(got.tasks.filter((t) => t.fromAttemptId === testAttempt).length, 1);

    await h.sa.tick();
    await h.sa.tick();
    assert.equal(routed().length, 1);
    await h.sa.stop();
  } finally {
    await spy.stop();
    registry._reset();
  }
  assert.deepEqual(spy.seen, []);
});

test('getJob exposes completions with unresolved findings and verifier evidence after a restart', async () => {
  try {
    const h = await harness();
    const job = await createM2(h);
    await advanceTo(h, job, 'spec-review');
    await reviewToVerdict(h, job, false);
    await h.sa.tick();
    assert.equal(h.events(job.jobId).at(-1).type, 'phase-completed');
    await h.sa.stop();

    const fresh = await h.restart();
    await fresh.sa.start();
    const got = fresh.sa.getJob(job.jobId);
    const evidence = 'src/app.js:12 throws on a missing file';
    assert.deepEqual(got.completions, [{
      phase: 'spec-review',
      visit: 1,
      unresolved: [{ ...BLOCKER, status: 'disputed-not-verified' }, { ...MAJOR, status: 'declined' }],
      verification: [{ id: 'B1', verified: false, evidence }],
    }]);
    assert.deepEqual(got.visits, { spec: 1, 'spec-review': 1, plan: 1 });
    assert.equal(got.tasks, null);
    const review = got.attempts.filter((a) => a.phase === 'spec-review');
    assert.deepEqual(review.map((a) => [a.purpose, a.round, a.final]), [
      ['review', 1, false], ['fix', 1, false], ['review', 2, false], ['fix', 2, false], ['review', 3, false], ['fix', 3, true], ['verify', null, false],
    ]);
    assert.equal(review[0].verdict, 'changes');
    assert.deepEqual(review[0].findings, [BLOCKER, MAJOR]);
    assert.deepEqual(review.at(-1).verified, [{ id: 'B1', verified: false, evidence }]);
    const listed = fresh.sa.listJobs().find((j) => j.jobId === job.jobId);
    assert.deepEqual(listed.completions, got.completions);
    assert.deepEqual(listed.attempts, got.attempts);
    await fresh.sa.stop();
  } finally { registry._reset(); }
});

test('a verified blocker parks the job needs-you with the blocker text and evidence', async () => {
  try {
    const h = await harness();
    const job = await createM2(h);
    await advanceTo(h, job, 'spec-review');
    await reviewToVerdict(h, job, true);
    const verifyId = h.store.get(job.jobId).attempts.at(-1).attemptId;
    await h.sa.tick();
    const last = h.events(job.jobId).at(-1);
    assert.equal(last.type, 'needs-you');
    assert.equal(last.reason, 'question');
    assert.deepEqual(last.detail, {
      kind: 'blocker',
      text: `The verifier confirmed blocker B1: ${BLOCKER.text}`,
      evidence: 'B1: src/app.js:12 throws on a missing file',
      attemptId: verifyId,
      phase: 'spec-review',
      task: null,
    });
    const got = h.sa.getJob(job.jobId);
    assert.equal(got.state, 'needs-you');
    assert.equal(got.completions.length, 0);
    assert.equal(got.phaseId, 'spec-review');
  } finally { registry._reset(); }
});

const lineCount = (h, jobId) => readFileSync(path.join(h.jobsRoot, jobId, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).length;

test('createJob makes a plain folder and a repo with no commits into repos with a first commit', async () => {
  try {
    const logs = [];
    const h = await harness({ logImpl: (line) => logs.push(line) });
    const git = (cwd, ...args) => execFileSync('git', ['-c', 'core.fsmonitor=false', ...args], { cwd, encoding: 'utf8' }).trim();
    const plain = path.join(h.root, 'plain');
    await fs.mkdir(path.join(plain, 'notes'), { recursive: true });
    await fs.writeFile(path.join(plain, 'notes', 'a.md'), 'a\n');
    const unborn = path.join(h.root, 'unborn');
    await initRepo(unborn, { commit: false });
    const job = await create(h, { primaryRepo: plain, additionalRepos: [unborn] });
    assert.equal(git(plain, 'ls-files'), 'notes/a.md');
    assert.deepEqual(git(unborn, 'ls-files').split('\n').sort(), ['.gitignore', 'README.md']);
    for (const folder of [plain, unborn]) assert.equal(git(folder, 'log', '--format=%s'), 'Initial commit');
    const made = h.events(job.jobId).filter((e) => e.type === 'worktree-created');
    assert.deepEqual(made.map((e) => e.repo), ['primary', 'unborn']);
    assert.equal(await fs.readFile(path.join(made[0].worktree, 'notes', 'a.md'), 'utf8'), 'a\n');
    assert.equal(await fs.readFile(path.join(made[1].worktree, 'README.md'), 'utf8'), '# test\n');
    assert.ok(logs.some((l) => l.includes(`ran git init in ${path.resolve(plain)}`)), logs.join('\n'));
    assert.ok(!logs.some((l) => l.includes(`ran git init in ${path.resolve(unborn)}`)), 'an existing repo is not re-initialised');
  } finally { registry._reset(); }
});

test('createJob refuses a bad folder before the job exists', async () => {
  try {
    const h = await harness();
    const unborn = path.join(h.root, 'unborn');
    await initRepo(unborn, { commit: false });
    const inner = path.join(unborn, 'inner');
    await fs.mkdir(inner);
    await assert.rejects(create(h, { additionalRepos: [inner] }), (err) => err.code === 'ERR_NO_COMMITS');
    assert.throws(() => execFileSync('git', ['-c', 'core.fsmonitor=false', 'rev-parse', '--verify', '--quiet', 'HEAD'], { cwd: unborn, stdio: 'ignore' }), 'a folder inside a parent repo with no commits gets no commit');
    assert.deepEqual(h.sa.listJobs(), []);
    await noJobDirs(h.jobsRoot);
    assert.equal(existsSync(h.worktreesRoot), false);
  } finally { registry._reset(); }
});

test('createJob refuses the same repo twice before the job exists', async () => {
  try {
    const h = await harness();
    await assert.rejects(create(h, { additionalRepos: [h.repo] }), (err) => {
      assert.equal(err.code, 'ERR_DUPLICATE_REPO');
      assert.equal(err.message, `superagent: ${path.resolve(h.repo)} is the same repository as ${path.resolve(h.repo)}`);
      return true;
    });
    const sub = path.join(h.repo, 'sub');
    await fs.mkdir(sub);
    await assert.rejects(create(h, { additionalRepos: [sub] }), { code: 'ERR_DUPLICATE_REPO' });
    const lib = path.join(h.root, 'lib');
    await initRepo(lib);
    await fs.mkdir(path.join(lib, 'inner'));
    await assert.rejects(create(h, { additionalRepos: [lib, path.join(lib, 'inner')] }), { code: 'ERR_DUPLICATE_REPO' });
    assert.deepEqual(h.sa.listJobs(), []);
    await noJobDirs(h.jobsRoot);
    assert.equal(existsSync(h.worktreesRoot), false);
  } finally { registry._reset(); }
});

test('repeated answer, accept and stop append nothing', async () => {
  try {
    const h = await harness();
    const job = await create(h);
    await h.store.append(job.jobId, { type: 'needs-you', reason: 'question', detail: { attemptId: 'a1', question: 'Which file?' } });
    assert.equal((await h.sa.answerQuestion(job.jobId, 'hello.txt')).state, 'running');
    let lines = lineCount(h, job.jobId);
    await assert.rejects(h.sa.answerQuestion(job.jobId, 'hello.txt'), { code: 'ERR_INVALID_STATE' });
    assert.equal(lineCount(h, job.jobId), lines);

    await h.store.append(job.jobId, { type: 'needs-you', reason: 'ready-to-try', detail: null });
    assert.equal((await h.sa.accept(job.jobId)).state, 'done');
    lines = lineCount(h, job.jobId);
    await assert.rejects(h.sa.accept(job.jobId), { code: 'ERR_INVALID_STATE' });
    assert.equal(lineCount(h, job.jobId), lines);

    const other = await create(h);
    const stopped = await h.sa.stopJob(other.jobId);
    assert.equal(stopped.state, 'stopped');
    lines = lineCount(h, other.jobId);
    const again = await h.sa.stopJob(other.jobId);
    assert.equal(again.state, 'stopped');
    assert.equal(again.lastSeq, stopped.lastSeq);
    assert.equal(lineCount(h, other.jobId), lines);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('retryJob resumes a stuck job from its last attempt, with handoff.md and the note; anything else is refused', async () => {
  try {
    const h = await harness();
    const job = await create(h);
    const phase = job.phaseId;
    const dir = path.join(h.root, 'attempt-a1');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'handoff.md'), 'next steps');
    await h.store.append(job.jobId, { type: 'attempt-started', attemptId: 'a1', phase, task: null, role: 'r', model: 'm', n: 1, recovery: false, previousAttemptId: null, dir });
    await h.store.append(job.jobId, { type: 'attempt-ended', attemptId: 'a1', outcome: 'failed', reason: 'failed', signature: 'failed|x' });

    await assert.rejects(h.sa.retryJob(job.jobId, {}), { code: 'ERR_INVALID_STATE' });
    await h.store.append(job.jobId, { type: 'needs-you', reason: 'stuck', detail: { phase, task: null, why: 'router-failed' } });
    const seq = h.store.get(job.jobId).needsYouSeq;
    let lines = lineCount(h, job.jobId);
    await assert.rejects(h.sa.retryJob(job.jobId, { needsYouSeq: seq - 1 }), { code: 'ERR_INVALID_STATE' });
    await assert.rejects(h.sa.retryJob(job.jobId, { needsYouSeq: seq, note: 'x'.repeat(4001) }), { code: 'ERR_INVALID_ANSWER' });
    await assert.rejects(h.sa.retryJob(job.jobId, { needsYouSeq: seq, note: 5 }), { code: 'ERR_INVALID_ANSWER' });
    assert.equal(lineCount(h, job.jobId), lines);

    const retried = await h.sa.retryJob(job.jobId, { needsYouSeq: seq, note: '  from code only  ' });
    assert.equal(retried.state, 'running');
    assert.deepEqual(retried.retries.map(({ needsYouSeq, phase: p, task, fromAttemptId, handoff, note }) => ({ needsYouSeq, p, task, fromAttemptId, handoff, note })), [
      { needsYouSeq: seq, p: phase, task: null, fromAttemptId: 'a1', handoff: path.join(dir, 'handoff.md'), note: 'from code only' },
    ]);
    assert.equal(retried.attempts[0].retried, true);
    lines = lineCount(h, job.jobId);
    await assert.rejects(h.sa.retryJob(job.jobId, { needsYouSeq: seq }), { code: 'ERR_INVALID_STATE' });
    assert.equal(lineCount(h, job.jobId), lines);

    await fs.rm(path.join(dir, 'handoff.md'));
    await h.store.append(job.jobId, { type: 'needs-you', reason: 'stuck', detail: { phase, task: null, why: 'attempt-cap' } });
    const again = await h.sa.retryJob(job.jobId, { note: '   ' });
    assert.deepEqual([again.retries[1].handoff, again.retries[1].note, again.retries[1].fromAttemptId], [null, null, 'a1']);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('renameJob changes the title in any state, keeps slug and branch, and refuses an empty or too-long title', async () => {
  try {
    const h = await harness();
    const job = await create(h);
    let lines = lineCount(h, job.jobId);
    await assert.rejects(h.sa.renameJob(job.jobId, '   '), { code: 'ERR_INVALID_REQUEST' });
    await assert.rejects(h.sa.renameJob(job.jobId, 'x'.repeat(201)), { code: 'ERR_INVALID_REQUEST' });
    await assert.rejects(h.sa.renameJob(job.jobId, 7), { code: 'ERR_INVALID_REQUEST' });
    await assert.rejects(h.sa.renameJob('nope', 'x'), { code: 'ERR_UNKNOWN_JOB' });
    assert.equal(lineCount(h, job.jobId), lines);

    const renamed = await h.sa.renameJob(job.jobId, '  Fix the CSV header  ');
    assert.equal(renamed.title, 'Fix the CSV header');
    assert.deepEqual([renamed.slug, renamed.branch], [job.slug, job.branch]);
    lines = lineCount(h, job.jobId);
    assert.equal((await h.sa.renameJob(job.jobId, 'Fix the CSV header')).title, 'Fix the CSV header');
    assert.equal(lineCount(h, job.jobId), lines, 'the same title appends nothing');

    await h.sa.stopJob(job.jobId);
    const late = await h.sa.renameJob(job.jobId, 'x'.repeat(200));
    assert.deepEqual([late.state, late.title.length], ['stopped', 200]);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('an answer or accept for a needs-you the job has left is refused and appends nothing', async () => {
  try {
    const h = await harness();
    const job = await create(h);
    await h.store.append(job.jobId, { type: 'needs-you', reason: 'question', detail: { attemptId: 'a1', question: 'Which file?' } });
    const first = h.store.get(job.jobId).needsYouSeq;
    await h.store.append(job.jobId, { type: 'needs-you', reason: 'question', detail: { attemptId: 'a2', question: 'Which folder?' } });
    const second = h.store.get(job.jobId).needsYouSeq;
    assert.notEqual(first, second);

    let lines = lineCount(h, job.jobId);
    await assert.rejects(h.sa.answerQuestion(job.jobId, 'hello.txt', { needsYouSeq: first }), { code: 'ERR_INVALID_STATE' });
    assert.equal(lineCount(h, job.jobId), lines);
    const answered = await h.sa.answerQuestion(job.jobId, 'src/', { needsYouSeq: second });
    assert.deepEqual(answered.answers.map((a) => [a.forAttemptId, a.answer]), [['a2', 'src/']]);

    await h.store.append(job.jobId, { type: 'needs-you', reason: 'ready-to-try', detail: null });
    const ready = h.store.get(job.jobId).needsYouSeq;
    lines = lineCount(h, job.jobId);
    await assert.rejects(h.sa.accept(job.jobId, { needsYouSeq: second }), { code: 'ERR_INVALID_STATE' });
    assert.equal(lineCount(h, job.jobId), lines);
    assert.equal((await h.sa.accept(job.jobId, { needsYouSeq: ready })).state, 'done');
    await h.sa.stop();
  } finally { registry._reset(); }
});

// A two-repo worktree job at ready-to-try. `failRename(args, cwd)` returning
// true makes that `git branch -m` fail.
async function readyTwoRepoJob({ failRename = () => false } = {}) {
  const extra = path.join(await tempDir('sa-index-rename-'), 'lib');
  await initRepo(extra);
  const git = async (args, opts) => {
    if (args[0] === 'branch' && args[1] === '-m' && failRename(args, path.resolve(opts.cwd))) return { code: 128, stdout: '', stderr: 'fatal: injected' };
    return defaultGit(args, opts);
  };
  const h = await harness({ git });
  const job = await create(h, { additionalRepos: [extra] });
  await h.store.append(job.jobId, { type: 'needs-you', reason: 'ready-to-try', detail: null });
  return { h, extra, job: h.store.get(job.jobId), origins: [h.repo, extra] };
}

const tailTypes = (h, jobId, n) => h.events(jobId).slice(-n).map((e) => e.type);

test('accept renames the branch in every repo', async () => {
  try {
    const { h, job, origins } = await readyTwoRepoJob();
    const accepted = await h.sa.accept(job.jobId, { needsYouSeq: job.needsYouSeq, branch: '  bugfix/1-x ' });
    assert.deepEqual([accepted.state, accepted.finalBranch, accepted.branch], ['done', 'bugfix/1-x', job.branch]);
    for (const origin of origins) {
      assert.ok(gitIn(origin, 'rev-parse', '--verify', 'refs/heads/bugfix/1-x'), origin);
      assert.equal(branchExists(origin, job.branch), false, origin);
    }
    for (const repo of job.repos) assert.equal(gitIn(repo.worktree, 'symbolic-ref', '--short', 'HEAD'), 'bugfix/1-x');
    const [renamed, done] = h.events(job.jobId).slice(-2);
    assert.deepEqual([renamed.type, renamed.from, renamed.to, done.type], ['branch-renamed', job.branch, 'bugfix/1-x', 'job-accepted']);
    assert.equal(h.store.get(job.jobId).finalBranch, 'bugfix/1-x');
    assert.deepEqual(await h.sa.orphanWorktrees(), []);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('accept refuses before renaming when any repo has the name', async () => {
  try {
    const { h, extra, job, origins } = await readyTwoRepoJob();
    gitIn(extra, 'branch', 'bugfix/1-x');
    const lines = lineCount(h, job.jobId);
    await assert.rejects(h.sa.accept(job.jobId, { needsYouSeq: job.needsYouSeq, branch: 'bugfix/1-x' }), { code: 'ERR_BRANCH_EXISTS' });
    assert.equal(lineCount(h, job.jobId), lines);
    assert.ok(branchExists(origins[0], job.branch));
    assert.ok(branchExists(extra, job.branch));
    assert.equal(branchExists(origins[0], 'bugfix/1-x'), false, 'the first repo is not renamed');
    assert.equal(h.sa.getJob(job.jobId).reason, 'ready-to-try');
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('accept rolls back when a later rename fails', async () => {
  try {
    let failIn = null;
    const { h, job, origins } = await readyTwoRepoJob({ failRename: (args, cwd) => cwd === failIn });
    failIn = path.resolve(job.repos[1].worktree);
    const lines = lineCount(h, job.jobId);
    await assert.rejects(h.sa.accept(job.jobId, { needsYouSeq: job.needsYouSeq, branch: 'bugfix/1-x' }), (err) => {
      assert.equal(err.code, 'ERR_RENAME_FAILED');
      assert.match(err.message, /fatal: injected/);
      assert.match(err.message, /renamed back/);
      return true;
    });
    assert.equal(lineCount(h, job.jobId), lines);
    for (const origin of origins) {
      assert.ok(branchExists(origin, job.branch), origin);
      assert.equal(branchExists(origin, 'bugfix/1-x'), false, origin);
    }
    assert.equal(gitIn(job.repos[0].worktree, 'symbolic-ref', '--short', 'HEAD'), job.branch);
    assert.equal(h.sa.getJob(job.jobId).reason, 'ready-to-try');
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('accept names the repos left renamed when a rollback fails too', async () => {
  try {
    let folders = null;
    // The first repo renames but cannot rename back; the second cannot rename.
    const failRename = (args, cwd) => folders != null && ((cwd === folders[0] && args[2] === 'bugfix/1-x') || (cwd === folders[1] && args[3] === 'bugfix/1-x'));
    const { h, job, origins } = await readyTwoRepoJob({ failRename });
    folders = job.repos.map((r) => path.resolve(r.worktree));
    const lines = lineCount(h, job.jobId);
    await assert.rejects(h.sa.accept(job.jobId, { needsYouSeq: job.needsYouSeq, branch: 'bugfix/1-x' }), (err) => {
      assert.equal(err.code, 'ERR_RENAME_FAILED');
      assert.match(err.message, / in lib: fatal: injected; renaming back failed, so these repos are still renamed to bugfix\/1-x: primary$/);
      return true;
    });
    assert.equal(lineCount(h, job.jobId), lines);
    assert.ok(branchExists(origins[0], 'bugfix/1-x'));
    assert.ok(branchExists(origins[1], job.branch));
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('accept rejects an invalid name and changes nothing', async () => {
  try {
    const { h, job, origins } = await readyTwoRepoJob();
    const lines = lineCount(h, job.jobId);
    for (const branch of ['a..b', 'HEAD', '-x', 7]) {
      await assert.rejects(h.sa.accept(job.jobId, { needsYouSeq: job.needsYouSeq, branch }), { code: 'ERR_INVALID_BRANCH' }, String(branch));
    }
    assert.equal(lineCount(h, job.jobId), lines);
    for (const origin of origins) assert.ok(branchExists(origin, job.branch));
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('accept with an empty branch or the job branch keeps the current name', async () => {
  try {
    for (const branch of [undefined, '', '   ']) {
      const { h, job, origins } = await readyTwoRepoJob();
      const accepted = await h.sa.accept(job.jobId, { needsYouSeq: job.needsYouSeq, branch });
      assert.deepEqual([accepted.state, accepted.finalBranch], ['done', null], String(branch));
      assert.deepEqual(tailTypes(h, job.jobId, 2), ['needs-you', 'job-accepted']);
      for (const origin of origins) assert.ok(branchExists(origin, job.branch));
      await h.sa.stop();
    }
    const { h, job } = await readyTwoRepoJob();
    const accepted = await h.sa.accept(job.jobId, { needsYouSeq: job.needsYouSeq, branch: job.branch });
    assert.deepEqual([accepted.state, accepted.finalBranch], ['done', null]);
    assert.deepEqual(tailTypes(h, job.jobId, 2), ['needs-you', 'job-accepted']);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('accept is idempotent after a rename', async () => {
  try {
    const { h, job, origins } = await readyTwoRepoJob();
    for (const origin of origins) gitIn(origin, 'branch', '-m', job.branch, 'bugfix/1-x');
    await h.store.append(job.jobId, { type: 'branch-renamed', from: job.branch, to: 'bugfix/1-x' });
    const renamed = h.store.get(job.jobId);
    assert.deepEqual([renamed.state, renamed.reason, renamed.finalBranch], ['needs-you', 'ready-to-try', 'bugfix/1-x']);
    const lines = lineCount(h, job.jobId);
    const accepted = await h.sa.accept(job.jobId, { needsYouSeq: renamed.needsYouSeq, branch: 'bugfix/1-x' });
    assert.deepEqual([accepted.state, accepted.finalBranch], ['done', 'bugfix/1-x']);
    assert.equal(lineCount(h, job.jobId), lines + 1);
    assert.equal(h.events(job.jobId).at(-1).type, 'job-accepted');
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('accept after a crash between the git rename and its event appends branch-renamed then job-accepted', async () => {
  try {
    const { h, job, origins } = await readyTwoRepoJob();
    for (const origin of origins) gitIn(origin, 'branch', '-m', job.branch, 'bugfix/1-x');
    const accepted = await h.sa.accept(job.jobId, { needsYouSeq: job.needsYouSeq, branch: 'bugfix/1-x' });
    assert.deepEqual([accepted.state, accepted.finalBranch], ['done', 'bugfix/1-x']);
    const [renamed, done] = h.events(job.jobId).slice(-2);
    assert.deepEqual([renamed.type, renamed.from, renamed.to, done.type], ['branch-renamed', job.branch, 'bugfix/1-x', 'job-accepted']);
    for (const origin of origins) assert.ok(branchExists(origin, 'bugfix/1-x'));
    await h.sa.stop();
  } finally { registry._reset(); }
});

// A commit on the job branch in every worktree, and, with `remote`, a bare
// upstream for each origin's parent branch.
async function withWork({ h, job, origins }, { remote = true } = {}) {
  const parent = gitIn(origins[0], 'symbolic-ref', '--short', 'HEAD');
  const remotes = [];
  for (const [i, repo] of job.repos.entries()) {
    await fs.writeFile(path.join(repo.worktree, `work-${repo.id}.txt`), 'work\n');
    gitIn(repo.worktree, 'add', `work-${repo.id}.txt`);
    gitIn(repo.worktree, 'commit', '-q', '-m', `work in ${repo.id}`);
    if (!remote) continue;
    const bare = path.join(path.dirname(origins[i]), `${path.basename(origins[i])}-remote.git`);
    gitIn(path.dirname(origins[i]), 'init', '-q', '--bare', bare);
    gitIn(origins[i], 'remote', 'add', 'origin', bare);
    gitIn(origins[i], 'push', '-q', '-u', 'origin', parent);
    remotes.push(bare);
  }
  return { parent, remotes };
}

test('provisioning records each origin branch as the parent; ready-to-try offers the merge', async () => {
  try {
    const { h, job, origins } = await readyTwoRepoJob();
    const parent = gitIn(origins[0], 'symbolic-ref', '--short', 'HEAD');
    assert.deepEqual(h.events(job.jobId).filter((e) => e.type === 'worktree-created').map((e) => e.parentBranch), [parent, parent]);
    assert.deepEqual(job.repos.map((r) => r.parentBranch), [parent, parent]);
    assert.deepEqual(jobDetail(h.sa.getJob(job.jobId)).mergeOffer, { available: true, default: false, repos: [{ repo: 'primary', parent }, { repo: 'lib', parent }], note: null });
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('accept with merge merges into every parent, pushes, then removes the worktrees and the branch', async () => {
  try {
    const ready = await readyTwoRepoJob();
    const { h, job, origins } = ready;
    const { parent, remotes } = await withWork(ready);
    const ledger = path.join(job.repos[0].worktree, '.superpowers', 'superagent', job.jobId);
    await fs.mkdir(ledger, { recursive: true });
    await fs.writeFile(path.join(ledger, 'note.md'), 'kept\n');
    const accepted = await h.sa.accept(job.jobId, { needsYouSeq: job.needsYouSeq, branch: 'feature/x', merge: true });
    assert.equal(accepted.state, 'done');
    const [renamed, done, pushed] = h.events(job.jobId).slice(-3);
    assert.deepEqual([renamed.type, done.type, pushed.type], ['branch-renamed', 'job-accepted', 'job-pushed']);
    assert.deepEqual(done.merged.map((m) => [m.repo, m.parent, m.how]), [['primary', parent, 'fast-forward'], ['lib', parent, 'fast-forward']]);
    assert.deepEqual(pushed.repos.map((r) => [r.repo, r.pushed, r.worktreeRemoved, r.branchDeleted]), [['primary', true, true, true], ['lib', true, true, true]]);
    for (const [i, origin] of origins.entries()) {
      const tip = gitIn(origin, 'rev-parse', `refs/heads/${parent}`);
      assert.equal(gitIn(origin, 'log', '-1', '--format=%s', tip), `work in ${job.repos[i].id}`);
      assert.equal(gitIn(remotes[i], 'rev-parse', `refs/heads/${parent}`), tip);
      assert.equal(branchExists(origin, 'feature/x'), false);
      assert.equal(existsSync(job.repos[i].worktree), false);
    }
    assert.equal(existsSync(path.join(h.worktreesRoot, job.slug)), false);
    assert.equal(readFileSync(path.join(h.jobsRoot, job.jobId, 'ledger', 'note.md'), 'utf8'), 'kept\n', 'the ledger was archived before the worktree went');
    const detail = jobDetail(h.sa.getJob(job.jobId));
    assert.deepEqual(detail.merge.repos.map((r) => [r.repo, r.pushed, r.error]), [['primary', true, null], ['lib', true, null]]);
    assert.equal(detail.mergeOffer, null);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('a failed push keeps the job accepted, the merge, the worktrees and the branch', async () => {
  try {
    const ready = await readyTwoRepoJob();
    const { h, job, origins } = ready;
    const { parent } = await withWork(ready, { remote: false });
    const accepted = await h.sa.accept(job.jobId, { needsYouSeq: job.needsYouSeq, merge: true });
    assert.equal(accepted.state, 'done');
    const pushed = h.events(job.jobId).at(-1);
    assert.equal(pushed.type, 'job-pushed');
    for (const r of pushed.repos) {
      assert.deepEqual([r.pushed, r.worktreeRemoved, r.branchDeleted], [false, false, false]);
      assert.match(r.error, /has no upstream branch/);
    }
    for (const [i, origin] of origins.entries()) {
      assert.equal(gitIn(origin, 'log', '-1', '--format=%s', parent), `work in ${job.repos[i].id}`);
      assert.ok(branchExists(origin, job.branch));
      assert.ok(existsSync(job.repos[i].worktree));
    }
    await h.sa.stop();
  } finally { registry._reset(); }
});

// A conflict in lib only: its parent got its own work-lib.txt meanwhile.
async function conflictingTwoRepoJob() {
  const ready = await readyTwoRepoJob();
  const { origins } = ready;
  const { parent } = await withWork(ready, { remote: false });
  await fs.writeFile(path.join(origins[1], 'work-lib.txt'), 'theirs\n');
  gitIn(origins[1], 'add', 'work-lib.txt');
  gitIn(origins[1], 'commit', '-q', '-m', 'theirs');
  return { ...ready, parent, before: origins.map((o) => gitIn(o, 'rev-parse', `refs/heads/${parent}`)) };
}

const resolvingMerger = ({ card }) => {
  for (const m of card.merge) {
    for (const file of m.conflicts) writeFileSync(path.join(m.folder, file), 'both\n');
    gitIn(m.folder, 'add', '--', ...m.conflicts);
    gitIn(m.folder, 'commit', '-q', '--no-edit');
  }
  return { status: 'done', artifacts: [], summary: 'kept both sides', question: null };
};

// The push after a merge resolved in a tick runs on the job's queue after it,
// so a wait for it polls in real time.
async function tickUntil(h, jobId, done, { max = 10 } = {}) {
  for (let i = 0; i < max && !done(h.store.get(jobId)); i++) {
    await h.sa.tick();
    await h.sa.drain();
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return h.store.get(jobId);
}

test('accept with merge hands a conflict to a merge worker; its resolution comes back for review and is merged only on a second accept', async () => {
  try {
    const { h, job, origins, parent, before } = await conflictingTwoRepoJob();
    const worker = scriptedWorker({ factory: h.factory, handlers: { merge: resolvingMerger } });
    const requested = await h.sa.accept(job.jobId, { needsYouSeq: job.needsYouSeq, branch: 'feature/x', merge: true });
    assert.deepEqual([requested.state, requested.mergeRequest.branch, requested.mergeRequest.model.model], ['running', 'feature/x', 'claude-sonnet-5-5']);
    assert.match(requested.mergeRequest.conflict, /in lib conflicts/);
    assert.deepEqual(origins.map((o) => gitIn(o, 'rev-parse', `refs/heads/${parent}`)), before, 'nothing merged yet');
    assert.equal(jobDetail(requested).merging.branch, 'feature/x');

    const review = await tickUntil(h, job.jobId, (j) => j.state === 'needs-you', { max: 300 });
    assert.deepEqual([review.state, review.reason], ['needs-you', 'ready-to-try']);
    const [card] = worker.cards();
    assert.equal(card.purpose, 'merge');
    assert.deepEqual(card.merge.map((m) => [m.repo, m.parent, m.branch, m.conflicts]), [['lib', parent, 'feature/x', ['work-lib.txt']]]);
    assert.equal(h.factory.calls.at(-1).cwd, card.merge[0].folder);
    assert.equal(h.factory.calls.at(-1).model, 'claude-sonnet-5-5');
    const attempt = review.attempts.find((a) => a.purpose === 'merge');
    assert.deepEqual([attempt.role, attempt.outcome, attempt.merged.map((m) => m.repo)], ['merger', 'done', ['lib']]);
    const { resolution } = review.detail;
    assert.deepEqual([resolution.branch, resolution.summary, resolution.repos.map((r) => [r.repo, r.commit, r.files])], ['feature/x', 'kept both sides', [['lib', attempt.merged[0].commit, ['work-lib.txt']]]]);
    assert.deepEqual(jobDetail(review).needsYou.detail.resolution, resolution);
    assert.deepEqual(origins.map((o) => gitIn(o, 'rev-parse', `refs/heads/${parent}`)), before, 'nothing merged before the review');
    assert.ok(existsSync(card.merge[0].folder), 'the resolution folder is kept for the review');

    const shown = await h.sa.resolutionFor(job.jobId);
    assert.deepEqual(shown.repos.map((r) => [r.repo, r.commit, r.error, r.truncated]), [['lib', resolution.repos[0].commit, null, false]]);
    assert.match(shown.repos[0].diff, /work-lib\.txt/);
    assert.match(shown.repos[0].diff, /^\+both$/m);
    await assert.rejects(h.sa.resolutionFor('missing-job'), { code: 'ERR_UNKNOWN_JOB' });

    const accepted = await h.sa.accept(job.jobId, { needsYouSeq: review.needsYouSeq, merge: true });
    assert.equal(accepted.state, 'done');
    assert.equal(worker.cards().length, 1, 'no second merge agent');
    await assert.rejects(h.sa.resolutionFor(job.jobId), { code: 'ERR_INVALID_STATE' });
    assert.equal(gitIn(origins[0], 'log', '-1', '--format=%s', parent), 'work in primary');
    assert.equal(gitIn(origins[1], 'show', `${parent}:work-lib.txt`), 'both');
    assert.deepEqual(gitIn(origins[1], 'rev-list', '--parents', '-n', '1', parent).split(' ').slice(1), [before[1], gitIn(origins[1], 'rev-parse', 'refs/heads/feature/x')]);
    assert.deepEqual(accepted.merge.repos.map((r) => r.how), ['fast-forward', 'fast-forward']);
    assert.deepEqual(accepted.merge.repos.map((r) => [r.pushed, r.error]), [[false, `${parent} has no upstream branch, so it was not pushed; push it by hand`], [false, `${parent} has no upstream branch, so it was not pushed; push it by hand`]]);
    await assert.rejects(fs.stat(path.join(h.worktreesRoot, `${job.slug}-resolve`)), { code: 'ENOENT' });
    assert.ok(!gitIn(origins[1], 'worktree', 'list').includes('-resolve'));
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('a resolution made stale by a commit on the job branch is not merged; a fresh merge agent resolves the new tip', async () => {
  try {
    const { h, job, origins, parent, before } = await conflictingTwoRepoJob();
    const worker = scriptedWorker({ factory: h.factory, handlers: { merge: resolvingMerger } });
    await h.sa.accept(job.jobId, { needsYouSeq: job.needsYouSeq, merge: true });
    const review = await tickUntil(h, job.jobId, (j) => j.state === 'needs-you', { max: 300 });
    assert.ok(review.detail.resolution);

    const libTree = review.repos.find((r) => r.id === 'lib').worktree;
    await fs.writeFile(path.join(libTree, 'fix.txt'), 'fix\n');
    gitIn(libTree, 'add', 'fix.txt');
    gitIn(libTree, 'commit', '-q', '-m', 'fix while trying');

    const again = await h.sa.accept(job.jobId, { needsYouSeq: review.needsYouSeq, merge: true });
    assert.deepEqual([again.state, again.mergeRequest.branch], ['running', job.branch], 'a fresh merge agent is requested');
    assert.deepEqual(origins.map((o) => gitIn(o, 'rev-parse', `refs/heads/${parent}`)), before, 'the stale resolution was not merged');

    const second = await tickUntil(h, job.jobId, (j) => j.state === 'needs-you', { max: 300 });
    assert.equal(worker.cards().length, 2);
    const accepted = await h.sa.accept(job.jobId, { needsYouSeq: second.needsYouSeq, merge: true });
    assert.equal(accepted.state, 'done');
    assert.equal(gitIn(origins[1], 'show', `${parent}:fix.txt`), 'fix');
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('a resolution under review is thrown away by accept without merging', async () => {
  try {
    const { h, job, origins, parent, before } = await conflictingTwoRepoJob();
    scriptedWorker({ factory: h.factory, handlers: { merge: resolvingMerger } });
    await h.sa.accept(job.jobId, { needsYouSeq: job.needsYouSeq, merge: true });
    const review = await tickUntil(h, job.jobId, (j) => j.state === 'needs-you', { max: 300 });
    assert.ok(review.detail.resolution);
    const accepted = await h.sa.accept(job.jobId, { needsYouSeq: review.needsYouSeq, merge: false });
    assert.deepEqual([accepted.state, accepted.merge], ['done', null]);
    assert.deepEqual(origins.map((o) => gitIn(o, 'rev-parse', `refs/heads/${parent}`)), before);
    await assert.rejects(fs.stat(path.join(h.worktreesRoot, `${job.slug}-resolve`)), { code: 'ENOENT' });
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('a merge worker that cannot resolve leaves the job stuck with what to do; Retry runs it again, accept without merging finishes', async () => {
  try {
    const { h, job, origins, parent, before } = await conflictingTwoRepoJob();
    const worker = scriptedWorker({ factory: h.factory, handlers: { merge: () => ({ status: 'failed', artifacts: [], summary: 'work-lib.txt: both sides rewrote it; which wins?', question: null }) } });
    await h.sa.accept(job.jobId, { needsYouSeq: job.needsYouSeq, merge: true });
    let stuck = await tickUntil(h, job.jobId, (j) => j.state === 'needs-you');
    assert.deepEqual([stuck.reason, stuck.detail.why, stuck.detail.phase, stuck.detail.branch], ['stuck', 'merge-conflict', 'accept', job.branch]);
    assert.match(stuck.detail.summary, /which wins/);
    assert.deepEqual(stuck.detail.conflicts, [{ repo: 'lib', parent, files: ['work-lib.txt'] }]);
    assert.deepEqual(stuck.detail.manual.map((m) => [m.repo, m.parent, m.commands.at(-2)]), [['primary', parent, 'fix the conflicts, `git add` them, then `git commit --no-edit`'], ['lib', parent, 'fix the conflicts, `git add` them, then `git commit --no-edit`']]);
    assert.ok(stuck.detail.manual.every((m) => m.commands.includes(`git merge ${job.branch}`)));
    const view = jobDetail(stuck).needsYou;
    assert.deepEqual([view.retryable, view.acceptable], [true, true]);
    assert.deepEqual(origins.map((o) => gitIn(o, 'rev-parse', `refs/heads/${parent}`)), before);
    await assert.rejects(fs.stat(path.join(h.worktreesRoot, `${job.slug}-resolve`)), { code: 'ENOENT' });

    await h.sa.retryJob(job.jobId, { needsYouSeq: stuck.needsYouSeq, note: 'keep both lines' });
    stuck = await tickUntil(h, job.jobId, (j) => j.state === 'needs-you');
    assert.equal(stuck.detail.why, 'merge-conflict');
    assert.equal(worker.cards().length, 2);
    assert.equal(worker.cards()[1].retryNote, 'keep both lines');
    assert.match(worker.cards()[1].previousFailure.summary, /which wins/);

    const accepted = await h.sa.accept(job.jobId, { needsYouSeq: stuck.needsYouSeq, merge: false });
    assert.deepEqual([accepted.state, accepted.merge], ['done', null]);
    assert.deepEqual(origins.map((o) => gitIn(o, 'rev-parse', `refs/heads/${parent}`)), before);
    assert.ok(branchExists(origins[1], job.branch));
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('a merge worker whose commit keeps conflict markers is told so, then failed', async () => {
  try {
    const { h, job } = await conflictingTwoRepoJob();
    const worker = scriptedWorker({
      factory: h.factory,
      handlers: {
        merge: ({ card }) => {
          for (const m of card.merge) {
            gitIn(m.folder, 'add', '--', ...m.conflicts);
            gitIn(m.folder, 'commit', '-q', '--no-edit');
          }
          return { status: 'done', artifacts: [], summary: 'done', question: null };
        },
      },
    });
    await h.sa.accept(job.jobId, { needsYouSeq: job.needsYouSeq, merge: true });
    const stuck = await tickUntil(h, job.jobId, (j) => j.state === 'needs-you');
    assert.equal(stuck.detail.why, 'merge-conflict');
    assert.match(stuck.detail.error, /conflict markers are still in the merge commit/);
    assert.ok(h.inputs().some((t) => /rejected: conflict markers/.test(t)), 'the worker was nudged with the reason');
    assert.equal(worker.cards().length, 1);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('accept with merge is refused when a repo recorded no parent, and a bad merge value is refused', async () => {
  try {
    const { h, job } = await readyTwoRepoJob();
    const lines = lineCount(h, job.jobId);
    await assert.rejects(h.sa.accept(job.jobId, { needsYouSeq: job.needsYouSeq, merge: 'yes' }), { code: 'ERR_INVALID_REQUEST' });
    const old = path.join(h.jobsRoot, job.jobId, 'events.jsonl');
    const text = readFileSync(old, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    await fs.writeFile(old, text.map((e) => JSON.stringify(e.type === 'worktree-created' && e.repo === 'lib' ? { ...e, parentBranch: undefined } : e)).join('\n') + '\n');
    const h2 = await h.restart();
    const reloaded = await h2.store.load(job.jobId);
    assert.match(jobDetail(h2.sa.getJob(job.jobId)).mergeOffer.note, /no parent branch was recorded for lib/);
    await assert.rejects(h2.sa.accept(job.jobId, { needsYouSeq: reloaded.needsYouSeq, merge: true }), { code: 'ERR_MERGE_UNAVAILABLE' });
    assert.equal(lineCount(h2, job.jobId), lines);
    const accepted = await h2.sa.accept(job.jobId, { needsYouSeq: reloaded.needsYouSeq });
    assert.equal(accepted.state, 'done');
    await h2.sa.stop();
  } finally { registry._reset(); }
});

test('mergeOnAccept is recorded per workflow from config, Feature on by default', async () => {
  try {
    const h = await harness({ configJson: (repo) => ({ projects: { [repo]: { pipeline: MILESTONE_1_PIPELINE } } }) });
    const feature = await h.sa.createJob({ title: 'F', idea: 'f', primaryRepo: h.repo, workflow: 'feature' });
    assert.equal(h.events(feature.jobId)[0].mergeOnAccept, true);
    const fixture = await create(h);
    assert.equal(h.events(fixture.jobId)[0].mergeOnAccept, false);
    await h.sa.stop();
    const off = await harness({ configJson: { defaults: { mergeOnAccept: { Feature: false } } } });
    const featureOff = await off.sa.createJob({ title: 'F', idea: 'f', primaryRepo: off.repo, workflow: 'feature' });
    assert.equal(off.events(featureOff.jobId)[0].mergeOnAccept, false);
    await off.sa.stop();
  } finally { registry._reset(); }
});

test('a worktree whose job was accepted under another superagent/ name is not an orphan', async () => {
  try {
    const { h, job } = await readyTwoRepoJob();
    await h.sa.accept(job.jobId, { needsYouSeq: job.needsYouSeq, branch: 'superagent/final-name' });
    assert.deepEqual(await h.sa.orphanWorktrees(), []);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('createJob records commitTests and testPaths: the option beats the config default, absent takes the resolved value', async () => {
  try {
    const h = await harness({ configJson: { defaults: { commitTests: false, testPaths: ['custom/**'] } } });
    const opted = await create(h, { commitTests: true });
    const plain = await create(h, { title: 'Other thing', idea: 'Other.', primaryRepo: h.repo });
    const a = h.events(opted.jobId)[0];
    const b = h.events(plain.jobId)[0];
    assert.equal(a.commitTests, true);
    assert.deepEqual(a.testPaths, ['custom/**']);
    assert.equal(b.commitTests, false);
    assert.deepEqual(b.testPaths, ['custom/**']);
    assert.equal(h.store.get(opted.jobId).commitTests, true);
    assert.deepEqual(h.store.get(plain.jobId).testPaths, ['custom/**']);
  } finally { registry._reset(); }
});

test('createJob records the workflow branch template, null for a fixture job', async () => {
  try {
    const h = await harness();
    const ts = await h.sa.createJob({ title: 'Fix hello', idea: 'GET /hello returns 500.', primaryRepo: h.repo, fixture: null, workflow: 'troubleshooting' });
    const fx = await create(h, { title: 'Other thing' });
    assert.equal(h.events(ts.jobId)[0].branchTemplate, 'bugfix/{ticket}-{description}');
    assert.equal(h.store.get(ts.jobId).branchTemplate, 'bugfix/{ticket}-{description}');
    assert.equal(h.events(fx.jobId)[0].branchTemplate, null);
    assert.equal(h.store.get(fx.jobId).branchTemplate, null);
  } finally { registry._reset(); }
});

// --- Give feedback (step 6): the supervisor records, routes and appends rounds ---

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const ledgerRoot = (job) => `.superpowers/superagent/${job.jobId}/artifacts`;

async function writeLedger(job, files) {
  const wt = job.repos[0].worktree;
  for (const [rel, text] of Object.entries(files)) {
    const file = path.join(wt, ...`${ledgerRoot(job)}/${rel}`.split('/'));
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text);
  }
}

// A milestone-2 job whose T1 was implemented and reviewed, at ready-to-try.
async function readyM2(h, over = {}) {
  const job = await createM2(h, over);
  await advanceTo(h, job, 'implement');
  await h.store.append(job.jobId, ev.tasksLoaded([taskCreated('T1')]));
  await recordAttempt(h, job, { phase: 'implement', task: 'T1', purpose: 'implement' });
  await recordAttempt(h, job, { phase: 'implement', task: 'T1', purpose: 'task-review', round: 1, verdict: 'approve', findings: [] });
  await h.store.append(job.jobId, ev.phaseCompleted('implement', 1));
  await recordAttempt(h, job, { phase: 'test', purpose: 'test' });
  await h.sa.tick();
  const ready = h.store.get(job.jobId);
  assert.deepEqual([ready.state, ready.reason], ['needs-you', 'ready-to-try']);
  return ready;
}

const FIX_DECISION = { route: 'fix', summary: 'One more task.', requirementChanges: ['hello says hi'], task: { title: 'Say hi', repos: ['primary'], acceptance: 'GET /hello says hi', verify: 'npm test' } };
const SUBPLAN_DECISION = { route: 'subplan', summary: 'A small plan.', requirementChanges: [] };
const typed = (h, jobId, type) => h.events(jobId).filter((e) => e.type === type);
const roundTasksFile = (job, round) => path.join(job.repos[0].worktree, ...`${ledgerRoot(job)}/feedback/round-${round}/outputs/tasks.json`.split('/'));

test('giveFeedback validates and records the round', async () => {
  try {
    const h = await harness();
    const job = await readyM2(h);
    const files = {
      'spec.md': '# spec\n',
      'plan.md': '# plan\n',
      'tasks.json': '[]\n',
      'test-report.md': '# report\n',
      'reviews/plan-review-r1.md': '# review\n',
      'tasks/T1-report.md': '# T1\n',
      'tasks/T1-tests/primary/test/hello.test.js': 'test()\n',
      'feedback/round-1/triage.md': '# left by nothing\n',
    };
    await writeLedger(job, files);
    await fs.writeFile(path.join(job.repos[0].worktree, 'notes.txt'), 'mine\n');

    const got = await h.sa.giveFeedback(job.jobId, { needsYouSeq: job.needsYouSeq, text: '  Also say hi.  ' });
    assert.deepEqual([got.state, got.feedbackRound], ['running', 1]);
    const [given] = typed(h, job.jobId, 'feedback-given');
    assert.deepEqual(
      { round: given.round, forNeedsYouSeq: given.forNeedsYouSeq, text: given.text, triageModel: given.triageModel },
      { round: 1, forNeedsYouSeq: job.needsYouSeq, text: 'Also say hi.', triageModel: { provider: 'claude', model: 'claude-sonnet-5-5', maxTurns: 20 } },
    );
    const expected = Object.fromEntries(['plan.md', 'reviews/plan-review-r1.md', 'spec.md', 'tasks.json', 'tasks/T1-report.md', 'test-report.md'].map((k) => [k, sha256(files[k])]));
    assert.deepEqual(given.baseline, expected);
    assert.deepEqual(given.pendingChanges, { primary: { paths: ['notes.txt'], total: 1 } });
    // The supervisor keeps its own copy of every baseline file, outside the worktree.
    const copies = path.join(h.jobsRoot, job.jobId, 'feedback', 'round-1', 'baseline');
    for (const key of Object.keys(expected)) assert.equal(await fs.readFile(path.join(copies, ...key.split('/')), 'utf8'), files[key], key);
    const copied = (await fs.readdir(copies, { recursive: true })).map((n) => n.split(path.sep).join('/'));
    assert.ok(!copied.some((n) => n.startsWith('feedback') || n.includes('-tests')), copied.join(', '));
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('retryJob in a round restores changed and missing baseline files from the copy, skipping a bad copy', async () => {
  try {
    const h = await harness();
    const job = await readyM2(h);
    const files = { 'spec.md': '# spec\n', 'plan.md': '# plan\n', 'tasks.json': '[]\n', 'test-report.md': '# report\n' };
    await writeLedger(job, files);
    await h.sa.giveFeedback(job.jobId, { needsYouSeq: job.needsYouSeq, text: 'more' });
    const ledgerFile = (rel) => path.join(job.repos[0].worktree, ...`${ledgerRoot(job)}/${rel}`.split('/'));
    const copy = (rel) => path.join(h.jobsRoot, job.jobId, 'feedback', 'round-1', 'baseline', ...rel.split('/'));
    await fs.writeFile(ledgerFile('plan.md'), '# plan, edited by a worker\n');
    await fs.rm(ledgerFile('spec.md'));
    await fs.writeFile(ledgerFile('tasks.json'), '[1]\n');
    await fs.writeFile(copy('tasks.json'), 'not the baseline\n');
    await fs.writeFile(ledgerFile('test-report.md'), '# report, edited\n');
    await fs.rm(copy('test-report.md'));
    await h.store.append(job.jobId, { type: 'needs-you', reason: 'stuck', detail: { phase: 'plan', task: null, why: 'attempt-cap' } });

    await h.sa.retryJob(job.jobId, { needsYouSeq: h.store.get(job.jobId).needsYouSeq });
    assert.equal(typed(h, job.jobId, 'job-retried').length, 1);
    assert.equal(await fs.readFile(ledgerFile('plan.md'), 'utf8'), files['plan.md']);
    assert.equal(await fs.readFile(ledgerFile('spec.md'), 'utf8'), files['spec.md']);
    assert.equal(await fs.readFile(ledgerFile('tasks.json'), 'utf8'), '[1]\n', 'a copy that does not match the baseline is not used');
    assert.equal(await fs.readFile(ledgerFile('test-report.md'), 'utf8'), '# report, edited\n', 'a missing copy is skipped');
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('giveFeedback refuses', async () => {
  try {
    const h = await harness();
    const job = await readyM2(h);
    const seq = job.needsYouSeq;
    const lines = lineCount(h, job.jobId);
    await assert.rejects(h.sa.giveFeedback(job.jobId, { text: 'more' }), { code: 'ERR_INVALID_REQUEST' });
    await assert.rejects(h.sa.giveFeedback(job.jobId, { needsYouSeq: seq - 1, text: 'more' }), { code: 'ERR_INVALID_STATE' });
    await assert.rejects(h.sa.giveFeedback(job.jobId, { needsYouSeq: seq, text: '   ' }), { code: 'ERR_INVALID_REQUEST' });
    await assert.rejects(h.sa.giveFeedback(job.jobId, { needsYouSeq: seq, text: 'x'.repeat(4001) }), { code: 'ERR_INVALID_REQUEST' });
    await assert.rejects(h.sa.giveFeedback(job.jobId, { needsYouSeq: seq, text: 7 }), { code: 'ERR_INVALID_REQUEST' });
    await assert.rejects(h.sa.giveFeedback('nope', { needsYouSeq: seq, text: 'more' }), { code: 'ERR_UNKNOWN_JOB' });
    assert.equal(lineCount(h, job.jobId), lines);
    assert.equal((await h.sa.giveFeedback(job.jobId, { needsYouSeq: seq, text: 'x'.repeat(4000) })).feedbackRound, 1);
    await assert.rejects(h.sa.giveFeedback(job.jobId, { needsYouSeq: seq, text: 'again' }), { code: 'ERR_INVALID_STATE' });

    const running = await createM2(h, { title: 'Other thing' });
    await assert.rejects(h.sa.giveFeedback(running.jobId, { needsYouSeq: 1, text: 'more' }), { code: 'ERR_INVALID_STATE' });

    const m1 = await create(h, { title: 'Third thing' });
    await h.store.append(m1.jobId, { type: 'needs-you', reason: 'ready-to-try', detail: null });
    await assert.rejects(h.sa.giveFeedback(m1.jobId, { needsYouSeq: h.store.get(m1.jobId).needsYouSeq, text: 'more' }), (err) => {
      assert.equal(err.code, 'ERR_FEEDBACK_UNSUPPORTED');
      assert.equal(err.why, 'workflow-shape');
      return true;
    });

    // A legacy job: its artifacts are committed (no artifactRoot).
    const legacy = await createM2(h, { title: 'Legacy thing' });
    const file = path.join(h.jobsRoot, legacy.jobId, 'events.jsonl');
    const [first, ...rest] = readFileSync(file, 'utf8').split('\n');
    const { artifactRoot, ...created } = JSON.parse(first);
    assert.equal(artifactRoot, 'ledger');
    await fs.writeFile(file, [JSON.stringify(created), ...rest].join('\n'));
    await h.sa.stop();
    const fresh = await h.restart();
    await fresh.sa.start();
    await fresh.store.append(legacy.jobId, { type: 'needs-you', reason: 'ready-to-try', detail: null });
    const legacySeq = fresh.store.get(legacy.jobId).needsYouSeq;
    await assert.rejects(fresh.sa.giveFeedback(legacy.jobId, { needsYouSeq: legacySeq, text: 'more' }), (err) => {
      assert.equal(err.code, 'ERR_FEEDBACK_UNSUPPORTED');
      assert.equal(err.why, 'legacy-artifacts');
      return true;
    });
    await fresh.sa.stop();
  } finally { registry._reset(); }
});

test('giveFeedback resolves the triage model for a job created before triage existed', async () => {
  try {
    const h = await harness();
    const job = await readyM2(h);
    await h.sa.stop();
    const file = path.join(h.jobsRoot, job.jobId, 'events.jsonl');
    const [first, ...rest] = readFileSync(file, 'utf8').split('\n');
    const created = JSON.parse(first);
    delete created.models.triage;
    await fs.writeFile(file, [JSON.stringify(created), ...rest].join('\n'));

    const old = await h.restart();
    await old.sa.start();
    assert.equal(old.store.get(job.jobId).models.triage, undefined);
    await old.sa.giveFeedback(job.jobId, { needsYouSeq: job.needsYouSeq, text: 'more' });
    assert.deepEqual(typed(old, job.jobId, 'feedback-given')[0].triageModel, { provider: 'claude', model: 'claude-sonnet-5-5', maxTurns: 20 });
    await old.sa.stop();

    const opus = await harness({ configJson: (repo) => ({ projects: { [repo]: { models: { triage: { model: 'claude-opus-5-5' } } } } }) });
    const other = await readyM2(opus);
    await opus.sa.giveFeedback(other.jobId, { needsYouSeq: other.needsYouSeq, text: 'more' });
    assert.deepEqual(typed(opus, other.jobId, 'feedback-given')[0].triageModel, { provider: 'claude', model: 'claude-opus-5-5', maxTurns: 20 });
    await opus.sa.stop();
  } finally { registry._reset(); }
});

test('feedback works when the workflow file is gone', async () => {
  try {
    const h = await harness();
    const feature = JSON.parse(await fs.readFile(path.join(workflowsDir(), 'feature.json'), 'utf8'));
    const doc = { ...feature, id: 'my-feature', name: 'My feature' };
    await fs.mkdir(h.globalWorkflows, { recursive: true });
    const file = path.join(h.globalWorkflows, 'my-feature.json');
    await fs.writeFile(file, JSON.stringify(doc));
    const job = await createFrom(h, 'my-feature');
    assert.equal(h.store.get(job.jobId).workflow.id, 'my-feature');
    await h.store.append(job.jobId, { type: 'needs-you', reason: 'ready-to-try', detail: null });
    await fs.rm(file);
    const got = await h.sa.giveFeedback(job.jobId, { needsYouSeq: h.store.get(job.jobId).needsYouSeq, text: 'more' });
    assert.equal(got.feedbackRound, 1);
    assert.equal(typed(h, job.jobId, 'feedback-given')[0].triageModel.model, 'claude-sonnet-5-5');
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('feedback and accept on one needs-you: only the first lands', async () => {
  try {
    for (const feedbackFirst of [true, false]) {
      const h = await harness();
      const job = await readyM2(h);
      const seq = job.needsYouSeq;
      const calls = [() => h.sa.giveFeedback(job.jobId, { needsYouSeq: seq, text: 'more' }), () => h.sa.accept(job.jobId, { needsYouSeq: seq })];
      const [a, b] = await Promise.allSettled((feedbackFirst ? calls : calls.reverse()).map((call) => call()));
      assert.equal(a.status, 'fulfilled');
      assert.equal(b.status, 'rejected');
      assert.equal(b.reason.code, 'ERR_INVALID_STATE');
      const landed = h.events(job.jobId).filter((e) => e.type === 'feedback-given' || e.type === 'job-accepted').map((e) => e.type);
      assert.deepEqual(landed, [feedbackFirst ? 'feedback-given' : 'job-accepted']);
      await h.sa.stop();
    }
  } finally { registry._reset(); }
});

test('routes after a restart before feedback-routed', async () => {
  try {
    const h = await harness();
    const job = await readyM2(h);
    await h.sa.giveFeedback(job.jobId, { needsYouSeq: job.needsYouSeq, text: 'Also say hi.' });
    const triage = await recordAttempt(h, job, { phase: 'accept', purpose: 'triage', feedbackRound: 1, triage: FIX_DECISION });
    await h.sa.stop();

    const fresh = await h.restart();
    await fresh.sa.start();
    await fresh.sa.tick();
    await fresh.sa.tick();
    const routed = typed(fresh, job.jobId, 'feedback-routed');
    const id = `B1-${triage.slice(0, 8)}`;
    assert.deepEqual(routed.map(({ type, round, attemptId, route, task }) => ({ type, round, attemptId, route, task })), [{
      type: 'feedback-routed', round: 1, attemptId: triage, route: 'fix',
      task: { id, title: 'Say hi', repos: ['primary'], dependsOn: [], acceptance: 'GET /hello says hi', verify: 'npm test' },
    }]);
    const got = fresh.store.get(job.jobId);
    assert.deepEqual(got.tasks.filter((t) => t.origin === 'feedback'), [{ id, title: 'Say hi', repos: ['primary'], dependsOn: [], acceptance: 'GET /hello says hi', verify: 'npm test', origin: 'feedback', round: 1, fromAttemptId: triage }]);
    assert.equal(got.phaseId, 'implement');
    const launched = fresh.started(job.jobId).at(-1);
    assert.deepEqual([launched.phase, launched.task, launched.feedbackRound], ['implement', id, 1]);
    await fresh.sa.stop();
  } finally { registry._reset(); }
});

// A subplan round whose planner wrote the round's files and whose plan review completed.
async function subplanReviewed(h, tasksText) {
  const job = await readyM2(h);
  await h.sa.giveFeedback(job.jobId, { needsYouSeq: job.needsYouSeq, text: 'Add a goodbye.' });
  const triage = await recordAttempt(h, job, { phase: 'accept', purpose: 'triage', feedbackRound: 1, triage: SUBPLAN_DECISION });
  await h.store.append(job.jobId, { type: 'feedback-routed', round: 1, attemptId: triage, route: 'subplan' });
  await recordAttempt(h, job, { phase: 'plan', purpose: 'feedback-plan', feedbackRound: 1 });
  await h.store.append(job.jobId, ev.phaseCompleted('plan-review', 2));
  const file = roundTasksFile(job, 1);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, tasksText);
  assert.equal(h.store.get(job.jobId).phaseId, 'implement');
  return job;
}

test('appends round tasks after a restart before tasks-appended', async () => {
  try {
    const h = await harness();
    const job = await subplanReviewed(h, JSON.stringify([{ id: 'R1', title: 'Goodbye', repos: ['primary'], dependsOn: ['T1'], acceptance: 'GET /bye works', verify: '' }]));
    await h.sa.stop();
    const fresh = await h.restart();
    await fresh.sa.start();
    await fresh.sa.tick();
    await fresh.sa.tick();
    const appended = typed(fresh, job.jobId, 'tasks-appended');
    assert.equal(appended.length, 1);
    assert.equal(appended[0].round, 1);
    assert.deepEqual(appended[0].tasks.map((t) => [t.id, t.dependsOn, t.origin, t.round]), [['R1', ['T1'], 'feedback', 1]]);
    const got = fresh.store.get(job.jobId);
    assert.deepEqual(got.tasks.map((t) => t.id), ['T1', 'R1']);
    assert.equal(got.visits.implement, 2);
    const launched = fresh.started(job.jobId).at(-1);
    assert.deepEqual([launched.phase, launched.task, launched.purpose], ['implement', 'R1', 'implement']);
    await fresh.sa.stop();
  } finally { registry._reset(); }
});

test('invalid round tasks go stuck with the round', async () => {
  try {
    const h = await harness();
    const job = await subplanReviewed(h, JSON.stringify([{ id: 't1', title: 'Clash', repos: ['primary'], dependsOn: [], acceptance: 'x', verify: '' }]));
    await h.sa.tick();
    const parked = h.events(job.jobId).at(-1);
    assert.deepEqual([parked.type, parked.reason, parked.detail.why, parked.detail.round], ['needs-you', 'stuck', 'tasks-invalid', 1]);
    assert.match(parked.detail.errors[0], /collides with an existing task/);
    assert.equal(typed(h, job.jobId, 'tasks-appended').length, 0);
    await h.sa.stop();

    // A feedback task id is reserved like a generated fix id.
    const other = await harness();
    const reserved = await subplanReviewed(other, JSON.stringify([{ id: 'B1-0123abcd', title: 'Taken', repos: ['primary'], dependsOn: [], acceptance: 'x', verify: '' }]));
    await other.sa.tick();
    assert.match(other.events(reserved.jobId).at(-1).detail.errors[0], /reserved/);
    await other.sa.stop();
  } finally { registry._reset(); }
});

test('retry in a round never resumes from an earlier round\'s attempt', async () => {
  try {
    const h = await harness();
    const job = await readyM2(h);
    await h.sa.giveFeedback(job.jobId, { needsYouSeq: job.needsYouSeq, text: 'more' });
    const triage = await recordAttempt(h, job, { phase: 'accept', purpose: 'triage', feedbackRound: 1, triage: FIX_DECISION });
    await h.store.append(job.jobId, { type: 'feedback-routed', round: 1, attemptId: triage, route: 'fix', task: { id: 'B1-00000000', title: 'Say hi', repos: ['primary'], dependsOn: [], acceptance: 'hi', verify: '' } });
    await recordAttempt(h, job, { phase: 'implement', task: 'B1-00000000', purpose: 'implement', feedbackRound: 1 });
    await recordAttempt(h, job, { phase: 'implement', task: 'B1-00000000', purpose: 'task-review', round: 1, verdict: 'approve', findings: [], feedbackRound: 1 });
    await h.store.append(job.jobId, ev.phaseCompleted('implement', 2));
    assert.equal(h.store.get(job.jobId).phaseId, 'test');
    await h.store.append(job.jobId, { type: 'needs-you', reason: 'stuck', detail: { phase: 'test', task: null, why: 'attempt-cap' } });
    const retried = await h.sa.retryJob(job.jobId, { needsYouSeq: h.store.get(job.jobId).needsYouSeq });
    const event = typed(h, job.jobId, 'job-retried').at(-1);
    assert.deepEqual([event.phase, event.feedbackRound, event.fromAttemptId, event.reopen], ['test', 1, null, undefined]);
    assert.equal(retried.retries.at(-1).feedbackRound, 1);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('a round-0 retry event carries feedbackRound 0', async () => {
  try {
    const h = await harness();
    const job = await create(h);
    await h.store.append(job.jobId, { type: 'needs-you', reason: 'stuck', detail: { phase: 'spec', task: null, why: 'attempt-cap' } });
    await h.sa.retryJob(job.jobId, {});
    assert.equal(typed(h, job.jobId, 'job-retried')[0].feedbackRound, 0);
    await h.sa.stop();
  } finally { registry._reset(); }
});

// --- user folders (settings, setUserFolders, job-created.userFolders) ---

async function writeFeatureCopy(file, id) {
  const doc = JSON.parse(await fs.readFile(path.join(workflowsDir(), 'feature.json'), 'utf8'));
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify({ ...doc, id, name: id }));
}
async function writeText(file, text) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text);
}
const rowItem = (row, key, name) => row[key].find((i) => (key === 'prompts' ? i.file : i.id ?? i.name) === name);

test('createJob records userFolders in order, skipping invalid entries', async () => {
  const h = await harness({ configJson: () => ({}) });
  const u1 = path.join(h.root, 'u1');
  const u2 = path.join(h.root, 'u2');
  await fs.writeFile(h.configFile, JSON.stringify({ allowUnattendedWorkers: true, userFolders: [u1, 'relative', u2] }));
  const h2 = await h.restart();
  const job = await create(h2);
  const created = h2.events(job.jobId).find((e) => e.type === 'job-created');
  assert.deepEqual(created.userFolders, [u1, u2]);
  assert.equal('userFolder' in created, false);
});

test('settings lists each folder with used, shadowed and invalid items', async () => {
  const h = await harness();
  const u1 = path.join(h.root, 'u1');
  const u2 = path.join(h.root, 'u2');
  await fs.writeFile(h.configFile, JSON.stringify({ userFolders: [u1, u2] }));
  await writeFeatureCopy(path.join(u1, 'workflows', 'x.json'), 'x');
  await writeFeatureCopy(path.join(u2, 'workflows', 'x.json'), 'x');
  await writeText(path.join(u2, 'workflows', 'broken.json'), '{');
  await writeFeatureCopy(path.join(h.globalWorkflows, 'y.json'), 'y');
  await writeText(path.join(u1, 'prompts', 'tester.md'), 'u1');
  await writeText(path.join(u2, 'prompts', 'tester.md'), 'u2');
  await writeText(path.join(u2, 'prompts', 'contract.md'), 'c');
  const { sa } = await h.restart();
  const s = await sa.settings();
  assert.equal(s.isDefault, false);
  assert.deepEqual(s.folders.map((f) => [f.resolved, f.fixed, f.exists]), [[u1, false, true], [u2, false, true], [h.globalWorkflows, true, true]]);
  const [r1, r2, global] = s.folders;
  assert.deepEqual([r1.index, r1.configured, r2.index, global.index, global.configured], [0, u1, 1, null, null]);
  assert.deepEqual([rowItem(r1, 'workflows', 'x').status, rowItem(r1, 'workflows', 'x').shadowedBy], ['used', null]);
  assert.deepEqual([rowItem(r2, 'workflows', 'x').status, rowItem(r2, 'workflows', 'x').shadowedBy], ['shadowed', u1]);
  assert.equal(rowItem(r2, 'workflows', 'broken.json').status, 'invalid');
  assert.equal(rowItem(global, 'workflows', 'y').status, 'used');
  assert.deepEqual(global.prompts, []);
  assert.deepEqual([rowItem(r1, 'prompts', 'tester.md').status, rowItem(r1, 'prompts', 'tester.md').reason], ['used', null]);
  assert.deepEqual([rowItem(r2, 'prompts', 'tester.md').status, rowItem(r2, 'prompts', 'tester.md').shadowedBy], ['shadowed', u1]);
  assert.deepEqual([rowItem(r2, 'prompts', 'contract.md').status, rowItem(r2, 'prompts', 'contract.md').reason], ['ignored', 'the contract is built in']);
  assert.equal(rowItem(r1, 'workflows', 'x').doc, undefined);
});

test('a global workflow shadowed by a user folder names that folder', async () => {
  const h = await harness();
  const u1 = path.join(h.root, 'u1');
  await fs.writeFile(h.configFile, JSON.stringify({ userFolders: [u1] }));
  await writeFeatureCopy(path.join(u1, 'workflows', 'g.json'), 'g');
  await writeFeatureCopy(path.join(h.globalWorkflows, 'g.json'), 'g');
  const { sa } = await h.restart();
  const global = (await sa.settings()).folders.at(-1);
  assert.deepEqual([rowItem(global, 'workflows', 'g').status, rowItem(global, 'workflows', 'g').shadowedBy], ['shadowed', u1]);
});

test('setUserFolders keeps stored entries as-is', async () => {
  const h = await harness();
  const gone = path.join(h.root, 'gone');
  const fresh = path.join(h.root, 'new');
  await fs.writeFile(h.configFile, JSON.stringify({ userFolders: [gone, 'relative'] }));
  const { sa } = await h.restart();
  const s = await sa.setUserFolders(['relative', gone, fresh]);
  assert.equal(existsSync(path.join(fresh, 'workflows')), true);
  assert.equal(existsSync(path.join(fresh, 'prompts')), true);
  assert.equal(existsSync(gone), false);
  assert.deepEqual(JSON.parse(await fs.readFile(h.configFile, 'utf8')).userFolders, ['relative', gone, fresh]);
  assert.deepEqual(s.folders.map((f) => f.configured), ['relative', gone, fresh, null]);
  assert.ok(s.folders[0].error);
});

test('setUserFolders refuses a duplicate new folder', async () => {
  const h = await harness();
  const a = path.join(h.root, 'a');
  await fs.writeFile(h.configFile, JSON.stringify({ userFolders: [a] }));
  const before = await fs.readFile(h.configFile, 'utf8');
  const { sa } = await h.restart();
  await assert.rejects(sa.setUserFolders([a, a + path.sep]), (err) => err.code === 'ERR_INVALID_REQUEST' && /same folder as #1/.test(err.message));
  await assert.rejects(sa.setUserFolders([a, 'relative']), (err) => err.code === 'ERR_INVALID_REQUEST');
  assert.equal(await fs.readFile(h.configFile, 'utf8'), before);
});

test('setUserFolders leaves config.json untouched when a folder cannot be created', async () => {
  const h = await harness();
  const blocker = path.join(h.root, 'blocker');
  await fs.writeFile(blocker, 'a file');
  await fs.writeFile(h.configFile, JSON.stringify({ userFolders: [] }));
  const before = await fs.readFile(h.configFile, 'utf8');
  const { sa } = await h.restart();
  await assert.rejects(sa.setUserFolders([path.join(blocker, 'inside')]), (err) => err.code === 'ERR_INVALID_FOLDER');
  assert.equal(await fs.readFile(h.configFile, 'utf8'), before);
});

test('setUserFolders(null) resets to the default', async () => {
  const h = await harness();
  await fs.writeFile(h.configFile, JSON.stringify({ userFolders: [path.join(h.root, 'a')], userFolder: path.join(h.root, 'b') }));
  const { sa } = await h.restart();
  const s = await sa.setUserFolders(null);
  assert.equal(s.isDefault, true);
  assert.equal(s.folders[0].resolved, path.join(h.root, '.prompt-cockpit'));
  assert.deepEqual(JSON.parse(await fs.readFile(h.configFile, 'utf8')), {});
});

test('overlapping setUserFolders calls do not lose a write', async () => {
  const h = await harness();
  const a = path.join(h.root, 'a');
  const b = path.join(h.root, 'b');
  await fs.writeFile(h.configFile, JSON.stringify({ userFolders: [] }));
  const { sa } = await h.restart();
  const first = sa.setUserFolders([a]);
  const second = sa.setUserFolders([a, b]);
  await Promise.all([first, second]);
  assert.deepEqual(JSON.parse(await fs.readFile(h.configFile, 'utf8')).userFolders, [a, b]);
  assert.equal(existsSync(path.join(a, 'workflows')), true);
  assert.equal(existsSync(path.join(b, 'prompts')), true);
});

test('a non-array setting shows as one invalid row and hides nothing', async () => {
  const h = await harness();
  await fs.writeFile(h.configFile, JSON.stringify({ userFolders: 'x' }));
  await writeFeatureCopy(path.join(h.globalWorkflows, 'y.json'), 'y');
  const { sa } = await h.restart();
  const s = await sa.settings();
  assert.equal(s.error, 'userFolders must be a list of paths');
  assert.deepEqual([s.folders[0].index, s.folders[0].error], [null, s.error]);
  assert.equal(rowItem(s.folders.at(-1), 'workflows', 'y').status, 'used');
  const { workflows } = await sa.listWorkflows(h.repo);
  const user = workflows.filter((w) => w.source === 'user');
  assert.deepEqual(user.map((w) => [w.id, w.valid]), [[null, false]]);
  assert.ok(workflows.some((w) => w.id === 'feature' && w.valid));
});

test('a prompt that differs only by case is shadowed on win32', { skip: process.platform !== 'win32' }, async () => {
  const h = await harness();
  const u1 = path.join(h.root, 'u1');
  const u2 = path.join(h.root, 'u2');
  await fs.writeFile(h.configFile, JSON.stringify({ userFolders: [u1, u2] }));
  await writeText(path.join(u1, 'prompts', 'Tester.md'), 'u1');
  await writeText(path.join(u2, 'prompts', 'tester.md'), 'u2');
  const { sa } = await h.restart();
  const [r1, r2] = (await sa.settings()).folders;
  assert.equal(rowItem(r1, 'prompts', 'Tester.md').status, 'used');
  assert.deepEqual([rowItem(r2, 'prompts', 'tester.md').status, rowItem(r2, 'prompts', 'tester.md').shadowedBy], ['shadowed', u1]);
});

test('promptHistory marks a missing folder and drops a folder config adds today', async () => {
  const root = await tempDir('sa-hist-');
  const cfgLib = path.join(root, 'cfg-lib');
  const extra = path.join(root, 'extra');
  await initRepo(cfgLib);
  await initRepo(extra);
  const h = await harness({ configJson: { defaults: { additionalRepos: [cfgLib] } } });
  const job = await create(h, { additionalRepos: [extra] });
  assert.deepEqual(job.repos.map((r) => r.origin).slice(1), [cfgLib, extra].map((p) => path.resolve(p)));
  await fs.rm(extra, { recursive: true, force: true });
  const { entries } = await h.sa.promptHistory();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].jobId, job.jobId);
  assert.deepEqual(entries[0].primary, { path: path.resolve(h.repo), inPlace: false, exists: true });
  assert.deepEqual(entries[0].additional, [{ path: path.resolve(extra), inPlace: false, exists: false }]);
  await h.sa.stop();
});

test('promptHistory is empty without jobs', async () => {
  const h = await harness();
  assert.deepEqual(await h.sa.promptHistory(), { entries: [], folders: [] });
});

const tplFile = (name, extra = '') => `---\nname: ${JSON.stringify(name)}\n${extra}---\nDo ${name}\n`;

test('listJobTemplates lists winners with and without a project', async () => {
  const h = await harness();
  const u1 = path.join(h.root, 'u1');
  await fs.writeFile(h.configFile, JSON.stringify({ userFolders: [u1] }));
  const globalTemplates = path.join(h.root, 'templates');
  await writeText(path.join(globalTemplates, 'a.md'), tplFile('Global A'));
  await writeText(path.join(globalTemplates, 'b.md'), tplFile('Global B'));
  await writeText(path.join(u1, 'templates', 'a.md'), tplFile('User A'));
  await writeText(path.join(h.repo, '.superpowers', 'superagent', 'templates', 'b.md'), tplFile('Project B'));
  const { sa } = await h.restart();
  const without = (await sa.listJobTemplates(null)).templates;
  assert.deepEqual(without.map((t) => [t.id, t.name, t.source, t.valid]), [['a', 'User A', 'user', true], ['b', 'Global B', 'global', true]]);
  assert.equal(without[0].folder, u1);
  assert.equal('file' in without[0], false);
  const withProject = (await sa.listJobTemplates(h.repo)).templates;
  assert.deepEqual(withProject.map((t) => [t.id, t.source]).sort(), [['a', 'user'], ['b', 'project']]);
});

test('settings lists templates per row with statuses and workflowIds', async () => {
  const h = await harness();
  const u1 = path.join(h.root, 'u1');
  const u2 = path.join(h.root, 'u2');
  await fs.writeFile(h.configFile, JSON.stringify({ userFolders: [u1, u2, 'relative'] }));
  const globalTemplates = path.join(h.root, 'templates');
  await writeText(path.join(u1, 'templates', 'x.md'), tplFile('X1'));
  await writeText(path.join(u2, 'templates', 'x.md'), tplFile('X2'));
  await writeText(path.join(u2, 'templates', 'bad.md'), '---\nbogus: 1\n---\nx\n');
  await writeText(path.join(globalTemplates, 'x.md'), tplFile('XG'));
  await writeText(path.join(globalTemplates, 'g.md'), tplFile('G'));
  await writeFeatureCopy(path.join(u1, 'workflows', 'wf1.json'), 'wf1');
  const { sa } = await h.restart();
  const s = await sa.settings();
  const [r1, r2, bad, global] = s.folders;
  const tpl = (row, id) => row.templates.find((t) => t.id === id);
  assert.equal(r1.templatesDir, path.join(u1, 'templates'));
  assert.deepEqual([tpl(r1, 'x').status, tpl(r1, 'x').shadowedBy, tpl(r1, 'x').name], ['used', null, 'X1']);
  assert.deepEqual([tpl(r2, 'x').status, tpl(r2, 'x').shadowedBy], ['shadowed', u1]);
  assert.equal(tpl(r2, 'bad').status, 'invalid');
  assert.equal(tpl(r2, 'x').file, 'x.md');
  assert.deepEqual([bad.templates, bad.templatesDir], [[], null]);
  assert.equal(global.templatesDir, globalTemplates);
  assert.deepEqual([tpl(global, 'x').status, tpl(global, 'x').shadowedBy], ['shadowed', u1]);
  assert.equal(tpl(global, 'g').status, 'used');
  const ids = s.workflowIds.map((w) => w.id);
  assert.ok(ids.includes('wf1') && ids.includes('feature'));
  assert.ok(s.workflowIds.every((w) => typeof w.name === 'string'));
});

test('createSuperagent takes templatesGlobalDir', async () => {
  const h = await harness();
  const dir = path.join(h.root, 'elsewhere');
  await writeText(path.join(dir, 't.md'), tplFile('T'));
  const { sa } = await h.restart({ templatesGlobalDir: dir });
  assert.deepEqual((await sa.listJobTemplates(null)).templates.map((t) => t.id), ['t']);
  assert.equal((await sa.settings()).folders.at(-1).templatesDir, dir);
});

test('setUserFolders with a new folder creates templates/', async () => {
  const h = await harness();
  const fresh = path.join(h.root, 'fresh');
  await h.sa.setUserFolders([fresh]);
  assert.equal(existsSync(path.join(fresh, 'templates')), true);
});

const tpl = (name, idea = `Do ${name}`) => ({ name, idea });
const rejects = (p, code) => assert.rejects(p, (err) => err.code === code);

test('createJobTemplate derives the id, writes a file that loads back and returns settings', async () => {
  const h = await harness();
  const res = await h.sa.createJobTemplate({ folder: null, template: { ...tpl('Fix the Bug!'), mode: 'guided', commitTests: false } });
  assert.equal(res.id, 'fix-the-bug');
  const file = path.join(h.root, 'templates', 'fix-the-bug.md');
  assert.equal(existsSync(file), true);
  assert.equal(readFileSync(file, 'utf8').includes('mode: "guided"'), true);
  const row = res.settings.folders.at(-1);
  assert.deepEqual(row.templates.map((t) => [t.id, t.name, t.status]), [['fix-the-bug', 'Fix the Bug!', 'used']]);
  assert.equal(row.templates[0].template.commitTests, false);
});

test('createJobTemplate writes into a listed user folder and refuses unknown or missing folders', async () => {
  const h = await harness();
  const u1 = path.join(h.root, 'u1');
  await fs.mkdir(u1, { recursive: true });
  await fs.writeFile(h.configFile, JSON.stringify({ userFolders: [u1, path.join(h.root, 'gone')] }));
  const { sa } = await h.restart();
  const res = await sa.createJobTemplate({ folder: u1, template: tpl('Mine') });
  assert.equal(existsSync(path.join(u1, 'templates', 'mine.md')), true);
  assert.equal(res.settings.folders[0].templates[0].id, 'mine');
  await rejects(sa.createJobTemplate({ folder: path.join(h.root, 'other'), template: tpl('X') }), 'ERR_INVALID_REQUEST');
  await rejects(sa.createJobTemplate({ folder: 5, template: tpl('X') }), 'ERR_INVALID_REQUEST');
  await rejects(sa.createJobTemplate({ folder: path.join(h.root, 'gone'), template: tpl('X') }), 'ERR_INVALID_REQUEST');
  assert.equal(existsSync(path.join(h.root, 'gone')), false);
});

test('createJobTemplate refuses invalid templates and same-folder collisions, also in another case', async () => {
  const h = await harness();
  await rejects(h.sa.createJobTemplate({ folder: null, template: { name: 'A', idea: '', bogus: 1 } }), 'ERR_INVALID_TEMPLATE');
  await h.sa.createJobTemplate({ folder: null, template: tpl('Bug') });
  await rejects(h.sa.createJobTemplate({ folder: null, template: tpl('bug') }), 'ERR_TEMPLATE_EXISTS');
  await writeText(path.join(h.root, 'templates', 'Other.md'), tplFile('Other'));
  await rejects(h.sa.createJobTemplate({ folder: null, template: tpl('other') }), 'ERR_TEMPLATE_EXISTS');
});

test('the same template id is allowed in another folder', async () => {
  const h = await harness();
  const u1 = path.join(h.root, 'u1');
  await fs.mkdir(u1, { recursive: true });
  await fs.writeFile(h.configFile, JSON.stringify({ userFolders: [u1] }));
  const { sa } = await h.restart();
  await sa.createJobTemplate({ folder: null, template: tpl('Bug') });
  const res = await sa.createJobTemplate({ folder: u1, template: tpl('Bug', 'user version') });
  const [user, global] = res.settings.folders;
  assert.equal(user.templates[0].status, 'used');
  assert.equal(global.templates[0].status, 'shadowed');
});

test('updateJobTemplate overwrites under the stored spelling and refuses missing ids', async () => {
  const h = await harness();
  await writeText(path.join(h.root, 'templates', 'Bug.md'), 'broken\n---\n');
  const res = await h.sa.updateJobTemplate({ folder: null, id: 'bug', template: tpl('Bug renamed', 'new idea') });
  assert.equal(res.id, 'Bug');
  assert.equal(readFileSync(path.join(h.root, 'templates', 'Bug.md'), 'utf8'), '---\nname: "Bug renamed"\n---\nnew idea\n');
  assert.equal(res.settings.folders.at(-1).templates[0].name, 'Bug renamed');
  await rejects(h.sa.updateJobTemplate({ folder: null, id: 'nope', template: tpl('X') }), 'ERR_UNKNOWN_TEMPLATE');
  await rejects(h.sa.updateJobTemplate({ folder: null, id: '../x', template: tpl('X') }), 'ERR_UNKNOWN_TEMPLATE');
  await rejects(h.sa.updateJobTemplate({ folder: null, id: 'Bug', template: { name: 'x' } }), 'ERR_INVALID_TEMPLATE');
});

test('deleteJobTemplate removes the file and refuses missing ids', async () => {
  const h = await harness();
  await h.sa.createJobTemplate({ folder: null, template: tpl('Gone') });
  const res = await h.sa.deleteJobTemplate({ folder: null, id: 'GONE' });
  assert.equal(res.id, 'gone');
  assert.equal(existsSync(path.join(h.root, 'templates', 'gone.md')), false);
  assert.deepEqual(res.settings.folders.at(-1).templates, []);
  await rejects(h.sa.deleteJobTemplate({ folder: null, id: 'gone' }), 'ERR_UNKNOWN_TEMPLATE');
});

test('template writes refuse a link target', async (t) => {
  const h = await harness();
  const real = path.join(h.root, 'real');
  await writeText(path.join(real, 'x.md'), tplFile('X'));
  const dir = path.join(h.root, 'templates');
  await fs.mkdir(dir, { recursive: true });
  try {
    await fs.symlink(path.join(real, 'x.md'), path.join(dir, 'x.md'), 'file');
  } catch {
    t.skip('cannot create symbolic links here');
    return;
  }
  await rejects(h.sa.updateJobTemplate({ folder: null, id: 'x', template: tpl('Y') }), 'ERR_INVALID_REQUEST');
  await rejects(h.sa.deleteJobTemplate({ folder: null, id: 'x' }), 'ERR_INVALID_REQUEST');
  assert.equal(readFileSync(path.join(real, 'x.md'), 'utf8'), tplFile('X'));
});

test('two overlapping creates of one name give one success and one ERR_TEMPLATE_EXISTS', async () => {
  const h = await harness();
  const results = await Promise.allSettled([h.sa.createJobTemplate({ folder: null, template: tpl('Same') }), h.sa.createJobTemplate({ folder: null, template: tpl('Same') })]);
  assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(results.find((r) => r.status === 'rejected').reason.code, 'ERR_TEMPLATE_EXISTS');
});

test('setCommitTests turns the rule on, and the same value appends nothing', async () => {
  try {
    const h = await harness();
    const job = await create(h);
    assert.equal(job.commitTests, false);
    await assert.rejects(h.sa.setCommitTests(job.jobId, 'yes'), { code: 'ERR_INVALID_REQUEST' });
    let lines = lineCount(h, job.jobId);
    assert.equal((await h.sa.setCommitTests(job.jobId, false)).commitTests, false);
    assert.equal(lineCount(h, job.jobId), lines, 'the same value appends nothing');
    const on = await h.sa.setCommitTests(job.jobId, true);
    assert.equal(on.commitTests, true);
    assert.equal(lineCount(h, job.jobId), lines + 1);
    assert.equal(h.store.get(job.jobId).commitTests, true);
    lines = lineCount(h, job.jobId);
    await h.sa.setCommitTests(job.jobId, true);
    assert.equal(lineCount(h, job.jobId), lines);
    assert.equal((await h.sa.setCommitTests(job.jobId, false)).commitTests, false, 'off on a clean branch');
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('setCommitTests is refused for a stopped job and for a legacy job', async () => {
  try {
    const h = await harness();
    const job = await create(h);
    await h.sa.stopJob(job.jobId);
    await assert.rejects(h.sa.setCommitTests(job.jobId, true), { code: 'ERR_INVALID_STATE' });
    await assert.rejects(h.sa.setCommitTests('nope', true), { code: 'ERR_UNKNOWN_JOB' });
    const legacy = await create(h, { title: 'Legacy thing' });
    const file = path.join(h.jobsRoot, legacy.jobId, 'events.jsonl');
    const [first, ...rest] = readFileSync(file, 'utf8').split('\n');
    const { artifactRoot, ...created } = JSON.parse(first);
    await fs.writeFile(file, [JSON.stringify(created), ...rest].join('\n'));
    await h.sa.stop();
    const fresh = await h.restart();
    await fresh.sa.start();
    await assert.rejects(fresh.sa.setCommitTests(legacy.jobId, true), { code: 'ERR_INVALID_REQUEST' });
    await fresh.sa.stop();
  } finally { registry._reset(); }
});

test('setCommitTests off refuses a branch with a test commit, and a repo it cannot check', async () => {
  try {
    const h = await harness();
    const job = await create(h, { commitTests: true });
    const repo = job.repos[0];
    await fs.mkdir(path.join(repo.worktree, 'tests'), { recursive: true });
    await fs.writeFile(path.join(repo.worktree, 'tests', 'a.test.mjs'), 'x\n');
    gitIn(repo.worktree, 'add', 'tests/a.test.mjs');
    gitIn(repo.worktree, 'commit', '-q', '-m', 'add a test');
    const sha = gitIn(repo.worktree, 'rev-parse', 'HEAD');
    const lines = lineCount(h, job.jobId);
    await assert.rejects(h.sa.setCommitTests(job.jobId, false), (err) => {
      assert.equal(err.code, 'ERR_BRANCH_HAS_TESTS');
      assert.ok(err.message.includes(repo.id) && err.message.includes(sha.slice(0, 7)) && err.message.includes('tests/a.test.mjs'), err.message);
      return true;
    });
    assert.equal(lineCount(h, job.jobId), lines);
    assert.equal(h.store.get(job.jobId).commitTests, true);

    gitIn(repo.worktree, 'revert', '--no-edit', 'HEAD');
    await assert.rejects(h.sa.setCommitTests(job.jobId, false), { code: 'ERR_BRANCH_HAS_TESTS' }, 'a reverted test commit still counts');

    const other = await create(h, { title: 'Other', commitTests: true });
    await h.store.append(other.jobId, { type: 'job-settings-changed', commitTests: true });
    gitIn(other.repos[0].worktree, 'checkout', '-q', '--detach');
    gitIn(other.repos[0].worktree, 'branch', '-D', other.branch);
    await assert.rejects(h.sa.setCommitTests(other.jobId, false), { code: 'ERR_BRANCH_CHECK_FAILED' });
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('the first job needs the one-time unattended opt-in; given once it is saved and not asked again', async () => {
  try {
    const h = await harness({ configJson: { allowUnattendedWorkers: false } });
    const plain = await plainFolder(h);
    await assert.rejects(create(h, { primaryRepo: plain }), (err) => err.code === 'ERR_UNATTENDED_NOT_ALLOWED' && /the "auto" permission mode/.test(err.message) && /acknowledgeUnattended: true/.test(err.message));
    assert.equal(existsSync(path.join(plain, '.git')), false, 'refused before any repo preparation');
    await noJobDirs(h.jobsRoot);
    assert.equal(h.config.unattendedAllowed(), false);

    const job = await create(h, { acknowledgeUnattended: true });
    assert.equal(job.state, 'running');
    assert.equal(h.config.unattendedAllowed(), true);
    assert.equal(JSON.parse(readFileSync(h.configFile, 'utf8')).allowUnattendedWorkers, true);
    const again = await create(h, { title: 'Add more', idea: 'Add more.txt' });
    assert.equal(again.state, 'running');
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('a job at its spend cap goes stuck on the budget instead of launching; Retry after raising the cap launches', async () => {
  try {
    const h = await harness({ configJson: { defaults: { budget: { perJobUsd: 0 } } } });
    const job = await create(h);
    await h.sa.tick();
    const stuck = h.sa.getJob(job.jobId);
    assert.deepEqual([stuck.state, stuck.reason, stuck.detail.why, stuck.detail.phase], ['needs-you', 'stuck', 'budget', 'spec']);
    assert.match(stuck.detail.text, /the job has spent \$0\.00 of its \$0\.00 cap \(budget\.perJobUsd/);
    assert.equal(h.factory.calls.length, 0);
    assert.equal(jobDetail(stuck).needsYou.retryable, true);

    await fs.writeFile(h.configFile, JSON.stringify({ allowUnattendedWorkers: true, defaults: { budget: { perJobUsd: null } } }));
    await h.sa.retryJob(job.jobId, { needsYouSeq: stuck.needsYouSeq });
    await h.sa.tick();
    assert.equal(h.factory.calls.length, 1, 'the raised cap applies from the Retry, without a restart');
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('a hand-edited spend cap that is not a number makes the job stuck with its own reason instead of hanging', async () => {
  try {
    const h = await harness({ configJson: { defaults: { budget: { perJobUsd: 0 } } } });
    const job = await create(h);
    await h.sa.tick();
    const capped = h.sa.getJob(job.jobId);
    assert.equal(capped.detail.why, 'budget');

    await fs.writeFile(h.configFile, JSON.stringify({ allowUnattendedWorkers: true, defaults: { budget: { perJobUsd: '20' } } }));
    await h.sa.retryJob(job.jobId, { needsYouSeq: capped.needsYouSeq });
    await h.sa.tick();
    const stuck = h.sa.getJob(job.jobId);
    assert.deepEqual([stuck.state, stuck.reason, stuck.detail.why], ['needs-you', 'stuck', 'budget']);
    assert.ok(stuck.needsYouSeq > capped.needsYouSeq);
    assert.match(stuck.detail.text, /budget\.perJobUsd in the superagent config\.json is "20", not a non-negative number or null/);
    assert.equal(h.factory.calls.length, 0);

    await fs.writeFile(h.configFile, JSON.stringify({ allowUnattendedWorkers: true, defaults: { budget: { perJobUsd: 20 } } }));
    await h.sa.retryJob(job.jobId, { needsYouSeq: stuck.needsYouSeq });
    await h.sa.tick();
    assert.equal(h.factory.calls.length, 1);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('a live attempt is stopped once the job passes its spend cap, and the job goes stuck on the budget', async () => {
  try {
    const h = await harness();
    const job = await create(h);
    await h.sa.tick();
    assert.equal(registry.list().length, 1);
    await fs.writeFile(h.configFile, JSON.stringify({ allowUnattendedWorkers: true, defaults: { budget: { perJobUsd: 0 } } }));
    await h.config.load();
    await h.sa.tick();
    const stuck = h.sa.getJob(job.jobId);
    assert.deepEqual([stuck.state, stuck.reason, stuck.detail.why, stuck.detail.phase], ['needs-you', 'stuck', 'budget', 'spec']);
    assert.equal(stuck.attempts.at(-1).outcome, 'stopped');
    assert.equal(registry.list().length, 0);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('a hidden Claude default account blocks every launch with a stuck job', async () => {
  try {
    const seen = [];
    const h = await harness({ isHiddenTarget: (target) => { seen.push(target); return true; } });
    const job = await create(h);
    await h.sa.tick();
    const stuck = h.sa.getJob(job.jobId);
    assert.deepEqual([stuck.state, stuck.reason, stuck.detail.why], ['needs-you', 'stuck', 'account-hidden']);
    assert.match(stuck.detail.text, /hidden in Settings > Server > Accounts/);
    assert.deepEqual(seen[0], { provider: 'claude', subscription: 'default' });
    assert.equal(h.factory.calls.length, 0);
    await h.sa.stop();
  } finally { registry._reset(); }
});
