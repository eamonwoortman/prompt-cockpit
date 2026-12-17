import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createAcpClient } from '../src/acp-client.js';
import { startCodexSession } from '../src/codex-session.js';
import { startGrokSession } from '../src/grok-session.js';
import { startAntigravitySession } from '../src/antigravity-session.js';
import { setGitGuardSettings } from '../src/git-commit-guard.js';
import { setPullGuardEnabled } from '../src/git-pull-guard.js';
import { setCommandRuleEnabled } from '../src/command-rules.js';

let tempRoot;
let settingsFile;
let prevSettingsEnv;

before(async () => {
  tempRoot = await mkdtemp(path.join(tmpdir(), 'cockpit-provider-guards-'));
  settingsFile = path.join(tempRoot, 'settings.json');
  prevSettingsEnv = process.env.COCKPIT_SETTINGS_FILE;
  process.env.COCKPIT_SETTINGS_FILE = settingsFile;
});

after(async () => {
  if (prevSettingsEnv === undefined) delete process.env.COCKPIT_SETTINGS_FILE;
  else process.env.COCKPIT_SETTINGS_FILE = prevSettingsEnv;
  await rm(tempRoot, { recursive: true, force: true });
});

beforeEach(async () => {
  await writeFile(settingsFile, '{}\n', 'utf8');
});

async function waitFor(predicate, label = 'condition') {
  const deadline = Date.now() + 1000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function createCodexManager() {
  const calls = [];
  const notificationHandlers = new Set();
  let serverRequest;
  return {
    calls,
    ready: async () => {},
    subscribe(handler) {
      notificationHandlers.add(handler);
      return () => notificationHandlers.delete(handler);
    },
    onServerRequest(handler) {
      serverRequest = handler;
      return () => {};
    },
    onClose() {
      return () => {};
    },
    retainThread() {},
    releaseThread() {
      return true;
    },
    async request(method, params) {
      calls.push([method, params]);
      if (method === 'thread/start') return { thread: { id: 'thread-guard-1', model: 'codex-model' } };
      if (method === 'turn/start') return { turn: { id: 'turn-guard-1', status: 'inProgress' } };
      return {};
    },
    requestFromServer(method, params, id = 1) {
      return serverRequest(method, params, id);
    },
  };
}

function createMockGrokConnection() {
  const proc = new EventEmitter();
  let permissionHandler = null;
  const client = {
    async request(method) {
      if (method === 'initialize') return { protocolVersion: 1 };
      if (method === 'session/new') {
        return {
          sessionId: 'grok-guard-1',
          models: { currentModelId: 'grok-4.5', availableModels: [] },
        };
      }
      return {};
    },
    notify() {},
    onRequest(method, fn) {
      if (method === 'session/request_permission') permissionHandler = fn;
    },
    onNotification() {},
    rejectAll() {},
  };
  return {
    connection: { client, proc, getStderr: () => '' },
    askPermission: (params) => permissionHandler(params),
  };
}

function createMockAgyConnection() {
  const proc = new EventEmitter();
  proc.kill = () => {};
  let lineHandler = null;
  let serverReqId = 100;
  const pendingServerRequests = new Map();

  const client = createAcpClient({
    writeLine: (line) => {
      const msg = JSON.parse(line);
      if (msg.method && msg.id != null) {
        Promise.resolve().then(() => {
          let result = {};
          if (msg.method === 'initialize') result = { protocolVersion: 1 };
          if (msg.method === 'session/new') result = { sessionId: 'agy-guard-1', configOptions: [] };
          lineHandler(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
        });
      } else if (msg.id != null && pendingServerRequests.has(msg.id)) {
        pendingServerRequests.get(msg.id)(msg.result);
        pendingServerRequests.delete(msg.id);
      }
    },
    subscribeLine: (h) => {
      lineHandler = h;
    },
  });

  function emitRequest(method, params) {
    const id = ++serverReqId;
    return new Promise((resolve) => {
      pendingServerRequests.set(id, resolve);
      lineHandler(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    });
  }

  return { proc, client, emitRequest };
}

const PERMISSION_OPTIONS = [
  { optionId: 'allow-once', kind: 'allow_once' },
  { optionId: 'reject-once', kind: 'reject_once' },
];

test('codex-session enforces command-rules, git-pull-guard, and git-commit-guard', async () => {
  const manager = createCodexManager();
  const messages = [];
  const approvals = [];
  const states = [];
  const handle = startCodexSession({
    cwd: tempRoot,
    permissionMode: 'default',
    manager,
    onMessage: (m) => messages.push(m),
    onStateChange: (s) => states.push(s),
    onError: (err) => { throw err; },
    onApprovalRequest: (req) => approvals.push(req),
  });

  handle.pushInput('run checks');
  await waitFor(() => manager.calls.some(([m]) => m === 'turn/start'), 'turn/start');

  // 1. git-pull-guard blocks `git pull` without --no-recurse-submodules and steers the turn.
  const pullRes = await manager.requestFromServer('item/commandExecution/requestApproval', {
    threadId: 'thread-guard-1',
    turnId: 'turn-guard-1',
    command: 'git pull origin main',
  }, 10);
  assert.deepEqual(pullRes, { handled: true, result: { decision: 'decline' } });
  assert.ok(messages.some((m) => m.cockpit_popup && /--no-recurse-submodules/.test(m.decision_reason)));
  assert.ok(manager.calls.some(([m, p]) => m === 'turn/steer' && /--no-recurse-submodules/.test(p.input[0].text)));
  assert.equal(approvals.length, 0);

  // Disabling pull guard lets `git pull` reach normal approval.
  await setPullGuardEnabled(false);
  const pullAllowedPromise = manager.requestFromServer('item/commandExecution/requestApproval', {
    threadId: 'thread-guard-1',
    turnId: 'turn-guard-1',
    command: 'git pull origin main',
  }, 11);
  await waitFor(() => approvals.length === 1, 'pull approval after disabling guard');
  handle.resolveApproval(approvals[0].requestId, { behavior: 'allow' });
  assert.deepEqual(await pullAllowedPromise, { handled: true, result: { decision: 'accept' } });

  // 2. command-rules blocks `sed -i` (including legacy execCommandApproval returning 'denied').
  const sedRes = await manager.requestFromServer('execCommandApproval', {
    conversationId: 'thread-guard-1',
    turnId: 'turn-guard-1',
    command: "sed -i 's/a/b/' foo.txt",
  }, 12);
  assert.deepEqual(sedRes, { handled: true, result: { decision: 'denied' } });
  assert.ok(messages.some((m) => m.subtype === 'permission_denied' && /sed -i/.test(m.decision_reason)));

  // Disabling sed-in-place allows it through to user approval.
  await setCommandRuleEnabled('sed-in-place', false);
  const sedAllowedPromise = manager.requestFromServer('item/commandExecution/requestApproval', {
    threadId: 'thread-guard-1',
    turnId: 'turn-guard-1',
    command: "sed -i 's/a/b/' foo.txt",
  }, 13);
  await waitFor(() => approvals.length === 2, 'sed approval after disabling rule');
  handle.resolveApproval(approvals[1].requestId, { behavior: 'allow' });
  assert.deepEqual(await sedAllowedPromise, { handled: true, result: { decision: 'accept' } });

  // command-rules 'ask' (git push / commandConfirmation) prompts operator and honors allow/decline.
  const pushPromise = manager.requestFromServer('item/commandExecution/requestApproval', {
    threadId: 'thread-guard-1',
    turnId: 'turn-guard-1',
    command: 'git push origin main',
  }, 14);
  await waitFor(() => approvals.length === 3, 'git push confirmation');
  assert.equal(approvals[2].approvalKind, 'git-push');
  handle.resolveApproval(approvals[2].requestId, { behavior: 'allow' });
  assert.deepEqual(await pushPromise, { handled: true, result: { decision: 'accept' } });

  // 3. git-commit-guard blocks AI attribution and invalid commit message when enabled.
  const attrRes = await manager.requestFromServer('item/commandExecution/requestApproval', {
    threadId: 'thread-guard-1',
    turnId: 'turn-guard-1',
    command: 'git commit -m "feat: ok\n\nCo-Authored-By: Codex <noreply@openai.com>"',
  }, 15);
  assert.deepEqual(attrRes, { handled: true, result: { decision: 'decline' } });
  assert.ok(messages.some((m) => /AI attribution text/.test(m.decision_reason)));

  await setGitGuardSettings(null, { mode: 'commit', validateCommitMessage: true });
  const badMsgRes = await manager.requestFromServer('item/commandExecution/requestApproval', {
    threadId: 'thread-guard-1',
    turnId: 'turn-guard-1',
    command: 'git commit -m "bad commit title"',
  }, 16);
  assert.deepEqual(badMsgRes, { handled: true, result: { decision: 'decline' } });
  assert.ok(messages.some((m) => /git commit guard/.test(m.decision_reason)));

  handle.close();
});

test('grok-session enforces command-rules, git-pull-guard, and git-commit-guard', async () => {
  const fake = createMockGrokConnection();
  const messages = [];
  const states = [];
  const approvals = [];

  const handle = startGrokSession({
    cwd: tempRoot,
    permissionMode: 'bypassPermissions',
    connectImpl: () => fake.connection,
    onMessage: (m) => messages.push(m),
    onStateChange: (s) => states.push(s),
    onError: (err) => { throw err; },
    onApprovalRequest: (req) => approvals.push(req),
  });

  await waitFor(() => states.includes('idle'), 'grok idle');

  const askCmd = (command, toolCallId) => fake.askPermission({
    toolCall: {
      toolCallId,
      kind: 'execute',
      name: 'run_terminal_command',
      rawInput: { command },
    },
    options: PERMISSION_OPTIONS,
  });

  // 1. command-rules blocks `sed -i` even in bypassPermissions.
  const sedRes = await askCmd("sed -i 's/x/y/' app.js", 'tc-sed');
  assert.deepEqual(sedRes, { outcome: { outcome: 'selected', optionId: 'reject-once' } });
  assert.ok(messages.some((m) => m.subtype === 'permission_denied' && /sed -i/.test(m.decision_reason)));

  // 2. git-pull-guard blocks `git fetch` without --no-recurse-submodules, allows with flag or when disabled.
  const fetchBlocked = await askCmd('git fetch origin', 'tc-fetch-1');
  assert.deepEqual(fetchBlocked, { outcome: { outcome: 'selected', optionId: 'reject-once' } });
  assert.ok(messages.some((m) => m.cockpit_popup && /--no-recurse-submodules/.test(m.decision_reason)));

  const fetchSafe = await askCmd('git fetch --no-recurse-submodules origin', 'tc-fetch-2');
  assert.deepEqual(fetchSafe, { outcome: { outcome: 'selected', optionId: 'allow-once' } });

  await setPullGuardEnabled(false);
  const fetchGuardOff = await askCmd('git fetch origin', 'tc-fetch-3');
  assert.deepEqual(fetchGuardOff, { outcome: { outcome: 'selected', optionId: 'allow-once' } });

  // 3. git-commit-guard blocks AI attribution, allows when set to 'off'.
  const commitBlocked = await askCmd('git commit -m "chore: save\n\nGenerated with Grok"', 'tc-commit-1');
  assert.deepEqual(commitBlocked, { outcome: { outcome: 'selected', optionId: 'reject-once' } });
  assert.ok(messages.some((m) => /AI attribution text/.test(m.decision_reason)));

  await setGitGuardSettings(null, { mode: 'off', validateCommitMessage: false });
  const commitAllowed = await askCmd('git commit -m "chore: save\n\nGenerated with Grok"', 'tc-commit-2');
  assert.deepEqual(commitAllowed, { outcome: { outcome: 'selected', optionId: 'allow-once' } });

  // 4. command-rules 'ask' (force push) prompts operator even in bypassPermissions.
  const pushPromise = askCmd('git push --force origin main', 'tc-push');
  await waitFor(() => approvals.length === 1, 'grok push approval');
  assert.equal(approvals[0].approvalKind, 'git-push');
  handle.resolveApproval(approvals[0].requestId, { behavior: 'deny' });
  assert.deepEqual(await pushPromise, { outcome: { outcome: 'selected', optionId: 'reject-once' } });

  handle.close();
});

test('antigravity-session enforces command-rules, git-pull-guard, and git-commit-guard', async () => {
  const conn = createMockAgyConnection();
  const messages = [];
  const states = [];
  const approvals = [];

  const handle = startAntigravitySession({
    cwd: tempRoot,
    permissionMode: 'bypassPermissions',
    connectImpl: () => conn,
    onMessage: (m) => messages.push(m),
    onStateChange: (s) => states.push(s),
    onError: (err) => { throw err; },
    onApprovalRequest: (req) => approvals.push(req),
  });

  await waitFor(() => states.includes('idle'), 'antigravity idle');

  const askCmd = (command, toolCallId) => conn.emitRequest('session/request_permission', {
    toolCall: {
      toolCallId,
      kind: 'execute',
      name: 'run_command',
      rawInput: { command },
    },
    options: PERMISSION_OPTIONS,
  });

  // 1. command-rules blocks foreground long sleep even in bypassPermissions.
  const sleepBlocked = await askCmd('sleep 45', 'agy-sleep');
  assert.deepEqual(sleepBlocked, { outcome: { outcome: 'selected', optionId: 'reject-once' } });
  assert.ok(messages.some((m) => m.subtype === 'permission_denied' && /long sleep/.test(m.decision_reason)));

  // 2. git-pull-guard blocks `git pull`, allows when flag present or guard disabled.
  const pullBlocked = await askCmd('git pull', 'agy-pull-1');
  assert.deepEqual(pullBlocked, { outcome: { outcome: 'selected', optionId: 'reject-once' } });
  assert.ok(messages.some((m) => m.cockpit_popup && /--no-recurse-submodules/.test(m.decision_reason)));

  const pullSafe = await askCmd('git pull --no-recurse-submodules', 'agy-pull-2');
  assert.deepEqual(pullSafe, { outcome: { outcome: 'selected', optionId: 'allow-once' } });

  await setPullGuardEnabled(false);
  const pullGuardOff = await askCmd('git pull', 'agy-pull-3');
  assert.deepEqual(pullGuardOff, { outcome: { outcome: 'selected', optionId: 'allow-once' } });

  // 3. git-commit-guard blocks AI attribution and invalid commit message when enabled.
  const attrBlocked = await askCmd('git commit -m "fix: x\n\nCo-Authored-By: Antigravity <ai@example.com>"', 'agy-commit-1');
  assert.deepEqual(attrBlocked, { outcome: { outcome: 'selected', optionId: 'reject-once' } });
  assert.ok(messages.some((m) => /AI attribution text/.test(m.decision_reason)));

  await setGitGuardSettings(null, { mode: 'commit', validateCommitMessage: true });
  const badMsgBlocked = await askCmd('git commit -m "missing scope"', 'agy-commit-2');
  assert.deepEqual(badMsgBlocked, { outcome: { outcome: 'selected', optionId: 'reject-once' } });

  // 4. command-rules 'ask' (git push) raises operator confirmation and honors allow.
  const pushPromise = askCmd('git push origin main', 'agy-push');
  await waitFor(() => approvals.length === 1, 'agy push approval');
  assert.equal(approvals[0].approvalKind, 'git-push');
  handle.resolveApproval(approvals[0].requestId, { behavior: 'allow' });
  assert.deepEqual(await pushPromise, { outcome: { outcome: 'selected', optionId: 'allow-once' } });

  handle.close();
});
