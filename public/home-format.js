const WORKTREE = /^(.*[\\/]superagent[\\/]worktrees)[\\/]([^\\/]+)[\\/][^\\/]+$/i;
const ID_SUFFIX = /-[0-9a-f]{8}$/;
const STAGE_COLORS = 8;

export function folderLabel(path) {
  const full = typeof path === 'string' ? path : '';
  const trimmed = full.replace(/[\\/]+$/, '');
  if (!trimmed || /^[A-Za-z]:$/.test(trimmed)) return { name: full || '(unknown folder)', parent: '', worktree: false, full };
  const worktree = WORKTREE.exec(trimmed);
  if (worktree) return { name: worktree[2].replace(ID_SUFFIX, ''), parent: worktree[1], worktree: true, full };
  const cut = Math.max(trimmed.lastIndexOf('\\'), trimmed.lastIndexOf('/'));
  return { name: trimmed.slice(cut + 1), parent: cut > 0 ? trimmed.slice(0, cut) : '', worktree: false, full };
}

export function jobNeedsYou(entry) {
  return entry?.info?.status === 'needs-you' || !!entry?.info?.needsYou;
}

export function stageProgress(entry) {
  if (!entry?.stages || entry.stageCount === 0) return null;
  const pipeline = entry.stages.filter((stage) => !stage.extra);
  if (!pipeline.length) return null;
  const needsYou = jobNeedsYou(entry);
  const segments = pipeline.map((stage, index) => ({
    phase: stage.phase,
    state: stage.state,
    colorIndex: index % STAGE_COLORS,
    warn: stage.state === 'active' && needsYou,
  }));
  const open = pipeline.findIndex((stage) => stage.state !== 'done');
  return { current: open === -1 ? pipeline.length : open + 1, total: pipeline.length, segments };
}

export function sessionOrdinals(sessions) {
  return sessions.map((entry) => {
    const rank = sessions.filter((other) => other.label === entry.label && other.session.mtimeMs < entry.session.mtimeMs).length + 1;
    return `${entry.label} #${rank}`;
  });
}

export function providerPickerKind(count) {
  if (count < 2) return 'hidden';
  return count <= 4 ? 'toggle' : 'select';
}

export function runningDot(state) {
  if (state === 'running') return 'working';
  if (state === 'starting') return 'starting';
  if (state === 'error') return 'error';
  return 'idle';
}
