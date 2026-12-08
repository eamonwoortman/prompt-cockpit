import { commandOf } from '/command-markup.js';
import { pillState, backspaceOverPill } from '/command-pill-state.js';

export { pillState, backspaceOverPill };

export function renderCommandText(el, text, known = null) {
  const cmd = commandOf(text, known);
  if (!cmd) {
    el.textContent = text;
    return false;
  }
  el.textContent = '';
  const pill = document.createElement('span');
  pill.className = 'cmd-pill';
  pill.textContent = `/${cmd.name}`;
  el.appendChild(pill);
  if (cmd.args) el.appendChild(document.createTextNode(` ${cmd.args}`));
  return true;
}
