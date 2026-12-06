import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';

const VERSION = 1;

/** Keep each policy with its profile and distinguish a resumed session from a reused ID. */
export function sessionPolicyPath(profileDir, session) {
  if (typeof profileDir !== 'string' || !isAbsolute(profileDir)) return null;
  const id = session?.id;
  const createdAt = session?.header?.createdAt;
  if (typeof id !== 'string' || id === '' || !Number.isSafeInteger(createdAt) || createdAt < 0) return null;
  const key = createHash('sha256').update(JSON.stringify([id, createdAt])).digest('hex');
  return join(profileDir, 'dsh-tool-exposure', 'session-policies', `${key}.json`);
}

export function readSessionPolicy(filename) {
  if (filename === null) return null;
  try {
    const record = JSON.parse(readFileSync(filename, 'utf8'));
    if (record?.version !== VERSION) throw new Error('Unsupported session policy format');
    return record;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error(`Unable to read the saved tool exposure policy: ${error.message}`, { cause: error });
  }
}

/** Publish a complete record before the corresponding policy becomes active. */
export function writeSessionPolicy(filename, state) {
  if (filename === null) return;
  const temporary = `${filename}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });
    writeFileSync(temporary, JSON.stringify({ version: VERSION, ...state }), { flag: 'wx', mode: 0o600, flush: true });
    renameSync(temporary, filename);
  } catch (error) {
    try {
      if (error.code !== 'EEXIST') unlinkSync(temporary);
    } catch {
      // Preserve the write error if the temporary file was never created or cannot be removed.
    }
    throw new Error(`Unable to save the session tool exposure policy: ${error.message}`, { cause: error });
  }
}
