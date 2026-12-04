// What the needs-you pane says when accept's merge is stuck (detail.why
// merge-conflict: the merge agent could not resolve it; merge-failed: git
// refused the merge, or the parent moved and conflicts again). Pure, so the
// wording is tested without a DOM.

export function mergeStuckView(detail) {
  const d = detail ?? {};
  const branch = d.branch ?? 'the job branch';
  const parents = [...new Set((d.manual ?? []).map((m) => m.parent).filter(Boolean))];
  const into = parents.length ? parents.join(', ') : 'the branch it started from';
  const agent = d.why === 'merge-conflict';
  const moved = d.why === 'merge-failed' && d.code === 'ERR_MERGE_CONFLICT';
  const lead = agent
    ? `The merge agent could not resolve the conflicts merging ${branch} into ${into}. Nothing was merged or pushed.`
    : moved
      ? `${into} moved while the conflicts were being resolved, and the merge conflicts again. Nothing was merged or pushed.`
      : `Merging ${branch} into ${into} failed. Nothing was merged or pushed.`;
  const reasons = [...new Set([d.summary, d.error].filter((t) => typeof t === 'string' && t.trim()))];
  const conflicts = (d.conflicts ?? []).flatMap((c) => (c.files ?? []).map((f) => `${c.repo}: ${f}`));
  const manual = (d.manual ?? []).map((m) => [`# ${m.repo}, in ${m.folder}`, ...m.commands].join('\n')).join('\n\n');
  const retry = agent
    ? { label: 'Run the merge agent again', title: 'Prepare the merge again and start a new merge agent. Your note goes on its card.' }
    : moved
      ? { label: 'Resolve again', title: 'Start a new merge agent against the parent branch as it is now.' }
      : { label: 'Try the merge again', title: 'Merge again, for example after you committed or moved the changes that were in the way.' };
  return {
    heading: 'Merge not finished',
    lead,
    reasons,
    conflicts,
    manual,
    retry,
    options: [
      `${retry.label}: optionally with a note on what to keep from each side.`,
      'Merge by hand: run the commands below, then Accept without merging.',
      `Accept without merging: the job is done and ${branch} stays for a later merge.`,
    ],
  };
}
