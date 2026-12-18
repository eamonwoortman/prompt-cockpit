// Launcher (cwd picker + resume list), websocket wiring, and the core five
// features' client-side glue. Rendering lives in stream-view.js, input in
// compose.js/file-picker.js and the directory picker in dir-browser.js.
import { getOperatorToken, initOperatorGate } from '/operator-auth.js';
import { renderMessage, resetStreamView, prependHistory, isScrolledToBottom, setAutoCollapsePreviousGroup, setCommandSource } from '/stream-view.js';
import { initCompose } from '/compose.js';
import { initComposePill } from '/command-pill.js';
import { initFilePicker } from '/file-picker.js';
import { initDropTarget } from '/drop-target.js';
import { initCommandPicker } from '/command-picker.js';
import { initAskPicker } from '/ask-picker.js';
import { initModelPicker } from '/model-picker.js';
import { initDirBrowser } from '/dir-browser.js';
import { initTabChrome } from '/tab-chrome.js';
import { initStatsPanel } from '/stats-panel.js';
import { initSubscriptionLimits } from '/subscription-limits.js';
import { initPlanUsagePanel } from '/plan-usage-panel.js';
import { initHistoryPane } from '/history-pane.js';
import { initMcpPanel } from '/mcp-panel.js';
import { initPluginPanel } from '/plugin-panel.js';
import { initSessionControlsPanel } from '/session-controls-panel.js';
import { initApprovalPanel } from '/approval-panel.js';
import { initChainUi } from '/chain-ui.js';
import { initGlobalStatsPanel } from '/global-stats-panel.js';
import { initSettings, loadSettings, patchSettings } from '/settings.js';
import { initTurnChart } from '/turn-chart.js';
import { initDetailPane } from '/detail-pane.js';
import { initTerminalPanel } from '/terminal-panel.js';
import { diffFromResponse } from '/changes-model.js';
import { initSessionListPane } from '/session-list-pane.js';
import { initAutopilotPanel } from '/autopilot-panel.js';
import { initAutopilotForm } from '/autopilot-form.js';
import { initNotificationsPanel, openSuperagentView } from '/notifications-panel.js';
import { initQueuePanel } from '/queue-panel.js';
import { createPromptHistoryStore, fuzzyScore } from '/prompt-history.js';
import { initHistorySearch } from '/history-search.js';
import { PERMISSION_MODES } from '/permissions.js';
import { thinkingRulesFor, offBlockedReason, effortBlockedByOffReason } from '/thinking-rules.js';
import { createProviderCatalog, supportedEffortsForModel, visibleAccounts, visibleProviders } from '/provider-catalog.js';
import { createAgentLivenessTracker } from '/agent-liveness.js';
import { groupHome } from '/home-list.js';
import { appendSessionTitle, renderHomeList } from '/home-view.js';
import { providerPickerKind, runningDot, folderLabel } from '/home-format.js';

// Starts with the two providers understood by older servers. The launcher
// replaces this with /api/providers metadata once that request completes.
// Never infer Claude from an unrecognized provider id: a newer server may
// introduce Codex before this browser has provider-specific controls for it.
let providerCatalog = createProviderCatalog({ providers: ['claude', 'grok'] });

const streamEl = document.getElementById('stream');
const sessionLabelEl = document.getElementById('sessionLabel');
const stateLabelEl = document.getElementById('stateLabel');
const stateIconEl = document.getElementById('stateIcon');
const cwdInput = document.getElementById('cwdInput');
const startNameInput = document.getElementById('startNameInput');

// One dropdown for the agent and its account: option values are
// `<providerId>:<accountId>` (see targetValue/splitTarget below).
const startTargetSelect = document.getElementById('startTargetSelect');
const startSubscriptionError = document.getElementById('startSubscriptionError');
const targetLimits = new Map(); // providerId -> initSubscriptionLimits instance
// The radiogroup view of startTargetSelect (2-4 targets; see providerPickerKind).
const startProviderToggle = document.getElementById('startProviderToggle');
const startEffortLabel = document.getElementById('startEffortLabel');
const startModelSelect = document.getElementById('startModelSelect');
const startEffortSelect = document.getElementById('startEffortSelect');
const startClaudeEffortSelect = document.getElementById('startClaudeEffortSelect');
const browseBtn = document.getElementById('browseBtn');
const recentFoldersSelect = document.getElementById('recentFoldersSelect');
const resumeListEl = document.getElementById('resumeList');
const homeSearch = document.getElementById('homeHistorySearch');
const homeSearchStatus = document.getElementById('homeSearchStatus');
const runningNowEl = document.getElementById('runningNow');
const runningNowListEl = document.getElementById('runningNowList');
const modeBtn = document.getElementById('modeBtn');
const stopBtn = document.getElementById('stopBtn');
const toolRevealBtn = document.getElementById('toolRevealBtn');
const pendingTurnsBadge = document.getElementById('pendingTurnsBadge');
// Declared here (not down by forceIdleSession/disarmForceIdle, where this
// conceptually belongs) because initSettings()'s
// onPendingTurnsBadgeEnabledChange callback reads these synchronously
// during setup, well before this file reaches its forceIdle section - a
// `let` down there would still be in its temporal dead zone at that point.
const FORCE_IDLE_CONFIRM_WINDOW_MS = 2000;
let forceIdleArmed = false;
let forceIdleArmTimer = null;
let lastPendingTurnsCount = 0; // drives the badge's label text on the next arm/disarm
const thinkingBudgetBtn = document.getElementById('thinkingBudgetBtn');
const thinkingDisplayBtn = document.getElementById('thinkingDisplayBtn');
const thinkingErrorEl = document.getElementById('thinkingError');
const effortBtn = document.getElementById('effortBtn');
const effortErrorEl = document.getElementById('effortError');
const modelBadge = document.getElementById('modelBadge');
const diffBtn = document.getElementById('diffBtn');
const compactBtn = document.getElementById('compactBtn');
const reportStuckBtn = document.getElementById('reportStuckBtn');
const copyLastBtn = document.getElementById('copyLastBtn');
const exportBtn = document.getElementById('exportBtn');
const autoContinueLabel = document.getElementById('autoContinueLabel');
const autoContinueBtn = document.getElementById('autoContinueBtn');
const rateLimitBanner = document.getElementById('rateLimitBanner');
const closeSessionBtn = document.getElementById('closeSessionBtn');
const resetSessionBtn = document.getElementById('resetSessionBtn');
const settingsBtn = document.getElementById('settingsBtn');
const approvalBanner = document.getElementById('approvalBanner');
const approvalPlain = document.getElementById('approvalPlain');
const approvalHeading = document.getElementById('approvalHeading');
const approvalDetail = document.getElementById('approvalDetail');
const approveBtn = document.getElementById('approveBtn');
const rejectBtn = document.getElementById('rejectBtn');
const alwaysAllowScope = document.getElementById('alwaysAllowScope');
const alwaysAllowToolName = document.getElementById('alwaysAllowToolName');
const planReviewControls = document.getElementById('planReviewControls');
const planFeedbackText = document.getElementById('planFeedbackText');
const planNoteText = document.getElementById('planNoteText');
const questionForm = document.getElementById('questionForm');
const loadHistoryBar = document.getElementById('loadHistoryBar');
const loadHistoryBtn = document.getElementById('loadHistoryBtn');
const agentsBar = document.getElementById('agentsBar');
const agentsBtn = document.getElementById('agentsBtn');
const agentsList = document.getElementById('agentsList');
const turnChartToggleBtn = document.getElementById('turnChartToggleBtn');
const taskPanelToggleBtn = document.getElementById('taskPanelToggleBtn');
const detailPaneToggleBtn = document.getElementById('detailPaneToggleBtn');
const terminalPanel = initTerminalPanel();
const copyToast = document.getElementById('copyToast');
const noticeToast = document.getElementById('noticeToast');
const statsPanel = initStatsPanel({ el: document.getElementById('statsPanel') });
const planUsagePanel = initPlanUsagePanel({
  dialog: document.getElementById('settingsModal'),
  panel: document.getElementById('settingsPlanUsage'),
  refreshButton: document.getElementById('planUsageRefreshBtn'),
  checked: document.getElementById('planUsageChecked'),
  body: document.getElementById('planUsageBody'),
  report: document.getElementById('planUsageClaudeReport'),
  getAccounts: () => visibleProviders(providerCatalog.list()).flatMap((provider) => targetAccounts(provider.id).map((account) => ({
    provider, account, key: targetValue(provider.id, account.id),
  }))),
  getCurrentAccount: () => sessionId ? targetValue(currentProvider, currentSubscription) : null,
});

// Metric/exclude-cache-miss picks persist across reloads - read before
// initTurnChart() runs since that call rebuilds metricSelect's <option>s
// (always selecting 'cost') and captures excludeCacheMissCheckbox's checked
// state into a closured variable at call time, so the checkbox needs its
// persisted value in place first, and the select needs it re-applied after.
const persistedTurnChartPrefs = loadSettings();
const turnChartMetricSelect = document.getElementById('turnChartMetric');
const turnChartExcludeCacheMissCheckbox = document.getElementById('turnChartExcludeCacheMissBtn');
if (turnChartExcludeCacheMissCheckbox) turnChartExcludeCacheMissCheckbox.checked = Boolean(persistedTurnChartPrefs.turnChartExcludeCacheMisses);

// Docked tool-call detail pane (Trajectory-style redesign) - always shows
// either the most recently rendered tool call ("live") or whichever row got
// clicked ("pinned"), see detail-pane.js's own comment for the exact
// pin/follow semantics. Created before turnChart (below) so the chart's own
// onSelectToolCall callback can close over it.
const detailPane = initDetailPane({
  panel: document.getElementById('detailPane'),
  headerLabel: document.getElementById('detailPaneLabel'),
  followLiveBtn: document.getElementById('detailPaneFollowLiveBtn'),
  tabButtons: [...document.querySelectorAll('#detailPane .detail-tab')],
  body: document.getElementById('detailPaneBody'),
  resizeHandle: document.getElementById('detailPaneResizeHandle'),
  initialWidth: persistedTurnChartPrefs.detailPaneWidth,
  onWidthChange: (width) => patchSettings({ detailPaneWidth: width }),
  tasksToggleBtn: taskPanelToggleBtn,
  offsetTarget: document.documentElement,
  getSubscription: () => currentSubscription,
  onAddDiffToPrompt: (text) => compose.appendText(text),
  loadDiff: async (mode) => {
    if (!sessionId) return { diff: '', error: 'no live session' };
    const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/diff?mode=${encodeURIComponent(mode)}`, { headers: { authorization: `Bearer ${sessionToken}` } });
    return diffFromResponse(res);
  },
});
document.getElementById('detailPaneCollapseBtn').addEventListener('click', () => settings.setDetailPaneEnabled(false));

// Header's server-wide session count + read-only list, overriding
// #detailPane's docked slot while open (session-list-pane.js). Independent
// of any live session in this tab - stays wired up even on the launcher
// screen, since "what else is running" is exactly what it's for there too.
const sessionListPane = initSessionListPane({
  panel: document.getElementById('sessionListPane'),
  body: document.getElementById('sessionListBody'),
  closeBtn: document.getElementById('sessionListCloseBtn'),
  countBtn: document.getElementById('sessionCountBtn'),
  headerEl: document.querySelector('.app-header'),
  handshakeRow: document.getElementById('handshakeRow'),
  handshakeValue: document.getElementById('handshakeValue'),
  handshakeCopyBtn: document.getElementById('handshakeCopyBtn'),
  handshakeRegenBtn: document.getElementById('handshakeRegenBtn'),
  getSelfId: () => sessionId,
  // Real cross-tab switching isn't possible from script (see
  // session-list-pane.js's module comment) - flag this tab the same way an
  // unfocused finished turn already does, so the user can find it in their
  // own tab strip.
  onFocusRequested: () => tabChrome.setNeedsAttention(true),
  resizeHandle: document.getElementById('sessionListResizeHandle'),
  initialWidth: persistedTurnChartPrefs.sessionListPaneWidth,
  onWidthChange: (width) => patchSettings({ sessionListPaneWidth: width }),
});

// Pilots/Logs pane for the auto-pilot supervisor - same fixed-overlay/measured-
// top/resizable pattern as sessionListPane above.
const autopilotPanel = initAutopilotPanel({
  panel: document.getElementById('autopilotPane'),
  body: document.getElementById('autopilotBody'),
  tabsEl: document.getElementById('autopilotTabs'),
  headerEl: document.querySelector('.app-header'),
  toggleBtn: document.getElementById('autopilotBtn'),
  closeBtn: document.getElementById('autopilotCloseBtn'),
  newBtn: document.getElementById('autopilotNewBtn'),
  spendEl: document.getElementById('autopilotSpend'),
  resizeHandle: document.getElementById('autopilotResizeHandle'),
  // Same persistence pair sessionListPane above uses.
  initialWidth: persistedTurnChartPrefs.autopilotPaneWidth,
  onWidthChange: (width) => patchSettings({ autopilotPaneWidth: width }),
  onEdit: (pilot) => autopilotForm.openEdit(pilot),
  onCreate: () => autopilotForm.openCreate(),
  onOpenRun: (open, label) => historyPane.open({
    sessionId: open.providerSessionId,
    cwd: open.cwd,
    provider: open.provider,
    label,
    assistantLabel: providerCatalog.label(open.provider),
  }),
  providerLabel: (id) => providerCatalog.label(id),
});

const autopilotForm = initAutopilotForm({
  modal: document.getElementById('autopilotFormModal'),
  form: document.getElementById('autopilotForm'),
  titleEl: document.getElementById('autopilotFormTitle'),
  errorEl: document.getElementById('autopilotFormError'),
  cancelBtn: document.getElementById('apCancelBtn'),
  browseBtn: document.getElementById('apBrowseBtn'),
  getProviderCatalog: () => providerCatalog,
  openDirBrowser: (start, onSelect) => dirBrowser.open(start || '', onSelect),
  onSaved: () => autopilotPanel.refresh(),
  fields: {
    name: document.getElementById('apName'),
    cwd: document.getElementById('apCwd'),
    provider: document.getElementById('apProvider'),
    model: document.getElementById('apModel'),
    effort: document.getElementById('apEffort'),
    mode: document.getElementById('apMode'),
    prompt: document.getElementById('apPrompt'),
    everyMinutes: document.getElementById('apEveryMinutes'),
    windowEnabled: document.getElementById('apWindowEnabled'),
    windowRow: document.getElementById('apWindowRow'),
    windowFrom: document.getElementById('apWindowFrom'),
    windowTo: document.getElementById('apWindowTo'),
    weekdays: document.getElementById('apWeekdays'),
    gateEnabled: document.getElementById('apGateEnabled'),
    gateRow: document.getElementById('apGateRow'),
    gateCommand: document.getElementById('apGateCommand'),
    gateTimeout: document.getElementById('apGateTimeout'),
    inputPolicy: document.getElementById('apInputPolicy'),
    inputPolicyRow: document.getElementById('apInputPolicyRow'),
    modeWarn: document.getElementById('apModeWarn'),
    inputPolicyWarn: document.getElementById('apInputPolicyWarn'),
    gateWarn: document.getElementById('apGateWarn'),
    windowWarn: document.getElementById('apWindowWarn'),
    maxStallMinutes: document.getElementById('apMaxStallMinutes'),
    schedulePreview: document.getElementById('apSchedulePreview'),
  },
});

const superagentBtn = document.getElementById('superagentBtn');
superagentBtn.addEventListener('click', () => openSuperagentView());

initNotificationsPanel({
  button: document.getElementById('notificationsBtn'),
  panel: document.getElementById('notificationsPanel'),
  headerEl: document.querySelector('.app-header'),
  superagentButton: superagentBtn,
  // Not `autopilotBtn.click()`: that toggles, so it would CLOSE the pane
  // whenever it was already open. Open explicitly and force the Pilots tab,
  // since an operator sitting on Logs would otherwise see no pilot list.
  onOpenPilots: () => {
    autopilotPanel.openPane();
    autopilotPanel.selectTab('pilots');
  },
});

const operatorGate = initOperatorGate({
  banner: document.getElementById('operatorGate'),
  input: document.getElementById('operatorTokenInput'),
  saveBtn: document.getElementById('operatorTokenSave'),
  onSaved: () => {
    applyAvailableProviders();
    sessionListPane.refreshCount();
    retryAttach();
  },
});

document.getElementById('newSessionTabBtn').addEventListener('click', () => {
  // Plain location.href reuse is what caused the duplicate-session bug -
  // see discardInheritedSessionOnNewTab's comment above. `newTab=1` tells
  // the new tab to discard the sessionStorage it inherits from us.
  const url = new URL(window.location.origin + window.location.pathname);
  url.searchParams.set('newTab', '1');
  window.open(url, '_blank');
});

// Click is an explicit ask to inspect this call - un-collapse a dismissed pane
// rather than only painting .selected on a display:none box.
function selectLiveToolCall(container, id) {
  sessionListPane.closePane(); // inspecting a tool call always wins over the session-list override
  terminalPanel.showDetails();
  detailPane.selectToolCall(container, id);
  if (!settings.isDetailPaneEnabled()) settings.setDetailPaneEnabled(true);
}

// Delegated reply's "show full trace" corner button (stream-view.js's
// attachDelegatedTrace) - same open-and-enable-the-pane pattern as a tool
// call click above, just showing plain text instead of a tool-call record.
function selectDelegatedTrace(container, queueId, label, text) {
  sessionListPane.closePane();
  terminalPanel.showDetails();
  detailPane.showText(container, queueId, label, text);
  if (!settings.isDetailPaneEnabled()) settings.setDetailPaneEnabled(true);
}

// Agent (Task) tool row click (stream-view.js) - tails the subagent's own
// transcript (src/agent-transcript.js) inline in the detail pane's Agent tab
// (detail-pane.js), which only ever otherwise has this call's initial
// prompt/final result, never the subagent's own tool calls as they happen.
function openAgentTab(block) {
  // Subagent transcripts only exist on disk under
  // ~/.claude/projects/**/subagents (agent-transcript.js) - a Claude-only
  // artifact, so waiting never helps
  // for a Grok/Codex session; that's a different condition from Claude just
  // not having reported its session id yet.
  const supportsSubagentTranscripts = currentCapabilities?.subagentTranscripts ?? (currentProvider === 'claude');
  if (!supportsSubagentTranscripts) {
    alert('Subagent transcripts are only available for Claude sessions.');
    return;
  }
  if (!currentProviderSessionId) {
    alert("This session's transcript id isn't known yet - try again in a moment.");
    return;
  }
  const label = typeof block.input?.description === 'string' ? block.input.description : '';
  if (!settings.isDetailPaneEnabled()) settings.setDetailPaneEnabled(true);
  detailPane.showAgent(currentProviderSessionId, block.id, label);
}

const turnChart = initTurnChart({
  panel: document.getElementById('turnChartPanel'),
  svg: document.getElementById('turnChart'),
  axisEl: document.getElementById('turnChartAxis'),
  axisRightEl: document.getElementById('turnChartAxisRight'),
  initialAxisPosition: persistedTurnChartPrefs.turnChartAxisPosition,
  metricSelect: turnChartMetricSelect,
  scrollContainer: streamEl,
  excludeCacheMissCheckbox: turnChartExcludeCacheMissCheckbox,
  sliderTrack: document.getElementById('turnChartSlider'),
  sliderThumb: document.getElementById('turnChartSliderThumb'),
  // Clicking a cost-graph bar now also pins the detail pane to that turn's
  // (first) tool call, not just scroll-and-highlight - see turn-chart.js's
  // selectIndex.
  onSelectToolCall: selectLiveToolCall,
});

// Settings > Display's "Cost graph y-axis labels" select - same persist-only
// wiring as turnChartMetricSelect above, except there's no rebuild-on-init
// to race: this select's options are static markup, so the persisted value
// can just be applied directly with no synthetic change event needed.
const turnChartAxisPositionSelect = document.getElementById('turnChartAxisPositionBtn');
if (turnChartAxisPositionSelect) {
  turnChartAxisPositionSelect.value = persistedTurnChartPrefs.turnChartAxisPosition || 'left';
  turnChartAxisPositionSelect.addEventListener('change', () => {
    patchSettings({ turnChartAxisPosition: turnChartAxisPositionSelect.value });
    turnChart.setAxisPosition(turnChartAxisPositionSelect.value);
  });
}

const persistedTurnChartMetric = persistedTurnChartPrefs.turnChartMetric;
const escapedTurnChartMetric = persistedTurnChartMetric
  ? (typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
    ? CSS.escape(persistedTurnChartMetric)
    : String(persistedTurnChartMetric).replace(/["\\]/g, '\\$&'))
  : '';
if (persistedTurnChartMetric && turnChartMetricSelect.querySelector(`option[value="${escapedTurnChartMetric}"]`)) {
  turnChartMetricSelect.value = persistedTurnChartMetric;
  turnChartMetricSelect.dispatchEvent(new Event('change'));
}
turnChartMetricSelect.addEventListener('change', () => patchSettings({ turnChartMetric: turnChartMetricSelect.value }));
if (turnChartExcludeCacheMissCheckbox) {
  turnChartExcludeCacheMissCheckbox.addEventListener('change', () =>
    patchSettings({ turnChartExcludeCacheMisses: turnChartExcludeCacheMissCheckbox.checked }),
  );
}

function sendWs(payload) {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    showNotice('Not connected - reconnecting...');
    return false;
  }
  ws.send(JSON.stringify(payload));
  return true;
}

const queuePanel = initQueuePanel({
  panel: document.getElementById('queuePanel'),
  listEl: document.getElementById('queueList'),
  onReorder: (queueIds) => sendWs({ type: 'queue-reorder', queueIds }),
  onRemove: (queueId) => sendWs({ type: 'queue-remove', queueId }),
  onSendNow: (queueId) => sendWs({ type: 'queue-send-now', queueId }),
});
const historyPane = initHistoryPane({
  modal: document.getElementById('historyModal'),
  body: document.getElementById('historyBody'),
  closeButton: document.getElementById('historyCloseBtn'),
  titleEl: document.getElementById('historyTitle'),
  exportButton: document.getElementById('historyExportBtn'),
});

let ws = null;
let sessionId = null;
let sessionToken = null;
let currentMode = 'default';
let availableCommands = [];
setCommandSource(streamEl, () => availableCommands);
let availableAgents = []; // Query.supportedAgents(), fetched once on connect - see the `if (!reconnect)` block below
// Sticky "default agent" set by clicking a roster entry (renderAgentsList) -
// null means no forced delegation. Applied client-side only (see onSend
// below): there's no SDK hook to force a subagent, so this just prefixes an
// instruction onto the outgoing text. Not synced across tabs/reconnects.
let selectedAgentName = null;
let currentModel = null; // set from cockpit:hello/state - see applySession
let currentProvider = 'claude';
let currentCapabilities = {};
let currentCwd = null; // set from cockpit:hello/state - see applySession; used by the export-session route
// The provider-native conversation id, distinct from Cockpit's live-session
// id. Older servers call it `claudeSessionId`; newer ones expose the neutral
// `providerSessionId`. The export route currently uses it as a transcript
// key, so keep the button disabled until it is known.
let currentProviderSessionId = null;
let currentSubscription = null;
let currentSessionName = null; // session.name - the durable title (session-titles.js), if this session has one

function sessionProviderLabel() {
  return providerCatalog.label(currentProvider);
}

// Compose-box addressee: the session's own name when it has one (launcher
// "Name" field / rename), otherwise Claude or Grok. Used by the placeholder
// so a Grok tab never still says "Message Claude...".
function sessionAddressName() {
  return currentSessionName || sessionProviderLabel();
}

function composePlaceholder() {
  return `Message ${sessionAddressName()}... (Enter to send, Shift+Enter for newline, @ for files, / for commands)`;
}
let cachedModels = null; // Query.supportedModels() result, fetched once per session for /model or Settings
let settingsEffortModelsPending = false;
// Declared here above dynamicModelCatalog/fillSettingsEffortSelect so top-level
// init (and dynamic-provider calls) cannot hit a TDZ ReferenceError before fillStartModels().
let startModelCatalog = [];
let startModelCatalogProvider = null;
// Whether the plugin panel has already paid its one reload cost for this
// session (B2) - opening Settings repeatedly used to re-run reload-plugins
// (and its side effect of reloading commands/agents/MCP servers) every
// single time, which is both wasteful and mutates live session state just
// from opening a modal. Reset to false on every fresh connect() below.
let pluginsLoadedForSession = false;
let hasFileCheckpointing = true; // set from cockpit:hello/state - see applySession
let canForkConversation = true;
let rewindIncludesSelectedTurn = false; // provider capability, not a provider-id branch
let turnIndexUnreliable = false; // set from cockpit:hello/state - hides the rewind button entirely, see applySession

// Reconnect: the highest event seq rendered so far (event-log.js),
// sent back as `since` on the next connect so the server can send only the
// delta instead of the whole visible transcript again. Reset to 0 whenever
// a session is entered fresh (new start, resume, rewind fork) - only an
// actual reconnect to the *same* session carries it forward.
let lastSeq = 0;
let reconnectAttempt = 0;
let reconnectTimer = null;
let historyLoadGen = 0;
let sessionTransitionGen = 0;
let startingSession = false;
// Debug capture only (reportStuckBtn below) - epoch ms of the last message
// this socket actually received, so a report can show "stuck for Ns" rather
// than just the state label's word.
let lastMessageAt = null;
// Set right before a deliberate disconnect (closing the session, leaving
// for the launcher) so ws.onclose knows not to schedule a reconnect for it.
let intentionalClose = false;
let previousState = null; // drives the "turn finished while unfocused" needs-attention signal

const tabChrome = initTabChrome();

const approvalPanel = initApprovalPanel({
  approvalBanner: document.getElementById('approvalBanner'),
  approvalPlain: document.getElementById('approvalPlain'),
  approvalHeading: document.getElementById('approvalHeading'),
  approvalDetail: document.getElementById('approvalDetail'),
  approveBtn: document.getElementById('approveBtn'),
  rejectBtn: document.getElementById('rejectBtn'),
  alwaysAllowScope: document.getElementById('alwaysAllowScope'),
  alwaysAllowToolName: document.getElementById('alwaysAllowToolName'),
  planReviewControls: document.getElementById('planReviewControls'),
  planFeedbackText: document.getElementById('planFeedbackText'),
  planNoteText: document.getElementById('planNoteText'),
  questionForm: document.getElementById('questionForm'),
  approvalQueueCountEl: document.getElementById('approvalQueueCount'),
  gitPushModal: document.getElementById('gitPushApprovalModal'),
  gitPushCommandEl: document.getElementById('gitPushCommand'),
  gitPushErrorEl: document.getElementById('gitPushApprovalError'),
  gitPushTitleEl: document.getElementById('gitPushApprovalTitle'),
  gitPushMessageEl: document.getElementById('gitPushApprovalMessage'),
  gitPushAllowBtn: document.getElementById('gitPushAllowBtn'),
  gitPushBlockBtn: document.getElementById('gitPushBlockBtn'),
  detailPane,
  tabChrome,
  isLiveWorker: () => document.body.classList.contains('live-worker'),
  postDecision: (payload) => fetch(`/api/sessions/${encodeURIComponent(sessionId)}/approval-decision`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...authHeaders() },
    body: JSON.stringify(payload),
  }),
  sendFollowUpInput: (text) => sendWs({ type: 'input', text }),
});

const ACTIVE_SESSION_KEY = 'cockpit:activeSession';

function saveActiveSession(id, token) {
  try {
    // sessionStorage, not localStorage: this must stay scoped to *this* tab.
    // localStorage is shared across every tab on the origin, so a second tab
    // opened to the same URL would read tab 1's session here and silently
    // rejoin it (see rejoinActiveSession) instead of showing the launcher -
    // which defeats having 2-3 independent sessions open at once.
    sessionStorage.setItem(ACTIVE_SESSION_KEY, JSON.stringify({ id, token }));
  } catch {
    // sessionStorage can throw (private browsing, quota) - reconnect-on-reload
    // just won't work this time, nothing else depends on it.
  }
}

function loadActiveSession() {
  try {
    const raw = sessionStorage.getItem(ACTIVE_SESSION_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function clearActiveSession() {
  try {
    sessionStorage.removeItem(ACTIVE_SESSION_KEY);
  } catch {
    // ignore, see saveActiveSession
  }
}

// A same-origin tab opened by script gets a *copy* of the opener's
// sessionStorage, not an empty one - so a new tab would otherwise inherit
// cockpit:activeSession and silently reattach to the SAME session instead
// of showing the launcher. `?newTab=1` is a one-shot marker: on load,
// before rejoinActiveSession runs, it clears the inherited copy.
(function discardInheritedSessionOnNewTab() {
  const url = new URL(window.location.href);
  if (!url.searchParams.has('newTab')) return;
  clearActiveSession();
  url.searchParams.delete('newTab');
  history.replaceState(null, '', url);
})();

// Opening a pilot's session from the notification bell. Same sessionStorage
// trap as ?newTab=1 above: per the HTML spec a script-opened same-origin tab
// gets a COPY of the opener's sessionStorage, so without clearing it first
// rejoinActiveSession() below silently reattaches this tab to the OPENER's
// session instead of the pilot's.
//
// The token deliberately is not in the URL - it is fetched from
// /api/sessions/:id/attach-token, which is operator-gated (like every /api/
// route) and scoped server-side to pilot-owned sessions.
const attachSessionId = (() => {
  const url = new URL(window.location.href);
  const id = url.searchParams.get('attach');
  if (!id) return null;
  clearActiveSession();               // MUST happen before rejoinActiveSession
  url.searchParams.delete('attach');
  history.replaceState(null, '', url);
  return id;
})();

// Set when the attach was refused for want of the operator token: the ?attach=
// is already gone from the URL, so saving the token is what retries it. Once
// only, so a later token save does not pull the tab back to that session.
let attachAwaitsToken = false;

function retryAttach() {
  if (!attachAwaitsToken) return;
  attachAwaitsToken = false;
  adoptAttachedSession().then((ok) => ok && rejoinActiveSession());
}

async function adoptAttachedSession() {
  if (!attachSessionId) return false;
  try {
    const res = await fetch(`/api/sessions/${encodeURIComponent(attachSessionId)}/attach-token`);
    if (res.status === 401) attachAwaitsToken = true;
    if (!res.ok) {
      const { error } = await res.json().catch(() => ({}));
      console.warn(`could not attach to ${attachSessionId}: ${error || res.status}`);
      return false;
    }
    const { id, token } = await res.json();
    saveActiveSession(id, token);
    return true;
  } catch (err) {
    console.warn(`could not attach to ${attachSessionId}:`, err);
    return false;
  }
}

// A chain continues the work in a new browser tab, leaving this one on the old
// session. A script-opened tab gets a copy of our sessionStorage, so point our
// active-session entry at the new session just for the open, then put it back.
// If the browser blocks the popup (no user gesture, e.g. an auto-chain), fall
// back to switching this tab.
function openChainedSession(newSession) {
  let previous = null;
  try { previous = sessionStorage.getItem(ACTIVE_SESSION_KEY); } catch { /* see saveActiveSession */ }
  saveActiveSession(newSession.id, newSession.token);
  const url = new URL(window.location.origin + window.location.pathname);
  const opened = window.open(url, '_blank');
  try {
    if (previous === null) sessionStorage.removeItem(ACTIVE_SESSION_KEY);
    else sessionStorage.setItem(ACTIVE_SESSION_KEY, previous);
  } catch { /* see saveActiveSession */ }
  if (!opened) connect(newSession.id, newSession.token);
}

// Last 3 unique folders a session was started in, most-recent-first, so the
// launcher can offer them as a dropdown instead of retyping/re-browsing the
// same path every time. Client-side only (localStorage) - the server has no
// notion of "recent", it just takes whatever cwd a start request sends.
const RECENT_FOLDERS_KEY = 'cockpit:recentFolders';
const MAX_RECENT_FOLDERS = 3;

function loadRecentFolders() {
  try {
    const raw = localStorage.getItem(RECENT_FOLDERS_KEY);
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function rememberRecentFolder(cwd) {
  if (!cwd) return;
  const list = [cwd, ...loadRecentFolders().filter((f) => f !== cwd)].slice(0, MAX_RECENT_FOLDERS);
  try {
    localStorage.setItem(RECENT_FOLDERS_KEY, JSON.stringify(list));
  } catch {
    // ignore, see saveActiveSession
  }
  renderRecentFolders();
}

function renderRecentFolders() {
  const list = loadRecentFolders();
  recentFoldersSelect.innerHTML = '<option value="">🕘</option>';
  for (const cwd of list) {
    const opt = document.createElement('option');
    opt.value = cwd;
    opt.textContent = cwd;
    recentFoldersSelect.append(opt);
  }
  if (list.length) recentFoldersSelect.setAttribute('data-has-options', '');
  else recentFoldersSelect.removeAttribute('data-has-options');
}

recentFoldersSelect.addEventListener('change', () => {
  if (recentFoldersSelect.value) cwdInput.value = recentFoldersSelect.value;
  recentFoldersSelect.value = '';
});

renderRecentFolders();

// Session-scoped /api/sessions/:id/* routes require this now, same as the
// websocket already did - they were reachable by any page's cross-origin
// fetch with only the session id (no secret) to guess, since the id is a
// UUID but was never actually checked. See server.js's handleSessionRoute.
function authHeaders() {
  return { authorization: `Bearer ${sessionToken}` };
}

// All suggestion pickers use the .show class (.dropdown-panel in style.css).
function isSuggestionPickerOpen() {
  return Boolean(document.querySelector('.dropdown-panel.show'));
}

// Persisted prompt history + Ctrl+R fuzzy search - one store
// shared by compose.js's Up/Down recall and history-search.js's dropdown,
// see prompt-history.js's module comment. setCwd() is called from
// applySession() below once a session's cwd is known.
const promptHistory = createPromptHistoryStore();
initHistorySearch({
  textarea: document.getElementById('composeInput'),
  dropdown: document.getElementById('historySuggestions'),
  getEntries: () => promptHistory.list(),
  fuzzyScore,
  isPickerOpen: isSuggestionPickerOpen,
});

const compose = initCompose({
  textarea: document.getElementById('composeInput'),
  sendButton: document.getElementById('sendBtn'),
  resizeHandle: document.getElementById('composeResizeHandle'),
  streamEl,
  isScrolledToBottom,
  isPickerOpen: isSuggestionPickerOpen,
  promptHistory,
  sendGroupEl: document.getElementById('composeSendGroup'),
  // Returning false tells compose.js the message was NOT delivered, so it keeps the typed text.
  onSend: (text) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      showNotice('Not connected - reconnecting. Your message is still in the box; send it again in a moment.');
      return false;
    }
    // Cross-session delegation - `/ask <Name>: <text>`,
    // colon required, name is everything up to the first colon (trimmed).
    // Checked before the agent-prefix logic below: a delegate command must
    // never get wrapped in a Task-tool instruction or sent as a plain
    // 'input' turn - it's routed to a different session entirely.
    const trimmed = text.trim();
    const delegateMatch = /^\/ask\s+([^:]+):\s*([\s\S]+)$/i.exec(trimmed);
    if (delegateMatch) {
      const targetName = delegateMatch[1].trim();
      const task = delegateMatch[2].trim();
      ws.send(JSON.stringify({ type: 'delegate', targetName, text: task }));
      return;
    }
    // A malformed /ask (missing the colon, or nothing after it) must not
    // fall through to the plain-input path below - that would ship the
    // literal text "/ask ..." to this session's own model, which has no way
    // to know it's a misfired cockpit command and tries (and fails) to
    // resolve it as one of ITS OWN slash commands instead.
    if (/^\/ask\b/i.test(trimmed)) {
      alert('To send to a session, use: /ask <Name>: <text>\n(e.g. "/ask Grok: send to session Grok this text")');
      return false;
    }
    // Sticky agent prefix (see selectedAgentName above) - a plain
    // instruction, visible in the transcript like anything typed by hand.
    // Never applied to a slash command: those resolve server-side before
    // any model turn. Agent name is JSON-stringified to avoid breakout.
    const outgoing = selectedAgentName && !text.startsWith('/')
      ? `Use the Task tool with subagent_type: ${JSON.stringify(selectedAgentName)} to handle this request: ${text}`
      : text;
    ws.send(JSON.stringify({ type: 'input', text: outgoing }));
  },
});
compose.setEnabled(false);
initComposePill({
  textarea: document.getElementById('composeInput'),
  backdrop: document.getElementById('composeBackdrop'),
  getCommands: () => availableCommands,
  isPickerOpen: isSuggestionPickerOpen,
});

initFilePicker({
  textarea: document.getElementById('composeInput'),
  dropdown: document.getElementById('fileSuggestions'),
  getSessionId: () => sessionId,
  getSessionToken: () => sessionToken,
  getCustomFolders: () => settings.getCustomFolders(),
});

initDropTarget({
  textarea: document.getElementById('composeInput'),
  getSessionId: () => sessionId,
  getSessionToken: () => sessionToken,
});

initModelPicker({
  textarea: document.getElementById('composeInput'),
  dropdown: document.getElementById('modelSuggestions'),
  fetchModels,
  getCurrentModel: () => currentModel,
  onSelect: selectModel,
});

initCommandPicker({
  textarea: document.getElementById('composeInput'),
  dropdown: document.getElementById('commandSuggestions'),
  getCommands: () => availableCommands,
});

initAskPicker({
  textarea: document.getElementById('composeInput'),
  dropdown: document.getElementById('askSuggestions'),
  listSessions: async () => {
    const res = await fetch('/api/sessions');
    if (!res.ok) return [];
    return res.json();
  },
  getSelfId: () => sessionId,
  getCwd: () => currentCwd,
});

// Shared "fetch a /api/sessions/:id/* route, parse JSON, throw the server's
// own error message on !ok" shape - every read/write call in this file that
// isn't already doing its own optimistic-UI-plus-alert() handling (selectModel,
// setMode, etc.) used to repeat this by hand.
async function sessionFetch(path, opts = {}) {
  const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}${path}`, {
    ...opts,
    headers: { ...authHeaders(), ...(opts.headers || {}) },
  });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || res.statusText);
  return res.json();
}

// Query.supportedModels() (same shape as supportedCommands(), server.js's
// 'models' route) - fetched lazily on first /model rather than eagerly on
// connect like commands, since picking a model is rare enough not to be
// worth a request every session start. Cached per session; reset on a
// fresh connect() below.
async function fetchModels() {
  if (cachedModels) return cachedModels;
  cachedModels = await sessionFetch('/models');
  return cachedModels;
}

async function selectModel(model) {
  try {
    const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/model`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ model }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      alert(`could not switch model: ${err.error || res.statusText}`);
    }
    // On success, the server pushes the confirmed model back via cockpit:state.
  } catch (err) {
    alert(`could not switch model: ${err.message || err}`);
  }
}

// MCP servers panel (settings modal) - same fetch/throw shape as
// fetchModels/selectModel above. No caching (unlike fetchModels): status can
// change any time and this only runs on-demand (modal open / manual
// refresh), so a stale cache would defeat the point.
async function fetchMcpStatus() {
  return sessionFetch('/mcp');
}

async function toggleMcpServer(name, enabled) {
  await sessionFetch('/mcp-toggle', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, enabled }),
  });
}

async function reconnectMcpServerApi(name) {
  await sessionFetch('/mcp-reconnect', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name }),
  });
}

async function authenticateMcpServer(name) {
  const result = await sessionFetch('/mcp-auth', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name }),
  });
  return result.authorizationUrl;
}

const mcpPanel = initMcpPanel({
  listEl: document.getElementById('mcpServerList'),
  refreshButton: document.getElementById('mcpRefreshBtn'),
  fetchStatus: fetchMcpStatus,
  toggleServer: toggleMcpServer,
  reconnectServer: reconnectMcpServerApi,
  authenticateServer: authenticateMcpServer,
});

// Plugins panel (settings modal) - loadOrReloadPlugins reuses reloadPlugins()
// too: Query has no plain listPlugins(), only reload-and-return-list, so
// opening the panel first pays the same reload cost a manual "Reload
// plugins" click would. See pluginsLoadedForSession for why not every open.
async function loadOrReloadPlugins() {
  const result = await reloadPluginsApi();
  return result.plugins || [];
}

async function reloadPluginsApi() {
  const result = await sessionFetch('/reload-plugins', { method: 'POST' });
  // reload-plugins reloads commands/agents/MCP servers too as an SDK-side
  // effect, but that doesn't go through the normal message loop that pushes
  // a commands_changed event - so without this, the "/" picker and agents
  // roster silently go stale the moment plugins are reloaded.
  refreshCommandsAndAgents();
  return result;
}

// Guards refreshCommandsAndAgents against a stale in-flight fetch from a
// session that was torn down (resetSession) or replaced (rewind fork)
// landing after a newer session's own fetch and clobbering its fresh
// commands/agents list - same generation-counter pattern as loadResumable's
// resumableGen above.
let commandsAndAgentsGen = 0;

// Fetches the current command/agent lists fresh and swaps them in. Used both
// on a brand-new connect() and after any plugin reload (see reloadPluginsApi
// above) - the only two things that can actually change what's in them.
function refreshCommandsAndAgents() {
  if (!sessionId) return;
  const gen = ++commandsAndAgentsGen;
  const forSessionId = sessionId;
  fetch(`/api/sessions/${encodeURIComponent(forSessionId)}/commands`, { headers: authHeaders() })
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
    .then((cmds) => {
      if (gen !== commandsAndAgentsGen || forSessionId !== sessionId) return;
      availableCommands = Array.isArray(cmds) ? cmds : [];
    }).catch(() => {});
  fetch(`/api/sessions/${encodeURIComponent(forSessionId)}/agents`, { headers: authHeaders() })
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
    .then((agents) => {
      if (gen !== commandsAndAgentsGen || forSessionId !== sessionId) return;
      availableAgents = Array.isArray(agents) ? agents : [];
      agentsBtn.hidden = availableAgents.length === 0;
      // A previously-armed agent may no longer exist post-reload - drop it
      // silently rather than keep prefixing sends with a subagent_type the
      // roster no longer lists.
      if (selectedAgentName && !availableAgents.some((a) => a.name === selectedAgentName)) {
        selectedAgentName = null;
        applyAgentArmedIndicator();
      }
      if (agentsList.children.length) renderAgentsList(); // re-render if the roster dropdown was already open/populated
    }).catch(() => {});
}

async function setPluginEnabledApi(pluginKey, enabled) {
  await sessionFetch('/plugin-enabled', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pluginKey, enabled }),
  });
}

const pluginPanel = initPluginPanel({
  listEl: document.getElementById('pluginList'),
  reloadButton: document.getElementById('pluginReloadBtn'),
  warningEl: document.getElementById('pluginWarning'),
  fetchPlugins: loadOrReloadPlugins,
  reloadPlugins: reloadPluginsApi,
  setPluginEnabled: setPluginEnabledApi,
});

// Stats tab (settings modal) - all-projects usage stats. No sessionId
// dependency (unlike mcpPanel/pluginPanel above): it reads ~/.claude/projects
// directly, so it works even pre-session. Lazy-loaded on the tab's own first
// click (a real transcript scan, not a cheap status GET) rather than on
// every modal open.
const globalStatsPanel = initGlobalStatsPanel({
  statusEl: document.getElementById('statsStatus'),
  rangeSelect: document.getElementById('statsRangeBtn'),
  refreshButton: document.getElementById('statsRefreshBtn'),
  viewButtons: document.querySelectorAll('[data-stats-view]'),
  sections: {
    activity: document.getElementById('statsActivity'),
    cost: document.getElementById('statsCost'),
  },
});
document.querySelector('[data-settings-tab="stats"]')?.addEventListener('click', () => globalStatsPanel.ensureLoaded());

const dirBrowser = initDirBrowser({
  modal: document.getElementById('dirBrowserModal'),
  pathLabel: document.getElementById('dirPath'),
  list: document.getElementById('dirList'),
  upButton: document.getElementById('dirUpBtn'),
  selectButton: document.getElementById('dirSelectBtn'),
  cancelButton: document.getElementById('dirCancelBtn'),
  onSelect: (path) => {
    cwdInput.value = path;
  },
});
browseBtn.addEventListener('click', () => dirBrowser.open(cwdInput.value));

diffBtn.addEventListener('click', () => {
  if (!sessionId) return;
  terminalPanel.showDetails();
  if (!settings.isDetailPaneEnabled()) settings.setDetailPaneEnabled(true);
  detailPane.showWorkspaceDiff();
});

// Agents roster: expand/collapse in place, list built once from the
// already-fetched availableAgents (connect() above) - no round trip on
// click, this is read-only and doesn't change mid-session.
agentsBtn.addEventListener('click', () => {
  const opening = agentsList.hidden;
  if (opening && agentsList.children.length === 0) renderAgentsList();
  agentsList.hidden = !opening;
  agentsBtn.classList.toggle('open', opening);
  agentsBtn.setAttribute('aria-expanded', opening ? 'true' : 'false');
});

// Toggles the same settings.turnChartEnabled value the settings-modal
// checkbox does (see settings.js's setTurnChartEnabled) - two entry points
// into one persisted flag, not two independent states.
turnChartToggleBtn.addEventListener('click', () => settings.setTurnChartEnabled(!settings.isTurnChartEnabled()));

// Task list now lives as a tab inside the detail pane (detail-pane.js) -
// this button is just a quick-jump entry point next to the cost graph
// toggle: make sure the pane itself is open, then switch to the Tasks tab.
// detail-pane.js keeps this button's on/off state in sync with whether the
// Tasks tab is actually the one showing.
taskPanelToggleBtn.addEventListener('click', () => {
  terminalPanel.showDetails();
  if (!settings.isDetailPaneEnabled()) settings.setDetailPaneEnabled(true);
  detailPane.showTasks();
});

// Same shape again, for the tool-call detail pane.
detailPaneToggleBtn.addEventListener('click', () => settings.setDetailPaneEnabled(!settings.isDetailPaneEnabled()));

function renderAgentsList() {
  agentsList.innerHTML = '';
  for (const agent of availableAgents) {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    const name = document.createElement('span');
    name.className = 'cmd-name' + (agent.name === selectedAgentName ? ' selected' : '');
    name.textContent = agent.name;
    const desc = document.createElement('span');
    desc.className = 'cmd-desc';
    desc.textContent = agent.model ? `${agent.description} (${agent.model})` : agent.description;
    btn.append(name, desc);
    btn.addEventListener('click', () => {
      selectedAgentName = selectedAgentName === agent.name ? null : agent.name;
      renderAgentsList();
      applyAgentArmedIndicator();
    });
    li.append(btn);
    agentsList.append(li);
  }
}

// Visible cue that a sticky agent is armed (B1) - without this the button
// looks identical whether or not every subsequent send is about to get
// prefixed with the Task-tool instruction.
function applyAgentArmedIndicator() {
  agentsBtn.classList.toggle('armed', Boolean(selectedAgentName));
  agentsBtn.textContent = selectedAgentName ? `Agents: ${selectedAgentName}` : 'Agents';
}
autoContinueBtn.addEventListener('click', () => setAutoContinue(autoContinueBtn.checked));

// Desktop's checkbox, ported here: same shape as setMode() above (optimistic
// UI already applied by the native checkbox click, revert on failure). The
// server pushes the confirmed value back via cockpit:state either way - see
// applySession.
async function setAutoContinue(enabled) {
  try {
    const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/auto-continue`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ enabled }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      alert(`could not change auto-continue: ${err.error || res.statusText}`);
      autoContinueBtn.checked = !enabled;
    }
  } catch (err) {
    alert(`could not change auto-continue: ${err.message || err}`);
    autoContinueBtn.checked = !enabled;
  }
}

// Without this, a session's live query() (a real CLI subprocess) runs for
// the cockpit process's entire remaining lifetime with no way to end it.
// Doesn't touch the on-disk transcript - only ends this cockpit's live
// process for it, same as closing a terminal.
async function closeSession() {
  if (!sessionId) return;
  const forSessionId = sessionId;
  intentionalClose = true;
  try {
    const res = await fetch(`/api/sessions/${encodeURIComponent(forSessionId)}`, { method: 'DELETE', headers: authHeaders() });
    if (!res.ok && res.status !== 404) {
      const err = await res.json().catch(() => ({}));
      if (sessionId === forSessionId) {
        intentionalClose = false;
        if (!ws || ws.readyState === WebSocket.CLOSED) connect(forSessionId, sessionToken, { reconnect: true });
      }
      alert(`could not close session: ${err.error || res.statusText}`);
      return;
    }
  } catch (err) {
    if (sessionId === forSessionId) {
      intentionalClose = false;
      if (!ws || ws.readyState === WebSocket.CLOSED) connect(forSessionId, sessionToken, { reconnect: true });
    }
    alert(`could not close session: ${err.message || err}`);
    return;
  }
  if (sessionId !== forSessionId) return;
  sessionListPane.refreshCount();
  returnToLauncher();
}

// Same idea as closeSession() above, but instead of dropping back to the
// launcher it immediately re-starts one at the same cwd/model/provider with
// the same live thinking budget / effort - a "start over" button for a
// stuck or off-topic session, without re-typing the launcher picks.
async function resetSession() {
  if (!sessionId) return;
  historyLoadGen += 1;
  intentionalClose = true;
  try {
    const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/reset`, {
      method: 'POST',
      headers: authHeaders(),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      intentionalClose = false;
      alert(`could not reset session: ${err.error || res.statusText}`);
      return;
    }
    const { id, token } = await res.json();
    connect(id, token);
  } catch (err) {
    intentionalClose = false;
    alert(`could not reset session: ${err.message || err}`);
  }
}

toolRevealBtn.addEventListener('click', () => {
  const revealed = streamEl.classList.toggle('reveal-tool-calls');
  document.getElementById('historyBody')?.classList.toggle('reveal-tool-calls', revealed);
  toolRevealBtn.setAttribute('aria-pressed', revealed ? 'true' : 'false');
  toolRevealBtn.textContent = revealed ? 'Hide tool calls' : 'Show tool calls';
});

const chainUi = initChainUi({
  actionSelect: document.getElementById('rateLimitActionSelect'),
  listEl: document.getElementById('chainListEl'),
  addSelect: document.getElementById('chainAddSelect'),
  addBtn: document.getElementById('chainAddBtn'),
  askPresentCheckbox: document.getElementById('chainAskPresentBtn'),
  awayMinutesInput: document.getElementById('chainAwayMinutesBtn'),
  permissionSelect: document.getElementById('chainPermissionBtn'),
  logBtn: document.getElementById('chainLogBtn'),
  logEl: document.getElementById('chainLogEl'),
  settingsRows: document.getElementById('chainSettingsRows'),
  chainBtn: document.getElementById('chainBtn'),
  chainMenu: document.getElementById('chainMenu'),
  chainMenuSelect: document.getElementById('chainMenuSelect'),
  chainGoBtn: document.getElementById('chainGoBtn'),
  offerBtn: document.getElementById('chainOfferBtn'),
  awayCheckbox: document.getElementById('chainAwayNowCheckbox'),
  awayRow: document.getElementById('chainAwayNowRow'),
  errorEl: document.getElementById('chainError'),
  getCatalog: () => providerCatalog,
  post: (action, body) => fetch(`/api/sessions/${encodeURIComponent(sessionId)}/${action}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...authHeaders() },
    body: JSON.stringify(body),
  }),
  get: (action) => fetch(`/api/sessions/${encodeURIComponent(sessionId)}/${action}`, { headers: authHeaders() }),
  sendAway: (value) => sendWs({ type: 'away', value }),
  onChained: openChainedSession,
});

// Presence for overnight chaining (presence.js on the server): real interaction
// in a focused, visible tab, throttled. An open tab nobody touches sends nothing.
let lastPresencePing = 0;
function pingPresence() {
  const now = Date.now();
  if (now - lastPresencePing < 15000 || document.hidden || !document.hasFocus()) return;
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  lastPresencePing = now;
  ws.send(JSON.stringify({ type: 'presence' }));
}
for (const eventName of ['keydown', 'pointerdown', 'pointermove', 'wheel']) {
  window.addEventListener(eventName, pingPresence, { passive: true });
}

// Cog button opens the modal instead of Close session sitting directly in
// the header - see settings.js's module comment for why.
const settings = initSettings({
  modal: document.getElementById('settingsModal'),
  cogButton: settingsBtn,
  closeButton: document.getElementById('settingsCloseBtn'),
  autoCollapseCheckbox: document.getElementById('autoCollapsePreviousGroupBtn'),
  customFoldersListEl: document.getElementById('customFoldersList'),
  addCustomFolderButton: document.getElementById('addCustomFolderBtn'),
  // Reuses the same Browse modal as the cwd launcher (dirBrowser, defined
  // above) rather than standing up a second dir-browser instance - dir-
  // browser.js's open() takes a per-call onSelect override for exactly this.
  onBrowseFolder: (onSelect) => dirBrowser.open('', onSelect),
  turnChartCheckbox: document.getElementById('turnChartEnabledBtn'),
  timestampsCheckbox: document.getElementById('showTimestampsBtn'),
  toolCallVisibilitySelect: document.getElementById('toolCallVisibilityBtn'),
  detailPaneCheckbox: document.getElementById('detailPaneEnabledBtn'),
  pendingTurnsBadgeCheckbox: document.getElementById('pendingTurnsBadgeEnabledBtn'),
  hideBuiltinPeerToolsCheckbox: document.getElementById('hideBuiltinPeerToolsBtn'),
  closeSessionButton: closeSessionBtn,
  resetSessionButton: resetSessionBtn,
  onAutoCollapseChange: setAutoCollapsePreviousGroup,
  onTurnChartEnabledChange: (enabled) => {
    turnChart.setEnabled(enabled);
    turnChartToggleBtn.classList.toggle('on', enabled);
    turnChartToggleBtn.setAttribute('aria-pressed', enabled ? 'true' : 'false');
  },
  onDetailPaneEnabledChange: (enabled) => {
    if (!enabled) terminalPanel.showDetails();
    detailPane.setEnabled(enabled);
    detailPaneToggleBtn.classList.toggle('on', enabled);
    detailPaneToggleBtn.setAttribute('aria-pressed', enabled ? 'true' : 'false');
  },
  // Debug option - flipping it off hides the badge immediately even if a
  // turn is genuinely still pending; flipping it on re-shows it on the next
  // summary (applySession above already re-evaluates display each time).
  onPendingTurnsBadgeEnabledChange: (enabled) => {
    if (!enabled) pendingTurnsBadge.hidden = true;
    else if (!forceIdleArmed) pendingTurnsBadge.hidden = lastPendingTurnsCount === 0;
  },
  // Toggles the CSS class both stream-view.js render targets read
  // (index.html) - retroactive, so flipping this instantly stamps/unstamps
  // every message already on screen instead of only new ones.
  onTimestampsChange: (enabled) => {
    streamEl.classList.toggle('show-timestamps', enabled);
    const historyBody = document.getElementById('historyBody');
    if (historyBody) historyBody.classList.toggle('show-timestamps', enabled);
  },
  // CSS-driven (style-transcript.css), so flipping it re-hides/re-shows every
  // group already on screen. The reveal button is the way back to a hidden
  // call's detail-pane view; switching mode resets any prior reveal.
  onToolCallVisibilityChange: (mode) => {
    const hiding = mode !== 'show';
    for (const el of [streamEl, document.getElementById('historyBody')]) {
      if (!el) continue;
      el.dataset.toolCalls = mode;
      el.classList.remove('reveal-tool-calls');
    }
    toolRevealBtn.hidden = !hiding;
    toolRevealBtn.setAttribute('aria-pressed', 'false');
    toolRevealBtn.textContent = 'Show tool calls';
  },
  onCloseSession: closeSession,
  onResetSession: resetSession,
  // Git guard is server-wide and can be opened without a session. The other
  // controls still need the live row.
  onOpen: () => {
    planUsagePanel.syncVisibility();
    refreshGitGuardMode();
    refreshPullGuard();
    refreshCommandRules();
    refreshAccountVisibility();
    if (!sessionId) return;
    refreshSettingsEffortCatalog();
    mcpPanel.refresh(); // read-only status GET, safe to re-run every open
    // Plugin panel only auto-loads once per session (B2, see
    // pluginsLoadedForSession) - past the first open, its "Reload plugins"
    // button is the only thing that pays the reload cost again.
    if (!pluginsLoadedForSession) {
      pluginsLoadedForSession = true;
      pluginPanel.refresh();
    }
    refreshPermissionRulesList();
    refreshHandshakeStatus();
  },
});
for (const tab of document.querySelectorAll('[data-settings-tab]')) {
  tab.addEventListener('click', planUsagePanel.syncVisibility);
}
document.getElementById('planUsageBtn').addEventListener('click', () => settings.open('plan-usage'));

// Git commit guard is server-wide. Handshake and permission-rule controls
// remain session/project scoped. Rendering lives in session-controls-panel.js.
const sessionControlsPanel = initSessionControlsPanel({
  gitGuardModeEl: document.getElementById('gitGuardModeBtn'),
  gitCommitMessageValidationEl: document.getElementById('gitCommitMessageValidationBtn'),
  gitGuardErrorEl: document.getElementById('gitGuardError'),
  getGitGuardMode: async () => {
    try {
      const res = sessionId
        ? await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/git-guard`, { headers: authHeaders() })
        : await fetch('/api/git-guard');
      return res.ok ? res.json() : null;
    } catch {
      return null; // offline/blocked - select just keeps showing its last-known value
    }
  },
  setGitGuardMode: async ({ mode, validateCommitMessage }) => {
    const res = await fetch('/api/git-guard', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode, validateCommitMessage }),
    });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'save failed');
  },
  handshakeStatusEl: document.getElementById('handshakeStatus'),
  handshakeInputEl: document.getElementById('handshakeInput'),
  handshakeSaveBtnEl: document.getElementById('handshakeSaveBtn'),
  handshakeErrorEl: document.getElementById('handshakeError'),
  getHandshakeStatus: async () => {
    if (!sessionId) return null;
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}`, { headers: authHeaders() });
      return res.ok ? res.json() : null;
    } catch {
      return null; // offline/blocked - status just keeps showing its last-known value
    }
  },
  saveHandshakeValue: async (value) => {
    const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/handshake`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ value }),
    });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'save failed');
    return res.json();
  },
  permissionRulesListEl: document.getElementById('permissionRulesList'),
  getPermissionRules: async () => {
    if (!sessionId) return null;
    const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/permissions`, { headers: authHeaders() });
    return res.ok ? res.json() : null;
  },
  revokePermissionRule: async (rule) => {
    await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/permissions`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ rule }),
    });
  },
});
const { refreshGitGuardMode, refreshHandshakeStatus, refreshPermissionRulesList } = sessionControlsPanel;

const sessionLabelErrorEl = document.getElementById('sessionLabelError');
const sessionRenameModal = document.getElementById('sessionRenameModal');
const sessionRenameForm = document.getElementById('sessionRenameForm');
const sessionRenameInput = document.getElementById('sessionRenameInput');
const sessionRenameSsh = document.getElementById('sessionRenameSsh');
let sessionSshMarked = false;

sessionLabelEl.addEventListener('click', () => {
  if (!sessionId) return;
  sessionRenameInput.value = currentSessionName || '';
  sessionRenameSsh.checked = sessionSshMarked;
  sessionRenameModal.showModal();
  sessionRenameInput.select();
});

document.getElementById('sessionRenameCancel').addEventListener('click', () => sessionRenameModal.close());

sessionRenameForm.addEventListener('submit', () => {
  if (!sessionId) return;
  sessionSshMarked = sessionRenameSsh.checked;
  tabChrome.setSshMarked(sessionSshMarked);
  try {
    const key = `cockpit:ssh-tab:${sessionId}`;
    if (sessionSshMarked) localStorage.setItem(key, '1');
    else localStorage.removeItem(key);
  } catch { /* storage unavailable */ }

  const next = sessionRenameInput.value;
  if (next === (currentSessionName || '')) return;
  tabChrome.rename(next);
  sessionLabelErrorEl.hidden = true;
  fetch(`/api/sessions/${encodeURIComponent(sessionId)}/title`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...authHeaders() },
    body: JSON.stringify({ title: next }),
  }).then(async (res) => {
    if (res.ok) return;
    const body = await res.json().catch(() => ({}));
    sessionLabelErrorEl.textContent = `Rename didn't save: ${body.error || res.statusText}`;
    sessionLabelErrorEl.hidden = false;
  }).catch(() => {
    sessionLabelErrorEl.textContent = "Rename didn't save (offline?) - it'll only last this tab.";
    sessionLabelErrorEl.hidden = false;
  });
});

// Purely informational - a glance at what's active, not a control (no click
// handler, no pointer cursor, no tooltip). Change model/effort/thinking
// from the Settings modal instead.

// One SDK-reported model id (currentModel) + whichever reasoning knob this
// provider has - Claude's thinking-token budget or Grok's named effort
// tier, never both. currentModel can still be null right after a "Default
// model" launch, before the first assistant reply resolves it.

// Looks up a provider's server-advertised effort-option label
// (/api/providers' launch.effortOptions), falling back to the raw value if
// the catalog hasn't loaded yet or doesn't know it.
function effortLabel(provider, value) {
  const options = providerCatalog.get(provider)?.launch?.effortOptions;
  const found = Array.isArray(options) ? options.find((o) => o.value === value) : null;
  return found ? found.label : value;
}

function applyModelBadge(session) {
  if (!currentModel) { modelBadge.hidden = true; return; }
  const caps = session.capabilities || currentCapabilities || {};
  const parts = [currentModel];
  if (caps.effort) {
    // Shown whenever effort is supported, not just when explicitly set -
    // mirrors thinking's own "thinking default" fallback below rather than
    // silently dropping the part when session.effort happens to be falsy.
    parts.push(`${session.effort ? effortLabel(currentProvider, session.effort) : 'default'} effort`);
  } else if (session.effort) {
    parts.push(`${effortLabel(currentProvider, session.effort)} effort`);
  }
  if (caps.thinkingBudget) {
    // Three distinct thinking states, not two - 0 is a real explicit "Off"
    // (falsy, can't share a branch with "unset"); null/undefined is
    // "Default", resolving model-dependently (adaptive on for Opus5/
    // Sonnet5/Fable5, off on older models).
    const offIgnored = session.maxThinkingTokens === 0 && offBlockedReason(currentModel, session.effort) != null;
    parts.push(
      offIgnored
        ? 'thinking on (off ignored)'
        : session.maxThinkingTokens === 0
        ? 'thinking off'
        : session.maxThinkingTokens
          ? `thinking ${formatThinkingTokens(session.maxThinkingTokens)}`
          : 'thinking default',
    );
  }
  modelBadge.textContent = parts.join(' · ');
  modelBadge.hidden = false;
}

function formatThinkingTokens(tokens) {
  return tokens >= 1000 ? `${Math.round(tokens / 1000)}k` : String(tokens);
}

function returnToLauncher() {
  intentionalClose = true;
  historyLoadGen += 1;
  sessionTransitionGen += 1;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (ws) {
    ws.onopen = ws.onclose = ws.onerror = ws.onmessage = null;
    ws.close();
    ws = null;
  }
  sessionId = null;
  terminalPanel.setSession(null);
  sessionToken = null;
  lastSeq = 0;
  clearActiveSession();
  sessionRenameModal.close();
  sessionSshMarked = false;
  tabChrome.setSshMarked(false);
  tabChrome.rename(null); // a tab name the user set only makes sense for the session it was set on
  tabChrome.setAutoName('Prompt Cockpit');
  tabChrome.setState('idle');
  setState('idle'); // stops the spinner interval too (stopSpinner), so hiding activityBar below doesn't leave a dead interval running behind it
  tabChrome.setNeedsAttention(false);
  statsPanel.reset();
  setWatchOnly(false);
  setLiveWorker(false);
  document.body.dataset.screen = 'launcher';
  autoContinueLabel.hidden = true;
  rateLimitBanner.hidden = true;
  loadHistoryBar.hidden = true;
  loadHistoryBtn.disabled = false;
  loadHistoryBtn.textContent = 'Load earlier history';
  // Hides the panel even if the setting is persisted on (B9) - it otherwise
  // kept floating above the hidden compose box on the launcher screen.
  // Internal `enabled` flag is restored to match the setting in connect()
  // below, once there's a session for it to chart again.
  turnChart.setEnabled(false);
  turnChart.reset();
  detailPane.setEnabled(false); // same B9-style force-hide - nothing to show once there's no live session
  detailPane.reset(streamEl);
  queuePanel.reset();
  agentsList.hidden = true;
  agentsList.innerHTML = '';
  agentsBtn.classList.remove('open');
  agentsBtn.setAttribute('aria-expanded', 'false');
  selectedAgentName = null;
  applyAgentArmedIndicator();
  compactBtn.classList.remove('compact-urgent');
  currentCapabilities = {};
  currentCwd = null;
  currentProviderSessionId = null;
  currentSessionName = null;
  exportBtn.disabled = true;
  sessionLabelEl.textContent = '';
  sessionLabelEl.title = '';
  sessionLabelErrorEl.hidden = true;
  modelBadge.hidden = true;
  const thinkingGroup = document.getElementById('thinkingControlsGroup');
  if (thinkingGroup) thinkingGroup.hidden = true;
  const effortGroup = document.getElementById('effortControlsGroup');
  if (effortGroup) effortGroup.hidden = true;
  for (const tab of document.querySelectorAll('.settings-tab[data-settings-tab="mcp"], .settings-tab[data-settings-tab="plugins"]')) {
    tab.hidden = true;
  }
  const mcpNote = document.getElementById('mcpProviderNote');
  const pluginNote = document.getElementById('pluginProviderNote');
  if (mcpNote) mcpNote.hidden = true;
  if (pluginNote) pluginNote.hidden = true;
  const chainSettingsRows = document.getElementById('chainSettingsRows');
  if (chainSettingsRows) chainSettingsRows.hidden = true;
  stopBtn.hidden = true;
  disarmStop();
  pendingTurnsBadge.hidden = true;
  disarmForceIdle();
  const settingsModal = document.getElementById('settingsModal');
  if (settingsModal.open) settingsModal.close();
  loadResumable();
  refreshTargetLimits();
}

// Best guess at the terminal's own per-mode colors, matched to this app's
// existing palette rather than exact CLI hex values (not independently
// confirmed against the CLI's actual ANSI/theme colors - easy to retune,
// it's just this one object). `auto` orange per direct request.
const MODE_COLORS = {
  default: 'var(--muted)',
  acceptEdits: 'var(--ok)',
  plan: 'var(--accent)',
  bypassPermissions: 'var(--error)',
  dontAsk: 'var(--tool-search)',
  auto: 'var(--warn)',
};

function applyModeColor(mode) {
  const color = MODE_COLORS[mode] || 'var(--text)';
  modeBtn.style.color = color;
  modeBtn.style.borderColor = color;
}

// A dropdown instead of a click-to-cycle button: every mode is one click
// away rather than up to five. Shift+Tab still cycles (below) - the two
// controls drive the same setMode() and stay in sync via applySession's
// modeBtn.value assignment either way.
for (const mode of PERMISSION_MODES) {
  const option = document.createElement('option');
  option.value = mode;
  option.textContent = mode;
  option.style.color = MODE_COLORS[mode] || '';
  option.style.background = 'var(--panel)';
  modeBtn.append(option);
}
modeBtn.addEventListener('change', () => { applyModeColor(modeBtn.value); setMode(modeBtn.value); });

// Thinking budget: preset tiers only, no free-entry field. '' (Default) vs
// '0' (Off) are deliberately distinct: the SDK treats 0 as the only value
// that truly disables thinking, while null/undefined resolves to ADAPTIVE
// THINKING ON for Opus5/Sonnet5/Fable5 - not off. On Opus 4.6+, 4k/10k/32k
// are no longer literally sized (any nonzero value means "on") but stay valid.
const THINKING_BUDGET_PRESETS = [
  // "Default *": what happens with nothing set, on every Claude model - it
  // just resolves differently per model (adaptive-on for Opus5/Sonnet5/
  // Fable5, off for older models), so the option never moves even though
  // its meaning is model-dependent.
  { value: '', label: 'Default *' },
  { value: '0', label: 'Off' },
  { value: '4000', label: '4k' },
  { value: '10000', label: '10k' },
  { value: '32000', label: '32k' },
];
for (const preset of THINKING_BUDGET_PRESETS) {
  const option = document.createElement('option');
  option.value = preset.value;
  option.textContent = preset.label;
  thinkingBudgetBtn.append(option);
}

// thinkingDisplay only matters once a budget is actually on, but stays
// enabled regardless - picking it ahead of turning thinking on is harmless,
// the SDK just ignores it until there's something to display.
const THINKING_DISPLAY_OPTIONS = [
  { value: '', label: 'Default' },
  { value: 'summarized', label: 'Summarized' },
  { value: 'omitted', label: 'Omitted' },
];
for (const opt of THINKING_DISPLAY_OPTIONS) {
  const option = document.createElement('option');
  option.value = opt.value;
  option.textContent = opt.label;
  thinkingDisplayBtn.append(option);
}

// Per-model control state, re-applied from the last session summary whenever
// the summary, the effort list, or the model changes (thinking-rules.js):
// hides 4k/10k/32k where any nonzero value just means "on", disables Off where
// it can't be honored, and disables the effort tiers that would break Off.
let lastThinkingState = { model: null, effort: null, maxThinkingTokens: null };
function applyThinkingRules() {
  const { model, effort, maxThinkingTokens } = lastThinkingState;
  const rules = thinkingRulesFor(model);
  const offReason = offBlockedReason(model, effort);
  for (const option of thinkingBudgetBtn.options) {
    if (option.value === '0') {
      // Stay enabled while it is the stored value so the select can show it.
      option.disabled = offReason != null && thinkingBudgetBtn.value !== '0';
      option.title = offReason || '';
    } else if (option.value !== '') {
      option.hidden = !rules.sizedBudgets && option.value !== thinkingBudgetBtn.value;
    }
  }
  for (const option of effortBtn.options) {
    const reason = option.value ? effortBlockedByOffReason(model, option.value, maxThinkingTokens) : null;
    option.disabled = reason != null;
    option.title = reason || '';
  }
}

thinkingBudgetBtn.addEventListener('change', () => selectThinking());
thinkingDisplayBtn.addEventListener('change', () => selectThinking());

// Effort option labels/tooltips (Grok's low/medium/high/xhigh, Claude's
// wider low..max ladder with its blank "Default" entry) come from the
// launch-time catalog data served on launch.effortOptions (/api/providers),
// except dynamic providers such as Codex, which narrow the list to the
// selected model's live model/list metadata.

// Settings modal's Effort select is provider-aware (unlike the launcher's
// startEffortSelect, which only ever needs to reflect the provider picker
// at launch time) - a live session's provider doesn't change, but this
// function still needs to run per-summary since the modal's DOM is shared
// across every session tab a browser might switch between via history nav.
function dynamicModelCatalog(provider) {
  if (Array.isArray(cachedModels)) return cachedModels;
  return startModelCatalogProvider === provider && Array.isArray(startModelCatalog)
    ? startModelCatalog
    : [];
}

function hasDynamicModelCatalog(provider) {
  return Array.isArray(cachedModels)
    || (startModelCatalogProvider === provider && Array.isArray(startModelCatalog) && startModelCatalog.length > 0);
}

// Shared by the launcher's and the Settings modal's Claude effort selects.
const CLAUDE_EFFORT_TITLE = "Claude's reasoning effort for this session - low is cheaper and faster, high/xhigh/max spend more on thinking depth and thoroughness. Default sends no effort, so Claude Code picks: medium on Opus 5.5, Sonnet 5.5 and Haiku 5.5, xhigh on Opus 4.7, high on other models (your Claude Code effort setting can override this).";

function fillSettingsEffortSelect(provider) {
  // thinkingBudget is Claude-only today (provider-registry.js's
  // capabilities) - it's what distinguishes "this provider's effort select
  // means something different from a bare value picker" from Grok, which
  // also ships a static effortOptions catalog but no separate thinking-
  // budget dial.
  const thinkingBudget = providerCatalog.get(provider)?.capabilities?.thinkingBudget;
  const launch = launchConfig(provider);
  const options = launch.effortOptions;
  const advertisedEfforts = launch.efforts;
  const dynamicModels = launch.dynamicModels === true;
  const modelCatalog = dynamicModels ? dynamicModelCatalog(provider) : [];
  const catalogReady = dynamicModels && hasDynamicModelCatalog(provider);
  const loadingCatalog = dynamicModels && settingsEffortModelsPending && !catalogReady;
  const modelEfforts = dynamicModels
    ? supportedEffortsForModel(
      modelCatalog,
      currentModel,
      advertisedEfforts,
    )
    : advertisedEfforts;
  const filteredOptions = Array.isArray(options)
    ? (dynamicModels && Array.isArray(modelEfforts)
      ? options.filter((opt) => opt.value === '' || modelEfforts.includes(opt.value))
      : options)
    : null;
  const list = loadingCatalog
    ? [{ value: '', label: 'Loading supported efforts…' }]
    : Array.isArray(filteredOptions)
    ? filteredOptions
    : Array.isArray(modelEfforts)
      ? [{ value: '', label: 'Default' }, ...modelEfforts.map((value) => ({ value, label: String(value) }))]
      : [];
  const defaultTitle = thinkingBudget
    ? CLAUDE_EFFORT_TITLE
    : Array.isArray(options)
      ? `${providerCatalog.label(provider)} reasoning effort. Low is cheaper and faster. High / Extra high spend more on reasoning.`
      : `${providerCatalog.label(provider)} reasoning effort for this session.`;
  effortBtn.title = loadingCatalog
    ? `${providerCatalog.label(provider)} model effort choices are loading - please wait.`
    : defaultTitle;
  effortBtn.disabled = loadingCatalog;
  effortBtn.innerHTML = '';
  for (const opt of list) {
    const option = document.createElement('option');
    option.value = opt.value;
    option.textContent = opt.label;
    effortBtn.append(option);
  }
}

// Dynamic providers need the live model catalog before Settings can safely
// offer model-specific effort values. The launcher often already supplied
// it, but a resumed session can arrive while the launcher is pointed at a
// different provider, so fetch it on demand when Settings opens.
async function refreshSettingsEffortCatalog() {
  const provider = currentProvider;
  if (!sessionId || launchConfig(provider).dynamicModels !== true) return;
  if (hasDynamicModelCatalog(provider)) {
    fillSettingsEffortSelect(provider);
    return;
  }
  const attachedSession = sessionId;
  const selectedValue = effortBtn.value;
  settingsEffortModelsPending = true;
  fillSettingsEffortSelect(provider);
  try {
    await fetchModels();
  } catch {
    // Leave the fallback list available after a failed optional refresh;
    // the server-side effort route still validates against the live catalog.
  }
  if (sessionId !== attachedSession || currentProvider !== provider) return;
  settingsEffortModelsPending = false;
  fillSettingsEffortSelect(provider);
  if (selectedValue) effortBtn.value = selectedValue;
  applyThinkingRules();
}

fillSettingsEffortSelect(typeof currentProvider === 'string' ? currentProvider : 'claude'); // placeholder population before any session summary arrives
effortBtn.addEventListener('change', () => selectEffort());

async function selectEffort() {
  // Claude's select has a blank "Default" option (unlike Grok's, which is
  // never blank - every Grok effort is a concrete spawn-time value); there's
  // no server-side "clear effort back to default" operation, so picking it
  // back is a client-only no-op rather than a 400 from the effort route's
  // CLAUDE_EFFORTS/GROK_EFFORTS validation.
  if (!effortBtn.value) return;
  if (effortErrorEl) effortErrorEl.hidden = true;
  try {
    const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/effort`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ effort: effortBtn.value }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      if (effortErrorEl) {
        effortErrorEl.textContent = `could not set effort: ${err.error || res.statusText}`;
        effortErrorEl.hidden = false;
      }
    }
  } catch (err) {
    if (effortErrorEl) {
      effortErrorEl.textContent = `could not set effort: ${err.message || err}`;
      effortErrorEl.hidden = false;
    }
  }
}

async function selectThinking() {
  const maxThinkingTokens = thinkingBudgetBtn.value ? Number(thinkingBudgetBtn.value) : null;
  const thinkingDisplay = thinkingDisplayBtn.value || null;
  // Inline, same as mcp-panel.js/plugin-panel.js's own error rendering
  // (.mcp-error) - this used to be an alert(), the one holdout in the
  // settings modal still blocking the UI thread for an error a misclick can
  // trigger repeatedly (the budget/display selects fire on every change).
  thinkingErrorEl.hidden = true;
  try {
    const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/thinking`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ maxThinkingTokens, thinkingDisplay }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      showThinkingError(`could not set thinking budget: ${err.error || res.statusText}`);
    }
    // On success, the server pushes confirmed values back via cockpit:state.
  } catch (err) {
    showThinkingError(`could not set thinking budget: ${err.message || err}`);
  }
}

function showThinkingError(message) {
  thinkingErrorEl.textContent = message;
  thinkingErrorEl.hidden = false;
}
document.addEventListener('keydown', (event) => {
  if (document.body.classList.contains('watch-only')) return; // both shortcuts POST to the session
  if (event.key === 'Tab' && event.shiftKey && sessionId && !isSupervisedWorker()) {
    if (event.target?.closest?.('dialog') || document.querySelector('dialog[open]')) return;
    const interactive = event.target?.closest?.('input, select, button, a, textarea')
      || (/^(INPUT|SELECT|BUTTON|A|TEXTAREA)$/i.test(event.target?.tagName || '') ? event.target : null);
    if (interactive && interactive.id !== 'composeInput') return;
    event.preventDefault();
    cycleMode();
  }
  // Esc-stops-the-turn. Pickers stopPropagation on their own Escape, and
  // an open dialog or non-dialog overlay is dismissed instead of interrupting
  // the turn.
  if (event.key === 'Escape') {
    if (event.target?.closest?.('dialog') || document.querySelector('dialog[open]')) return;
    if (isSuggestionPickerOpen()) return;
    if (sessionListPane?.isOpen?.()) {
      event.preventDefault();
      sessionListPane.closePane();
      return;
    }
    if (agentsList && !agentsList.hidden) {
      event.preventDefault();
      agentsList.hidden = true;
      agentsBtn?.classList?.remove('open');
      agentsBtn?.setAttribute?.('aria-expanded', 'false');
      return;
    }
    const chainMenuEl = document.getElementById?.('chainMenu');
    if (chainMenuEl && !chainMenuEl.hidden) {
      event.preventDefault();
      chainMenuEl.hidden = true;
      return;
    }
    if (!stopBtn.hidden) {
      event.preventDefault();
      interruptTurn();
    }
  }
});

// Terminal-style select-and-release-to-copy: most terminal emulators copy
// the mouse selection the instant you let go of the button. Scoped to the
// transcript pane only, not the compose textarea's normal selection/copy.
// showCopyToast below is the shared "copy succeeded" feedback, also used
// by #copyLastBtn's click-to-copy.
// Short-lived status line for "that did not happen" feedback that has no
// natural home in the UI (e.g. a send while the socket is reconnecting).
function showNotice(text) {
  noticeToast.textContent = text;
  noticeToast.classList.add('show');
  clearTimeout(noticeToast._hideTimer);
  noticeToast._hideTimer = setTimeout(() => noticeToast.classList.remove('show'), 3500);
}

// A command Cockpit refused outright. Only fresh ones: a reconnect replays the
// whole transcript, and an old refusal should not pop up again.
const POPUP_MAX_AGE_MS = 30000;
function showBlockedCommand(popup) {
  if (!popup || Date.now() - popup.at > POPUP_MAX_AGE_MS) return;
  document.getElementById('blockedCommandReason').textContent = popup.reason;
  document.getElementById('blockedCommandText').textContent = popup.command;
  const modal = document.getElementById('blockedCommandModal');
  if (!modal.open) modal.showModal();
  tabChrome.setNeedsAttention(true);
}

const gitPullGuardEl = document.getElementById('gitPullGuardBtn');
async function refreshPullGuard() {
  const res = await fetch('/api/pull-guard').catch(() => null);
  if (res?.ok) gitPullGuardEl.checked = (await res.json()).enabled;
}
gitPullGuardEl.addEventListener('change', async () => {
  const enabled = gitPullGuardEl.checked;
  const res = await fetch('/api/pull-guard', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled }),
  }).catch(() => null);
  if (res?.ok) return;
  gitPullGuardEl.checked = !enabled;
  showNotice('Could not change the git pull guard');
});

// One checkbox per server-wide command check, listed by the server.
const commandRulesListEl = document.getElementById('commandRulesList');
async function refreshCommandRules() {
  const res = await fetch('/api/command-rules').catch(() => null);
  if (!res?.ok) return;
  const { rules } = await res.json();
  commandRulesListEl.replaceChildren(...rules.map((rule) => {
    const row = document.createElement('label');
    row.className = 'settings-row';
    const name = document.createElement('span');
    name.textContent = rule.label;
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = rule.enabled;
    box.addEventListener('change', async () => {
      const saved = await fetch('/api/command-rules', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: rule.id, enabled: box.checked }),
      }).catch(() => null);
      if (saved?.ok) return;
      box.checked = !box.checked;
      showNotice('Could not change that command check');
    });
    const hint = document.createElement('span');
    hint.className = 'hint';
    hint.textContent = '?';
    hint.title = rule.help;
    row.append(box, name, hint);
    return row;
  }));
}

// One checkbox per provider, or per account for a provider with several.
// Checked means shown; the server keeps the unchecked ones.
const accountVisibilityListEl = document.getElementById('accountVisibilityList');
async function refreshAccountVisibility() {
  const res = await fetch('/api/providers').catch(() => null);
  if (!res?.ok) return;
  const targets = createProviderCatalog(await res.json()).list().flatMap((provider) => {
    const subscriptions = provider.launch?.subscriptions;
    if (!subscriptions || subscriptions.length < 2) return [{ key: provider.id, label: provider.label, shown: !provider.hidden }];
    return subscriptions.map((account) => ({
      key: `${provider.id}:${account.id}`,
      label: `${provider.label} - ${account.label}`,
      shown: !provider.hidden && !account.hidden,
    }));
  });
  accountVisibilityListEl.replaceChildren(...targets.map((target) => {
    const row = document.createElement('label');
    row.className = 'settings-row';
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = target.shown;
    box.dataset.key = target.key;
    box.addEventListener('change', saveAccountVisibility);
    const name = document.createElement('span');
    name.textContent = target.label;
    row.append(box, name);
    return row;
  }));
}

async function saveAccountVisibility() {
  const boxes = [...accountVisibilityListEl.querySelectorAll('input')];
  const hidden = boxes.filter((box) => !box.checked).map((box) => box.dataset.key);
  for (const box of boxes) box.disabled = true;
  const res = await fetch('/api/hidden-accounts', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ hidden }),
  }).catch(() => null);
  if (!res?.ok) {
    const body = await res?.json().catch(() => null);
    showNotice(body?.error ? `Could not change accounts: ${body.error}` : 'Could not change accounts');
  }
  await refreshAccountVisibility();
  if (!res?.ok) return;
  await applyAvailableProviders();
  chainUi.refreshTargets();
  globalStatsPanel.ensureLoaded(true);
}

function showCopyToast(x, y) {
  copyToast.style.left = `${x + 8}px`;
  copyToast.style.top = `${y - 8}px`;
  copyToast.classList.add('show');
  clearTimeout(copyToast._hideTimer);
  copyToast._hideTimer = setTimeout(() => copyToast.classList.remove('show'), 700);
}

streamEl.addEventListener('mouseup', (event) => {
  const selection = window.getSelection();
  const text = selection.toString();
  if (!text.trim()) return;
  // Selecting across two blocks (e.g. a tool call and its result) is normal
  // and fine to copy - this guard only rules out a selection that isn't
  // inside the transcript at all (e.g. it leaked in from an old range after
  // a click elsewhere), which anchorNode/focusNode both being contained
  // catches without needing to walk the whole selected range.
  if (!streamEl.contains(selection.anchorNode) || !streamEl.contains(selection.focusNode)) return;
  navigator.clipboard.writeText(text).then(() => {
    showCopyToast(event.clientX, event.clientY);
  }).catch(() => {
    // Clipboard write can fail (no permission, insecure context) - silently
    // leave the browser's own native selection/copy as the fallback rather
    // than surfacing an error for what's a convenience feature.
  });
});

// Markdown-rendered bodies store the source on dataset.rawText (stream-view.js
// appendBlock). textContent of a <p>/<ul>/<table> tree concatenates without
// block separators, so copy/suggestion must prefer the raw string.
function assistantBodySource(el) {
  if (!el) return '';
  if (Object.prototype.hasOwnProperty.call(el.dataset, 'rawText')) return el.dataset.rawText;
  return el.textContent || '';
}

// Copy the most recent assistant reply's text - reads the DOM (not a
// client-side message array; stream-view.js keeps none) since the DOM is
// the one place already correct across every ingestion path. Assistant
// text blocks are never collapsible, so .body always holds the full text.
copyLastBtn.addEventListener('click', () => {
  const replies = streamEl.querySelectorAll('.msg.assistant:not(.delegated-reply) .body');
  const last = replies[replies.length - 1];
  if (!last) return;
  const rect = copyLastBtn.getBoundingClientRect();
  navigator.clipboard.writeText(assistantBodySource(last)).then(() => {
    showCopyToast(rect.left, rect.bottom);
  }).catch(() => {});
});

// Export the whole transcript as markdown via fetch + Blob download so
// patchFetch attaches the operator token in headers without putting `?op=`
// into browser history.
exportBtn.addEventListener('click', async () => {
  if (!sessionId || !currentProviderSessionId) return;
  const params = new URLSearchParams({ cwd: currentCwd || '', provider: currentProvider });
  if (currentSubscription) params.set('subscription', currentSubscription);
  const url = `/api/history/${encodeURIComponent(currentProviderSessionId)}/markdown?${params}`;
  try {
    const res = await fetch(url);
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      showNotice(`Could not export transcript: ${err.error || res.statusText}`);
      return;
    }
    const blob = await res.blob();
    const disposition = res.headers?.get?.('content-disposition') || '';
    const match = /filename="([^"]+)"/.exec(disposition);
    const filename = match ? match[1] : `session-${currentProviderSessionId}.md`;
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = objectUrl;
    link.download = filename;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
  } catch (err) {
    showNotice(`Could not export transcript: ${err.message || err}`);
  }
});

// Cancel the in-flight turn - Grok CLI's Esc/Ctrl+C equivalent.
// Session and any queued follow-ups stay alive; only the turn
// currently running is aborted. `interruptInFlight` guards the same
// double-click race modeChangeInFlight guards below - a second click before
// the first request lands would just re-send the same no-op.
let interruptInFlight = false;

// Stop discards prompts still waiting in the queue; hand their text back. The
// compose box belongs to whichever session is shown, so only while unchanged.
async function recoverDroppedPrompts(res, forSessionId) {
  const { dropped } = await res.json().catch(() => ({}));
  if (!dropped?.length || sessionId !== forSessionId) return;
  compose.appendText(dropped.join('\n\n'));
  showNotice(dropped.length === 1 ? 'Dropped prompt recovered' : `${dropped.length} dropped prompts recovered`);
}

async function interruptTurn() {
  if (!sessionId || interruptInFlight) return;
  interruptInFlight = true;
  const forSessionId = sessionId;
  try {
    const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/interrupt`, {
      method: 'POST',
      headers: authHeaders(),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      console.error(`interrupt failed: ${err.error || res.statusText}`);
    } else {
      await recoverDroppedPrompts(res, forSessionId);
    }
  } catch (err) {
    console.error('interrupt failed:', err);
  } finally {
    interruptInFlight = false;
  }
}

// Manual last-resort unstick for session-registry.js's pendingTurnsCount
// (see its own comment on toSummary, and forceIdle's on session.js) - for
// when interrupt above already ran (or there's nothing left to interrupt)
// and the badge next to the spinner still won't clear. Same
// in-flight-request guard as interruptTurn above.
let forceIdleInFlight = false;

async function forceIdleSession() {
  if (!sessionId || forceIdleInFlight) return;
  forceIdleInFlight = true;
  const forSessionId = sessionId;
  try {
    const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/force-idle`, {
      method: 'POST',
      headers: authHeaders(),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      console.error(`force-idle failed: ${err.error || res.statusText}`);
    } else {
      await recoverDroppedPrompts(res, forSessionId);
    }
  } catch (err) {
    console.error('force-idle failed:', err);
  } finally {
    forceIdleInFlight = false;
  }
}

// Same arm-then-confirm shape as stopBtn below (own timer/flag - kept
// separate rather than shared, since arming one shouldn't arm the other).
// State itself is declared up top near pendingTurnsBadge - see that comment.
function disarmForceIdle() {
  forceIdleArmed = false;
  clearTimeout(forceIdleArmTimer);
  forceIdleArmTimer = null;
  pendingTurnsBadge.textContent = String(lastPendingTurnsCount);
  pendingTurnsBadge.classList.remove('armed');
}

pendingTurnsBadge.addEventListener('click', () => {
  if (forceIdleArmed) {
    disarmForceIdle();
    forceIdleSession();
  } else {
    forceIdleArmed = true;
    pendingTurnsBadge.textContent = 'Nothing running?';
    pendingTurnsBadge.classList.add('armed');
    clearTimeout(forceIdleArmTimer);
    forceIdleArmTimer = setTimeout(disarmForceIdle, FORCE_IDLE_CONFIRM_WINDOW_MS);
  }
});

// Arm-then-confirm (Stop used to sit exactly where Send does, too easy to
// fat-finger right after hitting Enter). First click arms a short confirm
// window; a second click inside it actually stops the turn. Escape bypasses
// this entirely and interrupts immediately (see the keydown handler below).
const STOP_CONFIRM_WINDOW_MS = 2000;
let stopArmed = false;
let stopArmTimer = null;

function armStop() {
  stopArmed = true;
  stopBtn.textContent = 'Confirm stop?'; // short enough to fit stopBtn's fixed width (index.html) without reflowing it
  stopBtn.classList.add('armed');
  clearTimeout(stopArmTimer);
  stopArmTimer = setTimeout(disarmStop, STOP_CONFIRM_WINDOW_MS);
}

function disarmStop() {
  stopArmed = false;
  clearTimeout(stopArmTimer);
  stopArmTimer = null;
  stopBtn.textContent = 'Stop';
  stopBtn.classList.remove('armed');
}

stopBtn.addEventListener('click', () => {
  if (stopArmed) {
    disarmStop();
    interruptTurn();
  } else {
    armStop();
  }
});

// Surfaces the CLI's own /compact as a button next to the context bar -
// no separate SDK method for it, so this sends the literal slash-command
// text through the same input path as anything typed by hand. `prompt()`
// for the note rather than a persistent field: stats-panel.js's innerHTML
// rebuilds on every usage push, which would wipe a live input mid-type.
function runCompact() {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    showNotice('Not connected - reconnecting...');
    return;
  }
  const note = prompt(`Optional - what should ${sessionProviderLabel()} keep in mind after compacting? (blank to skip)`);
  if (note === null) return; // cancelled, not just left blank
  const text = note.trim() ? `/compact ${note.trim()}` : '/compact';
  sendWs({ type: 'input', text });
}

compactBtn.addEventListener('click', runCompact);

// Diagnostic snapshot for "spinner spins, nothing running" reports: client
// state (what the browser thinks is happening) plus a fresh server-side
// pull of the session's own pendingTurns/promptInFlight counters - a
// dropped state broadcast vs. a real turn-accounting bug look identical
// from the UI alone. Copies as one JSON blob, meant to be pasted elsewhere.
async function reportStuckState() {
  const clientState = {
    uiState: stateLabelEl.title,
    spinnerRunning: spinTimer !== null,
    wsReadyState: ws ? ws.readyState : null, // 0 CONNECTING / 1 OPEN / 2 CLOSING / 3 CLOSED / null no socket
    msSinceLastMessage: lastMessageAt != null ? Date.now() - lastMessageAt : null,
    lastSeq,
    sessionId,
    provider: currentProvider,
    tabHidden: document.hidden,
  };
  let serverState = null;
  let serverError = null;
  if (sessionId) {
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/debug`, { headers: authHeaders() });
      serverState = res.ok ? await res.json() : null;
      if (!res.ok) serverError = `HTTP ${res.status}`;
    } catch (err) {
      serverError = String(err.message || err);
    }
  }
  const report = { capturedAt: new Date().toISOString(), clientState, serverState, serverError };
  const text = JSON.stringify(report, null, 2);
  try {
    await navigator.clipboard.writeText(text);
    reportStuckBtn.textContent = '✓ Copied';
  } catch {
    // Clipboard API can be denied/unavailable (older browser, non-secure
    // context) - fall back to a selectable prompt rather than silently
    // failing with no way to get the data out at all.
    window.prompt('Clipboard copy failed - copy manually:', text);
  }
  setTimeout(() => { reportStuckBtn.textContent = '🐛 Report state'; }, 2000);
}

reportStuckBtn.addEventListener('click', reportStuckState);

let modeChangeInFlight = false;

async function cycleMode() {
  const i = PERMISSION_MODES.indexOf(currentMode);
  await setMode(PERMISSION_MODES[(i + 1) % PERMISSION_MODES.length]);
}

async function setMode(next) {
  // Guards against the rapid-selection race: without this, N picks before
  // the first response lands all read the same stale `currentMode` and fire
  // N requests instead of settling on the last one. The dropdown already
  // shows `next` natively - if this guard skips the request, revert it.
  if (modeChangeInFlight) {
    modeBtn.value = currentMode; applyModeColor(currentMode);
    return;
  }
  modeChangeInFlight = true;
  try {
    const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/mode`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ mode: next }),
    });
    if (!res.ok) {
      // Previously swallowed silently - this is what "the mode button got
      // stuck" turned out to be: bypassPermissions rejected server-side
      // (needs allowDangerouslySkipPermissions at session start) and
      // nothing told the user why nothing happened. Revert the dropdown's
      // optimistic value too, or it keeps showing the rejected mode.
      const err = await res.json().catch(() => ({}));
      alert(`could not change mode to ${next}: ${err.error || res.statusText}`);
      modeBtn.value = currentMode; applyModeColor(currentMode);
    }
    // On success, the server pushes the confirmed mode back via cockpit:state.
  } catch (err) {
    modeBtn.value = currentMode; applyModeColor(currentMode);
    showNotice(`Could not change mode to ${next}: ${err.message || err}`);
  } finally {
    modeChangeInFlight = false;
  }
}

loadHistoryBtn.addEventListener('click', loadEarlierHistory);

// Resuming shows a recent tail (~1M estimated tokens - session.js/
// registry.js) immediately; this pulls the rest, refetched from disk on
// demand rather than cached (see loadEarlierHistory on the server), same
// as claude-realtime-usage's "load full history" button.
async function loadEarlierHistory() {
  if (!sessionId) return;
  const gen = ++historyLoadGen;
  const forSessionId = sessionId;
  loadHistoryBtn.disabled = true;
  loadHistoryBtn.textContent = 'Loading...';
  try {
    const { messages } = await sessionFetch('/earlier-history');
    if (gen !== historyLoadGen || forSessionId !== sessionId) return;
    // Deliberately no onToolCallStarted/onToolResultArrived here (unlike the
    // live renderMessage call site above) - wiring those would hijack the
    // live "follow most recent tool call" view to whatever the oldest
    // loaded historical call happens to be. Clicking a loaded row still
    // works via onSelectToolCall, an explicit pin.
    // Chunked across animation frames for a long transcript (stream-view.js)
    // - awaited so "Loading..." stays up, and the bar only hides, until the
    // whole batch has actually landed in the DOM.
    const inserted = await prependHistory(streamEl, messages, {
      onRewindClick: canForkConversation ? onRewindClick : null,
      hasFileCheckpointing, turnIndexUnreliable, rewindLabel: rewindButtonLabel(),
      onSelectToolCall: selectLiveToolCall,
      onOpenAgentTab: openAgentTab,
    });
    if (!inserted || gen !== historyLoadGen || forSessionId !== sessionId) return;
    loadHistoryBar.hidden = true;
  } catch (err) {
    if (gen !== historyLoadGen || forSessionId !== sessionId) return;
    loadHistoryBtn.disabled = false;
    loadHistoryBtn.textContent = 'Load earlier history (failed, click to retry)';
  }
}

function rewindButtonLabel() {
  if (!canForkConversation) return null;
  return hasFileCheckpointing ? null : '⤴ fork back to here (conversation only)';
}

async function onRewindClick(turnIndex) {
  const forSessionId = sessionId;
  if (!forSessionId) return;
  // The conversation fork is non-destructive (opens as a brand new session,
  // this one is untouched) - but there is only one folder on disk, shared
  // by both, so a file revert has nowhere else to happen. It reverts files
  // in THIS session's own working folder right now, not "in" the new fork.
  const fileNote = hasFileCheckpointing
    ? 'This reverts files on disk right now, in this session\'s own folder - not just in the new forked session.'
    : 'Files on disk are left as-is. This session stays open.';
  const lead = hasFileCheckpointing
    ? 'Rewind here? Opens a new session forked at this point.'
    : `Fork back to here? Opens a new ${sessionProviderLabel()} session at this turn.${rewindIncludesSelectedTurn ? ' Includes this turn and its response.' : ''}`;
  if (!confirm(`${lead} ${fileNote}`)) return;
  if (sessionId !== forSessionId) return;
  const verb = hasFileCheckpointing ? 'rewind' : 'fork';
  try {
    const res = await fetch(`/api/sessions/${encodeURIComponent(forSessionId)}/rewind`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ turnIndex }),
    });
    if (sessionId !== forSessionId) return;
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      alert(`${verb} failed: ${err.error || res.statusText}`);
      return;
    }
    const { newSession } = await res.json();
    if (sessionId !== forSessionId) return;
    if (newSession) connect(newSession.id, newSession.token);
  } catch (err) {
    if (sessionId !== forSessionId) return;
    alert(`${verb} failed: ${err.message || err}`);
  }
}

function targetValue(providerId, accountId) {
  return `${providerId}:${accountId || ''}`;
}

function splitTarget(value) {
  const text = String(value || '');
  const at = text.indexOf(':');
  return at < 0 ? [text, ''] : [text.slice(0, at), text.slice(at + 1)];
}

function selectedProvider() {
  return providerCatalog.validate(splitTarget(startTargetSelect.value)[0]);
}

function selectedSubscription() {
  return launchConfig(selectedProvider()).subscriptions?.length
    ? splitTarget(startTargetSelect.value)[1] || undefined : undefined;
}

// A provider with several accounts lists each as "Provider - Account"; one
// with a single account (or none) is just its own name.
function targetAccounts(provider) {
  const subscriptions = launchConfig(provider).subscriptions;
  return subscriptions?.length ? visibleAccounts(subscriptions) : [{ id: '', label: providerCatalog.label(provider) }];
}

function targetLabel(provider, account) {
  const subscriptions = launchConfig(provider.id).subscriptions;
  return subscriptions?.length > 1 ? `${providerCatalog.label(provider.id)} - ${account.label}` : providerCatalog.label(provider.id);
}

function fillStartTargets() {
  const previous = startTargetSelect.value;
  let remembered;
  try { remembered = localStorage.getItem('cockpit:startTarget'); } catch { /* storage unavailable */ }
  startTargetSelect.innerHTML = '';
  for (const provider of visibleProviders(providerCatalog.list())) {
    for (const account of targetAccounts(provider.id)) {
      const option = document.createElement('option');
      option.value = targetValue(provider.id, account.id);
      option.textContent = targetLabel(provider, account);
      option.title = account.configDir || '';
      startTargetSelect.append(option);
    }
  }
  const values = Array.from(startTargetSelect.options, (option) => option.value);
  const selected = [previous, remembered].find((value) => values.includes(value)) || values[0];
  if (selected) startTargetSelect.value = selected;
  renderProviderToggle(); // decides between the select, the toggle and neither
  // A broken accounts file leaves only Default; say so rather than letting
  // a remembered account silently turn into Default.
  const error = launchConfig(selectedProvider()).subscriptionsError;
  startSubscriptionError.hidden = !error;
  startSubscriptionError.textContent = error ? `Account config error - only Default available: ${error}` : '';
}

// One limits poller per provider that reports account usage; each rewrites
// its own options' labels in the shared dropdown.
function refreshTargetLimits() {
  const visible = visibleProviders(providerCatalog.list());
  for (const [id, poller] of targetLimits) {
    if (visible.some((provider) => provider.id === id)) continue;
    poller.destroy();
    targetLimits.delete(id);
  }
  for (const provider of visible) {
    if (!launchConfig(provider.id).accountLimits) continue;
    if (!targetLimits.has(provider.id)) {
      targetLimits.set(provider.id, initSubscriptionLimits({
        selectEl: startTargetSelect,
        getProvider: () => {
          const current = providerCatalog.get(provider.id);
          const subscriptions = current?.launch?.subscriptions;
          return subscriptions ? { ...current, launch: { ...current.launch, subscriptions: visibleAccounts(subscriptions) } } : current;
        },
        optionValue: (owner, account) => targetValue(owner.id, account.id),
        optionLabel: targetLabel,
        shouldRefresh: () => document.body.dataset.screen === 'launcher' && !document.hidden,
      }));
    }
    targetLimits.get(provider.id).refresh();
  }
}

let resumableGen = 0;
let homeHistory = null;

function showHomeHistory() {
  const query = homeSearch.value.trim();
  homeSearchStatus.textContent = '';
  if (!homeHistory) {
    resumeListEl.replaceChildren();
    return;
  }
  renderHomeList(resumeListEl, homeHistory.days, homeHistory.handlers, { query });
  if (query && !resumeListEl.childElementCount) homeSearchStatus.textContent = 'No matching sessions.';
}
homeSearch.addEventListener('input', showHomeHistory);

async function loadRunningNow(sessions, gen) {
  try {
    const res = await fetch('/api/sessions');
    if (!res.ok) throw new Error(res.statusText);
    const rows = await res.json();
    if (gen !== resumableGen) return;
    runningNowListEl.innerHTML = '';
    for (const row of rows) {
      const match = sessions.find((s) => s.sessionId && s.sessionId === (row.providerSessionId || row.claudeSessionId));
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'running-card';
      btn.title = row.cwd || '';
      const dot = document.createElement('span');
      dot.className = `running-dot ${runningDot(row.state)}`;
      const text = document.createElement('span');
      text.className = 'running-text';
      const meta = document.createElement('span');
      meta.className = 'running-meta';
      meta.textContent = `${folderLabel(row.cwd).name} · ${providerCatalog.label(row.provider)} · ${row.state}`;
      meta.prepend(dot);
      text.append(meta);
      appendSessionTitle(text, 'running-title', match || { sessionId: row.id }, row.name);
      const rejoin = document.createElement('span');
      rejoin.className = 'running-rejoin';
      rejoin.textContent = 'Rejoin →';
      btn.append(text, rejoin);
      btn.addEventListener('click', () => { location.href = `/?attach=${encodeURIComponent(row.id)}`; });
      li.append(btn);
      runningNowListEl.append(li);
    }
    runningNowEl.hidden = rows.length === 0;
  } catch (err) {
    runningNowEl.hidden = true;
    console.error('running-now failed:', err);
  }
}

// The history and session-title routes refuse a session with no recorded cwd.
const hasCwd = (s) => typeof s.cwd === 'string' && s.cwd.trim().length > 0;

async function loadResumable() {
  const provider = selectedProvider();
  const subscription = selectedSubscription();
  // One account's list must never show while another is selected, even from
  // the search box's re-render of the cached copy.
  const key = `${provider}:${subscription || ''}`;
  const gen = ++resumableGen;
  if (homeHistory?.key !== key) {
    homeHistory = null;
    showHomeHistory();
  }
  if (!provider) {
    runningNowEl.hidden = true;
    return;
  }
  const params = new URLSearchParams({ provider });
  if (subscription) params.set('subscription', subscription);
  let sessions;
  try {
    const res = await fetch(`/api/resumable?${params}`);
    if (gen !== resumableGen) return;
    if (!res.ok) {
      console.error('loadResumable failed:', (await res.json().catch(() => ({}))).error || res.statusText);
      return;
    }
    sessions = await res.json();
  } catch (err) {
    if (gen !== resumableGen) return;
    console.error('loadResumable failed:', err);
    return;
  }
  if (gen !== resumableGen) return;
  const jobIds = [...new Set(sessions.map((s) => s.job?.jobId).filter((id) => typeof id === 'string'))].slice(0, 50);
  let jobsById = {};
  if (provider === 'claude' && jobIds.length) {
    try {
      const jr = await fetch(`/api/superagent/home-jobs?ids=${encodeURIComponent(jobIds.join(','))}`);
      if (jr.ok) {
        const body = await jr.json();
        jobsById = Object.fromEntries((body.jobs || []).map((j) => [j.jobId, j]));
      } else {
        console.error('home-jobs failed:', jr.statusText);
      }
    } catch (err) {
      console.error('home-jobs failed:', err);
    }
    if (gen !== resumableGen) return;
  }
  loadRunningNow(sessions, gen);
  const handlers = {
    onResume: (s) => startSession({ cwd: s.cwd, resume: s.sessionId, provider, subscription: s.subscription || subscription }),
    onRename: async (s) => {
      if (!hasCwd(s)) return;
      const next = prompt('Rename this session:', s.title || '');
      if (next === null) return;
      try {
        await fetch('/api/session-title', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ cwd: s.cwd, sessionId: s.sessionId, title: next }),
        });
        loadResumable();
      } catch {
        // offline/blocked - list just keeps showing the old title, not fatal
      }
    },
    onView: (s) => hasCwd(s) && historyPane.open({
      sessionId: s.sessionId,
      cwd: s.cwd,
      label: s.title || s.label,
      provider,
      subscription: s.subscription || subscription,
      assistantLabel: providerCatalog.label(provider),
    }),
  };
  homeHistory = { key, provider, days: groupHome(sessions, jobsById), handlers };
  showHomeHistory();
}

// Static launch-time model/effort catalogs (formerly CLAUDE_START_MODELS/
// GROK_START_MODELS here) now live in provider-registry.js and ride down on
// /api/providers' launch.models / launch.effortOptions - see this file's
// launchConfig()/launchModels() below and fillSettingsEffortSelect() above.
// Claude is dynamic (launch.dynamicModels) like Codex now, not static.

function launchConfig(provider) {
  return providerCatalog.get(provider)?.launch || {};
}

function launchModels(provider) {
  const advertised = launchConfig(provider).models;
  if (Array.isArray(advertised) && advertised.length) {
    return advertised.map((item) => typeof item === 'string'
      ? { value: item, label: item }
      : { value: item?.value ?? item?.id ?? '', label: item?.label ?? item?.id ?? 'Default model' });
  }
  return [{ value: '', label: 'Default model' }];
}

function updateStartNameSummary() {
  const name = startNameInput.value.trim();
  document.getElementById('startNameSummary').textContent = name ? ' · ' + name : '';
}
startNameInput.addEventListener('input', updateStartNameSummary);

let startModelsRequest = 0;
async function fillStartModels() {
  const request = ++startModelsRequest;
  const provider = selectedProvider();
  startModelCatalog = [];
  startModelCatalogProvider = provider;
  let list = launchModels(provider);
  startModelSelect.disabled = false;
  startModelSelect.title = '';
  if (launchConfig(provider).dynamicModels) {
    startModelSelect.innerHTML = '<option value="">Loading models…</option>';
    startModelSelect.disabled = true;
    try {
      const params = new URLSearchParams();
      const subscription = selectedSubscription();
      if (subscription) params.set('subscription', subscription);
      const res = await fetch(`/api/providers/${encodeURIComponent(provider)}/models${params.toString() ? `?${params}` : ''}`);
      const models = await res.json();
      if (!res.ok) throw new Error(models.error || 'Could not load models');
      if (!Array.isArray(models)) throw new Error('Model list was not an array');
      if (request !== startModelsRequest) return;
      startModelCatalog = models;
      const mapped = models.map((model) => ({
        value: model.value, label: model.displayName || model.value,
      }));
      list = mapped;
    } catch (err) {
      list = [{ value: '', label: 'Default model (model list unavailable)' }];
      if (request === startModelsRequest) startModelSelect.title = String(err.message || err);
    }
    if (request !== startModelsRequest) return;
    startModelSelect.disabled = false;
  }
  startModelSelect.innerHTML = '';
  for (const item of list) {
    const opt = document.createElement('option');
    opt.value = item.value;
    opt.textContent = item.label;
    startModelSelect.append(opt);
  }
  if (typeof fillStartEffort === 'function') fillStartEffort();
}

// Launcher's effort/thinking-budget picker - same slot, repopulated per
// provider rather than two separate selects the user has to pick between.
// Options and value semantics match the mid-session Settings versions
// exactly (fillSettingsEffortSelect/THINKING_BUDGET_PRESETS) so "effort"
// means the same thing whether picked before or during a session.
function fillStartEffort() {
  const provider = selectedProvider();
  // thinkingBudget capability (Claude-only today) is what distinguishes the
  // three launcher shapes here, not the provider id. Grok ships a static
  // effortOptions catalog but no thinking-budget dial (second branch); a
  // provider with neither gets the generic value-list from launch.efforts.
  const thinkingBudget = providerCatalog.get(provider)?.capabilities?.thinkingBudget;
  const options = launchConfig(provider).effortOptions;
  const grok = !thinkingBudget && Array.isArray(options);
  const generic = !thinkingBudget && !grok;
  const advertisedEfforts = launchConfig(provider).efforts;
  const modelEfforts = launchConfig(provider).dynamicModels
    ? supportedEffortsForModel(startModelCatalog, startModelSelect.value, advertisedEfforts)
    : advertisedEfforts;
  const filteredOptions = Array.isArray(options)
    ? (launchConfig(provider).dynamicModels && Array.isArray(modelEfforts)
      ? options.filter((opt) => opt.value === '' || modelEfforts.includes(opt.value))
      : options)
    : null;
  const genericEfforts = Array.isArray(modelEfforts)
    ? [{ value: '', label: 'Default effort' }, ...modelEfforts.map((value) => ({ value, label: String(value) }))]
    : [];
  const list = grok ? filteredOptions : generic ? genericEfforts : THINKING_BUDGET_PRESETS;
  startEffortSelect.title = grok
    ? `${providerCatalog.label(provider)} reasoning effort for this session. Low is cheaper and faster; High/Extra high spend more on reasoning.`
    : generic
    ? `${providerCatalog.label(provider)} reasoning effort for this session.`
    : "Claude's thinking budget for this session - tokens it can spend reasoning before answering. Default lets the model decide (adaptive thinking on Opus 5/Sonnet 5/Fable 5); Off explicitly disables it.";
  startEffortSelect.innerHTML = '';
  startEffortLabel.textContent = thinkingBudget ? 'Thinking budget' : 'Effort';
  // Grok's effortOptions has no '' entry, so this override only ever fires
  // for Claude, whose row already carries the "Thinking budget" label.
  for (const item of list) {
    const opt = document.createElement('option');
    opt.value = item.value;
    opt.textContent = (thinkingBudget && item.value === '') ? 'Model default' : item.label;
    startEffortSelect.append(opt);
  }
  // Claude's dedicated effort dial - a real, separate SDK option (not the
  // thinking-token budget above) - only shown for Claude; Grok's own effort
  // concept already lives in the shared slot above.
  startEffortSelect.hidden = generic && !genericEfforts.length;
  startClaudeEffortSelect.hidden = !thinkingBudget;
  if (thinkingBudget) {
    startClaudeEffortSelect.title = CLAUDE_EFFORT_TITLE;
    startClaudeEffortSelect.innerHTML = '';
    for (const opt of (options || [])) {
      const option = document.createElement('option');
      option.value = opt.value;
      option.textContent = opt.value === '' ? 'Default (High)' : opt.label;
      startClaudeEffortSelect.append(option);
    }
  }
}

startTargetSelect.addEventListener('change', () => {
  try { localStorage.setItem('cockpit:startTarget', startTargetSelect.value); } catch { /* storage unavailable */ }
  refreshTargetLimits();
  syncProviderToggle();
  fillStartModels();
  fillStartEffort();
  loadResumable();
});
startModelSelect.addEventListener('change', fillStartEffort);
fillStartModels();

// The toggle is only a view of startTargetSelect, which stays the one value
// source: one radio per agent-and-account option, picking one sets the select
// and fires its change. Labels follow the options, which the quota pollers
// (subscription-limits.js) rewrite in place.
function chooseTarget(value) {
  if (startTargetSelect.value === value) return;
  startTargetSelect.value = value;
  startTargetSelect.dispatchEvent(new Event('change'));
}

function syncProviderToggle() {
  for (const radio of startProviderToggle.querySelectorAll('[role=radio]')) {
    const checked = radio.dataset.target === startTargetSelect.value;
    radio.setAttribute('aria-checked', String(checked));
    radio.tabIndex = checked ? 0 : -1;
  }
}

function renderProviderToggle() {
  const options = [...startTargetSelect.options];
  const pickerKind = providerPickerKind(options.length);
  startTargetSelect.hidden = pickerKind !== 'select';
  startProviderToggle.hidden = pickerKind !== 'toggle';
  startProviderToggle.replaceChildren();
  if (pickerKind !== 'toggle') return;
  for (const option of options) {
    const radio = document.createElement('button');
    radio.type = 'button';
    radio.setAttribute('role', 'radio');
    radio.dataset.target = option.value;
    radio.textContent = option.textContent;
    if (option.title) radio.title = option.title;
    radio.addEventListener('click', () => chooseTarget(option.value));
    startProviderToggle.append(radio);
  }
  syncProviderToggle();
}

new MutationObserver(() => {
  for (const radio of startProviderToggle.querySelectorAll('[role=radio]')) {
    const option = [...startTargetSelect.options].find((o) => o.value === radio.dataset.target);
    if (!option) continue;
    if (radio.textContent !== option.textContent) radio.textContent = option.textContent;
    if (option.title) radio.title = option.title;
    else radio.removeAttribute('title');
  }
}).observe(startTargetSelect, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['title', 'label'] });

startProviderToggle.addEventListener('keydown', (event) => {
  const step = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 0;
  if (!step) return;
  event.preventDefault();
  const radios = [...startProviderToggle.querySelectorAll('[role=radio]')];
  if (!radios.length) return;
  const current = radios.findIndex((radio) => radio.dataset.target === startTargetSelect.value);
  const next = radios[(current + step + radios.length) % radios.length];
  chooseTarget(next.dataset.target);
  next.focus();
});

// Checked once on launch (server caches the result too - see
// src/provider-availability.js). Strips any <option> for a provider whose
// CLI isn't installed here (e.g. no `grok` binary), and if that leaves only
// one provider standing, hides the picker entirely rather than showing a
// pointless single choice. 2-4 targets (agent and account) get the toggle,
// more the dropdown.
async function applyAvailableProviders() {
  try {
    const res = await fetch('/api/providers');
    if (res.status === 401) {
      operatorGate.show();
      return;
    }
    if (!res.ok) return;
    operatorGate.hide();
    const data = await res.json();
    const catalog = createProviderCatalog(data);
    const providers = catalog.list();
    if (!providers.length) return;
    providerCatalog = catalog;
    autopilotForm.refreshProviders(); // the placeholder catalog has no effort lists
    fillStartTargets();
    planUsagePanel.refresh();
    if (document.body.dataset.screen === 'launcher') refreshTargetLimits();
    fillStartModels();
    fillStartEffort();
    loadResumable();
    // A session can already be attached (resumed from localStorage) by the
    // time this resolves - applySession's providerCatalog.add() only ever
    // creates a thin {id, label} descriptor with no launch.efforts, so the
    // effort dropdown can render empty until this replaces it with the
    // real catalog entry. Re-filled now, not on the next idle-session state.
    if (currentProvider) fillSettingsEffortSelect(currentProvider);
  } catch {
    return; // launch-time hiccup - leave the dropdown as-is, Claude still works
  }
}
applyAvailableProviders();
fillStartEffort();

// One-time nag: the CLI's own promptSuggestionEnabled feature makes a
// server-side call every turn to suggest the next prompt, but cockpit's
// compose box already computes its own (computePromptSuggestion below), so
// that call is wasted when driven through here. Checked once at launch;
// silenced for good via patchSettings once the user dismisses it.
async function checkPromptSuggestionNag() {
  if (loadSettings().promptSuggestionNagDismissed) return;
  try {
    const res = await fetch('/api/prompt-suggestion-status');
    if (!res.ok) return;
    const { enabled } = await res.json();
    if (enabled) promptSuggestionNagModal.showModal();
  } catch {
    // best-effort - not worth surfacing a network hiccup for a nag dialog
  }
}
const promptSuggestionNagModal = document.getElementById('promptSuggestionNagModal');
document.getElementById('promptSuggestionNagDismissBtn').addEventListener('click', () => {
  patchSettings({ promptSuggestionNagDismissed: true });
  promptSuggestionNagModal.close();
});
const codexGitGuardSetupModal = document.getElementById('codexGitGuardSetupModal');
document.getElementById('codexGitGuardEnableBtn').addEventListener('click', () => codexGitGuardSetupModal.close('enable'));
document.getElementById('codexGitGuardDisableBtn').addEventListener('click', () => codexGitGuardSetupModal.close('disable'));

function askCodexGitGuardSetup() {
  codexGitGuardSetupModal.returnValue = '';
  return new Promise((resolve) => {
    codexGitGuardSetupModal.addEventListener('close', () => resolve(codexGitGuardSetupModal.returnValue), { once: true });
    codexGitGuardSetupModal.showModal();
  });
}

async function ensureCodexGitGuardConfigured(cwd) {
  try {
    const statusUrl = new URL('/api/git-guard', location.origin);
    if (cwd) statusUrl.searchParams.set('cwd', cwd);
    const statusResponse = await fetch(statusUrl.toString());
    if (!statusResponse.ok) throw new Error((await statusResponse.json().catch(() => ({}))).error || 'could not read the saved choice');
    const status = await statusResponse.json();
    if (status.configured) return true;

    const choice = await askCodexGitGuardSetup();
    if (choice !== 'enable' && choice !== 'disable') return false;
    const enabled = choice === 'enable';
    const saveResponse = await fetch('/api/git-guard', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: enabled ? 'commit' : 'off', validateCommitMessage: enabled }),
    });
    if (!saveResponse.ok) throw new Error((await saveResponse.json().catch(() => ({}))).error || 'could not save the choice');
    return true;
  } catch (err) {
    alert(`could not set up Git checks: ${err.message || err}`);
    return false;
  }
}
checkPromptSuggestionNag();

let cwdMissingTimer = 0;
document.getElementById('launcherForm').addEventListener('submit', (event) => {
  event.preventDefault();
  const cwd = cwdInput.value.trim();
  if (!cwd) {
    // Retriggerable: drop the class, force a reflow, put it back so a second
    // Start click blinks again even if the previous animation is mid-flight.
    cwdInput.classList.remove('cwd-missing');
    void cwdInput.offsetWidth;
    cwdInput.classList.add('cwd-missing');
    cwdInput.focus();
    clearTimeout(cwdMissingTimer);
    cwdMissingTimer = setTimeout(() => cwdInput.classList.remove('cwd-missing'), 700);
    return;
  }
  // Empty value ("Default") means don't send a model at all - same as
  // never having picked one, not a literal 'default' string the SDK would
  // have to resolve.
  const model = startModelSelect.value || undefined;
  const provider = selectedProvider();
  if (!provider) {
    alert('Select an available provider before starting a session.');
    return;
  }
  // Empty ("Default effort"/"Thinking: off") means skip it entirely below -
  // same "don't send what was never picked" rule as model above.
  const effortValue = startEffortSelect.value || undefined;
  const claudeEffortValue = startClaudeEffortSelect.value || undefined;
  // Cross-session delegation - name is what another
  // session addresses this one by via `/ask <Name>: ...`. Optional: an
  // unnamed session just can't be delegated to, same as today.
  const name = startNameInput.value.trim() || undefined;
  // Same thinkingBudget capability check as fillStartEffort - Claude is the
  // only provider today where the shared slot means "thinking budget" and
  // the dedicated startClaudeEffortSelect carries the real effort value.
  const thinkingBudgetCapable = providerCatalog.get(provider)?.capabilities?.thinkingBudget;
  startSession({
    cwd,
    model,
    provider,
    name,
    // Grok's effort rides the shared slot; Claude's rides its own dedicated
    // select - both are real creation-time `effort` values now (session.js
    // forwards Claude's into query()'s options too, see CLAUDE_EFFORTS).
    effort: thinkingBudgetCapable ? claudeEffortValue : effortValue,
    thinkingBudget: thinkingBudgetCapable ? effortValue : undefined,
  });
});

async function startSession({ cwd, resume, model, provider, name, effort, thinkingBudget, subscription = selectedSubscription() }) {
  if (startingSession) return;
  startingSession = true;
  sessionTransitionGen += 1;
  try {
    if (provider === 'codex' && !(await ensureCodexGitGuardConfigured(cwd))) return;
    const res = await fetch('/api/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // `effort` is a Grok spawn-time flag (grok-acp.js), so it's part of
      // creation itself - see routes/sessions.js. Claude's thinking budget has
      // no such creation-time param (it's always a live Query call), so it
      // rides in separately below once we have a token to call with.
      body: JSON.stringify({ cwd, resume, model, provider, name, effort, subscription, hideBuiltinPeerTools: loadSettings().hideBuiltinPeerTools }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      alert(`could not start session: ${err.error || res.statusText}`);
      return;
    }
    const { id, token } = await res.json();
    if (cwd) rememberRecentFolder(cwd);
    if (thinkingBudget) {
      // Best-effort: if this fails the session still starts fine at the SDK's
      // own model-dependent default, not worth blocking connect() over.
      // thinkingBudget is always a non-empty string when truthy - '0' (Off)
      // included, since JS string '0' is truthy even though numeric 0 isn't;
      // only the real "Default" value ('') is falsy and skips this block.
      await fetch(`/api/sessions/${encodeURIComponent(id)}/thinking`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ maxThinkingTokens: Number(thinkingBudget) }),
      }).catch(() => {});
    }
    connect(id, token);
    void checkForToolUpdate(provider);
  } catch (err) {
    alert(`could not start session: ${err.message || err}`);
  } finally {
    startingSession = false;
  }
}

// Async, best-effort "newer version available" popup after a session starts.
// The server decides whether there's anything to show (newer version exists
// and this tool hasn't been shown in the last 4 hours), so a quiet {update:
// null} means do nothing at all.
const updateAvailableModal = document.getElementById('updateAvailableModal');
const updateAvailableCommandEl = document.getElementById('updateAvailableCommand');
async function checkForToolUpdate(provider) {
  try {
    const res = await fetch(`/api/update-check?provider=${encodeURIComponent(provider)}`);
    if (!res.ok) return;
    const { update } = await res.json();
    if (!update || updateAvailableModal.open) return;
    document.getElementById('updateAvailableTitle').textContent = `${update.label} update available`;
    document.getElementById('updateAvailableSummary').textContent =
      `Version ${update.latest} is out (you have ${update.current}). To update, run:`;
    updateAvailableModal.dataset.provider = provider;
    updateAvailableCommandEl.textContent = update.command;
    document.getElementById('updateAvailableNote').textContent = update.note || '';
    document.getElementById('updateAvailableCopyBtn').textContent = 'Copy command';
    updateAvailableModal.showModal();
  } catch {
    // best-effort - a failed version check is never worth surfacing
  }
}
document.getElementById('updateAvailableCloseBtn').addEventListener('click', () => updateAvailableModal.close());
for (const [id, days] of [['updateAvailableSnooze1Btn', 1], ['updateAvailableSnooze7Btn', 7]]) {
  document.getElementById(id).addEventListener('click', () => {
    void fetch('/api/update-check/snooze', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: updateAvailableModal.dataset.provider, days }),
    }).catch(() => {});
    updateAvailableModal.close();
  });
}
document.getElementById('updateAvailableCopyBtn').addEventListener('click', async (event) => {
  try {
    await navigator.clipboard.writeText(updateAvailableCommandEl.textContent);
    event.currentTarget.textContent = 'Copied';
  } catch {
    // clipboard blocked - the command is selectable in the dialog
  }
});

// `reconnect: true` means this is the *same* session picking its websocket
// back up - the DOM, compose state and command list all stay put, and
// `since: lastSeq` asks the server for only what happened while the socket
// was down. Everything else is a new session as far as the client's view
// goes - full reset, full replay.
function connect(id, token, { reconnect = false } = {}) {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  historyLoadGen += 1;
  sessionTransitionGen += 1;
  if (ws) {
    // Plain assignment (not addEventListener), so this fully detaches the
    // old socket's handlers before closing it - otherwise its 'close'
    // handler fires asynchronously *after* the new socket below has
    // already opened, and disables compose out from under the live session.
    ws.onopen = ws.onclose = ws.onerror = ws.onmessage = null;
    ws.close();
  }
  if (sessionId !== id) {
    terminalPanel.setSession(null);
    sessionRenameModal.close();
    sessionSshMarked = false;
    try { sessionSshMarked = localStorage.getItem(`cockpit:ssh-tab:${id}`) === '1'; } catch { /* storage unavailable */ }
    tabChrome.setSshMarked(sessionSshMarked);
  }
  sessionId = id;
  sessionToken = token;
  intentionalClose = false;
  saveActiveSession(id, token);

  // Drop any in-banner request; attachClient replays the full pending
  // list. Must run on reconnect too or a second overlapping prompt
  // resolved while the socket was down would still occupy queue[0].
  approvalPanel.reset();

  if (!reconnect) {
    lastSeq = 0;
    streamEl.innerHTML = '';
    resetStreamView(streamEl);
    loadHistoryBar.hidden = true;
    loadHistoryBtn.disabled = false;
    loadHistoryBtn.textContent = 'Load earlier history';
    availableCommands = [];
    availableAgents = [];
    selectedAgentName = null; // new session - no reason to carry the last one's forced agent over
    // agentsBar itself now stays visible regardless of whether this session
    // has any agents - it also hosts turnChartToggleBtn (the "same line as
    // Agents" cost-graph button), which has nothing to do with the roster.
    // Only agentsBtn's own visibility still depends on availableAgents.
    agentsBtn.hidden = true;
    // Same idea as agentsBtn above: nothing to show yet, revealed by the
    // first cockpit:tasks push that actually has a task in it (see
    // ws.onmessage's cockpit:tasks branch) - a session that never calls a
    // Task* tool just never gets this button.
    taskPanelToggleBtn.hidden = true;
    agentsList.hidden = true;
    agentsList.innerHTML = '';
    agentsBtn.classList.remove('open');
    cachedModels = null;
    currentCapabilities = {};
    settingsEffortModelsPending = false;
    hasFileCheckpointing = true; // corrected by cockpit:hello before any message can reach renderMessage
    canForkConversation = true;
    rewindIncludesSelectedTurn = false;
    turnIndexUnreliable = false; // same
    previousState = null;
    agentLiveness.reset(); // new session - any toolUseIds a previous session's tracker was still polling are meaningless here
    statsPanel.reset(); // corrected by the first cockpit:usage push (sent on every attach, see session-registry.js)
    // Restores the panel's visibility to match the persisted setting -
    // returnToLauncher() force-hides it regardless while there's no
    // session to chart.
    turnChart.setEnabled(settings.isTurnChartEnabled());
    turnChart.reset();
    detailPane.setEnabled(settings.isDetailPaneEnabled());
    detailPane.reset(streamEl);
    queuePanel.reset(); // corrected by the first cockpit:queue push if a turn's already queued behind another, same as statsPanel above
    pluginsLoadedForSession = false; // new session - the plugin panel hasn't paid its one reload yet (B2)
    refreshCommandsAndAgents(); // fetched eagerly, not lazily like /model's picker - agentsBtn's own visibility depends on whether the list is empty
    sessionListPane.refreshCount(); // this tab just added a row to the server-wide count
  }

  document.body.dataset.screen = 'session';
  // detailPane.setEnabled() above ran its offset measurement while
  // streamWrap was still hidden, measuring a zero-width pane - re-measure
  // now that it's actually laid out, or #approvalBanner stays full
  // viewport width under the docked pane for the whole session.
  detailPane.syncOffset();

  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const op = getOperatorToken();
  const opQ = op ? `&op=${encodeURIComponent(op)}` : '';
  ws = new WebSocket(`${protocol}//${location.host}/ws?id=${encodeURIComponent(id)}&token=${encodeURIComponent(token)}&since=${lastSeq}${opQ}`);

  ws.onopen = () => {
    compose.setEnabled(true);
    reconnectAttempt = 0;
  };
  ws.onclose = () => {
    compose.setEnabled(false);
    if (intentionalClose) {
      setState('closed');
      return;
    }
    // Not a deliberate close - the session runs independently of the
    // browser, so a dropped socket alone is never a session event. Retry
    // with backoff rather than dumping the user to the launcher;
    // `since: lastSeq` on the next connect() picks up where this left off.
    setState('reconnecting');
    const delay = Math.min(1000 * 2 ** reconnectAttempt, 10000);
    reconnectAttempt += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (!intentionalClose && sessionId === id) connect(id, token, { reconnect: true });
    }, delay);
  };
  ws.onerror = () => setState('error');

  ws.onmessage = (event) => {
    lastMessageAt = Date.now(); // debug capture only (reportStuckBtn below) - "how long since anything arrived on this socket"
    let payload;
    try {
      payload = JSON.parse(event.data);
    } catch {
      return;
    }
    if (!payload || typeof payload !== 'object') return;
    if (payload.type === 'sdk:message') {
      if (typeof payload.seq === 'number') lastSeq = Math.max(lastSeq, payload.seq);
      if (!payload.message || typeof payload.message !== 'object') return;
      if (payload.message.type === 'system' && payload.message.subtype === 'commands_changed') {
        // Fire-and-forget push after a mid-session change (e.g. skills
        // discovered in a subdirectory) - replace, don't merge.
        availableCommands = payload.message.commands;
        return;
      }
      showBlockedCommand(payload.message.cockpit_popup);
      // Grab the index the point is about to get *before* rendering, so the
      // DOM stream-view.js is about to build for this message can be tagged
      // with the same index (data-turn-point) - that's what lets hovering a
      // bar in turn-chart.js find the tool blocks that produced it.
      const hasUsagePoint = payload.message.type === 'assistant' && payload.message._usageInfo;
      const turnPointIndex = hasUsagePoint ? turnChart.nextPointIndex() : null;
      renderMessage(streamEl, payload.message, {
        onRewindClick: canForkConversation ? onRewindClick : null,
        hasFileCheckpointing, turnIndexUnreliable, turnPointIndex,
        assistantLabel: sessionProviderLabel(), rewindLabel: rewindButtonLabel(), receivedAtMs: Date.now(),
        onSelectToolCall: selectLiveToolCall,
        onOpenAgentTab: openAgentTab,
        onToolCallStarted: (container, record) => {
          detailPane.onToolCallStarted(container, record);
          if (record.name === 'Agent') {
            runningAgentToolIds.add(record.id);
            // Independent of the line above: that Set drives the "running +
            // agent" glyph swap and gets cleared the moment the Agent tool's
            // own (unreliable) result arrives. This tracker keeps polling
            // past that point, since the real subagent work usually
            // outlives it - see agent-liveness.js.
            agentLiveness.track(currentProviderSessionId, record.id);
          }
        },
        onToolResultArrived: (container, id) => {
          detailPane.onToolResultArrived(container, id);
          runningAgentToolIds.delete(id);
        },
        onToolOutput: (container, id) => detailPane.onToolOutput(container, id),
        onShowDelegatedTrace: selectDelegatedTrace,
      });
      // One bar per priced assistant turn (turn-chart.js) - same
      // message._usageInfo session-registry.js already stashes for
      // stream-view.js's inline "$0.0X, N in, M out" labels, just fed to
      // the chart too instead of computed twice.
      if (hasUsagePoint) {
        turnChart.addPoint(payload.message._usageInfo);
      }
    } else if (payload.type === 'cockpit:gap') {
      // The event log evicted past what we last saw (event-log.js) - the
      // full resend that follows this marker needs a clean view to land
      // in, or it renders as duplicates appended after what's already there.
      historyLoadGen += 1;
      loadHistoryBtn.disabled = false;
      loadHistoryBtn.textContent = 'Load earlier history';
      streamEl.innerHTML = '';
      resetStreamView(streamEl);
      turnChart.reset(); // same full-resend replay, so the chart would otherwise double up its bars
      detailPane.reset(streamEl); // same reasoning - a pinned/live record from before the gap now points at DOM that's gone
      agentLiveness.reset(); // same reasoning - the resend will re-fire onToolCallStarted for any Agent call still open, re-tracking it fresh
    } else if (payload.type === 'cockpit:hello' || payload.type === 'cockpit:state') {
      applySession(payload.session);
    } else if (payload.type === 'cockpit:chained') {
      // Auto-chain (rate limit hit with "Chain automatically"): jump to the
      // new session. The old one stays open and idle on the server.
      if (payload.session) openChainedSession(payload.session);
    } else if (payload.type === 'cockpit:approval-request') {
      approvalPanel.enqueue(payload.request);
    } else if (payload.type === 'cockpit:approval-resolved') {
      approvalPanel.remove(payload.requestId);
    } else if (payload.type === 'cockpit:usage') {
      statsPanel.update(payload.usage, payload.context, payload.rateLimits);
      // context.autoCompact comes from src/context-usage.js server-side:
      // the SDK's real threshold when it's confirmed plausible, else the
      // same 80% fallback this used to hardcode. warnPercent/source drive
      // both this button and stats-panel.js's contextBar coloring, so the
      // two stop being independently-hardcoded constants.
      const pct = payload.context ? payload.context.percentage || 0 : 0;
      const autoCompact = payload.context?.autoCompact;
      const warnPercent = autoCompact?.warnPercent ?? 80;
      compactBtn.classList.toggle('compact-urgent', pct >= warnPercent);
      if (autoCompact) {
        compactBtn.title = autoCompact.enabled
          ? `Run /compact now to free up context (auto-compact fires around ${Math.round(warnPercent)}%${autoCompact.source === 'fallback' ? ', assumed' : ''})`
          : 'Run /compact now to free up context (auto-compact is off for this session)';
      }
    } else if (payload.type === 'cockpit:mcp-auth') {
      // MCP "needs-auth" badge - pushed whenever an elicitation catches a
      // URL-mode auth request or completion, so a settings modal left open
      // doesn't sit on a stale badge. mcpPanel has no setServers() of its
      // own, so this just re-runs the same GET refresh() open does.
      if (document.getElementById('settingsModal').open) mcpPanel.refresh();
    } else if (payload.type === 'cockpit:delegate-error') {
      // Cross-session delegation - sent straight back on the origin's own
      // socket when delegateTask throws. No durable eventLog entry for
      // this one (unlike the success marker): it's a synchronous rejection
      // of something that never got sent anywhere, nothing to replay.
      alert(`Could not ask "${payload.targetName}": ${payload.error}`);
    } else if (payload.type === 'cockpit:queue') {
      // Always the full current queue (session-registry.js's broadcastQueue
      // never sends a delta), sent on every attach and again on every real
      // change - queue-panel.js just replaces and re-renders.
      queuePanel.setQueue(payload.queue);
    } else if (payload.type === 'cockpit:tasks') {
      // Always the full current list, sent on every attach/reconnect and
      // every real change - detail-pane.js's Tasks tab just replaces and
      // re-renders, no merging. It owns "reveal the entry point once
      // there's something to show, never re-hide" and auto-switches into
      // the tab on first reveal, so force the pane on here for that.
      if (payload.tasks && payload.tasks.length > 0 && !settings.isDetailPaneEnabled()) {
        settings.setDetailPaneEnabled(true);
      }
      detailPane.setTasks(payload.tasks);
    } else if (payload.type === 'cockpit:watch-only') {
      // Normally already set from the summary at rejoin; this covers a tab
      // that reached a superagent worker some other way.
      setWatchOnly(true);
      setLiveWorker(false);
    } else if (payload.type === 'cockpit:capabilities') {
      // Sent on every attach with both flags, and by the superagent runner
      // with only `live` when an attempt goes live or ends. The runner's
      // sessions are always supervisor-owned, so without `watchOnly` a
      // session that is not live is watch only.
      const live = payload.live === true;
      setWatchOnly(typeof payload.watchOnly === 'boolean' ? payload.watchOnly : !live);
      setLiveWorker(live);
    } else if (payload.type === 'cockpit:live-refused') {
      renderMessage(streamEl, { type: 'result', subtype: 'error', error: payload.error });
    } else if (payload.type === 'cockpit:error') {
      renderMessage(streamEl, { type: 'result', subtype: 'error', error: payload.error });
    }
  };
}

// Full cwd was crowding out everything else in the header on a deep path -
// last two segments is enough to place the session at a glance, and the
// rename-tab tooltip (sessionLabelEl.title, set once above) still carries
// the full path on hover for whoever needs the whole thing.
function shortenCwd(cwd) {
  // /[\\/]/ , not '/' - a Windows cwd (`D:\Dev\AI\prompt-cockpit`) has no
  // `/` at all, so splitting on '/' alone sees one giant "segment" and
  // never shortens on Windows.
  const parts = cwd.split(/[\\/]/).filter(Boolean);
  if (parts.length <= 2) return cwd; // already short - nothing to trim
  return `.../${parts.slice(-2).join('/')}`;
}

function applySession(session) {
  promptHistory.setCwd(session.cwd); // no-ops if unchanged - safe on every cockpit:state broadcast, not just the first
  // A session can arrive before the async provider catalog refresh, or from
  // a newer server that advertises a provider this browser has not seen.
  // Preserve that id and create a neutral descriptor instead of presenting
  // it as Claude.
  if (typeof session.provider === 'string' && session.provider) providerCatalog.add(session.provider);
  currentProvider = providerCatalog.validate(session.provider) || session.provider || currentProvider;
  terminalPanel.setSession(sessionId, sessionToken, currentProvider);
  currentCwd = session.cwd;
  currentProviderSessionId = session.providerSessionId || session.claudeSessionId || null;
  currentSubscription = session.subscription || null;
  exportBtn.disabled = !currentProviderSessionId;
  currentSessionName = session.name || null;
  compose.setDefaultPlaceholder(composePlaceholder());
  copyLastBtn.title = `Copy ${sessionAddressName()}'s most recent reply`;
  const providerLabel = sessionProviderLabel();
  // A durable title (session.name) leads the line, but the starting folder
  // still rides along after it instead of getting replaced outright - a
  // renamed session shouldn't lose "where is this running" at a glance.
  // No name yet: fall back to the usual cwd/provider/tab-count summary.
  sessionLabelEl.textContent = currentSessionName
    ? `${currentSessionName}  ·  ${shortenCwd(session.cwd)}`
    : `${shortenCwd(session.cwd)}  ·  ${providerLabel}${session.tabCount > 1 ? `  ·  ${session.tabCount} tabs` : ''}`;
  sessionLabelEl.title = `${session.cwd} - click to rename this session`; // full path survives on hover once the label itself is truncated
  if (session.subscriptionLabel) {
    sessionLabelEl.textContent += `  ·  ${session.subscriptionLabel}`;
    sessionLabelEl.title += ` (${session.subscriptionLabel} subscription)`;
  }
  // /[\\/]/ , same fix as shortenCwd above - a Windows cwd has no '/', so
  // this used to always fall through to the full path instead of just its
  // last segment.
  if (!tabChrome.isUserNamed()) tabChrome.setAutoName(currentSessionName || session.cwd.split(/[\\/]/).filter(Boolean).pop() || session.cwd);
  setState(session.state);
  // Turns-in-flight badge - debug option, off by default; when on, only
  // shown once there's something to explain/unstick. Skips the update
  // while a click is armed so a summary landing mid-confirm-window doesn't
  // blow away the "Nothing running?" label out from under the second click.
  lastPendingTurnsCount = session.pendingTurnsCount || 0;
  if (!forceIdleArmed) {
    pendingTurnsBadge.textContent = String(lastPendingTurnsCount);
    pendingTurnsBadge.hidden = !(settings.isPendingTurnsBadgeEnabled() && lastPendingTurnsCount > 0);
  }
  currentMode = session.mode;
  currentModel = session.model;
  hasFileCheckpointing = session.hasFileCheckpointing;
  currentCapabilities = session.capabilities || {};
  const caps = currentCapabilities;
  canForkConversation = caps.conversationFork !== false;
  rewindIncludesSelectedTurn = caps.rewindIncludesSelectedTurn === true;
  // Grok's and Codex's own approval responses have no project-level scope
  // (only turn/session) - offering "always in this project" for either
  // would promise a persistence that server-side never happens.
  const projectApprovalOption = alwaysAllowScope.querySelector('option[value="project"]');
  if (projectApprovalOption) {
    projectApprovalOption.hidden = caps.projectPersistentApprovals !== true;
    if (projectApprovalOption.hidden && alwaysAllowScope.value === 'project') alwaysAllowScope.value = '';
  }
  autoContinueLabel.hidden = caps.autoContinue !== true;
  const thinkingGroup = document.getElementById('thinkingControlsGroup');
  if (thinkingGroup) thinkingGroup.hidden = caps.thinkingBudget !== true;
  const effortGroup = document.getElementById('effortControlsGroup');
  if (effortGroup) effortGroup.hidden = !caps.effort;
  if (effortBtn) {
    fillSettingsEffortSelect(currentProvider);
    effortBtn.value = session.effort || '';
  }
  for (const tab of document.querySelectorAll('.settings-tab[data-settings-tab="mcp"], .settings-tab[data-settings-tab="plugins"]')) {
    tab.hidden = caps.mcpToggle !== true;
  }
  const showRestartNotes = Boolean(caps.mcpToggle && caps.pluginToggleViaHandle);
  const mcpNote = document.getElementById('mcpProviderNote');
  const pluginNote = document.getElementById('pluginProviderNote');
  if (mcpNote) mcpNote.hidden = !showRestartNotes;
  if (pluginNote) pluginNote.hidden = !showRestartNotes;
  turnIndexUnreliable = session.turnIndexUnreliable;
  modeBtn.value = session.mode; applyModeColor(session.mode);
  // != null, not a truthiness check - maxThinkingTokens: 0 is the real
  // "Off" value (THINKING_BUDGET_PRESETS above) and is falsy in JS, so a
  // `session.maxThinkingTokens ? ... : ''` here would render Off as Default.
  thinkingBudgetBtn.value = session.maxThinkingTokens != null ? String(session.maxThinkingTokens) : '';
  thinkingDisplayBtn.value = session.thinkingDisplay || '';
  lastThinkingState = { model: session.model, effort: session.effort || null, maxThinkingTokens: session.maxThinkingTokens ?? null };
  applyThinkingRules();
  applyModelBadge(session);
  // Server is the source of truth (registry.js flips this false once
  // loadEarlierHistory has nothing left) - reflects it on every summary,
  // safe to repeat since it's idempotent either way.
  loadHistoryBar.hidden = !session.hasEarlierHistory;
  // Auto-continue checkbox + banner: server is the source of truth here
  // too, same idempotent-repeat-on-every-summary pattern as the history
  // bar above - a checkbox toggled from another tab, or a timer firing
  // server-side, shows up here without this tab having done anything.
  autoContinueBtn.checked = Boolean(session.autoContinue);
  chainUi.render(session, { supportsRateLimits: caps.autoContinue === true });
  if (session.rateLimitHit) {
    const resetsAt = session.rateLimitHit.resetsAt;
    const when = resetsAt ? new Date(resetsAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : 'unknown time';
    rateLimitBanner.textContent = session.autoContinue
      ? `⏳ Usage limit hit - resumes at ${when}`
      : `⚠ Usage limit hit - resets at ${when}`;
    rateLimitBanner.hidden = false;
  } else {
    rateLimitBanner.hidden = true;
  }
  // The ws itself can stay open after the underlying query() has died
  // (session.js's for-await throws or exits) - relying only on ws 'close'
  // to disable compose left a dead session accepting input with no
  // feedback that it was going nowhere.
  if (session.state === 'error' || session.state === 'closed') {
    compose.setEnabled(false);
    // This session just ended on the server without going through
    // closeSession() (crashed CLI, closed elsewhere) - that path already
    // calls refreshCount() itself, but this one doesn't otherwise touch
    // sessionListPane, so the header's count would stay stale otherwise.
    sessionListPane.refreshCount();
  }
}

// Drives the state icon: a static dot when idle, a classic ASCII spinner
// while running/reconnecting - actual motion rather than a color/opacity
// toggle, so "busy" reads clearly even to someone who can't tell the state
// colors apart. Driven by setInterval, not a CSS animation, so it can't
// get silently deprioritized in a background tab.
const SPIN_INTERVAL_MS = 120;
const SPINNER_FRAMES = ['|', '/', '-', '\\'];
// Distinct glyph set for "a subagent (Task/Agent tool) is in flight" - same
// interval and mechanism as the plain running spinner, just a shape that
// doesn't read as the classic ASCII spinner, so busy-with-a-subagent is
// visibly different from an ordinary turn at a glance.
const AGENT_SPINNER_FRAMES = ['◐', '◓', '◑', '◒'];
const IDLE_ICON = '•'; // •
let spinTimer = null;
let spinFrame = 0;
// Tool-call ids for currently in-flight Agent (subagent/Task) tool calls -
// drives the alt-glyph spinner while the main turn's own Agent call hasn't
// returned yet, but says nothing about the subagent itself, which usually
// keeps working well past that (see agentLiveness below).
const runningAgentToolIds = new Set();
let currentState = 'idle'; // mirrors the last value passed to setState() - renderStateIcon()/the agentLiveness callback below both need it, and the latter fires on its own timer, independent of setState
let agentLiveCount = 0; // count from agentLiveness's onChange - >0 means some subagent is still believed alive, regardless of what the main turn is doing

// Ambient "a subagent is still running" tracker (agent-liveness.js) - unlike
// runningAgentToolIds above, keeps counting a subagent as alive past the
// point its wrapping Agent tool call's own result arrives, since that
// result isn't a reliable "the subagent is done" signal. Only changes
// anything visible while the main turn is idle - see renderStateIcon().
const agentLiveness = createAgentLivenessTracker({
  getSubscription: () => currentSubscription,
  onChange: (count) => {
    agentLiveCount = count;
    renderStateIcon();
  },
});

// Recomputes what the state icon should show from the two independent
// signals that can each change it: setState(state) (the main turn) and
// agentLiveness's onChange (a subagent's own liveness poll). Split out from
// setState so the latter can call this without pretending the main turn
// changed state.
function renderStateIcon() {
  // "Idle, but a subagent is still cooking" - distinct from the plain idle
  // dot (still spins, still uses the agent glyph set) and from the
  // running-state spinner (agent-idle CSS class colors it separately, so it
  // can't be mistaken for an ordinary running turn at a glance).
  const agentIdle = currentState === 'idle' && agentLiveCount > 0;
  stateLabelEl.classList.toggle('agent-idle', agentIdle);
  const stateText = agentIdle ? `${currentState} (subagent still running)` : currentState;
  stateLabelEl.title = stateText;
  stateLabelEl.setAttribute('aria-label', `Session status: ${stateText}`);
  if (currentState === 'running' || currentState === 'reconnecting' || agentIdle) startSpinner();
  else stopSpinner();
}

function startSpinner() {
  if (spinTimer) return; // already running - renderStateIcon can be called repeatedly for the same state
  // Deliberately ignores prefers-reduced-motion: this one small icon is the
  // cockpit's only "something is happening" signal, and the spinner beats
  // a steady color even with reduced-motion on system-wide.
  spinTimer = setInterval(() => {
    spinFrame = (spinFrame + 1) % SPINNER_FRAMES.length;
    // Re-derived every tick (not fixed at start time) so a mode change
    // mid-spin - e.g. the main turn going idle while its subagent is still
    // alive - picks up the right glyph set without needing to stop/restart
    // the interval.
    const frames = (runningAgentToolIds.size > 0 || (currentState === 'idle' && agentLiveCount > 0)) ? AGENT_SPINNER_FRAMES : SPINNER_FRAMES;
    stateIconEl.textContent = frames[spinFrame];
  }, SPIN_INTERVAL_MS);
}

function stopSpinner() {
  if (spinTimer) {
    clearInterval(spinTimer);
    spinTimer = null;
  }
  stateIconEl.textContent = IDLE_ICON;
  runningAgentToolIds.clear(); // no turn in flight - any tracked subagent id is stale
}

function setState(state) {
  currentState = state;
  stateLabelEl.className = `state ${state}`;
  renderStateIcon(); // sets the hover tooltip too, plus starts/stops the spinner
  // Stop (lives in #activityBar next to the state spinner - index.html)
  // only shows while there's actually a turn to cancel - reconnecting/idle/
  // error/closed all have nothing in flight on this connection to interrupt.
  stopBtn.hidden = state !== 'running';
  if (state !== 'running') disarmStop(); // never carry an armed "click again" into the next turn
  // A turn that finished while this tab was unfocused is the terminal
  // bell's replacement - caught here as the running-to-idle
  // edge rather than on every 'idle' so it doesn't re-fire on states that
  // were never running (e.g. the initial idle after connect).
  if (document.hidden && previousState === 'running' && state === 'idle') {
    tabChrome.setNeedsAttention(true);
  }
  // Prompt suggestion (compose.js): computed once per completed turn, same
  // running->idle edge as the tab-attention ping above, not on every 'idle'
  // (would just be recomputing from the same last reply on states that were
  // never running - e.g. the initial idle right after connect, where
  // there's no assistant reply yet to suggest from anyway).
  if (previousState === 'running' && state === 'idle') {
    compose.setSuggestion(computePromptSuggestion());
  } else if (state === 'running') {
    compose.clearSuggestion(); // stale the moment a new turn starts, whether it came from accepting the suggestion or typing something else
  }
  previousState = state;
  tabChrome.setState(state);
}

// Heuristic source for the prompt-suggestion ghost text: the last assistant
// reply's first open checklist item (`- [ ] ...`), if it wrote one. Reads
// the DOM, same as copyLastBtn above and for the same reason (stream-view.js
// keeps no separate client-side message array). No open checkbox in the
// reply -> null -> compose.js falls back to its default placeholder text.
function computePromptSuggestion() {
  const replies = streamEl.querySelectorAll('.msg.assistant:not(.delegated-reply) .body');
  const last = replies[replies.length - 1];
  if (!last) return null;
  const match = assistantBodySource(last).match(/^\s*[-*]\s*\[ \]\s*(.+)$/m);
  return match ? match[1].trim() : null;
}

// A superagent worker is watched, never driven: the server refuses its input
// and POSTs (ERR_WATCH_ONLY), and body.watch-only (style-autopilot.css) hides
// the controls that would only earn that refusal. The git-guard select is
// disabled rather than hidden so its current mode stays readable. The Plugins
// tab goes entirely: even listing plugins is a POST (loadOrReloadPlugins).
function setWatchOnly(on) {
  document.body.classList.toggle('watch-only', on);
  document.getElementById('watchOnlyBanner').hidden = !on;
  document.getElementById('gitGuardModeBtn').disabled = isSupervisedWorker();
}

// A live superagent attempt takes the user's input, queue edits, approval
// decisions (allow-once) and Stop, and nothing else (session-actions.js's
// LIVE_ACTIONS), so body.live-worker hides the same refused controls as
// watch-only but leaves the composer, the queue, the approval controls and Stop.
function setLiveWorker(on) {
  document.body.classList.toggle('live-worker', on);
  document.getElementById('liveWorkerBanner').hidden = !on;
  document.getElementById('gitGuardModeBtn').disabled = isSupervisedWorker();
  if (on) startCompanionPoll(); else stopCompanionPoll();
}

// A live worker may start the brainstorming visual companion at any point,
// so the session page asks for it every 5 s while the session is a live
// worker; detail-pane.js reveals the Companion tab on the first one found.
const COMPANION_POLL_MS = 5000;
let companionTimer = null;
let companionRevealedFor = null;

async function pollCompanion() {
  const id = sessionId;
  if (!id || !sessionToken) return;
  try {
    const res = await fetch(`/api/sessions/${encodeURIComponent(id)}/companion`, { headers: authHeaders() });
    if (!res.ok || id !== sessionId || !document.body.classList.contains('live-worker')) return;
    const { companion } = await res.json();
    if (companion && companionRevealedFor !== id) {
      companionRevealedFor = id;
      if (!settings.isDetailPaneEnabled()) settings.setDetailPaneEnabled(true);
    }
    detailPane.setCompanion(companion || null);
  } catch { /* the next poll retries */ }
}

// Polls at once even when the timer already runs: a timer started before
// connect() set the session id polled nothing, and the capabilities frame
// that calls this again is the first moment a poll can work.
function startCompanionPoll() {
  pollCompanion();
  if (companionTimer != null) return;
  companionTimer = setInterval(pollCompanion, COMPANION_POLL_MS);
}

function stopCompanionPoll() {
  if (companionTimer != null) clearInterval(companionTimer);
  companionTimer = null;
  companionRevealedFor = null;
}

function isSupervisedWorker() {
  return document.body.classList.contains('watch-only') || document.body.classList.contains('live-worker');
}

// Reconnect-on-reload: if this browser tab already had a live
// session open, rejoin it instead of showing the launcher. `GET
// /api/sessions/:id` confirms it is still live before attempting the
// websocket - a stale/closed id falls through to the ordinary launcher.
async function rejoinActiveSession() {
  const saved = loadActiveSession();
  if (!saved) return false;
  const gen = sessionTransitionGen;
  try {
    const res = await fetch(`/api/sessions/${encodeURIComponent(saved.id)}`, { headers: { authorization: `Bearer ${saved.token}` } });
    if (gen !== sessionTransitionGen || sessionId) return true;
    if (!res.ok) {
      clearActiveSession();
      return false;
    }
    const summary = await res.json().catch(() => ({}));
    setWatchOnly(summary.watchOnly === true);
    setLiveWorker(summary.live === true);
    connect(saved.id, saved.token);
    return true;
  } catch {
    return false;
  }
}

adoptAttachedSession().then(() => rejoinActiveSession()).then((rejoined) => {
  if (!rejoined) loadResumable();
});
