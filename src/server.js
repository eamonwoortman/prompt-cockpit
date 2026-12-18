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
import { getChildTracker } from './child-tracker.js';
import { createShutdown } from './shutdown.js';
import { registerAutopilotRoutes } from './routes/autopilot.js';
import { createAutopilotStore } from './autopilot-store.js';
import { createAutopilotLog } from './autopilot-log.js';
import { createAutopilot } from './autopilot.js';
import { wireAutopilot } from './autopilot-wiring.js';
import { createProviderCooldowns } from './provider-cooldowns.js';
import { registerNotificationRoutes } from './routes/notifications.js';
import { registerSuperagentRoutes } from './routes/superagent.js';
import { createSuperagentHost } from './superagent-host.js';
import { wireSuperagent } from './superagent-wiring.js';
import { attachSocket } from './ws-input.js';
import { BodyTooLargeError, InvalidJsonError, MAX_BODY_BYTES, respondJson } from './http-utils.js';
import { listClaudeModels } from './claude-models.js';
import { updateReport } from './update-check.js';
import { closeCodexAppServerManager } from './codex-app-server.js';

const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT) || 4317;
const ALLOWED_ORIGINS = new Set([`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`]);
const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);

// Process ownership for the Grok/Codex CLIs (child-tracker.js). Exported so
// the auto-pilot supervisor can register its heartbeat stop via
// shutdown.onBeforeClose, and so a test can drive teardown directly.
const tracker = getChildTracker();
const shutdown = createShutdown({ registry, tracker });
// The shared Codex app-server is told to close once every session has, ahead
// of the grace and force-kill pass that would otherwise be its only stop.
shutdown.onAfterClose(() => closeCodexAppServerManager());

const autopilotStore = createAutopilotStore();
const autopilotLog = createAutopilotLog();
// One store per process; wireAutopilot owns load(). Writes queued before it
// runs wait for it (provider-cooldowns.js's enqueue).
const cooldowns = createProviderCooldowns();
// Pilots always run on a provider's default account, so a limit on another
// account (a second Claude subscription) must not hold them back.
registry.addRateLimitListener(({ provider, subscription, rateLimitHit }) => {
  if (subscription && subscription !== 'default') return;
  (rateLimitHit ? cooldowns.record(provider, rateLimitHit) : cooldowns.clear(provider))
    .catch((err) => console.error('provider cooldown write failed:', err));
});
const autopilot = createAutopilot({ registry, store: autopilotStore, log: autopilotLog, tracker, cooldowns, isHiddenTarget });
const isPilotOwned = (sessionId) => autopilot.status().some((run) => run.sessionId === sessionId);
// Constructed `off`, with no side effects; wireSuperagent's init() in the
// listen callback is what takes the lock and starts the supervisor.
const superagentHost = createSuperagentHost({ registry, port: PORT, isHiddenTarget });
// Either supervisor's sessions can be attached to from the bell; only the
// superagent's are gated (a pilot's keep their current behaviour): watch only,
// or live with an allowlist while the user chats in a live attempt.
const isSupervisorOwned = (sessionId) => isPilotOwned(sessionId) || superagentHost.ownsSession(sessionId);
const sessionPolicy = (sessionId) => {
  if (!superagentHost.ownsSession(sessionId)) return 'normal';
  return superagentHost.isLiveChat(sessionId) ? 'live' : 'watch-only';
};

const router = createRouter();
// ORDER MATTERS: registerSessionRoutes must come before
// registerSessionActionRoutes, whose any('/api/sessions/:id/:action')
// catch-all would otherwise swallow GET /api/sessions/:id/attach-token.
registerSessionRoutes(router, { isSupervisorOwned, sessionPolicy });
registerHistoryRoutes(router);
registerMcpRoutes(router);
registerSystemRoutes(router);
registerAutopilotRoutes(router, { store: autopilotStore, log: autopilotLog, supervisor: autopilot, registry,
  recentSuperagentFolders: async () => (await superagentHost.read((s) => s.promptHistory().then((h) => h.folders))) ?? [],
});
registerSuperagentRoutes(router, { host: superagentHost, registry, retrospective: { seedDefaults: seedSessionDefaults } });
registerNotificationRoutes(router, { autopilot, host: superagentHost });
registerSessionActionRoutes(router, { sessionPolicy, companionForSession: (id) => superagentHost.companionForSession(id) });

const server = createServer((req, res) => {
  handleRequest(req, res).catch((err) => {
    if (err instanceof BodyTooLargeError) {
      if (!res.headersSent) res.writeHead(413, { 'content-type': 'text/plain' });
      return res.end('request body too large');
    }
    // A route that does not catch its own malformed body still answers 400.
    if (err instanceof InvalidJsonError) {
      if (!res.headersSent) return respondJson(res, 400, { error: err.message });
      return res.end();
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
// the CSP can be strict. The one exception is frame-src: the visual companion
// is framed from its own loopback proxy (src/superagent/companion.js), whose
// port is ephemeral and only known after the page has loaded, hence the
// wildcard port. Doesn't replace the Origin/Host check above - a compliant
// browser honors these; isSpoofedRequest is what actually stops a request
// from reaching a handler.
function applySecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Content-Security-Policy',
    `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' ws://127.0.0.1:${PORT} ws://localhost:${PORT}; frame-src 'self' http://127.0.0.1:* http://localhost:*; frame-ancestors 'none'`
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
  attachSocket({ id, ws, since, registry, sessionPolicy });
});

registry.setChainRunner(chainRunner); // chain.js imports the registry, so it is injected rather than imported back
registry.setHiddenTargetCheck(isHiddenTarget);

export { server, PORT, HOST, seedSessionDefaults, shutdown, tracker, autopilot, cooldowns, superagentHost };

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

// Upper bound on the whole teardown. Without one, Ctrl-C has no worst case a
// user can rely on: today it is bounded but unpleasant (tracker.settled()'s
// probe timeout plus the grace period), and the auto-pilot supervisor's own
// shutdown.onBeforeClose hook (autopilot.stop()) adds its own bounded wait
// rather than an unbounded one. Comfortably above grace (3s) + killTracked's
// verify budget (1.5s) + autopilot.stop()'s STOP_TICK_DEADLINE_MS (2s) +
// superagent host.stop()'s HOST_STOP_DEADLINE_MS (2.5s), shared with
// host.afterClose() - 9s in all.
const FORCE_EXIT_MS = 10000;

if (isMain) {
  let exiting = false;

  // Exits once, through shutdown(), whichever route got us here.
  async function exitVia(reason) {
    // A second Ctrl-C is an escape hatch, not a no-op. shutdown.run() is
    // idempotent, so joining the first teardown changes nothing when that
    // teardown is the thing that is wedged. Raw mode is already off by then,
    // so the terminal survives this path too.
    if (exiting) {
      console.error('second interrupt - exiting now. Any CLI still running has to be killed by hand.');
      process.exit(1);
    }
    exiting = true;

    // Leaving the terminal in raw mode makes the shell unusable afterwards -
    // and this has to happen BEFORE the await, not after, or a slow teardown
    // leaves the user with a dead prompt for seconds. pause() is inside the
    // try with setRawMode: a throw from it used to escape exitVia entirely,
    // which on the signal paths below became an unhandled rejection - and in
    // Node 20 that terminates the process without running the teardown, on
    // the one path that must never fail.
    if (process.stdin.isTTY) {
      try {
        process.stdin.setRawMode(false);
        process.stdin.pause();
      } catch { /* not a TTY any more */ }
    }

    // .unref() so the watchdog alone never holds the process open: if the
    // event loop empties first we exit anyway, which is the same outcome.
    const watchdog = setTimeout(() => {
      console.error(`teardown did not finish within ${FORCE_EXIT_MS}ms - exiting anyway. Check for surviving CLI processes.`);
      process.exit(1);
    }, FORCE_EXIT_MS);
    watchdog.unref();

    let failed = false;
    try {
      await shutdown.run(reason);
    } catch (err) {
      failed = true;
      console.error(`shutdown failed: ${String(err?.message || err)}`);
    }
    clearTimeout(watchdog);
    // Non-zero on a failed teardown, so a wrapper script can tell the
    // difference instead of reading every clean exit into a broken one.
    process.exit(failed ? 1 : 0);
  }

  // Every fire-and-forget exit route goes through this rather than calling
  // exitVia() bare. A rejection escaping exitVia would otherwise be an
  // unhandled rejection, and Node 20 terminates the process on those WITHOUT
  // finishing the teardown - the exact failure this whole path exists to
  // prevent. Exit anyway, non-zero, so a wrapper script can tell a broken
  // teardown from a clean one.
  function exitNow(reason) {
    exitVia(reason).catch((err) => {
      console.error(`shutdown failed hard: ${String(err?.message || err)}`);
      process.exit(1);
    });
  }

  // SIGTERM is not meaningfully deliverable on Windows; SIGBREAK is the
  // closer analogue (Ctrl+Break, and what a console-window close sends).
  // SIGINT is still registered because setRawMode(true) below only suppresses
  // OS SIGINT delivery while stdin IS a TTY - piped/service invocations get
  // the real signal.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK']) {
    process.on(signal, () => { exitNow(signal); });
  }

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
    // Anything still in runtime.json belongs to a cockpit process that died
    // without running shutdown(). Reaping AFTER listen() succeeds is what
    // makes a second `npm start` on the same port harmless: it dies on
    // EADDRINUSE before it can touch another instance's PIDs, rather than
    // relying on the crash beating the kill by a second. (Entries owned by a
    // cockpit that is still alive are skipped regardless - see child-tracker.)
    // wireAutopilot (src/autopilot-wiring.js) also registers the shutdown
    // hooks that stop/drain the heartbeat - done here, inside this callback,
    // rather than at module load, so importing this file never starts a real
    // heartbeat or touches ~/.prompt-cockpit on its own (a 15-second interval
    // would also keep a test runner's event loop alive).
    wireAutopilot({ shutdown, autopilot, tracker, cooldowns });
    // Same reason, plus the owner lock: a second `npm start` on a taken port
    // must die on EADDRINUSE before it contends for it. Never rejects.
    wireSuperagent({ shutdown, host: superagentHost });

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
        // With raw mode on, this is the only Ctrl-C the process ever sees.
        if (key && key.ctrl && key.name === 'c') {
          exitNow('keypress-ctrl-c');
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
