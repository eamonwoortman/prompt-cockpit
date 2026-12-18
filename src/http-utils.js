// Small request/response helpers shared by every route module - pulled out
// of server.js verbatim when it was split into src/router.js + src/routes/*
// so each route module doesn't need to import server.js itself (that would
// create a circular import, since server.js is what wires the route modules
// together).

// 1 MB is generous for this app's actual bodies (session config, chat
// text, file paths) - it exists to stop a runaway or malicious client
// from streaming an unbounded request into memory, not to constrain
// real usage. Exported so server.js's WebSocketServer can cap
// `maxPayload` at the same limit instead of leaving ws unbounded.
export const MAX_BODY_BYTES = 1024 * 1024;

export class BodyTooLargeError extends Error {
  constructor(message) {
    super(message);
    this.code = 'ERR_BODY_TOO_LARGE';
  }
}

export class InvalidJsonError extends Error {
  constructor(message = 'invalid JSON body', { parseError = false } = {}) {
    super(message);
    this.status = 400;
    this.statusCode = 400;
    this.parseError = Boolean(parseError);
  }
}

export function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    const cleanup = () => {
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('close', onClose);
    };

    const onData = (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        settled = true;
        chunks.length = 0;
        cleanup();
        // Let the stream drain without buffering and without destroying the
        // socket synchronously, so server.js can still write the 413 reply.
        if (typeof req.resume === 'function') req.resume();
        reject(new BodyTooLargeError(maxBytes === MAX_BODY_BYTES
          ? 'request body exceeds 1MB limit'
          : `request body too large (max ${maxBytes} bytes)`));
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      req.removeListener('error', onError);
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return reject(new InvalidJsonError('invalid JSON body', { parseError: true }));
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return reject(new InvalidJsonError('JSON body must be an object'));
      }
      resolve(parsed);
    };

    const onClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      req.removeListener('error', onError);
      reject(new Error('request closed before body completed'));
    };

    const onError = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      req.removeListener('error', onError);
      reject(err);
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('close', onClose);
    req.on('error', onError);
  });
}

export function respondJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

// `Authorization: Bearer <token>` is the primary path (what app.js sends);
// a `?token=` query param is accepted too, matching the ws upgrade's own
// convention, in case a future caller can't easily set headers.
export function extractToken(req, url) {
  const auth = req.headers.authorization;
  if (auth && auth.startsWith('Bearer ')) return auth.slice('Bearer '.length);
  return url.searchParams.get('token');
}
