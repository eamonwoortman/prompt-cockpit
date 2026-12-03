// Finds the Superpowers visual companion a live worker started in its worktree.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const PROBE_TIMEOUT_MS = 500;
const PROBE_CACHE_MS = 5000;
const KEY_PATTERN = /^[0-9a-f]{32,}$/i;
const loggedWorktrees = new Set();

export function createProbe({ connectImpl = net.connect, timeoutMs = PROBE_TIMEOUT_MS, now = Date.now } = {}) {
  const cache = new Map();
  return function probe(port) {
    const hit = cache.get(port);
    if (hit && now() - hit.at < PROBE_CACHE_MS) return Promise.resolve(hit.ok);
    return new Promise((resolve) => {
      let settled = false;
      let socket = null;
      const done = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cache.set(port, { ok, at: now() });
        try {
          socket?.destroy();
        } catch {}
        resolve(ok);
      };
      const timer = setTimeout(() => done(false), timeoutMs);
      try {
        socket = connectImpl({ host: '127.0.0.1', port });
        socket.once('connect', () => done(true));
        socket.once('error', () => done(false));
      } catch {
        done(false);
      }
    });
  };
}

export const probePort = createProbe();

function parseInfo(text) {
  let info;
  try {
    info = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    return null;
  }
  if (info === null || typeof info !== 'object') return null;
  if (info.type !== 'server-started') return null;
  if (info.host !== '127.0.0.1' && info.host !== 'localhost') return null;
  const { port } = info;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  let url;
  try {
    url = new URL(info.url);
  } catch {
    return null;
  }
  if (Number(url.port) !== port) return null;
  const key = url.searchParams.get('key');
  if (key === null || !KEY_PATTERN.test(key)) return null;
  return { port, key, url: info.url };
}

async function mtimeOf(fsImpl, file) {
  try {
    return (await fsImpl.stat(file)).mtimeMs;
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return null;
    throw err;
  }
}

export async function findCompanion({ worktree, since, fsImpl = fs.promises, probe = probePort, logImpl = console.warn } = {}) {
  try {
    const root = path.join(worktree, '.superpowers', 'brainstorm');
    let names;
    try {
      names = await fsImpl.readdir(root);
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return null;
      throw err;
    }
    const sinceMs = typeof since === 'number' ? since : Date.parse(since ?? '') || 0;
    let best = null;
    for (const name of names) {
      const state = path.join(root, name, 'state');
      const infoFile = path.join(state, 'server-info');
      const info = await mtimeOf(fsImpl, infoFile);
      const stopped = await mtimeOf(fsImpl, path.join(state, 'server-stopped'));
      const newest = Math.max(info ?? -Infinity, stopped ?? -Infinity);
      if (newest === -Infinity || newest < sinceMs) continue;
      if (best === null || newest > best.newest) {
        best = { newest, infoFile, running: info !== null && (stopped === null || info >= stopped) };
      }
    }
    if (best === null) return null;
    if (!best.running) return { state: 'stopped' };
    let parsed;
    try {
      parsed = parseInfo(await fsImpl.readFile(best.infoFile, 'utf8'));
    } catch (err) {
      if (err?.code === 'ENOENT') return { state: 'stopped' };
      throw err;
    }
    if (parsed === null) return { state: 'stopped' };
    if (!(await probe(parsed.port))) return { state: 'stopped' };
    return { state: 'running', port: parsed.port, key: parsed.key, url: parsed.url };
  } catch (err) {
    if (!loggedWorktrees.has(worktree)) {
      loggedWorktrees.add(worktree);
      try {
        logImpl?.(`companion lookup failed for ${worktree}: ${err?.message ?? err}`);
      } catch {}
    }
    return null;
  }
}
