// Unit tests for src/session.js itself, via a fake `queryImpl` (mirrors the
// registry's `startSessionImpl` injection point) instead of the real SDK -
// no CLI process spawned. Previously session.js had zero automated
// coverage (see tests/README.md); this file exists specifically to pin the
// /clear -> turnCounter reset behavior (the one residual edge from the
// rewind wrong-turn fix that had no test), plus the turnIndexOffset seeding
// it builds on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startSession } from '../src/session.js';
import { createSafetyRecheck } from '../src/claude-safety-recheck.js';
import { useTestSubscriptionSettings } from './helpers/subscription-settings.mjs';

useTestSubscriptionSettings();

// A controllable fake for what query() returns: an async-iterable of SDK
// messages the test pushes in from outside, plus the handful of methods
// session.js calls on it (interrupt/setPermissionMode - unused by these
// tests but required to exist so close()/setMode() don't throw if called).
function fakeQueryHandle() {
  const pending = [];
  let waiting = null;
  let closed = false;
  const handle = {
    interrupt: async () => { handle.interruptCalls = (handle.interruptCalls || 0) + 1; },
    setPermissionMode: async () => {},
    push(message) {
      if (closed) return;
      if (waiting) {
        const resolve = waiting;
        waiting = null;
        resolve({ value: message, done: false });
      } else {
        pending.push(message);
      }
    },
    [Symbol.asyncIterator]() {
      return {
        next() {
          if (pending.length > 0) return Promise.resolve({ value: pending.shift(), done: false });
          if (closed) return Promise.resolve({ value: undefined, done: true });
          return new Promise((resolve) => { waiting = resolve; });
        },
      };
    },
  };
  return handle;
}

// Lets the session.js's internal `for await` loop actually consume what was
// just pushed before the test moves on - it processes on a microtask/macrotask
// boundary, not synchronously with push().
function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

// Drives `handle` through what the real SDK always does at session start:
// `system/init`, then the priming sentinel's own result (always
// num_turns:0). createInputQueue's gate now serializes strictly - nothing
// else can reach the CLI, and no pushInput()'s result can be mistaken for
// the sentinel's, until this result comes back - so tests have to simulate
// it explicitly instead of relying on the old pendingTurns===0 proxy, which
// didn't care whether it ever arrived.
async function initHandle(handle) {
  handle.push({ type: 'system', subtype: 'init', permissionMode: 'default', session_id: 's1' });
  await flush();
  handle.push({ type: 'result', subtype: 'success', num_turns: 0 });
  await flush();
}

// Same shape as fakeQueryHandle, but ALSO actually pulls from `opts.prompt`
// (session.js's real inputQueue) the way the real SDK's Query.streamInput
// does: eagerly, one write per loop iteration, without ever waiting for a
// response to come back first. fakeQueryHandle above deliberately does not
// do this (see its test file comment), which is exactly why the 2026-08-25
// coalescing bug had no coverage - nothing exercised createInputQueue's own
// dispatch gating. `dispatched` records, in order, every value the pump
// actually handed to "the CLI".
function fakeQueryHandleConsuming(prompt) {
  const pending = [];
  const dispatched = [];
  let waiting = null;
  let closed = false;
  const handle = {
    interrupt: async () => { handle.interruptCalls = (handle.interruptCalls || 0) + 1; },
    setPermissionMode: async () => {},
    dispatched,
    push(message) {
      if (closed) return;
      if (waiting) {
        const resolve = waiting;
        waiting = null;
        resolve({ value: message, done: false });
      } else {
        pending.push(message);
      }
    },
    [Symbol.asyncIterator]() {
      return {
        next() {
          if (pending.length > 0) return Promise.resolve({ value: pending.shift(), done: false });
          if (closed) return Promise.resolve({ value: undefined, done: true });
          return new Promise((resolve) => { waiting = resolve; });
        },
      };
    },
  };
  (async () => {
    for await (const value of prompt) {
      dispatched.push(value);
    }
  })();
  return handle;
}

function startFakeSession(overrides = {}) {
  const handle = fakeQueryHandle();
  const messages = [];
  const states = [];
  let capturedOptions;
  const session = startSession({
    cwd: '/tmp',
    queryImpl: (opts) => { capturedOptions = opts.options; return handle; },
    onMessage: (msg) => messages.push(msg),
    onStateChange: (s) => states.push(s),
    onError: () => {},
    onApprovalRequest: () => {},
    ...overrides,
  });
  return { handle, session, messages, states, getOptions: () => capturedOptions };
}

// For tests that need prompts to be taken, which is when they are echoed.
function startConsumingSession(overrides = {}) {
  const messages = [];
  let handle;
  const session = startSession({
    cwd: '/tmp',
    queryImpl: (opts) => { handle = fakeQueryHandleConsuming(opts.prompt); return handle; },
    onMessage: (msg) => messages.push(msg),
    onStateChange: () => {},
    onError: () => {},
    onApprovalRequest: () => {},
    ...overrides,
  });
  return { handle, session, messages };
}

async function finishTurn(handle) {
  handle.push({ type: 'result', subtype: 'success', num_turns: 1 });
  await flush();
}

test('turnIndex counts pushInput() calls starting from turnIndexOffset', async () => {
  const { handle, session, messages } = startConsumingSession({ turnIndexOffset: 5 });
  await initHandle(handle);

  session.pushInput('first');
  const turnIndexes = () => messages.filter((m) => 'turnIndex' in m).map((m) => m.turnIndex);
  assert.deepEqual(turnIndexes(), [6]);

  session.pushInput('second');
  await finishTurn(handle);
  assert.deepEqual(turnIndexes(), [6, 7]);
});

test('startSession appends the /ask system-prompt anchor to the claude_code preset', () => {
  const { getOptions } = startFakeSession();
  const systemPrompt = getOptions().systemPrompt;
  assert.equal(systemPrompt.type, 'preset');
  assert.equal(systemPrompt.preset, 'claude_code');
  assert.match(systemPrompt.append, /Prompt Cockpit/);
  assert.match(systemPrompt.append, /\/ask/);
});

test('startSession passes an explicit thinking budget to query creation', () => {
  const { getOptions } = startFakeSession({ maxThinkingTokens: 10000 });
  assert.equal(getOptions().maxThinkingTokens, 10000);
});

test('Claude commit guard rejects a commit message outside the scoped format', async () => {
  const { getOptions } = startFakeSession({
    readGitGuardSettingsImpl: async () => ({ mode: 'all', validateCommitMessage: true }),
    validateCommitCommandImpl: async () => ({
      checked: true,
      valid: false,
      reason: 'the title must use "scope: description" format',
    }),
  });
  const options = getOptions();
  const bashHook = options.hooks.PreToolUse.filter((entry) => entry.matcher === 'Bash|PowerShell').at(-1).hooks[0];
  const direct = await bashHook({ tool_input: { command: 'git commit -m "fix"' } });
  assert.equal(direct.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(direct.hookSpecificOutput.permissionDecisionReason, /scoped format/);
});

test('a conversation_reset message (/clear) resets turnIndex back to 1, not the pre-clear offset', async () => {
  // Regression test for the residual rewind edge: /clear starts a fresh
  // conversation, so turnCounter has to restart with it or every rewind
  // button minted afterward indexes against the wrong transcript position.
  const { handle, session, messages } = startConsumingSession({ turnIndexOffset: 3 });
  await initHandle(handle);

  session.pushInput('pre-clear turn');
  const turnIndexes = () => messages.filter((m) => 'turnIndex' in m).map((m) => m.turnIndex);
  assert.deepEqual(turnIndexes(), [4]);

  await finishTurn(handle);
  handle.push({ type: 'conversation_reset', new_conversation_id: 'c2', session_id: 's1', uuid: 'u1' });
  await flush();

  session.pushInput('post-clear turn one');
  session.pushInput('post-clear turn two');
  await finishTurn(handle);
  assert.deepEqual(turnIndexes(), [4, 1, 2]);
});

// The fake handle's queryImpl never actually consumes `opts.prompt`
// (session.js's inputQueue) the way the real SDK does - so nothing here
// ever counts as "already waiting", and every pushInput() lands in
// `pending` and is listQueue()-visible, same as a real turn queued up
// behind a still-running one would be. Good enough to test the queue
// mutations in isolation without wiring a second fake consumer loop.
test('listQueue/removeQueued/reorderQueue/sendNow manage the visible input queue', async () => {
  const { handle, session, states } = startFakeSession();
  await initHandle(handle);

  const id1 = session.pushInput('first');
  const id2 = session.pushInput('second');
  const id3 = session.pushInput('third');
  assert.equal(session.listQueue().length, 3);
  assert.deepEqual(session.listQueue().map((e) => e.text), ['first', 'second', 'third']);

  // Drop the middle one - the other two keep their order, and this frees up
  // one pendingTurns slot even though no `result` will ever arrive for it.
  assert.equal(session.removeQueued(id2), true);
  assert.deepEqual(session.listQueue().map((e) => e.id), [id1, id3]);
  assert.equal(session.removeQueued('not-a-real-id'), false);

  // Reorder puts id3 ahead of id1.
  session.reorderQueue([id3, id1]);
  assert.deepEqual(session.listQueue().map((e) => e.id), [id3, id1]);

  // sendNow moves the target to the front (already there) and interrupts
  // whatever's running so the SDK's next pull grabs it.
  assert.equal(await session.sendNow(id1), true);
  assert.deepEqual(session.listQueue().map((e) => e.id), [id1, id3]);
  assert.equal(handle.interruptCalls, 1);

  assert.equal(await session.sendNow('not-a-real-id'), false);

  // Draining the queue via removeQueued eventually settles state back to
  // idle, same as every turn actually finishing would.
  session.removeQueued(id1);
  session.removeQueued(id3);
  assert.equal(states[states.length - 1], 'idle');
});

// Regression test for the "AskUserQuestion doesn't work at all" root cause:
// AUTO_ALLOW_MODES (acceptEdits, bypassPermissions, etc.) used to short-
// circuit every gated tool call, including this one, straight back to the
// model as `updatedInput: input` unmodified - which the tool reads as an
// empty `answers`, i.e. "the user did not answer the questions", with no
// human ever seeing the question. It must always reach onApprovalRequest
// instead, regardless of mode, same as it would in `default`/`plan`.
test('interrupt() calls the SDK handle without closing the input queue - pushInput still works after', async () => {
  const { handle, session, messages } = startConsumingSession();
  await initHandle(handle);

  await session.interrupt();
  assert.equal(handle.interruptCalls, 1);

  // close() is the one that calls inputQueue.close() - interrupt() must not,
  // or a pushInput() right after cancelling a turn would silently no-op
  // instead of starting the next one (see session.js's pushInput() comment
  // on what a closed queue does to a post-close call).
  session.pushInput('still works');
  assert.ok(messages.some((m) => m.turnIndex === 1 && m.message?.content === 'still works'));
});

// Regression test for the "Stop doesn't cancel queued turns" side-find: Stop
// (session.js's interrupt(), the client's Stop button) used to only abort
// the turn currently in flight, leaving anything queued behind it to still
// run right after - not the "stop everything now" a human clicking Stop
// actually expects (mirrors Grok CLI's Esc/Ctrl+C). It must drain the local
// queue too.
test('interrupt() (the Stop button) drains queued turns too, not just the in-flight one', async () => {
  // Needs the consuming fake, not startFakeSession's plain one: that fake
  // never reads opts.prompt at all, so nothing it drives is ever actually
  // "running" vs "queued" from the input queue's own perspective (see
  // fakeQueryHandle's own test-file comment) - this test specifically needs
  // that distinction to exist.
  const messages = [];
  const states = [];
  let handle;
  const session = startSession({
    cwd: '/tmp',
    queryImpl: (opts) => { handle = fakeQueryHandleConsuming(opts.prompt); return handle; },
    onMessage: (msg) => messages.push(msg),
    onStateChange: (s) => states.push(s),
    onError: () => {},
    onApprovalRequest: () => {},
  });
  await initHandle(handle);

  session.pushInput('running turn');
  const id2 = session.pushInput('queued turn');
  assert.equal(session.listQueue().length, 1);
  assert.deepEqual(session.listQueue().map((e) => e.id), [id2]);

  await session.interrupt();

  assert.equal(handle.interruptCalls, 1);
  assert.equal(session.listQueue().length, 0, 'the queued turn must be dropped, not left to run after the interrupt');

  // Only the running turn's own (now-interrupted) result should still be
  // able to affect state - the queued one was already dropped locally, no
  // result will ever come for it.
  handle.push({ type: 'result', subtype: 'success', num_turns: 0, is_error: true });
  await flush();
  assert.equal(states[states.length - 1], 'idle');
  assert.equal(messages.filter((m) => m.type === 'result').length, 1);
});

// Regression test: a turn interrupted early enough (before the model
// produced anything) can come back with num_turns:0, same as the priming
// sentinel. sentinelResolved (not pendingTurns) is what tells them apart.
test('a late result after forceIdle is marked stale and does not decrement a newly pushed turn', async () => {
  const messages = [];
  const states = [];
  let handle;
  const session = startSession({
    cwd: '/tmp',
    queryImpl: (opts) => { handle = fakeQueryHandleConsuming(opts.prompt); return handle; },
    onMessage: (msg) => messages.push(msg),
    onStateChange: (s) => states.push(s),
    onError: () => {},
    onApprovalRequest: () => {},
  });
  await initHandle(handle);

  session.pushInput('abandoned turn');
  await flush();
  assert.equal(states[states.length - 1], 'running');
  session.forceIdle();
  assert.equal(states[states.length - 1], 'idle');
  assert.equal(handle.interruptCalls, 1);

  const secondId = session.pushInput('new turn');
  await flush();
  assert.equal(typeof secondId, 'string');
  assert.equal(states[states.length - 1], 'running');

  handle.push({ type: 'result', subtype: 'success', num_turns: 1, result: 'late A' });
  await flush();
  const late = messages.filter((m) => m.type === 'result').at(-1);
  assert.equal(late._cockpitStale, true);
  assert.equal(states[states.length - 1], 'running', 'the new turn is still in flight');

  handle.push({ type: 'result', subtype: 'success', num_turns: 1, result: 'B' });
  await flush();
  const live = messages.filter((m) => m.type === 'result').at(-1);
  assert.equal(live._cockpitStale, undefined);
  assert.equal(states[states.length - 1], 'idle');
});

// forceIdle is last-resort unstick, same product as Stop for the local
// tail: those turns were never sent to the CLI, so drop them rather than
// releasing them into the SDK after abandoning the stuck head.
test('forceIdle drains queued turns and goes idle; a late head result is stale', async () => {
  const messages = [];
  const states = [];
  let handle;
  const session = startSession({
    cwd: '/tmp',
    queryImpl: (opts) => { handle = fakeQueryHandleConsuming(opts.prompt); return handle; },
    onMessage: (msg) => messages.push(msg),
    onStateChange: (s) => states.push(s),
    onError: () => {},
    onApprovalRequest: () => {},
  });
  await initHandle(handle);

  session.pushInput('stuck turn');
  await flush();
  const queuedId = session.pushInput('queued turn');
  await flush();
  assert.equal(session.listQueue().length, 1);
  assert.deepEqual(session.listQueue().map((e) => e.id), [queuedId]);

  session.forceIdle();
  assert.equal(session.listQueue().length, 0);
  assert.equal(states[states.length - 1], 'idle');
  assert.equal(session.debugSnapshot().pendingTurns, 0);

  handle.push({ type: 'result', subtype: 'success', num_turns: 1, result: 'late stuck-turn result' });
  await flush();
  const late = messages.filter((m) => m.type === 'result').at(-1);
  assert.equal(late._cockpitStale, true);
  assert.equal(states[states.length - 1], 'idle');
});

// Regression test for the 2026-08-25 stuck-spinner root cause: the real
// SDK's input pump re-enters next() the instant it finishes writing a value
// to the CLI's stdin - it does NOT wait for that turn's result - and the
// pinned SDK's own docs confirm the CLI coalesces multiple queued messages
// into a single turn/result when that happens. That silently stranded
// session.js's pendingTurns counter (and the spinner with it) one too high
// forever. The fix gates createInputQueue so a second tracked message is
// held locally until the first one's result arrives, instead of being
// handed to the pump immediately.
test('a second pushInput is held back from the CLI pump until the first turn results, so the CLI can never coalesce them', async () => {
  const messages = [];
  const states = [];
  let handle;
  const session = startSession({
    cwd: '/tmp',
    queryImpl: (opts) => { handle = fakeQueryHandleConsuming(opts.prompt); return handle; },
    onMessage: (msg) => messages.push(msg),
    onStateChange: (s) => states.push(s),
    onError: () => {},
    onApprovalRequest: () => {},
  });

  await initHandle(handle);

  // Only the untracked startup sentinel (empty content) should have reached
  // "the CLI" so far.
  const trackedDispatched = () => handle.dispatched.filter((m) => m.message?.content !== '');
  assert.equal(trackedDispatched().length, 0);

  session.pushInput('first');
  await flush();
  session.pushInput('second');
  await flush();

  // Without the gate, both would already be sitting in the CLI's own queue
  // here - exactly the state that let it coalesce them into one result.
  assert.equal(trackedDispatched().length, 1);
  assert.equal(trackedDispatched()[0].message.content, 'first');

  handle.push({ type: 'result', subtype: 'success', num_turns: 1, result: 'A' });
  await flush();

  // 'first' resolving is what releases 'second' to the pump - not before.
  assert.equal(trackedDispatched().length, 2);
  assert.equal(trackedDispatched()[1].message.content, 'second');
  assert.equal(states[states.length - 1], 'running', 'second turn is still in flight');

  handle.push({ type: 'result', subtype: 'success', num_turns: 1, result: 'B' });
  await flush();
  assert.equal(states[states.length - 1], 'idle');
});

// Regression test: bug report was "the queued message never disappears from
// the panel" - it DID start running (the assertions above already cover
// that dispatch), but nothing told onQueueChange, so a client watching the
// queue panel kept showing an entry that was no longer actually queued,
// with no way to tell that apart from one still genuinely waiting (Drop
// looks like it does nothing, because by the time it's clicked there really
// is nothing left in `pending` to remove).
test('a queued turn advancing via the normal result-pump path (not removeQueued) still broadcasts the shrunk queue', async () => {
  const queueSnapshots = [];
  let handle;
  const session = startSession({
    cwd: '/tmp',
    queryImpl: (opts) => { handle = fakeQueryHandleConsuming(opts.prompt); return handle; },
    onMessage: () => {},
    onStateChange: () => {},
    onError: () => {},
    onApprovalRequest: () => {},
    onQueueChange: (queue) => queueSnapshots.push(queue),
  });
  await initHandle(handle);

  session.pushInput('running turn');
  const queuedId = session.pushInput('queued turn');
  await flush();
  assert.deepEqual(queueSnapshots.at(-1).map((e) => e.id), [queuedId], 'push itself must broadcast the queued entry');

  handle.push({ type: 'result', subtype: 'success', num_turns: 1, result: 'A' });
  await flush();

  assert.equal(session.listQueue().length, 0, 'the queued turn has already been pumped out and is now running');
  assert.deepEqual(queueSnapshots.at(-1), [], 'onQueueChange must fire again once the result-pump advances the queue, not just on explicit drop/reorder/send-now');
});

// Regression test for the inverse side-find: the OLD sentinel check
// (`num_turns === 0 && pendingTurns === 0`) misread a delayed sentinel
// result as the real turn's own result the instant pendingTurns had already
// gone back to >0 elsewhere - here, simulated by pushing a real turn BEFORE
// the sentinel's own result arrives. That used to flip state to 'idle' (and
// forward the empty sentinel payload via onMessage) while the real turn was
// still genuinely running. `sentinelResolved` is identity-based, not a
// pendingTurns proxy, so it must still recognize and swallow the delayed
// sentinel result no matter what pendingTurns says by the time it shows up.
test('a delayed sentinel result is still swallowed even after a real turn is already pending', async () => {
  const { handle, session, messages, states } = startFakeSession();
  handle.push({ type: 'system', subtype: 'init', permissionMode: 'default', session_id: 's1' });
  await flush();

  session.pushInput('real turn');
  assert.equal(states[states.length - 1], 'running');

  // The sentinel's own result, arriving late - pendingTurns is already 1
  // here, not 0, which is exactly what defeated the old check.
  handle.push({ type: 'result', subtype: 'success', num_turns: 0 });
  await flush();
  assert.equal(states[states.length - 1], 'running', 'must not be mistaken for the real turn finishing');
  assert.equal(messages.filter((m) => m.type === 'result').length, 0);

  handle.push({ type: 'result', subtype: 'success', num_turns: 1, result: 'real' });
  await flush();
  assert.equal(states[states.length - 1], 'idle');
  assert.equal(messages.filter((m) => m.type === 'result').length, 1);
});

test('a real turn interrupted before producing anything (num_turns:0) still settles state back to idle', async () => {
  const { handle, session, messages, states } = startFakeSession();
  await initHandle(handle);

  session.pushInput('stop before you start');
  assert.equal(states[states.length - 1], 'running');

  handle.push({ type: 'result', subtype: 'error_during_execution', num_turns: 0, is_error: true });
  await flush();

  assert.equal(states[states.length - 1], 'idle');
  assert.ok(messages.some((m) => m.type === 'result' && m.num_turns === 0));
});

test('resolveApproval with alwaysAllow:true (legacy boolean) coerces to scope "session" and auto-allows the same tool for the rest of the session', async () => {
  const approvalRequests = [];
  const { session, getOptions } = startFakeSession({
    onApprovalRequest: (req) => approvalRequests.push(req),
  });

  const first = getOptions().canUseTool('Bash', { command: 'ls' }, {});
  assert.equal(approvalRequests.length, 1);
  const requestId = approvalRequests[0].requestId;

  assert.deepEqual(
    session.resolveApproval(requestId, { behavior: 'allow', updatedInput: { command: 'ls' }, alwaysAllow: true }),
    { resolved: true, toolName: 'Bash', scope: 'session' },
  );
  const firstResult = await first;
  // alwaysAllow must never reach the SDK as part of the real PermissionResult.
  assert.deepEqual(firstResult, { behavior: 'allow', updatedInput: { command: 'ls' } });

  // A second call for the SAME tool now resolves immediately - no second
  // onApprovalRequest - same as AUTO_ALLOW_MODES already does per-mode.
  const second = await getOptions().canUseTool('Bash', { command: 'pwd' }, {});
  assert.equal(approvalRequests.length, 1);
  assert.deepEqual(second, { behavior: 'allow', updatedInput: { command: 'pwd' } });

  // A DIFFERENT tool is unaffected - alwaysAllowTools is keyed per tool
  // name, not a blanket switch.
  const third = getOptions().canUseTool('Write', { path: 'x' }, {});
  assert.equal(approvalRequests.length, 2);
  const denyResult = session.resolveApproval(approvalRequests[1].requestId, { behavior: 'deny', message: 'no' });
  assert.deepEqual(denyResult, { resolved: true, toolName: 'Write', scope: null }); // deny never sets a scope, even if alwaysAllow were passed
  assert.deepEqual(await third, { behavior: 'deny', message: 'no' });
});

test('resolveApproval with alwaysAllow: "project" also auto-allows for the rest of the session (persistence is server.js\'s job, not session.js\'s)', async () => {
  const approvalRequests = [];
  const { session, getOptions } = startFakeSession({
    onApprovalRequest: (req) => approvalRequests.push(req),
  });

  const first = getOptions().canUseTool('Read', { file_path: 'x' }, {});
  const requestId = approvalRequests[0].requestId;
  const result = session.resolveApproval(requestId, { behavior: 'allow', updatedInput: { file_path: 'x' }, alwaysAllow: 'project' });
  assert.deepEqual(result, { resolved: true, toolName: 'Read', scope: 'project' });
  await first;

  const second = await getOptions().canUseTool('Read', { file_path: 'y' }, {});
  assert.equal(approvalRequests.length, 1); // still just the one prompt - project scope also takes immediate in-session effect
  assert.deepEqual(second, { behavior: 'allow', updatedInput: { file_path: 'y' } });
});

test('resolveApproval on an unknown/already-resolved requestId returns false', () => {
  const { session } = startFakeSession({ onApprovalRequest: () => {} });
  assert.equal(session.resolveApproval('nonexistent', { behavior: 'allow', alwaysAllow: 'session' }), false);
});

test('resolveApproval without alwaysAllow does not remember the decision past this one call', async () => {
  const approvalRequests = [];
  const { getOptions, session } = startFakeSession({
    onApprovalRequest: (req) => approvalRequests.push(req),
  });

  const first = getOptions().canUseTool('Bash', { command: 'ls' }, {});
  session.resolveApproval(approvalRequests[0].requestId, { behavior: 'allow', updatedInput: { command: 'ls' } });
  await first;

  getOptions().canUseTool('Bash', { command: 'pwd' }, {});
  assert.equal(approvalRequests.length, 2); // still asked again - no alwaysAllow, nothing remembered
});

test('AskUserQuestion always reaches onApprovalRequest, even in an auto-allow mode', () => {
  const approvalRequests = [];
  const { getOptions } = startFakeSession({
    permissionMode: 'acceptEdits',
    onApprovalRequest: (req) => approvalRequests.push(req),
  });

  // Deliberately not awaited: canUseTool's Promise executor calls
  // onApprovalRequest synchronously before its first await, and this
  // particular call is never resolved (nothing here plays the client's
  // resolveApproval role) - awaiting it would hang the test forever.
  getOptions().canUseTool('AskUserQuestion', { questions: [{ question: 'Which?' }] }, {});
  assert.equal(approvalRequests.length, 1);
  assert.equal(approvalRequests[0].toolName, 'AskUserQuestion');
});

test('a non-AskUserQuestion tool still auto-allows in an auto-allow mode (unchanged behavior)', async () => {
  const approvalRequests = [];
  const { getOptions } = startFakeSession({
    permissionMode: 'acceptEdits',
    onApprovalRequest: (req) => approvalRequests.push(req),
  });

  const result = await getOptions().canUseTool('Bash', { command: 'echo hi' }, {});
  assert.equal(approvalRequests.length, 0);
  assert.deepEqual(result, { behavior: 'allow', updatedInput: { command: 'echo hi' } });
});

// MCP "needs-auth" badge - session.js's onElicitation handler
// and the elicitation_complete system message that clears it.
test('onElicitation with mode "url" accepts, records the pending auth, and notifies onMcpAuthRequest', async () => {
  const mcpAuthRequests = [];
  const { session, getOptions } = startFakeSession({
    onMcpAuthRequest: (entry) => mcpAuthRequests.push(entry),
  });

  const result = await getOptions().onElicitation({
    serverName: 'github',
    message: 'Please authorize access',
    mode: 'url',
    url: 'https://example.com/oauth/authorize',
    elicitationId: 'elic-1',
  });

  assert.deepEqual(result, { action: 'accept' });
  assert.deepEqual(session.getMcpAuthPending(), [
    { name: 'github', url: 'https://example.com/oauth/authorize', message: 'Please authorize access' },
  ]);
  assert.equal(mcpAuthRequests.length, 1);
  assert.equal(mcpAuthRequests[0].serverName, 'github');
  assert.equal(mcpAuthRequests[0].url, 'https://example.com/oauth/authorize');
});

test('onElicitation declines mode "form" (and any request with no url) rather than hanging - no UI for arbitrary schema forms', async () => {
  const { session, getOptions } = startFakeSession();

  const formResult = await getOptions().onElicitation({
    serverName: 'github',
    message: 'Enter details',
    mode: 'form',
    requestedSchema: { type: 'object' },
  });
  const noUrlResult = await getOptions().onElicitation({
    serverName: 'other',
    message: 'no mode at all',
  });

  assert.deepEqual(formResult, { action: 'decline' });
  assert.deepEqual(noUrlResult, { action: 'decline' });
  assert.deepEqual(session.getMcpAuthPending(), []);
});

test('an elicitation_complete system message clears the matching pending auth and notifies onMcpAuthResolved', async () => {
  const mcpAuthResolved = [];
  const { handle, session, getOptions } = startFakeSession({
    onMcpAuthResolved: (name) => mcpAuthResolved.push(name),
  });

  await getOptions().onElicitation({
    serverName: 'github',
    mode: 'url',
    url: 'https://example.com/oauth/authorize',
    elicitationId: 'elic-1',
  });
  assert.equal(session.getMcpAuthPending().length, 1);

  handle.push({
    type: 'system',
    subtype: 'elicitation_complete',
    mcp_server_name: 'github',
    elicitation_id: 'elic-1',
    session_id: 'sid',
  });
  await flush();

  assert.deepEqual(session.getMcpAuthPending(), []);
  assert.deepEqual(mcpAuthResolved, ['github']);
});

const BASELINE_OPTION_KEYS = ['additionalDirectories', 'allowDangerouslySkipPermissions', 'canUseTool', 'cwd', 'effort', 'enableFileCheckpointing', 'env', 'hooks', 'model', 'onElicitation', 'permissionMode', 'resume', 'systemPrompt'];

test('sdkOptions passes whitelisted keys through to query options', () => {
  const { getOptions } = startFakeSession({
    sdkOptions: { additionalDirectories: ['/x', '/y'], maxTurns: 40, disallowedTools: ['Write'], settingSources: ['project'], strictMcpConfig: true, bogus: 1 },
  });
  assert.deepEqual(getOptions().additionalDirectories, ['/x', '/y']);
  assert.equal(getOptions().maxTurns, 40);
  assert.deepEqual(getOptions().disallowedTools, ['Write']);
  assert.deepEqual(getOptions().settingSources, ['project']);
  assert.equal(getOptions().strictMcpConfig, true);
  assert.equal('bogus' in getOptions(), false);
});

test('sdkOptions.appendSystemPrompt is appended after the cockpit append', () => {
  const { getOptions } = startFakeSession({ sdkOptions: { appendSystemPrompt: 'ROLE: planner' } });
  assert.ok(getOptions().systemPrompt.append.endsWith('\n\nROLE: planner'));
  assert.equal(getOptions().systemPrompt.preset, 'claude_code');
});

test('no sdkOptions leaves the query option keys exactly as before', () => {
  const { getOptions } = startFakeSession();
  assert.deepEqual(Object.keys(getOptions()).sort(), BASELINE_OPTION_KEYS);
});

test('sdkOptions.hooks adds events after the cockpit hooks without replacing the git guard', () => {
  const preCompact = async () => ({ continue: true });
  const extraBash = async () => ({ continue: true });
  const { getOptions } = startFakeSession({ sdkOptions: { hooks: { PreCompact: [{ hooks: [preCompact] }], PreToolUse: [{ matcher: 'Bash', hooks: [extraBash] }] } } });
  const { hooks } = getOptions();
  const own = startFakeSession().getOptions().hooks;
  assert.equal(hooks.PreCompact[0].hooks[0], preCompact);
  assert.equal(hooks.PreToolUse.length, own.PreToolUse.length + 1);
  assert.deepEqual(hooks.PreToolUse.slice(0, -1).map((entry) => entry.matcher), own.PreToolUse.map((entry) => entry.matcher), 'cockpit hooks stay first');
  assert.equal(hooks.PreToolUse.at(-1).hooks[0], extraBash);
  assert.equal(hooks.PostToolBatch.length, own.PostToolBatch.length);
  assert.equal('interceptEveryPermission' in getOptions(), false);
});

test('sdkOptions.interceptEveryPermission routes an auto-mode tool call to onApprovalRequest', () => {
  const approvalRequests = [];
  const { getOptions } = startFakeSession({ permissionMode: 'auto', sdkOptions: { interceptEveryPermission: true }, onApprovalRequest: (r) => approvalRequests.push(r) });
  getOptions().canUseTool('Bash', { command: 'curl x' }, {}); // never resolved here - do not await
  assert.equal(approvalRequests.length, 1);
  assert.equal(approvalRequests[0].toolName, 'Bash');
});

// Regression guard: passes before and after this task.
test('no sdkOptions keeps the cockpit hooks and auto-allow exactly as before', async () => {
  const { getOptions } = startFakeSession({ permissionMode: 'auto' });
  assert.deepEqual(Object.keys(getOptions().hooks), ['PostToolBatch', 'PreToolUse']);
  assert.deepEqual(getOptions().hooks.PreToolUse.map((entry) => entry.matcher), [undefined, 'Bash|PowerShell', 'Bash|PowerShell']);
  assert.deepEqual(await getOptions().canUseTool('Bash', { command: 'ls' }, {}), { behavior: 'allow', updatedInput: { command: 'ls' } });
});

test('hideBuiltinPeerTools disallows the CLI ListAgents/SendMessage; off leaves them alone; peers add the cockpit MCP server', () => {
  const off = startFakeSession().getOptions();
  assert.equal(off.disallowedTools, undefined);
  assert.equal(off.mcpServers, undefined);

  const on = startFakeSession({
    hideBuiltinPeerTools: true,
    peers: { listPeers: () => [], ask: async () => ({ ok: true, text: '' }) },
  }).getOptions();
  assert.deepEqual(on.disallowedTools, ['ListAgents', 'SendMessage']);
  assert.deepEqual(Object.keys(on.mcpServers), ['cockpit']);
});

test('sdkOptions.noPeers leaves out the cockpit MCP server, and worker disallowedTools add to the hidden peer tools', () => {
  const peers = { listPeers: () => [], ask: async () => ({ ok: true, text: '' }) };
  const worker = startFakeSession({ peers, hideBuiltinPeerTools: true, sdkOptions: { noPeers: true, disallowedTools: ['mcp__*'] } }).getOptions();
  assert.equal(worker.mcpServers, undefined);
  assert.deepEqual(worker.disallowedTools, ['ListAgents', 'SendMessage', 'mcp__*']);
  assert.equal('noPeers' in worker, false);
});

test('additionalDirectories from the server and from sdkOptions add up', () => {
  const opts = startFakeSession({ additionalDirectories: ['/a'], sdkOptions: { additionalDirectories: ['/b'] } }).getOptions();
  assert.deepEqual(opts.additionalDirectories, ['/a', '/b']);
});

// A fake handle that records mode switches, plus the hook callbacks the CLI
// would invoke around an auto-mode safety-check refusal.
async function startSafetySession(mode) {
  const approvals = [];
  const fake = startFakeSession({ permissionMode: mode, onApprovalRequest: (r) => approvals.push(r) });
  const modes = [];
  fake.handle.setPermissionMode = async (m) => { modes.push(m); };
  await initHandle(fake.handle);
  fake.handle.push({ type: 'system', subtype: 'status', permissionMode: mode });
  await flush();
  const runHooks = async (event, input) => {
    const outputs = [];
    for (const entry of fake.getOptions().hooks[event] || []) {
      if (entry.matcher) continue;
      for (const hook of entry.hooks) outputs.push(await hook(input));
    }
    return outputs;
  };
  return { ...fake, approvals, modes, runHooks };
}

const RM = { command: 'rm -rf "$D"/*', description: 'clean' };

async function refuseOnce({ handle, runHooks }) {
  await runHooks('PreToolUse', { tool_name: 'Bash', tool_input: RM, tool_use_id: 't1' });
  handle.push({ type: 'system', subtype: 'permission_denied', tool_name: 'Bash', tool_use_id: 't1', decision_reason_type: 'safetyCheck' });
  await flush();
  return runHooks('PostToolBatch', { tool_calls: [{ tool_use_id: 't1' }] });
}

test('a safety-check ask reaches the operator even in bypassPermissions', async () => {
  const { approvals, getOptions } = await startSafetySession('bypassPermissions');
  getOptions().canUseTool('Bash', RM, { decisionReasonType: 'safetyCheck', decisionReason: 'Dangerous rm', toolUseID: 't1' });
  assert.equal(approvals.length, 1);
  assert.match(approvals[0].title, /Dangerous rm/);
  assert.equal(approvals[0].safetyCheck, true);
});

test('an auto-mode safety refusal is re-issued and then asked, untimed, with auto restored', async () => {
  const ctx = await startSafetySession('auto');
  const outputs = await refuseOnce(ctx);
  assert.match(outputs[0]?.hookSpecificOutput?.additionalContext || '', /Re-issue/);
  assert.deepEqual(ctx.modes, []);

  await ctx.runHooks('PreToolUse', { tool_name: 'Bash', tool_input: { ...RM, description: 'again' }, tool_use_id: 't2' });
  assert.deepEqual(ctx.modes, ['default']);
  // The CLI echoes the temporary switch; it must not become the session mode.
  ctx.handle.push({ type: 'system', subtype: 'status', permissionMode: 'default' });
  await flush();
  assert.equal(ctx.session.getMode(), 'auto');

  // A concurrent call evaluated while downgraded must not skip the classifier.
  ctx.getOptions().canUseTool('Write', { path: 'x' }, { toolUseID: 'other' });
  assert.equal(ctx.approvals.length, 1);

  ctx.getOptions().canUseTool('Bash', RM, { decisionReasonType: 'safetyCheck', toolUseID: 't2' });
  assert.equal(ctx.approvals.length, 2);
  await flush();
  assert.deepEqual(ctx.modes, ['default', 'auto']);
});

async function refuseCall({ handle, runHooks }, id, command, { batch = true } = {}) {
  await runHooks('PreToolUse', { tool_name: 'Bash', tool_input: { command }, tool_use_id: id });
  handle.push({ type: 'system', subtype: 'permission_denied', tool_name: 'Bash', tool_use_id: id, decision_reason_type: 'safetyCheck' });
  await flush();
  if (!batch) return null;
  const outputs = await runHooks('PostToolBatch', { tool_calls: [{ tool_use_id: id }] });
  return outputs[0]?.hookSpecificOutput;
}

test('a note owed by an interrupted batch is not attached to a later, unrelated batch', async () => {
  const ctx = await startSafetySession('auto');
  await refuseCall(ctx, 't1', 'rm -rf a', { batch: false });
  const outputs = await ctx.runHooks('PostToolBatch', { tool_calls: [{ tool_use_id: 't9' }] });
  assert.equal(outputs[0]?.hookSpecificOutput, undefined);
});

test('retry notes are capped per turn, even when each refused call differs', async () => {
  const ctx = await startSafetySession('auto');
  const notes = [];
  for (let i = 0; i < 5; i += 1) notes.push(Boolean(await refuseCall(ctx, `t${i}`, `rm -rf v${i}`)));
  assert.deepEqual(notes, [true, true, true, false, false]);
  ctx.handle.push({ type: 'result', num_turns: 1 });
  await flush();
  assert.ok(await refuseCall(ctx, 'next', 'rm -rf next'));
});

test('a failed switch to default does not leave the session treated as downgraded', async () => {
  const ctx = await startSafetySession('auto');
  await refuseOnce(ctx);
  ctx.handle.setPermissionMode = async () => { throw new Error('nope'); };
  await assert.rejects(() => ctx.runHooks('PreToolUse', { tool_name: 'Bash', tool_input: RM, tool_use_id: 't2' }));
  ctx.session.resolveApproval('none', {});
  ctx.handle.push({ type: 'system', subtype: 'status', permissionMode: 'plan' });
  await flush();
  assert.equal(ctx.session.getMode(), 'plan');
});

test('a safety check nested in a compound command reaches the operator too', async () => {
  const { approvals, getOptions } = await startSafetySession('bypassPermissions');
  getOptions().canUseTool('Bash', RM, { decisionReasonType: 'subcommandResults', decisionReason: 'Dangerous rm', toolUseID: 't1' });
  assert.equal(approvals.length, 1);
  getOptions().canUseTool('Bash', RM, { decisionReasonType: 'subcommandResults', toolUseID: 't2' });
  assert.equal(approvals.length, 1);
});

test('auto is restored after the batch if the re-issued command never asks, and the note is not repeated', async () => {
  const ctx = await startSafetySession('auto');
  await refuseOnce(ctx);
  const again = await refuseOnce(ctx);
  assert.deepEqual(ctx.modes, ['default', 'auto']);
  assert.equal(again[0]?.hookSpecificOutput, undefined);
});


test('close() calls handle.close() and denies/clears pending approvals; for-await finally also clears pending approvals', async () => {
  const approvals = [];
  const { handle, session, getOptions } = startFakeSession({
    onApprovalRequest: (req) => approvals.push(req),
  });
  let handleClosed = 0;
  handle.close = () => { handleClosed += 1; };

  const pendingOnClose = getOptions().canUseTool('Bash', { command: 'ls' }, {});
  assert.equal(approvals.length, 1);
  session.close();

  assert.equal(handleClosed, 1);
  assert.equal((await pendingOnClose).behavior, 'deny');
  assert.equal(session.resolveApproval(approvals[0].requestId, { behavior: 'allow' }), false);

  const approvals2 = [];
  let handle2;
  let opts2;
  const session2 = startSession({
    cwd: '/tmp',
    queryImpl: (opts) => {
      opts2 = opts.options;
      let finishStream;
      const donePromise = new Promise((r) => { finishStream = r; });
      handle2 = {
        interrupt: async () => {},
        setPermissionMode: async () => {},
        endStream: finishStream,
        [Symbol.asyncIterator]() {
          return {
            async next() {
              await donePromise;
              return { value: undefined, done: true };
            },
          };
        },
      };
      return handle2;
    },
    onMessage: () => {},
    onStateChange: () => {},
    onError: () => {},
    onApprovalRequest: (req) => approvals2.push(req),
  });
  const pendingOnStreamEnd = opts2.canUseTool('Bash', { command: 'pwd' }, {});
  assert.equal(approvals2.length, 1);
  handle2.endStream();
  await flush();
  assert.equal((await pendingOnStreamEnd).behavior, 'deny');
  assert.equal(session2.resolveApproval(approvals2[0].requestId, { behavior: 'allow' }), false);
});

test('canUseTool denies cleanly and clears pendingApprovals when onApprovalRequest throws', async () => {
  let capturedRequestId;
  const { session, getOptions } = startFakeSession({
    onApprovalRequest: (req) => {
      capturedRequestId = req.requestId;
      throw new Error('broadcast failed');
    },
  });

  const decision = await getOptions().canUseTool('Bash', { command: 'rm -rf x' }, {});
  assert.equal(decision.behavior, 'deny');
  assert.equal(session.resolveApproval(capturedRequestId, { behavior: 'allow' }), false);
});

test('stale result after forceIdle does not advance a newly queued turn ahead of a live in-flight turn', async () => {
  const messages = [];
  const states = [];
  let handle;
  const session = startSession({
    cwd: '/tmp',
    queryImpl: (opts) => { handle = fakeQueryHandleConsuming(opts.prompt); return handle; },
    onMessage: (msg) => messages.push(msg),
    onStateChange: (s) => states.push(s),
    onError: () => {},
    onApprovalRequest: () => {},
  });
  await initHandle(handle);

  session.pushInput('turn 1');
  await flush();
  session.forceIdle();

  const turn2Id = session.pushInput('turn 2');
  const turn3Id = session.pushInput('turn 3');
  await flush();

  const trackedDispatched = () => handle.dispatched.filter((m) => m.message?.content !== '');
  assert.deepEqual(trackedDispatched().map((m) => m.message.content), ['turn 1', 'turn 2']);
  assert.deepEqual(session.listQueue().map((e) => e.id), [turn3Id]);

  // Late stale result for turn 1 arrives while turn 2 is running and turn 3 is queued.
  handle.push({ type: 'result', subtype: 'success', num_turns: 1, result: 'late 1' });
  await flush();

  assert.deepEqual(trackedDispatched().map((m) => m.message.content), ['turn 1', 'turn 2']);
  assert.deepEqual(session.listQueue().map((e) => e.id), [turn3Id]);
  assert.equal(states[states.length - 1], 'running');

  // Now turn 2 completes -> turn 3 is released and stamped with turn2Id then turn3Id.
  handle.push({ type: 'result', subtype: 'success', num_turns: 1, result: 'live 2' });
  await flush();
  assert.deepEqual(trackedDispatched().map((m) => m.message.content), ['turn 1', 'turn 2', 'turn 3']);
  assert.equal(session.listQueue().length, 0);

  handle.push({ type: 'result', subtype: 'success', num_turns: 1, result: 'live 3' });
  await flush();
  const resultMsgs = messages.filter((m) => m.type === 'result');
  assert.equal(resultMsgs[1]._cockpitQueueId, turn2Id);
  assert.equal(resultMsgs[2]._cockpitQueueId, turn3Id);
  assert.equal(states[states.length - 1], 'idle');
});

test('sendNow before sentinelResolved keeps resultEpoch order aligned with inputQueue', async () => {
  const messages = [];
  let handle;
  const session = startSession({
    cwd: '/tmp',
    queryImpl: (opts) => { handle = fakeQueryHandleConsuming(opts.prompt); return handle; },
    onMessage: (msg) => messages.push(msg),
    onStateChange: () => {},
    onError: () => {},
    onApprovalRequest: () => {},
  });
  handle.push({ type: 'system', subtype: 'init', permissionMode: 'default', session_id: 's1' });
  await flush();

  // Sentinel has NOT resolved yet: both turns stay queued behind the sentinel.
  const idA = session.pushInput('turn A');
  const idB = session.pushInput('turn B');
  assert.deepEqual(session.listQueue().map((e) => e.id), [idA, idB]);

  assert.equal(await session.sendNow(idB), true);
  assert.deepEqual(session.listQueue().map((e) => e.id), [idB, idA]);
  assert.deepEqual(session.turns.pendingQueueIds(), [idB, idA]);

  // Sentinel resolves -> dispatches B first, then A.
  handle.push({ type: 'result', subtype: 'success', num_turns: 0 });
  await flush();
  const trackedDispatched = () => handle.dispatched.filter((m) => m.message?.content !== '');
  assert.deepEqual(trackedDispatched().map((m) => m.message.content), ['turn B']);

  await finishTurn(handle);
  assert.deepEqual(trackedDispatched().map((m) => m.message.content), ['turn B', 'turn A']);
  await finishTurn(handle);

  const results = messages.filter((m) => m.type === 'result');
  assert.equal(results[0]._cockpitQueueId, idB);
  assert.equal(results[1]._cockpitQueueId, idA);
});

test('parallel safety-recheck calls in the same batch stay downgraded until all re-issued calls are checked', async () => {
  const ctx = await startSafetySession('auto');
  await ctx.runHooks('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'rm -rf a' }, tool_use_id: 't1' });
  await ctx.runHooks('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'rm -rf b' }, tool_use_id: 't2' });
  ctx.handle.push({ type: 'system', subtype: 'permission_denied', tool_name: 'Bash', tool_use_id: 't1', decision_reason_type: 'safetyCheck' });
  ctx.handle.push({ type: 'system', subtype: 'permission_denied', tool_name: 'Bash', tool_use_id: 't2', decision_reason_type: 'safetyCheck' });
  await flush();
  await ctx.runHooks('PostToolBatch', { tool_calls: [{ tool_use_id: 't1' }, { tool_use_id: 't2' }] });

  // Both calls are re-issued in parallel in the next batch.
  await ctx.runHooks('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'rm -rf a' }, tool_use_id: 't1_retry' });
  await ctx.runHooks('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'rm -rf b' }, tool_use_id: 't2_retry' });
  assert.deepEqual(ctx.modes, ['default', 'default']);

  // Checking the first re-issued call must NOT restore 'auto' while t2_retry is still pending.
  ctx.getOptions().canUseTool('Bash', { command: 'rm -rf a' }, { decisionReasonType: 'safetyCheck', toolUseID: 't1_retry' });
  await flush();
  assert.deepEqual(ctx.modes, ['default', 'default']);
  assert.equal(ctx.approvals.length, 1);

  // Checking the second re-issued call drains the last downgraded id and restores 'auto'.
  ctx.getOptions().canUseTool('Bash', { command: 'rm -rf b' }, { decisionReasonType: 'safetyCheck', toolUseID: 't2_retry' });
  await flush();
  assert.deepEqual(ctx.modes, ['default', 'default', 'auto']);
  assert.equal(ctx.approvals.length, 2);
});

test('createSafetyRecheck clears per-turn maps in endTurn() and bounds the refused set', async () => {
  const switched = [];
  const recheck = createSafetyRecheck({
    getMode: () => 'auto',
    setCliMode: async (m) => { switched.push(m); },
    onRestoreError: () => {},
  });

  // endTurn() clears `calls` and `owedNotes`, so a stale noteDenied/postToolBatch cannot fire afterwards.
  await recheck.preToolUse({ tool_name: 'Bash', tool_input: { command: 'rm -rf x' }, tool_use_id: 't1' });
  recheck.noteDenied({ decision_reason_type: 'safetyCheck', tool_use_id: 't1' });
  await recheck.endTurn();
  const batchAfterEnd = await recheck.postToolBatch({ tool_calls: [{ tool_use_id: 't1' }] });
  assert.equal(batchAfterEnd.hookSpecificOutput, undefined);

  // Refuse 205 distinct commands: the earliest 5 should be evicted when the 200-entry cap is hit.
  for (let i = 0; i < 205; i += 1) {
    const id = `id-${i}`;
    await recheck.preToolUse({ tool_name: 'Bash', tool_input: { command: `rm -rf f-${i}` }, tool_use_id: id });
    recheck.noteDenied({ decision_reason_type: 'safetyCheck', tool_use_id: id });
    await recheck.postToolBatch({ tool_calls: [{ tool_use_id: id }] });
  }
  assert.deepEqual(switched, []);

  // Oldest evicted command does not trigger a downgrade; newest retained command still does.
  await recheck.preToolUse({ tool_name: 'Bash', tool_input: { command: 'rm -rf f-0' }, tool_use_id: 'retry-old' });
  assert.equal(recheck.isDowngraded(), false);
  await recheck.preToolUse({ tool_name: 'Bash', tool_input: { command: 'rm -rf f-204' }, tool_use_id: 'retry-new' });
  assert.equal(recheck.isDowngraded(), true);
  assert.deepEqual(switched, ['default']);
});
