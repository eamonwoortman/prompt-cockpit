// Cockpit-wide commit guard. The setting lives under ~/.prompt-cockpit so
// every provider and project reads the same policy. The legacy per-project
// Claude setting is imported once when no server setting exists.
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { readSettingsFile } from './settings-file.js';
import { readServerSettings, updateServerSettings } from './server-settings.js';

// 'commit': only deny a `git commit`/`gh pr create`/`gh pr edit` invocation
//   whose command text also contains a guarded phrase - avoids blocking
//   unrelated commands that merely mention the phrase (grepping, editing a doc).
// 'all': deny any shell command whose text contains a guarded phrase.
// 'off': no attribution or commit-message check.
export const GIT_GUARD_MODES = ['commit', 'all', 'off'];
const DEFAULT_MODE = 'all';

export class InvalidGitGuardError extends Error {}

function normalizeGitGuardSettings(guard = {}) {
  return {
    mode: GIT_GUARD_MODES.includes(guard.mode) ? guard.mode : DEFAULT_MODE,
    validateCommitMessage: guard.validateCommitMessage === true,
  };
}

/**
 * Read the Cockpit-wide git guard settings from `~/.prompt-cockpit/settings.json`.
 * `legacyCwd` is only consulted once for migrating an older per-project
 * `.claude/settings.local.json` when no server-wide setting exists yet.
 */
export async function readGitGuardSettingsState(legacyCwd) {
  const settings = await readServerSettings();
  if (settings.gitCommitGuard) {
    return { ...normalizeGitGuardSettings(settings.gitCommitGuard), configured: true };
  }

  if (legacyCwd) {
    const legacySettings = await readSettingsFile(legacyCwd);
    if (legacySettings.gitCommitGuard) {
      const migrated = normalizeGitGuardSettings(legacySettings.gitCommitGuard);
      const saved = await updateServerSettings((current) => {
        current.gitCommitGuard ||= migrated;
        return current.gitCommitGuard;
      });
      return { ...normalizeGitGuardSettings(saved), configured: true };
    }
  }
  return { ...normalizeGitGuardSettings(), configured: false };
}

/**
 * Read the Cockpit-wide `{ mode, validateCommitMessage }` policy.
 * `legacyCwd` is only used for one-time legacy per-project import.
 */
export async function readGitGuardSettings(legacyCwd) {
  const { mode, validateCommitMessage } = await readGitGuardSettingsState(legacyCwd);
  return { mode, validateCommitMessage };
}

/**
 * Read the Cockpit-wide attribution guard mode.
 * `legacyCwd` is only used for one-time legacy per-project import.
 */
export async function readGitGuardMode(legacyCwd) {
  return (await readGitGuardSettings(legacyCwd)).mode;
}

/**
 * Persist the Cockpit-wide attribution guard `mode` in server settings.
 */
export async function setGitGuardMode(mode) {
  if (!GIT_GUARD_MODES.includes(mode)) throw new InvalidGitGuardError(`invalid gitCommitGuard mode: ${mode}`);
  return updateServerSettings((settings) => {
    settings.gitCommitGuard = normalizeGitGuardSettings({ ...(settings.gitCommitGuard || {}), mode });
    return settings.gitCommitGuard;
  });
}

/**
 * Persist the Cockpit-wide `{ mode, validateCommitMessage }` policy in server settings.
 */
export async function setGitGuardSettings({ mode, validateCommitMessage }) {
  if (!GIT_GUARD_MODES.includes(mode)) throw new InvalidGitGuardError(`invalid gitCommitGuard mode: ${mode}`);
  if (typeof validateCommitMessage !== 'boolean') throw new InvalidGitGuardError('validateCommitMessage must be a boolean');
  return updateServerSettings((settings) => {
    settings.gitCommitGuard = normalizeGitGuardSettings({
      ...(settings.gitCommitGuard || {}),
      mode,
      validateCommitMessage,
    });
    return settings.gitCommitGuard;
  });
}

/**
 * Validate and apply a partial or full update to the Cockpit-wide git guard settings.
 * Merges inside `updateServerSettings` so concurrent partial updates do not clobber
 * each other. `legacyCwd` is only used for one-time legacy migration when no server
 * setting exists yet.
 */
export async function updateGitGuardSettings(patch = {}, { legacyCwd } = {}) {
  if (patch.mode !== undefined && !GIT_GUARD_MODES.includes(patch.mode)) {
    throw new InvalidGitGuardError(`mode must be one of ${GIT_GUARD_MODES.join(', ')}`);
  }
  if (patch.validateCommitMessage !== undefined && typeof patch.validateCommitMessage !== 'boolean') {
    throw new InvalidGitGuardError('validateCommitMessage must be a boolean');
  }
  let legacyGuard = null;
  if (legacyCwd) {
    const serverSettings = await readServerSettings();
    if (!serverSettings.gitCommitGuard) {
      legacyGuard = (await readSettingsFile(legacyCwd)).gitCommitGuard || null;
    }
  }
  return updateServerSettings((settings) => {
    const base = normalizeGitGuardSettings(settings.gitCommitGuard || legacyGuard || {});
    settings.gitCommitGuard = normalizeGitGuardSettings({
      mode: patch.mode ?? base.mode,
      validateCommitMessage: patch.validateCommitMessage ?? base.validateCommitMessage,
    });
    return settings.gitCommitGuard;
  });
}

// 'commit' mode's command-shape check: a `git commit` (message trailer) or
// a `gh pr create`/`gh pr edit` (PR body line) - the two places these
// attribution phrases actually end up in this project's workflow.
const GH_PR_EDIT_RE = /\bgh\s+pr\s+(create|edit)\b/i;
const CO_AUTHORED_RE = /\bco-authored[-\s]+by\b/i;
// Keep Claude Code's existing footer verbatim and recognize common attribution
// wording for current providers plus provider-level labels that survive a
// product-name change (e.g. Anthropic instead of Claude Code).
const GENERATED_WITH_CLAUDE_CODE_RE = /generated\s+with\s+claude\s+code/i;
const AI_PROVIDER_ATTRIBUTION_RE = /\b(?:generated|created|written|authored)\s+(?:with|by)\s+(?:(?:the\s+)?(?:claude|anthropic|codex|openai|grok|xai|antigravity|gemini|google|copilot|microsoft|mistral|deepseek|llama|meta)(?:\s+(?:claude|code|cli|assistant|ai))?|(?:an?\s+)?(?:ai|assistant|language\s+model))\b/i;

function hasAiAttribution(text) {
  return CO_AUTHORED_RE.test(text)
    || GENERATED_WITH_CLAUDE_CODE_RE.test(text)
    || AI_PROVIDER_ATTRIBUTION_RE.test(text);
}

// This is intentionally a command-text check, not a shell parser. Matching
// common git global options and git.exe keeps ordinary direct, -C, and
// PowerShell invocations covered.
const GIT_GLOBAL_OPT_RE = /(?:(?:-[cC]|--(?:config-env|exec-path|git-dir|namespace|work-tree))\s+(?:"[^"]*"|'[^']*'|[^\s"']*(?:"[^"]*"|'[^']*')[^\s"']*|\S+)|(?!-(?:[cC]|-(?:config-env|exec-path|git-dir|namespace|work-tree))(?:\s|$))-[^\s]+)/;
const GIT_COMMIT_RE = new RegExp(`\\bgit(?:\\.exe)?(?:\\s+${GIT_GLOBAL_OPT_RE.source})*\\s+commit\\b`, 'i');
const GIT_COMMIT_GLOBAL_RE = new RegExp(GIT_COMMIT_RE.source, 'gi');

export function commandHasGitCommit(command) {
  return commandHasGit(command, (subcommand) => subcommand === 'commit');
}

export function shellWords(text, { preserveOperators = false } = {}) {
  const words = [];
  let word = '';
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote === 'single') {
      if (ch === "'") quote = null;
      else word += ch;
      continue;
    }
    if (quote === 'ansi') {
      if (ch === "'") {
        quote = null;
      } else if (ch === '\\' && i + 1 < text.length) {
        const next = text[++i];
        if (next === 'n') word += '\n';
        else if (next === 'r') word += '\r';
        else if (next === 't') word += '\t';
        else word += next;
      } else {
        word += ch;
      }
      continue;
    }
    if (quote === 'double') {
      if (ch === '"') quote = null;
      else if (ch === '\\' && i + 1 < text.length && /["\\$`]/.test(text[i + 1])) word += text[++i];
      else if (ch === '`' && i + 1 < text.length && /["`]/.test(text[i + 1])) word += text[++i];
      else word += ch;
      continue;
    }
    if (ch === '#' && !word && (i === 0 || /[\s;|&(]/.test(text[i - 1]))) {
      while (i + 1 < text.length && text[i + 1] !== '\n' && text[i + 1] !== '\r') i += 1;
      continue;
    }
    if (ch === '$' && text[i + 1] === "'") {
      quote = 'ansi';
      i += 1;
    } else if (ch === "'" || ch === '"') {
      quote = ch === "'" ? 'single' : 'double';
    } else if (ch === '\\' && i + 1 < text.length) {
      word += text[++i];
    } else if (ch === '`' && i + 1 < text.length && /["'`]/.test(text[i + 1])) {
      word += text[++i];
    } else if (ch === '\n' || ch === '\r') {
      if (word) {
        words.push(word);
        word = '';
      }
      if (words[words.length - 1] !== ';') words.push(';');
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
    } else if (/\s/.test(ch)) {
      if (word) {
        words.push(word);
        word = '';
      }
    } else if (ch === '&' && (word.endsWith('>') || word.endsWith('<'))) {
      word += ch;
    } else if (ch === '&' || ch === '|' || ch === ';') {
      if (word) {
        words.push(word);
        word = '';
      }
      if ((ch === '&' || ch === '|') && text[i + 1] === ch) {
        i += 1;
        words.push(preserveOperators ? `${ch}${ch}` : ch);
      } else {
        words.push(ch);
      }
    } else {
      word += ch;
    }
  }
  if (quote) return null;
  if (word) words.push(word);
  return words;
}

function hereDocumentMessage(text) {
  const declaration = /(?<!<)<<(-?)(?!<)\s*(?:'([^'\r\n]+)'|"([^"\r\n]+)"|([^\s;|&()<>]+))/g;
  let match;
  while ((match = declaration.exec(text))) {
    const delimiter = match[2] || match[3] || match[4];
    const bodyStart = text.indexOf('\n', declaration.lastIndex);
    if (!delimiter || bodyStart < 0) return null;

    const lines = text.slice(bodyStart + 1).split(/\r?\n/);
    const stripTabs = Boolean(match[1]);
    const end = lines.findIndex((line) => (stripTabs ? line.replace(/^\t+/, '') : line) === delimiter);
    if (end < 0) return null;

    const bodyLines = lines.slice(0, end)
      .map((line) => (stripTabs ? line.replace(/^\t+/, '') : line));
    const body = bodyLines.join('\n');
    const quotedDelimiter = Boolean(match[2] || match[3]);
    if (!quotedDelimiter && /[$`\\]/.test(body)) return null;
    return body;
  }
  return null;
}

export function commandHasGitPush(command) {
  return commandHasGit(command, (subcommand) => subcommand === 'push');
}

const GIT_VALUE_OPTIONS = new Set(['-c', '-C', '--config-env', '--exec-path', '--git-dir', '--namespace', '--work-tree']);
const SUDO_VALUE_OPTIONS = new Set(['-u', '--user', '-g', '--group', '-h', '--host', '-p', '--prompt', '-c', '--close-from', '-r', '--role', '-t', '--type', '-d', '--chdir']);
const ENV_VALUE_OPTIONS = new Set(['-u', '--unset', '-c', '--chdir']);

export function stripLeadingSubshell(token) {
  return String(token || '').replace(/^[A-Za-z_][A-Za-z0-9_]*=\$\(/, '').replace(/^(?:\$\(|\()+/, '');
}

export function stripTrailingUnmatchedParens(token) {
  let s = String(token || '');
  while (s.endsWith(')')) {
    const opens = (s.match(/\(/g) || []).length;
    const closes = (s.match(/\)/g) || []).length;
    if (closes <= opens) break;
    s = s.slice(0, -1);
  }
  return s;
}

export function skipCommandPrefixes(words, startIndex = 0) {
  let i = startIndex;
  while (i < words.length) {
    const stripped = stripLeadingSubshell(words[i]);
    if (!stripped) {
      i += 1;
      continue;
    }
    const prefix = stripped.split(/[\\/]/).pop().toLowerCase();
    if (/^(?:command|exec|nohup|time|then|do|else|elif|if|while|until|!)$/.test(prefix)) {
      i += 1;
      if (prefix === 'command' && i < words.length && words[i] === '-p') i += 1;
      continue;
    }
    if (prefix === 'sudo') {
      i += 1;
      while (i < words.length && words[i].startsWith('-')) {
        const option = words[i++].toLowerCase();
        if (SUDO_VALUE_OPTIONS.has(option)) i += 1;
        else if (option === '--') break;
      }
      continue;
    }
    if (prefix === 'env') {
      i += 1;
      while (i < words.length) {
        const option = String(words[i]).toLowerCase();
        if (/^[a-z_][a-z0-9_]*=/.test(option)) i += 1;
        else if (ENV_VALUE_OPTIONS.has(option)) i += 2;
        else if (option === '--') {
          i += 1;
          break;
        } else if (option.startsWith('-')) i += 1;
        else break;
      }
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(stripped) && !/^[A-Za-z_][A-Za-z0-9_]*=\$\(/.test(String(words[i]))) {
      i += 1;
      continue;
    }
    break;
  }
  return i;
}

function matchGitInvocation(tokens, matches) {
  for (let j = 0; j < tokens.length; j += 1) {
    const arg = stripTrailingUnmatchedParens(tokens[j]);
    if (!arg) continue;
    if (GIT_VALUE_OPTIONS.has(arg)) {
      j += 1;
      continue;
    }
    if (arg.startsWith('--git-dir=') || arg.startsWith('--work-tree=')
      || arg.startsWith('--namespace=') || arg.startsWith('--exec-path=')
      || arg.startsWith('--config-env=')) continue;
    if (arg.startsWith('-')) continue;
    const args = tokens.slice(j + 1).map(stripTrailingUnmatchedParens).filter(Boolean);
    return matches(arg.toLowerCase(), args);
  }
  return false;
}

function commandHasGitFallback(command, matches, depth) {
  if (depth > 3) return false;
  const gitRe = /(?:^|[\s;|&("'/\\])(?:\$\(|\()?(?:\S*[\\/])?git(?:\.exe)?(?=\s|$)/gi;
  let match;
  while ((match = gitRe.exec(command))) {
    const start = match.index + match[0].length;
    const tail = command.slice(start).split(/[;|&(\r\n]/)[0];
    const tokens = tail.match(/"[^"]*"|'[^']*'|\S+/g) || [];
    if (matchGitInvocation(tokens, matches)) return true;
  }
  return false;
}

// True when any git invocation in the command text satisfies
// `matches(subcommand, args)`.
export function commandHasGit(command, matches, depth = 0) {
  if (typeof command !== 'string' || depth > 3) return false;
  const words = shellWords(command);
  if (!words) return commandHasGitFallback(command, matches, depth);
  const boundaries = new Set(['&', '|', ';', '{', '}']);
  let atCommandStart = true;

  for (let i = 0; i < words.length; i += 1) {
    const word = words[i];
    if (boundaries.has(word)) {
      atCommandStart = true;
      continue;
    }
    if (!atCommandStart) {
      if (/^(?:\$\(|[A-Za-z_][A-Za-z0-9_]*=\$\()/.test(word)) atCommandStart = true;
      else continue;
    }

    const executableIndex = skipCommandPrefixes(words, i);
    if (executableIndex >= words.length) break;
    if (boundaries.has(words[executableIndex])) {
      i = executableIndex;
      atCommandStart = true;
      continue;
    }

    const executable = stripTrailingUnmatchedParens(stripLeadingSubshell(words[executableIndex]))
      .split(/[\\/]/).pop().replace(/\.exe$/i, '').toLowerCase();
    let end = executableIndex + 1;
    while (end < words.length && !boundaries.has(words[end])) end += 1;

    if (['bash', 'cmd', 'dash', 'fish', 'powershell', 'pwsh', 'sh', 'zsh'].includes(executable)) {
      for (let j = executableIndex + 1; j < end; j += 1) {
        if (/^(-[a-z]*c|-command|-commandwithargs|\/c|\/k)$/i.test(String(words[j])) && words[j + 1]) {
          const shellCommand = ['cmd', 'powershell', 'pwsh'].includes(executable)
            ? words.slice(j + 1, end).map((t, idx, arr) => (idx === arr.length - 1 ? stripTrailingUnmatchedParens(t) : t)).join(' ')
            : stripTrailingUnmatchedParens(words[j + 1]);
          if (commandHasGit(shellCommand, matches, depth + 1)) return true;
          break;
        }
      }
    }
    if (executable === 'git' && matchGitInvocation(words.slice(executableIndex + 1, end), matches)) {
      return true;
    }
    atCommandStart = false;
  }
  return false;
}

function commitArgs(command) {
  const match = GIT_COMMIT_RE.exec(command);
  if (!match) return null;
  const commitOffset = match[0].toLowerCase().lastIndexOf('commit');
  const words = shellWords(command.slice(match.index + commitOffset + 'commit'.length));
  if (!words) return { error: 'the commit command has unbalanced shell quoting' };

  const messages = [];
  let messageFile = null;
  for (let i = 0; i < words.length; i += 1) {
    const token = words[i];
    if (token === '&' || token === '|' || token === ';') break;
    if (token === '--no-verify') return { error: '--no-verify is not allowed by the commit-message guard' };
    if (token === '-e' || token === '--edit' || token === '-c' || token === '-C'
      || token === '--reuse-message' || token === '--reedit-message'
      || token === '--fixup' || token === '--squash') {
      return { error: 'the final commit message is supplied by an editor or another commit' };
    }
    if (token === '-m' || token === '--message') {
      if (i + 1 >= words.length) return { error: `${token} needs a message` };
      messages.push(words[++i]);
    } else if (token.startsWith('--message=')) {
      messages.push(token.slice('--message='.length));
    } else if (token.startsWith('-m') && token.length > 2) {
      messages.push(token.slice(2));
    } else if (token.startsWith('-') && !token.startsWith('--') && token.includes('m')) {
      // Git accepts short-option clusters such as `-am message`.
      const messageFlag = token.indexOf('m');
      const inlineMessage = token.slice(messageFlag + 1);
      if (inlineMessage) messages.push(inlineMessage);
      else if (i + 1 >= words.length) return { error: `${token} needs a message` };
      else messages.push(words[++i]);
    } else if (token === '-F' || token === '--file') {
      if (i + 1 >= words.length) return { error: `${token} needs a file` };
      messageFile = words[++i];
    } else if (token.startsWith('--file=')) {
      messageFile = token.slice('--file='.length);
    } else if (token.startsWith('-F') && token.length > 2) {
      messageFile = token.slice(2);
    } else if (token === '--') {
      break;
    }
  }
  if (messages.length && messageFile) return { error: 'use either -m/--message or -F/--file, not both' };
  if (messages.length) return { message: messages.join('\n\n') };
  if (messageFile) return { messageFile };
  return { error: 'the final commit message is not visible to Cockpit; use -m/--message or -F/--file' };
}

export function validateScopedCommitMessage(message) {
  if (typeof message !== 'string' || !message.trim()) return { valid: false, reason: 'the commit message is empty' };
  const normalized = message.replace(/\r\n?/g, '\n').replace(/\n+$/, '');
  if (normalized.includes('—')) return { valid: false, reason: 'em dashes are not allowed' };
  if (hasAiAttribution(normalized)) {
    return { valid: false, reason: 'AI attribution text is not allowed' };
  }
  const lines = normalized.split('\n');
  const title = lines[0];
  if (title.length > 80) return { valid: false, reason: 'the title exceeds 80 characters' };
  // One scope token, or several separated by commas ("engine, graph: ...").
  if (!/^[^\s:,]+(?:,\s*[^\s:,]+)*:\s+\S.*$/.test(title)) {
    return { valid: false, reason: 'the title must use "scope: description" or "scope1, scope2: description" format' };
  }
  if (lines.length === 1) return { valid: true };
  if (lines[1] !== '') return { valid: false, reason: 'the body must start after one blank line' };
  const bullets = lines.slice(2);
  // Git puts a blank line between repeated -m flags, so one -m per bullet
  // lands here; name the fix instead of the generic bullet-shape error.
  if (bullets.includes('')) {
    return { valid: false, reason: 'no blank lines between bullets: put all bullets in one -m ("- a\\n- b"), git adds a blank line between repeated -m flags' };
  }
  if (bullets.length > 4) return { valid: false, reason: 'the body may contain at most four bullets' };
  for (const bullet of bullets) {
    if (!/^[-]\s+\S.*$/.test(bullet)) return { valid: false, reason: 'body lines must be one-line bullets starting with "- "' };
    if (bullet.length > 80) return { valid: false, reason: 'a body bullet exceeds 80 characters' };
  }
  return { valid: true };
}

// Codex runs commands as `powershell.exe -Command '<script>'` (or `bash -lc
// '<script>'`). Left wrapped, the wrapper's closing quote lands in the text
// after `commit` and reads as unbalanced quoting. Return the inner script.
const SHELL_WRAPPER_RE = /^\s*(?:"[^"]*"|'[^']*'|[^\s"']+)((?:\s+-[^\s]+)*?)\s+(-c|-lc|-command|-commandwithargs|\/c|\/k)\s+([\s\S]+?)\s*$/i;
const SHELL_NAMES = new Set(['bash', 'cmd', 'dash', 'fish', 'powershell', 'pwsh', 'sh', 'zsh']);

const MAX_COMMIT_MESSAGE_FILE_BYTES = 1024 * 1024;

function hasSingleOuterQuote(inner, isPowerShell) {
  const quote = inner[0];
  if ((quote !== "'" && quote !== '"') || inner.length < 2 || !inner.endsWith(quote)) {
    return false;
  }
  for (let i = 1; i < inner.length; i += 1) {
    const ch = inner[i];
    if (quote === "'") {
      if (ch === "'") {
        if (isPowerShell && inner[i + 1] === "'") {
          i += 1;
          continue;
        }
        return i === inner.length - 1;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < inner.length && /["\\$`]/.test(inner[i + 1])) {
      i += 1;
      continue;
    }
    if (isPowerShell && ch === '`' && i + 1 < inner.length && /["`]/.test(inner[i + 1])) {
      i += 1;
      continue;
    }
    if (ch === '"') {
      return i === inner.length - 1;
    }
  }
  return false;
}

export function unwrapShellCommand(command) {
  let current = command;
  for (let depth = 0; depth < 3; depth += 1) {
    const match = typeof current === 'string' ? SHELL_WRAPPER_RE.exec(current) : null;
    if (!match) break;
    const exe = current.trim().match(/^(?:"([^"]*)"|'([^']*)'|(\S+))/);
    const name = String(exe?.[1] || exe?.[2] || exe?.[3] || '').split(/[\\/]/).pop().replace(/\.exe$/i, '').toLowerCase();
    if (!SHELL_NAMES.has(name)) break;
    let inner = match[3];
    const isPowerShell = name === 'powershell' || name === 'pwsh';
    const quote = inner[0];
    if (hasSingleOuterQuote(inner, isPowerShell)) {
      inner = inner.slice(1, -1);
      if (quote === '"') {
        inner = inner.replace(/\\(["\\])/g, '$1');
        if (isPowerShell) inner = inner.replace(/`(["`])/g, '$1');
      }
    }
    current = inner;
  }
  return current;
}

export async function validateCommitCommand(rawCommand, cwd) {
  const command = unwrapShellCommand(rawCommand);
  if (!commandHasGitCommit(command)) return { checked: false, valid: true };
  const matches = [...command.matchAll(GIT_COMMIT_GLOBAL_RE)];
  if (matches.length > 1) return { checked: true, valid: false, reason: 'multiple git commit commands must be run separately' };
  const args = commitArgs(command);
  if (!args || !matches.length) return { checked: true, valid: false, reason: 'the final commit message is not visible to Cockpit; use -m/--message or -F/--file' };
  if (args.error) return { checked: true, valid: false, reason: args.error };
  const commitMatch = matches[0];
  const commitTail = command.slice(commitMatch.index + commitMatch[0].length);
  const heredoc = hereDocumentMessage(commitTail);
  let message = args.message;
  if (args.messageFile) {
    if (args.messageFile === '-' || /^<\(\s*cat\b/i.test(args.messageFile)) {
      if (heredoc === null) return { checked: true, valid: false, reason: 'stdin commit messages cannot be inspected' };
      message = heredoc;
    } else {
      const filePath = path.resolve(cwd || process.cwd(), args.messageFile);
      try {
        const st = await stat(filePath);
        if (!st.isFile()) {
          return { checked: true, valid: false, reason: `commit message file ${args.messageFile} is not a regular file` };
        }
        if (st.size > MAX_COMMIT_MESSAGE_FILE_BYTES) {
          return { checked: true, valid: false, reason: `commit message file ${args.messageFile} exceeds 1 MB` };
        }
        message = await readFile(filePath, 'utf8');
      } catch {
        return { checked: true, valid: false, reason: `cannot read commit message file ${args.messageFile}` };
      }
    }
  } else if (message && /(?:^|\s)(?:-m|--message)(?:\s+|=)?"?\$\(\s*cat\b/i.test(commitTail) && heredoc !== null) {
    // Inspect the body used by a common `-m "$(cat <<'EOF' ... EOF)"` form
    // instead of validating the literal shell substitution as the title.
    message = heredoc;
  }
  const result = validateScopedCommitMessage(message);
  return { checked: true, ...result };
}

export function shellCommandFromToolInput(input, depth = 0) {
  if (typeof input === 'string') return input;
  if (!input || typeof input !== 'object' || depth > 2) return null;
  for (const key of ['command', 'cmd', 'commandLine', 'shellCommand', 'script']) {
    if (typeof input[key] === 'string') return input[key];
  }
  for (const key of ['input', 'arguments', 'parameters', 'rawInput']) {
    const nested = shellCommandFromToolInput(input[key], depth + 1);
    if (nested) return nested;
  }
  return null;
}

export async function evaluateGitGuardCommand(command, cwd) {
  const guard = await readGitGuardSettings(cwd);
  if (commandTripsGuard(command, guard.mode)) {
    return { blocked: true, reason: 'the command contains AI attribution text' };
  }
  if (guard.mode === 'off' || !guard.validateCommitMessage) return { blocked: false };
  const result = await validateCommitCommand(command, cwd);
  return result.checked && !result.valid
    ? { blocked: true, reason: result.reason }
    : { blocked: false };
}

// The approval decision carries no reason. This notice records the reason in
// Cockpit's transcript, and Codex also receives its text through turn/steer.
export function guardDeniedMessage(sessionId, reason) {
  return {
    type: 'system',
    subtype: 'permission_denied',
    session_id: sessionId,
    tool_name: 'Command',
    decision_reason: `Blocked by Cockpit's git commit guard: ${reason}.`,
  };
}

// Pure text check, deliberately not shell-aware: doesn't matter whether the
// command text came from bash quoting, PowerShell here-strings, or cmd.exe -
// as long as the literal phrase is in the command string, this matches.
export function commandTripsGuard(command, mode) {
  if (mode === 'off' || typeof command !== 'string') return false;
  const hasGuardedPhrase = hasAiAttribution(command);
  if (!hasGuardedPhrase) return false;
  if (mode === 'all') return true;
  return commandHasGitCommit(command) || GH_PR_EDIT_RE.test(command); // mode === 'commit'
}
