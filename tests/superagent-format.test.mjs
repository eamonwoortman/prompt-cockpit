import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installDomStub } from './helpers/dom-stub.mjs';

installDomStub();
const { renderMarkdown } = await import('../public/markdown.js');
const { linkChipLabel, linkChip, formatUsd, formatMoney, formatTokens, formatDuration, stageColorIndex, statusLabel, workflowLabel, feedbackRoundLabel, readyInputLabel, artifactsShownKey } =
  await import('../public/superagent-format.js');
const { MODE_OPTIONS, pickAvailable, modeLabel } = await import('../public/superagent-mode-picker.js');

test('artifactsShownKey changes when what an entry shows changes, not when a retry fails the same way', () => {
  const entry = 'superagent:j1:7';
  const cache = new Map([
    [`${entry}|spec`, null],
    [`${entry}|plan`, { text: '# Plan' }],
    ['superagent:j1:6|spec', { error: 'gone', code: 'ERR_ARTIFACT_GONE' }],
  ]);
  const pending = artifactsShownKey(cache, entry);
  assert.equal(pending, 'plan=ok,spec=pending', 'other entries are left out');

  cache.set(`${entry}|spec`, { error: 'missing', code: 'ERR_ARTIFACT_MISSING', jobId: 'j1', key: 'spec' });
  const failed = artifactsShownKey(cache, entry);
  assert.notEqual(failed, pending);

  cache.get(`${entry}|spec`).retrying = true;
  assert.equal(artifactsShownKey(cache, entry), failed, 'a retry in flight keeps the key');
  cache.set(`${entry}|spec`, { error: 'missing', code: 'ERR_ARTIFACT_MISSING', jobId: 'j1', key: 'spec' });
  assert.equal(artifactsShownKey(cache, entry), failed, 'the same failure again keeps the key');

  cache.set(`${entry}|spec`, { text: '# Spec' });
  assert.equal(artifactsShownKey(cache, entry), 'plan=ok,spec=ok');
  assert.equal(artifactsShownKey(new Map(), entry), '');
});

test('linkChipLabel takes the host and the last path segment', () => {
  assert.deepEqual(
    linkChipLabel('https://example.sentry.io/issues/1111111111/?project=1'),
    { host: 'example.sentry.io', label: '1111111111' },
  );
  assert.deepEqual(linkChipLabel('https://www.github.com/a/b/pull/12'), { host: 'github.com', label: '12' });
  assert.deepEqual(linkChipLabel('https://example.com/'), { host: 'example.com', label: '' });
});

test('linkChip builds a safe anchor with the full URL as title', () => {
  const a = linkChip('https://www.github.com/a/b/pull/12');
  assert.equal(
    a.toHTML(),
    '<a class="sa-link-chip" href="https://www.github.com/a/b/pull/12" target="_blank" rel="noopener noreferrer" title="https://www.github.com/a/b/pull/12">github.com · 12</a>',
  );
  assert.equal(linkChip('https://example.com/', 'Docs').textContent, 'Docs');
  assert.equal(linkChip('https://example.com/').textContent, 'example.com');
});

test('formatUsd', () => {
  assert.equal(formatUsd(0.004), '< $0.01');
  assert.equal(formatUsd(16.06), '$16.06');
  assert.equal(formatUsd(null), '—');
  assert.equal(formatUsd(0), '$0.00');
});

test('formatTokens', () => {
  assert.equal(formatTokens(7_276_245), '7.3M');
  assert.equal(formatTokens(412_000), '412k');
  assert.equal(formatTokens(950), '950');
});

test('formatDuration', () => {
  assert.equal(formatDuration(45_000), '45s');
  assert.equal(formatDuration(840_000), '14m');
  assert.equal(formatDuration(3_900_000), '1h 05m');
});

test('stageColorIndex wraps at 8', () => {
  assert.equal(stageColorIndex(0), 0);
  assert.equal(stageColorIndex(9), 1);
});

test('a bare URL autolinked through linkChip shows host and id, not the URL', () => {
  const out = renderMarkdown('see https://www.github.com/a/b/pull/12.', { autolink: true, renderLink: linkChip }).toHTML();
  assert.ok(out.includes('>github.com · 12</a>'));
  assert.ok(!out.includes('>https://'));
});

test('formatMoney follows the money rules: unknown, lower bound, exact zero, nothing', () => {
  assert.equal(formatMoney({ usd: null, complete: false }), 'not available');
  assert.equal(formatMoney({ usd: 4.2, complete: false }), 'at least $4.20');
  assert.equal(formatMoney({ usd: 0, complete: true }), '$0.00');
  assert.equal(formatMoney({ usd: 16.42, complete: true }), '$16.42');
  assert.equal(formatMoney({ usd: null, complete: true }), null);
  assert.equal(formatMoney(null), null);
});

test('statusLabel shows a folder-changed pause as paused', () => {
  assert.equal(statusLabel({ status: 'needs-you', reason: 'folder-changed' }), 'paused');
  assert.equal(statusLabel({ status: 'needs-you', reason: 'question' }), 'needs you');
  assert.equal(statusLabel({ status: 'running' }), 'running');
  assert.equal(statusLabel({ status: 'odd' }), 'odd');
});

test('workflowLabel puts an emoji before the name: built-ins by id, any other workflow a puzzle piece', () => {
  assert.equal(workflowLabel({ id: 'feature', name: 'Feature' }), '💡 Feature');
  assert.equal(workflowLabel({ id: 'Troubleshooting', name: 'Troubleshooting' }), '🕵️ Troubleshooting');
  assert.equal(workflowLabel({ id: 'mine', name: 'My flow' }), '🧩 My flow');
  assert.equal(workflowLabel({ id: null, name: 'broken.json' }), '🧩 broken.json');
});

test('feedbackRoundLabel is empty for the original run and numbered after', () => {
  assert.equal(feedbackRoundLabel(0), '');
  assert.equal(feedbackRoundLabel(undefined), '');
  assert.equal(feedbackRoundLabel(1), 'feedback 1');
  assert.equal(feedbackRoundLabel(2), 'feedback 2');
});

test('readyInputLabel names workflow keys and round keys readably', () => {
  assert.equal(readyInputLabel('testReport'), 'Test report');
  assert.equal(readyInputLabel('diagnosis'), 'diagnosis');
  assert.equal(readyInputLabel('feedback:1:triage'), 'Feedback 1 triage');
  assert.equal(readyInputLabel('feedback:2:test:testReport'), 'Test report (feedback 2)');
  assert.equal(readyInputLabel('feedback:3:out:diagnosis'), 'diagnosis (feedback 3)');
  assert.equal(readyInputLabel('feedback:1:bogus'), 'feedback:1:bogus');
});

test('pickAvailable falls back to automatic only for semi-automatic', () => {
  assert.equal(pickAvailable('semi-automatic', false), 'automatic');
  assert.equal(pickAvailable('semi-automatic', true), 'semi-automatic');
  assert.equal(pickAvailable('guided', false), 'guided');
  assert.equal(pickAvailable('automatic', false), 'automatic');
  assert.equal(pickAvailable('guided', true), 'guided');
});

test('modeLabel shows unknown modes as text', () => {
  assert.deepEqual(modeLabel('automatic'), { icon: '↯', name: 'Automatic' });
  assert.deepEqual(modeLabel('semi-automatic'), { icon: '◈', name: 'Semi-Automatic' });
  assert.deepEqual(modeLabel('guided'), { icon: '◎', name: 'Guided' });
  assert.deepEqual(modeLabel('manual'), { icon: '', name: 'manual' });
  assert.deepEqual(modeLabel(null), { icon: '', name: 'null' });
});

test('MODE_OPTIONS copy matches the spec', () => {
  assert.deepEqual(MODE_OPTIONS, [
    { value: 'automatic', icon: '↯', name: 'Automatic', text: 'Runs automatically. Asks only when blocked.' },
    { value: 'semi-automatic', icon: '◈', name: 'Semi-Automatic', text: 'Asks during creative stages like brainstorming and ideation.' },
    { value: 'guided', icon: '◎', name: 'Guided', text: 'Pauses after each stage for feedback.' },
  ]);
});
