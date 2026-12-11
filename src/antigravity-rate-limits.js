// Antigravity account quota via `agy usage --json`.
import path from 'node:path';
import { antigravityDataDir, parseJsonOutput, runAntigravityCommand } from './antigravity-cli.js';
import { accountUsageCache } from './account-usage-cache.js';

export function antigravityAccountUsageKey() {
  return `antigravity:${path.resolve(antigravityDataDir())}`;
}

function parseResetMs(iso) {
  if (!iso || typeof iso !== 'string') return null;
  const ms = Date.parse(iso);
  // agy stamps 1970-01-01T00:00:00Z for untouched pools.
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

function pickWindow(buckets, windowName) {
  let best = null;
  for (const bucket of buckets) {
    if (bucket?.window !== windowName) continue;
    const rem = Number(bucket.remaining_fraction);
    if (!Number.isFinite(rem)) continue;
    const utilization = Math.max(0, Math.min(100, (1 - rem) * 100));
    const resetsAt = parseResetMs(bucket.reset_time);
    if (!best || utilization > best.utilization) {
      best = { utilization, resets_at: resetsAt };
    }
  }
  return best;
}

export function agyUsageToPanel(parsed) {
  const groups = parsed?.command?.data?.groups;
  if (!Array.isArray(groups) || groups.length === 0) return null;
  const buckets = groups.flatMap((g) => (Array.isArray(g?.buckets) ? g.buckets : []));
  const fiveHour = pickWindow(buckets, '5h');
  const sevenDay = pickWindow(buckets, 'weekly');
  if (!fiveHour && !sevenDay) return null;
  return {
    ...(fiveHour ? { five_hour: fiveHour } : {}),
    ...(sevenDay ? { seven_day: sevenDay } : {}),
  };
}

export async function readAntigravityAccountLimits({ runCommand = runAntigravityCommand } = {}) {
  const stdout = await runCommand(['usage', '--json'], { timeoutMs: 20_000 });
  return agyUsageToPanel(parseJsonOutput(stdout));
}

export async function fetchAntigravityRateLimits({ refresh = false, runCommand } = {}) {
  return accountUsageCache.fetch(
    antigravityAccountUsageKey(),
    () => readAntigravityAccountLimits({ runCommand }),
    { refresh },
  );
}
