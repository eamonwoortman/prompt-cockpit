// Append-only auto-pilot run history: ~/.prompt-cockpit/autopilot-log.jsonl.
// One JSON object per line, deliberately NOT a json-store.js document - this
// grows without bound between rotations and is only ever appended to, so
// rewriting the whole file on every run would be wrong twice over.
//
// It backs two things: the panel's Logs tab, and the global daily spend cap.
// That second job is why rotation is not just "truncate at 2 MB" - rotating
// resets the day's computed total, so the routine carries the day's running
// cost into the fresh file as a `carry-forward` entry. At 2 MB rotation is
// unlikely within one day, but "unlikely" is not "never", and the failure
// mode is a spend cap that silently resets mid-day.
//
// Final fix wave, item 5: the spend cap this backs is materially less
// accurate than "backs the cap" implies. dailyCostUsd sums only entries
// already written here at a run's TERMINAL outcome, so a run still in
// flight contributes nothing - with maxConcurrentRuns > 1 the cap can be
// overshot by roughly maxConcurrentRuns * a full run's cost before the next
// heartbeat even sees it. And Codex (src/codex-session.js) has no usage
// handling at all, so its runs log costUsd: 0 with no costUnpriced flag -
// a real $0.00 run and an entirely unmeasured one are written identically.
import { appendFile, readFile, rename, writeFile, stat, mkdir, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

export const ROTATE_BYTES = 2 * 1024 * 1024;

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const SQUARE_EVENTS = new Set(['finished', 'errored', 'timed-out', 'closed-externally', 'skipped', 'blocked']);
const ENDING_EVENTS = new Set(['finished', 'errored', 'timed-out', 'closed-externally']);

// Money in the Superagent shape: usd is null when unknown, complete is false
// when any part of it is unknown.
function entryMoney(entry) {
  if (typeof entry.costUsd === 'number' && Number.isFinite(entry.costUsd)) {
    return { usd: entry.costUsd, complete: !entry.costUnpriced };
  }
  if (entry.costUnpriced) return { usd: null, complete: false };
  // No session was ever created, so nothing was spent; a real session with no
  // recorded cost is unknown, not free.
  return entry.sessionId ? { usd: null, complete: false } : { usd: 0, complete: true };
}

// `carry-forward` is not one of the spec's outcome events - it is the
// synthetic first line rotate() writes so dailyCostUsd survives a rotation.
// It is included only when a pilotId filter is absent, since it belongs to no pilot.
// Two events beyond the spec's seven, both deliberate additions rather than
// overloading an existing one:
//   `answered`      - a question the interceptor auto-answered. That run was
//                     never blocked, so logging it as `blocked` would put an
//                     amber BLOCKED chip on a run that never stopped.
//   `carry-forward` - the synthetic first line rotate() writes so
//                     dailyCostUsd survives a rotation. Belongs to no pilot.
export const LOG_EVENTS = Object.freeze([
  'fired', 'skipped', 'blocked', 'answered', 'finished', 'timed-out', 'errored', 'closed-externally', 'carry-forward',
]);

// COCKPIT_HOME lets tests point every cockpit-owned durable file at a temp
// directory, the same way COCKPIT_OPERATOR_FILE already does for the operator
// token (src/operator-auth.js:62).
function cockpitHome() {
  return process.env.COCKPIT_HOME || homedir();
}

export function defaultAutopilotLogPath(home = cockpitHome()) {
  return path.join(home, '.prompt-cockpit', 'autopilot-log.jsonl');
}

function startOfLocalDay(atMs) {
  const d = new Date(atMs);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function parseLines(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed));
    } catch {
      // A torn final line is what a hard kill mid-append leaves behind.
      // Skipping it beats making the whole log unreadable.
    }
  }
  return out;
}

export function createAutopilotLog({
  filePath = defaultAutopilotLogPath(),
  now = () => Date.now(),
  rotateBytes = ROTATE_BYTES,
  logger = console.error,
  renameImpl = rename,
  writeFileImpl = writeFile,
  platform = process.platform,
} = {}) {
  // Serialize appends: two entries landing in the same tick must not
  // interleave partial lines.
  let chain = Promise.resolve();
  // The rotated generation changes only at rotation, so parse it once per
  // mtime/size instead of on every pane poll.
  let previousCache = null;

  async function readPrevious() {
    const previous = `${filePath}.1`;
    let info;
    try {
      info = await stat(previous);
    } catch (err) {
      if (err?.code === 'ENOENT') return [];
      throw err;
    }
    if (previousCache && previousCache.mtimeMs === info.mtimeMs && previousCache.size === info.size) {
      return previousCache.entries;
    }
    const entries = parseLines(await readFile(previous, 'utf-8'));
    previousCache = { mtimeMs: info.mtimeMs, size: info.size, entries };
    return entries;
  }

  async function readLive() {
    try {
      return parseLines(await readFile(filePath, 'utf-8'));
    } catch (err) {
      if (err?.code === 'ENOENT') return [];
      throw err;
    }
  }

  async function readAll() {
    try {
      return parseLines(await readFile(filePath, 'utf-8'));
    } catch {
      return []; // missing file - not an error
    }
  }

  function sumSince(entries, sinceMs) {
    let costUsd = 0;
    let unpricedRuns = 0;
    for (const entry of entries) {
      if (!entry || typeof entry.ts !== 'number' || entry.ts < sinceMs) continue;
      // Every cost-bearing event counts, not just `finished` - a timed-out
      // run spent real money before it was killed.
      if (typeof entry.costUsd === 'number' && Number.isFinite(entry.costUsd)) costUsd += entry.costUsd;
      if (entry.costUnpriced) unpricedRuns += 1;
    }
    return { costUsd, unpricedRuns };
  }

  async function writeLine(entry) {
    await mkdir(path.dirname(filePath), { recursive: true });
    await appendFile(filePath, `${JSON.stringify(entry)}\n`, 'utf-8');
  }

  async function rotateNow() {
    let entries;
    try {
      entries = parseLines(await readFile(filePath, 'utf-8'));
    } catch {
      return false; // nothing to rotate
    }
    const at = now();
    const carried = sumSince(entries, startOfLocalDay(at));
    // Windows cannot rename over an existing file, and the SECOND rotation
    // always targets an existing .1 - so a bare rename here would reject the
    // append that triggered it, from inside the heartbeat. Same workaround as
    // json-store.js's writeJsonAtomic; duplicated deliberately, because this
    // file is JSONL and has no json-store helper to reuse.
    const previous = `${filePath}.1`;
    try {
      await renameImpl(filePath, previous);
    } catch (err) {
      if (platform !== 'win32') throw err;
      await unlink(previous).catch(() => {});
      await renameImpl(filePath, previous);
    }
    // One generation only. The live file starts with the day's running total
    // so the spend cap does not reset just because the log got long.
    try {
      await writeFileImpl(filePath, `${JSON.stringify({
        ts: at,
        event: 'carry-forward',
        pilotId: null,
        pilotName: null,
        costUsd: carried.costUsd,
        costUnpriced: carried.unpricedRuns > 0,
        reason: `carried forward from ${path.basename(filePath)}.1`,
      })}\n`, 'utf-8');
    } catch (err) {
      // Put the live file back, or append() would start a fresh one with no
      // carry-forward and the day's spend would read as $0.
      await unlink(filePath).catch(() => {});
      await renameImpl(previous, filePath).catch(() => {});
      throw err;
    }
    return true;
  }

  function enqueue(fn) {
    const run = chain.then(fn, fn);
    // Keep the chain alive after a rejection without swallowing it from the
    // caller - same reasoning as json-store.js's own `run.finally(...).catch`.
    chain = run.then(() => {}, () => {});
    return run;
  }

  return {
    filePath,

    append(entry) {
      const event = entry?.event;
      if (!LOG_EVENTS.includes(event)) {
        return Promise.reject(new Error(`unknown auto-pilot log event: ${String(event)}`));
      }
      return enqueue(async () => {
        const record = { ts: entry.ts ?? now(), ...entry };
        // A rotation check BEFORE the write, so the carry-forward line is
        // never itself the thing that pushes the file over the threshold.
        let fileSize;
        try {
          const statResult = await stat(filePath);
          fileSize = statResult.size;
        } catch {
          // missing file - nothing to rotate
        }
        if (fileSize >= rotateBytes) {
          try {
            await rotateNow();
          } catch (err) {
            // Log the failure but do not fail the append - losing a run-history
            // entry is worse than a file that grew too big, and dailyCostUsd
            // sums the whole live file, so an unrotated file still yields a
            // correct spend total.
            logger(`Failed to rotate auto-pilot log at ${filePath}: ${err.message}`);
          }
        }
        await writeLine(record);
        return record;
      });
    },

    // Newest last, matching how the Logs tab renders. `carry-forward` is
    // included only when a pilotId filter is absent, since it belongs to no
    // pilot.
    async tail({ pilotId = null, limit = 200 } = {}) {
      const entries = await readAll();
      const filtered = pilotId ? entries.filter((e) => e && e.pilotId === pilotId) : entries;
      return limit > 0 ? filtered.slice(-limit) : filtered;
    },

    // Per-pilot run strip data for the Pilots tab. Never throws: any read
    // error other than a missing file gives an empty map, so one bad log does
    // not take the whole pane down.
    async runHistory({ atMs = now(), perPilot = 12, windowMs = WEEK_MS, excludeSessionIds = [] } = {}) {
      const result = new Map();
      let entries;
      try {
        entries = [...(await readPrevious()), ...(await readLive())];
      } catch {
        return result;
      }
      const excluded = new Set(excludeSessionIds);
      const windowStart = atMs - windowMs;
      const first = entries.find((e) => e && typeof e === 'object');
      const truncated = Boolean(first && first.event === 'carry-forward' && typeof first.ts === 'number' && first.ts > windowStart);

      // Newest first, so a blocked entry can see whether its run ended later.
      const endedSessions = new Set();
      const kept = [];
      for (let i = entries.length - 1; i >= 0; i--) {
        const e = entries[i];
        if (!e || typeof e !== 'object' || !e.pilotId || !SQUARE_EVENTS.has(e.event)) continue;
        if (ENDING_EVENTS.has(e.event) && e.sessionId) endedSessions.add(e.sessionId);
        if (e.event === 'blocked' && e.sessionId && (endedSessions.has(e.sessionId) || excluded.has(e.sessionId))) continue;
        kept.push(e);
      }
      kept.reverse();

      const slots = new Map();
      for (const e of kept) {
        let slot = slots.get(e.pilotId);
        if (!slot) {
          slot = { runs: [], lastCost: null, weekUsd: 0, known: 0, unknown: 0, complete: !truncated };
          slots.set(e.pilotId, slot);
        }
        const hasDuration = typeof e.durationMs === 'number' && Number.isFinite(e.durationMs);
        const open = typeof e.provider === 'string' && typeof e.cwd === 'string' && typeof e.providerSessionId === 'string'
          ? { provider: e.provider, cwd: e.cwd, providerSessionId: e.providerSessionId }
          : null;
        slot.runs.push({
          event: e.event,
          ts: e.ts,
          startedAt: hasDuration ? e.ts - e.durationMs : e.ts,
          durationMs: hasDuration ? e.durationMs : null,
          costUsd: typeof e.costUsd === 'number' ? e.costUsd : null,
          costUnpriced: Boolean(e.costUnpriced),
          reason: e.reason ?? null,
          open,
        });
        if (e.event === 'skipped' || e.event === 'blocked') continue;
        const money = entryMoney(e);
        slot.lastCost = money;
        if (typeof e.ts === 'number' && e.ts >= windowStart) {
          if (money.usd === null) slot.unknown += 1;
          else {
            slot.weekUsd += money.usd;
            slot.known += 1;
          }
          if (!money.complete) slot.complete = false;
        }
      }

      for (const [id, slot] of slots) {
        result.set(id, {
          runs: slot.runs.slice(-perPilot),
          lastCost: slot.lastCost,
          weekCost: { usd: slot.unknown > 0 && slot.known === 0 ? null : slot.weekUsd, complete: slot.complete },
        });
      }
      return result;
    },

    async dailyCostUsd(atMs = now()) {
      return sumSince(await readAll(), startOfLocalDay(atMs));
    },

    rotate() {
      return enqueue(rotateNow);
    },
  };
}
