// Unit tests for the registry against a stubbed startSession, so no real
// CLI process gets spawned - fast, free, deterministic. session.js itself
// is covered by the manual integration script (see tests/README.md).
// Cross-session delegation/handshake tests live in tests/delegation.test.mjs
// now (mirrors the src/delegation.js split) - fakeWs/fakeStartSession are
// shared with that file via test-helpers.mjs rather than duplicated.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import * as registry from '../src/session-registry.js';
import { codexNotificationToMessages } from '../src/codex-messages.js';
import { fakeWs, fakeStartSession, pendingTurnCount, frontDelegationTag } from './test-helpers.mjs';
import { useTestSubscriptionSettings } from './helpers/subscription-settings.mjs';
import { getProvider } from '../src/provider-registry.js';

useTestSubscriptionSettings([{ id: 'gmail', label: 'Gmail', configDir: '~/.claudegmail' }]);

test('createSession issues a token that checkToken accepts, and only that token', () => {
  registry._reset();
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl: fakeStartSession() });
  assert.equal(registry.checkToken(row.id, row.token), true);
  assert.equal(registry.checkToken(row.id, 'wrong-token'), false);
  assert.equal(registry.checkToken('unknown-id', row.token), false);
});

test('resetSession creates a fresh row with the old live model, effort, thinking, and mode', () => {
  registry._reset();
  const oldImpl = fakeStartSession();
  const old = registry.createSession({
    cwd: '/tmp',
    provider: 'claude',
    subscription: 'gmail',
    model: 'claude-sonnet-5',
    effort: 'xhigh',
    permissionMode: 'plan',
    maxThinkingTokens: 10000,
    thinkingDisplay: 'summarized',
    autoContinue: true,
    startSessionImpl: oldImpl,
  });
  const replacementImpl = fakeStartSession();
  const replacement = registry.resetSession(old.id, { startSessionImpl: replacementImpl });

  assert.notEqual(replacement.id, old.id);
  assert.equal(replacement.model, 'claude-sonnet-5');
  assert.equal(replacement.effort, 'xhigh');
  assert.equal(replacement.maxThinkingTokens, 10000);
  assert.equal(replacement.thinkingDisplay, 'summarized');
  assert.equal(replacement.autoContinue, true);
  assert.equal(replacement.mode, 'plan');
  assert.equal(replacement.subscription, 'gmail');
  assert.equal(replacementImpl.lastOpts.subscription, 'gmail');
  assert.equal(registry.toSummary(replacement).subscriptionLabel, 'Gmail');
  assert.equal(replacementImpl.lastOpts.model, 'claude-sonnet-5');
  assert.equal(replacementImpl.lastOpts.effort, 'xhigh');
  assert.equal(replacementImpl.lastOpts.maxThinkingTokens, 10000);
});

test('attachClient sends hello then replays buffered messages', () => {
  registry._reset();
  const startSessionImpl = fakeStartSession();
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl });
  startSessionImpl.emitMessage({ type: 'system', subtype: 'init', session_id: 'abc' });

  const ws = fakeWs();
  registry.attachClient(row.id, ws);

  assert.equal(ws.sent[0].type, 'cockpit:hello');
  assert.equal(ws.sent[1].type, 'sdk:message');
  assert.equal(ws.sent[1].message.subtype, 'init');
});

test('notifyClients sends to attached clients and refuses non-cockpit frames', () => {
  registry._reset();
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl: fakeStartSession() });
  const ws = fakeWs();
  const detached = fakeWs();
  registry.attachClient(row.id, ws);
  registry.attachClient(row.id, detached);
  registry.detachClient(row.id, detached);
  ws.sent.length = 0;
  detached.sent.length = 0;
  registry.notifyClients(row.id, { type: 'cockpit:capabilities', live: true });
  assert.deepEqual(ws.sent, [{ type: 'cockpit:capabilities', live: true }]);
  assert.deepEqual(detached.sent, []);
  registry.notifyClients('unknown-id', { type: 'cockpit:capabilities', live: true });
  assert.throws(() => registry.notifyClients(row.id, { type: 'sdk:message', message: {} }), /cockpit:/);
  assert.throws(() => registry.notifyClients(row.id, {}), /cockpit:/);
  assert.throws(() => registry.notifyClients('unknown-id', { type: 'state' }), /cockpit:/);
  assert.equal(ws.sent.length, 1);
});

test('providerSessionId tracks message.session_id; toSummary derives the legacy claudeSessionId alias from it for a Claude row', () => {
  registry._reset();
  const startSessionImpl = fakeStartSession();
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl });
  startSessionImpl.emitMessage({ type: 'system', subtype: 'init', session_id: 'sess-1' });
  assert.equal(registry.get(row.id).providerSessionId, 'sess-1');
  assert.equal(registry.toSummary(row).providerSessionId, 'sess-1');
  assert.equal(registry.toSummary(row).claudeSessionId, 'sess-1');
});

test('toSummary derives claudeSessionId as null for a non-Claude row - it never held that provider\'s own id', () => {
  registry._reset();
  const startSessionImpl = fakeStartSession();
  const row = registry.createSession({ cwd: '/tmp', provider: 'grok', startSessionImpl });
  startSessionImpl.emitMessage({ type: 'system', subtype: 'init', session_id: 'grok-sess-1' });
  assert.equal(registry.toSummary(row).providerSessionId, 'grok-sess-1');
  assert.equal(registry.toSummary(row).claudeSessionId, null);
});

test('Codex system/init propagates the resolved model onto the session summary', () => {
  registry._reset();
  const startSessionImpl = fakeStartSession();
  const row = registry.createSession({ cwd: '/tmp', provider: 'codex', resume: 'codex-thread', startSessionImpl });
  startSessionImpl.emitMessage({ type: 'system', subtype: 'init', session_id: 'codex-thread', model: 'gpt-5.3-codex' });
  assert.equal(registry.get(row.id).model, 'gpt-5.3-codex');
  assert.equal(registry.toSummary(row).model, 'gpt-5.3-codex');
});

test('an assistant message with usage broadcasts cockpit:usage with running cost/token totals', () => {
  registry._reset();
  const startSessionImpl = fakeStartSession();
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl });
  const ws = fakeWs();
  registry.attachClient(row.id, ws);

  startSessionImpl.emitMessage({
    type: 'assistant',
    message: { model: 'claude-sonnet-5', usage: { input_tokens: 1000, output_tokens: 500 } },
  });

  const usageMsgs = ws.sent.filter((m) => m.type === 'cockpit:usage');
  assert.ok(usageMsgs.length >= 1);
  const last = usageMsgs.at(-1);
  assert.equal(last.usage.inputTokens, 1000);
  assert.equal(last.usage.outputTokens, 500);
  assert.ok(last.usage.costUsd > 0);
});

test('Codex cumulative token updates add only the new total delta and price cached input once', (t) => {
  registry._reset();
  const startSessionImpl = fakeStartSession();
  const row = registry.createSession({ cwd: '/tmp', provider: 'codex', startSessionImpl });
  const ws = fakeWs();
  registry.attachClient(row.id, ws);

  // scheduleUsageBroadcast (session-registry.js) throttles/coalesces
  // cockpit:usage broadcasts that land within its window - fake the clock so
  // this test's two updates still land as two distinct broadcasts.
  mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  t.after(() => mock.timers.reset());

  const notification = (last, total) => codexNotificationToMessages('thread/tokenUsage/updated', {
    threadId: 'codex-thread', turnId: `turn-${total.totalTokens}`,
    tokenUsage: { last, total },
  }, 'codex-thread', { model: 'gpt-5.3-codex' })[0];
  startSessionImpl.emitMessage(notification(
    { inputTokens: 1000, cachedInputTokens: 400, outputTokens: 100, reasoningOutputTokens: 20, totalTokens: 1100 },
    { inputTokens: 1000, cachedInputTokens: 400, outputTokens: 100, reasoningOutputTokens: 20, totalTokens: 1100 },
  ));
  mock.timers.tick(150);
  startSessionImpl.emitMessage(notification(
    { inputTokens: 500, cachedInputTokens: 200, outputTokens: 80, reasoningOutputTokens: 10, totalTokens: 580 },
    { inputTokens: 1500, cachedInputTokens: 600, outputTokens: 180, reasoningOutputTokens: 30, totalTokens: 1680 },
  ));

  const usage = ws.sent.filter((message) => message.type === 'cockpit:usage').at(-1).usage;
  assert.equal(usage.inputTokens, 900);
  assert.equal(usage.outputTokens, 180);
  assert.equal(usage.cacheReadTokens, 600);
  // 900 uncached * $1.75/M + 600 cached * $0.175/M + 180 output * $14/M.
  assert.equal(usage.costUsd, 0.001575 + 0.000105 + 0.00252);
});

test('resumed Codex sessions baseline the thread lifetime total before counting new usage', (t) => {
  registry._reset();
  const startSessionImpl = fakeStartSession();
  const row = registry.createSession({
    cwd: '/tmp', provider: 'codex', resume: 'codex-thread', history: [], startSessionImpl,
  });
  const ws = fakeWs();
  registry.attachClient(row.id, ws);

  // Same throttle-bypass as the test above - see its comment.
  mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  t.after(() => mock.timers.reset());

  const notification = (last, total) => codexNotificationToMessages('thread/tokenUsage/updated', {
    threadId: 'codex-thread', turnId: `turn-${total.totalTokens}`,
    tokenUsage: { last, total },
  }, 'codex-thread', { model: 'gpt-5.3-codex' })[0];
  startSessionImpl.emitMessage(notification(
    { inputTokens: 600, outputTokens: 100, totalTokens: 700 },
    { inputTokens: 600, outputTokens: 100, totalTokens: 700 },
  ));
  assert.equal(ws.sent.filter((message) => message.type === 'cockpit:usage').at(-1).usage.inputTokens, 0);

  mock.timers.tick(150);
  startSessionImpl.emitMessage(notification(
    { inputTokens: 200, outputTokens: 40, totalTokens: 240 },
    { inputTokens: 800, outputTokens: 140, totalTokens: 940 },
  ));
  const usage = ws.sent.filter((message) => message.type === 'cockpit:usage').at(-1).usage;
  assert.equal(usage.inputTokens, 200);
  assert.equal(usage.outputTokens, 40);
});

test('scheduleUsageBroadcast coalesces rapid assistant-message usage updates into one immediate + one trailing broadcast', (t) => {
  registry._reset();
  const startSessionImpl = fakeStartSession();
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl });
  const ws = fakeWs();
  registry.attachClient(row.id, ws);

  mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  t.after(() => mock.timers.reset());

  // attachClient itself sends one cockpit:usage baseline snapshot on connect
  // - excluded from the counts below, which only care about broadcasts
  // triggered by the chunks emitted here.
  const baselineCount = ws.sent.filter((m) => m.type === 'cockpit:usage').length;

  const chunk = (outputTokens) => ({
    type: 'assistant',
    message: { model: 'claude-sonnet-5', usage: { input_tokens: 100, output_tokens: outputTokens } },
  });

  startSessionImpl.emitMessage(chunk(10));
  // Five more chunks land inside the throttle window (session-registry.js's
  // USAGE_BROADCAST_MIN_INTERVAL_MS) - real Grok/Claude token-streaming
  // behavior, which is exactly what scheduleUsageBroadcast exists to
  // collapse rather than firing a cockpit:usage per chunk.
  for (let i = 1; i <= 5; i++) startSessionImpl.emitMessage(chunk(10 + i));

  const usageBroadcastsBeforeFlush = ws.sent.filter((m) => m.type === 'cockpit:usage').length - baselineCount;
  assert.equal(usageBroadcastsBeforeFlush, 1, 'only the leading-edge broadcast should have fired synchronously');

  mock.timers.tick(150); // let the trailing flush's setTimeout fire

  const usageBroadcasts = ws.sent.filter((m) => m.type === 'cockpit:usage').slice(baselineCount);
  assert.equal(usageBroadcasts.length, 2, 'exactly one trailing flush, not one broadcast per coalesced chunk');
  // The trailing flush must reflect the accumulated total through the LAST
  // chunk, not an intermediate one dropped mid-window.
  assert.equal(usageBroadcasts.at(-1).usage.outputTokens, 10 + 11 + 12 + 13 + 14 + 15);
});

test('Codex token usage updates populate the context meter from the latest context size', () => {
  registry._reset();
  const startSessionImpl = fakeStartSession();
  const row = registry.createSession({ cwd: '/tmp', provider: 'codex', startSessionImpl });
  const ws = fakeWs();
  registry.attachClient(row.id, ws);

  const [message] = codexNotificationToMessages('thread/tokenUsage/updated', {
    threadId: 'codex-thread',
    turnId: 'turn-1',
    tokenUsage: {
      last: { inputTokens: 100, cachedInputTokens: 10, outputTokens: 40, totalTokens: 140 },
      total: { inputTokens: 100, cachedInputTokens: 10, outputTokens: 40, totalTokens: 140 },
      modelContextWindow: 200000,
    },
  }, 'codex-thread', { model: 'gpt-5.3-codex' });
  startSessionImpl.emitMessage(message);

  const last = ws.sent.filter((entry) => entry.type === 'cockpit:usage').at(-1);
  assert.equal(last.context.totalTokens, 140);
  assert.equal(last.context.maxTokens, 200000);
  assert.ok(Math.abs(last.context.percentage - 0.07) < 1e-12);
  assert.equal(last.context.autoCompact.enabled, false);
});

test('a Grok turn fetches the weekly pool and broadcasts it without a 5-hour window', async () => {
  registry._reset();
  const startSessionImpl = fakeStartSession({
    grokRateLimits: async () => ({
      seven_day: { utilization: 1, resets_at: Date.parse('2026-11-28T23:08:31.604947+00:00') },
    }),
  });
  const row = registry.createSession({ cwd: '/tmp', provider: 'grok', startSessionImpl });
  const ws = fakeWs();
  registry.attachClient(row.id, ws);

  startSessionImpl.emitMessage({ type: 'result', num_turns: 1 });
  await new Promise((resolve) => setTimeout(resolve, 0));

  const last = ws.sent.filter((message) => message.type === 'cockpit:usage').at(-1);
  assert.equal(last.rateLimits.seven_day.utilization, 1);
  assert.equal(Object.hasOwn(last.rateLimits, 'five_hour'), false);
  assert.equal(startSessionImpl.grokRateLimitsCalls, 1);
  assert.deepEqual(row.rateLimits, last.rateLimits);
});

test('a Codex turn fetches native account rate limits and broadcasts the shared stats shape', async () => {
  registry._reset();
  const startSessionImpl = fakeStartSession({
    codexRateLimits: async () => ({
      five_hour: { utilization: 14, resets_at: 1788796894000 },
      seven_day: { utilization: 18, resets_at: 1789335920000 },
    }),
  });
  const row = registry.createSession({ cwd: '/tmp', provider: 'codex', startSessionImpl });
  const ws = fakeWs();
  registry.attachClient(row.id, ws);

  startSessionImpl.emitMessage({ type: 'result', num_turns: 1 });
  await new Promise((resolve) => setTimeout(resolve, 0));

  const last = ws.sent.filter((message) => message.type === 'cockpit:usage').at(-1);
  assert.equal(last.rateLimits.five_hour.utilization, 14);
  assert.equal(last.rateLimits.seven_day.utilization, 18);
  assert.equal(startSessionImpl.codexRateLimitsCalls, 1);
});

test('an Antigravity quota reply schedules Continue even though the turn succeeds', async (t) => {
  registry._reset();
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const impl = fakeStartSession();
  const row = registry.createSession({ cwd: '/tmp', provider: 'antigravity', autoContinue: true, startSessionImpl: impl });
  const reply = (text) => impl.emitMessage({ type: 'assistant', message: { content: [{ type: 'text', text }] } });

  reply('The log said "Individual quota reached. Resets in 2h19m1s."');
  assert.equal(row.rateLimitHit, null);

  reply('\n Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h19m1s.');
  impl.emitMessage({ type: 'result', num_turns: 1 });
  const wait = (2 * 3600 + 19 * 60 + 1) * 1000 + 60_000;
  assert.equal(row.rateLimitHit.resetsAt, Date.now() + wait);

  t.mock.timers.tick(wait);
  assert.equal(row.rateLimitHit, null);
});

test('providers with rateLimitEvents ignore quota countdown text and providers without it ignore rate_limit_event', () => {
  registry._reset();
  const claudeImpl = fakeStartSession();
  const claudeRow = registry.createSession({ cwd: '/tmp', provider: 'claude', startSessionImpl: claudeImpl });
  claudeImpl.emitMessage({
    type: 'assistant',
    message: { content: [{ type: 'text', text: '\n Individual quota reached. Resets in 2h19m1s.' }] },
  });
  assert.equal(claudeRow.rateLimitHit, null);

  const grokImpl = fakeStartSession();
  const grokRow = registry.createSession({ cwd: '/tmp', provider: 'grok', startSessionImpl: grokImpl });
  grokImpl.emitMessage({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: Math.floor(Date.now() / 1000) + 60 } });
  assert.equal(grokRow.rateLimitHit, null);
});

test('Codex auto-continue schedules when quota arrives after a rejected turn', async () => {
  registry._reset();
  let resolveLimits;
  const limits = new Promise((resolve) => { resolveLimits = resolve; });
  const impl = fakeStartSession({ codexRateLimits: () => limits });
  const row = registry.createSession({ cwd: '/tmp', provider: 'codex', autoContinue: true, startSessionImpl: impl });
  impl.emitMessage({ type: 'result', is_error: true, codex_error_info: 'usageLimitExceeded', error: 'limit' });
  assert.equal(row.rateLimitHit.resetsAt, null);
  assert.ok(row.autoContinueTimer, 'retry quota lookup while reset is unknown');
  const reset = Date.now() + 3600_000;
  resolveLimits({ five_hour: { utilization: 100, resets_at: reset } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(row.rateLimitHit.resetsAt, reset + 60_000);
  assert.ok(row.autoContinueTimer, 'resume timer is armed after quota arrives');
  impl.emitMessage({ type: 'result', is_error: false });
  assert.equal(row.autoContinueTimer, null, 'successful turn cancels the pending resume');
  registry._reset();
});

test('a Codex rate-limit failure backs off the account, then a replacement handle can refresh it', async () => {
  registry._reset();
  const failing = fakeStartSession({
    codexRateLimits: async () => { throw new Error('temporary app-server failure'); },
  });
  const first = registry.createSession({ cwd: '/tmp', provider: 'codex', startSessionImpl: failing });
  registry.attachClient(first.id, fakeWs());
  failing.emitMessage({ type: 'result', num_turns: 1 });
  await new Promise((resolve) => setTimeout(resolve, 0));
  failing.emitMessage({ type: 'result', num_turns: 1 });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(failing.codexRateLimitsCalls, 1, 'the failed query is backed off briefly');

  const replacement = fakeStartSession({
    codexRateLimits: async () => ({ five_hour: { utilization: 5, resets_at: 123 } }),
  });
  const second = registry.createSession({ cwd: '/tmp', provider: 'codex', startSessionImpl: replacement });
  const ws = fakeWs();
  registry.attachClient(second.id, ws);
  replacement.emitMessage({ type: 'result', num_turns: 1 });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(replacement.codexRateLimitsCalls || 0, 0, 'new sessions share the account backoff');
  const now = Date.now;
  const future = now() + 60_001;
  Date.now = () => future;
  try {
    replacement.emitMessage({ type: 'result', num_turns: 1 });
    await new Promise((resolve) => setTimeout(resolve, 0));
  } finally { Date.now = now; }
  assert.equal(replacement.codexRateLimitsCalls, 1, 'a replacement handle retries after the account backoff');
  assert.equal(ws.sent.filter((message) => message.type === 'cockpit:usage').at(-1).rateLimits.five_hour.utilization, 5);
});

test('attachClient sends a zeroed cockpit:usage snapshot even before any assistant message arrives', () => {
  registry._reset();
  const startSessionImpl = fakeStartSession();
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl });
  const ws = fakeWs();
  registry.attachClient(row.id, ws);

  const usageMsg = ws.sent.find((m) => m.type === 'cockpit:usage');
  assert.ok(usageMsg);
  assert.equal(usageMsg.usage.costUsd, 0);
  assert.equal(usageMsg.context, null);
});

test('a finished turn fetches plan rate limits via the experimental usage API and broadcasts them', async () => {
  registry._reset();
  const startSessionImpl = fakeStartSession({
    usageExperimental: async () => ({
      rate_limits_available: true,
      rate_limits: { five_hour: { utilization: 42, resets_at: '2026-08-14T20:00:00Z' } },
    }),
  });
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl });
  const ws = fakeWs();
  registry.attachClient(row.id, ws);

  startSessionImpl.emitMessage({ type: 'result', num_turns: 1 });
  await new Promise((resolve) => setTimeout(resolve, 0)); // refreshRateLimits is fire-and-forget from handleMessage

  const last = ws.sent.filter((m) => m.type === 'cockpit:usage').at(-1);
  assert.equal(last.rateLimits.five_hour.utilization, 42);
  assert.equal(startSessionImpl.usageExperimentalCalls, 1);
});

for (const provider of ['claude', 'codex']) {
  test(`${provider} sessions share account quotas and completed turns respect the 60-second cache`, async (t) => {
    registry._reset();
    let reads = 0;
    const limits = () => ({ five_hour: { utilization: 40 + ++reads } });
    const makeSession = () => fakeStartSession(provider === 'claude'
      ? { usageExperimental: async () => ({ rate_limits_available: true, rate_limits: limits() }) }
      : { codexRateLimits: async () => limits() });
    const firstImpl = makeSession();
    const secondImpl = makeSession();
    const first = registry.createSession({ cwd: '/tmp', provider, startSessionImpl: firstImpl });
    const second = registry.createSession({ cwd: '/tmp/other', provider, startSessionImpl: secondImpl });
    const firstWs = fakeWs();
    const secondWs = fakeWs();
    registry.attachClient(first.id, firstWs);
    registry.attachClient(second.id, secondWs);
    firstImpl.emitMessage({ type: 'result', num_turns: 1 });
    secondImpl.emitMessage({ type: 'result', num_turns: 1 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(reads, 1);
    assert.equal(first.rateLimits.five_hour.utilization, 41);
    assert.equal(second.rateLimits, first.rateLimits);
    assert.deepEqual(secondWs.sent.filter((message) => message.type === 'cockpit:usage').at(-1).rateLimits, first.rateLimits);
    const snapshot = await getProvider(provider).accountLimits();
    assert.deepEqual(snapshot.rateLimits, first.rateLimits, 'launcher reads the same snapshot without querying');
    const joined = registry.createSession({ cwd: '/tmp/joined', provider, startSessionImpl: fakeStartSession() });
    assert.equal(joined.rateLimits, first.rateLimits, 'new sessions inherit cached quota immediately');
    secondImpl.emitMessage({ type: 'result', num_turns: 1 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(reads, 1, 'another session completing a turn reuses the fresh value');
    const originalNow = Date.now;
    Date.now = () => snapshot.fetchedAtMs + 60_000;
    t.after(() => { Date.now = originalNow; });
    secondImpl.emitMessage({ type: 'result', num_turns: 1 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(reads, 2);
    assert.equal(first.rateLimits.five_hour.utilization, 42);
    assert.equal(joined.rateLimits, first.rateLimits);
  });
}

test('Claude account quota updates never overwrite another subscription', async () => {
  registry._reset();
  const defaults = fakeStartSession({ usageExperimental: async () => ({ rate_limits_available: true, rate_limits: { five_hour: { utilization: 12 } } }) });
  const gmail = fakeStartSession({ usageExperimental: async () => ({ rate_limits_available: true, rate_limits: { five_hour: { utilization: 84 } } }) });
  const defaultRow = registry.createSession({ cwd: '/tmp', subscription: 'default', startSessionImpl: defaults });
  const gmailRow = registry.createSession({ cwd: '/tmp', subscription: 'gmail', startSessionImpl: gmail });
  defaults.emitMessage({ type: 'result', num_turns: 1 });
  gmail.emitMessage({ type: 'result', num_turns: 1 });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(defaultRow.rateLimits.five_hour.utilization, 12);
  assert.equal(gmailRow.rateLimits.five_hour.utilization, 84);
});

test('a rejected rate-limits call backs off its account without affecting cost/token tracking', async () => {
  registry._reset();
  const startSessionImpl = fakeStartSession({
    usageExperimental: async () => {
      throw new Error('method renamed in a newer SDK build');
    },
  });
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl });
  const ws = fakeWs();
  registry.attachClient(row.id, ws);

  startSessionImpl.emitMessage({ type: 'result', num_turns: 1 });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(startSessionImpl.usageExperimentalCalls, 1);
  assert.equal(ws.sent.filter((m) => m.type === 'cockpit:usage').at(-1).rateLimits, null);

  // A second finished turn shares the account's brief failure backoff.
  startSessionImpl.emitMessage({ type: 'result', num_turns: 1 });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(startSessionImpl.usageExperimentalCalls, 1);

  // Cost/token tracking is a separate code path (usage.js's accumulator,
  // fed directly off the message stream) and keeps working regardless.
  startSessionImpl.emitMessage({
    type: 'assistant',
    message: { model: 'claude-sonnet-5', usage: { input_tokens: 200, output_tokens: 100 } },
  });
  const last = ws.sent.filter((m) => m.type === 'cockpit:usage').at(-1);
  assert.equal(last.usage.inputTokens, 200);
  assert.equal(last.rateLimits, null);
});

test('an unpriced model accumulates tokens but is flagged rather than silently costed at $0', () => {
  registry._reset();
  const startSessionImpl = fakeStartSession();
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl });
  const ws = fakeWs();
  registry.attachClient(row.id, ws);

  startSessionImpl.emitMessage({
    type: 'assistant',
    message: { model: 'some-future-model', usage: { input_tokens: 10, output_tokens: 5 } },
  });

  const last = ws.sent.filter((m) => m.type === 'cockpit:usage').at(-1);
  assert.equal(last.usage.costUsd, 0);
  assert.equal(last.usage.inputTokens, 10);
  assert.equal(last.usage.outputTokens, 5);
  assert.deepEqual(last.usage.unpriced, ['some-future-model']);
});

test('sendInput delegates to the session handle', async () => {
  registry._reset();
  const startSessionImpl = fakeStartSession();
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl });
  await registry.sendInput(row.id, 'hello there');
  assert.equal(startSessionImpl.lastInput, 'hello there');
});

test('sendInput on an unknown session id rejects instead of throwing synchronously', async () => {
  registry._reset();
  await assert.rejects(() => registry.sendInput('does-not-exist', 'hi'));
});

test('interruptTurn delegates to the session handle and broadcasts', async () => {
  registry._reset();
  const startSessionImpl = fakeStartSession();
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl });
  await registry.interruptTurn(row.id);
  assert.equal(startSessionImpl.interrupted, 1);
});

test('interruptTurn on an unknown session id rejects instead of throwing synchronously', async () => {
  registry._reset();
  await assert.rejects(() => registry.interruptTurn('does-not-exist'));
});

test('forceIdle resets the handle and flips row.state back to idle even with no real result coming', async () => {
  registry._reset();
  const startSessionImpl = fakeStartSession();
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl });
  await registry.sendInput(row.id, 'hello'); // real handle stub doesn't drive onStateChange itself - set directly, same as toSummary's pendingTurnsCount comment describes
  row.state = 'running';
  await registry.forceIdle(row.id);
  assert.equal(startSessionImpl.forceIdleCalls, 1);
  assert.equal(row.state, 'idle');
});

test('forceIdle clears the in-flight turn count and fails any delegation still waiting on this row, same as closeSession does', async () => {
  registry._reset();
  const originImpl = fakeStartSession();
  const origin = registry.createSession({ cwd: '/tmp', startSessionImpl: originImpl });
  const targetImpl = fakeStartSession();
  const target = registry.createSession({ cwd: '/tmp', name: 'Target', startSessionImpl: targetImpl });
  registry.delegateTask(origin.id, 'Target', 'do the thing');
  assert.equal(pendingTurnCount(target), 1);
  await registry.forceIdle(target.id);
  assert.equal(pendingTurnCount(target), 0);
  const relayed = originImpl.allInputs.find((t) => t.includes('ERROR:') && t.includes('was manually unstuck'));
  assert.ok(relayed, 'origin should have received a failure relay instead of waiting forever');
});

test('forceIdle on an unknown session id rejects instead of throwing synchronously', async () => {
  registry._reset();
  await assert.rejects(() => registry.forceIdle('does-not-exist'));
});

// Residual after the 2026-08-24 FIFO fix: forceIdle fails/clears tags, but
// the abandoned turn can still emit a `result`. A newly pushed/delegated
// turn sitting at the front of the registry's own copy of the turn list
// used to be shift()'d off by that
// late result and relayed to the wrong origin.
test('a late result after forceIdle does not steal a newly pushed delegation tag', async () => {
  registry._reset();
  const originAImpl = fakeStartSession();
  const originA = registry.createSession({ cwd: '/tmp/proj', name: 'A', startSessionImpl: originAImpl });
  const originBImpl = fakeStartSession();
  const originB = registry.createSession({ cwd: '/tmp/proj', name: 'B', startSessionImpl: originBImpl });
  const targetImpl = fakeStartSession();
  const target = registry.createSession({ cwd: '/tmp/proj', name: 'Target', startSessionImpl: targetImpl });

  registry.delegateTask(originA.id, 'Target', 'task from A');
  assert.equal(pendingTurnCount(target), 1);
  await registry.forceIdle(target.id);
  assert.equal(pendingTurnCount(target), 0);
  assert.match(originAImpl.lastInput, /ERROR:.*manually unstuck/);

  registry.delegateTask(originB.id, 'Target', 'task from B');
  assert.equal(pendingTurnCount(target), 1);
  assert.equal(frontDelegationTag(target).fromId, originB.id);

  // Late result for A's abandoned turn - must not pop B's tag or relay to B.
  targetImpl.emitMessage({ type: 'assistant', message: { content: [{ type: 'text', text: 'late reply meant for A' }] } });
  targetImpl.emitMessage({ type: 'result' });
  assert.equal(pendingTurnCount(target), 1, 'B\'s turn must still be waiting for B\'s own result');
  assert.equal(frontDelegationTag(target).fromId, originB.id);
  assert.equal(originBImpl.lastInput, undefined, 'B must not receive A\'s late reply as its delegated answer');

  targetImpl.emitMessage({ type: 'assistant', message: { content: [{ type: 'text', text: 'reply to B' }] } });
  targetImpl.emitMessage({ type: 'result' });
  assert.equal(pendingTurnCount(target), 0);
  assert.match(originBImpl.lastInput, /reply to B/);
  assert.doesNotMatch(originBImpl.lastInput, /late reply meant for A/);
});

for (const stop of ['interruptTurn', 'forceIdle']) {
  test(`${stop} returns the text of the queued prompts it drops, minus delegated ones`, async () => {
    registry._reset();
    const row = registry.createSession({ cwd: '/tmp', startSessionImpl: fakeStartSession() });
    const { handle } = registry.get(row.id);
    handle.listQueue = () => [{ id: 'q1', text: 'typed by me' }, { id: 'q2', text: 'delegated' }];
    handle.turns = {
      peekTag: (id) => (id === 'q2' ? {} : null),
      claimTag: () => null,
      takeAllTags: () => [],
    };
    assert.deepEqual(await registry[stop](row.id), ['typed by me']);
  });
}

test('listQueue/removeQueued/reorderQueue/sendNow all delegate to the session handle', async () => {
  registry._reset();
  const startSessionImpl = fakeStartSession();
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl });

  assert.deepEqual(registry.listQueue(row.id), []);

  assert.equal(await registry.removeQueued(row.id, 'q1'), true);
  assert.equal(startSessionImpl.lastRemoveQueued, 'q1');

  await registry.reorderQueue(row.id, ['q2', 'q1']);
  assert.deepEqual(startSessionImpl.lastReorderQueue, ['q2', 'q1']);

  assert.equal(await registry.sendNow(row.id, 'q2'), true);
  assert.equal(startSessionImpl.lastSendNow, 'q2');

  assert.throws(() => registry.listQueue('does-not-exist'));
  await assert.rejects(() => registry.removeQueued('does-not-exist', 'q1'));
  await assert.rejects(() => registry.reorderQueue('does-not-exist', []));
  await assert.rejects(() => registry.sendNow('does-not-exist', 'q1'));
});

test('a live onQueueChange push broadcasts cockpit:queue to attached clients', async () => {
  registry._reset();
  const startSessionImpl = fakeStartSession();
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl });
  const ws = fakeWs();
  registry.attachClient(row.id, ws);
  ws.sent.length = 0; // clear the initial hello/replay/usage/tasks/queue burst

  startSessionImpl.lastOpts.onQueueChange([{ id: 'q1', text: 'queued turn' }]);
  const queueMsg = ws.sent.find((m) => m.type === 'cockpit:queue');
  assert.ok(queueMsg);
  assert.deepEqual(queueMsg.queue, [{ id: 'q1', text: 'queued turn' }]);
});

test('a fresh attach replays every buffered message (event-log.js\'s own tests cover the byte cap/eviction)', () => {
  registry._reset();
  const startSessionImpl = fakeStartSession();
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl });
  for (let i = 0; i < 20; i += 1) {
    startSessionImpl.emitMessage({ type: 'result', subtype: 'success', i });
  }
  const ws = fakeWs();
  registry.attachClient(row.id, ws);
  const buffered = ws.sent.filter((m) => m.type === 'sdk:message');
  assert.equal(buffered.length, 20);
  assert.equal(buffered[0].message.i, 0);
  assert.equal(buffered[19].message.i, 19);
  // Every replayed event carries a seq the client can echo back as `since`.
  assert.ok(buffered.every((m) => typeof m.seq === 'number'));
});

test('attachClient with `since` replays only the delta, not the whole log again', () => {
  registry._reset();
  const startSessionImpl = fakeStartSession();
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl });
  startSessionImpl.emitMessage({ type: 'result', subtype: 'success', i: 0 });
  const firstAttach = fakeWs();
  registry.attachClient(row.id, firstAttach);
  const lastSeq = firstAttach.sent.find((m) => m.type === 'sdk:message').seq;

  startSessionImpl.emitMessage({ type: 'result', subtype: 'success', i: 1 });
  startSessionImpl.emitMessage({ type: 'result', subtype: 'success', i: 2 });

  const reconnect = fakeWs();
  registry.attachClient(row.id, reconnect, lastSeq);
  const replayed = reconnect.sent.filter((m) => m.type === 'sdk:message');
  assert.equal(replayed.length, 2);
  assert.deepEqual(replayed.map((m) => m.message.i), [1, 2]);
  assert.equal(reconnect.sent.some((m) => m.type === 'cockpit:gap'), false);
});

test('detachClient stops further broadcasts to that socket', () => {
  registry._reset();
  const startSessionImpl = fakeStartSession();
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl });
  const ws = fakeWs();
  registry.attachClient(row.id, ws);
  registry.detachClient(row.id, ws);
  const before = ws.sent.length;
  startSessionImpl.emitMessage({ type: 'result', subtype: 'success' });
  assert.equal(ws.sent.length, before);
});

test('list() and toSummary() never leak internal fields (token, ws handles)', () => {
  registry._reset();
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl: fakeStartSession() });
  const [summary] = registry.list();
  assert.equal(summary.id, row.id);
  assert.equal('token' in summary, false);
  assert.equal('clients' in summary, false);
  assert.equal('handle' in summary, false);
});

test('createSession defaults mode to "default" and reflects a requested starting mode', () => {
  registry._reset();
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl: fakeStartSession() });
  assert.equal(row.mode, 'default');

  const row2 = registry.createSession({ cwd: '/tmp', permissionMode: 'plan', startSessionImpl: fakeStartSession() });
  assert.equal(row2.mode, 'plan');
});

test('hasFileCheckpointing is true only for a freshly-started session, not a resumed one', () => {
  registry._reset();
  const fresh = registry.createSession({ cwd: '/tmp', startSessionImpl: fakeStartSession() });
  assert.equal(fresh.hasFileCheckpointing, true);

  // enableFileCheckpointing can't be turned on retroactively (plan
  // Decisions) - a resumed session (terminal-started or a prior cockpit
  // run) has no snapshots for its earlier turns, so this must be false
  // regardless of what the live process is passed.
  const resumed = registry.createSession({ cwd: '/tmp', resume: 'some-claude-session-id', startSessionImpl: fakeStartSession() });
  assert.equal(resumed.hasFileCheckpointing, false);
  assert.equal(resumed.providerSessionId, 'some-claude-session-id');
  assert.equal(registry.toSummary(resumed).claudeSessionId, 'some-claude-session-id');
});

test('createSession defaults provider to claude; grok disables file checkpointing', () => {
  registry._reset();
  const claude = registry.createSession({ cwd: '/tmp', startSessionImpl: fakeStartSession() });
  assert.equal(claude.provider, 'claude');
  assert.equal(registry.toSummary(claude).provider, 'claude');

  const grok = registry.createSession({ cwd: '/tmp', provider: 'grok', startSessionImpl: fakeStartSession() });
  assert.equal(grok.provider, 'grok');
  assert.equal(grok.hasFileCheckpointing, false);
  assert.equal(registry.toSummary(grok).provider, 'grok');
  const grokCaps = registry.toSummary(grok).capabilities;
  const claudeCaps = registry.toSummary(claude).capabilities;
  assert.equal(claudeCaps.fileRewind, true);
  assert.equal(claudeCaps.thinkingBudget, true);
  // Both providers now support reasoning effort - Claude via the Agent
  // SDK's `effort` option (session.js), Grok as its named spawn-time tier.
  assert.equal(claudeCaps.effort, true);
  assert.equal(claudeCaps.autoContinue, true);
  assert.equal(claudeCaps.mcpToggle, true);
  assert.equal(claudeCaps.rateLimitEvents, true);
  assert.equal(grokCaps.fileRewind, false);
  assert.equal(grokCaps.thinkingBudget, false);
  assert.equal(grokCaps.effort, true);
  assert.equal(grokCaps.autoContinue, false);
  assert.equal(grokCaps.mcpToggle, true);
  assert.equal(grokCaps.rateLimitEvents, false);
});

test('rewind() on grok forks a new session and leaves the original running', async () => {
  registry._reset();
  const impl = fakeStartSession();
  impl.rewindPoints = [
    { prompt_index: 0 },
    { prompt_index: 2 },
  ];
  const row = registry.createSession({ cwd: '/tmp', provider: 'grok', resume: 'grok-sess', history: [], startSessionImpl: impl });
  const dry = await registry.rewind(row.id, 2, { dryRun: true });
  assert.equal(dry.filesResult.promptIndex, 2);
  assert.equal(dry.forkedSessionId, null);
  assert.equal(impl.lastForkAt, undefined);

  const live = await registry.rewind(row.id, 2);
  assert.equal(impl.lastForkAt, 2);
  assert.equal(live.forkedSessionId, 'grok-fork-1');
  assert.equal(live.filesResult.conversationOnly, true);
  assert.equal(impl.closed, undefined);
  assert.equal(registry.get(row.id), row);
});

test('rewind() on Codex routes preview and fork through its session handle', async () => {
  registry._reset();
  const impl = fakeStartSession();
  const row = registry.createSession({ cwd: '/tmp', provider: 'codex', resume: 'codex-source', history: [], startSessionImpl: impl });
  const calls = [];
  row.handle.rewindConversation = async (turnIndex, options) => {
    calls.push([turnIndex, options]);
    return { filesResult: { conversationOnly: true }, forkedSessionId: options.dryRun ? null : 'codex-child' };
  };
  assert.equal((await registry.rewind(row.id, 2, { dryRun: true })).forkedSessionId, null);
  assert.equal((await registry.rewind(row.id, 2)).forkedSessionId, 'codex-child');
  assert.deepEqual(calls, [[2, { dryRun: true }], [2, { dryRun: false }]]);
  assert.equal(row.providerSessionId, 'codex-source');
  assert.equal(impl.closed, undefined);
  registry._reset();
});

test('setHandlePluginEnabled passes through to the grok handle', async () => {
  registry._reset();
  const impl = fakeStartSession();
  const row = registry.createSession({ cwd: '/tmp', provider: 'grok', startSessionImpl: impl });
  await registry.setHandlePluginEnabled(row.id, 'playwright@user', false);
  assert.deepEqual(impl.lastPluginEnabled, { pluginKey: 'playwright@user', enabled: false });
});

test('turnIndexOffset passed to the session handle matches the real user turns already in history', () => {
  // Regression test for the rewind wrong-turn bug: turnCounter (session.js)
  // used to reset to 0 on every resume, so a live turnIndex stopped lining
  // up with rewind.js's resolveTurnUuid, which indexes into the whole
  // persisted transcript. createSession must seed the offset from
  // countRealUserTurns(history), not default to 0 whenever there's a
  // transcript to count.
  registry._reset();
  const fresh = fakeStartSession();
  registry.createSession({ cwd: '/tmp', startSessionImpl: fresh });
  assert.equal(fresh.lastOpts.turnIndexOffset, 0);

  const history = [
    { type: 'user', message: { role: 'user', content: '[MESSAGE FROM NON-USER SOURCE - priming]' } },
    { type: 'user', message: { role: 'user', content: 'turn one' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'reply' }] } },
    { type: 'user', message: { role: 'user', content: 'turn two' } },
  ];
  const resumed = fakeStartSession();
  registry.createSession({ cwd: '/tmp', resume: 'some-claude-session-id', history, startSessionImpl: resumed });
  assert.equal(resumed.lastOpts.turnIndexOffset, 2);
});

test('turnIndexUnreliable is set only when a resume was requested and history came back null (fetch failed), not on a genuinely empty transcript', () => {
  registry._reset();

  // No resume at all: turnIndexOffset really is 0, nothing unreliable.
  const fresh = registry.createSession({ cwd: '/tmp', startSessionImpl: fakeStartSession() });
  assert.equal(fresh.turnIndexUnreliable, false);

  // Resumed, and the transcript fetch failed (server.js's `.catch(() => null)`
  // path) - history is null. This is the dangerous case: without this flag,
  // turnIndexOffset silently defaults to 0 and rewind mistargets with no
  // error surfaced.
  const failedFetch = registry.createSession({ cwd: '/tmp', resume: 'some-id', history: null, startSessionImpl: fakeStartSession() });
  assert.equal(failedFetch.turnIndexUnreliable, true);

  // Resumed, but the fetch succeeded and genuinely came back empty (a
  // session that only ever had the priming sentinel) - offset 0 here is
  // correct, not a failure, so this must NOT be flagged.
  const genuinelyEmpty = registry.createSession({ cwd: '/tmp', resume: 'some-id', history: [], startSessionImpl: fakeStartSession() });
  assert.equal(genuinelyEmpty.turnIndexUnreliable, false);
});

test('rewind() refuses to run on a session flagged turnIndexUnreliable, rather than mistargeting silently', async () => {
  registry._reset();
  const impl = fakeStartSession();
  const row = registry.createSession({ cwd: '/tmp', resume: 'some-id', history: null, startSessionImpl: impl });
  impl.emitMessage({ type: 'system', subtype: 'init', session_id: 'some-id' }); // sets row.providerSessionId, same as a real init would
  assert.equal(row.turnIndexUnreliable, true);

  await assert.rejects(() => registry.rewind(row.id, 1), /turn numbering cannot be trusted/);
});

test('a system/status message with a new permissionMode updates row.mode and broadcasts it, not just session.js\'s private state', () => {
  // Regression test: the CLI can leave the mode it was started/set in (e.g.
  // accepting a plan exits `plan`) without any setPermissionMode() call
  // from the cockpit. Previously only session.js's own currentMode learned
  // this - row.mode (and every client's mode button) stayed stale, so the
  // next Shift+Tab computed its target off the wrong mode.
  registry._reset();
  const impl = fakeStartSession();
  const row = registry.createSession({ cwd: '/tmp', permissionMode: 'plan', startSessionImpl: impl });
  assert.equal(row.mode, 'plan');

  const ws = fakeWs();
  registry.attachClient(row.id, ws);
  ws.sent = [];

  impl.emitMessage({ type: 'system', subtype: 'status', status: null, permissionMode: 'default' });

  assert.equal(row.mode, 'default');
  const stateMsg = ws.sent.find((m) => m.type === 'cockpit:state');
  assert.ok(stateMsg, 'expected a cockpit:state broadcast');
  assert.equal(stateMsg.session.mode, 'default');
});

test('setPermissionMode updates the row and broadcasts the new mode', async () => {
  registry._reset();
  const startSessionImpl = fakeStartSession();
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl });
  const ws = fakeWs();
  registry.attachClient(row.id, ws);

  await registry.setPermissionMode(row.id, 'acceptEdits');

  assert.equal(registry.get(row.id).mode, 'acceptEdits');
  const last = ws.sent.at(-1);
  assert.equal(last.type, 'cockpit:state');
  assert.equal(last.session.mode, 'acceptEdits');
});

test('setPermissionMode on an unknown session id rejects', async () => {
  registry._reset();
  await assert.rejects(() => registry.setPermissionMode('does-not-exist', 'plan'));
});

// Regression test: bypassPermissions rejected server-side (real cause -
// SDK needs allowDangerouslySkipPermissions set at session start, only
// fixed by always passing it in session.js) while the row's mode silently
// stayed put and no broadcast went out - exactly what "the mode button
// looks stuck" turned out to be, compounded by the client swallowing the
// fetch error. This locks down the registry half of that contract: a
// rejected mode change must never appear to have succeeded.
test('a rejected mode change leaves the row and clients on the prior mode, not silently corrupted', async () => {
  registry._reset();
  const startSessionImpl = fakeStartSession({ rejectModes: new Set(['bypassPermissions']) });
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl });
  const ws = fakeWs();
  registry.attachClient(row.id, ws);

  await assert.rejects(() => registry.setPermissionMode(row.id, 'bypassPermissions'));

  assert.equal(registry.get(row.id).mode, 'default');
  assert.ok(!ws.sent.some((m) => m.type === 'cockpit:state' && m.session.mode === 'bypassPermissions'));
});

test('a plan-mode approval request reaches clients, and accepting it resolves the pending tool call', async () => {
  registry._reset();
  const startSessionImpl = fakeStartSession();
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl });
  const ws = fakeWs();
  registry.attachClient(row.id, ws);

  const decisionPromise = startSessionImpl.emitApprovalRequest({ plan: 'do the thing' });

  const requestMsg = ws.sent.find((m) => m.type === 'cockpit:approval-request');
  assert.ok(requestMsg, 'client should have received cockpit:approval-request');
  assert.equal(requestMsg.request.toolName, 'ExitPlanMode');
  assert.equal(requestMsg.request.input.plan, 'do the thing');

  const resolved = registry.resolveApproval(row.id, requestMsg.request.requestId, { behavior: 'allow' });
  assert.equal(resolved, true);
  assert.deepEqual(await decisionPromise, { behavior: 'allow' });
});

test('two overlapping approval requests both survive attach and resolve independently', async () => {
  registry._reset();
  const startSessionImpl = fakeStartSession();
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl });
  const ws = fakeWs();
  registry.attachClient(row.id, ws);

  const first = startSessionImpl.emitApprovalRequest({ plan: 'first' });
  const second = startSessionImpl.emitApprovalRequest({ plan: 'second' });
  const live = ws.sent.filter((m) => m.type === 'cockpit:approval-request');
  assert.equal(live.length, 2);
  assert.equal(live[0].request.input.plan, 'first');
  assert.equal(live[1].request.input.plan, 'second');
  assert.equal(registry.getDebugInfo(row.id).pendingApprovalCount, 2);
  assert.equal(registry.getDebugInfo(row.id).pendingApprovalToolName, 'ExitPlanMode');

  const reconnect = fakeWs();
  registry.attachClient(row.id, reconnect);
  const replayed = reconnect.sent.filter((m) => m.type === 'cockpit:approval-request');
  assert.equal(replayed.length, 2, 'a reconnecting client must see both pending prompts, not only the latest');
  assert.equal(replayed[0].request.requestId, live[0].request.requestId);
  assert.equal(replayed[1].request.requestId, live[1].request.requestId);

  assert.equal(registry.resolveApproval(row.id, live[0].request.requestId, { behavior: 'allow' }), true);
  assert.deepEqual(await first, { behavior: 'allow' });
  assert.equal(registry.getDebugInfo(row.id).pendingApprovalCount, 1);

  const afterFirst = fakeWs();
  registry.attachClient(row.id, afterFirst);
  const remaining = afterFirst.sent.filter((m) => m.type === 'cockpit:approval-request');
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].request.input.plan, 'second');

  assert.equal(registry.resolveApproval(row.id, live[1].request.requestId, { behavior: 'deny' }), true);
  assert.deepEqual(await second, { behavior: 'deny' });
  assert.equal(registry.getDebugInfo(row.id).pendingApprovalCount, 0);
  assert.equal(registry.getDebugInfo(row.id).hasPendingApproval, false);
});

test('a provider-cleared approval is removed and broadcast to every attached tab', () => {
  registry._reset();
  const startSessionImpl = fakeStartSession();
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl });
  const first = fakeWs();
  const second = fakeWs();
  registry.attachClient(row.id, first);
  registry.attachClient(row.id, second);

  startSessionImpl.emitApprovalRequest({ plan: 'stale plan' });
  const request = first.sent.find((message) => message.type === 'cockpit:approval-request').request;
  startSessionImpl.emitApprovalResolved(request.requestId);

  assert.equal(registry.getDebugInfo(row.id).pendingApprovalCount, 0);
  for (const ws of [first, second]) {
    assert.deepEqual(ws.sent.at(-1), { type: 'cockpit:approval-resolved', requestId: request.requestId });
  }
});

test('resolveApproval on an unknown request id or session returns false rather than throwing', () => {
  registry._reset();
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl: fakeStartSession() });
  assert.equal(registry.resolveApproval(row.id, 'no-such-request', { behavior: 'deny' }), false);
  assert.equal(registry.resolveApproval('no-such-session', 'no-such-request', { behavior: 'deny' }), false);
});

test('createSession with no history: hasEarlierHistory is false and the buffer starts empty', () => {
  registry._reset();
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl: fakeStartSession() });
  const ws = fakeWs();
  registry.attachClient(row.id, ws);
  assert.equal(ws.sent.find((m) => m.type === 'cockpit:hello').session.hasEarlierHistory, false);
  assert.equal(ws.sent.filter((m) => m.type === 'sdk:message').length, 0);
});

test('createSession with a small history seeds the whole thing and reports no earlier history left', () => {
  registry._reset();
  const history = [
    { type: 'user', message: { role: 'user', content: 'first' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'reply' }] } },
  ];
  const row = registry.createSession({ cwd: '/tmp', history, startSessionImpl: fakeStartSession() });
  const ws = fakeWs();
  registry.attachClient(row.id, ws);

  const buffered = ws.sent.filter((m) => m.type === 'sdk:message');
  assert.equal(buffered.length, 2);
  assert.equal(buffered[0].message.message.content, 'first');
  assert.equal(ws.sent.find((m) => m.type === 'cockpit:hello').session.hasEarlierHistory, false);
});

test('createSession with history exceeding the token budget seeds only the tail and reports earlier history available', () => {
  registry._reset();
  // Each entry is comfortably over 1M estimated tokens on its own (chars/4),
  // so only the single most recent one fits the initial tail.
  const big = (n) => ({ type: 'user', message: { role: 'user', content: 'x'.repeat(n) } });
  const history = [big(6_000_000), big(6_000_000)];
  const row = registry.createSession({ cwd: '/tmp', history, startSessionImpl: fakeStartSession() });
  const ws = fakeWs();
  registry.attachClient(row.id, ws);

  const buffered = ws.sent.filter((m) => m.type === 'sdk:message');
  assert.equal(buffered.length, 1); // only the tail (most recent) message shown initially
  assert.equal(ws.sent.find((m) => m.type === 'cockpit:hello').session.hasEarlierHistory, true);
});

test('loadEarlierHistory fetches grok history for grok sessions and Claude history otherwise', async () => {
  registry._reset();
  const grokCalls = [];
  const grok = registry.createSession({
    cwd: '/tmp',
    provider: 'grok',
    resume: 'grok-sess',
    history: [
      { type: 'user', message: { role: 'user', content: 'x'.repeat(6_000_000) } },
      { type: 'user', message: { role: 'user', content: 'tail' } },
    ],
    startSessionImpl: fakeStartSession(),
  });
  const earlier = await registry.loadEarlierHistory(grok.id, async (sessionId, cwd) => {
    grokCalls.push({ sessionId, cwd });
    return [
      { type: 'user', message: { role: 'user', content: 'old' } },
      { type: 'user', message: { role: 'user', content: 'tail' } },
    ];
  });
  assert.deepEqual(grokCalls, [{ sessionId: 'grok-sess', cwd: '/tmp' }]);
  assert.equal(earlier.length, 1);
  assert.equal(earlier[0].message.content, 'old');

  const claudeCalls = [];
  const claude = registry.createSession({
    cwd: '/tmp',
    resume: 'claude-sess',
    history: [{ type: 'user', message: { role: 'user', content: 'tail' } }],
    startSessionImpl: fakeStartSession(),
  });
  await registry.loadEarlierHistory(claude.id, async (sessionId, cwd) => {
    claudeCalls.push({ sessionId, cwd });
    return [{ type: 'user', message: { role: 'user', content: 'tail' } }];
  });
  assert.deepEqual(claudeCalls, [{ sessionId: 'claude-sess', cwd: '/tmp' }]);
});

test('getMcpServerStatus passes through the SDK\'s server list', async () => {
  registry._reset();
  const mcpStatus = [{ name: 'my-server', status: 'connected' }];
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl: fakeStartSession({ mcpStatus }) });
  const result = await registry.getMcpServerStatus(row.id);
  assert.deepEqual(result, mcpStatus);
});

test('getMcpServerStatus on an unknown session id rejects instead of throwing synchronously', async () => {
  registry._reset();
  await assert.rejects(() => registry.getMcpServerStatus('does-not-exist'));
});

// MCP "needs-auth" badge.
test('getMcpServerStatus merges authUrl/authMessage from session.js\'s onElicitation into the matching server, leaving others untouched', async () => {
  registry._reset();
  const mcpStatus = [
    { name: 'github', status: 'needs-auth' },
    { name: 'other-server', status: 'connected' },
  ];
  const startSessionImpl = fakeStartSession({ mcpStatus, withMcpAuthPending: true });
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl });

  startSessionImpl.emitMcpAuthRequest({ serverName: 'github', url: 'https://example.com/authorize', message: 'Please authorize' });

  const result = await registry.getMcpServerStatus(row.id);
  assert.deepEqual(result, [
    { name: 'github', status: 'needs-auth', authUrl: 'https://example.com/authorize', authMessage: 'Please authorize' },
    { name: 'other-server', status: 'connected' },
  ]);
});

test('getMcpServerStatus on a Grok session (no getMcpAuthPending) still passes through cleanly, unmerged', async () => {
  registry._reset();
  const mcpStatus = [{ name: 'my-server', status: 'needs-auth' }];
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl: fakeStartSession({ mcpStatus }) }); // withMcpAuthPending defaults false
  const result = await registry.getMcpServerStatus(row.id);
  assert.deepEqual(result, mcpStatus); // no authUrl - nothing to merge in
});

test('onMcpAuthRequest and onMcpAuthResolved each push a fresh cockpit:mcp-auth to attached clients', async () => {
  registry._reset();
  const mcpStatus = [{ name: 'github', status: 'needs-auth' }];
  const startSessionImpl = fakeStartSession({ mcpStatus, withMcpAuthPending: true });
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl });
  const ws = fakeWs();
  registry.attachClient(row.id, ws);

  startSessionImpl.emitMcpAuthRequest({ serverName: 'github', url: 'https://example.com/authorize', message: 'Please authorize' });
  await new Promise((resolve) => setTimeout(resolve, 0)); // broadcastMcpAuth awaits getMcpServerStatus before sending

  let pushed = ws.sent.filter((m) => m.type === 'cockpit:mcp-auth');
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0].servers[0].authUrl, 'https://example.com/authorize');

  startSessionImpl.emitMcpAuthResolved('github');
  await new Promise((resolve) => setTimeout(resolve, 0));

  pushed = ws.sent.filter((m) => m.type === 'cockpit:mcp-auth');
  assert.equal(pushed.length, 2);
  assert.equal(pushed[1].servers[0].authUrl, undefined); // cleared - pending auth resolved
});

test('setMaxThinkingTokens calls through to the SDK, updates the row, and broadcasts to connected tabs', async () => {
  registry._reset();
  const startSessionImpl = fakeStartSession();
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl });
  const ws = fakeWs();
  registry.attachClient(row.id, ws);
  ws.sent = []; // drop the initial hello/state noise

  await registry.setMaxThinkingTokens(row.id, 10000, 'summarized');
  assert.deepEqual(startSessionImpl.lastSetMaxThinkingTokens, { maxThinkingTokens: 10000, thinkingDisplay: 'summarized' });
  const broadcast = ws.sent.find((m) => m.type === 'cockpit:state');
  assert.ok(broadcast, 'expected a cockpit:state broadcast after setting the thinking budget');
  assert.equal(broadcast.session.maxThinkingTokens, 10000);
  assert.equal(broadcast.session.thinkingDisplay, 'summarized');

  // Clearing back to null (off) round-trips the same way.
  ws.sent = [];
  await registry.setMaxThinkingTokens(row.id, null, null);
  assert.deepEqual(startSessionImpl.lastSetMaxThinkingTokens, { maxThinkingTokens: null, thinkingDisplay: null });
  assert.equal(ws.sent.find((m) => m.type === 'cockpit:state').session.maxThinkingTokens, null);
});

test('toggleMcpServer calls through to the SDK and broadcasts to connected tabs', async () => {
  registry._reset();
  const startSessionImpl = fakeStartSession();
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl });
  const ws = fakeWs();
  registry.attachClient(row.id, ws);
  ws.sent = []; // drop the initial hello/state noise

  await registry.toggleMcpServer(row.id, 'my-server', false);
  assert.deepEqual(startSessionImpl.lastMcpToggle, { name: 'my-server', enabled: false });
  assert.ok(ws.sent.some((m) => m.type === 'cockpit:state'), 'expected a cockpit:state broadcast after toggle');
});

test('reconnectMcpServer calls through to the SDK and broadcasts to connected tabs', async () => {
  registry._reset();
  const startSessionImpl = fakeStartSession();
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl });
  const ws = fakeWs();
  registry.attachClient(row.id, ws);
  ws.sent = [];

  await registry.reconnectMcpServer(row.id, 'my-server');
  assert.equal(startSessionImpl.lastMcpReconnect, 'my-server');
  assert.ok(ws.sent.some((m) => m.type === 'cockpit:state'), 'expected a cockpit:state broadcast after reconnect');
});

test('reloadPlugins passes through the SDK\'s refreshed components', async () => {
  registry._reset();
  const reloadPluginsResult = { commands: [], agents: [], plugins: [{ name: 'formatter', source: 'anthropic-tools' }], mcpServers: [], error_count: 0 };
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl: fakeStartSession({ reloadPluginsResult }) });
  const result = await registry.reloadPlugins(row.id);
  assert.deepEqual(result, reloadPluginsResult);
});

// Task list reconstruction (TaskCreate/TaskUpdate/TaskList tool calls) -
// there's no SDK query for this, so it's rebuilt purely from watching the
// same tool_use/tool_result messages already flowing through handleMessage.
// A TaskCreate/TaskUpdate/TaskList call is always: an assistant message
// with a tool_use block, followed by a user message with the matching
// tool_result (tool_use_id) - these tests emit both, in that order, same as
// the real SDK would.
function emitToolUse(startSessionImpl, id, name, input) {
  startSessionImpl.emitMessage({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
  });
}
function emitToolResult(startSessionImpl, toolUseId, output, { isError = false } = {}) {
  startSessionImpl.emitMessage({
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, is_error: isError, content: JSON.stringify(output) }] },
  });
}
// Mirrors the real CLI wire shape for Task* results (confirmed by pulling
// the literal template strings and the message serializer out of the
// installed claude-agent-sdk CLI binary): `content` is always a
// human-readable summary string ("Task #1 created successfully: <subject>"),
// never JSON - the structured payload applyTaskOp actually needs rides on
// the sibling `tool_use_result` (snake_case) field of the 'user' message
// instead. `toolUseResult` (camelCase) is only the persisted-JSONL field
// name, never what's on the live wire - a prior version of this fixture used
// camelCase here, which matched the transcript format but not the stream the
// production code actually reads, so it exercised a path real sessions never
// hit and let the field-name bug through untested. emitToolResult above
// (JSON.stringify'd into `content`) does NOT match this and only exercises
// the fallback path.
function emitRealToolResult(startSessionImpl, toolUseId, summaryText, toolUseResult, { isError = false } = {}) {
  startSessionImpl.emitMessage({
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, is_error: isError, content: summaryText }] },
    tool_use_result: toolUseResult,
  });
}

test('todo_write resyncs the task list from its input', () => {
  registry._reset();
  const startSessionImpl = fakeStartSession();
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl });
  const ws = fakeWs();
  registry.attachClient(row.id, ws);
  emitToolUse(startSessionImpl, 'td1', 'todo_write', {
    todos: [
      { id: 'a', content: 'Write tests', status: 'in_progress' },
      { id: 'b', content: 'Ship it', status: 'pending' },
    ],
  });
  emitToolResult(startSessionImpl, 'td1', { ok: true });
  const last = ws.sent.filter((m) => m.type === 'cockpit:tasks').at(-1);
  assert.equal(last.tasks.length, 2);
  assert.equal(last.tasks.find((t) => t.id === 'a').status, 'in_progress');
  assert.equal(last.tasks.find((t) => t.id === 'b').subject, 'Ship it');
});

test('attachClient sends an empty cockpit:tasks snapshot before any task activity', () => {
  registry._reset();
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl: fakeStartSession() });
  const ws = fakeWs();
  registry.attachClient(row.id, ws);

  const tasksMsg = ws.sent.find((m) => m.type === 'cockpit:tasks');
  assert.ok(tasksMsg);
  assert.deepEqual(tasksMsg.tasks, []);
});

test('TaskCreate broadcasts the new task once its tool_result confirms the id', () => {
  registry._reset();
  const startSessionImpl = fakeStartSession();
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl });
  const ws = fakeWs();
  registry.attachClient(row.id, ws);
  ws.sent = [];

  emitToolUse(startSessionImpl, 'tu-1', 'TaskCreate', { subject: 'Write tests' });
  assert.equal(ws.sent.filter((m) => m.type === 'cockpit:tasks').length, 0, 'no broadcast until the result lands');

  emitToolResult(startSessionImpl, 'tu-1', { task: { id: 'task-1', subject: 'Write tests' } });

  const last = ws.sent.filter((m) => m.type === 'cockpit:tasks').at(-1);
  assert.ok(last);
  assert.deepEqual(last.tasks, [{ id: 'task-1', subject: 'Write tests', status: 'pending', owner: null, blockedBy: [] }]);
});

test('TaskCreate clears a fully-completed prior task list before adding the new task', () => {
  registry._reset();
  const startSessionImpl = fakeStartSession();
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl });
  const ws = fakeWs();
  registry.attachClient(row.id, ws);

  // First batch: created, then completed.
  emitToolUse(startSessionImpl, 'tu-1', 'TaskCreate', { subject: 'Old batch task' });
  emitToolResult(startSessionImpl, 'tu-1', { task: { id: 'task-1', subject: 'Old batch task' } });
  emitToolUse(startSessionImpl, 'tu-2', 'TaskUpdate', { taskId: 'task-1', status: 'completed' });
  emitToolResult(startSessionImpl, 'tu-2', { success: true, taskId: 'task-1', updatedFields: ['status'] });

  let last = ws.sent.filter((m) => m.type === 'cockpit:tasks').at(-1);
  assert.deepEqual(last.tasks.map((t) => t.id), ['task-1']);

  // Second batch starts - the old, fully-completed task should be dropped,
  // not accumulated alongside the new one.
  emitToolUse(startSessionImpl, 'tu-3', 'TaskCreate', { subject: 'New batch task' });
  emitToolResult(startSessionImpl, 'tu-3', { task: { id: 'task-2', subject: 'New batch task' } });

  last = ws.sent.filter((m) => m.type === 'cockpit:tasks').at(-1);
  assert.deepEqual(last.tasks, [{ id: 'task-2', subject: 'New batch task', status: 'pending', owner: null, blockedBy: [] }]);
});

test('TaskCreate leaves an in-progress prior task list alone', () => {
  registry._reset();
  const startSessionImpl = fakeStartSession();
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl });
  const ws = fakeWs();
  registry.attachClient(row.id, ws);

  emitToolUse(startSessionImpl, 'tu-1', 'TaskCreate', { subject: 'Still going' });
  emitToolResult(startSessionImpl, 'tu-1', { task: { id: 'task-1', subject: 'Still going' } });
  emitToolUse(startSessionImpl, 'tu-2', 'TaskUpdate', { taskId: 'task-1', status: 'in_progress' });
  emitToolResult(startSessionImpl, 'tu-2', { success: true, taskId: 'task-1', updatedFields: ['status'] });

  emitToolUse(startSessionImpl, 'tu-3', 'TaskCreate', { subject: 'Second task, same batch' });
  emitToolResult(startSessionImpl, 'tu-3', { task: { id: 'task-2', subject: 'Second task, same batch' } });

  const last = ws.sent.filter((m) => m.type === 'cockpit:tasks').at(-1);
  assert.deepEqual(last.tasks.map((t) => t.id).sort(), ['task-1', 'task-2']);
});

test('TaskCreate is picked up from the real CLI wire shape (plain-text content, structured tool_use_result)', () => {
  registry._reset();
  const startSessionImpl = fakeStartSession();
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl });
  const ws = fakeWs();
  registry.attachClient(row.id, ws);
  ws.sent = [];

  emitToolUse(startSessionImpl, 'tu-1', 'TaskCreate', { subject: 'Write tests' });
  emitRealToolResult(startSessionImpl, 'tu-1', 'Task #task-1 created successfully: Write tests', { task: { id: 'task-1', subject: 'Write tests' } });

  const last = ws.sent.filter((m) => m.type === 'cockpit:tasks').at(-1);
  assert.ok(last, 'toolUseResult must be read even though content is plain text, not JSON');
  assert.deepEqual(last.tasks, [{ id: 'task-1', subject: 'Write tests', status: 'pending', owner: null, blockedBy: [] }]);
});

test('TaskUpdate applies the tool_use input\'s new values, not the result payload', () => {
  registry._reset();
  const startSessionImpl = fakeStartSession();
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl });
  const ws = fakeWs();
  registry.attachClient(row.id, ws);

  emitToolUse(startSessionImpl, 'tu-1', 'TaskCreate', { subject: 'Write tests' });
  emitToolResult(startSessionImpl, 'tu-1', { task: { id: 'task-1', subject: 'Write tests' } });

  emitToolUse(startSessionImpl, 'tu-2', 'TaskUpdate', { taskId: 'task-1', status: 'in_progress', owner: 'agent-a' });
  // TaskUpdateOutput deliberately omits the new field values (only
  // updatedFields, the names) - applyTaskOp has to read them from the
  // tool_use input above, not from this result.
  emitToolResult(startSessionImpl, 'tu-2', { success: true, taskId: 'task-1', updatedFields: ['status', 'owner'] });

  const last = ws.sent.filter((m) => m.type === 'cockpit:tasks').at(-1);
  assert.deepEqual(last.tasks, [{ id: 'task-1', subject: 'Write tests', status: 'in_progress', owner: 'agent-a', blockedBy: [] }]);
});

test('TaskUpdate with status "deleted" removes the task', () => {
  registry._reset();
  const startSessionImpl = fakeStartSession();
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl });
  const ws = fakeWs();
  registry.attachClient(row.id, ws);

  emitToolUse(startSessionImpl, 'tu-1', 'TaskCreate', { subject: 'Scrap this' });
  emitToolResult(startSessionImpl, 'tu-1', { task: { id: 'task-1', subject: 'Scrap this' } });

  emitToolUse(startSessionImpl, 'tu-2', 'TaskUpdate', { taskId: 'task-1', status: 'deleted' });
  emitToolResult(startSessionImpl, 'tu-2', { success: true, taskId: 'task-1', updatedFields: ['status'] });

  const last = ws.sent.filter((m) => m.type === 'cockpit:tasks').at(-1);
  assert.deepEqual(last.tasks, []);
});

test('a failed TaskUpdate (is_error) leaves the task state untouched', () => {
  registry._reset();
  const startSessionImpl = fakeStartSession();
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl });
  const ws = fakeWs();
  registry.attachClient(row.id, ws);

  emitToolUse(startSessionImpl, 'tu-1', 'TaskCreate', { subject: 'Original' });
  emitToolResult(startSessionImpl, 'tu-1', { task: { id: 'task-1', subject: 'Original' } });
  ws.sent = [];

  emitToolUse(startSessionImpl, 'tu-2', 'TaskUpdate', { taskId: 'task-1', status: 'completed' });
  emitToolResult(startSessionImpl, 'tu-2', { success: false, taskId: 'task-1', error: 'boom' }, { isError: true });

  assert.equal(ws.sent.filter((m) => m.type === 'cockpit:tasks').length, 0, 'a failed update should not broadcast a change');
});

test('TaskList result fully resyncs the task list, including dropping a task that no longer appears (deleted elsewhere)', () => {
  registry._reset();
  const startSessionImpl = fakeStartSession();
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl });
  const ws = fakeWs();
  registry.attachClient(row.id, ws);

  emitToolUse(startSessionImpl, 'tu-1', 'TaskCreate', { subject: 'Stale task' });
  emitToolResult(startSessionImpl, 'tu-1', { task: { id: 'task-1', subject: 'Stale task' } });

  emitToolUse(startSessionImpl, 'tu-2', 'TaskList', {});
  emitToolResult(startSessionImpl, 'tu-2', {
    tasks: [{ id: 'task-2', subject: 'Fresh from resync', status: 'in_progress', owner: null, blockedBy: ['task-3'] }],
  });

  const last = ws.sent.filter((m) => m.type === 'cockpit:tasks').at(-1);
  assert.deepEqual(last.tasks, [{ id: 'task-2', subject: 'Fresh from resync', status: 'in_progress', owner: null, blockedBy: ['task-3'] }]);
});

// B10: a resumed session's replayed history is only ever appendEvent'd
// straight into the event log for display (createSession's `tail` loop) -
// it never went through handleMessage, so a TaskCreate/TaskUpdate from
// before the current browser attach used to leave row.tasks empty and the
// toggle button never appeared, even though the calls are right there in
// the transcript. createSession must reconstruct row.tasks from the full
// `history` it's handed, same as it reconstructs turnIndexOffset.
test('resuming a session seeds row.tasks from history, not just live tool calls', () => {
  registry._reset();
  const history = [
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu-1', name: 'TaskCreate', input: { subject: 'From before this attach' } }] } },
    {
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-1', is_error: false, content: 'Task #task-1 created successfully: From before this attach' }] },
      toolUseResult: { task: { id: 'task-1', subject: 'From before this attach' } },
    },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu-2', name: 'TaskUpdate', input: { taskId: 'task-1', status: 'completed' } }] } },
    {
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-2', is_error: false, content: 'Updated task #task-1 status' }] },
      toolUseResult: { success: true, taskId: 'task-1', updatedFields: ['status'] },
    },
  ];

  const row = registry.createSession({ cwd: '/tmp', resume: 'some-claude-session-id', history, startSessionImpl: fakeStartSession() });
  const ws = fakeWs();
  registry.attachClient(row.id, ws);

  const tasksMsg = ws.sent.find((m) => m.type === 'cockpit:tasks');
  assert.ok(tasksMsg, 'attachClient must send a cockpit:tasks snapshot even for a resumed session');
  assert.deepEqual(tasksMsg.tasks, [{ id: 'task-1', subject: 'From before this attach', status: 'completed', owner: null, blockedBy: [] }]);
});

// Same B10 shape as the task-seeding test above, for usage: a resumed
// session's replayed history used to leave row.usageAcc at zero and every
// historical message's _usageInfo unset, so the header's running cost total
// under-reported and turn-chart.js's cost graph showed no bars for anything
// before the current attach - reported as "the cost graph is not updated"
// on resume.
test('resuming a session seeds usage totals and per-message _usageInfo from history, not just live messages', () => {
  registry._reset();
  const history = [
    { type: 'assistant', message: { model: 'claude-sonnet-5', usage: { input_tokens: 1000, output_tokens: 500 } } },
  ];

  const row = registry.createSession({ cwd: '/tmp', resume: 'some-claude-session-id', history, startSessionImpl: fakeStartSession() });
  const ws = fakeWs();
  registry.attachClient(row.id, ws);

  const usageMsg = ws.sent.find((m) => m.type === 'cockpit:usage');
  assert.ok(usageMsg, 'attachClient must send a cockpit:usage snapshot even for a resumed session');
  assert.equal(usageMsg.usage.inputTokens, 1000);
  assert.equal(usageMsg.usage.outputTokens, 500);
  assert.ok(usageMsg.usage.costUsd > 0);

  // The replayed sdk:message itself must carry _usageInfo too, or the client
  // never calls turnChart.addPoint for it (app.js's hasUsagePoint check) -
  // the header total being right isn't enough on its own to fix the graph.
  const replayed = ws.sent.find((m) => m.type === 'sdk:message');
  assert.ok(replayed, 'the tail must still be replayed to a fresh attach');
  assert.ok(replayed.message._usageInfo, 'the replayed message must carry the same _usageInfo a live message would get');
  assert.equal(replayed.message._usageInfo.inputTokens, 1000);
});

// Regression test for the TOCTOU fix found in review: registry.createSession
// and registry.setSessionName are now the authoritative, synchronous
// uniqueness gate (server.js's own pre-checks are fast-fail only).
test('createSession and setSessionName throw ERR_NAME_TAKEN synchronously on a same-cwd name collision', async () => {
  registry._reset();
  registry.createSession({ cwd: '/tmp/proj', name: 'Grok', startSessionImpl: fakeStartSession() });

  assert.throws(
    () => registry.createSession({ cwd: '/tmp/proj', name: 'grok', startSessionImpl: fakeStartSession() }),
    (err) => err.code === 'ERR_NAME_TAKEN',
  );

  const other = registry.createSession({ cwd: '/tmp/proj', name: 'Claude', startSessionImpl: fakeStartSession() });
  await assert.rejects(
    () => registry.setSessionName(other.id, 'GROK'),
    (err) => err.code === 'ERR_NAME_TAKEN',
  );
});

// Review finding: handleError used to leave scheduleAutoContinue's timer
// armed. If a rate-limit hit had armed it before the CLI died, the timer
// fired later, pushTurn'd 'Continue' into a now-dead handle, and broadcast
// a live-looking 'running' state for an errored session - a ghost turn
// with nothing behind it. handleError must clear the timer synchronously,
// same as closeSession already does.
test('a crash after a rate-limit hit disarms auto-continue instead of resurrecting the session later', async () => {
  registry._reset();
  const impl = fakeStartSession();
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl: impl });

  // Arm auto-continue on a rate limit due to resolve very soon.
  row.rateLimitHit = { resetsAt: Date.now() + 10, rateLimitType: 'session_limit_text' };
  await registry.setAutoContinue(row.id, true);
  assert.equal(row.autoContinueTimer !== null, true);

  // CLI dies before the timer fires.
  impl.emitError(new Error('CLI crashed'));
  assert.equal(row.state, 'error');
  assert.equal(row.autoContinueTimer, null);

  const inputsBefore = (impl.allInputs || []).length;
  // Wait past the original resetsAt - if the timer had survived, its
  // callback would have pushTurn'd 'Continue' by now.
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.equal((impl.allInputs || []).length, inputsBefore);
  assert.equal(row.state, 'error');
});

test('setSessionRemovedListener fires with reason "closed" for an explicit close', () => {
  registry._reset();
  const seen = [];
  registry.setSessionRemovedListener((e) => seen.push(e));
  try {
    const row = registry.createSession({ cwd: '/tmp', startSessionImpl: fakeStartSession() });
    registry.closeSession(row.id);
    assert.deepEqual(seen, [{ id: row.id, reason: 'closed' }]);
    // Already gone - a second close must not fire it again.
    registry.closeSession(row.id);
    assert.equal(seen.length, 1);
  } finally {
    registry._reset();
  }
});

test('setSessionRemovedListener fires with reason "closed" when the handle ends on its own', () => {
  registry._reset();
  const seen = [];
  registry.setSessionRemovedListener((e) => seen.push(e));
  try {
    const impl = fakeStartSession();
    const row = registry.createSession({ cwd: '/tmp', startSessionImpl: impl });
    impl.emitState('closed');
    assert.deepEqual(seen, [{ id: row.id, reason: 'closed' }]);
  } finally {
    registry._reset();
  }
});

test('setSessionRemovedListener fires once with reason "error" for a crash', () => {
  registry._reset();
  const seen = [];
  registry.setSessionRemovedListener((e) => seen.push(e));
  try {
    // emitError mirrors production: onStateChange('error') then onError.
    const impl = fakeStartSession();
    const row = registry.createSession({ cwd: '/tmp', name: 'A', startSessionImpl: impl });
    impl.emitError(new Error('CLI died'));
    assert.deepEqual(seen, [{ id: row.id, reason: 'error' }]);
  } finally {
    registry._reset();
  }
});

test('a throwing session-removed listener does not break session teardown', () => {
  registry._reset();
  registry.setSessionRemovedListener(() => { throw new Error('listener blew up'); });
  try {
    const row = registry.createSession({ cwd: '/tmp', startSessionImpl: fakeStartSession() });
    assert.equal(registry.closeSession(row.id), true);
    assert.equal(registry.get(row.id), undefined);
  } finally {
    registry._reset();
  }
});

test('_reset clears the session-removed listener so test files cannot leak one', () => {
  registry._reset();
  const seen = [];
  registry.setSessionRemovedListener((e) => seen.push(e));
  registry._reset();
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl: fakeStartSession() });
  registry.closeSession(row.id);
  assert.deepEqual(seen, []);
  registry._reset();
});

test('setApprovalInterceptor resolves a request before the row or any client ever sees it', () => {
  registry._reset();
  const seen = [];
  registry.setApprovalInterceptor(({ row, request }) => {
    seen.push({ id: row.id, toolName: request.toolName });
    return { behavior: 'allow', updatedInput: { answered: true } };
  });
  try {
    const impl = fakeStartSession();
    const row = registry.createSession({ cwd: '/tmp', startSessionImpl: impl });
    const ws = fakeWs();
    registry.attachClient(row.id, ws);
    ws.sent.length = 0;

    const decision = impl.emitApprovalRequest({ questions: [] });

    assert.equal(seen.length, 1);
    assert.equal(row.pendingApprovals.length, 0, 'never pushed - the bell must not flicker');
    assert.equal(ws.sent.some((m) => m.type === 'cockpit:approval-request'), false, 'never broadcast');
    return decision.then((d) => assert.deepEqual(d, { behavior: 'allow', updatedInput: { answered: true } }));
  } finally {
    registry._reset();
  }
});

test('an interceptor returning null falls through to today\'s behavior unchanged', () => {
  registry._reset();
  registry.setApprovalInterceptor(() => null);
  try {
    const impl = fakeStartSession();
    const row = registry.createSession({ cwd: '/tmp', startSessionImpl: impl });
    const ws = fakeWs();
    registry.attachClient(row.id, ws);
    ws.sent.length = 0;

    impl.emitApprovalRequest({});

    assert.equal(row.pendingApprovals.length, 1);
    assert.equal(ws.sent.filter((m) => m.type === 'cockpit:approval-request').length, 1);
  } finally {
    registry._reset();
  }
});

test('a throwing interceptor falls through rather than stranding the tool call', () => {
  registry._reset();
  registry.setApprovalInterceptor(() => { throw new Error('interceptor blew up'); });
  try {
    const impl = fakeStartSession();
    const row = registry.createSession({ cwd: '/tmp', startSessionImpl: impl });
    impl.emitApprovalRequest({});
    assert.equal(row.pendingApprovals.length, 1);
  } finally {
    registry._reset();
  }
});

test('final fix wave, item 4: an interceptor decision arriving before row.handle is set falls through to a human instead of being dropped', () => {
  registry._reset();
  registry.setApprovalInterceptor(() => ({ behavior: 'allow' }));
  try {
    // row.handle is only assigned once startSessionImpl RETURNS
    // (session-registry.js's createSession) - calling onApprovalRequest
    // synchronously from inside startSessionImpl itself, before returning
    // the handle, reproduces that brief window for real rather than faking
    // row.handle = null after the fact.
    const startSessionImpl = (opts) => {
      opts.onApprovalRequest({ requestId: 'req-early', toolName: 'ExitPlanMode', input: {}, title: 'Exit plan mode?' });
      return { resolveApproval: () => { throw new Error('must not be called - handle was still null'); } };
    };
    const row = registry.createSession({ cwd: '/tmp', startSessionImpl });

    assert.equal(row.pendingApprovals.length, 1, 'falls through to the pending-approvals queue rather than dropping the request');
    assert.equal(row.pendingApprovals[0].requestId, 'req-early');
  } finally {
    registry._reset();
  }
});

test('addApprovalInterceptor: first non-null decision wins, in registration order', async () => {
  registry._reset();
  try {
    const calls = [];
    registry.addApprovalInterceptor(() => { calls.push('a'); return null; });
    registry.addApprovalInterceptor(() => { calls.push('b'); return { behavior: 'deny', message: 'from b' }; });
    registry.addApprovalInterceptor(() => { calls.push('c'); return { behavior: 'allow' }; });
    const impl = fakeStartSession();
    const row = registry.createSession({ cwd: '/tmp', startSessionImpl: impl });
    const ws = fakeWs(); registry.attachClient(row.id, ws); ws.sent.length = 0;
    const decision = impl.emitApprovalRequest({});
    assert.deepEqual(calls, ['a', 'b']);
    assert.equal(row.pendingApprovals.length, 0);
    assert.equal(ws.sent.some((m) => m.type === 'cockpit:approval-request'), false);
    assert.deepEqual(await decision, { behavior: 'deny', message: 'from b' });
  } finally { registry._reset(); }
});

test('approval falls through when every interceptor returns null', () => {
  registry._reset();
  try {
    registry.addApprovalInterceptor(() => null);
    registry.setApprovalInterceptor(() => null);
    const impl = fakeStartSession();
    const row = registry.createSession({ cwd: '/tmp', startSessionImpl: impl });
    const ws = fakeWs(); registry.attachClient(row.id, ws); ws.sent.length = 0;
    impl.emitApprovalRequest({});
    assert.equal(row.pendingApprovals.length, 1);
    assert.equal(ws.sent.filter((m) => m.type === 'cockpit:approval-request').length, 1);
  } finally { registry._reset(); }
});

test('a throwing interceptor does not block later interceptors', async () => {
  registry._reset();
  try {
    registry.addApprovalInterceptor(() => { throw new Error('boom'); });
    registry.addApprovalInterceptor(() => ({ behavior: 'deny', message: 'second' }));
    const impl = fakeStartSession();
    const row = registry.createSession({ cwd: '/tmp', startSessionImpl: impl });
    const decision = impl.emitApprovalRequest({});
    assert.equal(row.pendingApprovals.length, 0);
    assert.deepEqual(await decision, { behavior: 'deny', message: 'second' });
  } finally { registry._reset(); }
});

test('setApprovalInterceptor replaces only the legacy slot', () => {
  registry._reset();
  try {
    const seen = [];
    registry.addApprovalInterceptor(() => { seen.push('added'); return null; });
    registry.setApprovalInterceptor(() => { seen.push('legacy-1'); return null; });
    registry.setApprovalInterceptor(() => { seen.push('legacy-2'); return null; });
    const impl = fakeStartSession();
    registry.createSession({ cwd: '/tmp', startSessionImpl: impl });
    impl.emitApprovalRequest({});
    assert.deepEqual(seen, ['added', 'legacy-2']);
    registry.setApprovalInterceptor(null);
    seen.length = 0;
    impl.emitApprovalRequest({});
    assert.deepEqual(seen, ['added']);
  } finally { registry._reset(); }
});

test('the same function via add and set is two independent registrations', () => {
  registry._reset();
  try {
    let count = 0;
    const fn = () => { count += 1; return null; };
    const off = registry.addApprovalInterceptor(fn);
    registry.setApprovalInterceptor(fn);
    const impl = fakeStartSession();
    registry.createSession({ cwd: '/tmp', startSessionImpl: impl });
    impl.emitApprovalRequest({});
    assert.equal(count, 2);
    registry.setApprovalInterceptor(null);
    impl.emitApprovalRequest({});
    assert.equal(count, 3);
    off();
    impl.emitApprovalRequest({});
    assert.equal(count, 3);
  } finally { registry._reset(); }
});

test('duplicate add registrations unsubscribe independently', () => {
  registry._reset();
  try {
    const seen = [];
    const fn = (e) => seen.push(e.reason);
    const off1 = registry.addSessionRemovedListener(fn);
    registry.addSessionRemovedListener(fn);
    off1();
    const row = registry.createSession({ cwd: '/tmp', startSessionImpl: fakeStartSession() });
    registry.closeSession(row.id);
    assert.deepEqual(seen, ['closed']);
  } finally { registry._reset(); }
});

test('removed listeners: every listener fires; a throwing one does not block later ones', () => {
  registry._reset();
  try {
    const seen = [];
    registry.addSessionRemovedListener(() => { throw new Error('boom'); });
    registry.addSessionRemovedListener((e) => seen.push(['added', e.reason]));
    registry.setSessionRemovedListener((e) => seen.push(['legacy', e.reason]));
    const row = registry.createSession({ cwd: '/tmp', startSessionImpl: fakeStartSession() });
    registry.closeSession(row.id);
    assert.deepEqual(seen, [['added', 'closed'], ['legacy', 'closed']]);
  } finally { registry._reset(); }
});

test('unsubscribe is idempotent and safe during dispatch', () => {
  registry._reset();
  try {
    const seen = [];
    let off2;
    registry.addSessionRemovedListener(() => { seen.push(1); off2(); });
    off2 = registry.addSessionRemovedListener(() => seen.push(2));
    const row = registry.createSession({ cwd: '/tmp', startSessionImpl: fakeStartSession() });
    registry.closeSession(row.id);
    off2();
    const row2 = registry.createSession({ cwd: '/tmp', startSessionImpl: fakeStartSession() });
    registry.closeSession(row2.id);
    assert.deepEqual(seen, [1, 2, 1]);
  } finally { registry._reset(); }
});

test('addRateLimitListener fires on a rejected rate_limit_event and on its clear', () => {
  registry._reset();
  try {
    const seen = [];
    registry.addRateLimitListener((e) => seen.push(e));
    const impl = fakeStartSession();
    const row = registry.createSession({ cwd: '/tmp', startSessionImpl: impl });
    impl.emitMessage({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1900000000, rateLimitType: 'five_hour' } });
    impl.emitMessage({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } });
    impl.emitMessage({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } });
    assert.deepEqual(seen, [
      { id: row.id, provider: row.provider, subscription: 'default', cwd: '/tmp', rateLimitHit: { resetsAt: 1900000000 * 1000 + 60_000, rateLimitType: 'five_hour' } }, // + AUTO_CONTINUE_BUFFER_MS
      { id: row.id, provider: row.provider, subscription: 'default', cwd: '/tmp', rateLimitHit: null },
    ]);
  } finally { registry._reset(); }
});

test('addRateLimitListener fires when a later successful non-Claude turn clears a provider error limit', async () => {
  registry._reset();
  try {
    const seen = [];
    registry.addRateLimitListener((e) => seen.push(e.rateLimitHit?.rateLimitType ?? null));
    const impl = fakeStartSession({ codexRateLimits: async () => ({}) });
    registry.createSession({ cwd: '/tmp', provider: 'codex', startSessionImpl: impl });
    impl.emitMessage({ type: 'result', is_error: true, codex_error_info: 'usageLimitExceeded', error: 'limit' });
    impl.emitMessage({ type: 'result', is_error: false });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(seen, ['provider_error_text', null]);
  } finally { registry._reset(); }
});

test('addRateLimitListener fires on the session-limit text path', () => {
  registry._reset();
  try {
    const seen = [];
    registry.addRateLimitListener((e) => seen.push(e));
    const impl = fakeStartSession();
    registry.createSession({ cwd: '/tmp', startSessionImpl: impl });
    impl.emitMessage({ type: 'assistant', message: { content: [{ type: 'text', text: "You've hit your session limit · resets 2:10am (Europe/Paris)" }] } });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].rateLimitHit.rateLimitType, 'session_limit_text');
    assert.equal(typeof seen[0].rateLimitHit.resetsAt, 'number');
  } finally { registry._reset(); }
});

test('a throwing rate-limit listener does not break message handling', () => {
  registry._reset();
  try {
    registry.addRateLimitListener(() => { throw new Error('boom'); });
    const impl = fakeStartSession();
    const row = registry.createSession({ cwd: '/tmp', startSessionImpl: impl });
    const ws = fakeWs(); registry.attachClient(row.id, ws); ws.sent.length = 0;
    impl.emitMessage({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1900000000, rateLimitType: 'five_hour' } });
    assert.equal(row.rateLimitHit.rateLimitType, 'five_hour');
    assert.ok(ws.sent.length > 0, 'summary and message broadcasts still happen');
  } finally { registry._reset(); }
});

test('createSession forwards sdkOptions to the provider start function', () => {
  registry._reset();
  try {
    const impl = fakeStartSession();
    registry.createSession({ cwd: '/tmp', startSessionImpl: impl, sdkOptions: { maxTurns: 5 } });
    assert.deepEqual(impl.lastOpts.sdkOptions, { maxTurns: 5 });
  } finally { registry._reset(); }
});

test('createSession leaves no row behind when the start function throws', () => {
  registry._reset();
  try {
    const removed = [];
    registry.addSessionRemovedListener((e) => removed.push(e));
    assert.throws(() => registry.createSession({ cwd: '/tmp', startSessionImpl: () => { throw new Error('spawn failed'); } }), /spawn failed/);
    assert.equal(registry.list().length, 0);
    assert.deepEqual(removed, []);
  } finally { registry._reset(); }
});

// 2026-09-02 review, finding #1: production always calls
// onStateChange('error') immediately before onError(err) (session.js/
// grok-session.js/codex-session.js). setState used to reap the row on
// 'error' too, so by the time onError's handleError ran, sessions.get(id)
// already came back empty and silently skipped its cleanup - the crash
// still "worked" (row ends up gone, state was briefly 'error') but every
// connected client missed the cockpit:error broadcast and any in-flight
// turn tracking was never abandoned. fakeStartSession's emitError now fires
// both callbacks in production's order (test-helpers.mjs), so this would
// have failed before the setState fix.
test('a crash (onStateChange(\'error\') then onError) still broadcasts cockpit:error and reaps the row', () => {
  registry._reset();
  const impl = fakeStartSession();
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl: impl });
  const ws = fakeWs();
  registry.attachClient(row.id, ws);
  ws.sent.length = 0; // drop the hello/replay noise from attach

  impl.emitError(new Error('CLI crashed'));

  const errorBroadcasts = ws.sent.filter((m) => m.type === 'cockpit:error');
  assert.equal(errorBroadcasts.length, 1, 'handleError must still run and broadcast cockpit:error');
  assert.match(errorBroadcasts[0].error, /CLI crashed/);
  assert.equal(registry.get(row.id), undefined, 'the row is still reaped once handleError has finished with it');
});

test('a crash broadcasts readable text without a stack trace, and explains an exhausted balance', () => {
  registry._reset();
  const impl = fakeStartSession();
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl: impl });
  const ws = fakeWs();
  registry.attachClient(row.id, ws);
  ws.sent.length = 0;

  const origError = console.error;
  console.error = () => {}; // handleError logs the stack for the operator
  try {
    impl.emitError(new Error('Internal error: API error (status 402 Payment Required): Grok Build usage balance exhausted'));
  } finally {
    console.error = origError;
  }

  const [broadcast] = ws.sent.filter((m) => m.type === 'cockpit:error');
  assert.match(broadcast.error, /usage balance is exhausted/i);
  assert.match(broadcast.error, /Grok Build usage balance exhausted/);
  assert.ok(!/\n\s+at /.test(broadcast.error), 'no stack frames reach the browser');
});

test('setState("closed") clears timers and fails pending delegations like closeSession', async () => {
  registry._reset();
  const originImpl = fakeStartSession();
  const origin = registry.createSession({ cwd: '/tmp/proj', name: 'Origin', startSessionImpl: originImpl });
  const targetImpl = fakeStartSession();
  const target = registry.createSession({ cwd: '/tmp/proj', name: 'Target', startSessionImpl: targetImpl });

  registry.delegateTask(origin.id, 'Target', 'do work');
  target.rateLimitHit = { resetsAt: Date.now() + 60_000, rateLimitType: 'session_limit_text' };
  await registry.setAutoContinue(target.id, true);
  target.chainWatchTimer = setInterval(() => {}, 60_000);

  // Two rapid usage chunks: first broadcasts immediately, second arms usageBroadcastTimer.
  const chunk = { type: 'assistant', message: { model: 'claude-sonnet-5', usage: { input_tokens: 10, output_tokens: 5 } } };
  targetImpl.emitMessage(chunk);
  targetImpl.emitMessage(chunk);
  assert.ok(target.autoContinueTimer);
  assert.ok(target.usageBroadcastTimer);

  targetImpl.emitState('closed');

  assert.equal(target.autoContinueTimer, null);
  assert.equal(target.chainWatchTimer, null);
  assert.equal(target.usageBroadcastTimer, null);
  assert.equal(registry.get(target.id), undefined);
  assert.match(originImpl.lastInput, /ERROR: the target session was closed before it replied/);
});

test('scheduleAutoContinue guards against closed/removed rows and catches pushTurn errors', async (t) => {
  registry._reset();
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });

  const impl1 = fakeStartSession();
  const row1 = registry.createSession({ cwd: '/tmp', startSessionImpl: impl1 });
  row1.rateLimitHit = { resetsAt: Date.now() + 1000, rateLimitType: 'session_limit_text' };
  await registry.setAutoContinue(row1.id, true);
  row1.state = 'closed';
  t.mock.timers.tick(1000);
  assert.equal(impl1.allInputs, undefined, 'closed row must not receive Continue');

  const impl2 = fakeStartSession();
  const row2 = registry.createSession({ cwd: '/tmp', startSessionImpl: impl2 });
  row2.rateLimitHit = { resetsAt: Date.now() + 1000, rateLimitType: 'session_limit_text' };
  await registry.setAutoContinue(row2.id, true);
  row2.handle.pushInput = () => { throw new Error('session closed'); };

  const logged = [];
  const origError = console.error;
  console.error = (...args) => logged.push(args.join(' '));
  try {
    t.mock.timers.tick(1000);
  } finally {
    console.error = origError;
  }
  assert.ok(logged.some((line) => line.includes('auto-continue pushTurn failed')), 'pushTurn error should be caught and logged');
});

test('broadcast and attachClient isolate broken ws.send so sibling tabs still receive payloads', () => {
  registry._reset();
  const impl = fakeStartSession();
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl: impl });

  const broken = {
    OPEN: 1,
    readyState: 1,
    send() { throw new Error('EPIPE'); },
  };
  const healthy = fakeWs();

  registry.attachClient(row.id, broken);
  registry.attachClient(row.id, healthy);
  healthy.sent.length = 0;

  impl.emitMessage({ type: 'assistant', message: { content: [{ type: 'text', text: 'hello' }] } });
  assert.equal(healthy.sent.filter((m) => m.type === 'sdk:message').length, 1);
});

test('server ws upgrade catches malformed req.url and returns 400, and ws message guards null/primitives and broken ws.send', async () => {
  registry._reset();
  process.env.COCKPIT_OPERATOR_TOKEN = process.env.COCKPIT_OPERATOR_TOKEN || 'test-operator-token-16plus';
  const { Duplex } = await import('node:stream');
  const { server, PORT } = await import('../src/server.js');
  const { getOperatorToken } = await import('../src/operator-auth.js');

  // Bug 1: malformed req.url during upgrade
  const badWrites = [];
  let badDestroyed = false;
  server.emit('upgrade', {
    headers: { host: `127.0.0.1:${PORT}`, origin: `http://127.0.0.1:${PORT}` },
    url: 'http://[invalid',
  }, {
    write(chunk) { badWrites.push(String(chunk)); },
    destroy() { badDestroyed = true; },
  }, Buffer.alloc(0));
  assert.equal(badWrites.join(''), 'HTTP/1.1 400 Bad Request\r\n\r\n');
  assert.equal(badDestroyed, true);

  // Bugs 2 & 3: in-memory ws connection through server.emit('upgrade', ...)
  const row = registry.createSession({ cwd: '/tmp', name: 'WsTest', startSessionImpl: fakeStartSession() });
  const serverOutput = [];
  const socket = new Duplex({
    read() {},
    write(chunk, _enc, cb) {
      serverOutput.push(Buffer.from(chunk));
      cb();
    },
  });
  socket.setTimeout = () => {};
  socket.setNoDelay = () => {};
  socket.remoteAddress = '127.0.0.1';

  const op = encodeURIComponent(getOperatorToken());
  const tok = encodeURIComponent(row.token);
  server.emit('upgrade', {
    method: 'GET',
    headers: {
      host: `127.0.0.1:${PORT}`,
      origin: `http://127.0.0.1:${PORT}`,
      upgrade: 'websocket',
      connection: 'Upgrade',
      'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
      'sec-websocket-version': '13',
    },
    url: `/ws?id=${row.id}&token=${tok}&op=${op}`,
  }, socket, Buffer.alloc(0));

  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(row.clients.size, 1);
  const ws = [...row.clients][0];

  const wsTextFrame = (text) => {
    const payload = Buffer.from(text, 'utf8');
    const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
    const masked = Buffer.alloc(payload.length);
    for (let i = 0; i < payload.length; i += 1) masked[i] = payload[i] ^ mask[i % 4];
    const header = payload.length < 126
      ? Buffer.from([0x81, 0x80 | payload.length])
      : Buffer.from([0x81, 0x80 | 126, payload.length >> 8, payload.length & 0xff]);
    return Buffer.concat([header, mask, masked]);
  };

  // Bug 2: JSON null and primitive messages must not crash ws.on('message')
  socket.push(wsTextFrame('null'));
  socket.push(wsTextFrame('42'));
  socket.push(wsTextFrame('"hello"'));
  socket.push(wsTextFrame(JSON.stringify({ type: 'delegate', targetName: 'MissingTarget', text: 'ping' })));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.match(Buffer.concat(serverOutput).toString('utf8'), /cockpit:delegate-error/);

  // Bug 3: broken/closed ws.send on delegate-error must not throw
  ws.send = () => { throw new Error('broken socket'); };
  socket.push(wsTextFrame(JSON.stringify({ type: 'delegate', targetName: 'MissingTarget', text: 'ping2' })));
  await new Promise((resolve) => setTimeout(resolve, 10));

  let closedSendCalls = 0;
  Object.defineProperty(ws, 'readyState', { value: 3, configurable: true });
  ws.send = () => { closedSendCalls += 1; };
  socket.push(wsTextFrame(JSON.stringify({ type: 'delegate', targetName: 'MissingTarget', text: 'ping3' })));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(closedSendCalls, 0);

  socket.destroy();
});


test('reconnectMcpServer rejects cleanly when provider query lacks reconnectMcpServer', async () => {
  registry._reset();
  const impl = fakeStartSession();
  const customStart = (opts) => {
    const handle = impl(opts);
    delete handle.query.reconnectMcpServer;
    return handle;
  };
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl: customStart });
  await assert.rejects(() => registry.reconnectMcpServer(row.id, 'my-server'), /not supported/);
});

test('createSession cleans up sessions map and skips accountUsageCache subscription on sync startup failure', async () => {
  registry._reset();
  const { accountUsageCache } = await import('../src/account-usage-cache.js');

  assert.throws(() => registry.createSession({
    cwd: '/tmp',
    startSessionImpl: () => { throw new Error('spawn failed'); },
  }), /spawn failed/);
  assert.deepEqual(registry.list(), []);

  let readerCalls = 0;
  const row = registry.createSession({
    cwd: '/tmp',
    startSessionImpl: (opts) => {
      opts.onError(new Error('immediate startup error'));
      return {
        close: () => {},
        query: {
          usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: () => { readerCalls += 1; return {}; },
        },
      };
    },
  });
  assert.equal(registry.get(row.id), undefined);
  assert.equal(row.unsubscribeAccountLimits, null);
  await assert.rejects(() => accountUsageCache.fetch('claude:default', () => { throw new Error('no active reader'); }), /no active reader/);
  assert.equal(readerCalls, 0);
});

test('loadEarlierHistory excludes live turns appended after resume and guards concurrent calls', async () => {
  registry._reset();
  const big = (label) => ({ type: 'user', message: { role: 'user', content: label + 'x'.repeat(6_000_000) } });
  const initialHistory = [
    big('old1:'),
    big('old2:'),
    { type: 'user', message: { role: 'user', content: 'tail' } },
  ];
  const impl = fakeStartSession();
  const row = registry.createSession({
    cwd: '/tmp',
    resume: 'sess-live',
    history: initialHistory,
    startSessionImpl: impl,
  });

  // Simulate live turns written to disk after resume.
  const onDisk = [
    ...initialHistory,
    { type: 'user', message: { role: 'user', content: 'live-user' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'live-assistant' }] } },
  ];

  let calls = 0;
  let releaseFirst;
  const slowFetch = async () => {
    calls += 1;
    if (calls === 1) await new Promise((resolve) => { releaseFirst = resolve; });
    return onDisk;
  };

  const p1 = registry.loadEarlierHistory(row.id, slowFetch);
  const p2 = registry.loadEarlierHistory(row.id, slowFetch);
  await new Promise((resolve) => setTimeout(resolve, 10));
  releaseFirst();
  const [first, second] = await Promise.all([p1, p2]);

  assert.equal(first.length, 2);
  assert.ok(first[0].message.content.startsWith('old1:'));
  assert.ok(first[1].message.content.startsWith('old2:'));
  assert.deepEqual(second, []);
  assert.equal(registry.toSummary(row).hasEarlierHistory, false);
});

test('queryPassthrough ignores stale out-of-order patches and preserves newer values', async () => {
  registry._reset();
  let resolveFirst;
  let resolveSecond;
  let calls = 0;
  const impl = fakeStartSession();
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl: impl });
  row.handle.query.setModel = () => new Promise((resolve) => {
    calls += 1;
    if (calls === 1) resolveFirst = resolve;
    else resolveSecond = resolve;
  });
  const ws = fakeWs();
  registry.attachClient(row.id, ws);
  ws.sent.length = 0;

  const p1 = registry.setModel(row.id, 'model-stale');
  const p2 = registry.setModel(row.id, 'model-fresh');
  resolveSecond();
  await p2;
  assert.equal(row.model, 'model-fresh');

  resolveFirst();
  await p1;
  assert.equal(row.model, 'model-fresh');
  const stateBroadcasts = ws.sent.filter((m) => m.type === 'cockpit:state').map((m) => m.session.model);
  assert.deepEqual(stateBroadcasts, ['model-fresh']);

  // A failed later call must not block an earlier successful call.
  let resolveGood;
  let rejectBad;
  let round2 = 0;
  row.handle.query.setModel = () => new Promise((resolve, reject) => {
    round2 += 1;
    if (round2 === 1) resolveGood = resolve;
    else rejectBad = reject;
  });
  const goodPromise = registry.setModel(row.id, 'model-good');
  const badPromise = registry.setModel(row.id, 'model-bad');
  rejectBad(new Error('rejected'));
  resolveGood();
  await goodPromise;
  await assert.rejects(badPromise, /rejected/);
  assert.equal(row.model, 'model-good');
});

test('rate_limit_event adds AUTO_CONTINUE_BUFFER_MS to resetsAt', () => {
  registry._reset();
  const impl = fakeStartSession();
  const row = registry.createSession({ cwd: '/tmp', provider: 'claude', startSessionImpl: impl });
  const resetSec = 1_800_000_000;
  impl.emitMessage({
    type: 'rate_limit_event',
    rate_limit_info: { status: 'rejected', resetsAt: resetSec, rateLimitType: 'five_hour' },
  });
  assert.equal(row.rateLimitHit.resetsAt, resetSec * 1000 + 60_000);
});

test('scheduleAutoContinue keeps rateLimitHit when pushTurn throws or returns null', async (t) => {
  registry._reset();
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const origError = console.error;
  console.error = () => {};
  try {
    const impl = fakeStartSession();
    const row = registry.createSession({ cwd: '/tmp', provider: 'claude', autoContinue: true, startSessionImpl: impl });

    row.handle.pushInput = () => { throw new Error('queue error'); };
    row.rateLimitHit = { resetsAt: Date.now() + 100, rateLimitType: 'five_hour' };
    row.chainOffer = true;
    await registry.setAutoContinue(row.id, true);
    t.mock.timers.tick(100);
    assert.ok(row.rateLimitHit, 'rateLimitHit preserved after pushTurn throw');
    assert.equal(row.chainOffer, true, 'chainOffer preserved after pushTurn throw');

    row.handle.pushInput = () => null;
    await registry.setAutoContinue(row.id, true);
    t.mock.timers.tick(100);
    assert.ok(row.rateLimitHit, 'rateLimitHit preserved when pushInput returns null');
    assert.equal(row.chainOffer, true, 'chainOffer preserved when pushInput returns null');
  } finally {
    console.error = origError;
  }
});

test('pendingTaskOps and row.tasks are bounded against unbounded growth', () => {
  registry._reset();
  const impl = fakeStartSession();
  const row = registry.createSession({ cwd: '/tmp', startSessionImpl: impl });

  for (let i = 0; i < registry.MAX_PENDING_TASK_OPS + 25; i += 1) {
    emitToolUse(impl, `tu-${i}`, 'TaskCreate', { subject: `Task ${i}` });
  }
  assert.equal(row.pendingTaskOps.size, registry.MAX_PENDING_TASK_OPS);
  assert.equal(row.pendingTaskOps.has('tu-0'), false);
  assert.equal(row.pendingTaskOps.has(`tu-${registry.MAX_PENDING_TASK_OPS + 24}`), true);

  for (let i = 0; i < registry.MAX_TASKS + 25; i += 1) {
    const tuId = `create-${i}`;
    emitToolUse(impl, tuId, 'TaskCreate', { subject: `Item ${i}` });
    emitToolResult(impl, tuId, { task: { id: `task-${i}`, subject: `Item ${i}` } });
  }
  assert.equal(row.tasks.size, registry.MAX_TASKS);
  assert.equal(row.tasks.has('task-0'), false);
  assert.equal(row.tasks.has(`task-${registry.MAX_TASKS + 24}`), true);
});
