import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { hasVisibleTarget, isHiddenTarget, markHidden, readHiddenAccounts, setHiddenAccounts } from '../src/hidden-accounts.js';
import { buildTargetOptions } from '../public/chain-ui.js';
import { computeGlobalStats } from '../src/global-stats.js';
import { visibleAccounts, visibleProviders } from '../public/provider-catalog.js';

const details = [
  { id: 'claude', launch: { subscriptions: [{ id: 'default' }, { id: 'mpg' }] } },
  { id: 'grok', launch: {} },
];

test('hidden providers and accounts are flagged, not removed', () => {
  const marked = markHidden(details, ['grok', 'claude:mpg', 'gone:away']);
  assert.deepEqual(marked.map(({ id, hidden }) => [id, Boolean(hidden)]), [['claude', false], ['grok', true]]);
  assert.deepEqual(marked[0].launch.subscriptions, [{ id: 'default' }, { id: 'mpg', hidden: true }]);
  assert.equal(details[0].launch.subscriptions[1].hidden, undefined);
  assert.deepEqual(visibleProviders(marked).map(({ id }) => id), ['claude']);
  assert.deepEqual(visibleAccounts(marked[0].launch.subscriptions), [{ id: 'default' }]);
});

test('at least one target must stay visible', () => {
  assert.equal(hasVisibleTarget(details, ['grok', 'claude:default']), true);
  assert.equal(hasVisibleTarget(details, ['grok', 'claude:default', 'claude:mpg']), false);
  assert.equal(hasVisibleTarget(details, ['grok', 'claude']), false);
  const allHidden = markHidden(details, ['grok', 'claude']);
  assert.deepEqual(visibleProviders(allHidden), allHidden);
});

test('the hidden list round-trips and keeps other server settings', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'cockpit-hidden-'));
  const previous = process.env.COCKPIT_SETTINGS_FILE;
  process.env.COCKPIT_SETTINGS_FILE = path.join(root, 'settings.json');
  try {
    assert.deepEqual(await readHiddenAccounts(), []);
    await writeFile(process.env.COCKPIT_SETTINGS_FILE, '{"gitPullGuard":false}');
    assert.deepEqual(await setHiddenAccounts(['grok', 'grok', 'claude:mpg']), ['claude:mpg', 'grok']);
    assert.deepEqual(await readHiddenAccounts(), ['claude:mpg', 'grok']);
    await writeFile(process.env.COCKPIT_SETTINGS_FILE, '{ broken');
    assert.deepEqual(await readHiddenAccounts(), []);
  } finally {
    if (previous === undefined) delete process.env.COCKPIT_SETTINGS_FILE;
    else process.env.COCKPIT_SETTINGS_FILE = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test('stats leave out hidden providers and hidden Claude accounts', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'cockpit-hidden-stats-'));
  try {
    const proj = path.join(root, '-p');
    await mkdir(proj);
    for (const [i, uuid] of ['u-default', 'u-mpg', null].entries()) {
      const owner = uuid ? `${JSON.stringify({ type: 'session-owner', accountUuid: uuid })}\n` : '';
      const line = JSON.stringify({ type: 'assistant', timestamp: '2026-08-20T12:00:00Z', message: { model: 'claude-sonnet-5', usage: { input_tokens: 10 } } });
      await writeFile(path.join(proj, `${i}${i}${i}${i}${i}${i}${i}${i}-1111-1111-1111-111111111111.jsonl`), `${owner}${line}\n`);
    }
    const dirs = [{ dir: root, accounts: ['default', 'mpg'], owners: { default: 'u-default', mpg: 'u-mpg' } }];
    const run = (hidden, extra = {}) => computeGlobalStats(dirs, { hidden, grokSessionsDir: null, scanCodexSessions: null, ...extra });
    assert.equal((await run([])).sessions, 3);
    assert.equal((await run(['claude:mpg'])).sessions, 2);
    assert.equal((await run(['claude:mpg', 'claude:default'])).sessions, 0);
    assert.equal((await run(['claude'])).sessions, 0);
    let codexCalls = 0;
    const scanCodexSessions = async () => { codexCalls += 1; return []; };
    assert.deepEqual((await run(['codex'], { scanCodexSessions })).hiddenProviders, ['codex']);
    assert.equal(codexCalls, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('chain targets match hidden providers, accounts, and the implicit default account', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'cockpit-hidden-chain-'));
  const previous = process.env.COCKPIT_SETTINGS_FILE;
  process.env.COCKPIT_SETTINGS_FILE = path.join(root, 'settings.json');
  try {
    assert.equal(isHiddenTarget({ provider: 'grok' }), false);
    await setHiddenAccounts(['grok', 'claude:default']);
    assert.equal(isHiddenTarget({ provider: 'grok', subscription: null }), true);
    assert.equal(isHiddenTarget({ provider: 'claude', subscription: null }), true);
    assert.equal(isHiddenTarget({ provider: 'claude', subscription: 'mpg' }), false);
  } finally {
    if (previous === undefined) delete process.env.COCKPIT_SETTINGS_FILE;
    else process.env.COCKPIT_SETTINGS_FILE = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test('chain menu options flag hidden providers and accounts', () => {
  const marked = markHidden(details, ['grok', 'claude:mpg']);
  const catalog = { list: () => marked.map((detail) => ({ ...detail, label: detail.id })) };
  assert.deepEqual(buildTargetOptions(catalog).map((o) => [o.value, Boolean(o.hidden)]),
    [['claude::default', false], ['claude::mpg', true], ['grok::', true]]);
});

test('isHiddenTarget caches by mtime/size and reflects setHiddenAccounts, external edits, and deletions', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'cockpit-hidden-cache-'));
  const previous = process.env.COCKPIT_SETTINGS_FILE;
  const settingsPath = path.join(root, 'settings.json');
  process.env.COCKPIT_SETTINGS_FILE = settingsPath;
  try {
    await writeFile(settingsPath, JSON.stringify({ hiddenAccounts: ['grok'] }));
    const fixedTime = new Date('2026-01-01T00:00:00.000Z');
    await utimes(settingsPath, fixedTime, fixedTime);
    assert.equal(isHiddenTarget({ provider: 'grok' }), true);

    // Same byte length and same mtime hits the in-memory cache without re-reading disk.
    await writeFile(settingsPath, JSON.stringify({ hiddenAccounts: ['bard'] }));
    await utimes(settingsPath, fixedTime, fixedTime);
    assert.equal(isHiddenTarget({ provider: 'grok' }), true);

    // Updating mtime invalidates the cache and picks up external edits.
    const laterTime = new Date('2026-01-01T00:00:05.000Z');
    await utimes(settingsPath, laterTime, laterTime);
    assert.equal(isHiddenTarget({ provider: 'grok' }), false);
    assert.equal(isHiddenTarget({ provider: 'bard' }), true);

    // setHiddenAccounts invalidates immediately regardless of mtime/size.
    await setHiddenAccounts(['codex']);
    assert.equal(isHiddenTarget({ provider: 'codex' }), true);
    assert.equal(isHiddenTarget({ provider: 'bard' }), false);

    // Deleting the settings file clears the cached hidden state.
    await rm(settingsPath);
    assert.equal(isHiddenTarget({ provider: 'codex' }), false);
  } finally {
    if (previous === undefined) delete process.env.COCKPIT_SETTINGS_FILE;
    else process.env.COCKPIT_SETTINGS_FILE = previous;
    await rm(root, { recursive: true, force: true });
  }
});
