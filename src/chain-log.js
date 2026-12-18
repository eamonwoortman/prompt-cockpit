// Append-only record of what chaining did, one JSON object per line in the
// project's .claude/cockpit-chain-log.jsonl, so the morning after an
// unattended run there is a plain account of every hop, skip and stop. It is
// best-effort: a log write that fails never blocks a chain.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { replaceFileAtomic } from './settings-file.js';

export const CHAIN_LOG_FILE = path.join('.claude', 'cockpit-chain-log.jsonl');
const MAX_DETAIL_CHARS = 500;
export const MAX_CHAIN_LOG_BYTES = 256 * 1024;
export const MAX_CHAIN_LOG_ENTRIES = 500;
const MAX_READ_BYTES = MAX_CHAIN_LOG_BYTES * 2;

const writeQueues = new Map();

function enqueueWrite(file, fn) {
  const prev = writeQueues.get(file) || Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.finally(() => {
    if (writeQueues.get(file) === tail) writeQueues.delete(file);
  });
  writeQueues.set(file, tail);
  return next;
}

async function compactLogIfNeeded(file, maxBytes, maxEntries) {
  const { size } = await fs.stat(file);
  if (size <= maxBytes) return;
  const raw = await fs.readFile(file, 'utf8');
  const lines = raw.split('\n').filter((line) => line.trim());
  const kept = [];
  let keptBytes = 0;
  for (let i = lines.length - 1; i >= 0 && kept.length < maxEntries; i -= 1) {
    const lineBytes = Buffer.byteLength(lines[i], 'utf8') + 1;
    if (kept.length > 0 && keptBytes + lineBytes > maxBytes) break;
    kept.push(lines[i]);
    keptBytes += lineBytes;
  }
  kept.reverse();
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    await fs.writeFile(tmp, kept.length ? `${kept.join('\n')}\n` : '', 'utf8');
    await replaceFileAtomic(tmp, file);
  } catch (err) {
    await fs.unlink(tmp).catch(() => {});
    throw err;
  }
}

export async function appendChainLog(
  cwd,
  entry,
  { maxBytes = MAX_CHAIN_LOG_BYTES, maxEntries = MAX_CHAIN_LOG_ENTRIES } = {},
) {
  const file = path.join(cwd, CHAIN_LOG_FILE);
  const byteCap = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : MAX_CHAIN_LOG_BYTES;
  const entryCap = Number.isFinite(maxEntries) && maxEntries > 0 ? Math.floor(maxEntries) : MAX_CHAIN_LOG_ENTRIES;
  return enqueueWrite(file, async () => {
    try {
      await fs.mkdir(path.dirname(file), { recursive: true });
      const clean = { at: new Date().toISOString(), ...entry };
      if (typeof clean.detail === 'string') clean.detail = clean.detail.slice(0, MAX_DETAIL_CHARS);
      await fs.appendFile(file, `${JSON.stringify(clean)}\n`);
      await compactLogIfNeeded(file, byteCap, entryCap);
    } catch {
      // logging must never break chaining
    }
  });
}

// Newest first, malformed lines skipped.
export async function readChainLog(cwd, limit = 50) {
  const count = typeof limit === 'number' && !Number.isNaN(limit)
    ? Math.min(Math.floor(limit), MAX_CHAIN_LOG_ENTRIES)
    : 0;
  if (count <= 0) return [];
  let raw;
  let fh;
  try {
    fh = await fs.open(path.join(cwd, CHAIN_LOG_FILE), 'r');
    const { size } = await fh.stat();
    if (size === 0) return [];
    const readLen = Math.min(size, MAX_READ_BYTES);
    const offset = size - readLen;
    const buf = Buffer.allocUnsafe(readLen);
    await fh.read(buf, 0, readLen, offset);
    raw = buf.toString('utf8');
    if (offset > 0) {
      const firstNewline = raw.indexOf('\n');
      raw = firstNewline === -1 ? '' : raw.slice(firstNewline + 1);
    }
  } catch {
    return [];
  } finally {
    await fh?.close().catch(() => {});
  }
  const entries = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      entries.push(JSON.parse(line));
    } catch {
      // skip a torn line
    }
  }
  return entries.slice(-count).reverse();
}
