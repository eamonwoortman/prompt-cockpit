// Watch-only and live superagent worker sessions: the session routes over a
// bare http server and the ws input handler called directly, with
// `sessionPolicy` a map lookup. Operator auth and the Origin/Host check live in server.js and are
// covered by server-auth.test.mjs.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const cockpitHomeDir = await mkdtemp(path.join(tmpdir(), 'cockpit-watch-only-home-'));
process.env.COCKPIT_HOME = cockpitHomeDir;
process.env.COCKPIT_OPERATOR_TOKEN = process.env.COCKPIT_OPERATOR_TOKEN || 'test-operator-token-16plus';
after(() => rm(cockpitHomeDir, { recursive: true, force: true }));

const registry = await import('../src/session-registry.js');
const { createRouter } = await import('../src/router.js');
const { registerSessionRoutes } = await import('../src/routes/sessions.js');
const { registerSessionActionRoutes } = await import('../src/routes/session-actions.js');
const { handleClientMessage, attachSocket } = await import('../src/ws-input.js');

const WATCH_ONLY_BODY = { error: 'superagent worker sessions are watch only', code: 'ERR_WATCH_ONLY' };

// Every handle method (and every handle.query method) records its name in
// `calls`, so a refused request can be shown to have reached nothing.
function recordingStartSession(calls, decisions = []) {
  const record = (name, fn) => (...args) => { calls.push(name); return fn(...args); };
  return () => ({
    pushInput: record('pushInput', () => {}),
    close: record('close', () => {}),
    interrupt: record('interrupt', async () => {}),
    listQueue: () => [],
    setMode: record('setMode', async (m) => m),
    getMode: () => 'default',
    resolveApproval: record('resolveApproval', (requestId, decision) => {
      decisions.push(decision);
      return { resolved: true, toolName: 'Bash', scope: decision.alwaysAllow === 'project' ? 'project' : decision.alwaysAllow ? 'session' : null };
    }),
    rewind: record('rewind', async () => ({ canRewind: false })),
    query: {
      setModel: record('setModel', async () => {}),
      setEffort: record('setEffort', async () => {}),
      supportedModels: async () => [],
      supportedCommands: async () => [],
      supportedAgents: async () => [],
      setMaxThinkingTokens: record('setMaxThinkingTokens', async () => {}),
      mcpServerStatus: async () => [],
      toggleMcpServer: record('toggleMcpServer', async () => {}),
      reconnectMcpServer: record('reconnectMcpServer', async () => {}),
      reloadPlugins: record('reloadPlugins', async () => ({ plugins: [] })),
      setPluginEnabled: record('setPluginEnabled', async () => {}),
    },
  });
}

const policyOf = (policies) => (id) => policies[id] ?? 'normal';

async function serve(t, { policies, supervisorOwned = new Set(), sessionPolicy = policyOf(policies) }) {
  const router = createRouter();
  registerSessionRoutes(router, { isSupervisorOwned: (id) => supervisorOwned.has(id), sessionPolicy });
  registerSessionActionRoutes(router, { sessionPolicy });
  const server = createServer((req, res) => {
    router.handle(req, res, new URL(req.url, 'http://127.0.0.1')).then((handled) => {
      if (!handled) { res.writeHead(404); res.end(); }
    }).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  return async (route, { method = 'GET', token, body } = {}) => {
    const res = await fetch(base + route, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
}

async function makeRow(t, calls = [], decisions = []) {
  const cwd = await mkdtemp(path.join(tmpdir(), 'cockpit-watch-only-cwd-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const row = registry.createSession({ cwd, resume: 'transcript-watch-only', startSessionImpl: recordingStartSession(calls, decisions) });
  return { row, cwd, calls, decisions };
}

const MUTATING_ACTIONS = [
  ['POST', 'mode', { mode: 'plan' }],
  ['POST', 'interrupt', {}],
  ['POST', 'force-idle', {}],
  ['POST', 'mcp-toggle', { name: 'example', enabled: false }],
  ['POST', 'mcp-reconnect', { name: 'example' }],
  ['POST', 'reload-plugins', {}],
  ['POST', 'plugin-enabled', { pluginKey: 'formatter@anthropic-tools', enabled: false }],
  ['POST', 'git-guard', { mode: 'off' }],
  ['POST', 'handshake', { value: 'anything' }],
  ['POST', 'model', { model: 'claude-haiku-5-5' }],
  ['DELETE', 'permissions', { rule: 'Bash' }],
  ['POST', 'title', { title: 'Renamed' }],
  ['POST', 'effort', { effort: 'high' }],
  ['POST', 'thinking', { maxThinkingTokens: 1000 }],
  ['POST', 'auto-continue', { enabled: true }],
  ['POST', 'approval-decision', { requestId: 'r1', decision: 'allow' }],
  ['POST', 'rewind', { turnIndex: 1 }],
];

test('every mutating session action is refused for a watch-only session', async (t) => {
  registry._reset();
  const { row, cwd, calls } = await makeRow(t);
  const api = await serve(t, { policies: { [row.id]: 'watch-only' } });
  const before = registry.toSummary(registry.get(row.id));
  for (const [method, action, body] of MUTATING_ACTIONS) {
    const res = await api(`/api/sessions/${row.id}/${action}`, { method, token: row.token, body });
    assert.equal(res.status, 403, `${method} ${action}`);
    assert.deepEqual(res.body, WATCH_ONLY_BODY, `${method} ${action}`);
  }
  assert.deepEqual(calls, [], 'no refused action reached the session handle');
  assert.deepEqual(registry.toSummary(registry.get(row.id)), before, 'no refused action changed the row');
  assert.deepEqual(await readdir(cwd), [], 'no refused action wrote project settings');
  assert.equal(registry.list().length, 1, 'rewind did not fork a new row');
});

test('a watch-only refusal still requires the session token first', async (t) => {
  registry._reset();
  const { row } = await makeRow(t);
  const api = await serve(t, { policies: { [row.id]: 'watch-only' } });
  const res = await api(`/api/sessions/${row.id}/mode`, { method: 'POST', token: 'wrong', body: { mode: 'plan' } });
  assert.equal(res.status, 401);
});

test('reads stay allowed', async (t) => {
  registry._reset();
  const { row } = await makeRow(t);
  const api = await serve(t, { policies: { [row.id]: 'watch-only' } });
  for (const action of ['models', 'diff', 'earlier-history']) {
    const res = await api(`/api/sessions/${row.id}/${action}`, { token: row.token });
    assert.notEqual(res.status, 403, `GET ${action}`);
  }
  const summary = await api(`/api/sessions/${row.id}`, { token: row.token });
  assert.equal(summary.status, 200);
  assert.equal(summary.body.id, row.id);
  assert.equal(summary.body.watchOnly, true);
  assert.equal(summary.body.live, false);
});

test('DELETE /api/sessions/:id is refused for a watch-only session', async (t) => {
  registry._reset();
  const { row, calls } = await makeRow(t);
  const api = await serve(t, { policies: { [row.id]: 'watch-only' } });
  const res = await api(`/api/sessions/${row.id}`, { method: 'DELETE', token: row.token });
  assert.equal(res.status, 403);
  assert.deepEqual(res.body, WATCH_ONLY_BODY);
  assert.ok(registry.get(row.id), 'the row survives');
  assert.deepEqual(calls, []);
});

test('a session that is not watch-only is unaffected', async (t) => {
  registry._reset();
  const { row } = await makeRow(t);
  const api = await serve(t, { policies: { 'some-other-session': 'watch-only' } });
  const res = await api(`/api/sessions/${row.id}/title`, { method: 'POST', token: row.token, body: { title: 'Renamed' } });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { title: 'Renamed' });
  const summary = await api(`/api/sessions/${row.id}`, { token: row.token });
  assert.equal(summary.body.watchOnly, false);
  assert.equal(summary.body.live, false);
});

test('attach-token reports watchOnly for a worker session and not for any other', async (t) => {
  registry._reset();
  const { row } = await makeRow(t);
  const api = await serve(t, { policies: { [row.id]: 'watch-only' }, supervisorOwned: new Set([row.id]) });
  const res = await api(`/api/sessions/${row.id}/attach-token`);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { id: row.id, token: row.token, watchOnly: true, live: false });

  const plain = await serve(t, { policies: {} });
  const normal = await plain(`/api/sessions/${row.id}/attach-token`);
  assert.equal(normal.status, 200);
  assert.deepEqual(normal.body, { id: row.id, token: row.token, watchOnly: false, live: false });
});

function fakeWsRegistry() {
  const calls = [];
  const spy = (name) => (...args) => { calls.push([name, ...args]); return Promise.resolve(); };
  return {
    calls,
    sendInput: spy('sendInput'),
    removeQueued: spy('removeQueued'),
    reorderQueue: spy('reorderQueue'),
    sendNow: spy('sendNow'),
    delegateTask: (...args) => { calls.push(['delegateTask', ...args]); },
  };
}

function fakeWs({ readyState = 1 } = {}) {
  const sent = [];
  return { sent, readyState, OPEN: 1, send: (frame) => sent.push(JSON.parse(frame)) };
}

const REFUSED_PAYLOADS = [
  { type: 'input', text: 'hello' },
  { type: 'queue-remove', queueId: 'q1' },
  { type: 'queue-reorder', queueIds: ['q1', 'q2'] },
  { type: 'queue-send-now', queueId: 'q1' },
  { type: 'delegate', targetName: 'Other', text: 'hi' },
];

test('a refusal for a socket that already closed is dropped, not sent', () => {
  const reg = fakeWsRegistry();
  const ws = fakeWs({ readyState: 3 });
  ws.send = () => { throw new Error('sent on a closed socket'); };
  handleClientMessage({ id: 'worker', payload: { type: 'input', text: 'hello' }, ws, registry: reg, sessionPolicy: policyOf({ worker: 'watch-only' }) });
  assert.deepEqual(reg.calls, []);
});

test('ws input is refused for a watch-only session', () => {
  const sessionPolicy = policyOf({ worker: 'watch-only' });
  for (const payload of REFUSED_PAYLOADS) {
    const reg = fakeWsRegistry();
    const ws = fakeWs();
    handleClientMessage({ id: 'worker', payload, ws, registry: reg, sessionPolicy });
    assert.deepEqual(reg.calls, [], payload.type);
    assert.deepEqual(ws.sent, [{ type: 'cockpit:watch-only', error: 'superagent worker sessions are watch only' }], payload.type);
  }

  const reg = fakeWsRegistry();
  const ws = fakeWs();
  handleClientMessage({ id: 'hand-driven', payload: { type: 'input', text: 'hello' }, ws, registry: reg, sessionPolicy });
  assert.deepEqual(reg.calls, [['sendInput', 'hand-driven', 'hello']]);
  assert.deepEqual(ws.sent, []);
});

test('ws input of other types on a watch-only session is ignored, not answered', () => {
  const reg = fakeWsRegistry();
  const ws = fakeWs();
  handleClientMessage({ id: 'worker', payload: { type: 'ping' }, ws, registry: reg, sessionPolicy: () => 'watch-only' });
  assert.deepEqual(reg.calls, []);
  assert.deepEqual(ws.sent, []);
});

test('a ws frame that is not an object is ignored, not thrown on', () => {
  for (const payload of [null, [], [{ type: 'input', text: 'hi' }], 1, 'x', true]) {
    for (const id of ['worker', 'hand-driven']) {
      const reg = fakeWsRegistry();
      const ws = fakeWs();
      assert.doesNotThrow(() => handleClientMessage({ id, payload, ws, registry: reg, sessionPolicy: policyOf({ worker: 'watch-only' }) }), `${JSON.stringify(payload)} on ${id}`);
      assert.deepEqual(reg.calls, [], `${JSON.stringify(payload)} on ${id}`);
      assert.deepEqual(ws.sent, [], `${JSON.stringify(payload)} on ${id}`);
    }
  }
});

const LIVE_ALLOWED_PAYLOADS = [
  [{ type: 'input', text: 'hello' }, ['sendInput', 'worker', 'hello']],
  [{ type: 'queue-remove', queueId: 'q1' }, ['removeQueued', 'worker', 'q1']],
  [{ type: 'queue-reorder', queueIds: ['q1', 'q2'] }, ['reorderQueue', 'worker', ['q1', 'q2']]],
  [{ type: 'queue-send-now', queueId: 'q1' }, ['sendNow', 'worker', 'q1']],
];

test('a live session accepts input and queue frames but not delegate', () => {
  const sessionPolicy = policyOf({ worker: 'live' });
  for (const [payload, call] of LIVE_ALLOWED_PAYLOADS) {
    const reg = fakeWsRegistry();
    const ws = fakeWs();
    handleClientMessage({ id: 'worker', payload, ws, registry: reg, sessionPolicy });
    assert.deepEqual(reg.calls, [call], payload.type);
    assert.deepEqual(ws.sent, [], payload.type);
  }

  const reg = fakeWsRegistry();
  const ws = fakeWs();
  handleClientMessage({ id: 'worker', payload: { type: 'delegate', targetName: 'Other', text: 'hi' }, ws, registry: reg, sessionPolicy });
  assert.deepEqual(reg.calls, []);
  assert.deepEqual(ws.sent, [{ type: 'cockpit:live-refused', error: 'live superagent sessions cannot delegate' }]);
});

test('a live session allows approval-decision and interrupt only', async (t) => {
  registry._reset();
  const { row, cwd, calls } = await makeRow(t);
  const api = await serve(t, { policies: { [row.id]: 'live' } });
  for (const [method, action, body] of MUTATING_ACTIONS) {
    if (action === 'approval-decision' || action === 'interrupt') continue;
    const res = await api(`/api/sessions/${row.id}/${action}`, { method, token: row.token, body });
    assert.equal(res.status, 403, `${method} ${action}`);
    assert.deepEqual(res.body, WATCH_ONLY_BODY, `${method} ${action}`);
  }
  assert.deepEqual(calls, [], 'no refused action reached the session handle');
  assert.deepEqual(await readdir(cwd), [], 'no refused action wrote project settings');
  assert.equal(registry.list().length, 1, 'rewind did not fork a new row');

  const decided = await api(`/api/sessions/${row.id}/approval-decision`, { method: 'POST', token: row.token, body: { requestId: 'r1', decision: 'allow' } });
  assert.equal(decided.status, 200);
  assert.deepEqual(calls, ['resolveApproval']);

  const stopped = await api(`/api/sessions/${row.id}/interrupt`, { method: 'POST', token: row.token, body: {} });
  assert.equal(stopped.status, 200);
  assert.deepEqual(calls, ['resolveApproval', 'interrupt']);
});

test('a live approval is allow-once: alwaysAllow is ignored and nothing is persisted', async (t) => {
  registry._reset();
  const { row, cwd, decisions } = await makeRow(t);
  const api = await serve(t, { policies: { [row.id]: 'live' } });
  for (const alwaysAllow of ['project', 'session', true]) {
    const res = await api(`/api/sessions/${row.id}/approval-decision`, { method: 'POST', token: row.token, body: { requestId: 'r1', decision: 'allow', alwaysAllow } });
    assert.equal(res.status, 200, String(alwaysAllow));
  }
  assert.equal(decisions.length, 3);
  for (const d of decisions) assert.equal(d.alwaysAllow, undefined);
  assert.deepEqual(await readdir(cwd), [], 'no settings file was written');
});

test('the allow-once strip uses the policy the gate saw', async (t) => {
  registry._reset();
  const { row, cwd, decisions } = await makeRow(t);
  let calls = 0;
  const api = await serve(t, { policies: {}, sessionPolicy: () => (++calls === 1 ? 'live' : 'normal') });
  const res = await api(`/api/sessions/${row.id}/approval-decision`, { method: 'POST', token: row.token, body: { requestId: 'r1', decision: 'allow', alwaysAllow: 'project' } });
  assert.equal(res.status, 200);
  assert.equal(decisions[0].alwaysAllow, undefined);
  assert.deepEqual(await readdir(cwd), [], 'no settings file was written');
});

test('a normal session keeps always-allow on approval-decision', async (t) => {
  registry._reset();
  const { row, cwd, decisions } = await makeRow(t);
  const api = await serve(t, { policies: {} });
  const res = await api(`/api/sessions/${row.id}/approval-decision`, { method: 'POST', token: row.token, body: { requestId: 'r1', decision: 'allow', alwaysAllow: 'project' } });
  assert.equal(res.status, 200);
  assert.equal(decisions[0].alwaysAllow, 'project');
  assert.deepEqual(await readdir(cwd), ['.claude']);
});

test('DELETE is refused for a live session', async (t) => {
  registry._reset();
  const { row, calls } = await makeRow(t);
  const api = await serve(t, { policies: { [row.id]: 'live' } });
  const res = await api(`/api/sessions/${row.id}`, { method: 'DELETE', token: row.token });
  assert.equal(res.status, 403);
  assert.deepEqual(res.body, WATCH_ONLY_BODY);
  assert.ok(registry.get(row.id), 'the row survives');
  assert.deepEqual(calls, []);
});

test('the session summary reports live for a live attempt', async (t) => {
  registry._reset();
  const { row } = await makeRow(t);
  const api = await serve(t, { policies: { [row.id]: 'live' }, supervisorOwned: new Set([row.id]) });
  const summary = await api(`/api/sessions/${row.id}`, { token: row.token });
  assert.equal(summary.status, 200);
  assert.equal(summary.body.watchOnly, false);
  assert.equal(summary.body.live, true);
  const attach = await api(`/api/sessions/${row.id}/attach-token`);
  assert.deepEqual(attach.body, { id: row.id, token: row.token, watchOnly: false, live: true });
});

function fakeSocket() {
  const sent = [];
  const handlers = {};
  return {
    sent,
    send: (frame) => sent.push(JSON.parse(frame)),
    on: (event, fn) => { handlers[event] = fn; },
    emit: (event, ...args) => handlers[event](...args),
  };
}

function fakeAttachRegistry() {
  const reg = fakeWsRegistry();
  reg.attachClient = (id, ws, since) => { reg.calls.push(['attachClient', id, since]); ws.send(JSON.stringify({ type: 'cockpit:hello' })); return true; };
  reg.detachClient = (id, ws) => { reg.calls.push(['detachClient', id]); };
  return reg;
}

test('the same socket follows the policy across promotion and end', () => {
  let policy = 'watch-only';
  const reg = fakeAttachRegistry();
  const ws = fakeSocket();
  attachSocket({ id: 'worker', ws, since: 0, registry: reg, sessionPolicy: () => policy });
  const input = (text) => ws.emit('message', Buffer.from(JSON.stringify({ type: 'input', text })));
  const sendInputs = () => reg.calls.filter(([name]) => name === 'sendInput');
  const refusals = () => ws.sent.filter((f) => f.type === 'cockpit:watch-only');

  input('before');
  assert.deepEqual(sendInputs(), []);
  assert.equal(refusals().length, 1);

  policy = 'live';
  input('during');
  assert.deepEqual(sendInputs(), [['sendInput', 'worker', 'during']]);
  assert.equal(refusals().length, 1);

  policy = 'watch-only';
  input('after');
  assert.deepEqual(sendInputs(), [['sendInput', 'worker', 'during']]);
  assert.equal(refusals().length, 2);

  ws.emit('close');
  assert.deepEqual(reg.calls.at(-1), ['detachClient', 'worker']);
});

test('attach sends the current capability', () => {
  for (const [policy, frame] of [
    ['live', { type: 'cockpit:capabilities', live: true, watchOnly: false }],
    ['watch-only', { type: 'cockpit:capabilities', live: false, watchOnly: true }],
    ['normal', { type: 'cockpit:capabilities', live: false, watchOnly: false }],
  ]) {
    const reg = fakeAttachRegistry();
    const ws = fakeSocket();
    attachSocket({ id: 'worker', ws, since: 0, registry: reg, sessionPolicy: () => policy });
    assert.deepEqual(reg.calls, [['attachClient', 'worker', 0]], policy);
    assert.deepEqual(ws.sent, [{ type: 'cockpit:hello' }, frame], policy);
  }

  let policy = 'watch-only';
  const reg = fakeAttachRegistry();
  attachSocket({ id: 'worker', ws: fakeSocket(), since: 0, registry: reg, sessionPolicy: () => policy });
  policy = 'live';
  const reconnect = fakeSocket();
  attachSocket({ id: 'worker', ws: reconnect, since: 42, registry: reg, sessionPolicy: () => policy });
  assert.deepEqual(reg.calls.at(-1), ['attachClient', 'worker', 42]);
  assert.deepEqual(reconnect.sent.at(-1), { type: 'cockpit:capabilities', live: true, watchOnly: false });
});

test('attach to a session the registry no longer has sends no capability', () => {
  const reg = fakeAttachRegistry();
  reg.attachClient = () => false;
  const ws = fakeSocket();
  attachSocket({ id: 'gone', ws, since: 0, registry: reg, sessionPolicy: () => 'live' });
  assert.deepEqual(ws.sent, []);
});
