import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import { MILESTONE_2_PIPELINE } from '../src/superagent/config.js';
import { snapshotArtifact } from '../src/superagent/artifacts.js';
import { artifactPaths, reviewPaths } from '../src/superagent/results.js';
import { deriveJob } from '../src/superagent/store.js';
import { superagentNotifications } from '../src/superagent/notifications.js';
import { artifactKeys, artifactPath, artifactWriterEnded, artifactWriters, jobDetail, jobSummary } from '../src/superagent/view-model.js';
import { jobCreated, provisionedEvents, tempDir } from './superagent-helpers.mjs';

const stamp = (events) => events.map((e, i) => ({ seq: i + 1, at: 1000 + i, ...e }));
const m2 = (extra = [], over = {}) => deriveJob(stamp([...provisionedEvents({ pipeline: MILESTONE_2_PIPELINE, ...over }), ...extra]));
const start = (attemptId, phase, over = {}) => ({ type: 'attempt-started', attemptId, phase, role: 'r', model: 'm', n: 1, purpose: 'author', ...over });
const done = (attemptId) => ({ type: 'attempt-ended', attemptId, outcome: 'done' });
const phaseDone = (phase) => ({ type: 'phase-completed', phase, visit: 1 });
const needsYou = (reason, detail = {}) => ({ type: 'needs-you', reason, detail });
const toPlanReview = () => [phaseDone('spec'), phaseDone('spec-review'), phaseDone('plan')];
const notLive = { isLive: () => false };

test('jobSummary maps states and needs-you reasons', () => {
  const m1 = (extra) => deriveJob(stamp([...provisionedEvents(), ...extra]));
  assert.equal(jobSummary(m1([needsYou('question', { question: 'q' })])).needsYou, 'question');
  assert.equal(jobSummary(m1([needsYou('ready-to-try')])).needsYou, 'ready-to-try');
  assert.equal(jobSummary(m1([needsYou('stuck', { why: 'x' })])).needsYou, 'stuck');
  const running = jobSummary(m1([]));
  assert.equal(running.needsYou, null);
  assert.equal(running.status, 'running');
  assert.equal(jobSummary(m1([needsYou('stuck')])).status, 'needs-you');
  assert.equal(jobSummary(deriveJob(stamp([jobCreated()]))).status, 'provisioning');
});

test('phase chips', () => {
  const job = m2(toPlanReview());
  assert.equal(job.phaseId, 'plan-review');
  const status = (j) => Object.fromEntries(jobDetail(j, notLive).phases.map((p) => [p.phase, p.status]));
  assert.deepEqual(status(job), { spec: 'done', 'spec-review': 'done', plan: 'done', 'plan-review': 'running', implement: 'todo', test: 'todo', accept: 'todo' });
  assert.equal(status(m2([...toPlanReview(), needsYou('stuck')]))['plan-review'], 'waiting');
});

test('attempts carry their cap and live flag', () => {
  const job = m2([
    start('a1', 'spec'), { type: 'attempt-session', attemptId: 'a1', sessionId: 's1' },
    start('a2', 'implement', { task: 'T1', purpose: 'implement' }), { type: 'attempt-session', attemptId: 'a2', sessionId: 's2' },
  ]);
  const { attempts } = jobDetail(job, { isLive: (id) => id === 's1' });
  const byId = Object.fromEntries(attempts.map((a) => [a.attemptId, a]));
  assert.equal(byId.a1.cap, job.limits.attemptsPerPhase);
  assert.equal(byId.a2.cap, job.limits.attemptsPerTask);
  assert.equal(byId.a1.live, true);
  assert.equal(byId.a2.live, false);
  assert.equal(byId.a2.sessionId, 's2');
});

test('needsYou.answerable is false for a budget question and true for any other question', () => {
  const budget = m2([needsYou('question', { kind: 'budget', text: 'over budget' })]);
  const asked = m2([needsYou('question', { question: 'which?' })]);
  assert.equal(jobDetail(budget, notLive).needsYou.answerable, false);
  const d = jobDetail(asked, notLive);
  assert.equal(d.needsYou.answerable, true);
  assert.equal(d.needsYou.key, `superagent:${asked.jobId}:${asked.needsYouSeq}`);
  assert.equal(d.needsYou.seq, asked.needsYouSeq);
  assert.equal(d.needsYou.text, 'which?');
  assert.equal(jobDetail(m2([]), notLive).needsYou, null);
});

test('artifactPath maps known keys and refuses others', () => {
  const job = m2(toPlanReview());
  assert.equal(artifactPath(job, 'spec'), artifactPaths(job).spec);
  assert.equal(artifactPath(job, 'review:spec-review:2'), reviewPaths(job, { phase: 'spec-review', round: 2 }).review);
  assert.equal(artifactPath(job, 'response:spec-review:2'), reviewPaths(job, { phase: 'spec-review', round: 2 }).response);
  assert.equal(artifactPath(job, 'verify:plan-review'), reviewPaths(job, { phase: 'plan-review' }).verify);
  assert.equal(artifactPath(job, 'verify:plan-review:2'), reviewPaths(job, { phase: 'plan-review', round: 2 }).verify);
  assert.equal(artifactPath(job, 'report:T1'), reviewPaths(job, { taskId: 'T1' }).report);
  assert.equal(artifactPath(job, 'taskReview:T1:1'), reviewPaths(job, { taskId: 'T1', round: 1 }).taskReview);
  for (const bad of ['../etc/passwd', 'review:x', 'review:spec-review', 'brief/../x', 'review:../x:1', 'review:nope:1', 'review:spec-review:0', 'report:T1:1', 'a:b:c:d', '', null]) {
    assert.equal(artifactPath(job, bad), null, String(bad));
  }
});

test('artifactKeys lists only keys the attempts imply', () => {
  const job = m2([
    start('a1', 'spec'), done('a1'),
    start('a2', 'spec-review', { purpose: 'review', round: 1 }), done('a2'),
    start('a3', 'spec-review', { purpose: 'fix', round: 1 }), done('a3'),
  ]);
  const keys = artifactKeys(job);
  assert.ok(keys.includes('review:spec-review:1'));
  assert.ok(keys.includes('response:spec-review:1'));
  assert.ok(keys.includes('spec'));
  assert.ok(!keys.includes('review:spec-review:2'));
  assert.ok(!keys.includes('plan'));
});

const needing = (jobId, reason, detail) => m2([needsYou(reason, detail)], { jobId, slug: jobId });

test('notification entries: one per needs-you job, typed', () => {
  const jobs = [
    needing('j1', 'question', { question: 'q?' }),
    needing('j2', 'ready-to-try', {}),
    needing('j3', 'stuck', { why: 'attempt-cap' }),
    m2([], { jobId: 'j4', slug: 'j4' }),
    needing('j5', 'question', { kind: 'budget', text: 'over' }),
  ];
  const entries = superagentNotifications(jobs);
  assert.deepEqual(entries.map((e) => [e.jobId, e.type, e.kind]), [['j1', 'question', 'superagent'], ['j2', 'ready-to-try', 'superagent'], ['j3', 'stuck', 'superagent'], ['j5', 'question', 'superagent']]);
  assert.equal(entries[3].message, '"Add hello" has a question: over');
});

test('notification text uses the first line, cut to 120 characters', () => {
  const [multi] = superagentNotifications([needing('j1', 'question', { question: 'Line one\nLine two' })]);
  assert.equal(multi.message, '"Add hello" has a question: Line one');
  const [long] = superagentNotifications([needing('j1', 'question', { question: 'x'.repeat(300) })]);
  const part = long.message.slice('"Add hello" has a question: '.length);
  assert.equal(part.length, 120);
  assert.ok(part.endsWith('…'));
  const [ready] = superagentNotifications([needing('j2', 'ready-to-try', {})]);
  assert.equal(ready.message, '"Add hello" is ready to try');
  const [resolved] = superagentNotifications([needing('j2', 'ready-to-try', { resolution: { branch: 'feature/x', repos: [] } })]);
  assert.equal(resolved.message, '"Add hello": the merge agent resolved the conflicts; review it before it is merged');
  const [why] = superagentNotifications([needing('j3', 'stuck', { why: 'attempt-cap' })]);
  assert.equal(why.message, '"Add hello" is stuck: attempt-cap');
  const [noWhy] = superagentNotifications([needing('j3', 'stuck', {})]);
  assert.equal(noWhy.message, '"Add hello" is stuck: stuck');
  const [capped] = superagentNotifications([needing('j6', 'stuck', { why: 'budget', text: 'spent' })]);
  assert.equal(capped.message, '"Add hello" stopped at its spend cap');
  const [hidden] = superagentNotifications([needing('j7', 'stuck', { why: 'account-hidden' })]);
  assert.equal(hidden.message, '"Add hello" is stuck: Claude\'s default account is hidden in Settings > Server > Accounts');
  const [agent] = superagentNotifications([needing('j4', 'stuck', { why: 'merge-conflict' })]);
  assert.equal(agent.message, '"Add hello" was not merged: the merge agent could not resolve the conflicts');
  const [refused] = superagentNotifications([needing('j5', 'stuck', { why: 'merge-failed', error: 'superagent: main has uncommitted changes\nmore' })]);
  assert.equal(refused.message, '"Add hello" was not merged: superagent: main has uncommitted changes');
});

test('the key changes with a new needs-you', () => {
  const job = needing('j1', 'stuck', {});
  const a = superagentNotifications([{ ...job, needsYouSeq: 7 }])[0].key;
  const b = superagentNotifications([{ ...job, needsYouSeq: 12 }])[0].key;
  assert.equal(a, 'superagent:j1:7');
  assert.notEqual(a, b);
});

test('a corrupt job summarises without throwing', () => {
  const corrupt = { jobId: 'bad', state: 'failed', reason: 'corrupt-events' };
  const s = jobSummary(corrupt);
  assert.equal(s.title, 'corrupt event log');
  assert.equal(s.status, 'failed');
  const d = jobDetail(corrupt, { isLive: () => true });
  assert.deepEqual([d.phases, d.attempts, d.artifacts], [[], [], []]);
  assert.equal(artifactPath(corrupt, 'spec'), null);
  assert.deepEqual(superagentNotifications([corrupt]), []);
});

test('workflow artifact keys are listed', () => {
  const pipeline = [
    { phase: 'diagnose', kind: 'author', role: 'investigator', inputs: ['idea'], outputs: ['diagnosis', 'tasks'] },
    { phase: 'fix', kind: 'per-task', role: 'fixer', inputs: ['tasks'] },
    { phase: 'verify', kind: 'author', role: 'verifier-tester', inputs: ['diagnosis', 'tasks'], outputs: ['testReport'], test: true },
    { phase: 'accept', kind: 'human', inputs: ['testReport'] },
  ];
  const workflow = { id: 'troubleshoot', name: 'Troubleshooting', source: 'built-in', file: '/w/troubleshoot.json' };
  const artifacts = { diagnosis: 'diagnosis.md', tasks: 'tasks.json', testReport: 'report.md' };
  const job = deriveJob(stamp([...provisionedEvents({ pipeline, workflow, artifacts, artifactRoot: 'ledger' }), start('a1', 'diagnose')]));
  assert.deepEqual(artifactKeys(job), ['diagnosis', 'tasks']);
  assert.deepEqual(jobDetail(job, notLive).artifacts, [
    { key: 'diagnosis', label: 'diagnosis', phase: 'diagnose', task: null, state: null },
    { key: 'tasks', label: 'tasks', phase: 'diagnose', task: null, state: null },
  ]);
  assert.equal(artifactPath(job, 'diagnosis'), '.superpowers/superagent/j1/artifacts/diagnosis.md');
  assert.equal(artifactPath(job, 'testReport'), '.superpowers/superagent/j1/artifacts/report.md');
  for (const unknown of ['spec', 'brief', 'plan', 'constructor', '__proto__', 'toString']) assert.equal(artifactPath(job, unknown), null, unknown);
});

test('the brief is listed when the job has one', () => {
  const brainstorming = [
    { phase: 'brainstorm', kind: 'brainstorm', role: 'brainstormer', inputs: ['idea'], outputs: ['brief'] },
    { phase: 'spec', kind: 'author', role: 'spec-writer', inputs: ['brief'], outputs: ['spec'] },
    { phase: 'accept', kind: 'human', inputs: ['spec'] },
  ];
  const job = deriveJob(stamp([...provisionedEvents({ pipeline: brainstorming }), phaseDone('brainstorm'), start('a1', 'spec')]));
  assert.deepEqual(artifactKeys(job), ['brief', 'spec']);
  assert.equal(artifactPath(job, 'brief'), artifactPaths(job).brief);
});

test('folder-changed is a stuck bell entry with its text', () => {
  const text = 'this folder is on main; switch it back to superagent/j1 to continue';
  const pause = needsYou('folder-changed', { why: 'folder-changed', text, folder: '/repo' });
  const paused = needing('j1', 'folder-changed', { why: 'folder-changed', text, folder: '/repo' });
  const [entry] = superagentNotifications([paused]);
  assert.deepEqual(entry, { kind: 'superagent', type: 'stuck', key: `superagent:j1:${paused.needsYouSeq}`, jobId: 'j1', title: 'Add hello', message: `"Add hello" is paused: ${text}` });

  assert.equal(jobSummary(paused).needsYou, 'stuck');
  assert.equal(jobSummary(paused).reason, 'folder-changed');
  const view = jobDetail(paused, notLive).needsYou;
  assert.deepEqual([view.type, view.reason, view.text, view.answerable, view.seq], ['stuck', 'folder-changed', text, false, paused.needsYouSeq]);

  const restored = m2([pause, { type: 'folder-restored' }], { jobId: 'j1', slug: 'j1' });
  assert.deepEqual(superagentNotifications([restored]), []);
  assert.equal(jobDetail(restored, notLive).needsYou, null);
  const again = m2([pause, { type: 'folder-restored' }, pause], { jobId: 'j1', slug: 'j1' });
  const [fresh] = superagentNotifications([again]);
  assert.notEqual(fresh.key, entry.key);
  assert.equal(fresh.message, entry.message);
});

test('summary and detail carry the workflow, repo in-place flags and readyInputs', () => {
  const pipeline = [
    { phase: 'diagnose', kind: 'author', role: 'investigator', inputs: ['idea'], outputs: ['diagnosis'] },
    { phase: 'accept', kind: 'human', inputs: ['diagnosis', 'testReport'] },
  ];
  const workflow = { id: 'troubleshoot', name: 'Troubleshooting', source: 'built-in', file: '/w/troubleshoot.json' };
  const artifacts = { diagnosis: 'd.md', testReport: 'r.md' };
  const repos = [{ id: 'primary', origin: '/repo', inPlace: true }, { id: 'extra', origin: '/other' }];
  const job = deriveJob(stamp([...provisionedEvents({ pipeline, workflow, artifacts, repos })]));
  assert.deepEqual(jobSummary(job).workflow, { id: 'troubleshoot', name: 'Troubleshooting' });
  const detail = jobDetail(job, notLive);
  assert.deepEqual(detail.workflow, { id: 'troubleshoot', name: 'Troubleshooting' });
  assert.deepEqual(detail.repos.map((r) => [r.id, r.inPlace]), [['primary', true], ['extra', false]]);
  assert.deepEqual(detail.readyInputs, ['diagnosis', 'testReport']);

  const legacy = m2([]);
  assert.equal(jobSummary(legacy).workflow, null);
  assert.equal(jobDetail(legacy, notLive).workflow, null);
  assert.deepEqual(jobDetail(legacy, notLive).readyInputs, MILESTONE_2_PIPELINE.at(-1).inputs);
});

test('an attempt the in-place gate ended is marked paused before launch', () => {
  const gated = (attemptId) => ({ type: 'attempt-ended', attemptId, outcome: 'failed', reason: 'folder-changed' });
  const job = m2([
    start('a1', 'spec'), gated('a1'),
    needsYou('folder-changed', { why: 'folder-changed', text: 'moved', folder: '/repo' }), { type: 'folder-restored' },
    start('a2', 'spec'), { type: 'attempt-ended', attemptId: 'a2', outcome: 'failed', reason: 'no-result' },
    start('a3', 'spec', { n: 2 }),
  ]);
  const flags = jobDetail(job, notLive).attempts.map((a) => [a.attemptId, a.n, a.pausedBeforeLaunch]);
  assert.deepEqual(flags, [['a1', 1, true], ['a2', 1, false], ['a3', 2, false]]);
});

test('a phase whose only attempt the in-place gate ended lists no artifacts', () => {
  const gatedSpec = m2([start('a1', 'spec'), { type: 'attempt-ended', attemptId: 'a1', outcome: 'failed', reason: 'folder-changed' }]);
  assert.deepEqual(artifactKeys(gatedSpec), []);
  const ranSpec = m2([start('a1', 'spec'), { type: 'attempt-ended', attemptId: 'a1', outcome: 'failed', reason: 'no-result' }]);
  assert.deepEqual(artifactKeys(ranSpec), ['spec']);
});

test('a gated review or per-task attempt lists no artifact of its own', () => {
  const gated = (attemptId) => ({ type: 'attempt-ended', attemptId, outcome: 'failed', reason: 'folder-changed' });
  const job = m2([
    ...toPlanReview(),
    start('r1', 'plan-review', { purpose: 'review', round: 1 }), gated('r1'),
    start('i1', 'implement', { task: 'T1', purpose: 'implement' }), gated('i1'),
    start('t1', 'implement', { task: 'T1', purpose: 'task-review', round: 1 }), gated('t1'),
  ]);
  const keys = artifactKeys(job);
  assert.ok(!keys.includes('review:plan-review:1'), keys.join(','));
  assert.ok(!keys.includes('report:T1'), keys.join(','));
  assert.ok(!keys.includes('taskReview:T1:1'), keys.join(','));
});

test('only a stuck entry is retryable, and a retried-away attempt is marked', () => {
  const failed = { type: 'attempt-ended', attemptId: 'a1', outcome: 'failed', reason: 'failed' };
  const stuck = m2([start('a1', 'spec'), failed, needsYou('stuck', { phase: 'spec', task: null, why: 'attempt-cap' })]);
  assert.equal(jobDetail(stuck, notLive).needsYou.retryable, true);
  for (const other of [m2([needsYou('question', { question: 'q' })]), m2([needsYou('ready-to-try')]), m2([needsYou('folder-changed', { text: 't' })])]) {
    assert.equal(jobDetail(other, notLive).needsYou.retryable, false, other.reason);
  }
  const retried = m2([start('a1', 'spec'), failed, needsYou('stuck', { phase: 'spec', task: null, why: 'attempt-cap' }),
    { type: 'job-retried', needsYouSeq: stuck.needsYouSeq, phase: 'spec', task: null, fromAttemptId: 'a1', handoff: null, note: null }, start('a2', 'spec')]);
  assert.deepEqual(jobDetail(retried, notLive).attempts.map((a) => [a.attemptId, a.retried]), [['a1', true], ['a2', false]]);
});

const troubleshooting = () => {
  const pipeline = [
    { phase: 'investigate', kind: 'author', role: 'investigator', inputs: ['idea'], outputs: ['diagnosis', 'tasks'] },
    { phase: 'diagnosis-review', kind: 'review', role: 'diagnosis-reviewer', author: 'investigator', target: 'diagnosis', inputs: ['tasks'], maxRounds: 3 },
    { phase: 'fix', kind: 'per-task', role: 'fixer', taskReview: 'fix-reviewer', inputs: ['diagnosis', 'tasks'] },
    { phase: 'verify', kind: 'author', role: 'verifier-tester', inputs: ['diagnosis', 'tasks'], outputs: ['testReport'], test: true },
    { phase: 'accept', kind: 'human', inputs: ['testReport'] },
  ];
  const artifacts = { diagnosis: 'docs/jobs/x/diagnosis.md', tasks: 'docs/jobs/x/tasks.json', testReport: 'docs/jobs/x/test-report.md' };
  const workflow = { id: 'troubleshooting', name: 'Troubleshooting', source: 'built-in', file: '/w/troubleshooting.json' };
  return { pipeline, artifacts, workflow };
};
const ended = (attemptId, outcome = 'done', reason = null) => ({ type: 'attempt-ended', attemptId, outcome, reason });

test('artifactWriters attributes a revised diagnosis to the review fix round', () => {
  const job = deriveJob(stamp([
    ...provisionedEvents(troubleshooting()),
    start('i1', 'investigate'), ended('i1'), phaseDone('investigate'),
    start('r1', 'diagnosis-review', { purpose: 'review', round: 1 }), ended('r1'),
    start('f1', 'diagnosis-review', { purpose: 'fix', round: 1 }), ended('f1'),
    start('r2', 'diagnosis-review', { purpose: 'review', round: 2 }),
  ]));
  const writers = artifactWriters(job);
  assert.deepEqual(writers.get('diagnosis'), { attemptId: 'f1', phase: 'diagnosis-review', task: null });
  assert.deepEqual(writers.get('tasks'), { attemptId: 'f1', phase: 'diagnosis-review', task: null });
  assert.deepEqual(writers.get('review:diagnosis-review:1'), { attemptId: 'r1', phase: 'diagnosis-review', task: null });
  assert.deepEqual(writers.get('response:diagnosis-review:1'), { attemptId: 'f1', phase: 'diagnosis-review', task: null });
  assert.deepEqual(writers.get('review:diagnosis-review:2'), { attemptId: 'r2', phase: 'diagnosis-review', task: null });
  assert.equal(artifactWriterEnded(job, 'diagnosis'), true);
  assert.equal(artifactWriterEnded(job, 'review:diagnosis-review:2'), false, 'r2 is still running');
  assert.equal(artifactWriterEnded(job, 'testReport'), false, 'nothing wrote it');
});

test('artifactWriters covers per-task attempts and the test phase', () => {
  const job = deriveJob(stamp([
    ...provisionedEvents(troubleshooting()),
    start('i1', 'investigate'), ended('i1'), phaseDone('investigate'), phaseDone('diagnosis-review'),
    start('x1', 'fix', { task: 'T1', purpose: 'implement' }), ended('x1'),
    start('x2', 'fix', { task: 'T1', purpose: 'task-review', round: 1 }), ended('x2'),
    start('x3', 'fix', { task: 'T1', purpose: 'fix', round: 1 }), ended('x3'),
    start('v1', 'verify', { purpose: 'test' }),
  ]));
  const writers = artifactWriters(job);
  assert.equal(writers.get('report:T1').attemptId, 'x3');
  assert.deepEqual(writers.get('taskReview:T1:1'), { attemptId: 'x2', phase: 'fix', task: 'T1' });
  assert.equal(writers.get('testReport').attemptId, 'v1');
  assert.equal(writers.get('diagnosis').attemptId, 'i1', 'a per-task fix does not revise the diagnosis');
});

test('a gated attempt writes nothing', () => {
  const gated = (attemptId) => ended(attemptId, 'failed', 'folder-changed');
  const job = deriveJob(stamp([
    ...provisionedEvents(troubleshooting()),
    start('i1', 'investigate'), ended('i1'), phaseDone('investigate'),
    start('r1', 'diagnosis-review', { purpose: 'review', round: 1 }), ended('r1'),
    start('f1', 'diagnosis-review', { purpose: 'fix', round: 1 }), gated('f1'),
  ]));
  const writers = artifactWriters(job);
  assert.equal(writers.get('diagnosis').attemptId, 'i1');
  assert.equal(writers.has('response:diagnosis-review:1'), false);
  assert.ok(![...writers.values()].some((w) => w.attemptId === 'f1'));
});

test('the legacy brief is attributed to the brainstorm phase', () => {
  const brainstorming = (brainstormOutputs) => [
    { phase: 'brainstorm', kind: 'brainstorm', role: 'brainstormer', inputs: ['idea'], ...brainstormOutputs },
    { phase: 'spec', kind: 'author', role: 'spec-writer', inputs: ['brief'], outputs: ['spec'] },
    { phase: 'accept', kind: 'human', inputs: ['spec'] },
  ];
  const events = [
    start('b1', 'brainstorm', { purpose: 'ask' }), ended('b1'),
    start('b2', 'brainstorm', { role: 'stand-in', purpose: 'answer' }), ended('b2'),
    start('b3', 'brainstorm', { purpose: 'ask' }), ended('b3'),
    start('b4', 'brainstorm', { role: 'stand-in', purpose: 'answer' }), ended('b4'),
    phaseDone('brainstorm'), start('s1', 'spec'),
  ];
  for (const outputs of [{ outputs: ['brief'] }, {}]) {
    const job = deriveJob(stamp([...provisionedEvents({ pipeline: brainstorming(outputs) }), ...events]));
    assert.equal(job.workflow, null);
    assert.ok(artifactKeys(job).includes('brief'));
    assert.deepEqual(artifactWriters(job).get('brief'), { attemptId: 'b3', phase: 'brainstorm', task: null }, JSON.stringify(outputs));
    assert.equal(artifactWriters(job).get('spec').attemptId, 's1');
  }
});

const fin = (byModel, over = {}) => {
  const costs = Object.values(byModel).map((m) => m.costUsd);
  const known = costs.reduce((sum, c) => sum + (c ?? 0), 0);
  const unpriced = Object.entries(byModel).filter(([, m]) => m.costUsd === null).map(([k]) => k);
  return { state: 'final', knownCostUsd: known, tokens: { total: 0 }, byModel, unpricedModels: unpriced, complete: unpriced.length === 0, claudeSessionId: 'c', ...over };
};
const spendJob = () => m2([
  start('a1', 'spec'), { type: 'attempt-ended', attemptId: 'a1', outcome: 'done', summary: 'S', reason: 'R', verdict: 'v', findings: [1, 2], commits: ['c1'], question: 'Q' },
  start('t1', 'implement', { task: 'T1', purpose: 'implement', model: 'x' }), done('t1'),
  start('t2', 'implement', { task: 'T1', purpose: 'fix', round: 1 }), done('t2'),
]);
const withUsage = (map) => ({ isLive: () => false, usageFor: (a) => map[a.attemptId] ?? null });

test('jobDetail exposes attempt result fields', () => {
  const [a] = jobDetail(spendJob(), notLive).attempts;
  assert.equal(a.summary, 'S');
  assert.equal(a.reason, 'R');
  assert.equal(a.verdict, 'v');
  assert.equal(a.findingsCount, 2);
  assert.equal(a.question, 'Q');
  assert.equal(a.commits, 1);
  assert.equal(typeof a.durationMs, 'number');
  assert.equal(a.durationMs, a.endedAt - a.startedAt);
});

test('jobDetail sums known spend by phase, task and model', () => {
  const spend = jobDetail(spendJob(), withUsage({
    a1: fin({ opus: { costUsd: 1, tokens: 100 } }),
    t1: fin({ opus: { costUsd: 0.5, tokens: 50 }, haiku: { costUsd: 0.25, tokens: 5 } }),
    t2: fin({ haiku: { costUsd: 0.25, tokens: 5 } }),
  })).spend;
  assert.deepEqual(spend.total, { usd: 2, complete: true });
  assert.deepEqual(spend.workers, { usd: 2, complete: true });
  assert.deepEqual(spend.router, { usd: null, complete: true });
  assert.deepEqual(spend.byPhase, [
    { phase: 'spec', task: null, attempts: 1, usd: 1, complete: true },
    { phase: 'implement', task: 'T1', attempts: 2, usd: 1, complete: true },
  ]);
  assert.deepEqual(spend.byTask, [{ task: 'T1', usd: 1, complete: true }]);
  assert.deepEqual(spend.byModel, [
    { model: 'opus', source: 'worker', tokens: 150, usd: 1.5, complete: true },
    { model: 'haiku', source: 'worker', tokens: 10, usd: 0.5, complete: true },
  ]);
  assert.equal(spend.complete, true);
});

test('jobDetail with no usage marks spend incomplete and never sums null', () => {
  const d = jobDetail(spendJob(), notLive);
  assert.deepEqual(d.spend.total, { usd: null, complete: false });
  assert.equal(d.spend.complete, false);
  assert.deepEqual(d.attempts[0].cost, { usd: null, complete: false });
  assert.equal(d.attempts[0].usage, null);
  assert.equal(d.attempts[0].usageNote, 'unavailable');
  const unknown = jobDetail(spendJob(), withUsage({ a1: { state: 'unknown', note: 'pruned' } })).attempts[0];
  assert.equal(unknown.usageNote, 'pruned');
  assert.equal(unknown.usage, null);
});

test('a partially priced attempt makes spend incomplete', () => {
  const map = { a1: fin({ opus: { costUsd: 1, tokens: 1 }, mystery: { costUsd: null, tokens: 2 } }), t1: fin({}), t2: fin({}) };
  const d = jobDetail(spendJob(), withUsage(map));
  assert.deepEqual(d.attempts[0].cost, { usd: 1, complete: false });
  assert.deepEqual(d.spend.total, { usd: 1, complete: false });
  assert.deepEqual(d.spend.byModel.find((m) => m.model === 'mystery'), { model: 'mystery', source: 'worker', tokens: 2, usd: null, complete: false });
});

test('an all unpriced attempt has usd null; a genuinely zero cost has usd 0 and is complete', () => {
  const unpriced = jobDetail(spendJob(), withUsage({ a1: fin({ mystery: { costUsd: null, tokens: 2 } }) })).attempts[0];
  assert.deepEqual(unpriced.cost, { usd: null, complete: false });
  const zero = jobDetail(spendJob(), withUsage({ a1: fin({ opus: { costUsd: 0, tokens: 0 } }) })).attempts[0];
  assert.deepEqual(zero.cost, { usd: 0, complete: true });
});

test('a router decision with usage null or costUsd null makes spend incomplete; a numeric one lands in byModel with source router', () => {
  const decided = (forAttemptId, model, usage) => ({ type: 'router-decided', forAttemptId, action: 'retry', ok: true, model, usage });
  const all = { a1: fin({ opus: { costUsd: 1, tokens: 1 } }) };
  const numeric = m2([start('a1', 'spec'), done('a1'), decided('a1', 'haiku', { costUsd: 0.1, totalInputTokens: 10, outputTokens: 2 })]);
  const ok = jobDetail(numeric, withUsage(all)).spend;
  assert.deepEqual(ok.router, { usd: 0.1, complete: true });
  assert.deepEqual(ok.byModel.at(-1), { model: 'haiku', source: 'router', tokens: 12, usd: 0.1, complete: true });
  assert.equal(ok.total.usd, 1.1);
  for (const usage of [null, { costUsd: null }]) {
    const bad = jobDetail(m2([start('a1', 'spec'), done('a1'), decided('a1', 'haiku', usage)]), withUsage(all)).spend;
    assert.deepEqual(bad.router, { usd: null, complete: false });
    assert.equal(bad.complete, false);
    assert.equal(bad.total.usd, 1);
  }
  const two = m2([start('a1', 'spec'), done('a1'), decided('a1', 'haiku', { costUsd: 0.1 }), start('a2', 'spec'), done('a2'), decided('a2', 'sonnet', { costUsd: 0.2 })]);
  const routers = jobDetail(two, withUsage({})).spend.byModel.filter((m) => m.source === 'router');
  assert.deepEqual(routers.map((m) => [m.model, m.usd]), [['haiku', 0.1], ['sonnet', 0.2]]);
});

test('a gated attempt does not make spend incomplete', () => {
  const job = m2([
    start('a1', 'spec'), done('a1'),
    start('g1', 'spec-review', { purpose: 'review', round: 1 }), { type: 'attempt-ended', attemptId: 'g1', outcome: 'failed', reason: 'folder-changed' },
  ]);
  const d = jobDetail(job, withUsage({ a1: fin({ opus: { costUsd: 1, tokens: 1 } }) }));
  assert.deepEqual(d.spend.total, { usd: 1, complete: true });
  assert.equal(d.spend.byPhase.length, 1);
  const gated = d.attempts.find((a) => a.attemptId === 'g1');
  assert.equal(gated.usageNote, null);
  assert.equal(gated.usage, null);
});

test('pruned history keeps final spend but disables Inspect', () => {
  const job = spendJob();
  const usage = { a1: fin({ opus: { costUsd: 1, tokens: 1 } }) };
  const d = jobDetail(job, { usageFor: (a) => usage[a.attemptId] ?? null, transcriptFor: () => ({ available: false, claudeSessionId: 'c', cwd: null }) });
  assert.equal(d.attempts[0].transcript.available, false);
  assert.deepEqual(d.attempts[0].cost, { usd: 1, complete: true });
  const kept = jobDetail(job, { transcriptFor: () => ({ available: true, claudeSessionId: 'c', cwd: '/w' }) });
  assert.equal(kept.attempts[0].transcript.available, true);
});

test('jobDetail artifacts carry phase, task and state', () => {
  const job = deriveJob(stamp([
    ...provisionedEvents(troubleshooting()),
    start('i1', 'investigate'), ended('i1'), phaseDone('investigate'), phaseDone('diagnosis-review'),
    start('x1', 'fix', { task: 'T1', purpose: 'implement' }), ended('x1'),
  ]));
  const states = new Map([['diagnosis', 'snapshot'], ['report:T1', 'workspace']]);
  const artifacts = jobDetail(job, { artifactStates: states }).artifacts;
  assert.deepEqual(artifacts.find((a) => a.key === 'diagnosis'), { key: 'diagnosis', label: 'diagnosis', phase: 'investigate', task: null, state: 'snapshot' });
  assert.deepEqual(artifacts.find((a) => a.key === 'report:T1'), { key: 'report:T1', label: 'report:T1', phase: 'fix', task: 'T1', state: 'workspace' });
  assert.equal(artifacts.find((a) => a.key === 'tasks').state, null);
});

test('artifactWriterEnded is true only for a writer that ended done', () => {
  for (const [outcome, expected] of [['done', true], ['failed', false], ['stopped', false], ['question', false], ['interrupted', false]]) {
    const job = deriveJob(stamp([...provisionedEvents(troubleshooting()), start('i1', 'investigate'), ended('i1', outcome)]));
    assert.equal(artifactWriterEnded(job, 'diagnosis'), expected, outcome);
  }
});

test('each router decision in the detail carries its model and cost, null when usage or costUsd is missing', () => {
  const decided = (usage) => ({ type: 'router-decided', forAttemptId: 'a1', action: 'retry', ok: true, model: 'haiku', usage });
  const router = (usage) => jobDetail(m2([start('a1', 'spec'), done('a1'), decided(usage)]), withUsage({})).router.decisions[0];
  assert.deepEqual([router({ costUsd: 0.1 }).model, router({ costUsd: 0.1 }).cost], ['haiku', { usd: 0.1, complete: true }]);
  assert.deepEqual(router(null).cost, { usd: null, complete: false });
  assert.deepEqual(router({ costUsd: null }).cost, { usd: null, complete: false });
});

test('jobDetail suggests the final branch only when ready to try', () => {
  const tasks = { type: 'tasks-loaded', tasks: [{ id: 't1', title: 'Fix the crash' }] };
  const over = { branchTemplate: 'bugfix/{ticket}-{description}', idea: 'Fix #170001 crash' };
  const detail = jobDetail(m2([tasks, needsYou('ready-to-try')], over), notLive);
  assert.equal(detail.branchSuggestion, 'bugfix/170001-fix-the-crash');
  assert.equal(detail.finalBranch, null);
  assert.equal(jobDetail(m2([tasks], over), notLive).branchSuggestion, null);
});

const featureWorkflow = JSON.parse(await fs.readFile(new URL('../workflows/feature.json', import.meta.url), 'utf8'));
const featureJob = (events = []) => deriveJob(stamp([
  ...provisionedEvents({ pipeline: featureWorkflow.phases, workflow: { id: 'feature', name: 'Feature' }, artifacts: featureWorkflow.artifacts, artifactRoot: 'ledger' }),
  ...events,
]));
const ready = { type: 'needs-you', reason: 'ready-to-try', detail: { phase: 'accept' } };
const BASE = provisionedEvents().length;
const given = (log, round) => ({ type: 'feedback-given', round, forNeedsYouSeq: BASE + log.length, text: `feedback ${round}`, triageModel: { model: 'm', effort: null, maxTurns: 20 }, baseline: {}, pendingChanges: {} });
const routedTo = (round, route, attemptId = `tri${round}`) => ({ type: 'feedback-routed', round, attemptId, route });
const endedWith = (attemptId, over = {}) => ({ type: 'attempt-ended', attemptId, outcome: 'done', ...over });
const inRound = (feedbackRound, over = {}) => ({ feedbackRound, ...over });

// Round 1 is a routed subplan: triage, plan, plan review, one tester, back to ready-to-try.
const subplanRound = () => {
  const log = [ready];
  log.push(given(log, 1));
  log.push(start('tri1', 'accept', inRound(1, { role: 'triage', purpose: 'triage' })));
  log.push(endedWith('tri1', { triage: { route: 'subplan', summary: 'needs a sub-plan', requirementChanges: ['add X'], idea: 'the idea' } }));
  log.push(routedTo(1, 'subplan'));
  log.push(start('p1', 'plan', inRound(1, { role: 'planner', purpose: 'feedback-plan' })), endedWith('p1'));
  log.push(start('rv1', 'plan-review', inRound(1, { purpose: 'review', round: 1 })), endedWith('rv1'));
  log.push(start('t1', 'test', inRound(1, { role: 'tester', purpose: 'test', reportOrdinal: 1 })), endedWith('t1'));
  log.push(ready);
  return log;
};

test('round keys do not collide across rounds', () => {
  const log = [ready, start('orig', 'plan-review', { purpose: 'review', round: 1 }), endedWith('orig')];
  log.push(given(log, 1), start('r1', 'plan-review', inRound(1, { purpose: 'review', round: 1 })), endedWith('r1'), routedTo(1, 'separate'));
  log.push(given(log, 2), start('r2', 'plan-review', inRound(2, { purpose: 'review', round: 1 })), endedWith('r2'));
  const job = featureJob(log);
  const keys = artifactKeys(job);
  for (const k of ['review:plan-review:1', 'feedback:1:review:plan-review:1', 'feedback:2:review:plan-review:1']) assert.ok(keys.includes(k), k);
  const writers = artifactWriters(job);
  assert.equal(writers.get('review:plan-review:1').attemptId, 'orig');
  assert.equal(writers.get('feedback:1:review:plan-review:1').attemptId, 'r1');
  assert.equal(writers.get('feedback:2:review:plan-review:1').attemptId, 'r2');
});

test('round planner writes only round keys', () => {
  const job = featureJob([start('p0', 'plan', { role: 'planner' }), endedWith('p0'), ...subplanRound()]);
  const writers = artifactWriters(job);
  assert.equal(writers.get('plan').attemptId, 'p0');
  assert.equal(writers.get('tasks').attemptId, 'p0');
  assert.equal(writers.get('feedback:1:out:plan').attemptId, 'p1');
  assert.equal(writers.get('feedback:1:out:tasks').attemptId, 'p1');
});

test('a round plan review fix writes the round response and the round outputs', () => {
  const log = [ready];
  log.push(given(log, 1), start('f1', 'plan-review', inRound(1, { purpose: 'fix', round: 1 })), endedWith('f1'));
  const writers = artifactWriters(featureJob(log));
  assert.equal(writers.get('feedback:1:response:plan-review:1').attemptId, 'f1');
  assert.equal(writers.get('feedback:1:out:plan').attemptId, 'f1');
  assert.equal(writers.has('response:plan-review:1'), false);
});

test('triage writes feedback:N:triage', () => {
  const job = featureJob(subplanRound());
  assert.deepEqual(artifactWriters(job).get('feedback:1:triage'), { attemptId: 'tri1', phase: 'accept', task: null });
  assert.ok(artifactKeys(job).includes('feedback:1:triage'));
});

test('round test keys use the report ordinal, not the cap counter', () => {
  const log = [ready];
  log.push(given(log, 1));
  log.push(start('t1', 'test', inRound(1, { role: 'tester', purpose: 'test', n: 1, reportOrdinal: 1 })), endedWith('t1', { outcome: 'failed' }));
  log.push(start('t2', 'test', inRound(1, { role: 'tester', purpose: 'test', n: 1, reportOrdinal: 2 })), endedWith('t2'));
  const job = featureJob(log);
  const writers = artifactWriters(job);
  assert.equal(writers.get('feedback:1:test:testReport:1').attemptId, 't1');
  assert.equal(writers.get('feedback:1:test:testReport:2').attemptId, 't2');
  assert.equal(writers.get('feedback:1:test:testReport').attemptId, 't2');
  assert.equal(writers.get('testReport'), undefined);
  assert.deepEqual(artifactKeys(job).filter((k) => k.startsWith('feedback:1:test')).sort(), ['feedback:1:test:testReport', 'feedback:1:test:testReport:1', 'feedback:1:test:testReport:2']);
});

test('the round test alias waits for a done tester', () => {
  const log = [ready];
  log.push(given(log, 1), start('t1', 'test', inRound(1, { role: 'tester', purpose: 'test', reportOrdinal: 1 })), endedWith('t1', { outcome: 'failed' }));
  const job = featureJob(log);
  assert.equal(artifactWriters(job).has('feedback:1:test:testReport'), false);
  assert.equal(artifactPath(job, 'feedback:1:test:testReport'), null);
});

test('artifactPath resolves round keys', () => {
  const job = featureJob([...subplanRound(), start('t2', 'test', inRound(1, { role: 'tester', purpose: 'test', reportOrdinal: 2 })), endedWith('t2')]);
  const dir = '.superpowers/superagent/j1/artifacts/feedback/round-1';
  assert.equal(artifactPath(job, 'feedback:1:triage'), `${dir}/triage.md`);
  assert.equal(artifactPath(job, 'feedback:1:out:plan'), `${dir}/outputs/plan.md`);
  assert.equal(artifactPath(job, 'feedback:1:out:tasks'), `${dir}/outputs/tasks.json`);
  assert.equal(artifactPath(job, 'feedback:1:test:testReport:1'), `${dir}/tests/testReport-1.md`);
  assert.equal(artifactPath(job, 'feedback:1:test:testReport:2'), `${dir}/tests/testReport-2.md`);
  assert.equal(artifactPath(job, 'feedback:1:test:testReport'), `${dir}/tests/testReport-2.md`);
  const paths = reviewPaths(job, { phase: 'plan-review', round: 1, feedbackRound: 1 });
  assert.equal(artifactPath(job, 'feedback:1:review:plan-review:1'), paths.review);
  assert.equal(artifactPath(job, 'feedback:1:response:plan-review:1'), paths.response);
  for (const bad of ['feedback:2:triage', 'feedback:0:triage', 'feedback:1:out:spec', 'feedback:1:out:nope', 'feedback:1:test:nope:1', 'feedback:1:test:testReport:0',
    'feedback:1:review:nope:1', 'feedback:1:review:plan-review', 'feedback:1:bogus', 'feedback:1', 'feedback:x:triage', 'feedback:1:triage:extra']) {
    assert.equal(artifactPath(job, bad), null, bad);
  }
});

test('jobDetail carries feedback rounds and links', () => {
  const before = featureJob([ready]);
  assert.deepEqual(jobDetail(before, notLive).readyInputs, ['testReport']);
  assert.deepEqual(jobDetail(before, notLive).feedbackRounds, []);
  const job = featureJob(subplanRound());
  const detail = jobDetail(job, notLive);
  assert.deepEqual(detail.feedbackRounds, [{ round: 1, text: 'feedback 1', route: 'subplan', summary: 'needs a sub-plan', requirementChanges: ['add X'], idea: 'the idea', at: job.feedbackRounds[0].at }]);
  assert.deepEqual(detail.readyInputs, ['feedback:1:triage', 'feedback:1:test:testReport']);
  assert.deepEqual(detail.attempts.map((a) => [a.attemptId, a.feedbackRound]), [['tri1', 1], ['p1', 1], ['rv1', 1], ['t1', 1]]);
});

test('a separate round links its triage and keeps the older report', () => {
  const log = [start('t0', 'test', { role: 'tester', purpose: 'test' }), endedWith('t0'), ready];
  log.push(given(log, 1), start('tri1', 'accept', inRound(1, { role: 'triage', purpose: 'triage' })), endedWith('tri1', { triage: { route: 'separate', summary: 's', requirementChanges: [], idea: 'i' } }), routedTo(1, 'separate'));
  assert.deepEqual(jobDetail(featureJob(log), notLive).readyInputs, ['feedback:1:triage', 'testReport']);
});

test('after a separate round the box links the latest earlier round report', () => {
  const log = [ready];
  log.push(given(log, 1), start('tri1', 'accept', inRound(1, { role: 'triage', purpose: 'triage' })), endedWith('tri1', { triage: { route: 'fix', summary: 'f', requirementChanges: [] } }), routedTo(1, 'fix'));
  log.push(start('t1', 'test', inRound(1, { role: 'tester', purpose: 'test', reportOrdinal: 1 })), endedWith('t1'), ready);
  log.push(given(log, 2), start('tri2', 'accept', inRound(2, { role: 'triage', purpose: 'triage' })), endedWith('tri2', { triage: { route: 'separate', summary: 's', requirementChanges: [], idea: 'i' } }), routedTo(2, 'separate'));
  assert.deepEqual(jobDetail(featureJob(log), notLive).readyInputs, ['feedback:2:triage', 'feedback:1:test:testReport']);
});

test('canGiveFeedback is false for a legacy job and for a running job', () => {
  assert.equal(jobDetail(featureJob([ready]), notLive).canGiveFeedback, true);
  assert.equal(jobDetail(featureJob([]), notLive).canGiveFeedback, false);
  const legacy = deriveJob(stamp([...provisionedEvents({ pipeline: featureWorkflow.phases, workflow: { id: 'feature', name: 'Feature' }, artifacts: featureWorkflow.artifacts }), ready]));
  assert.equal(jobDetail(legacy, notLive).canGiveFeedback, false);
});

test('review artifacts from two checkpoint rounds are separate chips and snapshots', async () => {
  const worktree = await tempDir('sa-vm-checkpoint-');
  const c1 = { checkpointRound: 1 };
  const job = deriveJob(stamp([
    ...provisionedEvents({ pipeline: MILESTONE_2_PIPELINE, artifactRoot: 'ledger' }).map((e) => (e.type === 'worktree-created' ? { ...e, worktree } : e)),
    start('r0', 'spec-review', { purpose: 'review', round: 1 }), done('r0'),
    start('x0', 'spec-review', { purpose: 'fix', round: 1 }), done('x0'),
    start('r1', 'spec-review', { purpose: 'review', round: 1, ...c1 }), done('r1'),
    start('x1', 'spec-review', { purpose: 'fix', round: 1, ...c1 }), done('x1'),
    start('v1', 'spec-review', { purpose: 'verify', ...c1 }), done('v1'),
    start('i1', 'implement', { purpose: 'implement', task: 'T1', ...c1 }), done('i1'),
  ]));
  const keys = artifactKeys(job);
  for (const k of ['review:spec-review:1', 'response:spec-review:1', 'review:spec-review:c1:1', 'response:spec-review:c1:1', 'verify:spec-review:c1', 'report:T1']) assert.ok(keys.includes(k), k);
  assert.equal(keys.includes('verify:spec-review'), false);
  const writers = artifactWriters(job);
  assert.deepEqual(['review:spec-review:1', 'review:spec-review:c1:1', 'response:spec-review:c1:1', 'verify:spec-review:c1', 'report:T1'].map((k) => writers.get(k).attemptId), ['r0', 'r1', 'x1', 'v1', 'i1']);

  const paths = (round) => reviewPaths(job, { phase: 'spec-review', round, checkpointRound: 1 });
  assert.equal(artifactPath(job, 'review:spec-review:c1:1'), paths(1).review);
  assert.equal(artifactPath(job, 'response:spec-review:c1:1'), paths(1).response);
  assert.equal(artifactPath(job, 'verify:spec-review:c1'), paths(null).verify);
  assert.equal(artifactPath(job, 'verify:spec-review:c1:2'), paths(2).verify);
  assert.notEqual(artifactPath(job, 'review:spec-review:c1:1'), artifactPath(job, 'review:spec-review:1'));
  for (const bad of ['review:spec-review:c1', 'review:spec-review:c0:1', 'review:spec-review:cx:1', 'review:spec-review:c1:c1:1', 'report:T1:c1', 'taskReview:T1:c1:1', 'review:spec-review:1:c1']) {
    assert.equal(artifactPath(job, bad), null, bad);
  }

  for (const [key, text] of [['review:spec-review:1', '# first\n'], ['review:spec-review:c1:1', '# after feedback\n']]) {
    const file = path.join(worktree, ...artifactPath(job, key).split('/'));
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text);
  }
  const snapshotDir = path.join(worktree, 'snapshots');
  for (const key of ['review:spec-review:1', 'review:spec-review:c1:1']) assert.equal(await snapshotArtifact(job, key, { snapshotDir }), 'copied');
  const names = (await fs.readdir(snapshotDir)).sort();
  assert.deepEqual(names, ['review:spec-review:1', 'review:spec-review:c1:1'].map(encodeURIComponent).sort());
  assert.equal(await fs.readFile(path.join(snapshotDir, encodeURIComponent('review:spec-review:c1:1')), 'utf8'), '# after feedback\n');
});

const withCheckpoint = (feedback = true, over = {}) => ({ ...m2([start('a1', 'spec'), done('a1')], over), state: 'needs-you', reason: 'checkpoint', needsYouSeq: 9, detail: { phase: 'spec', visit: 1, feedback, artifacts: ['spec'] }, checkpoint: { phase: 'spec', visit: 1, feedback } });

test('a checkpoint needs-you is typed, keyed by seq and lists its actions', () => {
  const job = withCheckpoint();
  assert.equal(jobSummary(job).needsYou, 'checkpoint');
  const view = jobDetail(job, notLive).needsYou;
  assert.equal(view.type, 'checkpoint');
  assert.equal(view.key, `superagent:${job.jobId}:9`);
  assert.deepEqual(view.checkpoint, { phase: 'spec', stage: 'spec', visit: 1, feedback: true, artifacts: ['spec'] });
  assert.deepEqual(view.actions, { continue: true, feedback: true });
  assert.equal(view.answerable, false);
  assert.equal(view.retryable, false);
  assert.equal(view.text, '"Add hello" finished spec: continue or send feedback');
  const plain = jobDetail(withCheckpoint(false), notLive).needsYou;
  assert.deepEqual(plain.actions, { continue: true, feedback: false });
  assert.equal(plain.text, '"Add hello" finished spec: continue when ready');
});

test('the timeline marks the checkpoint phase waiting', () => {
  const job = withCheckpoint();
  const status = Object.fromEntries(jobDetail(job, notLive).phases.map((p) => [p.phase, p.status]));
  assert.equal(status.spec, 'waiting');
  assert.equal(status['spec-review'], 'todo');
  assert.equal(Object.values(status).filter((s) => s === 'waiting').length, 1);
});

test('a job stopped while a checkpoint is set shows no waiting chip', () => {
  const job = { ...withCheckpoint(), state: 'stopped', reason: 'stopped' };
  const chips = jobDetail(job, notLive).phases;
  assert.equal(chips.filter((p) => p.status === 'waiting').length, 0);
});

test('a review-phase checkpoint names its stage by the first phase, in the view and the copy', () => {
  const job = { ...withCheckpoint(true), detail: { phase: 'spec-review', visit: 1, feedback: true, artifacts: [] }, checkpoint: { phase: 'spec-review', visit: 1, feedback: true } };
  const view = jobDetail(job, notLive).needsYou;
  assert.equal(view.checkpoint.stage, 'spec');
  assert.equal(view.checkpoint.phase, 'spec-review');
  assert.equal(view.text, '"Add hello" finished spec: continue or send feedback');
  assert.equal(superagentNotifications([job])[0].message, view.text);
});

const liveStart = (over = {}) => start('a1', 'spec', { live: true, ...over });

test('your turn appears only once the live attempt has a session', () => {
  const before = m2([liveStart()]);
  assert.equal(jobDetail(before, notLive).yourTurn, null);
  const job = m2([liveStart(), { type: 'attempt-session', attemptId: 'a1', sessionId: 's1' }]);
  const turn = jobDetail(job, notLive).yourTurn;
  assert.deepEqual(turn, { key: null, attemptId: 'a1', phase: 'spec', sessionId: 's1', reason: 'creative', requestReason: null, handedOver: false, status: 'working', waiting: false, waitId: null, requests: [], companion: null, text: '"Add hello": your turn in spec' });
  const waiting = jobDetail(job, { ...notLive, liveTurn: { status: 'reply', waitId: 't:3', requests: [] } }).yourTurn;
  assert.equal(waiting.key, `superagent:${job.jobId}:live:a1:t:3`);
  assert.equal(waiting.waiting, true);
  assert.equal(waiting.waitId, 't:3');
  assert.equal(jobDetail(job, notLive).attempts[0].liveChat, true);
  const ended = m2([liveStart(), { type: 'attempt-session', attemptId: 'a1', sessionId: 's1' }, done('a1')]);
  assert.equal(jobDetail(ended, notLive).yourTurn, null);
  const requested = m2([start('a1', 'spec'), { type: 'attempt-session', attemptId: 'a1', sessionId: 's1' }, { type: 'attempt-live', attemptId: 'a1', reason: 'need a call' }]);
  const asked = jobDetail(requested, notLive).yourTurn;
  assert.equal(asked.reason, 'requested');
  assert.equal(asked.requestReason, 'need a call');
  assert.equal(asked.text, '"Add hello": your turn in spec (need a call)');
});

test('the summary carries the recorded mode', () => {
  assert.equal(jobSummary(m2([])).mode, 'automatic');
  assert.equal(jobSummary({ ...m2([]), mode: 'guided' }).mode, 'guided');
  assert.equal(jobSummary({ ...m2([]), mode: 'weird' }).mode, 'weird');
});

const atCheckpoint = (events, phase, checkpointRounds) => ({ ...m2(events), state: 'needs-you', reason: 'checkpoint', checkpoint: { phase, visit: 2, feedback: true }, checkpointRounds });
const unchangedRevise = [start('a1', 'spec'), done('a1'), start('a2', 'spec', { checkpointRound: 1 }), { ...done('a2'), unchanged: 'nothing to change' }];

test("lastUnchanged is the unchanged text of the checkpoint stage's latest revise in its current round", () => {
  assert.equal(jobDetail(atCheckpoint(unchangedRevise, 'spec-review', { spec: 1, 'spec-review': 1 }), notLive).lastUnchanged, 'nothing to change');
  assert.equal(jobDetail(m2([]), notLive).lastUnchanged, null);
});

test("lastUnchanged: a later stage's checkpoint does not show an earlier stage's reason", () => {
  const job = atCheckpoint([...unchangedRevise, start('a3', 'plan'), done('a3')], 'plan-review', { spec: 1, 'spec-review': 1 });
  assert.equal(jobDetail(job, notLive).lastUnchanged, null);
});

test('lastUnchanged: a later revise of the same stage that changed something clears it', () => {
  const job = atCheckpoint([...unchangedRevise, start('a3', 'spec', { checkpointRound: 2 }), done('a3')], 'spec-review', { spec: 2, 'spec-review': 2 });
  assert.equal(jobDetail(job, notLive).lastUnchanged, null);
});

test('lastUnchanged is null with no checkpoint set', () => {
  const job = { ...m2(unchangedRevise), checkpointRounds: { spec: 1, 'spec-review': 1 } };
  assert.equal(job.checkpoint ?? null, null);
  assert.equal(jobDetail(job, notLive).lastUnchanged, null);
});

test('notifications include your-turn and checkpoint entries with action-aware copy', () => {
  const live = m2([liveStart(), { type: 'attempt-session', attemptId: 'a1', sessionId: 's1' }], { jobId: 'j1', slug: 'j1' });
  const noSession = m2([liveStart()], { jobId: 'j2', slug: 'j2' });
  const cp = { ...withCheckpoint(true, { jobId: 'j3', slug: 'j3' }) };
  const cpPlain = { ...withCheckpoint(false, { jobId: 'j4', slug: 'j4' }) };
  const checkpoints = [
    ['j3', 'checkpoint', 'superagent:j3:9', '"Add hello" finished spec: continue or send feedback'],
    ['j4', 'checkpoint', 'superagent:j4:9', '"Add hello" finished spec: continue when ready'],
  ];
  const shape = (entries) => entries.map((e) => [e.jobId, e.type, e.key, e.message]);
  assert.deepEqual(shape(superagentNotifications([live, noSession, cp, cpPlain])), checkpoints, 'a working live turn raises no entry');
  const liveTurnFor = (jobId) => (jobId === 'j1' || jobId === 'j2' ? { status: 'reply', waitId: 't:5', requests: [] } : null);
  const entries = superagentNotifications([live, noSession, cp, cpPlain], { liveTurnFor });
  assert.deepEqual(shape(entries), [
    ...checkpoints,
    ['j1', 'your-turn', 'superagent:j1:live:a1:t:5', '"Add hello": your turn in spec'],
  ]);
  assert.equal(entries[0].kind, 'superagent');
});

test('jobDetail carries commitTests and whether it can be changed', () => {
  const ledger = (extra = [], over = {}) => deriveJob(stamp([...provisionedEvents({ pipeline: MILESTONE_2_PIPELINE, artifactRoot: 'ledger', commitTests: false, ...over }), ...extra]));
  const running = jobDetail(ledger(), notLive);
  assert.deepEqual([running.commitTests, running.commitTestsEditable], [false, true]);
  const on = jobDetail(ledger([{ type: 'job-settings-changed', commitTests: true }]), notLive);
  assert.deepEqual([on.commitTests, on.commitTestsEditable], [true, true]);
  const legacy = jobDetail(m2([], { commitTests: false }), notLive);
  assert.deepEqual([legacy.commitTests, legacy.commitTestsEditable], [false, false]);
  const done = jobDetail(ledger([{ type: 'job-stopped' }]), notLive);
  assert.deepEqual([done.state, done.commitTestsEditable], ['stopped', false]);
  const provisioning = jobDetail(deriveJob(stamp([jobCreated({ artifactRoot: 'ledger' })])), notLive);
  assert.deepEqual([provisioning.state, provisioning.commitTestsEditable], ['provisioning', false]);
});

test('needsYou carries the test-file override offer or its refusal, and an overridden attempt is marked', () => {
  const payload = { summary: 'Did it.', artifacts: [], commits: [], outputs: {}, question: null, verdict: null, findings: null, verified: null, questions: null, answers: null, escalated: null, outcome: 'done', reason: null, signature: null };
  const rejected = (override) => ({ type: 'attempt-ended', attemptId: 'a1', outcome: 'failed', reason: 'invalid-result', detail: 'commit includes test files: tests/a.test.mjs', override });
  const stuckAt = { phase: 'spec', task: null, why: 'attempt-cap' };
  const ledger = { artifactRoot: 'ledger', commitTests: false };
  const offered = m2([start('a1', 'spec'), rejected({ payload, resultHash: 'h', heads: { primary: 'tip' } }), needsYou('stuck', stuckAt)], ledger);
  const view = jobDetail(offered, notLive);
  assert.deepEqual(view.needsYou.testOverride, { attemptId: 'a1', error: 'commit includes test files: tests/a.test.mjs' });
  assert.equal(view.needsYou.testOverrideRefused, null);
  assert.equal(view.attempts[0].overridden, false);

  const refused = jobDetail(m2([start('a1', 'spec'), rejected({ error: 'the worker published blocked; use Retry' }), needsYou('stuck', stuckAt)], ledger), notLive);
  assert.equal(refused.needsYou.testOverride, null);
  assert.equal(refused.needsYou.testOverrideRefused, 'the worker published blocked; use Retry');

  const plain = jobDetail(m2([start('a1', 'spec'), { type: 'attempt-ended', attemptId: 'a1', outcome: 'failed', reason: 'failed' }, needsYou('stuck', stuckAt)], ledger), notLive);
  assert.deepEqual([plain.needsYou.testOverride, plain.needsYou.testOverrideRefused], [null, null]);

  const accepted = m2([
    start('a1', 'spec'), rejected({ payload, resultHash: 'h', heads: { primary: 'tip' } }), needsYou('stuck', stuckAt),
    { type: 'job-settings-changed', commitTests: true }, { type: 'attempt-overridden', attemptId: 'a1', forNeedsYouSeq: offered.needsYouSeq },
  ], ledger);
  const after = jobDetail(accepted, notLive);
  assert.equal(after.needsYou, null);
  assert.deepEqual([after.attempts[0].outcome, after.attempts[0].overridden], ['done', true]);
});
