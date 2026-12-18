import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { useTestSubscriptionSettings } from './helpers/subscription-settings.mjs';

useTestSubscriptionSettings();

import { readSessionTitles, getSessionTitle, setSessionTitle, attachTitles } from '../src/session-titles.js';
import { setSessionDefaults, readSessionDefaults } from '../src/session-defaults.js';
import { setPluginEnabled } from '../src/plugin-settings.js';
import { createRouter } from '../src/router.js';
import * as registry from '../src/session-registry.js';
import { registerSessionRoutes } from '../src/routes/sessions.js';
import { registerHistoryRoutes } from '../src/routes/history.js';
import { registerSessionActionRoutes } from '../src/routes/session-actions.js';
import { registerSystemRoutes } from '../src/routes/system.js';

async function makeTmpDir() {
  return mkdtemp(path.join(tmpdir(), 'cockpit-session-titles-'));
}

test('getSessionTitle returns null when settings.local.json does not exist', async () => {
  const cwd = await makeTmpDir();
  try {
    assert.equal(await getSessionTitle(cwd, 'abc'), null);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test('setSessionTitle then getSessionTitle round-trips', async () => {
  const cwd = await makeTmpDir();
  try {
    await setSessionTitle(cwd, 'session-1', '  My renamed session  ');
    assert.equal(await getSessionTitle(cwd, 'session-1'), 'My renamed session'); // trimmed
    const onDisk = JSON.parse(await readFile(path.join(cwd, '.claude', 'settings.local.json'), 'utf-8'));
    assert.ok(onDisk.sessionTitles['session-1'].title === 'My renamed session');
    assert.ok(typeof onDisk.sessionTitles['session-1'].updatedAt === 'number');
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test('setSessionTitle with an empty/whitespace-only title deletes the entry', async () => {
  const cwd = await makeTmpDir();
  try {
    await setSessionTitle(cwd, 'session-1', 'first title');
    await setSessionTitle(cwd, 'session-1', '   ');
    assert.equal(await getSessionTitle(cwd, 'session-1'), null);
    const titles = await readSessionTitles(cwd);
    assert.equal('session-1' in titles, false);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test('setSessionTitle caps at 120 characters', async () => {
  const cwd = await makeTmpDir();
  try {
    const long = 'x'.repeat(200);
    await setSessionTitle(cwd, 'session-1', long);
    const title = await getSessionTitle(cwd, 'session-1');
    assert.equal(title.length, 120);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test('getSessionTitle on an unknown session id in a cwd with other titles returns null', async () => {
  const cwd = await makeTmpDir();
  try {
    await setSessionTitle(cwd, 'session-1', 'known');
    assert.equal(await getSessionTitle(cwd, 'session-2'), null);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test('setSessionTitle preserves sessionDefaults and enabledPlugins already in the file', async () => {
  const cwd = await makeTmpDir();
  try {
    await mkdir(path.join(cwd, '.claude'), { recursive: true });
    await writeFile(
      path.join(cwd, '.claude', 'settings.local.json'),
      JSON.stringify({ sessionDefaults: { maxThinkingTokens: 4096 }, enabledPlugins: { 'a@x': true } }),
      'utf-8',
    );
    await setSessionTitle(cwd, 'session-1', 'a title');
    const onDisk = JSON.parse(await readFile(path.join(cwd, '.claude', 'settings.local.json'), 'utf-8'));
    assert.equal(onDisk.sessionDefaults.maxThinkingTokens, 4096);
    assert.deepEqual(onDisk.enabledPlugins, { 'a@x': true });
    assert.equal(onDisk.sessionTitles['session-1'].title, 'a title');
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

// Same cross-module concurrency shape as session-defaults.test.mjs's own
// test - settings-file.js's write queue is shared across every writer of a
// cwd's settings.local.json, not just same-module callers.
test('concurrent setSessionTitle and setSessionDefaults/setPluginEnabled on the same cwd do not clobber each other', async () => {
  const cwd = await makeTmpDir();
  try {
    await Promise.all([
      setSessionTitle(cwd, 'session-1', 'title one'),
      setSessionDefaults(cwd, { maxThinkingTokens: 4096, thinkingDisplay: 'summarized' }),
      setPluginEnabled(cwd, 'formatter@anthropic-tools', true),
      setSessionTitle(cwd, 'session-2', 'title two'),
    ]);
    assert.equal(await getSessionTitle(cwd, 'session-1'), 'title one');
    assert.equal(await getSessionTitle(cwd, 'session-2'), 'title two');
    assert.deepEqual(await readSessionDefaults(cwd), {
      maxThinkingTokens: 4096,
      thinkingDisplay: 'summarized',
      autoContinue: false,
      effort: null,
      effortByProvider: {},
      rateLimitAction: 'none',
      chainList: [],
      chainOptions: null,
    });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test('attachTitles joins a title onto a matching session by cwd+sessionId', () => {
  const sessions = [{ sessionId: 's1', cwd: '/proj', label: 'hi' }];
  const titlesByCwd = new Map([['/proj', { s1: { title: 'My title' } }]]);
  const result = attachTitles(sessions, titlesByCwd);
  assert.equal(result[0].title, 'My title');
  assert.equal(result[0].label, 'hi'); // original fields untouched
});

test('attachTitles leaves a session untouched when its cwd has no titles map', () => {
  const sessions = [{ sessionId: 's1', cwd: '/proj' }];
  const result = attachTitles(sessions, new Map());
  assert.deepEqual(result[0], { sessionId: 's1', cwd: '/proj' });
  assert.equal('title' in result[0], false);
});

test('attachTitles leaves a session with cwd: null untouched (no crash)', () => {
  const sessions = [{ sessionId: 's1', cwd: null }];
  const result = attachTitles(sessions, new Map([['irrelevant', {}]]));
  assert.equal('title' in result[0], false);
});

test('attachTitles leaves a session untouched when its own sessionId has no entry in its cwd\'s titles', () => {
  const sessions = [{ sessionId: 's1', cwd: '/proj' }];
  const titlesByCwd = new Map([['/proj', { 'some-other-id': { title: 'not this one' } }]]);
  const result = attachTitles(sessions, titlesByCwd);
  assert.equal('title' in result[0], false);
});

test('session-titles guards against prototype keys and non-string titles', async () => {
  const cwd = await makeTmpDir();
  try {
    for (const badId of ['__proto__', 'constructor', 'prototype', '']) {
      await assert.rejects(setSessionTitle(cwd, badId, 'Valid'), /invalid sessionId/);
      assert.equal(await getSessionTitle(cwd, badId), null);
    }
    for (const badTitle of [null, undefined, 123, { a: 1 }, ['x']]) {
      await assert.rejects(setSessionTitle(cwd, 's1', badTitle), /title must be a string/);
    }
    const attached = attachTitles(
      [{ sessionId: 'constructor', cwd }, { sessionId: '__proto__', cwd }],
      new Map([[cwd, { s1: { title: 'ok' } }]]),
    );
    assert.equal('title' in attached[0], false);
    assert.equal('title' in attached[1], false);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

function fakeStartSession(overrides = {}) {
  return () => ({
    pushInput: () => {},
    close: () => {},
    interrupt: async () => {},
    listQueue: () => [],
    setMode: async (m) => m,
    getMode: () => 'default',
    resolveApproval: () => false,
    query: {
      setModel: async () => {},
      setEffort: async () => {},
      supportedModels: async () => [],
      supportedCommands: async () => [],
      supportedAgents: async () => [],
      setMaxThinkingTokens: async () => {},
      mcpServerStatus: async () => [],
      toggleMcpServer: async () => {},
      reconnectMcpServer: async () => {},
      reloadPlugins: async () => ({ plugins: [] }),
      setPluginEnabled: async () => {},
      ...overrides,
    },
  });
}

async function dispatch(router, method, urlPath, { body, headers = {} } = {}) {
  const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))];
  const req = Readable.from(chunks);
  req.method = method;
  req.headers = headers;
  const res = {
    statusCode: 200,
    headers: {},
    body: '',
    headersSent: false,
    writeHead(status, hdrs = {}) {
      this.statusCode = status;
      this.headers = hdrs;
      this.headersSent = true;
    },
    end(data = '') {
      this.body = String(data);
    },
  };
  const url = new URL(urlPath, 'http://127.0.0.1:4317');
  const handled = await router.handle(req, res, url);
  assert.equal(handled, true, `expected route to handle ${method} ${urlPath}`);
  let json = null;
  try {
    json = JSON.parse(res.body);
  } catch {
    // text response
  }
  return { status: res.statusCode, body: res.body, json };
}

test('route validation: sessions, history, system reject malformed/non-object JSON, bad cwd, bad name/resume, and bad session-title inputs', async () => {
  const router = createRouter();
  registerSessionRoutes(router);
  registerHistoryRoutes(router);
  registerSystemRoutes(router);

  for (const badBody of ['{broken', 'null', '[1]', '"str"']) {
    const sess = await dispatch(router, 'POST', '/api/sessions', { body: badBody });
    assert.equal(sess.status, 400);
    const title = await dispatch(router, 'POST', '/api/session-title', { body: badBody });
    assert.equal(title.status, 400);
    const cmd = await dispatch(router, 'POST', '/api/command-rules', { body: badBody });
    assert.equal(cmd.status, 400);
    const snooze = await dispatch(router, 'POST', '/api/update-check/snooze', { body: badBody });
    assert.equal(snooze.status, 400);
  }

  const cwd = await makeTmpDir();
  try {
    const badName = await dispatch(router, 'POST', '/api/sessions', { body: { cwd, name: 123 } });
    assert.equal(badName.status, 400);

    for (const badResume of ['../etc', 'a/b', '', 123, null]) {
      const res = await dispatch(router, 'POST', '/api/sessions', { body: { cwd, resume: badResume } });
      assert.equal(res.status, 400);
    }

    for (const missingCwdPath of [
      '/api/history/abc',
      '/api/history/abc?cwd=',
      '/api/history/abc?cwd=%20%20',
      '/api/history/abc/markdown',
      '/api/history/abc/markdown?cwd=',
      '/api/history/abc/markdown?cwd=%20%20',
    ]) {
      const missingCwd = await dispatch(router, 'GET', missingCwdPath);
      assert.equal(missingCwd.status, 400, missingCwdPath);
      assert.equal(missingCwd.json?.error, 'cwd is required', missingCwdPath);
    }

    const badHistCwd = await dispatch(router, 'GET', '/api/history/abc?cwd=/definitely/not/a/dir');
    assert.equal(badHistCwd.status, 400);
    const badMdCwd = await dispatch(router, 'GET', '/api/history/abc/markdown?cwd=/definitely/not/a/dir');
    assert.equal(badMdCwd.status, 400);

    const badProvider = await dispatch(router, 'GET', `/api/history/abc?cwd=${encodeURIComponent(cwd)}&provider=not-a-provider`);
    assert.equal(badProvider.status, 400);
    assert.match(badProvider.json?.error, /unknown provider/);

    const nonStrTitle = await dispatch(router, 'POST', '/api/session-title', { body: { cwd, sessionId: 's1', title: 42 } });
    assert.equal(nonStrTitle.status, 400);

    for (const badId of ['__proto__', 'constructor', 'prototype']) {
      const protoTitle = await dispatch(router, 'POST', '/api/session-title', { body: { cwd, sessionId: badId, title: 'ok' } });
      assert.equal(protoTitle.status, 400);
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test('session-actions validation: malformed JSON, model/grok, plugin-enabled, file-size symlink escape, and concurrent reset race', async () => {
  registry._reset();
  const root = await makeTmpDir();
  const cwd = path.join(root, 'proj');
  const outside = path.join(root, 'outside');
  await mkdir(cwd, { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(path.join(cwd, 'ok.txt'), 'hello', 'utf8');
  await writeFile(path.join(outside, 'secret.txt'), 'secret', 'utf8');
  await symlink(path.join(outside, 'secret.txt'), path.join(cwd, 'leak.txt'));

  try {
    let releaseSeed;
    const seedStarted = new Promise((resolve) => {
      // resolved inside custom seedDefaults below
      releaseSeed = resolve;
    });
    let resolveGate;
    const seedGate = new Promise((resolve) => { resolveGate = resolve; });

    const router = createRouter();
    registerSessionActionRoutes(router, {
      resetSession: (id) => registry.resetSession(id, { startSessionImpl: fakeStartSession() }),
      seedDefaults: async () => {
        releaseSeed();
        await seedGate;
      },
    });

    const claudeRow = registry.createSession({ cwd, startSessionImpl: fakeStartSession() });
    const grokRow = registry.createSession({ cwd, provider: 'grok', startSessionImpl: fakeStartSession() });
    const codexRow = registry.createSession({
      cwd,
      provider: 'codex',
      startSessionImpl: fakeStartSession({
        setPluginEnabled: async (k) => { throw new Error(`unknown Codex plugin: ${k}`); },
      }),
    });

    const claudeAuth = { authorization: `Bearer ${claudeRow.token}` };
    const grokAuth = { authorization: `Bearer ${grokRow.token}` };
    const codexAuth = { authorization: `Bearer ${codexRow.token}` };

    // Malformed / non-object JSON -> 400
    assert.equal((await dispatch(router, 'POST', `/api/sessions/${claudeRow.id}/mode`, { headers: claudeAuth, body: '{bad' })).status, 400);
    assert.equal((await dispatch(router, 'POST', `/api/sessions/${claudeRow.id}/mode`, { headers: claudeAuth, body: '[]' })).status, 400);

    // POST model validation
    assert.equal((await dispatch(router, 'POST', `/api/sessions/${claudeRow.id}/model`, { headers: claudeAuth, body: {} })).status, 400);
    assert.equal((await dispatch(router, 'POST', `/api/sessions/${claudeRow.id}/model`, { headers: claudeAuth, body: { model: 123 } })).status, 400);
    assert.equal((await dispatch(router, 'POST', `/api/sessions/${grokRow.id}/model`, { headers: grokAuth, body: { model: 'grok & calc' } })).status, 400);
    assert.equal((await dispatch(router, 'POST', `/api/sessions/${grokRow.id}/model`, { headers: grokAuth, body: { model: 'grok-4.5' } })).status, 200);

    // POST plugin-enabled validation and 400 on invalid arg errors
    assert.equal((await dispatch(router, 'POST', `/api/sessions/${claudeRow.id}/plugin-enabled`, { headers: claudeAuth, body: { pluginKey: 123, enabled: true } })).status, 400);
    assert.equal((await dispatch(router, 'POST', `/api/sessions/${claudeRow.id}/plugin-enabled`, { headers: claudeAuth, body: { pluginKey: '   ', enabled: true } })).status, 400);
    for (const badKey of ['__proto__', 'constructor', 'prototype']) {
      const badRes = await dispatch(router, 'POST', `/api/sessions/${claudeRow.id}/plugin-enabled`, {
        headers: claudeAuth,
        body: JSON.parse(`{"pluginKey":${JSON.stringify(badKey)},"enabled":true}`),
      });
      assert.equal(badRes.status, 400);
    }
    assert.equal((await dispatch(router, 'POST', `/api/sessions/${grokRow.id}/plugin-enabled`, { headers: grokAuth, body: { pluginKey: 'bad&cmd@user', enabled: true } })).status, 400);
    assert.equal((await dispatch(router, 'POST', `/api/sessions/${grokRow.id}/plugin-enabled`, { headers: grokAuth, body: { pluginKey: '-flag@user', enabled: true } })).status, 400);
    assert.equal((await dispatch(router, 'POST', `/api/sessions/${codexRow.id}/plugin-enabled`, { headers: codexAuth, body: { pluginKey: 'missing@local', enabled: true } })).status, 400);

    // GET file-size symlink escape and lexical escape
    const okSize = await dispatch(router, 'GET', `/api/sessions/${claudeRow.id}/file-size?path=ok.txt`, { headers: claudeAuth });
    assert.equal(okSize.status, 200);
    assert.deepEqual(okSize.json, { size: 5 });

    const symEscape = await dispatch(router, 'GET', `/api/sessions/${claudeRow.id}/file-size?path=leak.txt`, { headers: claudeAuth });
    assert.equal(symEscape.status, 403);

    const lexEscape = await dispatch(router, 'GET', `/api/sessions/${claudeRow.id}/file-size?path=../outside/secret.txt`, { headers: claudeAuth });
    assert.equal(lexEscape.status, 403);

    // Concurrent POST reset race -> 409 on second call, only one replacement created
    const firstResetPromise = dispatch(router, 'POST', `/api/sessions/${claudeRow.id}/reset`, { headers: claudeAuth });
    await seedStarted;
    const secondReset = await dispatch(router, 'POST', `/api/sessions/${claudeRow.id}/reset`, { headers: claudeAuth });
    assert.equal(secondReset.status, 409);
    resolveGate();
    const firstReset = await firstResetPromise;
    assert.equal(firstReset.status, 200);
    assert.equal(registry.get(claudeRow.id), undefined, 'original session closed');
    assert.ok(registry.get(firstReset.json.id), 'replacement session active');
  } finally {
    registry._reset();
    await rm(root, { recursive: true, force: true });
  }
});

test('session-titles bounds stored entries by updatedAt and ignores malformed sessionTitles', async () => {
  const cwd = await makeTmpDir();
  try {
    await mkdir(path.join(cwd, '.claude'), { recursive: true });
    await writeFile(path.join(cwd, '.claude', 'settings.local.json'), JSON.stringify({ sessionTitles: ['not', 'an', 'object'] }), 'utf8');
    assert.deepEqual(await readSessionTitles(cwd), {});

    await writeFile(
      path.join(cwd, '.claude', 'settings.local.json'),
      JSON.stringify({
        sessionTitles: {
          old: { title: 'Old', updatedAt: 100 },
          mid: { title: 'Mid', updatedAt: 200 },
          newer: { title: 'Newer', updatedAt: 300 },
        },
      }),
      'utf8',
    );
    await setSessionTitle(cwd, 'latest', 'Latest', { maxTitles: 3 });
    const titles = await readSessionTitles(cwd);
    assert.deepEqual(Object.keys(titles).sort(), ['latest', 'mid', 'newer']);
    assert.equal(titles.old, undefined);
    assert.equal(titles.latest.title, 'Latest');
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
