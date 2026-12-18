// The Superagent tab (/?view=superagent, chosen by entry.js before app.js and
// its session bootstrap could run). Three panes: jobs and the New job form;
// the selected job (superagent-job-pane.js: header, description, timeline,
// spend, attempts, artifacts, tasks, branches); and what the job needs from
// you plus its router log.
//
// A POLL, like the bell: GET /api/superagent and the selected job every 5s
// while the tab is visible. Panes render only while the host is `ready`;
// every other host state is a one-line notice.
//
// Everything is built with createElement/textContent, never innerHTML: job
// titles, questions, stuck details and artifacts are all text a worker or the
// operator wrote.
import { initOperatorGate } from '/operator-auth.js';
import { initDirBrowser } from '/dir-browser.js';
import { initNotificationsPanel, requestBrowserNotifications, SUPERAGENT_TAB, SUPERAGENT_SELECT_MESSAGE } from '/notifications-panel.js';
import { initHistoryPane } from '/history-pane.js';
import { ARTIFACT_STATE, artifactErrorText, artifactFileName, artifactMimeType, createJobPane, modeBadge, renderArtifactBody, renderRouterLog } from '/superagent-job-pane.js';
import { buildCompanionBlock, buildLiveTurnCard, replyDraftKey } from '/superagent-live-turn.js';
import { createHandoff } from '/superagent-handoff.js';
import { artifactsShownKey, readyInputLabel, statusLabel, workflowLabel } from '/superagent-format.js';
import { initPaneResizers } from '/superagent-panes.js';
import { browseStartPath, editFolders, settingsSummary, templateFormValues, templatePayload } from '/superagent-settings.js';
import { createModePicker } from '/superagent-mode-picker.js';
import { mergeResolutionView, mergeStuckView } from '/superagent-merge-help.js';
import { ACCEPT_ATTRIBUTE, declaredKind, labelFor, refusalText, ATTACHMENT_MAX_BYTES, ATTACHMENT_MAX_COUNT } from '/attachment-rules.js';
import { admitFiles, filesFromPaste, formatSize, insertLabel, removeLabel } from '/superagent-attachments.js';
import { historyLabel, historyPreset, nextRecentIndex, opensRecentList, primaryBrowseStart, resolvePreset, templatePreset } from '/superagent-new-job.js';

const POLL_MS = 5_000;
const ANSWER_MAX_CHARS = 4000;
const ASSUMPTIONS_HEADING = '## Assumptions made for you';
const FINISHED = new Set(['done', 'stopped', 'failed']);
const IN_PLACE_LABEL = 'Use this folder directly (no new worktree)';
const IN_PLACE_NOTE = "The job switches this folder to its own branch and works there. Don't work in this folder while the job runs.";
const WORKFLOW_WAIT = 'Wait for the workflow list to load.';
const WORKFLOW_FAILED = 'The workflow list could not be loaded; pick the primary folder again to retry.';

function firstError(workflow) {
  const e = workflow.errors?.[0];
  if (!e) return 'invalid';
  return e.path ? `${e.path}: ${e.message}` : e.message;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function button(text, className, onClick) {
  const b = el('button', className ? `btn ${className}` : 'btn', text);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

// A dialog.modal fills the viewport, so a press and release both on the dialog itself
// is a backdrop click; a drag that starts inside the box and ends outside is not.
function closeOnBackdropClick(dialog) {
  let pressedBackdrop = false;
  dialog.addEventListener('pointerdown', (e) => { pressedBackdrop = e.target === dialog; });
  dialog.addEventListener('click', (e) => {
    if (pressedBackdrop && e.target === dialog) dialog.close();
    pressedBackdrop = false;
  });
}

async function getJson(url, init) {
  const res = await fetch(url, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `${res.status} ${res.statusText}`), { status: res.status, code: data.code });
  return data;
}

const postJson = (url, payload = {}) => getJson(url, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(payload),
});

const errorText = (err) => (err?.code ? `${err.message} (${err.code})` : String(err?.message || err));

// The brief's section, from its heading to the next `## ` heading.
function briefSection(text, heading = ASSUMPTIONS_HEADING) {
  const lines = String(text).split(/\r?\n/);
  const start = lines.findIndex((line) => line.trimEnd() === heading);
  if (start < 0) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.startsWith('## '));
  return (end < 0 ? rest : rest.slice(0, end)).join('\n').trim();
}

function sortJobs(jobs) {
  const finished = (j) => (FINISHED.has(j.status) ? 1 : 0);
  return [...jobs].sort((a, b) => finished(a) - finished(b) || (b.createdAt ?? 0) - (a.createdAt ?? 0));
}

export function initSuperagentView() {
  const root = document.getElementById('superagentView');
  const notice = root.appendChild(el('div', 'sa-notice'));
  const panes = root.appendChild(el('div', 'sa-panes'));
  const left = panes.appendChild(el('section', 'sa-pane sa-left'));
  const middle = panes.appendChild(el('section', 'sa-pane sa-middle'));
  const right = panes.appendChild(el('section', 'sa-pane sa-right'));
  initPaneResizers(panes, { left, middle });

  let status = null;
  let jobs = [];
  let selectedId = new URL(location.href).searchParams.get('job');
  let detail = null;
  let detailError = null;
  let refreshing = null;
  let pollAgain = false;
  const stopsPending = new Set();
  const artifactCache = new Map();
  // Draft answers by needs-you key, so switching jobs and back keeps them.
  const answerDrafts = new Map();
  const branchDrafts = new Map();
  const mergeDrafts = new Map();

  document.title = 'Superagent - Prompt Cockpit';
  document.getElementById('favicon')?.setAttribute('href', '/superagent-favicon.svg');
  // Lets other tabs' bell, Superagent button and notification clicks find
  // this tab (openSuperagentView), which then asks it to select a job instead
  // of reloading it.
  window.name = SUPERAGENT_TAB;
  window.addEventListener('message', (event) => {
    if (event.origin !== location.origin || event.data?.type !== SUPERAGENT_SELECT_MESSAGE) return;
    if (typeof event.data.jobId === 'string') select(event.data.jobId);
  });

  const gate = initOperatorGate({
    banner: document.getElementById('operatorGate'),
    input: document.getElementById('operatorTokenInput'),
    saveBtn: document.getElementById('operatorTokenSave'),
    onSaved: () => refresh(),
  });

  const superagentBtn = document.getElementById('superagentBtn');
  superagentBtn.addEventListener('click', () => select(null));
  initNotificationsPanel({
    button: document.getElementById('notificationsBtn'),
    panel: document.getElementById('notificationsPanel'),
    headerEl: document.querySelector('.app-header'),
    superagentButton: superagentBtn,
    // This tab has no auto-pilot pane; a pilot entry opens a regular Cockpit tab.
    onOpenPilots: () => window.open('/', '_blank'),
    // A superagent entry selects its job here, never reloading this tab.
    onOpenSuperagent: (jobId) => {
      window.focus();
      select(jobId);
    },
  });

  const dirBrowser = initDirBrowser({
    modal: document.getElementById('dirBrowserModal'),
    pathLabel: document.getElementById('dirPath'),
    list: document.getElementById('dirList'),
    upButton: document.getElementById('dirUpBtn'),
    selectButton: document.getElementById('dirSelectBtn'),
    cancelButton: document.getElementById('dirCancelBtn'),
    onSelect: () => {},
  });

  // --- Left: jobs, and the New job dialog (its form is built once, so
  // closing the dialog or a poll never wipes a draft) ---

  const newJobModal = document.getElementById('superagentNewJobModal');
  const form = document.getElementById('superagentNewJobForm');
  const formBody = document.getElementById('superagentNewJobBody');
  const picker = createModePicker({ name: 'superagentMode' });

  left.append(el('h2', 'sa-heading', 'Jobs'));
  const newJobBtn = left.appendChild(button('+ New job', 'btn-primary', () => {
    newJobModal.showModal();
    picker.measure();
    ideaInput.focus();
    loadWorkflows();
    loadJobTemplates();
    loadHistory();
  }));
  newJobBtn.title = 'Create a new superagent job';
  const settingsBtn = left.appendChild(button('Settings', '', () => openSettings()));
  settingsBtn.title = 'Where Superagent looks for your own workflows and prompts';

  const ideaInput = el('textarea');
  ideaInput.required = true;
  ideaInput.rows = 8;
  ideaInput.placeholder = 'What should be built?';
  const ideaField = el('label', 'sa-field sa-idea-field');
  ideaField.append(el('span', 'sa-field-label', 'Idea'), ideaInput);
  const attachRules = { declaredKind, labelFor, ATTACHMENT_MAX_BYTES, ATTACHMENT_MAX_COUNT };
  let attachments = [];
  let nextN = 1;
  const attachRow = el('div', 'sa-attach-row');
  const attachFileInput = el('input');
  attachFileInput.type = 'file';
  attachFileInput.multiple = true;
  attachFileInput.accept = ACCEPT_ATTRIBUTE;
  attachFileInput.hidden = true;
  const attachBtn = button('\u{1F4CE}', 'sa-attach-btn', () => attachFileInput.click());
  attachBtn.setAttribute('aria-label', 'Attach files');
  attachBtn.title = 'Attach images, text, Markdown or PDF files (10 MB each, up to 10)';
  attachRow.append(attachBtn, el('span', 'sa-note', 'Paste, drop or attach files'), attachFileInput);
  const attachmentsList = el('div', 'sa-attachments');
  const titleInput = el('input');
  titleInput.type = 'text';
  titleInput.placeholder = 'Optional - taken from the idea when empty';
  const primaryInput = el('input');
  primaryInput.type = 'text';
  primaryInput.placeholder = '/path/to/repo';
  primaryInput.required = true;
  const extraList = el('ul', 'sa-folder-list');
  const extraFolders = [];
  const formError = el('div', 'sa-error');
  formError.hidden = true;
  // The one-time opt-in to unattended workers, shown when the server refuses
  // a create with ERR_UNATTENDED_NOT_ALLOWED; once given it is saved server-side.
  const unattendedBox = el('div', 'sa-warning');
  unattendedBox.hidden = true;
  const unattendedText = el('div', null);
  const unattendedLabel = el('label', 'sa-check');
  const unattendedInput = el('input');
  unattendedInput.type = 'checkbox';
  unattendedLabel.append(unattendedInput, el('span', null, 'I understand: let Superagent workers run unattended. Asked once, then remembered.'));
  unattendedBox.append(el('strong', null, 'Workers run unattended'), unattendedText, unattendedLabel);
  const createBtn = document.getElementById('superagentNewJobCreate');
  document.getElementById('superagentNewJobCancel').addEventListener('click', () => newJobModal.close());
  closeOnBackdropClick(newJobModal);

  const field = (label, ...controls) => {
    const row = el('label', 'sa-field');
    row.append(el('span', 'sa-field-label', label), ...controls);
    return row;
  };
  // The checkbox's note shows only while it is checked; sync() re-reads it
  // after form.reset() unchecks it without a change event.
  function inPlaceToggle(checked, onToggle = () => {}) {
    const box = el('div', 'sa-in-place');
    const label = box.appendChild(el('label', 'sa-check'));
    const input = el('input');
    input.type = 'checkbox';
    input.checked = checked;
    label.append(input, el('span', null, IN_PLACE_LABEL));
    const note = box.appendChild(el('div', 'sa-note', IN_PLACE_NOTE));
    const sync = () => { note.hidden = !input.checked; };
    input.addEventListener('change', () => {
      sync();
      onToggle(input.checked);
    });
    sync();
    return { box, input, sync };
  }

  // Recent folders: a history button and an ArrowUp list on the Primary
  // folder. `historyTicket` drops a stale /history response.
  let recentFolders = [];
  let recentStatus = 'idle';
  let recentOpen = false;
  let recentIndex = -1;
  let historyTicket = 0;
  const RECENT_ID = 'superagentRecentFolders';

  primaryInput.setAttribute('role', 'combobox');
  primaryInput.setAttribute('aria-autocomplete', 'none');
  primaryInput.setAttribute('aria-controls', RECENT_ID);
  primaryInput.setAttribute('aria-expanded', 'false');

  const recentBtn = button('', 'sa-recent-btn', () => toggleRecent());
  recentBtn.innerHTML = '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7"/><path d="M3 4v5h5"/><path d="M12 7v5l3 2"/></svg>';
  recentBtn.setAttribute('aria-label', 'Recent folders');
  recentBtn.title = 'Recent folders';
  recentBtn.setAttribute('aria-haspopup', 'listbox');
  recentBtn.setAttribute('aria-controls', RECENT_ID);
  recentBtn.setAttribute('aria-expanded', 'false');
  recentBtn.addEventListener('mousedown', (e) => e.preventDefault());

  const recentList = el('ul', 'sa-recent-list');
  recentList.id = RECENT_ID;
  recentList.setAttribute('role', 'listbox');
  recentList.setAttribute('aria-label', 'Recent folders');
  recentList.hidden = true;
  recentList.addEventListener('mousedown', (e) => e.preventDefault());
  recentList.addEventListener('click', (e) => {
    const li = e.target.closest?.('li[data-index]');
    if (!li) return;
    const i = Number(li.dataset.index);
    if (recentFolders[i]?.exists === true) pickRecent(i);
  });

  function renderRecent() {
    recentList.textContent = '';
    if (recentFolders.length === 0) {
      const text = recentStatus === 'loading' ? 'Loading recent folders…'
        : recentStatus === 'failed' ? 'Recent folders could not be loaded'
          : 'No recent folders';
      const li = el('li', 'sa-recent-empty', text);
      li.setAttribute('role', 'option');
      li.setAttribute('aria-disabled', 'true');
      recentList.append(li);
    } else {
      recentFolders.forEach((folder, i) => {
        const li = el('li', folder.exists ? null : 'sa-recent-gone', folder.path);
        li.id = `superagentRecentFolder-${i}`;
        li.dataset.index = String(i);
        li.setAttribute('role', 'option');
        li.title = folder.exists ? folder.path : `${folder.path} no longer exists`;
        if (!folder.exists) li.setAttribute('aria-disabled', 'true');
        recentList.append(li);
      });
    }
    highlight(recentIndex);
  }

  function highlight(i) {
    recentIndex = i;
    let active = null;
    for (const li of recentList.querySelectorAll('li[data-index]')) {
      const on = Number(li.dataset.index) === i;
      li.classList.toggle('sa-recent-active', on);
      li.setAttribute('aria-selected', on ? 'true' : 'false');
      if (on) active = li;
    }
    if (active) {
      primaryInput.setAttribute('aria-activedescendant', active.id);
      active.scrollIntoView({ block: 'nearest' });
    } else {
      primaryInput.removeAttribute('aria-activedescendant');
    }
  }

  function openRecent() {
    renderRecent();
    highlight(nextRecentIndex(recentFolders, -1, 1));
    recentList.hidden = false;
    recentOpen = true;
    primaryInput.setAttribute('aria-expanded', 'true');
    recentBtn.setAttribute('aria-expanded', 'true');
    recentList.scrollIntoView({ block: 'nearest' });
  }

  function closeRecent() {
    recentList.hidden = true;
    recentOpen = false;
    primaryInput.setAttribute('aria-expanded', 'false');
    recentBtn.setAttribute('aria-expanded', 'false');
    primaryInput.removeAttribute('aria-activedescendant');
    recentIndex = -1;
  }

  function toggleRecent() {
    if (recentOpen) {
      closeRecent();
    } else {
      openRecent();
      primaryInput.focus();
    }
  }

  function pickRecent(i) {
    primaryInput.value = recentFolders[i].path;
    closeRecent();
    primaryInput.focus();
    const end = primaryInput.value.length;
    primaryInput.setSelectionRange(end, end);
    loadWorkflows();
  }

  primaryInput.addEventListener('keydown', (e) => {
    if (!recentOpen) {
      if (opensRecentList({
        key: e.key,
        value: primaryInput.value,
        selectionStart: primaryInput.selectionStart,
        selectionEnd: primaryInput.selectionEnd,
        altKey: e.altKey,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        shiftKey: e.shiftKey,
      })) {
        e.preventDefault();
        openRecent();
      }
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      highlight(nextRecentIndex(recentFolders, recentIndex, e.key === 'ArrowDown' ? 1 : -1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (recentIndex >= 0) pickRecent(recentIndex);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeRecent();
    }
  });
  primaryInput.addEventListener('blur', () => closeRecent());
  newJobModal.addEventListener('cancel', (e) => {
    if (recentOpen) {
      e.preventDefault();
      closeRecent();
    }
  });
  newJobModal.addEventListener('close', () => {
    closeRecent();
    clearDragHighlight();
  });
  newJobModal.addEventListener('pointerdown', (e) => {
    if (recentOpen && !recentList.contains(e.target) && !recentBtn.contains(e.target) && e.target !== primaryInput) closeRecent();
  });

  const primaryRow = el('div', 'sa-folder-row');
  primaryRow.append(primaryInput, recentBtn, button('Browse', '', () => dirBrowser.open(primaryBrowseStart(recentFolders, primaryInput.value.trim()), (p) => {
    primaryInput.value = p;
    loadWorkflows();
  })));
  const primaryAnchor = el('div', 'sa-recent-anchor');
  primaryAnchor.append(field('Primary folder', primaryRow), recentList);
  const primaryInPlace = inPlaceToggle(false);
  const commitTestsLabel = el('label', 'sa-check');
  const commitTestsInput = el('input');
  commitTestsInput.type = 'checkbox';
  commitTestsLabel.append(commitTestsInput, el('span', null, 'Commit tests'));
  primaryInput.addEventListener('change', () => loadWorkflows());
  // Once a pick or the user set Commit tests, the payload names it, so an Off
  // reaches the server instead of falling back to the config default.
  let commitTestsSet = false;
  commitTestsInput.addEventListener('change', () => { commitTestsSet = true; });

  function renderExtraFolders() {
    extraList.textContent = '';
    extraFolders.forEach((folder, i) => {
      const li = el('li', 'sa-folder-item');
      const row = li.appendChild(el('div', 'sa-folder-row'));
      row.append(el('span', 'sa-path', folder.path), button('Remove', '', () => {
        extraFolders.splice(i, 1);
        renderExtraFolders();
      }));
      li.append(inPlaceToggle(folder.inPlace, (on) => { folder.inPlace = on; }).box);
      extraList.append(li);
    });
  }
  const addFolderBtn = button('+ Add folder', '', () => dirBrowser.open(primaryInput.value.trim(), (p) => {
    extraFolders.push({ path: p, inPlace: false });
    renderExtraFolders();
  }));

  // Workflow select: listed for the primary folder (project workflows live
  // in it), so it is refetched whenever that folder changes. `workflowFor` is
  // the folder the shown list belongs to; a stale response is dropped.
  // `workflowStatus` is idle, loading, ready or failed. `workflowChoice` is
  // the last settled selection, kept while a refetch shows a placeholder.
  const workflowSelect = el('select');
  const workflowHint = el('div', 'sa-note');
  const workflowNotes = el('div');
  let workflowFor = null;
  let workflowTicket = 0;
  let workflowStatus = 'idle';
  let workflowChoice = '';
  let workflowEntries = [];
  // The { workflow, mode } half of a Recent or Template pick, applied by the
  // next workflow list that is ready (or failed) for the folder.
  let pendingPreset = null;

  function placeholderOption(text) {
    const option = el('option', null, text);
    option.value = '';
    return option;
  }

  function showWorkflowPlaceholder(text, status) {
    workflowStatus = status;
    workflowSelect.textContent = '';
    workflowSelect.append(placeholderOption(text));
    workflowSelect.disabled = true;
    workflowSelect.required = false;
    workflowEntries = [];
    workflowHint.textContent = '';
    workflowNotes.textContent = '';
    picker.setSemiAllowed(true);
  }

  function describeWorkflow(entries) {
    const chosen = entries.find((w) => w.id === workflowSelect.value);
    workflowHint.textContent = chosen?.description ?? '';
    picker.setSemiAllowed(!chosen?.valid || (chosen.modes ?? []).includes('semi-automatic'));
  }

  function renderWorkflows(listing, previous) {
    const entries = listing.workflows ?? [];
    const usable = (id) => entries.some((w) => w.id === id && w.valid);
    workflowSelect.textContent = '';
    workflowNotes.textContent = '';
    for (const w of entries) {
      const option = el('option', null, `${workflowLabel(w)} (${w.source})${w.valid ? '' : ' - invalid'}`);
      option.value = w.id ?? '';
      option.disabled = !w.valid || w.id == null;
      option.title = w.valid ? w.description : firstError(w);
      workflowSelect.append(option);
    }
    const pick = usable(previous) ? previous : (usable(listing.default) ? listing.default : '');
    if (!pick) workflowSelect.prepend(placeholderOption('Choose a workflow'));
    workflowSelect.value = pick;
    workflowChoice = pick;
    workflowSelect.disabled = false;
    workflowSelect.required = true;
    workflowStatus = 'ready';
    if (formError.textContent === WORKFLOW_WAIT) formError.hidden = true;

    if (listing.defaultNote) workflowNotes.append(el('div', 'sa-note', `Default workflow: ${listing.defaultNote}`));
    if (!usable(listing.default)) {
      const entry = entries.find((w) => w.id === listing.default);
      workflowNotes.append(el('div', 'sa-error', entry
        ? `The default workflow "${entry.name}" is invalid: ${firstError(entry)}`
        : `The default workflow "${listing.default}" is not available`));
    }
    const invalid = entries.filter((w) => !w.valid);
    if (invalid.length) {
      const list = workflowNotes.appendChild(el('ul', 'sa-list sa-note'));
      for (const w of invalid) list.append(el('li', null, `Invalid: ${w.name} (${w.source}) - ${firstError(w)}`));
    }
    describeWorkflow(entries);
    workflowEntries = entries;
    workflowSelect.onchange = () => {
      workflowChoice = workflowSelect.value;
      describeWorkflow(entries);
    };
    applyPendingPreset(entries, false);
  }

  function applyPendingPreset(entries, failed) {
    const pending = pendingPreset;
    if (!pending) return;
    pendingPreset = null;
    const result = resolvePreset(pending, entries, workflowSelect.value, { failed });
    if (result.workflow) {
      workflowSelect.value = result.workflow;
      workflowChoice = result.workflow;
      describeWorkflow(entries);
    }
    if (result.mode) picker.setValue(result.mode);
    for (const note of result.notes) pickNotes.append(el('div', 'sa-note', note));
  }

  async function loadWorkflows() {
    const primary = primaryInput.value.trim();
    if (primary === workflowFor) return;
    workflowFor = primary;
    const ticket = ++workflowTicket;
    loadJobTemplates();
    if (!primary) {
      showWorkflowPlaceholder('Choose a primary folder first', 'idle');
      return;
    }
    showWorkflowPlaceholder('Loading…', 'loading');
    try {
      const listing = await getJson(`/api/superagent/workflows?primary=${encodeURIComponent(primary)}`);
      if (ticket === workflowTicket) renderWorkflows(listing, workflowChoice);
    } catch (err) {
      if (ticket !== workflowTicket) return;
      workflowFor = null;
      showWorkflowPlaceholder('No workflows listed', 'failed');
      workflowNotes.append(el('div', 'sa-error', errorText(err)));
      applyPendingPreset([], true);
    }
  }
  showWorkflowPlaceholder('Choose a primary folder first', 'idle');

  // Why Create must wait, or null: a job never falls back to the server's
  // default workflow because the list was not ready for this folder.
  function workflowBlock(primaryRepo) {
    if (workflowStatus === 'failed') return WORKFLOW_FAILED;
    if (workflowFor !== primaryRepo) {
      loadWorkflows();
      return WORKFLOW_WAIT;
    }
    if (workflowStatus !== 'ready') return WORKFLOW_WAIT;
    return workflowSelect.value ? null : 'Choose a workflow.';
  }

  // --- Start from: Recent ideas (past jobs) and Templates ---

  const recentSelect = el('select');
  const templateSelect = el('select');
  const pickNotes = el('div');
  let historyList = [];
  let templateList = [];
  let templateTicket = 0;

  function fillSelect(select, placeholder, options, emptyText, emptyTitle) {
    select.textContent = '';
    select.append(placeholderOption(placeholder));
    if (!options.length) {
      const none = el('option', null, emptyText);
      none.value = '';
      none.disabled = true;
      if (emptyTitle) none.title = emptyTitle;
      select.append(none);
    }
    for (const o of options) {
      const option = el('option', null, o.label);
      option.value = String(o.value);
      option.title = o.title ?? '';
      option.disabled = Boolean(o.disabled);
      select.append(option);
    }
    select.value = '';
  }

  async function loadHistory() {
    const ticket = ++historyTicket;
    recentStatus = 'loading';
    if (recentOpen) renderRecent();
    const settled = () => {
      if (!recentOpen) return;
      renderRecent();
      highlight(nextRecentIndex(recentFolders, -1, 1));
    };
    try {
      const data = await getJson('/api/superagent/history');
      if (ticket !== historyTicket) return;
      recentFolders = data.folders ?? [];
      recentStatus = 'ready';
      historyList = data.entries ?? [];
      settled();
      fillSelect(recentSelect, 'Recent ideas…', historyList.map((entry, value) => {
        const { label, tooltip } = historyLabel(entry);
        return { value, label, title: tooltip };
      }), 'No recent jobs');
    } catch (err) {
      if (ticket !== historyTicket) return;
      recentFolders = [];
      recentStatus = 'failed';
      settled();
      historyList = [];
      fillSelect(recentSelect, 'Recent ideas…', [], 'Recent ideas could not be loaded');
      pickNotes.textContent = '';
      pickNotes.append(el('div', 'sa-error', errorText(err)));
    }
  }

  async function loadJobTemplates() {
    const ticket = ++templateTicket;
    const primary = primaryInput.value.trim();
    try {
      const listing = await getJson(`/api/superagent/templates${primary ? `?primary=${encodeURIComponent(primary)}` : ''}`);
      if (ticket !== templateTicket) return;
      templateList = listing.templates ?? [];
      fillSelect(templateSelect, 'Template…', templateList.map((t, value) => ({
        value,
        label: `${t.name} (${t.source})`,
        title: t.valid ? '' : firstError(t),
        disabled: !t.valid || !t.template,
      })), 'No templates', 'Templates are made in Settings.');
    } catch (err) {
      if (ticket !== templateTicket) return;
      templateList = [];
      fillSelect(templateSelect, 'Template…', [], 'Templates could not be loaded');
      templateSelect.options[1].title = errorText(err);
    }
  }

  const FIRST_PLACEHOLDER = /\{\{[A-Za-z0-9_-]+\}\}/;

  function applyPreset(preset) {
    const f = preset.fields;
    pickNotes.textContent = '';
    if (f.idea !== undefined) {
      clearAttachments();
      ideaInput.value = f.idea;
    }
    if (f.title !== undefined) titleInput.value = f.title;
    if (f.primary !== undefined) primaryInput.value = f.primary;
    if (f.primaryInPlace !== undefined) {
      primaryInPlace.input.checked = f.primaryInPlace;
      primaryInPlace.sync();
    }
    if (f.additional) {
      extraFolders.length = 0;
      extraFolders.push(...f.additional.map((a) => ({ path: a.path, inPlace: a.inPlace })));
      renderExtraFolders();
    }
    if (f.commitTests !== undefined) {
      commitTestsInput.checked = f.commitTests;
      commitTestsSet = true;
    }
    pendingPreset = preset.pending;
    for (const note of preset.notes) pickNotes.append(el('div', 'sa-note', note));
    if (f.primary !== undefined) loadWorkflows();
    if (workflowStatus === 'ready' && workflowFor === primaryInput.value.trim()) applyPendingPreset(workflowEntries, false);
    if (preset.selectFirstPlaceholder) {
      const match = FIRST_PLACEHOLDER.exec(ideaInput.value);
      if (match) {
        ideaInput.focus();
        ideaInput.setSelectionRange(match.index, match.index + match[0].length);
      }
    }
  }

  function startFrom(what, build) {
    if ((ideaInput.value.trim() || attachments.length) && !confirm(`Replace the idea${attachments.length ? ' and its attachments' : ''} and the fields this ${what} sets?`)) return;
    applyPreset(build());
  }

  recentSelect.addEventListener('change', () => {
    const entry = recentSelect.value === '' ? null : historyList[Number(recentSelect.value)];
    recentSelect.value = '';
    if (entry) startFrom('recent job', () => historyPreset(entry));
  });
  templateSelect.addEventListener('change', () => {
    const t = templateSelect.value === '' ? null : templateList[Number(templateSelect.value)];
    templateSelect.value = '';
    if (t?.template) startFrom('template', () => templatePreset(t.template));
  });
  const startFromRow = el('div', 'sa-start-from');
  startFromRow.append(recentSelect, templateSelect);
  fillSelect(recentSelect, 'Recent ideas…', [], 'No recent jobs');
  fillSelect(templateSelect, 'Template…', [], 'No templates', 'Templates are made in Settings.');
  const startFromField = el('div', 'sa-field');
  startFromField.append(el('span', 'sa-field-label', 'Start from'), startFromRow, pickNotes);

  function clearAttachments() {
    for (const a of attachments) if (a.url) URL.revokeObjectURL(a.url);
    attachments = [];
    nextN = 1;
    renderAttachments();
  }

  function renderAttachments() {
    attachmentsList.textContent = '';
    for (const a of attachments) {
      const chip = el('div', 'sa-attachment');
      if (a.url) {
        const img = el('img', 'sa-attachment-thumb');
        img.src = a.url;
        img.alt = '';
        chip.append(img);
      } else {
        chip.append(el('span', 'sa-attachment-thumb sa-attachment-icon', '\u{1F4C4}'));
      }
      const text = el('span', 'sa-attachment-text');
      text.append(el('span', 'sa-attachment-label', a.label), el('span', 'sa-attachment-name', a.file.name), el('span', 'sa-note', formatSize(a.file.size)));
      const remove = button('\u00D7', 'sa-attachment-remove', () => {
        attachments = attachments.filter((x) => x !== a);
        if (a.url) URL.revokeObjectURL(a.url);
        ideaInput.value = removeLabel(ideaInput.value, a.label);
        ideaInput.dispatchEvent(new Event('input', { bubbles: true }));
        renderAttachments();
      });
      remove.setAttribute('aria-label', `Remove ${a.file.name}`);
      chip.append(text, remove);
      attachmentsList.append(chip);
    }
  }

  function addFiles(files) {
    const { accepted, refused, nextN: n } = admitFiles(files, { existing: attachments, nextN, rules: attachRules });
    nextN = n;
    let start = ideaInput.selectionStart ?? ideaInput.value.length;
    let end = ideaInput.selectionEnd ?? start;
    for (const a of accepted) {
      a.url = a.kind === 'image' ? URL.createObjectURL(a.file) : null;
      attachments.push(a);
      const r = insertLabel(ideaInput.value, start, end, a.label);
      ideaInput.value = r.text;
      start = end = r.caret;
    }
    ideaInput.setSelectionRange(start, end);
    renderAttachments();
    if (accepted.length) ideaInput.dispatchEvent(new Event('input', { bubbles: true }));
    if (refused.length) {
      formError.textContent = refused.map(refusalText).join('\n');
      formError.hidden = false;
    } else formError.hidden = true;
  }

  ideaInput.addEventListener('paste', (e) => {
    const files = filesFromPaste(e.clipboardData);
    if (!files.length) return;
    e.preventDefault();
    addFiles(files);
  });
  ideaInput.addEventListener('dragover', (e) => {
    if (Array.from(e.dataTransfer?.types ?? []).includes('Files')) e.preventDefault();
  });
  ideaInput.addEventListener('drop', (e) => {
    const files = Array.from(e.dataTransfer?.files ?? []);
    if (!files.length) return;
    e.preventDefault();
    addFiles(files);
  });
  // Drop-target highlight: a counter of dragenter/dragleave pairs (child
  // elements fire their own) says a file drag is inside the dialog; dragover
  // says whether the pointer is over the idea field.
  let dragDepth = 0;
  const isFileDrag = (e) => Array.from(e.dataTransfer?.types ?? []).includes('Files');
  function clearDragHighlight() {
    dragDepth = 0;
    ideaField.classList.remove('sa-drop-active', 'sa-drop-over');
  }
  newJobModal.addEventListener('dragenter', (e) => {
    if (!isFileDrag(e)) return;
    dragDepth++;
    ideaField.classList.add('sa-drop-active');
  });
  newJobModal.addEventListener('dragover', (e) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    ideaField.classList.add('sa-drop-active');
    ideaField.classList.toggle('sa-drop-over', ideaField.contains(e.target));
  });
  newJobModal.addEventListener('dragleave', (e) => {
    if (!isFileDrag(e)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) clearDragHighlight();
  });
  newJobModal.addEventListener('drop', (e) => {
    if (isFileDrag(e)) e.preventDefault();
    clearDragHighlight();
  });
  document.addEventListener('dragend', clearDragHighlight);
  attachFileInput.addEventListener('change', () => {
    const files = Array.from(attachFileInput.files ?? []);
    attachFileInput.value = '';
    if (files.length) addFiles(files);
  });

  function readBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).slice(String(reader.result).indexOf(',') + 1));
      reader.onerror = () => reject(reader.error ?? new Error('read failed'));
      reader.readAsDataURL(file);
    });
  }

  function resetForm() {
    form.reset();
    clearDragHighlight();
    clearAttachments();
    closeRecent();
    primaryInPlace.sync();
    extraFolders.length = 0;
    renderExtraFolders();
    workflowFor = null;
    workflowTicket++;
    workflowChoice = '';
    showWorkflowPlaceholder('Choose a primary folder first', 'idle');
    picker.setValue('automatic');
    pendingPreset = null;
    commitTestsSet = false;
    recentSelect.value = '';
    templateSelect.value = '';
    pickNotes.textContent = '';
  }

  // A <div>, not field()'s <label>: the picker holds labels of its own.
  const modeField = el('div', 'sa-field');
  modeField.append(el('span', 'sa-field-label', 'Mode'), picker.element);
  formBody.append(
    modeField,
    startFromField,
    ideaField,
    attachRow,
    attachmentsList,
    field('Title', titleInput),
    primaryAnchor,
    primaryInPlace.box,
    el('div', 'sa-field-label', 'Additional folders'),
    extraList,
    addFolderBtn,
    field('Workflow', workflowSelect),
    workflowHint,
    workflowNotes,
    commitTestsLabel,
    unattendedBox,
    formError,
  );

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    formError.hidden = true;
    if (!unattendedBox.hidden && !unattendedInput.checked) {
      formError.textContent = 'Tick "I understand" to let Superagent workers run unattended, or close this dialog.';
      formError.hidden = false;
      return;
    }
    const primaryRepo = primaryInput.value.trim();
    const blocked = workflowBlock(primaryRepo);
    if (blocked) {
      formError.textContent = blocked;
      formError.hidden = false;
      return;
    }
    createBtn.disabled = true;
    let encoded;
    try {
      encoded = await Promise.all(attachments.map(async (a) => ({
        n: a.n,
        name: a.file.name,
        type: a.file.type,
        data: await readBase64(a.file).catch((err) => { throw new Error(`could not read "${a.file.name}": ${err.message}`); }),
      })));
    } catch (err) {
      formError.textContent = err.message;
      formError.hidden = false;
      createBtn.disabled = false;
      return;
    }
    const payload = {
      idea: ideaInput.value,
      title: titleInput.value,
      primaryRepo,
      additionalRepos: extraFolders.map((f) => f.path),
      inPlace: [...(primaryInPlace.input.checked ? [primaryRepo] : []), ...extraFolders.filter((f) => f.inPlace).map((f) => f.path)],
      workflow: workflowSelect.value,
      mode: picker.value(),
      ...(encoded.length && { attachments: encoded }),
      ...(commitTestsSet ? { commitTests: commitTestsInput.checked } : commitTestsInput.checked && { commitTests: true }),
      ...(!unattendedBox.hidden && unattendedInput.checked && { acknowledgeUnattended: true }),
    };
    try {
      const job = await postJson('/api/superagent/jobs', payload);
      unattendedBox.hidden = true;
      resetForm();
      newJobModal.close();
      loadHistory();
      select(job.jobId);
    } catch (err) {
      if (err.code === 'ERR_UNATTENDED_NOT_ALLOWED') {
        unattendedText.textContent = err.message.replace(/^superagent: /, '').replace(/ Confirm once with acknowledgeUnattended: true$/, '').replace(/^./, (c) => c.toUpperCase());
        unattendedInput.checked = false;
        unattendedBox.hidden = false;
      } else {
        formError.textContent = errorText(err);
        formError.hidden = false;
      }
    } finally {
      createBtn.disabled = false;
    }
  });

  const jobList = left.appendChild(el('div', 'sa-job-list'));

  function renderJobList() {
    jobList.textContent = '';
    if (!jobs.length) {
      jobList.append(el('div', 'sa-placeholder', 'No jobs yet.'));
      return;
    }
    for (const job of sortJobs(jobs)) {
      const row = el('button', `sa-job-row status-${job.status}`);
      row.type = 'button';
      if (job.jobId === selectedId) row.classList.add('selected');
      row.append(el('span', 'sa-job-title', job.title));
      const meta = el('span', 'sa-job-meta');
      meta.append(el('span', `sa-badge status-${job.status}`, statusLabel(job)));
      if (job.mode != null) meta.append(modeBadge(job.mode));
      if (job.workflow) meta.append(el('span', 'sa-job-workflow', workflowLabel(job.workflow)));
      if (job.phaseId) meta.append(el('span', 'sa-job-phase', job.phaseId));
      row.append(meta);
      row.addEventListener('click', () => select(job.jobId));
      jobList.append(row);
    }
  }

  // --- Middle: the selected job ---

  const middleError = middle.appendChild(el('div', 'sa-error'));
  middleError.hidden = true;
  const middleNotice = middle.appendChild(el('div', 'sa-placeholder'));
  const paneRoot = middle.appendChild(el('div', 'sa-job-pane'));
  const jobPane = createJobPane({
    root: paneRoot,
    onOpenArtifact: (key) => openArtifact(detail.jobId, key),
    onInspect: (attempt) => inspect(attempt),
    onRetrospective: (selector) => retrospective(selector),
    onRename: (job) => openRename(job),
    onSetCommitTests: async (jobId, value) => {
      if (!(await act('settings', middleError, { commitTests: value }))) throw new Error('not changed');
    },
    stopButton: () => stopButton(middleError),
  });

  // Not act(): the answer is the card's "Hand-over sent", and the job is the
  // one the card was on, whatever is selected by the time it lands.
  async function handOver(jobId, turn) {
    showError(rightError, null);
    try {
      await postJson(`/api/superagent/jobs/${encodeURIComponent(jobId)}/attempts/${encodeURIComponent(turn.attemptId)}/hand-over`);
      return true;
    } catch (err) {
      showErrorFor(jobId, rightError, err);
      return false;
    } finally {
      refresh();
    }
  }

  // True once the request is settled (answered here or already elsewhere), so
  // the card keeps its buttons locked until the next refresh rebuilds it.
  async function decideLive(jobId, turn, body) {
    showError(rightError, null);
    try {
      await postJson(`/api/superagent/jobs/${encodeURIComponent(jobId)}/attempts/${encodeURIComponent(turn.attemptId)}/approval-decision`, body);
      liveDrafts.delete(body.requestId);
      return true;
    } catch (err) {
      if (err?.code === 'ERR_REQUEST_GONE') {
        liveDrafts.delete(body.requestId);
        showErrorFor(jobId, rightError, { message: 'Already answered in the session' });
        return true;
      }
      showErrorFor(jobId, rightError, err);
      return false;
    } finally {
      refresh();
    }
  }

  async function replyLive(jobId, turn, text) {
    showError(rightError, null);
    const draftKey = replyDraftKey(jobId, turn.attemptId);
    try {
      await postJson(`/api/superagent/jobs/${encodeURIComponent(jobId)}/attempts/${encodeURIComponent(turn.attemptId)}/reply`, { waitId: turn.waitId, text });
      liveDrafts.delete(draftKey);
      return true;
    } catch (err) {
      if (err?.code === 'ERR_REQUEST_GONE') showErrorFor(jobId, rightError, { message: 'Already answered in the session' });
      else showErrorFor(jobId, rightError, err);
      return false;
    } finally {
      refresh();
    }
  }

  // --- Rename (a dialog: the middle pane is rebuilt on every poll) ---

  const renameModal = document.getElementById('superagentRenameModal');
  const renameInput = document.getElementById('superagentRenameInput');
  const renameError = document.getElementById('superagentRenameError');
  const renameSave = document.getElementById('superagentRenameSave');
  let renameJobId = null;
  document.getElementById('superagentRenameCancel').addEventListener('click', () => renameModal.close());

  function openRename(job) {
    renameJobId = job.jobId;
    renameInput.value = job.title;
    showError(renameError, null);
    renameSave.disabled = false;
    renameModal.showModal();
    renameInput.select();
  }

  document.getElementById('superagentRenameForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    const jobId = renameJobId;
    showError(renameError, null);
    renameSave.disabled = true;
    try {
      await postJson(`/api/superagent/jobs/${encodeURIComponent(jobId)}/rename`, { title: renameInput.value });
      renameModal.close();
      await refresh();
    } catch (err) {
      showError(renameError, err);
    } finally {
      renameSave.disabled = false;
    }
  });

  // --- Settings (the ordered folders for workflows and prompts) ---

  const settingsModal = document.getElementById('superagentSettingsModal');
  const settingsBody = document.getElementById('superagentSettingsBody');
  const settingsError = document.getElementById('superagentSettingsError');
  const settingsAddInput = document.getElementById('superagentSettingsAddInput');
  const settingsAdd = document.getElementById('superagentSettingsAdd');
  const settingsBrowse = document.getElementById('superagentSettingsBrowse');
  document.getElementById('superagentSettingsClose').addEventListener('click', () => settingsModal.close());
  closeOnBackdropClick(settingsModal);
  // null until a load succeeds: no edit is posted from an empty or stale list.
  let settingsLoaded = null;
  let settingsRaw = null;
  let settingsBusy = false;
  // Which rows and inner lists are open, kept across re-renders by folder path.
  const openFolders = new Set();

  function setSettingsBusy(busy) {
    settingsBusy = busy;
    const locked = busy || !settingsLoaded;
    settingsAdd.disabled = locked;
    settingsBrowse.disabled = locked;
    settingsAddInput.disabled = locked;
    for (const b of settingsBody.querySelectorAll('button')) b.disabled = locked || b.dataset.locked === 'true';
  }

  function itemList(title, items, emptyText, key, actions) {
    const box = el('details', 'sa-folder-items');
    box.open = openFolders.has(key);
    box.addEventListener('toggle', () => (box.open ? openFolders.add(key) : openFolders.delete(key)));
    box.append(el('summary', null, `${title} (${items.length})`));
    if (!items.length) {
      box.append(el('div', 'sa-note', emptyText));
      return box;
    }
    const list = box.appendChild(el('ul', 'sa-list sa-note'));
    for (const item of items) {
      const li = list.appendChild(el('li', `sa-item sa-item-${item.status}`));
      li.append(el('span', 'sa-item-label', item.label), el('span', 'sa-item-status', ` ${item.status}`));
      if (item.detail) li.append(el('span', null, ` - ${item.detail}`));
      if (actions) li.append(actions(item));
    }
    return box;
  }

  function rowButton(text, title, enabled, onClick) {
    const b = button(text, 'sa-folder-btn', (event) => {
      event.preventDefault();
      event.stopPropagation();
      onClick();
    });
    b.title = title;
    b.dataset.locked = String(!enabled);
    b.disabled = !enabled || settingsBusy;
    return b;
  }

  function settingsTemplates(row, rowIndex, key) {
    const folderValue = row.fixed ? null : row.resolved;
    const box = itemList('Templates', row.templates, 'No .md files in its templates/ folder.', `${key}\ntemplates`, (item) => {
      const tools = el('span', 'sa-item-tools');
      tools.append(
        rowButton('Edit', 'Edit this template', item.editable, () => openTemplateEditor(row, rowIndex, item)),
        rowButton('Delete', 'Delete this template file', Boolean(item.id), () => deleteTemplate(row, folderValue, item)),
      );
      return tools;
    });
    if (row.canWriteTemplates) {
      box.append(rowButton('New template', 'Create a template in this folder', true, () => openTemplateEditor(row, rowIndex, null)));
      box.lastChild.classList.add('sa-template-new');
    }
    return box;
  }

  function applySettings(raw) {
    settingsRaw = raw;
    renderSettings(settingsSummary(raw));
  }

  function renderSettings(summary) {
    settingsLoaded = summary;
    settingsBody.textContent = '';
    for (const [i, row] of summary.rows.entries()) {
      const key = row.resolved ?? `#${i}`;
      const folder = settingsBody.appendChild(el('details', `sa-folder${row.fixed ? ' sa-folder-fixed' : ''}`));
      folder.open = openFolders.has(key);
      folder.addEventListener('toggle', () => (folder.open ? openFolders.add(key) : openFolders.delete(key)));
      const head = folder.appendChild(el('summary', 'sa-folder-head'));
      head.append(el('span', 'sa-folder-title', row.title));
      if (row.statusText) head.append(el('span', row.status === 'error' ? 'sa-folder-status sa-error' : 'sa-folder-status sa-muted', row.statusText));
      if (!row.fixed) {
        const tools = head.appendChild(el('span', 'sa-folder-tools'));
        tools.append(
          rowButton('↑', 'Move up: earlier folders win', row.canUp, () => saveSettings(editFolders(settingsLoaded, { move: row.listIndex, delta: -1 }))),
          rowButton('↓', 'Move down', row.canDown, () => saveSettings(editFolders(settingsLoaded, { move: row.listIndex, delta: 1 }))),
          rowButton('✕', 'Remove from the list (nothing is deleted on disk)', row.canRemove, () => saveSettings(editFolders(settingsLoaded, { remove: row.listIndex }))),
        );
      }
      if (row.resolved && row.title !== row.resolved && !row.title.startsWith(row.resolved)) folder.append(el('div', 'sa-note', `Resolved path: ${row.resolved}`));
      folder.append(itemList('Workflows', row.workflows, 'No .json files in its workflows/ folder.', `${key}\nworkflows`));
      folder.append(settingsTemplates(row, i, key));
      if (!row.fixed) folder.append(itemList('Prompts', row.prompts, 'No .md files in its prompts/ folder.', `${key}\nprompts`));
      if (row.note) folder.append(el('div', 'sa-error', row.note));
    }
  }

  async function loadSettings() {
    applySettings(await getJson('/api/superagent/settings'));
  }

  async function openSettings() {
    showError(settingsError, null);
    settingsLoaded = null;
    settingsBody.textContent = 'Loading…';
    settingsModal.showModal();
    setSettingsBusy(true);
    try {
      await loadSettings();
    } catch (err) {
      settingsBody.textContent = '';
      showError(settingsError, err);
    } finally {
      setSettingsBusy(false);
    }
  }

  // --- Template editor (opened over Settings) ---

  const templateModal = document.getElementById('superagentTemplateModal');
  const templateError = document.getElementById('superagentTemplateError');
  const templateFields = {
    name: document.getElementById('superagentTemplateName'),
    idea: document.getElementById('superagentTemplateIdea'),
    title: document.getElementById('superagentTemplateJobTitle'),
    workflow: document.getElementById('superagentTemplateWorkflow'),
    mode: document.getElementById('superagentTemplateMode'),
    inPlace: document.getElementById('superagentTemplateInPlace'),
    commitTests: document.getElementById('superagentTemplateCommitTests'),
  };
  const templateSave = document.getElementById('superagentTemplateSave');
  let templateTarget = null;
  document.getElementById('superagentTemplateCancel').addEventListener('click', () => templateModal.close());

  function openTemplateEditor(row, rowIndex, item) {
    const raw = item ? settingsRaw?.folders?.[rowIndex]?.templates?.find((t) => t.id === item.id && t.file === item.file) : null;
    templateTarget = { folder: row.fixed ? null : row.resolved, id: item ? item.id : null };
    document.getElementById('superagentTemplateTitle').textContent = item ? `Edit template: ${item.label}` : 'New template';
    const values = templateFormValues(raw);
    const ids = settingsRaw?.workflowIds ?? [];
    const select = templateFields.workflow;
    select.textContent = '';
    const choices = [{ id: '', name: '(not set)' }, ...ids];
    if (values.workflow && !ids.some((w) => w.id === values.workflow)) choices.push({ id: values.workflow, name: `${values.workflow} (not installed here)` });
    for (const w of choices) {
      const option = el('option', null, w.id && w.name !== w.id ? `${w.name} (${w.id})` : w.name);
      option.value = w.id;
      select.append(option);
    }
    for (const [key, input] of Object.entries(templateFields)) input.value = values[key];
    showError(templateError, null);
    templateSave.disabled = false;
    templateModal.showModal();
  }

  document.getElementById('superagentTemplateForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!templateTarget || templateSave.disabled) return;
    const values = Object.fromEntries(Object.entries(templateFields).map(([key, input]) => [key, input.value]));
    const template = templatePayload(values);
    const { folder, id } = templateTarget;
    showError(templateError, null);
    templateSave.disabled = true;
    try {
      const result = await postJson(`/api/superagent/templates/${id ? 'update' : 'create'}`, id ? { folder, id, template } : { folder, template });
      applySettings(result.settings);
      if (newJobModal.open) loadJobTemplates();
      templateModal.close();
    } catch (err) {
      showError(templateError, err);
    } finally {
      templateSave.disabled = false;
    }
  });

  async function deleteTemplate(row, folder, item) {
    if (settingsBusy) return;
    if (!confirm(`Delete the template "${item.label}"? Its file ${row.templatesDir}/${item.file} is removed.`)) return;
    showError(settingsError, null);
    setSettingsBusy(true);
    try {
      const result = await postJson('/api/superagent/templates/delete', { folder, id: item.id });
      applySettings(result.settings);
      if (newJobModal.open) loadJobTemplates();
    } catch (err) {
      showError(settingsError, err);
    } finally {
      setSettingsBusy(false);
    }
  }

  async function saveSettings(userFolders) {
    if (settingsBusy || userFolders === null) return false;
    showError(settingsError, null);
    setSettingsBusy(true);
    try {
      applySettings(await postJson('/api/superagent/settings', { userFolders }));
      // The New job picker lists the folders' workflows: refetch now when
      // the dialog is open with a primary folder, else on its next open.
      workflowFor = null;
      if (newJobModal.open && primaryInput.value.trim()) loadWorkflows();
      if (newJobModal.open) loadJobTemplates();
      return true;
    } catch (err) {
      showError(settingsError, err);
      return false;
    } finally {
      setSettingsBusy(false);
    }
  }

  document.getElementById('superagentSettingsForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    const value = settingsAddInput.value.trim();
    if (!value) return;
    if (await saveSettings(editFolders(settingsLoaded, { add: value }))) settingsAddInput.value = '';
  });
  settingsBrowse.addEventListener('click', () => {
    if (!settingsLoaded || settingsBusy) return;
    dirBrowser.open(browseStartPath(settingsLoaded), (picked) => saveSettings(editFolders(settingsLoaded, { add: picked })));
  });

  // One handoff per job, kept across polls and job switches, so a
  // retrospective whose tab did not open is reopened, never created twice.
  const handoffs = new Map();
  function handoffFor(jobId) {
    if (!handoffs.has(jobId)) {
      handoffs.set(jobId, createHandoff({
        openWindow: (url) => window.open(url, '_blank'),
        postJson: (selector) => postJson(`/api/superagent/jobs/${encodeURIComponent(jobId)}/retrospective`, selector),
      }));
    }
    return handoffs.get(jobId);
  }

  // Runs inside the click: start() opens the handoff page before it POSTs.
  function retrospective(selector) {
    const jobId = detail.jobId;
    const key = JSON.stringify(selector);
    const pending = handoffFor(jobId).start(selector);
    jobPane.setRetroState(key, { status: 'starting' }, jobId);
    pending.then(
      ({ status, session }) => jobPane.setRetroState(key, status === 'opened' ? null : { status: 'pending', name: session.name }, jobId),
      (err) => jobPane.setRetroState(key, { status: 'error', error: errorText(err) }, jobId),
    );
  }

  function showError(target, err) {
    target.textContent = err ? errorText(err) : '';
    target.hidden = !err;
  }

  // An answer that lands after the user picked another job is not shown on it.
  function showErrorFor(jobId, target, err) {
    if (selectedId === jobId) showError(target, err);
  }

  // onSettled runs before the refresh, so a re-render already sees its effect.
  async function act(name, target, payload = {}, { onSettled } = {}) {
    const jobId = selectedId;
    showError(target, null);
    try {
      await postJson(`/api/superagent/jobs/${encodeURIComponent(jobId)}/${name}`, payload);
      return true;
    } catch (err) {
      showErrorFor(jobId, target, err);
      return false;
    } finally {
      onSettled?.();
      await refresh();
    }
  }

  // Polls re-render the button while a stop is pending, so the pending state
  // lives in stopsPending, not on the button.
  function stopButton(target) {
    const jobId = selectedId;
    const label = () => (stopsPending.has(jobId) ? 'Stopping…' : 'Stop job');
    const stop = button(label(), 'btn-danger', async () => {
      const kept = detail?.status === 'provisioning'
        ? 'Its half-made worktree is removed; finished worktrees and branches are kept.'
        : 'Its worktree and branch are kept.';
      if (!confirm(`Stop this job? Its live worker is closed and the job cannot be resumed. ${kept}`)) return;
      stopsPending.add(jobId);
      stop.disabled = true;
      stop.textContent = label();
      if (!(await act('stop', target, {}, { onSettled: () => stopsPending.delete(jobId) }))) {
        stop.disabled = false;
        stop.textContent = label();
      }
    });
    stop.disabled = stopsPending.has(jobId);
    return stop;
  }

  function section(title) {
    const box = el('div', 'sa-section');
    box.append(el('h3', 'sa-subheading', title));
    return box;
  }

  function branchLine(repo) {
    const li = el('li', null, `${repo.id}: ${detail.finalBranch ?? detail.branch ?? '—'}`);
    if (repo.inPlace) li.append(' ', el('span', 'sa-marker', 'in place'));
    return li;
  }

  // The job pane lives in its own module; this only picks between it and a
  // one-line notice (no job selected, loading, or the job could not be read).
  function renderMiddle() {
    let notice = null;
    if (!selectedId) notice = 'Select a job, or create one with + New job.';
    else if (detailError && !detail) notice = errorText(detailError);
    else if (!detail) notice = 'Loading…';
    middleNotice.className = detailError && !detail ? 'sa-error' : 'sa-placeholder';
    middleNotice.textContent = notice ?? '';
    middleNotice.hidden = notice == null;
    paneRoot.hidden = notice != null;
    if (notice == null) jobPane.render(detail);
  }

  // --- Artifact viewer (read-only; Markdown and JSON rendered) ---

  const viewer = document.getElementById('superagentArtifactModal');
  const viewerTitle = document.getElementById('superagentArtifactTitle');
  const viewerText = document.getElementById('superagentArtifactText');
  const viewerNote = document.getElementById('superagentArtifactNote');
  const viewerDownload = document.getElementById('superagentArtifactDownload');
  document.getElementById('superagentArtifactClose').addEventListener('click', () => viewer.close());
  // The artifact as last loaded into the viewer; Download saves exactly that.
  let shownArtifact = null;

  function setDownload(artifact) {
    shownArtifact = artifact && !artifact.truncated ? artifact : null;
    viewerDownload.disabled = !shownArtifact;
    viewerDownload.title = shownArtifact
      ? `Save ${artifactFileName(artifact.path)}`
      : (artifact?.truncated ? 'Too large to download here: only the first part was read.' : 'Nothing to download.');
  }

  viewerDownload.addEventListener('click', () => {
    if (!shownArtifact) return;
    const url = URL.createObjectURL(new Blob([shownArtifact.text], { type: artifactMimeType(shownArtifact.path) }));
    const a = document.createElement('a');
    a.href = url;
    a.download = artifactFileName(shownArtifact.path);
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  });

  const artifactUrl = (jobId, key) => `/api/superagent/jobs/${encodeURIComponent(jobId)}/artifacts/${encodeURIComponent(key)}`;

  function viewerMessage(text, className = 'sa-muted') {
    viewerText.replaceChildren(el('div', className, text));
  }

  async function openArtifact(jobId, key) {
    viewerTitle.textContent = key;
    viewerMessage('Loading…');
    viewerNote.hidden = true;
    setDownload(null);
    if (!viewer.open) viewer.showModal();
    try {
      const artifact = await getJson(artifactUrl(jobId, key));
      viewerTitle.textContent = `${key} · ${artifact.path}`;
      setDownload(artifact);
      if (artifact.text) viewerText.replaceChildren(renderArtifactBody(artifact));
      else viewerMessage('Empty: the file exists but has nothing in it yet.');
      const notes = [];
      if (artifact.source === 'snapshot') notes.push(ARTIFACT_STATE.snapshot);
      if (artifact.truncated) notes.push('Truncated: only the first part of this file is shown.');
      viewerNote.textContent = notes.join(' · ');
      viewerNote.hidden = !notes.length;
    } catch (err) {
      viewerMessage(artifactErrorText(err));
    }
  }

  // --- Inspect: a live attempt opens its watch-only tab; a finished one opens
  // its transcript in the read-only history modal over this tab. ---

  const historyPane = initHistoryPane({
    modal: document.getElementById('historyModal'),
    body: document.getElementById('historyBody'),
    closeButton: document.getElementById('historyCloseBtn'),
    titleEl: document.getElementById('historyTitle'),
    exportButton: document.getElementById('historyExportBtn'),
  });

  async function inspect(attempt) {
    if (attempt.live && attempt.sessionId) {
      window.open(`/?attach=${encodeURIComponent(attempt.sessionId)}`, '_blank');
      return;
    }
    const { jobId, title } = detail;
    showError(middleError, null);
    try {
      const { claudeSessionId, cwd } = await getJson(`/api/superagent/jobs/${encodeURIComponent(jobId)}/attempts/${encodeURIComponent(attempt.attemptId)}/transcript`);
      const scope = [attempt.phase, attempt.task].filter(Boolean).join(' / ');
      historyPane.open({ sessionId: claudeSessionId, cwd, label: `${title} · ${scope} · ${attempt.role ?? 'worker'} #${attempt.n}`, provider: 'claude', assistantLabel: 'Claude' });
    } catch (err) {
      showErrorFor(jobId, middleError, err);
    }
  }

  // Ready to try shows its artifacts inline; each is fetched once per
  // needs-you entry, then the pane re-renders. A failed fetch stays shown and
  // is tried again on every poll (retryFailedArtifacts); renderRight rebuilds
  // the box only when what it shows changes (artifactsShownKey).
  function fetchArtifact(jobId, cacheKey, key) {
    getJson(artifactUrl(jobId, key))
      .then((a) => ({ text: a.text, path: a.path, source: a.source }), (err) => ({ error: artifactErrorText(err), code: err?.code, jobId, key }))
      .then((value) => {
        artifactCache.set(cacheKey, value);
        renderRight();
      });
  }

  function cachedArtifact(jobId, entryKey, key) {
    const cacheKey = `${entryKey}|${key}`;
    if (!artifactCache.has(cacheKey)) {
      artifactCache.set(cacheKey, null);
      fetchArtifact(jobId, cacheKey, key);
    }
    return artifactCache.get(cacheKey);
  }

  function retryFailedArtifacts() {
    for (const [cacheKey, value] of artifactCache) {
      if (!value?.error || value.retrying) continue;
      value.retrying = true;
      fetchArtifact(value.jobId, cacheKey, value.key);
    }
  }

  // --- Right: needs you, router, browser notifications ---

  const notifyRow = right.appendChild(el('div', 'sa-notify'));
  const rightError = right.appendChild(el('div', 'sa-error'));
  rightError.hidden = true;
  const liveBox = right.appendChild(el('div'));
  const companionBox = right.appendChild(el('div', 'sa-companion-slot'));
  const needsYouBox = right.appendChild(el('div'));
  const routerBox = right.appendChild(el('div', 'sa-router'));
  let needsYouShown = null;
  let liveShown = null;
  let companionShown = null;
  // Stepper drafts by request id and hand-over states by `${jobId}|${attemptId}`
  // outlive the card's rebuilds.
  const liveDrafts = new Map();
  const handOverState = new Map();

  function renderLive() {
    const turn = detail?.jobId === selectedId ? detail.yourTurn : null;
    const shown = turn
      ? [detail.jobId, turn.attemptId, turn.status, turn.waitId, (turn.requests || []).length, turn.handedOver, turn.companion?.state].join('|')
      : 'none';
    if (shown !== liveShown) {
      liveShown = shown;
      liveBox.textContent = '';
      if (turn) {
        const jobId = detail.jobId;
        liveBox.append(buildLiveTurnCard(turn, {
          jobId,
          drafts: liveDrafts,
          handOverState,
          onOpenSession: (t) => window.open(`/?attach=${encodeURIComponent(t.sessionId)}`, '_blank'),
          onHandOver: (id, t) => handOver(id, t),
          onDecide: (body) => decideLive(jobId, turn, body),
          onReply: (text) => replyLive(jobId, turn, text),
          onDraft: (requestId, state) => liveDrafts.set(requestId, state),
        }));
      }
    }
    const companion = turn?.companion ?? null;
    const companionKey = companion ? `${detail.jobId}|${companion.state}|${companion.proxyPort}` : 'none';
    if (companionKey !== companionShown) {
      companionShown = companionKey;
      companionBox.textContent = '';
      const block = buildCompanionBlock(companion);
      if (block) companionBox.append(block);
    }
  }

  function renderNotifyControl() {
    notifyRow.textContent = '';
    if (typeof Notification === 'undefined') {
      notifyRow.append(el('span', 'sa-muted', 'Browser notifications are not supported here'));
    } else if (Notification.permission === 'denied') {
      notifyRow.append(el('span', 'sa-muted', 'Blocked in browser settings'));
    } else if (Notification.permission === 'default') {
      notifyRow.append(button('Enable browser notifications', '', async () => {
        await requestBrowserNotifications();
        renderNotifyControl();
      }));
    }
    notifyRow.hidden = !notifyRow.childNodes.length;
  }

  // A merge agent's resolution waiting for review: the files it resolved and,
  // on request, each repo's diff (GET .../resolution), fetched once per click.
  function resolutionBlock(detail, resolution) {
    const parents = [...new Set((detail.mergeOffer?.repos ?? []).map((r) => r.parent).filter(Boolean))];
    const view = mergeResolutionView(resolution, parents);
    const block = el('div', 'sa-resolution');
    block.append(el('h3', 'sa-subheading', view.heading), el('div', 'sa-note', view.lead));
    if (view.summary) block.append(preBlock(view.summary));
    if (view.files.length) {
      const files = el('ul', 'sa-list');
      for (const f of view.files) files.append(el('li', null, f));
      block.append(files);
    }
    const diffs = el('div');
    const show = button(view.view.label, null, async () => {
      show.disabled = true;
      showError(rightError, null);
      try {
        const res = await getJson(`/api/superagent/jobs/${encodeURIComponent(detail.jobId)}/resolution`);
        diffs.replaceChildren(...res.repos.flatMap((r) => [
          el('div', 'sa-field-label', `${r.repo} · ${r.commit.slice(0, 7)}${r.truncated ? ' (cut short)' : ''}`),
          preBlock(r.error ?? r.diff ?? ''),
        ]));
        show.remove();
      } catch (err) {
        show.disabled = false;
        showErrorFor(detail.jobId, rightError, err);
      }
    });
    show.title = view.view.title;
    const actions = el('div', 'sa-actions');
    actions.append(show);
    block.append(actions, diffs);
    return block;
  }

  function preBlock(text, className = 'sa-pre') {
    return el('pre', className, text);
  }

  // `pick` extracts a part of the text (the brief's assumptions), which stays
  // Markdown whatever the file's own extension.
  function artifactBlock(label, value, pick = null) {
    const box = el('div', 'sa-section');
    box.append(el('h4', 'sa-subheading', label));
    if (value == null) box.append(el('div', 'sa-placeholder', 'Loading…'));
    else if (value.error) box.append(el('div', value.code === 'ERR_ARTIFACT_GONE' ? 'sa-muted' : 'sa-error', value.error));
    else {
      const text = pick ? pick(value.text) : value.text;
      if (text == null) box.append(preBlock('Not in the brief.'));
      else box.append(renderArtifactBody({ path: pick ? 'section.md' : value.path, text }));
      if (value.source === 'snapshot') box.append(el('div', 'sa-muted', ARTIFACT_STATE.snapshot));
    }
    return box;
  }

  function stuckLines(detailObj) {
    return Object.entries(detailObj ?? {})
      .filter(([key, value]) => key !== 'why' && value != null)
      .map(([key, value]) => `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
  }

  function buildNeedsYou(needsYou) {
    const box = el('div', 'sa-needs-you');
    if (needsYou.type === 'question') {
      box.append(el('h3', 'sa-subheading', 'Question'), preBlock(needsYou.text, 'sa-question'));
      if (needsYou.answerable) {
        const input = el('textarea', 'sa-answer');
        input.maxLength = ANSWER_MAX_CHARS;
        input.rows = 5;
        input.placeholder = 'Your answer';
        input.value = answerDrafts.get(needsYou.key) ?? '';
        const send = button('Send', 'btn-primary', async () => {
          send.disabled = true;
          if (await act('answer', rightError, { text: input.value, needsYouSeq: needsYou.seq })) answerDrafts.delete(needsYou.key);
          else send.disabled = !input.value.trim();
        });
        send.disabled = !input.value.trim();
        input.addEventListener('input', () => {
          answerDrafts.set(needsYou.key, input.value);
          send.disabled = !input.value.trim();
        });
        const row = el('div', 'sa-actions');
        row.append(send, stopButton(rightError));
        box.append(input, row);
      } else {
        box.appendChild(el('div', 'sa-actions')).append(stopButton(rightError));
      }
    } else if (needsYou.type === 'ready-to-try') {
      box.append(el('h3', 'sa-subheading', 'Ready to try'));
      const branches = el('ul', 'sa-list');
      for (const r of detail.repos) branches.append(branchLine(r));
      box.append(branches);
      const resolution = needsYou.detail?.resolution;
      if (resolution) box.append(resolutionBlock(detail, resolution));
      // The final human phase's own inputs; the brief, when there is one,
      // is shown as its assumptions section as before.
      for (const key of detail.readyInputs.filter((k) => k !== 'idea' && k !== 'brief')) {
        box.append(artifactBlock(readyInputLabel(key), cachedArtifact(detail.jobId, needsYou.key, key)));
      }
      if (detail.readyInputs.includes('brief') || detail.artifacts.some((a) => a.key === 'brief')) {
        box.append(artifactBlock('Assumptions made for you', cachedArtifact(detail.jobId, needsYou.key, 'brief'), (text) => briefSection(text)));
      }
      const round = detail.feedbackRounds?.at(-1);
      if (round?.summary) {
        box.append(el('h3', 'sa-subheading', `Feedback ${round.round}: ${round.route}`), preBlock(round.summary));
        if (round.requirementChanges?.length) box.append(preBlock(round.requirementChanges.map((c) => `- ${c}`).join('\n')));
        if (round.route === 'separate' && round.idea) {
          box.append(el('h3', 'sa-subheading', 'Idea for a separate job'), preBlock(round.idea));
          const copy = button('Copy idea', null, async () => {
            try {
              await navigator.clipboard.writeText(round.idea);
              copy.textContent = 'Copied';
            } catch (err) {
              showError(rightError, err);
            }
          });
          box.appendChild(el('div', 'sa-actions')).append(copy);
        }
      }
      const branchLabel = el('label', 'sa-field');
      const branchInput = el('input');
      branchInput.type = 'text';
      branchInput.value = branchDrafts.get(needsYou.key) ?? detail.branchSuggestion ?? '';
      branchInput.addEventListener('input', () => branchDrafts.set(needsYou.key, branchInput.value));
      branchLabel.append(el('span', 'sa-field-label', 'Branch'), branchInput);
      box.append(branchLabel);
      const offer = detail.mergeOffer;
      let mergeInput = null;
      if (offer?.available) {
        const mergeKey = `merge|${needsYou.key}`;
        const parents = [...new Set(offer.repos.map((r) => r.parent))].join(', ');
        const mergeLabel = el('label', 'sa-check');
        mergeInput = el('input');
        mergeInput.type = 'checkbox';
        mergeInput.checked = mergeDrafts.get(mergeKey) ?? offer.default;
        mergeInput.addEventListener('change', () => mergeDrafts.set(mergeKey, mergeInput.checked));
        mergeLabel.append(mergeInput, el('span', null, `Merge into ${parents} and push`));
        mergeLabel.title = 'Merge the branch into the branch the job started from, push that branch, then remove the job branch and worktree. A failed push keeps them.';
        box.append(mergeLabel);
      } else if (offer?.note) {
        box.append(el('div', 'sa-note', offer.note));
      }
      const row = el('div', 'sa-actions');
      const accept = button('Accept', 'btn-primary', async () => {
        accept.disabled = true;
        const branch = branchInput.value.trim();
        const payload = { needsYouSeq: needsYou.seq, ...(branch && { branch }), ...(mergeInput && { merge: mergeInput.checked }) };
        if (!(await act('accept', rightError, payload))) accept.disabled = false;
      });
      accept.title = mergeInput ? 'Mark the job done and rename the branch; merge and push when the box above is ticked.' : 'Mark the job done and rename the branch. Nothing is merged or pushed.';
      row.append(accept);
      if (detail.canGiveFeedback) {
        const feedbackKey = `feedback|${needsYou.key}`;
        const feedback = el('textarea', 'sa-answer');
        feedback.maxLength = ANSWER_MAX_CHARS;
        feedback.rows = 4;
        feedback.placeholder = 'What should change? Give feedback instead of accepting.';
        feedback.value = answerDrafts.get(feedbackKey) ?? '';
        feedback.addEventListener('input', () => answerDrafts.set(feedbackKey, feedback.value));
        const give = button('Give feedback', null, async () => {
          give.disabled = true;
          if (await act('feedback', rightError, { needsYouSeq: needsYou.seq, text: feedback.value })) answerDrafts.delete(feedbackKey);
          else give.disabled = false;
        });
        give.title = 'Send this back to the team: it is routed as a fix, a sub-plan or a separate job, then the job returns here.';
        box.append(feedback);
        row.append(give);
      }
      row.append(stopButton(rightError));
      box.append(row);
    } else if (needsYou.type === 'checkpoint') {
      const { phase, stage, artifacts = [] } = needsYou.checkpoint ?? {};
      box.append(el('h3', 'sa-subheading', 'Checkpoint'), el('div', 'sa-reason', `Stage done: ${stage ?? phase ?? '—'}`));
      if (artifacts.length) {
        const chips = box.appendChild(el('div', 'sa-artifacts'));
        for (const key of artifacts) {
          const chip = chips.appendChild(el('button', 'sa-artifact-chip', detail.artifacts.find((a) => a.key === key)?.label ?? key));
          chip.type = 'button';
          chip.addEventListener('click', () => openArtifact(detail.jobId, key));
        }
      }
      if (detail.lastUnchanged) box.append(el('div', 'sa-note', 'The last revise changed nothing:'), preBlock(detail.lastUnchanged));
      const row = el('div', 'sa-actions');
      const send = (action, text) => act('checkpoint', rightError, { needsYouSeq: needsYou.seq, action, text });
      const next = button('Continue', 'btn-primary', async () => {
        next.disabled = true;
        if (!(await send('continue'))) next.disabled = false;
      });
      next.title = 'Go on to the next stage';
      row.append(next);
      if (needsYou.actions?.feedback) {
        const input = el('textarea', 'sa-answer');
        input.maxLength = ANSWER_MAX_CHARS;
        input.rows = 4;
        input.placeholder = 'What should change in this stage?';
        input.value = answerDrafts.get(needsYou.key) ?? '';
        const feedback = button('Send feedback', null, async () => {
          feedback.disabled = true;
          if (await send('feedback', input.value)) answerDrafts.delete(needsYou.key);
          else feedback.disabled = !input.value.trim();
        });
        feedback.title = 'Run this stage again with your note';
        feedback.disabled = !input.value.trim();
        input.addEventListener('input', () => {
          answerDrafts.set(needsYou.key, input.value);
          feedback.disabled = !input.value.trim();
        });
        box.append(input);
        row.append(feedback);
      }
      row.append(stopButton(rightError));
      box.append(row);
    } else if (needsYou.reason === 'folder-changed') {
      // Not terminal: the supervisor re-checks the folder every heartbeat.
      box.append(el('h3', 'sa-subheading', 'Paused'), preBlock(needsYou.text ?? ''));
      box.append(el('div', 'sa-note', 'The job continues on its own once the folder is back.'));
      box.appendChild(el('div', 'sa-actions')).append(stopButton(rightError));
    } else {
      const mergeHelp = needsYou.acceptable ? mergeStuckView(needsYou.detail) : null;
      if (mergeHelp) {
        box.append(el('h3', 'sa-subheading', mergeHelp.heading), el('div', 'sa-reason', mergeHelp.lead));
        if (mergeHelp.reasons.length) box.append(preBlock(mergeHelp.reasons.join('\n\n')));
        if (mergeHelp.conflicts.length) box.append(el('h4', 'sa-subheading', 'Conflicting files'), preBlock(mergeHelp.conflicts.join('\n')));
        const options = box.appendChild(el('ol', 'sa-list'));
        for (const text of mergeHelp.options) options.append(el('li', null, text));
        if (mergeHelp.manual) box.append(el('h4', 'sa-subheading', 'Merge by hand'), preBlock(mergeHelp.manual));
      } else {
        box.append(el('h3', 'sa-subheading', 'Stuck'));
        box.append(el('div', 'sa-reason', needsYou.detail?.why ?? needsYou.type));
        const lines = stuckLines(needsYou.detail);
        if (lines.length) box.append(preBlock(lines.join('\n')));
      }
      const row = el('div', 'sa-actions');
      if (needsYou.retryable) {
        const input = el('textarea', 'sa-answer');
        input.maxLength = ANSWER_MAX_CHARS;
        input.rows = 3;
        input.placeholder = mergeHelp ? 'Optional note for the merge agent' : 'Optional note for the next attempt';
        input.value = answerDrafts.get(needsYou.key) ?? '';
        input.addEventListener('input', () => answerDrafts.set(needsYou.key, input.value));
        const retry = button(mergeHelp?.retry.label ?? 'Retry', 'btn-primary', async () => {
          retry.disabled = true;
          if (await act('retry', rightError, { needsYouSeq: needsYou.seq, note: input.value })) answerDrafts.delete(needsYou.key);
          else retry.disabled = false;
        });
        retry.title = mergeHelp?.retry.title ?? 'Run this step again: earlier failed attempts stop counting, and the next one continues from the last attempt\'s handoff.md if it wrote one.';
        box.append(input);
        row.append(retry);
      }
      const override = needsYou.testOverride;
      if (override) {
        const allow = button('Allow test commits and accept this result', null, async () => {
          allow.disabled = true;
          const name = `attempts/${encodeURIComponent(override.attemptId)}/accept-result`;
          if (!(await act(name, rightError, { needsYouSeq: needsYou.seq }))) allow.disabled = false;
        });
        row.append(allow);
      }
      if (mergeHelp) {
        const plain = button('Accept without merging', null, async () => {
          plain.disabled = true;
          if (!(await act('accept', rightError, { needsYouSeq: needsYou.seq, merge: false }))) plain.disabled = false;
        });
        plain.title = 'Mark the job done. Nothing is merged or pushed; the branch and its worktree stay.';
        row.append(plain);
      }
      row.append(stopButton(rightError));
      box.append(row);
      if (override) box.append(el('div', 'sa-note', 'Turns Commit tests on for this job and accepts the worker\'s last result without running it again. Later steps still run.'));
      else if (needsYou.testOverrideRefused) box.append(el('div', 'sa-muted', `Can't accept this result without a rerun: ${needsYou.testOverrideRefused}`));
    }
    return box;
  }

  function renderRouter() {
    routerBox.textContent = '';
    const box = section('Router');
    if (status?.router === 'off') box.append(el('div', 'sa-muted', 'Router off: no apiKeyHelper'));
    const router = detail?.router;
    if (router && (status?.router !== 'off' || router.decisions.length)) {
      box.append(el('p', 'sa-note', 'Decides what happens after a step fails: retry it or ask you.'));
      const facts = box.appendChild(el('dl', 'sa-router-summary'));
      const fact = (term, value) => facts.append(el('dt', null, term), el('dd', null, value));
      fact('Model', router.model ?? '—');
      fact('Calls', String(router.calls));
      fact('Last request', `${router.lastRequestTokens ?? '—'} of ${router.maxInputTokens ?? '?'} tokens allowed`);
      box.append(renderRouterLog(router, detail.attempts));
    }
    routerBox.append(box);
  }

  function renderRight() {
    renderNotifyControl();
    renderLive();
    const needsYou = detail?.jobId === selectedId ? detail.needsYou : null;
    const loaded = needsYou?.type === 'ready-to-try' ? artifactsShownKey(artifactCache, needsYou.key) : '';
    // Rebuilt only when the entry changes, so a poll never wipes a draft answer.
    const shown = needsYou ? `${needsYou.key}|${loaded}` : `none|${selectedId}|${detail ? 'loaded' : ''}|${detail?.merging ? 'merging' : ''}`;
    if (shown !== needsYouShown) {
      needsYouShown = shown;
      needsYouBox.textContent = '';
      if (needsYou) needsYouBox.append(buildNeedsYou(needsYou));
      else if (selectedId && detail?.merging) needsYouBox.append(el('div', 'sa-note', `A merge agent is resolving the conflicts merging ${detail.merging.branch} into ${detail.merging.parents.join(', ') || 'its parent branch'}. If it succeeds, the job is merged, pushed and finished on its own; if not, this pane says what to do.`));
      else if (selectedId && detail) needsYouBox.append(el('div', 'sa-placeholder', 'Nothing needs you on this job.'));
    }
    renderRouter();
  }

  // --- Status, selection, polling ---

  function renderStatus() {
    notice.textContent = '';
    const state = status?.state;
    if (state === 'ready') {
      notice.hidden = true;
      panes.hidden = false;
      return;
    }
    panes.hidden = true;
    notice.hidden = false;
    if (state === 'not-owner') {
      const text = `Superagent is running in the Cockpit on port ${status.ownerPort ?? 'unknown'}`;
      if (status.ownerPort == null) notice.append(text);
      else {
        const link = el('a', null, text);
        link.href = `http://127.0.0.1:${status.ownerPort}/?view=superagent`;
        notice.append(link);
      }
    } else if (state === 'error') {
      notice.append(el('span', 'sa-error-text', status.error || 'Superagent failed to start'));
    } else if (state === 'initialising' || state == null) {
      notice.append('Starting…');
    } else {
      notice.append('Superagent is not running');
    }
  }

  function render() {
    renderStatus();
    if (status?.state !== 'ready') return;
    renderJobList();
    renderMiddle();
    renderRight();
  }

  function select(jobId) {
    if (jobId === selectedId) return;
    selectedId = jobId;
    detail = null;
    detailError = null;
    showError(middleError, null);
    showError(rightError, null);
    const url = new URL(location.href);
    if (jobId) url.searchParams.set('job', jobId);
    else url.searchParams.delete('job');
    history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
    render();
    refresh();
  }

  async function poll() {
    let list;
    try {
      const res = await fetch('/api/superagent');
      if (res.status === 401) {
        gate.show();
        return;
      }
      if (!res.ok) return;
      gate.hide();
      list = await res.json();
    } catch {
      return; // best-effort: a failed poll leaves the last-known view showing
    }
    status = list.status;
    jobs = list.jobs ?? [];
    const jobId = selectedId;
    if (status?.state === 'ready' && jobId) {
      try {
        const fresh = await getJson(`/api/superagent/jobs/${encodeURIComponent(jobId)}`);
        if (jobId === selectedId) {
          detail = fresh;
          detailError = null;
        }
      } catch (err) {
        if (jobId === selectedId && err.status === 404) {
          detail = null;
          detailError = err;
        }
      }
    }
    retryFailedArtifacts();
    render();
  }

  // A refresh asked for mid-poll (a new selection, an action) polls once more
  // afterwards, so it never settles on data fetched before the change.
  function refresh() {
    if (refreshing) {
      pollAgain = true;
      return refreshing;
    }
    refreshing = (async () => {
      do {
        pollAgain = false;
        await poll();
      } while (pollAgain);
    })().finally(() => { refreshing = null; });
    return refreshing;
  }

  renderStatus();
  refresh();
  setInterval(() => {
    if (document.visibilityState === 'visible') refresh();
  }, POLL_MS);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') refresh();
  });
}
