// Append-only run history. Backs the Logs tab AND the daily spend cap, which
// is why rotation is not just "truncate at 2 MB": rotating resets the day's
// computed total, so the routine carries the day's running cost into the fresh
// file or the cap silently resets mid-day.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, appendFile, rm, stat, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createAutopilotLog, defaultAutopilotLogPath, ROTATE_BYTES } from '../src/autopilot-log.js';

async function makeLog(over = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'cockpit-autopilot-log-'));
  const filePath = path.join(dir, 'autopilot-log.jsonl');
  return { dir, filePath, log: createAutopilotLog({ filePath, ...over }) };
}

// A fixed local wall-clock instant, so the local-midnight boundary is
// unambiguous whatever TZ the test runs in.
function localTime(y, m, d, hh, mm) {
  return new Date(y, m - 1, d, hh, mm, 0, 0).getTime();
}

test('defaultAutopilotLogPath sits beside the operator token', () => {
  assert.equal(defaultAutopilotLogPath('/home/x'), path.join('/home/x', '.prompt-cockpit', 'autopilot-log.jsonl'));
});

test('append stamps ts, writes one JSON object per line, and tail reads newest-last', async () => {
  const { dir, filePath, log } = await makeLog({ now: () => 1_700_000_000_000 });
  try {
    await log.append({ event: 'fired', pilotId: 'p1', pilotName: 'Nightly', sessionId: 's1' });
    await log.append({ event: 'finished', pilotId: 'p1', pilotName: 'Nightly', sessionId: 's1', costUsd: 0.42, durationMs: 90_000 });

    const raw = await readFile(filePath, 'utf-8');
    assert.equal(raw.trimEnd().split('\n').length, 2);
    const entries = await log.tail({});
    assert.equal(entries.length, 2);
    assert.equal(entries[0].event, 'fired');
    assert.equal(entries[0].ts, 1_700_000_000_000);
    assert.equal(entries[1].costUsd, 0.42);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('append rejects an unknown event rather than writing an unreadable log', async () => {
  const { dir, log } = await makeLog();
  try {
    await assert.rejects(() => log.append({ event: 'exploded', pilotId: 'p1' }), /unknown auto-pilot log event/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('tail filters by pilotId and honours limit, keeping the newest entries', async () => {
  const { dir, log } = await makeLog();
  try {
    for (let i = 0; i < 5; i++) await log.append({ event: 'fired', pilotId: 'p1', pilotName: 'A', reason: `a${i}` });
    for (let i = 0; i < 5; i++) await log.append({ event: 'fired', pilotId: 'p2', pilotName: 'B', reason: `b${i}` });

    const p1 = await log.tail({ pilotId: 'p1' });
    assert.equal(p1.length, 5);
    assert.ok(p1.every((e) => e.pilotId === 'p1'));

    const last2 = await log.tail({ pilotId: 'p1', limit: 2 });
    assert.deepEqual(last2.map((e) => e.reason), ['a3', 'a4']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a torn final line from a crash is skipped, not fatal', async () => {
  const { dir, filePath, log } = await makeLog();
  try {
    await log.append({ event: 'fired', pilotId: 'p1', pilotName: 'A' });
    await appendFile(filePath, '{"event":"finished","pil', 'utf-8');
    const entries = await log.tail({});
    assert.equal(entries.length, 1);
    assert.equal(entries[0].event, 'fired');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('dailyCostUsd sums every cost-bearing event since local midnight, not just finished', async () => {
  const noon = localTime(2026, 9, 1, 12, 0);
  const { dir, log } = await makeLog({ now: () => noon });
  try {
    // Yesterday - must not count.
    await log.append({ event: 'finished', pilotId: 'p1', pilotName: 'A', costUsd: 99, ts: localTime(2026, 8, 31, 23, 59) });
    // Today. A timed-out run spent real money before it was killed.
    await log.append({ event: 'finished', pilotId: 'p1', pilotName: 'A', costUsd: 1.25, ts: localTime(2026, 9, 1, 1, 0) });
    await log.append({ event: 'timed-out', pilotId: 'p1', pilotName: 'A', costUsd: 0.75, ts: localTime(2026, 9, 1, 2, 0) });
    await log.append({ event: 'errored', pilotId: 'p2', pilotName: 'B', costUsd: 0.5, ts: localTime(2026, 9, 1, 3, 0) });
    // No cost at all - contributes nothing but must not throw.
    await log.append({ event: 'skipped', pilotId: 'p2', pilotName: 'B', reason: 'outside window', ts: localTime(2026, 9, 1, 4, 0) });
    // Unpriced model: costForUsage returned null, so the cap can be exceeded.
    await log.append({ event: 'finished', pilotId: 'p3', pilotName: 'C', costUnpriced: true, ts: localTime(2026, 9, 1, 5, 0) });

    assert.deepEqual(await log.dailyCostUsd(noon), { costUsd: 2.5, unpricedRuns: 1 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('rotate carries the current day total forward instead of truncating it away', async () => {
  const noon = localTime(2026, 9, 1, 12, 0);
  const { dir, filePath, log } = await makeLog({ now: () => noon, rotateBytes: 200 });
  try {
    await log.append({ event: 'finished', pilotId: 'p1', pilotName: 'A', costUsd: 3, ts: localTime(2026, 9, 1, 8, 0) });
    await log.append({ event: 'finished', pilotId: 'p1', pilotName: 'A', costUsd: 4, costUnpriced: true, ts: localTime(2026, 9, 1, 9, 0) });
    assert.deepEqual(await log.dailyCostUsd(noon), { costUsd: 7, unpricedRuns: 1 });

    assert.equal(await log.rotate(), true);

    // Old entries are gone from the live file...
    const entries = await log.tail({});
    assert.equal(entries.length, 1);
    assert.equal(entries[0].event, 'carry-forward');
    // ...but the day's total survives, which is the whole point.
    assert.deepEqual(await log.dailyCostUsd(noon), { costUsd: 7, unpricedRuns: 1 });
    // And the previous generation is still on disk to read.
    const rotated = await readFile(`${filePath}.1`, 'utf-8');
    assert.match(rotated, /"costUsd":3/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('append rotates automatically once the file passes rotateBytes', async () => {
  const noon = localTime(2026, 9, 1, 12, 0);
  const { dir, filePath, log } = await makeLog({ now: () => noon, rotateBytes: 300 });
  try {
    for (let i = 0; i < 20; i++) {
      await log.append({ event: 'finished', pilotId: 'p1', pilotName: 'Nightly triage', costUsd: 0.1, ts: noon });
    }
    const size = (await stat(filePath)).size;
    assert.ok(size <= 300 + 512, `expected the live file to have rotated, got ${size} bytes`);
    // Every dollar still accounted for despite rotating mid-day.
    const { costUsd } = await log.dailyCostUsd(noon);
    assert.ok(Math.abs(costUsd - 2) < 1e-9, `expected 2.0, got ${costUsd}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the default rotate threshold is 2 MB', () => {
  assert.equal(ROTATE_BYTES, 2 * 1024 * 1024);
});

test('a carry-forward write that fails puts the live file back, so the day\'s spend survives', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'cockpit-autopilot-log-'));
  const filePath = path.join(dir, 'autopilot-log.jsonl');
  const at = localTime(2026, 9, 1, 12, 0);
  let failWrite = false;
  const testLog = createAutopilotLog({
    filePath,
    now: () => at,
    rotateBytes: 100,
    logger: () => {},
    writeFileImpl: async (file, text, enc) => {
      if (failWrite) throw new Error('disk full');
      return writeFile(file, text, enc);
    },
  });
  try {
    await testLog.append({ event: 'finished', pilotId: 'p1', pilotName: 'A', costUsd: 0.5 });
    await testLog.append({ event: 'finished', pilotId: 'p1', pilotName: 'A', costUsd: 0.25 });
    failWrite = true;
    await testLog.append({ event: 'finished', pilotId: 'p1', pilotName: 'A', costUsd: 0.1 });
    assert.equal((await stat(filePath)).size > 100, true, 'the append went to the restored live file');
    assert.equal((await testLog.dailyCostUsd(at)).costUsd, 0.85);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('rotation failure is logged but does not fail append', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'cockpit-autopilot-log-'));
  const filePath = path.join(dir, 'autopilot-log.jsonl');
  const logCalls = [];
  const testLog = createAutopilotLog({
    filePath,
    now: () => 1_700_000_000_000,
    rotateBytes: 50,
    logger: (msg) => logCalls.push(msg),
    renameImpl: async () => {
      throw new Error('rename failed');
    },
  });

  try {
    // First entry is small, doesn't trigger rotation
    await testLog.append({ event: 'fired', pilotId: 'p1', pilotName: 'A' });

    // Now fill the file to trigger rotation, which will fail
    for (let i = 0; i < 5; i++) {
      await testLog.append({ event: 'finished', pilotId: 'p1', pilotName: 'A', costUsd: 0.1 });
    }

    // Verify entries were written despite rotation failure
    const entries = await testLog.tail({});
    assert.ok(entries.length > 0, 'entries were appended despite rotation failure');

    // Verify the rotation failure was logged
    assert.ok(logCalls.length > 0, 'rotation failure was logged');
    assert.ok(logCalls.some((msg) => msg.includes('Failed to rotate')), 'error message mentions rotation failure');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('on Windows platform, rotation retries rename when first attempt fails', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'cockpit-autopilot-log-'));
  const filePath = path.join(dir, 'autopilot-log.jsonl');
  let renameCalls = 0;
  const logCalls = [];
  const testLog = createAutopilotLog({
    filePath,
    now: () => 1_700_000_000_000,
    rotateBytes: 50,
    logger: (msg) => logCalls.push(msg),
    platform: 'win32',
    renameImpl: async (src, dst) => {
      renameCalls++;
      // First call fails (simulating Windows conflict), second succeeds
      if (renameCalls === 1) {
        const err = new Error('EEXIST: file already exists');
        err.code = 'EEXIST';
        throw err;
      }
      // Second call succeeds
      return rename(src, dst);
    },
  });

  try {
    // First entry is small, doesn't trigger rotation
    await testLog.append({ event: 'fired', pilotId: 'p1', pilotName: 'A' });

    // Now fill the file to trigger rotation
    for (let i = 0; i < 5; i++) {
      await testLog.append({ event: 'finished', pilotId: 'p1', pilotName: 'A', costUsd: 0.1 });
    }

    // Verify the retry path was taken: rename should have been called twice
    // (once failed, once succeeded after unlink)
    assert.ok(renameCalls >= 2, `expected rename to be retried, got ${renameCalls} calls`);

    // Verify rotation eventually succeeded: entries should be present
    const entries = await testLog.tail({});
    assert.ok(entries.length > 0, 'entries were appended after rotation retry');

    // Verify no error was logged (the retry should have succeeded)
    const failureLogged = logCalls.some((msg) => msg.includes('Failed to rotate'));
    assert.ok(!failureLogged, 'rotation succeeded after retry, no error logged');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('on non-Windows platform, rotation rethrows rename failure immediately', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'cockpit-autopilot-log-'));
  const filePath = path.join(dir, 'autopilot-log.jsonl');
  let renameCalls = 0;
  const logCalls = [];
  const testLog = createAutopilotLog({
    filePath,
    now: () => 1_700_000_000_000,
    rotateBytes: 50,
    logger: (msg) => logCalls.push(msg),
    platform: 'linux',
    renameImpl: async (src, dst) => {
      renameCalls++;
      // Always fail on every call (simulating consistent rename failure on Linux)
      const err = new Error('EEXIST: file already exists');
      err.code = 'EEXIST';
      throw err;
    },
  });

  try {
    // First entry is small, doesn't trigger rotation
    await testLog.append({ event: 'fired', pilotId: 'p1', pilotName: 'A' });

    // Second append is large enough to trigger rotation, which will fail
    // (this is the first rotation attempt, should rethrow on Linux)
    await testLog.append({ event: 'finished', pilotId: 'p1', pilotName: 'A', costUsd: 0.1, durationMs: 123_456 });

    // Verify rename was called exactly once (no retry on Linux, just rethrow)
    assert.equal(renameCalls, 1, `expected rename called once on Linux, got ${renameCalls} calls`);

    // Verify rotation failure was logged (non-Windows rethrows immediately)
    const entries = await testLog.tail({});
    assert.ok(entries.length >= 2, 'both entries were appended despite rotation failure');
    const failureLogged = logCalls.some((msg) => msg.includes('Failed to rotate'));
    assert.ok(failureLogged, 'rotation failure was logged on non-Windows platform');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---- runHistory ----

const HOUR = 3_600_000;
const NOW = localTime(2026, 12, 10, 12, 0);

async function seed(filePath, entries) {
  await writeFile(filePath, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf-8');
}

test('runHistory keeps the last 12 runs per pilot, oldest first', async () => {
  const { dir, filePath, log } = await makeLog();
  try {
    const entries = [];
    for (let i = 0; i < 15; i++) {
      entries.push({ ts: NOW - (20 - i) * HOUR, event: 'finished', pilotId: 'p1', sessionId: `s${i}`, costUsd: 0.1, durationMs: 60_000 });
    }
    entries.push({ ts: NOW - HOUR, event: 'finished', pilotId: 'p2', sessionId: 'x', costUsd: 1 });
    await seed(filePath, entries);
    const h = await log.runHistory({ atMs: NOW });
    const runs = h.get('p1').runs;
    assert.equal(runs.length, 12);
    assert.equal(runs[0].ts, NOW - 17 * HOUR);
    assert.equal(runs[11].ts, NOW - 6 * HOUR);
    assert.equal(runs[0].startedAt, runs[0].ts - 60_000);
    assert.equal(h.get('p2').runs.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('runHistory excludes fired, answered and carry-forward and entries without a pilot', async () => {
  const { dir, filePath, log } = await makeLog();
  try {
    await seed(filePath, [
      { ts: NOW - 5 * HOUR, event: 'carry-forward', pilotId: null, costUsd: 3 },
      { ts: NOW - 4 * HOUR, event: 'fired', pilotId: 'p1', sessionId: 's1' },
      { ts: NOW - 3 * HOUR, event: 'answered', pilotId: 'p1', sessionId: 's1' },
      { ts: NOW - 2 * HOUR, event: 'finished', pilotId: 'p1', sessionId: 's1', costUsd: 0.5 },
    ]);
    const h = await log.runHistory({ atMs: NOW });
    assert.deepEqual([...h.keys()], ['p1']);
    assert.deepEqual(h.get('p1').runs.map((r) => r.event), ['finished']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('runHistory drops a blocked entry whose run later ended, or whose session is live, but keeps an orphan', async () => {
  const { dir, filePath, log } = await makeLog();
  try {
    await seed(filePath, [
      { ts: NOW - 6 * HOUR, event: 'blocked', pilotId: 'p1', sessionId: 'ended' },
      { ts: NOW - 5 * HOUR, event: 'finished', pilotId: 'p1', sessionId: 'ended', costUsd: 0.1 },
      { ts: NOW - 4 * HOUR, event: 'blocked', pilotId: 'p1', sessionId: 'live' },
      { ts: NOW - 3 * HOUR, event: 'blocked', pilotId: 'p1', sessionId: 'orphan' },
    ]);
    const h = await log.runHistory({ atMs: NOW, excludeSessionIds: ['live'] });
    assert.deepEqual(h.get('p1').runs.map((r) => r.event), ['finished', 'blocked']);
    assert.equal(h.get('p1').runs[1].ts, NOW - 3 * HOUR);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('runHistory sets open only when provider, cwd and providerSessionId are all strings', async () => {
  const { dir, filePath, log } = await makeLog();
  try {
    await seed(filePath, [
      { ts: NOW - 3 * HOUR, event: 'finished', pilotId: 'p1', sessionId: 'a', costUsd: 0, provider: 'claude', cwd: '/w', providerSessionId: 'abc' },
      { ts: NOW - 2 * HOUR, event: 'finished', pilotId: 'p1', sessionId: 'b', costUsd: 0, provider: 'claude', cwd: '/w' },
      { ts: NOW - HOUR, event: 'finished', pilotId: 'p1', sessionId: 'c', costUsd: 0 },
    ]);
    const runs = (await log.runHistory({ atMs: NOW })).get('p1').runs;
    assert.deepEqual(runs[0].open, { provider: 'claude', cwd: '/w', providerSessionId: 'abc' });
    assert.equal(runs[1].open, null);
    assert.equal(runs[2].open, null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('runHistory lastCost follows the money rules and skips skipped and blocked items', async () => {
  const { dir, filePath, log } = await makeLog();
  try {
    const run = async (entries) => {
      await seed(filePath, entries.map((e) => ({ pilotId: 'p1', ...e })));
      return (await log.runHistory({ atMs: NOW })).get('p1').lastCost;
    };
    assert.deepEqual(await run([{ ts: NOW - HOUR, event: 'finished', sessionId: 's', costUsd: 0.25 }]), { usd: 0.25, complete: true });
    assert.deepEqual(await run([{ ts: NOW - HOUR, event: 'finished', sessionId: 's', costUsd: 0.25, costUnpriced: true }]), { usd: 0.25, complete: false });
    assert.deepEqual(await run([{ ts: NOW - HOUR, event: 'finished', sessionId: 's', costUnpriced: true }]), { usd: null, complete: false });
    assert.deepEqual(await run([{ ts: NOW - HOUR, event: 'errored' }]), { usd: 0, complete: true });
    assert.deepEqual(await run([{ ts: NOW - HOUR, event: 'finished', sessionId: 's' }]), { usd: null, complete: false });
    assert.deepEqual(await run([
      { ts: NOW - 2 * HOUR, event: 'finished', sessionId: 's', costUsd: 2 },
      { ts: NOW - HOUR, event: 'skipped' },
      { ts: NOW - 1000, event: 'blocked', sessionId: 'o' },
    ]), { usd: 2, complete: true });
    assert.equal(await run([{ ts: NOW - HOUR, event: 'skipped' }]), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('runHistory weekCost sums a rolling window and excludes an entry just outside it', async () => {
  const { dir, filePath, log } = await makeLog();
  try {
    const week = 7 * 24 * HOUR;
    await seed(filePath, [
      { ts: NOW - week - 1, event: 'finished', pilotId: 'p1', sessionId: 'old', costUsd: 100 },
      { ts: NOW - week, event: 'finished', pilotId: 'p1', sessionId: 'edge', costUsd: 1 },
      { ts: NOW - HOUR, event: 'finished', pilotId: 'p1', sessionId: 'new', costUsd: 2 },
      { ts: NOW - HOUR, event: 'skipped', pilotId: 'p1' },
    ]);
    assert.deepEqual((await log.runHistory({ atMs: NOW })).get('p1').weekCost, { usd: 3, complete: true });
    await seed(filePath, [
      { ts: NOW - HOUR, event: 'finished', pilotId: 'p1', sessionId: 'u1', costUnpriced: true },
      { ts: NOW - 2 * HOUR, event: 'finished', pilotId: 'p2', sessionId: 'k', costUsd: 1 },
      { ts: NOW - HOUR, event: 'finished', pilotId: 'p2', sessionId: 'u2' },
    ]);
    const h = await log.runHistory({ atMs: NOW });
    assert.deepEqual(h.get('p1').weekCost, { usd: null, complete: false });
    assert.deepEqual(h.get('p2').weekCost, { usd: 1, complete: false });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('runHistory reads the rotated .1 file before the live file and flags a truncated window', async () => {
  const { dir, filePath, log } = await makeLog();
  try {
    await seed(`${filePath}.1`, [
      { ts: NOW - 3 * HOUR, event: 'finished', pilotId: 'p1', sessionId: 'a', costUsd: 1 },
    ]);
    await seed(filePath, [
      { ts: NOW - 2 * HOUR, event: 'carry-forward', pilotId: null, costUsd: 1 },
      { ts: NOW - HOUR, event: 'finished', pilotId: 'p1', sessionId: 'b', costUsd: 2 },
    ]);
    const covered = (await log.runHistory({ atMs: NOW })).get('p1');
    assert.deepEqual(covered.runs.map((r) => r.costUsd), [1, 2]);
    assert.deepEqual(covered.weekCost, { usd: 3, complete: true });

    await rm(`${filePath}.1`);
    const truncated = (await log.runHistory({ atMs: NOW })).get('p1');
    assert.deepEqual(truncated.runs.map((r) => r.costUsd), [2]);
    assert.deepEqual(truncated.weekCost, { usd: 2, complete: false });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('runHistory refreshes its .1 cache when the file changes', async () => {
  const { dir, filePath, log } = await makeLog();
  try {
    await seed(`${filePath}.1`, [{ ts: NOW - 3 * HOUR, event: 'finished', pilotId: 'p1', sessionId: 'a', costUsd: 1 }]);
    assert.equal((await log.runHistory({ atMs: NOW })).get('p1').runs.length, 1);
    await seed(`${filePath}.1`, [
      { ts: NOW - 4 * HOUR, event: 'finished', pilotId: 'p1', sessionId: 'a', costUsd: 1 },
      { ts: NOW - 3 * HOUR, event: 'finished', pilotId: 'p1', sessionId: 'b', costUsd: 1 },
    ]);
    assert.equal((await log.runHistory({ atMs: NOW })).get('p1').runs.length, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('runHistory skips a torn line, treats a missing log as empty and returns an empty map on a read error', async () => {
  const { dir, filePath, log } = await makeLog();
  try {
    assert.equal((await log.runHistory({ atMs: NOW })).size, 0);
    await writeFile(filePath, `${JSON.stringify({ ts: NOW - HOUR, event: 'finished', pilotId: 'p1', sessionId: 'a', costUsd: 1 })}\n{"ts":`, 'utf-8');
    assert.equal((await log.runHistory({ atMs: NOW })).get('p1').runs.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  // A directory where the log should be makes readFile fail with EISDIR.
  const dir2 = await mkdtemp(path.join(tmpdir(), 'cockpit-autopilot-log-'));
  try {
    const broken = createAutopilotLog({ filePath: dir2 });
    const h = await broken.runHistory({ atMs: NOW });
    assert.equal(h.size, 0);
  } finally {
    await rm(dir2, { recursive: true, force: true });
  }
});
