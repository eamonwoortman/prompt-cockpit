import { test } from 'node:test';
import assert from 'node:assert/strict';

// compose.js touches window/document only inside autosize() and the resize
// drag, so a few globals plus a fake textarea are enough to drive send().
globalThis.window = { innerHeight: 1000 };
globalThis.document = { addEventListener() {}, removeEventListener() {} };
const { initCompose } = await import('../public/compose.js');

function makeCompose(onSend) {
  const listeners = {};
  const textarea = {
    value: '',
    placeholder: 'Message...',
    scrollHeight: 60,
    style: {},
    addEventListener(type, fn) { listeners[type] = fn; },
  };
  const sendButton = { closest: () => null, addEventListener(type, fn) { listeners.click = fn; } };
  const recorded = [];
  const promptHistory = { record: (t) => recorded.push(t), list: () => [] };
  initCompose({ textarea, sendButton, onSend, promptHistory });
  return {
    textarea,
    click: () => listeners.click(),
    keydown: (event) => listeners.keydown(event),
    recorded,
  };
}

test('send clears the box and records history when onSend accepts the message', () => {
  const c = makeCompose(() => undefined);
  c.textarea.value = 'hello';
  c.click();
  assert.equal(c.textarea.value, '');
  assert.deepEqual(c.recorded, ['hello']);
});

test('send keeps the typed text and skips history when onSend returns false (not delivered)', () => {
  const c = makeCompose(() => false);
  c.textarea.value = 'hello';
  c.click();
  assert.equal(c.textarea.value, 'hello');
  assert.deepEqual(c.recorded, []);
});

test('Enter during IME composition does not submit or preventDefault', () => {
  const sent = [];
  const c = makeCompose((text) => { sent.push(text); });
  c.textarea.value = '日本語';
  let prevented = false;
  c.keydown({
    key: 'Enter',
    isComposing: true,
    shiftKey: false,
    preventDefault() { prevented = true; },
  });
  assert.deepEqual(sent, []);
  assert.equal(prevented, false);
  assert.equal(c.textarea.value, '日本語');

  c.keydown({
    key: 'Enter',
    isComposing: false,
    shiftKey: false,
    preventDefault() { prevented = true; },
  });
  assert.deepEqual(sent, ['日本語']);
  assert.equal(prevented, true);
  assert.equal(c.textarea.value, '');
});

test('compose resize drag tears down listeners on window blur and released mouse buttons', () => {
  const docListeners = new Map();
  const winListeners = new Map();
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  globalThis.window = {
    innerHeight: 1000,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
  };
  globalThis.document = {
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
  };
  try {
    const handleListeners = {};
    const textarea = {
      value: '',
      placeholder: '',
      scrollHeight: 60,
      style: {},
      addEventListener() {},
      getBoundingClientRect: () => ({ height: 100 }),
    };
    const sendButton = { closest: () => null, addEventListener() {} };
    const resizeHandle = {
      addEventListener(type, fn) { handleListeners[type] = fn; },
    };
    initCompose({ textarea, sendButton, resizeHandle, onSend: () => undefined, promptHistory: { record() {}, list: () => [] } });

    // Non-primary mouse button is ignored
    handleListeners.mousedown({ button: 2, clientY: 500, preventDefault() {} });
    assert.equal(docListeners.get('mousemove')?.size || 0, 0);

    // Start primary drag, drag up 50px, then blur window -> stops dragging
    handleListeners.mousedown({ button: 0, clientY: 500, preventDefault() {} });
    assert.equal(docListeners.get('mousemove')?.size, 1);
    assert.equal(winListeners.get('blur')?.size, 1);

    for (const fn of docListeners.get('mousemove')) fn({ clientY: 450, buttons: 1 });
    assert.equal(textarea.style.height, '150px');

    for (const fn of [...winListeners.get('blur')]) fn();
    assert.equal(docListeners.get('mousemove').size, 0);
    assert.equal(docListeners.get('mouseup').size, 0);
    assert.equal(winListeners.get('blur').size, 0);

    // Re-start drag and verify mousemove with buttons === 0 also ends drag
    handleListeners.mousedown({ button: 0, clientY: 500, preventDefault() {} });
    for (const fn of [...docListeners.get('mousemove')]) fn({ clientY: 400, buttons: 0 });
    assert.equal(textarea.style.height, '150px');
    assert.equal(docListeners.get('mousemove').size, 0);
    assert.equal(winListeners.get('blur').size, 0);
  } finally {
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
  }
});
