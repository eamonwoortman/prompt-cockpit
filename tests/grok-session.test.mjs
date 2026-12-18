import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startGrokSession, rewindGrokSession } from '../src/grok-session.js';
import { createTerminalOutput } from '../src/terminal-output.js';
import { createGrokTerminalOutput } from '../src/grok-terminal-output.js';

// startGrokSession() falls back to getChildTracker()'s real singleton
// whenever no tracker is injected (there is no override point here at all -
// see child-tracker.js). Today's fake `proc`s below are plain EventEmitters
// with no `.pid`, so retain() never actually fires and nothing persists -
// but that is an accident of the current fakes, not a guarantee, so this
// guards it the same way tests/codex-app-server.test.mjs does.
process.env.COCKPIT_RUNTIME_FILE = path.join(await mkdtemp(path.join(tmpdir(), 'cockpit-grok-session-runtime-')), 'runtime.json');

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

function fakeConnect({ failInit = false, sessionId = 'grok-sess-1', hangPrompt = null, promptResult = { stopReason: 'end_turn' }, billingResult = null } = {}) {
  const proc = new EventEmitter();
  const requests = [];
  const permissionHandler = { fn: null };
  const notificationHandler = { fn: null };
  const client = {
    request: async (method, params) => {
      requests.push({ method, params });
      if (failInit && method === 'initialize') throw new Error('auth failed');
      if (method === 'session/prompt' && hangPrompt && hangPrompt.hold !== false) {
        return new Promise((resolve) => {
          hangPrompt.resolve = (result) => {
            hangPrompt.hold = false;
            resolve(result || { stopReason: 'end_turn' });
          };
        });
      }
      if (method === 'session/new') {
        return {
          sessionId,
          models: {
            currentModelId: 'grok-4.5',
            availableModels: [{ modelId: 'grok-4.5', name: 'Grok 4.5' }, { modelId: 'grok-4.6', name: 'Grok 4.6' }],
          },
        };
      }
      if (method === 'session/prompt') return promptResult;
      if (method === '_x.ai/billing') return billingResult;
      if (method === '_x.ai/rewind/points') return { rewind_points: [{ prompt_index: 0 }, { prompt_index: 2 }] };
      if (method === '_x.ai/rewind/execute') return { success: true, target_prompt_index: params.target_prompt_index };
      if (method === 'session/set_model' || method === '_x.ai/session/set_model') return { modelId: params.modelId };
      if (method === 'session/set_mode') return { modeId: params.modeId };
      if (method === '_x.ai/session/fork') {
        return {
          newSessionId: params.newSessionId,
          parentSessionId: params.sourceSessionId,
          newCwd: params.newCwd,
          chatMessagesCopied: 0,
          updatesCopied: 0,
          planStateCopied: false,
        };
      }
      if (method === 'session/set_config_option' || method === 'session/set_effort' || method === '_x.ai/session/set_effort') {
        return { effort: params.effort || (params.configOption && params.configOption.value) };
      }
      return {};
    },
    notify: (method, params) => { requests.push({ method, params, notify: true }); },
    onRequest: (method, fn) => { if (method === 'session/request_permission') permissionHandler.fn = fn; },
    onNotification: (fn) => { notificationHandler.fn = fn; },
    rejectAll: () => {},
  };
  return {
    connection: { client, proc, getStderr: () => '' },
    requests,
    permissionHandler,
    notificationHandler,
    proc,
  };
}

function startFake(overrides = {}, connectOpts = {}) {
  const fake = fakeConnect(connectOpts);
  const messages = [];
  const states = [];
  const errors = [];
  const approvals = [];
  const session = startGrokSession({
    cwd: 'D:\\tmp',
    onMessage: (msg) => messages.push(msg),
    onStateChange: (s) => states.push(s),
    onError: (err) => errors.push(err),
    onApprovalRequest: (req) => approvals.push(req),
    connectImpl: () => fake.connection,
    ...overrides,
  });
  return { session, messages, states, errors, approvals, fake };
}

test('Grok shell snapshots reach the terminal live without repeating output', async () => {
  const terminal = createTerminalOutput();
  const hold = {};
  const { session, fake, messages } = startFake({ onTerminalOutput: terminal.accept }, { hangPrompt: hold });
  await flush();
  session.pushInput('compile');
  await flush();
  const send = (update) => fake.notificationHandler.fn('session/update', {
    update: { toolCallId: 'shell', ...update },
  });
  const snapshot = (status, text) => {
    const output = [...Buffer.from(text)];
    send({ sessionUpdate: 'tool_call_update', status, rawOutput: {
      type: 'Bash', output, total_bytes: output.length, exit_code: status === 'completed' ? 0 : null,
    } });
  };
  send({ sessionUpdate: 'tool_call', rawInput: { command: 'compile' },
    _meta: { 'x.ai/tool': { kind: 'execute', name: 'run_terminal_command' } } });
  send({ sessionUpdate: 'tool_call_update', kind: 'execute',
    content: [{ type: 'text', text: 'Command description' }] });
  snapshot('in_progress', 'first\n');
  snapshot('in_progress', 'first\n');
  const live = await terminal.read();
  assert.deepEqual(live.running, ['compile']);
  assert.equal(live.chunks.map(({ text }) => text).join(''), '\n$ compile\nfirst\n');
  assert.equal(messages.some((msg) => msg.message?.content?.[0]?.type === 'tool_result'), false);

  snapshot('in_progress', 'first\nlast\n');
  snapshot('completed', 'first\nlast\n');
  const done = await terminal.read({ after: live.chunks.at(-1).seq });
  assert.deepEqual(done.running, []);
  assert.equal(done.chunks.map(({ text }) => text).join(''), 'last\n\n[completed, exit 0]\n');
  assert.equal(messages.filter((msg) => msg.message?.content?.[0]?.type === 'tool_result').length, 1);
  hold.resolve();
  await flush();
  session.close();
  terminal.close();
});

test('Grok truncated snapshots preserve the prefix and add the suffix at its actual offset', async () => {
  const terminal = createTerminalOutput();
  const grok = createGrokTerminalOutput(terminal.accept);
  const send = (status, text, totalBytes, truncated = false) => grok.update({
    toolCallId: 'shell', sessionUpdate: 'tool_call_update', status,
    rawOutput: {
      type: 'Bash', command: 'compile', output: [...Buffer.from(text)],
      total_bytes: totalBytes, truncated,
    },
  }, 1);
  send('in_progress', 'first\n', 6);
  const truncated = 'first\n\n\n... (output truncated) ...\n\nlast\n';
  send('in_progress', truncated, 100, true);
  send('completed', truncated, 100, true);
  const result = await terminal.read();
  assert.equal(result.chunks.map(({ text }) => text).join(''),
    '\n$ compile\nfirst\n\n[Some earlier output was unavailable from Grok]\nlast\n\n[completed]\n');
  terminal.close();
});

test('query.grokRateLimits reads the weekly pool and does not invent a 5-hour window', async () => {
  const billingResult = {
    config: {
      creditUsagePercent: 1,
      currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', end: '2026-11-28T23:08:31.604947+00:00' },
    },
    subscription_tier: 'SuperGrok',
  };
  const { session, fake } = startFake({}, { billingResult });
  const limits = await session.query.grokRateLimits();
  assert.equal(fake.requests.some((request) => request.method === '_x.ai/billing'), true);
  assert.deepEqual(limits, {
    seven_day: { utilization: 1, resets_at: Date.parse('2026-11-28T23:08:31.604947+00:00') },
  });
  assert.equal(Object.hasOwn(limits, 'five_hour'), false);
});

test('startGrokSession inits, creates a session, and emits system/init', async () => {
  const { messages, states, errors, fake } = startFake();
  await flush();
  await flush();
  assert.deepEqual(errors, []);
  assert.ok(states.includes('idle'));
  assert.equal(fake.requests[0].method, 'initialize');
  assert.equal(fake.requests[1].method, 'session/new');
  const init = messages.find((m) => m.type === 'system' && m.subtype === 'init');
  assert.ok(init);
  assert.equal(init.session_id, 'grok-sess-1');
});

test('cockpitMcp adds the cockpit HTTP server to session/new; absent keeps []', async () => {
  const withMcp = startFake({ cockpitMcp: { url: 'http://127.0.0.1:4317/mcp/abc', token: 'tok' } });
  await flush();
  await flush();
  const created = withMcp.fake.requests.find((r) => r.method === 'session/new');
  assert.deepEqual(created.params.mcpServers, [
    {
      type: 'http',
      name: 'cockpit',
      url: 'http://127.0.0.1:4317/mcp/abc',
      headers: [{ name: 'Authorization', value: 'Bearer tok' }],
    },
  ]);

  const without = startFake();
  await flush();
  await flush();
  assert.deepEqual(without.fake.requests.find((r) => r.method === 'session/new').params.mcpServers, []);
});

test('cockpitMcp is also passed on session/load (resume)', async () => {
  const { fake } = startFake({ resume: 'old-sess', cockpitMcp: { url: 'http://x/mcp/1', token: 't' } });
  await flush();
  await flush();
  const loaded = fake.requests.find((r) => r.method === 'session/load');
  assert.equal(loaded.params.mcpServers[0].name, 'cockpit');
  assert.equal(loaded.params.mcpServers[0].headers[0].value, 'Bearer t');
});

test('pushInput echoes the user turn and sends session/prompt', async () => {
  const { session, messages, fake } = startFake();
  await flush();
  await flush();
  session.pushInput('hello grok');
  await flush();
  await flush();
  const user = messages.find((m) => m.turnIndex === 1);
  assert.equal(user.message.content, 'hello grok');
  const prompt = fake.requests.find((r) => r.method === 'session/prompt');
  assert.ok(prompt);
  assert.equal(prompt.params.prompt[0].text, 'hello grok');
  assert.ok(messages.some((m) => m.type === 'result' && m.subtype === 'success'));
});

test('ACP tool updates are forwarded as sdk messages', async () => {
  const { messages, fake } = startFake();
  await flush();
  await flush();
  fake.notificationHandler.fn('session/update', {
    update: { sessionUpdate: 'agent_message_chunk', content: { text: 'hi' } },
  });
  assert.equal(messages.at(-1).type, 'assistant');
  assert.equal(messages.at(-1).message.content[0].text, 'hi');
});

test('turn_completed on _x.ai/session/update is forwarded with usage', async () => {
  const { messages, fake } = startFake();
  await flush();
  await flush();
  fake.notificationHandler.fn('_x.ai/session/update', {
    update: {
      sessionUpdate: 'turn_completed',
      usage: { inputTokens: 101544, outputTokens: 1128, costUsdTicks: 210854400 },
    },
  });
  const billed = messages.find((m) => m.type === 'assistant' && m.message && m.message.usage);
  assert.ok(billed, 'updates.jsonl rewrites the bill as _x.ai/session/update');
  assert.equal(billed.message.usage.input_tokens, 101544);
  assert.equal(billed.message.usage.output_tokens, 1128);
  assert.equal(billed.message.usage.cost_usd_ticks, 210854400);
});

test('turn_completed on _x.ai/session_notification is forwarded with usage', async () => {
  const { messages, fake } = startFake();
  await flush();
  await flush();
  // Live stdio shape (confirmed against grok agent stdio): method is
  // `_x.ai/session_notification`, params may be the update itself.
  fake.notificationHandler.fn('_x.ai/session_notification', {
    sessionUpdate: 'turn_completed',
    usage: { inputTokens: 16666, outputTokens: 41, cachedReadTokens: 1408, costUsdTicks: 53492200 },
  });
  const billed = messages.find((m) => m.type === 'assistant' && m.message && m.message.usage);
  assert.ok(billed, 'live Grok bills arrive on _x.ai/session_notification');
  assert.equal(billed.message.usage.input_tokens, 16666);
  assert.equal(billed.message.usage.output_tokens, 41);
  assert.equal(billed.message.usage.cache_read_input_tokens, 1408);
  assert.equal(billed.message.usage.cost_usd_ticks, 53492200);
});

test('session/prompt _meta.usage bills the turn when no notification arrives', async () => {
  const { session, messages } = startFake({}, {
    promptResult: {
      stopReason: 'end_turn',
      _meta: {
        usage: { inputTokens: 16666, outputTokens: 41, costUsdTicks: 53492200, cachedReadTokens: 1408 },
      },
    },
  });
  await flush();
  await flush();
  session.pushInput('hello grok');
  await flush();
  await flush();
  const billed = messages.filter((m) => m.type === 'assistant' && m.message && m.message.usage);
  assert.equal(billed.length, 1, 'prompt-result usage is the fallback when the notification is missing');
  assert.equal(billed[0].message.usage.input_tokens, 16666);
  assert.equal(billed[0].message.usage.output_tokens, 41);
  assert.equal(billed[0].message.usage.cost_usd_ticks, 53492200);
});

test('session/prompt _meta.usage is not double-counted after a turn_completed notification', async () => {
  const hangPrompt = {};
  const { session, messages, fake } = startFake({}, { hangPrompt });
  await flush();
  await flush();
  session.pushInput('hello grok');
  await flush();
  await flush();
  fake.notificationHandler.fn('_x.ai/session_notification', {
    sessionUpdate: 'turn_completed',
    usage: { inputTokens: 16666, outputTokens: 41, costUsdTicks: 53492200 },
  });
  hangPrompt.resolve({
    stopReason: 'end_turn',
    _meta: { usage: { inputTokens: 16666, outputTokens: 41, costUsdTicks: 53492200 } },
  });
  await flush();
  await flush();
  const billed = messages.filter((m) => m.type === 'assistant' && m.message && m.message.usage);
  assert.equal(billed.length, 1, 'one turn, one bill');
});

test('unrelated ACP notifications are ignored', async () => {
  const { messages, fake } = startFake();
  await flush();
  await flush();
  const before = messages.length;
  fake.notificationHandler.fn('session/cancel', {
    update: { sessionUpdate: 'turn_completed', usage: { inputTokens: 1, outputTokens: 1 } },
  });
  assert.equal(messages.length, before);
});

test('live user_message_chunk is dropped because pushInput already echoed it', async () => {
  const { session, messages, fake } = startFake();
  await flush();
  await flush();
  session.pushInput('hello grok');
  await flush();
  await flush();
  const usersBefore = messages.filter((m) => m.type === 'user');
  fake.notificationHandler.fn('session/update', {
    update: { sessionUpdate: 'user_message_chunk', content: { text: 'hello grok' } },
  });
  const usersAfter = messages.filter((m) => m.type === 'user');
  assert.equal(usersBefore.length, 1);
  assert.equal(usersAfter.length, 1);
});

test('duplicate pushInput while a prompt is in flight is dropped', async () => {
  const hangPrompt = {};
  const { session, messages, fake } = startFake({}, { hangPrompt });
  await flush();
  await flush();
  session.pushInput('same text');
  await flush();
  await flush();
  session.pushInput('same text');
  await flush();
  await flush();
  const prompts = fake.requests.filter((r) => r.method === 'session/prompt');
  assert.equal(prompts.length, 1);
  assert.equal(messages.filter((m) => m.type === 'user').length, 1);
  hangPrompt.resolve();
  await flush();
  await flush();
});

test('pushInput returns a queueId on success and null when closed or deduped', async () => {
  const hangPrompt = {};
  const { session } = startFake({}, { hangPrompt });
  await flush();
  await flush();
  const id = session.pushInput('hello grok');
  assert.equal(typeof id, 'string');
  await flush();
  await flush();
  assert.equal(session.pushInput('hello grok'), null, 'duplicate in-flight prompt is not tagged');
  hangPrompt.resolve();
  await flush();
  await flush();
  session.close();
  assert.equal(session.pushInput('after close'), null);
});

test('forceIdle marks a late in-flight result stale and still runs a newly pushed prompt', async () => {
  const hangPrompt = {};
  const { session, messages, fake } = startFake({}, { hangPrompt });
  await flush();
  await flush();
  session.pushInput('first');
  await flush();
  await flush();
  session.forceIdle();
  assert.ok(fake.requests.some((r) => r.notify && r.method === 'session/cancel'));
  const secondId = session.pushInput('second');
  assert.equal(typeof secondId, 'string');
  hangPrompt.resolve({ stopReason: 'cancelled' });
  await flush();
  await flush();
  const results = messages.filter((m) => m.type === 'result');
  assert.ok(results.some((m) => m._cockpitStale === true), 'abandoned first turn must arrive as stale');
  assert.ok(results.some((m) => m._cockpitStale !== true), 'second turn must still emit a live result');
  const prompts = fake.requests.filter((r) => r.method === 'session/prompt');
  assert.equal(prompts.length, 2);
  assert.equal(prompts[1].params.prompt[0].text, 'second');
});

test('forceIdle skips a prompt that was still queued on promptTail', async () => {
  const hangPrompt = {};
  const { session, fake, states } = startFake({}, { hangPrompt });
  await flush();
  await flush();
  session.pushInput('first');
  await flush();
  await flush();
  session.pushInput('second');
  await flush();
  await flush();
  session.forceIdle();
  assert.equal(states[states.length - 1], 'idle');
  hangPrompt.resolve({ stopReason: 'cancelled' });
  await flush();
  await flush();
  const prompts = fake.requests.filter((r) => r.method === 'session/prompt');
  assert.equal(prompts.length, 1, 'queued second prompt must not be sent after forceIdle');
  assert.equal(prompts[0].params.prompt[0].text, 'first');
});

// 2026-09-02 review, finding #4: listQueue() used to be hardcoded [],
// hiding a real turn still waiting behind an in-flight one instead of
// reporting it like session.js's/codex-session.js's own listQueue do.
test('listQueue reports a prompt still waiting behind an in-flight one, not just []', async () => {
  const hangPrompt = {};
  const { session } = startFake({}, { hangPrompt });
  await flush();
  await flush();
  session.pushInput('first');
  await flush();
  await flush();
  assert.deepEqual(session.listQueue(), [], 'first is the one actually running now, not queued');
  const secondId = session.pushInput('second');
  await flush();
  await flush();
  assert.deepEqual(session.listQueue(), [{ id: secondId, text: 'second' }]);
  hangPrompt.resolve();
  await flush();
  await flush();
});

// 2026-09-02 review, finding #4: interrupt() (the Stop button) used to only
// cancel the in-flight turn, leaving anything already chained on
// promptTail (a burst of messages sent before the first one even started)
// to fire on its own once the cancelled turn's own request settled -
// "Stop" did not actually stop everything. It now drains the same way
// forceIdle already did.
test('interrupt (Stop) drains a prompt still queued on promptTail, matching forceIdle', async () => {
  const hangPrompt = {};
  const { session, fake, states } = startFake({}, { hangPrompt });
  await flush();
  await flush();
  session.pushInput('first');
  await flush();
  await flush();
  session.pushInput('second');
  await flush();
  await flush();

  await session.interrupt();
  assert.equal(states[states.length - 1], 'idle');
  assert.deepEqual(session.listQueue(), [], 'interrupt must drain anything still queued, not just cancel what is running');

  hangPrompt.resolve({ stopReason: 'cancelled' });
  await flush();
  await flush();
  const prompts = fake.requests.filter((r) => r.method === 'session/prompt');
  assert.equal(prompts.length, 1, 'the still-queued second prompt must never be sent after interrupt');
  assert.equal(prompts[0].params.prompt[0].text, 'first');
});

test('a new pushInput while a prompt is in flight cancels the current turn', async () => {
  const hangPrompt = {};
  const { session, fake } = startFake({}, { hangPrompt });
  await flush();
  await flush();
  session.pushInput('first');
  await flush();
  await flush();
  session.pushInput('second');
  await flush();
  await flush();
  assert.ok(fake.requests.some((r) => r.notify && r.method === 'session/cancel'));
  hangPrompt.resolve({ stopReason: 'cancelled' });
  await flush();
  await flush();
  const prompts = fake.requests.filter((r) => r.method === 'session/prompt');
  assert.equal(prompts.length, 2);
  assert.equal(prompts[0].params.prompt[0].text, 'first');
  assert.equal(prompts[1].params.prompt[0].text, 'second');
});

test('resume uses session/load instead of session/new', async () => {
  const { fake } = startFake({ resume: 'old-id' });
  await flush();
  await flush();
  assert.ok(fake.requests.some((r) => r.method === 'session/load' && r.params.sessionId === 'old-id'));
  assert.ok(!fake.requests.some((r) => r.method === 'session/new'));
});

test('default mode routes permission requests to the client', async () => {
  const { approvals, fake } = startFake();
  await flush();
  await flush();
  const pending = fake.permissionHandler.fn({
    toolCall: { toolCallId: 'c1', toolName: 'read_file', rawInput: { path: 'a' }, title: 'Read' },
    options: [
      { optionId: 'allow-once', kind: 'allow_once' },
      { optionId: 'reject-once', kind: 'reject_once' },
    ],
  });
  await flush();
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].toolName, 'read_file');
  // leave it hanging - just proving it asked
  assert.equal(typeof pending.then, 'function');
});

test('bypassPermissions auto-allows without asking the client', async () => {
  const { approvals, fake } = startFake({ permissionMode: 'bypassPermissions' });
  await flush();
  await flush();
  const result = await fake.permissionHandler.fn({
    toolCall: { toolCallId: 'c1', title: 'Edit' },
    options: [{ optionId: 'allow-once', kind: 'allow_once' }],
  });
  assert.equal(approvals.length, 0);
  assert.equal(result.outcome.optionId, 'allow-once');
});

test('auto mode survives initialization and allows tools without asking the client', async () => {
  const { session, messages, approvals, fake } = startFake({ permissionMode: 'auto' });
  await flush();
  await flush();
  assert.equal(session.getMode(), 'auto');
  assert.equal(messages.find((msg) => msg.subtype === 'init').permissionMode, 'auto');
  for (const kind of ['edit', 'execute']) {
    const result = await fake.permissionHandler.fn({
      toolCall: { toolCallId: kind, kind },
      options: [{ optionId: 'allow-once', kind: 'allow_once' }],
    });
    assert.equal(result.outcome.optionId, 'allow-once');
  }
  assert.equal(approvals.length, 0);
  session.close();
});

test('acceptEdits auto-allows edits only; bash is asked', async () => {
  const { approvals, fake } = startFake({ permissionMode: 'acceptEdits' });
  await flush();
  await flush();
  const edit = await fake.permissionHandler.fn({
    toolCall: { toolCallId: 'e1', kind: 'edit' },
    options: [{ optionId: 'allow-once', kind: 'allow_once' }],
  });
  assert.equal(edit.outcome.optionId, 'allow-once');
  assert.equal(approvals.length, 0);
  fake.permissionHandler.fn({
    toolCall: { toolCallId: 'b1', kind: 'execute', toolName: 'run_terminal_command' },
    options: [{ optionId: 'allow-once', kind: 'allow_once' }],
  });
  await flush();
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].toolName, 'run_terminal_command');
});

test('plan mode denies non-read tools without asking', async () => {
  const { approvals, fake } = startFake({ permissionMode: 'plan' });
  await flush();
  await flush();
  const denied = await fake.permissionHandler.fn({
    toolCall: { toolCallId: 'e1', kind: 'edit' },
    options: [{ optionId: 'reject-once', kind: 'reject_once' }],
  });
  assert.equal(approvals.length, 0);
  assert.equal(denied.outcome.optionId, 'reject-once');
});

test('spawn error is reported instead of becoming an unhandled crash', async () => {
  const { errors, states, fake } = startFake();
  await flush();
  await flush();
  fake.proc.emit('error', new Error('spawn grok ENOENT'));
  await flush();
  assert.ok(states.includes('error'));
  assert.match(String(errors.at(-1)), /ENOENT/);
});

test('MCP and plugin query methods go through the injected Grok extensions', async () => {
  const calls = [];
  const { session } = startFake({
    grokExtensionsImpl: {
      mcpServerStatus: async () => {
        calls.push('status');
        return [{ name: 'ffind', status: 'pending', canReconnect: false }];
      },
      toggleMcpServer: async (name, enabled) => { calls.push(['toggle', name, enabled]); },
      reloadPlugins: async () => {
        calls.push('reload');
        return { plugins: [{ name: 'playwright', source: 'user', enabled: true }] };
      },
      setPluginEnabled: async (pluginKey, enabled) => { calls.push(['plugin', pluginKey, enabled]); },
      supportedCommands: async () => {
        calls.push('commands');
        return [{ name: 'caveman', description: 'talk like caveman' }];
      },
      supportedAgents: async () => {
        calls.push('agents');
        return [{ name: 'explore', description: 'read-only explorer' }];
      },
    },
  });
  await flush();
  await flush();
  const commands = await session.query.supportedCommands();
  assert.equal(commands[0].name, 'caveman');
  const agents = await session.query.supportedAgents();
  assert.equal(agents[0].name, 'explore');
  const servers = await session.query.mcpServerStatus();
  assert.equal(servers[0].name, 'ffind');
  await session.query.toggleMcpServer('ffind', false);
  const plugins = await session.query.reloadPlugins();
  assert.equal(plugins.plugins[0].name, 'playwright');
  await session.query.setPluginEnabled('playwright@user', true);
  await assert.rejects(session.query.reconnectMcpServer('ffind'), /not supported/);
  assert.deepEqual(calls, ['commands', 'agents', 'status', ['toggle', 'ffind', false], 'reload', ['plugin', 'playwright@user', true]]);
});

test('supportedModels comes from session/new; setModel and setEffort hit ACP', async () => {
  const { session, fake } = startFake();
  await flush();
  await flush();
  const models = await session.query.supportedModels();
  assert.equal(models[0].value, 'grok-4.5');
  await session.query.setModel('grok-4.6');
  await session.query.setEffort('low');
  assert.ok(fake.requests.some((r) => r.method === 'session/set_model' && r.params.modelId === 'grok-4.6'));
  assert.ok(fake.requests.some((r) => r.method === 'session/set_mode' && r.params.modeId === 'low'));
});

test('forkAt copies via _x.ai/session/fork then rewinds the child', async () => {
  const rewindCalls = [];
  const { session, fake } = startFake({
    rewindExistingImpl: async (opts) => {
      rewindCalls.push(opts);
      return { success: true, target_prompt_index: opts.promptIndex };
    },
  });
  await flush();
  await flush();
  const forked = await session.forkAt(2);
  const forkReq = fake.requests.find((r) => r.method === '_x.ai/session/fork');
  assert.ok(forkReq);
  assert.equal(forkReq.params.sourceSessionId, 'grok-sess-1');
  assert.equal(forkReq.params.sourceCwd, 'D:\\tmp');
  assert.equal(forkReq.params.newCwd, 'D:\\tmp');
  assert.equal(typeof forkReq.params.newSessionId, 'string');
  assert.equal(forked.newSessionId, forkReq.params.newSessionId);
  assert.equal(rewindCalls.length, 1);
  assert.equal(rewindCalls[0].sessionId, forked.newSessionId);
  assert.equal(rewindCalls[0].promptIndex, 2);
  assert.equal(rewindCalls[0].cwd, 'D:\\tmp');
});

test('rewindGrokSession loads the target id then executes rewind', async () => {
  const fake = fakeConnect({ sessionId: 'child-1' });
  const result = await rewindGrokSession({
    cwd: 'D:\\tmp',
    sessionId: 'child-1',
    promptIndex: 2,
    connectImpl: () => fake.connection,
  });
  assert.equal(result.target_prompt_index, 2);
  assert.equal(fake.requests[0].method, 'initialize');
  assert.equal(fake.requests[1].method, 'session/load');
  assert.equal(fake.requests[1].params.sessionId, 'child-1');
  assert.equal(fake.requests[2].method, '_x.ai/rewind/execute');
  assert.equal(fake.requests[2].params.target_prompt_index, 2);
});

test('listRewindPoints and rewindTo call the underscore ACP methods', async () => {
  const { session, fake } = startFake();
  await flush();
  await flush();
  const points = await session.listRewindPoints();
  assert.equal(points[1].prompt_index, 2);
  const exec = await session.rewindTo(2);
  assert.equal(exec.target_prompt_index, 2);
  assert.ok(fake.requests.some((r) => r.method === '_x.ai/rewind/points'));
  assert.ok(fake.requests.some((r) => r.method === '_x.ai/rewind/execute' && r.params.target_prompt_index === 2));
});

test('init failure goes to error state', async () => {
  const { states, errors } = startFake({}, { failInit: true });
  await flush();
  await flush();
  assert.ok(states.includes('error'));
  assert.match(String(errors[0]), /auth failed/);
});

test('Grok echoes a prompt only when it is about to be sent', async () => {
  const { session, messages } = startFake();
  const echoed = () => messages.filter((m) => m.type === 'user');
  // Still starting up: the prompt is waiting, not taken.
  session.pushInput('early');
  assert.equal(echoed().length, 0);
  for (let i = 0; i < 5; i += 1) await flush();
  assert.deepEqual(echoed().map((m) => [m.turnIndex, m.message.content]), [[1, 'early']]);
});

test('rewindGrokSession rejects immediately when proc errors or exits', async () => {
  for (const trigger of [
    (proc) => proc.emit('error', new Error('spawn grok ENOENT')),
    (proc) => proc.emit('exit', 1),
  ]) {
    const proc = new EventEmitter();
    let rejectPending;
    const client = {
      request: () => new Promise((_, reject) => { rejectPending = reject; }),
      rejectAll: (err) => rejectPending?.(err),
    };
    const pending = rewindGrokSession({
      cwd: 'D:\\tmp',
      sessionId: 'child-1',
      promptIndex: 1,
      connectImpl: () => ({ client, proc, getStderr: () => 'crashed' }),
    });
    await flush();
    trigger(proc);
    await assert.rejects(pending, /ENOENT|grok agent exited 1: crashed/);
  }
});

test('startup proc error never double-fires onError; startup failure kills proc', async () => {
  // 1. proc error during startup initialize: fail() runs once, catch sees closed===true
  const proc1 = new EventEmitter();
  let killed1 = false;
  proc1.kill = () => { killed1 = true; };
  let rejectInit;
  const states1 = [];
  const errors1 = [];
  startGrokSession({
    cwd: 'D:\\tmp',
    onMessage: () => {},
    onStateChange: (s) => states1.push(s),
    onError: (e) => errors1.push(e),
    connectImpl: () => ({
      proc: proc1,
      getStderr: () => '',
      client: {
        request: () => new Promise((_, reject) => { rejectInit = reject; }),
        notify: () => {},
        onRequest: () => {},
        onNotification: () => {},
        rejectAll: (err) => rejectInit?.(err),
      },
    }),
  });
  await flush();
  proc1.emit('error', new Error('spawn grok ENOENT'));
  await flush();
  await flush();
  assert.equal(errors1.length, 1);
  assert.equal(states1.filter((s) => s === 'error').length, 1);
  assert.equal(killed1, true);

  // 2. initialize rejects on RPC error -> startup catch kills proc
  const proc2 = new EventEmitter();
  let killed2 = false;
  proc2.kill = () => { killed2 = true; };
  const errors2 = [];
  startGrokSession({
    cwd: 'D:\\tmp',
    onMessage: () => {},
    onStateChange: () => {},
    onError: (e) => errors2.push(e),
    connectImpl: () => ({
      proc: proc2,
      getStderr: () => '',
      client: {
        request: async () => { throw new Error('auth failed'); },
        notify: () => {},
        onRequest: () => {},
        onNotification: () => {},
        rejectAll: () => {},
      },
    }),
  });
  await flush();
  await flush();
  assert.equal(errors2.length, 1);
  assert.equal(killed2, true);
});

test('close() during startup rejects ready, kills proc, and never emits error after closed', async () => {
  const proc = new EventEmitter();
  let killed = false;
  proc.kill = () => { killed = true; };
  let rejectInit;
  const states = [];
  const errors = [];
  const session = startGrokSession({
    cwd: 'D:\\tmp',
    onMessage: () => {},
    onStateChange: (s) => states.push(s),
    onError: (e) => errors.push(e),
    connectImpl: () => ({
      proc,
      getStderr: () => '',
      client: {
        request: () => new Promise((_, reject) => { rejectInit = reject; }),
        notify: () => {},
        onRequest: () => {},
        onNotification: () => {},
        rejectAll: (err) => rejectInit?.(err),
      },
    }),
  });
  const setModelPromise = session.query.setModel('grok-4.6');
  const setEffortPromise = session.query.setEffort('low');
  await flush();
  session.close();
  await assert.rejects(setModelPromise, /session closed/);
  await assert.rejects(setEffortPromise, /session closed/);
  await flush();
  await flush();
  assert.equal(killed, true);
  assert.deepEqual(errors, []);
  assert.equal(states.includes('error'), false);
  assert.equal(states.at(-1), 'closed');
});

test('setModel and setEffort throw session closed if called after close()', async () => {
  const { session } = startFake();
  await flush();
  await flush();
  session.close();
  await assert.rejects(session.query.setModel('grok-4.6'), /session closed/);
  await assert.rejects(session.query.setEffort('low'), /session closed/);
});

test('runPrompt failure marks session closed, kills proc, and does not double-fire on exit', async () => {
  const proc = new EventEmitter();
  let killed = false;
  proc.kill = () => {
    killed = true;
    proc.emit('exit', 1);
  };
  const states = [];
  const errors = [];
  const session = startGrokSession({
    cwd: 'D:\\tmp',
    onMessage: () => {},
    onStateChange: (s) => states.push(s),
    onError: (e) => errors.push(e),
    connectImpl: () => ({
      proc,
      getStderr: () => '',
      client: {
        request: async (method) => {
          if (method === 'session/new') return { sessionId: 's1' };
          if (method === 'session/prompt') throw new Error('session/prompt timed out');
          return {};
        },
        notify: () => {},
        onRequest: () => {},
        onNotification: () => {},
        rejectAll: () => {},
      },
    }),
  });
  await flush();
  await flush();
  session.pushInput('boom');
  await flush();
  await flush();
  assert.equal(killed, true);
  assert.equal(errors.length, 1);
  assert.match(String(errors[0]), /timed out/);
  assert.equal(states.filter((s) => s === 'error').length, 1);
  assert.equal(session.pushInput('after fatal'), null);
});

test('interrupt cancels pending approvals, clears queue, and fires onApprovalResolved + onQueueChange', async () => {
  const hangPrompt = {};
  const queueUpdates = [];
  const resolvedApprovals = [];
  const { session, fake } = startFake({
    onQueueChange: (q) => queueUpdates.push(q),
    onApprovalResolved: (id) => resolvedApprovals.push(id),
  }, { hangPrompt });
  await flush();
  await flush();

  const q1 = session.pushInput('first');
  const q2 = session.pushInput('second');
  await flush();
  await flush();
  assert.deepEqual(queueUpdates.at(-1), [{ id: q2, text: 'second' }]);
  assert.ok(q1);

  const permPromise = fake.permissionHandler.fn({
    toolCall: { toolCallId: 'req-1', toolName: 'read_file' },
    options: [{ optionId: 'allow-once', kind: 'allow_once' }],
  });
  await flush();

  await session.interrupt();
  assert.deepEqual(await permPromise, { outcome: { outcome: 'cancelled' } });
  assert.deepEqual(resolvedApprovals, ['req-1']);
  assert.deepEqual(queueUpdates.at(-1), []);
  hangPrompt.resolve({ stopReason: 'cancelled' });
  await flush();
});

async function waitFor(predicate, limit = 50) {
  for (let i = 0; i < limit; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('condition not met');
}

test('approval handling cancels immediately without onApprovalRequest, deduplicates requestId, and supports toolCall.name', async () => {
  // 1. Missing onApprovalRequest resolves immediately as cancelled
  const noHandler = startFake({ onApprovalRequest: undefined });
  await flush();
  await flush();
  assert.deepEqual(
    await noHandler.fake.permissionHandler.fn({
      toolCall: { toolCallId: 'c1', toolName: 'read_file' },
      options: [{ optionId: 'allow-once', kind: 'allow_once' }],
    }),
    { outcome: { outcome: 'cancelled' } },
  );

  // 2. Duplicate requestId cancels prior pending approval and calls onApprovalResolved
  const resolved = [];
  const { session, approvals, fake } = startFake({
    onApprovalResolved: (id) => resolved.push(id),
  });
  await flush();
  await flush();
  const firstPerm = fake.permissionHandler.fn({
    toolCall: { toolCallId: 'dup-1', name: 'run_terminal_command' },
    options: [{ optionId: 'allow-once', kind: 'allow_once' }],
  });
  await waitFor(() => approvals.length === 1);
  assert.equal(approvals[0].toolName, 'run_terminal_command');
  const secondPerm = fake.permissionHandler.fn({
    toolCall: { toolCallId: 'dup-1', name: 'powershell' },
    options: [{ optionId: 'allow-once', kind: 'allow_once' }],
  });
  await waitFor(() => approvals.length === 2);
  assert.deepEqual(await firstPerm, { outcome: { outcome: 'cancelled' } });
  assert.deepEqual(resolved, ['dup-1']);
  assert.equal(approvals[1].toolName, 'powershell');
  assert.equal(session.resolveApproval('dup-1', { behavior: 'allow' }), true);
  assert.deepEqual(await secondPerm, { outcome: { outcome: 'selected', optionId: 'allow-once' } });
  assert.deepEqual(resolved, ['dup-1', 'dup-1']);
});

test('turn_completed extracts modelUsage and _meta.modelId onto the assistant usage message', async () => {
  const { messages, fake } = startFake();
  await flush();
  await flush();
  fake.notificationHandler.fn('_x.ai/session_notification', {
    sessionUpdate: 'turn_completed',
    usage: {
      inputTokens: 100,
      outputTokens: 10,
      modelUsage: { 'grok-4.6-build': { inputTokens: 100 } },
    },
  });
  const firstBill = messages.at(-1);
  assert.equal(firstBill.message.model, 'grok-4.6-build');

  // Reset billedThisTurn via a prompt result with _meta.modelId
  const { session, messages: m2 } = startFake({}, {
    promptResult: {
      stopReason: 'end_turn',
      _meta: {
        modelId: 'grok-4.6-fast',
        usage: { inputTokens: 50, outputTokens: 5 },
      },
    },
  });
  await flush();
  await flush();
  session.pushInput('hi');
  await flush();
  await flush();
  const billed = m2.find((m) => m.type === 'assistant' && m.message?.usage);
  assert.equal(billed.message.model, 'grok-4.6-fast');
});
