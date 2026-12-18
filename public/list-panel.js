// Shared load/render/error skeleton for a settings-modal panel that lists
// items fetched from the server (MCP servers, plugins): loading
// placeholder -> fetch -> render rows, or one error row on failure.
// Callers still own per-item rendering and any row-level actions
// (toggle, reconnect, ...); this only factors out list-level plumbing.
export function initListPanel({ listEl, fetchItems, renderItem, emptyMessage, loadingMessage, errorPrefix }) {
  let gen = 0;

  async function refresh() {
    const myGen = ++gen;
    listEl.innerHTML = '';
    const loading = document.createElement('li');
    loading.className = 'cmd-desc';
    loading.textContent = loadingMessage;
    listEl.append(loading);
    let items;
    try {
      items = await fetchItems();
    } catch (err) {
      if (myGen !== gen) return;
      listEl.innerHTML = '';
      const errLi = document.createElement('li');
      errLi.className = 'mcp-error';
      errLi.textContent = `${errorPrefix}: ${err.message || err}`;
      listEl.append(errLi);
      return;
    }
    if (myGen !== gen) return;
    render(items);
  }

  function render(items) {
    gen++;
    listEl.innerHTML = '';
    if (!items.length) {
      const li = document.createElement('li');
      li.className = 'cmd-desc';
      li.textContent = emptyMessage;
      listEl.append(li);
      return;
    }
    for (const item of items) {
      listEl.append(renderItem(item));
    }
  }

  return { refresh, render };
}
