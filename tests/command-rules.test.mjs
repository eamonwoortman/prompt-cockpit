import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  matchingRules, commandDenial, commandConfirmation, listCommandRules, setCommandRuleEnabled,
} from '../src/command-rules.js';
import { startSession } from '../src/session.js';

async function isolateSettings(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'command-rules-'));
  const previous = process.env.COCKPIT_SETTINGS_FILE;
  process.env.COCKPIT_SETTINGS_FILE = path.join(dir, 'settings.json');
  t.after(async () => {
    if (previous === undefined) delete process.env.COCKPIT_SETTINGS_FILE;
    else process.env.COCKPIT_SETTINGS_FILE = previous;
    await rm(dir, { recursive: true, force: true });
  });
}

const ids = (command, options) => matchingRules(command, options).map((rule) => rule.id);

test('each check recognizes its commands', () => {
  const cases = {
    'sed-in-place': ["sed -i 's/a/b/' f", 'sed -E -i.bak s/a/b/ f', 'ls | xargs sed -i s/a/b/', 'bash -c "sed -i s/a/b/ f"'],
    'heredoc-write': ["cat > f.py <<'EOF'\nx\nEOF", 'cat <<EOF >> notes.md\nx\nEOF', "python - <<'PY'\nx\nPY", 'tee f <<EOF\nx\nEOF'],
    'git-discard': ['git reset --hard HEAD', 'git checkout -- src/a.js', 'git checkout .', 'git restore src/a.js', 'git stash', 'git stash drop', 'git clean -fd'],
    'git-add-all': ['git add -A', 'git add .', 'git -C x add --all'],
    'kill-by-name': ['pkill -f node', 'killall node', 'taskkill //IM node.exe //F', 'Stop-Process -Name node'],
    'force-push': ['git push --force', 'git push -f origin main', 'git push --force-with-lease', 'git push origin +main'],
    'long-sleep': ['sleep 60', 'sleep 2m && ls', 'Start-Sleep -Seconds 90'],
    'drive-scan': ['find / -name x', 'find /d -name x', 'find C:\\ -name x', 'find /mnt/c/ -type f',
      'find "D:\\" -name x', 'find z:\\ -name x', 'find -L d:/ -name x', 'find src e:/ -name x'],
  };
  for (const [id, commands] of Object.entries(cases)) {
    for (const command of commands) assert.ok(ids(command).includes(id), `${id}: ${command}`);
  }
});

test('ordinary commands, quoted text and commit message heredocs pass', () => {
  for (const command of [
    "sed -n '1,5p' f",
    'echo "sed -i s/a/b/ f"',
    "git commit -m \"$(cat <<'EOF'\nfix: stop using sed -i and git stash\nEOF\n)\"",
    "git commit -F - <<'EOF'\nfix: x\n\nsleep 60\nEOF",
    'git reset HEAD~1', 'git checkout -b topic', 'git restore --staged a', 'git stash list', 'git stash pop',
    'git clean -n', 'git add src/a.js', 'git push origin main', 'taskkill //PID 42 //F', 'Stop-Process -Id 42',
    'sleep 5', 'find . -name x', 'find /d/Dev/app -name x',
    'find d:\\Dev -name x', 'find . -path /d -prune',
  ]) assert.deepEqual(ids(command), [], command);
});

test('a sleep that runs in the background is not blocking', () => {
  assert.deepEqual(ids('sleep 600', { background: true }), []);
  assert.deepEqual(ids('sleep 600 &'), []);
  assert.deepEqual(ids('sleep 600 & echo done'), []);
  assert.deepEqual(ids('bash -lc "sleep 600" &'), []);
});

test('quoted or commented <<EOF does not swallow subsequent commands', () => {
  assert.ok(ids('echo "<<EOF"\nsed -i s/a/b/ f').includes('sed-in-place'));
  assert.ok(ids("echo '<<EOF'\nsleep 600").includes('long-sleep'));
  assert.ok(ids('# <<EOF\nsleep 600').includes('long-sleep'));
  assert.ok(ids('echo ok # <<EOF\nsed -i s/a/b/ f').includes('sed-in-place'));
  assert.ok(ids('echo "hello\n<<EOF\nworld"\nsleep 600').includes('long-sleep'));
});

test('backgrounding one sleep does not disable long-sleep for another sleep', () => {
  assert.ok(ids('echo "sleep 1 &" && sleep 600').includes('long-sleep'));
  assert.ok(ids('sleep 1 & sleep 600').includes('long-sleep'));
  assert.ok(ids('sleep 600 & sleep 600').includes('long-sleep'));
  assert.ok(ids('sleep 60 && echo done').includes('long-sleep'));
  assert.ok(ids('bash -lc "sleep 1 & sleep 600"').includes('long-sleep'));
});

test('invocations handle sudo/env flags, shell -lc/-ec, subshells, comments, and unquoted powershell -Command', () => {
  assert.ok(ids('sudo -u root sed -i s/a/b/ f').includes('sed-in-place'));
  assert.ok(ids('env -i FOO=bar sleep 60').includes('long-sleep'));
  assert.ok(ids('sudo -u root env -i FOO=bar pkill -f node').includes('kill-by-name'));
  assert.ok(ids('echo ok && powershell -Command Stop-Process -Name foo').includes('kill-by-name'));
  assert.ok(ids('sudo -u root powershell -Command Stop-Process -Name foo').includes('kill-by-name'));
  assert.ok(ids('bash -lc "sleep 600"').includes('long-sleep'));
  assert.ok(ids('sh -ec "sed -i s/a/b/ f"').includes('sed-in-place'));
  assert.ok(ids('(sleep 600)').includes('long-sleep'));
  assert.ok(ids("sleep 60 # don't").includes('long-sleep'));
  assert.ok(ids("echo $'don\\'t' && sleep 60").includes('long-sleep'));
});

test('heredoc-write detects env and sudo prefixes before interpreters', () => {
  assert.ok(ids('env python3 <<EOF\nprint(1)\nEOF').includes('heredoc-write'));
  assert.ok(ids('env -i FOO=bar python3 <<EOF\nprint(1)\nEOF').includes('heredoc-write'));
  assert.ok(ids('sudo bash <<EOF\necho 1\nEOF').includes('heredoc-write'));
  assert.ok(ids('sudo -u root python3 <<EOF\nprint(1)\nEOF').includes('heredoc-write'));
});

test('checks are server-wide, on by default except the drive search and git add, and switchable', async (t) => {
  await isolateSettings(t);
  const off = (await listCommandRules()).filter((rule) => !rule.enabled).map((rule) => rule.id);
  assert.deepEqual(off, ['git-add-all', 'drive-scan']);
  assert.equal(await commandConfirmation('git add -A'), null);
  await setCommandRuleEnabled('git-add-all', true);
  assert.ok((await listCommandRules()).every((rule) => rule.help));
  assert.equal(await commandDenial('find / -name x'), null);
  await setCommandRuleEnabled('drive-scan', true);
  assert.doesNotMatch(await commandDenial('find / -name x'), /ffind/);
  assert.match(await commandDenial('sed -i s/a/b/ f'), /Edit or Write/);
  assert.equal((await commandConfirmation('git add -A')).toolName, 'CommandCheck');
  assert.equal((await commandConfirmation('git push')).toolName, 'GitPush');
  assert.match((await commandConfirmation('git push --force')).heading, /Force/);
  // A blocked command is never also put to the operator.
  assert.equal(await commandConfirmation('sed -i s/a/b/ f && git push'), null);

  await setCommandRuleEnabled('sed-in-place', false);
  await setCommandRuleEnabled('git-add-all', false);
  assert.equal(await commandDenial('sed -i s/a/b/ f'), null);
  assert.equal(await commandConfirmation('git add -A'), null);
  await assert.rejects(() => setCommandRuleEnabled('nope', false));
});

test('the Claude hooks block one kind and ask about the other', async (t) => {
  await isolateSettings(t);
  await setCommandRuleEnabled('git-add-all', true);
  let options;
  const requests = [];
  const session = startSession({
    cwd: process.cwd(),
    onMessage: () => {},
    onStateChange: () => {},
    onError: () => {},
    onApprovalRequest: (request) => requests.push(request),
    queryImpl: (args) => {
      options = args.options;
      return { [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }), interrupt: async () => {} };
    },
  });
  const run = (command) => Promise.all(options.hooks.PreToolUse
    .filter((entry) => entry.matcher === 'Bash|PowerShell')
    .map((entry) => entry.hooks[0]({ tool_name: 'Bash', tool_input: { command } })));
  const denials = (outputs) => outputs.filter((o) => o.hookSpecificOutput?.permissionDecision === 'deny');

  assert.equal(denials(await run('sleep 120')).length, 1);
  assert.equal(requests.length, 0);

  const pending = run('git add -A');
  while (!requests.length) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(requests[0].approvalKind, 'git-push');
  session.resolveApproval(requests[0].requestId, { behavior: 'deny' });
  assert.equal(denials(await pending).length, 1);
});
