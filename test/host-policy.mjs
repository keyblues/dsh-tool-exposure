/**
 * Host-half unit tests for tool-exposure/index.js.
 *
 * Covers config normalization, tool indexing, policy resolution, draft validation,
 * inventory shape (including orphan-role preservation), and the per-agent
 * apply / snapshot / lift state machine — all against fake Cordis contexts.
 *
 * Run: node test/host-policy.mjs
 */
import assert from 'node:assert/strict';
import fs, { mkdtempSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as T from './host-api.mjs';
import { providerFromContext, extensionRows, bundleProvider } from '../providers.js';
import { sessionPolicyPath } from '../session-policy.js';
import { removeTestHome } from './isolated-profile.mjs';

let failures = 0;
function check(name, fn) {
  try {
    fn();
    console.log('PASS', name);
  } catch (error) {
    failures += 1;
    console.log('FAIL', name, '->', error && error.message ? error.message : error);
  }
}
function eq(actual, expected, label) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${label || 'value'}: got ${a}, want ${b}`);
}
function ok(condition, label) {
  if (!condition) throw new Error(label || 'assertion failed');
}

/* ------------------------- config normalization ------------------------- */

check('normalizeConfig: fresh installation discovers providers with no preset tools or groups', () => {
  const config = T.normalizeConfig({});
  eq(config.sources, {}, 'no hardcoded groups');
  eq(config.discovery, true, 'automatic discovery enabled');
  eq(config.unlisted, 'open', 'unlisted');
  eq(config.roles, {}, 'roles');
});

check('default policy: discovers arbitrary tools and presets without installation-specific names', () => {
  const config = T.normalizeConfig({});
  for (const names of [[], ['weatherForecast'], ['mcp__calendar__events', 'notes_find', 'vendor.custom-tool']]) {
    const index = T.buildToolIndex(config, names);
    eq(index.managed, names, 'all registered tools managed');
    eq(index.ungrouped, [], 'no setup needed');
    const policy = T.resolveRolePolicy(config, 'Research.Team v2', index);
    eq([...policy.visible], names, 'new roles keep all tools visible');
    eq([...policy.hidden], [], 'installing applies no restrictions');
  }
});

check('default policy: allow-list works per tool without custom groups', () => {
  const config = T.normalizeConfig({
    roles: { reviewer: { mode: 'allow', tools: { notes_find: 'on' } } },
  });
  const names = T.globalToolNames({ schemas: () => ['mcp__calendar__events', 'notes_find', 'run_code'].map((name) => ({ name })) });
  const policy = T.resolveRolePolicy(config, 'reviewer', T.buildToolIndex(config, names));
  eq([...policy.visible], ['notes_find'], 'per-tool allow-list');
  eq([...policy.hidden], ['mcp__calendar__events'], 'other shared tools hidden');
  ok(!names.includes('run_code'), 'reserved transport stays outside the policy');
});

check('custom groups take priority over the automatic unknown-provider fallback', () => {
  const config = T.normalizeConfig({
    discovery: true,
    sources: { notes: { match: ['notes_*'] } },
    roles: { reviewer: { mode: 'open', groups: { notes: 'off' } } },
  });
  const index = T.buildToolIndex(config, ['notes_find', 'weatherForecast']);
  eq(index.owner.get('notes_find'), 'notes', 'custom ownership');
  eq(index.owner.get('weatherForecast'), '@unknown', 'fallback ownership');
  eq([...T.resolveRolePolicy(config, 'reviewer', index).hidden], ['notes_find'], 'group-specific policy');
});

check('normalizeConfig: explicit empty sources stays empty (no default resurrection)', () => {
  const config = T.normalizeConfig({ sources: {}, roles: {} });
  eq(Object.keys(config.sources), [], 'sources');
  eq(config.discovery, false, 'existing manual scope is preserved');
});

check('automatic groups: core tools stay together ahead of custom matches', () => {
  const catalog = [
    { name: 'official_looking', provider: { plugin: '@vendor/a', official: false } },
    { name: 'same_prefix_a', provider: { plugin: '@deepseek-ai/dsh-tool-a', official: true } },
    { name: 'same_prefix_b', provider: { plugin: '@deepseek-ai/dsh-tool-b', official: true } },
    { name: 'same_prefix_c', provider: { plugin: '@vendor/b', official: false } },
  ];
  const config = T.normalizeConfig({ discovery: true, sources: { all: { match: ['*'] } } });
  const index = T.buildToolIndex(config, catalog.map((tool) => tool.name), catalog);
  eq(index.groups[0].id, '@official/core', 'official group first');
  eq(index.groups[0].tools, ['same_prefix_a', 'same_prefix_b'], 'core tools');
  eq(index.groups[1].id, 'all', 'custom tools stay separate');
  eq(index.owner.get('official_looking'), 'all', 'custom grouping');
  eq(index.providers.get('official_looking').plugin, '@vendor/a', 'real provider retained');
  eq(index.owner.get('same_prefix_a'), '@official/core', 'wildcard cannot swallow official tools');
});

check('official bundles: use enabled row declarations for unknown extensions and preserve old module rules', () => {
  const module = '@deepseek-ai/dsh-tool-files';
  const rows = extensionRows([
    { name: '@deepseek-ai/new-feature', official: true, enabled: true, rows: [{ rowId: 'optional', moduleName: module }] },
    { name: '@deepseek-ai/inactive', official: true, enabled: false, rows: [{ rowId: 'core', moduleName: module }] },
  ]);
  const provider = (id, name = module) => bundleProvider(providerFromContext({ fiber: { entry: { options: { id, name } } } }), rows);
  const catalog = [
    { name: 'read', provider: provider('core') },
    { name: 'search', provider: provider('optional', '@deepseek-ai/dsh-tool-search') },
    { name: 'feature', provider: provider('optional') },
  ];
  const config = T.normalizeConfig({ roles: {
    legacy: { groups: { ['@plugin/' + module]: 'off' } },
    basic: { groups: { '@official/core': 'off' } },
  } });
  const index = T.buildToolIndex(config, catalog.map(item => item.name), catalog);
  eq(index.owner.get('feature'), '@plugin/@deepseek-ai/new-feature', 'newly declared extension');
  eq([...T.resolveRolePolicy(config, 'legacy', index).hidden], ['read'], 'beta module rule');
  eq([...T.resolveRolePolicy(config, 'basic', index).hidden], ['read', 'search'], 'base group switch protects extension');
});

check('official bundles: merge terminal modules, distinguish subagent providers and inherit legacy rules', () => {
  const row = (name, module, provider) => ({
    name, provider: providerFromContext({ fiber: { entry: { options: { name: '@deepseek-ai/' + module, config: { provider } } } } }),
  });
  const catalog = [
    row('terminal_open', 'dsh-tool-terminal'), row('user_terminal_read', 'dsh-terminal-panel'),
    row('renamed_codex', 'dsh-tool-subagent', 'codex'), row('subagent', 'dsh-tool-subagent', 'spawn'),
    row('cua', 'dsh-cua-windows'), row('ralph', 'dsh-tool-ralph'),
    row('session_search', 'dsh-tool-session-query'),
  ];
  const terminal = '@plugin/@deepseek-ai/dsh-experimental-terminal-bundle';
  const codex = '@plugin/@deepseek-ai/dsh-subagent-codex';
  const config = T.normalizeConfig({ roles: {
    chat: { groups: { '@official': 'off', [terminal]: 'on' }, tools: { terminal_open: 'off' } },
    other: { mode: 'allow', groups: { '@official': 'on', [codex]: 'off' } },
  } });
  const index = T.buildToolIndex(config, catalog.map(tool => tool.name), catalog);
  eq(index.groups.find(group => group.id === terminal).tools, ['terminal_open', 'user_terminal_read'], 'one terminal bundle');
  eq(index.owner.get('renamed_codex'), codex, 'codex provider independent of tool name');
  eq(index.owner.get('subagent'), '@official/core', 'native subagent');
  eq(index.owner.get('cua'), '@plugin/@deepseek-ai/dsh-cua-bundle', 'raw CUA');
  eq(index.owner.get('ralph'), '@plugin/@deepseek-ai/dsh-experimental-ralph-bundle', 'Ralph');
  eq(index.owner.get('session_search'), '@plugin/@deepseek-ai/dsh-experimental-session-search', 'session search');
  eq([...T.resolveRolePolicy(config, 'chat', index).visible], ['user_terminal_read'], 'legacy off plus exceptions');
  eq([...T.resolveRolePolicy(config, 'other', index).hidden], ['renamed_codex'], 'legacy on plus override');
});

check('automatic groups: each global MCP server has its own policy', () => {
  const bridge = { plugin: '@deepseek-ai/dsh-mcp-client', official: true };
  const catalog = [
    { name: 'read', provider: { plugin: '@deepseek-ai/dsh-tool-files', official: true } },
    { name: 'mcp__ida__lookup', provider: { ...bridge, mcpServer: 'ida' } },
    { name: 'mcp__notes__lookup', provider: { ...bridge, mcpServer: 'notes' } },
    { name: 'mcp__scoped__lookup', provider: bridge },
    { name: 'mcp__fake__lookup', provider: { plugin: 'some-other-plugin', official: false } },
  ];
  const config = T.normalizeConfig({
    discovery: true,
    sources: { all: { match: ['*'] } },
    roles: { standard: { groups: { '@official': 'off', '@mcp/ida': 'off' } } },
  });
  const index = T.buildToolIndex(config, catalog.map((tool) => tool.name), catalog);
  eq(index.groups.map((group) => group.id), ['@official/core', '@mcp/ida', '@mcp/notes', 'all'], 'group order');
  eq(index.owner.get('mcp__scoped__lookup'), '@official/core', 'scoped bridge keeps its provider group');
  eq(index.owner.get('mcp__fake__lookup'), 'all', 'a tool name alone cannot identify an MCP server');
  eq([...T.resolveRolePolicy(config, 'standard', index).hidden], ['read', 'mcp__ida__lookup', 'mcp__scoped__lookup'], 'independent overrides');
  const manual = T.buildToolIndex({ ...config, discovery: false }, catalog.map((tool) => tool.name), catalog);
  eq(manual.groups.map((group) => group.id), ['all'], 'manual rules');
});

check('normalizeConfig: __proto__ keys cannot hijack the config maps', () => {
  const raw = JSON.parse('{"sources":{"__proto__":{"match":["x_*"]},"ok":{"match":["ok_*"]}},"roles":{"__proto__":{"mode":"allow"}}}');
  const config = T.normalizeConfig(raw);
  eq(Object.keys(config.sources), ['ok'], 'sources keys');
  eq(Object.keys(config.roles), [], 'roles keys');
  ok(Object.getPrototypeOf(config.sources) === Object.prototype, 'sources prototype unchanged');
});

check('normalizeConfig: drops empty match and normalizes roles', () => {
  const config = T.normalizeConfig({
    unlisted: 'closed',
    sources: {
      a: { label: 'A', match: ['a_*', '  ', ''] },
      b: { match: [] },
      c: 'not-an-object',
    },
    roles: {
      expert: { mode: 'allow', groups: { a: 'on', b: 'bogus' }, tools: { x: 'off', y: 'nope' } },
      other: { mode: 'bogus' },
    },
  });
  eq(Object.keys(config.sources), ['a', 'b'], 'a survives, empty-match b is kept for visibility');
  eq(config.sources.a.match, ['a_*'], 'match filtered');
  eq(config.sources.b.match, [], 'empty match kept as []');
  eq(config.unlisted, 'closed', 'unlisted');
  eq(config.roles.expert, { mode: 'allow', groups: { a: 'on' }, tools: { x: 'off' } }, 'expert');
  eq(config.roles.other, { mode: 'open', groups: {}, tools: {} }, 'other defaults to open');
});

/* ----------------------------- tool indexing ---------------------------- */

const CONFIG = T.normalizeConfig({
  unlisted: 'open',
  sources: {
    fofa: { label: 'FOFA', match: ['fofa_*'] },
    device: { label: 'Device', match: ['hdc_*', 'hms_*'] },
  },
  roles: {
    expert: { mode: 'allow', groups: { fofa: 'on' }, tools: { hdc_shell: 'on', fofa_search: 'off' } },
    standard: { mode: 'open', groups: { device: 'off' }, tools: {} },
  },
});
const NAMES = ['everything_status', 'fofa_account', 'fofa_export', 'fofa_search', 'hdc_shell', 'hms_build', 'read'];

check('buildToolIndex: first matching group wins, non-matching tools stay ungrouped', () => {
  const index = T.buildToolIndex(CONFIG, NAMES);
  eq(index.managed, ['fofa_account', 'fofa_export', 'fofa_search', 'hdc_shell', 'hms_build'], 'managed');
  eq(index.ungrouped, ['everything_status', 'read'], 'ungrouped');
  eq(index.owner.get('hms_build'), 'device', 'owner');
});

check('resolveRolePolicy: allow-list + group + tool overrides', () => {
  const index = T.buildToolIndex(CONFIG, NAMES);
  const policy = T.resolveRolePolicy(CONFIG, 'expert', index);
  eq(policy.mode, 'allow', 'mode');
  eq([...policy.visible].sort(), ['fofa_account', 'fofa_export', 'hdc_shell'], 'visible');
  eq([...policy.hidden].sort(), ['fofa_search', 'hms_build'], 'hidden');
});

check('resolveRolePolicy: open baseline minus group override', () => {
  const index = T.buildToolIndex(CONFIG, NAMES);
  const policy = T.resolveRolePolicy(CONFIG, 'standard', index);
  eq([...policy.visible].sort(), ['fofa_account', 'fofa_export', 'fofa_search'], 'visible');
  eq([...policy.hidden].sort(), ['hdc_shell', 'hms_build'], 'hidden');
});

check('resolveRolePolicy: unknown role follows unlisted (open)', () => {
  const index = T.buildToolIndex(CONFIG, NAMES);
  const policy = T.resolveRolePolicy(CONFIG, 'ghost', index);
  eq(policy.configured, false, 'configured');
  eq(policy.visible.size, 5, 'all managed visible');
});

check('resolveRolePolicy: unknown role follows unlisted (closed)', () => {
  const closed = T.normalizeConfig({ ...CONFIG, unlisted: 'closed' });
  const index = T.buildToolIndex(closed, NAMES);
  const policy = T.resolveRolePolicy(closed, 'ghost', index);
  eq(policy.mode, 'allow', 'mode');
  eq(policy.visible.size, 0, 'nothing visible');
});

check('resolveRolePolicy: tool override beats group override', () => {
  const config = T.normalizeConfig({
    sources: { a: { match: ['a_*'] } },
    roles: { r: { mode: 'open', groups: { a: 'off' }, tools: { a_one: 'on' } } },
  });
  const index = T.buildToolIndex(config, ['a_one', 'a_two']);
  eq([...T.resolveRolePolicy(config, 'r', index).visible], ['a_one'], 'visible');
});

/* --------------------------- draft validation --------------------------- */

check('normalizeDraft: missing sources is rejected (no accidental wipe)', () => {
  const result = T.normalizeDraft({ unlisted: 'open', roles: {} });
  ok(result.errors.some((message) => message.includes('sources')), 'missing-sources error');
});

check('normalizeDraft: valid draft round-trips through normalizeConfig', () => {
  const result = T.normalizeDraft({
    unlisted: 'closed',
    sources: { fofa: { label: ' FOFA ', match: ['fofa_*', ''] } },
    roles: { expert: { mode: 'allow', groups: { fofa: 'on' }, tools: { a: 'off' } } },
  });
  eq(result.errors, [], 'errors');
  eq(result.config, {
    discovery: false,
    unlisted: 'closed',
    sources: { fofa: { label: 'FOFA', match: ['fofa_*'] } },
    roles: { expert: { mode: 'allow', groups: { fofa: 'on' }, tools: { a: 'off' } } },
  }, 'config');
  eq(T.normalizeConfig(result.config).sources.fofa.match, ['fofa_*'], 're-normalizes');
});

check('normalizeDraft: invalid ids / empty match / bad mode are rejected or normalized', () => {
  const bad = T.normalizeDraft({
    sources: { 'Bad Id': { match: ['x_*'] }, empty: { match: [] } },
    roles: JSON.parse('{"__proto__":{"mode":"nonsense"}}'),
  });
  ok(bad.errors.some((message) => message.includes('工具组 id')), 'bad source id');
  ok(bad.errors.some((message) => message.includes('match')), 'empty match');
  ok(bad.errors.some((message) => message.includes('角色 id')), 'bad role id');
});

/* ------------------------------ inventory ------------------------------- */

const SCHEMAS = [
  { name: 'fofa_search', description: 'search' },
  { name: 'hdc_shell', description: 'shell' },
  { name: 'read', description: 'read file' },
];
function fakeHostTools() {
  return {
    schemas: () => SCHEMAS,
    get: (name) => SCHEMAS.find((schema) => schema.name === name),
    restrict: () => () => {},
  };
}

async function inventoryFixture() {
  const tools = fakeHostTools();
  const ctx = {
    tools,
    get(name) {
      if (name === 'agentPresets') return { list: async () => [{ id: 'known', name: 'Known' }] };
      if (name === 'configEditor') return { edit() {}, entries: () => [{ options: { id: T.ROW_ID, name: 'dsh-tool-exposure' } }] };
      return undefined;
    },
  };
  const config = T.normalizeConfig({
    sources: { fofa: { label: 'FOFA', match: ['fofa_*'] }, device: { label: 'Device', match: ['hdc_*'] } },
    roles: {
      known: { mode: 'allow', groups: { fofa: 'on' }, tools: {} },
      ghost: { mode: 'open', groups: { device: 'off' }, tools: { 'dead_tool': 'on' } },
      'bad\u0007id': { mode: 'open', groups: {}, tools: {} },
    },
  });
  const inventory = await T.buildInventory(ctx, config);
  return { inventory, config };
}

let inventoryCase = null;

/* --------------------- per-agent apply state machine -------------------- */

function makeAgent(roleId) {
  const agentCtx = {
    __role: roleId,
    restrictions: [],
    tools: {
      schemas: () => SCHEMAS,
      get: (name) => SCHEMAS.find((schema) => schema.name === name),
      restrict: (filter) => {
        const record = Object.fromEntries(Object.entries(filter).map(([key, names]) => [key, [...names]]));
        agentCtx.restrictions.push(record);
        return () => {
          const at = agentCtx.restrictions.indexOf(record);
          if (at >= 0) agentCtx.restrictions.splice(at, 1);
        };
      },
    },
    effect: (fn, label) => {
      const dispose = fn();
      return () => {
        if (typeof dispose === 'function') dispose();
      };
    },
  };
  return { ctx: agentCtx };
}

const browserPeer = { id: 'browser', principal: { kind: 'owner' } };
const fakeConnection = {
  browserPeer,
  admit({ headers }) {
    if (headers.host !== '127.0.0.1:1130') return { rejection: 403 };
    if (headers.cookie === 'fixture=browser') return { peer: browserPeer };
    if (headers.cookie === 'fixture=api') return { peer: { ...browserPeer, id: 'api' } };
    return { rejection: 401 };
  },
};

function makePluginCtx(agents) {
  const presets = {
    composedPreset: (agentCtx) => (agentCtx && typeof agentCtx.__role === 'string' ? agentCtx.__role : undefined),
  };
  return {
    tools: fakeHostTools(),
    effect: (fn) => fn(),
    get(name) {
      if (name === 'agentPresets') return presets;
      if (name === 'agents') return { list: () => agents };
      if (name === 'connection') return fakeConnection;
      return undefined;
    },
  };
}

function makeProfileCtx(agents, profileDir) {
  const context = makePluginCtx(agents);
  return {
    ...context,
    get: (name) => name === 'pluginPackages' ? { resolution: { profileDir } } : context.get(name),
  };
}

const APPLY_CONFIG = T.normalizeConfig({
  sources: { fofa: { match: ['fofa_*'] }, device: { match: ['hdc_*'] } },
  roles: {
    expert: { mode: 'allow', groups: { fofa: 'on' }, tools: {} },
    standard: { mode: 'open', groups: { device: 'off' }, tools: {} },
  },
});

check('applyAgentPolicy: unresolved role immediately uses the open fallback', () => {
  const agent = makeAgent(undefined);
  const ctx = makePluginCtx([agent]);
  const applied = T.applyAgentPolicy(ctx, agent, APPLY_CONFIG);
  eq(applied, true, 'applied');
  eq(agent.ctx.restrictions.length, 0, 'restrictions');
});

check('applyAgentPolicy: a newly bound role replaces the fallback', () => {
  const agent = makeAgent(undefined);
  const ctx = makePluginCtx([agent]);
  T.applyAgentPolicy(ctx, agent, APPLY_CONFIG);
  agent.ctx.__role = 'expert';
  const applied = T.applyAgentPolicy(ctx, agent, APPLY_CONFIG);
  eq(applied, true, 'applied');
  eq(agent.ctx.restrictions.length, 1, 'one restriction');
  eq(agent.ctx.restrictions[0].deny, ['hdc_shell'], 'deny list');
});

check('applyAgentPolicy: idempotent for an unchanged policy signature', () => {
  const agent = makeAgent('expert');
  const ctx = makePluginCtx([agent]);
  T.applyAgentPolicy(ctx, agent, APPLY_CONFIG);
  T.applyAgentPolicy(ctx, agent, APPLY_CONFIG);
  eq(agent.ctx.restrictions.length, 1, 'still one restriction');
});

check('applyAgentPolicy: legacy agents are never touched', () => {
  const agent = makeAgent('expert');
  const ctx = makePluginCtx([agent]);
  T.prepareLiveAgentPolicies(ctx, APPLY_CONFIG);
  const applied = T.applyAgentPolicy(ctx, agent, APPLY_CONFIG);
  eq(applied, false, 'skipped');
  eq(T.readAgentState(agent, T.LEGACY), true, 'legacy');
  eq(agent.ctx.restrictions.length, 0, 'no restriction');
});

check('applyAgentPolicy: unlisted=closed hides every managed tool', () => {
  const agent = makeAgent('nobody');
  const ctx = makePluginCtx([agent]);
  const config = T.normalizeConfig({ unlisted: 'closed', sources: { fofa: { match: ['fofa_*'] } }, roles: {} });
  T.applyAgentPolicy(ctx, agent, config);
  eq(agent.ctx.restrictions.length, 1, 'one restriction');
  eq(agent.ctx.restrictions[0].deny, ['fofa_search'], 'all managed tools denied');
  eq(T.readAgentState(agent, T.APPLIED).signature, 'nobody|fofa_search', 'signature recorded');
});

check('applyAgentPolicy: a role with no managed tools gets no restriction', () => {
  const agent = makeAgent('empty');
  const ctx = makePluginCtx([agent]);
  const config = T.normalizeConfig({ unlisted: 'open', sources: {}, roles: { empty: { mode: 'allow', groups: {}, tools: {} } } });
  T.applyAgentPolicy(ctx, agent, config);
  eq(agent.ctx.restrictions.length, 0, 'no restriction for empty deny');
  eq(T.readAgentState(agent, T.APPLIED).signature, 'empty|', 'signature recorded');
});

check('liftAllRestrictions: disposes, freezes the agent, and reports the count', () => {
  const agent = makeAgent('expert');
  const ctx = makePluginCtx([agent]);
  T.applyAgentPolicy(ctx, agent, APPLY_CONFIG);
  eq(agent.ctx.restrictions.length, 1, 'restricted first');
  const lifted = T.liftAllRestrictions(ctx);
  eq(lifted, 1, 'lifted');
  eq(agent.ctx.restrictions.length, 0, 'restriction gone');
  eq(T.readAgentState(agent, T.LEGACY), true, 'frozen as legacy');
  eq(T.readAgentState(agent, T.APPLIED), undefined, 'cleared applied state');
});

check('catalog refresh keeps the original rule for started agents across a config reload', () => {
  const started = makeAgent('standard');
  const legacy = makeAgent('standard');
  const allowed = { name: 'catalog_lookup', provider: { plugin: '@deepseek-ai/dsh-mcp-client', mcpServer: 'catalog' } };
  const registered = [];
  started.ctx.tools.agentToolCatalog = () => registered;
  const config = T.normalizeConfig({ roles: { standard: { mode: 'allow', groups: { '@mcp/catalog': 'on' } } } });
  const ctx = makePluginCtx([started, legacy]);
  T.applyAgentPolicy(ctx, started, config);
  eq(started.ctx.restrictions, [{ allow: [] }], 'empty catalog still establishes an allow-list');
  T.setAgentState(started, T.STARTED, true);
  T.prepareLiveAgentPolicies(ctx, config);
  registered.push(allowed, { name: 'archive_lookup', provider: { plugin: '@deepseek-ai/dsh-mcp-client', mcpServer: 'archive' } });
  T.refreshAgentPolicies(ctx);
  eq(started.ctx.restrictions, [{ allow: ['catalog_lookup'] }], 'only the approved server is visible');
  eq(legacy.ctx.restrictions, [], 'pre-existing session keeps its host state');
  T.liftAllRestrictions(ctx);
  T.refreshAgentPolicies(ctx);
  eq(started.ctx.restrictions, [], 'manual reset survives catalog changes');
});

check('applyAgentPolicy: a failed replacement preserves the previous mask and prompt view', () => {
  const agent = makeAgent('standard');
  const ctx = makePluginCtx([agent]);
  const originalRestrict = agent.ctx.tools.restrict;
  agent.ctx.tools.restrict = (filter) => {
    if (Array.isArray(filter.deny) && filter.deny.includes('fofa_search')) throw new Error('boom');
    return originalRestrict(filter);
  };
  eq(T.applyAgentPolicy(ctx, agent, APPLY_CONFIG), true, 'initial apply');
  eq(agent.ctx.restrictions.length, 1, 'initial restriction');
  eq(agent.ctx.restrictions[0].deny, ['hdc_shell'], 'initial deny');
  const previousView = T.readAgentState(agent, T.POLICY_VIEW);
  const changed = T.normalizeConfig({
    sources: { fofa: { match: ['fofa_*'] }, device: { match: ['hdc_*'] } },
    roles: { standard: { mode: 'open', groups: { device: 'off' }, tools: { fofa_search: 'off' } } },
  });
  assert.throws(() => T.applyAgentPolicy(ctx, agent, changed, { force: true }), /boom/);
  eq(agent.ctx.restrictions.length, 1, 'previous restriction retained');
  eq(agent.ctx.restrictions[0].deny, ['hdc_shell'], 'retained deny');
  eq(T.readAgentState(agent, T.APPLIED).signature, 'standard|hdc_shell', 'signature retained');
  assert.equal(T.readAgentState(agent, T.POLICY_VIEW), previousView, 'prompt view retained');
});

check('saved session policy survives failed replacement and remembers an explicit reset', () => {
  const prefix = 'dsh-tool-exposure-state-';
  const profile = mkdtempSync(join(tmpdir(), prefix));
  try {
    const session = { id: 'persistent-session', header: { createdAt: 42 } };
    const older = Object.assign(makeAgent('standard'), { session });
    const activeConfig = T.normalizeConfig({ unlisted: 'closed' });
    const withProfile = (agent, dir = profile) => makeProfileCtx([agent], dir);
    T.applyAgentPolicy(withProfile(older), older, APPLY_CONFIG);

    const blockedProfile = join(profile, 'fixture-file');
    writeFileSync(blockedProfile, 'this path cannot hold a profile directory');
    const previousView = T.readAgentState(older, T.POLICY_VIEW);
    assert.throws(() => T.applyAgentPolicy(withProfile(older, blockedProfile), older, activeConfig, { force: true }), /Unable to save/);
    eq(older.ctx.restrictions, [{ deny: ['hdc_shell'] }], 'new mask rolled back after storage failed');
    assert.equal(T.readAgentState(older, T.POLICY_VIEW), previousView);

    const restored = Object.assign(makeAgent('standard'), { session });
    T.applyAgentPolicy(withProfile(restored), restored, activeConfig);
    eq(restored.ctx.restrictions, [{ deny: ['hdc_shell'] }], 'restores the original policy');
    eq(T.liftAllRestrictions(withProfile(restored)), 1, 'reset applies to the restored session');

    const reset = Object.assign(makeAgent('standard'), { session });
    eq(T.applyAgentPolicy(withProfile(reset), reset, activeConfig), false, 'reset survives reopening');
    eq(reset.ctx.restrictions, [], 'the reset session stays unrestricted');
    T.applyAgentPolicy(withProfile(reset), reset, activeConfig, { force: true });
    const reapplied = Object.assign(makeAgent('standard'), { session });
    T.applyAgentPolicy(withProfile(reapplied), reapplied, APPLY_CONFIG);
    eq(reapplied.ctx.restrictions, [{ allow: [] }], 'explicit replacement is restored on the next launch');

    const newSession = Object.assign(makeAgent('standard'), { session: { ...session, header: { createdAt: 43 } } });
    T.applyAgentPolicy(withProfile(newSession), newSession, APPLY_CONFIG);
    eq(newSession.ctx.restrictions, [{ deny: ['hdc_shell'] }], 'a reused ID has a distinct creation identity');
  } finally {
    removeTestHome(profile, prefix);
  }
});

check('a failed first policy write is retried with the original configuration after reload', () => {
  const prefix = 'dsh-tool-exposure-policy-retry-';
  const profile = mkdtempSync(join(tmpdir(), prefix));
  const agent = Object.assign(makeAgent('standard'), { session: { id: 'waiting', header: { createdAt: 42 } } });
  const context = makeProfileCtx([agent], profile);
  const originalRename = fs.renameSync;
  try {
    fs.renameSync = () => { throw Object.assign(new Error('fixture write failure'), { code: 'EACCES' }); };
    syncBuiltinESMExports();
    try {
      assert.throws(() => T.applyAgentPolicy(context, agent, APPLY_CONFIG), /fixture write failure/);
    } finally {
      fs.renameSync = originalRename;
      syncBuiltinESMExports();
    }
    T.prepareLiveAgentPolicies(context, T.normalizeConfig({}));
    T.refreshAgentPolicies(context);
    eq(agent.ctx.restrictions, [{ deny: ['hdc_shell'] }], 'reload retries the policy captured before the failed write');
  } finally {
    removeTestHome(profile, prefix);
  }
});

check('enabling the plugin restores a tracked live session and preserves an untracked session', () => {
  const prefix = 'dsh-tool-exposure-policy-reenable-';
  const profile = mkdtempSync(join(tmpdir(), prefix));
  try {
    const session = { id: 'retained', header: { createdAt: 42 } };
    const original = Object.assign(makeAgent('standard'), { session });
    T.applyAgentPolicy(makeProfileCtx([original], profile), original, APPLY_CONFIG);

    const live = Object.assign(makeAgent('standard'), { session });
    const untracked = Object.assign(makeAgent('standard'), { session: { ...session, id: 'untracked' } });
    const context = makeProfileCtx([live, untracked], profile);
    T.prepareLiveAgentPolicies(context, T.normalizeConfig({ unlisted: 'closed' }));
    T.refreshAgentPolicies(context);
    eq(live.ctx.restrictions, [{ deny: ['hdc_shell'] }], 'the saved policy is restored on enable');
    eq(untracked.ctx.restrictions, [], 'sessions without a saved policy retain host behavior');
    eq(T.readAgentState(untracked, T.LEGACY), true, 'the untracked session remains legacy');
  } finally {
    removeTestHome(profile, prefix);
  }
});

check('reset records the release of a session whose saved policy could not be read', () => {
  const prefix = 'dsh-tool-exposure-policy-reset-';
  const profile = mkdtempSync(join(tmpdir(), prefix));
  try {
    const session = { id: 'unreadable', header: { createdAt: 42 } };
    const broken = Object.assign(makeAgent('standard'), { session });
    const context = makeProfileCtx([broken], profile);
    T.applyAgentPolicy(context, broken, APPLY_CONFIG);
    writeFileSync(sessionPolicyPath(profile, session), 'invalid json');

    const restoring = Object.assign(makeAgent('standard'), { session });
    const restoringContext = makeProfileCtx([restoring], profile);
    assert.throws(() => T.applyAgentPolicy(restoringContext, restoring, APPLY_CONFIG), /Unable to read/);
    T.liftAllRestrictions(restoringContext);

    const reopened = Object.assign(makeAgent('standard'), { session });
    const reopenedContext = makeProfileCtx([reopened], profile);
    T.prepareLiveAgentPolicies(reopenedContext, APPLY_CONFIG);
    T.refreshAgentPolicies(reopenedContext);
    eq(T.applyAgentPolicy(reopenedContext, reopened, APPLY_CONFIG), false, 'the explicit release survives reopening');
    eq(reopened.ctx.restrictions, [], 'the released session keeps host behavior');
  } finally {
    removeTestHome(profile, prefix);
  }
});

/* --------------------- new regression checks (audit) ------------------- */

check('globToRegExp: linear matcher (no ReDoS) and wildcard semantics', () => {
  const pathological = T.globToRegExp('*a'.repeat(8) + 'b');
  const startedAt = Date.now();
  eq(pathological.test('c'.repeat(60)), false, 'pathological non-match');
  ok(Date.now() - startedAt < 200, 'pathological match must stay fast');
  eq(T.globToRegExp('fofa_*').test('fofa_search'), true, 'suffix wildcard');
  eq(T.globToRegExp('fofa_?').test('fofa_x'), true, 'single char');
  eq(T.globToRegExp('fofa_*').test('xfofa_x'), false, 'anchored');
  eq(T.globToRegExp('*').test('anything'), true, 'star matches all');
  eq(T.globToRegExp('a*b*c').test('aXXbYYc'), true, 'multiple stars');
  eq(T.globToRegExp('a*b*c').test('aXXbYY'), false, 'multiple stars miss');
});

check('normalizeConfig: non-object sources means no groups; string match accepted; sizes capped', () => {
  eq(Object.keys(T.normalizeConfig({ sources: null }).sources), [], 'null sources');
  eq(Object.keys(T.normalizeConfig({ sources: [] }).sources), [], 'array sources');
  const config = T.normalizeConfig({
    sources: { a: { match: 'fofa_*' }, b: { match: [] }, c: { match: ['ok_*', 'a'.repeat(300)] } },
  });
  eq(config.sources.a.match, ['fofa_*'], 'string match');
  eq(config.sources.b.match, [], 'empty match kept');
  eq(config.sources.c.match, ['ok_*'], 'oversized item dropped');
  eq(T.buildToolIndex(config, ['fofa_search']).owner.get('fofa_search'), 'a', 'group still owns');
});

check('normalizeDraft: roles required, roster-style ids accepted, unsafe ids rejected', () => {
  const missingRoles = T.normalizeDraft({ sources: { a: { match: ['a_*'] } } });
  ok(missingRoles.errors.some((message) => message.includes('roles')), 'roles required');
  const roster = T.normalizeDraft({
    sources: { a: { match: ['a_*'] } },
    roles: { asset_expert: { mode: 'allow', groups: {}, tools: {} } },
  });
  eq(roster.errors, [], 'roster id accepted');
  eq(Object.keys(roster.config.roles), ['asset_expert'], 'roster id kept');
  const unsafe = T.normalizeDraft({
    sources: { a: { match: ['a_*'] } },
    roles: JSON.parse('{"__proto__":{"mode":"open"}}'),
  });
  ok(unsafe.errors.some((message) => message.includes('角色 id')), 'dangerous role id rejected');
  const numericSource = T.normalizeDraft({ sources: { '1fofa': { match: ['a_*'] } }, roles: {} });
  ok(numericSource.errors.some((message) => message.includes('工具组 id')), 'numeric-first source id rejected');
  const oversized = T.normalizeDraft({ sources: { a: { match: ['a'.repeat(300)] } }, roles: {} });
  ok(oversized.errors.some((message) => message.includes('过长')), 'oversized match rejected');
});

check('normalizeDraft: comma-separated parts are validated after splitting (load/save symmetry)', () => {
  const split = T.normalizeDraft({
    sources: { a: { match: ['a'.repeat(200) + ',' + 'b'.repeat(200)] } },
    roles: {},
  });
  eq(split.errors, [], 'two 200-char parts accepted');
  eq(split.config.sources.a.match.length, 2, 'split into two patterns');
  const tooLong = T.normalizeDraft({ sources: { a: { match: ['a'.repeat(300)] } }, roles: {} });
  ok(tooLong.errors.some((message) => message.includes('过长')), 'single oversized part rejected');
});

check('applyAgentPolicy: frozen agent state is tracked via WeakMap (no repeated layers)', () => {
  const agent = makeAgent('expert');
  const ctx = makePluginCtx([agent]);
  Object.freeze(agent);
  T.applyAgentPolicy(ctx, agent, APPLY_CONFIG);
  T.applyAgentPolicy(ctx, agent, APPLY_CONFIG);
  eq(agent.ctx.restrictions.length, 1, 'one restriction');
  eq(T.readAgentState(agent, T.APPLIED).signature, 'expert|hdc_shell', 'signature stored');
  eq(T.setAgentState(agent, T.LEGACY, true), true, 'state write works on frozen agent');
  eq(T.readAgentState(agent, T.LEGACY), true, 'state read back');
});

check('applyAgentPolicy: unresolved role immediately uses the closed fallback', () => {
  const closed = T.normalizeConfig({
    unlisted: 'closed',
    sources: { fofa: { match: ['fofa_*'] } },
    roles: { expert: { mode: 'allow', groups: { fofa: 'on' }, tools: {} } },
  });
  const agent = makeAgent(undefined);
  const ctx = makePluginCtx([agent]);
  T.applyAgentPolicy(ctx, agent, closed);
  eq(agent.ctx.restrictions.length, 1, 'unlisted applied');
  eq(agent.ctx.restrictions[0].deny, ['fofa_search'], 'unlisted deny');
});

check('mountRoutes: re-registers when the webServer instance changes', () => {
  const makeServer = (name) => ({
    name,
    routes: [],
    register(route) {
      this.routes.push(route);
      return () => {
        this.routes = this.routes.filter((item) => item !== route);
      };
    },
  });
  const first = makeServer('first');
  const second = makeServer('second');
  const mount = (webServer) => {
    let release;
    injectCb({ webServer, effect: fn => { release = fn(); } });
    return release;
  };
  let injectCb;
  const ctx = { inject: (_, callback) => { injectCb = callback; } };
  T.mountRoutes(ctx, T.normalizeConfig({}));
  eq(first.routes.length, 0, 'wait for web service injection');
  const detach = mount(first);
  eq(first.routes.length, 1, 'first server registered');
  detach();
  eq(first.routes.length, 0, 'old server released');
  const stop = mount(second);
  eq(second.routes.length, 1, 'second server registered after replacement');
  stop();
  eq(second.routes.length, 0, 'no stale handler');
});

check('globalToolNames: reserved PTC transport run_code is never managed', () => {
  const tools = {
    schemas: () => [{ name: 'run_code' }, { name: 'fofa_search' }],
    get: () => undefined,
    restrict: () => () => {},
  };
  eq(T.globalToolNames(tools), ['fofa_search'], 'run_code excluded');
  const config = T.normalizeConfig({ sources: { all: { match: ['*'] } }, roles: {} });
  const index = T.buildToolIndex(config, T.globalToolNames(tools));
  ok(!index.managed.includes('run_code'), 'not in managed');
  eq(index.owner.has('run_code'), false, 'no owner');
  const closed = T.normalizeConfig({ unlisted: 'closed', sources: { all: { match: ['*'] } }, roles: {} });
  const records = [];
  const recordingTools = {
    schemas: () => [{ name: 'run_code' }, { name: 'fofa_search' }],
    get: () => undefined,
    restrict: (filter) => {
      records.push(filter);
      return () => {};
    },
  };
  const agent = makeAgent('nobody');
  agent.ctx.tools = recordingTools;
  T.applyAgentPolicy(makePluginCtx([agent]), agent, closed);
  eq(records[0].deny, ['fofa_search'], 'deny never contains run_code');
});

check('normalizeConfig: comma-separated match strings split like the page does', () => {
  const config = T.normalizeConfig({
    sources: { a: { match: ['fofa_*, hdc_*'] }, b: { match: 'fofa_*, hms_*' } },
  });
  eq(config.sources.a.match, ['fofa_*', 'hdc_*'], 'array item split');
  eq(config.sources.b.match, ['fofa_*', 'hms_*'], 'string split');
  const index = T.buildToolIndex(config, ['fofa_search', 'hdc_shell', 'hms_build']);
  eq(index.owner.get('fofa_search'), 'a', 'first group wins');
  eq(index.owner.get('hdc_shell'), 'a', 'second pattern of first group');
  eq(index.owner.get('hms_build'), 'b', 'second group');
});

/* --------------------------- async inventory --------------------------- */

inventoryCase = await inventoryFixture();
check('buildInventory: roles, orphanRoles, diagnostics, managed/ungrouped', () => {
  const { inventory } = inventoryCase;
  eq(inventory.roles.map((role) => role.id), ['known'], 'rendered roles');
  ok(inventory.orphanRoles && inventory.orphanRoles.ghost, 'ghost preserved');
  eq(inventory.orphanRoles.ghost.mode, 'open', 'ghost mode');
  eq(inventory.orphanRoles.ghost.groups, { device: 'off' }, 'ghost groups');
  eq(inventory.orphanRoles.ghost.tools, { dead_tool: 'on' }, 'ghost tools');
  ok(inventory.orphanRoles['bad\u0007id'] === undefined, 'invalid orphan id must not round-trip');
  ok(!inventory.diagnostics.some((item) => item.text.includes('ghost')), 'absent preset is not a configuration problem');
  ok(
    inventory.diagnostics.some((item) => item.text.includes('bad') && item.text.includes('保留')),
    'invalid orphan diagnostic explains preservation',
  );
  ok(!inventory.diagnostics.some((item) => item.text.includes('dead_tool')), 'do not compare a removed preset against the global catalog');
  eq(inventory.managed, 2, 'managed count');
  eq(inventory.ungrouped, ['read'], 'ungrouped');
  eq(inventory.editable, true, 'editable');
  eq(inventory.tools.find((tool) => tool.name === 'fofa_search').source, 'fofa', 'tool source');
});

const dormantPolicy = T.normalizeConfig({
  sources: { device: { match: ['hdc_*'] }, invalid: { match: [] } },
  roles: { restored: { mode: 'allow', groups: { device: 'on' }, tools: { hdc_write: 'off' } } },
});
const dormantCtx = {
  tools: { schemas: () => [] },
  get(name) { if (name === 'agentPresets') return { list: () => [] }; },
};
const absent = await T.buildInventory(dormantCtx, dormantPolicy);
const returned = await T.buildInventory({
  tools: { schemas: () => [{ name: 'hdc_read' }, { name: 'hdc_write' }] },
  get(name) { if (name === 'agentPresets') return { list: () => [{ id: 'restored' }] }; },
}, dormantPolicy);
check('buildInventory: absent presets and unmatched patterns stay quiet and resume without rewriting rules', () => {
  eq(absent.diagnostics.length, 1, 'only the malformed rule needs attention');
  ok(absent.diagnostics[0].text.includes('match 为空'), 'empty match remains actionable');
  eq(absent.sources[0].toolCount, 0, 'unmatched group retained');
  eq(absent.orphanRoles.restored, dormantPolicy.roles.restored, 'missing preset retained');
  eq(returned.configVersion, absent.configVersion, 'same saved configuration');
  eq(returned.sources[0].toolCount, 2, 'group matches again');
  eq(returned.orphanRoles, {}, 'role returned');
  eq([returned.roles[0].configured, returned.roles[0].visible, returned.roles[0].hidden], [true, 1, 1], 'group and exception restored');
});

/* --------------------- async regression checks (audit) ------------------ */

const brokenTools = {
  schemas: () => {
    throw new Error('bad schema');
  },
  get: () => undefined,
  restrict: () => () => {},
};
const brokenAgent = makeAgent('expert');
brokenAgent.ctx.tools = brokenTools;
const brokenCtx = makePluginCtx([brokenAgent]);
check('registry read failure: surfaces an error before marking the policy applied', () => {
  assert.throws(() => T.applyAgentPolicy(brokenCtx, brokenAgent, APPLY_CONFIG), /Unable to read the agent tool catalog/);
  eq(T.readAgentState(brokenAgent, T.APPLIED), undefined, 'no APPLIED signature');
  eq(brokenAgent.ctx.restrictions.length, 0, 'no restriction registered');
});

const brokenInventoryCtx = {
  tools: brokenTools,
  get(name) {
    if (name === 'agentPresets') return { list: async () => [] };
    if (name === 'configEditor') return { edit() {}, entries: () => [] };
    return undefined;
  },
};
const brokenInventory = await T.buildInventory(brokenInventoryCtx, T.normalizeConfig({ sources: {}, roles: {} }));
check('buildInventory: registry read failure surfaces an error diagnostic', () => {
  ok(
    brokenInventory.diagnostics.some((item) => item.level === 'error' && item.text.includes('工具注册表读取失败')),
    'error diagnostic',
  );
  eq(brokenInventory.managed, 0, 'managed empty');
});

const secondModule = await import(new URL('../host/agents.js', import.meta.url).href + `?instance=${Date.now()}`);
check('agent state is shared across module instances (lift works after reload)', () => {
  const agent = makeAgent('expert');
  const ctx = makePluginCtx([agent]);
  T.applyAgentPolicy(ctx, agent, APPLY_CONFIG);
  eq(agent.ctx.restrictions.length, 1, 'instance A applied');
  eq(secondModule.liftAllRestrictions(ctx), 1, 'instance B can lift');
  eq(agent.ctx.restrictions.length, 0, 'restriction lifted');
});

const orderedPresets = {
  list: async () => [
    { id: 'b', order: 2 },
    { id: 'a', order: 0, name: 'A' },
  ],
  remoteExportList: async () => ({ presets: [{ id: 'a', isDefault: true }] }),
};
const orderedInventory = await T.buildInventory(
  {
    tools: fakeHostTools(),
    get(name) {
      if (name === 'agentPresets') return orderedPresets;
      if (name === 'configEditor') return { edit() {}, entries: () => [] };
      return undefined;
    },
  },
  T.normalizeConfig({ sources: { fofa: { match: ['fofa_*'] } }, roles: {} }),
);
check('buildInventory: roster order kept and isDefault read from remoteExportList', () => {
  eq(orderedInventory.roles.map((role) => role.id), ['a', 'b'], 'order');
  eq(orderedInventory.roles[0].isDefault, true, 'default flag');
  eq(orderedInventory.roles[1].isDefault, false, 'non-default flag');
  eq(orderedInventory.roles[0].name, 'A', 'name');
});
check('buildInventory: preserve missing preset metadata for Client localization', () => {
  eq(orderedInventory.roles[1].name, undefined, 'missing name is not replaced with the preset id');
  eq(orderedInventory.roles[1].description, undefined, 'missing description stays missing');
  const wire = JSON.parse(JSON.stringify(orderedInventory.roles[1]));
  eq(Object.hasOwn(wire, 'name'), false, 'wire retains the distinction between built-in and authored names');
  eq(wire.id, 'b', 'stable preset identity is unchanged');
});

const sessionModes = {
  list: async () => [{ id: 'ptc', order: 1 }, { id: 'standard', order: 2 }, { id: 'minimal', order: 3 }],
  remoteExportList: async () => ({
    presets: [{ id: 'ptc', isDefault: true }], legacyIds: ['standard', 'cordis'], legacyEnabled: false,
    unavailable: { standard: { id: 'standard' }, minimal: { id: 'minimal' }, cordis: { id: 'standard' } },
  }),
};
const modesInventory = await T.buildInventory({
  tools: fakeHostTools(),
  get: name => name === 'agentPresets' ? sessionModes : undefined,
}, T.normalizeConfig({ roles: { cordis: { mode: 'allow' }, standard: { mode: 'open' } } }));
check('buildInventory: keep hidden presets editable without copying a retired alias onto its replacement', () => {
  const { roles, orphanRoles } = modesInventory;
  eq(roles.map(role => role.id), ['ptc', 'standard', 'minimal'], 'declared presets only');
  eq(roles.filter(role => role.isDefault).map(role => role.id), ['ptc'], 'agent mode is the default');
  eq(roles.filter(role => role.legacy).map(role => role.id), ['standard'], 'legacy mode id');
  eq(roles.filter(role => role.hiddenFromPicker).map(role => role.id), ['standard', 'minimal'], 'picker omissions');
  eq(roles[1].mode, 'open', 'standard keeps its own rule');
  eq(orphanRoles.cordis.mode, 'allow', 'creator rule stays available for a future declaration');
});

const cuaBundle = '@deepseek-ai/dsh-cua-bundle';
const cuaService = '@deepseek-ai/dsh-cua';
async function cuaInventory(metaOf) {
  const services = {
    pluginPackages: { metaOf },
    computerUse: { providerName: 'dsh-cua' },
    agentPresets: { list: () => [{ id: 'standard' }, { id: 'ptc' }] },
  };
  return T.buildInventory({
    baseUrl: 'file:///profile/package.json',
    tools: { toolCatalog: () => [], presetToolCatalog: () => [] },
    get: name => services[name],
  }, T.normalizeConfig({ roles: { standard: { groups: { ['@plugin/' + cuaBundle]: 'off' } } } }));
}

const bundleMeta = { title: { zh: '旧版电脑操作' }, icon: 'bundle-icon' };
const serviceMeta = { title: { zh: '自动电脑操作服务', ja: 'Computer Useサービス' }, icon: 'service-icon' };
const reads = [];
const legacyCua = await cuaInventory(name => {
  reads.push(name);
  return name === cuaBundle ? bundleMeta : serviceMeta;
});
check('CUA: prefer complete bundle metadata and reuse it across presets', () => {
  assert.deepEqual(reads, [cuaBundle]);
  assert.deepEqual(legacyCua.providerMetadata, [bundleMeta]);
});
const missingIcon = await cuaInventory(name => name === cuaBundle ? { title: bundleMeta.title } : serviceMeta);
check('CUA: a missing icon does not replace the bundle title', () => {
  assert.deepEqual(missingIcon.providerMetadata, [{ title: bundleMeta.title, icon: serviceMeta.icon }]);
});
for (const [label, bundle, icon] of [
  ['manifest name only', { title: cuaBundle, icon: 'bundle-icon' }, 'bundle-icon'],
  ['unreadable bundle', null, 'service-icon'],
]) {
  const inventory = await cuaInventory(name => {
    if (name === cuaService) return serviceMeta;
    if (!bundle) throw new Error('missing package');
    return bundle;
  });
  check('CUA: preserve localized metadata and role rules with ' + label, () => {
    assert.deepEqual(inventory.providerMetadata, [{
      title: { zh: '自动电脑操作', en: 'Computer use', ja: serviceMeta.title.ja }, icon,
    }]);
    assert.equal(inventory.roleTools.standard[0].provider.packageMeta, 0);
    assert.equal(inventory.roleTools.ptc[0].provider.packageMeta, 0);
    assert.deepEqual(Object.fromEntries(inventory.roles.map(role => [role.id, role.hidden])), { standard: 1, ptc: 0 });
  });
}

const perRoleCatalogs = {
  a: [{ name: 'read', provider: { plugin: '@deepseek-ai/dsh-tool-files', official: true } }],
  b: [{ name: 'read', provider: { plugin: '@vendor/documents', official: false } }],
};
const scopedCatalogCtx = {
  tools: {
    toolCatalog: () => [],
    presetToolCatalog: async (_presets, id) => perRoleCatalogs[id],
  },
  get(name) {
    return name === 'agentPresets' ? { list: async () => [{ id: 'a' }, { id: 'b' }] } : undefined;
  },
};
const perRoleInventory = await T.buildInventory(scopedCatalogCtx, T.normalizeConfig({
  discovery: true,
  sources: { documents: { match: ['read'] } },
  roles: { a: { mode: 'open', groups: { '@official': 'off' } } },
}));
check('buildInventory: same-named tools in different presets do not corrupt source diagnostics', () => {
  eq(perRoleInventory.diagnostics, [], 'no false missing-group or empty-match warning');
  eq(perRoleInventory.roleTools.a[0].source, '@official/core', 'official role source');
  eq(perRoleInventory.roleTools.b[0].source, 'documents', 'third-party custom group');
  eq(perRoleInventory.sources[0].toolCount, 1, 'custom group matches another preset');
  eq(perRoleInventory.roles.find((role) => role.id === 'a').hidden, 1, 'official policy applied');
});

const manualCatalogInventory = await T.buildInventory(scopedCatalogCtx, T.normalizeConfig({
  discovery: false, sources: { documents: { match: ['read'] } },
}));
check('buildInventory: full role catalogs remain available when saved discovery is off', () => {
  eq(manualCatalogInventory.roleTools.a.map((tool) => tool.name), ['read'], 'full role catalog for draft preview');
  eq(manualCatalogInventory.globalTools, [], 'separate global scope');
  eq(manualCatalogInventory.roles[0].managed, 0, 'saved manual policy stays global-only');
});

const manualRules = T.normalizeConfig({
  discovery: false, sources: { desktop: { match: ['cua*'] }, common: { match: ['read'] } },
  roles: { standard: { groups: { desktop: 'off' } }, ptc: { groups: { desktop: 'off' } } },
});
const sharedRead = { name: 'read' };
const sharedProgram = { name: 'cua_run_code', provider: { plugin: cuaBundle, official: true } };
const manualCtx = {
  tools: {
    toolCatalog: () => [sharedProgram, sharedRead],
    inspectPreset: async (_presets, id) => ({
      catalog: id === 'chat' ? [] : [id === 'ptc' ? { ...sharedProgram, name: 'cua' } : sharedProgram, sharedRead],
      rootRestricted: id === 'chat',
    }),
  },
  get: name => name === 'agentPresets' ? { list: () => ['standard', 'ptc', 'chat'].map(id => ({ id })) } : undefined,
};
const manualFull = await T.buildInventory(manualCtx, manualRules);
const manualRefs = await T.buildInventory(manualCtx, manualRules, { compact: true });
const manualResults = await Promise.all(['standard', 'ptc', 'chat', null].map(id => T.buildEffective(manualCtx, manualRules, id)));
const fallbackCtx = { ...manualCtx, tools: { toolCatalog: () => [{ ...sharedProgram, unboundOnly: true }, sharedRead] } };
const fallbackInventory = await T.buildInventory(fallbackCtx, manualRules);
const fallbackEffective = await T.buildEffective(fallbackCtx, manualRules, 'standard');
check('manual groups: count only global tools actually offered to the selected role', () => {
  for (const inventory of [manualFull, manualRefs]) {
    eq(inventory.roles.map(role => [role.id, role.visible, role.hidden]), [
      ['chat', 0, 0], ['ptc', 1, 0], ['standard', 1, 1],
    ], 'per-role counts');
    eq(inventory.roleTools.chat, [], 'root can remove all global tools');
    eq(inventory.roleTools.ptc[0].source, null, 'scoped tool has no manual owner');
  }
  eq(manualResults.map(row => [row.visible, row.hidden]), [
    [['read'], ['cua_run_code']], [['read'], []], [[], []], [['cua_run_code', 'read'], []],
  ], 'effective and unbound views');
  eq(fallbackInventory.roleTools.standard.map(tool => tool.name), ['read'], 'a missing inspector cannot confirm a preset CUA entry');
  eq(fallbackEffective.hidden, [], 'a missing inspector cannot assign the unbound fallback');
});

/* ----------------------- route handler integration --------------------- */

function fakeResponse() {
  return {
    statusCode: 0,
    headers: {},
    writableEnded: false,
    headersSent: false,
    setHeader(key, value) {
      this.headers[key.toLowerCase()] = value;
    },
    end(text) {
      this.body = text;
      this.writableEnded = true;
      this.headersSent = true;
    },
  };
}
function fakeRequest(method, url, headers, body) {
  return {
    method,
    url,
    headers,
    on(event, cb) {
      if (event === 'data' && body !== undefined) cb(Buffer.from(body));
      if (event === 'end') cb();
    },
  };
}
async function callRoute(handler, req) {
  const res = fakeResponse();
  await handler(req, res);
  return { status: res.statusCode, payload: JSON.parse(res.body || '{}') };
}
function routeCtx(editor, agents) {
  const tools = {
    schemas: () => [{ name: 'fofa_search', description: 'search' }],
    get: () => undefined,
    restrict: () => () => {},
  };
  return {
    tools,
    effect: (fn) => fn(),
    get(name) {
      if (name === 'tools') return tools;
      if (name === 'agentPresets') {
        return {
          list: async () => [{ id: 'expert', order: 0 }],
          remoteExportList: async () => ({ presets: [{ id: 'expert', isDefault: true }] }),
        };
      }
      if (name === 'configEditor') return editor === null ? undefined : editor || { edit() {}, entries: () => [] };
      if (name === 'agents') return { list: () => agents || [] };
      if (name === 'connection') return fakeConnection;
      return undefined;
    },
  };
}
const ROUTE_CONFIG = T.normalizeConfig({ sources: { fofa: { match: ['fofa_*'] } }, roles: {} });
const written = [];
const routeEditor = {
  entries: () => [{ options: { id: 'tool-exposure' } }],
  edit: async (entry, produce) => {
    written.push(produce());
  },
};
const routeHandler = T.createRouteHandler(routeCtx(routeEditor), ROUTE_CONFIG);
const guard = { 'x-dsh-tool-exposure-plugin': '1', host: '127.0.0.1:1130', cookie: 'fixture=browser' };
const noGuard = await callRoute(routeHandler, fakeRequest('GET', '/plugins/dsh-tool-exposure/ping', { host: '127.0.0.1:1130' }));
const spoofed = await callRoute(
  routeHandler,
  fakeRequest('GET', '/plugins/dsh-tool-exposure/ping', { ...guard, host: 'evil.example:1130', origin: 'http://evil.example:1130' }),
);
const pinged = await callRoute(routeHandler, fakeRequest('GET', '/plugins/dsh-tool-exposure/ping', guard));
const notFound = await callRoute(routeHandler, fakeRequest('GET', '/plugins/dsh-tool-exposure/nope', guard));
const missingRoles = await callRoute(
  routeHandler,
  fakeRequest('POST', '/plugins/dsh-tool-exposure/save', { ...guard, origin: 'http://127.0.0.1:1130' }, '{"unlisted":"open","sources":{}}'),
);
const validBody = JSON.stringify({
  unlisted: 'open',
  sources: { fofa: { match: ['fofa_*'] } },
  roles: { expert: { mode: 'allow', groups: {}, tools: {} } },
});
const saved = await callRoute(
  routeHandler,
  fakeRequest('POST', '/plugins/dsh-tool-exposure/save', { ...guard, origin: 'http://127.0.0.1:1130' }, validBody),
);
const inventory = await callRoute(routeHandler, fakeRequest('GET', '/plugins/dsh-tool-exposure/inventory', guard));

check('route: guard header and Host/Origin validation', () => {
  eq(noGuard.status, 403, 'missing guard');
  eq(spoofed.status, 403, 'spoofed host');
  eq(pinged.status, 200, 'same-origin ping');
  eq(pinged.payload.ok, true, 'ping ok');
  eq(notFound.status, 404, 'unknown route');
});

const missingConnection = T.createRouteHandler({ get: () => undefined }, ROUTE_CONFIG);
const missingConnectionResult = await callRoute(missingConnection, fakeRequest('POST', `${T.ROUTE_PREFIX}/reset`, guard));
const apiPeerResult = await callRoute(routeHandler, fakeRequest('POST', `${T.ROUTE_PREFIX}/reset`, { ...guard, cookie: 'fixture=api' }));
check('route: state changes require the authenticated browser peer', () => {
  eq(missingConnectionResult.status, 503, 'no authentication service');
  eq(apiPeerResult.status, 403, 'API peer cannot reset rules');
});

check('route: /save validates roles and writes through configEditor', () => {
  eq(missingRoles.status, 400, 'missing roles rejected');
  ok(missingRoles.payload.error.includes('roles'), 'roles error');
  eq(saved.status, 200, 'valid save');
  eq(saved.payload.saved, true, 'saved flag');
  eq(written.length, 1, 'configEditor.edit called once');
  eq(written[0].sources.fofa.match, ['fofa_*'], 'sources written');
  eq(written[0].roles.expert.mode, 'allow', 'roles written');
});

check('route: /inventory renders roles and sources', () => {
  eq(inventory.status, 200, 'inventory status');
  eq(inventory.payload.roles.map((role) => role.id), ['expert'], 'roles');
  eq(inventory.payload.roles[0].isDefault, true, 'default flag');
  eq(inventory.payload.sources[0].id, 'fofa', 'sources');
  eq(inventory.payload.managed, 1, 'managed');
});

let currentConfig = ROUTE_CONFIG;
const editingHandler = T.createRouteHandler(routeCtx({
  entries: routeEditor.entries,
  async edit(_entry, update) {
    currentConfig = update(currentConfig);
  },
}), ROUTE_CONFIG);
const saveFromWindow = (draft) => callRoute(editingHandler, fakeRequest(
  'POST', '/plugins/dsh-tool-exposure/save', guard, JSON.stringify(draft),
));
const olderDraft = { ...JSON.parse(validBody), configVersion: inventory.payload.configVersion };
const firstSave = await saveFromWindow(olderDraft);
const secondSave = await saveFromWindow({ ...olderDraft, unlisted: 'closed' });
const repeatedSave = await saveFromWindow(olderDraft);
check('route: a stale window cannot replace a newer save under the editor lock', () => {
  ok(/^[a-f0-9]{64}$/.test(olderDraft.configVersion), 'inventory reports a revision');
  eq(firstSave.status, 200, 'first save');
  ok(firstSave.payload.configVersion !== olderDraft.configVersion, 'save returns the new revision');
  eq(secondSave.status, 409, 'stale save');
  eq(secondSave.payload.code, 'config_conflict', 'conflict response');
  eq(currentConfig.unlisted, 'open', 'first save preserved');
  eq(currentConfig.roles.expert.mode, 'allow', 'first role policy preserved');
  eq(repeatedSave.payload.configVersion, firstSave.payload.configVersion, 'replaying the same save is safe');
});

// An ordinary save cannot represent a malformed legacy role. Only an explicit
// reset may remove it along with valid rules and presets that are now absent.
currentConfig = T.normalizeConfig({
  ...currentConfig, roles: { ...currentConfig.roles, 'bad\u0007id': { mode: 'allow' } },
});
const beforeReset = await saveFromWindow({ ...JSON.parse(validBody), configVersion: T.configVersion(currentConfig) });
const resetFromWindow = (configVersion, headers = guard) => callRoute(editingHandler, fakeRequest(
  'POST', `${T.ROUTE_PREFIX}/reset-config`, headers, JSON.stringify({ configVersion }),
));
const resetVersion = beforeReset.payload.configVersion;
const unauthorizedReset = await resetFromWindow(resetVersion, { ...guard, cookie: 'fixture=api' });
const unversionedReset = await resetFromWindow();
const invalidReset = await resetFromWindow('bad');
const staleReset = await resetFromWindow(olderDraft.configVersion);
check('route: config reset requires an interactive owner and the current revision', () => {
  eq(unauthorizedReset.status, 403, 'read-only peer');
  eq(unversionedReset.status, 400, 'missing revision');
  eq(invalidReset.status, 400, 'invalid revision');
  eq(staleReset.status, 409, 'stale reset');
  eq(staleReset.payload.code, 'config_conflict', 'conflict response');
  eq(currentConfig.roles['bad\u0007id'].mode, 'allow', 'ordinary save retained legacy role');
  eq(T.configVersion(currentConfig), resetVersion, 'no reset was applied');
});
const configReset = await resetFromWindow(resetVersion);
const repeatedReset = await resetFromWindow(resetVersion);
check('route: config reset restores installation defaults including clearing malformed legacy roles', () => {
  eq(configReset.status, 200, 'reset status');
  eq(configReset.payload.saved, true, 'reset saved');
  eq(configReset.payload.appliedTo, 'new-sessions', 'existing sessions retain their policy');
  eq(currentConfig, { discovery: true, unlisted: 'open', sources: {}, roles: {} }, 'installation defaults');
  eq(configReset.payload.configVersion, T.configVersion(currentConfig), 'new revision');
  eq(repeatedReset.payload, configReset.payload, 'retry after success is safe');
});

const badJson = await callRoute(
  routeHandler,
  fakeRequest('POST', '/plugins/dsh-tool-exposure/save', { ...guard, origin: 'http://127.0.0.1:1130' }, '{not json'),
);
const tooBig = await callRoute(
  routeHandler,
  fakeRequest('POST', '/plugins/dsh-tool-exposure/save', { ...guard, origin: 'http://127.0.0.1:1130' }, 'x'.repeat(300 * 1024)),
);
let drainedOversizedRequest = false;
const utf8TooBig = await callRoute(routeHandler, {
  method: 'POST',
  url: '/plugins/dsh-tool-exposure/save',
  headers: { ...guard, origin: 'http://127.0.0.1:1130' },
  on(event, cb) {
    if (event === 'data') cb('你'.repeat(100_000));
    if (event === 'end') cb();
  },
  resume() { drainedOversizedRequest = true; },
});
const encodedBody = JSON.stringify({
  unlisted: 'open',
  sources: { fofa: { match: ['fofa_*'] } },
  roles: { expert: { mode: 'allow', groups: {}, tools: {} } },
});
const encodedRequest = await callRoute(routeHandler, {
  method: 'POST',
  url: '/plugins/dsh-tool-exposure/save',
  headers: { ...guard, origin: 'http://127.0.0.1:1130' },
  on(event, cb) {
    if (event === 'data') cb(encodedBody);
    if (event === 'end') cb();
  },
});
const missingEditorHandler = T.createRouteHandler(routeCtx(null, []), ROUTE_CONFIG);
const missingEditor = await callRoute(
  missingEditorHandler,
  fakeRequest('POST', '/plugins/dsh-tool-exposure/save', { ...guard, origin: 'http://127.0.0.1:1130' }, validBody),
);
const missingEntryHandler = T.createRouteHandler(
  routeCtx({ entries: () => [], edit: async () => {} }, []),
  ROUTE_CONFIG,
);
const missingEntry = await callRoute(
  missingEntryHandler,
  fakeRequest('POST', '/plugins/dsh-tool-exposure/save', { ...guard, origin: 'http://127.0.0.1:1130' }, validBody),
);
const missingEntryInventory = await callRoute(missingEntryHandler, fakeRequest('GET', T.ROUTE_PREFIX + '/inventory', guard));
check('route: missing configuration row is read-only before the first edit', () => {
  eq(missingEntryInventory.payload.editable, false);
  eq(missingEntryInventory.payload.readonlyReason, 'missing_entry');
});
const editFailHandler = T.createRouteHandler(
  routeCtx({ entries: () => [{ options: { id: 'tool-exposure' } }], edit: async () => { throw new Error('boom'); } }, []),
  ROUTE_CONFIG,
);
const editFail = await callRoute(
  editFailHandler,
  fakeRequest('POST', '/plugins/dsh-tool-exposure/save', { ...guard, origin: 'http://127.0.0.1:1130' }, validBody),
);

const closedConfig = T.normalizeConfig({ unlisted: 'closed', sources: { fofa: { match: ['fofa_*'] } }, roles: {} });
const resetAgent = makeAgent('whatever');
T.applyAgentPolicy(makePluginCtx([resetAgent]), resetAgent, closedConfig);
const resetHandler = T.createRouteHandler(routeCtx(undefined, [resetAgent]), closedConfig);
const resetResult = await callRoute(resetHandler, fakeRequest('POST', '/plugins/dsh-tool-exposure/reset', guard));

const debugAgent = makeAgent('expert');
T.setAgentState(debugAgent, T.LEGACY, true);
const debugHandler = T.createRouteHandler(routeCtx(undefined, [debugAgent]), ROUTE_CONFIG);
const debugResult = await callRoute(debugHandler, fakeRequest('POST', '/plugins/dsh-tool-exposure/debug/apply', guard));
const failingAgent = makeAgent('expert');
failingAgent.ctx.tools.restrict = () => { throw new Error('fixture restriction failed'); };
const debugFailure = await callRoute(
  T.createRouteHandler(makePluginCtx([failingAgent]), APPLY_CONFIG),
  fakeRequest('POST', `${T.ROUTE_PREFIX}/debug/apply`, guard),
);
check('route: /debug/apply reports the actual failure', () => {
  eq(debugFailure.payload.ok, false, 'batch status');
  eq(debugFailure.payload.results[0].ok, false, 'agent status');
  eq(debugFailure.payload.results[0].error, 'fixture restriction failed', 'failure reason');
});
const scopedAgent = makeAgent('expert');
scopedAgent.ctx.tools.agentToolCatalog = () => [
  { name: 'inherited_read', provider: { plugin: '@deepseek-ai/dsh-tool-files', official: true } },
  { name: 'vendor_notes', provider: { plugin: 'vendor-notes', official: false } },
];
const debugConfig = T.normalizeConfig({ roles: { expert: { groups: { '@official': 'off' } } } });
const scopedHandler = T.createRouteHandler(makePluginCtx([scopedAgent]), debugConfig);
const scopedDebug = await callRoute(scopedHandler, fakeRequest('GET', '/plugins/dsh-tool-exposure/debug/agents', guard));

check('route: agent diagnostics use inherited tools and their real providers', () => {
  eq(scopedDebug.status, 200, 'diagnostics status');
  eq(scopedDebug.payload.agents[0].managed, 2, 'inherited tools counted');
  eq(scopedDebug.payload.agents[0].denyCount, 1, 'official group restriction counted');
});

check('route: request errors and editor failures map to HTTP status', () => {
  eq(badJson.status, 400, 'bad JSON 400');
  eq(tooBig.status, 413, 'oversized body 413');
  eq(utf8TooBig.status, 413, 'oversized UTF-8 body 413');
  ok(drainedOversizedRequest, 'oversized request is drained');
  eq(encodedRequest.status, 200, 'encoded request body 200');
  eq(missingEditor.status, 200, 'missing editor returns 200 envelope');
  eq(missingEditor.payload.ok, false, 'missing editor ok false');
  ok(missingEditor.payload.error.includes('configEditor'), 'missing editor message');
  eq(missingEntry.status, 200, 'missing entry returns 200 envelope');
  eq(missingEntry.payload.ok, false, 'missing entry ok false');
  eq(editFail.status, 500, 'editor throw 500');
});

const desktopPeer = { id: 'desktop', principal: { kind: 'owner' } };
const asyncConnection = {
  browserPeer: { id: 'browser', principal: { kind: 'owner' } },
  async admit() { return { peer: desktopPeer }; },
  authentication: {
    async authenticate({ headers }) {
      return headers.cookie === 'dsh-desktop-session=fixture' ? { peer: desktopPeer } : null;
    },
  },
};
const asyncRouteBase = routeCtx(routeEditor, []);
const asyncRoute = T.createRouteHandler({
  ...asyncRouteBase,
  get(name) {
    if (name === 'connection') return asyncConnection;
    return asyncRouteBase.get(name);
  },
}, ROUTE_CONFIG);
const asyncDesktopReset = await callRoute(
  asyncRoute,
  fakeRequest('POST', `${T.ROUTE_PREFIX}/reset`, {
    ...guard,
    cookie: 'dsh-desktop-session=fixture',
  }),
);
check('route: awaits async DSH admission and Desktop credential verification', () => {
  eq(asyncDesktopReset.status, 200, 'async desktop reset status');
  eq(asyncDesktopReset.payload.ok, true, 'async desktop reset accepted');
});

check('route: /reset lifts and /debug/apply clears legacy', () => {
  eq(resetResult.status, 200, 'reset status');
  eq(resetResult.payload.lifted, 1, 'lifted count');
  eq(resetAgent.ctx.restrictions.length, 0, 'restriction lifted');
  eq(debugResult.status, 200, 'debug status');
  eq(debugResult.payload.results[0].ok, true, 'debug applied');
  eq(T.readAgentState(debugAgent, T.LEGACY), false, 'legacy cleared');
});

const { apply: applyPlugin } = await import(new URL('../index.js', import.meta.url).href + `?wiring=${Date.now()}`);
check('apply(): event wiring (created/tool-resolution/claimed/disposed/tools-change)', () => {
  const handlers = {};
  const presets = {
    composedPreset: (agentCtx) => agentCtx.__role,
    list: async () => [],
    remoteExportList: async () => ({ presets: [] }),
  };
  const ctx = {
    get(name) {
      if (name === 'agents') return { list: () => [] };
      if (name === 'agentPresets') return presets;
      return undefined;
    },
    on(event, cb) {
      handlers[event] = cb;
      return () => {};
    },
    effect(fn) {
      return fn();
    },
    inject() {
      return () => {};
    },
  };
  applyPlugin(ctx, {
    sources: { device: { match: ['hdc_*'] } },
    roles: { expert: { mode: 'allow', groups: {}, tools: {} } },
  });
  for (const name of ['agent/created', 'dsh-tool-exposure/before-tool-resolution', 'agent/disposed', 'agent/inbox/claimed', 'tools/change']) {
    ok(typeof handlers[name] === 'function', name + ' wired');
  }
  const agent = makeAgent('expert');
  handlers['agent/created']({ agent });
  eq(agent.ctx.restrictions.length, 1, 'created applies restriction');
  agent.ctx.__role = 'open';
  handlers['dsh-tool-exposure/before-tool-resolution'](agent);
  eq(agent.ctx.restrictions.length, 0, 'new role applied before resolution');
  agent.ctx.__role = 'expert';
  handlers['dsh-tool-exposure/before-tool-resolution'](agent);
  eq(agent.ctx.restrictions.length, 1, 'switch back reapplies restriction');
  handlers['agent/inbox/claimed']({ agent });
  eq(T.readAgentState(agent, T.STARTED), true, 'claimed marks started');
  handlers['agent/disposed']({ agent });
  eq(agent.ctx.restrictions.length, 0, 'disposed releases restriction');
});

/* --------------------- MCP 提示词同步隐藏（新增） --------------------- */

const MCP_CATALOG = [
  { name: 'read', provider: { plugin: '@deepseek-ai/dsh-tool-files', official: true } },
  { name: 'mcp__ida__decompile', provider: { plugin: '@deepseek-ai/dsh-mcp-client', official: true, mcpServer: 'ida' } },
];
const UPSTREAM_RESOURCE_TEXT = '## MCP resource servers\n\n'
  + 'Use list_mcp_resources, list_mcp_resource_templates, or read_mcp_resource with one of these names '
  + 'as the server argument: ["ida","yakit"].';

check('buildToolIndex: 零工具 MCP 服务器也成组（discovery）', () => {
  const config = T.normalizeConfig({ discovery: true, sources: {}, roles: {} });
  const names = ['read', 'mcp__ida__decompile'];
  const index = T.buildToolIndex(config, names, MCP_CATALOG, ['yakit', 'ida']);
  const ids = index.groups.map((group) => group.id);
  ok(ids.includes('@mcp/ida'), 'tool-backed ida group');
  ok(ids.includes('@mcp/yakit'), 'zero-tool yakit group');
  eq(index.groups.find((group) => group.id === '@mcp/ida').tools, ['mcp__ida__decompile'], 'ida owns its tool');
  eq(index.groups.find((group) => group.id === '@mcp/yakit').tools, [], 'yakit owns no tool');
  const manual = T.buildToolIndex({ ...config, discovery: false }, names, MCP_CATALOG, ['yakit']);
  ok(!manual.groups.some((group) => group.id === '@mcp/yakit'), 'manual mode keeps automatic servers out');
});

check('resolveRolePolicy: serverPrompts 按组覆盖、工具可见性与 mode 计算', () => {
  const config = T.normalizeConfig({
    discovery: true,
    roles: {
      off: { mode: 'open', groups: { '@mcp/ida': 'off', '@mcp/yakit': 'off' } },
      keep: { mode: 'open', groups: {} },
      toolsOff: { mode: 'open', groups: { '@mcp/ida': 'on' }, tools: { mcp__ida__decompile: 'off' } },
      allow: { mode: 'allow', groups: { '@mcp/yakit': 'on' } },
    },
  });
  const index = T.buildToolIndex(config, ['read', 'mcp__ida__decompile'], MCP_CATALOG, ['yakit', 'ida']);
  const entries = (policy) => Object.fromEntries([...policy.serverPrompts.entries()]);
  eq(entries(T.resolveRolePolicy(config, 'off', index)), { ida: false, yakit: false }, 'off role hides both servers');
  eq(entries(T.resolveRolePolicy(config, 'keep', index)), { ida: true, yakit: true }, 'open baseline keeps both');
  eq(entries(T.resolveRolePolicy(config, 'toolsOff', index)), { ida: false, yakit: true }, '组开着但工具全关时提示词也隐藏');
  eq(entries(T.resolveRolePolicy(config, 'allow', index)), { ida: false, yakit: true }, 'allow 白名单只放行显式开启的服务器');
});

check('discoverMcpServers: manager、config 行与工具目录三来源合并', () => {
  const ctx = {
    get(name) {
      if (name === 'mcpManager') return { list: () => [
        { name: 'managed' }, { name: 'bad name!' }, 'not-a-row',
        { name: 'removed', configured: false }, { name: 'offline', configured: true, status: { state: 'disconnected' } },
      ] };
      if (name === 'configEditor') return {
        entries: () => [
          { options: { id: 'mcp-ida', name: '@deepseek-ai/dsh-mcp-client', config: { serverName: 'ida' } } },
          { options: { name: '@deepseek-ai/dsh-mcp-manager/server', config: { serverName: 'connector' } } },
          { options: { name: '@deepseek-ai/dsh-mcp-manager/server', disabled: true, config: { serverName: 'disabled' } } },
          { options: { id: 'other', name: '@deepseek-ai/dsh-web', config: {} } },
          { options: { id: 'no-name', name: '@deepseek-ai/dsh-mcp-client', config: {} } },
        ],
      };
      return undefined;
    },
  };
  const catalogs = [[{ name: 'x', provider: { mcpServer: 'from-tools' } }]];
  eq(T.discoverMcpServers(ctx, catalogs), ['connector', 'from-tools', 'ida', 'managed', 'offline'], 'merged, validated, sorted');
  eq(T.discoverMcpServers({ get: () => undefined }, []), [], 'no sources means no servers');
});

check('discoverMcpServers: reads global mcpResources servers and records failures', () => {
  const disabled = new Set();
  const ctx = {
    get(name) {
      if (name === 'configEditor') return {
        entries: () => [{ options: { name: '@deepseek-ai/dsh-mcp-client', disabled: true, config: { serverName: 'disabled' } } }],
      };
      if (name === 'mcpResources') return {
        layers: { global: { servers: new Map([['global-res', {}], ['bad name!', {}], ['disabled', {}]]) } },
      };
      return undefined;
    },
  };
  eq(T.discoverMcpServers(ctx, [], [], disabled), ['disabled', 'global-res'], 'global resource servers discovered');
  eq([...disabled], [], 'live global resource server overrides disabled entry');
  const failures = [];
  const brokenCtx = {
    get(name) {
      if (name === 'mcpResources') return {
        layers: { global: { servers: { keys() { throw new Error('boom'); } } } },
      };
      return undefined;
    },
  };
  eq(T.discoverMcpServers(brokenCtx, [], failures), [], 'throwing resource layer degrades safely');
  eq(failures.length, 1, 'failure recorded');
});

check('discoverMcpServers: a failed resource-layer read keeps discoveries from other sources', () => {
  const unavailable = () => { throw new Error('resource layer unavailable'); };
  for (const resources of [
    unavailable,
    () => ({ get layers() { return unavailable(); } }),
    () => ({ layers: { get global() { return unavailable(); } } }),
    () => ({ layers: { global: { get servers() { return unavailable(); } } } }),
    () => ({ layers: { global: { servers: { get keys() { return unavailable(); } } } } }),
  ]) {
    const ctx = {
      get(name) {
        if (name === 'mcpResources') return resources();
        if (name === 'mcpManager') return { list: () => [{ name: 'managed' }] };
      },
    };
    const errors = [];
    eq(T.discoverMcpServers(ctx, [MCP_CATALOG], errors), ['ida', 'managed'], 'other sources preserved');
    eq(errors.length, 1, 'incomplete inventory must pause cleanup');
  }
});

const mcpRecovery = T.normalizeConfig({
  roles: { writer: { mode: 'allow', groups: { '@mcp/reports': 'on' }, tools: { mcp__reports__write: 'off' } } },
});
const mcpInventory = (list, entries = () => [], resources) => T.buildInventory({
  tools: {
    toolCatalog: () => [{ name: 'mcp__active__read', provider: { plugin: '@deepseek-ai/dsh-mcp-client', mcpServer: 'active' } }],
    presetToolCatalog() { return this.toolCatalog(); },
  },
  get(key) {
    if (key === 'configEditor') return { entries };
    if (key === 'mcpManager') return { list };
    if (key === 'mcpResources') return resources;
    if (key === 'agentPresets') return { list: () => [{ id: 'writer' }] };
  },
}, mcpRecovery);
const disabledInventory = await mcpInventory(() => [
  { name: 'reports', configured: true, status: { state: 'disabled' } },
  { name: 'active', configured: true, status: { state: 'disabled' } },
  { name: 'gone', configured: false, status: { state: 'disabled' } },
  { name: 'instructions', configured: true, status: { state: 'connected' } },
], () => [
  { options: { name: '@deepseek-ai/dsh-mcp-manager/server', disabled: true, config: { serverName: 'direct' } } },
  { options: { name: '@deepseek-ai/dsh-mcp-client', disabled: true, config: { serverName: 'instructions' } } },
]);
const resumedInventory = await mcpInventory(() => [{ name: 'reports', configured: true, status: { state: 'connecting' } }]);
check('inventory: disabled MCP servers stay dormant until re-enabled, unlike live or prompt-only servers', () => {
  eq(disabledInventory.disabledMcpServers, ['direct', 'reports'], 'disabled sources');
  eq(disabledInventory.mcpServers, [{ name: 'active', toolCount: 1 }, { name: 'instructions', toolCount: 0 }], 'live and prompt-only');
  eq(disabledInventory.diagnostics, [], 'no warnings for disabled servers');
  eq(resumedInventory.mcpServers.map(server => server.name), ['active', 'reports'], 'returning server');
  eq(resumedInventory.disabledMcpServers, undefined, 'no longer disabled');
  eq(disabledInventory.configVersion, resumedInventory.configVersion, 'no policy change');
  eq(resumedInventory.roles[0].tools, { mcp__reports__write: 'off' }, 'tool override retained');
  eq(resumedInventory.roles[0].groups, { '@mcp/reports': 'on' }, 'server rule retained');
});
for (const partial of [
  await mcpInventory(() => null),
  await mcpInventory(() => [], () => null),
  await mcpInventory(() => [], undefined, { get layers() { throw new Error('resource layer unavailable'); } }),
]) {
  check('inventory: an incomplete MCP source suspends cleanup', () => {
    eq(partial.roles[0].catalogComplete, false, 'partial list');
    eq(partial.mcpServers.map(server => server.name), ['active'], 'the known server remains visible');
    ok(partial.diagnostics.some(item => item.text.includes('MCP')), 'incomplete scan diagnostic');
    eq(partial.roles[0].tools, mcpRecovery.roles.writer.tools, 'preserved tool override');
  });
}

function makeView(overrides = {}) {
  return {
    mode: overrides.mode ?? 'open',
    visible: new Set(overrides.visible ?? []),
    hidden: new Set(overrides.hidden ?? []),
    serverPrompts: new Map(overrides.servers ?? []),
  };
}

check('rebuildResourceSection: 无需变化时逐字节保留上游文本', () => {
  const view = makeView({ servers: [['ida', true], ['yakit', true]] });
  eq(T.rebuildResourceSection(UPSTREAM_RESOURCE_TEXT, view), UPSTREAM_RESOURCE_TEXT, 'byte-identical');
});

check('rebuildResourceSection: 隐藏部分服务器后重写名单', () => {
  const view = makeView({ servers: [['ida', true], ['yakit', false]] });
  eq(
    T.rebuildResourceSection(UPSTREAM_RESOURCE_TEXT, view),
    '## MCP resource servers\n\nUse list_mcp_resources, list_mcp_resource_templates, or read_mcp_resource with one of these names as the server argument: ["ida"].',
    'yakit dropped from the listing',
  );
});

check('rebuildResourceSection: 服务器全隐藏或资源工具不可见时删除整节', () => {
  eq(T.rebuildResourceSection(UPSTREAM_RESOURCE_TEXT, makeView({ servers: [['ida', false], ['yakit', false]] })), null, 'no visible server');
  const hidden = makeView({
    visible: ['read'],
    hidden: ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'],
    servers: [['ida', true]],
  });
  eq(T.rebuildResourceSection(UPSTREAM_RESOURCE_TEXT, hidden), null, 'resource tools hidden');
});

check('rebuildResourceSection: 部分资源工具隐藏时只点名可见工具', () => {
  const view = makeView({
    visible: ['read', 'read_mcp_resource'],
    hidden: ['list_mcp_resources', 'list_mcp_resource_templates'],
    servers: [['ida', true], ['yakit', true]],
  });
  eq(
    T.rebuildResourceSection(UPSTREAM_RESOURCE_TEXT, view),
    '## MCP resource servers\n\nUse read_mcp_resource with one of these names as the server argument: ["ida","yakit"].',
    'single tool mention with both servers kept',
  );
});

check('rebuildResourceSection: 未识别格式原样放行', () => {
  eq(T.rebuildResourceSection('some other section text', makeView()), 'some other section text', 'unknown text passthrough');
  eq(T.rebuildResourceSection('', makeView()), '', 'empty stays empty');
});

check('filterMcpPresentation: 按服务器裁剪 section，其余不动，输入不被修改', () => {
  const view = makeView({ servers: [['ida', false], ['yakit', true]] });
  const assembly = {
    sections: [
      { name: 'harness:identity', text: 'You are an AI agent.' },
      { name: 'mcp-resource-servers', interpolate: false, text: UPSTREAM_RESOURCE_TEXT },
      { name: 'mcp:ida', interpolate: false, text: '### MCP server: ida\n\nIDA.' },
      { name: 'mcp:yakit', interpolate: false, text: '### MCP server: yakit\n\nYakit.' },
    ],
  };
  const filtered = T.filterMcpPresentation(assembly, view);
  eq(filtered.sections.map((section) => section.name), ['harness:identity', 'mcp-resource-servers', 'mcp:yakit'], 'ida section dropped');
  ok(filtered.sections[1].text.endsWith('["yakit"].'), 'ida removed from the listing, yakit kept');
  eq(filtered.sections[1].interpolate, false, 'interpolate flag preserved');
  eq(assembly.sections.length, 4, 'input assembly untouched');
});

check('session search and CUA guidance follow the captured native or PTC step', () => {
  const search = { name: 'tool:session-query', text: 'Use session_search, session_trace or session_event_read.' };
  const cua = { name: 'computer-use:dsh-cua', text: 'Use computer-use.' };
  const other = { name: 'project', text: 'For session_search see our guide.' };
  const assembly = { sections: [search, cua, other] };
  const view = makeView();
  const binding = { name: 'cua' };
  view.cuaTool = { name: binding.name, definition: binding };
  ok(T.filterMcpPresentation(assembly, view) === assembly, 'unrestricted guidance keeps the original bytes');
  const captured = root => ({
    toolStep: {
      agent: { ctx: { tools: { selectBaseRoot: () => root, registrations: { getAll: () => [{ name: 'session_trace' }] } } } },
      declarations: [{ name: 'run_code' }],
    },
  });
  const native = T.filterMcpPresentation(assembly, view, captured({}));
  eq(native.sections, [other], 'native run_code does not imply PTC bindings');
  const ptc = captured({ bindings: () => [{ name: 'session_event_read' }, binding] });
  const partial = T.filterMcpPresentation(assembly, view, ptc);
  eq(partial.sections.slice(1), [cua, other], 'PTC binding keeps its guidance');
  ok(partial.sections[0].text.includes('session_event_read'), 'admitted history tool mentioned');
  ok(!/session_search|session_trace/.test(partial.sections[0].text), 'unavailable history tools omitted');
  const restricted = makeView({ hidden: ['session_event_read'] });
  restricted.cuaTool = view.cuaTool;
  eq(T.filterMcpPresentation(assembly, restricted, ptc).sections, [cua, other], 'a binding cannot widen a role rule');
  const collision = captured({ bindings: () => [{ name: 'cua' }] });
  eq(T.filterMcpPresentation(assembly, view, collision).sections, [other], 'a different binding cannot stand in for CUA');
  const wrapped = { toolStep: { declarations: [{ name: 'cua', origin: binding }] } };
  eq(T.filterMcpPresentation(assembly, view, wrapped).sections, [cua, other], 'a host-derived CUA entry keeps guidance');
  const ordinary = { toolStep: { declarations: [{ name: 'cua' }, { name: 'cua_run_code' }] } };
  eq(T.filterMcpPresentation(assembly, view, ordinary).sections, [other], 'matching names do not prove native ownership');
  eq(T.filterMcpPresentation(assembly, makeView(), ptc).sections.slice(1), [other], 'no official provider in this scope');
  const restored = T.filterMcpPresentation({ sections: [other] }, view, undefined, undefined, true, assembly.sections);
  eq(restored.sections.filter(s => s.retire).map(s => s.name), [search.name, cua.name], 'retire detached guidance only');
});

check('filterMcpPresentation: preserves upstream retire sections verbatim', () => {
  const retired = {
    name: 'computer-use:dsh-cua', order: 10, retire: true, interpolate: false,
    text: 'The CUA instructions no longer apply.',
  };
  const other = { name: 'project', text: 'Keep me.' };
  const assembly = { sections: [retired, other] };
  const view = makeView();
  view.hideCuaPrompt = true;
  ok(T.filterMcpPresentation(assembly, view) === assembly, 'non-incremental keeps upstream retire section');
  ok(
    T.filterMcpPresentation(assembly, view, undefined, undefined, true, [{ name: 'computer-use:dsh-cua', text: 'old' }]) === assembly,
    'incremental keeps upstream retire text without duplicating',
  );
});

check('filterMcpPresentation: non-Error admission failures stay fail-closed', () => {
  const context = { toolStep: { get declarations() { throw null; } } };
  const assembly = { sections: [{ name: 'mcp:ida', text: '### MCP server: ida' }] };
  const view = makeView({ servers: [['ida', false]] });
  eq(T.filterMcpPresentation(assembly, view, context, new Map()).sections, [], 'hidden server remains hidden');
});

check('MCP: on-demand catalog exceptions match normalized names and preserve unrelated entries', () => {
  const long = 'x'.repeat(90);
  const text = '### On-demand tools from MCP server api\n\n- search.v2: search with filters\n- ' + long + '\n- search';
  const loader = { name: 'mcp__api__load_tools', guidance: { section: 'mcp:api:tools', text: () => text } };
  const names = T.deferredMcpTools(loader, 'api');
  eq(names, ['mcp__api__search_v2_2e4e09ac09b4', 'mcp__api__' + 'x'.repeat(41) + '_ea2e950bf5e4', 'mcp__api__search'], 'public names');
  const assembly = { sections: [{ name: loader.guidance.section, text }] };
  const view = makeView();
  view.toolOverrides = { [names[0]]: 'off', [names[1]]: 'off' };
  const partial = T.filterMcpPresentation(assembly, view);
  eq(partial.sections[0].text, '### On-demand tools from MCP server api\n\n- search', 'one remaining entry');
  view.toolOverrides[names[2]] = 'off';
  eq(T.filterMcpPresentation(assembly, view).sections, [], 'no empty loader catalog');
  eq(assembly.sections[0].text, text, 'shared source untouched');
});

check('MCP: 7776 combinations of role, server, per-tool and step admission rules', () => {
  const loader = 'mcp__lib__load_tools';
  const names = [loader, 'mcp__lib__lookup', 'mcp__lib__status', 'read_mcp_resource'];
  const mcp = { plugin: '@deepseek-ai/dsh-mcp-client', official: true, mcpServer: 'lib' };
  const shared = { plugin: '@deepseek-ai/dsh-mcp-resources', official: true };
  const catalog = names.map((name, i) => ({ name, provider: i === 3 ? shared : mcp }));
  const index = T.buildToolIndex(T.normalizeConfig({}), names, catalog);
  const assembly = { sections: [
    { name: 'mcp:lib', text: 'Instructions' },
    { name: 'mcp:lib:tools', text: '### On-demand tools from MCP server lib\n\n- lookup: Find\n- status: Check' },
    { name: 'mcp-resource-servers', text: UPSTREAM_RESOURCE_TEXT.replace('["ida","yakit"]', '["lib"]') },
    { name: 'lib', text: 'Use mcp__lib__*' },
  ] };
  const original = structuredClone(assembly);
  const origins = new Map([['mcp:lib', [loader]], ['mcp:lib:tools', [loader]]]);
  const resolve = (value, fallback) => value === undefined ? fallback : value === 'on';
  const choices = [undefined, 'on', 'off'];
  let checked = 0;
  for (const mode of ['open', 'allow']) for (const group of choices) {
    const enabled = resolve(group, mode === 'open');
    for (const load of choices) for (const lookup of choices) for (const status of choices) for (const resource of choices) {
      const flags = [load, lookup, status, resource];
      const tools = Object.fromEntries(names.map((name, i) => [name, flags[i]]));
      const config = T.normalizeConfig({ roles: { r: { mode, groups: { '@mcp/lib': group }, tools } } });
      const view = T.resolveRolePolicy(config, 'r', index);
      view.toolOverrides = config.roles.r.tools;
      const allowed = flags.map((value, i) => resolve(value, i === 3 ? mode === 'open' : enabled));
      assert.deepEqual([...view.visible], names.filter((_, i) => allowed[i]));
      for (let mask = 0; mask < 16; mask++) {
        const admitted = allowed.map((value, i) => value && Boolean(mask & (1 << i)));
        const context = { toolStep: { declarations: catalog.filter((_, i) => admitted[i]) } };
        const result = T.filterMcpPresentation(assembly, view, context, origins);
        const sections = new Map(result.sections.map(s => [s.name, s.text]));
        const list = sections.get('mcp:lib:tools') ?? '';
        const scenario = JSON.stringify({ mode, group, flags, mask });
        assert.equal(sections.has('mcp:lib'), enabled && admitted[0], scenario);
        assert.equal(sections.has('lib'), enabled && admitted.slice(0, 3).some(Boolean), scenario);
        assert.equal(list.includes('- lookup'), enabled && admitted[0] && allowed[1], scenario);
        assert.equal(list.includes('- status'), enabled && admitted[0] && allowed[2], scenario);
        assert.equal(sections.has('mcp-resource-servers'), enabled && allowed.slice(0, 3).some(Boolean) && admitted[3], scenario);
        checked++;
      }
    }
  }
  assert.equal(checked, 7776);
  assert.deepEqual(assembly, original);
});

check('filterMcpPresentation: official connector guidance follows its server without removing unrelated text', () => {
  const guide = { name: 'tencent-docs', text: 'Tools named `mcp__tencent-docs__*` come from the Tencent Docs plugin.' };
  const unrelated = [{ name: 'tencent-docs', text: 'Local notes' }, { name: 'persona', text: guide.text }];
  const assembly = { sections: [guide, ...unrelated, { name: 'mcp:tencent-docs:tools', text: 'catalog' }] };
  const view = makeView({ servers: [['tencent-docs', false]] });
  eq(T.filterMcpPresentation(assembly, view).sections, unrelated, 'only the connector sections are removed');
  ok(T.filterMcpPresentation(assembly, makeView()) === assembly, 'open policy keeps all sections');
});

check('filterMcpPresentation: 无变化时原样返回同一对象', () => {
  const assembly = { sections: [{ name: 'mcp-resource-servers', text: UPSTREAM_RESOURCE_TEXT }] };
  const view = makeView({ servers: [['ida', true], ['yakit', true]] });
  ok(T.filterMcpPresentation(assembly, view) === assembly, 'same reference when nothing changes');
});

check('filterMcpPresentation: allow 模式下未成组服务器也隐藏，open 模式保留', () => {
  const allowView = makeView({ mode: 'allow', visible: ['read'] });
  const assembly = { sections: [{ name: 'mcp:unknown', text: 'x' }, { name: 'keep', text: 'y' }] };
  eq(T.filterMcpPresentation(assembly, allowView).sections.map((section) => section.name), ['keep'], 'unknown hidden in allow mode');
  const openView = makeView({ mode: 'open' });
  eq(T.filterMcpPresentation(assembly, openView).sections.length, 2, 'unknown kept in open mode');
});

function makePromptAgent(roleId) {
  const agent = makeAgent(roleId);
  const registered = [];
  agent.ctx.on = (event, listener) => {
    registered.push({ event, listener });
    return () => {
      const at = registered.findIndex((entry) => entry.listener === listener);
      if (at >= 0) registered.splice(at, 1);
    };
  };
  agent.__listeners = registered;
  return agent;
}

const MCP_APPLY_CONFIG = T.normalizeConfig({
  discovery: true,
  roles: { standard: { mode: 'open', groups: { '@mcp/ida': 'off', '@mcp/yakit': 'off' } } },
});

const promptAgent = makePromptAgent('standard');
promptAgent.ctx.tools.agentToolCatalog = () => MCP_CATALOG;
const promptBaseCtx = makePluginCtx([promptAgent]);
const promptCtx = {
  ...promptBaseCtx,
  get(name) {
    if (name === 'mcpManager') return { list: () => [{ name: 'yakit' }] };
    return promptBaseCtx.get(name);
  },
};
T.applyAgentPolicy(promptCtx, promptAgent, MCP_APPLY_CONFIG);
T.applyAgentPolicy(promptCtx, promptAgent, MCP_APPLY_CONFIG);
const promptListener = promptAgent.__listeners[0]?.listener;
const promptAssembly = {
  sections: [
    { name: 'harness:identity', text: 'You are an AI agent.' },
    { name: 'mcp-resource-servers', interpolate: false, text: UPSTREAM_RESOURCE_TEXT },
    { name: 'mcp:ida', interpolate: false, text: '### MCP server: ida\n\nIDA.' },
    { name: 'mcp:yakit', interpolate: false, text: '### MCP server: yakit\n\nYakit.' },
  ],
};
const promptFiltered = typeof promptListener === 'function'
  ? await promptListener(promptAssembly, {}, async () => promptAssembly)
  : null;
check('applyAgentPolicy: 记录提示词视图并注册一次作用域监听器', () => {
  const view = T.readAgentState(promptAgent, T.POLICY_VIEW);
  ok(view !== undefined, 'policy view stored');
  eq(view.mode, 'open', 'view mode');
  eq([...view.serverPrompts.keys()].sort(), ['ida', 'yakit'], 'view tracks servers');
  eq(promptAgent.__listeners.map((entry) => entry.event), ['system-prompt/assemble'], 'one scoped listener despite two applies');
  ok(promptFiltered !== null, 'listener produced a result');
});
check('applyAgentPolicy: waterfall 监听器按角色裁剪 MCP 提示词', () => {
  eq(promptFiltered.sections.map((section) => section.name), ['harness:identity'], 'MCP sections dropped entirely');
  eq(promptAssembly.sections.length, 4, 'input assembly untouched');
});

const liftedBoth = T.liftAllRestrictions(promptCtx);
check('liftAllRestrictions: 同时解除提示词监听器并清空视图', () => {
  eq(liftedBoth, 1, 'count the same agent only once');
  eq(promptAgent.__listeners.length, 0, 'listener removed');
  eq(T.readAgentState(promptAgent, T.POLICY_VIEW), undefined, 'view cleared');
});

check('liftAllRestrictions: counts prompt-only suppression without counting unrestricted open sessions', () => {
  const promptOnlyAgent = makePromptAgent('standard');
  const unrestrictedAgent = makePromptAgent('other');
  promptOnlyAgent.ctx.tools.agentToolCatalog = () => [];
  unrestrictedAgent.ctx.tools.agentToolCatalog = () => [];
  const config = T.normalizeConfig({
    discovery: true,
    roles: { standard: { mode: 'open', groups: { '@mcp/quiet': 'off' } } },
  });
  const baseCtx = makePluginCtx([promptOnlyAgent, unrestrictedAgent]);
  const ctx = {
    ...baseCtx,
    get(name) {
      if (name === 'mcpManager') return { list: () => [{ name: 'quiet' }] };
      return baseCtx.get(name);
    },
  };
  T.applyAgentPolicy(ctx, promptOnlyAgent, config);
  T.applyAgentPolicy(ctx, unrestrictedAgent, config);
  eq(T.readAgentState(promptOnlyAgent, T.APPLIED)?.dispose, null, 'no tool restriction needed');
  eq(T.readAgentState(promptOnlyAgent, T.POLICY_VIEW)?.serverPrompts.get('quiet'), false, 'prompt suppressed');
  eq(T.readAgentState(unrestrictedAgent, T.APPLIED)?.dispose, null, 'unrestricted has no tool restriction');
  eq(T.liftAllRestrictions(ctx), 1, 'only the prompt-suppressed session is counted');
});

async function liftAfterAssembly(config, assembly, catalog) {
  const agent = makePromptAgent('reviewer');
  const ctx = makePluginCtx([agent]);
  if (catalog) agent.ctx.tools.agentToolCatalog = () => catalog;
  T.applyAgentPolicy(ctx, agent, config);
  const listener = agent.__listeners.find(item => item.event === 'system-prompt/assemble').listener;
  const filtered = await listener(assembly, {}, async () => assembly);
  const lifted = T.liftAllRestrictions(ctx);
  return { filtered, lifted, listeners: agent.__listeners.length, second: T.liftAllRestrictions(ctx) };
}

const manualLift = await liftAfterAssembly(T.normalizeConfig({
  discovery: false, sources: {}, roles: { reviewer: { mode: 'allow' } },
}), promptAssembly);
check('liftAllRestrictions: a manual allow list can hide MCP instructions without masking tools', () => {
  eq(manualLift.filtered.sections.map(s => s.name), ['harness:identity'], 'MCP hidden');
  eq(manualLift.listeners, 0, 'prompt filter removed');
  eq(manualLift.lifted, 1, 'one affected agent');
  eq(manualLift.second, 0, 'no duplicate count');
});

const loaderHeading = '### On-demand tools from MCP server books';
const loaderAssembly = {
  sections: [{ name: 'mcp:books:tools', text: loaderHeading + '\n- lookup: Find\n- status: Check' }],
};
const loaderCatalog = [{
  name: 'mcp__books__load_tools',
  provider: { plugin: '@deepseek-ai/dsh-mcp-client', mcpServer: 'books' },
}];
const deferredLift = await liftAfterAssembly(T.normalizeConfig({
  roles: { reviewer: { mode: 'open', tools: { mcp__books__lookup: 'off' } } },
}), loaderAssembly, loaderCatalog);
check('liftAllRestrictions: a hidden deferred tool changes the loader catalog before registration', () => {
  eq(deferredLift.filtered.sections[0].text, loaderHeading + '\n- status: Check', 'filtered');
  eq(deferredLift.listeners, 0, 'prompt filter removed');
  eq(deferredLift.lifted, 1, 'one affected agent');
  eq(deferredLift.second, 0, 'no duplicate count');
});

const openLift = await liftAfterAssembly(T.normalizeConfig({
  roles: { reviewer: { mode: 'open', tools: { mcp__books__lookup: 'on', mcp__other__lookup: 'off' } } },
}), loaderAssembly, loaderCatalog);
check('liftAllRestrictions: enabling a deferred tool or hiding one on an absent server leaves the loader open', () => {
  ok(openLift.filtered === loaderAssembly, 'no prompt change');
  eq(openLift.lifted, 0, 'no active restriction');
});

T.applyAgentPolicy(promptCtx, promptAgent, MCP_APPLY_CONFIG);
check('applyAgentPolicy: 解除后的会话保持解除（legacy 语义）', () => {
  eq(promptAgent.__listeners.length, 0, 'lifted agent stays lifted');
});

const effectiveServersCtx = {
  tools: {
    schemas: () => SCHEMAS,
    get: (name) => SCHEMAS.find((schema) => schema.name === name),
  },
  get(name) {
    if (name === 'agentPresets') return { list: async () => [{ id: 'standard', name: 'Standard' }] };
    if (name === 'mcpManager') return { list: () => [{ name: 'ida' }, { name: 'yakit' }] };
    return undefined;
  },
};
const effectiveServers = await T.buildEffective(
  effectiveServersCtx,
  T.normalizeConfig({ roles: { standard: { mode: 'open', groups: { '@mcp/ida': 'off' } } } }),
  'standard',
);
check('buildEffective: 报告每个 MCP 服务器的提示词可见性', () => {
  eq(effectiveServers.servers, [
    { name: 'ida', visible: false },
    { name: 'yakit', visible: true },
  ], 'per-server prompt visibility');
});

check('writes reject malformed rules without broadening a policy', () => {
  const draft = { discovery: true, sources: {}, roles: {} };
  for (const patch of [
    { unlisted: 'typo' }, { roles: { expert: { mode: 'typo' } } },
    { roles: { expert: { groups: [] } } }, { roles: { expert: { tools: { lookup: false } } } },
    { sources: { notes: { match: ['ok', null] } } },
  ]) assert.ok(T.normalizeDraft({ ...draft, ...patch }).errors.length);
  const id = '自定义预设'.repeat(16);
  assert.deepEqual(T.normalizeDraft({ ...draft, roles: { [id]: { mode: 'allow' } } }).errors, []);
});

check('a role lookup failure retains the last policy and aborts resolution', () => {
  const agent = makeAgent('standard');
  T.applyAgentPolicy(makePluginCtx([agent]), agent, APPLY_CONFIG);
  const broken = { get: () => ({ composedPreset() { throw new Error('preset unavailable'); } }) };
  assert.throws(() => T.applyAgentPolicy(broken, agent, APPLY_CONFIG), /preset unavailable/);
  assert.deepEqual(agent.ctx.restrictions, [{ deny: ['hdc_shell'] }]);
});

check('a late profile restores the original snapshot and rejects corrupt nested rules', () => {
  const prefix = 'dsh-tool-exposure-late-';
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    const session = { id: 'delayed', header: { createdAt: 5 } };
    const create = () => Object.assign(makeAgent('standard'), { session });
    const old = create();
    T.applyAgentPolicy(makeProfileCtx([old], dir), old, APPLY_CONFIG);
    const resumed = create();
    const current = T.normalizeConfig({});
    T.applyAgentPolicy(makePluginCtx([resumed]), resumed, current);
    T.applyAgentPolicy(makeProfileCtx([resumed], dir), resumed, current);
    assert.deepEqual(resumed.ctx.restrictions, [{ deny: ['hdc_shell'] }]);
    const invalid = { ...APPLY_CONFIG, roles: { standard: { mode: 'oops', tools: {}, groups: {} } } };
    writeFileSync(sessionPolicyPath(dir, session), JSON.stringify({ version: 1, config: invalid }));
    assert.throws(() => T.applyAgentPolicy(makeProfileCtx([], dir), create(), current), /Invalid saved/);
  } finally {
    removeTestHome(dir, prefix);
  }
});

check('unknown list format and failing PTC admission do not reveal hidden servers', () => {
  const view = makeView({ servers: [['ida', false]] });
  const assembly = { sections: [
    { name: 'mcp-resource-servers', text: 'New format [ida]' },
    { name: 'mcp:ida:tools', text: 'ida' },
    { name: 'other', text: 'keep' },
  ] };
  const step = { get declarations() { throw new Error('step unavailable'); } };
  assert.deepEqual(T.filterMcpPresentation(assembly, view, { toolStep: step }).sections, [assembly.sections[2]]);
});

const degraded = await T.buildInventory({
  tools: { toolCatalog: () => [], presetToolCatalog: () => [{ name: 'run_code' }] },
  get(key) {
    if (key === 'agentPresets') return { list: () => [{ id: 'r' }] };
    if (key === 'mcpManager') return { list() { throw new Error('offline'); } };
  },
}, T.normalizeConfig({}));
check('a partial MCP scan never enables cleanup or exposes the reserved transport', () => {
  assert.equal(degraded.roles[0].catalogComplete, false);
  assert.deepEqual(degraded.roleTools.r, []);
  assert.ok(degraded.diagnostics.length);
});

check('isCuaRuntimeSkill: matches only the built-in dsh-cua runtime skill', () => {
  eq(T.isCuaRuntimeSkill({ name: 'computer-use', provider: 'dsh-cua', source: 'runtime' }), true, 'built-in skill');
  eq(T.isCuaRuntimeSkill({ name: 'computer-use', provider: 'filesystem', source: 'project-dsh' }), false, 'project override');
  eq(T.isCuaRuntimeSkill({ name: 'other', provider: 'dsh-cua', source: 'runtime' }), false, 'different name');
  eq(T.isCuaRuntimeSkill(null), false, 'null');
});

await (async () => {
  const hiddenAgent = {};
  const openAgent = {};
  const hiddenScopes = new Set([hiddenAgent]);
  const cuaSkill = { name: 'computer-use', provider: 'dsh-cua', source: 'runtime', content: 'built-in' };
  const projectSkill = { name: 'computer-use', provider: 'filesystem', source: 'project-dsh', content: 'project' };
  const otherSkill = { name: 'notes', provider: 'notes', source: 'runtime', content: 'notes' };
  const fakeSkills = {
    async snapshot(options) {
      if (options?.scope === 'project') return { skills: [projectSkill, otherSkill], complete: true };
      return { skills: [cuaSkill, otherSkill], complete: true };
    },
    async get(name, options) {
      if (name === 'notes') return otherSkill;
      if (name === 'computer-use') return options?.scope === 'project' ? projectSkill : cuaSkill;
      return undefined;
    },
  };
  let cleanup;
  const fakeCtx = {
    inject(deps, cb) {
      eq(deps, ['skills'], 'inject skills');
      cb({
        skills: fakeSkills,
        effect(fn) {
          cleanup = fn();
          return cleanup;
        },
      });
    },
  };
  T.bindCuaSkillFilter(fakeCtx, (scope) => hiddenScopes.has(scope));
  const hiddenSnap = await fakeSkills.snapshot({ scope: hiddenAgent });
  const openSnap = await fakeSkills.snapshot({ scope: openAgent });
  const projectSnap = await fakeSkills.snapshot({ scope: 'project' });
  const hiddenGet = await fakeSkills.get('computer-use', { scope: hiddenAgent });
  const openGet = await fakeSkills.get('computer-use', { scope: openAgent });
  const projectGet = await fakeSkills.get('computer-use', { scope: 'project' });
  const otherGet = await fakeSkills.get('notes', { scope: hiddenAgent });
  cleanup();
  const afterDisposeSnap = await fakeSkills.snapshot({ scope: hiddenAgent });
  const afterDisposeGet = await fakeSkills.get('computer-use', { scope: hiddenAgent });
  check('bindCuaSkillFilter: suppresses dsh-cua skill on hidden scopes and restores on dispose', () => {
    eq(hiddenSnap.skills.map((s) => s.name), ['notes'], 'hidden snapshot');
    eq(openSnap.skills.map((s) => s.name), ['computer-use', 'notes'], 'open snapshot');
    eq(projectSnap.skills.map((s) => s.name), ['computer-use', 'notes'], 'project snapshot');
    eq(hiddenGet, undefined, 'hidden get');
    eq(openGet.provider, 'dsh-cua', 'open get');
    eq(projectGet.provider, 'filesystem', 'project get');
    eq(otherGet.provider, 'notes', 'other skill get');
    eq(afterDisposeSnap.skills.map((s) => s.name), ['computer-use', 'notes'], 'restored snapshot');
    eq(afterDisposeGet.provider, 'dsh-cua', 'restored get');
  });
})();

const inspectedInv = await T.buildInventory({
  tools: {
    toolCatalog: () => [
      { name: 'read', description: 'Read', provider: { plugin: '@deepseek-ai/dsh-tool-fs', official: true } },
      { name: 'web_search', description: 'Search', provider: { plugin: '@deepseek-ai/dsh-tool-web', official: true } },
    ],
    async inspectPreset(_presets, id, extra) {
      if (id === 'chat') {
        return {
          catalog: [{ name: 'web_search', description: 'Search', provider: { plugin: '@deepseek-ai/dsh-tool-web', official: true } }],
          admittedExtra: new Set(),
          rootRestricted: true,
          completePrompt: true,
        };
      }
      return {
        catalog: [
          { name: 'read', description: 'Read', provider: { plugin: '@deepseek-ai/dsh-tool-fs', official: true } },
          { name: 'web_search', description: 'Search', provider: { plugin: '@deepseek-ai/dsh-tool-web', official: true } },
        ],
        admittedExtra: new Set(extra),
        rootRestricted: false,
        completePrompt: false,
      };
    },
  },
  get(key) {
    if (key === 'computerUse') return { providerName: 'dsh-cua' };
    if (key === 'mcpManager') return { list: () => [{ name: 'zero_tool' }] };
    if (key === 'agentPresets') return { list: async () => [{ id: 'chat' }, { id: 'standard' }] };
  },
}, T.normalizeConfig({}));
const inspectedEff = await T.buildEffective({
  tools: {
    toolCatalog: () => [
      { name: 'read', description: 'Read', provider: { plugin: '@deepseek-ai/dsh-tool-fs', official: true } },
      { name: 'web_search', description: 'Search', provider: { plugin: '@deepseek-ai/dsh-tool-web', official: true } },
    ],
    async inspectPreset(_presets, id) {
      return {
        catalog: [{ name: 'web_search', description: 'Search', provider: { plugin: '@deepseek-ai/dsh-tool-web', official: true } }],
        admittedExtra: new Set(),
        rootRestricted: id === 'chat',
        completePrompt: id === 'chat',
      };
    },
  },
  get(key) {
    if (key === 'computerUse') return { providerName: 'dsh-cua' };
    if (key === 'mcpManager') return { list: () => [{ name: 'zero_tool' }] };
    if (key === 'agentPresets') return { list: async () => [{ id: 'chat' }] };
  },
}, T.normalizeConfig({}), 'chat');
check('buildInventory/buildEffective: rootRestricted omits CUA preview and completePrompt omits zero-tool MCP servers', () => {
  const chatRole = inspectedInv.roles.find((r) => r.id === 'chat');
  const stdRole = inspectedInv.roles.find((r) => r.id === 'standard');
  eq(chatRole.rootRestricted, true, 'chat rootRestricted');
  eq(chatRole.completePrompt, true, 'chat completePrompt');
  eq(stdRole.rootRestricted, undefined, 'standard unrestricted');
  eq(inspectedInv.roleTools.chat.map((t) => t.name), ['web_search'], 'chat omits read and cua_run_code');
  ok(inspectedInv.roleTools.standard.some((t) => t.name === 'cua_run_code'), 'standard keeps cua_run_code');
  eq(inspectedEff.visible, ['web_search'], 'effective visible');
  eq(inspectedEff.servers, [], 'completePrompt clears effective MCP servers');
});

const rootFilteredAgent = makePromptAgent('chatLike');
rootFilteredAgent.ctx.tools.toolCatalog = () => MCP_CATALOG;
rootFilteredAgent.ctx.tools.agentToolCatalog = () => [MCP_CATALOG[0]];
const rootFilteredBaseCtx = makePluginCtx([rootFilteredAgent]);
const rootFilteredCtx = {
  ...rootFilteredBaseCtx,
  get(name) {
    if (name === 'systemPrompt') {
      return {
        layers: {
          global: { sections: new Map([['mcp:ida', []]]) },
          chainLayers: () => [],
        },
      };
    }
    return rootFilteredBaseCtx.get(name);
  },
};
T.applyAgentPolicy(rootFilteredCtx, rootFilteredAgent, T.normalizeConfig({}));
const rootFilteredListener = rootFilteredAgent.__listeners[0]?.listener;
const rootFilteredPrompt = typeof rootFilteredListener === 'function'
  ? await rootFilteredListener(
      { sections: [{ name: 'mcp:ida', text: '### MCP server: ida\n\nIDA.' }, { name: 'keep', text: 'ok' }] },
      { scope: rootFilteredAgent, toolSet: { view: () => new Set(['read']) } },
      async () => ({ sections: [{ name: 'mcp:ida', text: '### MCP server: ida\n\nIDA.' }, { name: 'keep', text: 'ok' }] }),
    )
  : null;
check('applyAgentPolicy: root-filtered global MCP server hides its global prompt instructions', () => {
  const view = T.readAgentState(rootFilteredAgent, T.POLICY_VIEW);
  eq(view.serverTools.get('ida'), [], 'global MCP server recorded with empty admitted tools');
  eq(rootFilteredPrompt?.sections.map((s) => s.name), ['keep'], 'global mcp:ida prompt suppressed');
});

/* ------------------------------- result -------------------------------- */

console.log('---');
if (failures > 0) {
  console.log(failures + ' FAILURE(S)');
  process.exitCode = 1;
} else {
  console.log('ALL HOST CHECKS PASSED');
}
