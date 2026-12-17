import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveOperatorToken, tokensEqual, mintOperatorToken } from '../src/operator-auth.js';

test('tokensEqual is length-safe and rejects mismatches', () => {
  const token = 'a'.repeat(64);
  assert.equal(tokensEqual(token, token), true);
  assert.equal(tokensEqual(token, 'b'.repeat(64)), false);
  assert.equal(tokensEqual(token, token.slice(0, 32)), false);
  assert.equal(tokensEqual(token, ''), false);
  assert.equal(tokensEqual('', token), false);
});

test('resolveOperatorToken prefers COCKPIT_OPERATOR_TOKEN over the file', () => {
  let wrote = false;
  const token = resolveOperatorToken({
    envToken: '  env-token-value-16plus  ',
    filePath: '/tmp/unused',
    readFileSyncImpl: () => { throw new Error('should not read'); },
    writeFileSyncImpl: () => { wrote = true; },
    mkdirSyncImpl: () => {},
  });
  assert.equal(token, 'env-token-value-16plus');
  assert.equal(wrote, false);
});

test('resolveOperatorToken reuses a persisted file and does not rewrite it', () => {
  let writes = 0;
  const token = resolveOperatorToken({
    envToken: '',
    filePath: '/tmp/operator-token',
    readFileSyncImpl: () => 'persisted-token-16plus\n',
    writeFileSyncImpl: () => { writes += 1; },
    mkdirSyncImpl: () => {},
    mintImpl: () => 'fresh-minted-token-16plus',
  });
  assert.equal(token, 'persisted-token-16plus');
  assert.equal(writes, 0);
});

test('resolveOperatorToken mints and writes when the file is missing', () => {
  const writes = [];
  const minted = mintOperatorToken();
  const token = resolveOperatorToken({
    envToken: '',
    filePath: '/tmp/prompt-cockpit/operator-token',
    readFileSyncImpl: () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
    writeFileSyncImpl: (p, data) => { writes.push({ p, data }); },
    mkdirSyncImpl: () => {},
    mintImpl: () => minted,
  });
  assert.equal(token, minted);
  assert.equal(writes.length, 1);
  assert.match(writes[0].data, new RegExp(`^${minted}\\n$`));
});

test('patchFetch attaches X-Cockpit-Operator only to same-origin /api/ URLs and preserves Request headers', async () => {
  const fetchCalls = [];
  const storage = new Map([['cockpit:operatorToken', 'secret-op-token']]);
  globalThis.location = { href: 'http://localhost:3000/', origin: 'http://localhost:3000' };
  globalThis.localStorage = {
    getItem: (k) => storage.get(k) ?? null,
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
  };
  globalThis.history = { replaceState() {} };
  globalThis.window = {
    fetch: async (input, init) => {
      fetchCalls.push({ input, init });
      return { ok: true };
    },
  };

  await import(`../public/operator-auth.js?test=${Date.now()}`);

  // 1. Same-origin relative /api/ URL gets token
  await window.fetch('/api/sessions');
  assert.equal(new Headers(fetchCalls.at(-1).init.headers).get('X-Cockpit-Operator'), 'secret-op-token');

  // 2. Same-origin absolute /api/ URL gets token
  await window.fetch('http://localhost:3000/api/history/abc/markdown?provider=claude');
  assert.equal(new Headers(fetchCalls.at(-1).init.headers).get('X-Cockpit-Operator'), 'secret-op-token');

  // 3. Cross-origin URL containing /api/ must NOT receive token
  await window.fetch('https://evil.example/api/sessions');
  assert.equal(fetchCalls.at(-1).init.headers, undefined);

  // 4. Same-origin non-/api/ path containing /api/ must NOT receive token
  await window.fetch('/docs/api/readme.md');
  assert.equal(fetchCalls.at(-1).init.headers, undefined);

  // 5. Request object preserves existing headers when init.headers is omitted
  const req = new Request('http://localhost:3000/api/sessions/1/mode', {
    method: 'POST',
    headers: { 'X-Custom': 'keep-me', 'Content-Type': 'application/json' },
  });
  await window.fetch(req);
  const merged = new Headers(fetchCalls.at(-1).init.headers);
  assert.equal(merged.get('X-Custom'), 'keep-me');
  assert.equal(merged.get('Content-Type'), 'application/json');
  assert.equal(merged.get('X-Cockpit-Operator'), 'secret-op-token');
});
