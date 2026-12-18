// Both functions here ARE the fallback path (file_suggestions and
// get_workspace_diff are protocol-only, not public), so
// these tests exercise the real behavior, not a degraded mode of it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileSuggestions, isValidExtraFolder, normalizeExtraFolders, workspaceDiff } from '../src/sdk-adapter.js';

const execFileAsync = promisify(execFile);

async function makeFixtureProject() {
  const root = await mkdtemp(path.join(tmpdir(), 'cockpit-adapter-'));
  await mkdir(path.join(root, 'src'), { recursive: true });
  await mkdir(path.join(root, 'node_modules', 'whatever'), { recursive: true });
  await mkdir(path.join(root, '.git'), { recursive: true });
  await writeFile(path.join(root, 'src', 'session.js'), '// x');
  await writeFile(path.join(root, 'src', 'session-registry.js'), '// x');
  await writeFile(path.join(root, 'README.md'), '# x');
  await writeFile(path.join(root, 'node_modules', 'whatever', 'index.js'), '// should be ignored');
  await writeFile(path.join(root, '.git', 'config'), '# should be ignored');
  return root;
}

test('fileSuggestions matches on relative path, case-insensitively, tagged source: cwd', async () => {
  const root = await makeFixtureProject();
  try {
    const results = await fileSuggestions(root, 'SESSION');
    const paths = results.map((r) => r.path);
    assert.ok(paths.includes(path.join('src', 'session.js')));
    assert.ok(paths.includes(path.join('src', 'session-registry.js')));
    assert.ok(!paths.some((p) => p.includes('node_modules')));
    assert.ok(!paths.some((p) => p.includes('.git')));
    assert.ok(results.every((r) => r.source === 'cwd'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('fileSuggestions with no query returns files up to the cap, still excluding ignored dirs', async () => {
  const root = await makeFixtureProject();
  try {
    const results = await fileSuggestions(root, '');
    assert.ok(results.length > 0);
    assert.ok(!results.some((r) => r.path.includes('node_modules')));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('fileSuggestions merges an extra folder outside cwd, tagging its results with that folder\'s id', async () => {
  const root = await makeFixtureProject();
  const screenshotDir = await mkdtemp(path.join(tmpdir(), 'cockpit-screenshots-'));
  try {
    await writeFile(path.join(screenshotDir, 'Screenshot 2026-08-15.png'), 'x');
    const results = await fileSuggestions(root, '', [{ id: 'screenshots', path: screenshotDir }]);
    const cwdResults = results.filter((r) => r.source === 'cwd');
    const screenshotResults = results.filter((r) => r.source === 'screenshots');
    assert.ok(cwdResults.some((r) => r.path === 'README.md'));
    assert.ok(screenshotResults.some((r) => r.path.endsWith('Screenshot 2026-08-15.png')));
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(screenshotDir, { recursive: true, force: true });
  }
});

test('fileSuggestions sorts an extra folder\'s files newest-first by mtime, not filesystem/alphabetical order', async () => {
  const root = await makeFixtureProject();
  const screenshotDir = await mkdtemp(path.join(tmpdir(), 'cockpit-screenshots-'));
  try {
    // Deliberately named so alphabetical order is the reverse of mtime
    // order - "a-oldest.png" would sort first alphabetically but is the
    // oldest file, "c-newest.png" would sort last alphabetically but is
    // the newest.
    await writeFile(path.join(screenshotDir, 'a-oldest.png'), 'x');
    await writeFile(path.join(screenshotDir, 'b-middle.png'), 'x');
    await writeFile(path.join(screenshotDir, 'c-newest.png'), 'x');
    const now = new Date();
    await utimes(path.join(screenshotDir, 'a-oldest.png'), now, new Date(now.getTime() - 3 * 60_000));
    await utimes(path.join(screenshotDir, 'b-middle.png'), now, new Date(now.getTime() - 2 * 60_000));
    await utimes(path.join(screenshotDir, 'c-newest.png'), now, new Date(now.getTime() - 1 * 60_000));

    const results = await fileSuggestions(root, '', [{ id: 'screenshots', path: screenshotDir }]);
    const names = results.filter((r) => r.source === 'screenshots').map((r) => path.basename(r.path));
    assert.deepEqual(names, ['c-newest.png', 'b-middle.png', 'a-oldest.png']);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(screenshotDir, { recursive: true, force: true });
  }
});

test('fileSuggestions does not recurse into an extra folder\'s subdirectories, so a large nested archive dir cannot crowd out the folder\'s own files', async () => {
  const root = await makeFixtureProject();
  const screenshotDir = await mkdtemp(path.join(tmpdir(), 'cockpit-screenshots-'));
  try {
    // "old" sorts before "Screenshot ..." alphabetically (case-insensitive),
    // so a naive depth-first walk visits it first and, with enough files,
    // can fill the whole per-folder result cap before ever reaching the
    // folder's own top-level files - reproduces the real ~/Screenshots/old/
    // bug where recent screenshots never appeared in the "@" picker.
    const oldDir = path.join(screenshotDir, 'old');
    await mkdir(oldDir, { recursive: true });
    for (let i = 0; i < 20; i += 1) {
      await writeFile(path.join(oldDir, `archived-${i}.png`), 'x');
    }
    await writeFile(path.join(screenshotDir, 'Screenshot 2026-08-17.png'), 'x');

    const results = await fileSuggestions(root, '', [{ id: 'screenshots', path: screenshotDir }]);
    const screenshotResults = results.filter((r) => r.source === 'screenshots');
    assert.ok(
      screenshotResults.some((r) => r.path.endsWith('Screenshot 2026-08-17.png')),
      'the folder\'s own recent file must appear even when a nested subfolder has more files'
    );
    assert.ok(
      !screenshotResults.some((r) => r.path.includes(path.join('old', 'archived'))),
      'nested subfolder contents should be skipped entirely, not walked'
    );
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(screenshotDir, { recursive: true, force: true });
  }
});

test('fileSuggestions merges multiple extra folders, each tagged with its own id', async () => {
  const root = await makeFixtureProject();
  const dirA = await mkdtemp(path.join(tmpdir(), 'cockpit-extra-a-'));
  const dirB = await mkdtemp(path.join(tmpdir(), 'cockpit-extra-b-'));
  try {
    await writeFile(path.join(dirA, 'from-a.png'), 'x');
    await writeFile(path.join(dirB, 'from-b.png'), 'x');
    const results = await fileSuggestions(root, '', [
      { id: 'folder-a', path: dirA },
      { id: 'folder-b', path: dirB },
    ]);
    assert.ok(results.some((r) => r.source === 'folder-a' && r.path.endsWith('from-a.png')));
    assert.ok(results.some((r) => r.source === 'folder-b' && r.path.endsWith('from-b.png')));
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(dirA, { recursive: true, force: true });
    await rm(dirB, { recursive: true, force: true });
  }
});

test('fileSuggestions skips an extra folder\'s walk when it is already inside cwd', async () => {
  const root = await makeFixtureProject();
  try {
    const nestedDir = path.join(root, 'src');
    const results = await fileSuggestions(root, '', [{ id: 'nested', path: nestedDir }]);
    // src/session.js should show up exactly once (from the cwd walk), not
    // duplicated by a redundant second walk of the same subtree.
    const matches = results.filter((r) => r.path === path.join('src', 'session.js'));
    assert.equal(matches.length, 1);
    assert.equal(matches[0].source, 'cwd');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('fileSuggestions still walks an extra folder nested under an ignored dir name, since the cwd walk never actually visits it', async () => {
  const root = await makeFixtureProject();
  try {
    // Path containment alone would call this "already inside cwd" and skip
    // it, but the cwd walk prunes `build/` entirely (IGNORED_DIRS) - so
    // without the fix this folder's own files never appear anywhere.
    const artifactsDir = path.join(root, 'build', 'artifacts');
    await mkdir(artifactsDir, { recursive: true });
    await writeFile(path.join(artifactsDir, 'report.png'), 'x');

    const results = await fileSuggestions(root, '', [{ id: 'artifacts', path: artifactsDir }]);
    assert.ok(
      results.some((r) => r.source === 'artifacts' && r.path.endsWith('report.png')),
      'folder under an ignored dir name must still be walked, not silently skipped as "already covered"'
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('fileSuggestions does not mistake a folder whose name merely contains an ignored-dir substring for a pruned one', async () => {
  const root = await makeFixtureProject();
  try {
    // "dist-notes" contains "dist" but is not the ignored dir itself -
    // segment-based matching must not prune it.
    const notesDir = path.join(root, 'src', 'dist-notes');
    await mkdir(notesDir, { recursive: true });
    await writeFile(path.join(notesDir, 'note.png'), 'x');

    const results = await fileSuggestions(root, '', [{ id: 'notes', path: notesDir }]);
    // Already covered by the cwd walk (src/dist-notes isn't pruned), so it
    // should come back tagged 'cwd', not be double-walked under 'notes'.
    const matches = results.filter((r) => r.path === path.join('src', 'dist-notes', 'note.png'));
    assert.equal(matches.length, 1);
    assert.equal(matches[0].source, 'cwd');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('workspaceDiff returns real `git diff` output for a modified tracked file', async () => {
  const root = await makeFixtureProject();
  try {
    await execFileAsync('git', ['init', '-q'], { cwd: root });
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: root });
    await execFileAsync('git', ['add', '-A'], { cwd: root });
    await execFileAsync('git', ['commit', '-q', '-m', 'init'], { cwd: root });

    await writeFile(path.join(root, 'README.md'), '# x\nchanged\n');
    const result = await workspaceDiff(root);
    assert.equal(result.source, 'git');
    assert.match(result.diff, /README\.md/);
    assert.match(result.diff, /\+changed/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('workspaceDiff on a non-git directory reports the error instead of throwing', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'cockpit-adapter-nogit-'));
  try {
    const result = await workspaceDiff(root);
    assert.equal(result.diff, '');
    assert.ok(result.error);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('workspaceDiff modes split unstaged, staged and HEAD views and reject unknown modes', async () => {
  const root = await makeFixtureProject();
  try {
    const git = (...args) => execFileAsync('git', args, { cwd: root });
    await git('init', '-q');
    await git('config', 'user.email', 'test@example.com');
    await git('config', 'user.name', 'Test');
    await git('add', '-A');
    await git('commit', '-q', '-m', 'init');

    await writeFile(path.join(root, 'README.md'), '# x\nstaged-line\n');
    await git('add', 'README.md');
    await writeFile(path.join(root, 'README.md'), '# x\nstaged-line\nunstaged-line\n');

    const unstaged = await workspaceDiff(root, 'unstaged');
    assert.match(unstaged.diff, /\+unstaged-line/);
    assert.doesNotMatch(unstaged.diff, /\+staged-line/);
    const staged = await workspaceDiff(root, 'staged');
    assert.match(staged.diff, /\+staged-line/);
    assert.doesNotMatch(staged.diff, /\+unstaged-line/);
    const head = await workspaceDiff(root, 'head');
    assert.match(head.diff, /\+staged-line/);
    assert.match(head.diff, /\+unstaged-line/);
    assert.equal((await workspaceDiff(root)).diff, unstaged.diff);

    const bad = await workspaceDiff(root, '--output=evil');
    assert.equal(bad.diff, '');
    assert.match(bad.error, /unknown diff mode/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('workspaceDiff includes untracked files in unstaged and head views, not staged', async () => {
  const root = await makeFixtureProject();
  try {
    const git = (...args) => execFileAsync('git', args, { cwd: root });
    await git('init', '-q');
    await git('config', 'user.email', 'test@example.com');
    await git('config', 'user.name', 'Test');
    await git('add', '-A');
    await git('commit', '-q', '-m', 'init');
    await writeFile(path.join(root, 'brand new.txt'), 'fresh-line\n');

    for (const mode of ['unstaged', 'head']) {
      const { diff, error } = await workspaceDiff(root, mode);
      assert.equal(error, undefined);
      assert.match(diff, /brand new\.txt/, mode);
      assert.match(diff, /\+fresh-line/, mode);
    }
    assert.doesNotMatch((await workspaceDiff(root, 'staged')).diff, /brand new/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('workspaceDiff stubs an untracked file that overflows the buffer without corrupting the next file', async () => {
  const root = await makeFixtureProject();
  try {
    const git = (...args) => execFileAsync('git', args, { cwd: root });
    await git('init', '-q');
    await git('config', 'user.email', 'test@example.com');
    await git('config', 'user.name', 'Test');
    await git('add', '-A');
    await git('commit', '-q', '-m', 'init');
    await writeFile(path.join(root, 'big.txt'), `${'x'.repeat(99)}\n`.repeat(50));
    await writeFile(path.join(root, 'small.txt'), 'tiny\n');

    const { diff, error } = await workspaceDiff(root, 'unstaged', { maxBuffer: 2000 });
    assert.equal(error, undefined);
    assert.match(diff, /^diff --git a\/big\.txt b\/big\.txt\nnew file mode 100644\nFile too large to diff\.$/m);
    assert.match(diff, /^diff --git a\/small\.txt b\/small\.txt$/m);
    assert.match(diff, /^\+tiny$/m);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('workspaceDiff bounds untracked file count and total untracked diff bytes', async () => {
  const root = await makeFixtureProject();
  try {
    const git = (...args) => execFileAsync('git', args, { cwd: root });
    await git('init', '-q');
    await git('config', 'user.email', 'test@example.com');
    await git('config', 'user.name', 'Test');
    await git('add', '-A');
    await git('commit', '-q', '-m', 'init');

    for (let i = 1; i <= 5; i += 1) {
      await writeFile(path.join(root, `u${i}.txt`), `${'a'.repeat(120)}\n`);
    }

    const cappedFiles = await workspaceDiff(root, 'unstaged', { maxUntrackedFiles: 2 });
    assert.equal(cappedFiles.error, undefined);
    const diffHeaders = cappedFiles.diff.match(/^diff --git /gm) || [];
    assert.equal(diffHeaders.length, 2);

    const cappedBytes = await workspaceDiff(root, 'unstaged', { maxUntrackedBytes: 400 });
    assert.equal(cappedBytes.error, undefined);
    assert.ok(Buffer.byteLength(cappedBytes.diff) <= 400);
    assert.match(cappedBytes.diff, /u1\.txt/);
    assert.doesNotMatch(cappedBytes.diff, /u5\.txt/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('fileSuggestions skips malformed, relative, and non-directory extraFolders without crashing', async () => {
  const root = await makeFixtureProject();
  const validExtra = await mkdtemp(path.join(tmpdir(), 'cockpit-extra-valid-'));
  const filePath = path.join(validExtra, 'not-a-dir.txt');
  try {
    await writeFile(filePath, 'x');
    const badEntries = [
      null,
      undefined,
      'not-an-object',
      ['screens', validExtra],
      { id: '', path: validExtra },
      { id: '   ', path: validExtra },
      { id: 123, path: validExtra },
      { id: 'no-path' },
      { id: 'num-path', path: 42 },
      { id: 'arr-path', path: [validExtra] },
      { id: 'nul-path', path: `${validExtra}\0` },
      { id: 'rel-dot', path: '.' },
      { id: 'rel-parent', path: '../' },
      { id: 'file-path', path: filePath },
      { id: 'missing-dir', path: path.join(validExtra, 'does-not-exist') },
    ];

    for (const entry of badEntries) {
      assert.equal(isValidExtraFolder(entry), false);
    }
    assert.equal(isValidExtraFolder({ id: 'valid', path: validExtra }), true);
    assert.deepEqual(normalizeExtraFolders([...badEntries, { id: 'valid', path: validExtra }]), [
      { id: 'valid', path: validExtra },
    ]);

    const results = await fileSuggestions(root, '', [...badEntries, { id: 'valid', path: validExtra }]);
    assert.ok(results.some((r) => r.source === 'cwd' && r.path === 'README.md'));
    assert.ok(results.some((r) => r.source === 'valid' && r.path.endsWith('not-a-dir.txt')));
    assert.ok(results.every((r) => r.source === 'cwd' || r.source === 'valid'));
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(validExtra, { recursive: true, force: true });
  }
});
