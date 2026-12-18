import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { initRepo, tempDir } from './superagent-helpers.mjs';
import { manualMergeSteps, mergeOffer, mergeRepo, prepareResolve, pushParent, removeJobBranch, removeResolve, resolutionErrors, undoMerge } from '../src/superagent/merge.js';
import { defaultGit } from '../src/superagent/worktree.js';

const gitIn = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const has = (cwd, ref) => {
  try {
    gitIn(cwd, 'rev-parse', '--verify', '--quiet', ref);
    return true;
  } catch {
    return false;
  }
};

async function commitFile(cwd, name, text, message = `add ${name}`) {
  await fs.writeFile(path.join(cwd, name), text);
  gitIn(cwd, 'add', name);
  gitIn(cwd, 'commit', '-q', '-m', message);
  return gitIn(cwd, 'rev-parse', 'HEAD');
}

// An origin on its own branch plus a job worktree on `superagent/x` with one
// commit, as a worktree job leaves it.
async function worktreeJob() {
  const root = await tempDir('sa-merge-');
  const origin = path.join(root, 'origin');
  await initRepo(origin);
  const parent = gitIn(origin, 'symbolic-ref', '--short', 'HEAD');
  const worktree = path.join(root, 'worktrees', 'x', 'primary');
  gitIn(origin, 'worktree', 'add', '-q', '-b', 'superagent/x', worktree, 'HEAD');
  const tip = await commitFile(worktree, 'feature.txt', 'feature\n');
  const repo = { id: 'primary', origin, toplevel: origin, worktree, inPlace: false, parentBranch: parent };
  return { root, origin, parent, worktree, tip, repo, tempDir: path.join(root, 'worktrees', 'x-merge', 'primary') };
}

async function withRemote(origin, parent) {
  const remote = path.join(path.dirname(origin), 'remote.git');
  gitIn(path.dirname(origin), 'init', '-q', '--bare', remote);
  gitIn(origin, 'remote', 'add', 'origin', remote);
  gitIn(origin, 'push', '-q', '-u', 'origin', parent);
  return remote;
}

test('mergeOffer needs a parent on every repo and takes its default from the job', () => {
  const job = { mergeOnAccept: true, repos: [{ id: 'primary', parentBranch: 'main' }, { id: 'lib', parentBranch: 'dev' }] };
  assert.deepEqual(mergeOffer(job), { available: true, default: true, repos: [{ repo: 'primary', parent: 'main' }, { repo: 'lib', parent: 'dev' }], note: null });
  assert.equal(mergeOffer({ ...job, mergeOnAccept: false }).default, false);
  const reviewing = { ...job, mergeOnAccept: false, reason: 'ready-to-try', detail: { resolution: { attemptId: 'a9', repos: [] } } };
  assert.equal(mergeOffer(reviewing).default, true, 'a merge agent resolution under review keeps merge ticked');
  const old = mergeOffer({ mergeOnAccept: true, repos: [{ id: 'primary', parentBranch: 'main' }, { id: 'lib', parentBranch: null }] });
  assert.deepEqual([old.available, old.default], [false, false]);
  assert.match(old.note, /no parent branch was recorded for lib/);
});

test('a parent checked out in the origin is fast-forwarded there, working tree included', async () => {
  const j = await worktreeJob();
  const result = await mergeRepo({ git: defaultGit, repo: j.repo, branch: 'superagent/x', tempDir: j.tempDir });
  assert.deepEqual([result.how, result.where, result.after], ['fast-forward', 'checkout', j.tip]);
  assert.equal(realpathSync.native(result.folder), realpathSync.native(j.origin));
  assert.equal(gitIn(j.origin, 'rev-parse', 'HEAD'), j.tip);
  assert.equal(await fs.readFile(path.join(j.origin, 'feature.txt'), 'utf8'), 'feature\n');
  assert.ok(await undoMerge({ git: defaultGit, repo: j.repo, result, branch: 'superagent/x' }));
  assert.equal(gitIn(j.origin, 'rev-parse', 'HEAD'), result.before);
});

test('a parent that moved gets a merge commit; a merged branch is up to date', async () => {
  const j = await worktreeJob();
  const moved = await commitFile(j.origin, 'other.txt', 'other\n');
  const result = await mergeRepo({ git: defaultGit, repo: j.repo, branch: 'superagent/x', tempDir: j.tempDir });
  assert.equal(result.how, 'merge');
  assert.deepEqual(gitIn(j.origin, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ').slice(1), [moved, j.tip]);
  const again = await mergeRepo({ git: defaultGit, repo: j.repo, branch: 'superagent/x', tempDir: j.tempDir });
  assert.deepEqual([again.how, again.after], ['up-to-date', result.after]);
});

test('a conflict is aborted and refused with the parent unchanged', async () => {
  const j = await worktreeJob();
  const moved = await commitFile(j.origin, 'feature.txt', 'theirs\n');
  await assert.rejects(mergeRepo({ git: defaultGit, repo: j.repo, branch: 'superagent/x', tempDir: j.tempDir }), { code: 'ERR_MERGE_CONFLICT' });
  assert.equal(gitIn(j.origin, 'rev-parse', 'HEAD'), moved);
  assert.equal(has(j.origin, 'MERGE_HEAD'), false);
  assert.equal(gitIn(j.origin, 'status', '--porcelain'), '');
});

test('uncommitted changes the merge would overwrite refuse it without touching them', async () => {
  const j = await worktreeJob();
  await fs.writeFile(path.join(j.origin, 'feature.txt'), 'mine\n');
  await assert.rejects(mergeRepo({ git: defaultGit, repo: j.repo, branch: 'superagent/x', tempDir: j.tempDir }), { code: 'ERR_MERGE_FAILED' });
  assert.equal(await fs.readFile(path.join(j.origin, 'feature.txt'), 'utf8'), 'mine\n');
});

test('a parent checked out nowhere is fast-forwarded by ref, or merged in a temporary worktree', async () => {
  const j = await worktreeJob();
  gitIn(j.origin, 'switch', '-q', '-c', 'elsewhere');
  const ff = await mergeRepo({ git: defaultGit, repo: j.repo, branch: 'superagent/x', tempDir: j.tempDir });
  assert.deepEqual([ff.how, ff.where], ['fast-forward', 'ref']);
  assert.equal(gitIn(j.origin, 'rev-parse', `refs/heads/${j.parent}`), j.tip);
  assert.ok(await undoMerge({ git: defaultGit, repo: j.repo, result: ff, branch: 'superagent/x' }));
  assert.equal(gitIn(j.origin, 'rev-parse', `refs/heads/${j.parent}`), ff.before);

  gitIn(j.origin, 'switch', '-q', j.parent);
  await commitFile(j.origin, 'other.txt', 'other\n');
  gitIn(j.origin, 'switch', '-q', 'elsewhere');
  const merged = await mergeRepo({ git: defaultGit, repo: j.repo, branch: 'superagent/x', tempDir: j.tempDir });
  assert.deepEqual([merged.how, merged.where, merged.folder], ['merge', 'temp', null]);
  assert.equal(gitIn(j.origin, 'rev-parse', `refs/heads/${j.parent}^2`), j.tip);
  await assert.rejects(fs.stat(path.dirname(j.tempDir)), { code: 'ENOENT' });
  assert.ok(!gitIn(j.origin, 'worktree', 'list').includes('x-merge'));
});

test('an in-place folder is switched back to its parent and merged; undo switches it back', async () => {
  const root = await tempDir('sa-merge-inplace-');
  const folder = path.join(root, 'repo');
  await initRepo(folder);
  const parent = gitIn(folder, 'symbolic-ref', '--short', 'HEAD');
  gitIn(folder, 'switch', '-q', '-c', 'superagent/x');
  const tip = await commitFile(folder, 'feature.txt', 'feature\n');
  const repo = { id: 'primary', origin: folder, toplevel: folder, worktree: folder, inPlace: true, parentBranch: parent };
  const result = await mergeRepo({ git: defaultGit, repo, branch: 'superagent/x', tempDir: path.join(root, 'tmp') });
  assert.deepEqual([result.how, result.where], ['fast-forward', 'switched']);
  assert.equal(gitIn(folder, 'symbolic-ref', '--short', 'HEAD'), parent);
  assert.equal(gitIn(folder, 'rev-parse', 'HEAD'), tip);
  assert.ok(await undoMerge({ git: defaultGit, repo, result, branch: 'superagent/x' }));
  assert.equal(gitIn(folder, 'symbolic-ref', '--short', 'HEAD'), 'superagent/x');
  assert.equal(gitIn(folder, 'rev-parse', `refs/heads/${parent}`), result.before);

  await mergeRepo({ git: defaultGit, repo, branch: 'superagent/x', tempDir: path.join(root, 'tmp') });
  assert.deepEqual(await removeJobBranch({ git: defaultGit, repo, branch: 'superagent/x', parent }), { worktreeRemoved: false, branchDeleted: true, notes: [] });
  assert.equal(gitIn(folder, 'symbolic-ref', '--short', 'HEAD'), parent);
  assert.ok(existsSync(path.join(folder, 'feature.txt')), 'the in-place folder itself stays');
});

test('pushParent pushes to the upstream, and reports a missing upstream or a failed push', async () => {
  const j = await worktreeJob();
  assert.deepEqual(await pushParent({ git: defaultGit, cwd: j.origin, parent: j.parent }), { pushed: false, error: `${j.parent} has no upstream branch, so it was not pushed; push it by hand` });
  const remote = await withRemote(j.origin, j.parent);
  await mergeRepo({ git: defaultGit, repo: j.repo, branch: 'superagent/x', tempDir: j.tempDir });
  assert.deepEqual(await pushParent({ git: defaultGit, cwd: j.origin, parent: j.parent }), { pushed: true, error: null });
  assert.equal(gitIn(remote, 'rev-parse', `refs/heads/${j.parent}`), j.tip);

  const seen = [];
  const rejecting = async (args, opts) => {
    if (args[0] === 'push') {
      seen.push(opts);
      return { code: 1, stdout: '', stderr: 'rejected' };
    }
    return defaultGit(args, opts);
  };
  const failed = await pushParent({ git: rejecting, cwd: j.origin, parent: j.parent });
  assert.deepEqual(failed, { pushed: false, error: `git push of ${j.parent} to origin failed: rejected` });
  assert.deepEqual(seen[0].env, { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' });
  assert.ok(seen[0].signal instanceof AbortSignal);
  const hung = async (args, opts) => (args[0] === 'push' ? { code: 1, stdout: '', stderr: '', aborted: true } : defaultGit(args, opts));
  assert.match((await pushParent({ git: hung, cwd: j.origin, parent: j.parent, timeoutMs: 5000 })).error, /did not finish within 5 s/);
});

test('pushParent does not push a parent that was ahead of its upstream before the merge', async () => {
  const j = await worktreeJob();
  const remote = await withRemote(j.origin, j.parent);
  const published = gitIn(remote, 'rev-parse', `refs/heads/${j.parent}`);
  const mine = await commitFile(j.origin, 'private.txt', 'not pushed yet\n');
  const result = await mergeRepo({ git: defaultGit, repo: j.repo, branch: 'superagent/x', tempDir: j.tempDir });
  assert.equal(result.before, mine);
  const push = await pushParent({ git: defaultGit, cwd: j.origin, parent: j.parent, before: result.before });
  assert.equal(push.pushed, false);
  assert.match(push.error, new RegExp(`${j.parent} already had 1 commit not on origin/${j.parent} before the merge, so it was not pushed`));
  assert.equal(gitIn(remote, 'rev-parse', `refs/heads/${j.parent}`), published);
  assert.ok(has(j.origin, `refs/heads/${j.parent}`) && gitIn(j.origin, 'rev-parse', `refs/heads/${j.parent}`) === result.after);
});

test('pushParent pushes a parent that matched its upstream before the merge, and refuses when it cannot compare', async () => {
  const j = await worktreeJob();
  const remote = await withRemote(j.origin, j.parent);
  const result = await mergeRepo({ git: defaultGit, repo: j.repo, branch: 'superagent/x', tempDir: j.tempDir });
  assert.deepEqual(await pushParent({ git: defaultGit, cwd: j.origin, parent: j.parent, before: result.before }), { pushed: true, error: null });
  assert.equal(gitIn(remote, 'rev-parse', `refs/heads/${j.parent}`), j.tip);

  gitIn(j.origin, 'update-ref', '-d', `refs/remotes/origin/${j.parent}`);
  const unknown = await pushParent({ git: defaultGit, cwd: j.origin, parent: j.parent, before: result.before });
  assert.equal(unknown.pushed, false);
  assert.match(unknown.error, /could not compare .* before the merge, so it was not pushed/);
});

test('removeJobBranch removes the worktree and the merged branch, and keeps an unmerged one', async () => {
  const j = await worktreeJob();
  const kept = await removeJobBranch({ git: defaultGit, repo: j.repo, branch: 'superagent/x', parent: j.parent, keepWorktree: 'snapshots pending' });
  assert.deepEqual([kept.worktreeRemoved, kept.branchDeleted], [false, false]);
  assert.match(kept.notes[0], /snapshots pending/);
  const unmerged = await removeJobBranch({ git: defaultGit, repo: j.repo, branch: 'superagent/x', parent: j.parent });
  assert.deepEqual([unmerged.worktreeRemoved, unmerged.branchDeleted], [true, false]);
  assert.match(unmerged.notes[0], /does not contain it/);
  assert.ok(has(j.origin, 'refs/heads/superagent/x'));
  await assert.rejects(fs.stat(path.dirname(j.worktree)), { code: 'ENOENT' });

  const k = await worktreeJob();
  await mergeRepo({ git: defaultGit, repo: k.repo, branch: 'superagent/x', tempDir: k.tempDir });
  const done = await removeJobBranch({ git: defaultGit, repo: k.repo, branch: 'superagent/x', parent: k.parent });
  assert.deepEqual(done, { worktreeRemoved: true, branchDeleted: true, notes: [] });
  assert.equal(has(k.origin, 'refs/heads/superagent/x'), false);
});

// Merge agent (2026-12-04).

async function conflictJob() {
  const j = await worktreeJob();
  const parentTip = await commitFile(j.origin, 'feature.txt', 'theirs\n');
  return { ...j, parentTip, dir: path.join(j.root, 'worktrees', 'x-resolve', 'primary') };
}

const commitMerge = (dir, text) => {
  writeFileSync(path.join(dir, 'feature.txt'), text);
  gitIn(dir, 'add', 'feature.txt');
  gitIn(dir, 'commit', '-q', '--no-edit');
};

test('prepareResolve leaves the conflict in a detached checkout of the parent, touching neither branch', async () => {
  const j = await conflictJob();
  const setup = await prepareResolve({ git: defaultGit, repo: j.repo, branch: 'superagent/x', dir: j.dir });
  assert.deepEqual(setup, { repo: 'primary', folder: j.dir, parent: j.parent, branch: 'superagent/x', parentTip: j.parentTip, branchTip: j.tip, files: ['feature.txt'] });
  assert.ok(has(j.dir, 'MERGE_HEAD'));
  assert.equal(gitIn(j.dir, 'rev-parse', 'HEAD'), j.parentTip);
  assert.equal(gitIn(j.origin, 'rev-parse', `refs/heads/${j.parent}`), j.parentTip);
  assert.equal(gitIn(j.origin, 'rev-parse', 'refs/heads/superagent/x'), j.tip);
  assert.equal(gitIn(j.origin, 'status', '--porcelain'), '');

  const again = await prepareResolve({ git: defaultGit, repo: j.repo, branch: 'superagent/x', dir: j.dir });
  assert.deepEqual(again.files, ['feature.txt'], 'a second prepare starts from scratch');
  await removeResolve({ git: defaultGit, repo: j.repo, dir: j.dir });
  await assert.rejects(fs.stat(path.dirname(j.dir)), { code: 'ENOENT' });
  assert.ok(!gitIn(j.origin, 'worktree', 'list').includes('x-resolve'));
});

test('removeResolve removes only its own worktree, never pruning the user\'s missing ones', async () => {
  const j = await conflictJob();
  const userTree = path.join(j.root, 'user-tree');
  gitIn(j.origin, 'worktree', 'add', '--detach', userTree);
  await fs.rm(userTree, { recursive: true, force: true });
  await prepareResolve({ git: defaultGit, repo: j.repo, branch: 'superagent/x', dir: j.dir });
  await removeResolve({ git: defaultGit, repo: j.repo, dir: j.dir });
  const list = gitIn(j.origin, 'worktree', 'list');
  assert.ok(list.includes('user-tree'), list);
  assert.ok(!list.includes('x-resolve'), list);
});

test('prepareResolve throws a merge that now goes through away', async () => {
  const j = await worktreeJob();
  await commitFile(j.origin, 'other.txt', 'other\n');
  assert.deepEqual(await prepareResolve({ git: defaultGit, repo: j.repo, branch: 'superagent/x', dir: path.join(j.root, 'r') }), { repo: 'primary', clean: true });
  await assert.rejects(fs.stat(path.join(j.root, 'r')), { code: 'ENOENT' });
});

test('resolutionErrors accepts one clean merge commit and names what is wrong otherwise', async () => {
  const j = await conflictJob();
  const setup = await prepareResolve({ git: defaultGit, repo: j.repo, branch: 'superagent/x', dir: j.dir });
  const check = () => resolutionErrors({ git: defaultGit, setups: [setup] });

  assert.match((await check()).errors[0], /is not committed/);
  gitIn(j.dir, 'add', 'feature.txt');
  gitIn(j.dir, 'commit', '-q', '--no-edit');
  assert.match((await check()).errors[0], /conflict markers are still in the merge commit/);

  gitIn(j.dir, 'reset', '-q', '--hard', j.parentTip);
  await commitFile(j.dir, 'feature.txt', 'squashed\n', 'not a merge');
  assert.match((await check()).errors[0], /must be one merge commit with parents/);

  gitIn(j.dir, 'reset', '-q', '--hard', j.parentTip);
  try {
    gitIn(j.dir, 'merge', '-q', '--no-ff', 'superagent/x');
  } catch { /* conflicts, as prepared */ }
  commitMerge(j.dir, 'both\n');
  writeFileSync(path.join(j.dir, 'feature.txt'), 'left over\n');
  assert.match((await check()).errors[0], /uncommitted changes to tracked files/);

  gitIn(j.dir, 'checkout', '--', 'feature.txt');
  const ok = await check();
  assert.deepEqual(ok, { errors: [], merged: [{ repo: 'primary', commit: gitIn(j.dir, 'rev-parse', 'HEAD') }] });
});

test('mergeRepo with a resolution commit fast-forwards the parent to it, which contains the job branch', async () => {
  const j = await conflictJob();
  const setup = await prepareResolve({ git: defaultGit, repo: j.repo, branch: 'superagent/x', dir: j.dir });
  commitMerge(j.dir, 'both\n');
  const commit = gitIn(j.dir, 'rev-parse', 'HEAD');
  await removeResolve({ git: defaultGit, repo: j.repo, dir: setup.folder });
  const result = await mergeRepo({ git: defaultGit, repo: j.repo, branch: 'superagent/x', tempDir: j.tempDir, source: commit });
  assert.deepEqual([result.how, result.where, result.after], ['fast-forward', 'checkout', commit]);
  assert.equal(await fs.readFile(path.join(j.origin, 'feature.txt'), 'utf8'), 'both\n');
  assert.deepEqual(await removeJobBranch({ git: defaultGit, repo: j.repo, branch: 'superagent/x', parent: j.parent }), { worktreeRemoved: true, branchDeleted: true, notes: [] });
  await assert.rejects(mergeRepo({ git: defaultGit, repo: j.repo, branch: 'superagent/x', tempDir: j.tempDir, source: 'f'.repeat(40) }), { code: 'ERR_MERGE_FAILED' });
});

test('manualMergeSteps runs the merge where the parent is checked out, else switches to it first', async () => {
  const j = await worktreeJob();
  const job = { repos: [j.repo] };
  const [here] = await manualMergeSteps({ git: defaultGit, job, branch: 'feature/x' });
  assert.equal(realpathSync.native(here.folder), realpathSync.native(j.origin));
  assert.deepEqual([here.repo, here.parent, here.commands], ['primary', j.parent, ['git merge feature/x', 'fix the conflicts, `git add` them, then `git commit --no-edit`', 'git push']]);
  gitIn(j.origin, 'switch', '-q', '-c', 'elsewhere');
  const [moved] = await manualMergeSteps({ git: defaultGit, job, branch: 'feature/x' });
  assert.deepEqual([moved.folder, moved.commands[0]], [j.origin, `git switch ${j.parent}`]);
  assert.deepEqual(await manualMergeSteps({ git: defaultGit, job: { repos: [{ ...j.repo, parentBranch: null }] }, branch: 'feature/x' }), []);
});
