// Live terminal output bridge for Antigravity ACP command tool calls.
import { StringDecoder } from 'node:string_decoder';
import { shellCommandFromToolInput } from './git-commit-guard.js';

function textSnapshot(update) {
  if (typeof update.rawOutput === 'string') return update.rawOutput;
  if (typeof update.rawOutput?.output === 'string') return update.rawOutput.output;
  if (!Array.isArray(update.content)) return '';
  return update.content
    .map((item) => (item.type === 'content' ? item.content?.text : item.text))
    .filter((value) => typeof value === 'string')
    .join('');
}

export function createAntigravityTerminalOutput(emit) {
  const commands = new Map();
  const completed = new Set();

  function write(command, delta) {
    if (delta) {
      emit('item/commandExecution/outputDelta', {
        itemId: command.item.id,
        turnId: command.turnId,
        delta,
      });
    }
  }

  function finish(command, status, exitCode) {
    write(command, command.decoder.end());
    emit('item/completed', {
      turnId: command.turnId,
      item: { ...command.item, status, exitCode },
    });
    commands.delete(command.item.id);
    completed.add(command.item.id);
  }

  return {
    update(update, turnId) {
      if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return;
      const id = update.toolCallId;
      if (!id || completed.has(id)) return;
      let command = commands.get(id);
      if (!command) {
        const name = update.name || update.toolName || '';
        const isShell = update.kind === 'execute'
          || /^(bash|powershell|shell|exec|command|terminal|run_command)$/i.test(name);
        const label = shellCommandFromToolInput(update.rawInput || update.args) || update.rawOutput?.command;
        if (!isShell || !label) return;
        command = {
          item: { id, type: 'commandExecution', command: label },
          turnId,
          offset: 0,
          decoder: new StringDecoder(),
        };
        commands.set(id, command);
        emit('item/started', { turnId, item: command.item });
      }

      const { status } = update;
      const finished = status === 'completed' || status === 'failed';
      if (status !== 'in_progress' && !finished) return;
      const text = textSnapshot(update);
      if (text) {
        const bytes = Buffer.from(text);
        if (bytes.length > command.offset) {
          write(command, command.decoder.write(bytes.subarray(command.offset)));
          command.offset = bytes.length;
        }
      }
      if (finished) finish(command, status, update.rawOutput?.exit_code ?? update.rawOutput?.exitCode);
    },
    finishTurn(turnId, status) {
      for (const command of commands.values()) {
        if (command.turnId === turnId) finish(command, status);
      }
      completed.clear();
    },
  };
}
