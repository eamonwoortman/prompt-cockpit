// Settings modal's Plugins section. The provider decides whether a toggle is
// live or persisted for the next session; this panel only owns the shared
// list/toggle chrome.
import { initListPanel } from '/list-panel.js';

export function initPluginPanel({ listEl, reloadButton, warningEl, fetchPlugins, reloadPlugins, setPluginEnabled }) {
  let activeGen = 0;
  let pendingCount = 0;
  const errorCounts = new Map();

  const panel = initListPanel({
    listEl,
    fetchItems: async () => {
      const g = activeGen;
      const res = await fetchPlugins();
      if (Array.isArray(res)) {
        errorCounts.set(g, 0);
        return res;
      }
      errorCounts.set(g, res?.error_count || 0);
      return res?.plugins || [];
    },
    renderItem: renderPlugin,
    emptyMessage: 'No plugins loaded.',
    loadingMessage: 'Loading plugins…',
    errorPrefix: 'Could not load plugins',
  });

  function applyErrorWarning(errorCount) {
    if (!warningEl) return;
    if (errorCount) {
      warningEl.textContent = `${errorCount} plugin(s) failed to load - see terminal/logs for details.`;
      warningEl.hidden = false;
    } else {
      warningEl.hidden = true;
    }
  }

  if (reloadButton) {
    reloadButton.addEventListener('click', async () => {
      const myGen = ++activeGen;
      pendingCount++;
      reloadButton.disabled = true;
      reloadButton.textContent = 'Reloading…';
      try {
        const result = await reloadPlugins();
        if (myGen !== activeGen) return;
        panel.render(result.plugins || []);
        applyErrorWarning(result.error_count);
      } catch (err) {
        if (myGen !== activeGen) return;
        if (warningEl) {
          warningEl.textContent = `Could not reload plugins: ${err.message || err}`;
          warningEl.hidden = false;
        }
      } finally {
        if (--pendingCount === 0) {
          reloadButton.disabled = false;
          reloadButton.textContent = 'Reload plugins';
        }
      }
    });
  }

  async function refresh() {
    const myGen = ++activeGen;
    pendingCount++;
    if (reloadButton) reloadButton.disabled = true;
    if (warningEl) warningEl.hidden = true;
    try {
      await panel.refresh();
      if (myGen === activeGen) applyErrorWarning(errorCounts.get(myGen) || 0);
    } finally {
      errorCounts.delete(myGen);
      if (--pendingCount === 0 && reloadButton) {
        reloadButton.disabled = false;
        reloadButton.textContent = 'Reload plugins';
      }
    }
  }

  function renderPlugin(plugin) {
    const li = document.createElement('li');
    li.className = 'mcp-server-row';

    const top = document.createElement('div');
    top.className = 'mcp-server-top';

    const name = document.createElement('span');
    name.className = 'cmd-name';
    name.textContent = plugin.version ? `${plugin.name} v${plugin.version}` : plugin.name;

    const source = document.createElement('span');
    source.className = 'cmd-desc';
    source.textContent = plugin.source || 'local path';

    top.append(name, source);

    if (plugin.source && plugin.canToggle !== false) {
      const pluginKey = plugin.id || `${plugin.name}@${plugin.source}`;
      const toggle = document.createElement('input');
      toggle.type = 'checkbox';
      // Reflects the provider's reported enabled state. Providers that
      // require a restart can still show the new setting immediately.
      toggle.checked = plugin.enabled !== false;
      toggle.title = plugin.restartRequired
        ? 'Enable/disable this plugin (takes effect next session start)'
        : 'Enable/disable this plugin';
      toggle.addEventListener('change', async () => {
        toggle.disabled = true;
        try {
          await setPluginEnabled(pluginKey, toggle.checked);
          showNote(li, plugin.restartRequired
            ? 'Takes effect on next session start.'
            : 'Plugin setting saved.');
        } catch (err) {
          toggle.checked = !toggle.checked;
          showNote(li, `Could not save: ${err.message || err}`, true);
        } finally {
          toggle.disabled = false;
        }
      });
      top.prepend(toggle);
    }

    li.append(top);
    if (plugin.toggleDisabledReason) showNote(li, plugin.toggleDisabledReason, true);
    return li;
  }

  function showNote(li, message, isError = false) {
    const existing = li.querySelector('.mcp-error, .mcp-note');
    if (existing) existing.remove();
    const note = document.createElement('div');
    note.className = isError ? 'mcp-error' : 'mcp-note';
    note.textContent = message;
    li.append(note);
  }

  return { refresh };
}
