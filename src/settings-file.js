// Shared read/write for a project's `.claude/settings.local.json` - the
// personal, gitignored-by-convention override file (per the SDK's own
// settings-precedence note: user < project < local < flag < policy).
// plugin-settings.js and session-defaults.js both store their own top-level
// key in this same file rather than each opening/parsing it independently,
// so a concurrent write from one doesn't clobber a concurrent write from the
// other and every other key already in the file (hooks, permissions,
// whatever the user has in there) always round-trips untouched.
//
// The atomic write and the per-path serialized read-modify-write queue live
// in json-store.js, shared with cockpit's own files under ~/.prompt-cockpit.
// This module keeps the cwd -> settings-path knowledge and the stricter
// checked read a project's settings file gets.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeJsonAtomic, withPathLock, replaceFileAtomic, writeQueueKey } from './json-store.js';

// server-settings.js and chain-log.js import these from here.
export { replaceFileAtomic, writeQueueKey };

export function settingsPath(cwd) {
  return path.join(cwd, '.claude', 'settings.local.json');
}

// Lenient about content (a corrupt file reads as {}), not about access: a
// read error other than ENOENT is thrown, never read as an empty file.
export async function readSettingsFile(cwd) {
  const { settings } = await readJsonSettingsChecked(settingsPath(cwd));
  return settings;
}

// Like readSettingsFile, but tells "missing" (fine to treat as {}) from
// "corrupt" (must not be overwritten with {}, destroying content recoverable
// by hand). A root that is not a plain object counts as corrupt, and a read
// error other than ENOENT (EISDIR, EACCES) is thrown rather than read as empty.
export async function readJsonSettingsChecked(filePath) {
  let raw;
  try {
    raw = await readFile(filePath, 'utf-8');
  } catch (err) {
    if (err?.code === 'ENOENT') return { settings: {}, corrupt: false };
    throw err;
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { settings: {}, corrupt: true };
    }
    return { settings: parsed, corrupt: false };
  } catch {
    return { settings: {}, corrupt: true };
  }
}

// `mutator(settings)` may mutate the freshly read settings in place and/or
// return a value, which is this function's return value. The read, mutate and
// write all hold the settings file's queue slot (json-store.js), so a plugin
// toggle and a thinking-budget change for one project queue up behind each
// other. The file is written owner-only (0o600).
export async function updateSettingsFile(cwd, mutator) {
  const filePath = settingsPath(cwd);
  return withPathLock(filePath, async () => {
    const { settings, corrupt } = await readJsonSettingsChecked(filePath);
    if (corrupt) {
      throw new Error(`${filePath} contains invalid JSON - refusing to overwrite it. Fix or remove the file by hand, then retry.`);
    }
    const result = await mutator(settings);
    await writeJsonAtomic(filePath, settings, { mode: 0o600 });
    return result;
  });
}
