export type ModelFailureCategory =
  | 'rate_limit'
  | 'overloaded'
  | 'quota_exhausted'
  | 'auth_error'
  | 'region_blocked'
  | 'model_not_found'
  | 'context_overflow'
  | 'network_transient'
  | 'invalid_request'
  | 'unknown';

export type ModelFailureScope = 'account' | 'model' | 'request';

export type ModelFailureAction =
  | 'retry_with_backoff'
  | 'fallback_model'
  | 'failover_provider'
  | 'compact_context'
  | 'terminal';

export type CircuitBreakerImpact = 'none' | 'increment' | 'open_immediate';

export type ProviderLimitScope = 'account' | 'model';

export type ProviderRateLimitType =
  | 'five_hour'
  | 'seven_day'
  | 'seven_day_opus'
  | 'seven_day_sonnet'
  | 'seven_day_overage_included'
  | 'overage'
  | (string & {});

export interface ModelFailureClassification {
  category: ModelFailureCategory;
  scope: ModelFailureScope;
  httpStatus: number | null;
  retryAfterMs: number | null;
  retryable: boolean;
  recommendedAction: ModelFailureAction;
  circuitBreakerImpact: CircuitBreakerImpact;
  sanitizedMessage: string;
}

const MAX_FAILURE_MESSAGE = 220;
const MIN_RETRY_AFTER_MS = 1_000;
const MAX_RETRY_AFTER_MS = 3_600_000;

const MODEL_LIMIT_LABELS = new Set(['opus', 'sonnet', 'fable 5']);
const ACCOUNT_LIMIT_LABELS = new Set([
  '',
  'session',
  'weekly',
  'usage',
  'monthly spend',
  'org monthly',
  'organization monthly',
]);

const TRANSIENT_NETWORK_CODES = new Set([
  'UND_ERR_INVALID_ARG',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
]);

/** Remove credentials and control characters from a provider/runtime error. */
export function sanitizeModelFailureText(
  value: unknown,
  limit = MAX_FAILURE_MESSAGE,
): string {
  if (value === null || value === undefined) return '';
  let text = String(value)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '';
  text = text
    .replace(/\b(bearer)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [redacted]')
    .replace(/\b(sk|pk|rk)-[A-Za-z0-9_-]{6,}/g, '[redacted]')
    .replace(
      /((?:api[_-]?key|access[_-]?token|secret|authorization|cookie)\s*[:=]\s*)[^\s,;]+/gi,
      '$1[redacted]',
    )
    .replace(
      /([?&](?:key|api[_-]?key|token|access[_-]?token|signature)=)[^&\s]+/gi,
      '$1[redacted]',
    )
    // Opaque provider tokens; keep ordinary words and model ids intact.
    .replace(/\b[A-Za-z0-9+/_-]{40,}={0,2}\b/g, '[redacted]');
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

export function extractHttpStatus(text: string): number | null {
  const patterns = [
    /\b(?:http(?:\/[\d.]+)?|status(?:\s*code)?)[\s:=-]*(4\d\d|5\d\d)\b/i,
    /^\s*(4\d\d|5\d\d)(?:\s*[:\-–]|\s+(?:bad request|unauthorized|payment required|forbidden|not found|request timeout|payload too large|too many requests|internal server error|bad gateway|service unavailable|gateway timeout|overloaded|error|rate|quota))/im,
    /\b(400|401|402|403|404|408|413|429|500|502|503|504|529)\s+(?:bad request|unauthorized|payment required|forbidden|not found|request timeout|payload too large|too many requests|internal server error|bad gateway|service unavailable|gateway timeout|overloaded)\b/i,
    /\b(?:error|failed|returned|got|response|code)\s*[:(\[]\s*(4\d\d|5\d\d)\b/i,
    /\b(4\d\d|5\d\d)\s+(?:http|status)\b/i,
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match) return Number.parseInt(match[1], 10);
  }
  return null;
}

function clampRetryAfterMs(ms: number): number | null {
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, Math.round(ms)));
}

function unitMultiplierMs(unit: string | undefined): number {
  const lower = (unit ?? 's').toLowerCase();
  if (lower.startsWith('ms') || lower.startsWith('millisecond')) return 1;
  if (lower.startsWith('h')) return 3_600_000;
  if (lower.startsWith('m')) return 60_000;
  return 1_000;
}

export function parseRetryAfterMs(
  headerValue?: string | null,
  messageText?: string | null,
  now = Date.now(),
): number | null {
  const header = headerValue?.trim();
  if (header) {
    if (/^\d+(?:\.\d+)?$/.test(header)) {
      return clampRetryAfterMs(Number.parseFloat(header) * 1_000);
    }
    const timestamp = Date.parse(header);
    if (Number.isFinite(timestamp) && timestamp > now) {
      return clampRetryAfterMs(timestamp - now);
    }
  }

  const text = messageText?.trim();
  if (text) {
    const retryAfterMatch = text.match(
      /\bretry[- ]after\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec|seconds?|m|min|minutes?|h|hours?)?\b/i,
    );
    if (retryAfterMatch) {
      const value = Number.parseFloat(retryAfterMatch[1]);
      return clampRetryAfterMs(value * unitMultiplierMs(retryAfterMatch[2]));
    }
    const waitMatch = text.match(
      /\b(?:try again|wait)\s+(?:in\s+)?(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec|seconds?|m|min|minutes?|h|hours?)\b/i,
    );
    if (waitMatch) {
      const value = Number.parseFloat(waitMatch[1]);
      return clampRetryAfterMs(value * unitMultiplierMs(waitMatch[2]));
    }
  }

  return null;
}

export function classifyProviderRateLimitType(
  rateLimitType: ProviderRateLimitType | undefined,
): ProviderLimitScope {
  switch (rateLimitType) {
    case 'seven_day_opus':
    case 'seven_day_sonnet':
    case 'seven_day_overage_included':
      return 'model';
    case 'five_hour':
    case 'seven_day':
    case 'overage':
    default:
      return 'account';
  }
}

function hasKnownLimitNoticeTail(tail: string): boolean {
  const normalized = tail.trim();
  if (!normalized || /^[.!]$/.test(normalized)) return true;
  if (/^[.!]?\s*\/model\s+to\s+switch\s+models?[.!]?$/i.test(normalized)) {
    return true;
  }
  return /^[.!]?\s*(?:[·•—–-]\s*)?resets?\b.{0,160}$/i.test(normalized);
}

/**
 * Strict grammar-anchored detector for standalone quota/limit banners returned
 * as assistant text rather than ordinary technical replies.
 */
export function classifyProviderLimitNotice(
  result: string | null,
): ProviderLimitScope | null {
  if (!result) return null;
  const normalized = result.trim().replace(/\s+/g, ' ');
  if (!normalized || normalized.length > 400) return null;

  const direct = normalized.match(
    /^you(?:'ve| have)\s+(?:hit|reached)\s+your(?:\s+(session|weekly|usage|monthly\s+spend|org\s+monthly|organization\s+monthly|opus|sonnet|fable\s+5))?\s+limit\b(.*)$/i,
  );
  if (direct && hasKnownLimitNoticeTail(direct[2] ?? '')) {
    const label = (direct[1] ?? '').toLowerCase().replace(/\s+/g, ' ');
    if (MODEL_LIMIT_LABELS.has(label)) return 'model';
    if (ACCOUNT_LIMIT_LABELS.has(label)) return 'account';
  }

  if (/^you(?:'re| are)\s+out\s+of\s+extra\s+usage\b(.*)$/i.test(normalized)) {
    const tail = normalized.replace(
      /^you(?:'re| are)\s+out\s+of\s+extra\s+usage\b/i,
      '',
    );
    return hasKnownLimitNoticeTail(tail) ? 'account' : null;
  }
  if (
    /^(?:claude\s+)?usage\s+limit\s+reached\b(?:[.!]?\s+your\s+(?:usage\s+)?limit\s+will\s+reset(?:\s+at)?\b.{0,160})?[.!]?$/i.test(
      normalized,
    )
  ) {
    return 'account';
  }
  if (
    /^upgrade\s+to\s+(?:increase|raise)\s+your\s+usage\s+limit\b(.*)$/i.test(
      normalized,
    )
  ) {
    const tail = normalized.replace(
      /^upgrade\s+to\s+(?:increase|raise)\s+your\s+usage\s+limit\b/i,
      '',
    );
    return hasKnownLimitNoticeTail(tail) ? 'account' : null;
  }
  if (
    /^your\s+(?:usage\s+)?limit\s+will\s+reset(?:\s+at)?\b.{0,160}$/i.test(
      normalized,
    )
  ) {
    return 'account';
  }
  return null;
}

export function classifyModelFailure(input: {
  message?: unknown;
  status?: number | null;
  retryAfterHeader?: string | null;
  networkCode?: string | null;
  rateLimitType?: ProviderRateLimitType | null;
  assistantError?: string | null;
  now?: number;
}): ModelFailureClassification {
  const sanitizedMessage = sanitizeModelFailureText(input.message);
  const httpStatus =
    typeof input.status === 'number' && Number.isInteger(input.status)
      ? input.status
      : extractHttpStatus(sanitizedMessage);
  const retryAfterMs = parseRetryAfterMs(
    input.retryAfterHeader,
    sanitizedMessage,
    input.now,
  );
  const lower = sanitizedMessage.toLowerCase();
  const assistantError = input.assistantError?.trim().toLowerCase() ?? '';
  const netCode = input.networkCode?.trim().toUpperCase() ?? '';

  // 1. Explicit structured rate-limit signal.
  if (input.rateLimitType !== undefined && input.rateLimitType !== null) {
    const limitScope = classifyProviderRateLimitType(input.rateLimitType);
    if (limitScope === 'model') {
      return {
        category: 'rate_limit',
        scope: 'model',
        httpStatus,
        retryAfterMs,
        retryable: true,
        recommendedAction: 'fallback_model',
        circuitBreakerImpact: 'none',
        sanitizedMessage,
      };
    }
    return {
      category: 'rate_limit',
      scope: 'account',
      httpStatus,
      retryAfterMs,
      retryable: true,
      recommendedAction: 'failover_provider',
      circuitBreakerImpact: 'open_immediate',
      sanitizedMessage,
    };
  }

  // 2. Standalone quota/limit banner returned as text.
  const bannerScope = classifyProviderLimitNotice(sanitizedMessage);
  if (bannerScope === 'model') {
    return {
      category: 'rate_limit',
      scope: 'model',
      httpStatus,
      retryAfterMs,
      retryable: true,
      recommendedAction: 'fallback_model',
      circuitBreakerImpact: 'none',
      sanitizedMessage,
    };
  }
  if (bannerScope === 'account') {
    return {
      category: 'quota_exhausted',
      scope: 'account',
      httpStatus,
      retryAfterMs,
      retryable: false,
      recommendedAction: 'failover_provider',
      circuitBreakerImpact: 'open_immediate',
      sanitizedMessage,
    };
  }

  // 3. Request-scoped context window overflow (never quarantine provider).
  if (
    /context[_ ]length[_ ]exceeded|maximum context length|prompt is too long|too many tokens|input is too long|exceeds the context limit|request too large|max[_ ]tokens[_ ]exceeded/.test(
      lower,
    ) ||
    httpStatus === 413
  ) {
    return {
      category: 'context_overflow',
      scope: 'request',
      httpStatus,
      retryAfterMs,
      retryable: false,
      recommendedAction: 'compact_context',
      circuitBreakerImpact: 'none',
      sanitizedMessage,
    };
  }

  // 4. Region / geo block.
  if (
    /not available in your country|unsupported country|country, region, or territory not supported|region[^\n]{0,40}(not supported|blocked|restricted)/.test(
      lower,
    )
  ) {
    return {
      category: 'region_blocked',
      scope: 'account',
      httpStatus,
      retryAfterMs,
      retryable: false,
      recommendedAction: 'failover_provider',
      circuitBreakerImpact: 'open_immediate',
      sanitizedMessage,
    };
  }

  // 5. Billing / quota exhaustion.
  if (
    assistantError === 'billing_error' ||
    httpStatus === 402 ||
    /quota\s+(exceeded|exhausted)|insufficient[_ ]?quota|billing\s+(error|issue|limit)|credits?\s+(exhausted|insufficient)|out of extra usage|payment required/.test(
      lower,
    )
  ) {
    return {
      category: 'quota_exhausted',
      scope: 'account',
      httpStatus,
      retryAfterMs,
      retryable: false,
      recommendedAction: 'failover_provider',
      circuitBreakerImpact: 'open_immediate',
      sanitizedMessage,
    };
  }

  // 6. Auth / credential / org permission failure.
  if (
    assistantError === 'authentication_failed' ||
    assistantError === 'oauth_org_not_allowed' ||
    httpStatus === 401 ||
    httpStatus === 403 ||
    /unauthorized|forbidden|permission denied|access denied|invalid[_ -]?api[_ -]?key|authentication\s*(failed|error|required)?|\bapi[_ ]?key\b.*\b(invalid|missing|expired|required)\b/.test(
      lower,
    )
  ) {
    return {
      category: 'auth_error',
      scope: 'account',
      httpStatus,
      retryAfterMs,
      retryable: false,
      recommendedAction: 'failover_provider',
      circuitBreakerImpact: 'open_immediate',
      sanitizedMessage,
    };
  }

  // 7. Model missing / unsupported on this provider.
  if (
    assistantError === 'model_not_found' ||
    /model[^\n]{0,40}(not available|not found|not support|does not exist|deprecated)|no such model|unknown model|invalid model/.test(
      lower,
    ) ||
    (httpStatus === 404 && /model|not found/.test(lower))
  ) {
    return {
      category: 'model_not_found',
      scope: 'model',
      httpStatus,
      retryAfterMs,
      retryable: false,
      recommendedAction: 'fallback_model',
      circuitBreakerImpact: 'none',
      sanitizedMessage,
    };
  }

  // 8. Provider overloaded (529 / 503).
  if (
    assistantError === 'overloaded' ||
    httpStatus === 529 ||
    httpStatus === 503 ||
    /\boverloaded\b|service unavailable|temporarily overloaded/.test(lower)
  ) {
    return {
      category: 'overloaded',
      scope: 'account',
      httpStatus,
      retryAfterMs,
      retryable: true,
      recommendedAction: 'failover_provider',
      circuitBreakerImpact: 'increment',
      sanitizedMessage,
    };
  }

  // 9. Rate limit (429 / RPM / TPM).
  if (
    assistantError === 'rate_limit' ||
    httpStatus === 429 ||
    /rate[_ ]?limit|too many requests|requests per minute|tokens per minute/.test(
      lower,
    )
  ) {
    return {
      category: 'rate_limit',
      scope: 'account',
      httpStatus,
      retryAfterMs,
      retryable: true,
      recommendedAction: 'retry_with_backoff',
      circuitBreakerImpact: 'increment',
      sanitizedMessage,
    };
  }

  // 10. Transient network / 5xx server failure.
  if (
    assistantError === 'server_error' ||
    httpStatus === 408 ||
    httpStatus === 500 ||
    httpStatus === 502 ||
    httpStatus === 504 ||
    (httpStatus !== null && httpStatus >= 500) ||
    (netCode && TRANSIENT_NETWORK_CODES.has(netCode)) ||
    /timeout|timed out|econn|network|socket|connection error|connection (refused|reset)|enotfound|eai_again|temporarily|try again|internal server error|bad gateway|gateway timeout|endpoint is unavailable/.test(
      lower,
    )
  ) {
    return {
      category: 'network_transient',
      scope: 'account',
      httpStatus,
      retryAfterMs,
      retryable: true,
      recommendedAction: 'retry_with_backoff',
      circuitBreakerImpact: 'increment',
      sanitizedMessage,
    };
  }

  // 11. Other 4xx / invalid request (request-scoped; do not trip circuit).
  if (
    assistantError === 'invalid_request' ||
    (httpStatus !== null && httpStatus >= 400 && httpStatus < 500)
  ) {
    return {
      category: 'invalid_request',
      scope: 'request',
      httpStatus,
      retryAfterMs,
      retryable: false,
      recommendedAction: 'terminal',
      circuitBreakerImpact: 'none',
      sanitizedMessage,
    };
  }

  // 12. Unknown failure.
  return {
    category: 'unknown',
    scope: 'account',
    httpStatus,
    retryAfterMs,
    retryable: true,
    recommendedAction: 'retry_with_backoff',
    circuitBreakerImpact: 'none',
    sanitizedMessage,
  };
}
