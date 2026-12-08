import { dayKeyOf, isExpanded, toggle, loadCollapsed, saveCollapsed } from '/home-list.js';
import { renderCommandText } from '/command-pill.js';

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

function sessionRow(item, { onResume, onRename, onView, provider }, inJob) {
  const s = item.session;
  const li = el('li', 'home-session');
  const info = el('button', 'resume-info');
  info.type = 'button';
  const title = el('div', 'resume-title');
  if (inJob) {
    title.append(el('span', null, item.label));
    const b = stateBadge(item.attempt?.state, ATTEMPT_CLASS);
    if (b) title.append(' ', b);
    if (s.title) title.append(' ', el('span', 'resume-renamed', s.title));
    if (s.label) title.title = s.label;
  } else if (s.title) {
    title.textContent = s.title;
    if (s.label) title.title = s.label;
  } else if (s.command) {
    renderCommandText(title, `/${s.command.name}${s.command.args ? ` ${s.command.args}` : ''}`, [{ name: s.command.name, aliases: [] }]);
  } else {
    title.textContent = s.label || s.sessionId;
  }
  const cwd = el('div', 'cwd', s.cwd || s.projectDirName);
  info.append(title, cwd);
  if (s.mtimeMs) {
    const time = el('div', 'resume-time', formatRelativeTime(s.mtimeMs));
    time.title = new Date(s.mtimeMs).toLocaleString();
    info.append(time);
  }
  info.addEventListener('click', () => onResume(s));
  const renameBtn = el('button', 'btn renameResumeBtn', '✎');
  renameBtn.type = 'button';
  renameBtn.title = 'Rename this session';
  renameBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    onRename(s);
  });
  const viewBtn = el('button', 'btn viewHistoryBtn', 'View');
  viewBtn.type = 'button';
  viewBtn.title = 'Read-only transcript, no live session started';
  viewBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    onView(s);
  });
  li.append(info, renameBtn, viewBtn);
  return li;
}

export function renderHomeList(listEl, days, handlers = {}, { storage = globalThis.localStorage, now = Date.now() } = {}) {
  const today = dayKeyOf(now);
  let state = loadCollapsed(storage);
  listEl.innerHTML = '';

  const group = (key, headerContent, extraClass) => {
    const li = el('li', `home-group ${extraClass}`);
    const header = el('button', 'home-group-header');
    header.type = 'button';
    const chevron = el('span', 'home-chevron', '▸');
    header.append(chevron, headerContent);
    const body = el('ul', 'home-children');
    const apply = (open) => {
      header.setAttribute('aria-expanded', String(open));
      li.classList.toggle('open', open);
      body.hidden = !open;
    };
    apply(isExpanded(state, key, { today }));
    header.addEventListener('click', () => {
      const current = header.getAttribute('aria-expanded') === 'true';
      state = saveCollapsed(storage, toggle(state, key, current), { today });
      apply(!current);
    });
    li.append(header, body);
    return { li, body, header };
  };

  const headerBox = (label, count, ...extra) => {
    const box = el('span', 'home-header-text');
    box.append(el('span', 'home-label', label), el('span', 'home-count', count), ...extra);
    return box;
  };

  for (const day of days) {
    const dayGroup = group(day.collapseKey, headerBox(day.label, plural(day.count, 'item')), 'home-day');
    for (const folder of day.folders) {
      const fg = group(folder.collapseKey, headerBox(folder.path || '(unknown folder)', plural(folder.entries.length, 'item')), 'home-folder');
      for (const entry of folder.entries) {
        if (entry.type === 'session') {
          fg.body.append(sessionRow({ session: entry.session }, handlers, false));
          continue;
        }
        const extra = [];
        if (entry.known) {
          extra.push(el('span', 'home-workflow', entry.info.workflow?.name || ''));
          if (entry.info.status) extra.push(badge(`job-${entry.info.status}`, entry.info.status));
          if (entry.stageCount) extra.push(el('span', 'home-count', `stage ${entry.stagesDone} of ${entry.stageCount}`));
        } else {
          extra.push(el('span', 'home-count', plural(entry.sessionCount, 'session')));
        }
        const link = el('a', 'home-open-job', 'Open job');
        link.href = `/?view=superagent&job=${encodeURIComponent(entry.jobId)}`;
        link.target = '_blank';
        link.rel = 'noopener';
        link.addEventListener('click', (event) => event.stopPropagation());
        extra.push(link);
        const jg = group(entry.key, headerBox(entry.title, '', ...extra), 'home-job');
        if (entry.stages) {
          for (const stage of entry.stages) {
            const row = el('li', 'home-stage');
            const head = el('div', 'home-stage-head');
            head.append(el('span', 'home-stage-name', stage.phase || '(no phase)'));
            const b = stateBadge(stage.state, STAGE_CLASS);
            if (b) head.append(' ', b);
            row.append(head);
            if (stage.sessions.length) {
              const ul = el('ul', 'home-stage-sessions');
              for (const item of stage.sessions) ul.append(sessionRow(item, handlers, true));
              row.append(ul);
            }
            jg.body.append(row);
          }
        } else {
          for (const item of entry.sessions) jg.body.append(sessionRow(item, handlers, true));
        }
        fg.body.append(jg.li);
      }
      dayGroup.body.append(fg.li);
    }
    listEl.append(dayGroup.li);
  }
}
