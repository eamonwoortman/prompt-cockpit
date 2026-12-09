import assert from 'node:assert/strict';
import { test } from 'node:test';
import { folderLabel, jobNeedsYou, stageProgress, sessionOrdinals, providerPickerKind, runningDot } from '../public/home-format.js';

test('folderLabel splits last segment, trims trailing separators', () => {
  assert.deepEqual(folderLabel('C:\\workspace\\git\\app\\'), { name: 'app', parent: 'C:\\workspace\\git', worktree: false, full: 'C:\\workspace\\git\\app\\' });
  assert.deepEqual(folderLabel('/home/u/proj'), { name: 'proj', parent: '/home/u', worktree: false, full: '/home/u/proj' });
  assert.equal(folderLabel('C:\\').name, 'C:\\');
  assert.equal(folderLabel('').name, '(unknown folder)');
});

test('folderLabel names superagent worktrees by worktree, id suffix dropped', () => {
  const w = folderLabel('C:\\Users\\E\\.prompt-cockpit\\superagent\\worktrees\\choose-browser-windows-implementatio-f765f0e3\\primary');
  assert.equal(w.name, 'choose-browser-windows-implementatio');
  assert.equal(w.worktree, true);
  assert.equal(w.parent, 'C:\\Users\\E\\.prompt-cockpit\\superagent\\worktrees');
  assert.equal(folderLabel('/h/.prompt-cockpit/superagent/worktrees/x-0123abcd/primary').name, 'x');
  assert.equal(folderLabel('C:\\code\\worktrees\\mine\\primary').worktree, false);
});

test('stageProgress: current is first non-done stage, 1-based; all done gives total', () => {
  const entry = (states, extra = {}) => ({ stageCount: states.length, stages: states.map((state, i) => ({ phase: `p${i}`, state, extra: false })), info: { status: 'running', needsYou: null }, ...extra });
  assert.deepEqual(stageProgress(entry(['active', 'pending'])).current, 1);
  assert.deepEqual(stageProgress(entry(['done', 'done'])), { current: 2, total: 2, segments: [
    { phase: 'p0', state: 'done', colorIndex: 0, warn: false }, { phase: 'p1', state: 'done', colorIndex: 1, warn: false }] });
  assert.equal(stageProgress({ stages: null }), null);
  assert.equal(stageProgress({ stages: [], stageCount: 0 }), null);
});

test('stageProgress ignores extra buckets and warns the active stage when the job needs you', () => {
  const e = { stageCount: 2, info: { status: 'needs-you', needsYou: { type: 'question' } },
    stages: [{ phase: 'a', state: 'done', extra: false }, { phase: 'b', state: 'active', extra: false }, { phase: 'zz', state: null, extra: true }] };
  const p = stageProgress(e);
  assert.equal(p.segments.length, 2);
  assert.deepEqual(p.segments.map((s) => s.warn), [false, true]);
  assert.equal(p.current, 2);
});

test('jobNeedsYou: status alone or needsYou alone is enough', () => {
  assert.equal(jobNeedsYou({ info: { status: 'needs-you', needsYou: null } }), true);
  assert.equal(jobNeedsYou({ info: { status: 'running', needsYou: { type: 'checkpoint' } } }), true);
  assert.equal(jobNeedsYou({ info: { status: 'running', needsYou: null } }), false);
  assert.equal(jobNeedsYou({ info: null }), false);
});

test('sessionOrdinals counts per label in time order', () => {
  const s = (label, mtimeMs) => ({ label, session: { mtimeMs } });
  assert.deepEqual(sessionOrdinals([s('plan-review', 3), s('plan-review', 1), s('implement · T1', 2)]), ['plan-review #2', 'plan-review #1', 'implement · T1 #1']);
});

test('providerPickerKind thresholds', () => {
  assert.deepEqual([0, 1, 2, 4, 5, 9].map(providerPickerKind), ['hidden', 'hidden', 'toggle', 'toggle', 'select', 'select']);
});

test('runningDot maps registry states', () => {
  assert.deepEqual(['running', 'starting', 'idle', 'error', 'closed', 'weird'].map(runningDot), ['working', 'starting', 'idle', 'error', 'idle', 'idle']);
});
