import { folderLabel } from './home-format.js';
// Pure grouping and collapse state for the launcher's resumable list:
// Day > Folder > (session | job group > stage > sessions).
export const COLLAPSE_KEY = 'cockpit:homeCollapsed';
const MAX_AGE_DAYS = 60;
const MAX_KEYS = 500;

const pad = (n) => String(n).padStart(2, '0');

export function dayKeyOf(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function dayLabel(key, ms, todayKey, yesterdayKey, nowYear) {
  if (key === todayKey) return 'Today';
  if (key === yesterdayKey) return 'Yesterday';
  const d = new Date(ms);
  const opts = { weekday: 'short', day: 'numeric', month: 'short' };
  if (d.getFullYear() !== nowYear) opts.year = 'numeric';
  return d.toLocaleDateString(undefined, opts);
}

function folderKeyOf(p) {
  const text = String(p ?? '');
  const trimmed = text.replace(/[\\/]+$/, '') || text;
  const windows = /^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith('\\\\');
  return windows ? trimmed.toLowerCase() : trimmed;
}

function stageLabel(job) {
  if (!job?.phaseId) return job?.title || job?.jobId || '';
  return `${job.phaseId}${job.taskId ? ` · ${job.taskId}` : ''}`;
}

function buildJobEntry(jobId, sessions, info, own = []) {
  const sorted = [...sessions].sort((a, b) => b.mtimeMs - a.mtimeMs);
  const card = sorted.find((s) => s.job?.title)?.job ?? sorted[0].job;
  const folder = info?.primaryFolder
    || sorted.find((s) => s.job?.primaryWorktree)?.job.primaryWorktree
    || sorted[0].cwd
    || sorted[0].projectDirName
    || '';
  const entry = {
    type: 'job',
    jobId,
    time: Math.max(sorted[0].mtimeMs, ...own.map((s) => s.mtimeMs)),
    folder,
    key: `job:${jobId}`,
    title: info?.title || card?.title || jobId,
    sessionCount: sorted.length,
    known: !!info,
    info: info || null,
    ownSessions: [...own].sort((a, b) => a.mtimeMs - b.mtimeMs)
      .map((s) => ({ session: s, attempt: null, label: s.title || s.label })),
  };
  if (!info) {
    entry.stages = null;
    entry.sessions = [...sorted].reverse().map((s) => ({ session: s, attempt: null, label: stageLabel(s.job) }));
    return entry;
  }
  const attempts = new Map((info.attempts || []).map((a) => [a.attemptId, a]));
  const stages = (info.stages || []).map((st) => ({ phase: st.phase, kind: st.kind, state: st.state, sessions: [], extra: false }));
  const byPhase = new Map(stages.map((st) => [st.phase, st]));
  const extras = new Map();
  for (const s of [...sorted].reverse()) {
    const phase = s.job.phaseId ?? '';
    const attempt = attempts.get(s.job.attemptId) ?? null;
    const item = { session: s, attempt, label: stageLabel(s.job) };
    const stage = attempt ? byPhase.get(phase) : null;
    if (stage) {
      stage.sessions.push(item);
      continue;
    }
    if (!extras.has(phase)) extras.set(phase, { phase, kind: null, state: null, sessions: [], extra: true });
    extras.get(phase).sessions.push(item);
  }
  entry.stages = [...stages, ...extras.values()];
  entry.stageCount = stages.length;
  entry.stagesDone = stages.filter((st) => st.state === 'done').length;
  return entry;
}

export function groupHome(sessions, jobsById = {}, { now = Date.now() } = {}) {
  const entries = [];
  const byJob = new Map();
  const jobsByWorktree = new Map();
  for (const s of sessions || []) {
    const jobId = s?.job?.jobId;
    const wt = s?.job?.primaryWorktree;
    if (typeof jobId !== 'string' || !wt || !folderLabel(wt).worktree) continue;
    const key = folderKeyOf(wt);
    if (!jobsByWorktree.has(key)) jobsByWorktree.set(key, new Set());
    jobsByWorktree.get(key).add(jobId);
  }
  const ownByJob = new Map();
  for (const s of sessions || []) {
    const jobId = s?.job?.jobId;
    if (typeof jobId === 'string') {
      if (!byJob.has(jobId)) byJob.set(jobId, []);
      byJob.get(jobId).push(s);
      continue;
    }
    const owners = s.cwd ? jobsByWorktree.get(folderKeyOf(s.cwd)) : null;
    if (owners?.size === 1) {
      const [owner] = owners;
      if (!ownByJob.has(owner)) ownByJob.set(owner, []);
      ownByJob.get(owner).push(s);
    } else {
      entries.push({
        type: 'session',
        time: s.mtimeMs,
        folder: s.cwd || s.projectDirName || '',
        key: `session:${s.sessionId}`,
        session: s,
      });
    }
  }
  for (const [jobId, list] of byJob) entries.push(buildJobEntry(jobId, list, jobsById?.[jobId] ?? null, ownByJob.get(jobId) ?? []));

  const nowDate = new Date(now);
  const todayKey = dayKeyOf(now);
  const yesterdayKey = dayKeyOf(new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() - 1).getTime());
  const days = new Map();
  for (const e of entries.sort((a, b) => b.time - a.time)) {
    const dk = dayKeyOf(e.time);
    if (!days.has(dk)) {
      days.set(dk, {
        key: dk,
        collapseKey: `day:${dk}`,
        label: dayLabel(dk, e.time, todayKey, yesterdayKey, nowDate.getFullYear()),
        isToday: dk === todayKey,
        folders: new Map(),
        count: 0,
      });
    }
    const day = days.get(dk);
    const fk = folderKeyOf(e.folder);
    if (!day.folders.has(fk)) {
      day.folders.set(fk, { key: fk, collapseKey: `folder:${dk}|${fk}`, path: e.folder, entries: [] });
    }
    day.folders.get(fk).entries.push(e);
    day.count += 1;
  }
  return [...days.values()]
    .sort((a, b) => (a.key < b.key ? 1 : a.key > b.key ? -1 : 0))
    .map((d) => ({ ...d, folders: [...d.folders.values()] }));
}

// ---- collapse state: { [key]: boolean (expanded) }, only toggled keys stored ----

function defaultExpanded(key, today) {
  if (key.startsWith('day:')) return key.slice(4) === today;
  if (key.startsWith('folder:')) return key.slice(7).split('|')[0] === today;
  return false;
}

export function isExpanded(state, key, { today = dayKeyOf(Date.now()) } = {}) {
  if (state && Object.prototype.hasOwnProperty.call(state, key) && typeof state[key] === 'boolean') return state[key];
  return defaultExpanded(key, today);
}

export function toggle(state, key, current) {
  const next = { ...(state || {}) };
  delete next[key];
  next[key] = !current;
  return next;
}

function dayNumber(key) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(key);
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) / 86400000 : null;
}

export function pruneCollapsed(state, { today = dayKeyOf(Date.now()) } = {}) {
  const todayNum = dayNumber(today);
  let entries = Object.entries(state || {}).filter(([key, v]) => {
    if (typeof v !== 'boolean') return false;
    const m = /^(?:day|folder):(\d{4}-\d{2}-\d{2})/.exec(key);
    if (!m || todayNum == null) return true;
    return todayNum - dayNumber(m[1]) <= MAX_AGE_DAYS;
  });
  if (entries.length > MAX_KEYS) entries = entries.slice(entries.length - MAX_KEYS);
  return Object.fromEntries(entries);
}

export function loadCollapsed(storage) {
  try {
    const parsed = JSON.parse(storage.getItem(COLLAPSE_KEY));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch { /* defaults */ }
  return {};
}

export function saveCollapsed(storage, state, { today } = {}) {
  const pruned = pruneCollapsed(state, { today });
  try { storage.setItem(COLLAPSE_KEY, JSON.stringify(pruned)); } catch { /* defaults */ }
  return pruned;
}
