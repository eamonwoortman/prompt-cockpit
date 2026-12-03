// Attachment rules shared verbatim by the server and the New job dialog (see
// SHARED_SRC_FILES in static-files.js). Pure: no imports, no Node APIs.

export const ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;
export const ATTACHMENT_MAX_COUNT = 10;
export const CREATE_BODY_MAX_BYTES = ATTACHMENT_MAX_COUNT * 4 * Math.ceil(ATTACHMENT_MAX_BYTES / 3) + 4 * 1024 * 1024;

export const IMAGE_FORMATS = {
  png: { mime: 'image/png', extensions: ['.png'] },
  jpeg: { mime: 'image/jpeg', extensions: ['.jpg', '.jpeg'] },
  gif: { mime: 'image/gif', extensions: ['.gif'] },
  webp: { mime: 'image/webp', extensions: ['.webp'] },
};

export const PDF = { mime: 'application/pdf', extensions: ['.pdf'] };

export const TEXT_EXTENSIONS = ['.txt', '.md', '.markdown', '.log', '.csv', '.json', '.yaml', '.yml', '.xml'];

function extensionOf(name) {
  const base = String(name ?? '').split(/[\\/]/).pop();
  const dot = base.lastIndexOf('.');
  return dot < 0 ? '' : base.slice(dot).toLowerCase();
}

export function declaredKind({ name, type } = {}) {
  const mime = String(type ?? '').trim().toLowerCase();
  if (mime) {
    if (Object.values(IMAGE_FORMATS).some((f) => f.mime === mime)) return 'image';
    if (mime === PDF.mime) return 'pdf';
    if (mime.startsWith('text/')) return 'text';
  }
  const ext = extensionOf(name);
  if (!ext) return null;
  if (Object.values(IMAGE_FORMATS).some((f) => f.extensions.includes(ext))) return 'image';
  if (PDF.extensions.includes(ext)) return 'pdf';
  if (TEXT_EXTENSIONS.includes(ext)) return 'text';
  return null;
}

export function kindOfFormat(format) {
  if (Object.hasOwn(IMAGE_FORMATS, format)) return 'image';
  if (format === 'pdf') return 'pdf';
  if (format === 'text') return 'text';
  return null;
}

export function labelFor(kind, n) {
  return kind === 'image' ? `[Image #${n}]` : `[File #${n}]`;
}

export const ACCEPT_ATTRIBUTE = [
  ...Object.values(IMAGE_FORMATS).flatMap((f) => [f.mime, ...f.extensions]),
  PDF.mime,
  ...PDF.extensions,
  'text/*',
  ...TEXT_EXTENSIONS,
].join(',');

export function refusalText({ name, reason }) {
  switch (reason) {
    case 'type': return `"${name}" is not an image (PNG, JPEG, GIF, WebP), text, Markdown or PDF file`;
    case 'size': return `"${name}" is larger than 10 MB`;
    case 'empty': return `"${name}" is empty`;
    case 'count': return `"${name}" was not added: at most ${ATTACHMENT_MAX_COUNT} attachments per job`;
    case 'mismatch': return `"${name}" does not contain what its type says`;
    default: return `"${name}" was not added`;
  }
}
