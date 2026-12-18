import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isNewerVersion,
  createUpdateChecker,
  updateReport,
  NOTIFY_INTERVAL_MS,
  CHECK_CACHE_MS,
} from '../src/update-check.js';

test('isNewerVersion compares numerically, not lexically', () => {
  assert.equal(isNewerVersion('0.170.0', '0.169.0'), true);
  assert.equal(isNewerVersion('0.3.327', '0.3.327'), false);
  assert.equal(isNewerVersion('0.3.9', '0.3.10'), false);
  assert.equal(isNewerVersion('1.0.0', '0.99.99'), true);
  assert.equal(isNewerVersion('garbage', '1.0.0'), false);
});

function memoryStore(initial = {}) {
  const data = { ...initial };
  return { data, load: async () => ({ ...data }), save: async (tool, until) => { data[tool] = until; } };
}

function makeChecker(probe, store = memoryStore()) {
  const clock = { t: 1_000_000 };
  let calls = 0;
  const checker = createUpdateChecker({
    now: () => clock.t,
    store,
    probes: { codex: async () => { calls += 1; return probe(); } },
  });
  return { checker, clock, calls: () => calls };
}

const OUTDATED = { current: '0.169.0', latest: '0.170.0', command: 'codex update', label: 'Codex CLI' };

test('up to date shows nothing', async () => {
  const { checker } = makeChecker(() => ({ ...OUTDATED, current: '0.170.0' }));
  assert.equal(await checker.check('codex'), null);
});

test('outdated returns info once, then stays quiet for 4 hours', async () => {
  const { checker, clock } = makeChecker(() => OUTDATED);
  const first = await checker.check('codex');
  assert.equal(first.latest, '0.170.0');
  assert.equal(first.command, 'codex update');
  assert.equal(await checker.check('codex'), null);
  clock.t += NOTIFY_INTERVAL_MS - 1;
  assert.equal(await checker.check('codex'), null);
  clock.t += 2;
  assert.ok(await checker.check('codex'), 'shown again after 4h');
});

test('probe results are cached so repeated starts do not re-probe', async () => {
  const { checker, clock, calls } = makeChecker(() => ({ ...OUTDATED, current: '0.170.0' }));
  await checker.check('codex');
  await checker.check('codex');
  assert.equal(calls(), 1);
  clock.t += CHECK_CACHE_MS + 1;
  await checker.check('codex');
  assert.equal(calls(), 2);
});

test('a failing probe shows nothing, is not cached, and does not start the 4h window', async () => {
  let fail = true;
  const { checker, calls } = makeChecker(() => {
    if (fail) throw new Error('offline');
    return OUTDATED;
  });
  assert.equal(await checker.check('codex'), null);
  fail = false;
  assert.ok(await checker.check('codex'));
  assert.equal(calls(), 2);
});

test('unknown tool shows nothing', async () => {
  const { checker } = makeChecker(() => OUTDATED);
  assert.equal(await checker.check('nope'), null);
});

test('each tool has its own 4h window', async () => {
  const clock = { t: 1 };
  const checker = createUpdateChecker({
    now: () => clock.t,
    store: memoryStore(),
    probes: {
      codex: async () => OUTDATED,
      claude: async () => ({ ...OUTDATED, label: 'Claude Agent SDK' }),
    },
  });
  assert.ok(await checker.check('codex'));
  assert.ok(await checker.check('claude'), 'claude not suppressed by codex popup');
});

test('the quiet window survives a restart (new checker, same store)', async () => {
  const store = memoryStore();
  const first = makeChecker(() => OUTDATED, store);
  assert.ok(await first.checker.check('codex'));
  const second = makeChecker(() => OUTDATED, store); // same clock start, fresh memory
  assert.equal(await second.checker.check('codex'), null);
  second.clock.t += NOTIFY_INTERVAL_MS + 1;
  assert.ok(await second.checker.check('codex'));
});

test('snooze silences for the requested time, persists, and expires', async () => {
  const DAY = 24 * 60 * 60 * 1000;
  const store = memoryStore();
  const { checker, clock } = makeChecker(() => OUTDATED, store);
  assert.equal(await checker.snooze('codex', 7 * DAY), true);
  assert.equal(store.data.codex, clock.t + 7 * DAY);
  clock.t += 7 * DAY - 1;
  assert.equal(await checker.check('codex'), null);
  clock.t += 2;
  assert.ok(await checker.check('codex'));
});

test('snooze of an unknown tool is rejected, and a broken store does not break checks', async () => {
  const broken = { load: async () => { throw new Error('bad'); }, save: async () => { throw new Error('bad'); } };
  const { checker } = makeChecker(() => OUTDATED, broken);
  assert.equal(await checker.snooze('nope', 1000), false);
  assert.ok(await checker.check('codex'));
  assert.equal(await checker.check('codex'), null, 'in-memory window still applies');
});

test('updateReport lists an update command, up-to-date tools and failed checks', async () => {
  const probes = {
    claude: async () => ({ label: 'SDK', current: '1.0.0', latest: '1.1.0', command: 'do-update', note: 'Then restart.' }),
    codex: async () => ({ label: 'Codex', current: '2.0.0', latest: '2.0.0' }),
    grok: async () => { throw new Error('offline'); },
    antigravity: async () => ({ label: 'Antigravity CLI', current: '1.5.26', latest: '1.5.26' }),
  };
  assert.deepEqual(await updateReport({ probes }), [
    'SDK: an update is available (1.0.0 -> 1.1.0). To update, run: do-update\n  Then restart.',
    'Codex: up to date (2.0.0)',
    'grok: could not check (offline)',
    'Antigravity CLI: up to date (1.5.26)',
  ]);
});

test('updateReport leaves out a CLI that is not installed', async () => {
  const missing = async () => { throw Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }); };
  const probes = {
    claude: async () => ({ label: 'SDK', current: '1.0.0', latest: '1.0.0' }),
    codex: missing,
    grok: missing,
    antigravity: missing,
  };
  assert.deepEqual(await updateReport({ probes }), ['SDK: up to date (1.0.0)']);
});

test('concurrent check() calls share the initial store.load() and honor persisted snooze', async () => {
  let loadCalls = 0;
  let releaseLoad;
  const clock = { t: 1_000_000 };
  const store = {
    load: () => {
      loadCalls += 1;
      return new Promise((resolve) => {
        releaseLoad = () => resolve({ codex: clock.t + 60_000 });
      });
    },
    save: async () => {},
  };
  const { checker, calls } = makeChecker(() => OUTDATED, store);
  const first = checker.check('codex');
  const second = checker.check('codex');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(loadCalls, 1);
  releaseLoad();
  const [r1, r2] = await Promise.all([first, second]);
  assert.equal(r1, null);
  assert.equal(r2, null);
  assert.equal(calls(), 0, 'persisted snooze must block both concurrent checks without probing');
});

test('built-in grok and claude probes reject null, array, and primitive JSON cleanly', async () => {
  for (const grokPayload of ['null', '[]', '42', '"ok"']) {
    const report = await updateReport({
      deps: {
        readFileImpl: async () => 'null',
        fetchImpl: async () => ({ ok: true, json: async () => null }),
        resolveSpawn: async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); },
        runGrok: async () => grokPayload,
        runAntigravity: async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); },
      },
    });
    assert.ok(report.some((line) => line.startsWith('claude: could not check (')));
    assert.ok(report.some((line) => line.startsWith('grok: could not check (grok update --check returned non-object JSON)')));
    assert.ok(!report.some((line) => /undefined/.test(line)));
  }

  let grokCalls = 0;
  const checker = createUpdateChecker({
    store: memoryStore(),
    deps: {
      runGrok: async () => {
        grokCalls += 1;
        return grokCalls === 1
          ? 'null'
          : JSON.stringify({ currentVersion: '1.0.0', latestVersion: '1.1.0', updateAvailable: true });
      },
    },
  });
  assert.equal(await checker.check('grok'), null, 'non-object grok JSON is treated as failed probe');
  const retry = await checker.check('grok');
  assert.equal(retry?.latest, '1.1.0', 'failed non-object probe was not cached');
  assert.equal(grokCalls, 2);

  const reportFromNullRegistry = await updateReport({
    deps: {
      readFileImpl: async () => JSON.stringify({ version: '1.0.0' }),
      fetchImpl: async () => ({ ok: true, json: async () => null }),
      resolveSpawn: async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); },
      runGrok: async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); },
      runAntigravity: async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); },
    },
  });
  assert.deepEqual(reportFromNullRegistry, ['claude: could not check (npm registry returned no version for @anthropic-ai/claude-agent-sdk)']);
});
