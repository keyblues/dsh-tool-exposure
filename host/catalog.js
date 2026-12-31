import { buildToolIndex, catalogForPolicy, resolveRolePolicy, roleEntryOf, serverVisibleInView, isObject, MCP_SERVER_NAME, SOURCE_ID_PATTERN } from '../policy.js';
import { CUA_BUNDLE } from '../providers.js';
import { TAG, ROW_ID, optionalService } from './services.js';
import { configTarget, configVersion, isValidRoleId } from './config.js';
import { cuaPreview, withCua } from './cua.js';

function sameTool(a, b) {
  if (a === b) return true;
  if (a.name !== b.name || a.description !== b.description) return false;
  if (a.presetOnly !== b.presetOnly || a.agentLocal !== b.agentLocal) return false;
  if (a.deferredTools !== b.deferredTools && (a.deferredTools?.length !== b.deferredTools?.length
    || a.deferredTools?.some((name, i) => name !== b.deferredTools[i]))) return false;
  const x = a.provider, y = b.provider;
  return x === y || (x?.plugin === y?.plugin && x?.module === y?.module && x?.official === y?.official
    && x?.extension === y?.extension && x?.mcpServer === y?.mcpServer && x?.baseUrl === y?.baseUrl);
}

function inheritedTools(catalog) {
  if (!Array.isArray(catalog)) throw new TypeError('Tool catalog must be an array');
  return catalog.filter(tool => typeof tool?.name === 'string' && tool.name && tool.name !== 'run_code');
}

/** 当前全局工具名（不含 preset 作用域内的 scope-local 工具与保留 transport）。 */
function globalToolNames(tools) {
  let schemas;
  try {
    schemas = typeof tools.schemas === 'function' ? tools.schemas() : tools.registrations?.getAll?.();
    if (!Array.isArray(schemas)) throw new TypeError('Invalid global tool catalog');
  } catch (error) {
    // 读取失败 ≠ 没有工具：返回 null 让调用方 fail-closed（保留旧掩码、不落 APPLIED）。
    console.warn(`${TAG} tools.schemas() failed: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
  const names = new Set();
  for (const schema of schemas) {
    if (!schema || typeof schema.name !== 'string' || schema.name === '') continue;
    if (schema.name === 'run_code') continue;
    names.add(schema.name);
  }
  return [...names].sort();
}

/** Read registration-owned metadata, or expose an honest unknown-provider fallback. */
function toolCatalogOf(tools, agent = null, captured) {
  try {
    let catalog;
    if (agent !== null && typeof tools.agentToolCatalog === 'function') catalog = tools.agentToolCatalog(agent, captured);
    else if (typeof tools.toolCatalog === 'function') catalog = tools.toolCatalog(undefined, captured);
    else {
      const names = globalToolNames(tools);
      if (names === null) return null;
      catalog = names.map((name) => ({ name, description: toolDescription(tools, name), provider: null }));
    }
    return inheritedTools(catalog);
  } catch (error) {
    console.warn(`${TAG} tool catalog failed: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/**
 * 发现启用的 MCP 服务器（包含没有任何工具、只提供 instructions/资源的服务器）。
 * 显式停用的配置只用于保护原规则。同名的实际注册或启用配置优先。
 *
 * 合并工具目录、MCP 管理器、直接配置行和全局资源注册。任一来源读取失败时
 * 保留其他来源的结果，并让清单暂停未匹配规则清理。
 */
function discoverMcpServers(ctx, catalogs = [], failures = [], disabled = new Set()) {
  const names = new Set();
  for (const catalog of catalogs) {
    if (!Array.isArray(catalog)) continue;
    for (const tool of catalog) {
      const server = tool && typeof tool === 'object' ? tool.provider?.mcpServer : undefined;
      if (typeof server === 'string' && MCP_SERVER_NAME.test(server)) names.add(server);
    }
  }
  const manager = optionalService(ctx, 'mcpManager');
  if (manager && typeof manager.list === 'function') {
    try {
      const rows = manager.list();
      if (!Array.isArray(rows)) throw new TypeError('Unexpected MCP server list');
      for (const row of rows) {
        // The manager retains disconnected instances even after Settings
        // removes their configuration. Live registrations are collected above.
        if (!isObject(row) || row.configured === false || typeof row.name !== 'string' || !MCP_SERVER_NAME.test(row.name)) continue;
        (row.status?.state === 'disabled' ? disabled : names).add(row.name);
      }
    } catch (error) {
      failures.push(error);
      console.warn(`${TAG} mcpManager.list() failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const editor = optionalService(ctx, 'configEditor');
  if (editor && typeof editor.entries === 'function') {
    try {
      const entries = editor.entries();
      if (!Array.isArray(entries)) throw new TypeError('Unexpected configuration entries');
      for (const entry of entries) {
        const options = entry && typeof entry === 'object' ? entry.options : undefined;
        if (options?.name !== '@deepseek-ai/dsh-mcp-client'
          && options?.name !== '@deepseek-ai/dsh-mcp-manager/server') continue;
        const server = options?.config?.serverName;
        if (typeof server === 'string' && MCP_SERVER_NAME.test(server)) (options.disabled ? disabled : names).add(server);
      }
    } catch (error) {
      failures.push(error);
      console.warn(`${TAG} configEditor.entries() failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  try {
    // A missing optional service is normal. A failed read is an incomplete scan.
    const globalServers = ctx?.get?.('mcpResources')?.layers?.global?.servers;
    if (globalServers != null) {
      for (const server of globalServers.keys()) {
        if (typeof server === 'string' && MCP_SERVER_NAME.test(server)) names.add(server);
      }
    }
  } catch (error) {
    failures.push(error);
    console.warn(`${TAG} mcpResources.layers.global.servers failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  for (const name of names) disabled.delete(name);
  return [...names].sort();
}

/** 读取 agent preset 名册（Host 服务不可用时返回空数组）。 */
async function listRoles(ctx, diagnostics = []) {
  const presets = optionalService(ctx, 'agentPresets');
  if (!presets || typeof presets.list !== 'function') return [];
  let rows;
  try {
    rows = await presets.list();
    if (!Array.isArray(rows)) throw new TypeError('Unexpected preset list');
  } catch (error) {
    diagnostics.push({ level: 'error', text: '角色清单读取失败，已保留原有规则。' });
    console.warn(`${TAG} agentPresets.list() failed: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
  // list() includes presets that old sessions can still use even when the
  // new-session picker omits them. Never create a role from a picker alias.
  const defaults = new Set();
  let unavailable;
  let legacyIds;
  if (typeof presets.remoteExportList === 'function') {
    try {
      const exported = await presets.remoteExportList();
      const exportedRows = exported && Array.isArray(exported.presets) ? exported.presets : [];
      if (isObject(exported?.unavailable)) unavailable = exported.unavailable;
      if (Array.isArray(exported?.legacyIds)) legacyIds = new Set(exported.legacyIds);
      for (const row of exportedRows) {
        if (isObject(row) && typeof row.id === 'string' && row.isDefault === true) defaults.add(row.id);
      }
    } catch (error) {
      console.warn(
        `${TAG} agentPresets.remoteExportList() failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  const roles = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!isObject(row)) continue;
    const id =
      typeof row.id === 'string' && row.id !== ''
        ? row.id
        : typeof row.agentPreset === 'string'
          ? row.agentPreset
          : '';
    if (id === '') continue;
    roles.push({
      id,
      // Missing names identify shipped presets whose display copy belongs to the Client locale.
      name: typeof row.name === 'string' ? row.name : undefined,
      description: typeof row.description === 'string' ? row.description : undefined,
      order: typeof row.order === 'number' && Number.isFinite(row.order) ? row.order : null,
      isDefault: defaults.has(id),
      ...(unavailable?.[id]?.id === id ? { hiddenFromPicker: true } : {}),
      ...(legacyIds?.has(id) ? { legacy: true } : {}),
      broken: typeof row.broken === 'string' ? row.broken : null,
    });
  }
  // list() 已按 order 排序；这里再兜一次底（order 缺省排最后），保持稳定。
  roles.sort((left, right) => (left.order ?? Infinity) - (right.order ?? Infinity) || left.id.localeCompare(right.id));
  return roles;
}

function toolDescription(tools, name) {
  try {
    const definition = typeof tools.get === 'function' ? tools.get(name) : undefined;
    return definition && typeof definition.description === 'string' ? definition.description : '';
  } catch {
    return '';
  }
}

/** Resolve display assets through DSH's package reader once per module and resolution base. */
function makeProviderDisplay(ctx) {
  const packages = optionalService(ctx, 'pluginPackages');
  const metadata = [];
  const references = new Map();
  function readMeta(specifier, baseUrl) {
    try {
      return packages.metaOf(specifier, baseUrl);
    } catch {
      // Metadata is optional. Keep the provider identity even when its files cannot be read.
      return undefined;
    }
  }
  function lookup(specifier, baseUrl) {
    if (typeof packages?.metaOf !== 'function' || typeof baseUrl !== 'string' || !specifier) return undefined;
    const key = JSON.stringify([baseUrl, specifier]);
    if (references.has(key)) return references.get(key);
    let meta = readMeta(specifier, baseUrl);
    // DSH rc.2 ships CUA inside the web app. Keep the bundle ID for saved
    // rules, but use the feature name and the service's artwork on newer hosts.
    if (specifier === CUA_BUNDLE && (!meta?.title || meta.title === specifier || !meta.icon)) {
      const service = readMeta('@deepseek-ai/dsh-cua', baseUrl);
      const locales = isObject(service?.title) ? service.title : {};
      meta = {
        title: meta?.title && meta.title !== specifier ? meta.title
          : { ...locales, en: 'Computer use', zh: '自动电脑操作' },
        icon: meta?.icon || service?.icon,
      };
    }
    let id;
    if (meta?.title !== undefined || typeof meta?.icon === 'string') {
      id = metadata.length;
      metadata.push({ title: meta.title, icon: meta.icon });
    }
    references.set(key, id);
    return id;
  }
  return {
    metadata,
    project(provider) {
      if (!provider) return null;
      const { plugin, module, official, extension, mcpServer } = provider;
      const baseUrl = provider.baseUrl ?? ctx.baseUrl;
      return {
        plugin, module, official, extension, mcpServer,
        packageMeta: lookup(plugin, baseUrl),
        moduleMeta: module !== plugin ? lookup(module, baseUrl) : undefined,
      };
    },
  };
}

/** 组装矩阵页所需的完整数据。 */
async function buildInventory(ctx, config, { compact = false } = {}) {
  const tools = ctx.tools;
  const diagnostics = [];
  const roles = await listRoles(ctx, diagnostics);
  const globalCatalog = toolCatalogOf(tools);
  if (globalCatalog === null) {
    diagnostics.push({
      level: 'error',
      text: '工具注册表读取失败，本次矩阵可能不完整；现有会话的掩码保持不变。',
    });
  }
  const presets = optionalService(ctx, 'agentPresets');
  const roleCatalogs = new Map();
  const global = globalCatalog ?? [];
  // A failed mount has no evidence of a preset CUA entry. Keep the global
  // default available for unbound agents without assigning it to this role.
  const fallback = global.filter(tool => !tool.unboundOnly);
  const preview = cuaPreview(ctx, global);
  const canInspectPresets = typeof tools.inspectPreset === 'function' || typeof tools.presetToolCatalog === 'function';
  if (config.discovery && !canInspectPresets) {
    diagnostics.push({ level: 'warn', text: '工具来源跟踪服务尚未加载；当前仅显示全局工具，来源记为未知。请通过插件管理安装完整组合包并重启 DSH。' });
  }
  for (const role of roles) {
    let catalog = fallback;
    role.catalogComplete = globalCatalog !== null && !role.broken && canInspectPresets;
    if (!role.broken && presets && canInspectPresets) {
      const cuaCandidate = preview ? preview(role.id) : null;
      try {
        if (typeof tools.inspectPreset === 'function') {
          const info = await tools.inspectPreset(presets, role.id, cuaCandidate ? [cuaCandidate.name] : []);
          catalog = inheritedTools(info.catalog);
          if (cuaCandidate && info.admittedExtra.has(cuaCandidate.name)) catalog = withCua(catalog, cuaCandidate);
          if (info.rootRestricted) role.rootRestricted = true;
          if (info.completePrompt) role.completePrompt = true;
          if (info.scopedServers?.length) role.scopedServers = info.scopedServers;
        } else {
          catalog = inheritedTools(await tools.presetToolCatalog(presets, role.id));
          if (cuaCandidate) catalog = withCua(catalog, cuaCandidate);
        }
      } catch (error) {
        role.catalogComplete = false;
        diagnostics.push({ level: 'error', text: `读取角色「${role.id}」的工具失败：${error instanceof Error ? error.message : String(error)}` });
      }
    }
    roleCatalogs.set(role.id, catalog.length === global.length && catalog.every((item, i) => sameTool(item, global[i])) ? global : catalog);
  }

  // Catalogs only live for this scan. Reuse the same index for diagnostics,
  // policy counts and serialization. Source ownership is specific to a preset.
  const catalogs = new Set([global, ...roleCatalogs.values()]);
  const failures = [];
  // Each role's own tools create their MCP groups automatically. Feeding a
  // union to every role would also create phantom zero-tool groups elsewhere.
  const disabledServers = new Set();
  const serverNames = discoverMcpServers(ctx, [global], failures, disabledServers);
  if (failures.length) {
    for (const role of roles) role.catalogComplete = false;
    diagnostics.push({ level: 'warn', text: 'MCP 名单读取不完整，已暂停未匹配规则清理。' });
  }
  const positions = new Map(global.map((tool, i) => [tool.name, i]));
  const indexOf = (items, servers = serverNames) => {
    const catalog = catalogForPolicy(config, items, positions);
    return buildToolIndex(config, catalog.map(tool => tool.name), catalog, servers);
  };
  const indexes = new Map([...catalogs].map(items => [items, indexOf(items)]));
  const completeIndexes = new Map();
  const roleIndexOf = (items, role) => {
    if (!role.completePrompt) {
      if (!role.scopedServers) return indexes.get(items);
      return indexOf(items, [...serverNames, ...role.scopedServers]);
    }
    let found = completeIndexes.get(items);
    if (!found) {
      found = indexOf(items, []);
      completeIndexes.set(items, found);
    }
    return found;
  };
  const globalIndex = indexes.get(global);
  const managed = new Set(globalIndex.managed);
  const groupMatches = new Map();
  for (const candidate of config.discovery ? indexes.values() : [globalIndex]) {
    for (const group of candidate.groups) {
      if (!groupMatches.has(group.id)) groupMatches.set(group.id, new Set());
      const matches = groupMatches.get(group.id);
      for (const name of group.tools) {
        matches.add(name);
        managed.add(name);
      }
    }
  }
  const roleIds = new Set(roles.map((role) => role.id));

  // A valid pattern can be idle while its provider is absent. Report only
  // configuration errors here, and retain the group for the next scan.
  for (const group of globalIndex.groups) {
    if (group.automatic) continue;
    if (!SOURCE_ID_PATTERN.test(group.id)) {
      diagnostics.push({ level: 'warn', text: `工具组 id 不合法：${group.id}（页面保存会被拒绝，请用「改名」修正）` });
    }
    if (group.match.length === 0) {
      diagnostics.push({
        level: 'warn',
        text: `工具组「${group.label}」(${group.id}) 的 match 为空，不会匹配任何工具（策略可能比预期更宽）`,
      });
    }
  }
  // An absent provider may just be offline. The page reconciles overrides
  // against the current draft and complete catalogs, never prunes on read.
  const roleViews = roles.map((role) => {
    const entry = roleEntryOf(config, role.id);
    const roleIndex = roleIndexOf(roleCatalogs.get(role.id), role);
    const policy = resolveRolePolicy(config, role.id, roleIndex);
    return {
      id: role.id,
      name: role.name,
      description: role.description,
      isDefault: role.isDefault,
      ...(role.hiddenFromPicker ? { hiddenFromPicker: true } : {}),
      ...(role.legacy ? { legacy: true } : {}),
      broken: role.broken,
      catalogComplete: role.catalogComplete,
      ...(role.rootRestricted ? { rootRestricted: true } : {}),
      ...(role.completePrompt ? { completePrompt: true } : {}),
      ...(role.scopedServers && !role.completePrompt ? { scopedServers: role.scopedServers } : {}),
      configured: entry !== null,
      mode: policy.mode,
      groups: entry === null ? {} : entry.groups,
      tools: entry === null ? {} : entry.tools,
      managed: roleIndex.managed.length,
      visible: policy.visible.size,
      hidden: policy.hidden.size,
    };
  });

  const providerDisplay = makeProviderDisplay(ctx);
  const project = (tool, index) => ({
    name: tool.name, source: index.owner.get(tool.name) ?? null,
    description: tool.description, provider: providerDisplay.project(tool.provider),
    ...(tool.presetOnly || tool.agentLocal ? { presetOnly: true } : {}),
    ...(tool.deferredTools?.length ? { deferredTools: tool.deferredTools } : {}),
  });
  const globalTools = global.map(tool => project(tool, globalIndex));
  // In the opt-in format a number refers to the global row at that position.
  // Omit identical catalogs. Keep scoped shadows even with the same tool name.
  const roleTools = Object.create(null);
  for (const [id, items] of roleCatalogs) {
    if (items === global) {
      if (!compact) roleTools[id] = globalTools;
      continue;
    }
    const index = indexes.get(items);
    roleTools[id] = items.map(tool => {
      const i = positions.get(tool.name);
      if (i !== undefined && sameTool(tool, global[i])) return compact ? i : globalTools[i];
      return project(tool, index);
    });
  }

  const target = configTarget(ctx);

  // 配置里有、但当前名册里已经没有的角色（preset 被卸载/改名）。页面不渲染它们，
  // 但必须原样回传给客户端并在保存时保留，否则一次保存就会静默删掉这些策略。
  // 非法 role id（手改配置才会出现）不回传：否则 normalizeDraft 会拒绝整次保存，
  // 让页面无法保存任何修改；这类条目只保留在磁盘配置里并给一条诊断。
  const orphanRoles = {};
  const installedGroups = new Set();
  for (const [roleId, role] of Object.entries(config.roles)) {
    // Only report installed packages already referenced by this config.
    // A disabled bundle need not contribute anything to the tool catalog.
    for (const id of Object.keys(role.groups)) {
      if (id.startsWith('@plugin/') && tools.exposureBundleNames?.has(id.slice(8))) installedGroups.add(id);
    }
    if (roleIds.has(roleId)) continue;
    if (!isValidRoleId(roleId)) {
      diagnostics.push({ level: 'warn', text: `角色 id 不合法：${roleId}（保存会保留原配置，请修正 cordis.patch.yml）` });
      continue;
    }
    orphanRoles[roleId] = { mode: role.mode, groups: { ...role.groups }, tools: { ...role.tools } };
  }

  return {
    ok: true,
    rowId: ROW_ID,
    // 0.4.1 omits legacyIds from the picker when no legacy preset remains.
    // The registry still exposes its legacy switch regardless of its value.
    ...(presets?.config?.legacyEnabled !== undefined ? { agentMode: true } : {}),
    configVersion: configVersion(config),
    discovery: config.discovery,
    unlisted: config.unlisted,
    mcpServers: serverNames.map((name) => ({
      name,
      toolCount: groupMatches.get(`@mcp/${name}`)?.size ?? 0,
    })),
    ...(disabledServers.size ? { disabledMcpServers: [...disabledServers].sort() } : {}),
    ...(installedGroups.size ? { installedPluginGroups: [...installedGroups].sort() } : {}),
    sources: globalIndex.groups.filter((group) => !group.automatic).map((group) => ({
      id: group.id,
      label: group.label,
      match: group.match,
      toolCount: groupMatches.get(group.id)?.size || 0,
    })),
    roles: roleViews,
    orphanRoles,
    ...(compact ? { catalogFormat: 'refs-v1' } : { tools: globalTools }),
    globalTools,
    roleTools,
    providerMetadata: providerDisplay.metadata,
    managed: managed.size,
    ungrouped: globalIndex.ungrouped,
    diagnostics,
    editable: Boolean(target.entry),
    readonlyReason: target.reason,
    editableHint: target.hint ?? null,
    generatedAt: Date.now(),
  };
}

/** 某角色（或未配置角色）的最终可见清单，供页面预览与验收。 */
async function buildEffective(ctx, config, roleId) {
  const tools = ctx.tools;
  const global = toolCatalogOf(tools);
  if (!global) throw new Error('Unable to read the tool catalog');
  let catalog = global;
  const roles = await listRoles(ctx);
  const role = typeof roleId === 'string' && roleId !== '' ? roleId : null;
  const known = role === null ? false : roles.some((item) => item.id === role);
  if (known) catalog = global.filter(tool => !tool.unboundOnly);
  const presets = optionalService(ctx, 'agentPresets');
  let completePrompt = false;
  let scopedServers = [];
  if (typeof tools.inspectPreset === 'function' || typeof tools.presetToolCatalog === 'function') {
    const preview = cuaPreview(ctx, catalog);
    const cuaCandidate = preview ? preview(role) : null;
    if (known && presets && typeof tools.inspectPreset === 'function') {
      const info = await tools.inspectPreset(presets, role, cuaCandidate ? [cuaCandidate.name] : []);
      catalog = inheritedTools(info.catalog);
      if (cuaCandidate && info.admittedExtra.has(cuaCandidate.name)) catalog = withCua(catalog, cuaCandidate);
      completePrompt = info.completePrompt === true;
      scopedServers = info.scopedServers ?? [];
    } else {
      if (known && presets) catalog = inheritedTools(await tools.presetToolCatalog(presets, role));
      if (cuaCandidate) catalog = withCua(catalog, cuaCandidate);
    }
  }
  catalog = catalogForPolicy(config, catalog, config.discovery ? undefined : new Set(global.map(tool => tool.name)));
  const serverNames = completePrompt ? [] : [...new Set([...discoverMcpServers(ctx, [global, catalog]), ...scopedServers])].sort();
  const index = buildToolIndex(config, catalog.map((tool) => tool.name), catalog, serverNames);
  const policy = resolveRolePolicy(config, role, index);
  return {
    ok: true,
    role,
    known,
    mode: policy.mode,
    configured: policy.configured,
    managed: index.managed.length,
    visible: [...policy.visible].sort(),
    hidden: [...policy.hidden].sort(),
    // 每个已发现 MCP 服务器的提示词可见性（instructions + 服务器名单）。
    servers: [...serverNames].map((name) => ({ name, visible: serverVisibleInView(policy, name) })),
  };
}

export { globalToolNames, toolCatalogOf, discoverMcpServers, listRoles, buildInventory, buildEffective };
