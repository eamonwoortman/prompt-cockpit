// Renders the SDK message stream. Tool calls render one fixed-height row
// (see appendToolCallRow); a matching tool_result patches that row in place
// rather than appending a second block. Consecutive tool calls fold into
// one "group" summary row ("3 tool calls: Bash -> Read -> Edit") that stays
// open until real text/thinking or turn end (see closeGroup call sites).

import { resetToolCallStore, createToolCallRecord, completeToolCallRecord, appendToolOutput, mergeToolCallStore, recordOrphanResult, popOrphanResult } from '/tool-call-store.js';
import { renderMarkdown } from '/markdown.js';
import { joinStreamText, createFenceTracker } from '/stream-join.js';
import { createDelegateView } from '/delegate-view.js';
import { renderCommandText } from '/command-pill.js';
import { diffLines, countDiff, diffSummaryText } from '/diff-lines.js';
import { writeContentLines } from '/changes-model.js';
import { langFromPath, langFromInput, unwrapLauncher } from '/lang-from.js';

export { langFromPath };

// One tracker per streamed-block body element, so joinStreamText resumes
// its fence scan instead of rescanning the whole reply on every chunk.
// WeakMap keyed on `body` needs no explicit cleanup and naturally resets on
// a new stream block (a fresh `body` per block).
const fenceTrackerByBody = new WeakMap();

// Grok streams one word (sometimes one token) at a time - re-parsing and
// re-diffing the whole markdown body on every single chunk visibly janks a
// long reply. Batched instead: `dataset.rawText` (the source of truth) is
// always updated immediately, but the markdown re-render itself is
// throttled to this interval and coalesced onto a single rAF per body, so a
// burst of chunks between two paints costs one re-render, not N. Same
// no-explicit-cleanup WeakMap pattern as fenceTrackerByBody above.
const MARKDOWN_RENDER_MIN_INTERVAL_MS = 80;
const renderStateByBody = new WeakMap(); // body -> { lastRenderMs, rafHandle }

// The scroll-to-bottom pin has to happen right alongside the actual DOM
// mutation, not at chunk-arrival time - scrollHeight doesn't grow until the
// render lands, and by the time a deferred (rAF) render fires the user's
// scroll position may have moved anyway, so isScrolledToBottom is (re)read
// here rather than passed in stale from the caller.
function flushMarkdownRender(container, body, text) {
  const wasAtBottom = isScrolledToBottom(container);
  renderBody(body, text, null, true);
  if (wasAtBottom) container.scrollTop = container.scrollHeight;
}

// `forceNow` is set whenever the just-arrived chunk carries a fence
// delimiter, so an opening/closing ``` never sits stale mid-throttle-window
// (a fence rendering as escaped text until the next flush reads as broken,
// not just late).
function scheduleMarkdownRender(container, body, text, forceNow) {
  let state = renderStateByBody.get(body);
  if (!state) {
    state = { lastRenderMs: 0, rafHandle: null };
    renderStateByBody.set(body, state);
  }
  const now = performance.now();
  if (forceNow || now - state.lastRenderMs >= MARKDOWN_RENDER_MIN_INTERVAL_MS) {
    if (state.rafHandle != null) {
      cancelAnimationFrame(state.rafHandle);
      state.rafHandle = null;
    }
    state.lastRenderMs = now;
    flushMarkdownRender(container, body, text);
    return;
  }
  if (state.rafHandle != null) return; // a flush is already queued for this body
  state.rafHandle = requestAnimationFrame(() => {
    state.rafHandle = null;
    state.lastRenderMs = performance.now();
    // Re-read dataset.rawText rather than closing over `text` - later chunks
    // may have arrived (and updated it) before this frame fires, and this
    // way the queued flush always paints the latest buffer, not a stale one.
    flushMarkdownRender(container, body, body.dataset.rawText ?? text);
  });
}

const seenInitByContainer = new WeakMap();
const groupsByContainer = new WeakMap(); // container -> group[]
const openGroupByContainer = new WeakMap(); // container -> the currently-accumulating group, if any
const renderGenByContainer = new WeakMap(); // container -> generation bumped on resetStreamView
// delegate-view.js takes appendBlock/closeGroup as constructor params
// instead of importing this module back (would be a cycle). Both are
// function declarations further down, fully hoisted before this runs.
const delegateView = createDelegateView({ appendBlock, closeGroup });

// When true, a new top-level tool-call group opening auto-folds the
// immediately preceding one to its summary line, so a long turn's tool
// history reads as a list of past runs rather than a wall of open ones. A
// click on a group's header always re-expands it either way.
let autoCollapsePreviousGroup = true;
export function setAutoCollapsePreviousGroup(enabled) {
  autoCollapsePreviousGroup = enabled;
}

// "3:41 PM" for the role row; the full date/time lives in the span's title
// tooltip (appendBlock) - same split app.js's formatRelativeTime uses for
// the resume list.
function formatClock(ms) {
  return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

const SILENT_SYSTEM_SUBTYPES = new Set([
  'hook_started',
  'hook_response',
  'thinking_tokens',
]);

// Call once per fresh session view (app.js does this on connect(), right
// after clearing the container) so stale block references from a previous
// session don't linger.
// Known slash-command list per container, so a leading /name the user typed
// draws as a pill. Containers with none (the history modal) pill markup only.
const commandSourceByContainer = new WeakMap();
export function setCommandSource(container, getter) {
  commandSourceByContainer.set(container, getter);
}

function userTextRenderer(container, text) {
  const getter = commandSourceByContainer.get(container);
  const known = getter ? getter() : null;
  return (el) => { el.className = 'body'; renderCommandText(el, text, known); };
}

export function resetStreamView(container) {
  renderGenByContainer.set(container, (renderGenByContainer.get(container) || 0) + 1);
  groupsByContainer.set(container, []);
  openGroupByContainer.delete(container);
  seenInitByContainer.delete(container);
  delegateView.reset(container);
  resetToolCallStore(container);
}

// A "Load earlier history" click on a long session (tens of MB, thousands
// of messages - confirmed on real transcripts) used to build the whole
// fragment in one synchronous loop, freezing the tab for as long as that
// took. Rendered in chunks of this size across successive animation frames
// instead - big enough that the chunking overhead is negligible, small
// enough that no single frame does more than a fraction of the total work.
const HISTORY_RENDER_CHUNK_SIZE = 150;

// Renders `messages` (oldest-first) into a detached fragment, then inserts
// them all at once above `container`'s existing content in one DOM
// operation, in order. Historical entries have no `turnIndex` (minted only
// for this session's own live pushInput calls), so their rewind buttons
// don't appear - a real limitation, not an oversight. Returns a promise
// that resolves once the fragment has actually landed in `container` - the
// single caller (app.js's loadEarlierHistory) awaits it so the "Loading..."
// state doesn't clear early.
export function prependHistory(container, messages, options = {}) {
  if (!groupsByContainer.has(container)) resetStreamView(container);
  const gen = renderGenByContainer.get(container);

  const fragment = document.createDocumentFragment();

  return new Promise((resolve) => {
    let i = 0;
    function renderChunk() {
      if (renderGenByContainer.get(container) !== gen) {
        groupsByContainer.delete(fragment);
        openGroupByContainer.delete(fragment);
        seenInitByContainer.delete(fragment);
        delegateView.reset(fragment);
        resetToolCallStore(fragment);
        resolve(false);
        return;
      }
      const end = Math.min(i + HISTORY_RENDER_CHUNK_SIZE, messages.length);
      for (; i < end; i++) {
        // Forced true regardless of what the caller passed - this whole
        // function is by definition a batch of already-past messages, so
        // Date.now()-based tool-call timing would be meaningless here (see
        // appendToolCallRow's historical branch).
        renderMessage(fragment, messages[i], { ...options, historical: true });
      }
      if (i < messages.length) {
        requestAnimationFrame(renderChunk);
      } else {
        finish();
      }
    }
    renderChunk();

    function finish() {
      if (renderGenByContainer.get(container) !== gen) {
        groupsByContainer.delete(fragment);
        openGroupByContainer.delete(fragment);
        seenInitByContainer.delete(fragment);
        delegateView.reset(fragment);
        resetToolCallStore(fragment);
        resolve(false);
        return;
      }
      insertRenderedHistory(container, fragment);
      resolve(true);
    }
  });
}

function insertRenderedHistory(container, fragment) {
  // Groups registered under the fragment's own WeakMap entry get merged
  // into the real container's list, with `container` re-pointed on each
  // (it was stamped `fragment` at creation). Any dangling open group (the
  // history slice ending mid-run) is discarded, not merged - it belongs to
  // a different DOM subtree and can't accept another tool call once sealed.
  const fragmentGroups = groupsByContainer.get(fragment) || [];
  const containerGroups = groupsByContainer.get(container) || [];
  fragmentGroups.forEach((g) => { g.container = container; });

  groupsByContainer.set(container, [...fragmentGroups, ...containerGroups]);
  groupsByContainer.delete(fragment);
  openGroupByContainer.delete(fragment);

  // Tool-call and delegate-view records need the same fold-in, so clicks or
  // delayed markers on a just-prepended row still resolve in the container.
  const mergedIds = mergeToolCallStore(fragment, container);
  seenInitByContainer.delete(fragment);
  delegateView.merge(fragment, container);

  container.prepend(fragment);

  // A tool_use that just arrived via this merge might be the match an
  // earlier orphan result has been waiting for - resolve it now rather than
  // leaving that row pending forever, and drop the redundant orphan row.
  for (const id of mergedIds) {
    const orphan = popOrphanResult(container, id);
    if (!orphan) continue;
    const record = completeToolCallRecord(container, id, { resultText: orphan.resultText, isError: orphan.isError, resultAtMs: orphan.resultAtMs });
    if (record) {
      updateToolCallRow(record);
      orphan.rowEl?.remove();
    }
  }
}

// receivedAtMs: the cockpit's own receive-time, used whenever the SDK's own
// message.timestamp is absent (older emitters, or Grok, which has no
// timestamp field at all). history-pane.js passes no receivedAtMs, so a
// transcript with no recorded timestamp shows none rather than a
// fabricated "just now".
export function renderMessage(container, message, { onRewindClick, hasFileCheckpointing = true, turnIndexUnreliable = false, turnPointIndex = null, assistantLabel = 'Claude', rewindLabel, receivedAtMs = null, historical = false, onSelectToolCall, onOpenAgentTab, onToolCallStarted, onToolResultArrived, onToolOutput, onShowDelegatedTrace } = {}) {
  if (!groupsByContainer.has(container)) resetStreamView(container);

  const parsed = message.timestamp ? Date.parse(message.timestamp) : NaN;
  const timestampMs = Number.isFinite(parsed) ? parsed : receivedAtMs;
  // Detail-pane hooks (all optional, default no-ops via `?.()`) - threaded
  // through like onRewindClick rather than a global event bus. `historical`
  // tells appendToolCallRow/renderUser's tool_result handler whether
  // Date.now() is a real per-block timestamp (live) or meaningless
  // ("whenever this batch render loop happened to run").
  const toolOpts = { historical, onSelectToolCall, onOpenAgentTab, onToolCallStarted, onToolResultArrived, onToolOutput };

  switch (message.type) {
    case 'system':
      return renderSystem(container, message, timestampMs, toolOpts);
    case 'assistant':
      return renderAssistant(container, message, turnPointIndex, assistantLabel, timestampMs, toolOpts);
    case 'user':
      return renderUser(container, message, turnIndexUnreliable ? null : onRewindClick, hasFileCheckpointing, rewindLabel, timestampMs, toolOpts);
    case 'result':
      return renderResult(container, message, timestampMs);
    case 'rate_limit_event':
      return; // noise - not actionable per-turn
    case 'cockpit:delegate-sent':
      return delegateView.renderDelegateSent(container, message, timestampMs);
    case 'cockpit:delegate-full-trace':
      return delegateView.renderDelegateFullTrace(container, message, onShowDelegatedTrace);
    default:
      return; // large open-ended SDKMessage union; unhandled types stay silent
  }
}

function renderSystem(container, message, timestampMs = null, toolOpts = {}) {
  if (SILENT_SYSTEM_SUBTYPES.has(message.subtype)) return;

  if (message.subtype === 'tool_output') {
    // Streamed output for a running command: lands on its record for the
    // detail pane's Result tab, no transcript block (and no group close).
    if (appendToolOutput(container, message.tool_use_id, message.delta)) {
      toolOpts.onToolOutput?.(container, message.tool_use_id);
    }
    return;
  }

  if (message.subtype === 'init') {
    if (seenInitByContainer.get(container)) return; // priming sentinel causes a harmless second init
    seenInitByContainer.set(container, true);
    closeGroup(container);
    appendBlock(container, 'system', 'Session', `model: ${message.model}  ·  cwd: ${message.cwd}  ·  mode: ${message.permissionMode}`, [], container, null, null, timestampMs);
    return;
  }

  if (message.subtype === 'permission_denied') {
    closeGroup(container); // a denial interrupts whatever tool run was in progress
    appendBlock(container, 'error', `${message.tool_name} Denied`, message.decision_reason || message.message || 'permission denied', [], container, null, null, timestampMs);
    return;
  }
  if (message.subtype === 'codex_error') {
    appendBlock(container, 'error', message.will_retry ? 'Codex error (retrying)' : 'Codex error', message.message || 'unknown error', [], container, null, null, timestampMs);
    return;
  }
  // other system subtypes: silent by default, see module comment
}

function renderAssistant(container, message, turnPointIndex = null, assistantLabel = 'Claude', timestampMs = null, toolOpts = {}) {
  const blocks = message.message && message.message.content;
  // Grok stamps the bill on a later turn_completed with empty content.
  // Claude puts usage on the same assistant message as the blocks. Either
  // way, a usage-only envelope still has to land on the turn the user just
  // watched, not disappear because there were no blocks to hang it on.
  if (!Array.isArray(blocks) || blocks.length === 0) {
    if (message._usageInfo) {
      applyLateUsage(container, message._usageInfo, turnPointIndex, assistantLabel, timestampMs);
    }
    return;
  }
  // One API call produced every block below - the SDK doesn't sub-divide
  // cost/tokens per tool call, so all of them (the reply text, a thinking
  // block, every tool_use) honestly share this same figure rather than
  // fabricating a split. Server-attached (session-registry.js's
  // handleMessage), absent for models with no pricing.json entry.
  const usage = formatUsageInline(message._usageInfo);
  for (const block of blocks) {
    if (block.type === 'text') {
      closeGroup(container); // real reply - whatever tool run preceded it is done
      // Grok streams agent_message_chunk one token at a time. Append to the
      // last assistant card instead of opening a new one per word.
      if (appendToLastStreamBlock(container, 'assistant', block.text, true)) {
        if (turnPointIndex != null) {
          const last = container.lastElementChild;
          if (last) last.dataset.turnPoint = String(turnPointIndex);
        }
        continue;
      }
      const wrap = appendBlock(container, 'assistant', assistantLabel, block.text, [], container, null, usage, timestampMs, true); // the actual reply - never collapsed; markdown-rendered (see markdown.js)
      // Text-only turns (no tool_use blocks) otherwise never get tagged, so
      // clicking their bar in turn-chart.js just clears whatever highlight
      // was showing and does nothing (B7) - tag this one too. It's not
      // collapsible, so turn-chart's selectIndex just scrolls/highlights it
      // rather than trying to expand it.
      if (turnPointIndex != null) wrap.dataset.turnPoint = String(turnPointIndex);
    } else if (block.type === 'thinking') {
      closeGroup(container); // keeps DOM order honest: thinking always precedes the calls that follow it
      if (!block.thinking || !block.thinking.trim()) continue; // signature-only/empty thinking blocks - nothing to show
      // Same token-stream problem as text: Grok thought chunks are often
      // one word (sometimes "word\n") each. A new .msg.thinking per chunk
      // is what made thinking render as one word per line.
      if (appendToLastStreamBlock(container, 'thinking', block.thinking, false)) continue;
      appendBlock(container, 'thinking', 'Thinking', block.thinking, [], container, null, usage, timestampMs); // always fully rendered now, no collapse/expand affordance (see module comment)
    } else if (block.type === 'tool_use') {
      // Same live-vs-historical split as appendToolCallRow's own startedAtMs:
      // Date.now() is the real fired-at moment live; message.timestampMs is
      // the coarser fallback for a historical batch render.
      const groupFiredAtMs = toolOpts.historical ? timestampMs : Date.now();
      const parent = addToolCallToGroup(container, block, message._usageInfo, groupFiredAtMs);
      appendToolCallRow(container, block, message._usageInfo, parent, turnPointIndex, toolOpts, timestampMs);
    }
  }
}

// This is the *only* DOM node for the tool call: the tool_result handler
// below patches it in place rather than appending a second block, so the
// run merges into one line per group entry instead of a call/result pair.
function appendToolCallRow(container, block, usageInfo, parent, turnPointIndex, toolOpts = {}, messageTimestampMs = null) {
  // Historical batch renders happen in one synchronous loop with no real
  // elapsed time between iterations, so Date.now() would misleadingly read
  // "0ms" - use the assistant message's own (coarser) timestamp instead, or
  // null if that's missing too, letting the Timing tab show "-" honestly.
  const startedAtMs = toolOpts.historical ? messageTimestampMs : Date.now();

  // Checked against `container` (the real scroll region), not `parent` (a
  // group's .inner, which never scrolls on its own) - otherwise every call
  // after a group's first grows it with no re-pin and the transcript walks
  // off screen mid-run.
  const wasAtBottom = isScrolledToBottom(container);

  const wrap = document.createElement('div');
  wrap.className = 'msg tool-row tool-row-pending';
  wrap.setAttribute('role', 'button');
  wrap.tabIndex = 0;
  wrap.dataset.toolKind = classifyTool(block.name);
  wrap.dataset.toolCallId = block.id;
  if (turnPointIndex != null) wrap.dataset.turnPoint = String(turnPointIndex);

  const nameEl = document.createElement('span');
  nameEl.className = 'tool-row-name';
  nameEl.textContent = block.name;

  const argsEl = document.createElement('span');
  argsEl.className = 'tool-row-args';
  argsEl.textContent = summarizeToolInput(block.name, block.input);
  const pathValue = pathArgumentValue(block.name, block.input);
  const commandValue = typeof block.input?.command === 'string' ? block.input.command : '';
  if (pathValue && pathValue !== argsEl.textContent) argsEl.title = pathValue;
  if (commandValue && commandForDisplay(commandValue) !== commandValue) argsEl.title = commandValue;

  const metaEl = document.createElement('span');
  metaEl.className = 'tool-row-meta usage-meta';
  metaEl.textContent = formatUsageInline(usageInfo) || '';

  const durationEl = document.createElement('span');
  durationEl.className = 'tool-row-duration';
  durationEl.textContent = '…';
  durationEl.title = 'Client-observed wall time (includes network + render lag), not the tool\'s server-side execution time';

  const statusEl = document.createElement('span');
  statusEl.className = 'tool-row-status';
  statusEl.textContent = '●';

  wrap.append(nameEl, argsEl, metaEl, durationEl, statusEl);
  parent.append(wrap);
  if (wasAtBottom) container.scrollTop = container.scrollHeight;

  // Resolve the *real* container at click time - prependHistory discards
  // its detached fragment once records are merged, so `container` here
  // would be stale. An Agent (Task) row opens the subagent's own transcript
  // in the detail pane's Agent tab instead of the normal tabs, which never
  // have its live tool calls.
  if (block.name === 'Agent') wrap.classList.add('tool-row-agent');
  const activateRow = (e) => {
    e.stopPropagation(); // don't also toggle the enclosing group
    if (block.name === 'Agent' && toolOpts.onOpenAgentTab) {
      toolOpts.onOpenAgentTab(block);
      return;
    }
    const liveContainer = wrap.closest('#stream') || wrap.closest('#historyBody');
    toolOpts.onSelectToolCall?.(liveContainer || container, block.id);
  };
  wrap.addEventListener('click', activateRow);
  wrap.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    activateRow(e);
  });

  const record = createToolCallRecord(container, {
    id: block.id, name: block.name, kind: classifyTool(block.name),
    input: block.input, payload: formatToolInput(block.name, block.input),
    usage: usageInfo, rowEl: wrap, startedAtMs,
  });

  toolOpts.onToolCallStarted?.(container, record);

  return wrap;
}

// null when either stamp is missing (no real timestamp available for a
// historical row - see tool-call-store.js) - an em dash beats a fabricated
// "0ms" that implies a measurement never actually happened.
function formatToolRowDuration(startedAtMs, resultAtMs) {
  if (startedAtMs == null || resultAtMs == null) return '–';
  const ms = resultAtMs - startedAtMs;
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(2)}s`;
}

// Patches the row appendToolCallRow already built - duration + status glyph -
// instead of appending a second block for the result, so a tool call reads
// as one line, not a call/result pair.
function updateToolCallRow(record) {
  record.rowEl.querySelector('.tool-row-duration').textContent = formatToolRowDuration(record.startedAtMs, record.resultAtMs);
  record.rowEl.querySelector('.tool-row-status').textContent = record.status === 'error' ? '✗' : '✓';
  record.rowEl.classList.toggle('tool-row-error', record.status === 'error');
  record.rowEl.classList.remove('tool-row-pending');

  const group = record.rowEl.closest('.group')?._group;
  const call = group?.callsById.get(record.id);
  if (call) {
    call.hint = resultHint(record);
    renderGroupSummary(group);
  }
}

// Folded-group detail is shown up to this many calls; past it the header
// switches to per-tool counts.
const GROUP_DETAIL_MAX_CALLS = 3;

// summarizeToolInput without the "key: " prefix and quotes, for the header.
function briefForHeader(name, input) {
  return summarizeToolInput(name, input).replace(/^[a-z_]+: /, '').replace(/^"(.*)"$/, '$1');
}

// Short outcome for the header: "N lines" for a read, "N matches" for a
// search, "failed" on error. Empty when there's nothing worth saying.
function resultHint(record) {
  if (record.status === 'error') return 'failed';
  const text = typeof record.resultText === 'string' ? record.resultText : '';
  if (!text.trim()) return '';
  const lines = text.replace(/\n$/, '').split('\n').length;
  if (record.kind === 'read') return `${lines} line${lines === 1 ? '' : 's'}`;
  if (record.kind === 'search') return `${lines} match${lines === 1 ? '' : 'es'}`;
  return '';
}

// A tool_result with no matching tool_use record - real case, not a bug: a
// "Load earlier history" fetch can start mid-run, landing a result whose
// call lived on an earlier, unfetched page (see tool-call-store.js). Render
// an honest orphan row rather than silently dropping the result, same
// "flag the real limitation" spirit as renderUser's rewind-button omission.
function appendOrphanResultRow(container, block, parent) {
  const wasAtBottom = isScrolledToBottom(container); // same reasoning as appendToolCallRow's own wasAtBottom

  const wrap = document.createElement('div');
  wrap.className = 'msg tool-row tool-row-orphan';
  wrap.dataset.toolKind = 'other';
  wrap.dataset.orphanToolUseId = block.tool_use_id; // for inspection only - resolution is driven by tool-call-store.js's orphan map, not this attribute
  const nameEl = document.createElement('span');
  nameEl.className = 'tool-row-name';
  nameEl.textContent = 'Result';
  const argsEl = document.createElement('span');
  argsEl.className = 'tool-row-args';
  argsEl.textContent = '(tool call not loaded - result from an earlier, unfetched history page)';
  wrap.append(nameEl, argsEl);
  parent.append(wrap);
  if (wasAtBottom) container.scrollTop = container.scrollHeight;
  return wrap;
}

// "$0.0X, N in, M out". 4-decimal USD below $1 so Grok-scale per-turn
// bills ($0.01-$0.40) don't all round to the same two-cent label. Returns
// null when there's no figure to show - an unpriced model, or a message
// with none attached.
export function formatUsageInline(info) {
  if (!info) return null;
  const usd = formatUsdAmount(info.costUsd);
  return `${usd}, ${info.inputTokens} in, ${info.outputTokens} out`;
}

function formatUsdAmount(n) {
  if (!(n > 0)) return '$0.00';
  return n < 1 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`;
}

// Grok's bill arrives after the turn's text/tools. Stamp it onto the open
// tool group or the last assistant/thinking card so the cost sits on the
// work it paid for, instead of a blank extra bubble.
function applyLateUsage(container, usageInfo, turnPointIndex, assistantLabel, timestampMs) {
  const usage = formatUsageInline(usageInfo);
  if (!usage) return;

  const group = openGroupByContainer.get(container);
  if (group) {
    if (!group.countedUsageInfos.has(usageInfo)) {
      group.countedUsageInfos.add(usageInfo);
      group.usage.costUsd += usageInfo.costUsd || 0;
      group.usage.inputTokens += usageInfo.inputTokens || 0;
      group.usage.outputTokens += usageInfo.outputTokens || 0;
      renderGroupSummary(group);
    }
    if (turnPointIndex != null) group.wrap.dataset.turnPoint = String(turnPointIndex);
    closeGroup(container);
    return;
  }

  const last = container.lastElementChild;
  if (last && (last.classList.contains('assistant') || last.classList.contains('thinking'))) {
    const roleRow = last.querySelector('.role');
    if (roleRow) {
      let meta = roleRow.querySelector('.usage-meta');
      if (!meta) {
        meta = document.createElement('span');
        meta.className = 'usage-meta';
        const time = roleRow.querySelector('.msg-time');
        if (time) roleRow.insertBefore(meta, time);
        else roleRow.append(meta);
      }
      meta.textContent = usage;
    }
    if (turnPointIndex != null) last.dataset.turnPoint = String(turnPointIndex);
    return;
  }

  const wrap = appendBlock(container, 'assistant', assistantLabel, '', [], container, null, usage, timestampMs);
  if (turnPointIndex != null) wrap.dataset.turnPoint = String(turnPointIndex);
}

// Which color bucket a tool's role label falls into - see index.html's
// [data-tool-kind] rules. Purely cosmetic grouping, not a capability check.
function classifyTool(name) {
  if (name === 'Edit' || name === 'MultiEdit' || name === 'Write' || name === 'NotebookEdit') return 'edit';
  if (name === 'Bash' || name === 'BashOutput' || name === 'KillShell') return 'bash';
  if (name === 'Read' || name === 'read_file' || name === 'NotebookRead') return 'read';
  if (name === 'Glob' || name === 'Grep' || name === 'WebSearch') return 'search';
  return 'other';
}

// Terminal-style expanded rendering per tool, instead of a raw JSON.stringify
// dump: Edit/MultiEdit render as a diff, Bash/Write as a plain command/file.
// Returns a plain string, { lines, lang } for diff output, or { header,
// code, lang } for a single syntax-highlighted block - see renderBody.
function formatToolInput(name, input) {
  if (!input || typeof input !== 'object') return JSON.stringify(input);

  if (name === 'Edit') {
    if (Array.isArray(input.changes)) {
      return { header: `${input.changes.length} file${input.changes.length === 1 ? '' : 's'} changed`, code: JSON.stringify(input.changes, null, 2), lang: 'json' };
    }
    const lang = langFromInput(input);
    const header = input.file_path ? [{ text: input.file_path, cls: 'diff-meta' }] : [];
    const diff = diffLines(input.old_string, input.new_string);
    const summary = [{ text: diffSummaryText(countDiff(diff)), cls: 'diff-summary' }];
    return { lines: [...header, ...summary, ...diff], lang };
  }

  if (name === 'MultiEdit' && Array.isArray(input.edits)) {
    const lang = langFromInput(input);
    const header = input.file_path ? [{ text: input.file_path, cls: 'diff-meta' }] : [];
    const editDiffs = input.edits.map((edit) => diffLines(edit.old_string, edit.new_string));
    const totals = editDiffs.reduce((acc, diff) => {
      const c = countDiff(diff);
      return { added: acc.added + c.added, removed: acc.removed + c.removed };
    }, { added: 0, removed: 0 });
    const lines = [...header, { text: diffSummaryText(totals), cls: 'diff-summary' }];
    editDiffs.forEach((diff, i) => {
      lines.push({ text: `@@ edit ${i + 1}/${input.edits.length} @@`, cls: 'diff-hunk' });
      lines.push(...diff);
    });
    return { lines, lang };
  }

  if (name === 'Write') {
    const path = input.file_path || input.target_file || input.path || null;
    return { header: path, code: input.content ?? '', lang: langFromPath(path) };
  }

  if (name === 'Bash' || name === 'run_terminal_command' || name === 'shell') {
    return { header: input.description || null, code: input.command ?? '', lang: 'bash' };
  }

  // Everything else: key: value per line rather than a braces-and-quotes
  // JSON blob - still compact, far less visual noise.
  return Object.entries(input)
    .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
    .join('\n');
}

// Prism.highlight() escapes the source itself before tokenizing, so the
// returned HTML is safe to drop straight into innerHTML - null (not thrown)
// when Prism, or that specific language's grammar, isn't loaded, so callers
// can fall back to plain textContent instead of rendering nothing.
function highlightSource(code, lang) {
  const Prism = globalThis.Prism;
  if (!lang || !Prism || !Prism.languages[lang]) return null;
  try {
    return Prism.highlight(code, Prism.languages[lang], lang);
  } catch {
    return null;
  }
}

// Per-file line counts for a file-editing tool call, for the detail pane's
// Changes table. [] for any other tool. Multi-file `changes` payloads (Grok/
// Codex) carry no line counts the cockpit can trust, so those rows are
// path-only (added/removed null) rather than guessed.
export function summarizeFileChange(name, input) {
  if (!input || typeof input !== 'object') return [];
  if (name === 'Edit' && Array.isArray(input.changes)) {
    return input.changes
      .map((change) => change?.path || change?.file_path || change?.filename)
      .filter(Boolean)
      .map((path) => ({ path, added: null, removed: null }));
  }
  if (name === 'Edit' && typeof input.file_path === 'string') {
    return [{ path: input.file_path, ...countDiff(diffLines(input.old_string, input.new_string)) }];
  }
  if (name === 'MultiEdit' && typeof input.file_path === 'string' && Array.isArray(input.edits)) {
    const totals = input.edits.reduce((acc, edit) => {
      const c = countDiff(diffLines(edit.old_string, edit.new_string));
      return { added: acc.added + c.added, removed: acc.removed + c.removed };
    }, { added: 0, removed: 0 });
    return [{ path: input.file_path, ...totals }];
  }
  if (name === 'Write') {
    const path = input.file_path || input.target_file || input.path;
    if (!path) return [];
    const content = typeof input.content === 'string' ? input.content : '';
    return [{ path, added: writeContentLines(content).length, removed: 0 }];
  }
  return [];
}

// The row's "brief args" cell, e.g. file_path: "package.json" - just the key:
// value fragment, not wrapped in `name(...)`, since .tool-row-name already
// prints the tool name right before this in the same row (used to be
// combined into one string back when this fed a "Write(file_path: ...)"-style
// collapsed block label with no separate name element next to it).
function summarizeToolInput(name, input) {
  if (!input || typeof input !== 'object') return '';
  if (name === 'Edit' && Array.isArray(input.changes)) {
    const paths = input.changes.map((change) => change?.path || change?.file_path || change?.filename).filter(Boolean);
    const labels = paths.slice(0, 3).map(basenameForDisplay);
    const suffix = paths.length > labels.length ? ` +${paths.length - labels.length} more` : '';
    return `${paths.length} file${paths.length === 1 ? '' : 's'}${labels.length ? `: ${labels.join(', ')}` : ''}${suffix}`;
  }
  if (name === 'Edit' && typeof input.file_path === 'string') {
    const { added, removed } = countDiff(diffLines(input.old_string, input.new_string));
    return `${input.file_path} (+${added} -${removed})`;
  }
  if (name === 'MultiEdit' && typeof input.file_path === 'string' && Array.isArray(input.edits)) {
    const totals = input.edits.reduce((acc, edit) => {
      const c = countDiff(diffLines(edit.old_string, edit.new_string));
      return { added: acc.added + c.added, removed: acc.removed + c.removed };
    }, { added: 0, removed: 0 });
    return `${input.file_path} (+${totals.added} -${totals.removed})`;
  }
  const preferredKeys = ['file_path', 'target_file', 'path', 'command', 'pattern', 'query', 'url', 'prompt'];
  const key = preferredKeys.find((k) => k in input) || Object.keys(input)[0];
  if (!key) return '';
  // JSON.stringify(undefined) returns the value undefined, not a string
  // (e.g. a key explicitly set to undefined) - String() coalesces it to the
  // literal text "undefined" instead of crashing on .length below.
  const rawValue = typeof input[key] === 'string' ? input[key] : String(JSON.stringify(input[key]));
  const value = isPathKey(key) ? basenameForDisplay(rawValue)
    : key === 'command' ? commandForDisplay(rawValue) : rawValue;
  const truncated = value.length > 80 ? `${value.slice(0, 80)}…` : value;
  return `${key}: ${quoteForSummary(truncated)}`;
}

function isPathKey(key) {
  return key === 'path' || key === 'file_path' || key === 'target_file';
}

function quoteForSummary(value) {
  // Human summary, not a round-trippable literal: keep quotes, do not
  // JSON-escape backslashes (Windows paths would show as D:\\foo).
  return `"${String(value).replace(/"/g, '\\"')}"`;
}

function basenameForDisplay(value) {
  return value.split(/[\\/]/).filter(Boolean).pop() || value;
}

function pathArgumentValue(name, input) {
  if (!input || typeof input !== 'object') return '';
  if (name === 'Edit' && Array.isArray(input.changes)) {
    return input.changes.map((change) => change?.path || change?.file_path || change?.filename).filter(Boolean).join('\n');
  }
  if (name === 'Edit' || name === 'MultiEdit') return typeof input.file_path === 'string' ? input.file_path : '';
  const key = ['file_path', 'target_file', 'path'].find((candidate) => typeof input[candidate] === 'string');
  return key ? input[key] : '';
}

function commandForDisplay(value) {
  // Codex on Windows often reports the launcher rather than the useful
  // command: `powershell.exe -Command <payload>`. Keep only the payload in
  // the compact row; the complete invocation remains in the tooltip.
  return unwrapLauncher(value);
}

function renderUser(container, message, onRewindClick, hasFileCheckpointing, rewindLabel, timestampMs = null, toolOpts = {}) {
  const content = message.message && message.message.content;
  if (message.isSynthetic) return; // priming sentinel, not a real turn

  if (typeof content === 'string') {
    // Always our own local echo (session.js: the CLI never streams the
    // prompt back) - turnIndex is minted synchronously at send time, so
    // the rewind button can attach immediately, no waiting on anything.
    closeGroup(container); // a real message from you ends whatever tool run preceded it
    // A resumed session never has file snapshots for its earlier turns -
    // enableFileCheckpointing can't apply retroactively - so the button is
    // labeled honestly rather than offering a revert that server-side just
    // no-ops. Grok has no Claude-style file rewind, so its caller passes
    // rewindLabel ("fork back to here") instead of this Claude default.
    const label = rewindLabel
      || (hasFileCheckpointing ? '⟲ rewind here' : '⟲ rewind here (conversation only)');
    const actions = onRewindClick && message.turnIndex
      ? [{ label, title: 'Fork a new session starting from this message', onClick: () => onRewindClick(message.turnIndex) }]
      : [];
    const delegated = delegateView.delegatedLabelAndText(content);
    const isDelegatedReply = Boolean(delegated && delegated.kind === 'reply');
    const cls = isDelegatedReply ? 'assistant delegated-reply' : 'user';
    const wrap = appendBlock(container, cls, delegated ? delegated.label : 'You', delegated ? delegated.text : content, actions, container, null, null, timestampMs, isDelegatedReply, delegated ? null : userTextRenderer(container, content));
    if (isDelegatedReply) delegateView.registerDelegatedReplyBubble(container, message.queueId, wrap);
    return;
  }
  if (Array.isArray(content)) {
    for (const block of content) {
      if (block.type === 'tool_result') {
        // Patches the row appendToolCallRow already built for the matching
        // tool_use (correlated via the Anthropic tool_use_id join key) -
        // merges into one line instead of appending a second "Tool: Result"
        // block, per the Trajectory-style redesign.
        const resultText = flattenToolResult(block.content);
        const isError = Boolean(block.is_error);
        // Same live-vs-historical reasoning as appendToolCallRow's
        // startedAtMs - Date.now() only means something for a result that's
        // really arriving right now.
        const resultAtMs = toolOpts.historical ? timestampMs : Date.now();
        const record = completeToolCallRecord(container, block.tool_use_id, { resultText, isError, resultAtMs });
        if (record) {
          updateToolCallRow(record);
        } else {
          // No matching tool_use here (see appendOrphanResultRow). Retain
          // the result text/error, not just a placeholder, so a later
          // "Load earlier history" merge can retroactively complete this
          // record instead of leaving a permanently-pending orphan.
          const parent = getOrOpenGroup(container).inner;
          const orphanRow = appendOrphanResultRow(container, block, parent);
          recordOrphanResult(container, block.tool_use_id, { resultText, isError, resultAtMs, rowEl: orphanRow });
        }
        toolOpts.onToolResultArrived?.(container, block.tool_use_id);
      } else if (block.type === 'text') {
        closeGroup(container);
        const delegated = delegateView.delegatedLabelAndText(block.text);
        const isDelegatedReply = Boolean(delegated && delegated.kind === 'reply');
        const cls = isDelegatedReply ? 'assistant delegated-reply' : 'user';
        const wrap = appendBlock(container, cls, delegated ? delegated.label : 'You', delegated ? delegated.text : block.text, [], container, null, null, timestampMs, isDelegatedReply, delegated ? null : userTextRenderer(container, block.text));
        if (isDelegatedReply) delegateView.registerDelegatedReplyBubble(container, message.queueId, wrap);
      }
    }
  }
}

function flattenToolResult(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => (c.type === 'text' ? c.text : JSON.stringify(c)))
      .join('\n');
  }
  return JSON.stringify(content);
}

function renderResult(container, message, timestampMs = null) {
  closeGroup(container); // the turn is over - nothing can extend the run anymore
  if (message.subtype === 'success') return; // state pill already shows idle/running
  appendBlock(container, 'error', 'Turn Error', message.error || 'unknown error', [], container, null, null, timestampMs);
}

// A run of consecutive tool call/result pairs, collapsed to one summary row
// ("3 tool calls: Bash → Read → Edit") instead of each pair getting its own
// top-level row. See module comment for when a group opens/closes.
function getOrOpenGroup(container, firedAtMs) {
  return openGroupByContainer.get(container) || openGroup(container, firedAtMs);
}

function openGroup(container, firedAtMs = null) {
  if (autoCollapsePreviousGroup) {
    const existing = groupsByContainer.get(container) || [];
    const previous = existing[existing.length - 1];
    // dataset.keepOpen means a chart-bar click just expanded this group to
    // show the caller something - skip the auto-fold while it's set, or a
    // tool call landing a beat later would yank the group shut mid-click
    // (and could leave positionHighlights measuring a zero-height node).
    if (previous && previous.expanded && !previous.wrap.dataset.keepOpen) setGroupExpanded(previous, false);
  }

  const wasAtBottom = isScrolledToBottom(container);

  const wrap = document.createElement('div');
  wrap.className = 'msg group collapsible';
  wrap.setAttribute('role', 'button');
  wrap.tabIndex = 0;
  wrap.setAttribute('aria-expanded', 'true');
  const roleRow = document.createElement('div');
  roleRow.className = 'role';
  const roleText = document.createElement('span');
  roleText.className = 'role-text';
  const usageMetaText = document.createElement('span');
  // group-usage-meta carries the margin-left: auto that pins the trailing
  // cost/tokens + fired-at cluster to the row's right edge as one unit;
  // .group-time has no margin of its own so it just sits adjacent instead
  // of both fighting over the same auto-margin space.
  usageMetaText.className = 'usage-meta group-usage-meta';
  const timeText = document.createElement('span');
  timeText.className = 'group-time';
  roleRow.append(roleText, usageMetaText, timeText);
  const inner = document.createElement('div');
  inner.className = 'group-body';
  wrap.append(roleRow, inner);
  container.append(wrap);
  if (wasAtBottom) container.scrollTop = container.scrollHeight;

  // Sums every tool call's usage into one figure, visible collapsed or
  // expanded, so "what did this run cost" needs no opening. Deduped by
  // object identity (countedUsageInfos): one assistant message can emit
  // several tool_use blocks sharing a single usage figure, and counting it
  // per block would inflate the sum by however many calls it made.
  const group = {
    wrap, inner, roleText, usageMetaText, timeText, calls: [], callsById: new Map(), expanded: true,
    usage: { costUsd: 0, inputTokens: 0, outputTokens: 0 },
    countedUsageInfos: new Set(),
    container, firedAtMs, // when the run started - set once at creation, never touched by later calls joining the same group
  };
  wrap.classList.add('expanded'); // groups open by default
  wrap._group = group; // lets updateToolCallRow reach the group from a row
  wrap.addEventListener('click', () => setGroupExpanded(group, !group.expanded));
  wrap.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    if (e.target && e.target !== wrap && e.target.closest?.('.tool-row')) return;
    e.preventDefault();
    setGroupExpanded(group, !group.expanded);
  });

  openGroupByContainer.set(container, group);
  const list = groupsByContainer.get(container) || [];
  list.push(group);
  groupsByContainer.set(container, list);
  return group;
}

function closeGroup(container) {
  openGroupByContainer.delete(container);
}

// Opens (or reuses) the container's current group and returns the DOM node
// its row should render into instead of the top-level container. firedAtMs
// only takes effect for a *new* group - joining an already-open one never
// overwrites its start time.
function addToolCallToGroup(container, block, usageInfo, firedAtMs) {
  const group = getOrOpenGroup(container, firedAtMs);
  const call = { id: block.id, name: block.name, brief: briefForHeader(block.name, block.input), hint: '' };
  group.calls.push(call);
  group.callsById.set(block.id, call);
  if (usageInfo && !group.countedUsageInfos.has(usageInfo)) {
    group.countedUsageInfos.add(usageInfo);
    group.usage.costUsd += usageInfo.costUsd;
    group.usage.inputTokens += usageInfo.inputTokens;
    group.usage.outputTokens += usageInfo.outputTokens;
  }
  renderGroupSummary(group);
  return group.inner;
}

// Rebuilds the group's summary line with each tool name in its own colored
// span (same [data-tool-kind] scheme as an individual tool block) - a group
// mixing tool kinds (e.g. Bash + Read + Edit) needs per-name color, a single
// color for the whole row can't carry that.
function renderGroupSummary(group) {
  group.roleText.textContent = '';
  const appendName = (name) => {
    const span = document.createElement('span');
    span.className = 'group-tool-name';
    span.dataset.toolKind = classifyTool(name);
    span.textContent = name;
    group.roleText.append(span);
  };
  if (group.calls.length <= GROUP_DETAIL_MAX_CALLS) {
    // Few calls: spell out each one (name, target, result hint) so the
    // folded row already says what was done.
    group.calls.forEach((call, i) => {
      if (i > 0) group.roleText.append(document.createTextNode(' → '));
      appendName(call.name);
      const detail = [call.brief, call.hint && `(${call.hint})`].filter(Boolean).join(' ');
      if (detail) group.roleText.append(document.createTextNode(` ${detail}`));
    });
  } else {
    // Many calls: per-tool counts, in first-seen order.
    const counts = new Map();
    for (const call of group.calls) counts.set(call.name, (counts.get(call.name) || 0) + 1);
    [...counts].forEach(([name, n], i) => {
      if (i > 0) group.roleText.append(document.createTextNode(' · '));
      appendName(name);
      group.roleText.append(document.createTextNode(` ×${n}`));
    });
  }
  // Blank until the first priced tool call lands (most groups' first call
  // is a real API turn, but nothing guarantees it) - showing "$0.00, 0 in,
  // 0 out" in that gap would read as a real (if boring) number rather than
  // "nothing counted yet".
  const hasUsage = group.usage.costUsd > 0 || group.usage.inputTokens > 0 || group.usage.outputTokens > 0;
  group.usageMetaText.textContent = hasUsage ? formatUsageInline(group.usage) : '';
  // Its own span, not appended into roleText - sits dim/small/right-aligned
  // regardless of roleText's own hover/expanded state or how long the
  // tool-name list runs. Always shown, expanded or not.
  group.timeText.textContent = group.firedAtMs != null ? formatClock(group.firedAtMs) : '';
}

function setGroupExpanded(group, expanded) {
  group.expanded = expanded;
  group.wrap.classList.toggle('expanded', expanded);
  group.wrap.setAttribute('aria-expanded', expanded ? 'true' : 'false');
  renderGroupSummary(group);
}

// Long transcript diffs start collapsed so they don't push the rest of
// the transcript off screen.
const DIFF_COLLAPSE_THRESHOLD = 40;

export function renderBody(body, content, hint = null, markdown = false) {
  if (content && typeof content === 'object' && Array.isArray(content.lines)) {
    body.className = 'body';
    body.textContent = '';
    renderDiffLines(body, content.lines, content.lang, content.onLineSelect);
    return;
  }
  if (content && typeof content === 'object' && typeof content.code === 'string') {
    body.className = 'body';
    body.textContent = '';
    renderCodeBlock(body, content.header, content.code, content.lang);
    return;
  }
  // Markdown path ignores `hint` - nothing calls this with both today, and
  // mixing the two would need the markdown fragment squeezed into
  // .body-content's flex row instead of owning the whole body element.
  if (markdown && typeof content === 'string') {
    body.className = 'body markdown-body';
    body.textContent = '';
    body.append(renderMarkdown(content));
    return;
  }
  if (hint) {
    body.className = 'body with-hint';
    body.textContent = '';
    const contentSpan = document.createElement('span');
    contentSpan.className = 'body-content';
    contentSpan.textContent = content ?? '';
    const hintSpan = document.createElement('span');
    hintSpan.className = 'expand-hint';
    hintSpan.textContent = hint;
    body.append(contentSpan, hintSpan);
    return;
  }
  body.className = 'body';
  body.textContent = content ?? '';
}

// Rows with a `lineNo` get a gutter + marker + text layout so CSS can tint
// the row; rows without one (header, `@@ edit N @@`, summary) render as
// plain divs. `lang` highlights each row independently, which can
// occasionally mis-highlight at a fragment's edge - an accepted tradeoff.
function renderDiffLines(body, lines, lang, onLineSelect) {
  const appendRows = (target) => lines.forEach((line, index) => {
    target.append(renderDiffRow(line, lang, onLineSelect && ((event) => onLineSelect(index, event))));
  });
  const diffLineCount = lines.filter((l) => l.lineNo != null).length;
  if (onLineSelect || diffLineCount <= DIFF_COLLAPSE_THRESHOLD) {
    appendRows(body);
    return;
  }

  const collapsedLabel = `▸ Show full diff (${diffLineCount} lines)`;
  const toggle = document.createElement('div');
  toggle.className = 'diff-collapse-toggle';
  toggle.textContent = collapsedLabel;
  toggle.setAttribute('role', 'button');
  toggle.tabIndex = 0;

  const diffWrap = document.createElement('div');
  diffWrap.hidden = true;
  appendRows(diffWrap);

  let expanded = false;
  const toggleExpanded = () => {
    expanded = !expanded;
    diffWrap.hidden = !expanded;
    toggle.textContent = expanded ? '▾ Hide full diff' : collapsedLabel;
  };
  toggle.addEventListener('click', toggleExpanded);
  toggle.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    toggleExpanded();
  });

  body.append(toggle, diffWrap);
}

function renderDiffRow(line, lang, onSelect) {
  const div = document.createElement('div');
  if (line.lineNo == null) {
    div.textContent = line.text;
    if (line.cls) div.className = line.cls;
    return div;
  }
  div.className = `diff-row ${line.cls}`;
  const gutter = document.createElement(onSelect ? 'button' : 'span');
  gutter.className = 'diff-gutter';
  gutter.textContent = String(line.lineNo);
  if (onSelect) {
    gutter.type = 'button';
    gutter.setAttribute('aria-label', `Select ${line.cls === 'diff-del' ? 'old' : 'new'} line ${line.lineNo}`);
    gutter.setAttribute('aria-pressed', 'false');
    gutter.addEventListener('click', onSelect);
  }
  const marker = document.createElement('span');
  marker.className = 'diff-marker';
  marker.textContent = line.cls === 'diff-add' ? '+' : line.cls === 'diff-del' ? '-' : ' ';
  const text = document.createElement('span');
  text.className = 'diff-text';
  const highlighted = highlightSource(line.text, lang);
  // Safe: highlightSource only ever returns Prism.highlight()'s output,
  // which HTML-escapes the source before tokenizing (see its own comment).
  if (highlighted != null) text.innerHTML = highlighted;
  else text.textContent = line.text;
  div.append(gutter, marker, text);
  return div;
}

// Write's full file content / Bash's command text - highlighted as one
// block rather than per-line, since (unlike Edit's fragments) this is
// always the whole string, so full-context tokenization is exact, no
// line-boundary caveat. `header`, when given, is the file_path/description
// shown as a dim line above the code.
function renderCodeBlock(body, header, code, lang) {
  if (header) {
    const h = document.createElement('div');
    h.className = 'diff-meta';
    h.textContent = header;
    body.append(h);
  }
  const pre = document.createElement('div');
  pre.className = 'code-block';
  const highlighted = highlightSource(code, lang);
  // Safe: see the same note on renderDiffRow's innerHTML above.
  if (highlighted != null) pre.innerHTML = highlighted;
  else pre.textContent = code;
  body.append(pre);
}

// `parent` is the DOM node the block is inserted into - defaults to
// `container`, but a grouped tool call/result passes a group's inner node
// instead. `container` always stays the scroll-position/registry reference
// regardless of where the block physically lands.

// If the last block in `container` is already the same kind of streamed
// assistant/thinking card, append `text` onto it and return true. Used
// while Grok is still mid-thought / mid-reply so we don't stack a new
// .msg per token.
function appendToLastStreamBlock(container, cls, text, markdown) {
  const last = container.lastElementChild;
  // A delegated-reply bubble carries both 'assistant' and 'delegated-reply'
  // (see the isDelegatedReply branches above) - excluded here so a genuine
  // assistant block streamed right after one doesn't get merged into it.
  if (!last || !last.classList.contains('msg') || !last.classList.contains(cls) || last.classList.contains('delegated-reply')) return false;
  const body = last.querySelector('.body');
  if (!body) return false;
  if (markdown) {
    const prev = Object.prototype.hasOwnProperty.call(body.dataset, 'rawText')
      ? body.dataset.rawText
      : (body.textContent ?? '');
    if (!fenceTrackerByBody.has(body)) fenceTrackerByBody.set(body, createFenceTracker());
    const next = joinStreamText(prev, text, fenceTrackerByBody.get(body));
    body.dataset.rawText = next;
    // Only the just-arrived delta is checked for a fence delimiter (not the
    // whole accumulated `next`), so this stays O(chunk) instead of O(total)
    // per chunk on a long reply.
    const forceNow = text.includes('```') || text.includes('~~~');
    scheduleMarkdownRender(container, body, next, forceNow);
    return true;
  }
  const wasAtBottom = isScrolledToBottom(container);
  if (!fenceTrackerByBody.has(body)) fenceTrackerByBody.set(body, createFenceTracker());
  body.textContent = joinStreamText(body.textContent ?? '', text, fenceTrackerByBody.get(body));
  if (wasAtBottom) container.scrollTop = container.scrollHeight;
  return true;
}

function appendBlock(container, cls, roleLabel, text, actions = [], parent = container, hint = null, meta = null, timestampMs = null, markdown = false, renderText = null) {
  const wasAtBottom = isScrolledToBottom(container);

  const wrap = document.createElement('div');
  wrap.className = `msg ${cls}`;

  const roleRow = document.createElement('div');
  roleRow.className = 'role';
  const roleText = document.createElement('span');
  roleText.textContent = roleLabel;
  roleRow.append(roleText);
  if (meta) {
    const metaSpan = document.createElement('span');
    metaSpan.className = 'usage-meta';
    metaSpan.textContent = meta;
    roleRow.append(metaSpan);
  }
  // Always rendered (not gated behind the setting here) so toggling
  // "show timestamps" in Settings is instant and retroactive across the
  // whole transcript - it's the container's .show-timestamps class
  // (index.html) that actually controls visibility, not this element's
  // presence. Hidden by default via that same CSS rule.
  if (timestampMs != null) {
    const timeSpan = document.createElement('span');
    timeSpan.className = 'msg-time';
    timeSpan.textContent = formatClock(timestampMs);
    timeSpan.title = new Date(timestampMs).toLocaleString();
    roleRow.append(timeSpan);
  }
  for (const action of actions) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'msg-action';
    btn.textContent = action.label;
    if (action.title) btn.title = action.title;
    btn.addEventListener('click', (e) => {
      e.stopPropagation(); // don't also trigger the enclosing group's own toggle, if this block happens to be inside one
      action.onClick();
    });
    roleRow.append(btn);
  }

  const body = document.createElement('div');
  body.className = 'body';
  if (renderText) renderText(body);
  else renderBody(body, text, hint, markdown);
  // Live Grok text chunks re-render markdown from this raw string (see
  // appendToLastStreamBlock). Without it, later tokens would be joined
  // onto the already-rendered visible text and lose the source form.
  if (markdown && typeof text === 'string') body.dataset.rawText = text;

  wrap.append(roleRow, body);
  parent.append(wrap);

  if (wasAtBottom) container.scrollTop = container.scrollHeight;
  return wrap;
}

// Exported for app.js's compose-resize handle: shrinking/growing #stream
// (via the compose box's height) doesn't touch its scrollTop on its own,
// so a reader anchored to the bottom needs re-pinning after each resize
// step the same way a new message re-pins it here.
export function isScrolledToBottom(container) {
  return container.scrollHeight - container.scrollTop - container.clientHeight < 48;
}
