import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

export const DEFAULT_OFFLOAD_MAX_BYTES = 12_288;
export const DEFAULT_OFFLOAD_MAX_LINES = 250;
export const DEFAULT_PREVIEW_HEAD_LINES = 40;
export const DEFAULT_PREVIEW_TAIL_LINES = 20;
export const DEFAULT_PREVIEW_MAX_BYTES = 4_096;
export const MAX_STORED_OFFLOAD_BYTES = 2 * 1024 * 1024;
export const MAX_SESSION_OFFLOAD_FILES = 64;
export const MAX_SESSION_OFFLOAD_TOTAL_BYTES = 16 * 1024 * 1024;
export const READ_TOOL_OUTPUT_TOOL_NAME = 'read_tool_output';
export const READ_TOOL_OUTPUT_MAX_RETURN_BYTES = 10_240;

const OFFLOAD_ID_PATTERN = /^[a-z0-9_-]{8,64}$/;
const PREVIEW_LINE_MAX_CHARS = 320;

export interface OffloadMetadata {
  id: string;
  toolName: string;
  callId?: string;
  totalBytes: number;
  storedBytes: number;
  totalLines: number;
  createdAt: number;
  sha256: string;
  truncatedAtStoreCap: boolean;
}

export interface MaybeOffloadInput {
  toolName: string;
  callId?: string;
  text: string;
  isError?: boolean;
  thresholdBytes?: number;
  thresholdLines?: number;
}

export type MaybeOffloadResult =
  | { offloaded: false }
  | {
      offloaded: true;
      offloadId: string;
      previewText: string;
      metadata: OffloadMetadata;
    };

export interface ReadOffloadInput {
  offloadId: string;
  offsetLines?: number;
  limitLines?: number;
  query?: string;
  maxBytes?: number;
}

export interface ReadOffloadResult {
  offloadId: string;
  toolName: string;
  totalLines: number;
  totalBytes: number;
  startLine: number;
  endLine: number;
  hasMore: boolean;
  truncatedByBytes: boolean;
  matchCount?: number;
  content: string;
}

export interface ParsedOffloadTag {
  id: string;
  tool?: string;
  bytes?: number;
  lines?: number;
}

export interface SessionToolOutputStoreOptions {
  storeDir: string;
  sessionId: string;
  maxStoredBytes?: number;
  maxFiles?: number;
  maxTotalBytes?: number;
}

function escapeAttr(value: string): string {
  return value.replace(/[^a-zA-Z0-9._:-]/g, '_');
}

function countLines(text: string): number {
  if (text.length === 0) return 0;
  let lines = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) lines++;
  }
  return lines;
}

function clipPreviewLine(line: string, maxChars = PREVIEW_LINE_MAX_CHARS): string {
  if (line.length <= maxChars) return line;
  return `${line.slice(0, maxChars)}… [+${line.length - maxChars} chars]`;
}

function sliceUtf8ToBytes(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.byteLength <= maxBytes) return text;
  let end = maxBytes;
  // Walk back past UTF-8 continuation bytes (10xxxxxx) so we never split a multi-byte char.
  while (end > 0 && (buf[end]! & 0b1100_0000) === 0b1000_0000) {
    end--;
  }
  return buf.subarray(0, end).toString('utf8');
}

function renderOffloadPreview(
  offloadId: string,
  toolName: string,
  text: string,
  totalBytes: number,
  totalLines: number,
): string {
  const lines = text.split('\n');
  const headBudget = Math.floor(DEFAULT_PREVIEW_MAX_BYTES * 0.55);
  const tailBudget = Math.floor(DEFAULT_PREVIEW_MAX_BYTES * 0.35);

  const headPicked: string[] = [];
  let headBytes = 0;
  const maxHead = Math.min(DEFAULT_PREVIEW_HEAD_LINES, lines.length);
  for (let i = 0; i < maxHead; i++) {
    const candidate = clipPreviewLine(lines[i] ?? '');
    const candBytes = Buffer.byteLength(candidate, 'utf8') + 1;
    if (headPicked.length > 0 && headBytes + candBytes > headBudget) break;
    headPicked.push(candidate);
    headBytes += candBytes;
  }

  const tailPicked: string[] = [];
  let tailBytes = 0;
  const remainingStart = headPicked.length;
  const minTailIndex = Math.max(
    remainingStart,
    lines.length - DEFAULT_PREVIEW_TAIL_LINES,
  );
  for (let i = lines.length - 1; i >= minTailIndex; i--) {
    const candidate = clipPreviewLine(lines[i] ?? '');
    const candBytes = Buffer.byteLength(candidate, 'utf8') + 1;
    if (tailPicked.length > 0 && tailBytes + candBytes > tailBudget) break;
    tailPicked.unshift(candidate);
    tailBytes += candBytes;
  }

  const tailStartIdx = lines.length - tailPicked.length;
  const omittedLines = Math.max(0, tailStartIdx - headPicked.length);
  const keptTextBytes =
    Buffer.byteLength(headPicked.join('\n'), 'utf8') +
    Buffer.byteLength(tailPicked.join('\n'), 'utf8');
  const omittedBytes = Math.max(0, totalBytes - keptTextBytes);

  const parts: string[] = [
    `<tool_output_offload id="${offloadId}" tool="${escapeAttr(toolName)}" bytes="${totalBytes}" lines="${totalLines}" preview_lines="${headPicked.length}+${tailPicked.length}">`,
    '[Tool output exceeded inline context budget and was offloaded to session storage.]',
    `[Head (lines 1-${headPicked.length}):]`,
    headPicked.join('\n'),
  ];

  if (omittedLines > 0 || omittedBytes > 0) {
    parts.push(`[... ${omittedLines} lines / ${omittedBytes} bytes omitted ...]`);
  }
  if (tailPicked.length > 0) {
    parts.push(
      `[Tail (lines ${tailStartIdx + 1}-${lines.length}):]`,
      tailPicked.join('\n'),
    );
  }
  const resumeLine = Math.min(totalLines, headPicked.length + 1);
  parts.push(
    `[Use ${READ_TOOL_OUTPUT_TOOL_NAME}(offload_id="${offloadId}", offset_lines=${resumeLine}, limit_lines=120) or ${READ_TOOL_OUTPUT_TOOL_NAME}(offload_id="${offloadId}", query="...") to inspect full output.]`,
    '</tool_output_offload>',
  );
  return parts.join('\n');
}

/**
 * Derive a deterministic, path-safe offload identifier so crash replays on
 * the same Durable tool attempt reuse the exact same artifact ID.
 */
export function deriveOffloadId(input: {
  sessionId: string;
  callId?: string;
  toolName: string;
  content: string;
}): string {
  const hash = createHash('sha256')
    .update(
      `${input.sessionId}\0${input.callId ?? ''}\0${input.toolName}\0${input.content}`,
      'utf8',
    )
    .digest('hex')
    .slice(0, 16);
  return `off_${hash}`;
}

/** Parse `<tool_output_offload ...>` attributes from a tool result text block. */
export function parseOffloadTag(text: string): ParsedOffloadTag | null {
  const match = text.match(/<tool_output_offload\s+([^>]+)>/);
  if (!match) return null;
  const attrs = match[1] ?? '';
  const idMatch = attrs.match(/\bid="([^"]+)"/);
  const id = idMatch?.[1];
  if (!id || !OFFLOAD_ID_PATTERN.test(id)) return null;
  const toolMatch = attrs.match(/\btool="([^"]+)"/);
  const bytesMatch = attrs.match(/\bbytes="(\d+)"/);
  const linesMatch = attrs.match(/\blines="(\d+)"/);
  return {
    id,
    ...(toolMatch?.[1] ? { tool: toolMatch[1] } : {}),
    ...(bytesMatch?.[1] ? { bytes: Number(bytesMatch[1]) } : {}),
    ...(linesMatch?.[1] ? { lines: Number(linesMatch[1]) } : {}),
  };
}

/** Convert an arbitrary sessionId into a safe single directory component. */
export function sanitizeSessionStoreKey(sessionId: string): string {
  const trimmed = sessionId.trim();
  if (/^[a-zA-Z0-9._-]{1,96}$/.test(trimmed) && trimmed !== '.' && trimmed !== '..') {
    return trimmed;
  }
  const digest = createHash('sha256').update(sessionId, 'utf8').digest('hex').slice(0, 24);
  return `sess_${digest}`;
}

/**
 * Session-scoped filesystem store for offloaded large tool outputs.
 * Enforces ID validation, symlink rejection (`lstatSync`), `realpath` root
 * containment, atomic writes, and FIFO per-session quotas.
 */
export class SessionToolOutputStore {
  readonly storeDir: string;
  readonly sessionId: string;
  private readonly maxStoredBytes: number;
  private readonly maxFiles: number;
  private readonly maxTotalBytes: number;

  constructor(options: SessionToolOutputStoreOptions) {
    this.storeDir = path.resolve(options.storeDir);
    this.sessionId = options.sessionId;
    this.maxStoredBytes = options.maxStoredBytes ?? MAX_STORED_OFFLOAD_BYTES;
    this.maxFiles = options.maxFiles ?? MAX_SESSION_OFFLOAD_FILES;
    this.maxTotalBytes = options.maxTotalBytes ?? MAX_SESSION_OFFLOAD_TOTAL_BYTES;
  }

  private assertSafeId(offloadId: string): string {
    if (!OFFLOAD_ID_PATTERN.test(offloadId)) {
      throw new Error(`Invalid offload_id format: ${offloadId}`);
    }
    return offloadId;
  }

  private ensureSafeRoot(createIfMissing: boolean): string {
    if (!fs.existsSync(this.storeDir)) {
      if (!createIfMissing) {
        throw new Error('Tool output offload store does not exist');
      }
      fs.mkdirSync(this.storeDir, { recursive: true, mode: 0o700 });
    }
    const stat = fs.lstatSync(this.storeDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error('Tool output offload root must be a regular directory');
    }
    return fs.realpathSync(this.storeDir);
  }

  private resolveSafeTarget(
    realRoot: string,
    filename: string,
    mustExist: boolean,
  ): string {
    const candidate = path.join(realRoot, filename);
    if (fs.existsSync(candidate)) {
      const stat = fs.lstatSync(candidate);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new Error(`Unsafe non-regular offload file: ${filename}`);
      }
      const realTarget = fs.realpathSync(candidate);
      if (!realTarget.startsWith(realRoot + path.sep)) {
        throw new Error(`Offload file escapes store root: ${filename}`);
      }
      return realTarget;
    }
    if (mustExist) {
      throw new Error(`Offloaded output not found: ${filename}`);
    }
    return candidate;
  }

  private writeAtomic(realRoot: string, filename: string, data: string): void {
    const target = this.resolveSafeTarget(realRoot, filename, false);
    const tmp = path.join(realRoot, `.tmp-${process.pid}-${randomUUID()}`);
    fs.writeFileSync(tmp, data, { encoding: 'utf8', mode: 0o600 });
    try {
      fs.chmodSync(tmp, 0o600);
    } catch {
      // Best-effort on filesystems without POSIX mode bits.
    }
    fs.renameSync(tmp, target);
  }

  private enforceQuota(realRoot: string): void {
    const records: Array<{ metaPath: string; txtPath: string; createdAt: number; bytes: number }> = [];
    for (const entry of fs.readdirSync(realRoot)) {
      if (!entry.endsWith('.meta.json')) continue;
      const id = entry.slice(0, -'.meta.json'.length);
      if (!OFFLOAD_ID_PATTERN.test(id)) continue;
      const metaPath = path.join(realRoot, entry);
      try {
        const metaStat = fs.lstatSync(metaPath);
        if (metaStat.isSymbolicLink() || !metaStat.isFile()) continue;
        const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Partial<OffloadMetadata>;
        const txtPath = path.join(realRoot, `${id}.txt`);
        const txtSize = fs.existsSync(txtPath) ? fs.lstatSync(txtPath).size : 0;
        records.push({
          metaPath,
          txtPath,
          createdAt: typeof parsed.createdAt === 'number' ? parsed.createdAt : metaStat.mtimeMs,
          bytes: txtSize,
        });
      } catch {
        // Ignore corrupt metadata during quota sweep.
      }
    }

    records.sort((a, b) => a.createdAt - b.createdAt);
    let totalBytes = records.reduce((sum, r) => sum + r.bytes, 0);
    while (
      records.length > this.maxFiles ||
      (totalBytes > this.maxTotalBytes && records.length > 1)
    ) {
      const oldest = records.shift();
      if (!oldest) break;
      totalBytes -= oldest.bytes;
      try {
        if (fs.existsSync(oldest.txtPath)) fs.unlinkSync(oldest.txtPath);
      } catch {
        // Best-effort cleanup.
      }
      try {
        if (fs.existsSync(oldest.metaPath)) fs.unlinkSync(oldest.metaPath);
      } catch {
        // Best-effort cleanup.
      }
    }
  }

  /** Offload tool output text if it exceeds byte or line thresholds. */
  maybeOffloadText(input: MaybeOffloadInput): MaybeOffloadResult {
    if (input.toolName === READ_TOOL_OUTPUT_TOOL_NAME) {
      return { offloaded: false };
    }
    const thresholdBytes = input.thresholdBytes ?? DEFAULT_OFFLOAD_MAX_BYTES;
    const thresholdLines = input.thresholdLines ?? DEFAULT_OFFLOAD_MAX_LINES;
    const totalBytes = Buffer.byteLength(input.text, 'utf8');
    const totalLines = countLines(input.text);
    if (totalBytes <= thresholdBytes && totalLines <= thresholdLines) {
      return { offloaded: false };
    }

    const offloadId = deriveOffloadId({
      sessionId: this.sessionId,
      callId: input.callId,
      toolName: input.toolName,
      content: input.text,
    });
    const realRoot = this.ensureSafeRoot(true);
    const txtFilename = `${offloadId}.txt`;
    const metaFilename = `${offloadId}.meta.json`;

    let storedText = input.text;
    let truncatedAtStoreCap = false;
    if (totalBytes > this.maxStoredBytes) {
      storedText = `${sliceUtf8ToBytes(input.text, this.maxStoredBytes - 128)}\n\n[... stored output capped at ${this.maxStoredBytes} bytes ...]`;
      truncatedAtStoreCap = true;
    }
    const storedBytes = Buffer.byteLength(storedText, 'utf8');
    const sha256 = createHash('sha256').update(input.text, 'utf8').digest('hex');

    const txtExists = fs.existsSync(path.join(realRoot, txtFilename));
    const metaExists = fs.existsSync(path.join(realRoot, metaFilename));
    let metadata: OffloadMetadata;

    if (txtExists && metaExists) {
      // Idempotent replay: verify regular non-symlink files and reuse metadata.
      this.resolveSafeTarget(realRoot, txtFilename, true);
      const safeMeta = this.resolveSafeTarget(realRoot, metaFilename, true);
      metadata = JSON.parse(fs.readFileSync(safeMeta, 'utf8')) as OffloadMetadata;
    } else {
      metadata = {
        id: offloadId,
        toolName: input.toolName,
        ...(input.callId ? { callId: input.callId } : {}),
        totalBytes,
        storedBytes,
        totalLines,
        createdAt: Date.now(),
        sha256,
        truncatedAtStoreCap,
      };
      this.writeAtomic(realRoot, txtFilename, storedText);
      this.writeAtomic(realRoot, metaFilename, JSON.stringify(metadata, null, 2));
      this.enforceQuota(realRoot);
    }

    const previewText = renderOffloadPreview(
      offloadId,
      input.toolName,
      input.text,
      totalBytes,
      totalLines,
    );

    return {
      offloaded: true,
      offloadId,
      previewText,
      metadata,
    };
  }

  /** Read a bounded line range or case-insensitive query slice from an offload. */
  readOffload(input: ReadOffloadInput): ReadOffloadResult {
    const id = this.assertSafeId(input.offloadId);
    const realRoot = this.ensureSafeRoot(false);
    const txtPath = this.resolveSafeTarget(realRoot, `${id}.txt`, true);
    const metaPath = this.resolveSafeTarget(realRoot, `${id}.meta.json`, true);

    const metadata = JSON.parse(
      fs.readFileSync(metaPath, 'utf8'),
    ) as OffloadMetadata;
    const raw = fs.readFileSync(txtPath, 'utf8');
    const lines = raw.split('\n');
    const totalLines = lines.length;
    const maxBytes = Math.min(
      Math.max(512, input.maxBytes ?? READ_TOOL_OUTPUT_MAX_RETURN_BYTES),
      READ_TOOL_OUTPUT_MAX_RETURN_BYTES,
    );
    const limit = Math.min(Math.max(1, Math.floor(input.limitLines ?? 120)), 300);

    const query = input.query?.trim().slice(0, 200);
    if (query) {
      const needle = query.toLowerCase();
      const matchedIndices: number[] = [];
      for (let i = 0; i < lines.length; i++) {
        if ((lines[i] ?? '').toLowerCase().includes(needle)) {
          matchedIndices.push(i);
        }
      }
      const offsetMatches = Math.max(0, Math.floor((input.offsetLines ?? 1) - 1));
      const outLines: string[] = [];
      let bytes = 0;
      let truncatedByBytes = false;
      for (
        let i = offsetMatches;
        i < matchedIndices.length && outLines.length < limit;
        i++
      ) {
        const lineIdx = matchedIndices[i]!;
        const formatted = `${lineIdx + 1}: ${lines[lineIdx] ?? ''}`;
        const lineBytes = Buffer.byteLength(formatted, 'utf8') + 1;
        if (outLines.length > 0 && bytes + lineBytes > maxBytes) {
          truncatedByBytes = true;
          break;
        }
        if (lineBytes > maxBytes) {
          outLines.push(`${sliceUtf8ToBytes(formatted, maxBytes - 16)}…`);
          truncatedByBytes = true;
          break;
        }
        outLines.push(formatted);
        bytes += lineBytes;
      }
      return {
        offloadId: id,
        toolName: metadata.toolName,
        totalLines: metadata.totalLines,
        totalBytes: metadata.totalBytes,
        startLine: offsetMatches + 1,
        endLine: offsetMatches + outLines.length,
        hasMore: offsetMatches + outLines.length < matchedIndices.length,
        truncatedByBytes,
        matchCount: matchedIndices.length,
        content: outLines.join('\n'),
      };
    }

    const startLine = Math.min(
      Math.max(1, Math.floor(input.offsetLines ?? 1)),
      Math.max(1, totalLines),
    );
    const outLines: string[] = [];
    let bytes = 0;
    let truncatedByBytes = false;
    for (
      let i = startLine - 1;
      i < lines.length && outLines.length < limit;
      i++
    ) {
      const line = lines[i] ?? '';
      const formatted = `${i + 1}: ${line}`;
      const lineBytes = Buffer.byteLength(formatted, 'utf8') + 1;
      if (outLines.length > 0 && bytes + lineBytes > maxBytes) {
        truncatedByBytes = true;
        break;
      }
      if (lineBytes > maxBytes) {
        outLines.push(`${sliceUtf8ToBytes(formatted, maxBytes - 16)}…`);
        truncatedByBytes = true;
        break;
      }
      outLines.push(formatted);
      bytes += lineBytes;
    }

    const endLine = startLine + Math.max(0, outLines.length - 1);
    return {
      offloadId: id,
      toolName: metadata.toolName,
      totalLines: metadata.totalLines,
      totalBytes: metadata.totalBytes,
      startLine,
      endLine: outLines.length === 0 ? startLine - 1 : endLine,
      hasMore: startLine - 1 + outLines.length < totalLines,
      truncatedByBytes,
      content: outLines.join('\n'),
    };
  }

  /** List stored offloads for the current session, newest first. */
  listOffloads(): OffloadMetadata[] {
    if (!fs.existsSync(this.storeDir)) return [];
    const realRoot = this.ensureSafeRoot(false);
    const items: OffloadMetadata[] = [];
    for (const entry of fs.readdirSync(realRoot)) {
      if (!entry.endsWith('.meta.json')) continue;
      const id = entry.slice(0, -'.meta.json'.length);
      if (!OFFLOAD_ID_PATTERN.test(id)) continue;
      try {
        const metaPath = this.resolveSafeTarget(realRoot, entry, true);
        items.push(JSON.parse(fs.readFileSync(metaPath, 'utf8')) as OffloadMetadata);
      } catch {
        // Ignore broken metadata files.
      }
    }
    items.sort((a, b) => b.createdAt - a.createdAt);
    return items;
  }
}
