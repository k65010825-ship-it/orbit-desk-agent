import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import type { AssistantMessage, ProviderStreams } from '@earendil-works/pi-ai';
import { AssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';
import { meteredModelApi } from '../src/personal-agent/metered-model-api.js';
import {
  classifyPiProviderError,
  ProviderFallbackModelState,
} from '../container/agent-runner/src/provider-fallback.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'durable-model-routing-'));
vi.mock('../src/config.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  DATA_DIR: root,
  STORE_DIR: path.join(root, 'db'),
  GROUPS_DIR: path.join(root, 'groups'),
}));

const db = await import('../src/db.js');
const config = await import('../src/runtime-config.js');
const { providerPool } = await import('../src/provider-pool.js');
const { createProductModels, productModelConfiguration } =
  await import('../src/personal-agent/product-model.js');

function sseTextResponse(modelId: string, text: string) {
  return new Response(
    `data: ${JSON.stringify({
      id: 'c1',
      object: 'chat.completion.chunk',
      created: 0,
      model: modelId,
      choices: [{ index: 0, delta: { content: text }, finish_reason: 'stop' }],
    })}\n\ndata: [DONE]\n\n`,
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );
}

let primaryProviderId = '';
let selectedFingerprint = '';

beforeAll(() => {
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'config', 'claude-provider.key'),
    `${randomBytes(32).toString('hex')}\n`,
    'utf8',
  );
  db.initDatabase();
  const now = new Date().toISOString();
  db.createUser({
    id: 'owner',
    username: 'router_owner',
    password_hash: 'fixture',
    display_name: 'Router Owner',
    role: 'admin',
    status: 'active',
    must_change_password: false,
    created_at: now,
    updated_at: now,
  });
  db.setRegisteredGroup('web:router', {
    name: 'Router Workspace',
    folder: 'router',
    executionMode: 'host',
    created_by: 'owner',
    added_at: now,
  });
  const provider = config.createProvider({
    name: 'Primary Router',
    type: 'third_party',
    anthropicBaseUrl: 'http://127.0.0.1:1/v1',
    anthropicApiKey: 'test-key',
    anthropicModel: 'primary-model',
    customEnv: { MINICLAW_MODEL_API: 'openai-completions' },
  });
  primaryProviderId = provider.id;
  selectedFingerprint = productModelConfiguration('web:router', provider.id).fingerprint;
});

beforeEach(() => {
  providerPool.refreshFromConfig(
    [{ id: primaryProviderId, enabled: true, weight: 1 }],
    {
      strategy: 'failover',
      unhealthyThreshold: 1,
      recoveryIntervalMs: 60_000,
    },
  );
  providerPool.resetHealth(primaryProviderId);
  config.saveSystemSettings({ fallbackModel: '' }, 'test');
});

afterAll(() => {
  db.closeDatabase();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('Durable model routing, 3-state health reporting, and controlled fallback', () => {
  test('reports 429 Retry-After to ProviderPool while leaving context_overflow isolated', async () => {
    const runtime = {
      session_id: randomUUID(),
      workspace_jid: 'web:router',
      provider_id: primaryProviderId,
      config_fingerprint: selectedFingerprint,
    } as Parameters<typeof createProductModels>[0];

    const charge = vi.fn();
    const { models, model: selection } = createProductModels(
      runtime,
      () => {},
      charge,
    );
    const model = models.getModel(selection.provider, selection.modelId)!;

    // 1. 400 context_overflow must NOT open ProviderPool circuit
    const overflow = await models.completeSimple(
      model,
      { messages: [{ role: 'user', content: 'hi', timestamp: Date.now() }] },
      {
        fetch: async () =>
          new Response(
            JSON.stringify({
              error: {
                message: 'maximum context length exceeded (prompt is too long)',
              },
            }),
            { status: 400, headers: { 'content-type': 'application/json' } },
          ),
      },
    );
    expect(overflow.stopReason).toBe('error');
    expect(providerPool.getHealthStatus(primaryProviderId)).toMatchObject({
      circuitState: 'closed',
      healthy: true,
      consecutiveErrors: 0,
    });

    // 2. 429 with Retry-After opens ProviderPool using Retry-After window (threshold=1)
    const rateLimited = await models.completeSimple(
      model,
      { messages: [{ role: 'user', content: 'hi', timestamp: Date.now() }] },
      {
        fetch: async () =>
          new Response(
            JSON.stringify({ error: { message: 'rate limit exceeded' } }),
            {
              status: 429,
              headers: {
                'content-type': 'application/json',
                'retry-after': '42',
              },
            },
          ),
      },
    );
    expect(rateLimited.stopReason).toBe('error');
    expect(providerPool.getHealthStatus(primaryProviderId)).toMatchObject({
      circuitState: 'open',
      healthy: false,
      lastFailureCategory: 'rate_limit',
      cooldownMs: 42_000,
    });
    expect(charge).toHaveBeenCalledTimes(2);
  });

  test('performs single controlled same-provider fallback on model_not_found without breaking config_fingerprint or maxRetries=0', async () => {
    config.saveSystemSettings({ fallbackModel: 'fallback-mini' }, 'test');

    // config_fingerprint remains purely configuration-bound and ignores fallbackModel!
    expect(
      productModelConfiguration('web:router', primaryProviderId).fingerprint,
    ).toBe(selectedFingerprint);

    const runtime = {
      session_id: randomUUID(),
      workspace_jid: 'web:router',
      provider_id: primaryProviderId,
      config_fingerprint: selectedFingerprint,
    } as Parameters<typeof createProductModels>[0];

    const charge = vi.fn();
    const { models, model: selection } = createProductModels(
      runtime,
      () => {},
      charge,
    );
    const model = models.getModel(selection.provider, selection.modelId)!;

    const requestedModels: string[] = [];
    const reply = await models.completeSimple(
      model,
      { messages: [{ role: 'user', content: 'hello', timestamp: Date.now() }] },
      {
        fetch: async (_url, init) => {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as {
            model?: string;
          };
          requestedModels.push(parsed.model ?? '');
          if (parsed.model === 'primary-model') {
            return new Response(
              JSON.stringify({
                error: { message: 'The model primary-model does not exist' },
              }),
              { status: 404, headers: { 'content-type': 'application/json' } },
            );
          }
          return sseTextResponse(parsed.model ?? '', 'FALLBACK_SUCCEEDED');
        },
      },
    );

    expect(requestedModels).toEqual(['primary-model', 'fallback-mini']);
    expect(reply.stopReason).toBe('stop');
    expect(reply.content).toEqual([
      { type: 'text', text: 'FALLBACK_SUCCEEDED' },
    ]);
    // Account health recovers cleanly on fallback success; charge happens once.
    expect(providerPool.getHealthStatus(primaryProviderId)).toMatchObject({
      circuitState: 'closed',
      healthy: true,
    });
    expect(charge).toHaveBeenCalledTimes(1);
  });

  test('meteredModelApi never triggers fallback after partial visible output or on auth errors, preserving maxRetries=0', async () => {
    const model = {
      id: 'primary',
      name: 'Primary',
      provider: 'fixture',
      api: 'openai-completions' as const,
      baseUrl: 'http://127.0.0.1/v1',
      reasoning: false,
      input: ['text'] as ('text' | 'image')[],
      contextWindow: 128000,
      maxTokens: 4096,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
    const makeAssistant = (stopReason: AssistantMessage['stopReason'], errorMessage?: string): AssistantMessage => ({
      role: 'assistant',
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason,
      ...(errorMessage ? { errorMessage } : {}),
      timestamp: Date.now(),
    });

    const source = new AssistantMessageEventStream();
    const dispatch = vi.fn(
      (..._args: Parameters<ProviderStreams['stream']>) => source,
    );
    const resolveFallback = vi.fn(() => ({ ...model, id: 'backup-model' }));
    const onOutcome = vi.fn();

    const api = meteredModelApi(
      { stream: dispatch, streamSimple: dispatch },
      () => {},
      vi.fn(),
      undefined,
      undefined,
      { resolveFallbackModel: resolveFallback, onOutcome },
    );

    const out = api.streamSimple(model, { messages: [] }, { maxRetries: 4 });
    expect(dispatch.mock.calls[0][2]?.maxRetries).toBe(0);
    source.push({ type: 'text_delta', contentIndex: 0, delta: 'partial', partial: makeAssistant('stop') });
    source.push({
      type: 'error',
      reason: 'error',
      error: makeAssistant('error', 'The model primary does not exist'),
    });
    source.end();

    const res = await out.result();
    expect(res.stopReason).toBe('error');
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(resolveFallback).not.toHaveBeenCalled();
    expect(onOutcome).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'error', modelId: 'primary' }),
    );
  });

  test('active Pi agent-runner modules contain zero Claude SDK imports and classifyPiProviderError separates blast radii', () => {
    for (const file of [
      'container/agent-runner/src/provider-fallback.ts',
      'container/agent-runner/src/workspace-memory-runtime.ts',
      'container/agent-runner/src/runtime/index.ts',
      'container/agent-runner/src/pi-index.ts',
    ]) {
      const content = fs.readFileSync(path.resolve(file), 'utf8');
      expect(content).not.toContain('@anthropic-ai/claude-agent-sdk');
    }
    expect(
      fs.existsSync(
        path.resolve('container/agent-runner/src/runtime/claude/claude-runtime.ts'),
      ),
    ).toBe(false);

    expect(
      classifyPiProviderError('404 model sonnet-99 not found'),
    ).toEqual({
      scope: 'model',
      category: 'model_not_found',
      shouldFallbackModel: true,
      shouldReportProviderFailure: false,
    });
    expect(
      classifyPiProviderError('HTTP 400 context_length_exceeded'),
    ).toEqual({
      scope: 'request',
      category: 'context_overflow',
      shouldFallbackModel: false,
      shouldReportProviderFailure: false,
    });
    expect(
      classifyPiProviderError('HTTP 529 overloaded_error'),
    ).toEqual({
      scope: 'account',
      category: 'overloaded',
      shouldFallbackModel: false,
      shouldReportProviderFailure: true,
    });

    const state = new ProviderFallbackModelState('primary', 'fallback-mini');
    expect(state.activateForScope('model')).toBe(true);
    expect(state.activeModelOverride).toBe('fallback-mini');
    expect(
      createHash('sha256').update('ok').digest('hex').length,
    ).toBe(64);
  });
});
