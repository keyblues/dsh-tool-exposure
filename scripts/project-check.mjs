import { readFileSync } from 'node:fs';

const versionPattern = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:alpha|beta|rc)\.(?:0|[1-9]\d*))?$/;
const prPattern = /^(?:feat|fix|docs|refactor|perf|test|build|ci|chore|style|revert)(?:\([a-z0-9][a-z0-9.-]*\))?!?: \S(?:.*\S)?$/;
const sections = ['变更内容', '兼容与升级', '验证结果'];

export function releasePlan(pkg) {
  const { name, version, publishConfig, engines, peerDependencies } = pkg;
  if (name !== 'dsh-tool-exposure' || publishConfig?.access !== 'public' ||
      publishConfig.registry !== 'https://registry.npmjs.org/') {
    throw new Error('Check the package name and public npm publishConfig.');
  }
  if (typeof version !== 'string' || !versionPattern.test(version)) {
    throw new Error('Use X.Y.Z or X.Y.Z-{alpha,beta,rc}.N in package.json, without a v prefix.');
  }
  for (const peer of ['@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-scope']) {
    if (typeof engines?.dsh !== 'string' || !engines.dsh.trim() || peerDependencies?.[peer] !== engines.dsh) {
      throw new Error(`peerDependencies["${peer}"] must match the nonempty engines.dsh range.`);
    }
  }
  const prerelease = version.includes('-');
  return { name, version, tag: `v${version}`, prerelease, distTag: prerelease ? 'next' : 'latest' };
}

export function checkNotes(body) {
  const lines = (body ?? '').replace(/<!--[\s\S]*?-->/g, '').split(/\r?\n/);
  const filled = new Set();
  let heading;
  for (const line of lines) {
    if (/^#{1,2}\s/.test(line)) heading = line.trim();
    else if (line.trim() && !/^\s*(?:#+\s.*|[-*+])\s*$/.test(line)) filled.add(heading);
  }
  for (const section of sections) {
    if (!filled.has(`## ${section}`)) {
      throw new Error(`Fill in "## ${section}" using .github/RELEASE_TEMPLATE.md.`);
    }
  }
}

export function checkRelease(pkg, event) {
  const plan = releasePlan(pkg);
  const { release } = event;
  if (event.action !== 'published' || release?.draft !== false) {
    throw new Error('Expected a published GitHub Release.');
  }
  if (release.tag_name !== plan.tag || release.name !== plan.tag) {
    throw new Error(`Release tag and title must both be exactly "${plan.tag}". Put details in the body.`);
  }
  if (release.prerelease !== plan.prerelease) {
    throw new Error(`Set GitHub prerelease to ${plan.prerelease} for ${plan.tag} (npm ${plan.distTag}).`);
  }
  checkNotes(release.body);
  return plan;
}

export function checkPullRequest(title) {
  if (typeof title !== 'string' || !prPattern.test(title)) {
    throw new Error('Use a PR title like "fix(mcp): 修复角色切换后的提示词残留". See docs/development.md.');
  }
}

if (import.meta.main) {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const [mode, file, ...extra] = process.argv.slice(2);
  if (mode === '--github' && !file) {
    const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
    if (process.env.GITHUB_EVENT_NAME === 'pull_request') checkPullRequest(event.pull_request?.title);
    else if (process.env.GITHUB_EVENT_NAME === 'release') checkRelease(pkg, event);
    else throw new Error('Expected a pull_request or release event.');
  } else if (mode === '--notes' && file && !extra.length) {
    checkNotes(readFileSync(file, 'utf8'));
  } else if (mode !== undefined) {
    throw new Error('Usage: node scripts/project-check.mjs [--github | --notes <file>]');
  }
  const { tag, prerelease, distTag } = releasePlan(pkg);
  // npm pack --json forwards prepack stdout. Keep the manifest-only check silent.
  if (mode === '--notes') console.log(`Release tag = title = ${tag} | prerelease = ${prerelease} | npm = ${distTag}`);
}
