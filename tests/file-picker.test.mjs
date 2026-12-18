// `@` picker triggering and async-race / UI state tests for file-picker,
// history-pane, dir-browser, session-controls-panel, and chain-ui.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';

const publicDirUrl = new URL('../public/', import.meta.url);
const srcDirUrl = new URL('../src/', import.meta.url);
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('/')) {
      const rel = specifier.slice(1);
      const pubUrl = new URL(rel, publicDirUrl);
      const targetUrl = existsSync(fileURLToPath(pubUrl)) ? pubUrl : new URL(rel, srcDirUrl);
      return nextResolve(targetUrl.href, context);
    }
    return nextResolve(specifier, context);
  },
});

function createEl(tag = 'div') {
  const listeners = new Map();
  const attrs = {};
  let classSet = new Set();
  const el = {
    tagName: String(tag).toUpperCase(),
    children: [],
    parentNode: null,
    dataset: {},
    style: { setProperty() {} },
    hidden: false,
    disabled: false,
    value: '',
    checked: false,
    open: false,
    href: '',
    title: '',
    type: '',
    tabIndex: 0,
    scrollTop: 0,
    scrollHeight: 0,
    _textContent: '',
    _innerHTML: '',
    get className() {
      return [...classSet].join(' ');
    },
    set className(v) {
      classSet = new Set(String(v || '').split(/\s+/).filter(Boolean));
    },
    classList: {
      add(...names) { for (const n of names) if (n) classSet.add(n); },
      remove(...names) { for (const n of names) classSet.delete(n); },
      toggle(name, force) {
        const on = force === undefined ? !classSet.has(name) : Boolean(force);
        if (on) classSet.add(name);
        else classSet.delete(name);
        return on;
      },
      contains(name) { return classSet.has(name); },
    },
    get textContent() {
      if (this.children.length > 0) return this.children.map((c) => c.textContent ?? '').join('');
      return this._textContent;
    },
    set textContent(v) {
      this._textContent = String(v ?? '');
      this.children = [];
    },
    get innerHTML() {
      return this._innerHTML;
    },
    set innerHTML(v) {
      this._innerHTML = String(v ?? '');
      this.children = [];
      if (v === '') this._textContent = '';
    },
    setAttribute(k, v) { attrs[k] = String(v); },
    getAttribute(k) { return attrs[k] ?? null; },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatch(type, event = {}) {
      for (const fn of listeners.get(type) || []) fn({ target: this, preventDefault() {}, stopPropagation() {}, ...event });
    },
    append(...nodes) {
      for (const n of nodes) {
        if (typeof n === 'string') {
          const t = createEl('#text');
          t.textContent = n;
          t.parentNode = this;
          this.children.push(t);
        } else if (n) {
          n.parentNode = this;
          this.children.push(n);
        }
      }
    },
    // detail-pane.js puts its Companion host after the body; a parentless node ignores it, as in the DOM.
    after(...nodes) {
      const parent = this.parentNode;
      if (!parent) return;
      parent.children.splice(parent.children.indexOf(this) + 1, 0, ...nodes);
      for (const n of nodes) n.parentNode = parent;
    },
    replaceChildren(...nodes) {
      this.children = [];
      this.append(...nodes);
    },
    contains(node) {
      return node === this || this.children.some((c) => c.contains?.(node));
    },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    getBoundingClientRect() { return { width: 0, height: 0 }; },
    showModal() { this.open = true; },
    close() {
      if (!this.open) return;
      this.open = false;
      this.dispatch('close');
    },
  };
  return el;
}

function installMinimalDom() {
  const byId = new Map();
  const docEl = createEl('html');
  globalThis.window = {
    fetch: (...args) => globalThis.fetch(...args),
    matchMedia: () => ({ matches: false }),
    addEventListener() {},
  };
  globalThis.document = {
    documentElement: docEl,
    activeElement: null,
    createElement: (tag) => createEl(tag),
    createTextNode: (text) => {
      const t = createEl('#text');
      t.textContent = text;
      return t;
    },
    createDocumentFragment: () => createEl('#fragment'),
    getElementById: (id) => {
      if (!byId.has(id)) byId.set(id, createEl('div'));
      return byId.get(id);
    },
  };
}

installMinimalDom();

const { initFilePicker } = await import('../public/file-picker.js');
const { initHistoryPane } = await import('../public/history-pane.js');
const { initDirBrowser } = await import('../public/dir-browser.js');
const { initSessionControlsPanel } = await import('../public/session-controls-panel.js');
const { initChainUi } = await import('../public/chain-ui.js');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks() {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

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

test('file-picker: stale fetch does not clobber newer results or reopen closed dropdown', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    const q = new URL(url, 'http://localhost').searchParams.get('q');
    const d = deferred();
    calls.push({ q, signal: opts.signal, d });
    return d.promise;
  });

  const listeners = {};
  const textarea = {
    value: '',
    selectionStart: 0,
    addEventListener: (type, fn) => { listeners[type] = fn; },
    setSelectionRange() {},
    focus() {},
  };
  const foldersEl = createEl('ul');
  const filesEl = createEl('ul');
  const dropdown = createEl('div');
  dropdown.querySelector = (sel) => (sel === '#fileSuggestionsFolders' ? foldersEl : filesEl);

  initFilePicker({
    textarea,
    dropdown,
    getSessionId: () => 's1',
    getSessionToken: () => 'tok',
  });

  const type = (text) => {
    const pos = textarea.selectionStart;
    textarea.value = textarea.value.slice(0, pos) + text + textarea.value.slice(pos);
    textarea.selectionStart = pos + text.length;
    listeners.input({ inputType: 'insertText' });
  };

  type('@a');
  t.mock.timers.tick(150);
  type('b');
  t.mock.timers.tick(150);

  assert.equal(calls.length, 2);
  assert.equal(calls[0].signal.aborted, true);
  assert.equal(calls[1].signal.aborted, false);

  // Newer fetch resolves first
  calls[1].d.resolve({ ok: true, json: async () => [{ path: 'ab.js', source: 'cwd' }] });
  await flushMicrotasks();
  assert.equal(dropdown.classList.contains('show'), true);
  assert.deepEqual(filesEl.children.map((c) => c.textContent), ['ab.js']);

  // Stale fetch resolves later (simulating a transport that didn't abort early)
  calls[0].d.resolve({ ok: true, json: async () => [{ path: 'stale.js', source: 'cwd' }] });
  await flushMicrotasks();
  assert.deepEqual(filesEl.children.map((c) => c.textContent), ['ab.js']);

  // Trigger a third fetch, close before it resolves, then resolve late + reject
  type('c');
  t.mock.timers.tick(150);
  assert.equal(calls.length, 3);
  listeners.keydown({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.equal(calls[2].signal.aborted, true);
  assert.equal(dropdown.classList.contains('show'), false);

  calls[2].d.resolve({ ok: true, json: async () => [{ path: 'abc.js', source: 'cwd' }] });
  await flushMicrotasks();
  assert.equal(dropdown.classList.contains('show'), false);
  assert.equal(filesEl.children.length, 0);
});

test('file-picker: network rejection in fetchSuggestions is caught cleanly', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('network down');
  });
  const listeners = {};
  const textarea = {
    value: '@x',
    selectionStart: 2,
    addEventListener: (type, fn) => { listeners[type] = fn; },
  };
  const dropdown = createEl('div');
  dropdown.querySelector = () => createEl('ul');
  initFilePicker({
    textarea,
    dropdown,
    getSessionId: () => 's1',
    getSessionToken: () => 'tok',
  });
  listeners.input({ inputType: 'insertText' });
  t.mock.timers.tick(150);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(dropdown.classList.contains('show'), false);
});

test('history-pane: switching sessions or closing aborts and discards stale results and errors', async (t) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    const d = deferred();
    calls.push({ url, signal: opts.signal, d });
    return d.promise;
  });

  const modal = createEl('dialog');
  const body = createEl('div');
  const closeButton = createEl('button');
  const titleEl = createEl('h2');
  const exportButton = createEl('a');

  const pane = initHistoryPane({ modal, body, closeButton, titleEl, exportButton });

  const p1 = pane.open({ sessionId: 's1', cwd: '/repo', label: 'Session 1' });
  const p2 = pane.open({ sessionId: 's2', cwd: '/repo', label: 'Session 2' });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].signal.aborted, true);
  assert.equal(calls[1].signal.aborted, false);

  // s2 resolves with empty transcript
  calls[1].d.resolve({ ok: true, json: async () => ({ messages: [] }) });
  await p2;
  assert.equal(body.textContent, '(empty transcript)');

  // s1 resolves late with messages (or rejects with non-AbortError) — must be ignored
  calls[0].d.reject(new Error('stale failure'));
  await p1;
  assert.equal(body.textContent, '(empty transcript)');

  // Open s3 then close before it finishes; late resolution must not populate closed body
  const p3 = pane.open({ sessionId: 's3', cwd: '/repo', label: 'Session 3' });
  assert.equal(calls.length, 3);
  pane.close();
  assert.equal(calls[2].signal.aborted, true);
  assert.equal(modal.open, false);

  calls[2].d.resolve({ ok: true, json: async () => ({ messages: [] }) });
  await p3;
  assert.equal(body.innerHTML, '');
  assert.equal(body.children.length, 0);
});

test('dir-browser: open resets currentPath/selectButton and aborts stale loads', async (t) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    const d = deferred();
    calls.push({ url, signal: opts.signal, d });
    return d.promise;
  });

  const modal = createEl('dialog');
  const pathLabel = createEl('span');
  const list = createEl('ul');
  const upButton = createEl('button');
  const selectButton = createEl('button');
  const cancelButton = createEl('button');
  const selected = [];

  const browser = initDirBrowser({
    modal,
    pathLabel,
    list,
    upButton,
    selectButton,
    cancelButton,
    onSelect: (p) => selected.push(p),
  });

  // First open resolves with /first
  browser.open('/first');
  assert.equal(selectButton.disabled, true);
  calls[0].d.resolve({
    ok: true,
    json: async () => ({ path: '/first', parent: '/', entries: [{ name: 'sub', path: '/first/sub' }] }),
  });
  await flushMicrotasks();
  assert.equal(selectButton.disabled, false);
  assert.equal(list.children.length, 1);

  // Second open clears state immediately so clicking select while loading cannot return '/first'
  browser.open('/second');
  assert.equal(selectButton.disabled, true);
  assert.equal(list.children.length, 0);
  selectButton.dispatch('click');
  assert.deepEqual(selected, []);

  // Re-open /third while /second is still pending
  browser.open('/third');
  assert.equal(calls[1].signal.aborted, true);
  assert.equal(selectButton.disabled, true);

  // Stale /second resolves late -> ignored
  calls[1].d.resolve({
    ok: true,
    json: async () => ({ path: '/second', parent: '/', entries: [] }),
  });
  await flushMicrotasks();
  assert.equal(selectButton.disabled, true);

  // /third resolves -> selectButton enabled and returns /third
  calls[2].d.resolve({
    ok: true,
    json: async () => ({ path: '/third', parent: '/', entries: [] }),
  });
  await flushMicrotasks();
  assert.equal(selectButton.disabled, false);
  selectButton.dispatch('click');
  assert.deepEqual(selected, ['/third']);

  // Network failure in load() is caught cleanly without leaving selectButton enabled on empty open
  const alerts = [];
  const prevAlert = globalThis.alert;
  globalThis.alert = (msg) => alerts.push(msg);
  try {
    browser.open('/broken');
    calls[3].d.reject(new Error('offline'));
    await flushMicrotasks();
    assert.equal(selectButton.disabled, true);
    assert.equal(alerts.length, 1);
    assert.match(alerts[0], /offline/);
  } finally {
    if (prevAlert === undefined) delete globalThis.alert;
    else globalThis.alert = prevAlert;
  }
});

test('session-controls-panel: overlapping refreshPermissionRulesList calls do not duplicate rows', async () => {
  const pending = [];
  const permissionRulesListEl = createEl('ul');
  const panel = initSessionControlsPanel({
    gitGuardModeEl: createEl('select'),
    gitCommitMessageValidationEl: createEl('input'),
    gitGuardErrorEl: createEl('div'),
    getGitGuardMode: async () => null,
    setGitGuardMode: async () => {},
    handshakeStatusEl: createEl('span'),
    handshakeInputEl: createEl('input'),
    handshakeSaveBtnEl: createEl('button'),
    handshakeErrorEl: createEl('div'),
    getHandshakeStatus: async () => null,
    saveHandshakeValue: async () => ({ trusted: false }),
    permissionRulesListEl,
    getPermissionRules: () => {
      const d = deferred();
      pending.push(d);
      return d.promise;
    },
    revokePermissionRule: async () => {},
  });

  const p1 = panel.refreshPermissionRulesList();
  const p2 = panel.refreshPermissionRulesList();
  assert.equal(pending.length, 2);

  // Second request resolves first, then first resolves late
  pending[1].resolve({ allow: ['Bash(git status)'] });
  await p2;
  pending[0].resolve({ allow: ['Bash(rm -rf *)', 'Edit'] });
  await p1;

  assert.equal(permissionRulesListEl.children.length, 1);
  assert.equal(permissionRulesListEl.children[0].children[0].textContent, 'Bash(git status)');
});

test('chain-ui: savePolicy/chainNow catch rejections, validation reverts actionSelect, loadLog/render handle races and session switch', async () => {
  const actionSelect = createEl('select');
  const listEl = createEl('ul');
  const addSelect = createEl('select');
  const addBtn = createEl('button');
  const askPresentCheckbox = createEl('input');
  const awayMinutesInput = createEl('input');
  const permissionSelect = createEl('select');
  const logBtn = createEl('button');
  const logEl = createEl('ul');
  logEl.hidden = true;
  const settingsRows = createEl('div');
  const chainBtn = createEl('button');
  const chainMenu = createEl('div');
  chainMenu.hidden = true;
  const chainMenuSelect = createEl('select');
  const chainGoBtn = createEl('button');
  const offerBtn = createEl('button');
  const awayCheckbox = createEl('input');
  const awayRow = createEl('div');
  const errorEl = createEl('div');
  errorEl.hidden = true;

  let postBehavior = async () => ({ ok: true, json: async () => ({ persisted: true }) });
  const logCalls = [];
  const ui = initChainUi({
    actionSelect,
    listEl,
    addSelect,
    addBtn,
    askPresentCheckbox,
    awayMinutesInput,
    permissionSelect,
    logBtn,
    logEl,
    settingsRows,
    chainBtn,
    chainMenu,
    chainMenuSelect,
    chainGoBtn,
    offerBtn,
    awayCheckbox,
    awayRow,
    errorEl,
    getCatalog: () => ({
      list: () => [{ id: 'claude', label: 'Claude' }],
    }),
    post: (action, body) => postBehavior(action, body),
    get: () => {
      const d = deferred();
      logCalls.push(d);
      return d.promise;
    },
    sendAway: () => {},
    onChained: () => {},
  });

  // Render session s1 with saved action 'wait' and empty list
  ui.render({ id: 's1', rateLimitAction: 'wait', chainList: [] }, { supportsRateLimits: true });
  assert.equal(actionSelect.value, 'wait');

  // Empty-list validation failure reverts actionSelect to 'wait' and keeps awayRow hidden
  actionSelect.value = 'chain';
  actionSelect.dispatch('change');
  assert.equal(actionSelect.value, 'wait');
  assert.equal(awayRow.hidden, true);
  assert.match(errorEl.textContent, /Add at least one account/);
  assert.equal(errorEl.hidden, false);

  // Adding an account clears the validation error
  addSelect.value = 'claude::';
  addBtn.dispatch('click');
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(errorEl.hidden, true);

  // savePolicy post rejection is caught and shown in errorEl
  postBehavior = async () => { throw new Error('save network fail'); };
  actionSelect.value = 'none';
  actionSelect.dispatch('change');
  await Promise.resolve();
  await Promise.resolve();
  assert.match(errorEl.textContent, /save network fail/);
  assert.equal(errorEl.hidden, false);

  // chainNow post rejection is caught and re-enables buttons
  postBehavior = async () => { throw new Error('chain network fail'); };
  chainGoBtn.dispatch('click');
  await Promise.resolve();
  await Promise.resolve();
  assert.match(errorEl.textContent, /chain network fail/);
  assert.equal(chainGoBtn.disabled, false);
  assert.equal(offerBtn.disabled, false);

  // Overlapping loadLog calls discard stale response
  logBtn.dispatch('click');
  logBtn.dispatch('click');
  assert.equal(logCalls.length, 2);
  logCalls[1].resolve({ json: async () => ({ entries: [{ event: 'chained', trigger: 'manual' }] }) });
  await Promise.resolve();
  await Promise.resolve();
  logCalls[0].resolve({ json: async () => ({ entries: [] }) });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(logEl.hidden, false);
  assert.equal(logEl.children.length, 1);
  assert.match(logEl.children[0].textContent, /chained/);

  // Re-rendering same session s1 keeps logEl visible
  ui.render({ id: 's1', rateLimitAction: 'wait', chainList: [] }, { supportsRateLimits: true });
  assert.equal(logEl.hidden, false);

  // Switching to s2 resets/hides logEl and clears stale non-summary error
  ui.render({ id: 's2', rateLimitAction: 'none', chainList: [] }, { supportsRateLimits: true });
  assert.equal(logEl.hidden, true);
  assert.equal(logEl.children.length, 0);
  assert.equal(errorEl.hidden, true);
});
