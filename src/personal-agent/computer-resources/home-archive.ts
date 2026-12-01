/** Bounded POSIX ustar transport for a *quiesced* managed Home. Archives are
 * parsed in memory, never extracted by tar or interpreted as host paths. PAX,
 * GNU extensions, links, devices, compression and non-UTF-8 names fail closed. */
export type ArchiveFile = { path: string; data: Buffer };
const block = 512;
const maxFiles = 64;
const maxBytes = 128 * 1024;
const maxArchive = 512 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: true });

function wellFormed(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const unit = value.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) return false;
  }
  return true;
}

function safePath(value: string): string {
  if (
    !value ||
    value.length > 2048 ||
    !wellFormed(value) ||
    value !== value.normalize('NFC') ||
    value.startsWith('/') ||
    /[\\:\x00-\x1f\x7f]/.test(value)
  )
    throw new Error('Invalid Home archive path');
  if (
    !value
      .split('/')
      .every(
        (part) =>
          part &&
          part !== '.' &&
          part !== '..' &&
          !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(part),
      )
  )
    throw new Error('Invalid Home archive path');
  return value;
}
function rootName(root: string): string {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(root))
    throw new Error('Invalid Home archive root');
  return root;
}
function validate(
  files: readonly ArchiveFile[],
  explicitDirectories: readonly string[] = [],
) {
  if (!Array.isArray(files) || files.length > maxFiles)
    throw new Error('Home archive file limit');
  const seen = new Set<string>();
  let total = 0;
  const out = files
    .map((file) => {
      const name = safePath(file.path),
        key = name.toLowerCase();
      if (seen.has(key) || !Buffer.isBuffer(file.data))
        throw new Error('Invalid Home archive file');
      seen.add(key);
      total += file.data.length;
      if (total > maxBytes) throw new Error('Home archive byte limit');
      return { path: name, data: Buffer.from(file.data) };
    })
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  // One canonical spelling is required for every parent, including parents
  // implied by files and explicit directory headers, on both decode and encode.
  const directories = new Map<string, string>();
  const addParents = (name: string, includeSelf: boolean) => {
    const parts = safePath(name).split('/');
    const limit = includeSelf ? parts.length : parts.length - 1;
    for (let i = 1; i <= limit; i++) {
      const dir = parts.slice(0, i).join('/'),
        key = dir.toLowerCase();
      if (seen.has(key)) throw new Error('Home archive path conflict');
      const prior = directories.get(key);
      if (prior && prior !== dir)
        throw new Error('Home archive directory collision');
      directories.set(key, dir);
      if (directories.size > 128)
        throw new Error('Home archive directory limit');
    }
  };
  for (const file of out) addParents(file.path, false);
  for (const dir of explicitDirectories) addParents(dir, true);
  const dirs = [...directories.values()].sort(
    (a, b) =>
      a.split('/').length - b.split('/').length || (a < b ? -1 : a > b ? 1 : 0),
  );
  return { files: out, directories: dirs };
}
function text(field: Buffer): string {
  const zero = field.indexOf(0);
  const value = zero < 0 ? field : field.subarray(0, zero);
  if (zero >= 0 && field.subarray(zero).some((byte) => byte !== 0))
    throw new Error('Invalid Home archive text');
  try {
    return decoder.decode(value);
  } catch {
    throw new Error('Invalid Home archive text');
  }
}
function number(field: Buffer): number {
  const raw = field.toString('latin1');
  if (!/^[ 0-7]*\0?[ \0]*$/.test(raw))
    throw new Error('Invalid Home archive number');
  const value = raw.split('\0')[0].trim();
  if (!/^[0-7]+$/.test(value)) throw new Error('Invalid Home archive number');
  const result = Number.parseInt(value, 8);
  if (!Number.isSafeInteger(result))
    throw new Error('Invalid Home archive number');
  return result;
}
function splitName(name: string) {
  if (Buffer.byteLength(name) <= 100) return { name, prefix: '' };
  for (let i = name.lastIndexOf('/'); i > 0; i = name.lastIndexOf('/', i - 1)) {
    const prefix = name.slice(0, i),
      base = name.slice(i + 1);
    if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(base) <= 100)
      return { name: base, prefix };
  }
  throw new Error('Home archive path too long');
}
function octal(header: Buffer, offset: number, width: number, value: number) {
  const raw = value.toString(8).padStart(width - 1, '0');
  if (raw.length >= width) throw new Error('Home archive number too large');
  header.write(raw, offset, width - 1, 'ascii');
}
function header(
  name: string,
  size: number,
  directory: boolean,
  ownership: { uid: number; gid: number },
): Buffer {
  const fields = splitName(name),
    out = Buffer.alloc(block);
  out.write(fields.name, 0, 100, 'utf8');
  out.write(fields.prefix, 345, 155, 'utf8');
  octal(out, 100, 8, directory ? 0o700 : 0o600);
  octal(out, 108, 8, ownership.uid);
  octal(out, 116, 8, ownership.gid);
  octal(out, 124, 12, size);
  octal(out, 136, 12, 0);
  out.fill(0x20, 148, 156);
  out[156] = directory ? 0x35 : 0x30;
  out.write('ustar\0', 257, 6, 'ascii');
  out.write('00', 263, 2, 'ascii');
  const sum = out.reduce((acc, byte) => acc + byte, 0);
  out.write(sum.toString(8).padStart(6, '0'), 148, 6, 'ascii');
  out[154] = 0;
  out[155] = 0x20;
  return out;
}

/** Encode only regular-file bytes. The caller must restore into a fresh isolated
 * target and publish it only after successful extraction and authority recheck. */
export function encodeHomeArchive(
  files: readonly ArchiveFile[],
  root = 'home',
  ownership: { uid: number; gid: number } = { uid: 0, gid: 0 },
): Buffer {
  root = rootName(root);
  if (
    ![ownership.uid, ownership.gid].every(
      (value) =>
        Number.isSafeInteger(value) && value >= 0 && value <= 0o7777777,
    )
  )
    throw new Error('Invalid Home archive ownership');
  const { files: entries, directories: dirs } = validate(files);
  const chunks: Buffer[] = [header(root, 0, true, ownership)];
  for (const dir of dirs)
    chunks.push(header(`${root}/${dir}`, 0, true, ownership));
  for (const file of entries) {
    chunks.push(
      header(`${root}/${file.path}`, file.data.length, false, ownership),
      file.data,
    );
    const padding = (block - (file.data.length % block)) % block;
    if (padding) chunks.push(Buffer.alloc(padding));
  }
  chunks.push(Buffer.alloc(block * 2));
  const archive = Buffer.concat(chunks);
  if (archive.length > maxArchive) throw new Error('Home archive size limit');
  return archive;
}

/** Parse a bounded uncompressed ustar archive from a fenced/quiesced resource.
 * The caller must cap the incoming stream *before* buffering it. */
export function decodeHomeArchive(
  archive: Buffer,
  root = 'home',
): ArchiveFile[] {
  root = rootName(root);
  if (
    !Buffer.isBuffer(archive) ||
    archive.length > maxArchive ||
    archive.length % block !== 0
  )
    throw new Error('Invalid Home archive size');
  const files: ArchiveFile[] = [],
    dirs = new Map<string, string>();
  let offset = 0,
    terminated = false,
    count = 0,
    totalBytes = 0;
  while (offset + block <= archive.length) {
    const h = archive.subarray(offset, offset + block);
    offset += block;
    if (h.every((byte) => byte === 0)) {
      if (
        offset + block > archive.length ||
        !archive.subarray(offset).every((byte) => byte === 0)
      )
        throw new Error('Invalid Home archive terminator');
      terminated = true;
      break;
    }
    if (++count > 256) throw new Error('Home archive entry limit');
    const expected = number(h.subarray(148, 156));
    let sum = 0;
    for (let i = 0; i < block; i++) sum += i >= 148 && i < 156 ? 0x20 : h[i];
    if (sum !== expected) throw new Error('Invalid Home archive checksum');
    if (
      !h.subarray(257, 263).equals(Buffer.from('ustar\0', 'ascii')) ||
      !h.subarray(263, 265).equals(Buffer.from('00', 'ascii'))
    )
      throw new Error('Unsupported Home archive format');
    const type = h[156],
      size = number(h.subarray(124, 136));
    if (type !== 0 && type !== 0x30 && type !== 0x35)
      throw new Error('Unsupported Home archive entry');
    if (type === 0x35 && size !== 0)
      throw new Error('Invalid Home archive directory');
    const prefix = text(h.subarray(345, 500));
    let name = text(h.subarray(0, 100));
    if (prefix) name = `${prefix}/${name}`;
    if (type === 0x35 && name.endsWith('/')) name = name.slice(0, -1);
    safePath(name);
    if (name === root && type === 0x35) continue;
    if (!name.startsWith(`${root}/`))
      throw new Error('Home archive root mismatch');
    const relative = safePath(name.slice(root.length + 1));
    const padded = Math.ceil(size / block) * block;
    if (size > maxBytes || offset + padded > archive.length)
      throw new Error('Invalid Home archive entry size');
    if (type === 0x35) {
      const dir = relative.toLowerCase();
      if (dirs.has(dir)) throw new Error('Duplicate Home archive directory');
      dirs.set(dir, relative);
    } else {
      if (files.length >= maxFiles) throw new Error('Home archive file limit');
      totalBytes += size;
      if (totalBytes > maxBytes) throw new Error('Home archive byte limit');
      files.push({
        path: relative,
        data: Buffer.from(archive.subarray(offset, offset + size)),
      });
    }
    offset += padded;
  }
  if (!terminated) throw new Error('Home archive terminator missing');
  return validate(files, [...dirs.values()]).files;
}
