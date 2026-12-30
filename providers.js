import { MCP_SERVER_NAME } from './policy.js';
const MCP_CLIENT = '@deepseek-ai/dsh-mcp-client';
const MCP_MANAGER = '@deepseek-ai/dsh-mcp-manager';
export const CUA_BUNDLE = '@deepseek-ai/dsh-cua-bundle';

// Some official bundles install several tool modules, or configure one
// shared module with different providers. Keep the registering module for
// per-tool details, and use the installable package for the group switch.
const fallbackBundles = new Map([
  ['@deepseek-ai/dsh-tool-terminal', '@deepseek-ai/dsh-experimental-terminal-bundle'],
  ['@deepseek-ai/dsh-terminal-panel', '@deepseek-ai/dsh-experimental-terminal-bundle'],
  ['@deepseek-ai/dsh-tool-session-query', '@deepseek-ai/dsh-experimental-session-search'],
  ['@deepseek-ai/dsh-tool-ralph', '@deepseek-ai/dsh-experimental-ralph-bundle'],
  ['@deepseek-ai/dsh-cua-windows', CUA_BUNDLE],
  ['@deepseek-ai/dsh-cua-macos', CUA_BUNDLE],
  ['@deepseek-ai/dsh-tool-cua', CUA_BUNDLE],
]);

// The same module (e.g. tool-subagent) can appear in several bundles.
// Match a Loader row and its module together, never just the tool's name.
export function extensionRows(bundles) {
  const rows = new Map();
  for (const bundle of bundles) {
    if (!bundle.enabled || !bundle.official || !bundle.name?.startsWith('@deepseek-ai/')) continue;
    for (const { rowId, moduleName } of bundle.rows ?? []) {
      if (rowId && moduleName) rows.set(JSON.stringify([rowId, moduleName]), bundle.name);
    }
  }
  return rows;
}

export function bundleProvider(provider, rows) {
  if (!provider?.rowId || !provider.official || provider.mcpServer || !rows.size) return provider;
  const plugin = rows.get(JSON.stringify([provider.rowId, provider.module]));
  return plugin ? { ...provider, plugin, extension: true } : provider;
}

/** Identify a tool's registering plugin from its Cordis Loader context. */
export function providerFromContext(ctx, scope, toolName) {
  // The on-demand loader registers tools through createScope(clientCtx, agent).
  // The new scope has no server config. Its immediate owner is the client.
  const owner = ctx?.fiber;
  const parent = scope !== undefined && owner?.runtime?.name === 'scope' ? owner.parent?.fiber : undefined;
  const fiber = parent?.runtime?.name === 'mcp-client' ? parent : owner;
  const entry = fiber?.entry || ctx?.[Symbol.for('cordis.entry')];
  const configuredModule = typeof entry?.options?.name === 'string' ? entry.options.name : '';
  // McpManager mounts a client fiber directly, without a separate Loader entry.
  const managedClient = fiber?.runtime?.name === 'mcp-client'
    && (configuredModule === '' || configuredModule === MCP_MANAGER);
  const module = managedClient ? MCP_CLIENT : configuredModule;
  if (module === '' || module.startsWith('cordis:')) return null;
  const match = module.match(/^(@[^/]+\/[^/]+|[^./\\:][^/\\:]*)(?:\/|$)/);
  const registrar = match === null ? module : match[1];
  const backend = fiber?.config?.provider ?? entry?.options?.config?.provider;
  const subagent = registrar === '@deepseek-ai/dsh-tool-subagent' && ['codex', 'claude-code'].includes(backend);
  const plugin = subagent ? '@deepseek-ai/dsh-subagent-' + backend : fallbackBundles.get(registrar) ?? registrar;
  const baseUrl = entry?.parent?.tree?.ctx?.baseUrl ?? ctx?.baseUrl;
  const provider = { plugin, module, official: plugin.startsWith('@deepseek-ai/'), baseUrl };
  if (provider.official && entry?.options?.id) provider.rowId = entry.options.id;
  // Presets can mount a client under the same name as a global connector.
  // The nearest registration wins, but the role switch covers both sources.
  if (plugin === MCP_CLIENT) {
    const serverName = fiber?.config?.serverName ?? entry?.options?.config?.serverName;
    if (typeof serverName === 'string' && MCP_SERVER_NAME.test(serverName)
      && typeof toolName === 'string' && toolName.startsWith(`mcp__${serverName}__`)) {
      provider.mcpServer = serverName;
    }
  }
  return provider;
}
