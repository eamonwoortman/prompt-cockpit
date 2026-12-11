import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createAcpClient } from '../src/acp-client.js';
import { startAntigravitySession } from '../src/antigravity-session.js';

function mockAgyConnection(handlers = {}) {
  const proc = new EventEmitter();
  let lineHandler = null;
  const requests = [];
  const notifications = [];

  const client = createAcpClient({
    writeLine: (line) => {
      const msg = JSON.parse(line);
      if (msg.method && msg.id != null) {
        requests.push(msg);
        Promise.resolve().then(async () => {
          const fn = handlers[msg.method];
          const result = fn ? await fn(msg.params, { emitNotification }) : {};
          lineHandler(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
        });
      } else if (msg.method) {
        notifications.push(msg);
      }
    },
    subscribeLine: (h) => { lineHandler = h; },
  });

  function emitNotification(method, params) {
    lineHandler(JSON.stringify({ jsonrpc: '2.0', method, params }));
  }

  return { proc, client, requests, notifications, emitNotification };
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
