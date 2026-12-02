/**
 * Unified context window resolution and layered compaction policy calculator.
 * Container-runner mirror of the shared Context Engineering protocol.
 */

export interface ResolvedCompactionPolicy {
  enabled: boolean;
  contextWindow: number;
  blockingTriggerTokens: number;
  reserveTokens: number;
  keepRecentTokens: number;
  backgroundTokens: number;
  microCompactTriggerTokens: number;
  summarizerInputBudgetTokens: number;
  source: 'percentage' | 'window' | 'default';
}

export interface ResolveCompactionPolicyInput {
  enabled?: boolean;
  contextWindow: number;
  autoCompactPercentage?: number;
  autoCompactWindow?: number;
}

const MIN_CUSTOM_WINDOW = 8_192;
const MAX_CUSTOM_WINDOW = 2_000_000;
const MIN_EFFECTIVE_WINDOW = 4_096;
const DEFAULT_RESERVE_TOKENS = 16_384;

function clamp(value: number, min: number, max: number): number {
  if (max <= min) return min;
  return Math.min(Math.max(value, min), max);
}

/**
 * Infer effective context window from optional custom override or model ID.
 * Recognizes `[1m]` extended suffix, Gemini 2.5/3 (1M), and Claude 3.5+/4 (200K).
 */
export function resolveModelContextWindow(
  modelId: string,
  options?: { customWindow?: number | string; defaultWindow?: number },
): number {
  const rawCustom = options?.customWindow;
  if (rawCustom !== undefined && rawCustom !== '') {
    const parsed =
      typeof rawCustom === 'number' ? rawCustom : Number(String(rawCustom).trim());
    if (
      Number.isFinite(parsed) &&
      parsed >= MIN_CUSTOM_WINDOW &&
      parsed <= MAX_CUSTOM_WINDOW
    ) {
      return Math.floor(parsed);
    }
  }

  const normalized = modelId.trim();
  if (/(\[1m\])+$/i.test(normalized)) {
    return 1_000_000;
  }
  if (/gemini[-_.\s]?(2\.5|3)/i.test(normalized)) {
    return 1_000_000;
  }
  if (/claude[-_.\s]?(3\.5|3\.7|4|sonnet|opus|haiku)/i.test(normalized)) {
    return 200_000;
  }
  return options?.defaultWindow ?? 128_000;
}

/**
 * Translate profile/system settings (`auto_compact_percentage`, `auto_compact_window`)
 * into coordinated L1/L2/L3 compaction budgets.
 */
export function resolveCompactionPolicy(
  input: ResolveCompactionPolicyInput,
): ResolvedCompactionPolicy {
  const enabled = input.enabled !== false;
  const contextWindow = Number.isFinite(input.contextWindow)
    ? Math.max(MIN_EFFECTIVE_WINDOW, Math.floor(input.contextWindow))
    : 128_000;

  let blockingTriggerTokens: number;
  let source: ResolvedCompactionPolicy['source'];

  if (
    typeof input.autoCompactPercentage === 'number' &&
    Number.isInteger(input.autoCompactPercentage) &&
    input.autoCompactPercentage >= 50 &&
    input.autoCompactPercentage <= 90
  ) {
    blockingTriggerTokens = Math.round(
      (contextWindow * input.autoCompactPercentage) / 100,
    );
    source = 'percentage';
  } else if (
    typeof input.autoCompactWindow === 'number' &&
    Number.isFinite(input.autoCompactWindow) &&
    input.autoCompactWindow > 0
  ) {
    blockingTriggerTokens = Math.min(
      Math.floor(input.autoCompactWindow),
      Math.floor(contextWindow * 0.9),
    );
    source = 'window';
  } else {
    blockingTriggerTokens = Math.max(
      Math.floor(contextWindow * 0.5),
      contextWindow - DEFAULT_RESERVE_TOKENS,
    );
    source = 'default';
  }

  const minReserve = Math.min(8_192, Math.floor(contextWindow * 0.1));
  const maxReserve = Math.floor(contextWindow * 0.5);
  const reserveTokens = clamp(
    contextWindow - blockingTriggerTokens,
    minReserve,
    maxReserve,
  );

  const keepRecentCap = Math.floor(blockingTriggerTokens * 0.35);
  const keepRecentFloor = Math.min(4_000, keepRecentCap);
  const keepRecentTokens = Math.min(
    keepRecentCap,
    clamp(
      Math.floor(blockingTriggerTokens * 0.15),
      keepRecentFloor,
      32_000,
    ),
  );

  const backgroundCap = Math.floor(blockingTriggerTokens * 0.25);
  const backgroundFloor = Math.min(4_000, backgroundCap);
  const backgroundTokens = Math.min(
    backgroundCap,
    clamp(
      Math.floor(blockingTriggerTokens * 0.12),
      backgroundFloor,
      32_768,
    ),
  );

  const microCompactTriggerTokens = Math.max(
    512,
    Math.floor(blockingTriggerTokens * 0.6),
  );
  const summarizerInputBudgetTokens = Math.max(
    2_048,
    Math.floor(contextWindow * 0.65),
  );

  return {
    enabled,
    contextWindow,
    blockingTriggerTokens,
    reserveTokens,
    keepRecentTokens,
    backgroundTokens,
    microCompactTriggerTokens,
    summarizerInputBudgetTokens,
    source,
  };
}
