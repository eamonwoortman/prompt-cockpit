import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { tempDir, initRepo } from './superagent-helpers.mjs';
import { defaultGit } from '../src/superagent/worktree.js';
import { savedTests } from '../src/superagent/saved-tests.js';
import { ledgerArtifactRoot } from '../src/superagent/results.js';

async function setup() {
  const dir = await tempDir('sa-saved-');
  const base = await initRepo(dir);
  const git = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).trim();
  git('checkout', '-q', '-b', 'superagent/x');
  const job = { jobId: 'j1', branch: 'superagent/x', artifactRoot: 'ledger', tasks: [{ id: 'A' }, { id: 'B' }], repos: [{ id: 'primary', worktree: dir, baseSha: base }] };
  const save = async (task, rel, text = 'x') => {
    const f = path.join(dir, ...ledgerArtifactRoot('j1').split('/'), 'tasks', `${task}-tests`, 'primary', ...rel.split('/'));
    await fs.mkdir(path.dirname(f), { recursive: true });
    await fs.writeFile(f, text);
  };
  const commit = async (rel, text = 'c') => {
    await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await fs.writeFile(path.join(dir, rel), text);
    git('add', rel);
    git('commit', '-q', '-m', `add ${rel}`);
  };
  return { dir, job, save, commit, git };
}

const prefix = (t) => `${ledgerArtifactRoot('j1')}/tasks/${t}-tests/primary/`;

test('lists every saved file, later task winning', async () => {
  const { job, save } = await setup();
  await save('A', 'tests/x.test.mjs');
  await save('A', 'tests/only-a.test.mjs');
  await save('B', 'tests/x.test.mjs');
  const res = await savedTests(job, { git: defaultGit });
  assert.deepEqual(res.list.map((e) => [e.repo, e.path, e.from]).sort(), [
    ['primary', 'tests/only-a.test.mjs', `${prefix('A')}tests/only-a.test.mjs`],
    ['primary', 'tests/x.test.mjs', `${prefix('B')}tests/x.test.mjs`],
  ]);
});

test('leaves out a path a branch commit touched, even when reverted', async () => {
  const { job, save, commit, git } = await setup();
  await save('A', 'tests/kept.test.mjs');
  await save('A', 'tests/committed.test.mjs');
  await save('A', 'tests/reverted.test.mjs');
  await commit('tests/committed.test.mjs');
  await commit('tests/reverted.test.mjs');
  git('revert', '--no-edit', 'HEAD');
  const res = await savedTests(job, { git: defaultGit });
  assert.deepEqual(res.list.map((e) => e.path), ['tests/kept.test.mjs']);
});

test('returns error when git fails', async () => {
  const { job, save } = await setup();
  await save('A', 'tests/x.test.mjs');
  job.repos[0].baseSha = 'deadbeef'.repeat(5);
  const res = await savedTests(job, { git: defaultGit });
  assert.equal(typeof res.error, 'string');
  assert.equal(res.list, undefined);
});

test('empty without saved tests, and for legacy jobs', async () => {
  const { job } = await setup();
  assert.deepEqual(await savedTests(job, { git: defaultGit }), { list: [] });
  const calls = [];
  const res = await savedTests({ ...job, artifactRoot: undefined }, { git: async (...a) => calls.push(a) });
  assert.deepEqual(res, { list: [] });
  assert.equal(calls.length, 0);
});

test('a test path that only a merge commit brought onto the branch is not listed', async () => {
  const { dir, job, save, commit, git } = await setup();
  git('checkout', '-q', '-b', 'side');
  await commit('side.txt');
  git('checkout', '-q', 'superagent/x');
  await commit('main.txt');
  git('merge', '--no-ff', '--no-commit', 'side');
  await fs.mkdir(path.join(dir, 'tests'), { recursive: true });
  await fs.writeFile(path.join(dir, 'tests', 'merged.test.mjs'), 'm');
  git('add', 'tests/merged.test.mjs');
  git('commit', '-q', '-m', 'merge side');
  await save('A', 'tests/merged.test.mjs');
  const res = await savedTests(job, { git: defaultGit });
  assert.deepEqual(res.list, []);
});
