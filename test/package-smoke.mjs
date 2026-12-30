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

if (process.argv[3]) {
  const rollbackArchive = resolve(process.argv[3]);
  await runProfileSmoke(installed, { packageSpec: rollbackArchive, upgradeArchive: candidate, rollbackArchive });
} else {
  await runProfileSmoke(installed, { packageSpec: candidate });
  if (version.startsWith('0.4.')) {
    // Save policies on the previous host with its published plugin before
    // switching to the candidate. With one runtime, exercise hot reinstall.
    const from = process.env.DSH_UPGRADE_FROM_DIR;
    if (from) {
      const previous = createRequire(join(resolve(from), 'package.json'));
      const source = JSON.parse(readFileSync(previous.resolve('@deepseek-ai/dsh/package.json'), 'utf8')).version;
      const baseline = source.startsWith('0.4.') ? '1.6.2' : '1.5.3';
      await runProfileSmoke(previous, {
        packageSpec: `dsh-tool-exposure@${baseline}`, upgradeArchive: candidate, upgradeTo: installed,
      });
    } else {
      console.log('Testing hot reinstall on 0.4. Set DSH_UPGRADE_FROM_DIR to migrate a previous profile.');
      await runProfileSmoke(installed, { packageSpec: candidate, upgradeArchive: candidate });
    }
  } else {
    const previous = version.startsWith('0.2.') ? '1.0.2' : ({
      '0.3.0-rc.1': '1.2.0',
      '0.3.0-rc.2': '1.4.0',
      '0.3.0-rc.5': '1.5.3',
    }[version] ?? '1.4.1');
    await runProfileSmoke(installed, { packageSpec: `dsh-tool-exposure@${previous}`, upgradeArchive: candidate });
  }
}
