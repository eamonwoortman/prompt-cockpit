// Pure helpers behind the New job dialog's "Start from" row (Recent ideas and
// Templates). Nothing here touches the DOM; superagent-view.js wires them in.

import { modeLabel } from './superagent-mode-picker.js';

const LABEL_IDEA_LIMIT = 80;
const TOOLTIP_LIMIT = 500;
const PLACEHOLDER = /\{\{([A-Za-z0-9_-]+)(?::([^{}\r\n]*))?\}\}/g;

export const FAILED_LIST_NOTE = 'The workflow list could not be loaded; the workflow was not selected.';

function cut(text, limit) {
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

export function historyLabel(entry) {
  const idea = String(entry.idea ?? '');
  const start = cut(idea.replace(/\s+/g, ' ').trim(), LABEL_IDEA_LIMIT);
  return { label: `${entry.title} · ${start}`, tooltip: cut(idea, TOOLTIP_LIMIT) };
}

export function fillPlaceholders(text) {
  const unfilled = [];
  const out = String(text ?? '').replace(PLACEHOLDER, (whole, name, fallback) => {
    if (fallback !== undefined) return fallback;
    if (!unfilled.includes(name)) unfilled.push(name);
    return whole;
  });
  return { text: out, unfilled };
}

function presetPending(workflow, mode) {
  const pending = {};
  if (workflow != null) pending.workflow = workflow;
  if (mode != null) pending.mode = mode;
  return Object.keys(pending).length ? pending : null;
}

export function historyPreset(entry) {
  const notes = [];
  const fields = { idea: entry.idea, title: entry.title };
  if (entry.primary.exists) {
    fields.primary = entry.primary.path;
    fields.primaryInPlace = entry.primary.inPlace === true;
  } else {
    notes.push(`The primary folder ${entry.primary.path} no longer exists.`);
  }
  fields.additional = [];
  for (const folder of entry.additional ?? []) {
    if (folder.exists) fields.additional.push({ path: folder.path, inPlace: folder.inPlace === true });
    else notes.push(`Left out ${folder.path}: the folder no longer exists.`);
  }
  if (entry.commitTests != null) fields.commitTests = entry.commitTests;
  const count = entry.attachmentCount;
  if (Number.isInteger(count) && count > 0) {
    notes.push(`This job had ${count} ${count === 1 ? 'attachment' : 'attachments'}; they are not carried over, so attach them again if the idea needs them.`);
  }
  return { fields, pending: presetPending(entry.workflow, entry.mode), notes, selectFirstPlaceholder: false };
}

export function templatePreset(template) {
  const idea = fillPlaceholders(template.idea);
  const fields = { idea: idea.text };
  const unfilled = [...idea.unfilled];
  if (template.title) {
    const title = fillPlaceholders(template.title);
    fields.title = title.text;
    for (const name of title.unfilled) if (!unfilled.includes(name)) unfilled.push(name);
  }
  if (typeof template.inPlace === 'boolean') fields.primaryInPlace = template.inPlace;
  if (typeof template.commitTests === 'boolean') fields.commitTests = template.commitTests;
  const notes = unfilled.length
    ? [`Fill in ${unfilled.map((n) => `{{${n}}}`).join(', ')} before you create the job.`]
    : [];
  return { fields, pending: presetPending(template.workflow, template.mode), notes, selectFirstPlaceholder: unfilled.length > 0 };
}

const sameId = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();

export function resolvePreset(pending, entries, currentWorkflowId, { failed = false } = {}) {
  const notes = [];
  const list = entries ?? [];
  const wanted = pending?.workflow ?? null;
  let workflow = null;
  let effective = list.find((w) => w.valid && w.id === currentWorkflowId) ?? null;

  if (wanted != null) {
    if (failed) {
      notes.push(FAILED_LIST_NOTE);
    } else {
      const found = list.find((w) => sameId(w.id, wanted));
      if (found?.valid) {
        workflow = found.id;
        effective = found;
      } else if (found) {
        notes.push(`The workflow "${found.name ?? found.id ?? wanted}" is invalid for this folder; it was not selected.`);
      } else {
        notes.push(`The workflow "${wanted}" is not available for this folder; it was not selected.`);
      }
    }
  }

  let mode = pending?.mode ?? null;
  if (mode === 'semi-automatic' && effective && !(effective.modes ?? []).includes('semi-automatic')) {
    notes.push(`${modeLabel(mode).name} is not available for ${effective.name ?? effective.id}; using Automatic.`);
    mode = 'automatic';
  }
  return { workflow, mode, notes };
}

export function primaryBrowseStart(folders, typed) {
  return folders?.[0]?.exists === true ? folders[0].path : typed;
}

export function nextRecentIndex(folders, current, delta) {
  for (let i = current + delta; i >= 0 && i < folders.length; i += delta) {
    if (folders[i]?.exists === true) return i;
  }
  return current;
}

export function opensRecentList({ key, value, selectionStart, selectionEnd, altKey, ctrlKey, metaKey, shiftKey }) {
  return key === 'ArrowUp' && !altKey && !ctrlKey && !metaKey && !shiftKey
    && (value === '' || (selectionStart === 0 && selectionEnd === 0));
}
