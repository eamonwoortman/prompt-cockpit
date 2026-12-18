import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createAcpClient } from '../src/acp-client.js';
import {
  resolveAntigravityBin,
  resolveAntigravitySpawn,
  spawnAntigravityAgent,
  unwrapWindowsShim,
  isSafeAntigravityArg,
  assertSafeAntigravityArgs,
} from '../src/antigravity-acp.js';
import {
  listAntigravitySessions,
  fetchAntigravitySessionHistory,
} from '../src/antigravity-history.js';
import { parseAntigravityModels } from '../src/antigravity-models.js';
import { agyUsageToPanel } from '../src/antigravity-rate-limits.js';
import {
  cockpitToAgyMode,
  agyToCockpitMode,
  agyUpdateToMessages,
  usageFromAgyResult,
  contextUsageFromAgyUpdate,
  agyPermissionAction,
  pickPermissionOption,
} from '../src/antigravity-messages.js';
import { costForUsage } from '../src/usage.js';
import { getProvider } from '../src/provider-registry.js';

test('antigravity sessions can re-read quota, which auto-continue needs for the reset time', () => {
  const provider = getProvider('antigravity');
  assert.equal(provider.supportsLiveAccountLimits({}), true);
  assert.equal(typeof provider.readAccountLimits, 'function');
});

const NO_INSTALL = {
  pathVar: '',
  home: path.join(tmpdir(), 'agy-no-home'),
  localAppData: path.join(tmpdir(), 'agy-no-local'),
  envBin: undefined,
  existsSyncImpl: () => false,
};

test('resolveAntigravityBin prefers AGY_BIN, then PATH, then LOCALAPPDATA\\agy\\bin', () => {
  assert.equal(resolveAntigravityBin({ ...NO_INSTALL, envBin: 'D:\\custom\\agy.exe' }), 'D:\\custom\\agy.exe');
  assert.equal(resolveAntigravityBin({ ...NO_INSTALL, platform: 'linux' }), 'agy');
  assert.equal(resolveAntigravityBin({ ...NO_INSTALL, platform: 'win32' }), 'agy.exe');

  const localExe = 'C:\\Users\\Test\\AppData\\Local\\agy\\bin\\agy.exe';
  assert.equal(
    resolveAntigravityBin({
      ...NO_INSTALL,
      platform: 'win32',
      localAppData: 'C:\\Users\\Test\\AppData\\Local',
      existsSyncImpl: (p) => p === localExe,
    }),
    localExe,
  );
});

test('unwrapWindowsShim prefers sibling agy.exe over cmd shim', () => {
  const shim = 'C:\\Users\\Test\\AppData\\Local\\agy\\bin\\agy.cmd';
  const exe = 'C:\\Users\\Test\\AppData\\Local\\agy\\bin\\agy.exe';
  assert.deepEqual(
    unwrapWindowsShim(shim, { existsSyncImpl: (p) => p === exe }),
    { command: exe, prefixArgs: [] },
  );
});

test('resolveAntigravitySpawn and spawnAntigravityAgent fall back to shell:true on win32 when .cmd/.bat cannot be unwrapped', () => {
  const shim = 'C:\\Users\\Test\\AppData\\Local\\agy\\bin\\agy.cmd';
  const resolved = resolveAntigravitySpawn(() => shim, {
    platform: 'win32',
    unwrapShim: () => null,
  });
  assert.deepEqual(resolved, { command: shim, prefixArgs: [], shell: true });

  const posixResolved = resolveAntigravitySpawn(() => '/usr/local/bin/agy.cmd', {
    platform: 'linux',
    unwrapShim: () => null,
  });
  assert.deepEqual(posixResolved, { command: '/usr/local/bin/agy.cmd', prefixArgs: [], shell: false });

  let captured;
  const fakeProc = new EventEmitter();
  fakeProc.stdin = Object.assign(new EventEmitter(), { destroyed: false, write: () => {} });
  fakeProc.stdout = null;
  fakeProc.stderr = null;
  spawnAntigravityAgent({
    cwd: 'C:\\proj',
    platform: 'win32',
    resolveBin: () => shim,
    spawnImpl: (cmd, args, opts) => {
      captured = { cmd, args, opts };
      return fakeProc;
    },
  });
  assert.equal(captured.cmd, shim);
  assert.deepEqual(captured.args, ['acp']);
  assert.equal(captured.opts.shell, true);
});

test('isSafeAntigravityArg / assertSafeAntigravityArgs reject cmd metacharacters', () => {
  assert.equal(isSafeAntigravityArg('gemini-4-neon'), true);
  assert.equal(isSafeAntigravityArg('gemini-4-neon&calc'), false);
  assert.doesNotThrow(() => assertSafeAntigravityArgs(['plugin', 'enable', '@scope/pkg']));
  assert.throws(() => assertSafeAntigravityArgs(['models', 'bad|pipe']));
  assert.throws(() => assertSafeAntigravityArgs(['plugin', 'enable', '@-bad']));
});

test('parseAntigravityModels groups effort variants into base models with supportedEfforts', () => {
  const stdout = [
    'gemini-4-neon-high\tGemini 4 Neon (High)',
    'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
    'gemini-4-neon-low\tGemini 4 Neon (Low)',
    'gemini-4-carbon-medium\tGemini 4 Carbon (Medium)',
    'gemini-4-carbon-high\tGemini 4 Carbon (High)',
    'gemini-pro-orchestrator\tOrchestrator (Carbon)',
  ].join('\n');

  const models = parseAntigravityModels(stdout);
  assert.deepEqual(models, [
    {
      value: 'gemini-4-neon',
      displayName: 'Gemini 4 Neon',
      description: '',
      resolvedModel: 'gemini-4-neon',
      supportedEfforts: ['low', 'high', 'xhigh'],
    },
    {
      value: 'gemini-4-carbon',
      displayName: 'Gemini 4 Carbon',
      description: '',
      resolvedModel: 'gemini-4-carbon',
      supportedEfforts: ['medium', 'high'],
    },
    {
      value: 'gemini-pro-orchestrator',
      displayName: 'Orchestrator (Carbon)',
      description: '',
      resolvedModel: 'gemini-pro-orchestrator',
      supportedEfforts: null,
    },
  ]);
});

test('parseAntigravityModels handles base model line preceding effort-suffixed variants', () => {
  const stdout = [
    'gemini-4-neon\tGemini 4 Neon',
    'gemini-4-neon-high\tGemini 4 Neon (High)',
    'gemini-4-neon-low\tGemini 4 Neon (Low)',
  ].join('\n');

  const models = parseAntigravityModels(stdout);
  assert.deepEqual(models, [
    {
      value: 'gemini-4-neon',
      displayName: 'Gemini 4 Neon',
      description: '',
      resolvedModel: 'gemini-4-neon',
      supportedEfforts: ['low', 'high'],
    },
  ]);
});

test('agyUsageToPanel converts remaining_fraction to utilization % and ignores epoch-0 resets', () => {
  const sample = {
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { window: 'weekly', remaining_fraction: 0.89, reset_time: '2026-12-14T16:26:13Z' },
              { window: '5h', remaining_fraction: 0.99, reset_time: '2026-12-08T16:23:19Z' },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              { window: 'weekly', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
              { window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
            ],
          },
        ],
      },
    },
  };
  const panel = agyUsageToPanel(sample);
  assert.ok(Math.abs(panel.five_hour.utilization - 1) < 1e-6);
  assert.equal(panel.five_hour.resets_at, Date.parse('2026-12-08T16:23:19Z'));
  assert.ok(Math.abs(panel.seven_day.utilization - 11) < 1e-6);
  assert.equal(panel.seven_day.resets_at, Date.parse('2026-12-14T16:26:13Z'));
});

test('mode mapping translates acceptEdits <-> accept-edits and maps dontAsk/bypassPermissions to auto', () => {
  assert.equal(cockpitToAgyMode('acceptEdits'), 'accept-edits');
  assert.equal(cockpitToAgyMode('dontAsk'), 'auto');
  assert.equal(cockpitToAgyMode('bypassPermissions'), 'auto');
  assert.equal(agyToCockpitMode('accept-edits'), 'acceptEdits');
  assert.equal(agyPermissionAction('acceptEdits', { kind: 'edit' }), 'allow');
  assert.equal(agyPermissionAction('acceptEdits', { kind: 'execute' }), 'ask');
  assert.equal(agyPermissionAction('plan', { kind: 'edit' }), 'deny');
  assert.equal(agyPermissionAction('auto', { kind: 'execute' }), 'allow');
  assert.equal(pickPermissionOption([{ optionId: 'a', kind: 'allow_once' }, { optionId: 'r', kind: 'reject_once' }], true), 'a');
});

test('agyUpdateToMessages normalizes tool_call, replay tool_call, usageFromAgyResult, and contextUsageFromAgyUpdate', () => {
  const liveCall = agyUpdateToMessages({
    sessionUpdate: 'tool_call',
    toolCallId: 'c1',
    name: 'read_file',
    status: 'in_progress',
    rawInput: { Path: 'a.js' },
  }, 's1', { model: 'gemini-4-neon' });
  assert.equal(liveCall.length, 1);
  assert.equal(liveCall[0].message.content[0].name, 'Read');

  const replayedCall = agyUpdateToMessages({
    sessionUpdate: 'tool_call',
    toolCallId: 'c1',
    name: 'run_command',
    status: 'completed',
    rawInput: { CommandLine: 'echo hi' },
    rawOutput: 'hi\n',
  }, 's1');
  assert.equal(replayedCall.length, 2);
  assert.equal(replayedCall[0].message.content[0].name, 'Bash');
  assert.equal(replayedCall[1].message.content[0].type, 'tool_result');
  assert.equal(replayedCall[1].message.content[0].content, 'hi\n');

  assert.deepEqual(
    usageFromAgyResult({ usage: { inputTokens: 100, outputTokens: 20, cachedReadTokens: 50, cachedWriteTokens: 0, thoughtTokens: 10, totalTokens: 170 } }),
    {
      input_tokens: 100,
      output_tokens: 20,
      cache_read_input_tokens: 50,
      cache_creation_input_tokens: 0,
      reasoning_output_tokens: 10,
      total_tokens: 170,
    },
  );

  assert.deepEqual(contextUsageFromAgyUpdate({ used: 50000, size: 1000000 }), {
    totalTokens: 50000,
    maxTokens: 1000000,
    percentage: 5,
    isAutoCompactEnabled: false,
    autoCompactThreshold: null,
  });
});

test('usageFromAgyResult returns null when input/output missing or non-finite and sanitizes cache fields', () => {
  assert.equal(usageFromAgyResult(null), null);
  assert.equal(usageFromAgyResult({ usage: {} }), null);
  assert.equal(usageFromAgyResult({ usage: { cachedReadTokens: 10 } }), null);
  assert.equal(usageFromAgyResult({ usage: { inputTokens: 'bad', outputTokens: 20 } }), null);
  assert.equal(usageFromAgyResult({ usage: { inputTokens: 10, outputTokens: Number.POSITIVE_INFINITY } }), null);

  assert.deepEqual(
    usageFromAgyResult({
      usage: {
        inputTokens: 100,
        cachedReadTokens: 'oops',
        cachedWriteTokens: undefined,
        thoughtTokens: Number.NaN,
        totalTokens: 'bad',
      },
    }),
    {
      input_tokens: 100,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      reasoning_output_tokens: 0,
      total_tokens: 100,
    },
  );
});

function mockHistoryConnection(handlers = {}) {
  const proc = new EventEmitter();
  let lineHandler = null;
  const client = createAcpClient({
    writeLine: (line) => {
      const msg = JSON.parse(line);
      if (msg.method && msg.id != null) {
        Promise.resolve().then(async () => {
          const fn = handlers[msg.method];
          if (!fn) return;
          try {
            const result = await fn(msg.params, { emitNotification });
            lineHandler(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
          } catch (err) {
            lineHandler(JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              error: { code: -32000, message: err.message || String(err) },
            }));
          }
        });
      }
    },
    subscribeLine: (h) => { lineHandler = h; },
  });
  function emitNotification(method, params) {
    lineHandler(JSON.stringify({ jsonrpc: '2.0', method, params }));
  }
  return { proc, client };
}

test('listAntigravitySessions returns mtimeMs + provider and fails fast on proc error/exit', async () => {
  const sessions = await listAntigravitySessions({
    connectImpl: () => mockHistoryConnection({
      initialize: () => ({ protocolVersion: 1 }),
      'session/list': () => ({
        sessions: [
          { sessionId: 's-old', cwd: '/repo/a', title: 'Old', updatedAt: '2026-01-01T00:00:00Z' },
          { sessionId: 's-new', cwd: '/repo/b', title: 'New', updatedAt: '2026-02-01T00:00:00Z' },
        ],
      }),
    }),
    killImpl: () => {},
  });

  assert.deepEqual(sessions, [
    {
      sessionId: 's-new',
      cwd: '/repo/b',
      label: 'New',
      mtimeMs: Date.parse('2026-02-01T00:00:00Z'),
      provider: 'antigravity',
    },
    {
      sessionId: 's-old',
      cwd: '/repo/a',
      label: 'Old',
      mtimeMs: Date.parse('2026-01-01T00:00:00Z'),
      provider: 'antigravity',
    },
  ]);

  const startedAt = Date.now();
  const crashed = await listAntigravitySessions({
    timeoutMs: 5000,
    connectImpl: () => {
      const conn = mockHistoryConnection();
      setImmediate(() => conn.proc.emit('error', new Error('ENOENT')));
      return conn;
    },
    killImpl: () => {},
  });
  assert.deepEqual(crashed, []);
  assert.ok(Date.now() - startedAt < 500);
});

test('fetchAntigravitySessionHistory coalesces assistant chunks and propagates fetch/process errors', async () => {
  const messages = await fetchAntigravitySessionHistory('s1', '/repo', {
    connectImpl: () => mockHistoryConnection({
      initialize: () => ({ protocolVersion: 1 }),
      'session/load': (_params, { emitNotification }) => {
        emitNotification('session/update', {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'Plan: ' },
        });
        emitNotification('session/update', {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'step 1' },
        });
        emitNotification('session/update', {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Hello ' },
        });
        emitNotification('session/update', {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'world' },
        });
        return { sessionId: 's1', models: { currentModelId: 'gemini-4-neon' } };
      },
      'session/close': () => ({}),
    }),
    killImpl: () => {},
  });

  assert.equal(messages.length, 2);
  assert.deepEqual(messages[0].message.content, [{ type: 'thinking', thinking: 'Plan: step 1' }]);
  assert.deepEqual(messages[1].message.content, [{ type: 'text', text: 'Hello world' }]);

  await assert.rejects(
    () => fetchAntigravitySessionHistory('missing', '/repo', {
      connectImpl: () => mockHistoryConnection({
        initialize: () => ({ protocolVersion: 1 }),
        'session/load': () => { throw new Error('session not found'); },
      }),
      killImpl: () => {},
    }),
    /session not found/,
  );

  const startedAt = Date.now();
  await assert.rejects(
    () => fetchAntigravitySessionHistory('s1', '/repo', {
      timeoutMs: 5000,
      connectImpl: () => {
        const conn = mockHistoryConnection();
        setImmediate(() => conn.proc.emit('exit', 1));
        return conn;
      },
      killImpl: () => {},
    }),
    /exited 1/,
  );
  assert.ok(Date.now() - startedAt < 500);
});

test('costForUsage prices Antigravity Gemini 4 and Claude effort-suffixed models', () => {
  const neon = costForUsage('gemini-4-neon', {
    input_tokens: 1_000_000,
    output_tokens: 100_000,
    cache_read_input_tokens: 1_000_000,
  });
  assert.ok(Math.abs(neon.cost - (3 + 1.5 + 0.15)) < 1e-9);

  const hydrogen = costForUsage('gemini-4-hydrogen-low', {
    input_tokens: 1_000_000,
    output_tokens: 1_000_000,
    cache_read_input_tokens: 0,
  });
  assert.ok(Math.abs(hydrogen.cost - (1.5 + 7.5)) < 1e-9);

  const opus = costForUsage('claude-opus-5-5-medium', {
    input_tokens: 1_000_000,
    output_tokens: 100_000,
    cache_read_input_tokens: 1_000_000,
  });
  assert.ok(Math.abs(opus.cost - (4 + 2 + 0.2)) < 1e-9);
});
