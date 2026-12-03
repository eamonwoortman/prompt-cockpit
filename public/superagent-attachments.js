// Pure helpers for the New job dialog's attachments. No imports: the rules
// module is passed in, so this file is testable and loads in the browser alike.

export function filesFromPaste(clipboardData) {
  if (!clipboardData) return [];
  const text = typeof clipboardData.getData === 'function' ? clipboardData.getData('text/plain') : '';
  if (text) return [];
  const files = Array.from(clipboardData.files ?? []);
  if (files.length) return files;
  return Array.from(clipboardData.items ?? [])
    .filter((item) => item?.kind === 'file')
    .map((item) => item.getAsFile?.())
    .filter(Boolean);
}

export function insertLabel(text, start, end, label) {
  const s = Math.max(0, Math.min(start, text.length));
  const e = Math.max(s, Math.min(end, text.length));
  const before = text.slice(0, s);
  const after = text.slice(e);
  const lead = before && !/\s$/.test(before) ? ' ' : '';
  const trail = /^\s/.test(after) ? '' : ' ';
  const inserted = `${lead}${label}${trail}`;
  return { text: before + inserted + after, caret: before.length + inserted.length };
}

export function removeLabel(text, label) {
  let out = text;
  let i = out.indexOf(label);
  while (i >= 0) {
    const end = i + label.length;
    if (out[end] === ' ') out = out.slice(0, i) + out.slice(end + 1);
    else if (i > 0 && out[i - 1] === ' ') out = out.slice(0, i - 1) + out.slice(end);
    else out = out.slice(0, i) + out.slice(end);
    i = out.indexOf(label);
  }
  return out;
}

export function admitFiles(files, { existing = [], nextN = 1, rules } = {}) {
  const { declaredKind, labelFor, ATTACHMENT_MAX_BYTES, ATTACHMENT_MAX_COUNT } = rules;
  const accepted = [];
  const refused = [];
  let n = nextN;
  for (const file of files) {
    const name = file.name;
    const kind = declaredKind({ name, type: file.type });
    if (!kind) refused.push({ name, reason: 'type' });
    else if (!file.size) refused.push({ name, reason: 'empty' });
    else if (file.size > ATTACHMENT_MAX_BYTES) refused.push({ name, reason: 'size' });
    else if (existing.length + accepted.length >= ATTACHMENT_MAX_COUNT) refused.push({ name, reason: 'count' });
    else {
      accepted.push({ n, kind, label: labelFor(kind, n), file });
      n += 1;
    }
  }
  return { accepted, refused, nextN: n };
}

export function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
