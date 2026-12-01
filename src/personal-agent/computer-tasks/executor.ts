import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import {
  Type,
  validateToolArguments,
  type JsonObject,
} from '@earendil-works/pi-ai';
import type { MutableModels } from '@earendil-works/pi-ai/models';
import type { CallToolResult } from '@earendil-works/pi-mcp';
import {
  defineExtension,
  defineTool,
  hook,
  GenerationTask,
  ToolTask,
  type ConversationId,
  type RegistryReader,
  type TaskId,
  type ToolExecutionApi,
  type ToolRegistration,
} from '@earendil-works/pi-durable';
import { STORE_DIR } from '../../config.js';
import {
  MCP_CALL_MEMO,
  MCP_GENERATION_GRANTS_MEMO,
  McpCallIntentSchema,
  McpGenerationGrantSchema,
  McpGenerationGrantsSchema,
  mcpDigest,
  type McpCallIntent,
  type McpCatalogEntry,
  type McpGenerationGrant,
} from '../../mcp-contract.js';
import {
  McpDeliveryError,
  type McpDispatchConnection,
} from '../../mcp-client.js';
import { containsSensitiveCollaborationText } from '../collaboration/context-snapshot.js';
import { collaborationEpoch } from '../collaboration/store.js';
import { settleComputerCallApproval } from '../computer-approval-flow.js';
import {
  assertHumanScreenControlAbsent,
  assertScreenControlLease,
  ScreenLeaseError,
  withAgentScreenControl,
  type ScreenControlLeaseGrant,
} from '../computer-resources/screen-lease.js';
import { readDeviceAttachment } from '../device-attachments.js';
import { DeviceMcpBindingSchema, deviceDigest } from '../device-protocol.js';
import {
  cancelDeviceCommand,
  getDeviceCommand,
  validateDeviceMcpGrant,
} from '../device-store.js';
import type { PiDurableRuntimeAdapter } from '../durable-runtime.js';
import { EphemeralDeviceImages } from '../ephemeral-device-images.js';
import {
  cancelComputerTaskMcpApprovals,
  executeMcpApproval,
  getMcpApproval,
  requestMcpApproval,
  type McpApproval,
  type McpCallAuthority,
} from '../mcp-approval-store.js';
import {
  productModelConfiguration,
  registerComputerTaskModelProvider,
} from '../product-model.js';
import { listProductInputs } from '../product-runtime-store.js';
import {
  assertComputerTaskExecutionAuthority,
  imageConsentScope,
} from './authority.js';
import {
  beginComputerTaskExecution,
  chargeComputerTaskModelRequest,
  chargeComputerTaskToolCall,
  computerTaskBudgetLimits,
  ComputerTaskBudgetError,
  ComputerTaskDeviceDisconnectedError,
  ComputerTaskNeedsConfigurationError,
  ComputerTaskTakeoverPausedError,
  pauseComputerTaskForTakeover,
  readComputerTaskExecution,
  recordComputerTaskActionDenied,
  recordComputerTaskActionDispatched,
  recordComputerTaskObservation,
  registerComputerTaskWakeup,
  settleComputerTaskExecution,
  type ComputerTaskExecutionOutcome,
} from './execution-store.js';
import { verifyNativeComputerTaskSource } from './native-source.js';
import { prepareOwnedComputerConversation } from './owned-conversation.js';
import {
  readComputerTaskNativeLease,
  readComputerTaskNativeLeaseByConversation,
  readComputerTaskRequestById,
  readComputerTaskSessionForStart,
  readComputerTaskStart,
  registerComputerTaskNativeLease,
  settleComputerTaskNativeLease,
} from './request-store.js';

export const COMPUTER_TASK_ALLOWED_TOOLS = [
  'list_windows',
  'observe_window',
  'act_on_window',
] as const;

type AllowedComputerToolName = (typeof COMPUTER_TASK_ALLOWED_TOOLS)[number];

export type ActiveComputerTaskSession = {
  requestId: string;
  ownerId: string;
  parentSessionId: string;
  taskSessionId: string;
  workspaceJid: string;
  computerId: string;
  deviceConsentId: string;
  consentDigest: string;
  childConversationId: number;
  childInputs: Map<string, string>;
  deadlineAt: number;
  deviceImages: EphemeralDeviceImages;
  abortController: AbortController;
  activeAgentScreenLease: ScreenControlLeaseGrant | null;
  mcpAuthority: McpCallAuthority;
  assertAuthority: () => ReturnType<
    typeof assertComputerTaskExecutionAuthority
  >;
  pauseAttempt: (error?: unknown) => void;
  fenceWithError: (error: unknown) => void;
  fenceOutcome: () =>
    | {
        outcome: Exclude<
          ComputerTaskExecutionOutcome,
          'running' | 'awaiting_human_takeover' | 'completed'
        >;
        code: string;
      }
    | undefined;
};

type HostDeps = {
  sessionId: string;
  ownerId: string;
  workspaceJid: string;
  executionOwner: string;
  models: MutableModels;
  registry: RegistryReader;
  adapter: () => PiDurableRuntimeAdapter;
  authorizeRoot: (tool?: string) => void;
  mcpEntries: () => readonly McpCatalogEntry[];
  mcpGrants: () => readonly McpGenerationGrant[];
  mcpConnection: (entry: McpCatalogEntry) => McpDispatchConnection;
  recheckMcpGrant: (grant: McpGenerationGrant) => void;
  onApproval: (approval: McpApproval) => void | Promise<void>;
  onTakeover?: () => void | Promise<void>;
};

function classifyFenceError(error: unknown): {
  outcome: Exclude<
    ComputerTaskExecutionOutcome,
    'running' | 'awaiting_human_takeover' | 'completed'
  >;
  code: string;
} {
  if (error instanceof ComputerTaskNeedsConfigurationError)
    return { outcome: 'needs_configuration', code: 'needs_configuration' };
  if (error instanceof ComputerTaskDeviceDisconnectedError)
    return { outcome: 'device_disconnected', code: 'device_disconnected' };
  if (error instanceof ComputerTaskBudgetError)
    return { outcome: 'budget_exhausted', code: 'budget_exhausted' };
  const message = error instanceof Error ? error.message : String(error ?? '');
  if (message.includes('revoked'))
    return { outcome: 'revoked', code: 'image_consent_revoked' };
  if (message.includes('expired'))
    return { outcome: 'expired', code: 'deadline_expired' };
  if (message.includes('stopped'))
    return { outcome: 'stopped', code: 'owner_stopped' };
  if (message.includes('uncertain'))
    return { outcome: 'uncertain', code: 'uncertain' };
  return { outcome: 'failed', code: 'authority_unavailable' };
}

function modelOutput(
  result: CallToolResult,
  imageReady: boolean,
): { type: 'text'; text: string }[] {
  const output: { type: 'text'; text: string }[] = [];
  for (const block of result.content ?? []) {
    if (block.type === 'text') output.push({ type: 'text', text: block.text });
    else
      output.push({
        type: 'text',
        text: `[MCP ${block.type} retained in the authorized call receipt; an approved content adapter is required.]`,
      });
  }
  if (
    result.structuredContent &&
    typeof result.structuredContent === 'object' &&
    '__opendot_device_attachment' in result.structuredContent
  )
    output.push({
      type: 'text',
      text: imageReady
        ? '截图已安全接收；图片仅可能附于处理本次请求，不会保留在会话历史中。'
        : '截图已安全接收，但当前会话尚未启用图片模型输入，无法查看图片内容。',
    });
  if (!output.length && result.structuredContent !== undefined)
    output.push({
      type: 'text',
      text: JSON.stringify(result.structuredContent),
    });
  return output;
}

function extractObservationSummary(result: CallToolResult): string {
  const texts = (result.content ?? [])
    .filter(
      (block): block is { type: 'text'; text: string } => block.type === 'text',
    )
    .map((block) => block.text.trim())
    .filter(Boolean);
  if (texts.length) return texts.join('\n').slice(0, 1024);
  if (result.structuredContent !== undefined) {
    const clean = { ...(result.structuredContent as Record<string, unknown>) };
    delete clean.__opendot_device_attachment;
    return JSON.stringify(clean).slice(0, 1024);
  }
  return 'observed';
}

function grantForIntent(intent: McpCallIntent): McpGenerationGrant {
  const {
    source: _source,
    operation: _operation,
    call_id: _call,
    arguments_digest: _arguments,
    ...grant
  } = intent;
  return McpGenerationGrantSchema.parse(grant);
}

function ensurePrivateTaskWorkspace(taskSessionId: string, customCwd: string) {
  const root = path.resolve(path.join(STORE_DIR, 'computer-task-workspaces'));
  const expected = path.resolve(path.join(root, taskSessionId));
  const target = path.resolve(customCwd);
  if (target !== expected || !target.startsWith(root + path.sep))
    throw new Error('ComputerTask workspace path invalid');
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
}

export function createComputerTaskHost(deps: HostDeps) {
  const activeByConversation = new Map<number, ActiveComputerTaskSession>();

  const requireActive = (conversationId: ConversationId) => {
    const active = activeByConversation.get(Number(conversationId));
    const lease = readComputerTaskNativeLeaseByConversation(
      deps.sessionId,
      deps.ownerId,
      Number(conversationId),
    );
    if (!active || !lease || lease.state !== 'active')
      throw new Error('ComputerTask native lease unavailable');
    return active;
  };

  const makeTool = (toolName: AllowedComputerToolName, description: string) =>
    defineTool({
      name: toolName,
      description,
      parameters: Type.Object({}, { additionalProperties: true }),
      replay: 'safe',
      async execute(args, api, context) {
        const active = requireActive(api.conversationId);
        try {
          active.assertAuthority();
        } catch (error) {
          if (error instanceof ComputerTaskTakeoverPausedError) {
            active.pauseAttempt(error);
          } else {
            active.fenceWithError(error);
          }
          throw error;
        }
        try {
          chargeComputerTaskToolCall(active.requestId, active.ownerId);
        } catch (error) {
          if (error instanceof ComputerTaskTakeoverPausedError) {
            active.pauseAttempt(error);
          } else {
            active.fenceWithError(error);
          }
          throw error;
        }
        if (toolName === 'act_on_window') {
          const currentExec = readComputerTaskExecution(
            active.ownerId,
            active.parentSessionId,
            active.requestId,
          );
          if (!currentExec || currentExec.outcome !== 'running') {
            const pauseErr = new ComputerTaskTakeoverPausedError(
              'ComputerTask is paused for human takeover',
            );
            active.pauseAttempt(pauseErr);
            throw pauseErr;
          }
          if (currentExec.needs_reobservation === 1) {
            return {
              isError: true,
              output: [
                {
                  type: 'text' as const,
                  text: 'Re-observation required after human takeover: call observe_window first before act_on_window.',
                },
              ],
              details: { state: 'reobservation_required' } as Record<
                string,
                string
              >,
            };
          }
          try {
            assertHumanScreenControlAbsent(active.computerId, active.ownerId);
          } catch (error) {
            if (error instanceof ScreenLeaseError) {
              return {
                isError: true,
                output: [
                  {
                    type: 'text' as const,
                    text: 'Human screen control lease is active; act_on_window is blocked until owner resumes.',
                  },
                ],
                details: { code: error.code } as Record<string, string>,
              };
            }
            throw error;
          }
        }
        const entry = deps
          .mcpEntries()
          .find(
            (item) =>
              item.identity.original_name === toolName &&
              deps
                .mcpGrants()
                .some(
                  (grant) =>
                    grant.grant_id === active.deviceConsentId &&
                    grant.registered_name === item.identity.registered_name,
                ),
          );
        if (!entry)
          throw new Error(`ComputerTask tool ${toolName} unavailable`);
        const adapter = deps.adapter();
        const source = await adapter.productToolSource(
          api.conversationId,
          api.taskId,
        );
        const generation = await api.getTask(
          source.generationTaskId as TaskId,
          context,
        );
        const grants = McpGenerationGrantsSchema.parse(
          generation?.memos?.[MCP_GENERATION_GRANTS_MEMO],
        );
        const grant = grants.find(
          (item) =>
            item.grant_id === active.deviceConsentId &&
            item.original_name === toolName &&
            item.registered_name === entry.identity.registered_name,
        );
        if (!grant)
          throw new Error(
            'ComputerTask MCP tool was not granted to this native generation',
          );
        const validatedArgs = validateToolArguments(
          {
            name: toolName,
            description: entry.definition.description ?? description,
            parameters: Type.Unsafe(entry.definition.inputSchema),
          },
          {
            type: 'toolCall',
            id: api.callId,
            name: toolName,
            arguments: args as JsonObject,
          },
        ) as Record<string, unknown>;
        const { member: _member, ...base } = grant;
        const intent = McpCallIntentSchema.parse(
          await api.memo(
            MCP_CALL_MEMO,
            {
              ...base,
              operation: 'mcp.call',
              call_id: randomUUID(),
              arguments_digest: mcpDigest(validatedArgs),
              source: {
                runtime: 'pi-durable',
                conversation_id: source.conversationId,
                tool_task_id: source.toolTaskId,
                generation_task_id: source.generationTaskId,
                ancestor_task_ids: await adapter.productToolAncestry(
                  api.conversationId,
                  api.taskId,
                ),
                call_id: api.callId,
                inputs: source.inputs.map((input) => ({
                  submission_id: input.submissionId,
                  request_id: input.requestId,
                  entry_id: input.entryId,
                })),
              },
            },
            context,
          ),
        );
        const approval = await requestMcpApproval(
          intent,
          validatedArgs,
          active.mcpAuthority,
        );
        const settledApproval =
          toolName === 'act_on_window'
            ? approval
            : await settleComputerCallApproval(
                approval,
                validatedArgs,
                active.mcpAuthority,
              );
        await deps.onApproval(settledApproval);
        const combinedSignal = context.abortSignal
          ? AbortSignal.any([
              context.abortSignal,
              active.abortController.signal,
            ])
          : active.abortController.signal;
        let current = settledApproval;
        while (current.state === 'pending') {
          await delay(100, undefined, { signal: combinedSignal });
          try {
            active.mcpAuthority.recheck(intent);
          } catch (error) {
            if (error instanceof ComputerTaskTakeoverPausedError) {
              active.pauseAttempt(error);
              cancelComputerTaskMcpApprovals(
                deps.sessionId,
                deps.ownerId,
                Number(api.conversationId),
                'computer-task-takeover',
              );
            } else {
              active.fenceWithError(error);
              cancelComputerTaskMcpApprovals(
                deps.sessionId,
                deps.ownerId,
                Number(api.conversationId),
                'computer-task-fenced',
              );
            }
            throw error;
          }
          current = getMcpApproval(intent.call_id, deps.ownerId);
        }
        if (current.state === 'denied' || current.state === 'cancelled') {
          if (toolName === 'act_on_window' && current.state === 'denied')
            recordComputerTaskActionDenied(
              active.requestId,
              active.ownerId,
              intent.call_id,
            );
          return {
            isError: true,
            output: [
              {
                type: 'text' as const,
                text:
                  current.state === 'denied'
                    ? 'MCP call denied by owner.'
                    : 'MCP call cancelled.',
              },
            ],
            details: { callId: intent.call_id, state: current.state },
          };
        }
        try {
          active.mcpAuthority.recheck(intent);
        } catch (error) {
          if (error instanceof ComputerTaskTakeoverPausedError) {
            active.pauseAttempt(error);
          } else {
            active.fenceWithError(error);
          }
          throw error;
        }
        try {
          const runDispatch = async () =>
            executeMcpApproval({
              id: intent.call_id,
              ownerId: deps.ownerId,
              executionOwner: deps.executionOwner,
              signal: combinedSignal,
              connection: deps.mcpConnection(entry),
              authority: active.mcpAuthority,
            });
          const result =
            toolName === 'act_on_window'
              ? await withAgentScreenControl(
                  {
                    resourceId: active.computerId,
                    ownerId: active.ownerId,
                    sessionId: active.parentSessionId,
                    dotId: `computer-task:${active.requestId}`,
                  },
                  async (screenLease) => {
                    if (screenLease) {
                      active.activeAgentScreenLease = screenLease;
                    }
                    try {
                      active.mcpAuthority.recheck(intent);
                      recordComputerTaskActionDispatched(
                        active.requestId,
                        active.ownerId,
                        intent.call_id,
                      );
                      return await runDispatch();
                    } finally {
                      active.activeAgentScreenLease = null;
                    }
                  },
                )
              : await runDispatch();
          let imageReady = false;
          if (
            result.structuredContent &&
            typeof result.structuredContent === 'object'
          ) {
            const raw = (result.structuredContent as Record<string, unknown>)
              .__opendot_device_attachment;
            if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
              const image = raw as Record<string, unknown>;
              if (
                image.command_id !== intent.call_id ||
                typeof image.digest !== 'string' ||
                !/^[0-9a-f]{64}$/.test(image.digest) ||
                image.mime !== 'image/png' ||
                !Number.isSafeInteger(image.size) ||
                !Number.isSafeInteger(image.expires_at)
              )
                throw new Error('Device image receipt unavailable');
              const command = getDeviceCommand(intent.call_id);
              if (!command || command.state !== 'completed')
                throw new Error('Device image command unavailable');
              const binding = DeviceMcpBindingSchema.parse(
                JSON.parse(command.binding),
              );
              const verifyImage = () => {
                active.assertAuthority();
                active.mcpAuthority.recheck(intent);
                const currentCmd = getDeviceCommand(intent.call_id);
                const approvalRow = getMcpApproval(
                  intent.call_id,
                  deps.ownerId,
                );
                if (
                  !currentCmd ||
                  currentCmd.state !== 'completed' ||
                  currentCmd.owner_id !== deps.ownerId ||
                  currentCmd.session_id !== deps.sessionId ||
                  currentCmd.params_digest !== deviceDigest(binding) ||
                  approvalRow.state !== 'completed' ||
                  mcpDigest(approvalRow.intent) !== mcpDigest(intent) ||
                  mcpDigest(binding.intent) !== mcpDigest(intent) ||
                  validateDeviceMcpGrant(binding).allow_images !== 1
                )
                  throw new Error('Device image authority unavailable');
              };
              const expiresAt = image.expires_at as number;
              const bytes = readDeviceAttachment(
                {
                  commandId: command.id,
                  ownerId: deps.ownerId,
                  sessionId: deps.sessionId,
                  nodeId: command.node_id,
                  paramsDigest: command.params_digest,
                  expiresAt,
                },
                image.digest,
                verifyImage,
              );
              try {
                if (bytes.length !== image.size)
                  throw new Error('Device image size mismatch');
                active.deviceImages.add(
                  api.callId,
                  intent.call_id,
                  bytes,
                  expiresAt,
                  verifyImage,
                );
                imageReady = true;
              } catch (error) {
                bytes.fill(0);
                throw error;
              }
            }
          }
          if (toolName === 'observe_window')
            recordComputerTaskObservation(
              active.requestId,
              active.ownerId,
              intent.call_id,
              extractObservationSummary(result),
            );
          return {
            output: modelOutput(result, imageReady),
            details: { callId: intent.call_id, state: 'completed' },
          };
        } catch (error) {
          if (error instanceof ComputerTaskTakeoverPausedError) throw error;
          if (combinedSignal.aborted) throw error;
          if (error instanceof ScreenLeaseError) {
            return {
              isError: true,
              output: [
                {
                  type: 'text' as const,
                  text: `Screen control fenced (${error.code}); action was not dispatched.`,
                },
              ],
              details: { callId: intent.call_id, code: error.code },
            };
          }
          const state = getMcpApproval(intent.call_id, deps.ownerId).state;
          return {
            isError: true,
            output: [
              {
                type: 'text' as const,
                text:
                  error instanceof McpDeliveryError
                    ? error.message
                    : state === 'completed'
                      ? 'MCP operation completed; result access is no longer authorized.'
                      : 'MCP call blocked; no verified completion receipt.',
              },
            ],
            details: { callId: intent.call_id, state },
          };
        }
      },
    });

  const listWindowsTool = makeTool(
    'list_windows',
    'List available application windows on the owner-authorized device.',
  );
  const observeWindowTool = makeTool(
    'observe_window',
    'Observe the authorized application window and return current state and screenshot.',
  );
  const actOnWindowTool = makeTool(
    'act_on_window',
    'Perform one window action; always requires exact-call owner approval.',
  );
  const RequestTakeoverArgsSchema = z.strictObject({
    reason: z.enum(['login', 'captcha', 'mfa', 'manual_step']),
    summary: z.string().min(1).max(240).optional(),
  });
  const requestHumanTakeoverTool = defineTool({
    name: 'request_human_takeover',
    description:
      'Pause execution and hand off control to the owner for login, password, MFA, CAPTCHA, or manual intervention. Never include passwords, tokens, OTPs, or secrets.',
    parameters: Type.Object(
      {
        reason: Type.Union([
          Type.Literal('login'),
          Type.Literal('captcha'),
          Type.Literal('mfa'),
          Type.Literal('manual_step'),
        ]),
        summary: Type.Optional(Type.String({ minLength: 1, maxLength: 240 })),
      },
      { additionalProperties: false },
    ),
    replay: 'safe',
    async execute(args, api) {
      const active = requireActive(api.conversationId);
      try {
        active.assertAuthority();
      } catch (error) {
        if (error instanceof ComputerTaskTakeoverPausedError) {
          active.pauseAttempt(error);
        } else {
          active.fenceWithError(error);
        }
        throw error;
      }
      const parsed = RequestTakeoverArgsSchema.safeParse(args);
      if (!parsed.success) {
        return {
          isError: true,
          output: [
            {
              type: 'text' as const,
              text: 'Invalid takeover request: only non-secret reason and optional safe summary are allowed.',
            },
          ],
          details: { state: 'invalid_takeover_args' } as Record<string, string>,
        };
      }
      if (
        parsed.data.summary &&
        containsSensitiveCollaborationText(parsed.data.summary)
      ) {
        return {
          isError: true,
          output: [
            {
              type: 'text' as const,
              text: 'Refused: never pass passwords, tokens, or secrets into takeover requests.',
            },
          ],
          details: { state: 'sensitive_text_rejected' } as Record<
            string,
            string
          >,
        };
      }
      try {
        chargeComputerTaskToolCall(active.requestId, active.ownerId);
      } catch (error) {
        if (error instanceof ComputerTaskTakeoverPausedError) {
          active.pauseAttempt(error);
        } else {
          active.fenceWithError(error);
        }
        throw error;
      }
      pauseComputerTaskForTakeover({
        requestId: active.requestId,
        ownerId: active.ownerId,
        parentSessionId: active.parentSessionId,
        reason: `model_takeover:${parsed.data.reason}`,
        skipWake: true,
      });
      active.deviceImages.clear();
      const cancelledIds = cancelComputerTaskMcpApprovals(
        deps.sessionId,
        deps.ownerId,
        Number(api.conversationId),
        'computer-task-takeover',
      );
      for (const id of cancelledIds)
        cancelDeviceCommand(id, 'computer-task-takeover');
      await deps.onTakeover?.();
      const timer = setTimeout(() => {
        active.pauseAttempt(
          new ComputerTaskTakeoverPausedError('Model requested human takeover'),
        );
      }, 20);
      timer.unref?.();
      return {
        output: [
          {
            type: 'text' as const,
            text: JSON.stringify({
              state: 'awaiting_human_takeover',
              reason: parsed.data.reason,
            }),
          },
        ],
        details: {
          state: 'awaiting_human_takeover',
          reason: parsed.data.reason,
        } as Record<string, string>,
      };
    },
  });
  const mcpTools: ToolRegistration[] = [
    listWindowsTool,
    observeWindowTool,
    actOnWindowTool,
  ];
  const allTools: ToolRegistration[] = [...mcpTools, requestHumanTakeoverTool];

  const extension = defineExtension({
    name: 'miniclaw-computer-task',
    tools: allTools,
    hooks: [
      hook(GenerationTask, {
        beforeRequest: async (_request, api, context) => {
          const active = requireActive(api.conversationId);
          try {
            active.assertAuthority();
          } catch (error) {
            if (error instanceof ComputerTaskTakeoverPausedError) {
              active.pauseAttempt(error);
            } else {
              active.fenceWithError(error);
            }
            throw error;
          }
          const grants = McpGenerationGrantsSchema.parse(
            deps
              .mcpGrants()
              .filter(
                (grant) =>
                  grant.grant_id === active.deviceConsentId &&
                  (COMPUTER_TASK_ALLOWED_TOOLS as readonly string[]).includes(
                    grant.original_name,
                  ),
              ),
          );
          if (!grants.length)
            throw new Error('ComputerTask device grants unavailable');
          for (const grant of grants) deps.recheckMcpGrant(grant);
          await api.memo(MCP_GENERATION_GRANTS_MEMO, grants, context);
          return undefined;
        },
        onYield: async (_answer, api) => {
          const active = activeByConversation.get(Number(api.conversationId));
          if (!active) return undefined;
          const exec = readComputerTaskExecution(
            active.ownerId,
            active.parentSessionId,
            active.requestId,
          );
          if (!exec || exec.outcome !== 'running') return undefined;
          const hasBudget =
            exec.model_requests_used < exec.max_model_requests &&
            exec.tool_calls_used < exec.max_tool_calls;
          if (!hasBudget) return undefined;
          if (exec.needs_reobservation === 1) {
            return {
              continue:
                'Re-observation required after human takeover: call observe_window now to independently inspect the post-takeover window state before acting or concluding.',
            };
          }
          if (exec.action_dispatched > 0 && exec.verified_after_action === 0) {
            return {
              continue:
                'Verification required: call observe_window now to independently verify the post-action state before concluding.',
            };
          }
          if (exec.observe_count === 0 && exec.action_denied === 0) {
            return {
              continue:
                'Observation required: call observe_window to inspect the window state before concluding.',
            };
          }
          return undefined;
        },
      }),
      hook(ToolTask, {
        beforeTool: async (_call, api) => {
          const active = requireActive(api.conversationId);
          try {
            active.assertAuthority();
          } catch (error) {
            if (error instanceof ComputerTaskTakeoverPausedError) {
              active.pauseAttempt(error);
            } else {
              active.fenceWithError(error);
            }
            throw error;
          }
          return undefined;
        },
      }),
    ],
  });

  const activeAuthorityForConversation = (conversationId: number) =>
    activeByConversation.get(conversationId)?.mcpAuthority;

  const isAllowedChildMcpToolName = (
    conversationId: ConversationId,
    callName: string,
    originalName: string,
  ) =>
    activeByConversation.has(Number(conversationId)) &&
    callName === originalName &&
    (COMPUTER_TASK_ALLOWED_TOOLS as readonly string[]).includes(originalName);

  const runComputerTaskStart = async (
    args: { requestId: string },
    api: ToolExecutionApi,
    execution: Parameters<ToolExecutionApi['commit']>[1],
  ) => {
    deps.authorizeRoot('computer_task');
    const start = readComputerTaskStart(
      deps.ownerId,
      deps.sessionId,
      args.requestId,
    );
    if (!start) throw new Error('ComputerTask start unavailable');
    const assertCurrent = () => {
      deps.authorizeRoot('computer_task');
      return assertComputerTaskExecutionAuthority({
        workspaceJid: deps.workspaceJid,
        parentSessionId: deps.sessionId,
        ownerId: deps.ownerId,
        requestId: start.request_id,
        deviceConsentId: start.device_consent_id,
        consentDigest: start.consent_digest,
      });
    };
    const initial = assertCurrent();
    const parentAbortSignal = execution.abortSignal;
    if (!parentAbortSignal || parentAbortSignal.aborted)
      throw new Error('ComputerTask native task unavailable');
    const adapter = deps.adapter();
    const source = await adapter.productToolSource(
      api.conversationId,
      api.taskId,
    );
    let productInputs = listProductInputs(deps.sessionId);
    for (let attempt = 0; attempt < 100; attempt++) {
      if (
        source.inputs.every((item) =>
          productInputs.some(
            (row) =>
              row.request_id === item.requestId &&
              row.submission_id === item.submissionId,
          ),
        )
      )
        break;
      await delay(20, undefined, { signal: execution.abortSignal });
      productInputs = listProductInputs(deps.sessionId);
    }
    const proof = await verifyNativeComputerTaskSource({
      adapter,
      sessionId: deps.sessionId,
      ownerId: deps.ownerId,
      conversationId: api.conversationId,
      taskId: api.taskId,
      callId: api.callId,
      sourceRequestId: start.native_input_request_id,
      requestBody: JSON.stringify(args),
      expectedEpoch: collaborationEpoch(deps.sessionId),
      expectedTool: 'computer_task_start',
    });
    const task = readComputerTaskSessionForStart(start);
    if (!task || !task.custom_cwd)
      throw new Error('ComputerTask Session unavailable');
    const consentedGrants = deps
      .mcpGrants()
      .filter(
        (grant) =>
          grant.grant_id === start.device_consent_id &&
          (COMPUTER_TASK_ALLOWED_TOOLS as readonly string[]).includes(
            grant.original_name,
          ),
      );
    const taskTools = [
      ...mcpTools.filter((tool) =>
        consentedGrants.some((grant) => grant.original_name === tool.name),
      ),
      requestHumanTakeoverTool,
    ];
    if (!taskTools.some((tool) => tool.name === 'observe_window'))
      throw new Error('ComputerTask observe_window grant unavailable');
    const instructions =
      'You are an isolated ComputerTask vision worker. Inspect the window with observe_window. Every external act_on_window requires explicit owner approval. After any act_on_window, you MUST call observe_window again to independently verify the resulting state before concluding. If login, password, MFA, CAPTCHA, or human intervention is needed, call request_human_takeover without including any password or secret.';
    const owned = await prepareOwnedComputerConversation(
      api,
      execution,
      {
        requestId: start.request_id,
        productSessionId: task.session_id,
        consentScopeDigest: start.consent_digest,
        connectionRevision: task.connection_revision,
        model: {
          provider: `miniclaw-computer-${task.session_id}`,
          modelId: task.model_id,
        },
        cwd: task.custom_cwd,
        instructions,
        extensions: [extension],
        tools: taskTools,
      },
      deps.registry,
      () => {
        assertCurrent();
      },
    );
    ensurePrivateTaskWorkspace(task.session_id, task.custom_cwd);
    const lease = registerComputerTaskNativeLease({
      start,
      sourceInputId: proof.inputId,
      sourceSubmissionId: proof.sourceSubmissionId,
      sourceId: proof.nativeSourceId,
      nativeToolTaskId: proof.nativeTaskId,
      generationTaskId: proof.generationTaskId,
      callId: proof.callId,
      epoch: proof.epoch,
      nativeConversationId: Number(owned.childId),
      scopeDigest: owned.scopeDigest,
      registryVersion: owned.registryVersion,
      resolve: (request, model) =>
        imageConsentScope(
          deps.workspaceJid,
          deps.sessionId,
          deps.ownerId,
          start.device_consent_id,
          request,
          model,
        ),
    });
    if (!lease || lease.state !== 'active')
      throw new Error('ComputerTask lease unavailable');
    const limits = computerTaskBudgetLimits();
    beginComputerTaskExecution({
      requestId: start.request_id,
      ownerId: deps.ownerId,
      parentSessionId: deps.sessionId,
      taskSessionId: task.session_id,
      resourceId: initial.decision.computerId,
      maxModelRequests: limits.maxModelRequests,
      maxToolCalls: limits.maxToolCalls,
    });
    const deviceImages = new EphemeralDeviceImages();
    let attemptAbortController = new AbortController();
    let fenced:
      | {
          outcome: Exclude<
            ComputerTaskExecutionOutcome,
            'running' | 'awaiting_human_takeover' | 'completed'
          >;
          code: string;
        }
      | undefined;
    let wakeupWaiter: (() => void) | null = null;
    const cancelPendingTaskApprovals = (resolution: string) => {
      const cancelledIds = cancelComputerTaskMcpApprovals(
        deps.sessionId,
        deps.ownerId,
        Number(owned.childId),
        resolution,
      );
      for (const id of cancelledIds) cancelDeviceCommand(id, resolution);
    };
    const pauseAttempt = (error?: unknown) => {
      deviceImages.clear();
      cancelPendingTaskApprovals('computer-task-takeover');
      const err =
        error instanceof ComputerTaskTakeoverPausedError
          ? error
          : new ComputerTaskTakeoverPausedError(
              'ComputerTask paused for human takeover',
            );
      if (!attemptAbortController.signal.aborted) {
        attemptAbortController.abort(err);
      }
      wakeupWaiter?.();
    };
    const fenceWithError = (error: unknown) => {
      if (error instanceof ComputerTaskTakeoverPausedError) {
        pauseAttempt(error);
        return;
      }
      if (!fenced) fenced = classifyFenceError(error);
      deviceImages.clear();
      if (!attemptAbortController.signal.aborted) {
        attemptAbortController.abort(error);
      }
      wakeupWaiter?.();
    };
    const initialChildRequestId = `computer-task-exec:${start.request_id}`;
    const initialChildInputContent = JSON.stringify({
      requestId: start.request_id,
      goal: initial.decision.goal,
      guidance:
        'Execute this owner-authorized ComputerTask. Call observe_window first. Any act_on_window requires owner approval and must be followed by an independent observe_window verification.',
    });
    const childInputs = new Map<string, string>([
      [initialChildRequestId, initialChildInputContent],
    ]);
    const assertExecution = () =>
      assertComputerTaskExecutionAuthority({
        workspaceJid: deps.workspaceJid,
        parentSessionId: deps.sessionId,
        ownerId: deps.ownerId,
        requestId: start.request_id,
        deviceConsentId: start.device_consent_id,
        consentDigest: start.consent_digest,
        requireActiveLease: true,
      });
    const mcpAuthority: McpCallAuthority = {
      verifySource: async (intent) => {
        mcpAuthority.recheck(intent);
        if (
          intent.source.runtime !== 'pi-durable' ||
          Number(intent.source.conversation_id) !== Number(owned.childId)
        )
          throw new Error('ComputerTask MCP source unavailable');
        const bindings = intent.source.inputs.map((input) => {
          const binding = childInputs.get(input.request_id);
          if (!binding)
            throw new Error('ComputerTask MCP input binding unavailable');
          return { requestId: input.request_id, binding };
        });
        await adapter.verifyMcpToolIntent(intent, bindings);
        mcpAuthority.recheck(intent);
      },
      recheck: (intent) => {
        assertExecution();
        if (activeSession.activeAgentScreenLease) {
          assertScreenControlLease({
            resourceId: activeSession.computerId,
            ownerId: deps.ownerId,
            sessionId: deps.sessionId,
            dotId: `computer-task:${start.request_id}`,
            leaseId: activeSession.activeAgentScreenLease.leaseId,
            token: activeSession.activeAgentScreenLease.token,
            fencingEpoch: activeSession.activeAgentScreenLease.fencingEpoch,
          });
        }
        if (
          intent.source.runtime !== 'pi-durable' ||
          intent.session_id !== deps.sessionId ||
          intent.owner_id !== deps.ownerId ||
          intent.workspace_jid !== deps.workspaceJid ||
          Number(intent.source.conversation_id) !== Number(owned.childId) ||
          intent.grant_id !== start.device_consent_id
        )
          throw new Error('ComputerTask MCP authority unavailable');
        deps.recheckMcpGrant(grantForIntent(intent));
      },
    };
    const activeSession: ActiveComputerTaskSession = {
      requestId: start.request_id,
      ownerId: deps.ownerId,
      parentSessionId: deps.sessionId,
      taskSessionId: task.session_id,
      workspaceJid: deps.workspaceJid,
      computerId: initial.decision.computerId,
      deviceConsentId: start.device_consent_id,
      consentDigest: start.consent_digest,
      childConversationId: Number(owned.childId),
      childInputs,
      deadlineAt: initial.decision.expiresAt,
      deviceImages,
      abortController: attemptAbortController,
      activeAgentScreenLease: null,
      mcpAuthority,
      assertAuthority: assertExecution,
      pauseAttempt,
      fenceWithError,
      fenceOutcome: () => fenced,
    };
    activeByConversation.set(Number(owned.childId), activeSession);
    const unregisterWakeup = registerComputerTaskWakeup(
      start.request_id,
      () => {
        const execRow = readComputerTaskExecution(
          deps.ownerId,
          deps.sessionId,
          start.request_id,
        );
        if (execRow?.outcome === 'awaiting_human_takeover') {
          pauseAttempt();
        } else if (execRow && execRow.outcome !== 'running') {
          fenceWithError(new Error(execRow.error_code ?? execRow.outcome));
        } else {
          wakeupWaiter?.();
        }
      },
    );
    const onParentAbort = () => {
      try {
        assertExecution();
      } catch (error) {
        if (error instanceof ComputerTaskTakeoverPausedError) {
          fenceWithError(new Error('ComputerTask stopped'));
          return;
        }
        fenceWithError(error);
        return;
      }
      const requestRow = readComputerTaskRequestById(
        deps.ownerId,
        deps.sessionId,
        start.request_id,
      );
      const execRow = readComputerTaskExecution(
        deps.ownerId,
        deps.sessionId,
        start.request_id,
      );
      if (execRow && execRow.outcome !== 'running') {
        fenceWithError(new Error(execRow.error_code ?? execRow.outcome));
      } else if (requestRow?.state === 'stopped') {
        fenceWithError(new Error('ComputerTask stopped'));
      } else {
        fenceWithError(new Error('ComputerTask aborted'));
      }
    };
    execution.abortSignal.addEventListener('abort', onParentAbort, {
      once: true,
    });
    const deadlineMs = Math.max(0, initial.decision.expiresAt - Date.now());
    const deadlineTimer = setTimeout(() => {
      fenceWithError(new Error('ComputerTask expired'));
    }, deadlineMs);
    deadlineTimer.unref?.();
    const fenceTimer = setInterval(() => {
      const execRow = readComputerTaskExecution(
        deps.ownerId,
        deps.sessionId,
        start.request_id,
      );
      if (execRow?.outcome === 'awaiting_human_takeover') {
        const requestRow = readComputerTaskRequestById(
          deps.ownerId,
          deps.sessionId,
          start.request_id,
        );
        if (Date.now() >= initial.decision.expiresAt) {
          fenceWithError(new Error('ComputerTask expired'));
        } else if (requestRow?.state === 'stopped') {
          fenceWithError(new Error('ComputerTask stopped'));
        }
        return;
      }
      try {
        assertExecution();
      } catch (error) {
        fenceWithError(error);
      }
    }, 250);
    fenceTimer.unref?.();

    const waitForResumeOrFence = async () => {
      while (!fenced && !parentAbortSignal.aborted) {
        const execRow = readComputerTaskExecution(
          deps.ownerId,
          deps.sessionId,
          start.request_id,
        );
        if (!execRow || execRow.outcome !== 'awaiting_human_takeover') return;
        if (Date.now() >= initial.decision.expiresAt) {
          fenceWithError(new Error('ComputerTask expired'));
          return;
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            wakeupWaiter = null;
            resolve();
          }, 250);
          timer.unref?.();
          wakeupWaiter = () => {
            clearTimeout(timer);
            wakeupWaiter = null;
            resolve();
          };
        });
      }
    };

    let childText = '';
    let childCompleted = false;
    let childReason: string | null = null;
    let submittedInitial = false;
    try {
      registerComputerTaskModelProvider(deps.models, {
        taskSessionId: task.session_id,
        expectedFingerprint: task.model_fingerprint,
        assertAuthority: () => {
          try {
            assertExecution();
            return productModelConfiguration(
              task.workspace_jid,
              task.provider_id,
              { readOnly: true },
            );
          } catch (error) {
            fenceWithError(error);
            throw error;
          }
        },
        chargeModelRequest: () => ({
          dispatch: () => {
            try {
              assertExecution();
              chargeComputerTaskModelRequest(start.request_id, deps.ownerId);
            } catch (error) {
              fenceWithError(error);
              throw error;
            }
          },
          settle: () => {},
        }),
        deviceImages,
      });

      while (!fenced && !parentAbortSignal.aborted) {
        const currentExec = readComputerTaskExecution(
          deps.ownerId,
          deps.sessionId,
          start.request_id,
        );
        if (!currentExec) {
          fenced = { outcome: 'failed', code: 'execution_missing' };
          break;
        }
        if (currentExec.outcome === 'awaiting_human_takeover') {
          await waitForResumeOrFence();
          continue;
        }
        if (currentExec.outcome !== 'running') {
          break;
        }

        const childRequestId =
          currentExec.takeover_epoch === 0 && !submittedInitial
            ? initialChildRequestId
            : `computer-task-exec:${start.request_id}:resume:${currentExec.takeover_epoch}`;
        const childInputContent =
          childRequestId === initialChildRequestId
            ? initialChildInputContent
            : JSON.stringify({
                requestId: start.request_id,
                goal: initial.decision.goal,
                takeoverEpoch: currentExec.takeover_epoch,
                guidance:
                  'Human takeover ended. The window state may have changed. You MUST call observe_window first to re-observe the current screen before any act_on_window or concluding.',
              });
        submittedInitial = true;
        childInputs.set(childRequestId, childInputContent);

        attemptAbortController = new AbortController();
        activeSession.abortController = attemptAbortController;

        try {
          assertExecution();
          const submitted = await adapter.submitInput(
            owned.childId,
            childRequestId,
            childInputContent,
          );
          const signal = attemptAbortController.signal;
          const result = await Promise.race([
            adapter.waitForInputResult(owned.childId, submitted.id),
            new Promise<never>((_resolve, reject) => {
              if (signal.aborted) {
                reject(signal.reason ?? new Error('ComputerTask fenced'));
                return;
              }
              signal.addEventListener(
                'abort',
                () => {
                  reject(signal.reason ?? new Error('ComputerTask fenced'));
                },
                { once: true },
              );
            }),
          ]);
          const afterTurn = readComputerTaskExecution(
            deps.ownerId,
            deps.sessionId,
            start.request_id,
          );
          if (afterTurn?.outcome === 'awaiting_human_takeover') {
            continue;
          }
          childCompleted = result.completed;
          childText = result.text;
          childReason = result.reason;
          break;
        } catch (error) {
          const currentOutcome = readComputerTaskExecution(
            deps.ownerId,
            deps.sessionId,
            start.request_id,
          )?.outcome;
          const isPause =
            error instanceof ComputerTaskTakeoverPausedError ||
            currentOutcome === 'awaiting_human_takeover';
          cancelPendingTaskApprovals(
            isPause ? 'computer-task-takeover' : 'computer-task-fenced',
          );
          await Promise.race([
            adapter.abortConversation(owned.childId).catch(() => {}),
            delay(2000),
          ]);
          if (isPause && !fenced && !parentAbortSignal.aborted) {
            deviceImages.clear();
            continue;
          }
          fenceWithError(error);
          break;
        }
      }
    } finally {
      clearTimeout(deadlineTimer);
      clearInterval(fenceTimer);
      unregisterWakeup();
      parentAbortSignal.removeEventListener('abort', onParentAbort);
      deviceImages.clear();
      activeByConversation.delete(Number(owned.childId));
    }

    const exec = readComputerTaskExecution(
      deps.ownerId,
      deps.sessionId,
      start.request_id,
    );
    let finalOutcome: Exclude<
      ComputerTaskExecutionOutcome,
      'running' | 'awaiting_human_takeover'
    > = 'failed';
    let finalErrorCode: string | null = null;
    let verified = false;

    if (exec && exec.outcome === 'awaiting_human_takeover') {
      finalOutcome = fenced?.outcome ?? 'stopped';
      finalErrorCode = fenced?.code ?? 'owner_stopped';
    } else if (
      exec &&
      exec.outcome !== 'running' &&
      exec.outcome !== 'awaiting_human_takeover'
    ) {
      finalOutcome = exec.outcome;
      finalErrorCode = exec.error_code;
    } else if (fenced) {
      finalOutcome = fenced.outcome;
      finalErrorCode = fenced.code;
    } else if (!exec) {
      finalOutcome = 'failed';
      finalErrorCode = 'execution_missing';
    } else if (exec.needs_reobservation === 1) {
      finalOutcome = 'failed';
      finalErrorCode = 'post_takeover_reobservation_missing';
    } else if (exec.action_dispatched > 0) {
      const actionApproval = exec.last_action_call_id
        ? getMcpApproval(exec.last_action_call_id, deps.ownerId)
        : undefined;
      const observeApproval = exec.last_observe_call_id
        ? getMcpApproval(exec.last_observe_call_id, deps.ownerId)
        : undefined;
      if (!actionApproval || actionApproval.state === 'uncertain') {
        finalOutcome = 'uncertain';
        finalErrorCode = 'action_uncertain';
      } else if (actionApproval.state !== 'completed') {
        finalOutcome = 'failed';
        finalErrorCode = 'action_not_completed';
      } else if (
        exec.verified_after_action !== 1 ||
        !observeApproval ||
        observeApproval.state !== 'completed' ||
        (observeApproval.settled_at ?? 0) < (actionApproval.dispatched_at ?? 0)
      ) {
        finalOutcome = 'failed';
        finalErrorCode = 'post_action_verification_missing';
      } else if (!childCompleted) {
        finalOutcome = 'failed';
        finalErrorCode = childReason ?? 'child_execution_failed';
      } else {
        finalOutcome = 'completed';
        verified = true;
      }
    } else if (exec.observe_count === 0) {
      finalOutcome = 'failed';
      finalErrorCode =
        exec.action_denied > 0 ? 'action_denied' : 'observation_required';
    } else if (exec.action_denied > 0) {
      finalOutcome = 'failed';
      finalErrorCode = 'action_denied';
    } else if (!childCompleted) {
      finalOutcome = 'failed';
      finalErrorCode = childReason ?? 'child_execution_failed';
    } else {
      const observeApproval = exec.last_observe_call_id
        ? getMcpApproval(exec.last_observe_call_id, deps.ownerId)
        : undefined;
      if (observeApproval?.state === 'completed') {
        finalOutcome = 'completed';
        verified = true;
      } else {
        finalOutcome = 'failed';
        finalErrorCode = 'observation_not_completed';
      }
    }

    const summary = {
      requestId: start.request_id,
      taskSessionId: task.session_id,
      state: finalOutcome,
      verified,
      errorCode: finalErrorCode,
      takeoverEpoch: exec?.takeover_epoch ?? 0,
      modelRequestsUsed: exec?.model_requests_used ?? 0,
      toolCallsUsed: exec?.tool_calls_used ?? 0,
      observeCount: exec?.observe_count ?? 0,
      actionsDispatched: exec?.action_dispatched ?? 0,
      actionsDenied: exec?.action_denied ?? 0,
      lastObserveCallId: exec?.last_observe_call_id ?? null,
      lastActionCallId: exec?.last_action_call_id ?? null,
      observationSummary: exec?.observation_summary ?? null,
      result: childText || null,
    };

    settleComputerTaskExecution({
      requestId: start.request_id,
      ownerId: deps.ownerId,
      outcome: finalOutcome,
      errorCode: finalErrorCode,
      summary,
    });
    settleComputerTaskNativeLease(
      deps.ownerId,
      deps.sessionId,
      start.request_id,
      finalOutcome === 'uncertain'
        ? 'uncertain'
        : finalOutcome === 'expired'
          ? 'expired'
          : 'stopped',
    );

    if (execution.abortSignal.aborted) {
      const reason = execution.abortSignal.reason;
      throw reason instanceof Error
        ? reason
        : new Error('ComputerTask aborted');
    }

    return {
      output: [{ type: 'text' as const, text: JSON.stringify(summary) }],
    };
  };

  return {
    extension,
    activeAuthorityForConversation,
    isAllowedChildMcpToolName,
    runComputerTaskStart,
  };
}
