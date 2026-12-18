// Shared JSON-RPC client for `codex app-server`. One app-server process can
// host many threads, so Cockpit sessions subscribe to this manager instead of
// spawning one Codex process per browser tab.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { access, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { getChildTracker, signalCliGroup, spawnCliOptions } from './child-tracker.js';

const REQUEST_TIMEOUT_MS = 20 * 60 * 1000;
const INITIALIZE_TIMEOUT_MS = 30 * 1000;
const PACKAGE_VERSION = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version;
const CLIENT_INFO = {
  name: 'prompt_cockpit',
  title: 'Prompt Cockpit',
  version: PACKAGE_VERSION,
};

function pathCandidates(pathVar, home, win) {
  const installDir = path.join(home, '.codex', 'bin');
  const dirs = [...String(pathVar || '').split(path.delimiter), installDir].filter(Boolean);
  const names = win ? ['codex.exe', 'codex.cmd', 'codex.bat'] : ['codex'];
  // An npm shim in an earlier PATH directory takes precedence over a later executable.
  return dirs.flatMap((dir) => names.map((name) => path.join(dir, name)));
}

function explicitBinCandidates(envBin, win) {
  if (!envBin || !win || path.extname(envBin)) return envBin ? [envBin] : [];
  // npm's global bin directory contains an extensionless POSIX shell shim
  // beside the Windows launchers. CODEX_BIN commonly gets copied from
  // `which codex` as that extensionless path, so prefer its executable
  // Windows siblings automatically.
  return [`${envBin}.exe`, `${envBin}.cmd`, `${envBin}.bat`, envBin];
}

async function firstAccessible(candidates, accessImpl = access) {
  for (const candidate of candidates) {
    try {
      await accessImpl(candidate);
      return candidate;
    } catch {
      // Keep looking. Missing candidates are the normal optional-provider case.
    }
  }
  return null;
}

export function resolveCodexBin({
  platform = process.platform,
  pathVar = process.env.PATH,
  envBin = process.env.CODEX_BIN,
  home = homedir(),
} = {}) {
  const win = platform === 'win32';
  if (envBin) return explicitBinCandidates(envBin, win).find((candidate) => existsSync(candidate)) || envBin;
  return pathCandidates(pathVar, home, win).find((candidate) => existsSync(candidate)) || (win ? 'codex.exe' : 'codex');
}

export async function resolveCodexBinAsync({
  platform = process.platform,
  pathVar = process.env.PATH,
  envBin = process.env.CODEX_BIN,
  home = homedir(),
  accessImpl = access,
} = {}) {
  const win = platform === 'win32';
  if (envBin) return await firstAccessible(explicitBinCandidates(envBin, win), accessImpl) || envBin;
  return await firstAccessible(pathCandidates(pathVar, home, win), accessImpl) || (win ? 'codex.exe' : 'codex');
}

// npm-installed Windows CLIs are .cmd shims. Avoid shell:true: resolve the
// quoted JS entrypoint and invoke it with this Node executable instead.
export function unwrapCodexShim(command, {
  readFileSyncImpl = readFileSync,
  existsSyncImpl = existsSync,
  nodeBin = process.execPath,
} = {}) {
  if (typeof command !== 'string' || !/\.(cmd|bat)$/i.test(command)) return null;
  let text;
  try {
    text = readFileSyncImpl(command, 'utf8');
  } catch {
    return null;
  }
  // A .cmd/.bat path is Windows syntax even when Cockpit is being tested or
  // packaged from Linux/WSL. Generic `path` follows the host OS and would
  // reduce `C:\\tools\\codex.cmd` to `.`, corrupting %~dp0 expansion.
  const dir = path.win32.dirname(command);
  const resolved = text
    .replace(/%~dp0\\?/gi, `${dir}${path.win32.sep}`)
    .replace(/%dp0%\\?/gi, `${dir}${path.win32.sep}`);
  const jsMatch = resolved.match(/"([^"\r\n]+\.js)"/i);
  if (jsMatch && existsSyncImpl(jsMatch[1])) return { command: nodeBin, prefixArgs: [jsMatch[1]] };
  const exeMatch = resolved.match(/"([^"\r\n]+\.exe)"/i);
  if (exeMatch && existsSyncImpl(exeMatch[1]) && !/cmd\.exe$/i.test(exeMatch[1])) {
    return { command: exeMatch[1], prefixArgs: [] };
  }
  return null;
}

export async function unwrapCodexShimAsync(command, {
  readFileImpl = readFile,
  accessImpl = access,
  nodeBin = process.execPath,
} = {}) {
  if (typeof command !== 'string' || !/\.(cmd|bat)$/i.test(command)) return null;
  let text;
  try {
    text = await readFileImpl(command, 'utf8');
  } catch {
    return null;
  }
  const dir = path.win32.dirname(command);
  const resolved = text
    .replace(/%~dp0\\?/gi, `${dir}${path.win32.sep}`)
    .replace(/%dp0%\\?/gi, `${dir}${path.win32.sep}`);
  const jsMatch = resolved.match(/"([^"\r\n]+\.js)"/i);
  if (jsMatch && await firstAccessible([jsMatch[1]], accessImpl)) {
    return { command: nodeBin, prefixArgs: [jsMatch[1]] };
  }
  const exeMatch = resolved.match(/"([^"\r\n]+\.exe)"/i);
  if (exeMatch && !/cmd\.exe$/i.test(exeMatch[1]) && await firstAccessible([exeMatch[1]], accessImpl)) {
    return { command: exeMatch[1], prefixArgs: [] };
  }
  return null;
}

function fallbackSpawn(command, platform = process.platform) {
  return {
    command,
    prefixArgs: [],
    shell: platform === 'win32' && /\.(cmd|bat)$/i.test(command),
  };
}

export function resolveCodexSpawn(resolveBin = resolveCodexBin, {
  platform = process.platform,
  unwrapShim = unwrapCodexShim,
} = {}) {
  const command = resolveBin();
  const unwrapped = unwrapShim(command);
  return unwrapped ? { ...unwrapped, shell: false } : fallbackSpawn(command, platform);
}

export async function resolveCodexSpawnAsync(resolveBin = resolveCodexBinAsync, {
  platform = process.platform,
  unwrapShim = unwrapCodexShimAsync,
} = {}) {
  const command = await resolveBin();
  const unwrapped = await unwrapShim(command);
  return unwrapped ? { ...unwrapped, shell: false } : fallbackSpawn(command, platform);
}

export async function isCodexAvailable({ spawnImpl = spawn, resolveSpawn = resolveCodexSpawnAsync, timeoutMs = 5000 } = {}) {
  let command;
  let prefixArgs;
  let shell;
  try {
    ({ command, prefixArgs, shell = false } = await resolveSpawn());
  } catch {
    return false;
  }
  return await new Promise((resolve) => {
    let proc;
    try {
      proc = spawnImpl(command, [...prefixArgs, '--version'], {
        windowsHide: true,
        shell,
        stdio: 'ignore',
      });
    } catch {
      resolve(false);
      return;
    }
    let settled = false;
    let timer;
    const finish = (available) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(available);
    };
    timer = setTimeout(() => {
      try { proc.kill(); } catch { /* already stopped */ }
      finish(false);
    }, timeoutMs);
    proc.once('error', () => finish(false));
    proc.once('exit', (code) => finish(code === 0));
  });
}

function notifySubscribers(handlers, label, ...args) {
  for (const handler of handlers) {
    try {
      handler(...args);
    } catch (err) {
      console.error(`[codex-app-server] ${label} handler error:`, err);
    }
  }
}

export function createCodexRpcClient({ writeLine, subscribeLine }) {
  let nextId = 1;
  const pending = new Map();
  const notificationHandlers = new Set();
  const serverRequestHandlers = new Set();
  const activeServerRequests = new Set();
  const resolvedServerRequests = new Set();

  function send(payload) {
    writeLine(JSON.stringify(payload));
  }

  async function handleServerRequest(msg) {
    const requestId = String(msg.id);
    activeServerRequests.add(requestId);
    try {
      for (const handler of serverRequestHandlers) {
        const handled = await handler(msg.method, msg.params || {}, msg.id);
        if (handled && handled.handled) {
          if (resolvedServerRequests.delete(requestId)) return;
          send({ id: msg.id, result: handled.result ?? null });
          return;
        }
      }
      if (resolvedServerRequests.delete(requestId)) return;
      send({ id: msg.id, error: { code: -32601, message: `Method not handled: ${msg.method}` } });
    } finally {
      activeServerRequests.delete(requestId);
    }
  }

  function handleLine(line) {
    const trimmed = String(line || '').trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (msg.id != null && !msg.method && (Object.hasOwn(msg, 'result') || msg.error)) {
      const waiter = pending.get(msg.id);
      if (!waiter) return;
      pending.delete(msg.id);
      if (msg.error) waiter.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else waiter.resolve(msg.result);
      return;
    }
    if (!msg.method) return;
    if (msg.id != null) {
      Promise.resolve(handleServerRequest(msg)).catch((err) => {
        if (resolvedServerRequests.delete(String(msg.id))) return;
        send({ id: msg.id, error: { code: -32000, message: String(err?.message || err) } });
      });
      return;
    }
    if (msg.method === 'serverRequest/resolved' && msg.params?.requestId != null) {
      const requestId = String(msg.params.requestId);
      if (activeServerRequests.has(requestId)) resolvedServerRequests.add(requestId);
    }
    notifySubscribers(notificationHandlers, 'notification', msg.method, msg.params || {});
  }

  subscribeLine(handleLine);

  return {
    request(method, params = {}, { timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          if (!pending.has(id)) return;
          pending.delete(id);
          reject(new Error(`${method} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
        pending.set(id, {
          resolve: (value) => { clearTimeout(timer); resolve(value); },
          reject: (err) => { clearTimeout(timer); reject(err); },
        });
        try {
          send({ method, id, params });
        } catch (err) {
          pending.delete(id);
          clearTimeout(timer);
          reject(err);
        }
      });
    },
    notify(method, params = {}) {
      send({ method, params });
    },
    onNotification(handler) {
      notificationHandlers.add(handler);
      return () => notificationHandlers.delete(handler);
    },
    onServerRequest(handler) {
      serverRequestHandlers.add(handler);
      return () => serverRequestHandlers.delete(handler);
    },
    rejectAll(err) {
      for (const waiter of pending.values()) waiter.reject(err);
      pending.clear();
    },
  };
}

function spawnCodexAppServer({ spawnImpl = spawn, resolveSpawn = resolveCodexSpawn } = {}) {
  const { command, prefixArgs, shell = false } = resolveSpawn();
  const proc = spawnImpl(command, [...prefixArgs, 'app-server'], {
    env: process.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    shell,
    ...spawnCliOptions(),
  });
  proc.cliGroup = Boolean(spawnCliOptions().detached);
  proc.on('error', () => {});
  proc.stdin?.on('error', () => {});
  proc.stdout?.on('error', () => {});
  proc.stderr?.on('error', () => {});

  let stderr = '';
  proc.stderr?.on('data', (chunk) => {
    stderr += String(chunk);
    if (stderr.length > 8000) stderr = stderr.slice(-4000);
  });
  const client = createCodexRpcClient({
    writeLine(line) {
      if (proc.stdin && !proc.stdin.destroyed) proc.stdin.write(`${line}\n`);
    },
    subscribeLine(handler) {
      if (!proc.stdout) return;
      createInterface({ input: proc.stdout }).on('line', handler);
    },
  });
  return { proc, client, command, getStderr: () => stderr };
}

export function createCodexAppServerManager({ connectImpl = spawnCodexAppServer, tracker = getChildTracker() } = {}) {
  const connection = connectImpl();
  // Tracked here, at the spawn, rather than per Codex session: the entry has
  // to exist for exactly as long as the PROCESS can be alive. Ref-counting it
  // from codex-session.js instead meant the last session closing dropped the
  // entry while the app-server was still running - so shutdown() saw nothing
  // tracked, skipped its grace period and its whole force-kill pass, and left
  // a live CLI behind with runtime.json claiming there was nothing to reap.
  // It also left codex-history.js's own getCodexAppServerManager() spawn
  // (listCodexSessions / fetchCodexSessionHistory - the history pane, no
  // session involved) tracked by nobody at all.
  const trackedPid = connection.proc?.pid ?? null;
  if (trackedPid != null) {
    tracker.retain({ pid: trackedPid, provider: 'codex', command: 'codex app-server' }).catch(() => {});
  }
  let releasedPid = false;
  // Only on real process death, and only once. Not in close(): close() kills
  // the process but cannot prove the kill landed, and an entry that outlives
  // its process by a moment is harmless where one that dies early is not.
  function releaseTracked() {
    if (trackedPid == null || releasedPid) return;
    releasedPid = true;
    tracker.release({ pid: trackedPid }).catch(() => {});
  }
  const notificationHandlers = new Set();
  const requestHandlers = new Set();
  const closeHandlers = new Set();
  // thread/unsubscribe is scoped to this shared connection, not to whichever
  // session asked for it - two tabs resuming the same thread would have one
  // closing silently cut the other's stream. Ref-count instead.
  const threadRefCounts = new Map();
  let closed = false;

  const offNotification = connection.client.onNotification((method, params) => {
    notifySubscribers(notificationHandlers, 'notification', method, params);
  });
  const offRequest = connection.client.onServerRequest(async (method, params, id) => {
    for (const handler of requestHandlers) {
      const result = await handler(method, params, id);
      if (result && result.handled) return result;
    }
    return { handled: false };
  });

  const readyPromise = connection.client.request('initialize', { clientInfo: CLIENT_INFO }, { timeoutMs: INITIALIZE_TIMEOUT_MS })
    .then((result) => {
      connection.client.notify('initialized', {});
      return result;
    });

  // Marks the manager dead and tells every subscribed Codex session so
  // (via closeHandlers) - a session's own turn/completed waiter otherwise
  // has no way to learn the app-server is gone: rejectAll() only reaches
  // in-flight RPC requests, not a waitForTurn() promise parked on a
  // completionWaiters map entry with no pending request behind it.
  function fail(err) {
    if (closed) return;
    closed = true;
    connection.client.rejectAll(err);
    // A rejected initialize request leaves the child alive even though this
    // manager is no longer usable. Kill it here, rather than only in the
    // explicit close() path, so failed handshakes cannot accumulate orphan
    // app-server processes. The closed guard makes a later exit/error event
    // harmless and keeps this teardown one-shot.
    try { if (!signalCliGroup(connection.proc)) connection.proc?.kill?.(); } catch { /* already stopped */ }
    notifySubscribers(closeHandlers, 'close', err);
  }

  // A protocol-level initialize rejection leaves the child process alive but
  // unusable. Treat it like any other app-server death so the singleton can
  // be recreated for the next session instead of poisoning every request.
  readyPromise.catch((err) => fail(err));
  readyPromise.catch(() => {});

  connection.proc?.on('error', (err) => {
    releaseTracked();
    fail(new Error(`Unable to start codex app-server: ${String(err?.message || err)}`, { cause: err }));
  });
  connection.proc?.on('exit', (code) => {
    releaseTracked();
    fail(new Error(`codex app-server exited ${code}: ${connection.getStderr?.() || ''}`));
  });

  return {
    ready: () => readyPromise,
    isClosed: () => closed,
    // The shared app-server's own pid, retained with child-tracker for this
    // process's whole life (see the retain above). Read by codex-session.js
    // for handle.trackedPid, which the auto-pilot supervisor uses to attach a
    // pilotId to the process behind a session.
    pid: () => trackedPid,
    async request(method, params = {}, options) {
      if (closed) throw new Error('codex app-server is closed');
      await readyPromise;
      // The process can exit after the first check but before the handshake
      // continuation resumes. Do not enqueue a request onto a dead transport
      // in that small race; it would otherwise sit until the long RPC timeout.
      if (closed) throw new Error('codex app-server is closed');
      return connection.client.request(method, params, options);
    },
    subscribe(handler) {
      notificationHandlers.add(handler);
      return () => notificationHandlers.delete(handler);
    },
    onServerRequest(handler) {
      requestHandlers.add(handler);
      return () => requestHandlers.delete(handler);
    },
    // Call once a session has (re)subscribed itself to a thread - after a
    // successful thread/start or thread/resume, which is what actually
    // establishes the connection's subscription server-side.
    retainThread(threadId) {
      threadRefCounts.set(threadId, (threadRefCounts.get(threadId) || 0) + 1);
    },
    // Returns true when this was the last interested session (caller should
    // send thread/unsubscribe), false if another session still needs the
    // thread's events (caller must not unsubscribe the shared connection).
    releaseThread(threadId) {
      const count = threadRefCounts.get(threadId) || 0;
      if (count <= 1) {
        threadRefCounts.delete(threadId);
        return true;
      }
      threadRefCounts.set(threadId, count - 1);
      return false;
    },
    // Fires once when the app-server dies (crash, exit, or close() below) so
    // a session can reject its pending turn waiter instead of hanging in
    // 'running' forever. Deliberately left uncleared on close(): a handler
    // fired once by fail() has nothing left to unsubscribe from.
    onClose(handler) {
      closeHandlers.add(handler);
      return () => closeHandlers.delete(handler);
    },
    close() {
      if (closed) return;
      offNotification();
      offRequest();
      fail(new Error('codex app-server closed'));
    },
  };
}

let defaultManager = null;

// A crashed/exited app-server marks itself closed (see fail() above) but
// never recovers on its own - every subsequent request() would otherwise
// throw 'codex app-server is closed' for the life of the Cockpit process.
// Recreate it here instead of returning the dead singleton forever.
export function getCodexAppServerManager(options) {
  if (!defaultManager || defaultManager.isClosed()) defaultManager = createCodexAppServerManager(options);
  return defaultManager;
}

export function closeCodexAppServerManager() {
  defaultManager?.close();
  defaultManager = null;
}

export function _resetCodexAppServerManager() {
  closeCodexAppServerManager();
}
