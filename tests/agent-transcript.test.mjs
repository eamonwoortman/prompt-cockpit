import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { findSubagentTranscript, readSubagentTranscript } from '../src/agent-transcript.js';

test('findSubagentTranscript skips null, array, and primitive .meta.json files', async () => {
  const configDir = await mkdtemp(path.join(tmpdir(), 'cockpit-agent-transcript-'));
  try {
    const sessionId = randomUUID();
    const projectDir = path.join(configDir, 'projects', '-fixture');
    const subDir = path.join(projectDir, sessionId, 'subagents');
    await mkdir(subDir, { recursive: true });
    await writeFile(path.join(projectDir, `${sessionId}.jsonl`), '{}\n');

    await writeFile(path.join(subDir, 'agent-01-null.meta.json'), 'null');
    await writeFile(path.join(subDir, 'agent-02-array.meta.json'), '[]');
    await writeFile(path.join(subDir, 'agent-03-num.meta.json'), '42');
    await writeFile(path.join(subDir, 'agent-04-str.meta.json'), '"hello"');
    await writeFile(path.join(subDir, 'agent-05-valid.meta.json'), JSON.stringify({ toolUseId: 'tool-target' }));
    await writeFile(path.join(subDir, 'agent-05-valid.jsonl'), '{"type":"assistant"}\n');

    const found = await findSubagentTranscript(sessionId, 'tool-target', configDir);
    assert.ok(found);
    assert.equal(found.meta.toolUseId, 'tool-target');
    assert.equal(found.transcriptPath, path.join(subDir, 'agent-05-valid.jsonl'));

    assert.equal(await findSubagentTranscript(sessionId, undefined, configDir), null);
    assert.equal(await findSubagentTranscript(sessionId, 'missing', configDir), null);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test('readSubagentTranscript filters out malformed and non-object JSONL lines', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'cockpit-agent-read-'));
  try {
    const file = path.join(dir, 'agent-test.jsonl');
    await writeFile(
      file,
      [
        'null',
        '[]',
        '123',
        '"string"',
        'true',
        '{broken',
        JSON.stringify({ type: 'user', text: 'hello' }),
        JSON.stringify({ type: 'assistant', text: 'world' }),
      ].join('\n') + '\n',
    );
    const { messages, mtimeMs } = await readSubagentTranscript(file);
    assert.equal(typeof mtimeMs, 'number');
    assert.deepEqual(messages, [
      { type: 'user', text: 'hello' },
      { type: 'assistant', text: 'world' },
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
