import assert from 'node:assert/strict';
import test from 'node:test';
import { createTerminalOutput } from '../src/terminal-output.js';
import { createClaudeTerminalOutput } from '../src/claude-terminal-output.js';

function command(terminal, id, method, fields = {}) {
  terminal.accept(method, {
    turnId: 'turn',
    item: { type: 'commandExecution', id, command: id, ...fields },
  });
}

function output(terminal, itemId, delta) {
  terminal.accept('item/commandExecution/outputDelta', { itemId, delta, turnId: 'turn' });
}

test('terminal preserves streamed output after completion and clears on close', async () => {
  const terminal = createTerminalOutput();
  command(terminal, 'compile', 'item/started');
  output(terminal, 'compile', 'Compiling…\n');
  const live = await terminal.read();
  assert.deepEqual(live.running, ['compile']);
  assert.match(live.chunks.map(({ text }) => text).join(''), /Compiling…/);

  command(terminal, 'compile', 'item/completed', {
    aggregatedOutput: 'Compiling…\n',
    status: 'completed',
    exitCode: 0,
  });
  const after = await terminal.read({ after: live.chunks.at(-1).seq });
  assert.deepEqual(after.running, []);
  assert.deepEqual(after.chunks.map(({ text }) => text), ['\n[completed, exit 0]\n']);
  assert.deepEqual((await terminal.read({ before: after.chunks[0].seq })).chunks, live.chunks);

  terminal.close();
  assert.deepEqual((await terminal.read()).chunks, []);
});

test('terminal evicts completed output before older output from a running command', async () => {
  const terminal = createTerminalOutput();
  command(terminal, 'running', 'item/started');
  output(terminal, 'running', 'keep this line\n');
  command(terminal, 'finished', 'item/started');
  command(terminal, 'finished', 'item/completed', { aggregatedOutput: 'x'.repeat(5 * 1024 * 1024) });
  const first = await terminal.read({ after: 0 });
  assert.ok(first.dropped > 0);
  assert.deepEqual(first.running, ['running']);
  assert.match(first.chunks.map(({ text }) => text).join(''), /keep this line/);
  terminal.close();
});

test('createClaudeTerminalOutput reads final background task output on task_notification before completing', async () => {
  const events = [];
  let snapshot = { output: 'first\n', total_bytes: 6 };
  const claudeTerminal = createClaudeTerminalOutput(
    (method, params) => events.push({ method, params }),
    async () => snapshot,
  );

  claudeTerminal.update({
    type: 'system',
    subtype: 'task_started',
    task_type: 'local_bash',
    tool_use_id: 'cmd-1',
    task_id: 'task-1',
    description: 'bg cmd',
    is_backgrounded: true,
  });
  await new Promise((r) => setTimeout(r, 10));

  // Trailing output written after the initial poll, before the 300ms timer fires.
  snapshot = { output: 'first\ntrailing\n', total_bytes: 15 };
  claudeTerminal.update({
    type: 'system',
    subtype: 'task_notification',
    task_id: 'task-1',
    status: 'completed',
  });
  await new Promise((r) => setTimeout(r, 10));

  const deltas = events.filter((e) => e.method === 'item/commandExecution/outputDelta').map((e) => e.params.delta);
  assert.equal(deltas.join(''), 'first\ntrailing\n');
  const completedIdx = events.findIndex((e) => e.method === 'item/completed');
  assert.ok(completedIdx > 0);
  assert.equal(events[completedIdx].params.item.status, 'completed');
  assert.ok(events.slice(0, completedIdx).some((e) => e.params.delta === 'trailing\n'));
  claudeTerminal.close();
});

test('createClaudeTerminalOutput decodes multi-byte UTF-8 sequences cleanly across poll and finish', async () => {
  const events = [];
  // Simulate a foreground command where a multi-byte character spans poll tail and final tool_result.
  const full = 'hello € rocket 🚀\n';
  const fullBytes = Buffer.from(full);
  // Snapshot ends cleanly, and final tool_result adds trailing multi-byte characters.
  const prefix = 'hello €';
  const prefixBytes = Buffer.from(prefix);
  const claudeTerminal = createClaudeTerminalOutput(
    (method, params) => events.push({ method, params }),
    async () => ({ output: prefix, total_bytes: prefixBytes.length }),
  );

  claudeTerminal.update({
    type: 'system',
    subtype: 'task_started',
    task_type: 'local_bash',
    tool_use_id: 'cmd-utf8',
    task_id: 'task-utf8',
    description: 'utf8',
    is_backgrounded: false,
  });
  await new Promise((r) => setTimeout(r, 10));

  claudeTerminal.update({
    type: 'user',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'cmd-utf8', content: full }],
    },
  });

  const combined = events
    .filter((e) => e.method === 'item/commandExecution/outputDelta')
    .map((e) => e.params.delta)
    .join('');
  assert.equal(combined, full);
  assert.equal(fullBytes.toString('utf8'), full);
  claudeTerminal.close();
});
