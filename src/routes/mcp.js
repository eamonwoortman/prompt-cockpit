// Streamable-HTTP MCP endpoint, one per cockpit session (`/mcp/:id`), so a
// Codex session can call the cockpit's ask_session tool (see cockpit-mcp.js).
// Outside /api/, so the operator token doesn't apply; the session's own bearer
// token gates it instead, the same credential the session's other routes use.
import * as registry from '../session-registry.js';
import { handleMcpMessage, rpcError, safeRpcId } from '../cockpit-mcp.js';
import { readJsonBody, respondJson, extractToken, InvalidJsonError, BodyTooLargeError } from '../http-utils.js';

export function registerMcpRoutes(router, { handleMessage = handleMcpMessage } = {}) {
  router.any('/mcp/:id', async (req, res, url, { id }) => {
    if (!registry.get(id) || !registry.checkToken(id, extractToken(req, url))) {
      return respondJson(res, 401, { error: 'invalid or missing session token' });
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST' });
      return res.end();
    }
    // A tool call like ask_session blocks for a whole turn of another session.
    // If the caller drops the connection first (Codex interrupted, tool
    // timeout), abort so the session is not left flagged as waiting forever.
    const aborter = new AbortController();
    res.on?.('close', () => { if (!res.writableEnded) aborter.abort(); });
    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        return respondJson(res, 413, rpcError(null, -32600, err.message));
      }
      if (err instanceof InvalidJsonError) {
        return respondJson(res, 400, rpcError(null, err.parseError ? -32700 : -32600, err.message));
      }
      console.error('mcp body error:', err);
      if (!res.headersSent && !res.writableEnded) {
        return respondJson(res, 500, rpcError(null, -32603, 'internal error'));
      }
      return;
    }
    const requestId = safeRpcId(body?.id);
    try {
      const response = await handleMessage(registry.peersFor(id), body, { signal: aborter.signal });
      if (response === null) {
        res.writeHead(202);
        return res.end();
      }
      return respondJson(res, 200, response);
    } catch (err) {
      console.error('mcp request error:', err);
      if (!res.headersSent && !res.writableEnded) {
        return respondJson(res, 500, rpcError(requestId, -32603, 'internal error'));
      }
    }
  });
}
