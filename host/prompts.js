import { createHash } from 'node:crypto';
import { isObject, MCP_SERVER_NAME, serverVisibleInView } from '../policy.js';
import { TAG, optionalService } from './services.js';
import { matchesCuaEntry } from './cua.js';

/** dsh-mcp-resources 注册的服务器名单 section 名。 */
const RESOURCE_SECTION = 'mcp-resource-servers';
/** 名单 section 的正文标题；上游改名时作为文本兜底识别。 */
const RESOURCE_SECTION_HEADING = '## MCP resource servers';
/** dsh-mcp-client 按服务器注册的 instructions section：mcp:<server>。 */
export const MCP_SECTION = /^mcp:([A-Za-z0-9_-]{1,32})(?::tools)?$/;

// Some connectors (including Tencent Docs) publish a separate naming guide
// under the literal server name. Never strip unrelated sections by name alone.
function sectionServer(name, text) {
  return MCP_SECTION.exec(name)?.[1] ?? (MCP_SERVER_NAME.test(name)
    && typeof text === 'string' && text.includes(`mcp__${name}__*`) ? name : null);
}
/** 名单 section 中点名的三个共享资源工具（官方包注册，工具级可隐藏）。 */
const RESOURCE_TOOLS = ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'];
const CUA_SECTION = 'computer-use:dsh-cua';
const SESSION_QUERY_SECTION = 'tool:session-query';

// The session search bundle publishes a standalone section, independently
// of its tool registrations. Keep the original text on unrestricted steps.
function sessionQueryText(text, view, admittedTools) {
  if (typeof text !== 'string') return text;
  const names = new Set(text.match(/\bsession_(?:search|trace|event_(?:search|trace|read))\b/g));
  const visible = [...names].filter(name => toolVisibleInView(view, name) && (admittedTools?.has(name) ?? true));
  if (visible.length === names.size) return text;
  return visible.length ? 'Available session history tools in this workspace: ' + visible.join(', ') + '.' : null;
}

/** 复刻 dsh-mcp-resources 的名单文本；全部可见时与上游逐字节一致。 */
function resourceSectionText(toolNames, serverNames) {
  const mention = toolNames.length === 1
    ? toolNames[0]
    : `${toolNames.slice(0, -1).join(', ')}, or ${toolNames[toolNames.length - 1]}`;
  return `## MCP resource servers\n\nUse ${mention} with one of these names as the server argument: ${JSON.stringify(serverNames)}.`;
}

/** 策略视图里单个工具的最终可见性（含未受管工具的 mode 回退）。 */
function toolVisibleInView(view, name) {
  if (typeof name !== 'string') return false;
  if (view.visible.has(name)) return true;
  if (view.hidden.has(name)) return false;
  return view.mode !== 'allow';
}

const promptOrigins = new WeakMap();

// Pin the section and its tool registrations to the same layer. For example,
// a resource-only preset section may replace a global server's instructions.
function mcpPromptTools(context, systemPrompt, tools) {
  if (!context?.toolSet && !context?.toolStep) return undefined;
  try {
    const layers = systemPrompt?.layers;
    if (!layers?.global?.sections || typeof layers.chainLayers !== 'function') return undefined;
    const keys = tools?.scopeChainOf?.(context.scope) ?? [];
    const scopes = new Map();
    if (typeof layers.peek === 'function') {
      for (const key of keys) scopes.set(layers.peek(key), key);
    }
    const origins = new Map();
    for (const layer of [layers.global, ...layers.chainLayers(context.scope)]) {
      const global = layer === layers.global;
      const scope = scopes.get(layer);
      const byServer = new Map();
      if (global || scope !== undefined) {
        for (const [name, record] of tools?.exposureRecords?.get(scope) ?? []) {
          const server = record.provider?.mcpServer;
          if (!server) continue;
          if (!byServer.has(server)) byServer.set(server, []);
          byServer.get(server).push(name);
        }
      }
      for (const name of layer.sections.keys()) {
        const server = MCP_SECTION.exec(name)?.[1];
        if (!server) continue;
        const names = byServer.get(server);
        if (names) origins.set(name, names);
        else if (global && !tools?.exposureRecords) origins.set(name, null);
        else origins.delete(name);
      }
    }
    return origins;
  } catch {
    // Hosts without layer metadata can still apply explicit server rules.
    return undefined;
  }
}

/**
 * 重写服务器名单 section 的文本：剔除隐藏的服务器名，只点名可见的资源工具。
 * 返回原文本表示无需改动（保持 KV cache 逐字节一致）；null 表示整节删除。
 */
function rebuildResourceSection(text, view, admittedTools) {
  if (typeof text !== 'string' || text === '') return text;
  const visibleTools = RESOURCE_TOOLS.filter((name) =>
    toolVisibleInView(view, name) && (admittedTools?.has(name) ?? true));
  if (visibleTools.length === 0) return null;
  const listing = / as the server argument: (\[.*\])\.$/.exec(text);
  // If the upstream format changes, a restricted list cannot safely be displayed.
  const unchanged = view.mode !== 'allow' && ![...view.serverPrompts.values()].includes(false)
    && visibleTools.length === RESOURCE_TOOLS.length;
  if (listing === null) return unchanged ? text : null;
  let names;
  try {
    names = JSON.parse(listing[1]);
  } catch {
    return unchanged ? text : null;
  }
  if (!Array.isArray(names)) return unchanged ? text : null;
  // These are resource targets. The server's own tools can be unavailable while resources remain accessible.
  const filtered = names.filter((name) => serverVisibleInView(view, name)).sort();
  if (filtered.length === 0) return null;
  if (filtered.length === names.length && visibleTools.length === RESOURCE_TOOLS.length) return text;
  return resourceSectionText(visibleTools, filtered);
}

// DSH renders raw MCP names in the catalog, but persists exceptions using
// public tool names. Match dsh-mcp-client's normalization and length budget.
function publicMcpName(server, raw) {
  const name = 'mcp__' + server + '__' + raw;
  if (/^[A-Za-z0-9_-]{1,64}$/.test(name)) return name;
  const suffix = createHash('sha256').update(server + '\0' + raw).digest('hex').slice(0, 12);
  return name.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 51) + '_' + suffix;
}

function catalogTool(line, server) {
  return line.startsWith('- ') ? publicMcpName(server, line.slice(2).split(': ', 1)[0]) : null;
}

// Only inspect the official loader's own catalog on preview scans. The names
// are potential future registrations, never entries in an inherited allow list.
export function deferredMcpTools(definition, server) {
  if (!server || definition.name !== 'mcp__' + server + '__load_tools'
    || definition.guidance?.section !== 'mcp:' + server + ':tools'
    || typeof definition.guidance.text !== 'function') return undefined;
  const text = definition.guidance.text();
  if (typeof text !== 'string' || !text.startsWith('### On-demand tools from MCP server ' + server + '\n')) return undefined;
  return text.split('\n').map(line => catalogTool(line, server)).filter(Boolean);
}

function hasHiddenLoaderTools(server, overrides) {
  return overrides && Object.keys(overrides).some(name =>
    overrides[name] === 'off' && name.startsWith('mcp__' + server + '__'));
}

// A manual allow list hides ungrouped MCP sections. A visible loader can
// also have a restricted catalog before it registers any individual tools.
export function hasPromptRestrictions(view) {
  if (!view) return false;
  if (view.mode === 'allow' || view.hideCuaPrompt) return true;
  for (const [server, enabled] of view.serverPrompts ?? []) {
    if (!enabled) return true;
    if (view.serverTools?.get(server)?.includes('mcp__' + server + '__load_tools')
      && hasHiddenLoaderTools(server, view.toolOverrides)) return true;
  }
  return false;
}

function filterLoaderCatalog(text, server, overrides) {
  if (typeof text !== 'string' || !text || !hasHiddenLoaderTools(server, overrides)) return text;
  const lines = text.split('\n');
  let kept = 0;
  const filtered = lines.filter(line => {
    const name = catalogTool(line, server);
    if (!name) return true;
    if (overrides[name] === 'off') return false;
    kept++;
    return true;
  });
  if (filtered.length === lines.length) return text;
  return kept ? filtered.join('\n') : null;
}

const stepAdmissions = new WeakMap();

// Execution hosts can wrap the program or replace it with an unrelated tool.
// Let the PTC registry recognize its own entry and any host-derived copies.
export function offersPtcProgram(root, step) {
  if (typeof root?.bindings !== 'function') return false;
  return typeof root.declaredBy === 'function'
    ? root.declaredBy(step) : step.declarations.some(tool => tool.name === 'run_code');
}

function stepAdmission(step) {
  const cached = stepAdmissions.get(step);
  if (cached) return cached;
  const names = new Set();
  const cua = [];
  const admit = tool => {
    names.add(tool.name);
    if (tool.name === 'cua' || tool.name === 'cua_run_code') cua.push(tool);
  };
  for (const tool of step.declarations) admit(tool);
  // PTC declares run_code at the root. Its callable tools are step bindings.
  if (names.has('run_code')) {
    const tools = step.agent.ctx.tools;
    const root = tools.selectBaseRoot?.(step.agent);
    // A native tool named run_code does not admit the rest of the registry.
    if (offersPtcProgram(root, step)) {
      for (const tool of root.bindings(step.agent, step)) admit(tool);
    }
  }
  const result = { names, cua };
  stepAdmissions.set(step, result);
  return result;
}

export function admittedToolNames(context) {
  return context?.toolStep ? stepAdmission(context.toolStep).names : context?.toolSet?.view?.(context?.scope) ?? null;
}

function admitsCua(view, context, names) {
  if (view.hideCuaPrompt || !view.cuaTool) return false;
  if (!names) return !context?.toolStep && !context?.toolSet;
  if (!context?.toolStep) return names.has(view.cuaTool.name);
  return stepAdmission(context.toolStep).cua.some(entry => matchesCuaEntry(view.cuaTool, entry));
}

/**
 * 裁剪一次组装结果中的 MCP section。只读不改输入对象；没有变化时原样返回。
 * 读取当轮绑定失败时仍按会话策略过滤。
 */
function filterMcpPresentation(assembly, view, context, origins, incremental = false, committed) {
  if (view === null || typeof view !== 'object' || !isObject(assembly) || !Array.isArray(assembly.sections)) {
    return assembly;
  }
  let changed = false;
  let admittedTools;
  const sections = [];
  // DSH 0.3 appends prompt deltas. Omission leaves a previous contribution
  // active. The host emits a retirement only for an already committed name.
  function hide(section) {
    changed = true;
    if (!incremental) return;
    sections.push({
      name: section.name, order: section.order, retire: true, interpolate: false,
      text: `The earlier instructions from ${section.name} no longer apply.`,
    });
  }
  for (const section of assembly.sections) {
    if (!isObject(section) || section.retire === true) {
      sections.push(section);
      continue;
    }
    const name = typeof section.name === 'string' ? section.name : '';
    const isResource = name === RESOURCE_SECTION
      || (typeof section.text === 'string' && section.text.startsWith(RESOURCE_SECTION_HEADING));
    const server = isResource ? null : sectionServer(name, section.text);
    if (admittedTools === undefined && (isResource || server !== null || name === SESSION_QUERY_SECTION || name === CUA_SECTION)) {
      // The step's tool set includes other DSH restrictions and conditional activation, including in PTC mode.
      try {
        admittedTools = admittedToolNames(context);
      } catch (error) {
        // Keep applying explicit server rules even if this host cannot expose step bindings.
        console.warn(TAG, 'Cannot read admitted tools', error instanceof Error ? error.message : String(error));
        admittedTools = null;
      }
    }
    if (name === CUA_SECTION && !admitsCua(view, context, admittedTools)) {
      hide(section);
      continue;
    }
    if (isResource || name === SESSION_QUERY_SECTION) {
      const text = isResource ? rebuildResourceSection(section.text, view, admittedTools)
        : sessionQueryText(section.text, view, admittedTools);
      if (text === section.text) {
        sections.push(section);
        continue;
      }
      if (text === null) hide(section);
      else {
        changed = true;
        sections.push({ ...section, text });
      }
      continue;
    }
    // Connector naming guides can live in a separate plugin, outside the
    // client's registration layer. They describe callable tools, not resources.
    const candidates = origins?.get(name) === null || name === server
      ? view.serverTools?.get(server) : origins?.get(name);
    if (server !== null && (!serverVisibleInView(view, server)
      || (admittedTools && candidates && !candidates.some(tool => admittedTools.has(tool))))) {
      hide(section);
      continue;
    }
    if (server && name === 'mcp:' + server + ':tools') {
      const text = filterLoaderCatalog(section.text, server, view.toolOverrides);
      if (text !== section.text) {
        if (text === null) hide(section);
        else {
          changed = true;
          sections.push({ ...section, text });
        }
        continue;
      }
    }
    sections.push(section);
  }
  // A detached preset can stay installed. Its sections have no disposal
  // event, and a restored session may have no record of their owner at all.
  // Retire only known contributions missing from the current assembly.
  if (incremental && committed?.length) {
    const present = new Set(sections.map(section => section?.name));
    for (const section of committed) {
      const { name, text } = section;
      if (!present.has(name) && (name === RESOURCE_SECTION || name === CUA_SECTION
        || name === SESSION_QUERY_SECTION || sectionServer(name, text) !== null)) hide(section);
    }
  }
  return changed ? { ...assembly, sections } : assembly;
}

function trackPromptOrigins(ctx) {
  // DSH collects schema providers after selecting sections and before the
  // presentation waterfall. A later prepended listener may rebind a preset.
  const systemPrompt = optionalService(ctx, 'systemPrompt');
  systemPrompt?.tools?.((context) => {
    const names = mcpPromptTools(context, systemPrompt, optionalService(ctx, 'tools'));
    if (names) promptOrigins.set(context, names);
    return { schemas: [] };
  });
}

function isCuaRuntimeSkill(skill) {
  return skill?.name === 'computer-use' && skill?.provider === 'dsh-cua' && skill?.source === 'runtime';
}

function bindCuaSkillFilter(ctx, shouldHideCua) {
  if (typeof ctx?.inject !== 'function' || typeof shouldHideCua !== 'function') return;
  ctx.inject(['skills'], (owner) => {
    const target = owner.skills?.[Symbol.for('cordis.original')] ?? owner.skills;
    if (!target || typeof target.snapshot !== 'function' || typeof target.get !== 'function') return;
    let active = true;
    const hadOwnSnapshot = Object.hasOwn(target, 'snapshot');
    const hadOwnGet = Object.hasOwn(target, 'get');
    const prevSnapshot = target.snapshot;
    const prevGet = target.get;
    const wrappedSnapshot = async function snapshot(options) {
      const result = await prevSnapshot.call(this, options);
      if (!active || !Array.isArray(result?.skills) || !result.skills.some(isCuaRuntimeSkill)
        || !shouldHideCua(options?.scope)) return result;
      return { ...result, skills: result.skills.filter((skill) => !isCuaRuntimeSkill(skill)) };
    };
    const wrappedGet = async function get(name, options) {
      if (!active || name !== 'computer-use') return prevGet.call(this, name, options);
      const result = await prevGet.call(this, name, options);
      if (!isCuaRuntimeSkill(result) || !shouldHideCua(options?.scope)) return result;
      return undefined;
    };
    try {
      target.snapshot = wrappedSnapshot;
      target.get = wrappedGet;
    } catch (error) {
      active = false;
      if (target.snapshot === wrappedSnapshot) {
        if (hadOwnSnapshot) target.snapshot = prevSnapshot;
        else delete target.snapshot;
      }
      console.warn(TAG, 'Unable to filter CUA runtime skill', error instanceof Error ? error.message : String(error));
      return;
    }
    owner.effect(() => () => {
      active = false;
      if (target.snapshot === wrappedSnapshot) {
        if (hadOwnSnapshot) target.snapshot = prevSnapshot;
        else delete target.snapshot;
      }
      if (target.get === wrappedGet) {
        if (hadOwnGet) target.get = prevGet;
        else delete target.get;
      }
    }, 'tool-exposure: filter CUA runtime skill');
  });
}

function promptListener(ctx, getView) {
  return async (assembly, context, next) => {
    // Capture both origin and policy before downstream listeners can rebind the agent.
    const view = getView();
    const systemPrompt = optionalService(ctx, 'systemPrompt');
    const origins = promptOrigins.get(context) ?? mcpPromptTools(context, systemPrompt, optionalService(ctx, 'tools'));
    const incremental = !!context?.session && typeof systemPrompt?.systemUpdates === 'function';
    const committed = incremental ? systemPrompt.admission?.stateOf?.(context.session)?.sections : undefined;
    const result = await next();
    return view ? filterMcpPresentation(result, view, context, origins, incremental, committed) : result;
  };
}

export {
  filterMcpPresentation, rebuildResourceSection, toolVisibleInView,
  trackPromptOrigins, promptListener, isCuaRuntimeSkill, bindCuaSkillFilter,
};
