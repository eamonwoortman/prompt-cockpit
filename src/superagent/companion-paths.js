// Where the Superpowers visual companion lives on this machine, for the
// `companion` field of a live card. Never throws: a missing plugin only means
// the worker gets `null`.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const SKILL_DIR = ['skills', 'brainstorming'];

async function exists(fsImpl, file) {
  try {
    await fsImpl.access(file);
    return true;
  } catch {
    return false;
  }
}

export async function companionPaths({ pluginsRoot = path.join(os.homedir(), '.claude', 'plugins'), fsImpl = fs } = {}) {
  try {
    const text = await fsImpl.readFile(path.join(pluginsRoot, 'installed_plugins.json'), 'utf8');
    const plugins = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text)?.plugins;
    if (plugins === null || typeof plugins !== 'object') return null;
    for (const [key, entries] of Object.entries(plugins)) {
      const at = key.lastIndexOf('@');
      if (at <= 0 || key.slice(0, at) !== 'superpowers' || !Array.isArray(entries)) continue;
      for (const entry of entries) {
        const installPath = entry?.installPath;
        if (typeof installPath !== 'string' || installPath === '') continue;
        const skill = path.join(installPath, ...SKILL_DIR);
        const scripts = path.join(skill, 'scripts');
        if (!(await exists(fsImpl, path.join(scripts, 'start-server.sh')))) continue;
        const companion = path.join(skill, 'visual-companion.md');
        return { guide: (await exists(fsImpl, companion)) ? companion : path.join(skill, 'SKILL.md'), scripts };
      }
    }
    return null;
  } catch {
    return null;
  }
}
