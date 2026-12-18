// Presentation-only helpers for the auto-pilot panel and bell. Pure: no DOM,
// no fetch, no clock of its own - every function that needs "now" takes it as
// a parameter, which is what makes this file unit-testable with no jsdom
// (tests/autopilot-format.test.mjs, same shape as turn-chart.js's
// niceScaleMax).
//
// The temporal math itself is NOT here: nextRunAt/backoffMs live in
// src/autopilot-schedule.js and are served to the browser verbatim
// (static-files.js's SHARED_SRC_FILES), so this label and the server's own
// firing decision can never disagree.
//
// They are INJECTED rather than imported, and that is load-bearing: the
// browser reaches that module at `/autopilot-schedule.js`, but Node resolves
// a root-absolute specifier against the filesystem root (`C:\autopilot-
// schedule.js`) and throws ERR_MODULE_NOT_FOUND. An import here would make
// this whole file unimportable from tests/ - which is exactly why every
// other Node-tested public/ module (turn-chart.js, ask-picker.js,
// provider-catalog.js, markdown.js) has zero imports. autopilot-panel.js
// passes the real functions in; the test passes the same ones via a plain
// relative import of ../src/autopilot-schedule.js.

export const WEEKDAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

export function formatMinuteOfDay(minute) {
  const h = Math.floor(minute / 60);
  const m = minute % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function formatInterval(everyMinutes) {
  if (everyMinutes < 60) return `${everyMinutes} min`;
  const h = Math.floor(everyMinutes / 60);
  const m = everyMinutes % 60;
  return m === 0 ? `${h} h` : `${h} h ${m} min`;
}

function formatWeekdays(weekdays) {
  const days = [...new Set(weekdays || [])].sort((a, b) => a - b);
  if (days.length === 7) return 'daily';
  if (days.length === 0) return 'never';
  // Only collapse a genuinely contiguous run, so [1,3,5] never renders as a
  // range that would read as "every day Mon through Fri".
  const contiguous = days.every((d, i) => i === 0 || d === days[i - 1] + 1);
  if (contiguous && days.length > 2) return `${WEEKDAY_LABELS[days[0]]}–${WEEKDAY_LABELS[days[days.length - 1]]}`;
  return days.map((d) => WEEKDAY_LABELS[d]).join(', ');
}

export function describeSchedule(pilot) {
  const { everyMinutes, window } = pilot.schedule;
  const base = `every ${formatInterval(everyMinutes)}`;
  if (!window) return base;
  const span = `${formatMinuteOfDay(window.fromMinute)}–${formatMinuteOfDay(window.toMinute)}`;
  // A window whose end is before its start crosses midnight, and the weekday
  // set names the day it OPENED - worth saying out loud, because "Mon–Fri
  // 22:00–06:00" otherwise reads as an impossible eight-hour negative.
  const overnight = window.fromMinute > window.toMinute ? ' (overnight)' : '';
  return `${base}, ${formatWeekdays(window.weekdays)} ${span}${overnight}`;
}

export function describeNextRun(pilot, atMs, { nextRunAt }) {
  if (!pilot.enabled) return 'disabled';
  const next = nextRunAt(pilot, atMs);
  if (next === null) return 'no upcoming run (the active window is unreachable)';
  if (next <= atMs) return 'due now';
  const failures = pilot.consecutiveFailures || 0;
  // Any failure at all has pushed this time out, so any failure is worth
  // naming. dueAt ADDS backoffMs to the interval rather than replacing it
  // (src/autopilot-schedule.js:36-41) - under the replacing reading a first
  // failure would delay nothing, which is precisely the hole that file's own
  // comment rejects. So there is no "back-off that changed nothing" case to
  // suppress here.
  const suffix = failures > 0
    ? ` (backing off after ${failures} failure${failures === 1 ? '' : 's'})`
    : '';
  return `next run in ${formatApproxSpan(next - atMs)}${suffix}`;
}

function formatApproxSpan(ms) {
  if (ms < MIN) return 'under a minute';
  if (ms < HOUR) return `${Math.round(ms / MIN)} min`;
  if (ms < DAY) {
    const h = Math.floor(ms / HOUR);
    const m = Math.round((ms % HOUR) / MIN);
    return m === 0 ? `${h} h` : `${h} h ${m} min`;
  }
  const days = Math.round(ms / DAY);
  return `${days} day${days === 1 ? '' : 's'}`;
}

export function formatRelativeTime(ms, atMs) {
  if (ms == null) return 'never';
  const delta = atMs - ms;
  if (delta < MIN) return 'just now';
  if (delta < HOUR) return `${Math.floor(delta / MIN)} min ago`;
  if (delta < DAY) return `${Math.floor(delta / HOUR)} h ago`;
  const days = Math.floor(delta / DAY);
  return days === 1 ? 'yesterday' : `${days} days ago`;
}

export function formatDuration(ms) {
  if (ms == null || !Number.isFinite(ms)) return '—';
  const totalSeconds = Math.floor(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  if (totalSeconds < 3600) return `${Math.floor(totalSeconds / 60)}m ${totalSeconds % 60}s`;
  return `${Math.floor(totalSeconds / 3600)}h ${Math.floor((totalSeconds % 3600) / 60)}m`;
}

export function describeSpend({ costUsd = 0, unpricedRuns = 0 } = {}, dailyCostCapUsd) {
  const spent = `$${costUsd.toFixed(2)}`;
  const base = dailyCostCapUsd == null
    ? `${spent} today (no cap)`
    : `${spent} / $${dailyCostCapUsd.toFixed(2)} today`;
  if (!unpricedRuns) return base;
  // costForUsage returns null for a model with no pricing entry
  // (src/usage.js:52) rather than guessing, so those runs contribute nothing
  // and the cap can be exceeded. Say so instead of implying the number is
  // complete.
  const plural = unpricedRuns === 1 ? '1 run on an unpriced model' : `${unpricedRuns} runs on unpriced models`;
  return `${base} · ${plural}, so the real total is higher`;
}

const OUTCOME_LABELS = {
  finished: 'finished',
  'timed-out': 'timed out',
  errored: 'errored',
  'closed-externally': 'closed by hand',
};
const FAILURE_OUTCOMES = new Set(['timed-out', 'errored']);

export function describeOutcome(pilot, atMs) {
  if (!pilot.lastRunAt || !pilot.lastOutcome) return 'never run';
  const label = OUTCOME_LABELS[pilot.lastOutcome] || pilot.lastOutcome;
  const when = formatRelativeTime(pilot.lastRunAt, atMs);
  const failures = pilot.consecutiveFailures || 0;
  if (failures > 0 && FAILURE_OUTCOMES.has(pilot.lastOutcome)) {
    return `${label} ${when} (${failures} failure${failures === 1 ? '' : 's'} in a row)`;
  }
  return `${label} ${when}`;
}

// ---- Pane helpers (cards, run strip, logs) ----

export function formatElapsed(ms) {
  if (ms == null || !Number.isFinite(ms) || ms < MIN) return '<1m';
  const totalMin = Math.floor(ms / MIN);
  if (totalMin < 60) return `${totalMin}m`;
  return `${Math.floor(totalMin / 60)}h ${totalMin % 60}m`;
}

// `live` is the running entry for this pilot ({ startedAt, blocked }) or null.
export function stateBadge(pilot, live, atMs, { nextRunAt }) {
  const title = describeNextRun(pilot, atMs, { nextRunAt });
  if (live) {
    if (live.blocked) return { kind: 'needs-input', text: 'Needs input', title: 'The run is waiting for an approval or an answer' };
    const elapsed = formatElapsed(live.startedAt == null ? null : atMs - live.startedAt);
    return { kind: 'running', text: `● Running · ${elapsed}`, title: 'A run is in progress' };
  }
  const failures = pilot.consecutiveFailures || 0;
  if (!pilot.enabled) {
    const auto = failures >= 3
      ? `Disabled automatically after ${failures} failures in a row`
      : 'disabled';
    return { kind: 'off', text: 'Next: off', title: auto };
  }
  const next = nextRunAt(pilot, atMs);
  const backoff = failures > 0 ? ' · backing off' : '';
  if (next === null) return { kind: 'next', text: `Next: none${backoff}`, title };
  if (next <= atMs) return { kind: 'next', text: `Next: due now${backoff}`, title };
  return { kind: 'next', text: `Next: in ${formatApproxSpan(next - atMs)}${backoff}`, title };
}

export function squareKind(item) {
  if (item.live) return item.blocked ? 'warn' : 'running';
  switch (item.event) {
    case 'finished': return 'ok';
    case 'errored':
    case 'timed-out': return 'error';
    case 'blocked': return 'warn';
    default: return 'muted';
  }
}

function usd(n) {
  if (n > 0 && n < 0.01) return '< $0.01';
  return `$${n.toFixed(2)}`;
}

function squareCost(item) {
  if (item.event === 'skipped' || item.event === 'blocked') return null;
  const known = typeof item.costUsd === 'number' && Number.isFinite(item.costUsd);
  if (item.costUnpriced) return known ? `at least ${usd(item.costUsd)}` : 'cost not available';
  return known ? usd(item.costUsd) : null;
}

const SQUARE_LABELS = { ...OUTCOME_LABELS, skipped: 'skipped', blocked: 'blocked' };

export function squareTitle(item) {
  const d = new Date(item.startedAt ?? item.ts);
  const when = `${WEEKDAY_LABELS[d.getDay()]} ${formatMinuteOfDay(d.getHours() * 60 + d.getMinutes())}`;
  const parts = [when, SQUARE_LABELS[item.event] || item.event];
  if (typeof item.durationMs === 'number') parts.push(formatDuration(item.durationMs));
  const cost = squareCost(item);
  if (cost) parts.push(cost);
  if (item.reason) parts.push(item.reason);
  return parts.join(' · ');
}

const LOG_BADGES = {
  fired: { text: 'fired', kind: 'accent' },
  finished: { text: 'finished', kind: 'ok' },
  skipped: { text: 'skipped', kind: 'muted' },
  blocked: { text: 'blocked', kind: 'warn' },
  answered: { text: 'auto-answered', kind: 'accent' },
  'timed-out': { text: 'timed out', kind: 'error' },
  errored: { text: 'errored', kind: 'error' },
  'closed-externally': { text: 'closed by hand', kind: 'muted' },
  'carry-forward': { text: 'carried forward', kind: 'muted' },
};

export function logEventBadge(event) {
  return LOG_BADGES[event] || { text: String(event ?? ''), kind: 'muted' };
}

const pad2 = (n) => String(n).padStart(2, '0');
const dayKey = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
};

// Same label rule as public/home-list.js (copied: this file stays import-free).
export function groupLogsByDay(entries, atMs) {
  const todayKey = dayKey(atMs);
  const yesterdayKey = dayKey(atMs - DAY);
  const nowYear = new Date(atMs).getFullYear();
  const sorted = [...(entries || [])].sort((a, b) => b.ts - a.ts);
  const groups = [];
  const byKey = new Map();
  for (const entry of sorted) {
    const key = dayKey(entry.ts);
    let group = byKey.get(key);
    if (!group) {
      let label;
      if (key === todayKey) label = 'Today';
      else if (key === yesterdayKey) label = 'Yesterday';
      else {
        const opts = { weekday: 'short', day: 'numeric', month: 'short' };
        if (new Date(entry.ts).getFullYear() !== nowYear) opts.year = 'numeric';
        label = new Date(entry.ts).toLocaleDateString(undefined, opts);
      }
      group = { key, label, entries: [] };
      byKey.set(key, group);
      groups.push(group);
    }
    group.entries.push(entry);
  }
  return groups;
}

// ---- Form helpers (permission-mode cards, schedule preview) ----

export const PERMISSION_MODE_INFO = {
  default: { label: 'default', text: 'Stops and waits for you on each permission prompt.' },
  acceptEdits: { label: 'acceptEdits', text: 'Edits files without asking; other tools still ask.' },
  plan: { label: 'plan', text: 'Plans only; does not change files.' },
  dontAsk: { label: 'dontAsk', text: 'Never prompts: runs what your rules allow.' },
  auto: { label: 'auto', text: 'Approves routine actions itself; asks for risky ones.' },
  bypassPermissions: { label: 'bypassPermissions', text: 'Runs every tool without asking.' },
};

// `autoAllow` is AUTO_ALLOW_MODES (a Set), passed in so this file stays
// import-free and the unattended mark can never drift from the real policy.
export function modeCards(modes, autoAllow) {
  return (modes || []).map((mode) => {
    const info = PERMISSION_MODE_INFO[mode] || { label: mode, text: '' };
    return { mode, label: info.label, text: info.text, unattended: Boolean(autoAllow?.has(mode)) };
  });
}

export function upcomingRuns(pilotLike, atMs, count, { nextRunAt }) {
  const times = [];
  let t = nextRunAt(pilotLike, atMs);
  while (t !== null && t !== undefined && times.length < count) {
    if (times.length > 0 && t <= times[times.length - 1]) break;
    times.push(t);
    t = nextRunAt({ ...pilotLike, lastRunAt: t, consecutiveFailures: 0 }, t);
  }
  return times;
}

export function describeUpcoming(times, atMs) {
  if (!times || times.length === 0) return 'No run in the next 8 days: the window never opens.';
  const clock = (ms) => {
    const d = new Date(ms);
    return formatMinuteOfDay(d.getHours() * 60 + d.getMinutes());
  };
  const dayOf = (ms) => {
    const key = dayKey(ms);
    if (key === dayKey(atMs)) return 'today';
    if (key === dayKey(atMs + DAY)) return 'tomorrow';
    return WEEKDAY_LABELS[new Date(ms).getDay()];
  };
  const labels = times.map((t, i) => {
    if (i === 0 && t - atMs <= MIN) return 'now';
    if (i > 0 && dayKey(times[i - 1]) === dayKey(t)) return clock(t);
    return `${dayOf(t)} ${clock(t)}`;
  });
  return `Next: ${labels[0]}${labels.length > 1 ? `, then ${labels.slice(1).join(', ')}` : ''}`;
}

// A gate runs its command in a shell before every firing, outside permission
// modes and command checks, so a new or changed command, or an existing one
// moved to another folder, is confirmed before it is saved (the server
// refuses one without gateConfirmed: true).
export function gateNeedsConfirm(previousGate, nextGate, previousCwd = null, nextCwd = null) {
  if (!nextGate?.command) return false;
  if (nextGate.command !== (previousGate?.command ?? null)) return true;
  return Boolean(previousGate) && (nextCwd ?? '').trim() !== (previousCwd ?? '').trim();
}

export function gateConfirmText(command, cwd) {
  return [
    'This pilot will run this command in a shell before every firing:',
    '',
    command,
    '',
    `It runs in ${cwd || 'the project folder'}, unattended and on a schedule, outside permission modes and command checks. Save it?`,
  ].join('\n');
}
