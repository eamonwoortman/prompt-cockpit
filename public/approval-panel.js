import { renderQuestionStepper, createStepperState } from './question-stepper.js';

// Approval UI for plain tool calls, Git pushes, ExitPlanMode review, and
// AskUserQuestion. Owns all queue/pending-request state; nothing outside
// this module should read it directly.
export function initApprovalPanel({
  approvalBanner,
  approvalPlain,
  approvalHeading,
  approvalDetail,
  approveBtn,
  rejectBtn,
  alwaysAllowBtn,
  alwaysAllowScope,
  alwaysAllowToolName,
  planReviewControls,
  planFeedbackText,
  planNoteText,
  questionForm,
  approvalQueueCountEl,
  gitPushModal,
  gitPushCommandEl,
  gitPushErrorEl,
  gitPushTitleEl,
  gitPushMessageEl,
  gitPushAllowBtn,
  gitPushBlockBtn,
  detailPane,
  tabChrome,
  postDecision, // async ({ requestId, decision, updatedInput, alwaysAllow, message }) => void
  sendFollowUpInput, // (text) => void - plan review's "append more before approving"
  isLiveWorker = () => false, // a live superagent worker's AskUserQuestion gets the stepper
}) {
  let pendingApprovalRequestId = null;
  let pendingApprovalToolName = null; // gates planReviewControls/rejectBtn's label - only ExitPlanMode gets the plan-review treatment
  let pendingApprovalKind = null;
  let questionSubmitBtn = null;
  let questionSkipBtn = null;
  let bannerErrorEl = null;
  const approvalQueue = [];
  const drafts = new Map(); // requestId -> stepper state, survives a re-render of the same request
  let stepper = null;

  function clearBanner() {
    if (stepper) {
      stepper.destroy();
      stepper = null;
    }
    approvalBanner.hidden = true;
    if (gitPushModal?.open) gitPushModal.close();
    questionForm.hidden = true;
    questionForm.innerHTML = '';
    questionForm.onsubmit = null;
    questionSubmitBtn = null;
    questionSkipBtn = null;
    alwaysAllowScope.value = '';
    planReviewControls.hidden = true;
    pendingApprovalRequestId = null;
    pendingApprovalToolName = null;
    pendingApprovalKind = null;
  }

  function ensureBannerErrorEl() {
    if (bannerErrorEl) return bannerErrorEl;
    if (!approvalBanner || typeof document === 'undefined') return null;
    bannerErrorEl = document.createElement('p');
    bannerErrorEl.className = 'mcp-error';
    bannerErrorEl.hidden = true;
    approvalBanner.append(bannerErrorEl);
    return bannerErrorEl;
  }

  function clearErrors() {
    if (gitPushErrorEl) {
      gitPushErrorEl.hidden = true;
      gitPushErrorEl.textContent = '';
    }
    if (bannerErrorEl) {
      bannerErrorEl.hidden = true;
      bannerErrorEl.textContent = '';
    }
  }

  function activeActionButtons(isGitPush) {
    const candidates = isGitPush
      ? [gitPushAllowBtn, gitPushBlockBtn]
      : (!questionForm?.hidden ? [questionSubmitBtn, questionSkipBtn] : [approveBtn, rejectBtn, alwaysAllowBtn]);
    return candidates.filter(Boolean);
  }

  function setButtonsDisabled(buttons, disabled) {
    for (const btn of buttons) btn.disabled = disabled;
  }

  function updateApprovalQueueCount() {
    if (!approvalQueueCountEl) return;
    if (approvalQueue.length > 1) {
      approvalQueueCountEl.textContent = `1 of ${approvalQueue.length}`;
      approvalQueueCountEl.hidden = false;
    } else {
      approvalQueueCountEl.textContent = '';
      approvalQueueCountEl.hidden = true;
    }
  }

  function enqueue(request) {
    if (!request || !request.requestId) return;
    if (approvalQueue.some((r) => r.requestId === request.requestId)) return;
    approvalQueue.push(request);
    tabChrome.setPendingApproval(true);
    if (approvalQueue.length === 1) renderBanner(request);
    else updateApprovalQueueCount();
  }

  function renderBanner(request) {
    pendingApprovalRequestId = request.requestId;
    pendingApprovalKind = request.approvalKind || null;
    clearErrors();

    if (pendingApprovalKind === 'git-push' && gitPushModal) {
      approvalBanner.hidden = true;
      questionForm.hidden = true;
      const lines = [request.input?.command || 'git push'];
      if (request.input?.cwd) lines.push(`folder: ${request.input.cwd}`);
      if (gitPushCommandEl) gitPushCommandEl.textContent = lines.join('\n');
      // The same dialog serves the other command checks.
      if (gitPushTitleEl) gitPushTitleEl.textContent = request.heading || 'Confirm Git push';
      if (gitPushMessageEl) gitPushMessageEl.textContent = request.message || '';
      if (!gitPushModal.open) gitPushModal.showModal();
      tabChrome.setNeedsAttention(true);
      updateApprovalQueueCount();
      gitPushBlockBtn?.focus();
      return;
    }
    if (gitPushModal?.open) gitPushModal.close();

    // Re-measure right before the banner needs the offset, rather than
    // trusting an earlier lifecycle event (connect/resize/drag): #streamWrap
    // may still be display:none when those fire, so its offset can be stale.
    detailPane.syncOffset();

    if (request.toolName === 'AskUserQuestion' && Array.isArray(request.input?.questions)) {
      approvalPlain.hidden = true;
      if (isLiveWorker()) renderLiveStepper(request);
      else renderQuestionForm(request);
      questionForm.hidden = false;
      approvalBanner.hidden = false;
      tabChrome.setNeedsAttention(true);
      updateApprovalQueueCount();
      return;
    }
    if (stepper) {
      stepper.destroy();
      stepper = null;
    }
    questionForm.hidden = true;
    questionForm.innerHTML = '';
    questionSubmitBtn = null;
    questionSkipBtn = null;
    approvalPlain.hidden = false;
    alwaysAllowScope.value = ''; // never carry a stale scope into a different tool's request
    alwaysAllowToolName.textContent = request.toolName;
    alwaysAllowToolName.title = request.toolName;
    pendingApprovalToolName = request.toolName;

    const isPlan = request.toolName === 'ExitPlanMode';
    approvalHeading.textContent = isPlan
      ? 'Plan ready - approve to exit plan mode?'
      : (request.title || request.displayName || `${request.toolName}?`);
    approvalHeading.title = approvalHeading.textContent;

    approvalDetail.textContent = isPlan && request.input?.plan
      ? request.input.plan
      : formatApprovalDetail(request);
    approvalDetail.classList.toggle('plan-detail', isPlan);

    // Plan review - preview + comment/revise, only for
    // ExitPlanMode. planFeedbackText/planNoteText always reset on a new
    // request, same as alwaysAllowScope above, so neither field leaks between
    // this plan and whatever comes after it.
    planReviewControls.hidden = !isPlan;
    planFeedbackText.value = '';
    planNoteText.value = '';
    rejectBtn.textContent = isPlan ? 'Request changes' : 'No';

    approvalBanner.hidden = false;
    tabChrome.setNeedsAttention(true); // needs a decision regardless of focus - cleared on window focus (tab-chrome.js)
    updateApprovalQueueCount();
  }

  // A live superagent worker's AskUserQuestion: one question at a time
  // (question-stepper.js), with its draft kept per request across re-renders.
  function renderLiveStepper(request) {
    if (stepper) stepper.destroy();
    questionForm.innerHTML = '';
    questionForm.onsubmit = (event) => event.preventDefault();
    const questions = request.input.questions || [];
    const requestId = request.requestId;
    stepper = renderQuestionStepper(questionForm, {
      questions,
      state: drafts.get(requestId) ?? createStepperState(questions),
      onChange: (state) => drafts.set(requestId, state),
      onSubmit: (answers) => sendDecision('allow', { questions, answers }),
      onSkip: () => sendDecision('deny'),
    });
  }

  // Builds the AskUserQuestion form: one block per question (pill options,
  // single/multi-select per `q.multiSelect`, plus a free-text "Other"
  // fallback), and one Submit for the whole set. Default keys answers by
  // question text; `question-ids` keys them by question id and wraps each
  // value in an `answers` array.
  function renderQuestionForm(request) {
    if (stepper) {
      stepper.destroy();
      stepper = null;
    }
    questionForm.innerHTML = '';
    const questions = request.input.questions || [];
    const keyedById = request.answerFormat === 'question-ids';
    const state = new Map(); // question text -> { selected: Set<label>, otherEl }

    for (const q of questions) {
      const block = document.createElement('div');
      block.className = 'q-block';

      const text = document.createElement('div');
      text.className = 'q-text';
      text.textContent = q.header ? `${q.header}: ${q.question}` : q.question;
      block.append(text);

      const optionsEl = document.createElement('div');
      optionsEl.className = 'q-options';
      const selected = new Set();
      for (const opt of q.options || []) {
        const pill = document.createElement('button');
        pill.type = 'button';
        pill.className = 'q-option';
        pill.setAttribute('aria-pressed', 'false');
        const label = document.createElement('span');
        label.textContent = opt.label;
        pill.append(label);
        if (opt.description) {
          const desc = document.createElement('span');
          desc.className = 'q-option-desc';
          desc.textContent = opt.description;
          pill.append(desc);
        }
        pill.addEventListener('click', () => {
          if (q.multiSelect) {
            pill.classList.toggle('selected');
            const on = pill.classList.contains('selected');
            pill.setAttribute('aria-pressed', on ? 'true' : 'false');
            if (on) selected.add(opt.label);
            else selected.delete(opt.label);
          } else {
            optionsEl.querySelectorAll('.q-option.selected').forEach((el) => {
              el.classList.remove('selected');
              el.setAttribute('aria-pressed', 'false');
            });
            pill.classList.add('selected');
            pill.setAttribute('aria-pressed', 'true');
            selected.clear();
            selected.add(opt.label);
          }
        });
        optionsEl.append(pill);
      }
      block.append(optionsEl);

      const other = document.createElement('input');
      other.type = q.isSecret ? 'password' : 'text';
      other.className = 'q-other';
      other.placeholder = 'Other (type your own answer)…';
      if (keyedById && !q.isOther) other.hidden = true;
      block.append(other);

      questionForm.append(block);
      state.set(keyedById ? (q.id || q.question) : q.question, { selected, otherEl: other });
    }

    const actions = document.createElement('div');
    actions.className = 'q-actions';

    const submitBtn = document.createElement('button');
    submitBtn.type = 'submit';
    submitBtn.className = 'q-submit';
    submitBtn.textContent = 'Submit answers';
    submitBtn.title = 'Send these answers and continue';
    questionForm.onsubmit = (event) => {
      event.preventDefault();
      const answers = {};
      for (const [questionKey, { selected, otherEl }] of state) {
        const typed = otherEl.value.trim();
        const values = typed ? [typed] : [...selected];
        if (keyedById) answers[questionKey] = { answers: values };
        else if (typed) answers[questionKey] = typed;
        else if (selected.size > 0) answers[questionKey] = values.join(', ');
      }
      sendDecision('allow', keyedById ? { answers } : { questions, answers });
    };

    const skipBtn = document.createElement('button');
    skipBtn.type = 'button';
    skipBtn.className = 'q-skip';
    skipBtn.textContent = 'Skip';
    skipBtn.title = 'Denies the tool call outright, same as "No" on a plain approval';
    skipBtn.addEventListener('click', () => sendDecision('deny'));

    actions.append(submitBtn, skipBtn);
    questionForm.append(actions);
    questionSubmitBtn = submitBtn;
    questionSkipBtn = skipBtn;
  }

  // One-off per action, not a mode change. `updatedInput` carries
  // AskUserQuestion's answers (see renderQuestionForm); other callers omit
  // it. `alwaysAllow` is cockpit-only bookkeeping, stripped by session.js
  // before the SDK sees it. `message` carries the plan review's "request
  // changes" reason; server.js defaults it when omitted.
  async function sendDecision(decision, updatedInput, alwaysAllow, message) {
    if (!pendingApprovalRequestId) return false;
    const requestId = pendingApprovalRequestId;
    const isGitPush = pendingApprovalKind === 'git-push';
    const actionButtons = activeActionButtons(isGitPush);
    clearErrors();
    setButtonsDisabled(actionButtons, true);
    try {
      const response = await postDecision({ requestId, decision, updatedInput, alwaysAllow, message });
      if (response?.ok === false) {
        const body = await response.json().catch(() => ({}));
        throw new Error(body.error || `server returned ${response.status}`);
      }
    } catch (err) {
      const errorEl = isGitPush ? gitPushErrorEl : ensureBannerErrorEl();
      if (errorEl) {
        errorEl.textContent = `Couldn't send your choice: ${err?.message || err}`;
        errorEl.hidden = false;
      }
      return false;
    } finally {
      setButtonsDisabled(actionButtons, false);
    }
    remove(requestId);
    return true;
  }

  function formatApprovalDetail(request) {
    const input = request.input || {};
    if (request.toolName === 'Bash' && input.command) {
      const lines = [input.command];
      if (input.cwd) lines.push(`cwd: ${input.cwd}`);
      if (input.reason) lines.push(`reason: ${input.reason}`);
      return lines.join('\n');
    }
    if (request.toolName === 'Edit' && Array.isArray(input.fileChanges)) {
      const paths = input.fileChanges.map((change) => change?.path || change?.file_path).filter(Boolean);
      return [paths.length ? paths.join('\n') : 'File changes requested', input.reason ? `reason: ${input.reason}` : ''].filter(Boolean).join('\n');
    }
    if (request.toolName === 'RequestPermissions' && Array.isArray(input.permissions)) {
      const permissions = input.permissions.map((permission) => permission?.description || permission?.type || JSON.stringify(permission));
      return [permissions.join('\n'), input.reason ? `reason: ${input.reason}` : ''].filter(Boolean).join('\n');
    }
    return JSON.stringify(input, null, 2);
  }

  // The request is gone (answered here, answered elsewhere, or cancelled):
  // drop it from the queue and, if it was the one on screen, clear the banner
  // and show the next. A no-op for an id already removed by a frame that
  // arrived before sendDecision's own await resolved.
  function remove(requestId) {
    drafts.delete(requestId);
    const index = approvalQueue.findIndex((request) => String(request.requestId) === String(requestId));
    if (index < 0) return;
    const wasCurrent = String(pendingApprovalRequestId) === String(requestId);
    approvalQueue.splice(index, 1);
    tabChrome.setPendingApproval(approvalQueue.length > 0);
    if (!wasCurrent) {
      updateApprovalQueueCount();
      return;
    }
    clearErrors();
    clearBanner();
    if (approvalQueue.length) renderBanner(approvalQueue[0]);
    else updateApprovalQueueCount();
  }

  approveBtn.addEventListener('click', () => {
    // Captured before sendDecision resolves - pendingApprovalToolName
    // is cleared once the request is gone, and reading it after the await
    // would race a fast-arriving next approval request for a different tool.
    const note = pendingApprovalToolName === 'ExitPlanMode' ? planNoteText.value.trim() : '';
    sendDecision('allow', undefined, alwaysAllowScope.value || undefined).then((sent) => {
      // Plan review's "append more before approving" - queued as
      // a real follow-up turn right after approving (same ws 'input' path
      // compose.js uses, so it lands in the visible queue if a turn's already
      // running), since an `allow` PermissionResult has no message field of
      // its own for the model to see - there's nowhere else for this to ride.
      if (sent && note) sendFollowUpInput(note);
    });
  });

  rejectBtn.addEventListener('click', () => {
    // Plan review's "request changes" - reuses the existing deny
    // path with a real reason instead of the hardcoded default: ExitPlanMode's
    // PermissionResult already carries `message` back to the model as
    // feedback, previously always "Not approved by user." regardless of why.
    const feedback = pendingApprovalToolName === 'ExitPlanMode' ? planFeedbackText.value.trim() : '';
    sendDecision('deny', undefined, false, feedback || undefined);
  });

  gitPushAllowBtn?.addEventListener('click', () => sendDecision('allow'));
  gitPushBlockBtn?.addEventListener('click', () => sendDecision('deny'));
  gitPushModal?.addEventListener('cancel', (event) => {
    event.preventDefault();
    sendDecision('deny');
  });
  gitPushModal?.addEventListener('click', (event) => {
    if (event.target === gitPushModal) sendDecision('deny');
  });

  // Drop any in-banner request - attachClient replays the full pending
  // list. Called on every connect(), reconnect included: a second
  // overlapping prompt resolved while the socket was down would otherwise
  // still occupy queue[0].
  function reset() {
    approvalQueue.length = 0;
    drafts.clear();
    tabChrome.setPendingApproval(false);
    clearErrors();
    clearBanner();
    updateApprovalQueueCount();
  }

  return { enqueue, remove, reset };
}
