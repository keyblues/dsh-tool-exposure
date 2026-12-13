import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { strict as assert } from 'node:assert';

// Supply the directory of an archived 1.2.1 checkout to compare the same workload.
const host = process.argv[2]
  ? (await import(pathToFileURL(resolve(process.argv[2], 'index.js')))).__test
  : await import('./host-api.mjs');
const roles = Array.from({ length: 24 }, (_, i) => ({ id: 'role-' + i }));
const tools = Array.from({ length: 500 }, (_, i) => ({
  name: 'tool_' + i, description: 'Example tool description '.repeat(5),
  provider: { plugin: 'demo-' + i % 10, module: 'demo-' + i % 10, official: false },
}));
const sources = Object.fromEntries(Array.from({ length: 16 }, (_, i) => ['group-' + i, { match: ['tool_' + i + '*'] }]));
const config = host.normalizeConfig({ discovery: true, sources, unlisted: 'closed' });
const presets = { list: () => roles, composedPreset: () => roles[0].id };
let reads = 0;
const registry = {
  toolCatalog: () => tools,
  presetToolCatalog: async () => tools.map(tool => ({ ...tool })),
  agentToolCatalog: () => { reads++; return tools.slice(); },
  restrict: () => () => {},
  agentToolScopeChain: () => [agent],
  exposureIncludes: new Map([[undefined, new Set([{ source: { getAll: () => tools.slice(0, 10) } }])]]),
  catalogRevision: 1,
};
const ctx = { tools: registry, get: key => key === 'agentPresets' ? presets : undefined, effect: f => f() };
const agent = { ctx };
async function measure(label, fn, iterations) {
  for (let i = 0; i < 5; i++) await fn();
  reads = 0;
  global.gc?.();
  const results = [];
  for (let i = 0; i < iterations; i++) {
    const start = performance.now();
    await fn();
    results.push(performance.now() - start);
  }
  results.sort((a, b) => a - b);

  console.log(JSON.stringify({
    label, iterations, medianMs: results[Math.floor(iterations / 2)], p95Ms: results[Math.floor(iterations * 0.95)],
    fullCatalogReads: reads, processPeakKiB: process.resourceUsage().maxRSS,
  }));
}
const inventory = () => host.buildInventory(ctx, config, { compact: true });
const inv = await inventory();
assert.equal(inv.roles[0].hidden, tools.length);
console.log('JSON bytes', Buffer.byteLength(JSON.stringify(inv)));
await measure('inventory', inventory, 40);
await measure('policy', () => host.applyAgentPolicy(ctx, agent, config), 1000);
