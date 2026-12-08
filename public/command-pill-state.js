// Pure and import-free so Node tests can load it; the browser shares it with command-pill.js.
function isKnown(name, known) {
  return Array.isArray(known) && known.some((c) => c && (c.name === name || (Array.isArray(c.aliases) && c.aliases.includes(name))));
}

export function pillState(value, known) {
  if (typeof value !== 'string' || value[0] !== '/') return null;
  const m = /^\/(\S+)(\s)/.exec(value);
  if (!m || !isKnown(m[1], known)) return null;
  return { name: m[1], end: m[0].length };
}

export function backspaceOverPill(value, caret, known) {
  const state = pillState(value, known);
  if (!state) return null;
  const nameEnd = 1 + state.name.length;
  if (caret !== nameEnd && caret !== state.end) return null;
  const rest = value.slice(nameEnd);
  const shortened = value.slice(0, nameEnd - 1);
  return { value: rest.trim() === '' ? shortened : shortened + rest, caret: nameEnd - 1 };
}
