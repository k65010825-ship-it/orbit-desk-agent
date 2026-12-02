import type { EventBus, InlineExtension } from '@earendil-works/pi-coding-agent';
import type { ToolRiskTier } from './side-effect-policy.js';
import {
  UnifiedToolExecutionMiddleware,
  type ToolExecutionAuditRecord,
} from './tool-middleware.js';

export interface PiToolMiddlewareExtensionOptions {
  sessionId: string;
  eventBus?: EventBus;
  currentDepth?: number;
  maxAllowedTier?: ToolRiskTier;
  allowDestructive?: boolean;
  maxCallsPerTurn?: number;
  onAudit?: (record: ToolExecutionAuditRecord) => void;
}

export function createPiToolMiddlewareExtension(
  options: PiToolMiddlewareExtensionOptions,
): {
  extension: InlineExtension;
  middleware: UnifiedToolExecutionMiddleware;
  dispose: () => void;
} {
  const middleware = new UnifiedToolExecutionMiddleware({
    sessionId: options.sessionId,
    maxAllowedTier: options.maxAllowedTier ?? 'T2_EXTERNAL_EFFECT',
    allowDestructive: options.allowDestructive,
    loop: {
      maxCallsPerTurn: options.maxCallsPerTurn ?? 40,
    },
    subagent: {
      currentDepth: options.currentDepth ?? 0,
    },
    onAudit: options.onAudit,
  });

  const unsubscribers: Array<() => void> = [];
  if (options.eventBus) {
    for (const channel of ['subagents:completed', 'subagents:failed'] as const) {
      unsubscribers.push(
        options.eventBus.on(channel, (payload) => {
          const id =
            payload &&
            typeof payload === 'object' &&
            typeof (payload as { id?: unknown }).id === 'string'
              ? (payload as { id: string }).id
              : undefined;
          middleware.onSubagentTerminal(id);
        }),
      );
    }
  }

  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    for (const unsub of unsubscribers.splice(0)) {
      unsub();
    }
  };

  const extension: InlineExtension = {
    name: 'miniclaw-tool-middleware',
    factory: (pi) => {
      pi.on('agent_start', () => {
        middleware.resetTurn();
      });

      pi.on('tool_call', (event) => {
        const result = middleware.beforeCall({
          callId: event.toolCallId,
          toolName: event.toolName,
          args: event.input,
        });
        if (result.decision === 'block') {
          return {
            block: true,
            reason: result.reason ?? 'Tool call blocked by execution middleware',
          };
        }
        return undefined;
      });

      pi.on('tool_result', (event) => {
        let subagentId: string | undefined;
        if (
          event.toolName === 'Agent' &&
          event.details &&
          typeof event.details === 'object'
        ) {
          const det = event.details as { id?: unknown; agentId?: unknown };
          if (typeof det.id === 'string') subagentId = det.id;
          else if (typeof det.agentId === 'string') subagentId = det.agentId;
        }

        const outcome = middleware.afterCall({
          callId: event.toolCallId,
          toolName: event.toolName,
          isError: event.isError,
          subagentId,
        });
        if (!outcome.warningDiagnostic) return undefined;

        return {
          content: [
            ...event.content,
            { type: 'text', text: `\n${outcome.warningDiagnostic}` },
          ],
        };
      });

      pi.on('session_shutdown', () => {
        dispose();
      });
    },
  };

  return { extension, middleware, dispose };
}
