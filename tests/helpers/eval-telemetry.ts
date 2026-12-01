import { createHash } from 'node:crypto';
import fs from 'node:fs';

export type EvalArtifactRecord = {
  name: string;
  kind: string;
  sha256: string;
  bytes?: number;
};

export type EvalTelemetryRecord = {
  modelRequests?: number;
  tokens?: { input: number; output: number; total: number };
  estimatedCostUsd?: number;
  costSource?: 'none' | 'synthetic-fixture' | 'provider-usage';
  artifacts?: EvalArtifactRecord[];
};

export function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Merge redacted evaluation telemetry into OPENDOT_EVAL_TELEMETRY_FILE when set by the eval runner. */
export function recordEvalTelemetry(update: EvalTelemetryRecord): void {
  const target = process.env.OPENDOT_EVAL_TELEMETRY_FILE;
  if (!target) return;
  let current: EvalTelemetryRecord = {};
  try {
    current = JSON.parse(
      fs.readFileSync(target, 'utf8'),
    ) as EvalTelemetryRecord;
  } catch {
    current = {};
  }
  const prevTokens = current.tokens ?? { input: 0, output: 0, total: 0 };
  const nextTokens = update.tokens ?? { input: 0, output: 0, total: 0 };
  const merged: EvalTelemetryRecord = {
    modelRequests: (current.modelRequests ?? 0) + (update.modelRequests ?? 0),
    tokens: {
      input: prevTokens.input + nextTokens.input,
      output: prevTokens.output + nextTokens.output,
      total: prevTokens.total + nextTokens.total,
    },
    estimatedCostUsd: Number(
      (
        (current.estimatedCostUsd ?? 0) + (update.estimatedCostUsd ?? 0)
      ).toFixed(6),
    ),
    costSource: update.costSource ?? current.costSource ?? 'synthetic-fixture',
    artifacts: [...(current.artifacts ?? []), ...(update.artifacts ?? [])],
  };
  fs.writeFileSync(target, JSON.stringify(merged, null, 2) + '\n', {
    mode: 0o600,
  });
}
