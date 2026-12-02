import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, test, vi } from 'vitest';
import {
  DEFAULT_OFFLOAD_MAX_BYTES,
  DEFAULT_OFFLOAD_MAX_LINES,
  READ_TOOL_OUTPUT_TOOL_NAME,
  SessionToolOutputStore,
  deriveOffloadId,
  parseOffloadTag,
  sanitizeSessionStoreKey,
} from '../src/context-engineering/tool-output-offload.js';
import {
  SessionToolOutputStore as ContainerSessionToolOutputStore,
  deriveOffloadId as deriveContainerOffloadId,
  parseOffloadTag as parseContainerOffloadTag,
} from '../container/agent-runner/src/context-engineering/tool-output-offload.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'context-tool-offload-'));
afterAll(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('Phase 3 L0: large tool output offloading', () => {
  test('passes small outputs through untouched and offloads over byte or line threshold', () => {
    const store = new SessionToolOutputStore({
      storeDir: path.join(root, 'sess-basic'),
      sessionId: 'sess-basic',
    });

    const small = 'line1\nline2\nline3';
    expect(
      store.maybeOffloadText({
        toolName: 'bash',
        callId: 'call-small',
        text: small,
      }),
    ).toEqual({ offloaded: false });

    const manyLines = Array.from({ length: DEFAULT_OFFLOAD_MAX_LINES + 20 }, (_, i) => `row-${i + 1}`).join('\n');
    const offloadedByLines = store.maybeOffloadText({
      toolName: 'grep',
      callId: 'call-lines',
      text: manyLines,
    });
    expect(offloadedByLines.offloaded).toBe(true);
    if (!offloadedByLines.offloaded) throw new Error('expected line offload');
    expect(offloadedByLines.previewText).toContain('<tool_output_offload');
    expect(offloadedByLines.previewText).toContain('row-1');
    expect(offloadedByLines.previewText).toContain(`row-${DEFAULT_OFFLOAD_MAX_LINES + 20}`);

    const largeBytes = Array.from(
      { length: 420 },
      (_, i) => `log line ${i + 1}: ${'x'.repeat(90)}`,
    ).join('\n');
    expect(Buffer.byteLength(largeBytes, 'utf8')).toBeGreaterThan(
      DEFAULT_OFFLOAD_MAX_BYTES * 3,
    );
    const offloadedByBytes = store.maybeOffloadText({
      toolName: 'bash',
      callId: 'call-large',
      text: largeBytes,
    });
    expect(offloadedByBytes.offloaded).toBe(true);
    if (!offloadedByBytes.offloaded) throw new Error('expected byte offload');

    const previewBytes = Buffer.byteLength(offloadedByBytes.previewText, 'utf8');
    const reductionRatio =
      1 - previewBytes / Buffer.byteLength(largeBytes, 'utf8');
    expect(reductionRatio).toBeGreaterThan(0.75);
  });

  test('supports paginated line reads and case-insensitive keyword queries via read_tool_output', () => {
    const store = new SessionToolOutputStore({
      storeDir: path.join(root, 'sess-read'),
      sessionId: 'sess-read',
    });
    const lines = Array.from({ length: 320 }, (_, i) =>
      i === 174
        ? `line-${i + 1}: CRITICAL_MARKER alpha=42 detail=${'z'.repeat(40)}`
        : `line-${i + 1}: routine output payload ${'a'.repeat(45)}`,
    );
    const res = store.maybeOffloadText({
      toolName: 'read_workspace_file',
      callId: 'call-page',
      text: lines.join('\n'),
    });
    expect(res.offloaded).toBe(true);
    if (!res.offloaded) throw new Error('expected offload');

    const slice = store.readOffload({
      offloadId: res.offloadId,
      offsetLines: 170,
      limitLines: 10,
    });
    expect(slice.startLine).toBe(170);
    expect(slice.endLine).toBe(179);
    expect(slice.hasMore).toBe(true);
    expect(slice.content).toContain('175: line-175: CRITICAL_MARKER alpha=42');

    const searched = store.readOffload({
      offloadId: res.offloadId,
      query: 'critical_marker',
      limitLines: 5,
    });
    expect(searched.matchCount).toBe(1);
    expect(searched.content).toContain('175: line-175: CRITICAL_MARKER');
  });

  test('never recursively offloads read_tool_output and is idempotent on replay', () => {
    const store = new SessionToolOutputStore({
      storeDir: path.join(root, 'sess-idem'),
      sessionId: 'sess-idem',
    });
    const big = 'y'.repeat(DEFAULT_OFFLOAD_MAX_BYTES + 4_000);
    expect(
      store.maybeOffloadText({
        toolName: READ_TOOL_OUTPUT_TOOL_NAME,
        callId: 'call-rec',
        text: big,
      }),
    ).toEqual({ offloaded: false });

    const first = store.maybeOffloadText({
      toolName: 'bash',
      callId: 'call-replay',
      text: big,
    });
    const second = store.maybeOffloadText({
      toolName: 'bash',
      callId: 'call-replay',
      text: big,
    });
    expect(first.offloaded && second.offloaded).toBe(true);
    if (first.offloaded && second.offloaded) {
      expect(first.offloadId).toBe(second.offloadId);
      expect(first.previewText).toBe(second.previewText);
      expect(store.listOffloads()).toHaveLength(1);
    }
  });

  test('enforces path-traversal rejection, symlink rejection, session isolation, and FIFO quotas', () => {
    const storeA = new SessionToolOutputStore({
      storeDir: path.join(root, 'iso-a'),
      sessionId: 'iso-a',
      maxFiles: 2,
    });
    const storeB = new SessionToolOutputStore({
      storeDir: path.join(root, 'iso-b'),
      sessionId: 'iso-b',
    });

    const out1 = storeA.maybeOffloadText({
      toolName: 'bash',
      callId: 'c1',
      text: '1\n'.repeat(300),
    });
    const out2 = storeA.maybeOffloadText({
      toolName: 'bash',
      callId: 'c2',
      text: '2\n'.repeat(300),
    });
    const out3 = storeA.maybeOffloadText({
      toolName: 'bash',
      callId: 'c3',
      text: '3\n'.repeat(300),
    });
    expect(out1.offloaded && out2.offloaded && out3.offloaded).toBe(true);
    if (!out1.offloaded || !out3.offloaded) throw new Error('expected offloads');

    // Quota maxFiles=2 evicted oldest (out1)
    expect(storeA.listOffloads().map((item) => item.id)).not.toContain(
      out1.offloadId,
    );
    expect(() => storeA.readOffload({ offloadId: out1.offloadId })).toThrow();

    // Cross-session isolation + traversal rejection
    expect(() => storeB.readOffload({ offloadId: out3.offloadId })).toThrow();
    expect(() =>
      storeA.readOffload({ offloadId: '../outside_secret' }),
    ).toThrow(/Invalid offload_id/);
    expect(() =>
      storeA.readOffload({ offloadId: 'off_1234/../../etc' }),
    ).toThrow(/Invalid offload_id/);
    expect(sanitizeSessionStoreKey('../weird:id')).toMatch(/^sess_[a-f0-9]+$/);

    // Symlink rejection via lstatSync spy (safe inside Windows sandbox)
    const origLstat = fs.lstatSync;
    const spy = vi.spyOn(fs, 'lstatSync').mockImplementation(((p: fs.PathLike) => {
      if (String(p).endsWith(`${out3.offloadId}.txt`)) {
        return {
          isSymbolicLink: () => true,
          isFile: () => false,
          isDirectory: () => false,
        } as unknown as fs.Stats;
      }
      return origLstat(p);
    }) as typeof fs.lstatSync);
    try {
      expect(() => storeA.readOffload({ offloadId: out3.offloadId })).toThrow(
        /Unsafe non-regular offload file/,
      );
    } finally {
      spy.mockRestore();
    }
  });

  test('host and container tool-output-offload modules maintain exact protocol parity', () => {
    const hostStore = new SessionToolOutputStore({
      storeDir: path.join(root, 'parity-host'),
      sessionId: 'parity-sess',
    });
    const containerStore = new ContainerSessionToolOutputStore({
      storeDir: path.join(root, 'parity-container'),
      sessionId: 'parity-sess',
    });
    const text = Array.from(
      { length: 280 },
      (_, i) => `parity line ${i + 1}: payload-${i}`,
    ).join('\n');

    expect(
      deriveOffloadId({
        sessionId: 'parity-sess',
        callId: 'c-parity',
        toolName: 'bash',
        content: text,
      }),
    ).toBe(
      deriveContainerOffloadId({
        sessionId: 'parity-sess',
        callId: 'c-parity',
        toolName: 'bash',
        content: text,
      }),
    );

    const hostRes = hostStore.maybeOffloadText({
      toolName: 'bash',
      callId: 'c-parity',
      text,
    });
    const containerRes = containerStore.maybeOffloadText({
      toolName: 'bash',
      callId: 'c-parity',
      text,
    });
    expect(hostRes.offloaded && containerRes.offloaded).toBe(true);
    if (hostRes.offloaded && containerRes.offloaded) {
      expect(hostRes.previewText).toBe(containerRes.previewText);
      expect(parseOffloadTag(hostRes.previewText)).toEqual(
        parseContainerOffloadTag(containerRes.previewText),
      );
    }
  });
});
