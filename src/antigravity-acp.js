// Binary resolution and ACP stdio spawn for Antigravity CLI (`agy acp`).
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import {
  unwrapWindowsShim as unwrapShimBase,
  killProcessTree,
  spawnAcpProcess,
} from './acp-client.js';

const SAFE_AGY_ARG = /^[A-Za-z0-9][A-Za-z0-9._:+-]*$/;
const SAFE_AGY_CLI_ARG = /^(?:[-A-Za-z0-9]|@[A-Za-z0-9])[-A-Za-z0-9._:+@/]*$/;

export function isSafeAntigravityArg(value) {
  return typeof value === 'string' && value.length > 0 && value.length < 200 && SAFE_AGY_ARG.test(value);
}

export function assertSafeAntigravityArgs(args) {
  for (const arg of args) {
    if (typeof arg !== 'string' || !arg || arg.length > 200 || !SAFE_AGY_CLI_ARG.test(arg)) {
      throw new Error(`invalid agy argument: ${arg}`);
    }
  }
}

export function resolveAntigravityBin({
  platform = process.platform,
  pathVar = process.env.PATH,
  envBin = process.env.AGY_BIN,
  localAppData = process.env.LOCALAPPDATA,
  home = homedir(),
  existsSyncImpl = existsSync,
} = {}) {
  if (envBin) return envBin;
  const win = platform === 'win32';
  const pathImpl = win ? path.win32 : path.posix;
  const preferred = win ? ['agy.exe'] : ['agy'];
  const fallbacks = win ? ['agy.cmd', 'agy.bat'] : [];
  const installDirs = win
    ? [pathImpl.join(localAppData || pathImpl.join(home, 'AppData', 'Local'), 'agy', 'bin')]
    : [pathImpl.join(home, '.local', 'bin')];
  const dirs = [...String(pathVar || '').split(win ? ';' : ':'), ...installDirs].filter(Boolean);

  for (const name of preferred) {
    for (const dir of dirs) {
      const candidate = pathImpl.join(dir, name);
      if (existsSyncImpl(candidate)) return candidate;
    }
  }
  for (const name of fallbacks) {
    for (const dir of dirs) {
      const candidate = pathImpl.join(dir, name);
      if (existsSyncImpl(candidate)) return candidate;
    }
  }
  return win ? 'agy.exe' : 'agy';
}

export function unwrapWindowsShim(command, options = {}) {
  return unwrapShimBase(command, { ...options, siblingExeNames: ['agy.exe'] });
}

export function resolveAntigravitySpawn(resolveBin = resolveAntigravityBin, {
  platform = process.platform,
  unwrapShim = unwrapWindowsShim,
} = {}) {
  const command = resolveBin();
  const unwrapped = unwrapShim(command);
  if (unwrapped) return { ...unwrapped, shell: false };
  const shell = platform === 'win32' && /\.(cmd|bat)$/i.test(command);
  return { command, prefixArgs: [], shell };
}

export const killAntigravityProcess = killProcessTree;

export function spawnAntigravityAgent({ cwd, spawnImpl = spawn, resolveBin, platform = process.platform } = {}) {
  const { command, prefixArgs, shell } = resolveAntigravitySpawn(resolveBin, { platform });
  return spawnAcpProcess({
    command,
    args: [...prefixArgs, 'acp'],
    cwd,
    spawnImpl,
    shell,
  });
}
