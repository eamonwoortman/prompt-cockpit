import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fetchGrokSessionHistory, findSessionDir, isSafeSessionId, scanGrokUsageFile } from '../src/grok-history.js';

test('fetchGrokSessionHistory maps updates.jsonl into sdk messages', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'grok-hist-'));
  const cwd = 'D:\\proj';
  const id = 'sess-1';
  const dir = path.join(root, encodeURIComponent(cwd), id);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'summary.json'), JSON.stringify({ info: { id, cwd } }));
  await writeFile(path.join(dir, 'updates.jsonl'), [
    JSON.stringify({ params: { update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'hi' } } } }),
    JSON.stringify({ params: { update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'The\n' } } } }),
    JSON.stringify({ params: { update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'plan\n' } } } }),
    JSON.stringify({ params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'pong' } } } }),
    JSON.stringify({ params: { update: { sessionUpdate: 'turn_completed', usage: { inputTokens: 10, outputTokens: 2 } } } }),
  ].join('\n') + '\n');

  try {
    const messages = await fetchGrokSessionHistory(id, cwd, root);
    assert.equal(messages[0].type, 'user');
    assert.equal(messages[0].message.content, 'hi');
    assert.equal(messages[1].type, 'assistant');
    assert.equal(messages[1].message.content[0].type, 'thinking');
    assert.equal(messages[1].message.content[0].thinking, 'The plan\n');
    assert.equal(messages[2].type, 'assistant');
    assert.equal(messages[2].message.content[0].text, 'pong');
    assert.equal(messages[3].message.usage.input_tokens, 10);
    assert.equal(findSessionDir(id, cwd, root), dir);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('fetchGrokSessionHistory throws when the session is missing', async () => {
  await assert.rejects(fetchGrokSessionHistory('nope', '/tmp', '/nonexistent'), /unknown grok session/);
});

test('scanGrokUsageFile counts turn_completed usage with unix-second timestamps', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'grok-stats-scan-'));
  const dir = path.join(root, 'sess-1');
  await mkdir(dir, { recursive: true });
  const summaryPath = path.join(dir, 'summary.json');
  await writeFile(summaryPath, JSON.stringify({ current_model_id: 'grok-4.6' }));
  const filePath = path.join(dir, 'updates.jsonl');
  await writeFile(filePath, [
    JSON.stringify({
      timestamp: 1788714100,
      params: { update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'hi' } } },
    }),
    JSON.stringify({
      timestamp: 1788714362,
      params: {
        _meta: { agentTimestampMs: 1788714362042 },
        update: {
          sessionUpdate: 'turn_completed',
          usage: {
            inputTokens: 100,
            outputTokens: 20,
            cachedReadTokens: 40,
            costUsdTicks: 1000,
            modelUsage: { 'grok-4.6-build': { inputTokens: 100, outputTokens: 20 } },
          },
        },
      },
    }),
  ].join('\n') + '\n');

  try {
    const scan = await scanGrokUsageFile(filePath, { summaryPath });
    assert.equal(scan.rows.length, 1);
    assert.equal(scan.rows[0].model, 'grok-4.6-build');
    assert.equal(scan.rows[0].usage.input_tokens, 100);
    assert.equal(scan.rows[0].usage.output_tokens, 20);
    assert.equal(scan.rows[0].usage.cache_read_input_tokens, 40);
    assert.equal(scan.rows[0].ts, 1788714362042);
    assert.equal(scan.firstTs, 1788714100 * 1000);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('findSessionDir rejects a session id that is not a single path segment', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'grok-hist-trav-'));
  try {
    const cwd = 'D:\\proj';
    const outside = path.join(root, 'secret');
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(outside, 'summary.json'), '{}');

    assert.equal(isSafeSessionId('01a007e9-4eee-7022-82af-6cfa348090ca'), true);
    assert.equal(isSafeSessionId('sess-1'), true);
    assert.equal(isSafeSessionId('..'), false);
    assert.equal(isSafeSessionId(path.join('..', 'secret')), false);
    assert.equal(isSafeSessionId(`nested${path.sep}id`), false);
    assert.equal(findSessionDir('..', cwd, root), null);
    assert.equal(findSessionDir(path.join('..', 'secret'), cwd, root), null);
    await assert.rejects(fetchGrokSessionHistory(path.join('..', 'secret'), cwd, root), /unknown grok session/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('fetchGrokSessionHistory passes model metadata and reads beyond 5000 lines', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'grok-hist-long-'));
  const cwd = 'D:\\proj';
  const id = 'sess-long';
  const dir = path.join(root, encodeURIComponent(cwd), id);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'summary.json'), JSON.stringify({ info: { id, cwd }, current_model_id: 'grok-4.6' }));

  const lines = [];
  for (let i = 0; i < 6000; i += 1) {
    lines.push(JSON.stringify({ params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'a' } } } }));
  }
  lines.push(JSON.stringify({
    params: {
      update: {
        sessionUpdate: 'turn_completed',
        usage: { inputTokens: 12, outputTokens: 3, modelUsage: { 'grok-4.6-build': { inputTokens: 12 } } },
      },
    },
  }));
  await writeFile(path.join(dir, 'updates.jsonl'), lines.join('\n') + '\n');

  try {
    const messages = await fetchGrokSessionHistory(id, cwd, root);
    assert.equal(messages.length, 2);
    assert.equal(messages[0].message.model, 'grok-4.6');
    assert.equal(messages[0].message.content[0].text.length, 6000);
    assert.equal(messages[1].message.model, 'grok-4.6-build');
    assert.equal(messages[1].message.usage.input_tokens, 12);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
