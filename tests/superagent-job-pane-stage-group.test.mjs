import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installDomStub } from './helpers/dom-stub.mjs';

installDomStub();
const { createJobPane } = await import('../public/superagent-job-pane.js');

const money = (usd, complete = true) => ({ usd, complete });

function attempt(overrides = {}) {
  return {
    attemptId: 'a1',
    phase: 'spec',
    task: null,
    role: 'investigator',
    model: 'claude-opus-5-5',
    n: 1,
    cap: 3,
    round: null,
    purpose: 'author',
    outcome: 'done',
    pausedBeforeLaunch: false,
    retried: false,
    live: false,
    sessionId: 's1',
    startedAt: 1_000,
    endedAt: 1_000 + 14 * 60_000,
    durationMs: 14 * 60_000,
    summary: 'Found the null reference in RoundLoader.',
    reason: null,
    verdict: null,
    findingsCount: null,
    question: null,
    commits: 0,
    usage: { state: 'final', knownCostUsd: 4.44, tokens: { total: 7_300_000 }, byModel: {}, unpricedModels: [], complete: true },
    usageNote: null,
    cost: money(4.44),
    transcript: { available: true },
    ...overrides,
  };
}

function detail(overrides = {}) {
  return {
    jobId: 'job-1',
    title: 'Investigate this issue issue',
    status: 'needs-you',
    reason: 'ready-to-try',
    createdAt: Date.UTC(2026, 10, 18, 12, 5),
    workflow: { id: 'troubleshooting', name: 'Troubleshooting' },
    idea: 'Investigate https://tracker.example.com/issue/12345 for:\n\n- https://example.sentry.io/issues/1111111111/\n- https://example.sentry.io/issues/2222222222/',
    branch: 'superagent/investigate',
    repos: [{ id: 'app', origin: '/repo', worktree: '/repo', inPlace: true }],
    readyInputs: [],
    phases: [
      { phase: 'investigate', kind: 'author', status: 'done' },
      { phase: 'diagnosis-review', kind: 'review', status: 'done' },
      { phase: 'fix', kind: 'per-task', status: 'done' },
      { phase: 'verify', kind: 'author', status: 'done' },
      { phase: 'accept', kind: 'human', status: 'waiting' },
    ],
    tasks: null,
    attempts: [attempt()],
    artifacts: [],
    spend: {
      total: money(4.44),
      workers: money(4.44),
      router: money(null),
      byPhase: [{ phase: 'investigate', task: null, attempts: 1, usd: 4.44, complete: true }],
      byTask: [],
      byModel: [{ model: 'claude-opus-5-5', source: 'worker', tokens: 7_300_000, usd: 4.44, complete: true }],
      complete: true,
    },
    router: null,
    needsYou: null,
    ...overrides,
  };
}

function mount(options = {}) {
  const view = document.createElement('main');
  const middle = document.createElement('section');
  const root = document.createElement('div');
  view.append(middle);
  middle.append(root);
  const opened = [];
  const pane = createJobPane({
    root,
    onOpenArtifact: (key) => opened.push(key),
    stopButton: () => {
      const b = document.createElement('button');
      b.className = 'btn btn-danger';
      b.textContent = 'Stop job';
      return b;
    },
    ...options,
  });
  return { view, middle, root, pane, opened };
}


const elements = (node) => node.children.filter((c) => c.tag !== undefined);

test('stage group DOM: toggle holds name, badge and facts; Retrospective wrapper is its sibling; list follows the head', () => {
  const { root, pane } = mount();
  const d = detail({
    phases: [{ phase: 'spec', kind: 'author', status: 'done' }],
    attempts: [attempt()],
    spend: { ...detail().spend, byPhase: [{ phase: 'spec', task: null, attempts: 1, usd: 4.44, complete: true }] },
  });
  pane.render(d);
  const group = root.querySelectorAll('.sa-stage-group')[0];
  const head = group.querySelector('.sa-stage-head');
  const list = group.querySelector('.sa-attempt-list');
  assert.deepEqual(elements(group), [head, list]);
  const toggle = head.querySelector('.sa-stage-toggle');
  const retro = head.querySelector('.sa-retro');
  assert.deepEqual(elements(head), [toggle, retro]);
  assert.ok(retro.querySelector('.sa-retro-btn'));
  const name = toggle.querySelector('.sa-stage-name');
  const badge = toggle.querySelector('.sa-badge');
  const facts = toggle.querySelector('.sa-stage-facts');
  assert.deepEqual(elements(toggle), [name, badge, facts]);
  assert.equal(name.textContent, 'spec');
  assert.ok(toggle.textContent.startsWith('spec '));
  assert.equal(list.hidden, true);
  assert.equal(toggle.title, 'Show the attempts');
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  toggle.click();
  assert.equal(list.hidden, false);
  assert.ok(group.classList.contains('open'));
  assert.equal(toggle.title, 'Hide the attempts');
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  pane.render(d);
  const again = root.querySelectorAll('.sa-stage-group')[0];
  assert.ok(again.classList.contains('open'));
  assert.equal(again.querySelector('.sa-attempt-list').hidden, false);
});
