// Provider descriptors are the boundary between Cockpit's shared session
// lifecycle and a provider's native transport/storage.  Adding a provider
// means adding one descriptor here, rather than teaching every route that
// Claude is the fallback for every non-Grok value.
import { startSession } from './session.js';
import { startGrokSession } from './grok-session.js';
import { listResumableSessions } from './session-launcher.js';
import { listGrokSessions } from './grok-launcher.js';
import { fetchSessionHistory } from './session-history.js';
import { fetchGrokSessionHistory } from './grok-history.js';
import { isGrokAvailable } from './grok-cli.js';
import { listCodexModels } from './codex-models.js';
import { listClaudeModels } from './claude-models.js';
import { fetchClaudeRateLimits, claudeAccountUsageKey, readClaudeAccountLimits } from './claude-rate-limits.js';
import { fetchCodexRateLimits, codexAccountUsageKey } from './codex-rate-limits.js';
import { fetchGrokRateLimits, grokAccountUsageKey } from './grok-rate-limits.js';
import { startCodexSession } from './codex-session.js';
import { listCodexSessions, fetchCodexSessionHistory } from './codex-history.js';
import { isCodexAvailable } from './codex-app-server.js';
import { forkConversation, rewindFiles as rewindFilesSdk, resolveTurnUuid } from './rewind.js';
import { resolveGrokPromptIndex } from './grok-rewind.js';
import { isAntigravityAvailable } from './antigravity-cli.js';
import { startAntigravitySession } from './antigravity-session.js';
import { listAntigravitySessions, fetchAntigravitySessionHistory } from './antigravity-history.js';
import { listAntigravityModels } from './antigravity-models.js';
import { fetchAntigravityRateLimits, readAntigravityAccountLimits, antigravityAccountUsageKey } from './antigravity-rate-limits.js';
import path from 'node:path';
import { safeListClaudeSubscriptions, resolveClaudeSubscription } from './claude-subscriptions.js';

export const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
export const GROK_EFFORTS = ['low', 'medium', 'high', 'xhigh'];
export const CODEX_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
export const ANTIGRAVITY_EFFORTS = ['low', 'medium', 'high', 'xhigh'];

// Static launch-time catalogs - what the launcher's model/effort
// dropdowns show before a session exists. Codex and Claude both discover
// their models dynamically (see listClaudeModels/listCodexModels); Grok is
// the only provider still on a hand-maintained list here. This is the one
// place a new static model or effort tier gets added; providerDetails()
// below is the one place it rides to the browser.
const GROK_START_MODELS = [
  { value: '', label: 'Default model' },
  { value: 'grok-4.5', label: 'Grok 4.5' },
  { value: 'grok-build', label: 'Grok Build' },
  { value: 'grok-4.6', label: 'Grok 4.6' },
  { value: 'grok-4.7', label: 'Grok 4.7' },
];

const GROK_EFFORT_OPTIONS = [
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'xhigh', label: 'Extra high' },
];
// Claude's effort ladder (Agent SDK's EffortLevel) is one level wider
// than Grok's ('max') and needs a blank "Default" option since effort
// is optional for Claude (unset = Claude Code picks), unlike Grok's
// always-concrete spawn-time flag. No tier is starred: Claude Code's
// default varies per model (medium on Opus 5.5 / Sonnet 5.5 / Haiku 5.5,
// xhigh on Opus 4.7, high elsewhere) and user settings can override it.
const CLAUDE_EFFORT_OPTIONS = [
  { value: '', label: 'Default (model decides)' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'xhigh', label: 'Extra high' },
  { value: 'max', label: 'Max' },
];

const PROVIDERS = Object.freeze({
  claude: Object.freeze({
    id: 'claude',
    label: 'Claude',
    isAvailable: async () => true,
    startSession: startSession,
    listSubscriptions: safeListClaudeSubscriptions,
    resolveSubscription: resolveClaudeSubscription,
    listResumableSessions: ({ subscription } = {}) => listResumableSessions(path.join(resolveClaudeSubscription(subscription).configDir, 'projects')),
    fetchHistory: fetchSessionHistory,
    efforts: CLAUDE_EFFORTS,
    listModels: listClaudeModels,
    accountLimits: fetchClaudeRateLimits,
    accountLimitsKey: claudeAccountUsageKey,
    readAccountLimits: readClaudeAccountLimits,
    supportsLiveAccountLimits: (query) => typeof query?.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET === 'function',
    effortOptions: CLAUDE_EFFORT_OPTIONS,
    // Rewind lives on the descriptor so a new provider cannot silently fall
    // through to Claude's fork implementation.
    rewind: async (row, turnIndex, { dryRun } = {}) => {
      const userMessageId = await resolveTurnUuid(row.providerSessionId, row.cwd, turnIndex, row.subscription);
      let filesResult = null;
      if (row.hasFileCheckpointing) {
        filesResult = await rewindFilesSdk(row.handle.query, userMessageId, { dryRun });
      }
      let fork = null;
      if (!dryRun) {
        fork = await forkConversation(row.providerSessionId, userMessageId, row.cwd, row.subscription);
      }
      return { filesResult, forkedSessionId: fork ? fork.sessionId : null };
    },
    capabilities: Object.freeze({
      fileRewind: true,
      thinkingBudget: true,
      effort: true,
      autoContinue: true,
      mcpToggle: true,
      pluginToggleViaHandle: false,
      pluginToggleViaFile: true,
      conversationFork: true,
      rewindIncludesSelectedTurn: false,
      projectPersistentApprovals: true,
      rateLimitEvents: true,
    }),
  }),
  grok: Object.freeze({
    id: 'grok',
    label: 'Grok',
    isAvailable: isGrokAvailable,
    startSession: startGrokSession,
    listResumableSessions: listGrokSessions,
    fetchHistory: (id, cwd) => fetchGrokSessionHistory(id, cwd),
    efforts: GROK_EFFORTS,
    models: GROK_START_MODELS,
    effortOptions: GROK_EFFORT_OPTIONS,
    accountLimits: fetchGrokRateLimits,
    accountLimitsKey: grokAccountUsageKey,
    readAccountLimits: (query) => query.grokRateLimits(),
    supportsLiveAccountLimits: (query) => typeof query?.grokRateLimits === 'function',
    rewind: async (row, turnIndex, { dryRun } = {}) => {
      const points = await row.handle.listRewindPoints();
      const promptIndex = resolveGrokPromptIndex(points, turnIndex);
      if (dryRun) {
        return { filesResult: { conversationOnly: true, promptIndex }, forkedSessionId: null };
      }
      // Conversation-only. Fork first so the original Grok session stays
      // intact, then truncate the copy. Matches Claude's non-destructive
      // rewind: the caller opens forkedSessionId as a new cockpit row.
      const forked = await row.handle.forkAt(promptIndex);
      return {
        filesResult: { conversationOnly: true, promptIndex },
        forkedSessionId: forked.newSessionId,
      };
    },
    capabilities: Object.freeze({
      fileRewind: false,
      thinkingBudget: false,
      effort: true,
      autoContinue: false,
      mcpToggle: true,
      pluginToggleViaHandle: true,
      pluginToggleViaFile: false,
      conversationFork: true,
      rewindIncludesSelectedTurn: false,
      // Grok's ACP permission responses have no scope concept beyond the
      // single decision for this request (grok-session.js's resolveApproval
      // ignores decision.alwaysAllow entirely) - "always in this project"
      // can't be honored any more than Codex's session-only grant below.
      projectPersistentApprovals: false,
      rateLimitEvents: false,
    }),
  }),
  codex: Object.freeze({
    id: 'codex',
    label: 'Codex',
    isAvailable: isCodexAvailable,
    startSession: startCodexSession,
    listResumableSessions: listCodexSessions,
    fetchHistory: (id, cwd) => fetchCodexSessionHistory(id, cwd),
    efforts: CODEX_EFFORTS,
    listModels: () => listCodexModels(),
    accountLimits: fetchCodexRateLimits,
    accountLimitsKey: codexAccountUsageKey,
    readAccountLimits: (query) => query.codexRateLimits(),
    supportsLiveAccountLimits: (query) => typeof query?.codexRateLimits === 'function',
    rewind: (row, turnIndex, options) => row.handle.rewindConversation(turnIndex, options),
    // CODEX_EFFORTS is the advertised superset - not every model supports
    // every value. session-actions.js's effort route calls this to
    // validate against the live model rather than trusting the static
    // list: no supportedEfforts on the model means trust the superset;
    // a catalog fetch failure returns null so the caller 503s instead.
    resolveEfforts: async (row) => {
      let models;
      try {
        models = await row.handle.query.supportedModels();
      } catch {
        return null;
      }
      const entry = row.model
        ? models.find((m) => m.value === row.model || m.resolvedModel === row.model)
        : models.find((m) => m.isDefault) || models[0];
      return entry?.supportedEfforts?.length ? entry.supportedEfforts : CODEX_EFFORTS;
    },
    capabilities: Object.freeze({
      fileRewind: false,
      thinkingBudget: false,
      effort: true,
      autoContinue: true,
      mcpToggle: true,
      pluginToggleViaHandle: true,
      // Codex's app-server owns both MCP/plugin configuration. These are
      // handle-backed controls, not Claude's settings.local.json fallback.
      pluginToggleViaFile: false,
      conversationFork: true,
      rewindIncludesSelectedTurn: true,
      // Per the app-server's approval-decision shapes (accept/
      // acceptForSession/decline/cancel), there's no project-level grant -
      // only turn-scoped or session-scoped. codex-session.js's resolveApproval
      // only ever produces 'acceptForSession'; this capability stops the UI
      // from offering "always in this project" as if it would be honored.
      projectPersistentApprovals: false,
      rateLimitEvents: false,
    }),
  }),
  antigravity: Object.freeze({
    id: 'antigravity',
    label: 'Antigravity',
    isAvailable: isAntigravityAvailable,
    startSession: startAntigravitySession,
    listResumableSessions: listAntigravitySessions,
    fetchHistory: (id, cwd) => fetchAntigravitySessionHistory(id, cwd),
    efforts: ANTIGRAVITY_EFFORTS,
    listModels: () => listAntigravityModels(),
    accountLimits: fetchAntigravityRateLimits,
    accountLimitsKey: antigravityAccountUsageKey,
    // `agy usage` needs no session handle, so a live session can always re-read
    // it. Without this, auto-continue never learns when the limit resets.
    readAccountLimits: () => readAntigravityAccountLimits(),
    supportsLiveAccountLimits: () => true,
    effortOptions: [
      { value: '', label: 'Default' },
      { value: 'low', label: 'Low' },
      { value: 'medium', label: 'Medium' },
      { value: 'high', label: 'High' },
      { value: 'xhigh', label: 'Extra high' },
    ],
    capabilities: Object.freeze({
      fileRewind: false,
      thinkingBudget: false,
      effort: true,
      autoContinue: true,
      mcpToggle: true,
      pluginToggleViaHandle: true,
      pluginToggleViaFile: false,
      conversationFork: false,
      rewindIncludesSelectedTurn: false,
      projectPersistentApprovals: false,
      rateLimitEvents: false,
    }),
  }),
});

export class InvalidProviderError extends Error {
  constructor(provider) {
    super(`unknown provider: ${String(provider)}`);
    this.name = 'InvalidProviderError';
    this.code = 'ERR_INVALID_PROVIDER';
  }
}

// Missing provider remains Claude for old clients. Any supplied, unknown
// value is rejected; callers should turn InvalidProviderError into HTTP 400.
export function parseProvider(provider) {
  if (provider === undefined || provider === null) return PROVIDERS.claude;
  if (typeof provider === 'string' && Object.hasOwn(PROVIDERS, provider)) return PROVIDERS[provider];
  throw new InvalidProviderError(provider);
}

export function getProvider(id) {
  return parseProvider(id);
}

export function resolveProviderSubscription(provider, subscription) {
  if (provider.resolveSubscription) return provider.resolveSubscription(subscription);
  if (subscription != null) throw new Error(`${provider.label} does not support subscription selection`);
  return null;
}

export function listProviders() {
  return Object.values(PROVIDERS);
}

export function providerDetails(provider) {
  const descriptor = typeof provider === 'string' ? getProvider(provider) : provider;
  return {
    id: descriptor.id,
    label: descriptor.label,
    capabilities: { ...descriptor.capabilities },
    launch: {
      efforts: [...descriptor.efforts],
      ...(descriptor.listSubscriptions ? (({ subscriptions, error }) => ({ subscriptions, ...(error ? { subscriptionsError: error } : {}) }))(descriptor.listSubscriptions()) : {}),
      ...(descriptor.listModels ? { dynamicModels: true } : {}),
      ...(descriptor.accountLimits ? { accountLimits: true } : {}),
      // Static launch-time catalogs are omitted entirely for a provider
      // that doesn't define one (e.g. Codex today) rather than serialized
      // as an empty array, so the client's generic fallback
      // (provider-catalog.js/app.js) can tell "no static catalog" apart
      // from "catalog is empty".
      ...(descriptor.models ? { models: descriptor.models.map((m) => ({ ...m })) } : {}),
      ...(descriptor.effortOptions ? { effortOptions: descriptor.effortOptions.map((o) => ({ ...o })) } : {}),
    },
  };
}

export async function listAvailableProviders() {
  const checks = await Promise.all(listProviders().map(async (descriptor) => {
    try {
      return [descriptor, await descriptor.isAvailable()];
    } catch {
      return [descriptor, false];
    }
  }));
  return checks.filter(([, available]) => available).map(([descriptor]) => descriptor);
}
