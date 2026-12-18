// One session websocket: the attach, then one parsed client frame at a time.
// Moved out of server.js's wss 'connection' handler so the session policy
// gate and the capability frame are testable without a socket.
const WATCH_ONLY_TYPES = new Set(['input', 'queue-remove', 'queue-reorder', 'queue-send-now', 'delegate']);

// A frame for a socket that closed meanwhile (the delegate reply lands after
// an await) is dropped, as session-registry.js's own send does.
function sendJson(ws, payload) {
  if (ws.readyState !== ws.OPEN) return;
  try {
    ws.send(JSON.stringify(payload));
  } catch {
    // a socket that broke mid-send; the close handler cleans up
  }
}

// `sessionPolicy(id)` is read on every attach and every frame, never cached,
// so one socket follows a worker from watch-only to live and back.
export function attachSocket({ id, ws, since, registry, sessionPolicy }) {
  if (registry.attachClient(id, ws, since)) {
    const policy = sessionPolicy(id);
    sendJson(ws, { type: 'cockpit:capabilities', live: policy === 'live', watchOnly: policy === 'watch-only' });
  }

  // ws's Receiver emits 'error' when a frame exceeds maxPayload; an
  // EventEmitter throws an unhandled 'error' as an uncaught exception if
  // nothing listens for it, which would crash the process on the very
  // oversized-message case maxPayload is meant to guard against. The
  // socket is already gone by the time this fires, so just log it.
  ws.on('error', (err) => {
    console.error(`ws error for ${id}:`, err.message || err);
  });

  ws.on('message', (raw) => {
    let payload;
    try {
      payload = JSON.parse(raw.toString('utf8'));
    } catch {
      return;
    }
    handleClientMessage({ id, payload, ws, registry, sessionPolicy });
  });

  ws.on('close', () => {
    registry.detachClient(id, ws);
  });
}

export function handleClientMessage({ id, payload, ws, registry, sessionPolicy, logImpl = console.error }) {
  // `JSON.parse('null')` succeeds, and a throw here would be uncaught (ws
  // emits 'message' without a try/catch) and take the whole process down.
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
  // Presence (presence.js): real interaction pings from a focused tab, and
  // the manual away switch. Both feed overnight chaining's away-or-here rule.
  if (payload.type === 'presence') registry.markPresence();
  if (payload.type === 'away' && typeof payload.value === 'boolean') registry.setAway(payload.value);
  // A superagent worker is watched, never driven: anything that would reach
  // its input queue is refused out loud rather than dropped. A live one takes
  // the user's input but still cannot reach another session.
  const policy = sessionPolicy(id);
  if (policy === 'watch-only' && WATCH_ONLY_TYPES.has(payload.type)) {
    sendJson(ws, { type: 'cockpit:watch-only', error: 'superagent worker sessions are watch only' });
    return;
  }
  if (policy === 'live' && payload.type === 'delegate') {
    sendJson(ws, { type: 'cockpit:live-refused', error: 'live superagent sessions cannot delegate' });
    return;
  }
  if (payload.type === 'input' && typeof payload.text === 'string' && payload.text.length > 0) {
    registry.sendInput(id, payload.text).catch((err) => {
      logImpl(`sendInput failed for ${id}:`, err);
    });
  }
  // Queue pane mutations - same ws channel as 'input' rather
  // than a REST round trip: these are live edits to messages already sent
  // down this same socket, so there's no meaningful "queue-remove before
  // the socket that queued it is even open" case to support.
  if (payload.type === 'queue-remove' && typeof payload.queueId === 'string') {
    registry.removeQueued(id, payload.queueId).catch((err) => {
      logImpl(`removeQueued failed for ${id}:`, err);
    });
  }
  if (payload.type === 'queue-reorder' && Array.isArray(payload.queueIds)) {
    registry.reorderQueue(id, payload.queueIds).catch((err) => {
      logImpl(`reorderQueue failed for ${id}:`, err);
    });
  }
  if (payload.type === 'queue-send-now' && typeof payload.queueId === 'string') {
    registry.sendNow(id, payload.queueId).catch((err) => {
      logImpl(`sendNow failed for ${id}:`, err);
    });
  }
  // Cross-session delegation - `/ask <Name>: <text>`
  // parsed client-side (app.js's onSend) into this payload shape. Errors
  // (unknown name, self-delegation, cross-cwd) are synchronous throws
  // from delegateTask - sent straight back on THIS socket (the origin's
  // own), not broadcast, since only the tab that typed the bad command
  // needs to see it.
  if (payload.type === 'delegate' && typeof payload.targetName === 'string' && typeof payload.text === 'string' && payload.text.length > 0) {
    try {
      registry.delegateTask(id, payload.targetName, payload.text);
    } catch (err) {
      sendJson(ws, { type: 'cockpit:delegate-error', targetName: payload.targetName, error: String(err.message || err) });
    }
  }
}
