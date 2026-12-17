import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { tmpdir } from 'node:os';
import {
  resolveAntigravityBin,
  unwrapWindowsShim,
  isSafeAntigravityArg,
  assertSafeAntigravityArgs,
} from '../src/antigravity-acp.js';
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

test('isSafeAntigravityArg / assertSafeAntigravityArgs reject cmd metacharacters', () => {
  assert.equal(isSafeAntigravityArg('gemini-4-neon'), true);
  assert.equal(isSafeAntigravityArg('gemini-4-neon&calc'), false);
  assert.throws(() => assertSafeAntigravityArgs(['models', 'bad|pipe']));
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
