import { createHash } from 'node:crypto';

export interface LoopGuardConfig {
  /** Sliding call window length (default: 12). */
  windowSize?: number;
  /** Emit a soft warning on Nth identical call inside window (default: 2). */
  warnOnExactRepeat?: number;
  /** Block on Nth identical call inside window (default: 3). */
  blockOnExactRepeat?: number;
  /** Relaxed repeat block limit for polling tools (default: 8). */
  pollToolBlockRepeat?: number;
  /** Period-2 A↔B oscillation cycles before blocking next step (default: 2 -> blocks 5th call). */
  oscillationCyclesToBlock?: number;
  /** Block after N consecutive errors on the same tool (default: 4). */
  maxConsecutiveErrorsPerTool?: number;
  /** Block after N consecutive errors across all tools (default: 6). */
  maxGlobalConsecutiveErrors?: number;
  /** Hard cap on tool executions per user turn (default: 40). */
  maxCallsPerTurn?: number;
  /** Polling tool names exempted from strict 3-repeat and A↔B limits. */
  pollingTools?: readonly string[];
}

export interface LoopBeforeCallResult {
  decision: 'allow' | 'warn' | 'block';
  code?:
    | 'LOOP_TURN_BUDGET_EXHAUSTED'
    | 'LOOP_GLOBAL_ERROR_STREAK'
    | 'LOOP_TOOL_ERROR_STREAK'
    | 'LOOP_EXACT_REPEAT'
    | 'LOOP_PING_PONG_OSCILLATION'
    | 'LOOP_REPEAT_WARNING';
  message?: string;
  signature: string;
}

const DEFAULT_POLLING_TOOLS = ['get_subagent_result', 'wait_agent'] as const;

function normalizeForDigest(value: unknown, seen: Set<object>): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value !== 'object') {
    if (typeof value === 'bigint') return value.toString();
    if (typeof value === 'function' || typeof value === 'symbol') return String(value);
    return value;
  }
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => normalizeForDigest(item, seen));
    }
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) {
        sorted[key] = normalizeForDigest(entry, seen);
      }
    }
    return sorted;
  } finally {
    seen.delete(value);
  }
}

/**
 * Compute a deterministic, key-order-independent signature for a tool call.
 */
export function canonicalToolSignature(toolName: string, args: unknown): string {
  const normalized = normalizeForDigest(args ?? {}, new Set());
  let serialized: string;
  try {
    serialized = JSON.stringify(normalized);
  } catch {
    serialized = String(normalized);
  }
  const digest = createHash('sha256')
    .update(`${toolName}\0${serialized}`, 'utf8')
    .digest('hex')
    .slice(0, 24);
  return `${toolName}:${digest}`;
}

/**
 * Stateful per-session sliding-window tool loop detector and consecutive-error breaker.
 */
export class ToolLoopGuard {
  private readonly windowSize: number;
  private readonly warnOnExactRepeat: number;
  private readonly blockOnExactRepeat: number;
  private readonly pollToolBlockRepeat: number;
  private readonly oscillationCyclesToBlock: number;
  private readonly maxConsecutiveErrorsPerTool: number;
  private readonly maxGlobalConsecutiveErrors: number;
  private readonly maxCallsPerTurn: number;
  private readonly pollingTools: Set<string>;

  private turnCallCount = 0;
  private window: Array<{ toolName: string; signature: string }> = [];
  private readonly consecutiveErrorsByTool = new Map<string, number>();
  private globalConsecutiveErrors = 0;
  private readonly inFlightCallIds = new Set<string>();

  constructor(config: LoopGuardConfig = {}) {
    this.windowSize = Math.max(4, config.windowSize ?? 12);
    this.warnOnExactRepeat = Math.max(2, config.warnOnExactRepeat ?? 2);
    this.blockOnExactRepeat = Math.max(
      this.warnOnExactRepeat + 1,
      config.blockOnExactRepeat ?? 3,
    );
    this.pollToolBlockRepeat = Math.max(4, config.pollToolBlockRepeat ?? 8);
    this.oscillationCyclesToBlock = Math.max(
      2,
      config.oscillationCyclesToBlock ?? 2,
    );
    this.maxConsecutiveErrorsPerTool = Math.max(
      2,
      config.maxConsecutiveErrorsPerTool ?? 4,
    );
    this.maxGlobalConsecutiveErrors = Math.max(
      this.maxConsecutiveErrorsPerTool,
      config.maxGlobalConsecutiveErrors ?? 6,
    );
    this.maxCallsPerTurn = Math.max(1, config.maxCallsPerTurn ?? 40);
    this.pollingTools = new Set(config.pollingTools ?? DEFAULT_POLLING_TOOLS);
  }

  /** Reset per-turn call counter, signature window, and failure streaks on new user turn. */
  resetTurn(): void {
    this.turnCallCount = 0;
    this.window = [];
    this.consecutiveErrorsByTool.clear();
    this.globalConsecutiveErrors = 0;
    this.inFlightCallIds.clear();
  }

  beforeCall(input: {
    callId: string;
    toolName: string;
    args: unknown;
  }): LoopBeforeCallResult {
    const signature = canonicalToolSignature(input.toolName, input.args);

    if (this.turnCallCount >= this.maxCallsPerTurn) {
      return {
        decision: 'block',
        code: 'LOOP_TURN_BUDGET_EXHAUSTED',
        message: `[LOOP_DETECTED:TURN_BUDGET] Exceeded maximum of ${this.maxCallsPerTurn} tool calls in a single turn. Stop calling tools and summarize progress or blockers to the user.`,
        signature,
      };
    }

    if (this.globalConsecutiveErrors >= this.maxGlobalConsecutiveErrors) {
      return {
        decision: 'block',
        code: 'LOOP_GLOBAL_ERROR_STREAK',
        message: `[LOOP_DETECTED:GLOBAL_ERROR_BREAKER] Reached ${this.globalConsecutiveErrors} consecutive tool failures across tools. Stop retrying and report the blocker clearly to the user.`,
        signature,
      };
    }

    const toolErrStreak = this.consecutiveErrorsByTool.get(input.toolName) ?? 0;
    if (toolErrStreak >= this.maxConsecutiveErrorsPerTool) {
      return {
        decision: 'block',
        code: 'LOOP_TOOL_ERROR_STREAK',
        message: `[LOOP_DETECTED:TOOL_ERROR_BREAKER] Tool "${input.toolName}" failed ${toolErrStreak} times consecutively. Switch approach or explain the failure instead of retrying "${input.toolName}".`,
        signature,
      };
    }

    const isPolling = this.pollingTools.has(input.toolName);
    const cycleLen = this.oscillationCyclesToBlock * 2;
    if (!isPolling && this.window.length >= cycleLen) {
      const tail = this.window.slice(-cycleLen);
      const sigA = tail[0]!.signature;
      const sigB = tail[1]!.signature;
      if (
        sigA !== sigB &&
        tail.every((entry, idx) => entry.signature === (idx % 2 === 0 ? sigA : sigB)) &&
        signature === sigA
      ) {
        return {
          decision: 'block',
          code: 'LOOP_PING_PONG_OSCILLATION',
          message: `[LOOP_DETECTED:PING_PONG] Blocked repetitive A<->B alternating loop involving "${input.toolName}". Break the cycle and choose a different plan.`,
          signature,
        };
      }
    }

    let priorCount = 0;
    for (const entry of this.window) {
      if (entry.signature === signature) priorCount++;
    }

    const blockThreshold = isPolling
      ? this.pollToolBlockRepeat
      : this.blockOnExactRepeat;
    const warnThreshold = isPolling
      ? Math.max(2, this.pollToolBlockRepeat - 2)
      : this.warnOnExactRepeat;

    if (priorCount + 1 >= blockThreshold) {
      return {
        decision: 'block',
        code: 'LOOP_EXACT_REPEAT',
        message: `[LOOP_DETECTED:EXACT_REPEAT] Blocked attempt #${priorCount + 1} of identical call to "${input.toolName}" with the same arguments. Use different arguments, pick another tool, or explain what is missing.`,
        signature,
      };
    }

    this.window.push({ toolName: input.toolName, signature });
    if (this.window.length > this.windowSize) {
      this.window.shift();
    }
    this.turnCallCount++;
    this.inFlightCallIds.add(input.callId);

    if (priorCount + 1 >= warnThreshold) {
      return {
        decision: 'warn',
        code: 'LOOP_REPEAT_WARNING',
        message: `[LOOP_WARNING] Identical call #${priorCount + 1} to "${input.toolName}" with identical arguments. Repeated identical calls beyond #${blockThreshold - 1} will be blocked; vary arguments or pivot strategy.`,
        signature,
      };
    }

    return { decision: 'allow', signature };
  }

  afterCall(input: { callId: string; toolName: string; isError: boolean }): void {
    if (!this.inFlightCallIds.has(input.callId)) return;
    this.inFlightCallIds.delete(input.callId);

    if (input.isError) {
      this.globalConsecutiveErrors++;
      this.consecutiveErrorsByTool.set(
        input.toolName,
        (this.consecutiveErrorsByTool.get(input.toolName) ?? 0) + 1,
      );
    } else {
      this.globalConsecutiveErrors = 0;
      this.consecutiveErrorsByTool.set(input.toolName, 0);
    }
  }

  getTurnCallCount(): number {
    return this.turnCallCount;
  }
}
