// Poll-on-open, no pushed events: the server-wide git guard and per-project
// permission rules may have changed in another tab/session, while handshake
// trust is this tab's own session token.
export function initSessionControlsPanel({
  gitGuardModeEl,
  gitCommitMessageValidationEl,
  gitGuardErrorEl,
  getGitGuardMode,
  setGitGuardMode,
  handshakeStatusEl,
  handshakeInputEl,
  handshakeSaveBtnEl,
  handshakeErrorEl,
  getHandshakeStatus,
  saveHandshakeValue,
  permissionRulesListEl,
  getPermissionRules,
  revokePermissionRule,
}) {
  async function refreshGitGuardMode() {
    gitGuardErrorEl.hidden = true;
    const result = await getGitGuardMode();
    if (!result) return; // no session, or offline/blocked - select just keeps showing its last-known value
    gitGuardModeEl.value = result.mode;
    gitCommitMessageValidationEl.checked = Boolean(result.validateCommitMessage);
  }

  async function saveGitGuardSettings() {
    try {
      await setGitGuardMode({
        mode: gitGuardModeEl.value,
        validateCommitMessage: gitCommitMessageValidationEl.checked,
      });
      gitGuardErrorEl.hidden = true;
    } catch (err) {
      gitGuardErrorEl.textContent = `Couldn't save git commit guard setting: ${err.message || err}`;
      gitGuardErrorEl.hidden = false;
    }
  }

  gitGuardModeEl.addEventListener('change', saveGitGuardSettings);
  gitCommitMessageValidationEl.addEventListener('change', saveGitGuardSettings);

  async function refreshHandshakeStatus() {
    handshakeErrorEl.hidden = true;
    handshakeInputEl.value = '';
    const result = await getHandshakeStatus();
    if (!result) return;
    handshakeStatusEl.textContent = result.handshakeTrusted ? '✓ trusted' : '⚠ not trusted - paste the value below';
  }

  handshakeSaveBtnEl.addEventListener('click', async () => {
    const value = handshakeInputEl.value;
    try {
      const { trusted } = await saveHandshakeValue(value);
      handshakeStatusEl.textContent = trusted ? '✓ trusted' : '⚠ not trusted - value did not match';
      handshakeErrorEl.hidden = true;
    } catch (err) {
      handshakeErrorEl.textContent = `Couldn't save handshake value: ${err.message || err}`;
      handshakeErrorEl.hidden = false;
    }
  });

  let refreshGen = 0;

  async function refreshPermissionRulesList() {
    const myGen = ++refreshGen;
    const result = await getPermissionRules().catch(() => null); // offline/blocked - list just stays empty until the next open, not fatal
    if (myGen !== refreshGen) return;
    permissionRulesListEl.innerHTML = '';
    if (!result) return;
    for (const rule of result.allow || []) {
      const li = document.createElement('li');
      li.className = 'custom-folder-row'; // reuses the @-folder list's row/remove-button styling, same shape

      const label = document.createElement('span');
      label.className = 'cmd-name';
      label.textContent = rule;
      li.append(label);

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'custom-folder-remove';
      removeBtn.textContent = '−';
      removeBtn.title = `Revoke always-allow for ${rule}`;
      removeBtn.addEventListener('click', async () => {
        await revokePermissionRule(rule);
        refreshPermissionRulesList();
      });
      li.append(removeBtn);

      permissionRulesListEl.append(li);
    }
  }

  return { refreshGitGuardMode, refreshHandshakeStatus, refreshPermissionRulesList };
}
