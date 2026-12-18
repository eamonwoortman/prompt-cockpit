import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tempDir, initRepo, provisionedEvents } from './superagent-helpers.mjs';
import { slugify, createWorktree, defaultGit } from '../src/superagent/worktree.js';
import { deriveJob } from '../src/superagent/store.js';
import { MILESTONE_2_PIPELINE, defaultConfig } from '../src/superagent/config.js';
import {
  ANSWER_TAGS, BRAINSTORM_BATCH, BRIEF_HEADINGS, RESULT_FILE, artifactPaths, attemptDir, baselineErrors, branchHeads, branchTestCommit, commitPathErrors, isTestFileError, headingErrors, ledgerArtifactRoot, outcomeForResult, parseTasks, readResult, requiredOutputs, reviewPaths, reviseOutputs, validateResult,
} from '../src/superagent/results.js';
import { roundOutputPaths } from '../src/superagent/feedback.js';

const JOB_ID = '12345678-aaaa-bbbb-cccc-000000000000';
const REVIEW_PHASE = { phase: 'spec-review', kind: 'review', role: 'spec-reviewer', author: 'spec-writer', target: 'spec', maxRounds: 3 };

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

async function commitFile(cwd, rel, content, message) {
  const abs = path.join(cwd, ...rel.split('/'));
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, content);
  git(cwd, 'add', '--', rel);
  git(cwd, 'commit', '-q', '-m', message);
  return git(cwd, 'rev-parse', 'HEAD');
}

async function writeAt(cwd, rel, content) {
  const abs = path.join(cwd, ...rel.split('/'));
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, content);
}

async function writeResult(dir, value) {
  await fs.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `${RESULT_FILE}.tmp`);
  await fs.writeFile(tmp, JSON.stringify(value));
  await fs.rename(tmp, path.join(dir, RESULT_FILE));
}

async function fixture({ commitSpec = true, specContent = '# Hello design\n', pipeline, extraRepos = [], created = {} } = {}) {
  const root = await tempDir('sa-res-');
  const origin = path.join(root, 'origin');
  await initRepo(origin);
  const slug = slugify('Add hello', JOB_ID);
  const branch = `superagent/${slug}`;
  const worktree = path.join(root, 'wt');
  const { baseSha } = await createWorktree({ origin, worktree, branch, copyLocalClaudeSettings: false });
  const worktrees = { primary: { worktree, baseSha } };
  for (const id of extraRepos) {
    await initRepo(path.join(root, id));
    const wt = path.join(root, `wt-${id}`);
    worktrees[id] = { worktree: wt, ...(await createWorktree({ origin: path.join(root, id), worktree: wt, branch, copyLocalClaudeSettings: false })) };
  }
  const repos = [{ id: 'primary', origin }, ...extraRepos.map((id) => ({ id, origin: path.join(root, id) }))];
  const events = provisionedEvents({ jobId: JOB_ID, slug, branch, createdDate: '2026-11-03', repos, ...(pipeline ? { pipeline } : {}), ...created })
    .map((ev) => (ev.type === 'worktree-created' ? { ...ev, worktree: worktrees[ev.repo].worktree, baseSha: worktrees[ev.repo].baseSha } : ev));
  const job = deriveJob(events);
  const phase = job.pipeline.find((p) => p.phase === 'spec');
  const dir = attemptDir(worktree, { jobId: JOB_ID, phase: 'spec', task: null, attemptId: 'a2' });
  const specSha = commitSpec ? await commitFile(worktree, artifactPaths(job).spec, specContent, 'spec') : null;
  const goodResult = (over = {}) => ({
    jobId: JOB_ID,
    phaseId: 'spec',
    taskId: null,
    attemptId: 'a2',
    status: 'done',
    artifacts: [artifactPaths(job).spec],
    summary: 'Wrote the hello design.',
    question: null,
    evidence: { commits: specSha ? [specSha] : [], checks: [{ cmd: 'npm test', exit: 0 }] },
    ...over,
  });
  const expected = (over = {}) => ({ jobId: JOB_ID, phaseId: 'spec', taskId: null, attemptId: 'a2', ...over });
  const check = (value, { phase: p = phase, expect = {}, attempt } = {}) => validateResult(value, { expected: expected(expect), phase: p, job, attempt });
  const commit = (rel, content = '# x\n', message = rel) => commitFile(worktree, rel, content, message);
  const commitIn = (repo, rel, content = 'x\n', message = rel) => commitFile(worktrees[repo].worktree, rel, content, message);
  return { root, origin, worktree, baseSha, job, phase, dir, specSha, goodResult, check, commit, commitIn };
}

test('a result carrying an earlier attempt\'s id is invalid-result', async () => {
  const { job, phase, dir, goodResult } = await fixture();
  await writeResult(dir, goodResult({ attemptId: 'a1' }));
  const read = await readResult(dir);
  const v = await validateResult(read.value, { expected: { jobId: job.jobId, phaseId: 'spec', taskId: null, attemptId: 'a2' }, phase, job });
  assert.equal(v.ok, false);
  assert.match(v.errors[0], /identity mismatch: attemptId/);
});

test('identity is checked field by field, and a missing field never matches', async () => {
  const { goodResult, check } = await fixture();
  for (const key of ['jobId', 'phaseId', 'taskId', 'attemptId']) {
    const value = goodResult();
    delete value[key];
    const v = await check(value);
    assert.equal(v.ok, false, key);
    assert.equal(v.errors[0], `identity mismatch: ${key}`);
  }
  const v = await check(goodResult({ taskId: 'T1' }));
  assert.equal(v.errors[0], 'identity mismatch: taskId');
});

test('attemptDir and artifactPaths follow the spec layout', async () => {
  const w = path.join('/tmp', 'wt');
  assert.equal(attemptDir(w, { jobId: 'j1', phase: 'spec', task: null, attemptId: 'a1' }), path.join(w, '.superpowers', 'superagent', 'j1', 'attempts', 'spec', 'a1'));
  assert.equal(attemptDir(w, { jobId: 'j1', phase: 'implement', task: 'T1', attemptId: 'a3' }), path.join(w, '.superpowers', 'superagent', 'j1', 'attempts', 'implement', 'T1', 'a3'));
  for (const bad of [{ task: '../x' }, { attemptId: '..' }, { phase: 'a/b' }, { jobId: '' }]) {
    assert.throws(() => attemptDir(w, { jobId: 'j1', phase: 'spec', task: null, attemptId: 'a1', ...bad }), /unsafe/);
  }
  const job = deriveJob(provisionedEvents({ jobId: JOB_ID, slug: 'add-hello-12345678', createdDate: '2026-11-03' }));
  assert.deepEqual(artifactPaths(job), {
    brief: 'docs/superpowers/jobs/add-hello-12345678/brief.md',
    spec: 'docs/superpowers/specs/2026-11-03-add-hello-12345678-design.md',
    plan: 'docs/superpowers/plans/2026-11-03-add-hello-12345678.md',
    tasks: 'docs/superpowers/jobs/add-hello-12345678/tasks.json',
    testReport: 'docs/superpowers/jobs/add-hello-12345678/test-report.md',
  });
});

test('readResult ignores a tmp-only publish and reports an unparseable file', async () => {
  const dir = await tempDir('sa-res-read-');
  assert.deepEqual(await readResult(path.join(dir, 'never-made')), { state: 'missing' });
  await fs.writeFile(path.join(dir, `${RESULT_FILE}.tmp`), '{"status":"done"}');
  assert.deepEqual(await readResult(dir), { state: 'missing' });
  await fs.writeFile(path.join(dir, RESULT_FILE), '{"status":');
  const bad = await readResult(dir);
  assert.equal(bad.state, 'unparseable');
  assert.equal(typeof bad.error, 'string');
  await fs.writeFile(path.join(dir, RESULT_FILE), '\uFEFF{"status":"done"}');
  const bytes = Buffer.from('\uFEFF{"status":"done"}');
  assert.deepEqual(await readResult(dir), { state: 'present', value: { status: 'done' }, hash: createHash('sha256').update(bytes).digest('hex') });
});

test('readResult returns the sha256 of the bytes it read', async () => {
  const dir = await tempDir('sa-res-hash-');
  const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"status":"done"}')]);
  await fs.writeFile(path.join(dir, RESULT_FILE), bytes);
  assert.equal((await readResult(dir)).hash, createHash('sha256').update(bytes).digest('hex'));
  await fs.writeFile(path.join(dir, RESULT_FILE), '{"status":');
  const bad = await readResult(dir);
  assert.equal(bad.hash, createHash('sha256').update('{"status":').digest('hex'));
});

test('readResult gives hash null for a directory', async () => {
  const dir = await tempDir('sa-res-hashdir-');
  await fs.mkdir(path.join(dir, RESULT_FILE));
  const r = await readResult(dir);
  assert.equal(r.state, 'unparseable');
  assert.equal(r.hash, null);
});

test('branchHeads reads each repo\'s tip', async () => {
  const f = await fixture({ extraRepos: ['lib'] });
  const libSha = await f.commitIn('lib', 'src/l.js');
  const res = await branchHeads(f.job, { git: defaultGit });
  assert.deepEqual(res, { ok: true, heads: { primary: f.specSha, lib: libSha } });
});

test('branchHeads fails for a repo without a worktree', async () => {
  const f = await fixture();
  const job = { ...f.job, repos: f.job.repos.map((r) => ({ ...r, worktree: null })) };
  const res = await branchHeads(job, { git: defaultGit });
  assert.equal(res.ok, false);
  assert.equal(res.repo, 'primary');
  assert.equal(typeof res.error, 'string');
});

test('branchTestCommit finds a test commit', async () => {
  const f = await fixture({ commitSpec: false, created: NO_TESTS });
  const sha = await f.commit('tests/a.test.mjs', 'x\n');
  assert.deepEqual(await branchTestCommit(f.job, { git: defaultGit }), { ok: false, code: 'ERR_BRANCH_HAS_TESTS', repo: 'primary', commit: sha, file: 'tests/a.test.mjs' });
});

test('branchTestCommit is ok on a clean branch', async () => {
  const f = await fixture({ commitSpec: false, created: NO_TESTS });
  await f.commit('src/a.js', 'x\n');
  assert.deepEqual(await branchTestCommit(f.job, { git: defaultGit }), { ok: true });
});

test('branchTestCommit refuses a repo with no baseSha', async () => {
  const f = await fixture({ commitSpec: false, created: NO_TESTS });
  const job = { ...f.job, repos: f.job.repos.map((r) => ({ ...r, baseSha: null })) };
  const res = await branchTestCommit(job, { git: defaultGit });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'ERR_BRANCH_CHECK_FAILED');
  assert.equal(res.repo, 'primary');
});

test('isTestFileError matches only the test-file error', () => {
  assert.equal(isTestFileError('commit includes test files: a.test.js'), true);
  assert.equal(isTestFileError('commit includes superagent files: .superpowers/x'), false);
});

test('schema errors are reported', async () => {
  const { goodResult, check, specSha } = await fixture();
  const cases = [
    goodResult({ status: 'maybe' }),
    goodResult({ question: 'Which?', status: 'done' }),
    goodResult({ artifacts: ['/abs/x'] }),
    goodResult({ artifacts: ['../x'] }),
    goodResult({ artifacts: ['docs/../../x'] }),
    goodResult({ artifacts: ['..\\x'] }),
    goodResult({ artifacts: ['C:\\x'] }),
    goodResult({ artifacts: 'docs/x' }),
    goodResult({ summary: '' }),
    goodResult({ summary: '   ' }),
    goodResult({ evidence: { checks: [{ cmd: 'npm test' }] } }),
    goodResult({ evidence: { checks: [{ cmd: 'npm test', exit: 0.5 }] } }),
    goodResult({ evidence: { commits: [specSha, '--output=pwned'] } }),
    goodResult({ evidence: { commits: [specSha, `${specSha.slice(0, 8)}^{tree}`] } }),
    goodResult({ evidence: 'lots' }),
    'not an object',
  ];
  for (const value of cases) {
    const v = await check(value);
    assert.equal(v.ok, false, JSON.stringify(value));
    assert.ok(v.errors.length > 0 && v.errors.every((e) => typeof e === 'string'));
  }
});

test('a long summary is truncated, not rejected', async () => {
  const { goodResult, check } = await fixture();
  const words = Array.from({ length: 70 }, (_, i) => `w${i}`);
  const v = await check(goodResult({ summary: words.join(' ') }));
  assert.equal(v.ok, true, JSON.stringify(v.errors));
  assert.equal(v.result.summary, words.slice(0, 60).join(' '));
});

test('done without its required output, or with an empty one, is invalid', async () => {
  const fresh = await fixture({ commitSpec: false });
  const missing = await fresh.check(fresh.goodResult());
  assert.equal(missing.ok, false);
  assert.match(missing.errors[0], /missing output: docs\/superpowers\/specs\//);

  const empty = await fixture({ specContent: '' });
  const v = await empty.check(empty.goodResult());
  assert.equal(v.ok, false);
  assert.match(v.errors[0], /empty output/);

  const good = await fixture();
  const ok = await good.check(good.goodResult());
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
});

test('an output committed earlier on the job branch counts once that commit is listed', async () => {
  const f = await fixture();
  const followUp = await f.commit('notes.txt', 'later\n', 'follow-up');
  const onlyLast = await f.check(f.goodResult({ evidence: { commits: [followUp] } }));
  assert.equal(onlyLast.ok, false);
  assert.match(onlyLast.errors.join('\n'), /output not committed by a listed commit/);
  const both = await f.check(f.goodResult({ evidence: { commits: [f.specSha, followUp] } }));
  assert.equal(both.ok, true, JSON.stringify(both.errors));
});

test('an author phase\'s output must be committed by a listed commit', async () => {
  const a = await fixture({ commitSpec: false });
  const spec = path.join(a.worktree, ...artifactPaths(a.job).spec.split('/'));
  await fs.mkdir(path.dirname(spec), { recursive: true });
  await fs.writeFile(spec, '# never committed\n');
  const otherSha = await commitFile(a.worktree, 'other.txt', 'x\n', 'unrelated');
  const va = await a.check(a.goodResult({ evidence: { commits: [otherSha] } }));
  assert.equal(va.ok, false);
  assert.match(va.errors.join('\n'), /output not committed by a listed commit: docs\/superpowers\/specs\//);

  const b = await fixture();
  const vb = await b.check(b.goodResult({ evidence: { commits: [] } }));
  assert.equal(vb.ok, false);
  assert.match(vb.errors.join('\n'), /output not committed by a listed commit/);

  const c = await fixture();
  await fs.appendFile(path.join(c.worktree, ...artifactPaths(c.job).spec.split('/')), 'edited later\n');
  const vc = await c.check(c.goodResult());
  assert.equal(vc.ok, false);
  assert.match(vc.errors.join('\n'), /output changed after its commit: docs\/superpowers\/specs\//);

  const d = await fixture();
  assert.equal((await d.check(d.goodResult())).ok, true);
});

test('commit evidence must be new work on the job branch', async () => {
  const f = await fixture();
  const ok = await f.check(f.goodResult({ evidence: { commits: [f.specSha.slice(0, 10)] } }));
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  assert.deepEqual(ok.result.commits, [{ repo: 'primary', sha: f.specSha }]);
  const asObject = await f.check(f.goodResult({ evidence: { commits: [{ repo: 'primary', sha: f.specSha }] } }));
  assert.equal(asObject.ok, true, JSON.stringify(asObject.errors));

  const absent = await f.check(f.goodResult({ evidence: { commits: [f.specSha, 'deadbeef'.repeat(5)] } }));
  assert.equal(absent.ok, false);
  assert.match(absent.errors.join('\n'), /commit not found/);

  assert.equal(f.job.repos[0].baseSha, f.baseSha);
  const base = await f.check(f.goodResult({ evidence: { commits: [f.specSha, f.job.repos[0].baseSha] } }));
  assert.equal(base.ok, false);
  assert.match(base.errors.join('\n'), /commit predates the job/);

  git(f.origin, 'checkout', '-q', '-b', 'elsewhere');
  const elsewhere = await commitFile(f.origin, 'elsewhere.txt', 'x\n', 'other branch');
  const off = await f.check(f.goodResult({ evidence: { commits: [f.specSha, elsewhere] } }));
  assert.equal(off.ok, false);
  assert.match(off.errors.join('\n'), /commit not on the job branch/);

  const nope = await f.check(f.goodResult({ evidence: { commits: [f.specSha, { repo: 'nope', sha: f.specSha }] } }));
  assert.equal(nope.ok, false);
  assert.match(nope.errors.join('\n'), /unknown repo/);
});

test('after accept renamed the branch, commits are checked on the new name', async () => {
  const f = await fixture();
  const renamed = 'feature/add-hello';
  git(f.worktree, 'branch', '-m', f.job.branch, renamed);
  const job = { ...f.job, finalBranch: renamed };
  const expected = { jobId: JOB_ID, phaseId: 'spec', taskId: null, attemptId: 'a2' };
  const done = await validateResult(f.goodResult(), { expected, phase: f.phase, job });
  assert.equal(done.ok, true, JSON.stringify(done.errors));
  const blocked = await validateResult(f.goodResult({ status: 'blocked', artifacts: [], question: 'Which?', evidence: { commits: [], checks: [] } }), { expected, phase: f.phase, job });
  assert.equal(blocked.ok, true, JSON.stringify(blocked.errors));
  const stale = await validateResult(f.goodResult(), { expected, phase: f.phase, job: f.job });
  assert.equal(stale.ok, false);
});

test('review phases require verdict and well-formed findings', async () => {
  const f = await fixture();
  const review = (over) => f.goodResult({ phaseId: 'spec-review', artifacts: [], ...over });
  const asReview = { phase: REVIEW_PHASE, expect: { phaseId: 'spec-review' } };
  const finding = (disposition) => ({ id: 'F1', severity: 'major', text: 'Missing error case.', disposition });

  assert.equal((await f.check(review({ findings: [] }), asReview)).ok, false);
  assert.equal((await f.check(review({ verdict: 'changes', findings: [finding('declined:')] }), asReview)).ok, false);
  assert.equal((await f.check(review({ verdict: 'changes', findings: [{ ...finding('open'), severity: 'nit' }] }), asReview)).ok, false);
  assert.equal((await f.check(review({ verdict: 'changes', findings: [{ ...finding('open'), text: '' }] }), asReview)).ok, false);
  for (const disposition of ['fixed', 'open', 'declined: out of scope']) {
    const v = await f.check(review({ verdict: 'changes', findings: [finding(disposition)] }), asReview);
    assert.equal(v.ok, true, `${disposition}: ${JSON.stringify(v.errors)}`);
  }

  const ignored = await f.check(f.goodResult({ verdict: 'maybe', findings: [finding('declined:')] }));
  assert.equal(ignored.ok, true, JSON.stringify(ignored.errors));
});

const SLUG = 'add-hello-12345678';
const JOBS = `docs/superpowers/jobs/${SLUG}`;
const m2Job = () => deriveJob(provisionedEvents({ jobId: JOB_ID, slug: SLUG, createdDate: '2026-11-03', pipeline: MILESTONE_2_PIPELINE }));
const phaseOf = (job, id) => job.pipeline.find((p) => p.phase === id);
const finding = (id, severity, disposition) => ({ id, severity, text: `Finding ${id}.`, disposition });

test('requiredOutputs maps each purpose to its path', () => {
  const job = m2Job();
  const a = artifactPaths(job);
  const cases = [
    [{ phase: phaseOf(job, 'plan'), purpose: 'author' }, [a.plan, a.tasks]],
    [{ phase: phaseOf(job, 'test'), purpose: 'test' }, [a.testReport]],
    [{ phase: phaseOf(job, 'spec-review'), purpose: 'review', round: 2 }, [`${JOBS}/reviews/spec-review-r2.md`]],
    [{ phase: phaseOf(job, 'spec-review'), purpose: 'fix', round: 2 }, [`${JOBS}/reviews/spec-review-r2-response.md`]],
    [{ phase: phaseOf(job, 'plan-review'), purpose: 'verify' }, [`${JOBS}/reviews/plan-review-verify.md`]],
    [{ phase: phaseOf(job, 'implement'), purpose: 'verify', task: 'T1' }, [`${JOBS}/tasks/T1-verify.md`]],
    [{ phase: phaseOf(job, 'implement'), purpose: 'implement', round: 1, task: 'T1' }, [`${JOBS}/tasks/T1-report.md`]],
    [{ phase: phaseOf(job, 'implement'), purpose: 'fix', round: 1, task: 'T1' }, [`${JOBS}/tasks/T1-report.md`]],
    [{ phase: phaseOf(job, 'implement'), purpose: 'task-review', round: 3, task: 'T1' }, [`${JOBS}/tasks/T1-review-r3.md`]],
  ];
  for (const [args, want] of cases) assert.deepEqual(requiredOutputs(job, args), want, `${args.purpose} ${args.phase.phase}`);
  assert.throws(() => requiredOutputs(job, { phase: phaseOf(job, 'spec'), purpose: 'nope' }), /purpose/);
  assert.throws(() => requiredOutputs(job, { phase: phaseOf(job, 'spec-review'), purpose: 'review' }), /round/);
});

test('reviewPaths builds round and task scoped paths under the slug', () => {
  const job = m2Job();
  assert.deepEqual(reviewPaths(job, { phase: 'spec-review', round: 2, taskId: 'T1' }), {
    review: `${JOBS}/reviews/spec-review-r2.md`,
    response: `${JOBS}/reviews/spec-review-r2-response.md`,
    verify: `${JOBS}/reviews/spec-review-verify-r2.md`,
    report: `${JOBS}/tasks/T1-report.md`,
    taskReview: `${JOBS}/tasks/T1-review-r2.md`,
    taskVerify: `${JOBS}/tasks/T1-verify-r2.md`,
  });
  const phaseOnly = reviewPaths(job, { phase: 'plan-review' });
  assert.equal(phaseOnly.verify, `${JOBS}/reviews/plan-review-verify.md`);
  assert.equal(phaseOnly.review, null);
  assert.equal(phaseOnly.report, null);
  assert.throws(() => reviewPaths(job, { phase: 'implement', taskId: '../x' }), /unsafe/);
  assert.throws(() => reviewPaths(job, { phase: 'a/b', round: 1 }), /unsafe/);
});

test('extra-round verifier paths carry the round', () => {
  const job = m2Job();
  assert.ok(reviewPaths(job, { phase: 'spec-review', round: 2 }).verify.endsWith('/reviews/spec-review-verify-r2.md'));
  assert.ok(reviewPaths(job, { phase: 'implement', taskId: 'T1', round: 2 }).taskVerify.endsWith('/tasks/T1-verify-r2.md'));
  const base = reviewPaths(job, { phase: 'implement', taskId: 'T1', round: null });
  assert.equal(base.verify, `${JOBS}/reviews/implement-verify.md`);
  assert.equal(base.taskVerify, `${JOBS}/tasks/T1-verify.md`);
});

test('reviseOutputs maps spec to [spec] and plan to [plan, tasks]', () => {
  const job = m2Job();
  const a = artifactPaths(job);
  assert.deepEqual(reviseOutputs(job, phaseOf(job, 'spec-review')), [a.spec]);
  assert.deepEqual(reviseOutputs(job, phaseOf(job, 'plan-review')), [a.plan, a.tasks]);
});

async function reviewFixture(opts) {
  const f = await fixture({ pipeline: MILESTONE_2_PIPELINE, ...opts });
  const review = phaseOf(f.job, 'spec-review');
  const paths = reviewPaths(f.job, { phase: 'spec-review', round: 1 });
  const result = (rel, sha, over = {}) => f.goodResult({ phaseId: 'spec-review', artifacts: [rel], evidence: { commits: sha ? [sha] : [] }, ...over });
  const as = (attempt) => ({ phase: review, expect: { phaseId: 'spec-review' }, attempt: { round: 1, final: false, task: null, ...attempt } });
  return { ...f, review, paths, result, as };
}

test('review: approve with an open blocker is invalid', async () => {
  const f = await reviewFixture();
  const sha = await f.commit(f.paths.review);
  const v = await f.check(f.result(f.paths.review, sha, { verdict: 'approve', findings: [finding('F1', 'blocker', 'open')] }), f.as({ purpose: 'review' }));
  assert.equal(v.ok, false);
  assert.match(v.errors.join('\n'), /approve.*blocker/);
});

test('review: changes with no findings is invalid', async () => {
  const f = await reviewFixture();
  const sha = await f.commit(f.paths.review);
  const v = await f.check(f.result(f.paths.review, sha, { verdict: 'changes', findings: [] }), f.as({ purpose: 'review' }));
  assert.equal(v.ok, false);
  assert.match(v.errors.join('\n'), /changes.*finding/);
  const missing = await f.check(f.result(f.paths.review, sha, { verdict: 'changes' }), f.as({ purpose: 'task-review' }));
  assert.equal(missing.ok, false);
});

test('review: a committed review file with approve and only minor findings is ok', async () => {
  const f = await reviewFixture();
  const sha = await f.commit(f.paths.review);
  const v = await f.check(f.result(f.paths.review, sha, { verdict: 'approve', findings: [finding('F1', 'minor', 'open')] }), f.as({ purpose: 'review' }));
  assert.equal(v.ok, true, JSON.stringify(v.errors));
  const fixed = await f.check(f.result(f.paths.review, sha, { verdict: 'approve', findings: [finding('F1', 'blocker', 'fixed')] }), f.as({ purpose: 'review' }));
  assert.equal(fixed.ok, true, JSON.stringify(fixed.errors));
});

test('a review file not committed by a listed commit is invalid-result', async () => {
  const f = await reviewFixture();
  const abs = path.join(f.worktree, ...f.paths.review.split('/'));
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, '# review\n');
  const v = await f.check(f.result(f.paths.review, f.specSha, { verdict: 'approve', findings: [] }), f.as({ purpose: 'review' }));
  assert.equal(v.ok, false);
  assert.match(v.errors.join('\n'), /output not committed by a listed commit: docs\/superpowers\/jobs\/[^/]+\/reviews\/spec-review-r1\.md/);
});

test('fix: a fixed disposition for an id the review did not list is invalid', async () => {
  const f = await reviewFixture();
  const sha = await f.commit(f.paths.response);
  const v = await f.check(f.result(f.paths.response, sha, { findings: [finding('F1', 'major', 'fixed'), finding('F9', 'major', 'fixed')] }),
    f.as({ purpose: 'fix', reviewFindings: ['F1', 'F2'] }));
  assert.equal(v.ok, false);
  assert.match(v.errors.join('\n'), /F9/);
  const none = await f.check(f.result(f.paths.response, sha), f.as({ purpose: 'fix', reviewFindings: ['F1'] }));
  assert.equal(none.ok, false);
  assert.match(none.errors.join('\n'), /findings must be an array/);
});

test('fix: findings covering the review\'s ids with fixed/declined/open are ok', async () => {
  const f = await reviewFixture();
  const sha = await f.commit(f.paths.response);
  const findings = [finding('F1', 'blocker', 'fixed'), finding('F2', 'major', 'declined: out of scope'), finding('F3', 'minor', 'open')];
  const reviewFindings = [finding('F1', 'blocker', 'open'), finding('F2', 'major', 'open'), finding('F3', 'minor', 'open')];
  const v = await f.check(f.result(f.paths.response, sha, { verdict: 'whatever', findings }), f.as({ purpose: 'fix', reviewFindings }));
  assert.equal(v.ok, true, JSON.stringify(v.errors));
});

test('fix (non-final): an open blocker is invalid; the same result with final true is ok', async () => {
  const f = await reviewFixture();
  const sha = await f.commit(f.paths.response);
  const value = f.result(f.paths.response, sha, { findings: [finding('F1', 'blocker', 'open')] });
  const nonFinal = await f.check(value, f.as({ purpose: 'fix', reviewFindings: ['F1'] }));
  assert.equal(nonFinal.ok, false);
  assert.match(nonFinal.errors.join('\n'), /blocker.*open/);
  const downgraded = await f.check(f.result(f.paths.response, sha, { findings: [finding('F1', 'minor', 'open')] }),
    f.as({ purpose: 'fix', reviewFindings: [finding('F1', 'blocker', 'open')] }));
  assert.equal(downgraded.ok, false, 'the review\'s severity counts, not a downgraded one');
  const final = await f.check(value, f.as({ purpose: 'fix', final: true, reviewFindings: ['F1'] }));
  assert.equal(final.ok, true, JSON.stringify(final.errors));
});

test('fix: a missing, empty or dirty revise-set file is invalid; declining everything with a clean tree and no touching commit is ok', async () => {
  const fixAttempt = { purpose: 'fix', reviewFindings: ['F1'] };
  const declined = { findings: [finding('F1', 'major', 'declined: not needed')] };

  const missing = await reviewFixture({ commitSpec: false });
  const ms = await missing.commit(missing.paths.response);
  const vm = await missing.check(missing.result(missing.paths.response, ms, declined), missing.as(fixAttempt));
  assert.equal(vm.ok, false);
  assert.match(vm.errors.join('\n'), /missing revised output: docs\/superpowers\/specs\//);

  const empty = await reviewFixture({ specContent: '' });
  const es = await empty.commit(empty.paths.response);
  const ve = await empty.check(empty.result(empty.paths.response, es, declined), empty.as(fixAttempt));
  assert.equal(ve.ok, false);
  assert.match(ve.errors.join('\n'), /empty revised output: docs\/superpowers\/specs\//);

  const dirty = await reviewFixture();
  const ds = await dirty.commit(dirty.paths.response);
  await fs.appendFile(path.join(dirty.worktree, ...artifactPaths(dirty.job).spec.split('/')), 'uncommitted\n');
  const vd = await dirty.check(dirty.result(dirty.paths.response, ds, declined), dirty.as(fixAttempt));
  assert.equal(vd.ok, false);
  assert.match(vd.errors.join('\n'), /revised output has uncommitted changes: docs\/superpowers\/specs\//);

  const clean = await reviewFixture();
  const cs = await clean.commit(clean.paths.response);
  const vc = await clean.check(clean.result(clean.paths.response, cs, declined), clean.as(fixAttempt));
  assert.equal(vc.ok, true, JSON.stringify(vc.errors));
});

test('verify: missing, extra or duplicate ids are invalid; exact coverage with evidence is ok', async () => {
  const f = await reviewFixture();
  const verify = reviewPaths(f.job, { phase: 'spec-review' }).verify;
  const sha = await f.commit(verify);
  const entry = (id) => ({ id, verified: false, evidence: `Checked ${id} against the code.` });
  const as = f.as({ purpose: 'verify', round: null, contested: ['F1', 'F2'] });
  for (const ids of [['F1'], ['F1', 'F2', 'F3'], ['F1', 'F1', 'F2']]) {
    const v = await f.check(f.result(verify, sha, { verified: ids.map(entry) }), as);
    assert.equal(v.ok, false, ids.join(','));
  }
  const notArray = await f.check(f.result(verify, sha, { verified: 'all' }), as);
  assert.equal(notArray.ok, false);
  const ok = await f.check(f.result(verify, sha, { verified: [entry('F2'), { ...entry('F1'), verified: true }] }), as);
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
});

test('verify: verified must be boolean and evidence non-empty', async () => {
  const f = await reviewFixture();
  const verify = reviewPaths(f.job, { phase: 'spec-review' }).verify;
  const sha = await f.commit(verify);
  const as = f.as({ purpose: 'verify', round: null, contested: ['F1'] });
  const bads = [
    { id: 'F1', verified: 'yes', evidence: 'x' },
    { id: 'F1', verified: true, evidence: '  ' },
    { id: 'F1', verified: true },
    { id: 7, verified: true, evidence: 'x' },
  ];
  for (const bad of bads) {
    const v = await f.check(f.result(verify, sha, { verified: [bad] }), as);
    assert.equal(v.ok, false, JSON.stringify(bad));
  }
});

async function testFixture(opts) {
  const f = await fixture({ pipeline: MILESTONE_2_PIPELINE, ...opts });
  const failed = (over = {}) => f.goodResult({ phaseId: 'test', status: 'failed', artifacts: [], evidence: { commits: [] }, summary: 'Two tests fail.', ...over });
  const as = { phase: phaseOf(f.job, 'test'), expect: { phaseId: 'test' }, attempt: { purpose: 'test', round: null, final: false, task: null } };
  return { ...f, failed, as };
}

test('test: failed without findings is invalid; failed with findings is ok and outcomeForResult is failed with a signature', async () => {
  const f = await testFixture();
  assert.equal((await f.check(f.failed(), f.as)).ok, false);
  assert.equal((await f.check(f.failed({ findings: [] }), f.as)).ok, false);
  assert.equal((await f.check(f.failed({ findings: [{ id: 'F1', severity: 'nit', text: 'x' }] }), f.as)).ok, false);
  const findings = [{ id: 'F1', severity: 'major', text: 'hello() returns undefined.' }];
  const v = await f.check(f.failed({ findings }), f.as);
  assert.equal(v.ok, true, JSON.stringify(v.errors));
  const outcome = outcomeForResult(v.result);
  assert.equal(outcome.outcome, 'failed');
  assert.equal(outcome.reason, 'failed');
  assert.equal(typeof outcome.signature, 'string');
  assert.deepEqual(outcome.findings, findings);
});

test('test: a finding with an unknown repo is invalid; a finding naming additional repo "lib" is ok', async () => {
  const f = await testFixture({ extraRepos: ['lib'] });
  const repoFinding = (repo) => [{ id: 'F1', severity: 'major', text: 'lib export missing.', repo }];
  const bad = await f.check(f.failed({ findings: repoFinding('nope') }), f.as);
  assert.equal(bad.ok, false);
  assert.match(bad.errors.join('\n'), /repo/);
  const ok = await f.check(f.failed({ findings: repoFinding('lib') }), f.as);
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
});

test('outcomeForResult: a failed result\'s signature is stable across hex addresses and counts', () => {
  const a = outcomeForResult({ status: 'failed', summary: 'Crash at 0x7ffd1234 after 12 retries in deadbeef01\nfirst detail' });
  const b = outcomeForResult({ status: 'failed', summary: 'Crash at 0xabc after 3 retries in 0123abcd99\nother detail' });
  assert.equal(a.signature, b.signature);
  const blocked = outcomeForResult({ status: 'blocked', summary: 'Crash at 0x1 after 1 retries in abcdef1' });
  assert.equal(blocked.reason, 'blocked');
  assert.notEqual(blocked.signature, a.signature);
  const done = outcomeForResult({ status: 'done', verdict: 'approve', findings: [], verified: [] });
  assert.deepEqual(done, { outcome: 'done', verdict: 'approve', findings: [], verified: [] });
});

test('without attempt, Plan 2 validation is unchanged', async () => {
  const good = await fixture();
  const plain = await good.check(good.goodResult());
  const withAttempt = await good.check(good.goodResult(), { attempt: { purpose: 'author' } });
  assert.equal(plain.ok, true, JSON.stringify(plain.errors));
  assert.deepEqual(withAttempt, plain);

  const bad = await fixture({ commitSpec: false });
  const plainBad = await bad.check(bad.goodResult());
  const withAttemptBad = await bad.check(bad.goodResult(), { attempt: { purpose: 'author' } });
  assert.equal(plainBad.ok, false);
  assert.deepEqual(withAttemptBad, plainBad);
});

test('a truncated summary keeps its first line, so long failures that differ after line 1 share a signature', async () => {
  const f = await testFixture();
  const findings = [{ id: 'F1', severity: 'major', text: 'hello() returns undefined.' }];
  const tail = (tag) => Array.from({ length: 70 }, (_, i) => `${tag}${String.fromCharCode(97 + (i % 26))}`).join(' ');
  const first = 'npm test failed in hello.test.js';
  const a = await f.check(f.failed({ findings, summary: `${first}\n${tail('alpha')}` }), f.as);
  const b = await f.check(f.failed({ findings, summary: `${first}\n${tail('omega')}` }), f.as);
  assert.equal(a.ok && b.ok, true, JSON.stringify([a.errors, b.errors]));
  assert.equal(a.result.summary.split('\n')[0], first);
  assert.equal(a.result.summary.trim().split(/\s+/).length, 60);
  assert.equal(outcomeForResult(a.result).signature, outcomeForResult(b.result).signature);
});

test('duplicate finding ids are invalid in review and fix results', async () => {
  const f = await reviewFixture();
  const reviewSha = await f.commit(f.paths.review);
  const dupReview = await f.check(f.result(f.paths.review, reviewSha, { verdict: 'changes', findings: [finding('F1', 'major', 'open'), finding('F1', 'minor', 'open')] }),
    f.as({ purpose: 'review' }));
  assert.equal(dupReview.ok, false);
  assert.match(dupReview.errors.join('\n'), /duplicate id "F1"/);

  const responseSha = await f.commit(f.paths.response);
  const dupFix = await f.check(f.result(f.paths.response, responseSha, { findings: [finding('F1', 'blocker', 'fixed'), finding('F1', 'blocker', 'declined: no')] }),
    f.as({ purpose: 'fix', final: true, reviewFindings: ['F1'] }));
  assert.equal(dupFix.ok, false);
  assert.match(dupFix.errors.join('\n'), /duplicate id "F1"/);
});

const task = (id, over = {}) => ({ id, title: `Task ${id}`, repos: ['primary'], dependsOn: [], acceptance: `${id} works.`, verify: 'npm test', ...over });
const libJob = () => deriveJob(provisionedEvents({ jobId: JOB_ID, slug: SLUG, repos: [{ id: 'primary', origin: '/repo' }, { id: 'lib', origin: '/lib' }] }));

test('parseTasks accepts a minimal valid list and fills origin/fromAttemptId', () => {
  const text = `\ufeff${JSON.stringify([task('T1', { verify: '' }), task('t-2', { repos: ['lib', 'primary'], dependsOn: ['T1'], notes: 'dropped' })])}`;
  const parsed = parseTasks(text, libJob());
  assert.equal(parsed.ok, true, JSON.stringify(parsed.errors));
  assert.deepEqual(parsed.tasks, [
    { id: 'T1', title: 'Task T1', repos: ['primary'], dependsOn: [], acceptance: 'T1 works.', verify: '', origin: 'plan', fromAttemptId: null },
    { id: 't-2', title: 'Task t-2', repos: ['lib', 'primary'], dependsOn: ['T1'], acceptance: 't-2 works.', verify: 'npm test', origin: 'plan', fromAttemptId: null },
  ]);
  assert.equal(parseTasks(JSON.stringify([task('a'.repeat(12))]), libJob()).ok, true, 'a 12-character id is allowed');
});

test('parseTasks rejects malformed lists, naming the field', () => {
  const { title, ...noTitle } = task('T1');
  const { acceptance, ...noAcceptance } = task('T1');
  const cases = [
    ['not JSON', '[{', /JSON/],
    ['not an array', JSON.stringify(task('T1')), /tasks\.json must be a JSON array/],
    ['empty', '[]', /tasks\.json must list at least one task/],
    ['a non-object element', JSON.stringify([task('T1'), 7]), /tasks\[1\] must be an object/],
    ['missing title', JSON.stringify([noTitle]), /tasks\[0\]\.title/],
    ['blank title', JSON.stringify([task('T1', { title: '  ' })]), /tasks\[0\]\.title/],
    ['missing acceptance', JSON.stringify([noAcceptance]), /tasks\[0\]\.acceptance/],
    ['empty repos', JSON.stringify([task('T1', { repos: [] })]), /tasks\[0\]\.repos/],
    ['an unknown repo', JSON.stringify([task('T1', { repos: ['primary', 'nope'] })]), /tasks\[0\]\.repos: unknown repo "nope"/],
    ['an unknown dependsOn', JSON.stringify([task('T1', { dependsOn: ['T9'] })]), /tasks\[0\]\.dependsOn: unknown task "T9"/],
    ['a non-array dependsOn', JSON.stringify([task('T1', { dependsOn: 'T2' })]), /tasks\[0\]\.dependsOn/],
    ['a self dependency', JSON.stringify([task('T1', { dependsOn: ['T1'] })]), /tasks\[0\]\.dependsOn: "T1" depends on itself/],
    ['a dependency cycle (A->B->A)', JSON.stringify([task('A', { dependsOn: ['B'] }), task('B', { dependsOn: ['A'] }), task('C', { dependsOn: ['A'] })]), /dependsOn: dependency cycle among "A", "B"$/m],
    ['a duplicate id', JSON.stringify([task('T1'), task('T1')]), /tasks\[1\]\.id: duplicate id "T1"/],
    ['a duplicate id differing only in case', JSON.stringify([task('T1'), task('t1')]), /tasks\[1\]\.id: duplicate id "t1"/],
    ['an id with a path separator', JSON.stringify([task('a/b')]), /tasks\[0\]\.id/],
    ['an id with a backslash', JSON.stringify([task('a\\b')]), /tasks\[0\]\.id/],
    ['an id with a space', JSON.stringify([task('a b')]), /tasks\[0\]\.id/],
    ['an id over 12 chars', JSON.stringify([task('a'.repeat(13))]), /tasks\[0\]\.id must be 1-12/],
    ['an id starting with a hyphen', JSON.stringify([task('-a')]), /tasks\[0\]\.id/],
    ['a non-string verify', JSON.stringify([task('T1', { verify: null })]), /tasks\[0\]\.verify/],
  ];
  for (const [name, text, want] of cases) {
    const parsed = parseTasks(text, libJob());
    assert.equal(parsed.ok, false, name);
    assert.match(parsed.errors.join('\n'), want, name);
  }
});

test('parseTasks rejects an id matching the generated fix-task pattern', () => {
  for (const id of ['F-0123abcd', 'f-0123ABCD']) {
    const parsed = parseTasks(JSON.stringify([task(id)]), libJob());
    assert.equal(parsed.ok, false, id);
    assert.match(parsed.errors.join('\n'), /tasks\[0\]\.id: .*reserved/, id);
  }
  for (const id of ['F-0123abc', 'F-0123abcg', 'Fx0123abcd']) assert.equal(parseTasks(JSON.stringify([task(id)]), libJob()).ok, true, id);
});

async function commitFiles(cwd, files, message) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(cwd, ...rel.split('/'));
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content);
    git(cwd, 'add', '--', rel);
  }
  git(cwd, 'commit', '-q', '-m', message);
  return git(cwd, 'rev-parse', 'HEAD');
}

const CYCLIC = [task('A', { dependsOn: ['B'] }), task('B', { dependsOn: ['A'] })];
const VALID = [task('A'), task('B', { dependsOn: ['A'] })];

async function planFixture(tasks) {
  const f = await fixture({ pipeline: MILESTONE_2_PIPELINE });
  const a = artifactPaths(f.job);
  const sha = await commitFiles(f.worktree, { [a.plan]: '# plan\n', [a.tasks]: JSON.stringify(tasks) }, 'plan');
  return { ...f, a, sha };
}

test('the planner\'s done result is invalid-result when tasks.json has a cycle', async () => {
  const run = async (tasks) => {
    const f = await planFixture(tasks);
    const value = f.goodResult({ phaseId: 'plan', artifacts: [f.a.plan, f.a.tasks], evidence: { commits: [f.sha] } });
    return f.check(value, { phase: phaseOf(f.job, 'plan'), expect: { phaseId: 'plan' }, attempt: { purpose: 'author' } });
  };
  const cyclic = await run(CYCLIC);
  assert.equal(cyclic.ok, false);
  assert.match(cyclic.errors.join('\n'), /dependsOn: dependency cycle among "A", "B"/);
  const valid = await run(VALID);
  assert.equal(valid.ok, true, JSON.stringify(valid.errors));
});

test('a planner fix that leaves a cyclic tasks.json is invalid-result (review-phase fix revalidates tasks)', async () => {
  const run = async (tasks) => {
    const f = await planFixture(tasks);
    const response = reviewPaths(f.job, { phase: 'plan-review', round: 1 }).response;
    const sha = await f.commit(response);
    const value = f.goodResult({ phaseId: 'plan-review', artifacts: [response], evidence: { commits: [sha] }, findings: [finding('F1', 'major', 'declined: fine as is')] });
    return f.check(value, { phase: phaseOf(f.job, 'plan-review'), expect: { phaseId: 'plan-review' }, attempt: { purpose: 'fix', round: 1, final: false, task: null, reviewFindings: ['F1'] } });
  };
  const cyclic = await run(CYCLIC);
  assert.equal(cyclic.ok, false);
  assert.match(cyclic.errors.join('\n'), /dependsOn: dependency cycle among "A", "B"/);
  const valid = await run(VALID);
  assert.equal(valid.ok, true, JSON.stringify(valid.errors));
});

async function implementFixture({ created } = {}) {
  const ledger = created?.artifactRoot === 'ledger';
  const f = await fixture({ pipeline: MILESTONE_2_PIPELINE, extraRepos: ['lib'], commitSpec: !ledger, created });
  const report = reviewPaths(f.job, { taskId: 'T1' }).report;
  const reportSha = ledger ? (await writeAt(f.worktree, report, '# T1 report\n'), null) : await f.commit(report, '# T1 report\n');
  const primary = (sha) => ({ repo: 'primary', sha });
  const lib = (sha) => ({ repo: 'lib', sha });
  const result = (commits, checks = [{ cmd: 'npm test', exit: 0 }], over = {}) => f.goodResult({
    phaseId: 'implement', taskId: 'T1', artifacts: [report], evidence: { commits, checks }, ...over,
  });
  const as = (taskDef, attempt = {}) => ({
    phase: phaseOf(f.job, 'implement'),
    expect: { phaseId: 'implement', taskId: 'T1' },
    attempt: { purpose: 'implement', round: 1, final: false, task: 'T1', taskDef: task('T1', taskDef), ...attempt },
  });
  return { ...f, report, reportSha, primary, lib, result, as };
}

test('implement: no commit listed is invalid; a missing verify check is invalid; a verify check with exit 1 is invalid; matching check with exit 0 and a commit in a listed repo is ok', async () => {
  const f = await implementFixture();
  const codeSha = await f.commitIn('primary', 'src/hello.js', 'export const hello = 1;\n');
  const commits = [f.primary(f.reportSha), f.primary(codeSha)];

  const none = await f.check(f.result([]), f.as());
  assert.equal(none.ok, false);
  assert.match(none.errors.join('\n'), /evidence\.commits must list at least one commit/);

  const noCheck = await f.check(f.result(commits, [{ cmd: 'npm run lint', exit: 0 }]), f.as());
  assert.equal(noCheck.ok, false);
  assert.match(noCheck.errors.join('\n'), /evidence\.checks must include the task's verify command "npm test" with exit 0/);

  const failing = await f.check(f.result(commits, [{ cmd: 'npm test', exit: 1 }]), f.as());
  assert.equal(failing.ok, false);
  assert.match(failing.errors.join('\n'), /verify command "npm test"/);

  const ok = await f.check(f.result(commits, [{ cmd: 'npm test', exit: 1 }, { cmd: '  npm \t test\n', exit: 0 }]), f.as({ verify: ' npm  test ' }));
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
});

test('implement: a commit in a non-primary repo the task does not list is invalid', async () => {
  const f = await implementFixture();
  const codeSha = await f.commitIn('primary', 'src/hello.js');
  const libSha = await f.commitIn('lib', 'lib.js');
  const v = await f.check(f.result([f.primary(f.reportSha), f.primary(codeSha), f.lib(libSha)]), f.as({ repos: ['primary'] }));
  assert.equal(v.ok, false);
  assert.match(v.errors.join('\n'), /evidence\.commits\[2\]: repo "lib" is not one of the task's repos/);
});

test('implement: a task listing only an additional repo is ok with one commit in that repo plus the primary report commit, and invalid with only the primary report commit', async () => {
  const f = await implementFixture();
  const libSha = await f.commitIn('lib', 'lib.js');
  const ok = await f.check(f.result([f.primary(f.reportSha), f.lib(libSha)]), f.as({ repos: ['lib'] }));
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  const reportOnly = await f.check(f.result([f.primary(f.reportSha)]), f.as({ repos: ['lib'] }));
  assert.equal(reportOnly.ok, false);
  assert.match(reportOnly.errors.join('\n'), /evidence\.commits must include a commit in one of the task's repos \(lib\)/);
});

test('implement: an empty verify string needs no check', async () => {
  const f = await implementFixture();
  const codeSha = await f.commitIn('primary', 'src/hello.js');
  for (const verify of ['', '  \n']) {
    const v = await f.check(f.result([f.primary(f.reportSha), f.primary(codeSha)], []), f.as({ verify }));
    assert.equal(v.ok, true, JSON.stringify(v.errors));
  }
});

test('implement: a task fix follows the same evidence rules; a blocked result needs none; a done result needs taskDef', async () => {
  const f = await implementFixture();
  const fix = { purpose: 'fix', reviewFindings: ['F1'] };
  const findings = [finding('F1', 'major', 'fixed')];
  const reportOnly = await f.check(f.result([f.primary(f.reportSha)], undefined, { findings }), f.as({ repos: ['lib'] }, fix));
  assert.equal(reportOnly.ok, false);
  assert.match(reportOnly.errors.join('\n'), /task's repos \(lib\)/);
  const libSha = await f.commitIn('lib', 'lib.js');
  const ok = await f.check(f.result([f.primary(f.reportSha), f.lib(libSha)], undefined, { findings }), f.as({ repos: ['lib'] }, fix));
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));

  const blocked = await f.check(f.result([], [], { status: 'blocked', question: 'Which port?' }), f.as());
  assert.equal(blocked.ok, true, JSON.stringify(blocked.errors));
  await assert.rejects(f.check(f.result([f.primary(f.reportSha)]), f.as({}, { taskDef: undefined })), /taskDef/);
});

test('review: a missing disposition counts as open; a bad value is still invalid', async () => {
  const f = await reviewFixture();
  const sha = await f.commit(f.paths.review);
  const bare = (severity) => ({ id: 'F1', severity, text: 'No disposition given.' });
  const ok = await f.check(f.result(f.paths.review, sha, { verdict: 'changes', findings: [bare('major')] }), f.as({ purpose: 'review' }));
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  const okMinor = await f.check(f.result(f.paths.review, sha, { verdict: 'approve', findings: [bare('minor')] }), f.as({ purpose: 'review' }));
  assert.equal(okMinor.ok, true, JSON.stringify(okMinor.errors));
  const blocker = await f.check(f.result(f.paths.review, sha, { verdict: 'approve', findings: [bare('blocker')] }), f.as({ purpose: 'review' }));
  assert.equal(blocker.ok, false);
  assert.match(blocker.errors.join('\n'), /approve.*blocker/);
  const bad = await f.check(f.result(f.paths.review, sha, { verdict: 'changes', findings: [{ ...bare('major'), disposition: 'maybe' }] }), f.as({ purpose: 'review' }));
  assert.equal(bad.ok, false);
  assert.match(bad.errors.join('\n'), /disposition/);
});

test('fix: a missing disposition is still invalid', async () => {
  const f = await reviewFixture();
  const sha = await f.commit(f.paths.response);
  const v = await f.check(f.result(f.paths.response, sha, { findings: [{ id: 'F1', severity: 'major', text: 'x' }] }), f.as({ purpose: 'fix', reviewFindings: [{ id: 'F1', severity: 'major', text: 'x' }] }));
  assert.equal(v.ok, false);
  assert.match(v.errors.join('\n'), /disposition/);
});

test('test: findings are validated whatever the status - a blocked tester with [null] and string findings are invalid-result', async () => {
  const f = await testFixture();
  const blockedNull = await f.check(f.failed({ status: 'blocked', question: null, findings: [null] }), f.as);
  assert.equal(blockedNull.ok, false);
  assert.match(blockedNull.errors.join('\n'), /findings\[0\] must be an object/);
  const blockedStrings = await f.check(f.failed({ status: 'blocked', findings: ['npm test failed'] }), f.as);
  assert.equal(blockedStrings.ok, false);
  const failedStrings = await f.check(f.failed({ findings: ['npm test failed'] }), f.as);
  assert.equal(failedStrings.ok, false);
  assert.match(failedStrings.errors.join('\n'), /findings\[0\] must be an object/);
  const badSeverity = await f.check(f.failed({ status: 'blocked', findings: [{ id: 'F1', severity: 'nit', text: 'x' }] }), f.as);
  assert.equal(badSeverity.ok, false);
});

test('test: a blocked tester with valid findings and no question is accepted as failed/blocked', async () => {
  const f = await testFixture();
  const findings = [{ id: 'F1', severity: 'major', text: 'The dev server would not start.' }];
  const v = await f.check(f.failed({ status: 'blocked', question: null, findings }), f.as);
  assert.equal(v.ok, true, JSON.stringify(v.errors));
  const outcome = outcomeForResult(v.result);
  assert.equal(outcome.outcome, 'failed');
  assert.equal(outcome.reason, 'blocked');
  assert.deepEqual(outcome.findings, findings);
  const bare = await f.check(f.failed({ status: 'blocked', question: 'Which port?' }), f.as);
  assert.equal(bare.ok, true, JSON.stringify(bare.errors));
  assert.equal(outcomeForResult(bare.result).outcome, 'question');
});

test('blocked: review, task-review, fix and verify workers can ask a question; without one they are failed/blocked; done still needs the purpose fields', async () => {
  const f = await reviewFixture();
  const verify = reviewPaths(f.job, { phase: 'spec-review' }).verify;
  const purposes = {
    review: { attempt: { purpose: 'review' }, output: f.paths.review },
    'task-review': { attempt: { purpose: 'task-review' }, output: f.paths.review },
    fix: { attempt: { purpose: 'fix', reviewFindings: [finding('F1', 'blocker', 'open')] }, output: f.paths.response },
    verify: { attempt: { purpose: 'verify', round: null, contested: ['F1'] }, output: verify },
  };
  const blocked = (question) => f.result(null, null, { status: 'blocked', artifacts: [], question });
  for (const [purpose, { attempt, output }] of Object.entries(purposes)) {
    const asked = await f.check(blocked('Which database?'), f.as(attempt));
    assert.equal(asked.ok, true, `${purpose}: ${JSON.stringify(asked.errors)}`);
    assert.deepEqual([outcomeForResult(asked.result).outcome, outcomeForResult(asked.result).question], ['question', 'Which database?'], purpose);

    const silent = await f.check(blocked(null), f.as(attempt));
    assert.equal(silent.ok, true, `${purpose}: ${JSON.stringify(silent.errors)}`);
    assert.deepEqual([outcomeForResult(silent.result).outcome, outcomeForResult(silent.result).reason], ['failed', 'blocked'], purpose);

    const sha = await f.commit(output, `# ${purpose}\n`, purpose);
    const done = await f.check(f.result(output, sha), f.as(attempt));
    assert.equal(done.ok, false, purpose);
  }
});

async function brainstormFixture(pipeline = defaultConfig().pipeline, created = {}) {
  const f = await fixture({ commitSpec: false, pipeline, created });
  const brief = artifactPaths(f.job).brief;
  const result = (over = {}) => f.goodResult({ phaseId: 'brainstorm', artifacts: [], evidence: { commits: [] }, ...over });
  const as = (attempt) => ({ phase: f.job.pipeline.find((p) => p.phase === 'brainstorm'), expect: { phaseId: 'brainstorm' }, attempt });
  return { ...f, brief, result, as };
}

const BOTH_HEADINGS = '# Brief\n\nBuild hello.\n\n## Assumptions made for you\n\n- Q1: none.\n\n## Your answers\n\n- none\n';
const answer = (id, over = {}) => ({ id, tag: 'from-idea', answer: `Answer to ${id}`, reason: 'The idea says so.', ...over });

test('brainstorm constants are exported verbatim', () => {
  assert.equal(BRAINSTORM_BATCH, 5);
  assert.deepEqual(ANSWER_TAGS, ['from-idea', 'from-project', 'assumed']);
  assert.deepEqual(BRIEF_HEADINGS, ['Assumptions made for you', 'Your answers']);
  assert.deepEqual(headingErrors('## Assumptions made for you\n##  Your answers  \n', 'brief'), []);
  assert.deepEqual(headingErrors('# Your answers\n', 'spec'), [
    'spec is missing the heading "## Assumptions made for you"',
    'spec is missing the heading "## Your answers"',
  ]);
});

test('requiredOutputs: ask is the brainstorm phase outputs, answer has none', () => {
  const job = deriveJob(provisionedEvents({ jobId: JOB_ID, slug: 'add-hello-12345678', createdDate: '2026-11-03', pipeline: defaultConfig().pipeline }));
  const phase = job.pipeline.find((p) => p.phase === 'brainstorm');
  assert.deepEqual(requiredOutputs(job, { phase, purpose: 'ask' }), [artifactPaths(job).brief]);
  assert.deepEqual(requiredOutputs(job, { phase, purpose: 'answer' }), []);
});

test('ask with questions needs no outputs', async () => {
  const f = await brainstormFixture();
  const questions = [{ id: 'Q1', text: 'Who uses it?' }];
  const v = await f.check(f.result({ questions }), f.as({ purpose: 'ask', final: false, askedIds: [] }));
  assert.equal(v.ok, true, JSON.stringify(v.errors));
  assert.deepEqual(outcomeForResult(v.result), { outcome: 'done', questions });
});

test('ask questions are validated', async () => {
  const f = await brainstormFixture();
  const attempt = { purpose: 'ask', final: false, askedIds: ['Q1'] };
  const errorsFor = async (questions) => {
    const v = await f.check(f.result({ questions }), f.as(attempt));
    assert.equal(v.ok, false, JSON.stringify(questions));
    return v.errors.join('\n');
  };
  const six = [2, 3, 4, 5, 6, 7].map((n) => ({ id: `Q${n}`, text: `Question ${n}?` }));
  assert.match(await errorsFor(six), /at most 5/);
  assert.match(await errorsFor([{ id: 'X1', text: 'Who?' }]), /id/);
  assert.match(await errorsFor([{ id: 'Q2', text: 'Who?' }, { id: 'Q2', text: 'Why?' }]), /duplicate/);
  assert.match(await errorsFor([{ id: 'Q1', text: 'Who?' }]), /already asked/);
  assert.match(await errorsFor([{ id: 'Q2', text: '  ' }]), /text/);
  assert.match(await errorsFor('Q2'), /questions must be an array/);
});

test('a final ask may not ask questions', async () => {
  const f = await brainstormFixture();
  const v = await f.check(f.result({ questions: [{ id: 'Q1', text: 'Who?' }] }), f.as({ purpose: 'ask', final: true, askedIds: [] }));
  assert.equal(v.ok, false);
  assert.ok(v.errors.includes('a final brainstorm turn must write the brief, not ask questions'), JSON.stringify(v.errors));
});

test('ask with no questions needs the brief with both headings', async () => {
  const f = await brainstormFixture();
  const attempt = { purpose: 'ask', final: true, askedIds: ['Q1'] };
  const missingBrief = await f.check(f.result({ questions: [] }), f.as(attempt));
  assert.equal(missingBrief.ok, false);
  assert.ok(missingBrief.errors.includes(`missing output: ${f.brief}`), JSON.stringify(missingBrief.errors));

  const partial = await f.commit(f.brief, '# Brief\n\n## Assumptions made for you\n\n- Q1: none.\n', 'brief');
  const noAnswers = await f.check(f.result({ questions: [], artifacts: [f.brief], evidence: { commits: [partial] } }), f.as(attempt));
  assert.equal(noAnswers.ok, false);
  assert.deepEqual(noAnswers.errors, ['brief is missing the heading "## Your answers"']);

  const full = await f.commit(f.brief, BOTH_HEADINGS, 'brief headings');
  const ok = await f.check(f.result({ questions: [], artifacts: [f.brief], evidence: { commits: [full] } }), f.as(attempt));
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  assert.deepEqual(outcomeForResult(ok.result), { outcome: 'done', questions: [] });
});

test('a blocked ask is refused', async () => {
  const f = await brainstormFixture();
  const v = await f.check(f.result({ status: 'blocked', question: 'q' }), f.as({ purpose: 'ask', final: false, askedIds: [] }));
  assert.equal(v.ok, false);
  assert.deepEqual(v.errors, ['the brainstormer asks through questions, not a blocked result']);
});

test('answer results must cover exactly the open questions', async () => {
  const f = await brainstormFixture();
  const attempt = { purpose: 'answer', openQuestions: [{ id: 'Q1', text: 'Who?' }, { id: 'Q2', text: 'Which database?' }] };
  const bad = async (answers, pattern) => {
    const v = await f.check(f.result({ answers }), f.as(attempt));
    assert.equal(v.ok, false, JSON.stringify(answers));
    assert.match(v.errors.join('\n'), pattern);
  };
  await bad([answer('Q1')], /Q2/);
  await bad([answer('Q1'), answer('Q2'), answer('Q3')], /Q3/);
  await bad([answer('Q1'), answer('Q1'), answer('Q2')], /duplicate/);
  await bad([answer('Q1', { tag: 'from-you' }), answer('Q2')], /tag/);
  await bad([answer('Q1', { reason: undefined }), answer('Q2')], /reason/);
  await bad([answer('Q1', { answer: '' }), answer('Q2')], /answer must/);
  await bad(undefined, /answers must be an array/);

  const answers = [answer('Q1'), answer('Q2', { tag: 'assumed', reason: 'Nothing points either way; SQLite is the safe default.' })];
  const v = await f.check(f.result({ answers }), f.as(attempt));
  assert.equal(v.ok, true, JSON.stringify(v.errors));
  assert.deepEqual(outcomeForResult(v.result), { outcome: 'done', answers });
});

test('a stand-in escalation', async () => {
  const f = await brainstormFixture();
  const attempt = { purpose: 'answer', openQuestions: [{ id: 'Q1', text: 'Who?' }, { id: 'Q2', text: 'Which database?' }] };
  const escalation = (over = {}) => f.result({ status: 'blocked', question: 'Which database?', escalated: 'Q2', answers: [answer('Q1')], ...over });
  const v = await f.check(escalation(), f.as(attempt));
  assert.equal(v.ok, true, JSON.stringify(v.errors));
  assert.deepEqual(outcomeForResult(v.result), { outcome: 'question', question: 'Which database?', answers: [answer('Q1')], escalated: 'Q2' });

  for (const [over, pattern] of [
    [{ escalated: 'Q9' }, /Q9/],
    [{ question: null }, /question/],
    [{ answers: [answer('Q1'), answer('Q2')] }, /Q2/],
    [{ answers: [] }, /Q1/],
    [{ escalated: undefined }, /escalated/],
  ]) {
    const bad = await f.check(escalation(over), f.as(attempt));
    assert.equal(bad.ok, false, JSON.stringify(over));
    assert.match(bad.errors.join('\n'), pattern, JSON.stringify(over));
  }
  const doneEscalated = await f.check(f.result({ answers: [answer('Q1'), answer('Q2')], escalated: 'Q2' }), f.as(attempt));
  assert.equal(doneEscalated.ok, false);
  assert.match(doneEscalated.errors.join('\n'), /escalated/);
});

test('spec carries the brief headings when the job brainstorms', async () => {
  const specContent = '# Design\n\n## Your answers\n\n- Q1: SQLite.\n';
  const attempt = { purpose: 'author' };
  const brainstorms = await fixture({ specContent, pipeline: defaultConfig().pipeline });
  const v = await brainstorms.check(brainstorms.goodResult(), { attempt });
  assert.equal(v.ok, false);
  assert.deepEqual(v.errors, ['spec is missing the heading "## Assumptions made for you"']);

  const m2 = await fixture({ specContent, pipeline: MILESTONE_2_PIPELINE });
  const plain = await m2.check(m2.goodResult(), { attempt });
  assert.equal(plain.ok, true, JSON.stringify(plain.errors));
});

test('the headings check follows the brief input', async () => {
  const pipeline = [
    { phase: 'brainstorm', kind: 'brainstorm', role: 'brainstormer', inputs: ['idea'], outputs: ['brief'] },
    { phase: 'diagnose', kind: 'author', role: 'diagnosis-writer', inputs: ['brief'], outputs: ['diagnosis', 'notes'] },
    { phase: 'summarise', kind: 'author', role: 'summariser', inputs: ['diagnosis'], outputs: ['summary'] },
    { phase: 'accept', kind: 'human', inputs: ['summary'] },
  ];
  const workflow = { id: 'troubleshoot', name: 'Troubleshooting', source: 'built-in', file: '/w/troubleshoot.json' };
  const artifacts = { brief: 'work/brief.md', diagnosis: 'work/diagnosis.md', notes: 'work/notes.md', summary: 'work/summary.md' };
  const f = await fixture({ commitSpec: false, pipeline, created: { workflow, artifacts } });
  const attempt = { purpose: 'author' };
  const publish = async (phaseId, keys) => {
    const rels = keys.map((k) => artifacts[k]);
    const shas = [];
    for (const rel of rels) shas.push(await f.commit(rel, '# No headings here\n'));
    const value = f.goodResult({ phaseId, artifacts: rels, evidence: { commits: shas } });
    return f.check(value, { phase: f.job.pipeline.find((p) => p.phase === phaseId), expect: { phaseId }, attempt });
  };

  const diagnosed = await publish('diagnose', ['diagnosis', 'notes']);
  assert.equal(diagnosed.ok, false);
  assert.deepEqual(diagnosed.errors, [
    'diagnosis is missing the heading "## Assumptions made for you"',
    'diagnosis is missing the heading "## Your answers"',
  ]);
  const summarised = await publish('summarise', ['summary']);
  assert.equal(summarised.ok, true, JSON.stringify(summarised.errors));
});

test('only the first author phase taking the brief has its output checked', async () => {
  const pipeline = [
    { phase: 'brainstorm', kind: 'brainstorm', role: 'brainstormer', inputs: ['idea'], outputs: ['brief'] },
    { phase: 'diagnose', kind: 'author', role: 'diagnosis-writer', inputs: ['brief'], outputs: ['diagnosis'] },
    { phase: 'plan', kind: 'author', role: 'planner', inputs: ['brief', 'diagnosis'], outputs: ['plan'] },
    { phase: 'accept', kind: 'human', inputs: ['plan'] },
  ];
  const workflow = { id: 'troubleshoot', name: 'Troubleshooting', source: 'built-in', file: '/w/troubleshoot.json' };
  const artifacts = { brief: 'work/brief.md', diagnosis: 'work/diagnosis.md', plan: 'work/plan.md' };
  const f = await fixture({ commitSpec: false, pipeline, created: { workflow, artifacts } });
  const publish = async (phaseId, key) => {
    const sha = await f.commit(artifacts[key], '# No headings here\n');
    const value = f.goodResult({ phaseId, artifacts: [artifacts[key]], evidence: { commits: [sha] } });
    return f.check(value, { phase: f.job.pipeline.find((p) => p.phase === phaseId), expect: { phaseId }, attempt: { purpose: 'author' } });
  };

  const first = await publish('diagnose', 'diagnosis');
  assert.equal(first.ok, false);
  assert.deepEqual(first.errors, [
    'diagnosis is missing the heading "## Assumptions made for you"',
    'diagnosis is missing the heading "## Your answers"',
  ]);
  const second = await publish('plan', 'plan');
  assert.equal(second.ok, true, JSON.stringify(second.errors));
});

test('reviewPaths uses the ledger root for a ledger job', () => {
  const ledgerJob = deriveJob(provisionedEvents({ artifactRoot: 'ledger' }));
  const root = ledgerArtifactRoot(ledgerJob.jobId);
  assert.equal(root, `.superpowers/superagent/${ledgerJob.jobId}/artifacts`);
  const paths = reviewPaths(ledgerJob, { phase: 'spec-review', round: 2, taskId: 'T1' });
  assert.equal(paths.review, `${root}/reviews/spec-review-r2.md`);
  assert.equal(paths.report, `${root}/tasks/T1-report.md`);
  const legacy = reviewPaths(deriveJob(provisionedEvents()), { phase: 'spec-review', round: 2, taskId: 'T1' });
  assert.equal(legacy.review, 'docs/superpowers/jobs/add-hello/reviews/spec-review-r2.md');
});

const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const LEDGER = { artifactRoot: 'ledger' };

test('ledger author output passes uncommitted with no commits', async () => {
  const f = await fixture({ commitSpec: false, created: LEDGER });
  const rel = artifactPaths(f.job).spec;
  assert.ok(rel.startsWith(`${ledgerArtifactRoot(JOB_ID)}/`), rel);
  await writeAt(f.worktree, rel, '# Hello design\n');
  for (const evidence of [{ checks: [] }, undefined]) {
    const v = await f.check(f.goodResult({ evidence }), { attempt: { purpose: 'author' } });
    assert.equal(v.ok, true, JSON.stringify(v.errors));
    assert.deepEqual(v.result.outputs, { [rel]: sha256('# Hello design\n') });
    assert.deepEqual(v.result.commits, []);
  }
});

test('ledger author output still must exist and be non-empty', async () => {
  const f = await fixture({ commitSpec: false, created: LEDGER });
  const rel = artifactPaths(f.job).spec;
  const missing = await f.check(f.goodResult({ evidence: {} }), { attempt: { purpose: 'author' } });
  assert.deepEqual(missing, { ok: false, errors: [`missing output: ${rel}`] });
  await writeAt(f.worktree, rel, '');
  const empty = await f.check(f.goodResult({ evidence: {} }), { attempt: { purpose: 'author' } });
  assert.deepEqual(empty, { ok: false, errors: [`empty output: ${rel}`] });
});

test('a ledger output reached through a link out of the worktree is refused, not read', async () => {
  const f = await fixture({ commitSpec: false, created: LEDGER });
  const rel = artifactPaths(f.job).spec;
  const outside = await tempDir('sa-outside-');
  await writeAt(outside, path.posix.basename(rel), '# Secret\n');
  const linkDir = path.join(f.worktree, ...path.posix.dirname(rel).split('/'));
  await fs.mkdir(path.dirname(linkDir), { recursive: true });
  await fs.symlink(outside, linkDir, 'junction');
  const v = await f.check(f.goodResult({ evidence: {} }), { attempt: { purpose: 'author' } });
  assert.deepEqual(v, { ok: false, errors: [`output resolves outside the worktree: ${rel}`] });
});

test('a legacy job records output hashes too; a result without outputs records none', async () => {
  const f = await fixture();
  const ok = await f.check(f.goodResult());
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  assert.deepEqual(ok.result.outputs, { [artifactPaths(f.job).spec]: sha256('# Hello design\n') });
  const failed = await f.check(f.goodResult({ status: 'failed' }));
  assert.equal(failed.ok, true, JSON.stringify(failed.errors));
  assert.deepEqual(failed.result.outputs, {});
});

test('review fix with no commits passes for a ledger job', async () => {
  const f = await reviewFixture({ commitSpec: false, created: LEDGER });
  await writeAt(f.worktree, artifactPaths(f.job).spec, '# Hello design\n');
  await writeAt(f.worktree, f.paths.response, '# response\n');
  const declined = { findings: [finding('F1', 'major', 'declined: not needed')] };
  const v = await f.check(f.result(f.paths.response, null, declined), f.as({ purpose: 'fix', reviewFindings: ['F1'] }));
  assert.equal(v.ok, true, JSON.stringify(v.errors));
  assert.deepEqual(v.result.outputs, { [f.paths.response]: sha256('# response\n') });
});

test('primary-only commit no longer passes for a non-primary task', async () => {
  const f = await implementFixture({ created: LEDGER });
  const codeSha = await f.commitIn('primary', 'src/hello.js');
  const v = await f.check(f.result([f.primary(codeSha)]), f.as({ repos: ['lib'] }));
  assert.equal(v.ok, false);
  assert.deepEqual(v.errors, [
    'evidence.commits[0]: repo "primary" is not one of the task\'s repos (lib)',
    'evidence.commits must include a commit in one of the task\'s repos (lib)',
  ]);
  const libSha = await f.commitIn('lib', 'lib.js');
  const ok = await f.check(f.result([f.lib(libSha)]), f.as({ repos: ['lib'] }));
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  assert.deepEqual(ok.result.outputs, { [f.report]: sha256('# T1 report\n') });
});

async function commitSuperagentFile(worktree, rel) {
  await writeAt(worktree, rel, 'x\n');
  git(worktree, 'add', '-f', '--', rel);
  git(worktree, 'commit', '-q', '-m', 'superagent file');
  return git(worktree, 'rev-parse', 'HEAD');
}

test('rejects a commit that touches .superpowers', async () => {
  const rel = '.superpowers/superagent/x/artifacts/a.md';
  const legacy = await fixture();
  const ls = await commitSuperagentFile(legacy.worktree, rel);
  const vl = await legacy.check(legacy.goodResult({ evidence: { commits: [legacy.specSha, ls] } }));
  assert.deepEqual(vl, { ok: false, errors: [`commit includes superagent files: ${rel}`] });

  const ledger = await fixture({ commitSpec: false, created: LEDGER });
  await writeAt(ledger.worktree, artifactPaths(ledger.job).spec, '# Hello design\n');
  const ds = await commitSuperagentFile(ledger.worktree, rel);
  const vd = await ledger.check(ledger.goodResult({ evidence: { commits: [ds] } }), { attempt: { purpose: 'author' } });
  assert.deepEqual(vd, { ok: false, errors: [`commit includes superagent files: ${rel}`] });
});

test('commitPathErrors names the first superagent path of each commit and passes clean commits', async () => {
  const f = await fixture();
  const files = ['.superpowers/superagent/x/a.md', '.superpowers/superagent/x/b.md', 'src/c.js'];
  for (const rel of files) await writeAt(f.worktree, rel, `${rel}\n`);
  git(f.worktree, 'add', '-f', '--', ...files);
  git(f.worktree, 'commit', '-q', '-m', 'mixed');
  const mixed = git(f.worktree, 'rev-parse', 'HEAD');
  const commits = [{ repo: 'primary', sha: f.specSha }, { repo: 'primary', sha: mixed }];
  assert.deepEqual(await commitPathErrors(commits, { job: f.job, git: defaultGit }), ['commit includes superagent files: .superpowers/superagent/x/a.md']);
  assert.deepEqual(await commitPathErrors([commits[0]], { job: f.job, git: defaultGit }), []);
});

test('rejects a commit with a non-ASCII .superpowers path', async () => {
  const f = await fixture();
  const rel = '.superpowers/superagent/x/artifacts/\u00e9.md';
  const sha = await commitSuperagentFile(f.worktree, rel);
  assert.deepEqual(await commitPathErrors([{ repo: 'primary', sha }], { job: f.job, git: defaultGit }), [`commit includes superagent files: ${rel}`]);
});

test('a job that does not commit tests rejects a commit with a test file', async () => {
  const rel = 'Tests/Editor/FooTests.cs';
  const noTests = { artifactRoot: 'ledger', commitTests: false, testPaths: defaultConfig().testPaths };
  const f = await fixture({ commitSpec: false, created: noTests });
  await writeAt(f.worktree, rel, 'x\n');
  await writeAt(f.worktree, `${rel}.meta`, 'm\n');
  git(f.worktree, 'add', '--', rel, `${rel}.meta`);
  git(f.worktree, 'commit', '-q', '-m', 'with tests');
  const sha = git(f.worktree, 'rev-parse', 'HEAD');
  const errs = await commitPathErrors([{ repo: 'primary', sha }], { job: f.job, git: defaultGit });
  assert.deepEqual(errs, [`commit includes test files: ${rel}`]);

  const opted = await fixture({ commitSpec: false, created: { ...noTests, commitTests: true } });
  await writeAt(opted.worktree, rel, 'x\n');
  git(opted.worktree, 'add', '--', rel);
  git(opted.worktree, 'commit', '-q', '-m', 'with tests');
  const osha = git(opted.worktree, 'rev-parse', 'HEAD');
  assert.deepEqual(await commitPathErrors([{ repo: 'primary', sha: osha }], { job: opted.job, git: defaultGit }), []);
});

test('validateResult rejects a test file in a listed commit when tests are not committed', async () => {
  const rel = 'src/app.test.js';
  const f = await fixture({ commitSpec: false, created: { artifactRoot: 'ledger', commitTests: false, testPaths: ['**/*.test.*'] } });
  await writeAt(f.worktree, artifactPaths(f.job).spec, '# Hello design\n');
  await writeAt(f.worktree, rel, 'x\n');
  git(f.worktree, 'add', '--', rel);
  git(f.worktree, 'commit', '-q', '-m', 'with tests');
  const sha = git(f.worktree, 'rev-parse', 'HEAD');
  const v = await f.check(f.goodResult({ evidence: { commits: [sha] } }), { attempt: { purpose: 'author' } });
  assert.deepEqual(v, { ok: false, errors: [`commit includes test files: ${rel}`] });
});

test('a legacy job (no commitTests recorded) still commits tests', async () => {
  const f = await fixture();
  const rel = 'Tests/Editor/FooTests.cs';
  await writeAt(f.worktree, rel, 'x\n');
  git(f.worktree, 'add', '--', rel);
  git(f.worktree, 'commit', '-q', '-m', 'with tests');
  const sha = git(f.worktree, 'rev-parse', 'HEAD');
  assert.equal(f.job.commitTests, true);
  assert.deepEqual(f.job.testPaths, []);
  assert.deepEqual(await commitPathErrors([{ repo: 'primary', sha }], { job: f.job, git: defaultGit }), []);
});

const NO_TESTS = { artifactRoot: 'ledger', commitTests: false, testPaths: defaultConfig().testPaths };
const onBranch = (sha, repo = 'primary') => ` (commit ${sha.slice(0, 7)} in ${repo}, already on the branch)`;

async function ledgerAuthor(created = NO_TESTS) {
  const f = await fixture({ commitSpec: false, created });
  await writeAt(f.worktree, artifactPaths(f.job).spec, '# Hello design\n');
  const author = (commits) => f.check(f.goodResult({ evidence: { commits } }), { attempt: { purpose: 'author' } });
  return { ...f, author };
}

test('an unlisted commit on the branch that adds a test file fails a later result', async () => {
  const f = await ledgerAuthor();
  const testSha = await f.commit('Tests/Editor/FooTests.cs', 'x\n');
  const clean = await f.commit('src/foo.js', 'x\n');
  const v = await f.author([clean]);
  assert.deepEqual(v, { ok: false, errors: [`commit includes test files: Tests/Editor/FooTests.cs${onBranch(testSha)}`] });
});

test('an unlisted commit on the branch that adds superagent files fails a later result', async () => {
  const rel = '.superpowers/superagent/x/artifacts/a.md';
  const f = await fixture();
  const bad = await commitSuperagentFile(f.worktree, rel);
  const clean = await f.commit('src/foo.js', 'x\n');
  const v = await f.check(f.goodResult({ evidence: { commits: [f.specSha, clean] } }));
  assert.deepEqual(v, { ok: false, errors: [`commit includes superagent files: ${rel}${onBranch(bad)}`] });
});

test('a follow-up commit deleting the test does not clear the branch; rewriting the commit does', async () => {
  const f = await ledgerAuthor();
  const rel = 'Tests/Editor/FooTests.cs';
  await writeAt(f.worktree, 'src/foo.js', 'x\n');
  await writeAt(f.worktree, rel, 'x\n');
  git(f.worktree, 'add', '--', 'src/foo.js', rel);
  git(f.worktree, 'commit', '-q', '-m', 'fix with test');
  const mixed = git(f.worktree, 'rev-parse', 'HEAD');
  git(f.worktree, 'rm', '-q', '--cached', '--', rel);
  git(f.worktree, 'commit', '-q', '-m', 'drop test');
  const dropped = git(f.worktree, 'rev-parse', 'HEAD');
  const v = await f.author([dropped]);
  assert.equal(v.ok, false);
  assert.deepEqual(v.errors, [`commit includes test files: ${rel}`, `commit includes test files: ${rel}${onBranch(mixed)}`]);

  git(f.worktree, 'reset', '-q', '--soft', f.baseSha);
  git(f.worktree, 'commit', '-q', '-m', 'fix');
  const rewritten = git(f.worktree, 'rev-parse', 'HEAD');
  const ok = await f.author([rewritten]);
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
});

test('a merge commit is checked against its first parent', async () => {
  const f = await ledgerAuthor();
  const rel = 'Tests/Editor/FooTests.cs';
  const branch = git(f.worktree, 'rev-parse', '--abbrev-ref', 'HEAD');
  git(f.worktree, 'switch', '-q', '-c', 'side');
  await f.commit('src/side.js', 'x\n');
  git(f.worktree, 'switch', '-q', branch);
  await f.commit('src/main.js', 'x\n');
  git(f.worktree, 'merge', '-q', '--no-ff', '--no-commit', 'side');
  await writeAt(f.worktree, rel, 'x\n');
  git(f.worktree, 'add', '--', rel);
  git(f.worktree, 'commit', '-q', '-m', 'merge side');
  const merge = git(f.worktree, 'rev-parse', 'HEAD');
  const clean = await f.commit('src/after.js', 'x\n');
  assert.deepEqual(await f.author([clean]), { ok: false, errors: [`commit includes test files: ${rel}${onBranch(merge)}`] });
  assert.deepEqual(await f.author([merge]), { ok: false, errors: [`commit includes test files: ${rel}`] });
});

test('a legacy job (commitTests absent) passes with tests committed on the branch', async () => {
  const f = await fixture();
  await f.commit('Tests/Editor/FooTests.cs', 'x\n');
  const clean = await f.commit('src/foo.js', 'x\n');
  const v = await f.check(f.goodResult({ evidence: { commits: [f.specSha, clean] } }));
  assert.equal(v.ok, true, JSON.stringify(v.errors));
});

test('a listed offending commit is reported once, before unlisted ones', async () => {
  const f = await ledgerAuthor();
  const first = await f.commit('Tests/Editor/ATests.cs', 'x\n');
  const listed = await f.commit('Tests/Editor/BTests.cs', 'x\n');
  const v = await f.author([listed]);
  assert.deepEqual(v, { ok: false, errors: ['commit includes test files: Tests/Editor/BTests.cs', `commit includes test files: Tests/Editor/ATests.cs${onBranch(first)}`] });
});

// Give feedback: round-aware paths, task parsing, triage schema and the baseline.
async function roundFixture({ tasks = [task('A1')], baseline = {} } = {}) {
  const f = await fixture({ pipeline: MILESTONE_2_PIPELINE, commitSpec: false, created: LEDGER });
  f.job.feedbackRound = 1;
  f.job.feedbackRounds = [{ round: 1, baseline, route: 'subplan' }];
  f.job.tasks = tasks;
  const out = roundOutputPaths(f.job, 1, ['plan', 'tasks']);
  return { ...f, out };
}

test('round review paths', async () => {
  const { job } = await roundFixture();
  const root = ledgerArtifactRoot(JOB_ID);
  const round = reviewPaths(job, { phase: 'plan-review', round: 1, feedbackRound: 2 });
  assert.equal(round.review, `${root}/feedback/round-2/reviews/plan-review-r1.md`);
  assert.equal(round.response, `${root}/feedback/round-2/reviews/plan-review-r1-response.md`);
  assert.equal(round.verify, `${root}/feedback/round-2/reviews/plan-review-verify-r1.md`);
  assert.equal(round.report, null);
  assert.deepEqual(reviewPaths(job, { phase: 'plan-review', round: 1, feedbackRound: 0 }), reviewPaths(job, { phase: 'plan-review', round: 1 }));
  assert.equal(reviewPaths(job, { phase: 'plan-review', round: 1 }).review, `${root}/reviews/plan-review-r1.md`);
  assert.equal(reviewPaths(job, { taskId: 'T1', round: 1, feedbackRound: 2 }).taskReview, `${root}/tasks/T1-review-r1.md`);
});

test('feedback-plan outputs', async () => {
  const { job, out } = await roundFixture();
  const root = ledgerArtifactRoot(JOB_ID);
  const planOutputs = requiredOutputs(job, { phase: phaseOf(job, 'plan'), purpose: 'feedback-plan', feedbackRound: 1 });
  assert.deepEqual(planOutputs, [`${root}/feedback/round-1/outputs/plan.md`, `${root}/feedback/round-1/outputs/tasks.json`]);
  assert.deepEqual(Object.values(out), planOutputs);
  assert.deepEqual(requiredOutputs(job, { phase: phaseOf(job, 'accept'), purpose: 'triage', feedbackRound: 1 }), [`${root}/feedback/round-1/triage.md`]);
});

test('round test outputs are numbered by report ordinal', async () => {
  const f = await roundFixture();
  const root = ledgerArtifactRoot(JOB_ID);
  const testPhase = phaseOf(f.job, 'test');
  assert.deepEqual(requiredOutputs(f.job, { phase: testPhase, purpose: 'test', feedbackRound: 1, reportOrdinal: 2 }), [`${root}/feedback/round-1/tests/testReport-2.md`]);
  assert.deepEqual(requiredOutputs(f.job, { phase: testPhase, purpose: 'test' }), [artifactPaths(f.job).testReport]);
  await writeAt(f.worktree, `${root}/feedback/round-1/tests/testReport-1.md`, '# report 1\n');
  const attempt = { purpose: 'test', round: 1, final: false, task: null, feedbackRound: 1, reportOrdinal: 2 };
  const value = f.goodResult({ phaseId: 'test', artifacts: [], evidence: {} });
  const missing = await f.check(value, { phase: testPhase, expect: { phaseId: 'test' }, attempt });
  assert.equal(missing.ok, false);
  assert.match(missing.errors.join('\n'), /missing output: .*tests\/testReport-2\.md/);
  await writeAt(f.worktree, `${root}/feedback/round-1/tests/testReport-2.md`, '# report 2\n');
  const ok = await f.check(value, { phase: testPhase, expect: { phaseId: 'test' }, attempt });
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
});

test('round review fix revises the round plan', async () => {
  const { job, out } = await roundFixture();
  const review = phaseOf(job, 'plan-review');
  assert.deepEqual(reviseOutputs(job, review, { feedbackRound: 1 }), [out.plan, out.tasks]);
  assert.deepEqual(reviseOutputs(job, review), [artifactPaths(job).plan, artifactPaths(job).tasks]);
});

test('round tasks may depend on earlier tasks', async () => {
  const { job } = await roundFixture();
  const ok = parseTasks(JSON.stringify([task('B1', { dependsOn: ['A1'] })]), job, { existing: [{ id: 'A1' }] });
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  assert.equal(parseTasks(JSON.stringify([task('B1', { dependsOn: ['A1'] })]), job).ok, false);
});

test('round task ids may not collide', async () => {
  const { job } = await roundFixture();
  const bad = parseTasks(JSON.stringify([task('a1')]), job, { existing: [{ id: 'A1' }] });
  assert.equal(bad.ok, false);
  assert.match(bad.errors.join('\n'), /collides with an existing task/);
});

test('round tasks file is checked at fix time', async () => {
  const run = async (tasks) => {
    const f = await roundFixture({ tasks: [task('X')] });
    const paths = reviewPaths(f.job, { phase: 'plan-review', round: 1, feedbackRound: 1 });
    await writeAt(f.worktree, f.out.plan, '# round plan\n');
    await writeAt(f.worktree, f.out.tasks, JSON.stringify(tasks));
    await writeAt(f.worktree, paths.response, '# response\n');
    const value = f.goodResult({ phaseId: 'plan-review', artifacts: [], evidence: {}, findings: [finding('F1', 'major', 'declined: fine as is')] });
    const attempt = { purpose: 'fix', round: 1, final: false, task: null, feedbackRound: 1, reviewFindings: ['F1'] };
    return f.check(value, { phase: phaseOf(f.job, 'plan-review'), expect: { phaseId: 'plan-review' }, attempt });
  };
  const cyclic = await run([task('A', { dependsOn: ['B'] }), task('B', { dependsOn: ['A'] })]);
  assert.equal(cyclic.ok, false);
  assert.match(cyclic.errors.join('\n'), /dependsOn: dependency cycle among "A", "B"/);
  const collides = await run([task('x')]);
  assert.match(collides.errors.join('\n'), /collides with an existing task/);
  const ok = await run([task('N1', { dependsOn: ['X'] })]);
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
});

test('round feedback-plan results check the round tasks file', async () => {
  const f = await roundFixture({ tasks: [task('X')] });
  await writeAt(f.worktree, f.out.plan, '# round plan\n');
  await writeAt(f.worktree, f.out.tasks, JSON.stringify([task('x')]));
  const value = f.goodResult({ phaseId: 'plan', artifacts: [], evidence: {} });
  const attempt = { purpose: 'feedback-plan', round: 1, final: false, task: null, feedbackRound: 1 };
  const v = await f.check(value, { phase: phaseOf(f.job, 'plan'), expect: { phaseId: 'plan' }, attempt });
  assert.equal(v.ok, false);
  assert.match(v.errors.join('\n'), /feedback\/round-1\/outputs\/tasks\.json: .*collides with an existing task/);
});

test('triage result schema', async () => {
  const f = await roundFixture();
  const root = ledgerArtifactRoot(JOB_ID);
  await writeAt(f.worktree, `${root}/feedback/round-1/triage.md`, '# stale triage from a rejected result\n');
  const phase = phaseOf(f.job, 'accept');
  const run = (over) => f.check(f.goodResult({
    phaseId: 'accept', artifacts: [], evidence: {}, route: 'subplan', brief: 'Do the thing.', requirementChanges: [], ...over,
  }), { phase, expect: { phaseId: 'accept' }, attempt: { purpose: 'triage', round: 1, final: false, task: null, feedbackRound: 1 } });
  const errorsOf = async (over) => {
    const v = await run(over);
    assert.equal(v.ok, false, JSON.stringify(over));
    return v.errors.join('\n');
  };
  assert.match(await errorsOf({ brief: undefined }), /brief must be a non-empty string/);
  assert.match(await errorsOf({ brief: '  ' }), /brief must be a non-empty string/);
  assert.match(await errorsOf({ route: 'later' }), /route must be one of fix\|subplan\|separate/);
  assert.match(await errorsOf({ route: 'fix' }), /task must be an object/);
  assert.match(await errorsOf({ route: 'fix', task: { repos: ['primary'], acceptance: 'x', verify: '' } }), /task\.title must be a non-empty string/);
  assert.match(await errorsOf({ route: 'separate', idea: 'x'.repeat(4001) }), /idea must be 1-4000 characters/);
  assert.match(await errorsOf({ route: 'separate' }), /idea must be 1-4000 characters/);
  assert.match(await errorsOf({ requirementChanges: 'x' }), /requirementChanges must be an array of strings/);
  assert.match(await errorsOf({ requirementChanges: [1] }), /requirementChanges must be an array of strings/);
  assert.match(await errorsOf({ route: 'separate', idea: 'A new job.', requirementChanges: ['GET /bye says goodbye'] }), /requirementChanges must be empty for route separate/);
  assert.match(await errorsOf({ summary: 'x'.repeat(4001) }), /summary must be at most 4000 characters/);
  const good = await run({});
  assert.equal(good.ok, true, JSON.stringify(good.errors));
  const fix = await run({ route: 'fix', task: { title: 'Fix it', repos: ['primary'], acceptance: 'It works.', verify: '' } });
  assert.equal(fix.ok, true, JSON.stringify(fix.errors));
  const separate = await run({ route: 'separate', idea: 'x'.repeat(4000) });
  assert.equal(separate.ok, true, JSON.stringify(separate.errors));
  const long = await run({ summary: 'x'.repeat(4000) });
  assert.equal(long.ok, true, JSON.stringify(long.errors));
});

test('a blocked triage needs no decision fields', async () => {
  const f = await roundFixture();
  const v = await f.check(f.goodResult({ phaseId: 'accept', status: 'blocked', question: 'Which screen?', artifacts: [], evidence: {} }), {
    phase: phaseOf(f.job, 'accept'), expect: { phaseId: 'accept' }, attempt: { purpose: 'triage', round: 1, final: false, task: null, feedbackRound: 1 },
  });
  assert.equal(v.ok, true, JSON.stringify(v.errors));
});

test('baseline refuses a changed original', async () => {
  const f = await roundFixture();
  const root = ledgerArtifactRoot(JOB_ID);
  const planRel = artifactPaths(f.job).plan;
  const key = planRel.slice(root.length + 1);
  const gone = 'reviews/spec-review-r1.md';
  await writeAt(f.worktree, planRel, '# plan\n');
  await writeAt(f.worktree, `${root}/${gone}`, '# review\n');
  f.job.feedbackRounds[0].baseline = { [key]: sha256('# plan\n'), [gone]: sha256('# review\n') };
  assert.deepEqual(await baselineErrors(f.job, 1), []);
  await writeAt(f.worktree, planRel, '# plan edited\n');
  await fs.rm(path.join(f.worktree, ...`${root}/${gone}`.split('/')));
  assert.deepEqual(await baselineErrors(f.job, 1), [
    `changed since feedback was given: ${planRel} (the user's Retry restores the original)`,
    `missing since feedback was given: ${root}/${gone} (the user's Retry restores the original)`,
  ]);

  const testPhase = phaseOf(f.job, 'test');
  const attempt = { purpose: 'test', round: 1, final: false, task: null, feedbackRound: 1, reportOrdinal: 1 };
  await writeAt(f.worktree, `${root}/feedback/round-1/tests/testReport-1.md`, '# report\n');
  for (const status of ['done', 'failed']) {
    const value = f.goodResult({ phaseId: 'test', status, artifacts: [], evidence: {}, findings: [{ id: 'F1', severity: 'major', text: 'Broken.' }] });
    const v = await f.check(value, { phase: testPhase, expect: { phaseId: 'test' }, attempt });
    assert.equal(v.ok, false, status);
    assert.ok(v.errors.includes(`changed since feedback was given: ${planRel} (the user's Retry restores the original)`), status);
  }
  await writeAt(f.worktree, planRel, '# plan\n');
  await writeAt(f.worktree, `${root}/${gone}`, '# review\n');
  const ok = await f.check(f.goodResult({ phaseId: 'test', artifacts: [], evidence: {} }), { phase: testPhase, expect: { phaseId: 'test' }, attempt });
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
});

test('results and feedback load in either import order', () => {
  for (const [first, second] of [['results', 'feedback'], ['feedback', 'results']]) {
    const script = `await import('./src/superagent/${first}.js'); await import('./src/superagent/${second}.js'); console.log('ok');`;
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: path.resolve(import.meta.dirname, '..'), encoding: 'utf8' });
    assert.equal(out.trim(), 'ok', `${first} first`);
  }
});

test('parseTasks reserves checkpoint task ids', () => {
  for (const id of ['C-12', 'c-7', 'C-12-2', 'c-3-10']) {
    const parsed = parseTasks(JSON.stringify([task(id)]), libJob());
    assert.equal(parsed.ok, false, id);
    assert.match(parsed.errors.join('\n'), /tasks\[0\]\.id: .*reserved for checkpoint feedback tasks \(C-<n>\)/, id);
  }
  for (const id of ['C-', 'C-x', 'C1', 'C-1-', 'CC-1']) assert.equal(parseTasks(JSON.stringify([task(id)]), libJob()).ok, true, id);
});

const LIVE_PIPELINE = defaultConfig().pipeline.map((p) => (p.kind === 'brainstorm' ? { ...p, live: 'creative' } : p));
const SEMI = { mode: 'semi-automatic' };

test('a live attempt may not publish a question', async () => {
  const f = await fixture();
  const blocked = (question) => f.goodResult({ status: 'blocked', question, artifacts: [], evidence: {} });
  const asked = await f.check(blocked('Which database?'), { attempt: { purpose: 'author', liveChat: true } });
  assert.equal(asked.ok, false);
  assert.deepEqual(asked.errors, ['ask the user in the chat instead of publishing a question']);
  const gaveUp = await f.check(blocked(null), { attempt: { purpose: 'author', liveChat: true } });
  assert.equal(gaveUp.ok, true, JSON.stringify(gaveUp.errors));
  assert.deepEqual([outcomeForResult(gaveUp.result).outcome, outcomeForResult(gaveUp.result).reason], ['failed', 'blocked']);
  const unattended = await f.check(blocked('Which database?'), { attempt: { purpose: 'author', liveChat: false } });
  assert.equal(unattended.ok, true, JSON.stringify(unattended.errors));
  assert.equal(outcomeForResult(unattended.result).outcome, 'question');
});

test('a live brainstorm may block without a question but not ask questions', async () => {
  const f = await brainstormFixture(LIVE_PIPELINE, SEMI);
  const live = { purpose: 'ask', final: true, askedIds: [], liveChat: true };
  const gaveUp = await f.check(f.result({ status: 'blocked' }), f.as(live));
  assert.equal(gaveUp.ok, true, JSON.stringify(gaveUp.errors));
  assert.equal(outcomeForResult(gaveUp.result).reason, 'blocked');
  const asked = await f.check(f.result({ status: 'blocked', question: 'Which database?' }), f.as(live));
  assert.deepEqual(asked.errors, ['ask the user in the chat instead of publishing a question']);
  const batch = await f.check(f.result({ questions: [{ id: 'Q1', text: 'Who uses it?' }] }), f.as(live));
  assert.equal(batch.ok, false);
  assert.deepEqual(batch.errors, ['a live brainstorm writes the brief with the user, not questions']);
  const unattended = await f.check(f.result({ status: 'blocked' }), f.as({ ...live, liveChat: false }));
  assert.deepEqual(unattended.errors, ['the brainstormer asks through questions, not a blocked result']);
});

test('a live brief needs no headings, nor the spec after a live brainstorm', async () => {
  const f = await brainstormFixture(LIVE_PIPELINE, SEMI);
  const sha = await f.commit(f.brief, '# Brief\n\nBuild hello, as agreed with the user.\n', 'brief');
  const brief = f.result({ questions: [], artifacts: [f.brief], evidence: { commits: [sha] } });
  const live = await f.check(brief, f.as({ purpose: 'ask', final: true, askedIds: [], liveChat: true }));
  assert.equal(live.ok, true, JSON.stringify(live.errors));
  const unattended = await f.check(brief, f.as({ purpose: 'ask', final: true, askedIds: [] }));
  assert.deepEqual(unattended.errors, ['brief is missing the heading "## Assumptions made for you"', 'brief is missing the heading "## Your answers"']);

  const specContent = '# Design\n';
  const afterLive = await fixture({ specContent, pipeline: LIVE_PIPELINE, created: SEMI });
  const spec = await afterLive.check(afterLive.goodResult(), { attempt: { purpose: 'author' } });
  assert.equal(spec.ok, true, JSON.stringify(spec.errors));
  const automatic = await fixture({ specContent, pipeline: LIVE_PIPELINE });
  const headed = await automatic.check(automatic.goodResult(), { attempt: { purpose: 'author' } });
  assert.equal(headed.ok, false);
  assert.deepEqual(headed.errors, ['spec is missing the heading "## Assumptions made for you"', 'spec is missing the heading "## Your answers"']);
});

test('an unchanged checkpoint revise needs unchanged', async () => {
  const specContent = '# Hello design\n';
  const f = await fixture({ specContent });
  const revise = (spec = sha256(specContent)) => ({ attempt: { purpose: 'author', checkpointRound: 1, checkpointBaseline: { spec } } });
  const same = await f.check(f.goodResult(), revise());
  assert.equal(same.ok, false);
  assert.deepEqual(same.errors, ['you were given checkpoint feedback but no output changed: change it, or set unchanged to say why not']);

  const reason = 'Section 2 already covers the feedback.';
  const kept = await f.check(f.goodResult({ unchanged: reason }), revise());
  assert.equal(kept.ok, true, JSON.stringify(kept.errors));
  assert.deepEqual(outcomeForResult(kept.result), { outcome: 'done', unchanged: reason });

  const changed = await f.check(f.goodResult(), revise(sha256('# Older design\n')));
  assert.equal(changed.ok, true, JSON.stringify(changed.errors));
  assert.equal('unchanged' in outcomeForResult(changed.result), false);
  const noBaseline = await f.check(f.goodResult(), { attempt: { purpose: 'author', checkpointRound: 1, checkpointBaseline: null } });
  assert.equal(noBaseline.ok, true, JSON.stringify(noBaseline.errors));

  for (const bad of ['', '   ', 'x'.repeat(1001), 7]) {
    const v = await f.check(f.goodResult({ unchanged: bad }), { attempt: { purpose: 'author' } });
    assert.equal(v.ok, false, JSON.stringify(bad));
    assert.deepEqual(v.errors, ['unchanged must be 1-1000 characters'], JSON.stringify(bad));
  }
  assert.equal((await f.check(f.goodResult({ unchanged: 'x'.repeat(1000) }), revise())).ok, true);
});

test('reviewPaths adds the checkpoint round', () => {
  const job = m2Job();
  const c1 = reviewPaths(job, { phase: 'spec-review', round: 1, taskId: 'T1', checkpointRound: 1 });
  const c0 = reviewPaths(job, { phase: 'spec-review', round: 1, taskId: 'T1' });
  assert.equal(c1.review, `${JOBS}/reviews/spec-review-c1-r1.md`);
  assert.equal(c1.response, `${JOBS}/reviews/spec-review-c1-r1-response.md`);
  assert.equal(c1.verify, `${JOBS}/reviews/spec-review-c1-verify-r1.md`);
  assert.equal(reviewPaths(job, { phase: 'spec-review', checkpointRound: 1 }).verify, `${JOBS}/reviews/spec-review-c1-verify.md`);
  assert.equal(reviewPaths(job, { phase: 'spec-review', round: 2, checkpointRound: 3 }).review, `${JOBS}/reviews/spec-review-c3-r2.md`);
  for (const key of ['report', 'taskReview', 'taskVerify']) assert.equal(c1[key], c0[key], key);
  assert.deepEqual(reviewPaths(job, { phase: 'spec-review', round: 1, taskId: 'T1', checkpointRound: 0 }), c0);
});

test('required outputs of a checkpoint-round review name that round\'s file', async () => {
  const job = m2Job();
  const review = phaseOf(job, 'spec-review');
  assert.deepEqual(requiredOutputs(job, { phase: review, purpose: 'review', round: 1, checkpointRound: 1 }), [`${JOBS}/reviews/spec-review-c1-r1.md`]);
  assert.deepEqual(requiredOutputs(job, { phase: review, purpose: 'fix', round: 1, checkpointRound: 1 }), [`${JOBS}/reviews/spec-review-c1-r1-response.md`]);
  assert.deepEqual(requiredOutputs(job, { phase: review, purpose: 'verify', checkpointRound: 1 }), [`${JOBS}/reviews/spec-review-c1-verify.md`]);
  assert.deepEqual(requiredOutputs(job, { phase: phaseOf(job, 'implement'), purpose: 'task-review', round: 1, task: 'T1', checkpointRound: 1 }), [`${JOBS}/tasks/T1-review-r1.md`]);

  const f = await reviewFixture();
  const c1 = reviewPaths(f.job, { phase: 'spec-review', round: 1, checkpointRound: 1 }).review;
  const old = await f.commit(f.paths.review);
  const attempt = f.as({ purpose: 'review', checkpointRound: 1 });
  const stale = await f.check(f.result(f.paths.review, old, { verdict: 'approve', findings: [] }), attempt);
  assert.equal(stale.ok, false);
  assert.ok(stale.errors.includes(`missing output: ${c1}`), JSON.stringify(stale.errors));
  const sha = await f.commit(c1);
  const fresh = await f.check(f.result(c1, sha, { verdict: 'approve', findings: [] }), attempt);
  assert.equal(fresh.ok, true, JSON.stringify(fresh.errors));
});
