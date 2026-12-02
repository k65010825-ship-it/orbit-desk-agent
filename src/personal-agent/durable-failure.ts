/**
 * User-visible Durable run failure classification.
 *
 * The provider/runtime error is sanitized before it is persisted, broadcast or
 * rendered. Only the short message and HTTP status are kept so a failure card
 * can explain what happened without leaking credentials or raw payloads.
 */

import {
  classifyModelFailure,
  extractHttpStatus,
  sanitizeModelFailureText,
  type ModelFailureAction,
  type ModelFailureCategory,
  type ModelFailureScope,
} from '../model-failure-classifier.js';

export type DurableFailureKind =
  | 'provider'
  | 'runtime'
  | 'stalled'
  | 'aborted'
  | 'unknown';

export type DurableFailure = {
  kind: DurableFailureKind;
  /** HTTP status when the provider reported one. */
  status: number | null;
  /** Short, sanitized provider/runtime message. */
  message: string;
  /** Whether repeating the same input can plausibly succeed. */
  retryable: boolean;
  /** Suggested next step, already localized. */
  hint: string;
  /** Fine-grained failure category for circuit-breaker / compaction / routing. */
  category?: ModelFailureCategory;
  /** Failure blast radius ('account' | 'model' | 'request'). */
  scope?: ModelFailureScope;
  /** Parsed server backoff window in ms when reported via Retry-After. */
  retryAfterMs?: number | null;
  /** Recommended recovery action for the runtime orchestrator. */
  recommendedAction?: ModelFailureAction;
};

/** Remove credentials and control characters from a provider/runtime error. */
export const sanitizeRuntimeFailureText = sanitizeModelFailureText;

function nonRetryableHint(): string {
  return '请检查模型配置、服务地区或网络设置后再试。';
}

function retryableHint(): string {
  return '可以稍后发送「重试」，或检查网络后重新发送上一条。';
}

function hintForClassification(input: {
  category: ModelFailureCategory;
  retryable: boolean;
  retryAfterMs: number | null;
}): string {
  if (input.category === 'context_overflow') {
    return '当前上下文超出模型窗口上限，请压缩上下文或缩短输入后再试。';
  }
  if (input.category === 'quota_exhausted') {
    return '当前模型服务额度或配额已用尽，请检查账单配额或切换可用模型配置。';
  }
  if (input.category === 'rate_limit' && input.retryAfterMs !== null) {
    const seconds = Math.max(1, Math.ceil(input.retryAfterMs / 1000));
    return `请求触发限流，请约 ${seconds} 秒后发送「重试」，或切换备用模型。`;
  }
  return input.retryable ? retryableHint() : nonRetryableHint();
}

function providerFailure(
  message: string,
  status: number | null,
): DurableFailure {
  const classified = classifyModelFailure({ message, status });
  const retryable =
    classified.category === 'unknown' ? true : classified.retryable;
  return {
    kind: 'provider',
    status: classified.httpStatus,
    message,
    retryable,
    hint: hintForClassification({
      category: classified.category,
      retryable,
      retryAfterMs: classified.retryAfterMs,
    }),
    category: classified.category,
    scope: classified.scope,
    retryAfterMs: classified.retryAfterMs,
    recommendedAction: classified.recommendedAction,
  };
}

/**
 * Classify a committed Durable input terminal. `reason` is the native
 * submission reason (`model_error`, `no_model`, `aborted`, ...); `detail`
 * carries the provider/runtime text when pi-durable recorded one.
 */
export function classifyDurableFailure(
  reason: string | null | undefined,
  detail: unknown = null,
): DurableFailure {
  const rawReason = (reason ?? '').trim();
  const message = sanitizeRuntimeFailureText(detail);
  const normalized = rawReason.toLowerCase();

  if (normalized === 'no_model') {
    return {
      kind: 'provider',
      status: null,
      message: message || '没有可用的模型配置',
      retryable: false,
      hint: '请先在设置中配置可用的模型，再重新发送。',
      category: 'model_not_found',
      scope: 'model',
      retryAfterMs: null,
      recommendedAction: 'terminal',
    };
  }
  if (normalized === 'model_error' || normalized === 'provider_error') {
    const status = extractHttpStatus(message);
    return providerFailure(message || '模型服务返回错误', status);
  }
  if (normalized === 'stalled' || normalized === 'timeout') {
    return {
      kind: 'stalled',
      status: null,
      message: message || '长时间无响应',
      retryable: true,
      hint: retryableHint(),
      category: 'network_transient',
      scope: 'account',
      retryAfterMs: null,
      recommendedAction: 'retry_with_backoff',
    };
  }
  if (
    normalized === 'aborted' ||
    normalized === 'cancelled' ||
    normalized === 'canceled'
  ) {
    return {
      kind: 'aborted',
      status: null,
      message: message || '执行已停止',
      retryable: true,
      hint: retryableHint(),
    };
  }
  if (
    normalized === 'runner_exit' ||
    normalized === 'container_exit' ||
    normalized === 'faulted'
  ) {
    return {
      kind: 'runtime',
      status: null,
      message: message || '执行进程异常退出',
      retryable: true,
      hint: retryableHint(),
    };
  }
  const status = extractHttpStatus(message);
  if (status !== null) return providerFailure(message, status);
  return {
    kind: message ? 'runtime' : 'unknown',
    status: null,
    message,
    retryable: true,
    hint: retryableHint(),
  };
}

/** Terminal failure copy stored as the assistant message for a failed input. */
export function durableFailureAnswer(failure: DurableFailure): string {
  const detail = failure.message ? `：${failure.message}` : '';
  const prefix = failure.status
    ? `模型服务返回 HTTP ${failure.status}`
    : failure.kind === 'stalled'
      ? '运行长时间没有响应'
      : failure.kind === 'aborted'
        ? '执行已停止'
        : failure.kind === 'provider'
          ? '模型服务返回错误'
          : '执行中断';
  return `这项工作没有完成。${prefix}${detail}。${failure.hint}`;
}
