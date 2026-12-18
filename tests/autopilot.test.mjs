// The supervisor against an injected clock and a fake registry. Nothing here
// spawns a CLI, opens a socket, or reads the real ~/.prompt-cockpit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createAutopilot, HEARTBEAT_MS } from '../src/autopilot.js';
import { createAutopilotStore } from '../src/autopilot-store.js';
import { createAutopilotLog } from '../src/autopilot-log.js';

const MIN = 60_000;

// A registry stand-in with just the surface the supervisor uses.
function fakeRegistry() {
  const rows = new Map();
  let n = 0;
  const api = {
    rows,
    created: [],
    closed: [],
    inputs: [],
    failCreateWith: null,
    createSession(opts) {
      if (api.failCreateWith) {
        const err = api.failCreateWith;
        api.failCreateWith = null;
        throw err;
      }
      if (opts.name && [...rows.values()].some((r) => r.cwd === opts.cwd && r.name === opts.name)) {
        const err = new Error('taken');
        err.code = 'ERR_NAME_TAKEN';
        throw err;
      }
      const row = {
        id: `s-${++n}`,
        name: opts.name || null,
        cwd: opts.cwd,
        provider: opts.provider,
        model: opts.model || null,
        effort: opts.effort || null,
        mode: opts.permissionMode,
        state: 'starting',
        queue: [],
        pendingApprovals: [],
        rateLimitHit: null,
        eventLog: { nextSeq: 1, entries: [] },
        usageAcc: { snapshot: () => ({ costUsd: 0, unpriced: [] }) },
        handle: { trackedPid: null },
      };
      rows.set(row.id, row);
      api.created.push(opts);
      return row;
    },
    get: (id) => rows.get(id),
    list: () => [...rows.values()].map((r) => ({ id: r.id, provider: r.provider, subscription: r.subscription ?? null, rateLimitHit: r.rateLimitHit })),
    findByName: (cwd, name) => [...rows.values()].find((r) => r.cwd === cwd && r.name === name) || null,
    closeSession(id) {
      if (!rows.delete(id)) return false;
      api.closed.push(id);
      api.removedListener?.({ id, reason: 'closed' });
      return true;
    },
    async sendInput(id, text) { api.inputs.push({ id, text }); },
    setSessionRemovedListener(fn) { api.removedListener = fn; },
    // Recorded, not a no-op: fix round 1 (I-1) - every test that cared what
    // the interceptor DOES overwrote this with its own capture function, so
    // nothing asserted that start()/stop() actually call it. This default
    // lets a test assert the install/teardown calls themselves.
    approvalInterceptorCalls: [],
    setApprovalInterceptor(fn) { api.approvalInterceptorCalls.push(fn); },
    // Test-side helpers.
    emitRemoved(id, reason) {
      rows.delete(id);
      api.removedListener?.({ id, reason });
    },
    advance(id, { seq, state, result } = {}) {
      const row = rows.get(id);
      if (!row) return;
      if (seq != null) {
        for (let s = row.eventLog.nextSeq; s < seq; s++) {
          row.eventLog.entries.push({ seq: s, message: { type: 'assistant' } });
        }
        row.eventLog.nextSeq = seq;
      }
      if (result) {
        row.eventLog.entries.push({ seq: row.eventLog.nextSeq, message: { type: 'result' } });
        row.eventLog.nextSeq += 1;
      }
      if (state) row.state = state;
    },
  };
  return api;
}

const availableProviders = {
  getProvider: (id) => ({
    id,
    label: id,
    isAvailable: async () => true,
    efforts: ['low', 'medium', 'high'],
  }),
};

async function harness({
  nowMs = 1_000_000, providers = availableProviders, spawnImpl,
  providerProbeTimeoutMs, platform, spawnSyncImpl, killImpl,
  setTimeoutImpl, clearTimeoutImpl, stopTickDeadlineMs, cooldowns, isHiddenTarget,
} = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'cockpit-autopilot-'));
  let clock = nowMs;
  let n = 0;
  const store = createAutopilotStore({ filePath: path.join(dir, 'autopilots.json'), idImpl: () => `p-${++n}` });
  const log = createAutopilotLog({ filePath: path.join(dir, 'autopilot-log.jsonl'), now: () => clock });
  const registry = fakeRegistry();
  const tracker = { orphanPilotIds: () => new Set(), attachPilot: async () => {}, detachPilot: async () => {} };
  const supervisor = createAutopilot({
    registry, store, log, tracker, providers,
    now: () => clock,
    setIntervalImpl: () => 'timer',
    clearIntervalImpl: () => {},
    spawnImpl,
    logImpl: () => {},
    ...(providerProbeTimeoutMs !== undefined ? { providerProbeTimeoutMs } : {}),
    ...(platform !== undefined ? { platform } : {}),
    ...(spawnSyncImpl !== undefined ? { spawnSyncImpl } : {}),
    ...(killImpl !== undefined ? { killImpl } : {}),
    ...(setTimeoutImpl !== undefined ? { setTimeoutImpl } : {}),
    ...(clearTimeoutImpl !== undefined ? { clearTimeoutImpl } : {}),
    ...(stopTickDeadlineMs !== undefined ? { stopTickDeadlineMs } : {}),
    ...(cooldowns !== undefined ? { cooldowns } : {}),
    ...(isHiddenTarget !== undefined ? { isHiddenTarget } : {}),
  });
  return {
    dir, store, log, registry, tracker, supervisor,
    now: () => clock,
    setNow: (ms) => { clock = ms; },
    advanceClock: (ms) => { clock += ms; },
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

// Round 3 review (cheap item 2): several tests below poll a fake spawn/timer
// call count with `while (...) await new Promise((r) => setTimeout(r, 0))`.
// Unbounded, a regression that stops the spawn/probe from ever arming makes
// the test HANG instead of fail - a much worse debugging experience, and one
// that can look exactly like the watchdog stall that killed an earlier agent
// on this task. Bounded here with a clear failure message instead.
async function pollUntil(predicate, { timeoutMs = 2000, message = 'condition was not met before the poll timeout' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(message);
    await new Promise((r) => setTimeout(r, 0));
  }
}

// Enabled and gate-confirmed: a new pilot starts off, and a gate needs
// gateConfirmed (autopilot-store.js), neither of which these tests are about.
function pilotInput(over = {}) {
  return {
    enabled: true,
    gateConfirmed: true,
    name: 'Nightly',
    cwd: '/repo',
    provider: 'claude',
    mode: 'acceptEdits',
    prompt: 'do the thing',
    schedule: { everyMinutes: 30 },
    ...over,
  };
}

test('the heartbeat is 15 seconds', () => {
  assert.equal(HEARTBEAT_MS, 15_000);
});

test('a due, enabled pilot fires: a session is created from its OWN model/effort/mode and the prompt is sent', async () => {
  const h = await harness();
  try {
    await h.store.createPilot(pilotInput({ model: 'opus', effort: 'high' }));
    await h.supervisor.tick();

    assert.equal(h.registry.created.length, 1);
    assert.deepEqual(h.registry.created[0], {
      cwd: '/repo',
      provider: 'claude',
      model: 'opus',
      effort: 'high',
      permissionMode: 'acceptEdits',
      name: 'Nightly',
    });
    assert.deepEqual(h.registry.inputs, [{ id: 's-1', text: 'do the thing' }]);
    const entries = await h.log.tail({});
    assert.deepEqual(entries.map((e) => e.event), ['fired']);
    assert.equal(entries[0].sessionId, 's-1');
  } finally {
    await h.cleanup();
  }
});

test('a disabled pilot never fires and logs nothing', async () => {
  const h = await harness();
  try {
    const p = await h.store.createPilot(pilotInput());
    await h.store.setEnabled(p.id, false);
    await h.supervisor.tick();
    assert.equal(h.registry.created.length, 0);
    assert.deepEqual(await h.log.tail({}), []);
  } finally {
    await h.cleanup();
  }
});

test('a pilot that is not yet due fires nothing and logs nothing', async () => {
  const h = await harness();
  try {
    const p = await h.store.createPilot(pilotInput());
    await h.store.recordRun(p.id, { lastRunAt: h.now(), lastOutcome: 'finished', consecutiveFailures: 0 });
    await h.supervisor.tick();
    assert.equal(h.registry.created.length, 0);
    assert.deepEqual(await h.log.tail({}), [], 'not-due is the normal state, not a skip worth logging');
  } finally {
    await h.cleanup();
  }
});

test('a lock-skip does NOT advance lastRunAt, so the pilot fires on the first heartbeat after the lock frees', async () => {
  const h = await harness();
  try {
    // An explicit backstop well past the clock this test advances: once Task 6
    // adds the stall check, the 60-minute DEFAULT_MAX_TURN_STALL_MS would
    // force-close this run at the 60-minute mark below and let the pilot fire
    // a second time, which is not what this test is about.
    const p = await h.store.createPilot(pilotInput({ maxTurnStallMs: 24 * 60 * MIN }));
    await h.supervisor.tick();
    assert.equal(h.registry.created.length, 1);
    assert.equal((await h.store.getPilot(p.id)).lastRunAt, null, 'firing alone must not stamp lastRunAt');

    // Five intervals pass with the run still going.
    for (let i = 0; i < 5; i++) {
      h.advanceClock(30 * MIN);
      await h.supervisor.tick();
    }
    assert.equal(h.registry.created.length, 1, 'a session that overran five intervals fires ONCE');

    const skips = (await h.log.tail({})).filter((e) => e.event === 'skipped');
    assert.equal(skips.length, 1, 'one skip line per run, not one per heartbeat');
    assert.match(skips[0].reason, /already running/i);
  } finally {
    await h.cleanup();
  }
});

test('at most one overdue pilot fires per heartbeat (startup stagger)', async () => {
  const h = await harness();
  try {
    await h.store.createPilot(pilotInput({ name: 'A' }));
    await h.store.createPilot(pilotInput({ name: 'B' }));
    await h.store.createPilot(pilotInput({ name: 'C' }));

    await h.supervisor.tick();
    assert.equal(h.registry.created.length, 1);
    await h.supervisor.tick();
    assert.equal(h.registry.created.length, 2);
  } finally {
    await h.cleanup();
  }
});

test('maxConcurrentRuns caps how many pilots are live at once', async () => {
  const h = await harness();
  try {
    await h.store.updateSettings({ maxConcurrentRuns: 2 });
    await h.store.createPilot(pilotInput({ name: 'A' }));
    await h.store.createPilot(pilotInput({ name: 'B' }));
    await h.store.createPilot(pilotInput({ name: 'C' }));

    await h.supervisor.tick();
    await h.supervisor.tick();
    await h.supervisor.tick();
    assert.equal(h.registry.created.length, 2);
    const skips = (await h.log.tail({})).filter((e) => e.event === 'skipped');
    assert.ok(skips.some((e) => /concurrent/i.test(e.reason)));
  } finally {
    await h.cleanup();
  }
});

test('a pilot outside its active window skips, and logs the skip only once', async () => {
  const outside = new Date(2026, 8, 1, 3, 0, 0, 0).getTime(); // 03:00 local
  const h = await harness({ nowMs: outside });
  try {
    await h.store.createPilot(pilotInput({
      schedule: { everyMinutes: 30, window: { fromMinute: 9 * 60, toMinute: 17 * 60, weekdays: [0, 1, 2, 3, 4, 5, 6] } },
    }));
    await h.supervisor.tick();
    h.advanceClock(HEARTBEAT_MS);
    await h.supervisor.tick();

    assert.equal(h.registry.created.length, 0);
    const skips = (await h.log.tail({})).filter((e) => e.event === 'skipped');
    assert.equal(skips.length, 1, 'a windowed pilot is out-of-window for hours - one line, not 240');
    assert.match(skips[0].reason, /window/i);
  } finally {
    await h.cleanup();
  }
});

test('an unavailable provider skips instead of firing straight into an error', async () => {
  const providers = {
    getProvider: (id) => ({ id, label: id, isAvailable: async () => id !== 'grok', efforts: ['low'] }),
  };
  const h = await harness({ providers });
  try {
    await h.store.createPilot(pilotInput({ provider: 'grok', mode: 'default' }));
    await h.supervisor.tick();
    assert.equal(h.registry.created.length, 0);
    const skips = (await h.log.tail({})).filter((e) => e.event === 'skipped');
    assert.match(skips[0].reason, /not available/i);
  } finally {
    await h.cleanup();
  }
});

test('an effort the provider does not support skips rather than firing', async () => {
  const h = await harness();
  try {
    await h.store.createPilot(pilotInput({ effort: 'ultra' }));
    await h.supervisor.tick();
    assert.equal(h.registry.created.length, 0);
    const skips = (await h.log.tail({})).filter((e) => e.event === 'skipped');
    assert.match(skips[0].reason, /effort/i);
  } finally {
    await h.cleanup();
  }
});

test('an unreaped orphan blocks its pilot from firing', async () => {
  const h = await harness();
  try {
    const p = await h.store.createPilot(pilotInput());
    h.tracker.orphanPilotIds = () => new Set([p.id]);
    await h.supervisor.tick();
    assert.equal(h.registry.created.length, 0);
    const skips = (await h.log.tail({})).filter((e) => e.event === 'skipped');
    assert.match(skips[0].reason, /orphan/i);
  } finally {
    await h.cleanup();
  }
});

test('rate-limit back-off is keyed by provider - a Claude limit does not stop a Grok pilot', async () => {
  const h = await harness();
  try {
    await h.store.createPilot(pilotInput({ name: 'ClaudePilot', provider: 'claude' }));
    await h.store.createPilot(pilotInput({ name: 'GrokPilot', provider: 'grok', effort: 'low' }));

    // A rate-limited Claude row already in the registry, resetting later.
    h.registry.rows.set('other', {
      id: 'other', provider: 'claude',
      rateLimitHit: { resetsAt: h.now() + 60 * MIN, rateLimitType: 'five_hour' },
    });

    await h.supervisor.tick();
    await h.supervisor.tick();

    assert.deepEqual(h.registry.created.map((c) => c.provider), ['grok']);
    const skips = (await h.log.tail({})).filter((e) => e.event === 'skipped');
    assert.ok(skips.some((e) => /rate limit/i.test(e.reason)));
  } finally {
    await h.cleanup();
  }
});

test('a limit on another Claude account does not stop a pilot, which runs on the default account', async () => {
  const h = await harness();
  try {
    await h.store.createPilot(pilotInput());
    h.registry.rows.set('other', {
      id: 'other', provider: 'claude', subscription: 'gmail',
      rateLimitHit: { resetsAt: h.now() + 60 * MIN, rateLimitType: 'five_hour' },
    });
    await h.supervisor.tick();
    assert.equal(h.registry.created.length, 1);
  } finally {
    await h.cleanup();
  }
});

test('a rate-limit hit whose resetsAt has already passed no longer blocks', async () => {
  const h = await harness();
  try {
    await h.store.createPilot(pilotInput());
    h.registry.rows.set('other', {
      id: 'other', provider: 'claude',
      rateLimitHit: { resetsAt: h.now() - 1, rateLimitType: 'five_hour' },
    });
    await h.supervisor.tick();
    assert.equal(h.registry.created.length, 1);
  } finally {
    await h.cleanup();
  }
});

test('the global daily spend cap is a precondition and counts every cost-bearing event', async () => {
  const h = await harness();
  try {
    await h.store.updateSettings({ dailyCostCapUsd: 1 });
    await h.store.createPilot(pilotInput());
    await h.log.append({ event: 'timed-out', pilotId: 'x', pilotName: 'x', costUsd: 0.9, ts: h.now() });
    await h.log.append({ event: 'errored', pilotId: 'x', pilotName: 'x', costUsd: 0.2, ts: h.now() });

    await h.supervisor.tick();
    assert.equal(h.registry.created.length, 0);
    const skips = (await h.log.tail({})).filter((e) => e.event === 'skipped');
    assert.match(skips[0].reason, /spend cap/i);
  } finally {
    await h.cleanup();
  }
});

test('the daily spend cap also counts what runs still in flight have spent', async () => {
  const h = await harness();
  try {
    await h.store.updateSettings({ dailyCostCapUsd: 1, maxConcurrentRuns: 2 });
    await h.store.createPilot(pilotInput({ name: 'A' }));
    await h.supervisor.tick();
    assert.equal(h.registry.created.length, 1);
    h.registry.get('s-1').usageAcc = { snapshot: () => ({ costUsd: 1.2, unpriced: [] }) };
    await h.store.createPilot(pilotInput({ name: 'B' }));
    await h.supervisor.tick();
    assert.equal(h.registry.created.length, 1, 'B is not started while A has spent past the cap');
    const skips = (await h.log.tail({})).filter((e) => e.event === 'skipped' && e.pilotName === 'B');
    assert.match(skips[0].reason, /global daily spend cap reached \(\$1\.20 \/ \$1\.00\)/);
  } finally {
    await h.cleanup();
  }
});

test('fire() re-checks the daily cap, so spend that lands while the preconditions run still stops the launch', async () => {
  const h = await harness();
  try {
    await h.store.updateSettings({ dailyCostCapUsd: 1 });
    await h.store.createPilot(pilotInput());
    const reads = [0, 1.5];
    const original = h.log.dailyCostUsd.bind(h.log);
    h.log.dailyCostUsd = async (at) => ({ ...(await original(at)), costUsd: reads.length > 1 ? reads.shift() : reads[0] });

    await h.supervisor.tick();
    assert.equal(h.registry.created.length, 0, 'the second read is past the cap, so nothing starts');
    const skips = (await h.log.tail({})).filter((e) => e.event === 'skipped');
    assert.match(skips[0].reason, /global daily spend cap reached \(\$1\.50 \/ \$1\.00\)/);
  } finally {
    await h.cleanup();
  }
});

test('the per-run spend cap closes a run in flight once its live cost reaches it, as timed-out', async () => {
  const h = await harness();
  try {
    await h.store.updateSettings({ runCostCapUsd: 2 });
    const p = await h.store.createPilot(pilotInput());
    await h.supervisor.tick();
    const row = h.registry.get('s-1');
    row.usageAcc = { snapshot: () => ({ costUsd: 1.5, unpriced: [] }) };
    await h.supervisor.tick();
    assert.deepEqual(h.registry.closed, [], 'under the cap');
    row.usageAcc = { snapshot: () => ({ costUsd: 2.5, unpriced: [] }) };
    await h.supervisor.tick();
    await h.supervisor.drain();
    assert.deepEqual(h.registry.closed, ['s-1']);
    const ended = (await h.log.tail({})).find((e) => e.event === 'timed-out');
    assert.equal(ended.costUsd, 2.5);
    assert.match(ended.reason, /run spend cap reached \(\$2\.50 \/ \$2\.00\)/);
    assert.equal((await h.store.getPilot(p.id)).lastOutcome, 'timed-out');
  } finally {
    await h.cleanup();
  }
});

test('a run that finished with its cost past the per-run cap is logged finished, not timed-out', async () => {
  const h = await harness();
  try {
    await h.store.updateSettings({ runCostCapUsd: 1 });
    const p = await h.store.createPilot(pilotInput());
    await h.supervisor.tick();
    const row = h.registry.get('s-1');
    row.usageAcc = { snapshot: () => ({ costUsd: 1.04, unpriced: [] }) };
    h.registry.advance('s-1', { seq: 3, result: true, state: 'idle' });
    await h.supervisor.tick();
    await h.supervisor.drain();
    assert.deepEqual(h.registry.closed, ['s-1']);
    const events = (await h.log.tail({})).map((e) => e.event);
    assert.ok(events.includes('finished'));
    assert.ok(!events.includes('timed-out'));
    assert.equal((await h.store.getPilot(p.id)).lastOutcome, 'finished');
  } finally {
    await h.cleanup();
  }
});

test('a close that fails at the per-run cap is retried on the next heartbeat', async () => {
  const h = await harness();
  try {
    await h.store.updateSettings({ runCostCapUsd: 1 });
    await h.store.createPilot(pilotInput());
    await h.supervisor.tick();
    h.registry.get('s-1').usageAcc = { snapshot: () => ({ costUsd: 1.5, unpriced: [] }) };
    const realClose = h.registry.closeSession.bind(h.registry);
    let failures = 1;
    h.registry.closeSession = (id) => {
      if (failures-- > 0) throw new Error('teardown failed');
      return realClose(id);
    };
    await h.supervisor.tick();
    assert.deepEqual(h.registry.closed, [], 'first close threw');
    await h.supervisor.tick();
    await h.supervisor.drain();
    assert.deepEqual(h.registry.closed, ['s-1']);
    const ended = (await h.log.tail({})).find((e) => e.event === 'timed-out');
    assert.match(ended.reason, /run spend cap reached/);
  } finally {
    await h.cleanup();
  }
});

test('a null per-run spend cap never closes a run for its cost', async () => {
  const h = await harness();
  try {
    await h.store.createPilot(pilotInput());
    await h.supervisor.tick();
    h.registry.get('s-1').usageAcc = { snapshot: () => ({ costUsd: 500, unpriced: [] }) };
    await h.supervisor.tick();
    assert.deepEqual(h.registry.closed, []);
  } finally {
    await h.cleanup();
  }
});

test('a pilot whose provider default account is hidden is skipped, not started', async () => {
  const seen = [];
  const h = await harness({ isHiddenTarget: (target) => { seen.push(target); return target.provider === 'claude'; } });
  try {
    await h.store.createPilot(pilotInput());
    await h.supervisor.tick();
    assert.equal(h.registry.created.length, 0);
    assert.deepEqual(seen[0], { provider: 'claude', subscription: 'default' });
    const skips = (await h.log.tail({})).filter((e) => e.event === 'skipped');
    assert.match(skips[0].reason, /default account is hidden in Settings > Server > Accounts/);
  } finally {
    await h.cleanup();
  }
});

test('a null spend cap means no cap', async () => {
  const h = await harness();
  try {
    await h.store.updateSettings({ dailyCostCapUsd: null });
    await h.store.createPilot(pilotInput());
    await h.log.append({ event: 'finished', pilotId: 'x', pilotName: 'x', costUsd: 9999, ts: h.now() });
    await h.supervisor.tick();
    assert.equal(h.registry.created.length, 1);
  } finally {
    await h.cleanup();
  }
});

test('the run gate must exit 0; a non-zero exit skips with the stdout tail as the reason', async () => {
  const spawned = [];
  const spawnImpl = (command, opts) => {
    spawned.push({ command, opts });
    const listeners = {};
    return {
      pid: 4242,
      stdout: { on: (_e, fn) => { fn(Buffer.from('nothing to do\n')); } },
      stderr: { on: () => {} },
      on: (event, fn) => { listeners[event] = fn; setTimeout(() => listeners.exit?.(1), 0); },
      kill: () => {},
    };
  };
  const h = await harness({ spawnImpl });
  try {
    await h.store.createPilot(pilotInput({ gate: { command: 'git fetch && git log --oneline -1', timeoutMs: 5000 } }));
    await h.supervisor.tick();

    assert.equal(h.registry.created.length, 0);
    assert.equal(spawned[0].opts.cwd, '/repo');
    assert.equal(spawned[0].opts.windowsHide, true);
    const skips = (await h.log.tail({})).filter((e) => e.event === 'skipped');
    assert.match(skips[0].reason, /nothing to do/);
  } finally {
    await h.cleanup();
  }
});

test('a run gate exiting 0 lets the pilot fire', async () => {
  const spawnImpl = () => {
    const listeners = {};
    return {
      pid: 1,
      stdout: { on: () => {} },
      stderr: { on: () => {} },
      on: (event, fn) => { listeners[event] = fn; setTimeout(() => listeners.exit?.(0), 0); },
      kill: () => {},
    };
  };
  const h = await harness({ spawnImpl });
  try {
    await h.store.createPilot(pilotInput({ gate: { command: 'exit 0', timeoutMs: 5000 } }));
    await h.supervisor.tick();
    assert.equal(h.registry.created.length, 1);
  } finally {
    await h.cleanup();
  }
});

test('a name collision with a hand-driven session falls back to an unnamed row rather than failing the firing', async () => {
  const h = await harness();
  try {
    // A human already has a session called "Nightly" in this cwd.
    h.registry.createSession({ cwd: '/repo', name: 'Nightly', provider: 'claude', permissionMode: 'default' });
    h.registry.created.length = 0;

    await h.store.createPilot(pilotInput());
    await h.supervisor.tick();

    assert.equal(h.registry.created.length, 1);
    assert.equal(h.registry.created[0].name, null, 'fell back to unnamed');
    assert.equal((await h.log.tail({})).filter((e) => e.event === 'fired').length, 1);
  } finally {
    await h.cleanup();
  }
});

test('runNow bypasses due-ness and the window but still honours the lock', async () => {
  const outside = new Date(2026, 8, 1, 3, 0, 0, 0).getTime();
  const h = await harness({ nowMs: outside });
  try {
    // Fix round 1 (I5): runNow now refuses outright on an unstarted
    // supervisor - start() first so this test still exercises due-ness/
    // window bypass and the lock, not the new guard.
    h.supervisor.start();
    const p = await h.store.createPilot(pilotInput({
      schedule: { everyMinutes: 30, window: { fromMinute: 9 * 60, toMinute: 17 * 60, weekdays: [1] } },
    }));
    await h.store.recordRun(p.id, { lastRunAt: h.now(), lastOutcome: 'finished', consecutiveFailures: 0 });

    const first = await h.supervisor.runNow(p.id);
    assert.equal(first.fired, true);
    assert.equal(h.registry.created.length, 1);

    const second = await h.supervisor.runNow(p.id);
    assert.equal(second.fired, false);
    assert.match(second.reason, /already running/i);
  } finally {
    await h.cleanup();
  }
});

test('runNow on a disabled pilot refuses rather than silently running a pilot the operator turned off', async () => {
  const h = await harness();
  try {
    // Fix round 1 (I5): the not-running guard runNow() now has sits AFTER
    // the disabled check (see that guard's own comment), so this test still
    // reaches it without needing start() - kept unstarted deliberately, to
    // also prove the disabled check itself doesn't depend on being armed.
    const p = await h.store.createPilot(pilotInput());
    await h.store.setEnabled(p.id, false);
    const result = await h.supervisor.runNow(p.id);
    assert.equal(result.fired, false);
    assert.match(result.reason, /disabled/i);
  } finally {
    await h.cleanup();
  }
});

test('a createSession failure records an errored run immediately instead of spawn-looping', async () => {
  const h = await harness();
  try {
    const p = await h.store.createPilot(pilotInput());
    h.registry.failCreateWith = new Error('no such directory');
    await h.supervisor.tick();
    await h.supervisor.drain();

    const after = await h.store.getPilot(p.id);
    assert.equal(after.lastOutcome, 'errored');
    assert.equal(after.consecutiveFailures, 1);
    assert.equal(after.lastRunAt, h.now(), 'lastRunAt stamped, so the next heartbeat is not another attempt');
    const errored = (await h.log.tail({})).filter((e) => e.event === 'errored');
    assert.match(errored[0].reason, /no such directory/);
    assert.deepEqual(h.supervisor.status(), [], 'the synchronous reservation was released, not left behind as a phantom running entry');
  } finally {
    await h.cleanup();
  }
});

// --- Round 1 findings -------------------------------------------------

test('C1: two overlapping runNow calls for the same pilot fire at most once (the lock is reserved synchronously, not after the provider probe)', async () => {
  const resolvers = [];
  const providers = {
    getProvider: (id) => ({
      id, label: id, efforts: ['low'],
      isAvailable: () => new Promise((resolve) => resolvers.push(resolve)),
    }),
  };
  const h = await harness({ providers });
  try {
    // Fix round 1 (I5): runNow now refuses on an unstarted supervisor.
    h.supervisor.start();
    const p = await h.store.createPilot(pilotInput());

    const call1 = h.supervisor.runNow(p.id);
    const call2 = h.supervisor.runNow(p.id);

    // Wait until BOTH calls have reached the provider probe before releasing
    // either one - this is the exact race window C1 closes.
    while (resolvers.length < 2) {
      await new Promise((r) => setTimeout(r, 0));
    }
    resolvers.forEach((resolve) => resolve(true));

    const results = await Promise.all([call1, call2]);
    const fired = results.filter((r) => r.fired);
    const blocked = results.filter((r) => !r.fired);
    assert.equal(fired.length, 1, 'exactly one of the two overlapping calls may fire');
    assert.equal(blocked.length, 1);
    assert.match(blocked[0].reason, /already running/i);
    assert.equal(h.registry.created.length, 1, 'only one session was ever created');
  } finally {
    await h.cleanup();
  }
});

test('I2: a gate whose spawnImpl throws synchronously skips without touching a real process', async () => {
  const spawnImpl = () => { throw new Error('spawn ENOENT'); };
  const h = await harness({ spawnImpl });
  try {
    await h.store.createPilot(pilotInput({ gate: { command: 'nonexistent-cmd', timeoutMs: 1000 } }));
    await h.supervisor.tick();
    assert.equal(h.registry.created.length, 0);
    const skips = (await h.log.tail({})).filter((e) => e.event === 'skipped');
    assert.match(skips[0].reason, /run gate failed to start/i);
  } finally {
    await h.cleanup();
  }
});

test("I2: a gate process that emits 'error' instead of exiting skips with that error, not a hang", async () => {
  const spawnImpl = () => {
    const listeners = {};
    return {
      pid: 99,
      stdout: { on: () => {} },
      stderr: { on: () => {} },
      on: (event, fn) => {
        listeners[event] = fn;
        if (event === 'error') setTimeout(() => listeners.error?.(new Error('spawn EACCES')), 0);
      },
      kill: () => {},
    };
  };
  const h = await harness({ spawnImpl });
  try {
    await h.store.createPilot(pilotInput({ gate: { command: 'blocked-cmd', timeoutMs: 1000 } }));
    await h.supervisor.tick();
    assert.equal(h.registry.created.length, 0);
    const skips = (await h.log.tail({})).filter((e) => e.event === 'skipped');
    assert.match(skips[0].reason, /run gate failed:/i);
  } finally {
    await h.cleanup();
  }
});

test('I2/I3: a gate that times out on Windows is killed via the injected killProcessTree dependencies, not the real OS', async () => {
  const spawnSyncCalls = [];
  const spawnOpts = [];
  const spawnImpl = (command, opts) => {
    spawnOpts.push(opts);
    return {
      pid: 555,
      stdout: { on: () => {} },
      stderr: { on: () => {} },
      on: () => {}, // never emits exit/error - this gate hangs forever
      kill: () => {},
    };
  };
  const spawnSyncImpl = (cmd, args, opts) => {
    spawnSyncCalls.push({ cmd, args, opts });
    return { status: 0 };
  };
  const h = await harness({
    spawnImpl, platform: 'win32', spawnSyncImpl, killImpl: () => { throw new Error('must not call the real killImpl on win32'); },
  });
  try {
    await h.store.createPilot(pilotInput({ gate: { command: 'sleep forever', timeoutMs: 1000 } }));
    await h.supervisor.tick();
    assert.equal(h.registry.created.length, 0);
    const skips = (await h.log.tail({})).filter((e) => e.event === 'skipped');
    assert.match(skips[0].reason, /timed out/i);
    assert.equal(spawnSyncCalls.length, 1, 'the timeout kill went through the injected spawnSyncImpl, not a real taskkill');
    assert.equal(spawnSyncCalls[0].cmd, 'taskkill');
    assert.ok(spawnSyncCalls[0].args.includes('555'));
    assert.notEqual(spawnOpts[0].detached, true, 'on Windows the gate must NOT be detached - taskkill /t already walks the tree');
  } finally {
    await h.cleanup();
  }
});

test('I3: a gate that times out on POSIX is killed as a process GROUP via the injected killImpl, not just the shell pid', async () => {
  const killCalls = [];
  const spawnOpts = [];
  const spawnImpl = (command, opts) => {
    spawnOpts.push(opts);
    return {
      pid: 777,
      stdout: { on: () => {} },
      stderr: { on: () => {} },
      on: () => {}, // never emits exit/error - this gate hangs forever
      kill: () => {},
    };
  };
  const killImpl = (pid, signal) => { killCalls.push({ pid, signal }); };
  const h = await harness({ spawnImpl, platform: 'linux', killImpl });
  try {
    await h.store.createPilot(pilotInput({ gate: { command: 'sleep forever', timeoutMs: 1000 } }));
    await h.supervisor.tick();
    assert.equal(h.registry.created.length, 0);
    const skips = (await h.log.tail({})).filter((e) => e.event === 'skipped');
    assert.match(skips[0].reason, /timed out/i);
    assert.equal(killCalls.length, 1);
    assert.equal(killCalls[0].pid, -777, 'a negative pid signals the whole process GROUP, not just the shell');
    assert.equal(killCalls[0].signal, 'SIGKILL');
    assert.equal(spawnOpts[0].detached, true, 'the gate must be spawned detached on POSIX, or killing -pid would not reach it');
  } finally {
    await h.cleanup();
  }
});

test('I4: a malformed pilot record (missing schedule) is skipped without crashing the heartbeat for the pilots after it', async () => {
  const h = await harness();
  try {
    const good = await h.store.createPilot(pilotInput({ name: 'Good' }));
    const raw = JSON.parse(await readFile(h.store.filePath, 'utf8'));
    raw.pilots.unshift({
      id: 'p-bad', name: 'Bad', enabled: true, cwd: '/repo', provider: 'claude',
      mode: 'acceptEdits', prompt: 'do the thing', lastRunAt: null, consecutiveFailures: 0,
      // `schedule` is deliberately absent - a hand-edited or partially-migrated record.
    });
    await writeFile(h.store.filePath, JSON.stringify(raw));

    await h.supervisor.tick();

    assert.equal(h.registry.created.length, 1, 'the well-formed pilot after the malformed one still fires');
    assert.equal(h.registry.created[0].name, 'Good');
    const skips = (await h.log.tail({})).filter((e) => e.event === 'skipped' && e.pilotId === 'p-bad');
    assert.equal(skips.length, 1, 'the malformed record is logged once, not once per heartbeat');

    h.advanceClock(HEARTBEAT_MS);
    await h.supervisor.tick();
    const skipsAfter = (await h.log.tail({})).filter((e) => e.event === 'skipped' && e.pilotId === 'p-bad');
    assert.equal(skipsAfter.length, 1, 'still deduped on the next heartbeat');
    void good;
  } finally {
    await h.cleanup();
  }
});

test('I5: a createSession failure stamps lastRunAt even when the log append itself fails', async () => {
  const h = await harness();
  try {
    const p = await h.store.createPilot(pilotInput());
    h.registry.failCreateWith = new Error('no such directory');
    const originalAppend = h.log.append.bind(h.log);
    h.log.append = async (entry) => {
      if (entry.event === 'errored') throw new Error('disk full');
      return originalAppend(entry);
    };

    await h.supervisor.tick();
    await h.supervisor.drain();

    const after = await h.store.getPilot(p.id);
    assert.equal(after.lastOutcome, 'errored');
    assert.equal(after.lastRunAt, h.now(), 'the store write is the safety property and must not depend on the log append succeeding');
  } finally {
    await h.cleanup();
  }
});

test('I5: a fired-event log append failure does not stop the prompt from being sent', async () => {
  const h = await harness();
  try {
    await h.store.createPilot(pilotInput());
    const originalAppend = h.log.append.bind(h.log);
    h.log.append = async (entry) => {
      if (entry.event === 'fired') throw new Error('disk full');
      return originalAppend(entry);
    };

    await h.supervisor.tick();

    assert.equal(h.registry.created.length, 1, 'the session was still created despite the log write failing');
    assert.deepEqual(h.registry.inputs, [{ id: 's-1', text: 'do the thing' }]);
  } finally {
    await h.cleanup();
  }
});

test('I6: a stop()/start() cycle does not drop the removal listener - a run finishing after restart is still recorded', async () => {
  const h = await harness();
  try {
    const p = await h.store.createPilot(pilotInput());
    await h.supervisor.tick();
    assert.equal(h.registry.created.length, 1);

    await h.supervisor.stop();
    h.supervisor.start();

    h.registry.emitRemoved('s-1', 'closed');
    await h.supervisor.drain();

    assert.deepEqual(h.supervisor.status(), [], 'the in-memory lock was cleared after the session was removed post-restart');
    const after = await h.store.getPilot(p.id);
    assert.equal(after.lastOutcome, 'closed-externally', 'the terminal outcome was recorded even though removal happened after a stop()/start() cycle');
  } finally {
    await h.cleanup();
  }
});

test('I7: drain() awaits a promise added DURING the drain, not just a snapshot taken at call time', async () => {
  const h = await harness();
  try {
    const pilotA = await h.store.createPilot(pilotInput({ name: 'A' }));
    const pilotB = await h.store.createPilot(pilotInput({ name: 'B' }));
    await h.supervisor.tick(); // fires A
    await h.supervisor.tick(); // fires B (default maxConcurrentRuns is 2)
    assert.equal(h.registry.created.length, 2);

    const sessionFor = (name) => [...h.registry.rows.values()].find((r) => r.name === name)?.id;
    const sessionA = sessionFor('A');
    const sessionB = sessionFor('B');

    let chained = false;
    const originalRecordRun = h.store.recordRun.bind(h.store);
    h.store.recordRun = async (pilotId, patch) => {
      const result = await originalRecordRun(pilotId, patch);
      if (pilotId === pilotA.id && !chained) {
        chained = true;
        // While A's outcome is still being recorded, B's session is removed too -
        // this is what adds a NEW promise to `pending` mid-drain.
        h.registry.emitRemoved(sessionB, 'closed');
      }
      return result;
    };

    h.registry.emitRemoved(sessionA, 'closed');
    await h.supervisor.drain();

    const afterB = await h.store.getPilot(pilotB.id);
    assert.equal(afterB.lastOutcome, 'closed-externally', 'drain() must not return before a run added mid-drain also finishes');
  } finally {
    await h.cleanup();
  }
});

test('M8: a gate whose failing output changes on every run still dedupes to one skip line', async () => {
  let n = 0;
  const spawnImpl = () => {
    n += 1;
    const out = `nothing to do - build ${Date.now()}-${n}\n`; // different text every call
    const listeners = {};
    return {
      pid: 4242,
      stdout: { on: (_e, fn) => fn(Buffer.from(out)) },
      stderr: { on: () => {} },
      on: (event, fn) => { listeners[event] = fn; setTimeout(() => listeners.exit?.(1), 0); },
      kill: () => {},
    };
  };
  const h = await harness({ spawnImpl });
  try {
    await h.store.createPilot(pilotInput({ gate: { command: 'git status', timeoutMs: 5000 } }));
    await h.supervisor.tick();
    await h.supervisor.tick();
    await h.supervisor.tick();

    assert.equal(h.registry.created.length, 0);
    const skips = (await h.log.tail({})).filter((e) => e.event === 'skipped');
    assert.equal(skips.length, 1, 'a gate whose stdout embeds a changing value must dedupe by KIND, not by exact text');
  } finally {
    await h.cleanup();
  }
});

test('M11: a provider probe that never resolves is bounded by a timeout and treated as unavailable', async () => {
  const providers = {
    getProvider: (id) => ({ id, label: id, efforts: ['low'], isAvailable: () => new Promise(() => {}) }),
  };
  const h = await harness({ providers, providerProbeTimeoutMs: 20 });
  try {
    await h.store.createPilot(pilotInput());
    await h.supervisor.tick();
    assert.equal(h.registry.created.length, 0, 'a probe that never resolves must not wedge the heartbeat');
    const skips = (await h.log.tail({})).filter((e) => e.event === 'skipped');
    assert.match(skips[0].reason, /not available/i);
  } finally {
    await h.cleanup();
  }
});

test('M12: a rate-limited pilot never probes provider availability at all (the free checks run first)', async () => {
  let probeCalls = 0;
  const providers = {
    getProvider: (id) => ({ id, label: id, efforts: ['low'], isAvailable: async () => { probeCalls += 1; return true; } }),
  };
  const h = await harness({ providers });
  try {
    await h.store.createPilot(pilotInput());
    h.registry.rows.set('other', {
      id: 'other', provider: 'claude',
      rateLimitHit: { resetsAt: h.now() + 60 * MIN, rateLimitType: 'five_hour' },
    });
    await h.supervisor.tick();
    assert.equal(h.registry.created.length, 0);
    assert.equal(probeCalls, 0, 'a rate-limited pilot must not probe provider availability at all');
  } finally {
    await h.cleanup();
  }
});

test('M12: a spend-capped pilot never probes provider availability either', async () => {
  let probeCalls = 0;
  const providers = {
    getProvider: (id) => ({ id, label: id, efforts: ['low'], isAvailable: async () => { probeCalls += 1; return true; } }),
  };
  const h = await harness({ providers });
  try {
    await h.store.updateSettings({ dailyCostCapUsd: 1 });
    await h.store.createPilot(pilotInput());
    await h.log.append({ event: 'finished', pilotId: 'x', pilotName: 'x', costUsd: 5, ts: h.now() });
    await h.supervisor.tick();
    assert.equal(h.registry.created.length, 0);
    assert.equal(probeCalls, 0, 'a spend-capped pilot must not probe provider availability at all');
  } finally {
    await h.cleanup();
  }
});

// --- Round 2 findings ---------------------------------------------------

test('Important-1: an attachPilot rejection releases the reservation instead of leaking it - the pilot fires successfully on the very next heartbeat', async () => {
  const h = await harness();
  try {
    await h.store.createPilot(pilotInput());
    const originalCreateSession = h.registry.createSession;
    // Force the pid to be non-null so the tracker.attachPilot path is
    // actually reached - the eager `row.handle?.trackedPid` read is inert
    // today (round 1 left it untouched on purpose), and this bug is
    // dormant until the very next task makes that read live.
    h.registry.createSession = (opts) => {
      const row = originalCreateSession(opts);
      row.handle.trackedPid = 4242;
      return row;
    };
    let attachCalls = 0;
    h.tracker.attachPilot = async () => {
      attachCalls += 1;
      if (attachCalls === 1) throw new Error('runtime.json write failed');
    };

    await h.supervisor.tick();
    assert.deepEqual(h.supervisor.status(), [], 'a rejected attachPilot must not leave a permanent reservation');
    assert.equal(h.registry.closed.length, 1, 'the untracked session created before the rejection is closed rather than leaked');
    assert.deepEqual(h.registry.inputs, [], 'no prompt was sent for the abandoned attempt');

    await h.supervisor.tick();
    assert.equal(attachCalls, 2, 'the pilot was able to attempt firing again on the very next heartbeat - it was not wedged');
    assert.deepEqual(h.supervisor.status().map((r) => r.sessionId), ['s-2'], 'the second attempt succeeded and is now tracked as a real run');
    assert.deepEqual(h.registry.inputs, [{ id: 's-2', text: 'do the thing' }]);
  } finally {
    await h.cleanup();
  }
});

// --- Final fix wave findings --------------------------------------------

test('Critical-1: a session that dies during the attachPilot await does not resurrect as a phantom run', async () => {
  const h = await harness();
  try {
    await h.store.createPilot(pilotInput());
    const originalCreateSession = h.registry.createSession;
    // Codex assigns trackedPid synchronously (unlike Grok's async IIFE), so
    // force a non-null pid to reach the attachPilot path this bug lives in.
    h.registry.createSession = (opts) => {
      const row = originalCreateSession(opts);
      row.handle.trackedPid = 4242;
      return row;
    };
    let attachCalls = 0;
    h.tracker.attachPilot = async (pid, pilotId) => {
      attachCalls += 1;
      if (attachCalls > 1) return; // second firing attaches cleanly
      // Simulate the codex app-server dying while this await is in flight:
      // onSessionRemoved fires synchronously (deleting the reservation and
      // recording a real 'errored' outcome) before attachPilot's own promise
      // settles.
      const [sessionId] = [...h.registry.rows.keys()].slice(-1);
      h.registry.emitRemoved(sessionId, 'error');
    };

    await h.supervisor.tick();
    assert.deepEqual(h.supervisor.status(), [], 'no phantom run may remain after the session died mid-attach');
    assert.deepEqual(h.registry.inputs, [], 'no prompt was sent to a session that had already died');

    await h.supervisor.tick();
    assert.equal(attachCalls, 2, 'the pilot fires again on the very next heartbeat rather than being wedged forever');
    assert.deepEqual(h.supervisor.status().map((r) => r.sessionId), ['s-2'], 'the second attempt is tracked as a real run');
  } finally {
    await h.supervisor.drain();
    await h.cleanup();
  }
});

test('a session that dies during the attachPilot await still has its pilot detached from the tracker', async () => {
  const h = await harness();
  try {
    await h.store.createPilot(pilotInput());
    const originalCreateSession = h.registry.createSession;
    h.registry.createSession = (opts) => {
      const row = originalCreateSession(opts);
      row.handle.trackedPid = 4242;
      return row;
    };
    const detached = [];
    h.tracker.attachPilot = async () => {
      const [sessionId] = [...h.registry.rows.keys()].slice(-1);
      h.registry.emitRemoved(sessionId, 'error');
    };
    h.tracker.detachPilot = async (pid, pilotId) => { detached.push([pid, pilotId]); };

    await h.supervisor.tick();
    const [pilot] = await h.store.listPilots();
    assert.deepEqual(detached, [[4242, pilot.id]]);
  } finally {
    await h.supervisor.drain();
    await h.cleanup();
  }
});

// Parked residual from the final scoped re-review, picked up here: the bail
// above checks that SOME reservation exists, not that it is still THIS
// firing's. A run-now landing in the gap left by onSessionRemoved claims a
// fresh one for the same pilot, and the earlier firing then stamps its own
// dead session's bookkeeping onto it and prompts a row that no longer exists.
test('Critical-1 follow-up: a firing whose session died mid-attach does not stamp itself onto a DIFFERENT reservation claimed in the gap', async () => {
  const h = await harness();
  try {
    await h.store.createPilot(pilotInput());
    const originalCreateSession = h.registry.createSession;
    // Codex assigns trackedPid synchronously, so force a non-null pid to
    // reach the attachPilot await this race lives in - same reason as above.
    h.registry.createSession = (opts) => {
      const row = originalCreateSession(opts);
      row.handle.trackedPid = 4242;
      return row;
    };
    h.supervisor.start();

    let attachCalls = 0;
    h.tracker.attachPilot = async () => {
      attachCalls += 1;
      if (attachCalls > 1) return; // the second firing attaches cleanly
      // s-1 dies while this await is in flight: onSessionRemoved deletes the
      // first firing's reservation synchronously...
      h.registry.emitRemoved('s-1', 'error');
      // ...and a run-now lands in the gap it left, claiming a reservation of
      // its own for the same pilot and running all the way to its prompt.
      await h.supervisor.runNow('p-1');
    };

    await h.supervisor.runNow('p-1');

    assert.deepEqual(
      h.registry.inputs,
      [{ id: 's-2', text: 'do the thing' }],
      'only the live session was prompted - the dead s-1 was not, and s-2 was not prompted twice',
    );
    const fired = (await h.log.tail({})).filter((e) => e.event === 'fired');
    assert.deepEqual(
      fired.map((e) => e.sessionId),
      ['s-2'],
      'no fired event was recorded for a session that had already been removed',
    );
    assert.deepEqual(
      h.supervisor.status().map((r) => ({ sessionId: r.sessionId, blocked: r.blocked })),
      [{ sessionId: 's-2', blocked: false }],
      'the surviving reservation is the second firing\'s own, still tracking s-2',
    );
    assert.equal(attachCalls, 2, 'both firings reached attachPilot - the race actually happened');
  } finally {
    await h.supervisor.drain();
    await h.cleanup();
  }
});

test('Important-2: the provider-probe timeout is driven by the injected timer, not a real delay', async () => {
  const timeoutCalls = [];
  const clearedCalls = [];
  let nextId = 1;
  const pendingTimers = new Map();
  const setTimeoutImpl = (fn, ms) => {
    const id = nextId++;
    pendingTimers.set(id, fn);
    timeoutCalls.push({ id, ms });
    return id;
  };
  const clearTimeoutImpl = (id) => { clearedCalls.push(id); pendingTimers.delete(id); };
  const providers = {
    getProvider: (id) => ({ id, label: id, efforts: ['low'], isAvailable: () => new Promise(() => {}) }),
  };
  const h = await harness({ providers, providerProbeTimeoutMs: 5000, setTimeoutImpl, clearTimeoutImpl });
  try {
    await h.store.createPilot(pilotInput());
    const tickPromise = h.supervisor.tick();
    await pollUntil(() => pendingTimers.size > 0, { message: 'the provider-probe timeout was never armed' });
    assert.equal(timeoutCalls.length, 1);
    assert.equal(timeoutCalls[0].ms, 5000, 'the injected timer was armed with providerProbeTimeoutMs, not a real setTimeout');
    // Fire it ourselves - no real delay was ever waited on.
    for (const fn of [...pendingTimers.values()]) fn();
    await tickPromise;

    assert.equal(h.registry.created.length, 0, 'the timed-out probe still resulted in a skip');
    const skips = (await h.log.tail({})).filter((e) => e.event === 'skipped');
    assert.match(skips[0].reason, /not available/i);
  } finally {
    await h.cleanup();
  }
});

test('Important-2: a probe that resolves before the timeout clears the injected timer handle rather than leaking it', async () => {
  const clearedCalls = [];
  let nextId = 1;
  const setTimeoutImpl = () => nextId++;
  const clearTimeoutImpl = (id) => clearedCalls.push(id);
  const h = await harness({ providerProbeTimeoutMs: 5000, setTimeoutImpl, clearTimeoutImpl });
  try {
    await h.store.createPilot(pilotInput());
    await h.supervisor.tick();
    assert.equal(h.registry.created.length, 1);
    assert.equal(clearedCalls.length, 1, 'the timeout handle must be cleared once the probe wins the race, not left dangling');
  } finally {
    await h.cleanup();
  }
});

test('Important-3: stop() kills an in-flight gate on POSIX via the injected killImpl and does not hang waiting for it', async () => {
  const killCalls = [];
  const spawnCalls = [];
  const spawnImpl = () => {
    spawnCalls.push(true);
    return {
      pid: 888,
      stdout: { on: () => {} },
      stderr: { on: () => {} },
      on: () => {}, // never emits exit/error on its own - only stop() ends it
      kill: () => {},
    };
  };
  const killImpl = (pid, signal) => { killCalls.push({ pid, signal }); };
  const h = await harness({ spawnImpl, platform: 'linux', killImpl });
  try {
    await h.store.createPilot(pilotInput({ gate: { command: 'sleep forever', timeoutMs: 60_000 } }));
    const tickPromise = h.supervisor.tick();
    await pollUntil(() => spawnCalls.length > 0, { message: 'the gate was never spawned' });
    await h.supervisor.stop();
    await tickPromise;

    assert.equal(killCalls.length, 1, 'stop() must kill the in-flight gate via the same kill path the timeout uses');
    assert.equal(killCalls[0].pid, -888, 'a negative pid signals the whole process GROUP on POSIX');
    assert.equal(killCalls[0].signal, 'SIGKILL');
    assert.equal(h.registry.created.length, 0, 'the pilot never fired because the gate was killed, not because it exited 0');
  } finally {
    await h.cleanup();
  }
});

test('Important-3: stop() kills an in-flight gate on Windows via the injected killProcessTree dependencies', async () => {
  const spawnSyncCalls = [];
  const spawnCalls = [];
  const spawnImpl = () => {
    spawnCalls.push(true);
    return {
      pid: 999,
      stdout: { on: () => {} },
      stderr: { on: () => {} },
      on: () => {},
      kill: () => {},
    };
  };
  const spawnSyncImpl = (cmd, args, opts) => {
    spawnSyncCalls.push({ cmd, args, opts });
    return { status: 0 };
  };
  const h = await harness({
    spawnImpl, platform: 'win32', spawnSyncImpl, killImpl: () => { throw new Error('must not call the real killImpl on win32'); },
  });
  try {
    await h.store.createPilot(pilotInput({ gate: { command: 'sleep forever', timeoutMs: 60_000 } }));
    const tickPromise = h.supervisor.tick();
    await pollUntil(() => spawnCalls.length > 0, { message: 'the gate was never spawned' });
    await h.supervisor.stop();
    await tickPromise;

    assert.equal(spawnSyncCalls.length, 1, 'the stop()-triggered kill went through the injected spawnSyncImpl, not a real taskkill');
    assert.equal(spawnSyncCalls[0].cmd, 'taskkill');
    assert.ok(spawnSyncCalls[0].args.includes('999'));
    assert.equal(h.registry.created.length, 0);
  } finally {
    await h.cleanup();
  }
});

test('the cross-pilot cap race is closed too: two overlapping runNow calls for DIFFERENT pilots hit maxConcurrentRuns at most once', async () => {
  const resolvers = [];
  const providers = {
    getProvider: (id) => ({
      id, label: id, efforts: ['low'],
      isAvailable: () => new Promise((resolve) => resolvers.push(resolve)),
    }),
  };
  const h = await harness({ providers });
  try {
    // Fix round 1 (I5): runNow now refuses on an unstarted supervisor.
    h.supervisor.start();
    await h.store.updateSettings({ maxConcurrentRuns: 1 });
    const pB = await h.store.createPilot(pilotInput({ name: 'B' }));
    const pC = await h.store.createPilot(pilotInput({ name: 'C' }));

    const callB = h.supervisor.runNow(pB.id);
    const callC = h.supervisor.runNow(pC.id);

    while (resolvers.length < 2) {
      await new Promise((r) => setTimeout(r, 0));
    }
    resolvers.forEach((resolve) => resolve(true));

    const results = await Promise.all([callB, callC]);
    const fired = results.filter((r) => r.fired);
    const blocked = results.filter((r) => !r.fired);
    assert.equal(fired.length, 1, 'the concurrency cap allows exactly one of the two overlapping different-pilot calls to fire');
    assert.equal(blocked.length, 1);
    assert.match(blocked[0].reason, /already running/i);
    assert.equal(h.registry.created.length, 1, 'only one session was ever created across two different pilots');
  } finally {
    await h.cleanup();
  }
});

test('a null entry in pilots is skipped without crashing the heartbeat, and dedupes like any other malformed record', async () => {
  const h = await harness();
  try {
    await h.store.createPilot(pilotInput({ name: 'Good' }));
    const raw = JSON.parse(await readFile(h.store.filePath, 'utf8'));
    raw.pilots.unshift(null);
    await writeFile(h.store.filePath, JSON.stringify(raw));

    await h.supervisor.tick();
    assert.equal(h.registry.created.length, 1, 'the well-formed pilot after the null entry still fires');
    assert.equal(h.registry.created[0].name, 'Good');
    const skips = (await h.log.tail({})).filter((e) => e.event === 'skipped' && e.pilotId === null);
    assert.equal(skips.length, 1, 'a null pilot record is logged once, not once per heartbeat');

    h.advanceClock(HEARTBEAT_MS);
    await h.supervisor.tick();
    const skipsAfter = (await h.log.tail({})).filter((e) => e.event === 'skipped' && e.pilotId === null);
    assert.equal(skipsAfter.length, 1, 'still deduped on the next heartbeat');
  } finally {
    await h.cleanup();
  }
});

test('M12 label hoist: a rate-limited pilot\'s skip message uses the provider\'s display label, not its raw id', async () => {
  const providers = {
    getProvider: (id) => ({ id, label: 'Grok', efforts: ['low'], isAvailable: async () => true }),
  };
  const h = await harness({ providers });
  try {
    await h.store.createPilot(pilotInput({ provider: 'grok', effort: 'low' }));
    h.registry.rows.set('other', {
      id: 'other', provider: 'grok',
      rateLimitHit: { resetsAt: h.now() + 60 * MIN, rateLimitType: 'five_hour' },
    });
    await h.supervisor.tick();
    assert.equal(h.registry.created.length, 0);
    const skips = (await h.log.tail({})).filter((e) => e.event === 'skipped');
    assert.match(skips[0].reason, /Grok is rate limited/, 'uses descriptor.label ("Grok"), not the raw provider id ("grok")');
  } finally {
    await h.cleanup();
  }
});

test('M12 label hoist: a pilot with an unknown provider that is also rate-limited reports the unknown provider first', async () => {
  const providers = {
    getProvider: (id) => { throw new Error(`unknown provider: ${id}`); },
  };
  const h = await harness({ providers });
  try {
    await h.store.createPilot(pilotInput({ provider: 'bogus' }));
    h.registry.rows.set('other', {
      id: 'other', provider: 'bogus',
      rateLimitHit: { resetsAt: h.now() + 60 * MIN, rateLimitType: 'five_hour' },
    });
    await h.supervisor.tick();
    assert.equal(h.registry.created.length, 0);
    const skips = (await h.log.tail({})).filter((e) => e.event === 'skipped');
    assert.match(skips[0].reason, /unknown provider/i, 'the more actionable "unknown provider" message wins over the rate-limit one');
  } finally {
    await h.cleanup();
  }
});

// --- Round 3 findings ---------------------------------------------------

test("New-1: stop() during an in-flight heartbeat drains rather than continuing - a later due pilot is not fired once A's killed gate unblocks the loop", async () => {
  const spawnCalls = [];
  const spawnImpl = () => {
    spawnCalls.push(true);
    return {
      pid: 777,
      stdout: { on: () => {} },
      stderr: { on: () => {} },
      on: () => {}, // never emits exit/error - only stop()'s kill loop resolves it
      kill: () => {},
    };
  };
  const h = await harness({ spawnImpl, platform: 'linux', killImpl: () => {} });
  try {
    await h.store.createPilot(pilotInput({ name: 'A', gate: { command: 'sleep forever', timeoutMs: 60_000 } }));
    await h.store.createPilot(pilotInput({ name: 'B' })); // no gate - would fire immediately once evaluate() reached it
    const tickPromise = h.supervisor.tick();
    await pollUntil(() => spawnCalls.length > 0, { message: "pilot A's gate was never spawned" });

    await h.supervisor.stop();
    await tickPromise;

    assert.equal(h.registry.created.length, 0, 'B must not fire during a draining shutdown - before the fix, killing A\'s gate unblocked evaluate() and let it continue to B');
    assert.equal(spawnCalls.length, 1, 'no further gates were spawned either');
  } finally {
    await h.cleanup();
  }
});

test('New-1: stop() does not let the heartbeat spawn a fresh detached gate for the next due pilot either', async () => {
  const spawnCalls = [];
  const spawnImpl = () => {
    const pid = 700 + spawnCalls.length;
    spawnCalls.push(pid);
    return {
      pid,
      stdout: { on: () => {} },
      stderr: { on: () => {} },
      on: () => {},
      kill: () => {},
    };
  };
  const h = await harness({ spawnImpl, platform: 'linux', killImpl: () => {} });
  try {
    await h.store.createPilot(pilotInput({ name: 'A', gate: { command: 'sleep forever', timeoutMs: 60_000 } }));
    await h.store.createPilot(pilotInput({ name: 'B', gate: { command: 'sleep forever', timeoutMs: 60_000 } }));
    const tickPromise = h.supervisor.tick();
    await pollUntil(() => spawnCalls.length > 0, { message: "pilot A's gate was never spawned" });

    await h.supervisor.stop();
    await tickPromise;

    assert.equal(spawnCalls.length, 1, "B's own gate must not spawn once shutdown is draining - stop()'s kill loop already ran and nothing kills a gate spawned after it");
    assert.equal(h.registry.created.length, 0);
  } finally {
    await h.cleanup();
  }
});

test('New-1: fire() and runGate() both refuse new work directly once stopped, independent of the evaluate() loop check (runNow reaches them without going through that loop)', async () => {
  const spawnCalls = [];
  const spawnImpl = () => {
    spawnCalls.push(true);
    return { pid: 555, stdout: { on: () => {} }, stderr: { on: () => {} }, on: () => {}, kill: () => {} };
  };
  const h = await harness({ spawnImpl, platform: 'linux', killImpl: () => {} });
  try {
    const pilot = await h.store.createPilot(pilotInput({ gate: { command: 'sleep forever', timeoutMs: 60_000 } }));
    await h.supervisor.stop(); // no heartbeat ever ran - stop() still latches `stopping` for next callers

    const result = await h.supervisor.runNow(pilot.id);
    assert.equal(result.fired, false, 'runNow must not fire once autopilot is stopped');
    assert.equal(spawnCalls.length, 0, 'runGate must refuse to spawn once stopped, even reached directly through runNow rather than through evaluate()');
    assert.equal(h.registry.created.length, 0);
  } finally {
    await h.cleanup();
  }
});

test('Round 3 New-2 (end-to-end): the well-formed pilot beside a null store entry records its terminal outcome and does not re-fire on the next heartbeat', async () => {
  const h = await harness();
  try {
    await h.store.createPilot(pilotInput({ name: 'Good' }));
    const raw = JSON.parse(await readFile(h.store.filePath, 'utf8'));
    raw.pilots.unshift(null);
    await writeFile(h.store.filePath, JSON.stringify(raw));

    await h.supervisor.tick();
    assert.equal(h.registry.created.length, 1, 'the well-formed pilot fires despite the null entry beside it');

    h.registry.emitRemoved('s-1', 'closed');
    await h.supervisor.drain();

    const storedGood = JSON.parse(await readFile(h.store.filePath, 'utf8')).pilots.find((p) => p && p.name === 'Good');
    assert.equal(storedGood.lastRunAt, h.now(), 'recordRun must stamp lastRunAt despite the null entry sharing the pilots array - the round-2 guard only covered the READ path, not this write path');
    assert.equal(storedGood.lastOutcome, 'closed-externally');

    h.advanceClock(HEARTBEAT_MS);
    await h.supervisor.tick();
    assert.equal(h.registry.created.length, 1, 'lastRunAt was recorded, so the pilot is not due again - before the store fix, the swallowed recordRun failure left lastRunAt null and this fired a fresh, billing session every heartbeat instead');
  } finally {
    await h.cleanup();
  }
});

// --- Task 6: terminal outcomes, completion, and the stall backstop ------

test('completion needs idle AND an empty queue AND no pending approval AND at least one result', async () => {
  const h = await harness();
  try {
    const p = await h.store.createPilot(pilotInput());
    await h.supervisor.tick();
    const row = h.registry.get('s-1');

    // Freshly created: idle before the prompt even lands. Closing here would
    // be wrong, which is exactly why sawResult is load-bearing.
    row.state = 'idle';
    await h.supervisor.tick();
    assert.deepEqual(h.registry.closed, [], 'no result yet - not complete');

    h.registry.advance('s-1', { result: true, state: 'idle' });
    await h.supervisor.tick();
    await h.supervisor.drain();

    assert.deepEqual(h.registry.closed, ['s-1']);
    // M10: named explicitly, not just incidentally pinned by the deepEqual
    // below - without the settledThisTick fix this would be 2, one spurious
    // re-fire in the same tick reviewRuns recorded the completion in.
    assert.equal(h.registry.created.length, 1, 'the completed pilot must not re-fire in the same tick it completed in');
    const after = await h.store.getPilot(p.id);
    assert.equal(after.lastOutcome, 'finished');
    assert.equal(after.consecutiveFailures, 0);
    assert.equal(after.lastRunAt, h.now());
    const events = (await h.log.tail({})).map((e) => e.event);
    // The middle tick still sees an unfinished, unchanged run: blockingReason
    // reports 'already running', and fire() cleared the dedupe cache when it
    // fired, so this first post-fire check logs exactly once - the same
    // "one skip line per run" mechanic asserted by the lock-skip test above.
    assert.deepEqual(events, ['fired', 'skipped', 'finished']);
  } finally {
    await h.cleanup();
  }
});

test('a non-empty queue or a pending approval defers completion', async () => {
  const h = await harness();
  try {
    await h.store.createPilot(pilotInput());
    await h.supervisor.tick();
    const row = h.registry.get('s-1');
    h.registry.advance('s-1', { result: true, state: 'idle' });

    row.queue = [{ id: 'q1', text: 'later' }];
    await h.supervisor.tick();
    assert.deepEqual(h.registry.closed, []);

    row.queue = [];
    row.pendingApprovals = [{ requestId: 'r1', toolName: 'Bash' }];
    await h.supervisor.tick();
    assert.deepEqual(h.registry.closed, []);

    row.pendingApprovals = [];
    await h.supervisor.tick();
    await h.supervisor.drain();
    assert.deepEqual(h.registry.closed, ['s-1']);
  } finally {
    await h.cleanup();
  }
});

test('a finished run records the session cost, and flags an unpriced model', async () => {
  const h = await harness();
  try {
    await h.store.createPilot(pilotInput());
    await h.supervisor.tick();
    const row = h.registry.get('s-1');
    row.usageAcc = { snapshot: () => ({ costUsd: 1.75, unpriced: ['some-new-model'] }) };
    h.registry.advance('s-1', { result: true, state: 'idle' });

    h.advanceClock(90_000);
    await h.supervisor.tick();
    await h.supervisor.drain();

    const finished = (await h.log.tail({})).find((e) => e.event === 'finished');
    assert.equal(finished.costUsd, 1.75);
    assert.equal(finished.costUnpriced, true);
    assert.equal(finished.durationMs, 90_000);
  } finally {
    await h.cleanup();
  }
});

test('a row removed with reason "error" records errored and increments the failure count', async () => {
  const h = await harness();
  try {
    const p = await h.store.createPilot(pilotInput());
    await h.supervisor.tick();
    h.registry.emitRemoved('s-1', 'error');
    await h.supervisor.drain();

    const after = await h.store.getPilot(p.id);
    assert.equal(after.lastOutcome, 'errored');
    assert.equal(after.consecutiveFailures, 1);
    assert.equal(after.lastRunAt, h.now(), 'stamped, so this is not a 15-second spawn loop');
    assert.ok((await h.log.tail({})).some((e) => e.event === 'errored'));
  } finally {
    await h.cleanup();
  }
});

test('a human closing the pilot\'s session records closed-externally and is NOT a failure', async () => {
  const h = await harness();
  try {
    const p = await h.store.createPilot(pilotInput());
    await h.store.recordRun(p.id, { consecutiveFailures: 3 });
    await h.supervisor.tick();

    // The DELETE route / "Close session" button, not us.
    h.registry.closeSession('s-1');
    await h.supervisor.drain();

    const after = await h.store.getPilot(p.id);
    assert.equal(after.lastOutcome, 'closed-externally');
    assert.equal(after.consecutiveFailures, 0, 'a human close is intentional, not a failure');
    assert.equal(after.lastRunAt, h.now());
  } finally {
    await h.cleanup();
  }
});

test('a stalled run is force-closed as timed-out once maxTurnStallMs passes with no new events', async () => {
  const h = await harness();
  try {
    const p = await h.store.createPilot(pilotInput({ maxTurnStallMs: 10 * MIN }));
    await h.supervisor.tick();

    h.advanceClock(5 * MIN);
    h.registry.advance('s-1', { seq: 40 });   // progress resets the stall clock
    await h.supervisor.tick();
    assert.deepEqual(h.registry.closed, []);

    h.advanceClock(9 * MIN);
    await h.supervisor.tick();
    assert.deepEqual(h.registry.closed, [], 'still under the backstop');

    h.advanceClock(2 * MIN);
    await h.supervisor.tick();
    await h.supervisor.drain();

    assert.deepEqual(h.registry.closed, ['s-1']);
    const after = await h.store.getPilot(p.id);
    assert.equal(after.lastOutcome, 'timed-out');
    assert.equal(after.consecutiveFailures, 1);
    assert.ok((await h.log.tail({})).some((e) => e.event === 'timed-out'));
  } finally {
    await h.cleanup();
  }
});

test('final fix wave, item 3: a hand-edited pilot missing maxTurnStallMs still gets the runaway backstop, via the documented default', async () => {
  const h = await harness();
  try {
    const p = await h.store.createPilot(pilotInput());
    await h.supervisor.tick(); // fires it - s-1 is now live

    const raw = JSON.parse(await readFile(h.store.filePath, 'utf8'));
    const rec = raw.pilots.find((x) => x.id === p.id);
    delete rec.maxTurnStallMs; // simulate a hand-edited / partially-migrated record
    await writeFile(h.store.filePath, JSON.stringify(raw));

    // `x >= undefined` is always false, so without the DEFAULT_MAX_TURN_STALL_MS
    // fallback this backstop would never fire, however long we wait. Advance
    // well past the documented 60-minute default with no progress at all.
    h.advanceClock(61 * MIN);
    await h.supervisor.tick();
    await h.supervisor.drain();

    assert.deepEqual(h.registry.closed, ['s-1'], 'the backstop must still fire even though maxTurnStallMs is undefined');
    const after = await h.store.getPilot(p.id);
    assert.equal(after.lastOutcome, 'timed-out');
  } finally {
    await h.cleanup();
  }
});

test('a run blocked on a pending approval is exempt from the stall backstop, logged once, and keeps the lock', async () => {
  const h = await harness();
  try {
    await h.store.createPilot(pilotInput({ maxTurnStallMs: 10 * MIN }));
    await h.supervisor.tick();
    h.registry.get('s-1').pendingApprovals = [{ requestId: 'r1', toolName: 'Bash' }];

    for (let i = 0; i < 4; i++) {
      h.advanceClock(30 * MIN);
      await h.supervisor.tick();
    }

    assert.deepEqual(h.registry.closed, [], 'blocked is waiting for a human, not a runaway');
    const blocked = (await h.log.tail({})).filter((e) => e.event === 'blocked');
    assert.equal(blocked.length, 1, 'logged once, not once per heartbeat');
    assert.equal(h.supervisor.status().length, 1, 'still holds the lock');
  } finally {
    await h.cleanup();
  }
});

test('five consecutive failures auto-disable the pilot and surface an actionable notification', async () => {
  const h = await harness();
  try {
    const p = await h.store.createPilot(pilotInput());
    for (let i = 1; i <= 5; i++) {
      // Clear the back-off each round so the next tick fires again.
      await h.store.recordRun(p.id, { lastRunAt: null, consecutiveFailures: i - 1 });
      await h.supervisor.tick();
      h.registry.emitRemoved(`s-${i}`, 'error');
      await h.supervisor.drain();
    }

    const after = await h.store.getPilot(p.id);
    assert.equal(after.consecutiveFailures, 5);
    assert.equal(after.enabled, false, 'auto-disabled');

    const notes = await h.supervisor.notifications();
    const disabled = notes.entries.find((e) => e.kind === 'auto-disabled');
    assert.equal(disabled.pilotId, p.id);
    assert.match(disabled.message, /re-enable/i);
  } finally {
    await h.cleanup();
  }
});

test('the spend cap NEVER kills a run already in flight', async () => {
  const h = await harness();
  try {
    await h.store.updateSettings({ dailyCostCapUsd: 1 });
    await h.store.createPilot(pilotInput({ maxTurnStallMs: 24 * 60 * MIN }));
    await h.supervisor.tick();
    assert.equal(h.registry.created.length, 1);

    // Blow way past the cap while the run is mid-flight.
    await h.log.append({ event: 'finished', pilotId: 'other', pilotName: 'other', costUsd: 999, ts: h.now() });
    h.advanceClock(HEARTBEAT_MS);
    await h.supervisor.tick();
    await h.supervisor.drain();

    // Killing an agent mid-edit to save a few cents trades a small cost for a
    // broken working tree. The cap is a precondition on FIRING only.
    assert.deepEqual(h.registry.closed, []);
    assert.equal(h.supervisor.status().length, 1, 'still running, still holding the lock');
  } finally {
    await h.cleanup();
  }
});

test('a successful run resets the failure count', async () => {
  const h = await harness();
  try {
    const p = await h.store.createPilot(pilotInput());
    await h.store.recordRun(p.id, { consecutiveFailures: 3 });
    await h.supervisor.tick();
    h.registry.advance('s-1', { result: true, state: 'idle' });
    await h.supervisor.tick();
    await h.supervisor.drain();
    assert.equal((await h.store.getPilot(p.id)).consecutiveFailures, 0);
  } finally {
    await h.cleanup();
  }
});

test('notifications project pending approvals on pilot-owned rows that a human must answer', async () => {
  const h = await harness();
  try {
    const p = await h.store.createPilot(pilotInput({ inputPolicy: 'ask' }));
    await h.supervisor.tick();
    h.registry.get('s-1').pendingApprovals = [{ requestId: 'r1', toolName: 'Bash', input: { command: 'rm -rf build' } }];

    const notes = await h.supervisor.notifications();
    const entry = notes.entries.find((e) => e.kind === 'needs-input');
    assert.equal(entry.pilotId, p.id);
    assert.equal(entry.sessionId, 's-1');
    assert.equal(entry.toolName, 'Bash');

    // Derived, never stored: the entry vanishes when the state it was
    // computed from is gone.
    h.registry.get('s-1').pendingApprovals = [];
    assert.equal((await h.supervisor.notifications()).entries.some((e) => e.kind === 'needs-input'), false);
  } finally {
    await h.cleanup();
  }
});

test('stop() awaits the in-flight tick and every pending outcome record', async () => {
  const h = await harness();
  try {
    const p = await h.store.createPilot(pilotInput());
    h.supervisor.start();
    await h.supervisor.tick();
    h.registry.emitRemoved('s-1', 'error');
    await h.supervisor.stop();
    assert.equal((await h.store.getPilot(p.id)).lastOutcome, 'errored', 'no write was left in flight');
  } finally {
    await h.cleanup();
  }
});

// --- Ruling F1: the late-arriving trackedPid ----------------------------

test('F1: a trackedPid that only appears on a later heartbeat is attached exactly once, and still detaches correctly on removal', async () => {
  const h = await harness();
  try {
    const attachCalls = [];
    h.tracker.attachPilot = async (pid, pilotId) => { attachCalls.push({ pid, pilotId }); };
    const detachCalls = [];
    h.tracker.detachPilot = async (pid, pilotId) => { detachCalls.push({ pid, pilotId }); };

    const p = await h.store.createPilot(pilotInput());
    await h.supervisor.tick();
    assert.equal(h.registry.get('s-1').handle.trackedPid, null, 'the pid has not appeared yet on this pass, as it would not for Grok\'s async IIFE assignment');
    assert.deepEqual(attachCalls, [], 'not attached yet - the pid has not appeared');

    // The pid arrives asynchronously, exactly as it really does for Grok
    // (an async IIFE behind a getter) and Codex (null on a cold app-server).
    h.registry.get('s-1').handle.trackedPid = 4242;
    h.advanceClock(HEARTBEAT_MS);
    await h.supervisor.tick();
    assert.deepEqual(attachCalls, [{ pid: 4242, pilotId: p.id }]);

    // A subsequent heartbeat must not attach the same pid again.
    h.advanceClock(HEARTBEAT_MS);
    await h.supervisor.tick();
    assert.equal(attachCalls.length, 1, 'attachPilot is called exactly once, not on every heartbeat after the pid appears');

    h.registry.emitRemoved('s-1', 'closed');
    await h.supervisor.drain();
    assert.deepEqual(detachCalls, [{ pid: 4242, pilotId: p.id }], 'the late-attached pid is still detached when the session is removed');
  } finally {
    await h.cleanup();
  }
});

test('F1: a rejecting attachPilot on the late-attach path does not corrupt run state or kill the heartbeat', async () => {
  const h = await harness();
  try {
    h.tracker.attachPilot = async () => { throw new Error('runtime.json write failed'); };
    const p = await h.store.createPilot(pilotInput());
    await h.supervisor.tick();
    h.registry.get('s-1').handle.trackedPid = 4242;

    h.advanceClock(HEARTBEAT_MS);
    await h.supervisor.tick(); // must not throw out of the heartbeat

    assert.equal(h.supervisor.status().length, 1, 'the run survives a rejecting late attach, unlike the eager fire() path');
    // The heartbeat still works afterwards - completion is still detected.
    h.registry.advance('s-1', { result: true, state: 'idle' });
    h.advanceClock(HEARTBEAT_MS);
    await h.supervisor.tick();
    await h.supervisor.drain();
    assert.deepEqual(h.registry.closed, ['s-1']);
    assert.equal((await h.store.getPilot(p.id)).lastOutcome, 'finished');
  } finally {
    await h.cleanup();
  }
});

// --- Cleanup: fire()'s own `stopping` guard, reached without a gate -----

test("fire()'s own stopping guard refuses to create a session even for an UNGATED pilot (runGate's guard is never reached here)", async () => {
  const h = await harness();
  try {
    const pilot = await h.store.createPilot(pilotInput());
    await h.supervisor.stop(); // latches `stopping`; no gate, no heartbeat ever ran

    const result = await h.supervisor.runNow(pilot.id);
    assert.equal(result.fired, false, 'fire() itself must refuse once stopping is set');
    assert.equal(h.registry.created.length, 0, 'no session was created');
  } finally {
    await h.cleanup();
  }
});

// --- Fix round 1: I1, I2, I3 ---------------------------------------------

test('I1: a rejecting log.append on a terminal outcome still stamps lastRunAt, and does not re-fire the pilot', async () => {
  const h = await harness();
  try {
    const p = await h.store.createPilot(pilotInput());
    await h.supervisor.tick();
    h.registry.advance('s-1', { result: true, state: 'idle' });

    const originalAppend = h.log.append.bind(h.log);
    h.log.append = async (entry) => {
      if (entry.event === 'finished') throw new Error('disk full');
      return originalAppend(entry);
    };

    await h.supervisor.tick();
    await h.supervisor.drain();

    assert.deepEqual(h.registry.closed, ['s-1']);
    const after = await h.store.getPilot(p.id);
    assert.equal(after.lastOutcome, 'finished', 'recordOutcome must run even though log.append rejected');
    assert.equal(after.lastRunAt, h.now(), 'the store write is the safety property and must not depend on the log append succeeding');

    // Restore so the next heartbeat's own bookkeeping doesn't also throw.
    h.log.append = originalAppend;
    h.advanceClock(HEARTBEAT_MS);
    await h.supervisor.tick();
    assert.equal(h.registry.created.length, 1, 'lastRunAt was recorded despite the log failure, so the pilot must not re-fire');
  } finally {
    await h.cleanup();
  }
});

test('I2: a run unblocked after a long approval wait is not force-closed as timed-out on the very next heartbeat', async () => {
  const h = await harness();
  try {
    await h.store.createPilot(pilotInput({ maxTurnStallMs: 10 * MIN }));
    await h.supervisor.tick();
    h.registry.get('s-1').pendingApprovals = [{ requestId: 'r1', toolName: 'Bash' }];

    // Well past maxTurnStallMs while blocked - exempt (mirrors the sibling
    // "blocked ... is exempt from the stall backstop" test above).
    h.advanceClock(60 * MIN);
    await h.supervisor.tick();
    assert.deepEqual(h.registry.closed, [], 'still blocked - exempt from the backstop');

    // The human answers. session-registry.js's resolveApproval only splices
    // the request out - it pushes nothing into the event log - so without
    // I2's fix lastProgressAt is still 60+ minutes stale here.
    h.registry.get('s-1').pendingApprovals = [];
    await h.supervisor.tick();
    await h.supervisor.drain();

    assert.deepEqual(h.registry.closed, [], 'answering must not be punished as a stall - the run just unblocked');
    assert.equal(h.supervisor.status().length, 1, 'still holds the lock');
  } finally {
    await h.cleanup();
  }
});

test('I3: a run removed as errored after accruing usage still logs a costUsd, so the daily spend cap sees it', async () => {
  const h = await harness();
  try {
    const p = await h.store.createPilot(pilotInput());
    await h.supervisor.tick();
    h.registry.get('s-1').usageAcc = { snapshot: () => ({ costUsd: 8.25, unpriced: [] }) };

    // reviewRuns must run at least once with the row still present to cache
    // run.lastUsage - onSessionRemoved fires with the row already deleted
    // from the registry (removeSession runs before the listener), so there
    // is nothing left to read by then.
    await h.supervisor.tick();

    h.registry.emitRemoved('s-1', 'error');
    await h.supervisor.drain();

    const errored = (await h.log.tail({})).find((e) => e.event === 'errored');
    assert.equal(errored.costUsd, 8.25, 'the last cached usage snapshot must survive into the errored log entry');
    assert.equal((await h.store.getPilot(p.id)).lastOutcome, 'errored');
  } finally {
    await h.cleanup();
  }
});

test('the interceptor auto-answers AskUserQuestion only for pilot-owned rows on inputPolicy: recommended', async () => {
  const h = await harness();
  try {
    await h.store.createPilot(pilotInput({ name: 'Auto', inputPolicy: 'recommended' }));
    let installed = null;
    h.registry.setApprovalInterceptor = (fn) => { installed = fn; };
    h.supervisor.start();
    await h.supervisor.tick();

    const pilotRow = h.registry.get('s-1');
    const askInput = {
      questions: [{
        question: 'Ship it?',
        header: 'Ship',
        multiSelect: false,
        options: [{ label: 'No' }, { label: 'Yes (Recommended)' }],
      }],
    };

    const decision = installed({ row: pilotRow, request: { requestId: 'r1', toolName: 'AskUserQuestion', input: askInput } });
    assert.equal(decision.behavior, 'allow');
    assert.deepEqual(decision.updatedInput.answers, { 'Ship it?': 'Yes (Recommended)' });

    // A hand-driven row must be untouched: this is one process-global hook.
    const handRow = h.registry.createSession({ cwd: '/elsewhere', provider: 'claude', permissionMode: 'default' });
    assert.equal(installed({ row: handRow, request: { requestId: 'r2', toolName: 'AskUserQuestion', input: askInput } }), null);

    // A different tool on the pilot's own row is still the mode's business,
    // not the input policy's.
    assert.equal(installed({ row: pilotRow, request: { requestId: 'r3', toolName: 'Bash', input: {} } }), null);
    // So is end-of-plan approval.
    assert.equal(installed({ row: pilotRow, request: { requestId: 'r4', toolName: 'ExitPlanMode', input: {} } }), null);

    await h.supervisor.drain();
    const answered = (await h.log.tail({})).find((e) => Array.isArray(e.answered));
    assert.deepEqual(answered.answered, [{ question: 'Ship it?', chosenLabel: 'Yes (Recommended)' }]);
  } finally {
    await h.supervisor.stop();
    await h.cleanup();
  }
});

test('inputPolicy: ask leaves the question for a human', async () => {
  const h = await harness();
  try {
    await h.store.createPilot(pilotInput({ inputPolicy: 'ask' }));
    let installed = null;
    h.registry.setApprovalInterceptor = (fn) => { installed = fn; };
    h.supervisor.start();
    await h.supervisor.tick();

    const decision = installed({
      row: h.registry.get('s-1'),
      request: { requestId: 'r1', toolName: 'AskUserQuestion', input: { questions: [{ question: 'q?', options: [{ label: 'a' }] }] } },
    });
    assert.equal(decision, null);
  } finally {
    await h.supervisor.stop();
    await h.cleanup();
  }
});

test('a non-Claude pilot never auto-answers, whatever its inputPolicy says', async () => {
  const h = await harness();
  try {
    // The form hides the field for Grok/Codex, but a hand-edited
    // autopilots.json must not silently do something the provider has no
    // concept of.
    await h.store.createPilot(pilotInput({ provider: 'grok', effort: 'low', inputPolicy: 'recommended' }));
    let installed = null;
    h.registry.setApprovalInterceptor = (fn) => { installed = fn; };
    h.supervisor.start();
    await h.supervisor.tick();

    const decision = installed({
      row: h.registry.get('s-1'),
      request: { requestId: 'r1', toolName: 'AskUserQuestion', input: { questions: [{ question: 'q?', options: [{ label: 'a' }] }] } },
    });
    assert.equal(decision, null);
  } finally {
    await h.supervisor.stop();
    await h.cleanup();
  }
});

test('fix round 1, I-1: start() installs the interceptor and stop() tears it down', async () => {
  // Every test above overwrites registry.setApprovalInterceptor with its own
  // capture function, so none of them actually asserted that start()/stop()
  // call it at all - the fake's own default used to be a no-op. This test
  // uses the fake's recording default (approvalInterceptorCalls) instead of
  // overwriting it, to lock down the install/teardown calls themselves.
  const h = await harness();
  try {
    assert.deepEqual(h.registry.approvalInterceptorCalls, []);
    h.supervisor.start();
    assert.equal(h.registry.approvalInterceptorCalls.length, 1);
    assert.equal(typeof h.registry.approvalInterceptorCalls[0], 'function');
    await h.supervisor.stop();
    assert.deepEqual(h.registry.approvalInterceptorCalls, [h.registry.approvalInterceptorCalls[0], null]);
  } finally {
    await h.cleanup();
  }
});

// --- Task 8 fix round 1: I1, I3 -------------------------------------------

test('Task 8 I1: a pilot deleted while blockingReason is held open on the provider probe does not fire, and leaves no phantom lock', async () => {
  const resolvers = [];
  const providers = {
    getProvider: (id) => ({
      id, label: id, efforts: ['low'],
      isAvailable: () => new Promise((resolve) => resolvers.push(resolve)),
    }),
  };
  const h = await harness({ providers });
  try {
    h.supervisor.start();
    const p = await h.store.createPilot(pilotInput());

    const call = h.supervisor.runNow(p.id);
    await pollUntil(() => resolvers.length === 1, { message: 'the provider probe was never reached' });

    // Deleted mid-blockingReason - exactly the window I1 closes. There is no
    // entry in `runs` yet for the DELETE route's own force-close to find,
    // since fire() has not claimed a reservation.
    await h.store.deletePilot(p.id);
    resolvers[0](true);

    const result = await call;
    assert.equal(result.fired, false);
    assert.match(result.reason, /deleted/i);
    assert.equal(h.registry.created.length, 0, 'no session was created for a pilot that no longer exists');
    assert.deepEqual(h.supervisor.status(), [], 'no phantom lock left behind');
  } finally {
    await h.supervisor.stop();
    await h.cleanup();
  }
});

test('Task 8 I1: reviewRuns releases the lock and closes the session for a run whose pilot vanished without going through the DELETE route (defense in depth)', async () => {
  const h = await harness();
  try {
    const p = await h.store.createPilot(pilotInput());
    await h.supervisor.tick(); // fires; s-1 is now live and holds the lock
    assert.equal(h.supervisor.status().length, 1);

    // The record disappears WITHOUT going through the DELETE route's own
    // force-close (e.g. a hand-edited store, or whatever sliver of the race
    // fire()'s own re-check doesn't fully close) - reviewRuns must not wedge
    // this pilot's concurrency slot behind a run it can no longer classify.
    await h.store.deletePilot(p.id);
    h.advanceClock(HEARTBEAT_MS);
    await h.supervisor.tick();

    assert.deepEqual(h.supervisor.status(), [], 'the lock must be released once the pilot record is gone');
    assert.deepEqual(h.registry.closed, ['s-1'], 'the orphaned session must be closed, not left running unsupervised');
  } finally {
    await h.cleanup();
  }
});

test('Task 8 I3: stop() with a tick wedged on a never-resolving provider probe returns within its own deadline instead of hanging on it', async () => {
  let probeReached = false;
  const providers = {
    getProvider: (id) => ({
      id, label: id, efforts: ['low'],
      isAvailable: () => { probeReached = true; return new Promise(() => {}); }, // never settles
    }),
  };
  // providerProbeTimeoutMs: 0 disables probeAvailability's OWN timeout
  // (`if (!providerProbeTimeoutMs) return attempt;`), so this proves stop()
  // bounds the wait itself rather than relying on that unrelated timeout.
  const h = await harness({ providers, providerProbeTimeoutMs: 0, stopTickDeadlineMs: 20 });
  try {
    await h.store.createPilot(pilotInput());
    const wedged = h.supervisor.tick(); // will get stuck inside blockingReason's probe

    // evaluate() only reaches the probe after its own first await (store.read())
    // resumes - call stop() too early (synchronously, right after tick()) and
    // its `stopping = true` lands before evaluate() ever reaches the probe,
    // which would make this test pass for the wrong reason (evaluate() bailing
    // on its own `if (stopping) return;` guard, not on the deadline below).
    await pollUntil(() => probeReached, { message: 'the provider probe was never reached' });

    const startedAt = Date.now();
    await h.supervisor.stop();
    const elapsedMs = Date.now() - startedAt;
    assert.ok(elapsedMs < 500, `stop() must not wait on a probe that never resolves (took ${elapsedMs}ms)`);

    // Nothing ever resolves the probe, so the wedged tick can never itself
    // settle - confirm stop() abandoned the wait rather than somehow making
    // it finish.
    let settled = false;
    wedged.then(() => { settled = true; });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(settled, false, 'the wedged heartbeat must still be stuck on the probe, not finished');
  } finally {
    // Best-effort: nothing will ever resolve the wedged probe, so there is
    // nothing left to await - cleanup() only removes the temp store dir.
    await h.cleanup();
  }
});

// --- Task 8 fix round 2: Important-1 ---------------------------------------
//
// fire()'s I1 fix added `await store.getPilot(pilot.id)` between the
// `stopping` check at its top and the synchronous reservation claim below -
// a real file read, so it yields. A Ctrl-C landing in that window sets
// `stopping = true` after the check above already passed, and fire() would
// otherwise resume and create a session anyway: the exact "costs nothing
// observable" invariant its own top-of-function comment documents. Both
// tests intercept the SECOND store.getPilot() call (fire()'s own re-read,
// not the caller's own upfront lookup) to open that window on purpose.

test('Task 8 Important-1: runNow racing a Ctrl-C during fire()\'s record re-read does not create a session', async () => {
  const h = await harness();
  try {
    h.supervisor.start();
    const p = await h.store.createPilot(pilotInput());

    let calls = 0;
    let releaseSecondRead;
    const realGetPilot = h.store.getPilot.bind(h.store);
    h.store.getPilot = (id) => {
      calls += 1;
      if (calls < 2) return realGetPilot(id);
      return new Promise((resolve) => { releaseSecondRead = () => resolve(realGetPilot(id)); });
    };

    const call = h.supervisor.runNow(p.id);
    await pollUntil(() => releaseSecondRead !== undefined, { message: "fire()'s own record re-read was never reached" });

    // The Ctrl-C: stop() must latch `stopping` and finish before fire()
    // resumes from the read it was awaiting.
    await h.supervisor.stop();
    releaseSecondRead();

    const result = await call;
    assert.equal(result.fired, false);
    assert.match(result.reason, /stopping/i);
    assert.equal(h.registry.created.length, 0, 'a stop() that lands mid-read must still leave fire() unable to create a session');
  } finally {
    await h.cleanup();
  }
});

test('Task 8 Important-1: the heartbeat racing a Ctrl-C during fire()\'s record re-read does not create a session either', async () => {
  const h = await harness({ stopTickDeadlineMs: 50 });
  try {
    await h.store.createPilot(pilotInput());

    // Unlike runNow(), evaluate() never calls store.getPilot() itself (it
    // gets pilots from store.read()'s list) - fire()'s own re-read is the
    // FIRST and only call to intercept here, not the second.
    let releaseRead;
    const realGetPilot = h.store.getPilot.bind(h.store);
    h.store.getPilot = (id) => new Promise((resolve) => { releaseRead = () => resolve(realGetPilot(id)); });

    const wedged = h.supervisor.tick(); // evaluate() reaches fire() for the one due pilot
    await pollUntil(() => releaseRead !== undefined, { message: "fire()'s own record re-read was never reached" });

    // stop()'s own bounded race (Task 8 I3) times out on `ticking` here,
    // since evaluate() is still parked on the intercepted read - that is
    // fine, `stopping` is set as stop()'s first statement either way.
    await h.supervisor.stop();
    releaseRead();
    await wedged;

    assert.equal(h.registry.created.length, 0, 'the heartbeat path must not create a session once stopping was set mid-read either');
  } finally {
    await h.cleanup();
  }
});

// --- Task 8 fix round 2: item 3 (I5's own missing test) --------------------

test("Task 8 I5: runNow on a NEVER-STARTED supervisor refuses rather than spawning a real, unsupervised session", async () => {
  // Deliberately does NOT call h.supervisor.start() - every other runNow
  // test in this file does, which is exactly why this one refusal (the only
  // line standing between `npm test` and a real, billing session against a
  // real pilot id) had no coverage of its own.
  const h = await harness();
  try {
    const p = await h.store.createPilot(pilotInput());
    const result = await h.supervisor.runNow(p.id);
    assert.equal(result.fired, false);
    assert.match(result.reason, /not running/i);
    assert.equal(h.registry.created.length, 0);
  } finally {
    await h.cleanup();
  }
});

// --- Durable provider-cooldown store (src/provider-cooldowns.js) ----------

test('cooldown store blocks a due pilot on that provider even when no row is rate-limited', async () => {
  const h = await harness({ cooldowns: { activeProviders: () => new Set(['claude']) } });
  try {
    await h.store.createPilot(pilotInput());
    await h.supervisor.tick();
    assert.equal(h.registry.created.length, 0);
    const skips = (await h.log.tail({})).filter((e) => e.event === 'skipped');
    assert.equal(skips.length, 1);
    assert.equal(skips[0].reason, 'claude is rate limited');
  } finally {
    await h.cleanup();
  }
});

test('cooldown store for another provider does not block', async () => {
  const h = await harness({ cooldowns: { activeProviders: () => new Set(['grok']) } });
  try {
    await h.store.createPilot(pilotInput());
    await h.supervisor.tick();
    assert.deepEqual(h.registry.created.map((c) => c.provider), ['claude']);
  } finally {
    await h.cleanup();
  }
});

test('no cooldowns dependency keeps row-based back-off unchanged', async () => {
  const h = await harness();
  try {
    await h.store.createPilot(pilotInput({ name: 'ClaudePilot', provider: 'claude' }));
    await h.store.createPilot(pilotInput({ name: 'GrokPilot', provider: 'grok', effort: 'low' }));
    h.registry.rows.set('other', {
      id: 'other', provider: 'claude',
      rateLimitHit: { resetsAt: h.now() + 60 * MIN, rateLimitType: 'five_hour' },
    });

    await h.supervisor.tick();
    await h.supervisor.tick();

    assert.deepEqual(h.registry.created.map((c) => c.provider), ['grok']);
    const skips = (await h.log.tail({})).filter((e) => e.event === 'skipped');
    assert.deepEqual(skips.filter((e) => e.pilotName === 'ClaudePilot').map((e) => e.reason), ['claude is rate limited']);
  } finally {
    await h.cleanup();
  }
});

test('A1: a finished run logs provider, cwd and the providerSessionId a heartbeat saw; fired carries provider and cwd', async () => {
  const h = await harness();
  try {
    await h.store.createPilot(pilotInput({ cwd: '/work/a', provider: 'grok' }));
    await h.supervisor.tick();
    h.registry.get('s-1').providerSessionId = 'prov-1';
    h.registry.advance('s-1', { seq: 3, result: true, state: 'idle' });
    await h.supervisor.tick();
    await h.supervisor.drain();
    const entries = await h.log.tail({});
    const fired = entries.find((e) => e.event === 'fired');
    assert.equal(fired.provider, 'grok');
    assert.equal(fired.cwd, '/work/a');
    assert.equal('providerSessionId' in fired, false);
    const finished = entries.find((e) => e.event === 'finished');
    assert.equal(finished.provider, 'grok');
    assert.equal(finished.cwd, '/work/a');
    assert.equal(finished.providerSessionId, 'prov-1');
  } finally {
    await h.cleanup();
  }
});

test('A1: a run closed externally after a heartbeat keeps the cached providerSessionId; one closed before any heartbeat has none', async () => {
  const h = await harness();
  try {
    await h.store.createPilot(pilotInput({ name: 'A' }));
    await h.store.createPilot(pilotInput({ name: 'B', cwd: '/repo-b' }));
    await h.supervisor.tick();
    await h.supervisor.tick();
    h.registry.get('s-1').providerSessionId = 'prov-1';
    h.registry.advance('s-1', { seq: 2 });
    await h.supervisor.tick();
    h.registry.emitRemoved('s-1', 'closed');
    h.registry.emitRemoved('s-2', 'closed');
    await h.supervisor.drain();
    const closed = (await h.log.tail({})).filter((e) => e.event === 'closed-externally');
    const a = closed.find((e) => e.pilotName === 'A');
    const b = closed.find((e) => e.pilotName === 'B');
    assert.equal(a.providerSessionId, 'prov-1');
    assert.equal(a.provider, 'claude');
    assert.equal(a.cwd, '/repo');
    assert.equal('providerSessionId' in b, false);
    assert.equal(b.cwd, '/repo-b');
  } finally {
    await h.cleanup();
  }
});

test('A1: timed-out and blocked entries carry the same fields', async () => {
  const h = await harness();
  try {
    await h.store.createPilot(pilotInput({ maxTurnStallMs: 10 * MIN }));
    await h.supervisor.tick();
    const row = h.registry.get('s-1');
    row.providerSessionId = 'prov-9';
    row.pendingApprovals = [{ toolName: 'Bash' }];
    await h.supervisor.tick();
    row.pendingApprovals = [];
    await h.supervisor.tick();
    h.advanceClock(11 * MIN);
    await h.supervisor.tick();
    await h.supervisor.drain();
    const entries = await h.log.tail({});
    for (const event of ['blocked', 'timed-out']) {
      const e = entries.find((x) => x.event === event);
      assert.ok(e, event);
      assert.equal(e.provider, 'claude');
      assert.equal(e.cwd, '/repo');
      assert.equal(e.providerSessionId, 'prov-9');
    }
  } finally {
    await h.cleanup();
  }
});

test('A1: the createSession-failure errored entry is unchanged', async () => {
  const h = await harness();
  try {
    await h.store.createPilot(pilotInput());
    h.registry.failCreateWith = new Error('boom');
    await h.supervisor.tick();
    const errored = (await h.log.tail({})).find((e) => e.event === 'errored');
    assert.equal(errored.reason, 'boom');
    for (const k of ['provider', 'cwd', 'providerSessionId', 'sessionId']) assert.equal(k in errored, false, k);
  } finally {
    await h.cleanup();
  }
});
