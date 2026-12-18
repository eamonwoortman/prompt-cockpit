// Pure presentation helpers for the auto-pilot panel - no DOM, so they are
// unit-tested directly, the same way turn-chart.js's niceScaleMax is
// (tests/turn-chart.test.mjs). Genuine DOM/interaction behavior in the panels
// is hand-verified instead; see tests/README.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  describeSchedule, describeNextRun, formatRelativeTime, formatDuration,
  describeSpend, describeOutcome, formatMinuteOfDay,
  stateBadge, formatElapsed, squareKind, squareTitle, logEventBadge, groupLogsByDay,
  gateNeedsConfirm, gateConfirmText,
} from '../public/autopilot-format.js';
import { LOG_EVENTS } from '../src/autopilot-log.js';
// The same functions the browser gets at /autopilot-schedule.js, reached here
// by a normal relative path. describeNextRun takes them as a parameter so
// autopilot-format.js itself stays import-free and therefore Node-importable.
import { nextRunAt, backoffMs } from '../src/autopilot-schedule.js';

const SCHEDULE = { nextRunAt, backoffMs };
const MIN = 60_000;
function at(y, m, d, hh, mm) {
  return new Date(y, m - 1, d, hh, mm, 0, 0).getTime();
}

function pilot(over = {}) {
  return {
    name: 'Nightly',
    enabled: true,
    schedule: { everyMinutes: 30, window: null },
    lastRunAt: null,
    lastOutcome: null,
    consecutiveFailures: 0,
    ...over,
  };
}

test('formatMinuteOfDay zero-pads to HH:MM', () => {
  assert.equal(formatMinuteOfDay(0), '00:00');
  assert.equal(formatMinuteOfDay(9 * 60), '09:00');
  assert.equal(formatMinuteOfDay(17 * 60 + 5), '17:05');
  assert.equal(formatMinuteOfDay(23 * 60 + 59), '23:59');
});

test('describeSchedule renders the interval alone when there is no window', () => {
  assert.equal(describeSchedule(pilot()), 'every 30 min');
  assert.equal(describeSchedule(pilot({ schedule: { everyMinutes: 1, window: null } })), 'every 1 min');
  assert.equal(describeSchedule(pilot({ schedule: { everyMinutes: 60, window: null } })), 'every 1 h');
  assert.equal(describeSchedule(pilot({ schedule: { everyMinutes: 90, window: null } })), 'every 1 h 30 min');
  assert.equal(describeSchedule(pilot({ schedule: { everyMinutes: 1440, window: null } })), 'every 24 h');
});

test('describeSchedule collapses a full weekday set and names a partial one', () => {
  const all = { fromMinute: 9 * 60, toMinute: 17 * 60, weekdays: [0, 1, 2, 3, 4, 5, 6] };
  assert.equal(describeSchedule(pilot({ schedule: { everyMinutes: 30, window: all } })), 'every 30 min, daily 09:00–17:00');

  const weekdays = { fromMinute: 9 * 60, toMinute: 17 * 60, weekdays: [1, 2, 3, 4, 5] };
  assert.equal(describeSchedule(pilot({ schedule: { everyMinutes: 30, window: weekdays } })), 'every 30 min, Mon–Fri 09:00–17:00');

  const scattered = { fromMinute: 0, toMinute: 6 * 60, weekdays: [1, 3, 5] };
  assert.equal(describeSchedule(pilot({ schedule: { everyMinutes: 30, window: scattered } })), 'every 30 min, Mon, Wed, Fri 00:00–06:00');
});

test('describeSchedule flags a midnight-crossing window, since it reads wrong otherwise', () => {
  const overnight = { fromMinute: 22 * 60, toMinute: 6 * 60, weekdays: [1, 2, 3, 4, 5] };
  assert.equal(
    describeSchedule(pilot({ schedule: { everyMinutes: 30, window: overnight } })),
    'every 30 min, Mon–Fri 22:00–06:00 (overnight)',
  );
});

test('describeNextRun covers disabled, overdue, upcoming and unreachable', () => {
  const now = at(2026, 9, 1, 12, 0);

  assert.equal(describeNextRun(pilot({ enabled: false }), now, SCHEDULE), 'disabled');
  assert.equal(describeNextRun(pilot({ lastRunAt: null }), now, SCHEDULE), 'due now');
  assert.equal(describeNextRun(pilot({ lastRunAt: now - 45 * MIN }), now, SCHEDULE), 'due now');
  assert.equal(describeNextRun(pilot({ lastRunAt: now - 18 * MIN }), now, SCHEDULE), 'next run in 12 min');
  // An empty weekday set is REJECTED by autopilot-store.js, so this state is
  // only reachable by hand-editing autopilots.json. The label still has to be
  // honest rather than claiming a run is imminent.
  assert.equal(
    describeNextRun(pilot({ schedule: { everyMinutes: 30, window: { fromMinute: 0, toMinute: 0, weekdays: [] } } }), now, SCHEDULE),
    'no upcoming run (the active window is unreachable)',
  );
});

// The plan's own version of this test asserted `lastRunAt + backoff`, i.e. that
// the back-off REPLACES the interval. It does not: dueAt ADDS the two
// (src/autopilot-schedule.js:36-41), and that file's comment rejects the
// max(interval, backoff) reading by name, because under it a first failure
// would produce no delay at all. Asserting what the shared module actually
// does, since this label's whole purpose is to agree with it.
test('describeNextRun adds the failure back-off on top of the interval, and says so', () => {
  const now = at(2026, 9, 1, 12, 0);
  // 3 failures on a 30-minute interval: 30 min interval + 120 min back-off.
  const backedOff = pilot({ lastRunAt: now - 60 * MIN, consecutiveFailures: 3 });
  assert.equal(describeNextRun(backedOff, now, SCHEDULE), 'next run in 1 h 30 min (backing off after 3 failures)');
  // A single failure already doubles the wait, so it is mentioned too - the
  // plan suppressed this case on the mistaken belief that n=1 changes nothing.
  const firstFailure = pilot({ lastRunAt: now - 30 * MIN, consecutiveFailures: 1 });
  assert.equal(describeNextRun(firstFailure, now, SCHEDULE), 'next run in 30 min (backing off after 1 failure)');
});

test('formatRelativeTime reads naturally across the ranges that matter', () => {
  const now = at(2026, 9, 1, 12, 0);
  assert.equal(formatRelativeTime(now, now), 'just now');
  assert.equal(formatRelativeTime(now - 30_000, now), 'just now');
  assert.equal(formatRelativeTime(now - 3 * MIN, now), '3 min ago');
  assert.equal(formatRelativeTime(now - 90 * MIN, now), '1 h ago');
  assert.equal(formatRelativeTime(now - 26 * 60 * MIN, now), 'yesterday');
  assert.equal(formatRelativeTime(now - 5 * 24 * 60 * MIN, now), '5 days ago');
  assert.equal(formatRelativeTime(null, now), 'never');
});

test('formatDuration is compact and never renders bare milliseconds', () => {
  assert.equal(formatDuration(0), '0s');
  assert.equal(formatDuration(900), '0s');
  assert.equal(formatDuration(45_000), '45s');
  assert.equal(formatDuration(90_000), '1m 30s');
  assert.equal(formatDuration(3_600_000), '1h 0m');
  assert.equal(formatDuration(5_430_000), '1h 30m');
  assert.equal(formatDuration(null), '—');
});

test('describeSpend shows the cap, the no-cap case, and the unpriced caveat', () => {
  assert.equal(describeSpend({ costUsd: 1.239, unpricedRuns: 0 }, 10), '$1.24 / $10.00 today');
  assert.equal(describeSpend({ costUsd: 0, unpricedRuns: 0 }, 10), '$0.00 / $10.00 today');
  assert.equal(describeSpend({ costUsd: 1.24, unpricedRuns: 0 }, null), '$1.24 today (no cap)');
  // costForUsage returns null for an unpriced model, so the cap can be
  // exceeded - say so rather than implying the number is complete.
  assert.equal(
    describeSpend({ costUsd: 1.24, unpricedRuns: 2 }, 10),
    '$1.24 / $10.00 today · 2 runs on unpriced models, so the real total is higher',
  );
  assert.equal(
    describeSpend({ costUsd: 1.24, unpricedRuns: 1 }, 10),
    '$1.24 / $10.00 today · 1 run on an unpriced model, so the real total is higher',
  );
});

test('describeOutcome names the last outcome and surfaces a failure streak', () => {
  const now = at(2026, 9, 1, 12, 0);
  assert.equal(describeOutcome(pilot(), now), 'never run');
  assert.equal(describeOutcome(pilot({ lastRunAt: now - 5 * MIN, lastOutcome: 'finished' }), now), 'finished 5 min ago');
  assert.equal(
    describeOutcome(pilot({ lastRunAt: now - 2 * 60 * MIN, lastOutcome: 'errored', consecutiveFailures: 3 }), now),
    'errored 2 h ago (3 failures in a row)',
  );
  assert.equal(
    describeOutcome(pilot({ lastRunAt: now - MIN, lastOutcome: 'closed-externally' }), now),
    'closed by hand 1 min ago',
  );
  assert.equal(
    describeOutcome(pilot({ lastRunAt: now - MIN, lastOutcome: 'timed-out', consecutiveFailures: 1 }), now),
    'timed out 1 min ago (1 failure in a row)',
  );
});

test('formatElapsed', () => {
  assert.equal(formatElapsed(30_000), '<1m');
  assert.equal(formatElapsed(4 * MIN), '4m');
  assert.equal(formatElapsed(72 * MIN), '1h 12m');
});

test('stateBadge: running, blocked, disabled, next, backoff, unreachable', () => {
  const now = at(2026, 12, 11, 10, 0);
  const p = pilot({ lastRunAt: now - 10 * MIN });
  const running = stateBadge(p, { startedAt: now - 4 * MIN, blocked: false }, now, SCHEDULE);
  assert.equal(running.kind, 'running');
  assert.equal(running.text, '● Running · 4m');
  assert.equal(stateBadge(p, { startedAt: now, blocked: true }, now, SCHEDULE).text, 'Needs input');
  const off = stateBadge(pilot({ enabled: false }), null, now, SCHEDULE);
  assert.deepEqual([off.kind, off.text], ['off', 'Next: off']);
  const auto = stateBadge(pilot({ enabled: false, consecutiveFailures: 3 }), null, now, SCHEDULE);
  assert.match(auto.title, /automatically/);
  const next = stateBadge(p, null, now, SCHEDULE);
  assert.equal(next.kind, 'next');
  assert.equal(next.text, 'Next: in 20 min');
  assert.equal(next.title, describeNextRun(p, now, SCHEDULE));
  const due = stateBadge(pilot({ lastRunAt: now - 60 * MIN }), null, now, SCHEDULE);
  assert.equal(due.text, 'Next: due now');
  const backed = stateBadge(pilot({ lastRunAt: now - MIN, consecutiveFailures: 1 }), null, now, SCHEDULE);
  assert.match(backed.text, / · backing off$/);
  const stuck = pilot({ schedule: { everyMinutes: 30, window: { fromMinute: 540, toMinute: 600, weekdays: [] } } });
  assert.equal(stateBadge(stuck, null, now, SCHEDULE).text, 'Next: none');
});

test('squareKind', () => {
  const kind = (event) => squareKind({ event });
  assert.equal(kind('finished'), 'ok');
  assert.equal(kind('errored'), 'error');
  assert.equal(kind('timed-out'), 'error');
  assert.equal(kind('skipped'), 'muted');
  assert.equal(kind('closed-externally'), 'muted');
  assert.equal(kind('blocked'), 'warn');
  assert.equal(squareKind({ live: true }), 'running');
  assert.equal(squareKind({ live: true, blocked: true }), 'warn');
});

test('squareTitle: time, outcome, duration, money rules, reason', () => {
  const start = at(2026, 12, 8, 14, 0);
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const dow = days[new Date(start).getDay()];
  const base = { event: 'finished', ts: start + 192_000, startedAt: start, durationMs: 192_000, costUsd: 0.04 };
  assert.equal(squareTitle(base), `${dow} 14:00 · finished · 3m 12s · $0.04`);
  assert.match(squareTitle({ ...base, costUsd: 0.001 }), /< \$0\.01$/);
  assert.match(squareTitle({ ...base, costUnpriced: true }), /at least \$0\.04$/);
  assert.match(squareTitle({ ...base, costUsd: undefined, costUnpriced: true }), /cost not available$/);
  assert.ok(!squareTitle({ ...base, costUsd: undefined }).includes('$'));
  assert.equal(squareTitle({ event: 'skipped', ts: start, startedAt: start, costUsd: 0 }), `${dow} 14:00 · skipped`);
  assert.ok(!squareTitle({ event: 'errored', ts: start, reason: 'boom' }).includes('$0.00'));
  assert.match(squareTitle({ event: 'errored', ts: start, reason: 'boom' }), /errored · boom$/);
  assert.match(squareTitle({ event: 'timed-out', ts: start }), /timed out/);
});

test('logEventBadge covers every LOG_EVENTS value and unknown', () => {
  for (const e of LOG_EVENTS) {
    const b = logEventBadge(e);
    assert.ok(b.text && b.kind, e);
  }
  assert.deepEqual(logEventBadge('answered'), { text: 'auto-answered', kind: 'accent' });
  assert.deepEqual(logEventBadge('timed-out'), { text: 'timed out', kind: 'error' });
  assert.deepEqual(logEventBadge('weird'), { text: 'weird', kind: 'muted' });
});

test('groupLogsByDay: Today/Yesterday, ordering, date label', () => {
  const now = at(2026, 12, 11, 12, 0);
  const entries = [
    { ts: at(2026, 12, 10, 9, 0), event: 'fired' },
    { ts: at(2026, 12, 11, 8, 0), event: 'fired' },
    { ts: at(2026, 12, 11, 11, 0), event: 'finished' },
    { ts: at(2026, 12, 1, 9, 0), event: 'fired' },
  ];
  const groups = groupLogsByDay(entries, now);
  assert.deepEqual(groups.map((g) => g.key), ['2026-12-11', '2026-12-10', '2026-12-01']);
  assert.deepEqual(groups.slice(0, 2).map((g) => g.label), ['Today', 'Yesterday']);
  assert.ok(groups[2].label.length > 0);
  assert.deepEqual(groups[0].entries.map((e) => e.event), ['finished', 'fired']);
  assert.deepEqual(groupLogsByDay([], now), []);
});

test('modeCards: six cards, unattended equals AUTO_ALLOW_MODES', async () => {
  const { PERMISSION_MODES, AUTO_ALLOW_MODES } = await import('../src/permissions.js');
  const { modeCards, PERMISSION_MODE_INFO } = await import('../public/autopilot-format.js');
  const cards = modeCards(PERMISSION_MODES, AUTO_ALLOW_MODES);
  assert.equal(cards.length, 6);
  assert.deepEqual(new Set(cards.filter((c) => c.unattended).map((c) => c.mode)), AUTO_ALLOW_MODES);
  for (const c of cards) assert.equal(c.text, PERMISSION_MODE_INFO[c.mode].text);
});

test('upcomingRuns/describeUpcoming: no window', async () => {
  const { upcomingRuns, describeUpcoming } = await import('../public/autopilot-format.js');
  const now = at(2026, 12, 11, 12, 0);
  const p = pilot({ schedule: { everyMinutes: 60, window: null } });
  const times = upcomingRuns(p, now, 4, SCHEDULE);
  assert.deepEqual(times, [now, now + 60 * MIN, now + 120 * MIN, now + 180 * MIN]);
  assert.equal(describeUpcoming(times, now), 'Next: now, then 13:00, 14:00, 15:00');
});

test('upcomingRuns/describeUpcoming: window across midnight', async () => {
  const { upcomingRuns, describeUpcoming } = await import('../public/autopilot-format.js');
  const now = at(2026, 12, 11, 12, 0); // Friday
  const p = pilot({ schedule: { everyMinutes: 60, window: { fromMinute: 22 * 60, toMinute: 2 * 60, weekdays: [5] } } });
  const times = upcomingRuns(p, now, 3, SCHEDULE);
  assert.equal(describeUpcoming(times, now), 'Next: today 22:00, then 23:00, tomorrow 00:00');
});

test('upcomingRuns/describeUpcoming: weekday skip to Monday, last run delays', async () => {
  const { upcomingRuns, describeUpcoming } = await import('../public/autopilot-format.js');
  const now = at(2026, 12, 11, 12, 0); // Friday
  const p = pilot({ schedule: { everyMinutes: 60, window: { fromMinute: 9 * 60, toMinute: 10 * 60 + 30, weekdays: [1] } } });
  const times = upcomingRuns(p, now, 2, SCHEDULE);
  assert.equal(describeUpcoming(times, now), 'Next: Mon 09:00, then 10:00');
  const late = upcomingRuns(pilot({ lastRunAt: now, schedule: { everyMinutes: 30, window: null } }), now, 1, SCHEDULE);
  assert.equal(describeUpcoming(late, now), 'Next: today 12:30');
});

test('upcomingRuns/describeUpcoming: unreachable and non-advancing', async () => {
  const { upcomingRuns, describeUpcoming } = await import('../public/autopilot-format.js');
  const now = at(2026, 12, 11, 12, 0);
  const p = pilot({ schedule: { everyMinutes: 60, window: { fromMinute: 540, toMinute: 600, weekdays: [] } } });
  const times = upcomingRuns(p, now, 4, SCHEDULE);
  assert.deepEqual(times, []);
  assert.equal(describeUpcoming(times, now), 'No run in the next 8 days: the window never opens.');
  assert.deepEqual(upcomingRuns(p, now, 4, { nextRunAt: () => now }), [now]);
});

test('a gate is confirmed when it is new or its command changed, not when only the timeout did or it was removed', () => {
  const gate = { command: 'git diff --quiet', timeoutMs: 5000 };
  assert.equal(gateNeedsConfirm(null, gate), true);
  assert.equal(gateNeedsConfirm(gate, { ...gate, timeoutMs: 9000 }), false);
  assert.equal(gateNeedsConfirm(gate, { ...gate, command: 'make check' }), true);
  assert.equal(gateNeedsConfirm(gate, null), false);
  assert.equal(gateNeedsConfirm(null, null), false);
  assert.equal(gateNeedsConfirm(gate, gate, '/repo', '/other'), true, 'an existing gate moved to another folder');
  assert.equal(gateNeedsConfirm(gate, gate, '/repo', ' /repo '), false);
  assert.equal(gateNeedsConfirm(null, null, '/repo', '/other'), false);
  const text = gateConfirmText('make check', '/repo');
  assert.match(text, /\n\nmake check\n\n/);
  assert.match(text, /It runs in \/repo, unattended and on a schedule, outside permission modes and command checks/);
  assert.match(gateConfirmText('x', ''), /It runs in the project folder/);
});
