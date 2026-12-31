/** Exercise provider tracking against the actual installed Cordis and DSH ToolsService. */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { runProfileSmoke } from './profile-smoke.mjs';
import { mcpFixtureSource } from './isolated-profile.mjs';

const ownFile = fileURLToPath(import.meta.url);
const desktopExe = process.env.DSH_NODE_EXECUTABLE || join(process.env.LOCALAPPDATA || '', 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe');
const useDesktopRuntime = process.env.DSH_NODE_EXECUTABLE || !process.env.DSH_TEST_INSTALL_DIR;
if (process.platform === 'win32' && !process.versions.electron && useDesktopRuntime && existsSync(desktopExe)) {
  const result = spawnSync(desktopExe, [ownFile], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', windowsHide: true, timeout: 90000,
  });
  process.stdout.write(result.stdout || '');
  process.stderr.write(result.stderr || '');
  if (result.error) throw result.error;
  process.exit(result.status ?? 1);
}

const anchor = process.env.DSH_TEST_INSTALL_DIR || (process.versions.electron
  ? join(dirname(process.execPath), 'resources', 'app.asar', 'dsh') : dirname(ownFile));
const installed = createRequire(join(anchor, 'package.json'));
let toolsEntry;
try { toolsEntry = installed.resolve('@deepseek-ai/dsh-tools'); }
catch (error) {
  if (process.env.DSH_TEST_INSTALL_DIR || error.code !== 'MODULE_NOT_FOUND') throw error;
  console.log('SKIP registry integration: install the declared devDependencies or set DSH_TEST_INSTALL_DIR.');
  process.exit(0);
}
const peers = new Map([
  ['@deepseek-ai/dsh-tools', pathToFileURL(toolsEntry).href],
  ['@deepseek-ai/dsh-scope', pathToFileURL(installed.resolve('@deepseek-ai/dsh-scope')).href],
]);
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@deepseek-ai/dsh-tools' || specifier === '@deepseek-ai/dsh-scope') {
      return { url: peers.get(specifier), shortCircuit: true };
    }
    return next(specifier, context);
  },
});
const { Context } = await import(pathToFileURL(installed.resolve('@deepseek-ai/cordis')).href);
const { ToolsService } = await import(pathToFileURL(toolsEntry).href);
const pipeline = typeof ToolsService.prototype.setRoot === 'function'
  ? await import(pathToFileURL(installed.resolve('@deepseek-ai/dsh-tools/pipeline')).href) : null;
const { createScope, scopeOf, scopeParentOf, bindScopeParent } = await import(pathToFileURL(installed.resolve('@deepseek-ai/dsh-scope')).href);
const { default: Registry } = await import('../registry.js');
const Host = await import('./host-api.mjs');
const { apply: applyExposure } = await import('../index.js');

// Cordis renamed plugin() to use() in DSH 0.4.1. Older strict contexts
// throw on a property read for an undeclared service.
function usePlugin(ctx, plugin, config) {
  return 'use' in ctx ? ctx.use(plugin, config) : ctx.plugin(plugin, config);
}

// Keep one provider live while the isolated provider drains. A lookup on the
// root context would miss the outgoing owner and race its consumer's cleanup.
async function testRegistryHandoff() {
  const parent = new Context();
  parent.provide('systemPrompt', { tools() { return () => {}; } });
  const other = usePlugin(parent, ToolsService);
  await other.await();
  const unaffected = parent.get('tools')[Symbol.for('cordis.original')];
  const ctx = parent.isolate('tools');
  const original = usePlugin(ctx, ToolsService);
  await original.await();
  const { promise: paused, resolve: resume } = Promise.withResolvers();
  let unloading = false;
  const consumer = usePlugin(ctx, {
    inject: ['tools'],
    apply(owner) {
      owner.effect(() => async () => {
        unloading = true;
        await paused;
      });
    },
  });
  await consumer.await();
  const disposal = original.dispose();
  let replacement;
  try {
    await new Promise(setImmediate);
    assert.ok(unloading, 'the dependent keeps the outgoing service reserved');
    assert.equal(ctx.get('tools'), undefined, 'the outgoing service is no longer visible');
    replacement = usePlugin(ctx, Registry);
    await new Promise(setImmediate);
    assert.equal(ctx.get('tools'), undefined, 'registration waits for dependent cleanup');
    resume();
    await disposal;
    await replacement.await();
    assert.equal(typeof ctx.get('tools')?.toolCatalog, 'function');
    assert.ok(parent.get('tools')[Symbol.for('cordis.original')] === unaffected,
      'the other isolation realm keeps its own provider');
  } finally {
    resume();
    await disposal;
    await consumer.dispose();
    await replacement?.dispose();
    await other.dispose();
  }
}
await testRegistryHandoff();
console.log('PASS registry: hot enable waits for the outgoing tools service in its isolation realm');

const root = new Context();
root.provide('systemPrompt', { tools() { return () => {}; } });
const registryFiber = usePlugin(root, Registry);
for (let attempt = 0; attempt < 30 && !root.get('tools'); attempt += 1) await new Promise(setImmediate);
const tools = root.get('tools');
if (pipeline) tools.setRoot(new pipeline.NativeToolRegistry());
assert.ok(tools instanceof ToolsService, 'tracking service retains the official ToolsService');
assert.equal(typeof tools.getRegistration, typeof ToolsService.prototype.getRegistration,
  'only expose the public registration lookup on hosts that provide it');
console.log('PASS registry: starts as the official ToolsService with source tracking');
let ownerContext;
const ownerFiber = usePlugin(root, { inject: ['tools'], apply(ctx) { ownerContext = ctx; } });
await ownerFiber.await();
assert.ok(ownerContext, 'test scope owner activated with tools injection');

function definition(name) {
  return {
    name, description: name, parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute() { return 'ok'; },
  };
}
const entryKey = Symbol.for('cordis.entry');
const scopes = [];
function newScope(parent) {
  const key = {};
  const scope = createScope(ownerContext, key, parent === undefined ? undefined : { parent });
  scopes.push(scope);
  return { ...scope, key };
}
function register(context, plugin, name, config) {
  const ctx = context.extend({ [entryKey]: { options: { name: plugin, config } } });
  const dispose = ctx.tools.register(definition(name));
  return { ctx, dispose };
}

try {
  register(root, 'dsh-example-notes/tools', 'read');
  register(root, '@vendor/calendar', 'same_prefix_calendar');
  register(root, '@deepseek-ai/dsh-tool-example', 'same_prefix_official');
  const catalog = tools.toolCatalog();
  assert.equal(catalog.find((tool) => tool.name === 'read').provider.plugin, 'dsh-example-notes');
  assert.equal(catalog.find((tool) => tool.name === 'read').provider.module, 'dsh-example-notes/tools');
  assert.equal(catalog.find((tool) => tool.name === 'read').provider.official, false);
  assert.equal(catalog.find((tool) => tool.name === 'same_prefix_official').provider.official, true);
  const index = Host.buildToolIndex(Host.normalizeConfig({}), catalog.map((tool) => tool.name), catalog);
  assert.equal(index.owner.get('read'), '@plugin/dsh-example-notes');
  assert.equal(index.owner.get('same_prefix_calendar'), '@plugin/@vendor/calendar');
  assert.equal(index.owner.get('same_prefix_official'), '@official/core');
  console.log('PASS registry: uses actual registrar identity regardless of tool name prefixes');

  let packages = [
    { name: '@vendor/paused', enabled: false, installed: true },
    { name: '@vendor/other', enabled: false, installed: true },
    { name: '@vendor/missing', enabled: false, installed: false, availability: 'missing' },
    { name: '@deepseek-ai/dsh-cua-bundle', enabled: false, availability: 'installation' },
  ];
  root.provide('pluginManager', { listBundles: async () => packages });
  for (let i = 0; i < 30 && !tools.exposureBundleNames.has('@vendor/paused'); i++) await new Promise(setImmediate);
  const pausedRules = Host.normalizeConfig({ roles: { reviewer: { groups: {
    '@plugin/@vendor/paused': 'off', '@plugin/@vendor/missing': 'on', '@plugin/@deepseek-ai/dsh-cua-bundle': 'off',
  } } } });
  const paused = await Host.buildInventory(root, pausedRules);
  assert.deepEqual(paused.installedPluginGroups, ['@plugin/@deepseek-ai/dsh-cua-bundle', '@plugin/@vendor/paused']);
  assert.deepEqual(tools.toolCatalog(), catalog, 'installed packages cannot create tool registrations');
  packages = [];
  root.emit('plugin-manager/changed');
  await new Promise(setImmediate);
  const gone = await Host.buildInventory(root, pausedRules);
  assert.equal(gone.installedPluginGroups, undefined);
  assert.equal(gone.configVersion, paused.configVersion);
  console.log('PASS registry: disabled bundles protect their group rules without exposing unreferenced packages');

  const presetA = newScope();
  const presetB = newScope();
  register(presetA.ctx, '@deepseek-ai/dsh-tool-files', 'read');
  register(presetA.ctx, 'dsh-example-notes', 'notes_find');
  register(presetB.ctx, '@vendor/other', 'read');
  const agentScope = newScope(presetA.key);
  register(agentScope.ctx, 'dsh-agent-local', 'local_only');
  const agent = { ctx: agentScope.ctx };
  const inherited = tools.agentToolCatalog(agent);
  assert.equal(inherited.find((tool) => tool.name === 'read').provider.plugin, '@deepseek-ai/dsh-tool-files');
  assert.ok(!inherited.some((tool) => tool.name === 'local_only'));
  assert.equal(tools.toolCatalog().find((tool) => tool.name === 'read').provider.plugin, 'dsh-example-notes');
  console.log('PASS registry: distinguishes global, inherited, shadowed, and agent-owned tools');

  const currentPresets = new Map([['reviewer', presetA.key], ['other', presetB.key]]);
  const presetIds = new Map([[presetA.key, 'reviewer'], [presetB.key, 'other']]);
  let activeProbes = 0;
  let probeCalls = 0;
  const presets = {
    composedPreset: (ctx) => presetIds.get(scopeParentOf(scopeOf(ctx))),
    list: async () => [{ id: 'reviewer', name: 'Reviewer' }, { id: 'other', name: 'Other' }],
    async mount(ctx, id) {
      activeProbes += 1;
      probeCalls += 1;
      ctx.effect(() => () => { activeProbes -= 1; });
      if (!currentPresets.has(id)) throw new Error('Unknown preset');
      bindScopeParent(scopeOf(ctx), currentPresets.get(id));
      return { id };
    },
  };
  function checkCuaVisibility(agent, hidden, message, failLookup = false) {
    const original = presets.composedPreset;
    let reads = 0;
    presets.composedPreset = ctx => {
      if (scopeOf(ctx) === agent) {
        reads++;
        if (failLookup) throw new Error('preset temporarily unavailable');
      }
      return original(ctx);
    };
    try {
      assert.equal(Host.shouldHideCuaForScope(root, agent), hidden, message);
      assert.equal(reads, 1, message + ' (one policy refresh)');
    } finally {
      presets.composedPreset = original;
    }
  }
  root.provide('agentPresets', presets);
  const policyConfig = Host.normalizeConfig({
    roles: { reviewer: { mode: 'open', groups: { '@official': 'off' } } },
  });
  assert.equal(Host.applyAgentPolicy(root, agent, policyConfig), true);
  assert.equal(tools.get('read', agentScope.key), undefined);
  assert.ok(tools.get('notes_find', agentScope.key));
  assert.ok(tools.get('local_only', agentScope.key));
  assert.ok(tools.agentToolCatalog(agent).some((tool) => tool.name === 'read'));
  register(presetA.ctx, '@deepseek-ai/dsh-tool-other', 'late_official');
  assert.equal(Host.applyAgentPolicy(root, agent, policyConfig), true);
  assert.equal(tools.get('read', agentScope.key), undefined);
  assert.equal(tools.get('late_official', agentScope.key), undefined);
  console.log('PASS registry: official group restrictions cover preset ancestors and survive recomputation');

  const liveAgents = [];
  root.provide('agents', { list: () => liveAgents });
  const lifecyclePlugin = { inject: ['tools'], apply: applyExposure };
  const savedRules = {
    unlisted: 'closed',
    roles: { reviewer: { mode: 'allow', groups: { '@plugin/dsh-example-notes': 'on' } }, other: { mode: 'allow' } },
  };
  const nextPreset = newScope();
  presetIds.set(nextPreset.key, 'reviewer');
  register(nextPreset.ctx, 'dsh-example-notes', 'notes_revise');
  register(root, 'dsh-example-notes', 'notes_status');

  function openAgent(parent) {
    const scope = newScope();
    const agent = Object.assign(scope.key, { ctx: scope.ctx });
    const binding = parent === undefined ? undefined : bindScopeParent(agent, parent);
    liveAgents.push(agent);
    root.emit('agent/created', { agent });
    return { agent, binding };
  }

  async function schemaNames(agent) {
    if (pipeline) return pipeline.ToolStep.capture(tools, agent).declarations.map(({ name }) => name);
    const toolSet = await tools.resolve({ agent, signal: new AbortController().signal });
    try {
      return tools.schemas(agent, toolSet).map(({ name }) => name);
    } finally {
      toolSet.dispose();
    }
  }

  let lifecycle = usePlugin(root, lifecyclePlugin, savedRules);
  const executable = (name, agent) => pipeline ? tools.get(name, agent) : tools.executable(name, agent);
  try {
    await lifecycle.await();
    if (pipeline) {
      const { PtcToolRegistry } = await import(pathToFileURL(installed.resolve('@deepseek-ai/dsh-tool-registry-ptc')).href);
      const computerUse = { providerName: 'dsh-cua' };
      const manual = Host.normalizeConfig({ discovery: false, sources: {} });
      root.provide('computerUse', computerUse);
      const preview = await Host.buildInventory(root, policyConfig);
      assert.equal(preview.roleTools.reviewer.find(t => t.name === 'cua_run_code')?.source, '@plugin/@deepseek-ai/dsh-cua-bundle');
      assert.ok(!preview.globalTools.some(t => t.name === 'cua_run_code'));
      assert.ok((await Host.buildEffective(root, policyConfig, 'reviewer')).hidden.includes('cua_run_code'));
      const { agent: chat } = openAgent(presetA.key);
      const program = new PtcToolRegistry(chat.ctx, { name: 'cua_run_code', runtime: { language: 'typescript' } });
      const loop = chat.ctx.extend({ [entryKey]: { options: { name: '@deepseek-ai/dsh-agent-loop' } } });
      const removeProgram = loop.tools.include(program);
      const local = register(chat.ctx, 'dsh-agent-local', 'keep_local');
      try {
        const hideCua = Host.normalizeConfig({ roles: {
          reviewer: { mode: 'open', groups: { '@plugin/@deepseek-ai/dsh-cua-bundle': 'off' } },
        } });
        Host.applyAgentPolicy(root, chat, hideCua, { force: true });
        assert.ok(!(await schemaNames(chat)).includes('cua_run_code'));
        assert.equal(tools.get('cua_run_code', chat), undefined);
        assert.ok(tools.get('read', chat), 'disabling CUA leaves the official file tool available');
        assert.ok(tools.get('keep_local', chat));
        const exception = Host.normalizeConfig({ roles: { reviewer: { mode: 'allow', tools: { cua_run_code: 'on' } } } });
        Host.applyAgentPolicy(root, chat, exception, { force: true });
        assert.deepEqual((await schemaNames(chat)).sort(), ['cua_run_code', 'keep_local']);
        assert.ok(tools.get('cua_run_code', chat));
        assert.equal(Host.shouldHideCuaForScope(root, chat), false);
        Host.applyAgentPolicy(root, chat, manual, { force: true });
        checkCuaVisibility(chat, false, 'manual groups keep an available agent-local program');
        Host.applyAgentPolicy(root, chat, exception, { force: true });
        const unsetRoot = chat.ctx.tools.setRoot({ include: () => () => {}, get: () => undefined, getAll: () => [] });
        try {
          assert.equal(Host.shouldHideCuaForScope(root, chat), true, 'a native root can also hide the CUA skill');
          Host.applyAgentPolicy(root, chat, manual, { force: true });
          assert.equal(tools.get('cua_run_code', chat), undefined);
          assert.ok(!(await schemaNames(chat)).includes('cua_run_code'));
          checkCuaVisibility(chat, true, 'a restrictive native root also hides the skill in manual mode');
        } finally {
          await unsetRoot();
        }
      } finally {
        await removeProgram();
        await local.dispose();
      }
      const { agent: ordinaryAgent } = openAgent(presetA.key);
      const ordinaryLocal = register(ordinaryAgent.ctx, 'fixture-ordinary', 'cua');
      try {
        Host.applyAgentPolicy(root, ordinaryAgent, manual, { force: true });
        checkCuaVisibility(ordinaryAgent, true, 'a local third-party cua does not supply a runtime skill');
        assert.ok(tools.get('cua', ordinaryAgent));
      } finally {
        liveAgents.splice(liveAgents.indexOf(ordinaryAgent), 1);
        await ordinaryLocal.dispose();
      }
      const cuaHiddenPreset = newScope();
      const cuaOpenPreset = newScope();
      presetIds.set(cuaHiddenPreset.key, 'cuaHidden');
      presetIds.set(cuaOpenPreset.key, 'cuaOpen');
      const { agent: switchAgent, binding: switchBinding } = openAgent(cuaHiddenPreset.key);
      const switchProgram = new PtcToolRegistry(switchAgent.ctx, { name: 'cua_run_code', runtime: { language: 'typescript' } });
      const removeSwitchProgram = switchAgent.ctx.tools.include(switchProgram);
      try {
        const switchConfig = Host.normalizeConfig({
          roles: {
            cuaHidden: { mode: 'open', groups: { '@plugin/@deepseek-ai/dsh-cua-bundle': 'off' } },
            cuaOpen: { mode: 'open' },
          },
        });
        Host.applyAgentPolicy(root, switchAgent, switchConfig, { force: true });
        checkCuaVisibility(switchAgent, true, 'initially hidden role hides CUA skill');
        switchBinding.rebind(cuaOpenPreset.key);
        checkCuaVisibility(switchAgent, true, 'failed refresh retains the previous hidden policy', true);
        checkCuaVisibility(switchAgent, false, 'switching to open role refreshes CUA skill immediately');
        checkCuaVisibility(switchAgent, false, 'failed refresh still checks the root under the applied open policy', true);
        const unsetFailing = switchAgent.ctx.tools.setRoot({
          include: () => () => {}, getAll: () => [], get() { throw new Error('root unavailable'); },
        });
        try {
          checkCuaVisibility(switchAgent, true, 'a failing native root cannot advertise CUA');
          checkCuaVisibility(switchAgent, true, 'failed refresh cannot bypass the current root', true);
          assert.throws(() => tools.get('cua_run_code', switchAgent), /root unavailable/);
        } finally {
          await unsetFailing();
        }
        checkCuaVisibility(switchAgent, true, 'an unloaded root cannot advertise CUA');
        switchBinding.rebind(cuaHiddenPreset.key);
        checkCuaVisibility(switchAgent, true, 'switching back to hidden role hides CUA skill immediately');
        console.log('PASS registry: shouldHideCuaForScope refreshes policy on role switch without tools/change');
      } finally {
        const switchIdx = liveAgents.indexOf(switchAgent);
        if (switchIdx >= 0) liveAgents.splice(switchIdx, 1);
        await removeSwitchProgram();
      }
      const { agent: ptcAgent } = openAgent(presetA.key);
      const ptc = new PtcToolRegistry(ptcAgent.ctx, { name: 'run_code', runtime: { language: 'typescript' } });
      const unset = ptcAgent.ctx.tools.setRoot(ptc);
      const included = new Map();
      const provider = root.extend({ [entryKey]: { options: { name: 'dsh-example-notes' } } });
      const remove = provider.tools.include({
        get: name => included.get(name), getAll: () => [...included.values()],
      });
      const capture = () => pipeline.ToolStep.capture(tools, ptcAgent);
      try {
        const raw = register(ptcAgent.ctx, '@deepseek-ai/dsh-cua-windows', 'cua');
        const blocked = capture();
        assert.deepEqual(blocked.declarations.map(t => t.name), ['run_code']);
        assert.ok(!ptc.bindings(ptcAgent, blocked).some(tool => tool.name === 'cua'));
        assert.equal(tools.registrations.get('cua', ptcAgent), undefined);
        if (tools.getRegistration) assert.equal(tools.getRegistration('cua', ptcAgent), undefined);
        Host.applyAgentPolicy(root, ptcAgent, Host.normalizeConfig({}), { force: true });
        assert.ok(ptc.bindings(ptcAgent, capture()).some(tool => tool.name === 'cua'));
        checkCuaVisibility(ptcAgent, false, 'PTC CUA bindings retain their skill');
        checkCuaVisibility(ptcAgent, false, 'PTC checks the applied policy when refresh fails', true);
        const bindings = ptc.bindings;
        try {
          ptc.bindings = () => { throw new Error('bindings unavailable'); };
          checkCuaVisibility(ptcAgent, true, 'a failing PTC root cannot advertise CUA');
          checkCuaVisibility(ptcAgent, true, 'preset outage cannot bypass a failing PTC root', true);
        } finally {
          ptc.bindings = bindings;
        }
        if (tools.getRegistration) {
          assert.equal(tools.getRegistration('cua', ptcAgent)?.name, 'cua');
          assert.equal(tools.get('cua', ptcAgent), undefined, 'PTC bindings are not direct calls');
        }
        if (typeof tools.setHosts === 'function') {
          let offered;
          const restore = ptcAgent.ctx.tools.setHosts({
            include: () => () => {},
            get: name => name === offered?.name ? offered : undefined,
            getAll: () => offered ? [offered] : [],
          });
          try {
            assert.deepEqual(capture().declarations, []);
            checkCuaVisibility(ptcAgent, true, 'an execution host without the PTC entry cannot advertise CUA');
            if (typeof ptc.declaredBy === 'function') {
              offered = definition('run_code');
              checkCuaVisibility(ptcAgent, true, 'an unrelated entry with the same name does not carry PTC bindings');
              assert.ok(!Host.admittedToolNames({ toolStep: capture() }).has('cua'));
              const origin = ptc.get('run_code');
              offered = { ...origin, origin };
              checkCuaVisibility(ptcAgent, false, 'a host-derived program retains the CUA binding');
              assert.ok(Host.admittedToolNames({ toolStep: capture() }).has('cua'));
            }
          } finally {
            await restore();
          }
        }
        Host.applyAgentPolicy(root, ptcAgent, manual, { force: true });
        checkCuaVisibility(ptcAgent, false, 'manual groups keep a live PTC binding');
        await raw.dispose();
        assert.ok(!ptc.bindings(ptcAgent, capture()).some(tool => tool.name === 'cua'));
        checkCuaVisibility(ptcAgent, true, 'manual groups cannot advertise a removed binding');
        Host.applyAgentPolicy(root, ptcAgent, Host.normalizeConfig({}), { force: true });
        checkCuaVisibility(ptcAgent, true, 'automatic groups cannot advertise a removed binding');
        Host.applyAgentPolicy(root, ptcAgent, Host.normalizeConfig(savedRules), { force: true });
        computerUse.providerName = undefined;
        assert.ok(!(await Host.buildEffective(root, policyConfig, 'reviewer')).hidden.includes('cua_run_code'));
        console.log('PASS registry: CUA preview, native lookup, tool exceptions and PTC bindings follow role rules');
        const first = capture();
        assert.deepEqual(first.declarations.map(t => t.name), ['run_code']);
        const sdk = ptc.renderSdk(first);
        assert.ok(sdk.includes('notes_find') && !sdk.includes('same_prefix_calendar'));
        const revision = tools.catalogRevision;
        included.set('dynamic_note', definition('dynamic_note'));
        const next = capture();
        assert.equal(tools.catalogRevision, revision);
        assert.ok(ptc.renderSdk(next).includes('dynamic_note'));
        assert.ok(!ptc.renderSdk(first).includes('dynamic_note'), 'existing step remains pinned');
        included.clear();
        assert.ok(!ptc.renderSdk(capture()).includes('dynamic_note'));
        assert.ok(ptc.renderSdk(next).includes('dynamic_note'));
        console.log('PASS registry: actual PTC root, SDK and per-step bindings follow mutable inclusions');
      } finally {
        const ptcIdx = liveAgents.indexOf(ptcAgent);
        if (ptcIdx >= 0) liveAgents.splice(ptcIdx, 1);
        await remove();
        await unset();
      }

      const chatScope = newScope();
      // An inclusion's full catalog may shadow a global name only for some viewers.
      const dynamic = definition('notes_status');
      const viewers = new Set();
      const conditionalProvider = chatScope.ctx.extend({ [entryKey]: { options: { name: 'conditional-notes' } } });
      const withdraw = conditionalProvider.tools.include({
        get: (name, viewer) => name === dynamic.name && (!viewer || viewers.has(viewer)) ? dynamic : undefined,
        getAll: viewer => !viewer || viewers.has(viewer) ? [dynamic] : [],
      });
      presetIds.set(chatScope.key, 'chatLike');
      const conditionalAgent = openAgent(chatScope.key).agent;
      Host.applyAgentPolicy(root, conditionalAgent, Host.normalizeConfig({
        roles: { chatLike: { mode: 'open', groups: { '@plugin/dsh-example-notes': 'off' } } },
        unlisted: 'closed',
      }), { force: true });
      assert.ok(!(await schemaNames(conditionalAgent)).includes(dynamic.name), 'inactive scope entry cannot unhide a global fallback');
      viewers.add(conditionalAgent);
      assert.ok((await schemaNames(conditionalAgent)).includes(dynamic.name), 'visible shadow follows its own provider');
      viewers.clear();
      assert.ok(!(await schemaNames(conditionalAgent)).includes(dynamic.name), 'losing a shadow restores the fallback policy');
      await withdraw();
      liveAgents.splice(liveAgents.indexOf(conditionalAgent), 1);
      console.log('PASS registry: viewer-specific inclusions and same-name fallbacks keep their own provider rules');
      const chatAllowed = new Set(['read']);
      const chatBaseRoot = new pipeline.NativeToolRegistry();
      const unsetChatRoot = chatScope.ctx.tools.setRoot({
        register: chatBaseRoot.register.bind(chatBaseRoot),
        include: chatBaseRoot.include.bind(chatBaseRoot),
        get: (name, scope) => chatAllowed.has(name) ? chatBaseRoot.get(name, scope) : undefined,
        getAll: scope => chatBaseRoot.getAll(scope).filter(tool => chatAllowed.has(tool.name)),
      });
      currentPresets.set('chatLike', chatScope.key);
      const originalPresetList = presets.list;
      presets.list = async () => [...await originalPresetList(), { id: 'chatLike', name: 'Chat Like' }];
      let chatLikeAgent;
      try {
        const chatInspect = await tools.inspectPreset(presets, 'chatLike', ['cua_run_code']);
        assert.deepEqual(chatInspect.catalog.map(tool => tool.name), ['read']);
        assert.equal(chatInspect.admittedExtra.size, 0);
        assert.equal(chatInspect.rootRestricted, true);
        const reviewerInspect = await tools.inspectPreset(presets, 'reviewer', ['cua_run_code']);
        assert.equal(reviewerInspect.rootRestricted, false);
        assert.ok(reviewerInspect.admittedExtra.has('cua_run_code'));
        assert.deepEqual((await tools.presetToolCatalog(presets, 'chatLike')).map(tool => tool.name), ['read']);

        computerUse.providerName = 'dsh-cua';
        const chatInv = await Host.buildInventory(root, Host.normalizeConfig({}));
        const chatView = chatInv.roles.find(role => role.id === 'chatLike');
        assert.equal(chatView?.rootRestricted, true);
        assert.deepEqual(chatInv.roleTools.chatLike.map(tool => tool.name), ['read']);
        const chatEff = await Host.buildEffective(root, Host.normalizeConfig({}), 'chatLike');
        assert.deepEqual(chatEff.visible, ['read']);

        chatLikeAgent = openAgent(chatScope.key).agent;
        assert.deepEqual(await schemaNames(chatLikeAgent), [], 'unlisted=closed still applies on top of root allow-list');
        Host.applyAgentPolicy(root, chatLikeAgent, Host.normalizeConfig({}), { force: true });
        assert.deepEqual((await schemaNames(chatLikeAgent)).sort(), ['read']);
        Host.applyAgentPolicy(root, chatLikeAgent, Host.normalizeConfig({
          roles: { chatLike: { mode: 'open', groups: { '@plugin/dsh-example-notes': 'off' } } },
        }), { force: true });
        assert.deepEqual(await schemaNames(chatLikeAgent), []);
        const stableRevision = tools.catalogRevision;
        chatAllowed.add('notes_status');
        assert.ok(!(await schemaNames(chatLikeAgent)).includes('notes_status'), 'a changing root cannot reveal a disabled plugin');
        chatAllowed.delete('notes_status');
        Host.applyAgentPolicy(root, chatLikeAgent, Host.normalizeConfig({
          roles: { chatLike: { mode: 'allow', tools: { notes_status: 'on' } } },
        }), { force: true });
        assert.deepEqual(await schemaNames(chatLikeAgent), [], 'the plugin cannot override the root');
        chatAllowed.add('notes_status');
        assert.deepEqual(await schemaNames(chatLikeAgent), ['notes_status'], 'the same role follows newly admitted tools');
        assert.equal(tools.catalogRevision, stableRevision);
        console.log('PASS registry: root-filtered presets project admitted tools only and support exposure rules');
      } finally {
        computerUse.providerName = undefined;
        if (chatLikeAgent) {
          const idx = liveAgents.indexOf(chatLikeAgent);
          if (idx >= 0) liveAgents.splice(idx, 1);
        }
        presets.list = originalPresetList;
        currentPresets.delete('chatLike');
        presetIds.delete(chatScope.key);
        await unsetChatRoot();
      }

      // Mirror the 0.4.1 provider without requiring a Windows or macOS
      // desktop. Only unbound agents get the global AgentToolRegistry entry.
      if (pipeline.AgentToolRegistry) {
        const group = '@plugin/@deepseek-ai/dsh-cua-bundle';
        const module = '@deepseek-ai/dsh-tool-cua';
        const defaults = new pipeline.AgentToolRegistry();
        // DSH publishes the very same program via the unbound registry and
        // enabled native presets. A different role may offer only raw cua.
        const owner = presetB.ctx.extend({ [entryKey]: { options: { name: module } } });
        const program = new PtcToolRegistry(owner, { name: 'cua_run_code', runtime: { language: 'typescript' } });
        const fallback = program.get('cua_run_code');
        const removeDefault = defaults.include(program);
        const platform = root.extend({ [entryKey]: { options: { name: '@deepseek-ai/dsh-cua-windows' } } });
        const detach = platform.tools.include(defaults);
        const removeService = root.provide('cuaTools', {});
        computerUse.providerName = 'dsh-cua';
        const rules = Host.normalizeConfig({ roles: {
          reviewer: { mode: 'allow', groups: { [group]: 'on' } },
          other: { groups: { [group]: 'off' } },
        } });
        const { agent: viewer } = openAgent();
        const names = rows => rows.filter(tool => tool.source === group).map(tool => tool.name);
        const raw = register(presetA.ctx, module, 'cua');
        const removeProgram = owner.tools.include(program);
        const manualOff = Host.normalizeConfig({
          discovery: false, sources: { desktop: { match: ['cua*'] } },
          roles: { reviewer: { groups: { desktop: 'off' } }, other: { groups: { desktop: 'off' } } },
        });
        try {
          defaults.set(viewer, [fallback.name]);
          Host.applyAgentPolicy(root, viewer, rules, { force: true });
          assert.equal(tools.get(fallback.name, viewer), fallback);
          const inventory = await Host.buildInventory(root, rules);
          assert.deepEqual(names(inventory.globalTools), ['cua_run_code']);
          assert.deepEqual(names(inventory.roleTools.reviewer), ['cua']);
          assert.deepEqual(names(inventory.roleTools.other), ['cua_run_code']);
          assert.deepEqual((await Host.buildEffective(root, rules, 'other')).hidden, ['cua_run_code']);
          for (const compact of [false, true]) {
            const catalog = await Host.buildInventory(root, manualOff, { compact });
            assert.deepEqual(catalog.roles.map(role => [role.id, role.managed, role.hidden]).sort(), [
              ['other', 1, 1], ['reviewer', 0, 0],
            ]);
            assert.ok(!JSON.stringify(catalog).includes('"definition"'), 'live definitions stay off the wire');
          }
          assert.deepEqual((await Host.buildEffective(root, manualOff, null)).visible, ['cua_run_code']);
          assert.deepEqual((await Host.buildEffective(root, manualOff, 'other')).hidden, ['cua_run_code']);
          assert.deepEqual((await Host.buildEffective(root, manualOff, 'reviewer')).hidden, []);
          Host.applyAgentPolicy(root, viewer, manualOff, { force: true });
          assert.ok(tools.get(fallback.name, viewer));
          defaults.set(viewer, []);
          const link = bindScopeParent(viewer, presetA.key);
          assert.ok(tools.get('cua', viewer), 'manual custom groups leave the preset-only raw tool alone');
          assert.equal(Host.readAgentState(viewer, Host.POLICY_VIEW).hidden.size, 0);
          assert.equal(Host.shouldHideCuaForScope(root, viewer), false);
          Host.applyAgentPolicy(root, viewer, rules, { force: true });
          assert.deepEqual(await schemaNames(viewer), ['cua']);
          assert.equal(Host.shouldHideCuaForScope(root, viewer), false);
          link.rebind(presetB.key);
          assert.equal(tools.registrations.get('cua_run_code', viewer), undefined);
          assert.equal(Host.readAgentState(viewer, Host.POLICY_VIEW).hideCuaPrompt, true);
          assert.equal(Host.shouldHideCuaForScope(root, viewer), true);
          const ordinary = register(presetB.ctx, 'fixture-ordinary', 'cua');
          Host.applyAgentPolicy(root, viewer, manualOff, { force: true });
          assert.ok(tools.get('cua', viewer), 'the scoped ordinary tool stays available');
          assert.equal(tools.get('cua_run_code', viewer), undefined);
          checkCuaVisibility(viewer, true, 'unrelated cua cannot keep the program skill');
          const assembly = { sections: [{ name: 'computer-use:dsh-cua', text: 'Use cua_run_code' }] };
          const guidance = () => Host.filterMcpPresentation(assembly, Host.readAgentState(viewer, Host.POLICY_VIEW), {
            toolStep: pipeline.ToolStep.capture(tools, viewer),
          }).sections;
          assert.deepEqual(guidance(), []);
          Host.applyAgentPolicy(root, viewer, manual, { force: true });
          checkCuaVisibility(viewer, false, 'the real native entry keeps its skill');
          assert.deepEqual(guidance(), assembly.sections);
          await removeProgram();
          checkCuaVisibility(viewer, true, 'the remaining ordinary tool does not provide computer use');
          assert.deepEqual(guidance(), []);
          await ordinary.dispose();
          const without = await Host.buildInventory(root, rules);
          assert.deepEqual(names(without.roleTools.other), []);
          assert.deepEqual((await Host.buildEffective(root, rules, 'other')).hidden, []);
          assert.deepEqual((await Host.buildEffective(root, manualOff, 'other')).hidden, []);
          const shadow = register(presetB.ctx, 'fixture-ordinary', 'cua_run_code');
          try {
            Host.applyAgentPolicy(root, viewer, manualOff, { force: true });
            assert.ok(tools.get('cua_run_code', viewer), 'the fallback cannot claim an unrelated preset tool');
            assert.deepEqual((await Host.buildEffective(root, manualOff, 'other')).hidden, []);
            checkCuaVisibility(viewer, true, 'a same-name replacement has no official guidance');
          } finally {
            await shadow.dispose();
          }
          let current = definition('cua_run_code');
          const release = owner.tools.include({
            get: name => name === current.name ? current : undefined,
            getAll: () => [current],
          });
          try {
            Host.applyAgentPolicy(root, viewer, manualOff, { force: true });
            checkCuaVisibility(viewer, false, 'a distinct preset program is outside the global group');
            current = definition('cua_run_code');
            checkCuaVisibility(viewer, false, 'an in-place replacement keeps its own official skill');
            assert.deepEqual(guidance(), assembly.sections);
          } finally {
            await release();
          }
          Host.applyAgentPolicy(root, viewer, Host.normalizeConfig({}), { force: true });
          assert.equal(tools.get('cua_run_code', viewer), undefined);
          assert.equal(Host.shouldHideCuaForScope(root, viewer), true);
          console.log('PASS registry: preset CUA uses inherited registrations, never the unbound fallback');
        } finally {
          liveAgents.splice(liveAgents.indexOf(viewer), 1);
          computerUse.providerName = undefined;
          await removeProgram();
          await raw.dispose();
          await detach();
          await removeDefault();
          await removeService();
        }
      }
    }
    const { agent: switching, binding } = openAgent(presetA.key);
    assert.ok(executable('notes_status', switching));
    const revision = tools.catalogRevision;
    if (tools.getRegistration) {
      binding.rebind(presetB.key);
      assert.equal(tools.getRegistration('notes_status', switching), undefined);
      binding.rebind(presetA.key);
      assert.equal(tools.getRegistration('notes_status', switching)?.name, 'notes_status');
      console.log('PASS registry: getRegistration refreshes the role before a step or change event');
    }
    binding.rebind(presetB.key);
    const registered = pipeline ? tools.registrations : tools;
    const listRegistered = () => pipeline ? registered.getAll(switching) : tools.definitions(switching);
    assert.equal(registered.get('notes_status', switching), undefined, 'registration lookup observes the new role immediately');
    binding.rebind(presetA.key);
    assert.ok(listRegistered().some(t => t.name === 'notes_status'), 'registration list restores newly allowed tools');
    binding.rebind(presetB.key);
    assert.equal(executable('notes_status', switching), undefined, 'direct lookup must observe a rebind before a list or change event');
    root.emit('tools/change');
    await new Promise(setImmediate);
    assert.equal(tools.catalogRevision, revision, 'rebinding need not register tools');
    assert.equal(executable('notes_status', switching), undefined);

    const { agent: revising, binding: sameRoleBinding } = openAgent(presetA.key);
    assert.ok(executable('notes_find', revising));
    sameRoleBinding.rebind(nextPreset.key);
    root.emit('tools/change');
    await new Promise(setImmediate);
    assert.equal(tools.catalogRevision, revision);
    assert.ok(executable('notes_revise', revising));
    assert.equal(executable('notes_find', revising), undefined);
    console.log('PASS registry: an empty session follows role and preset changes without new registrations');

    const { agent: unbound } = openAgent();
    assert.equal(executable('notes_status', unbound), undefined, 'closed fallback applies on creation');
    assert.deepEqual(await schemaNames(unbound), []);
    bindScopeParent(unbound, presetA.key);
    const resolved = await schemaNames(unbound);
    assert.ok(resolved.includes('notes_find'), 'the first resolution after binding uses the role policy');
    assert.ok(!resolved.includes('same_prefix_calendar'));
    console.log('PASS registry: default closure and late role binding take effect before tool schemas');

    const { agent: started } = openAgent(presetA.key);
    root.emit('agent/inbox/claimed', { agent: started });
    assert.ok(tools.get('notes_find', started));
    assert.equal(tools.get('same_prefix_calendar', started), undefined);

    await lifecycle.dispose();
    await new Promise(setImmediate);
    assert.ok(tools.get('same_prefix_calendar', started), 'policy unload lifts a live session restriction');
    assert.equal(Host.readAgentState(started, Host.APPLIED), undefined);
    lifecycle = usePlugin(root, lifecyclePlugin, { roles: { reviewer: { mode: 'open' } } });
    await lifecycle.await();
    assert.equal(tools.get('same_prefix_calendar', started), undefined, 'reload restores the saved snapshot');
    register(root, 'dsh-example-notes', 'notes_list');
    register(root, '@vendor/calendar', 'calendar_status');
    assert.equal(tools.get('calendar_status', started), undefined);
    await new Promise(setImmediate);
    assert.ok(tools.get('notes_list', started));
    assert.equal(tools.get('calendar_status', started), undefined);

    const { agent: fresh } = openAgent(presetA.key);
    assert.ok(tools.get('calendar_status', fresh));
    console.log('PASS registry: unloading releases restrictions and reloading restores the session snapshot');
  } finally {
    await lifecycle.dispose();
  }

  const before = probeCalls;
  const [first, concurrent] = await Promise.all([
    tools.presetToolCatalog(presets, 'reviewer'), tools.presetToolCatalog(presets, 'reviewer'),
  ]);
  assert.equal(probeCalls, before + 1);
  assert.equal(activeProbes, 0);
  assert.deepEqual(first, concurrent);
  assert.equal(first.find((tool) => tool.name === 'read').provider.official, true);
  currentPresets.set('reviewer', presetB.key);
  const changed = await tools.presetToolCatalog(presets, 'reviewer');
  assert.equal(changed.find((tool) => tool.name === 'read').provider.plugin, '@vendor/other');
  currentPresets.set('reviewer', presetA.key);
  await assert.rejects(tools.presetToolCatalog(presets, 'missing'), /Unknown preset/);
  assert.equal(activeProbes, 0);
  assert.equal(tools.presetCatalogs.size, 0);
  console.log('PASS registry: preset reads coalesce, release their scopes, and follow current revisions');

  const inventory = await Host.buildInventory(root, Host.normalizeConfig({}));
  assert.equal(activeProbes, 0);
  assert.equal(inventory.sources.length, 0);
  assert.equal(inventory.discovery, true);
  assert.equal(inventory.roleTools.reviewer.find((tool) => tool.name === 'read').source, '@official/core');
  assert.equal(inventory.roleTools.other.find((tool) => tool.name === 'read').source, '@plugin/@vendor/other');
  assert.ok(inventory.roleTools.reviewer.some((tool) => tool.name === 'notes_find'));
  assert.ok(!inventory.roleTools.other.some((tool) => tool.name === 'notes_find'));
  const effective = await Host.buildEffective(root, policyConfig, 'reviewer');
  assert.ok(effective.hidden.includes('read'));
  assert.ok(effective.hidden.includes('late_official'));
  assert.ok(effective.visible.includes('notes_find'));
  console.log('PASS registry: inventory and effective policies use each preset’s actual tool sources');

  const transient = register(root, '@vendor/transient', 'transient_tool');
  assert.ok(tools.toolCatalog().some((tool) => tool.name === 'transient_tool'));
  await transient.dispose();
  assert.equal(tools.get('transient_tool'), undefined);
  assert.ok(!tools.toolCatalog().some((tool) => tool.name === 'transient_tool'));
  register(root, '@vendor/replacement', 'transient_tool');
  assert.equal(tools.toolCatalog().find((tool) => tool.name === 'transient_tool').provider.plugin, '@vendor/replacement');
  assert.throws(() => register(root, '@vendor/collision', 'transient_tool'), /already registered/);
  assert.equal(tools.toolCatalog().find((tool) => tool.name === 'transient_tool').provider.plugin, '@vendor/replacement');
  console.log('PASS registry: disposal, replacement, and failed registration preserve correct ownership');

  const unowned = register(root, '', 'unattributed');
  const unknown = tools.toolCatalog().find((tool) => tool.name === 'unattributed');
  assert.equal(unknown.provider, null);
  const fallback = Host.buildToolIndex(Host.normalizeConfig({}), ['unattributed'], [unknown]);
  assert.equal(fallback.owner.get('unattributed'), '@unknown');
  await unowned.dispose();
  console.log('PASS registry: missing Loader identity is reported as unknown');

  let notifications = 0;
  const off = root.on('tools/change', () => { notifications += 1; });
  try {
    const observed = register(root, '@vendor/observed', 'observed_tool');
    assert.equal(notifications, 1);
    await observed.dispose();
    assert.equal(notifications, 2);
  } finally { off(); }
  assert.equal(tools.get('observed_tool'), undefined);
  assert.ok(!tools.toolCatalog().some((tool) => tool.name === 'observed_tool'));
  console.log('PASS registry: preserves official registration and removal notifications');

  /* MCP 提示词过滤：真实组装链、资源目录和当轮工具准入。 */
  let promptModules = null;
  try {
    promptModules = await Promise.all(['@deepseek-ai/dsh-system-prompt', '@deepseek-ai/dsh-mcp-resources']
      .map((name) => import(pathToFileURL(installed.resolve(name)).href)));
  } catch (error) {
    if (process.env.DSH_TEST_INSTALL_DIR || error.code !== 'MODULE_NOT_FOUND') throw error;
    console.log('SKIP mcp prompt integration:', error.code === 'MODULE_NOT_FOUND' ? 'DSH prompt or MCP resources runtime unavailable' : error.message);
  }
  if (promptModules) {
    const [{ default: SystemPrompt, renderPrompt }, { default: McpResources }] = promptModules;
    const promptRoot = new Context();
    // Use DSH's real system-section reducer, isolated from Desktop history.
    let admissions;
    if (pipeline) promptRoot.provide('sessionProjections', { register: async definition => {
      admissions = definition;
      return { stateOf: session => session.state };
    } });
    const promptFiber = usePlugin(promptRoot, SystemPrompt, {});
    for (let attempt = 0; attempt < 30 && !promptRoot.get('systemPrompt'); attempt += 1) await new Promise(setImmediate);
    const promptService = promptRoot.get('systemPrompt');
    assert.ok(promptService, 'real SystemPrompt mounted');
    const promptRegistry = usePlugin(promptRoot, Registry);
    await promptRegistry.await();
    const promptTools = promptRoot.get('tools');
    if (pipeline) promptTools.setRoot(new pipeline.NativeToolRegistry());
    else promptTools.setExecutor({
      describe: (definitions) => ({ schemas: definitions.map(({ name, description, parameters }) => ({ name, description, parameters })) }),
    });
    const idaTool = 'mcp__ida__lookup';
    const sharedResourceTools = ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'];
    register(promptRoot, '@deepseek-ai/dsh-mcp-client', idaTool, { serverName: 'ida' });
    const resourceFiber = usePlugin(promptRoot, McpResources);
    await resourceFiber.await();
    const registerResource = (context, server, label) => context.get('mcpResources').register(server, {
      request: () => ({ resources: [{ uri: `fixture://${server}`, name: label }] }),
    });
    const disposeResources = [
      registerResource(promptRoot, 'ida', 'Global notes'),
      registerResource(promptRoot, 'yakit', 'Reference notes'),
    ];
    const promptOrder = promptService.getSectionOrder('MCP_SERVERS');
    const servers = ['ida', 'yakit'];
    const serverSection = (server, text, service = promptService) => service.section({
      name: `mcp:${server}`, order: promptOrder, interpolate: false, text: () => `### MCP server: ${server}\n\n${text}`,
    });
    const disposeSections = [
      serverSection('ida', 'Fixture with tools.'),
      serverSection('yakit', 'Fixture with resources only.'),
    ];
    let promptOwner;
    const promptOwnerFiber = usePlugin(promptRoot, { inject: ['tools'], apply(ctx) { promptOwner = ctx; } });
    await promptOwnerFiber.await();
    const mcpScopeKey = {};
    const mcpScope = createScope(promptOwner, mcpScopeKey);
    const mcpAgent = Object.assign(mcpScopeKey, { ctx: mcpScope.ctx });
    let activePresetImpl = { composedPreset: () => 'reviewer' };
    let activeAgentsList = () => [mcpAgent];
    const disposeProvides = [
      promptRoot.provide('agentPresets', {
        composedPreset: (ctx) => activePresetImpl.composedPreset?.(ctx),
        list: () => activePresetImpl.list?.(),
        mount: (ctx, id) => activePresetImpl.mount?.(ctx, id),
      }),
      promptRoot.provide('mcpManager', { list: () => servers.map((name) => ({ name })) }),
      promptRoot.provide('configEditor', { entries: () => [] }),
      promptRoot.provide('agents', { list: () => activeAgentsList() }),
    ];
    async function assembleStep(agent = mcpAgent, session) {
      if (pipeline) return promptService.assemble({ scope: agent, session, toolStep: pipeline.ToolStep.capture(promptTools, agent) });
      const toolSet = await promptTools.resolve({ agent, signal: new AbortController().signal });
      try {
        return await promptService.assemble({ scope: agent, toolSet });
      } finally {
        toolSet.dispose();
      }
    }
    function listResources(agent, server) {
      return promptTools.get('list_mcp_resources', agent).execute({ server }, { agent, signal: new AbortController().signal });
    }
    let promptPolicyFiber;
    try {
      const denyConfig = Host.normalizeConfig({
        roles: { reviewer: { mode: 'open', groups: { '@mcp/ida': 'off', '@mcp/yakit': 'off' } } },
      });
      assert.equal(Host.applyAgentPolicy(promptRoot, mcpAgent, denyConfig), true);
      const denied = renderPrompt(await assembleStep());
      assert.ok(!denied.includes('### MCP server:'), 'server descriptions dropped: ' + JSON.stringify(denied));
      assert.ok(!denied.includes('## MCP resource servers'), 'server-name listing dropped');
      // No manager row, server-specific tool, or instructions accompany this global provider.
      const removeOnlyGlobal = registerResource(promptRoot, 'only-global', 'Global resource fixture');
      try {
        assert.ok(Host.discoverMcpServers(promptRoot).includes('only-global'));
        const rule = Host.normalizeConfig({ roles: { reviewer: { groups: { '@mcp/only-global': 'off' } } } });
        Host.applyAgentPolicy(promptRoot, mcpAgent, rule, { force: true });
        const listed = renderPrompt(await assembleStep());
        assert.ok(listed.includes('["ida","yakit"]') && !listed.includes('only-global'));
        assert.equal(Host.liftAllRestrictions(promptRoot), 1);
        assert.ok(renderPrompt(await assembleStep()).includes('only-global'));
      } finally {
        await removeOnlyGlobal();
      }
      assert.ok(!Host.discoverMcpServers(promptRoot).includes('only-global'));
      console.log('PASS registry: global resource-only providers follow registration, policy and disposal');
      const allowIda = Host.normalizeConfig({
        roles: { reviewer: { mode: 'open', groups: { '@mcp/ida': 'on', '@mcp/yakit': 'off' } } },
      });
      assert.equal(Host.applyAgentPolicy(promptRoot, mcpAgent, allowIda, { force: true }), true);
      const partial = renderPrompt(await assembleStep());
      assert.ok(partial.includes('### MCP server: ida'), 'ida description kept');
      assert.ok(partial.includes('"ida"'), 'ida listed');
      assert.ok(!partial.includes('yakit'), 'yakit fully hidden');
      if (pipeline) {
        let session = { state: admissions.init(), surface: { nodes: [{}] } };
        const commit = async () => {
          const updates = (await assembleStep(mcpAgent, session)).systemUpdates();
          for (const { message } of updates) {
            session.state = admissions.apply(session.state, { type: 'system/message', data: { message } });
          }
          return updates;
        };
        const active = () => session.state.sections.map(s => s.name).filter(name => name.startsWith('mcp')).sort();
        const expected = ['mcp-resource-servers', 'mcp:ida'];
        await commit();
        assert.deepEqual(active(), expected);
        Host.applyAgentPolicy(promptRoot, mcpAgent, denyConfig, { force: true });
        const retired = await commit();
        assert.deepEqual(active(), [], 'removing a section must also retire its previously committed instructions');
        assert.ok(!JSON.stringify(retired).includes('Fixture with tools.'));
        assert.deepEqual(await commit(), [], 'a retirement is not repeated');
        Host.applyAgentPolicy(promptRoot, mcpAgent, allowIda, { force: true });
        await commit();
        assert.deepEqual(active(), expected);
        console.log('PASS registry: persistent prompt state retires hidden instructions once and restores them on re-enable');
        const retirement = 'The upstream library instructions were withdrawn.';
        const removeLibrarySection = promptService.section({
          name: 'mcp:upstream', order: promptOrder, interpolate: false, text: 'Library help.', retirement,
        });
        await commit();
        assert.ok(active().includes('mcp:upstream'));
        await removeLibrarySection();
        const withoutLibrary = Host.normalizeConfig({
          roles: { reviewer: { groups: { '@mcp/yakit': 'off', '@mcp/upstream': 'off' } } },
        });
        Host.applyAgentPolicy(promptRoot, mcpAgent, withoutLibrary, { force: true });
        assert.ok(JSON.stringify(await commit()).includes(retirement), 'keep the provider retirement text');
        assert.deepEqual(active(), expected);
        assert.deepEqual(await commit(), [], 'no duplicate retirement');
        Host.applyAgentPolicy(promptRoot, mcpAgent, allowIda, { force: true });
        console.log('PASS registry: the upstream retirement is admitted exactly once');
        // Detach a live preset without disposing it, then restore the
        // committed session in a new owner without the old registrations.
        const oldKey = {};
        const oldPreset = createScope(promptOwner, oldKey);
        const link = bindScopeParent(mcpAgent, oldKey);
        try {
          const service = oldPreset.ctx.get('systemPrompt');
          serverSection('old-preset', 'Old instructions', service);
          service.section({ name: 'mcp:old-preset:tools', order: promptOrder, text: 'Old loader' });
          service.section({ name: 'old-preset', order: promptOrder, text: 'Use mcp__old-preset__* tools.' });
          service.section({ name: 'tool:session-query', order: promptOrder, text: 'Use session_search.' });
          oldPreset.ctx.tools.register(definition('session_search'));
          service.section({ name: 'untouched', order: promptOrder, text: 'Other plugin' });
          await commit();
          assert.ok(active().includes('mcp:old-preset:tools'));
          assert.ok(session.state.sections.some(s => s.name === 'tool:session-query'));
          link.rebind({});
          session = { ...session, state: structuredClone(session.state) };
          const removed = await commit();
          assert.deepEqual(active(), expected, 'detached preset must not leave committed MCP sections behind');
          assert.ok(!session.state.sections.some(s => s.name === 'old-preset'));
          assert.ok(!session.state.sections.some(s => s.name === 'tool:session-query'));
          assert.ok(session.state.sections.some(s => s.name === 'untouched'));
          assert.ok(!JSON.stringify(removed).includes('Old instructions'));
          assert.deepEqual(await commit(), []);
        } finally {
          await oldPreset.dispose();
        }
        console.log('PASS registry: a resumed session retires missing preset instructions and loader only once');
      }
      // A separate DSH restriction can remove a server's tools while its resources are still available.
      Host.applyAgentPolicy(promptRoot, mcpAgent, Host.normalizeConfig({}), { force: true });
      const removeExtraMask = mcpAgent.ctx.tools.restrict({ deny: [idaTool] });
      let removeResourceMask;
      try {
        const result = await listResources(mcpAgent, 'ida');
        assert.equal(result.resources[0].name, 'Global notes', 'the masked server still serves resources');
        const resourceText = renderPrompt(await assembleStep());
        assert.ok(!resourceText.includes('### MCP server: ida'), 'global instructions follow the actual step admission');
        assert.ok(resourceText.includes('["ida","yakit"]'), 'both available resource targets stay listed');

        removeResourceMask = mcpAgent.ctx.tools.restrict({ deny: ['list_mcp_resources'] });
        const step = await assembleStep();
        assert.deepEqual(step.tools.map((tool) => tool.name).sort(), sharedResourceTools.slice(1).sort());
        const text = renderPrompt(step);
        assert.ok(!text.includes('list_mcp_resources'), 'the list does not recommend a masked resource tool');
        assert.ok(text.includes('["ida","yakit"]') && text.includes('read_mcp_resource'), 'the remaining resource tools still list both targets');
      } finally {
        removeResourceMask?.();
        removeExtraMask();
      }
      console.log('PASS registry: MCP prompts respect step tool admission and preserve available resource targets');

      if (pipeline) {
        const sample = (name) => ({
          ...definition(name),
          guidance: { section: 'shared-readers', order: 'TOOL_READ', text: names => 'Readers available: ' + names.join(', ') },
        });
        const removeA = promptTools.register(sample('reader_a'));
        const removeB = promptTools.register(sample('reader_b'));
        const readers = new Set(['reader_a']);
        const native = new pipeline.NativeToolRegistry();
        const restrictedAgent = {};
        const restrictedScope = createScope(promptOwner, restrictedAgent);
        restrictedAgent.ctx = restrictedScope.ctx;
        restrictedAgent.ctx.tools.setRoot({
          register: native.register.bind(native), include: native.include.bind(native),
          get: (name, viewer) => readers.has(name) ? native.get(name, viewer) : undefined,
          getAll: viewer => native.getAll(viewer).filter(tool => readers.has(tool.name)),
        });
        try {
          Host.applyAgentPolicy(promptRoot, restrictedAgent, Host.normalizeConfig({}));
          const first = await assembleStep(restrictedAgent);
          assert.deepEqual(first.tools.map(t => t.name), ['reader_a']);
          assert.ok(renderPrompt(first).includes('Readers available: reader_a') && !renderPrompt(first).includes('reader_b'));
          readers.clear();
          assert.ok(!renderPrompt(await assembleStep(restrictedAgent)).includes('Readers available'));
          console.log('PASS registry: shared plugin guidance lists only tools declared in the current step');
        } finally {
          await restrictedScope.dispose();
          await removeB();
          await removeA();
        }
        const client = await import(pathToFileURL(installed.resolve('@deepseek-ai/dsh-mcp-client')).href);
        const manager = promptRoot.extend({ [entryKey]: { options: { name: '@deepseek-ai/dsh-mcp-manager' } } });
        const fiber = usePlugin(manager, client, {
          serverName: 'library', toolLoading: 'on-demand', failOnStartupError: true,
          transport: 'stdio', command: process.execPath,
          args: ['-e', mcpFixtureSource('library', 'Library instructions.')],
          env: { ELECTRON_RUN_AS_NODE: '1' }, reconnect: { enabled: false },
        });
        try {
          await fiber.await();
          const loader = 'mcp__library__load_tools';
          const loaded = 'mcp__library__lookup';
          const setLibrary = (mode, value) => Host.applyAgentPolicy(promptRoot, mcpAgent, Host.normalizeConfig({
            roles: { reviewer: { mode, groups: { '@mcp/library': value } } },
          }), { force: true });
          setLibrary('allow', 'on');
          assert.deepEqual(promptTools.toolCatalog().find(tool => tool.name === loader)?.deferredTools,
            [loaded, 'mcp__library__status'], 'preview recognizes deferred names without registering them');
          const initial = await assembleStep();
          assert.deepEqual(initial.tools.map(t => t.name), [loader]);
          assert.ok(renderPrompt(initial).includes('Library instructions.') && renderPrompt(initial).includes(loader));
          const partialConfig = Host.normalizeConfig({
            roles: { reviewer: { mode: 'open', tools: { [loaded]: 'off' } } },
          });
          Host.applyAgentPolicy(promptRoot, mcpAgent, partialConfig, { force: true });
          const partialCatalog = renderPrompt(await assembleStep());
          assert.ok(!partialCatalog.includes('- lookup'), 'a hidden on-demand tool must not be advertised before loading');
          assert.ok(partialCatalog.includes('- status'), 'other on-demand tools remain available');
          assert.equal(Host.liftAllRestrictions(promptRoot), 1, 'a filtered catalog alone counts as one restriction');
          assert.ok(renderPrompt(await assembleStep()).includes('- lookup'), 'release restores the loader catalog');
          assert.equal(Host.liftAllRestrictions(promptRoot), 0);
          Host.applyAgentPolicy(promptRoot, mcpAgent, partialConfig, { force: true });
          await promptTools.get(loader, mcpAgent).execute({ tools: ['lookup'] }, { agent: mcpAgent });
          Host.applyAgentPolicy(promptRoot, mcpAgent, Host.normalizeConfig({}));
          assert.equal(promptTools.get(loaded, mcpAgent), undefined);
          assert.ok(!renderPrompt(await assembleStep()).includes('- lookup'));
          setLibrary('open', 'off');
          if (promptTools.getRegistration) assert.equal(promptTools.getRegistration(loaded, mcpAgent), undefined);
          const hidden = await assembleStep();
          assert.ok(!hidden.tools.some(t => t.name.startsWith('mcp__library__')));
          assert.equal(promptTools.get(loaded, mcpAgent), undefined);
          assert.ok(!renderPrompt(hidden).toLowerCase().includes('library'));
          setLibrary('allow', 'on');
          assert.deepEqual((await assembleStep()).tools.map(t => t.name).sort(), [loader, loaded].sort());
          const reply = await promptTools.get(loaded, mcpAgent).execute({}, { agent: mcpAgent, signal: AbortSignal.timeout(5000) });
          assert.equal(reply.content[0].text, 'library/lookup', 'the re-enabled tool reaches the real stdio server');
          console.log('PASS registry: a real on-demand client hides loaded agent tools, loader, catalog and instructions together');
        } finally {
          await fiber.dispose();
          Host.applyAgentPolicy(promptRoot, mcpAgent, Host.normalizeConfig({}), { force: true });
        }
      }

      const presetScopeKey = {};
      const presetScope = createScope(promptOwner, presetScopeKey);
      const scopedAgent = {};
      const inheritedScope = createScope(promptOwner, scopedAgent, { parent: presetScopeKey });
      scopedAgent.ctx = inheritedScope.ctx;
      try {
        const presetTool = 'mcp__ida__preset_lookup';
        const { dispose } = register(presetScope.ctx, '@deepseek-ai/dsh-mcp-client', presetTool, { serverName: 'ida' });
        const presetNote = 'Preset documentation for the scoped server.';
        const scopedPrompt = presetScope.ctx.get('systemPrompt');
        const disposePresetNote = serverSection('ida', presetNote, scopedPrompt);
        const disposeNotes = serverSection('review-notes', 'Instructions only.', scopedPrompt);
        // No server-specific tool or mcp:<server> section accompanies this provider.
        const removeOnly = registerResource(presetScope.ctx, 'only-resources', 'Only resources');
        const previousPresets = activePresetImpl;
        const resourceAgent = {};
        const resourceScope = createScope(promptOwner, resourceAgent, { parent: presetScopeKey });
        resourceAgent.ctx = resourceScope.ctx;
        try {
          activePresetImpl = {
            composedPreset: () => 'reviewer',
            list: () => [{ id: 'reviewer' }, { id: 'other' }],
            mount(ctx, id) {
              if (id === 'reviewer') bindScopeParent(scopeOf(ctx), presetScopeKey);
            },
          };
          const open = Host.normalizeConfig({});
          for (const compact of [false, true]) {
            const inventory = await Host.buildInventory(promptRoot, open, { compact });
            const reviewer = inventory.roles.find(role => role.id === 'reviewer');
            const other = inventory.roles.find(role => role.id === 'other');
            assert.deepEqual(reviewer.scopedServers, ['ida', 'only-resources', 'review-notes']);
            assert.ok(!other.scopedServers?.includes('only-resources'));
            assert.ok(!inventory.mcpServers.some(server => server.name === 'only-resources'));
          }
          const effective = async (config, role) => {
            const result = await Host.buildEffective(promptRoot, config, role);
            return result.servers.find(server => server.name === 'only-resources');
          };
          assert.equal((await effective(open, 'reviewer')).visible, true);
          assert.equal(await effective(open, 'other'), undefined);
          assert.ok(renderPrompt(await assembleStep(resourceAgent)).includes('only-resources'));
          const hidden = Host.normalizeConfig({ roles: { reviewer: {
            mode: 'open', groups: { '@mcp/only-resources': 'off' },
          } } });
          Host.applyAgentPolicy(promptRoot, resourceAgent, hidden, { force: true });
          assert.equal((await effective(hidden, 'reviewer')).visible, false);
          assert.ok(!renderPrompt(await assembleStep(resourceAgent)).includes('only-resources'));
          const result = await listResources(resourceAgent, 'only-resources');
          assert.equal(result.resources[0].name, 'Only resources', 'hiding a listing does not revoke resource access');
          console.log('PASS registry: resource-only preset visibility and role isolation');
        } finally {
          activePresetImpl = previousPresets;
          await resourceScope.dispose();
          await removeOnly();
        }
        const inspected = await promptTools.inspectPreset({
          async mount(ctx) { bindScopeParent(scopeOf(ctx), presetScopeKey); },
        }, 'reviewer');
        assert.deepEqual(inspected.scopedServers, ['ida', 'review-notes']);
        await disposeNotes();
        registerResource(presetScope.ctx, 'ida', 'Preset notes');
        // Use a separate agent so switching this server cannot replace the next test's policy snapshot.
        const libraryAgent = {};
        const libraryScope = createScope(promptOwner, libraryAgent, { parent: presetScopeKey });
        libraryAgent.ctx = libraryScope.ctx;
        const serverName = 'review__library';
        const loader = 'mcp__review__library__load_tools';
        const loaded = 'mcp__review__library__lookup';
        const clientModule = '@deepseek-ai/dsh-mcp-client';
        const registration = register(presetScope.ctx, clientModule, loader, { serverName });
        const instructions = serverSection(serverName, 'Library instructions.', scopedPrompt);
        const catalog = scopedPrompt.section({
          name: 'mcp:review__library:tools', order: promptOrder, text: 'Library tool catalog.',
        });
        const resource = registerResource(presetScope.ctx, serverName, 'Library resources');
        try {
          if (pipeline) register(libraryScope.ctx, clientModule, loaded, { serverName });
          const setLibrary = (mode, value) => Host.applyAgentPolicy(promptRoot, libraryAgent,
            Host.normalizeConfig({ roles: { reviewer: { mode, groups: { '@mcp/review__library': value } } } }),
            { force: true });
          setLibrary('allow', 'on');
          const allowed = await assembleStep(libraryAgent);
          assert.ok(allowed.tools.some(tool => tool.name === loader));
          assert.ok(renderPrompt(allowed).includes('Library instructions.'));
          assert.ok(renderPrompt(allowed).includes('Library tool catalog.'));
          assert.ok(!renderPrompt(allowed).includes(presetNote));
          if (pipeline) assert.ok(promptTools.get(loaded, libraryAgent));
          setLibrary('open', 'off');
          const hidden = await assembleStep(libraryAgent);
          assert.ok(!hidden.tools.some(tool => [loader, loaded].includes(tool.name)));
          assert.doesNotMatch(renderPrompt(hidden), /review__library|Library instructions|Library tool catalog/);
          assert.ok(renderPrompt(hidden).includes(presetNote));
          if (pipeline) {
            assert.equal(promptTools.get(loaded, libraryAgent), undefined);
            setLibrary('allow', 'on');
            assert.ok(promptTools.get(loaded, libraryAgent));
          }
          console.log('PASS registry: a preset MCP switch covers the loader, agent tools, instructions and catalog');
        } finally {
          await libraryScope.dispose();
          await registration.dispose();
          await catalog();
          await instructions();
          await resource();
        }
        let updateDuringAssembly = false;
        const updatedNote = 'Scoped documentation registered during the previous assembly.';
        scopedAgent.ctx.on('system-prompt/assemble', (assembly, _context, next) => {
          if (updateDuringAssembly) {
            updateDuringAssembly = false;
            assert.ok(assembly.sections.some((section) => section.name === 'mcp:ida' && section.text.includes('Fixture with tools.')));
            serverSection('ida', updatedNote, scopedPrompt);
          }
          return next();
        });
        const duplicate = register(presetScope.ctx, '@deepseek-ai/dsh-mcp-client', idaTool, { serverName: 'ida' });
        const extraGuidance = scopedPrompt.section({
          name: 'ida', order: promptOrder, text: 'Connector guidance for mcp__ida__* tools.',
        });
        Host.applyAgentPolicy(promptRoot, scopedAgent, denyConfig);
        const masked = await assembleStep(scopedAgent);
        assert.ok(!masked.tools.some(tool => tool.name.startsWith('mcp__ida__')), 'hide both shadowing and additional preset tools');
        assert.ok(!renderPrompt(masked).includes('ida'), 'hide the scoped instructions, resource listing and connector guidance');
        Host.applyAgentPolicy(promptRoot, scopedAgent, Host.normalizeConfig({
          roles: { reviewer: { mode: 'allow', groups: { '@mcp/ida': 'on' } } },
        }), { force: true });
        const admitted = await assembleStep(scopedAgent);
        assert.deepEqual(admitted.tools.map(tool => tool.name).sort(), [idaTool, presetTool].sort());
        assert.ok(renderPrompt(admitted).includes(presetNote) && renderPrompt(admitted).includes('mcp__ida__*'));
        const hideBoth = scopedAgent.ctx.tools.restrict({ deny: [idaTool, presetTool] });
        const noTools = renderPrompt(await assembleStep(scopedAgent));
        assert.ok(!noTools.includes('mcp__ida__*'), 'standalone connector guidance must follow actual tool admission');
        await hideBoth();
        await extraGuidance();
        await duplicate.dispose();
        console.log('PASS registry: scoped MCP shadows follow both deny and allow rules in declarations and prompts');
        Host.applyAgentPolicy(promptRoot, scopedAgent, Host.normalizeConfig({}), { force: true });
        scopedAgent.ctx.tools.restrict({ deny: [idaTool] });

        const scopedStep = await assembleStep(scopedAgent);
        assert.ok(scopedStep.tools.some((tool) => tool.name === presetTool), 'the preset tool is admitted');
        assert.ok(renderPrompt(scopedStep).includes(presetNote), 'the global tool does not control a shadowing preset section');
        const maskScoped = scopedAgent.ctx.tools.restrict({ deny: [presetTool] });
        assert.ok(!renderPrompt(await assembleStep(scopedAgent)).includes(presetNote), 'a scoped instruction follows its own tool admission');
        await maskScoped();
        const resources = await listResources(scopedAgent, 'ida');
        assert.equal(resources.resources[0].name, 'Preset notes', 'the resource target is resolved by the preset scope');

        await dispose();
        const zeroToolStep = await assembleStep(scopedAgent);
        assert.ok(!zeroToolStep.tools.some((tool) => tool.name.startsWith('mcp__ida__')), 'the preset server has no tool');
        assert.ok(renderPrompt(zeroToolStep).includes(presetNote), 'a scoped resource-only section also survives');

        await disposePresetNote();
        updateDuringAssembly = true;
        const inFlight = renderPrompt(await assembleStep(scopedAgent));
        assert.ok(!inFlight.includes('### MCP server: ida'), 'a later registration cannot change the origin of the current assembly');
        assert.ok(renderPrompt(await assembleStep(scopedAgent)).includes(updatedNote), 'the next assembly uses the replacement registration');
        console.log('PASS registry: MCP prompt origin is stable for a single assembly');
      } finally {
        await inheritedScope.dispose();
        await presetScope.dispose();
      }
      console.log('PASS registry: global tool admission preserves preset MCP prompt overrides');

      // 未接管的作用域保持宿主默认行为。
      const untouched = renderPrompt(await promptService.assemble({}));
      assert.ok(untouched.includes('["ida","yakit"]') && untouched.includes('### MCP server: yakit'), 'unmanaged scopes keep host behavior');
      // 逃生开关解除后恢复宿主提示词。
      Host.liftAllRestrictions(promptRoot);
      const restored = renderPrompt(await assembleStep());
      assert.ok(restored.includes('["ida","yakit"]'), 'lift restores the host prompt');
      console.log('PASS registry: scoped MCP prompt filtering on the real SystemPrompt assembly');

      const promptPlugin = { inject: ['tools'], apply: applyExposure };
      const rule = { roles: { reviewer: { mode: 'open', groups: { '@mcp/late-library': 'off' } } } };
      promptPolicyFiber = usePlugin(promptRoot, promptPlugin, rule);
      await promptPolicyFiber.await();
      // Recreate the agent's policy in the managed plugin after the earlier reset.
      const policyContext = promptPolicyFiber.ctx;
      Host.applyAgentPolicy(policyContext, mcpAgent, Host.normalizeConfig(rule), { force: true });
      const revision = promptTools.catalogRevision;
      servers.push('late-library');
      disposeResources.push(registerResource(promptRoot, 'late-library', 'Late library notes'));
      disposeSections.push(serverSection('late-library', 'Only instructions and resources.'));
      assert.ok(!renderPrompt(await assembleStep()).includes('late-library'), 'existing session hides the newly connected server');
      assert.equal(promptTools.catalogRevision, revision, 'an instructions-only server does not register tools');
      await promptPolicyFiber.dispose();
      assert.ok(renderPrompt(await assembleStep()).includes('late-library'), 'policy unload restores host behavior');
      promptPolicyFiber = usePlugin(promptRoot, promptPlugin, {});
      await promptPolicyFiber.await();
      assert.ok(!renderPrompt(await assembleStep()).includes('late-library'), 'reload restores prompt-only policies');
      console.log('PASS registry: prompt-only policy handles late servers and survives plugin reload');

      if (pipeline) {
        const completeKey = {};
        const completeScope = createScope(promptOwner, completeKey);
        const disposeCompleteSection = completeScope.ctx.get('systemPrompt').section({
          name: 'persona', order: 0, text: 'Complete persona prompt.', complete: true,
        });
        const completePresets = {
          list: async () => [{ id: 'complete', name: 'Complete' }],
          async mount(ctx) {
            bindScopeParent(scopeOf(ctx), completeKey);
            return { id: 'complete' };
          },
        };
        const prevPresetImpl = activePresetImpl;
        activePresetImpl = completePresets;
        try {
          const info = await promptTools.inspectPreset(completePresets, 'complete');
          assert.equal(info.completePrompt, true);
          const completeInv = await Host.buildInventory(promptRoot, Host.normalizeConfig({}));
          assert.equal(completeInv.roles[0].completePrompt, true);
          const completeEff = await Host.buildEffective(promptRoot, Host.normalizeConfig({}), 'complete');
          assert.deepEqual(completeEff.servers, []);
          console.log('PASS registry: completePrompt detection omits zero-tool MCP prompt servers');
        } finally {
          activePresetImpl = prevPresetImpl;
          disposeCompleteSection();
          await completeScope.dispose();
        }
      }

      let skillModule = null;
      try {
        skillModule = await import(pathToFileURL(installed.resolve('@deepseek-ai/dsh-skill')).href);
      } catch (error) {
        if (error.code !== 'MODULE_NOT_FOUND') throw error;
        console.log('SKIP skill filter integration: dsh-skill unavailable');
      }
      if (skillModule) {
        await promptPolicyFiber.dispose();
        promptPolicyFiber = undefined;
        const { default: SkillRegistry } = skillModule;
        const skillFiber = usePlugin(promptRoot, SkillRegistry, {});
        for (let attempt = 0; attempt < 30 && !promptRoot.get('skills'); attempt += 1) await new Promise(setImmediate);
        let skillOwner;
        const skillOwnerFiber = usePlugin(promptRoot, { inject: ['skills'], apply(ctx) { skillOwner = ctx; } });
        await skillOwnerFiber.await();
        const skills = promptRoot.get('skills');
        assert.ok(skills, 'real SkillRegistry mounted');
        const removeCuaSkill = skills.register({
          name: 'computer-use', description: 'Built-in CUA rules', source: 'runtime', provider: 'dsh-cua', content: 'CUA body',
        });
        const removeOtherSkill = skills.register({
          name: 'other-skill', description: 'Other', source: 'runtime', provider: 'other', content: 'Other body',
        });
        const removeCuaTool = register(promptRoot, '@deepseek-ai/dsh-cua-windows', 'cua');
        const openKey = {};
        const openScope = createScope(promptOwner, openKey);
        const openAgent = Object.assign(openKey, { ctx: openScope.ctx });
        const projectPresetKey = {};
        const projectPresetScope = createScope(skillOwner, projectPresetKey);
        const removeProjectProvider = projectPresetScope.ctx.skills.registerProvider(() => ({
          name: 'filesystem',
          async list() {
            return [{
              name: 'computer-use', description: 'Project override', source: 'project-dsh', provider: 'filesystem',
              invocation: { modelInvocable: true, userInvocable: true }, rank: 10, locator: 'proj',
            }];
          },
          async get() {
            return {
              name: 'computer-use', description: 'Project override', source: 'project-dsh', provider: 'filesystem',
              invocation: { modelInvocable: true, userInvocable: true }, content: 'Project CUA body',
            };
          },
        }));
        const projectAgentKey = {};
        const projectAgentScope = createScope(promptOwner, projectAgentKey, { parent: projectPresetKey });
        const projectAgent = Object.assign(projectAgentKey, { ctx: projectAgentScope.ctx });
        const cuaRule = {
          roles: {
            reviewer: { mode: 'open', groups: { '@plugin/@deepseek-ai/dsh-cua-bundle': 'off' } },
            openRole: { mode: 'open' },
          },
        };
        const skillPresetMap = new Map([[mcpAgent, 'reviewer'], [openAgent, 'openRole'], [projectAgent, 'reviewer']]);
        const prevSkillAgentsList = activeAgentsList;
        const prevSkillPresetImpl = activePresetImpl;
        activeAgentsList = () => [mcpAgent, openAgent, projectAgent];
        activePresetImpl = { composedPreset: (ctx) => skillPresetMap.get(scopeOf(ctx)) };
        const skillPolicyFiber = usePlugin(promptRoot, promptPlugin, cuaRule);
        await skillPolicyFiber.await();
        try {
          Host.applyAgentPolicy(skillPolicyFiber.ctx, mcpAgent, Host.normalizeConfig(cuaRule), { force: true });
          Host.applyAgentPolicy(skillPolicyFiber.ctx, openAgent, Host.normalizeConfig(cuaRule), { force: true });
          Host.applyAgentPolicy(skillPolicyFiber.ctx, projectAgent, Host.normalizeConfig(cuaRule), { force: true });

          const hiddenSnap = await skills.snapshot({ scope: mcpAgent });
          assert.deepEqual(hiddenSnap.skills.map(s => s.name), ['other-skill']);
          assert.deepEqual((await skills.list({ scope: mcpAgent })).map(s => s.name), ['other-skill']);
          assert.equal(await skills.get('computer-use', { scope: mcpAgent }), undefined);
          assert.equal((await skills.get('other-skill', { scope: mcpAgent }))?.name, 'other-skill');
          skillPresetMap.set(mcpAgent, 'openRole');
          assert.ok((await skills.list({ scope: mcpAgent })).some(skill => skill.name === 'computer-use'));
          skillPresetMap.set(mcpAgent, 'reviewer');
          assert.equal(await skills.get('computer-use', { scope: mcpAgent }), undefined);
          console.log('PASS registry: list and get pick up a role change before the next tool capture');

          assert.deepEqual((await skills.list({ scope: openAgent })).map(s => s.name), ['computer-use', 'other-skill']);
          assert.equal((await skills.get('computer-use', { scope: openAgent }))?.provider, 'dsh-cua');

          const workingPresets = activePresetImpl;
          activePresetImpl = { composedPreset() { throw new Error('preset temporarily unavailable'); } };
          try {
            assert.deepEqual((await skills.list({ scope: openAgent })).map(s => s.name), ['computer-use', 'other-skill']);
            assert.equal((await skills.get('computer-use', { scope: openAgent }))?.provider, 'dsh-cua');
            assert.deepEqual((await skills.list({ scope: mcpAgent })).map(s => s.name), ['other-skill']);
            assert.equal(await skills.get('computer-use', { scope: mcpAgent }), undefined);
            assert.equal((await skills.get('computer-use', { scope: projectAgent }))?.provider, 'filesystem');
            assert.throws(() => promptTools.get('cua', openAgent), 'a normal tool query still requires fresh policy');
          } finally {
            activePresetImpl = workingPresets;
          }
          console.log('PASS registry: skill lookups tolerate preset outages without relaxing real tool resolution');

          const projectList = await skills.list({ scope: projectAgent });
          assert.deepEqual(projectList.map(s => s.name), ['computer-use', 'other-skill']);
          assert.equal((await skills.get('computer-use', { scope: projectAgent }))?.provider, 'filesystem');

          Host.liftAllRestrictions(skillPolicyFiber.ctx);
          assert.deepEqual((await skills.list({ scope: mcpAgent })).map(s => s.name), ['computer-use', 'other-skill']);

          Host.applyAgentPolicy(skillPolicyFiber.ctx, mcpAgent, Host.normalizeConfig(cuaRule), { force: true });
          assert.equal(await skills.get('computer-use', { scope: mcpAgent }), undefined);
          await skillPolicyFiber.dispose();
          assert.equal((await skills.get('computer-use', { scope: mcpAgent }))?.provider, 'dsh-cua');
          console.log('PASS registry: hiding CUA suppresses built-in computer-use skill without hiding project overrides');
        } finally {
          await skillPolicyFiber.dispose();
          activePresetImpl = prevSkillPresetImpl;
          activeAgentsList = prevSkillAgentsList;
          await projectAgentScope.dispose();
          removeProjectProvider();
          await projectPresetScope.dispose();
          await openScope.dispose();
          await removeCuaTool.dispose();
          removeOtherSkill();
          removeCuaSkill();
          await skillOwnerFiber.dispose();
          await skillFiber.dispose();
        }
      }
    } finally {
      await promptPolicyFiber?.dispose();
      for (const dispose of disposeProvides.reverse()) dispose();
      for (const offSection of disposeSections.reverse()) offSection();
      for (const dispose of disposeResources.reverse()) await dispose();
      await mcpScope.dispose();
      await promptOwnerFiber.dispose();
      await resourceFiber.dispose();
      await promptRegistry.dispose();
      await promptFiber.dispose();
      await promptRoot.fiber.dispose();
    }
  }
} finally {
  for (const scope of scopes.reverse()) await scope.dispose();
  await ownerFiber.dispose();
  await registryFiber.dispose();
  await root.fiber.dispose();
  hook.deregister();
}

const toolsVersion = JSON.parse(readFileSync(installed.resolve('@deepseek-ai/dsh-tools/package.json'), 'utf8')).version;
console.log('REAL DSH REGISTRY CHECKS PASSED against', toolsVersion);
await runProfileSmoke(installed);
