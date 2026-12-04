// Builds the permission decision for a live attempt's pending request from the
// body the Superagent tab posts. Never carries alwaysAllow: a live approval is
// allow-once.

const TEXT_MAX = 4000;
export const DEFAULT_DENY_MESSAGE = 'Not approved by user.';

const invalid = (message) => ({ error: Object.assign(new Error(`superagent: ${message}`), { code: 'ERR_INVALID_REQUEST' }) });

export function buildLiveDecision(request, body) {
  const input = request?.input ?? {};
  const { decision, answers, message } = body ?? {};
  if (decision !== 'allow' && decision !== 'deny') return invalid('decision must be allow or deny');
  if (message !== undefined && message !== null && (typeof message !== 'string' || message.length > TEXT_MAX)) {
    return invalid(`message must be text of at most ${TEXT_MAX} characters`);
  }
  if (decision === 'deny') {
    return { decision: { behavior: 'deny', message: typeof message === 'string' && message.trim() ? message : DEFAULT_DENY_MESSAGE } };
  }
  if (request?.toolName !== 'AskUserQuestion') return { decision: { behavior: 'allow', updatedInput: input } };
  if (!answers || typeof answers !== 'object' || Array.isArray(answers)) return invalid('answers must be an object');
  const texts = (Array.isArray(input.questions) ? input.questions : []).map((q) => q?.question);
  const keys = Object.keys(answers);
  const unknown = keys.find((k) => !texts.includes(k));
  if (unknown !== undefined) return invalid(`answers names an unknown question: ${unknown}`);
  const missing = texts.find((t) => !keys.includes(t));
  if (missing !== undefined) return invalid(`answers is missing the question: ${missing}`);
  const clean = {};
  for (const key of keys) {
    const value = answers[key];
    const trimmed = typeof value === 'string' ? value.trim() : '';
    if (trimmed.length < 1 || trimmed.length > TEXT_MAX) return invalid(`each answer must be 1-${TEXT_MAX} characters`);
    clean[key] = value;
  }
  return { decision: { behavior: 'allow', updatedInput: { ...input, answers: clean } } };
}
