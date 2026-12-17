// Minimal JSON-RPC 2.0 client for `grok agent stdio`. One object per line.
// Injected write/subscribe so tests do not spawn a process.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import {
  createAcpClient,
  unwrapWindowsShim,
  killProcessTree,
  spawnAcpProcess,
} from './acp-client.js';

export { createAcpClient, unwrapWindowsShim };
export const killGrokProcess = killProcessTree;

// Values that land in argv. Windows still routes .cmd/.bat through cmd.exe
// even with shell:false, so metacharacters in --model/--effort (or plugin
// names) would be interpreted by cmd. Keep this tight: letters, digits, and
// the separators real model ids actually use.
const SAFE_GROK_ARG = /^[A-Za-z0-9][A-Za-z0-9._:+-]*$/;
const SAFE_GROK_CLI_ARG = /^[-A-Za-z0-9][-A-Za-z0-9._:+@/]*$/;

export function isSafeGrokArg(value) {
  return typeof value === 'string' && value.length > 0 && value.length < 200 && SAFE_GROK_ARG.test(value);
}

export function assertSafeGrokArgs(args) {
  for (const arg of args) {
    if (typeof arg !== 'string' || !arg || arg.length > 200 || !SAFE_GROK_CLI_ARG.test(arg)) {
      throw new Error(`invalid grok argument: ${arg}`);
    }
  }
}

// Official installer drops grok.exe; an npm shim is grok.cmd. Prefer a
// real .exe over a shim: shell:false doesn't stop Windows from routing
// .cmd/.bat through cmd.exe (injection, zombie children on kill).
// Search PATH first (user override), then the installer's own
// <GROK_HOME|~/.grok>/bin, which isn't on PATH by default.
export function resolveGrokBin({
  platform = process.platform,
  pathVar = process.env.PATH,
  envBin = process.env.GROK_BIN,
  grokHome = process.env.GROK_HOME,
  home = homedir(),
} = {}) {
  if (envBin) return envBin;
  const win = platform === 'win32';
  const preferred = win ? ['grok.exe'] : ['grok'];
  const fallbacks = win ? ['grok.cmd', 'grok.bat'] : [];
  const installDir = path.join(grokHome || path.join(home, '.grok'), 'bin');
  const dirs = [...String(pathVar || '').split(path.delimiter), installDir].filter(Boolean);
  for (const name of preferred) {
    for (const dir of dirs) {
      const candidate = path.join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  for (const name of fallbacks) {
    for (const dir of dirs) {
      const candidate = path.join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return win ? 'grok.exe' : 'grok';
}

export function resolveGrokSpawn(resolveBin = resolveGrokBin, { platform = process.platform } = {}) {
  const command = resolveBin();
  const unwrapped = unwrapWindowsShim(command);
  if (unwrapped) return { ...unwrapped, shell: false };
  const isWinBatch = platform === 'win32' && /\.(cmd|bat)$/i.test(command);
  return { command, prefixArgs: [], shell: isWinBatch };
}

export function spawnGrokAgent({ cwd, model, effort, spawnImpl = spawn, resolveBin, platform = process.platform } = {}) {
  if (model && !isSafeGrokArg(model)) throw new Error(`invalid model: ${model}`);
  if (effort && !isSafeGrokArg(effort)) throw new Error(`invalid effort: ${effort}`);
  const args = ['agent'];
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort);
  args.push('stdio');

  const { command, prefixArgs, shell } = resolveGrokSpawn(resolveBin, { platform });
  return spawnAcpProcess({ command, args: [...prefixArgs, ...args], cwd, spawnImpl, shell });
}
