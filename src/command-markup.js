// Shared verbatim with the browser (SHARED_SRC_FILES in static-files.js): no imports.
const TAG = /<(command-name|command-message|command-args)>([\s\S]*?)<\/\1>/y;

export function parseCommandMarkup(text) {
  if (typeof text !== 'string') return null;
  const found = {};
  let pos = 0;
  const skipSpace = () => { while (pos < text.length && /\s/.test(text[pos])) pos++; };
  skipSpace();
  while (pos < text.length) {
    TAG.lastIndex = pos;
    const m = TAG.exec(text);
    if (!m || found[m[1]] !== undefined) return null;
    found[m[1]] = m[2];
    pos = TAG.lastIndex;
    skipSpace();
  }
  if (found['command-name'] === undefined) return null;
  const name = found['command-name'].trim().replace(/^\//, '');
  if (!name) return null;
  return { name, args: (found['command-args'] ?? '').trim() };
}

export function leadingCommand(text, known) {
  if (typeof text !== 'string' || !Array.isArray(known) || text[0] !== '/') return null;
  const m = /^\/(\S+)(?:\s|$)/.exec(text);
  if (!m) return null;
  const name = m[1];
  const hit = known.some((c) => c && (c.name === name || (Array.isArray(c.aliases) && c.aliases.includes(name))));
  if (!hit) return null;
  return { name, args: text.slice(m[0].length).trim() };
}

export function commandOf(text, known = null) {
  return parseCommandMarkup(text) ?? (known ? leadingCommand(text, known) : null);
}
