import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installDomStub } from './helpers/dom-stub.mjs';

installDomStub();
const { createStageGroup } = await import('../public/stage-group.js');

test('structure: content inside the toggle, extras beside it, body after the head', () => {
  const body = document.createElement('ol');
  const extra = document.createElement('button');
  const { group, head, toggle } = createStageGroup({ groupClass: 'g', headClass: 'h sa-stage-3', toggleClass: 't', toggleContent: ['spec', ' ', document.createElement('span')], headExtra: [extra], body });
  assert.ok(group.classList.contains('stage-group') && group.classList.contains('g'));
  assert.ok(head.classList.contains('stage-head') && head.classList.contains('h') && head.classList.contains('sa-stage-3'));
  assert.ok(toggle.classList.contains('stage-toggle') && toggle.classList.contains('t'));
  assert.equal(group.children[0], head);
  assert.equal(group.children[1], body);
  assert.equal(head.children[0], toggle);
  assert.equal(head.children[1], extra);
  assert.equal(toggle.textContent, 'spec ');
  assert.equal(toggle.type, 'button');
});

test('toggling flips hidden, open class, aria-expanded and title, and reports', () => {
  const seen = [];
  const body = document.createElement('ol');
  const { group, toggle } = createStageGroup({ body, titles: { open: 'Hide', closed: 'Show' }, onToggle: (o) => seen.push(o) });
  assert.equal(body.hidden, true);
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(toggle.title, 'Show');
  toggle.click();
  assert.equal(body.hidden, false);
  assert.ok(group.classList.contains('open'));
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(toggle.title, 'Hide');
  toggle.click();
  assert.equal(body.hidden, true);
  assert.ok(!group.classList.contains('open'));
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(toggle.title, 'Show');
  assert.deepEqual(seen, [true, false]);
});

test('toggleable false renders a static header and no body', () => {
  const body = document.createElement('ol');
  const { group, head, toggle } = createStageGroup({ toggleable: false, toggleContent: ['plan'], body });
  assert.equal(toggle, null);
  assert.equal(group.children.length, 1);
  assert.equal(head.textContent, 'plan');
});
