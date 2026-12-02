import { createHash } from 'node:crypto';

export const SUBAGENT_SPAWN_TOOLS = new Set(['Agent', 'spawn_agent']);

export interface SubagentBudgetConfig {
  maxConcurrent?: number;
  maxDepth?: number;
  currentDepth?: number;
  maxSpawnsPerTurn?: number;
  maxSpawnsPerSession?: number;
  duplicateWindowMs?: number;
  staleActiveTimeoutMs?: number;
  now?: () => number;
}

export interface SubagentBudgetSnapshot {
  activeCount: number;
  maxConcurrent: number;
  currentDepth: number;
  maxDepth: number;
  turnSpawns: number;
  maxSpawnsPerTurn: number;
  sessionSpawns: number;
  maxSpawnsPerSession: number;
  blockedCount: number;
}

export interface SubagentBeforeSpawnResult {
  allowed: boolean;
  code?:
    | 'SUBAGENT_DEPTH_EXCEEDED'
    | 'SUBAGENT_CONCURRENCY_LIMIT'
    | 'SUBAGENT_TURN_LIMIT'
    | 'SUBAGENT_SESSION_LIMIT'
    | 'SUBAGENT_DUPLICATE_SPAWN';
  blockMessage?: string;
  promptHash?: string;
}

interface ActiveSpawnSlot {
  callId: string;
  startedAt: number;
  promptHash: string;
  isBackground: boolean;
  agentId?: string;
}

const DEFAULT_MAX_CONCURRENT = 3;
const DEFAULT_MAX_DEPTH = 1;
const DEFAULT_MAX_SPAWNS_PER_TURN = 4;
const DEFAULT_MAX_SPAWNS_PER_SESSION = 12;
const DEFAULT_DUPLICATE_WINDOW_MS = 60_000;
const DEFAULT_STALE_ACTIVE_TIMEOUT_MS = 15 * 60_000;

function extractSpawnFingerprint(toolName: string, args: unknown): {
  promptHash: string;
  isBackground: boolean;
  isResume: boolean;
} {
  const rec =
    args && typeof args === 'object' && !Array.isArray(args)
      ? (args as Record<string, unknown>)
      : {};
  const typeOrProfile =
    typeof rec.type === 'string'
      ? rec.type
      : typeof rec.profile_id === 'string'
        ? rec.profile_id
        : 'default';
  const taskText =
    typeof rec.prompt === 'string'
      ? rec.prompt
      : typeof rec.task === 'string'
        ? rec.task
        : '';
  const normalizedPrompt = taskText.replace(/\s+/g, ' ').trim();
  const promptHash = createHash('sha256')
    .update(`${toolName}\0${typeOrProfile}\0${normalizedPrompt}`, 'utf8')
    .digest('hex')
    .slice(0, 24);
  const isBackground =
    toolName === 'Agent' && rec.run_in_background === true;
  const isResume =
    typeof rec.resume === 'string' && rec.resume.trim().length > 0;
  return { promptHash, isBackground, isResume };
}

/**
 * Unified subagent concurrency, depth, turn/session quota, and duplicate-spawn
 * governor for both Pi Coding Agent (`Agent`) and Pi Durable (`spawn_agent`).
 */
export class SubagentBudgetGovernor {
  private readonly maxConcurrent: number;
  private readonly maxDepth: number;
  private readonly currentDepth: number;
  private readonly maxSpawnsPerTurn: number;
  private readonly maxSpawnsPerSession: number;
  private readonly duplicateWindowMs: number;
  private readonly staleActiveTimeoutMs: number;
  private readonly now: () => number;

  private readonly activeByCallId = new Map<string, ActiveSpawnSlot>();
  private readonly recentPromptHashes = new Map<string, number>();
  private turnSpawns = 0;
  private sessionSpawns = 0;
  private blockedCount = 0;

  constructor(config: SubagentBudgetConfig = {}) {
    this.maxConcurrent = Math.max(0, config.maxConcurrent ?? DEFAULT_MAX_CONCURRENT);
    this.maxDepth = Math.max(0, config.maxDepth ?? DEFAULT_MAX_DEPTH);
    this.currentDepth = Math.max(0, config.currentDepth ?? 0);
    this.maxSpawnsPerTurn = Math.max(
      0,
      config.maxSpawnsPerTurn ?? DEFAULT_MAX_SPAWNS_PER_TURN,
    );
    this.maxSpawnsPerSession = Math.max(
      0,
      config.maxSpawnsPerSession ?? DEFAULT_MAX_SPAWNS_PER_SESSION,
    );
    this.duplicateWindowMs = Math.max(
      0,
      config.duplicateWindowMs ?? DEFAULT_DUPLICATE_WINDOW_MS,
    );
    this.staleActiveTimeoutMs = Math.max(
      1_000,
      config.staleActiveTimeoutMs ?? DEFAULT_STALE_ACTIVE_TIMEOUT_MS,
    );
    this.now = config.now ?? (() => Date.now());
  }

  /** Reset per-turn spawn count on new user turn; active/session counts persist. */
  resetTurn(): void {
    this.turnSpawns = 0;
  }

  private pruneStale(nowMs: number): void {
    for (const [callId, slot] of this.activeByCallId) {
      if (nowMs - slot.startedAt >= this.staleActiveTimeoutMs) {
        this.activeByCallId.delete(callId);
      }
    }
    for (const [hash, ts] of this.recentPromptHashes) {
      if (nowMs - ts >= this.duplicateWindowMs) {
        this.recentPromptHashes.delete(hash);
      }
    }
  }

  beforeSpawn(input: {
    callId: string;
    toolName: string;
    args: unknown;
  }): SubagentBeforeSpawnResult {
    if (!SUBAGENT_SPAWN_TOOLS.has(input.toolName)) {
      return { allowed: true };
    }

    const nowMs = this.now();
    this.pruneStale(nowMs);

    if (this.currentDepth >= this.maxDepth) {
      this.blockedCount++;
      return {
        allowed: false,
        code: 'SUBAGENT_DEPTH_EXCEEDED',
        blockMessage: `[SUBAGENT_BUDGET_BLOCKED:SUBAGENT_DEPTH_EXCEEDED] Nested subagent spawning is disallowed at depth ${this.currentDepth} (maxDepth=${this.maxDepth}). Complete this subtask directly instead of delegating further.`,
      };
    }

    if (this.activeByCallId.size >= this.maxConcurrent) {
      this.blockedCount++;
      return {
        allowed: false,
        code: 'SUBAGENT_CONCURRENCY_LIMIT',
        blockMessage: `[SUBAGENT_BUDGET_BLOCKED:SUBAGENT_CONCURRENCY_LIMIT] Active subagents reached concurrency limit (${this.activeByCallId.size}/${this.maxConcurrent}). Wait for or collect running subagents before spawning more.`,
      };
    }

    if (this.turnSpawns >= this.maxSpawnsPerTurn) {
      this.blockedCount++;
      return {
        allowed: false,
        code: 'SUBAGENT_TURN_LIMIT',
        blockMessage: `[SUBAGENT_BUDGET_BLOCKED:SUBAGENT_TURN_LIMIT] Reached per-turn subagent spawn limit (${this.turnSpawns}/${this.maxSpawnsPerTurn}). Synthesize existing results before spawning additional workers.`,
      };
    }

    if (this.sessionSpawns >= this.maxSpawnsPerSession) {
      this.blockedCount++;
      return {
        allowed: false,
        code: 'SUBAGENT_SESSION_LIMIT',
        blockMessage: `[SUBAGENT_BUDGET_BLOCKED:SUBAGENT_SESSION_LIMIT] Reached per-session subagent spawn budget (${this.sessionSpawns}/${this.maxSpawnsPerSession}). Complete remaining work in the current session.`,
      };
    }

    const { promptHash, isBackground, isResume } = extractSpawnFingerprint(
      input.toolName,
      input.args,
    );
    if (!isResume && this.duplicateWindowMs > 0) {
      const priorAt = this.recentPromptHashes.get(promptHash);
      if (priorAt !== undefined && nowMs - priorAt < this.duplicateWindowMs) {
        this.blockedCount++;
        return {
          allowed: false,
          code: 'SUBAGENT_DUPLICATE_SPAWN',
          blockMessage: `[SUBAGENT_BUDGET_BLOCKED:SUBAGENT_DUPLICATE_SPAWN] Identical subagent task was already spawned within the last ${Math.round(this.duplicateWindowMs / 1000)}s. Reuse or inspect the existing worker instead of re-spawning.`,
          promptHash,
        };
      }
    }

    this.activeByCallId.set(input.callId, {
      callId: input.callId,
      startedAt: nowMs,
      promptHash,
      isBackground,
    });
    if (!isResume && this.duplicateWindowMs > 0) {
      this.recentPromptHashes.set(promptHash, nowMs);
    }
    this.turnSpawns++;
    this.sessionSpawns++;

    return { allowed: true, promptHash };
  }

  afterSpawnToolResult(input: {
    callId: string;
    isError: boolean;
    agentId?: string;
  }): void {
    const slot = this.activeByCallId.get(input.callId);
    if (!slot) return;

    if (input.isError || !slot.isBackground) {
      this.activeByCallId.delete(input.callId);
      if (input.isError) {
        this.recentPromptHashes.delete(slot.promptHash);
      }
      return;
    }

    if (input.agentId) {
      slot.agentId = input.agentId;
    }
  }

  /** Release a background subagent slot when terminal lifecycle arrives on eventBus. */
  releaseByAgentId(agentId?: string): boolean {
    if (agentId) {
      for (const [callId, slot] of this.activeByCallId) {
        if (slot.agentId === agentId) {
          this.activeByCallId.delete(callId);
          return true;
        }
      }
    }
    // Fallback: release oldest unassigned background slot so omitted agentId never leaks.
    for (const [callId, slot] of this.activeByCallId) {
      if (slot.isBackground && !slot.agentId) {
        this.activeByCallId.delete(callId);
        return true;
      }
    }
    return false;
  }

  snapshot(): SubagentBudgetSnapshot {
    this.pruneStale(this.now());
    return {
      activeCount: this.activeByCallId.size,
      maxConcurrent: this.maxConcurrent,
      currentDepth: this.currentDepth,
      maxDepth: this.maxDepth,
      turnSpawns: this.turnSpawns,
      maxSpawnsPerTurn: this.maxSpawnsPerTurn,
      sessionSpawns: this.sessionSpawns,
      maxSpawnsPerSession: this.maxSpawnsPerSession,
      blockedCount: this.blockedCount,
    };
  }
}
