// Cockpit-id-keyed session table. Cockpit id is the primary key everywhere
// (registry row, ws route, token); Claude's own session id is a mutable
// attribute refreshed as messages arrive (see plan Decisions).
//
// State-store boundary (four stores exist; this is one of them): a registry row is
// the live, in-memory mirror of one running session's SDK-reported state
// (model, mode, thinking budget, auto-continue, usage, etc). Purely
// ephemeral - nothing here ever touches disk, and the whole row is gone the
// moment the session closes or the process restarts. That's deliberate: a
// row's job is to reflect what the SDK connection is doing *right now*, not
// to remember anything. The other three stores: public/settings.js
// (localStorage) holds per-browser UI preferences that never leave the
// client; session-defaults.js + plugin-settings.js (both under one cwd's
// `.claude/settings.local.json`) hold per-project preferences that survive
// a restart and are shared across every tab/browser pointed at that cwd;
// and ~/.prompt-cockpit/ holds cockpit's own per-USER durable files -
// operator-auth.js's `operator-token` and child-tracker.js's
// `runtime.json`, the PID record that lets shutdown.js (and the next
// start's orphan reaper) kill the CLIs a row like this one spawned.
// server.js is what bridges this row to the persisted project store (see
// seedSessionDefaults() and the 'thinking'/'auto-continue' routes there) -
// this module itself stays filesystem-free.
import { randomUUID, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { countWithinTokenBudget, countRealUserTurns, INITIAL_HISTORY_TOKEN_BUDGET } from './session-history.js';
import { createEventLog, append as appendEvent, replay as replayEvents } from './event-log.js';
import { createUsageAccumulator } from './usage.js';
import { contextPayload } from './context-usage.js';
import { getProvider, parseProvider } from './provider-registry.js';
import { createDelegation } from './delegation.js';
import { accountUsageCache } from './account-usage-cache.js';
import { nextTargets, ownTarget, normalizeChainOptions, looksLikeRateLimit, isRateLimitFailure, quotaCountdownMs } from './chain-policy.js';
import { normalizeChainList } from './chain.js';
import { describeSessionError } from './session-error.js';
import { appendChainLog } from './chain-log.js';
import * as presence from './presence.js';
import { getCockpitBaseUrl } from './cockpit-endpoint.js';
import { createTerminalOutput } from './terminal-output.js';
const sessions = new Map();

// Auto-pilot's terminal-outcome classifier (src/autopilot.js). Rows leave
// `sessions` through THREE paths and only one of them is completion:
// setState's 'closed'/'error' reap, handleError's own reap, and closeSession
// (the supervisor's completion path, the DELETE route, and the user's "Close
// session" button). A supervisor that can only test "is the row gone?" cannot
// tell them apart - so on a crash or a human close it never stamps lastRunAt,
// the pilot is due and lock-free on the very next heartbeat, and a session
// dying at startup becomes a 15-second spawn loop.
//
// Like the approval interceptors below, the registry learns only that
// listeners MAY exist here - never what a pilot is. Both hooks are documented
// symmetrically for that reason.
//
// Any number of listeners may register via addSessionRemovedListener; each
// registration is its own `{ fn }` record with its own unsubscribe, and every
// one fires on every removal. setSessionRemovedListener is the legacy single
// slot auto-pilot still uses: it replaces only its own previous record and
// never touches add* registrations.
const removedRegistrations = new Set();
let legacyRemoved = null;

export function addSessionRemovedListener(fn) {
  const record = { fn };
  removedRegistrations.add(record);
  return () => { removedRegistrations.delete(record); };
}

export function setSessionRemovedListener(fn) {
  if (legacyRemoved) removedRegistrations.delete(legacyRemoved);
  legacyRemoved = null;
  if (typeof fn === 'function') {
    legacyRemoved = { fn };
    removedRegistrations.add(legacyRemoved);
  }
}

// Approval interceptors, e.g. auto-pilot's AskUserQuestion auto-answer hook
// (src/autopilot.js + src/autopilot-answer.js). Consulted in
// handleApprovalRequest BEFORE the row push and the broadcast, so the bell
// never flickers for a question that is about to be auto-answered. Each
// returns a PermissionResult, or null to pass. They run in registration
// order and the first non-null decision wins; only when every one passes (or
// throws) does the request fall through to today's behavior unchanged.
//
// Each MUST be synchronous: handleApprovalRequest is called from session.js's
// canUseTool callback and pushes/broadcasts immediately afterwards. That is
// safe - session.js registers the requestId in its own map (src/session.js:288)
// BEFORE invoking this callback (:289), so an interceptor resolving
// synchronously always finds its entry.
//
// Like the removed-listeners above, the registry learns only that hooks may
// exist - never what a pilot is. Scoping to its own rows is each
// interceptor's own job; they are process-global, and an unscoped one would
// silently auto-answer questions in hand-driven sessions. Registration works
// the same way too: addApprovalInterceptor for any number of `{ fn }`
// records, setApprovalInterceptor as auto-pilot's legacy single slot.
const interceptorRegistrations = [];
let legacyInterceptor = null;

function removeInterceptorRecord(record) {
  const index = interceptorRegistrations.indexOf(record);
  if (index !== -1) interceptorRegistrations.splice(index, 1);
}

export function addApprovalInterceptor(fn) {
  const record = { fn };
  interceptorRegistrations.push(record);
  return () => removeInterceptorRecord(record);
}

export function setApprovalInterceptor(fn) {
  if (legacyInterceptor) removeInterceptorRecord(legacyInterceptor);
  legacyInterceptor = null;
  if (typeof fn === 'function') {
    legacyInterceptor = { fn };
    interceptorRegistrations.push(legacyInterceptor);
  }
}

// Rate-limit transition listeners: fired after row.rateLimitHit is set (by a
// rejected rate_limit_event or the session-limit text) or cleared back to
// null by a non-rejected rate_limit_event. Same `{ fn }` registration records
// and throw isolation as the removed-listeners above.
const rateLimitRegistrations = new Set();

export function addRateLimitListener(fn) {
  const record = { fn };
  rateLimitRegistrations.add(record);
  return () => { rateLimitRegistrations.delete(record); };
}

function notifyRateLimit(id, row) {
  const event = { id, provider: row.provider, subscription: row.subscription ?? null, cwd: row.cwd, rateLimitHit: row.rateLimitHit ? { ...row.rateLimitHit } : null };
  for (const { fn } of [...rateLimitRegistrations]) {
    try {
      fn(event);
    } catch (err) {
      console.error(`rate-limit listener failed for ${id}:`, err);
    }
  }
}

// The single place a row is dropped. `reason` is 'closed' or 'error'.
function removeSession(id, reason) {
  if (!sessions.delete(id)) return false;
  for (const { fn } of [...removedRegistrations]) {
    try {
      fn({ id, reason });
    } catch (err) {
      console.error(`session-removed listener failed for ${id}:`, err);
    }
  }
  return true;
}

// Cross-session delegation (handshake trust + `/ask`) lives in delegation.js
// now - see that module's own comment for why it takes these as constructor
// params instead of importing this module back (would be a cycle).
// pushTurn/broadcast/broadcastSummary/findByName are function DECLARATIONS
// further down this file - fully hoisted before any top-level statement
// (this one included) runs, so referencing them here is safe regardless of
// textual order.
const delegation = createDelegation({ sessions, pushTurn, broadcast, broadcastSummary, findByName });
export const getHandshakeSecret = delegation.getHandshakeSecret;
export const regenerateHandshakeSecret = delegation.regenerateHandshakeSecret;
export const setSessionHandshake = delegation.setSessionHandshake;
export const isSessionTrusted = delegation.isSessionTrusted;
export const delegateTask = delegation.delegateTask;

export function createSession({ cwd, resume, name, model, permissionMode, history, provider, subscription, effort, maxThinkingTokens, thinkingDisplay, autoContinue, rateLimitAction, chainList, chainOptions, chainedFrom, additionalDirectories, hideBuiltinPeerTools, sdkOptions, startSessionImpl }) {
  // Authoritative uniqueness check for delegation names - this function has
  // no `await` before it and none until sessions.set() below, closing the
  // TOCTOU window server.js's own pre-check has (that check runs after
  // awaiting the resume-history fetch, so two concurrent creates for the
  // same name could both pass it). `err.code` lets server.js answer 409.
  if (name && findByName(cwd, name)) {
    const err = new Error(`a session named "${name}" already exists in this project`);
    err.code = 'ERR_NAME_TAKEN';
    throw err;
  }
  const providerDescriptor = parseProvider(provider);
  const account = providerDescriptor.resolveSubscription?.(subscription);
  const resolvedProvider = providerDescriptor.id;
  // `startSessionImpl` can still be swapped for a stub in tests so unit
  // tests don't spawn a real CLI process.
  if (!startSessionImpl) startSessionImpl = providerDescriptor.startSession;
  const id = randomUUID();
  const token = randomUUID();
  const historyShownCount = history ? countWithinTokenBudget(history, INITIAL_HISTORY_TOKEN_BUDGET) : 0;
  const tail = history ? history.slice(history.length - historyShownCount) : [];

  const row = {
    id,
    token,
    name: name || null,
    cwd,
    provider: resolvedProvider,
    subscription: account?.id || null,
    // Only worth showing when there is something to tell apart.
    subscriptionLabel: account && (account.id !== 'default' || providerDescriptor.listSubscriptions().subscriptions.length > 1) ? account.label : null,
    model: model || null,
    effort: effort || null,
    maxThinkingTokens: maxThinkingTokens ?? null, // set via setMaxThinkingTokens - null means "no forced budget" (SDK default), which resolves to adaptive thinking ON for Opus5/Sonnet5/Fable5, not off; 0 is the real "Off"
    thinkingDisplay: thinkingDisplay ?? null, // 'summarized' | 'omitted' | null (SDK default when thinking is on)
    state: 'starting', // starting | idle | running | error | closed
    mode: permissionMode || 'default',
    // Native conversation id reported by the active provider. toSummary()
    // derives the legacy claudeSessionId wire field from this plus
    // row.provider rather than keeping a second copy in lockstep, so a
    // Grok/Codex row doesn't claim a misleadingly-named "claudeSessionId".
    providerSessionId: resume || null,
    // See delegation.js's own handshakeSecret comment - stamped with
    // the CURRENT canonical value at creation, so a locally-spawned row is
    // trusted for delegation from the moment it exists.
    handshakeSecret: delegation.getHandshakeSecret(),
    hideBuiltinPeerTools: Boolean(hideBuiltinPeerTools), // carried by reset/fork/chain so a new row keeps the choice
    // `enableFileCheckpointing` can't be turned on retroactively, so it
    // only covers this session's history if the cockpit started it fresh.
    // Any resumed session has no snapshots for earlier turns, so file
    // rewind must be off rather than attempted and failed.
    hasFileCheckpointing: providerDescriptor.capabilities.fileRewind && !resume,
    // `history` is null both for no resume (offset genuinely 0) and for a
    // resume whose fetchSessionHistory threw - distinguishing that from an
    // actually-empty transcript (`[]`) lets rewind() below refuse to run
    // instead of targeting the wrong turn.
    turnIndexUnreliable: Boolean(resume) && !history,
    createdAt: Date.now(),
    clients: new Set(),
    // Durable, sequence-numbered, byte-capped (event-log.js) - the resume
    // tail is seeded in here too so a reconnect's `since` replay and a
    // brand-new attach draw from the same source instead of two separate
    // buffers that could drift apart.
    eventLog: createEventLog(),
    historyInitialTotal: history ? history.length : (resume ? null : 0),
    historyTotal: history ? history.length : 0,
    historyShownCount, // fixed at creation - distinct from the event log, which keeps growing with live traffic
    earlierHistoryInFlight: null,
    // Unresolved approval requests in arrival order - a single field would
    // drop the earlier banner (and strand that tool call) whenever two
    // gated tools wait at once. A reconnecting client replays the whole list.
    pendingApprovals: [],
    // Live stats: cost/token totals accumulate from every assistant
    // message's `usage` (usage.js), no 1-turn lag. `contextUsage` is
    // refreshed separately (getContextUsage() is its own round trip to the
    // CLI, not free on every message) - see refreshContextUsage below.
    usageAcc: createUsageAccumulator(),
    contextUsage: null,
    rateLimits: null, // shared account quota, independent of this session's cost/tokens
    unsubscribeAccountLimits: null,
    // Auto-continue (desktop's checkbox, see handleMessage's rate_limit_event
    // branch below): off by default, opt-in per session. rateLimitHit is set
    // the moment a 'rejected' rate_limit_event lands (the hard stop, not the
    // proactive 5h/7d utilization display above) and cleared once the limit
    // allows again or auto-continue actually fires.
    autoContinue: Boolean(autoContinue),
    rateLimitHit: null, // { resetsAt, rateLimitType } | null
    autoContinueTimer: null,
    // Chain-on-rate-limit (chain.js): what to do when the limit hits -
    // 'none' | 'ask' | 'chain' - and the fixed, ordered list of accounts to
    // chain through (chain-policy.js's nextTargets walks it forward, never
    // reusing an account). `chainedFrom` marks a session that is the product
    // of a chain and carries every account used so far (`visited`), which is
    // what stops a loop. `chainOffer` is the ask-me prompt state, `chainedTo`
    // the latch (both the rejected event and the CLI's limit text can fire
    // for one hit), `chainError` the last failure/stop for the UI to show,
    // `chaining`/`autoChaining` the in-flight guards, `chainWatchTimer` the
    // poll that turns an offer into an automatic chain once the user leaves.
    rateLimitAction: rateLimitAction || 'none',
    chainList: Array.isArray(chainList) ? chainList : [],
    chainOptions: normalizeChainOptions(chainOptions || {}),
    chainedFrom: chainedFrom || null,
    chainOffer: false,
    chainedTo: null,
    chainError: null,
    chaining: false,
    autoChaining: false,
    chainWatchTimer: null,
    // Throttling state for scheduleUsageBroadcast below - a Grok reply can
    // land dozens of assistant-message chunks a second, each one otherwise
    // triggering its own cockpit:usage broadcast. -Infinity (not 0) so the
    // very first call always reads as "long enough since the last broadcast"
    // and fires immediately, regardless of how close to epoch 0 Date.now()
    // is (real process start is always huge, but a mocked clock in tests
    // starts at exactly 0, which a literal-0 sentinel would collide with).
    lastUsageBroadcastAt: -Infinity,
    usageBroadcastTimer: null,
    handle: null,
    // Cockpit-visible task list (TaskCreate/TaskUpdate/TaskList tool calls -
    // see applyTaskOp below). id -> { id, subject, status, owner, blockedBy }.
    // Purely reconstructed from watching the message stream - there's no SDK
    // query for "give me the current tasks" independent of a tool call.
    tasks: new Map(),
    // tool_use id -> { kind, input } for a Task* call whose result hasn't
    // arrived yet - applyTaskOp needs the ORIGINAL input (TaskUpdateOutput
    // only reports which field names changed, not their new values) matched
    // against the tool_result that confirms it succeeded. Bounded to
    // MAX_PENDING_TASK_OPS so orphaned tool_use blocks cannot accumulate forever.
    pendingTaskOps: new Map(),
    passthroughSeq: 0,
    passthroughAppliedSeq: new Map(),
    // Visible input queue, kept live by session.js's onQueueChange: [{id,
    // text}], ordered. Not seeded from `history` on resume, same as `tasks`
    // above - a queue only ever holds turns pushed this process's lifetime.
    queue: [],
    // Cross-session delegation state does NOT live on the row - turn order
    // and per-turn `tag` are owned by the handle's result-epoch tracker
    // (fixing a prior hand-mirrored copy that drifted and misrouted
    // replies). `tag` is `null` or `{ fromId, fromName, task, buffer }`,
    // keyed by queueId.
  };
  // Resumed sessions never replay history through handleMessage - the
  // tail-append loop below just seeds the event log - so without this,
  // row.tasks/usageAcc stay empty until the first live turn. Walks the
  // FULL history (an out-of-budget figure should still count) and in
  // original order, since deriveTaskUpdate matches results against inputs.
  if (history) {
    for (const message of history) {
      applyAssistantUsage(row, message);
      deriveTaskUpdate(row, message);
    }
  }
  if (resume) {
    // Codex can replay a thread/tokenUsage/updated envelope whose `total` is
    // the whole lifetime of a resumed/forked thread. History is seeded above,
    // but those replayed envelopes are not part of codexThreadToMessages, so
    // the next cumulative stamp must establish a baseline for this row.
    row.usageAcc.primeCumulativeUsageBaseline();
  }
  for (const message of tail) appendEvent(row.eventLog, message);
  row.terminalOutput = createTerminalOutput();
  sessions.set(id, row);

  // A synchronous start failure must not leave a handle-less row behind,
  // and emits no removal event (the row never really existed).
  try {
    row.handle = startSessionImpl({
      additionalDirectories,
      hideBuiltinPeerTools: row.hideBuiltinPeerTools,
      cwd,
      subscription: row.subscription,
      resume,
      model,
      effort: row.effort,
      maxThinkingTokens: row.maxThinkingTokens,
      permissionMode: row.mode,
      sdkOptions,
      // Live turnIndex (session.js's turnCounter) must continue where the
      // resumed transcript's real user turns leave off, not restart at 0 -
      // otherwise rewind.js's resolveTurnUuid (which indexes into the whole
      // transcript) targets the wrong message. `history` here is already the
      // full fetched transcript (server.js), not the display-budget tail.
      turnIndexOffset: history ? countRealUserTurns(history) : 0,
      // Cross-session delegation for the session's own model: Claude takes
      // `peers` in-process, Codex connects to the cockpit's HTTP MCP endpoint.
      peers: peersFor(id),
      cockpitMcp: getCockpitBaseUrl() ? { url: `${getCockpitBaseUrl()}/mcp/${id}`, token: row.token } : undefined,
      onMessage: (msg) => handleMessage(id, msg),
      onTerminalOutput: row.terminalOutput?.accept,
      onStateChange: (state) => setState(id, state),
      onError: (err) => handleError(id, err),
      onApprovalRequest: (request) => handleApprovalRequest(id, request),
      onApprovalResolved: (requestId) => handleApprovalResolved(id, requestId),
      onApprovalCancelled: (requestId) => handleApprovalResolved(id, requestId),
      onQueueChange: (queue) => {
        row.queue = queue;
        broadcastQueue(id);
      },
      // MCP "needs-auth" badge - no row field to keep in sync; session.js's
      // getMcpAuthPending() is the source of truth, this just tells any open
      // MCP panel to re-fetch it (otherwise poll-on-open/refresh-button only,
      // so a panel left open through an auth flow would show a stale badge).
      onMcpAuthRequest: () => broadcastMcpAuth(id),
      onMcpAuthResolved: () => broadcastMcpAuth(id),
    });
  } catch (err) {
    cleanupClosedRow(row);
    sessions.delete(id);
    throw err;
  }

  if (sessions.get(id) === row && providerDescriptor.accountLimitsKey) {
    const query = row.handle?.query;
    const read = providerDescriptor.supportsLiveAccountLimits?.(query)
      ? () => providerDescriptor.readAccountLimits(query) : undefined;
    row.unsubscribeAccountLimits = accountUsageCache.subscribe(providerDescriptor.accountLimitsKey({ subscription: row.subscription }), ({ rateLimits }) => {
      if (sessions.get(id) !== row) return;
      row.rateLimits = rateLimits;
      if (row.rateLimitHit?.rateLimitType === 'provider_error_text') {
        const reset = exhaustedWindowReset(rateLimits);
        if (reset && row.rateLimitHit.resetsAt !== reset + AUTO_CONTINUE_BUFFER_MS) {
          row.rateLimitHit.resetsAt = reset + AUTO_CONTINUE_BUFFER_MS;
          if (row.autoContinue) scheduleAutoContinue(id);
          broadcastSummary(id);
        }
      }
      broadcastUsage(id);
    }, read);
  }
  return row;
}

// Build a fresh, non-resumed session with the live configuration of an
// existing row. The caller closes the old row after the replacement is ready,
// so a failed spawn does not destroy the session the user was trying to reset.
// `startSessionImpl` remains injectable for registry tests; production callers
// leave it unset and createSession selects the provider's real starter.
export function resetSession(id, { startSessionImpl } = {}) {
  const row = sessions.get(id);
  if (!row) throw new Error(`unknown session: ${id}`);
  return createSession({
    cwd: row.cwd,
    model: row.model,
    provider: row.provider,
    subscription: row.subscription,
    effort: row.effort,
    maxThinkingTokens: row.maxThinkingTokens,
    thinkingDisplay: row.thinkingDisplay,
    autoContinue: row.autoContinue,
    rateLimitAction: row.rateLimitAction,
    chainList: row.chainList,
    chainOptions: row.chainOptions,
    chainedFrom: row.chainedFrom,
    permissionMode: row.mode,
    hideBuiltinPeerTools: row.hideBuiltinPeerTools,
    startSessionImpl,
  });
}

export function get(id) {
  return sessions.get(id);
}

// Cross-session delegation: name -> row lookup, scoped to one cwd so two
// unrelated projects can each have their own "Claude". Case-insensitive;
// cwd is path-canonicalized (resolve + Windows drive-letter case) so
// `D:\foo` vs `d:\foo` still match. Empty names never match.
function canonCwd(cwd) {
  if (typeof cwd !== 'string' || !cwd) return cwd;
  let resolved;
  try {
    resolved = path.resolve(cwd);
  } catch {
    resolved = cwd;
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

// What a session's own model may do across sessions (cockpit-tools.js).
export function peersFor(id) {
  return { listPeers: () => delegation.listPeers(id), ask: (targetName, text, options) => delegation.askFromTool(id, targetName, text, options) };
}

export function findByName(cwd, name) {
  const norm = (s) => (s || '').trim().toLowerCase();
  const target = norm(name);
  if (!target) return null;
  const want = canonCwd(cwd);
  for (const row of sessions.values()) {
    if (canonCwd(row.cwd) === want && norm(row.name) === target) return row;
  }
  return null;
}

// Cross-session delegation: the ONE place that pushes a turn into a row's
// handle. `tag` is null for a non-delegated turn; a tagged turn registers
// against the queueId the turn tracker mints for it (result-epoch.js), so
// an interleaved human message can't desync the relay. `?? 0` covers a
// handle without a turn tracker rather than throwing on a summary broadcast.
function pendingTurnsCount(row) {
  return row.handle?.turns?.pendingCount ?? 0;
}

function pushTurn(row, text, tag = null) {
  const queueId = row.handle.pushInput(text);
  // `null` means pushInput did NOT enqueue anything (queue already closed,
  // or a grok duplicate-prompt guard). No result will ever come for a turn
  // that wasn't pushed, so registering a tag here would strand its origin
  // waiting forever - best-effort drop instead.
  if (queueId === null) return null;
  if (tag) row.handle.turns?.setTag(queueId, tag);
  // Returned so relayDelegationResult can correlate this turn's echoed
  // 'user' message (stamped with this queueId) with a later, separate
  // cockpit:delegate-full-trace marker. Other callers ignore the return.
  return queueId;
}

function cleanupClosedRow(row) {
  clearAutoContinueTimer(row);
  clearChainWatch(row);
  clearUsageBroadcastTimer(row);
  row.unsubscribeAccountLimits?.();
  // For a delegated turn: session.js's close() only interrupts the current
  // turn; its `result` still arrives asynchronously, but removeSession(id,
  // 'closed') below runs synchronously, so handleMessage would find nothing
  // and skip the tag-claim/relay - stranding a delegation origin forever if
  // not failed explicitly here first.
  delegation.failPendingDelegations(row, 'the target session was closed before it replied');
  row.terminalOutput?.close();
}

// Ends a session's live query() and drops its row. Nothing currently calls
// this automatically (see server.js's DELETE route comment) - sessions
// otherwise accumulate for the cockpit process's entire lifetime.
export function closeSession(id) {
  const row = sessions.get(id);
  if (!row) return false;
  cleanupClosedRow(row);
  row.handle.close();
  removeSession(id, 'closed');
  return true;
}

// Closes every active session (used on server shutdown so spawned provider
// subprocesses are torn down instead of orphaned).
export function closeAllSessions() {
  let closed = 0;
  for (const id of [...sessions.keys()]) {
    try {
      if (closeSession(id)) closed += 1;
    } catch {
      // Best-effort per-session teardown: one throwing handle must not strand others.
      sessions.delete(id);
    }
  }
  return closed;
}

// Test-only: drop all rows so test files don't leak state into each other
// via this module's singleton map. Also drops every process-global hook
// registration (removal listeners, approval interceptors and rate-limit
// listeners, legacy slots included), for the same reason - one registered by one test file would
// otherwise keep firing for every other file's sessions.
export function _reset() {
  for (const row of sessions.values()) {
    row.unsubscribeAccountLimits?.();
    row.terminalOutput?.close();
  }
  sessions.clear();
  removedRegistrations.clear();
  legacyRemoved = null;
  interceptorRegistrations.length = 0;
  legacyInterceptor = null;
  rateLimitRegistrations.clear();
  accountUsageCache.clear();
}

export function list() {
  return [...sessions.values()].map(toSummary);
}

// Debug capture for "spinner spins, nothing running" reports: pendingTurns
// > 0 with no activity points at a turn-accounting bug, while
// pendingTurns === 0 with state still 'running' points at a dropped state
// broadcast instead - two bugs indistinguishable from the browser alone.
export function getDebugInfo(id) {
  const row = sessions.get(id);
  if (!row) return null;
  return {
    id: row.id,
    provider: row.provider,
    state: row.state,
    mode: row.mode,
    tabCount: row.clients.size,
    hasPendingApproval: row.pendingApprovals.length > 0,
    pendingApprovalToolName: row.pendingApprovals[0]?.toolName || null,
    pendingApprovalCount: row.pendingApprovals.length,
    queueLength: row.queue.length,
    pendingResultTagsLength: pendingTurnsCount(row),
    autoContinue: row.autoContinue,
    rateLimitHit: row.rateLimitHit,
    handle: row.handle?.debugSnapshot ? row.handle.debugSnapshot() : null,
  };
}

// Visibility-only introspection for GET /api/system/memory - reports what
// each row's unbounded-looking collections actually hold. Nothing here
// enforces a cap; eventLog is the one collection that's already byte-capped
// (event-log.js), included so its usage against that cap is visible.
// Read-only, so safe to poll from the dashboard on an interval.
export function memorySnapshot() {
  const rows = [...sessions.values()].map((row) => ({
    id: row.id,
    name: row.name,
    state: row.state,
    eventLogBytes: row.eventLog.bytes,
    eventLogMaxBytes: row.eventLog.maxBytes,
    eventLogEntries: row.eventLog.entries.length,
    tasks: row.tasks.size,
    pendingTaskOps: row.pendingTaskOps.size,
    pendingApprovals: row.pendingApprovals.length,
    pendingResultTags: pendingTurnsCount(row),
    queue: row.queue.length,
    clients: row.clients.size,
  }));
  return {
    process: process.memoryUsage(),
    sessionCount: rows.length,
    sessions: rows,
  };
}

export function toSummary(row) {
  const provider = getProvider(row.provider);
  return {
    id: row.id,
    name: row.name,
    cwd: row.cwd,
    state: row.state,
    mode: row.mode,
    provider: row.provider,
    subscription: row.subscription,
    subscriptionLabel: row.subscriptionLabel,
    providerSessionId: row.providerSessionId,
    // Backward-compatible field for detail-pane.js/agent-liveness.js, which
    // fetch a subagent transcript from ~/.claude/projects - Claude-only.
    // Derived here, only for an actual Claude session, so a Grok/Codex row
    // doesn't claim a "claudeSessionId" that's really its own provider's id.
    claudeSessionId: row.provider === 'claude' ? row.providerSessionId : null,
    hasFileCheckpointing: row.hasFileCheckpointing,
    turnIndexUnreliable: row.turnIndexUnreliable,
    createdAt: row.createdAt,
    tabCount: row.clients.size,
    hasEarlierHistory: row.historyTotal > row.historyShownCount,
    model: row.model,
    maxThinkingTokens: row.maxThinkingTokens,
    thinkingDisplay: row.thinkingDisplay,
    effort: row.effort || null,
    autoContinue: row.autoContinue,
    rateLimitHit: row.rateLimitHit,
    rateLimitAction: row.rateLimitAction,
    chainList: row.chainList,
    chainOptions: row.chainOptions,
    chainNext: chainCandidates(row)[0] || null,
    chainedFrom: row.chainedFrom ? { id: row.chainedFrom.id, name: row.chainedFrom.name, providerLabel: row.chainedFrom.providerLabel } : null,
    chainOffer: row.chainOffer,
    chainError: row.chainError,
    presence: { forcedAway: presence.isForcedAway(), away: presence.isAway(row.chainOptions.awayMinutes) },
    // Whether this row is currently allowed to send/receive a delegated
    // task. The raw secret value itself is NOT included (only the server's
    // canonical copy is meant to be copied around, via /api/handshake).
    handshakeTrusted: delegation.isSessionTrusted(row),
    // Turns cockpit still considers "in flight", read off the handle's
    // turn tracker (result-epoch.js). Surfaced so app.js can show it next
    // to the spinner without polling the debug endpoint - see forceIdle
    // below for manual recovery if this drifts and never returns to 0.
    pendingTurnsCount: pendingTurnsCount(row),
    capabilities: {
      ...provider.capabilities,
      // Checkpointing is session-specific: even a provider that supports
      // it cannot rewind files for a transcript it resumed midstream.
      fileRewind: provider.capabilities.fileRewind && row.hasFileCheckpointing,
    },
  };
}

export function checkToken(id, token) {
  const row = sessions.get(id);
  if (!row || !token) return false;
  // timingSafeEqual over a plain === so a token guess can't be narrowed
  // down via response-time comparison. Buffers must be equal length first -
  // timingSafeEqual throws otherwise, and mismatched length already means
  // "not equal" - so short-circuit rather than pad.
  const expected = Buffer.from(row.token);
  const actual = Buffer.from(token);
  if (expected.length !== actual.length) return false;
  return timingSafeEqual(expected, actual);
}

// `sinceSeq` comes from the client's last-seen event seq. Omitted/0 on a
// first-ever attach means a full replay. A returning client that still
// holds its rendered DOM gets only the delta; one that has evicted past
// what the log still holds gets `gap: true` and a full resend instead of a
// replay with a hole in it (event-log.js).
export function attachClient(id, ws, sinceSeq = 0) {
  const row = sessions.get(id);
  if (!row) return false;
  row.clients.add(ws);
  send(ws, { type: 'cockpit:hello', session: toSummary(row) });
  const { events, gap } = replayEvents(row.eventLog, sinceSeq);
  if (gap) send(ws, { type: 'cockpit:gap' });
  for (const { seq, message } of events) {
    send(ws, { type: 'sdk:message', message, seq });
  }
  for (const request of row.pendingApprovals) {
    send(ws, { type: 'cockpit:approval-request', request });
  }
  send(ws, usagePayload(row));
  send(ws, tasksPayload(row));
  send(ws, queuePayload(row));
  broadcastSummary(id);
  return true;
}

export function detachClient(id, ws) {
  const row = sessions.get(id);
  if (!row) return;
  row.clients.delete(ws);
  broadcastSummary(id);
}

export async function sendInput(id, text) {
  const row = sessions.get(id);
  if (!row) throw new Error(`unknown session: ${id}`);
  pushTurn(row, text); // Must go through pushTurn, not handle.pushInput directly - see its comment
}

// Shared shape behind every route below that calls straight through to the
// live SDK handle: look up the row, run `action`, merge `patch` onto the
// row to keep it in sync (omit it for read-only passthroughs like
// toggleMcpServer, which have no row field to sync), then broadcast so
// every connected tab sees the change.
async function queryPassthrough(id, action, patch) {
  const row = sessions.get(id);
  if (!row) throw new Error(`unknown session: ${id}`);
  const seq = patch ? ++row.passthroughSeq : 0;
  await action(row);
  if (sessions.get(id) !== row || row.state === 'closed') return;
  if (patch) {
    let applied = false;
    for (const [key, value] of Object.entries(patch)) {
      if ((row.passthroughAppliedSeq.get(key) ?? 0) < seq) {
        row[key] = value;
        row.passthroughAppliedSeq.set(key, seq);
        applied = true;
      }
    }
    if (!applied) return;
  }
  broadcastSummary(id);
}

export async function setPermissionMode(id, mode) {
  return queryPassthrough(id, (row) => row.handle.setMode(mode), { mode });
}

// Cancels whatever turn(s) are running; no row-field patch, since the
// idle/running flip rides in on the interrupted turn's own `result`.
// session.js's interrupt() also drains the local input queue, but can't
// notify a delegation origin (the provider layer knows nothing about
// delegation) - so snapshot the about-to-be-dropped ids and fail their tags.
// Resolves to the text of the discarded prompts, so the caller can recover it.
export async function interruptTurn(id) {
  let dropped = [];
  await queryPassthrough(id, async (row) => {
    const queued = row.handle.listQueue();
    dropped = recoverableTexts(row, queued);
    const epochBefore = row.handle.turns?.epoch;
    const pendingBefore = row.handle.turns?.pendingQueueIds?.() ?? [];
    try {
      await row.handle.interrupt();
    } finally {
      for (const { id: queueId } of queued) failDroppedTurn(row, queueId);
      // Grok/Antigravity call resultEpoch.forceIdle() inside interrupt(),
      // bumping epoch and moving the in-flight turn to `abandoned`. Its late
      // result (if any) arrives with `_cockpitStale = true`, so fail any
      // orphaned in-flight delegation tag here rather than stranding the origin.
      if (row.handle.turns && epochBefore !== undefined && row.handle.turns.epoch !== epochBefore) {
        for (const queueId of pendingBefore) {
          const tag = row.handle.turns.claimTag?.(queueId);
          if (tag) delegation.relayDelegationResult(row, tag, { ok: false, errorText: 'the delegated task was interrupted before it replied' });
        }
      }
    }
  });
  return dropped;
}

// Prompts the operator typed that are about to be discarded unsent. Delegated
// ones are left out: their origin session is told instead. Call before the
// tags are claimed.
function recoverableTexts(row, queued) {
  return queued.filter((e) => !row.handle.turns?.peekTag(e.id)).map((e) => e.text);
}

// Manual last-resort recovery for "pendingTurnsCount never reaches 0" -
// asserts "stop waiting for a result that isn't coming". Not routed through
// queryPassthrough: this also has to fail stuck delegations (same as
// closeSession/handleError), which its single-action shape has no room for.
export async function forceIdle(id) {
  const row = sessions.get(id);
  if (!row) throw new Error(`unknown session: ${id}`);
  const dropped = recoverableTexts(row, row.handle.listQueue());
  delegation.failPendingDelegations(row, 'session was manually unstuck (force-idle) before this delegation replied');
  row.handle.forceIdle();
  broadcastSummary(id);
  return dropped;
}

// Same shape as setPermissionMode above, for the CLI's own /model - one
// query() method (setModel), one row field to keep in sync, one broadcast
// so every connected tab sees the switch.
export async function setModel(id, model) {
  return queryPassthrough(id, (row) => row.handle.query.setModel(model), { model: model || null });
}

// row.name is purely cockpit-side bookkeeping - the SDK has nothing
// analogous to tell. NOT routed through queryPassthrough: the uniqueness
// check needs zero `await` between it and the mutation it guards (same
// reasoning as createSession's check) - queryPassthrough's own `await` is
// enough of a yield point for two concurrent renames to both pass it.
export async function setSessionName(id, name) {
  const row = sessions.get(id);
  if (!row) throw new Error(`unknown session: ${id}`);
  if (name) {
    const existing = findByName(row.cwd, name);
    if (existing && existing.id !== id) {
      const err = new Error(`a session named "${name}" already exists in this project`);
      err.code = 'ERR_NAME_TAKEN';
      throw err;
    }
  }
  row.name = name;
  broadcastSummary(id);
}

// Same shape as setModel above: one Query method (setMaxThinkingTokens),
// two row fields to keep in sync, one broadcast so every connected tab sees
// the new budget/display. `maxThinkingTokens: null` clears the forced budget
// back to the SDK default, which is adaptive thinking ON for Opus5/Sonnet5/
// Fable5 (not off - only literal 0 disables it; see .claude/memory/
// sdk-streaming-input-gotchas.md item 3); `thinkingDisplay` is only
// meaningful while thinking is actually on.
export async function setMaxThinkingTokens(id, maxThinkingTokens, thinkingDisplay) {
  return queryPassthrough(
    id,
    (row) => row.handle.query.setMaxThinkingTokens(maxThinkingTokens ?? null, thinkingDisplay ?? null),
    { maxThinkingTokens: maxThinkingTokens ?? null, thinkingDisplay: thinkingDisplay ?? null },
  );
}

export async function setEffort(id, effort) {
  return queryPassthrough(id, (row) => row.handle.query.setEffort(effort), { effort });
}

// Auto-continue checkbox: when turned on while sitting on a rejected
// rate-limit, arms the resume timer immediately rather than waiting for the
// next rate_limit_event - turning it on after hitting the wall shouldn't
// need another rejected turn to notice. Turning it off just disarms the
// pending timer; rateLimitHit is left alone since the limit still blocks.
export async function setAutoContinue(id, enabled) {
  const row = sessions.get(id);
  if (!row) throw new Error(`unknown session: ${id}`);
  row.autoContinue = Boolean(enabled);
  if (row.autoContinue && row.rateLimitHit) {
    scheduleAutoContinue(id);
  } else if (!row.autoContinue) {
    clearAutoContinueTimer(row);
  }
  broadcastSummary(id);
}

// ---- Chain-on-rate-limit -------------------------------------------------
// chain.js builds the summary and starts the target session; it imports this
// module, so the registry reaches it through an injected runner instead of
// importing it back (server.js wires it at startup).
let chainRunner = null;
export function setChainRunner(fn) {
  chainRunner = fn;
}

// Whether a chain target was hidden in Settings > Server > Accounts. Injected
// like the runner (server.js), so tests never read the user's settings file.
let isHiddenTarget = () => false;
export function setHiddenTargetCheck(fn) {
  isHiddenTarget = fn;
}

function chainCandidates(row) {
  return nextTargets(row.chainList, ownTarget(row), row.chainedFrom?.visited).filter((t) => !isHiddenTarget(t));
}

// Starts a session on `target` ({ provider, subscription? }), or on the next
// account in the chain list when none is given, carrying this row's
// conversation as a text summary. The source row is left untouched (open,
// idle), like rewind's fork. Returns { id, token } of the new row.
export async function chainSession(idOrRow, target, { trigger = 'manual' } = {}) {
  const row = typeof idOrRow === 'string' ? sessions.get(idOrRow) : idOrRow;
  if (!row) throw new Error(`unknown session: ${idOrRow}`);
  if (!chainRunner) throw new Error('chaining is not available');
  if (row.chainedTo) throw new Error('this session has already been chained');
  const to = target || chainCandidates(row)[0];
  if (!to) throw new Error('no further account in the chain list');
  if (isHiddenTarget(to)) throw new Error('that account is hidden in Settings > Server > Accounts');
  // One chain at a time per row: two tabs (or the ask-me button racing a
  // manual chain) must not each start a target session.
  if (row.chaining) throw new Error('a chain is already in progress for this session');
  row.chaining = true;
  try {
    const result = await chainRunner(row, to);
    row.chainedTo = { id: result.id };
    row.chainOffer = false;
    row.chainError = null;
    clearChainWatch(row);
    logChain(row, { event: 'chained', trigger, to: { ...to, sessionId: result.id }, mode: result.mode });
    return result;
  } finally {
    row.chaining = false;
    broadcastRow(row, { type: 'cockpit:state', session: toSummary(row) });
  }
}

function logChain(row, entry) {
  appendChainLog(row.cwd, { from: { sessionId: row.id, name: row.name, provider: row.provider, subscription: row.subscription }, ...entry });
}

// Sends to a row's tabs even after the row has left the table (a Grok
// session that died on its limit), which broadcast(id) cannot.
function broadcastRow(row, payload) {
  const data = JSON.stringify(payload);
  for (const ws of row.clients) sendRaw(ws, data);
}

// Automatic hop: walk the remaining accounts in list order and take the
// first that can start. An account that is not installed or fails to start is
// skipped (and logged); when none remain the chain stops, loudly.
async function autoChain(idOrRow) {
  const row = typeof idOrRow === 'string' ? sessions.get(idOrRow) : idOrRow;
  if (!row || row.autoChaining || row.chaining || row.chainedTo) return;
  row.autoChaining = true;
  clearChainWatch(row);
  try {
    const candidates = chainCandidates(row);
    let lastError = null;
    for (const candidate of candidates) {
      try {
        // eslint-disable-next-line no-await-in-loop -- strictly one attempt at a time, in list order
        if (!(await getProvider(candidate.provider).isAvailable())) throw new Error(`${candidate.provider} is not available on this machine`);
        if (row.chaining || row.chainedTo) break;
        // eslint-disable-next-line no-await-in-loop
        const result = await chainSession(row, candidate, { trigger: 'auto' });
        broadcastRow(row, { type: 'cockpit:chained', session: { id: result.id, token: result.token }, auto: true });
        return;
      } catch (err) {
        lastError = err;
        logChain(row, { event: 'chain-failed', to: candidate, detail: String(err.message || err) });
      }
    }
    if (row.chaining || row.chainedTo) return;
    row.chainError = candidates.length
      ? `No account in the chain list could take over: ${String(lastError?.message || lastError)}`
      : 'The chain list is used up: no further account to chain to.';
    logChain(row, { event: 'chain-stopped', detail: row.chainError });
    broadcastRow(row, { type: 'cockpit:state', session: toSummary(row) });
  } finally {
    row.autoChaining = false;
  }
}

function clearChainWatch(row) {
  if (row.chainWatchTimer) {
    clearInterval(row.chainWatchTimer);
    row.chainWatchTimer = null;
  }
}

// While the user is here, automatic chaining only offers. If they walk away
// with the limit still standing, this turns the offer into the real chain.
function startChainWatch(row) {
  if (row.chainWatchTimer) return;
  row.chainWatchTimer = setInterval(() => {
    const live = sessions.get(row.id) === row;
    if (!live || !row.rateLimitHit || row.chainedTo || row.rateLimitAction !== 'chain') {
      clearChainWatch(row);
      return;
    }
    if (presence.isAway(row.chainOptions.awayMinutes)) autoChain(row);
  }, CHAIN_WATCH_MS);
  row.chainWatchTimer.unref?.();
}
const CHAIN_WATCH_MS = 30_000;

// Single entry point for a fresh rate-limit hit (all detection sources).
// Wait-and-resume (autoContinue) is independent of the chain choice; the
// routes keep the two mutually exclusive.
function onRateLimitHit(id, { detail } = {}) {
  const row = sessions.get(id);
  if (!row) return;
  logChain(row, { event: 'limit-hit', detail, action: row.autoContinue ? 'wait' : row.rateLimitAction });
  if (row.autoContinue) scheduleAutoContinue(id);
  notifyRateLimit(id, row);
  if (row.chainedTo || !row.chainList.length) return;
  if (row.rateLimitAction !== 'ask' && row.rateLimitAction !== 'chain') return;
  if (!chainCandidates(row).length) {
    row.chainError = 'The chain list is used up: no further account to chain to.';
    logChain(row, { event: 'chain-stopped', detail: row.chainError });
    return;
  }
  if (row.rateLimitAction === 'ask') {
    row.chainOffer = true;
  } else if (row.chainOptions.askWhenPresent && !presence.isAway(row.chainOptions.awayMinutes)) {
    row.chainOffer = true; // you are here: offer, and chain on its own if you leave
    startChainWatch(row);
  } else {
    autoChain(row);
  }
}

// Sets what happens on a rate limit. Like setAutoContinue, acts at once when
// the limit has already been hit rather than waiting for another rejection.
export async function setChainPolicy(id, { rateLimitAction, chainList, chainOptions }) {
  const row = sessions.get(id);
  if (!row) throw new Error(`unknown session: ${id}`);
  row.rateLimitAction = rateLimitAction;
  row.chainList = chainList == null ? [] : normalizeChainList(chainList);
  row.chainOptions = normalizeChainOptions(chainOptions || row.chainOptions);
  row.chainError = null; // a new choice supersedes the last attempt's failure
  if (rateLimitAction !== 'chain') clearChainWatch(row);
  if (rateLimitAction === 'none') row.chainOffer = false;
  if (row.rateLimitHit) onRateLimitHit(id, { detail: 'policy changed while limited' });
  broadcastSummary(id);
}

// The user's own signals (tab activity pings, the away switch). Every row's
// tabs get a fresh summary so the away button and the offer state stay true.
export function markPresence() {
  presence.markActivity();
}
export function setAway(value) {
  presence.setForcedAway(value);
  broadcastAllSummaries();
}
export function broadcastAllSummaries() {
  for (const id of sessions.keys()) broadcastSummary(id);
}

// `decision` is a PermissionResult - {behavior:'allow', updatedInput?} or
// {behavior:'deny', message?}. Called from the client's accept/reject click
// on a plan-request banner (ExitPlanMode only).
export function resolveApproval(id, requestId, decision) {
  const row = sessions.get(id);
  if (!row) return false;
  const resolved = row.handle.resolveApproval(requestId, decision);
  if (!resolved) return false;
  // Provider callbacks and the client decision can race; clearing an already
  // removed request must remain idempotent.
  handleApprovalResolved(id, requestId);
  return resolved;
}

export function pendingApprovalsOf(id) {
  const row = sessions.get(id);
  return row ? [...row.pendingApprovals] : [];
}

// Refetches the full transcript and returns whatever falls before the
// slice already shown (see createSession's `historyShownCount`) - not
// cached, same tradeoff claude-realtime-usage's own "load full history"
// button makes. Advances `historyShownCount` so `hasEarlierHistory` goes
// false once there's nothing left before this point.
export async function loadEarlierHistory(id, fetchHistoryImpl) {
  const row = sessions.get(id);
  if (!row) throw new Error(`unknown session: ${id}`);
  if (!row.providerSessionId) throw new Error('session has no provider session id yet');

  const run = async () => {
    const fetchHistory = fetchHistoryImpl || getProvider(row.provider).fetchHistory;
    const full = await fetchHistory(row.providerSessionId, row.cwd, { subscription: row.subscription });
    // Live turns appended after resume extend `full` at the tail; slice against
    // the initial on-disk total when known so already-rendered messages are not resent.
    const baseline = row.historyInitialTotal != null ? Math.min(full.length, row.historyInitialTotal) : full.length;
    const earlier = full.slice(0, Math.max(0, baseline - row.historyShownCount));
    if (row.historyInitialTotal == null) row.historyInitialTotal = baseline;
    row.historyTotal = baseline;
    row.historyShownCount = baseline;
    broadcastSummary(id); // hasEarlierHistory flips to false for every connected tab, not just the requester
    return earlier;
  };

  const prev = row.earlierHistoryInFlight || Promise.resolve();
  const next = prev.then(run, run);
  const settled = next.catch(() => {});
  row.earlierHistoryInFlight = settled;
  try {
    return await next;
  } finally {
    if (row.earlierHistoryInFlight === settled) row.earlierHistoryInFlight = null;
  }
}

// Fork the conversation at `userMessageId` into a new, independent cockpit
// session (non-destructive - the original keeps running). Optionally
// reverts files on the *original* session first; skips the file half when
// the row has no checkpointing rather than letting it fail.
export async function rewind(id, turnIndex, { dryRun = false } = {}) {
  const row = sessions.get(id);
  if (!row) throw new Error(`unknown session: ${id}`);
  const provider = getProvider(row.provider);
  if (!provider.capabilities.conversationFork) {
    throw new Error(`${provider.label} sessions do not support conversation rewind`);
  }
  if (!row.providerSessionId) throw new Error('session has no provider session id yet');
  if (row.turnIndexUnreliable) {
    throw new Error('could not read this session\'s prior transcript when it started, so turn numbering cannot be trusted - rewind is disabled for it. Resuming it again may resolve this.');
  }
  // Fail before forking if the row's account no longer exists - otherwise the
  // fork lands on disk and the follow-up createSession throws, orphaning it.
  provider.resolveSubscription?.(row.subscription);
  // How to fork a conversation is provider-specific and lives on the
  // descriptor (provider-registry.js) rather than branching here - a
  // provider claiming conversationFork without a rewind implementation is
  // a descriptor bug, not something to paper over with Claude's fallback.
  if (typeof provider.rewind !== 'function') {
    throw new Error(`${provider.label} advertises conversation-fork support but has no rewind implementation`);
  }
  return provider.rewind(row, turnIndex, { dryRun });
}

// Read-only passthrough - no row field tracks MCP state. Merges in
// `authUrl`/`authMessage` for any server session.js caught a URL-mode auth
// request for, since McpServerStatus alone gives the panel nothing to link
// to. Grok sessions have no getMcpAuthPending, hence the guard.
export async function getMcpServerStatus(id) {
  const row = sessions.get(id);
  if (!row) throw new Error(`unknown session: ${id}`);
  const servers = await row.handle.query.mcpServerStatus();
  if (typeof row.handle.getMcpAuthPending !== 'function') return servers;
  const pending = new Map(row.handle.getMcpAuthPending().map((p) => [p.name, p]));
  return servers.map((server) => {
    const auth = pending.get(server.name);
    return auth ? { ...server, authUrl: auth.url, authMessage: auth.message } : server;
  });
}

// No row field to keep in sync (no `patch` arg) - mcpServerStatus() is the
// source of truth, fetched fresh each time the panel opens. Broadcasts
// after so any other tab with the settings modal open re-fetches its panel.
export async function toggleMcpServer(id, name, enabled) {
  return queryPassthrough(id, (row) => row.handle.query.toggleMcpServer(name, enabled));
}

export async function reconnectMcpServer(id, name) {
  return queryPassthrough(id, (row) => {
    if (typeof row.handle.query?.reconnectMcpServer !== 'function') {
      throw new Error('reconnectMcpServer is not supported by this provider');
    }
    return row.handle.query.reconnectMcpServer(name);
  });
}

export async function mcpOauthLogin(id, name) {
  const row = sessions.get(id);
  if (!row) throw new Error(`unknown session: ${id}`);
  if (typeof row.handle.query.mcpOauthLogin !== 'function') {
    throw new Error(`${row.provider} sessions do not support MCP OAuth login`);
  }
  return row.handle.query.mcpOauthLogin(name);
}

// Reloads plugins (and, as a side effect, commands/agents/MCP servers) from
// disk. Passthrough - none of {commands, agents, plugins, mcpServers} is
// tracked on the row today, so there's nothing to sync locally; the caller
// gets the fresh response straight from the SDK.
export async function reloadPlugins(id) {
  const row = sessions.get(id);
  if (!row) throw new Error(`unknown session: ${id}`);
  return row.handle.query.reloadPlugins();
}

// Grok writes enable/disable through `grok plugin`, not settings.local.json.
// Claude keeps using plugin-settings.js from the server route.
export async function setHandlePluginEnabled(id, pluginKey, enabled) {
  return queryPassthrough(id, (row) => {
    if (typeof row.handle.query.setPluginEnabled !== 'function') {
      throw new Error('setPluginEnabled is not supported on this session');
    }
    return row.handle.query.setPluginEnabled(pluginKey, enabled);
  });
}

function setState(id, state) {
  const row = sessions.get(id);
  if (!row) return;
  row.state = state;
  broadcastSummary(id);
  // A row whose handle ends on its own would otherwise linger forever,
  // since only closeSession() deletes it - reap here instead. 'error' is
  // excluded: every provider follows it with onError, which does its own
  // cleanup and delete - reaping here first would leave handleError's row
  // lookup empty and silently skip that cleanup.
  if (state === 'closed') {
    cleanupClosedRow(row);
    removeSession(id, 'closed');
  }
}

function handleMessage(id, message) {
  const row = sessions.get(id);
  if (!row) return;
  if (message.session_id) row.providerSessionId = message.session_id;
  // Startup can restore a persisted mode, and the CLI can move itself out
  // of the mode it was started/set in (e.g.
  // accepting a plan exits `plan`) without a setPermissionMode() call from
  // us. Without syncing row.mode here, the client's mode button stays
  // stale and the next Shift+Tab computes its target off the wrong value.
  if (message.type === 'system' && (message.subtype === 'init' || message.subtype === 'status') && message.permissionMode && message.permissionMode !== row.mode) {
    row.mode = message.permissionMode;
    broadcastSummary(id);
  }
  // Codex reports the effective model on its system/init envelope after a
  // default-model launch or resume. Capture it before the first token update
  // so the header and model-specific effort validation do not temporarily use
  // a blank or incorrect fallback model.
  if (message.type === 'system' && message.subtype === 'init' && message.model && message.model !== row.model) {
    row.model = message.model;
    broadcastSummary(id);
  }
  const hadModel = !!row.model;
  if (applyAssistantUsage(row, message)) {
    scheduleUsageBroadcast(id); // cost/tokens only, throttled - see scheduleUsageBroadcast
    // A "Default model" launch leaves row.model null until this call
    // resolves it; broadcastUsage alone never reaches the header badge,
    // since applyModelBadge only runs off cockpit:state, not cockpit:usage.
    if (!hadModel && row.model) broadcastSummary(id);
  }
  delegation.collectDelegationText(row, message); // buffers this turn's assistant text while a matching delegation is pending, see the 'result' branch below
  // Task* detection/resolution also has to run for a resumed session's
  // replayed history (see createSession's seedTaskState call), not just the
  // live stream - factored out so both call sites share one implementation
  // instead of the seed path silently missing whatever this one does.
  if (deriveTaskUpdate(row, message)) broadcastTasks(id);
  // The hard stop, not the proactive 5h/7d chip (a poll off the
  // experimental usage API): the SDK pushes this the moment a turn is
  // actually rejected or un-rejected. 'rejected' is the only status that
  // blocks a turn - the other statuses clear whatever hit was recorded,
  // since a limit can lift between events without us doing anything.
  const { capabilities } = getProvider(row.provider);
  if (capabilities.rateLimitEvents && message.type === 'rate_limit_event' && message.rate_limit_info) {
    const info = message.rate_limit_info;
    if (info.status === 'rejected') {
      // SDKRateLimitInfo.resetsAt is epoch *seconds* (confirmed against a
      // real hit: the value we were getting back only made sense multiplied
      // by 1000 - Date.now()/setTimeout/Date() all want ms). Converted once
      // here so rateLimitHit.resetsAt is plain epoch-ms everywhere below and
      // in app.js, instead of every reader having to remember the *1000.
      row.rateLimitHit = { resetsAt: info.resetsAt ? info.resetsAt * 1000 + AUTO_CONTINUE_BUFFER_MS : null, rateLimitType: info.rateLimitType || null };
      onRateLimitHit(id, { detail: info.rateLimitType || 'rejected' });
    } else if (row.rateLimitHit) {
      row.rateLimitHit = null;
      row.chainOffer = false;
      clearAutoContinueTimer(row);
      clearChainWatch(row);
      notifyRateLimit(id, row);
    }
    broadcastSummary(id);
  }
  // Second, independent source for rateLimitHit: the CLI also drops a
  // plain-language reply on a session-limit hit ("resets 2:10am (Europe/
  // Paris)"). Overwrites rate_limit_event's guess when both are present,
  // since this text has been verified against a real hit.
  if (message.type === 'assistant' && message.message && Array.isArray(message.message.content)) {
    for (const block of message.message.content) {
      if (block.type !== 'text' || !block.text) continue;
      const resetsAt = parseSessionLimitResetText(block.text);
      if (resetsAt != null) {
        row.rateLimitHit = { resetsAt: resetsAt + AUTO_CONTINUE_BUFFER_MS, rateLimitType: 'session_limit_text' };
        onRateLimitHit(id, { detail: block.text });
        broadcastSummary(id);
      }
      const countdown = !capabilities.rateLimitEvents ? quotaCountdownMs(block.text) : null;
      if (countdown != null) {
        // The message can repeat (one per failed subagent): report it once.
        const known = row.rateLimitHit?.rateLimitType === 'quota_text';
        row.rateLimitHit = { resetsAt: Date.now() + countdown + AUTO_CONTINUE_BUFFER_MS, rateLimitType: 'quota_text' };
        row.quotaTextThisTurn = true;
        if (!known) onRateLimitHit(id, { detail: block.text });
        else if (row.autoContinue) scheduleAutoContinue(id);
        broadcastSummary(id);
      }
    }
  }
  // A new turn's echo (the only message carrying turnIndex) starts fresh.
  if (message.type === 'user' && message.turnIndex != null) row.quotaTextThisTurn = false;
  // Grok and Codex have no rate-limit event like Claude's. Codex's failed turn
  // carries a structured cause (codex_error_info, read from its protocol
  // schema); anything else is matched on the error text (chain-policy.js's
  // phrase list, still unverified for Grok - the raw text goes to the chain
  // log). A later successful result lifts a hit recorded this way.
  if (!capabilities.rateLimitEvents && message.type === 'result') {
    const text = message.is_error ? String(message.error || message.result || '') : '';
    if (isRateLimitFailure({ code: message.codex_error_info, text })) {
      const countdown = quotaCountdownMs(text);
      const reset = countdown != null ? Date.now() + countdown : exhaustedWindowReset(row.rateLimits);
      row.rateLimitHit = { resetsAt: reset ? reset + AUTO_CONTINUE_BUFFER_MS : null, rateLimitType: 'provider_error_text' };
      onRateLimitHit(id, { detail: message.codex_error_info ? `${message.codex_error_info}: ${text}` : text });
      broadcastSummary(id);
    } else if (!message.is_error && (row.rateLimitHit?.rateLimitType === 'provider_error_text'
      || (row.rateLimitHit?.rateLimitType === 'quota_text' && !row.quotaTextThisTurn))) {
      row.rateLimitHit = null;
      row.chainOffer = false;
      clearAutoContinueTimer(row);
      clearChainWatch(row);
      notifyRateLimit(id, row);
      broadcastSummary(id);
    }
  }
  const seq = appendEvent(row.eventLog, message);
  broadcast(id, { type: 'sdk:message', message, seq });
  if (message.type === 'result') {
    // Which turn just finished is decided by the turn tracker, never
    // position: every provider stamps `_cockpitQueueId` onto its result,
    // so an interleaved human turn or a late force-idled result stays
    // harmless. `_cockpitStale` normally means the tag was already failed at
    // force-idle/interrupt time, so claimTag returns null; if a stale tag
    // somehow still lingered, fail it cleanly rather than stranding its origin.
    const tag = row.handle.turns?.claimTag(message._cockpitQueueId);
    if (tag) {
      if (message._cockpitStale === true) {
        delegation.relayDelegationResult(row, tag, { ok: false, errorText: 'the delegated task was interrupted before it replied' });
      } else {
        delegation.relayDelegationResult(row, tag, { ok: true, message });
      }
    }
    refreshContextUsage(id); // a real round trip to the CLI - once per finished turn, not per message
    refreshRateLimits(id);
  }
}

// FALLBACK ONLY - the real path is message.tool_use_result. The CLI's
// actual `content` for Task* results is a human-readable string, never
// JSON, so this realistically always returns null; kept for a hypothetical
// future CLI build that stops attaching tool_use_result.
function parseToolResultJson(content) {
  try {
    if (typeof content === 'string') return JSON.parse(content);
    if (Array.isArray(content)) {
      const textBlock = content.find((c) => c && c.type === 'text' && typeof c.text === 'string');
      return textBlock ? JSON.parse(textBlock.text) : null;
    }
    if (content && typeof content === 'object') return content;
  } catch {
    return null;
  }
  return null;
}

// Accumulates one assistant message's cost/tokens into row.usageAcc and
// stamps message._usageInfo, read by stream-view.js's cost label and
// turn-chart.js's per-turn bar. Shared by the live stream and the
// history-seed path so a resumed session doesn't start from nothing.
function applyAssistantUsage(row, message) {
  if (message.type !== 'assistant' || !message.message) return false;
  // A session started with no explicit model never otherwise learns what
  // the SDK/CLI actually picked; every assistant message carries the
  // resolved model id, so grab it once. An explicit /model switch later
  // overwrites this via setModel's own patch, not this fallback.
  const model = message.message.model || row.model;
  if (!row.model && model) row.model = model;
  const toolNames = Array.isArray(message.message.content)
    ? message.message.content.filter((b) => b && b.type === 'tool_use').map((b) => b.name)
    : [];
  const accountingMessage = model && !message.message.model
    ? { ...message, message: { ...message.message, model } }
    : message;
  // The accumulator owns provider-specific cumulative-token bookkeeping;
  // the registry only passes it the shared assistant-message envelope.
  const info = row.usageAcc.addAssistantMessage(accountingMessage, toolNames);
  if (message._contextUsage) row.contextUsage = message._contextUsage;
  // info is only null when the message has no usage at all - an unpriced
  // model still carries real token counts (info.cost === null), so
  // _usageInfo gets set either way rather than only when a price exists.
  if (info) {
    message._usageInfo = {
      costUsd: info.cost ?? 0,
      inputTokens: info.inputTokens,
      outputTokens: info.outputTokens,
      cacheReadTokens: info.readTokens,
      cacheWriteTokens: info.writeTokens,
      cacheMiss: info.writeTokens > 0 && info.writeTokens >= info.readTokens,
    };
  }
  return true;
}

export const MAX_PENDING_TASK_OPS = 200;
export const MAX_TASKS = 500;

function recordPendingTaskOp(row, toolUseId, op) {
  if (!toolUseId) return;
  if (row.pendingTaskOps.has(toolUseId)) row.pendingTaskOps.delete(toolUseId);
  while (row.pendingTaskOps.size >= MAX_PENDING_TASK_OPS) {
    row.pendingTaskOps.delete(row.pendingTaskOps.keys().next().value);
  }
  row.pendingTaskOps.set(toolUseId, op);
}

function setTaskBounded(row, taskId, task) {
  if (!row.tasks.has(taskId)) {
    while (row.tasks.size >= MAX_TASKS) {
      row.tasks.delete(row.tasks.keys().next().value);
    }
  }
  row.tasks.set(taskId, task);
}

// Watches one SDK message for Task* tool activity, returning whether
// row.tasks changed. Shared by the live stream and history-seed path.
// Stashes Task* tool_use blocks so the matching tool_result - a separate
// later 'user' message - resolves against the input that produced it.
function deriveTaskUpdate(row, message) {
  let changed = false;
  if (message.type === 'assistant' && message.message && Array.isArray(message.message.content)) {
    for (const block of message.message.content) {
      if (block.type !== 'tool_use') continue;
      if (block.name === 'TaskCreate') recordPendingTaskOp(row, block.id, { kind: 'create', input: block.input || {} });
      else if (block.name === 'TaskUpdate') recordPendingTaskOp(row, block.id, { kind: 'update', input: block.input || {} });
      else if (block.name === 'TaskList') recordPendingTaskOp(row, block.id, { kind: 'list', input: {} });
      else if (block.name === 'todo_write' || block.name === 'TodoWrite') {
        recordPendingTaskOp(row, block.id, { kind: 'todos', input: block.input || {} });
      }
    }
  }
  // Resolves whichever Task* call this tool_result belongs to (stashed
  // above) and applies the resulting task-state change.
  if (message.type === 'user' && message.message && Array.isArray(message.message.content)) {
    for (const block of message.message.content) {
      if (block.type !== 'tool_result') continue;
      const op = row.pendingTaskOps.get(block.tool_use_id);
      if (!op) continue;
      row.pendingTaskOps.delete(block.tool_use_id);
      // message.tool_use_result carries the real structured payload;
      // block.content is the human-readable summary. Live stream uses
      // snake_case tool_use_result; camelCase toolUseResult is a fallback
      // for transcript-read messages; parseToolResultJson is the last resort.
      const structured = message.tool_use_result !== undefined ? message.tool_use_result : message.toolUseResult;
      const data = structured !== undefined ? structured : parseToolResultJson(block.content);
      if (applyTaskOp(row, op, block, data)) changed = true;
    }
  }
  return changed;
}

// Applies one resolved Task* call to row.tasks. TaskUpdate reads new field
// values from `op.input`, since TaskUpdateOutput only reports which names
// changed, never the values. TaskList fully replaces row.tasks rather than
// merging, since that's the only way a deletion is ever noticed.
function grokTodoStatus(status) {
  if (status === 'in_progress' || status === 'completed') return status;
  return 'pending';
}

function applyTaskOp(row, op, resultBlock, data) {
  if (resultBlock.is_error) return false;
  if (op.kind === 'todos') {
    const todos = Array.isArray(op.input.todos)
      ? op.input.todos
      : (data && Array.isArray(data.todos) ? data.todos : null);
    if (!todos) return false;
    row.tasks.clear();
    for (const todo of todos) {
      const id = todo.id || todo.content;
      if (!id) continue;
      setTaskBounded(row, id, {
        id,
        subject: todo.content || todo.subject || String(id),
        status: grokTodoStatus(todo.status),
        owner: null,
        blockedBy: [],
      });
    }
    return true;
  }
  if (!data || typeof data !== 'object') return false;

  if (op.kind === 'create' && data.task && data.task.id) {
    // A TaskCreate landing while every existing task is already completed
    // means a fresh batch is starting - drop the stale list instead of
    // accumulating it forever. A list with any pending/in_progress task is
    // left alone even if this new task belongs to a different batch.
    if (row.tasks.size > 0 && [...row.tasks.values()].every((t) => t.status === 'completed')) {
      row.tasks.clear();
    }
    setTaskBounded(row, data.task.id, {
      id: data.task.id,
      subject: data.task.subject || op.input.subject || '',
      status: 'pending',
      owner: null,
      blockedBy: [],
    });
    return true;
  }
  if (op.kind === 'update' && data.success && data.taskId) {
    if (op.input.status === 'deleted') return row.tasks.delete(data.taskId);
    const existing = row.tasks.get(data.taskId);
    if (!existing) return false;
    if (op.input.subject !== undefined) existing.subject = op.input.subject;
    if (op.input.status !== undefined) existing.status = op.input.status;
    if (op.input.owner !== undefined) existing.owner = op.input.owner;
    if (Array.isArray(op.input.addBlockedBy) && op.input.addBlockedBy.length) {
      existing.blockedBy = [...new Set([...existing.blockedBy, ...op.input.addBlockedBy])];
    }
    return true;
  }
  if (op.kind === 'list' && Array.isArray(data.tasks)) {
    row.tasks.clear();
    for (const t of data.tasks) {
      if (!t || !t.id) continue;
      setTaskBounded(row, t.id, {
        id: t.id, subject: t.subject, status: t.status, owner: t.owner || null, blockedBy: t.blockedBy || [],
      });
    }
    return true;
  }
  return false;
}

// Shared by broadcastTasks and attachClient's initial send, same pattern as
// usagePayload above.
function tasksPayload(row) {
  return { type: 'cockpit:tasks', tasks: [...row.tasks.values()] };
}

function broadcastTasks(id) {
  const row = sessions.get(id);
  if (!row) return;
  broadcast(id, tasksPayload(row));
}

// Same shape as tasksPayload/broadcastTasks above. row.queue is kept live by
// session.js's onQueueChange callback (see createSession) - this just wraps
// whatever the row already has, same as every other *Payload function here.
function queuePayload(row) {
  return { type: 'cockpit:queue', queue: row.queue };
}

function broadcastQueue(id) {
  const row = sessions.get(id);
  if (!row) return;
  broadcast(id, queuePayload(row));
}

// MCP "needs-auth" badge, fired from session.js's onMcpAuthRequest/
// onMcpAuthResolved. Unlike every other broadcast* here, there's no row
// field to read a payload off - the merged {authUrl} list only exists
// behind the async getMcpServerStatus() round trip.
async function broadcastMcpAuth(id) {
  const row = sessions.get(id);
  if (!row) return;
  const servers = await getMcpServerStatus(id).catch(() => null);
  if (servers) broadcast(id, { type: 'cockpit:mcp-auth', servers });
}

// Queue pane operations - all three just forward to the session handle
// (listQueue is synchronous/local, not wrapped in queryPassthrough).
// row.queue/the broadcast are driven by onQueueChange, not by these calls
// succeeding - a grok session's stubbed handle methods return false/[]
// harmlessly rather than throwing.
export function listQueue(id) {
  const row = sessions.get(id);
  if (!row) throw new Error(`unknown session: ${id}`);
  return row.handle.listQueue();
}

// Shared by removeQueued() and interruptTurn(): queueId's turn will now
// never run, so it will never produce a `result`. The handle's own
// removeQueued/interrupt already dropped it from the turn tracker; all
// that's left is the delegation side - tell the origin now if this was a
// delegated turn.
function failDroppedTurn(row, queueId) {
  const tag = row.handle.turns?.claimTag(queueId);
  if (tag) delegation.relayDelegationResult(row, tag, { ok: false, errorText: 'the delegated task was removed from the queue before it ran' });
}

export async function removeQueued(id, queueId) {
  const row = sessions.get(id);
  if (!row) throw new Error(`unknown session: ${id}`);
  const removed = await row.handle.removeQueued(queueId);
  if (removed) failDroppedTurn(row, queueId);
  return removed;
}

// Pure passthroughs - the provider's own reorderQueue/sendNow drive
// result-epoch.js's turn tracker directly, so there's nothing left here to
// mirror onto a second, registry-side copy.
export async function reorderQueue(id, queueIds) {
  const row = sessions.get(id);
  if (!row) throw new Error(`unknown session: ${id}`);
  return row.handle.reorderQueue(queueIds);
}

export async function sendNow(id, queueId) {
  const row = sessions.get(id);
  if (!row) throw new Error(`unknown session: ${id}`);
  return row.handle.sendNow(queueId);
}

// Grok/Codex error text carries no machine-readable reset, but the account
// usage snapshot already tracks each window's reset. The window at 100% is the
// one blocking the turn; returns its epoch-ms reset if still in the future.
function exhaustedWindowReset(rateLimits) {
  const now = Date.now();
  const resets = [rateLimits?.five_hour, rateLimits?.seven_day]
    .filter((w) => w && w.utilization >= 100 && w.resets_at > now)
    .map((w) => w.resets_at);
  return resets.length ? Math.max(...resets) : null;
}

// Wake a minute after the stated reset, not exactly on it - "2:10am" is the
// server's own rounding, not a guarantee the limit is actually clear in the
// same millisecond it flips over.
const AUTO_CONTINUE_BUFFER_MS = 60_000;

const SESSION_LIMIT_TEXT_RE = /resets?\s+(?:at\s+)?(\d{1,2}):(\d{2})\s*([ap]m)\s*\(([^)]+)\)/i;

// Pulls a wall-clock reset time + IANA zone out of the CLI's own
// human-readable hit message and returns it as an epoch-ms instant (no
// buffer added - callers add AUTO_CONTINUE_BUFFER_MS). Returns null if the
// text doesn't match (the overwhelming majority of assistant messages,
// obviously) or the zone name isn't one Intl recognizes.
function parseSessionLimitResetText(text) {
  const m = SESSION_LIMIT_TEXT_RE.exec(text);
  if (!m) return null;
  let hour = parseInt(m[1], 10) % 12;
  if (/pm/i.test(m[3])) hour += 12;
  const minute = parseInt(m[2], 10);
  const tz = m[4].trim();
  try {
    return nextWallClockInstant(hour, minute, tz);
  } catch {
    return null; // Intl rejects an unrecognized zone name - ignore rather than throw
  }
}

// "Next time it's HH:MM in `tz`" without a tz database: format `now` into
// tz's wall-clock fields via Intl, diff against the target in minutes,
// apply that diff to the real instant. Correct unless a DST transition
// falls in the gap - a rare edge case for a same/next-day reset.
function nextWallClockInstant(targetHour, targetMinute, tz) {
  const now = Date.now();
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(now);
  const get = (type) => parseInt(parts.find((p) => p.type === type).value, 10);
  const nowMinutes = (get('hour') % 24) * 60 + get('minute');
  const targetMinutes = targetHour * 60 + targetMinute;
  let diffMinutes = targetMinutes - nowMinutes;
  if (diffMinutes < 0) diffMinutes += 24 * 60; // target already passed today - it means tomorrow
  return now + diffMinutes * 60_000 - get('second') * 1000;
}

// Arms (or re-arms) the timer that pushes "Continue" the moment the limit
// resets. Re-entrant: safe to call again on a later rate_limit_event or a
// mid-wait checkbox toggle, always clearing any prior timer first. Provider
// errors with an unknown reset retry the quota lookup until one is available.
function scheduleAutoContinue(id) {
  const row = sessions.get(id);
  if (!row || !row.rateLimitHit) return;
  clearAutoContinueTimer(row);
  if (!row.rateLimitHit.resetsAt) {
    if (row.rateLimitHit.rateLimitType === 'provider_error_text') {
      row.autoContinueTimer = setTimeout(async () => {
        row.autoContinueTimer = null;
        await refreshRateLimits(id);
        if (sessions.get(id) === row && row.state !== 'closed' && row.autoContinue && row.rateLimitHit && !row.autoContinueTimer) scheduleAutoContinue(id);
      }, 60_000);
    }
    return;
  }
  const delay = Math.max(0, row.rateLimitHit.resetsAt - Date.now());
  row.autoContinueTimer = setTimeout(() => {
    row.autoContinueTimer = null;
    // Re-check rather than trusting the closure: the checkbox may have been
    // turned off, the session may have closed, or the limit may already have
    // cleared in the time this timer sat waiting.
    if (sessions.get(row.id) !== row || row.state === 'closed') return;
    if (!row.autoContinue || !row.rateLimitHit) return;
    let pushed;
    try {
      pushed = pushTurn(row, 'Continue'); // Must go through pushTurn, not handle.pushInput directly - see its comment
    } catch (err) {
      console.error(`[cockpit] auto-continue pushTurn failed for ${id}:`, err);
      return;
    }
    if (pushed === null) return;
    row.rateLimitHit = null;
    row.chainOffer = false;
    broadcastSummary(id);
  }, delay);
}

function clearAutoContinueTimer(row) {
  if (row.autoContinueTimer) {
    clearTimeout(row.autoContinueTimer);
    row.autoContinueTimer = null;
  }
}

// A completed turn checks the shared account snapshot, refreshing only when
// it is at least one minute old. Updates reach every session on that account;
// concurrent turn completions share one request. Failed lookups preserve the last value
// and back off for a minute without disabling other accounts or providers.
async function refreshRateLimits(id) {
  const row = sessions.get(id);
  const query = row?.handle?.query;
  if (!row) return;
  const provider = getProvider(row.provider);
  if (!provider.supportsLiveAccountLimits?.(query)) return;
  try {
    await provider.accountLimits({ subscription: row.subscription, queryHandle: query, refresh: true });
  } catch { /* Optional quota lookup; cost/token accounting continues. */ }
}

// getContextUsage() is a Query-handle round trip (unlike usage.js's
// accumulator, pure local math), so it's only called once a turn finishes,
// not on every partial message. Best-effort: swallows errors rather than
// surfacing a stats-panel failure as a session error.
async function refreshContextUsage(id) {
  const row = sessions.get(id);
  if (!row || !row.handle?.query?.getContextUsage) return;
  try {
    row.contextUsage = await row.handle.query.getContextUsage();
  } catch {
    return;
  }
  broadcastUsage(id);
}

// Shared by broadcastUsage and attachClient's initial send, so a
// reconnecting/newly-attached client and every live push agree on shape.
function usagePayload(row) {
  return {
    type: 'cockpit:usage',
    usage: row.usageAcc.snapshot(),
    context: contextPayload(row.contextUsage),
    rateLimits: row.rateLimits, // null until refreshRateLimits succeeds at least once, or forever if the experimental API is unavailable
  };
}

function broadcastUsage(id) {
  const row = sessions.get(id);
  if (!row) return;
  broadcast(id, usagePayload(row));
}

// A Grok reply streams dozens of assistant-message chunks a second, each one
// carrying its own usage envelope - broadcasting on every one floods the
// websocket and the client's stats-panel/turn-chart re-renders for no
// visible benefit. Leading-edge-then-trailing-edge throttle: the first hit
// after a quiet spell broadcasts immediately, further hits inside the
// window coalesce into one trailing flush so the final figure is never
// dropped, only delayed by at most the window.
const USAGE_BROADCAST_MIN_INTERVAL_MS = 120;

function scheduleUsageBroadcast(id) {
  const row = sessions.get(id);
  if (!row) return;
  if (row.usageBroadcastTimer) return; // a trailing flush is already queued - it will pick up whatever the latest snapshot is
  const elapsed = Date.now() - row.lastUsageBroadcastAt;
  if (elapsed >= USAGE_BROADCAST_MIN_INTERVAL_MS) {
    row.lastUsageBroadcastAt = Date.now();
    broadcastUsage(id);
    return;
  }
  row.usageBroadcastTimer = setTimeout(() => {
    row.usageBroadcastTimer = null;
    row.lastUsageBroadcastAt = Date.now();
    broadcastUsage(id);
  }, USAGE_BROADCAST_MIN_INTERVAL_MS - elapsed);
}

function clearUsageBroadcastTimer(row) {
  if (row.usageBroadcastTimer) {
    clearTimeout(row.usageBroadcastTimer);
    row.usageBroadcastTimer = null;
  }
}

function handleApprovalRequest(id, request) {
  const row = sessions.get(id);
  if (row && interceptorRegistrations.length) {
    let decision = null;
    for (const { fn } of [...interceptorRegistrations]) {
      try {
        decision = fn({ row, request });
      } catch (err) {
        // Falling through to a human beats stranding the tool call.
        console.error(`approval interceptor failed for ${id}:`, err);
        decision = null;
      }
      if (decision) break;
    }
    if (decision) {
      // Straight to the handle, not the exported resolveApproval() above:
      // there is no pendingApprovals entry to splice (we never pushed one)
      // and an auto-answer never grants an always-allow scope. It also cannot
      // double-resolve - session.js's resolveApproval deletes before
      // resolving (src/session.js:650-652), so a human click racing this is a
      // no-op returning false.
      //
      // `row.handle` is null for the brief instant between sessions.set()
      // and startSessionImpl() returning (createSession above) - unreachable
      // today (no provider invokes onApprovalRequest synchronously from
      // inside its own startSession, and the interceptor's own `runs` lookup
      // can't match a row that young either), but this is an exported,
      // generic, process-global hook, so a future caller reaching this with
      // a null handle must not have its request silently dropped.
      if (row.handle) {
        row.handle.resolveApproval(request.requestId, decision);
        return;
      }
      // No handle yet - fall through to the push/broadcast below so a human
      // sees it, rather than resolving nothing and returning.
    }
  }
  if (row) {
    if (!row.pendingApprovals.some((r) => r.requestId === request.requestId)) {
      row.pendingApprovals.push(request);
    }
  }
  broadcast(id, { type: 'cockpit:approval-request', request });
}

function handleApprovalResolved(id, requestId) {
  const row = sessions.get(id);
  if (!row) return;
  const key = String(requestId);
  const index = row.pendingApprovals.findIndex((request) => String(request.requestId) === key);
  if (index < 0) return;
  row.pendingApprovals.splice(index, 1);
  broadcast(id, { type: 'cockpit:approval-resolved', requestId: key });
}

function handleError(id, err) {
  const row = sessions.get(id);
  if (!row) return;
  // A rate-limit hit can arm scheduleAutoContinue's timer before the CLI
  // dies; left armed, it would later pushTurn 'Continue' into a dead handle
  // and broadcast a ghost 'running' state.
  clearAutoContinueTimer(row);
  clearChainWatch(row);
  // Providers without native rate_limit_event can end the row on a prompt
  // failure whose error text signals a rate limit. If the user is away with
  // automatic chaining on, hand the work on before the row disappears (a
  // present user just sees the error; the row is dead, so there is nothing
  // left to offer a button on).
  if (!getProvider(row.provider).capabilities.rateLimitEvents && looksLikeRateLimit(String((err && err.message) || err))) {
    const detail = String((err && err.message) || err);
    logChain(row, { event: 'limit-hit', detail });
    if (row.rateLimitAction === 'chain' && !row.chainedTo && presence.isAway(row.chainOptions.awayMinutes)) autoChain(row);
    else logChain(row, { event: 'chain-skipped', detail: 'session ended on a rate limit while you were present or chaining was not automatic' });
  }
  row.state = 'error';
  row.unsubscribeAccountLimits?.();
  // A crashing row's for-await loop exits without ever emitting the
  // 'result' message the delegation branch waits for, so pending tags
  // would otherwise strand their origin session forever.
  delegation.failPendingDelegations(row, String((err && err.message) || err));
  // abandonAll(), not a plain drop: a result that somehow still lands must
  // read as stale rather than match a slot, and pendingTurnsCount would
  // otherwise never return to 0.
  row.handle?.turns?.abandonAll();
  // Readable text for the browser; the stack stays in the server log.
  const described = describeSessionError(err);
  console.error(`[cockpit] session ${id} ended with an error:\n${described.detail}`);
  broadcast(id, { type: 'cockpit:error', error: described.text });
  // The only reap for an errored row - setState deliberately skips 'error'
  // so this cleanup runs first against a still-live row.
  row.terminalOutput?.close();
  removeSession(id, 'error');
}

function broadcastSummary(id) {
  const row = sessions.get(id);
  if (!row) return;
  broadcast(id, { type: 'cockpit:state', session: toSummary(row) });
}

// For a supervisor telling a row's tabs about state the registry does not own
// (superagent's live capability); only cockpit frames, never an SDK message.
export function notifyClients(id, frame) {
  if (typeof frame?.type !== 'string' || !frame.type.startsWith('cockpit:')) throw new Error('notifyClients only sends cockpit: frames');
  broadcast(id, frame);
}

function sendRaw(ws, data) {
  if (ws.readyState !== ws.OPEN) return;
  try {
    ws.send(data);
  } catch {
    // broken or closing socket — never abort sibling deliveries or throw out of callbacks
  }
}

function broadcast(id, payload) {
  const row = sessions.get(id);
  if (!row) return;
  broadcastRow(row, payload);
}

function send(ws, payload) {
  if (ws.readyState !== ws.OPEN) return;
  sendRaw(ws, JSON.stringify(payload));
}
