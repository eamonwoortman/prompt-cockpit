import assert from 'node:assert/strict';
import { test } from 'node:test';
import { groupHome } from '../public/home-list.js';

const NOW = new Date(2026, 11, 8, 12, 0, 0).getTime();
const at = (d, h = 10, m = 0) => new Date(2026, 11, d, h, m).getTime();
const WT = 'C:\\h\\.prompt-cockpit\\superagent\\worktrees\\t-0123abcd\\primary';
const plain = (id, mtimeMs, cwd = 'C:\\proj\\a') => ({ sessionId: id, mtimeMs, cwd, projectDirName: 'p', label: id });
const worker = (id, mtimeMs, jobId, phaseId, attemptId, extra = {}) => ({
  sessionId: id, mtimeMs, cwd: 'C:\\wt', projectDirName: 'wt', label: id,
  job: { jobId, phaseId, taskId: null, attemptId, title: 'T', primaryWorktree: WT, ...extra },
});

test('a plain session in exactly one job worktree moves into that job and lifts its time', () => {
  const days = groupHome([
    worker('w1', at(7, 9), 'J1', 'spec', 'a1'),
    plain('mine', at(8, 11), `${WT.toLowerCase()}\\`),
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
  const days = groupHome([worker('w1', at(7, 9), 'J1', 'spec', 'a1'), plain('mine', at(8, 11), WT)], { J1: info }, { now: NOW });
  assert.equal(days.length, 1);
  assert.equal(days[0].folders[0].path, 'C:\\repo');
  assert.equal(days[0].folders[0].entries[0].ownSessions.length, 1);
});

test('no match keeps ownSessions empty', () => {
  const days = groupHome([worker('w1', at(8, 9), 'J1', 'spec', 'a1'), plain('x', at(8, 10), 'C:\\elsewhere')], {}, { now: NOW });
  const job = days[0].folders.flatMap((f) => f.entries).find((e) => e.type === 'job');
  assert.deepEqual(job.ownSessions, []);
});

test('an in-place job does not claim the user\'s own checkout', () => {
  const inPlace = worker('w1', at(8, 9), 'J1', 'spec', 'a1', { primaryWorktree: 'C:\\repo' });
  const days = groupHome([inPlace, plain('mine', at(8, 11), 'C:\\repo')], {}, { now: NOW });
  const all = days.flatMap((d) => d.folders.flatMap((f) => f.entries));
  assert.ok(all.some((e) => e.type === 'session' && e.session.sessionId === 'mine'));
  assert.deepEqual(all.find((e) => e.type === 'job').ownSessions, []);
});
