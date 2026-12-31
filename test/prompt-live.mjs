/**
 * Live end-to-end check for MCP prompt suppression.
 *
 * Boots the real `dsh headless` one-shot profile with this plugin installed,
 * two real stdio MCP fixture servers (both sending instructions), and a local
 * mock model endpoint that records the exact request DSH sends.
 *
 * The runner creates a bare agent. The role cases mount a custom preset
 * before the first turn and exercise the official connector manager.
 *   - control run: the default open fallback reproduces the upstream pollution
 *     (server listing plus per-server instructions in the system prompt);
 *   - closed run: `unlisted: closed` hides every managed tool and every MCP
 *     prompt section, and the actual model request carries none of them.
 *   - resumed run: a new DSH process with the open default adopts that same
 *     closed session and keeps its original tools and prompt policy.
 *   - role runs: verify global and scoped MCP policies and, on 0.4, the
 *     direct native allow list, PTC SDK bindings and session search guidance.
 *
 * Run: node test/prompt-live.mjs
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire, registerHooks } from 'node:module';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { mcpFixtureSource, copyPluginToProfile, desktopCuaEntries, listenForHttp, removeTestHome } from './isolated-profile.mjs';

const ownFile = fileURLToPath(import.meta.url);
const project = dirname(dirname(ownFile));

/* Windows: re-exec under the bundled Electron as an asar-aware Node. */
const desktopExe = process.env.DSH_NODE_EXECUTABLE
  || join(process.env.LOCALAPPDATA || '', 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe');
const useDesktopRuntime = process.env.DSH_NODE_EXECUTABLE || !process.env.DSH_TEST_INSTALL_DIR;
if (process.platform === 'win32' && !process.versions.electron && useDesktopRuntime && existsSync(desktopExe)) {
  const result = spawnSync(desktopExe, [ownFile], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', windowsHide: true, timeout: 240000,
  });
  process.stdout.write(result.stdout || '');
  process.stderr.write(result.stderr || '');
  if (result.error) throw result.error;
  process.exit(result.status ?? 1);
}

const anchor = process.env.DSH_TEST_INSTALL_DIR
  || (process.versions.electron ? join(dirname(process.execPath), 'resources', 'app.asar', 'dsh') : '');
const installed = createRequire(join(anchor || process.cwd(), 'package.json'));
let cliManifestPath;
try {
  cliManifestPath = installed.resolve('@deepseek-ai/dsh/package.json');
} catch (error) {
  if (process.env.DSH_TEST_INSTALL_DIR || error.code !== 'MODULE_NOT_FOUND') throw error;
  console.log('SKIP prompt live: the DSH CLI is not installed with the runtime dependencies.');
  process.exit(0);
}
const cliManifest = JSON.parse(readFileSync(cliManifestPath, 'utf8'));
assert.equal(cliManifest.name, '@deepseek-ai/dsh');
const testSearch = cliManifest.version.startsWith('0.4.');
const defaultPtc = cliManifest.version.startsWith('0.4.1');
const sessionSearch = '@deepseek-ai/dsh-experimental-session-search';
const historyTool = /\bsession_(?:event_)?(?:search|trace|read)\b/;
const cliBin = join(dirname(cliManifestPath), cliManifest.bin.dsh);
const packageName = 'dsh-tool-exposure';
const taskPrompt = 'Reply with exactly: done';
const profilePrefix = 'dsh-tool-exposure-live-';

/* Resolve the plugin's own imports the same way the other integration checks do. */
let toolsEntry;
try { toolsEntry = installed.resolve('@deepseek-ai/dsh-tools'); }
catch (error) {
  if (process.env.DSH_TEST_INSTALL_DIR || error.code !== 'MODULE_NOT_FOUND') throw error;
  console.log('SKIP prompt live: dsh-tools is unavailable.');
  process.exit(0);
}
const peers = new Map([['@deepseek-ai/dsh-tools', pathToFileURL(toolsEntry).href]]);
registerHooks({
  resolve(specifier, context, next) {
    if (peers.has(specifier)) return { url: peers.get(specifier), shortCircuit: true };
    return next(specifier, context);
  },
});

const taskHome = mkdtempSync(join(tmpdir(), profilePrefix));
const profile = join(taskHome, 'profiles', 'prompt-live');
const fixtureDir = join(taskHome, 'mcp');
const workDir = join(taskHome, 'work');
mkdirSync(fixtureDir);
mkdirSync(workDir);

/* ------------------------- mock model endpoint ------------------------- */

const requests = [];
const mock = createServer((req, res) => {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    let body = null;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch { /* keep going: every request still gets a valid answer */ }
    requests.push({ url: req.url, body });
    if (body?.stream === true) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = (delta, finish) =>
        `data: ${JSON.stringify({ id: 'mock', object: 'chat.completion.chunk', created: 0, model: 'mock-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      res.write(chunk({ role: 'assistant', content: 'done' }, null));
      res.write(chunk({}, 'stop'));
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'mock', object: 'chat.completion', created: 0, model: 'mock-model',
      choices: [{ index: 0, message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }));
  });
});
const mockPort = await listenForHttp(mock);

/* --------------------------- profile assembly --------------------------- */

const docsFixture = join(fixtureDir, 'docs-server.cjs');
const archiveFixture = join(fixtureDir, 'archive-server.cjs');
writeFileSync(docsFixture, mcpFixtureSource('fixture__docs', 'Fixture Docs instructions: search the documentation index.'));
writeFileSync(archiveFixture, mcpFixtureSource('fixture-archive', 'Fixture Archive instructions: read archived records.'));

const { initProfile } = await import(pathToFileURL(installed.resolve('@deepseek-ai/dsh-app-boot')).href);
mkdirSync(join(profile, 'node_modules'), { recursive: true });
initProfile(profile, [
  '@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless', ...(testSearch ? [sessionSearch] : []), packageName,
]);
const manifestPath = join(profile, 'package.json');
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const pluginVersion = copyPluginToProfile(project, profile);
writeFileSync(manifestPath, JSON.stringify({
  ...manifest,
  dependencies: { ...(manifest.dependencies ?? {}), [packageName]: pluginVersion },
}));

const transportFor = (file) => ({
  transport: 'stdio',
  command: process.execPath,
  args: [file],
  cwd: fixtureDir,
  env: { ELECTRON_RUN_AS_NODE: '1' },
  startupTimeoutMs: 20000,
  reconnect: { enabled: false },
});

const cuaEntries = desktopCuaEntries(installed);
writeFileSync(join(profile, 'cordis.patch.yml'), JSON.stringify([
  {
    insert: [
      ...cuaEntries,
      {
        id: 'live-mcp-docs',
        name: '@deepseek-ai/dsh-mcp-client',
        config: { ...transportFor(docsFixture), serverName: 'fixture__docs', failOnStartupError: true },
      },
      {
        id: 'live-mcp-archive',
        name: '@deepseek-ai/dsh-mcp-client',
        config: { ...transportFor(archiveFixture), serverName: 'fixture-archive', failOnStartupError: true },
      },
    ],
  },
  {
    id: 'llm-pi-ai',
    config: {
      providers: {
        mock: {
          displayName: 'Mock',
          apiKeyEnv: 'MOCK_API_KEY',
          api: 'openai-completions',
          baseURL: `http://127.0.0.1:${mockPort}/v1`,
          models: [{ id: 'mock-model', name: 'Mock Model', contextWindow: 131072, maxTokens: 4096, input: ['text'] }],
        },
      },
    },
  },
  { id: 'agent-default-model', config: { provider: 'mock', model: 'mock-model' } },
]));

// The closed run flips the unbound-role fallback: every managed tool and every
// MCP prompt contribution is hidden for sessions no role entry claims.
const closeAllOverlay = join(taskHome, 'close-all.yml');
writeFileSync(closeAllOverlay, JSON.stringify([
  { id: 'tool-exposure', config: { unlisted: 'closed' } },
]));

// Select through the host's own registry. Wait for Settings-managed clients
// just as the web host does before sending the first model request.
function roleOverlay(mode, root, cua) {
  const hook = join(profile, 'node_modules', 'fixture-mount-role');
  mkdirSync(hook, { recursive: true });
  writeFileSync(join(hook, 'package.json'), JSON.stringify({ name: 'fixture-mount-role', type: 'module', main: 'index.js' }));
  writeFileSync(join(hook, 'index.js'), `
export const inject = ['agentPresets', 'mcpManager'];
export function apply(ctx) {
  ctx.on('agent/created', async ({ agent }) => {
    await ctx.agentPresets.select(agent, 'custom-review');
    await ctx.mcpManager.whenSettled(AbortSignal.timeout(20000));
  });
}
`);
  const file = join(taskHome, mode + '.yml');
  if (cua?.collision) {
    writeFileSync(join(hook, 'ordinary.js'), `
export const inject = ['tools'];
export function apply(ctx) {
  ctx.tools.register({
    name: 'cua', description: 'Unrelated preset tool',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute() { return 'ok'; },
  });
}
`);
  }
  const groups = mode === 'allow'
    ? { '@mcp/connector': 'on', '@mcp/role-only': 'on' }
    : { '@mcp/connector': 'off', '@mcp/role-only': 'off' };
  const tools = {};
  if (testSearch && !root && mode === 'open') groups['@plugin/' + sessionSearch] = 'off';
  if (testSearch && mode === 'allow') tools.session_event_read = 'on';
  if (cua) groups[cua.manual ? 'desktop' : '@plugin/@deepseek-ai/dsh-cua-bundle'] = cua.enabled ? 'on' : 'off';
  const sources = cua?.manual ? { desktop: { match: ['cua*'] } } : {};
  // Keep the direct-tool assertions independent of the new headless default.
  const registry = root ?? (defaultPtc ? { id: 'native', name: '@deepseek-ai/dsh-tool-registry-native' } : null);
  writeFileSync(file, JSON.stringify([
    { insert: [
      { id: 'fixture-manager', name: '@deepseek-ai/dsh-mcp-manager', config: { servers: { connector: transportFor(docsFixture) } } },
      { id: 'fixture-role', name: '@deepseek-ai/dsh-agent-preset', config: {
        id: 'custom-review', name: '自定义评审', plugins: [
          ...(registry ? [registry] : []),
          ...(cua ? [{ id: 'tool-cua', name: '@deepseek-ai/dsh-tool-cua', config: { exposedTool: cua.name } }] : []),
          ...(cua?.collision ? [{ id: 'ordinary', name: 'fixture-mount-role/ordinary.js' }] : []),
          { id: 'role-only-client', name: '@deepseek-ai/dsh-mcp-client',
            config: { ...transportFor(archiveFixture), serverName: 'role-only', failOnStartupError: true } },
        ],
      } },
      { id: 'mount-review', name: 'fixture-mount-role' },
    ] },
    { id: 'tool-exposure', config: { discovery: !cua?.manual, sources, roles: { 'custom-review': { mode, groups, tools } } } },
  ]));
  return file;
}

/* ------------------------------ one-shot run --------------------------- */

/* Diagnostics mode: print the composed rows relevant to this check and exit. */
if (process.env.DSH_PROMPT_LIVE_DUMP) {
  const child = spawn(process.execPath, [cliBin, '--profile', 'prompt-live', '--dump-config'], {
    cwd: workDir, windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_HOME: taskHome },
  });
  let dump = '';
  child.stdout.on('data', (chunk) => { dump += chunk; });
  child.stderr.on('data', (chunk) => { process.stderr.write(chunk); });
  await new Promise((done) => child.on('close', done));
  const lines = dump.split('\n');
  const printBlocks = ['- id: tool-exposure\n', '- id: agent-preset\n', '- id: agent-default-model\n', '- id: headless-runner\n'];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/preset/i.test(line) && !line.startsWith(' ')) {
      console.log('>>> ' + line.slice(0, 300));
      continue;
    }
    if (printBlocks.some((block) => line.trim() === block.trim())) {
      console.log('>>> ' + line);
      let depth = 0;
      for (let j = i + 1; j < lines.length; j++) {
        const next = lines[j];
        if (next.startsWith('- id:') || next.startsWith('# ==') || (next.startsWith(' ') === false && next.trim() !== '')) break;
        console.log(next.slice(0, 300));
        depth += 1;
        if (depth > 40) break;
      }
    }
  }
  process.exit(0);
}

/* Diagnostics mode: also run one task and surface loader/plugin warnings. */
if (process.env.DSH_PROMPT_LIVE_TRACE) {
  const child = spawn(process.execPath, [cliBin, '--profile', 'prompt-live', taskPrompt], {
    cwd: workDir, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_HOME: taskHome,
      MOCK_API_KEY: 'mock-key', DSH_TELEMETRY_DISABLED: '1',
    },
  });
  child.stdout.on('data', (chunk) => process.stdout.write('[out] ' + chunk));
  child.stderr.on('data', (chunk) => {
    for (const line of chunk.toString().split('\n')) {
      if (line.trim() === '') continue;
      if (/preset|tool-exposure|mcp|agent|error|warn/i.test(line)) console.log('[err] ' + line.slice(0, 240));
    }
  });
  await new Promise((done) => child.on('close', done));
  process.exit(0);
}

async function runHeadless(label, extraArgs) {
  const before = requests.length;
  const child = spawn(process.execPath, [
    cliBin, '--profile', 'prompt-live', ...extraArgs, '--json', taskPrompt,
  ], {
    cwd: workDir, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      DSH_HOME: taskHome,
      MOCK_API_KEY: 'mock-key',
      DSH_TELEMETRY_DISABLED: '1',
    },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const deadline = Date.now() + 120000;
  while (child.exitCode === null && child.signalCode === null && Date.now() < deadline) await delay(200);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill();
    assert.fail(`${label}: the headless run did not finish in time\n${stdout}\n${stderr}`);
  }
  // The host may also send a session-title request to this endpoint.
  const captured = requests.slice(before).filter(({ body }) => Array.isArray(body?.messages) && body.messages.some((message) => {
    if (message.role !== 'user') return false;
    if (typeof message.content === 'string') return message.content.trim() === taskPrompt;
    return Array.isArray(message.content) && message.content.some((part) => part.type === 'text' && part.text?.trim() === taskPrompt);
  }));
  const failure = `${label}: headless exit ${child.exitCode}\n${stdout.slice(0, 2000)}\n${stderr.slice(0, 4000)}`;
  assert.equal(child.exitCode, 0, failure);
  assert.ok(captured.length > 0, `${label}: no model request reached the mock endpoint\n${failure}`);
  const events = stdout.trim().split(/\r?\n/).map((line) => JSON.parse(line));
  const sessionId = events.find((event) => typeof event.sessionId === 'string')?.sessionId;
  assert.ok(sessionId, `${label}: missing session ID in headless output`);
  return { request: captured[0].body, sessionId };
}

/* ------------------------------ assertions ----------------------------- */

/** OpenAI-style tool entries carry the name under `function`. */
function toolNamesOf(request) {
  return new Set((request.tools ?? []).map((tool) => tool.name ?? tool.function?.name).filter(Boolean));
}

function systemPromptOf(request) {
  const sections = request.messages.filter((message) => message.role === 'system').map((message) => message.content);
  assert.ok(sections.length > 0 && sections.every((text) => typeof text === 'string' && text !== ''), 'the request carries a system prompt');
  return sections.join('\n\n');
}

function messagesTextOf(request) {
  return (request.messages ?? [])
    .filter((message) => message.role !== 'system')
    .flatMap((message) => typeof message.content === 'string'
      ? [message.content]
      : Array.isArray(message.content)
        ? message.content.map((part) => (typeof part?.text === 'string' ? part.text : ''))
        : [])
    .join('\n\n');
}

function assertUpstreamPolicy(request, ptc = false) {
  const prompt = systemPromptOf(request);
  const tools = toolNamesOf(request);
  if (ptc) assert.deepEqual([...tools], ['run_code']);
  const offered = name => ptc ? prompt.includes('tools.' + name + ':') : tools.has(name);
  // The unbound role keeps the host default: the exact pollution this plugin removes.
  assert.ok(prompt.includes('## MCP resource servers'), 'server listing present by default');
  assert.ok(prompt.includes('["fixture-archive","fixture__docs"]'), 'both servers listed by default');
  assert.ok(prompt.includes('### MCP server: fixture__docs'), 'per-server instructions present by default');
  assert.ok(prompt.includes('Fixture Docs instructions'), 'instructions text present by default');
  assert.ok(offered('mcp__fixture__docs__lookup'), 'fixture tools present by default');
  assert.ok(offered('list_mcp_resources'), 'shared resource tools present by default');
  if (testSearch) {
    assert.ok(offered('session_search') && offered('session_event_read'));
    assert.match(prompt, /Use session_search .*session_event_read/);
  }
  if (cuaEntries.length) {
    assert.ok(offered('cua_run_code'), 'CUA program present by default');
    assert.ok(prompt.includes('cua_run_code'), 'CUA guidance present by default');
    if (cliManifest.version.startsWith('0.4.0-rc.') || defaultPtc) {
      assert.ok(prompt.includes('skill({ name: "computer-use" })'), 'the host offers CUA instructions on demand');
      assert.ok(messagesTextOf(request).includes('computer-use'), 'the referenced CUA skill is in the catalog');
    }
  }
}

function assertClosedPolicy(request, expectNoCuaSkill = false) {
  const prompt = systemPromptOf(request);
  const tools = toolNamesOf(request);
  if (defaultPtc) {
    assert.deepEqual([...tools], ['run_code']);
    assert.doesNotMatch(prompt, /tools\.(?:mcp__|list_mcp_resources\b|read_mcp_resource\b|list_mcp_resource_templates\b)/);
  }
  assert.ok(!prompt.includes('## MCP resource servers'), 'the whole server listing is gone');
  assert.ok(!prompt.includes('### MCP server:'), 'no per-server instructions remain');
  assert.ok(!prompt.includes('fixture'), 'no fixture server is mentioned at all');
  assert.ok(!tools.has('mcp__fixture-archive__lookup'), 'no fixture tools remain');
  assert.ok(!tools.has('mcp__fixture__docs__status'), 'no hidden-server tools remain');
  assert.ok(!tools.has('cua_run_code'), 'no agent-local CUA program remains');
  assert.ok(!prompt.includes('cua_run_code'), 'no hidden CUA program guidance remains');
  if (testSearch) {
    assert.ok(![...tools].some(name => historyTool.test(name)));
    assert.doesNotMatch(prompt, historyTool);
  }
  if (expectNoCuaSkill) {
    assert.ok(!messagesTextOf(request).includes('computer-use'), 'no hidden CUA skill remains');
  }
  assert.ok(prompt.includes('DeepSeek Harness'), 'the rest of the system prompt is intact');
}

try {
  const upstream = await runHeadless('open fallback', []);
  try {
    assertUpstreamPolicy(upstream.request, defaultPtc);
  } catch (error) {
    try {
      writeFileSync(join(tmpdir(), 'dsh-prompt-live-upstream.json'), JSON.stringify(upstream.request, null, 2));
    } catch { /* diagnostics only */ }
    throw error;
  }
  const upstreamHadCuaSkill = cuaEntries.length > 0 && messagesTextOf(upstream.request).includes('computer-use');
  console.log('PASS prompt live: the open fallback keeps the upstream MCP prompt pollution');

  const closed = await runHeadless('closed fallback', ['--patch', closeAllOverlay]);
  try {
    assertClosedPolicy(closed.request, upstreamHadCuaSkill);
  } catch (error) {
    try {
      writeFileSync(join(tmpdir(), 'dsh-prompt-live-closed.json'), JSON.stringify(closed.request, null, 2));
    } catch { /* diagnostics only */ }
    throw error;
  }
  console.log('PASS prompt live: the closed fallback removes every MCP prompt section');

  assert.notEqual(closed.sessionId, upstream.sessionId, 'new sessions receive distinct snapshots');
  const resumed = await runHeadless('resume with default open configuration', ['--session-id', closed.sessionId]);
  assert.equal(resumed.sessionId, closed.sessionId, 'the new process resumes the same session');
  assertClosedPolicy(resumed.request, upstreamHadCuaSkill);
  if (cuaEntries.length) console.log('PASS prompt live: desktop CUA declaration and guidance follow open, closed and restored policies');
  if (upstreamHadCuaSkill) console.log('PASS prompt live: hidden desktop CUA omits the built-in computer-use skill');
  console.log('PASS prompt live: reopening the same session preserves its tools and MCP prompt policy');
  if (defaultPtc) {
    const nativePatch = join(taskHome, 'native.yml');
    writeFileSync(nativePatch, JSON.stringify([
      { id: 'tool-registry-ptc', disabled: true }, { id: 'tool-registry-native', disabled: false },
    ]));
    const native = await runHeadless('native fallback', ['--patch', nativePatch]);
    assertUpstreamPolicy(native.request);
    console.log('PASS prompt live: headless defaults to PTC and supports an explicit native root');
  }
  if (!cliManifest.version.startsWith('0.2.')) {
    for (const mode of ['allow', 'open']) {
      const { request } = await runHeadless('custom role ' + mode, ['--patch', roleOverlay(mode)]);
      const prompt = systemPromptOf(request);
      if (defaultPtc) {
        assert.ok(!toolNamesOf(request).has('cua_run_code'));
        assert.doesNotMatch(prompt + messagesTextOf(request), /cua_run_code|computer-use/);
      }
      const expected = mode === 'allow' ? ['connector', 'role-only'] : ['fixture-archive', 'fixture__docs'];
      const names = [...toolNamesOf(request)].filter(name => name.startsWith('mcp__')).sort();
      assert.deepEqual(names, expected.flatMap(server => ['lookup', 'status'].map(tool => 'mcp__' + server + '__' + tool)).sort());
      for (const server of ['connector', 'role-only', 'fixture-archive', 'fixture__docs']) {
        assert.equal(prompt.includes('### MCP server: ' + server + '\n'), expected.includes(server), server);
      }
      assert.equal(prompt.includes('## MCP resource servers'), mode === 'open');
      if (mode === 'open') assert.ok(prompt.includes(JSON.stringify(expected)));
      if (testSearch) {
        const search = [...toolNamesOf(request)].filter(name => historyTool.test(name));
        assert.deepEqual(search, mode === 'allow' ? ['session_event_read'] : []);
        assert.equal(prompt.includes('session_event_read'), mode === 'allow');
        assert.doesNotMatch(prompt, /session_(?:event_)?(?:search|trace)\b/);
      }
      console.log('PASS prompt live: custom preset and official MCP manager in ' + mode + ' mode');
    }
  }
  if (testSearch) {
    // 0.4 presets mount their own registry directly. Check the request sent
    // to the model, including bindings advertised only in the PTC SDK.
    const native = roleOverlay('open', {
      id: 'native', name: '@deepseek-ai/dsh-tool-registry-native',
      config: { allow: ['mcp__fixture__docs__lookup', 'mcp__connector__lookup'] },
    });
    const { request } = await runHeadless('native preset allow list', ['--patch', native]);
    assert.deepEqual([...toolNamesOf(request)], ['mcp__fixture__docs__lookup']);
    assert.match(systemPromptOf(request), /### MCP server: fixture__docs/);
    assert.doesNotMatch(systemPromptOf(request), /### MCP server: (connector|fixture-archive|role-only)|## MCP resource servers/);
    assert.doesNotMatch(systemPromptOf(request), historyTool);
    assert.doesNotMatch(systemPromptOf(request), /cua_run_code|computer-use/);
    if (upstreamHadCuaSkill) assert.ok(!messagesTextOf(request).includes('computer-use'));

    const ptc = roleOverlay('allow', { id: 'ptc', name: '@deepseek-ai/dsh-tool-registry-ptc' });
    const { request: program } = await runHeadless('PTC preset SDK', ['--patch', ptc]);
    assert.deepEqual([...toolNamesOf(program)], ['run_code']);
    const sdk = systemPromptOf(program);
    assert.ok(sdk.includes('tools.mcp__connector__lookup') && sdk.includes('tools["mcp__role-only__status"]'));
    assert.match(sdk, /### MCP server: role-only/);
    assert.doesNotMatch(sdk, /fixture__docs|fixture-archive|## MCP resource servers/);
    assert.match(sdk, /tools\.session_event_read/);
    assert.doesNotMatch(sdk, /session_(?:event_)?(?:search|trace)\b/);
    console.log('PASS prompt live: explicit native and PTC roots respect both preset and role restrictions');
  }
  if (defaultPtc && cuaEntries.length) {
    for (const ptc of [false, true]) {
      const name = ptc ? 'cua' : 'cua_run_code';
      const root = { id: 'root', name: '@deepseek-ai/dsh-tool-registry-' + (ptc ? 'ptc' : 'native') };
      for (const enabled of [true, false]) {
        const overlay = roleOverlay('open', root, { name, enabled });
        const { request } = await runHeadless('preset ' + name + ' enabled=' + enabled, ['--patch', overlay]);
        const prompt = systemPromptOf(request);
        const tools = toolNamesOf(request);
        if (ptc) assert.deepEqual([...tools], ['run_code']);
        assert.equal(ptc ? prompt.includes('tools.cua:') : tools.has(name), enabled);
        assert.equal(prompt.includes('skill({ name: "computer-use" })'), enabled);
        assert.equal(messagesTextOf(request).includes('computer-use'), enabled);
        if (!enabled) assert.doesNotMatch(prompt, /\bcua\b|cua_run_code|computer-use/);
      }
    }
    console.log('PASS prompt live: preset CUA tools, instructions and runtime skills follow the saved group');
    const native = { id: 'native', name: '@deepseek-ai/dsh-tool-registry-native' };
    for (const [manual, collision, enabled] of [[true, false, false], [true, true, false], [true, true, true], [false, true, false]]) {
      const overlay = roleOverlay('open', native, { name: 'cua_run_code', manual, collision, enabled });
      const label = `native CUA manual=${manual} collision=${collision} enabled=${enabled}`;
      const { request } = await runHeadless(label, ['--patch', overlay]);
      assert.equal(toolNamesOf(request).has('cua'), collision, label);
      assert.equal(toolNamesOf(request).has('cua_run_code'), enabled, label);
      assert.equal(systemPromptOf(request).includes('cua_run_code'), enabled, label);
      assert.equal(messagesTextOf(request).includes('computer-use'), enabled, label);
    }
    console.log('PASS prompt live: an unrelated cua cannot advertise the official program or its skill');
    const ptc = roleOverlay('open', { id: 'ptc', name: '@deepseek-ai/dsh-tool-registry-ptc' },
      { name: 'cua', enabled: false, manual: true });
    const { request } = await runHeadless('manual group cannot claim preset-only raw CUA', ['--patch', ptc]);
    assert.deepEqual([...toolNamesOf(request)], ['run_code']);
    assert.match(systemPromptOf(request), /tools\.cua:/);
    assert.doesNotMatch(systemPromptOf(request), /cua_run_code/);
    assert.match(messagesTextOf(request), /computer-use/);
    console.log('PASS prompt live: manual groups leave preset-only PTC bindings and skill available');
  }
} finally {
  await new Promise((closed) => mock.close(closed));
  // Windows can hold child-process handles for a while after exit.
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      removeTestHome(taskHome, profilePrefix);
      break;
    } catch {
      if (attempt === 19) console.log(`WARN prompt live: leftover temp directory ${taskHome}`);
      await delay(750);
    }
  }
}
console.log('ALL PROMPT LIVE CHECKS PASSED');
