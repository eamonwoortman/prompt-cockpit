import { dayKeyOf, isExpanded, toggle, loadCollapsed, saveCollapsed } from '/home-list.js';
import { renderCommandText } from '/command-pill.js';
import { folderLabel, stageProgress, sessionOrdinals } from '/home-format.js';
import { createStageGroup } from '/stage-group.js';

const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
};

function formatRelativeTime(ms) {
  const diffMs = Date.now() - ms;
  if (diffMs < 0) return 'just now';
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(ms).toLocaleDateString();
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function badge(kind, text) {
  return el('span', `home-badge ${kind}`, text);
}

const STAGE_CLASS = { done: 'stage-done', active: 'stage-active', pending: 'stage-pending' };
const ATTEMPT_CLASS = { active: 'stage-active', done: 'stage-done', failed: 'attempt-failed' };

function stateBadge(state, map) {
  if (!state) return null;
  return badge(map[state] || 'attempt-other', state);
}

const openStageGroups = new Set();

function rowTooltip(s) {
  const lines = [];
  if (s.mtimeMs) lines.push(new Date(s.mtimeMs).toLocaleString());
  const path = s.cwd || s.projectDirName;
  if (path) lines.push(path);
  if (s.title && s.label) lines.push(s.label);
  return lines.join('\n');
}

function sessionRow(item, { onResume, onRename, onView }, inJob) {
  const s = item.session;
  const li = el('li', 'home-session');
  const info = el('button', 'resume-info');
  info.type = 'button';
  const tooltip = rowTooltip(s);
  li.title = tooltip;
  info.title = tooltip;
  const title = el('span', 'resume-title');
  if (inJob) {
    title.append(el('span', null, item.label));
    const b = stateBadge(item.attempt?.state, ATTEMPT_CLASS);
    if (b) title.append(' ', b);
    if (s.title) title.append(' ', el('span', 'resume-renamed', s.title));
  } else if (s.title) {
    title.textContent = s.title;
  } else if (s.command) {
    renderCommandText(title, `/${s.command.name}${s.command.args ? ` ${s.command.args}` : ''}`, [{ name: s.command.name, aliases: [] }]);
  } else {
    title.textContent = s.label || s.sessionId;
  }
  info.append(title);
  info.addEventListener('click', () => onResume(s));
  const actions = el('span', 'home-row-actions');
  const renameBtn = el('button', 'btn renameResumeBtn', '✎');
  renameBtn.type = 'button';
  renameBtn.title = 'Rename this session';
  renameBtn.addEventListener('click', () => onRename(s));
  const viewBtn = el('button', 'btn viewHistoryBtn', 'View');
  viewBtn.type = 'button';
  viewBtn.title = 'Read-only transcript, no live session started';
  viewBtn.addEventListener('click', () => onView(s));
  actions.append(renameBtn, viewBtn);
  li.append(info, actions);
  if (s.mtimeMs) li.append(el('span', 'resume-time', formatRelativeTime(s.mtimeMs)));
  return li;
}

function stageGroup({ key, name, groupClass, badgeEl, items, emptyText, dimmed, rows }) {
  const newest = Math.max(0, ...items.map((item) => item.session.mtimeMs || 0));
  const facts = items.length
    ? `${plural(items.length, 'session')}${newest ? ` · ${formatRelativeTime(newest)}` : ''}`
    : emptyText;
  const toggleContent = [el('span', 'home-stage-name', name)];
  if (badgeEl) toggleContent.push(badgeEl);
  toggleContent.push(el('span', 'home-stage-facts', facts));
  const body = items.length ? el('ul', 'home-stage-sessions') : null;
  if (body) body.append(...rows());
  const { group } = createStageGroup({
    groupClass: `home-stage-group ${groupClass}`,
    headClass: `home-stage-head${items.length ? '' : ' static'}${dimmed ? ' dimmed' : ''}`,
    toggleClass: 'home-stage-toggle',
    toggleContent,
    body,
    open: openStageGroups.has(key),
    toggleable: items.length > 0,
    onToggle: (open) => (open ? openStageGroups.add(key) : openStageGroups.delete(key)),
  });
  const li = el('li', 'home-stage-item');
  li.append(group);
  return li;
}

function ownGroup(entry, handlers) {
  return stageGroup({
    key: `${entry.jobId}|own`,
    name: 'Your sessions in this worktree',
    groupClass: 'dashed',
    items: entry.ownSessions,
    rows: () => entry.ownSessions.map((item) => sessionRow(item, handlers, false)),
  });
}

function stageRows(stage, handlers) {
  const labels = sessionOrdinals(stage.sessions);
  return () => stage.sessions.map((item, i) => sessionRow({ ...item, label: labels[i] }, handlers, true));
}

function jobCard(entry, handlers, fold) {
  const li = el('li', 'home-job');
  const head = el('div', 'home-job-head');
  const button = el('button', 'home-job-toggle');
  button.type = 'button';
  button.append(el('span', 'home-chevron', '▸'), el('span', 'home-job-title', entry.title));
  const progress = entry.known ? stageProgress(entry) : null;
  const ownCount = entry.ownSessions?.length || 0;
  if (entry.known) {
    if (entry.info.workflow?.name) button.append(el('span', 'home-job-meta', entry.info.workflow.name));
    if (entry.info.status) button.append(badge(`job-${entry.info.status}`, entry.info.status.replace(/-/g, ' ')));
    if (progress) button.append(el('span', 'home-job-meta', `stage ${progress.current} of ${progress.total}`));
  } else {
    button.append(el('span', 'home-job-meta', plural(entry.sessionCount, 'session')));
  }
  if (ownCount) button.append(el('span', 'home-job-meta', `· ${ownCount} of your sessions`));
  const link = el('a', 'home-open-job', 'Open job ↗');
  link.href = `/?view=superagent&job=${encodeURIComponent(entry.jobId)}`;
  link.target = '_blank';
  link.rel = 'noopener';
  head.append(button, link);
  li.append(head);
  if (progress) {
    const bar = el('div', 'home-stage-bar');
    for (const seg of progress.segments) {
      const part = el('span', `home-bar-seg home-hue-${seg.colorIndex} ${seg.state}${seg.warn ? ' warn' : ''}`);
      part.title = `${seg.phase}: ${seg.state}`;
      bar.append(part);
    }
    li.append(bar);
  }
  const body = el('ul', 'home-job-body');
  if (entry.stages) {
    let pipelineIndex = 0;
    for (const stage of entry.stages) {
      if (stage.extra) {
        body.append(stageGroup({
          key: `${entry.jobId}|extra|${stage.phase}`,
          name: stage.phase || '(no phase)',
          groupClass: 'dashed',
          items: stage.sessions,
          emptyText: 'no sessions listed',
          rows: stageRows(stage, handlers),
        }));
        continue;
      }
      const segment = progress?.segments[pipelineIndex];
      const hue = segment?.colorIndex ?? pipelineIndex % 8;
      pipelineIndex += 1;
      const warn = Boolean(segment?.warn);
      body.append(stageGroup({
        key: `${entry.jobId}|stage|${stage.phase}`,
        name: stage.phase || '(no phase)',
        groupClass: `home-hue-${hue}`,
        badgeEl: warn ? badge('warn', stage.state) : stateBadge(stage.state, STAGE_CLASS),
        items: stage.sessions,
        emptyText: stage.state === 'pending' ? 'not started' : 'no sessions listed',
        dimmed: stage.state === 'pending' && !stage.sessions.length,
        rows: stageRows(stage, handlers),
      }));
    }
  } else {
    for (const item of entry.sessions) body.append(sessionRow(item, handlers, true));
  }
  if (ownCount) body.append(ownGroup(entry, handlers));
  li.append(body);
  fold(entry.key, li, button, body);
  return li;
}

export function renderHomeList(listEl, days, handlers = {}, { storage = globalThis.localStorage, now = Date.now() } = {}) {
  const today = dayKeyOf(now);
  let state = loadCollapsed(storage);
  listEl.innerHTML = '';

  const fold = (key, li, button, body) => {
    const apply = (open) => {
      button.setAttribute('aria-expanded', String(open));
      li.classList.toggle('open', open);
      body.hidden = !open;
    };
    apply(isExpanded(state, key, { today }));
    button.addEventListener('click', () => {
      const current = button.getAttribute('aria-expanded') === 'true';
      state = saveCollapsed(storage, toggle(state, key, current), { today });
      apply(!current);
    });
  };

  const group = (key, extraClass, ...headerContent) => {
    const li = el('li', `home-group ${extraClass}`);
    const header = el('button', 'home-group-header');
    header.type = 'button';
    header.append(el('span', 'home-chevron', '▸'), ...headerContent);
    const body = el('ul', 'home-children');
    li.append(header, body);
    fold(key, li, header, body);
    return { li, body, header };
  };

  for (const day of days) {
    const dayGroup = group(day.collapseKey, 'home-day', el('span', 'home-day-label', day.label), el('span', 'home-count', String(day.count)));
    for (const folder of day.folders) {
      const label = folderLabel(folder.path);
      const content = [el('span', 'home-folder-icon', label.worktree ? '🌿' : '📁'), el('span', 'home-folder-name', label.name)];
      if (label.worktree) content.push(el('span', 'home-worktree-tag', 'worktree'));
      if (label.parent) content.push(el('span', 'home-folder-parent', label.parent));
      content.push(el('span', 'home-count', String(folder.entries.length)));
      const fg = group(folder.collapseKey, 'home-folder', ...content);
      if (label.full) fg.header.title = label.full;
      for (const entry of folder.entries) {
        fg.body.append(entry.type === 'session'
          ? sessionRow({ session: entry.session }, handlers, false)
          : jobCard(entry, handlers, fold));
      }
      dayGroup.body.append(fg.li);
    }
    listEl.append(dayGroup.li);
  }
}
