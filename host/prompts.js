import { isObject, serverVisibleInView } from '../policy.js';
import { TAG, optionalService } from './services.js';

/** dsh-mcp-resources 注册的服务器名单 section 名。 */
const RESOURCE_SECTION = 'mcp-resource-servers';
/** 名单 section 的正文标题；上游改名时作为文本兜底识别。 */
const RESOURCE_SECTION_HEADING = '## MCP resource servers';
/** dsh-mcp-client 按服务器注册的 instructions section：mcp:<server>。 */
const MCP_SECTION = /^mcp:([A-Za-z0-9_-]{1,32})(?::tools)?$/;
/** 名单 section 中点名的三个共享资源工具（官方包注册，工具级可隐藏）。 */
const RESOURCE_TOOLS = ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'];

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

function serverHasAdmittedTools(view, server, admittedTools) {
  const candidates = view.serverTools?.get(server);
  return !admittedTools || candidates === undefined || candidates.some((name) => admittedTools.has(name));
}

const promptOrigins = new WeakMap();

function globalMcpPromptNames(context, systemPrompt) {
  if (!context?.toolSet && !context?.toolStep) return undefined;
  try {
    const layers = systemPrompt?.layers;
    const globalSections = layers?.global?.sections;
    if (typeof layers?.chainLayers !== 'function' || typeof globalSections?.keys !== 'function') return undefined;
    const scopedLayers = layers.chainLayers(context.scope);
    if (!Array.isArray(scopedLayers) || scopedLayers.some((layer) => typeof layer.sections?.get !== 'function')) return undefined;
    const names = new Set();
    for (const name of globalSections.keys()) {
      if (typeof name !== 'string' || !MCP_SECTION.test(name)) continue;
      if (scopedLayers.every((layer) => layer.sections.get(name) === undefined)) names.add(name);
    }
    return names;
  } catch {
    // Hosts without this source information can still apply the saved policy.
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

function admittedToolNames(context) {
  const step = context?.toolStep;
  if (!step) return context?.toolSet?.view?.(context?.scope) ?? null;
  const names = new Set(step.declarations.map((tool) => tool.name));
  // PTC declares run_code at the root. Its callable tools are step bindings.
  if (names.has('run_code')) {
    const tools = step.agent.ctx.tools;
    const root = tools.selectBaseRoot?.(step.agent);
    const bindings = root?.bindings?.(step.agent, step) ?? tools.registrations.getAll(step.agent);
    for (const tool of bindings) names.add(tool.name);
  }
  return names;
}

/**
 * 裁剪一次组装结果中的 MCP section。只读不改输入对象；没有变化时原样返回。
 * 读取当轮绑定失败时仍按会话策略过滤。
 */
function filterMcpPresentation(assembly, view, context, globalPromptNames) {
  if (view === null || typeof view !== 'object' || !isObject(assembly) || !Array.isArray(assembly.sections)) {
    return assembly;
  }
  let changed = false;
  let admittedTools;
  const sections = [];
  for (const section of assembly.sections) {
    if (!isObject(section)) {
      sections.push(section);
      continue;
    }
    const name = typeof section.name === 'string' ? section.name : '';
    if (name === 'computer-use:dsh-cua' && view.hideCuaPrompt) {
      changed = true;
      continue;
    }
    const isResource = name === RESOURCE_SECTION
      || (typeof section.text === 'string' && section.text.startsWith(RESOURCE_SECTION_HEADING));
    const server = isResource ? null : MCP_SECTION.exec(name);
    if (admittedTools === undefined && (isResource || server !== null)) {
      // The step's tool set includes other DSH restrictions and conditional activation, including in PTC mode.
      try {
        admittedTools = admittedToolNames(context);
      } catch (error) {
        // Keep applying explicit server rules even if this host cannot expose step bindings.
        console.warn(TAG, 'Cannot read admitted tools', error.message);
        admittedTools = null;
      }
    }
    if (isResource) {
      const text = rebuildResourceSection(section.text, view, admittedTools);
      if (text === section.text) {
        sections.push(section);
        continue;
      }
      changed = true;
      if (text !== null) sections.push({ ...section, text });
      continue;
    }
    if (server !== null && (!serverVisibleInView(view, server[1])
      || (globalPromptNames?.has(name) && !serverHasAdmittedTools(view, server[1], admittedTools)))) {
      changed = true;
      continue;
    }
    sections.push(section);
  }
  return changed ? { ...assembly, sections } : assembly;
}

function trackPromptOrigins(ctx) {
  // DSH collects schema providers after selecting sections and before the
  // presentation waterfall. A later prepended listener may rebind a preset.
  const systemPrompt = optionalService(ctx, 'systemPrompt');
  systemPrompt?.tools?.((context) => {
    const names = globalMcpPromptNames(context, systemPrompt);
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
      if (!active || !shouldHideCua(options?.scope) || !Array.isArray(result?.skills)) return result;
      const skills = result.skills.filter((skill) => !isCuaRuntimeSkill(skill));
      return skills.length === result.skills.length ? result : { ...result, skills };
    };
    const wrappedGet = async function get(name, options) {
      if (!active || name !== 'computer-use') return prevGet.call(this, name, options);
      const result = await prevGet.call(this, name, options);
      if (!result || !shouldHideCua(options?.scope) || !isCuaRuntimeSkill(result)) return result;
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
    const origins = promptOrigins.get(context) ?? globalMcpPromptNames(context, optionalService(ctx, 'systemPrompt'));
    const result = await next();
    return view ? filterMcpPresentation(result, view, context, origins) : result;
  };
}

export {
  filterMcpPresentation, rebuildResourceSection, toolVisibleInView,
  trackPromptOrigins, promptListener, isCuaRuntimeSkill, bindCuaSkillFilter,
};
