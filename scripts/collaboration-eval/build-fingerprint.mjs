import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

// Hash all emitted code, rather than just the entry point.
export function buildFingerprint() {
  const hash = createHash('sha256');
  function visit(name) {
    for (const entry of readdirSync(name, { withFileTypes: true }).sort(
      (a, b) => a.name.localeCompare(b.name),
    )) {
      const file = join(name, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile())
        hash
          .update(file + '\0')
          .update(readFileSync(file))
          .update('\0');
      else throw Error('unexpected build artifact: ' + file);
    }
  }
  for (const name of ['dist', 'container/agent-runner/dist']) visit(name);
  for (const name of [
    'package-lock.json',
    'container/agent-runner/package-lock.json',
  ])
    hash
      .update(name + '\0')
      .update(readFileSync(name))
      .update('\0');
  return hash.digest('hex');
}
