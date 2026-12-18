import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runProfileSmoke } from './profile-smoke.mjs';

const archive = process.argv[2];
assert.ok(archive?.endsWith('.tgz') && existsSync(archive), 'Pass the candidate .tgz from npm pack');
const project = fileURLToPath(new URL('../', import.meta.url));
const runtime = resolve(process.env.DSH_TEST_INSTALL_DIR ?? project);
const installed = createRequire(join(runtime, 'package.json'));
const candidate = resolve(archive);
const version = JSON.parse(readFileSync(installed.resolve('@deepseek-ai/dsh/package.json'), 'utf8')).version;
const previous = version.startsWith('0.2.') ? '1.0.2' : version === '0.3.0-rc.1' ? '1.2.0' : version === '0.3.0-rc.2' ? '1.4.0' : '1.4.1';

if (process.argv[3]) {
  const rollbackArchive = resolve(process.argv[3]);
  await runProfileSmoke(installed, { packageSpec: rollbackArchive, upgradeArchive: candidate, rollbackArchive });
} else {
  await runProfileSmoke(installed, { packageSpec: candidate });
  await runProfileSmoke(installed, { packageSpec: `dsh-tool-exposure@${previous}`, upgradeArchive: candidate });
}
