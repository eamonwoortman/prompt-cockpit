export const CARD_MARKER = '# Superagent job card';

export function readJobCard(text) {
  if (typeof text !== 'string') return null;
  const at = text.indexOf(CARD_MARKER);
  if (at < 0) return null;
  const fence = /```json[ \t]*\r?\n([\s\S]*?)\r?\n```/.exec(text.slice(at + CARD_MARKER.length));
  if (!fence) return null;
  try {
    const card = JSON.parse(fence[1]);
    return card && typeof card === 'object' && !Array.isArray(card) ? card : null;
  } catch {
    return null;
  }
}
