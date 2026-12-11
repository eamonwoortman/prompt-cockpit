import { StringDecoder } from 'node:string_decoder';
import { shellCommandFromToolInput } from './git-commit-guard.js';

const truncationMarker = Buffer.from('\n\n... (output truncated) ...\n\n');

function commandSnapshots(update) {
  const raw = update.rawOutput;
  const data = raw?.output;
  if (Array.isArray(data)) {
    const bytes = Buffer.from(data);
    // Grok's truncated snapshot contains a prefix and suffix with a marker
    // between them. The suffix ends at total_bytes in the original stream.
    const marker = raw.truncated ? bytes.indexOf(truncationMarker) : -1;
    if (marker >= 0 && Number.isSafeInteger(raw.total_bytes)
      && raw.total_bytes > bytes.length - truncationMarker.length) {
      const suffix = bytes.subarray(marker + truncationMarker.length);
      return [{ bytes: bytes.subarray(0, marker), start: 0 }, { bytes: suffix, start: raw.total_bytes - suffix.length }];
    }
    return [{ bytes, start: 0 }];
  }
  if (!Array.isArray(update.content)) return [];
  const text = update.content.map((item) => item.type === 'content' ? item.content?.text : item.text)
    .filter((value) => typeof value === 'string').join('');
  return [{ bytes: Buffer.from(text), start: 0 }];
}

export function createGrokTerminalOutput(emit) {
  const commands = new Map();
  const completed = new Set();

  function write(command, delta) {
    if (delta) emit('item/commandExecution/outputDelta', {
      itemId: command.item.id, turnId: command.turnId, delta,
    });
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
      const meta = update._meta?.['x.ai/tool'];
      let command = commands.get(id);
      if (!command) {
        const name = update.toolName || meta?.name || update.rawOutput?.type || '';
        const isShell = update.kind === 'execute' || meta?.kind === 'execute'
          || /^(bash|powershell|shell|exec|command|terminal|run_terminal_command)$/i.test(name);
        const label = shellCommandFromToolInput(update.rawInput) || update.rawOutput?.command;
        if (!isShell || !label) return;
        command = { item: { id, type: 'commandExecution', command: label }, turnId, offset: 0, decoder: new StringDecoder() };
        commands.set(id, command);
        emit('item/started', { turnId, item: command.item });
      }

      const { status } = update;
      const finished = status === 'completed' || status === 'failed';
      // Status-less updates can carry the tool description in content.
      if (status !== 'in_progress' && !finished) return;
      for (const { bytes, start } of commandSnapshots(update)) {
        if (start + bytes.length <= command.offset) continue;
        if (start > command.offset) {
          write(command, command.decoder.end());
          write(command, '\n[Some earlier output was unavailable from Grok]\n');
        }
        write(command, command.decoder.write(bytes.subarray(Math.max(0, command.offset - start))));
        command.offset = start + bytes.length;
      }
      if (finished) finish(command, status, update.rawOutput?.exit_code);
    },
    finishTurn(turnId, status) {
      for (const command of commands.values()) {
        if (command.turnId === turnId) finish(command, status);
      }
      completed.clear();
    },
  };
}
