// Long-lived Grok session via `grok agent stdio` (ACP). Same handle shape
// as session.js so the registry can treat both providers the same.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { spawnGrokAgent, killGrokProcess } from './grok-acp.js';
import { grokBillingToPanel } from './grok-rate-limits.js';
import { acpUpdateToMessages, turnResultMessage, pickPermissionOption, grokPermissionAction } from './grok-messages.js';
import { createGrokExtensions } from './grok-extensions.js';
import { evaluateGitGuardCommand, guardDeniedMessage, shellCommandFromToolInput } from './git-commit-guard.js';
import { createResultEpochTracker } from './result-epoch.js';
import { getChildTracker } from './child-tracker.js';
import { rootFolderGuard } from './root-folder-guard.js';
import { commandDenial, commandConfirmation } from './command-rules.js';
import { pullGuardDenial, blockedCommandMessage } from './git-pull-guard.js';
import { createGrokTerminalOutput } from './grok-terminal-output.js';

// Read at load rather than hardcoded: a "keep in sync" comment here drifted
// silently for two releases before anyone noticed.
const PACKAGE_VERSION = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version;
// Identifies the product, not the npm package: 'claude-prompt-cockpit' predates
// Grok and Codex and read as the wrong tool in an ACP trace.
const CLIENT_INFO = { name: 'prompt-cockpit', version: PACKAGE_VERSION };

// Fork copies the parent onto disk; the child is not loaded in the parent
// agent process (`_x.ai/rewind/points` on the new id returns Resource not
// found). Rewind the child in a short-lived ACP connection so
// fetchGrokSessionHistory sees the truncated transcript before the new
// cockpit row is created.
export async function rewindGrokSession({
  cwd,
  sessionId,
  promptIndex,
  connectImpl = spawnGrokAgent,
}) {
  if (!sessionId) throw new Error('grok session id required');
  const connection = connectImpl({ cwd });
  const onProcError = (err) => connection.client.rejectAll(err);
  const onProcExit = (code) => {
    const detail = connection.getStderr?.();
    connection.client.rejectAll(new Error(`grok agent exited ${code}${detail ? `: ${detail}` : ''}`));
  };
  connection.proc?.on?.('error', onProcError);
  connection.proc?.on?.('exit', onProcExit);
  try {
    await connection.client.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: CLIENT_INFO,
    });
    await connection.client.request('session/load', { sessionId, cwd, mcpServers: [] });
    return await connection.client.request('_x.ai/rewind/execute', {
      sessionId,
      target_prompt_index: promptIndex,
    });
  } finally {
    connection.proc?.off?.('error', onProcError);
    connection.proc?.off?.('exit', onProcExit);
    connection.client.rejectAll(new Error('rewind helper closed'));
    try {
      killGrokProcess(connection.proc);
    } catch {
      // already dead
    }
  }
}

// ACP session/new + session/load `mcpServers` entry for the cockpit HTTP MCP
// endpoint. Additive: Grok merges it with the user's own configured servers.
// ACP's McpServerHttp has no per-tool timeout field, so none is set.
export function cockpitMcpServers(cockpitMcp) {
  if (!cockpitMcp) return [];
  return [
    {
      type: 'http',
      name: 'cockpit',
      url: cockpitMcp.url,
      headers: [{ name: 'Authorization', value: `Bearer ${cockpitMcp.token}` }],
    },
  ];
}

function unsupported(name) {
  return async () => {
    throw new Error(`${name} is not supported on grok sessions yet`);
  };
}

function isSessionUpdateNotification(method) {
  return method === 'session/update'
    || method === 'x.ai/session/update'
    || method === '_x.ai/session/update'
    // Live stdio stamps turn_completed here (confirmed against a real
    // grok agent stdio dump). updates.jsonl rewrites the same event as
    // `_x.ai/session/update`, which is why history already worked and
    // the live stats strip did not.
    || method === 'x.ai/session_notification'
    || method === '_x.ai/session_notification';
}

function modelFromTurn(update, fallback, paramsMeta) {
  const keys = update?.usage?.modelUsage && typeof update.usage.modelUsage === 'object'
    ? Object.keys(update.usage.modelUsage)
    : [];
  return keys[0] || update?._meta?.modelId || paramsMeta?.modelId || fallback || null;
}

/**
 * Start a Grok session. Returns the same handle as startSession():
 * pushInput, close, interrupt, setMode, resolveApproval, getMode, query.
 */
export function startGrokSession({
  cwd,
  resume,
  model,
  effort,
  permissionMode,
  turnIndexOffset = 0,
  onMessage,
  onTerminalOutput,
  onStateChange,
  onError,
  onApprovalRequest,
  onApprovalResolved,
  onQueueChange,
  connectImpl = spawnGrokAgent,
  grokExtensionsImpl,
  rewindExistingImpl = rewindGrokSession,
  cockpitMcp,
}) {
  const grokExtensions = grokExtensionsImpl || createGrokExtensions({ cwd });
  let currentMode = permissionMode || 'default';
  let currentEffort = effort || null;
  let availableModels = [];
  let sessionId = resume || null;
  let turnCounter = turnIndexOffset;
  let pendingTurns = 0;
  let closed = false;
  let connection = null;
  const tracker = getChildTracker();
  let trackedPid = null;
  // Idempotent: the agent dying on its own and an explicit close() both land
  // here, in either order. Whichever is first drops the pid, so the second
  // cannot decrement a ref count a second time - and an agent that exits by
  // itself no longer leaves a stale entry in runtime.json for the rest of the
  // cockpit's life.
  function releaseTracked() {
    if (trackedPid == null) return;
    const pid = trackedPid;
    trackedPid = null;
    tracker.release({ pid }).catch(() => {});
  }
  const pendingApprovals = new Map();
  let approvalSeq = 0;
  let promptTail = Promise.resolve();
  let promptInFlight = false;
  // Last text accepted by pushInput that has not yet finished its
  // session/prompt. Used to drop a duplicate Enter while that turn is
  // still queued or running - mid-turn that minted two promptIndexes
  // for one message (promptIndex 2 and 3, same body, ~4s apart).
  let openPromptText = null;
  // queueId -> text for a turn pushInput() has minted but runPrompt()
  // hasn't started yet (i.e. queued behind promptTail, not the one
  // currently in flight - removed the instant its own runPrompt begins,
  // same "shift on start" convention createInputQueue and
  // codex-session.js's pending array use). Backs listQueue().
  const queuedEntries = new Map();
  const resultEpoch = createResultEpochTracker();
  const terminal = onTerminalOutput && createGrokTerminalOutput(onTerminalOutput);
  // A turn's bill can arrive twice: `_x.ai/session_notification`
  // (turn_completed) during the prompt, and again on the prompt result's
  // `_meta.usage`. Count it once.
  let billedThisTurn = false;

  let resolveReady;
  let rejectReady;
  const ready = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  ready.catch(() => {}); // onError already reports this; don't leak a rejection if nobody is waiting to prompt

  function emitQueueChange() {
    onQueueChange?.(listQueue());
  }

  function cancelPendingApprovals() {
    for (const [requestId, pending] of pendingApprovals.entries()) {
      pending.resolve({ outcome: { outcome: 'cancelled' } });
      onApprovalResolved?.(requestId);
    }
    pendingApprovals.clear();
  }

  function enqueueApproval(requestId, options, payload) {
    if (closed || !onApprovalRequest) {
      return Promise.resolve({ outcome: { outcome: 'cancelled' } });
    }
    return new Promise((resolve) => {
      const existing = pendingApprovals.get(requestId);
      if (existing) {
        existing.resolve({ outcome: { outcome: 'cancelled' } });
        onApprovalResolved?.(requestId);
      }
      pendingApprovals.set(requestId, { resolve, options });
      onApprovalRequest({ requestId, ...payload });
    });
  }

  onStateChange('starting');

  (async () => {
    try {
      connection = connectImpl({ cwd, model, effort: currentEffort });
      // grok-acp.js's killGrokProcess only runs on an explicit close, so a
      // Ctrl-C or crash used to leave the paid agent running. Recording the pid
      // here is what lets shutdown() and the next start's orphan reaper find it.
      trackedPid = connection.proc?.pid ?? null;
      // Not awaited, and retain() itself never blocks on the start-time probe -
      // see child-tracker.js. Session start must not wait on PowerShell.
      if (trackedPid != null) tracker.retain({ pid: trackedPid, provider: 'grok', command: connection.command }).catch(() => {});
      const { client, proc } = connection;

      function fail(err) {
        if (closed) return;
        closed = true;
        rejectReady(err);
        cancelPendingApprovals();
        client.rejectAll(err);
        try {
          killGrokProcess(proc);
        } catch {
          // already dead
        }
        onStateChange('error');
        onError(err);
      }

      proc?.on('exit', (code) => {
        // fail() sets closed, which makes the later close() early-return - so
        // without releasing here the entry outlived the process it describes.
        releaseTracked();
        fail(new Error(`grok agent exited ${code}${connection.getStderr?.() ? `: ${connection.getStderr()}` : ''}`));
      });
      proc?.on('error', (err) => {
        releaseTracked();
        fail(err);
      });

      client.onNotification((method, params) => {
        const update = params.update || (params.sessionUpdate ? params : null);
        if (!update) return;
        // Chunks (text/tools) arrive as session/update. The live bill does
        // not: grok agent stdio stamps turn_completed on
        // `_x.ai/session_notification`. The on-disk updates.jsonl rewrites
        // that same event as `_x.ai/session/update`. Accept both.
        if (!isSessionUpdateNotification(method)) return;
        if (promptInFlight) terminal?.update(update, turnCounter);
        // Claude never streams the prompt back (session.js local-echoes it).
        // Grok emits user_message_chunk for the same turn pushInput already
        // echoed - forwarding it paints a duplicate "You" bubble. History
        // still reads the chunk from disk via grok-history.js; this is
        // live-only.
        if (update.sessionUpdate === 'user_message_chunk') return;
        const turnModel = update.sessionUpdate === 'turn_completed'
          ? modelFromTurn(update, model, params._meta)
          : (update._meta?.modelId || model);
        for (const message of acpUpdateToMessages(update, sessionId, { model: turnModel })) {
          if (message.message && message.message.usage) {
            if (billedThisTurn) continue;
            billedThisTurn = true;
          }
          resultEpoch.stamp(message);
          onMessage(message);
        }
      });

      client.onRequest('session/request_permission', (params) => handlePermission(params));

      await client.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: CLIENT_INFO,
      });

      if (resume) {
        const loaded = await client.request('session/load', { sessionId: resume, cwd, mcpServers: cockpitMcpServers(cockpitMcp) });
        sessionId = resume;
        applyModelCatalog(loaded);
      } else {
        const created = await client.request('session/new', { cwd, mcpServers: cockpitMcpServers(cockpitMcp) });
        sessionId = created && created.sessionId ? created.sessionId : sessionId;
        applyModelCatalog(created);
      }

      if (closed) return;
      onMessage({
        type: 'system',
        subtype: 'init',
        session_id: sessionId,
        model: model || null,
        cwd,
        permissionMode: currentMode,
      });
      onStateChange(pendingTurns > 0 ? 'running' : 'idle');
      resolveReady();
    } catch (err) {
      rejectReady(err);
      if (closed) return;
      closed = true;
      cancelPendingApprovals();
      try {
        killGrokProcess(connection?.proc);
      } catch {
        // already dead
      }
      onStateChange('error');
      onError(err);
    }
  })();

  function applyModelCatalog(payload) {
    const models = payload && payload.models;
    if (!models) return;
    if (Array.isArray(models.availableModels)) availableModels = models.availableModels;
    if (models.currentModelId) model = models.currentModelId;
  }

  async function tryAcp(methods, params) {
    let lastErr;
    for (const method of methods) {
      try {
        return await connection.client.request(method, params);
      } catch (err) {
        lastErr = err;
        const msg = String((err && err.message) || err);
        if (!/not found|Invalid params/i.test(msg)) throw err;
      }
    }
    throw lastErr || new Error('ACP method failed');
  }

  async function handlePermission(params) {
    const toolCall = params.toolCall || {};
    const options = params.options || [];
    const command = shellCommandFromToolInput(toolCall.rawInput) || shellCommandFromToolInput(toolCall);
    const commandTool = toolCall.kind === 'execute'
      || [toolCall.toolName, toolCall.name].some((n) => /^(bash|shell|exec|command|terminal|run_terminal_command|powershell)$/i.test(n || ''))
      || Boolean(command);
    if (commandTool && command) {
      const rootDenial = await rootFolderGuard(command, toolCall.rawInput?.cwd || cwd);
      if (rootDenial) {
        onMessage({ ...guardDeniedMessage(sessionId, rootDenial), decision_reason: rootDenial });
        const optionId = pickPermissionOption(options, false);
        return { outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } };
      }
    }
    const blocked = commandTool && command ? await commandDenial(command) : null;
    if (blocked) {
      onMessage({ ...guardDeniedMessage(sessionId, blocked), decision_reason: blocked });
      const optionId = pickPermissionOption(options, false);
      return { outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } };
    }
    const pullDenial = commandTool && command ? await pullGuardDenial(command) : null;
    if (pullDenial) {
      onMessage({ ...blockedCommandMessage(command, pullDenial), session_id: sessionId });
      const optionId = pickPermissionOption(options, false);
      return { outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } };
    }
    if (commandTool && command) {
      let guardResult;
      try {
        const commandCwd = typeof toolCall.rawInput?.cwd === 'string' ? toolCall.rawInput.cwd : cwd;
        guardResult = await evaluateGitGuardCommand(command, commandCwd);
      } catch (err) {
        guardResult = { blocked: true, reason: `Cockpit could not read its git guard settings: ${err.message || err}` };
      }
      if (guardResult.blocked) {
        onMessage(guardDeniedMessage(sessionId, guardResult.reason));
        const optionId = pickPermissionOption(options, false);
        return { outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } };
      }
    }
    const confirmation = commandTool && command ? await commandConfirmation(command, toolCall.rawInput?.cwd || cwd) : null;
    if (confirmation) {
      const { denial: _refusal, ...prompt } = confirmation;
      approvalSeq += 1;
      const requestId = toolCall.toolCallId || `git-push-${approvalSeq}`;
      return enqueueApproval(requestId, options, {
        approvalKind: 'git-push',
        ...prompt,
        input: { command, cwd: toolCall.rawInput?.cwd || cwd },
      });
    }
    const action = grokPermissionAction(currentMode, toolCall);
    if (action === 'allow' || action === 'deny') {
      const optionId = pickPermissionOption(options, action === 'allow');
      return { outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } };
    }
    approvalSeq += 1;
    const requestId = toolCall.toolCallId || `perm-${approvalSeq}`;
    return enqueueApproval(requestId, options, {
      toolName: toolCall.toolName || toolCall.name || toolCall.title || 'tool',
      input: toolCall.rawInput || toolCall,
      title: toolCall.title,
      displayName: toolCall.toolName || toolCall.name || toolCall.title,
    });
  }

  function emitUsageFromPromptResult(result) {
    if (billedThisTurn || !result || !result._meta || !result._meta.usage) return;
    const resultModel = modelFromTurn({ usage: result._meta.usage, _meta: result._meta }, model);
    for (const message of acpUpdateToMessages({
      sessionUpdate: 'turn_completed',
      usage: result._meta.usage,
    }, sessionId, { model: resultModel })) {
      if (message.message && message.message.usage) billedThisTurn = true;
      resultEpoch.stamp(message);
      onMessage(message);
    }
  }

  async function runPrompt(text, meta) {
    await ready;
    // No longer "queued" the instant it actually starts - same convention
    // as codex-session.js's pending.shift() and session.js's
    // createInputQueue's pump(), both of which drop an entry from their own
    // queue the moment it stops waiting and starts running.
    if (queuedEntries.delete(meta.queueId)) emitQueueChange();
    let didConsume = false;
    const consume = () => {
      if (didConsume) return { meta: null, stale: false };
      didConsume = true;
      return resultEpoch.consume(meta);
    };
    // Abandoned before it started (interrupt/forceIdle while this was
    // queued on promptTail): do not send session/prompt, but still consume
    // so a later live turn's result cannot FIFO-match this slot.
    if (closed || !connection || meta.epoch !== resultEpoch.epoch) {
      consume();
      return;
    }
    // Echoed here, not in pushInput: a waiting prompt joins the transcript
    // (and takes a turn number) only once it is about to be sent.
    turnCounter += 1;
    onMessage({
      type: 'user',
      message: { role: 'user', content: text },
      parent_tool_use_id: null,
      turnIndex: turnCounter,
      queueId: meta.queueId,
      _cockpitEpoch: meta.epoch,
      _cockpitQueueId: meta.queueId,
    });
    promptInFlight = true;
    billedThisTurn = false;
    let terminalStatus = 'failed';
    try {
      const result = await connection.client.request('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text }],
      });
      // Live stdio also stamps the bill on session/prompt's `_meta.usage`
      // (confirmed against a real result). Used only when the
      // turn_completed notification was missing, so a method-name change
      // cannot zero the stats strip again.
      emitUsageFromPromptResult(result);
      const consumed = consume();
      const stopReason = (result && result.stopReason) || 'end_turn';
      terminalStatus = stopReason === 'end_turn' ? 'finished' : stopReason;
      const message = turnResultMessage(sessionId, stopReason);
      resultEpoch.applyResultStamp(message, consumed);
      if (consumed.stale) {
        onMessage(message);
        return;
      }
      pendingTurns = Math.max(0, pendingTurns - 1);
      if (openPromptText === text && pendingTurns === 0) openPromptText = null;
      onMessage(message);
      onStateChange(pendingTurns > 0 ? 'running' : 'idle');
    } catch (err) {
      consume();
      throw err;
    } finally {
      terminal?.finishTurn(turnCounter, terminalStatus);
      promptInFlight = false;
    }
  }

  function pushInput(text) {
    // `null` means nothing was enqueued - no result will ever come for
    // this call. session-registry.js's pushTurn checks for this exact
    // sentinel to decide whether to register a delegation tag for the
    // turn. Success returns a queueId so registry matching isn't
    // positional-only.
    if (closed) return null;
    // Same body already queued or running: a second Enter (or Grok treating
    // mid-turn session/prompt as queue+send-now plus our chained retry)
    // must not mint another user turn.
    if (openPromptText === text && pendingTurns > 0) return null;
    const queueId = randomUUID();
    const meta = resultEpoch.push(queueId);
    queuedEntries.set(queueId, text);
    emitQueueChange();
    pendingTurns += 1;
    openPromptText = text;
    onStateChange('running');
    // Cancel the in-flight prompt so the next session/prompt doesn't land
    // on top of a still-running turn (that path double-recorded the new
    // text). Uses cancelInFlight(), not interrupt() - the full-drain
    // version would wrongly invalidate the very turn this call is about
    // to chain on promptTail.
    if (promptInFlight) cancelInFlight();
    promptTail = promptTail.then(() => runPrompt(text, meta)).catch((err) => {
      if (closed) return;
      closed = true;
      pendingTurns = 0;
      openPromptText = null;
      if (queuedEntries.size > 0) {
        queuedEntries.clear();
        emitQueueChange();
      }
      cancelPendingApprovals();
      connection?.client.rejectAll(err);
      try {
        killGrokProcess(connection?.proc);
      } catch {
        // already dead
      }
      onStateChange('error');
      onError(err);
    });
    return queueId;
  }

  function close() {
    if (closed) return;
    closed = true;
    rejectReady(new Error('session closed'));
    cancelPendingApprovals();
    if (queuedEntries.size > 0) {
      queuedEntries.clear();
      emitQueueChange();
    }
    try {
      if (sessionId && connection) connection.client.notify('session/cancel', { sessionId });
    } catch {
      // process may already be gone
    }
    connection?.client.rejectAll(new Error('session closed'));
    try {
      killGrokProcess(connection?.proc);
    } catch {
      // already dead
    }
    releaseTracked();
    onStateChange('closed');
  }

  // Fire-and-forget cancel notify only - no epoch bump, no queue drain.
  // The new turn's meta is stamped with the CURRENT epoch just before
  // this runs, so bumping the epoch here would mark that brand-new turn
  // stale too. Kept private - the Stop button needs interrupt()'s
  // fuller drain instead.
  function cancelInFlight() {
    if (closed || !sessionId || !connection) return;
    try {
      connection.client.notify('session/cancel', { sessionId });
    } catch {
      // process may already be gone
    }
  }

  // Stop means stop everything, not just the turn actively running.
  // Grok has no real pull queue: pushInput() chains queued messages
  // straight onto promptTail as already-attached `.then()`
  // continuations, which would still fire if only the in-flight turn
  // were cancelled. Bumping the epoch via forceIdle() skips them all.
  async function interrupt() {
    if (closed) return;
    resultEpoch.forceIdle();
    if (queuedEntries.size > 0) {
      queuedEntries.clear();
      emitQueueChange();
    }
    pendingTurns = 0;
    openPromptText = null;
    cancelPendingApprovals();
    cancelInFlight();
    onStateChange('idle');
  }

  async function setMode(mode) {
    currentMode = mode;
  }

  function resolveApproval(requestId, decision) {
    const pending = pendingApprovals.get(requestId);
    if (!pending) return false;
    pendingApprovals.delete(requestId);
    const allow = decision && decision.behavior === 'allow';
    const optionId = pickPermissionOption(pending.options, allow);
    pending.resolve(optionId
      ? { outcome: { outcome: 'selected', optionId } }
      : { outcome: { outcome: 'cancelled' } });
    onApprovalResolved?.(requestId);
    return true;
  }

  async function listRewindPoints() {
    await ready;
    if (closed || !connection || !sessionId) throw new Error('grok session is not ready');
    const result = await connection.client.request('_x.ai/rewind/points', { sessionId });
    return (result && result.rewind_points) || [];
  }

  async function rewindTo(promptIndex) {
    await ready;
    if (closed || !connection || !sessionId) throw new Error('grok session is not ready');
    return connection.client.request('_x.ai/rewind/execute', {
      sessionId,
      target_prompt_index: promptIndex,
    });
  }

  // Conversation-only fork: copy this session to a new id, then truncate
  // the copy at `promptIndex`. The parent session is left intact.
  async function forkAt(promptIndex) {
    await ready;
    if (closed || !connection || !sessionId) throw new Error('grok session is not ready');
    const newSessionId = randomUUID();
    const result = await connection.client.request('_x.ai/session/fork', {
      sourceSessionId: sessionId,
      sourceCwd: cwd,
      newCwd: cwd,
      newSessionId,
    });
    const childId = (result && result.newSessionId) || newSessionId;
    await rewindExistingImpl({
      cwd,
      sessionId: childId,
      promptIndex,
      connectImpl,
    });
    return { ...result, newSessionId: childId };
  }

  // queuedEntries tracks every turn pushInput() has minted that
  // runPrompt() hasn't started yet. Order is insertion order, i.e. the
  // order they'll actually run in - same guarantee session.js's own
  // list() makes.
  function listQueue() {
    return [...queuedEntries.entries()].map(([id, text]) => ({ id, text }));
  }

  // Same debug capture as session.js's own debugSnapshot. `promptTail`
  // itself isn't inspectable (a plain Promise chain), but
  // `promptInFlight`/`openPromptText` are the two fields that matter for
  // telling "a real turn is running" apart from "the chain is stuck
  // behind an interrupt that never resolved its session/prompt request".
  function debugSnapshot() {
    return {
      pendingTurns,
      turnCounter,
      currentMode,
      promptInFlight,
      openPromptText: openPromptText != null,
      ...resultEpoch.snapshot(),
    };
  }

  // Same manual recovery as session.js's own forceIdle. Identical to
  // interrupt() above - both mean "give up on everything in flight or
  // queued, go idle now".
  function forceIdle() {
    interrupt();
  }

  return {
    // See session.js's own `turns` comment - result-epoch.js owns turn
    // identity for every provider, the registry keeps no copy.
    turns: resultEpoch,
    pushInput,
    close,
    interrupt,
    // See codex-session.js's own trackedPid comment.
    get trackedPid() { return trackedPid; },
    forceIdle,
    listQueue,
    removeQueued: () => false,
    reorderQueue: () => {},
    sendNow: async () => false,
    setMode,
    resolveApproval,
    listRewindPoints,
    rewindTo,
    forkAt,
    getMode: () => currentMode,
    debugSnapshot,
    query: {
      supportedModels: async () => availableModels.map((m) => ({
        value: m.modelId || m.value,
        displayName: m.name || m.modelId || m.value,
        description: m.description || '',
        resolvedModel: m.modelId || m.value,
      })),
      setModel: async (next) => {
        await ready;
        if (closed || !connection) throw new Error('session closed');
        await tryAcp([
          'session/set_model',
          '_x.ai/session/set_model',
        ], { sessionId, modelId: next });
        model = next;
      },
      setEffort: async (next) => {
        await ready;
        if (closed || !connection) throw new Error('session closed');
        // Grok advertises effort tiers as sessionConfig options with
        // category "mode" (low/medium/high/xhigh). session/set_mode is
        // the live ACP call; set_config_option rejects these ids.
        await connection.client.request('session/set_mode', { sessionId, modeId: next });
        currentEffort = next;
      },
      grokRateLimits: async () => {
        await ready;
        if (closed || !connection) throw new Error('grok session is not ready');
        const result = await connection.client.request('_x.ai/billing', {});
        return grokBillingToPanel(result);
      },
      setMaxThinkingTokens: unsupported('setMaxThinkingTokens'),
      supportedCommands: () => grokExtensions.supportedCommands(),
      supportedAgents: () => grokExtensions.supportedAgents(),
      mcpServerStatus: () => grokExtensions.mcpServerStatus(),
      toggleMcpServer: (name, enabled) => grokExtensions.toggleMcpServer(name, enabled),
      reconnectMcpServer: unsupported('reconnectMcpServer'),
      reloadPlugins: () => grokExtensions.reloadPlugins(),
      setPluginEnabled: (pluginKey, enabled) => grokExtensions.setPluginEnabled(pluginKey, enabled),
    },
  };
}
