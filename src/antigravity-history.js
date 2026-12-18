// Resumable session discovery and transcript loading for Antigravity via `agy acp`,
// plus usage totals read from the transcripts agy keeps on disk.
import { createReadStream, readFileSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { antigravityDataDir } from './antigravity-cli.js';
import { spawnAntigravityAgent, killAntigravityProcess } from './antigravity-acp.js';
import { agyUpdateToMessages } from './antigravity-messages.js';
import { coalesceAssistantMessages } from './grok-messages.js';

const PACKAGE_VERSION = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version;

const CLIENT_INFO = { name: 'prompt-cockpit', version: PACKAGE_VERSION };
const ACP_HISTORY_TIMEOUT_MS = 15_000;

// agy acp returns `/D:/Dev/AI/prompt-cockpit` on Windows; normalize to `D:\Dev\AI\prompt-cockpit`.
export function normalizeAgyCwd(rawCwd, platform = process.platform) {
  if (typeof rawCwd !== 'string' || !rawCwd) return '';
  if (platform === 'win32' && /^\/[A-Za-z]:\//.test(rawCwd)) {
    return rawCwd.slice(1).replace(/\//g, '\\');
  }
  return rawCwd;
}

function wireProcessFailure(connection, label) {
  const { client, proc } = connection;
  proc?.on('exit', (code) => {
    const stderr = connection.getStderr?.();
    client.rejectAll(new Error(`${label} exited ${code}${stderr ? `: ${stderr}` : ''}`));
  });
  proc?.on('error', (err) => {
    client.rejectAll(err);
  });
}

export async function listAntigravitySessions({
  connectImpl = spawnAntigravityAgent,
  killImpl = killAntigravityProcess,
  cwd = tmpdir(),
  timeoutMs = ACP_HISTORY_TIMEOUT_MS,
} = {}) {
  const connection = connectImpl({ cwd });
  wireProcessFailure(connection, 'listAntigravitySessions');
  try {
    await connection.client.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: CLIENT_INFO,
    }, { timeoutMs });
    const res = await connection.client.request('session/list', {}, { timeoutMs });
    const sessions = Array.isArray(res?.sessions) ? res.sessions : [];
    return sessions
      .filter((s) => s && typeof s.sessionId === 'string' && s.sessionId)
      .map((s) => ({
        sessionId: s.sessionId,
        cwd: normalizeAgyCwd(s.cwd),
        label: (typeof s.title === 'string' && s.title.trim()) ? s.title.trim() : s.sessionId,
        mtimeMs: s.updatedAt ? Date.parse(s.updatedAt) || 0 : 0,
        provider: 'antigravity',
      }))
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
  } catch {
    return [];
  } finally {
    connection.client.rejectAll(new Error('listAntigravitySessions closed'));
    try { killImpl(connection.proc); } catch { /* already gone */ }
  }
}

export async function fetchAntigravitySessionHistory(sessionId, cwd, {
  connectImpl = spawnAntigravityAgent,
  killImpl = killAntigravityProcess,
  timeoutMs = ACP_HISTORY_TIMEOUT_MS,
} = {}) {
  if (!sessionId) return [];
  const connection = connectImpl({ cwd: cwd || tmpdir() });
  wireProcessFailure(connection, 'fetchAntigravitySessionHistory');
  const replayedUpdates = [];
  let loadedModel = null;

  connection.client.onNotification((method, params) => {
    if (method !== 'session/update') return;
    const update = params?.update || (params?.sessionUpdate ? params : null);
    if (update) replayedUpdates.push(update);
  });

  try {
    await connection.client.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: CLIENT_INFO,
    }, { timeoutMs });
    const loaded = await connection.client.request('session/load', {
      sessionId,
      cwd: cwd || tmpdir(),
      mcpServers: [],
    }, { timeoutMs });
    loadedModel = loaded?.models?.currentModelId || null;
    await connection.client.request('session/close', { sessionId }, { timeoutMs: 3000 }).catch(() => {});
  } finally {
    connection.client.rejectAll(new Error('fetchAntigravitySessionHistory closed'));
    try { killImpl(connection.proc); } catch { /* already gone */ }
  }

  const messages = [];
  for (const update of replayedUpdates) {
    messages.push(...agyUpdateToMessages(update, sessionId, { model: loadedModel }));
  }
  return coalesceAssistantMessages(messages);
}

// One transcript per conversation, subagent conversations included.
export async function listAllAntigravityTranscripts(dataDir = antigravityDataDir()) {
  const brain = path.join(dataDir, 'brain');
  let entries;
  try {
    entries = await readdir(brain, { withFileTypes: true });
  } catch {
    return [];
  }
  const files = await Promise.all(entries.filter((entry) => entry.isDirectory()).map(async (entry) => {
    const filePath = path.join(brain, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
    try {
      return { filePath, mtimeMs: (await stat(filePath)).mtimeMs };
    } catch {
      return null; // conversation closed before its first turn
    }
  }));
  return files.filter(Boolean);
}

// One row per model request: the entries carrying token counts. Their
// `input_tokens` already excludes the cached part.
export async function scanAntigravityUsageFile(filePath) {
  const rows = [];
  let firstTs = null;
  let lastTs = null;
  try {
    for await (const line of createInterface({ input: createReadStream(filePath, { encoding: 'utf8' }) })) {
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      const ts = Date.parse(entry.created_at);
      if (Number.isFinite(ts)) {
        if (firstTs == null || ts < firstTs) firstTs = ts;
        if (lastTs == null || ts > lastTs) lastTs = ts;
      }
      if (entry.input_tokens === undefined && entry.output_tokens === undefined) continue;
      rows.push({
        ts: Number.isFinite(ts) ? ts : null,
        model: entry.model || null,
        usage: {
          input_tokens: entry.input_tokens || 0,
          output_tokens: entry.output_tokens || 0,
          cache_read_input_tokens: entry.cache_read_tokens || 0,
        },
      });
    }
  } catch {
    // Unreadable mid-stream: keep what was parsed.
  }
  return { rows, firstTs, lastTs };
}
