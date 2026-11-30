// The New job dialog's mode picker: three radio cards under a sliding
// highlight, ported from the "Inline icon cards" (compact-icon) variant of
// the sliding-radio-button prototype. Keyboard behaviour is the native
// radios'. Nothing here touches the DOM until createModePicker runs, so the
// pure helpers load in Node.

export const MODE_OPTIONS = [
  { value: 'automatic', icon: '↯', name: 'Automatic', text: 'Runs automatically. Asks only when blocked.' },
  { value: 'semi-automatic', icon: '◈', name: 'Semi-Automatic', text: 'Asks during creative stages like brainstorming and ideation.' },
  { value: 'guided', icon: '◎', name: 'Guided', text: 'Pauses after each stage for feedback.' },
];

const DEFAULT_MODE = 'automatic';
const SEMI_DISABLED_TITLE = 'This workflow has no creative stages';

export function pickAvailable(current, semiAllowed) {
  return current === 'semi-automatic' && !semiAllowed ? DEFAULT_MODE : current;
}

export function modeLabel(mode) {
  const option = MODE_OPTIONS.find((o) => o.value === mode);
  return option ? { icon: option.icon, name: option.name } : { icon: '', name: String(mode) };
}

function span(className, text) {
  const node = document.createElement('span');
  node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

export function createModePicker({ name, onChange = () => {} }) {
  const element = document.createElement('div');
  element.className = 'sa-mode-picker';
  element.setAttribute('role', 'radiogroup');
  element.setAttribute('aria-label', 'Mode');
  const slider = element.appendChild(span('slider'));
  slider.setAttribute('aria-hidden', 'true');
  const inputs = new Map();

  for (const option of MODE_OPTIONS) {
    const id = `${name}-${option.value}`;
    const label = element.appendChild(document.createElement('label'));
    label.className = 'option';
    const input = label.appendChild(document.createElement('input'));
    input.type = 'radio';
    input.name = name;
    input.value = option.value;
    input.defaultChecked = option.value === DEFAULT_MODE;
    input.checked = input.defaultChecked;
    input.setAttribute('aria-labelledby', `${id}-name`);
    input.setAttribute('aria-describedby', `${id}-text`);
    const content = label.appendChild(span('option-content'));
    content.appendChild(span('mode-icon', option.icon)).setAttribute('aria-hidden', 'true');
    const copy = content.appendChild(span('mode-copy'));
    copy.appendChild(span('mode-name', option.name)).id = `${id}-name`;
    copy.appendChild(span('description', option.text)).id = `${id}-text`;
    inputs.set(option.value, input);
  }

  const value = () => element.querySelector('input:checked')?.value ?? DEFAULT_MODE;

  // A closed dialog measures 0 wide: keep the last position, so reopening
  // does not slide in from the corner. The first real measure lands before
  // `ready` turns the transition on.
  function measure() {
    const option = inputs.get(value())?.closest('.option');
    if (!option?.offsetWidth) return;
    slider.style.setProperty('--x', `${option.offsetLeft}px`);
    slider.style.setProperty('--y', `${option.offsetTop}px`);
    slider.style.width = `${option.offsetWidth}px`;
    slider.style.height = `${option.offsetHeight}px`;
    if (!element.classList.contains('ready')) {
      void slider.offsetWidth;
      element.classList.add('ready');
    }
  }

  function setValue(mode) {
    (inputs.get(mode) ?? inputs.get(DEFAULT_MODE)).checked = true;
    measure();
  }

  function setSemiAllowed(allowed) {
    const semi = inputs.get('semi-automatic');
    const label = semi.closest('.option');
    semi.disabled = !allowed;
    label.classList.toggle('disabled', !allowed);
    for (const node of [label, semi]) {
      if (allowed) node.removeAttribute('title');
      else node.title = SEMI_DISABLED_TITLE;
    }
    const next = pickAvailable(value(), allowed);
    if (next !== value()) {
      setValue(next);
      onChange(next);
    }
  }

  element.addEventListener('change', () => {
    measure();
    onChange(value());
  });
  new ResizeObserver(measure).observe(element);

  return { element, value, setValue, setSemiAllowed, measure };
}
