// Finds the Superpowers visual companion a live worker started in its worktree.
import fs from 'node:fs';
import http from 'node:http';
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
  if (url.protocol !== 'http:' || (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost')) return null;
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

function refuse(res, status, text) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
  res.end(text);
}

function listenLoopback(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve(server.address().port);
    });
  });
}

export function createCompanionProxies({
  cockpitPort,
  listenImpl = listenLoopback,
  connectImpl = net.connect,
  requestImpl = http.request,
  logImpl = console.warn,
} = {}) {
  const proxies = new Map();
  const pending = new Map();
  const starting = new Map();
  const frameAncestors = `frame-ancestors http://127.0.0.1:${cockpitPort} http://localhost:${cockpitPort}`;

  const log = (msg) => {
    try {
      logImpl?.(msg);
    } catch {}
  };

  function build(attemptId, port, isAllowed) {
    const sockets = new Set();
    const track = (socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      socket.on('error', () => {});
    };
    const entry = { attemptId, port, isAllowed, sockets, server: null, proxyPort: null, closed: false };
    const server = http.createServer();
    entry.server = server;
    server.on('connection', track);

    const hostOk = (host) => host === `127.0.0.1:${entry.proxyPort}` || host === `localhost:${entry.proxyPort}`;
    const originOk = (origin) =>
      origin === `http://127.0.0.1:${entry.proxyPort}` || origin === `http://localhost:${entry.proxyPort}`;
    const allowed = async () => {
      try {
        return Boolean(await entry.isAllowed());
      } catch {
        return false;
      }
    };

    function upstreamHeaders(req) {
      const headers = {};
      for (const [name, value] of Object.entries(req.headers)) headers[name] = value;
      headers.host = `127.0.0.1:${port}`;
      if (req.headers.origin !== undefined) headers.origin = `http://127.0.0.1:${port}`;
      return headers;
    }

    server.on('request', async (req, res) => {
      if (!hostOk(req.headers.host)) return refuse(res, 403, 'Forbidden');
      if (req.headers.origin !== undefined && !originOk(req.headers.origin)) return refuse(res, 403, 'Forbidden');
      if (!(await allowed()) || entry.closed) return refuse(res, 410, 'Companion closed');
      const up = requestImpl({
        host: '127.0.0.1',
        port,
        method: req.method,
        path: req.url,
        headers: upstreamHeaders(req),
        agent: false,
      });
      up.on('socket', track);
      up.on('response', (upRes) => {
        const headers = { ...upRes.headers };
        delete headers['x-frame-options'];
        for (const name of Object.keys(headers)) {
          if (name.toLowerCase() === 'content-security-policy') delete headers[name];
        }
        headers['content-security-policy'] = frameAncestors;
        res.writeHead(upRes.statusCode, upRes.statusMessage, headers);
        upRes.pipe(res);
        upRes.on('error', () => res.destroy());
      });
      up.on('error', () => refuse(res, 502, 'Companion stopped'));
      res.on('close', () => up.destroy());
      req.pipe(up);
    });

    server.on('upgrade', async (req, socket, head) => {
      socket.on('error', () => {});
      const deny = (status, text) => {
        try {
          socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
        } catch {}
        socket.destroy();
      };
      if (!hostOk(req.headers.host)) return deny(403, 'Forbidden');
      if (req.headers.origin === undefined || !originOk(req.headers.origin)) return deny(403, 'Forbidden');
      if (!(await allowed()) || entry.closed) return deny(410, 'Gone');
      let upstream;
      try {
        upstream = connectImpl({ host: '127.0.0.1', port });
      } catch {
        return deny(502, 'Bad Gateway');
      }
      track(upstream);
      upstream.once('error', () => socket.destroy());
      upstream.once('close', () => socket.destroy());
      socket.once('close', () => upstream.destroy());
      const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
      const raw = req.rawHeaders;
      for (let i = 0; i < raw.length; i += 2) {
        const lower = raw[i].toLowerCase();
        let value = raw[i + 1];
        if (lower === 'host') value = `127.0.0.1:${port}`;
        else if (lower === 'origin') value = `http://127.0.0.1:${port}`;
        lines.push(`${raw[i]}: ${value}`);
      }
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head?.length) upstream.write(head);
      socket.pipe(upstream);
      upstream.pipe(socket);
    });

    return entry;
  }

  function destroy(entry) {
    entry.closed = true;
    try {
      entry.server.close();
    } catch {}
    for (const socket of entry.sockets) {
      try {
        socket.destroy();
      } catch {}
    }
    entry.sockets.clear();
  }

  async function open(attemptId, port, isAllowed) {
    const entry = build(attemptId, port, isAllowed);
    starting.set(attemptId, entry);
    try {
      entry.proxyPort = await listenImpl(entry.server);
    } catch (err) {
      destroy(entry);
      log(`companion proxy for ${attemptId} failed to listen: ${err?.message ?? err}`);
      throw err;
    } finally {
      if (starting.get(attemptId) === entry) starting.delete(attemptId);
    }
    if (entry.closed) {
      destroy(entry);
      throw new Error(`companion proxy for ${attemptId} was closed while it opened`);
    }
    proxies.set(attemptId, entry);
    return entry;
  }

  async function ensure(attemptId, { port }, isAllowed) {
    const waiting = pending.get(attemptId);
    if (waiting) await waiting.catch(() => {});
    const existing = proxies.get(attemptId);
    if (existing && existing.port === port && !existing.closed) {
      existing.isAllowed = isAllowed;
      return { proxyPort: existing.proxyPort };
    }
    if (existing) {
      proxies.delete(attemptId);
      destroy(existing);
    }
    const opening = open(attemptId, port, isAllowed);
    pending.set(attemptId, opening);
    try {
      const entry = await opening;
      entry.isAllowed = isAllowed;
      return { proxyPort: entry.proxyPort };
    } finally {
      if (pending.get(attemptId) === opening) pending.delete(attemptId);
    }
  }

  function close(attemptId) {
    const opening = starting.get(attemptId);
    if (opening) opening.closed = true;
    const entry = proxies.get(attemptId);
    if (!entry) return;
    proxies.delete(attemptId);
    destroy(entry);
  }

  function closeAll() {
    for (const id of new Set([...proxies.keys(), ...starting.keys()])) close(id);
  }

  return { ensure, close, closeAll, attempts: () => [...proxies.keys()] };
}
