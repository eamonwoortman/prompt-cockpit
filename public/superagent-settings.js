// Pure presentation of GET /api/superagent/settings for the Settings dialog,
// plus the list edits its buttons post back.

const firstError = (entry) => {
  const e = entry.errors?.[0];
  if (!e) return 'invalid';
  return e.path ? `${e.path}: ${e.message}` : e.message;
};

function workflowDetail(w) {
  if (w.status === 'shadowed') return `Shadowed by ${w.shadowedBy}`;
  if (w.status === 'invalid') return firstError(w);
  return w.description ?? '';
}

function promptDetail(p) {
  if (p.status === 'shadowed') return `Shadowed by ${p.shadowedBy}`;
  if (p.status === 'ignored') return `Ignored: ${p.reason}`;
  return `Used for the ${p.role} role`;
}

function templateDetail(t) {
  if (t.status === 'shadowed') return `Shadowed by ${t.shadowedBy}`;
  if (t.status === 'invalid') return firstError(t);
  const idea = String(t.template?.idea ?? '').replace(/\s+/g, ' ').trim();
  return idea.length > 80 ? `${idea.slice(0, 80)}...` : idea;
}

const globalRoot = (resolved) => String(resolved ?? '').replace(/[\\/]+[^\\/]*[\\/]*$/, '');

function rowTitle(folder, isDefault) {
  if (folder.fixed) return `${globalRoot(folder.resolved)} (global)`;
  const text = typeof folder.configured === 'string' ? folder.configured : JSON.stringify(folder.configured ?? folder.resolved);
  return isDefault ? `${folder.resolved} (default)` : text;
}

export function settingsSummary(settings) {
  const isDefault = Boolean(settings?.isDefault);
  const folders = settings?.folders ?? [];
  const list = [];
  const rows = folders.map((folder) => {
    // The unset default has no stored string, so it is posted by its path: an add keeps it.
    const value = isDefault && !folder.fixed && folder.configured == null ? folder.resolved : folder.configured;
    const postable = !folder.fixed && folder.index !== null && typeof value === 'string';
    const listIndex = postable ? list.push(value) - 1 : null;
    let status = 'ok';
    let statusText = '';
    if (folder.error) {
      status = 'error';
      statusText = folder.error;
    } else if (!folder.exists) {
      status = 'missing';
      statusText = 'Folder not found';
    }
    return {
      listIndex,
      title: rowTitle(folder, isDefault && !folder.fixed),
      resolved: folder.resolved ?? null,
      fixed: Boolean(folder.fixed),
      status,
      statusText,
      note: folder.fixed ? [`Workflows: ${folder.resolved}`, folder.templatesDir ? `Templates: ${folder.templatesDir}` : null].filter(Boolean).join('\n') : folder.note ?? null,
      templatesDir: folder.templatesDir ?? null,
      canWriteTemplates: folder.fixed ? Boolean(folder.templatesDir) : !folder.error && Boolean(folder.exists) && Boolean(folder.templatesDir),
      templates: (folder.templates ?? []).map((t) => ({ id: t.id, file: t.file, label: t.name ?? t.file ?? '(unnamed)', status: t.status, detail: templateDetail(t), editable: t.template != null })),
      canRemove: postable || (!folder.fixed && folder.index !== null),
      workflows: (folder.workflows ?? []).map((w) => ({ label: w.name ?? w.id ?? '(unnamed)', status: w.status, detail: workflowDetail(w) })),
      prompts: (folder.prompts ?? []).map((p) => ({ label: p.file, status: p.status, detail: promptDetail(p) })),
    };
  });
  for (const r of rows) {
    r.canUp = r.listIndex !== null && r.listIndex > 0;
    r.canDown = r.listIndex !== null && r.listIndex < list.length - 1;
  }
  return { isDefault, defaultPath: settings?.default ?? null, error: settings?.error ?? null, list, rows };
}

export function moveFolder(list, index, delta) {
  const next = [...list];
  const to = index + delta;
  if (index < 0 || index >= next.length || to < 0 || to >= next.length) return next;
  [next[index], next[to]] = [next[to], next[index]];
  return next;
}

export function removeFolder(list, index) {
  const next = [...list];
  if (index >= 0 && index < next.length) next.splice(index, 1);
  return next;
}

export function addFolder(list, value) {
  return [...list, String(value).trim()];
}

// The list an action would post, or null before a successful load: posting
// from an empty or stale list would overwrite the stored folders.
export function editFolders(summary, { add, move, delta, remove } = {}) {
  if (!summary) return null;
  if (add !== undefined) return addFolder(summary.list, add);
  if (move !== undefined) return moveFolder(summary.list, move, delta);
  if (remove !== undefined) return remove === null ? [...summary.list] : removeFolder(summary.list, remove);
  return null;
}

export function browseStartPath(summary) {
  const usable = (summary?.rows ?? []).filter((r) => !r.fixed && r.resolved && r.status !== 'error');
  return usable.at(-1)?.resolved ?? summary?.defaultPath ?? '';
}

const TRI = { true: true, false: false };

export function templateFormValues(item) {
  const t = item?.template ?? {};
  const tri = (v) => (typeof v === 'boolean' ? String(v) : '');
  return {
    name: t.name ?? '',
    idea: t.idea ?? '',
    title: t.title ?? '',
    workflow: t.workflow ?? '',
    mode: t.mode ?? '',
    inPlace: tri(t.inPlace),
    commitTests: tri(t.commitTests),
  };
}

export function templatePayload(values) {
  const v = values ?? {};
  const out = {};
  const name = String(v.name ?? '').trim();
  const idea = String(v.idea ?? '').replace(/\s+$/, '');
  if (name) out.name = name;
  if (idea.trim()) out.idea = idea;
  for (const key of ['title', 'workflow', 'mode']) {
    const text = String(v[key] ?? '').trim();
    if (text) out[key] = text;
  }
  for (const key of ['inPlace', 'commitTests']) {
    if (v[key] in TRI) out[key] = TRI[v[key]];
  }
  return out;
}
