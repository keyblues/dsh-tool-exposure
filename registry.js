import { ToolsService } from '@deepseek-ai/dsh-tools';
import { createScope, scopeChainOf, scopeOf } from '@deepseek-ai/dsh-scope';
import { providerFromContext, extensionRows, bundleProvider } from './providers.js';
import { agentCuaTool, withCua } from './host/cua.js';
import { APPLIED, readAgentState } from './host/agents.js';

// DSH 0.2 resolves a ToolSet. DSH 0.3 captures a ToolStep from the selected
// root's getAll(agent). Keep each host's native API and root selection intact.
const StepTools = typeof ToolsService.prototype.setRoot === 'function' ? class extends ToolsService {
  // DSH 0.3 exempts a scope's own registrations from restrict(). Apply the
  // local CUA decision before both native and PTC roots read registrations.
  visible(scope) {
    const candidates = super.visible(scope);
    const hidden = readAgentState(scope, APPLIED)?.hiddenCua;
    if (hidden) candidates.delete(hidden);
    return candidates;
  }

  registered(name, scope) {
    if (readAgentState(scope, APPLIED)?.hiddenCua === name) return undefined;
    return super.registered(name, scope);
  }

  getAll(scope) {
    if (scope?.ctx && scopeOf(scope.ctx) === scope) {
      this.ctx.emit('dsh-tool-exposure/before-tool-resolution', scope);
    }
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
} : class extends ToolsService {
  async resolve(context) {
    context.signal.throwIfAborted();
    this.ctx.emit('dsh-tool-exposure/before-tool-resolution', context.agent);
    return super.resolve(context);
  }
};

/** Official ToolsService with registration-owned provider metadata and preset catalog reads. */
class ToolExposureRegistry extends StepTools {
  // DSH 0.3 owns "registrations" and passes it to native and PTC roots.
  exposureRecords = new Map();
  exposureIncludes = new Map();
  extensionRows = new Map();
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

  /** Read inherited registrations before restrictions and before adding local CUA. */
  toolCatalog(scope, captured) {
    const records = new Map();
    for (const layer of [undefined, ...scopeChainOf(scope).slice(1).reverse()]) {
      for (const { source, provider } of this.exposureIncludes.get(layer) || []) {
        for (const definition of captured?.get(source) ?? source.getAll()) records.set(definition.name, { definition, provider });
      }
      for (const [name, record] of this.exposureRecords.get(layer) || []) records.set(name, record);
    }
    return [...records].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0).map(([name, record]) => ({
      name,
      description: typeof record.definition.description === 'string' ? record.definition.description : '',
      provider: bundleProvider(record.provider, this.extensionRows),
    }));
  }

  /** Read the exact preset revision inherited by a live agent. */
  agentToolCatalog(agent, captured) {
    const scope = scopeOf(agent.ctx);
    const inherited = this.toolCatalog(scope, captured);
    return scope === agent ? withCua(inherited, agentCuaTool(agent.ctx, this, scope)) : inherited;
  }

  /** Preset rebinding can change this chain without a new tool registration. */
  agentToolScopeChain(agent) {
    return scopeChainOf(scopeOf(agent.ctx));
  }

  /** Bind a temporary read scope, retain no Session, and always release the binding. */
  async presetToolCatalog(presets, id) {
    const existing = this.presetCatalogs.get(id);
    if (existing?.revision === this.catalogRevision && existing.presets === presets) return existing.promise;
    const revision = this.catalogRevision;
    const promise = (async () => {
      const key = {};
      const scope = createScope(this.ctx, key);
      try {
        await presets.mount(scope.ctx, id);
        return this.toolCatalog(key);
      } finally {
        await scope.dispose();
      }
    })();
    const cached = { revision, promise, presets };
    this.presetCatalogs.set(id, cached);
    try {
      return await promise;
    } finally {
      if (this.presetCatalogs.get(id) === cached) this.presetCatalogs.delete(id);
    }
  }
}

// On hot enable, Cordis stops exposing the old service before its dependent
// agents finish unloading. The name stays reserved until that fiber settles.
// The traced service's .ctx belongs to the caller, so await the original owner.
export default {
  name: 'ToolExposureRegistry',
  inject: ToolsService.inject,
  Config: ToolsService.Config,
  async apply(ctx, config) {
    if (!ctx.get('tools')) {
      const previous = ctx.get('tools', false)?.[Symbol.for('cordis.original')];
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
          const rows = extensionRows(await manager.listBundles());
          if (generation !== current || (rows.size === registry.extensionRows.size
            && [...rows].every(([key, bundle]) => registry.extensionRows.get(key) === bundle))) return;
          registry.extensionRows = rows;
          registry.catalogRevision++;
          registry.presetCatalogs.clear();
          owner.emit('tools/change');
        } catch (error) {
          console.warn('[dsh-tool-exposure] Unable to refresh official extensions', error.message);
        }
      };
      owner.effect(() => () => { generation++; });
      owner.on('plugin-manager/changed', refresh);
      return refresh();
    });
  },
};
