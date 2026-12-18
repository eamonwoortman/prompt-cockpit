// cwd picker plus resume-list discovery from ~/.claude/projects/**/*.jsonl,
// same approach as claude-realtime-usage/live_watcher.py's
// list_available_sessions() (newest first), extended to pull cwd and a
// label out of the transcript instead of guessing from the encoded dirname.
import { createReadStream, existsSync, statSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { homedir } from 'node:os';
import path from 'node:path';
import { readJobCard } from './job-card.js';
import { parseCommandMarkup } from './command-markup.js';

const PROJECTS_DIR = path.join(homedir(), '.claude', 'projects');
const MAX_ENTRIES = 30;
const MAX_SCANNED = 1000;
const MAX_SIBLINGS_SCANNED = 500;
const SCAN_CACHE_LIMIT = 2000;
const LABEL_MAX = 120;
const scanCache = new Map();
const MAX_LINES_SCANNED = 200; // enough to find cwd + a label without reading huge transcripts

// Unbounded file-list underneath listResumableSessions' 30-file/newest-first
// cap - split out so global-stats.js can walk every session across every
// project (it needs the full set for accurate totals/streaks, not just the
// recent ones this app's own resume list cares about).
export async function listAllSessionFiles(projectsDir = PROJECTS_DIR) {
  let projectDirs;
  try {
    projectDirs = await readdir(projectsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const files = [];
  for (const entry of projectDirs) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(projectsDir, entry.name);
    let dirEntries;
    try {
      dirEntries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const fileEntry of dirEntries) {
      if (!fileEntry.isFile() || !fileEntry.name.endsWith('.jsonl')) continue;
      const filePath = path.join(dir, fileEntry.name);
      let mtimeMs;
      let size;
      try {
        ({ mtimeMs, size } = await stat(filePath));
      } catch {
        continue;
      }
      files.push({ filePath, projectDirName: entry.name, sessionId: fileEntry.name.replace(/\.jsonl$/, ''), mtimeMs, size });
    }
  }
  return files;
}

const entryKey = (d) => (d.job ? `job:${d.job.jobId}` : `session:${d.sessionId}`);

export async function listResumableSessions(projectsDir = PROJECTS_DIR, { maxEntries = MAX_ENTRIES, maxScanned = MAX_SCANNED } = {}) {
  const files = await listAllSessionFiles(projectsDir);
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const keys = new Set();
  const picked = [];
  const seen = new Set();
  let scanned = 0;
  for (const file of files) {
    if (scanned >= maxScanned) break;
    scanned += 1;
    seen.add(file.filePath);
    const described = await describeSession(file);
    if (!described) continue;
    const key = entryKey(described);
    if (!keys.has(key) && keys.size >= maxEntries) break;
    keys.add(key);
    picked.push(described);
  }

  const jobDirs = new Map();
  for (const d of picked) {
    if (!d.job) continue;
    if (!jobDirs.has(d.job.jobId)) jobDirs.set(d.job.jobId, new Set());
    jobDirs.get(d.job.jobId).add(d.projectDirName);
  }
  if (jobDirs.size) {
    const allDirs = new Set([...jobDirs.values()].flatMap((set) => [...set]));
    let siblingScans = 0;
    for (const file of files) {
      if (siblingScans >= MAX_SIBLINGS_SCANNED) break;
      if (seen.has(file.filePath) || !allDirs.has(file.projectDirName)) continue;
      siblingScans += 1;
      const described = await describeSession(file);
      if (described?.job && jobDirs.get(described.job.jobId)?.has(file.projectDirName)) picked.push(described);
    }
  }

  picked.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return picked;
}

async function describeSession({ filePath, projectDirName, sessionId, mtimeMs, size }) {
  let scan;
  const hit = scanCache.get(filePath);
  if (hit && hit.mtimeMs === mtimeMs && hit.size === size) {
    scan = hit.result;
  } else {
    // An unreadable transcript (removed mid-scan, locked) is left out.
    try {
      scan = await scanTranscript(filePath);
    } catch {
      return null;
    }
    scanCache.delete(filePath);
    scanCache.set(filePath, { mtimeMs, size, result: scan });
    while (scanCache.size > SCAN_CACHE_LIMIT) scanCache.delete(scanCache.keys().next().value);
  }
  const out = {
    sessionId,
    cwd: scan.cwd || null,
    projectDirName,
    label: scan.label || null,
    mtimeMs,
    provider: 'claude',
  };
  if (scan.job) out.job = { ...scan.job };
  if (scan.command) out.command = { ...scan.command };
  return out;
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
}

const str = (v) => (typeof v === 'string' && v ? v : null);

function jobFromCard(card) {
  const primary = Array.isArray(card.repos) ? card.repos.find((r) => r && r.id === 'primary') : null;
  const job = {
    jobId: card.jobId,
    phaseId: str(card.phaseId),
    taskId: str(card.taskId),
    attemptId: str(card.attemptId),
    title: str(card.title),
    primaryWorktree: primary ? str(primary.worktree) : null,
  };
  const label = [job.title ?? job.jobId, job.phaseId, job.taskId].filter(Boolean).join(' · ');
  return { job, label };
}

async function scanTranscript(filePath) {
  let cwd = null;
  let label = null;
  let job = null;
  let command = null;

  const stream = createReadStream(filePath, { encoding: 'utf8' });
  let streamErr = null;
  stream.on('error', (err) => {
    streamErr = err;
  });
  const rl = createInterface({ input: stream });
  rl.on('error', () => {});
  try {
    let lines = 0;
    for await (const line of rl) {
      lines += 1;
      if (lines > MAX_LINES_SCANNED) break;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (!cwd && typeof entry.cwd === 'string') cwd = entry.cwd;
      // isMeta marks the CLI's own non-user-sourced entries (our priming
      // sentinel from session.js persists as one, wrapped as "[MESSAGE FROM
      // NON-USER SOURCE...]") - skip them so the resume list shows what was
      // actually typed, not that wrapper text.
      if (!label && !entry.isMeta && entry.type === 'user' && entry.message) {
        const content = textOf(entry.message.content);
        if (content.length > 0) {
          const card = readJobCard(content);
          const parsed = card && typeof card.jobId === 'string' && card.jobId ? jobFromCard(card) : null;
          if (parsed) {
            job = parsed.job;
            label = parsed.label;
          } else {
            const cmd = parseCommandMarkup(content);
            if (cmd) {
              command = cmd;
              label = `/${cmd.name} ${cmd.args}`.trim().slice(0, LABEL_MAX);
            } else {
              label = content.slice(0, LABEL_MAX);
            }
          }
        }
      }
      if (cwd && label) break;
    }
    if (streamErr) throw streamErr;
  } finally {
    rl.close();
    stream.destroy();
  }

  return { cwd, label, job, command };
}

export function isValidCwd(candidate) {
  try {
    return existsSync(candidate) && statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

// Sentinel path that means "show the drive list" instead of a real directory.
// Only reachable (and only useful) on Windows, where path.dirname() of a
// drive root returns itself - so there was previously no way to go "up" past
// C:\ and reach D:\, E:\, etc. On other platforms everything hangs off a
// single root, so drive-switching doesn't apply.
export const DRIVES_SENTINEL = 'drives://';

async function listWindowsDrives() {
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const candidates = [...letters].map((l) => `${l}:\\`);
  const checks = await Promise.all(
    candidates.map(async (drive) => (existsSync(drive) ? drive : null))
  );
  return checks.filter(Boolean);
}

// Server-side directory browser for the launcher's "Browse" button, since
// a browser file picker can't expose real filesystem paths. NOT token-
// gated (no session exists pre-launch) - protected only by the Origin/
// Host spoof check, which deliberately allows a missing Origin (curl).
// Low severity for a local dev tool, but don't overstate the protection.
export async function listDirectory(dirPath) {
  if (dirPath === DRIVES_SENTINEL) {
    const drives = await listWindowsDrives();
    return {
      path: 'This PC',
      parent: null,
      entries: drives.map((drive) => ({ name: drive, path: drive })),
    };
  }

  const resolved = path.resolve(dirPath || homedir());
  let entries;
  try {
    entries = await readdir(resolved, { withFileTypes: true });
  } catch (err) {
    throw new Error(`cannot read directory: ${resolved} (${err.code || err.message})`);
  }

  const dirs = entries
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));

  const dirnameParent = path.dirname(resolved);
  const atRoot = dirnameParent === resolved;
  // On Windows, offer the drive list once you hit a drive root (C:\ etc.)
  // instead of dead-ending the Up button there.
  const parent = atRoot ? (process.platform === 'win32' ? DRIVES_SENTINEL : null) : dirnameParent;

  return {
    path: resolved,
    parent,
    entries: dirs.map((name) => ({ name, path: path.join(resolved, name) })),
  };
}
