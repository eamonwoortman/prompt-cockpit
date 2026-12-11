// `@` picker triggering. Only the fetch/no-fetch decision is covered: the
// fake DOM below is just enough for initFilePicker to attach its listeners.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { initFilePicker } = await import('../public/file-picker.js');

function setup(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const queries = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    queries.push(new URL(url, 'http://localhost').searchParams.get('q'));
    return { ok: false };
  });
  const listeners = {};
  const textarea = {
    value: '',
    selectionStart: 0,
    addEventListener: (type, fn) => { listeners[type] = fn; },
  };
  const pane = { innerHTML: '' };
  initFilePicker({
    textarea,
    dropdown: { querySelector: () => pane, classList: { add() {}, remove() {} } },
    getSessionId: () => 'id',
    getSessionToken: () => 'token',
  });

  // Inserts `text` at the caret, firing events in the browser's order.
  function insert(text, inputType = 'insertText') {
    const pos = textarea.selectionStart;
    listeners.beforeinput?.({ inputType });
    textarea.value = textarea.value.slice(0, pos) + text + textarea.value.slice(pos);
    textarea.selectionStart = pos + text.length;
    listeners.input({ inputType });
  }
  const flush = () => t.mock.timers.tick(1000);
  return { insert, flush, queries };
}

test('typing @ opens the file search', (t) => {
  const { insert, flush, queries } = setup(t);
  insert('@');
  flush();
  assert.deepEqual(queries, ['']);
});

test('pasting text containing @ does not open the file search', (t) => {
  const { insert, flush, queries } = setup(t);
  insert('see ');
  insert('someone@example.com', 'insertFromPaste');
  flush();
  assert.deepEqual(queries, []);
});

test('pasting a query after a typed @ still searches', (t) => {
  const { insert, flush, queries } = setup(t);
  insert('@');
  insert('session', 'insertFromPaste');
  flush();
  assert.deepEqual(queries, ['session']);
});

test('pasting @ text cancels a search still waiting on the debounce', (t) => {
  const { insert, flush, queries } = setup(t);
  insert('@');
  insert(' @pasted', 'insertFromPaste');
  flush();
  assert.deepEqual(queries, []);
});
