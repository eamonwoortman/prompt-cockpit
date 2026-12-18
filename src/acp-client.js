// Shared JSON-RPC 2.0 ACP client & Windows shim/process-tree helpers.
// Used by both Grok (`grok agent stdio`) and Antigravity (`agy acp`).
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { signalCliGroup, spawnCliOptions } from './child-tracker.js';

const DEFAULT_REQUEST_TIMEOUT_MS = 20 * 60 * 1000;

export function unwrapWindowsShim(command, {
  readFileSyncImpl = readFileSync,
  existsSyncImpl = existsSync,
  nodeBin = process.execPath,
  siblingExeNames = ['grok.exe'],
} = {}) {
  if (typeof command !== 'string' || !command) return null;
  const lower = command.toLowerCase();
  if (!lower.endsWith('.cmd') && !lower.endsWith('.bat')) return null;
  // Follow the style of the path given, so a real file resolves on any OS.
  const pathImpl = command.startsWith('/') ? path.posix : path.win32;
  const dir = pathImpl.dirname(command);
  for (const exeName of siblingExeNames) {
    const sibling = pathImpl.join(dir, exeName);
    if (existsSyncImpl(sibling)) return { command: sibling, prefixArgs: [] };
  }

  let text;
  try {
    text = readFileSyncImpl(command, 'utf8');
  } catch {
    return null;
  }
  const resolved = text
    .replace(/%~dp0\\?/gi, `${dir}${pathImpl.sep}`)
    .replace(/%dp0%\\?/gi, `${dir}${pathImpl.sep}`);
  const jsMatch = resolved.match(/"([^"\r\n]+\.js)"/i);
  if (jsMatch && existsSyncImpl(jsMatch[1])) {
    return { command: nodeBin, prefixArgs: [jsMatch[1]] };
  }
  const exeMatch = resolved.match(/"([^"\r\n]+\.exe)"/i);
  if (exeMatch && existsSyncImpl(exeMatch[1]) && !/cmd\.exe$/i.test(exeMatch[1])) {
    return { command: exeMatch[1], prefixArgs: [] };
  }
  return null;
}

export function killProcessTree(proc, { platform = process.platform, spawnSyncImpl = spawnSync } = {}) {
  if (!proc || proc.killed || proc.exitCode != null) return;
  if (platform === 'win32' && proc.pid) {
    spawnSyncImpl('taskkill', ['/pid', String(proc.pid), '/t', '/f'], {
      windowsHide: true,
      stdio: 'ignore',
    });
    return;
  }
  if (signalCliGroup(proc, 'SIGTERM', { platform })) return;
  try { proc.kill(); } catch { /* already gone */ }
}

export function acpErrorMessage(error) {
  const base = error.message || '';
  const { data } = error;
  const detail = typeof data === 'string' ? data
    : data && typeof data === 'object' ? (typeof data.message === 'string' ? data.message : JSON.stringify(data))
      : '';
  if (!detail || detail === base) return base || JSON.stringify(error);
  return base ? `${base}: ${detail}` : detail;
}

export function createAcpClient({ writeLine, subscribeLine }) {
  let nextId = 1;
  const pending = new Map(); // id -> { resolve, reject }
  const requestHandlers = new Map(); // method -> async (params) => result
  const notificationHandlers = [];

  function handleLine(line) {
    const trimmed = String(line || '').trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    if (msg.id != null && msg.method == null && (Object.prototype.hasOwnProperty.call(msg, 'result') || msg.error)) {
      const waiter = pending.get(msg.id);
      if (!waiter) return;
      pending.delete(msg.id);
      if (msg.error) waiter.reject(new Error(acpErrorMessage(msg.error)));
      else waiter.resolve(msg.result);
      return;
    }
    if (msg.method) {
      if (msg.id != null) {
        Promise.resolve()
          .then(() => {
            const handler = requestHandlers.get(msg.method);
            if (!handler) {
              const err = { code: -32601, message: `Method not found: ${msg.method}` };
              writeLine(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: err }));
              return;
            }
            return handler(msg.params || {}).then((result) => {
              writeLine(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: result ?? null }));
            });
          })
          .catch((err) => {
            try {
              writeLine(JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: -32000, message: String((err && err.message) || err) },
              }));
            } catch {
              // stdin may already be closed
            }
          });
        return;
      }
      for (const handler of notificationHandlers) handler(msg.method, msg.params || {});
    }
  }

  subscribeLine(handleLine);

  return {
    request(method, params, { timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS } = {}) {
      const id = nextId;
      nextId += 1;
      const payload = { jsonrpc: '2.0', id, method, params: params || {} };
      const promise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          if (!pending.has(id)) return;
          pending.delete(id);
          reject(new Error(`${method} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        pending.set(id, {
          resolve: (value) => { clearTimeout(timer); resolve(value); },
          reject: (err) => { clearTimeout(timer); reject(err); },
        });
      });
      try {
        if (writeLine(JSON.stringify(payload)) === false) {
          throw new Error(`${method} failed: ACP stdin is not writable`);
        }
      } catch (err) {
        const waiter = pending.get(id);
        if (waiter) {
          pending.delete(id);
          waiter.reject(err instanceof Error ? err : new Error(String(err)));
        }
      }
      return promise;
    },
    notify(method, params) {
      writeLine(JSON.stringify({ jsonrpc: '2.0', method, params: params || {} }));
    },
    onRequest(method, handler) {
      requestHandlers.set(method, handler);
    },
    onNotification(handler) {
      notificationHandlers.push(handler);
    },
    rejectAll(err) {
      for (const waiter of pending.values()) waiter.reject(err);
      pending.clear();
    },
  };
}

export function spawnAcpProcess({ command, args, cwd, env = process.env, spawnImpl = spawn, shell = false }) {
  const proc = spawnImpl(command, args, {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    shell,
    ...spawnCliOptions(),
  });
  proc.cliGroup = Boolean(spawnCliOptions().detached);

  // Without these, Node's default 'error' handling kills the whole cockpit
  // (ENOENT, EPIPE) instead of just this session.
  proc.on('error', () => {});
  proc.stdin?.on('error', () => {});
  proc.stdout?.on('error', () => {});
  proc.stderr?.on('error', () => {});

  let stderr = '';
  proc.stderr?.on('data', (chunk) => {
    stderr += String(chunk);
    if (stderr.length > 8000) stderr = stderr.slice(-4000);
  });

  const client = createAcpClient({
    writeLine(line) {
      if (!proc.stdin || proc.stdin.destroyed || proc.stdin.writable === false || proc.stdin.writableEnded) {
        return false;
      }
      try {
        proc.stdin.write(`${line}\n`);
        return true;
      } catch {
        // EPIPE after the agent dies
        return false;
      }
    },
    subscribeLine(handler) {
      if (!proc.stdout) return;
      const rl = createInterface({ input: proc.stdout });
      rl.on('line', handler);
    },
  });

  return { client, proc, command, getStderr: () => stderr };
}
