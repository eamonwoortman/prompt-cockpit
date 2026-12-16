import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installDomStub } from './helpers/dom-stub.mjs';

installDomStub();
const { buildLiveTurnCard, replyDraftKey } = await import('../public/superagent-live-turn.js');

const tick = () => new Promise((r) => setTimeout(r, 0));
const replyTurn = (overrides = {}) => ({ attemptId: 'a1', phase: 'brainstorm', sessionId: 's1', status: 'reply', waitId: 't:7', requests: [], handedOver: false, companion: null, ...overrides });

test('a reply wait shows a reply box that sends the trimmed text and keeps the draft', async () => {
  const drafts = new Map();
  const sent = [];
  let answer = false;
  const card = buildLiveTurnCard(replyTurn(), {
    jobId: 'j1',
    drafts,
    onDraft: (key, value) => drafts.set(key, value),
    onReply: async (text) => { sent.push(text); return answer; },
  });
  const field = card.querySelector('textarea.sa-answer');
  const send = card.querySelector('.sa-turn-reply').querySelector('button.btn-primary');
  assert.ok(field, 'a reply box');
  assert.equal(send.textContent, 'Send');
  assert.equal(send.disabled, true, 'nothing to send yet');
  assert.equal(card.querySelectorAll('.sa-note').some((n) => /visual companion/.test(n.textContent)), false, 'no companion hint without a companion');

  field.value = '  B, grouped  ';
  field.dispatch('input');
  assert.equal(drafts.get(replyDraftKey('j1', 'a1')), '  B, grouped  ');
  assert.equal(send.disabled, false);

  send.click();
  assert.equal(send.disabled, true, 'disabled while sending');
  await tick();
  assert.deepEqual(sent, ['B, grouped']);
  assert.equal(send.disabled, false, 'a failed send can be retried');
  assert.equal(field.disabled, false);

  answer = true;
  field.dispatch('keydown', { key: 'Enter', ctrlKey: true });
  await tick();
  assert.deepEqual(sent, ['B, grouped', 'B, grouped']);
  assert.equal(field.disabled, true, 'a sent reply stays locked until the card is rebuilt');

  const rebuilt = buildLiveTurnCard(replyTurn(), { jobId: 'j1', drafts });
  assert.equal(rebuilt.querySelector('textarea.sa-answer').value, '  B, grouped  ', 'the draft survives a rebuild');
});

test('a reply wait with a running companion says the pick travels with the reply', () => {
  const card = buildLiveTurnCard(replyTurn({ companion: { state: 'running' } }), { jobId: 'j1' });
  assert.ok(card.querySelectorAll('.sa-note').some((n) => /visual companion/.test(n.textContent)));
});

const cardButtons = (card) => card.querySelectorAll('.sa-actions').at(-1).querySelectorAll('button');

test('the card names the phase, opens the session and hands over once', async () => {
  const opened = [];
  const handed = [];
  const handOverState = new Map();
  let answer = false;
  const card = buildLiveTurnCard(replyTurn({ phase: 'concept', sessionId: 's9' }), {
    jobId: 'j1',
    handOverState,
    onOpenSession: (turn) => opened.push(turn.sessionId),
    onHandOver: async (jobId, turn) => { handed.push([jobId, turn.attemptId]); return answer; },
  });
  assert.equal(card.querySelector('.sa-your-turn-phase').textContent, 'concept');
  const [open, handOver] = cardButtons(card);
  open.click();
  assert.deepEqual(opened, ['s9']);

  handOver.click();
  assert.equal(handOver.textContent, 'Sending…');
  await tick();
  assert.equal(handOver.textContent, 'Hand over');
  assert.equal(handOver.disabled, false);

  answer = true;
  handOver.click();
  await tick();
  assert.equal(handOver.textContent, 'Hand-over sent');
  assert.equal(handOver.disabled, true);
  assert.deepEqual(handed, [['j1', 'a1'], ['j1', 'a1']]);

  const rebuilt = buildLiveTurnCard(replyTurn(), { jobId: 'j1', handOverState });
  assert.equal(cardButtons(rebuilt)[1].textContent, 'Hand-over sent', 'the sent state survives a rebuild');
  const handedOver = buildLiveTurnCard(replyTurn({ attemptId: 'a2', handedOver: true }), { jobId: 'j1' });
  assert.equal(cardButtons(handedOver)[1].textContent, 'Hand-over sent');
});

test('a working turn has no reply box', () => {
  const card = buildLiveTurnCard(replyTurn({ status: 'working', waitId: null }), { jobId: 'j1' });
  assert.equal(card.querySelector('textarea'), null);
  assert.ok(card.classList.contains('sa-working'));
});
