// Job templates: named presets for the New job dialog, one Markdown file each.
// "Job templates", not "templates": workflows.js already uses templatesDir(),
// hasTemplate and ERR_NO_TEMPLATE for role prompts.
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
