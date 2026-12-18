// Best-effort Windows command guard. Keep the command recognizers here so
// their scope can be adjusted without changing provider integrations.
import path from 'node:path';
import { stat } from 'node:fs/promises';

export const ROOT_FOLDER_DENIAL = 'Never create a folder at the root of a drive. Use %TEMP% or a proper gitignored folder. If a root folder is necessary, ask the user to create it.';

const DYNAMIC_CHAR_RE = /[%$*?`]/;
const DIR_COMMAND_RE = /^(?:mkdir|md|new-item|ni)$/i;
const NEW_ITEM_RE = /^(?:new-item|ni)$/i;
const VALUE_OPTION_RE = /^-(?:value|credential|erroraction|ea|warningaction|wa|informationaction|ia|progressaction|errorvariable|ev|warningvariable|wv|informationvariable|iv|outvariable|ov|outbuffer|ob|pipelinevariable|pv)$/i;

function splitCommandSegments(command) {
  const segments = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      current += ch;
      if (quote === '"' && ch === '`' && i + 1 < command.length) {
        current += command[++i];
      } else if (quote === "'" && ch === "'" && command[i + 1] === "'") {
        current += command[++i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === ';' || ch === '&' || ch === '|' || ch === '\r' || ch === '\n') {
      if (current.trim()) segments.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) segments.push(current);
  return segments;
}

function tokenizeSegment(segment) {
  const tokens = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (quote) {
      if (quote === '"' && ch === '`' && i + 1 < segment.length) {
        current += ch + segment[++i];
      } else if (quote === "'" && ch === "'" && segment[i + 1] === "'") {
        current += ch + segment[++i];
      } else if (ch === quote) {
        quote = null;
        current += ch;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (current) tokens.push(current);
  return tokens;
}

function unquote(raw) {
  let out = '';
  let quote = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (quote === '"' && ch === '`' && i + 1 < raw.length) {
        out += raw[++i];
      } else if (quote === "'" && ch === "'" && raw[i + 1] === "'") {
        out += "'";
        i++;
      } else if (ch === quote) {
        quote = null;
      } else {
        out += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else {
      out += ch;
    }
  }
  return out;
}

function splitTargetValues(raw) {
  // Split PowerShell comma-separated path lists when quotes or edge commas are present.
  if (!/["']/.test(raw) && !/^,|,$/.test(raw)) return [raw];
  const parts = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      current += ch;
      if (quote === '"' && ch === '`' && i + 1 < raw.length) {
        current += raw[++i];
      } else if (quote === "'" && ch === "'" && raw[i + 1] === "'") {
        current += raw[++i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === ',') {
      if (current) parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  if (current) parts.push(current);
  return parts;
}

function collectTargetSpecs(args, isNewItem) {
  let itemType = null;
  const pathTargets = [];
  const nameTargets = [];
  const positionalTargets = [];

  for (let i = 0; i < args.length; i++) {
    const raw = args[i];
    const colonMatch = /^(-[a-z]+):(.*)$/i.exec(raw);
    const opt = colonMatch ? colonMatch[1] : raw;
    const inlineVal = colonMatch ? colonMatch[2] : '';

    if (/^-(?:itemtype|type)$/i.test(opt)) {
      const val = inlineVal || (i + 1 < args.length ? args[++i] : '');
      itemType = unquote(val);
      continue;
    }
    if (/^-path$/i.test(opt)) {
      let val = inlineVal || (i + 1 < args.length ? args[++i] : '');
      while (val) {
        for (const item of splitTargetValues(val)) pathTargets.push(item);
        if (!val.endsWith(',') || i + 1 >= args.length) break;
        val = args[++i];
      }
      continue;
    }
    if (/^-name$/i.test(opt)) {
      const val = inlineVal || (i + 1 < args.length ? args[++i] : '');
      if (val) nameTargets.push(val);
      continue;
    }
    if (colonMatch) continue;
    if (VALUE_OPTION_RE.test(raw)) {
      if (i + 1 < args.length && !args[i + 1].startsWith('-')) i++;
      continue;
    }
    if (/^[-/]/.test(raw)) continue;

    for (const item of splitTargetValues(raw)) positionalTargets.push(item);
  }

  if (isNewItem && !/^directory$/i.test(itemType || '')) return null;

  const specs = [];
  if (nameTargets.length > 0) {
    const baseTargets = pathTargets.length > 0 ? pathTargets : positionalTargets;
    if (baseTargets.length > 0) {
      for (const base of baseTargets) {
        for (const name of nameTargets) specs.push([base, name]);
      }
    } else {
      for (const name of nameTargets) specs.push([name]);
    }
  } else {
    for (const target of [...pathTargets, ...positionalTargets]) {
      specs.push([target]);
    }
  }
  return specs;
}

async function checkSpecs(specs, cwd, statPath) {
  for (const parts of specs) {
    if (parts.some((part) => DYNAMIC_CHAR_RE.test(part))) continue;
    const unquoted = parts.map(unquote);
    if (unquoted.every((part) => !part)) continue;
    const full = path.win32.resolve(cwd || '', ...unquoted);
    if (!/^[a-z]:\\/i.test(full)) continue;
    const root = path.win32.parse(full).root;
    const first = full.slice(root.length).split('\\')[0];
    if (!first) continue;
    const top = path.win32.join(root, first);
    try { if ((await statPath(top)).isDirectory()) continue; } catch { /* missing or inaccessible: deny */ }
    return ROOT_FOLDER_DENIAL;
  }
  return null;
}

async function checkSegment(segment, cwd, statPath, depth) {
  const tokens = tokenizeSegment(segment);
  if (tokens.length === 0) return null;

  let atCmdStart = true;
  let inOpenParen = false;
  for (let i = 0; i < tokens.length; i++) {
    const raw = tokens[i];
    if (raw === '{' || raw === '(') {
      atCmdStart = true;
      if (raw === '(') inOpenParen = true;
      continue;
    }
    if (raw === '}' || raw === ')') {
      atCmdStart = false;
      if (raw === ')') inOpenParen = false;
      continue;
    }
    if (!atCmdStart) continue;

    const hadOpenParen = inOpenParen || raw.startsWith('(');
    const cleanedCmd = raw.replace(/^[{(]+/, '');
    const cmdUnquoted = unquote(cleanedCmd);
    const baseExec = cmdUnquoted.split(/[\\/]/).pop().replace(/\.exe$/i, '').toLowerCase();

    let end = i + 1;
    while (end < tokens.length && tokens[end] !== '}' && tokens[end] !== ')') end++;
    let args = tokens.slice(i + 1, end);
    if (hadOpenParen && args.length > 0 && args[args.length - 1].endsWith(')')) {
      args = [...args.slice(0, -1), args[args.length - 1].slice(0, -1)];
    }

    if ((baseExec === 'cmd' || baseExec === 'powershell' || baseExec === 'pwsh') && depth < 3) {
      const flagRe = baseExec === 'cmd' ? /^\/[ck]$/i : /^-c(?:om(?:m(?:a(?:nd?)?)?)?)?$/i;
      const flagIdx = args.findIndex((arg) => flagRe.test(arg));
      if (flagIdx !== -1 && flagIdx + 1 < args.length) {
        const inner = args.length === flagIdx + 2
          ? unquote(args[flagIdx + 1])
          : args.slice(flagIdx + 1).join(' ');
        const denial = await checkCommand(inner, cwd, statPath, depth + 1);
        if (denial) return denial;
      }
    } else if (DIR_COMMAND_RE.test(cmdUnquoted)) {
      const specs = collectTargetSpecs(args, NEW_ITEM_RE.test(cmdUnquoted));
      if (specs) {
        const denial = await checkSpecs(specs, cwd, statPath);
        if (denial) return denial;
      }
    }

    atCmdStart = false;
  }
  return null;
}

async function checkCommand(command, cwd, statPath, depth) {
  if (depth > 3 || typeof command !== 'string') return null;
  for (const segment of splitCommandSegments(command)) {
    const denial = await checkSegment(segment, cwd, statPath, depth);
    if (denial) return denial;
  }
  return null;
}

export async function rootFolderGuard(command, cwd, { platform = process.platform, statPath = stat } = {}) {
  if (platform !== 'win32' || typeof command !== 'string') return null;
  // Recognize literal targets of common shell directory-creation commands.
  // Scripts, variables, aliases and commands not sent for approval can bypass it.
  return checkCommand(command, cwd, statPath, 0);
}
