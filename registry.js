import { ToolsService } from '@deepseek-ai/dsh-tools';
import { createScope, scopeChainOf, scopeOf } from '@deepseek-ai/dsh-scope';
import { CUA_BUNDLE, providerFromContext, extensionRows, bundleProvider } from './providers.js';
import { agentCuaTool, withCua } from './host/cua.js';
import { MCP_SERVER_NAME } from './policy.js';
import { optionalService } from './host/services.js';
import { admittedToolNames, deferredMcpTools, MCP_SECTION } from './host/prompts.js';
import { APPLIED, readAgentState } from './host/agents.js';

const PROBE_NAME = '__dsh_tool_exposure_probe__';

function inspectPrompt(systemPrompt, scope) {
  const fallback = { completePrompt: false, scopedServers: [] };
  try {
    const layers = systemPrompt?.layers;
    if (!layers?.global?.sections || typeof layers.chainLayers !== 'function') return fallback;
    const sectionByName = new Map();
    const scopedServers = new Set();
    for (const layer of [layers.global, ...layers.chainLayers(scope)]) {
      if (!layer?.sections || typeof layer.sections.entries !== 'function') continue;
      for (const [name, entries] of layer.sections.entries()) {
        // An instructions-only preset client has no tool registration.
        if (layer !== layers.global && typeof name === 'string') {
          const match = MCP_SECTION.exec(name);
          if (match) scopedServers.add(match[1]);
        }
        if (Array.isArray(entries)) {
          for (const entry of entries) sectionByName.set(name, entry?.definition ?? entry);
        } else if (entries) {
          sectionByName.set(name, entries?.definition ?? entries);
        }
      }
    }
    const completePrompt = [...sectionByName.values()].some(section => section?.complete === true);
    return { completePrompt, scopedServers: [...scopedServers].sort() };
  } catch {
    return fallback;
  }
}

// A preset may register a resource provider directly, with neither dedicated
// tools nor an mcp:<server> section. Read its names before the scope unmounts.
function inspectPresetPrompt(ctx, scope) {
  const info = inspectPrompt(optionalService(ctx, 'systemPrompt'), scope);
  if (info.completePrompt) return info;
  const layers = optionalService(ctx, 'mcpResources')?.layers;
  if (typeof layers?.chainLayers !== 'function') return info;
  const names = new Set(info.scopedServers);
  for (const layer of layers.chainLayers(scope) ?? []) {
    for (const name of layer?.servers?.keys?.() ?? []) {
      if (typeof name === 'string' && MCP_SERVER_NAME.test(name)) names.add(name);
    }
  }
  return { ...info, scopedServers: [...names].sort() };
}

// Rebinding a role need not emit tools/change. Refresh even for a direct
// registration read, without re-entering a provider or a captured step.
class PolicyTools extends ToolsService {
  resolving = new WeakSet();

  beforeResolution(scope) {
    if (!scope?.ctx || scopeOf(scope.ctx) !== scope || this.resolving.has(scope)) return;
    this.resolving.add(scope);
    try {
      this.ctx.emit('dsh-tool-exposure/before-tool-resolution', scope);
    } finally {
      this.resolving.delete(scope);
    }
  }
}

// DSH 0.4 exposes the former registered() hook as getRegistration(). Override
// only the host's actual lookup so older hosts keep their original API.
const registrationLookup = typeof ToolsService.prototype.getRegistration === 'function' ? 'getRegistration' : 'registered';

// DSH 0.2 resolves a ToolSet. DSH 0.3+ captures a ToolStep from the selected
// root's getAll(agent). Keep each host's native API and root selection intact.
const StepTools = typeof ToolsService.prototype.setRoot === 'function' ? class extends PolicyTools {
  exposureRoots = new WeakMap();
  exposureUnscoped = {};
  rootProbe = null;

  // DSH 0.3+ exempts a scope's own registrations from restrict(). Apply the
  // local CUA and on-demand MCP decisions before native and PTC roots read registrations.
  visible(scope) {
    if (this.rootProbe && this.rootProbe.scope === scope) return this.rootProbe.candidates;
    if (!this.callingRoot) this.beforeResolution(scope);
    const candidates = super.visible(scope);
    const hidden = readAgentState(scope, APPLIED)?.hiddenLocal;
    if (hidden) for (const name of hidden) candidates.delete(name);
    return candidates;
  }

  [registrationLookup](name, scope) {
    if (this.rootProbe && this.rootProbe.scope === scope) return this.rootProbe.candidates.get(name);
    if (!this.callingRoot && !this.renderingGuidance) this.beforeResolution(scope);
    if (readAgentState(scope, APPLIED)?.hiddenLocal?.has(name)) return undefined;
    return super[registrationLookup](name, scope);
  }

  // DSH renders shared tool guidance from registrations before applying the
  // selected root. Pass it only this step's declarations and PTC bindings.
  guidanceText(tools, guidance, context) {
    if (context.toolStep?.agent === context.scope && readAgentState(context.scope, APPLIED)) {
      const names = admittedToolNames(context);
      tools = tools.filter(tool => names.has(tool.name));
    }
    const previous = this.renderingGuidance;
    this.renderingGuidance = true;
    try {
      return super.guidanceText(tools, guidance, context);
    } finally {
      this.renderingGuidance = previous;
    }
  }

  setRoot(registry) {
    const ctx = this.ctx;
    const key = scopeOf(ctx) ?? this.exposureUnscoped;
    const record = { registry };
    return ctx.effect(() => {
      const previous = this.exposureRoots.get(key);
      this.exposureRoots.set(key, record);
      this.catalogRevision += 1;
      this.presetCatalogs.clear();
      let unset;
      try {
        unset = super.setRoot(registry);
      } catch (error) {
        if (this.exposureRoots.get(key) === record) {
          if (previous === undefined) this.exposureRoots.delete(key);
          else this.exposureRoots.set(key, previous);
          this.catalogRevision += 1;
          this.presetCatalogs.clear();
        }
        throw error;
      }
      return () => {
        if (this.exposureRoots.get(key) === record) {
          record.registry = undefined;
          this.catalogRevision += 1;
          this.presetCatalogs.clear();
        }
        return unset();
      };
    }, 'tool-exposure: root registration');
  }

  selectExposureRoot(scope) {
    for (const key of [...scopeChainOf(scope), this.exposureUnscoped]) {
      const record = this.exposureRoots.get(key);
      if (record !== undefined) return { found: true, registry: record.registry };
    }
    return { found: false, registry: undefined };
  }

  filterByRoot(scope, records, extraNames = []) {
    const { found, registry: root } = this.selectExposureRoot(scope);
    if (!found) return { records, extra: new Set(extraNames), rootRestricted: false };
    if (!root) throw new Error('Selected root tool registry is unavailable');
    const candidates = new Map();
    for (const [name, record] of records) candidates.set(name, record.definition);
    for (const name of extraNames) {
      if (!candidates.has(name)) candidates.set(name, { name, description: '' });
    }
    if (!candidates.has(PROBE_NAME)) candidates.set(PROBE_NAME, { name: PROBE_NAME, description: '' });
    const previous = this.rootProbe;
    this.rootProbe = { scope, candidates };
    let offered;
    try {
      offered = typeof root.bindings === 'function' ? root.bindings(scope) : root.getAll(scope);
    } finally {
      this.rootProbe = previous;
    }
    if (typeof root.bindings !== 'function' && Array.isArray(offered) && offered.length === 1
      && offered[0]?.name === 'run_code' && !records.has('run_code')) {
      return { records, extra: new Set(extraNames), rootRestricted: false };
    }
    const allowed = new Set((Array.isArray(offered) ? offered : []).map(tool => tool?.name).filter(Boolean));
    const kept = new Map();
    for (const [name, record] of records) {
      if (allowed.has(name)) kept.set(name, record);
    }
    const extra = new Set(extraNames.filter(name => allowed.has(name)));
    const rootRestricted = kept.size < records.size || extra.size < extraNames.length || !allowed.has(PROBE_NAME);
    return { records: kept, extra, rootRestricted };
  }

  get(name, scope) {
    this.beforeResolution(scope);
    return super.get(name, scope);
  }

  getAll(scope) {
    this.beforeResolution(scope);
    return super.getAll(scope);
  }

  // AgentToolRegistry exposes its complete catalog without a viewer. The root
  // still decides which of those tools are available to a particular agent.
  include(source) {
    const ctx = this.ctx;
    const scope = scopeOf(ctx);
    const provider = providerFromContext(ctx, scope);
    return ctx.effect(() => {
      const remove = super.include(source);
      let sources = this.exposureIncludes.get(scope);
      if (!sources) this.exposureIncludes.set(scope, (sources = new Set()));
      const entry = { source, provider };
      sources.add(entry);
      this.catalogRevision += 1;
      this.presetCatalogs.clear();
      return () => {
        if (sources.delete(entry)) {
          if (!sources.size) this.exposureIncludes.delete(scope);
          this.catalogRevision += 1;
          this.presetCatalogs.clear();
        }
        return remove();
      };
    }, 'tool-exposure: included registry');
  }
} : class extends PolicyTools {
  get(name, scope, toolSet) {
    if (!toolSet) this.beforeResolution(scope);
    return super.get(name, scope, toolSet);
  }

  executable(name, scope, toolSet) {
    if (!toolSet) this.beforeResolution(scope);
    return super.executable(name, scope, toolSet);
  }

  definitions(scope, toolSet) {
    if (!toolSet) this.beforeResolution(scope);
    return super.definitions(scope, toolSet);
  }

  async resolve(context) {
    context.signal.throwIfAborted();
    this.beforeResolution(context.agent);
    return super.resolve(context);
  }
};

/** Official ToolsService with registration-owned provider metadata and preset catalog reads. */
class ToolExposureRegistry extends StepTools {
  // DSH 0.3+ owns "registrations" and passes it to native and PTC roots.
  exposureRecords = new Map();
  exposureIncludes = new Map();
  extensionRows = new Map();
  // A disabled bundle can still own saved preferences. This cache only
  // informs the editor, never tool attribution or admission.
  exposureBundleNames = new Set();
  catalogRevision = 0;
  presetCatalogs = new Map();

  /** Preserve official registration behavior and release its metadata with the same disposer. */
  register(definition, options = {}) {
    const ctx = this.ctx;
    const scope = scopeOf(ctx);
    const provider = providerFromContext(ctx, scope, definition.name);
    return ctx.effect(() => {
      const unregister = super.register(definition, options);
      let records = this.exposureRecords.get(scope);
      if (records === undefined) this.exposureRecords.set(scope, (records = new Map()));
      const record = { definition, provider };
      records.set(definition.name, record);
      this.catalogRevision += 1;
      this.presetCatalogs.clear();
      return () => {
        if (records.get(definition.name) === record) {
          records.delete(definition.name);
          if (records.size === 0) this.exposureRecords.delete(scope);
          this.catalogRevision += 1;
          this.presetCatalogs.clear();
        }
        return unregister();
      };
    }, 'tool-exposure: tool registration');
  }

  /** Collect inherited registrations before restrictions, root filtering, and local CUA. */
  collectRecords(scope, captured) {
    const records = new Map();
    const cuaDefaults = [];
    for (const layer of [undefined, ...scopeChainOf(scope).slice(1).reverse()]) {
      const add = (name, record) => {
        // The same official definition can be published both in the global
        // catalog and explicitly by a preset. A same-name shadow is not shared.
        const presetOnly = layer !== undefined && !(record.provider?.plugin === CUA_BUNDLE
          && cuaDefaults.some(source => source.get(name) === record.definition));
        records.set(name, presetOnly ? { ...record, presetOnly: true } : record);
      };
      for (const { source, provider } of this.exposureIncludes.get(layer) || []) {
        // Previews normally need the full catalog. DSH 0.4.1's global CUA
        // fallback only applies to unbound agents, never to a preset that
        // omitted the tool. Live reads always use the captured subset.
        const fallback = layer === undefined && provider?.plugin === CUA_BUNDLE;
        if (fallback) cuaDefaults.push(source);
        const entries = captured?.get(source) ?? (fallback ? source.getAll(scope) : source.getAll());
        for (const definition of entries) {
          const record = { definition, provider };
          if (fallback && scope === undefined) record.unboundOnly = true;
          add(definition.name, record);
        }
      }
      for (const [name, record] of this.exposureRecords.get(layer) || []) add(name, record);
    }
    return records;
  }

  projectRecords(records, preview = false) {
    return [...records].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0).map(([name, record]) => ({
      name,
      description: typeof record.definition.description === 'string' ? record.definition.description : '',
      provider: bundleProvider(record.provider, this.extensionRows),
      ...(record.presetOnly ? { presetOnly: true } : {}),
      ...(record.unboundOnly ? { unboundOnly: true } : {}),
      // Only live policies need the identity. Never serialize executable definitions.
      ...(!preview && record.provider?.plugin === CUA_BUNDLE ? { definition: record.definition } : {}),
      ...(preview && record.provider?.mcpServer
        ? { deferredTools: deferredMcpTools(record.definition, record.provider.mcpServer) } : {}),
    }));
  }

  /** Read inherited registrations before restrictions and before adding local CUA. */
  toolCatalog(scope, captured) {
    let records = this.collectRecords(scope, captured);
    if (scope !== undefined && typeof this.filterByRoot === 'function') {
      records = this.filterByRoot(scope, records).records;
    }
    return this.projectRecords(records, true);
  }

  /** Apply the live mask to the full inherited registry. A root can change
   * its selection without registration events. It still has the last word
   * on each step, and inspectPreset continues to preview its current subset. */
  agentToolCatalog(agent, captured) {
    const scope = scopeOf(agent.ctx);
    const records = this.collectRecords(scope, captured);
    const cua = scope === agent ? agentCuaTool(agent.ctx, this, scope) : null;
    if (typeof this.filterByRoot === 'function') {
      const local = scope === agent ? this.exposureRecords.get(scope) : undefined;
      for (const [name, record] of local ?? []) {
        if (record.provider?.mcpServer) records.set(name, record);
      }
      const catalog = this.projectRecords(records);
      if (local) for (const tool of catalog) {
        if (local.get(tool.name)?.provider?.mcpServer) tool.agentLocal = true;
      }
      return withCua(catalog, cua);
    }
    return withCua(this.projectRecords(records), cua);
  }

  /** Preset rebinding can change this chain without a new tool registration. */
  agentToolScopeChain(agent) {
    return scopeChainOf(scopeOf(agent.ctx));
  }

  /** Expose the scope chain helper without requiring host modules to import dsh-scope. */
  scopeChainOf(scope) {
    return scopeChainOf(scope && typeof scope === 'object' ? (scopeOf(scope) ?? scope) : undefined);
  }

  /** Bind a temporary read scope, retain no Session, and inspect admitted tools and prompt flags. */
  async inspectPreset(presets, id, extraNames = []) {
    const cacheKey = extraNames.length ? JSON.stringify([id, ...extraNames]) : id;
    const existing = this.presetCatalogs.get(cacheKey);
    if (existing?.revision === this.catalogRevision && existing.presets === presets) return existing.promise;
    const revision = this.catalogRevision;
    const promise = (async () => {
      const key = {};
      const scope = createScope(this.ctx, key);
      try {
        await presets.mount(scope.ctx, id);
        const records = this.collectRecords(key);
        const { records: kept, extra, rootRestricted } = typeof this.filterByRoot === 'function'
          ? this.filterByRoot(key, records, extraNames)
          : { records, extra: new Set(extraNames), rootRestricted: false };
        return {
          catalog: this.projectRecords(kept, true),
          admittedExtra: extra,
          rootRestricted,
          ...inspectPresetPrompt(this.ctx, key),
        };
      } finally {
        await scope.dispose();
      }
    })();
    const cached = { revision, promise, presets };
    this.presetCatalogs.set(cacheKey, cached);
    try {
      return await promise;
    } finally {
      if (this.presetCatalogs.get(cacheKey) === cached) this.presetCatalogs.delete(cacheKey);
    }
  }

  /** Bind a temporary read scope, retain no Session, and always release the binding. */
  async presetToolCatalog(presets, id) {
    return (await this.inspectPreset(presets, id)).catalog;
  }
}

// On hot enable, Cordis stops exposing the old service before its dependent
// agents finish unloading. The name stays reserved until that fiber settles.
// Cordis 4.3.1-alpha.2 dropped get(name, false). Its scoped registry still
// exposes the outgoing implementation. Older hosts return a traced service
// whose .ctx belongs to the caller, so unwrap it before awaiting the owner.
export default {
  name: 'ToolExposureRegistry',
  inject: ToolsService.inject,
  Config: ToolsService.Config,
  async apply(ctx, config) {
    if (!ctx.get('tools')) {
      const previous = ctx[Symbol.for('cordis.services')]?._getImpl?.('tools', false)?.value
        ?? ctx.get('tools', false)?.[Symbol.for('cordis.original')];
      if (previous instanceof ToolsService) await previous.ctx.fiber.await();
    }
    const registry = new ToolExposureRegistry(ctx, config);
    // Optional on older and headless hosts. Keep bundle I/O off the tool
    // resolution path and ignore a slow refresh after reload or disposal.
    ctx.inject(['pluginManager'], owner => {
      const manager = owner.pluginManager;
      if (typeof manager.listBundles !== 'function') return;
      let generation = 0;
      const refresh = async () => {
        const current = ++generation;
        try {
          const bundles = await manager.listBundles();
          if (generation !== current) return;
          const rows = extensionRows(bundles);
          registry.exposureBundleNames = new Set(bundles
            .filter(bundle => bundle.enabled || bundle.installed || bundle.availability === 'installation' || bundle.availability === 'profile')
            .map(bundle => bundle.name));
          if (rows.size === registry.extensionRows.size
            && [...rows].every(([key, bundle]) => registry.extensionRows.get(key) === bundle)) return;
          registry.extensionRows = rows;
          registry.catalogRevision++;
          registry.presetCatalogs.clear();
          owner.emit('tools/change');
        } catch (error) {
          console.warn(
            '[dsh-tool-exposure] Unable to refresh official extensions',
            error instanceof Error ? error.message : String(error),
          );
        }
      };
      owner.effect(() => () => { generation++; });
      owner.on('plugin-manager/changed', refresh);
      return refresh();
    });
  },
};
