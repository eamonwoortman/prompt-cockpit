import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable, PassThrough } from 'node:stream';
import {
  sanitizeUploadName,
  saveUpload,
  readRawBody,
  UploadTooLargeError,
  TooManyUploadsError,
  UploadTimeoutError,
  UploadPathError,
} from '../src/uploads.js';
import { readJsonBody, BodyTooLargeError, InvalidJsonError } from '../src/http-utils.js';

test('sanitizeUploadName strips paths, odd chars, leading dots', () => {
  assert.equal(sanitizeUploadName('../../etc/passwd'), 'passwd');
  assert.equal(sanitizeUploadName('C:\\Users\\me\\shot 1.png'), 'shot_1.png');
  assert.equal(sanitizeUploadName('a<b>:"c".png'), 'a_b_c_.png');
  assert.equal(sanitizeUploadName('Screen Shot 10.00.png'), 'Screen_Shot_10.00.png'); // no spaces: the @path reference must stay one token
  assert.equal(sanitizeUploadName('.hidden'), 'hidden');
  assert.equal(sanitizeUploadName(''), 'upload');
  assert.equal(sanitizeUploadName(null), 'upload');
  assert.ok(sanitizeUploadName('x'.repeat(500)).length <= 100);
});

test('saveUpload writes under cwd, adds a self-ignoring .gitignore, returns a relative posix path', async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'upl-'));
  try {
    const rel = await saveUpload(cwd, 'shot.png', Buffer.from([1, 2, 3]), 42);
    assert.match(rel, /^\.claude\/cockpit-uploads\/42-[0-9a-f]{8}-shot\.png$/);
    assert.deepEqual([...(await fs.readFile(path.join(cwd, rel)))], [1, 2, 3]);
    assert.equal(await fs.readFile(path.join(cwd, '.claude/cockpit-uploads/.gitignore'), 'utf8'), '*\n');
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test('saveUpload cannot escape the upload dir via the name', async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'upl-'));
  try {
    const rel = await saveUpload(cwd, '../../../evil.txt', Buffer.from('x'), 1);
    assert.match(rel, /^\.claude\/cockpit-uploads\/1-[0-9a-f]{8}-evil\.txt$/);
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test('saveUpload uses a random hex suffix so concurrent same-ms uploads do not overwrite each other', async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'upl-'));
  try {
    const [a, b] = await Promise.all([
      saveUpload(cwd, 'shot.png', Buffer.from('first'), 1000),
      saveUpload(cwd, 'shot.png', Buffer.from('second'), 1000),
    ]);
    assert.notEqual(a, b);
    assert.equal((await fs.readFile(path.join(cwd, a), 'utf8')), 'first');
    assert.equal((await fs.readFile(path.join(cwd, b), 'utf8')), 'second');
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test('saveUpload rejects symlink escapes in .claude or .claude/cockpit-uploads', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'upl-sym-'));
  const cwd1 = path.join(root, 'proj1');
  const cwd2 = path.join(root, 'proj2');
  const outside = path.join(root, 'outside');
  try {
    await fs.mkdir(path.join(cwd1, '.claude'), { recursive: true });
    await fs.mkdir(cwd2, { recursive: true });
    await fs.mkdir(outside, { recursive: true });
    await fs.symlink(outside, path.join(cwd1, '.claude', 'cockpit-uploads'));
    await fs.symlink(outside, path.join(cwd2, '.claude'));

    await assert.rejects(saveUpload(cwd1, 'evil.png', Buffer.from('x'), 1), UploadPathError);
    await assert.rejects(saveUpload(cwd2, 'evil.png', Buffer.from('x'), 2), UploadPathError);
    assert.deepEqual(await fs.readdir(outside), []);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('readRawBody enforces the limit', async () => {
  assert.equal((await readRawBody(Readable.from([Buffer.from('abc')]), 10)).toString(), 'abc');
  await assert.rejects(readRawBody(Readable.from([Buffer.alloc(11)]), 10), UploadTooLargeError);
});

test('readRawBody drains oversized body via resume() and rejects immediately without destroying it synchronously', async () => {
  const body = new PassThrough();
  let destroyedEarly = false;
  let resumeCalls = 0;
  let pauseCalls = 0;
  const origResume = body.resume.bind(body);
  const origPause = body.pause.bind(body);
  body.resume = () => { resumeCalls += 1; return origResume(); };
  body.pause = () => { pauseCalls += 1; return origPause(); };
  body.on('data', () => { if (body.destroyed) destroyedEarly = true; });
  const pending = readRawBody(body, 10);
  body.write(Buffer.alloc(8));
  body.write(Buffer.alloc(8));
  // Intentionally do NOT call body.end() - readRawBody must reject immediately once total > limit.
  await assert.rejects(pending, UploadTooLargeError);
  assert.equal(destroyedEarly, false);
  assert.equal(body.destroyed, false);
  assert.equal(resumeCalls > 0, true);
  assert.equal(pauseCalls, 0);
  // Remaining data drains cleanly to EOF instead of hanging a paused keep-alive socket.
  const ended = new Promise((resolve) => body.once('end', resolve));
  body.end(Buffer.alloc(16));
  await ended;
  assert.equal(body.readableEnded, true);
});

test('readRawBody enforces max concurrent uploads cap and releases slots when finished', async () => {
  const streams = Array.from({ length: 4 }, () => new PassThrough());
  const pending = streams.map((s) => readRawBody(s, 1024));
  await assert.rejects(readRawBody(Readable.from([Buffer.from('hi')]), 1024), TooManyUploadsError);
  for (const s of streams) s.end(Buffer.from('ok'));
  const results = await Promise.all(pending);
  assert.equal(results.length, 4);
  const after = await readRawBody(Readable.from([Buffer.from('after')]), 1024);
  assert.equal(after.toString(), 'after');
});

test('readRawBody enforces upload timeout, drains via resume(), and releases the concurrency slot', async () => {
  const stalled = new PassThrough();
  let resumeCalls = 0;
  let pauseCalls = 0;
  const origResume = stalled.resume.bind(stalled);
  const origPause = stalled.pause.bind(stalled);
  stalled.resume = () => { resumeCalls += 1; return origResume(); };
  stalled.pause = () => { pauseCalls += 1; return origPause(); };
  await assert.rejects(readRawBody(stalled, 1024, { timeoutMs: 20 }), UploadTimeoutError);
  assert.equal(resumeCalls > 0, true);
  assert.equal(pauseCalls, 0);
  const ended = new Promise((resolve) => stalled.once('end', resolve));
  stalled.end(Buffer.from('late chunk'));
  await ended;
  assert.equal(stalled.readableEnded, true);
  const next = await readRawBody(Readable.from([Buffer.from('ok')]), 1024);
  assert.equal(next.toString(), 'ok');
});

test('readJsonBody returns {} on empty/whitespace body, rejects malformed or non-object JSON, and drains oversized bodies without destroy()', async () => {
  assert.deepEqual(await readJsonBody(Readable.from([])), {});
  assert.deepEqual(await readJsonBody(Readable.from([Buffer.from('   \n\t ')])), {});
  assert.deepEqual(await readJsonBody(Readable.from([Buffer.from('{"ok":true}')])), { ok: true });

  for (const bad of ['null', '[1,2]', '"hello"', '123', 'true']) {
    await assert.rejects(
      readJsonBody(Readable.from([Buffer.from(bad)])),
      (err) => err instanceof InvalidJsonError && err.statusCode === 400 && err.parseError === false,
    );
  }
  await assert.rejects(
    readJsonBody(Readable.from([Buffer.from('{bad json')])),
    (err) => err instanceof InvalidJsonError && err.statusCode === 400 && err.parseError === true,
  );

  const big = Readable.from([Buffer.alloc(8), Buffer.alloc(8), Buffer.alloc(8)]);
  let destroyed = false;
  big.on('close', () => { if (big.destroyed) destroyed = true; });
  await assert.rejects(readJsonBody(big, 10), BodyTooLargeError);
  assert.equal(destroyed, false);
});
