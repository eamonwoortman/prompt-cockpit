// Read-only transcript routes (live or past session, either provider) plus
// the past-session rename route that has no live registry row to key off.
// Split out of server.js unchanged (behavior-wise) into its own route module.
import { messagesToMarkdown } from '../transcript-markdown.js';
import { setSessionTitle } from '../session-titles.js';
import { isValidCwd } from '../session-launcher.js';
import { respondJson, readJsonBody, InvalidJsonError } from '../http-utils.js';
import { findSubagentTranscript, readSubagentTranscript } from '../agent-transcript.js';
import { parseProvider, resolveProviderSubscription } from '../provider-registry.js';
import { resolveClaudeSubscription } from '../claude-subscriptions.js';
import { isSafeSessionId } from '../safe-id.js';

export function registerHistoryRoutes(router) {
  router.get('/api/history/:id', async (req, res, url, { id }) => {
    // No per-session token like the live-session routes, since there's no
    // registry row for a session this process never started - Origin/Host
    // only, same as /api/resumable and /api/browse. isSafeSessionId is
    // checked once here per provider rather than relying on each
    // provider's own fetchHistory to validate `id`, since not all do.
    if (!isSafeSessionId(id)) return respondJson(res, 400, { error: 'invalid session id' });
    const cwd = url.searchParams.get('cwd') || process.cwd();
    if (!isValidCwd(cwd)) return respondJson(res, 400, { error: `not a directory: ${cwd}` });
    let provider;
    let account;
    try {
      provider = parseProvider(url.searchParams.get('provider'));
      account = resolveProviderSubscription(provider, url.searchParams.get('subscription'));
    } catch (err) {
      return respondJson(res, 400, { error: err.message });
    }
    try {
      const messages = await provider.fetchHistory(id, cwd, { subscription: account?.id });
      return respondJson(res, 200, { messages });
    } catch (err) {
      return respondJson(res, 404, { error: String(err.message || err) });
    }
  });

  router.get('/api/history/:id/markdown', async (req, res, url, { id }) => {
    // Same auth boundary and cwd/provider handling as the JSON route above -
    // this is that same read, just formatted for the "export .md" button
    // (app.js/history-pane.js) instead of the live stream renderer.
    if (!isSafeSessionId(id)) return respondJson(res, 400, { error: 'invalid session id' });
    const cwd = url.searchParams.get('cwd') || process.cwd();
    if (!isValidCwd(cwd)) return respondJson(res, 400, { error: `not a directory: ${cwd}` });
    let provider;
    let account;
    try {
      provider = parseProvider(url.searchParams.get('provider'));
      account = resolveProviderSubscription(provider, url.searchParams.get('subscription'));
    } catch (err) {
      return respondJson(res, 400, { error: err.message });
    }
    try {
      const messages = await provider.fetchHistory(id, cwd, { subscription: account?.id });
      const markdown = messagesToMarkdown(messages, {
        title: `Session transcript - ${id}`,
        cwd,
        sessionId: id,
        assistantLabel: provider.label,
      });
      res.writeHead(200, {
        'content-type': 'text/markdown; charset=utf-8',
        // isSafeSessionId above rejects path separators but not a stray `"`
        // that could break out of the quoted filename attribute - strip it
        // too rather than assume every id a provider mints is quote-free.
        'content-disposition': `attachment; filename="session-${id.replace(/"/g, '')}.md"`,
      });
      return res.end(markdown);
    } catch (err) {
      return respondJson(res, 404, { error: String(err.message || err) });
    }
  });

  router.get('/api/history/:id/agent/:toolUseId', async (req, res, url, { id, toolUseId }) => {
    // `id` here is the *parent* session's claudeSessionId, not this
    // cockpit's own registry id. No session token: a subagent transcript
    // on disk outlives the tab (and often the live row) that spawned it.
    let account;
    try { account = resolveClaudeSubscription(url.searchParams.get('subscription')); } catch (err) {
      return respondJson(res, 400, { error: err.message });
    }
    try {
      const found = await findSubagentTranscript(id, toolUseId, account.configDir);
      if (!found) return respondJson(res, 404, { error: 'no subagent transcript found for this tool call' });
      const { messages, mtimeMs } = await readSubagentTranscript(found.transcriptPath);
      return respondJson(res, 200, { meta: found.meta, messages, mtimeMs });
    } catch (err) {
      return respondJson(res, 404, { error: String(err.message || err) });
    }
  });

  router.post('/api/session-title', async (req, res) => {
    // Renames a *past* session from the resume list, where there's no live
    // registry row (and so no session token) to gate on - same Origin/Host-
    // only boundary as /api/history above. isValidCwd guards against an
    // arbitrary path being used to probe/write outside a real project.
    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      if (err instanceof InvalidJsonError) return respondJson(res, 400, { error: err.message });
      throw err;
    }
    const cwd = typeof body.cwd === 'string' ? body.cwd : '';
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
    if (!isValidCwd(cwd)) return respondJson(res, 400, { error: `not a directory: ${cwd}` });
    if (!sessionId || sessionId === '__proto__' || sessionId === 'constructor' || sessionId === 'prototype') {
      return respondJson(res, 400, { error: sessionId ? 'invalid sessionId' : 'sessionId is required' });
    }
    if (typeof body.title !== 'string') return respondJson(res, 400, { error: 'title must be a string' });
    try {
      await setSessionTitle(cwd, sessionId, body.title);
      return respondJson(res, 200, { title: (body.title || '').trim().slice(0, 120) || null });
    } catch (err) {
      return respondJson(res, 500, { error: String(err.message || err) });
    }
  });
}
