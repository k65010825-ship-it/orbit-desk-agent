import type { IpcInputMessage } from './ipc-delivery.js';

export type ProviderLimitScope = 'account' | 'model';

export type ProviderRateLimitType =
  | 'five_hour'
  | 'seven_day'
  | 'seven_day_opus'
  | 'seven_day_sonnet'
  | 'seven_day_overage_included'
  | 'overage'
  | (string & {});

export type ProviderAssistantError =
  | 'authentication_failed'
  | 'oauth_org_not_allowed'
  | 'billing_error'
  | 'rate_limit'
  | 'overloaded'
  | 'model_not_found'
  | 'server_error'
  | 'invalid_request'
  | 'max_output_tokens'
  | (string & {});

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

/**
 * `seven_day_overage_included` is the rateLimitType emitted for model-specific
 * quota walls. Callers may switch models, but must not quarantine the whole
 * provider profile.
 */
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

function hasKnownNoticeTail(tail: string): boolean {
  const normalized = tail.trim();
  if (!normalized || /^[.!]$/.test(normalized)) return true;
  if (/^[.!]?\s*\/model\s+to\s+switch\s+models?[.!]?$/i.test(normalized)) {
    return true;
  }
  return /^[.!]?\s*(?:[·•—–-]\s*)?resets?\b.{0,160}$/i.test(normalized);
}

/**
 * Anchored text detector for standalone limit banners. Arbitrary qualifiers
 * are rejected so normal technical replies never trip provider health.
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
  if (direct && hasKnownNoticeTail(direct[2] ?? '')) {
    const label = (direct[1] ?? '').toLowerCase().replace(/\s+/g, ' ');
    if (MODEL_LIMIT_LABELS.has(label)) return 'model';
    if (ACCOUNT_LIMIT_LABELS.has(label)) return 'account';
  }

  if (/^you(?:'re| are)\s+out\s+of\s+extra\s+usage\b(.*)$/i.test(normalized)) {
    const tail = normalized.replace(
      /^you(?:'re| are)\s+out\s+of\s+extra\s+usage\b/i,
      '',
    );
    return hasKnownNoticeTail(tail) ? 'account' : null;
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
    return hasKnownNoticeTail(tail) ? 'account' : null;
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

export type ProviderLimitAction =
  | 'none'
  | 'provider_failure'
  | 'model_fallback'
  | 'surface_result';

export function decideProviderLimitAction(input: {
  structuredRejection?: { rateLimitType?: ProviderRateLimitType };
  result: string | null;
  canFallback: boolean;
}): { scope: ProviderLimitScope | null; action: ProviderLimitAction } {
  const scope = input.structuredRejection
    ? classifyProviderRateLimitType(input.structuredRejection.rateLimitType)
    : classifyProviderLimitNotice(input.result);
  if (scope === 'account') {
    return { scope, action: 'provider_failure' };
  }
  if (scope === 'model') {
    return {
      scope,
      action: input.canFallback ? 'model_fallback' : 'surface_result',
    };
  }
  return { scope: null, action: 'none' };
}

export function isProviderLimitNotice(result: string | null): boolean {
  return classifyProviderLimitNotice(result) !== null;
}

const ACCOUNT_PROVIDER_ASSISTANT_ERRORS = new Set<string>([
  'authentication_failed',
  'oauth_org_not_allowed',
  'billing_error',
  'rate_limit',
  'overloaded',
  'model_not_found',
  'server_error',
]);

export function isAccountProviderAssistantError(
  error: ProviderAssistantError | undefined,
): error is ProviderAssistantError {
  return !!error && ACCOUNT_PROVIDER_ASSISTANT_ERRORS.has(error);
}

export interface PiProviderErrorDecision {
  scope: 'account' | 'model' | 'request';
  category:
    | 'rate_limit'
    | 'overloaded'
    | 'quota_exhausted'
    | 'auth_error'
    | 'region_blocked'
    | 'model_not_found'
    | 'context_overflow'
    | 'network_transient'
    | 'invalid_request';
  shouldFallbackModel: boolean;
  shouldReportProviderFailure: boolean;
}

/**
 * Classify a Pi Coding Agent runner error into blast radius and control action.
 * Never quarantines the provider for context overflow or invalid request inputs.
 */
export function classifyPiProviderError(
  errorText: string | null | undefined,
): PiProviderErrorDecision {
  const text = (errorText ?? '').trim();
  const banner = classifyProviderLimitNotice(text);
  if (banner === 'model') {
    return {
      scope: 'model',
      category: 'rate_limit',
      shouldFallbackModel: true,
      shouldReportProviderFailure: false,
    };
  }
  if (banner === 'account') {
    return {
      scope: 'account',
      category: 'quota_exhausted',
      shouldFallbackModel: false,
      shouldReportProviderFailure: true,
    };
  }

  const lower = text.toLowerCase();
  if (
    /context[_ ]length[_ ]exceeded|maximum context length|prompt is too long|too many tokens|input is too long|exceeds the context limit|request too large|max[_ ]tokens[_ ]exceeded|\b413\b/.test(
      lower,
    )
  ) {
    return {
      scope: 'request',
      category: 'context_overflow',
      shouldFallbackModel: false,
      shouldReportProviderFailure: false,
    };
  }
  if (
    /model[^\n]{0,40}(not available|not found|not support|does not exist|deprecated)|no such model|unknown model|invalid model|\b404\b[^\n]{0,40}model/.test(
      lower,
    )
  ) {
    return {
      scope: 'model',
      category: 'model_not_found',
      shouldFallbackModel: true,
      shouldReportProviderFailure: false,
    };
  }
  if (
    /not available in your country|unsupported country|country, region, or territory not supported/.test(
      lower,
    )
  ) {
    return {
      scope: 'account',
      category: 'region_blocked',
      shouldFallbackModel: false,
      shouldReportProviderFailure: true,
    };
  }
  if (
    /quota\s+(exceeded|exhausted)|insufficient[_ ]?quota|billing\s+(error|issue|limit)|credits?\s+(exhausted|insufficient)|\b402\b/.test(
      lower,
    )
  ) {
    return {
      scope: 'account',
      category: 'quota_exhausted',
      shouldFallbackModel: false,
      shouldReportProviderFailure: true,
    };
  }
  if (
    /\b(401|403)\b|unauthorized|forbidden|invalid[_ -]?api[_ -]?key|authentication\s*(failed|error|required)?/.test(
      lower,
    )
  ) {
    return {
      scope: 'account',
      category: 'auth_error',
      shouldFallbackModel: false,
      shouldReportProviderFailure: true,
    };
  }
  if (/\b(529|503)\b|\boverloaded\b|service unavailable/.test(lower)) {
    return {
      scope: 'account',
      category: 'overloaded',
      shouldFallbackModel: false,
      shouldReportProviderFailure: true,
    };
  }
  if (
    /\b429\b|rate[_ ]?limit|too many requests|requests per minute|tokens per minute/.test(
      lower,
    )
  ) {
    return {
      scope: 'account',
      category: 'rate_limit',
      shouldFallbackModel: false,
      shouldReportProviderFailure: true,
    };
  }
  if (
    /\b(408|500|502|504)\b|timeout|timed out|econnreset|econnrefused|etimedout|enotfound|connection error/.test(
      lower,
    )
  ) {
    return {
      scope: 'account',
      category: 'network_transient',
      shouldFallbackModel: false,
      shouldReportProviderFailure: true,
    };
  }
  return {
    scope: 'request',
    category: 'invalid_request',
    shouldFallbackModel: false,
    shouldReportProviderFailure: false,
  };
}

/**
 * Per-process model state. Once the primary tier is exhausted, all later warm
 * IPC turns stay on the fallback tier instead of paying one failed call each.
 */
export class ProviderFallbackModelState {
  readonly primaryModel: string;
  readonly fallbackModel: string;
  private fallbackActive = false;

  constructor(primaryModel: string, fallbackModel?: string) {
    this.primaryModel = primaryModel.trim();
    this.fallbackModel = fallbackModel?.trim() ?? '';
  }

  get activeModelOverride(): string | undefined {
    return this.fallbackActive ? this.fallbackModel : undefined;
  }

  get canActivateFallback(): boolean {
    return (
      !this.fallbackActive &&
      !!this.fallbackModel &&
      this.fallbackModel !== this.primaryModel
    );
  }

  activateForScope(scope: ProviderLimitScope): boolean {
    if (scope !== 'model' || !this.canActivateFallback) {
      return false;
    }
    this.fallbackActive = true;
    return true;
  }

  activateForResult(result: string | null): boolean {
    const scope = classifyProviderLimitNotice(result);
    return scope !== null && this.activateForScope(scope);
  }
}

export interface ProviderFallbackRetryTurn {
  prompt: string;
  images?: Array<{ data: string; mimeType?: string }>;
  ipcMessages: IpcInputMessage[];
  laterIpcMessages: IpcInputMessage[];
  turnId?: string;
  sessionIdBeforeTurn?: string;
  resumeAt?: string;
}

function inputFromMessages(messages: IpcInputMessage[]): {
  prompt: string;
  images?: Array<{ data: string; mimeType?: string }>;
} {
  const images = messages.flatMap((message) => message.images || []);
  return {
    prompt: messages.map((message) => message.text).join('\n'),
    images: images.length > 0 ? images : undefined,
  };
}

export class ProviderFallbackTurnLedger {
  private current: {
    prompt: string;
    images?: Array<{ data: string; mimeType?: string }>;
    sessionIdBeforeTurn?: string;
    resumeAt?: string;
  };
  private nextSessionId?: string;
  private nextResumeAt?: string;

  constructor(input: {
    prompt: string;
    images?: Array<{ data: string; mimeType?: string }>;
    sessionId?: string;
    resumeAt?: string;
  }) {
    this.current = {
      prompt: input.prompt,
      images: input.images,
      sessionIdBeforeTurn: input.sessionId,
      resumeAt: input.resumeAt,
    };
    this.nextSessionId = input.sessionId;
    this.nextResumeAt = input.resumeAt;
  }

  acceptCurrentTurn(messages: IpcInputMessage[]): void {
    this.current = {
      ...inputFromMessages(messages),
      sessionIdBeforeTurn: this.nextSessionId,
      resumeAt: this.nextResumeAt,
    };
  }

  completeHealthyTurn(input: {
    sessionId?: string;
    resumeAt?: string;
    nextTurnMessages: IpcInputMessage[];
  }): void {
    this.nextSessionId = input.sessionId;
    this.nextResumeAt = input.resumeAt || this.nextResumeAt;
    if (input.nextTurnMessages.length > 0) {
      this.acceptCurrentTurn(input.nextTurnMessages);
    }
  }

  snapshotFailure(input: {
    ipcMessages: IpcInputMessage[];
    laterIpcMessages: IpcInputMessage[];
    turnId?: string;
  }): ProviderFallbackRetryTurn {
    return {
      ...this.current,
      ipcMessages: [...input.ipcMessages],
      laterIpcMessages: [...input.laterIpcMessages],
      turnId: input.turnId,
    };
  }
}
