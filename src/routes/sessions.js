// Session lifecycle routes: list/create/get/delete a live session, plus the
// resumable-sessions list for the launcher. Split out of server.js unchanged
// (behavior-wise) into its own route module.
import * as registry from '../session-registry.js';
import { isValidCwd } from '../session-launcher.js';
import { getSessionTitle, attachTitles, readSessionTitles } from '../session-titles.js';
import { isSafeGrokArg } from '../grok-acp.js';
import { readSessionDefaults } from '../session-defaults.js';
import { respondJson, readJsonBody, extractToken } from '../http-utils.js';
import { parseProvider } from '../provider-registry.js';

// Applies this cwd's persisted thinking-budget/auto-continue defaults
// (session-defaults.js) to a freshly created row - both the plain "new
// session" path below and the fork path in session-actions.js's rewind
// route go through this, so a forked session inherits the same defaults a
// brand-new session in the same cwd would, instead of the fork route
// hand-carrying the origin session's live values (the B6 workaround this
// replaces). Routes through the same registry setters a user's own toggle
// would, so it broadcasts and re-persists identically - redundant but
// harmless when the value being applied is already what's on disk.
// `defaults`, when passed, overrides the cwd-level persisted lookup - the
// rewind/fork route passes the origin row's own live values here instead,
// since two sessions sharing a cwd means the persisted session-defaults.js
// store reflects whichever of them wrote most recently, not necessarily the
// one actually being forked. Reading that shared store for a fork used to
// silently apply session B's thinking budget/auto-continue to a fork of
// session A whenever B was the last writer for their shared cwd.
export async function seedSessionDefaults(row, defaults) {
  const d = defaults || (await readSessionDefaults(row.cwd).catch(() => null));
  if (!d) return;
  if (d.maxThinkingTokens != null || d.thinkingDisplay != null) {
    await registry.setMaxThinkingTokens(row.id, d.maxThinkingTokens, d.thinkingDisplay).catch(() => {});
  }
  if (d.autoContinue) {
    await registry.setAutoContinue(row.id, true).catch(() => {});
  }
}

// The 403 body for any change to a superagent worker's session; shared with
// session-actions.js's gate.
export const WATCH_ONLY_REFUSAL = Object.freeze({ error: 'superagent worker sessions are watch only', code: 'ERR_WATCH_ONLY' });

// `isSupervisorOwned(sessionId) => boolean` (auto-pilot or superagent) and
// `sessionPolicy(sessionId) => 'live' | 'watch-only' | 'normal'` (a superagent
// worker is one of the first two) are supplied by server.js. Optional so the
// route module stays importable (and testable) without a supervisor; absent,
// attach-token refuses everything and every session is normal.
export function registerSessionRoutes(router, { isSupervisorOwned, sessionPolicy = () => 'normal' } = {}) {
  const capabilities = (id) => {
    const policy = sessionPolicy(id);
    return { watchOnly: policy === 'watch-only', live: policy === 'live' };
  };

  router.get('/api/resumable', async (req, res, url) => {
    let provider;
    try {
      provider = parseProvider(url.searchParams.get('provider'));
    } catch (err) {
      return respondJson(res, 400, { error: err.message });
    }
    let sessions;
    try {
      sessions = await provider.listResumableSessions();
    } catch (err) {
      return respondJson(res, 500, { error: String(err.message || err) });
    }
    // Joins in any durable title (session-titles.js) a past session was
    // given from the resume list or a prior tab - one settings.local.json
    // read per distinct cwd (capped at listResumableSessions' own 30-session
    // limit, so at most a handful), not one per session. Best-effort: a
    // failed read for one cwd just leaves that cwd's sessions untitled
    // rather than 500ing the whole list.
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
    const body = await readJsonBody(req);
    const cwd = typeof body.cwd === 'string' ? body.cwd : process.cwd();
    if (!isValidCwd(cwd)) {
      return respondJson(res, 400, { error: `not a directory: ${cwd}` });
    }
    // Best-effort: a resume id that turns out to be stale/unreadable
    // shouldn't block starting the session - query() itself is the
    // authority on whether resume actually works, this is just the
    // transcript backfill for the client's initial view.
    let provider;
    try {
      provider = parseProvider(body.provider);
    } catch (err) {
      return respondJson(res, 400, { error: err.message });
    }
    const history = body.resume
      ? await provider.fetchHistory(body.resume, cwd).catch(() => null)
      : null;
    const model = typeof body.model === 'string' && body.model ? body.model : undefined;
    if (model && !isSafeGrokArg(model)) {
      return respondJson(res, 400, { error: `invalid model: ${model}` });
    }
    // A resume carries forward whatever durable title (session-titles.js)
    // this transcript was given, so the header label/tab title show it
    // immediately instead of waiting on a rename. body.name always wins
    // when given (currently no client path sends it, but the field exists
    // on createSession - see session-registry.js).
    const name = body.name || (body.resume ? await getSessionTitle(cwd, body.resume).catch(() => null) : null);
    // Cross-session delegation addresses sessions by name
    // within a cwd, so names must be unique there. This is a fast-fail only
    // - it avoids wasting the effort validation/history fetch on a request
    // that's doomed anyway - NOT the authoritative check: two concurrent
    // requests for the same name could both pass this one (it runs before
    // createSession, with nothing stopping a second request's own check
    // from also running before either has created a row). createSession
    // itself is what actually prevents the collision (session-registry.js -
    // no `await` between its own check and the row being added), caught
    // below via err.code.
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
      // 2026-08-24 review fix: effort must be a createSession param (unlike
      // thinking/auto-continue, there's no post-creation setter for a
      // brand-new session to seed from below) - so unlike those, it has to
      // be resolved from the persisted default HERE, before createSession,
      // not via seedSessionDefaults() after. Applied the same regardless of
      // resume, matching seedSessionDefaults' own unconditional behavior
      // below - a genuine fork instead carries row.effort forward directly
      // (session-actions.js's rewind route), bypassing this branch entirely
      // since it never goes through this create-a-new-row route at all.
      const persisted = await readSessionDefaults(cwd).catch(() => null);
      // `provider` is the resolved provider object here (parseProvider's
      // return, see the branch above), not a string - matches line 115's
      // own `provider.efforts` access. A stray `provider === 'grok'` string
      // check merged in from the pre-refactor branch would always be false
      // here and silently fall back to CLAUDE_EFFORTS for a Grok session.
      if (persisted?.effort && provider.efforts.includes(persisted.effort)) effort = persisted.effort;
    }
    let row;
    try {
      row = registry.createSession({ cwd, resume: body.resume, name, model, provider: provider.id, effort, history });
    } catch (err) {
      if (err.code === 'ERR_NAME_TAKEN') return respondJson(res, 409, { error: err.message });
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
  // Scoped to supervisor-owned (auto-pilot or superagent) sessions. Being
  // straight about why: this is not a real trust boundary, since anyone
  // holding the operator token can already create sessions and read
  // everything - per-session tokens are defense-in-depth against a leaked
  // session *id*. Restricting it is least-privilege housekeeping costing one
  // `if`.
  router.get('/api/sessions/:id/attach-token', async (req, res, url, { id }) => {
    const row = registry.get(id);
    // The `(attach-token)` tag is load-bearing for the regression test above:
    // session-actions.js's catch-all answers an unknown session with the
    // byte-identical `unknown session: <id>`, so without a distinguishing
    // marker there is no way to tell from a response whether this handler ran
    // at all or the catch-all shadowed it.
    if (!row) return respondJson(res, 404, { error: `unknown session: ${id} (attach-token)` });
    if (!isSupervisorOwned || !isSupervisorOwned(id)) {
      return respondJson(res, 403, { error: 'attach-token is only available for auto-pilot and superagent sessions' });
    }
    return respondJson(res, 200, { id: row.id, token: row.token, ...capabilities(id) });
  });
}
