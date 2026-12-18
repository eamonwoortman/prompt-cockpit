import { fetchSubscriptionLimits } from './subscription-limits.js';

// Quotas are re-read slowly; the countdowns are redrawn from loaded data in between.
const FETCH_MS = 5 * 60_000;
const REDRAW_MS = 60_000;
const WINDOWS = [
  ['five_hour', '5-hour'],
  ['seven_day', 'Weekly'],
];

// Loose countdown, always rounded up: days, then hours, then 5-minute steps.
export function formatResetCountdown(ms) {
  if (ms <= 0) return 'due now';
  if (ms >= 86_400_000) {
    const days = Math.ceil(ms / 86_400_000);
    return `in ${days} day${days === 1 ? '' : 's'}`;
  }
  const minutes = Math.ceil(ms / 300_000) * 5;
  if (ms < 3_600_000 && minutes < 60) return `in <${minutes} min`;
  return `in <${Math.ceil(ms / 3_600_000)} h`;
}

const WINDOW_MS = { five_hour: 5 * 3_600_000, seven_day: 7 * 86_400_000 };

// How far through its window a quota is: usage at an even pace would sit here.
// Null once the reset has passed, or if it is further off than the window is long.
export function paceMark(field, resetAtMs, now = Date.now()) {
  const length = WINDOW_MS[field];
  const elapsed = length - (resetAtMs - now);
  if (!(elapsed >= 0 && elapsed < length)) return null;
  const minutes = Math.floor(elapsed / 60_000);
  const label = field === 'seven_day'
    ? `Now: day ${Math.floor(elapsed / 86_400_000) + 1} of 7`
    : `Now: ${Math.floor(minutes / 60)} hr ${minutes % 60} min of 5 hr`;
  return { fraction: elapsed / length, label };
}

// One check time is shown for all accounts, so it is the stalest one.
export function oldestReadingMs(readings) {
  const times = readings.map((data) => data?.fetchedAtMs).filter(Number.isFinite);
  return times.length ? Math.min(...times) : null;
}

const dayKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

// The last 7 days, today last, from { "YYYY-MM-DD": requestCount }.
export function weekShares(counts, now = new Date()) {
  const days = Array.from({ length: 7 }, (_, i) => {
    const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6 + i);
    return { date, count: counts[dayKey(date)] || 0, today: i === 6 };
  });
  const total = days.reduce((sum, day) => sum + day.count, 0);
  const peak = Math.max(...days.map((day) => day.count));
  return days.map((day) => ({
    ...day,
    share: total ? day.count / total : 0,
    height: peak ? day.count / peak : 0,
  }));
}

// Accounts of a multi-login provider have their own counts; others use the provider's.
function accountCounts(stats, providerId, accountId) {
  if (accountId) return stats.dailyByAccount?.[providerId]?.[accountId] || {};
  return Object.fromEntries(Object.entries(stats.dailyByProvider || {}).map(([day, by]) => [day, by[providerId] || 0]));
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

// Time alone for today, with the date for anything older.
function formatTime(ms) {
  const date = new Date(ms);
  const time = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return date.toDateString() === new Date().toDateString() ? time : date.toLocaleDateString([], { month: "short", day: "numeric" }) + ", " + time;
}

const dayLetter = (date) => date.toLocaleDateString([], { weekday: 'narrow' });

// Column titles, shown once; narrow dialogs hide them and label each cell instead.
function renderColumnHeader() {
  const header = element('div', 'plan-usage-grid plan-usage-header');
  header.setAttribute('aria-hidden', 'true');
  const week = element('div', '', 'Requests, last 7 days');
  const letters = element('div', 'plan-usage-days');
  for (const { date, today } of weekShares({})) letters.append(element('span', today ? 'today' : '', dayLetter(date)));
  week.append(letters);
  header.append(element('div', '', 'Account'), ...WINDOWS.map(([, name]) => element('div', '', `${name} used`)), week);
  return header;
}

function renderQuota(quota, field, name, accountName) {
  const cell = element('div', 'plan-usage-quota');
  cell.append(element('span', 'plan-usage-cell-label', `${name} used`));
  if (!Number.isFinite(quota?.utilization)) {
    cell.append(element('span', 'plan-usage-meta', 'Not reported'));
    return cell;
  }
  const line = element('div', 'plan-usage-meter');
  const meter = element('progress');
  meter.max = 100;
  meter.value = quota.utilization;
  meter.setAttribute('aria-label', `${accountName} ${name} quota used`);
  const track = element('div', 'plan-usage-track');
  track.append(meter);
  line.append(track, element('strong', '', `${Math.round(quota.utilization)}%`));
  const pace = quota.resets_at && paceMark(field, new Date(quota.resets_at).getTime());
  if (pace) {
    const mark = element('span', 'plan-usage-pace');
    mark.style.left = `${pace.fraction * 100}%`;
    track.append(mark);
    track.title = pace.label;
    meter.setAttribute('aria-description', pace.label);
  }

  const reset = element('span', 'plan-usage-meta', 'Reset time unavailable');
  const resetAt = quota.resets_at && new Date(quota.resets_at);
  if (resetAt && Number.isFinite(resetAt.getTime())) {
    const left = resetAt.getTime() - Date.now();
    const when = resetAt.toLocaleString([], left >= 86_400_000
      ? { month: 'short', day: 'numeric' }
      : { hour: 'numeric', minute: '2-digit' });
    reset.textContent = `resets ${formatResetCountdown(left)} · ${when}`;
    reset.title = `Resets ${resetAt.toLocaleString([], { weekday: 'long', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`;
  }
  cell.append(line, reset);
  return cell;
}

function renderWeek(stats, failed, providerId, accountId) {
  const cell = element('div', 'plan-usage-week-cell');
  cell.append(element('span', 'plan-usage-cell-label', 'Requests, last 7 days'));
  const days = stats && weekShares(accountCounts(stats, providerId, accountId));
  if (!days?.some((day) => day.count)) {
    cell.append(element('span', 'plan-usage-meta', days ? 'None recorded' : failed ? 'Could not load' : 'Reading…'));
    return cell;
  }
  const chart = element('ol', 'plan-usage-week');
  for (const { date, count, share, height, today } of days) {
    const column = element('li', today ? 'today' : '');
    const detail = `${date.toLocaleDateString([], { weekday: 'long' })}: ${Math.round(share * 100)}% (${count} request${count === 1 ? '' : 's'})`;
    column.title = detail;
    column.setAttribute('aria-label', detail);
    const track = element('div');
    const bar = element('div', count ? 'filled' : '');
    bar.style.height = `${height * 100}%`;
    track.append(bar);
    column.append(track, element('span', '', dayLetter(date)));
    chart.append(column);
  }
  cell.append(chart);
  return cell;
}

export function initPlanUsagePanel({ dialog, panel, refreshButton, checked, body, report, getAccounts, getCurrentAccount }) {
  const snapshots = new Map();
  let pending = false;
  let lastFetchMs = 0;
  let weekStats = null;
  let weekFailed = false;
  const isVisible = () => dialog.open && !panel.hidden;

  function render(accounts) {
    body.replaceChildren();
    const oldest = oldestReadingMs(accounts.map(({ key }) => snapshots.get(key)?.data));
    checked.textContent = oldest === null ? '' : `· checked ${formatTime(oldest)}`;
    if (!accounts.length) {
      body.textContent = 'No providers available.';
      return;
    }

    body.append(renderColumnHeader());
    for (const { provider, account, key } of accounts) {
      const { data, failed } = snapshots.get(key) || {};
      const name = [provider.label, account.label !== provider.label && account.label].filter(Boolean).join(' · ');
      const row = element('section', 'plan-usage-grid plan-usage-row');
      const title = element('div', 'plan-usage-account');
      title.append(element('h3', '', name));
      if (key === getCurrentAccount()) title.append(element('span', 'plan-usage-meta', 'This session'));
      row.append(title);

      const hasQuota = WINDOWS.some(([field]) => Number.isFinite(data?.rateLimits?.[field]?.utilization));
      if (hasQuota) {
        const stale = Number.isFinite(data.fetchedAtMs) && Date.now() - data.fetchedAtMs > FETCH_MS + REDRAW_MS;
        if (failed || stale) {
          const since = Number.isFinite(data.fetchedAtMs) ? ` · reading from ${formatTime(data.fetchedAtMs)}` : '';
          title.append(element('span', 'plan-usage-warning', `${failed ? 'Refresh failed' : 'Not refreshed'}${since}`));
        }
        row.append(...WINDOWS.map(([field, windowName]) => renderQuota(data.rateLimits[field], field, windowName, name)));
      } else {
        const loading = pending && !data && !failed && provider.launch?.accountLimits;
        row.append(element('div', `plan-usage-unavailable ${failed ? 'plan-usage-warning' : 'plan-usage-meta'}`,
          loading ? 'Checking quota…' : failed ? 'Could not load quota' : 'Quota unavailable'));
      }
      row.append(renderWeek(weekStats, weekFailed, provider.id, account.id));
      body.append(row);
    }
  }

  // The 7d range reaches back 168 hours, so it covers all 7 charted days.
  async function loadWeek() {
    weekFailed = false;
    try {
      const res = await fetch('/api/stats?range=7d');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      weekStats = await res.json();
    } catch {
      weekFailed = true;
    }
    if (isVisible()) render(getAccounts());
  }

  async function refresh() {
    if (!isVisible() || pending) return;
    pending = true;
    lastFetchMs = Date.now();
    refreshButton.disabled = true;
    const accounts = getAccounts();
    render(accounts);
    try {
      await Promise.all([loadWeek(), ...accounts.map(async ({ provider, account, key }) => {
        if (!provider.launch?.accountLimits) return;
        try {
          snapshots.set(key, { data: await fetchSubscriptionLimits(provider, account) });
        } catch {
          snapshots.set(key, { data: snapshots.get(key)?.data, failed: true });
        }
        if (isVisible()) render(getAccounts());
      })]);
    } finally {
      pending = false;
      refreshButton.disabled = false;
      if (isVisible()) render(getAccounts());
    }
  }

  let timer = null;
  function syncVisibility() {
    if (!isVisible()) {
      clearInterval(timer);
      timer = null;
      return;
    }
    if (timer !== null) return;
    const claudeAccounts = getAccounts().filter(({ provider }) => provider.id === 'claude').map(({ account }) => account);
    report.parentElement.hidden = !claudeAccounts.length;
    report.replaceChildren(...(claudeAccounts.length ? [renderClaudeUsageReport(claudeAccounts)] : []));
    timer = setInterval(tick, REDRAW_MS);
    refresh();
  }

  function tick() {
    if (document.hidden) return;
    // Half a tick of slack so timer jitter doesn't push a read to the next tick.
    if (Date.now() - lastFetchMs >= FETCH_MS - REDRAW_MS / 2) refresh();
    else if (isVisible()) render(getAccounts());
  }
  refreshButton.addEventListener('click', refresh);
  dialog.addEventListener('close', syncVisibility);
  return { syncVisibility, refresh };
}

function renderClaudeUsageReport(subscriptions) {
  const wrap = document.createElement('div');
  wrap.className = 'stats-section';

  const header = document.createElement('div');
  header.className = 'settings-section-header';
  const refreshBtn = document.createElement('button');
  refreshBtn.type = 'button';
  refreshBtn.className = 'btn';
  refreshBtn.textContent = 'Load report';
  refreshBtn.title = 'Runs claude -p "/usage" (a few seconds) - reflects your plan quota across every device signed into this account, not just local transcripts';
  // One quota per account: only shown when more than one is configured.
  const accountSelect = document.createElement('select');
  accountSelect.setAttribute('aria-label', 'Claude account');
  for (const account of subscriptions) {
    const option = document.createElement('option');
    option.value = account.id;
    option.textContent = account.label;
    accountSelect.append(option);
  }
  if (subscriptions.length > 1) header.append(accountSelect);
  header.append(refreshBtn);
  wrap.append(header);

  const body = document.createElement('div');
  wrap.append(body);

  async function load() {
    refreshBtn.disabled = true;
    accountSelect.disabled = true;
    body.innerHTML = '';
    const loading = document.createElement('p');
    loading.className = 'stats-note';
    loading.textContent = 'Asking claude -p "/usage"…';
    body.append(loading);
    try {
      // Always named, even with one option: the only visible account may not be Default.
      const res = await fetch(`/api/account-limits${accountSelect.value ? `?subscription=${encodeURIComponent(accountSelect.value)}` : ''}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      body.innerHTML = '';
      const pre = document.createElement('pre');
      pre.className = 'stats-account-limits';
      pre.textContent = data.text || '(no output)';
      body.append(pre);
    } catch (err) {
      body.innerHTML = '';
      const p = document.createElement('p');
      p.className = 'mcp-error';
      p.textContent = `Could not load account limits: ${err.message || err}`;
      body.append(p);
    } finally {
      refreshBtn.disabled = false;
      accountSelect.disabled = false;
    }
  }

  refreshBtn.addEventListener('click', load);
  accountSelect.addEventListener('change', () => body.replaceChildren());

  return wrap;
}
