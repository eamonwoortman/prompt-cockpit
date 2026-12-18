// Turn ACP session/update payloads into the Claude-shaped sdk:message
// objects stream-view.js already knows how to render.
import { joinStreamText, createFenceTracker } from './stream-join.js';
export { joinStreamText, createFenceTracker };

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
      const path = item.path || '';
      parts.push(`${path}\n---\n${item.oldText ?? ''}\n+++\n${item.newText ?? ''}`);
    } else if (item.type === 'text') {
      if (item.text) parts.push(item.text);
    }
  }
  return parts.join('\n');
}

function toolName(update) {
  return update.toolName || update.title || 'tool';
}

function assistantMessage(sessionId, content, { model, usage } = {}) {
  return {
    type: 'assistant',
    session_id: sessionId,
    message: {
      role: 'assistant',
      model: model || undefined,
      usage: usage || undefined,
      content,
    },
  };
}

function finiteNum(value, fallback = undefined) {
  if (value == null || value === '' || typeof value === 'boolean') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export function usageFromUpdate(update) {
  const u = update?.usage;
  if (!u || typeof u !== 'object') return null;
  const input = finiteNum(u.input_tokens ?? u.inputTokens);
  const output = finiteNum(u.output_tokens ?? u.outputTokens);
  const costUsdTicks = finiteNum(u.costUsdTicks ?? u.cost_usd_ticks);
  const costUsd = finiteNum(u.costUSD ?? u.costUsd ?? u.cost_usd ?? u.total_cost_usd);
  if (input == null && output == null && costUsdTicks == null && costUsd == null) return null;
  return {
    input_tokens: input ?? 0,
    output_tokens: output ?? 0,
    cache_read_input_tokens: finiteNum(u.cache_read_input_tokens ?? u.cacheReadInputTokens ?? u.cachedReadTokens, 0),
    cache_creation_input_tokens: finiteNum(u.cache_creation_input_tokens ?? u.cacheCreationInputTokens ?? u.cacheCreationTokens, 0),
    cost_usd_ticks: costUsdTicks,
    cost_usd: costUsd,
  };
}

export function acpUpdateToMessages(update, sessionId, { model } = {}) {
  if (!update || !update.sessionUpdate) return [];
  const kind = update.sessionUpdate;

  // Grok only stamps a bill on turn_completed (confirmed against real
  // updates.jsonl). usage / usage_update are ACP names this agent does not
  // emit; treating them as bills would double-count if they ever appear
  // alongside the final turn_completed.
  if (kind === 'turn_completed') {
    const usage = usageFromUpdate(update);
    if (!usage) return [];
    return [assistantMessage(sessionId, [], { model, usage })];
  }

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
    return [assistantMessage(sessionId, [{
      type: 'tool_use',
      id: update.toolCallId,
      name: toolName(update),
      input: update.rawInput || {},
    }], { model })];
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

function canMergeAssistant(prev, msg) {
  if (!prev || !msg || prev.type !== 'assistant' || msg.type !== 'assistant') return false;
  const a = prev.message && prev.message.content;
  const b = msg.message && msg.message.content;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== 1 || b.length !== 1) return false;
  if (a[0].type !== b[0].type) return false;
  return a[0].type === 'thinking' || a[0].type === 'text';
}

// Collapse a run of single-block assistant thinking/text messages into one
// so history, export, and any batch replay don't render one card per token.
export function coalesceAssistantMessages(messages) {
  const out = [];
  // Keyed by identity of the block currently being merged onto - a fresh
  // run (new prevBlock after a non-mergeable message breaks the chain)
  // needs a fresh tracker, same reasoning as session-registry.js's
  // per-delegation-buffer-entry reset.
  let tracker = null;
  let trackerBlock = null;
  for (const msg of messages || []) {
    const prev = out[out.length - 1];
    if (canMergeAssistant(prev, msg)) {
      const prevBlock = prev.message.content[0];
      const nextBlock = msg.message.content[0];
      if (trackerBlock !== prevBlock) {
        tracker = createFenceTracker();
        trackerBlock = prevBlock;
      }
      if (prevBlock.type === 'thinking') {
        prevBlock.thinking = joinStreamText(prevBlock.thinking, nextBlock.thinking, tracker);
      } else {
        prevBlock.text = joinStreamText(prevBlock.text, nextBlock.text, tracker);
      }
      continue;
    }
    out.push(msg);
  }
  return out;
}

export function pickPermissionOption(options, allow) {
  const list = Array.isArray(options) ? options : [];
  const wanted = allow ? ['allow_once', 'allow_always'] : ['reject_once', 'reject_always'];
  const found = list.find((opt) => wanted.includes(opt.kind));
  return found ? found.optionId : null;
}

const READ_KINDS = new Set(['read', 'search', 'think', 'fetch']);

// Grok has no server-side acceptEdits/plan policy. Decide here, fail closed.
export function grokPermissionAction(mode, toolCall) {
  const kind = toolCall && toolCall.kind;
  if (mode === 'bypassPermissions' || mode === 'auto' || mode === 'dontAsk') return 'allow';
  if (mode === 'acceptEdits') return kind === 'edit' ? 'allow' : 'ask';
  if (mode === 'plan') return READ_KINDS.has(kind) ? 'allow' : 'deny';
  return 'ask';
}
