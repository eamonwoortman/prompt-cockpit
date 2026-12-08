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

const nativeValue = typeof HTMLTextAreaElement !== 'undefined' ? Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value') : null;

// The textarea stays the real editor; the backdrop behind it repeats its text
// with the leading /command wrapped in a pill, everything else invisible.
export function initComposePill({ textarea, backdrop, getCommands, isPickerOpen }) {
  const known = () => (typeof getCommands === 'function' ? getCommands() : null);

  function refresh() {
    const value = textarea.value;
    const state = pillState(value, known());
    backdrop.textContent = '';
    if (state) {
      const pill = document.createElement('span');
      pill.className = 'compose-cmd-pill';
      pill.textContent = `/${state.name}`;
      backdrop.appendChild(pill);
      backdrop.appendChild(document.createTextNode(value.slice(1 + state.name.length)));
    } else {
      backdrop.textContent = value;
    }
    // A trailing newline would otherwise collapse and misalign the last line.
    backdrop.appendChild(document.createTextNode('\n'));
    backdrop.scrollTop = textarea.scrollTop;
  }

  // compose.js and the pickers assign .value directly, which fires no event.
  if (nativeValue) {
    Object.defineProperty(textarea, 'value', {
      configurable: true,
      get() { return nativeValue.get.call(this); },
      set(v) { nativeValue.set.call(this, v); refresh(); },
    });
  }

  textarea.addEventListener('input', refresh);
  textarea.addEventListener('scroll', () => { backdrop.scrollTop = textarea.scrollTop; });
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(() => { backdrop.scrollTop = textarea.scrollTop; }).observe(textarea);

  textarea.addEventListener('keydown', (event) => {
    if (event.key !== 'Backspace' || event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return;
    if (isPickerOpen && isPickerOpen()) return;
    if (textarea.selectionStart !== textarea.selectionEnd) return;
    const result = backspaceOverPill(textarea.value, textarea.selectionStart, known());
    if (!result) return;
    event.preventDefault();
    textarea.value = result.value;
    textarea.setSelectionRange(result.caret, result.caret);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });

  refresh();
  return { refresh };
}
