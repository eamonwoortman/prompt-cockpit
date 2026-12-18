// Antigravity MCP / plugin panel backend via `agy mcp` and `agy plugin`.
import { parseJsonOutput, runAntigravityCommand } from './antigravity-cli.js';
import { isSafeAntigravityArg } from './antigravity-acp.js';

const MCP_SERVER_NAME_RE = /^(?:@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._/@-]*(?::[A-Za-z0-9._/@-]+)?$/;
const BULLET_MCP_RE = /^\s*[-*]\s+([^\s(]+)\s*(?:\(([^)]*)\))?\s*$/;
const PLAIN_MCP_RE = /^\s*([^\s(:]+)\s+\(([^)]+)\)\s*$/;
const MCP_STATUS_META_RE = /\b(?:enabled|disabled|configured|connected|disconnected|pending|active|inactive|ready|error|failed|stdio|http|sse)\b/i;
const SCOPED_PLUGIN_NAME_RE = /^@[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._:+-]*$/;

export function pluginNameFromKey(pluginKey) {
  const raw = String(pluginKey || '').trim();
  const at = raw.lastIndexOf('@');
  return (at > 0 ? raw.slice(0, at) : raw).trim();
}

function isSafePluginName(name) {
  return isSafeAntigravityArg(name)
    || (typeof name === 'string' && name.length < 200 && SCOPED_PLUGIN_NAME_RE.test(name));
}

export function parseAgyMcpList(stdout) {
  const lines = String(stdout || '').split(/\r?\n/);
  const servers = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || /^no mcp servers/i.test(line) || /^configured mcp/i.test(line)) continue;
    let match = line.match(BULLET_MCP_RE);
    if (!match) {
      match = line.match(PLAIN_MCP_RE);
      if (!match || !MCP_STATUS_META_RE.test(match[2])) continue;
    }
    const name = match[1];
    if (!MCP_SERVER_NAME_RE.test(name)) continue;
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

function pluginJsonErrorCount(payload) {
  if (!payload || Array.isArray(payload) || typeof payload !== 'object') return 0;
  if (typeof payload.error_count === 'number' && Number.isFinite(payload.error_count)) {
    return Math.max(0, payload.error_count);
  }
  if (Array.isArray(payload.errors)) return payload.errors.length;
  return 0;
}

export function createAntigravityExtensions({ cwd, runAgy } = {}) {
  const run = runAgy || ((args) => runAntigravityCommand(args, { cwd }));
  let liveCommands = [];

  async function listPluginsWithMeta() {
    try {
      const stdout = await run(['plugin', 'list', '--json']);
      const payload = parseJsonOutput(stdout);
      return {
        plugins: pluginsFromAgyJson(payload),
        errorCount: pluginJsonErrorCount(payload),
      };
    } catch {
      const stdout = await run(['plugin', 'list']);
      return {
        plugins: parseAgyPluginListText(stdout),
        errorCount: 0,
      };
    }
  }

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
      const stdout = await run(['mcp', 'list']);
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
      const { plugins } = await listPluginsWithMeta();
      return plugins;
    },
    async setPluginEnabled(pluginKey, enabled) {
      const name = pluginNameFromKey(pluginKey);
      if (!isSafePluginName(name)) throw new Error(`invalid plugin name: ${pluginKey}`);
      await run(['plugin', enabled ? 'enable' : 'disable', name]);
      return {
        plugins: await this.listPlugins(),
        restartRequired: true,
      };
    },
    async reloadPlugins() {
      const { plugins, errorCount } = await listPluginsWithMeta();
      let mcpServers = [];
      let mcpErrorCount = 0;
      try {
        mcpServers = await this.mcpServerStatus();
      } catch {
        mcpErrorCount = 1;
      }
      return {
        commands: [...liveCommands],
        agents: [],
        plugins,
        mcpServers,
        error_count: errorCount + mcpErrorCount,
        restartRequired: true,
      };
    },
  };
}
