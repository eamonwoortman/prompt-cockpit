// Resume-list discovery from ~/.grok/sessions/<encoded-cwd>/<session-id>/.
// Same job as session-launcher.js, different on-disk layout.
import { open, readFile, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

const MAX_LISTED = 30;
const FIRST_LABEL_BYTES = 16000;

export function grokSessionsRoot() {
  return path.join(process.env.GROK_HOME || path.join(homedir(), '.grok'), 'sessions');
}

// Unbounded walk for Settings > Stats. listGrokSessions is newest-30 for
// the resume picker; totals/streaks need every updates.jsonl on disk.
export async function listAllGrokSessionFiles(sessionsDir = grokSessionsRoot()) {
  let groups;
  try {
    groups = await readdir(sessionsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const files = [];
  for (const group of groups) {
    if (!group.isDirectory()) continue;
    const groupDir = path.join(sessionsDir, group.name);
    let sessionDirs;
    try {
      sessionDirs = await readdir(groupDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of sessionDirs) {
      if (!entry.isDirectory()) continue;
      const sessionDir = path.join(groupDir, entry.name);
      const filePath = path.join(sessionDir, 'updates.jsonl');
      let mtimeMs;
      try {
        mtimeMs = (await stat(filePath)).mtimeMs;
      } catch {
        continue;
      }
      files.push({
        filePath,
        summaryPath: path.join(sessionDir, 'summary.json'),
        sessionId: entry.name,
        mtimeMs,
      });
    }
  }
  return files;
}

export async function listGrokSessions(sessionsDir = grokSessionsRoot()) {
  let groups;
  try {
    groups = await readdir(sessionsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const found = [];
  for (const group of groups) {
    if (!group.isDirectory()) continue;
    const groupDir = path.join(sessionsDir, group.name);
    let sessionDirs;
    try {
      sessionDirs = await readdir(groupDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of sessionDirs) {
      if (!entry.isDirectory()) continue;
      const sessionDir = path.join(groupDir, entry.name);
      const summaryPath = path.join(sessionDir, 'summary.json');
      let mtimeMs;
      try {
        mtimeMs = (await stat(summaryPath)).mtimeMs;
      } catch {
        continue;
      }
      found.push({ sessionDir, groupDirName: group.name, sessionId: entry.name, summaryPath, mtimeMs });
    }
  }

  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return Promise.all(found.slice(0, MAX_LISTED).map(describeSession));
}

async function describeSession({ sessionDir, groupDirName, sessionId, summaryPath, mtimeMs }) {
  const summary = (await readJson(summaryPath)) || {};
  const info = summary.info || {};
  const cwd = info.cwd || (await readCwdFile(sessionDir)) || decodeGroupName(groupDirName);
  const titled = summary.generated_title || summary.session_summary;
  const label = (typeof titled === 'string' && titled.trim())
    ? titled.trim().slice(0, 120)
    : await firstUserLabel(sessionDir);
  const updated = Date.parse(summary.last_active_at || summary.updated_at || '') || mtimeMs;
  return {
    sessionId: info.id || sessionId,
    cwd: cwd || null,
    projectDirName: groupDirName,
    label,
    mtimeMs: updated,
    provider: 'grok',
    model: summary.current_model_id || null,
  };
}

async function readJson(filePath) {
  try {
    return JSON.parse(await readFile(filePath, 'utf8'));
  } catch {
    return null;
  }
}

async function readCwdFile(sessionDir) {
  const groupCwd = path.join(path.dirname(sessionDir), '.cwd');
  try {
    const text = (await readFile(groupCwd, 'utf8')).trim();
    return text || null;
  } catch {
    return null;
  }
}

async function readHead(filePath, maxBytes) {
  const fh = await open(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const { bytesRead } = await fh.read(buf, 0, maxBytes, 0);
    return buf.toString('utf8', 0, bytesRead);
  } finally {
    await fh.close();
  }
}

async function firstUserLabel(sessionDir) {
  const updatesPath = path.join(sessionDir, 'updates.jsonl');
  let text;
  try {
    text = await readHead(updatesPath, FIRST_LABEL_BYTES);
  } catch {
    return null;
  }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const update = entry.params && entry.params.update;
    if (update && update.sessionUpdate === 'user_message_chunk') {
      const textChunk = update.content && update.content.text;
      if (typeof textChunk === 'string' && textChunk.trim()) return textChunk.trim().slice(0, 120);
    }
  }
  return null;
}

function decodeGroupName(name) {
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}
