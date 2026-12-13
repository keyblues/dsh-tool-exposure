// DSH loads a classic script directly from Git or npm, without a build hook.
// Only the delimited block is generated. The rest of client.js is source.
import { readFileSync, writeFileSync } from 'node:fs';

const client = new URL('../client.js', import.meta.url);
const read = url => readFileSync(url, 'utf8').replaceAll('\r\n', '\n');
const source = read(client);
const policy = read(new URL('../policy.js', import.meta.url));
const begin = '    // BEGIN generated policy.js\n';
const end = '    // END generated policy.js';
const start = source.indexOf(begin);
const stop = source.indexOf(end);
if (start < 0 || stop <= start || /^import /m.test(policy)) throw new Error('Invalid client policy template');
const embedded = policy.replace(/^export /gm, '').replace(/^(?=.)/gm, '    ');
const output = source.slice(0, start) + begin + embedded + source.slice(stop);
if (source !== output) {
  if (process.argv.includes('--check')) throw new Error('Stale browser policy. Run npm run build.');
  writeFileSync(client, output);
}
