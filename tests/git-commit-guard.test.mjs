import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  commandHasGitPush,
  commandTripsGuard,
  InvalidGitGuardError,
  readGitGuardSettingsState,
  setGitGuardMode,
  setGitGuardSettings,
  unwrapShellCommand,
  updateGitGuardSettings,
  validateCommitCommand,
  validateScopedCommitMessage,
  GIT_GUARD_MODES,
} from '../src/git-commit-guard.js';

test('GIT_GUARD_MODES lists the three supported modes', () => {
  assert.deepEqual(GIT_GUARD_MODES, ['commit', 'all', 'off']);
});

test('mode off never trips regardless of content', () => {
  assert.equal(commandTripsGuard('git commit -m "x\n\nCo-Authored-By: y"', 'off'), false);
  assert.equal(commandTripsGuard('gh pr create --body "Generated with Claude Code"', 'off'), false);
});

test('mode all trips on a Co-Authored-By trailer anywhere', () => {
  assert.equal(commandTripsGuard('echo "Co-Authored-By: foo"', 'all'), true);
  assert.equal(commandTripsGuard('echo "co-authored-by: foo"', 'all'), true);
});

test('mode all trips on a Generated with Claude Code line anywhere', () => {
  assert.equal(commandTripsGuard('echo "Generated with Claude Code"', 'all'), true);
  assert.equal(commandTripsGuard('echo "generated   with   claude   code"', 'all'), true);
});

test('mode all ignores commands with neither phrase', () => {
  assert.equal(commandTripsGuard('git commit -m "fix bug"', 'all'), false);
});

test('mode commit only trips on git commit / gh pr create/edit shapes', () => {
  assert.equal(commandTripsGuard('git commit -m "x\n\nCo-Authored-By: y"', 'commit'), true);
  assert.equal(commandTripsGuard('gh pr create --body "Generated with Claude Code"', 'commit'), true);
  assert.equal(commandTripsGuard('gh pr edit 12 --body "Generated with Claude Code"', 'commit'), true);
});

test('mode commit ignores the phrase in unrelated commands', () => {
  assert.equal(commandTripsGuard('grep -r "Co-Authored-By" .', 'commit'), false);
  assert.equal(commandTripsGuard('echo "Generated with Claude Code"', 'commit'), false);
});

test('non-string command never trips', () => {
  assert.equal(commandTripsGuard(undefined, 'all'), false);
  assert.equal(commandTripsGuard(null, 'commit'), false);
});

test('scoped commit validator accepts the /commit message format', () => {
  assert.deepEqual(validateScopedCommitMessage('session: preserve settings'), { valid: true });
  assert.deepEqual(validateScopedCommitMessage('session: preserve settings\n\n- keep live values\n- add regression coverage'), { valid: true });
});

test('scoped commit validator accepts a comma-separated multi-scope title', () => {
  assert.deepEqual(validateScopedCommitMessage('engine, graph: material GPU bindings built by LoadMaterial.'), { valid: true });
  assert.deepEqual(validateScopedCommitMessage('engine,graph,ui: share bindings'), { valid: true });
});

test('scoped commit validator still rejects prose or malformed multi-scope titles', () => {
  assert.equal(validateScopedCommitMessage('fix the reset bug: details').valid, false);
  assert.equal(validateScopedCommitMessage('engine, : oops').valid, false);
  assert.equal(validateScopedCommitMessage(', graph: oops').valid, false);
});

test('scoped commit validator rejects messages outside the skill format', () => {
  assert.equal(validateScopedCommitMessage('Fix the reset bug').valid, false);
  assert.equal(validateScopedCommitMessage('session: fix\n\nexplanation').valid, false);
  assert.equal(validateScopedCommitMessage('session: fix\n\n- one\n- two\n- three\n- four\n- five').valid, false);
  assert.equal(validateScopedCommitMessage('session: fix\n\n- use — here').valid, false);
});

test('commit command validator inspects -m and rejects opaque messages', async () => {
  assert.equal((await validateCommitCommand('git commit -m "session: preserve settings"', process.cwd())).valid, true);
  assert.equal((await validateCommitCommand('git -C . commit -m "Fix the reset bug"', process.cwd())).valid, false);
  assert.equal((await validateCommitCommand('git commit -am "session: preserve settings"', process.cwd())).valid, true);
  const opaque = await validateCommitCommand('git commit', process.cwd());
  assert.equal(opaque.valid, false);
  assert.match(opaque.reason, /not visible/);
});

test('title -m plus one body -m is accepted; one -m per bullet is rejected with the fix spelled out', async () => {
  const check = async (command) => validateCommitCommand(command, process.cwd());
  assert.equal((await check('git commit -m "scope: title" -m "- one\n- two"')).valid, true);
  assert.equal((await check('git commit -m "scope: title" -m "- one"')).valid, true);

  const perBullet = await check('git commit -m "scope: title" -m "- one" -m "- two"');
  assert.equal(perBullet.valid, false, 'git would insert a blank line between the bullets');
  assert.match(perBullet.reason, /no blank lines between bullets.*one -m/);
});

// Codex hands the guard `powershell.exe -Command '<script>'`; the wrapper's
// closing quote used to read as unbalanced quoting and block every commit.
test('commit command validator looks through a PowerShell/bash -c wrapper', async () => {
  const ps = '"C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command';
  const check = async (command) => validateCommitCommand(command, process.cwd());
  assert.equal((await check(`${ps} 'git commit -m "assets: relocate shared content"'`)).valid, true);
  assert.equal((await check(`${ps} "git commit -m \\"assets: relocate shared content\\""`)).valid, true);
  assert.equal((await check(`bash -lc 'git commit -m "assets: relocate shared content"'`)).valid, true);
  assert.equal((await check(
    `${ps} 'git diff --cached --check\nif ($LASTEXITCODE -eq 0) { git commit -m "assets: relocate shared content" }'`,
  )).valid, true);
  // Still validates the inner message, not just waves wrapped commits through.
  assert.equal((await check(`${ps} 'git commit -m "Fix the reset bug"'`)).valid, false);
  assert.equal((await check(`${ps} 'git commit --dry-run'`)).valid, false);
});

test('commit command validator inspects a -F message file', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'prompt-cockpit-commit-'));
  const file = path.join(dir, 'message.txt');
  try {
    await writeFile(file, 'session: preserve settings\n\n- validate the final message\n', 'utf8');
    const result = await validateCommitCommand(`git commit -F '${file}'`, dir);
    assert.equal(result.valid, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('value-less git global flags before commit do not bypass attribution or validation', async () => {
  assert.equal(commandTripsGuard('git --no-pager -C . commit -m "x\n\nCo-Authored-By: y"', 'commit'), true);
  assert.equal(commandTripsGuard('git --no-pager --bare -C . commit -m "x\n\nGenerated with Claude Code"', 'commit'), true);
  assert.equal(commandTripsGuard('git -c user.name="John Doe" commit -m "x\n\nCo-Authored-By: y"', 'commit'), true);

  assert.equal((await validateCommitCommand('git --no-pager -C . commit -m "Fix the reset bug"', process.cwd())).valid, false);
  assert.equal((await validateCommitCommand('git --no-pager -C . commit -m "session: preserve settings"', process.cwd())).valid, true);
  assert.equal((await validateCommitCommand('git -c user.name="John Doe" commit -m "Fix the reset bug"', process.cwd())).valid, false);
  assert.equal((await validateCommitCommand('git -c user.name="John Doe" commit -m "session: preserve settings"', process.cwd())).valid, true);
});

test('commandHasGitPush handles comments, ANSI-C quotes, PowerShell escapes, subshells, -lc, and unclosed quotes', () => {
  for (const command of [
    "git push # don't",
    "echo $'don\\'t' && git push",
    'powershell -Command "echo `"hi`"; git push"',
    'echo `" && git push',
    'bash -lc "git push"',
    'sh -ec "git push"',
    '(git push)',
    '$(git push)',
    'echo $(git push)',
    'echo "unclosed && git push',
    'git push "unclosed',
  ]) {
    assert.equal(commandHasGitPush(command), true, command);
  }

  for (const command of [
    'git status # git push',
    'git log --grep=#1',
    'git status && echo "unclosed',
  ]) {
    assert.equal(commandHasGitPush(command), false, command);
  }
});

test('commit command validator ignores positional filenames containing m', async () => {
  const check = async (command) => validateCommitCommand(command, process.cwd());
  assert.equal((await check('git commit -m "feat: ok" README.md')).valid, true);
  assert.equal((await check('git commit -am "feat: ok" src/main.js')).valid, true);
  assert.equal((await check('git commit -m "feat: ok" -- README.md')).valid, true);
  assert.equal((await check('git commit -am "Fix bug" README.md')).valid, false);
});

test('unwrapShellCommand only strips matching outer quotes and preserves multi-segment quoting', async () => {
  assert.equal(unwrapShellCommand('bash -c "echo a" && "echo b"'), '"echo a" && "echo b"');
  assert.equal(unwrapShellCommand("bash -c 'echo a' && 'echo b'"), "'echo a' && 'echo b'");
  assert.equal(unwrapShellCommand('bash -c \'"echo a" && "echo b"\''), '"echo a" && "echo b"');
  assert.equal(unwrapShellCommand('bash -c "git commit -m \\"feat: ok\\""'), 'git commit -m "feat: ok"');
  assert.equal(
    unwrapShellCommand('powershell -Command \'git commit -m "feat: \'\'ok\'\'"\''),
    'git commit -m "feat: \'\'ok\'\'"',
  );

  const check = async (command) => validateCommitCommand(command, process.cwd());
  assert.equal((await check('bash -c "echo a" && git commit -m "feat: ok"')).valid, true);
  assert.equal((await check('powershell -Command "echo a" ; git commit -m "feat: ok"')).valid, true);
});

test('commit command validator rejects non-regular or oversized -F message files before reading', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'prompt-cockpit-commit-'));
  const hugeFile = path.join(dir, 'huge.txt');
  try {
    const dirResult = await validateCommitCommand(`git commit -F '${dir}'`, dir);
    assert.equal(dirResult.checked, true);
    assert.equal(dirResult.valid, false);
    assert.match(dirResult.reason, /not a regular file/);

    if (process.platform !== 'win32') {
      const devZeroResult = await validateCommitCommand('git commit -F /dev/zero', dir);
      assert.equal(devZeroResult.checked, true);
      assert.equal(devZeroResult.valid, false);
      assert.match(devZeroResult.reason, /not a regular file/);
    }

    await writeFile(hugeFile, 'session: ok\n\n- ' + 'a'.repeat(1024 * 1024), 'utf8');
    const hugeResult = await validateCommitCommand(`git commit -F '${hugeFile}'`, dir);
    assert.equal(hugeResult.checked, true);
    assert.equal(hugeResult.valid, false);
    assert.match(hugeResult.reason, /exceeds 1 MB/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('setGitGuardSettings, setGitGuardMode, and updateGitGuardSettings persist globally and validate inputs', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'prompt-cockpit-guard-settings-'));
  const prevSettingsFile = process.env.COCKPIT_SETTINGS_FILE;
  process.env.COCKPIT_SETTINGS_FILE = path.join(dir, 'settings.json');
  try {
    assert.deepEqual(await readGitGuardSettingsState(), {
      mode: 'all',
      validateCommitMessage: false,
      configured: false,
    });

    await assert.rejects(
      () => setGitGuardSettings({ mode: 'bogus', validateCommitMessage: false }),
      InvalidGitGuardError,
    );
    await assert.rejects(
      () => setGitGuardSettings({ mode: 'commit', validateCommitMessage: 'yes' }),
      InvalidGitGuardError,
    );
    await assert.rejects(
      () => setGitGuardMode('bogus'),
      InvalidGitGuardError,
    );

    const saved = await setGitGuardSettings({ mode: 'commit', validateCommitMessage: true });
    assert.deepEqual(saved, { mode: 'commit', validateCommitMessage: true });
    assert.deepEqual(await readGitGuardSettingsState(), {
      mode: 'commit',
      validateCommitMessage: true,
      configured: true,
    });

    const modeOnly = await setGitGuardMode('off');
    assert.deepEqual(modeOnly, { mode: 'off', validateCommitMessage: true });

    const patched = await updateGitGuardSettings({ validateCommitMessage: false });
    assert.deepEqual(patched, { mode: 'off', validateCommitMessage: false });

    // Concurrent partial updates must merge inside updateServerSettings without losing either field.
    await Promise.all([
      updateGitGuardSettings({ mode: 'commit' }),
      updateGitGuardSettings({ validateCommitMessage: true }),
    ]);
    assert.deepEqual(await readGitGuardSettingsState(), {
      mode: 'commit',
      validateCommitMessage: true,
      configured: true,
    });

    await assert.rejects(
      () => updateGitGuardSettings({ mode: 'invalid' }),
      InvalidGitGuardError,
    );
  } finally {
    if (prevSettingsFile === undefined) delete process.env.COCKPIT_SETTINGS_FILE;
    else process.env.COCKPIT_SETTINGS_FILE = prevSettingsFile;
    await rm(dir, { recursive: true, force: true });
  }
});
