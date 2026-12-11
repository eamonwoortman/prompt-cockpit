// Antigravity MCP / plugin panel backend via `agy mcp` and `agy plugin`.
import { parseJsonOutput, runAntigravityCommand } from './antigravity-cli.js';
import { isSafeAntigravityArg } from './antigravity-acp.js';

export function parseAgyMcpList(stdout) {
  const lines = String(stdout || '').split(/\r?\n/);
  const servers = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || /^no mcp servers/i.test(line) || /^configured mcp/i.test(line)) continue;
    const match = line.match(/^[-*]?\s*([A-Za-z0-9._:@/-]+)\s*(?:\(([^)]*)\))?/);
    if (!match) continue;
    const name = match[1];
    const meta = (match[2] || '').toLowerCase();
    const disabled = meta.includes('disabled');
    servers.push({
      name,
      status: disabled ? 'disabled' : 'pending',
      statusLabel: disabled ? 'disabled' : 'configured',
      source: 'agy',
      canReconnect: false,
      error: null,
    });
  }
  return servers;
}

export function pluginsFromAgyJson(payload) {
  const list = Array.isArray(payload) ? payload : (Array.isArray(payload?.plugins) ? payload.plugins : []);
  return list
    .filter((p) => p && typeof p.name === 'string' && p.name)
    .map((p) => ({
      name: p.name,
      version: p.version || null,
      source: p.scope || 'agy',
      enabled: p.enabled !== false,
      restartRequired: true,
    }));
}

export function parseAgyPluginListText(stdout) {
  const plugins = [];
  for (const raw of String(stdout || '').split(/\r?\n/)) {
    const match = raw.match(/^\s*-\s+([^\s(]+)\s+\((enabled|disabled)(?:,\s*([^)]+))?\)/i);
    if (!match) continue;
    plugins.push({
      name: match[1],
      version: match[3] || null,
      source: 'agy',
      enabled: match[2].toLowerCase() === 'enabled',
      restartRequired: true,
    });
  }
  return plugins;
}

export function createAntigravityExtensions({ cwd, runAgy } = {}) {
  const run = runAgy || ((args) => runAntigravityCommand(args, { cwd }));
  let liveCommands = [];

  return {
    setAvailableCommands(commands) {
      if (!Array.isArray(commands)) return;
      liveCommands = commands
        .filter((c) => c && typeof c.name === 'string' && c.name)
        .map((c) => ({ name: c.name, description: c.description || '' }));
    },
    async supportedCommands() {
      return liveCommands;
    },
    async mcpServerStatus() {
      const stdout = await run(['mcp', 'list']).catch(() => '');
      return parseAgyMcpList(stdout);
    },
    async toggleMcpServer(serverName, enabled) {
      if (!isSafeAntigravityArg(serverName)) throw new Error(`invalid MCP server name: ${serverName}`);
      await run(['mcp', enabled ? 'enable' : 'disable', serverName]);
      return {
        mcpServers: await this.mcpServerStatus(),
        restartRequired: true,
      };
    },
    async listPlugins() {
      try {
        const stdout = await run(['plugin', 'list', '--json']);
        return pluginsFromAgyJson(parseJsonOutput(stdout));
      } catch {
        const stdout = await run(['plugin', 'list']).catch(() => '');
        return parseAgyPluginListText(stdout);
      }
    },
    async setPluginEnabled(pluginKey, enabled) {
      const name = String(pluginKey || '').split('@')[0].trim();
      if (!isSafeAntigravityArg(name)) throw new Error(`invalid plugin name: ${pluginKey}`);
      await run(['plugin', enabled ? 'enable' : 'disable', name]);
      return {
        plugins: await this.listPlugins(),
        restartRequired: true,
      };
    },
    async reloadPlugins() {
      return {
        commands: liveCommands,
        plugins: await this.listPlugins(),
        restartRequired: true,
      };
    },
  };
}
