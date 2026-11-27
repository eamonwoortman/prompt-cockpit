import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { MODES, checkpointAfter, jobMode, liveKind, stageAt, workflowModes } from '../src/superagent/modes.js';

const feature = JSON.parse(fs.readFileSync(new URL('../workflows/feature.json', import.meta.url), 'utf8')).phases;
const guided = (over = {}) => ({ mode: 'guided', pipeline: feature, ...over });

test('MODES is frozen and ordered', () => {
  assert.deepEqual([...MODES], ['automatic', 'semi-automatic', 'guided']);
  assert.ok(Object.isFrozen(MODES));
});

test('jobMode falls back to automatic', () => {
  assert.equal(jobMode({}), 'automatic');
  assert.equal(jobMode({ mode: 'manual' }), 'automatic');
  assert.equal(jobMode({ mode: 'guided' }), 'guided');
});

test('workflowModes lists semi-automatic only with a creative phase', () => {
  assert.deepEqual(workflowModes(feature), ['automatic', 'semi-automatic', 'guided']);
  assert.deepEqual(workflowModes(feature.map(({ live, ...p }) => p)), ['automatic', 'guided']);
  assert.deepEqual(workflowModes(feature.map((p) => (p.live ? { ...p, live: 'on-request' } : p))), ['automatic', 'guided']);
});

test('liveKind is null in automatic', () => {
  const brainstorm = feature[0];
  assert.equal(liveKind({ mode: 'automatic' }, brainstorm), null);
  assert.equal(liveKind({ mode: 'manual' }, brainstorm), null);
  assert.equal(liveKind({ mode: 'semi-automatic' }, brainstorm), 'creative');
  assert.equal(liveKind({ mode: 'guided' }, feature[1]), null);
});

test('stageAt groups an author with the review of its output', () => {
  assert.deepEqual(stageAt(feature, 1), { phases: [1, 2], kind: 'author' });
  assert.deepEqual(stageAt(feature, 2), { phases: [1, 2], kind: 'author' });
  assert.deepEqual(stageAt(feature, 0), { phases: [0], kind: 'author' });
  assert.deepEqual(stageAt(feature, 5), { phases: [5], kind: 'per-task' });
  assert.deepEqual(stageAt(feature, 7), { phases: [7], kind: 'other' });
});

test('a review that is not directly after its author is its own other stage', () => {
  const split = [feature[1], feature[3], { ...feature[2] }];
  assert.deepEqual(stageAt(split, 2), { phases: [2], kind: 'other' });
  assert.deepEqual(stageAt(split, 0), { phases: [0], kind: 'author' });
});

test('checkpointAfter for feature in guided', () => {
  const at = (index, opts, over) => checkpointAfter(guided(over), index, opts);
  assert.equal(at(0, { liveCompleted: true }), null);
  assert.deepEqual(at(0, { liveCompleted: false }), { feedback: true });
  assert.equal(at(1), null);
  for (const index of [2, 4, 5]) assert.deepEqual(at(index), { feedback: true }, `index ${index}`);
  for (const index of [6, 7]) assert.equal(at(index), null, `index ${index}`);
  assert.deepEqual(at(4, {}, { feedbackRound: 1 }), { feedback: false });
  assert.deepEqual(at(2, {}, { feedbackRound: 1 }), { feedback: true });
  for (let i = 0; i < feature.length; i += 1) {
    assert.equal(checkpointAfter({ mode: 'automatic', pipeline: feature }, i), null);
    assert.equal(checkpointAfter({ mode: 'semi-automatic', pipeline: feature }, i), null);
  }
});

test('a standalone on-request author checkpoints unless it was promoted', () => {
  const pipeline = [
    { phase: 'draft', kind: 'author', role: 'w', inputs: ['idea'], outputs: ['spec'], live: 'on-request' },
    { phase: 'accept', kind: 'human', inputs: ['spec'] },
  ];
  assert.equal(checkpointAfter({ mode: 'guided', pipeline }, 0, { liveCompleted: true }), null);
  assert.deepEqual(checkpointAfter({ mode: 'guided', pipeline }, 0, { liveCompleted: false }), { feedback: true });
});

test('a stage that is not an author or per-task stage takes no feedback', () => {
  const pipeline = [
    { phase: 'a', kind: 'author', role: 'w', inputs: ['idea'], outputs: ['spec'] },
    { phase: 'b', kind: 'author', role: 'w', inputs: ['spec'], outputs: ['plan'] },
    { phase: 'r', kind: 'review', role: 'r', author: 'w', target: 'spec' },
    { phase: 'accept', kind: 'human' },
  ];
  assert.deepEqual(checkpointAfter({ mode: 'guided', pipeline }, 2), { feedback: false });
});
