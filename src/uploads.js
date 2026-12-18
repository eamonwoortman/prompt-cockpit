// Browser drop/paste uploads: a screenshot or file has no real path the
// server can see, so the bytes are saved under the session's cwd and the
// compose box references them with a normal `@path`. Every provider can then
// read them with its own file tools - no provider-specific attachment format.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export const UPLOAD_DIR = path.join('.claude', 'cockpit-uploads');
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
export const MAX_CONCURRENT_UPLOADS = 4;
export const UPLOAD_TIMEOUT_MS = 30_000;

export class UploadTooLargeError extends Error {}
export class TooManyUploadsError extends Error {}
export class UploadTimeoutError extends Error {}
export class UploadPathError extends Error {}

// Basename only, no path separators or control chars, bounded length. A name
// that sanitizes to nothing falls back to a generic one.
export function sanitizeUploadName(name) {
  const base = String(name || '').split(/[\\/]/).pop();
  const cleaned = base.replace(/[^\w.-]+/g, '_').replace(/^\.+/, '').trim().slice(-100);
  return cleaned || 'upload';
}

let activeUploads = 0;

function readRawBodyOnce(req, limit, timeoutMs) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('close', onClose);
    };

    const timer = timeoutMs > 0 ? setTimeout(() => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      cleanup();
      // Let the stream drain without buffering and without destroying the
      // socket synchronously, so the route can still write its 408 reply.
      if (typeof req.resume === 'function') req.resume();
      reject(new UploadTimeoutError('upload timed out'));
    }, timeoutMs) : null;
    if (timer?.unref) timer.unref();

    const onData = (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > limit) {
        settled = true;
        chunks.length = 0;
        cleanup();
        // Let the stream drain without buffering and without destroying the
        // socket synchronously, so the route's 413 response can still be written.
        if (typeof req.resume === 'function') req.resume();
        reject(new UploadTooLargeError(`upload exceeds ${limit / (1024 * 1024)}MB limit`));
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      req.removeListener('error', onError);
      resolve(Buffer.concat(chunks));
    };

    const onClose = () => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      cleanup();
      req.removeListener('error', onError);
      reject(new Error('upload stream closed before completion'));
    };

    const onError = (err) => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      cleanup();
      req.removeListener('error', onError);
      reject(err);
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('close', onClose);
    req.on('error', onError);
  });
}

export async function readRawBody(
  req,
  limit = MAX_UPLOAD_BYTES,
  { timeoutMs = UPLOAD_TIMEOUT_MS, maxConcurrent = MAX_CONCURRENT_UPLOADS } = {},
) {
  if (activeUploads >= maxConcurrent) {
    throw new TooManyUploadsError('too many concurrent uploads');
  }
  activeUploads++;
  try {
    return await readRawBodyOnce(req, limit, timeoutMs);
  } finally {
    activeUploads--;
  }
}

function isWithinDir(parentDir, targetPath) {
  const rel = path.relative(parentDir, targetPath);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

// Returns the cwd-relative path (forward slashes) of the saved file. The
// directory carries its own `*` .gitignore so uploads never show up as
// untracked files in the user's repo, whatever their root .gitignore says.
export async function saveUpload(cwd, name, data, now = Date.now()) {
  const realCwd = await fs.realpath(cwd);
  const claudeDir = path.join(realCwd, '.claude');
  const existingClaude = await fs.realpath(claudeDir).catch(() => null);
  if (existingClaude && !isWithinDir(realCwd, existingClaude)) {
    throw new UploadPathError('upload directory escapes session cwd');
  }
  const dir = path.join(realCwd, UPLOAD_DIR);
  const existingUploadDir = await fs.realpath(dir).catch(() => null);
  if (existingUploadDir && !isWithinDir(realCwd, existingUploadDir)) {
    throw new UploadPathError('upload directory escapes session cwd');
  }
  await fs.mkdir(dir, { recursive: true });
  const realDir = await fs.realpath(dir);
  if (!isWithinDir(realCwd, realDir)) {
    throw new UploadPathError('upload directory escapes session cwd');
  }
  await fs.writeFile(path.join(realDir, '.gitignore'), '*\n', { flag: 'w' });
  const suffix = randomBytes(4).toString('hex');
  const file = `${now}-${suffix}-${sanitizeUploadName(name)}`;
  await fs.writeFile(path.join(realDir, file), data);
  return path.posix.join(...UPLOAD_DIR.split(path.sep), file);
}
