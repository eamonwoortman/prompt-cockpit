// Job templates: named presets for the New job dialog, one Markdown file each.
// "Job templates", not "templates": workflows.js already uses templatesDir(),
// hasTemplate and ERR_NO_TEMPLATE for role prompts.
import fs from 'node:fs/promises';
import path from 'node:path';
import { PHASE_ID } from './config.js';
import { MODES } from './modes.js';

export const TEMPLATE_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

const DEVICE_NAME = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;
const MAX_BYTES = 64 * 1024;
const MAX_NAME = 100;
const MAX_TITLE = 200;
const MAX_IDEA = 20000;
const KEYS = ['name', 'title', 'workflow', 'mode', 'inPlace', 'commitTests'];
const BOOLEAN_KEYS = new Set(['inPlace', 'commitTests']);

export function isTemplateId(id) {
  return typeof id === 'string' && TEMPLATE_ID.test(id) && !DEVICE_NAME.test(id);
}

export function templateIdFromName(name) {
  let id = String(name ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/, '');
  if (id === '') return 'template';
  if (DEVICE_NAME.test(id)) id += '-template';
  return id;
}

const oneLine = (s) => !/[\r\n]/.test(s);

function check(input, { requireName }) {
  const errors = [];
  const err = (path, message) => errors.push({ path, message });
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    err('', 'the template must be an object');
    return { template: null, errors };
  }
  for (const key of Object.keys(input)) {
    if (!KEYS.includes(key) && key !== 'idea') err(key, `unknown field "${key}"`);
  }
  const out = {};

  if (input.name === undefined || input.name === null) {
    if (requireName) err('name', 'name is required');
  } else if (typeof input.name !== 'string') {
    err('name', 'name must be text');
  } else {
    const name = input.name.trim();
    if (name.length < 1 || name.length > MAX_NAME) err('name', `name must be 1-${MAX_NAME} characters`);
    else if (!oneLine(name)) err('name', 'name must be one line');
    else out.name = name;
  }

  if (typeof input.idea !== 'string') {
    err('idea', input.idea === undefined || input.idea === null ? 'the idea is empty' : 'idea must be text');
  } else {
    const idea = input.idea.replace(/\r\n/g, '\n').replace(/^\n+/, '').trimEnd();
    if (idea.trim() === '') err('idea', 'the idea is empty');
    else if (idea.length > MAX_IDEA) err('idea', `the idea is longer than ${MAX_IDEA} characters`);
    else out.idea = idea;
  }

  if (input.title !== undefined && input.title !== null) {
    if (typeof input.title !== 'string') err('title', 'title must be text');
    else {
      const title = input.title.trim();
      if (title.length > MAX_TITLE) err('title', `title must be at most ${MAX_TITLE} characters`);
      else if (!oneLine(title)) err('title', 'title must be one line');
      else if (title !== '') out.title = title;
    }
  }

  if (input.workflow !== undefined && input.workflow !== null) {
    if (typeof input.workflow !== 'string') err('workflow', 'workflow must be text');
    else {
      const workflow = input.workflow.trim();
      if (!PHASE_ID.test(workflow)) err('workflow', `workflow "${workflow}" is not a workflow id`);
      else out.workflow = workflow;
    }
  }

  if (input.mode !== undefined && input.mode !== null) {
    if (!MODES.includes(input.mode)) err('mode', `mode must be ${MODES.join(', ')}`);
    else out.mode = input.mode;
  }

  for (const key of BOOLEAN_KEYS) {
    const v = input[key];
    if (v === undefined || v === null) continue;
    if (typeof v !== 'boolean') err(key, `${key} must be true or false`);
    else out[key] = v;
  }

  return { template: errors.length ? null : out, errors };
}

export function validateTemplate(input) {
  return check(input, { requireName: true });
}

export function parseTemplate(text) {
  if (typeof text !== 'string') return { template: null, errors: [{ path: '', message: 'the file is not text' }] };
  if (Buffer.byteLength(text) > MAX_BYTES) return { template: null, errors: [{ path: '', message: 'larger than 64 KiB' }] };
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const fields = {};
  const errors = [];
  let body = lines;

  if (lines[0] === '---') {
    const close = lines.indexOf('---', 1);
    if (close === -1) return { template: null, errors: [{ path: '', message: 'the front matter has no closing ---' }] };
    for (let i = 1; i < close; i++) {
      const lineNo = i + 1;
      const line = lines[i];
      const trimmed = line.trim();
      if (trimmed === '' || trimmed.startsWith('#')) continue;
      const colon = line.indexOf(':');
      const at = `line ${lineNo}`;
      if (colon === -1) {
        errors.push({ path: at, message: `${at}: expected "key: value"` });
        continue;
      }
      const key = line.slice(0, colon).trim();
      if (!KEYS.includes(key)) {
        errors.push({ path: at, message: `${at}: unknown key "${key}"` });
        continue;
      }
      if (Object.hasOwn(fields, key)) {
        errors.push({ path: at, message: `${at}: repeated key "${key}"` });
        continue;
      }
      const raw = line.slice(colon + 1).trim();
      if (BOOLEAN_KEYS.has(key)) {
        if (raw === 'true' || raw === 'false') fields[key] = raw === 'true';
        else errors.push({ path: key, message: `${key} must be the bare word true or false` });
      } else if (raw.startsWith('"')) {
        let value;
        try {
          value = JSON.parse(raw);
        } catch {
          value = undefined;
        }
        if (typeof value === 'string') fields[key] = value;
        else errors.push({ path: key, message: `${key} is not a valid quoted string` });
      } else {
        fields[key] = raw;
      }
    }
    body = lines.slice(close + 1);
  }

  fields.idea = body.join('\n');
  const checked = check(fields, { requireName: false });
  errors.push(...checked.errors);
  return { template: errors.length ? null : checked.template, errors };
}

export function serializeTemplate(template) {
  const front = [];
  for (const key of KEYS) {
    const v = template[key];
    if (v === undefined || v === null || (key === 'title' && v === '')) continue;
    front.push(`${key}: ${typeof v === 'string' ? JSON.stringify(v) : String(v)}`);
  }
  const idea = String(template.idea ?? '');
  const needsBlock = front.length > 0 || idea.split('\n', 1)[0].replace(/\r$/, '') === '---';
  const head = needsBlock ? `---\n${front.length ? front.join('\n') + '\n' : ''}---\n` : '';
  return `${head}${idea}\n`;
}

const missingDir = (err) => err.code === 'ENOENT' || err.code === 'ENOTDIR';

export async function templateFiles(dir, fsImpl = fs) {
  let dirents;
  try {
    dirents = await fsImpl.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (missingDir(err)) return [];
    throw err;
  }
  return dirents.filter((d) => d.isFile() && d.name.endsWith('.md')).map((d) => d.name).sort();
}

export async function findTemplateFile(dir, id, fsImpl = fs) {
  const wanted = `${id}.md`.toLowerCase();
  const names = await templateFiles(dir, fsImpl);
  return names.find((n) => n.toLowerCase() === wanted) ?? null;
}

const lstatOrNull = async (p, fsImpl) => {
  try {
    return await fsImpl.lstat(p);
  } catch (err) {
    if (missingDir(err)) return null;
    throw err;
  }
};

export async function refuseLinks(dir, file, fsImpl = fs) {
  const target = path.join(dir, file);
  for (const p of [dir, target]) {
    if ((await lstatOrNull(p, fsImpl))?.isSymbolicLink()) {
      const err = new Error(`${p} is a link; templates are not written through links`);
      err.code = 'ERR_INVALID_REQUEST';
      throw err;
    }
  }
}

async function readLayer(layer, fsImpl) {
  if (layer.entry?.error) return [];
  if (!layer.dir) return [];
  let names;
  try {
    names = await templateFiles(layer.dir, fsImpl);
  } catch (err) {
    return [{ file: layer.dir, id: null, name: layer.dir, template: null, errors: [{ path: '', message: `the templates folder could not be read: ${err.message}` }] }];
  }
  const out = [];
  for (const fileName of names) {
    const file = path.join(layer.dir, fileName);
    const base = fileName.slice(0, -3);
    const id = isTemplateId(base) ? base : null;
    let parsed;
    try {
      parsed = parseTemplate(await fsImpl.readFile(file, 'utf8'));
    } catch (err) {
      parsed = { template: null, errors: [{ path: '', message: `could not be read: ${err.message}` }] };
    }
    const errors = id === null ? [{ path: 'id', message: `"${base}" is not a usable template id` }, ...parsed.errors] : parsed.errors;
    const template = parsed.template && id !== null ? { ...parsed.template, name: parsed.template.name ?? id } : parsed.template;
    out.push({ file, id, name: template?.name ?? id ?? fileName, template, errors });
  }
  return out;
}

export async function loadTemplates({ globalDir, userFolders = [], projectDir = null, fsImpl = fs, platform = process.platform } = {}) {
  void platform;
  const layers = [
    { source: 'project', folder: null, dir: projectDir && path.join(projectDir, '.superpowers', 'superagent', 'templates'), where: 'the project templates' },
    ...userFolders.map((entry) => ({
      source: 'user', entry, folder: entry.error ? null : entry.resolved,
      dir: entry.error ? null : path.join(entry.resolved, 'templates'),
      where: `the templates of ${entry.resolved}`,
    })),
    { source: 'global', folder: null, dir: globalDir, where: 'the global templates' },
  ];
  const all = [];
  for (let rank = 0; rank < layers.length; rank++) {
    const layer = layers[rank];
    for (const raw of await readLayer(layer, fsImpl)) {
      all.push({ rank, layer, e: { id: raw.id, name: raw.name, source: layer.source, folder: layer.folder, file: raw.file, valid: raw.errors.length === 0, errors: raw.errors, template: raw.template } });
    }
  }

  const key = (e) => e.id.toLowerCase();
  const winner = new Map();
  const count = new Map();
  for (const { e, rank } of all) {
    if (e.id === null) continue;
    if (!winner.has(key(e)) || winner.get(key(e)).rank > rank) winner.set(key(e), { rank, source: e.source, folder: e.folder });
    const k = `${rank}\n${key(e)}`;
    count.set(k, (count.get(k) ?? 0) + 1);
  }
  for (const { e, rank, layer } of all) {
    if (e.id === null || count.get(`${rank}\n${key(e)}`) <= 1) continue;
    e.errors = [{ path: 'id', message: `duplicate id "${e.id}" in ${layer.where}` }, ...e.errors];
    e.valid = false;
  }
  const templates = [];
  const shadowed = [];
  for (const { e, rank } of all) {
    const won = e.id === null ? null : winner.get(key(e));
    if (won && won.rank !== rank) shadowed.push({ ...e, shadowedBy: { source: won.source, folder: won.folder } });
    else templates.push(e);
  }
  return { templates, shadowed };
}
