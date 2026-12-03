import { MODES } from './modes.js';

export const HISTORY_LIMIT = 20;

const folderOf = (r) => ({ path: r.origin, inPlace: r.inPlace === true });

function entryOf(job) {
  const repos = Array.isArray(job.repos) ? job.repos : [];
  return {
    jobId: job.jobId,
    title: job.title,
    idea: job.idea,
    createdAt: typeof job.createdAt === 'number' ? job.createdAt : null,
    primary: repos.length ? folderOf(repos[0]) : { path: null, inPlace: false },
    additional: repos.slice(1).map(folderOf),
    workflow: job.workflow?.id ?? null,
    mode: MODES.includes(job.mode) ? job.mode : 'automatic',
    attachmentCount: Array.isArray(job.attachments) ? job.attachments.length : 0,
    commitTests: job.artifactRoot === 'ledger' && typeof job.commitTests === 'boolean' ? job.commitTests : null,
  };
}

function compare(a, b) {
  if (a.createdAt !== b.createdAt) {
    if (a.createdAt === null) return 1;
    if (b.createdAt === null) return -1;
    return b.createdAt - a.createdAt;
  }
  return String(a.jobId).localeCompare(String(b.jobId));
}

export const RECENT_FOLDERS_LIMIT = 10;

export function recentFolders(jobs, { limit = RECENT_FOLDERS_LIMIT, fold = (p) => p } = {}) {
  const rows = (jobs ?? [])
    .filter((j) => Array.isArray(j?.repos) && typeof j.repos[0]?.origin === 'string' && j.repos[0].origin !== '')
    .map((j) => ({ jobId: j.jobId, createdAt: typeof j.createdAt === 'number' ? j.createdAt : null, path: j.repos[0].origin }))
    .sort(compare);
  const seen = new Set();
  const out = [];
  for (const r of rows) {
    const key = fold(r.path);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ path: r.path, createdAt: r.createdAt });
  }
  return out.slice(0, limit);
}

export function historyEntries(jobs, { limit = HISTORY_LIMIT } = {}) {
  const entries = (jobs ?? [])
    .filter((j) => j && typeof j.idea === 'string' && j.idea.trim() !== '')
    .map(entryOf)
    .sort(compare);
  const seen = new Set();
  const out = [];
  for (const e of entries) {
    const key = e.idea.trim();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(e);
  }
  return out.slice(0, limit);
}
