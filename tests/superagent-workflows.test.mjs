import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { MILESTONE_2_PIPELINE, defaultConfig } from '../src/superagent/config.js';
import {
  CONFIG_PIPELINE_ID,
  LEDGER_LEGACY_ARTIFACTS,
  LEGACY_ARTIFACTS,
  WORKFLOW_FORMAT,
  loadWorkflows,
  resolvePromptPath,
  resolveWorkflowModels,
  substituteArtifacts,
  validateWorkflow,
  workflowsDir,
} from '../src/superagent/workflows.js';
import { tempDir } from './superagent-helpers.mjs';

const writeJson = async (file, value) => {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, typeof value === 'string' ? value : JSON.stringify(value));
};
const projectWorkflows = (dir) => path.join(dir, '.superpowers', 'superagent', 'workflows');

// author -> review -> per-task -> test -> human; every role has a built-in template.
function baseDoc() {
  return {
    format: 1,
    id: 'custom',
    name: 'Custom',
    description: 'a test workflow',
    artifacts: {
      spec: 'docs/custom/{date}-{slug}.md',
      tasks: 'docs/custom/{slug}/tasks.json',
      testReport: 'docs/custom/{slug}/report.md',
    },
    phases: [
      { phase: 'spec', kind: 'author', role: 'spec-writer', inputs: ['idea'], outputs: ['spec', 'tasks'] },
      { phase: 'spec-review', kind: 'review', role: 'spec-reviewer', author: 'spec-writer', target: 'spec', maxRounds: 2 },
      { phase: 'implement', kind: 'per-task', role: 'implementer', taskReview: 'task-reviewer', inputs: ['tasks'] },
      { phase: 'test', kind: 'author', role: 'tester', inputs: ['spec', 'tasks'], outputs: ['testReport'], test: true },
      { phase: 'accept', kind: 'human', inputs: ['testReport'] },
    ],
  };
}

const ALL_PROMPTS = Object.fromEntries(['brainstormer', 'spec-writer', 'spec-reviewer', 'planner', 'plan-reviewer', 'implementer', 'task-reviewer', 'tester']
  .map((role) => [role, `/prompts/${role}.md`]));

function check(doc, { models = defaultConfig().models, promptFor = ALL_PROMPTS, platform = 'linux' } = {}) {
  return validateWorkflow(doc, { models, promptFor, platform }).errors;
}

test('the shipped feature file produces today\'s default pipeline', async () => {
  const empty = await tempDir('sa-wf-empty-');
  const { workflows, default: def, defaultNote } = await loadWorkflows({ builtinDir: workflowsDir(), globalDir: empty, projectDir: null, fileConfig: {} });
  const feature = workflows.find((w) => w.id === 'feature');
  assert.deepEqual(feature.errors, []);
  assert.equal(feature.valid, true);
  assert.equal(feature.source, 'built-in');
  assert.equal(feature.name, 'Feature');
  assert.equal(feature.file, path.join(workflowsDir(), 'feature.json'));
  assert.equal(feature.doc.format, WORKFLOW_FORMAT);
  assert.deepEqual(feature.doc.phases.map(({ live, ...p }) => p), defaultConfig().pipeline);
  assert.deepEqual(feature.doc.artifacts, LEDGER_LEGACY_ARTIFACTS);
  assert.equal(def, 'feature');
  assert.equal(defaultNote, null);
  assert.ok(!workflows.some((w) => w.id === CONFIG_PIPELINE_ID));
});

test('the default pipeline and milestone-2 mark their test phase', () => {
  assert.equal(defaultConfig().pipeline.find((p) => p.phase === 'test').test, true);
  assert.equal(defaultConfig().pipeline.filter((p) => p.test).length, 1);
  assert.deepEqual(MILESTONE_2_PIPELINE.filter((p) => p.test).map((p) => p.phase), ['test']);
});

test('LEGACY_ARTIFACTS substituted is today\'s fixed artifact table', () => {
  assert.deepEqual(substituteArtifacts(LEGACY_ARTIFACTS, { slug: 'add-hello-12345678', date: '2026-11-03' }), {
    brief: 'docs/superpowers/jobs/add-hello-12345678/brief.md',
    spec: 'docs/superpowers/specs/2026-11-03-add-hello-12345678-design.md',
    plan: 'docs/superpowers/plans/2026-11-03-add-hello-12345678.md',
    tasks: 'docs/superpowers/jobs/add-hello-12345678/tasks.json',
    testReport: 'docs/superpowers/jobs/add-hello-12345678/test-report.md',
  });
});

test('substituteArtifacts replaces every {slug} and {date}', () => {
  assert.deepEqual(substituteArtifacts({ a: 'x/{slug}/{date}-{slug}.md' }, { slug: 's', date: 'd' }), { a: 'x/s/d-s.md' });
});

test('the base test workflow is valid', () => {
  assert.deepEqual(check(baseDoc()), []);
});

test('validation refuses', async (t) => {
  const cases = [
    ['an unknown format', (d) => { d.format = 2; }, /format/],
    ['a bad id', (d) => { d.id = '-bad id'; }, /id "-bad id" must be/],
    ['the reserved id', (d) => { d.id = 'config-pipeline'; }, /reserved/],
    ['a duplicate phase id', (d) => { d.phases[3].phase = 'spec'; }, /duplicate phase id "spec"/],
    ['an input not produced earlier', (d) => { d.phases[0].inputs = ['testReport']; }, /input "testReport" is not produced by an earlier phase/],
    ['an output not in artifacts', (d) => { d.phases[0].outputs.push('extra'); }, /output "extra" has no path in artifacts/],
    ['a review target with two earlier author producers', (d) => {
      d.phases.splice(1, 0, { phase: 'spec2', kind: 'author', role: 'planner', inputs: ['spec'], outputs: ['spec'] });
    }, /target "spec" needs exactly one earlier author phase that outputs it/],
    ['a review author that is not the producer\'s role', (d) => { d.phases[1].author = 'planner'; }, /author "planner" must be "spec-writer", the role of the phase that produces "spec"/],
    ['a brainstorm that is not first', (d) => {
      d.artifacts.brief = 'docs/custom/brief.md';
      d.phases.splice(1, 0, { phase: 'brainstorm', kind: 'brainstorm', role: 'brainstormer', inputs: ['idea'], outputs: ['brief'] });
    }, /brainstorm phase must be the first phase/],
    ['a brainstorm with outputs other than brief', (d) => {
      d.artifacts.brief = 'docs/custom/brief.md';
      d.artifacts.notes = 'docs/custom/notes.md';
      d.phases.unshift({ phase: 'brainstorm', kind: 'brainstorm', role: 'brainstormer', inputs: ['idea'], outputs: ['brief', 'notes'] });
    }, /brainstorm phase must output exactly \["brief"\]/],
    ['test: true on a non-author phase', (d) => { d.phases[1].test = true; }, /test: true is only allowed on author phases/],
    ['two test phases', (d) => { d.phases[0].test = true; }, /at most one phase can have test: true/],
    ['a test phase not directly after the per-task phase', (d) => {
      d.phases.splice(3, 0, { phase: 'between', kind: 'author', role: 'planner', inputs: ['spec'], outputs: ['extra'] });
      d.artifacts.extra = 'docs/custom/extra.md';
    }, /test: true phase must come directly after the per-task phase/],
    ['two per-task phases', (d) => {
      d.phases.splice(3, 0, { phase: 'implement2', kind: 'per-task', role: 'implementer', inputs: ['tasks'] });
    }, /at most one per-task phase/],
    ['a last phase that is not human', (d) => { d.phases.pop(); }, /exactly one human phase, and it must be last/],
    ['a role with no model', (d) => { d.phases[0].role = 'ghostwriter'; }, /"ghostwriter" has no entry in models/],
    ['a role with no prompt', (d) => { d.phases[2].taskReview = 'nitpicker'; d.roles = { nitpicker: { model: 'claude-sonnet-5-5', maxTurns: 10 } }; }, /role "nitpicker" has no prompt/],
    ['the engine role verifier in roles', (d) => { d.roles = { verifier: { model: 'claude-haiku-5-5', maxTurns: 1 } }; }, /roles\.verifier: "verifier" is an engine role; set its model in config\.json/],
    ['the engine role stand-in in roles', (d) => { d.roles = { 'stand-in': { maxTurns: 2 } }; }, /"stand-in" is an engine role/],
    ['the engine role router in roles', (d) => { d.roles = { router: { maxTurns: 1 } }; }, /"router" is an engine role/],
    ['the engine role triage in roles', (d) => { d.roles = { triage: { model: 'claude-opus-5-5', maxTurns: 20 } }; }, /roles\.triage: "triage" is an engine role/],
    ['the artifact key review (a reserved attempt-key kind)', (d) => { d.artifacts.review = 'docs/custom/review.md'; }, /artifact key "review" is reserved/],
    ['the artifact key idea', (d) => { d.artifacts.idea = 'docs/custom/idea.md'; }, /artifact key "idea" is reserved/],
    ['an artifact key with a colon', (d) => { d.artifacts['a:b'] = 'docs/custom/ab.md'; }, /artifact key "a:b" must be/],
    ['an absolute artifact path', (d) => { d.artifacts.spec = '/etc/spec.md'; }, /must be relative to the repo/],
    ['a drive-letter artifact path', (d) => { d.artifacts.spec = 'C:\\spec.md'; }, /must be relative to the repo/],
    ['an artifact path containing ..', (d) => { d.artifacts.spec = 'docs/../../spec.md'; }, /must not contain "\.\."/],
    ['an artifact path inside .git/', (d) => { d.artifacts.spec = '.git/spec.md'; }, /reserved \.git\//],
    ['an artifact path inside .superpowers/superagent/', (d) => { d.artifacts.spec = '.superpowers/superagent/spec.md'; }, /reserved \.superpowers\//],
    ['an artifact path inside .superpowers/', (d) => { d.artifacts.spec = '.superpowers/{slug}/spec.md'; }, /reserved \.superpowers\//],
    ['an artifact path inside the job\'s reviews/', (d) => { d.artifacts.spec = 'reviews/{date}-spec.md'; }, /reserved reviews\//],
    ['an artifact path inside the job\'s tasks/', (d) => { d.artifacts.spec = 'tasks/spec.md'; }, /reserved tasks\//],
    ['an artifact path equal to the job\'s reviews', (d) => { d.artifacts.spec = 'reviews'; }, /reserved reviews\//],
    ['an artifact path inside the job\'s feedback/', (d) => { d.artifacts.x = 'feedback/x.md'; }, /reserved feedback\//],
    ['an unknown placeholder', (d) => { d.artifacts.spec = 'docs/{user}/spec.md'; }, /only \{slug\} and \{date\}/],
    ['tasks mapped to a non-.json path', (d) => { d.artifacts.tasks = 'docs/custom/tasks.md'; }, /"tasks" must be a \.json path/],
    ['an absolute role prompt', (d) => { d.roles = { tester: { prompt: '/etc/passwd' } }; }, /roles\.tester\.prompt: prompt must be relative to the workflow file/],
    ['a drive-letter role prompt', (d) => { d.roles = { tester: { prompt: 'C:\\secrets.md' } }; }, /prompt must be relative to the workflow file/],
    ['a role prompt containing ..', (d) => { d.roles = { tester: { prompt: '../../.ssh/id_rsa' } }; }, /roles\.tester\.prompt: prompt must not contain "\.\."/],
  ];
  for (const [name, mutate, message] of cases) {
    await t.test(name, () => {
      const doc = baseDoc();
      mutate(doc);
      const errors = check(doc);
      assert.ok(errors.some((e) => message.test(e.message) || message.test(`${e.path}: ${e.message}`)), `${name}: ${JSON.stringify(errors)}`);
    });
  }
  await t.test('two artifact paths equal after substitution and win32 normalisation', () => {
    const doc = baseDoc();
    doc.artifacts.spec = 'Docs\\A.md';
    doc.artifacts.testReport = 'docs/a.md';
    assert.ok(check(doc, { platform: 'win32' }).some((e) => /artifacts\.testReport: path collides with artifacts\.spec/.test(`${e.path}: ${e.message}`)));
    assert.ok(!check(doc, { platform: 'linux' }).some((e) => /collides/.test(e.message)));
  });
  await t.test('a reserved namespace in a different case on win32', () => {
    const doc = baseDoc();
    doc.artifacts.spec = '.GIT\\spec.md';
    assert.ok(check(doc, { platform: 'win32' }).some((e) => /reserved \.git\//.test(e.message)));
  });
  await t.test('darwin folds case like win32 for reserved paths and collisions', () => {
    const doc = baseDoc();
    doc.artifacts.spec = 'Reviews/spec.md';
    assert.ok(check(doc, { platform: 'darwin' }).some((e) => /reserved reviews\//.test(e.message)));
    const twins = baseDoc();
    twins.artifacts.spec = 'docs/A.md';
    twins.artifacts.testReport = 'docs/a.md';
    assert.ok(check(twins, { platform: 'darwin' }).some((e) => /collides/.test(e.message)));
  });
  await t.test('paths beside the reserved namespaces, and the old repo job folders, are accepted', () => {
    const doc = baseDoc();
    doc.artifacts.spec = 'reviews.md';
    doc.artifacts.tasks = 'tasks-{slug}.json';
    doc.artifacts.testReport = 'docs/superpowers/jobs/{slug}/reviews/report.md';
    assert.deepEqual(check(doc), []);
  });
  await t.test('error paths name the workflow fields, not config.json ones', () => {
    const doc = baseDoc();
    doc.phases[0].inputs = ['nope'];
    assert.ok(check(doc).some((e) => e.path === 'phases[0].inputs'));
  });
});

test('validation accepts a test phase without a per-task phase', () => {
  const doc = {
    format: 1,
    id: 'two-step',
    name: 'Two step',
    artifacts: { spec: 'docs/spec.md', testReport: 'docs/report.md' },
    phases: [
      { phase: 'write', kind: 'author', role: 'spec-writer', inputs: ['idea'], outputs: ['spec'] },
      { phase: 'check', kind: 'author', role: 'tester', inputs: ['spec'], outputs: ['testReport'], test: true },
      { phase: 'accept', kind: 'human', inputs: ['testReport'] },
    ],
  };
  assert.deepEqual(check(doc), []);
});

test('resolvePromptPath: project override > workflow prompt > built-in', async () => {
  const root = await tempDir('sa-wf-prompts-');
  const projectDir = path.join(root, 'repo');
  const builtinDir = path.join(root, 'builtin');
  const workflowFile = path.join(root, 'wf', 'x.json');
  await writeJson(path.join(builtinDir, 'fixer.md'), 'built-in');
  await writeJson(path.join(root, 'wf', 'prompts', 'fixer.md'), 'workflow');
  const opts = { projectDir, workflowFile, promptField: 'prompts/fixer.md', builtinDir };
  assert.deepEqual(await resolvePromptPath('fixer', opts), { source: 'workflow', path: path.join(root, 'wf', 'prompts', 'fixer.md') });
  assert.deepEqual(await resolvePromptPath('fixer', { ...opts, promptField: undefined }), { source: 'built-in', path: path.join(builtinDir, 'fixer.md') });
  const override = path.join(projectDir, '.superpowers', 'superagent', 'prompts', 'fixer.md');
  await writeJson(override, 'project');
  assert.deepEqual(await resolvePromptPath('fixer', opts), { source: 'project', path: override });
  assert.equal(await resolvePromptPath('nobody', { ...opts, promptField: undefined }), null);
  assert.equal(await resolvePromptPath('../fixer', opts), null);
  assert.equal(await resolvePromptPath('contract', { builtinDir }), null);
});

test('resolvePromptPath refuses a workflow prompt outside the workflow file\'s folder', async () => {
  const root = await tempDir('sa-wf-prompts-');
  const builtinDir = path.join(root, 'builtin');
  await writeJson(path.join(builtinDir, 'fixer.md'), 'built-in');
  await writeJson(path.join(root, 'secret.md'), 'secret');
  const workflowFile = path.join(root, 'wf', 'x.json');
  assert.equal(await resolvePromptPath('fixer', { workflowFile, promptField: '../secret.md', builtinDir }), null);
  assert.equal(await resolvePromptPath('fixer', { workflowFile, promptField: path.join(root, 'secret.md'), builtinDir }), null);
  const recorded = path.join(root, 'wf', 'fixer.md');
  await writeJson(recorded, 'workflow');
  assert.deepEqual(await resolvePromptPath('fixer', { workflowFile: recorded, promptField: recorded, builtinDir }), { source: 'workflow', path: recorded });
});

test('resolvePromptPath refuses a workflow prompt reached through a link out of the folder', async () => {
  const root = await tempDir('sa-wf-prompts-');
  const outside = path.join(root, 'outside');
  await writeJson(path.join(outside, 'fixer.md'), 'secret');
  await fs.mkdir(path.join(root, 'wf'), { recursive: true });
  await fs.symlink(outside, path.join(root, 'wf', 'prompts'), 'junction');
  const opts = { workflowFile: path.join(root, 'wf', 'x.json'), promptField: 'prompts/fixer.md', builtinDir: path.join(root, 'builtin') };
  assert.equal(await resolvePromptPath('fixer', opts), null);
});

test('resolvePromptPath does not fall back to the built-in for a missing workflow prompt', async () => {
  const root = await tempDir('sa-wf-prompts-');
  await writeJson(path.join(root, 'builtin', 'fixer.md'), 'built-in');
  assert.equal(await resolvePromptPath('fixer', { workflowFile: path.join(root, 'x.json'), promptField: 'gone.md', builtinDir: path.join(root, 'builtin') }), null);
});

test('resolvePromptPath rejects on a read error other than ENOENT', async () => {
  const fsImpl = { ...fs, readFile: async () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); } };
  await assert.rejects(resolvePromptPath('tester', { fsImpl }), /denied/);
});

test('loader contract', async (t) => {
  const setup = async () => {
    const root = await tempDir('sa-wf-load-');
    const dirs = { builtinDir: path.join(root, 'builtin'), globalDir: path.join(root, 'global'), projectDir: path.join(root, 'repo') };
    await fs.mkdir(dirs.builtinDir, { recursive: true });
    await fs.copyFile(path.join(workflowsDir(), 'feature.json'), path.join(dirs.builtinDir, 'feature.json'));
    return { root, dirs };
  };
  const byId = (workflows, id) => workflows.filter((w) => w.id === id);

  await t.test('same-id files in one source are both invalid, and shadow the built-in', async () => {
    const { dirs } = await setup();
    await writeJson(path.join(dirs.globalDir, 'a.json'), { ...baseDoc(), id: 'feature' });
    await writeJson(path.join(dirs.globalDir, 'b.json'), { ...baseDoc(), id: 'feature' });
    const { workflows } = await loadWorkflows({ ...dirs, fileConfig: {} });
    const features = byId(workflows, 'feature');
    assert.deepEqual(features.map((w) => [w.source, path.basename(w.file), w.valid]), [['global', 'a.json', false], ['global', 'b.json', false]]);
    for (const w of features) assert.ok(w.errors.some((e) => /duplicate id/.test(e.message)));
  });

  await t.test('an unparseable file is listed invalid under its file name', async () => {
    const { dirs } = await setup();
    await writeJson(path.join(dirs.globalDir, 'broken.json'), '{ not json');
    const { workflows } = await loadWorkflows({ ...dirs, fileConfig: {} });
    const broken = workflows.find((w) => w.file === path.join(dirs.globalDir, 'broken.json'));
    assert.deepEqual([broken.id, broken.name, broken.valid, broken.doc], [null, 'broken.json', false, null]);
    assert.ok(broken.errors.some((e) => /not valid JSON/.test(e.message)));
    assert.equal(byId(workflows, 'feature')[0].valid, true);
  });

  await t.test('a file with the reserved id shadows nothing', async () => {
    const { dirs } = await setup();
    await writeJson(path.join(dirs.globalDir, 'x.json'), { ...baseDoc(), id: CONFIG_PIPELINE_ID });
    const { workflows } = await loadWorkflows({ ...dirs, fileConfig: { defaults: { pipeline: defaultConfig().pipeline } } });
    const listed = workflows.find((w) => w.file === path.join(dirs.globalDir, 'x.json'));
    assert.deepEqual([listed.id, listed.name, listed.valid], [null, 'x.json', false]);
    assert.equal(byId(workflows, CONFIG_PIPELINE_ID)[0].source, 'config');
  });

  await t.test('an invalid project feature shadows the built-in', async () => {
    const { dirs } = await setup();
    await writeJson(path.join(projectWorkflows(dirs.projectDir), 'feature.json'), { ...baseDoc(), id: 'feature', format: 9 });
    const { workflows, default: def } = await loadWorkflows({ ...dirs, fileConfig: {} });
    const features = byId(workflows, 'feature');
    assert.deepEqual(features.map((w) => [w.source, w.valid]), [['project', false]]);
    assert.equal(def, 'feature');
  });

  await t.test('a valid project x overrides a valid global x', async () => {
    const { dirs } = await setup();
    await writeJson(path.join(dirs.globalDir, 'x.json'), { ...baseDoc(), id: 'x', name: 'Global x' });
    await writeJson(path.join(projectWorkflows(dirs.projectDir), 'mine.json'), { ...baseDoc(), id: 'x', name: 'Project x' });
    const { workflows } = await loadWorkflows({ ...dirs, fileConfig: {} });
    assert.deepEqual(byId(workflows, 'x').map((w) => [w.source, w.name, w.valid]), [['project', 'Project x', true]]);
  });

  await t.test('ids compare case-insensitively: a project Feature overrides the built-in feature', async () => {
    const { dirs } = await setup();
    await writeJson(path.join(projectWorkflows(dirs.projectDir), 'mine.json'), { ...baseDoc(), id: 'Feature', name: 'Project Feature' });
    const { workflows, default: def } = await loadWorkflows({ ...dirs, fileConfig: {} });
    const features = workflows.filter((w) => w.id?.toLowerCase() === 'feature');
    assert.deepEqual(features.map((w) => [w.id, w.source, w.name, w.valid]), [['Feature', 'project', 'Project Feature', true]]);
    assert.equal(def, 'Feature');
  });

  await t.test('ids differing only in case in one source are duplicates', async () => {
    const { dirs } = await setup();
    await writeJson(path.join(dirs.globalDir, 'a.json'), { ...baseDoc(), id: 'fix' });
    await writeJson(path.join(dirs.globalDir, 'b.json'), { ...baseDoc(), id: 'Fix' });
    const { workflows } = await loadWorkflows({ ...dirs, fileConfig: {} });
    const fixes = workflows.filter((w) => w.id?.toLowerCase() === 'fix');
    assert.deepEqual(fixes.map((w) => [w.id, w.valid]), [['fix', false], ['Fix', false]]);
    for (const w of fixes) assert.ok(w.errors.some((e) => /duplicate id/.test(e.message)));
  });

  await t.test('the reserved id is refused in any case', async () => {
    const { dirs } = await setup();
    await writeJson(path.join(dirs.globalDir, 'x.json'), { ...baseDoc(), id: 'Config-Pipeline' });
    const { workflows } = await loadWorkflows({ ...dirs, fileConfig: {} });
    const listed = workflows.find((w) => w.file === path.join(dirs.globalDir, 'x.json'));
    assert.deepEqual([listed.id, listed.valid], [null, false]);
    assert.ok(listed.errors.some((e) => /reserved/.test(e.message)));
  });

  await t.test('an unreadable workflows folder is one invalid entry and the other sources still load', async () => {
    const { dirs } = await setup();
    await writeJson(path.join(dirs.globalDir, 'x.json'), { ...baseDoc(), id: 'x' });
    const denied = projectWorkflows(dirs.projectDir);
    const fsImpl = { ...fs, readdir: async (dir, ...rest) => {
      if (dir === denied) throw Object.assign(new Error(`EACCES: permission denied, scandir '${dir}'`), { code: 'EACCES' });
      return fs.readdir(dir, ...rest);
    } };
    const { workflows, default: def } = await loadWorkflows({ ...dirs, fileConfig: {}, fsImpl });
    assert.deepEqual(workflows.map((w) => [w.id, w.source, w.valid]), [['feature', 'built-in', true], ['x', 'global', true], [null, 'project', false]]);
    const bad = workflows.at(-1);
    assert.deepEqual([bad.name, bad.file, bad.doc], [denied, denied, null]);
    assert.ok(bad.errors.some((e) => /could not be read/.test(e.message) && /EACCES/.test(e.message)));
    assert.equal(def, 'feature');
  });

  await t.test('files are read in name order; non-.json files and subdirectories are ignored', async () => {
    const { dirs } = await setup();
    await writeJson(path.join(dirs.globalDir, 'c.json'), { ...baseDoc(), id: 'c' });
    await writeJson(path.join(dirs.globalDir, 'a.json'), { ...baseDoc(), id: 'a' });
    await writeJson(path.join(dirs.globalDir, 'b.json'), { ...baseDoc(), id: 'b' });
    await writeJson(path.join(dirs.globalDir, 'notes.txt'), 'hi');
    await writeJson(path.join(dirs.globalDir, 'sub.json', 'inner.json'), { ...baseDoc(), id: 'inner' });
    const { workflows } = await loadWorkflows({ ...dirs, fileConfig: {} });
    assert.deepEqual(workflows.filter((w) => w.source === 'global').map((w) => w.id), ['a', 'b', 'c']);
  });

  await t.test('missing directories are no error', async () => {
    const root = await tempDir('sa-wf-load-');
    const { workflows } = await loadWorkflows({ builtinDir: path.join(root, 'a'), globalDir: path.join(root, 'b'), projectDir: path.join(root, 'c'), fileConfig: {} });
    assert.deepEqual(workflows, []);
  });

  await t.test('a prompt read that rejects makes only that entry invalid', async () => {
    const { dirs } = await setup();
    const promptFile = path.join(dirs.globalDir, 'bad.md');
    await writeJson(path.join(dirs.globalDir, 'x.json'), { ...baseDoc(), id: 'x', roles: { tester: { prompt: 'bad.md' } } });
    const fsImpl = { ...fs, readFile: async (file, ...rest) => {
      if (file === promptFile) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return fs.readFile(file, ...rest);
    } };
    const { workflows } = await loadWorkflows({ ...dirs, fileConfig: {}, fsImpl });
    const x = byId(workflows, 'x')[0];
    assert.equal(x.valid, false);
    assert.ok(x.errors.some((e) => /denied/.test(e.message)));
    assert.equal(byId(workflows, 'feature')[0].valid, true);
  });

  await t.test('a missing workflow prompt makes the entry invalid', async () => {
    const { dirs } = await setup();
    await writeJson(path.join(dirs.globalDir, 'x.json'), { ...baseDoc(), id: 'x', roles: { tester: { prompt: 'gone.md' } } });
    const { workflows } = await loadWorkflows({ ...dirs, fileConfig: {} });
    const x = byId(workflows, 'x')[0];
    assert.equal(x.valid, false);
    assert.ok(x.errors.some((e) => /role "tester" has no prompt/.test(e.message) && /gone\.md/.test(e.message)));
  });

  await t.test('a workflow prompt next to the file and a workflow model make a new role valid', async () => {
    const { dirs } = await setup();
    await writeJson(path.join(dirs.globalDir, 'fixer.md'), 'fix it');
    const doc = baseDoc();
    doc.id = 'x';
    doc.phases[2].role = 'fixer';
    doc.roles = { fixer: { prompt: 'fixer.md', model: 'claude-sonnet-5-5', maxTurns: 80, alternate: 'claude-opus-5-5' } };
    await writeJson(path.join(dirs.globalDir, 'x.json'), doc);
    const { workflows } = await loadWorkflows({ ...dirs, fileConfig: {} });
    assert.deepEqual(byId(workflows, 'x')[0].errors, []);
  });
});

test('default selection', async (t) => {
  const root = await tempDir('sa-wf-default-');
  const builtinDir = path.join(root, 'builtin');
  const globalDir = path.join(root, 'global');
  const projectDir = path.join(root, 'repo');
  await fs.mkdir(builtinDir, { recursive: true });
  await fs.copyFile(path.join(workflowsDir(), 'feature.json'), path.join(builtinDir, 'feature.json'));
  await writeJson(path.join(globalDir, 'mine.json'), { ...baseDoc(), id: 'mine' });
  const pipeline = defaultConfig().pipeline;
  const load = (fileConfig, projectPath = projectDir) => loadWorkflows({ builtinDir, globalDir, projectDir, projectPath, fileConfig });

  await t.test('feature when nothing is configured', async () => {
    assert.deepEqual(await load({}).then((r) => [r.default, r.defaultNote]), ['feature', null]);
  });
  await t.test('defaults.workflow', async () => {
    assert.equal((await load({ defaults: { workflow: 'mine' } })).default, 'mine');
  });
  await t.test('defaults.pipeline selects config-pipeline', async () => {
    assert.equal((await load({ defaults: { pipeline } })).default, CONFIG_PIPELINE_ID);
  });
  await t.test('defaults.workflow beats defaults.pipeline', async () => {
    assert.equal((await load({ defaults: { workflow: 'mine', pipeline } })).default, 'mine');
  });
  await t.test('a project pipeline beats defaults.workflow', async () => {
    assert.equal((await load({ defaults: { workflow: 'mine' }, projects: { [projectDir]: { pipeline } } })).default, CONFIG_PIPELINE_ID);
  });
  await t.test('a project workflow beats defaults.pipeline', async () => {
    assert.equal((await load({ defaults: { pipeline }, projects: { [projectDir]: { workflow: 'mine' } } })).default, 'mine');
  });
  await t.test('a project workflow beats a project pipeline', async () => {
    assert.equal((await load({ projects: { [projectDir]: { workflow: 'mine', pipeline } } })).default, 'mine');
  });
  await t.test('another project\'s settings do not apply', async () => {
    assert.equal((await load({ projects: { [path.join(root, 'other')]: { workflow: 'mine' } } })).default, 'feature');
  });
  await t.test('a project key differing only in case matches on win32', { skip: process.platform !== 'win32' }, async () => {
    assert.equal((await load({ projects: { [projectDir.toUpperCase()]: { workflow: 'mine' } } })).default, 'mine');
  });
  await t.test('a configured workflow matches an id in another case', async () => {
    assert.deepEqual(await load({ defaults: { workflow: 'MINE' } }).then((r) => [r.default, r.defaultNote]), ['mine', null]);
  });
  await t.test('an unknown configured workflow falls back to feature with a note', async () => {
    const { default: def, defaultNote } = await load({ defaults: { workflow: 'nope' } });
    assert.equal(def, 'feature');
    assert.match(defaultNote, /nope/);
  });
  await t.test('an invalid configured workflow falls back to feature with a note', async () => {
    await writeJson(path.join(globalDir, 'zbroken.json'), { ...baseDoc(), id: 'broken', format: 7 });
    const { default: def, defaultNote } = await load({ defaults: { workflow: 'broken' } });
    assert.equal(def, 'feature');
    assert.match(defaultNote, /broken/);
  });
});

test('config-pipeline is listed when the raw file sets pipeline', async (t) => {
  const root = await tempDir('sa-wf-cfgpipe-');
  const builtinDir = path.join(root, 'builtin');
  const projectDir = path.join(root, 'repo');
  await fs.mkdir(builtinDir, { recursive: true });
  await fs.copyFile(path.join(workflowsDir(), 'feature.json'), path.join(builtinDir, 'feature.json'));
  const withoutReview = (id) => defaultConfig().pipeline.filter((p) => p.phase !== id);
  const load = (fileConfig) => loadWorkflows({ builtinDir, globalDir: path.join(root, 'none'), projectDir, fileConfig });

  await t.test('not listed without a raw pipeline', async () => {
    const { workflows } = await load({ defaults: { limits: { stallMinutes: 5 } } });
    assert.ok(!workflows.some((w) => w.id === CONFIG_PIPELINE_ID));
  });
  await t.test('from defaults, next to feature', async () => {
    const { workflows } = await load({ defaults: { pipeline: withoutReview('spec-review') } });
    assert.deepEqual(workflows.map((w) => w.id), ['feature', CONFIG_PIPELINE_ID]);
    const entry = workflows[1];
    assert.deepEqual([entry.name, entry.source, entry.valid], ['custom (config.json)', 'config', true]);
    assert.deepEqual(entry.doc.phases, withoutReview('spec-review'));
    assert.deepEqual(entry.doc.artifacts, LEGACY_ARTIFACTS);
  });
  await t.test('the matching project entry wins over defaults', async () => {
    const { workflows } = await load({ defaults: { pipeline: withoutReview('spec-review') }, projects: { [projectDir]: { pipeline: withoutReview('plan-review') } } });
    assert.deepEqual(workflows.find((w) => w.id === CONFIG_PIPELINE_ID).doc.phases, withoutReview('plan-review'));
  });
  await t.test('from the matching project entry alone', async () => {
    const { workflows } = await load({ projects: { [projectDir]: { pipeline: withoutReview('plan-review') } } });
    assert.deepEqual(workflows.find((w) => w.id === CONFIG_PIPELINE_ID).doc.phases, withoutReview('plan-review'));
  });
  await t.test('validated by today\'s composition rule', async () => {
    const { workflows, default: def, defaultNote } = await load({ defaults: { pipeline: withoutReview('test') } });
    const entry = workflows.find((w) => w.id === CONFIG_PIPELINE_ID);
    assert.equal(entry.valid, false);
    assert.ok(entry.errors.some((e) => /v1 pipelines must contain/.test(e.message)));
    assert.equal(def, 'feature');
    assert.match(defaultNote, /config-pipeline/);
  });
});

test('models merge in four layers', () => {
  const projectPath = path.resolve('some-repo');
  const workflow = { roles: { implementer: { prompt: 'x.md', maxTurns: 50, effort: 'high', model: 'wf-model' } } };
  const fileConfig = {
    defaults: { models: { implementer: { model: 'defaults-model', effort: 'medium' } } },
    projects: { [projectPath]: { models: { implementer: { effort: 'low' } } } },
  };
  assert.deepEqual(resolveWorkflowModels(workflow, fileConfig, projectPath).implementer, {
    provider: 'claude', model: 'defaults-model', maxTurns: 50, effort: 'low', alternate: 'claude-opus-5-5',
  });
  assert.deepEqual(resolveWorkflowModels(workflow, {}, null).implementer, {
    provider: 'claude', model: 'wf-model', maxTurns: 50, effort: 'high', alternate: 'claude-opus-5-5',
  });
  assert.deepEqual(resolveWorkflowModels({ roles: { fixer: { model: 'claude-sonnet-5-5', maxTurns: 80 } } }, {}, null).fixer, {
    provider: 'claude', model: 'claude-sonnet-5-5', maxTurns: 80,
  });
  const engine = { verifier: { model: 'claude-haiku-5-5', maxTurns: 1 }, 'stand-in': { model: 'claude-haiku-5-5' }, router: { maxTurns: 9 } };
  const ignored = resolveWorkflowModels({ roles: engine }, {}, null);
  for (const role of ['verifier', 'stand-in', 'router']) assert.deepEqual(ignored[role], defaultConfig().models[role], role);
  assert.deepEqual(resolveWorkflowModels({ roles: engine }, { defaults: { models: { verifier: { maxTurns: 7 } } } }, null).verifier, { ...defaultConfig().models.verifier, maxTurns: 7 });
  assert.deepEqual(resolveWorkflowModels({}, fileConfig, projectPath), {
    ...defaultConfig().models,
    implementer: { ...defaultConfig().models.implementer, model: 'defaults-model', effort: 'low' },
  });
});

test('live is validated per kind', () => {
  const live = (index, value) => { const d = baseDoc(); d.phases[index].live = value; return check(d); };
  assert.deepEqual(live(0, 'creative'), []);
  assert.deepEqual(live(0, 'on-request'), []);
  assert.ok(live(0, 'x').some((e) => e.path === 'phases[0].live' && e.message === 'live must be "creative" or "on-request"'));
  assert.ok(live(1, 'creative').some((e) => e.path === 'phases[1].live' && e.message === 'live: "creative" is not allowed on review phases'));
  assert.ok(live(2, 'on-request').some((e) => e.message === 'live: "on-request" is not allowed on per-task phases'));
  const brainstorm = baseDoc();
  brainstorm.artifacts.brief = 'docs/custom/brief.md';
  brainstorm.phases.unshift({ phase: 'brainstorm', kind: 'brainstorm', role: 'brainstormer', inputs: ['idea'], outputs: ['brief'], live: 'on-request' });
  assert.ok(check(brainstorm).some((e) => e.path === 'phases[0].live' && e.message === 'live: "on-request" is not allowed on brainstorm phases'));
  brainstorm.phases[0].live = 'creative';
  assert.deepEqual(check(brainstorm), []);
});

test('the built-in workflows mark their creative phases', async () => {
  const empty = await tempDir('sa-wf-empty-');
  const { workflows } = await loadWorkflows({ builtinDir: workflowsDir(), globalDir: empty, projectDir: null, fileConfig: {} });
  const marked = (id) => workflows.find((w) => w.id === id).doc.phases.filter((p) => p.live).map((p) => [p.phase, p.live]);
  assert.deepEqual(marked('feature'), [['brainstorm', 'creative']]);
  assert.deepEqual(marked('troubleshooting'), [['investigate', 'creative']]);
});

test('the shipped troubleshooting file is valid', async () => {
  const empty = await tempDir('sa-wf-empty-');
  const { workflows } = await loadWorkflows({ builtinDir: workflowsDir(), globalDir: empty, projectDir: null, fileConfig: {} });
  const found = workflows.find((w) => w.id === 'troubleshooting');
  assert.deepEqual(found.errors, []);
  assert.equal(found.valid, true);
  assert.equal(found.source, 'built-in');
  assert.equal(found.name, 'Troubleshooting');
  assert.deepEqual(found.doc.phases.map((p) => p.phase), ['investigate', 'diagnosis-review', 'fix', 'verify', 'accept']);
  assert.deepEqual(Object.keys(found.doc.artifacts), ['diagnosis', 'tasks', 'testReport']);
  assert.deepEqual(Object.fromEntries(Object.entries(found.doc.roles).map(([role, r]) => [role, [r.model, r.maxTurns, r.alternate ?? null, 'prompt' in r]])), {
    investigator: ['claude-opus-5-5', 80, null, false],
    'diagnosis-reviewer': ['claude-opus-5-5', 40, null, false],
    fixer: ['claude-sonnet-5-5', 80, 'claude-opus-5-5', false],
    'fix-reviewer': ['claude-sonnet-5-5', 80, null, false],
    'verifier-tester': ['claude-sonnet-5-5', 80, null, false],
  });
});

test('user folder layers', async (t) => {
  const setup = async () => {
    const root = await tempDir('sa-wf-users-');
    const dirs = { builtinDir: path.join(root, 'builtin'), globalDir: path.join(root, 'global'), projectDir: null };
    await fs.mkdir(dirs.builtinDir, { recursive: true });
    await fs.copyFile(path.join(workflowsDir(), 'feature.json'), path.join(dirs.builtinDir, 'feature.json'));
    const userA = path.join(root, 'ua');
    const userB = path.join(root, 'ub');
    const entry = (index, p) => ({ index, raw: p, configured: p, resolved: p, error: null });
    return { root, dirs, userA, userB, A: entry(0, userA), B: entry(1, userB) };
  };
  const doc = (id, extra = {}) => ({ ...baseDoc(), id, ...extra });
  const byId = (list, id) => list.filter((w) => w.id === id);

  await t.test('the higher user folder wins and the lower copy is reported shadowed', async () => {
    const { dirs, userA, userB, A, B } = await setup();
    await writeJson(path.join(userA, 'workflows', 'x.json'), doc('x'));
    await writeJson(path.join(userB, 'workflows', 'x.json'), doc('x'));
    const { workflows, shadowed } = await loadWorkflows({ ...dirs, userFolders: [A, B], fileConfig: {} });
    assert.deepEqual(byId(workflows, 'x').map((w) => [w.source, w.folder, w.valid]), [['user', userA, true]]);
    const lost = byId(shadowed, 'x');
    assert.deepEqual(lost.map((w) => [w.folder, w.shadowedBy]), [[userB, { source: 'user', folder: userA }]]);
    assert.equal('doc' in lost[0], false);
    assert.equal(byId(workflows, 'feature')[0].folder, null);
  });

  await t.test('an invalid higher copy still shadows a valid lower one', async () => {
    const { dirs, userA, userB, A, B } = await setup();
    await writeJson(path.join(userA, 'workflows', 'x.json'), doc('x', { format: 9 }));
    await writeJson(path.join(userB, 'workflows', 'x.json'), doc('x'));
    const { workflows, shadowed } = await loadWorkflows({ ...dirs, userFolders: [A, B], fileConfig: {} });
    assert.deepEqual(byId(workflows, 'x').map((w) => [w.folder, w.valid]), [[userA, false]]);
    assert.deepEqual(byId(shadowed, 'x').map((w) => [w.folder, w.valid]), [[userB, true]]);
  });

  await t.test('duplicates inside one folder name the folder', async () => {
    const { dirs, userA, userB, A, B } = await setup();
    await writeJson(path.join(userA, 'workflows', 'a.json'), doc('x'));
    await writeJson(path.join(userA, 'workflows', 'b.json'), doc('x'));
    await writeJson(path.join(userB, 'workflows', 'x.json'), doc('x'));
    const { workflows, shadowed } = await loadWorkflows({ ...dirs, userFolders: [A, B], fileConfig: {} });
    const listed = byId(workflows, 'x');
    assert.deepEqual(listed.map((w) => [w.folder, w.valid]), [[userA, false], [userA, false]]);
    for (const w of listed) assert.equal(w.errors[0].message, `duplicate id "x" in the user workflows of ${userA}`);
    assert.deepEqual(byId(shadowed, 'x').map((w) => w.folder), [userB]);
  });

  await t.test('duplicates in a losing folder stay invalid', async () => {
    const { dirs, userA, userB, A, B } = await setup();
    await writeJson(path.join(userA, 'workflows', 'x.json'), doc('x'));
    await writeJson(path.join(userB, 'workflows', 'a.json'), doc('x'));
    await writeJson(path.join(userB, 'workflows', 'b.json'), doc('x'));
    const { shadowed } = await loadWorkflows({ ...dirs, userFolders: [A, B], fileConfig: {} });
    const lost = byId(shadowed, 'x');
    assert.equal(lost.length, 2);
    for (const w of lost) {
      assert.equal(w.valid, false);
      assert.equal(w.errors[0].message, `duplicate id "x" in the user workflows of ${userB}`);
    }
  });

  await t.test('a user folder shadows global', async () => {
    const { dirs, userA, A } = await setup();
    await writeJson(path.join(dirs.globalDir, 'x.json'), doc('x'));
    await writeJson(path.join(userA, 'workflows', 'x.json'), doc('x'));
    const { workflows, shadowed } = await loadWorkflows({ ...dirs, userFolders: [A], fileConfig: {} });
    assert.deepEqual(byId(workflows, 'x').map((w) => w.source), ['user']);
    assert.deepEqual(byId(shadowed, 'x').map((w) => [w.source, w.shadowedBy]), [['global', { source: 'user', folder: userA }]]);
  });

  await t.test('an invalid folder setting is one invalid entry and hides nothing', async () => {
    const { dirs, userB, B } = await setup();
    await writeJson(path.join(userB, 'workflows', 'y.json'), doc('y'));
    const bad = { index: 0, raw: 'rel', configured: 'rel', resolved: null, error: 'bad' };
    const { workflows } = await loadWorkflows({ ...dirs, userFolders: [bad, B], fileConfig: {} });
    const user = workflows.filter((w) => w.source === 'user');
    assert.deepEqual(user.map((w) => [w.id, w.folder, w.valid]), [[null, null, false], ['y', userB, true]]);
    assert.match(user[0].errors[0].message, /the workflows folder setting is invalid: bad/);
    assert.equal(byId(workflows, 'feature').length, 1);
  });

  await t.test('workflows list built-in, global, user folders in order, then project', async () => {
    const { root, dirs, userA, userB, A, B } = await setup();
    const projectDir = path.join(root, 'repo');
    await writeJson(path.join(dirs.globalDir, 'g.json'), doc('g'));
    await writeJson(path.join(userA, 'workflows', 'a.json'), doc('a'));
    await writeJson(path.join(userB, 'workflows', 'b.json'), doc('b'));
    await writeJson(path.join(projectWorkflows(projectDir), 'p.json'), doc('p'));
    const { workflows } = await loadWorkflows({ ...dirs, projectDir, userFolders: [A, B], fileConfig: {} });
    assert.deepEqual(workflows.map((w) => w.id), ['feature', 'g', 'a', 'b', 'p']);
  });
});

test('resolvePromptPath tries user folders in order', async () => {
  const root = await tempDir('sa-wf-user-prompts-');
  const ua = path.join(root, 'ua', 'prompts');
  const ub = path.join(root, 'ub', 'prompts');
  await writeJson(path.join(ub, 'tester.md'), 'b');
  const builtinDir = path.join(root, 'builtin');
  await writeJson(path.join(builtinDir, 'tester.md'), 'built-in');
  assert.equal((await resolvePromptPath('tester', { userPromptsDirs: [ua, ub], builtinDir })).path, path.join(ub, 'tester.md'));
  await writeJson(path.join(ua, 'tester.md'), 'a');
  const found = await resolvePromptPath('tester', { userPromptsDirs: [ua, ub], builtinDir });
  assert.deepEqual([found.source, found.path], ['user', path.join(ua, 'tester.md')]);
  assert.equal((await resolvePromptPath('tester', { builtinDir })).source, 'built-in');
});
