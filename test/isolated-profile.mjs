import { once } from 'node:events';
import { cpSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

// A customized Windows dynamic range can include ports such as 6666.
// Fetch rejects them before reaching either the DSH host or mock model.
// https://fetch.spec.whatwg.org/#port-blocking (unprivileged ports)
const blockedPorts = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566,
  6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

export async function listenForHttp(server) {
  for (let attempt = 0; attempt < 32; attempt += 1) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address();
    if (port >= 1024 && !blockedPorts.has(port)) return port;
    await new Promise(resolve => server.close(resolve));
  }
  throw new Error('No loopback port suitable for HTTP tests');
}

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
