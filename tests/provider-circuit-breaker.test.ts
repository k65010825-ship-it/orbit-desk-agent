import { afterEach, describe, expect, test, vi } from 'vitest';
import { ProviderPool } from '../src/provider-pool.js';

describe('ProviderPool 3-state circuit breaker & routing', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test('transitions closed -> open -> half_open (single probe) -> closed on recovery, preventing thundering herd', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-01T10:00:00.000Z'));

    const pool = new ProviderPool();
    pool.refreshFromConfig(
      [
        { id: 'primary', enabled: true, weight: 1 },
        { id: 'backup', enabled: true, weight: 1 },
      ],
      {
        strategy: 'failover',
        unhealthyThreshold: 3,
        recoveryIntervalMs: 120_000,
      },
    );

    // Rate limit respects explicit Retry-After once threshold is reached.
    pool.reportFailure('primary', {
      category: 'rate_limit',
      scope: 'account',
      circuitBreakerImpact: 'increment',
      retryAfterMs: 20_000,
    });
    pool.reportFailure('primary', {
      category: 'rate_limit',
      scope: 'account',
      circuitBreakerImpact: 'increment',
      retryAfterMs: 20_000,
    });
    expect(pool.getHealthStatus('primary').circuitState).toBe('closed');
    pool.reportFailure('primary', {
      category: 'rate_limit',
      scope: 'account',
      circuitBreakerImpact: 'increment',
      retryAfterMs: 20_000,
    });

    const opened = pool.getHealthStatus('primary');
    expect(opened.circuitState).toBe('open');
    expect(opened.healthy).toBe(false);
    expect(opened.cooldownMs).toBe(20_000);

    // While open, traffic routes to backup.
    expect(pool.selectProvider()).toBe('backup');

    // After 20s cooldown, primary moves to half_open; only ONE probe enters primary.
    vi.advanceTimersByTime(20_000);
    expect(pool.selectProvider()).toBe('primary');
    expect(pool.getHealthStatus('primary')).toMatchObject({
      circuitState: 'half_open',
      halfOpenInFlight: 1,
    });
    // Concurrent caller cannot stampede half_open primary while probe is in flight!
    expect(pool.selectProvider()).toBe('backup');

    // Probe succeeds -> closes circuit cleanly.
    pool.reportSuccess('primary');
    expect(pool.getHealthStatus('primary')).toMatchObject({
      circuitState: 'closed',
      healthy: true,
      consecutiveErrors: 0,
      consecutiveOpens: 0,
      halfOpenInFlight: 0,
      openUntil: null,
    });
  });

  test('failed half_open probe immediately re-opens circuit with exponential backoff', () => {
    vi.useFakeTimers();
    const t0 = Date.parse('2026-12-01T10:00:00.000Z');
    vi.setSystemTime(t0);

    const pool = new ProviderPool();
    pool.refreshFromConfig([{ id: 'p1', enabled: true, weight: 1 }], {
      strategy: 'failover',
      unhealthyThreshold: 2,
      recoveryIntervalMs: 300_000,
    });

    // Rate limit base backoff is 15s on first open
    pool.reportFailure('p1', {
      category: 'rate_limit',
      circuitBreakerImpact: 'increment',
    });
    pool.reportFailure('p1', {
      category: 'rate_limit',
      circuitBreakerImpact: 'increment',
    });
    expect(pool.getHealthStatus('p1')).toMatchObject({
      circuitState: 'open',
      cooldownMs: 15_000,
      consecutiveOpens: 1,
    });

    vi.advanceTimersByTime(15_000);
    expect(pool.selectProvider()).toBe('p1');
    expect(pool.getHealthStatus('p1').circuitState).toBe('half_open');

    // Probe fails -> re-opens immediately with doubled cooldown (30s)
    pool.reportFailure('p1', {
      category: 'rate_limit',
      circuitBreakerImpact: 'increment',
    });
    expect(pool.getHealthStatus('p1')).toMatchObject({
      circuitState: 'open',
      healthy: false,
      cooldownMs: 30_000,
      consecutiveOpens: 2,
      halfOpenInFlight: 0,
    });
  });

  test('ignores request-scoped failures (context_overflow / invalid_request) and releases half_open probes on session end', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-01T10:00:00.000Z'));

    const pool = new ProviderPool();
    pool.refreshFromConfig(
      [
        { id: 'alpha', enabled: true, weight: 1 },
        { id: 'beta', enabled: true, weight: 1 },
      ],
      {
        strategy: 'failover',
        unhealthyThreshold: 1,
        recoveryIntervalMs: 10_000,
      },
    );

    for (let i = 0; i < 5; i++) {
      pool.reportFailure('alpha', {
        category: 'context_overflow',
        scope: 'request',
        circuitBreakerImpact: 'none',
      });
    }
    expect(pool.getHealthStatus('alpha')).toMatchObject({
      circuitState: 'closed',
      healthy: true,
      consecutiveErrors: 0,
    });

    // Open via auth error, recover to half_open, acquire probe, then releaseSession frees probe slot.
    pool.reportFailure('alpha', {
      category: 'auth_error',
      scope: 'account',
      circuitBreakerImpact: 'open_immediate',
    });
    expect(pool.selectFallbackCandidates()).toEqual(['beta']);
    vi.advanceTimersByTime(10_000);
    expect(pool.selectProvider()).toBe('alpha');
    pool.acquireSession('alpha');
    expect(pool.getHealthStatus('alpha').halfOpenInFlight).toBe(1);
    pool.releaseSession('alpha');
    expect(pool.getHealthStatus('alpha').halfOpenInFlight).toBe(0);
    expect(pool.selectFallbackCandidates()).toEqual(['alpha', 'beta']);
  });
});
