import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installDomStub } from './helpers/dom-stub.mjs';

installDomStub();
const { renderQuestionStepper, createStepperState } = await import('../public/question-stepper.js');

const questions = [
  { question: 'Colour?', header: 'Colour', options: [{ label: 'Red' }, { label: 'Blue' }] },
  { question: 'Size?', header: 'Size', options: [{ label: 'S' }, { label: 'L' }] },
];

function mount() {
  const root = document.createElement('div');
  const submitted = [];
  const skipped = [];
  let state = createStepperState(questions);
  renderQuestionStepper(root, {
    questions,
    state,
    onChange: (next) => { state = next; },
    onSubmit: (answers) => submitted.push(answers),
    onSkip: () => skipped.push(true),
  });
  return { root, submitted, skipped, step: () => state.step };
}

test('Enter on a focused button is left to the button, not taken as Next', () => {
  const { root, step } = mount();
  const button = document.createElement('button');
  root.dispatch('keydown', { key: 'Enter', target: button });
  assert.equal(step(), 0);
});

test('Enter elsewhere in the stepper still moves to the next step', () => {
  const { root, step } = mount();
  root.dispatch('keydown', { key: 'Enter', target: root });
  assert.equal(step(), 1);
});
