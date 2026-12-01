const SENSITIVE_KEY_PATTERN =
  /^(?:api_?key|access_?token|auth_?token|refresh_?token|bearer_?token|session_?token|secret|password|authorization|cookie|set_cookie|credentials?|private_?key|memory_?(?:content|plaintext|text)|recall_?text|memories|transcript|messages|prompt|system_?prompt|raw_?(?:response|input|output|screenshot)|screenshot_?(?:base64|data)|screenshot|image_?(?:base64|buffer)|png_?base64)$/i;

const SECRET_TEXT_PATTERNS = [
  [/oc_sk_[A-Za-z0-9_-]+/g, '[redacted-key]'],
  [/\bsk-(?:ant-|proj-|svcacct-)?[A-Za-z0-9_-]{12,}\b/g, '[redacted-key]'],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/g, '[redacted-key]'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '[redacted-key]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[redacted-key]'],
  [/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [redacted]'],
  [/\bBasic\s+[A-Za-z0-9+/=]{8,}/gi, 'Basic [redacted]'],
  [/miniclaw_session=[^\s;,'"]+/gi, 'miniclaw_session=[redacted]'],
  [/https?:\/\/[^/\s:@]+:[^/\s@]+@[^\s<>"']+/gi, '[url-redacted-creds]'],
  [
    /data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi,
    '[redacted-image-data]',
  ],
  [
    /(?:\/Users\/|\/home\/|\/private\/var\/|\/tmp\/)[^\s<>"']+/g,
    '[local-path]',
  ],
];

/** Redact credentials, session cookies, data-URI screenshots, and local paths. */
export function redactTelemetryText(value, extraSecrets = []) {
  let text = String(value ?? '');
  for (const secret of [...extraSecrets]
    .filter((item) => typeof item === 'string' && item.length > 0)
    .sort((a, b) => b.length - a.length)) {
    text = text.split(secret).join('[redacted]');
  }
  for (const [pattern, replacement] of SECRET_TEXT_PATTERNS) {
    text = text.replace(pattern, replacement);
  }
  return text;
}

/** Recursively sanitize report/telemetry metadata before serialization or rendering. */
export function sanitizeTelemetryValue(value, extraSecrets = [], depth = 0) {
  if (depth > 8) return '[truncated]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    const trimmed =
      value.length > 2048 ? value.slice(0, 2048) + '...[truncated]' : value;
    return redactTelemetryText(trimmed, extraSecrets);
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value
      .slice(0, 200)
      .map((item) => sanitizeTelemetryValue(item, extraSecrets, depth + 1));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [key, entry] of Object.entries(value)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        out[key] = '[redacted]';
      } else {
        out[key] = sanitizeTelemetryValue(entry, extraSecrets, depth + 1);
      }
    }
    return out;
  }
  return '[redacted]';
}

const nonNegativeNumber = (value, fallback = 0) =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : fallback;

/** Normalize per-case telemetry into a fixed, redacted schema. */
export function normalizeCaseTelemetry(raw, fallbackDurationMs = 0) {
  const safe =
    raw && typeof raw === 'object' ? sanitizeTelemetryValue(raw) : {};
  const inputTokens = Math.round(
    nonNegativeNumber(safe.tokens?.input ?? safe.inputTokens, 0),
  );
  const outputTokens = Math.round(
    nonNegativeNumber(safe.tokens?.output ?? safe.outputTokens, 0),
  );
  const totalTokens = Math.round(
    nonNegativeNumber(
      safe.tokens?.total ?? safe.totalTokens,
      inputTokens + outputTokens,
    ),
  );
  const modelRequests = Math.round(
    nonNegativeNumber(safe.modelRequests ?? safe.requests, 0),
  );
  const durationMs = Math.round(
    nonNegativeNumber(safe.durationMs, 0) ||
      nonNegativeNumber(fallbackDurationMs, 0),
  );
  const estimatedCostUsd = Number(
    nonNegativeNumber(safe.estimatedCostUsd ?? safe.costUsd, 0).toFixed(6),
  );
  const allowedCostSources = new Set([
    'none',
    'synthetic-fixture',
    'provider-usage',
  ]);
  const costSource = allowedCostSources.has(safe.costSource)
    ? safe.costSource
    : modelRequests > 0 || totalTokens > 0
      ? 'synthetic-fixture'
      : 'none';
  return {
    durationMs,
    modelRequests,
    tokens: {
      input: inputTokens,
      output: outputTokens,
      total: totalTokens,
    },
    estimatedCostUsd,
    costSource,
    redacted: true,
  };
}

/** Aggregate sanitized telemetry across all evaluated suites. */
export function aggregateTelemetry(cases) {
  let durationMs = 0;
  let modelRequests = 0;
  let input = 0;
  let output = 0;
  let total = 0;
  let estimatedCostUsd = 0;
  let costSource = 'none';
  for (const item of cases) {
    const t = normalizeCaseTelemetry(
      item?.telemetry,
      item?.summary?.durationMs ?? 0,
    );
    durationMs += t.durationMs;
    modelRequests += t.modelRequests;
    input += t.tokens.input;
    output += t.tokens.output;
    total += t.tokens.total;
    estimatedCostUsd += t.estimatedCostUsd;
    if (t.costSource === 'provider-usage') costSource = 'provider-usage';
    else if (t.costSource === 'synthetic-fixture' && costSource === 'none')
      costSource = 'synthetic-fixture';
  }
  return {
    durationMs,
    modelRequests,
    tokens: { input, output, total },
    estimatedCostUsd: Number(estimatedCostUsd.toFixed(6)),
    costSource,
    redacted: true,
  };
}
