import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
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

// Minimal DOM additions needed by stream-view.js and approval-panel.js on top of dom-stub.mjs.
function installRichDomStub() {
  class StubElement {
    constructor(tag) {
      this.tag = tag;
      this.tagName = String(tag).toUpperCase();
      this.children = [];
      this.parentNode = null;
      this.attrs = {};
      this.dataset = {};
      this.style = {};
      this.listeners = new Map();
      this._className = '';
      this._textContent = '';
      this._innerHTML = '';
      this.hidden = false;
      this.disabled = false;
      this.value = '';
      this.id = '';
      this.title = '';
      this.type = '';
      this.placeholder = '';
      this.open = false;
      this.tabIndex = 0;
      this.scrollTop = 0;
      this.scrollHeight = 0;
      this.clientHeight = 100;
      this.classList = {
        add: (...names) => {
          const set = new Set(this._className.split(/\s+/).filter(Boolean));
          for (const n of names) set.add(n);
          this._className = [...set].join(' ');
        },
        remove: (...names) => {
          const set = new Set(this._className.split(/\s+/).filter(Boolean));
          for (const n of names) set.delete(n);
          this._className = [...set].join(' ');
        },
        toggle: (name, force) => {
          const has = this.classList.contains(name);
          const next = force === undefined ? !has : Boolean(force);
          if (next) this.classList.add(name);
          else this.classList.remove(name);
          return next;
        },
        contains: (name) => this._className.split(/\s+/).filter(Boolean).includes(name),
      };
    }
    set className(v) { this._className = String(v || ''); }
    get className() { return this._className; }
    set textContent(v) { this._textContent = String(v ?? ''); this.children = []; }
    get textContent() {
      if (this.children.length === 0) return this._textContent;
      return this._textContent + this.children.map((c) => c.textContent ?? '').join('');
    }
    set innerHTML(v) { this._innerHTML = String(v ?? ''); this.children = []; this._textContent = ''; }
    get innerHTML() { return this._innerHTML; }
    get firstElementChild() { return this.children[0] || null; }
    get firstChild() { return this.children[0] || null; }
    append(...nodes) {
      for (const n of nodes) {
        if (n && typeof n === 'object') {
          if (n.isFragment) {
            this.append(...n.children);
          } else {
            n.parentNode = this;
            this.children.push(n);
          }
        }
      }
    }
    prepend(...nodes) {
      for (let i = nodes.length - 1; i >= 0; i--) {
        const n = nodes[i];
        if (n && typeof n === 'object') {
          if (n.isFragment) {
            this.prepend(...n.children);
          } else {
            n.parentNode = this;
            this.children.unshift(n);
          }
        }
      }
    }
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    getAttribute(k) { return this.attrs[k] ?? null; }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    dispatchEvent(event) {
      for (const fn of this.listeners.get(event.type) || []) fn(event);
    }
    click() { this.dispatchEvent({ type: 'click', target: this, preventDefault() {}, stopPropagation() {} }); }
    focus() {}
    showModal() { this.open = true; }
    close() { this.open = false; }
    matchesSelector(sel) {
      if (sel.startsWith('#')) return this.id === sel.slice(1);
      if (sel.startsWith('.')) return this.classList.contains(sel.slice(1));
      return this.tag.toLowerCase() === sel.toLowerCase();
    }
    closest(selector) {
      const parts = selector.split(',').map((s) => s.trim()).filter(Boolean);
      let cur = this;
      while (cur) {
        if (parts.some((p) => cur.matchesSelector?.(p))) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    querySelectorAll(selector) {
      const parts = selector.split(',').map((s) => s.trim()).filter(Boolean);
      const matchesPart = (node, p, isDirectChild) => {
        if (p.startsWith(':scope > ')) {
          return isDirectChild && matchesPart(node, p.slice(':scope > '.length).trim(), true);
        }
        if (p.includes('.')) {
          const segs = p.split('.').filter(Boolean);
          return segs.every((seg) => node.classList?.contains(seg));
        }
        return node.matchesSelector?.(p);
      };
      const out = [];
      const walk = (node, depth) => {
        for (const c of node.children || []) {
          if (parts.some((p) => matchesPart(c, p, depth === 0))) out.push(c);
          walk(c, depth + 1);
        }
      };
      walk(this, 0);
      return out;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  }

  class StubFragment {
    constructor() { this.children = []; this.isFragment = true; }
    append(...nodes) { this.children.push(...nodes); }
  }

  globalThis.document = {
    createElement: (tag) => new StubElement(tag),
    createTextNode: (text) => ({ textContent: String(text) }),
    createDocumentFragment: () => new StubFragment(),
    querySelector: () => null,
  };
  return { StubElement };
}

const { initStatsPanel } = await import('../public/stats-panel.js');
const { renderMessage, resetStreamView, prependHistory, summarizeFileChange } = await import('../public/stream-view.js');
const { segmentsToLines, countLines } = await import('../public/changes-model.js');
const { getToolCallRecord } = await import('../public/tool-call-store.js');
const { initApprovalPanel } = await import('../public/approval-panel.js');

// Line endings normalised: app.js has been both CRLF and LF, and the slice markers below must not depend on it.
const appSource = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

// 1. stats-panel.js: XSS escaping of usage.unpriced
test('stats-panel escapes usage.unpriced inside title attribute', () => {
  const el = { innerHTML: '', hidden: true };
  const panel = initStatsPanel({ el });
  panel.update({
    costUsd: 0.02,
    inputTokens: 100,
    outputTokens: 50,
    unpriced: ['bad" onmouseover="alert(1)', '<script>evil()</script>'],
  });
  assert.equal(el.hidden, false);
  assert.match(el.innerHTML, /title="No pricing entry for: bad&quot; onmouseover=&quot;alert\(1\), &lt;script&gt;evil\(\)&lt;\/script&gt; - cost shown may be understated"/);
  assert.ok(!el.innerHTML.includes('bad" onmouseover='));
  assert.ok(!el.innerHTML.includes('<script>'));
});

// 2. app.js: ws.onmessage JSON.parse & object guards
test('app.js ws.onmessage ignores malformed JSON, non-objects, and invalid sdk:message payloads', () => {
  const start = appSource.indexOf('  ws.onmessage = (event) => {');
  const end = appSource.indexOf('  };\n}', start);
  assert.ok(start !== -1 && end !== -1, 'Expected ws.onmessage slice in app.js');
  const snippet = appSource.slice(start, end + '  };'.length);

  const rendered = [];
  const ws = {};
  const context = vm.createContext({
    ws,
    Date,
    Math,
    JSON,
    lastMessageAt: 0,
    lastSeq: 0,
    availableCommands: [],
    streamEl: {},
    canForkConversation: false,
    onRewindClick: null,
    hasFileCheckpointing: true,
    turnIndexUnreliable: false,
    turnChart: { nextPointIndex: () => 0, addPoint: () => {}, reset: () => {} },
    sessionProviderLabel: () => 'Claude',
    rewindButtonLabel: () => 'Rewind',
    selectLiveToolCall: () => {},
    openAgentTab: () => {},
    detailPane: { onToolCallStarted: () => {}, onToolResultArrived: () => {}, onToolOutput: () => {}, reset: () => {}, setTasks: () => {} },
    runningAgentToolIds: new Set(),
    agentLiveness: { track: () => {}, reset: () => {} },
    currentProviderSessionId: null,
    selectDelegatedTrace: () => {},
    showBlockedCommand: () => {},
    renderMessage: (el, msg) => rendered.push(msg),
    resetStreamView: () => {},
    applySession: () => {},
    openChainedSession: () => {},
    approvalPanel: { enqueue: () => {}, remove: () => {} },
    statsPanel: { update: () => {} },
    compactBtn: { classList: { toggle: () => {} }, title: '' },
    document: { getElementById: () => ({ open: false }) },
    mcpPanel: { refresh: () => {} },
    alert: () => {},
    queuePanel: { setQueue: () => {} },
    settings: { isDetailPaneEnabled: () => true, setDetailPaneEnabled: () => {} },
  });
  vm.runInContext(snippet, context);

  assert.doesNotThrow(() => ws.onmessage({ data: '{not-valid-json' }));
  assert.doesNotThrow(() => ws.onmessage({ data: 'null' }));
  assert.doesNotThrow(() => ws.onmessage({ data: '123' }));
  assert.doesNotThrow(() => ws.onmessage({ data: '"hello"' }));
  assert.doesNotThrow(() => ws.onmessage({ data: JSON.stringify({ type: 'sdk:message', seq: 1, message: null }) }));
  assert.doesNotThrow(() => ws.onmessage({ data: JSON.stringify({ type: 'sdk:message', seq: 2, message: 'bad' }) }));
  assert.equal(rendered.length, 0);

  ws.onmessage({ data: JSON.stringify({ type: 'sdk:message', seq: 3, message: { type: 'assistant', message: { content: [] } } }) });
  assert.equal(rendered.length, 1);
  assert.equal(rendered[0].type, 'assistant');
});

// 3. app.js: global Shift+Tab keydown restriction
test('app.js Shift+Tab only cycles mode outside dialogs and other interactive controls', () => {
  const start = appSource.indexOf("document.addEventListener('keydown', (event) => {");
  const end = appSource.indexOf('});', start);
  assert.ok(start !== -1 && end !== -1, 'Expected keydown listener slice in app.js');
  const snippet = appSource.slice(start, end + 3);

  const listeners = {};
  let openDialog = null;
  let cycles = 0;
  const context = vm.createContext({
    sessionId: 'sess-1',
    document: {
      body: { classList: { contains: () => false } },
      addEventListener: (type, fn) => { listeners[type] = fn; },
      querySelector: (sel) => (sel === 'dialog[open]' ? openDialog : null),
    },
    isSupervisedWorker: () => false,
    cycleMode: () => { cycles += 1; },
    isSuggestionPickerOpen: () => false,
    stopBtn: { hidden: true },
    interruptTurn: () => {},
  });
  vm.runInContext(snippet, context);
  const onKeydown = listeners.keydown;
  assert.equal(typeof onKeydown, 'function');

  const { StubElement } = installRichDomStub();
  const makeEvent = (target) => {
    let prevented = false;
    return {
      key: 'Tab',
      shiftKey: true,
      target,
      preventDefault() { prevented = true; },
      get prevented() { return prevented; },
    };
  };

  // Fires on document.body
  const body = new StubElement('body');
  const bodyEv = makeEvent(body);
  onKeydown(bodyEv);
  assert.equal(cycles, 1);
  assert.equal(bodyEv.prevented, true);

  // Fires on #composeInput textarea
  const composeInput = new StubElement('textarea');
  composeInput.id = 'composeInput';
  const composeEv = makeEvent(composeInput);
  onKeydown(composeEv);
  assert.equal(cycles, 2);
  assert.equal(composeEv.prevented, true);

  // Blocked when a <dialog open> exists
  openDialog = new StubElement('dialog');
  const dialogOpenEv = makeEvent(composeInput);
  onKeydown(dialogOpenEv);
  assert.equal(cycles, 2);
  assert.equal(dialogOpenEv.prevented, false);
  openDialog = null;

  // Blocked when target is inside a <dialog>
  const dialog = new StubElement('dialog');
  const innerSpan = new StubElement('span');
  dialog.append(innerSpan);
  const insideDialogEv = makeEvent(innerSpan);
  onKeydown(insideDialogEv);
  assert.equal(cycles, 2);
  assert.equal(insideDialogEv.prevented, false);

  // Blocked on other interactive controls (input, select, button, a, other textarea, nested child of button)
  for (const [tag, id] of [['input', 'rename'], ['select', 'scope'], ['button', 'ok'], ['a', 'link'], ['textarea', 'planFeedbackText']]) {
    const el = new StubElement(tag);
    el.id = id;
    const ev = makeEvent(el);
    onKeydown(ev);
    assert.equal(cycles, 2, `Shift+Tab should not cycle on <${tag}>`);
    assert.equal(ev.prevented, false);
  }
  const btn = new StubElement('button');
  const btnLabel = new StubElement('span');
  btn.append(btnLabel);
  const nestedBtnEv = makeEvent(btnLabel);
  onKeydown(nestedBtnEv);
  assert.equal(cycles, 2);
  assert.equal(nestedBtnEv.prevented, false);

  // Does not fire without sessionId
  context.sessionId = null;
  const noSessionEv = makeEvent(body);
  onKeydown(noSessionEv);
  assert.equal(cycles, 2);
});

// 4. stream-view.js: renderMessage forwards onToolOutput for system/tool_output
test('stream-view renderMessage wires onToolOutput through toolOpts to renderSystem', () => {
  const { StubElement } = installRichDomStub();
  const container = new StubElement('div');
  container.id = 'stream';
  resetStreamView(container);

  const outputCalls = [];
  const opts = {
    onToolOutput: (c, id) => outputCalls.push({ container: c, id }),
  };

  renderMessage(container, {
    type: 'assistant',
    message: {
      content: [{ type: 'tool_use', id: 'tool_1', name: 'Bash', input: { command: 'echo hi' } }],
    },
  }, opts);

  renderMessage(container, {
    type: 'system',
    subtype: 'tool_output',
    tool_use_id: 'tool_1',
    delta: 'line 1\n',
  }, opts);

  renderMessage(container, {
    type: 'system',
    subtype: 'tool_output',
    tool_use_id: 'unknown_tool',
    delta: 'ignored\n',
  }, opts);

  assert.equal(outputCalls.length, 1);
  assert.equal(outputCalls[0].container, container);
  assert.equal(outputCalls[0].id, 'tool_1');
  assert.equal(getToolCallRecord(container, 'tool_1').liveOutput, 'line 1\n');
});

// 5. approval-panel.js: error handling & button disabling across all approval kinds
function makeApprovalDom(StubElement) {
  const approvalBanner = new StubElement('div');
  approvalBanner.hidden = true;
  const approvalPlain = new StubElement('div');
  const approvalHeading = new StubElement('strong');
  const approvalDetail = new StubElement('pre');
  const approveBtn = new StubElement('button');
  const rejectBtn = new StubElement('button');
  const alwaysAllowScope = new StubElement('select');
  const alwaysAllowToolName = new StubElement('span');
  const planReviewControls = new StubElement('div');
  planReviewControls.hidden = true;
  const planFeedbackText = new StubElement('textarea');
  const planNoteText = new StubElement('input');
  const questionForm = new StubElement('form');
  questionForm.hidden = true;
  const approvalQueueCountEl = new StubElement('span');
  const gitPushModal = new StubElement('dialog');
  const gitPushCommandEl = new StubElement('pre');
  const gitPushErrorEl = new StubElement('p');
  gitPushErrorEl.hidden = true;
  const gitPushTitleEl = new StubElement('h3');
  const gitPushMessageEl = new StubElement('p');
  const gitPushAllowBtn = new StubElement('button');
  const gitPushBlockBtn = new StubElement('button');

  return {
    approvalBanner, approvalPlain, approvalHeading, approvalDetail,
    approveBtn, rejectBtn, alwaysAllowScope, alwaysAllowToolName,
    planReviewControls, planFeedbackText, planNoteText, questionForm,
    approvalQueueCountEl, gitPushModal, gitPushCommandEl, gitPushErrorEl,
    gitPushTitleEl, gitPushMessageEl, gitPushAllowBtn, gitPushBlockBtn,
    detailPane: { syncOffset: () => {} },
    tabChrome: { setPendingApproval: () => {}, setNeedsAttention: () => {} },
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

test('approval-panel disables buttons in-flight, keeps banner open, skips follow-up note, and shows error on plain/plan failure', async () => {
  const { StubElement } = installRichDomStub();
  const dom = makeApprovalDom(StubElement);
  let resolvePost;
  let postBehavior = 'http-error';
  const followUps = [];

  const panel = initApprovalPanel({
    ...dom,
    postDecision: () => new Promise((resolve, reject) => {
      resolvePost = () => {
        if (postBehavior === 'http-error') {
          resolve({ ok: false, status: 500, json: async () => ({ error: 'session locked' }) });
        } else if (postBehavior === 'bad-json') {
          resolve({ ok: false, status: 502, json: async () => { throw new Error('bad json'); } });
        } else if (postBehavior === 'reject') {
          reject(new Error('network down'));
        } else {
          resolve({ ok: true });
        }
      };
    }),
    sendFollowUpInput: (text) => followUps.push(text),
  });

  panel.enqueue({
    requestId: 'req-plan',
    toolName: 'ExitPlanMode',
    input: { plan: 'Step 1' },
  });
  dom.planNoteText.value = 'also run tests';

  // Click approve while server returns 500
  dom.approveBtn.click();
  assert.equal(dom.approveBtn.disabled, true);
  assert.equal(dom.rejectBtn.disabled, true);
  resolvePost();
  await flush();

  assert.equal(dom.approveBtn.disabled, false);
  assert.equal(dom.rejectBtn.disabled, false);
  assert.equal(dom.approvalBanner.hidden, false, 'Banner must stay open on error');
  assert.equal(followUps.length, 0, 'Follow-up note must not be sent when approval failed');
  const errEl = dom.approvalBanner.querySelector('.mcp-error');
  assert.ok(errEl, 'Banner should contain an inline error element');
  assert.equal(errEl.hidden, false);
  assert.match(errEl.textContent, /session locked/);

  // Non-JSON 502 fallback
  postBehavior = 'bad-json';
  dom.rejectBtn.click();
  assert.equal(dom.approveBtn.disabled, true);
  assert.equal(dom.rejectBtn.disabled, true);
  resolvePost();
  await flush();

  assert.equal(dom.approveBtn.disabled, false);
  assert.equal(dom.rejectBtn.disabled, false);
  assert.equal(dom.approvalBanner.hidden, false);
  assert.match(errEl.textContent, /server returned 502/);

  // Network rejection
  postBehavior = 'reject';
  dom.approveBtn.click();
  resolvePost();
  await flush();
  assert.equal(dom.approvalBanner.hidden, false);
  assert.equal(followUps.length, 0);
  assert.match(errEl.textContent, /network down/);

  // Retry succeeds -> hides banner, clears error, sends follow-up note
  postBehavior = 'ok';
  dom.approveBtn.click();
  assert.equal(errEl.hidden, true);
  resolvePost();
  await flush();

  assert.equal(dom.approvalBanner.hidden, true);
  assert.equal(dom.approveBtn.disabled, false);
  assert.equal(dom.rejectBtn.disabled, false);
  assert.deepEqual(followUps, ['also run tests']);
});

test('approval-panel disables AskUserQuestion submit/skip buttons in-flight and shows banner error on failure', async () => {
  const { StubElement } = installRichDomStub();
  const dom = makeApprovalDom(StubElement);
  let resolvePost;
  let shouldFail = true;

  const panel = initApprovalPanel({
    ...dom,
    postDecision: () => new Promise((resolve) => {
      resolvePost = () => resolve(shouldFail
        ? { ok: false, status: 409, json: async () => ({ error: 'already resolved' }) }
        : { ok: true });
    }),
    sendFollowUpInput: () => {},
  });

  panel.enqueue({
    requestId: 'req-q',
    toolName: 'AskUserQuestion',
    input: { questions: [{ question: 'Pick one', options: [{ label: 'A' }] }] },
  });

  const submitBtn = dom.questionForm.querySelector('.q-submit');
  const skipBtn = dom.questionForm.querySelector('.q-skip');
  assert.ok(submitBtn && skipBtn);

  dom.questionForm.onsubmit({ preventDefault() {} });
  assert.equal(submitBtn.disabled, true);
  assert.equal(skipBtn.disabled, true);

  resolvePost();
  await flush();

  assert.equal(submitBtn.disabled, false);
  assert.equal(skipBtn.disabled, false);
  assert.equal(dom.approvalBanner.hidden, false);
  const errEl = dom.approvalBanner.querySelector('.mcp-error');
  assert.equal(errEl.hidden, false);
  assert.match(errEl.textContent, /already resolved/);

  // Skip succeeds
  shouldFail = false;
  skipBtn.click();
  assert.equal(submitBtn.disabled, true);
  assert.equal(skipBtn.disabled, true);
  resolvePost();
  await flush();

  assert.equal(dom.approvalBanner.hidden, true);
  assert.equal(submitBtn.disabled, false);
  assert.equal(skipBtn.disabled, false);
});

test('approval-panel keeps git-push modal error handling and button disabling working', async () => {
  const { StubElement } = installRichDomStub();
  const dom = makeApprovalDom(StubElement);
  let resolvePost;

  const panel = initApprovalPanel({
    ...dom,
    postDecision: () => new Promise((resolve) => {
      resolvePost = () => resolve({ ok: false, status: 500, json: async () => ({ error: 'push check failed' }) });
    }),
    sendFollowUpInput: () => {},
  });

  panel.enqueue({
    requestId: 'req-git',
    approvalKind: 'git-push',
    input: { command: 'git push origin main' },
  });

  dom.gitPushAllowBtn.click();
  assert.equal(dom.gitPushAllowBtn.disabled, true);
  assert.equal(dom.gitPushBlockBtn.disabled, true);
  resolvePost();
  await flush();

  assert.equal(dom.gitPushAllowBtn.disabled, false);
  assert.equal(dom.gitPushBlockBtn.disabled, false);
  assert.equal(dom.gitPushModal.open, true);
  assert.equal(dom.gitPushErrorEl.hidden, false);
  assert.match(dom.gitPushErrorEl.textContent, /push check failed/);
});

// 6. stream-view.js: prependHistory cancels in-flight chunks on resetStreamView
test('stream-view prependHistory cancels in-flight rAF chunks when resetStreamView is called', async () => {
  const { StubElement } = installRichDomStub();
  const container = new StubElement('div');
  container.id = 'stream';
  resetStreamView(container);

  const rafQueue = [];
  const origRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (fn) => {
    rafQueue.push(fn);
    return rafQueue.length;
  };
  try {
    // > 150 messages forces chunked rendering across animation frames.
    const messages = Array.from({ length: 160 }, (_, idx) => ({
      type: 'user',
      message: { content: `msg ${idx}` },
    }));
    const pending = prependHistory(container, messages);
    assert.equal(rafQueue.length, 1, 'Expected chunk 2 scheduled via requestAnimationFrame');

    // Simulate switching sessions or cockpit:gap before chunk 2 runs.
    resetStreamView(container);
    rafQueue.shift()();

    const inserted = await pending;
    assert.equal(inserted, false);
    assert.equal(container.children.length, 0, 'Cancelled prependHistory must not prepend into reset container');
    assert.equal(rafQueue.length, 0, 'No further rAF chunks should be scheduled after cancellation');
  } finally {
    globalThis.requestAnimationFrame = origRaf;
  }
});

// 7. stream-view.js: keyboard accessibility on tool rows and collapsible tool-call groups
test('stream-view tool rows and collapsible groups are keyboard accessible via Enter and Space', () => {
  const { StubElement } = installRichDomStub();
  const container = new StubElement('div');
  container.id = 'stream';
  resetStreamView(container);

  const selected = [];
  renderMessage(container, {
    type: 'assistant',
    message: {
      content: [{ type: 'tool_use', id: 'tool_kb', name: 'Read', input: { file_path: 'src/a.js' } }],
    },
  }, {
    onSelectToolCall: (c, id) => selected.push({ c, id }),
  });

  const groupWrap = container.querySelector('.group.collapsible');
  const toolRow = container.querySelector('.tool-row');
  assert.ok(groupWrap && toolRow);
  assert.equal(groupWrap.getAttribute('role'), 'button');
  assert.equal(groupWrap.tabIndex, 0);
  assert.equal(groupWrap.getAttribute('aria-expanded'), 'true');
  assert.equal(toolRow.getAttribute('role'), 'button');
  assert.equal(toolRow.tabIndex, 0);

  let rowPrevented = false;
  let rowStopped = false;
  toolRow.dispatchEvent({
    type: 'keydown',
    key: 'Enter',
    target: toolRow,
    preventDefault() { rowPrevented = true; },
    stopPropagation() { rowStopped = true; },
  });
  assert.equal(rowPrevented, true);
  assert.equal(rowStopped, true);
  assert.equal(selected.length, 1);
  assert.equal(selected[0].id, 'tool_kb');
  assert.equal(groupWrap.getAttribute('aria-expanded'), 'true');

  let groupPrevented = false;
  groupWrap.dispatchEvent({
    type: 'keydown',
    key: 'Enter',
    target: groupWrap,
    preventDefault() { groupPrevented = true; },
  });
  assert.equal(groupPrevented, true);
  assert.equal(groupWrap.getAttribute('aria-expanded'), 'false');

  groupWrap.dispatchEvent({
    type: 'keydown',
    key: ' ',
    target: groupWrap,
    preventDefault() {},
  });
  assert.equal(groupWrap.getAttribute('aria-expanded'), 'true');
});

// Helper to extract a top-level function or block slice from app.js by start/end markers.
function sliceApp(startMarker, endMarker) {
  const start = appSource.indexOf(startMarker);
  assert.ok(start !== -1, `Expected marker: ${startMarker}`);
  const end = endMarker ? appSource.indexOf(endMarker, start) : appSource.length;
  assert.ok(end !== -1, `Expected end marker: ${endMarker}`);
  return appSource.slice(start, end);
}

// 8. app.js: sendWs & runCompact notice on closed socket + dynamic provider label
test('app.js sendWs and runCompact warn via showNotice when disconnected and use provider label', () => {
  const sendWsSnippet = sliceApp('function sendWs(payload)', 'const queuePanel =');
  const compactSnippet = sliceApp('function runCompact()', 'compactBtn.addEventListener');
  const notices = [];
  const sent = [];
  const prompts = [];
  const context = vm.createContext({
    JSON,
    WebSocket: { OPEN: 1 },
    ws: null,
    showNotice: (msg) => notices.push(msg),
    sessionProviderLabel: () => 'Codex',
    prompt: (q) => { prompts.push(q); return 'keep focus'; },
  });
  vm.runInContext(`${sendWsSnippet}\n${compactSnippet}`, context);

  assert.equal(context.sendWs({ type: 'away', value: true }), false);
  assert.equal(notices.at(-1), 'Not connected - reconnecting...');
  context.runCompact();
  assert.equal(notices.at(-1), 'Not connected - reconnecting...');
  assert.equal(prompts.length, 0);

  context.ws = { readyState: 1, send: (msg) => sent.push(JSON.parse(msg)) };
  context.runCompact();
  assert.match(prompts[0], /Codex/);
  assert.ok(!prompts[0].includes('Claude'));
  assert.deepEqual(sent, [{ type: 'input', text: '/compact keep focus' }]);
});

// 9. app.js: connect() clears reconnectTimer and encodes WS id/token
test('app.js connect() clears pending reconnectTimer and encodes WS params', () => {
  const connectSnippet = sliceApp('function connect(id, token, { reconnect = false } = {})', '// Full cwd was crowding');
  const clearedTimers = [];
  const wsUrls = [];
  const context = vm.createContext({
    clearTimeout: (t) => clearedTimers.push(t),
    setTimeout: () => 999,
    reconnectTimer: 42,
    historyLoadGen: 0,
    sessionTransitionGen: 0,
    ws: null,
    sessionId: null,
    sessionToken: null,
    intentionalClose: true,
    terminalPanel: { setSession() {} },
    sessionRenameModal: { close() {} },
    sessionSshMarked: false,
    localStorage: { getItem: () => null },
    tabChrome: { setSshMarked() {} },
    saveActiveSession() {},
    approvalPanel: { reset() {} },
    lastSeq: 0,
    streamEl: { innerHTML: '' },
    resetStreamView() {},
    loadHistoryBar: { hidden: false },
    loadHistoryBtn: { disabled: false, textContent: '' },
    availableCommands: [],
    availableAgents: [],
    selectedAgentName: null,
    agentsBtn: { hidden: false, classList: { remove() {} } },
    taskPanelToggleBtn: { hidden: false },
    agentsList: { hidden: false, innerHTML: '' },
    cachedModels: null,
    currentCapabilities: {},
    settingsEffortModelsPending: false,
    hasFileCheckpointing: false,
    canForkConversation: false,
    rewindIncludesSelectedTurn: false,
    turnIndexUnreliable: false,
    previousState: null,
    agentLiveness: { reset() {} },
    statsPanel: { reset() {} },
    settings: { isTurnChartEnabled: () => false, isDetailPaneEnabled: () => false },
    turnChart: { setEnabled() {}, reset() {} },
    detailPane: { setEnabled() {}, reset() {}, syncOffset() {} },
    queuePanel: { reset() {} },
    pluginsLoadedForSession: true,
    refreshCommandsAndAgents() {},
    sessionListPane: { refreshCount() {} },
    document: { body: { dataset: {} } },
    location: { protocol: 'http:', host: 'localhost:3000' },
    getOperatorToken: () => 'op+tok',
    encodeURIComponent,
    WebSocket: class FakeWs {
      constructor(url) { wsUrls.push(url); }
      close() {}
    },
  });
  vm.runInContext(connectSnippet, context);
  context.connect('id/1', 'tok&2');
  assert.deepEqual(clearedTimers, [42]);
  assert.equal(context.reconnectTimer, null);
  assert.equal(wsUrls[0], 'ws://localhost:3000/ws?id=id%2F1&token=tok%262&since=0&op=op%2Btok');
});

// 10. app.js: loadEarlierHistory aborts stale results across cockpit:gap / session switch
test('app.js loadEarlierHistory ignores results when historyLoadGen changes mid-flight', async () => {
  const loadSnippet = sliceApp('async function loadEarlierHistory()', 'function rewindButtonLabel()');
  let resolveFetch;
  let prepended = 0;
  const loadHistoryBar = { hidden: false };
  const loadHistoryBtn = { disabled: false, textContent: 'Load earlier history' };
  const context = vm.createContext({
    historyLoadGen: 0,
    sessionId: 'sess-1',
    loadHistoryBar,
    loadHistoryBtn,
    streamEl: {},
    canForkConversation: false,
    onRewindClick: null,
    hasFileCheckpointing: true,
    turnIndexUnreliable: false,
    rewindButtonLabel: () => null,
    selectLiveToolCall: () => {},
    openAgentTab: () => {},
    sessionFetch: () => new Promise((resolve) => { resolveFetch = resolve; }),
    prependHistory: async () => { prepended += 1; return true; },
  });
  vm.runInContext(loadSnippet, context);

  const p = context.loadEarlierHistory();
  assert.equal(loadHistoryBtn.disabled, true);
  // Simulate cockpit:gap / resetSession / connect bumping historyLoadGen
  context.historyLoadGen += 1;
  resolveFetch({ messages: [{ type: 'user' }] });
  await p;
  assert.equal(prepended, 0);
  assert.equal(loadHistoryBar.hidden, false);
});

// 11. app.js: startSession, closeSession, setMode, onRewindClick, loadResumable, refreshCommandsAndAgents, rejoinActiveSession
test('app.js async guards prevent double-submit, silent errors, and stale session overwrites', async () => {
  // startSession guard
  const startSnippet = sliceApp('async function startSession(', '// Async, best-effort');
  let resolveStart;
  let startFetches = 0;
  const startCtx = vm.createContext({
    startingSession: false,
    sessionTransitionGen: 0,
    selectedSubscription: () => undefined,
    loadSettings: () => ({ hideBuiltinPeerTools: false }),
    encodeURIComponent,
    JSON,
    alert() {},
    rememberRecentFolder() {},
    connect() {},
    checkForToolUpdate() {},
    fetch: () => {
      startFetches += 1;
      return new Promise((resolve) => { resolveStart = resolve; });
    },
  });
  vm.runInContext(startSnippet, startCtx);
  const s1 = startCtx.startSession({ cwd: '/tmp', provider: 'claude' });
  const s2 = startCtx.startSession({ cwd: '/tmp', provider: 'claude' });
  assert.equal(startFetches, 1, 'Double-submit must not issue a second POST /api/sessions');
  resolveStart({ ok: false, statusText: 'bad', json: async () => ({ error: 'nope' }) });
  await Promise.all([s1, s2]);
  assert.equal(startCtx.startingSession, false);

  // closeSession error recovery
  const closeSnippet = sliceApp('async function closeSession()', '// Same idea as closeSession');
  const closeAlerts = [];
  const reconnectCalls = [];
  const closeCtx = vm.createContext({
    sessionId: 'sess-1',
    sessionToken: 'tok-1',
    intentionalClose: false,
    ws: { readyState: 3 },
    WebSocket: { CLOSED: 3 },
    encodeURIComponent,
    authHeaders: () => ({}),
    connect: (id, tok, opts) => reconnectCalls.push({ id, tok, opts }),
    alert: (m) => closeAlerts.push(m),
    sessionListPane: { refreshCount() {} },
    returnToLauncher() { throw new Error('should not returnToLauncher on network failure'); },
    fetch: async () => { throw new Error('offline'); },
  });
  vm.runInContext(closeSnippet, closeCtx);
  await closeCtx.closeSession();
  assert.equal(closeCtx.intentionalClose, false);
  assert.equal(reconnectCalls.length, 1);
  assert.match(closeAlerts[0], /offline/);

  // setMode catch reverts modeBtn and shows notice
  const modeSnippet = sliceApp('async function setMode(next)', 'loadHistoryBtn.addEventListener');
  const modeNotices = [];
  const modeBtn = { value: 'plan', style: {} };
  const modeCtx = vm.createContext({
    modeChangeInFlight: false,
    currentMode: 'default',
    sessionId: 'sess-1',
    modeBtn,
    applyModeColor() {},
    authHeaders: () => ({}),
    encodeURIComponent,
    JSON,
    showNotice: (m) => modeNotices.push(m),
    alert() {},
    fetch: async () => { throw new Error('network error'); },
  });
  vm.runInContext(modeSnippet, modeCtx);
  await modeCtx.setMode('plan');
  assert.equal(modeBtn.value, 'default');
  assert.equal(modeCtx.modeChangeInFlight, false);
  assert.match(modeNotices[0], /network error/);

  // onRewindClick session-switch & error guard
  const rewindSnippet = sliceApp('async function onRewindClick(turnIndex)', 'function targetValue(providerId, accountId)');
  let rewindConnects = 0;
  let resolveRewind;
  const rewindCtx = vm.createContext({
    sessionId: 'sess-1',
    hasFileCheckpointing: false,
    rewindIncludesSelectedTurn: false,
    sessionProviderLabel: () => 'Claude',
    confirm: () => true,
    encodeURIComponent,
    authHeaders: () => ({}),
    JSON,
    alert() {},
    connect: () => { rewindConnects += 1; },
    fetch: () => new Promise((resolve) => { resolveRewind = resolve; }),
  });
  vm.runInContext(rewindSnippet, rewindCtx);
  const rp = rewindCtx.onRewindClick(2);
  rewindCtx.sessionId = 'sess-2'; // user switched sessions while fetch was pending
  resolveRewind({ ok: true, json: async () => ({ newSession: { id: 'fork-1', token: 't' } }) });
  await rp;
  assert.equal(rewindConnects, 0);

  // refreshCommandsAndAgents checks r.ok
  const refreshSnippet = sliceApp('function refreshCommandsAndAgents()', 'async function setPluginEnabledApi');
  const cmdCtx = vm.createContext({
    sessionId: 'sess-1',
    commandsAndAgentsGen: 0,
    availableCommands: ['keep'],
    availableAgents: [{ name: 'keep-agent' }],
    agentsBtn: { hidden: false },
    agentsList: { children: [] },
    selectedAgentName: null,
    encodeURIComponent,
    authHeaders: () => ({}),
    fetch: async () => ({ ok: false, status: 500, json: async () => ({ error: 'boom' }) }),
  });
  vm.runInContext(refreshSnippet, cmdCtx);
  cmdCtx.refreshCommandsAndAgents();
  await flush();
  assert.deepEqual(cmdCtx.availableCommands, ['keep']);
  assert.deepEqual(cmdCtx.availableAgents, [{ name: 'keep-agent' }]);

  // rejoinActiveSession aborts if startSession ran before /api/sessions/:id resolved
  const rejoinSnippet = sliceApp('async function rejoinActiveSession()', 'adoptAttachedSession().then');
  let resolveRejoin;
  let rejoinConnected = 0;
  let clearedActive = 0;
  const rejoinCtx = vm.createContext({
    sessionTransitionGen: 0,
    sessionId: null,
    encodeURIComponent,
    loadActiveSession: () => ({ id: 'old-1', token: 'old-tok' }),
    clearActiveSession: () => { clearedActive += 1; },
    connect: () => { rejoinConnected += 1; },
    fetch: () => new Promise((resolve) => { resolveRejoin = resolve; }),
  });
  vm.runInContext(rejoinSnippet, rejoinCtx);
  const rj = rejoinCtx.rejoinActiveSession();
  rejoinCtx.sessionTransitionGen += 1; // simulate startSession running
  resolveRejoin({ ok: true });
  await rj;
  assert.equal(rejoinConnected, 0);
  assert.equal(clearedActive, 0);
});

// 12. app.js: returnToLauncher resets detailPane, turnChart, sessionLabelEl, and hides session-only settings groups
test('app.js returnToLauncher clears stale session UI and re-hides session settings controls', () => {
  const rtlSnippet = sliceApp('function returnToLauncher()', '// Best guess at the terminal');
  const thinkingGroup = { hidden: false };
  const effortGroup = { hidden: false };
  const mcpTab = { hidden: false };
  const pluginsTab = { hidden: false };
  const mcpNote = { hidden: false };
  const pluginNote = { hidden: false };
  const chainSettingsRows = { hidden: false };
  const sessionLabelEl = { textContent: 'My Session', title: '/tmp/proj' };
  let detailResets = 0;
  let chartResets = 0;
  const ctx = vm.createContext({
    intentionalClose: false,
    historyLoadGen: 0,
    sessionTransitionGen: 0,
    reconnectTimer: null,
    ws: null,
    sessionId: 'sess-1',
    sessionToken: 'tok-1',
    lastSeq: 5,
    streamEl: { id: 'stream' },
    terminalPanel: { setSession() {} },
    setWatchOnly() {},
    setLiveWorker() {},
    clearActiveSession() {},
    sessionRenameModal: { close() {} },
    sessionSshMarked: true,
    tabChrome: { setSshMarked() {}, rename() {}, setAutoName() {}, setState() {}, setNeedsAttention() {} },
    setState() {},
    statsPanel: { reset() {} },
    document: {
      body: { dataset: {} },
      getElementById: (id) => ({
        thinkingControlsGroup: thinkingGroup,
        effortControlsGroup: effortGroup,
        mcpProviderNote: mcpNote,
        pluginProviderNote: pluginNote,
        chainSettingsRows,
        settingsModal: { open: false },
      })[id] || null,
      querySelectorAll: () => [mcpTab, pluginsTab],
    },
    autoContinueLabel: { hidden: false },
    rateLimitBanner: { hidden: false },
    loadHistoryBar: { hidden: false },
    loadHistoryBtn: { disabled: true, textContent: 'Loading...' },
    turnChart: { setEnabled() {}, reset: () => { chartResets += 1; } },
    detailPane: { setEnabled() {}, reset: () => { detailResets += 1; } },
    queuePanel: { reset() {} },
    agentsList: { hidden: false, innerHTML: 'x' },
    agentsBtn: { classList: { remove() {} }, setAttribute() {} },
    selectedAgentName: 'a',
    applyAgentArmedIndicator() {},
    compactBtn: { classList: { remove() {} } },
    currentCapabilities: { effort: true },
    currentCwd: '/tmp',
    currentProviderSessionId: 'p1',
    currentSessionName: 'name',
    exportBtn: { disabled: false },
    sessionLabelEl,
    sessionLabelErrorEl: { hidden: false },
    modelBadge: { hidden: false },
    stopBtn: { hidden: false },
    disarmStop() {},
    pendingTurnsBadge: { hidden: false },
    disarmForceIdle() {},
    loadResumable() {},
    refreshTargetLimits() {},
  });
  vm.runInContext(rtlSnippet, ctx);
  ctx.returnToLauncher();

  assert.equal(detailResets, 1);
  assert.equal(chartResets, 1);
  assert.equal(sessionLabelEl.textContent, '');
  assert.equal(sessionLabelEl.title, '');
  assert.equal(thinkingGroup.hidden, true);
  assert.equal(effortGroup.hidden, true);
  assert.equal(mcpTab.hidden, true);
  assert.equal(pluginsTab.hidden, true);
  assert.equal(mcpNote.hidden, true);
  assert.equal(pluginNote.hidden, true);
  assert.equal(chainSettingsRows.hidden, true);
});

// 13. app.js: exportBtn uses fetch + Blob download without ?op= in URL
test('app.js exportBtn fetches markdown URL with encoded session id and triggers Blob download without ?op=', async () => {
  const exportSnippet = sliceApp("exportBtn.addEventListener('click'", '// Cancel the in-flight turn');
  const { StubElement } = installRichDomStub();
  const exportBtn = new StubElement('button');
  const body = new StubElement('body');
  const origDoc = globalThis.document;
  globalThis.document.body = body;
  const fetchedUrls = [];
  const createdAnchors = [];
  const origCreateEl = globalThis.document.createElement;
  globalThis.document.createElement = (tag) => {
    const el = origCreateEl(tag);
    if (tag === 'a') createdAnchors.push(el);
    return el;
  };
  try {
    const ctx = vm.createContext({
      exportBtn,
      sessionId: 'sess-1',
      currentProviderSessionId: 'prov/1',
      currentCwd: '/tmp/proj',
      currentProvider: 'claude',
      currentSubscription: null,
      URLSearchParams,
      encodeURIComponent,
      document: globalThis.document,
      URL: { createObjectURL: () => 'blob:mock-url', revokeObjectURL() {} },
      setTimeout: () => 0,
      showNotice() {},
      fetch: async (url) => {
        fetchedUrls.push(url);
        return {
          ok: true,
          headers: new Headers({ 'content-disposition': 'attachment; filename="session-prov1.md"' }),
          blob: async () => new Blob(['# transcript'], { type: 'text/markdown' }),
        };
      },
    });
    vm.runInContext(exportSnippet, ctx);
    let clicked = false;
    exportBtn.click();
    await flush();
    assert.equal(fetchedUrls.length, 1);
    assert.ok(fetchedUrls[0].startsWith('/api/history/prov%2F1/markdown?'));
    assert.ok(!fetchedUrls[0].includes('op='), 'Export URL must not contain ?op= operator token');
    assert.equal(createdAnchors.length, 1);
    assert.equal(createdAnchors[0].href, 'blob:mock-url');
    assert.equal(createdAnchors[0].download, 'session-prov1.md');
    void clicked;
  } finally {
    globalThis.document = origDoc;
  }
});

// 14. app.js: applyModelBadge and MCP/Plugin notes are capability-driven
test('app.js applyModelBadge and MCP/Plugin notes are driven by capabilities rather than provider id', () => {
  const badgeSnippet = sliceApp('function applyModelBadge(session)', 'function formatThinkingTokens');
  const modelBadge = { hidden: true, textContent: '' };
  const badgeCtx = vm.createContext({
    currentModel: 'gpt-5',
    currentProvider: 'codex',
    currentCapabilities: {},
    modelBadge,
    effortLabel: (_p, v) => v,
    offBlockedReason: () => null,
    formatThinkingTokens: (n) => `${n}`,
  });
  vm.runInContext(badgeSnippet, badgeCtx);

  badgeCtx.applyModelBadge({ capabilities: { effort: true, thinkingBudget: false }, effort: 'high' });
  assert.equal(modelBadge.hidden, false);
  assert.equal(modelBadge.textContent, 'gpt-5 · high effort');

  badgeCtx.applyModelBadge({ capabilities: { effort: true, thinkingBudget: false }, effort: '' });
  assert.equal(modelBadge.textContent, 'gpt-5 · default effort');

  badgeCtx.applyModelBadge({ capabilities: { effort: true, thinkingBudget: true }, effort: 'medium', maxThinkingTokens: 0 });
  assert.equal(modelBadge.textContent, 'gpt-5 · medium effort · thinking off');

  // Verify applySession sets mcpProviderNote / pluginProviderNote via mcpToggle && pluginToggleViaHandle
  const applySnippet = sliceApp('function applySession(session)', '// Drives the state icon');
  const mcpNote = { hidden: true };
  const pluginNote = { hidden: true };
  const applyCtx = vm.createContext({
    promptHistory: { setCwd() {} },
    providerCatalog: { add() {}, validate: (p) => p, label: (p) => p },
    currentProvider: 'codex',
    currentCapabilities: {},
    terminalPanel: { setSession() {} },
    sessionId: 's1',
    sessionToken: 't1',
    currentCwd: '/tmp',
    currentProviderSessionId: 'p1',
    currentSubscription: null,
    exportBtn: { disabled: false },
    currentSessionName: null,
    compose: { setDefaultPlaceholder() {}, setEnabled() {} },
    composePlaceholder: () => '',
    copyLastBtn: { title: '' },
    sessionAddressName: () => 'Codex',
    sessionProviderLabel: () => 'Codex',
    sessionLabelEl: { textContent: '', title: '' },
    shortenCwd: (c) => c,
    tabChrome: { isUserNamed: () => false, setAutoName() {} },
    setState() {},
    lastPendingTurnsCount: 0,
    forceIdleArmed: false,
    pendingTurnsBadge: { textContent: '', hidden: true },
    settings: { isPendingTurnsBadgeEnabled: () => false },
    currentMode: 'default',
    currentModel: 'gpt-5',
    hasFileCheckpointing: false,
    canForkConversation: true,
    rewindIncludesSelectedTurn: false,
    alwaysAllowScope: { querySelector: () => null, value: '' },
    autoContinueLabel: { hidden: true },
    document: {
      getElementById: (id) => ({ mcpProviderNote: mcpNote, pluginProviderNote: pluginNote })[id] || null,
      querySelectorAll: () => [],
    },
    effortBtn: null,
    turnIndexUnreliable: false,
    modeBtn: { value: '' },
    applyModeColor() {},
    thinkingBudgetBtn: { value: '' },
    thinkingDisplayBtn: { value: '' },
    lastThinkingState: null,
    applyThinkingRules() {},
    applyModelBadge() {},
    loadHistoryBar: { hidden: true },
    autoContinueBtn: { checked: false },
    chainUi: { render() {} },
    rateLimitBanner: { textContent: '', hidden: true },
    sessionListPane: { refreshCount() {} },
  });
  vm.runInContext(applySnippet, applyCtx);

  applyCtx.applySession({
    cwd: '/tmp',
    provider: 'codex',
    state: 'idle',
    mode: 'default',
    model: 'gpt-5',
    capabilities: { mcpToggle: true, pluginToggleViaHandle: true },
  });
  assert.equal(mcpNote.hidden, false);
  assert.equal(pluginNote.hidden, false);

  applyCtx.applySession({
    cwd: '/tmp',
    provider: 'claude',
    state: 'idle',
    mode: 'default',
    model: 'opus',
    capabilities: { mcpToggle: true, pluginToggleViaHandle: false },
  });
  assert.equal(mcpNote.hidden, true);
  assert.equal(pluginNote.hidden, true);
});

// 15. app.js: startModelCatalog / startModelCatalogProvider declared before fillSettingsEffortSelect runs (no TDZ)
test('app.js declares startModelCatalog and startModelCatalogProvider before fillSettingsEffortSelect executes', async () => {
  const catalogDecl = 'let startModelCatalog = [];';
  const providerDecl = 'let startModelCatalogProvider = null;';
  const catalogDeclIdx = appSource.indexOf(catalogDecl);
  const providerDeclIdx = appSource.indexOf(providerDecl);
  const dynamicFnIdx = appSource.indexOf('function dynamicModelCatalog(');
  const effortDefIdx = appSource.indexOf('function fillSettingsEffortSelect(');
  const effortInitIdx = appSource.indexOf('fillSettingsEffortSelect(', effortDefIdx + 'function fillSettingsEffortSelect('.length);

  assert.ok(catalogDeclIdx !== -1, 'Expected startModelCatalog declaration');
  assert.ok(providerDeclIdx !== -1, 'Expected startModelCatalogProvider declaration');
  assert.ok(dynamicFnIdx !== -1 && effortDefIdx !== -1 && effortInitIdx !== -1);
  assert.ok(catalogDeclIdx < dynamicFnIdx, 'startModelCatalog must be declared before dynamicModelCatalog');
  assert.ok(providerDeclIdx < dynamicFnIdx, 'startModelCatalogProvider must be declared before dynamicModelCatalog');
  assert.ok(catalogDeclIdx < effortInitIdx, 'startModelCatalog must be declared before fillSettingsEffortSelect top-level call');
  assert.ok(providerDeclIdx < effortInitIdx, 'startModelCatalogProvider must be declared before fillSettingsEffortSelect top-level call');
  assert.equal(appSource.indexOf('let startModelCatalog =', catalogDeclIdx + catalogDecl.length), -1);
  assert.equal(appSource.indexOf('let startModelCatalogProvider =', providerDeclIdx + providerDecl.length), -1);

  const { supportedEffortsForModel } = await import('../public/provider-catalog.js');
  const stateDecls = sliceApp('let cachedModels = null;', '// Whether the plugin panel');
  const effortBlock = sliceApp('function dynamicModelCatalog(provider)', 'effortBtn.addEventListener');
  const options = [];
  const effortBtn = {
    title: '',
    disabled: false,
    set innerHTML(_v) { options.length = 0; },
    append(opt) { options.push(opt); },
  };
  const ctx = vm.createContext({
    currentProvider: 'codex',
    currentModel: 'gpt-5',
    providerCatalog: { get: () => ({ capabilities: { thinkingBudget: false } }), label: (id) => id },
    launchConfig: () => ({ dynamicModels: true, efforts: ['low', 'high'] }),
    supportedEffortsForModel,
    effortBtn,
    document: { createElement: () => ({ value: '', textContent: '' }) },
  });
  assert.doesNotThrow(() => {
    vm.runInContext(`${stateDecls}\n${effortBlock}`, ctx);
  });
  assert.deepEqual(options.map((o) => o.value), ['', 'low', 'high']);
});

// 16. app.js: Escape ignores / closes non-dialog overlays before interrupting running turn
test('app.js Escape dismisses non-dialog overlays instead of interrupting running turn', () => {
  const start = appSource.indexOf("document.addEventListener('keydown', (event) => {");
  const end = appSource.indexOf('});', start);
  assert.ok(start !== -1 && end !== -1);
  const snippet = appSource.slice(start, end + 3);

  const listeners = {};
  let pickerOpen = false;
  let sessionPaneOpen = false;
  let sessionPaneClosed = 0;
  let interrupted = 0;
  const { StubElement } = installRichDomStub();
  const agentsList = new StubElement('ul');
  agentsList.hidden = true;
  const agentsBtn = new StubElement('button');
  agentsBtn.classList.add('open');
  agentsBtn.setAttribute('aria-expanded', 'true');
  const chainMenu = new StubElement('span');
  chainMenu.hidden = true;

  const context = vm.createContext({
    sessionId: 'sess-1',
    document: {
      body: { classList: { contains: () => false } },
      addEventListener: (type, fn) => { listeners[type] = fn; },
      querySelector: () => null,
      getElementById: (id) => (id === 'chainMenu' ? chainMenu : null),
    },
    isSupervisedWorker: () => false,
    cycleMode: () => {},
    isSuggestionPickerOpen: () => pickerOpen,
    sessionListPane: {
      isOpen: () => sessionPaneOpen,
      closePane: () => { sessionPaneOpen = false; sessionPaneClosed += 1; },
    },
    agentsList,
    agentsBtn,
    stopBtn: { hidden: false },
    interruptTurn: () => { interrupted += 1; },
  });
  vm.runInContext(snippet, context);
  const onKeydown = listeners.keydown;
  const body = new StubElement('body');
  const makeEsc = () => {
    let prevented = false;
    return {
      key: 'Escape',
      target: body,
      preventDefault() { prevented = true; },
      get prevented() { return prevented; },
    };
  };

  // Suggestion picker open -> does not interrupt
  pickerOpen = true;
  onKeydown(makeEsc());
  assert.equal(interrupted, 0);
  pickerOpen = false;

  // sessionListPane open -> closes pane, does not interrupt
  sessionPaneOpen = true;
  const paneEv = makeEsc();
  onKeydown(paneEv);
  assert.equal(sessionPaneClosed, 1);
  assert.equal(sessionPaneOpen, false);
  assert.equal(paneEv.prevented, true);
  assert.equal(interrupted, 0);

  // agentsList open -> closes agentsList and updates aria-expanded, does not interrupt
  agentsList.hidden = false;
  const agentsEv = makeEsc();
  onKeydown(agentsEv);
  assert.equal(agentsList.hidden, true);
  assert.equal(agentsBtn.classList.contains('open'), false);
  assert.equal(agentsBtn.getAttribute('aria-expanded'), 'false');
  assert.equal(agentsEv.prevented, true);
  assert.equal(interrupted, 0);

  // chainMenu open -> hides chainMenu, does not interrupt
  chainMenu.hidden = false;
  const chainEv = makeEsc();
  onKeydown(chainEv);
  assert.equal(chainMenu.hidden, true);
  assert.equal(chainEv.prevented, true);
  assert.equal(interrupted, 0);

  // No overlay or dialog open -> interrupts running turn
  const turnEv = makeEsc();
  onKeydown(turnEv);
  assert.equal(turnEv.prevented, true);
  assert.equal(interrupted, 1);
});

// 17. app.js: CSS.escape() on persisted turnChartMetric and renderStateIcon aria-label
test('app.js escapes persisted turnChartMetric with CSS.escape and updates stateLabel aria-label', () => {
  const start = appSource.indexOf('const persistedTurnChartMetric = persistedTurnChartPrefs.turnChartMetric;');
  const end = appSource.indexOf('turnChartMetricSelect.addEventListener', start);
  assert.ok(start !== -1 && end !== -1);
  const metricSnippet = appSource.slice(start, end);

  const selectorsSeen = [];
  const dispatched = [];
  const turnChartMetricSelect = {
    value: '',
    querySelector: (sel) => { selectorsSeen.push(sel); return null; },
    dispatchEvent: (ev) => dispatched.push(ev),
  };
  const ctx = vm.createContext({
    persistedTurnChartPrefs: { turnChartMetric: 'bad"metric]name' },
    turnChartMetricSelect,
    CSS: { escape: (v) => `ESC(${v})` },
    Event: class { constructor(t) { this.type = t; } },
  });
  vm.runInContext(metricSnippet, ctx);
  assert.equal(selectorsSeen[0], 'option[value="ESC(bad"metric]name)"]');
  assert.equal(dispatched.length, 0);

  // Also check renderStateIcon updates aria-label alongside title
  const renderStart = appSource.indexOf('function renderStateIcon() {');
  const renderEnd = appSource.indexOf('function startSpinner()', renderStart);
  assert.ok(renderStart !== -1 && renderEnd !== -1);
  const renderSnippet = appSource.slice(renderStart, renderEnd);
  const { StubElement } = installRichDomStub();
  const stateLabelEl = new StubElement('span');
  let started = 0;
  const stateCtx = vm.createContext({
    currentState: 'idle',
    agentLiveCount: 1,
    stateLabelEl,
    startSpinner: () => { started += 1; },
    stopSpinner: () => {},
  });
  vm.runInContext(`${renderSnippet}\nrenderStateIcon();`, stateCtx);
  assert.equal(stateLabelEl.title, 'idle (subagent still running)');
  assert.equal(stateLabelEl.getAttribute('aria-label'), 'Session status: idle (subagent still running)');
  assert.equal(started, 1);
});

// 18. index.html: WAI-ARIA tablists, separators, and spinner attributes
test('index.html includes WAI-ARIA attributes for tablists, resize separators, and status spinner', () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');

  // Every role="tablist" has an aria-label
  const tablists = [...html.matchAll(/<div[^>]*role="tablist"[^>]*>/g)].map((m) => m[0]);
  assert.equal(tablists.length, 4);
  for (const tl of tablists) assert.match(tl, /aria-label="/);

  // Every role="tab" has aria-controls pointing to an existing element id
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  const tabs = [...html.matchAll(/<button[^>]*role="tab"[^>]*>/g)].map((m) => m[0]);
  assert.ok(tabs.length >= 18);
  for (const tab of tabs) {
    const ctrl = /aria-controls="([^"]+)"/.exec(tab);
    assert.ok(ctrl, `Missing aria-controls on tab: ${tab}`);
    assert.ok(ids.has(ctrl[1]), `aria-controls target #${ctrl[1]} missing in index.html`);
  }

  // Every settings tabpanel has aria-labelledby pointing to a settings tab id
  const settingsPanels = [...html.matchAll(/<div[^>]*data-settings-tab-panel="[^"]+"[^>]*>/g)].map((m) => m[0]);
  assert.equal(settingsPanels.length, 7);
  for (const panel of settingsPanels) {
    assert.match(panel, /role="tabpanel"/);
    const lbl = /aria-labelledby="([^"]+)"/.exec(panel);
    assert.ok(lbl, `Missing aria-labelledby on panel: ${panel}`);
    assert.ok(ids.has(lbl[1]), `aria-labelledby target #${lbl[1]} missing in index.html`);
  }

  // All 4 resize handles have role="separator", aria-orientation, and aria-label
  for (const [id, orient] of [
    ['detailPaneResizeHandle', 'vertical'],
    ['sessionListResizeHandle', 'vertical'],
    ['autopilotResizeHandle', 'vertical'],
    ['composeResizeHandle', 'horizontal'],
  ]) {
    const re = new RegExp(`<div[^>]*id="${id}"[^>]*>`);
    const tag = re.exec(html)?.[0];
    assert.ok(tag, `Missing #${id}`);
    assert.match(tag, /role="separator"/);
    assert.match(tag, new RegExp(`aria-orientation="${orient}"`));
    assert.match(tag, /aria-label="/);
  }

  // Spinner wrapper is a polite status region and the spinning glyphs are aria-hidden
  assert.match(html, /<span id="stateLabel"[^>]*role="status"[^>]*aria-live="polite"[^>]*aria-label="Session status"[^>]*><span id="stateIcon" aria-hidden="true"><\/span><\/span>/);
});

// 19. stream-view.js: prependHistory merges delegateView WeakMaps in all directions
test('stream-view prependHistory merges delegateView WeakMaps and passes real container on trace click', async () => {
  const { StubElement } = installRichDomStub();
  const container = new StubElement('div');
  container.id = 'stream';
  resetStreamView(container);

  const traceClicks = [];
  const onShowDelegatedTrace = (c, queueId, label, text) => {
    traceClicks.push({ container: c, queueId, label, text });
  };
  const replyMsg = (queueId, body) => ({
    type: 'user',
    queueId,
    message: {
      content: `[Prompt Cockpit] Relayed reply from "Worker"\n\nmeta\n---\n${body}`,
    },
  });
  const traceMsg = (queueId, text) => ({
    type: 'cockpit:delegate-full-trace',
    queueId,
    label: 'Worker',
    text,
  });

  // Case A: early trace already arrived in container; matching reply arrives in prependHistory
  renderMessage(container, traceMsg('q-early-in-container', 'Full trace A'), { onShowDelegatedTrace });
  // Case B: reply already in container; matching early trace arrives in prependHistory
  renderMessage(container, replyMsg('q-bubble-in-container', 'Short B'), { onShowDelegatedTrace });

  const inserted = await prependHistory(container, [
    replyMsg('q-early-in-container', 'Short A'),
    traceMsg('q-bubble-in-container', 'Full trace B'),
    replyMsg('q-both-in-fragment', 'Short C'),
    traceMsg('q-both-in-fragment', 'Full trace C'),
  ], { onShowDelegatedTrace });

  assert.equal(inserted, true);
  const buttons = container.querySelectorAll('.trace-toggle-btn');
  assert.equal(buttons.length, 3, 'All three delegated replies should receive an Expand answer button');

  for (const btn of buttons) btn.click();
  assert.equal(traceClicks.length, 3);
  for (const click of traceClicks) {
    assert.equal(click.container, container, 'Click handler must pass real container, not DocumentFragment');
  }
  assert.deepEqual(
    traceClicks.map((c) => [c.queueId, c.text]).sort((a, b) => a[0].localeCompare(b[0])),
    [
      ['q-both-in-fragment', 'Full trace C'],
      ['q-bubble-in-container', 'Full trace B'],
      ['q-early-in-container', 'Full trace A'],
    ],
  );
});

// 20. stream-view.js & changes-model.js: Write line counts match between summarizeFileChange and segmentsToLines
test('summarizeFileChange and segmentsToLines agree on Write line counts', () => {
  for (const [content, expectedAdded] of [
    ['one\ntwo\n', 2],
    ['one\ntwo', 2],
    ['\n', 1],
    ['', 0],
  ]) {
    const [summary] = summarizeFileChange('Write', { file_path: 'a.js', content });
    const foldedCount = countLines(segmentsToLines([{ old: null, new: content }]));
    assert.equal(summary.added, expectedAdded);
    assert.equal(summary.removed, 0);
    assert.equal(summary.added, foldedCount.added);
  }
});
