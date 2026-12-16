import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { currentBranch } from './branch-name.js';
import { ledgerArtifactRoot, primaryRepo } from './results.js';

async function filesUnder(dir) {
  try {
    const entries = await readdir(dir, { recursive: true, withFileTypes: true });
    return entries.filter((e) => e.isFile()).map((e) => path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep).join('/')).sort();
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return [];
    throw err;
  }
}

async function touchedOnBranch(job, repo, git) {
  if (!repo.worktree || !repo.baseSha) throw new Error(`repo ${repo.id} has no worktree or base commit`);
  const res = await git(['log', '--name-only', '-z', '--diff-merges=first-parent', '--format=', `${repo.baseSha}..refs/heads/${currentBranch(job)}`], { cwd: repo.worktree });
  if (res.code !== 0) throw new Error(`could not list the commits of the job branch in ${repo.id}`);
  return new Set(res.stdout.split('\0').map((f) => f.replace(/^\n+/, '')).filter(Boolean));
}

export async function savedTests(job, { git }) {
  if (job.artifactRoot !== 'ledger' || !(job.tasks ?? []).length) return { list: [] };
  try {
    const root = ledgerArtifactRoot(job.jobId);
    const base = primaryRepo(job).worktree;
    const found = new Map();
    for (const task of job.tasks) {
      const taskDir = `${root}/tasks/${task.id}-tests`;
      for (const rel of await filesUnder(path.join(base, ...taskDir.split('/')))) {
        const slash = rel.indexOf('/');
        if (slash < 0) continue;
        const repo = rel.slice(0, slash);
        const file = rel.slice(slash + 1);
        found.set(`${repo}\0${file}`, { repo, path: file, from: `${taskDir}/${rel}` });
      }
    }
    const touched = new Map();
    const list = [];
    for (const entry of found.values()) {
      if (!touched.has(entry.repo)) {
        const repo = job.repos.find((r) => r.id === entry.repo);
        touched.set(entry.repo, repo ? await touchedOnBranch(job, repo, git) : new Set());
      }
      if (!touched.get(entry.repo).has(entry.path)) list.push(entry);
    }
    return { list };
  } catch (err) {
    return { error: err?.message ?? String(err) };
  }
}
