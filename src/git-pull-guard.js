// Refuses a `git pull` or `git fetch` that may fetch submodules too, which can
// download their full history. On by default; one switch for the whole server.
import { commandHasGit } from './git-commit-guard.js';
import { readServerSettings, updateServerSettings } from './server-settings.js';

const SAFE = /^--(no-recurse-submodules|recurse-submodules=(no|false))$/;
const UNSAFE = /^--recurse-submodules(=(?!(no|false)$).*)?$/;

// Returns the denial text for the model and the operator, or null.
export function gitPullGuard(command) {
  const unsafe = commandHasGit(command, (subcommand, args) => (subcommand === 'pull' || subcommand === 'fetch')
    && (!args.some((arg) => SAFE.test(arg)) || args.some((arg) => UNSAFE.test(arg))));
  return unsafe
    ? 'Blocked by Cockpit\'s git pull guard: git pull and git fetch must use --no-recurse-submodules, '
      + 'so submodule history is not downloaded. Retry with that flag.'
    : null;
}

export async function readPullGuardEnabled() {
  return (await readServerSettings()).gitPullGuard !== false;
}

export async function setPullGuardEnabled(enabled) {
  await updateServerSettings((settings) => { settings.gitPullGuard = enabled; });
}

// What the providers call: the denial, unless the operator switched the guard
// off. Unreadable settings leave it on.
export async function pullGuardDenial(command) {
  const denial = gitPullGuard(command);
  if (!denial) return null;
  return await readPullGuardEnabled().catch(() => true) ? denial : null;
}

// `cockpit_popup` makes the browser raise a dialog; `at` lets it skip the
// copies replayed on a later reconnect.
export function blockedCommandMessage(command, reason) {
  return {
    type: 'system',
    subtype: 'permission_denied',
    tool_name: 'Command',
    decision_reason: reason,
    cockpit_popup: { command, reason, at: Date.now() },
  };
}
