// Cross-session delegation (`/ask <Name>: <text>`) message rendering,
// mirroring src/delegation.js's server-side split via the same
// appendBlock/closeGroup injection shape. session-registry.js wraps each
// exchange in a prose header before pushing it as a plain user turn; this
// regex unwraps it so the bubble doesn't show "You" for unaffiliated text.
const DELEGATED_HEADER_RE = /^\[Prompt Cockpit\] Relayed (task|reply) from "([^"]*)"\n\n[\s\S]*?\n---\n([\s\S]*)$/;

export function createDelegateView({ appendBlock, closeGroup }) {
  // Delegated-reply bubbles and cockpit:delegate-full-trace markers pair up
  // by queueId, in either order: a reply queued behind a running turn is
  // echoed only when taken, so its marker arrives first.
  // container -> Map<queueId, bubble> and container -> Map<queueId, marker args>.
  const delegatedBubblesByContainer = new WeakMap();
  const earlyTracesByContainer = new WeakMap();
  const resolvedContainerBySource = new WeakMap();

  function resolveContainer(container) {
    let cur = container;
    const seen = new Set();
    while (resolvedContainerBySource.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      cur = resolvedContainerBySource.get(cur);
    }
    return cur;
  }

  // Call once per fresh session view (stream-view.js's resetStreamView does
  // this) so stale bubble references from a previous session don't linger.
  function reset(container) {
    delegatedBubblesByContainer.set(container, new Map());
    earlyTracesByContainer.set(container, new Map());
    resolvedContainerBySource.delete(container);
  }

  // Merges WeakMap state from a prepended history DocumentFragment into its
  // destination container, pairing any bubbles/traces split across the boundary.
  function merge(fromContainer, toContainer) {
    resolvedContainerBySource.set(fromContainer, toContainer);
    const fromBubbles = delegatedBubblesByContainer.get(fromContainer);
    delegatedBubblesByContainer.delete(fromContainer);
    const fromTraces = earlyTracesByContainer.get(fromContainer);
    earlyTracesByContainer.delete(fromContainer);
    if (fromBubbles) {
      for (const [queueId, wrap] of fromBubbles) {
        registerDelegatedReplyBubble(toContainer, queueId, wrap);
      }
    }
    if (fromTraces) {
      for (const [queueId, args] of fromTraces) {
        attachDelegatedTrace(toContainer, queueId, ...args);
      }
    }
  }

  // `kind` distinguishes the two delegation directions so the caller can style
  // them differently: a 'task' is real input relayed from another human, so
  // it stays a "user" bubble. A 'reply' is another session's own answer
  // forwarded back, so it renders like an assistant response instead.
  function delegatedLabelAndText(text) {
    const match = DELEGATED_HEADER_RE.exec(text);
    if (match) return { kind: match[1], label: match[2], text: match[3] };
    return null;
  }

  // Remembers a just-rendered delegated-reply bubble so a later
  // cockpit:delegate-full-trace marker (see attachDelegatedTrace below) can
  // find it again. `queueId` is null for anything that isn't this session's
  // own live pushInput echo - harmless no-op, since relayDelegationResult
  // only ever mints a marker for a queueId it minted itself.
  function registerDelegatedReplyBubble(container, queueId, wrap) {
    if (queueId == null) return;
    if (!delegatedBubblesByContainer.has(container)) delegatedBubblesByContainer.set(container, new Map());
    delegatedBubblesByContainer.get(container).set(queueId, wrap);
    const early = earlyTracesByContainer.get(container)?.get(queueId);
    if (!early) return;
    earlyTracesByContainer.get(container).delete(queueId);
    attachDelegatedTrace(container, queueId, ...early);
  }

  // cockpit:delegate-full-trace marker handler - adds a corner button to the
  // matching delegated-reply bubble that opens the full (narration-included)
  // text in the detail pane. With no bubble yet, the marker waits for it.
  function attachDelegatedTrace(container, queueId, label, text, onShowDelegatedTrace) {
    const bubbles = delegatedBubblesByContainer.get(container);
    const wrap = bubbles?.get(queueId);
    if (!wrap) {
      if (!earlyTracesByContainer.has(container)) earlyTracesByContainer.set(container, new Map());
      earlyTracesByContainer.get(container).set(queueId, [label, text, onShowDelegatedTrace]);
      return;
    }
    const roleRow = wrap.querySelector(':scope > .role');
    if (roleRow) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'trace-toggle-btn';
      btn.textContent = '⤢ Expand answer';
      btn.title = 'Show the full reply (narration included) - by default only the final answer is relayed into this session';
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        onShowDelegatedTrace?.(resolveContainer(container), queueId, label, text);
      });
      roleRow.append(btn);
    }
    bubbles.delete(queueId); // one marker per bubble - nothing left to match if another somehow arrived for the same id
  }

  // renderMessage's 'cockpit:delegate-sent' case - cockpit-only marker, never
  // a real SDK message, appended straight to the origin's own eventLog by
  // session-registry.js's delegateTask so it survives reconnect. Minimal/
  // textual per the confirmed v1 scope - no special styling beyond the
  // existing 'system' block class.
  function renderDelegateSent(container, message, timestampMs) {
    closeGroup(container);
    return appendBlock(container, 'system', 'Delegated', `-> Asked ${message.targetName}: ${message.text}`, [], container, null, null, timestampMs);
  }

  // renderMessage's 'cockpit:delegate-full-trace' case - cockpit-only marker,
  // never a real SDK message, appended straight to the origin's own eventLog
  // by session-registry.js's relayDelegationResult so it survives reconnect.
  // Purely additive UI: attaches a button to an already-rendered bubble,
  // renders nothing of its own.
  function renderDelegateFullTrace(container, message, onShowDelegatedTrace) {
    return attachDelegatedTrace(container, message.queueId, message.label, message.text, onShowDelegatedTrace);
  }

  return {
    reset,
    merge,
    delegatedLabelAndText,
    registerDelegatedReplyBubble,
    renderDelegateSent,
    renderDelegateFullTrace,
  };
}
