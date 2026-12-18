// Superagent's HTTP surface. Operator-gated by server.js's /api/ check, like
// routes/autopilot.js. Every action goes through host.admit and every read
// through host.read, so "not owner", "starting" and "stopping" are answered by
// the host (src/superagent-host.js), never by a route holding the supervisor.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { respondJson, readJsonBody, InvalidJsonError } from '../http-utils.js';
import { isValidCwd } from '../session-launcher.js';
import { readSessionDefaults } from '../session-defaults.js';
import { CLAUDE_EFFORTS } from '../provider-registry.js';
import { MODES } from '../superagent/modes.js';
import { ATTACHMENT_MAX_COUNT, CREATE_BODY_MAX_BYTES, declaredKind, labelFor, refusalText } from '../attachment-rules.js';
import { artifactWriterEnded, homeJob, jobSummary, jobDetail } from '../superagent/view-model.js';
import { readArtifact, snapshotDirFor } from '../superagent/artifacts.js';
import { defaultSuperagentRoot } from '../superagent/config.js';
import { gatedOut } from '../superagent/sequencer.js';
import { buildSnapshot, foldersWithin, grantedDirectories, renderRetrospectivePrompt, resolvePlugins } from '../superagent/retrospective.js';

const TITLE_WORDS = 8;
// The folder holding cockpit's package.json.
const COCKPIT_ROOT = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));
const RETRO_NAME_TRIES = 20;
const HOME_JOBS_MAX = 50;
const HOME_JOB_ID = /^[A-Za-z0-9-]{1,100}$/;

const BAD_REQUEST = new Set([
  'ERR_INVALID_ANSWER', 'ERR_UNKNOWN_ARTIFACT', 'ERR_ARTIFACT_OUTSIDE',
  'ERR_NOT_GIT_REPO', 'ERR_NO_COMMITS', 'ERR_BRANCH_EXISTS', 'ERR_WORKTREE_PATH_EXISTS', 'ERR_DUPLICATE_REPO',
  'ERR_INVALID_CONFIG', 'ERR_NO_TEMPLATE', 'ERR_PATH_TOO_LONG', 'ERR_PHASE_KIND_UNSUPPORTED', 'ERR_MODE_UNSUPPORTED',
  'ERR_UNKNOWN_WORKFLOW', 'ERR_INVALID_WORKFLOW', 'ERR_INVALID_REQUEST', 'ERR_INVALID_BRANCH',
  'ERR_INVALID_ATTACHMENT', 'ERR_FOLDER_DIRTY', 'ERR_FOLDER_BUSY_GIT', 'ERR_FOLDER_ON_JOB_BRANCH', 'ERR_FOLDER_CHANGED',
  'ERR_FEEDBACK_UNSUPPORTED', 'ERR_INVALID_FOLDER', 'ERR_INVALID_TEMPLATE', 'ERR_MERGE_UNAVAILABLE',
  'ERR_UNATTENDED_NOT_ALLOWED',
]);

function statusFor(err) {
  if (err?.code === 'ERR_SUPERAGENT_UNAVAILABLE') return err.status;
  if (err?.code === 'ERR_UNKNOWN_JOB' || err?.code === 'ERR_UNKNOWN_ATTEMPT' || err?.code === 'ERR_UNKNOWN_SELECTION' || err?.code === 'ERR_ARTIFACT_MISSING' || err?.code === 'ERR_TRANSCRIPT_MISSING' || err?.code === 'ERR_UNKNOWN_TEMPLATE') return 404;
  if (err?.code === 'ERR_INVALID_STATE' || err?.code === 'ERR_FOLDER_IN_USE' || err?.code === 'ERR_TRANSCRIPT_AMBIGUOUS' || err?.code === 'ERR_NAME_TAKEN' || err?.code === 'ERR_TEMPLATE_EXISTS' || err?.code === 'ERR_MERGE_CONFLICT' || err?.code === 'ERR_MERGE_FAILED' || err?.code === 'ERR_REQUEST_GONE' || err?.code === 'ERR_BRANCH_HAS_TESTS' || err?.code === 'ERR_BRANCH_CHECK_FAILED' || err?.code === 'ERR_RESULT_CHANGED') return 409;
  if (err?.code === 'ERR_ARTIFACT_GONE') return 410;
  if (BAD_REQUEST.has(err?.code)) return 400;
  return 500;
}

function respondError(res, err) {
  const body = { error: String(err?.message || err), code: err?.code };
  if (err?.code === 'ERR_SUPERAGENT_UNAVAILABLE') Object.assign(body, { state: err.state, ownerPort: err.ownerPort });
  return respondJson(res, statusFor(err), body);
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const ATTACHMENT_KEYS = 'data,n,name,type';

function validAttachment(item) {
  return item && typeof item === 'object' && !Array.isArray(item)
    && Object.keys(item).sort().join(',') === ATTACHMENT_KEYS
    && Number.isInteger(item.n)
    && typeof item.name === 'string' && item.name.length <= 1000
    && typeof item.type === 'string' && item.type.length <= 200
    && typeof item.data === 'string' && item.data.length % 4 === 0 && BASE64.test(item.data);
}

function validateAttachments(list) {
  if (list === undefined) return null;
  if (!Array.isArray(list) || !list.every(validAttachment)) {
    return { code: 'ERR_INVALID_REQUEST', error: 'attachments must be a list of { n, name, type, data } with base64 data' };
  }
  if (list.length > ATTACHMENT_MAX_COUNT) {
    return { code: 'ERR_INVALID_ATTACHMENT', error: refusalText({ name: list[ATTACHMENT_MAX_COUNT].name, reason: 'count' }) };
  }
  return null;
}

const coded = (code, message) => Object.assign(new Error(message), { code });

// read() is null only where admit() refuses too, so admit's refusal answers an
// unreadable host with the same status and body an action would get.
// `more` runs in the same read as the lookup, so a host that stops in between
// cannot turn a 503 into a missing or null answer.
async function readJob(host, id, more = () => ({})) {
  const found = host.read((supervisor) => {
    const job = supervisor.getJob(id);
    return { job, ...(job ? more(supervisor) : {}) };
  });
  if (!found) await host.admit(() => null);
  if (!found?.job) throw coded('ERR_UNKNOWN_JOB', `unknown job: ${id}`);
  return found;
}

function validateCreate(body) {
  if (body.workflow != null && typeof body.workflow !== 'string') return { code: 'ERR_INVALID_REQUEST', error: 'workflow must be a workflow id' };
  if (body.mode !== undefined && !MODES.includes(body.mode)) {
    return { code: 'ERR_INVALID_REQUEST', error: 'mode must be automatic, semi-automatic or guided' };
  }
  if (body.inPlace !== undefined && (!Array.isArray(body.inPlace) || body.inPlace.some((p) => typeof p !== 'string'))) {
    return { code: 'ERR_INVALID_REQUEST', error: 'inPlace must be a list of folder paths' };
  }
  if (body.acknowledgeUnattended !== undefined && typeof body.acknowledgeUnattended !== 'boolean') {
    return { code: 'ERR_INVALID_REQUEST', error: 'acknowledgeUnattended must be true or false' };
  }
  if (body.commitTests !== undefined && typeof body.commitTests !== 'boolean') {
    return { code: 'ERR_INVALID_REQUEST', error: 'commitTests must be true or false' };
  }
  const attachmentProblem = validateAttachments(body.attachments);
  if (attachmentProblem) return attachmentProblem;
  if (typeof body.idea !== 'string' || !body.idea.trim()) return { error: 'an idea is required' };
  if (body.additionalRepos !== undefined && !Array.isArray(body.additionalRepos)) return { error: 'additionalRepos must be a list of folders' };
  for (const folder of [body.primaryRepo, ...(body.additionalRepos ?? [])]) {
    if (!isValidCwd(folder)) return { error: `not a directory: ${folder}` };
  }
  return null;
}

function titleFor(body) {
  const given = typeof body.title === 'string' ? body.title.trim() : '';
  if (given) return given;
  let idea = body.idea;
  for (const { n, name, type } of body.attachments ?? []) {
    const kind = declaredKind({ name, type });
    if (kind) idea = idea.split(labelFor(kind, n)).join(' ');
  }
  const words = (text) => text.trim().split(/\s+/).slice(0, TITLE_WORDS).join(' ');
  return words(idea) || words(body.idea);
}

// A supervisor that cannot answer must not break the detail route.
async function settled(read) {
  try {
    return (await read()) ?? null;
  } catch {
    return null;
  }
}

// Template write bodies carry exactly the keys of their action.
function templateBodyProblem(body, keys) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'the body must be an object';
  if (Object.keys(body).sort().join(',') !== [...keys].sort().join(',')) return `the body must be exactly { ${keys.join(', ')} }`;
  if (body.folder !== null && typeof body.folder !== 'string') return 'folder must be a path or null';
  if (keys.includes('id') && typeof body.id !== 'string') return 'id must be text';
  if (keys.includes('template') && (!body.template || typeof body.template !== 'object' || Array.isArray(body.template))) return 'template must be an object';
  return null;
}

// The body is exactly { attemptId }, { phase } or { phase, task }, all strings.
function parseSelector(body) {
  const keys = Object.keys(body).sort().join(',');
  if (!['attemptId', 'phase', 'phase,task'].includes(keys)) return null;
  return Object.values(body).every((v) => typeof v === 'string' && v) ? body : null;
}

// A stage covers every attempt that ran in it; a gated one never launched.
function selectAttempts(job, selector) {
  const unknown = (what) => coded('ERR_UNKNOWN_SELECTION', `job ${job.jobId} has no ${what}`);
  const attempts = job.attempts ?? [];
  if (selector.attemptId) {
    const attempt = attempts.find((a) => a.attemptId === selector.attemptId);
    if (!attempt) throw unknown(`attempt ${selector.attemptId}`);
    return { phase: attempt.phase, task: attempt.task ?? null, attempts: [attempt] };
  }
  const phase = (job.pipeline ?? []).find((p) => p.phase === selector.phase);
  if (!phase) throw unknown(`phase ${selector.phase}`);
  const task = selector.task ?? null;
  if (task !== null && phase.kind !== 'per-task') throw unknown(`tasks in phase ${selector.phase}`);
  const chosen = attempts.filter((a) => a.phase === selector.phase && (task === null || a.task === task) && !gatedOut(a));
  if (!chosen.length) throw unknown(`attempts in ${task === null ? selector.phase : `${selector.phase} / ${task}`}`);
  return { phase: selector.phase, task, attempts: chosen };
}

// The parent and grandparent of each folder, where dev clones are looked for.
function cloneSearchRoots(folders) {
  const roots = folders.flatMap((f) => [path.dirname(f), path.dirname(path.dirname(f))]);
  return [...new Map(roots.map((r) => [process.platform === 'win32' ? r.toLowerCase() : r, r])).values()];
}

async function persistedEffort(readDefaults, cwd) {
  const persisted = await readDefaults(cwd).catch(() => null);
  return persisted?.effort && CLAUDE_EFFORTS.includes(persisted.effort) ? persisted.effort : undefined;
}

// Spec F: a snapshot of what the selected attempts left, then a normal Claude
// session in cockpit's own repo (not supervisor-owned, so not watch only) that
// may also open the job's folders and the plugins' dev clones, and is sent the
// first prompt. Everything the supervisor holds is read inside admit.
function retrospectiveRoute({ host, registry, readArtifactImpl, options }) {
  const {
    cockpitRoot = COCKPIT_ROOT,
    superagentRoot = defaultSuperagentRoot(),
    claudeHome = path.join(os.homedir(), '.claude'),
    newId = randomUUID,
    readDefaults = readSessionDefaults,
    seedDefaults = async () => {},
    resolvePluginsImpl = resolvePlugins,
    log = (...args) => console.error(...args),
  } = options;
  const forbiddenRoots = [
    path.join(claudeHome, 'plugins', 'cache'),
    path.join(claudeHome, 'plugins', 'marketplaces'),
    path.join(claudeHome, 'projects'),
    path.dirname(superagentRoot),
    path.join(os.homedir(), '.prompt-cockpit'),
  ];
  const worktreesRoot = path.join(superagentRoot, 'worktrees');

  async function prepare(supervisor, jobId, selector) {
    const job = supervisor.getJob(jobId);
    if (!job) throw coded('ERR_UNKNOWN_JOB', `unknown job: ${jobId}`);
    const { phase, task, attempts } = selectAttempts(job, selector);
    const found = new Map();
    for (const a of attempts) found.set(a.attemptId, await supervisor.transcriptFor(jobId, a.attemptId));
    if (![...found.values()].some((f) => f?.status === 'found')) {
      throw coded('ERR_TRANSCRIPT_MISSING', 'none of the selected attempts has a transcript');
    }
    const usage = await settled(() => supervisor.usageForJob(jobId));
    const spend = Object.fromEntries(jobDetail(job, { usageFor: (a) => usage?.get(a.attemptId)?.usage ?? null }).attempts.map((a) => [a.attemptId, a.cost]));
    const snapshot = await buildSnapshot({ job, jobDir: supervisor.jobDir(jobId), attempts, found, root: superagentRoot, retroId: newId(), readArtifactFn: readArtifactImpl });
    return { job, phase, task, attempts, spend, snapshot };
  }

  async function createSession({ job, phase, task, attempts, spend, snapshot }) {
    const folders = (job.repos ?? []).map((r) => r.worktree).filter(Boolean);
    const plugins = await resolvePluginsImpl(snapshot.plugins, {
      pluginsRoot: path.join(claudeHome, 'plugins'),
      searchRoots: cloneSearchRoots([cockpitRoot, ...folders]),
      exclude: [...forbiddenRoots, worktreesRoot],
    });
    // Only a job's own worktree is exempt from the forbidden roots (Ruling 19).
    const { granted, dropped } = await grantedDirectories(
      [snapshot.dir, ...folders, ...plugins.flatMap((p) => p.clones)],
      { forbiddenRoots, allow: [snapshot.dir, ...(await foldersWithin(folders, worktreesRoot))] },
    );
    const template = await fs.readFile(path.join(cockpitRoot, 'prompts', 'superagent', 'retrospective.md'), 'utf8');
    const prompt = renderRetrospectivePrompt({ template, job, attempts, snapshot, plugins, cockpitRoot, spend, cards: snapshot.cards, dropped });
    const effort = await persistedEffort(readDefaults, cockpitRoot);
    const base = `Retro: ${job.title} · ${task === null ? phase : `${phase} / ${task}`}`;
    for (let n = 1; n <= RETRO_NAME_TRIES; n += 1) {
      try {
        return { row: registry.createSession({ cwd: cockpitRoot, name: n === 1 ? base : `${base} #${n}`, provider: 'claude', effort, sdkOptions: { additionalDirectories: granted } }), prompt };
      } catch (err) {
        if (err.code !== 'ERR_NAME_TAKEN') throw err;
      }
    }
    throw coded('ERR_NAME_TAKEN', `"${base}" and #2 to #${RETRO_NAME_TRIES} are all taken in this project`);
  }

  return async (req, res, url, { id }) => {
    const selector = parseSelector(await readBody(req));
    if (!selector) return respondJson(res, 400, { error: 'the body must be { attemptId }, { phase } or { phase, task }', code: 'ERR_INVALID_REQUEST' });
    let prepared;
    let made;
    try {
      prepared = await host.admit((supervisor) => prepare(supervisor, id, selector));
      made = await createSession(prepared);
    } catch (err) {
      if (prepared) await fs.rm(prepared.snapshot.dir, { recursive: true, force: true }).catch(() => {});
      // On this route a missing transcript is a conflict with the request, not an unknown resource.
      if (err?.code === 'ERR_TRANSCRIPT_MISSING') return respondJson(res, 409, { error: err.message, code: err.code });
      return respondError(res, err);
    }
    const { row, prompt } = made;
    try {
      await seedDefaults(row);
    } catch (err) {
      log(`retrospective ${row.id}: could not apply the session defaults`, err);
    }
    try {
      await registry.sendInput(row.id, prompt);
    } catch (err) {
      registry.closeSession(row.id);
      return respondJson(res, 500, { error: `the retrospective prompt could not be sent: ${err?.message || err}` });
    }
    return respondJson(res, 200, { id: row.id, token: row.token, name: row.name });
  };
}


// A body that is not a JSON object reads as {}, which each route then refuses
// with its own 400 and code, as before readJsonBody started rejecting it.
async function readBody(req, maxBytes) {
  try {
    return await readJsonBody(req, maxBytes);
  } catch (err) {
    if (err instanceof InvalidJsonError) return {};
    throw err;
  }
}

export function registerSuperagentRoutes(router, { host, registry, readArtifactImpl = readArtifact, retrospective = {}, createBodyMaxBytes = CREATE_BODY_MAX_BYTES }) {
  const isLive = (sessionId) => Boolean(registry.get(sessionId));

  router.get('/api/superagent', async (req, res) => {
    const jobs = host.read((supervisor) => supervisor.listJobs().map(jobSummary)) ?? [];
    return respondJson(res, 200, { status: host.status(), jobs });
  });

  // Unknown ids are left out, and an unreadable host answers an empty list.
  router.get('/api/superagent/home-jobs', async (req, res, url) => {
    const ids = (url.searchParams.get('ids') ?? '').split(',');
    if (ids.length > HOME_JOBS_MAX || !ids.every((id) => HOME_JOB_ID.test(id))) {
      return respondJson(res, 400, { error: 'ids must be 1-50 job ids', code: 'ERR_INVALID_REQUEST' });
    }
    const jobs = host.read((supervisor) => [...new Set(ids)]
      .map((id) => supervisor.getJob(id))
      .filter(Boolean)
      .map((job) => homeJob(job, { isLive }))) ?? [];
    return respondJson(res, 200, { status: host.status(), jobs });
  });

  router.get('/api/superagent/jobs/:id', async (req, res, url, { id }) => {
    try {
      const { job } = await readJob(host, id);
      const usage = await settled(() => host.read((sv) => sv.usageForJob(id)));
      const states = await settled(() => host.read((sv) => sv.artifactStates(id)));
      const liveTurn = await settled(() => host.read((sv) => sv.liveTurn(id)));
      const detail = jobDetail(job, {
        liveTurn: liveTurn ?? null,
        isLive,
        usageFor: (a) => usage?.get(a.attemptId)?.usage ?? null,
        transcriptFor: (a) => usage?.get(a.attemptId)?.transcript ?? null,
        artifactStates: states,
      });
      if (detail.yourTurn) detail.yourTurn.companion = (await settled(() => host.read((sv) => sv.companionFor(id)))) ?? null;
      return respondJson(res, 200, detail);
    } catch (err) {
      return respondError(res, err);
    }
  });

  router.get('/api/superagent/workflows', async (req, res, url) => {
    const primary = url.searchParams.get('primary');
    if (!primary || !isValidCwd(primary)) return respondJson(res, 400, { error: primary ? `not a directory: ${primary}` : 'primary is required' });
    try {
      const listing = await host.admit((supervisor) => supervisor.listWorkflows(primary));
      return respondJson(res, 200, {
        workflows: listing.workflows.map(({ id, name, description, source, valid, errors, modes }) => ({ id, name, description, source, valid, errors, modes })),
        default: listing.default,
        defaultNote: listing.defaultNote ?? null,
      });
    } catch (err) {
      return respondError(res, err);
    }
  });

  router.get('/api/superagent/settings', async (req, res) => {
    try {
      return respondJson(res, 200, await host.admit((supervisor) => supervisor.settings()));
    } catch (err) {
      return respondError(res, err);
    }
  });

  router.get('/api/superagent/history', async (req, res) => {
    try {
      return respondJson(res, 200, await host.admit((supervisor) => supervisor.promptHistory()));
    } catch (err) {
      return respondError(res, err);
    }
  });

  router.get('/api/superagent/templates', async (req, res, url) => {
    const primary = url.searchParams.get('primary');
    if (primary !== null && !isValidCwd(primary)) return respondJson(res, 400, { error: `not a directory: ${primary}`, code: 'ERR_INVALID_REQUEST' });
    try {
      return respondJson(res, 200, await host.admit((supervisor) => supervisor.listJobTemplates(primary)));
    } catch (err) {
      return respondError(res, err);
    }
  });

  const templateActions = {
    create: { keys: ['folder', 'template'], run: (s, b) => s.createJobTemplate({ folder: b.folder, template: b.template }) },
    update: { keys: ['folder', 'id', 'template'], run: (s, b) => s.updateJobTemplate({ folder: b.folder, id: b.id, template: b.template }) },
    delete: { keys: ['folder', 'id'], run: (s, b) => s.deleteJobTemplate({ folder: b.folder, id: b.id }) },
  };
  for (const [action, { keys, run }] of Object.entries(templateActions)) {
    router.post(`/api/superagent/templates/${action}`, async (req, res) => {
      const body = await readBody(req);
      const problem = templateBodyProblem(body, keys);
      if (problem) return respondJson(res, 400, { error: problem, code: 'ERR_INVALID_REQUEST' });
      try {
        return respondJson(res, 200, await host.admit((supervisor) => run(supervisor, body)));
      } catch (err) {
        return respondError(res, err);
      }
    });
  }

  router.post('/api/superagent/settings', async (req, res) => {
    const body = await readBody(req);
    const keys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
    const list = keys.length === 1 && keys[0] === 'userFolders' ? body.userFolders : undefined;
    if (list !== null && !(Array.isArray(list) && list.every((v) => typeof v === 'string'))) {
      return respondJson(res, 400, { error: 'userFolders must be a list of paths or null', code: 'ERR_INVALID_REQUEST' });
    }
    try {
      return respondJson(res, 200, await host.admit((supervisor) => supervisor.setUserFolders(list)));
    } catch (err) {
      return respondError(res, err);
    }
  });

  router.post('/api/superagent/jobs', async (req, res) => {
    let body;
    try {
      body = await readBody(req, createBodyMaxBytes);
    } catch (err) {
      if (err?.code !== 'ERR_BODY_TOO_LARGE') throw err;
      return respondJson(res, 413, { code: 'ERR_BODY_TOO_LARGE', error: `the request is too large: at most ${ATTACHMENT_MAX_COUNT} attachments of 10 MB each` });
    }
    const problem = validateCreate(body);
    if (problem) return respondJson(res, 400, problem);
    try {
      const job = await host.admit((supervisor) => supervisor.createJob({
        title: titleFor(body),
        idea: body.idea,
        primaryRepo: body.primaryRepo,
        additionalRepos: body.additionalRepos ?? [],
        mode: body.mode ?? 'automatic',
        fixture: null,
        workflow: body.workflow?.trim() || null,
        inPlace: body.inPlace ?? [],
        attachments: (body.attachments ?? []).map(({ n, name, type, data }) => ({ n, name, type, bytes: Buffer.from(data, 'base64') })),
        ...(body.commitTests !== undefined && { commitTests: body.commitTests }),
        acknowledgeUnattended: body.acknowledgeUnattended === true,
      }));
      return respondJson(res, 200, jobSummary(job));
    } catch (err) {
      return respondError(res, err);
    }
  });

  // An answer names the needs-you it was written for (`needsYouSeq`, from the
  // detail's needsYou.seq), so text a stale view wrote for one question can
  // never reach the next one: the supervisor refuses a mismatch with 409
  // ERR_INVALID_STATE before appending anything. Accept checks it when given;
  // retry, feedback and checkpoint require it too. Accept's optional `branch`
  // is the final branch name, and `merge: true` merges, pushes and cleans up.
  const actions = {
    answer: (supervisor, id, body) => supervisor.answerQuestion(id, body.text, { needsYouSeq: body.needsYouSeq }),
    accept: (supervisor, id, body) => supervisor.accept(id, { needsYouSeq: body.needsYouSeq, branch: body.branch, merge: body.merge }),
    retry: (supervisor, id, body) => supervisor.retryJob(id, { needsYouSeq: body.needsYouSeq, note: body.note }),
    feedback: (supervisor, id, body) => supervisor.giveFeedback(id, { needsYouSeq: body.needsYouSeq, text: body.text }),
    checkpoint: (supervisor, id, body) => supervisor.answerCheckpoint(id, { needsYouSeq: body.needsYouSeq, action: body.action, text: body.text }),
    stop: (supervisor, id) => supervisor.stopJob(id),
    rename: (supervisor, id, body) => supervisor.renameJob(id, body.title),
    settings: (supervisor, id, body) => supervisor.setCommitTests(id, body.commitTests),
  };
  for (const [name, act] of Object.entries(actions)) {
    router.post(`/api/superagent/jobs/:id/${name}`, async (req, res, url, { id }) => {
      const body = await readBody(req);
      if (name === 'answer' && !Number.isInteger(body.needsYouSeq)) {
        return respondJson(res, 400, { error: 'needsYouSeq is required: the needs-you this answer was written for', code: 'ERR_INVALID_ANSWER' });
      }
      if (name === 'rename' && typeof body.title !== 'string') {
        return respondJson(res, 400, { error: 'title must be text', code: 'ERR_INVALID_REQUEST' });
      }
      if (name === 'settings' && !(Object.keys(body).length === 1 && typeof body.commitTests === 'boolean')) {
        return respondJson(res, 400, { error: 'commitTests must be true or false', code: 'ERR_INVALID_REQUEST' });
      }
      if (name === 'accept' && body.branch !== undefined && typeof body.branch !== 'string') {
        return respondJson(res, 400, { error: 'branch must be text', code: 'ERR_INVALID_REQUEST' });
      }
      if (name === 'accept' && body.merge !== undefined && typeof body.merge !== 'boolean') {
        return respondJson(res, 400, { error: 'merge must be true or false', code: 'ERR_INVALID_REQUEST' });
      }
      if (name === 'retry' && !Number.isInteger(body.needsYouSeq)) {
        return respondJson(res, 400, { error: 'needsYouSeq is required: the stuck entry this retry was made for', code: 'ERR_INVALID_REQUEST' });
      }
      if (name === 'feedback') {
        if (!Number.isInteger(body.needsYouSeq)) {
          return respondJson(res, 400, { error: 'needsYouSeq is required: the needs-you this feedback was written for', code: 'ERR_INVALID_REQUEST' });
        }
        if (typeof body.text !== 'string') {
          return respondJson(res, 400, { error: 'text must be text', code: 'ERR_INVALID_REQUEST' });
        }
      }
      if (name === 'checkpoint') {
        if (!Number.isInteger(body.needsYouSeq)) {
          return respondJson(res, 400, { error: 'needsYouSeq is required: the checkpoint this answer was written for', code: 'ERR_INVALID_REQUEST' });
        }
        if (body.action === 'feedback' && typeof body.text !== 'string') {
          return respondJson(res, 400, { error: 'text must be text', code: 'ERR_INVALID_REQUEST' });
        }
      }
      try {
        return respondJson(res, 200, jobSummary(await host.admit((supervisor) => act(supervisor, id, body))));
      } catch (err) {
        return respondError(res, err);
      }
    });
  }

  // No body: the worker is sent a fixed message. A repeat sends nothing.
  router.post('/api/superagent/jobs/:id/attempts/:attemptId/hand-over', async (req, res, url, { id, attemptId }) => {
    try {
      const { alreadyRequested } = await host.admit((supervisor) => supervisor.handOver(id, attemptId));
      return respondJson(res, 200, { alreadyRequested });
    } catch (err) {
      return respondError(res, err);
    }
  });

  // Accepts a result rejected only for test files, as the runner judged it then.
  router.post('/api/superagent/jobs/:id/attempts/:attemptId/accept-result', async (req, res, url, { id, attemptId }) => {
    try {
      const body = await readBody(req);
      if (!Number.isInteger(body?.needsYouSeq)) {
        return respondJson(res, 400, { error: 'needsYouSeq is required: the stuck entry this was accepted from', code: 'ERR_INVALID_REQUEST' });
      }
      return respondJson(res, 200, jobSummary(await host.admit((supervisor) => supervisor.acceptRejectedResult(id, { needsYouSeq: body.needsYouSeq, attemptId }))));
    } catch (err) {
      return respondError(res, err);
    }
  });

  router.post('/api/superagent/jobs/:id/attempts/:attemptId/reply', async (req, res, url, { id, attemptId }) => {
    try {
      const body = await readBody(req);
      if (typeof body?.text !== 'string') return respondJson(res, 400, { error: 'text must be text', code: 'ERR_INVALID_REQUEST' });
      if (typeof body.waitId !== 'string') return respondJson(res, 400, { error: 'waitId is required: the wait this reply was written for', code: 'ERR_INVALID_REQUEST' });
      return respondJson(res, 200, await host.admit((supervisor) => supervisor.replyLive(id, attemptId, body)));
    } catch (err) {
      return respondError(res, err);
    }
  });

  router.post('/api/superagent/jobs/:id/attempts/:attemptId/approval-decision', async (req, res, url, { id, attemptId }) => {
    try {
      const body = await readBody(req);
      return respondJson(res, 200, await host.admit((supervisor) => supervisor.decideLive(id, attemptId, body)));
    } catch (err) {
      return respondError(res, err);
    }
  });

  router.get('/api/superagent/jobs/:id/artifacts/:key', async (req, res, url, { id, key }) => {
    try {
      const { job, snapshotDir } = await readJob(host, id, (supervisor) => ({ snapshotDir: snapshotDirFor(supervisor.jobDir(id)) }));
      return respondJson(res, 200, await readArtifactImpl(job, key, { snapshotDir, ended: artifactWriterEnded(job, key) }));
    } catch (err) {
      return respondError(res, err);
    }
  });
  // The cwd is the transcript's own, which the history route needs to find the
  // file; it can differ from the attempt's worktree.
  router.get('/api/superagent/jobs/:id/attempts/:attemptId/transcript', async (req, res, url, { id, attemptId }) => {
    try {
      const found = await (await readJob(host, id, (supervisor) => ({ transcript: supervisor.transcriptFor(id, attemptId) }))).transcript;
      if (found?.status === 'found') return respondJson(res, 200, { claudeSessionId: found.claudeSessionId, cwd: found.cwd });
      if (found?.status === 'ambiguous') throw coded('ERR_TRANSCRIPT_AMBIGUOUS', 'more than one transcript matches this attempt');
      throw coded('ERR_TRANSCRIPT_MISSING', 'no transcript was found for this attempt');
    } catch (err) {
      return respondError(res, err);
    }
  });

  router.get('/api/superagent/jobs/:id/resolution', async (req, res, url, { id }) => {
    try {
      const { resolution } = await readJob(host, id, (supervisor) => ({ resolution: supervisor.resolutionFor(id) }));
      return respondJson(res, 200, await resolution);
    } catch (err) {
      return respondError(res, err);
    }
  });

  router.post('/api/superagent/jobs/:id/retrospective', retrospectiveRoute({ host, registry, readArtifactImpl, options: retrospective }));
}
