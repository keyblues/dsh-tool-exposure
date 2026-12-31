// Pure policy rules. The DSH browser loader needs a single classic script.
// npm run build embeds this module in client.js. Keep it free of imports.
export const SOURCE_ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
export const MAX_MATCH_ITEM_LENGTH = 256;
export const MAX_MATCH_TOTAL_LENGTH = 4096;
/** Server names DSH accepts for MCP clients; reused for prompt-section names. */
export const MCP_SERVER_NAME = /^[A-Za-z0-9_-]{1,32}$/;

export function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function splitMatch(raw) {
  const values = Array.isArray(raw) ? raw : [raw];
  return values.flatMap(value => typeof value === 'string' ? value.split(',') : [])
    .map(value => value.trim()).filter(Boolean);
}

export function matchTooLong(items) {
  return items.some(item => item.length > MAX_MATCH_ITEM_LENGTH)
    || items.reduce((sum, item) => sum + item.length, 0) > MAX_MATCH_TOTAL_LENGTH;
}

/**
 * 通配符（* 与 ?）匹配器；其余字符按字面量处理。
 *
 * 不能用 `new RegExp('.*a.*a.*b')` 这类做法：失败匹配会指数级回溯（实测 8 个 `*a`
 * 就要 100+ 秒），而 match 来自配置，能经 /save 或手改 YAML 植入，会把单线程 Host
 * 卡死。这里用双指针 + 单星回溯，最坏 O(n*m)，不回溯爆炸。
 */
export function globToRegExp(pattern) {
  const source = String(pattern);
  return {
    test(name) {
      const text = String(name);
      let si = 0;
      let pi = 0;
      let star = -1;
      let mark = 0;
      while (si < text.length) {
        if (pi < source.length && (source[pi] === '?' || (source[pi] !== '*' && source[pi] === text[si]))) {
          si += 1;
          pi += 1;
        } else if (pi < source.length && source[pi] === '*') {
          star = pi;
          pi += 1;
          mark = si;
        } else if (star >= 0) {
          pi = star + 1;
          mark += 1;
          si = mark;
        } else {
          return false;
        }
      }
      while (pi < source.length && source[pi] === '*') pi += 1;
      return pi === source.length;
    },
  };
}

export const CORE_GROUP = '@official/core';

// Manual rules apply to the global entries available in this scope. Previews
// also have the global name index, including on older registries that do not
// distinguish preset-only tools. Live catalogs already carry their origin.
export function catalogForPolicy(config, catalog, globalNames) {
  if (config.discovery) return catalog;
  return catalog.filter(tool => !tool.presetOnly && !tool.agentLocal && (!globalNames || globalNames.has(tool.name)));
}

/** Stable automatic group identities are independent of tool names and registration order. */
export function providerGroup(provider) {
  if (provider === null || provider === undefined || typeof provider.plugin !== 'string' || provider.plugin === '') {
    return { id: '@unknown', label: 'Unknown provider', kind: 'unknown' };
  }
  if (typeof provider.mcpServer === 'string' && MCP_SERVER_NAME.test(provider.mcpServer)) {
    return { id: `@mcp/${provider.mcpServer}`, label: provider.mcpServer, kind: 'mcp' };
  }
  const official = provider.official === true;
  const extension = provider.extension === true
    || /^@deepseek-ai\/dsh-(?:experimental-|subagent-(?:codex|claude-code)$|timeline$|.+-bundle$)/.test(provider.plugin);
  if (official && !extension) return { id: CORE_GROUP, label: 'DSH core tools', kind: 'core' };
  return { id: `@plugin/${provider.plugin}`, label: provider.plugin, kind: official ? 'official' : 'plugin' };
}

/**
 * 官方基础工具合并，扩展按插件归组，全局和预设内的 MCP 按服务器归组。其他工具优先匹配自定义组。
 * 关闭 discovery 时只使用自定义 sources 的第一个匹配组。
 *
 * @param {string[]} servers 已配置但可能没有工具的 MCP 服务器名；
 *   自动发现模式下为它们建立零工具组，用来管理 instructions/资源提示词。
 */
export function buildToolIndex(config, names, catalog = [], servers = []) {
  names = names.filter(name => name !== 'run_code');
  const groups = [];
  for (const [id, source] of Object.entries(config.sources)) {
    const match = Array.isArray(source.match) ? source.match : splitMatch(source.match);
    groups.push({
      id,
      label: source.label,
      match,
      matchers: match.map(globToRegExp),
      tools: [],
    });
  }
  const owner = new Map();
  const ungrouped = [];
  const providers = new Map(catalog.map((tool) => [tool.name, tool.provider || null]));
  const automatic = new Map();
  const automaticGroup = (source) => {
    if (!automatic.has(source.id)) {
      automatic.set(source.id, { ...source, automatic: true, match: [], matchers: [], tools: [] });
    }
    return automatic.get(source.id);
  };
  const prioritized = (group) => group.kind === 'core' || group.kind === 'official' || group.kind === 'mcp';
  for (const name of names) {
    const provider = providers.get(name) || null;
    const detected = config.discovery ? providerGroup(provider) : null;
    let hit = detected && prioritized(detected) ? automaticGroup(detected) : null;
    for (const group of hit === null ? groups : []) {
      if (group.matchers.some((matcher) => matcher.test(name))) {
        hit = group;
        break;
      }
    }
    if (hit === null && detected) hit = automaticGroup(detected);
    if (hit === null) {
      ungrouped.push(name);
    } else {
      hit.tools.push(name);
      owner.set(name, hit.id);
    }
  }
  const rank = { core: 0, official: 1, mcp: 2, plugin: 3, unknown: 4 };
  // 没有工具的服务器也要成组：组的开关同时管理它在系统提示词里的
  // instructions section 与服务器名单中的出现。
  if (config.discovery) {
    for (const server of servers) {
      if (typeof server !== 'string' || !MCP_SERVER_NAME.test(server)) continue;
      const id = `@mcp/${server}`;
      if (automatic.has(id)) continue;
      automaticGroup({ id, label: server, kind: 'mcp' });
    }
  }
  const discovered = [...automatic.values()].sort((left, right) =>
    rank[left.kind] - rank[right.kind] || left.label.localeCompare(right.label));
  groups.unshift(...discovered.filter(prioritized));
  groups.push(...discovered.filter((group) => !prioritized(group)));
  const managed = [...owner.keys()];
  return { groups, owner, ungrouped, managed, providers };
}

/** 某角色的原始配置项；未配置返回 null。 */
export function roleEntryOf(config, roleId) {
  if (typeof roleId !== 'string' || roleId === '') return null;
  return Object.prototype.hasOwnProperty.call(config.roles, roleId) ? config.roles[roleId] : null;
}

export function baselineToolVisible(mode, groupValue) {
  if (groupValue === 'on') return true;
  if (groupValue === 'off') return false;
  return mode !== 'allow';
}

// Older configurations and session snapshots used one switch for every
// official plugin. Keep it as the default, including for newly loaded ones.
export function inheritedGroupValue(groupId, groups) {
  return groupId === CORE_GROUP || groupId?.startsWith('@plugin/@deepseek-ai/') ? groups?.['@official'] : undefined;
}

export function groupVisible(mode, groupId, groups, provider) {
  // The first split preview stored per-module settings for built-ins.
  const moduleRule = groupId === CORE_GROUP && provider ? groups?.[`@plugin/${provider.plugin}`] : undefined;
  return baselineToolVisible(mode, moduleRule ?? groups?.[groupId] ?? inheritedGroupValue(groupId, groups));
}

export function isToolVisible(mode, groupId, overrides, name, provider) {
  const value = overrides?.tools?.[name];
  if (value === 'on' || value === 'off') return value === 'on';
  return groupVisible(mode, groupId, overrides?.groups, provider);
}

export function resolveRolePolicy(config, roleId, index) {
  const entry = roleEntryOf(config, roleId);
  const mode = entry?.mode ?? (config.unlisted === 'closed' ? 'allow' : 'open');
  const groupOverrides = entry?.groups ?? {};
  const visible = new Set();
  const hidden = new Set();
  for (const [name, id] of index.owner) {
    (isToolVisible(mode, id, entry, name, index.providers.get(name)) ? visible : hidden).add(name);
  }
  // An individual tool exception never re-enables a disabled server's prompt.
  const serverPrompts = new Map();
  const serverTools = new Map();
  for (const group of index.groups) {
    if (group.kind !== 'mcp') continue;
    const server = group.id.slice(5);
    const enabled = baselineToolVisible(mode, groupOverrides[group.id]);
    const allowed = group.tools.filter(name => visible.has(name));
    if (group.tools.length) serverTools.set(server, allowed);
    serverPrompts.set(server, enabled && (!group.tools.length || allowed.length > 0));
  }
  // A server can start providing instructions or resources without changing the tool registry.
  if (config.discovery) {
    for (const [id, value] of Object.entries(groupOverrides)) {
      if (!id.startsWith('@mcp/')) continue;
      const server = id.slice(5);
      if (MCP_SERVER_NAME.test(server) && !serverPrompts.has(server)) serverPrompts.set(server, value === 'on');
    }
  }
  return { mode, configured: entry !== null, visible, hidden, serverPrompts, serverTools };
}

/** 策略视图里单个服务器的提示词可见性（未成组的服务器按 mode 回退）。 */
export function serverVisibleInView(view, server) {
  if (typeof server !== 'string') return false;
  return view.serverPrompts.get(server) ?? (view.mode !== 'allow');
}
