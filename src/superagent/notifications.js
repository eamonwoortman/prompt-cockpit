import { checkpointText, needsYouQuestionText, needsYouType, yourTurn } from './view-model.js';

const QUESTION_MAX_CHARS = 120;

function firstLine(text) {
  const line = String(text).split(/\r?\n/).find((l) => l.trim() !== '') ?? '';
  const trimmed = line.trim();
  return trimmed.length > QUESTION_MAX_CHARS ? `${trimmed.slice(0, QUESTION_MAX_CHARS - 1)}…` : trimmed;
}

function messageFor(job) {
  if (job.reason === 'question') return `"${job.title}" has a question: ${firstLine(needsYouQuestionText(job))}`;
  if (job.reason === 'checkpoint') return checkpointText(job);
  if (job.reason === 'ready-to-try' && job.detail?.resolution) return `"${job.title}": the merge agent resolved the conflicts; review it before it is merged`;
  if (job.reason === 'ready-to-try') return `"${job.title}" is ready to try`;
  if (job.reason === 'folder-changed') return `"${job.title}" is paused: ${job.detail?.text ?? ''}`;
  if (job.detail?.why === 'budget') return `"${job.title}" stopped at its spend cap`;
  if (job.detail?.why === 'account-hidden') return `"${job.title}" is stuck: Claude's default account is hidden in Settings > Server > Accounts`;
  if (job.detail?.why === 'merge-conflict') return `"${job.title}" was not merged: the merge agent could not resolve the conflicts`;
  if (job.detail?.why === 'merge-failed') return `"${job.title}" was not merged: ${firstLine(job.detail.error ?? 'the merge failed')}`;
  return `"${job.title}" is stuck: ${job.detail?.why ?? job.reason}`;
}

export function superagentNotifications(jobs, { liveTurnFor = () => null } = {}) {
  const needing = jobs
    .filter((job) => job?.title && needsYouType(job) !== null)
    .map((job) => ({
      kind: 'superagent',
      type: needsYouType(job),
      key: `superagent:${job.jobId}:${job.needsYouSeq}`,
      jobId: job.jobId,
      title: job.title,
      message: messageFor(job),
    }));
  const turns = jobs
    .filter((job) => job?.title && job.state === 'running')
    .flatMap((job) => {
      const turn = yourTurn(job, liveTurnFor(job.jobId));
      return turn?.waiting ? [{ kind: 'superagent', type: 'your-turn', key: turn.key, jobId: job.jobId, title: job.title, message: turn.text }] : [];
    });
  return [...needing, ...turns];
}
