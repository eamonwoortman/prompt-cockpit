import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatResetCountdown, oldestReadingMs, paceMark, weekShares } from '../public/plan-usage-panel.js';

test('paceMark places the mark at the elapsed share of each window', () => {
  const now = Date.parse('2026-12-14T12:00:00Z');
  const hour = 3_600_000;
  assert.deepEqual(paceMark('five_hour', now + 17 * 60_000, now), { fraction: 283 / 300, label: 'Now: 4 hr 43 min of 5 hr' });
  assert.deepEqual(paceMark('seven_day', now + 144 * hour, now), { fraction: 1 / 7, label: 'Now: day 2 of 7' });
});

test('paceMark is absent for a reset outside its window', () => {
  assert.equal(paceMark('five_hour', 1000, 1000), null);
  assert.equal(paceMark('five_hour', 6 * 3_600_000, 0), null);
  assert.equal(paceMark('seven_day', NaN, 0), null);
});

test('weekShares covers the last 7 days, today last', () => {
  // Thursday 2026-12-03, local time. The window starts on Friday 2026-11-27.
  const days = weekShares({ '2026-11-27': 3, '2026-12-01': 6, '2026-12-03': 1, '2026-11-26': 50 }, new Date(2026, 11, 3, 12));
  assert.deepEqual(days.map((d) => d.date.getDate()), [27, 28, 29, 30, 1, 2, 3]);
  assert.deepEqual(days.map((d) => d.count), [3, 0, 0, 0, 6, 0, 1]);
  assert.deepEqual(days.map((d) => d.share), [0.3, 0, 0, 0, 0.6, 0, 0.1]);
  assert.equal(days[4].height, 1);
  assert.equal(days[0].height, 0.5);
  assert.deepEqual(days.map((d) => d.today), [false, false, false, false, false, false, true]);
});

test('weekShares reports zeros for 7 days without requests', () => {
  assert.ok(weekShares({}).every((d) => d.count === 0 && d.share === 0 && d.height === 0));
});

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

test('formatResetCountdown rounds days up from one day onward', () => {
  assert.equal(formatResetCountdown(DAY), 'in 1 day');
  assert.equal(formatResetCountdown(DAY + MINUTE), 'in 2 days');
  assert.equal(formatResetCountdown(2 * DAY), 'in 2 days');
  assert.equal(formatResetCountdown(6 * DAY + HOUR), 'in 7 days');
});

test('formatResetCountdown rounds hours up under a day', () => {
  assert.equal(formatResetCountdown(DAY - MINUTE), 'in <24 h');
  assert.equal(formatResetCountdown(11 * HOUR + MINUTE), 'in <12 h');
  assert.equal(formatResetCountdown(HOUR + MINUTE), 'in <2 h');
  assert.equal(formatResetCountdown(HOUR), 'in <1 h');
});

test('formatResetCountdown steps by 5 minutes under an hour', () => {
  assert.equal(formatResetCountdown(HOUR - MINUTE), 'in <1 h');
  assert.equal(formatResetCountdown(16 * MINUTE), 'in <20 min');
  assert.equal(formatResetCountdown(30_000), 'in <5 min');
});

test('formatResetCountdown reports a reset time that has passed as due', () => {
  assert.equal(formatResetCountdown(0), 'due now');
  assert.equal(formatResetCountdown(-HOUR), 'due now');
});

test('oldestReadingMs never reports a reading newer than the stalest one', () => {
  assert.equal(oldestReadingMs([{ fetchedAtMs: 3000 }, { fetchedAtMs: 1000 }, undefined, {}]), 1000);
  assert.equal(oldestReadingMs([undefined, {}]), null);
});
