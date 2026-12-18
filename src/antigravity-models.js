// Dynamic model discovery via `agy models`.
// Groups effort-suffixed variants (e.g. `gemini-4-neon-high` / `Gemini 4 Neon (High)`)
// into base model entries matching `session/new` `configOptions[id="model"]`,
// preserving each model's exact `supportedEfforts`.
import { runAntigravityCommand } from './antigravity-cli.js';

const EFFORT_SUFFIX_RE = /^(.+)-(low|medium|high|xhigh)$/;
const LABEL_SUFFIX_RE = /\s+\((Low|Medium|High|XHigh)\)$/i;
const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh'];

export function parseAntigravityModels(stdout) {
  const byBase = new Map();
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const tab = line.indexOf('\t');
    const rawId = (tab >= 0 ? line.slice(0, tab) : line).trim();
    const rawLabel = (tab >= 0 ? line.slice(tab + 1) : rawId).trim();
    if (!rawId) continue;

    const idMatch = rawId.match(EFFORT_SUFFIX_RE);
    const labelMatch = rawLabel.match(LABEL_SUFFIX_RE);
    if (idMatch && labelMatch && idMatch[2].toLowerCase() === labelMatch[1].toLowerCase()) {
      const baseId = idMatch[1];
      const effort = idMatch[2].toLowerCase();
      const baseLabel = rawLabel.slice(0, labelMatch.index).trim() || baseId;
      let entry = byBase.get(baseId);
      if (!entry) {
        entry = {
          value: baseId,
          displayName: baseLabel,
          description: '',
          resolvedModel: baseId,
          supportedEfforts: [],
        };
        byBase.set(baseId, entry);
      } else if (!Array.isArray(entry.supportedEfforts)) {
        entry.supportedEfforts = [];
      }
      if (!entry.supportedEfforts.includes(effort)) entry.supportedEfforts.push(effort);
    } else if (!byBase.has(rawId)) {
      byBase.set(rawId, {
        value: rawId,
        displayName: rawLabel || rawId,
        description: '',
        resolvedModel: rawId,
        supportedEfforts: null,
      });
    }
  }

  for (const entry of byBase.values()) {
    if (Array.isArray(entry.supportedEfforts)) {
      entry.supportedEfforts.sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b));
    }
  }
  return [...byBase.values()];
}

export async function listAntigravityModels({ runCommand = runAntigravityCommand } = {}) {
  const stdout = await runCommand(['models']);
  return parseAntigravityModels(stdout);
}
