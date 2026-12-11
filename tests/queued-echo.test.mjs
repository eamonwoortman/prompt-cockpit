// A queued prompt belongs to the queue panel only: it reaches the transcript
// when the model actually takes it, not when the operator sends it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startSession } from '../src/session.js';
import { createDelegateView } from '../public/delegate-view.js';

const flush = () => new Promise((resolve) => setImmediate(resolve));

// Pulls from the real input queue the way the SDK does.
function consumingQuery(prompt) {
  const messages = [];
  let waiting = null;
  (async () => { for await (const value of prompt) void value; })();
  return {
    interrupt: async () => {},
    setPermissionMode: async () => {},
    push(message) {
      if (waiting) { waiting({ value: message, done: false }); waiting = null; } else messages.push(message);
    },
    [Symbol.asyncIterator]() {
      return {
        next: () => (messages.length
          ? Promise.resolve({ value: messages.shift(), done: false })
          : new Promise((resolve) => { waiting = resolve; })),
      };
    },
  };
}

async function start() {
  const seen = [];
  let handle;
  const session = startSession({
    cwd: '/tmp',
    queryImpl: (opts) => { handle = consumingQuery(opts.prompt); return handle; },
    onMessage: (message) => {
      if (message.type === 'user') seen.push(`${message.turnIndex}:${message.message.content}`);
      if (message.type === 'result') seen.push('result');
    },
    onStateChange: () => {},
    onError: () => {},
  });
  handle.push({ type: 'system', subtype: 'init', permissionMode: 'default', session_id: 's1' });
  handle.push({ type: 'result', subtype: 'success', num_turns: 0 });
  await flush();
  const finishTurn = async () => {
    handle.push({ type: 'result', subtype: 'success', num_turns: 1 });
    await flush();
  };
  return { session, seen, finishTurn };
}

test('a queued prompt is echoed only once taken, after the previous result', async () => {
  const { session, seen, finishTurn } = await start();
  session.pushInput('first');
  session.pushInput('second');
  assert.deepEqual(seen, ['1:first']);
  await finishTurn();
  assert.deepEqual(seen, ['1:first', 'result', '2:second']);
});

test('a dropped queued prompt never reaches the transcript or consumes a turn number', async () => {
  const { session, seen, finishTurn } = await start();
  session.pushInput('first');
  const dropped = session.pushInput('dropped');
  session.pushInput('third');
  session.removeQueued(dropped);
  await finishTurn();
  assert.deepEqual(seen, ['1:first', 'result', '2:third']);
});

test('a full-trace marker that arrives before its queued reply bubble still gets its button', () => {
  const buttons = [];
  const previous = globalThis.document;
  globalThis.document = { createElement: () => ({ addEventListener() {} }) };
  try {
    const view = createDelegateView({ appendBlock() {}, closeGroup() {} });
    const container = {};
    view.reset(container);
    view.renderDelegateFullTrace(container, { queueId: 'q1', label: 'l', text: 't' });
    const roleRow = { append: (button) => buttons.push(button) };
    view.registerDelegatedReplyBubble(container, 'q1', { querySelector: () => roleRow });
    assert.equal(buttons.length, 1);
  } finally {
    globalThis.document = previous;
  }
});
