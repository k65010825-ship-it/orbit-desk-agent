import { describe, expect, test } from 'vitest';
import { SubagentBudgetGovernor } from '../src/tool-middleware/subagent-budget.js';
import { SubagentBudgetGovernor as ContainerSubagentBudgetGovernor } from '../container/agent-runner/src/tool-middleware/subagent-budget.js';

describe('Phase 4 SubagentBudgetGovernor: concurrency, depth, turn/session quotas, and dedup', () => {
  test('blocks nested subagent spawns at depth >= maxDepth', () => {
    const childGov = new SubagentBudgetGovernor({ currentDepth: 1, maxDepth: 1 });
    const containerChildGov = new ContainerSubagentBudgetGovernor({
      currentDepth: 1,
      maxDepth: 1,
    });

    for (const gov of [childGov, containerChildGov]) {
      const res = gov.beforeSpawn({
        callId: 'c1',
        toolName: 'Agent',
        args: { prompt: 'do subwork' },
      });
      expect(res.allowed).toBe(false);
      expect(res.code).toBe('SUBAGENT_DEPTH_EXCEEDED');
    }
  });

  test('enforces maxConcurrent for background Agents and releases slots via releaseByAgentId', () => {
    let nowMs = 1_000;
    const gov = new SubagentBudgetGovernor({
      maxConcurrent: 3,
      maxSpawnsPerTurn: 10,
      maxSpawnsPerSession: 20,
      now: () => nowMs,
    });

    for (let i = 1; i <= 3; i++) {
      const start = gov.beforeSpawn({
        callId: `bg-${i}`,
        toolName: 'Agent',
        args: { type: 'explore', prompt: `task-${i}`, run_in_background: true },
      });
      expect(start.allowed).toBe(true);
      gov.afterSpawnToolResult({
        callId: `bg-${i}`,
        isError: false,
        agentId: `agent-${i}`,
      });
    }

    expect(gov.snapshot().activeCount).toBe(3);

    const fourth = gov.beforeSpawn({
      callId: 'bg-4',
      toolName: 'Agent',
      args: { type: 'explore', prompt: 'task-4', run_in_background: true },
    });
    expect(fourth.allowed).toBe(false);
    expect(fourth.code).toBe('SUBAGENT_CONCURRENCY_LIMIT');

    // Release one finished background worker
    expect(gov.releaseByAgentId('agent-2')).toBe(true);
    expect(gov.snapshot().activeCount).toBe(2);

    const fourthRetry = gov.beforeSpawn({
      callId: 'bg-4b',
      toolName: 'Agent',
      args: { type: 'explore', prompt: 'task-4', run_in_background: true },
    });
    expect(fourthRetry.allowed).toBe(true);
  });

  test('enforces per-turn and per-session quotas plus 60s duplicate prompt dedup across cores', () => {
    let nowMs = 10_000;
    const gov = new SubagentBudgetGovernor({
      maxConcurrent: 3,
      maxSpawnsPerTurn: 4,
      maxSpawnsPerSession: 6,
      duplicateWindowMs: 60_000,
      now: () => nowMs,
    });

    // Duplicate prompt blocked within 60s
    expect(
      gov.beforeSpawn({
        callId: 'd1',
        toolName: 'spawn_agent',
        args: { task: 'Audit   file   X' },
      }).allowed,
    ).toBe(true);
    gov.afterSpawnToolResult({ callId: 'd1', isError: false });

    const dup = gov.beforeSpawn({
      callId: 'd2',
      toolName: 'spawn_agent',
      args: { task: 'Audit file X' },
    });
    expect(dup.allowed).toBe(false);
    expect(dup.code).toBe('SUBAGENT_DUPLICATE_SPAWN');

    // Advance past 60s -> duplicate allowed
    nowMs += 61_000;
    expect(
      gov.beforeSpawn({
        callId: 'd3',
        toolName: 'spawn_agent',
        args: { task: 'Audit file X' },
      }).allowed,
    ).toBe(true);
    gov.afterSpawnToolResult({ callId: 'd3', isError: false });

    // Exhaust turn limit (4 spawns in turn: d1, d3 + 2 more)
    expect(
      gov.beforeSpawn({
        callId: 't3',
        toolName: 'spawn_agent',
        args: { task: 'Unique C' },
      }).allowed,
    ).toBe(true);
    gov.afterSpawnToolResult({ callId: 't3', isError: false });

    expect(
      gov.beforeSpawn({
        callId: 't4',
        toolName: 'spawn_agent',
        args: { task: 'Unique D' },
      }).allowed,
    ).toBe(true);
    gov.afterSpawnToolResult({ callId: 't4', isError: false });

    const fifthInTurn = gov.beforeSpawn({
      callId: 't5',
      toolName: 'spawn_agent',
      args: { task: 'Unique E' },
    });
    expect(fifthInTurn.allowed).toBe(false);
    expect(fifthInTurn.code).toBe('SUBAGENT_TURN_LIMIT');

    // Reset turn -> allows up to session cap (6 total: 4 used + 2 left)
    gov.resetTurn();
    expect(
      gov.beforeSpawn({
        callId: 's5',
        toolName: 'spawn_agent',
        args: { task: 'Unique F' },
      }).allowed,
    ).toBe(true);
    gov.afterSpawnToolResult({ callId: 's5', isError: false });

    expect(
      gov.beforeSpawn({
        callId: 's6',
        toolName: 'spawn_agent',
        args: { task: 'Unique G' },
      }).allowed,
    ).toBe(true);
    gov.afterSpawnToolResult({ callId: 's6', isError: false });

    const overSession = gov.beforeSpawn({
      callId: 's7',
      toolName: 'spawn_agent',
      args: { task: 'Unique H' },
    });
    expect(overSession.allowed).toBe(false);
    expect(overSession.code).toBe('SUBAGENT_SESSION_LIMIT');
  });
});
