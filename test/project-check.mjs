import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { checkNotes, checkPullRequest, checkRelease, releasePlan } from '../scripts/project-check.mjs';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const manifest = JSON.parse(read('../package.json'));
const template = read('../.github/RELEASE_TEMPLATE.md');
const notes = template.replace(/^## .+$/gm, '$&\n\n- 已验证。');

function published(version, overrides) {
  return {
    action: 'published',
    release: {
      name: `v${version}`,
      tag_name: `v${version}`,
      draft: false,
      prerelease: version.includes('-'),
      body: notes,
      ...overrides,
    },
  };
}

test('stable releases use latest and alpha, beta and rc use next', () => {
  for (const [version, distTag] of [
    ['1.5.3', 'latest'], ['1.6.0-alpha.0', 'next'], ['2.0.0-beta.1', 'next'], ['2.0.0-rc.12', 'next'],
  ]) {
    const pkg = { ...manifest, version };
    assert.equal(checkRelease(pkg, published(version)).distTag, distTag);
    const wrongFlag = { prerelease: distTag === 'latest' };
    assert.throws(() => checkRelease(pkg, published(version, wrongFlag)), /prerelease/);
  }
});

test('package versions are canonical and independent of DSH versions', () => {
  for (const version of [
    undefined, 1, 'v1.5.3', '1.5', '1.05.3', '1.5.3 ', '1.5.3\n', '1.5.3+build',
    '1.6.0-alpha', '1.6.0-alpha.01', '1.6.0-dev.0', '1.6.0-RC.1',
  ]) {
    assert.throws(() => releasePlan({ ...manifest, version }), /package.json/);
  }
});

test('package identity, public registry and both DSH peer ranges are checked', () => {
  const { publishConfig, peerDependencies } = manifest;
  assert.throws(() => releasePlan({ ...manifest, name: 'other' }), /package name/);
  for (const change of [{ access: 'restricted' }, { registry: 'https://example.org/' }]) {
    assert.throws(() => releasePlan({ ...manifest, publishConfig: { ...publishConfig, ...change } }), /publishConfig/);
  }
  assert.throws(() => releasePlan({ ...manifest, engines: {} }), /engines.dsh/);
  for (const peer of ['@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-scope']) {
    const pkg = { ...manifest, peerDependencies: { ...peerDependencies, [peer]: '*' } };
    assert.throws(() => releasePlan(pkg), /engines.dsh/);
  }
});

test('release title and tag both match the plugin version byte for byte', () => {
  const pkg = { ...manifest, version: '1.5.3' };
  for (const name of [
    undefined, null, '', '1.5.3', 'V1.5.3', 'v1.5.3 ', 'v1.5.3\n', 'v1.5.3\n更新',
    'dsh-tool-exposure v1.5.3', 'v1.5.3 · 修复角色切换', 'v1.5.3 (DSH 0.4)',
  ]) {
    assert.throws(() => checkRelease(pkg, published(pkg.version, { name })), /tag and title/);
  }
  assert.throws(() => checkRelease(pkg, published('1.5.2')), /tag and title/);
  assert.throws(() => checkRelease(pkg, published(pkg.version, { tag_name: 'v1.5.2' })), /tag and title/);
});

test('unpublished releases or missing flags cannot reach npm', () => {
  const event = published(manifest.version);
  assert.throws(() => checkRelease(manifest, { ...event, action: 'edited' }), /published/);
  assert.throws(() => checkRelease(manifest, published(manifest.version, { draft: true })), /published/);
  assert.throws(() => checkRelease(manifest, published(manifest.version, { prerelease: 'false' })), /prerelease/);
  assert.throws(() => checkRelease(manifest, published(manifest.version, { prerelease: undefined })), /prerelease/);
});

test('release notes require real text in each section, including on Windows', () => {
  checkNotes(notes.replace(/\r?\n/g, '\r\n'));
  for (const body of [null, '', template, notes.replace(/## 兼容与升级/, '## 其他'), notes.replace('- 已验证。', '-')]) {
    assert.throws(() => checkRelease(manifest, published(manifest.version, { body })), /RELEASE_TEMPLATE/);
  }
});

test('PR titles include a type and nonempty summary, with optional scope and breaking marker', () => {
  for (const title of ['fix(mcp): 修复角色切换', 'ci: verify archive', 'feat(host)!: 调整配置']) checkPullRequest(title);
  for (const title of [undefined, '', 'v1.5.3', 'fix:  ', 'fix: missing\nline', 'new: 更新', 'fix：更新']) {
    assert.throws(() => checkPullRequest(title), /PR title/);
  }
});
