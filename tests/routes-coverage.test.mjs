import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, writeFile, readFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRouter } from '../src/router.js';
import { registerSessionActionRoutes } from '../src/routes/session-actions.js';
import { registerSessionRoutes } from '../src/routes/sessions.js';
import { registerSystemRoutes } from '../src/routes/system.js';
import { registerMcpRoutes } from '../src/routes/mcp.js';
import { handleMcpMessage } from '../src/cockpit-mcp.js';
import { MAX_BODY_BYTES } from '../src/http-utils.js';
import * as registry from '../src/session-registry.js';
import { appendChainLog } from '../src/chain-log.js';
import { MAX_UPLOAD_BYTES } from '../src/uploads.js';
import { fakeStartSession, fakeWs } from './test-helpers.mjs';

let rootDir;
let projectDir;
let outsideDir;
let claudeDir;
let settingsFile;
let prevEnv;
let router;

function buildRouter() {
  const r = createRouter();
  registerSessionRoutes(r);
  registerSessionActionRoutes(r);
  registerSystemRoutes(r);
  registerMcpRoutes(r);
  return r;
}

function createMockReq({ method = 'GET', pathWithQuery = '/', headers = {}, body, rawChunks } = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.url = pathWithQuery;
  req.headers = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  req.pause = () => {};
  req.resume = () => {};

  setImmediate(() => {
    if (Array.isArray(rawChunks)) {
      for (const chunk of rawChunks) req.emit('data', chunk);
      req.emit('end');
      return;
    }
    if (body !== undefined) {
      const payload = Buffer.isBuffer(body)
        ? body
        : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
      req.emit('data', payload);
    }
    req.emit('end');
  });

  return req;
}

function createMockRes() {
  const headers = {};
  let statusCode = 200;
  let body = '';
  return {
    setHeader(name, value) {
      headers[name.toLowerCase()] = value;
    },
    getHeader(name) {
      return headers[name.toLowerCase()];
    },
    writeHead(code, hdrs = {}) {
      statusCode = code;
      for (const [k, v] of Object.entries(hdrs)) headers[k.toLowerCase()] = v;
    },
    end(chunk = '') {
      body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    },
    get status() {
      return statusCode;
    },
    get headers() {
      return headers;
    },
    get text() {
      return body;
    },
    json() {
      return JSON.parse(body);
    },
  };
}

async function dispatch(method, pathWithQuery, { headers, body, rawChunks, token } = {}) {
  const reqHeaders = { ...(headers || {}) };
  if (token) reqHeaders.authorization = `Bearer ${token}`;
  const req = createMockReq({ method, pathWithQuery, headers: reqHeaders, body, rawChunks });
  const res = createMockRes();
  const url = new URL(pathWithQuery, 'http://localhost');
  const matched = await router.handle(req, res, url);
  assert.equal(matched, true, `expected route to match ${method} ${url.pathname}`);
  return res;
}

function makeLiveSession(overrides = {}) {
  const impl = fakeStartSession();
  const row = registry.createSession({
    cwd: projectDir,
    name: overrides.name || undefined,
    provider: overrides.provider || 'claude',
    startSessionImpl: impl,
    ...overrides,
  });
  return { row, impl };
}

before(async () => {
  rootDir = await mkdtemp(path.join(tmpdir(), 'cockpit-routes-cov-'));
  projectDir = path.join(rootDir, 'project');
  outsideDir = path.join(rootDir, 'outside');
  claudeDir = path.join(rootDir, 'claude-config');
  settingsFile = path.join(rootDir, 'cockpit-settings.json');
  await mkdir(projectDir, { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  await mkdir(path.join(claudeDir, 'projects', '-proj'), { recursive: true });
  await writeFile(path.join(outsideDir, 'secret.txt'), 'secret-outside');
  await writeFile(
    path.join(claudeDir, 'projects', '-proj', '11111111-1111-1111-1111-111111111111.jsonl'),
    `${JSON.stringify({
      type: 'assistant',
      timestamp: new Date().toISOString(),
      message: { model: 'claude-sonnet-5', usage: { input_tokens: 120, output_tokens: 30 } },
    })}\n`,
  );

  prevEnv = {
    COCKPIT_SETTINGS_FILE: process.env.COCKPIT_SETTINGS_FILE,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    GROK_HOME: process.env.GROK_HOME,
    CODEX_HOME: process.env.CODEX_HOME,
    AGY_APP_DATA_DIR: process.env.AGY_APP_DATA_DIR,
    GROK_BIN: process.env.GROK_BIN,
    CODEX_BIN: process.env.CODEX_BIN,
    AGY_BIN: process.env.AGY_BIN,
  };
  process.env.COCKPIT_SETTINGS_FILE = settingsFile;
  process.env.CLAUDE_CONFIG_DIR = claudeDir;
  process.env.GROK_HOME = path.join(rootDir, 'grok-home');
  process.env.CODEX_HOME = path.join(rootDir, 'codex-home');
  process.env.AGY_APP_DATA_DIR = path.join(rootDir, 'agy-home');
  process.env.GROK_BIN = path.join(rootDir, 'missing-grok');
  process.env.CODEX_BIN = path.join(rootDir, 'missing-codex');
  process.env.AGY_BIN = path.join(rootDir, 'missing-agy');

  router = buildRouter();
});

after(async () => {
  registry._reset();
  registry.setChainRunner(null);
  for (const [key, value] of Object.entries(prevEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(rootDir, { recursive: true, force: true });
});

test('POST /api/sessions/:id/upload enforces session auth, size limits, empty body, symlink safety, and saves valid files', async () => {
  registry._reset();
  const { row } = makeLiveSession();

  const missingToken = await dispatch('POST', `/api/sessions/${row.id}/upload?name=shot.png`, {
    body: Buffer.from('pngbytes'),
  });
  assert.equal(missingToken.status, 401);

  const wrongToken = await dispatch('POST', `/api/sessions/${row.id}/upload?name=shot.png`, {
    token: 'wrong-token',
    body: Buffer.from('pngbytes'),
  });
  assert.equal(wrongToken.status, 401);

  const emptyUpload = await dispatch('POST', `/api/sessions/${row.id}/upload?name=shot.png`, {
    token: row.token,
    body: Buffer.alloc(0),
  });
  assert.equal(emptyUpload.status, 400);
  assert.match(emptyUpload.json().error, /empty upload/);

  const halfOver = Math.floor(MAX_UPLOAD_BYTES / 2) + 1;
  const oversized = await dispatch('POST', `/api/sessions/${row.id}/upload?name=huge.bin`, {
    token: row.token,
    rawChunks: [Buffer.alloc(halfOver), Buffer.alloc(halfOver)],
  });
  assert.equal(oversized.status, 413);
  assert.match(oversized.json().error, /exceeds/i);

  const valid = await dispatch('POST', `/api/sessions/${row.id}/upload?name=../../dir/weird%20shot?.png`, {
    token: row.token,
    body: Buffer.from('hello-image'),
  });
  assert.equal(valid.status, 200);
  const relPath = valid.json().path;
  assert.match(relPath, /^\.claude\/cockpit-uploads\/\d+-[0-9a-f]{8}-weird_shot_\.png$/);
  const saved = await readFile(path.join(projectDir, relPath), 'utf8');
  assert.equal(saved, 'hello-image');

  const escapeProject = path.join(rootDir, 'escape-upload-proj');
  await mkdir(escapeProject, { recursive: true });
  await symlink(outsideDir, path.join(escapeProject, '.claude'));
  const escapeRow = registry.createSession({
    cwd: escapeProject,
    startSessionImpl: fakeStartSession(),
  });
  const escaped = await dispatch('POST', `/api/sessions/${escapeRow.id}/upload?name=evil.txt`, {
    token: escapeRow.token,
    body: Buffer.from('nope'),
  });
  assert.equal(escaped.status, 403);
  assert.match(escaped.json().error, /escapes session cwd/);
});

test('POST /api/sessions/:id/chain, chain-policy, and GET chain-log handle validation, persistence, and runner results', async () => {
  registry._reset();
  const chainCwd = path.join(rootDir, 'chain-proj');
  await mkdir(chainCwd, { recursive: true });
  const { row } = makeLiveSession({ cwd: chainCwd });

  const invalidAction = await dispatch('POST', `/api/sessions/${row.id}/chain-policy`, {
    token: row.token,
    body: { rateLimitAction: 'bogus', chainList: [] },
  });
  assert.equal(invalidAction.status, 400);

  const emptyChain = await dispatch('POST', `/api/sessions/${row.id}/chain-policy`, {
    token: row.token,
    body: { rateLimitAction: 'chain', chainList: [] },
  });
  assert.equal(emptyChain.status, 400);
  assert.match(emptyChain.json().error, /at least one account/);

  const badTargetPolicy = await dispatch('POST', `/api/sessions/${row.id}/chain-policy`, {
    token: row.token,
    body: { rateLimitAction: 'ask', chainList: [{ provider: 'unknown-llm' }] },
  });
  assert.equal(badTargetPolicy.status, 400);

  const validPolicy = await dispatch('POST', `/api/sessions/${row.id}/chain-policy`, {
    token: row.token,
    body: {
      rateLimitAction: 'chain',
      chainList: [{ provider: 'codex' }, { provider: 'claude', subscription: 'default' }],
      chainOptions: { askWhenPresent: false, awayMinutes: 15, permissionMode: 'acceptEdits' },
    },
  });
  assert.equal(validPolicy.status, 200);
  assert.equal(validPolicy.json().rateLimitAction, 'chain');
  assert.equal(validPolicy.json().persisted, true);
  assert.equal(row.rateLimitAction, 'chain');
  assert.equal(row.autoContinue, false);

  const waitPolicy = await dispatch('POST', `/api/sessions/${row.id}/chain-policy`, {
    token: row.token,
    body: { rateLimitAction: 'wait', chainList: [{ provider: 'codex' }] },
  });
  assert.equal(waitPolicy.status, 200);
  assert.equal(waitPolicy.json().rateLimitAction, 'wait');
  assert.equal(row.autoContinue, true);
  assert.equal(row.rateLimitAction, 'none');

  // Re-apply chain list before invoking chain endpoint.
  await dispatch('POST', `/api/sessions/${row.id}/chain-policy`, {
    token: row.token,
    body: { rateLimitAction: 'ask', chainList: [{ provider: 'codex' }] },
  });

  const invalidChainTarget = await dispatch('POST', `/api/sessions/${row.id}/chain`, {
    token: row.token,
    body: { target: { provider: 'nope' } },
  });
  assert.equal(invalidChainTarget.status, 400);

  registry.setChainRunner(null);
  const noRunner = await dispatch('POST', `/api/sessions/${row.id}/chain`, {
    token: row.token,
    body: { target: { provider: 'codex' } },
  });
  assert.equal(noRunner.status, 409);
  assert.match(noRunner.json().error, /not available/);

  const calls = [];
  registry.setChainRunner(async (sourceRow, target) => {
    calls.push({ sourceId: sourceRow.id, target });
    return { id: 'chained-next-1', token: 'tok-next-1', mode: 'default' };
  });
  const chained = await dispatch('POST', `/api/sessions/${row.id}/chain`, {
    token: row.token,
    body: {},
  });
  assert.equal(chained.status, 200);
  assert.deepEqual(chained.json(), { newSession: { id: 'chained-next-1', token: 'tok-next-1' } });
  assert.deepEqual(calls, [{ sourceId: row.id, target: { provider: 'codex', subscription: null } }]);

  await appendChainLog(chainCwd, { event: 'manual-note', detail: 'after chain' });
  const logRes = await dispatch('GET', `/api/sessions/${row.id}/chain-log`, {
    token: row.token,
  });
  assert.equal(logRes.status, 200);
  const entries = logRes.json().entries;
  assert.equal(entries[0].event, 'manual-note');
  assert.equal(entries.some((e) => e.event === 'chained'), true);
});

test('GET /api/stats validates range and aggregates configured provider directories', async () => {
  await writeFile(settingsFile, JSON.stringify({ hiddenAccounts: ['codex', 'grok', 'antigravity'] }));

  const invalid = await dispatch('GET', '/api/stats?range=90d');
  assert.equal(invalid.status, 400);
  assert.match(invalid.json().error, /range must be one of/);

  for (const query of ['', '?range=7d', '?range=30d', '?range=all']) {
    const res = await dispatch('GET', `/api/stats${query}`);
    assert.equal(res.status, 200);
    const body = res.json();
    assert.equal(body.sessions, 1);
    assert.equal(body.inputTokens, 120);
    assert.equal(body.outputTokens, 30);
    assert.deepEqual(body.hiddenProviders, ['grok', 'codex', 'antigravity']);
  }
});

test('POST /api/hidden-accounts validates payload, enforces hasVisibleTarget, and calls broadcastAllSummaries', async () => {
  registry._reset();
  await writeFile(settingsFile, JSON.stringify({}));
  const { row } = makeLiveSession();
  const ws = fakeWs();
  registry.attachClient(row.id, ws, 0);
  ws.sent.length = 0;

  const badType = await dispatch('POST', '/api/hidden-accounts', {
    body: { hidden: 'claude' },
  });
  assert.equal(badType.status, 400);

  const hideAll = await dispatch('POST', '/api/hidden-accounts', {
    body: { hidden: ['claude'] },
  });
  assert.equal(hideAll.status, 400);
  assert.match(hideAll.json().error, /at least one account must stay visible/);

  const valid = await dispatch('POST', '/api/hidden-accounts', {
    body: { hidden: ['grok', 'codex', 'grok'] },
  });
  assert.equal(valid.status, 200);
  assert.deepEqual(valid.json(), { hidden: ['codex', 'grok'] });
  assert.ok(
    ws.sent.some((msg) => msg.type === 'cockpit:state'),
    'expected broadcastAllSummaries() to send cockpit:state to attached client',
  );
});

test('GET/POST /api/git-guard, /api/pull-guard, and /api/command-rules validate and persist settings', async () => {
  await writeFile(settingsFile, JSON.stringify({}));

  const initialGit = await dispatch('GET', '/api/git-guard');
  assert.equal(initialGit.status, 200);
  assert.deepEqual(initialGit.json(), { mode: 'all', validateCommitMessage: false, configured: false });

  const badGitMode = await dispatch('POST', '/api/git-guard', {
    body: { mode: 'invalid-mode' },
  });
  assert.equal(badGitMode.status, 400);

  const badGitFlag = await dispatch('POST', '/api/git-guard', {
    body: { mode: 'commit', validateCommitMessage: 'yes' },
  });
  assert.equal(badGitFlag.status, 400);

  const badGitJson = await dispatch('POST', '/api/git-guard', {
    body: '{bad json',
  });
  assert.equal(badGitJson.status, 400);

  const savedGit = await dispatch('POST', '/api/git-guard', {
    body: { mode: 'commit', validateCommitMessage: true },
  });
  assert.equal(savedGit.status, 200);
  assert.deepEqual(savedGit.json(), { mode: 'commit', validateCommitMessage: true });
  assert.deepEqual((await dispatch('GET', `/api/git-guard?cwd=${encodeURIComponent(projectDir)}`)).json(), {
    mode: 'commit',
    validateCommitMessage: true,
    configured: true,
  });

  registry._reset();
  const secondProject = path.join(rootDir, 'second-project');
  await mkdir(secondProject, { recursive: true });
  const { row: sessionOne } = makeLiveSession({ cwd: projectDir });
  const { row: sessionTwo } = makeLiveSession({ cwd: secondProject });

  const unauthSessionGuard = await dispatch('POST', `/api/sessions/${sessionOne.id}/git-guard`, {
    body: { mode: 'off' },
  });
  assert.equal(unauthSessionGuard.status, 401);

  const sessionGet = await dispatch('GET', `/api/sessions/${sessionOne.id}/git-guard`, {
    token: sessionOne.token,
  });
  assert.equal(sessionGet.status, 200);
  assert.deepEqual(sessionGet.json(), {
    mode: 'commit',
    validateCommitMessage: true,
    scope: 'global',
  });

  const badSessionGuard = await dispatch('POST', `/api/sessions/${sessionOne.id}/git-guard`, {
    token: sessionOne.token,
    body: { mode: 'bad-mode' },
  });
  assert.equal(badSessionGuard.status, 400);

  const sessionPost = await dispatch('POST', `/api/sessions/${sessionOne.id}/git-guard`, {
    token: sessionOne.token,
    body: { mode: 'off', validateCommitMessage: false },
  });
  assert.equal(sessionPost.status, 200);
  assert.deepEqual(sessionPost.json(), {
    mode: 'off',
    validateCommitMessage: false,
    scope: 'global',
  });

  // Global policy updated by sessionOne is reflected in /api/git-guard and sessionTwo.
  assert.deepEqual((await dispatch('GET', '/api/git-guard')).json(), {
    mode: 'off',
    validateCommitMessage: false,
    configured: true,
  });
  assert.deepEqual(
    (await dispatch('GET', `/api/sessions/${sessionTwo.id}/git-guard`, { token: sessionTwo.token })).json(),
    { mode: 'off', validateCommitMessage: false, scope: 'global' },
  );

  const initialPull = await dispatch('GET', '/api/pull-guard');
  assert.equal(initialPull.status, 200);
  assert.deepEqual(initialPull.json(), { enabled: true });

  const badPull = await dispatch('POST', '/api/pull-guard', {
    body: { enabled: 'no' },
  });
  assert.equal(badPull.status, 400);

  const savedPull = await dispatch('POST', '/api/pull-guard', {
    body: { enabled: false },
  });
  assert.equal(savedPull.status, 200);
  assert.deepEqual(savedPull.json(), { enabled: false });
  assert.deepEqual((await dispatch('GET', '/api/pull-guard')).json(), { enabled: false });

  const rulesRes = await dispatch('GET', '/api/command-rules');
  assert.equal(rulesRes.status, 200);
  assert.ok(Array.isArray(rulesRes.json().rules));
  assert.ok(rulesRes.json().rules.some((r) => r.id === 'sed-in-place' && r.enabled === true));

  const badRuleEnabled = await dispatch('POST', '/api/command-rules', {
    body: { id: 'sed-in-place', enabled: 1 },
  });
  assert.equal(badRuleEnabled.status, 400);

  const unknownRule = await dispatch('POST', '/api/command-rules', {
    body: { id: 'does-not-exist', enabled: false },
  });
  assert.equal(unknownRule.status, 500);

  const toggleRule = await dispatch('POST', '/api/command-rules', {
    body: { id: 'sed-in-place', enabled: false },
  });
  assert.equal(toggleRule.status, 200);
  assert.deepEqual(toggleRule.json(), { id: 'sed-in-place', enabled: false });
  const updatedRules = (await dispatch('GET', '/api/command-rules')).json().rules;
  assert.equal(updatedRules.find((r) => r.id === 'sed-in-place').enabled, false);
});

test('GET /api/sessions/:id/terminal validates auth, cursors, availability, and streams output chunks', async () => {
  registry._reset();
  const { row, impl } = makeLiveSession();

  assert.equal((await dispatch('GET', '/api/sessions/missing-id/terminal')).status, 404);
  assert.equal((await dispatch('GET', `/api/sessions/${row.id}/terminal`)).status, 401);

  for (const qs of ['?after=-1', '?after=1.5', '?before=abc', '?after=1&before=2', '?after=', '?before=', '?after=%20', '?before=%20', '?after=0x10', '?after=1e2']) {
    const invalidCursor = await dispatch('GET', `/api/sessions/${row.id}/terminal${qs}`, { token: row.token });
    assert.equal(invalidCursor.status, 400, `expected 400 for ${qs}`);
  }

  impl.lastOpts.onTerminalOutput('item/started', {
    turnId: 't1',
    item: { id: 'cmd-1', type: 'commandExecution', command: 'echo hi' },
  });
  impl.lastOpts.onTerminalOutput('item/commandExecution/outputDelta', {
    turnId: 't1',
    itemId: 'cmd-1',
    delta: 'hi\n',
  });

  const page = await dispatch('GET', `/api/sessions/${row.id}/terminal`, { token: row.token });
  assert.equal(page.status, 200);
  assert.equal(page.headers['cache-control'], 'no-store');
  const data = page.json();
  assert.deepEqual(data.running, ['echo hi']);
  assert.match(data.chunks.map((c) => c.text).join(''), /\$ echo hi\nhi\n/);

  const afterZero = await dispatch('GET', `/api/sessions/${row.id}/terminal?after=0`, { token: row.token });
  assert.equal(afterZero.status, 200);
  assert.equal(afterZero.json().chunks.length, data.chunks.length);

  const afterLatest = await dispatch(
    'GET',
    `/api/sessions/${row.id}/terminal?after=${data.chunks.at(-1).seq}`,
    { token: row.token },
  );
  assert.equal(afterLatest.status, 200);
  assert.deepEqual(afterLatest.json().chunks, []);

  row.terminalOutput = null;
  const unavailable = await dispatch('GET', `/api/sessions/${row.id}/terminal`, { token: row.token });
  assert.equal(unavailable.status, 404);
});

test('GET /api/sessions/:id/file-suggestions and file-size return suggestions and reject traversal/symlink escapes', async () => {
  registry._reset();
  const fsProj = path.join(rootDir, 'files-proj');
  const extraDir = path.join(rootDir, 'extra-screens');
  await mkdir(path.join(fsProj, 'src'), { recursive: true });
  await mkdir(extraDir, { recursive: true });
  await writeFile(path.join(fsProj, 'src', 'alpha.js'), 'console.log(1);\n');
  await writeFile(path.join(extraDir, 'capture-alpha.png'), 'png');
  await symlink(path.join(outsideDir, 'secret.txt'), path.join(fsProj, 'escape-link.txt'));

  const { row } = makeLiveSession({ cwd: fsProj });

  const suggestions = await dispatch(
    'GET',
    `/api/sessions/${row.id}/file-suggestions?q=alpha&folders=${encodeURIComponent(JSON.stringify([{ id: 'screens', path: extraDir }]))}`,
    { token: row.token },
  );
  assert.equal(suggestions.status, 200);
  const list = suggestions.json();
  assert.ok(list.some((item) => item.source === 'cwd' && item.path.endsWith('alpha.js')));
  assert.ok(list.some((item) => item.source === 'screens' && item.path.endsWith('capture-alpha.png')));

  const malformedFolders = await dispatch(
    'GET',
    `/api/sessions/${row.id}/file-suggestions?q=alpha&folders=not-json`,
    { token: row.token },
  );
  assert.equal(malformedFolders.status, 200);
  assert.ok(malformedFolders.json().some((item) => item.path.endsWith('alpha.js')));

  const invalidFolderEntries = await dispatch(
    'GET',
    `/api/sessions/${row.id}/file-suggestions?q=alpha&folders=${encodeURIComponent(JSON.stringify([
      null,
      'str',
      { id: 'bad-type', path: 123 },
      { id: 'relative', path: '../outside' },
      { id: 'file', path: path.join(fsProj, 'src', 'alpha.js') },
      { id: 'missing', path: path.join(rootDir, 'missing-dir') },
      { id: 'screens', path: extraDir },
    ]))}`,
    { token: row.token },
  );
  assert.equal(invalidFolderEntries.status, 200);
  const invalidEntriesList = invalidFolderEntries.json();
  assert.ok(invalidEntriesList.some((item) => item.source === 'cwd' && item.path.endsWith('alpha.js')));
  assert.ok(invalidEntriesList.some((item) => item.source === 'screens' && item.path.endsWith('capture-alpha.png')));
  assert.ok(invalidEntriesList.every((item) => item.source === 'cwd' || item.source === 'screens'));

  const validSize = await dispatch(
    'GET',
    `/api/sessions/${row.id}/file-size?path=${encodeURIComponent('src/alpha.js')}`,
    { token: row.token },
  );
  assert.equal(validSize.status, 200);
  assert.equal(validSize.json().size, Buffer.byteLength('console.log(1);\n'));

  const missingSize = await dispatch(
    'GET',
    `/api/sessions/${row.id}/file-size?path=does-not-exist.txt`,
    { token: row.token },
  );
  assert.equal(missingSize.status, 200);
  assert.equal(missingSize.json().size, null);

  const dirSize = await dispatch(
    'GET',
    `/api/sessions/${row.id}/file-size?path=src`,
    { token: row.token },
  );
  assert.equal(dirSize.status, 200);
  assert.equal(dirSize.json().size, null);

  const traversal = await dispatch(
    'GET',
    `/api/sessions/${row.id}/file-size?path=${encodeURIComponent('../outside/secret.txt')}`,
    { token: row.token },
  );
  assert.equal(traversal.status, 403);
  assert.match(traversal.json().error, /escapes session cwd/);

  const symlinkEscape = await dispatch(
    'GET',
    `/api/sessions/${row.id}/file-size?path=escape-link.txt`,
    { token: row.token },
  );
  assert.equal(symlinkEscape.status, 403);
  assert.match(symlinkEscape.json().error, /escapes session cwd/);
});

test('POST /api/sessions/:id/effort and POST /api/sessions scope default effort per provider with legacy fallback', async () => {
  registry._reset();
  const effortProj = path.join(rootDir, 'effort-proj');
  await mkdir(effortProj, { recursive: true });

  const localRouter = createRouter();
  registerSessionRoutes(localRouter, {
    createSession: (opts) => registry.createSession({ ...opts, startSessionImpl: fakeStartSession() }),
  });
  registerSessionActionRoutes(localRouter);

  const localDispatch = async (method, pathWithQuery, { body, token } = {}) => {
    const headers = token ? { authorization: `Bearer ${token}` } : {};
    const req = createMockReq({ method, pathWithQuery, headers, body });
    const res = createMockRes();
    const url = new URL(pathWithQuery, 'http://localhost');
    const matched = await localRouter.handle(req, res, url);
    assert.equal(matched, true);
    return res;
  };

  const { row: claudeRow } = makeLiveSession({ cwd: effortProj, provider: 'claude' });
  const { row: codexRow } = makeLiveSession({ cwd: effortProj, provider: 'codex' });

  const setClaude = await localDispatch('POST', `/api/sessions/${claudeRow.id}/effort`, {
    token: claudeRow.token,
    body: { effort: 'high' },
  });
  assert.equal(setClaude.status, 200);
  assert.deepEqual(setClaude.json(), { effort: 'high' });

  const setCodex = await localDispatch('POST', `/api/sessions/${codexRow.id}/effort`, {
    token: codexRow.token,
    body: { effort: 'xhigh' },
  });
  assert.equal(setCodex.status, 200);
  assert.deepEqual(setCodex.json(), { effort: 'xhigh' });

  // Creating new sessions in the same cwd inherits each provider's own effort
  // without clobbering sibling providers or leaking onto unset providers.
  const newClaude = await localDispatch('POST', '/api/sessions', {
    body: { cwd: effortProj, provider: 'claude' },
  });
  assert.equal(newClaude.status, 201);
  assert.equal(registry.get(newClaude.json().id).effort, 'high');

  const newCodex = await localDispatch('POST', '/api/sessions', {
    body: { cwd: effortProj, provider: 'codex' },
  });
  assert.equal(newCodex.status, 201);
  assert.equal(registry.get(newCodex.json().id).effort, 'xhigh');

  const newGrok = await localDispatch('POST', '/api/sessions', {
    body: { cwd: effortProj, provider: 'grok' },
  });
  assert.equal(newGrok.status, 201);
  assert.equal(registry.get(newGrok.json().id).effort, null);

  // Legacy flat `effort` on disk still works for providers without an explicit
  // per-provider entry, while ignoring values unsupported by that provider.
  const legacyProj = path.join(rootDir, 'effort-legacy-proj');
  await mkdir(path.join(legacyProj, '.claude'), { recursive: true });
  await writeFile(
    path.join(legacyProj, '.claude', 'settings.local.json'),
    JSON.stringify({ sessionDefaults: { effort: 'max', effortByProvider: { codex: 'low' } } }),
    'utf-8',
  );

  const legacyClaude = await localDispatch('POST', '/api/sessions', {
    body: { cwd: legacyProj, provider: 'claude' },
  });
  assert.equal(legacyClaude.status, 201);
  assert.equal(registry.get(legacyClaude.json().id).effort, 'max');

  const legacyCodex = await localDispatch('POST', '/api/sessions', {
    body: { cwd: legacyProj, provider: 'codex' },
  });
  assert.equal(legacyCodex.status, 201);
  assert.equal(registry.get(legacyCodex.json().id).effort, 'low');

  const legacyGrok = await localDispatch('POST', '/api/sessions', {
    body: { cwd: legacyProj, provider: 'grok' },
  });
  assert.equal(legacyGrok.status, 201);
  assert.equal(registry.get(legacyGrok.json().id).effort, null);
});

test('POST /mcp/:id returns JSON-RPC 2.0 error envelopes for parse errors, invalid requests, 413, and 500', async () => {
  registry._reset();
  const { row } = makeLiveSession({ name: 'Codex' });

  // Auth and method checks still return 401 and 405
  assert.equal((await dispatch('POST', `/mcp/${row.id}`, { body: { jsonrpc: '2.0', id: 1, method: 'ping' } })).status, 401);
  assert.equal((await dispatch('GET', `/mcp/${row.id}`, { token: row.token })).status, 405);

  // Valid request & notification
  const ok = await dispatch('POST', `/mcp/${row.id}`, {
    token: row.token,
    body: { jsonrpc: '2.0', id: 7, method: 'ping' },
  });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json(), { jsonrpc: '2.0', id: 7, result: {} });

  const notif = await dispatch('POST', `/mcp/${row.id}`, {
    token: row.token,
    body: { jsonrpc: '2.0', method: 'notifications/initialized' },
  });
  assert.equal(notif.status, 202);

  // Malformed JSON -> 400 with JSON-RPC -32700 Parse error
  const parseErr = await dispatch('POST', `/mcp/${row.id}`, {
    token: row.token,
    body: '{bad json',
  });
  assert.equal(parseErr.status, 400);
  assert.equal(parseErr.json().jsonrpc, '2.0');
  assert.equal(parseErr.json().id, null);
  assert.equal(parseErr.json().error.code, -32700);

  // Non-object JSON -> 400 with JSON-RPC -32600 Invalid Request
  for (const raw of ['[]', 'null', '123', '"hello"']) {
    const invalidReq = await dispatch('POST', `/mcp/${row.id}`, {
      token: row.token,
      body: raw,
    });
    assert.equal(invalidReq.status, 400, `expected 400 for ${raw}`);
    assert.equal(invalidReq.json().jsonrpc, '2.0');
    assert.equal(invalidReq.json().id, null);
    assert.equal(invalidReq.json().error.code, -32600);
  }

  // Oversized body -> 413 with JSON-RPC error envelope
  const half = Math.floor(MAX_BODY_BYTES / 2) + 1;
  const tooLarge = await dispatch('POST', `/mcp/${row.id}`, {
    token: row.token,
    rawChunks: [Buffer.alloc(half), Buffer.alloc(half)],
  });
  assert.equal(tooLarge.status, 413);
  assert.equal(tooLarge.json().jsonrpc, '2.0');
  assert.equal(tooLarge.json().id, null);
  assert.equal(tooLarge.json().error.code, -32600);

  // Unexpected internal failure -> 500 with JSON-RPC -32603 envelope preserving request id
  const failRouter = createRouter();
  registerMcpRoutes(failRouter, {
    handleMessage: async () => { throw new Error('boom'); },
  });
  const req = createMockReq({
    method: 'POST',
    pathWithQuery: `/mcp/${row.id}`,
    headers: { authorization: `Bearer ${row.token}` },
    body: { jsonrpc: '2.0', id: 'req-99', method: 'ping' },
  });
  const res = createMockRes();
  await failRouter.handle(req, res, new URL(`/mcp/${row.id}`, 'http://localhost'));
  assert.equal(res.status, 500);
  assert.equal(res.json().jsonrpc, '2.0');
  assert.equal(res.json().id, 'req-99');
  assert.equal(res.json().error.code, -32603);

  // handleMcpMessage rejects invalid id types and array messages with id: null
  const badId = await handleMcpMessage({ listPeers: () => [] }, { jsonrpc: '2.0', id: { bad: 1 }, method: 'ping' });
  assert.deepEqual(badId, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request' } });
  const boolId = await handleMcpMessage({ listPeers: () => [] }, { jsonrpc: '2.0', id: true, method: 'ping' });
  assert.deepEqual(boolId, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request' } });
  const arrayMsg = await handleMcpMessage({ listPeers: () => [] }, [{ jsonrpc: '2.0', id: 1, method: 'ping' }]);
  assert.deepEqual(arrayMsg, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request' } });
});
