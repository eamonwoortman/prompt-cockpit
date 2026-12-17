// Checks on shell commands that sessions tend to get wrong. Each one either
// blocks with a reason ('block') or asks the operator ('ask'), and can be
// switched on or off for the whole server. These read command text, so scripts,
// aliases and shell variables can get past them.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  commandHasGit,
  commandHasGitPush,
  shellWords,
  skipCommandPrefixes,
  stripLeadingSubshell,
  stripTrailingUnmatchedParens,
  unwrapShellCommand,
} from './git-commit-guard.js';
import { readServerSettings, updateServerSettings } from './server-settings.js';

const LONG_SLEEP_SECONDS = 30;
const SEPARATORS = new Set(['&', '&&', '|', '||', ';']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'fish', 'cmd', 'powershell', 'pwsh']);
const INTERPRETER_NAMES = new Set(['python', 'python3', 'node', 'ruby', 'perl', 'bash', 'sh', 'zsh', 'pwsh', 'powershell']);
const INTERPRETERS = /(^|[|;&(]\s*)(?:(?:\S*[\\/])?(?:sudo|env|command|exec|nohup|time)\s+(?:[^\s;|&]+\s+)*)*(\S*[\\/])?(python3?|node|ruby|perl|bash|sh|zsh|pwsh|powershell)(\.exe)?\b/i;
const HEREDOC_OPENER = /^<<-?(?!<)\s*(?:'([A-Za-z_]\w*)'|"([A-Za-z_]\w*)"|([A-Za-z_]\w*))/;

function findUnquotedHeredoc(line, state) {
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    const mode = state.quote;
    if (mode === 'single') {
      if (ch === "'") state.quote = null;
      continue;
    }
    if (mode === 'ansi') {
      if (ch === "'") state.quote = null;
      else if (ch === '\\' && i + 1 < line.length) i += 1;
      continue;
    }
    if (mode === 'double') {
      if (ch === '"') {
        state.quote = null;
      } else if (ch === '\\' && i + 1 < line.length) {
        i += 1;
      } else if (ch === '`' && i + 1 < line.length && /["`]/.test(line[i + 1])) {
        i += 1;
      } else if (ch === '$' && line[i + 1] === '(') {
        state.stack.push('double');
        state.quote = null;
        i += 1;
      }
      continue;
    }
    if (ch === '#' && (i === 0 || /[\s;|&(]/.test(line[i - 1]))) {
      return null;
    }
    if (ch === '$' && line[i + 1] === "'") {
      state.quote = 'ansi';
      i += 1;
    } else if (ch === '$' && line[i + 1] === '(') {
      state.stack.push(null);
      i += 1;
    } else if (ch === '(') {
      if (state.stack.length) state.stack.push(null);
    } else if (ch === ')') {
      if (state.stack.length) state.quote = state.stack.pop();
    } else if (ch === "'" || ch === '"') {
      state.quote = ch === "'" ? 'single' : 'double';
    } else if (ch === '\\' && i + 1 < line.length) {
      i += 1;
    } else if (ch === '`' && i + 1 < line.length && /["'`]/.test(line[i + 1])) {
      i += 1;
    } else if (ch === '<' && line[i + 1] === '<' && line[i - 1] !== '<') {
      const match = HEREDOC_OPENER.exec(line.slice(i));
      if (match) return match[1] || match[2] || match[3];
    }
  }
  return null;
}

// Heredoc bodies are data, not commands. Returns the command without them and
// the lines that opened one.
function splitHeredocs(command) {
  const kept = [];
  const openers = [];
  const state = { quote: null, stack: [] };
  let delimiter = null;
  for (const line of command.split(/\r?\n/)) {
    if (delimiter) {
      if (line.trim() === delimiter) delimiter = null;
      continue;
    }
    kept.push(line);
    const opener = findUnquotedHeredoc(line, state);
    if (opener) {
      delimiter = opener;
      openers.push(line);
    }
  }
  return { text: kept.join('\n'), openers };
}

// One entry per simple command: program name and arguments.
function invocations(command, depth = 0, { background = false } = {}) {
  const words = shellWords(command, { preserveOperators: true });
  if (!words || depth > 3) return [];
  const found = [];
  let segment = [];
  for (const word of [...words, ';']) {
    if (!SEPARATORS.has(word)) {
      segment.push(word);
      continue;
    }
    const callBackground = background || word === '&';
    const i = skipCommandPrefixes(segment, 0);
    const rawName = stripTrailingUnmatchedParens(stripLeadingSubshell(segment[i] || ''));
    const name = rawName.split(/[\\/]/).pop().replace(/\.exe$/i, '').toLowerCase();
    const args = segment.slice(i + 1).map(stripTrailingUnmatchedParens).filter(Boolean);
    segment = [];
    if (!name) continue;
    found.push({ name, args, background: callBackground });
    if (SHELLS.has(name)) {
      const flag = args.findIndex((arg) => /^(-[a-z]*c|-command|-commandwithargs|\/c|\/k)$/i.test(arg));
      if (flag >= 0 && args[flag + 1]) {
        const inner = ['cmd', 'powershell', 'pwsh'].includes(name)
          ? args.slice(flag + 1).join(' ')
          : args[flag + 1];
        found.push(...invocations(inner, depth + 1, { background: callBackground }));
      }
    }
  }
  return found;
}

const runs = (parsed, predicate) => parsed.calls.some(predicate);
const git = (parsed, predicate) => commandHasGit(parsed.text, predicate);
const shortFlag = (args, letter) => args.some((arg) => new RegExp(`^-[a-zA-Z]*${letter}`).test(arg));

function editsInPlace({ name, args }) {
  let rest = args;
  if (name !== 'sed') {
    const at = args.indexOf('sed');
    if (at < 0 || !(name === 'xargs' || args[at - 1] === '-exec')) return false;
    rest = args.slice(at + 1);
  }
  return rest.some((arg) => /^-[nErsz]*i/.test(arg) || arg.startsWith('--in-place'));
}

function heredocWrites(line) {
  const bare = line.replace(/<<-?\s*(['"]?)\w+\1/, '').replace(/"[^"]*"|'[^']*'/g, '""');
  return /(^|[^<>&\d=-])\d?>>?(?!&)\s*(?!\/dev\/null)\S/.test(bare)
    || /\btee\b|\bgit\s+apply\b|\bpatch\b/.test(bare)
    || invocations(bare).some((call) => INTERPRETER_NAMES.has(call.name))
    || INTERPRETERS.test(bare);
}

function discards(subcommand, args) {
  if (subcommand === 'reset') return args.includes('--hard');
  if (subcommand === 'checkout') return args.includes('--') || args.includes('.') || args.includes('--force') || args.includes('-f');
  if (subcommand === 'restore') return !args.includes('--staged') || args.includes('--worktree');
  if (subcommand === 'stash') return !['list', 'show', 'pop', 'apply', 'branch', 'create'].includes(args[0]);
  if (subcommand === 'clean') {
    return (shortFlag(args, 'f') || args.includes('--force')) && !shortFlag(args, 'n') && !args.includes('--dry-run');
  }
  return false;
}

function killsByName({ name, args }) {
  if (name === 'pkill' || name === 'killall') return true;
  if (name === 'taskkill') return args.some((arg) => /^\/{1,2}im$/i.test(arg));
  return name === 'stop-process' && args.some((arg) => /^-(name|processname)$/i.test(arg));
}

function sleepsLong({ name, args }) {
  if (name !== 'sleep' && name !== 'start-sleep') return false;
  if (args.some((arg) => /^-m/i.test(arg))) return false; // Start-Sleep -Milliseconds
  return args.some((arg) => {
    const match = /^(\d+(?:\.\d+)?)([smhd]?)$/.exec(arg);
    return match && Number(match[1]) * ({ m: 60, h: 3600, d: 86400 }[match[2]] || 1) >= LONG_SLEEP_SECONDS;
  });
}

// find's starting points are everything before its first expression.
function scansDrive({ name, args }) {
  if (name !== 'find') return false;
  const paths = args.slice(args.findIndex((arg) => !/^-[HLP]$/.test(arg)));
  const end = paths.findIndex((arg) => /^[-(!]/.test(arg));
  return paths.slice(0, end < 0 ? paths.length : end).some((arg) => DRIVE_ROOT.test(arg));
}

const DRIVE_ROOT = /^(\/|\/[a-z]\/?|\/mnt\/[a-z]\/?|[a-z]:[\\/]*)$/i;

export const COMMAND_RULES = [
  {
    id: 'sed-in-place',
    help: 'Refuses sed -i and tells the session to use its Edit or Write tool, because in-place edits can silently damage a file.',
    label: 'Block sed -i file edits',
    action: 'block',
    reason: 'do not edit files with sed -i. Use the Edit or Write tool',
    matches: (parsed) => runs(parsed, editsInPlace),
  },
  {
    id: 'heredoc-write',
    help: 'Refuses heredocs that write a file or feed a script to an interpreter, where quoting often breaks. Heredocs that only pass text, such as a commit message, are allowed.',
    label: 'Block heredocs that write files or scripts',
    action: 'block',
    reason: 'do not write files or scripts with a heredoc. Use the Write tool, then run the file by path',
    matches: (parsed) => parsed.openers.some(heredocWrites),
  },
  {
    id: 'git-discard',
    help: 'Asks you before git reset --hard, checkout --, restore, stash or clean -f, and lists the uncommitted files at risk.',
    label: 'Ask before discarding git work',
    heading: 'Discard git work?',
    action: 'ask',
    reason: 'This command can throw away uncommitted work.',
    matches: (parsed) => git(parsed, discards),
  },
  {
    id: 'git-add-all',
    help: "Asks you before git add -A, --all or ., which can stage unrelated files or another session's work. Off by default.",
    label: 'Ask before git add -A / git add .',
    heading: 'Stage everything?',
    action: 'ask',
    defaultEnabled: false,
    reason: 'This stages every change, which can include another session\'s work.',
    matches: (parsed) => git(parsed, (sub, args) => sub === 'add'
      && args.some((arg) => ['-A', '--all', '.', ':/'].includes(arg))),
  },
  {
    id: 'kill-by-name',
    help: 'Asks you before pkill, killall, taskkill /IM or Stop-Process -Name, which can hit more processes than intended.',
    label: 'Ask before killing processes by name',
    heading: 'Kill processes by name?',
    action: 'ask',
    reason: 'Killing by name can take down your dev server or another build.',
    matches: (parsed) => runs(parsed, killsByName),
  },
  {
    id: 'force-push',
    help: 'Asks you before git push with -f, --force, --force-with-lease or a +branch, which can overwrite remote commits.',
    label: 'Ask before a force push',
    heading: 'Force push?',
    action: 'ask',
    reason: 'A force push can overwrite commits on the remote.',
    matches: (parsed) => git(parsed, (sub, args) => sub === 'push'
      && (shortFlag(args, 'f') || args.some((arg) => arg.startsWith('--force') || arg.startsWith('+')))),
  },
  {
    id: 'long-sleep',
    help: 'Refuses a foreground sleep of 30 seconds or more, which stalls the turn. Background sleeps are allowed.',
    label: `Block sleeps of ${LONG_SLEEP_SECONDS}s or more`,
    action: 'block',
    reason: 'do not block on a long sleep. Run the job in the background and wait for its notification',
    matches: (parsed) => !parsed.background && runs(parsed, (call) => !call.background && sleepsLong(call)),
  },
  {
    id: 'drive-scan',
    help: 'Refuses find starting at / or a drive root, which is very slow. Off by default.',
    label: 'Block searching a whole drive with find',
    action: 'block',
    defaultEnabled: false, // opt in: not every machine has a faster indexed search
    reason: 'do not search a whole drive with find. Search a specific folder instead',
    matches: (parsed) => runs(parsed, scansDrive),
  },
];

export function matchingRules(command, { background = false } = {}) {
  if (typeof command !== 'string') return [];
  // A bare drive root (C:\) would otherwise escape the space after it.
  const unwrapped = unwrapShellCommand(command).replace(/\b([a-z]):\\+(?=["']?(?:\s|$))/gi, '$1:/');
  const parsed = { ...splitHeredocs(unwrapped), background };
  parsed.calls = invocations(parsed.text);
  return COMMAND_RULES.filter((rule) => rule.matches(parsed));
}

async function disabledRules() {
  // Unreadable settings leave every check on.
  const settings = await readServerSettings().catch(() => ({}));
  return settings.commandRules || {};
}

// The operator's stored choice, else the rule's own default.
const isEnabled = (rule, stored) => stored[rule.id] ?? rule.defaultEnabled ?? true;

export async function listCommandRules() {
  const stored = await disabledRules();
  return COMMAND_RULES.map(({ id, label, help, action, defaultEnabled }) => ({ id, label, help, action, enabled: isEnabled({ id, defaultEnabled }, stored) }));
}

export async function setCommandRuleEnabled(id, enabled) {
  if (!COMMAND_RULES.some((rule) => rule.id === id)) throw new Error(`unknown command rule: ${id}`);
  await updateServerSettings((settings) => {
    settings.commandRules = { ...(settings.commandRules || {}), [id]: Boolean(enabled) };
  });
}

async function activeRules(command, options) {
  const matched = matchingRules(command, options);
  if (!matched.length) return matched;
  const stored = await disabledRules();
  return matched.filter((rule) => isEnabled(rule, stored));
}

// The denial text for a blocked command, or null.
export async function commandDenial(command, options) {
  const rule = (await activeRules(command, options)).find((r) => r.action === 'block');
  return rule ? `Blocked by Cockpit: ${rule.reason}.` : null;
}

async function uncommittedFiles(cwd) {
  try {
    const { stdout } = await promisify(execFile)('git', ['status', '--porcelain'], { cwd, timeout: 5000, windowsHide: true });
    const lines = stdout.split('\n').filter(Boolean);
    if (!lines.length) return '';
    const more = lines.length > 20 ? `\n... and ${lines.length - 20} more` : '';
    return `\nUncommitted in ${cwd}:\n${lines.slice(0, 20).join('\n')}${more}`;
  } catch {
    return '';
  }
}

// What to put in front of the operator before this command runs, or null.
// Covers the ordinary git push prompt as well, so one popup serves both.
export async function commandConfirmation(command, cwd, options) {
  const rules = await activeRules(command, options);
  if (rules.some((rule) => rule.action === 'block')) return null;
  const asks = rules.filter((rule) => rule.action === 'ask');
  if (asks.length) {
    const risk = asks.some((rule) => rule.id === 'git-discard') ? await uncommittedFiles(cwd) : '';
    return {
      toolName: 'CommandCheck',
      displayName: 'Command check',
      title: asks[0].heading,
      heading: asks[0].heading,
      message: `${asks.map((rule) => rule.reason).join(' ')}${risk}`,
      denial: `The operator blocked this command in Cockpit: ${asks[0].reason}`,
    };
  }
  if (!commandHasGitPush(command)) return null;
  return {
    toolName: 'GitPush',
    displayName: 'Git push',
    title: 'Review this Git push',
    heading: 'Confirm Git push',
    message: 'The AI wants to send commits to a remote repository. Review the command, then choose whether to allow this push.',
    denial: 'The Git push was blocked in Cockpit.',
  };
}
