import { createHash } from 'node:crypto';
import type { Message } from '@earendil-works/pi-ai';
import type { ToolHooks } from '@earendil-works/pi-durable';
import type { ToolRiskTier } from '../tool-middleware/side-effect-policy.js';
import {
  UnifiedToolExecutionMiddleware,
  type ToolExecutionAuditRecord,
  type ToolMiddlewareMetrics,
} from '../tool-middleware/tool-middleware.js';

export interface DurableToolMiddlewareOptions {
  sessionId: string;
  isChild: boolean;
  isRestrictedReadOnly?: () => boolean;
  maxAllowedTier?: ToolRiskTier;
  allowDestructive?: boolean;
  maxCallsPerTurn?: number;
  onAudit?: (record: ToolExecutionAuditRecord) => void;
}

export interface DurableToolMiddleware {
  readonly middleware: UnifiedToolExecutionMiddleware;
  readonly beforeTool: NonNullable<ToolHooks['beforeTool']>;
  readonly afterTool: NonNullable<ToolHooks['afterTool']>;
  observeGenerationMessages(messages: readonly Message[]): boolean;
  getMetrics(): ToolMiddlewareMetrics;
  getAuditLog(): readonly ToolExecutionAuditRecord[];
}

function latestUserTurnKey(messages: readonly Message[]): string {
  let userCount = 0;
  let latestUser: Message | undefined;
  for (const msg of messages) {
    if (msg.role === 'user') {
      userCount++;
      latestUser = msg;
    }
  }
  if (!latestUser) return '';
  let raw = '';
  if (typeof latestUser.content === 'string') {
    raw = latestUser.content;
  } else if (Array.isArray(latestUser.content)) {
    raw = latestUser.content
      .filter(
        (b): b is { type: 'text'; text: string } =>
          !!b && b.type === 'text' && typeof b.text === 'string',
      )
      .map((b) => b.text)
      .join('\n');
  }
  // Ignore Phase 1 injected untrusted blocks so retries never look like a new turn.
  const clean = raw
    .replace(/<workspace_memory_snapshot(?:\s[^>]*)?>[\s\S]*?<\/workspace_memory_snapshot>/g, '')
    .replace(/<mem0_private_recall(?:\s[^>]*)?>[\s\S]*?<\/mem0_private_recall>/g, '')
    .replace(/<effective_skills_index(?:\s[^>]*)?>[\s\S]*?<\/effective_skills_index>/g, '')
    .trim();
  const digest = createHash('sha256').update(clean, 'utf8').digest('hex').slice(0, 16);
  return `${userCount}:${digest}`;
}

export function createDurableToolMiddleware(
  options: DurableToolMiddlewareOptions,
): DurableToolMiddleware {
  const middleware = new UnifiedToolExecutionMiddleware({
    sessionId: options.sessionId,
    maxAllowedTier: options.maxAllowedTier ?? 'T2_EXTERNAL_EFFECT',
    allowDestructive: options.allowDestructive,
    loop: {
      maxCallsPerTurn: options.maxCallsPerTurn ?? 32,
    },
    subagent: {
      currentDepth: options.isChild ? 1 : 0,
    },
    onAudit: options.onAudit,
  });

  let currentTurnKey = '';

  const observeGenerationMessages = (messages: readonly Message[]): boolean => {
    const nextKey = latestUserTurnKey(messages);
    if (!nextKey || nextKey === currentTurnKey) return false;
    currentTurnKey = nextKey;
    middleware.resetTurn();
    return true;
  };

  const beforeTool: NonNullable<ToolHooks['beforeTool']> = (call) => {
    const decision = middleware.beforeCall({
      callId: call.id,
      toolName: call.name,
      args: call.arguments,
      maxAllowedTierOverride: options.isRestrictedReadOnly?.()
        ? 'T0_READ'
        : undefined,
    });
    if (decision.decision === 'block') {
      return {
        block: decision.reason ?? 'Tool call blocked by execution middleware',
      };
    }
    return undefined;
  };

  const afterTool: NonNullable<ToolHooks['afterTool']> = (call, result) => {
    const outcome = middleware.afterCall({
      callId: call.id,
      toolName: call.name,
      isError: result.isError === true,
    });
    if (!outcome.warningDiagnostic) return undefined;
    return {
      ...result,
      diagnostics: [
        ...(result.diagnostics ?? []),
        {
          severity: 'warn' as const,
          code: 'LOOP_REPEAT_WARNING',
          message: outcome.warningDiagnostic,
        },
      ],
    };
  };

  return {
    middleware,
    beforeTool,
    afterTool,
    observeGenerationMessages,
    getMetrics: () => middleware.getMetrics(),
    getAuditLog: () => middleware.getAuditLog(),
  };
}
