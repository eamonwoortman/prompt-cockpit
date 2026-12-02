// Merge, push and clean up at accept (2026-12-02).
//
// A job merges its branch into the parent branch each repo recorded at
// provisioning (`worktree-created.parentBranch`: the origin's branch for a
// worktree job, the branch an in-place folder was switched away from). The
// merge runs where the parent is checked out; an in-place folder is switched
// back to its parent first; a parent checked out nowhere is fast-forwarded by
// ref, or merged in a temporary worktree. A conflict is aborted and refused.
//
// The push never prompts (GIT_TERMINAL_PROMPT=0, GCM_INTERACTIVE=never) and is
// cut off after PUSH_TIMEOUT_MS. A failed push is reported, never undone, and
// keeps the job's branch and worktree.
import { rmdir } from 'node:fs/promises';
import path from 'node:path';
import { defaultGit, identityArgs } from './worktree.js';
import { operationInProgress } from './inplace.js';

export const PUSH_TIMEOUT_MS = 60_000;
const PUSH_ENV = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

const out = (res) => res.stdout.trim();
const why = (res) => res.stderr.trim() || res.stdout.trim() || `git exited ${res.code}`;

// What the ready-to-try box offers. A repo without a recorded parent (a job
// created before this, or one started from a detached HEAD) makes the whole
// job unmergeable: a partial merge across repos is never offered.
export function mergeOffer(job) {
  const repos = (job.repos ?? []).map((r) => ({ repo: r.id, parent: r.parentBranch ?? null }));
  const missing = repos.filter((r) => !r.parent).map((r) => r.repo);
  if (repos.length === 0 || missing.length > 0) {
    return {
      available: false,
      default: false,
      repos,
      note: `Not merged on accept: no parent branch was recorded for ${missing.join(', ') || 'this job'} (the job was created before merge on accept existed, or started from a detached HEAD).`,
    };
  }
  return { available: true, default: job.mergeOnAccept === true, repos, note: null };
}

async function checkedOutAt({ git, cwd, branch }) {
  const res = await git(['worktree', 'list', '--porcelain'], { cwd });
  if (res.code !== 0) throw fail('ERR_MERGE_FAILED', `superagent: could not list the worktrees of ${cwd}: ${why(res)}`);
  let current = null;
  for (const line of res.stdout.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) current = line.slice('worktree '.length);
    else if (line === `branch refs/heads/${branch}` && current) return path.resolve(current);
  }
  return null;
}

async function refuseBusy({ git, folder, parent }) {
  const marker = await operationInProgress({ git, folder });
  if (marker) throw fail('ERR_MERGE_FAILED', `superagent: ${folder} (on ${parent}) has a git operation in progress (${marker}); finish or abort it, then accept again`);
}

// Merges `branch` into the repo's parent. Returns what undoMerge needs; throws
// ERR_MERGE_CONFLICT or ERR_MERGE_FAILED with nothing left changed.
export async function mergeRepo({ git = defaultGit, repo, branch, tempDir }) {
  const parent = repo.parentBranch;
  const cwd = repo.worktree;
  const before = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${parent}`], { cwd });
  if (before.code !== 0) throw fail('ERR_MERGE_FAILED', `superagent: the parent branch ${parent} of ${repo.id} no longer exists; nothing was merged`);
  const tip = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { cwd });
  if (tip.code !== 0) throw fail('ERR_MERGE_FAILED', `superagent: branch ${branch} is not in ${repo.id}; nothing was merged`);
  const base = { repo: repo.id, parent, before: out(before) };
  if ((await git(['merge-base', '--is-ancestor', out(tip), base.before], { cwd })).code === 0) {
    return { ...base, after: base.before, how: 'up-to-date', where: 'none', folder: null };
  }
  const ff = (await git(['merge-base', '--is-ancestor', base.before, out(tip)], { cwd })).code === 0;

  let folder = await checkedOutAt({ git, cwd, branch: parent });
  let where = 'checkout';
  if (folder) {
    await refuseBusy({ git, folder, parent });
  } else if (repo.inPlace) {
    folder = path.resolve(repo.worktree);
    where = 'switched';
    await refuseBusy({ git, folder, parent });
    const sw = await git(['switch', parent], { cwd: folder });
    if (sw.code !== 0) throw fail('ERR_MERGE_FAILED', `superagent: could not switch ${folder} back to ${parent}: ${why(sw)}; nothing was merged`);
  } else if (ff) {
    const upd = await git(['update-ref', `refs/heads/${parent}`, out(tip), base.before], { cwd });
    if (upd.code !== 0) throw fail('ERR_MERGE_FAILED', `superagent: could not fast-forward ${parent} in ${repo.id}: ${why(upd)}`);
    return { ...base, after: out(tip), how: 'fast-forward', where: 'ref', folder: null };
  } else {
    folder = tempDir;
    where = 'temp';
    const add = await git(['worktree', 'add', tempDir, parent], { cwd });
    if (add.code !== 0) throw fail('ERR_MERGE_FAILED', `superagent: could not check out ${parent} of ${repo.id} to merge into: ${why(add)}`);
  }

  const merged = await git([...(await identityArgs({ git, cwd: folder })), 'merge', '--no-edit', '--ff', branch], { cwd: folder });
  if (merged.code !== 0) {
    const conflicted = (await git(['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'], { cwd: folder })).code === 0;
    if (conflicted) await git(['merge', '--abort'], { cwd: folder });
    if (where === 'switched') await git(['switch', branch], { cwd: folder });
    if (where === 'temp') {
      await git(['worktree', 'remove', '--force', tempDir], { cwd });
      await rmdir(path.dirname(tempDir)).catch(() => {});
    }
    throw fail(
      conflicted ? 'ERR_MERGE_CONFLICT' : 'ERR_MERGE_FAILED',
      conflicted
        ? `superagent: merging ${branch} into ${parent} in ${repo.id} conflicts; the merge was aborted. Merge by hand, or accept without merging`
        : `superagent: could not merge ${branch} into ${parent} in ${folder}: ${why(merged)}`,
    );
  }
  const after = out(await git(['rev-parse', '--verify', `refs/heads/${parent}`], { cwd }));
  if (where === 'temp') {
    await git(['worktree', 'remove', tempDir], { cwd });
    await rmdir(path.dirname(tempDir)).catch(() => {});
  }
  return { ...base, after, how: ff ? 'fast-forward' : 'merge', where, folder: where === 'temp' ? null : folder };
}

// Puts the parent back where mergeRepo found it. A checkout is reset with
// --keep, which keeps the user's uncommitted changes or refuses.
export async function undoMerge({ git = defaultGit, repo, result, branch }) {
  if (result.how === 'up-to-date') return true;
  if (result.where === 'ref' || result.where === 'temp') {
    return (await git(['update-ref', `refs/heads/${result.parent}`, result.before, result.after], { cwd: repo.worktree })).code === 0;
  }
  if ((await git(['reset', '--keep', result.before], { cwd: result.folder })).code !== 0) return false;
  if (result.where === 'switched') return (await git(['switch', branch], { cwd: result.folder })).code === 0;
  return true;
}

export async function pushParent({ git = defaultGit, cwd, parent, timeoutMs = PUSH_TIMEOUT_MS }) {
  const remote = await git(['config', '--get', `branch.${parent}.remote`], { cwd });
  const ref = await git(['config', '--get', `branch.${parent}.merge`], { cwd });
  if (remote.code !== 0 || !out(remote) || ref.code !== 0 || !out(ref)) {
    return { pushed: false, error: `${parent} has no upstream branch, so it was not pushed; push it by hand` };
  }
  const res = await git(['push', out(remote), `refs/heads/${parent}:${out(ref)}`], { cwd, env: PUSH_ENV, signal: AbortSignal.timeout(timeoutMs) });
  if (res.aborted) return { pushed: false, error: `git push of ${parent} did not finish within ${Math.round(timeoutMs / 1000)} s (sign-in prompts are off); push it by hand` };
  if (res.code !== 0) return { pushed: false, error: `git push of ${parent} to ${out(remote)} failed: ${why(res)}` };
  return { pushed: true, error: null };
}

// After a successful push: the job's worktree (unless `keepWorktree` says
// why not), then its branch once the parent contains it.
export async function removeJobBranch({ git = defaultGit, repo, branch, parent, keepWorktree = null }) {
  const cwd = repo.toplevel ?? repo.origin;
  const notes = [];
  let worktreeRemoved = false;
  if (!repo.inPlace && repo.worktree) {
    if (keepWorktree) {
      notes.push(`kept the worktree ${repo.worktree} and ${branch}: ${keepWorktree}`);
      return { worktreeRemoved, branchDeleted: false, notes };
    }
    const rm = await git(['worktree', 'remove', repo.worktree], { cwd });
    if (rm.code !== 0) {
      notes.push(`kept the worktree ${repo.worktree} and ${branch}: ${why(rm)}`);
      return { worktreeRemoved, branchDeleted: false, notes };
    }
    worktreeRemoved = true;
    await rmdir(path.dirname(repo.worktree)).catch(() => {});
  }
  if ((await git(['merge-base', '--is-ancestor', `refs/heads/${branch}`, `refs/heads/${parent}`], { cwd })).code !== 0) {
    notes.push(`kept ${branch}: ${parent} does not contain it`);
    return { worktreeRemoved, branchDeleted: false, notes };
  }
  const del = await git(['branch', '-D', branch], { cwd });
  if (del.code !== 0) notes.push(`kept ${branch}: ${why(del)}`);
  return { worktreeRemoved, branchDeleted: del.code === 0, notes };
}
