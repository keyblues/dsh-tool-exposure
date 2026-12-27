// Read npm pack --json for both the dry run and the actual CI archive.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { text } from 'node:stream/consumers';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const archives = JSON.parse(await text(process.stdin));
assert.equal(archives.length, 1, 'Expected exactly one npm archive');
const [archive] = archives;
assert.equal(archive.filename, `${pkg.name}-${pkg.version}.tgz`);

const paths = archive.files.map(file => file.path).sort();
for (const path of paths) {
  assert.doesNotMatch(path, /^(?:scripts\/|test\/|AGENTS\.md$)|(?:^|\/)\.|\.(?:tgz|log)$/i, 'Unexpected package file');
}
const tracked = execFileSync('git', ['ls-files', '-z', '--', 'package.json', ...pkg.files], { encoding: 'utf8' });
assert.deepEqual(paths, tracked.split('\0').filter(Boolean).sort(), 'Check the Git index and package.json files list');
console.log(`Verified ${paths.length} files in ${archive.filename}`);
