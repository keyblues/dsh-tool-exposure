import { CUA_BUNDLE } from '../providers.js';
import { optionalService } from './services.js';

const provider = { plugin: CUA_BUNDLE, module: CUA_BUNDLE, official: true };

function cuaTool(name) {
  return {
    name, provider, agentLocal: true,
    description: name === 'cua' ? 'Computer use (PTC)' : 'Run a TypeScript program to observe and operate desktop applications.',
  };
}

// A temporary preset mount never emits agent/created. Only project the
// official provider while it owns the computerUse slot, even before first use.
export function cuaPreview(ctx, global) {
  if (optionalService(ctx, 'computerUse')?.providerName !== 'dsh-cua') return null;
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

// Live agents use the actual contribution, never a prediction based on role.
// CUA registers on agent.ctx, which need not carry the provider's Loader entry.
export function agentCuaTool(ctx, tools, scope) {
  if (optionalService(ctx, 'computerUse')?.providerName !== 'dsh-cua') return null;
  if (tools.exposureRecords.get(scope)?.has('cua')) return cuaTool('cua');
  for (const { source } of tools.exposureIncludes.get(scope) ?? []) {
    if (source.get('cua_run_code', scope)) return cuaTool('cua_run_code');
  }
  return null;
}

export function withCua(catalog, tool) {
  if (!tool) return catalog;
  const result = catalog.filter(item => item.name !== tool.name);
  result.push(tool);
  return result.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}
