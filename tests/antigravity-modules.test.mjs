import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  normalizeAgyCwd,
  listAntigravitySessions,
  fetchAntigravitySessionHistory,
  listAllAntigravityTranscripts,
  scanAntigravityUsageFile,
} from '../src/antigravity-history.js';
import {
  parseAgyMcpList,
  pluginsFromAgyJson,
  parseAgyPluginListText,
  pluginNameFromKey,
  createAntigravityExtensions,
} from '../src/antigravity-extensions.js';
import {
  parseJsonOutput,
  runAntigravityCommand,
} from '../src/antigravity-cli.js';
import { createAntigravityTerminalOutput } from '../src/antigravity-terminal-output.js';
import {
  antigravityAccountUsageKey,
  agyUsageToPanel,
  readAntigravityAccountLimits,
  fetchAntigravityRateLimits,
} from '../src/antigravity-rate-limits.js';
import { accountUsageCache } from '../src/account-usage-cache.js';

function createMockAcpConnection({ onRequest } = {}) {
  const proc = new EventEmitter();
  const requests = [];
  const rejectedErrors = [];
  let notificationHandler = null;

  const client = {
    async request(method, params, opts) {
      requests.push({ method, params, opts });
      if (onRequest) return onRequest(method, params, { emitNotification, proc, client });
      return {};
    },
    onNotification(fn) {
      notificationHandler = fn;
    },
    rejectAll(err) {
      rejectedErrors.push(err);
    },
  };

  function emitNotification(method, params) {
    notificationHandler?.(method, params);
  }

  return { proc, client, requests, rejectedErrors, emitNotification };
}

test('normalizeAgyCwd normalizes Windows-style slash drive paths and leaves others untouched', () => {
  assert.equal(normalizeAgyCwd('/D:/Dev/AI/prompt-cockpit', 'win32'), 'D:\\Dev\\AI\\prompt-cockpit');
  assert.equal(normalizeAgyCwd('/D:/Dev/AI/prompt-cockpit', 'linux'), '/D:/Dev/AI/prompt-cockpit');
  assert.equal(normalizeAgyCwd('/Users/alice/proj', 'win32'), '/Users/alice/proj');
  assert.equal(normalizeAgyCwd('', 'win32'), '');
  assert.equal(normalizeAgyCwd(null, 'win32'), '');
});

test('listAntigravitySessions initializes ACP, maps/sorts sessions, and cleans up process', async () => {
  const killed = [];
  const conn = createMockAcpConnection({
    onRequest: async (method) => {
      if (method === 'initialize') return { protocolVersion: 1 };
      if (method === 'session/list') {
        return {
          sessions: [
            { sessionId: 's-old', cwd: '/repo/old', title: '  Old Session  ', updatedAt: '2026-01-01T10:00:00.000Z' },
            { sessionId: 's-new', cwd: '/repo/new', title: '', updatedAt: '2026-01-02T10:00:00.000Z' },
            { sessionId: '', cwd: '/ignored' },
            null,
          ],
        };
      }
      return {};
    },
  });

  const sessions = await listAntigravitySessions({
    connectImpl: () => conn,
    killImpl: (proc) => killed.push(proc),
    cwd: '/tmp/agy-cwd',
  });

  assert.equal(conn.requests[0].method, 'initialize');
  assert.equal(conn.requests[1].method, 'session/list');
  assert.deepEqual(sessions, [
    {
      sessionId: 's-new',
      cwd: '/repo/new',
      label: 's-new',
      mtimeMs: Date.parse('2026-01-02T10:00:00.000Z'),
      provider: 'antigravity',
    },
    {
      sessionId: 's-old',
      cwd: '/repo/old',
      label: 'Old Session',
      mtimeMs: Date.parse('2026-01-01T10:00:00.000Z'),
      provider: 'antigravity',
    },
  ]);
  assert.deepEqual(killed, [conn.proc]);
  assert.equal(conn.rejectedErrors.length, 1);

  // Failure in initialize/session/list degrades cleanly to [] and still kills proc.
  const failKilled = [];
  const failingConn = createMockAcpConnection({
    onRequest: async (method) => {
      if (method === 'initialize') throw new Error('boom');
      return {};
    },
  });
  const empty = await listAntigravitySessions({
    connectImpl: () => failingConn,
    killImpl: (proc) => failKilled.push(proc),
  });
  assert.deepEqual(empty, []);
  assert.deepEqual(failKilled, [failingConn.proc]);
});

test('fetchAntigravitySessionHistory short-circuits empty id and replays/coalesces updates', async () => {
  let connectCalled = false;
  assert.deepEqual(
    await fetchAntigravitySessionHistory('', '/repo', { connectImpl: () => { connectCalled = true; } }),
    [],
  );
  assert.equal(connectCalled, false);

  const killed = [];
  const conn = createMockAcpConnection({
    onRequest: async (method, params, { emitNotification }) => {
      if (method === 'initialize') return { protocolVersion: 1 };
      if (method === 'session/load') {
        assert.equal(params.sessionId, 'agy-123');
        emitNotification('other/event', {});
        emitNotification('session/update', {
          update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Hi there' } },
        });
        emitNotification('session/update', {
          update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking...' } },
        });
        emitNotification('session/update', {
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello ' } },
        });
        emitNotification('session/update', {
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'world!' } },
        });
        return { models: { currentModelId: 'gemini-4-hydrogen' } };
      }
      if (method === 'session/close') throw new Error('ignore close failure');
      return {};
    },
  });

  const history = await fetchAntigravitySessionHistory('agy-123', '/repo', {
    connectImpl: () => conn,
    killImpl: (proc) => killed.push(proc),
  });

  assert.equal(history.length, 3);
  assert.equal(history[0].type, 'user');
  assert.equal(history[0].message.content, 'Hi there');
  assert.equal(history[1].type, 'assistant');
  assert.equal(history[1].message.model, 'gemini-4-hydrogen');
  assert.deepEqual(history[1].message.content, [
    { type: 'thinking', thinking: 'Thinking...' },
  ]);
  assert.equal(history[2].type, 'assistant');
  assert.equal(history[2].message.model, 'gemini-4-hydrogen');
  assert.deepEqual(history[2].message.content, [
    { type: 'text', text: 'Hello world!' },
  ]);
  assert.deepEqual(killed, [conn.proc]);
});

test('listAllAntigravityTranscripts and scanAntigravityUsageFile discover and parse brain transcripts', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'cockpit-agy-history-'));
  try {
    const convA = path.join(root, 'brain', 'conv-a', '.system_generated', 'logs');
    const convEmpty = path.join(root, 'brain', 'conv-empty');
    await mkdir(convA, { recursive: true });
    await mkdir(convEmpty, { recursive: true });
    await writeFile(path.join(root, 'brain', 'stray-file.txt'), 'not a dir');

    const transcriptPath = path.join(convA, 'transcript.jsonl');
    await writeFile(transcriptPath, [
      '{broken json',
      JSON.stringify({ created_at: '2026-08-01T10:00:00.000Z', message: 'no usage' }),
      JSON.stringify({
        created_at: '2026-08-01T10:01:00.000Z',
        model: 'gemini-4',
        input_tokens: 150,
        output_tokens: 45,
        cache_read_tokens: 20,
      }),
      JSON.stringify({
        created_at: '2026-08-01T10:05:00.000Z',
        input_tokens: 10,
      }),
    ].join('\n'));

    const files = await listAllAntigravityTranscripts(root);
    assert.equal(files.length, 1);
    assert.equal(files[0].filePath, transcriptPath);
    assert.ok(files[0].mtimeMs > 0);

    const parsed = await scanAntigravityUsageFile(transcriptPath);
    assert.equal(parsed.firstTs, Date.parse('2026-08-01T10:00:00.000Z'));
    assert.equal(parsed.lastTs, Date.parse('2026-08-01T10:05:00.000Z'));
    assert.deepEqual(parsed.rows, [
      {
        ts: Date.parse('2026-08-01T10:01:00.000Z'),
        model: 'gemini-4',
        usage: { input_tokens: 150, output_tokens: 45, cache_read_input_tokens: 20 },
      },
      {
        ts: Date.parse('2026-08-01T10:05:00.000Z'),
        model: null,
        usage: { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 0 },
      },
    ]);

    assert.deepEqual(await listAllAntigravityTranscripts(path.join(root, 'missing')), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('antigravity-extensions parsers handle MCP lists, JSON plugins, and text plugins', () => {
  assert.deepEqual(
    parseAgyMcpList('Configured MCP servers:\nNo MCP servers configured\n- github (enabled)\n* local-fs (disabled)\n'),
    [
      { name: 'github', status: 'pending', statusLabel: 'configured', source: 'agy', canReconnect: false, error: null },
      { name: 'local-fs', status: 'disabled', statusLabel: 'disabled', source: 'agy', canReconnect: false, error: null },
    ],
  );

  assert.deepEqual(
    pluginsFromAgyJson({
      plugins: [
        { name: 'alpha', version: '1.0.0', scope: 'user', enabled: true },
        { name: 'beta', enabled: false },
        { name: '' },
      ],
    }),
    [
      { name: 'alpha', version: '1.0.0', source: 'user', enabled: true, restartRequired: true },
      { name: 'beta', version: null, source: 'agy', enabled: false, restartRequired: true },
    ],
  );

  assert.deepEqual(
    parseAgyPluginListText('Installed plugins:\n  - alpha (enabled, 1.2.3)\n  - beta (disabled)\n'),
    [
      { name: 'alpha', version: '1.2.3', source: 'agy', enabled: true, restartRequired: true },
      { name: 'beta', version: null, source: 'agy', enabled: false, restartRequired: true },
    ],
  );
});

test('createAntigravityExtensions toggles MCP/plugins, falls back to text, and rejects unsafe args', async () => {
  const calls = [];
  let pluginJsonFails = false;
  const ext = createAntigravityExtensions({
    cwd: '/repo',
    runAgy: async (args) => {
      calls.push(args);
      if (args[0] === 'mcp' && args[1] === 'list') return '- github (enabled)\n';
      if (args[0] === 'plugin' && args[1] === 'list' && args[2] === '--json') {
        if (pluginJsonFails) throw new Error('no --json');
        return 'log line\n[{"name":"lint","version":"2.0","enabled":true}]';
      }
      if (args[0] === 'plugin' && args[1] === 'list') return '  - lint (disabled, 2.0)\n';
      return '';
    },
  });

  ext.setAvailableCommands([{ name: '/help', description: 'Show help' }, { name: '' }, null]);
  assert.deepEqual(await ext.supportedCommands(), [{ name: '/help', description: 'Show help' }]);

  const toggledMcp = await ext.toggleMcpServer('github', false);
  assert.equal(toggledMcp.restartRequired, true);
  assert.equal(toggledMcp.mcpServers[0].name, 'github');
  assert.deepEqual(calls.slice(0, 2), [['mcp', 'disable', 'github'], ['mcp', 'list']]);

  const toggledPlugin = await ext.setPluginEnabled('lint@agy', true);
  assert.equal(toggledPlugin.restartRequired, true);
  assert.equal(toggledPlugin.plugins[0].name, 'lint');
  assert.deepEqual(calls.slice(2, 4), [['plugin', 'enable', 'lint'], ['plugin', 'list', '--json']]);

  pluginJsonFails = true;
  const reloaded = await ext.reloadPlugins();
  assert.deepEqual(reloaded.commands, [{ name: '/help', description: 'Show help' }]);
  assert.deepEqual(reloaded.agents, []);
  assert.equal(reloaded.plugins[0].enabled, false);
  assert.equal(reloaded.mcpServers[0].name, 'github');
  assert.equal(reloaded.error_count, 0);
  assert.equal(reloaded.restartRequired, true);

  const countBeforeBad = calls.length;
  await assert.rejects(() => ext.toggleMcpServer('--bad', true), /invalid MCP server name/);
  await assert.rejects(() => ext.toggleMcpServer('a b', false), /invalid MCP server name/);
  await assert.rejects(() => ext.setPluginEnabled('', true), /invalid plugin name/);
  await assert.rejects(() => ext.setPluginEnabled('-flag@agy', false), /invalid plugin name/);
  await assert.rejects(() => ext.setPluginEnabled('bad;cmd@agy', true), /invalid plugin name/);
  await assert.rejects(() => ext.setPluginEnabled('@agy', true), /invalid plugin name/);
  await assert.rejects(() => ext.setPluginEnabled('@scope/', true), /invalid plugin name/);
  await assert.rejects(() => ext.setPluginEnabled('@-scope/pkg@agy', true), /invalid plugin name/);
  assert.equal(calls.length, countBeforeBad, 'invalid args must fail before invoking runAgy');
});

test('parseJsonOutput handles [INFO]/[warn] prefixes, trailing logs, and invalid payloads', () => {
  assert.deepEqual(parseJsonOutput('{"ok":true}'), { ok: true });
  assert.deepEqual(
    parseJsonOutput('[INFO] starting\n[warn] deprecated flag\n[{"name":"lint"}]'),
    [{ name: 'lint' }],
  );
  assert.deepEqual(
    parseJsonOutput('[2026-12-18] [1] config {ignored}\n{"plugins":[{"name":"@scope/pkg"}]}'),
    { plugins: [{ name: '@scope/pkg' }] },
  );
  assert.deepEqual(
    parseJsonOutput('[INFO] boot\n{"msg":"[not closed"}\n[INFO] done'),
    { msg: '[not closed' },
  );

  assert.throws(() => parseJsonOutput('   '), /no output/);
  assert.throws(() => parseJsonOutput('[INFO] nothing here'), /no JSON/);
  assert.throws(() => parseJsonOutput('[123] starting\n[warn] failed'), /no JSON/);
});

test('runAntigravityCommand enforces maxBuffer on stdout and stderr and supports scoped args', async () => {
  function spawnWith({ stdoutChunks = [], stderrChunks = [], code = 0 }) {
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.killed = false;
    proc.kill = () => { proc.killed = true; };
    queueMicrotask(() => {
      for (const c of stdoutChunks) proc.stdout.emit('data', c);
      for (const c of stderrChunks) proc.stderr.emit('data', c);
      proc.emit('close', code);
    });
    return proc;
  }

  let capturedArgs = null;
  const okOut = await runAntigravityCommand(['plugin', 'enable', '@scope/pkg'], {
    resolveBin: () => 'agy',
    spawnImpl: (_cmd, args) => {
      capturedArgs = args;
      return spawnWith({ stdoutChunks: ['ok'] });
    },
  });
  assert.deepEqual(capturedArgs, ['plugin', 'enable', '@scope/pkg']);
  assert.equal(okOut, 'ok');

  let killedStdout = false;
  await assert.rejects(
    runAntigravityCommand(['plugin', 'list', '--json'], {
      maxBuffer: 16,
      resolveBin: () => 'agy',
      spawnImpl: () => {
        const proc = spawnWith({ stdoutChunks: ['1234567890', '1234567890'] });
        const origKill = proc.kill;
        proc.kill = () => { killedStdout = true; origKill(); };
        return proc;
      },
    }),
    /stdout exceeded maxBuffer/,
  );
  assert.equal(killedStdout, true);

  let killedStderr = false;
  await assert.rejects(
    runAntigravityCommand(['mcp', 'list'], {
      maxBuffer: 16,
      resolveBin: () => 'agy',
      spawnImpl: () => {
        const proc = spawnWith({ stderrChunks: [Buffer.alloc(20, 'e')], code: 1 });
        const origKill = proc.kill;
        proc.kill = () => { killedStderr = true; origKill(); };
        return proc;
      },
    }),
    /stderr exceeded maxBuffer/,
  );
  assert.equal(killedStderr, true);
});

test('pluginNameFromKey and setPluginEnabled preserve @scope/name packages', async () => {
  assert.equal(pluginNameFromKey('lint@agy'), 'lint');
  assert.equal(pluginNameFromKey('lint'), 'lint');
  assert.equal(pluginNameFromKey('@scope/pkg@agy'), '@scope/pkg');
  assert.equal(pluginNameFromKey('@scope/pkg'), '@scope/pkg');
  assert.equal(pluginNameFromKey('  @scope/pkg@user  '), '@scope/pkg');

  const calls = [];
  const ext = createAntigravityExtensions({
    runAgy: async (args) => {
      calls.push(args);
      if (args[0] === 'plugin' && args[1] === 'list') {
        return JSON.stringify([{ name: '@scope/pkg', scope: 'agy', enabled: true }]);
      }
      return '';
    },
  });

  const res = await ext.setPluginEnabled('@scope/pkg@agy', true);
  assert.deepEqual(calls[0], ['plugin', 'enable', '@scope/pkg']);
  assert.equal(res.plugins[0].name, '@scope/pkg');
});

test('parseAgyMcpList ignores status, log, and header lines', () => {
  const noisy = [
    '[INFO] Loading MCP config...',
    '[warn] Deprecated server option',
    'Configured MCP servers:',
    'No MCP servers configured',
    'Available servers (2):',
    'MCP Servers (2)',
    'Total (2)',
    'Warning: failed to reach registry',
    'Error: timeout reading cache',
    '---',
    '- No MCP servers found',
    '- Warning: restart required',
    '  - github (enabled)',
    '  * local-fs (disabled)',
    '  - @scope/mcp-srv (enabled, stdio)',
    '  - bare-server',
    'remote-http (connected)',
  ].join('\n');

  assert.deepEqual(parseAgyMcpList(noisy), [
    { name: 'github', status: 'pending', statusLabel: 'configured', source: 'agy', canReconnect: false, error: null },
    { name: 'local-fs', status: 'disabled', statusLabel: 'disabled', source: 'agy', canReconnect: false, error: null },
    { name: '@scope/mcp-srv', status: 'pending', statusLabel: 'configured', source: 'agy', canReconnect: false, error: null },
    { name: 'bare-server', status: 'pending', statusLabel: 'configured', source: 'agy', canReconnect: false, error: null },
    { name: 'remote-http', status: 'pending', statusLabel: 'configured', source: 'agy', canReconnect: false, error: null },
  ]);
});

test('antigravity-extensions surfaces CLI errors and counts partial reload errors', async () => {
  const mcpFailExt = createAntigravityExtensions({
    runAgy: async (args) => {
      if (args[0] === 'mcp' && args[1] === 'list') throw new Error('agy mcp failed');
      if (args[0] === 'plugin' && args[1] === 'list' && args[2] === '--json') {
        return JSON.stringify({
          plugins: [{ name: 'lint', enabled: true }],
          errors: ['broken-plugin'],
        });
      }
      return '';
    },
  });

  await assert.rejects(() => mcpFailExt.mcpServerStatus(), /agy mcp failed/);

  const partial = await mcpFailExt.reloadPlugins();
  assert.deepEqual(partial.agents, []);
  assert.deepEqual(partial.mcpServers, []);
  assert.equal(partial.plugins.length, 1);
  assert.equal(partial.error_count, 2);
  assert.equal(partial.restartRequired, true);

  const allFailExt = createAntigravityExtensions({
    runAgy: async () => {
      throw new Error('agy crashed');
    },
  });
  await assert.rejects(() => allFailExt.listPlugins(), /agy crashed/);
  await assert.rejects(() => allFailExt.reloadPlugins(), /agy crashed/);
});

test('createAntigravityTerminalOutput streams byte-offset deltas, UTF-8 splits, and completes turns', () => {
  const emitted = [];
  const terminal = createAntigravityTerminalOutput((method, params) => emitted.push({ method, params }));

  // Non-shell tool call or missing command label is ignored.
  terminal.update({ sessionUpdate: 'tool_call', toolCallId: 'r1', kind: 'read', rawInput: { path: 'a.js' } }, 1);
  terminal.update({ sessionUpdate: 'tool_call', toolCallId: 'e1', kind: 'execute', rawInput: {} }, 1);
  assert.equal(emitted.length, 0);

  terminal.update({
    sessionUpdate: 'tool_call',
    toolCallId: 'sh-1',
    name: 'run_command',
    rawInput: { command: 'echo €' },
    status: 'in_progress',
  }, 1);
  // Emit valid text snapshots via rawOutput.output and content array.
  terminal.update({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'sh-1',
    status: 'in_progress',
    rawOutput: { output: 'line1\n' },
  }, 1);
  terminal.update({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'sh-1',
    status: 'in_progress',
    rawOutput: { output: 'line1\n' }, // duplicate snapshot emits no delta
  }, 1);
  terminal.update({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'sh-1',
    status: 'completed',
    content: [{ type: 'content', content: { text: 'line1\nline2 €\n' } }],
    rawOutput: { exit_code: 0 },
  }, 1);

  // Updates after completion are ignored for the same toolCallId.
  terminal.update({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'sh-1',
    status: 'completed',
    rawOutput: 'ignored',
  }, 1);

  assert.deepEqual(emitted, [
    { method: 'item/started', params: { turnId: 1, item: { id: 'sh-1', type: 'commandExecution', command: 'echo €' } } },
    { method: 'item/commandExecution/outputDelta', params: { itemId: 'sh-1', turnId: 1, delta: 'line1\n' } },
    { method: 'item/commandExecution/outputDelta', params: { itemId: 'sh-1', turnId: 1, delta: 'line2 €\n' } },
    { method: 'item/completed', params: { turnId: 1, item: { id: 'sh-1', type: 'commandExecution', command: 'echo €', status: 'completed', exitCode: 0 } } },
  ]);

  // finishTurn flushes any active command for that turnId.
  emitted.length = 0;
  terminal.update({
    sessionUpdate: 'tool_call',
    toolCallId: 'sh-2',
    kind: 'execute',
    rawInput: { command: 'sleep 1' },
    status: 'in_progress',
    rawOutput: 'running...',
  }, 2);
  terminal.finishTurn(2, 'interrupted');
  assert.deepEqual(emitted.map((e) => e.method), ['item/started', 'item/commandExecution/outputDelta', 'item/completed']);
  assert.equal(emitted[2].params.item.status, 'interrupted');
});

test('antigravity-rate-limits maps agy usage JSON, clamps fractions, and caches fetches', async () => {
  assert.equal(agyUsageToPanel(null), null);
  assert.equal(agyUsageToPanel({ command: { data: { groups: [] } } }), null);
  assert.equal(agyUsageToPanel({ command: { data: { groups: [{ buckets: [{ window: 'other', remaining_fraction: 0.5 }] }] } } }), null);

  const panel = agyUsageToPanel({
    command: {
      data: {
        groups: [
          {
            buckets: [
              { window: '5h', remaining_fraction: 0.8, reset_time: '1970-01-01T00:00:00Z' },
              { window: '5h', remaining_fraction: 0.25, reset_time: '2026-08-20T15:00:00Z' },
              { window: 'weekly', remaining_fraction: -0.2, reset_time: '2026-08-27T00:00:00Z' },
            ],
          },
        ],
      },
    },
  });

  assert.deepEqual(panel, {
    five_hour: { utilization: 75, resets_at: Date.parse('2026-08-20T15:00:00Z') },
    seven_day: { utilization: 100, resets_at: Date.parse('2026-08-27T00:00:00Z') },
  });

  // Reset untouched epoch timestamp (0) becomes null.
  const untouched = agyUsageToPanel({
    command: {
      data: {
        groups: [{ buckets: [{ window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' }] }],
      },
    },
  });
  assert.deepEqual(untouched, { five_hour: { utilization: 0, resets_at: null } });

  const prevAgyDir = process.env.AGY_APP_DATA_DIR;
  process.env.AGY_APP_DATA_DIR = path.join(tmpdir(), `agy-limits-${Date.now()}`);
  accountUsageCache.clear();
  try {
    assert.ok(antigravityAccountUsageKey().startsWith('antigravity:'));

    const calls = [];
    const direct = await readAntigravityAccountLimits({
      runCommand: async (args, opts) => {
        calls.push({ args, opts });
        return 'warning banner\n' + JSON.stringify({
          command: {
            data: {
              groups: [{ buckets: [{ window: '5h', remaining_fraction: 0.4, reset_time: '2026-09-01T12:00:00Z' }] }],
            },
          },
        });
      },
    });
    assert.deepEqual(calls, [{ args: ['usage', '--json'], opts: { timeoutMs: 20_000 } }]);
    assert.deepEqual(direct, {
      five_hour: { utilization: 60, resets_at: Date.parse('2026-09-01T12:00:00Z') },
    });

    let fetchCount = 0;
    const fetched = await fetchAntigravityRateLimits({
      refresh: true,
      runCommand: async () => {
        fetchCount += 1;
        return JSON.stringify({
          command: {
            data: {
              groups: [{ buckets: [{ window: 'weekly', remaining_fraction: 0.5, reset_time: '2026-09-07T00:00:00Z' }] }],
            },
          },
        });
      },
    });
    assert.equal(fetchCount, 1);
    assert.deepEqual(fetched.rateLimits, {
      seven_day: { utilization: 50, resets_at: Date.parse('2026-09-07T00:00:00Z') },
    });
    assert.equal(typeof fetched.fetchedAtMs, 'number');
  } finally {
    accountUsageCache.clear();
    if (prevAgyDir === undefined) delete process.env.AGY_APP_DATA_DIR;
    else process.env.AGY_APP_DATA_DIR = prevAgyDir;
  }
});
