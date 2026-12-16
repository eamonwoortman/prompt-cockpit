import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isValidBranchName, suggestBranch, ticketFromIdea } from '../src/superagent/branch-name.js';

const IDEA = 'Fix the export header, see #12345';
const TITLE = 'Fix the export header when the first cell is empty';
const job = (over = {}) => ({
  idea: IDEA,
  title: 'Export header',
  branch: 'superagent/export-header',
  branchTemplate: 'bugfix/{ticket}-{description}',
  tasks: [{ id: 't1', title: TITLE }],
  ...over,
});

test('ticketFromIdea finds long issue numbers', () => {
  assert.equal(ticketFromIdea(IDEA), '12345');
  assert.equal(ticketFromIdea('Fix #170001 crash'), '170001');
  assert.equal(ticketFromIdea('see #12'), '');
  assert.equal(ticketFromIdea('see #12345'), '12345');
  assert.equal(ticketFromIdea('no ticket'), '');
  assert.equal(ticketFromIdea(null), '');
});

test('suggestBranch fills the template from the ticket and the first task title', () => {
  assert.equal(suggestBranch(job()), 'bugfix/12345-fix-the-export-header-when-the');
});

test('suggestBranch without a ticket drops the empty segment', () => {
  assert.equal(suggestBranch(job({ idea: 'no ticket' })), 'bugfix/fix-the-export-header-when-the');
});

test('suggestBranch uses the job title when there are no tasks', () => {
  assert.equal(suggestBranch(job({ tasks: null })), 'bugfix/12345-export-header');
  assert.equal(suggestBranch(job({ tasks: [] })), 'bugfix/12345-export-header');
});

test('suggestBranch supports {slug}', () => {
  assert.equal(suggestBranch(job({ branchTemplate: 'x/{slug}', slug: 'add-hello' })), 'x/add-hello');
});

test('suggestBranch returns the job branch without a template', () => {
  assert.equal(suggestBranch(job({ branchTemplate: null })), 'superagent/export-header');
});

test('suggestBranch falls back to the final branch after a half-finished accept', () => {
  assert.equal(suggestBranch(job({ branchTemplate: null, finalBranch: 'bugfix/1-x' })), 'bugfix/1-x');
  assert.equal(suggestBranch(job({ title: '!!!', tasks: null, branchTemplate: 'bugfix/{description}', finalBranch: 'bugfix/1-x' })), 'bugfix/1-x');
});

test('falls back to the job branch when the filled name is invalid', () => {
  assert.equal(suggestBranch(job({ title: '!!!', tasks: null, branchTemplate: 'bugfix/{description}' })), 'superagent/export-header');
});

test('isValidBranchName', () => {
  assert.equal(isValidBranchName('a/b'), true);
  for (const bad of ['a..b', 'a/', '-a', 'a.lock', 'a b', '', '/a', 'a//b', 'a.', 'a@{b', 'a~b', 'a\u0001b']) {
    assert.equal(isValidBranchName(bad), false, bad);
  }
});
