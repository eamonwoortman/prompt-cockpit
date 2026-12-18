import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tempDir } from './superagent-helpers.mjs';
import { createCompanionProxies, findCompanion } from '../src/superagent/companion.js';

const KEY = 'a'.repeat(32);

async function worktreeWithInfo(info) {
  const worktree = await tempDir('sa-companion-');
  const state = path.join(worktree, '.superpowers', 'brainstorm', 's1', 'state');
  await fs.mkdir(state, { recursive: true });
  await fs.writeFile(path.join(state, 'server-info'), JSON.stringify(info));
  return worktree;
}

const info = (url) => ({ type: 'server-started', host: '127.0.0.1', port: 5555, url });

test('findCompanion accepts only an http url on a loopback host', async () => {
  const cases = [
    [`http://127.0.0.1:5555/?key=${KEY}`, 'running'],
    [`http://localhost:5555/?key=${KEY}`, 'running'],
    [`javascript://127.0.0.1:5555/?key=${KEY}`, 'stopped'],
    [`https://127.0.0.1:5555/?key=${KEY}`, 'stopped'],
    [`http://evil.example:5555/?key=${KEY}`, 'stopped'],
  ];
  for (const [url, state] of cases) {
    const worktree = await worktreeWithInfo(info(url));
    const found = await findCompanion({ worktree, since: 0, probe: async () => true, logImpl: null });
    assert.equal(found?.state, state, url);
  }
});

test('a proxy closed while it is still opening is torn down, not kept', async () => {
  let finishListen;
  const listenImpl = () => new Promise((resolve) => { finishListen = resolve; });
  const proxies = createCompanionProxies({ cockpitPort: 4317, listenImpl, logImpl: null });
  const opening = proxies.ensure('att-1', { port: 5555 }, () => true);
  await new Promise((resolve) => setImmediate(resolve));
  proxies.closeAll();
  finishListen(6000);
  await assert.rejects(opening, /closed while it opened/);
  assert.deepEqual(proxies.attempts(), []);
});

test('close() during the opening of one attempt leaves the others alone', async () => {
  const resolvers = [];
  const listenImpl = () => new Promise((resolve) => { resolvers.push(resolve); });
  const proxies = createCompanionProxies({ cockpitPort: 4317, listenImpl, logImpl: null });
  const a = proxies.ensure('att-a', { port: 5555 }, () => true);
  const b = proxies.ensure('att-b', { port: 5556 }, () => true);
  await new Promise((resolve) => setImmediate(resolve));
  proxies.close('att-a');
  resolvers[0](6000);
  resolvers[1](6001);
  await assert.rejects(a, /closed while it opened/);
  assert.deepEqual(await b, { proxyPort: 6001 });
  assert.deepEqual(proxies.attempts(), ['att-b']);
  proxies.closeAll();
});
