import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  ATTACHMENT_MAX_BYTES,
  ATTACHMENT_MAX_COUNT,
  IMAGE_FORMATS,
  TEXT_EXTENSIONS,
  declaredKind,
  kindOfFormat,
  labelFor,
  refusalText,
} from '../attachment-rules.js';

const MAX_N = 1000;
const MAX_NAME_LENGTH = 200;
const utf8 = new TextDecoder('utf-8', { fatal: true });

function startsWith(bytes, signature, offset = 0) {
  if (bytes.length < offset + signature.length) return false;
  return signature.every((b, i) => bytes[offset + i] === b);
}

const ascii = (s) => [...s].map((c) => c.charCodeAt(0));

export function detectFormat(bytes) {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png';
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'jpeg';
  if (startsWith(bytes, ascii('GIF87a')) || startsWith(bytes, ascii('GIF89a'))) return 'gif';
  if (startsWith(bytes, ascii('RIFF')) && startsWith(bytes, ascii('WEBP'), 8)) return 'webp';
  if (startsWith(bytes, ascii('%PDF-'))) return 'pdf';
  if (bytes.includes(0)) return null;
  try {
    utf8.decode(bytes);
    return 'text';
  } catch {
    return null;
  }
}

export function displayName(raw, fallback) {
  const base = String(raw ?? '').split(/[\\/]/).pop();
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, MAX_NAME_LENGTH).trim();
  return cleaned || fallback;
}

function invalid(message) {
  return Object.assign(new Error(message), { code: 'ERR_INVALID_ATTACHMENT' });
}

function textExtension(name) {
  const base = String(name ?? '').split(/[\\/]/).pop();
  const dot = base.lastIndexOf('.');
  const ext = dot < 0 ? '' : base.slice(dot).toLowerCase();
  return TEXT_EXTENSIONS.includes(ext) ? ext : '.txt';
}

function formatInfo(format, name) {
  if (Object.hasOwn(IMAGE_FORMATS, format)) {
    const { mime, extensions } = IMAGE_FORMATS[format];
    return { type: mime, ext: extensions[0] };
  }
  if (format === 'pdf') return { type: 'application/pdf', ext: '.pdf' };
  const ext = textExtension(name);
  return { type: ext === '.md' || ext === '.markdown' ? 'text/markdown' : 'text/plain', ext };
}

export function planAttachments(list) {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) throw invalid('attachments must be a list');
  if (list.length > ATTACHMENT_MAX_COUNT) {
    throw invalid(refusalText({ name: displayName(list[ATTACHMENT_MAX_COUNT]?.name, 'attachment'), reason: 'count' }));
  }
  const seen = new Set();
  return list.map((item) => {
    const { n, name, type, bytes } = item ?? {};
    if (!Number.isInteger(n) || n < 1 || n > MAX_N) throw invalid(`attachment number #${n} must be a whole number from 1 to ${MAX_N}`);
    if (seen.has(n)) throw invalid(`attachment number #${n} is used twice`);
    seen.add(n);
    const declared = declaredKind({ name, type });
    const label = declared ? labelFor(declared, n) : `#${n}`;
    const shown = displayName(name, declared === 'image' ? `pasted-image-${n}` : `file-${n}`);
    const refuse = (reason) => invalid(`${label}: ${refusalText({ name: shown, reason })}`);
    if (!declared) throw refuse('type');
    if (!bytes || typeof bytes.length !== 'number' || bytes.length === 0) throw refuse('empty');
    if (bytes.length > ATTACHMENT_MAX_BYTES) throw refuse('size');
    const format = detectFormat(bytes);
    if (!format || kindOfFormat(format) !== declared) throw refuse('mismatch');
    const { type: canonicalType, ext } = formatInfo(format, name);
    const stem = declared === 'image' ? 'image' : 'file';
    const fallbackName = declared === 'image' ? `pasted-image-${n}${ext}` : `file-${n}${ext}`;
    return {
      n,
      label,
      kind: declared,
      name: displayName(name, fallbackName),
      type: canonicalType,
      size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      file: `attachments/${stem}-${n}${ext}`,
      bytes,
    };
  });
}

export async function writeAttachments(ledgerRoot, records) {
  await mkdir(path.join(ledgerRoot, 'attachments'), { recursive: true });
  for (const record of records) {
    const target = path.join(ledgerRoot, record.file);
    try {
      await writeFile(target, record.bytes, { flag: 'wx' });
      const back = await readFile(target);
      const sha = createHash('sha256').update(back).digest('hex');
      if (sha !== record.sha256) throw new Error('the saved file does not match (checksum differs)');
    } catch (err) {
      throw new Error(`could not save attachment ${path.basename(record.file)}: ${err.message}`, { cause: err });
    }
  }
}
