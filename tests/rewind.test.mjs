import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { resolveTurnUuid, forkConversation, rewindFiles } from '../src/rewind.js';

const MIXED_TRANSCRIPT = [
  { type: 'user', uuid: 'u-sentinel', message: { role: 'user', content: '[MESSAGE FROM NON-USER SOURCE - priming]' } },
  { type: 'user', uuid: 'u-empty', message: { role: 'user', content: '' } },
  { type: 'user', uuid: 'u-turn-1', message: { role: 'user', content: 'first prompt' } },
  { type: 'assistant', uuid: 'a-1', message: { role: 'assistant', content: [{ type: 'text', text: 'calling tool' }] } },
  { type: 'user', uuid: 'u-tool-result', message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] } },
  { type: 'assistant', uuid: 'a-2', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } },
  { type: 'user', uuid: 'u-turn-2', message: { role: 'user', content: 'second prompt' } },
];

const UNSAFE_SESSION_IDS = ['', '..', '.', '../secret', `nested${path.sep}id`, 'a/b', 'x'.repeat(129), null, 123];

test('resolveTurnUuid resolves 1-based real user turns and skips sentinel, empty, tool-result, and assistant messages', async () => {
  const calls = [];
  const storageOp = async (...args) => {
    calls.push(args);
    return MIXED_TRANSCRIPT;
  };

  assert.equal(await resolveTurnUuid('sess-1', '/repo', 1, 'work', { storageOp }), 'u-turn-1');
  assert.equal(await resolveTurnUuid('sess-1', '/repo', 2, undefined, { storageOp }), 'u-turn-2');
  assert.deepEqual(calls, [
    ['messages', 'sess-1', { dir: '/repo' }, 'work'],
    ['messages', 'sess-1', { dir: '/repo' }, undefined],
  ]);
});

test('resolveTurnUuid throws on out-of-range turnIndex or empty transcript', async () => {
  const storageOp = async () => MIXED_TRANSCRIPT;

  await assert.rejects(() => resolveTurnUuid('sess-1', '/repo', 0, 'default', { storageOp }), /could not find turn #0/);
  await assert.rejects(() => resolveTurnUuid('sess-1', '/repo', -1, 'default', { storageOp }), /could not find turn #-1/);
  await assert.rejects(() => resolveTurnUuid('sess-1', '/repo', 3, 'default', { storageOp }), /could not find turn #3/);
  await assert.rejects(
    () => resolveTurnUuid('sess-1', '/repo', 1, 'default', { storageOp: async () => [] }),
    /could not find turn #1/,
  );
});

test('resolveTurnUuid rejects unsafe session IDs before calling storageOp', async () => {
  let called = false;
  const storageOp = async () => {
    called = true;
    return [];
  };

  for (const unsafeId of UNSAFE_SESSION_IDS) {
    await assert.rejects(() => resolveTurnUuid(unsafeId, '/repo', 1, 'default', { storageOp }), /invalid session id/);
  }
  assert.equal(called, false);
});

test('forkConversation forwards arguments to storageOp and returns its result', async () => {
  const calls = [];
  const expected = { sessionId: 'forked-sess-2' };
  const storageOp = async (...args) => {
    calls.push(args);
    return expected;
  };

  const result = await forkConversation('sess-1', 'u-turn-2', '/repo', 'gmail', { storageOp });
  assert.equal(result, expected);
  assert.deepEqual(calls, [
    ['fork', 'sess-1', { dir: '/repo', upToMessageId: 'u-turn-2' }, 'gmail'],
  ]);
});

test('forkConversation rejects unsafe session IDs before calling storageOp', async () => {
  let called = false;
  const storageOp = async () => {
    called = true;
    return { sessionId: 'should-not-run' };
  };

  for (const unsafeId of UNSAFE_SESSION_IDS) {
    await assert.rejects(() => forkConversation(unsafeId, 'msg-1', '/repo', 'default', { storageOp }), /invalid session id/);
  }
  assert.equal(called, false);
});

test('rewindFiles delegates userMessageId and options to query.rewindFiles', async () => {
  const calls = [];
  const expected = { canRewind: true, filesChanged: ['a.js'] };
  const query = {
    async rewindFiles(userMessageId, options) {
      calls.push([userMessageId, options]);
      return expected;
    },
  };

  const result = await rewindFiles(query, 'u-turn-1', { dryRun: true });
  assert.equal(result, expected);
  assert.deepEqual(calls, [['u-turn-1', { dryRun: true }]]);
});
