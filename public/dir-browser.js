// "Browse" button for the launcher's cwd field. Browsers don't expose real
// filesystem paths from <input type=file>, so this drives GET /api/browse
// (server-side directory listing) instead - see the comment on
// listDirectory() in src/session-launcher.js.

export function initDirBrowser({ modal, pathLabel, list, upButton, selectButton, cancelButton, onSelect }) {
  let currentPath = null;
  let loadGen = 0;
  let loadAbort = null;
  // Per-open override: settings.js's "+ Add folder" reuses this same modal
  // instance instead of standing up a second one, so open() can hand it a
  // one-off callback. Falls back to the constructor's onSelect (the cwd
  // launcher's use) when no override is given.
  let activeOnSelect = onSelect;

  function cancelPending() {
    loadGen++;
    loadAbort?.abort();
    loadAbort = null;
  }

  async function load(path) {
    const myGen = ++loadGen;
    loadAbort?.abort();
    const controller = new AbortController();
    loadAbort = controller;
    if (selectButton) selectButton.disabled = true;
    try {
      const res = await fetch(`/api/browse?path=${encodeURIComponent(path || '')}`, {
        signal: controller.signal,
      });
      if (myGen !== loadGen) return;
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        if (myGen !== loadGen) return;
        globalThis.alert?.(`could not browse: ${err.error || res.statusText}`);
        return;
      }
      const data = await res.json();
      if (myGen !== loadGen) return;
      currentPath = data.path;
      pathLabel.textContent = data.path;
      upButton.disabled = !data.parent;
      upButton.dataset.parent = data.parent || '';

      list.innerHTML = '';
      for (const entry of data.entries) {
        const li = document.createElement('li');
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = entry.name;
        btn.addEventListener('click', () => load(entry.path));
        li.append(btn);
        list.append(li);
      }
    } catch (err) {
      if (myGen !== loadGen || err?.name === 'AbortError') return;
      globalThis.alert?.(`could not browse: ${(err && err.message) || err}`);
    } finally {
      if (loadAbort === controller) loadAbort = null;
      if (myGen === loadGen && selectButton) selectButton.disabled = !currentPath;
    }
  }

  upButton.addEventListener('click', () => {
    if (upButton.dataset.parent) load(upButton.dataset.parent);
  });
  selectButton?.addEventListener('click', () => {
    if (currentPath) activeOnSelect(currentPath);
    close();
  });
  cancelButton.addEventListener('click', close);
  modal.addEventListener?.('close', cancelPending);

  function open(startPath, onSelectOverride) {
    activeOnSelect = onSelectOverride || onSelect;
    currentPath = '';
    list.innerHTML = '';
    if (selectButton) selectButton.disabled = true;
    if (!modal.open) modal.showModal();
    load(startPath || '');
  }
  function close() {
    cancelPending();
    if (modal.open) modal.close();
  }

  return { open, close };
}
