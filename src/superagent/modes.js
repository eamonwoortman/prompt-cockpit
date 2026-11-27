export const MODES = Object.freeze(['automatic', 'semi-automatic', 'guided']);

export function jobMode(job) {
  return MODES.includes(job?.mode) ? job.mode : 'automatic';
}

export function workflowModes(phases) {
  return phases.some((p) => p?.live === 'creative') ? [...MODES] : ['automatic', 'guided'];
}

export function liveKind(job, phase) {
  return jobMode(job) !== 'automatic' ? (phase?.live ?? null) : null;
}

const isAuthoring = (phase) => phase?.kind === 'author' || phase?.kind === 'brainstorm';
const reviewsOutputOf = (review, author) => review?.kind === 'review' && isAuthoring(author) && (author.outputs ?? []).includes(review.target);

export function stageAt(pipeline, index) {
  const phase = pipeline[index];
  if (phase?.kind === 'per-task') return { phases: [index], kind: 'per-task' };
  if (isAuthoring(phase)) {
    return reviewsOutputOf(pipeline[index + 1], phase) ? { phases: [index, index + 1], kind: 'author' } : { phases: [index], kind: 'author' };
  }
  if (reviewsOutputOf(phase, pipeline[index - 1])) return { phases: [index - 1, index], kind: 'author' };
  return { phases: [index], kind: 'other' };
}

export function checkpointAfter(job, index, { liveCompleted = false } = {}) {
  if (jobMode(job) !== 'guided') return null;
  const pipeline = job.pipeline ?? [];
  const phase = pipeline[index];
  if (!phase || phase.test === true || phase.kind === 'human') return null;
  const stage = stageAt(pipeline, index);
  if (stage.phases[stage.phases.length - 1] !== index) return null;
  if (stage.phases.length === 1 && liveCompleted) return null;
  if (stage.kind === 'other') return { feedback: false };
  const producesTasks = stage.phases.some((i) => (pipeline[i].outputs ?? []).includes('tasks'));
  return { feedback: !(job.feedbackRound > 0 && producesTasks) };
}
