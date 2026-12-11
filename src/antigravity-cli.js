// Spawn `agy <args>` and collect stdout.
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import path from 'node:path';
import {
  resolveAntigravitySpawn,
  assertSafeAntigravityArgs,
  killAntigravityProcess,
} from './antigravity-acp.js';

const DEFAULT_TIMEOUT_MS = 30_000;

export function antigravityDataDir() {
  return process.env.AGY_APP_DATA_DIR || path.join(homedir(), '.gemini', 'antigravity-cli');
}

export function parseJsonOutput(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) throw new Error('agy produced no output');
  try {
    return JSON.parse(trimmed);
  } catch {
    const brace = trimmed.indexOf('{');
    const bracket = trimmed.indexOf('[');
    let start = -1;
    if (brace >= 0 && (bracket < 0 || brace < bracket)) start = brace;
    else if (bracket >= 0) start = bracket;
    if (start < 0) throw new Error('agy produced no JSON');
    return JSON.parse(trimmed.slice(start));
  }
}

export function isAntigravityAvailable({ timeoutMs = 3000, spawnImpl, resolveBin } = {}) {
  return runAntigravityCommand(['--version'], { spawnImpl, timeoutMs, resolveBin })
    .then(() => true)
    .catch(() => false);
}

export function runAntigravityCommand(args, {
  cwd,
  spawnImpl = spawn,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  resolveBin,
} = {}) {
  return new Promise((resolve, reject) => {
    assertSafeAntigravityArgs(args);
    const { command, prefixArgs } = resolveAntigravitySpawn(resolveBin);
    const proc = spawnImpl(command, [...prefixArgs, ...args], {
      cwd,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      shell: false,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      try { killAntigravityProcess(proc); } catch { /* already gone */ }
      finish(new Error(`agy ${args.join(' ')} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    function finish(err, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(value);
    }

    proc.on('error', (err) => finish(err));
    proc.stdout?.on('data', (chunk) => { stdout += String(chunk); });
    proc.stderr?.on('data', (chunk) => { stderr += String(chunk); });
    proc.on('close', (code) => {
      if (code !== 0) {
        const detail = stderr.trim() || stdout.trim() || `exit ${code}`;
        finish(new Error(`agy ${args.join(' ')} failed: ${detail}`));
        return;
      }
      finish(null, stdout);
    });
  });
}
