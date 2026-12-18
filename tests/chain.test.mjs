// Chain-on-rate-limit: the registry's trigger logic (ask / chain / present vs
// away / list order / no revisits / Grok-Codex detection) against a stubbed
// session, and chain.js's session start with stubbed deps. No CLI is spawned.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as registry from '../src/session-registry.js';
import * as presence from '../src/presence.js';
import { chainSession, awaitInit, confirmStart, normalizeChainTarget, normalizeChainList, RATE_LIMIT_ACTIONS } from '../src/chain.js';
import { readChainLog, appendChainLog, CHAIN_LOG_FILE } from '../src/chain-log.js';
import { setSessionDefaults } from '../src/session-defaults.js';
import { fakeStartSession, fakeWs } from './test-helpers.mjs';
import { useTestSubscriptionSettings } from './helpers/subscription-settings.mjs';
import { startCodexSession } from '../src/codex-session.js';

useTestSubscriptionSettings([
  { id: 'second', label: 'Second', configDir: '~/.claude-second' },
  { id: 'third', label: 'Third', configDir: '~/.claude-third' },
]);

const rejected = { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: Math.floor(Date.now() / 1000) + 3600 } };
const own = { provider: 'claude', subscription: 'default' };
const B = { provider: 'claude', subscription: 'second' };
const C = { provider: 'claude', subscription: 'third' };
const list = [own, B, C];
const tick = () => new Promise((r) => setTimeout(r, 5));

async function tmpCwd() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'chain-'));
}
function away() { presence._reset(); } // no activity recorded = away
function here() { presence._reset(); presence.markActivity(); }

async function chainRow(extra = {}) {
  registry._reset();
  const impl = fakeStartSession();
  const cwd = await tmpCwd();
  const row = registry.createSession({ cwd, startSessionImpl: impl, rateLimitAction: 'chain', chainList: list, ...extra });
  return { row, impl, cwd };
}

test('ask: a rate-limit hit raises the offer, names the next account, and does not chain', async () => {
  const { row, impl } = await chainRow({ rateLimitAction: 'ask' });
  let ran = 0;
  registry.setChainRunner(async () => { ran += 1; return { id: 'x', token: 't' }; });
  impl.emitMessage(rejected);
  assert.equal(row.chainOffer, true);
  assert.equal(ran, 0);
  const summary = registry.toSummary(row);
  assert.equal(summary.chainOffer, true);
  assert.deepEqual(summary.chainNext, B);
});

test('chain while away: a hit chains once to the next account in list order and tells the tabs', async () => {
  away();
  const { row, impl } = await chainRow();
  const ws = fakeWs();
  registry.attachClient(row.id, ws, 0);
  const seen = [];
  registry.setChainRunner(async (source, to) => { seen.push(to); return { id: 'new-id', token: 'new-token', mode: 'default' }; });
  impl.emitMessage(rejected);
  impl.emitMessage(rejected); // second detection source for the same hit
  await tick();
  assert.deepEqual(seen, [B]);
  assert.deepEqual(row.chainedTo, { id: 'new-id' });
  assert.deepEqual(ws.sent.find((m) => m.type === 'cockpit:chained').session, { id: 'new-id', token: 'new-token' });
});

test('chain while present: only an offer, and it chains on its own once the user is away', async () => {
  here();
  mock.timers.enable({ apis: ['setInterval'] });
  try {
    const { row, impl } = await chainRow();
    let ran = 0;
    registry.setChainRunner(async () => { ran += 1; return { id: 'n', token: 't', mode: 'default' }; });
    impl.emitMessage(rejected);
    assert.equal(row.chainOffer, true);
    assert.equal(ran, 0);
    mock.timers.tick(30_000); // still here: nothing
    await tick();
    assert.equal(ran, 0);
    presence.setForcedAway(true); // the user flips the away switch
    mock.timers.tick(30_000);
    await tick();
    assert.equal(ran, 1);
    assert.equal(row.chainOffer, false);
  } finally {
    mock.timers.reset();
    presence._reset();
  }
});

test('askWhenPresent off: chains immediately even while the user is here', async () => {
  here();
  const { row, impl } = await chainRow({ chainOptions: { askWhenPresent: false } });
  let ran = 0;
  registry.setChainRunner(async () => { ran += 1; return { id: 'n', token: 't', mode: 'default' }; });
  impl.emitMessage(rejected);
  await tick();
  assert.equal(ran, 1);
  assert.equal(row.chainOffer, false);
  presence._reset();
});

test('an account that fails to start is skipped and the next one is tried', async () => {
  away();
  const { row, impl, cwd } = await chainRow();
  const tried = [];
  registry.setChainRunner(async (source, to) => {
    tried.push(to.subscription);
    if (to.subscription === 'second') throw new Error('login expired');
    return { id: 'ok', token: 't', mode: 'default' };
  });
  impl.emitMessage(rejected);
  await tick();
  await tick();
  assert.deepEqual(tried, ['second', 'third']);
  assert.deepEqual(row.chainedTo, { id: 'ok' });
  const log = await readChainLog(cwd);
  assert.ok(log.some((e) => e.event === 'chain-failed' && /login expired/.test(e.detail)));
  assert.ok(log.some((e) => e.event === 'chained' && e.to.subscription === 'third' && e.trigger === 'auto'));
});

test('the end of the list stops the chain loudly instead of looping', async () => {
  away();
  const { row, impl, cwd } = await chainRow({ chainList: [own], chainedFrom: { id: 'z', visited: [] } });
  let ran = 0;
  registry.setChainRunner(async () => { ran += 1; return { id: 'x', token: 't', mode: 'default' }; });
  impl.emitMessage(rejected);
  await tick();
  assert.match(row.chainError, /used up/);
  assert.equal(ran, 0);
  const log = await readChainLog(cwd);
  assert.ok(log.some((e) => e.event === 'chain-stopped'));
});

test('an account used earlier in the chain is never used again', async () => {
  away();
  const { row, impl } = await chainRow({ chainList: [own, B, C], chainedFrom: { id: 'a', visited: ['claude::second'] } });
  const tried = [];
  registry.setChainRunner(async (source, to) => { tried.push(to.subscription); return { id: 'n', token: 't', mode: 'default' }; });
  impl.emitMessage(rejected);
  await tick();
  assert.deepEqual(tried, ['third'], 'second was already used');
  assert.deepEqual(row.chainedTo, { id: 'n' });
});

test('Grok/Codex detection: an error result that reads like a limit counts as a hit, a success lifts it', async () => {
  away();
  registry._reset();
  const impl = fakeStartSession();
  const cwd = await tmpCwd();
  const row = registry.createSession({ cwd, provider: 'codex', startSessionImpl: impl, rateLimitAction: 'ask', chainList: [{ provider: 'claude', subscription: 'default' }] });
  registry.setChainRunner(async () => ({ id: 'n', token: 't', mode: 'default' }));
  impl.emitMessage({ type: 'result', subtype: 'error', is_error: true, error: 'ordinary failure: tests failed' });
  assert.equal(row.rateLimitHit, null);
  impl.emitMessage({ type: 'result', subtype: 'error', is_error: true, error: 'You have hit your usage limit. Try again later.' });
  assert.equal(row.rateLimitHit.rateLimitType, 'provider_error_text');
  assert.equal(row.chainOffer, true);
  await tick();
  const log = await readChainLog(cwd);
  assert.ok(log.some((e) => e.event === 'limit-hit' && /usage limit/.test(e.detail)), 'raw text kept for tightening the match later');
  impl.emitMessage({ type: 'result', subtype: 'success', is_error: false });
  assert.equal(row.rateLimitHit, null);
  assert.equal(row.chainOffer, false);
});

test('a Codex failed turn with a usage-limit cause counts even when the message has no limit wording', async () => {
  away();
  registry._reset();
  const impl = fakeStartSession();
  const cwd = await tmpCwd();
  const row = registry.createSession({ cwd, provider: 'codex', startSessionImpl: impl, rateLimitAction: 'ask', chainList: [{ provider: 'claude', subscription: 'default' }] });
  registry.setChainRunner(async () => ({ id: 'n', token: 't', mode: 'default' }));
  impl.emitMessage({ type: 'result', subtype: 'error', is_error: true, error: 'Something went wrong', codex_error_info: 'contextWindowExceeded' });
  assert.equal(row.rateLimitHit, null, 'a context overflow is not an account limit');
  impl.emitMessage({ type: 'result', subtype: 'error', is_error: true, error: 'Something went wrong', codex_error_info: 'usageLimitExceeded' });
  assert.equal(row.rateLimitHit.rateLimitType, 'provider_error_text');
  assert.equal(row.chainOffer, true);
});

test('a Claude error result or crash error is never read as a rate limit (rateLimitEvents capability owns detection)', async () => {
  away();
  const { row, impl, cwd } = await chainRow({ rateLimitAction: 'chain' });
  let ran = 0;
  registry.setChainRunner(async () => { ran += 1; return { id: 'n', token: 't', mode: 'default' }; });
  impl.emitMessage({ type: 'result', subtype: 'error', is_error: true, error: 'rate limit in some tool output' });
  assert.equal(row.rateLimitHit, null);
  impl.emitError(new Error('429 rate limit exceeded'));
  await tick();
  assert.equal(ran, 0);
  const log = await readChainLog(cwd);
  assert.equal(log.some((e) => e.event === 'limit-hit'), false);
});

test('a failed auto-chain surfaces chainError and leaves the session usable', async () => {
  away();
  const { row, impl } = await chainRow({ chainList: [B] });
  registry.setChainRunner(async () => { throw new Error('no grok'); });
  impl.emitMessage(rejected);
  await tick();
  assert.match(row.chainError, /no grok/);
  assert.equal(row.chainedTo, null);
  assert.equal(row.chaining, false);
  assert.equal(row.autoChaining, false);
});

test('setChainPolicy acts at once when the limit was already hit, and none stands the offer down', async () => {
  const { row, impl } = await chainRow({ rateLimitAction: 'none' });
  registry.setChainRunner(async () => ({ id: 'x', token: 't', mode: 'default' }));
  impl.emitMessage(rejected);
  assert.equal(row.chainOffer, false);
  await registry.setChainPolicy(row.id, { rateLimitAction: 'ask', chainList: list });
  assert.equal(row.chainOffer, true);
  await registry.setChainPolicy(row.id, { rateLimitAction: 'none', chainList: list });
  assert.equal(row.chainOffer, false);
});

test('a lifted limit clears the offer', async () => {
  const { row, impl } = await chainRow({ rateLimitAction: 'ask' });
  impl.emitMessage(rejected);
  assert.equal(row.chainOffer, true);
  impl.emitMessage({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } });
  assert.equal(row.chainOffer, false);
});

test('resetSession keeps the chain policy and the accounts already used', async () => {
  const { row } = await chainRow({ rateLimitAction: 'ask', chainOptions: { awayMinutes: 25 }, chainedFrom: { id: 'a', visited: ['claude::second'] } });
  const replacement = registry.resetSession(row.id, { startSessionImpl: fakeStartSession() });
  assert.equal(replacement.rateLimitAction, 'ask');
  assert.deepEqual(replacement.chainList, list);
  assert.equal(replacement.chainOptions.awayMinutes, 25);
  assert.deepEqual(replacement.chainedFrom.visited, ['claude::second']);
});

test('a second chain while one is in flight is refused, and the guard clears afterwards', async () => {
  const { row } = await chainRow();
  let release;
  let ran = 0;
  registry.setChainRunner(() => { ran += 1; return new Promise((resolve) => { release = () => resolve({ id: `n${ran}`, token: 't', mode: 'default' }); }); });
  const first = registry.chainSession(row.id, B);
  await assert.rejects(() => registry.chainSession(row.id, B), /already in progress/);
  release();
  await first;
  assert.equal(ran, 1);
  assert.equal(row.chaining, false);
});

test('the ask-me button chains to the next account when no target is given', async () => {
  const { row } = await chainRow({ rateLimitAction: 'ask' });
  const seen = [];
  registry.setChainRunner(async (source, to) => { seen.push(to); return { id: 'n', token: 't', mode: 'default' }; });
  await registry.chainSession(row.id, undefined, { trigger: 'offer' });
  assert.deepEqual(seen, [B]);
  registry.setChainRunner(async () => ({ id: 'n2', token: 't', mode: 'default' }));
  const { row: lastRow } = await chainRow({ chainList: [own] });
  await assert.rejects(() => registry.chainSession(lastRow.id), /no further account/);
});

test('choosing a new policy clears the previous attempt\'s error', async () => {
  const { row } = await chainRow();
  row.chainError = 'old failure';
  await registry.setChainPolicy(row.id, { rateLimitAction: 'ask', chainList: list });
  assert.equal(row.chainError, null);
});

test('the away switch and activity pings reach every row\'s summary', async () => {
  const { row } = await chainRow();
  here();
  assert.equal(registry.toSummary(row).presence.away, false);
  registry.setAway(true);
  assert.deepEqual(registry.toSummary(row).presence, { forcedAway: true, away: true });
  presence._reset();
});

test('chainSession starts the target in the same folder with defaults, the folder\'s mode, and the summary', async () => {
  const row = { id: 'src', cwd: '/proj', name: 'main', provider: 'claude', subscription: 'default', mode: 'plan', providerSessionId: 'sid', chainOptions: { permissionMode: 'acceptEdits' }, chainedFrom: { visited: ['claude::second'] } };
  const created = [];
  const sent = [];
  const written = [];
  const result = await chainSession(row, { provider: 'grok' }, {
    fetchHistory: async (sid, cwd) => { assert.equal(sid, 'sid'); assert.equal(cwd, '/proj'); return [{ type: 'user', message: { content: 'do the thing' } }]; },
    createSession: (opts) => { created.push(opts); return { id: 'new', token: 'tok' }; },
    seedSessionDefaults: async () => {},
    awaitInit: async () => {},
    setPermissionMode: async () => {},
    sendInput: async (id, text) => { sent.push({ id, text }); },
    confirmStart: async () => {},
    writeTranscript: async (body, { id }) => { written.push({ body, id }); return { file: '/tmp/pc/t.md', dir: '/tmp/pc' }; },
  });
  assert.deepEqual(result, { id: 'new', token: 'tok', mode: 'acceptEdits' });
  assert.equal(created[0].cwd, '/proj');
  assert.equal(created[0].provider, 'grok');
  assert.equal(created[0].permissionMode, 'acceptEdits');
  assert.equal(created[0].model, undefined);
  assert.equal(created[0].effort, undefined);
  assert.deepEqual(created[0].chainedFrom.visited, ['claude::second', 'claude::default']);
  assert.deepEqual(created[0].additionalDirectories, ['/tmp/pc']);
  assert.match(written[0].body, /\*\*User:\*\* do the thing/);
  assert.equal(written[0].id, 'src');
  assert.match(sent[0].text, /\/tmp\/pc\/t\.md/);
  assert.match(sent[0].text, /Last user message:\ndo the thing/);
});

test('chainSession falls back to the inline recap when the transcript cannot be written', async () => {
  const row = { id: 's', cwd: '/p', provider: 'claude', subscription: 'default', providerSessionId: 'sid' };
  const sent = [];
  let dirs = 'unset';
  await chainSession(row, { provider: 'grok' }, {
    fetchHistory: async () => [{ type: 'user', message: { content: 'do the thing' } }],
    writeTranscript: async () => { throw new Error('disk full'); },
    createSession: (opts) => { dirs = opts.additionalDirectories; return { id: 'n', token: 't' }; },
    seedSessionDefaults: async () => {},
    awaitInit: async () => {},
    setPermissionMode: async () => {},
    sendInput: async (id, text) => { sent.push(text); },
    confirmStart: async () => {},
  });
  assert.equal(dirs, undefined);
  assert.match(sent[0], /User: do the thing/);
});

test('permission mode "inherit" copies the source session\'s mode', async () => {
  const row = { id: 's', cwd: '/p', provider: 'claude', subscription: 'default', mode: 'plan', providerSessionId: 'sid', chainOptions: { permissionMode: 'inherit' } };
  let mode;
  await chainSession(row, { provider: 'grok' }, {
    fetchHistory: async () => [],
    createSession: (opts) => { mode = opts.permissionMode; return { id: 'n', token: 't' }; },
    seedSessionDefaults: async () => {},
    awaitInit: async () => {},
    setPermissionMode: async () => {},
    sendInput: async () => {},
    confirmStart: async () => {},
  });
  assert.equal(mode, 'plan');
});

test('a source in auto mode hands auto on, whatever the folder setting says', async () => {
  const row = { id: 's', cwd: '/p', provider: 'claude', subscription: 'default', mode: 'auto', providerSessionId: 'sid', chainOptions: { permissionMode: 'default' } };
  let mode;
  const order = [];
  await chainSession(row, { provider: 'grok' }, {
    fetchHistory: async () => [],
    createSession: (opts) => { mode = opts.permissionMode; return { id: 'n', token: 't' }; },
    seedSessionDefaults: async () => {},
    awaitInit: async () => {},
    setPermissionMode: async (id, value) => { assert.equal(id, 'n'); order.push(value); },
    sendInput: async () => { order.push('send'); },
    confirmStart: async () => {},
  });
  assert.equal(mode, 'auto');
  assert.deepEqual(order, ['auto', 'send']);
});

test('Claude startup auto mode reaches a chained Codex session and its first turn', async () => {
  const { row, impl } = await chainRow({ chainOptions: { permissionMode: 'default' } });
  impl.emitMessage({ type: 'system', subtype: 'init', session_id: 'claude-source', permissionMode: 'auto' });
  const calls = [];
  const manager = {
    ready: async () => {},
    subscribe: () => () => {},
    onServerRequest: () => () => {},
    onClose: () => () => {},
    retainThread: () => {},
    releaseThread: () => true,
    request: async (method, params) => {
      calls.push({ method, params });
      if (method === 'thread/start') return { thread: { id: 'codex-target' } };
      if (method === 'turn/start') return { turn: { id: 'first-turn' } };
      return {};
    },
  };
  let created;
  try {
    const result = await chainSession(row, { provider: 'codex' }, {
      fetchHistory: async () => [],
      seedSessionDefaults: async () => {},
      createSession: (opts) => {
        created = registry.createSession({ ...opts, startSessionImpl: (options) => startCodexSession({ ...options, manager }) });
        return created;
      },
    });
    assert.equal(result.mode, 'auto');
    assert.equal(registry.toSummary(created).mode, 'auto');
    assert.equal(created.handle.getMode(), 'auto');
    assert.ok(calls.some(({ method }) => method === 'turn/start'));
  } finally {
    if (created) registry.closeSession(created.id);
    registry.closeSession(row.id);
  }
});

test('a rejected permission mode aborts the chain before the summary is sent', async () => {
  registry._reset();
  let created;
  await assert.rejects(() => chainSession({ id: 's', cwd: '/tmp', provider: 'claude', mode: 'auto', providerSessionId: 'sid' }, { provider: 'grok' }, {
    fetchHistory: async () => [],
    createSession: (opts) => { created = registry.createSession({ ...opts, startSessionImpl: fakeStartSession() }); return created; },
    seedSessionDefaults: async () => {},
    setPermissionMode: async () => { throw new Error('mode rejected'); },
    sendInput: async () => { assert.fail('must not send before the mode is accepted'); },
  }), /mode rejected/);
  assert.equal(registry.get(created.id), undefined);
});

test('chaining applies auto to the live handle even when startup chose default', async () => {
  registry._reset();
  let created;
  try {
    await chainSession({ id: 's', cwd: '/tmp', provider: 'claude', mode: 'auto', providerSessionId: 'sid' }, { provider: 'grok' }, {
      fetchHistory: async () => [],
      createSession: (opts) => {
        created = registry.createSession({ ...opts, startSessionImpl: fakeStartSession() });
        // Simulate a provider reporting a different mode during startup.
        created.mode = 'default';
        created.handle.setMode('default');
        return created;
      },
      seedSessionDefaults: async () => {},
      sendInput: async () => {
        assert.equal(created.mode, 'auto');
        assert.equal(created.handle.getMode(), 'auto');
      },
      confirmStart: async () => {},
    });
  } finally {
    if (created) registry.closeSession(created.id);
  }
});

test('chainSession closes the new session and throws when it fails to start after the send', async () => {
  const row = { id: 's', cwd: '/p', provider: 'claude', subscription: 'default', mode: 'default', providerSessionId: 'sid' };
  await assert.rejects(() => chainSession(row, { provider: 'grok' }, {
    fetchHistory: async () => [],
    createSession: () => ({ id: 'n', token: 't' }),
    seedSessionDefaults: async () => {},
    awaitInit: async () => {},
    setPermissionMode: async () => {},
    sendInput: async () => {},
    confirmStart: async () => { throw new Error('the new session failed to start'); },
  }), /failed to start/);
});

test('chainSession refuses a session with no conversation yet', async () => {
  await assert.rejects(() => chainSession({ id: 's', cwd: '/p', provider: 'claude', providerSessionId: null }, { provider: 'grok' }), /no conversation yet/);
});

test('normalizeChainTarget/List reject unknown providers, and keep each account once', () => {
  assert.throws(() => normalizeChainTarget({ provider: 'nope' }), /unknown provider/);
  assert.throws(() => normalizeChainTarget(null), /chain target required/);
  assert.throws(() => normalizeChainList('x'), /array/);
  assert.deepEqual(normalizeChainTarget({ provider: 'grok' }), { provider: 'grok', subscription: null });
  assert.deepEqual(normalizeChainList([{ provider: 'grok' }, { provider: 'codex' }, { provider: 'grok' }]), [{ provider: 'grok', subscription: null }, { provider: 'codex', subscription: null }]);
  assert.deepEqual(RATE_LIMIT_ACTIONS, ['none', 'wait', 'ask', 'chain']);
});

test('hidden accounts are skipped by auto-chain and refused as a manual target', async () => {
  away();
  registry.setHiddenTargetCheck((t) => t.subscription === 'second');
  try {
    const { row, impl } = await chainRow();
    assert.deepEqual(registry.toSummary(row).chainNext, C);
    const tried = [];
    registry.setChainRunner(async (source, to) => { tried.push(to.subscription); return { id: 'n', token: 't', mode: 'default' }; });
    await assert.rejects(registry.chainSession(row, B), /hidden/);
    impl.emitMessage(rejected);
    await tick();
    assert.deepEqual(tried, ['third']);
  } finally {
    registry.setHiddenTargetCheck(() => false);
  }
});

test('a chain list with only hidden accounts left stops instead of chaining', async () => {
  away();
  registry.setHiddenTargetCheck((t) => t.subscription !== 'default');
  try {
    const { row, impl } = await chainRow();
    let ran = 0;
    registry.setChainRunner(async () => { ran += 1; return { id: 'n', token: 't', mode: 'default' }; });
    impl.emitMessage(rejected);
    await tick();
    assert.equal(ran, 0);
    assert.match(row.chainError, /used up/);
  } finally {
    registry.setHiddenTargetCheck(() => false);
  }
});

test('chainSession rejects if row.chainedTo is already set', async () => {
  const { row } = await chainRow();
  registry.setChainRunner(async () => ({ id: 'n1', token: 't', mode: 'default' }));
  await registry.chainSession(row.id, B);
  await assert.rejects(() => registry.chainSession(row.id, C), /already been chained/);
});

test('autoChain aborts without overwriting chainError if a manual chain lands while isAvailable awaits', async () => {
  away();
  const prevGrokBin = process.env.GROK_BIN;
  process.env.GROK_BIN = '/nonexistent-grok-bin-for-test';
  try {
    const { row, impl } = await chainRow({ chainList: [own, { provider: 'grok' }, B] });
    let runnerCalls = 0;
    let releaseManual;
    registry.setChainRunner(() => {
      runnerCalls += 1;
      return new Promise((resolve) => {
        releaseManual = () => resolve({ id: `manual-${runnerCalls}`, token: 't', mode: 'default' });
      });
    });
    impl.emitMessage(rejected); // triggers autoChain -> awaits grok.isAvailable()
    const manual = registry.chainSession(row.id, B); // manual chain in flight while isAvailable awaits
    await new Promise((resolve) => setTimeout(resolve, 30)); // let grok.isAvailable() settle while row.chaining is true
    releaseManual();
    await manual;
    await tick();
    assert.equal(runnerCalls, 1);
    assert.deepEqual(row.chainedTo, { id: 'manual-1' });
    assert.equal(row.chainError, null);
  } finally {
    if (prevGrokBin === undefined) delete process.env.GROK_BIN;
    else process.env.GROK_BIN = prevGrokBin;
  }
});

test('failed autoChain broadcasts cockpit:state with chainError even after handleError removes row from sessions', async () => {
  away();
  registry._reset();
  const impl = fakeStartSession();
  const cwd = await tmpCwd();
  const row = registry.createSession({ cwd, provider: 'grok', startSessionImpl: impl, rateLimitAction: 'chain', chainList: [B] });
  const ws = fakeWs();
  registry.attachClient(row.id, ws, 0);
  ws.sent = [];
  registry.setChainRunner(async () => { throw new Error('target down'); });

  impl.emitError(new Error('429 rate limit exceeded'));
  await tick();

  assert.equal(registry.get(row.id), undefined);
  const stateMsg = ws.sent.find((m) => m.type === 'cockpit:state' && /target down/.test(m.session?.chainError || ''));
  assert.ok(stateMsg, 'connected tabs must still receive cockpit:state with chainError after handleError deletes the row');
});

test('setChainPolicy normalizes chainList so { provider: "claude" } cannot self-chain infinitely', async () => {
  away();
  const { row, impl } = await chainRow({ rateLimitAction: 'none', chainList: [] });
  let ran = 0;
  registry.setChainRunner(async () => { ran += 1; return { id: 'n', token: 't', mode: 'default' }; });
  await registry.setChainPolicy(row.id, { rateLimitAction: 'chain', chainList: [{ provider: 'claude' }] });
  assert.deepEqual(row.chainList, [{ provider: 'claude', subscription: 'default' }]);
  assert.equal(registry.toSummary(row).chainNext, null);

  impl.emitMessage(rejected);
  await tick();
  assert.equal(ran, 0);
  assert.match(row.chainError, /used up/);
});

test('awaitInit rejects if the session disappears from the registry during startup', async () => {
  registry._reset();
  await assert.rejects(() => awaitInit('missing-session-id', { timeoutMs: 200, pollMs: 5 }), /failed to start/);
});

test('confirmStart rejects promptly when missing/errored and catches immediate post-running failure', async () => {
  registry._reset();
  const t0 = Date.now();
  await assert.rejects(() => confirmStart('missing-session-id', { timeoutMs: 20_000, pollMs: 10 }), /failed to start/);
  assert.ok(Date.now() - t0 < 500, 'confirmStart must not spin for 20s when row is missing');

  const impl = fakeStartSession();
  const row = registry.createSession({ cwd: await tmpCwd(), startSessionImpl: impl });
  impl.emitState('running');
  setTimeout(() => impl.emitError(new Error('auth failed')), 5);
  await assert.rejects(() => confirmStart(row.id, { timeoutMs: 20_000, pollMs: 20 }), /failed to start/);

  const healthyImpl = fakeStartSession();
  const healthy = registry.createSession({ cwd: await tmpCwd(), startSessionImpl: healthyImpl });
  healthyImpl.emitState('running');
  await confirmStart(healthy.id, { timeoutMs: 20_000, pollMs: 10 });
});

test('chainSession carries source live settings instead of overwriting them with disk defaults', async () => {
  registry._reset();
  const cwd = await tmpCwd();
  await setSessionDefaults(cwd, {
    maxThinkingTokens: 4000,
    thinkingDisplay: 'omitted',
    autoContinue: true,
    rateLimitAction: 'ask',
    chainList: [C],
    chainOptions: { awayMinutes: 5, permissionMode: 'default' },
  });
  const srcImpl = fakeStartSession();
  const row = registry.createSession({
    cwd,
    provider: 'claude',
    subscription: 'default',
    maxThinkingTokens: 12000,
    thinkingDisplay: 'summarized',
    autoContinue: false,
    rateLimitAction: 'chain',
    chainList: [own, B, C],
    chainOptions: { awayMinutes: 42, permissionMode: 'default' },
    startSessionImpl: srcImpl,
  });
  srcImpl.emitMessage({ type: 'system', subtype: 'init', session_id: 'src-sid' });

  let created;
  try {
    await chainSession(row, B, {
      fetchHistory: async () => [],
      createSession: (opts) => {
        const impl = fakeStartSession();
        created = registry.createSession({ ...opts, startSessionImpl: impl });
        impl.emitState('idle');
        setTimeout(() => impl.emitState('running'), 5);
        return created;
      },
    });
    assert.equal(created.maxThinkingTokens, 12000);
    assert.equal(created.thinkingDisplay, 'summarized');
    assert.equal(created.autoContinue, false);
    assert.equal(created.rateLimitAction, 'chain');
    assert.deepEqual(created.chainList, [own, B, C]);
    assert.equal(created.chainOptions.awayMinutes, 42);
  } finally {
    if (created) registry.closeSession(created.id);
    registry.closeSession(row.id);
  }
});

test('readChainLog handles limit <= 0 and non-finite limits without slicing from the front', async () => {
  const cwd = await tmpCwd();
  try {
    await appendChainLog(cwd, { event: 'one' });
    await appendChainLog(cwd, { event: 'two' });
    await appendChainLog(cwd, { event: 'three' });

    assert.deepEqual(await readChainLog(cwd, 0), []);
    assert.deepEqual(await readChainLog(cwd, -1), []);
    assert.deepEqual(await readChainLog(cwd, -Infinity), []);
    assert.deepEqual(await readChainLog(cwd, Number.NaN), []);

    const two = await readChainLog(cwd, 2);
    assert.deepEqual(two.map((e) => e.event), ['three', 'two']);
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test('appendChainLog compacts oversized logs and keeps newest entries', async () => {
  const cwd = await tmpCwd();
  try {
    for (let i = 1; i <= 12; i += 1) {
      await appendChainLog(cwd, { event: `ev-${i}`, detail: 'x'.repeat(80) }, { maxBytes: 500, maxEntries: 4 });
    }
    const entries = await readChainLog(cwd, 50);
    assert.ok(entries.length >= 1 && entries.length <= 4, `expected <= 4 entries, got ${entries.length}`);
    assert.equal(entries[0].event, 'ev-12');
    const stat = await fs.stat(path.join(cwd, CHAIN_LOG_FILE));
    assert.ok(stat.size <= 500, `expected compacted size <= 500, got ${stat.size}`);
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});
