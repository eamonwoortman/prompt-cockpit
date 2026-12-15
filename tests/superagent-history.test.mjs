import test from 'node:test';
import assert from 'node:assert/strict';
import { historyEntries, HISTORY_LIMIT } from '../src/superagent/history.js';

const job = (over = {}) => ({
  jobId: 'j1', title: 'T', idea: 'idea', createdAt: 100, mode: 'guided', commitTests: false,
  artifactRoot: 'ledger', workflow: { id: 'feature' },
  repos: [{ id: 'primary', origin: '/p', inPlace: true }, { id: 'r2', origin: '/q', inPlace: false }],
  ...over,
});

test('newest first, null createdAt last, ties by jobId', () => {
  const out = historyEntries([
    job({ jobId: 'a', idea: 'a', createdAt: null }),
    job({ jobId: 'c', idea: 'c', createdAt: 5 }),
    job({ jobId: 'b', idea: 'b', createdAt: 5 }),
    job({ jobId: 'd', idea: 'd', createdAt: 9 }),
  ]);
  assert.deepEqual(out.map((e) => e.jobId), ['d', 'b', 'c', 'a']);
});

test('dedupe by trimmed idea keeps the newest', () => {
  const out = historyEntries([
    job({ jobId: 'old', idea: 'same', createdAt: 1 }),
    job({ jobId: 'new', idea: '  same \n', createdAt: 2 }),
  ]);
  assert.equal(out.length, 1);
  assert.equal(out[0].jobId, 'new');
  assert.equal(out[0].idea, '  same \n');
});

test('blank and corrupt jobs are skipped', () => {
  const out = historyEntries([
    job({ jobId: 'blank', idea: '   ' }),
    { jobId: 'bad', state: 'corrupt', reason: 'x' },
    job({ jobId: 'ok', idea: 'fine' }),
  ]);
  assert.deepEqual(out.map((e) => e.jobId), ['ok']);
});

test('limit is applied after dedupe', () => {
  const jobs = [];
  for (let i = 0; i < 6; i++) jobs.push(job({ jobId: `d${i}`, idea: 'dup', createdAt: i }));
  for (let i = 0; i < 4; i++) jobs.push(job({ jobId: `u${i}`, idea: `u${i}`, createdAt: 100 + i }));
  const out = historyEntries(jobs, { limit: 5 });
  assert.equal(out.length, 5);
  assert.equal(out[4].jobId, 'd5');
  assert.equal(HISTORY_LIMIT, 20);
});

test('entry shape: folders, workflow, mode, commitTests, renamed title', () => {
  const [e] = historyEntries([job({ title: 'Renamed' })]);
  assert.deepEqual(e, {
    jobId: 'j1', title: 'Renamed', idea: 'idea', createdAt: 100,
    primary: { path: '/p', inPlace: true },
    additional: [{ path: '/q', inPlace: false }],
    workflow: 'feature', mode: 'guided', attachmentCount: 0, commitTests: false,
  });
});

test('legacy job: null workflow, unknown mode is automatic, commitTests null without a ledger', () => {
  const [e] = historyEntries([job({ workflow: null, mode: 'weird', artifactRoot: null, commitTests: true })]);
  assert.equal(e.workflow, null);
  assert.equal(e.mode, 'automatic');
  assert.equal(e.commitTests, null);
});

test('ledger job passes commitTests true through', () => {
  const [e] = historyEntries([job({ commitTests: true })]);
  assert.equal(e.commitTests, true);
});
