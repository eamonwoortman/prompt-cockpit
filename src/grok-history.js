// Read a Grok session's updates.jsonl and turn it into the same sdk:message
// list fetchSessionHistory() returns for Claude.
import { createReadStream, existsSync, readFileSync, readdirSync } from 'node:fs';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { grokSessionsRoot } from './grok-launcher.js';
import { acpUpdateToMessages, coalesceAssistantMessages, usageFromUpdate } from './grok-messages.js';
import { isSafeSessionId } from './safe-id.js';

const MAX_LINES = 50_000;

function entryTimestampMs(entry) {
  const meta = entry?.params?._meta?.agentTimestampMs ?? entry?.params?.update?._meta?.agentTimestampMs;
  const metaNum = Number(meta);
  if (Number.isFinite(metaNum) && metaNum > 0) return metaNum;
  const raw = entry?.timestamp;
  if (typeof raw === 'string') {
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : null;
  }
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return null;
  return num < 1e12 ? num * 1000 : num;
}

function modelFromTurn(update, fallback) {
  const keys = update?.usage?.modelUsage && typeof update.usage.modelUsage === 'object'
    ? Object.keys(update.usage.modelUsage)
    : [];
  return keys[0] || update?._meta?.modelId || fallback || null;
}

function modelFromSummary(summaryPath) {
  try {
    const summary = JSON.parse(readFileSync(summaryPath, 'utf8'));
    return summary.current_model_id || null;
  } catch {
    return null;
  }
}

// One usage row per turn_completed, same shape scanSessionFile produces for
// Claude JSONL, so Settings > Stats can merge both providers.
export async function scanGrokUsageFile(filePath, { summaryPath } = {}) {
  const rows = [];
  let firstTs = null;
  let lastTs = null;
  const fallbackModel = summaryPath ? modelFromSummary(summaryPath) : modelFromSummary(path.join(path.dirname(filePath), 'summary.json'));
  let rl;
  try {
    rl = createInterface({ input: createReadStream(filePath, { encoding: 'utf8' }) });
  } catch {
    return { rows, firstTs, lastTs };
  }
  try {
    for await (const line of rl) {
      if (!line) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      const ts = entryTimestampMs(entry);
      if (ts != null) {
        if (firstTs == null || ts < firstTs) firstTs = ts;
        if (lastTs == null || ts > lastTs) lastTs = ts;
      }
      const update = entry.params?.update;
      if (update?.sessionUpdate !== 'turn_completed') continue;
      const usage = usageFromUpdate(update);
      if (!usage) continue;
      rows.push({ ts, model: modelFromTurn(update, fallbackModel), usage });
    }
  } catch {
    // Truncated/unreadable file mid-stream - keep whatever was parsed.
  }
  return { rows, firstTs, lastTs };
}

export async function fetchGrokSessionHistory(sessionId, cwd, sessionsDir = grokSessionsRoot()) {
  const sessionDir = findSessionDir(sessionId, cwd, sessionsDir);
  if (!sessionDir) throw new Error(`unknown grok session: ${sessionId}`);
  const updatesPath = path.join(sessionDir, 'updates.jsonl');
  if (!existsSync(updatesPath)) return [];

  const fallbackModel = modelFromSummary(path.join(sessionDir, 'summary.json'));
  const messages = [];
  const rl = createInterface({ input: createReadStream(updatesPath, { encoding: 'utf8' }) });
  let lines = 0;
  try {
    for await (const line of rl) {
      lines += 1;
      if (lines > MAX_LINES) break;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      const update = entry.params && entry.params.update;
      if (!update) continue;
      const model = modelFromTurn(update, entry.params?._meta?.modelId || fallbackModel);
      messages.push(...acpUpdateToMessages(update, sessionId, { model }));
    }
  } finally {
    rl.close();
  }
  return coalesceAssistantMessages(messages);
}

// Session ids are directory names under ~/.grok/sessions/<cwd>/. Reject
// anything that is not a single path segment so a crafted resume/history
// id cannot walk out of the sessions root. Moved to safe-id.js so the
// Claude-side history/transcript code can share the same guard; re-exported
// here so existing imports of isSafeSessionId from this module still work.
export { isSafeSessionId };

export function findSessionDir(sessionId, cwd, sessionsDir = grokSessionsRoot()) {
  if (!isSafeSessionId(sessionId)) return null;
  if (cwd) {
    for (const encoded of encodeCwdCandidates(cwd)) {
      const direct = path.join(sessionsDir, encoded, sessionId);
      if (existsSync(path.join(direct, 'summary.json'))) return direct;
    }
  }
  if (!existsSync(sessionsDir)) return null;
  let groups;
  try {
    groups = readdirSync(sessionsDir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const group of groups) {
    if (!group.isDirectory()) continue;
    const candidate = path.join(sessionsDir, group.name, sessionId);
    if (existsSync(path.join(candidate, 'summary.json'))) return candidate;
  }
  return null;
}

function encodeCwdCandidates(cwd) {
  const variants = [cwd];
  if (cwd.includes('/')) variants.push(cwd.replace(/\//g, '\\'));
  if (cwd.includes('\\')) variants.push(cwd.replace(/\\/g, '/'));
  return [...new Set(variants.map((v) => encodeURIComponent(v)))];
}
