// Reads/writes the `enabledPlugins` map in a project's personal,
// gitignored `.claude/settings.local.json`. No live SDK call toggles a
// plugin at runtime (unlike MCP's toggleMcpServer), so this only takes
// effect the next time a session for this cwd starts/resumes. Only
// touches `enabledPlugins`; every other key round-trips untouched.
import { readSettingsFile, updateSettingsFile } from './settings-file.js';

const FORBIDDEN_PLUGIN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export class InvalidPluginKeyError extends Error {}

export function isValidPluginKey(pluginKey) {
  return typeof pluginKey === 'string' && pluginKey.trim().length > 0 && !FORBIDDEN_PLUGIN_KEYS.has(pluginKey);
}

function sanitizeEnabledPlugins(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const clean = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!FORBIDDEN_PLUGIN_KEYS.has(key)) {
      clean[key] = value;
    }
  }
  return clean;
}

export async function readEnabledPlugins(cwd) {
  const settings = await readSettingsFile(cwd);
  return sanitizeEnabledPlugins(settings.enabledPlugins);
}

// `pluginKey` is the `name@source` form the SDK's enabledPlugins
// setting expects; plugins without a `source` aren't toggleable here.
// Goes through updateSettingsFile so this write queues instead of
// racing a concurrent session-defaults write or another plugin toggle
// on the shared settings file.
export async function setPluginEnabled(cwd, pluginKey, enabled) {
  if (!isValidPluginKey(pluginKey)) {
    throw new InvalidPluginKeyError('invalid pluginKey');
  }
  return updateSettingsFile(cwd, (settings) => {
    settings.enabledPlugins = {
      ...sanitizeEnabledPlugins(settings.enabledPlugins),
      [pluginKey]: Boolean(enabled),
    };
    return settings.enabledPlugins;
  });
}
