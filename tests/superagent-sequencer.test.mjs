import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { deriveJob } from '../src/superagent/store.js';
import { outcomeForResult } from '../src/superagent/results.js';
import * as sequencer from '../src/superagent/sequencer.js';
import { MILESTONE_2_PIPELINE, defaultConfig } from '../src/superagent/config.js';
import { ev, jobCreated, provisionedEvents, taskCreated } from './superagent-helpers.mjs';

const { attemptCap, attemptsFor, backoffMs, failureSignature, nextAction } = sequencer;
const { reviewLoop, pickTask, taskStatus, routeTestFailure, buildFixTask } = sequencer;

const T0 = 1_000_000;
const ctx = (over = {}) => ({ now: T0, liveSessions: 0, maxConcurrentSessions: 3, ...over });
const limits = jobCreated().limits;
const AUTHOR_EXTRAS = { purpose: 'author', round: null, final: false, taskDef: null, reviewFindings: null, contested: null, handoff: null, openQuestions: null, askedIds: null, liveChat: false, liveOnRequest: false };

const started = (id, n, over = {}) => ({ type: 'attempt-started', attemptId: id, phase: 'spec', task: null, role: 'spec-writer', model: 'claude-opus-5-5', n, recovery: n > 1, previousAttemptId: n > 1 ? `a${n - 1}` : null, dir: '/d', ...over });
const ended = (id, outcome, over = {}) => ({ type: 'attempt-ended', attemptId: id, outcome, ...over });
const build = (...events) => deriveJob([...provisionedEvents(), ...events].map((e, i) => ({ seq: i + 1, at: 1, ...e })));
const failedAt = (id, n, at, signature) => [started(id, n), ended(id, 'failed', { reason: 'no-result', signature, at })];

test('a fresh job launches attempt 1 of its first phase without a recovery note', () => {
  assert.deepEqual(nextAction(build(), ctx()), {
    type: 'launch', phase: 'spec', task: null, role: 'spec-writer', model: 'claude-opus-5-5', effort: null, maxTurns: 60, n: 1, recovery: false, previousAttemptId: null, ...AUTHOR_EXTRAS,
  });
});

test('a done attempt moves to the human phase, which needs the user', () => {
  const job = build(started('a1', 1), ended('a1', 'done'));
  assert.deepEqual(nextAction(job, ctx()), { type: 'needs-you', reason: 'ready-to-try', detail: { phase: 'accept' } });
});

test('a live attempt blocks any further launch', () => {
  assert.deepEqual(nextAction(build(started('a1', 1)), ctx()), { type: 'none' });
});

test('back-off is 1 minute after the first failure and 5 after the second', () => {
  const one = build(...failedAt('a1', 1, T0, 'sig-one'));
  assert.deepEqual(nextAction(one, ctx({ now: T0 + 59_999 })), { type: 'wait', until: T0 + 60_000, why: 'backoff' });
  const launch = nextAction(one, ctx({ now: T0 + 60_000 }));
  assert.equal(launch.type, 'launch');
  assert.equal(launch.n, 2);
  assert.equal(launch.recovery, true);
  assert.equal(launch.previousAttemptId, 'a1');
  const T1 = T0 + 100_000;
  const two = build(...failedAt('a1', 1, T0, 'sig-one'), ...failedAt('a2', 2, T1, 'sig-two'));
  assert.deepEqual(nextAction(two, ctx({ now: T1 + 1 })), { type: 'wait', until: T1 + 300_000, why: 'backoff' });
});

test('three consuming attempts reach the phase cap', () => {
  const job = build(...failedAt('a1', 1, T0, 's1'), ...failedAt('a2', 2, T0, 's2'), ...failedAt('a3', 3, T0, 's3'));
  const action = nextAction(job, ctx({ now: T0 + 10_000_000 }));
  assert.equal(action.type, 'needs-you');
  assert.equal(action.reason, 'stuck');
  assert.equal(action.detail.why, 'attempt-cap');
  assert.equal(action.detail.phase, 'spec');
  assert.equal(action.detail.signature, 's3');
});

test('the same failure signature twice stops retrying before the cap', () => {
  const sig = 'invalid-result|identity mismatch: attemptid';
  const job = build(...failedAt('a1', 1, T0, sig), ...failedAt('a2', 2, T0, sig));
  const action = nextAction(job, ctx({ now: T0 + 10_000_000 }));
  assert.equal(action.type, 'needs-you');
  assert.equal(action.reason, 'stuck');
  assert.equal(action.detail.why, 'repeated-error');
  assert.equal(action.detail.signature, sig);
});

test('interrupted and stopped attempts do not consume', () => {
  for (const outcome of ['interrupted', 'stopped']) {
    const job = build(started('a1', 1), ended('a1', outcome, { at: T0 }));
    assert.deepEqual(nextAction(job, ctx({ now: T0 })), {
      type: 'launch', phase: 'spec', task: null, role: 'spec-writer', model: 'claude-opus-5-5', effort: null, maxTurns: 60, n: 1, recovery: true, previousAttemptId: 'a1', ...AUTHOR_EXTRAS,
    });
  }
});

test('a question outcome asks the user', () => {
  const job = build(started('a1', 1), ended('a1', 'question', { question: 'Which DB?' }));
  assert.deepEqual(nextAction(job, ctx()), { type: 'needs-you', reason: 'question', detail: { attemptId: 'a1', question: 'Which DB?' } });
});

test('concurrency: no launch when live sessions are at the limit', () => {
  assert.deepEqual(nextAction(build(), ctx({ liveSessions: 3 })), { type: 'wait', until: null, why: 'concurrency' });
  assert.equal(nextAction(build(), ctx({ liveSessions: 2 })).type, 'launch');
});

test('a provisioning job launches nothing', () => {
  assert.deepEqual(nextAction(deriveJob([jobCreated()]), ctx()), { type: 'none' });
});

test('failure signatures are stable across addresses, hashes and counters', () => {
  assert.equal(failureSignature('failed', 'Error at 0x1f3a9c2d line 42\nmore'), 'failed|error at # line #');
  const same = [
    ['Error at 0x7ffe line 9', 'Error at 0x1f3a9c2d line 42'],
    ['commit 3f9a1c2 missing', 'commit 88ab12e0d missing'],
    ['attempt-12 timed out', 'attempt-7 timed out'],
  ];
  for (const [a, b] of same) assert.equal(failureSignature('failed', a), failureSignature('failed', b));
  assert.notEqual(failureSignature('failed', 'ENOENT spec.md'), failureSignature('failed', 'EACCES spec.md'));
  assert.equal(failureSignature('no-result'), 'no-result|');
});

test('helpers: attemptCap, attemptsFor and outcomeForResult', () => {
  assert.equal(attemptCap(limits, null), 3);
  assert.equal(attemptCap(limits, 'T1'), 2);
  assert.equal(backoffMs(limits, 1), 60_000);
  assert.equal(backoffMs(limits, 9), 300_000);
  const job = build(started('a1', 1), started('a2', 1, { task: 'T1' }));
  assert.deepEqual(attemptsFor(job, 'spec').map((a) => a.attemptId), ['a1']);
  assert.deepEqual(attemptsFor(job, 'spec', 'T1').map((a) => a.attemptId), ['a2']);
  assert.deepEqual(outcomeForResult({ status: 'done' }), { outcome: 'done' });
  const failed = outcomeForResult({ status: 'failed' });
  assert.equal(failed.reason, 'failed');
  assert.equal(typeof failed.signature, 'string');
  assert.deepEqual(outcomeForResult({ status: 'blocked', question: 'Q?' }), { outcome: 'question', question: 'Q?' });
  const blocked = outcomeForResult({ status: 'blocked' });
  assert.equal(blocked.reason, 'blocked');
  assert.equal(typeof blocked.signature, 'string');
});

// Plan 3: review loops, per-task selection, test-failure routing.

const MIN = 60_000;
const m2 = (...events) => deriveJob([...provisionedEvents({ pipeline: MILESTONE_2_PIPELINE }), ...events].map((e, i) => ({ seq: i + 1, at: 1, ...e })));
const upTo = (phaseId) => MILESTONE_2_PIPELINE.slice(0, MILESTONE_2_PIPELINE.findIndex((p) => p.phase === phaseId)).map((p) => ev.phaseCompleted(p.phase, 1));
const testPhase = MILESTONE_2_PIPELINE.find((p) => p.phase === 'test');

let nextId = 0;
// One attempt as events; `outcome: null` leaves it in flight. Anything not
// consumed by attempt-started goes onto attempt-ended.
function attempt({ purpose, round = null, final = false, outcome = 'done', phase = 'spec-review', task = null, id = `x${++nextId}`, ...ended }) {
  const started = { type: 'attempt-started', attemptId: id, phase, task, role: 'r', model: 'm', n: 1, purpose, round, final, dir: '/d' };
  return outcome == null ? [started] : [started, { type: 'attempt-ended', attemptId: id, outcome, at: T0, ...ended }];
}
const scope = (...specs) => attemptsFor(m2(...specs.flatMap(attempt)), 'spec-review');
const F = (id, severity = 'minor') => ({ id, severity, text: `${id} text` });
const rev = (round, verdict, findings = []) => ({ purpose: 'review', round, verdict, findings });
const trev = (round, verdict, findings = []) => ({ ...rev(round, verdict, findings), purpose: 'task-review' });
const fix = (round, dispositions = {}, final = false) => ({
  purpose: 'fix', round, final, findings: Object.entries(dispositions).map(([id, disposition]) => ({ ...F(id), disposition })),
});
const ver = (verified) => ({ purpose: 'verify', verified });
let nextSig = 0;
const fail = (purpose, round = null, signature = `sig-${++nextSig}`) => ({ purpose, round, outcome: 'failed', reason: 'failed', signature });
const L = (purpose, round, side, over = {}) => ({ type: 'launch', purpose, round, final: false, side, reviewFindings: null, contested: null, ...over });
const COMPLETE = { type: 'complete', unresolved: [], verification: [] };
const PHASE_LOOP = { initial: null, maxRounds: 3, failedCap: 3 };
const TASK_LOOP = { initial: 'implement', maxRounds: 2, failedCap: 2 };

test('reviewLoop: no attempts launches reviewer round 1; initial implement launches the initial attempt first', () => {
  assert.deepEqual(reviewLoop([], PHASE_LOOP), L('review', 1, 'reviewer'));
  assert.deepEqual(reviewLoop([], TASK_LOOP), L('implement', null, 'initial'));
  assert.deepEqual(reviewLoop(scope({ purpose: 'implement' }), TASK_LOOP), L('task-review', 1, 'reviewer'));
  assert.deepEqual(reviewLoop(scope({ purpose: 'implement' }), { ...TASK_LOOP, maxRounds: 0 }), COMPLETE);
});

test('reviewLoop: approve completes with no unresolved', () => {
  const attempts = scope(rev(1, 'changes', [F('b1', 'blocker')]), fix(1, { b1: 'fixed' }), rev(2, 'approve', [F('m1')]));
  assert.deepEqual(reviewLoop(attempts, PHASE_LOOP), COMPLETE);
});

test('reviewLoop: changes launches the author fix for the same round; after the fix launches reviewer round n+1', () => {
  const r1 = rev(1, 'changes', [F('b1', 'blocker'), F('m1')]);
  assert.deepEqual(reviewLoop(scope(r1), PHASE_LOOP), L('fix', 1, 'author', { reviewFindings: [F('b1', 'blocker'), F('m1')] }));
  assert.deepEqual(reviewLoop(scope(r1, fix(1, { b1: 'fixed', m1: 'fixed' })), PHASE_LOOP), L('review', 2, 'reviewer'));
});

test('reviewLoop: at maxRounds the fix is final and no reviewer pass follows it', () => {
  const opts = { ...PHASE_LOOP, maxRounds: 2 };
  const head = [rev(1, 'changes', [F('m1')]), fix(1, { m1: 'fixed' }), rev(2, 'changes', [F('m2')])];
  assert.deepEqual(reviewLoop(scope(...head), opts), L('fix', 2, 'author', { final: true, reviewFindings: [F('m2')] }));
  assert.deepEqual(reviewLoop(scope(...head, fix(2, { m2: 'fixed' }, true)), opts), COMPLETE);
});

test('reviewLoop: cap with only minors completes and lists them as open or declined', () => {
  const attempts = scope(
    rev(1, 'changes', [F('m1'), F('m2', 'major'), F('m3'), F('m4')]),
    fix(1, { m1: 'open', m2: 'declined: out of scope', m3: 'fixed' }, true),
  );
  assert.deepEqual(reviewLoop(attempts, { ...PHASE_LOOP, maxRounds: 1 }), {
    type: 'complete',
    unresolved: [
      { ...F('m1'), status: 'open' },
      { ...F('m2', 'major'), status: 'declined' },
      { ...F('m4'), status: 'open' },
    ],
    verification: [],
  });
});

test('reviewLoop: cap with a fixed blocker completes without a verifier', () => {
  const attempts = scope(rev(1, 'changes', [F('b1', 'blocker')]), fix(1, { b1: 'fixed' }, true));
  assert.deepEqual(reviewLoop(attempts, { ...PHASE_LOOP, maxRounds: 1 }), COMPLETE);
});

const contestedRun = [
  rev(1, 'changes', [F('b1', 'blocker'), F('b2', 'blocker'), F('b3', 'blocker'), F('b4', 'blocker'), F('m1')]),
  fix(1, { b1: 'declined: not a bug', b2: 'fixed', b4: 'open', m1: 'fixed' }, true),
];

test('reviewLoop: cap with a declined or unlisted blocker launches the verifier with exactly the contested ids', () => {
  assert.deepEqual(reviewLoop(scope(...contestedRun), { ...PHASE_LOOP, maxRounds: 1 }), L('verify', null, 'verifier', { contested: ['b1', 'b3', 'b4'] }));
});

test('reviewLoop: verifier verified:true on any blocker returns question with evidence; all false completes with disputed-not-verified', () => {
  const opts = { ...PHASE_LOOP, maxRounds: 1 };
  const verified = (b3) => [
    { id: 'b1', verified: false, evidence: 'b1 is fine' },
    { id: 'b3', verified: b3, evidence: 'b3 reproduced' },
    { id: 'b4', verified: false, evidence: 'b4 is fine' },
  ];
  const asked = reviewLoop(scope(...contestedRun, { ...ver(verified(true)), id: 'v1' }), opts);
  assert.equal(asked.type, 'question');
  assert.equal(asked.attemptId, 'v1');
  assert.match(asked.question, /b3 text/);
  assert.doesNotMatch(asked.question, /b1 text|b4 text/);
  assert.match(asked.evidence, /b3 reproduced/);
  assert.doesNotMatch(asked.evidence, /is fine/);
  assert.deepEqual(reviewLoop(scope(...contestedRun, ver(verified(false))), opts), {
    type: 'complete',
    unresolved: ['b1', 'b3', 'b4'].map((id) => ({ ...F(id, 'blocker'), status: 'disputed-not-verified' })),
    verification: verified(false),
  });
});

test('reviewLoop: failed attempts do not advance rounds and stop at failedCap with stuck', () => {
  const opts = { ...PHASE_LOOP, failedCap: 2 };
  const r1 = rev(1, 'changes', [F('m1')]);
  assert.deepEqual(reviewLoop(scope(fail('review', 1)), opts), L('review', 1, 'reviewer'));
  assert.deepEqual(reviewLoop(scope(fail('review', 1), r1), opts), L('fix', 1, 'author', { reviewFindings: [F('m1')] }));
  assert.deepEqual(reviewLoop(scope(fail('review', 1), r1, fail('fix', 1)), opts), { type: 'stuck', why: 'attempt-cap' });
  for (const outcome of ['interrupted', 'stopped']) {
    assert.deepEqual(reviewLoop(scope(fail('review', 1), { purpose: 'review', round: 1, outcome }), opts), L('review', 1, 'reviewer'));
  }
});

test('reviewLoop: an in-flight attempt returns pending; a question outcome returns question-open', () => {
  assert.deepEqual(reviewLoop(scope({ purpose: 'review', round: 1, outcome: null }), PHASE_LOOP), { type: 'pending' });
  assert.deepEqual(
    reviewLoop(scope({ purpose: 'review', round: 1, outcome: 'question', question: 'Which DB?', id: 'q1' }), PHASE_LOOP),
    { type: 'question-open', attemptId: 'q1', question: 'Which DB?' },
  );
});

test('reviewLoop: an always-changes reviewer with maxRounds 3 yields exactly 3 reviewer launches and 3 fix launches, the third fix final, then complete', () => {
  const specs = [];
  const launches = [];
  let result;
  for (let i = 0; i < 20; i++) {
    result = reviewLoop(scope(...specs), PHASE_LOOP);
    if (result.type !== 'launch') break;
    launches.push(result);
    const id = `m${result.round}`;
    specs.push(result.purpose === 'review' ? rev(result.round, 'changes', [F(id)]) : fix(result.round, { [id]: 'open' }, result.final));
  }
  assert.deepEqual(launches.map((l) => l.purpose), ['review', 'fix', 'review', 'fix', 'review', 'fix']);
  assert.deepEqual(launches.map((l) => l.round), [1, 1, 2, 2, 3, 3]);
  assert.deepEqual(launches.filter((l) => l.purpose === 'fix').map((l) => l.final), [false, false, true]);
  assert.deepEqual(result, { type: 'complete', unresolved: [{ ...F('m3'), status: 'open' }], verification: [] });
});

test('reviewLoop: injected failures - two failed reviewers before the first success neither advance the round nor stop under failedCap 3; a third failure returns stuck', () => {
  const twoFails = [fail('review', 1), fail('review', 1)];
  const r1 = rev(1, 'changes', [F('m1')]);
  assert.deepEqual(reviewLoop(scope(...twoFails), PHASE_LOOP), L('review', 1, 'reviewer'));
  assert.deepEqual(reviewLoop(scope(...twoFails, r1), PHASE_LOOP), L('fix', 1, 'author', { reviewFindings: [F('m1')] }));
  assert.deepEqual(reviewLoop(scope(...twoFails, r1, fail('fix', 1)), PHASE_LOOP), { type: 'stuck', why: 'attempt-cap' });
});

const atReview = (...specs) => m2(...upTo('spec-review'), ...specs.flatMap(attempt));
const launchOf = (job, role, over) => ({
  type: 'launch', task: null, role, model: job.models[role].model, effort: job.models[role].effort ?? null, maxTurns: job.models[role].maxTurns,
  n: 1, recovery: false, previousAttemptId: null, round: null, final: false, taskDef: null, reviewFindings: null, contested: null, handoff: null, openQuestions: null, askedIds: null, liveChat: false, liveOnRequest: false, ...over,
});

test('nextAction: with defaults (attemptsPerPhase 3) reviewer 1, fix 1, reviewer 2 is NOT stopped by the cap', () => {
  const job = atReview(rev(1, 'changes', [F('m1')]), fix(1, { m1: 'fixed' }), rev(2, 'changes', [F('m2')]));
  assert.equal(job.limits.attemptsPerPhase, 3);
  assert.deepEqual(nextAction(job, ctx()), launchOf(job, 'spec-writer', { phase: 'spec-review', purpose: 'fix', round: 2, n: 4, reviewFindings: [F('m2')] }));
});

test('nextAction: review phase launches reviewer with the reviewer role and model; fix uses the author role; verify uses verifier', () => {
  const fresh = atReview();
  assert.deepEqual(nextAction(fresh, ctx()), launchOf(fresh, 'spec-reviewer', { phase: 'spec-review', purpose: 'review', round: 1 }));
  const r1 = rev(1, 'changes', [F('b1', 'blocker')]);
  const fixing = atReview(r1);
  assert.deepEqual(nextAction(fixing, ctx()), launchOf(fixing, 'spec-writer', { phase: 'spec-review', purpose: 'fix', round: 1, n: 2, reviewFindings: [F('b1', 'blocker')] }));
  const capped = atReview(r1, fix(1, { b1: 'open' }), rev(2, 'changes', [F('b1', 'blocker')]), fix(2, { b1: 'open' }), rev(3, 'changes', [F('b1', 'blocker')]), fix(3, { b1: 'declined: no' }, true));
  assert.deepEqual(nextAction(capped, ctx()), launchOf(capped, 'verifier', { phase: 'spec-review', purpose: 'verify', n: 7, contested: ['b1'] }));
});

test('nextAction: a finished review loop returns complete-phase for the current visit; a verified blocker or a question needs you', () => {
  assert.deepEqual(nextAction(atReview(rev(1, 'approve')), ctx()), { type: 'complete-phase', phase: 'spec-review', visit: 1, unresolved: [], verification: [] });
  const capped = [rev(1, 'changes', [F('b1', 'blocker')]), fix(1, { b1: 'open' }), rev(2, 'changes', [F('b1', 'blocker')]), fix(2, { b1: 'open' }), rev(3, 'changes', [F('b1', 'blocker')]), fix(3, { b1: 'open' }, true)];
  const verified = atReview(...capped, { ...ver([{ id: 'b1', verified: true, evidence: 'reproduced on main' }]), id: 'v1' });
  const asked = nextAction(verified, ctx());
  assert.equal(asked.type, 'needs-you');
  assert.equal(asked.reason, 'question');
  assert.equal(asked.detail.attemptId, 'v1');
  assert.equal(asked.detail.phase, 'spec-review');
  assert.match(asked.detail.question, /b1 text/);
  assert.match(asked.detail.evidence, /reproduced on main/);
  const disputed = atReview(...capped, ver([{ id: 'b1', verified: false, evidence: 'not reproducible' }]));
  assert.deepEqual(nextAction(disputed, ctx()), {
    type: 'complete-phase', phase: 'spec-review', visit: 1,
    unresolved: [{ ...F('b1', 'blocker'), status: 'disputed-not-verified' }],
    verification: [{ id: 'b1', verified: false, evidence: 'not reproducible' }],
  });
  const open = nextAction(atReview({ purpose: 'review', round: 1, outcome: 'question', question: 'Which DB?', id: 'q1' }), ctx());
  assert.equal(open.type, 'needs-you');
  assert.equal(open.reason, 'question');
  assert.equal(open.detail.attemptId, 'q1');
  assert.equal(open.detail.question, 'Which DB?');
  assert.deepEqual(nextAction(atReview({ purpose: 'review', round: 1, outcome: null }), ctx()), { type: 'none' });
});

test('nextAction: review phase guard order - loop state, failed cap, repeated error, back-off, concurrency', () => {
  const stuckWhy = (job) => {
    const action = nextAction(job, ctx({ now: T0 + 60 * MIN }));
    assert.equal(action.type, 'needs-you');
    assert.equal(action.reason, 'stuck');
    assert.equal(action.detail.phase, 'spec-review');
    assert.equal(action.detail.task, null);
    return action.detail.why;
  };
  assert.equal(stuckWhy(atReview(fail('review', 1, 'a'), fail('review', 1, 'b'), fail('review', 1, 'c'))), 'attempt-cap');
  assert.equal(stuckWhy(atReview(fail('review', 1, 'same'), fail('review', 1, 'same'))), 'repeated-error');
  assert.deepEqual(
    nextAction(atReview(fail('review', 1, 'a'), fail('review', 1, 'b'), fail('review', 1, 'c'), rev(1, 'approve')), ctx()),
    { type: 'complete-phase', phase: 'spec-review', visit: 1, unresolved: [], verification: [] },
  );
  const once = atReview({ ...fail('review', 1, 'a'), id: 'f1' });
  assert.deepEqual(nextAction(once, ctx({ now: T0 + 1 })), { type: 'wait', until: T0 + MIN, why: 'backoff' });
  assert.deepEqual(nextAction(once, ctx({ now: T0 + MIN })), launchOf(once, 'spec-reviewer', { phase: 'spec-review', purpose: 'review', round: 1, n: 2, recovery: true, previousAttemptId: 'f1' }));
  assert.deepEqual(nextAction(atReview(), ctx({ liveSessions: 3 })), { type: 'wait', until: null, why: 'concurrency' });
});

const atImplement = (tasks, ...specs) => m2(...upTo('implement'), ...(tasks ? [ev.tasksLoaded(tasks)] : []), ...specs.flatMap(attempt));
const forTask = (id, specs) => specs.map((s) => ({ phase: 'implement', task: id, ...s }));
const doneTask = (id) => forTask(id, [{ purpose: 'implement' }, trev(1, 'approve')]);

test('pickTask: respects dependsOn, plan order, returns blocked when nothing is runnable, null when all done', () => {
  const T1 = taskCreated('T1', { dependsOn: ['T2'] });
  const T2 = taskCreated('T2');
  const T3 = taskCreated('T3');
  assert.equal(pickTask(atImplement([T1, T2, T3])).id, 'T2');
  assert.equal(pickTask(atImplement([T1, T2, T3], ...forTask('T2', [{ purpose: 'implement' }]))).id, 'T2');
  const t2done = atImplement([T1, T2, T3], ...doneTask('T2'));
  assert.equal(taskStatus(t2done, T2), 'done');
  assert.notEqual(taskStatus(t2done, T1), 'done');
  assert.equal(pickTask(t2done).id, 'T1');
  assert.equal(pickTask(atImplement([T1, T2, T3], ...doneTask('T2'), ...doneTask('T1'))).id, 'T3');
  assert.equal(pickTask(atImplement([T1, T2, T3], ...doneTask('T2'), ...doneTask('T1'), ...doneTask('T3'))), null);
  const A = taskCreated('A', { dependsOn: ['B'] });
  const B = taskCreated('B', { dependsOn: ['A'] });
  assert.deepEqual(pickTask(atImplement([A, B])), { blocked: true });
  assert.deepEqual(pickTask(atImplement([taskCreated('C', { dependsOn: ['ghost'] })])), { blocked: true });
});

test('nextAction: implement phase returns load-tasks when job.tasks is null; launches the first runnable task; complete-phase when every task is done; needs-you stuck when blocked', () => {
  assert.deepEqual(nextAction(atImplement(null), ctx()), { type: 'load-tasks' });
  const T1 = taskCreated('T1');
  const T2 = taskCreated('T2', { dependsOn: ['T1'] });
  const fresh = atImplement([T1, T2]);
  assert.deepEqual(nextAction(fresh, ctx()), launchOf(fresh, 'implementer', { phase: 'implement', task: 'T1', purpose: 'implement', taskDef: T1 }));
  const reviewing = atImplement([T1, T2], ...forTask('T1', [{ purpose: 'implement' }]));
  assert.deepEqual(nextAction(reviewing, ctx()), launchOf(reviewing, 'task-reviewer', { phase: 'implement', task: 'T1', purpose: 'task-review', round: 1, n: 2, taskDef: T1 }));
  const fixing = atImplement([T1, T2], ...forTask('T1', [{ purpose: 'implement' }, trev(1, 'changes', [F('m1')])]));
  assert.deepEqual(nextAction(fixing, ctx()), launchOf(fixing, 'implementer', { phase: 'implement', task: 'T1', purpose: 'fix', round: 1, n: 3, reviewFindings: [F('m1')], taskDef: T1 }));
  assert.deepEqual(nextAction(atImplement([T1, T2], ...forTask('T1', [{ purpose: 'implement', outcome: null }])), ctx()), { type: 'none' });

  const t2capped = forTask('T2', [{ purpose: 'implement' }, trev(1, 'changes', [F('m1')]), fix(1, { m1: 'open' }), trev(2, 'changes', [F('m1')]), fix(2, { m1: 'open' }, true)]);
  assert.deepEqual(nextAction(atImplement([T1, T2], ...doneTask('T1'), ...t2capped), ctx()), {
    type: 'complete-phase', phase: 'implement', visit: 1, unresolved: [{ ...F('m1'), status: 'open', task: 'T2' }], verification: [],
  });

  const blocked = atImplement([taskCreated('A', { dependsOn: ['B'] }), taskCreated('B', { dependsOn: ['A'] })]);
  assert.deepEqual(nextAction(blocked, ctx()), { type: 'needs-you', reason: 'stuck', detail: { phase: 'implement', task: null, why: 'tasks-blocked', lastReason: null, signature: null } });

  const taskStuck = atImplement([T1, T2], ...forTask('T1', [fail('implement', null, 'a'), fail('implement', null, 'b')]));
  const action = nextAction(taskStuck, ctx({ now: T0 + 60 * MIN }));
  assert.equal(action.type, 'needs-you');
  assert.equal(action.reason, 'stuck');
  assert.equal(action.detail.task, 'T1');
  assert.equal(action.detail.why, 'attempt-cap');
});

const testFail = (id, findings, signature = `sig-${id}`) => attempt({ id, phase: 'test', purpose: 'test', outcome: 'failed', reason: 'failed', signature, findings });
const TF = [{ id: 'f1', severity: 'blocker', text: 'login fails', repo: 'primary' }];
const atTest = (...events) => m2(...upTo('implement'), ev.tasksLoaded([taskCreated('T1')]), ev.phaseCompleted('implement', 1), ...events);

test('buildFixTask: id is F- plus the first 8 attempt id chars, dependsOn is [], repos come from findings, defaults to primary', () => {
  const job = deriveJob([...provisionedEvents({ pipeline: MILESTONE_2_PIPELINE, repos: [{ id: 'primary', origin: '/repo' }, { id: 'lib', origin: '/lib' }] })].map((e, i) => ({ seq: i + 1, at: 1, ...e })));
  const findings = [
    { id: 'f1', severity: 'blocker', text: 'login fails', repo: 'lib' },
    { id: 'f2', severity: 'minor', text: 'typo', repo: 'lib' },
    { id: 'f3', severity: 'major', text: 'crash', repo: 'ghost' },
    { id: 'f4', severity: 'major', text: 'slow', repo: 'primary' },
  ];
  assert.deepEqual(buildFixTask(job, '0123456789abcdef', findings), {
    id: 'F-01234567',
    title: 'Fix test failures from attempt 01234567',
    repos: ['lib', 'primary'],
    dependsOn: [],
    acceptance: 'login fails\ntypo\ncrash\nslow',
    verify: '',
    origin: 'test',
    fromAttemptId: '0123456789abcdef',
  });
  assert.deepEqual(buildFixTask(job, 'feedc0de-1', [{ id: 'f1', severity: 'minor', text: 'x' }]).repos, ['primary']);
  assert.deepEqual(buildFixTask(job, 'feedc0de-1', [{ id: 'f1', severity: 'minor', text: 'x', repo: 'ghost' }]).repos, ['primary']);
});

test('routeTestFailure: returns the findings once; returns null after a task with that fromAttemptId exists; null when the failure has no findings', () => {
  const failed = atTest(...testFail('t1', TF));
  assert.deepEqual(routeTestFailure(failed, testPhase), { attemptId: 't1', findings: TF });
  const routed = atTest(...testFail('t1', TF), ev.testRouted('t1', buildFixTask(failed, 't1', TF)), ev.phaseCompleted('implement', 2));
  assert.equal(routed.phaseId, 'test');
  assert.equal(routeTestFailure(routed, testPhase), null);
  assert.equal(routeTestFailure(atTest(...testFail('t1', null)), testPhase), null);
  assert.equal(routeTestFailure(atTest(...testFail('t1', [])), testPhase), null);
  assert.equal(routeTestFailure(atTest(), testPhase), null);
});

test('routeTestFailure with a planned task already named like the generated id still returns the failure once (id is not the dedupe key; fromAttemptId is)', () => {
  const attemptId = 'abcdef12-3456';
  const head = [...upTo('implement'), ev.tasksLoaded([taskCreated('F-abcdef12')]), ev.phaseCompleted('implement', 1), ...testFail(attemptId, TF)];
  const job = m2(...head);
  assert.deepEqual(routeTestFailure(job, testPhase), { attemptId, findings: TF });
  const after = m2(...head, ev.testRouted(attemptId, buildFixTask(job, attemptId, TF)), ev.phaseCompleted('implement', 2));
  assert.deepEqual(after.tasks.map((t) => [t.id, t.fromAttemptId]), [['F-abcdef12', null], ['F-abcdef12', attemptId]]);
  assert.equal(routeTestFailure(after, testPhase), null);
});

test('nextAction: test phase with a routable failure returns route-test-failure; at attemptsPerPhase consumed attempts returns stuck', () => {
  const fresh = atTest();
  assert.deepEqual(nextAction(fresh, ctx()), launchOf(fresh, 'tester', { phase: 'test', purpose: 'test' }));
  const failed = atTest(...testFail('t1', TF));
  assert.deepEqual(nextAction(failed, ctx()), { type: 'route-test-failure', attemptId: 't1', findings: TF });
  const cycle = (id, visit) => [...testFail(id, TF), ev.testRouted(id, buildFixTask(failed, id, TF)), ev.phaseCompleted('implement', visit)];
  const back = atTest(...cycle('t1', 2));
  assert.deepEqual(nextAction(back, ctx({ now: T0 + 10 * MIN })), launchOf(back, 'tester', { phase: 'test', purpose: 'test', n: 2 }));
  const capped = atTest(...cycle('t1', 2), ...cycle('t2', 3), ...testFail('t3', TF));
  const action = nextAction(capped, ctx({ now: T0 + 60 * MIN }));
  assert.equal(action.type, 'needs-you');
  assert.equal(action.reason, 'stuck');
  assert.equal(action.detail.phase, 'test');
  assert.equal(action.detail.why, 'attempt-cap');
});

test('nextAction: routed tester failures with the same signature neither trip repeated-error nor back-off nor recovery; the cap still counts them', () => {
  const sig = 'failed|# tests failed';
  const failed = atTest(...testFail('t1', TF, sig));
  const cycle = (id, visit) => [...testFail(id, TF, sig), ev.testRouted(id, buildFixTask(failed, id, TF)), ev.phaseCompleted('implement', visit)];
  const twice = atTest(...cycle('t1', 2), ...cycle('t2', 3));
  assert.equal(twice.phaseId, 'test');
  assert.deepEqual(nextAction(twice, ctx({ now: T0 })), launchOf(twice, 'tester', { phase: 'test', purpose: 'test', n: 3 }));
  const third = atTest(...cycle('t1', 2), ...cycle('t2', 3), ...testFail('t3', TF, sig));
  const action = nextAction(third, ctx({ now: T0 + 60 * MIN }));
  assert.equal(action.type, 'needs-you');
  assert.equal(action.reason, 'stuck');
  assert.equal(action.detail.why, 'attempt-cap');
});

test('nextAction: un-routed failed tester attempts keep Plan 2 repeated-error, back-off and recovery', () => {
  const sig = 'failed|# tests failed';
  const once = atTest(...testFail('t1', null, sig));
  assert.deepEqual(nextAction(once, ctx({ now: T0 + 1 })), { type: 'wait', until: T0 + MIN, why: 'backoff' });
  assert.deepEqual(nextAction(once, ctx({ now: T0 + MIN })), launchOf(once, 'tester', { phase: 'test', purpose: 'test', n: 2, recovery: true, previousAttemptId: 't1' }));
  const twice = atTest(...testFail('t1', null, sig), ...testFail('t2', null, sig));
  const action = nextAction(twice, ctx({ now: T0 + 60 * MIN }));
  assert.equal(action.type, 'needs-you');
  assert.equal(action.reason, 'stuck');
  assert.equal(action.detail.why, 'repeated-error');
  assert.equal(action.detail.signature, sig);
});

test('nextAction: a task review that hits the cap with a contested blocker launches the verifier; disputed completes tagged with the task; verified needs you', () => {
  const T1 = taskCreated('T1');
  const capped = forTask('T1', [
    { purpose: 'implement' },
    trev(1, 'changes', [F('b1', 'blocker')]), fix(1, { b1: 'fixed' }),
    trev(2, 'changes', [F('b1', 'blocker')]), fix(2, { b1: 'declined: works as intended' }, true),
  ]);
  const verifying = atImplement([T1], ...capped);
  assert.deepEqual(nextAction(verifying, ctx()), launchOf(verifying, 'verifier', { phase: 'implement', task: 'T1', purpose: 'verify', n: 6, contested: ['b1'], taskDef: T1 }));
  const disputed = atImplement([T1], ...capped, ...forTask('T1', [ver([{ id: 'b1', verified: false, evidence: 'behaves as specified' }])]));
  const done = nextAction(disputed, ctx());
  assert.equal(done.type, 'complete-phase');
  assert.equal(done.phase, 'implement');
  assert.deepEqual(done.verification, [{ id: 'b1', verified: false, evidence: 'behaves as specified', task: 'T1' }]);
  assert.deepEqual(done.unresolved, [{ ...F('b1', 'blocker'), status: 'disputed-not-verified', task: 'T1' }]);
  const confirmed = atImplement([T1], ...capped, ...forTask('T1', [{ ...ver([{ id: 'b1', verified: true, evidence: 'crashes on empty input' }]), id: 'tv1' }]));
  const asked = nextAction(confirmed, ctx());
  assert.equal(asked.type, 'needs-you');
  assert.equal(asked.reason, 'question');
  assert.equal(asked.detail.task, 'T1');
  assert.equal(asked.detail.attemptId, 'tv1');
  assert.match(asked.detail.evidence, /crashes on empty input/);
});

test('nextAction: author phases of milestone-2 launch as in Plan 2 with purpose author', () => {
  const job = m2(...upTo('plan'));
  assert.deepEqual(nextAction(job, ctx()), launchOf(job, 'planner', { phase: 'plan', purpose: 'author' }));
});

const contextOf = (job, id) => sequencer.attemptContext(job, job.attempts.find((a) => a.attemptId === id));
const CONTEXT_EXTRAS = { liveChat: false, liveOnRequest: false, checkpointRound: 0, checkpointBaseline: null, merge: null };

test('attemptContext rebuilds taskDef, contested and reviewFindings from the job', () => {
  const T1 = taskCreated('T1', { verify: 'npm test' });
  const T2 = taskCreated('T2');

  const author = m2(started('a1', 1));
  assert.deepEqual(contextOf(author, 'a1'), { purpose: 'author', round: null, final: false, task: null, taskDef: null, reviewFindings: null, contested: null, openQuestions: null, askedIds: null, ...CONTEXT_EXTRAS });

  const implementing = atImplement([T1, T2], ...forTask('T2', [{ purpose: 'implement', outcome: null, id: 'i1' }]));
  assert.deepEqual(contextOf(implementing, 'i1'), { purpose: 'implement', round: null, final: false, task: 'T2', taskDef: T2, reviewFindings: null, contested: null, openQuestions: null, askedIds: null, ...CONTEXT_EXTRAS });

  const reviewed = [{ purpose: 'implement' }, trev(1, 'changes', [{ ...F('m1', 'blocker'), disposition: 'open' }, F('m2')])];
  const taskFix = atImplement([T1], ...forTask('T1', [...reviewed, { purpose: 'fix', round: 1, outcome: null, id: 'tf1' }]));
  const before = atImplement([T1], ...forTask('T1', reviewed));
  assert.deepEqual(contextOf(taskFix, 'tf1'), { purpose: 'fix', round: 1, final: false, task: 'T1', taskDef: T1, reviewFindings: [F('m1', 'blocker'), F('m2')], contested: null, openQuestions: null, askedIds: null, ...CONTEXT_EXTRAS });
  assert.deepEqual(contextOf(taskFix, 'tf1').reviewFindings, nextAction(before, ctx()).reviewFindings, 'the same findings the launch action carried');

  const phaseFix = atReview(rev(1, 'changes', [F('b1', 'blocker')]), fix(1, { b1: 'fixed' }), rev(2, 'changes', [F('b2', 'major')]), { purpose: 'fix', round: 2, outcome: null, id: 'pf2' });
  assert.deepEqual(contextOf(phaseFix, 'pf2').reviewFindings, [F('b2', 'major')], 'the findings of the same round, not an earlier one');
  assert.equal(contextOf(phaseFix, 'pf2').taskDef, null);

  const capped = [rev(1, 'changes', [F('b1', 'blocker')]), fix(1, { b1: 'open' }), rev(2, 'changes', [F('b1', 'blocker')]), fix(2, { b1: 'open' }), rev(3, 'changes', [F('b1', 'blocker'), F('b2', 'blocker')]), fix(3, { b1: 'declined: no', b2: 'fixed' }, true)];
  const verifying = atReview(...capped, { purpose: 'verify', outcome: null, id: 'v1' });
  assert.deepEqual(contextOf(verifying, 'v1'), { purpose: 'verify', round: null, final: false, task: null, taskDef: null, reviewFindings: null, contested: ['b1'], openQuestions: null, askedIds: null, ...CONTEXT_EXTRAS });
  assert.deepEqual(contextOf(verifying, 'v1').contested, nextAction(atReview(...capped), ctx()).contested);

  const taskCapped = forTask('T1', [{ purpose: 'implement' }, trev(1, 'changes', [F('b1', 'blocker')]), fix(1, { b1: 'fixed' }), trev(2, 'changes', [F('b1', 'blocker')]), fix(2, { b1: 'declined: works as intended' }, true)]);
  const taskVerifying = atImplement([T1], ...taskCapped, ...forTask('T1', [{ purpose: 'verify', outcome: null, id: 'tv1' }]));
  assert.deepEqual(contextOf(taskVerifying, 'tv1'), { purpose: 'verify', round: null, final: false, task: 'T1', taskDef: T1, reviewFindings: null, contested: ['b1'], openQuestions: null, askedIds: null, ...CONTEXT_EXTRAS });

  const finalFix = atReview(rev(1, 'changes', [F('b1', 'blocker')]), { purpose: 'fix', round: 1, final: true, outcome: null, id: 'ff1' });
  assert.equal(contextOf(finalFix, 'ff1').final, true);
});

test('routeTestFailure and nextAction: a blocked tester with valid findings and no question is not routed', () => {
  const blocked = atTest(...attempt({ id: 'tb', phase: 'test', purpose: 'test', outcome: 'failed', reason: 'blocked', signature: 'blocked|server down', findings: TF }));
  assert.equal(routeTestFailure(blocked, testPhase), null);
  const action = nextAction(blocked, ctx({ now: T0 + 60 * MIN }));
  assert.notEqual(action.type, 'route-test-failure');
  assert.equal(action.type, 'launch');
  assert.equal(action.recovery, true);
});

test('buildFixTask tolerates malformed findings: a null entry or a string is ignored, never thrown on', () => {
  const job = atTest();
  const task = buildFixTask(job, 'abcdef1234', [null, 'npm test failed', { id: 'f1', severity: 'major', text: 'login fails' }]);
  assert.equal(task.acceptance, 'login fails');
  assert.deepEqual(task.repos, ['primary']);
  assert.doesNotThrow(() => buildFixTask(job, 'abcdef1234', [null]));
});

// Plan 4: route eligible failures to the router and apply its recorded decision.

const { ROUTED_REASONS } = sequencer;
const routing = (over = {}) => ctx({ now: T0 + 10 * MIN, routing: true, ...over });
const authorFail = (id, reason, over = {}) => [started(id, 1), ended(id, 'failed', { reason, signature: `${reason}|x`, at: T0, ...over })];
const decided = (forAttemptId, action, over = {}) => ({
  type: 'router-decided', forAttemptId, action, note: `${action} because`, ok: true, error: null,
  model: 'claude-haiku-5-5', request: { estimatedTokens: 900, truncated: [] }, usage: null, latencyMs: 10, ...over,
});
const routeOf = (over) => ({
  type: 'route', task: null, round: null, alternate: null, previousDir: '/d', status: null, summary: null, question: null, detail: null, ...over,
});

test('route: an eligible failure with no decision returns route', () => {
  const job = build(...authorFail('a1', 'invalid-result'));
  assert.deepEqual(nextAction(job, routing()), routeOf({
    forAttemptId: 'a1', phase: 'spec', role: 'spec-writer', purpose: 'author', model: 'claude-opus-5-5', lastModel: 'claude-opus-5-5',
    reason: 'invalid-result', signature: 'invalid-result|x', attemptsUsed: 1, attemptsLeft: 2,
  }));
});

test('route: the failed attempt\'s readable detail reaches the route action', () => {
  const detail = 'tasks[0].id must be 1-12 letters, digits or hyphens, starting with a letter or digit: "fix-carry-init"';
  const job = build(...authorFail('a1', 'invalid-result', { detail }));
  assert.equal(nextAction(job, routing()).detail, detail);
});

test('route: lastModel is the failed attempt\'s own model, not the role default', () => {
  const job = m2(...upTo('implement'), ev.tasksLoaded([taskCreated('T1')]),
    { type: 'attempt-started', attemptId: 'i1', phase: 'implement', task: 'T1', role: 'implementer', model: 'claude-opus-5-5', n: 1, purpose: 'implement', dir: '/d' },
    { type: 'attempt-ended', attemptId: 'i1', outcome: 'failed', reason: 'turn-cap', signature: 'turn-cap|', at: T0 });
  const action = nextAction(job, routing());
  assert.deepEqual([action.type, action.model, action.alternate, action.lastModel], ['route', 'claude-sonnet-5-5', 'claude-opus-5-5', 'claude-opus-5-5']);
});

test('hasAlternate is the one alternate predicate', () => {
  assert.equal(sequencer.hasAlternate('a', 'b'), true);
  for (const alt of ['a', '', null, undefined]) assert.equal(sequencer.hasAlternate('a', alt), false);
});

test('route: status is mapped from the reason', () => {
  const statusOf = (reason) => nextAction(build(...authorFail('a1', reason, { summary: `${reason} summary` })), routing());
  const blocked = statusOf('blocked');
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.summary, 'blocked summary');
  assert.equal(statusOf('failed').status, 'failed');
  assert.equal(statusOf('turn-cap').status, null);
});

// atReview/atImplement turn every argument into an attempt; these append raw events after the attempts.
const reviewWith = (specs, ...events) => m2(...upTo('spec-review'), ...specs.flatMap(attempt), ...events);
const implementWith = (tasks, specs, ...events) => m2(...upTo('implement'), ev.tasksLoaded(tasks), ...specs.flatMap(attempt), ...events);
const reviewFail = (purpose, round, id, reason = 'invalid-result') => ({ purpose, round, id, outcome: 'failed', reason, signature: `${reason}|${id}` });

test('route: review scopes count failed attempts only', () => {
  const reviewer = atReview(rev(1, 'changes', [F('m1')]), fix(1, { m1: 'fixed' }), reviewFail('review', 2, 'r2'));
  assert.deepEqual(nextAction(reviewer, routing()), routeOf({
    forAttemptId: 'r2', phase: 'spec-review', role: 'spec-reviewer', purpose: 'review', round: 2, model: 'claude-opus-5-5', lastModel: 'm',
    reason: 'invalid-result', signature: 'invalid-result|r2', attemptsUsed: 1, attemptsLeft: 2,
  }));

  const fixer = nextAction(atReview(rev(1, 'changes', [F('m1')]), reviewFail('fix', 1, 'f1', 'failed')), routing());
  assert.deepEqual([fixer.type, fixer.role, fixer.purpose, fixer.round, fixer.status], ['route', 'spec-writer', 'fix', 1, 'failed']);

  const T1 = taskCreated('T1');
  const taskReviewer = nextAction(atImplement([T1], ...forTask('T1', [{ purpose: 'implement' }, reviewFail('task-review', 1, 'tr1', 'stalled')])), routing());
  assert.deepEqual(taskReviewer, routeOf({
    forAttemptId: 'tr1', phase: 'implement', task: 'T1', role: 'task-reviewer', purpose: 'task-review', round: 1, model: 'claude-sonnet-5-5', lastModel: 'm',
    reason: 'stalled', signature: 'stalled|tr1', attemptsUsed: 1, attemptsLeft: 1,
  }));

  const capped = [rev(1, 'changes', [F('b1', 'blocker')]), fix(1, { b1: 'open' }), rev(2, 'changes', [F('b1', 'blocker')]), fix(2, { b1: 'open' }), rev(3, 'changes', [F('b1', 'blocker')]), fix(3, { b1: 'declined: no' }, true)];
  const verifier = nextAction(atReview(...capped, reviewFail('verify', null, 'v1', 'no-result')), routing());
  assert.deepEqual(
    [verifier.type, verifier.role, verifier.purpose, verifier.round, verifier.alternate, verifier.attemptsUsed, verifier.attemptsLeft],
    ['route', 'verifier', 'verify', null, null, 1, 2],
  );
});

test('route: routing off keeps Plan 3 behaviour', () => {
  const job = build(...authorFail('a1', 'invalid-result'));
  assert.deepEqual(nextAction(job, routing({ routing: false })), nextAction(job, ctx({ now: T0 + 10 * MIN })));
  assert.equal(nextAction(job, routing({ routing: false })).type, 'launch');
  const reviewer = atReview(reviewFail('review', 1, 'r1'));
  assert.equal(nextAction(reviewer, routing({ routing: false })).type, 'launch');
});

test('route: launch-failed, interrupted and a routed test failure are not routed', () => {
  assert.equal(nextAction(build(...authorFail('a1', 'launch-failed')), routing()).type, 'launch');
  assert.equal(nextAction(build(started('a1', 1), ended('a1', 'interrupted', { at: T0 })), routing()).type, 'launch');
  assert.equal(nextAction(atReview(reviewFail('review', 1, 'r1', 'launch-failed')), routing()).type, 'launch');
  assert.equal(nextAction(atReview({ purpose: 'review', round: 1, outcome: 'interrupted' }), routing()).type, 'launch');
  const failed = atTest(...testFail('t1', TF));
  assert.equal(nextAction(failed, routing()).type, 'route-test-failure');
  const back = atTest(...testFail('t1', TF), ev.testRouted('t1', buildFixTask(failed, 't1', TF)), ev.phaseCompleted('implement', 2));
  const relaunch = nextAction(back, routing());
  assert.equal(relaunch.type, 'launch');
  assert.equal(relaunch.recovery, false);
});

test('route: each of the six reasons is routed', () => {
  assert.equal(ROUTED_REASONS.size, 6);
  for (const reason of ROUTED_REASONS) {
    const action = nextAction(build(...authorFail('a1', reason)), routing());
    assert.equal(action.type, 'route', reason);
    assert.equal(action.reason, reason);
  }
});

test('route: cap, repeated-error and back-off win over routing', () => {
  const capped = build(...failedAt('a1', 1, T0, 's1'), ...failedAt('a2', 2, T0, 's2'), ...failedAt('a3', 3, T0, 's3'));
  const cap = nextAction(capped, routing());
  assert.deepEqual([cap.type, cap.reason, cap.detail.why], ['needs-you', 'stuck', 'attempt-cap']);
  const repeated = nextAction(build(...failedAt('a1', 1, T0, 'same'), ...failedAt('a2', 2, T0, 'same')), routing());
  assert.deepEqual([repeated.type, repeated.reason, repeated.detail.why], ['needs-you', 'stuck', 'repeated-error']);
  assert.deepEqual(nextAction(build(...failedAt('a1', 1, T0, 's1')), routing({ now: T0 + 1 })), { type: 'wait', until: T0 + MIN, why: 'backoff' });
  const reviewCap = nextAction(atReview(reviewFail('review', 1, 'r1'), reviewFail('review', 1, 'r2'), reviewFail('review', 1, 'r3')), routing());
  assert.deepEqual([reviewCap.type, reviewCap.detail.why], ['needs-you', 'attempt-cap']);
  assert.deepEqual(nextAction(atReview(reviewFail('review', 1, 'r1')), routing({ now: T0 + 1 })), { type: 'wait', until: T0 + MIN, why: 'backoff' });
});

test('route: the per-task cap wins over routing', () => {
  assert.equal(limits.attemptsPerTask, 2);
  const T1 = taskCreated('T1');
  const job = atImplement([T1], ...forTask('T1', [
    { purpose: 'implement', id: 'i1', outcome: 'failed', reason: 'turn-cap', signature: 'turn-cap|one' },
    { purpose: 'implement', id: 'i2', outcome: 'failed', reason: 'stalled', signature: 'stalled|two' },
  ]));
  const action = nextAction(job, routing());
  assert.deepEqual([action.type, action.reason, action.detail.why, action.detail.task], ['needs-you', 'stuck', 'attempt-cap', 'T1']);
});

test('route: a review scope\'s repeated error wins over routing', () => {
  const job = atReview({ ...reviewFail('review', 1, 'r1'), signature: 'invalid-result|same' }, { ...reviewFail('review', 1, 'r2'), signature: 'invalid-result|same' });
  const action = nextAction(job, routing());
  assert.deepEqual([action.type, action.reason, action.detail.why, action.detail.phase], ['needs-you', 'stuck', 'repeated-error', 'spec-review']);
});

test('route: route is returned before the concurrency wait', () => {
  assert.equal(nextAction(build(...authorFail('a1', 'no-result')), routing({ liveSessions: 3 })).type, 'route');
  assert.equal(nextAction(atReview(reviewFail('review', 1, 'r1')), routing({ liveSessions: 3 })).type, 'route');
  const applied = build(...authorFail('a1', 'no-result'), decided('a1', 'retry'));
  assert.deepEqual(nextAction(applied, routing({ liveSessions: 3 })), { type: 'wait', until: null, why: 'concurrency' });
});

test('route: a recorded decision is applied, not re-routed', () => {
  const head = authorFail('a1', 'invalid-result', { summary: 'half done' });
  const retried = nextAction(build(...head, decided('a1', 'retry')), routing());
  assert.deepEqual(retried, {
    type: 'launch', phase: 'spec', task: null, role: 'spec-writer', model: 'claude-opus-5-5', effort: null, maxTurns: 60, n: 2,
    recovery: true, previousAttemptId: 'a1', ...AUTHOR_EXTRAS,
  });
  const handoff = nextAction(build(...head, decided('a1', 'retry-handoff')), routing());
  assert.equal(handoff.type, 'launch');
  assert.equal(handoff.handoff, path.join('/d', 'handoff.md'));
  assert.equal(handoff.model, 'claude-opus-5-5');

  const escalated = nextAction(build(...head, decided('a1', 'escalate', { note: 'the spec needs a human call' })), routing());
  assert.deepEqual(escalated, {
    type: 'needs-you', reason: 'stuck',
    detail: { phase: 'spec', task: null, why: 'router-escalated', lastReason: 'invalid-result', signature: 'invalid-result|x', note: 'the spec needs a human call' },
  });
  const failed = nextAction(build(...head, decided('a1', 'escalate', { ok: false, note: null, error: 'timeout: no answer in 30s' })), routing());
  assert.deepEqual(failed, {
    type: 'needs-you', reason: 'stuck',
    detail: { phase: 'spec', task: null, why: 'router-failed', lastReason: 'invalid-result', signature: 'invalid-result|x', error: 'timeout: no answer in 30s' },
  });

  const reviewer = nextAction(reviewWith([reviewFail('review', 1, 'r1')], decided('r1', 'escalate', { note: 'reviewer keeps crashing' })), routing());
  assert.deepEqual([reviewer.detail.why, reviewer.detail.phase, reviewer.detail.note], ['router-escalated', 'spec-review', 'reviewer keeps crashing']);
  const reviewRetry = nextAction(reviewWith([reviewFail('review', 1, 'r1')], decided('r1', 'retry')), routing());
  assert.deepEqual([reviewRetry.type, reviewRetry.role, reviewRetry.recovery, reviewRetry.handoff], ['launch', 'spec-reviewer', true, null]);
});

test('route: only the decision for the last attempt applies, and the first per attempt wins', () => {
  const older = build(...authorFail('a1', 'no-result'), decided('a1', 'retry'), started('a2', 2), ended('a2', 'failed', { reason: 'stalled', signature: 'stalled|y', at: T0 }));
  const action = nextAction(older, routing());
  assert.deepEqual([action.type, action.forAttemptId, action.attemptsUsed, action.attemptsLeft], ['route', 'a2', 2, 1]);
  const twice = build(...authorFail('a1', 'no-result'), decided('a1', 'retry'), decided('a1', 'escalate'));
  assert.equal(nextAction(twice, routing()).type, 'launch');
});

test('route: retry-alternate without an alternate is router-failed', () => {
  const action = nextAction(build(...authorFail('a1', 'failed'), decided('a1', 'retry-alternate')), routing());
  assert.equal(action.type, 'needs-you');
  assert.equal(action.reason, 'stuck');
  assert.equal(action.detail.why, 'router-failed');
  assert.match(action.detail.error, /alternate/);
});

test('route: a per-task scope routes the implementer and applies retry, retry-alternate and retry-handoff', () => {
  const T1 = taskCreated('T1');
  const failedImpl = forTask('T1', [{ purpose: 'implement', id: 'i1', outcome: 'failed', reason: 'turn-cap', signature: 'turn-cap|' }]);
  const job = atImplement([T1], ...failedImpl);
  assert.deepEqual(nextAction(job, routing()), routeOf({
    forAttemptId: 'i1', phase: 'implement', task: 'T1', role: 'implementer', purpose: 'implement', model: 'claude-sonnet-5-5', alternate: 'claude-opus-5-5', lastModel: 'm',
    reason: 'turn-cap', signature: 'turn-cap|', attemptsUsed: 1, attemptsLeft: 1,
  }));
  const applied = (action) => nextAction(implementWith([T1], failedImpl, decided('i1', action)), routing());
  const base = { phase: 'implement', task: 'T1', purpose: 'implement', taskDef: T1, n: 2, recovery: true, previousAttemptId: 'i1' };
  assert.deepEqual(applied('retry'), launchOf(job, 'implementer', base));
  assert.deepEqual(applied('retry-alternate'), launchOf(job, 'implementer', { ...base, model: 'claude-opus-5-5' }));
  assert.deepEqual(applied('retry-handoff'), launchOf(job, 'implementer', { ...base, handoff: path.join('/d', 'handoff.md') }));
});

// Plan 5: the answer path, the per-scope question cap and the extra review round.

const { answerFor, answeredInScope } = sequencer;
const answered = (forAttemptId, answer = 'A') => [
  { type: 'needs-you', reason: 'question', detail: { attemptId: forAttemptId } },
  { type: 'question-answered', forAttemptId, answer },
];
const withLimits = (over, ...events) => deriveJob([...provisionedEvents({ limits: { ...limits, ...over } }), ...events].map((e, i) => ({ seq: i + 1, at: 1, ...e })));
const asked = (id, n, phase = 'spec', question = `${id}?`) => [started(id, n, { phase }), ended(id, 'question', { question, at: T0 })];

test('answerFor and answeredInScope read job.answers by attempt and scope', () => {
  const job = implementWith([taskCreated('T1'), taskCreated('T2')], [
    { phase: 'spec', purpose: 'author', id: 's1', outcome: 'question', question: 'S?' },
    { phase: 'implement', task: 'T1', purpose: 'implement', id: 'i1', outcome: 'question', question: 'I?' },
    { phase: 'implement', task: 'T2', purpose: 'implement', id: 'i2', outcome: 'question', question: 'J?' },
  ], ...answered('s1', 'Postgres'), ...answered('i1', 'yes'));
  assert.equal(answerFor(job, 's1'), 'Postgres');
  assert.equal(answerFor(job, 'i2'), null);
  assert.equal(answerFor({ answers: undefined }, 's1'), null);
  assert.equal(answeredInScope(job, 'spec'), 1);
  assert.equal(answeredInScope(job, 'implement'), 0);
  assert.equal(answeredInScope(job, 'implement', 'T1'), 1);
  assert.equal(answeredInScope(job, 'implement', 'T2'), 0);
});

test('an answered author question relaunches the phase', () => {
  const open = build(...asked('a1', 1, 'spec', 'Which DB?'));
  assert.deepEqual(nextAction(open, ctx()), { type: 'needs-you', reason: 'question', detail: { attemptId: 'a1', question: 'Which DB?' } });
  const job = build(...asked('a1', 1), ...answered('a1'));
  assert.equal(job.state, 'running');
  assert.deepEqual(nextAction(job, ctx()), {
    type: 'launch', phase: 'spec', task: null, role: 'spec-writer', model: 'claude-opus-5-5', effort: null, maxTurns: 60, n: 2, recovery: true, previousAttemptId: 'a1', ...AUTHOR_EXTRAS,
  });
});

test('an answered question does not consume the attempt cap', () => {
  const events = [...failedAt('a1', 1, T0, 'sig-one'), ...asked('a2', 2), ...answered('a2')];
  const action = nextAction(withLimits({ attemptsPerPhase: 2 }, ...events), ctx({ now: T0 + 60 * MIN }));
  assert.equal(action.type, 'launch');
  assert.equal(action.phase, 'spec');
  assert.equal(action.previousAttemptId, 'a2');
});

test('question cap turns the next question into stuck', () => {
  const twoAnswered = [...asked('a1', 1), ...answered('a1'), ...asked('a2', 2), ...answered('a2')];
  const capped = nextAction(withLimits({ questionsPerScope: 2 }, ...twoAnswered, ...asked('a3', 3)), ctx());
  assert.equal(capped.type, 'needs-you');
  assert.equal(capped.reason, 'stuck');
  assert.equal(capped.detail.why, 'question-cap');
  assert.equal(capped.detail.phase, 'spec');
  assert.equal(capped.detail.attemptId, 'a3');
  assert.equal(capped.detail.question, 'a3?');

  const { questionsPerScope, ...noCap } = limits;
  const legacy = (...events) => deriveJob([...provisionedEvents({ limits: noCap }), ...events].map((e, i) => ({ seq: i + 1, at: 1, ...e })));
  assert.equal(legacy().limits.questionsPerScope, undefined);
  assert.equal(nextAction(legacy(...twoAnswered, ...asked('a3', 3)), ctx()).reason, 'question');
  const third = [...twoAnswered, ...asked('a3', 3), ...answered('a3'), ...asked('a4', 4)];
  assert.equal(nextAction(legacy(...third), ctx()).detail.why, 'question-cap');
});

test('answered questions in other scopes do not count', () => {
  const events = [...asked('p1', 1, 'plan'), ...answered('p1'), ...asked('p2', 2, 'plan'), ...answered('p2'), ...asked('a3', 1)];
  const action = nextAction(withLimits({ questionsPerScope: 2 }, ...events), ctx());
  assert.equal(action.type, 'needs-you');
  assert.equal(action.reason, 'question');
  assert.equal(action.detail.attemptId, 'a3');
});

test('an answered reviewer question relaunches the same purpose and round', () => {
  const specs = [rev(1, 'changes', [F('m1')]), fix(1, { m1: 'fixed' }), { purpose: 'review', round: 2, outcome: 'question', question: 'Q?', id: 'q2' }];
  assert.equal(nextAction(reviewWith(specs), ctx()).reason, 'question');
  const job = reviewWith(specs, ...answered('q2'));
  assert.deepEqual(nextAction(job, ctx()), launchOf(job, 'spec-reviewer', { phase: 'spec-review', purpose: 'review', round: 2, n: 4, recovery: true, previousAttemptId: 'q2' }));
  const loop = (answers) => reviewLoop(attemptsFor(job, 'spec-review'), { ...PHASE_LOOP, answers });
  assert.equal(loop(undefined).type, 'question-open');
  assert.deepEqual(loop(new Map([['q2', 'A']])), L('review', 2, 'reviewer'));
});

// Spec-review and implement capped at one round, so the extra round is round 2.
const ONE_ROUND = MILESTONE_2_PIPELINE.map((p) => (p.phase === 'spec-review' || p.phase === 'implement' ? { ...p, maxRounds: 1 } : p));
const oneRound = (over, ...events) => deriveJob([...provisionedEvents({ pipeline: ONE_ROUND, limits: { ...limits, ...over } }), ...events].map((e, i) => ({ seq: i + 1, at: 1, ...e })));
// Raw events (with a `type`) pass through; anything else is an attempt spec.
const items = (list) => list.flatMap((x) => (x.type ? [x] : attempt(x)));
const extra = (...list) => oneRound({}, ...upTo('spec-review'), ...items(list));
const B1 = F('B1', 'blocker');
const B2 = F('B2', 'blocker');
const M1 = F('M1');
const confirms = (id, attemptId, round = null) => ({ ...ver([{ id, verified: true, evidence: `${id} reproduced` }]), id: attemptId, round });
const disputes = (id, round = null) => ({ ...ver([{ id, verified: false, evidence: `${id} is fine` }]), round });
const confirmedB1 = [rev(1, 'changes', [B1]), fix(1, { B1: 'declined: no' }, true), confirms('B1', 'v1')];
const pick = (action, ...keys) => Object.fromEntries(keys.map((k) => [k, action[k]]));

test('an answered confirmed blocker gets one extra round', () => {
  assert.equal(nextAction(extra(...confirmedB1), ctx()).reason, 'question');
  const afterAnswer = [...confirmedB1, ...answered('v1')];
  assert.deepEqual(
    pick(nextAction(extra(...afterAnswer), ctx()), 'type', 'role', 'purpose', 'round', 'final', 'reviewFindings'),
    { type: 'launch', role: 'spec-writer', purpose: 'fix', round: 2, final: true, reviewFindings: [B1] },
  );
  const fixed = [...afterAnswer, fix(2, { B1: 'fixed' }, true)];
  assert.deepEqual(pick(nextAction(extra(...fixed), ctx()), 'type', 'role', 'purpose', 'round'), { type: 'launch', role: 'spec-reviewer', purpose: 'review', round: 2 });
  assert.deepEqual(nextAction(extra(...fixed, rev(2, 'approve')), ctx()), { type: 'complete-phase', phase: 'spec-review', visit: 1, unresolved: [], verification: [] });

  const raised = [...fixed, rev(2, 'changes', [B2])];
  assert.deepEqual(
    pick(nextAction(extra(...raised), ctx()), 'type', 'role', 'purpose', 'round', 'contested'),
    { type: 'launch', role: 'verifier', purpose: 'verify', round: 2, contested: ['B2'] },
  );
  const again = nextAction(extra(...raised, confirms('B2', 'v2', 2)), ctx());
  assert.deepEqual(pick(again, 'type', 'reason'), { type: 'needs-you', reason: 'question' });
  assert.equal(again.detail.attemptId, 'v2');
  assert.match(again.detail.question, /B2 text/);
  assert.deepEqual(nextAction(extra(...raised, disputes('B2', 2)), ctx()), {
    type: 'complete-phase', phase: 'spec-review', visit: 1,
    unresolved: [{ ...B2, status: 'disputed-not-verified' }],
    verification: [{ id: 'B2', verified: false, evidence: 'B2 is fine' }],
  });

  const third = nextAction(extra(...raised, confirms('B2', 'v2', 2), ...answered('v2')), ctx());
  assert.deepEqual(pick(third, 'purpose', 'round', 'final', 'reviewFindings'), { purpose: 'fix', round: 3, final: true, reviewFindings: [B2] });
  const capped = nextAction(oneRound({ questionsPerScope: 1 }, ...upTo('spec-review'), ...items([...raised, confirms('B2', 'v2', 2)])), ctx());
  assert.deepEqual(pick(capped, 'type', 'reason'), { type: 'needs-you', reason: 'stuck' });
  assert.equal(capped.detail.why, 'question-cap');
  assert.equal(capped.detail.attemptId, 'v2');
  assert.equal(capped.detail.question, again.detail.question);
});

test('carried minors survive the extra round', () => {
  const head = [rev(1, 'changes', [B1, M1]), fix(1, { B1: 'declined: no', M1: 'open' }, true), confirms('B1', 'v1'), ...answered('v1'), fix(2, { B1: 'fixed' }, true)];
  const approved = nextAction(extra(...head, rev(2, 'approve')), ctx());
  assert.equal(approved.type, 'complete-phase');
  assert.deepEqual(approved.unresolved, [{ ...M1, status: 'open' }]);
  const disputed = nextAction(extra(...head, rev(2, 'changes', [B2]), disputes('B2', 2)), ctx());
  assert.equal(disputed.type, 'complete-phase');
  assert.deepEqual(disputed.unresolved, [{ ...M1, status: 'open' }, { ...B2, status: 'disputed-not-verified' }]);
});

test('blockers the base verifier disputed survive the extra round', () => {
  const B3 = F('B3', 'blocker');
  const split = { ...ver([{ id: 'B1', verified: true, evidence: 'B1 reproduced' }, { id: 'B3', verified: false, evidence: 'B3 is fine' }]), id: 'v1' };
  const head = [rev(1, 'changes', [B1, B3, M1]), fix(1, { B1: 'declined: no', B3: 'declined: no', M1: 'open' }, true), split, ...answered('v1')];
  assert.deepEqual(pick(nextAction(extra(...head), ctx()), 'purpose', 'round', 'reviewFindings'), { purpose: 'fix', round: 2, reviewFindings: [B1] });
  const approved = nextAction(extra(...head, fix(2, { B1: 'fixed' }, true), rev(2, 'approve')), ctx());
  assert.equal(approved.type, 'complete-phase');
  assert.deepEqual(approved.unresolved, [{ ...B3, status: 'disputed-not-verified' }, { ...M1, status: 'open' }]);
});

test('route: attemptsUsed in an author phase excludes an answered question', () => {
  const job = build(...asked('a1', 1), ...answered('a1'), ...authorFail('a2', 'invalid-result'));
  const action = nextAction(job, routing());
  assert.equal(action.type, 'route');
  assert.equal(action.forAttemptId, 'a2');
  assert.equal(action.attemptsUsed, 1);
  assert.equal(action.attemptsLeft, 2);
});

test('the extra round in a task loop', () => {
  const T1 = taskCreated('T1');
  const task = (...list) => oneRound({}, ...upTo('implement'), ev.tasksLoaded([T1]), ...items(list.map((x) => (x.type ? x : { phase: 'implement', task: 'T1', ...x }))));
  const head = [{ purpose: 'implement' }, trev(1, 'changes', [B1]), fix(1, { B1: 'declined: no' }, true), confirms('B1', 'tv1'), ...answered('tv1')];
  assert.deepEqual(
    pick(nextAction(task(...head), ctx()), 'type', 'role', 'task', 'purpose', 'round', 'final', 'reviewFindings'),
    { type: 'launch', role: 'implementer', task: 'T1', purpose: 'fix', round: 2, final: true, reviewFindings: [B1] },
  );
  const fixed = [...head, fix(2, { B1: 'fixed' }, true)];
  assert.deepEqual(pick(nextAction(task(...fixed), ctx()), 'type', 'role', 'task', 'purpose', 'round'), { type: 'launch', role: 'task-reviewer', task: 'T1', purpose: 'task-review', round: 2 });
  assert.deepEqual(pick(nextAction(task(...fixed, trev(2, 'approve')), ctx()), 'type', 'phase', 'unresolved'), { type: 'complete-phase', phase: 'implement', unresolved: [] });
  const raised = [...fixed, trev(2, 'changes', [B2])];
  assert.deepEqual(pick(nextAction(task(...raised), ctx()), 'type', 'role', 'purpose', 'round', 'contested'), { type: 'launch', role: 'verifier', purpose: 'verify', round: 2, contested: ['B2'] });
  const again = nextAction(task(...raised, confirms('B2', 'tv2', 2)), ctx());
  assert.deepEqual(pick(again, 'type', 'reason'), { type: 'needs-you', reason: 'question' });
  assert.equal(again.detail.task, 'T1');
  assert.equal(again.detail.attemptId, 'tv2');
});

test('attemptContext rebuilds the extra-round fix', () => {
  const fixing = extra(...confirmedB1, ...answered('v1'), { purpose: 'fix', round: 2, final: true, outcome: null, id: 'xf2' });
  assert.deepEqual(contextOf(fixing, 'xf2'), { purpose: 'fix', round: 2, final: true, task: null, taskDef: null, reviewFindings: [B1], contested: null, openQuestions: null, askedIds: null, ...CONTEXT_EXTRAS });
  const verifying = extra(...confirmedB1, ...answered('v1'), fix(2, { B1: 'fixed' }, true), rev(2, 'changes', [B2]), { purpose: 'verify', round: 2, outcome: null, id: 'xv2' });
  assert.deepEqual(contextOf(verifying, 'xv2').contested, ['B2']);
});

// Plan 5: the automatic brainstorm (Decisions 1, 4, 5, 8 and 14).

const { brainstormLog } = sequencer;
const BRAINSTORM_PIPELINE = defaultConfig().pipeline;
const bs = (over, ...events) => deriveJob([...provisionedEvents({ pipeline: BRAINSTORM_PIPELINE, limits: { ...limits, ...over } }), ...events].map((e, i) => ({ seq: i + 1, at: 1, ...e })));
const Q1 = { id: 'Q1', text: 'Which database?' };
const Q2 = { id: 'Q2', text: 'Who signs in?' };
const Q3 = { id: 'Q3', text: 'Which port?' };
const Q4 = { id: 'Q4', text: 'Which region?' };
const bsStarted = (id, purpose, over = {}) => ({
  type: 'attempt-started', attemptId: id, phase: 'brainstorm', task: null, role: purpose === 'ask' ? 'brainstormer' : 'stand-in', model: 'claude-opus-5-5', n: 1, purpose, dir: `/d/${id}`, ...over,
});
const sess = (id) => ({ type: 'attempt-session', attemptId: id, sessionId: `sess-${id}` });
const askDone = (id, questions, { final = false, ...end } = {}) => [bsStarted(id, 'ask', { final }), sess(id), ended(id, 'done', { questions, at: T0, ...end })];
const replied = (id, answers, end = {}) => [bsStarted(id, 'answer'), sess(id), ended(id, 'done', { answers, at: T0 + 1, ...end })];
const escalated = (id, questionId, answers) => [
  bsStarted(id, 'answer'), sess(id),
  ended(id, 'question', { question: `Please decide ${questionId}`, escalated: questionId, answers, summary: `${questionId} is a product call`, at: T0 + 2 }),
];
const userAnswer = (forAttemptId, answer, at = T0 + 3) => [
  { type: 'needs-you', reason: 'question', detail: { attemptId: forAttemptId } },
  { type: 'question-answered', forAttemptId, answer, at },
];
const A = (id, tag = 'from-idea') => ({ id, tag, answer: `${id} answer`, reason: `${id} reason` });
const BS = { phase: 'brainstorm' };

test('brainstorm starts with an ask', () => {
  const job = bs({});
  assert.deepEqual(nextAction(job, ctx()), launchOf(job, 'brainstormer', { ...BS, purpose: 'ask', final: false, askedIds: [] }));
});

test('open questions go to the stand-in', () => {
  const job = bs({}, ...askDone('b1', [Q1, Q2]));
  assert.deepEqual(nextAction(job, ctx()), launchOf(job, 'stand-in', { ...BS, n: 2, purpose: 'answer', openQuestions: [Q1, Q2] }));
});

test('answered batch goes back to the brainstormer', () => {
  const job = bs({}, ...askDone('b1', [Q1, Q2]), ...replied('s1', [A('Q1'), A('Q2', 'assumed')]));
  assert.deepEqual(nextAction(job, ctx()), launchOf(job, 'brainstormer', { ...BS, n: 3, purpose: 'ask', askedIds: ['Q1', 'Q2'] }));
});

test('brainstormLog lists every exchange with tag, reason and record references', () => {
  assert.deepEqual(brainstormLog(bs({})), []);
  assert.deepEqual(brainstormLog(build()), [], 'a pipeline without a brainstorm has no log');
  const open = brainstormLog(bs({}, ...askDone('b1', [Q1])));
  assert.deepEqual(open, [{ ...Q1, askedBy: 'b1', askedSession: 'sess-b1', answer: null, tag: null, reason: null, answeredBy: null, answeredSession: null, at: null }]);

  const job = bs({}, ...askDone('b1', [Q1, Q2]), ...replied('s1', [A('Q1'), A('Q2', 'assumed')]));
  const log = brainstormLog(job);
  assert.deepEqual(log, [
    { ...Q1, askedBy: 'b1', askedSession: 'sess-b1', answer: 'Q1 answer', tag: 'from-idea', reason: 'Q1 reason', answeredBy: 's1', answeredSession: 'sess-s1', at: T0 + 1 },
    { ...Q2, askedBy: 'b1', askedSession: 'sess-b1', answer: 'Q2 answer', tag: 'assumed', reason: 'Q2 reason', answeredBy: 's1', answeredSession: 'sess-s1', at: T0 + 1 },
  ]);
  const byId = (id) => job.attempts.find((a) => a.attemptId === id);
  for (const entry of log) {
    assert.ok(byId(entry.askedBy) && byId(entry.answeredBy));
    assert.equal(entry.askedSession, byId(entry.askedBy).sessionId);
    assert.equal(entry.answeredSession, byId(entry.answeredBy).sessionId);
  }
  const unknown = bs({}, bsStarted('b1', 'ask'), ended('b1', 'done', { questions: [Q1] }));
  assert.equal(brainstormLog(unknown)[0].askedSession, null);
});

test('stand-in escalation waits on the user', () => {
  const events = [...askDone('b1', [Q1, Q2]), ...escalated('s1', 'Q2', [A('Q1')])];
  const action = nextAction(bs({}, ...events), ctx());
  assert.deepEqual(action, {
    type: 'needs-you',
    reason: 'question',
    detail: {
      kind: 'stand-in',
      attemptId: 's1',
      question: 'Please decide Q2',
      brainstormQuestion: Q2,
      reason: 'Q2 is a product call',
      record: { jobId: 'j1', questionId: 'Q2', askedBy: 'b1', attemptId: 's1' },
      phase: 'brainstorm',
      task: null,
    },
  });

  const job = bs({}, ...events, ...userAnswer('s1', 'Postgres'));
  assert.equal(job.state, 'running');
  const log = brainstormLog(job);
  assert.equal(log[0].tag, 'from-idea');
  assert.deepEqual(log[1], { ...Q2, askedBy: 'b1', askedSession: 'sess-b1', answer: 'Postgres', tag: 'from-you', reason: null, answeredBy: 's1', answeredSession: null, at: T0 + 3 });
  const next = nextAction(job, ctx());
  assert.deepEqual(pick(next, 'type', 'role', 'purpose', 'final', 'askedIds', 'openQuestions', 'recovery', 'previousAttemptId'), {
    type: 'launch', role: 'brainstormer', purpose: 'ask', final: false, askedIds: ['Q1', 'Q2'], openQuestions: null, recovery: false, previousAttemptId: null,
  });
});

test('exchange cap forces a final ask; failed finals end in attempt-cap', () => {
  const one = [...askDone('b1', [Q1]), ...replied('s1', [A('Q1')])];
  assert.equal(nextAction(bs({ brainstormExchanges: 2 }, ...one), ctx()).final, false);
  const two = [...one, ...askDone('b2', [Q2]), ...replied('s2', [A('Q2', 'from-project')])];
  const final = nextAction(bs({ brainstormExchanges: 2 }, ...two), ctx());
  assert.deepEqual(pick(final, 'type', 'role', 'purpose', 'final', 'askedIds'), { type: 'launch', role: 'brainstormer', purpose: 'ask', final: true, askedIds: ['Q1', 'Q2'] });

  const fromYou = [...askDone('b1', [Q1, Q2]), ...escalated('s1', 'Q2', [A('Q1')]), ...userAnswer('s1', 'Postgres')];
  assert.equal(nextAction(bs({ brainstormExchanges: 2 }, ...fromYou), ctx()).final, false, 'from-you answers do not count');

  const failedFinal = (id, signature) => [bsStarted(id, 'ask', { final: true }), ended(id, 'failed', { reason: 'invalid-result', signature, at: T0 })];
  const retried = nextAction(bs({ brainstormExchanges: 2, attemptsPerPhase: 2 }, ...two, ...failedFinal('f1', 'sig-1')), ctx({ now: T0 + 10 * MIN }));
  assert.deepEqual(pick(retried, 'type', 'purpose', 'final', 'recovery', 'previousAttemptId'), { type: 'launch', purpose: 'ask', final: true, recovery: true, previousAttemptId: 'f1' });
  const capped = nextAction(bs({ brainstormExchanges: 2, attemptsPerPhase: 2 }, ...two, ...failedFinal('f1', 'sig-1'), ...failedFinal('f2', 'sig-2')), ctx({ now: T0 + 10 * MIN }));
  assert.equal(capped.type, 'needs-you');
  assert.equal(capped.reason, 'stuck');
  assert.equal(capped.detail.why, 'attempt-cap');
  assert.equal(capped.detail.phase, 'brainstorm');
});

test('token cap forces a final ask', () => {
  const run = (askTokens, answerTokens) => bs({ brainstormTokens: 1000 }, ...askDone('b1', [Q1], { tokens: askTokens }), ...replied('s1', [A('Q1')], { tokens: answerTokens }));
  assert.equal(nextAction(run(600, 399), ctx()).final, false);
  assert.equal(nextAction(run(600, 400), ctx()).final, true);
  assert.equal(nextAction(run(1000, null), ctx()).final, true);
  assert.equal(nextAction(run(999, null), ctx()).final, false, 'tokens: null counts 0');
  const uncapped = bs({}, ...askDone('b1', [Q1], { tokens: 10_000_000 }), ...replied('s1', [A('Q1')]));
  assert.equal(nextAction(uncapped, ctx()).final, false, 'brainstormTokens null is no cap');
});

test('question cap applies to stand-in escalations', () => {
  const events = [
    ...askDone('b1', [Q1, Q2]), ...escalated('s1', 'Q2', [A('Q1')]), ...userAnswer('s1', 'Postgres'),
    ...askDone('b2', [Q3, Q4]), ...escalated('s2', 'Q4', [A('Q3')]),
  ];
  const action = nextAction(bs({ questionsPerScope: 1 }, ...events), ctx());
  assert.equal(action.type, 'needs-you');
  assert.equal(action.reason, 'stuck');
  assert.equal(action.detail.why, 'question-cap');
  assert.equal(action.detail.phase, 'brainstorm');
  assert.equal(action.detail.attemptId, 's2');
  assert.equal(action.detail.question, 'Please decide Q4');
  assert.equal(nextAction(bs({ questionsPerScope: 2 }, ...events), ctx()).detail.kind, 'stand-in');
});

test('a failed stand-in attempt retries the stand-in', () => {
  const job = bs({}, ...askDone('b1', [Q1, Q2]), bsStarted('s1', 'answer'), ended('s1', 'failed', { reason: 'no-result', signature: 'no-result|', at: T0 }));
  assert.deepEqual(nextAction(job, ctx()), { type: 'wait', until: T0 + MIN, why: 'backoff' });
  assert.deepEqual(nextAction(job, ctx({ now: T0 + MIN })), launchOf(job, 'stand-in', { ...BS, n: 3, recovery: true, previousAttemptId: 's1', purpose: 'answer', openQuestions: [Q1, Q2] }));
});

test('an interrupted stand-in answer relaunches the stand-in on the same batch', () => {
  const job = bs({}, ...askDone('b1', [Q1, Q2]), bsStarted('s1', 'answer'), ended('s1', 'interrupted', { at: T0 }));
  assert.deepEqual(nextAction(job, ctx({ now: T0 })), launchOf(job, 'stand-in', { ...BS, n: 2, recovery: true, previousAttemptId: 's1', purpose: 'answer', openQuestions: [Q1, Q2] }));
});

test('attemptContext rebuilds ask and answer context', () => {
  const NONE = { round: null, task: null, taskDef: null, reviewFindings: null, contested: null, ...CONTEXT_EXTRAS };
  const first = bs({}, bsStarted('b1', 'ask'));
  assert.deepEqual(nextAction(first, ctx()), { type: 'none' });
  assert.deepEqual(contextOf(first, 'b1'), { ...NONE, purpose: 'ask', final: false, openQuestions: null, askedIds: [] });

  const asked = askDone('b1', [Q1, Q2]);
  const answering = bs({}, ...asked, bsStarted('s1', 'answer'));
  assert.deepEqual(contextOf(answering, 's1'), { ...NONE, purpose: 'answer', final: false, openQuestions: [Q1, Q2], askedIds: null });
  assert.deepEqual(contextOf(answering, 's1').openQuestions, nextAction(bs({}, ...asked), ctx()).openQuestions);

  const settled = [...asked, ...replied('s1', [A('Q1'), A('Q2')])];
  const asking = bs({ brainstormExchanges: 2 }, ...settled, bsStarted('b2', 'ask', { final: true }));
  const launched = nextAction(bs({ brainstormExchanges: 2 }, ...settled), ctx());
  const context = contextOf(asking, 'b2');
  assert.deepEqual(context, { ...NONE, purpose: 'ask', final: true, openQuestions: null, askedIds: ['Q1', 'Q2'] });
  assert.deepEqual(pick(context, 'final', 'askedIds'), pick(launched, 'final', 'askedIds'));
});

test('test routing follows the test flag, not the id', () => {
  const pipeline = (flag) => [
    { phase: 'diagnose', kind: 'author', role: 'planner', inputs: ['idea'], outputs: ['diagnosis', 'tasks'] },
    { phase: 'fix', kind: 'per-task', role: 'implementer', inputs: ['tasks'] },
    { phase: 'verify', kind: 'author', role: 'tester', inputs: ['diagnosis', 'tasks'], outputs: ['testReport'], ...(flag ? { test: true } : {}) },
    { phase: 'accept', kind: 'human', inputs: ['testReport'] },
  ];
  const workflow = { id: 'troubleshoot', name: 'Troubleshooting', source: 'built-in', file: '/w/troubleshoot.json' };
  const artifacts = { diagnosis: 'd.md', tasks: 't.json', testReport: 'r.md' };
  const atVerify = (flag) => deriveJob([
    ...provisionedEvents({ pipeline: pipeline(flag), workflow, artifacts }),
    ev.phaseCompleted('diagnose', 1), ev.tasksLoaded([taskCreated('T1')]), ev.phaseCompleted('fix', 1),
    ...attempt({ id: 'v1', phase: 'verify', purpose: flag ? 'test' : 'author', outcome: 'failed', reason: 'failed', signature: 'sig-v1', findings: TF }),
  ].map((e, i) => ({ seq: i + 1, at: 1, ...e })));

  const flagged = atVerify(true);
  assert.equal(flagged.phaseId, 'verify');
  assert.deepEqual(nextAction(flagged, ctx()), { type: 'route-test-failure', attemptId: 'v1', findings: TF });
  assert.deepEqual(routeTestFailure(flagged, flagged.pipeline[2]), { attemptId: 'v1', findings: TF });

  const plain = atVerify(false);
  assert.equal(plain.phaseId, 'verify');
  assert.notEqual(nextAction(plain, ctx({ now: T0 + 60 * MIN })).type, 'route-test-failure');
  assert.equal(nextAction(plain, ctx({ now: T0 + 60 * MIN })).purpose, 'author');
});

test('an attempt the folder gate ended is not counted toward caps, repeated-error, back-off or recovery', () => {
  const gated = (id, n, at) => [started(id, n, { recovery: false, previousAttemptId: null }), ended(id, 'failed', { reason: 'folder-changed', signature: 'folder-changed|this folder is on main', at })];
  const fresh = nextAction(build(...gated('f1', 1, T0), ...gated('f2', 1, T0), ...gated('f3', 1, T0)), ctx({ now: T0 }));
  assert.deepEqual(fresh, nextAction(build(), ctx()));

  const T1 = T0 + 100_000;
  const afterReal = build(...failedAt('a1', 1, T0, 'sig-one'), ...gated('f1', 2, T1));
  assert.deepEqual(nextAction(afterReal, ctx({ now: T0 + 59_999 })), { type: 'wait', until: T0 + 60_000, why: 'backoff' });
  const retry = nextAction(afterReal, ctx({ now: T0 + 60_000 }));
  assert.deepEqual([retry.type, retry.n, retry.recovery, retry.previousAttemptId], ['launch', 2, true, 'a1']);
  assert.deepEqual(attemptsFor(afterReal, 'spec').map((a) => a.attemptId), ['a1']);

  const review = atReview(...[1, 2, 3].map(() => ({ purpose: 'review', round: 1, outcome: 'failed', reason: 'folder-changed', signature: 'folder-changed|x' })));
  assert.deepEqual(nextAction(review, ctx()), launchOf(review, 'spec-reviewer', { phase: 'spec-review', purpose: 'review', round: 1 }));
});

// Retry on a stuck job: the scope's failed attempts stop counting and the next
// launch resumes from the stuck attempt.
const stuckAt = (detail) => ({ type: 'needs-you', reason: 'stuck', detail: { phase: 'spec', task: null, ...detail } });
const withRetry = (events, over = {}) => {
  const needsYouSeq = provisionedEvents().length + events.length;
  return build(...events, { type: 'job-retried', needsYouSeq, phase: 'spec', task: null, fromAttemptId: 'a3', handoff: '/d/handoff.md', note: 'from code only', ...over });
};

test('a Retry on a capped phase forgets its failed attempts and resumes from the stuck attempt with handoff and note', () => {
  const capped = [...failedAt('a1', 1, T0, 's1'), ...failedAt('a2', 2, T0, 's2'), ...failedAt('a3', 3, T0, 's3'), stuckAt({ why: 'attempt-cap' })];
  const job = withRetry(capped);
  assert.equal(job.state, 'running');
  assert.deepEqual(job.attempts.map((a) => a.retried), [true, true, true]);
  assert.deepEqual(attemptsFor(job, 'spec'), []);
  assert.deepEqual(nextAction(job, ctx({ now: T0 })), {
    type: 'launch', phase: 'spec', task: null, role: 'spec-writer', model: 'claude-opus-5-5', effort: null, maxTurns: 60, n: 1, recovery: true, previousAttemptId: 'a3',
    ...AUTHOR_EXTRAS, handoff: '/d/handoff.md', retryNote: 'from code only',
  });

  const retried = { type: 'job-retried', needsYouSeq: provisionedEvents().length + capped.length, phase: 'spec', task: null, fromAttemptId: 'a3', handoff: null, note: null };
  const after = build(...capped, retried, started('a4', 1), ended('a4', 'failed', { reason: 'no-result', signature: 's4', at: T0 }));
  assert.equal(after.retries[0].consumedBy, 'a4');
  assert.deepEqual(nextAction(after, ctx({ now: T0 + 1 })), { type: 'wait', until: T0 + 60_000, why: 'backoff' });
  const next = nextAction(after, ctx({ now: T0 + 60_000 }));
  assert.deepEqual([next.n, next.previousAttemptId, next.handoff, 'retryNote' in next], [2, 'a4', null, false]);
});

test('a Retry after a repeated error or a router verdict launches without asking the router again', () => {
  const sig = 'failed|same';
  const repeated = withRetry([...failedAt('a1', 1, T0, sig), ...failedAt('a3', 2, T0, sig), stuckAt({ why: 'repeated-error' })], { handoff: null, note: null });
  const a = nextAction(repeated, ctx({ now: T0, routing: true }));
  assert.deepEqual([a.type, a.n, a.previousAttemptId, a.handoff, 'retryNote' in a], ['launch', 1, 'a3', null, false]);

  const routed = [started('a3', 1), ended('a3', 'failed', { reason: 'failed', signature: 's', at: T0 }),
    { type: 'router-decided', forAttemptId: 'a3', action: 'escalate', ok: false, error: 'timeout' }, stuckAt({ why: 'router-failed' })];
  const b = nextAction(withRetry(routed), ctx({ now: T0, routing: true }));
  assert.deepEqual([b.type, b.previousAttemptId, b.handoff], ['launch', 'a3', '/d/handoff.md']);
});

test('job-retried is ignored unless the job is stuck, and only forgets its own scope', () => {
  const running = build(...failedAt('a1', 1, T0, 's1'), { type: 'job-retried', needsYouSeq: null, phase: 'spec', task: null, fromAttemptId: 'a1', handoff: null, note: null });
  assert.deepEqual([running.state, running.attempts[0].retried, running.retries], ['running', false, []]);

  const question = build(started('a1', 1), ended('a1', 'question', { question: 'Q?' }), { type: 'needs-you', reason: 'question', detail: { attemptId: 'a1', question: 'Q?' } },
    { type: 'job-retried', needsYouSeq: provisionedEvents().length + 3, phase: 'spec', task: null, fromAttemptId: 'a1', handoff: null, note: null });
  assert.deepEqual([question.state, question.reason], ['needs-you', 'question']);

  const T1 = taskCreated('T1');
  const T2 = taskCreated('T2');
  const events = [...upTo('implement'), ev.tasksLoaded([T1, T2]),
    ...[{ id: 'x1', task: 'T1' }, { id: 'x2', task: 'T2' }].flatMap(({ id, task }) => attempt({ id, phase: 'implement', task, purpose: 'implement', outcome: 'failed', reason: 'failed', signature: `s-${id}` }))];
  const stuck = { type: 'needs-you', reason: 'stuck', detail: { phase: 'implement', task: 'T1', why: 'attempt-cap' } };
  const seq = provisionedEvents({ pipeline: MILESTONE_2_PIPELINE }).length + events.length + 1;
  const job = m2(...events, stuck, { type: 'job-retried', needsYouSeq: seq, phase: 'implement', task: 'T1', fromAttemptId: 'x1', handoff: null, note: null });
  assert.equal(job.state, 'running');
  assert.deepEqual(job.attempts.filter((x) => x.phase === 'implement').map((x) => [x.attemptId, x.retried]), [['x1', true], ['x2', false]]);
});

// Give feedback: a ready-to-try Feature job re-enters triage, its task-writing
// phase, plan review, per-task and test phases, each scoped to its round.
const FEATURE = JSON.parse(readFileSync(new URL('../workflows/feature.json', import.meta.url), 'utf8'));
const { triage: _noTriage, ...preTriageModels } = defaultConfig().models;
const featureStart = provisionedEvents({ pipeline: FEATURE.phases, workflow: { id: 'feature' }, artifacts: FEATURE.artifacts, artifactRoot: 'ledger', models: preTriageModels });
// A feedback-given with no forNeedsYouSeq answers the latest needs-you.
const fj = (...events) => {
  let ready = null;
  return deriveJob([...featureStart, ...events].map((e, i) => {
    const out = { seq: i + 1, at: 1, ...e };
    if (e.type === 'needs-you') ready = out.seq;
    if (e.type === 'feedback-given' && e.forNeedsYouSeq === undefined) out.forNeedsYouSeq = ready;
    return out;
  }));
};
// One attempt in feedback round `fr` (0 leaves feedbackRound off, as old logs do).
function fa({ id, phase, purpose, fr = 0, ord = null, task = null, round = null, role = 'r', outcome = 'done', ...end }) {
  const s = { type: 'attempt-started', attemptId: id, phase, task, role, model: 'm', n: 1, purpose, round, final: false, dir: '/d', ...(fr ? { feedbackRound: fr } : {}), ...(ord != null ? { reportOrdinal: ord } : {}) };
  return outcome == null ? [s] : [s, { type: 'attempt-ended', attemptId: id, outcome, at: T0, ...end }];
}
const READY = { type: 'needs-you', reason: 'ready-to-try', detail: { phase: 'accept' } };
const FT1 = taskCreated('T1');
const round0 = [
  ev.phaseCompleted('brainstorm', 1), ev.phaseCompleted('spec', 1), ev.phaseCompleted('spec-review', 1),
  ...fa({ id: 'p0', phase: 'plan', purpose: 'author' }),
  ...fa({ id: 'r0', phase: 'plan-review', purpose: 'review', round: 1, verdict: 'approve', findings: [] }), ev.phaseCompleted('plan-review', 1),
  ev.tasksLoaded([FT1]),
  ...fa({ id: 'i0', phase: 'implement', task: 'T1', purpose: 'implement' }),
  ...fa({ id: 'tr0', phase: 'implement', task: 'T1', purpose: 'task-review', round: 1, verdict: 'approve', findings: [] }),
  ev.phaseCompleted('implement', 1),
  ...fa({ id: 't0', phase: 'test', purpose: 'test' }),
  READY,
];
const given = (round, over = {}) => ({ type: 'feedback-given', round, text: `feedback ${round}`, triageModel: { model: 'claude-sonnet-5-5', effort: null, maxTurns: 20 }, baseline: {}, pendingChanges: {}, ...over });
const triaged = (round, route, id = `tri${round}`) => fa({ id, phase: 'accept', purpose: 'triage', role: 'triage', fr: round, triage: { route, summary: 's', requirementChanges: [] } });
const routedTo = (round, route, over = {}) => ({ type: 'feedback-routed', round, attemptId: `tri${round}`, route, ...over });
const doneRoundTask = (id, fr) => [
  ...fa({ id: `i-${id}`, phase: 'implement', task: id, purpose: 'implement', fr }),
  ...fa({ id: `tr-${id}`, phase: 'implement', task: id, purpose: 'task-review', round: 1, verdict: 'approve', findings: [], fr }),
];
// A whole subplan round, from feedback back to ready-to-try: visits plan,
// plan-review and implement are 1 + round when it ends.
const subplanRound = (round, { planner = fa({ id: `p${round}`, phase: 'plan', purpose: 'feedback-plan', fr: round }) } = {}) => [
  given(round), ...triaged(round, 'subplan'), routedTo(round, 'subplan'),
  ...planner,
  ...fa({ id: `r${round}`, phase: 'plan-review', purpose: 'review', round: 1, verdict: 'approve', findings: [], fr: round }), ev.phaseCompleted('plan-review', 1 + round),
  { type: 'tasks-appended', round, tasks: [taskCreated(`B${round}`)] },
  ...doneRoundTask(`B${round}`, round), ev.phaseCompleted('implement', 1 + round),
  ...fa({ id: `t${round}`, phase: 'test', purpose: 'test', fr: round, ord: 1 }),
  READY,
];
const ROUND_LAUNCH = { type: 'launch', task: null, effort: null, n: 1, recovery: false, previousAttemptId: null, round: null, final: false, taskDef: null, reviewFindings: null, contested: null, handoff: null, openQuestions: null, askedIds: null, liveChat: false, liveOnRequest: false };

test('ready-to-try with no round needs the user', () => {
  assert.deepEqual(fj(...round0).feedbackRound, 0);
  assert.deepEqual(nextAction(fj(...round0.slice(0, -1)), ctx()), READY);
  assert.deepEqual(nextAction(fj(...round0, ...subplanRound(1).slice(0, -1)), ctx()), READY, 'a routed round back at the human phase');
});

test('a new round launches triage', () => {
  const job = fj(...round0, given(1));
  assert.equal(job.models.triage, undefined, 'a job created before triage existed');
  assert.deepEqual(nextAction(job, ctx()), { ...ROUND_LAUNCH, phase: 'accept', role: 'triage', model: 'claude-sonnet-5-5', maxTurns: 20, purpose: 'triage', feedbackRound: 1 });
  const opus = fj(...round0, given(1, { triageModel: { model: 'claude-opus-5-5', effort: 'high', maxTurns: 7 } }));
  assert.deepEqual(pick(nextAction(opus, ctx()), 'model', 'effort', 'maxTurns'), { model: 'claude-opus-5-5', effort: 'high', maxTurns: 7 });
  assert.deepEqual(nextAction(job, ctx({ liveSessions: 3 })), { type: 'wait', until: null, why: 'concurrency' });
  assert.deepEqual(nextAction(fj(...round0, given(1), ...fa({ id: 'tri1', phase: 'accept', purpose: 'triage', fr: 1, outcome: null })), ctx()), { type: 'none' });
});

test('a done triage routes', () => {
  const job = fj(...round0, given(1), ...triaged(1, 'subplan'));
  assert.deepEqual(nextAction(job, ctx()), { type: 'route-feedback', round: 1, attemptId: 'tri1' });
});

test('triage question then answer relaunches triage', () => {
  const asking = [...round0, given(1), ...fa({ id: 'tri1', phase: 'accept', purpose: 'triage', fr: 1, outcome: 'question', question: 'Which page?' })];
  const open = nextAction(fj(...asking), ctx());
  assert.deepEqual([open.type, open.reason, open.detail.attemptId, open.detail.question], ['needs-you', 'question', 'tri1', 'Which page?']);
  const job = fj(...asking, ...answered('tri1', 'The index'));
  assert.equal(job.state, 'running');
  const action = nextAction(job, ctx());
  assert.deepEqual(pick(action, 'type', 'phase', 'role', 'purpose', 'recovery', 'previousAttemptId', 'feedbackRound'), { type: 'launch', phase: 'accept', role: 'triage', purpose: 'triage', recovery: true, previousAttemptId: 'tri1', feedbackRound: 1 });
});

test('subplan round launches feedback-plan, not a recovery of round 0', () => {
  const job = fj(...round0, given(1), ...triaged(1, 'subplan'), routedTo(1, 'subplan'));
  assert.equal(job.phaseId, 'plan');
  assert.deepEqual(attemptsFor(job, 'plan').map((a) => a.attemptId), []);
  assert.deepEqual(attemptsFor(job, 'plan', null, 0).map((a) => a.attemptId), ['p0']);
  assert.deepEqual(attemptsFor(job, 'implement', 'T1').map((a) => a.attemptId), ['i0', 'tr0'], 'per-task scopes stay per task id');
  assert.deepEqual(nextAction(job, ctx()), {
    ...ROUND_LAUNCH, phase: 'plan', role: 'planner', model: 'claude-opus-5-5', maxTurns: 60, purpose: 'feedback-plan', feedbackRound: 1,
  });
});

test('round 2 review ignores round 1 approve', () => {
  const job = fj(...round0, ...subplanRound(1), given(2), ...triaged(2, 'subplan'), routedTo(2, 'subplan'), ...fa({ id: 'p2', phase: 'plan', purpose: 'feedback-plan', fr: 2 }));
  assert.equal(job.phaseId, 'plan-review');
  assert.deepEqual(nextAction(job, ctx()), {
    ...ROUND_LAUNCH, phase: 'plan-review', role: 'plan-reviewer', model: 'claude-opus-5-5', maxTurns: 40, purpose: 'review', round: 1, feedbackRound: 2,
  });
});

test('per-task waits for round tasks', () => {
  const reviewed = [...round0, given(1), ...triaged(1, 'subplan'), routedTo(1, 'subplan'), ...fa({ id: 'p1', phase: 'plan', purpose: 'feedback-plan', fr: 1 }),
    ...fa({ id: 'r1', phase: 'plan-review', purpose: 'review', round: 1, verdict: 'approve', findings: [], fr: 1 }), ev.phaseCompleted('plan-review', 2)];
  const job = fj(...reviewed);
  assert.equal(job.phaseId, 'implement');
  assert.deepEqual(nextAction(job, ctx()), { type: 'load-round-tasks', round: 1 });
  const appended = fj(...reviewed, { type: 'tasks-appended', round: 1, tasks: [taskCreated('B1')] });
  assert.deepEqual(pick(nextAction(appended, ctx()), 'type', 'task', 'purpose', 'feedbackRound'), { type: 'launch', task: 'B1', purpose: 'implement', feedbackRound: 1 });
});

const fixRoundToTest = [...round0, given(1), ...triaged(1, 'fix'), routedTo(1, 'fix', { task: taskCreated('B1-aaaaaaaa') }), ...doneRoundTask('B1-aaaaaaaa', 1), ev.phaseCompleted('implement', 2)];

test('retest in a round gets the next report ordinal', () => {
  const first = fj(...fixRoundToTest);
  assert.equal(first.phaseId, 'test');
  assert.deepEqual(pick(nextAction(first, ctx()), 'type', 'phase', 'purpose', 'n', 'recovery', 'feedbackRound', 'reportOrdinal'), { type: 'launch', phase: 'test', purpose: 'test', n: 1, recovery: false, feedbackRound: 1, reportOrdinal: 1 });

  const failed = [...fixRoundToTest, ...fa({ id: 'tst1', phase: 'test', purpose: 'test', fr: 1, ord: 1, outcome: 'failed', reason: 'failed', signature: 'sig-tst1', findings: TF })];
  assert.deepEqual(nextAction(fj(...failed), ctx()), { type: 'route-test-failure', attemptId: 'tst1', findings: TF });
  const fixTask = buildFixTask(fj(...failed), 'tst1', TF);
  const retest = fj(...failed, ev.testRouted('tst1', fixTask), ...doneRoundTask(fixTask.id, 1), ev.phaseCompleted('implement', 3));
  assert.equal(retest.phaseId, 'test');
  assert.deepEqual(pick(nextAction(retest, ctx()), 'type', 'phase', 'n', 'recovery', 'previousAttemptId', 'feedbackRound', 'reportOrdinal'), { type: 'launch', phase: 'test', n: 2, recovery: false, previousAttemptId: null, feedbackRound: 1, reportOrdinal: 2 });
});

test('a retried tester does not reuse its report ordinal', () => {
  const failed = [...fixRoundToTest, ...fa({ id: 'tst1', phase: 'test', purpose: 'test', fr: 1, ord: 1, outcome: 'failed', reason: 'no-result', signature: 'no-result|' })];
  const stuckTest = { type: 'needs-you', reason: 'stuck', detail: { phase: 'test', task: null, why: 'attempt-cap' } };
  const retry = { type: 'job-retried', needsYouSeq: null, phase: 'test', task: null, feedbackRound: 1, fromAttemptId: 'tst1', handoff: null, note: null };
  const job = fj(...failed, stuckTest, retry);
  assert.equal(job.state, 'running');
  assert.deepEqual(pick(nextAction(job, ctx()), 'type', 'n', 'recovery', 'previousAttemptId', 'reportOrdinal'), { type: 'launch', n: 1, recovery: true, previousAttemptId: 'tst1', reportOrdinal: 2 });

  const interrupted = fj(...fixRoundToTest, ...fa({ id: 'tst1', phase: 'test', purpose: 'test', fr: 1, ord: 1, outcome: 'interrupted' }));
  assert.deepEqual(pick(nextAction(interrupted, ctx()), 'n', 'recovery', 'reportOrdinal'), { n: 1, recovery: true, reportOrdinal: 2 });
  const gated = fj(...fixRoundToTest, ...fa({ id: 'tst1', phase: 'test', purpose: 'test', fr: 1, ord: 1, outcome: 'failed', reason: 'folder-changed', signature: 'folder-changed|x' }));
  assert.deepEqual(pick(nextAction(gated, ctx()), 'n', 'recovery', 'reportOrdinal'), { n: 1, recovery: false, reportOrdinal: 2 });
});

test('a second round\'s attempt caps start fresh', () => {
  const planner = [1, 2].flatMap((k) => fa({ id: `p1-${k}`, phase: 'plan', purpose: 'feedback-plan', fr: 1, outcome: 'failed', reason: 'no-result', signature: `no-result|${k}` }))
    .concat(fa({ id: 'p1', phase: 'plan', purpose: 'feedback-plan', fr: 1 }));
  const events = [...round0, ...subplanRound(1, { planner }), given(2), ...triaged(2, 'subplan'), routedTo(2, 'subplan')];
  const job = fj(...events);
  assert.equal(attemptsFor(job, 'plan', null, 1).length, 3);
  assert.deepEqual(pick(nextAction(job, ctx()), 'type', 'phase', 'purpose', 'n', 'recovery', 'previousAttemptId', 'feedbackRound'), { type: 'launch', phase: 'plan', purpose: 'feedback-plan', n: 1, recovery: false, previousAttemptId: null, feedbackRound: 2 });
});

test('reconciled round verifier keeps its contested ids', () => {
  const B = (id) => F(id, 'blocker');
  const loop = [rev(1, 'changes', [B('b1')]), fix(1, { b1: 'open' }), rev(2, 'changes', [B('b1')]), fix(2, { b1: 'open' }), rev(3, 'changes', [B('b1'), B('b2')]), fix(3, { b1: 'declined: no', b2: 'fixed' }, true)];
  const capped = [...round0, given(1), ...triaged(1, 'subplan'), routedTo(1, 'subplan'), ...fa({ id: 'p1', phase: 'plan', purpose: 'feedback-plan', fr: 1 }),
    ...loop.flatMap((spec, k) => fa({ id: `l${k}`, phase: 'plan-review', fr: 1, ...spec }))];
  const launched = nextAction(fj(...capped), ctx());
  assert.deepEqual(pick(launched, 'purpose', 'contested', 'feedbackRound'), { purpose: 'verify', contested: ['b1'], feedbackRound: 1 });
  const job = fj(...capped, ...fa({ id: 'v1', phase: 'plan-review', purpose: 'verify', fr: 1, outcome: null }));
  const context = contextOf(job, 'v1');
  assert.deepEqual(pick(context, 'purpose', 'contested', 'feedbackRound'), { purpose: 'verify', contested: launched.contested, feedbackRound: 1 });

  const tester = fj(...fixRoundToTest, ...fa({ id: 'tst2', phase: 'test', purpose: 'test', fr: 1, ord: 2, outcome: null }));
  assert.deepEqual(pick(contextOf(tester, 'tst2'), 'feedbackRound', 'reportOrdinal'), { feedbackRound: 1, reportOrdinal: 2 });
});

test('reconciled round verifier after a reopen Retry ignores the retried-away review', () => {
  const B = (id) => F(id, 'blocker');
  const loop = [rev(1, 'changes', [B('b1')]), fix(1, { b1: 'open' }), rev(2, 'changes', [B('b1')]), fix(2, { b1: 'open' }), rev(3, 'changes', [B('b1'), B('b2')]), fix(3, { b1: 'declined: no', b2: 'fixed' }, true)];
  const reopened = [...round0, given(1), ...triaged(1, 'subplan'), routedTo(1, 'subplan'), ...fa({ id: 'p1', phase: 'plan', purpose: 'feedback-plan', fr: 1 }),
    ...fa({ id: 'r1', phase: 'plan-review', purpose: 'review', round: 1, verdict: 'approve', findings: [], fr: 1 }), ev.phaseCompleted('plan-review', 2),
    { type: 'needs-you', reason: 'stuck', detail: { phase: 'implement', task: null, why: 'tasks-invalid', errors: ['dup id T1'], round: 1 } },
    { type: 'job-retried', needsYouSeq: null, phase: 'plan', task: null, feedbackRound: 1, reopen: true, errors: ['dup id T1'], fromAttemptId: 'p1', handoff: null, note: null },
    ...fa({ id: 'p1b', phase: 'plan', purpose: 'feedback-plan', fr: 1 }),
    ...loop.flatMap((spec, k) => fa({ id: `m${k}`, phase: 'plan-review', fr: 1, ...spec }))];
  const launched = nextAction(fj(...reopened), ctx());
  assert.deepEqual(pick(launched, 'purpose', 'contested'), { purpose: 'verify', contested: ['b1'] });
  const job = fj(...reopened, ...fa({ id: 'v1', phase: 'plan-review', purpose: 'verify', fr: 1, outcome: null }));
  assert.deepEqual(contextOf(job, 'v1').contested, launched.contested);
});

test('question cap counts the round only', () => {
  const asks = [1, 2, 3].flatMap((k) => [...fa({ id: `q0-${k}`, phase: 'plan', purpose: 'author', outcome: 'question', question: `Q${k}?` }), ...answered(`q0-${k}`)]);
  const base = round0.filter((e) => e.attemptId !== 'p0');
  const planAt = base.findIndex((e) => e.attemptId === 'r0');
  const withAsks = [...base.slice(0, planAt), ...asks, ...fa({ id: 'p0', phase: 'plan', purpose: 'author' }), ...base.slice(planAt)];
  const job = fj(...withAsks, given(1), ...triaged(1, 'subplan'), routedTo(1, 'subplan'), ...fa({ id: 'p1', phase: 'plan', purpose: 'feedback-plan', fr: 1, outcome: 'question', question: 'Round Q?' }));
  assert.equal(answeredInScope(job, 'plan', null, 0), 3);
  assert.equal(answeredInScope(job, 'plan'), 0);
  const action = nextAction(job, ctx());
  assert.deepEqual([action.type, action.reason, action.detail.attemptId], ['needs-you', 'question', 'p1']);
});

test('a reopened round retry carries its errors to the feedback-plan launch', () => {
  const reviewed = [...round0, given(1), ...triaged(1, 'subplan'), routedTo(1, 'subplan'), ...fa({ id: 'p1', phase: 'plan', purpose: 'feedback-plan', fr: 1 }),
    ...fa({ id: 'r1', phase: 'plan-review', purpose: 'review', round: 1, verdict: 'approve', findings: [], fr: 1 }), ev.phaseCompleted('plan-review', 2),
    { type: 'needs-you', reason: 'stuck', detail: { phase: 'implement', task: null, why: 'tasks-invalid', errors: ['dup id T1'], round: 1 } }];
  const job = fj(...reviewed, { type: 'job-retried', needsYouSeq: null, phase: 'plan', task: null, feedbackRound: 1, reopen: true, errors: ['dup id T1'], fromAttemptId: 'p1', handoff: null, note: 'fix ids' });
  assert.deepEqual(pick(nextAction(job, ctx()), 'type', 'phase', 'purpose', 'n', 'recovery', 'previousAttemptId', 'retryErrors', 'retryNote', 'feedbackRound'), {
    type: 'launch', phase: 'plan', purpose: 'feedback-plan', n: 1, recovery: true, previousAttemptId: 'p1', retryErrors: ['dup id T1'], retryNote: 'fix ids', feedbackRound: 1,
  });
});

// Job modes: live launches, Guided checkpoints and checkpoint rounds.
const TROUBLE = JSON.parse(readFileSync(new URL('../workflows/troubleshooting.json', import.meta.url), 'utf8'));
// A checkpoint response with no forNeedsYouSeq answers the latest needs-you.
const modeJob = ({ mode, workflow = FEATURE, phases = workflow.phases, limits: over = {} }) => (...events) => {
  const start = provisionedEvents({ mode, pipeline: phases, workflow: { id: workflow.id }, artifacts: workflow.artifacts, artifactRoot: 'ledger', models: { ...defaultConfig().models, ...workflow.roles }, limits: { ...limits, ...over } });
  let latest = null;
  return deriveJob([...start, ...events].map((e, i) => {
    const out = { seq: i + 1, at: 1, ...e };
    if (e.type === 'needs-you') latest = out.seq;
    if ((e.type.startsWith('checkpoint-') || e.type === 'feedback-given') && e.forNeedsYouSeq === undefined) out.forNeedsYouSeq = latest;
    return out;
  }));
};
function ma({ id, phase, purpose = 'author', live = false, cr = 0, fr = 0, task = null, round = null, outcome = 'done', ...end }) {
  const s = { type: 'attempt-started', attemptId: id, phase, task, role: 'r', model: 'm', n: 1, purpose, round, final: false, dir: `/d/${id}`, ...(live ? { live: true } : {}), ...(cr ? { checkpointRound: cr } : {}), ...(fr ? { feedbackRound: fr } : {}) };
  return outcome == null ? [s] : [s, { type: 'attempt-ended', attemptId: id, outcome, at: T0, ...end }];
}
const semi = modeJob({ mode: 'semi-automatic' });
const guided = modeJob({ mode: 'guided' });
const LIVE_ASK = { phase: 'brainstorm', purpose: 'ask', final: true, askedIds: [], maxTurns: null, liveChat: true };
const liveBrief = ma({ id: 'b0', phase: 'brainstorm', purpose: 'ask', live: true, questions: [] });
const toSpecCheckpoint = [
  ...liveBrief, ...ma({ id: 's0', phase: 'spec' }),
  ...ma({ id: 'r0', phase: 'spec-review', purpose: 'review', round: 1, verdict: 'approve', findings: [] }), ev.phaseCompleted('spec-review', 1),
];
const SPEC_CHECKPOINT = { type: 'needs-you', reason: 'checkpoint', detail: { phase: 'spec-review', visit: 1, feedback: true, artifacts: ['spec'] } };
const specFeedback = { type: 'checkpoint-feedback', phase: 'spec-review', visit: 1, text: 'Cover the offline case', baseline: { spec: 'sha-spec' } };

test('a set checkpoint is the next action', () => {
  const job = guided(...toSpecCheckpoint);
  assert.deepEqual(job.checkpoint, { phase: 'spec-review', visit: 1, feedback: true });
  assert.deepEqual(nextAction(job, ctx()), SPEC_CHECKPOINT);
  assert.deepEqual(nextAction(job, ctx({ liveSessions: 3 })), SPEC_CHECKPOINT);
  assert.deepEqual(nextAction(guided(...toSpecCheckpoint, SPEC_CHECKPOINT), ctx()), { type: 'none' }, 'once appended, the job waits on the user');
  const continued = guided(...toSpecCheckpoint, SPEC_CHECKPOINT, { type: 'checkpoint-continued', phase: 'spec-review', visit: 1 });
  assert.deepEqual(nextAction(continued, ctx()), launchOf(continued, 'planner', { phase: 'plan', purpose: 'author' }));
  assert.equal(nextAction(semi(...toSpecCheckpoint), ctx()).phase, 'plan', 'semi-automatic has no checkpoints');
});

test('semi-automatic launches the brainstorm live and final', () => {
  for (const job of [semi(), guided()]) {
    assert.deepEqual(nextAction(job, ctx()), launchOf(job, 'brainstormer', LIVE_ASK), job.mode);
  }
});

test('automatic keeps the stand-in relay', () => {
  const auto = modeJob({ mode: 'automatic' });
  const fresh = auto();
  assert.deepEqual(nextAction(fresh, ctx()), launchOf(fresh, 'brainstormer', { ...BS, purpose: 'ask', final: false, askedIds: [] }));
  const asked = auto(...askDone('b1', [Q1, Q2]));
  assert.deepEqual(nextAction(asked, ctx()), launchOf(asked, 'stand-in', { ...BS, n: 2, purpose: 'answer', openQuestions: [Q1, Q2] }));
  assert.equal(brainstormLog(asked).length, 2);
});

test('a live brainstorm ignores the exchange and token caps and never runs the stand-in', () => {
  const capped = modeJob({ mode: 'semi-automatic', limits: { brainstormExchanges: 1, brainstormTokens: 10 } });
  const events = [...askDone('b1', [Q1, Q2], { tokens: 1_000_000 }), ...replied('s1', [A('Q1'), A('Q2')], { tokens: 1_000_000 }), ...askDone('b2', [Q3])];
  const job = capped(...events);
  assert.deepEqual(nextAction(job, ctx()), launchOf(job, 'brainstormer', { ...LIVE_ASK, n: 4 }));
  const interrupted = capped(...events, ...ma({ id: 'b3', phase: 'brainstorm', purpose: 'ask', live: true, outcome: 'interrupted', tokens: 1_000_000 }));
  assert.deepEqual(nextAction(interrupted, ctx()), launchOf(job, 'brainstormer', { ...LIVE_ASK, n: 4, recovery: true, previousAttemptId: 'b3' }));
  const running = capped(...events, ...ma({ id: 'b3', phase: 'brainstorm', purpose: 'ask', live: true, outcome: null }));
  assert.deepEqual(pick(contextOf(running, 'b3'), 'purpose', 'openQuestions', 'askedIds', 'liveChat'), { purpose: 'ask', openQuestions: null, askedIds: [], liveChat: true });
});

test('brainstormLog is empty for a live brainstorm', () => {
  const events = [...askDone('b1', [Q1]), ...replied('s1', [A('Q1')])];
  assert.deepEqual(brainstormLog(semi(...events)), []);
  assert.deepEqual(brainstormLog(guided(...events)), []);
  assert.equal(brainstormLog(modeJob({ mode: 'automatic' })(...events)).length, 1);
});

test('a guided checkpoint round of an unattended brainstorm asks once, final, with the note', () => {
  const phases = FEATURE.phases.map(({ live: _live, ...p }) => p);
  const plain = modeJob({ mode: 'guided', phases });
  const events = [...askDone('b1', [Q1]), ...replied('s1', [A('Q1')]), ...askDone('b2', [])];
  const checkpoint = { type: 'needs-you', reason: 'checkpoint', detail: { phase: 'brainstorm', visit: 1, feedback: true, artifacts: ['brief'] } };
  assert.deepEqual(nextAction(plain(...events), ctx()), checkpoint);
  const job = plain(...events, checkpoint, { type: 'checkpoint-feedback', phase: 'brainstorm', visit: 1, text: 'Ask about billing', baseline: { brief: 'sha-brief' } });
  assert.deepEqual(nextAction(job, ctx({ liveSessions: 3 })), { type: 'wait', until: null, why: 'concurrency' }, 'not live: the limit applies');
  assert.deepEqual(nextAction(job, ctx()), launchOf(job, 'brainstormer', {
    ...BS, purpose: 'ask', final: true, askedIds: [], checkpointRound: 1, checkpointNote: 'Ask about billing', checkpointBaseline: { brief: 'sha-brief' },
  }));
  assert.deepEqual(brainstormLog(job), [], 'the round has no exchanges');
});

const semiTrouble = modeJob({ mode: 'semi-automatic', workflow: TROUBLE });

test('a creative live launch ignores the concurrency limit', () => {
  const full = ctx({ liveSessions: 3, maxConcurrentSessions: 3 });
  assert.deepEqual(nextAction(semi(), full), launchOf(semi(), 'brainstormer', LIVE_ASK));
  const investigate = nextAction(semiTrouble(), full);
  assert.deepEqual(pick(investigate, 'type', 'phase', 'role', 'purpose', 'liveChat', 'liveOnRequest', 'maxTurns'), {
    type: 'launch', phase: 'investigate', role: 'investigator', purpose: 'author', liveChat: true, liveOnRequest: false, maxTurns: null,
  });
  assert.deepEqual(nextAction(modeJob({ mode: 'automatic', workflow: TROUBLE })(), full), { type: 'wait', until: null, why: 'concurrency' });
});

const ON_REQUEST = TROUBLE.phases.map((p) => (p.phase === 'verify' ? { ...p, live: 'on-request' } : p));
const onRequest = (mode) => modeJob({ mode, workflow: TROUBLE, phases: ON_REQUEST });
const toVerify = [...ma({ id: 'inv', phase: 'investigate', live: true }), ev.phaseCompleted('diagnosis-review', 1), ev.tasksLoaded([taskCreated('T1')]), ev.phaseCompleted('fix', 1)];

test('an on-request launch still waits for a slot', () => {
  const job = onRequest('semi-automatic')(...toVerify);
  assert.equal(job.phaseId, 'verify');
  assert.deepEqual(nextAction(job, ctx({ liveSessions: 3 })), { type: 'wait', until: null, why: 'concurrency' });
  assert.deepEqual(pick(nextAction(job, ctx({ liveSessions: 2 })), 'type', 'phase', 'purpose', 'liveChat', 'liveOnRequest', 'maxTurns'), {
    type: 'launch', phase: 'verify', purpose: 'test', liveChat: false, liveOnRequest: true, maxTurns: null,
  });
  const auto = onRequest('automatic')(...toVerify);
  assert.deepEqual(pick(nextAction(auto, ctx()), 'liveChat', 'liveOnRequest', 'maxTurns'), { liveChat: false, liveOnRequest: false, maxTurns: 80 });
});

test('a creative live failure goes stuck without routing', () => {
  for (const reason of ['failed', 'blocked']) {
    const job = semi(...ma({ id: 'b1', phase: 'brainstorm', purpose: 'ask', live: true, outcome: 'failed', reason, signature: `${reason}|gave up`, summary: 'We agreed not to build it' }));
    assert.deepEqual(nextAction(job, routing()), {
      type: 'needs-you', reason: 'stuck', detail: { phase: 'brainstorm', task: null, why: 'live-ended', lastReason: reason, signature: `${reason}|gave up`, summary: 'We agreed not to build it' },
    }, reason);
  }
  const investigateFailed = (mode, over = {}) => modeJob({ mode, workflow: TROUBLE, limits: over })(
    ...ma({ id: 'i1', phase: 'investigate', live: mode !== 'automatic', outcome: 'failed', reason: 'failed', signature: 'failed|no repro', summary: 'Cannot reproduce', at: T0 + 10 * MIN }),
  );
  assert.deepEqual(pick(nextAction(investigateFailed('semi-automatic'), routing()).detail, 'why', 'summary'), { why: 'live-ended', summary: 'Cannot reproduce' }, 'before back-off and routing');
  assert.equal(nextAction(investigateFailed('guided', { attemptsPerPhase: 1 }), routing()).detail.why, 'live-ended', 'before the cap');
  assert.equal(nextAction(investigateFailed('automatic'), routing({ now: T0 + 20 * MIN })).type, 'route', 'automatic still routes');
  const crashed = semiTrouble(...ma({ id: 'i1', phase: 'investigate', live: true, outcome: 'failed', reason: 'launch-failed', signature: 'launch-failed|x' }));
  assert.equal(nextAction(crashed, routing()).type, 'launch', 'only blocked and failed end a live attempt');
});

test('a promoted on-request failure routes as usual', () => {
  const job = onRequest('semi-automatic')(
    ...toVerify,
    { type: 'attempt-started', attemptId: 'v1', phase: 'verify', task: null, role: 'verifier-tester', model: 'm', n: 1, purpose: 'test', dir: '/d/v1' },
    { type: 'attempt-live', attemptId: 'v1', reason: 'Please press the button' },
    { type: 'attempt-ended', attemptId: 'v1', outcome: 'failed', reason: 'failed', signature: 'failed|v1', findings: TF, at: T0 },
  );
  assert.equal(job.attempts.at(-1).liveChat, true);
  assert.deepEqual(nextAction(job, routing()), { type: 'route-test-failure', attemptId: 'v1', findings: TF });
});

test('attemptContext reports a promoted attempt as live and an unattended creative one as not', () => {
  const promoted = onRequest('semi-automatic')(
    ...toVerify,
    { type: 'attempt-started', attemptId: 'v1', phase: 'verify', task: null, role: 'verifier-tester', model: 'm', n: 1, purpose: 'test', dir: '/d/v1' },
    { type: 'attempt-live', attemptId: 'v1', reason: 'Please press the button' },
  );
  assert.deepEqual(pick(contextOf(promoted, 'v1'), 'liveChat', 'liveOnRequest'), { liveChat: true, liveOnRequest: true });
  const unpromoted = onRequest('semi-automatic')(...toVerify, ...ma({ id: 'v1', phase: 'verify', purpose: 'test', outcome: null }));
  assert.deepEqual(pick(contextOf(unpromoted, 'v1'), 'liveChat', 'liveOnRequest'), { liveChat: false, liveOnRequest: true });
  const unattended = modeJob({ mode: 'automatic', workflow: TROUBLE })(...ma({ id: 'i1', phase: 'investigate', outcome: null }));
  assert.deepEqual(pick(contextOf(unattended, 'i1'), 'liveChat', 'liveOnRequest'), { liveChat: false, liveOnRequest: false });
});

test('an interrupted creative live attempt relaunches live as a recovery', () => {
  const job = semi(...ma({ id: 'b1', phase: 'brainstorm', purpose: 'ask', live: true, outcome: 'interrupted' }));
  assert.deepEqual(nextAction(job, ctx({ liveSessions: 3 })), launchOf(job, 'brainstormer', { ...LIVE_ASK, recovery: true, previousAttemptId: 'b1' }));
  const investigator = semiTrouble(...ma({ id: 'i1', phase: 'investigate', live: true, outcome: 'interrupted' }));
  assert.deepEqual(pick(nextAction(investigator, ctx()), 'type', 'n', 'recovery', 'previousAttemptId', 'liveChat', 'maxTurns'), {
    type: 'launch', n: 1, recovery: true, previousAttemptId: 'i1', liveChat: true, maxTurns: null,
  });
});

const guidedQ = modeJob({ mode: 'guided', limits: { questionsPerScope: 1 } });
const answeredSpecQuestion = [
  ...ma({ id: 'q0', phase: 'spec', outcome: 'question', question: 'Which DB?' }),
  { type: 'needs-you', reason: 'question', detail: { attemptId: 'q0', question: 'Which DB?' } },
  { type: 'question-answered', forAttemptId: 'q0', answer: 'Postgres' },
];
const inRound1 = [...liveBrief, ...answeredSpecQuestion, ...toSpecCheckpoint.slice(liveBrief.length), SPEC_CHECKPOINT, specFeedback];

test('checkpoint round scopes out earlier attempts', () => {
  const job = guidedQ(...inRound1);
  assert.deepEqual([job.state, job.phaseId, job.checkpointRounds], ['running', 'spec', { spec: 1, 'spec-review': 1 }]);
  assert.deepEqual(attemptsFor(job, 'spec'), []);
  assert.deepEqual(attemptsFor(job, 'spec', null, 0, 0).map((a) => a.attemptId), ['q0', 's0']);
  assert.deepEqual(nextAction(job, ctx()), launchOf(job, 'spec-writer', {
    phase: 'spec', purpose: 'author', checkpointRound: 1, checkpointNote: 'Cover the offline case', checkpointBaseline: { spec: 'sha-spec' },
  }));

  const asking = guidedQ(...inRound1, ...ma({ id: 'q1', phase: 'spec', cr: 1, outcome: 'question', question: 'Offline how?' }));
  assert.equal(answeredInScope(asking, 'spec'), 0);
  assert.deepEqual(nextAction(asking, ctx()), { type: 'needs-you', reason: 'question', detail: { attemptId: 'q1', question: 'Offline how?' } }, 'the earlier answer does not count toward the cap');

  const revised = guidedQ(...inRound1, ...ma({ id: 's1', phase: 'spec', cr: 1 }));
  assert.equal(revised.phaseId, 'spec-review');
  assert.deepEqual(nextAction(revised, ctx()), launchOf(revised, 'spec-reviewer', { phase: 'spec-review', purpose: 'review', round: 1, checkpointRound: 1 }), 'the old approve does not complete the loop');
  const approved = guidedQ(...inRound1, ...ma({ id: 's1', phase: 'spec', cr: 1 }), ...ma({ id: 'r1', phase: 'spec-review', purpose: 'review', round: 1, cr: 1, verdict: 'approve', findings: [] }));
  assert.deepEqual(nextAction(approved, ctx()), { type: 'complete-phase', phase: 'spec-review', visit: 2, unresolved: [], verification: [] });

  const writing = guidedQ(...inRound1, ...ma({ id: 's1', phase: 'spec', cr: 1, outcome: null }));
  assert.deepEqual(pick(contextOf(writing, 's1'), 'liveChat', 'liveOnRequest', 'checkpointRound', 'checkpointBaseline'), { liveChat: false, liveOnRequest: false, checkpointRound: 1, checkpointBaseline: { spec: 'sha-spec' } });
  const reviewing = guidedQ(...inRound1, ...ma({ id: 's1', phase: 'spec', cr: 1 }), ...ma({ id: 'r1', phase: 'spec-review', purpose: 'review', round: 1, cr: 1, outcome: null }));
  assert.deepEqual(pick(contextOf(reviewing, 'r1'), 'checkpointRound', 'checkpointBaseline'), { checkpointRound: 1, checkpointBaseline: null });
  const live = semi(...ma({ id: 'b1', phase: 'brainstorm', purpose: 'ask', live: true, outcome: null }));
  assert.deepEqual(pick(contextOf(live, 'b1'), 'liveChat', 'liveOnRequest', 'checkpointRound', 'askedIds'), { liveChat: true, liveOnRequest: false, checkpointRound: 0, askedIds: [] });
});

test('routeStale uses the action\'s checkpoint round', () => {
  const job = guided(...toSpecCheckpoint, SPEC_CHECKPOINT, specFeedback, ...ma({ id: 's1', phase: 'spec', cr: 1 }),
    ...ma({ id: 'r1', phase: 'spec-review', purpose: 'review', round: 1, cr: 1, outcome: 'failed', reason: 'invalid-result', signature: 'invalid-result|r1' }));
  const action = nextAction(job, routing());
  assert.deepEqual(pick(action, 'type', 'phase', 'forAttemptId', 'checkpointRound', 'attemptsUsed'), { type: 'route', phase: 'spec-review', forAttemptId: 'r1', checkpointRound: 1, attemptsUsed: 1 });
  assert.equal(attemptsFor(job, action.phase, action.task, undefined, action.checkpointRound).at(-1).attemptId, 'r1');
  assert.equal(attemptsFor(job, action.phase, action.task, undefined, 0).at(-1).attemptId, 'r0');
  assert.equal('checkpointRound' in nextAction(build(...authorFail('a1', 'invalid-result')), routing()), false, 'round 0 leaves it off');
});

test('a checkpoint note stays with the feedback round it was given in', () => {
  const checkpointAt = (phase, visit) => [{ type: 'needs-you', reason: 'checkpoint', detail: { phase, visit } }];
  const continued = (phase, visit) => [...checkpointAt(phase, visit), { type: 'checkpoint-continued', phase, visit }];
  const planFeedback = [
    ...checkpointAt('plan-review', 1),
    { type: 'checkpoint-feedback', phase: 'plan-review', visit: 1, text: 'Split T1', baseline: { plan: 'h-plan', tasks: 'h-tasks' } },
  ];
  const toPlanRevise = [
    ...toSpecCheckpoint, ...continued('spec-review', 1),
    ...ma({ id: 'p0', phase: 'plan' }), ...ma({ id: 'pr0', phase: 'plan-review', purpose: 'review', round: 1, verdict: 'approve', findings: [] }), ev.phaseCompleted('plan-review', 1),
    ...planFeedback,
  ];
  const NOTE = { checkpointRound: 1, checkpointNote: 'Split T1', checkpointBaseline: { plan: 'h-plan', tasks: 'h-tasks' } };
  const revise = guided(...toPlanRevise);
  assert.deepEqual(revise.checkpointNotes.map(({ phase, round, feedbackRound }) => ({ phase, round, feedbackRound })), [{ phase: 'plan', round: 1, feedbackRound: 0 }]);
  assert.deepEqual(nextAction(revise, ctx()), launchOf(revise, 'planner', { phase: 'plan', purpose: 'author', ...NOTE }), 'the revise has the note');
  const legacy = guided(...toPlanRevise);
  delete legacy.checkpointNotes[0].feedbackRound;
  assert.deepEqual(pick(nextAction(legacy, ctx()), 'checkpointNote', 'checkpointBaseline'), pick(NOTE, 'checkpointNote', 'checkpointBaseline'), 'a note without feedbackRound is round 0');

  const toReady = [
    ...toPlanRevise,
    ...ma({ id: 'p1', phase: 'plan', cr: 1 }), ...ma({ id: 'pr1', phase: 'plan-review', purpose: 'review', round: 1, cr: 1, verdict: 'approve', findings: [] }), ev.phaseCompleted('plan-review', 2),
    ...continued('plan-review', 2),
    ev.tasksLoaded([FT1]),
    ...ma({ id: 'i0', phase: 'implement', task: 'T1', purpose: 'implement' }), ...ma({ id: 'tr0', phase: 'implement', task: 'T1', purpose: 'task-review', round: 1, verdict: 'approve', findings: [] }),
    ev.phaseCompleted('implement', 1), ...continued('implement', 1),
    ...ma({ id: 't0', phase: 'test', purpose: 'test' }),
    READY,
  ];
  const writing = guided(...toReady.slice(0, toReady.findIndex((e) => e.attemptId === 'p1') + 1));
  assert.deepEqual(contextOf(writing, 'p1').checkpointBaseline, NOTE.checkpointBaseline);

  const subplan = guided(...toReady, given(1), ...triaged(1, 'subplan'), routedTo(1, 'subplan'));
  assert.deepEqual([subplan.feedbackRound, subplan.phaseId], [1, 'plan']);
  const action = nextAction(subplan, ctx());
  assert.deepEqual(pick(action, 'type', 'phase', 'purpose', 'n', 'recovery', 'feedbackRound', 'checkpointRound'), { type: 'launch', phase: 'plan', purpose: 'feedback-plan', n: 1, recovery: false, feedbackRound: 1, checkpointRound: 1 });
  assert.equal('checkpointNote' in action, false);
  assert.equal('checkpointBaseline' in action, false);
  const planning = guided(...toReady, given(1), ...triaged(1, 'subplan'), routedTo(1, 'subplan'), ...ma({ id: 'p2', phase: 'plan', purpose: 'feedback-plan', cr: 1, fr: 1, outcome: null }));
  assert.equal(contextOf(planning, 'p2').checkpointBaseline, null);
});

test('overrideOutcomeAllowed offers done, and a tester failure with findings only with a per-task phase', () => {
  const m2 = deriveJob([...provisionedEvents({ pipeline: MILESTONE_2_PIPELINE })].map((e, i) => ({ seq: i + 1, at: 1, ...e })));
  const testPhase = m2.pipeline.find((p) => p.test === true).phase;
  const m1 = deriveJob([...provisionedEvents()].map((e, i) => ({ seq: i + 1, at: 1, ...e })));
  const tester = { phase: testPhase };
  const implementer = { phase: 'implement' };
  const failing = { outcome: 'failed', reason: 'failed', findings: [{ id: 'F1' }] };
  const allowed = sequencer.overrideOutcomeAllowed;
  assert.equal(allowed(m2, implementer, { outcome: 'done' }), true);
  assert.equal(allowed(m2, tester, failing), true);
  assert.equal(allowed({ ...m2, pipeline: m2.pipeline.filter((p) => p.kind !== 'per-task') }, tester, failing), false);
  assert.equal(allowed(m1, { phase: m1.pipeline[0].phase }, failing), false);
  assert.equal(allowed(m2, tester, { ...failing, findings: [] }), false);
  assert.equal(allowed(m2, tester, { outcome: 'failed', reason: 'failed', findings: null }), false);
  assert.equal(allowed(m2, implementer, failing), false);
  assert.equal(allowed(m2, tester, { outcome: 'question' }), false);
  assert.equal(allowed(m2, tester, { outcome: 'failed', reason: 'blocked', findings: [{ id: 'F1' }] }), false);
});

const offerJob = (specs, { artifactRoot = 'ledger', stuck = { phase: 'spec', task: null, why: 'attempt-cap' }, extra = [] } = {}) =>
  deriveJob([...provisionedEvents({ pipeline: MILESTONE_2_PIPELINE, artifactRoot }), ...specs, ...extra, { type: 'needs-you', reason: 'stuck', detail: stuck }].map((e, i) => ({ seq: i + 1, at: 1, ...e })));
const invalid = (id, over = {}) => [started(id, 1), ended(id, 'failed', { reason: 'invalid-result', detail: 'commit includes test files: a.test.js', override: { payload: { outcome: 'done' }, resultHash: 'r', heads: {} }, ...over })];

test('testOverrideOffer offers the scope last test-file rejection with a payload', () => {
  const job = offerJob(invalid('a1'));
  assert.deepEqual(sequencer.testOverrideOffer(job), { attemptId: 'a1', error: 'commit includes test files: a.test.js' });
  assert.equal(sequencer.testOverrideRefusal(job), null);
});

test('testOverrideOffer is null without a payload, without override, off the last attempt, on a legacy job and on a merge stuck', () => {
  assert.equal(sequencer.testOverrideOffer(offerJob(invalid('a1', { override: { error: 'nope' } }))), null);
  assert.equal(sequencer.testOverrideOffer(offerJob(invalid('a1', { override: undefined }))), null);
  assert.equal(sequencer.testOverrideOffer(offerJob([...invalid('a1'), ...failedAt('a2', 2, 5, 'x')])), null);
  assert.equal(sequencer.testOverrideOffer(offerJob(invalid('a1'), { artifactRoot: null })), null);
  assert.equal(sequencer.testOverrideOffer(offerJob(invalid('a1'), { stuck: { phase: 'spec', task: null, why: 'merge-conflict' } })), null);
});

test('testOverrideOffer is null for a needs-you that is not stuck', () => {
  const job = deriveJob([...provisionedEvents({ pipeline: MILESTONE_2_PIPELINE, artifactRoot: 'ledger' }), ...invalid('a1'), { type: 'needs-you', reason: 'question', detail: { phase: 'spec', task: null, why: 'attempt-cap' } }].map((e, i) => ({ seq: i + 1, at: 1, ...e })));
  assert.equal(job.reason, 'question');
  assert.equal(sequencer.testOverrideOffer(job), null);
});

test('testOverrideRefusal returns the override error of the last attempt', () => {
  const job = offerJob(invalid('a1', { override: { error: 'the worker published blocked; use Retry' } }));
  assert.equal(sequencer.testOverrideRefusal(job), 'the worker published blocked; use Retry');
  assert.equal(sequencer.testOverrideRefusal(offerJob(invalid('a1', { override: undefined }))), null);
});

test('testOverrideOffer ignores an attempt of an earlier feedback round in a round-scoped phase', () => {
  const feature = JSON.parse(readFileSync(new URL('../workflows/feature.json', import.meta.url), 'utf8'));
  const log = (...more) => deriveJob([
    ...provisionedEvents({ pipeline: feature.phases, workflow: { id: 'feature' }, artifacts: feature.artifacts, artifactRoot: 'ledger' }),
    started('t0', 1, { phase: 'test', role: 'tester', purpose: 'test' }),
    ended('t0', 'failed', { reason: 'invalid-result', override: { payload: { outcome: 'done' } } }),
    { type: 'needs-you', reason: 'ready-to-try', detail: { phase: 'accept' } },
    ...more,
  ].map((e, i) => ({ seq: i + 1, at: 1, ...e })));
  const stuck = { type: 'needs-you', reason: 'stuck', detail: { phase: 'test', task: null, why: 'attempt-cap' } };
  const sameRound = log(stuck);
  assert.equal(sequencer.testOverrideOffer(sameRound)?.attemptId, 't0');
  const given = { type: 'feedback-given', round: 1, forNeedsYouSeq: log().needsYouSeq, text: 'x', baseline: {}, pendingChanges: {} };
  const later = log(given, stuck);
  assert.equal(later.feedbackRound, 1);
  assert.equal(sequencer.testOverrideOffer(later), null);
});
