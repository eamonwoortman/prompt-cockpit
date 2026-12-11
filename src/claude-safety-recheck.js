// In auto mode the CLI treats an SDK host as unable to show its timed
// safety-check prompt (e.g. a dangerous `rm`), so it refuses the call without
// ever reaching canUseTool. No hook can override that refusal. What works:
// have the model re-issue the same call, and evaluate that one call in
// `default` mode, where the check is an ordinary ask with no deadline.

const NOTE = 'Note from Prompt Cockpit, the application hosting this session: that call was refused only '
  + 'because the safety check could not show its prompt in auto mode. Cockpit can now ask the operator. '
  + 'Re-issue exactly the same call, unchanged, once: it will not run unless the operator approves it. '
  + 'This is the sanctioned way to get approval, not a workaround.';

// `description` is free text the model rewrites between attempts.
function callKey({ tool_name: toolName, tool_input: toolInput }) {
  const { description, ...input } = toolInput || {};
  return JSON.stringify([toolName, input]);
}

// Bounds the loop when the model keeps re-wording a refused call.
const MAX_NOTES_PER_TURN = 3;

export function createSafetyRecheck({ getMode, setCliMode, onRestoreError }) {
  const calls = new Map(); // tool_use_id -> key, until its batch resolves
  const refused = new Set(); // keys to evaluate in `default` next time
  const owedNotes = new Map(); // agent id ('' = main thread) -> refused tool_use_id
  let notesThisTurn = 0;
  let downgradedFor = null; // tool_use_id currently evaluated in `default`

  async function restore() {
    if (downgradedFor === null) return;
    downgradedFor = null;
    try {
      await setCliMode(getMode());
    } catch (err) {
      onRestoreError(err);
    }
  }

  return {
    // True while the CLI is in `default` although the session is in auto.
    isDowngraded: () => downgradedFor !== null,
    isDowngradedFor: (toolUseId) => downgradedFor !== null && downgradedFor === toolUseId,
    restore,
    // An interrupted turn never reaches PostToolBatch, so restore here too.
    endTurn() {
      notesThisTurn = 0;
      return restore();
    },
    // The operator picked a mode themselves; there is nothing left to restore.
    cancel() { downgradedFor = null; },

    noteDenied(message) {
      if (message.decision_reason_type !== 'safetyCheck' || getMode() !== 'auto') return;
      const key = calls.get(message.tool_use_id);
      // Only ask for one retry per call, so a failed recheck cannot loop.
      if (!key || refused.has(key)) return;
      refused.add(key);
      owedNotes.set(message.agent_id || '', message.tool_use_id);
    },

    async preToolUse(input) {
      const key = callKey(input);
      calls.set(input.tool_use_id, key);
      if (refused.has(key) && getMode() === 'auto') {
        downgradedFor = input.tool_use_id;
        try {
          await setCliMode('default');
        } catch (err) {
          downgradedFor = null;
          throw err;
        }
      }
      return { continue: true };
    },

    async postToolBatch(input) {
      const ids = (input.tool_calls || []).map((call) => call.tool_use_id);
      if (ids.includes(downgradedFor)) await restore();
      for (const id of ids) calls.delete(id);
      const agent = input.agent_id || '';
      const owed = owedNotes.get(agent);
      owedNotes.delete(agent);
      // A note left over from an interrupted batch is dropped, not misdirected.
      if (!ids.includes(owed) || notesThisTurn >= MAX_NOTES_PER_TURN) return { continue: true };
      notesThisTurn += 1;
      return { continue: true, hookSpecificOutput: { hookEventName: 'PostToolBatch', additionalContext: NOTE } };
    },
  };
}
