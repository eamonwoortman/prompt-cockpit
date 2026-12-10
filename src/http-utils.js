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

// A caller-supplied `maxBytes` (a route expecting larger bodies) drains an
// oversized request rather than destroying it, so the caller can still answer
// on the same connection; the default cap destroys the request.
export async function readJsonBody(req, { maxBytes } = {}) {
  const limit = maxBytes ?? MAX_BODY_BYTES;
  const chunks = [];
  let total = 0;
  let tooLarge = false;
  for await (const chunk of req) {
    if (tooLarge) continue;
    total += chunk.length;
    if (total > limit) {
      if (maxBytes == null) {
        req.destroy();
        throw new BodyTooLargeError('request body exceeds 1MB limit');
      }
      tooLarge = true;
      chunks.length = 0;
      continue;
    }
    chunks.push(chunk);
  }
  if (tooLarge) throw new BodyTooLargeError(`request body too large (max ${maxBytes} bytes)`);
  if (chunks.length === 0) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    // A syntactically valid but non-object JSON body (`null`, `42`, `"x"`, an
    // array) used to come back verbatim, and every route dereferences a field
    // straight off this return value with no guard of its own (e.g.
    // routes/sessions.js's `body.cwd`, routes/autopilot.js's
    // validateAgainstProviders) - so a literal `null` body 500'd as a
    // TypeError instead of 400ing like every other malformed body. Folding
    // the guard in here, next to the JSON.parse that already special-cases
    // failure, makes it safe everywhere at once instead of one call site at
    // a time.
    //
    // Invariant this creates: every caller gets back a plain object or {},
    // never a list or a scalar. A route whose body is legitimately an array
    // or a bare value cannot use this helper as-is - it would silently lose
    // that payload to the {} fallback - and needs its own parse instead.
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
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
