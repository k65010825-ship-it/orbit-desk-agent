/**
 * Small Pi Agent Runtime wrapper for host-side structured helper queries.
 *
 * Uses an in-memory Pi session with no tools, routing through ProviderPool
 * health selection, multi-API compatibility (anthropic-messages &
 * openai-completions), and bounded single-hop failover / fallback.
 */

import fs from 'node:fs';
import path from 'node:path';
import type {
  ModelRuntime,
  AgentSessionEvent,
} from '@earendil-works/pi-coding-agent';
import {
  getBalancingConfig,
  getClaudeProviderConfig,
  getEnabledProviders,
  getSystemSettings,
  resolveProviderById,
  type ClaudeProviderConfig,
} from './runtime-config.js';
import { DATA_DIR } from './config.js';
import { logger } from './logger.js';
import { providerPool } from './provider-pool.js';
import { classifyModelFailure } from './model-failure-classifier.js';

type ModelApi = 'anthropic-messages' | 'openai-completions';

interface QueryProviderCandidate {
  profileId: string | null;
  config: ClaudeProviderConfig;
  api: ModelApi;
}

function splitModelRef(value: string): { providerId: string; modelId: string } {
  const slash = value.indexOf('/');
  return slash > 0
    ? { providerId: value.slice(0, slash), modelId: value.slice(slash + 1) }
    : { providerId: 'anthropic', modelId: value };
}

function modelApiFromEnv(customEnv: Record<string, string>): ModelApi {
  return customEnv.MINICLAW_MODEL_API?.trim() === 'openai-completions'
    ? 'openai-completions'
    : 'anthropic-messages';
}

function resolveCandidateProviders(): QueryProviderCandidate[] {
  try {
    const enabled = getEnabledProviders();
    if (enabled.length > 0) {
      providerPool.refreshFromConfig(enabled, getBalancingConfig());
      const orderedIds = providerPool.selectFallbackCandidates();
      const candidates: QueryProviderCandidate[] = [];
      for (const id of orderedIds) {
        try {
          const resolved = resolveProviderById(id, {
            required: true,
            requireEnabled: true,
          });
          candidates.push({
            profileId: id,
            config: resolved.config,
            api: modelApiFromEnv(resolved.customEnv),
          });
        } catch {
          // Skip misconfigured candidates cleanly.
        }
      }
      if (candidates.length > 0) return candidates;
    }
  } catch {
    // Fall back to legacy single-provider configuration below.
  }

  return [
    {
      profileId: null,
      config: getClaudeProviderConfig(),
      api: 'anthropic-messages',
    },
  ];
}

async function resolveModel(
  runtime: ModelRuntime,
  config: ClaudeProviderConfig,
  api: ModelApi,
  override?: string,
) {
  const modelRef = override?.trim() || config.anthropicModel.trim();
  const custom = !!config.anthropicBaseUrl.trim();
  if (custom) {
    if (!modelRef) throw new Error('Custom provider requires a model');
    const split =
      api === 'openai-completions'
        ? { providerId: 'openai', modelId: modelRef }
        : splitModelRef(modelRef);
    const providerId = `miniclaw-${split.providerId}-${api}`;
    runtime.registerProvider(providerId, {
      name: `Miniclaw ${split.providerId} compatible provider`,
      baseUrl: config.anthropicBaseUrl.trim(),
      api,
      ...(config.anthropicApiKey || config.anthropicAuthToken
        ? { apiKey: config.anthropicApiKey || config.anthropicAuthToken }
        : {}),
      models: [
        {
          id: split.modelId,
          name: split.modelId,
          api,
          reasoning: api === 'anthropic-messages',
          input: ['text', 'image'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 200_000,
          maxTokens: api === 'openai-completions' ? 8192 : 32_000,
        },
      ],
    });
    return runtime.getModel(providerId, split.modelId);
  }

  if (config.anthropicApiKey || config.anthropicAuthToken) {
    await runtime.setRuntimeApiKey(
      'anthropic',
      config.anthropicApiKey || config.anthropicAuthToken,
    );
  }
  if (!modelRef) return runtime.getModels('anthropic')[0];
  const split = splitModelRef(modelRef);
  return runtime.getModel(split.providerId, split.modelId);
}

function textFromMessage(message: unknown): string {
  if (!message || typeof message !== 'object') return '';
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(
      (item): item is { type: 'text'; text: string } =>
        !!item &&
        typeof item === 'object' &&
        (item as { type?: unknown }).type === 'text' &&
        typeof (item as { text?: unknown }).text === 'string',
    )
    .map((item) => item.text)
    .join('');
}

async function runPiHelperOnce(input: {
  prompt: string;
  candidate: QueryProviderCandidate;
  modelOverride?: string;
  agentDir: string;
  signal: AbortSignal;
  setActiveSession: (session: { abort: () => Promise<void> } | undefined) => void;
}): Promise<string> {
  const {
    createAgentSession,
    DefaultResourceLoader,
    ModelRuntime,
    SessionManager,
    SettingsManager,
  } = await import('@earendil-works/pi-coding-agent');
  if (input.signal.aborted) {
    throw new Error('Pi helper query timed out');
  }
  const modelRuntime = await ModelRuntime.create({
    authPath: path.join(input.agentDir, 'auth.json'),
    modelsPath: path.join(input.agentDir, 'models.json'),
    refreshOnCreate: false,
  });
  const model = await resolveModel(
    modelRuntime,
    input.candidate.config,
    input.candidate.api,
    input.modelOverride,
  );
  if (!model) {
    throw new Error('Pi could not resolve the configured model');
  }

  const settingsManager = SettingsManager.create(process.cwd(), input.agentDir, {
    projectTrusted: true,
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd: process.cwd(),
    agentDir: input.agentDir,
    settingsManager,
    systemPrompt: '',
  });
  await resourceLoader.reload({ resolveProjectTrust: async () => true });
  const { session } = await createAgentSession({
    cwd: process.cwd(),
    agentDir: input.agentDir,
    modelRuntime,
    model,
    noTools: 'all',
    resourceLoader,
    sessionManager: SessionManager.inMemory(process.cwd()),
    settingsManager,
  });
  input.setActiveSession(session);
  if (input.signal.aborted) {
    session.dispose();
    input.setActiveSession(undefined);
    throw new Error('Pi helper query timed out');
  }

  let text = '';
  let assistantError: string | undefined;
  const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
    if (event.type === 'message_update') {
      const update = event.assistantMessageEvent;
      if (update.type === 'text_delta') text += update.delta;
    }
    if (event.type === 'agent_end') {
      const assistant = [...event.messages]
        .reverse()
        .find((message) => message.role === 'assistant');
      if (
        assistant &&
        'stopReason' in assistant &&
        assistant.stopReason === 'error'
      ) {
        assistantError =
          'errorMessage' in assistant &&
          typeof assistant.errorMessage === 'string'
            ? assistant.errorMessage
            : 'Model helper query error';
      }
      const finalText = textFromMessage(assistant);
      if (finalText) text = finalText;
    }
  });
  try {
    await session.prompt(input.prompt);
  } finally {
    unsubscribe();
    session.dispose();
    input.setActiveSession(undefined);
  }
  if (assistantError) {
    throw new Error(assistantError);
  }
  return text.trim();
}

/** Send a no-tools prompt through Pi with ProviderPool routing and single failover. */
export async function sdkQuery(
  prompt: string,
  opts?: { model?: string; timeout?: number },
): Promise<string | null> {
  const timeout = opts?.timeout ?? 60_000;
  const agentDir = path.join(DATA_DIR, 'config', 'pi-agent');
  fs.mkdirSync(agentDir, { recursive: true });
  const abortController = new AbortController();
  let activeSession: { abort: () => Promise<void> } | undefined;
  const timer = setTimeout(() => {
    abortController.abort();
    void activeSession?.abort();
  }, timeout);

  const candidates = resolveCandidateProviders();
  const primary = candidates[0];

  try {
    const text = await runPiHelperOnce({
      prompt,
      candidate: primary,
      modelOverride: opts?.model,
      agentDir,
      signal: abortController.signal,
      setActiveSession: (session) => {
        activeSession = session;
      },
    });
    if (primary.profileId) providerPool.reportSuccess(primary.profileId);
    return text || null;
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    const classified = classifyModelFailure({ message: errorMessage });
    if (primary.profileId) {
      providerPool.reportFailure(primary.profileId, {
        category: classified.category,
        scope: classified.scope,
        retryAfterMs: classified.retryAfterMs,
        circuitBreakerImpact: classified.circuitBreakerImpact,
      });
    }

    // Same-provider fallback on model-scoped failures, or next healthy provider on account-scoped failures.
    if (!abortController.signal.aborted) {
      const configuredFallback = getSystemSettings().fallbackModel?.trim();
      const activeModel =
        opts?.model?.trim() || primary.config.anthropicModel.trim();
      if (
        classified.scope === 'model' &&
        configuredFallback &&
        configuredFallback !== activeModel
      ) {
        try {
          const fallbackText = await runPiHelperOnce({
            prompt,
            candidate: primary,
            modelOverride: configuredFallback,
            agentDir,
            signal: abortController.signal,
            setActiveSession: (session) => {
              activeSession = session;
            },
          });
          if (primary.profileId) providerPool.reportSuccess(primary.profileId);
          return fallbackText || null;
        } catch (fallbackErr) {
          logger.warn(
            {
              err:
                fallbackErr instanceof Error
                  ? fallbackErr.message.slice(0, 200)
                  : String(fallbackErr),
            },
            'Pi helper query fallback model failed',
          );
          return null;
        }
      }

      if (classified.scope === 'account' && candidates.length > 1) {
        const backup = candidates[1];
        try {
          const backupText = await runPiHelperOnce({
            prompt,
            candidate: backup,
            modelOverride: opts?.model,
            agentDir,
            signal: abortController.signal,
            setActiveSession: (session) => {
              activeSession = session;
            },
          });
          if (backup.profileId) providerPool.reportSuccess(backup.profileId);
          return backupText || null;
        } catch (backupErr) {
          const backupClassified = classifyModelFailure({
            message:
              backupErr instanceof Error ? backupErr.message : String(backupErr),
          });
          if (backup.profileId) {
            providerPool.reportFailure(backup.profileId, {
              category: backupClassified.category,
              scope: backupClassified.scope,
              retryAfterMs: backupClassified.retryAfterMs,
              circuitBreakerImpact: backupClassified.circuitBreakerImpact,
            });
          }
          logger.warn(
            {
              err:
                backupErr instanceof Error
                  ? backupErr.message.slice(0, 200)
                  : String(backupErr),
            },
            'Pi helper query backup provider failed',
          );
          return null;
        }
      }
    }

    logger.warn(
      { err: errorMessage.slice(0, 200) },
      'Pi helper query failed',
    );
    return null;
  } finally {
    clearTimeout(timer);
  }
}
