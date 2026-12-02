/**
 * Provider Pool — 多提供商负载均衡与三态熔断路由器
 *
 * 支持策略：round-robin、weighted-round-robin、failover
 * 支持三态熔断器：closed -> open -> half_open（单探针防惊群）+ 分类冷却退避
 */
import { logger } from './logger.js';
import type {
  CircuitBreakerImpact,
  ModelFailureCategory,
  ModelFailureScope,
} from './model-failure-classifier.js';
import type { BalancingConfig } from './runtime-config.js';

// ─── 类型定义 ──────────────────────────────────────────────

export type CircuitState = 'closed' | 'open' | 'half_open';

export interface ProviderPoolMember {
  profileId: string;
  weight: number;
  enabled: boolean;
}

export interface ProviderFailureSignal {
  immediate?: boolean;
  category?: ModelFailureCategory;
  scope?: ModelFailureScope;
  retryAfterMs?: number | null;
  circuitBreakerImpact?: CircuitBreakerImpact;
  now?: number;
}

export interface ProviderHealthStatus {
  profileId: string;
  healthy: boolean;
  consecutiveErrors: number;
  lastErrorAt: number | null;
  lastSuccessAt: number | null;
  unhealthySince: number | null;
  activeSessionCount: number;
  circuitState: CircuitState;
  openUntil: number | null;
  cooldownMs: number | null;
  lastFailureCategory: ModelFailureCategory | null;
  halfOpenInFlight: number;
  consecutiveOpens: number;
}

// ─── 常量 ──────────────────────────────────────────────────

const DEFAULT_UNHEALTHY_THRESHOLD = 3;
const DEFAULT_RECOVERY_INTERVAL_MS = 300_000; // 5 minutes
const MIN_COOLDOWN_MS = 1_000;
const MAX_COOLDOWN_MS = 3_600_000;

function makeHealthStatus(profileId: string): ProviderHealthStatus {
  return {
    profileId,
    healthy: true,
    consecutiveErrors: 0,
    lastErrorAt: null,
    lastSuccessAt: null,
    unhealthySince: null,
    activeSessionCount: 0,
    circuitState: 'closed',
    openUntil: null,
    cooldownMs: null,
    lastFailureCategory: null,
    halfOpenInFlight: 0,
    consecutiveOpens: 0,
  };
}

function computeCooldownMs(
  signal: ProviderFailureSignal,
  consecutiveOpens: number,
  recoveryIntervalMs: number,
): number {
  if (
    typeof signal.retryAfterMs === 'number' &&
    Number.isFinite(signal.retryAfterMs) &&
    signal.retryAfterMs > 0
  ) {
    return Math.min(
      MAX_COOLDOWN_MS,
      Math.max(MIN_COOLDOWN_MS, Math.round(signal.retryAfterMs)),
    );
  }

  const exponent = Math.max(0, consecutiveOpens - 1);
  if (signal.category === 'rate_limit') {
    const base = Math.min(15_000, recoveryIntervalMs);
    return Math.min(recoveryIntervalMs, base * 2 ** Math.min(exponent, 4));
  }
  if (
    signal.category === 'overloaded' ||
    signal.category === 'network_transient'
  ) {
    const base = Math.min(30_000, recoveryIntervalMs);
    return Math.min(recoveryIntervalMs, base * 2 ** Math.min(exponent, 4));
  }

  // auth_error, quota_exhausted, region_blocked, or legacy reportFailure(id, true):
  // First open honors exact recoveryIntervalMs; repeated probe failures back off up to 4x.
  const multiplier = Math.min(4, 2 ** Math.min(exponent, 2));
  return Math.min(MAX_COOLDOWN_MS, recoveryIntervalMs * multiplier);
}

// ─── ProviderPool 类 ──────────────────────────────────────

export class ProviderPool {
  private members: ProviderPoolMember[] = [];
  private strategy: BalancingConfig['strategy'] = 'round-robin';
  private unhealthyThreshold = DEFAULT_UNHEALTHY_THRESHOLD;
  private recoveryIntervalMs = DEFAULT_RECOVERY_INTERVAL_MS;
  private healthMap: Map<string, ProviderHealthStatus> = new Map();
  private roundRobinIndex = 0;

  /**
   * Refresh internal state from V4 provider config.
   * Called by container-runner before selection, and by routes after config changes.
   */
  refreshFromConfig(
    providers: Array<{ id: string; enabled: boolean; weight: number }>,
    balancing: BalancingConfig,
  ): void {
    this.members = providers.map((p) => ({
      profileId: p.id,
      weight: Math.max(1, Math.min(100, p.weight || 1)),
      enabled: p.enabled,
    }));
    this.strategy = balancing.strategy;
    this.unhealthyThreshold = balancing.unhealthyThreshold;
    this.recoveryIntervalMs = balancing.recoveryIntervalMs;

    // Clean up health entries for removed members
    const memberIds = new Set(this.members.map((m) => m.profileId));
    for (const key of this.healthMap.keys()) {
      if (!memberIds.has(key)) this.healthMap.delete(key);
    }
  }

  /** How many enabled members are currently configured */
  getEnabledCount(): number {
    return this.members.filter((m) => m.enabled).length;
  }

  // ─── 选择算法 ────────────────────────────────────────────

  private pickByStrategy(
    candidates: ProviderPoolMember[],
    advanceCursor: boolean,
  ): ProviderPoolMember {
    const { strategy } = this;
    let selected: ProviderPoolMember;

    switch (strategy) {
      case 'round-robin': {
        const idx = this.roundRobinIndex % candidates.length;
        selected = candidates[idx];
        if (advanceCursor) this.roundRobinIndex = idx + 1;
        break;
      }

      case 'weighted-round-robin': {
        const totalWeight = candidates.reduce(
          (sum, c) => sum + Math.max(1, Math.min(100, c.weight || 1)),
          0,
        );
        const target = this.roundRobinIndex % totalWeight;
        let cumulative = 0;
        selected = candidates[0];
        for (const c of candidates) {
          cumulative += Math.max(1, Math.min(100, c.weight || 1));
          if (target < cumulative) {
            selected = c;
            break;
          }
        }
        if (advanceCursor) this.roundRobinIndex += 1;
        break;
      }

      case 'failover':
      default: {
        selected = candidates[0];
        break;
      }
    }

    return selected;
  }

  private eligibleCandidates(
    excludeIds?: ReadonlySet<string>,
  ): ProviderPoolMember[] {
    return this.members.filter((m) => {
      if (!m.enabled || excludeIds?.has(m.profileId)) return false;
      const health = this.healthMap.get(m.profileId);
      if (!health) return true;
      if (health.circuitState === 'closed') return true;
      if (health.circuitState === 'half_open') {
        return health.halfOpenInFlight < 1;
      }
      return false;
    });
  }

  /** 选择一个提供商，返回 profileId */
  selectProvider(options?: {
    excludeIds?: ReadonlySet<string>;
    now?: number;
  }): string {
    const { members, strategy } = this;
    this.refreshRecoveryState(options?.now);

    const candidates = this.eligibleCandidates(options?.excludeIds);

    if (candidates.length === 0) {
      // All open or probes busy — best-effort: return first non-excluded enabled member, or first enabled/any member.
      const fallback =
        members.find((m) => m.enabled && !options?.excludeIds?.has(m.profileId)) ||
        members.find((m) => m.enabled) ||
        members[0];
      if (fallback) {
        logger.warn(
          { profileId: fallback.profileId, strategy },
          'All providers unhealthy or probing, falling back to first available',
        );
        return fallback.profileId;
      }
      throw new Error('Provider pool has no members configured');
    }

    const selected = this.pickByStrategy(candidates, true);
    const health = this.healthMap.get(selected.profileId);
    if (health?.circuitState === 'half_open') {
      health.halfOpenInFlight += 1;
    }

    logger.debug(
      { profileId: selected.profileId, strategy },
      'Selected provider for session',
    );
    return selected.profileId;
  }

  /** Return ordered healthy/probe-eligible provider IDs without mutating probe state. */
  selectFallbackCandidates(options?: {
    excludeIds?: ReadonlySet<string>;
    now?: number;
  }): string[] {
    this.refreshRecoveryState(options?.now);
    const candidates = this.eligibleCandidates(options?.excludeIds);
    if (candidates.length <= 1) {
      return candidates.map((c) => c.profileId);
    }
    const primary = this.pickByStrategy(candidates, false);
    return [
      primary.profileId,
      ...candidates
        .filter((c) => c.profileId !== primary.profileId)
        .map((c) => c.profileId),
    ];
  }

  // ─── 健康上报 ────────────────────────────────────────────

  reportSuccess(profileId: string, now = Date.now()): void {
    const health = this.getOrCreateHealth(profileId);
    const wasRestricted =
      !health.healthy || health.circuitState !== 'closed';
    health.consecutiveErrors = 0;
    health.consecutiveOpens = 0;
    health.halfOpenInFlight = 0;
    health.lastSuccessAt = now;
    health.circuitState = 'closed';
    health.healthy = true;
    health.unhealthySince = null;
    health.openUntil = null;
    health.cooldownMs = null;
    health.lastFailureCategory = null;
    if (wasRestricted) {
      logger.info({ profileId }, 'Provider recovered after success report');
    }
  }

  reportFailure(
    profileId: string,
    immediateOrSignal: boolean | ProviderFailureSignal = false,
  ): void {
    const signal: ProviderFailureSignal =
      typeof immediateOrSignal === 'boolean'
        ? { immediate: immediateOrSignal }
        : immediateOrSignal;
    const now = signal.now ?? Date.now();
    const health = this.getOrCreateHealth(profileId);

    if (signal.category) {
      health.lastFailureCategory = signal.category;
    }

    // Request-level errors (e.g. context_overflow / invalid_request) never degrade provider health.
    if (
      !signal.immediate &&
      (signal.scope === 'request' || signal.circuitBreakerImpact === 'none')
    ) {
      return;
    }

    if (health.circuitState === 'half_open') {
      health.circuitState = 'open';
      health.healthy = false;
      health.halfOpenInFlight = 0;
      health.consecutiveErrors = Math.max(
        health.consecutiveErrors + 1,
        this.unhealthyThreshold,
      );
      health.consecutiveOpens += 1;
      health.lastErrorAt = now;
      health.unhealthySince = now;
      const cooldownMs = computeCooldownMs(
        signal,
        health.consecutiveOpens,
        this.recoveryIntervalMs,
      );
      health.cooldownMs = cooldownMs;
      health.openUntil = now + cooldownMs;
      logger.warn(
        {
          profileId,
          category: health.lastFailureCategory,
          cooldownMs,
          consecutiveOpens: health.consecutiveOpens,
        },
        'Half-open probe failed; circuit re-opened with backoff',
      );
      return;
    }

    const immediate = Boolean(
      signal.immediate || signal.circuitBreakerImpact === 'open_immediate',
    );
    health.consecutiveErrors = immediate
      ? Math.max(health.consecutiveErrors + 1, this.unhealthyThreshold)
      : health.consecutiveErrors + 1;
    health.lastErrorAt = now;

    if (
      health.circuitState === 'closed' &&
      health.consecutiveErrors >= this.unhealthyThreshold
    ) {
      health.circuitState = 'open';
      health.healthy = false;
      health.halfOpenInFlight = 0;
      health.unhealthySince = now;
      health.consecutiveOpens += 1;
      const cooldownMs = computeCooldownMs(
        signal,
        health.consecutiveOpens,
        this.recoveryIntervalMs,
      );
      health.cooldownMs = cooldownMs;
      health.openUntil = now + cooldownMs;
      logger.warn(
        {
          profileId,
          category: health.lastFailureCategory,
          consecutiveErrors: health.consecutiveErrors,
          threshold: this.unhealthyThreshold,
          cooldownMs,
        },
        'Provider circuit opened after failures',
      );
    }
  }

  // ─── 会话计数 ────────────────────────────────────────────

  acquireSession(profileId: string): void {
    const health = this.getOrCreateHealth(profileId);
    health.activeSessionCount += 1;
  }

  releaseSession(profileId: string): void {
    const health = this.getOrCreateHealth(profileId);
    health.activeSessionCount = Math.max(0, health.activeSessionCount - 1);
    if (health.circuitState === 'half_open' && health.halfOpenInFlight > 0) {
      health.halfOpenInFlight -= 1;
    }
  }

  // ─── 查询 ───────────────────────────────────────────────

  /**
   * Apply the same time-based recovery rule used by provider selection.
   * Transitions expired `open` circuits into `half_open` single-probe mode.
   */
  refreshRecoveryState(now = Date.now()): void {
    for (const member of this.members) {
      if (!member.enabled) continue;
      const health = this.healthMap.get(member.profileId);
      if (!health || health.circuitState !== 'open') continue;
      const deadline =
        health.openUntil ??
        (health.unhealthySince !== null
          ? health.unhealthySince + this.recoveryIntervalMs
          : null);
      if (deadline !== null && now >= deadline) {
        health.circuitState = 'half_open';
        health.healthy = true;
        health.consecutiveErrors = 0;
        health.unhealthySince = null;
        health.openUntil = null;
        health.halfOpenInFlight = 0;
        logger.info(
          { profileId: member.profileId },
          'Provider circuit transitioned to half_open after cooldown',
        );
      }
    }
  }

  getHealthStatuses(): ProviderHealthStatus[] {
    for (const member of this.members) {
      this.getOrCreateHealth(member.profileId);
    }
    return this.members.map((m) => ({
      ...(this.healthMap.get(m.profileId) || makeHealthStatus(m.profileId)),
    }));
  }

  getHealthStatus(profileId: string): ProviderHealthStatus {
    const health = this.healthMap.get(profileId);
    return health ? { ...health } : makeHealthStatus(profileId);
  }

  resetHealth(profileId: string): void {
    this.healthMap.set(profileId, makeHealthStatus(profileId));
  }

  // ─── 内部工具 ────────────────────────────────────────────

  private getOrCreateHealth(profileId: string): ProviderHealthStatus {
    let health = this.healthMap.get(profileId);
    if (!health) {
      health = makeHealthStatus(profileId);
      this.healthMap.set(profileId, health);
    }
    return health;
  }
}

// ─── 单例 ──────────────────────────────────────────────────

export const providerPool = new ProviderPool();
