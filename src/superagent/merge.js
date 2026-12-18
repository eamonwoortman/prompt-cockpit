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
//
// Merge agent (2026-12-04): a conflicting merge is handed to a `merger`
// worker. prepareResolve gives it a worktree of its own, detached at the
// parent's tip with the merge of the job branch started and its conflicts left
// in place, so neither the job branch nor the user's checkout is touched while
// it works. resolutionErrors is the code's check of what it committed, and
// accept then merges that commit (a fast-forward unless the parent moved).
import { mkdir, rm, rmdir } from 'node:fs/promises';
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
  // A merge agent's resolution under review came from an accept with merge
  // ticked, so the box keeps it ticked whatever the workflow's default.
  const reviewing = job.reason === 'ready-to-try' && !!job.detail?.resolution;
  return { available: true, default: reviewing || job.mergeOnAccept === true, repos, note: null };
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

// Merges `branch` into the repo's parent, or `source` (a merge agent's
// resolution commit, which the caller has checked still contains `branch`)
// when given. Returns what
// undoMerge needs; throws ERR_MERGE_CONFLICT or ERR_MERGE_FAILED with nothing
// left changed.
export async function mergeRepo({ git = defaultGit, repo, branch, tempDir, source = null }) {
  const parent = repo.parentBranch;
  const cwd = repo.worktree;
  const before = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${parent}`], { cwd });
  if (before.code !== 0) throw fail('ERR_MERGE_FAILED', `superagent: the parent branch ${parent} of ${repo.id} no longer exists; nothing was merged`);
  const tip = await git(['rev-parse', '--verify', '--quiet', source ? `${source}^{commit}` : `refs/heads/${branch}`], { cwd });
  if (tip.code !== 0) throw fail('ERR_MERGE_FAILED', source ? `superagent: the resolved merge ${source} is not in ${repo.id}; nothing was merged` : `superagent: branch ${branch} is not in ${repo.id}; nothing was merged`);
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

  const merged = await git([...(await identityArgs({ git, cwd: folder })), 'merge', '--no-edit', '--ff', source ?? branch], { cwd: folder });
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

// Commits the parent already had at `before` (its tip before the job was
// merged) that its upstream lacks: pushing would publish them with the job.
// Null when the comparison cannot be made.
async function unpushedBefore({ git, cwd, parent, before }) {
  const tracking = await git(['for-each-ref', '--format=%(upstream)', `refs/heads/${parent}`], { cwd });
  const upstream = tracking.code === 0 ? out(tracking) : '';
  if (!upstream) return { upstream: null, count: null };
  const count = await git(['rev-list', '--count', `${upstream}..${before}`], { cwd });
  return { upstream, count: count.code === 0 ? Number(out(count)) : null };
}

const shortRef = (ref) => ref.replace(/^refs\/(remotes|heads)\//, '');

export async function pushParent({ git = defaultGit, cwd, parent, before = null, timeoutMs = PUSH_TIMEOUT_MS }) {
  const remote = await git(['config', '--get', `branch.${parent}.remote`], { cwd });
  const ref = await git(['config', '--get', `branch.${parent}.merge`], { cwd });
  if (remote.code !== 0 || !out(remote) || ref.code !== 0 || !out(ref)) {
    return { pushed: false, error: `${parent} has no upstream branch, so it was not pushed; push it by hand` };
  }
  if (before) {
    const { upstream, count } = await unpushedBefore({ git, cwd, parent, before });
    if (count === null) {
      return { pushed: false, error: `could not compare ${parent} with ${upstream ? shortRef(upstream) : 'its upstream'} before the merge, so it was not pushed; push it by hand once you have checked what it would publish` };
    }
    if (count > 0) {
      return { pushed: false, error: `${parent} already had ${count} commit${count === 1 ? '' : 's'} not on ${shortRef(upstream)} before the merge, so it was not pushed: they are not the job's and would have gone out with it. Push it by hand once you have checked them` };
    }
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

export const MERGE_STUCK_WHYS = new Set(['merge-conflict', 'merge-failed']);

export const resolveDir = (worktreesRoot, slug, repoId) => path.join(worktreesRoot, `${slug}-resolve`, repoId);

export async function removeResolve({ git = defaultGit, repo, dir }) {
  const cwd = repo.worktree ?? repo.toplevel ?? repo.origin;
  await git(['worktree', 'remove', '--force', '--force', dir], { cwd });
  await rm(dir, { recursive: true, force: true });
  // Not `worktree prune`: it would drop every missing worktree of the user's repo.
  await git(['worktree', 'remove', '--force', '--force', dir], { cwd });
  await rmdir(path.dirname(dir)).catch(() => {});
}

// Starts merging `branch` into a detached checkout of the parent's tip in
// `dir`. A conflict is left in place for the worker: { repo, folder, parent,
// branch, parentTip, branchTip, files }. A merge that goes through cleanly
// (the parent moved since accept) is thrown away: { repo, clean: true }.
export async function prepareResolve({ git = defaultGit, repo, branch, dir }) {
  const cwd = repo.worktree;
  const parent = repo.parentBranch;
  const tipOf = async (ref) => {
    const res = await git(['rev-parse', '--verify', '--quiet', ref], { cwd });
    return res.code === 0 ? out(res) : null;
  };
  const parentTip = await tipOf(`refs/heads/${parent}`);
  if (!parentTip) throw fail('ERR_MERGE_FAILED', `superagent: the parent branch ${parent} of ${repo.id} no longer exists; nothing was merged`);
  const branchTip = await tipOf(`refs/heads/${branch}`);
  if (!branchTip) throw fail('ERR_MERGE_FAILED', `superagent: branch ${branch} is not in ${repo.id}; nothing was merged`);
  await removeResolve({ git, repo, dir });
  await mkdir(path.dirname(dir), { recursive: true });
  const add = await git(['worktree', 'add', '--detach', dir, parentTip], { cwd });
  if (add.code !== 0) throw fail('ERR_MERGE_FAILED', `superagent: could not check out ${parent} of ${repo.id} to resolve the merge in: ${why(add)}`);
  const merged = await git([...(await identityArgs({ git, cwd: dir })), 'merge', '--no-ff', '--no-edit', branch], { cwd: dir });
  if (merged.code === 0) {
    await removeResolve({ git, repo, dir });
    return { repo: repo.id, clean: true };
  }
  if ((await git(['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'], { cwd: dir })).code !== 0) {
    await removeResolve({ git, repo, dir });
    throw fail('ERR_MERGE_FAILED', `superagent: could not merge ${branch} into ${parent} in ${repo.id}: ${why(merged)}`);
  }
  const unmerged = await git(['diff', '--name-only', '--diff-filter=U', '-z'], { cwd: dir });
  const files = unmerged.stdout.split('\0').filter(Boolean);
  return { repo: repo.id, folder: dir, parent, branch, parentTip, branchTip, files };
}

// The code's check of a merge worker's commit in every prepared folder:
// committed, exactly the prepared merge, no conflict markers left in the
// files that conflicted, nothing tracked left uncommitted. Returns the errors
// and, when there are none, the resolution commit per repo.
export async function resolutionErrors({ git = defaultGit, setups }) {
  const errors = [];
  const merged = [];
  for (const s of setups) {
    const at = (args) => git(args, { cwd: s.folder });
    if ((await at(['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'])).code === 0) {
      errors.push(`the merge in ${s.folder} is not committed: resolve every conflict, \`git add\` the files, then \`git commit --no-edit\``);
      continue;
    }
    const line = await at(['rev-list', '--parents', '-n', '1', 'HEAD']);
    const [head, ...parents] = out(line).split(' ');
    if (line.code !== 0 || parents.length !== 2 || parents[0] !== s.parentTip || parents[1] !== s.branchTip) {
      errors.push(`HEAD in ${s.folder} must be one merge commit with parents ${s.parentTip.slice(0, 7)} (${s.parent}) and ${s.branchTip.slice(0, 7)} (${s.branch}); to start over: \`git reset --hard ${s.parentTip}\`, then \`git merge --no-ff ${s.branch}\``);
      continue;
    }
    if (s.files.length > 0) {
      const markers = await at(['grep', '-n', '-I', '-E', '^(<<<<<<<|>>>>>>>)( |$)', 'HEAD', '--', ...s.files]);
      if (markers.code === 0) {
        errors.push(`conflict markers are still in the merge commit in ${s.folder}: ${out(markers).split(/\r?\n/).slice(0, 5).join('; ')}`);
        continue;
      }
    }
    const dirty = await at(['status', '--porcelain', '--untracked-files=no']);
    if (dirty.code !== 0 || out(dirty)) {
      errors.push(`${s.folder} has uncommitted changes to tracked files: amend them into the merge commit (\`git commit --amend --no-edit\`) or restore them`);
      continue;
    }
    merged.push({ repo: s.repo, commit: head });
  }
  return { errors, merged };
}

export const RESOLUTION_DIFF_MAX_CHARS = 512 * 1024;

// What a merge agent decided, for the user to review before it is merged:
// the resolution commit against git's own conflicted re-merge of its parents,
// so lines the agent changed beyond the conflicts show up too.
export async function showResolution({ git = defaultGit, cwd, commit, maxChars = RESOLUTION_DIFF_MAX_CHARS }) {
  const res = await git(['-c', 'core.quotepath=false', 'show', '--remerge-diff', '--no-color', '--no-ext-diff', '--stat', '--patch', '--format=%H%n%s', commit], { cwd });
  if (res.code !== 0) return { diff: null, truncated: false, error: `could not show the resolution ${commit.slice(0, 7)}: ${why(res)}` };
  const truncated = res.stdout.length > maxChars;
  return { diff: truncated ? res.stdout.slice(0, maxChars) : res.stdout, truncated, error: null };
}

// What the user runs to merge by hand, per repo: in the folder that has the
// parent checked out, else in the job's own folder after switching to it.
export async function manualMergeSteps({ git = defaultGit, job, branch }) {
  const steps = [];
  for (const repo of job.repos ?? []) {
    if (!repo.parentBranch) continue;
    const cwd = repo.worktree ?? repo.toplevel ?? repo.origin;
    const folder = await checkedOutAt({ git, cwd, branch: repo.parentBranch }).catch(() => null);
    steps.push({
      repo: repo.id,
      parent: repo.parentBranch,
      folder: folder ?? repo.toplevel ?? repo.origin,
      commands: [...(folder ? [] : [`git switch ${repo.parentBranch}`]), `git merge ${branch}`, 'fix the conflicts, `git add` them, then `git commit --no-edit`', 'git push'],
    });
  }
  return steps;
}
