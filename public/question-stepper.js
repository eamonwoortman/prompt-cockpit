// One-question-at-a-time stepper for AskUserQuestion. The state and reducers
// are pure (no DOM) so they can be tested and held as drafts; the reducers
// return a new state and never mutate the one passed in.

export function createStepperState(questions, draft = null) {
  const n = questions.length;
  const picks = questions.map((_, i) => (Array.isArray(draft?.picks?.[i]) ? [...draft.picks[i]] : []));
  const other = questions.map((_, i) => (typeof draft?.other?.[i] === 'string' ? draft.other[i] : ''));
  const step = Number.isInteger(draft?.step) ? Math.min(Math.max(draft.step, 0), n) : 0;
  return { step, picks, other };
}

function withAt(list, i, value) {
  const next = [...list];
  next[i] = value;
  return next;
}

export function goto(state, step, count) {
  return { ...state, step: Math.min(Math.max(step, 0), count) };
}

export function pick(state, i, label, multiSelect) {
  if (!multiSelect) {
    return { ...state, picks: withAt(state.picks, i, [label]), other: withAt(state.other, i, '') };
  }
  const current = state.picks[i] || [];
  const next = current.includes(label) ? current.filter((l) => l !== label) : [...current, label];
  return { ...state, picks: withAt(state.picks, i, next) };
}

export function setOther(state, i, text, multiSelect = false) {
  const next = { ...state, other: withAt(state.other, i, text) };
  if (!multiSelect && text.trim()) next.picks = withAt(state.picks, i, []);
  return next;
}

export function answerOf(questions, state, i) {
  const q = questions[i];
  const typed = (state.other[i] || '').trim();
  const picked = state.picks[i] || [];
  if (!q.multiSelect) return typed || picked[0] || '';
  const ordered = (q.options || []).map((o) => o.label).filter((l) => picked.includes(l));
  if (typed) ordered.push(typed);
  return ordered.join(', ');
}

export function isAnswered(questions, state, i) {
  return answerOf(questions, state, i) !== '';
}

export function answersOf(questions, state) {
  const answers = {};
  questions.forEach((q, i) => {
    const a = answerOf(questions, state, i);
    if (a) answers[q.question] = a;
  });
  return answers;
}

export function canSubmit(questions, state) {
  return questions.length > 0 && questions.every((_, i) => isAnswered(questions, state, i));
}

export function renderQuestionStepper(root, { questions, state, onChange, onSubmit, onSkip }) {
  const n = questions.length;
  let current = state;
  let destroyed = false;
  const otherOpen = questions.map((_, i) => (current.other[i] || '').trim() !== '');

  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };

  function update(next) {
    current = next;
    if (onChange) onChange(next);
    render();
  }

  function pickOption(i, label) {
    const multi = !!questions[i].multiSelect;
    const next = pick(current, i, label, multi);
    if (!multi) update(goto(next, i + 1, n));
    else update(next);
  }

  function render() {
    if (destroyed) return;
    root.replaceChildren();
    const wrap = el('div', 'q-stepper');
    const step = current.step;

    const chips = el('div', 'q-chips');
    for (let i = 0; i <= n; i++) {
      const isReview = i === n;
      const label = isReview ? 'Review' : (questions[i].header || `Q${i + 1}`);
      const answered = !isReview && isAnswered(questions, current, i);
      const chip = el('button', answered ? 'q-chip answered' : 'q-chip', answered ? `✓ ${label}` : label);
      chip.type = 'button';
      if (i === step) chip.setAttribute('aria-current', 'step');
      chip.addEventListener('click', () => update(goto(current, i, n)));
      chips.append(chip);
    }
    wrap.append(chips);

    if (step < n) renderQuestion(wrap, step);
    else renderReview(wrap);
    root.append(wrap);
  }

  function renderQuestion(wrap, i) {
    const q = questions[i];
    wrap.append(el('div', 'q-progress', `Question ${i + 1} of ${n}`));
    wrap.append(el('div', 'q-text', q.question));

    const options = el('div', 'q-options');
    const picked = current.picks[i] || [];
    (q.options || []).forEach((opt) => {
      const on = picked.includes(opt.label);
      const pill = el('button', on ? 'q-option selected' : 'q-option');
      pill.type = 'button';
      pill.setAttribute('aria-pressed', on ? 'true' : 'false');
      pill.append(el('span', '', opt.label));
      if (opt.description) pill.append(el('span', 'q-option-desc', opt.description));
      pill.addEventListener('click', () => pickOption(i, opt.label));
      options.append(pill);
    });

    const hasOptions = (q.options || []).length > 0;
    const showOther = !hasOptions || otherOpen[i];
    if (hasOptions) {
      const otherPill = el('button', showOther ? 'q-option q-other-pill selected' : 'q-option q-other-pill', 'Other…');
      otherPill.type = 'button';
      otherPill.setAttribute('aria-pressed', showOther ? 'true' : 'false');
      otherPill.addEventListener('click', () => {
        otherOpen[i] = !otherOpen[i];
        render();
      });
      options.append(otherPill);
    }
    wrap.append(options);

    if (showOther) {
      const input = el('input', 'q-other');
      input.type = 'text';
      input.placeholder = 'Other (type your own answer)…';
      input.value = current.other[i] || '';
      input.addEventListener('input', (event) => {
        // No re-render: it would drop focus mid-typing.
        const value = (event.target ?? input).value;
        current = setOther(current, i, value, !!q.multiSelect);
        if (onChange) onChange(current);
      });
      wrap.append(input);
    }

    const nav = el('div', 'q-nav');
    const back = el('button', 'q-back', 'Back');
    back.type = 'button';
    back.disabled = i === 0;
    back.addEventListener('click', () => update(goto(current, i - 1, n)));
    const next = el('button', 'q-next', i === n - 1 ? 'Review' : 'Next');
    next.type = 'button';
    next.addEventListener('click', () => update(goto(current, i + 1, n)));
    nav.append(back, next);
    wrap.append(nav);
  }

  function renderReview(wrap) {
    const review = el('div', 'q-review');
    questions.forEach((q, i) => {
      const row = el('div', 'q-review-row');
      row.append(el('div', 'q-text', q.question));
      const answer = answerOf(questions, current, i);
      row.append(el('div', answer ? 'q-review-answer' : 'q-review-answer q-unanswered', answer || 'Not answered'));
      const edit = el('button', 'q-edit', 'Edit');
      edit.type = 'button';
      edit.addEventListener('click', () => update(goto(current, i, n)));
      row.append(edit);
      review.append(row);
    });
    wrap.append(review);

    const actions = el('div', 'q-actions');
    const submit = el('button', 'q-submit', 'Submit answers');
    submit.type = 'button';
    submit.title = 'Send these answers and continue';
    submit.disabled = !canSubmit(questions, current);
    submit.addEventListener('click', () => {
      if (canSubmit(questions, current)) onSubmit(answersOf(questions, current));
    });
    const skip = el('button', 'q-skip', 'Skip');
    skip.type = 'button';
    skip.title = 'The worker is told you declined';
    skip.addEventListener('click', () => onSkip());
    const back = el('button', 'q-back', 'Back');
    back.type = 'button';
    back.addEventListener('click', () => update(goto(current, n - 1, n)));
    actions.append(back, submit, skip);
    wrap.append(actions);
  }

  function onKeydown(event) {
    if (destroyed) return;
    const targetTag = event.target?.tag ?? event.target?.tagName?.toLowerCase();
    if (targetTag === 'input' || targetTag === 'textarea') return;
    const step = current.step;
    // A focused button (Back, Skip, Edit, an option) does its own click on Enter.
    if (event.key === 'Enter' && targetTag === 'button') return;
    if (event.key === 'Enter') {
      if (step < n) {
        update(goto(current, step + 1, n));
      } else if (canSubmit(questions, current)) {
        onSubmit(answersOf(questions, current));
      }
      if (event.preventDefault) event.preventDefault();
      return;
    }
    if (step < n && /^[1-9]$/.test(event.key || '')) {
      const opt = (questions[step].options || [])[Number(event.key) - 1];
      if (opt) pickOption(step, opt.label);
    }
  }

  root.addEventListener('keydown', onKeydown);
  render();

  return {
    destroy() {
      destroyed = true;
      if (root.removeEventListener) root.removeEventListener('keydown', onKeydown);
      root.replaceChildren();
    },
  };
}
