import { CUA_BUNDLE } from '../providers.js';
import { optionalService } from './services.js';

const provider = { plugin: CUA_BUNDLE, module: CUA_BUNDLE, official: true };

function cuaTool(name) {
  return {
    name, provider, agentLocal: true,
    description: name === 'cua' ? 'Computer use (PTC)' : 'Run a TypeScript program to observe and operate desktop applications.',
  };
}

function usesAgentCua(ctx) {
  return optionalService(ctx, 'computerUse')?.providerName === 'dsh-cua' && !optionalService(ctx, 'cuaTools');
}

// With cuaTools, the preset itself registers its inherited tool. Only older
// providers need a prediction because a preview never emits agent/created.
export function cuaPreview(ctx, global) {
  if (!usesAgentCua(ctx)) return null;
  let preset = 'ptc';
  try {
    for (const { options } of optionalService(ctx, 'configEditor')?.entries?.() ?? []) {
      if (options?.disabled || !/^@deepseek-ai\/dsh-cua-(windows|macos)$/.test(options?.name)) continue;
      preset = options.config?.agentPreset ?? preset;
      break;
    }
  } catch {
    // Use the bundle default when the editor cannot provide the platform row.
  }
  // agentPreset: false registers the raw tool globally, already in the catalog.
  if (preset === false || global.some(tool => tool.name === 'cua' && tool.provider?.official)) return null;
  return (role) => cuaTool(role === preset ? 'cua' : 'cua_run_code');
}

// Older bundles register through createScope(agent.ctx, agent). The Loader
// entry there belongs to the agent loop or is absent, even for official CUA.
function legacyCuaOwner(owner) {
  return !owner || owner.plugin === CUA_BUNDLE || owner.plugin === '@deepseek-ai/dsh-agent-loop';
}

export function agentCuaTool(ctx, tools, scope) {
  if (!usesAgentCua(ctx)) return null;
  const raw = tools.exposureRecords.get(scope)?.get('cua');
  if (raw && legacyCuaOwner(raw.provider)) {
    return { ...cuaTool('cua'), definition: raw.definition };
  }
  for (const { source, provider } of tools.exposureIncludes.get(scope) ?? []) {
    if (!legacyCuaOwner(provider)) continue;
    const definition = source.get('cua_run_code', scope);
    if (definition) return { ...cuaTool('cua_run_code'), definition };
  }
  return null;
}

// Execution hosts may wrap a registration. A different tool with the same
// name must never stand in for the official entry or its instructions.
export function matchesCuaEntry(tool, entry) {
  if (!tool || entry?.name !== tool.name) return false;
  if (!tool.definition || entry === tool.definition) return true;
  const seen = new Set();
  for (let origin = entry.origin; origin && !seen.has(origin); origin = origin.origin) {
    if (origin === tool.definition) return true;
    seen.add(origin);
  }
  return false;
}

export function withCua(catalog, tool) {
  if (!tool) return catalog;
  const result = catalog.filter(item => item.name !== tool.name);
  result.push(tool);
  return result.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}
