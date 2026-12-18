// HTTP + ws, bound to 127.0.0.1. Origin validation and a per-session
// token are both required - a websocket doesn't enforce same-origin, so
// 127.0.0.1 binding alone isn't auth. Route handlers live in
// src/routes/*; this file keeps only the raw http server, the spoof
// check every request goes through first, static fallback, and ws wiring.
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { WebSocketServer } from 'ws';

import * as registry from './session-registry.js';
import { chainRunner } from './chain.js';
import { isHiddenTarget } from './hidden-accounts.js';
import { createRouter } from './router.js';
import { registerSessionRoutes, seedSessionDefaults } from './routes/sessions.js';
import { registerHistoryRoutes } from './routes/history.js';
import { registerSystemRoutes } from './routes/system.js';
import { registerSessionActionRoutes } from './routes/session-actions.js';
import { registerMcpRoutes } from './routes/mcp.js';
import { setCockpitBaseUrl } from './cockpit-endpoint.js';
import { serveStatic } from './static-files.js';
import { checkOperatorToken, getOperatorToken } from './operator-auth.js';
import { BodyTooLargeError, MAX_BODY_BYTES } from './http-utils.js';
import { listClaudeModels } from './claude-models.js';
import { updateReport } from './update-check.js';
import { closeCodexAppServerManager } from './codex-app-server.js';

const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT) || 4317;
const ALLOWED_ORIGINS = new Set([`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`]);
const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);

const router = createRouter();
registerSessionRoutes(router);
registerHistoryRoutes(router);
registerMcpRoutes(router);
registerSystemRoutes(router);
registerSessionActionRoutes(router);

const server = createServer((req, res) => {
  handleRequest(req, res).catch((err) => {
    if (err instanceof BodyTooLargeError) {
      if (!res.headersSent) res.writeHead(413, { 'content-type': 'text/plain' });
      return res.end('request body too large');
    }
    console.error('request error:', err);
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' });
    res.end('internal error');
  });
});

// Every plain HTTP /api/* route is reachable by any page's cross-origin
// fetch, so Host is checked alongside Origin: DNS rebinding makes the
// attacker's domain resolve to 127.0.0.1, so Origin alone would read as
// the page's real origin, but Host would still read as the attacker's
// domain - which is what catches it. Origin may be absent; Host may not.
function isSpoofedRequest(req) {
  if (!ALLOWED_HOSTS.has(req.headers.host)) return true;
  const origin = req.headers.origin;
  if (origin && !ALLOWED_ORIGINS.has(origin)) return true;
  return false;
}

// This app has no inline scripts/styles and loads nothing cross-origin, so
// the CSP can be strict. Doesn't replace the Origin/Host check above - a
// compliant browser honors these; isSpoofedRequest is what actually stops
// a request from reaching a handler.
function applySecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Content-Security-Policy',
    `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' ws://127.0.0.1:${PORT} ws://localhost:${PORT}; frame-ancestors 'none'`
  );
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
}

async function handleRequest(req, res) {
  applySecurityHeaders(res);
  if (isSpoofedRequest(req)) {
    res.writeHead(403, { 'content-type': 'text/plain' });
    return res.end('forbidden');
  }

  const url = new URL(req.url, `http://${req.headers.host}`);
  // Operator token is the process credential (see operator-auth.js).
  // Session tokens still gate /api/sessions/:id/*; this is the layer those
  // token-free routes (browse, spawn, history, handshake) were missing.
  // Static files stay Origin/Host only so the shell can load and then
  // send the header (or `?op=` from the console URL).
  if (url.pathname.startsWith('/api/') && !checkOperatorToken(req, url)) {
    res.writeHead(401, { 'content-type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ error: 'invalid or missing operator token' }));
  }
  const handled = await router.handle(req, res, url);
  if (handled) return;
  return serveStatic(req, res, url);
}

// --- websocket -------------------------------------------------------------

// maxPayload matches readJsonBody's own HTTP body cap - the ws transport was
// otherwise unbounded (ws's own default is 100 MB) while HTTP already had a
// 1 MB ceiling (2026-09-02 review). A frame over this size closes the
// socket with code 1009 (message too big) rather than buffering it.
const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_BODY_BYTES });

server.on('upgrade', (req, socket, head) => {
  // Host, not just Origin - see isSpoofedRequest's comment on why Origin
  // alone doesn't survive DNS rebinding. A missing Origin is rejected here
  // (unlike the plain-HTTP check), since a real browser's ws handshake
  // always sends one.
  if (!ALLOWED_HOSTS.has(req.headers.host)) {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    socket.destroy();
    return;
  }
  const origin = req.headers.origin;
  if (!origin || !ALLOWED_ORIGINS.has(origin)) {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    socket.destroy();
    return;
  }

  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host}`);
  } catch {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
    socket.destroy();
    return;
  }
  if (url.pathname !== '/ws') {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
    return;
  }

  if (!checkOperatorToken(req, url)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }

  const id = url.searchParams.get('id');
  const token = url.searchParams.get('token');
  if (!id || !registry.checkToken(id, token)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }
  // Reconnect: a client that already rendered up to some seq sends
  // it back here so attachClient() can send just the delta instead of
  // re-rendering the whole visible transcript. Absent/invalid - including
  // the very first connect, which has nothing to resume from - is a full
  // replay, same as always.
  const sinceParam = url.searchParams.get('since');
  const since = sinceParam && Number.isFinite(Number(sinceParam)) ? Number(sinceParam) : 0;

  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, req, id, since);
  });
});

wss.on('connection', (ws, req, id, since) => {
  registry.attachClient(id, ws, since);

  // ws's Receiver emits 'error' when a frame exceeds maxPayload; an
  // EventEmitter throws an unhandled 'error' as an uncaught exception if
  // nothing listens for it, which would crash the process on the very
  // oversized-message case maxPayload is meant to guard against. The
  // socket is already gone by the time this fires, so just swallow it.
  ws.on('error', (err) => {
    console.error(`ws error for ${id}:`, err.message || err);
  });

  ws.on('message', (raw) => {
    let payload;
    try {
      payload = JSON.parse(raw.toString('utf8'));
    } catch {
      return;
    }
    if (!payload || typeof payload !== 'object') return;
    // Presence (presence.js): real interaction pings from a focused tab, and
    // the manual away switch. Both feed overnight chaining's away-or-here rule.
    if (payload.type === 'presence') registry.markPresence();
    if (payload.type === 'away' && typeof payload.value === 'boolean') registry.setAway(payload.value);
    if (payload.type === 'input' && typeof payload.text === 'string' && payload.text.length > 0) {
      registry.sendInput(id, payload.text).catch((err) => {
        console.error(`sendInput failed for ${id}:`, err);
      });
    }
    // Queue pane mutations - same ws channel as 'input' rather
    // than a REST round trip: these are live edits to messages already sent
    // down this same socket, so there's no meaningful "queue-remove before
    // the socket that queued it is even open" case to support.
    if (payload.type === 'queue-remove' && typeof payload.queueId === 'string') {
      registry.removeQueued(id, payload.queueId).catch((err) => {
        console.error(`removeQueued failed for ${id}:`, err);
      });
    }
    if (payload.type === 'queue-reorder' && Array.isArray(payload.queueIds)) {
      registry.reorderQueue(id, payload.queueIds).catch((err) => {
        console.error(`reorderQueue failed for ${id}:`, err);
      });
    }
    if (payload.type === 'queue-send-now' && typeof payload.queueId === 'string') {
      registry.sendNow(id, payload.queueId).catch((err) => {
        console.error(`sendNow failed for ${id}:`, err);
      });
    }
    // Cross-session delegation (`/ask <Name>: <text>`). Errors (unknown
    // name, self-delegation, cross-cwd) are synchronous throws from
    // delegateTask, sent back on this socket only, not broadcast.
    if (payload.type === 'delegate' && typeof payload.targetName === 'string' && typeof payload.text === 'string' && payload.text.length > 0) {
      try {
        registry.delegateTask(id, payload.targetName, payload.text);
      } catch (err) {
        if (ws.readyState === ws.OPEN) {
          try {
            ws.send(JSON.stringify({ type: 'cockpit:delegate-error', targetName: payload.targetName, error: String(err.message || err) }));
          } catch {
            // socket closed or broken mid-send
          }
        }
      }
    }
  });

  ws.on('close', () => {
    registry.detachClient(id, ws);
  });
});

registry.setChainRunner(chainRunner); // chain.js imports the registry, so it is injected rather than imported back
registry.setHiddenTargetCheck(isHiddenTarget);

const SHUTDOWN_TIMEOUT_MS = 3000;

/**
 * Builds an idempotent shutdown handler that closes active sessions, shared
 * provider managers, WebSocket clients, and the HTTP server before exiting,
 * with an unref'd safety timer so a wedged connection cannot hang shutdown.
 */
export function createShutdownHandler({
  closeSessions = registry.closeAllSessions,
  closeManagers = () => closeCodexAppServerManager(),
  wss: wsServer = wss,
  server: httpServer = server,
  exit = (code) => process.exit(code),
  timeoutMs = SHUTDOWN_TIMEOUT_MS,
  onBeforeExit = null,
} = {}) {
  let shuttingDown = false;
  let exitTimer = null;

  function finish(code = 0) {
    if (exitTimer) {
      clearTimeout(exitTimer);
      exitTimer = null;
    }
    try {
      onBeforeExit?.();
    } catch {
      // Best-effort cleanup (e.g. restoring TTY raw mode) before exiting.
    }
    exit(code);
  }

  return function shutdown() {
    if (shuttingDown) return false;
    shuttingDown = true;

    exitTimer = setTimeout(() => {
      finish(0);
    }, timeoutMs);
    exitTimer.unref?.();

    try {
      closeSessions?.();
    } catch (err) {
      console.error('Error closing sessions during shutdown:', err);
    }

    try {
      closeManagers?.();
    } catch (err) {
      console.error('Error closing provider managers during shutdown:', err);
    }

    if (wsServer?.clients) {
      for (const client of wsServer.clients) {
        try {
          if (typeof client.terminate === 'function') client.terminate();
          else client.close?.();
        } catch {
          // Socket may already be closed.
        }
      }
    }
    try {
      wsServer?.close?.(() => {});
    } catch {
      // Best-effort ws server close.
    }

    if (!httpServer || typeof httpServer.close !== 'function') {
      finish(0);
      return true;
    }

    try {
      httpServer.close(() => {
        finish(0);
      });
      httpServer.closeAllConnections?.();
    } catch {
      finish(0);
    }
    return true;
  };
}

export { server, PORT, HOST, seedSessionDefaults };

// Only auto-listen when run directly (`node src/server.js`), not when
// imported by tests - lets tests bind an ephemeral port and drive the same
// Origin/token checks without a second process.
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
function copyToClipboard(text) {
  const platform = process.platform;
  const cmd =
    platform === 'darwin' ? 'pbcopy' :
    platform === 'win32' ? 'clip' :
    'xclip -selection clipboard';
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, { shell: true, stdio: ['pipe', 'ignore', 'ignore'] });
    child.on('error', reject);
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} exited ${code}`))));
    child.stdin.end(text);
  });
}

if (isMain) {
  const shutdown = createShutdownHandler({
    onBeforeExit: () => {
      if (process.stdin.isTTY) {
        process.stdin.setRawMode?.(false);
        process.stdin.pause?.();
      }
    },
  });
  process.on('SIGINT', () => shutdown());
  process.on('SIGTERM', () => shutdown());

  // Warms listClaudeModels()'s in-memory cache at process start instead of
  // on the first browser tab's launcher open - it spawns a throwaway CLI
  // process (see claude-models.js), so this moves that one-time latency to
  // `npm start` instead of the first person who opens the launcher. Errors
  // are swallowed: the /api/providers/claude/models route retries the same
  // call lazily, so a failure here just means no warm cache yet.
  listClaudeModels().catch((err) => {
    console.error(`Claude model catalog warm-up failed (will retry on first request): ${err.message || err}`);
  });

  server.listen(PORT, HOST, () => {
    setCockpitBaseUrl(`http://${HOST}:${PORT}`);
    const op = getOperatorToken();
    const url = `http://${HOST}:${PORT}/?op=${op}`;
    console.log(`prompt-cockpit listening on ${url}`);

    if (process.stdin.isTTY) {
      console.log('Press c to copy the URL to clipboard.');
      console.log('Press v to check for updates from here.');
      let checking = false;
      readline.emitKeypressEvents(process.stdin);
      process.stdin.setRawMode(true);
      process.stdin.resume();
      process.stdin.on('keypress', (str, key) => {
        if (key && key.ctrl && key.name === 'c') {
          shutdown();
          return;
        }
        if (str === 'v' && !checking) {
          checking = true;
          console.log('Checking for updates...');
          updateReport()
            .then((lines) => console.log(lines.join('\n')))
            .finally(() => { checking = false; });
        }
        if (str === 'c') {
          copyToClipboard(url)
            .then(() => console.log('Copied!'))
            .catch((err) => console.error(`Could not copy to clipboard: ${err.message}`));
        }
      });
    }
  });
}
