// Compare supported historical inputs with a separately archived release.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { removeTestHome } from './isolated-profile.mjs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as current from './host-api.mjs';

assert.ok(process.argv[2], 'Pass a directory containing the 1.2.1 release');
const { __test: previous } = await import(pathToFileURL(resolve(process.argv[2], 'index.js')));
const plugin = { plugin: 'example', official: false };
const official = { plugin: '@deepseek-ai/fixture', official: true };
const catalog = [
  { name: 'lookup', provider: official },
  { name: 'notes_read', provider: plugin },
  { name: 'notes_edit', provider: plugin },
  { name: 'mcp__docs__find', provider: { ...official, mcpServer: 'docs' } },
  { name: 'unknown', provider: null },
];
function evaluate(api, raw, role) {
  const config = api.normalizeConfig(raw);
  const index = api.buildToolIndex(config, catalog.map(t => t.name), catalog, ['docs', 'empty']);
  const owners = new Map(index.owner);
  // Compare the old aggregate identity only for the fixture's official plugin.
  if (owners.get('lookup') === '@official/core') owners.set('lookup', '@official');
  return { config, owners, policy: api.resolveRolePolicy(config, role, index) };
}

let count = 0;
const choices = ['on', 'off', undefined];
for (const discovery of [true, false, undefined]) {
  for (const unlisted of ['open', 'closed']) {
    for (const mode of ['open', 'allow']) {
      for (const group of choices) {
        for (const single of choices) {
          for (const server of choices) {
            const raw = {
              discovery, unlisted,
              sources: { notes: { match: 'notes_*, lookup' }, other: { match: ['*'] } },
              roles: { known: {
                mode, groups: { notes: group, '@official': group, '@mcp/docs': server, '@mcp/empty': server },
                tools: { notes_read: single, mcp__docs__find: single },
              } },
            };
            for (const role of ['known', 'missing', null]) {
              assert.deepEqual(evaluate(current, raw, role), evaluate(previous, raw, role));
              count++;
            }
          }
        }
      }
    }
  }
}
console.log('PASS policy comparison:', count, 'configurations and role bindings');

const prefix = 'dsh-tool-exposure-cross-version-';
const profileDir = mkdtempSync(join(tmpdir(), prefix));
try {
  const session = { id: 'resume', header: { createdAt: 123 } };
  function restore(api, config) {
    const filters = new Set();
    const agent = {
      session, ctx: { tools: {
        agentToolCatalog: () => catalog,
        restrict(filter) { filters.add(filter); return () => filters.delete(filter); },
      } },
    };
    const services = {
      pluginPackages: { resolution: { profileDir } },
      agents: { list: () => [agent] },
      agentPresets: { composedPreset: () => 'reviewer' },
    };
    const ctx = { get: key => services[key], effect: f => f() };
    api.applyAgentPolicy(ctx, agent, api.normalizeConfig(config));
    return { ctx, filters };
  }
  const rules = { roles: { reviewer: { mode: 'allow', tools: { notes_read: 'on' } } } };
  const before = restore(previous, rules);
  const after = restore(current, {});
  assert.deepEqual([...after.filters], [{ allow: ['notes_read'] }]);
  assert.deepEqual(after.filters, before.filters);
  current.liftAllRestrictions(after.ctx);
  assert.equal(restore(previous, rules).filters.size, 0);
  console.log('PASS session compatibility: old snapshot restored and new release marker honored on rollback');
} finally {
  removeTestHome(profileDir, prefix);
}
