import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import {
  DATASET_VERSION,
  fixtureDigest,
  fixtureFiles,
  suites,
  summarize,
  summarizeTotals,
} from '../scripts/evaluation/cases.mjs';
import {
  normalizeCaseTelemetry,
  redactTelemetryText,
  sanitizeTelemetryValue,
} from '../scripts/evaluation/redact.mjs';

test('an evaluation passes only when every named critical assertion actually passes', () => {
  const suite = suites[0];
  const report = {
    success: true,
    numPassedTests: suite.required.length,
    numFailedTests: 0,
    numPendingTests: 0,
    testResults: [
      {
        startTime: 1000,
        endTime: 2250,
        assertionResults: suite.required.map((title) => ({
          title,
          status: 'passed',
        })),
      },
    ],
  };
  const passed = summarize(suite, report, 0);
  expect(passed.status).toBe('passed');
  expect(passed.environment).toEqual({
    model: 'synthetic-model',
    runtime: 'node',
    device: 'none',
  });
  expect(passed.summary?.durationMs).toBe(1250);
  expect(passed.telemetry.redacted).toBe(true);
  expect(summarize(suite, { ...report, numPassedTests: 0 }, 0).status).toBe(
    'failed',
  );
  expect(
    summarize(suite, { ...report, testResults: [{ assertionResults: [] }] }, 0)
      .status,
  ).toBe('failed');
  expect(
    summarize(
      suite,
      {
        ...report,
        testResults: [
          {
            assertionResults: report.testResults[0].assertionResults.map(
              (a, i) => (i === 0 ? { ...a, status: 'pending' } : a),
            ),
          },
        ],
      },
      0,
    ).status,
  ).toBe('failed');
  expect(
    summarize(
      suite,
      {
        ...report,
        testResults: [
          {
            assertionResults: [
              ...report.testResults[0].assertionResults,
              report.testResults[0].assertionResults[0],
            ],
          },
        ],
      },
      0,
    ).status,
  ).toBe('failed');
  expect(summarize(suite, report, 1).status).toBe('failed');
  expect(summarize(suite, report, 0, true).status).toBe('failed');
  expect(summarize(suite, null, null).status).toBe('failed');
});

test('the declared fixture digest changes when a selected fixture changes', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'eval-digest-'));
  try {
    for (const file of fixtureFiles) {
      const target = path.join(root, file);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, `fixture ${file}`);
    }
    const first = fixtureDigest(root);
    expect(DATASET_VERSION).toBe('rakazo-eval-v2');
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    writeFileSync(path.join(root, fixtureFiles[0]), 'changed');
    expect(fixtureDigest(root)).not.toBe(first);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('telemetry sanitization strips secrets, memory plaintext, and raw screenshots', () => {
  const redactedText = redactTelemetryText(
    'key=sk-ant-1234567890abcdef oc_sk_987654321 Authorization: Bearer secretToken123 img=data:image/png;base64,iVBORw0KGgo=',
  );
  expect(redactedText).not.toContain('sk-ant-1234567890abcdef');
  expect(redactedText).not.toContain('oc_sk_987654321');
  expect(redactedText).not.toContain('secretToken123');
  expect(redactedText).not.toContain('iVBORw0KGgo=');

  const sanitized = sanitizeTelemetryValue({
    apiKey: 'secret-api-key',
    memoryPlaintext: 'private user recall text',
    screenshotBase64: 'AAAABBBBCCCC',
    safeDigest: 'a'.repeat(64),
  }) as Record<string, unknown>;
  expect(sanitized.apiKey).toBe('[redacted]');
  expect(sanitized.memoryPlaintext).toBe('[redacted]');
  expect(sanitized.screenshotBase64).toBe('[redacted]');
  expect(sanitized.safeDigest).toBe('a'.repeat(64));

  const telemetry = normalizeCaseTelemetry({
    modelRequests: 4,
    inputTokens: 100,
    outputTokens: 50,
    estimatedCostUsd: 0.002,
    costSource: 'synthetic-fixture',
  });
  expect(telemetry).toEqual({
    durationMs: 0,
    modelRequests: 4,
    tokens: { input: 100, output: 50, total: 150 },
    estimatedCostUsd: 0.002,
    costSource: 'synthetic-fixture',
    redacted: true,
  });

  const totals = summarizeTotals([
    summarize(
      suites[0],
      {
        success: true,
        numPassedTests: suites[0].required.length,
        numFailedTests: 0,
        numPendingTests: 1,
        testResults: [
          {
            assertionResults: suites[0].required.map((title) => ({
              title,
              status: 'passed',
            })),
          },
        ],
      },
      0,
      false,
      { durationMs: 320, telemetry },
    ),
  ]);
  expect(totals).toMatchObject({
    suitesTotal: 1,
    suitesPassed: 1,
    suitesFailed: 0,
    testsPassed: suites[0].required.length,
    testsSkipped: 1,
    testsFailed: 0,
    telemetry: {
      durationMs: 320,
      modelRequests: 4,
      tokens: { input: 100, output: 50, total: 150 },
      estimatedCostUsd: 0.002,
      redacted: true,
    },
  });
});
