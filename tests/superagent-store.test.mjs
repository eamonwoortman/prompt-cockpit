import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSuperagentStore, deriveJob } from '../src/superagent/store.js';
import { tempDir, jobCreated, provisionedEvents, taskCreated, ev } from './superagent-helpers.mjs';
import { MILESTONE_2_PIPELINE, defaultConfig } from '../src/superagent/config.js';
import { artifactPaths } from '../src/superagent/results.js';

const quiet = () => {};
const stamp = (events) => events.map((e, i) => ({ seq: i + 1, at: 1000 + i, ...e }));

test('a torn final line is ignored and the next append starts on a fresh line', async () => {
  const rootDir = await tempDir('sa-store-');
  const a = createSuperagentStore({ rootDir, now: () => 1000, logImpl: quiet });
  await a.append('j1', jobCreated());
  await a.append('j1', { type: 'needs-you', reason: 'stuck', detail: {} });
  const file = path.join(rootDir, 'j1', 'events.jsonl');
  await fs.appendFile(file, '{"seq":3,"type":"job-acc');
  const logs = [];
  const b = createSuperagentStore({ rootDir, now: () => 2000, logImpl: (m) => logs.push(m) });
  assert.equal((await b.load('j1')).state, 'needs-you');
  const ev = await b.append('j1', { type: 'job-stopped' });
  assert.equal(ev.seq, 3);
  const lines = (await fs.readFile(file, 'utf8')).split('\n').filter(Boolean);
  assert.equal(lines.length, 3);
  for (const line of lines) JSON.parse(line);
  assert.equal((await createSuperagentStore({ rootDir, logImpl: quiet }).load('j1')).state, 'stopped');
  assert.deepEqual(logs, [`superagent: dropped a torn final line in ${file}`]);
});

test('append assigns increasing seq and at, and load returns the same events', async () => {
  const rootDir = await tempDir('sa-store-');
  let t = 5000;
  const store = createSuperagentStore({ rootDir, now: () => t++, logImpl: quiet });
  const evs = [];
  for (const e of provisionedEvents()) evs.push(await store.append('j1', e));
  assert.deepEqual(evs.map((e) => e.seq), [1, 2, 3]);
  assert.deepEqual(evs.map((e) => e.at), [5000, 5001, 5002]);
  assert.equal(evs[2].type, 'job-provisioned');
  const job = await createSuperagentStore({ rootDir, logImpl: quiet }).load('j1');
  assert.equal(job.lastSeq, 3);
  assert.equal(job.createdAt, 5000);
  assert.equal(job.state, 'running');
  assert.deepEqual(job, deriveJob(evs));
});

test('a corrupt middle line is refused and left on disk', async () => {
  const rootDir = await tempDir('sa-store-');
  const store = createSuperagentStore({ rootDir, now: () => 1000, logImpl: quiet });
  for (const e of provisionedEvents()) await store.append('j1', e);
  await store.flush();
  const file = path.join(rootDir, 'j1', 'events.jsonl');
  const lines = (await fs.readFile(file, 'utf8')).split('\n');
  lines[1] = 'nope';
  await fs.writeFile(file, lines.join('\n'));
  const before = await fs.readFile(file);
  const fresh = createSuperagentStore({ rootDir, logImpl: quiet });
  await assert.rejects(fresh.load('j1'), { code: 'ERR_EVENTS_CORRUPT', line: 2 });
  await assert.rejects(fresh.append('j1', { type: 'job-stopped' }), { code: 'ERR_EVENTS_CORRUPT', line: 2 });
  await fresh.flush();
  assert.deepEqual(await fs.readFile(file), before);
  assert.equal(fresh.get('j1'), null);
});

test('deriveJob tracks provisioning, attempts, outcomes and phase advance', () => {
  const events = [jobCreated()];
  assert.equal(deriveJob(stamp(events)).state, 'provisioning');
  const [, worktree, provisioned] = provisionedEvents();
  events.push(worktree);
  let job = deriveJob(stamp(events));
  assert.equal(job.state, 'provisioning');
  assert.equal(job.repos[0].worktree, worktree.worktree);
  assert.equal(job.repos[0].baseSha, 'base');
  events.push(provisioned);
  assert.equal(deriveJob(stamp(events)).state, 'running');
  const started = { type: 'attempt-started', phase: 'spec', task: null, role: 'spec-writer', model: 'claude-opus-5-5', dir: '/d' };
  events.push(
    { ...started, attemptId: 'a1', n: 1, recovery: false, previousAttemptId: null },
    { type: 'attempt-session', attemptId: 'a1', sessionId: 's1' },
    { type: 'attempt-ended', attemptId: 'a1', outcome: 'failed', reason: 'no-result' },
    { ...started, attemptId: 'a2', n: 2, recovery: true, previousAttemptId: 'a1' },
    { type: 'attempt-ended', attemptId: 'a2', outcome: 'done', summary: 'wrote the spec' },
  );
  job = deriveJob(stamp(events));
  assert.equal(job.attempts.length, 2);
  assert.equal(job.attempts[0].sessionId, 's1');
  assert.equal(job.attempts[0].reason, 'no-result');
  assert.equal(job.attempts[1].recovery, true);
  assert.equal(job.attempts[1].previousAttemptId, 'a1');
  assert.equal(job.attempts[1].summary, 'wrote the spec');
  assert.equal(job.phaseIndex, 1);
  assert.equal(job.phaseId, 'accept');
  assert.equal(job.state, 'running');
  events.push({ type: 'needs-you', reason: 'ready-to-try', detail: { text: 'try it' } });
  job = deriveJob(stamp(events));
  assert.equal(job.state, 'needs-you');
  assert.equal(job.reason, 'ready-to-try');
  assert.deepEqual(job.detail, { text: 'try it' });
  events.push({ type: 'job-accepted' });
  job = deriveJob(stamp(events));
  assert.equal(job.state, 'done');
  assert.equal(job.lastSeq, events.length);
  assert.throws(() => deriveJob(stamp([{ type: 'job-provisioned' }])));
});

test('state.json mirrors deriveJob and a stale state.json is ignored on load', async () => {
  const rootDir = await tempDir('sa-store-');
  const store = createSuperagentStore({ rootDir, now: () => 1000, logImpl: quiet });
  const events = [];
  for (const e of provisionedEvents()) events.push(await store.append('j1', e));
  await store.flush();
  const stateFile = path.join(rootDir, 'j1', 'state.json');
  assert.deepEqual(JSON.parse(await fs.readFile(stateFile, 'utf8')), deriveJob(events));
  assert.deepEqual(store.get('j1'), deriveJob(events));
  await fs.writeFile(stateFile, JSON.stringify({ state: 'done' }));
  assert.equal((await createSuperagentStore({ rootDir, logImpl: quiet }).load('j1')).state, 'running');
});

test('concurrent appends to one job land in call order with unique seq', async () => {
  const rootDir = await tempDir('sa-store-');
  const store = createSuperagentStore({ rootDir, now: () => 1000, logImpl: quiet });
  await store.append('j1', jobCreated());
  const results = await Promise.all(Array.from({ length: 10 }, (_, i) =>
    store.append('j1', { type: 'needs-you', reason: 'question', detail: { i } })));
  assert.deepEqual(results.map((e) => e.seq), [2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  const lines = (await fs.readFile(path.join(rootDir, 'j1', 'events.jsonl'), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.deepEqual(lines.slice(1).map((e) => [e.seq, e.detail.i]), Array.from({ length: 10 }, (_, i) => [i + 2, i]));
  await store.flush();
});

test('job ids must be safe path segments and listJobIds returns only those directories', async () => {
  const rootDir = await tempDir('sa-store-');
  const store = createSuperagentStore({ rootDir, now: () => 1000, logImpl: quiet });
  assert.deepEqual(await store.listJobIds(), []);
  await store.append('j1', jobCreated());
  await store.append('j2', jobCreated({ jobId: 'j2' }));
  await fs.writeFile(path.join(rootDir, 'stray.txt'), '');
  assert.deepEqual(await store.listJobIds(), ['j1', 'j2']);
  assert.throws(() => store.jobDir('../escape'));
  await assert.rejects(store.append('..', jobCreated()));
  await assert.rejects(store.append('j1', { type: 'not-a-type' }));
  await store.flush();
});

test('a short write rejects the append, keeps get() on the last good state and the next append repairs the tail', async () => {
  const rootDir = await tempDir('sa-store-');
  let shortNext = false;
  const openImpl = async (file, flags) => {
    const fh = await fs.open(file, flags);
    if (flags !== 'a' || !shortNext) return fh;
    shortNext = false;
    return {
      write: (buf) => fh.write(buf, 0, Math.floor(buf.length / 2)),
      datasync: () => fh.datasync(),
      close: () => fh.close(),
    };
  };
  const logs = [];
  const store = createSuperagentStore({ rootDir, now: () => 1000, logImpl: (m) => logs.push(m), openImpl });
  for (const e of provisionedEvents()) await store.append('j1', e);
  shortNext = true;
  await assert.rejects(store.append('j1', { type: 'needs-you', reason: 'stuck', detail: {} }), /short write/);
  const kept = store.get('j1');
  assert.notEqual(kept, null);
  assert.equal(kept.state, 'running');
  assert.equal(kept.lastSeq, 3);
  const ev = await store.append('j1', { type: 'job-stopped' });
  assert.equal(ev.seq, 4);
  await store.flush();
  const file = path.join(rootDir, 'j1', 'events.jsonl');
  const lines = (await fs.readFile(file, 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((e) => e.seq), [1, 2, 3, 4]);
  assert.deepEqual(logs, [`superagent: dropped a torn final line in ${file}`]);
  assert.equal(store.get('j1').state, 'stopped');
  assert.equal((await createSuperagentStore({ rootDir, logImpl: quiet }).load('j1')).state, 'stopped');
});

test('an append rejected inside the chain does not disturb the next append', async () => {
  const rootDir = await tempDir('sa-store-');
  const store = createSuperagentStore({ rootDir, now: () => 1000, logImpl: quiet });
  await store.append('j1', jobCreated());
  const [rejected, next] = await Promise.allSettled([
    store.append('j1', jobCreated()),
    store.append('j1', { type: 'job-provisioned' }),
  ]);
  assert.equal(rejected.status, 'rejected');
  assert.equal(next.status, 'fulfilled');
  assert.equal(next.value.seq, 2);
  assert.equal(store.get('j1').state, 'running');
  await store.flush();
  const lines = (await fs.readFile(path.join(rootDir, 'j1', 'events.jsonl'), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((e) => [e.seq, e.type]), [[1, 'job-created'], [2, 'job-provisioned']]);
});

const m2 = (...more) => stamp([jobCreated({ pipeline: MILESTONE_2_PIPELINE }), { type: 'job-provisioned' }, ...more]);
const started = (attemptId, phase, over = {}) => ({ type: 'attempt-started', attemptId, phase, task: null, role: 'r', model: 'm', n: 1, ...over });
const ended = (attemptId, outcome = 'done', over = {}) => ({ type: 'attempt-ended', attemptId, outcome, ...over });

test('a legacy job-created with mode manual still derives', () => {
  const job = deriveJob(stamp([jobCreated({ mode: 'manual' }), { type: 'job-provisioned' }]));
  assert.equal(job.mode, 'manual');
});

test('a Plan 2 attempt without purpose derives as purpose author, round null', () => {
  const job = deriveJob(m2(started('a1', 'spec'), ended('a1')));
  const a = job.attempts[0];
  assert.deepEqual([a.purpose, a.round, a.final, a.verdict, a.findings, a.commits, a.verified], ['author', null, false, null, null, [], null]);
});

test('attempt-started purpose and round are kept; attempt-ended verdict, findings, commits and verified are kept', () => {
  const job = deriveJob(m2(
    started('a1', 'spec-review', { purpose: 'review', round: 2, final: true }),
    ended('a1', 'done', { verdict: 'fail', findings: [{ id: 'f1' }], commits: ['abc'], verified: true }),
  ));
  const a = job.attempts[0];
  assert.deepEqual([a.purpose, a.round, a.final], ['review', 2, true]);
  assert.deepEqual([a.verdict, a.findings, a.commits, a.verified], ['fail', [{ id: 'f1' }], ['abc'], true]);
});

test('tasks-loaded sets tasks; a second tasks-loaded is ignored', () => {
  assert.equal(deriveJob(m2()).tasks, null);
  const job = deriveJob(m2(ev.tasksLoaded([taskCreated('t1')]), ev.tasksLoaded([taskCreated('t2'), taskCreated('t3')])));
  assert.deepEqual(job.tasks.map((t) => t.id), ['t1']);
});

// plan phases done through implement -> current phase is test (index 5)
const toTest = [ev.tasksLoaded([taskCreated('t1')]), ...[0, 1, 2, 3, 4].map((i) => ev.phaseCompleted(MILESTONE_2_PIPELINE[i].phase, 1))];

test('test-routed appends the fix task and rewinds to implement in one event; a second for the same attemptId is ignored; outside test it is ignored', () => {
  const fix = taskCreated('fix1', { origin: 'test', fromAttemptId: 'tt1' });
  let job = deriveJob(m2(ev.tasksLoaded([taskCreated('t1')]), ev.testRouted('tt1', fix)));
  assert.equal(job.tasks.length, 1, 'ignored while the current phase is spec');
  assert.equal(job.phaseId, 'spec');
  job = deriveJob(m2(...toTest, ev.testRouted('tt1', fix)));
  assert.deepEqual(job.tasks.map((t) => t.id), ['t1', 'fix1']);
  assert.equal(job.phaseId, 'implement');
  assert.equal(job.visits.implement, 2);
  job = deriveJob(m2(...toTest, ev.testRouted('tt1', fix), ev.testRouted('tt1', taskCreated('fix2', { origin: 'test', fromAttemptId: 'tt1' }))));
  assert.equal(job.tasks.length, 2);
  assert.equal(job.visits.implement, 2);
});

test('a Plan-2-style log (no purpose/final) derives visits of 1 for every reached phase', () => {
  const job = deriveJob(m2(started('a1', 'spec'), ended('a1')));
  assert.deepEqual(job.visits, { spec: 1, 'spec-review': 1 });
  assert.deepEqual(job.completions, []);
});

test('phase-completed advances only when it names the current phase and the current visit', () => {
  let job = deriveJob(m2(ev.phaseCompleted('plan', 1)));
  assert.equal(job.phaseId, 'spec');
  job = deriveJob(m2(ev.phaseCompleted('spec', 2)));
  assert.equal(job.phaseId, 'spec');
  job = deriveJob(m2({ ...ev.phaseCompleted('spec', 1, ['x']), verification: { ok: true } }));
  assert.equal(job.phaseId, 'spec-review');
  assert.deepEqual(job.completions, [{ phase: 'spec', visit: 1, unresolved: ['x'], verification: { ok: true } }]);
});

test('two test-failure cycles: a replayed phase-completed for a stale visit is ignored, the current visit advances', () => {
  const fix = taskCreated('fix1', { origin: 'test', fromAttemptId: 'tt1' });
  const base = [...toTest, ev.testRouted('tt1', fix)];
  let job = deriveJob(m2(...base, ev.phaseCompleted('implement', 1)));
  assert.equal(job.phaseId, 'implement');
  assert.equal(job.completions.length, 5);
  job = deriveJob(m2(...base, ev.phaseCompleted('implement', 2)));
  assert.equal(job.phaseId, 'test');
  assert.deepEqual(job.completions.at(-1), { phase: 'implement', visit: 2, unresolved: [], verification: null });
});

test('a done review or per-task attempt does not advance phaseIndex, a done author attempt does', () => {
  let job = deriveJob(m2(started('a1', 'spec'), ended('a1')));
  assert.equal(job.phaseId, 'spec-review');
  job = deriveJob(m2(ev.phaseCompleted('spec', 1), started('a2', 'spec-review', { purpose: 'review', round: 1 }), ended('a2')));
  assert.equal(job.phaseId, 'spec-review');
  const toImplement = [0, 1, 2, 3].map((i) => ev.phaseCompleted(MILESTONE_2_PIPELINE[i].phase, 1));
  job = deriveJob(m2(...toImplement, started('a3', 'implement', { task: 't1' }), ended('a3')));
  assert.equal(job.phaseId, 'implement');
});

test('store.append accepts the new event types and persists them across load', async () => {
  const rootDir = await tempDir('sa-store-');
  const store = createSuperagentStore({ rootDir, logImpl: quiet });
  for (const e of provisionedEvents({ pipeline: MILESTONE_2_PIPELINE })) await store.append('j1', e);
  await store.append('j1', ev.tasksLoaded([taskCreated('t1')]));
  await store.append('j1', ev.phaseCompleted('spec', 1));
  const job = await createSuperagentStore({ rootDir, logImpl: quiet }).load('j1');
  assert.equal(job.tasks.length, 1);
  assert.equal(job.phaseId, 'spec-review');
});

test('deriveJob keeps the router snapshot and defaults it for older logs', () => {
  const router = { allowlist: ['m'], maxInputTokens: 10, maxOutputTokens: 5 };
  assert.deepEqual(deriveJob(stamp([jobCreated({ router })])).router, router);
  assert.deepEqual(deriveJob(stamp([jobCreated()])).router, { allowlist: ['claude-haiku-5-5'], maxInputTokens: 6000, maxOutputTokens: 300 });
});

test('router-decided is derived once per failed attempt', () => {
  const decided = (action, over = {}) => ({
    type: 'router-decided', forAttemptId: 'a1', action, note: `${action} note`, ok: true, error: null,
    model: 'claude-haiku-5-5', request: { estimatedTokens: 900, truncated: [] }, usage: { inputTokens: 800 }, latencyMs: 12, ...over,
  });
  assert.deepEqual(deriveJob(m2()).routerDecisions, []);
  const job = deriveJob(m2(started('a1', 'spec'), ended('a1', 'failed', { reason: 'no-result' }), decided('retry'), decided('escalate')));
  assert.equal(job.routerDecisions.length, 1);
  assert.deepEqual(job.routerDecisions[0], {
    forAttemptId: 'a1', action: 'retry', note: 'retry note', ok: true, error: null, model: 'claude-haiku-5-5',
    request: { estimatedTokens: 900, truncated: [] }, usage: { inputTokens: 800 }, latencyMs: 12, at: 1004,
  });
  const failed = deriveJob(m2(decided('escalate', { forAttemptId: 'a2', ok: false, error: 'timeout: no answer', note: null, usage: null })));
  assert.deepEqual([failed.routerDecisions[0].ok, failed.routerDecisions[0].error], [false, 'timeout: no answer']);
});

test('attempt-started handoff is kept', () => {
  const job = deriveJob(m2(started('a1', 'spec', { handoff: '/x/handoff.md' }), started('a2', 'spec')));
  assert.equal(job.attempts[0].handoff, '/x/handoff.md');
  assert.equal(job.attempts[1].handoff, null);
});

test('store.append accepts router-decided', async () => {
  const rootDir = await tempDir('sa-store-');
  const store = createSuperagentStore({ rootDir, logImpl: quiet });
  for (const e of provisionedEvents()) await store.append('j1', e);
  await store.append('j1', { type: 'router-decided', forAttemptId: 'a1', action: 'retry', note: 'go', ok: true, error: null, model: 'm', request: { estimatedTokens: 1, truncated: [] }, usage: null, latencyMs: 1 });
  await store.flush();
  assert.equal((await createSuperagentStore({ rootDir, logImpl: quiet }).load('j1')).routerDecisions[0].action, 'retry');
});

const asked = [{ type: 'needs-you', reason: 'question', detail: { attemptId: 'a1', question: 'Q?' } }];

test('question-answered returns the job to running and survives replay', async () => {
  const events = stamp([jobCreated(), { type: 'job-provisioned' }, ...asked, { type: 'question-answered', forAttemptId: 'a1', answer: 'yes' }]);
  const job = deriveJob(events);
  assert.equal(job.state, 'running');
  assert.equal(job.reason, null);
  assert.deepEqual(job.answers, [{ forAttemptId: 'a1', answer: 'yes', question: 'Q?', at: events[events.length - 1].at }]);
  const blocker = deriveJob(stamp([jobCreated(), { type: 'job-provisioned' }, { type: 'needs-you', reason: 'question', detail: { kind: 'blocker', text: 'B?', attemptId: 'v1' } }, { type: 'question-answered', forAttemptId: 'v1', answer: 'no' }]));
  assert.equal(blocker.answers[0].question, 'B?', 'a verifier-confirmed blocker keeps its detail text');
  const bare = deriveJob(stamp([jobCreated(), { type: 'job-provisioned' }, { type: 'needs-you', reason: 'question', detail: { attemptId: 'a1' } }, { type: 'question-answered', forAttemptId: 'a1', answer: 'no' }]));
  assert.equal(bare.answers[0].question, null);
  const rootDir = await tempDir('sa-store-');
  const store = createSuperagentStore({ rootDir, logImpl: quiet });
  const written = [];
  for (const { seq, at, ...e } of events) written.push(await store.append('j1', e));
  const fresh = await createSuperagentStore({ rootDir, logImpl: quiet }).load('j1');
  assert.deepEqual(fresh, deriveJob(written));
  assert.equal(fresh.state, 'running');
  assert.deepEqual(fresh.answers.map((x) => x.answer), ['yes']);
});

test('question-answered is ignored unless it answers the open question', () => {
  const base = [jobCreated(), { type: 'job-provisioned' }];
  const wrongId = deriveJob(stamp([...base, ...asked, { type: 'question-answered', forAttemptId: 'zz', answer: 'x' }]));
  assert.equal(wrongId.state, 'needs-you');
  assert.deepEqual(wrongId.answers, []);
  const running = deriveJob(stamp([...base, { type: 'question-answered', forAttemptId: 'a1', answer: 'x' }]));
  assert.equal(running.state, 'running');
  assert.deepEqual(running.answers, []);
  const stuck = deriveJob(stamp([...base, { type: 'needs-you', reason: 'stuck', detail: { attemptId: 'a1' } }, { type: 'question-answered', forAttemptId: 'a1', answer: 'x' }]));
  assert.equal(stuck.state, 'needs-you');
  assert.equal(stuck.reason, 'stuck');
  assert.deepEqual(stuck.answers, []);
  const twice = deriveJob(stamp([...base, ...asked, { type: 'question-answered', forAttemptId: 'a1', answer: 'one' }, { type: 'question-answered', forAttemptId: 'a1', answer: 'two' }]));
  assert.equal(twice.answers.length, 1);
  assert.equal(twice.answers[0].answer, 'one');
});

test('attempt-ended carries brainstorm fields and tokens', () => {
  const qs = [{ id: 'Q1', text: 't' }];
  const job = deriveJob(stamp([jobCreated(), { type: 'job-provisioned' }, started('a1', 'brainstorm'), ended('a1', 'done', { questions: qs, answers: null, escalated: null, tokens: 1234 }), started('a2', 'brainstorm'), ended('a2')]));
  const [a1, a2] = job.attempts;
  assert.deepEqual([a1.questions, a1.answers, a1.escalated, a1.tokens], [qs, null, null, 1234]);
  assert.deepEqual([a2.questions, a2.answers, a2.escalated, a2.tokens], [null, null, null, null]);
});

test('attempt-ended keeps outputs', () => {
  const outputs = { 'docs/spec.md': 'ab'.repeat(32) };
  const job = deriveJob(m2(started('a1', 'spec'), ended('a1', 'done', { outputs }), started('a2', 'spec'), ended('a2')));
  const [a1, a2] = job.attempts;
  assert.deepEqual(a1.outputs, outputs);
  assert.deepEqual(a2.outputs, {});
});

test('a brainstorm phase advances only on an ask with no questions', () => {
  const pipeline = defaultConfig().pipeline;
  const run = (...more) => deriveJob(stamp([jobCreated({ pipeline }), { type: 'job-provisioned' }, ...more]));
  const ask = (id, over) => [started(id, 'brainstorm', { role: 'brainstormer', purpose: 'ask' }), ended(id, 'done', over)];
  assert.equal(run(...ask('a1', { questions: [{ id: 'Q1', text: 't' }] })).phaseIndex, 0);
  assert.equal(run(started('a1', 'brainstorm', { purpose: 'answer' }), ended('a1')).phaseIndex, 0);
  const done = run(...ask('a1', { questions: [] }));
  assert.equal(done.phaseIndex, 1);
  assert.equal(done.phaseId, 'spec');
});

test('needsYouSeq tracks the needs-you that set the state', () => {
  const upTo = (n, filler) => Array.from({ length: n }, () => filler);
  const asked7 = [jobCreated(), { type: 'job-provisioned' }, ...upTo(4, { type: 'precompact', attemptId: 'none' }), ...asked];
  const events = stamp(asked7);
  assert.equal(events.at(-1).seq, 7);
  assert.equal(deriveJob(stamp([jobCreated(), { type: 'job-provisioned' }])).needsYouSeq, null);
  assert.equal(deriveJob(events).needsYouSeq, 7);
  const answered = [...asked7, { type: 'question-answered', forAttemptId: 'a1', answer: 'yes' }];
  assert.equal(deriveJob(stamp(answered)).needsYouSeq, null);
  const again = [...answered, ...upTo(3, { type: 'precompact', attemptId: 'none' }), { type: 'needs-you', reason: 'ready-to-try', detail: null }];
  assert.equal(stamp(again).at(-1).seq, 12);
  assert.equal(deriveJob(stamp(again)).needsYouSeq, 12);
  assert.equal(deriveJob(stamp([...again, { type: 'job-stopped' }])).needsYouSeq, null);
});

const withoutTestFlag = (pipeline) => pipeline.map(({ test: _flag, ...phase }) => ({ ...phase }));

test('a legacy job derives the old artifacts and test flag', () => {
  const legacy = (...more) => deriveJob(stamp([jobCreated({ pipeline: withoutTestFlag(MILESTONE_2_PIPELINE) }), { type: 'job-provisioned' }, ...more]));
  const job = legacy();
  assert.equal(job.workflow, null);
  assert.deepEqual(job.prompts, {});
  assert.deepEqual(job.artifacts, {
    brief: 'docs/superpowers/jobs/add-hello/brief.md',
    spec: 'docs/superpowers/specs/2026-11-04-add-hello-design.md',
    plan: 'docs/superpowers/plans/2026-11-04-add-hello.md',
    tasks: 'docs/superpowers/jobs/add-hello/tasks.json',
    testReport: 'docs/superpowers/jobs/add-hello/test-report.md',
  });
  assert.deepEqual(artifactPaths(job), job.artifacts);
  assert.deepEqual(job.pipeline.filter((p) => p.test === true).map((p) => p.phase), ['test']);
  assert.deepEqual(job.repos.map(({ inPlace, toplevel, admittedHead, pendingChanges }) => ({ inPlace, toplevel, admittedHead, pendingChanges })), [{ inPlace: false, toplevel: null, admittedHead: null, pendingChanges: null }]);

  const toLegacyTest = [ev.tasksLoaded([taskCreated('t1')]), ...['spec', 'spec-review', 'plan', 'plan-review', 'implement'].map((phase) => ev.phaseCompleted(phase, 1))];
  assert.equal(legacy(...toLegacyTest).phaseId, 'test');
  const routed = legacy(...toLegacyTest, ev.testRouted('tt1', taskCreated('fix1', { origin: 'test', fromAttemptId: 'tt1' })));
  assert.deepEqual([routed.phaseIndex, routed.phaseId, routed.visits.implement], [4, 'implement', 2]);
});

test('a workflow job keeps its recorded artifacts and phases', () => {
  const pipeline = [
    { phase: 'diagnose', kind: 'author', role: 'investigator', inputs: ['idea'], outputs: ['diagnosis', 'tasks'] },
    { phase: 'fix', kind: 'per-task', role: 'fixer', inputs: ['tasks'] },
    { phase: 'verify', kind: 'author', role: 'verifier-tester', inputs: ['diagnosis', 'tasks'], outputs: ['testReport'], test: true },
    { phase: 'test', kind: 'author', role: 'tester', inputs: ['testReport'], outputs: ['testReport'] },
    { phase: 'accept', kind: 'human', inputs: ['testReport'] },
  ];
  const workflow = { id: 'troubleshoot', name: 'Troubleshooting', source: 'built-in', file: '/cockpit/workflows/troubleshoot.json' };
  const artifacts = { diagnosis: 'd.md', tasks: 't.json', testReport: 'r.md' };
  const prompts = { investigator: '/cockpit/workflows/investigator.md', fixer: null };
  const pendingChanges = { paths: ['notes.txt'], total: 1 };
  const repos = [{ id: 'primary', origin: '/repo', inPlace: true, toplevel: '/repo', admittedHead: 'abc123', pendingChanges }];
  const created = jobCreated({ pipeline, workflow, artifacts, prompts, repos });
  const wf = (...more) => deriveJob(stamp([created, { type: 'job-provisioned' }, ...more]));
  const job = wf();
  assert.deepEqual(job.workflow, workflow);
  assert.deepEqual(job.prompts, prompts);
  assert.deepEqual(artifactPaths(job), artifacts);
  assert.deepEqual(job.pipeline, pipeline, 'a workflow job is not normalised: the phase named test gains no flag');
  assert.deepEqual(job.repos.map(({ inPlace, toplevel, admittedHead, pendingChanges }) => ({ inPlace, toplevel, admittedHead, pendingChanges })), [{ inPlace: true, toplevel: '/repo', admittedHead: 'abc123', pendingChanges }]);
  job.repos[0].pendingChanges.paths.push('changed.txt');
  assert.deepEqual(created.repos[0].pendingChanges.paths, ['notes.txt'], 'the derived job does not alias pendingChanges');
  job.artifacts.diagnosis = 'changed.md';
  job.workflow.id = 'changed';
  assert.deepEqual([created.artifacts.diagnosis, created.workflow.id], ['d.md', 'troubleshoot'], 'the derived job does not alias job-created');

  const toVerify = [ev.phaseCompleted('diagnose', 1), ev.tasksLoaded([taskCreated('t1')]), ev.phaseCompleted('fix', 1)];
  assert.equal(wf(...toVerify).phaseId, 'verify');
  const fix = taskCreated('fix1', { origin: 'test', fromAttemptId: 'v1' });
  const routed = wf(...toVerify, ev.testRouted('v1', fix));
  assert.deepEqual([routed.phaseIndex, routed.phaseId, routed.visits.fix], [1, 'fix', 2]);
  assert.deepEqual(routed.tasks.map((t) => t.id), ['t1', 'fix1']);
  const atTest = wf(...toVerify, ev.phaseCompleted('verify', 1));
  assert.equal(atTest.phaseId, 'test');
  assert.equal(wf(...toVerify, ev.phaseCompleted('verify', 1), ev.testRouted('v2', fix)).phaseId, 'test', 'the unflagged phase named test does not route');
});

test('folder-restored only resumes a folder-changed job', () => {
  const base = [jobCreated(), { type: 'job-provisioned' }];
  const pause = { type: 'needs-you', reason: 'folder-changed', detail: { why: 'folder-changed', text: 'this folder is on main; switch it back to superagent/add-hello to continue' } };
  const restored = deriveJob(stamp([...base, pause, { type: 'folder-restored' }]));
  assert.deepEqual([restored.state, restored.reason, restored.detail, restored.needsYouSeq], ['running', null, null, null]);

  const others = [
    { type: 'needs-you', reason: 'stuck', detail: { why: 'attempt-cap' } },
    { type: 'needs-you', reason: 'question', detail: { attemptId: 'a1', question: 'Q?' } },
    { type: 'needs-you', reason: 'ready-to-try', detail: null },
  ];
  for (const other of others) {
    const job = deriveJob(stamp([...base, other, { type: 'folder-restored' }]));
    assert.deepEqual([job.state, job.reason, job.needsYouSeq], ['needs-you', other.reason, 3], other.reason);
  }
  for (const finished of [{ type: 'job-stopped' }, { type: 'job-failed', error: 'x' }, { type: 'job-accepted' }]) {
    const job = deriveJob(stamp([...base, pause, finished, { type: 'folder-restored' }]));
    assert.notEqual(job.state, 'running', finished.type);
  }
  assert.equal(deriveJob(stamp([jobCreated(), { type: 'folder-restored' }])).state, 'provisioning');

  const again = deriveJob(stamp([...base, pause, { type: 'folder-restored' }, pause]));
  assert.deepEqual([again.state, again.reason, again.needsYouSeq], ['needs-you', 'folder-changed', 5]);
});

test('store.append accepts folder-restored', async () => {
  const store = createSuperagentStore({ rootDir: await tempDir('sa-store-restored-'), logImpl: quiet });
  for (const e of [jobCreated(), { type: 'job-provisioned' }, { type: 'needs-you', reason: 'folder-changed', detail: { why: 'folder-changed', text: 't' } }]) await store.append('j1', e);
  await store.append('j1', { type: 'folder-restored' });
  assert.equal(store.get('j1').state, 'running');
  assert.equal((await store.load('j1')).state, 'running');
});

test('job-renamed changes the title only; slug and branch keep the created title', async () => {
  const store = createSuperagentStore({ rootDir: await tempDir('sa-store-renamed-'), logImpl: quiet });
  for (const e of [jobCreated(), { type: 'job-provisioned' }]) await store.append('j1', e);
  const before = store.get('j1');
  await store.append('j1', { type: 'job-renamed', title: 'A better name' });
  const after = (await store.load('j1'));
  assert.equal(after.title, 'A better name');
  assert.deepEqual([after.slug, after.branch, after.state], [before.slug, before.branch, 'running']);
  assert.equal(deriveJob(stamp([jobCreated(), { type: 'job-renamed', title: '' }])).title, jobCreated().title);
});

test('branch-renamed sets finalBranch and leaves branch and state unchanged', async () => {
  const store = createSuperagentStore({ rootDir: await tempDir('sa-store-branch-renamed-'), logImpl: quiet });
  for (const e of [jobCreated(), { type: 'job-provisioned' }, { type: 'needs-you', reason: 'ready-to-try', detail: null }]) await store.append('j1', e);
  const before = store.get('j1');
  assert.equal(before.finalBranch, null);
  await store.append('j1', { type: 'branch-renamed', from: before.branch, to: 'bugfix/1-x' });
  const after = await store.load('j1');
  assert.equal(after.finalBranch, 'bugfix/1-x');
  assert.deepEqual([after.branch, after.state, after.reason, after.needsYouSeq], [before.branch, 'needs-you', 'ready-to-try', before.needsYouSeq]);
});

test('deriveJob resolves ledger artifact paths', () => {
  const root = '.superpowers/superagent/j1/artifacts';
  const withWorkflow = deriveJob(stamp([jobCreated({ artifactRoot: 'ledger', workflow: { id: 'troubleshooting' }, artifacts: { diagnosis: 'diagnosis.md', tasks: 'tasks.json' } })]));
  assert.equal(withWorkflow.artifacts.diagnosis, `${root}/diagnosis.md`);
  assert.equal(withWorkflow.artifacts.tasks, `${root}/tasks.json`);
  assert.equal(withWorkflow.artifactRoot, 'ledger');
  const legacyLedger = deriveJob(stamp([jobCreated({ artifactRoot: 'ledger' })]));
  assert.equal(legacyLedger.artifacts.brief, `${root}/brief.md`);
  assert.equal(legacyLedger.artifacts.testReport, `${root}/test-report.md`);
  const plain = deriveJob(stamp([jobCreated()]));
  assert.equal(plain.artifactRoot, null);
  assert.equal(plain.artifacts.brief, 'docs/superpowers/jobs/add-hello/brief.md');
});

test('deriveJob reads branchTemplate from job-created, null when absent', () => {
  const withT = deriveJob(stamp([jobCreated({ branchTemplate: 'feature/{description}' })]));
  const without = deriveJob(stamp([jobCreated()]));
  assert.equal(withT.branchTemplate, 'feature/{description}');
  assert.equal(without.branchTemplate, null);
});

const featureWorkflow = JSON.parse(await fs.readFile(new URL('../workflows/feature.json', import.meta.url), 'utf8'));
const featureLog = (...more) => stamp([...provisionedEvents({ pipeline: featureWorkflow.phases, workflow: { id: 'feature' }, artifacts: featureWorkflow.artifacts, artifactRoot: 'ledger' }), ...more]);
const readyToTry = [{ type: 'needs-you', reason: 'ready-to-try', detail: { phase: 'accept' } }];
const readySeq = featureLog(...readyToTry).length;
const given = (over = {}) => ({ type: 'feedback-given', round: 1, forNeedsYouSeq: readySeq, text: 'fix it', triageModel: { model: 'm', effort: null, maxTurns: 20 }, baseline: { 'a.md': 'h' }, pendingChanges: {}, ...over });
const routed = (route, over = {}) => ({ type: 'feedback-routed', round: 1, attemptId: 'tri1', route, ...over });
const feedbackFix = taskCreated('fb1');

test('old event logs derive unchanged: feature job through plan, a retried review and ready-to-try', () => {
  const log = stamp([
    ...provisionedEvents({ pipeline: featureWorkflow.phases, workflow: { id: 'feature' }, artifacts: featureWorkflow.artifacts, artifactRoot: 'ledger', models: { planner: { model: 'm' } }, limits: { maxAttempts: 3 }, router: { allowlist: ['r'], maxInputTokens: 10, maxOutputTokens: 5 } }),
    started('b1', 'brainstorm', { role: 'brainstormer' }), ended('b1'), ev.phaseCompleted('brainstorm', 1),
    started('s1', 'spec', { role: 'spec-writer' }), ended('s1'), ev.phaseCompleted('spec', 1),
    ev.phaseCompleted('spec-review', 1),
    started('p1', 'plan', { role: 'planner', model: 'claude-opus-5-5', dir: '/d' }),
    { type: 'attempt-session', attemptId: 'p1', sessionId: 's1' },
    ended('p1', 'done', { summary: 'planned', tokens: 5 }),
    ev.tasksLoaded([taskCreated('t1')]),
    started('p2', 'plan-review', { role: 'plan-reviewer', purpose: 'review', round: 1 }),
    ended('p2', 'failed', { reason: 'no-result' }),
    { type: 'needs-you', reason: 'stuck', detail: { phase: 'plan-review' } },
    { type: 'job-retried', needsYouSeq: 20, phase: 'plan-review', task: null, fromAttemptId: 'p2', handoff: null, note: 'try again' },
    started('p3', 'plan-review', { role: 'plan-reviewer', purpose: 'review', round: 1 }),
    ended('p3'),
    ev.phaseCompleted('plan', 1),
    ev.phaseCompleted('plan-review', 1),
    { type: 'needs-you', reason: 'ready-to-try', detail: { phase: 'accept' } },
  ]);
  const { feedbackRound, feedbackRounds, userFolders, checkpoint, checkpointRounds, checkpointNotes, checkpointResponses, mergeOnAccept, merge, mergeRequest, attachments, ...job } = deriveJob(log);
  assert.deepEqual([mergeOnAccept, merge, mergeRequest, attachments], [false, null, null, []]);
  job.repos = job.repos.map(({ parentBranch, ...rest }) => {
    assert.equal(parentBranch, null);
    return rest;
  });
  assert.equal(feedbackRound, 0);
  assert.deepEqual(feedbackRounds, []);
  assert.deepEqual(userFolders, []);
  assert.deepEqual([checkpoint, checkpointRounds, checkpointNotes, checkpointResponses], [null, {}, [], []]);
  job.attempts = job.attempts.map((a) => {
    assert.deepEqual([a.feedbackRound, a.reportOrdinal, a.triage], [0, null, null]);
    assert.deepEqual([a.liveChat, a.liveRequest, a.handedOver, a.checkpointRound, a.unchanged], [false, null, false, 0, null]);
    assert.deepEqual([a.merge, a.mergeRequest, a.merged], [null, null, null]);
    assert.deepEqual([a.override, a.overridden], [null, false]);
    const { override: _ov, overridden: _ovd, feedbackRound: _r, reportOrdinal: _o, triage: _t, liveChat: _l, liveRequest: _q, handedOver: _h, checkpointRound: _c, unchanged: _u, merge: _m, mergeRequest: _mr, merged: _md, ...rest } = a;
    return rest;
  });
  job.retries = job.retries.map((r) => {
    assert.deepEqual([r.feedbackRound, r.reopen, r.errors], [0, false, null]);
    const { feedbackRound: _r, reopen: _o, errors: _e, ...rest } = r;
    return rest;
  });
  assert.deepEqual(job, {
    jobId: 'j1',
    slug: 'add-hello',
    title: 'Add hello',
    idea: 'Add a hello file.',
    mode: 'automatic',
    branch: 'superagent/add-hello',
    createdAt: 1000,
    createdDate: '2026-11-04',
    repos: [
      {
        id: 'primary',
        origin: '/repo',
        inPlace: false,
        toplevel: null,
        admittedHead: null,
        pendingChanges: null,
        worktree: path.join(os.tmpdir(), 'sa-worktrees', 'j1', 'primary'),
        baseSha: 'base',
        settingsCopy: null
      }
    ],
    workflow: { id: 'feature' },
    artifactRoot: 'ledger',
    artifacts: {
      brief: '.superpowers/superagent/j1/artifacts/brief.md',
      spec: '.superpowers/superagent/j1/artifacts/spec.md',
      plan: '.superpowers/superagent/j1/artifacts/plan.md',
      tasks: '.superpowers/superagent/j1/artifacts/tasks.json',
      testReport: '.superpowers/superagent/j1/artifacts/test-report.md'
    },
    prompts: {},
    pipeline: [
      { phase: 'brainstorm', kind: 'brainstorm', role: 'brainstormer', inputs: [ 'idea' ], outputs: [ 'brief' ], live: 'creative' },
      { phase: 'spec', kind: 'author', role: 'spec-writer', inputs: [ 'brief' ], outputs: [ 'spec' ] },
      { phase: 'spec-review', kind: 'review', role: 'spec-reviewer', author: 'spec-writer', target: 'spec', maxRounds: 3 },
      { phase: 'plan', kind: 'author', role: 'planner', inputs: [ 'spec' ], outputs: [ 'plan', 'tasks' ] },
      { phase: 'plan-review', kind: 'review', role: 'plan-reviewer', author: 'planner', target: 'plan', inputs: [ 'spec', 'tasks' ], maxRounds: 3 },
      { phase: 'implement', kind: 'per-task', role: 'implementer', taskReview: 'task-reviewer', inputs: [ 'tasks' ] },
      { phase: 'test', kind: 'author', role: 'tester', inputs: [ 'spec', 'tasks' ], outputs: [ 'testReport' ], test: true },
      { phase: 'accept', kind: 'human', inputs: [ 'testReport' ] }
    ],
    models: { planner: { model: 'm' } },
    limits: { maxAttempts: 3 },
    router: { allowlist: [ 'r' ], maxInputTokens: 10, maxOutputTokens: 5 },
    workerPermissionMode: 'auto',
    copyLocalClaudeSettings: true,
    commitTests: true,
    testPaths: [],
    branchTemplate: null,
    finalBranch: null,
    state: 'needs-you',
    reason: 'ready-to-try',
    detail: { phase: 'accept' },
    needsYouSeq: 23,
    phaseIndex: 5,
    phaseId: 'implement',
    attempts: [
      {
        attemptId: 'b1',
        phase: 'brainstorm',
        task: null,
        role: 'brainstormer',
        model: 'm',
        n: 1,
        recovery: false,
        previousAttemptId: null,
        dir: null,
        handoff: null,
        sessionId: null,
        startedAt: 1003,
        endedAt: 1004,
        outcome: 'done',
        reason: null,
        signature: null,
        detail: null,
        summary: null,
        question: null,
        nudges: [],
        precompacts: [],
        purpose: 'author',
        round: null,
        final: false,
        verdict: null,
        findings: null,
        commits: [],
        outputs: {},
        verified: null,
        questions: null,
        answers: null,
        escalated: null,
        tokens: null,
        retryNote: null,
        retried: false
      },
      {
        attemptId: 's1',
        phase: 'spec',
        task: null,
        role: 'spec-writer',
        model: 'm',
        n: 1,
        recovery: false,
        previousAttemptId: null,
        dir: null,
        handoff: null,
        sessionId: null,
        startedAt: 1006,
        endedAt: 1007,
        outcome: 'done',
        reason: null,
        signature: null,
        detail: null,
        summary: null,
        question: null,
        nudges: [],
        precompacts: [],
        purpose: 'author',
        round: null,
        final: false,
        verdict: null,
        findings: null,
        commits: [],
        outputs: {},
        verified: null,
        questions: null,
        answers: null,
        escalated: null,
        tokens: null,
        retryNote: null,
        retried: false
      },
      {
        attemptId: 'p1',
        phase: 'plan',
        task: null,
        role: 'planner',
        model: 'claude-opus-5-5',
        n: 1,
        recovery: false,
        previousAttemptId: null,
        dir: '/d',
        handoff: null,
        sessionId: 's1',
        startedAt: 1010,
        endedAt: 1012,
        outcome: 'done',
        reason: null,
        signature: null,
        detail: null,
        summary: 'planned',
        question: null,
        nudges: [],
        precompacts: [],
        purpose: 'author',
        round: null,
        final: false,
        verdict: null,
        findings: null,
        commits: [],
        outputs: {},
        verified: null,
        questions: null,
        answers: null,
        escalated: null,
        tokens: 5,
        retryNote: null,
        retried: false
      },
      {
        attemptId: 'p2',
        phase: 'plan-review',
        task: null,
        role: 'plan-reviewer',
        model: 'm',
        n: 1,
        recovery: false,
        previousAttemptId: null,
        dir: null,
        handoff: null,
        sessionId: null,
        startedAt: 1014,
        endedAt: 1015,
        outcome: 'failed',
        reason: 'no-result',
        signature: null,
        detail: null,
        summary: null,
        question: null,
        nudges: [],
        precompacts: [],
        purpose: 'review',
        round: 1,
        final: false,
        verdict: null,
        findings: null,
        commits: [],
        outputs: {},
        verified: null,
        questions: null,
        answers: null,
        escalated: null,
        tokens: null,
        retryNote: null,
        retried: true
      },
      {
        attemptId: 'p3',
        phase: 'plan-review',
        task: null,
        role: 'plan-reviewer',
        model: 'm',
        n: 1,
        recovery: false,
        previousAttemptId: null,
        dir: null,
        handoff: null,
        sessionId: null,
        startedAt: 1018,
        endedAt: 1019,
        outcome: 'done',
        reason: null,
        signature: null,
        detail: null,
        summary: null,
        question: null,
        nudges: [],
        precompacts: [],
        purpose: 'review',
        round: 1,
        final: false,
        verdict: null,
        findings: null,
        commits: [],
        outputs: {},
        verified: null,
        questions: null,
        answers: null,
        escalated: null,
        tokens: null,
        retryNote: null,
        retried: false
      }
    ],
    tasks: [ { id: 't1', title: 'Task t1', repos: [ 'primary' ], dependsOn: [], acceptance: 'it works', verify: '', origin: 'plan', fromAttemptId: null } ],
    visits: { brainstorm: 1, spec: 1, 'spec-review': 1, plan: 1, 'plan-review': 1, implement: 1 },
    completions: [
      { phase: 'brainstorm', visit: 1, unresolved: [], verification: null },
      { phase: 'spec-review', visit: 1, unresolved: [], verification: null },
      { phase: 'plan-review', visit: 1, unresolved: [], verification: null }
    ],
    routerDecisions: [],
    answers: [],
    retries: [ { needsYouSeq: 20, phase: 'plan-review', task: null, fromAttemptId: 'p2', handoff: null, note: 'try again', at: 1017, consumedBy: 'p3' } ],
    lastSeq: 23
  });
});

test('feedback-given applies only to its ready-to-try', () => {
  let job = deriveJob(featureLog(...readyToTry, given()));
  assert.deepEqual([job.state, job.feedbackRound, job.feedbackRounds.length], ['running', 1, 1]);
  assert.deepEqual(job.feedbackRounds[0], { round: 1, forNeedsYouSeq: readySeq, text: 'fix it', triageModel: { model: 'm', effort: null, maxTurns: 20 }, baseline: { 'a.md': 'h' }, pendingChanges: {}, at: job.feedbackRounds[0].at, route: null, attemptId: null, tasksAppended: false });
  job = deriveJob(featureLog(...readyToTry, given(), given()));
  assert.deepEqual([job.feedbackRound, job.feedbackRounds.length], [1, 1]);
  job = deriveJob(featureLog(...readyToTry, given({ forNeedsYouSeq: readySeq - 1 })));
  assert.deepEqual([job.state, job.feedbackRound, job.feedbackRounds.length], ['needs-you', 0, 0]);
});

test('feedback-routed fix appends the task and re-enters per-task', () => {
  const job = deriveJob(featureLog(...readyToTry, given(), routed('fix', { task: feedbackFix })));
  assert.deepEqual(job.tasks.map((t) => [t.id, t.origin, t.round, t.fromAttemptId]), [['fb1', 'feedback', 1, 'tri1']]);
  assert.deepEqual([job.phaseIndex, job.phaseId, job.visits.implement], [5, 'implement', 2]);
  assert.deepEqual([job.feedbackRounds[0].route, job.feedbackRounds[0].attemptId], ['fix', 'tri1']);
  const again = deriveJob(featureLog(...readyToTry, given(), routed('fix', { task: feedbackFix }), routed('fix', { task: taskCreated('fb2') })));
  assert.deepEqual([again.tasks.length, again.visits.implement], [1, 2]);
});

test('feedback-routed subplan re-enters the task-writing phase', () => {
  const log = [...readyToTry, given(), routed('subplan')];
  let job = deriveJob(featureLog(...log));
  assert.deepEqual([job.phaseIndex, job.phaseId, job.visits.plan, job.visits['plan-review']], [3, 'plan', 2, 2]);
  job = deriveJob(featureLog(...log, routed('subplan')));
  assert.deepEqual([job.visits.plan, job.visits['plan-review']], [2, 2]);
});

test('feedback-routed separate is a fresh ready-to-try', () => {
  const log = featureLog(...readyToTry, given(), routed('separate'));
  const job = deriveJob(log);
  assert.deepEqual([job.state, job.reason, job.needsYouSeq, job.detail], ['needs-you', 'ready-to-try', log.length, { phase: 'accept', feedback: { round: 1 } }]);
  assert.equal(job.feedbackRounds[0].route, 'separate');
});

test('tasks-appended adds round tasks once', () => {
  const log = [...readyToTry, ev.tasksLoaded([taskCreated('t1')]), given(), routed('subplan'), { type: 'tasks-appended', round: 1, tasks: [taskCreated('fb1'), taskCreated('fb2')] }];
  let job = deriveJob(featureLog(...log));
  assert.deepEqual(job.tasks.map((t) => t.id), ['t1', 'fb1', 'fb2']);
  assert.deepEqual([job.visits.implement, job.feedbackRounds[0].tasksAppended], [2, true]);
  job = deriveJob(featureLog(...log, { type: 'tasks-appended', round: 1, tasks: [taskCreated('fb3')] }));
  assert.deepEqual([job.tasks.length, job.visits.implement], [3, 2]);
});

const stuck = (phase) => ({ type: 'needs-you', reason: 'stuck', detail: { phase } });
const retriedEv = (needsYouSeq, over) => ({ type: 'job-retried', needsYouSeq, task: null, fromAttemptId: null, handoff: null, note: null, ...over });

test('job-retried in a round marks only that round attempts', () => {
  const log = [
    ...readyToTry,
    started('t0', 'test', { role: 'tester' }), ended('t0', 'failed'),
    given(),
    started('t1', 'test', { role: 'tester', feedbackRound: 1 }), ended('t1', 'failed'),
    stuck('test'),
  ];
  const seq = featureLog(...log).length;
  const job = deriveJob(featureLog(...log, retriedEv(seq, { phase: 'test', feedbackRound: 1 })));
  assert.deepEqual(job.attempts.map((a) => [a.attemptId, a.feedbackRound, a.retried]), [['t0', 0, false], ['t1', 1, true]]);
  assert.equal(job.retries[0].feedbackRound, 1);
});

test('job-retried reopen resets the round authoring and review', () => {
  const log = [
    ...readyToTry,
    started('x0', 'plan', { role: 'planner' }), ended('x0'),
    given(), routed('subplan'),
    started('p1', 'plan', { role: 'planner', feedbackRound: 1 }), ended('p1'),
    started('r1', 'plan-review', { role: 'plan-reviewer', feedbackRound: 1, purpose: 'review' }), ended('r1', 'failed'),
    stuck('plan-review'),
  ];
  const seq = featureLog(...log).length;
  const reopened = featureLog(...log, retriedEv(seq, { phase: 'plan', feedbackRound: 1, reopen: true, errors: ['bad'] }));
  const job = deriveJob(reopened);
  assert.deepEqual(job.attempts.map((a) => [a.attemptId, a.retried]), [['x0', false], ['p1', true], ['r1', true]]);
  assert.deepEqual([job.phaseIndex, job.visits.plan, job.visits['plan-review'], job.state], [3, 3, 3, 'running']);
  assert.deepEqual([job.retries[0].reopen, job.retries[0].errors], [true, ['bad']]);
  const replay = deriveJob([...reopened, { ...ev.phaseCompleted('plan-review', 2), seq: reopened.length + 1 }]);
  assert.deepEqual([replay.phaseIndex, replay.completions.length], [3, 0]);
});

test('a pending retry is consumed only in its round', () => {
  const log = [...readyToTry, given(), started('t1', 'test', { feedbackRound: 1 }), ended('t1', 'failed'), stuck('test')];
  const seq = featureLog(...log).length;
  const withRetry = [...log, retriedEv(seq, { phase: 'test', feedbackRound: 1 })];
  let job = deriveJob(featureLog(...withRetry, started('t2', 'test', { feedbackRound: 2 })));
  assert.equal(job.retries[0].consumedBy, null);
  job = deriveJob(featureLog(...withRetry, started('t3', 'test', { feedbackRound: 1 })));
  assert.equal(job.retries[0].consumedBy, 't3');
});

test('attempt-started and attempt-ended keep round, report ordinal and triage', () => {
  const triage = { route: 'fix', summary: 's', requirementChanges: [] };
  const job = deriveJob(featureLog(started('a1', 'test', { feedbackRound: 2, reportOrdinal: 3 }), ended('a1', 'done', { triage })));
  assert.deepEqual([job.attempts[0].feedbackRound, job.attempts[0].reportOrdinal, job.attempts[0].triage], [2, 3, triage]);
});

test('tasks-appended applies only to a subplan round', () => {
  const append = { type: 'tasks-appended', round: 1, tasks: [taskCreated('fb1')] };
  for (const route of ['fix', 'separate']) {
    const job = deriveJob(featureLog(...readyToTry, ev.tasksLoaded([taskCreated('t1')]), given(), routed(route, route === 'fix' ? { task: feedbackFix } : {}), append));
    assert.deepEqual([job.feedbackRounds[0].tasksAppended, job.tasks.some((t) => t.id === 'fb1' && t.origin === 'feedback' && t.fromAttemptId == null)], [false, false], route);
  }
  const before = deriveJob(featureLog(...readyToTry, ev.tasksLoaded([taskCreated('t1')]), given(), append));
  assert.deepEqual([before.feedbackRounds[0].tasksAppended, before.tasks.map((t) => t.id)], [false, ['t1']]);
});

test('job-retried reopen for a phase outside the pipeline changes nothing', () => {
  const log = [...readyToTry, started('x0', 'plan', { role: 'planner' }), ended('x0'), given(), routed('subplan'), started('r1', 'plan-review', { feedbackRound: 1, purpose: 'review' }), ended('r1', 'failed'), stuck('plan-review')];
  const seq = featureLog(...log).length;
  const base = deriveJob(featureLog(...log));
  const job = deriveJob(featureLog(...log, retriedEv(seq, { phase: 'nope', feedbackRound: 1, reopen: true })));
  assert.deepEqual([job.state, job.phaseIndex, job.visits, job.attempts.map((a) => a.retried)], ['running', base.phaseIndex, base.visits, [false, false]]);
});

test('legacy userFolder becomes a one-item list', () => {
  const folders = (over) => deriveJob(provisionedEvents(over)).userFolders;
  assert.deepEqual(folders({ userFolder: '/u' }), ['/u']);
  assert.deepEqual(folders({ userFolders: ['/a', '/b'] }), ['/a', '/b']);
  assert.deepEqual(folders({ userFolders: ['/a', null, 3] }), ['/a']);
  assert.deepEqual(folders({}), []);
  assert.deepEqual(folders({ userFolder: null }), []);
  assert.deepEqual(folders({ userFolders: [], userFolder: '/u' }), []);
  assert.equal('userFolder' in deriveJob(provisionedEvents({ userFolder: '/u' })), false);
});

const guidedLog = (...more) => stamp([...provisionedEvents({ mode: 'guided', pipeline: featureWorkflow.phases, workflow: { id: 'feature' }, artifacts: featureWorkflow.artifacts, artifactRoot: 'ledger' }), ...more]);
const brainstormDone = [started('b1', 'brainstorm', { role: 'brainstormer', purpose: 'ask', final: true }), ended('b1', 'done', { questions: [] })];
const specDone = [started('s1', 'spec', { role: 'spec-writer' }), ended('s1'), ev.phaseCompleted('spec-review', 1)];
const planDone = [started('p1', 'plan', { role: 'planner' }), ended('p1'), ev.tasksLoaded([taskCreated('t1')]), ev.phaseCompleted('plan-review', 1)];
const implementDone = [ev.phaseCompleted('implement', 1)];
const checkpointNeeds = (phase, visit, feedback) => ({ type: 'needs-you', reason: 'checkpoint', detail: { phase, visit, feedback } });
const withCheckpoint = (before, phase, visit = 1, feedback = true) => {
  const seq = guidedLog(...before).length + 1;
  return { seq, log: [...before, checkpointNeeds(phase, visit, feedback)] };
};
const continued = (seq, phase, visit = 1) => ({ type: 'checkpoint-continued', phase, visit, forNeedsYouSeq: seq });
const feedbackEv = (seq, phase, visit = 1, over = {}) => ({ type: 'checkpoint-feedback', phase, visit, forNeedsYouSeq: seq, text: 'tighten it', baseline: { spec: 'h1' }, ...over });

test('a done spec review sets the checkpoint', () => {
  const job = deriveJob(guidedLog(...brainstormDone, ...specDone));
  assert.deepEqual(job.checkpoint, { phase: 'spec-review', visit: 1, feedback: true });
  assert.equal(deriveJob(guidedLog(...brainstormDone, started('s1', 'spec', { role: 'spec-writer' }), ended('s1'))).checkpoint, null);
});

test('a live brainstorm sets no checkpoint, an unattended one in guided does', () => {
  const live = deriveJob(guidedLog(started('b1', 'brainstorm', { role: 'brainstormer', purpose: 'ask', final: true, live: true }), ended('b1', 'done', { questions: [] })));
  assert.equal(live.phaseIndex, 1);
  assert.equal(live.checkpoint, null);
  const unattended = deriveJob(guidedLog(...brainstormDone));
  assert.deepEqual(unattended.checkpoint, { phase: 'brainstorm', visit: 1, feedback: true });
});

test('a promoted on-request attempt counts as live for the checkpoint', () => {
  const log = guidedLog(...brainstormDone, started('s1', 'spec', { role: 'spec-writer' }), { type: 'attempt-live', attemptId: 's1', reason: 'help' }, ended('s1'), ev.phaseCompleted('spec-review', 1));
  assert.deepEqual(deriveJob(log).checkpoint, { phase: 'spec-review', visit: 1, feedback: true });
});

test('automatic jobs never set a checkpoint', () => {
  const job = deriveJob(featureLog(...brainstormDone, ...specDone, ...planDone, ...implementDone));
  assert.equal(job.checkpoint, null);
  assert.deepEqual([job.checkpointRounds, job.checkpointNotes, job.checkpointResponses], [{}, [], []]);
});

test('checkpoint-continued clears it and runs', () => {
  const { seq, log } = withCheckpoint([...brainstormDone, ...specDone], 'spec-review');
  const job = deriveJob(guidedLog(...log, continued(seq, 'spec-review')));
  assert.equal(job.checkpoint, null);
  assert.equal(job.state, 'running');
  assert.equal(job.phaseIndex, 3);
  assert.deepEqual(job.checkpointResponses, [{ forNeedsYouSeq: seq, action: 'continue' }]);
});

test('checkpoint feedback re-enters an author stage', () => {
  const { seq, log } = withCheckpoint([...brainstormDone, ...specDone], 'spec-review');
  const job = deriveJob(guidedLog(...log, feedbackEv(seq, 'spec-review')));
  assert.equal(job.phaseIndex, 1);
  assert.equal(job.state, 'running');
  assert.equal(job.checkpoint, null);
  assert.equal(job.visits.spec, 2);
  assert.equal(job.visits['spec-review'], 2);
  assert.deepEqual(job.checkpointRounds, { spec: 1, 'spec-review': 1 });
  assert.deepEqual(job.checkpointNotes, [{ phase: 'spec', round: 1, feedbackRound: 0, text: 'tighten it', baseline: { spec: 'h1' }, at: job.checkpointNotes[0].at }]);
  assert.deepEqual(job.checkpointResponses, [{ forNeedsYouSeq: seq, action: 'feedback' }]);
});

test('checkpoint feedback on implement appends a checkpoint task', () => {
  const { seq, log } = withCheckpoint([...brainstormDone, ...specDone, ...planDone, ...implementDone], 'implement');
  const job = deriveJob(guidedLog(...log, feedbackEv(seq, 'implement')));
  assert.equal(job.phaseIndex, 5);
  assert.equal(job.visits.implement, 2);
  assert.deepEqual(job.tasks.at(-1), { id: `C-${seq}`, title: `Checkpoint feedback ${seq}`, repos: ['primary'], dependsOn: [], acceptance: 'tighten it', verify: '', origin: 'checkpoint' });
  const clash = (id) => [...brainstormDone, ...specDone, started('p1', 'plan', { role: 'planner' }), ended('p1'), ev.tasksLoaded([taskCreated('t1'), taskCreated(id)]), ev.phaseCompleted('plan-review', 1), ...implementDone];
  const clashSeq = guidedLog(...clash('x')).length + 1;
  const again = deriveJob(guidedLog(...clash(`c-${clashSeq}`), checkpointNeeds('implement', 1, true), feedbackEv(clashSeq, 'implement')));
  assert.equal(again.tasks.at(-1).id, `C-${clashSeq}-2`);
});

test('a replayed checkpoint response is ignored', () => {
  const { seq, log } = withCheckpoint([...brainstormDone, ...specDone], 'spec-review');
  const job = deriveJob(guidedLog(...log, feedbackEv(seq, 'spec-review'), feedbackEv(seq, 'spec-review')));
  assert.equal(job.checkpointNotes.length, 1);
  assert.equal(job.visits.spec, 2);
  const cont = deriveJob(guidedLog(...log, continued(seq, 'spec-review'), continued(seq, 'spec-review')));
  assert.equal(cont.checkpointResponses.length, 1);
  assert.equal(cont.phaseIndex, 3);
});

test('a stale forNeedsYouSeq or a mismatched phase and visit is ignored', () => {
  const { seq, log } = withCheckpoint([...brainstormDone, ...specDone], 'spec-review');
  for (const bad of [continued(seq - 1, 'spec-review'), continued(seq, 'spec-review', 2), continued(seq, 'spec'), feedbackEv(seq + 5, 'spec-review')]) {
    const job = deriveJob(guidedLog(...log, bad));
    assert.equal(job.state, 'needs-you');
    assert.deepEqual(job.checkpoint, { phase: 'spec-review', visit: 1, feedback: true });
    assert.deepEqual([job.checkpointResponses, job.checkpointNotes], [[], []]);
  }
});

test('a task-writing checkpoint inside a feedback round takes no feedback', () => {
  const upToReady = [...brainstormDone, ...specDone, ...planDone, ...implementDone, started('t1', 'test', { role: 'tester' }), ended('t1'), { type: 'needs-you', reason: 'ready-to-try', detail: { phase: 'accept' } }];
  const readyAt = guidedLog(...upToReady).length;
  const log = guidedLog(...upToReady, { type: 'feedback-given', round: 1, forNeedsYouSeq: readyAt, text: 'redo', triageModel: null, baseline: {}, pendingChanges: {} }, { type: 'feedback-routed', round: 1, attemptId: 'tri', route: 'subplan' }, started('p2', 'plan', { role: 'planner', feedbackRound: 1 }), ended('p2'), ev.phaseCompleted('plan-review', 2));
  assert.deepEqual(deriveJob(log).checkpoint, { phase: 'plan-review', visit: 2, feedback: false });
});

test('attempt-live marks an in-flight attempt only', () => {
  const log = (...more) => deriveJob(guidedLog(started('a1', 'brainstorm', { purpose: 'ask' }), ...more));
  const marked = log({ type: 'attempt-live', attemptId: 'a1', reason: 'need you' }, { type: 'attempt-live', attemptId: 'a1', reason: 'second' }).attempts[0];
  assert.deepEqual([marked.liveChat, marked.liveRequest], [true, 'need you']);
  const fresh = log().attempts[0];
  assert.deepEqual([fresh.liveChat, fresh.liveRequest, fresh.handedOver, fresh.checkpointRound, fresh.unchanged], [false, null, false, 0, null]);
  const late = log(ended('a1', 'failed'), { type: 'attempt-live', attemptId: 'a1', reason: 'late' }).attempts[0];
  assert.deepEqual([late.liveChat, late.liveRequest], [false, null]);
  assert.equal(log({ type: 'attempt-live', attemptId: 'nope', reason: 'x' }).attempts[0].liveChat, false);
  const liveStart = deriveJob(guidedLog(started('a2', 'brainstorm', { live: true, checkpointRound: 2 }), { type: 'attempt-live', attemptId: 'a2', reason: 'again' })).attempts[0];
  assert.deepEqual([liveStart.liveChat, liveStart.liveRequest, liveStart.checkpointRound], [true, null, 2]);
});

test('attempt-handover is idempotent and attempt-ended records unchanged', () => {
  const job = deriveJob(guidedLog(started('a1', 'spec', { live: true }), { type: 'attempt-handover', attemptId: 'a1' }, { type: 'attempt-handover', attemptId: 'a1' }, { type: 'attempt-handover', attemptId: 'none' }, ended('a1', 'done', { unchanged: 'already fine' })));
  assert.equal(job.attempts[0].handedOver, true);
  assert.equal(job.attempts[0].unchanged, 'already fine');
});

test('merge-requested applies only to the needs-you it was written for, from ready-to-try or a stuck merge', () => {
  const base = [...provisionedEvents(), { type: 'needs-you', reason: 'ready-to-try', detail: { phase: 'accept' } }];
  const request = (forNeedsYouSeq) => ({ type: 'merge-requested', forNeedsYouSeq, branch: 'feature/x', model: { model: 'm' }, conflict: 'conflicts' });
  const readySeq = base.length;

  const stale = deriveJob(stamp([...base, request(readySeq - 1)]));
  assert.deepEqual([stale.state, stale.mergeRequest], ['needs-you', null]);

  const running = deriveJob(stamp([...base, request(readySeq)]));
  assert.deepEqual([running.state, running.mergeRequest], ['running', { seq: readySeq + 1, branch: 'feature/x', model: { model: 'm' }, conflict: 'conflicts', at: 1000 + readySeq }]);

  const stuck = [...base, request(readySeq), { type: 'needs-you', reason: 'stuck', detail: { why: 'merge-conflict' } }];
  assert.equal(deriveJob(stamp([...stuck, request(stuck.length)])).state, 'running');
  const otherStuck = [...base, { type: 'needs-you', reason: 'stuck', detail: { why: 'attempt-cap' } }];
  assert.equal(deriveJob(stamp([...otherStuck, request(otherStuck.length)])).state, 'needs-you');
});

const ledgerLog = (...more) => stamp([jobCreated({ pipeline: MILESTONE_2_PIPELINE, artifactRoot: 'ledger', commitTests: false }), { type: 'job-provisioned' }, ...more]);
const PAYLOAD = { outcome: 'done', summary: 'ok', commits: ['c1'], outputs: { 'spec.md': 'h1' }, signature: null };
const rejected = (attemptId, over = {}) => ended(attemptId, 'failed', { reason: 'invalid-result', detail: 'commit includes test files: a.test.js', signature: 'sig', tokens: { input: 5 }, at: 5000, override: { payload: PAYLOAD, resultHash: 'r', heads: { primary: 'sha' } }, ...over });
const stuckAt = (phase, task = null) => ({ type: 'needs-you', reason: 'stuck', detail: { phase, task, why: 'attempt-cap' } });
const overrideLog = (extra = [], over = {}) => {
  const base = [started('x1', 'spec'), ended('x1', 'failed', { reason: 'no-result', signature: 's0' }), started('x2', 'spec', { n: 2 }), rejected('x2', over), stuckAt('spec')];
  return ledgerLog(...base, ...extra);
};
const overrideEv = (log, over = {}) => ({ type: 'attempt-overridden', attemptId: 'x2', forNeedsYouSeq: log.length, ...over });
const allowed = (log) => [...log.map(({ seq, ...e }) => e), { type: 'job-settings-changed', commitTests: true }];

test('job-settings-changed sets commitTests; a non-boolean leaves it', () => {
  assert.equal(deriveJob(ledgerLog({ type: 'job-settings-changed', commitTests: true })).commitTests, true);
  assert.equal(deriveJob(ledgerLog({ type: 'job-settings-changed', commitTests: true }, { type: 'job-settings-changed', commitTests: false })).commitTests, false);
  assert.equal(deriveJob(ledgerLog({ type: 'job-settings-changed', commitTests: 'yes' })).commitTests, false);
});

test('attempt-overridden applies the recorded payload to a per-task attempt', () => {
  const toImplement = [0, 1, 2, 3].map((i) => ev.phaseCompleted(MILESTONE_2_PIPELINE[i].phase, 1));
  const base = [
    ...toImplement, ev.tasksLoaded([taskCreated('t1'), taskCreated('t2')]),
    started('o1', 'implement', { task: 't2', purpose: 'implement' }), ended('o1', 'failed', { reason: 'failed', signature: 'o' }),
    started('x1', 'implement', { task: 't1', purpose: 'implement' }), ended('x1', 'failed', { reason: 'no-result', signature: 's0' }),
    started('x2', 'implement', { task: 't1', purpose: 'implement', n: 2 }), rejected('x2'), stuckAt('implement', 't1'),
  ];
  const log = ledgerLog(...base);
  const events = [...allowed(log), overrideEv(log)];
  const job = deriveJob(stamp(events.map((e) => (e.type === 'attempt-overridden' ? { ...e, forNeedsYouSeq: log.length } : e))));
  const byId = Object.fromEntries(job.attempts.map((a) => [a.attemptId, a]));
  assert.deepEqual([byId.x2.outcome, byId.x2.overridden, byId.x2.commits, byId.x2.outputs], ['done', true, ['c1'], { 'spec.md': 'h1' }]);
  assert.deepEqual([byId.x2.tokens, byId.x2.endedAt], [{ input: 5 }, 5000]);
  assert.deepEqual([byId.x1.retried, byId.o1.retried, byId.x2.retried], [true, false, false]);
  assert.equal(job.state, 'running');
});

test('attempt-overridden on an author phase advances phaseIndex', () => {
  const log = overrideLog();
  const job = deriveJob(stamp([...allowed(log), overrideEv(log)]));
  assert.equal(job.attempts.find((a) => a.attemptId === 'x2').overridden, true);
  assert.equal(job.phaseId, 'spec-review');
  assert.equal(job.state, 'running');
});

const unchanged = (job) => {
  const a = job.attempts.find((x) => x.attemptId === 'x2');
  return [a.outcome, a.overridden, a.retried, job.state];
};
const REJECTED_STATE = ['failed', false, false, 'needs-you'];

for (const [name, build] of [
  ['the attemptId is wrong', (log) => [...allowed(log), overrideEv(log, { attemptId: 'x1' })]],
  ['forNeedsYouSeq is stale', (log) => [...allowed(log), overrideEv(log, { forNeedsYouSeq: log.length - 1 })]],
  ['forNeedsYouSeq is missing', (log) => [...allowed(log), overrideEv(log, { forNeedsYouSeq: undefined })]],
  ['commitTests is still false', (log) => [...log.map(({ seq, ...e }) => e), overrideEv(log)]],
])
  test(`attempt-overridden is ignored when ${name}`, () => {
    const log = overrideLog();
    assert.deepEqual(unchanged(deriveJob(stamp(build(log)))), REJECTED_STATE);
  });

test('attempt-overridden is ignored when the attempt only has override.error', () => {
  const log = overrideLog([], { override: { error: 'nope' } });
  assert.deepEqual(unchanged(deriveJob(stamp([...allowed(log), overrideEv(log)]))), REJECTED_STATE);
});

test('attempt-overridden is ignored when the job is not stuck', () => {
  const log = ledgerLog(started('x2', 'spec'), rejected('x2'));
  const events = [...allowed(log), { type: 'attempt-overridden', attemptId: 'x2', forNeedsYouSeq: null }];
  const job = deriveJob(stamp(events));
  assert.deepEqual([job.attempts[0].outcome, job.attempts[0].overridden, job.state], ['failed', false, 'running']);
});
