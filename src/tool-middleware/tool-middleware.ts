import {
  ToolLoopGuard,
  type LoopGuardConfig,
} from './loop-guard.js';
import {
  evaluateSideEffectPolicy,
  redactSensitiveArgs,
  type ToolRiskTier,
} from './side-effect-policy.js';
import {
  SubagentBudgetGovernor,
  type SubagentBudgetConfig,
  type SubagentBudgetSnapshot,
} from './subagent-budget.js';

export interface ToolExecutionAuditRecord {
  timestamp: number;
  callId: string;
  toolName: string;
  riskTier: ToolRiskTier;
  decision: 'allow' | 'warn' | 'block';
  reasonCode?: string;
  durationMs?: number;
  isError?: boolean;
  argsSummary: unknown;
}

export interface ToolMiddlewareMetrics {
  totalCalls: number;
  allowedCalls: number;
  warnedCalls: number;
  blockedCalls: number;
  blockedBySideEffect: number;
  blockedByLoop: number;
  blockedBySubagentBudget: number;
  byTier: Record<ToolRiskTier, number>;
  subagent: SubagentBudgetSnapshot;
}

export interface UnifiedToolMiddlewareOptions {
  sessionId: string;
  maxAllowedTier?: ToolRiskTier;
  allowDestructive?: boolean;
  loop?: LoopGuardConfig;
  subagent?: SubagentBudgetConfig;
  maxAuditEntries?: number;
  now?: () => number;
  onAudit?: (record: ToolExecutionAuditRecord) => void;
}

export interface MiddlewareBeforeCallResult {
  decision: 'allow' | 'warn' | 'block';
  tier: ToolRiskTier;
  reasonCode?: string;
  reason?: string;
  warningMessage?: string;
}

export interface MiddlewareAfterCallResult {
  warningDiagnostic?: string;
}

/**
 * Unified orchestrator combining side-effect grading (`T0`–`T3`),
 * sliding-window loop/error protection, and subagent budget governance.
 */
export class UnifiedToolExecutionMiddleware {
  readonly sessionId: string;
  private readonly maxAllowedTier: ToolRiskTier;
  private readonly allowDestructive: boolean;
  private readonly loopGuard: ToolLoopGuard;
  private readonly subagentGovernor: SubagentBudgetGovernor;
  private readonly maxAuditEntries: number;
  private readonly now: () => number;
  private readonly onAudit?: (record: ToolExecutionAuditRecord) => void;

  private readonly pendingCalls = new Map<
    string,
    { startedAt: number; warningMessage?: string; auditRecord: ToolExecutionAuditRecord }
  >();
  private readonly auditLog: ToolExecutionAuditRecord[] = [];

  private totalCalls = 0;
  private allowedCalls = 0;
  private warnedCalls = 0;
  private blockedCalls = 0;
  private blockedBySideEffect = 0;
  private blockedByLoop = 0;
  private blockedBySubagentBudget = 0;
  private readonly byTier: Record<ToolRiskTier, number> = {
    T0_READ: 0,
    T1_LOCAL_MUTATE: 0,
    T2_EXTERNAL_EFFECT: 0,
    T3_DESTRUCTIVE: 0,
  };

  constructor(options: UnifiedToolMiddlewareOptions) {
    this.sessionId = options.sessionId;
    this.maxAllowedTier = options.maxAllowedTier ?? 'T2_EXTERNAL_EFFECT';
    this.allowDestructive =
      options.allowDestructive ??
      process.env.ORBITDESK_ALLOW_DESTRUCTIVE_TOOLS?.trim().toLowerCase() === 'true';
    this.now = options.now ?? (() => Date.now());
    this.loopGuard = new ToolLoopGuard(options.loop);
    this.subagentGovernor = new SubagentBudgetGovernor({
      ...options.subagent,
      now: options.subagent?.now ?? this.now,
    });
    this.maxAuditEntries = Math.max(16, options.maxAuditEntries ?? 128);
    this.onAudit = options.onAudit;
  }

  private pushAudit(record: ToolExecutionAuditRecord): void {
    this.auditLog.push(record);
    if (this.auditLog.length > this.maxAuditEntries) {
      this.auditLog.shift();
    }
    this.onAudit?.(record);
  }

  /** Reset per-turn call and spawn windows at user-turn boundaries. */
  resetTurn(): void {
    this.loopGuard.resetTurn();
    this.subagentGovernor.resetTurn();
  }

  beforeCall(input: {
    callId: string;
    toolName: string;
    args: unknown;
    maxAllowedTierOverride?: ToolRiskTier;
  }): MiddlewareBeforeCallResult {
    const timestamp = this.now();
    this.totalCalls++;

    const sideEffect = evaluateSideEffectPolicy({
      toolName: input.toolName,
      args: input.args,
      maxAllowedTier: input.maxAllowedTierOverride ?? this.maxAllowedTier,
      allowDestructive: this.allowDestructive,
    });
    this.byTier[sideEffect.tier]++;

    const argsSummary = redactSensitiveArgs(input.args);

    if (!sideEffect.allowed) {
      this.blockedCalls++;
      this.blockedBySideEffect++;
      this.pushAudit({
        timestamp,
        callId: input.callId,
        toolName: input.toolName,
        riskTier: sideEffect.tier,
        decision: 'block',
        reasonCode: 'SIDE_EFFECT_BLOCKED',
        argsSummary,
      });
      return {
        decision: 'block',
        tier: sideEffect.tier,
        reasonCode: 'SIDE_EFFECT_BLOCKED',
        reason: sideEffect.blockMessage,
      };
    }

    const loopRes = this.loopGuard.beforeCall({
      callId: input.callId,
      toolName: input.toolName,
      args: input.args,
    });
    if (loopRes.decision === 'block') {
      this.blockedCalls++;
      this.blockedByLoop++;
      this.pushAudit({
        timestamp,
        callId: input.callId,
        toolName: input.toolName,
        riskTier: sideEffect.tier,
        decision: 'block',
        reasonCode: loopRes.code,
        argsSummary,
      });
      return {
        decision: 'block',
        tier: sideEffect.tier,
        reasonCode: loopRes.code,
        reason: loopRes.message,
      };
    }

    const subagentRes = this.subagentGovernor.beforeSpawn({
      callId: input.callId,
      toolName: input.toolName,
      args: input.args,
    });
    if (!subagentRes.allowed) {
      // Roll back the call-tracking side of loopGuard since it never started?
      // Not needed in inFlight (afterCall won't fire), and window count prevents loop retries.
      this.blockedCalls++;
      this.blockedBySubagentBudget++;
      this.pushAudit({
        timestamp,
        callId: input.callId,
        toolName: input.toolName,
        riskTier: sideEffect.tier,
        decision: 'block',
        reasonCode: subagentRes.code,
        argsSummary,
      });
      return {
        decision: 'block',
        tier: sideEffect.tier,
        reasonCode: subagentRes.code,
        reason: subagentRes.blockMessage,
      };
    }

    const isWarn = loopRes.decision === 'warn';
    if (isWarn) this.warnedCalls++;
    else this.allowedCalls++;

    const auditRecord: ToolExecutionAuditRecord = {
      timestamp,
      callId: input.callId,
      toolName: input.toolName,
      riskTier: sideEffect.tier,
      decision: isWarn ? 'warn' : 'allow',
      ...(isWarn && loopRes.code ? { reasonCode: loopRes.code } : {}),
      argsSummary,
    };
    this.pendingCalls.set(input.callId, {
      startedAt: timestamp,
      warningMessage: isWarn ? loopRes.message : undefined,
      auditRecord,
    });
    this.pushAudit(auditRecord);

    return {
      decision: isWarn ? 'warn' : 'allow',
      tier: sideEffect.tier,
      ...(isWarn && loopRes.code ? { reasonCode: loopRes.code } : {}),
      ...(isWarn && loopRes.message ? { warningMessage: loopRes.message } : {}),
    };
  }

  afterCall(input: {
    callId: string;
    toolName: string;
    isError: boolean;
    subagentId?: string;
  }): MiddlewareAfterCallResult {
    this.loopGuard.afterCall({
      callId: input.callId,
      toolName: input.toolName,
      isError: input.isError,
    });
    this.subagentGovernor.afterSpawnToolResult({
      callId: input.callId,
      isError: input.isError,
      agentId: input.subagentId,
    });

    const pending = this.pendingCalls.get(input.callId);
    if (!pending) return {};
    this.pendingCalls.delete(input.callId);

    pending.auditRecord.durationMs = Math.max(0, this.now() - pending.startedAt);
    pending.auditRecord.isError = input.isError;

    return pending.warningMessage
      ? { warningDiagnostic: pending.warningMessage }
      : {};
  }

  onSubagentTerminal(agentId?: string): boolean {
    return this.subagentGovernor.releaseByAgentId(agentId);
  }

  getMetrics(): ToolMiddlewareMetrics {
    return {
      totalCalls: this.totalCalls,
      allowedCalls: this.allowedCalls,
      warnedCalls: this.warnedCalls,
      blockedCalls: this.blockedCalls,
      blockedBySideEffect: this.blockedBySideEffect,
      blockedByLoop: this.blockedByLoop,
      blockedBySubagentBudget: this.blockedBySubagentBudget,
      byTier: { ...this.byTier },
      subagent: this.subagentGovernor.snapshot(),
    };
  }

  getAuditLog(): readonly ToolExecutionAuditRecord[] {
    return [...this.auditLog];
  }
}
