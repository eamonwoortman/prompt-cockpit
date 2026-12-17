import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gitPullGuard, setPullGuardEnabled } from '../src/git-pull-guard.js';
import { startSession } from '../src/session.js';

test('git pull and fetch without --no-recurse-submodules are refused with a reason', () => {
  for (const command of [
    'git pull',
    'git fetch origin',
    'git pull --ff-only',
    'git -C D:/repo pull',
    'git status && git fetch',
    'bash -c "git pull"',
    'bash -lc "git pull"',
    'sh -ec "git fetch"',
    '(git pull)',
    '$(git pull)',
    'echo $(git pull)',
    "git pull # don't",
    "echo $'don\\'t' && git pull",
    'powershell -Command "echo `"hi`"; git pull"',
    'echo `" && git pull',
    'echo "unclosed && git pull',
    'git pull "unclosed',
    'git fetch --no-recurse-submodules && git pull',
    'git pull --no-recurse-submodules --recurse-submodules',
  ]) assert.match(gitPullGuard(command) || '', /--no-recurse-submodules/, command);
});

test('compliant and unrelated commands pass', () => {
  for (const command of [
    'git pull --no-recurse-submodules',
    'git fetch --no-recurse-submodules origin',
    'git pull --ff-only --recurse-submodules=no',
    '(git pull --no-recurse-submodules)',
    "git pull --no-recurse-submodules # don't",
    "echo $'don\\'t' && git pull --no-recurse-submodules",
    'git status',
    'git log --grep "git pull"',
    'echo "git pull"',
    'docker pull alpine',
  ]) assert.equal(gitPullGuard(command), null, command);
});

test('the Claude hook denies with a popup until the server-wide switch is off', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pull-guard-'));
  const previous = process.env.COCKPIT_SETTINGS_FILE;
  process.env.COCKPIT_SETTINGS_FILE = path.join(dir, 'settings.json');
  t.after(async () => {
    if (previous === undefined) delete process.env.COCKPIT_SETTINGS_FILE;
    else process.env.COCKPIT_SETTINGS_FILE = previous;
    await rm(dir, { recursive: true, force: true });
  });

  let options;
  const messages = [];
  startSession({
    cwd: process.cwd(),
    onMessage: (m) => messages.push(m),
    onStateChange: () => {},
    onError: () => {},
    queryImpl: (args) => {
      options = args.options;
      return { [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }), interrupt: async () => {} };
    },
  });
  const hook = options.hooks.PreToolUse.find((entry) => entry.matcher === 'Bash|PowerShell').hooks[0];
  const input = { tool_name: 'Bash', tool_input: { command: 'git pull' } };

  assert.equal((await hook(input)).hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(messages.at(-1).cockpit_popup.command, 'git pull');

  await setPullGuardEnabled(false);
  assert.equal((await hook(input)).hookSpecificOutput, undefined);
});
