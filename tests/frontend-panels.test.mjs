import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { installDomStub } from './helpers/dom-stub.mjs';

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

installDomStub();

const baseCreateElement = globalThis.document.createElement;

function enhanceElement(el) {
  const listeners = new Map();
  let innerHtml = '';
  let selectValue;

  Object.defineProperty(el, 'disabled', {
    get() { return this._disabled; },
    set(v) { this._disabled = Boolean(v); },
    configurable: true,
  });
  Object.defineProperty(el, 'checked', {
    get() { return this._checked; },
    set(v) { this._checked = Boolean(v); },
    configurable: true,
  });
  Object.defineProperty(el, 'type', {
    get() { return this._type; },
    set(v) { this._type = String(v || ''); },
    configurable: true,
  });
  Object.defineProperty(el, 'className', {
    get() { return this.attrs.class || ''; },
    set(v) {
      if (v) this.attrs.class = String(v);
      else delete this.attrs.class;
    },
    configurable: true,
  });
  Object.defineProperty(el, 'innerHTML', {
    get() { return innerHtml; },
    set(v) {
      innerHtml = String(v ?? '');
      this.children = [];
      selectValue = undefined;
    },
    configurable: true,
  });

  if (el.tag === 'select') {
    Object.defineProperty(el, 'value', {
      get() {
        if (selectValue !== undefined) return selectValue;
        return this.children[0]?.value ?? '';
      },
      set(v) {
        selectValue = String(v ?? '');
      },
      configurable: true,
    });
  } else {
    el.value = '';
  }

  el.hidden = false;
  el.title = '';
  el.open = false;
  el.showModal = () => { el.open = true; };
  el.close = () => { el.open = false; };
  el.addEventListener = (type, fn) => {
    if (!listeners.has(type)) listeners.set(type, []);
    listeners.get(type).push(fn);
  };
  el.dispatch = async (type, event = {}) => {
    const handlers = listeners.get(type) || [];
    for (const fn of handlers) {
      await fn({ type, target: el, preventDefault() {}, stopPropagation() {}, ...event });
    }
  };
  el.click = () => el.dispatch('click');
  el.contains = (node) => {
    if (!node) return false;
    if (node === el) return true;
    return (el.children || []).some((child) => (typeof child.contains === 'function' ? child.contains(node) : child === node));
  };
  return el;
}

globalThis.document.createElement = (tag) => enhanceElement(baseCreateElement(tag));
globalThis.document.activeElement = null;

function el(tag = 'div') {
  return globalThis.document.createElement(tag);
}

const { initStatsPanel } = await import('../public/stats-panel.js');
const { createPromptHistoryStore, fuzzyScore } = await import('../public/prompt-history.js');
const { createAgentLivenessTracker } = await import('../public/agent-liveness.js');
const { initDirBrowser } = await import('../public/dir-browser.js');
const { initSessionControlsPanel } = await import('../public/session-controls-panel.js');
const { encodeTarget, decodeTarget, buildTargetOptions, initChainUi } = await import('../public/chain-ui.js');

function flushMicrotasks() {
  return new Promise((resolve) => setImmediate(resolve));
}

test('stats-panel formats usage, context bar thresholds, unpriced models, rate limits, and reset', () => {
  const strip = el('div');
  const panel = initStatsPanel({ el: strip });
  assert.equal(strip.hidden, true);
  assert.equal(strip.innerHTML, '');

  panel.update(null);
  assert.equal(strip.hidden, true);

  panel.update(
    {
      costUsd: 0.07000000000000001,
      inputTokens: 1500,
      outputTokens: 2_500_000,
      cacheReadTokens: 3000,
      cacheWriteTokens: 1000,
      cacheHitRate: 0.75,
      perTool: [{ name: 'Bash', costUsd: 0.05, calls: 2 }],
      unpriced: ['custom<model>'],
    },
    { percentage: 85, totalTokens: 170_000, maxTokens: 200_000, autoCompact: { warnPercent: 80 } },
    {
      five_hour: { utilization: 42.4, resets_at: Date.parse('2026-08-20T15:00:00Z') },
      seven_day: { utilization: 18.6, resets_at: null },
    },
  );

  assert.equal(strip.hidden, false);
  assert.match(strip.innerHTML, /\$0\.07/);
  assert.match(strip.innerHTML, /1\.5K in · 2\.5M out/);
  assert.match(strip.innerHTML, /4\.0K cache \(75% hit\)/);
  assert.match(strip.innerHTML, /1 tool/);
  assert.match(strip.innerHTML, /class="ctx-red"[^>]*>\[#########-\] 170K\/200K/);
  assert.match(strip.innerHTML, /custom&lt;model&gt;/);
  assert.match(strip.innerHTML, /42% 5h \(resets /);
  assert.match(strip.innerHTML, /19% 7d/);

  // Yellow and green thresholds.
  panel.update({ costUsd: 0.001, inputTokens: 10, outputTokens: 20 }, { percentage: 55, totalTokens: 55_000, maxTokens: 100_000 });
  assert.match(strip.innerHTML, /\$0\.01/);
  assert.match(strip.innerHTML, /class="ctx-yellow"/);

  panel.update({ costUsd: Number.NaN, inputTokens: 1, outputTokens: 2 }, { percentage: 20, totalTokens: 20_000, maxTokens: 100_000 });
  assert.match(strip.innerHTML, />—<\/span>/);
  assert.match(strip.innerHTML, /class="ctx-green"/);

  panel.reset();
  assert.equal(strip.hidden, true);
  assert.equal(strip.innerHTML, '');
});

test('prompt-history fuzzyScore and store handle matching, persistence, dedupe, cap, and storage errors', () => {
  assert.equal(fuzzyScore('src/router.js', ''), 0);
  assert.equal(fuzzyScore('src/router.js', 'src'), 0);
  assert.equal(fuzzyScore('src/router.js', 'SRJ'), 9); // skips 'rc/' (3) + 'outer.' (6) = 9
  assert.equal(fuzzyScore('src/router.js', 'z'), null);
  assert.equal(fuzzyScore('abc', 'cba'), null);

  const mem = new Map();
  let throwSet = false;
  globalThis.localStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => {
      if (throwSet) throw new Error('quota exceeded');
      mem.set(k, v);
    },
  };

  const store = createPromptHistoryStore();
  store.record('ignored without cwd');
  assert.deepEqual(store.list(), []);

  store.setCwd('/proj/a');
  store.record('first');
  store.record('first'); // immediate duplicate skipped
  store.record('second');
  assert.deepEqual(store.list(), ['first', 'second']);

  // Calling setCwd with the unchanged cwd does not reload/overwrite in-memory list.
  mem.set('cockpit:history:/proj/a', JSON.stringify(['stale']));
  store.setCwd('/proj/a');
  assert.deepEqual(store.list(), ['first', 'second']);

  // Switching cwd loads that cwd's history; corrupt JSON falls back to [].
  mem.set('cockpit:history:/proj/corrupt', '{broken');
  store.setCwd('/proj/corrupt');
  assert.deepEqual(store.list(), []);

  // Caps at 300 entries and survives setItem errors.
  store.setCwd('/proj/cap');
  for (let i = 0; i < 310; i += 1) store.record(`msg-${i}`);
  assert.equal(store.list().length, 300);
  assert.equal(store.list()[0], 'msg-10');
  assert.equal(store.list()[299], 'msg-309');

  throwSet = true;
  store.record('still-in-memory');
  assert.equal(store.list().at(-1), 'still-in-memory');
});

test('agent-liveness tracks concurrent subagents, stalls out after 4 polls, and cancels cleanly on reset', async () => {
  const prevFetch = globalThis.fetch;
  const prevSetTimeout = globalThis.setTimeout;
  const prevClearTimeout = globalThis.clearTimeout;

  let nextTimerId = 1;
  const timers = new Map();
  globalThis.setTimeout = (fn) => {
    const id = nextTimerId++;
    timers.set(id, fn);
    return id;
  };
  globalThis.clearTimeout = (id) => {
    timers.delete(id);
  };

  const fetchedUrls = [];
  const responses = new Map();
  globalThis.fetch = async (url) => {
    fetchedUrls.push(url);
    const key = url.includes('/agent/tool-1') ? 'tool-1' : 'tool-2';
    const next = responses.get(key);
    if (next instanceof Error) throw next;
    return { ok: true, json: async () => next };
  };

  try {
    const counts = [];
    const tracker = createAgentLivenessTracker({
      onChange: (n) => counts.push(n),
      getSubscription: () => 'mpg',
    });

    responses.set('tool-1', { mtimeMs: 100 });
    tracker.track('sess-1', 'tool-1');
    tracker.track('sess-1', 'tool-1'); // duplicate ignored
    tracker.track('', 'ignored');
    assert.equal(tracker.count(), 1);
    assert.deepEqual(counts, [1]);

    await flushMicrotasks();
    assert.match(fetchedUrls[0], /\/api\/history\/sess-1\/agent\/tool-1\?subscription=mpg$/);

    // Poll 1: mtime grew to 100 (from null) -> stallCount 0, still tracked.
    assert.equal(timers.size, 1);

    // Trigger 4 polls with unchanged mtime (or network error) -> removed after 4th stall.
    for (let i = 0; i < 4; i += 1) {
      if (i === 2) responses.set('tool-1', new Error('network glitch'));
      else responses.set('tool-1', { mtimeMs: 100 });
      const [id, fn] = [...timers.entries()][0];
      timers.delete(id);
      fn();
      await flushMicrotasks();
    }

    assert.equal(tracker.count(), 0);
    assert.deepEqual(counts, [1, 0]);
    assert.equal(timers.size, 0);

    // Reset clears active timers and counts immediately.
    responses.set('tool-2', { mtimeMs: 200 });
    tracker.track('sess-1', 'tool-2');
    await flushMicrotasks();
    assert.equal(timers.size, 1);
    tracker.reset();
    assert.equal(tracker.count(), 0);
    assert.equal(timers.size, 0);
    assert.deepEqual(counts, [1, 0, 1, 0]);
  } finally {
    globalThis.fetch = prevFetch;
    globalThis.setTimeout = prevSetTimeout;
    globalThis.clearTimeout = prevClearTimeout;
  }
});

test('dir-browser loads directories, navigates into/up, calls onSelect override, and alerts on failure', async () => {
  const prevFetch = globalThis.fetch;
  const prevAlert = globalThis.alert;
  const alerts = [];
  globalThis.alert = (msg) => alerts.push(msg);

  const browsePayloads = {
    '/root': {
      path: '/root',
      parent: '/',
      entries: [{ name: 'sub', path: '/root/sub' }],
    },
    '/root/sub': {
      path: '/root/sub',
      parent: '/root',
      entries: [],
    },
  };
  globalThis.fetch = async (url) => {
    const parsed = new URL(url, 'http://localhost');
    const target = parsed.searchParams.get('path');
    if (target === '/bad') {
      return { ok: false, statusText: 'Bad Request', json: async () => ({ error: 'not a dir' }) };
    }
    return { ok: true, json: async () => browsePayloads[target] };
  };

  try {
    const modal = el('dialog');
    const pathLabel = el('span');
    const list = el('ul');
    const upButton = el('button');
    const selectButton = el('button');
    const cancelButton = el('button');
    const selected = [];
    const overridden = [];

    const browser = initDirBrowser({
      modal,
      pathLabel,
      list,
      upButton,
      selectButton,
      cancelButton,
      onSelect: (p) => selected.push(p),
    });

    browser.open('/root');
    await flushMicrotasks();
    assert.equal(modal.open, true);
    assert.equal(pathLabel.textContent, '/root');
    assert.equal(upButton.disabled, false);
    assert.equal(upButton.dataset.parent, '/');
    assert.equal(list.children.length, 1);

    // Click subdirectory entry.
    await list.children[0].children[0].click();
    await flushMicrotasks();
    assert.equal(pathLabel.textContent, '/root/sub');
    assert.equal(upButton.dataset.parent, '/root');

    // Click up button.
    await upButton.click();
    await flushMicrotasks();
    assert.equal(pathLabel.textContent, '/root');

    await selectButton.click();
    assert.deepEqual(selected, ['/root']);
    assert.equal(modal.open, false);

    // Open with one-off override and then cancel.
    browser.open('/root', (p) => overridden.push(p));
    await flushMicrotasks();
    await selectButton.click();
    assert.deepEqual(overridden, ['/root']);
    assert.deepEqual(selected, ['/root']);

    browser.open('/bad');
    await flushMicrotasks();
    assert.deepEqual(alerts, ['could not browse: not a dir']);
    await cancelButton.click();
    assert.equal(modal.open, false);
  } finally {
    globalThis.fetch = prevFetch;
    globalThis.alert = prevAlert;
  }
});

test('session-controls-panel manages git guard, handshake trust, and permission rules list', async () => {
  const gitGuardModeEl = el('select');
  const gitCommitMessageValidationEl = el('input');
  const gitGuardErrorEl = el('div');
  const handshakeStatusEl = el('span');
  const handshakeInputEl = el('input');
  const handshakeSaveBtnEl = el('button');
  const handshakeErrorEl = el('div');
  const permissionRulesListEl = el('ul');

  let gitGuardState = { mode: 'commit', validateCommitMessage: true };
  let failGitSave = false;
  let handshakeTrusted = false;
  let rules = ['Bash(npm test)', 'Write'];
  const savedGuards = [];
  const revoked = [];

  const panel = initSessionControlsPanel({
    gitGuardModeEl,
    gitCommitMessageValidationEl,
    gitGuardErrorEl,
    getGitGuardMode: async () => gitGuardState,
    setGitGuardMode: async (next) => {
      if (failGitSave) throw new Error('disk full');
      savedGuards.push(next);
      gitGuardState = next;
    },
    handshakeStatusEl,
    handshakeInputEl,
    handshakeSaveBtnEl,
    handshakeErrorEl,
    getHandshakeStatus: async () => ({ handshakeTrusted }),
    saveHandshakeValue: async (value) => ({ trusted: value === 'secret-123' }),
    permissionRulesListEl,
    getPermissionRules: async () => ({ allow: rules }),
    revokePermissionRule: async (rule) => {
      revoked.push(rule);
      rules = rules.filter((r) => r !== rule);
    },
  });

  await panel.refreshGitGuardMode();
  assert.equal(gitGuardModeEl.value, 'commit');
  assert.equal(gitCommitMessageValidationEl.checked, true);
  assert.equal(gitGuardErrorEl.hidden, true);

  gitGuardModeEl.value = 'off';
  gitCommitMessageValidationEl.checked = false;
  await gitGuardModeEl.dispatch('change');
  assert.deepEqual(savedGuards, [{ mode: 'off', validateCommitMessage: false }]);

  failGitSave = true;
  await gitCommitMessageValidationEl.dispatch('change');
  assert.equal(gitGuardErrorEl.hidden, false);
  assert.match(gitGuardErrorEl.textContent, /disk full/);

  await panel.refreshHandshakeStatus();
  assert.match(handshakeStatusEl.textContent, /not trusted/);

  handshakeInputEl.value = 'wrong';
  await handshakeSaveBtnEl.click();
  assert.match(handshakeStatusEl.textContent, /did not match/);

  handshakeInputEl.value = 'secret-123';
  await handshakeSaveBtnEl.click();
  assert.equal(handshakeStatusEl.textContent, '✓ trusted');

  await panel.refreshPermissionRulesList();
  assert.equal(permissionRulesListEl.children.length, 2);
  assert.equal(permissionRulesListEl.children[0].children[0].textContent, 'Bash(npm test)');

  await permissionRulesListEl.children[0].children[1].click();
  await flushMicrotasks();
  assert.deepEqual(revoked, ['Bash(npm test)']);
  assert.equal(permissionRulesListEl.children.length, 1);
  assert.equal(permissionRulesListEl.children[0].children[0].textContent, 'Write');
});

test('chain-ui encodes/decodes targets, renders state, edits chain list, chains now, and loads log', async () => {
  assert.equal(encodeTarget({ provider: 'claude', subscription: 'mpg' }), 'claude::mpg');
  assert.equal(encodeTarget({ provider: 'grok', subscription: null }), 'grok::');
  assert.deepEqual(decodeTarget('claude::mpg'), { provider: 'claude', subscription: 'mpg' });
  assert.deepEqual(decodeTarget('grok::'), { provider: 'grok', subscription: null });
  assert.equal(decodeTarget(''), null);

  const catalog = {
    list: () => [
      { id: 'claude', label: 'Claude', launch: { subscriptions: [{ id: 'default', label: 'Default' }, { id: 'mpg', label: 'MPG' }] } },
      { id: 'codex', label: 'Codex', launch: {} },
      { id: 'grok', label: 'Grok', hidden: true, launch: {} },
    ],
  };
  assert.deepEqual(buildTargetOptions(catalog), [
    { value: 'claude::default', label: 'Claude (Default)' },
    { value: 'claude::mpg', label: 'Claude (MPG)' },
    { value: 'codex::', label: 'Codex' },
    { value: 'grok::', label: 'Grok', hidden: true },
  ]);

  const refs = {
    actionSelect: el('select'),
    listEl: el('ul'),
    addSelect: el('select'),
    addBtn: el('button'),
    askPresentCheckbox: el('input'),
    awayMinutesInput: el('input'),
    permissionSelect: el('select'),
    logBtn: el('button'),
    logEl: el('ul'),
    settingsRows: el('div'),
    chainBtn: el('button'),
    chainMenu: el('div'),
    chainMenuSelect: el('select'),
    chainGoBtn: el('button'),
    offerBtn: el('button'),
    awayCheckbox: el('input'),
    awayRow: el('div'),
    errorEl: el('div'),
  };
  refs.chainMenu.hidden = true;
  refs.offerBtn.hidden = true;
  refs.awayRow.hidden = true;
  refs.errorEl.hidden = true;

  const posts = [];
  const awaySignals = [];
  const openedSessions = [];
  let logEntries = [
    { at: '2026-08-20T10:00:00Z', event: 'chained', trigger: 'manual', from: { provider: 'claude', subscription: 'default' }, to: { provider: 'codex', subscription: null } },
  ];

  const ui = initChainUi({
    ...refs,
    getCatalog: () => catalog,
    post: async (action, body) => {
      posts.push({ action, body });
      if (action === 'chain-policy') return { ok: true, json: async () => ({ persisted: true }) };
      if (action === 'chain') return { ok: true, json: async () => ({ newSession: { id: 'next-1', token: 'tok-1' } }) };
      return { ok: false, statusText: 'Err', json: async () => ({ error: 'bad' }) };
    },
    get: async (action) => {
      assert.equal(action, 'chain-log');
      return { ok: true, json: async () => ({ entries: logEntries }) };
    },
    sendAway: (v) => awaySignals.push(v),
    onChained: (s) => openedSessions.push(s),
  });

  // Render unsupported session hides settingsRows.
  ui.render({ provider: 'grok', providerSessionId: null }, { supportsRateLimits: false });
  assert.equal(refs.settingsRows.hidden, true);
  assert.equal(refs.chainBtn.hidden, true);

  // Render supported session with offer and chainList (including hidden entry).
  ui.render({
    provider: 'claude',
    subscription: 'default',
    providerSessionId: 'ps-1',
    rateLimitAction: 'chain',
    autoContinue: false,
    chainList: [{ provider: 'claude', subscription: 'default' }, { provider: 'grok', subscription: null }],
    chainNext: { provider: 'codex', subscription: null },
    chainOffer: true,
    chainOptions: { askWhenPresent: true, awayMinutes: 15, permissionMode: 'inherit' },
    presence: { forcedAway: true },
  }, { supportsRateLimits: true });

  assert.equal(refs.settingsRows.hidden, false);
  assert.equal(refs.actionSelect.value, 'chain');
  assert.equal(refs.awayRow.hidden, false);
  assert.equal(refs.awayCheckbox.checked, true);
  assert.equal(refs.chainBtn.hidden, false);
  assert.equal(refs.offerBtn.hidden, false);
  assert.equal(refs.offerBtn.textContent, 'Chain to Codex now');
  assert.equal(refs.chainMenuSelect.value, 'codex::');
  assert.equal(refs.listEl.children.length, 2);
  assert.match(refs.listEl.children[0].children[0].textContent, /\(this session\)/);
  assert.match(refs.listEl.children[1].children[0].textContent, /\(hidden, skipped\)/);
  // Hidden 'grok' is omitted from addSelect options.
  assert.deepEqual(refs.addSelect.children.map((o) => o.value), ['claude::default', 'claude::mpg', 'codex::']);

  // Add codex target and move it up, saving policy each time.
  refs.addSelect.value = 'codex::';
  await refs.addBtn.click();
  assert.equal(refs.listEl.children.length, 3);
  assert.equal(posts.at(-1).action, 'chain-policy');
  assert.equal(posts.at(-1).body.chainList.length, 3);

  // Move last item up (index 2 -> 1).
  await refs.listEl.children[2].children[1].click();
  assert.match(refs.listEl.children[1].children[0].textContent, /Codex/);

  // Switching action away from 'chain' turns away off and saves policy.
  refs.actionSelect.value = 'none';
  await refs.actionSelect.dispatch('change');
  assert.deepEqual(awaySignals, [false]);
  assert.equal(refs.awayRow.hidden, true);

  // Trigger manual chain via offerBtn.
  await refs.offerBtn.click();
  assert.deepEqual(posts.at(-1), { action: 'chain', body: {} });
  assert.deepEqual(openedSessions, [{ id: 'next-1', token: 'tok-1' }]);

  // Load chain log.
  await refs.logBtn.click();
  assert.equal(refs.logEl.hidden, false);
  assert.equal(refs.logEl.children.length, 1);
  assert.match(refs.logEl.children[0].textContent, /chained\s+Claude \(Default\) -> Codex \(manual\)/);

  // Empty log fallback.
  logEntries = [];
  await refs.logBtn.click();
  assert.match(refs.logEl.children[0].textContent, /Nothing yet/);
});

test('detail-pane scopes --detail-pane-offset to live pane so #historyDetailPane does not overwrite it', async (t) => {
  const prevWindow = globalThis.window;
  const prevFetch = globalThis.fetch;
  const prevGetElementById = globalThis.document.getElementById;
  const prevDocumentElement = globalThis.document.documentElement;
  const prevResizeObserver = globalThis.ResizeObserver;

  const windowResizeListeners = [];
  const observedPanels = [];
  const docProps = new Map();
  const docEl = {
    style: {
      setProperty: (name, value) => docProps.set(name, value),
      getPropertyValue: (name) => docProps.get(name) ?? '',
    },
  };

  function makePaneEl(width = 0) {
    const node = el('div');
    const classes = new Set();
    let currentWidth = width;
    node.classList = {
      add: (...names) => names.forEach((n) => classes.add(n)),
      remove: (...names) => names.forEach((n) => classes.delete(n)),
      toggle: (name, force) => {
        const next = force === undefined ? !classes.has(name) : Boolean(force);
        if (next) classes.add(name);
        else classes.delete(name);
        return next;
      },
      contains: (name) => classes.has(name),
    };
    node.setAttribute = (k, v) => { node.attrs[k] = String(v); };
    node.replaceChildren = (...children) => { node.children = children; };
    node.getBoundingClientRect = () => ({ width: currentWidth, height: 400 });
    node.setWidth = (w) => { currentWidth = w; };
    return node;
  }

  function makeTabButtons() {
    return ['summary', 'payload', 'result', 'timing'].map((tab) => {
      const btn = makePaneEl();
      btn.dataset.tab = tab;
      return btn;
    });
  }

  const historyElements = {
    historyDetailPane: makePaneEl(380),
    historyDetailPaneLabel: makePaneEl(),
    historyDetailPaneFollowLiveBtn: makePaneEl(),
    historyDetailPaneBody: makePaneEl(),
  };

  globalThis.window = {
    fetch: async () => ({ ok: true, json: async () => ({ messages: [] }) }),
    matchMedia: () => ({ matches: false }),
    addEventListener: (type, fn) => {
      if (type === 'resize') windowResizeListeners.push(fn);
    },
  };
  globalThis.fetch = globalThis.window.fetch;
  globalThis.document.documentElement = docEl;
  globalThis.document.getElementById = (id) => historyElements[id] || null;
  globalThis.ResizeObserver = class {
    constructor(cb) { this.cb = cb; }
    observe(target) { observedPanels.push({ target, cb: this.cb }); }
  };

  t.after(() => {
    globalThis.window = prevWindow;
    globalThis.fetch = prevFetch;
    globalThis.document.getElementById = prevGetElementById;
    globalThis.document.documentElement = prevDocumentElement;
    globalThis.ResizeObserver = prevResizeObserver;
  });

  const { initDetailPane } = await import('../public/detail-pane.js');
  const { initHistoryPane } = await import('../public/history-pane.js');

  const livePanel = makePaneEl(420);
  const livePane = initDetailPane({
    panel: livePanel,
    headerLabel: makePaneEl(),
    followLiveBtn: makePaneEl(),
    tabButtons: makeTabButtons(),
    body: makePaneEl(),
    offsetTarget: docEl,
  });

  assert.equal(docEl.style.getPropertyValue('--detail-pane-offset'), '420px');
  assert.equal(observedPanels.length, 1);
  assert.equal(observedPanels[0].target, livePanel);
  assert.equal(windowResizeListeners.length, 1);

  const modal = makePaneEl();
  modal.querySelectorAll = () => makeTabButtons();
  modal.close = () => {
    if (!modal.open) return;
    modal.open = false;
    modal.dispatch('close');
  };
  const historyBody = makePaneEl();
  const historyPane = initHistoryPane({
    modal,
    body: historyBody,
    closeButton: makePaneEl(),
    titleEl: makePaneEl(),
    exportButton: makePaneEl(),
  });

  // #historyDetailPane must neither overwrite --detail-pane-offset nor attach global resize observers.
  assert.equal(docEl.style.getPropertyValue('--detail-pane-offset'), '420px');
  assert.equal(observedPanels.length, 1);
  assert.equal(windowResizeListeners.length, 1);

  // Opening and closing History (with a different pane width) leaves live offset intact.
  historyElements.historyDetailPane.setWidth(290);
  await historyPane.open({ sessionId: 'hist-1', label: 'Past session' });
  for (const fn of windowResizeListeners) fn();
  assert.equal(docEl.style.getPropertyValue('--detail-pane-offset'), '420px');
  historyPane.close();
  assert.equal(docEl.style.getPropertyValue('--detail-pane-offset'), '420px');

  // Live pane still updates --detail-pane-offset on toggle and resize.
  livePane.setEnabled(false);
  assert.equal(docEl.style.getPropertyValue('--detail-pane-offset'), '0px');
  livePane.setEnabled(true);
  assert.equal(docEl.style.getPropertyValue('--detail-pane-offset'), '420px');
  livePanel.setWidth(500);
  observedPanels[0].cb();
  assert.equal(docEl.style.getPropertyValue('--detail-pane-offset'), '500px');

  // Confirm app.js wires the live pane to document.documentElement.
  const appSource = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.match(appSource, /initDetailPane\(\{[\s\S]*?offsetTarget:\s*document\.documentElement/);
});
