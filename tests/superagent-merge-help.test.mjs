import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeResolutionView, mergeStuckView } from '../public/superagent-merge-help.js';

const manual = [{ repo: 'primary', parent: 'main', folder: '/repo', commands: ['git merge feature/x', 'fix the conflicts, `git add` them, then `git commit --no-edit`', 'git push'] }];

test('a merge agent that failed: its reasons, the conflicting files, the hand-merge commands and three ways on', () => {
  const view = mergeStuckView({
    why: 'merge-conflict',
    branch: 'feature/x',
    summary: 'a.js: both sides rewrote it',
    error: 'a.js: both sides rewrote it',
    conflicts: [{ repo: 'primary', parent: 'main', files: ['a.js', 'b.css'] }],
    manual,
  });
  assert.equal(view.lead, 'The merge agent could not resolve the conflicts merging feature/x into main. Nothing was merged or pushed.');
  assert.deepEqual(view.reasons, ['a.js: both sides rewrote it']);
  assert.deepEqual(view.conflicts, ['primary: a.js', 'primary: b.css']);
  assert.equal(view.manual, '# primary, in /repo\ngit merge feature/x\nfix the conflicts, `git add` them, then `git commit --no-edit`\ngit push');
  assert.equal(view.retry.label, 'Run the merge agent again');
  assert.equal(view.options.length, 3);
  assert.match(view.options[2], /^Accept without merging: the job is done and feature\/x stays/);
});

test('a refused merge and a parent that moved get their own wording and retry label', () => {
  const moved = mergeStuckView({ why: 'merge-failed', code: 'ERR_MERGE_CONFLICT', branch: 'feature/x', manual });
  assert.match(moved.lead, /^main moved while the conflicts were being resolved/);
  assert.equal(moved.retry.label, 'Resolve again');
  const refused = mergeStuckView({ why: 'merge-failed', code: 'ERR_MERGE_FAILED', branch: 'feature/x', error: 'uncommitted changes', manual: [] });
  assert.equal(refused.lead, 'Merging feature/x into the branch it started from failed. Nothing was merged or pushed.');
  assert.deepEqual([refused.retry.label, refused.reasons, refused.manual, refused.conflicts], ['Try the merge again', ['uncommitted changes'], '', []]);
  assert.equal(mergeStuckView(null).heading, 'Merge not finished');
});

test('a resolved merge asks for a review before anything is merged or pushed', () => {
  const view = mergeResolutionView({ branch: 'feature/x', summary: ' kept both sides ', repos: [{ repo: 'lib', commit: 'abc', files: ['a.js'] }] }, ['main']);
  assert.equal(view.lead, 'The merge agent resolved the conflicts merging feature/x into main. Nothing has been merged or pushed: review its resolution, then Accept with merge ticked to merge and push it.');
  assert.equal(view.summary, 'kept both sides');
  assert.deepEqual(view.files, ['lib: a.js']);
  assert.equal(view.view.label, 'View resolution');
  assert.equal(mergeResolutionView({ repos: [] }).summary, null);
  assert.match(mergeResolutionView(null).lead, /merging the job branch into the branch it started from/);
});
