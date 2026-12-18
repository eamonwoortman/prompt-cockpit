// Session lifecycle routes: list/create/get/delete a live session, plus the
// resumable-sessions list for the launcher. Split out of server.js unchanged
// (behavior-wise) into its own route module.
import * as registry from '../session-registry.js';
import { isValidCwd } from '../session-launcher.js';
import { getSessionTitle, attachTitles, readSessionTitles } from '../session-titles.js';
import { isSafeGrokArg } from '../grok-acp.js';
import { readSessionDefaults, getEffortDefault } from '../session-defaults.js';
import { isSafeSessionId } from '../safe-id.js';
import { respondJson, readJsonBody, extractToken, InvalidJsonError } from '../http-utils.js';
import { parseProvider, resolveProviderSubscription } from '../provider-registry.js';

// Applies this cwd's persisted thinking-budget/auto-continue defaults to
// a freshly created row - both the "new session" and fork paths go
// through this. `defaults`, when passed, overrides the cwd lookup - the
// fork route passes the origin row's own live values, since the
// persisted store reflects whichever same-cwd session wrote last.
export async function seedSessionDefaults(row, defaults) {
  const d = defaults || (await readSessionDefaults(row.cwd).catch(() => null));
  if (!d) return;
  if (d.maxThinkingTokens != null || d.thinkingDisplay != null) {
    await registry.setMaxThinkingTokens(row.id, d.maxThinkingTokens, d.thinkingDisplay).catch(() => {});
  }
  if (d.autoContinue) {
    await registry.setAutoContinue(row.id, true).catch(() => {});
  }
  // Chained sessions get the folder's policy too, so the chain can continue
  // down the list; the visited accounts (chainedFrom) keep it from looping.
  if ((d.rateLimitAction === 'ask' || d.rateLimitAction === 'chain') && Array.isArray(d.chainList) && d.chainList.length) {
    await registry.setChainPolicy(row.id, { rateLimitAction: d.rateLimitAction, chainList: d.chainList, chainOptions: d.chainOptions }).catch(() => {});
  }
}

// The 403 body for any change to a superagent worker's session; shared with
// session-actions.js's gate.
export const WATCH_ONLY_REFUSAL = Object.freeze({ error: 'superagent worker sessions are watch only', code: 'ERR_WATCH_ONLY' });

function parseTerminalCursor(raw) {
  if (raw === null) return undefined;
  if (!/^\d+$/.test(raw)) return Number.NaN;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : Number.NaN;
}

// `sessionPolicy(sessionId) => 'live' | 'watch-only' | 'normal'` (a superagent
// worker is one of the first two) is supplied by server.js. Optional so the
// route module stays importable (and testable) without a supervisor; absent,
// every session is normal. `isSupervisorOwned` is accepted but no longer used
// by attach-token.
export function registerSessionRoutes(router, { isSupervisorOwned, sessionPolicy = () => 'normal', createSession = registry.createSession } = {}) {
  const capabilities = (id) => {
    const policy = sessionPolicy(id);
    return { watchOnly: policy === 'watch-only', live: policy === 'live' };
  };

  router.get('/api/resumable', async (req, res, url) => {
    let provider;
    let account;
    try {
      provider = parseProvider(url.searchParams.get('provider'));
      account = resolveProviderSubscription(provider, url.searchParams.get('subscription'));
    } catch (err) {
      return respondJson(res, 400, { error: err.message });
    }
    let sessions;
    try {
      sessions = await provider.listResumableSessions(account ? { subscription: account.id } : undefined);
      if (account) sessions = sessions.map((session) => ({ ...session, subscription: account.id }));
    } catch (err) {
      return respondJson(res, 500, { error: String(err.message || err) });
    }
    // Joins in any durable title a past session was given, one settings
    // read per distinct cwd rather than per session. Best-effort: a failed
    // read for one cwd just leaves that cwd's sessions untitled instead of
    // 500ing the whole list.
    const distinctCwds = [...new Set(sessions.map((s) => s.cwd).filter(Boolean))];
    const titlesByCwd = new Map();
    await Promise.all(distinctCwds.map(async (cwd) => {
      titlesByCwd.set(cwd, await readSessionTitles(cwd).catch(() => ({})));
    }));
    return respondJson(res, 200, attachTitles(sessions, titlesByCwd));
  });

  router.get('/api/sessions', async (req, res) => {
    return respondJson(res, 200, registry.list());
  });

  router.post('/api/sessions', async (req, res) => {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      if (err instanceof InvalidJsonError) return respondJson(res, 400, { error: err.message });
      throw err;
    }
    if (body.name !== undefined && typeof body.name !== 'string') {
      return respondJson(res, 400, { error: 'name must be a string' });
    }
    if (body.resume !== undefined && (typeof body.resume !== 'string' || !isSafeSessionId(body.resume))) {
      return respondJson(res, 400, { error: 'invalid resume session id' });
    }
    const cwd = typeof body.cwd === 'string' ? body.cwd : process.cwd();
    if (!isValidCwd(cwd)) {
      return respondJson(res, 400, { error: `not a directory: ${cwd}` });
    }
    // Best-effort: a resume id that turns out to be stale/unreadable
    // shouldn't block starting the session - query() itself is the
    // authority on whether resume actually works, this is just the
    // transcript backfill for the client's initial view.
    let provider;
    let account;
    try {
      provider = parseProvider(body.provider);
      account = resolveProviderSubscription(provider, body.subscription);
    } catch (err) {
      return respondJson(res, 400, { error: err.message });
    }
    const history = body.resume
      ? await provider.fetchHistory(body.resume, cwd, { subscription: account?.id }).catch(() => null)
      : null;
    const model = typeof body.model === 'string' && body.model ? body.model : undefined;
    // isSafeGrokArg guards against shell/CLI-arg injection when a model
    // string gets spawned as a literal `grok` CLI flag (grok-acp.js)
    if (provider.id === 'grok' && model && !isSafeGrokArg(model)) {
      return respondJson(res, 400, { error: `invalid model: ${model}` });
    }
    // A resume carries forward whatever durable title (session-titles.js)
    // this transcript was given, so the header label/tab title show it
    // immediately instead of waiting on a rename. body.name always wins
    // when given (currently no client path sends it, but the field exists
    // on createSession - see session-registry.js).
    const name = body.name || (body.resume ? await getSessionTitle(cwd, body.resume).catch(() => null) : null);
    // Cross-session delegation addresses sessions by name within a cwd, so
    // names must be unique there. This is a fast-fail only - two
    // concurrent requests could both pass it before either creates a row.
    // createSession itself prevents the collision (no await between its
    // own check and the row being added), caught below via err.code.
    if (name && registry.findByName(cwd, name)) {
      return respondJson(res, 409, { error: `a session named "${name}" already exists in this project` });
    }
    let effort;
    if (typeof body.effort === 'string' && body.effort) {
      const validEfforts = provider.efforts;
      if (!validEfforts.includes(body.effort)) {
        return respondJson(res, 400, { error: `invalid effort: ${body.effort}` });
      }
      effort = body.effort;
    } else {
      // Unlike thinking/auto-continue, effort has no post-creation setter,
      // so it must be resolved from the persisted default here, before
      // createSession, rather than via seedSessionDefaults() after. A
      // genuine fork instead carries row.effort forward directly
      // (session-actions.js's rewind route), bypassing this branch.
      const persisted = await readSessionDefaults(cwd).catch(() => null);
      // `provider` is the resolved provider object here (parseProvider's
      // return, see the branch above), so look up effort by `provider.id`
      // (falling back to any legacy flat `effort` key on disk).
      const defaultEffort = getEffortDefault(persisted, provider.id);
      if (defaultEffort && provider.efforts.includes(defaultEffort)) effort = defaultEffort;
    }
    let row;
    try {
      row = createSession({ cwd, resume: body.resume, name, model, provider: provider.id, subscription: account?.id, effort, history, hideBuiltinPeerTools: body.hideBuiltinPeerTools !== false });
    } catch (err) {
      if (err.code === 'ERR_NAME_TAKEN') return respondJson(res, 409, { error: err.message });
      if (err.code === 'ERR_INVALID_SUBSCRIPTION') return respondJson(res, 400, { error: err.message });
      throw err;
    }
    await seedSessionDefaults(row); // thinking budget/auto-continue carried forward from this cwd's last-used values (session-defaults.js)
    return respondJson(res, 201, {
      id: row.id,
      token: row.token,
      cwd: row.cwd,
      state: row.state,
    });
  });

  router.get('/api/sessions/:id', async (req, res, url, { id }) => {
    // Reconnect: lets a reopened tab (app.js's localStorage-remembered
    // session) check whether the session it last had open is still live
    // before trying to rejoin it, rather than assuming and failing loudly
    // on the websocket upgrade instead.
    const row = registry.get(id);
    if (!row) return respondJson(res, 404, { error: `unknown session: ${id}` });
    if (!registry.checkToken(id, extractToken(req, url))) {
      return respondJson(res, 401, { error: 'invalid or missing session token' });
    }
    return respondJson(res, 200, { ...registry.toSummary(row), ...capabilities(id) });
  });

  router.get('/api/sessions/:id/terminal', async (req, res, url, { id }) => {
    res.setHeader('Cache-Control', 'no-store');
    const row = registry.get(id);
    if (!row) return respondJson(res, 404, { error: 'Session is closed' });
    if (!registry.checkToken(id, extractToken(req, url))) {
      return respondJson(res, 401, { error: 'invalid or missing session token' });
    }
    if (!row.terminalOutput) return respondJson(res, 404, { error: 'Terminal output is unavailable' });
    const after = parseTerminalCursor(url.searchParams.get('after'));
    const before = parseTerminalCursor(url.searchParams.get('before'));
    if (Number.isNaN(after) || Number.isNaN(before) || (after !== undefined && before !== undefined)) {
      return respondJson(res, 400, { error: 'Invalid terminal cursor' });
    }
    const page = await row.terminalOutput.read({ after, before });
    if (registry.get(id) !== row) return respondJson(res, 404, { error: 'Session is closed' });
    return respondJson(res, 200, page);
  });

  router.delete('/api/sessions/:id', async (req, res, url, { id }) => {
    const row = registry.get(id);
    if (!row) return respondJson(res, 404, { error: `unknown session: ${id}` });
    if (!registry.checkToken(id, extractToken(req, url))) {
      return respondJson(res, 401, { error: 'invalid or missing session token' });
    }
    if (sessionPolicy(id) !== 'normal') return respondJson(res, 403, WATCH_ONLY_REFUSAL);
    // Wired to the header's "Close session" button (app.js's closeSessionBtn)
    // - without this, every session's live query() process runs for the
    // cockpit process's whole lifetime, start or rewind, with no way to end
    // one early.
    registry.closeSession(id);
    return respondJson(res, 200, { closed: true });
  });

  // A supervisor's session is by definition one this tab is not attached to,
  // so the notification bell needs a way to hand a NEW tab that session's
  // bearer token. `window.open('/?session=<id>&token=<t>')` would put a
  // credential in a URL - the leak backlog.md:53 already flags for /ws - so
  // the bell opens `/?attach=<sessionId>` and the new tab fetches the token
  // from here.
  //
  // REGISTRATION-ORDER DEPENDENT. This only ever matches because
  // registerSessionRoutes runs before registerSessionActionRoutes's
  // `any('/api/sessions/:id/:action')` catch-all (src/server.js:32-35) and the
  // router's first match wins (src/router.js:45-47). Moving either
  // registration silently routes this into session-actions.js instead, which
  // has no 'attach-token' branch and would 404.
  //
  // Open to every live session, not only supervisor-owned ones: the home
  // page's "Running now" list opens `/?attach=<id>` for hand-driven sessions
  // too. Being straight about why this is safe: it is not a real trust
  // boundary, since anyone holding the operator token can already create
  // sessions and read everything - per-session tokens are defense-in-depth
  // against a leaked session *id*, and the Origin/Host checks still apply.
  router.get('/api/sessions/:id/attach-token', async (req, res, url, { id }) => {
    const row = registry.get(id);
    // The `(attach-token)` tag is load-bearing for the regression test above:
    // session-actions.js's catch-all answers an unknown session with the
    // byte-identical `unknown session: <id>`, so without a distinguishing
    // marker there is no way to tell from a response whether this handler ran
    // at all or the catch-all shadowed it.
    if (!row) return respondJson(res, 404, { error: `unknown session: ${id} (attach-token)` });
    return respondJson(res, 200, { id: row.id, token: row.token, ...capabilities(id) });
  });
}
