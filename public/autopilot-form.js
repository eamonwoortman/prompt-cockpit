// Create/edit modal for one pilot. Mostly wiring around pickers that already
// exist: dir-browser.js for the folder, provider-catalog.js for the provider's
// effort list, and permissions.js for the mode list (shared verbatim with the
// server via static-files.js's SHARED_SRC_FILES, so the option list here and
// the server's own validation are literally the same array).
//
// The agent and the permission mode are native radiogroups (`fields.provider`
// and `fields.mode` are their containers), read and written only through
// providerValue()/setProvider() and modeValue()/setMode().
//
// Two misconfigurations the form is required to warn about, because both are
// silently ineffective rather than loudly wrong:
//   1. `default` mode with "pick the recommended answer" - the mode still
//      parks on ordinary tool-permission prompts, since the mode governs
//      those, not the input policy.
//   2. A Grok or Codex pilot with "pick the recommended answer" -
//      AskUserQuestion is Claude-only, so the field does nothing at all. The
//      field is HIDDEN for those providers rather than left to look active.
// Each warning is written under the field it is about (fields.modeWarn,
// inputPolicyWarn, gateWarn, windowWarn).
import { PERMISSION_MODES, AUTO_ALLOW_MODES } from '/permissions.js';
import { WEEKDAY_LABELS, formatMinuteOfDay, modeCards, upcomingRuns, describeUpcoming, gateNeedsConfirm, gateConfirmText } from '/autopilot-format.js';
import { nextRunAt } from '/autopilot-schedule.js';
import { attachRecentFolders } from '/recent-folder-field.js';

const PREVIEW_COUNT = 4;
const PREVIEW_REFRESH_MS = 60_000;
const PREVIEW_INVALID = 'Fix the schedule above to see the next runs.';

function minuteOfDayFromTimeInput(value) {
  const [h, m] = String(value || '').split(':').map(Number);
  if (!Number.isInteger(h) || !Number.isInteger(m)) return null;
  return h * 60 + m;
}

function groupValue(group) {
  return group.querySelector('input[type="radio"]:checked')?.value ?? '';
}

// Checks the radio whose value matches; returns false (and checks nothing)
// when there is none.
function setGroupValue(group, value) {
  let found = false;
  for (const input of group.querySelectorAll('input[type="radio"]')) {
    input.checked = input.value === value;
    if (input.checked) found = true;
  }
  return found;
}

function setSlot(slot, texts) {
  slot.textContent = '';
  for (const text of texts) {
    const line = document.createElement('div');
    line.textContent = text;
    slot.append(line);
  }
  slot.hidden = texts.length === 0;
}

export function initAutopilotForm({
  modal, form, titleEl, errorEl, fields, cancelBtn, browseBtn,
  getProviderCatalog, openDirBrowser, onSaved,
}) {
  let editingId = null;
  let editingPilot = null;
  let draft = null;
  // The provider and effort the form was opened with, kept until the catalog
  // can show them: a form opened before /api/providers resolves would
  // otherwise fall back to the first provider and a blank effort, and save that.
  let wantedProvider = null;
  let wantedEffort = null;
  let savedOk = false;
  let previewTimer = null;

  const recentFolders = attachRecentFolders({
    input: fields.cwd,
    anchor: fields.cwd.closest('.sa-recent-anchor'),
  });

  const providerValue = () => groupValue(fields.provider);
  const modeValue = () => groupValue(fields.mode);
  function setProvider(id) {
    if (setGroupValue(fields.provider, id)) return;
    const first = fields.provider.querySelector('input[type="radio"]');
    if (first) first.checked = true;
  }
  function setMode(mode) {
    setGroupValue(fields.mode, mode);
  }

  // Weekday chips, built once.
  const weekdayInputs = [];
  for (let day = 0; day < 7; day++) {
    const label = document.createElement('label');
    label.className = 'ap-chip-toggle';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.className = 'visually-hidden';
    input.checked = true;
    input.addEventListener('change', renderWarnings);
    const text = document.createElement('span');
    text.textContent = WEEKDAY_LABELS[day];
    label.append(input, text);
    fields.weekdays.append(label);
    weekdayInputs.push(input);
  }

  // One card per mode. The set does not depend on the agent.
  function fillModes() {
    fields.mode.textContent = '';
    for (const card of modeCards(PERMISSION_MODES, AUTO_ALLOW_MODES)) {
      const label = document.createElement('label');
      label.className = 'ap-mode-card';
      const input = document.createElement('input');
      input.type = 'radio';
      input.name = 'apMode';
      input.value = card.mode;
      const name = document.createElement('span');
      name.className = 'ap-mode-name';
      name.textContent = card.label;
      const text = document.createElement('span');
      text.className = 'ap-mode-text';
      text.textContent = card.text;
      label.append(input, name, text);
      if (card.unattended) {
        const marker = document.createElement('span');
        marker.className = 'sa-marker';
        marker.textContent = 'writes unattended';
        label.append(marker);
      }
      fields.mode.append(label);
    }
    setMode('default');
  }

  // createProviderCatalog returns { add, get, has, list, label, validate }
  // (public/provider-catalog.js:89) - list() yields descriptors, not ids.
  function fillProviders() {
    const catalog = getProviderCatalog();
    const previous = wantedProvider ?? providerValue();
    fields.provider.textContent = '';
    for (const descriptor of catalog.list()) {
      const label = document.createElement('label');
      const input = document.createElement('input');
      input.type = 'radio';
      input.name = 'apProvider';
      input.value = descriptor.id;
      const text = document.createElement('span');
      text.textContent = catalog.label(descriptor.id);
      label.append(input, text);
      fields.provider.append(label);
    }
    setProvider(previous && catalog.has(previous) ? previous : '');
    if (wantedProvider && catalog.has(wantedProvider)) wantedProvider = null;
  }

  function fillEfforts() {
    const catalog = getProviderCatalog();
    // The server's providerDetails() puts the effort list under
    // `launch.efforts` (src/provider-registry.js:177-187), and the catalog
    // spreads that payload onto the descriptor verbatim. Empty until
    // /api/providers resolves, which is why app.js calls refreshProviders()
    // afterwards.
    const efforts = catalog.get(providerValue())?.launch?.efforts || [];
    const previous = fields.effort.value || wantedEffort || '';
    fields.effort.textContent = '';
    const blank = document.createElement('option');
    blank.value = '';
    blank.textContent = '(provider default)';
    fields.effort.append(blank);
    for (const effort of efforts) {
      const option = document.createElement('option');
      option.value = effort;
      option.textContent = effort;
      fields.effort.append(option);
    }
    // An effort the new provider does not support must not silently survive a
    // provider switch - the server would 400 on save.
    fields.effort.value = efforts.includes(previous) ? previous : '';
    if (wantedEffort && efforts.includes(wantedEffort)) wantedEffort = null;
  }

  function renderWarnings() {
    const claude = providerValue() === 'claude';
    const mode = modeValue();
    const modeWarnings = [];
    const policyWarnings = [];
    const gateWarnings = [];
    const windowWarnings = [];

    // Misconfiguration 2: hide the control entirely for a provider that has
    // no AskUserQuestion, rather than leaving a setting that does nothing.
    fields.inputPolicyRow.hidden = !claude;
    if (!claude) fields.inputPolicy.value = 'ask';

    if (claude && fields.inputPolicy.value === 'recommended' && mode === 'default') {
      // Misconfiguration 1.
      policyWarnings.push('Heads up: "pick the recommended answer" only covers questions the agent asks you. In "default" mode this pilot will still stop and wait on ordinary tool-permission prompts, because the permission mode governs those.');
    }
    if (AUTO_ALLOW_MODES.has(mode)) {
      modeWarnings.push(`"${mode}" writes to ${fields.cwd.value || 'the project folder'} without asking, unattended, on a timer. Make sure that folder is one you are happy for an agent to change while you are not watching.`);
    }
    if (fields.gateEnabled.checked) {
      gateWarnings.push('The run-gate command is executed as shell in the project folder before every firing, outside permission modes and command checks. A new or changed command asks you to confirm it on save.');
    }
    if (editingId === null) {
      modeWarnings.push('A new pilot is saved switched off: turn it on in the list once you have checked it.');
    }
    const from = minuteOfDayFromTimeInput(fields.windowFrom.value);
    const to = minuteOfDayFromTimeInput(fields.windowTo.value);
    if (fields.windowEnabled.checked && from != null && to != null && from > to) {
      windowWarnings.push('This window crosses midnight. The weekday set is the day the window OPENS, so a Friday window covers Friday night into Saturday morning.');
    }
    // BLOCKS submission rather than only warning: autopilot-store.js rejects
    // an explicitly empty weekday set (it refuses to silently widen it to
    // every day, which would be the opposite of what the operator selected),
    // so letting this through would just produce a 400.
    const noWeekday = fields.windowEnabled.checked && weekdayInputs.every((i) => !i.checked);
    if (noWeekday) {
      windowWarnings.push('Select at least one weekday - a window with no days selected cannot be saved.');
    }

    setSlot(fields.modeWarn, modeWarnings);
    setSlot(fields.inputPolicyWarn, policyWarnings);
    setSlot(fields.gateWarn, gateWarnings);
    setSlot(fields.windowWarn, windowWarnings);
    return !noWeekday;
  }

  function scheduleValid(body) {
    const every = body.schedule.everyMinutes;
    if (!Number.isInteger(every) || every < 1 || every > 10080) return false;
    const window = body.schedule.window;
    if (!window) return true;
    return window.fromMinute != null && window.toMinute != null && window.weekdays.length > 0;
  }

  // Edit mode carries the stored back-off state so the preview matches what
  // the supervisor will actually do.
  function renderPreview() {
    const el = fields.schedulePreview;
    if (!el) return;
    try {
      const body = readForm();
      if (!scheduleValid(body)) {
        el.textContent = PREVIEW_INVALID;
        return;
      }
      const now = Date.now();
      const pilotLike = {
        schedule: body.schedule,
        lastRunAt: editingPilot?.lastRunAt ?? null,
        consecutiveFailures: editingPilot?.consecutiveFailures ?? 0,
      };
      el.textContent = describeUpcoming(upcomingRuns(pilotLike, now, PREVIEW_COUNT, { nextRunAt }), now);
    } catch {
      el.textContent = PREVIEW_INVALID;
    }
  }

  function readForm() {
    const windowEnabled = fields.windowEnabled.checked;
    const gateEnabled = fields.gateEnabled.checked;
    return {
      name: fields.name.value.trim(),
      cwd: fields.cwd.value.trim(),
      provider: providerValue(),
      model: fields.model.value.trim() || null,
      effort: fields.effort.value || null,
      mode: modeValue(),
      prompt: fields.prompt.value,
      schedule: {
        everyMinutes: Number(fields.everyMinutes.value),
        window: windowEnabled ? {
          fromMinute: minuteOfDayFromTimeInput(fields.windowFrom.value),
          toMinute: minuteOfDayFromTimeInput(fields.windowTo.value),
          weekdays: weekdayInputs.map((input, day) => (input.checked ? day : null)).filter((d) => d !== null),
        } : null,
      },
      gate: gateEnabled ? {
        command: fields.gateCommand.value.trim(),
        timeoutMs: Number(fields.gateTimeout.value),
      } : null,
      inputPolicy: fields.inputPolicy.value,
      maxTurnStallMs: Number(fields.maxStallMinutes.value) * 60_000,
    };
  }

  function showError(text) {
    errorEl.textContent = text;
    errorEl.title = text;
    errorEl.hidden = false;
  }

  function clearError() {
    errorEl.textContent = '';
    errorEl.title = '';
    errorEl.hidden = true;
  }

  function writeForm(pilot) {
    fields.name.value = pilot?.name ?? '';
    fields.cwd.value = pilot?.cwd ?? '';
    wantedProvider = pilot?.provider ?? null;
    wantedEffort = pilot?.effort || null;
    fields.effort.value = '';
    fillProviders();
    setProvider(pilot?.provider ?? 'claude');
    fillEfforts();
    fields.model.value = pilot?.model ?? '';
    setMode(pilot?.mode ?? 'default');
    fields.prompt.value = pilot?.prompt ?? '';
    fields.everyMinutes.value = pilot?.schedule?.everyMinutes ?? 60;

    const window = pilot?.schedule?.window ?? null;
    fields.windowEnabled.checked = Boolean(window);
    fields.windowRow.hidden = !window;
    fields.windowFrom.value = window ? formatMinuteOfDay(window.fromMinute) : '09:00';
    fields.windowTo.value = window ? formatMinuteOfDay(window.toMinute) : '17:00';
    const days = window ? new Set(window.weekdays) : new Set([0, 1, 2, 3, 4, 5, 6]);
    weekdayInputs.forEach((input, day) => { input.checked = days.has(day); });

    const gate = pilot?.gate ?? null;
    fields.gateEnabled.checked = Boolean(gate);
    fields.gateRow.hidden = !gate;
    fields.gateCommand.value = gate?.command ?? '';
    fields.gateTimeout.value = gate?.timeoutMs ?? 30_000;

    fields.inputPolicy.value = pilot?.inputPolicy ?? 'ask';
    fields.maxStallMinutes.value = Math.round((pilot?.maxTurnStallMs ?? 3_600_000) / 60_000);

    clearError();
    renderWarnings();
    renderPreview();
  }

  // Raw control values, so a half-typed (even invalid) form survives intact.
  function snapshotForm() {
    return {
      name: fields.name.value,
      cwd: fields.cwd.value,
      provider: providerValue(),
      model: fields.model.value,
      effort: fields.effort.value,
      mode: modeValue(),
      prompt: fields.prompt.value,
      everyMinutes: fields.everyMinutes.value,
      windowEnabled: fields.windowEnabled.checked,
      windowFrom: fields.windowFrom.value,
      windowTo: fields.windowTo.value,
      weekdays: weekdayInputs.map((input) => input.checked),
      gateEnabled: fields.gateEnabled.checked,
      gateCommand: fields.gateCommand.value,
      gateTimeout: fields.gateTimeout.value,
      inputPolicy: fields.inputPolicy.value,
      maxStallMinutes: fields.maxStallMinutes.value,
    };
  }

  function restoreForm(snap) {
    fields.name.value = snap.name;
    fields.cwd.value = snap.cwd;
    wantedProvider = snap.provider || null;
    wantedEffort = snap.effort || null;
    fields.effort.value = '';
    fillProviders();
    setProvider(snap.provider);
    fillEfforts();
    fields.model.value = snap.model;
    setMode(snap.mode);
    fields.prompt.value = snap.prompt;
    fields.everyMinutes.value = snap.everyMinutes;
    fields.windowEnabled.checked = snap.windowEnabled;
    fields.windowRow.hidden = !snap.windowEnabled;
    fields.windowFrom.value = snap.windowFrom;
    fields.windowTo.value = snap.windowTo;
    weekdayInputs.forEach((input, day) => { input.checked = snap.weekdays[day]; });
    fields.gateEnabled.checked = snap.gateEnabled;
    fields.gateRow.hidden = !snap.gateEnabled;
    fields.gateCommand.value = snap.gateCommand;
    fields.gateTimeout.value = snap.gateTimeout;
    fields.inputPolicy.value = snap.inputPolicy;
    fields.maxStallMinutes.value = snap.maxStallMinutes;
    clearError();
    renderWarnings();
    renderPreview();
  }

  function open(pilot) {
    editingId = pilot?.id ?? null;
    editingPilot = pilot ?? null;
    savedOk = false;
    titleEl.textContent = pilot ? `Edit "${pilot.name}"` : 'New pilot';
    cancelBtn.title = pilot ? 'Discard changes' : 'Close; the draft is kept for next time';
    if (!pilot && draft) restoreForm(draft);
    else writeForm(pilot);
    clearInterval(previewTimer);
    previewTimer = setInterval(renderPreview, PREVIEW_REFRESH_MS);
    recentFolders.load();
    modal.showModal();
  }

  // Covers Cancel and Esc alike. Edit never touches the draft.
  modal.addEventListener('close', () => {
    clearInterval(previewTimer);
    previewTimer = null;
    if (editingId === null && !savedOk) draft = snapshotForm();
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    // renderWarnings returns false for the one client-side condition the
    // server would reject anyway (a window with no weekdays). Everything else
    // it produces is advisory and must not block a save.
    if (!renderWarnings()) return;
    const body = readForm();
    if (gateNeedsConfirm(editingPilot?.gate ?? null, body.gate, editingPilot?.cwd ?? null, body.cwd)) {
      if (!window.confirm(gateConfirmText(body.gate.command, body.cwd))) return;
      body.gateConfirmed = true;
    }
    const url = editingId ? `/api/autopilots/${editingId}` : '/api/autopilots';
    clearError();
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `save failed (${res.status})`);
      savedOk = true;
      if (!editingId) draft = null;
      modal.close();
      onSaved?.(data);
    } catch (err) {
      // The server is the authority on provider/effort/model/cwd validity
      // (routes/autopilot.js) - surface its message rather than duplicating
      // those rules here and drifting.
      showError(String(err?.message || err));
    }
  });

  cancelBtn.addEventListener('click', () => modal.close());
  browseBtn.addEventListener('click', () => openDirBrowser(recentFolders.browseStart(), (selected) => {
    fields.cwd.value = selected;
    renderWarnings();
    renderPreview();
  }));

  // `change` bubbles from the radios, so one listener per group is enough.
  fields.provider.addEventListener('change', () => {
    wantedProvider = null;
    wantedEffort = null;
    fillEfforts();
    renderWarnings();
  });
  fields.effort.addEventListener('change', () => { wantedEffort = null; });
  // `input` fires while typing; `change` covers radios, checkboxes and selects.
  form.addEventListener('input', renderPreview);
  form.addEventListener('change', renderPreview);
  fields.mode.addEventListener('change', renderWarnings);
  for (const el of [fields.inputPolicy, fields.cwd, fields.windowFrom, fields.windowTo]) {
    el.addEventListener('change', renderWarnings);
  }
  fields.windowEnabled.addEventListener('change', () => {
    fields.windowRow.hidden = !fields.windowEnabled.checked;
    renderWarnings();
  });
  fields.gateEnabled.addEventListener('change', () => {
    fields.gateRow.hidden = !fields.gateEnabled.checked;
    renderWarnings();
  });

  fillModes();
  fillProviders();
  fillEfforts();

  return {
    openCreate: () => open(null),
    openEdit: (pilot) => open(pilot),
    refreshProviders: () => { fillProviders(); fillEfforts(); },
  };
}
