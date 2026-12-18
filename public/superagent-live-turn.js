// The Superagent tab's live-turn card (Working / Your turn) and the visual
// companion block, built from detail.yourTurn. superagent-view.js owns the
// state (stepper drafts, hand-over states) and the POSTs; this module only
// builds elements and calls the callbacks it is given.
//
// Built with createElement/textContent only: titles, questions, plans and
// tool input are worker text. Relative imports, like superagent-job-pane.js,
// so tests/superagent-live-turn.test.mjs resolves them under Node.
import { isWebUrl, renderMarkdown } from './markdown.js';
import { createStepperState, renderQuestionStepper } from './question-stepper.js';
import { linkChip } from './superagent-format.js';

const WORKING_TEXT = 'The worker is working. It will ask here when it needs you.';
const REPLY_TEXT = 'The worker is waiting for your reply in its chat.';

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

const markdown = (text) => renderMarkdown(text, { autolink: true, renderLink: linkChip });

function requestHeading(request) {
  return request.title || request.displayName || `${request.toolName}?`;
}

function handOverButton(row, turn, { jobId, handOverState, onHandOver }) {
  const key = `${jobId}|${turn.attemptId}`;
  const button = row.appendChild(el('button', 'btn'));
  button.type = 'button';
  const paint = () => {
    const state = turn.handedOver ? 'sent' : handOverState.get(key);
    button.textContent = state === 'sent' ? 'Hand-over sent' : state === 'sending' ? 'Sending…' : 'Hand over';
    button.disabled = Boolean(state);
    button.title = state === 'sent'
      ? 'The worker was asked to write its outputs and result; it finishes once it has.'
      : 'Ask the worker to write its outputs and result now';
  };
  paint();
  button.addEventListener('click', async () => {
    handOverState.set(key, 'sending');
    paint();
    let ok = false;
    try { ok = await onHandOver(jobId, turn); } catch { ok = false; }
    if (ok) handOverState.set(key, 'sent');
    else handOverState.delete(key);
    paint();
  });
}

// One decision per request: once one is on its way the buttons stay locked,
// and they come back only when onDecide reports it failed. A settled request
// changes the turn's waitId, so the next refresh rebuilds the card.
function oneDecision(onDecide, buttons = []) {
  let busy = false;
  return async (body) => {
    if (busy) return;
    busy = true;
    for (const b of buttons) b.disabled = true;
    let ok = false;
    try { ok = await onDecide(body); } catch { ok = false; }
    if (ok) return;
    busy = false;
    for (const b of buttons) b.disabled = false;
  };
}

function questionBody(request, { drafts, onDecide, onDraft }) {
  const host = el('div', 'sa-turn-question');
  const questions = request.questions || [];
  const decide = oneDecision(onDecide);
  renderQuestionStepper(host, {
    questions,
    state: createStepperState(questions, drafts.get(request.requestId) ?? null),
    onChange: (state) => onDraft(request.requestId, state),
    onSubmit: (answers) => decide({ requestId: request.requestId, decision: 'allow', answers }),
    onSkip: () => decide({ requestId: request.requestId, decision: 'deny' }),
  });
  return host;
}

function planBody(request, onDecide) {
  const box = el('div', 'sa-turn-approval');
  box.append(el('div', 'sa-turn-heading', requestHeading(request)));
  box.appendChild(el('div', 'sa-markdown markdown-body')).append(markdown(request.plan || ''));
  const feedback = box.appendChild(el('textarea', 'sa-answer'));
  feedback.placeholder = 'Feedback for the worker (optional)…';
  const row = box.appendChild(el('div', 'sa-actions'));
  const approve = row.appendChild(el('button', 'btn btn-primary', 'Approve'));
  approve.type = 'button';
  const changes = row.appendChild(el('button', 'btn', 'Request changes'));
  changes.type = 'button';
  const decide = oneDecision(onDecide, [approve, changes]);
  approve.addEventListener('click', () => decide({ requestId: request.requestId, decision: 'allow' }));
  changes.addEventListener('click', () => {
    const message = String(feedback.value || '').trim();
    decide(message
      ? { requestId: request.requestId, decision: 'deny', message }
      : { requestId: request.requestId, decision: 'deny' });
  });
  return box;
}

function approvalBody(request, onDecide) {
  if (request.toolName === 'ExitPlanMode') return planBody(request, onDecide);
  const box = el('div', 'sa-turn-approval');
  box.append(el('div', 'sa-turn-heading', requestHeading(request)));
  if (request.inputPreview) box.appendChild(el('pre', 'sa-turn-preview', request.inputPreview));
  const row = box.appendChild(el('div', 'sa-actions'));
  const allow = row.appendChild(el('button', 'btn btn-primary', 'Allow once'));
  allow.type = 'button';
  const deny = row.appendChild(el('button', 'btn', 'Deny'));
  deny.type = 'button';
  const decide = oneDecision(onDecide, [allow, deny]);
  allow.addEventListener('click', () => decide({ requestId: request.requestId, decision: 'allow' }));
  deny.addEventListener('click', () => decide({ requestId: request.requestId, decision: 'deny' }));
  return box;
}

export const replyDraftKey = (jobId, attemptId) => `reply:${jobId}|${attemptId}`;

const COMPANION_HINT = 'What you picked in the visual companion reaches the worker with your reply.';

function replyBody(turn, { jobId, drafts, onReply, onDraft }) {
  const box = el('div', 'sa-turn-reply');
  const key = replyDraftKey(jobId, turn.attemptId);
  const field = box.appendChild(el('textarea', 'sa-answer'));
  field.placeholder = 'Reply to the worker…';
  field.value = drafts.get(key) ?? '';
  if (turn.companion?.state === 'running') box.append(el('div', 'sa-note', COMPANION_HINT));
  const row = box.appendChild(el('div', 'sa-actions'));
  const send = row.appendChild(el('button', 'btn btn-primary', 'Send'));
  send.type = 'button';
  const paint = () => { send.disabled = !field.value.trim(); };
  paint();
  field.addEventListener('input', () => { onDraft(key, field.value); paint(); });
  const submit = async () => {
    const text = field.value.trim();
    if (!text || send.disabled) return;
    send.disabled = true;
    field.disabled = true;
    let ok = false;
    try { ok = await onReply(text); } catch { ok = false; }
    if (!ok) { field.disabled = false; paint(); }
  };
  send.addEventListener('click', submit);
  field.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); submit(); }
  });
  return box;
}

export function buildLiveTurnCard(turn, { jobId, drafts = new Map(), handOverState = new Map(), onOpenSession = () => {}, onHandOver = async () => false, onDecide = () => {}, onReply = async () => false, onDraft = () => {} } = {}) {
  const waiting = turn.waiting !== undefined ? Boolean(turn.waiting) : turn.status !== 'working';
  const box = el('section', waiting ? 'sa-card sa-your-turn' : 'sa-card sa-working');
  const head = box.appendChild(el('header', 'sa-card-head'));
  head.append(el('h3', 'sa-card-title', waiting ? 'Your turn' : 'Working…'));
  box.append(el('div', 'sa-your-turn-phase', turn.phase));
  const requests = turn.requests || [];
  const first = requests[0];

  if (waiting && first && turn.status === 'question') {
    if (requests.length > 1) box.append(el('div', 'sa-note sa-turn-count', `1 of ${requests.length}`));
    box.append(questionBody(first, { drafts, onDecide, onDraft }));
  } else if (waiting && first && turn.status === 'approval') {
    if (requests.length > 1) box.append(el('div', 'sa-note sa-turn-count', `1 of ${requests.length}`));
    box.append(approvalBody(first, onDecide));
  } else if (waiting && turn.status === 'reply') {
    box.append(el('div', 'sa-note', REPLY_TEXT));
    box.append(replyBody(turn, { jobId, drafts, onReply, onDraft }));
  } else {
    box.append(el('div', 'sa-note', waiting ? (turn.text || REPLY_TEXT) : WORKING_TEXT));
  }

  const row = box.appendChild(el('div', 'sa-actions'));
  const open = row.appendChild(el('button', 'btn', 'Open session'));
  open.type = 'button';
  open.title = "Open the worker's chat in a new tab";
  open.addEventListener('click', () => onOpenSession(turn));
  handOverButton(row, turn, { jobId, handOverState, onHandOver });
  return box;
}

export function buildCompanionBlock(companion, { hostname = globalThis.location?.hostname } = {}) {
  if (!companion) return null;
  // The server only passes an http url on a loopback host; checked here too,
  // since anything else in href (javascript:, data:) would run on a click.
  const hasLink = isWebUrl(companion.url);
  const box = el('section', 'sa-card sa-companion');
  const head = box.appendChild(el('header', 'sa-card-head'));
  head.append(el('h3', 'sa-card-title', 'Visual companion'));
  const link = () => {
    const a = el('a', 'btn', 'Open in new tab');
    a.href = companion.url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    return a;
  };
  if (companion.state === 'running') {
    const frame = box.appendChild(el('iframe', 'sa-companion-frame'));
    frame.setAttribute('src', `http://${hostname}:${companion.proxyPort}/?key=${encodeURIComponent(companion.key)}`);
    frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms');
    frame.title = 'Visual companion';
    if (hasLink) box.append(link());
  } else {
    box.append(el('div', 'sa-note', 'Companion stopped'));
    if (hasLink) box.append(link());
  }
  return box;
}
