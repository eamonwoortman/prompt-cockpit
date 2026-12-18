// Regression tests for two backlog fixes in settings-file.js:
// - [C] updateSettingsFile's write-failure path used to leave an untracked
//   derived promise (`run.finally(...)`) that also rejected, which Node's
//   default unhandled-rejection handling turns into a process crash.
// - [H] a corrupt-but-existing settings.local.json used to be silently
//   treated the same as a missing one (`{}`), so the next write through
//   updateSettingsFile replaced the corrupt file with `{}` - destroying
//   whatever hooks/permissions/etc. were in it, unrecoverably.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir, chmod, copyFile, rename, unlink, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  readSettingsFile,
  updateSettingsFile,
  settingsPath,
  replaceFileAtomic,
  writeQueueKey,
} from '../src/settings-file.js';
import { readServerSettings, updateServerSettings, serverSettingsPath } from '../src/server-settings.js';

async function makeTmpDir() {
  return mkdtemp(path.join(tmpdir(), 'cockpit-settings-file-'));
}

test('readSettingsFile still returns {} on corrupt JSON (unchanged lenient-read behavior)', async () => {
  const cwd = await makeTmpDir();
  try {
    await mkdir(path.join(cwd, '.claude'), { recursive: true });
    await writeFile(settingsPath(cwd), '{ not json', 'utf-8');
    assert.deepEqual(await readSettingsFile(cwd), {});
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test('updateSettingsFile refuses to write over a corrupt settings file instead of replacing it with {}', async () => {
  const cwd = await makeTmpDir();
  try {
    await mkdir(path.join(cwd, '.claude'), { recursive: true });
    // Deliberately corrupt but recoverable-by-hand - e.g. a stray trailing
    // comma someone introduced hand-editing the file.
    const corruptContent = '{ "hooks": { "pre-commit": "lint" }, }';
    await writeFile(settingsPath(cwd), corruptContent, 'utf-8');

    await assert.rejects(
      () => updateSettingsFile(cwd, (settings) => { settings.enabledPlugins = { 'a@b': true }; }),
      /invalid JSON/,
    );

    // The corrupt file must survive untouched - not get clobbered with `{}`.
    const onDisk = await readFile(settingsPath(cwd), 'utf-8');
    assert.equal(onDisk, corruptContent);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test('updateSettingsFile still works normally once the corrupt file is fixed by hand', async () => {
  const cwd = await makeTmpDir();
  try {
    await mkdir(path.join(cwd, '.claude'), { recursive: true });
    await writeFile(settingsPath(cwd), '{ not json', 'utf-8');
    await assert.rejects(() => updateSettingsFile(cwd, (s) => { s.x = 1; }));

    // Simulate the user fixing the file by hand, then retrying.
    await writeFile(settingsPath(cwd), '{}', 'utf-8');
    await updateSettingsFile(cwd, (s) => { s.x = 1; });
    assert.deepEqual(await readSettingsFile(cwd), { x: 1 });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test('updateSettingsFile replaces an existing file without leaving a tmp sibling', async () => {
  const cwd = await makeTmpDir();
  try {
    await updateSettingsFile(cwd, (s) => { s.x = 1; });
    await updateSettingsFile(cwd, (s) => { s.x = 2; s.y = 'ok'; });
    assert.deepEqual(await readSettingsFile(cwd), { x: 2, y: 'ok' });
    const names = await readdir(path.join(cwd, '.claude'));
    assert.deepEqual(names, ['settings.local.json']);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test('a write failure inside updateSettingsFile rejects the caller and does not crash the process (no unhandled rejection)', async () => {
  const cwd = await makeTmpDir();
  // Make the settings path itself unwritable: put a *file* where
  // settings-file.js expects to mkdir a directory (.claude), so
  // writeSettingsFile's mkdir(..., { recursive: true }) fails.
  await writeFile(path.join(cwd, '.claude'), 'not a directory', 'utf-8');

  let unhandled = null;
  const onUnhandledRejection = (err) => { unhandled = err; };
  process.on('unhandledRejection', onUnhandledRejection);
  try {
    await assert.rejects(() => updateSettingsFile(cwd, (s) => { s.x = 1; }));
    // Give any stray unhandled-rejection microtask/macrotask a chance to fire
    // before asserting none did - this is exactly the window the old
    // `run.finally(...)` (no .catch) bug would have surfaced in.
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(unhandled, null, `expected no unhandledRejection, got: ${unhandled}`);
  } finally {
    process.off('unhandledRejection', onUnhandledRejection);
    await rm(cwd, { recursive: true, force: true });
  }
});

test('non-object JSON roots are treated as corrupt in settings-file and server-settings', async () => {
  const cwd = await makeTmpDir();
  const prevServerFile = process.env.COCKPIT_SETTINGS_FILE;
  process.env.COCKPIT_SETTINGS_FILE = path.join(cwd, 'server-settings.json');
  try {
    await mkdir(path.join(cwd, '.claude'), { recursive: true });
    for (const raw of ['[]', '[1, 2]', 'null', '"hello"', '123', 'true']) {
      await writeFile(settingsPath(cwd), raw, 'utf-8');
      assert.deepEqual(await readSettingsFile(cwd), {});
      await assert.rejects(
        () => updateSettingsFile(cwd, (s) => { s.x = 1; }),
        /invalid JSON/,
      );
      assert.equal(await readFile(settingsPath(cwd), 'utf-8'), raw);

      await writeFile(serverSettingsPath(), raw, 'utf-8');
      await assert.rejects(() => readServerSettings(), /invalid JSON/);
      await assert.rejects(
        () => updateServerSettings((s) => { s.x = 1; }),
        /invalid JSON/,
      );
      assert.equal(await readFile(serverSettingsPath(), 'utf-8'), raw);
    }
  } finally {
    if (prevServerFile === undefined) delete process.env.COCKPIT_SETTINGS_FILE;
    else process.env.COCKPIT_SETTINGS_FILE = prevServerFile;
    await rm(cwd, { recursive: true, force: true });
  }
});

test('non-ENOENT read errors (e.g. EISDIR / EACCES) reject instead of wiping existing settings', async (t) => {
  const cwd = await makeTmpDir();
  const prevServerFile = process.env.COCKPIT_SETTINGS_FILE;
  process.env.COCKPIT_SETTINGS_FILE = path.join(cwd, 'server-settings-dir');
  try {
    // EISDIR works on all platforms: settings path is a directory, not a missing file.
    await mkdir(settingsPath(cwd), { recursive: true });
    await assert.rejects(() => readSettingsFile(cwd), (err) => err.code === 'EISDIR');
    await assert.rejects(() => updateSettingsFile(cwd, (s) => { s.x = 1; }), (err) => err.code === 'EISDIR');

    await mkdir(serverSettingsPath(), { recursive: true });
    await assert.rejects(() => readServerSettings(), (err) => err.code === 'EISDIR');
    await assert.rejects(() => updateServerSettings((s) => { s.x = 1; }), (err) => err.code === 'EISDIR');

    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      const cwd2 = await makeTmpDir();
      const serverFile = path.join(cwd2, 'server-settings.json');
      process.env.COCKPIT_SETTINGS_FILE = serverFile;
      try {
        await mkdir(path.join(cwd2, '.claude'), { recursive: true });
        const original = JSON.stringify({ keep: 'me' });
        await writeFile(settingsPath(cwd2), original, 'utf-8');
        await chmod(settingsPath(cwd2), 0o000);

        await assert.rejects(() => readSettingsFile(cwd2), (err) => err.code === 'EACCES');
        await assert.rejects(() => updateSettingsFile(cwd2, (s) => { s.wiped = true; }), (err) => err.code === 'EACCES');

        await chmod(settingsPath(cwd2), 0o644);
        assert.equal(await readFile(settingsPath(cwd2), 'utf-8'), original);

        await writeFile(serverFile, original, 'utf-8');
        await chmod(serverFile, 0o000);
        await assert.rejects(() => readServerSettings(), (err) => err.code === 'EACCES');
        await assert.rejects(() => updateServerSettings((s) => { s.wiped = true; }), (err) => err.code === 'EACCES');

        await chmod(serverFile, 0o644);
        assert.equal(await readFile(serverFile, 'utf-8'), original);
      } finally {
        await chmod(settingsPath(cwd2), 0o644).catch(() => {});
        await chmod(serverFile, 0o644).catch(() => {});
        await rm(cwd2, { recursive: true, force: true });
      }
    }
  } finally {
    if (prevServerFile === undefined) delete process.env.COCKPIT_SETTINGS_FILE;
    else process.env.COCKPIT_SETTINGS_FILE = prevServerFile;
    await rm(cwd, { recursive: true, force: true });
  }
  t.diagnostic('verified non-ENOENT read errors propagate without clobbering');
});

test('writeQueueKey normalizes case on win32 and preserves case elsewhere', () => {
  const upper = path.resolve('/tmp/CockpitProj/Settings');
  const lower = path.resolve('/tmp/cockpitproj/settings');
  assert.equal(writeQueueKey(upper, 'win32'), writeQueueKey(lower, 'win32'));
  assert.notEqual(writeQueueKey(upper, 'linux'), writeQueueKey(lower, 'linux'));
});

test('replaceFileAtomic retries rename on win32 transient locks without unlinking dest', async () => {
  const cwd = await makeTmpDir();
  try {
    const dest = path.join(cwd, 'settings.json');
    const tmp = path.join(cwd, 'settings.json.tmp');
    await writeFile(dest, '{"v":1}\n', 'utf-8');
    await writeFile(tmp, '{"v":2}\n', 'utf-8');

    const delays = [];
    const unlinked = [];
    let attempts = 0;
    await replaceFileAtomic(tmp, dest, {
      platform: 'win32',
      renameImpl: async (src, dst) => {
        attempts += 1;
        if (attempts < 3) {
          const err = new Error('locked');
          err.code = attempts === 1 ? 'EPERM' : 'EBUSY';
          throw err;
        }
        return rename(src, dst);
      },
      unlinkImpl: async (p) => { unlinked.push(p); return unlink(p); },
      sleepImpl: async (ms) => { delays.push(ms); },
    });

    assert.equal(attempts, 3);
    assert.equal(delays.length, 2);
    assert.deepEqual(unlinked, []);
    assert.equal(await readFile(dest, 'utf-8'), '{"v":2}\n');
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test('replaceFileAtomic falls back to copyFile + unlink(tmp) on win32 after retries without ever unlinking dest', async () => {
  const cwd = await makeTmpDir();
  try {
    const dest = path.join(cwd, 'settings.json');
    const tmp = path.join(cwd, 'settings.json.tmp');
    await writeFile(dest, '{"v":1}\n', 'utf-8');
    await writeFile(tmp, '{"v":2}\n', 'utf-8');

    const unlinked = [];
    let copyCalls = 0;
    let renameCalls = 0;
    await replaceFileAtomic(tmp, dest, {
      platform: 'win32',
      renameImpl: async () => {
        renameCalls += 1;
        const err = new Error('still locked');
        err.code = 'EACCES';
        throw err;
      },
      copyFileImpl: async (src, dst) => { copyCalls += 1; return copyFile(src, dst); },
      unlinkImpl: async (p) => { unlinked.push(p); return unlink(p); },
      sleepImpl: async () => {},
    });

    assert.equal(renameCalls, 4);
    assert.equal(copyCalls, 1);
    assert.deepEqual(unlinked, [tmp]);
    assert.equal(await readFile(dest, 'utf-8'), '{"v":2}\n');
    assert.deepEqual(await readdir(cwd), ['settings.json']);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test('replaceFileAtomic rethrows immediately on non-win32 or non-retryable win32 errors', async () => {
  let copyCalls = 0;
  await assert.rejects(
    () => replaceFileAtomic('/a.tmp', '/a', {
      platform: 'linux',
      renameImpl: async () => { throw Object.assign(new Error('perm'), { code: 'EPERM' }); },
      copyFileImpl: async () => { copyCalls += 1; },
      sleepImpl: async () => { throw new Error('must not sleep'); },
    }),
    (err) => err.code === 'EPERM',
  );
  await assert.rejects(
    () => replaceFileAtomic('/a.tmp', '/a', {
      platform: 'win32',
      renameImpl: async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); },
      copyFileImpl: async () => { copyCalls += 1; },
      sleepImpl: async () => { throw new Error('must not sleep'); },
    }),
    (err) => err.code === 'ENOENT',
  );
  assert.equal(copyCalls, 0);
});

test('updateServerSettings replaces an existing file without leaving a tmp sibling', async () => {
  const cwd = await makeTmpDir();
  const prevServerFile = process.env.COCKPIT_SETTINGS_FILE;
  process.env.COCKPIT_SETTINGS_FILE = path.join(cwd, 'server-settings.json');
  try {
    await updateServerSettings((s) => { s.a = 1; });
    await updateServerSettings((s) => { s.a = 2; s.b = true; });
    assert.deepEqual(await readServerSettings(), { a: 2, b: true });
    assert.deepEqual(await readdir(cwd), ['server-settings.json']);
  } finally {
    if (prevServerFile === undefined) delete process.env.COCKPIT_SETTINGS_FILE;
    else process.env.COCKPIT_SETTINGS_FILE = prevServerFile;
    await rm(cwd, { recursive: true, force: true });
  }
});

test('updateSettingsFile writes settings with 0o600 permissions (via 0o600 temp file)', async (t) => {
  if (process.platform === 'win32') {
    t.skip('POSIX file modes are not enforced on win32');
    return;
  }
  const cwd = await makeTmpDir();
  try {
    await updateSettingsFile(cwd, (s) => { s.secret = 'ok'; });
    assert.equal((await stat(settingsPath(cwd))).mode & 0o777, 0o600);

    // Even when an existing file had looser permissions, replacing it atomically
    // with the 0o600 temp file leaves the resulting file at 0o600.
    await chmod(settingsPath(cwd), 0o644);
    await updateSettingsFile(cwd, (s) => { s.secret = 'updated'; });
    assert.equal((await stat(settingsPath(cwd))).mode & 0o777, 0o600);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
