// index.html's only module script. Picks the page before anything else runs,
// so the Superagent tab never evaluates app.js and its session bootstrap
// (rejoin, ?attach=, the launcher's resumable list) never fires there.
// ?home=1 (the header title link): forget this tab's active session so the
// launcher shows instead of rejoining, then strip the marker. Runs before
// either page module, so it covers the session page and the Superagent tab.
(function goHome() {
  const url = new URL(location.href);
  if (!url.searchParams.has('home')) return;
  try {
    sessionStorage.removeItem('cockpit:activeSession');
  } catch {
    // sessionStorage can throw; nothing else depends on it
  }
  url.searchParams.delete('home');
  history.replaceState(null, '', url);
})();

const view = new URL(location.href).searchParams.get('view');

if (view === 'superagent') {
  document.body.classList.add('view-superagent');
  const { initSuperagentView } = await import('/superagent-view.js');
  initSuperagentView();
} else {
  await import('/app.js');
}
