const classes = (value) => String(value).split(/\s+/).filter(Boolean);

function make(tag, classNames) {
  const node = document.createElement(tag);
  for (const name of classes(classNames)) node.classList.add(name);
  return node;
}

export function createStageGroup({
  groupClass = '',
  headClass = '',
  toggleClass = '',
  toggleContent = [],
  headExtra = [],
  body = null,
  open = false,
  titles = null,
  toggleable = true,
  onToggle = () => {},
} = {}) {
  const group = make('div', `stage-group ${groupClass}`);
  const head = group.appendChild(make('div', `stage-head ${headClass}`));
  if (!toggleable) {
    head.append(...toggleContent, ...headExtra);
    return { group, head, toggle: null, setOpen() {} };
  }
  const toggle = head.appendChild(make('button', `stage-toggle ${toggleClass}`));
  toggle.type = 'button';
  toggle.append(...toggleContent);
  head.append(...headExtra);
  if (body) group.append(body);
  let current = false;
  const setOpen = (next) => {
    current = Boolean(next);
    if (body) body.hidden = !current;
    group.classList.toggle('open', current);
    toggle.setAttribute('aria-expanded', String(current));
    if (titles) toggle.title = current ? titles.open : titles.closed;
  };
  toggle.addEventListener('click', () => {
    setOpen(!current);
    onToggle(current);
  });
  setOpen(open);
  return { group, head, toggle, setOpen };
}
