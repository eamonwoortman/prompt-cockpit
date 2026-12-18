import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createAcpClient } from '../src/acp-client.js';
import { startAntigravitySession } from '../src/antigravity-session.js';

function mockAgyConnection(handlers = {}) {
  const proc = new EventEmitter();
  proc.kill = () => {
    proc.killed = true;
    proc.killCalls = (proc.killCalls || 0) + 1;
  };
  let lineHandler = null;
  let serverReqId = 1000;
  const pendingServerRequests = new Map();
  const requests = [];
  const notifications = [];

  const client = createAcpClient({
    writeLine: (line) => {
      const msg = JSON.parse(line);
      if (msg.method && msg.id != null) {
        requests.push(msg);
        Promise.resolve().then(async () => {
          const fn = handlers[msg.method];
          try {
            const result = fn ? await fn(msg.params, { emitNotification }) : {};
            lineHandler(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
          } catch (err) {
            lineHandler(JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              error: { code: -32000, message: err.message || String(err) },
            }));
          }
        });
      } else if (msg.method) {
        notifications.push(msg);
      } else if (msg.id != null && pendingServerRequests.has(msg.id)) {
        pendingServerRequests.get(msg.id)(msg);
        pendingServerRequests.delete(msg.id);
      }
    },
    subscribeLine: (h) => { lineHandler = h; },
  });

  function emitNotification(method, params) {
    lineHandler(JSON.stringify({ jsonrpc: '2.0', method, params }));
  }

  function emitRequest(method, params) {
    const id = ++serverReqId;
    return new Promise((resolve) => {
      pendingServerRequests.set(id, resolve);
      lineHandler(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    });
  }

  return { proc, client, requests, notifications, emitNotification, emitRequest };
}

test('startAntigravitySession initializes, applies model/effort/mode, runs prompt, and emits usage + contextUsage', async () => {
  let conn;
  const messages = [];
  const states = [];

  const handle = startAntigravitySession({
    cwd: 'D:\\Dev\\project',
    model: 'gemini-4-hydrogen',
    effort: 'low',
    permissionMode: 'acceptEdits',
    onMessage: (m) => messages.push(m),
    onStateChange: (s) => states.push(s),
    onError: (err) => { throw err; },
    connectImpl: () => {
      conn = mockAgyConnection({
        initialize: () => ({
          protocolVersion: 1,
          agentCapabilities: { mcpCapabilities: { http: true } },
        }),
        'session/new': () => ({
          sessionId: 'agy-s1',
          configOptions: [
            { id: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }] },
            { id: 'thought_level', currentValue: 'high', options: [{ value: 'low', name: 'Low' }] },
            { id: 'mode', currentValue: 'default', options: [] },
          ],
        }),
        'session/set_config_option': (params) => ({
          configOptions: [
            { id: params.configId, currentValue: params.value, options: [] },
          ],
        }),
        'session/prompt': (_params, { emitNotification }) => {
          emitNotification('session/update', {
            sessionId: 'agy-s1',
            update: { sessionUpdate: 'usage_update', used: 12000, size: 1000000 },
          });
          emitNotification('session/update', {
            sessionId: 'agy-s1',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello!' } },
          });
          return {
            stopReason: 'end_turn',
            usage: { inputTokens: 100, outputTokens: 10, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 5, totalTokens: 110 },
          };
        },
        'session/close': () => ({}),
      });
      return conn;
    },
  });

  handle.pushInput('hi');
  await new Promise((r) => setTimeout(r, 60));

  const initMsg = messages.find((m) => m.type === 'system' && m.subtype === 'init');
  assert.equal(initMsg.session_id, 'agy-s1');
  assert.equal(initMsg.model, 'gemini-4-hydrogen');
  assert.equal(initMsg.effort, 'low');
  assert.equal(initMsg.permissionMode, 'acceptEdits');

  const modeCall = conn.requests.find((r) => r.method === 'session/set_config_option' && r.params.configId === 'mode');
  assert.equal(modeCall.params.value, 'accept-edits');

  const usageMsg = messages.find((m) => m.type === 'assistant' && m.message?.usage);
  assert.equal(usageMsg.message.usage.input_tokens, 100);
  assert.equal(usageMsg._contextUsage.totalTokens, 12000);

  const resultMsg = messages.find((m) => m.type === 'result');
  assert.equal(resultMsg.subtype, 'success');
  assert.equal(states.at(-1), 'idle');

  handle.close();
});

test('startAntigravitySession suppresses replayed session/update messages during session/load resume', async () => {
  const messages = [];
  const handle = startAntigravitySession({
    cwd: 'D:\\Dev\\project',
    resume: 'agy-prev',
    onMessage: (m) => messages.push(m),
    onStateChange: () => {},
    onError: (err) => { throw err; },
    connectImpl: () => mockAgyConnection({
      initialize: () => ({ protocolVersion: 1, agentCapabilities: {} }),
      'session/load': (_params, { emitNotification }) => {
        emitNotification('session/update', {
          sessionId: 'agy-prev',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'old replayed text' } },
        });
        return { sessionId: 'agy-prev', configOptions: [] };
      },
      'session/close': () => ({}),
    }),
  });

  await new Promise((r) => setTimeout(r, 50));
  assert.equal(messages.some((m) => m.type === 'assistant'), false);
  handle.close();
});

test('startAntigravitySession interrupt sends session/cancel, clears queue, and returns to idle', async () => {
  let conn;
  const messages = [];
  const states = [];
  let resolvePrompt;

  const handle = startAntigravitySession({
    cwd: 'D:\\Dev\\project',
    onMessage: (m) => messages.push(m),
    onStateChange: (s) => states.push(s),
    onError: (err) => { throw err; },
    connectImpl: () => {
      conn = mockAgyConnection({
        initialize: () => ({ protocolVersion: 1, agentCapabilities: {} }),
        'session/new': () => ({ sessionId: 'agy-s2', configOptions: [] }),
        'session/prompt': () => new Promise((resolve) => { resolvePrompt = resolve; }),
        'session/close': () => ({}),
      });
      return conn;
    },
  });

  handle.pushInput('first');
  handle.pushInput('second');
  assert.equal(handle.listQueue()[0].text, 'second');
  assert.ok(handle.listQueue()[0].id);

  await new Promise((r) => setTimeout(r, 40));
  await handle.interrupt();

  assert.equal(handle.listQueue().length, 0);
  assert.equal(conn.notifications.some((n) => n.method === 'session/cancel' && n.params.sessionId === 'agy-s2'), true);
  assert.equal(states.at(-1), 'idle');

  resolvePrompt?.({ stopReason: 'cancelled' });
  await new Promise((r) => setTimeout(r, 20));
  const resultMsg = messages.find((m) => m.type === 'result');
  assert.equal(resultMsg.stop_reason, 'cancelled');
  assert.equal(resultMsg.subtype, 'success');

  handle.close();
});

test('startAntigravitySession resolveApproval handles behavior allow/deny and legacy allow flag', async () => {
  let conn;
  const approvalRequests = [];

  const handle = startAntigravitySession({
    cwd: 'D:\\Dev\\project',
    permissionMode: 'default',
    onMessage: () => {},
    onStateChange: () => {},
    onError: (err) => { throw err; },
    onApprovalRequest: (req) => approvalRequests.push(req),
    connectImpl: () => {
      conn = mockAgyConnection({
        initialize: () => ({ protocolVersion: 1, agentCapabilities: {} }),
        'session/new': () => ({ sessionId: 'agy-s3', configOptions: [] }),
        'session/close': () => ({}),
      });
      return conn;
    },
  });

  await new Promise((r) => setTimeout(r, 30));

  const options = [
    { optionId: 'allow-once', kind: 'allow_once' },
    { optionId: 'reject-once', kind: 'reject_once' },
  ];

  const cases = [
    { toolCallId: 'tc-allow-behavior', decision: { behavior: 'allow' }, expected: 'allow-once' },
    { toolCallId: 'tc-deny-behavior', decision: { behavior: 'deny' }, expected: 'reject-once' },
    { toolCallId: 'tc-allow-legacy', decision: { allow: true }, expected: 'allow-once' },
  ];

  for (const c of cases) {
    const responsePromise = conn.emitRequest('session/request_permission', {
      sessionId: 'agy-s3',
      toolCall: { toolCallId: c.toolCallId, kind: 'edit', name: 'write_to_file' },
      options,
    });
    await new Promise((r) => setImmediate(r));
    const req = approvalRequests.find((r) => r.requestId === c.toolCallId);
    assert.ok(req);
    assert.equal(handle.resolveApproval(req.requestId, c.decision), true);
    const reply = await responsePromise;
    assert.deepEqual(reply.result, { outcome: { outcome: 'selected', optionId: c.expected } });
  }

  assert.equal(handle.resolveApproval('missing-id', { behavior: 'allow' }), false);
  handle.close();
});

test('startAntigravitySession sendNow promotes queued turn and reorders resultEpoch tail without touching in-flight turn', async () => {
  const promptResolvers = [];

  const handle = startAntigravitySession({
    cwd: 'D:\\Dev\\project',
    onMessage: () => {},
    onStateChange: () => {},
    onError: (err) => { throw err; },
    connectImpl: () => mockAgyConnection({
      initialize: () => ({ protocolVersion: 1, agentCapabilities: {} }),
      'session/new': () => ({ sessionId: 'agy-s4', configOptions: [] }),
      'session/prompt': () => new Promise((resolve) => { promptResolvers.push(resolve); }),
      'session/close': () => ({}),
    }),
  });

  handle.pushInput('first', { queueId: 'q1' });
  handle.pushInput('second', { queueId: 'q2' });
  handle.pushInput('third', { queueId: 'q3' });

  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(handle.listQueue().map((q) => q.id), ['q2', 'q3']);
  assert.deepEqual(handle.turns.pendingQueueIds(), ['q1', 'q2', 'q3']);

  assert.equal(await handle.sendNow('q3'), true);
  assert.deepEqual(handle.listQueue().map((q) => q.id), ['q3', 'q2']);
  assert.deepEqual(handle.turns.pendingQueueIds(), ['q1', 'q3', 'q2']);
  assert.equal(await handle.sendNow('nonexistent'), false);

  while (promptResolvers.length > 0 || handle.listQueue().length > 0) {
    if (promptResolvers.length > 0) promptResolvers.shift()({ stopReason: 'end_turn' });
    await new Promise((r) => setTimeout(r, 20));
  }

  handle.close();
});

test('startAntigravitySession query exposes supportedAgents and reconnectMcpServer', async () => {
  const handle = startAntigravitySession({
    cwd: '/tmp/proj',
    onMessage: () => {},
    onStateChange: () => {},
    onError: (err) => { throw err; },
    connectImpl: () => mockAgyConnection({
      initialize: () => ({ protocolVersion: 1, agentCapabilities: {} }),
      'session/new': () => ({ sessionId: 'agy-s5', configOptions: [] }),
      'session/close': () => ({}),
    }),
  });

  assert.deepEqual(await handle.query.supportedAgents(), []);
  await assert.rejects(() => handle.query.reconnectMcpServer('srv'), /not supported/);
  handle.close();
});

test('startAntigravitySession kills process on startup RPC error and never emits double onError or error after closed', async () => {
  // 1. JSON-RPC error during startup kills proc and emits onError once even if proc exits after.
  {
    let conn;
    const errors = [];
    const states = [];
    startAntigravitySession({
      cwd: '/tmp/proj',
      onMessage: () => {},
      onStateChange: (s) => states.push(s),
      onError: (err) => errors.push(err),
      connectImpl: () => {
        conn = mockAgyConnection({
          initialize: () => { throw new Error('init boom'); },
        });
        return conn;
      },
    });
    await new Promise((r) => setTimeout(r, 30));
    conn.proc.emit('exit', 1);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(conn.proc.killCalls, 1);
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /init boom/);
    assert.deepEqual(states, ['starting', 'error']);
  }

  // 2. Process crash during startup emits onError once (not duplicated by catch).
  {
    let conn;
    const errors = [];
    startAntigravitySession({
      cwd: '/tmp/proj',
      onMessage: () => {},
      onStateChange: () => {},
      onError: (err) => errors.push(err),
      connectImpl: () => {
        conn = mockAgyConnection({
          initialize: () => new Promise(() => {}),
        });
        return conn;
      },
    });
    await new Promise((r) => setImmediate(r));
    conn.proc.emit('exit', 17);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /exited 17/);
  }

  // 3. close() during startup never emits error or onError after closed.
  {
    const errors = [];
    const states = [];
    const handle = startAntigravitySession({
      cwd: '/tmp/proj',
      onMessage: () => {},
      onStateChange: (s) => states.push(s),
      onError: (err) => errors.push(err),
      connectImpl: () => mockAgyConnection({
        initialize: () => new Promise(() => {}),
      }),
    });
    await new Promise((r) => setImmediate(r));
    handle.close();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(errors.length, 0);
    assert.deepEqual(states, ['starting', 'closed']);
  }
});

test('setMode, setModel, and setEffort reject when session is closed', async () => {
  const handle = startAntigravitySession({
    cwd: '/tmp/proj',
    onMessage: () => {},
    onStateChange: () => {},
    onError: (err) => { throw err; },
    connectImpl: () => mockAgyConnection({
      initialize: () => ({ protocolVersion: 1, agentCapabilities: {} }),
      'session/new': () => ({ sessionId: 'agy-s6', configOptions: [] }),
      'session/close': () => ({}),
    }),
  });
  await new Promise((r) => setTimeout(r, 30));
  handle.close();

  await assert.rejects(() => handle.setMode('auto'), /session closed/);
  await assert.rejects(() => handle.query.setModel('gemini-4-neon'), /session closed/);
  await assert.rejects(() => handle.query.setEffort('high'), /session closed/);
});

test('handlePermission uses toolCall.args.cwd, cancels without onApprovalRequest, and cancels overwritten duplicate requestId', async () => {
  // 1. Without onApprovalRequest, permission request resolves cancelled immediately instead of hanging.
  {
    let conn;
    const handle = startAntigravitySession({
      cwd: '/tmp/proj',
      permissionMode: 'default',
      onMessage: () => {},
      onStateChange: () => {},
      onError: (err) => { throw err; },
      connectImpl: () => {
        conn = mockAgyConnection({
          initialize: () => ({ protocolVersion: 1, agentCapabilities: {} }),
          'session/new': () => ({ sessionId: 'agy-s7', configOptions: [] }),
          'session/close': () => ({}),
        });
        return conn;
      },
    });
    await new Promise((r) => setTimeout(r, 30));

    const reply = await conn.emitRequest('session/request_permission', {
      sessionId: 'agy-s7',
      toolCall: { toolCallId: 'tc-no-cb', kind: 'edit', name: 'write_to_file' },
      options: [{ optionId: 'allow-once', kind: 'allow_once' }],
    });
    assert.deepEqual(reply.result, { outcome: { outcome: 'cancelled' } });
    handle.close();
  }

  // 2. toolCall.args.cwd is forwarded and duplicate requestId cancels previous pending entry.
  {
    const prevSettingsFile = process.env.COCKPIT_SETTINGS_FILE;
    process.env.COCKPIT_SETTINGS_FILE = path.join(tmpdir(), `cockpit-test-settings-${process.pid}-${Date.now()}.json`);
    let conn;
    const approvalRequests = [];
    const handle = startAntigravitySession({
      cwd: '/tmp/default-cwd',
      permissionMode: 'default',
      onMessage: () => {},
      onStateChange: () => {},
      onError: (err) => { throw err; },
      onApprovalRequest: (req) => approvalRequests.push(req),
      connectImpl: () => {
        conn = mockAgyConnection({
          initialize: () => ({ protocolVersion: 1, agentCapabilities: {} }),
          'session/new': () => ({ sessionId: 'agy-s8', configOptions: [] }),
          'session/close': () => ({}),
        });
        return conn;
      },
    });
    try {
      await new Promise((r) => setTimeout(r, 30));

      const options = [
        { optionId: 'allow-once', kind: 'allow_once' },
        { optionId: 'reject-once', kind: 'reject_once' },
      ];
      const firstPromise = conn.emitRequest('session/request_permission', {
        sessionId: 'agy-s8',
        toolCall: {
          toolCallId: 'dup-id',
          kind: 'execute',
          name: 'run_command',
          args: { command: 'git push origin main', cwd: '/tmp/args-cwd' },
        },
        options,
      });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(approvalRequests.length, 1);
      assert.equal(approvalRequests[0].input.cwd, '/tmp/args-cwd');

      const secondPromise = conn.emitRequest('session/request_permission', {
        sessionId: 'agy-s8',
        toolCall: { toolCallId: 'dup-id', kind: 'edit', name: 'write_to_file' },
        options,
      });
      const firstReply = await firstPromise;
      assert.deepEqual(firstReply.result, { outcome: { outcome: 'cancelled' } });

      assert.equal(handle.resolveApproval('dup-id', { behavior: 'allow' }), true);
      const secondReply = await secondPromise;
      assert.deepEqual(secondReply.result, { outcome: { outcome: 'selected', optionId: 'allow-once' } });
    } finally {
      handle.close();
      if (prevSettingsFile === undefined) delete process.env.COCKPIT_SETTINGS_FILE;
      else process.env.COCKPIT_SETTINGS_FILE = prevSettingsFile;
    }
  }
});

test('startAntigravitySession resets lastContextUsage between turns (including failed turns)', async () => {
  const messages = [];
  let promptCall = 0;

  const handle = startAntigravitySession({
    cwd: '/tmp/proj',
    onMessage: (m) => messages.push(m),
    onStateChange: () => {},
    onError: (err) => { throw err; },
    connectImpl: () => mockAgyConnection({
      initialize: () => ({ protocolVersion: 1, agentCapabilities: {} }),
      'session/new': () => ({ sessionId: 'agy-ctx', configOptions: [] }),
      'session/prompt': (_params, { emitNotification }) => {
        promptCall += 1;
        if (promptCall === 1) {
          emitNotification('session/update', {
            sessionId: 'agy-ctx',
            update: { sessionUpdate: 'usage_update', used: 12000, size: 1000000 },
          });
          return {
            stopReason: 'end_turn',
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
        }
        if (promptCall === 2) {
          // No usage_update on turn 2: must not carry over turn 1's _contextUsage.
          return {
            stopReason: 'end_turn',
            usage: { inputTokens: 20, outputTokens: 8, totalTokens: 28 },
          };
        }
        if (promptCall === 3) {
          // Turn 3 receives usage_update then fails: must not leak into turn 4.
          emitNotification('session/update', {
            sessionId: 'agy-ctx',
            update: { sessionUpdate: 'usage_update', used: 18000, size: 1000000 },
          });
          throw new Error('prompt failed');
        }
        // Turn 4 has neither usage nor usage_update: must not emit an assistant usage message.
        return { stopReason: 'end_turn' };
      },
      'session/close': () => ({}),
    }),
  });

  handle.pushInput('turn 1');
  handle.pushInput('turn 2');
  handle.pushInput('turn 3');
  handle.pushInput('turn 4');
  await new Promise((r) => setTimeout(r, 80));

  const usageMsgs = messages.filter((m) => m.type === 'assistant');
  assert.equal(usageMsgs.length, 2);
  assert.equal(usageMsgs[0].message.usage.input_tokens, 10);
  assert.equal(usageMsgs[0]._contextUsage.totalTokens, 12000);
  assert.equal(usageMsgs[1].message.usage.input_tokens, 20);
  assert.equal(usageMsgs[1]._contextUsage, undefined);

  const results = messages.filter((m) => m.type === 'result');
  assert.equal(results.length, 4);
  assert.equal(results[2].is_error, true);
  assert.equal(results[3].subtype, 'success');

  handle.close();
});

test('startAntigravitySession preserves initial usage_update received during session/load', async () => {
  const messages = [];
  let promptCall = 0;

  const handle = startAntigravitySession({
    cwd: '/tmp/proj',
    resume: 'agy-resume-ctx',
    onMessage: (m) => messages.push(m),
    onStateChange: () => {},
    onError: (err) => { throw err; },
    connectImpl: () => mockAgyConnection({
      initialize: () => ({ protocolVersion: 1, agentCapabilities: {} }),
      'session/load': (_params, { emitNotification }) => {
        emitNotification('session/update', {
          sessionId: 'agy-resume-ctx',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'replayed history' } },
        });
        emitNotification('session/update', {
          sessionId: 'agy-resume-ctx',
          update: { sessionUpdate: 'usage_update', used: 45000, size: 1000000 },
        });
        return { sessionId: 'agy-resume-ctx', configOptions: [] };
      },
      'session/prompt': () => {
        promptCall += 1;
        return {
          stopReason: 'end_turn',
          usage: { inputTokens: 30 * promptCall, outputTokens: 5, totalTokens: 35 },
        };
      },
      'session/close': () => ({}),
    }),
  });

  await new Promise((r) => setTimeout(r, 40));

  // Replayed text stays suppressed, while initial usage_update is preserved and emitted after init.
  assert.equal(messages.some((m) => m.message?.content?.some?.((b) => b.type === 'text')), false);
  const initialCtxMsg = messages.find((m) => m.type === 'assistant' && m._contextUsage);
  assert.ok(initialCtxMsg);
  assert.equal(initialCtxMsg._contextUsage.totalTokens, 45000);

  // Turn 1 (without its own usage_update) still sees the preserved load context, then resets for Turn 2.
  handle.pushInput('turn 1');
  handle.pushInput('turn 2');
  await new Promise((r) => setTimeout(r, 60));

  const turnUsageMsgs = messages.filter((m) => m.type === 'assistant' && m.message?.usage);
  assert.equal(turnUsageMsgs.length, 2);
  assert.equal(turnUsageMsgs[0]._contextUsage.totalTokens, 45000);
  assert.equal(turnUsageMsgs[1]._contextUsage, undefined);

  handle.close();
});

test('startAntigravitySession syncs currentMode from configOptions and config_option_update notifications', async () => {
  let conn;
  const messages = [];
  const approvalRequests = [];

  const handle = startAntigravitySession({
    cwd: '/tmp/proj',
    resume: 'agy-mode-sync',
    onMessage: (m) => messages.push(m),
    onStateChange: () => {},
    onError: (err) => { throw err; },
    onApprovalRequest: (req) => approvalRequests.push(req),
    connectImpl: () => {
      conn = mockAgyConnection({
        initialize: () => ({ protocolVersion: 1, agentCapabilities: {} }),
        'session/load': () => ({
          sessionId: 'agy-mode-sync',
          configOptions: [
            { id: 'mode', currentValue: 'accept-edits', options: [] },
          ],
        }),
        'session/set_config_option': (params) => ({
          configOptions: [{ id: params.configId, currentValue: params.value, options: [] }],
        }),
        'session/close': () => ({}),
      });
      return conn;
    },
  });

  await new Promise((r) => setTimeout(r, 40));

  const initMsg = messages.find((m) => m.type === 'system' && m.subtype === 'init');
  assert.equal(initMsg.permissionMode, 'acceptEdits');
  assert.equal(handle.getMode(), 'acceptEdits');

  // Server switches mode to 'plan' via config_option_update.
  conn.emitNotification('session/update', {
    sessionId: 'agy-mode-sync',
    update: {
      sessionUpdate: 'config_option_update',
      configOptions: [{ id: 'mode', currentValue: 'plan', options: [] }],
    },
  });
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(handle.getMode(), 'plan');
  const statusMsgs = messages.filter((m) => m.type === 'system' && m.subtype === 'status');
  assert.equal(statusMsgs.length, 1);
  assert.equal(statusMsgs[0].permissionMode, 'plan');
  assert.equal(statusMsgs[0].session_id, 'agy-mode-sync');

  // Permission check uses the newly synced 'plan' mode (denies edits without prompting).
  const editReply = await conn.emitRequest('session/request_permission', {
    sessionId: 'agy-mode-sync',
    toolCall: { toolCallId: 'tc-plan-deny', kind: 'edit', name: 'write_to_file' },
    options: [
      { optionId: 'allow-once', kind: 'allow_once' },
      { optionId: 'reject-once', kind: 'reject_once' },
    ],
  });
  assert.deepEqual(editReply.result, { outcome: { outcome: 'selected', optionId: 'reject-once' } });
  assert.equal(approvalRequests.length, 0);

  // Redundant config_option_update with unchanged mode does not emit duplicate status.
  conn.emitNotification('session/update', {
    sessionId: 'agy-mode-sync',
    update: {
      sessionUpdate: 'config_option_update',
      configOptions: [{ id: 'mode', currentValue: 'plan', options: [] }],
    },
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(messages.filter((m) => m.type === 'system' && m.subtype === 'status').length, 1);

  // Explicit setMode('bypassPermissions') is not clobbered by server echoing agy mode 'auto'.
  await handle.setMode('bypassPermissions');
  assert.equal(handle.getMode(), 'bypassPermissions');
  conn.emitNotification('session/update', {
    sessionId: 'agy-mode-sync',
    update: {
      sessionUpdate: 'config_option_update',
      configOptions: [{ id: 'mode', currentValue: 'auto', options: [] }],
    },
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(handle.getMode(), 'bypassPermissions');
  assert.equal(messages.filter((m) => m.type === 'system' && m.subtype === 'status').length, 1);

  handle.close();
});
