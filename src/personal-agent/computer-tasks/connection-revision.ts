import { randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';

// An observation is scoped to this process, not a durable restore token. The
// bytes are private process memory and are never returned, logged or hashed
// into the opaque revision. Untrusted writes and restarts fail closed.
function snapshot(path: string) {
  const before = statSync(path, { bigint: true });
  const bytes = readFileSync(path);
  const after = statSync(path, { bigint: true });
  const identity = (s: typeof before) =>
    `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
  if (!before.isFile() || identity(before) !== identity(after))
    throw new Error('Connection configuration changed');
  return { identity: identity(after), bytes };
}

export function createConnectionRevisionTracker(
  configPath: string,
  keyPath: string,
) {
  let current:
    | {
        revision: string;
        config: ReturnType<typeof snapshot>;
        key: ReturnType<typeof snapshot>;
      }
    | undefined;
  const invalidate = () => {
    current = undefined;
  };
  const record = (expectedConfig: string, expectedKey: Buffer) => {
    invalidate();
    try {
      const config = snapshot(configPath);
      const key = snapshot(keyPath);
      if (
        !config.bytes.equals(Buffer.from(expectedConfig)) ||
        !Buffer.from(key.bytes.toString('utf8').trim(), 'hex').equals(
          expectedKey,
        )
      )
        return;
      current = { revision: randomUUID(), config, key };
    } catch {
      // A successful configuration write must remain successful even if a
      // concurrent replacement makes this optional feature unavailable.
    }
  };
  const read = () => {
    try {
      if (!current) throw new Error();
      const config = snapshot(configPath);
      const key = snapshot(keyPath);
      if (
        config.identity !== current.config.identity ||
        key.identity !== current.key.identity ||
        !config.bytes.equals(current.config.bytes) ||
        !key.bytes.equals(current.key.bytes)
      )
        throw new Error();
      return current.revision;
    } catch {
      invalidate();
      throw new Error('Computer connection revision unavailable');
    }
  };
  return { record, read, invalidate };
}
