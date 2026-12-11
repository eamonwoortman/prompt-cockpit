const DISPLAY_CHARS = 256 * 1024;
const POLL_MS = 300;
const PROVIDER_LABELS = new Map([['claude', 'Claude'], ['codex', 'Codex'], ['grok', 'Grok'], ['antigravity', 'Antigravity']]);

export function initTerminalPanel() {
  const toggle = document.getElementById('terminalToggle');
  const panel = document.getElementById('terminalPanel');
  const sidebar = document.getElementById('detailPane');
  const viewSelector = document.getElementById('sidePaneView');
  const output = document.getElementById('terminalOutput');
  const status = document.getElementById('terminalStatus');
  const notice = document.getElementById('terminalNotice');
  const source = document.getElementById('terminalSource');
  const older = document.getElementById('terminalOlder');
  const latest = document.getElementById('terminalLatest');
  let session;
  let request;
  let timer;
  let chunks = [];
  let following = true;
  let hasOlder = false;

  function stop() {
    clearTimeout(timer);
    request?.abort();
    request = undefined;
  }

  function show(visible) {
    stop();
    panel.hidden = !visible;
    sidebar.classList.toggle('terminal-mode', visible);
    toggle.classList.toggle('on', visible);
    toggle.setAttribute('aria-pressed', String(visible));
    chunks = [];
    hasOlder = false;
    output.textContent = '';
    status.textContent = '';
    notice.hidden = true;
    older.disabled = true;
    following = true;
    if (visible) void load();
  }

  async function load({ before } = {}) {
    stop();
    const controller = new AbortController();
    request = controller;
    const query = new URLSearchParams();
    if (before !== undefined) query.set('before', before);
    else if (following && chunks.length) query.set('after', chunks.at(-1).seq);
    if (before !== undefined) older.disabled = true;
    let delay = POLL_MS;
    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(session.id)}/terminal?${query}`, {
        headers: { authorization: `Bearer ${session.token}` },
        signal: controller.signal,
      });
      if (!response.ok) {
        if (response.status === 401 || response.status === 404) {
          if (request === controller) show(false);
          return;
        }
        throw new Error('Terminal request failed');
      }
      const page = await response.json();
      if (request !== controller) return;
      if (query.has('after')) {
        chunks.push(...page.chunks);
        let length = chunks.reduce((sum, chunk) => sum + chunk.text.length, 0);
        while (length > DISPLAY_CHARS && chunks.length > 1) {
          length -= chunks.shift().text.length;
          hasOlder = true;
        }
      } else if (page.chunks.length || before === undefined) {
        chunks = page.chunks;
        hasOlder = page.older;
      } else {
        hasOlder = false;
      }
      if (!query.has('after') || page.chunks.length) {
        const position = output.scrollTop;
        const atBottom = output.scrollHeight - output.clientHeight - position < 24;
        output.textContent = chunks.map((chunk) => chunk.text).join('');
        output.scrollTop = following && (!query.has('after') || atBottom)
          ? output.scrollHeight
          : query.has('after') ? position : 0;
      }
      status.textContent = page.running.length
        ? `Running · ${page.running.join(', ')}`
        : chunks.length ? 'Idle' : 'Waiting for command output';
      notice.hidden = page.dropped === 0;
      if (page.more) delay = 0;
    } catch {
      if (request !== controller) return;
      status.textContent = 'Terminal output unavailable';
      delay = 1000;
    } finally {
      if (request === controller) {
        request = undefined;
        older.disabled = !hasOlder || !chunks.length;
        if (following) timer = setTimeout(load, delay);
      }
    }
  }

  toggle.addEventListener('click', () => show(panel.hidden));
  older.addEventListener('click', () => {
    if (!chunks.length) return;
    following = false;
    void load({ before: chunks[0].seq });
  });
  latest.addEventListener('click', () => show(true));

  return {
    showDetails() {
      if (!panel.hidden) show(false);
    },
    setSession(id, token, provider) {
      const providerLabel = PROVIDER_LABELS.get(provider);
      const available = Boolean(id && token && providerLabel);
      if (available && session?.id === id && session.token === token) return;
      show(false);
      session = available ? { id, token } : undefined;
      viewSelector.hidden = !available;
      source.textContent = available
        ? `Output reported by ${providerLabel}. Shell filters may hide earlier output.`
        : '';
    },
  };
}
