// Translate Antigravity ACP notifications, tool calls, modes, and usage into
// the Claude-shaped sdk:message objects stream-view.js expects.
const TOOL_NAME_MAP = Object.freeze({
  read_file: 'Read',
  write_to_file: 'Write',
  replace_file_content: 'Edit',
  multi_replace_file_content: 'Edit',
  run_command: 'Bash',
  grep_search: 'Grep',
  find_by_name: 'Glob',
  list_dir: 'LS',
  search_web: 'WebSearch',
  read_url_content: 'WebFetch',
});

export function cockpitToAgyMode(mode) {
  if (mode === 'acceptEdits') return 'accept-edits';
  if (mode === 'dontAsk' || mode === 'bypassPermissions') return 'auto';
  if (mode === 'default' || mode === 'auto' || mode === 'plan' || mode === 'accept-edits') return mode;
  return 'default';
}

export function agyToCockpitMode(mode) {
  if (mode === 'accept-edits') return 'acceptEdits';
  return mode || 'default';
}

function textFromContent(content) {
  if (!content) return '';
  if (typeof content === 'string') return content;
  if (typeof content.text === 'string') return content.text;
  return '';
}

function flattenToolOutput(update) {
  if (update.rawOutput != null) {
    if (typeof update.rawOutput === 'string') return update.rawOutput;
    try {
      return JSON.stringify(update.rawOutput, null, 2);
    } catch {
      return String(update.rawOutput);
    }
  }
  if (!Array.isArray(update.content)) return '';
  const parts = [];
  for (const item of update.content) {
    if (item.type === 'content' && item.content) {
      const text = textFromContent(item.content);
      if (text) parts.push(text);
    } else if (item.type === 'diff') {
      const p = item.path || '';
      parts.push(`${p}\n---\n${item.oldText ?? ''}\n+++\n${item.newText ?? ''}`);
    } else if (item.type === 'text' && item.text) {
      parts.push(item.text);
    }
  }
  return parts.join('\n');
}

export function normalizeAgyToolName(update) {
  const raw = update?.name || update?.toolName || '';
  if (raw && Object.hasOwn(TOOL_NAME_MAP, raw)) return TOOL_NAME_MAP[raw];
  return raw || update?.title || 'tool';
}

function assistantMessage(sessionId, content, { model, usage, contextUsage } = {}) {
  const msg = {
    type: 'assistant',
    session_id: sessionId,
    message: {
      role: 'assistant',
      model: model || undefined,
      usage: usage || undefined,
      content,
    },
  };
  if (contextUsage) msg._contextUsage = contextUsage;
  return msg;
}

export function contextUsageFromAgyUpdate(update) {
  const used = Number(update?.used);
  const size = Number(update?.size);
  if (!Number.isFinite(used) || !Number.isFinite(size) || size <= 0) return null;
  return {
    totalTokens: Math.max(0, used),
    maxTokens: size,
    percentage: Math.min(100, Math.max(0, (used / size) * 100)),
    isAutoCompactEnabled: false,
    autoCompactThreshold: null,
  };
}

function finiteOrZero(raw) {
  if (raw == null) return 0;
  const n = Number(raw);
  return Number.isFinite(n) ? n : 0;
}

export function usageFromAgyResult(result) {
  const u = result?.usage;
  if (!u || typeof u !== 'object') return null;
  const rawInput = u.inputTokens ?? u.input_tokens;
  const rawOutput = u.outputTokens ?? u.output_tokens;
  if (rawInput == null && rawOutput == null) return null;
  const input = rawInput == null ? 0 : Number(rawInput);
  const output = rawOutput == null ? 0 : Number(rawOutput);
  if (!Number.isFinite(input) || !Number.isFinite(output)) return null;
  const cacheRead = finiteOrZero(u.cachedReadTokens ?? u.cache_read_input_tokens);
  const cacheWrite = finiteOrZero(u.cachedWriteTokens ?? u.cache_creation_input_tokens);
  const thought = finiteOrZero(u.thoughtTokens ?? u.reasoning_output_tokens);
  const rawTotal = u.totalTokens ?? u.total_tokens;
  const parsedTotal = rawTotal == null ? NaN : Number(rawTotal);
  const total = Number.isFinite(parsedTotal) ? parsedTotal : (input + output + cacheRead + cacheWrite);
  return {
    input_tokens: input,
    output_tokens: output,
    cache_read_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheWrite,
    reasoning_output_tokens: thought,
    total_tokens: total,
  };
}

export function agyUpdateToMessages(update, sessionId, { model } = {}) {
  if (!update || !update.sessionUpdate) return [];
  const kind = update.sessionUpdate;

  if (kind === 'agent_message_chunk') {
    const text = textFromContent(update.content);
    if (!text) return [];
    return [assistantMessage(sessionId, [{ type: 'text', text }], { model })];
  }

  if (kind === 'agent_thought_chunk') {
    const text = textFromContent(update.content);
    if (!text) return [];
    return [assistantMessage(sessionId, [{ type: 'thinking', thinking: text }], { model })];
  }

  if (kind === 'user_message_chunk') {
    const text = textFromContent(update.content);
    if (!text) return [];
    return [{
      type: 'user',
      session_id: sessionId,
      message: { role: 'user', content: text },
    }];
  }

  if (kind === 'tool_call') {
    const out = [assistantMessage(sessionId, [{
      type: 'tool_use',
      id: update.toolCallId,
      name: normalizeAgyToolName(update),
      input: update.rawInput || update.args || {},
    }], { model })];
    // session/load replays completed tool_call entries with rawOutput already attached.
    if (update.status === 'completed' || update.status === 'failed') {
      out.push({
        type: 'user',
        session_id: sessionId,
        message: {
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: update.toolCallId,
            content: flattenToolOutput(update),
            is_error: update.status === 'failed',
          }],
        },
      });
    }
    return out;
  }

  if (kind === 'tool_call_update' && (update.status === 'completed' || update.status === 'failed')) {
    return [{
      type: 'user',
      session_id: sessionId,
      message: {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: update.toolCallId,
          content: flattenToolOutput(update),
          is_error: update.status === 'failed',
        }],
      },
    }];
  }

  return [];
}

export function turnResultMessage(sessionId, stopReason) {
  const ok = stopReason === 'end_turn' || stopReason === 'cancelled';
  return {
    type: 'result',
    subtype: ok ? 'success' : 'error',
    is_error: !ok,
    session_id: sessionId,
    num_turns: 1,
    stop_reason: stopReason || 'end_turn',
    result: '',
    error: ok ? undefined : (stopReason || 'turn ended'),
  };
}

export function pickPermissionOption(options, allow) {
  if (!Array.isArray(options) || options.length === 0) return null;
  const preferredKinds = allow ? ['allow_once', 'allow_always'] : ['reject_once', 'reject_always'];
  for (const kind of preferredKinds) {
    const match = options.find((o) => o && o.kind === kind);
    if (match) return match.optionId;
  }
  const re = allow ? /allow|accept|approve|yes/i : /reject|deny|cancel|no/i;
  const byName = options.find((o) => o && (re.test(o.optionId || '') || re.test(o.name || '')));
  if (byName) return byName.optionId;
  return allow ? options[0].optionId : options[options.length - 1].optionId;
}

export function agyPermissionAction(mode, toolCall) {
  if (mode === 'auto' || mode === 'dontAsk' || mode === 'bypassPermissions') return 'allow';
  const kind = toolCall && toolCall.kind;
  if (mode === 'acceptEdits' || mode === 'accept-edits') {
    if (kind === 'read' || kind === 'edit' || kind === 'search') return 'allow';
    return 'ask';
  }
  if (mode === 'plan') {
    if (kind === 'read' || kind === 'search' || kind === 'think') return 'allow';
    return 'deny';
  }
  return 'ask';
}
