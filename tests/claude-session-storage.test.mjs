import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { claudeStorageOperation } from '../src/claude-session-storage.js';
import { useTestSubscriptionSettings } from './helpers/subscription-settings.mjs';

useTestSubscriptionSettings([]);

const sub = 'named';
const fx = (n) => new URL(`./fixtures/${n}`, import.meta.url);
const run = (n, timeoutMs) => claudeStorageOperation('messages', 's', {}, sub, { workerUrl: fx(n), timeoutMs, env: { ...process.env } });

test('clean exit after a large reply still resolves', async () => {
  assert.equal((await run('storage-worker-ok.mjs')).length, 5_000_000);
});
test('non-zero exit without reply rejects', async () => {
  await assert.rejects(run('storage-worker-crash.mjs'), /exited before replying \(3\)/);
});
test('silent clean exit rejects via timeout', async () => {
  await assert.rejects(run('storage-worker-silent.mjs', 300), /timed out/);
});
test('unknown subscription rejects asynchronously instead of throwing synchronously', async () => {
  const promise = claudeStorageOperation('messages', 's', {}, 'nonexistent-subscription');
  assert.ok(promise instanceof Promise);
  await assert.rejects(promise, /unknown Claude subscription/);
});
test('storage worker reports non-object thrown errors without crashing on error.message', async () => {
  const hook = `
    import { registerHooks } from 'node:module';
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier === '@anthropic-ai/claude-agent-sdk') {
          return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent('export function getSessionMessages() { throw null; } export function forkSession() {}') };
        }
        return nextResolve(specifier, context);
      },
    });
  `;
  const worker = new Worker(new URL('../src/claude-session-storage-worker.js', import.meta.url), {
    workerData: { operation: 'messages', sessionId: 's', options: {} },
    execArgv: ['--import', `data:text/javascript,${encodeURIComponent(hook)}`],
  });
  const result = await new Promise((resolve, reject) => {
    worker.once('message', resolve);
    worker.once('error', reject);
  });
  assert.equal(result.error, 'null');
});
