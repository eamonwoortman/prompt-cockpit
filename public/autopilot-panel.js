// The auto-pilot pane: a fixed overlay under the top bar with Pilots and Logs
// tabs, modelled on session-list-pane.js (measured `top`, header-button
// toggle, interval poll while open) rather than on the Settings modal - it is
// a monitoring surface you leave open, not a dialog you dismiss.
//
// The bell is deliberately NOT here: run history lives in the Logs tab and the
// bell holds actionable entries only (spec Decision 6), so they are two
// independent surfaces with two independent polls.
//
// Everything is built with createElement/textContent, never innerHTML: a pilot
// name, a gate command's captured stdout and a log reason are all strings this
// app did not author, and there is no CSP (backlog.md).
// Root-absolute specifiers are correct in every public/ module the browser
// loads, this one included; autopilot-format.js is the only exception, since
// it must stay import-free so Node can import it from tests/.
import { initResizablePanel } from '/resizable-panel.js';
import { nextRunAt } from '/autopilot-schedule.js';
import { AUTO_ALLOW_MODES } from '/permissions.js';
import { formatMoney } from '/superagent-format.js';
import {
  describeSchedule, describeOutcome, describeSpend,
  formatRelativeTime, formatDuration, stateBadge, squareKind, squareTitle, logEventBadge, groupLogsByDay,
} from '/autopilot-format.js';

const SCHEDULE = { nextRunAt };
const POLL_MS = 10_000;

export function initAutopilotPanel({
  panel, body, tabsEl, headerEl, toggleBtn, closeBtn, newBtn, spendEl,
  resizeHandle, initialWidth, onWidthChange, onEdit, onCreate, onOpenRun,
  providerLabel = (id) => id,
  now = () => Date.now(),
}) {
  let open = false;
  let tab = 'pilots';
  let pollTimer = null;
  let lastSnapshot = null;
  // History is only requested while the pane is open on Pilots; the closed-pane
  // badge poll gets none, so the last one is reused rather than dropping the
  // run strips every time a bare snapshot arrives.
  let lastHistory = null;
  let openMenu = null;
  // A poll that lands while a more-actions menu is open must not rebuild the
  // cards (that would close the menu under the user's hands); it is remembered
  // here and rendered once the menu closes.
  let renderDeferred = false;
  // Logs' own last-known cache, same reasoning as lastSnapshot above (the
  // best-effort-poll constraint): a failed or still-in-flight poll must
  // leave whatever entries are already on screen alone rather than wiping
  // them or flickering "Loading…" every 10s.
  let lastLogEntries = null;

  initResizablePanel({
    panel,
    handle: resizeHandle,
    minWidthPx: 360,
    initialWidth,
    onWidthChange,
    isNarrowLayout: () => window.matchMedia('(max-width: 900px)').matches,
  });

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function placeholder(text) {
    body.textContent = '';
    body.append(el('div', 'detail-pane-placeholder', text));
  }

  // Badge is kept fresh even while the pane is closed, so the header reflects
  // pilots enabled from another tab.
  function applyBadge(pilots, running) {
    const enabled = pilots.filter((p) => p.enabled).length;
    toggleBtn.textContent = running.length
      ? `🛫 Auto-pilot ${running.length}/${enabled}`
      : `🛫 Auto-pilot ${enabled}`;
    toggleBtn.title = running.length
      ? `${running.length} pilot run${running.length === 1 ? '' : 's'} in flight, ${enabled} enabled`
      : `${enabled} pilot${enabled === 1 ? '' : 's'} enabled`;
  }

  async function fetchSnapshot() {
    try {
      const wantHistory = open && tab === 'pilots';
      const res = await fetch(wantHistory ? '/api/autopilots?history=1' : '/api/autopilots');
      if (!res.ok) return lastSnapshot;
      const snapshot = await res.json();
      if (snapshot.history) lastHistory = snapshot.history;
      // A hand-edited autopilots.json can contain a null or malformed entry
      // (the server tolerates this in three places of its own - see
      // src/autopilot.js's pilots.filter((p) => p && p.id)); filter once here
      // so applyBadge/renderPilots/renderPilotRow never have to guard it.
      snapshot.pilots = (snapshot.pilots || []).filter((p) => p && p.id);
      lastSnapshot = snapshot;
      return lastSnapshot;
    } catch {
      // Best-effort: a failed poll leaves the last-known value showing rather
      // than replacing it with an alarming placeholder.
      return lastSnapshot;
    }
  }

  async function post(url, payload) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload || {}),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `${res.status}`);
    return data;
  }

  function closeMenu({ restoreFocus = false } = {}) {
    if (!openMenu) return;
    const { menu, button } = openMenu;
    openMenu = null;
    menu.hidden = true;
    button.setAttribute('aria-expanded', 'false');
    if (restoreFocus) button.focus();
    if (renderDeferred && open && tab === 'pilots' && lastSnapshot) renderPilots(lastSnapshot);
  }

  function buildMoreMenu(pilot, live, row) {
    const wrap = el('div', 'ap-more');
    const button = el('button', 'btn ap-more-btn', '⋯');
    button.type = 'button';
    button.setAttribute('aria-haspopup', 'menu');
    button.setAttribute('aria-expanded', 'false');
    button.setAttribute('aria-label', `More actions for ${pilot.name}`);
    button.dataset.focusKey = `${pilot.id}:more`;
    const menu = el('div', 'ap-menu');
    menu.setAttribute('role', 'menu');
    menu.hidden = true;

    const edit = el('button', 'ap-menuitem', 'Edit');
    edit.type = 'button';
    edit.setAttribute('role', 'menuitem');
    edit.title = 'Changes apply from the next firing; a run in flight keeps the model and mode it was created with.';
    edit.addEventListener('click', () => {
      closeMenu();
      onEdit?.(pilot);
    });

    const del = el('button', 'ap-menuitem danger', 'Delete');
    del.type = 'button';
    del.setAttribute('role', 'menuitem');
    del.title = 'Force-closes any live run first, then removes the pilot.';
    del.addEventListener('click', async () => {
      closeMenu({ restoreFocus: true });
      const warning = live
        ? `Delete "${pilot.name}"? Its running session will be force-closed first.`
        : `Delete "${pilot.name}"?`;
      if (!confirm(warning)) return;
      del.disabled = true;
      try {
        const res = await fetch(`/api/autopilots/${pilot.id}`, { method: 'DELETE' });
        if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `${res.status}`);
        await refresh();
      } catch (err) {
        showRowError(row, err);
        del.disabled = false;
      }
    });
    menu.append(edit, del);

    const items = [edit, del];
    function openIt() {
      if (openMenu && openMenu.menu !== menu) closeMenu();
      menu.hidden = false;
      button.setAttribute('aria-expanded', 'true');
      openMenu = { menu, button };
      edit.focus();
    }
    button.addEventListener('click', () => {
      if (openMenu?.menu === menu) closeMenu();
      else openIt();
    });
    button.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowDown' && openMenu?.menu !== menu) {
        event.preventDefault();
        openIt();
      }
    });
    menu.addEventListener('keydown', (event) => {
      const at = items.indexOf(document.activeElement);
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        items[(at + 1) % items.length].focus();
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        items[(at - 1 + items.length) % items.length].focus();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeMenu({ restoreFocus: true });
      } else if (event.key === 'Tab') {
        event.preventDefault();
        closeMenu({ restoreFocus: true });
      }
    });
    wrap.append(button, menu);
    return wrap;
  }

  function openLive(sessionId) {
    window.open(`/?attach=${encodeURIComponent(sessionId)}`, '_blank');
  }

  function buildStrip(pilot, live, at) {
    if (!lastHistory) return null;
    const runs = lastHistory[pilot.id]?.runs || [];
    if (!runs.length && !live) {
      const none = el('span', 'ap-none', 'No runs yet');
      none.title = describeOutcome(pilot, at);
      return none;
    }
    const strip = el('div', 'ap-strip');
    strip.setAttribute('role', 'list');
    strip.setAttribute('aria-label', `Last runs: ${describeOutcome(pilot, at)}`);
    const shown = live ? runs.slice(-11) : runs.slice(-12);
    shown.forEach((item, i) => {
      const title = squareTitle(item);
      const cls = `ap-sq ap-sq-${squareKind(item)}`;
      let sq;
      if (item.open) {
        sq = el('button', cls);
        sq.type = 'button';
        sq.addEventListener('click', () => {
          onOpenRun?.(item.open, `${pilot.name} · ${title.split(' · ')[0]}`);
        });
      } else {
        sq = el('span', `${cls} ap-sq-static`);
      }
      sq.setAttribute('role', 'listitem');
      sq.title = title;
      sq.setAttribute('aria-label', title);
      sq.dataset.focusKey = `${pilot.id}:sq${i}`;
      strip.append(sq);
    });
    if (live) {
      const blocked = !!live.blocked;
      const sq = el('button', `ap-sq ap-sq-${blocked ? 'warn' : 'running'}`);
      sq.type = 'button';
      sq.setAttribute('role', 'listitem');
      const title = blocked ? 'Running now · needs input' : 'Running now';
      sq.title = title;
      sq.setAttribute('aria-label', title);
      sq.dataset.focusKey = `${pilot.id}:sq${shown.length}`;
      sq.addEventListener('click', () => openLive(live.sessionId));
      strip.append(sq);
    }
    return strip;
  }

  function renderPilotCard(pilot, runningById, at) {
    const card = el('div', 'ap-card');
    card.dataset.pilotId = pilot.id;
    const live = runningById.get(pilot.id);
    const badge = stateBadge(pilot, live, at, SCHEDULE);
    if (live) card.classList.add(live.blocked ? 'needs-input' : 'running');
    else if (!pilot.enabled) card.classList.add('disabled');

    const top = el('div', 'ap-top');
    const sw = el('label', 'ap-switch');
    const input = el('input');
    input.type = 'checkbox';
    input.setAttribute('role', 'switch');
    input.setAttribute('aria-label', 'Enabled');
    input.checked = !!pilot.enabled;
    input.dataset.focusKey = `${pilot.id}:switch`;
    sw.title = pilot.enabled
      ? 'Stop scheduling this pilot. A run already in flight is left alone.'
      : 'Resume scheduling, and clear any failure back-off.';
    sw.append(input, el('span', 'ap-switch-track'));
    input.addEventListener('change', async () => {
      const want = input.checked;
      input.disabled = true;
      try {
        await post(`/api/autopilots/${pilot.id}/toggle`, { enabled: want });
        await refresh();
      } catch (err) {
        input.checked = !want;
        showRowError(card, err);
      } finally {
        input.disabled = false;
      }
    });
    const name = el('span', 'ap-name', pilot.name);
    name.title = pilot.name;
    const state = el('span', `sa-badge ap-state ap-state-${badge.kind}`, badge.text);
    state.title = badge.title;
    top.append(sw, name, state);
    card.append(top);

    const meta = el('div', 'ap-meta');
    meta.append(el('span', 'ap-schedule', describeSchedule(pilot)));
    const agent = [providerLabel(pilot.provider) || pilot.provider, pilot.model, pilot.effort].filter(Boolean).join(' / ');
    meta.append(el('span', 'ap-chip', agent));
    const unattended = AUTO_ALLOW_MODES.has(pilot.mode);
    const mode = el('span', `ap-chip${unattended ? ' warn' : ''}`, unattended ? `${pilot.mode} · unattended` : pilot.mode);
    if (unattended) mode.title = 'This pilot writes to the working tree without asking.';
    meta.append(mode);
    card.append(meta);

    const cwd = el('div', 'autopilot-cwd', pilot.cwd);
    cwd.title = pilot.cwd;
    card.append(cwd);

    const stripRow = el('div', 'ap-strip-row');
    const strip = buildStrip(pilot, live, at);
    if (strip) stripRow.append(strip);
    if (lastHistory) {
      const hist = lastHistory[pilot.id];
      const parts = [];
      const last = formatMoney(hist?.lastCost);
      const week = formatMoney(hist?.weekCost);
      if (last) parts.push(`${last} last`);
      if (week) parts.push(`${week} 7d`);
      if (parts.length) stripRow.append(el('span', 'ap-spend', parts.join(' · ')));
    }
    if (stripRow.childNodes.length) card.append(stripRow);

    const actions = el('div', 'ap-actions');
    if (live?.blocked) {
      const openBtn = el('button', 'btn btn-primary', 'Open session');
      openBtn.type = 'button';
      openBtn.title = 'This run is waiting for you: open it to answer.';
      openBtn.dataset.focusKey = `${pilot.id}:run`;
      openBtn.addEventListener('click', () => openLive(live.sessionId));
      actions.append(openBtn);
    } else {
      const runBtn = el('button', 'btn', 'Run now');
      runBtn.type = 'button';
      runBtn.dataset.focusKey = `${pilot.id}:run`;
      runBtn.title = 'Fire immediately, bypassing the schedule and the active window. Still honours the lock, the provider check, the run gate, rate limits and the spend cap.';
      runBtn.addEventListener('click', async () => {
        runBtn.disabled = true;
        try {
          await post(`/api/autopilots/${pilot.id}/run-now`);
          await refresh();
        } catch (err) {
          showRowError(card, err);
        } finally {
          runBtn.disabled = false;
        }
      });
      actions.append(runBtn);
    }
    actions.append(buildMoreMenu(pilot, live, card));
    card.append(actions);
    return card;
  }

  function showRowError(row, err) {
    // A deferred rebuild may have replaced the card this action started on.
    if (!row.isConnected && row.dataset.pilotId) {
      row = body.querySelector(`[data-pilot-id="${CSS.escape(row.dataset.pilotId)}"]`) || row;
    }
    let box = row.querySelector('.autopilot-row-error');
    if (!box) {
      box = el('div', 'autopilot-row-error mcp-error');
      row.append(box);
    }
    box.textContent = String(err?.message || err);
    box.hidden = false;
  }

  function renderPilots(snapshot) {
    if (openMenu) {
      renderDeferred = true;
      return;
    }
    renderDeferred = false;
    const at = now();
    // A rebuild replaces every node, so remember which control had focus and
    // give it back to its successor (controls carry data-focus-key for this).
    const focusKey = body.contains(document.activeElement)
      ? document.activeElement.dataset?.focusKey
      : null;
    body.textContent = '';
    if (!snapshot.pilots.length) {
      const empty = el('div', 'ap-empty');
      empty.append(el('p', null, 'No pilots yet.'));
      empty.append(el('p', null, 'A pilot fires a NEW session on a schedule: fresh conversation, one stored prompt, force-closed when the work is done. Pilots only run while this cockpit is running.'));
      const create = el('button', 'btn btn-primary', '+ New pilot');
      create.type = 'button';
      create.addEventListener('click', () => onCreate?.());
      empty.append(create);
      body.append(empty);
      restoreFocusKey(focusKey);
      return;
    }
    const runningById = new Map(snapshot.running.map((r) => [r.pilotId, r]));
    const list = el('div', 'ap-list');
    for (const pilot of snapshot.pilots) list.append(renderPilotCard(pilot, runningById, at));
    body.append(list);
    restoreFocusKey(focusKey);
  }

  function restoreFocusKey(focusKey) {
    if (!focusKey) return;
    for (const node of body.querySelectorAll('[data-focus-key]')) {
      if (node.dataset.focusKey === focusKey) {
        node.focus();
        return;
      }
    }
  }

  async function renderLogs() {
    // Only the very first load shows "Loading…" - once lastLogEntries holds
    // something, a poll that fails or is just slow must leave it on screen
    // rather than flickering the body blank every 10s.
    if (lastLogEntries === null) placeholder('Loading…');
    try {
      const res = await fetch('/api/autopilot-logs?limit=200');
      if (!res.ok) throw new Error(`${res.status}`);
      lastLogEntries = (await res.json()).entries || [];
    } catch {
      if (!lastLogEntries) {
        if (tab === 'logs' && open) placeholder('Could not load the run log.');
        return;
      }
      // Fall through to the cached entries: the body may hold a "Loading…"
      // placeholder or the Pilots tab, not the log.
    }
    const entries = lastLogEntries;
    if (tab !== 'logs' || !open) return;
    body.textContent = '';
    if (!entries.length) {
      placeholder('No runs yet.');
      return;
    }
    const at = now();
    // Newest first (groupLogsByDay sorts): a log you scan from the top.
    for (const group of groupLogsByDay(entries, at)) {
      body.append(el('h3', 'ap-day', group.label));
      for (const entry of group.entries) body.append(renderLogRow(entry, at));
    }
  }

  function renderLogRow(entry, at) {
      const row = el('div', `autopilot-log-row autopilot-log-${entry.event}`);
      const head = el('div', 'autopilot-log-head');
      const badge = logEventBadge(entry.event);
      head.append(el('span', `sa-badge ap-ev-${badge.kind}`, badge.text));
      head.append(el('span', 'autopilot-log-pilot', entry.pilotName || '—'));
      const d = new Date(entry.ts);
      const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      const whenEl = el('span', 'autopilot-log-when', hhmm);
      whenEl.title = formatRelativeTime(entry.ts, at);
      head.append(whenEl);
      row.append(head);

      const bits = [];
      if (entry.reason) bits.push(entry.reason);
      if (entry.durationMs != null) bits.push(`took ${formatDuration(entry.durationMs)}`);
      if (typeof entry.costUsd === 'number') bits.push(`$${entry.costUsd.toFixed(4)}`);
      if (entry.costUnpriced) bits.push('cost incomplete (unpriced model)');
      if (bits.length) row.append(el('div', 'autopilot-log-detail', bits.join(' · ')));

      if (Array.isArray(entry.answered)) {
        for (const a of entry.answered) {
          row.append(el('div', 'autopilot-log-answer', `auto-answered "${a.question}" → ${a.chosenLabel}`));
        }
      }
      return row;
  }

  async function refresh() {
    const snapshot = await fetchSnapshot();
    if (!snapshot) {
      if (open && tab === 'pilots') placeholder('Could not reach the server.');
      else if (open) await renderLogs();
      return;
    }
    applyBadge(snapshot.pilots, snapshot.running);
    spendEl.textContent = describeSpend(snapshot.spend, snapshot.settings.dailyCostCapUsd);
    if (!open) return;
    if (tab === 'pilots') renderPilots(snapshot);
    else await renderLogs();
  }

  function selectTab(next) {
    tab = next;
    for (const btn of tabsEl.querySelectorAll('[data-autopilot-tab]')) {
      const on = btn.dataset.autopilotTab === next;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    }
    refresh();
  }

  function openPane() {
    open = true;
    toggleBtn.classList.add('on');
    // Measured live, not a fixed CSS constant - the header's height isn't
    // fixed (the rate-limit banner can wrap it onto two lines).
    panel.style.top = `${headerEl.getBoundingClientRect().bottom}px`;
    panel.classList.add('enabled');
    placeholder('Loading…');
    refresh();
    // Poll only while open: unlike the badge, the list body is expensive to
    // rebuild and nobody is reading it when the pane is shut.
    if (!pollTimer) pollTimer = setInterval(refresh, POLL_MS);
  }

  function closePane() {
    if (!open) return;
    open = false;
    toggleBtn.classList.remove('on');
    panel.classList.remove('enabled');
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  // Exported as openPane, not as a toggle: the notification bell needs
  // "bring me to the pilot list", and .click()ing the header button would
  // CLOSE the pane whenever it was already open - which is exactly when an
  // auto-disabled notification is most likely to be read.
  toggleBtn.addEventListener('click', () => (open ? closePane() : openPane()));
  closeBtn.addEventListener('click', closePane);
  newBtn.addEventListener('click', () => onCreate?.());
  document.addEventListener('click', (event) => {
    if (openMenu && !openMenu.menu.parentElement.contains(event.target)) closeMenu();
  });
  tabsEl.addEventListener('click', (event) => {
    const btn = event.target.closest('[data-autopilot-tab]');
    if (btn) selectTab(btn.dataset.autopilotTab);
  });
  window.addEventListener('resize', () => {
    if (open) panel.style.top = `${headerEl.getBoundingClientRect().bottom}px`;
  });

  refresh();
  // Badge stays fresh even with the pane closed, so pilots enabled in another
  // tab (or auto-disabled by the supervisor) show up here - same reasoning as
  // session-list-pane.js's own 10 s count poll.
  setInterval(() => { if (!open) refresh(); }, POLL_MS);

  return { refresh, openPane, closePane, selectTab, isOpen: () => open };
}
