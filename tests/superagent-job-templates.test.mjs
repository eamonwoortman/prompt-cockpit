import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  TEMPLATE_ID, isTemplateId, templateIdFromName, parseTemplate, validateTemplate, serializeTemplate,
  loadTemplates, templateFiles, findTemplateFile, refuseLinks,
} from '../src/superagent/job-templates.js';

const msgs = (r) => r.errors.map((e) => e.message).join('|');

test('parse without front matter: whole file is the idea', () => {
  const r = parseTemplate('Do the thing\n\nmore\n');
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.template, { idea: 'Do the thing\n\nmore' });
});

test('parse with front matter, quoted and bare values, comments, CRLF', () => {
  const text = '---\r\n# note\r\nname: "Bug report"\r\n\r\ntitle: Fix {{area}}\r\nworkflow: troubleshooting\r\nmode: "guided"\r\ninPlace: true\r\ncommitTests: false\r\n---\r\nTicket {{ticket}}\r\nline2\r\n';
  const r = parseTemplate(text);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.template, {
    name: 'Bug report', title: 'Fix {{area}}', workflow: 'troubleshooting', mode: 'guided',
    inPlace: true, commitTests: false, idea: 'Ticket {{ticket}}\nline2',
  });
});

test('empty title means not set', () => {
  const r = parseTemplate('---\nname: x\ntitle:\n---\nidea');
  assert.equal(r.template.title, undefined);
});

test('field errors', () => {
  const bad = (text) => parseTemplate(text);
  assert.match(msgs(bad('---\nfoo: 1\n---\nx')), /line 2.*unknown key "foo"/);
  assert.match(msgs(bad('---\nname: a\nname: b\n---\nx')), /line 3.*repeated key "name"/);
  assert.match(msgs(bad('---\nnonsense\n---\nx')), /line 2/);
  assert.match(msgs(bad('---\ninPlace: yes\n---\nx')), /inPlace must be/);
  assert.match(msgs(bad('---\ncommitTests: "true"\n---\nx')), /commitTests must be/);
  assert.match(msgs(bad('---\nmode: wild\n---\nx')), /mode must be/);
  assert.match(msgs(bad('---\nworkflow: bad id!\n---\nx')), /not a workflow id/);
  assert.match(msgs(bad('---\nname: ' + 'a'.repeat(101) + '\n---\nx')), /name must be 1-100/);
  assert.match(msgs(bad('---\nname:\n---\nx')), /name must be 1-100/);
  assert.match(msgs(bad('---\ntitle: ' + 'a'.repeat(201) + '\n---\nx')), /title must be at most 200/);
  assert.match(msgs(bad('---\nname: "a\\nb"\n---\nx')), /name must be one line/);
  assert.match(msgs(bad('---\nname: "unterminated\n---\nx')), /not a valid quoted string/);
  assert.match(msgs(bad('---\nname: a\n---\n  \n')), /the idea is empty/);
  assert.match(msgs(bad('x'.repeat(0))), /the idea is empty/);
  assert.match(msgs(bad('---\nname: a\nidea')), /no closing ---/);
  assert.match(msgs(bad('x'.repeat(65 * 1024))), /larger than 64 KiB/);
  assert.match(msgs(bad('a'.repeat(20001))), /idea is longer/);
  assert.equal(bad('---\nfoo: 1\n---\nx').template, null);
});

test('several errors are all reported', () => {
  const r = parseTemplate('---\nfoo: 1\nmode: wild\n---\n');
  assert.equal(r.errors.length, 3);
});

test('validateTemplate normalises and refuses unknown keys', () => {
  const r = validateTemplate({ name: ' N ', idea: '\n\nbody  \n', title: ' ', workflow: ' feature ', inPlace: false });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.template, { name: 'N', idea: 'body', workflow: 'feature', inPlace: false });
  assert.match(msgs(validateTemplate({ name: 'a', idea: 'b', extra: 1 })), /unknown field "extra"/);
  assert.match(msgs(validateTemplate({ idea: 'b' })), /name is required/);
  assert.match(msgs(validateTemplate(null)), /must be an object/);
  assert.match(msgs(validateTemplate({ name: 'a', idea: 'b', inPlace: 'true' })), /inPlace must be/);
});

test('serialize writes set fields in order and round trips', () => {
  const t = { name: 'Bug "report"', idea: 'Line 1\nline: 2\n---\nend', title: 'Fix {{a}}', workflow: 'troubleshooting', mode: 'semi-automatic', inPlace: false, commitTests: true };
  const text = serializeTemplate(t);
  assert.equal(text.split('\n').slice(0, 7).map((l) => l.split(':')[0]).join(','), '---,name,title,workflow,mode,inPlace,commitTests');
  assert.ok(text.endsWith('end\n'));
  assert.deepEqual(parseTemplate(text), { template: t, errors: [] });
});

test('round trip: minimal, CRLF idea, idea starting with ---, leading spaces', () => {
  for (const input of [
    { name: 'a', idea: 'x' },
    { name: 'a', idea: 'x\r\ny\r\n' },
    { name: 'a', idea: '---\nx' },
    { name: 'a', idea: '  indented' },
    { name: 'é ü', idea: 'ünï' },
  ]) {
    const { template } = validateTemplate(input);
    assert.deepEqual(parseTemplate(serializeTemplate(template)), { template, errors: [] }, JSON.stringify(input));
  }
  assert.deepEqual(parseTemplate(serializeTemplate({ idea: '---\nx' })).template, { idea: '---\nx' });
});

test('ids', () => {
  assert.ok(isTemplateId('bug-1_x'));
  for (const bad of ['', '-a', 'a b', 'a.md', 'con', 'CON', 'com3', 'lpt0', 'a'.repeat(65), 7, null]) assert.equal(isTemplateId(bad), false, String(bad));
  assert.ok(isTemplateId('a'.repeat(64)));
  assert.ok(isTemplateId('com10'));
  assert.ok(TEMPLATE_ID.test('Bug'));
});

test('templateIdFromName', () => {
  assert.equal(templateIdFromName('Bug report!'), 'bug-report');
  assert.equal(templateIdFromName('  --Hello__World--  '), 'hello-world');
  assert.equal(templateIdFromName(''), 'template');
  assert.equal(templateIdFromName('???'), 'template');
  assert.equal(templateIdFromName('Ünï'), 'n');
  assert.equal(templateIdFromName('CON'), 'con-template');
  assert.equal(templateIdFromName('lpt1'), 'lpt1-template');
  const long = templateIdFromName('a'.repeat(63) + ' b');
  assert.equal(long, 'a'.repeat(63));
  assert.equal(templateIdFromName('x'.repeat(100)).length, 64);
  for (const n of ['Bug report!', 'CON', '', 'x'.repeat(100)]) assert.ok(isTemplateId(templateIdFromName(n)));
});

// ---- loader ----
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

async function tmp() {
  return fsp.mkdtemp(path.join(os.tmpdir(), 'tpl-'));
}
async function put(dir, name, text) {
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, name), text);
}
const ids = (r) => r.templates.map((t) => `${t.source}:${t.id}:${t.valid ? 'ok' : 'bad'}`);

test('loadTemplates: project > user folders in order > global, ids case-insensitive', async () => {
  const root = await tmp();
  const g = path.join(root, 'g');
  const u1 = path.join(root, 'u1');
  const u2 = path.join(root, 'u2');
  const proj = path.join(root, 'p');
  await put(g, 'bug.md', 'g bug');
  await put(g, 'only-g.md', 'g only');
  await put(path.join(u2, 'templates'), 'Bug.md', 'u2 bug');
  await put(path.join(u1, 'templates'), 'bug.md', 'u1 bug');
  await put(path.join(proj, '.superpowers', 'superagent', 'templates'), 'BUG.md', 'proj bug');
  const r = await loadTemplates({
    globalDir: g, projectDir: proj,
    userFolders: [{ resolved: u1 }, { resolved: u2 }],
  });
  assert.deepEqual(ids(r), ['project:BUG:ok', 'global:only-g:ok']);
  assert.equal(r.templates[0].template.idea, 'proj bug');
  assert.equal(r.templates[0].template.name, 'BUG');
  assert.deepEqual(r.shadowed.map((s) => [s.source, s.folder, s.shadowedBy.source]), [['user', u1, 'project'], ['user', u2, 'project'], ['global', null, 'project']]);

  const noProj = await loadTemplates({ globalDir: g, userFolders: [{ resolved: u1 }, { resolved: u2 }] });
  assert.deepEqual(ids(noProj), ['user:bug:ok', 'global:only-g:ok']);
  assert.equal(noProj.templates[0].folder, u1);
  assert.equal(noProj.shadowed.length, 2);
});

test('loadTemplates: an invalid higher file hides a valid lower one', async () => {
  const root = await tmp();
  await put(path.join(root, 'u', 'templates'), 'x.md', '---\nbogus: 1\n---\nidea');
  await put(path.join(root, 'g'), 'x.md', 'ok');
  const r = await loadTemplates({ globalDir: path.join(root, 'g'), userFolders: [{ resolved: path.join(root, 'u') }] });
  assert.deepEqual(ids(r), ['user:x:bad']);
  assert.equal(r.templates[0].template, null);
  assert.equal(r.shadowed.length, 1);
});

test('loadTemplates: same-layer duplicates are invalid, also in a losing layer', async () => {
  const dirent = (name) => ({ name, isFile: () => true });
  const fsImpl = {
    readdir: async (d) => (d.endsWith('templates') && d.includes('uu') ? [dirent('bug.md')] : [dirent('Bug.md'), dirent('bug.md')]),
    readFile: async () => 'idea',
  };
  const r = await loadTemplates({ globalDir: 'gg', userFolders: [{ resolved: 'uu' }], fsImpl });
  assert.deepEqual(ids(r), ['user:bug:ok']);
  assert.equal(r.shadowed.length, 2);
  assert.ok(r.shadowed.every((s) => !s.valid && /duplicate id "[Bb]ug" in the global templates/.test(s.errors[0].message)));
  assert.ok(r.shadowed.every((s) => s.template !== null));
});

test('loadTemplates: a bad base name is invalid with a null id and hides nothing', async () => {
  const root = await tmp();
  const g = path.join(root, 'g');
  await put(g, 'my template.md', 'x');
  await put(g, 'good.md', 'y');
  await put(g, 'notes.txt', 'z');
  const r = await loadTemplates({ globalDir: g });
  assert.deepEqual(r.templates.map((t) => [t.id, t.valid]), [['good', true], [null, false]]);
  assert.equal(r.templates.find((t) => t.id === null).name, 'my template.md');
});

test('loadTemplates: an unreadable folder is one invalid entry; an error user folder contributes nothing', async () => {
  const root = await tmp();
  const g = path.join(root, 'g');
  await put(g, 'a.md', 'a');
  const fsImpl = { ...fsp, readdir: async (d, o) => { if (d.includes('bad')) throw Object.assign(new Error('denied'), { code: 'EACCES' }); return fsp.readdir(d, o); } };
  const r = await loadTemplates({
    globalDir: g, fsImpl,
    userFolders: [{ resolved: path.join(root, 'bad') }, { error: 'nope', configured: 'x' }, { resolved: path.join(root, 'missing') }],
  });
  assert.equal(r.templates.length, 2);
  assert.equal(r.templates[0].id, null);
  assert.equal(r.templates[0].valid, false);
  assert.match(r.templates[0].errors[0].message, /the templates folder could not be read: denied/);
  assert.equal(r.templates[1].id, 'a');
});

test('loadTemplates: a broken file does not stop the others; oversize file invalid', async () => {
  const root = await tmp();
  const g = path.join(root, 'g');
  await put(g, 'a.md', '---\nname: "x\n---\nidea');
  await put(g, 'b.md', 'fine');
  await put(g, 'c.md', 'x'.repeat(70000));
  const r = await loadTemplates({ globalDir: g });
  assert.deepEqual(r.templates.map((t) => [t.id, t.valid]), [['a', false], ['b', true], ['c', false]]);
});

test('templateFiles, findTemplateFile, refuseLinks', async () => {
  const root = await tmp();
  const d = path.join(root, 't');
  assert.deepEqual(await templateFiles(d), []);
  await put(d, 'Bug.md', 'x');
  await put(d, 'z.txt', 'x');
  await put(d, 'a.md', 'x');
  assert.deepEqual(await templateFiles(d), ['Bug.md', 'a.md']);
  assert.equal(await findTemplateFile(d, 'bug'), 'Bug.md');
  assert.equal(await findTemplateFile(d, 'nope'), null);
  await refuseLinks(d, 'Bug.md');
  await refuseLinks(path.join(root, 'missing'), 'new.md');
  let linked = true;
  try {
    await fsp.symlink(path.join(d, 'a.md'), path.join(d, 'l.md'));
  } catch {
    linked = false;
  }
  if (linked) await assert.rejects(refuseLinks(d, 'l.md'), (e) => e.code === 'ERR_INVALID_REQUEST' && /is a link/.test(e.message));
});
