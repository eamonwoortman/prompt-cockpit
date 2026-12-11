import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatResetCountdown, oldestReadingMs, weekShares } from '../public/plan-usage-panel.js';

test('weekShares covers Monday to Sunday around today', () => {
  // Thursday 2026-12-03, local time. 2026-11-29 is the previous week's Sunday.
  const days = weekShares({ '2026-11-30': 3, '2026-12-01': 6, '2026-12-03': 1, '2026-11-29': 50 }, new Date(2026, 11, 3, 12));
  assert.deepEqual(days.map((d) => d.count), [3, 6, 0, 1, 0, 0, 0]);
  assert.deepEqual(days.map((d) => d.share), [0.3, 0.6, 0, 0.1, 0, 0, 0]);
  assert.equal(days[1].height, 1);
  assert.equal(days[0].height, 0.5);
  assert.deepEqual(days.map((d) => d.today), [false, false, false, true, false, false, false]);
  assert.deepEqual(days.map((d) => d.future), [false, false, false, false, true, true, true]);
});

test('weekShares keeps Sunday as the last day of its week', () => {
  const days = weekShares({ '2026-11-30': 1, '2026-12-06': 2 }, new Date(2026, 11, 6, 12));
  assert.deepEqual(days.map((d) => d.count), [1, 0, 0, 0, 0, 0, 2]);
  assert.equal(days[6].today, true);
  assert.ok(days.every((d) => !d.future));
});

test('weekShares reports zeros for a week without requests', () => {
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
