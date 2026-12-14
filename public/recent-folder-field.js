// Recent-folders combobox for a plain text input: a history button and an
// ArrowUp list fed by GET /api/autopilot-folders, with the same keyboard and
// greyed-missing behaviour as the Superagent New job dialog's Primary folder
// (public/superagent-view.js). That dialog still carries its own copy of this
// wiring; moving it onto this module is a backlog follow-up.
import { nextRecentIndex, opensRecentList, primaryBrowseStart } from '/superagent-new-job.js';

const ICON = '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7"/><path d="M3 4v5h5"/><path d="M12 7v5l3 2"/></svg>';

let instances = 0;

// `anchor` is the positioned wrapper (`.sa-recent-anchor`) the list is
// appended to; `buttonParent` is the row the history button goes into (default:
// right after `input`). Returns { load, browseStart, close }.
export function attachRecentFolders({ input, anchor, buttonParent = null, fetchFolders = null }) {
  const id = `recentFolders${++instances}`;
  let folders = [];
  let status = 'idle';
  let open = false;
  let index = -1;
  let ticket = 0;

  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-autocomplete', 'none');
  input.setAttribute('aria-controls', id);
  input.setAttribute('aria-expanded', 'false');

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn sa-recent-btn';
  btn.innerHTML = ICON;
  btn.title = 'Recent folders';
  btn.setAttribute('aria-label', 'Recent folders');
  btn.setAttribute('aria-haspopup', 'listbox');
  btn.setAttribute('aria-controls', id);
  btn.setAttribute('aria-expanded', 'false');
  btn.addEventListener('mousedown', (e) => e.preventDefault());
  btn.addEventListener('click', () => toggle());
  if (buttonParent) buttonParent.append(btn);
  else input.after(btn);

  const list = document.createElement('ul');
  list.className = 'sa-recent-list';
  list.id = id;
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', 'Recent folders');
  list.hidden = true;
  list.addEventListener('mousedown', (e) => e.preventDefault());
  list.addEventListener('click', (e) => {
    const li = e.target.closest?.('li[data-index]');
    if (!li) return;
    const i = Number(li.dataset.index);
    if (folders[i]?.exists === true) pick(i);
  });
  anchor.append(list);

  function render() {
    list.textContent = '';
    if (folders.length === 0) {
      const li = document.createElement('li');
      li.className = 'sa-recent-empty';
      li.textContent = status === 'loading' ? 'Loading recent folders…'
        : status === 'failed' ? 'Recent folders could not be loaded'
          : 'No recent folders';
      li.setAttribute('role', 'option');
      li.setAttribute('aria-disabled', 'true');
      list.append(li);
    } else {
      folders.forEach((folder, i) => {
        const li = document.createElement('li');
        if (!folder.exists) li.className = 'sa-recent-gone';
        li.textContent = folder.path;
        li.id = `${id}-${i}`;
        li.dataset.index = String(i);
        li.setAttribute('role', 'option');
        li.title = folder.exists ? folder.path : `${folder.path} no longer exists`;
        if (!folder.exists) li.setAttribute('aria-disabled', 'true');
        list.append(li);
      });
    }
    highlight(index);
  }

  function highlight(i) {
    index = i;
    let active = null;
    for (const li of list.querySelectorAll('li[data-index]')) {
      const on = Number(li.dataset.index) === i;
      li.classList.toggle('sa-recent-active', on);
      li.setAttribute('aria-selected', on ? 'true' : 'false');
      if (on) active = li;
    }
    if (active) {
      input.setAttribute('aria-activedescendant', active.id);
      active.scrollIntoView?.({ block: 'nearest' });
    } else {
      input.removeAttribute('aria-activedescendant');
    }
  }

  function openList() {
    render();
    highlight(nextRecentIndex(folders, -1, 1));
    list.hidden = false;
    open = true;
    input.setAttribute('aria-expanded', 'true');
    btn.setAttribute('aria-expanded', 'true');
    list.scrollIntoView?.({ block: 'nearest' });
  }

  function close() {
    list.hidden = true;
    open = false;
    input.setAttribute('aria-expanded', 'false');
    btn.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
    index = -1;
  }

  function toggle() {
    if (open) {
      close();
    } else {
      openList();
      input.focus();
    }
  }

  function pick(i) {
    input.value = folders[i].path;
    close();
    input.focus();
    const end = input.value.length;
    input.setSelectionRange(end, end);
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  input.addEventListener('keydown', (e) => {
    if (!open) {
      if (opensRecentList({
        key: e.key,
        value: input.value,
        selectionStart: input.selectionStart,
        selectionEnd: input.selectionEnd,
        altKey: e.altKey,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        shiftKey: e.shiftKey,
      })) {
        e.preventDefault();
        openList();
      }
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      highlight(nextRecentIndex(folders, index, e.key === 'ArrowDown' ? 1 : -1));
    } else if (e.key === 'Enter') {
      // Enter must not submit the form while the list is open.
      e.preventDefault();
      if (index >= 0) pick(index);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  });
  input.addEventListener('blur', () => close());

  // Esc on a <dialog> fires `cancel` before the key reaches the input; the
  // first Esc only closes the list.
  const dialog = input.closest('dialog');
  if (dialog) {
    dialog.addEventListener('cancel', (e) => {
      if (open) {
        e.preventDefault();
        close();
      }
    });
    dialog.addEventListener('close', () => close());
    dialog.addEventListener('pointerdown', (e) => {
      if (open && !list.contains(e.target) && !btn.contains(e.target) && e.target !== input) close();
    });
  }

  async function load() {
    const mine = ++ticket;
    status = 'loading';
    if (folders.length === 0 && open) render();
    try {
      const next = fetchFolders
        ? await fetchFolders()
        : await fetch('/api/autopilot-folders').then(async (res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return (await res.json()).folders;
        });
      if (mine !== ticket) return;
      folders = Array.isArray(next) ? next : [];
      status = 'ready';
    } catch {
      if (mine !== ticket) return;
      folders = [];
      status = 'failed';
    }
    if (open) {
      render();
      if (index < 0) highlight(nextRecentIndex(folders, -1, 1));
    }
  }

  return {
    load,
    close,
    browseStart: () => primaryBrowseStart(folders, input.value.trim()),
  };
}
