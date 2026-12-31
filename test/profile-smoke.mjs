/** Boot the installed DSH in an owned temporary profile, without model tasks or user data. */
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createServer } from 'node:net';
import { randomBytes } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { mcpFixtureSource, copyPluginToProfile, desktopCuaEntries, listenForHttp, platformCuaPackage, removeTestHome, webAppShipsCua } from './isolated-profile.mjs';

const run = promisify(execFile);
const packageName = 'dsh-tool-exposure';
const routePath = `/plugins/${packageName}`;
const guardHeaders = { 'x-dsh-tool-exposure-plugin': '1' };
const profilePrefix = 'dsh-tool-exposure-profile-';

function responseCookies(response) {
  return response.headers.getSetCookie().map((cookie) => cookie.split(';', 1)[0]).join('; ');
}

function verifyDefaultRole(inventory, expected) {
  assert.deepEqual(inventory.roles.filter(role => role.isDefault).map(role => role.id), [expected]);
}

async function verifyRouteAuthentication({ origin, launchUrl, headers }) {
  const writes = ['/save', '/reset-config', '/reset', '/debug/apply'];
  for (const [method, path] of [['GET', '/inventory'], ...writes.map(path => ['POST', path])]) {
    const response = await fetch(`${origin}${routePath}${path}`, { method, headers: guardHeaders });
    assert.equal(response.status, 401, `${method} ${path} requires DSH authentication`);
  }
  const crossOrigin = await fetch(`${origin}${routePath}/reset`, {
    method: 'POST', headers: { ...headers, origin: 'https://other.example' },
  });
  assert.equal(crossOrigin.status, 403, 'DSH rejects cross-origin changes even with a browser cookie');

  const connectUrl = new URL('/connect', launchUrl);
  connectUrl.search = new URL(launchUrl).search;
  const connection = await fetch(connectUrl, { redirect: 'manual' });
  const cookie = responseCookies(connection);
  assert.ok(cookie, 'DSH issued an API peer cookie');
  const api = await fetch(`${origin}${routePath}/ping`, { headers: { ...guardHeaders, cookie } });
  assert.equal(api.status, 200, 'authenticated API peers can read diagnostics');
  assert.equal((await api.json()).editable, false);
  for (const path of writes) {
    for (const credential of [cookie, cookie + '; dsh-desktop-session=' + 'A'.repeat(43)]) {
      const response = await fetch(`${origin}${routePath}${path}`, { method: 'POST', headers: { ...guardHeaders, cookie: credential } });
      assert.equal(response.status, 403, `API clients cannot call ${path}: ${await response.text()}`);
    }
  }
  console.log('PASS profile: DSH authentication protects tool policy reads and browser-only changes');
}

async function verifyInstalledArchive(profile, archive) {
  const { stdout: files } = await run('tar', ['-tf', archive]);
  for (const path of files.split(/\r?\n/).filter(path => /^package\/.+\.(js|json|yml)$/.test(path))) {
    const file = path.slice('package/'.length);
    const { stdout } = await run('tar', ['-xOf', archive, `package/${file}`], { encoding: 'buffer' });
    assert.deepEqual(readFileSync(join(profile, 'node_modules', packageName, file)), stdout, `installed ${file} matches the candidate archive`);
  }
}

/** Validate real bundle composition, peer resolution, and Loader-sourced tool catalogs. */
export async function runProfileSmoke(installed, options = {}) {
  let cliManifest;
  try { cliManifest = installed.resolve('@deepseek-ai/dsh/package.json'); }
  catch (error) {
    if (process.env.DSH_TEST_INSTALL_DIR || error.code !== 'MODULE_NOT_FOUND' || options.packageSpec) throw error;
    console.log('SKIP profile smoke: the DSH CLI is not installed with the runtime dependencies.');
    return;
  }
  const cli = JSON.parse(readFileSync(cliManifest, 'utf8'));
  assert.equal(cli.name, '@deepseek-ai/dsh');
  const supportsOnDemand = !cli.version.startsWith('0.2.');
  let cliBin = join(dirname(cliManifest), cli.bin.dsh);
  const taskHome = mkdtempSync(join(tmpdir(), profilePrefix));
  const project = dirname(dirname(fileURLToPath(import.meta.url)));
  const profile = join(taskHome, 'profiles', 'web');
  const fixture = join(taskHome, 'fixture-provider');
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_HOME: taskHome };
  let desktopAuth;
  if (!options.packageSpec && !options.onReady) {
    try {
      desktopAuth = pathToFileURL(installed.resolve('@deepseek-ai/dsh-host-authentication-desktop')).href;
      env.FIXTURE_DESKTOP_SECRET = randomBytes(32).toString('base64url');
    } catch (error) {
      if (error.code !== 'MODULE_NOT_FOUND') throw error;
    }
  }
  let child;
  let closed;
  let logs = '';
  let candidateActive = !options.upgradeArchive;

  async function install(specifier) {
    await run(process.execPath, [cliBin, 'plugin', '--profile', 'web', 'add', specifier, '--ignore-scripts'], {
      cwd: project, env: { ...env, CI: 'true' }, windowsHide: true, timeout: 120000,
    });
    const manifest = JSON.parse(readFileSync(join(profile, 'package.json'), 'utf8'));
    assert.ok(manifest.dsh.profile.bundles.includes(packageName), 'DSH activated the installed bundle');
  }

  async function startHost({ hotUpgrade } = {}) {
    const probe = createServer();
    const port = await listenForHttp(probe);
    await new Promise((close) => probe.close(close));
    const origin = `http://127.0.0.1:${port}`;
    logs = '';
    child = spawn(process.execPath, [cliBin, 'web', '--no-open', '--port', String(port)], {
      cwd: project, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...env, FIXTURE_UPGRADE_ARCHIVE: hotUpgrade || '' },
    });
    const collect = (chunk) => { logs = (logs + chunk.toString()).slice(-65536); };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    closed = new Promise((resolveClose) => {
      child.once('error', (error) => { logs += String(error); resolveClose(); });
      child.once('close', resolveClose);
    });
    const deadline = Date.now() + (hotUpgrade ? 180000 : 60000);
    let launchUrl;
    let headers;
    while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
      if (hotUpgrade && logs.includes('HOT UPGRADE FAILED')) break;
      try {
        launchUrl ??= logs.match(/dsh web: (https?:\/\/\S+)/)?.[1];
        if (launchUrl && new URL(launchUrl).origin === origin) {
          if (!headers) {
            const exchange = await fetch(launchUrl, { redirect: 'manual', signal: AbortSignal.timeout(2400) });
            const cookie = responseCookies(exchange);
            if (cookie) headers = { ...guardHeaders, cookie };
          }
          if (headers && (!hotUpgrade || logs.includes('HOT UPGRADE APPLIED'))) {
            const response = await fetch(`${origin}${routePath}/inventory`, { headers, signal: AbortSignal.timeout(2400) });
            if (response.ok) {
              const inventory = await response.json();
              if (['mcp__fixture__docs__lookup', 'mcp__fixture-archive__lookup'].every((name) =>
                inventory.globalTools?.some((tool) => tool.name === name))) return { origin, launchUrl, headers, inventory };
            }
          }
        }
      } catch { /* The owned server is still starting. */ }
      await delay(200);
    }
    assert.fail('isolated DSH startup did not expose authenticated inventory:\n' + logs.slice(-10000).replace(/([?&]token=)[^\s&]+/g, '$1[redacted]'));
  }

  async function stopHost() {
    if (!child) return;
    if (child.exitCode === null && child.signalCode === null) child.kill();
    const stopped = await Promise.race([closed.then(() => true), delay(5000, false)]);
    assert.ok(stopped, 'isolated DSH did not stop');
    child = undefined;
    if (candidateActive) assert.ok(!logs.includes('duplicate prefix route "/plugins/dsh-tool-exposure"'), 'duplicate plugin route during reload');
  }

  try {
    mkdirSync(join(profile, 'node_modules'), { recursive: true });
    mkdirSync(fixture);
    mkdirSync(join(fixture, 'locale'));
    writeFileSync(join(fixture, 'package.json'), JSON.stringify({
      name: 'dsh-fixture-provider', version: '1.0.0', type: 'module',
      exports: { '.': './index.js', './upgrade': './upgrade.js', './icon': './icon.svg', './locale/*.json': './locale/*.json' },
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    }));
    writeFileSync(join(fixture, 'locale', 'en.json'), JSON.stringify({ meta: { title: 'Fixture tools' } }));
    writeFileSync(join(fixture, 'locale', 'zh.json'), JSON.stringify({ meta: { title: '示例工具插件' } }));
    writeFileSync(join(fixture, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" fill="#3656ce"/></svg>');
    // This fixture must not inject tools: that service is replaced twice during the update.
    writeFileSync(join(fixture, 'upgrade.js'), `
export const inject = ['appReady', 'pluginManager', 'agents', 'agentPresets'];
export function apply(ctx) {
  const archive = process.env.FIXTURE_UPGRADE_ARCHIVE;
  if (!archive || process.env.DSH_HOME !== ${JSON.stringify(taskHome)}) return;
  ctx.appReady.onReady(() => setImmediate(async () => {
    try {
      const { pluginManager } = ctx;
      const removed = await pluginManager.removeBundle('dsh-tool-exposure');
      if (removed.application !== 'applied') throw new Error(JSON.stringify(removed));
      const { agent } = await ctx.agents.create({ sessionId: 'during-upgrade', agentOptions: {} });
      await ctx.agentPresets.select(agent, 'standard');
      const result = await pluginManager.installBundle(archive, { enabled: true });
      if (result.application !== 'applied') throw new Error(JSON.stringify(result));
      if (!ctx.get('tools')?.toolCatalog) throw new Error('tracking service missing');
      console.log('HOT UPGRADE APPLIED');
    } catch (error) {
      console.error('HOT UPGRADE FAILED', error);
    }
  }));
}
`);
    const mcpFixture = join(fixture, 'mcp-server.cjs');
    writeFileSync(mcpFixture, mcpFixtureSource('fixture', 'Fixture instructions.'));
    const transport = {
      transport: 'stdio',
      command: process.execPath,
      args: [mcpFixture],
      cwd: fixture,
      env: { ELECTRON_RUN_AS_NODE: '1' },
      startupTimeoutMs: 20000,
      reconnect: { enabled: false },
    };
    const directMcp = (id, serverName) => ({
      id,
      name: '@deepseek-ai/dsh-mcp-client',
      config: { ...transport, serverName, failOnStartupError: true },
    });
    const reviewPlugins = options.packageSpec ? [] : [
      directMcp('review-archive', 'fixture-archive'),
      directMcp('review-notes', 'review-notes'),
      directMcp('review-library', 'review__library'),
      ...(supportsOnDemand ? [{
        ...directMcp('review-lazy', 'review-lazy'),
        config: { ...transport, serverName: 'review-lazy', failOnStartupError: true, toolLoading: 'on-demand' },
      }] : []),
    ];
    writeFileSync(join(fixture, 'cordis.patch.yml'), `- insert:
    - id: fixture-provider
      name: dsh-fixture-provider
    - id: fixture-upgrade
      name: dsh-fixture-provider/upgrade
    - id: fixture-reviewer
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: review-assistant
        name: 评审助手
        description: 阅读资料、检查细节，并整理关键结论。
        order: 5
        plugins: ${JSON.stringify(reviewPlugins)}
`);
    writeFileSync(join(fixture, 'index.js'), `${desktopAuth ? `import * as desktop from ${JSON.stringify(desktopAuth)};` : ''}
export const inject = ['tools'];
export function apply(ctx) {
  ${desktopAuth ? `ctx['use' in ctx ? 'use' : 'plugin'](desktop, { readSecret: () => process.env.FIXTURE_DESKTOP_SECRET });` : ''}
  ctx.tools.register({
    name: 'profile_probe_custom', description: 'Isolated registration fixture',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute() { return 'ok'; },
  });
}
`);
    const { initProfile, readPluginMeta, evaluatePluginCompatibility } =
      await import(pathToFileURL(installed.resolve('@deepseek-ai/dsh-app-boot')).href);
    const bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-fixture-provider'];
    const sessionSearch = '@deepseek-ai/dsh-experimental-session-search';
    const testSearch = !options.packageSpec && cli.version.startsWith('0.4.');
    if (testSearch) bundles.push(sessionSearch);
    const cuaPkg = options.packageSpec ? null : platformCuaPackage(installed);
    const builtInCua = webAppShipsCua(installed);
    const cuaEntries = cuaPkg && !builtInCua ? desktopCuaEntries(installed) : [];
    const terminalBundle = '@deepseek-ai/dsh-experimental-terminal-bundle';
    let terminalLoaded = false;
    if (cuaPkg) {
      try {
        installed.resolve(terminalBundle);
        bundles.push(terminalBundle);
        terminalLoaded = true;
      } catch (error) {
        if (error.code !== 'MODULE_NOT_FOUND') throw error;
      }
    }
    const dependencies = { 'dsh-fixture-provider': options.packageSpec ? `link:${fixture}` : '1.0.0' };
    // Optional on-demand bundle. Load its registration only, without starting a subagent.
    const codexModules = !options.packageSpec && process.env.DSH_TEST_CODEX_MODULES;
    const codexBundle = '@deepseek-ai/dsh-subagent-codex';
    if (codexModules) {
      for (const name of [codexBundle, '@deepseek-ai/dsh-sdk-protocol', '@deepseek-ai/dsh-brand', '@deepseek-ai/schemastery', '@deepseek-ai/dsh-tool-subagent', '@openai/codex']) {
        cpSync(join(codexModules, name), join(profile, 'node_modules', name), { recursive: true, dereference: true });
      }
      bundles.push(codexBundle);
      dependencies[codexBundle] = JSON.parse(readFileSync(join(codexModules, codexBundle, 'package.json'), 'utf8')).version;
    }
    if (!options.packageSpec) {
      bundles.push(packageName);
      dependencies[packageName] = copyPluginToProfile(project, profile);
    }
    initProfile(profile, bundles);
    const manifestPath = join(profile, 'package.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, dependencies }));
    const directServers = [directMcp('fixture-mcp-direct', 'fixture__docs')];
    directServers.push(...cuaEntries);
    const patches = [{ insert: directServers }];
    if (cuaPkg && builtInCua) patches.push({ id: 'ui-cua', config: { enabled: true } });
    try {
      installed.resolve('@deepseek-ai/dsh-mcp-manager');
      try {
        installed.resolve('@deepseek-ai/dsh-mcp-manager/server');
        directServers.push({
          id: 'mcp-server-fixture-archive', name: '@deepseek-ai/dsh-mcp-manager/server',
          config: { ...transport, serverName: 'fixture-archive' },
        });
      } catch (error) {
        if (!['MODULE_NOT_FOUND', 'ERR_PACKAGE_PATH_NOT_EXPORTED'].includes(error.code)) throw error;
        patches.push({ id: 'mcp-manager', config: { servers: { 'fixture-archive': transport } } });
      }
    } catch (error) {
      if (error.code !== 'MODULE_NOT_FOUND') throw error;
      directServers.push(directMcp('fixture-mcp-archive', 'fixture-archive'));
    }
    writeFileSync(join(profile, 'cordis.patch.yml'), JSON.stringify(patches));
    if (options.packageSpec) {
      await install(options.packageSpec);
      if (!options.upgradeArchive) await verifyInstalledArchive(profile, options.packageSpec);
    } else {
      cpSync(fixture, join(profile, 'node_modules', 'dsh-fixture-provider'), { recursive: true });
    }

    const metadataBase = pathToFileURL(join(profile, 'package.json')).href;
    if (candidateActive && cli.version.startsWith('0.4.')) {
      const manifest = JSON.parse(readFileSync(join(profile, 'node_modules', packageName, 'package.json'), 'utf8'));
      assert.equal(evaluatePluginCompatibility(manifest), undefined, 'the candidate needs no 0.4 compatibility exemption');
      // DSH opts into prereleases. npm checks peers with the default semver
      // rules, which require a matching major.minor.patch prerelease anchor.
      const { satisfies } = createRequire(installed.resolve('@deepseek-ai/dsh-app-boot'))('semver');
      for (const version of ['0.4.0-alpha.1', '0.4.0-rc.1', '0.4.0-rc.2', '0.4.0', '0.4.1-alpha.1', '0.4.1']) {
        assert.equal(evaluatePluginCompatibility(manifest, {}, version), undefined, 'support DSH ' + version);
        for (const peer of ['@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-scope']) {
          assert.ok(satisfies(version, manifest.peerDependencies[peer]), peer + ' accepts ' + version);
        }
      }
      for (const version of ['0.4.0-alpha.0', '0.4.1-alpha.0', '0.5.0-alpha.1']) {
        assert.ok(evaluatePluginCompatibility(manifest, {}, version), 'exclude untested host range ' + version);
      }
    }
    for (const [specifier, title] of [['dsh-tool-exposure', '工具暴露'], ['dsh-tool-exposure/registry', '工具来源记录']]) {
      const metadata = readPluginMeta(specifier, metadataBase);
      assert.equal(metadata?.error, undefined, 'real DSH plugin metadata: ' + specifier);
      assert.equal(metadata?.title?.zh, title);
    }
    console.log('PASS metadata: real DSH reads root and registry locales without package warnings');

    const running = await startHost();
    const { origin, launchUrl, headers, inventory } = running;
    if (!options.upgradeArchive) await verifyRouteAuthentication(running);
    assert.equal(inventory.discovery, true);
    assert.equal(inventory.roles.find((role) => role.id === 'standard').name, undefined);
    assert.equal(inventory.roles.find((role) => role.id === 'review-assistant').name, '评审助手');
    assert.deepEqual(inventory.sources, []);
    if (candidateActive && cli.version.startsWith('0.4.0-')) {
      assert.ok(!inventory.agentMode);
      verifyDefaultRole(inventory, 'standard');
    }
    if (candidateActive && cli.version.startsWith('0.4.1')) {
      assert.equal(inventory.agentMode, true);
      verifyDefaultRole(inventory, 'ptc');
      assert.deepEqual(inventory.roles.filter(role => role.hiddenFromPicker).map(role => role.id), ['standard', 'minimal']);
      assert.deepEqual(inventory.roles.filter(role => role.legacy).map(role => role.id), ['standard']);
      assert.ok(!inventory.roles.some(role => role.id === 'cordis'));
      console.log('PASS profile: Agent Mode is the default and hidden presets keep their identities');
    }
    if (candidateActive) {
      const response = await fetch(origin + routePath + '/inventory', {
        headers: { ...headers, 'x-dsh-tool-exposure-catalog': 'refs-v1' },
      });
      const compact = await response.json();
      assert.equal(compact.catalogFormat, 'refs-v1');
      for (const role of inventory.roles) {
        const rows = compact.roleTools[role.id] ?? compact.globalTools;
        assert.deepEqual(rows.map(item => typeof item === 'number' ? compact.globalTools[item] : item), inventory.roleTools[role.id]);
      }
      console.log('PASS profile: compact inventory reconstructs every role. JSON bytes', Buffer.byteLength(JSON.stringify(inventory)), '->', Buffer.byteLength(JSON.stringify(compact)));
    }
    const standard = inventory.roleTools.standard;
    if (testSearch) {
      const search = standard.filter(tool => tool.source === '@plugin/' + sessionSearch);
      assert.deepEqual(search.map(tool => tool.name).sort(), [
        'session_event_read', 'session_event_search', 'session_event_trace', 'session_search', 'session_trace',
      ]);
      assert.ok(search.every(tool => tool.provider.module === '@deepseek-ai/dsh-tool-session-query'));
      console.log('PASS profile: all five session history tools share the official session search group');
    }
    if (!options.packageSpec) {
      const reviewer = inventory.roleTools['review-assistant'];
      const library = reviewer.filter(tool => tool.source === '@mcp/review__library');
      assert.deepEqual(library.map(tool => tool.name), ['mcp__review__library__lookup', 'mcp__review__library__status']);
      assert.ok(!standard.some(tool => tool.provider?.mcpServer === 'review__library'));
      assert.ok(inventory.roles.find(role => role.id === 'review-assistant').scopedServers.includes('review__library'));
      assert.ok(!inventory.roles.find(role => role.id === 'standard').scopedServers?.includes('review__library'));
      console.log('PASS profile: underscores in a preset server name preserve role isolation');
      for (const server of ['fixture-archive', 'review-notes']) {
        const matches = reviewer.filter(tool => tool.name.startsWith(`mcp__${server}__`));
        assert.deepEqual(matches.map(tool => tool.source), [`@mcp/${server}`, `@mcp/${server}`]);
      }
      if (supportsOnDemand) {
        const lazy = reviewer.filter(tool => tool.source === '@mcp/review-lazy');
        assert.deepEqual(lazy.map(tool => tool.name), ['mcp__review-lazy__load_tools']);
        assert.deepEqual(lazy[0].deferredTools, ['mcp__review-lazy__lookup', 'mcp__review-lazy__status']);
        assert.ok(!standard.some(tool => tool.source === '@mcp/review-lazy'));
        console.log('PASS profile: custom role lists deferred MCP tools separately from the registered loader');
      }
      const preview = await (await fetch(origin + routePath + '/effective?role=review-assistant', { headers })).json();
      assert.ok(preview.servers.some(s => s.name === 'review-notes' && s.visible));
      assert.ok(!standard.some(tool => tool.provider?.mcpServer === 'review-notes'));
      console.log('PASS profile: scoped MCP clients and same-name connector shadows use server groups');
    }
    if (codexModules) {
      assert.equal(standard.find(tool => tool.name === 'subagent_codex')?.source, '@plugin/' + codexBundle);
      assert.ok(!standard.some(tool => tool.name !== 'subagent_codex' && tool.source === '@plugin/' + codexBundle));
      console.log('PASS profile: Codex is separate from other subagent providers');
    }
    const installedVersion = JSON.parse(readFileSync(join(profile, 'node_modules', packageName, 'package.json'), 'utf8')).version;
    const expectCua = Boolean(cuaPkg) || standard.some(tool => tool.name === 'cua_run_code');
    if (expectCua) {
      const program = standard.find(tool => tool.name === 'cua_run_code');
      const raw = inventory.roleTools.ptc.find(tool => tool.name === 'cua');
      assert.equal(program?.source, '@plugin/@deepseek-ai/dsh-cua-bundle');
      assert.equal(raw?.source, program.source);
      assert.equal(raw.provider.packageMeta, program.provider.packageMeta);
      if (candidateActive || !/^1\.(?:[0-3]\.|4\.0(?:$|-))/.test(installedVersion)) {
        const cuaMeta = inventory.providerMetadata[program.provider.packageMeta];
        assert.equal(cuaMeta?.title?.zh, '自动电脑操作');
        assert.match(cuaMeta?.icon ?? '', /^data:image\/svg\+xml;base64,/);
      }
      assert.ok(!inventory.roleTools.ptc.some(tool => tool.name === 'cua_run_code'));
      if (cli.version.startsWith('0.4.1')) {
        assert.equal(program.provider.module, '@deepseek-ai/dsh-tool-cua');
        assert.equal(raw.provider.module, program.provider.module);
        assert.ok(!standard.some(tool => tool.name === 'cua'));
        for (const role of ['chat', 'minimal', 'review-assistant']) {
          const isCua = name => name === 'cua' || name === 'cua_run_code';
          assert.ok(!inventory.roleTools[role].some(tool => isCua(tool.name)), role);
          const result = await (await fetch(origin + routePath + '/effective?role=' + role, { headers })).json();
          assert.ok(![...result.visible, ...result.hidden].some(isCua), role);
        }
      }
      console.log('PASS profile: desktop CUA appears in the correct role catalogs before the first session');
    }
    if (terminalLoaded) {
      const terminals = standard.filter(tool => tool.source === '@plugin/' + terminalBundle);
      assert.ok(terminals.some(tool => tool.name === 'terminal_open'));
      assert.ok(terminals.some(tool => tool.name === 'user_terminal_list'));
      assert.ok(terminals.every(tool => tool.provider.plugin === terminalBundle));
      assert.ok(terminals.every(tool => tool.provider.extension), 'Plugin Manager matched the terminal bundle by Loader row');
      console.log('PASS profile: both terminal modules share one bundle switch for', terminals.length, 'tools');
    }
    assert.ok(standard?.length > 1, 'real standard preset tools are present');
    // v1.4.0 already splits official extensions from the core tools.
    const coreGroup = /^1\.[0-3]\./.test(installedVersion) ? '@official' : '@official/core';
    assert.ok(standard.some((tool) => tool.provider?.official && tool.source === coreGroup));
    const custom = standard.find((tool) => tool.name === 'profile_probe_custom');
    assert.equal(custom?.provider?.plugin, 'dsh-fixture-provider');
    assert.equal(custom.source, '@plugin/dsh-fixture-provider');
    const providerMeta = inventory.providerMetadata[custom.provider.packageMeta];
    assert.equal(providerMeta?.title?.zh, '示例工具插件');
    assert.match(providerMeta?.icon ?? '', /^data:image\/svg\+xml;base64,/);
    assert.equal(inventory.roleTools.ptc.find((tool) => tool.name === custom.name)?.provider?.packageMeta, custom.provider.packageMeta);
    assert.equal('baseUrl' in custom.provider, false);
    console.log('PASS profile: real plugin titles and icons are shared across role inventories');
    for (const server of ['fixture__docs', 'fixture-archive']) {
      const tools = standard.filter((tool) => tool.provider?.mcpServer === server);
      assert.deepEqual(tools.map((tool) => tool.name), [`mcp__${server}__lookup`, `mcp__${server}__status`]);
      assert.ok(tools.every((tool) => tool.source === `@mcp/${server}`));
      assert.ok(tools.every((tool) => tool.provider.plugin === '@deepseek-ai/dsh-mcp-client'));
    }
    const expectedMcpServers = [
      { name: 'fixture-archive', toolCount: 2 },
      { name: 'fixture__docs', toolCount: 2 },
    ];
    if (!options.upgradeArchive) assert.deepEqual(inventory.mcpServers, expectedMcpServers);
    console.log('PASS profile: global MCPs form independent server groups');
    assert.ok(standard.every((tool) => tool.name !== 'run_code'));
    assert.ok(standard.every((tool) => tool.provider !== null), 'real Loader registrations retain module identity');
    assert.deepEqual(inventory.diagnostics, []);
    const effectiveResponse = await fetch(`${origin}${routePath}/effective?role=standard`, { headers });
    const effective = await effectiveResponse.json();
    assert.equal(effectiveResponse.status, 200, JSON.stringify(effective));
    assert.deepEqual(effective.hidden, []);
    assert.equal(effective.visible.length, standard.length);
    const chatRole = inventory.roles.find(role => role.id === 'chat');
    if (candidateActive && cli.version.startsWith('0.4.')) assert.equal(chatRole?.rootRestricted, true);
    if (candidateActive && chatRole?.rootRestricted) {
      assert.deepEqual(inventory.roleTools.chat.map(tool => tool.name), ['web_fetch', 'web_search']);
      assert.equal(chatRole.completePrompt, true);
      const chatEffective = await (await fetch(`${origin}${routePath}/effective?role=chat`, { headers })).json();
      assert.deepEqual(chatEffective.visible, ['web_fetch', 'web_search']);
      assert.deepEqual(chatEffective.hidden, []);
      assert.deepEqual(chatEffective.servers, []);
      console.log('PASS profile: root-restricted chat preset shows only its admitted web tools');
    }
    console.log('PASS profile: real DSH boot, peer sharing, official preset tools, and third-party source detection');
    if (options.onReady) {
      await options.onReady({ origin, launchUrl, taskHome, profile });
      return;
    }

    const save = async (draft, credentials = headers) => {
      const response = await fetch(`${origin}${routePath}/save`, {
        method: 'POST',
        headers: { ...credentials, 'content-type': 'application/json' },
        body: JSON.stringify(draft),
      });
      return { status: response.status, body: await response.json() };
    };
    assert.equal(inventory.editable, true);
    assert.match(inventory.configVersion, /^[a-f0-9]{64}$/);
    const originalDraft = { sources: {}, discovery: true, unlisted: 'open', roles: {} };
    if (candidateActive && cli.version.startsWith('0.4.1') && expectCua) {
      const ids = ['standard', 'ptc', 'chat', 'minimal', 'review-assistant'];
      const manual = await save({
        configVersion: inventory.configVersion, discovery: false, sources: { desktop: { match: ['cua*'] } },
        roles: Object.fromEntries(ids.map(id => [id, { groups: { desktop: 'off' } }])),
      });
      assert.equal(manual.body.saved, true);
      const scoped = await (await fetch(origin + routePath + '/inventory', { headers })).json();
      assert.equal(scoped.discovery, false);
      for (const id of ids) {
        const row = scoped.roles.find(role => role.id === id);
        const result = await (await fetch(origin + routePath + '/effective?role=' + id, { headers })).json();
        const hidden = id === 'standard' ? ['cua_run_code'] : [];
        assert.deepEqual([row.managed, row.visible, row.hidden], [hidden.length, 0, hidden.length], id);
        assert.deepEqual(result.hidden, hidden, id);
        assert.deepEqual(result.visible, [], id);
      }
      const restored = await save({ ...originalDraft, configVersion: manual.body.configVersion });
      assert.equal(restored.body.configVersion, inventory.configVersion);
      console.log('PASS profile: manual CUA counts and effective tools agree with each role after save');
    }
    const legacyGroups = {
      icp: { label: 'ICP 备案', match: ['icp_*'] },
      hdc: { label: '鸿蒙设备与 DevEco', match: ['hdc_*'] },
    };
    const legacyRole = { mode: 'allow', groups: { icp: 'on' } };
    const verifyRetainedRules = (stale) => {
      assert.deepEqual(stale.diagnostics, []);
      assert.deepEqual(stale.sources.map(group => [group.id, group.toolCount]), [['icp', 0], ['hdc', 0]]);
      assert.deepEqual(stale.orphanRoles['asset-expert'].groups, legacyRole.groups);
    };
    if (!options.upgradeArchive) {
      const legacy = await save({
        configVersion: inventory.configVersion, unlisted: 'closed', sources: legacyGroups,
        roles: { 'asset-expert': legacyRole, standard: { tools: { read: 'off' } } },
      });
      assert.equal(legacy.body.saved, true);
      const scan = async () => (await fetch(`${origin}${routePath}/inventory`, { headers })).json();
      const stale = await scan();
      assert.equal(stale.discovery, false);
      verifyRetainedRules(stale);
      assert.equal(stale.configVersion, legacy.body.configVersion);
      const response = await fetch(`${origin}${routePath}/reset-config`, {
        method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ configVersion: stale.configVersion }),
      });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).configVersion, inventory.configVersion);
      const clean = await scan();
      assert.equal(clean.configVersion, inventory.configVersion);
      assert.deepEqual(clean.diagnostics, []);
      assert.deepEqual(clean.sources, []);
      assert.deepEqual(clean.orphanRoles, {});
      assert.ok(clean.roles.every(role => !role.configured));
      console.log('PASS profile: inactive groups and presets are kept silently until an explicit configuration reset');
    }
    if (desktopAuth) {
      const desktop = { ...guardHeaders, cookie: 'dsh-desktop-session=' + env.FIXTURE_DESKTOP_SECRET, origin };
      const scan = async () => (await fetch(`${origin}${routePath}/inventory`, { headers: desktop })).json();
      assert.equal((await scan()).editable, true, 'Desktop owner can edit');
      const draft = { ...originalDraft, configVersion: inventory.configVersion,
        roles: { standard: { mode: 'open', groups: { '@plugin/removed': 'off' }, tools: {} } } };
      const crossSite = await fetch(`${origin}${routePath}/save`, {
        method: 'POST', headers: { ...desktop, origin: 'https://other.example' }, body: JSON.stringify(draft),
      });
      assert.equal(crossSite.status, 403);
      const saved = await save(draft, desktop);
      assert.equal(saved.body.saved, true, JSON.stringify(saved));
      const rescanned = await scan();
      assert.equal(rescanned.configVersion, saved.body.configVersion);
      assert.deepEqual(rescanned.roles.find(role => role.id === 'standard').groups, draft.roles.standard.groups);
      const clean = await save({ ...originalDraft, configVersion: rescanned.configVersion }, desktop);
      assert.equal(clean.body.saved, true, JSON.stringify(clean));
      assert.equal((await scan()).configVersion, inventory.configVersion);
      console.log('PASS profile: real Desktop credential saves, rescans and removes a stale rule');
    }
    const drafts = [
      { ...originalDraft, roles: { standard: { mode: 'open', groups: { '@mcp/fixture__docs': 'off' }, tools: {} } } },
      { ...originalDraft, unlisted: 'closed' },
    ];
    const saves = await Promise.all(drafts.map((draft) => save({ ...draft, configVersion: inventory.configVersion })));
    assert.deepEqual(saves.map(({ status }) => status).sort(), [200, 409], JSON.stringify(saves));
    const acceptedIndex = saves.findIndex(({ status }) => status === 200);
    const accepted = saves[acceptedIndex].body;
    const rejected = saves[1 - acceptedIndex].body;
    assert.equal(accepted.saved, true);
    assert.equal(rejected.code, 'config_conflict');
    const latest = await (await fetch(`${origin}${routePath}/inventory`, { headers })).json();
    const winner = drafts[acceptedIndex];
    assert.equal(latest.configVersion, accepted.configVersion);
    assert.equal(latest.unlisted, winner.unlisted);
    assert.deepEqual(latest.roles.find((role) => role.id === 'standard').groups, winner.roles.standard?.groups ?? {});
    console.log('PASS profile: concurrent saves preserve the winning configuration across a Host reload');

    const restored = await save({ ...originalDraft, configVersion: latest.configVersion });
    assert.equal(restored.status, 200, JSON.stringify(restored));
    assert.equal(restored.body.configVersion, inventory.configVersion);
    console.log('PASS profile: a rescan provides the revision needed to save again');

    const cuaGroup = '@plugin/@deepseek-ai/dsh-cua-bundle';
    const migrateModes = options.upgradeTo && cli.version.startsWith('0.4.0-');
    if (options.upgradeTo) {
      drafts[0].sources = legacyGroups;
      drafts[0].roles['asset-expert'] = legacyRole;
      if (migrateModes) {
        assert.ok(inventory.roles.some(role => role.id === 'cordis'));
        drafts[0].roles.ptc = { mode: 'allow', groups: { '@mcp/fixture-archive': 'on' } };
        drafts[0].roles.cordis = { mode: 'allow', groups: { '@mcp/fixture__docs': 'on' } };
      }
    }
    if (options.upgradeArchive && coreGroup === '@official/core') {
      drafts[0].roles.standard.groups[cuaGroup] = 'off';
    }
    const mcpSave = await save({ ...drafts[0], configVersion: restored.body.configVersion });
    assert.equal(mcpSave.status, 200, JSON.stringify(mcpSave));
    const filtered = await (await fetch(`${origin}${routePath}/effective?role=standard`, { headers })).json();
    const cuaHidden = drafts[0].roles.standard.groups[cuaGroup] === 'off' && standard.some(tool => tool.name === 'cua_run_code');
    const expectedHidden = [...(cuaHidden ? ['cua_run_code'] : []), 'mcp__fixture__docs__lookup', 'mcp__fixture__docs__status'].sort();
    assert.deepEqual(filtered.hidden, expectedHidden);
    assert.ok(filtered.visible.includes('mcp__fixture-archive__lookup'));
    const expectedPromptVisibility = [
      { name: 'fixture-archive', visible: true },
      { name: 'fixture__docs', visible: false },
    ];
    console.log('PASS profile: the saved server policy only hides tools from that server');

    if (options.upgradeArchive) {
      await stopHost();
      let agentMode = false;
      if (options.upgradeTo) {
        const targetPath = options.upgradeTo.resolve('@deepseek-ai/dsh/package.json');
        const target = JSON.parse(readFileSync(targetPath, 'utf8'));
        assert.match(cli.version, /^0\.[34]\./);
        assert.match(target.version, /^0\.4\./);
        agentMode = target.version.startsWith('0.4.1');
        cliBin = join(dirname(targetPath), target.bin.dsh);
        console.log(`Migrating the saved profile from DSH ${cli.version} to ${target.version}`);
      }
      const verifyMigration = async ({ origin, headers, inventory }) => {
        assert.equal(inventory.configVersion, mcpSave.body.configVersion);
        if (options.upgradeTo) verifyRetainedRules(inventory);
        const role = id => inventory.roles.find(row => row.id === id);
        assert.deepEqual(role('standard').groups, drafts[0].roles.standard.groups);
        if (!migrateModes) return;
        verifyDefaultRole(inventory, agentMode ? 'ptc' : 'standard');
        assert.equal(role('ptc').mode, 'allow');
        assert.deepEqual(role('ptc').groups, drafts[0].roles.ptc.groups);
        assert.equal(Boolean(role('cordis')), !agentMode);
        const saved = agentMode ? inventory.orphanRoles.cordis : role('cordis');
        assert.equal(saved.mode, 'allow');
        assert.deepEqual(saved.groups, drafts[0].roles.cordis.groups);
        const response = await fetch(origin + routePath + '/effective?role=ptc', { headers });
        assert.equal(response.status, 200);
        const effective = await response.json();
        assert.deepEqual(effective.visible, ['mcp__fixture-archive__lookup', 'mcp__fixture-archive__status']);
        assert.deepEqual(effective.servers, expectedPromptVisibility);
      };
      candidateActive = true;
      const live = await startHost({ hotUpgrade: options.upgradeArchive });
      await verifyInstalledArchive(profile, options.upgradeArchive);
      await verifyMigration(live);
      const active = await fetch(live.origin + routePath + '/effective?role=standard', { headers: live.headers });
      assert.deepEqual((await active.json()).hidden, filtered.hidden);
      console.log('PASS package upgrade: live removal, agent mount and reinstallation retain the saved policy');
      await stopHost();
      const upgraded = await startHost();
      await verifyRouteAuthentication(upgraded);
      assert.deepEqual(upgraded.inventory.mcpServers, expectedMcpServers);
      await verifyMigration(upgraded);
      const response = await fetch(`${upgraded.origin}${routePath}/effective?role=standard`, { headers: upgraded.headers });
      assert.equal(response.status, 200);
      const effective = await response.json();
      assert.deepEqual(effective.hidden, filtered.hidden);
      // A host upgrade can add or remove built-ins. All remaining standard
      // tools must still be visible except the exact saved exclusions.
      const expectedVisible = options.upgradeTo
        ? upgraded.inventory.roleTools.standard.map(tool => tool.name).filter(name => !expectedHidden.includes(name)).sort()
        : filtered.visible;
      assert.deepEqual(effective.visible, expectedVisible);
      assert.ok(effective.visible.includes('mcp__fixture-archive__lookup'));
      assert.deepEqual(effective.servers, expectedPromptVisibility);
      if (expectCua) {
        const upgradedProgram = upgraded.inventory.roleTools.standard.find(tool => tool.name === 'cua_run_code');
        const upgradedCuaMeta = upgraded.inventory.providerMetadata[upgradedProgram?.provider?.packageMeta];
        assert.equal(upgradedCuaMeta?.title?.zh, '自动电脑操作');
        assert.match(upgradedCuaMeta?.icon ?? '', /^data:image\/svg\+xml;base64,/);
      }
      const upgradedChat = upgraded.inventory.roles.find(role => role.id === 'chat');
      if (options.upgradeTo) assert.equal(upgradedChat?.rootRestricted, true);
      if (upgradedChat?.rootRestricted) {
        assert.deepEqual(upgraded.inventory.roleTools.chat.map(tool => tool.name), ['web_fetch', 'web_search']);
        assert.equal(upgradedChat.completePrompt, true);
      }
      console.log('PASS package upgrade: DSH boots the candidate archive and retains the saved policy');
      if (options.rollbackArchive) {
        await stopHost();
        candidateActive = false;
        await install(options.rollbackArchive);
        await verifyInstalledArchive(profile, options.rollbackArchive);
        const restored = await startHost();
        assert.equal(restored.inventory.configVersion, mcpSave.body.configVersion);
        const after = await fetch(restored.origin + routePath + '/effective?role=standard', { headers: restored.headers });
        assert.deepEqual(await after.json(), effective);
        console.log('PASS package rollback: previous archive restored with identical effective rules');
      }
    } else {
      assert.deepEqual(filtered.servers, expectedPromptVisibility);
      console.log('PASS profile: the saved server policy also reports per-server prompt visibility');
      if (options.packageSpec) console.log('PASS package install: a fresh DSH profile boots the candidate archive');
    }
    if (!options.packageSpec) {
      // Reproduce a provider being removed while exposure cannot observe
      // disposal events. Restore it later without changing the saved policy.
      const groups = { [custom.source]: 'off' };
      const saved = await save({ ...originalDraft, configVersion: mcpSave.body.configVersion,
        roles: { standard: { mode: 'open', groups, tools: {} } } });
      assert.equal(saved.body.saved, true);
      await stopHost();
      const original = readFileSync(manifestPath, 'utf8');
      const detached = JSON.parse(original);
      detached.dsh.profile.bundles = detached.dsh.profile.bundles.filter(id => id !== 'dsh-fixture-provider');
      delete detached.dependencies['dsh-fixture-provider'];
      writeFileSync(manifestPath, JSON.stringify(detached));
      const offline = await startHost();
      const role = offline.inventory.roles.find(row => row.id === 'standard');
      assert.equal(role.catalogComplete, true);
      assert.equal(offline.inventory.roleTools.standard.some(tool => tool.name === custom.name), false);
      assert.deepEqual(role.groups, groups);
      assert.equal(offline.inventory.configVersion, saved.body.configVersion);
      assert.deepEqual(offline.inventory.diagnostics, []);
      await stopHost();
      writeFileSync(manifestPath, original);
      const returned = await startHost();
      const effective = await fetch(`${returned.origin}${routePath}/effective?role=standard`, { headers: returned.headers });
      assert.deepEqual((await effective.json()).hidden, [custom.name]);
      console.log('PASS profile: offline provider removal refreshes the catalog and reinstallation restores its rule');
    }
  } finally {
    await stopHost();
    removeTestHome(taskHome, profilePrefix);
  }
}
