import { describe, expect, test } from 'vitest';
import {
  classifyModelFailure,
  classifyProviderLimitNotice,
  classifyProviderRateLimitType,
  extractHttpStatus,
  parseRetryAfterMs,
} from '../src/model-failure-classifier.js';
import { classifyDurableFailure } from '../src/personal-agent/durable-failure.js';
import { isApiError } from '../src/agent-output-parser.js';

describe('unified model failure classifier', () => {
  test('classifies all core failure categories and blast radii accurately', () => {
    expect(
      classifyModelFailure({
        status: 429,
        retryAfterHeader: '30',
        message: 'Too many requests',
      }),
    ).toMatchObject({
      category: 'rate_limit',
      scope: 'account',
      httpStatus: 429,
      retryAfterMs: 30_000,
      retryable: true,
      recommendedAction: 'retry_with_backoff',
      circuitBreakerImpact: 'increment',
    });

    expect(
      classifyModelFailure({
        status: 529,
        message: 'overloaded_error: Overloaded',
      }),
    ).toMatchObject({
      category: 'overloaded',
      scope: 'account',
      httpStatus: 529,
      retryable: true,
      recommendedAction: 'failover_provider',
      circuitBreakerImpact: 'increment',
    });

    expect(
      classifyModelFailure({
        status: 402,
        message: 'insufficient_quota: billing limit reached',
      }),
    ).toMatchObject({
      category: 'quota_exhausted',
      scope: 'account',
      retryable: false,
      recommendedAction: 'failover_provider',
      circuitBreakerImpact: 'open_immediate',
    });

    expect(
      classifyModelFailure({
        status: 401,
        message: 'Unauthorized invalid Bearer sk-secret1234567890',
      }),
    ).toMatchObject({
      category: 'auth_error',
      scope: 'account',
      retryable: false,
      circuitBreakerImpact: 'open_immediate',
    });
    expect(
      classifyModelFailure({
        status: 401,
        message: 'Bearer sk-secret1234567890',
      }).sanitizedMessage,
    ).not.toContain('sk-secret1234567890');

    expect(
      classifyModelFailure({
        status: 403,
        message: 'model not available in your country',
      }),
    ).toMatchObject({
      category: 'region_blocked',
      scope: 'account',
      httpStatus: 403,
      retryable: false,
      circuitBreakerImpact: 'open_immediate',
    });

    expect(
      classifyModelFailure({
        status: 404,
        message: 'The model gpt-99 does not exist',
      }),
    ).toMatchObject({
      category: 'model_not_found',
      scope: 'model',
      retryable: false,
      recommendedAction: 'fallback_model',
      circuitBreakerImpact: 'none',
    });

    expect(
      classifyModelFailure({
        status: 400,
        message:
          "context_length_exceeded: This model's maximum context length is 128000 tokens",
      }),
    ).toMatchObject({
      category: 'context_overflow',
      scope: 'request',
      retryable: false,
      recommendedAction: 'compact_context',
      circuitBreakerImpact: 'none',
    });

    expect(
      classifyModelFailure({
        networkCode: 'ECONNRESET',
        message: 'Connection error',
      }),
    ).toMatchObject({
      category: 'network_transient',
      scope: 'account',
      retryable: true,
      circuitBreakerImpact: 'increment',
    });

    expect(
      classifyModelFailure({
        status: 400,
        message: 'Malformed tool schema property foo',
      }),
    ).toMatchObject({
      category: 'invalid_request',
      scope: 'request',
      retryable: false,
      recommendedAction: 'terminal',
      circuitBreakerImpact: 'none',
    });
  });

  test('parses Retry-After seconds, HTTP dates, and inline text with bounds', () => {
    const now = Date.parse('2026-12-01T12:00:00.000Z');
    expect(parseRetryAfterMs('45', null, now)).toBe(45_000);
    expect(parseRetryAfterMs('0.2', null, now)).toBe(1_000);
    expect(parseRetryAfterMs('999999', null, now)).toBe(3_600_000);
    expect(
      parseRetryAfterMs('Tue, 01 Dec 2026 12:01:30 GMT', null, now),
    ).toBe(90_000);
    expect(
      parseRetryAfterMs(null, 'Rate limited, retry after 2 minutes please', now),
    ).toBe(120_000);
    expect(
      parseRetryAfterMs(null, 'Please try again in 12 seconds.', now),
    ).toBe(12_000);
  });

  test('structured limit types and banners map blast radius safely', () => {
    expect(classifyProviderRateLimitType('seven_day_opus')).toBe('model');
    expect(classifyProviderRateLimitType('seven_day_overage_included')).toBe(
      'model',
    );
    expect(classifyProviderRateLimitType('five_hour')).toBe('account');
    expect(
      classifyProviderLimitNotice("You've reached your storage limit."),
    ).toBeNull();
    expect(
      classifyProviderLimitNotice("You've reached your Opus limit. /model to switch models"),
    ).toBe('model');
  });

  test('integrates with classifyDurableFailure hints and protects isApiError from context_overflow', () => {
    const overflow = classifyDurableFailure(
      'model_error',
      'HTTP 400: prompt is too long: 210000 tokens > 200000 maximum context length',
    );
    expect(overflow).toMatchObject({
      kind: 'provider',
      status: 400,
      retryable: false,
      category: 'context_overflow',
      scope: 'request',
      recommendedAction: 'compact_context',
    });
    expect(overflow.hint).toContain('压缩上下文');

    const rateLimited = classifyDurableFailure(
      'model_error',
      'HTTP 429 rate limit exceeded; retry after 25s',
    );
    expect(rateLimited).toMatchObject({
      kind: 'provider',
      status: 429,
      retryable: true,
      category: 'rate_limit',
      retryAfterMs: 25_000,
    });
    expect(rateLimited.hint).toContain('25 秒');

    expect(isApiError('context_length_exceeded: prompt is too long')).toBe(false);
    expect(isApiError('HTTP 529 overloaded_error')).toBe(true);
    expect(
      extractHttpStatus('Tool command failed on line 429: file not found'),
    ).toBeNull();
    expect(extractHttpStatus('HTTP/1.1 429 Too Many Requests')).toBe(429);
    expect(extractHttpStatus('429: {"message":"rate limited"}')).toBe(429);
    expect(isApiError('Tool command failed on line 429: file not found')).toBe(
      false,
    );
    expect(isApiError('Tool command failed: Request timed out.')).toBe(false);
    expect(isApiError('model not available in your country')).toBe(true);
  });
});
