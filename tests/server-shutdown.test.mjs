import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as registry from '../src/session-registry.js';
import { fakeStartSession } from './test-helpers.mjs';
import { useTestSubscriptionSettings } from './helpers/subscription-settings.mjs';

useTestSubscriptionSettings();

process.env.COCKPIT_OPERATOR_TOKEN = process.env.COCKPIT_OPERATOR_TOKEN || 'test-operator-token-16plus';
const { getCodexAppServerManager, closeCodexAppServerManager, _resetCodexAppServerManager } = await import('../src/codex-app-server.js');

test('closeAllSessions closes every active session and continues if one handle throws', () => {
  registry._reset();
  const s1 = fakeStartSession();
  const s2 = fakeStartSession();
  const throwingStart = () => ({
    pushInput: () => 'q-0',
    close: () => { throw new Error('boom on close'); },
  });

  registry.createSession({ cwd: '/tmp/a', startSessionImpl: s1 });
  registry.createSession({ cwd: '/tmp/b', startSessionImpl: throwingStart });
  registry.createSession({ cwd: '/tmp/c', startSessionImpl: s2 });
  assert.equal(registry.list().length, 3);

  const closed = registry.closeAllSessions();
  assert.equal(closed, 2);
  assert.equal(s1.closed, true);
  assert.equal(s2.closed, true);
  assert.equal(registry.list().length, 0);
});

test('closeCodexAppServerManager tears down active singleton manager and kills child process', () => {
  _resetCodexAppServerManager();
  let killed = 0;
  const fakeProc = {
    on() {},
    stdin: { on() {}, write() {}, destroyed: false },
    stdout: { on() {} },
    stderr: { on() {} },
    kill() { killed += 1; },
  };
  const manager = getCodexAppServerManager({
    connectImpl: () => ({
      proc: fakeProc,
      client: {
        request: () => new Promise(() => {}),
        notify: () => {},
        onNotification: () => () => {},
        onServerRequest: () => () => {},
        rejectAll: () => {},
      },
      getStderr: () => '',
    }),
  });
  assert.equal(manager.isClosed(), false);

  closeCodexAppServerManager();
  assert.equal(manager.isClosed(), true);
  assert.equal(killed, 1);
  // Safe when called again with no active manager.
  closeCodexAppServerManager();
});
