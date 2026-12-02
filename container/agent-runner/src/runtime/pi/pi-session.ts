import type {
  AgentSession,
  AgentSessionEvent,
} from '@earendil-works/pi-coding-agent';
import { randomUUID } from 'node:crypto';
import type {
  AgentRuntime,
  RuntimeEvent,
  RuntimeEventListener,
  RuntimeInput,
  RuntimeResult,
  RuntimeSession,
} from '../types.js';
import { PiSubAgentAdapter } from './pi-subagents.js';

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

function usageFromMessage(message: unknown) {
  const usage = (message as { usage?: Record<string, unknown> } | undefined)
    ?.usage;
  if (!usage) return undefined;
  return {
    inputTokens: Number(usage.input ?? 0),
    outputTokens: Number(usage.output ?? 0),
    reasoningTokens:
      typeof usage.reasoning === 'number' ? usage.reasoning : undefined,
    cacheReadInputTokens:
      typeof usage.cacheRead === 'number' ? usage.cacheRead : undefined,
    cacheCreationInputTokens:
      typeof usage.cacheWrite === 'number' ? usage.cacheWrite : undefined,
    costUSD:
      typeof (usage.cost as { total?: unknown } | undefined)?.total === 'number'
        ? (usage.cost as { total: number }).total
        : undefined,
  };
}

export function mapPiEvent(
  event: AgentSessionEvent,
  sessionId: string,
): RuntimeEvent | undefined {
  switch (event.type) {
    case 'message_update': {
      const update = event.assistantMessageEvent;
      if (update.type === 'text_delta') {
        return { type: 'text_delta', delta: update.delta, sessionId };
      }
      if (update.type === 'thinking_delta') {
        return { type: 'thinking_delta', delta: update.delta, sessionId };
      }
      // Tool-call deltas describe model output, not execution. The SDK emits
      // separate tool_execution_start/end events once the tool actually runs.
      return undefined;
    }
    case 'tool_execution_start':
      return {
        type: 'tool_start',
        sessionId,
        toolName: event.toolName,
        toolCallId: event.toolCallId,
        input: event.args,
      };
    case 'tool_execution_update':
      return {
        type: 'tool_update',
        sessionId,
        toolName: event.toolName,
        toolCallId: event.toolCallId,
        input: event.args,
        result: event.partialResult,
      };
    case 'tool_execution_end':
      return {
        type: 'tool_end',
        sessionId,
        toolName: event.toolName,
        toolCallId: event.toolCallId,
        result: event.result,
        isError: event.isError,
      };
    case 'compaction_start':
      return { type: 'compaction_start', sessionId, reason: event.reason };
    case 'compaction_end': {
      const details =
        event.result?.details && typeof event.result.details === 'object'
          ? (event.result.details as { receipt?: Record<string, unknown> })
          : undefined;
      return {
        type: 'compaction_end',
        sessionId,
        reason: event.reason,
        error: event.errorMessage,
        ...(typeof event.result?.tokensBefore === 'number'
          ? { tokensBefore: event.result.tokensBefore }
          : {}),
        ...(typeof event.result?.estimatedTokensAfter === 'number'
          ? { estimatedTokensAfter: event.result.estimatedTokensAfter }
          : {}),
        ...(details?.receipt ? { receipt: details.receipt } : {}),
      };
    }
    case 'queue_update':
      return {
        type: 'status',
        sessionId,
        statusText: `queued: ${event.steering.length} steer / ${event.followUp.length} follow-up`,
      };
    case 'agent_end': {
      const assistant = [...event.messages]
        .reverse()
        .find((message) => message.role === 'assistant');
      if (!assistant) return undefined;
      const error =
        'errorMessage' in assistant ? assistant.errorMessage : undefined;
      const result: RuntimeResult = {
        text: textFromMessage(assistant),
        sessionId,
        finalizationReason:
          assistant.stopReason === 'aborted'
            ? 'interrupted'
            : assistant.stopReason === 'error'
              ? 'error'
              : 'completed',
        stopReason: assistant.stopReason,
        usage: usageFromMessage(assistant),
        ...(error ? { error } : {}),
      };
      return { type: 'result', sessionId, result };
    }
    default:
      return undefined;
  }
}

export class PiRuntimeSession implements RuntimeSession {
  readonly kind = 'pi' as const;
  private readonly listeners = new Set<RuntimeEventListener>();
  private readonly unsubscribeFromPi: () => void;
  private readonly unsubscribeFromSubagents: () => void;
  private disposed = false;
  private readonly originalStreamFunction: AgentSession['agent']['streamFunction'];

  constructor(
    private readonly session: AgentSession,
    eventBus?: ConstructorParameters<typeof PiSubAgentAdapter>[0],
  ) {
    // Observe the native SDK invocation, without reading or copying the model
    // context or response. Internal transport retries remain unknown.
    this.originalStreamFunction = session.agent.streamFunction;
    const original = this.originalStreamFunction;
    session.agent.streamFunction = (...args) => {
      const callId = randomUUID();
      const publish = (
        phase: 'start' | 'end',
        state?: 'completed' | 'error' | 'unknown',
      ) => {
        try {
          this.emit({
            type: 'model_observation',
            sessionId: session.sessionId,
            callId,
            phase,
            state,
          });
        } catch {
          // Telemetry cannot affect the model call.
        }
      };
      publish('start');
      let stream: ReturnType<typeof original>;
      try {
        stream = original.apply(session.agent, args);
      } catch (error) {
        publish('end', 'error');
        throw error;
      }
      return Promise.resolve(stream).then(
        (source) => {
          try {
            void source.result().then(
              (message) =>
                publish(
                  'end',
                  message.stopReason === 'error'
                    ? 'error'
                    : ['stop', 'length', 'toolUse'].includes(message.stopReason)
                      ? 'completed'
                      : 'unknown',
                ),
              () => publish('end', 'error'),
            );
          } catch {
            publish('end', 'unknown');
          }
          return source;
        },
        (error) => {
          publish('end', 'error');
          throw error;
        },
      );
    };
    this.unsubscribeFromPi = session.subscribe((event) => {
      const mapped = mapPiEvent(event, session.sessionId);
      if (mapped) this.emit(mapped);
    });
    this.unsubscribeFromSubagents = eventBus
      ? new PiSubAgentAdapter(eventBus).onLifecycle(
          session.sessionId,
          (event) => this.emit(event),
        )
      : () => {};
  }

  get sessionId(): string {
    return this.session.sessionId;
  }

  get isStreaming(): boolean {
    return this.session.isStreaming;
  }

  subscribe(listener: RuntimeEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: RuntimeEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  async prompt(input: RuntimeInput): Promise<void> {
    await this.session.prompt(input.text, {
      images: input.images
        ?.filter((image) => !!image.mimeType)
        .map((image) => ({
          type: 'image' as const,
          data: image.data,
          mimeType: image.mimeType || 'image/jpeg',
        })),
    });
  }

  async steer(input: RuntimeInput): Promise<void> {
    await this.session.steer(input.text);
  }

  async followUp(input: RuntimeInput): Promise<void> {
    await this.session.followUp(input.text);
  }

  async abort(): Promise<void> {
    await this.session.abort();
  }

  async compact(instructions?: string): Promise<void> {
    await this.session.compact(instructions);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.session.agent.streamFunction = this.originalStreamFunction;
    this.unsubscribeFromPi();
    this.unsubscribeFromSubagents();
    this.session.dispose();
    this.listeners.clear();
  }
}
