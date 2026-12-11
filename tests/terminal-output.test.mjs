import assert from 'node:assert/strict';
import test from 'node:test';
import { createTerminalOutput } from '../src/terminal-output.js';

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
