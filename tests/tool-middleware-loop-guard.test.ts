import { describe, expect, test } from 'vitest';
import {
  ToolLoopGuard,
  canonicalToolSignature,
} from '../src/tool-middleware/loop-guard.js';
import {
  ToolLoopGuard as ContainerToolLoopGuard,
  canonicalToolSignature as containerCanonicalToolSignature,
} from '../container/agent-runner/src/tool-middleware/loop-guard.js';

describe('Phase 4 LoopGuard: signatures, repeat warn/block, oscillation, error breakers, and turn cap', () => {
  test('canonicalToolSignature is key-order independent and matches across host and container', () => {
    const s1 = canonicalToolSignature('read_workspace_file', {
      b: 2,
      a: { y: true, x: 'hello' },
    });
    const s2 = canonicalToolSignature('read_workspace_file', {
      a: { x: 'hello', y: true },
      b: 2,
    });
    const sc = containerCanonicalToolSignature('read_workspace_file', {
      a: { x: 'hello', y: true },
      b: 2,
    });
    expect(s1).toBe(s2);
    expect(s1).toBe(sc);
  });

  test('warns on 2nd identical repeat, blocks 3rd, and allows distinct paginated read_tool_output args', () => {
    const guard = new ToolLoopGuard();

    expect(
      guard.beforeCall({
        callId: 'c1',
        toolName: 'read_workspace_file',
        args: { path: 'src/index.ts' },
      }).decision,
    ).toBe('allow');

    const second = guard.beforeCall({
      callId: 'c2',
      toolName: 'read_workspace_file',
      args: { path: 'src/index.ts' },
    });
    expect(second.decision).toBe('warn');
    expect(second.code).toBe('LOOP_REPEAT_WARNING');

    const third = guard.beforeCall({
      callId: 'c3',
      toolName: 'read_workspace_file',
      args: { path: 'src/index.ts' },
    });
    expect(third.decision).toBe('block');
    expect(third.code).toBe('LOOP_EXACT_REPEAT');

    // Different pagination offsets never trigger repeat blocking
    for (let i = 1; i <= 6; i++) {
      const page = guard.beforeCall({
        callId: `read-${i}`,
        toolName: 'read_tool_output',
        args: { offload_id: 'off_abcdef1234567890', offset_lines: i * 100 },
      });
      expect(page.decision).toBe('allow');
    }
  });

  test('detects and blocks A<->B ping-pong oscillation on 5th alternating step', () => {
    const guard = new ToolLoopGuard();

    expect(
      guard.beforeCall({ callId: 'c1', toolName: 'grep', args: { pattern: 'foo' } }).decision,
    ).toBe('allow');
    expect(
      guard.beforeCall({ callId: 'c2', toolName: 'ls', args: { path: 'src' } }).decision,
    ).toBe('allow');
    expect(
      guard.beforeCall({ callId: 'c3', toolName: 'grep', args: { pattern: 'foo' } }).decision,
    ).toBe('warn');
    expect(
      guard.beforeCall({ callId: 'c4', toolName: 'ls', args: { path: 'src' } }).decision,
    ).toBe('warn');

    const fifth = guard.beforeCall({
      callId: 'c5',
      toolName: 'grep',
      args: { pattern: 'foo' },
    });
    expect(fifth.decision).toBe('block');
    expect(fifth.code).toBe('LOOP_PING_PONG_OSCILLATION');
  });

  test('grants higher repeat budget for polling tools before blocking runaway waits', () => {
    const guard = new ToolLoopGuard({ pollToolBlockRepeat: 8 });
    for (let i = 1; i <= 7; i++) {
      const res = guard.beforeCall({
        callId: `poll-${i}`,
        toolName: 'get_subagent_result',
        args: { agent_id: 'sub-1' },
      });
      expect(res.decision).not.toBe('block');
    }
    const eighth = guard.beforeCall({
      callId: 'poll-8',
      toolName: 'get_subagent_result',
      args: { agent_id: 'sub-1' },
    });
    expect(eighth.decision).toBe('block');
    expect(eighth.code).toBe('LOOP_EXACT_REPEAT');
  });

  test('triggers per-tool and global consecutive error circuit breakers and resets on success', () => {
    const guard = new ToolLoopGuard({
      maxConsecutiveErrorsPerTool: 4,
      maxGlobalConsecutiveErrors: 6,
    });

    for (let i = 1; i <= 4; i++) {
      const res = guard.beforeCall({
        callId: `e-${i}`,
        toolName: 'bash',
        args: { command: `test-cmd-${i}` },
      });
      expect(res.decision).toBe('allow');
      guard.afterCall({ callId: `e-${i}`, toolName: 'bash', isError: true });
    }
    const fifthBash = guard.beforeCall({
      callId: 'e-5',
      toolName: 'bash',
      args: { command: 'test-cmd-5' },
    });
    expect(fifthBash.decision).toBe('block');
    expect(fifthBash.code).toBe('LOOP_TOOL_ERROR_STREAK');

    // A successful call on another tool resets global streak, allowing further work until global breaker trips
    expect(
      guard.beforeCall({
        callId: 'ok-1',
        toolName: 'read_workspace_file',
        args: { path: 'package.json' },
      }).decision,
    ).toBe('allow');
    guard.afterCall({
      callId: 'ok-1',
      toolName: 'read_workspace_file',
      isError: false,
    });

    // Trigger 6 consecutive errors across varied tools
    const otherTools = ['grep', 'find', 'read', 'edit', 'write', 'ls'];
    for (let i = 0; i < 6; i++) {
      const toolName = otherTools[i]!;
      const cid = `g-${i}`;
      expect(
        guard.beforeCall({ callId: cid, toolName, args: { step: i } }).decision,
      ).toBe('allow');
      guard.afterCall({ callId: cid, toolName, isError: true });
    }
    const nextAfterGlobal = guard.beforeCall({
      callId: 'g-7',
      toolName: 'read_tool_output',
      args: { offload_id: 'off_1122334455667788' },
    });
    expect(nextAfterGlobal.decision).toBe('block');
    expect(nextAfterGlobal.code).toBe('LOOP_GLOBAL_ERROR_STREAK');
  });

  test('enforces per-turn call cap and resets cleanly on new user turn across host and container', () => {
    const hostGuard = new ToolLoopGuard({ maxCallsPerTurn: 3 });
    const containerGuard = new ContainerToolLoopGuard({ maxCallsPerTurn: 3 });

    for (const guard of [hostGuard, containerGuard]) {
      expect(
        guard.beforeCall({ callId: '1', toolName: 'read', args: { path: 'a' } }).decision,
      ).toBe('allow');
      expect(
        guard.beforeCall({ callId: '2', toolName: 'read', args: { path: 'b' } }).decision,
      ).toBe('allow');
      expect(
        guard.beforeCall({ callId: '3', toolName: 'read', args: { path: 'c' } }).decision,
      ).toBe('allow');
      const blocked = guard.beforeCall({
        callId: '4',
        toolName: 'read',
        args: { path: 'd' },
      });
      expect(blocked.decision).toBe('block');
      expect(blocked.code).toBe('LOOP_TURN_BUDGET_EXHAUSTED');

      guard.resetTurn();
      expect(
        guard.beforeCall({ callId: '5', toolName: 'read', args: { path: 'a' } }).decision,
      ).toBe('allow');
    }
  });
});
