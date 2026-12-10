import { dayKeyOf, isExpanded, toggle, loadCollapsed, saveCollapsed } from '/home-list.js';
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

export function appendSessionTitle(container, titleClass, session, name) {
  const command = session?.command;
  const customTitle = name || session?.title;
  const commandLabel = command?.name ? `/${command.name}` : '';
  const prompt = commandLabel && command.args?.trim();
  const title = customTitle || prompt || commandLabel || session?.label || session?.sessionId;
  const heading = el('span', titleClass, title);
  if (!customTitle && commandLabel && !prompt) heading.classList.add('command-only');
  container.append(heading);
  if (commandLabel && title !== commandLabel) container.append(el('span', 'home-command', commandLabel));
}

function rowTooltip(s) {
  const lines = [];
  if (s.mtimeMs) lines.push(new Date(s.mtimeMs).toLocaleString());
  const path = s.cwd || s.projectDirName;
  if (path) lines.push(path);
  if (s.command?.args || s.label) lines.push(s.command?.args || s.label);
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
  if (inJob) {
    const title = el('span', 'resume-title');
    title.append(el('span', null, item.label));
    const b = stateBadge(item.attempt?.state, ATTEMPT_CLASS);
    if (b) title.append(' ', b);
    if (s.title) title.append(' ', el('span', 'resume-renamed', s.title));
    info.append(title);
  } else {
    appendSessionTitle(info, 'resume-title', s);
  }
  info.addEventListener('click', () => onResume(s));
  const actions = el('details', 'home-row-actions');
  actions.name = 'session-actions';
  const trigger = el('summary', null, '⋯');
  trigger.setAttribute('aria-label', `Actions for ${info.textContent}`);
  const menu = el('div', 'home-action-menu');
  for (const [label, handler] of [['View transcript', onView], ['Rename', onRename]]) {
    const button = el('button', null, label);
    button.type = 'button';
    button.addEventListener('click', () => {
      actions.open = false;
      trigger.focus();
      handler(s);
    });
    menu.append(button);
  }
  actions.append(trigger, menu);
  actions.addEventListener('focusout', event => {
    if (!actions.contains(event.relatedTarget)) actions.open = false;
  });
  li.append(info);
  if (s.mtimeMs) li.append(el('span', 'resume-time', formatRelativeTime(s.mtimeMs)));
  li.append(actions);
  return li;
}

document.addEventListener('click', event => {
  const open = document.querySelector('.home-row-actions[open]');
  if (open && !open.contains(event.target)) open.open = false;
});
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  const open = event.target.closest?.('.home-row-actions[open]');
  if (open) {
    event.stopPropagation();
    open.open = false;
    open.querySelector('summary').focus();
  }
}, true);

function stageGroup({ key, name, groupClass, badgeEl, items, emptyText, dimmed, rows, searching }) {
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
    open: searching || openStageGroups.has(key),
    toggleable: items.length > 0,
    onToggle: searching ? undefined : open => open ? openStageGroups.add(key) : openStageGroups.delete(key),
  });
  const li = el('li', 'home-stage-item');
  li.append(group);
  return li;
}

function ownGroup(entry, handlers, items, searching) {
  return stageGroup({
    key: `${entry.jobId}|own`,
    name: 'Your sessions in this worktree',
    groupClass: 'dashed',
    items, searching,
    rows: () => items.map((item) => sessionRow(item, handlers, false)),
  });
}

function sessionFields(s) {
  return [s.title, s.label, s.sessionId, s.cwd, s.projectDirName, s.command?.name && '/' + s.command.name, s.command?.args];
}

function jobCard(entry, handlers, fold, matches) {
  const li = el('li', 'home-job');
  li.classList.toggle('completed', entry.info?.status === 'done');
  const head = el('div', 'home-job-head');
  const button = el('button', 'home-job-toggle');
  button.type = 'button';
  button.append(el('span', 'home-chevron', '▸'), el('span', 'home-job-title', entry.title));
  const progress = entry.known ? stageProgress(entry) : null;
  const ownCount = entry.ownSessions?.length || 0;
  const context = [entry.folder, entry.title];
  const searching = Boolean(matches);
  const matchItem = (item, phase) => !matches || matches([...context, phase, item.label, ...sessionFields(item.session)]);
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
      const segment = !stage.extra && progress?.segments[pipelineIndex];
      const hue = segment?.colorIndex ?? pipelineIndex % 8;
      if (!stage.extra) pipelineIndex += 1;
      const warn = Boolean(segment?.warn);
      const labels = sessionOrdinals(stage.sessions);
      const items = stage.sessions.map((item, i) => ({ ...item, label: labels[i] }))
        .filter(item => matchItem(item, stage.phase));
      if (searching && !items.length && !matches([...context, stage.phase])) continue;
      body.append(stageGroup({
        key: `${entry.jobId}|${stage.extra ? 'extra' : 'stage'}|${stage.phase}`,
        name: stage.phase || '(no phase)',
        groupClass: stage.extra ? 'dashed' : `home-hue-${hue}`,
        badgeEl: warn ? badge('warn', stage.state) : stateBadge(stage.state, STAGE_CLASS),
        items, searching,
        emptyText: stage.state === 'pending' ? 'not started' : 'no sessions listed',
        dimmed: stage.state === 'pending' && !stage.sessions.length,
        rows: () => items.map(item => sessionRow(item, handlers, true)),
      }));
    }
  } else {
    for (const item of entry.sessions) {
      if (matchItem(item)) body.append(sessionRow(item, handlers, true));
    }
  }
  const ownItems = entry.ownSessions.filter(item => matchItem(item));
  if (ownItems.length) body.append(ownGroup(entry, handlers, ownItems, searching));
  if (searching && !body.childElementCount && !matches(context)) return null;
  li.append(body);
  fold(entry.key, li, button, body);
  return li;
}

export function renderHomeList(listEl, days, handlers = {}, { storage = globalThis.localStorage, now = Date.now(), query = '' } = {}) {
  const terms = query.trim().toLowerCase().split(/\s+/);
  const matches = query.trim() ? fields => {
    const text = fields.join(' ').toLowerCase();
    return terms.every(term => text.includes(term));
  } : null;
  const today = dayKeyOf(now);
  let state = loadCollapsed(storage);
  listEl.innerHTML = '';

  const fold = (key, li, button, body) => {
    const apply = (open) => {
      button.setAttribute('aria-expanded', String(open));
      li.classList.toggle('open', open);
      body.hidden = !open;
    };
    apply(Boolean(matches) || isExpanded(state, key, { today }));
    button.addEventListener('click', () => {
      const current = button.getAttribute('aria-expanded') === 'true';
      if (!matches) state = saveCollapsed(storage, toggle(state, key, current), { today });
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
    let count = 0;
    const dayGroup = group(day.collapseKey, 'home-day', el('span', 'home-day-label', day.label), el('span', 'home-count', String(day.count)));
    for (const folder of day.folders) {
      const label = folderLabel(folder.path);
      const icon = el('span', 'home-folder-icon');
      icon.setAttribute('aria-hidden', 'true');
      const content = [icon, el('span', 'home-folder-name', label.name)];
      if (label.worktree) content.push(el('span', 'home-worktree-tag', 'worktree'));
      if (label.parent) content.push(el('span', 'home-folder-parent', label.parent));
      content.push(el('span', 'home-count', String(folder.entries.length)));
      const fg = group(folder.collapseKey, 'home-folder', ...content);
      if (label.full) fg.header.title = label.full;
      for (const entry of folder.entries) {
        if (entry.type === 'session' && matches && !matches([folder.path, ...sessionFields(entry.session)])) continue;
        const row = entry.type === 'session'
          ? sessionRow({ session: entry.session }, handlers, false)
          : jobCard(entry, handlers, fold, matches);
        if (row) fg.body.append(row);
      }
      if (!fg.body.childElementCount) continue;
      fg.header.lastElementChild.textContent = fg.body.childElementCount;
      count += fg.body.childElementCount;
      dayGroup.body.append(fg.li);
    }
    if (count) {
      dayGroup.header.lastElementChild.textContent = count;
      listEl.append(dayGroup.li);
    }
  }
}
