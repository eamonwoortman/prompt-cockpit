// Docked detail pane for the Trajectory-style tool-call rows. Shows
// Summary/Payload/Result/Timing for the selected tool call, defaulting to
// "follow the most recent call live" until a historical row is pinned.
// Also hosts two independent tabs unrelated to tool-call selection (Tasks,
// Agent), folded in here so there's one right-hand pane, not three.
import { renderBody, formatUsageInline, renderMessage, resetStreamView, summarizeFileChange } from '/stream-view.js';
import { langForToolResult } from '/lang-from.js';
import { getToolCallRecord, getMostRecentToolCallRecord, getToolCallRecords } from '/tool-call-store.js';
import { initResizablePanel } from '/resizable-panel.js';
import { buildCompanionBlock } from '/superagent-live-turn.js';
import { foldFileEdits, segmentsToLines, countLines, parseUnifiedDiff, formatDiffSelection } from '/changes-model.js';

// No Schema tab: there's no client-side tool schema registry to source
// it from, so there's nothing to render or wire.

// Matches index.html's .detail-pane min-width - kept as one number here
// rather than read back from computed style, same reasoning as compose.js's
// own MIN_HEIGHT_PX (the two only ever need to agree, not derive from
// each other).
const MIN_WIDTH_PX = 280;

// pending/in_progress first, completed last - otherwise a long-running
// session's list reads bottom-heavy with finished work pushing what's
// actually still active off the visible area. (Moved here from the old
// standalone task-panel.js when the task list became a detail-pane tab.)
const TASK_STATUS_ORDER = { in_progress: 0, pending: 1, completed: 2 };
// A shape change (hollow circle -> solid -> check) reads clearly even
// without the blink; the blink (style-panels.css's task-status-in_progress)
// is on top of this, not instead of it - the previous version relied on the
// blink alone (same colored dot for every status, just pulsing when
// running), which turned out not to be noticeable enough in practice.
const TASK_STATUS_GLYPH = { pending: '○', in_progress: '●', completed: '✓' };

// How often the Agent tab polls the subagent's own transcript file while
// it's the active tab - same interval agent-view.js used before this became
// an inline tab instead of a separate window.open'd page.
const AGENT_POLL_MS = 2000;
// Stop polling once the file has stopped growing for this many consecutive
// polls - a subagent's transcript never announces "I'm done" the way a live
// session's own result message does, so "no new lines for a while" is the
// best honest signal available without cross-referencing the parent
// session's own tool_result. Clicking the status line resumes it.
const AGENT_STALL_POLLS_BEFORE_STOP = 4;

export function initDetailPane({ panel, headerLabel, followLiveBtn, tabButtons, body, resizeHandle, initialWidth, onWidthChange, tasksToggleBtn, offsetTarget = null, getSubscription = () => null, loadDiff = null, onAddDiffToPrompt = null }) {
  let enabled = true;
  let currentContainer = null;
  let pinnedId = null; // set by an explicit row click; cleared by followLive() or reset()
  let currentRecord = null;
  let activeTab = 'summary'; // 'summary' | 'payload' | 'result' | 'timing' | 'changes' | 'tasks' | 'agent' | 'companion'
  let tasks = [];
  // Changes tab: 'session' folds this session's own tool calls; the rest read
  // `git diff` (unstaged / staged / against HEAD) through loadDiff(mode).
  let changesSource = 'session';
  const collapsedChangeDirs = new Set(); // folder keys the user collapsed in the Changes tree
  let changesFile = null; // path of the file drilled into, or null for the table
  let gitDiff = null; // { mode, files, error } once loaded, null while loading
  let gitDiffGen = 0; // bumped per fetch so a slow stale response can't paint over a newer one
  const tasksTabButton = tabButtons.find((b) => b.dataset.tab === 'tasks') || null;
  const changesTabButton = tabButtons.find((b) => b.dataset.tab === 'changes') || null;
  const agentTabButton = tabButtons.find((b) => b.dataset.tab === 'agent') || null;
  const companionTabButton = tabButtons.find((b) => b.dataset.tab === 'companion') || null;

  // The Companion tab's iframe lives in its own host beside the body, not in
  // it: render() clears the body on every pass, and re-inserting an iframe
  // would reload it. It is rebuilt only when the state or the proxy port changes.
  let companion = null; // { state, proxyPort, key, url } | null
  const companionHost = document.createElement('div');
  companionHost.className = 'detail-pane-companion';
  companionHost.hidden = true;
  body.after(companionHost);
  const isToolTab = (tab) => tab !== 'changes' && tab !== 'tasks' && tab !== 'agent' && tab !== 'companion';

  // Agent tab state - set by showAgent(), polled independently of the
  // tool-call live-follow machinery above (a subagent's transcript is a
  // completely separate file this pane just tails, see agentPoll() below).
  let agent = null; // { claudeSessionId, toolUseId, label, renderedCount, lastMtimeMs, stallCount, stopped, timer, pollId }
  let agentPollCounter = 0; // bumped on every showAgent() call so a stale in-flight fetch from a previous agent can't paint over a newer one
  // Set by showText() - a plain-text view that bypasses the tool-call tabs
  // entirely. Reuses `pinnedId` for the same "something specific is pinned,
  // don't auto-follow live tool calls" gating tool rows already get; cleared
  // by anything that goes back to tool-call mode (selectToolCall, followLive,
  // reset), same as currentRecord.
  let textView = null; // { id, label, text } | null

  function setContainer(container) {
    currentContainer = container;
  }

  // Drag-to-resize, mirrored horizontally from compose.js's handle: the pane
  // is right-docked, so dragging left grows it (inverted delta). Below the
  // app's 900px responsive breakpoint (which stacks the pane full-width
  // instead of docking it) this must stay a no-op - an inline width would
  // otherwise beat that breakpoint's `width: 100%` rule and break the layout.
  const isNarrowLayout = () => window.matchMedia('(max-width: 900px)').matches;

  // Keeps --detail-pane-offset (style-approval.css) equal to the pane's
  // real on-screen width when an offsetTarget is provided (the live
  // pane passes document.documentElement) so #approvalBanner stops at
  // #stream's right edge instead of running full width underneath the
  // docked pane. 0 whenever the pane isn't taking up horizontal space:
  // disabled, or the narrow-viewport breakpoint stacked it below #stream
  // instead. Secondary panes like #historyDetailPane omit offsetTarget
  // so they cannot overwrite the live pane's offset.
  function syncOffset() {
    if (!offsetTarget) return;
    const offset = enabled && !isNarrowLayout() ? panel.getBoundingClientRect().width : 0;
    offsetTarget.style.setProperty('--detail-pane-offset', `${offset}px`);
  }

  // Sets the persisted width (if any) synchronously, before the first
  // syncOffset() call measures the panel - resizable-panel.js only touches
  // panel.style.width, not --detail-pane-offset. Later drags are caught by
  // the ResizeObserver below; ordering only matters for this first call, so
  // it sees the real initial width, not the pre-resize CSS default.
  initResizablePanel({ panel, handle: resizeHandle, minWidthPx: MIN_WIDTH_PX, initialWidth, onWidthChange, isNarrowLayout });

  let resizeObserver = null;
  if (offsetTarget) {
    syncOffset();
    window.addEventListener('resize', syncOffset);
    // The explicit syncOffset() calls above only cover timing gaps caught in
    // the wild - anything slipping through them would leave the offset stale.
    // A ResizeObserver needs no call site: it fires on any real size change.
    // Kept alongside the explicit calls, since those also encode the
    // isNarrowLayout() 0-when-stacked case a bare resize can't.
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(syncOffset);
      resizeObserver.observe(panel);
    }
  }

  // Explicit click on a row - always pins, whether the row clicked is the
  // live one or a historical one. Re-clicking the already-pinned row is a
  // harmless no-op (same record, re-renders identically).
  function makeKeyboardClickable(el, onClick) {
    el.tabIndex = 0;
    el.setAttribute('role', 'button');
    el.addEventListener('click', onClick);
    el.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      el.click();
    });
  }

  function selectToolCall(container, id) {
    const record = getToolCallRecord(container, id);
    if (!record) return;
    stopAgentPoll();
    textView = null; // clicking a tool row always exits text mode, if it was showing
    pinnedId = id;
    currentContainer = container;
    currentRecord = record;
    highlightRow(record);
    // An explicit click on a tool-call row is a direct request to see it -
    // bring the pane back from Tasks/Agent/Changes if that's what it was
    // showing, same reasoning as clearing textView above.
    if (!isToolTab(activeTab)) { setActiveTab('summary'); return; }
    render();
  }

  // Delegated-reply "full trace" button (stream-view.js's attachDelegatedTrace)
  // - shows arbitrary plain text instead of a tool-call record. `id` is the
  // delegated turn's queueId, reused as pinnedId so a live tool call arriving
  // while this is open doesn't yank the pane away (same reasoning as pinning
  // a historical tool row).
  function showText(container, id, label, text) {
    pinnedId = id;
    currentContainer = container;
    currentRecord = null;
    textView = { id, label, text };
    updateLiveIndicator();
    if (!isToolTab(activeTab)) { setActiveTab('summary'); return; }
    render();
  }

  function isBodyFocused() {
    const active = document.activeElement;
    return Boolean(active && typeof body.contains === 'function' && body.contains(active));
  }

  function shouldAutoRefreshSessionChanges() {
    return changesSource === 'session' && changesFile == null && !isBodyFocused();
  }

  function renderChangesInPlace() {
    if (!enabled || textView || activeTab !== 'changes') return;
    const prevScrollTop = body.scrollTop;
    renderChangesTab();
    if (prevScrollTop != null) body.scrollTop = prevScrollTop;
  }

  // Called by stream-view.js the moment a new tool_use row is created.
  // Auto-follows unless the user has deliberately pinned a historical row -
  // yanking their view away from what they clicked to inspect would defeat
  // the point of pinning.
  function onToolCallStarted(container, record) {
    currentContainer = container;
    const hasFileChange = summarizeFileChange(record.name, record.input).length > 0;
    // Revealed on the first file edit and never re-hidden, like Tasks; it
    // does not take focus, and only updates the session-files summary table
    // when the user is not interacting with a file diff or focused inside body.
    if (changesTabButton && hasFileChange) {
      changesTabButton.hidden = false;
    }
    if (pinnedId != null) {
      updateLiveIndicator();
    } else {
      currentRecord = record;
      highlightRow(record);
      if (isToolTab(activeTab)) render();
    }
    if (activeTab === 'changes' && hasFileChange && shouldAutoRefreshSessionChanges()) {
      renderChangesInPlace();
    }
  }

  // Called by stream-view.js when a tool_result lands - refreshes the pane
  // only if it's currently showing that exact record (so duration/result
  // text update live without stealing focus from a pinned different row), or
  // if a file-editing call failed while viewing the idle session Changes table.
  function onToolResultArrived(container, id) {
    if (currentRecord && currentRecord.id === id && isToolTab(activeTab)) {
      render();
      return;
    }
    if (activeTab === 'changes' && container === currentContainer && shouldAutoRefreshSessionChanges()) {
      const record = getToolCallRecord(container, id);
      if (record && record.status === 'error' && summarizeFileChange(record.name, record.input).length > 0) {
        renderChangesInPlace();
      }
    }
  }

  // Streamed output for a running command: refresh only when the Result tab
  // is showing that exact record, so a pinned different row is left alone.
  function onToolOutput(container, id) {
    if (activeTab === 'result' && currentRecord && currentRecord.id === id) render();
  }

  function followLive() {
    stopAgentPoll();
    pinnedId = null;
    textView = null;
    const record = currentContainer ? getMostRecentToolCallRecord(currentContainer) : null;
    if (record) {
      currentRecord = record;
      highlightRow(record);
    } else {
      updateLiveIndicator();
    }
    if (!isToolTab(activeTab)) {
      setActiveTab('summary');
      return;
    }
    render();
  }

  // Only lights up when the pin is genuinely behind the newest tool call -
  // not just "something is pinned". Pinning the currently-live row itself
  // (clicking it to read its payload while it's still the most recent one)
  // shouldn't make "live" look like there's somewhere newer to jump to.
  function updateLiveIndicator() {
    if (!followLiveBtn) return;
    const mostRecent = currentContainer ? getMostRecentToolCallRecord(currentContainer) : null;
    const behindLive = pinnedId != null && mostRecent != null && pinnedId !== mostRecent.id;
    followLiveBtn.classList.toggle('pinned-away', behindLive);
  }

  function highlightRow(record) {
    if (currentContainer) {
      currentContainer.querySelectorAll('.tool-row.selected').forEach((el) => el.classList.remove('selected'));
    }
    record.rowEl?.classList.add('selected');
    updateLiveIndicator();
  }

  function renderEmpty() {
    headerLabel.textContent = 'No tool call selected yet';
    body.textContent = '';
    const placeholder = document.createElement('div');
    placeholder.className = 'detail-pane-placeholder';
    placeholder.textContent = 'No tool call selected yet.';
    body.append(placeholder);
  }

  function renderTextView(view) {
    headerLabel.textContent = view.label;
    body.textContent = '';
    const wrap = document.createElement('div');
    wrap.className = 'body';
    // Markdown-rendered, same as a live assistant reply (stream-view.js's
    // appendBlock call for block.text) - this is a delegated session's own
    // narration/answer text, which is itself markdown, not a diff/plain-text
    // tool payload (renderBody's other caller shape).
    renderBody(wrap, view.text, null, true);
    body.append(wrap);
  }

  function render() {
    if (!enabled) return;
    const showCompanion = activeTab === 'companion' && !textView;
    companionHost.hidden = !showCompanion;
    body.hidden = showCompanion;
    if (showCompanion) { headerLabel.textContent = 'Visual companion'; return; }
    // No tabs make sense for a plain-text view - CSS keys off this class to
    // hide the tab row entirely while textView is showing.
    panel.classList.toggle('text-mode', Boolean(textView));
    if (textView) { renderTextView(textView); return; }
    // Tasks/Agent are independent of the tool-call-record machinery below -
    // they stay on whatever they last showed regardless of which tool call
    // is currently live, same as textView above.
    if (activeTab === 'changes') { renderChangesTab(); return; }
    if (activeTab === 'tasks') { renderTasksTab(); return; }
    if (activeTab === 'agent') { renderAgentTab(); return; }
    if (!currentRecord) { renderEmpty(); return; }
    const statusGlyph = currentRecord.status === 'pending' ? '…' : currentRecord.status === 'error' ? '✗' : '✓';
    headerLabel.textContent = `${currentRecord.name} ${statusGlyph}`;
    body.textContent = '';
    switch (activeTab) {
      case 'summary': renderSummaryTab(currentRecord); break;
      case 'payload': renderPayloadTab(currentRecord); break;
      case 'result': renderResultTab(currentRecord); break;
      case 'timing': renderTimingTab(currentRecord); break;
      default: renderSummaryTab(currentRecord);
    }
  }

  function line(text, cls) {
    const div = document.createElement('div');
    if (cls) div.className = cls;
    div.textContent = text;
    body.append(div);
  }

  function renderSummaryTab(record) {
    line(`Tool: ${record.name}`);
    line(`Kind: ${record.kind}`);
    line(`Status: ${record.status}`);
    const usageText = formatUsageInline(record.usage);
    if (usageText) {
      line(`Usage: ${usageText}`);
      // Anthropic doesn't sub-divide cost/tokens per tool call - one
      // assistant API turn's figure is shared by every tool_use block that
      // turn emitted. Surface that honestly instead of implying a real
      // per-tool split (same reasoning stream-view.js's own module comment
      // already documents for the shared _usageInfo object).
      line('(Cost/tokens are for the whole API turn - may cover other tool calls made in the same response. The SDK does not report per-tool-call figures.)', 'detail-pane-note');
    }

    // Inline preview: only worth it when both payload and result are short
    // enough to read at a glance without duplicating the Payload/Result tabs.
    // Below the threshold, show both in full (reusing renderBody for diff
    // coloring); above it, or while the result hasn't arrived yet, say nothing
    // here - the dedicated tabs are one click away.
    if (record.resultText == null) return; // pending - nothing to preview yet
    const payloadText = payloadToPlainText(record.payload);
    const resultText = record.resultText;
    if (!fitsInline(payloadText) || !fitsInline(resultText)) return;

    line('');
    line('Payload:', 'detail-pane-section-label');
    const payloadWrap = document.createElement('div');
    payloadWrap.className = 'body';
    renderBody(payloadWrap, record.payload);
    body.append(payloadWrap);

    line('');
    line('Result:', 'detail-pane-section-label');
    const resultWrap = document.createElement('div');
    resultWrap.className = 'body';
    renderBody(resultWrap, resultBody(record));
    body.append(resultWrap);
  }

  // record.payload is a plain string, formatToolInput's { lines, lang } diff
  // shape, or its { header, code, lang } single-block shape (see
  // stream-view.js) - flatten to plain text for the fits-inline size check,
  // same content renderBody would paint either way.
  function payloadToPlainText(payload) {
    if (payload == null) return '';
    if (typeof payload === 'string') return payload;
    if (Array.isArray(payload.lines)) return payload.lines.map((l) => l.text).join('\n');
    if (typeof payload.code === 'string') return payload.header ? `${payload.header}\n${payload.code}` : payload.code;
    return '';
  }

  // Fixed thresholds rather than measuring the pane's actual rendered
  // height - simpler, and "does this look like a quick summary or a wall of
  // text" doesn't really change with the pane's current drag-resized width.
  const INLINE_PREVIEW_MAX_CHARS = 600;
  const INLINE_PREVIEW_MAX_LINES = 16;
  function fitsInline(text) {
    if (!text) return true; // empty payload/result is trivially "fits"
    return text.length <= INLINE_PREVIEW_MAX_CHARS && text.split('\n').length <= INLINE_PREVIEW_MAX_LINES;
  }

  function renderPayloadTab(record) {
    // formatToolInput()'s output (record.payload) is either a plain string
    // or the {lines:[...]} diff shape - renderBody (exported from
    // stream-view.js) already knows how to render both, reused as-is rather
    // than duplicating the diff-coloring logic here.
    const wrap = document.createElement('div');
    wrap.className = 'body';
    renderBody(wrap, record.payload);
    body.append(wrap);
  }

  function renderResultTab(record) {
    if (record.resultText == null) {
      if (!record.liveOutput) { line('(pending - waiting for the tool result)', 'detail-pane-note'); return; }
      line('(running - live output, replaced by the final result)', 'detail-pane-note');
      const live = document.createElement('div');
      live.className = 'body';
      renderBody(live, record.liveOutput);
      body.append(live);
      body.scrollTop = body.scrollHeight;
      return;
    }
    const wrap = document.createElement('div');
    wrap.className = 'body';
    renderBody(wrap, resultBody(record));
    body.append(wrap);
  }

  // File-backed tools (Read/Write/Edit) still key off an explicit path
  // field. Shell stdout is highlighted only when the command is a content
  // filter aimed at one known extension (sed/cat/head on foo.cpp), not when
  // the path is just an argument to python/grep/echo. JSON-shaped results
  // without a path get a last-ditch sniff. Grep/Glob/WebFetch stay plain.
  function resultBody(record) {
    const lang = langForToolResult(record);
    if (!lang) return record.resultText;
    return { code: record.resultText, lang };
  }

  function formatClockMs(ms) {
    const d = new Date(ms);
    return `${d.toLocaleTimeString([], { hour12: false })}.${String(d.getMilliseconds()).padStart(3, '0')}`;
  }

  function formatDuration(ms) {
    return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(2)}s`;
  }

  function renderTimingTab(record) {
    // startedAtMs/resultAtMs are null when this row came from a historical
    // batch render (prependHistory/history-pane.js) with no message
    // timestamp to fall back on - showing "0ms" there would be a fabricated
    // number (the render loop has no real per-call elapsed time to measure),
    // so this shows an honest "unknown" instead. See tool-call-store.js.
    line(`Row rendered:   ${record.startedAtMs != null ? formatClockMs(record.startedAtMs) : '(unknown - no timestamp recorded for this render)'}`);
    if (record.resultAtMs != null && record.startedAtMs != null) {
      line(`Result arrived: ${formatClockMs(record.resultAtMs)}`);
      line(`Client-observed duration: ${formatDuration(record.resultAtMs - record.startedAtMs)}`);
    } else if (record.status === 'pending') {
      line('Result arrived: (pending)');
    } else {
      line('Result arrived: (unknown - no timestamp recorded for this render)');
    }
    line('');
    line('Measured in the browser (render time to result-received time), including network and render lag - not the tool\'s actual server-side execution time. Historical/replayed rows may show no duration at all if no per-call timestamp was available to measure from.', 'detail-pane-note');
  }

  // --- Changes tab: one row per file edited this session, folded from the
  // tool-call records (Edit/MultiEdit/Write). Failed calls are left out;
  // pending ones count so the table moves as the edit lands. ---

  function collectChanges() {
    const byPath = new Map();
    for (const record of currentContainer ? getToolCallRecords(currentContainer) : []) {
      if (record.status === 'error') continue;
      for (const change of summarizeFileChange(record.name, record.input)) {
        const row = byPath.get(change.path) || { path: change.path, edits: 0, added: 0, removed: 0, counted: false, lastId: null };
        row.edits += 1;
        row.lastId = record.id;
        if (change.added != null) { row.added += change.added; row.removed += change.removed; row.counted = true; }
        byPath.set(change.path, row);
      }
    }
    return [...byPath.values()];
  }

  const CHANGE_SOURCES = [
    ['session', 'Session edits'],
    ['unstaged', 'Git: unstaged'],
    ['staged', 'Git: staged'],
    ['head', 'Git: vs HEAD'],
  ];

  function fetchGitDiff() {
    const mode = changesSource;
    const gen = ++gitDiffGen;
    if (!loadDiff) {
      gitDiff = { mode, files: [], error: 'Workspace diff is unavailable.' };
      if (activeTab === 'changes') render();
      return;
    }
    gitDiff = null;
    loadDiff(mode).then((data) => {
      if (gen !== gitDiffGen) return;
      gitDiff = { mode, files: parseUnifiedDiff(data.diff), error: data.error || null };
    }).catch((err) => {
      if (gen !== gitDiffGen) return;
      gitDiff = { mode, files: [], error: String(err?.message || err) };
    }).finally(() => {
      if (gen === gitDiffGen && activeTab === 'changes') render();
    });
  }

  function setChangesSource(source) {
    changesSource = source;
    changesFile = null;
    if (source !== 'session') fetchGitDiff();
    render();
  }

  function changesToolbar() {
    const bar = document.createElement('div');
    bar.className = 'changes-toolbar';
    const select = document.createElement('select');
    select.className = 'changes-source';
    select.setAttribute('aria-label', 'Changes source');
    for (const [value, label] of CHANGE_SOURCES) {
      if (value !== 'session' && !loadDiff) continue;
      select.add(new Option(label, value, false, value === changesSource));
    }
    select.addEventListener('change', () => setChangesSource(select.value));
    bar.append(select);
    if (changesSource !== 'session') {
      const refresh = document.createElement('button');
      refresh.type = 'button';
      refresh.className = 'btn';
      refresh.textContent = 'Refresh';
      refresh.addEventListener('click', () => { changesFile = null; fetchGitDiff(); render(); });
      bar.append(refresh);
    }
    return bar;
  }

  // rows: [{ path, edits?, added, removed, counted, onClick }]
  function renderChangesTable(rows, { showEdits }) {
    const table = document.createElement('table');
    table.className = 'changes-table';
    const head = table.createTHead().insertRow();
    for (const label of showEdits ? ['File', 'Edits', '+', '-'] : ['File', '+', '-']) {
      const th = document.createElement('th');
      th.textContent = label;
      head.append(th);
    }
    const tbody = table.createTBody();
    const cell = (tr, text, cls) => {
      const td = tr.insertCell();
      td.textContent = text;
      if (cls) td.className = cls;
      return td;
    };
    // Build a folder trie. Separators may be / or \ (mixed hosts), and the
    // drive/root segment is just the first folder.
    const root = { dirs: new Map(), files: [] };
    for (const row of rows) {
      const parts = row.path.split(/[\\/]+/).filter(Boolean);
      const name = parts.pop() ?? row.path;
      let node = root;
      let key = '';
      for (const part of parts) {
        key += `${part}/`;
        if (!node.dirs.has(part)) node.dirs.set(part, { name: part, key, dirs: new Map(), files: [] });
        node = node.dirs.get(part);
      }
      node.files.push({ row, name });
    }
    const totals = (node) => {
      let edits = 0; let added = 0; let removed = 0; let counted = false;
      for (const { row } of node.files) {
        edits += row.edits ?? 0; added += row.added; removed += row.removed;
        counted ||= !!row.counted;
      }
      for (const dir of node.dirs.values()) {
        const t = totals(dir);
        edits += t.edits; added += t.added; removed += t.removed; counted ||= t.counted;
      }
      node.sum = { edits, added, removed, counted };
      return node.sum;
    };
    totals(root);
    const indentFor = (td, depth) => { td.style.paddingLeft = `${8 + depth * 16}px`; };
    const emit = (node, depth) => {
      // Compact single-child folder chains ("a/b/c") into one row.
      const dirs = [...node.dirs.values()].sort((a, b) => a.name.localeCompare(b.name));
      for (let dir of dirs) {
        let label = dir.name;
        while (dir.dirs.size === 1 && !dir.files.length) {
          dir = dir.dirs.values().next().value;
          label += `/${dir.name}`;
        }
        const open = !collapsedChangeDirs.has(dir.key);
        const tr = tbody.insertRow();
        tr.className = 'changes-dir';
        const td = cell(tr, `${open ? '▾' : '▸'} ${label}`, 'changes-file');
        td.title = label;
        indentFor(td, depth);
        const s = dir.sum;
        if (showEdits) cell(tr, String(s.edits));
        cell(tr, s.counted ? `+${s.added}` : '', 'changes-add');
        cell(tr, s.counted ? `-${s.removed}` : '', 'changes-del');
        makeKeyboardClickable(tr, () => {
          if (collapsedChangeDirs.has(dir.key)) collapsedChangeDirs.delete(dir.key);
          else collapsedChangeDirs.add(dir.key);
          renderChangesInPlace();
        });
        if (open) emit(dir, depth + 1);
      }
      for (const { row, name } of [...node.files].sort((a, b) => a.name.localeCompare(b.name))) {
        const tr = tbody.insertRow();
        const file = cell(tr, name, 'changes-file changes-leaf');
        file.title = row.path;
        indentFor(file, depth);
        if (showEdits) cell(tr, String(row.edits));
        cell(tr, row.counted ? `+${row.added}` : '-', 'changes-add');
        cell(tr, row.counted ? `-${row.removed}` : '-', 'changes-del');
        makeKeyboardClickable(tr, row.onClick);
      }
    };
    emit(root, 0);
    const total = table.createTFoot().insertRow();
    cell(total, `${rows.length} file${rows.length === 1 ? '' : 's'}`);
    if (showEdits) cell(total, String(rows.reduce((n, r) => n + r.edits, 0)));
    cell(total, `+${rows.reduce((n, r) => n + r.added, 0)}`, 'changes-add');
    cell(total, `-${rows.reduce((n, r) => n + r.removed, 0)}`, 'changes-del');
    return table;
  }

  function renderFileDiff(path, lines, { lastEditId = null, note = null } = {}) {
    const bar = document.createElement('div');
    bar.className = 'changes-toolbar';
    const back = document.createElement('button');
    back.type = 'button';
    back.className = 'btn';
    back.textContent = '\u2190 All files';
    back.addEventListener('click', () => { changesFile = null; render(); });
    bar.append(back);
    if (lastEditId != null) {
      const last = document.createElement('button');
      last.type = 'button';
      last.className = 'btn';
      last.textContent = 'Last edit';
      last.title = 'Open the most recent edit to this file as a tool call';
      last.addEventListener('click', () => selectToolCall(currentContainer, lastEditId));
      bar.append(last);
    }
    body.append(bar);
    const title = document.createElement('div');
    title.className = 'diff-meta';
    title.textContent = path;
    body.append(title);
    if (note) line(note, 'detail-pane-note');
    const wrap = document.createElement('div');
    if (onAddDiffToPrompt && lines.some((row) => row.lineNo != null)) {
      const add = document.createElement('button');
      add.type = 'button';
      add.className = 'btn';
      add.textContent = 'Add to prompt';
      add.disabled = true;
      bar.append(add);
      line('Click a line number. Shift-click to select a range.', 'detail-pane-note');
      let anchor;
      let selected;
      const select = (index, event) => {
        if (!event.shiftKey || anchor == null) anchor = index;
        const start = Math.min(anchor, index);
        const end = Math.max(anchor, index);
        selected = lines.slice(start, end + 1);
        if (changesSource === 'session') {
          const region = lines.slice(0, start).findLast((row) => row.cls === 'diff-hunk');
          if (region) selected.unshift(region);
        }
        for (let i = 0; i < lines.length; i++) {
          wrap.children[i].firstElementChild?.setAttribute('aria-pressed', String(i >= start && i <= end));
        }
        add.disabled = false;
      };
      add.addEventListener('click', () => {
        const source = changesSource === 'session'
          ? 'session edits, line numbers relative to each excerpt'
          : CHANGE_SOURCES.find(([value]) => value === changesSource)[1];
        onAddDiffToPrompt(formatDiffSelection(path, source, selected));
      });
      renderBody(wrap, { lines, onLineSelect: select });
    } else {
      renderBody(wrap, { lines });
    }
    body.append(wrap);
  }

  function renderSessionChanges() {
    const rows = collectChanges();
    if (!rows.length) { line('No file changes yet.', 'detail-pane-note'); return; }
    const calls = currentContainer
      ? getToolCallRecords(currentContainer).filter((r) => r.status !== 'error').map((r) => ({ name: r.name, input: r.input }))
      : [];
    const folded = foldFileEdits(calls);
    // Table counts are the net result (matching the drilled-in diff), not a
    // sum over every edit call.
    for (const row of rows) {
      const segments = folded.get(row.path);
      if (segments) ({ added: row.added, removed: row.removed } = countLines(segmentsToLines(segments)));
    }
    const current = changesFile && rows.find((r) => r.path === changesFile);
    if (current) {
      const segments = folded.get(current.path);
      if (segments) {
        const lines = segmentsToLines(segments);
        const { added, removed } = countLines(lines);
        renderFileDiff(current.path, lines, {
          lastEditId: current.lastId,
          note: `Net result of ${current.edits} edit${current.edits === 1 ? '' : 's'}: +${added} -${removed}. Rebuilt from the edit calls, not read from disk.`,
        });
        return;
      }
      changesFile = null;
    }
    for (const row of rows) {
      row.onClick = () => {
        if (folded.has(row.path)) { changesFile = row.path; render(); }
        else selectToolCall(currentContainer, row.lastId);
      };
    }
    body.append(renderChangesTable(rows, { showEdits: true }));
  }

  function renderGitChanges() {
    if (!gitDiff || gitDiff.mode !== changesSource) {
      line('Loading diff...', 'detail-pane-note');
      return;
    }
    if (gitDiff.error) { line(`git diff failed: ${gitDiff.error}`, 'detail-pane-note'); return; }
    if (!gitDiff.files.length) { line('No changes.', 'detail-pane-note'); return; }
    const current = changesFile && gitDiff.files.find((f) => f.path === changesFile);
    if (current) { renderFileDiff(current.path, current.lines); return; }
    const rows = gitDiff.files.map((f) => ({ ...f, counted: true, onClick: () => { changesFile = f.path; render(); } }));
    body.append(renderChangesTable(rows, { showEdits: false }));
  }

  function renderChangesTab() {
    headerLabel.textContent = 'Changes';
    body.textContent = '';
    body.append(changesToolbar());
    if (changesSource === 'session') renderSessionChanges();
    else renderGitChanges();
  }

  // --- Tasks tab (folded in from the old standalone task-panel.js) ---

  function renderTasksTab() {
    headerLabel.textContent = 'Tasks';
    body.textContent = '';
    if (!tasks.length) { line('No tasks yet.', 'detail-pane-note'); return; }
    const ul = document.createElement('ul');
    ul.className = 'task-list';
    [...tasks]
      .sort((a, b) => (TASK_STATUS_ORDER[a.status] ?? 3) - (TASK_STATUS_ORDER[b.status] ?? 3))
      .forEach((task) => ul.append(renderTaskRow(task)));
    body.append(ul);
  }

  function renderTaskRow(task) {
    const li = document.createElement('li');
    li.className = 'task-row';

    const dot = document.createElement('span');
    dot.className = `task-status task-status-${task.status}`;
    dot.textContent = TASK_STATUS_GLYPH[task.status] || TASK_STATUS_GLYPH.pending;
    dot.title = task.status;
    li.append(dot);

    const subject = document.createElement('span');
    subject.className = task.status === 'completed' ? 'task-subject task-subject-done' : 'task-subject';
    subject.textContent = task.subject;
    li.append(subject);

    if (task.owner) {
      const owner = document.createElement('span');
      owner.className = 'task-owner';
      owner.textContent = task.owner;
      li.append(owner);
    }

    if (task.blockedBy && task.blockedBy.length) {
      const blocked = document.createElement('span');
      blocked.className = 'task-blocked';
      blocked.textContent = `blocked by ${task.blockedBy.length}`;
      li.append(blocked);
    }

    return li;
  }

  // Called on every cockpit:tasks push (app.js) - always the full current
  // list (never a delta), so this just replaces and re-renders when the
  // Tasks tab is the one currently showing.
  function setTasks(next) {
    tasks = next || [];
    // "Hidden until proven relevant, never re-hidden" - doesn't force-hide
    // again once a task list empties back out; a session that's used the
    // feature once keeps the entry point. Auto-switches into the Tasks tab
    // only on the 0 -> >0 transition (first reveal); later updates just
    // re-render in place without stealing focus mid-inspection.
    if (tasks.length > 0 && tasksTabButton && tasksTabButton.hidden) {
      tasksTabButton.hidden = false;
      if (tasksToggleBtn) tasksToggleBtn.hidden = false;
      setActiveTab('tasks');
      return;
    }
    if (activeTab === 'tasks') render();
  }

  // Entry point for both the in-tab-row "Tasks" button and the agentsBar's
  // own taskPanelToggleBtn (index.html) - either one just jumps here.
  function showTasks() {
    if (tasksTabButton) tasksTabButton.hidden = false;
    if (tasksToggleBtn) tasksToggleBtn.hidden = false;
    setActiveTab('tasks');
  }

  // Called by app.js with the polled GET /api/sessions/:id/companion result.
  // The first companion found reveals the tab and switches to it once; after
  // that the pane is only touched when the state or proxy port changes.
  function setCompanion(next) {
    const had = companion;
    if (!next) {
      if (!had) return;
      companion = null;
      companionHost.textContent = '';
      return;
    }
    const changed = !had || had.state !== next.state || had.proxyPort !== next.proxyPort;
    companion = next;
    if (changed) {
      companionHost.textContent = '';
      const block = buildCompanionBlock(next);
      if (block) companionHost.append(block);
    }
    if (!had && companionTabButton) {
      companionTabButton.hidden = false;
      setActiveTab('companion');
    }
  }

  // --- Agent tab: polls the subagent's own transcript file (GET
  // /api/history/:id/agent/:toolUseId) since it's written by a completely
  // separate SDK-managed process/session this pane has no live connection
  // to - a plain re-read on an interval is the only way to see it grow. ---

  function renderAgentTab() {
    headerLabel.textContent = (agent && agent.label) || 'Agent';
    body.textContent = '';
    if (!agent) { line('No agent selected.', 'detail-pane-note'); return; }
    body.append(agent.container);
  }

  function showAgent(claudeSessionId, toolUseId, label) {
    stopAgentPoll(); // clears whatever agent was previously polling, if any
    agentPollCounter += 1;
    const pollId = agentPollCounter;
    const statusEl = document.createElement('div');
    statusEl.className = 'agent-status';
    statusEl.textContent = 'connecting…';
    statusEl.title = 'Click to resume auto-refresh once stopped';
    makeKeyboardClickable(statusEl, () => {
      if (!agent || agent.pollId !== pollId || !agent.stopped) return;
      agent.stopped = false;
      agent.stallCount = 0;
      statusEl.textContent = 'refreshing…';
      agentPoll(pollId);
    });
    const streamEl = document.createElement('div');
    streamEl.className = 'body agent-stream';
    resetStreamView(streamEl);
    const container = document.createElement('div');
    container.append(statusEl, streamEl);

    agent = {
      claudeSessionId, toolUseId, label: label || '', subscription: getSubscription(),
      renderedCount: 0, lastMtimeMs: null, stallCount: 0, stopped: false,
      timer: null, abortController: null, pollId, statusEl, streamEl, container,
    };
    if (agentTabButton) agentTabButton.hidden = false;
    setActiveTab('agent');
    agentPoll(pollId);
  }

  async function agentPoll(pollId) {
    if (!agent || agent.pollId !== pollId || agent.stopped) return; // superseded by a newer showAgent() call or stopped
    if (!agent.claudeSessionId || !agent.toolUseId) {
      agent.statusEl.textContent = 'missing session/tool id';
      return;
    }
    if (agent.abortController) agent.abortController.abort();
    const controller = new AbortController();
    agent.abortController = controller;
    let data;
    try {
      const params = new URLSearchParams();
      if (agent.subscription) params.set('subscription', agent.subscription);
      const res = await fetch(`/api/history/${encodeURIComponent(agent.claudeSessionId)}/agent/${encodeURIComponent(agent.toolUseId)}?${params}`, {
        signal: controller.signal,
      });
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}));
        throw new Error(errBody.error || res.statusText);
      }
      data = await res.json();
    } catch (err) {
      if (!agent || agent.pollId !== pollId || agent.stopped || controller.signal.aborted) return; // showAgent() moved on or stopped while this fetch was in flight
      agent.statusEl.textContent = `error: ${err.message || err}`;
      scheduleAgentPoll(pollId);
      return;
    } finally {
      if (agent && agent.abortController === controller) agent.abortController = null;
    }
    if (!agent || agent.pollId !== pollId || agent.stopped || controller.signal.aborted) return;

    if (data.meta) {
      const desc = data.meta.description || data.meta.agentType || 'Agent';
      if (!agent.label) { agent.label = desc; if (activeTab === 'agent') headerLabel.textContent = agent.label; }
      agent.streamEl.title = `${data.meta.agentType || ''} · ${data.meta.model || ''}`.trim();
    }

    const wasAtBottom = isScrolledToBottomLocal(body);
    const newMessages = data.messages.slice(agent.renderedCount);
    for (const message of newMessages) {
      renderMessage(agent.streamEl, message, {
        onRewindClick: null, hasFileCheckpointing: false, turnIndexUnreliable: true,
        assistantLabel: 'Agent', historical: true,
      });
    }
    agent.renderedCount = data.messages.length;
    if (newMessages.length && activeTab === 'agent' && wasAtBottom) body.scrollTop = body.scrollHeight;

    const grew = data.mtimeMs != null && data.mtimeMs !== agent.lastMtimeMs;
    agent.lastMtimeMs = data.mtimeMs;
    agent.stallCount = grew ? 0 : agent.stallCount + 1;

    if (agent.renderedCount === 0 && agent.stallCount === 0) {
      agent.statusEl.textContent = 'waiting for the agent to start writing…';
    } else if (agent.stallCount >= AGENT_STALL_POLLS_BEFORE_STOP) {
      agent.statusEl.textContent = `${agent.renderedCount} message${agent.renderedCount === 1 ? '' : 's'} · no updates for a while - click to resume`;
      agent.stopped = true;
      return; // no scheduleAgentPoll - the status-line click handler above is the way back in
    } else {
      agent.statusEl.textContent = `${agent.renderedCount} message${agent.renderedCount === 1 ? '' : 's'} · live`;
    }
    scheduleAgentPoll(pollId);
  }

  function scheduleAgentPoll(pollId) {
    if (!agent || agent.pollId !== pollId || agent.stopped) return;
    if (agent.timer != null) clearTimeout(agent.timer);
    agent.timer = setTimeout(() => agentPoll(pollId), AGENT_POLL_MS);
  }

  function stopAgentPoll() {
    if (!agent) return;
    if (agent.timer != null) clearTimeout(agent.timer);
    agent.timer = null;
    if (agent.abortController) {
      agent.abortController.abort();
      agent.abortController = null;
    }
    if (!agent.stopped) {
      agent.stopped = true;
      agent.statusEl.textContent = `${agent.renderedCount} message${agent.renderedCount === 1 ? '' : 's'} · paused - click to resume`;
    }
  }

  // Local helper, distinct from stream-view.js's exported isScrolledToBottom
  // - that one measures a message-list container; this measures the pane's
  // own scroll box (#detailPaneBody), which is what actually scrolls here.
  function isScrolledToBottomLocal(container) {
    return container.scrollHeight - container.scrollTop - container.clientHeight < 48;
  }

  function setActiveTab(name) {
    activeTab = name;
    for (const b of tabButtons) {
      const on = b.dataset.tab === name;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    }
    if (tasksToggleBtn) {
      tasksToggleBtn.classList.toggle('on', name === 'tasks');
      tasksToggleBtn.setAttribute('aria-pressed', name === 'tasks' ? 'true' : 'false');
    }
    // The workspace moves on while another tab is showing; a cached git diff
    // would be stale on return.
    if (name === 'changes' && changesSource !== 'session') fetchGitDiff();
    render();
  }

  for (const btn of tabButtons) {
    btn.addEventListener('click', () => setActiveTab(btn.dataset.tab));
  }

  if (followLiveBtn) followLiveBtn.addEventListener('click', followLive);

  function setEnabled(next) {
    enabled = next;
    panel.classList.toggle('enabled', enabled);
    if (enabled) render();
    else stopAgentPoll();
    syncOffset();
  }

  function reset(container) {
    currentContainer = container;
    pinnedId = null;
    currentRecord = null;
    textView = null;
    activeTab = 'summary';
    tasks = [];
    changesSource = 'session';
    changesFile = null;
    gitDiff = null;
    gitDiffGen += 1;
    stopAgentPoll();
    agent = null;
    companion = null;
    companionHost.textContent = '';
    if (companionTabButton) companionTabButton.hidden = true;
    if (tasksTabButton) tasksTabButton.hidden = true;
    if (changesTabButton) changesTabButton.hidden = true;
    if (tasksToggleBtn) tasksToggleBtn.hidden = true;
    if (agentTabButton) agentTabButton.hidden = true;
    for (const b of tabButtons) {
      const on = b.dataset.tab === 'summary';
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    }
    if (tasksToggleBtn) {
      tasksToggleBtn.classList.remove('on');
      tasksToggleBtn.setAttribute('aria-pressed', 'false');
    }
    updateLiveIndicator();
    renderEmpty();
  }

  function destroy() {
    stopAgentPoll();
    if (offsetTarget) {
      window.removeEventListener?.('resize', syncOffset);
      resizeObserver?.disconnect();
      resizeObserver = null;
    }
  }

  renderEmpty();

  return {
    setContainer,
    selectToolCall,
    showText,
    onToolCallStarted,
    onToolResultArrived,
    onToolOutput,
    followLive,
    setEnabled,
    reset,
    setTasks,
    showTasks,
    showWorkspaceDiff() {
      if (changesTabButton) changesTabButton.hidden = false;
      changesSource = loadDiff ? 'unstaged' : 'session';
      changesFile = null;
      setActiveTab('changes');
    },
    showAgent,
    setCompanion,
    destroy,
    isEnabled: () => enabled,
    // Exposed for app.js: setEnabled()'s own syncOffset() fires before
    // #streamWrap is flipped back to display:flex, so it measures a
    // zero-width panel and leaves --detail-pane-offset stuck at 0 - the
    // approval banner/#compose then run full viewport width under the docked
    // pane. app.js calls this again once streamWrapEl is actually visible.
    syncOffset,
  };
}
