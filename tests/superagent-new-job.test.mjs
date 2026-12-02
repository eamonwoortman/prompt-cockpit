import { test } from 'node:test';
import assert from 'node:assert/strict';
import { historyLabel, fillPlaceholders, historyPreset, templatePreset, resolvePreset } from '../public/superagent-new-job.js';

test('fillPlaceholders applies defaults, keeps names without one, lists unfilled in order without repeats', () => {
  assert.deepEqual(fillPlaceholders('{{a:x}} {{b}} {{c}} {{b}} {{d:}}!'), { text: 'x {{b}} {{c}} {{b}} !', unfilled: ['b', 'c'] });
});

test('fillPlaceholders leaves other braces alone', () => {
  const text = 'f({ a: 1 }) {{ spaced }} {single} {{bad name}}';
  assert.deepEqual(fillPlaceholders(text), { text, unfilled: [] });
});

test('historyLabel collapses whitespace and cuts the idea at 80, tooltip at 500', () => {
  const short = historyLabel({ title: 'T', idea: 'one\n\n two\tthree' });
  assert.deepEqual(short, { label: 'T · one two three', tooltip: 'one\n\n two\tthree' });
  const long = historyLabel({ title: 'T', idea: 'x'.repeat(600) });
  assert.equal(long.label, `T · ${'x'.repeat(80)}…`);
  assert.equal(long.tooltip, `${'x'.repeat(500)}…`);
});

const entry = (over = {}) => ({
  jobId: 'j', title: 'Job', idea: 'Do it', createdAt: 1,
  primary: { path: '/p', inPlace: true, exists: true },
  additional: [{ path: '/a', inPlace: false, exists: true }, { path: '/gone', inPlace: true, exists: false }],
  workflow: 'feature', mode: 'guided', commitTests: false, ...over,
});

test('historyPreset sets every field and notes a missing additional folder', () => {
  const p = historyPreset(entry());
  assert.deepEqual(p.fields, {
    idea: 'Do it', title: 'Job', primary: '/p', primaryInPlace: true,
    additional: [{ path: '/a', inPlace: false }], commitTests: false,
  });
  assert.deepEqual(p.pending, { workflow: 'feature', mode: 'guided' });
  assert.deepEqual(p.notes, ['Left out /gone: the folder no longer exists.']);
  assert.equal(p.selectFirstPlaceholder, false);
});

test('historyPreset with a missing primary keeps primary and in-place out', () => {
  const p = historyPreset(entry({ primary: { path: '/p', inPlace: true, exists: false }, additional: [] }));
  assert.ok(!('primary' in p.fields) && !('primaryInPlace' in p.fields));
  assert.deepEqual(p.notes, ['The primary folder /p no longer exists.']);
});

test('historyPreset leaves commitTests out when null and workflow out when null', () => {
  const p = historyPreset(entry({ commitTests: null, workflow: null }));
  assert.ok(!('commitTests' in p.fields));
  assert.deepEqual(p.pending, { mode: 'guided' });
});

test('templatePreset sets only the given fields and fills placeholders', () => {
  const p = templatePreset({ name: 'n', idea: 'Ticket {{ticket}}: {{s:x}}', title: 'Fix {{area}}', workflow: 'troubleshooting', inPlace: false });
  assert.deepEqual(p.fields, { idea: 'Ticket {{ticket}}: x', title: 'Fix {{area}}', primaryInPlace: false });
  assert.deepEqual(p.pending, { workflow: 'troubleshooting' });
  assert.deepEqual(p.notes, ['Fill in {{ticket}}, {{area}} before you create the job.']);
  assert.equal(p.selectFirstPlaceholder, true);
});

test('templatePreset with just an idea sets nothing else and has no pending part', () => {
  const p = templatePreset({ name: 'n', idea: 'plain' });
  assert.deepEqual(p.fields, { idea: 'plain' });
  assert.equal(p.pending, null);
  assert.deepEqual(p.notes, []);
  assert.equal(p.selectFirstPlaceholder, false);
});

test('templatePreset carries commitTests false and true', () => {
  assert.equal(templatePreset({ name: 'n', idea: 'i', commitTests: false }).fields.commitTests, false);
  assert.equal(templatePreset({ name: 'n', idea: 'i', commitTests: true }).fields.commitTests, true);
});

const wfs = [
  { id: 'feature', name: 'Feature', valid: true, modes: ['automatic', 'semi-automatic', 'guided'] },
  { id: 'Fix', name: 'Fixer', valid: true, modes: ['automatic', 'guided'] },
  { id: 'broken', name: 'Broken', valid: false, modes: [] },
];

test('resolvePreset selects a found valid workflow, case-insensitively', () => {
  assert.deepEqual(resolvePreset({ workflow: 'FEATURE', mode: 'guided' }, wfs, 'Fix'), { workflow: 'feature', mode: 'guided', notes: [] });
});

test('resolvePreset notes an invalid workflow and keeps the selection', () => {
  const r = resolvePreset({ workflow: 'broken' }, wfs, 'feature');
  assert.equal(r.workflow, null);
  assert.deepEqual(r.notes, ['The workflow "Broken" is invalid for this folder; it was not selected.']);
});

test('resolvePreset notes a missing workflow', () => {
  const r = resolvePreset({ workflow: 'nope' }, wfs, 'feature');
  assert.deepEqual(r.notes, ['The workflow "nope" is not available for this folder; it was not selected.']);
});

test('resolvePreset falls back to Automatic for an unsupported mode', () => {
  const r = resolvePreset({ workflow: 'fix', mode: 'semi-automatic' }, wfs, 'feature');
  assert.deepEqual(r, { workflow: 'Fix', mode: 'automatic', notes: ['Semi-Automatic is not available for Fixer; using Automatic.'] });
});

test('resolvePreset checks the mode against the current workflow when none is given', () => {
  const r = resolvePreset({ mode: 'semi-automatic' }, wfs, 'Fix');
  assert.equal(r.mode, 'automatic');
  assert.equal(r.notes.length, 1);
});

test('resolvePreset with no mode leaves the mode alone', () => {
  assert.equal(resolvePreset({ workflow: 'feature' }, wfs, 'feature').mode, null);
});

test('resolvePreset on a failed list selects no workflow, notes it and still applies the mode', () => {
  const r = resolvePreset({ workflow: 'feature', mode: 'guided' }, [], '', { failed: true });
  assert.deepEqual(r, { workflow: null, mode: 'guided', notes: ['The workflow list could not be loaded; the workflow was not selected.'] });
});
