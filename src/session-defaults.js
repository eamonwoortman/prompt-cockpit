// Per-cwd session defaults (thinking budget/display, auto-continue,
// per-provider effort, and the rate-limit chain choice + target) in `.claude/settings.local.json`, surviving a restart and
// shared across every tab on this cwd - unlike the in-memory registry
// row (forgets on close) or localStorage (one browser only). `model`
// isn't tracked: a fork always carries it forward via createSession.
import { readSettingsFile, updateSettingsFile } from './settings-file.js';

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const EMPTY_DEFAULTS = { maxThinkingTokens: null, thinkingDisplay: null, autoContinue: false, effort: null, effortByProvider: {}, rateLimitAction: 'none', chainList: [], chainOptions: null };

function sanitizeEffortByProvider(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const clean = {};
  for (const [key, value] of Object.entries(raw)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    if (typeof value === 'string' && value) clean[key] = value;
  }
  return clean;
}

export function getEffortDefault(defaults, providerId) {
  if (!defaults || typeof defaults !== 'object') return null;
  if (
    typeof providerId === 'string' &&
    !FORBIDDEN_KEYS.has(providerId) &&
    defaults.effortByProvider &&
    typeof defaults.effortByProvider === 'object' &&
    !Array.isArray(defaults.effortByProvider) &&
    Object.hasOwn(defaults.effortByProvider, providerId)
  ) {
    const scoped = defaults.effortByProvider[providerId];
    return typeof scoped === 'string' && scoped ? scoped : null;
  }
  return typeof defaults.effort === 'string' && defaults.effort ? defaults.effort : null;
}

export async function readSessionDefaults(cwd) {
  const settings = await readSettingsFile(cwd);
  const existing = settings.sessionDefaults && typeof settings.sessionDefaults === 'object' && !Array.isArray(settings.sessionDefaults)
    ? settings.sessionDefaults
    : {};
  return {
    ...EMPTY_DEFAULTS,
    ...existing,
    effortByProvider: sanitizeEffortByProvider(existing.effortByProvider),
  };
}

// `patch` is shallow-merged over what's already stored (with
// `effortByProvider` merged per provider key so updating one provider's
// effort does not clobber another's), so a caller that
// only changed one field doesn't accidentally reset the others.
// updateSettingsFile serializes this against concurrent writes to the
// shared settings file.
export async function setSessionDefaults(cwd, patch) {
  return updateSettingsFile(cwd, (settings) => {
    const existing = settings.sessionDefaults && typeof settings.sessionDefaults === 'object' && !Array.isArray(settings.sessionDefaults)
      ? settings.sessionDefaults
      : {};
    const mergedEffortByProvider = sanitizeEffortByProvider(existing.effortByProvider);
    if (patch?.effortByProvider && typeof patch.effortByProvider === 'object' && !Array.isArray(patch.effortByProvider)) {
      for (const [providerId, value] of Object.entries(patch.effortByProvider)) {
        if (FORBIDDEN_KEYS.has(providerId)) continue;
        if (value === null || value === '') {
          delete mergedEffortByProvider[providerId];
        } else if (typeof value === 'string') {
          mergedEffortByProvider[providerId] = value;
        }
      }
    }
    const merged = {
      ...EMPTY_DEFAULTS,
      ...existing,
      ...patch,
      effortByProvider: mergedEffortByProvider,
    };
    settings.sessionDefaults = merged;
    return merged;
  });
}
