import { cpSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

// Desktop integration only. Load the real provider without invoking any
// desktop operations. CLI-only installations may omit the platform bundle.
export function platformCuaPackage(installed) {
  const pkg = process.platform === 'win32'
    ? '@deepseek-ai/dsh-cua-windows'
    : process.platform === 'darwin'
      ? '@deepseek-ai/dsh-cua-macos'
      : null;
  if (!pkg) return null;
  try {
    installed.resolve(pkg);
    return pkg;
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    return null;
  }
}

export function webAppShipsCua(installed) {
  try {
    installed.resolve('@deepseek-ai/dsh-web-app/cua.patch.yml');
    return true;
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND' && error.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw error;
    return false;
  }
}

export function desktopCuaEntries(installed) {
  const pkg = platformCuaPackage(installed);
  if (!pkg) return [];
  try {
    installed.resolve('@deepseek-ai/dsh-computer-use');
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    return [];
  }
  return [
    { id: 'live-cua-provider', name: '@deepseek-ai/dsh-computer-use' },
    { id: 'live-cua', name: pkg, config: { agentPreset: 'ptc' } },
  ];
}

/** Install a working-tree snapshot without linking the source into the temporary profile. */
export function copyPluginToProfile(project, profile) {
  const manifest = JSON.parse(readFileSync(join(project, 'package.json'), 'utf8'));
  const destination = join(profile, 'node_modules', manifest.name);
  mkdirSync(destination);
  for (const file of ['package.json', ...manifest.files]) {
    cpSync(join(project, file), join(destination, file), { recursive: true, dereference: true });
  }
  return manifest.version;
}

function unlinkProfileLinks(directory) {
  for (const name of readdirSync(directory)) {
    const file = join(directory, name);
    const entry = lstatSync(file);
    if (entry.isSymbolicLink()) unlinkSync(file);
    else if (entry.isDirectory()) unlinkProfileLinks(file);
  }
}

export function removeTestHome(taskHome, prefix) {
  const target = realpathSync(taskHome);
  if (dirname(target) !== realpathSync(tmpdir()) || !basename(target).startsWith(prefix)) {
    throw new Error('Refusing to remove an unowned test directory: ' + target);
  }
  // Detach junctions before recursive removal under Electron on Windows.
  if (process.platform === 'win32') unlinkProfileLinks(target);
  rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

export function mcpFixtureSource(label, instructions) {
  return `const readline = require('node:readline');
const inputSchema = { type: 'object', properties: {} };
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const results = {
    initialize: {
      protocolVersion: params?.protocolVersion,
      capabilities: { tools: {} },
      instructions: ${JSON.stringify(instructions)},
      serverInfo: { name: ${JSON.stringify(label)}, version: '1.0.0' },
    },
    ping: {},
    'tools/list': { tools: [{ name: 'lookup', inputSchema }, { name: 'status', inputSchema }] },
    'tools/call': { content: [{ type: 'text', text: ${JSON.stringify(label)} + '/' + params?.name }] },
  };
  const reply = Object.hasOwn(results, method)
    ? { result: results[method] }
    : { error: { code: -32601, message: 'Method not found' } };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...reply }) + '\\n');
});
`;
}
