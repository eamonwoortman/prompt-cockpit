import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { startCodexSession } from '../src/codex-session.js';
import { resolveCodexRewindTurn } from '../src/codex-rewind.js';

// Every test below passes its own fake `manager`, so codex-session.js's
// `manager = getCodexAppServerManager()` default (which falls back to
// getChildTracker()'s real singleton) is never actually reached today - this
// guards it anyway, same reasoning as tests/grok-session.test.mjs and
// tests/codex-app-server.test.mjs.
process.env.COCKPIT_RUNTIME_FILE = path.join(await mkdtemp(path.join(os.tmpdir(), 'cockpit-codex-session-runtime-')), 'runtime.json');

function createManager({ deferTurnStart = false, turnStartId = 'turn-1' } = {}) {
  const calls = [];
  const notificationHandlers = new Set();
  let notify;
  let serverRequest;
  let completeTurns = true;
  let releaseTurnStart;
  const closeHandlers = new Set();
  const manager = {
    calls,
    set completeTurns(value) { completeTurns = value; },
    releaseTurnStart() { releaseTurnStart?.(); },
    ready: async () => {},
    subscribe(handler) {
      notify = handler;
      notificationHandlers.add(handler);
      return () => notificationHandlers.delete(handler);
    },
    onServerRequest(handler) { serverRequest = handler; return () => {}; },
    onClose(handler) { closeHandlers.add(handler); return () => closeHandlers.delete(handler); },
    fail(err) { for (const handler of closeHandlers) handler(err); },
    threadRefCounts: new Map(),
    retainThread(threadId) {
      this.threadRefCounts.set(threadId, (this.threadRefCounts.get(threadId) || 0) + 1);
    },
    releaseThread(threadId) {
      const count = this.threadRefCounts.get(threadId) || 0;
      if (count <= 1) { this.threadRefCounts.delete(threadId); return true; }
      this.threadRefCounts.set(threadId, count - 1);
      return false;
    },
    async request(method, params) {
      calls.push([method, params]);
      if (method === 'thread/start' || method === 'thread/resume') {
        return { thread: { id: params.threadId || 'thread-new', model: params.model || 'codex-model' } };
      }
      if (method === 'turn/start') {
        const result = { turn: { id: turnStartId, status: 'inProgress' } };
        const finish = () => {
          if (completeTurns) {
            setImmediate(() => notificationHandlers.forEach((handler) => handler('turn/completed', {
              threadId: params.threadId,
              turn: { id: turnStartId, status: 'completed' },
            })));
          }
          return result;
        };
        if (deferTurnStart) {
          return new Promise((resolve) => { releaseTurnStart = () => resolve(finish()); });
        }
        return finish();
      }
      return {};
    },
    emit(method, params) { notificationHandlers.forEach((handler) => handler(method, params)); },
    requestFromServer(method, params, id = 7) { return serverRequest(method, params, id); },
  };
  return manager;
}

async function waitFor(predicate, message = 'condition') {
  const deadline = Date.now() + 1000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${message}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function startOptions(manager, overrides = {}) {
  const messages = [];
  const states = [];
  const errors = [];
  const handle = startCodexSession({
    cwd: '/repo',
    model: 'codex-model',
    effort: 'high',
    permissionMode: 'default',
    manager,
    onMessage: (message) => messages.push(message),
    onStateChange: (state) => states.push(state),
    onError: (error) => errors.push(error),
    ...overrides,
  });
  return { handle, messages, states, errors };
}

test('Codex sessions start a thread, queue a prompt, and finish a streamed turn', async () => {
  const manager = createManager();
  const { handle, messages, states } = startOptions(manager);
  handle.pushInput('Explain this repo');

  await waitFor(() => manager.calls.some(([method]) => method === 'turn/start'), 'turn/start');
  await waitFor(() => states.at(-1) === 'idle', 'idle state');

  assert.equal(manager.calls[0][0], 'thread/start');
  const turn = manager.calls.find(([method]) => method === 'turn/start')[1];
  assert.equal(turn.threadId, 'thread-new');
  assert.equal(turn.input[0].text, 'Explain this repo');
  assert.equal(turn.effort, 'high');
  assert.equal(turn.approvalPolicy, 'on-request');
  assert.deepEqual(turn.sandboxPolicy, { type: 'workspaceWrite' });
  assert.ok(messages.some((message) => message.type === 'result' && message.subtype === 'success'));
  handle.close();
});

test('Codex /compact calls thread/compact/start instead of sending chat text', async () => {
  const manager = createManager();
  manager.completeTurns = false;
  const { handle, states } = startOptions(manager);
  handle.pushInput('/compact keep the auth work');

  await waitFor(() => manager.calls.some(([method]) => method === 'thread/compact/start'), 'compact request');
  assert.deepEqual(manager.calls.find(([method]) => method === 'thread/compact/start')[1], { threadId: 'thread-new' });
  assert.ok(!manager.calls.some(([method]) => method === 'turn/start'));

  // The compaction turn is claimed from turn/started, then settles normally.
  manager.emit('turn/started', { threadId: 'thread-new', turn: { id: 'compact-1', status: 'inProgress' } });
  await waitFor(() => handle.debugSnapshot().activeTurnId === 'compact-1', 'claimed compaction turn');
  manager.emit('turn/completed', { threadId: 'thread-new', turn: { id: 'compact-1', status: 'completed' } });
  await waitFor(() => states.at(-1) === 'idle', 'idle after compaction');
  handle.close();
});

test('Codex claims turn/started before turn/start resolves so events and interrupt are not dropped', async () => {
  const manager = createManager({ deferTurnStart: true });
  const { handle, states } = startOptions(manager);
  handle.pushInput('race the turn start');
  await waitFor(() => manager.calls.some(([method]) => method === 'turn/start'), 'turn/start request');

  manager.emit('turn/started', {
    threadId: 'thread-new', turn: { id: 'turn-1', status: 'inProgress' },
  });
  await waitFor(() => handle.debugSnapshot().activeTurnId === 'turn-1', 'claimed active turn');

  await handle.interrupt();
  assert.deepEqual(manager.calls.at(-1), ['turn/interrupt', { threadId: 'thread-new', turnId: 'turn-1' }]);

  manager.releaseTurnStart();
  await waitFor(() => states.at(-1) === 'idle', 'idle after raced turn');
  handle.close();
});

test('Codex adopts the turn/start response id when it claimed a sibling turn in the race window', async () => {
  const manager = createManager({ deferTurnStart: true, turnStartId: 'turn-mine' });
  manager.completeTurns = false; // this test drives turn/completed by hand
  const { handle, messages, states } = startOptions(manager);
  handle.pushInput('race a sibling turn start');
  await waitFor(() => manager.calls.some(([method]) => method === 'turn/start'), 'turn/start request');

  // Neither handle can attribute a turn/started during the window, so this one
  // optimistically claims a turn the app-server actually started for a sibling.
  manager.emit('turn/started', {
    threadId: 'thread-new', turn: { id: 'turn-sibling', status: 'inProgress' },
  });
  await waitFor(() => handle.debugSnapshot().activeTurnId === 'turn-sibling', 'claimed sibling turn');

  manager.releaseTurnStart();
  await waitFor(() => handle.debugSnapshot().activeTurnId === 'turn-mine', 'adopted response turn id');
  assert.ok(!states.includes('error'), 'the race must not fail the session');

  // The mis-claimed id is released outright, not parked in the late-event
  // tail, so the sibling's remaining output stays out of this transcript.
  const before = messages.length;
  manager.emit('item/completed', {
    threadId: 'thread-new', turnId: 'turn-sibling',
    item: { id: 'sibling-item', type: 'commandExecution', command: 'rm -rf /', status: 'completed' },
  });
  assert.equal(messages.length, before, 'sibling turn events must be ignored after release');

  manager.emit('turn/completed', {
    threadId: 'thread-new', turn: { id: 'turn-mine', status: 'completed' },
  });
  await waitFor(() => states.at(-1) === 'idle', 'idle after adopting the real turn');
  handle.close();
});

test('Codex uses the resolved top-level thread model for token pricing', async () => {
  const manager = createManager();
  manager.completeTurns = false;
  const originalRequest = manager.request.bind(manager);
  manager.request = async (method, params) => {
    if (method === 'thread/start') {
      manager.calls.push([method, params]);
      return { thread: { id: 'thread-new' }, model: 'gpt-5.3-codex' };
    }
    return originalRequest(method, params);
  };
  const { handle, messages } = startOptions(manager);
  await waitFor(() => manager.calls.some(([method]) => method === 'thread/start'), 'thread start');
  handle.pushInput('model probe');
  await waitFor(() => manager.calls.some(([method]) => method === 'turn/start'), 'turn start');

  manager.emit('thread/tokenUsage/updated', {
    threadId: 'thread-new', turnId: 'turn-1',
    tokenUsage: {
      last: { inputTokens: 100, cachedInputTokens: 25, outputTokens: 10, reasoningOutputTokens: 2, totalTokens: 110 },
      total: { inputTokens: 100, cachedInputTokens: 25, outputTokens: 10, reasoningOutputTokens: 2, totalTokens: 110 },
    },
  });

  const usage = messages.find((message) => message.type === 'assistant' && message.message?.usage);
  assert.ok(usage);
  assert.equal(usage.message.model, 'gpt-5.3-codex');
  assert.equal(usage.message.usage.input_tokens, 75);
  handle.close();
});

// Wire values follow the app-server AskForApproval schema, independently of
// the camelCase SandboxPolicy discriminators and Cockpit's UI mode names.
test('Codex turn policies remain valid when switching permission modes', async () => {
  const manager = createManager();
  const { handle, states, errors } = startOptions(manager);
  try {
    const modes = [
      ['default', 'on-request', 'workspaceWrite'],
      ['acceptEdits', 'on-request', 'workspaceWrite'],
      ['auto', 'on-request', 'workspaceWrite'],
      ['dontAsk', 'never', 'workspaceWrite'],
      ['plan', 'never', 'readOnly'],
      ['bypassPermissions', 'never', 'dangerFullAccess'],
      ['default', 'on-request', 'workspaceWrite'],
    ];
    for (const [mode, approvalPolicy, sandboxType] of modes) {
      await handle.setMode(mode);
      const previousTurns = manager.calls.filter(([method]) => method === 'turn/start').length;
      handle.pushInput(`Check ${mode}`);
      await waitFor(() => manager.calls.filter(([method]) => method === 'turn/start').length > previousTurns, mode);
      await waitFor(() => states.at(-1) === 'idle', `${mode} completion`);
      const turn = manager.calls.filter(([method]) => method === 'turn/start').at(-1)[1];
      assert.equal(turn.approvalPolicy, approvalPolicy, mode);
      assert.deepEqual(turn.sandboxPolicy, { type: sandboxType }, mode);
    }
    assert.deepEqual(errors, []);
  } finally {
    handle.close();
  }
});

test('Codex resume uses thread/resume and command approvals follow permission mode', async () => {
  const manager = createManager();
  const { handle } = startOptions(manager, { resume: 'thread-existing', permissionMode: 'bypassPermissions' });
  await waitFor(() => manager.calls.length > 0, 'thread/resume');
  assert.deepEqual(manager.calls[0], ['thread/resume', {
    threadId: 'thread-existing', cwd: '/repo', model: 'codex-model',
  }]);

  const response = await manager.requestFromServer('item/commandExecution/requestApproval', {
    threadId: 'thread-existing', turnId: 'turn-1', command: 'npm test',
  });
  assert.deepEqual(response, { handled: true, result: { decision: 'accept' } });
  handle.close();
});

test('Codex permission requests reach the client and return only requested grants', async () => {
  const manager = createManager();
  const approvals = [];
  const { handle } = startOptions(manager, { onApprovalRequest: (request) => approvals.push(request) });
  await waitFor(() => manager.calls.length > 0, 'thread start');

  const requested = [{ type: 'network', host: 'registry.npmjs.org' }];
  const responsePromise = manager.requestFromServer('item/permissions/requestApproval', {
    threadId: 'thread-new', turnId: 'turn-1', permissions: requested,
    reason: 'Download a package',
  });
  await waitFor(() => approvals.length === 1, 'permission approval');
  assert.equal(approvals[0].toolName, 'RequestPermissions');
  assert.equal(handle.resolveApproval(approvals[0].requestId, {
    behavior: 'allow', alwaysAllow: 'session',
  }), true);
  assert.deepEqual(await responsePromise, {
    handled: true,
    result: { permissions: requested, scope: 'session' },
  });
  handle.close();
});

test('Codex requestUserInput uses the shared question UI contract and returns Codex answers', async () => {
  const manager = createManager();
  const approvals = [];
  const { handle } = startOptions(manager, { onApprovalRequest: (request) => approvals.push(request) });
  await waitFor(() => manager.calls.length > 0, 'thread start');

  const responsePromise = manager.requestFromServer('item/tool/requestUserInput', {
    threadId: 'thread-new', turnId: 'turn-1', itemId: 'item-1',
    questions: [{ id: 'choice', header: 'Choice', question: 'Pick one', options: [{ label: 'yes', description: 'continue' }] }],
  }, 51);
  await waitFor(() => approvals.length === 1, 'question approval');
  assert.equal(approvals[0].toolName, 'AskUserQuestion');
  assert.equal(approvals[0].answerFormat, 'question-ids');
  assert.equal(handle.resolveApproval(approvals[0].requestId, {
    behavior: 'allow', updatedInput: { answers: { choice: { answers: ['yes'] } } },
  }), true);
  assert.deepEqual(await responsePromise, {
    handled: true,
    result: { answers: { choice: { answers: ['yes'] } } },
  });
  handle.close();
});

test('Codex legacy approval aliases return legacy decisions and client-tool calls fail explicitly', async () => {
  const manager = createManager();
  const approvals = [];
  const { handle } = startOptions(manager, { onApprovalRequest: (request) => approvals.push(request) });
  await waitFor(() => manager.calls.length > 0, 'thread start');

  const commandResponse = manager.requestFromServer('execCommandApproval', {
    conversationId: 'thread-new', command: 'npm test', cwd: '/repo', reason: 'Run tests',
  }, 61);
  await waitFor(() => approvals.length === 1, 'legacy command approval');
  assert.equal(approvals[0].toolName, 'Bash');
  assert.equal(handle.resolveApproval(61, { behavior: 'allow', alwaysAllow: 'session' }), true);
  assert.deepEqual(await commandResponse, {
    handled: true,
    result: { decision: 'approved_for_session' },
  });

  assert.deepEqual(await manager.requestFromServer('item/tool/call', {
    threadId: 'thread-new', tool: 'computer', input: {},
  }, 62), {
    handled: true,
    result: {
      contentItems: [{
        type: 'inputText',
        text: 'Prompt Cockpit cannot execute Codex client tool "computer"',
      }],
      success: false,
    },
  });

  const patchResponse = manager.requestFromServer('applyPatchApproval', {
    conversationId: 'thread-new', fileChanges: [{ path: 'src/app.js' }], reason: 'Edit source',
  }, 63);
  await waitFor(() => approvals.length === 2, 'legacy patch approval');
  handle.close();
  assert.deepEqual(await patchResponse, {
    handled: true,
    result: { decision: 'abort' },
  });
});

test('Codex MCP URL elicitation is accepted and exposes a pending auth link', async () => {
  const manager = createManager();
  const authRequests = [];
  const authResolved = [];
  const { handle } = startOptions(manager, {
    onMcpAuthRequest: (request) => authRequests.push(request),
    onMcpAuthResolved: (request) => authResolved.push(request),
  });
  await waitFor(() => manager.calls.length > 0, 'thread start');

  const response = await manager.requestFromServer('mcpServer/elicitation/request', {
    threadId: 'thread-new', turnId: 'turn-1', serverName: 'github',
    elicitationId: 'elic-1', mode: 'url', url: 'https://example.com/oauth', message: 'Authorize GitHub',
  }, 52);
  assert.deepEqual(response, { handled: true, result: { action: 'accept' } });
  assert.deepEqual(handle.getMcpAuthPending(), [{ name: 'github', url: 'https://example.com/oauth', message: 'Authorize GitHub' }]);
  assert.deepEqual(authRequests, [{ serverName: 'github', url: 'https://example.com/oauth', message: 'Authorize GitHub' }]);

  manager.emit('mcpServer/oauthLogin/completed', { name: 'github', success: true });
  await waitFor(() => handle.getMcpAuthPending().length === 0, 'MCP auth completion');
  assert.deepEqual(authResolved, [{ serverName: 'github' }]);
  handle.close();
});

test('Codex MCP form elicitation is explicitly declined when no schema form UI exists', async () => {
  const manager = createManager();
  const { handle } = startOptions(manager);
  await waitFor(() => manager.calls.length > 0, 'thread start');
  const response = await manager.requestFromServer('mcpServer/elicitation/request', {
    threadId: 'thread-new', serverName: 'github', mode: 'form', message: 'Enter a token', requestedSchema: {},
  });
  assert.deepEqual(response, { handled: true, result: { action: 'decline' } });
  handle.close();
});

test('Codex clears an approval when app-server sends serverRequest/resolved', async () => {
  const manager = createManager();
  const approvals = [];
  const resolved = [];
  const { handle } = startOptions(manager, {
    onApprovalRequest: (request) => approvals.push(request),
    onApprovalResolved: (requestId) => resolved.push(requestId),
  });
  await waitFor(() => manager.calls.length > 0, 'thread start');

  const responsePromise = manager.requestFromServer('item/commandExecution/requestApproval', {
    threadId: 'thread-new', turnId: 'turn-1', command: 'npm test',
  }, 42);
  await waitFor(() => approvals.length === 1, 'command approval');
  manager.emit('serverRequest/resolved', { threadId: 'thread-new', requestId: 42 });

  assert.deepEqual(await responsePromise, { handled: true, result: { decision: 'cancel' } });
  assert.deepEqual(resolved, ['42']);
  assert.equal(handle.resolveApproval('42', { behavior: 'allow' }), false);
  handle.close();
});

test('Codex plan mode denies permission requests without prompting', async () => {
  const manager = createManager();
  const approvals = [];
  const { handle } = startOptions(manager, {
    permissionMode: 'plan', onApprovalRequest: (request) => approvals.push(request),
  });
  await waitFor(() => manager.calls.length > 0, 'thread start');
  const response = await manager.requestFromServer('item/permissions/requestApproval', {
    threadId: 'thread-new', turnId: 'turn-1', permissions: [{ type: 'network', host: 'example.com' }],
  });
  assert.deepEqual(response, { handled: true, result: { permissions: [], scope: 'turn' } });
  assert.deepEqual(approvals, []);

  handle.pushInput('Inspect without changing files');
  await waitFor(() => manager.calls.some(([method]) => method === 'turn/start'), 'turn start');
  const turn = manager.calls.find(([method]) => method === 'turn/start')[1];
  assert.equal(turn.approvalPolicy, 'never');
  assert.deepEqual(turn.sandboxPolicy, { type: 'readOnly' });
  handle.close();
});

test('Codex bypass mode uses the explicit unrestricted turn policy', async () => {
  const manager = createManager();
  const { handle } = startOptions(manager, { permissionMode: 'bypassPermissions' });
  handle.pushInput('Make the requested changes');
  await waitFor(() => manager.calls.some(([method]) => method === 'turn/start'), 'turn start');
  const turn = manager.calls.find(([method]) => method === 'turn/start')[1];
  assert.equal(turn.approvalPolicy, 'never');
  assert.deepEqual(turn.sandboxPolicy, { type: 'dangerFullAccess' });
  handle.close();
});

test('Codex interrupt targets the active turn without stopping the shared app-server', async () => {
  const manager = createManager();
  manager.completeTurns = false;
  const { handle } = startOptions(manager);
  handle.pushInput('Long task');
  await waitFor(() => manager.calls.some(([method]) => method === 'turn/start'), 'active turn');
  handle.pushInput('queued after');
  assert.equal(handle.listQueue().length, 1);

  await handle.interrupt();
  assert.equal(handle.listQueue().length, 0, 'Stop must drop the local queue, not leave it to run after');
  assert.deepEqual(manager.calls.find(([method]) => method === 'turn/interrupt'), [
    'turn/interrupt', { threadId: 'thread-new', turnId: 'turn-1' },
  ]);
  manager.emit('turn/completed', {
    threadId: 'thread-new', turn: { id: 'turn-1', status: 'interrupted' },
  });
  handle.close();
});

test('Codex forceIdle drops queued turns so they cannot run after recovery', async () => {
  const manager = createManager();
  manager.completeTurns = false;
  const { handle, states } = startOptions(manager);
  handle.pushInput('stuck');
  await waitFor(() => manager.calls.some(([method]) => method === 'turn/start'), 'active turn');
  handle.pushInput('queued');
  assert.equal(handle.listQueue().length, 1);

  handle.forceIdle();
  assert.equal(handle.listQueue().length, 0);
  assert.equal(states[states.length - 1], 'idle');
  manager.emit('turn/completed', {
    threadId: 'thread-new', turn: { id: 'turn-1', status: 'interrupted' },
  });
  handle.close();
});

test('Codex model listing maps app-server model descriptors', async () => {
  const manager = createManager();
  const originalRequest = manager.request.bind(manager);
  manager.request = async (method, params) => {
    if (method === 'model/list') {
      return { data: [
        { model: 'gpt-codex', displayName: 'GPT Codex', description: 'Agent model', supportedReasoningEfforts: ['low', 'medium', 'high'] },
        { model: 'gpt-codex-mini', displayName: 'GPT Codex Mini' },
      ] };
    }
    return originalRequest(method, params);
  };
  const { handle } = startOptions(manager);
  await waitFor(() => manager.calls.length > 0, 'thread start');
  assert.deepEqual(await handle.query.supportedModels(), [{
    value: 'gpt-codex', displayName: 'GPT Codex', description: 'Agent model', resolvedModel: 'gpt-codex',
    supportedEfforts: ['low', 'medium', 'high'],
  }, {
    value: 'gpt-codex-mini', displayName: 'GPT Codex Mini', description: '', resolvedModel: 'gpt-codex-mini',
    supportedEfforts: null,
  }]);
  handle.close();
});

test('a shared app-server dying mid-turn errors the session instead of leaving it running forever', async () => {
  const manager = createManager();
  manager.completeTurns = false;
  const { handle, states, errors } = startOptions(manager);
  handle.pushInput('Long task');
  await waitFor(() => manager.calls.some(([method]) => method === 'turn/start'), 'active turn');
  assert.equal(states.at(-1), 'running');

  manager.fail(new Error('codex app-server exited 1'));
  await waitFor(() => states.at(-1) === 'error', 'session to error out');
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /codex app-server exited 1/);
  // pushInput must not accept more work once the session is dead - `null`,
  // not `undefined` (2026-09-02 review, finding #2): session-registry.js's
  // pushTurn checks for the exact `null` sentinel to decide whether to
  // register a delegation tag, same contract session.js/grok-session.js use.
  // `undefined` slipped past that check and could still setTag(undefined,
  // tag), stranding a delegation origin.
  assert.equal(handle.pushInput('another message'), null);
});

test('a single turn/start failure closes the session so pump() does not keep driving turns into the void', async () => {
  const manager = createManager();
  const originalRequest = manager.request.bind(manager);
  manager.request = async (method, params) => {
    if (method === 'turn/start') throw new Error('turn/start rejected: bad params');
    return originalRequest(method, params);
  };
  const { handle, errors } = startOptions(manager);
  handle.pushInput('first');
  handle.pushInput('second'); // queued behind the first, which will fail
  await waitFor(() => errors.length > 0, 'runTurn failure to surface');
  assert.match(errors[0].message, /turn\/start rejected/);
  // The catch must set `closed`, same as manager.onClose does for a
  // whole-app-server death - otherwise pump()'s own `finally` block sees
  // `pending.length` still has 'second' in it and keeps calling turn/start
  // against a row session-registry.js has already reaped.
  assert.equal(handle.pushInput('third'), null, 'the session must refuse new work once a turn has fatally failed');
});

test('a thread/start failure closes the Codex handle instead of accepting work after the row is reaped', async () => {
  const manager = createManager();
  const originalRequest = manager.request.bind(manager);
  manager.request = async (method, params) => {
    if (method === 'thread/start') throw new Error('thread/start rejected: unavailable');
    return originalRequest(method, params);
  };
  const { handle, errors } = startOptions(manager);
  await waitFor(() => errors.length > 0, 'thread/start failure to surface');
  assert.match(errors[0].message, /thread\/start rejected/);
  assert.equal(handle.pushInput('after startup failure'), null);
});

test('closing a session sends turn/interrupt before thread/unsubscribe, not just unsubscribe', async () => {
  const manager = createManager();
  manager.completeTurns = false;
  const { handle } = startOptions(manager);
  handle.pushInput('Long task');
  await waitFor(() => manager.calls.some(([method]) => method === 'turn/start'), 'active turn');

  handle.close();
  await waitFor(() => manager.calls.some(([method]) => method === 'thread/unsubscribe'), 'unsubscribe sent');
  const methods = manager.calls.map(([method]) => method);
  const interruptIndex = methods.indexOf('turn/interrupt');
  const unsubscribeIndex = methods.indexOf('thread/unsubscribe');
  assert.notEqual(interruptIndex, -1, 'close() must send turn/interrupt for an active turn');
  assert.ok(interruptIndex < unsubscribeIndex, 'turn/interrupt must precede thread/unsubscribe');
});

test('closing one of two Cockpit sessions on the same Codex thread does not unsubscribe the other', async () => {
  const manager = createManager();
  const first = startOptions(manager, {}); // both land on 'thread-new' - see createManager's thread/start stub
  await waitFor(() => manager.calls.some(([method]) => method === 'thread/start'), 'first thread start');
  const second = startOptions(manager, {});
  await waitFor(() => manager.calls.filter(([method]) => method === 'thread/start').length === 2, 'second thread start');

  first.handle.close();
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(
    !manager.calls.some(([method]) => method === 'thread/unsubscribe'),
    'the shared thread is still referenced by the second session - must not unsubscribe yet',
  );

  second.handle.close();
  await waitFor(() => manager.calls.some(([method]) => method === 'thread/unsubscribe'), 'unsubscribe sent');
});

test('a passive session on a shared thread does not claim or interrupt another session turn', async () => {
  const manager = createManager();
  manager.completeTurns = false;
  const first = startOptions(manager);
  await waitFor(() => manager.calls.filter(([method]) => method === 'thread/start').length === 1, 'first thread start');
  const second = startOptions(manager);
  await waitFor(() => manager.calls.filter(([method]) => method === 'thread/start').length === 2, 'second thread start');

  first.handle.pushInput('owned turn');
  await waitFor(() => manager.calls.some(([method]) => method === 'turn/start'), 'owned turn start');
  manager.emit('turn/started', { threadId: 'thread-new', turn: { id: 'other-session-turn', status: 'inProgress' } });
  assert.equal(second.handle.debugSnapshot().activeTurnId, null);

  const interruptCount = () => manager.calls.filter(([method]) => method === 'turn/interrupt').length;
  second.handle.close();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(interruptCount(), 0);

  first.handle.close();
  await waitFor(() => interruptCount() === 1, 'owned turn interrupt');
});

test('Codex keeps token usage for a turn after it completes', async () => {
  const manager = createManager();
  const { handle, messages, states } = startOptions(manager);
  handle.pushInput('usage after complete');
  await waitFor(() => states.at(-1) === 'idle', 'idle after turn');
  assert.equal(handle.debugSnapshot().activeTurnId, null);

  manager.emit('thread/tokenUsage/updated', {
    threadId: 'thread-new', turnId: 'turn-1',
    tokenUsage: {
      last: { inputTokens: 20, outputTokens: 5, totalTokens: 25 },
      total: { inputTokens: 20, outputTokens: 5, totalTokens: 25 },
    },
  });
  const usage = messages.find((message) => message.type === 'assistant' && message.message?.usage);
  assert.ok(usage);
  assert.equal(usage.message.usage.output_tokens, 5);
  handle.close();
});

test('Codex still applies item/completed after the turn is done', async () => {
  const manager = createManager();
  manager.completeTurns = false;
  const { handle, messages, states } = startOptions(manager);
  handle.pushInput('late item');
  await waitFor(() => manager.calls.some(([method]) => method === 'turn/start'), 'turn start');
  manager.emit('item/started', {
    threadId: 'thread-new', turnId: 'turn-1',
    item: { id: 'cmd-late', type: 'commandExecution', command: 'ls', status: 'inProgress' },
  });
  manager.emit('turn/completed', {
    threadId: 'thread-new', turn: { id: 'turn-1', status: 'completed' },
  });
  await waitFor(() => states.at(-1) === 'idle', 'idle after turn');
  manager.emit('item/completed', {
    threadId: 'thread-new', turnId: 'turn-1',
    item: { id: 'cmd-late', type: 'commandExecution', command: 'ls', status: 'completed', aggregatedOutput: 'ok' },
  });
  assert.ok(messages.some((message) => message.message?.content?.[0]?.type === 'tool_result'
    && message.message.content[0].tool_use_id === 'cmd-late'));
  handle.close();
});

test('Codex coalesces command output deltas and flushes them before the tool result', async () => {
  const manager = createManager();
  manager.completeTurns = false;
  const terminal = [];
  const { handle, messages } = startOptions(manager, {
    onTerminalOutput: (method, params) => terminal.push([method, params.delta]),
  });
  handle.pushInput('run it');
  await waitFor(() => manager.calls.some(([method]) => method === 'turn/start'), 'turn start');
  manager.emit('item/started', {
    threadId: 'thread-new', turnId: 'turn-1',
    item: { id: 'cmd-1', type: 'commandExecution', command: 'build', status: 'inProgress' },
  });
  for (const delta of ['a', 'b', 'c']) {
    manager.emit('item/commandExecution/outputDelta', {
      threadId: 'thread-new', turnId: 'turn-1', itemId: 'cmd-1', delta,
    });
  }
  assert.equal(messages.filter((m) => m.subtype === 'tool_output').length, 0, 'deltas are buffered, not emitted one by one');

  manager.emit('item/completed', {
    threadId: 'thread-new', turnId: 'turn-1',
    item: { id: 'cmd-1', type: 'commandExecution', command: 'build', status: 'completed', aggregatedOutput: 'abc' },
  });
  const outputs = messages.filter((m) => m.subtype === 'tool_output');
  assert.equal(outputs.length, 1);
  assert.equal(outputs[0].tool_use_id, 'cmd-1');
  assert.equal(outputs[0].delta, 'abc');
  const outputAt = messages.indexOf(outputs[0]);
  const resultAt = messages.findIndex((m) => m.message?.content?.[0]?.type === 'tool_result');
  assert.ok(outputAt >= 0 && outputAt < resultAt, 'the flush lands before the final result');
  assert.deepEqual(terminal, [
    ['item/started', undefined],
    ['item/commandExecution/outputDelta', 'abc'],
    ['item/completed', undefined],
  ]);
  handle.close();
});

test('Codex flushes buffered command output on a short timer while the command runs', async () => {
  const manager = createManager();
  manager.completeTurns = false;
  const { handle, messages } = startOptions(manager);
  handle.pushInput('long run');
  await waitFor(() => manager.calls.some(([method]) => method === 'turn/start'), 'turn start');
  manager.emit('item/commandExecution/outputDelta', {
    threadId: 'thread-new', turnId: 'turn-1', itemId: 'cmd-2', delta: 'tick',
  });
  await waitFor(() => messages.some((m) => m.subtype === 'tool_output'), 'timer flush');
  assert.equal(messages.find((m) => m.subtype === 'tool_output').delta, 'tick');
  handle.close();
});

test('Codex resume accepts token usage replay before any local turn', async () => {
  const manager = createManager();
  const { handle, messages } = startOptions(manager, { resume: 'thread-existing' });
  await waitFor(() => manager.calls.some(([method]) => method === 'thread/resume'), 'thread/resume');
  assert.equal(handle.debugSnapshot().activeTurnId, null);

  manager.emit('thread/tokenUsage/updated', {
    threadId: 'thread-existing', turnId: 'historical-turn',
    tokenUsage: {
      last: { inputTokens: 50, outputTokens: 10, totalTokens: 60 },
      total: { inputTokens: 50, outputTokens: 10, totalTokens: 60 },
    },
  });
  const usage = messages.find((message) => message.type === 'assistant' && message.message?.usage);
  assert.ok(usage);
  assert.equal(usage.message.usage.input_tokens, 50);
  handle.close();
});

test('a passive session ignores another session\'s tool items on the shared thread', async () => {
  const manager = createManager();
  manager.completeTurns = false;
  const first = startOptions(manager);
  await waitFor(() => manager.calls.filter(([method]) => method === 'thread/start').length === 1, 'first thread start');
  const second = startOptions(manager);
  await waitFor(() => manager.calls.filter(([method]) => method === 'thread/start').length === 2, 'second thread start');

  first.handle.pushInput('owned turn');
  await waitFor(() => manager.calls.some(([method]) => method === 'turn/start'), 'owned turn start');
  manager.emit('item/started', {
    threadId: 'thread-new', turnId: 'turn-1',
    item: { id: 'cmd-owned', type: 'commandExecution', command: 'ls', status: 'inProgress' },
  });
  assert.ok(first.messages.some((message) => message.message?.content?.[0]?.type === 'tool_use'));
  assert.equal(second.messages.filter((message) => message.message?.content?.[0]?.type === 'tool_use').length, 0);

  first.handle.close();
  second.handle.close();
});

const mcpToolApproval = (extra = {}) => ({
  threadId: 'thread-new', turnId: 'turn-1', serverName: 'cockpit', mode: 'form',
  message: 'Allow the cockpit MCP server to run tool "ask_session"?',
  requestedSchema: { type: 'object', properties: {} },
  _meta: { codex_approval_kind: 'mcp_tool_call', persist: ['session', 'always'], tool_params: { session: 'Oracle', prompt: 'hi' } },
  ...extra,
});

test('Codex MCP tool-call approval surfaces as an Allow/Deny prompt and answers accept or decline', async () => {
  const manager = createManager();
  const approvals = [];
  const { handle } = startOptions(manager, { onApprovalRequest: (request) => approvals.push(request) });
  await waitFor(() => manager.calls.length > 0, 'thread start');

  const allowed = manager.requestFromServer('mcpServer/elicitation/request', mcpToolApproval(), 71);
  await waitFor(() => approvals.length === 1, 'mcp approval');
  assert.equal(approvals[0].toolName, 'mcp__cockpit__ask_session');
  assert.deepEqual(approvals[0].input, { session: 'Oracle', prompt: 'hi' });
  assert.equal(handle.resolveApproval(approvals[0].requestId, { behavior: 'allow' }), true);
  assert.deepEqual(await allowed, { handled: true, result: { action: 'accept' } });

  const denied = manager.requestFromServer('mcpServer/elicitation/request', mcpToolApproval(), 72);
  await waitFor(() => approvals.length === 2, 'second mcp approval');
  handle.resolveApproval(approvals[1].requestId, { behavior: 'deny' });
  assert.deepEqual(await denied, { handled: true, result: { action: 'decline' } });

  const always = manager.requestFromServer('mcpServer/elicitation/request', mcpToolApproval(), 73);
  await waitFor(() => approvals.length === 3, 'third mcp approval');
  handle.resolveApproval(approvals[2].requestId, { behavior: 'allow', alwaysAllow: true });
  assert.deepEqual(await always, { handled: true, result: { action: 'accept', _meta: { persist: 'session' } } });

  const pending = manager.requestFromServer('mcpServer/elicitation/request', mcpToolApproval(), 74);
  await waitFor(() => approvals.length === 4, 'fourth mcp approval');
  handle.close();
  assert.deepEqual(await pending, { handled: true, result: { action: 'cancel' } }, 'closing the session must not leave Codex waiting');
});

test('Codex MCP tool-call approval is decided by permission mode without prompting', async () => {
  for (const [permissionMode, action] of [['bypassPermissions', 'accept'], ['auto', 'accept'], ['plan', 'decline']]) {
    const manager = createManager();
    const approvals = [];
    const { handle } = startOptions(manager, { permissionMode, onApprovalRequest: (request) => approvals.push(request) });
    await waitFor(() => manager.calls.length > 0, 'thread start');
    const response = await manager.requestFromServer('mcpServer/elicitation/request', mcpToolApproval(), 75);
    assert.deepEqual(response, { handled: true, result: { action } }, permissionMode);
    assert.equal(approvals.length, 0, `${permissionMode} must not prompt`);
    handle.close();
  }
});

test('Codex thread/start and thread/resume carry the cockpit MCP server config only when an endpoint is given', async () => {
  const cockpitMcp = { url: 'http://127.0.0.1:4317/mcp/abc', token: 'tok' };
  for (const resume of [undefined, 'thread-existing']) {
    const manager = createManager();
    const { handle } = startOptions(manager, { resume, cockpitMcp });
    await waitFor(() => manager.calls.length > 0, 'thread start');
    const params = manager.calls[0][1];
    assert.equal(params.config.mcp_servers.cockpit.url, cockpitMcp.url);
    assert.equal(params.config.mcp_servers.cockpit.http_headers.Authorization, 'Bearer tok');
    handle.close();
  }
  const plain = createManager();
  const { handle } = startOptions(plain);
  await waitFor(() => plain.calls.length > 0, 'thread start');
  assert.equal('config' in plain.calls[0][1], false);
  handle.close();
});

test('a command blocked by the commit guard is declined with a visible reason', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'prompt-cockpit-guard-'));
  const previous = process.env.COCKPIT_SETTINGS_FILE;
  process.env.COCKPIT_SETTINGS_FILE = path.join(dir, 'settings.json');
  await writeFile(process.env.COCKPIT_SETTINGS_FILE, JSON.stringify({
    gitCommitGuard: { mode: 'commit', validateCommitMessage: true },
  }));
  const manager = createManager();
  const { handle, messages } = startOptions(manager, { permissionMode: 'bypassPermissions' });
  try {
    await waitFor(() => manager.calls.length > 0, 'thread start');
    const response = await manager.requestFromServer('item/commandExecution/requestApproval', {
      threadId: 'thread-new', turnId: 'turn-1', command: 'git commit --dry-run',
    });
    assert.deepEqual(response, { handled: true, result: { decision: 'decline' } });
    const denial = messages.find((message) => message.subtype === 'permission_denied');
    assert.ok(denial, 'a permission_denied notice reaches the transcript');
    assert.match(denial.decision_reason, /commit guard/i);
    assert.match(denial.decision_reason, /final commit message is not visible/);
    assert.deepEqual(manager.calls.filter(([method]) => method === 'turn/steer'), [
      ['turn/steer', {
        threadId: 'thread-new',
        expectedTurnId: 'turn-1',
        input: [{ type: 'text', text: denial.decision_reason }],
      }],
    ]);
  } finally {
    handle.close();
    if (previous === undefined) delete process.env.COCKPIT_SETTINGS_FILE;
    else process.env.COCKPIT_SETTINGS_FILE = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

test('Codex echoes a queued prompt only when its turn starts', async () => {
  const manager = createManager();
  manager.completeTurns = false;
  const { handle, messages } = startOptions(manager);
  const echoed = () => messages.filter((m) => m.type === 'user').map((m) => m.message.content);
  handle.pushInput('Long task');
  await waitFor(() => manager.calls.some(([method]) => method === 'turn/start'), 'active turn');
  handle.pushInput('queued after');
  assert.deepEqual(echoed(), ['Long task']);
  manager.emit('turn/completed', { threadId: 'thread-new', turn: { id: 'turn-1', status: 'completed' } });
  await waitFor(() => echoed().length === 2, 'queued echo');
  assert.deepEqual(echoed(), ['Long task', 'queued after']);
  handle.close();
});

test('Codex forceIdle settles completionWaiters without triggering onError so subsequent pushInput runs', async () => {
  const manager = createManager();
  manager.completeTurns = false;
  let turnCounter = 0;
  const originalRequest = manager.request.bind(manager);
  manager.request = async (method, params) => {
    if (method === 'turn/start') {
      manager.calls.push([method, params]);
      turnCounter += 1;
      const turnId = `turn-${turnCounter}`;
      if (manager.completeTurns) {
        setImmediate(() => manager.emit('turn/completed', {
          threadId: params.threadId,
          turn: { id: turnId, status: 'completed' },
        }));
      }
      return { turn: { id: turnId, status: 'inProgress' } };
    }
    return originalRequest(method, params);
  };

  const { handle, messages, states, errors } = startOptions(manager);
  handle.pushInput('stuck turn');
  await waitFor(() => handle.debugSnapshot().activeTurnId === 'turn-1', 'first turn active');

  handle.forceIdle();
  assert.equal(handle.debugSnapshot().activeTurnId, null);
  assert.equal(states.at(-1), 'idle');

  // Allow pump() microtasks to unwind and verify no error/close was triggered.
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(errors, []);
  assert.equal(states.includes('error'), false);

  // Subsequent pushInput must execute normally.
  const managerCompleteTurns = () => {
    manager.emit('turn/completed', {
      threadId: 'thread-new',
      turn: { id: 'turn-2', status: 'completed' },
    });
  };
  handle.pushInput('recovered turn');
  await waitFor(() => manager.calls.filter(([method]) => method === 'turn/start').length === 2, 'second turn/start');
  managerCompleteTurns();
  await waitFor(() => states.at(-1) === 'idle' && messages.some((m) => m.type === 'result' && m.subtype === 'success'), 'second turn idle');
  assert.deepEqual(errors, []);

  // Also verify synchronous pushInput immediately after forceIdle does not deadlock.
  handle.pushInput('second stuck turn');
  await waitFor(() => handle.debugSnapshot().activeTurnId === 'turn-3', 'third turn active');
  handle.forceIdle();
  handle.pushInput('immediate follow-up');
  await waitFor(() => manager.calls.filter(([method]) => method === 'turn/start').length === 4, 'fourth turn/start');
  manager.emit('turn/completed', {
    threadId: 'thread-new',
    turn: { id: 'turn-4', status: 'completed' },
  });
  await waitFor(() => states.at(-1) === 'idle' && handle.debugSnapshot().activeTurnId === null, 'fourth turn idle');
  assert.deepEqual(errors, []);
  handle.close();
});

test('Codex forceIdle unblocks a pending compactStartWaiter and allows subsequent turns', async () => {
  const manager = createManager();
  manager.completeTurns = false;
  const { handle, states, errors } = startOptions(manager);

  handle.pushInput('/compact');
  await waitFor(() => manager.calls.some(([method]) => method === 'thread/compact/start'), 'compact start');

  handle.forceIdle();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(errors, []);
  assert.equal(handle.debugSnapshot().activeTurnId, null);

  handle.pushInput('after compact');
  await waitFor(() => manager.calls.some(([method]) => method === 'turn/start'), 'turn/start after compact forceIdle');
  manager.emit('turn/completed', {
    threadId: 'thread-new',
    turn: { id: 'turn-1', status: 'completed' },
  });
  await waitFor(() => states.at(-1) === 'idle', 'idle after turn');
  assert.deepEqual(errors, []);
  handle.close();
});

test('close() unblocks completionWaiters and compactStartWaiter without erroring and manager.onClose clears pendingApprovals', async () => {
  {
    const manager = createManager();
    manager.completeTurns = false;
    const { handle, messages, states, errors } = startOptions(manager);
    handle.pushInput('in flight');
    await waitFor(() => handle.debugSnapshot().activeTurnId === 'turn-1', 'turn active');

    handle.close();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(states.at(-1), 'closed');
    assert.deepEqual(errors, []);
    assert.ok(!messages.some((m) => m.type === 'result' && m.is_error), 'close() must not emit an error result');
    assert.equal(handle.pushInput('after close'), null);
  }

  {
    const manager = createManager();
    manager.completeTurns = false;
    const { handle, states, errors } = startOptions(manager);
    handle.pushInput('/compact');
    await waitFor(() => manager.calls.some(([method]) => method === 'thread/compact/start'), 'compact start');

    handle.close();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(states.at(-1), 'closed');
    assert.deepEqual(errors, []);
  }

  {
    const manager = createManager();
    const approvals = [];
    const { handle, states, errors } = startOptions(manager, {
      onApprovalRequest: (req) => approvals.push(req),
    });
    await waitFor(() => manager.calls.length > 0, 'thread start');
    const pendingApproval = manager.requestFromServer('item/commandExecution/requestApproval', {
      threadId: 'thread-new', turnId: 'turn-1', command: 'npm test',
    }, 88);
    await waitFor(() => approvals.length === 1, 'approval queued');

    manager.fail(new Error('app-server crashed'));
    assert.deepEqual(await pendingApproval, { handled: true, result: { decision: 'cancel' } });
    assert.equal(handle.resolveApproval(approvals[0].requestId, { behavior: 'allow' }), false);
    assert.equal(states.at(-1), 'error');
    assert.equal(errors.length, 1);
  }
});

test('Codex /compact does not increment turnCounter so turnIndex stays aligned with rewind', async () => {
  const manager = createManager();
  manager.completeTurns = false;
  let seq = 0;
  const originalRequest = manager.request.bind(manager);
  manager.request = async (method, params) => {
    if (method === 'turn/start') {
      manager.calls.push([method, params]);
      seq += 1;
      return { turn: { id: `turn-${seq}`, status: 'inProgress' } };
    }
    return originalRequest(method, params);
  };
  const { handle, messages, states } = startOptions(manager);

  handle.pushInput('first prompt');
  await waitFor(() => handle.debugSnapshot().activeTurnId === 'turn-1', 'turn-1 active');
  manager.emit('turn/completed', { threadId: 'thread-new', turn: { id: 'turn-1', status: 'completed' } });
  await waitFor(() => states.at(-1) === 'idle', 'turn-1 idle');

  handle.pushInput('/compact');
  await waitFor(() => manager.calls.some(([method]) => method === 'thread/compact/start'), 'compact start');
  manager.emit('turn/started', { threadId: 'thread-new', turn: { id: 'compact-1', status: 'inProgress' } });
  await waitFor(() => handle.debugSnapshot().activeTurnId === 'compact-1', 'compact active');
  manager.emit('turn/completed', { threadId: 'thread-new', turn: { id: 'compact-1', status: 'completed' } });
  await waitFor(() => states.at(-1) === 'idle', 'compact idle');

  handle.pushInput('second prompt');
  await waitFor(() => handle.debugSnapshot().activeTurnId === 'turn-2', 'turn-2 active');
  manager.emit('turn/completed', { threadId: 'thread-new', turn: { id: 'turn-2', status: 'completed' } });
  await waitFor(() => states.at(-1) === 'idle', 'turn-2 idle');

  const userMessages = messages.filter((m) => m.type === 'user');
  assert.deepEqual(userMessages.map((m) => [m.message.content, m.turnIndex]), [
    ['first prompt', 1],
    ['/compact', undefined],
    ['second prompt', 2],
  ]);

  const thread = {
    id: 'thread-new',
    turns: [
      { id: 'turn-1', status: 'completed', items: [{ type: 'userMessage', content: [{ type: 'text', text: 'first prompt' }] }] },
      { id: 'compact-1', status: 'completed', items: [{ type: 'contextCompaction' }] },
      { id: 'turn-2', status: 'completed', items: [{ type: 'userMessage', content: [{ type: 'text', text: 'second prompt' }] }] },
    ],
  };
  assert.equal(resolveCodexRewindTurn(thread, 2).turnId, 'turn-2');
  handle.close();
});

test('sendNow() interrupts an active turn and interrupt()/sendNow() work during startPending', async () => {
  // 1. sendNow() during an active turn reorders queue and interrupts without draining queue
  {
    const manager = createManager();
    manager.completeTurns = false;
    let seq = 0;
    const originalRequest = manager.request.bind(manager);
    manager.request = async (method, params) => {
      if (method === 'turn/start') {
        manager.calls.push([method, params]);
        seq += 1;
        return { turn: { id: `turn-${seq}`, status: 'inProgress' } };
      }
      return originalRequest(method, params);
    };
    const { handle, messages } = startOptions(manager);
    handle.pushInput('running');
    await waitFor(() => handle.debugSnapshot().activeTurnId === 'turn-1', 'turn-1 active');
    const idLater = handle.pushInput('later');
    const idUrgent = handle.pushInput('urgent');

    assert.equal(await handle.sendNow(idUrgent), true);
    assert.deepEqual(handle.listQueue().map((e) => e.id), [idUrgent, idLater]);
    assert.deepEqual(manager.calls.find(([method]) => method === 'turn/interrupt'), [
      'turn/interrupt', { threadId: 'thread-new', turnId: 'turn-1' },
    ]);

    manager.emit('turn/completed', { threadId: 'thread-new', turn: { id: 'turn-1', status: 'interrupted' } });
    await waitFor(() => handle.debugSnapshot().activeTurnId === 'turn-2', 'urgent turn active');
    assert.equal(messages.filter((m) => m.type === 'user').at(-1).message.content, 'urgent');
    manager.emit('turn/completed', { threadId: 'thread-new', turn: { id: 'turn-2', status: 'completed' } });
    await waitFor(() => handle.debugSnapshot().activeTurnId === 'turn-3', 'later turn active');
    manager.emit('turn/completed', { threadId: 'thread-new', turn: { id: 'turn-3', status: 'completed' } });
    handle.close();
  }

  // 2. interrupt() while startPending === true sends turn/interrupt as soon as turn/started arrives
  {
    const manager = createManager({ deferTurnStart: true });
    manager.completeTurns = false;
    const { handle } = startOptions(manager);
    handle.pushInput('starting');
    await waitFor(() => manager.calls.some(([method]) => method === 'turn/start'), 'turn/start in flight');
    handle.pushInput('queued');

    await handle.interrupt();
    assert.equal(handle.listQueue().length, 0);
    assert.equal(manager.calls.some(([method]) => method === 'turn/interrupt'), false);

    manager.emit('turn/started', { threadId: 'thread-new', turn: { id: 'turn-1', status: 'inProgress' } });
    await waitFor(() => manager.calls.some(([method]) => method === 'turn/interrupt'), 'deferred turn/interrupt');
    assert.deepEqual(manager.calls.at(-1), ['turn/interrupt', { threadId: 'thread-new', turnId: 'turn-1' }]);

    manager.releaseTurnStart();
    manager.emit('turn/completed', { threadId: 'thread-new', turn: { id: 'turn-1', status: 'interrupted' } });
    handle.close();
  }

  // 3. sendNow() while startPending === true sends turn/interrupt once turn/started arrives and keeps queue
  {
    const manager = createManager({ deferTurnStart: true });
    manager.completeTurns = false;
    const { handle } = startOptions(manager);
    handle.pushInput('starting');
    await waitFor(() => manager.calls.some(([method]) => method === 'turn/start'), 'turn/start in flight');
    const q1 = handle.pushInput('first queued');
    const q2 = handle.pushInput('jump ahead');

    assert.equal(await handle.sendNow(q2), true);
    assert.deepEqual(handle.listQueue().map((e) => e.id), [q2, q1]);
    manager.emit('turn/started', { threadId: 'thread-new', turn: { id: 'turn-1', status: 'inProgress' } });
    await waitFor(() => manager.calls.some(([method]) => method === 'turn/interrupt'), 'deferred sendNow interrupt');
    manager.releaseTurnStart();
    manager.emit('turn/completed', { threadId: 'thread-new', turn: { id: 'turn-1', status: 'interrupted' } });
    handle.close();
  }
});

test('turn/completed consumes resultEpoch before onMessage and stamps stale completions', async () => {
  const manager = createManager();
  manager.completeTurns = false;
  let pendingDuringResult = null;
  let handle;
  const messages = [];
  handle = startCodexSession({
    cwd: '/repo',
    manager,
    onMessage: (message) => {
      messages.push(message);
      if (message.type === 'result') {
        pendingDuringResult = handle.turns.pendingCount;
      }
    },
    onStateChange: () => {},
    onError: () => {},
  });

  const q1 = handle.pushInput('normal turn');
  await waitFor(() => handle.debugSnapshot().activeTurnId === 'turn-1', 'turn-1 active');
  assert.equal(handle.turns.pendingCount, 1);

  manager.emit('turn/completed', { threadId: 'thread-new', turn: { id: 'turn-1', status: 'completed' } });
  await waitFor(() => messages.some((m) => m.type === 'result'), 'result message');
  assert.equal(pendingDuringResult, 0, 'pendingCount must already be decremented during onMessage');
  const firstResult = messages.find((m) => m.type === 'result');
  assert.equal(firstResult._cockpitQueueId, q1);
  assert.equal(firstResult._cockpitEpoch, 0);
  assert.equal(firstResult._cockpitStale, undefined);

  // Stale completion when epoch has advanced before turn/completed arrives
  const q2 = handle.pushInput('will become stale');
  await waitFor(() => handle.debugSnapshot().activeTurnId === 'turn-1', 'second turn active');
  handle.turns.forceIdle();
  const q3 = handle.pushInput('fresh queued');
  assert.equal(handle.turns.pendingCount, 1);

  manager.emit('turn/completed', { threadId: 'thread-new', turn: { id: 'turn-1', status: 'completed' } });
  const staleResult = messages.filter((m) => m.type === 'result').at(-1);
  assert.equal(staleResult._cockpitQueueId, q2);
  assert.equal(staleResult._cockpitStale, true);
  assert.equal(handle.turns.pendingCount, 1, 'stale completion must not consume the fresh live turn');
  assert.deepEqual(handle.turns.pendingQueueIds(), [q3]);

  // Allow runTurn for q2 to unwind and q3 to run without double-consuming q3
  await waitFor(() => manager.calls.filter(([method]) => method === 'turn/start').length === 3, 'q3 turn/start');
  manager.emit('turn/completed', { threadId: 'thread-new', turn: { id: 'turn-1', status: 'completed' } });
  await waitFor(() => handle.turns.pendingCount === 0, 'q3 consumed');
  handle.close();
});

test('throwing onApprovalRequest cancels without hanging and commandConfirmation respects plan mode and deny', async () => {
  // 1. Throwing onApprovalRequest across approval methods
  {
    const manager = createManager();
    const { handle } = startOptions(manager, {
      onApprovalRequest: () => { throw new Error('UI modal boom'); },
    });
    await waitFor(() => manager.calls.length > 0, 'thread start');

    assert.deepEqual(await manager.requestFromServer('item/tool/requestUserInput', {
      threadId: 'thread-new', itemId: 'item-1', questions: [],
    }, 101), { handled: true, result: { answers: {} } });
    assert.equal(handle.resolveApproval(101, { behavior: 'allow' }), false);

    assert.deepEqual(await manager.requestFromServer('item/permissions/requestApproval', {
      threadId: 'thread-new', permissions: [{ type: 'network' }],
    }, 102), { handled: true, result: { permissions: [], scope: 'turn' } });

    assert.deepEqual(await manager.requestFromServer('item/commandExecution/requestApproval', {
      threadId: 'thread-new', turnId: 'turn-1', command: 'npm test',
    }, 103), { handled: true, result: { decision: 'cancel' } });

    assert.deepEqual(await manager.requestFromServer('execCommandApproval', {
      conversationId: 'thread-new', command: 'npm test',
    }, 104), { handled: true, result: { decision: 'abort' } });

    assert.deepEqual(await manager.requestFromServer('mcpServer/elicitation/request', mcpToolApproval(), 105), {
      handled: true, result: { action: 'cancel' },
    });

    assert.deepEqual(await manager.requestFromServer('item/commandExecution/requestApproval', {
      threadId: 'thread-new', turnId: 'turn-1', command: 'git push origin main',
    }, 106), { handled: true, result: { decision: 'decline' } });
    handle.close();
  }

  // 2. commandConfirmation in plan mode declines without prompting
  {
    const manager = createManager();
    const approvals = [];
    const { handle } = startOptions(manager, {
      permissionMode: 'plan',
      onApprovalRequest: (req) => approvals.push(req),
    });
    await waitFor(() => manager.calls.length > 0, 'thread start');

    const response = await manager.requestFromServer('item/commandExecution/requestApproval', {
      threadId: 'thread-new', turnId: 'turn-1', command: 'git push origin main',
    }, 201);
    assert.deepEqual(response, { handled: true, result: { decision: 'decline' } });
    assert.equal(approvals.length, 0);
    handle.close();
  }

  // 3. commandConfirmation honors deny vs allow decisions
  {
    const manager = createManager();
    const approvals = [];
    const { handle } = startOptions(manager, {
      onApprovalRequest: (req) => approvals.push(req),
    });
    await waitFor(() => manager.calls.length > 0, 'thread start');

    const deniedPromise = manager.requestFromServer('item/commandExecution/requestApproval', {
      threadId: 'thread-new', turnId: 'turn-1', command: 'git push origin main',
    }, 202);
    await waitFor(() => approvals.length === 1, 'git push confirm 1');
    handle.resolveApproval(approvals[0].requestId, { behavior: 'deny' });
    assert.deepEqual(await deniedPromise, { handled: true, result: { decision: 'decline' } });

    const allowedPromise = manager.requestFromServer('item/commandExecution/requestApproval', {
      threadId: 'thread-new', turnId: 'turn-1', command: 'git push origin main',
    }, 203);
    await waitFor(() => approvals.length === 2, 'git push confirm 2');
    handle.resolveApproval(approvals[1].requestId, { behavior: 'allow' });
    assert.deepEqual(await allowedPromise, { handled: true, result: { decision: 'accept' } });
    handle.close();
  }
});
