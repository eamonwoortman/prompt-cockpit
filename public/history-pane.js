// Read-only transcript viewer for any session, live or past. Reuses
// stream-view.js's renderMessage so tool-call rows come free, but needs
// its own docked detail pane for clicks to land in (like the live
// #stream/#detailPane pair in app.js). tool-call-store.js's WeakMap
// keying keeps this modal isolated from whatever's showing in #stream.
import { renderMessage, resetStreamView } from '/stream-view.js';
import { initDetailPane } from '/detail-pane.js';

export function initHistoryPane({ modal, body, closeButton, titleEl, exportButton }) {
  const detailPane = initDetailPane({
    panel: document.getElementById('historyDetailPane'),
    headerLabel: document.getElementById('historyDetailPaneLabel'),
    followLiveBtn: document.getElementById('historyDetailPaneFollowLiveBtn'),
    tabButtons: [...modal.querySelectorAll('#historyDetailPane .detail-tab')],
    body: document.getElementById('historyDetailPaneBody'),
  });

  let openGen = 0;
  let openAbort = null;
  let currentExport = null;

  function renderError(message) {
    const wrap = document.createElement('span');
    wrap.className = 'msg error';
    const bodyText = document.createElement('span');
    bodyText.className = 'body';
    bodyText.textContent = message;
    wrap.append(bodyText);
    body.replaceChildren(wrap);
  }

  function setExportTarget(target) {
    currentExport = target;
    if (exportButton) exportButton.disabled = !target;
  }

  if (exportButton) {
    exportButton.disabled = true;
    exportButton.addEventListener('click', async (event) => {
      event.preventDefault();
      const target = currentExport;
      if (!target) return;
      const qs = new URLSearchParams({ cwd: target.cwd, provider: target.provider });
      if (target.subscription) qs.set('subscription', target.subscription);
      const url = `/api/history/${encodeURIComponent(target.sessionId)}/markdown?${qs}`;
      exportButton.disabled = true;
      try {
        const res = await fetch(url);
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          throw new Error(err.error || res.statusText);
        }
        const blob = await res.blob();
        const disposition = res.headers?.get?.('content-disposition') || '';
        const match = /filename="([^"]+)"/.exec(disposition);
        const filename = match ? match[1] : `session-${target.sessionId}.md`;
        const objectUrl = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = objectUrl;
        link.download = filename;
        document.body.append(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
      } catch (err) {
        renderError(`Could not export transcript: ${String((err && err.message) || err)}`);
      } finally {
        exportButton.disabled = !currentExport;
      }
    });
  }

  closeButton.addEventListener('click', close);
  modal.addEventListener('click', (event) => {
    if (event.target === modal) close();
  });
  modal.addEventListener('close', () => {
    openGen++;
    openAbort?.abort();
    openAbort = null;
    setExportTarget(null);
    body.innerHTML = '';
    detailPane.reset(body);
  });

  function close() {
    openGen++;
    openAbort?.abort();
    openAbort = null;
    setExportTarget(null);
    if (modal.open) modal.close();
  }

  async function open({ sessionId, cwd, label, provider, assistantLabel, subscription }) {
    const myGen = ++openGen;
    openAbort?.abort();
    const controller = new AbortController();
    openAbort = controller;

    titleEl.textContent = label || sessionId;
    body.innerHTML = '<span class="tool-pending">Loading...</span>';
    detailPane.reset(body); // clear whatever the previously-viewed session (or a failed fetch) left showing before this one's data arrives
    if (!modal.open) modal.showModal();
    const trimmedCwd = typeof cwd === 'string' ? cwd.trim() : '';
    if (!trimmedCwd) {
      setExportTarget(null);
      openAbort = null;
      renderError('Could not load history: session has no recorded working directory');
      return;
    }
    const resolvedProvider = provider || 'claude';
    const qs = new URLSearchParams({ cwd: trimmedCwd, provider: resolvedProvider });
    if (subscription) qs.set('subscription', subscription);
    setExportTarget({ sessionId, cwd: trimmedCwd, provider: resolvedProvider, subscription });
    try {
      const res = await fetch(`/api/history/${encodeURIComponent(sessionId)}?${qs}`, { signal: controller.signal });
      if (myGen !== openGen) return;
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || res.statusText);
      const { messages } = await res.json();
      if (myGen !== openGen) return;
      body.innerHTML = '';
      resetStreamView(body);
      // No onRewindClick, no file checkpointing, turn numbering not reliable
      // here (not a live registry row) - these just suppress the rewind
      // button, which only shows for locally-echoed messages anyway.
      // onToolCallStarted is omitted too: this is one full history render,
      // not a live stream, so nothing should be "following" the last tool call.
      for (const message of messages) {
        renderMessage(body, message, {
          onRewindClick: null,
          hasFileCheckpointing: false,
          turnIndexUnreliable: true,
          assistantLabel: assistantLabel || provider || 'Assistant',
          historical: true, // a fetched transcript, not a live stream - see appendToolCallRow's historical branch
          onSelectToolCall: (container, id) => detailPane.selectToolCall(container, id),
        });
      }
      if (!messages.length) {
        const empty = document.createElement('span');
        empty.className = 'tool-pending';
        empty.textContent = '(empty transcript)';
        body.replaceChildren(empty);
      }
    } catch (err) {
      if (myGen !== openGen || err?.name === 'AbortError') return;
      // err.message is usually just a UUID (src/routes/history.js's error
      // field), but it's still server/SDK-originated text, not a literal -
      // build this via textContent rather than innerHTML like every other
      // error block (stream-view.js's appendBlock) instead of being the one
      // innerHTML-with-untrusted-text spot in the renderer.
      renderError(`Could not load history: ${String((err && err.message) || err)}`);
    } finally {
      if (openAbort === controller) openAbort = null;
    }
  }

  return { open, close };
}
