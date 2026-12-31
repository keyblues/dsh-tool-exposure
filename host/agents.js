import { isDeepStrictEqual } from 'node:util';
import { buildToolIndex, catalogForPolicy, resolveRolePolicy, roleEntryOf } from '../policy.js';
import { CUA_BUNDLE } from '../providers.js';
import { matchesCuaEntry } from './cua.js';
import { readSessionPolicy, sessionPolicyPath, writeSessionPolicy } from '../session-policy.js';
import { TAG, optionalService, liveAgents } from './services.js';
import { promptListener, bindCuaSkillFilter, hasPromptRestrictions, offersPtcProgram } from './prompts.js';
import { normalizeConfig } from './config.js';
import { toolCatalogOf, discoverMcpServers } from './catalog.js';

/** 每个 agent 对象上的状态槽（Symbol.for 保证跨插件实例/模块重载可复用）。 */
const APPLIED = Symbol.for('dsh-tool-exposure.applied');
const POLICY_SNAPSHOT = Symbol.for('dsh-tool-exposure.policy-snapshot');
const STARTED = Symbol.for('dsh-tool-exposure.started');
const LEGACY = Symbol.for('dsh-tool-exposure.legacy');
/** 提示词过滤器（system-prompt/assemble 作用域监听器）的清理函数。 */
const PROMPT_FILTER = Symbol.for('dsh-tool-exposure.prompt-filter');
/** waterfall 过滤时读取的当次策略视图（mode + 工具可见集 + 服务器提示词可见性）。 */
const POLICY_VIEW = Symbol.for('dsh-tool-exposure.policy-view');

/**
 * 每个 agent 的插件状态。用 WeakMap 而不是 agent 上的 Symbol 属性：agent 可能被
 * freeze / 只读代理包住，属性写入会静默失败，导致每次 apply 都重复注册一层
 * 永不解绑的 restriction（restrict 取交集，之后放宽配置也永远不生效）。
 * WeakMap 挂在 globalThis 的 Symbol 槽上，保证插件禁用/启用、HMR 产生的新模块
 * 实例仍能读到旧实例写入的状态（否则页面上的“解除现有会话策略”会 lift 不到旧掩码）。
 */
const AGENT_STATE_KEY = Symbol.for('dsh-tool-exposure.agent-state');
const AGENT_STATE =
  globalThis[AGENT_STATE_KEY] instanceof WeakMap ? globalThis[AGENT_STATE_KEY] : (globalThis[AGENT_STATE_KEY] = new WeakMap());

function setAgentState(agent, symbol, value) {
  if (agent === null || typeof agent !== 'object') return false;
  let state = AGENT_STATE.get(agent);
  if (state === undefined) {
    state = {};
    AGENT_STATE.set(agent, state);
  }
  state[symbol] = value;
  return true;
}

function readAgentState(agent, symbol) {
  if (agent === null || typeof agent !== 'object') return undefined;
  const state = AGENT_STATE.get(agent);
  return state === undefined ? undefined : state[symbol];
}

/** 读取会话当前绑定的 preset，未绑定时使用未列出角色的规则。 */
function roleOfAgent(ctx, agent) {
  const presets = optionalService(ctx, 'agentPresets');
  if (!presets || typeof presets.composedPreset !== 'function') return null;
  // A failed lookup is not an unbound preset. Abort resolution and keep the previous mask.
  const id = presets.composedPreset(agent.ctx);
  return typeof id === 'string' && id !== '' ? id : null;
}

/** 宿主在 agent.ctx 上持有限制，插件也持有同一个限制的清理函数。 */
function attachRestriction(ctx, agent, tools, filter) {
  const removeRestriction = tools.restrict(filter);
  let dispose;
  try {
    dispose = ctx.effect(() => () => {
      if (readAgentState(agent, APPLIED)?.dispose === dispose) setAgentState(agent, APPLIED, undefined);
      return removeRestriction();
    }, 'tool-exposure: release agent restriction');
  } catch (error) {
    removeRestriction();
    throw error;
  }
  return dispose;
}

/**
 * 为一个 agent 注册作用域内的 system-prompt/assemble 监听器。
 *
 * 通过 agent.ctx 注册（Cordis 的 traceable 绑定让监听器带上 agent 作用域
 * 标签），宿主只会把该作用域（含子代理）的组装事件派发给它。已注册时直接
 * 复用；agent.ctx.on 不可用（测试桩）时静默跳过。
 */
function attachAgentPromptFilter(ctx, agent) {
  if (agent === null || typeof agent !== 'object') return null;
  const existing = readAgentState(agent, PROMPT_FILTER);
  if (existing !== undefined) return existing;
  const agentCtx = agent.ctx;
  if (typeof agentCtx?.on !== 'function') return null;
  const listener = promptListener(ctx, () => readAgentState(agent, POLICY_VIEW));
  const off = agentCtx.on('system-prompt/assemble', listener, { prepend: true });
  let dispose;
  try {
    dispose = ctx.effect(() => () => {
      if (readAgentState(agent, PROMPT_FILTER)?.dispose === dispose) setAgentState(agent, PROMPT_FILTER, undefined);
      return off();
    }, 'tool-exposure: release agent prompt filter');
  } catch (error) {
    try {
      off();
    } catch {
      /* 注册环境已失效 */
    }
    throw error;
  }
  const record = { dispose };
  setAgentState(agent, PROMPT_FILTER, record);
  return record;
}

function policyPathOf(ctx, agent) {
  const profileDir = optionalService(ctx, 'pluginPackages')?.resolution?.profileDir;
  return sessionPolicyPath(profileDir, agent.session);
}

function restoreAgentPolicy(ctx, agent, pending) {
  // Retain the original policy intent if local storage fails and the plugin reloads before a retry.
  setAgentState(agent, POLICY_SNAPSHOT, pending);
  const filename = policyPathOf(ctx, agent);
  // A live session can precede profile resolution. Keep it pending until we
  // can distinguish a missing file from a missing profile.
  if (filename === null && pending.existingOnly && agent.session?.id && Number.isSafeInteger(agent.session.header?.createdAt)) {
    return null;
  }
  const saved = readSessionPolicy(filename);
  if (saved?.released === true || (saved === null && pending.existingOnly === true)) {
    releaseAgent(agent);
    setAgentState(agent, POLICY_SNAPSHOT, undefined);
    setAgentState(agent, LEGACY, true);
    return null;
  }
  // v1 files contain normalized rules. Do not turn a truncated role or a
  // malformed override into a wider policy by applying YAML defaults.
  const config = saved === null ? pending.config : normalizeConfig(saved.config);
  if (saved !== null && !isDeepStrictEqual(saved.config, config)) {
    throw new Error('Invalid saved session tool exposure policy');
  }
  const snapshot = { config, filename };
  if (saved === null) writeSessionPolicy(filename, { config: snapshot.config });
  setAgentState(agent, POLICY_SNAPSHOT, snapshot);
  return snapshot;
}

// DSH 0.3 includes can change in place without emitting tools/change.
// Membership affects the mask. For CUA also retain definition identity so
// replacing a program under the same name refreshes the guidance checks.
function captureInclusions(tools, chain) {
  if (!tools.exposureIncludes?.size) return { stamp: null };
  const captured = new Map();
  const names = [];
  let cuaEntries;
  for (const scope of [undefined, ...chain.slice(1)]) {
    for (const { source, provider } of tools.exposureIncludes.get(scope) ?? []) {
      // A provider can offer a different subset to each agent without
      // changing its unscoped catalog, including a shadow of a global name.
      const entries = source.getAll(chain[0]);
      captured.set(source, entries);
      names.push(entries.map(tool => tool.name));
      if (provider?.plugin === CUA_BUNDLE) (cuaEntries ??= []).push(...entries);
    }
  }
  return { captured, stamp: JSON.stringify(names), cuaEntries };
}

function sameEntries(current, previous) {
  if (!current || !previous) return current === previous;
  return current.length === previous.length && current.every((entry, i) => entry === previous[i]);
}

/** 显式 force 使用当前配置替换会话快照。角色和继承工具始终读取当前绑定。 */
function applyAgentPolicy(ctx, agent, config, options = {}) {
  if (!agent || typeof agent !== 'object') return false;
  const force = options.force === true;
  if (!force && readAgentState(agent, LEGACY) === true) return false;
  let snapshot = readAgentState(agent, POLICY_SNAPSHOT);
  if (force) snapshot = { config, filename: policyPathOf(ctx, agent) };
  else if (snapshot?.filename === undefined || (snapshot.filename === null && agent.session && policyPathOf(ctx, agent))) {
    snapshot = restoreAgentPolicy(ctx, agent, snapshot ?? { config });
  }
  if (snapshot === null) return false;
  const tools = agent.ctx?.tools;
  if (typeof tools?.restrict !== 'function') {
    throw new Error('Agent tools service is unavailable');
  }

  const roleId = roleOfAgent(ctx, agent);
  const registry = tools.exposureRecords ?? tools.registrations ?? tools;
  // Included registries can change their entries without calling tools.register().
  const revision = tools.catalogRevision;
  const scopeChain = tools.agentToolScopeChain?.(agent);
  const { captured, stamp, cuaEntries } = captureInclusions(tools, scopeChain ?? []);
  const previous = readAgentState(agent, APPLIED);
  const sameRegistry = previous?.registry === registry;
  const previousPrompt = readAgentState(agent, PROMPT_FILTER);
  const promptReady = previousPrompt !== undefined || typeof agent.ctx?.on !== 'function';
  if (!force && sameRegistry && promptReady && previous.roleId === roleId && previous.config === snapshot.config
    && revision !== undefined && previous.revision === revision && previous.stamp === stamp
    && sameEntries(cuaEntries, previous.cuaEntries) && scopeChain && sameEntries(scopeChain, previous.scopeChain)) return true;

  const live = toolCatalogOf(tools, agent, captured);
  if (live === null) throw new Error('Unable to read the agent tool catalog');
  const catalog = catalogForPolicy(snapshot.config, live);
  const names = catalog.map((tool) => tool.name);
  const servers = discoverMcpServers(ctx, [catalog]);
  const index = buildToolIndex(snapshot.config, names, catalog, servers);
  const policy = resolveRolePolicy(snapshot.config, roleId, index);
  // Deferred tools do not enter the registry until the agent calls load_tools.
  if (snapshot.config.discovery) policy.toolOverrides = roleEntryOf(snapshot.config, roleId)?.tools;
  if (snapshot.config.discovery && typeof tools.toolCatalog === 'function' && !tools.exposureRecords) {
    // Older registries can return a root-filtered agent catalog.
    for (const tool of toolCatalogOf(tools) ?? []) {
      const server = tool.provider?.mcpServer;
      if (server && !policy.serverTools.has(server)) policy.serverTools.set(server, []);
    }
  }
  // 自动发现覆盖所有继承工具。用 allow 让晚注册的工具在重算前保持隐藏。
  // 手工分组保留未匹配工具的宿主可见性，继续使用 deny。
  const allow = snapshot.config.discovery && policy.mode === 'allow';
  // Only inherited names are valid in a DSH allow list. A deny list can
  // include the local name and protects any inherited fallback of that name.
  const local = catalog.filter(tool => tool.agentLocal);
  const localNames = new Set(local.map(tool => tool.name));
  const hiddenLocal = new Set([...localNames].filter(name => policy.hidden.has(name)));
  const mask = allow ? [...policy.visible].filter(name => !localNames.has(name)) : [...policy.hidden];
  const signature = (roleId ?? '') + '|' + (allow ? 'allow:' : '') + mask.join(',');
  const replaceMask = !sameRegistry || previous.roleId !== roleId || previous.signature !== signature;
  let dispose = previous?.dispose ?? null;
  if (replaceMask) {
    const filter = allow ? { allow: mask } : mask.length ? { deny: mask } : null;
    dispose = filter ? attachRestriction(ctx, agent, tools, filter) : null;
  }
  let prompt;
  try {
    prompt = attachAgentPromptFilter(ctx, agent);
    if (force) writeSessionPolicy(snapshot.filename, { config: snapshot.config });
  } catch (error) {
    try {
      if (replaceMask) dispose?.();
    } finally {
      if (previousPrompt === undefined) prompt?.dispose();
    }
    throw error;
  }
  // Commit the policy together once the replacement mask, filter and persistent snapshot are ready.
  if (replaceMask) {
    try {
      previous?.dispose?.();
    } catch {
      /* 旧作用域可能已经销毁 */
    }
  }
  setAgentState(agent, APPLIED, {
    signature, roleId, dispose, registry, revision, stamp, cuaEntries, scopeChain, config: snapshot.config, hiddenLocal,
  });
  // Manual groups may leave CUA unmanaged. Identify it independently of
  // group membership, using the provider in the current agent's scope.
  policy.cuaTool = live.find(tool => tool.provider?.plugin === CUA_BUNDLE
    && (tool.name === 'cua_run_code' || tool.name === 'cua'));
  policy.hideCuaPrompt = policy.hidden.has(policy.cuaTool?.name);
  setAgentState(agent, POLICY_VIEW, policy);
  if (force) {
    setAgentState(agent, POLICY_SNAPSHOT, snapshot);
    setAgentState(agent, LEGACY, false);
  }
  return true;
}

/** 插件加载时，已有会话只恢复自己原有的持久化策略。 */
function prepareLiveAgentPolicies(ctx, config) {
  for (const agent of liveAgents(ctx)) {
    if (readAgentState(agent, POLICY_SNAPSHOT) === undefined && readAgentState(agent, LEGACY) !== true) {
      setAgentState(agent, POLICY_SNAPSHOT, { config, existingOnly: true });
    }
  }
}

/** 工具目录变化后按各会话自己的快照重算。 */
function refreshAgentPolicies(ctx) {
  for (const agent of liveAgents(ctx)) {
    const snapshot = readAgentState(agent, POLICY_SNAPSHOT);
    if (snapshot === undefined) continue;
    try {
      applyAgentPolicy(ctx, agent, snapshot.config);
    } catch (error) {
      console.warn(`${TAG} resync failed for one agent: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/** 解除所有 live agent 上由本插件注册的 restriction（矩阵页的逃生按钮）。 */
function liftAllRestrictions(ctx) {
  let lifted = 0;
  const failures = [];
  for (const agent of liveAgents(ctx)) {
    const snapshot = readAgentState(agent, POLICY_SNAPSHOT);
    if (snapshot !== undefined) {
      try {
        const filename = snapshot.filename ?? policyPathOf(ctx, agent);
        writeSessionPolicy(filename, { released: true });
      } catch (error) {
        failures.push(error);
        continue;
      }
    }
    const filtersPrompt = readAgentState(agent, PROMPT_FILTER) && hasPromptRestrictions(readAgentState(agent, POLICY_VIEW));
    if (readAgentState(agent, APPLIED)?.dispose || filtersPrompt) lifted++;
    releaseAgent(agent);
    setAgentState(agent, LEGACY, true);
    setAgentState(agent, POLICY_SNAPSHOT, undefined);
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, `已解除 ${lifted} 个会话的工具限制，${failures.length} 个会话的解除状态保存失败：${failures[0].message}`);
  }
  return lifted;
}

function releaseAgent(agent) {
  for (const slot of [APPLIED, PROMPT_FILTER]) {
    try {
      readAgentState(agent, slot)?.dispose?.();
    } catch (error) {
      console.warn(TAG, 'Unable to release agent effect', error instanceof Error ? error.message : String(error));
    }
    setAgentState(agent, slot, undefined);
  }
  setAgentState(agent, POLICY_VIEW, undefined);
}

function describeAgents(ctx, config) {
  return liveAgents(ctx).map(agent => {
    const role = roleOfAgent(ctx, agent);
    const applied = readAgentState(agent, APPLIED);
    const view = readAgentState(agent, POLICY_VIEW);
    let policy = view;
    if (!policy) {
      const saved = readAgentState(agent, POLICY_SNAPSHOT)?.config ?? config;
      const catalog = catalogForPolicy(saved, toolCatalogOf(agent.ctx.tools, agent) ?? []);
      policy = resolveRolePolicy(saved, role, buildToolIndex(saved, catalog.map(t => t.name), catalog));
    }
    return {
      id: String(agent.id), role, mode: policy.mode,
      managed: policy.visible.size + policy.hidden.size,
      denyCount: policy.hidden.size,
      applied: applied?.signature ?? null,
      promptFilter: !!readAgentState(agent, PROMPT_FILTER),
      promptHiddenServers: view ? [...view.serverPrompts].filter(([, visible]) => !visible).map(([name]) => name).sort() : [],
      started: readAgentState(agent, STARTED) === true,
      legacy: readAgentState(agent, LEGACY) === true,
    };
  });
}

function forceApply(ctx, config) {
  return liveAgents(ctx).map(agent => {
    const id = String(agent.id);
    let role = null;
    try {
      role = roleOfAgent(ctx, agent);
      applyAgentPolicy(ctx, agent, config, { force: true });
      return { id, role, ok: true, applied: readAgentState(agent, APPLIED)?.signature ?? null };
    } catch (error) {
      return { id, role, ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
}

function shouldHideCuaForScope(ctx, scope) {
  if (!scope || typeof scope !== 'object') return false;
  const tools = optionalService(ctx, 'tools');
  const chain = tools?.scopeChainOf?.(scope) ?? (scope.ctx ? tools?.agentToolScopeChain?.(scope) : undefined) ?? [scope];
  for (const layer of chain) {
    try {
      tools?.beforeResolution?.(layer);
    } catch {
      // Only a previously applied policy can be used during a preset outage.
      if (!readAgentState(layer, POLICY_VIEW)) return true;
    }
    const view = readAgentState(layer, POLICY_VIEW);
    if (view === undefined) continue;
    if (view.hideCuaPrompt || !view.cuaTool) return true;
    if (!tools) return true;
    if (!tools.selectBaseRoot) return false;
    try {
      // Skills precede ToolStep.capture(). Use the host's root guard so both
      // PTC bindings and native registrations use the policy refreshed above.
      return tools.callRoot(() => {
        const root = tools.selectBaseRoot(layer);
        const selected = tools.selectRoot(layer);
        if (typeof root.bindings === 'function') {
          // A host registry can withdraw the program while its bindings remain.
          if (selected !== root && !offersPtcProgram(root, { declarations: selected.getAll(layer) })) return true;
          return !root.bindings(layer).some(entry => matchesCuaEntry(view.cuaTool, entry));
        }
        return !matchesCuaEntry(view.cuaTool, selected.get(view.cuaTool.name, layer));
      });
    } catch {
      // An unavailable root must not expose CUA or break unrelated skills.
      return true;
    }
  }
  return false;
}

function bindAgents(ctx, config) {
  bindCuaSkillFilter(ctx, (scope) => shouldHideCuaForScope(ctx, scope));
  ctx.on('agent/created', (payload) => {
    const agent = payload && payload.agent;
    if (!agent) return;
    try {
      applyAgentPolicy(ctx, agent, config);
    } catch (error) {
      console.warn(`${TAG} apply on agent/created failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  });

  // 工具服务在请求采集工具前同步调用。规则应用失败时由 DSH 终止这一轮请求。
  ctx.on('dsh-tool-exposure/before-tool-resolution', (agent) => {
    applyAgentPolicy(ctx, agent, config);
  });
  ctx.on('agent/disposed', ({ agent }) => {
    if (!agent) return;
    releaseAgent(agent);
    AGENT_STATE.delete(agent);
  });

  // 诊断页展示会话是否已经开始处理消息。
  ctx.on('agent/inbox/claimed', (payload) => {
    const agent = payload && payload.agent;
    if (agent) setAgentState(agent, STARTED, true);
  });

  // 宿主先发 tools/change，再由来源记录服务写入元数据。合并同一轮的注册变化，
  // 并忽略更新限制自身产生的通知。
  ctx.effect(() => {
    let queued = false;
    let active = true;
    const off = ctx.on('tools/change', () => {
      if (queued) return;
      queued = true;
      queueMicrotask(() => {
        if (!active) return;
        try {
          refreshAgentPolicies(ctx);
        } catch (error) {
          console.warn(`${TAG} resync failed: ${error instanceof Error ? error.message : String(error)}`);
        } finally {
          queued = false;
        }
      });
    });
    return () => {
      active = false;
      off();
    };
  }, 'tool-exposure: tools/change resync');

  // 配置热重载后按原快照恢复限制。安装前已存在的会话保留宿主状态。
  try {
    prepareLiveAgentPolicies(ctx, config);
    refreshAgentPolicies(ctx);
  } catch (error) {
    console.warn(`${TAG} unable to restore live agent policies: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export {
  bindAgents, describeAgents, forceApply, applyAgentPolicy, liftAllRestrictions,
  prepareLiveAgentPolicies, refreshAgentPolicies, attachAgentPromptFilter, shouldHideCuaForScope,
  readAgentState, setAgentState, APPLIED, LEGACY, PROMPT_FILTER, POLICY_VIEW, STARTED,
};
