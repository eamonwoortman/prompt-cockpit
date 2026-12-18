// Drag-and-drop and paste onto the compose box, inserting an `@path`
// reference at the caret. The browser can't expose a dropped file's real
// path, so a drop first tries to resolve the basename inside cwd via the same
// file-suggestions search `@`-autocomplete uses; anything that doesn't
// resolve (and every pasted screenshot) is uploaded into the project's
// .claude/cockpit-uploads/ (see src/uploads.js) and referenced from there.
export function initDropTarget({ textarea, getSessionId, getSessionToken }) {
  textarea.addEventListener('dragover', (event) => {
    event.preventDefault(); // required for 'drop' to fire at all
    event.dataTransfer.dropEffect = 'copy';
    textarea.classList.add('drag-over');
  });
  textarea.addEventListener('dragleave', () => textarea.classList.remove('drag-over'));
  textarea.addEventListener('drop', (event) => {
    event.preventDefault();
    textarea.classList.remove('drag-over');
    const files = [...(event.dataTransfer?.files || [])];
    if (files.length === 0) return;
    handleFiles(files, { tryResolve: true });
  });

  // Pasted files/screenshots only: plain-text pastes fall through untouched.
  textarea.addEventListener('paste', (event) => {
    const files = [...(event.clipboardData?.files || [])];
    if (files.length === 0) return;
    // A clipboard carrying text too (a spreadsheet cell, rich text with an
    // image) is a text paste first - don't swallow it.
    if (event.clipboardData?.getData('text/plain')) return;
    event.preventDefault();
    handleFiles(files, { tryResolve: false }); // clipboard names ("image.png") are never real cwd paths
  });

  async function handleFiles(files, { tryResolve }) {
    const id = getSessionId();
    const token = getSessionToken();
    if (!id) return;
    for (const file of files) {
      if (getSessionId() !== id) return;
      // eslint-disable-next-line no-await-in-loop -- sequential so each
      // insertion's caret position is known before the next one starts.
      await insertOne(id, token, file, tryResolve);
    }
    if (getSessionId() === id) textarea.focus();
  }

  async function insertOne(sessionId, sessionToken, file, tryResolve) {
    const name = file.name || 'image.png';
    const pos = textarea.selectionStart;
    const before = textarea.value.slice(0, pos);
    const after = textarea.value.slice(pos);
    // Bare name first - immediate feedback, no round trip yet.
    textarea.value = `${before}${name} ${after}`;
    const initialCaret = pos + name.length + 1;
    textarea.setSelectionRange(initialCaret, initialCaret);

    const resolved = (tryResolve && (await resolve(sessionId, sessionToken, file, name)))
      || (getSessionId() === sessionId && (await upload(sessionId, sessionToken, file, name)));
    if (!resolved || getSessionId() !== sessionId) return; // neither resolved nor uploaded, or session switched

    // Replace exactly the span this drop inserted (`name` plus its
    // trailing space), not a blind string search - the textarea may have
    // been edited between the insert above and this resolving, and a
    // naive replace could hit an unrelated later occurrence of `name`.
    const current = textarea.value;
    const spanStart = pos;
    const spanEnd = pos + name.length + 1;
    if (current.slice(spanStart, spanEnd) !== `${name} `) return; // edited since - leave it alone
    const prevStart = textarea.selectionStart;
    const prevEnd = textarea.selectionEnd ?? prevStart;
    const token = `@${resolved} `;
    const delta = token.length - (spanEnd - spanStart);
    const adjust = (p) => (p <= spanStart ? p : p >= spanEnd ? p + delta : spanStart + token.length);
    textarea.value = current.slice(0, spanStart) + token + current.slice(spanEnd);
    textarea.setSelectionRange(adjust(prevStart), adjust(prevEnd));
  }

  // Reuses the exact endpoint `@`-autocomplete calls (file-picker.js) -
  // same cwd-glob fallback, same substring match. Only resolves when the
  // basename is unambiguous and the project file is the same size as the
  // dropped one: a same-named but different file (an external image.png vs.
  // the project's own) is uploaded instead of silently swapped.
  async function resolve(sessionId, sessionToken, file, name) {
    try {
      const res = await fetch(`/api/sessions/${sessionId}/file-suggestions?q=${encodeURIComponent(name)}`, {
        headers: { authorization: `Bearer ${sessionToken}` },
      });
      if (!res.ok || getSessionId() !== sessionId) return null;
      const items = await res.json(); // [{ path, source }, ...] - see sdk-adapter.js's fileSuggestions
      // Cross-platform basename: `path` came from Node's path.relative(),
      // which uses `\` on Windows - splitting on `/` alone (the old code)
      // only worked for files directly in cwd's root there.
      const exact = items.filter((item) => item.path.split(/[\\/]/).pop() === name);
      if (exact.length !== 1 || getSessionId() !== sessionId) return null;
      const sizeRes = await fetch(`/api/sessions/${sessionId}/file-size?path=${encodeURIComponent(exact[0].path)}`, {
        headers: { authorization: `Bearer ${sessionToken}` },
      });
      if (!sizeRes.ok || getSessionId() !== sessionId) return null;
      return (await sizeRes.json()).size === file.size ? exact[0].path : null;
    } catch {
      return null;
    }
  }

  // Saves the file's bytes under cwd and returns the cwd-relative path, or
  // null on any failure (too large, network, server error).
  async function upload(sessionId, sessionToken, file, name) {
    try {
      const res = await fetch(`/api/sessions/${sessionId}/upload?name=${encodeURIComponent(name)}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${sessionToken}`, 'content-type': 'application/octet-stream' },
        body: file,
      });
      if (!res.ok) return null;
      return (await res.json()).path;
    } catch {
      return null;
    }
  }
}
