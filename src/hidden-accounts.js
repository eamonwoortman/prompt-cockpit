// Providers and accounts the user chose not to see, server-wide. Entries are
// a provider id ('grok') or 'provider:account' ('claude:mpg'). This only
// affects what is listed (launcher, plan usage, stats) - a hidden provider or
// account keeps working for sessions already running on it.
import { readFileSync, statSync } from 'node:fs';
import { readServerSettings, serverSettingsPath, updateServerSettings } from './server-settings.js';

const KEY = 'hiddenAccounts';
let hiddenCache = null; // { path, mtimeMs, size, hidden }

function clean(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((entry) => typeof entry === 'string' && entry))].sort();
}

// A broken settings file hides nothing rather than breaking the launcher.
export async function readHiddenAccounts() {
  const settings = await readServerSettings().catch(() => null);
  return clean(settings?.[KEY]);
}

function readHiddenSync() {
  const filePath = serverSettingsPath();
  let st;
  try {
    st = statSync(filePath);
  } catch {
    hiddenCache = null;
    return [];
  }
  if (hiddenCache && hiddenCache.path === filePath && hiddenCache.mtimeMs === st.mtimeMs && hiddenCache.size === st.size) {
    return hiddenCache.hidden;
  }
  let hidden = [];
  try {
    hidden = clean(JSON.parse(readFileSync(filePath, 'utf8'))?.[KEY]);
  } catch { /* missing or broken file hides nothing */ }
  hiddenCache = { path: filePath, mtimeMs: st.mtimeMs, size: st.size, hidden };
  return hidden;
}

// Synchronous for the session registry, which picks chain targets inline.
export function isHiddenTarget({ provider, subscription }) {
  const hidden = readHiddenSync();
  return hidden.includes(provider) || hidden.includes(`${provider}:${subscription || 'default'}`);
}

export async function setHiddenAccounts(value) {
  const hidden = clean(value);
  await updateServerSettings((settings) => { settings[KEY] = hidden; });
  hiddenCache = null;
  return hidden;
}

export function markHidden(details, hidden) {
  return details.map((detail) => {
    const subscriptions = detail.launch?.subscriptions;
    return {
      ...detail,
      ...(hidden.includes(detail.id) ? { hidden: true } : {}),
      ...(subscriptions ? {
        launch: {
          ...detail.launch,
          subscriptions: subscriptions.map((account) => (
            hidden.includes(`${detail.id}:${account.id}`) ? { ...account, hidden: true } : account
          )),
        },
      } : {}),
    };
  });
}

export function hasVisibleTarget(details, hidden) {
  return markHidden(details, hidden).some((detail) => !detail.hidden
    && (!detail.launch?.subscriptions?.length || detail.launch.subscriptions.some((account) => !account.hidden)));
}
