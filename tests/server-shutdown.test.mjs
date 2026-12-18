import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as registry from '../src/session-registry.js';
import { fakeStartSession } from './test-helpers.mjs';
import { useTestSubscriptionSettings } from './helpers/subscription-settings.mjs';

useTestSubscriptionSettings();

process.env.COCKPIT_OPERATOR_TOKEN = process.env.COCKPIT_OPERATOR_TOKEN || 'test-operator-token-16plus';
const { createShutdownHandler } = await import('../src/server.js');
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

test('createShutdownHandler closes sessions, managers, ws clients, and http server before exiting', () => {
  registry._reset();
  const s1 = fakeStartSession();
  const s2 = fakeStartSession();
  registry.createSession({ cwd: '/tmp/proj1', startSessionImpl: s1 });
  registry.createSession({ cwd: '/tmp/proj2', startSessionImpl: s2 });

  const calls = [];
  let closeCallback = null;
  const fakeClientA = { terminate() { calls.push('wsClientA.terminate'); } };
  const fakeClientB = { close() { calls.push('wsClientB.close'); } };
  const fakeWss = {
    clients: new Set([fakeClientA, fakeClientB]),
    close(cb) { calls.push('wss.close'); cb?.(); },
  };
  const fakeServer = {
    close(cb) {
      calls.push('server.close');
      closeCallback = cb;
    },
    closeAllConnections() {
      calls.push('server.closeAllConnections');
    },
  };
  const exitCodes = [];

  const shutdown = createShutdownHandler({
    closeSessions: () => {
      const count = registry.closeAllSessions();
      calls.push(`closeSessions:${count}`);
    },
    closeManagers: () => {
      calls.push('closeManagers');
    },
    wss: fakeWss,
    server: fakeServer,
    onBeforeExit: () => {
      calls.push('onBeforeExit');
    },
    exit: (code) => {
      calls.push(`exit:${code}`);
      exitCodes.push(code);
    },
    timeoutMs: 5000,
  });

  const started = shutdown();
  assert.equal(started, true);
  assert.equal(s1.closed, true);
  assert.equal(s2.closed, true);
  assert.equal(registry.list().length, 0);
  // Must wait for server.close callback before calling exit.
  assert.deepEqual(exitCodes, []);
  assert.deepEqual(calls, [
    'closeSessions:2',
    'closeManagers',
    'wsClientA.terminate',
    'wsClientB.close',
    'wss.close',
    'server.close',
    'server.closeAllConnections',
  ]);

  closeCallback();
  assert.deepEqual(exitCodes, [0]);
  assert.deepEqual(calls.slice(-2), ['onBeforeExit', 'exit:0']);
});

test('createShutdownHandler is idempotent on repeated signals (double Ctrl+C)', () => {
  let closeSessionsCount = 0;
  let closeManagersCount = 0;
  let serverCloseCount = 0;
  let beforeExitCount = 0;
  let closeCallback = null;
  const exitCodes = [];

  const shutdown = createShutdownHandler({
    closeSessions: () => { closeSessionsCount += 1; },
    closeManagers: () => { closeManagersCount += 1; },
    wss: { clients: new Set(), close() {} },
    server: {
      close(cb) {
        serverCloseCount += 1;
        closeCallback = cb;
      },
    },
    onBeforeExit: () => { beforeExitCount += 1; },
    exit: (code) => { exitCodes.push(code); },
    timeoutMs: 5000,
  });

  assert.equal(shutdown(), true);
  assert.equal(shutdown(), false);
  assert.equal(shutdown(), false);

  assert.equal(closeSessionsCount, 1);
  assert.equal(closeManagersCount, 1);
  assert.equal(serverCloseCount, 1);
  assert.deepEqual(exitCodes, []);

  closeCallback();
  assert.equal(beforeExitCount, 1);
  assert.deepEqual(exitCodes, [0]);

  // Still idempotent even after shutdown completed.
  assert.equal(shutdown(), false);
  assert.equal(closeSessionsCount, 1);
  assert.equal(exitCodes.length, 1);
});

test('createShutdownHandler forces exit after safety timeout if server.close hangs', async () => {
  const exitCodes = [];
  let beforeExitCount = 0;
  const shutdown = createShutdownHandler({
    closeSessions: () => {},
    closeManagers: () => {},
    wss: { clients: new Set(), close() {} },
    server: {
      // Intentionally never invoke callback to simulate wedged connection.
      close() {},
    },
    onBeforeExit: () => { beforeExitCount += 1; },
    exit: (code) => { exitCodes.push(code); },
    timeoutMs: 25,
  });

  assert.equal(shutdown(), true);
  assert.deepEqual(exitCodes, []);

  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(beforeExitCount, 1);
  assert.deepEqual(exitCodes, [0]);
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
