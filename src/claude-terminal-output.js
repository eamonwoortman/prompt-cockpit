import { StringDecoder } from 'node:string_decoder';
import { shellCommandFromToolInput } from './git-commit-guard.js';

const SHELL_TOOL = /^(Bash|PowerShell)$/i;
const POLL_MS = 300;

function resultText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text).join('\n');
}

export function createClaudeTerminalOutput(emit, getTaskOutput) {
  const commands = new Map();
  const tasks = new Map();
  let closed = false;

  function start(id, label) {
    if (!id || commands.has(id)) return commands.get(id);
    const item = { id, type: 'commandExecution', command: label };
    const command = { item, offset: 0, decoder: new StringDecoder('utf8') };
    commands.set(id, command);
    emit('item/started', { item });
    return command;
  }

  function write(command, delta) {
    if (delta) emit('item/commandExecution/outputDelta', { itemId: command.item.id, delta });
  }

  function finish(command, status, output = '') {
    clearTimeout(command.timer);
    if (commands.get(command.item.id) !== command) return;
    commands.delete(command.item.id);
    if (command.taskId) tasks.delete(command.taskId);
    if (output && command.offset) {
      const bytes = Buffer.from(output);
      // The final tool result can omit the trailing newline of the snapshot.
      // Compare only the bytes shared by the snapshot and final result.
      const end = Math.min(command.offset, bytes.length);
      const start = command.offset - command.tail.length;
      const overlap = end - start;
      if (overlap > 0 && bytes.subarray(start, end).equals(command.tail.subarray(0, overlap))) {
        write(command, command.decoder.write(bytes.subarray(command.offset)) + command.decoder.end());
      } else {
        write(command, command.decoder.end());
        write(command, `\n[Claude final tool result]\n${output}`);
      }
    } else {
      write(command, command.decoder.end());
      write(command, output);
    }
    emit('item/completed', { item: { ...command.item, status } });
  }

  async function readOnce(command) {
    if (!getTaskOutput || !command.taskId) return;
    try {
      const snapshot = await getTaskOutput(command.taskId);
      if (closed || commands.get(command.item.id) !== command) return;
      const end = snapshot?.total_bytes;
      if (typeof snapshot?.output === 'string' && Number.isSafeInteger(end) && end > command.offset) {
        const bytes = Buffer.from(snapshot.output);
        const start = Math.max(0, end - bytes.length);
        if (start > command.offset) {
          write(command, command.decoder.end());
          write(command, '\n[Some earlier output was unavailable from Claude]\n');
        }
        write(command, command.decoder.write(bytes.subarray(Math.max(0, command.offset - start))));
        command.offset = end;
        command.tail = bytes;
      }
    } catch {
      // Older SDKs or tasks that finish between requests can reject polling.
      // The final tool result still carries the foreground command's output.
    }
  }

  async function drainTaskOutput(command) {
    if (command.inFlightPoll) await command.inFlightPoll;
    if (!closed && commands.get(command.item.id) === command) {
      const pendingRead = readOnce(command);
      command.inFlightPoll = pendingRead;
      try {
        await pendingRead;
      } finally {
        if (command.inFlightPoll === pendingRead) command.inFlightPoll = null;
      }
    }
  }

  async function poll(command) {
    if (closed || command.settled || commands.get(command.item.id) !== command) return;
    const pendingRead = readOnce(command);
    command.inFlightPoll = pendingRead;
    try {
      await pendingRead;
    } finally {
      if (command.inFlightPoll === pendingRead) command.inFlightPoll = null;
      if (!closed && !command.settled && commands.get(command.item.id) === command) {
        command.timer = setTimeout(() => void poll(command), POLL_MS);
        command.timer.unref();
      }
    }
  }

  function attachTask(command, taskId) {
    if (!taskId || command.taskId) return;
    command.taskId = taskId;
    tasks.set(taskId, command);
    if (!command.settled && getTaskOutput) void poll(command);
  }

  return {
    update(message) {
      if (closed) return;
      const blocks = message.message?.content;
      if (message.type === 'assistant' && Array.isArray(blocks)) {
        for (const block of blocks) {
          if (block?.type === 'tool_use' && SHELL_TOOL.test(block.name)) {
            start(block.id, shellCommandFromToolInput(block.input) || block.name);
          }
        }
      } else if (message.type === 'user' && Array.isArray(blocks)) {
        for (const block of blocks) {
          if (block?.type !== 'tool_result') continue;
          const command = commands.get(block.tool_use_id);
          if (!command) continue;
          if (command.background && !block.is_error) continue;
          finish(command, block.is_error ? 'failed' : command.status || 'completed', resultText(block.content));
        }
      } else if (message.type === 'tool_progress' && SHELL_TOOL.test(message.tool_name)) {
        const command = commands.get(message.tool_use_id);
        if (command) attachTask(command, message.task_id);
      } else if (message.type === 'system') {
        if (message.subtype === 'task_started' && message.task_type === 'local_bash') {
          const command = start(message.tool_use_id, message.description || 'Shell command');
          if (!command) return;
          command.background = message.is_backgrounded;
          attachTask(command, message.task_id);
        } else if (message.subtype === 'task_updated' && message.patch?.is_backgrounded) {
          const command = tasks.get(message.task_id);
          if (command) command.background = true;
        } else if (message.subtype === 'task_notification') {
          const command = tasks.get(message.task_id);
          if (!command) return;
          command.status = message.status;
          command.settled = true;
          clearTimeout(command.timer);
          if (command.background) {
            if (getTaskOutput) {
              void drainTaskOutput(command).then(() => {
                if (!closed && commands.get(command.item.id) === command) {
                  finish(command, message.status);
                }
              });
            } else {
              finish(command, message.status);
            }
          }
        }
      } else if (message.type === 'result') {
        for (const command of commands.values()) {
          if (!command.background) finish(command, command.status || (message.is_error ? 'failed' : 'finished'));
        }
      }
    },
    close() {
      closed = true;
      for (const command of commands.values()) clearTimeout(command.timer);
      commands.clear();
      tasks.clear();
    },
  };
}
