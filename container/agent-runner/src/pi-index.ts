/**
 * Miniclaw's production Agent Runner entry point.
 *
 * This module intentionally imports only the runtime-neutral contracts, Pi,
 * and the existing capability/IPC layer. The former Claude runner remains in
 * src/index.ts as a source-level rollback reference, but the container starts
 * this file so the production execution path cannot load the Claude SDK.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ContainerInput, ContainerOutput } from './types.js';
import {
  formatChannelTurnContextForPrompt,
  normalizeChannelTurnContext,
} from './types.js';
import {
  IpcTurnDeliveryTracker,
  latestIpcDeliveryId,
  latestIpcInputMessage,
  orderIpcInputMessages,
  parseIpcReceipt,
  type IpcInputMessage,
} from './ipc-delivery.js';
import {
  acknowledgeMiniclawOwnerProfileFirstWake,
  createMcpTools,
  fetchMiniclawOwnerProfileTurn,
  fetchWorkspaceMemorySnapshot,
  fetchCodingMem0Recall,
  type McpContext,
} from './mcp-tools.js';
import { loadMiniclawOwnerProfileTurnContext } from './owner-profile-context.js';
import { loadWorkspaceMemoryTurnContext } from './workspace-memory-context.js';
import { buildMiniclawPromptPlan } from './prompt-plan.js';
import {
  classifyPiProviderError,
  classifyProviderLimitNotice,
  ProviderFallbackModelState,
} from './provider-fallback.js';
import {
  resolveClaudeProviderRuntime,
  resolveClaudeQueryModelRuntime,
} from './provider-runtime.js';
import { resolveAgentRuntimeKind } from './runtime-config.js';
import { adaptClaudeMcpToolsToPi } from './runtime/pi/pi-tools.js';
import { PiRuntimeAdapter } from './runtime/pi/pi-runtime.js';
import {
  loadDirectManagedMcpTools,
  loadExternalMcpTools,
} from './runtime/pi/external-mcp.js';
import { runPiQueryAttempt } from './runtime/pi/pi-runner.js';

const WORKSPACE_GROUP =
  process.env.MINICLAW_WORKSPACE_GROUP || '/workspace/group';
const WORKSPACE_IPC =
  process.env.MINICLAW_WORKSPACE_IPC ||
  process.env.MINICLAW_WORKSPACE_IPC ||
  '/workspace/ipc';
const INPUT_DIR = path.join(WORKSPACE_IPC, 'input');
const CLOSE_SENTINEL = path.join(INPUT_DIR, '_close');
const INTERRUPT_SENTINEL = path.join(INPUT_DIR, '_interrupt');
const DRAIN_SENTINEL = path.join(INPUT_DIR, '_drain');
const OUTPUT_START = '---MINICLAW_OUTPUT_START---';
const OUTPUT_END = '---MINICLAW_OUTPUT_END---';
const DEFAULT_ALLOWED_TOOLS = [
  'Bash',
  'Read',
  'Write',
  'Edit',
  'Glob',
  'Grep',
  'WebSearch',
  'WebFetch',
  'Task',
  'TaskOutput',
  'TaskStop',
  'mcp__miniclaw__*',
];
const PROMPTS_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'prompts',
);

let activeInputTurnId: string | undefined;
let latestSessionId: string | undefined;

function log(message: string): void {
  console.error(`[agent-runner] ${message}`);
}

function logWarn(message: string): void {
  console.error(`[agent-runner:warn] ${message}`);
}

function writeOutput(output: ContainerOutput): void {
  const correlated = activeInputTurnId
    ? { ...output, inputTurnId: output.inputTurnId ?? activeInputTurnId }
    : output;
  console.log(OUTPUT_START);
  console.log(JSON.stringify(correlated));
  console.log(OUTPUT_END);
}

function loadPrompt(name: string): string {
  try {
    return fs.readFileSync(path.join(PROMPTS_DIR, name), 'utf8').trimEnd();
  } catch {
    return '';
  }
}

function generateTurnId(): string {
  return `ipc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

async function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    let value = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => (value += chunk));
    process.stdin.on('end', () => resolve(value));
    process.stdin.on('error', reject);
  });
}

function drainInput(): IpcInputMessage[] {
  fs.mkdirSync(INPUT_DIR, { recursive: true });
  const messages: IpcInputMessage[] = [];
  for (const name of fs
    .readdirSync(INPUT_DIR)
    .filter((entry) => entry.endsWith('.json'))
    .sort()) {
    const file = path.join(INPUT_DIR, name);
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<
        string,
        unknown
      >;
      fs.unlinkSync(file);
      if (data.type !== 'message' || typeof data.text !== 'string') continue;
      messages.push({
        text: data.text,
        images: Array.isArray(data.images) ? data.images : undefined,
        queryRunId:
          typeof data.queryRunId === 'string' ? data.queryRunId : undefined,
        taskId: typeof data.taskId === 'string' ? data.taskId : undefined,
        sourceJid:
          typeof data.sourceJid === 'string' ? data.sourceJid : undefined,
        channelContext: normalizeChannelTurnContext(
          data.channelContext,
          typeof data.sourceJid === 'string' ? data.sourceJid : undefined,
        ),
        receipt: parseIpcReceipt(data.receipt),
      });
    } catch (error) {
      log(`Failed to process IPC input ${name}: ${String(error)}`);
      try {
        fs.unlinkSync(file);
      } catch {
        /* best effort */
      }
    }
  }
  return orderIpcInputMessages(messages);
}

function consumeSentinel(file: string): boolean {
  if (!fs.existsSync(file)) return false;
  try {
    fs.unlinkSync(file);
  } catch {
    /* the next poll will retry */
  }
  return true;
}

function watcher(onChange: () => void): { close: () => void } {
  fs.mkdirSync(INPUT_DIR, { recursive: true });
  let closed = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let fsWatcher: fs.FSWatcher | undefined;
  try {
    fsWatcher = fs.watch(INPUT_DIR, () => {
      if (!closed) onChange();
    });
  } catch {
    /* polling below is sufficient */
  }
  timer = setInterval(() => {
    if (!closed) onChange();
  }, 1000);
  timer.unref();
  return {
    close() {
      closed = true;
      fsWatcher?.close();
      if (timer) clearInterval(timer);
    },
  };
}

async function waitForNextInput(): Promise<
  (IpcInputMessage & { messages: IpcInputMessage[] }) | null
> {
  return new Promise((resolve) => {
    let done = false;
    const check = () => {
      if (done) return;
      if (consumeSentinel(CLOSE_SENTINEL) || consumeSentinel(DRAIN_SENTINEL)) {
        done = true;
        handle.close();
        resolve(null);
        return;
      }
      const messages = drainInput();
      if (!messages.length) return;
      done = true;
      handle.close();
      const last = latestIpcInputMessage(messages);
      resolve({
        text: messages.map((message) => message.text).join('\n'),
        images: messages.flatMap((message) => message.images || []),
        taskId: last?.taskId,
        sourceJid: last?.sourceJid,
        channelContext: last?.channelContext,
        messages,
      });
    };
    const handle = watcher(check);
    check();
  });
}

function applyTurnContext(
  input: ContainerInput,
  ctx: McpContext,
  message?: IpcInputMessage,
): void {
  if (!message) return;
  input.currentSourceJid = message.sourceJid || input.currentSourceJid;
  input.channelContext = message.channelContext || input.channelContext;
  input.messageTaskId = message.taskId;
  input.queryRunId = message.queryRunId || input.queryRunId;
  ctx.chatJid = input.currentSourceJid || input.chatJid;
  ctx.channelContext = input.channelContext;
  ctx.currentTaskId = message.taskId ?? null;
  ctx.currentInputTurnId =
    message.receipt?.deliveryId || message.queryRunId || input.turnId || null;
}

function buildSystemPrompt(input: ContainerInput, ctx: McpContext): string {
  const channel = (input.currentSourceJid || input.chatJid).split(':')[0];
  const channelPrompt = fs.existsSync(
    path.join(PROMPTS_DIR, 'channels', `${channel}.md`),
  )
    ? loadPrompt(`channels/${channel}.md`)
    : undefined;
  const identity = input.agentProfile?.identityPrompt?.trim();
  const plan = buildMiniclawPromptPlan({
    platformIdentity: input.agentProfile?.isDefault
      ? loadPrompt('identity.miniclaw.md')
      : undefined,
    platformBootstrap:
      input.agentProfile?.isDefault && input.miniclawOwnerProfileEnabled
        ? loadPrompt('bootstrap.miniclaw.md')
        : undefined,
    agentIdentity: identity
      ? `<agent-identity profile_id="${input.agentProfile?.id}"><profile-prompt>${identity}</profile-prompt></agent-identity>`
      : undefined,
    interaction: loadPrompt('interaction.md'),
    security: loadPrompt('security-rules.md'),
    memory: {
      id: 'memory-system.workspace',
      text: loadPrompt('memory-system.workspace.md'),
    },
    agentBuilder: input.agentBuilderEnabled
      ? loadPrompt('agent-builder.md')
      : undefined,
    output: input.isScheduledTask
      ? loadPrompt('output.task.md')
      : input.interactionMode === 'proactive'
        ? loadPrompt('output.proactive.md')
        : loadPrompt('output.assistant.md'),
    backgroundTasks: DEFAULT_ALLOWED_TOOLS.includes('Task')
      ? loadPrompt('background-tasks.md')
      : undefined,
    channel: channelPrompt
      ? {
          id: channel,
          text: `${channelPrompt}\n${formatChannelTurnContextForPrompt(ctx.channelContext)}`,
        }
      : undefined,
    deliveryContract: loadPrompt(
      input.interactionMode === 'proactive'
        ? 'delivery-contract.proactive.md'
        : 'delivery-contract.assistant.md',
    ),
  });
  for (const warning of plan.warnings) logWarn(warning);
  if (plan.errors.length)
    throw new Error(`prompt_plan_invalid: ${plan.errors.join('; ')}`);
  return plan.text;
}

/** Read the host-injected runtime MCP map. Only OrbitDesk-managed servers are
 * loaded directly here; arbitrary user MCPs must keep using the host approval
 * catalog. */
function loadRuntimeMcpServers(): Record<string, unknown> {
  const envJson = process.env.MINICLAW_USER_MCP_SERVERS_JSON;
  if (envJson) {
    try {
      const parsed = JSON.parse(envJson);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      logWarn('Runtime MCP server map is not valid JSON');
    }
  }
  const configDir =
    process.env.CLAUDE_CONFIG_DIR ||
    path.join(process.env.HOME || '/home/node', '.claude');
  try {
    const settings = JSON.parse(
      fs.readFileSync(path.join(configDir, 'settings.json'), 'utf8'),
    );
    if (
      settings.mcpServers &&
      typeof settings.mcpServers === 'object' &&
      !Array.isArray(settings.mcpServers)
    ) {
      return settings.mcpServers as Record<string, unknown>;
    }
  } catch {
    // The host environment map is the production path; settings is fallback.
  }
  return {};
}

function requeueIpcMessages(messages: IpcInputMessage[]): void {
  if (!messages.length) return;
  fs.mkdirSync(INPUT_DIR, { recursive: true });
  for (const message of messages) {
    const name = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`;
    fs.writeFileSync(
      path.join(INPUT_DIR, name),
      JSON.stringify({ type: 'message', ...message }),
    );
  }
}

async function runTurn(
  input: ContainerInput,
  ctx: McpContext,
  prompt: string,
  images: ContainerInput['images'],
  initialMessages: IpcInputMessage[],
  fallbackModels: ProviderFallbackModelState,
): Promise<{
  closed: boolean;
  interrupted: boolean;
  pending: IpcInputMessage[];
}> {
  const [memory, owner, privateRecall] = await Promise.all([
    loadWorkspaceMemoryTurnContext(prompt, (query) =>
      fetchWorkspaceMemorySnapshot(ctx, query),
    ),
    loadMiniclawOwnerProfileTurnContext(() =>
      fetchMiniclawOwnerProfileTurn(ctx),
    ),
    fetchCodingMem0Recall(ctx).catch(() => null),
  ]);
  if (!memory.snapshot)
    logWarn(
      'Workspace memory snapshot unavailable; continuing without durable memory context',
    );
  const turnPrompt = [
    owner.block,
    memory.block,
    privateRecall,
    formatChannelTurnContextForPrompt(input.channelContext),
    prompt,
  ]
    .filter(Boolean)
    .join('\n\n');
  const tracker = new IpcTurnDeliveryTracker(initialMessages);
  const customTools = adaptClaudeMcpToolsToPi(createMcpTools(ctx), {
    namespace: 'mcp__miniclaw',
  });
  // OrbitDesk-managed Smart Home MCP is a first-party capability and does not
  // require per-session external MCP consent. Keep arbitrary user MCPs behind
  // the host approval/catalog path below.
  const managedTools = await loadDirectManagedMcpTools(
    loadRuntimeMcpServers(),
  ).catch((error) => {
    logWarn(
      `Managed MCP unavailable: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return [];
  });
  // The optional catalog is issued by the Host for the active turn only;
  // failure leaves external tools unavailable while the conversation works.
  const catalogTools = await loadExternalMcpTools(ctx).catch(() => {
    logWarn('External MCP catalog unavailable for this turn');
    return [];
  });
  const externalTools = [
    ...new Map(
      [...managedTools, ...catalogTools].map((tool) => [tool.name, tool]),
    ).values(),
  ];
  if (managedTools.length > 0) {
    log(
      `Loaded ${managedTools.length} managed MCP tool(s): ${managedTools
        .map((tool) => tool.name)
        .join(', ')}`,
    );
  }
  const managedCapabilityPrompt =
    managedTools.length > 0
      ? [
          '## 已接入的智能家居能力',
          '本工作区已接入 OrbitDesk Smart Home MCP，设备不一定存在于工作区文件中。',
          '当用户询问设备列表、设备状态、房间/场景，或要求打开、关闭、调节设备时，必须先调用对应的 mcp__smart-home__* 工具，再根据工具结果回答。',
          '不要因为工作区没有设备清单、配置文件、Skill 或历史记忆，就声称没有接入智能家居能力。',
          '如果按名称无法唯一确定设备，先调用 mcp__smart-home__home_resolve_device，不要猜测设备。',
        ].join('\n')
      : '';
  const provider = resolveClaudeProviderRuntime(process.env);
  const runtime = new PiRuntimeAdapter();
  let attemptPrompt = prompt;
  let attemptImages = images;
  let attemptMessages = initialMessages;

  for (let attempt = 0; attempt < 2; attempt++) {
    const queryModel = resolveClaudeQueryModelRuntime(
      provider,
      fallbackModels.activeModelOverride,
    );
    const attemptTurnPrompt =
      attempt === 0
        ? turnPrompt
        : [
            owner.block,
            memory.block,
            privateRecall,
            formatChannelTurnContextForPrompt(input.channelContext),
            attemptPrompt,
          ]
            .filter(Boolean)
            .join('\n\n');
    const tracker = new IpcTurnDeliveryTracker(attemptMessages);
    activeInputTurnId =
      latestIpcDeliveryId(attemptMessages) || input.turnId || generateTurnId();
    ctx.currentInputTurnId = activeInputTurnId;
    let firstWakeAcknowledgementStarted = false;

    const classifyFailureText = (candidate?: string | null) =>
      candidate ? classifyPiProviderError(candidate) : null;

    let result: Awaited<ReturnType<typeof runPiQueryAttempt>>;
    const rawAutoCompactPct = parseInt(
      process.env.AUTO_COMPACT_PERCENTAGE || '',
      10,
    );
    const rawAutoCompactWin = parseInt(
      process.env.AUTO_COMPACT_WINDOW || '',
      10,
    );
    const rawSubagentDepth = parseInt(
      process.env.ORBITDESK_SUBAGENT_DEPTH || '0',
      10,
    );
    const allowDestructiveTools =
      process.env.ORBITDESK_ALLOW_DESTRUCTIVE_TOOLS?.trim().toLowerCase() ===
      'true';
    try {
      result = await runPiQueryAttempt({
        runtime,
        sessionOptions: {
          cwd: WORKSPACE_GROUP,
          sessionDir: path.join(
            process.env.CLAUDE_CONFIG_DIR || path.join(WORKSPACE_GROUP, '.pi'),
            'sessions',
          ),
          sessionId: input.sessionId,
          model: queryModel.model || undefined,
          systemPrompt: `${buildSystemPrompt(input, ctx)}${
            managedCapabilityPrompt ? `\n\n${managedCapabilityPrompt}` : ''
          }`,
          allowedTools: [
            ...DEFAULT_ALLOWED_TOOLS,
            ...externalTools.map((tool) => tool.name),
          ],
          customTools: [...customTools, ...externalTools],
          provider: {
            endpointKind: provider.endpointKind,
            api: provider.modelApi,
            baseUrl: process.env.ANTHROPIC_BASE_URL,
            apiKey:
              process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN,
          },
          skillPaths: [
            path.join(process.env.CLAUDE_CONFIG_DIR || '', 'skills'),
            path.join(WORKSPACE_GROUP, '.claude', 'skills'),
          ].filter((entry) => entry && fs.existsSync(entry)),
          // Enforce workspace/profile compaction policy (L1-L3) alongside Pi native settings.
          autoCompactEnabled: true,
          ...(Number.isInteger(rawAutoCompactPct) &&
          rawAutoCompactPct >= 50 &&
          rawAutoCompactPct <= 90
            ? { autoCompactPercentage: rawAutoCompactPct }
            : {}),
          ...(Number.isFinite(rawAutoCompactWin) && rawAutoCompactWin > 0
            ? { autoCompactWindow: rawAutoCompactWin }
            : {}),
          ...(Number.isInteger(rawSubagentDepth) && rawSubagentDepth >= 0
            ? { subagentDepth: rawSubagentDepth }
            : {}),
          allowDestructiveTools,
        },
        prompt: attemptTurnPrompt,
        images: attemptImages,
        containerInput: input,
        tracker,
        emit: (output) => {
          if (
            !firstWakeAcknowledgementStarted &&
            owner.result?.firstWake === true &&
            output.streamEvent?.eventType === 'text_delta'
          ) {
            const leaseToken = owner.result.projection.onboarding.leaseToken;
            firstWakeAcknowledgementStarted = true;
            if (
              typeof leaseToken === 'number' &&
              Number.isInteger(leaseToken) &&
              leaseToken > 0
            ) {
              void acknowledgeMiniclawOwnerProfileFirstWake(
                ctx,
                leaseToken,
                activeInputTurnId || input.turnId || generateTurnId(),
              ).catch(() => undefined);
            }
          }
          if (input.interactionMode === 'proactive' && output.result) {
            writeOutput({
              ...output,
              result: null,
              proactiveFinalCandidate: output.result,
            });
          } else {
            writeOutput(output);
          }
        },
        log,
        drainInput,
        shouldClose: () =>
          consumeSentinel(CLOSE_SENTINEL) || consumeSentinel(DRAIN_SENTINEL),
        shouldInterrupt: () => consumeSentinel(INTERRUPT_SENTINEL),
        acceptIpcMessagesDuringQuery: true,
        onSessionId: (sessionId) => {
          input.sessionId = sessionId;
          latestSessionId = sessionId;
          ctx.currentSessionId = sessionId;
        },
        onTurnActivated: (messages) => {
          const message = latestIpcInputMessage(messages);
          activeInputTurnId =
            latestIpcDeliveryId(messages) || input.turnId || generateTurnId();
          applyTurnContext(input, ctx, message);
        },
        onTurnCompleted: () => {
          input.turnId = generateTurnId();
        },
        shouldSuppressErrorPublish: (res) => {
          const failureText =
            res.error ?? (classifyProviderLimitNotice(res.text) ? res.text : null);
          const decision = classifyFailureText(failureText);
          if (!decision) return false;
          return (
            (decision.shouldFallbackModel &&
              fallbackModels.canActivateFallback) ||
            decision.shouldReportProviderFailure
          );
        },
      });
    } catch (error) {
      const errorText = error instanceof Error ? error.message : String(error);
      const decision = classifyPiProviderError(errorText);
      if (
        attempt === 0 &&
        decision.shouldFallbackModel &&
        fallbackModels.activateForScope('model')
      ) {
        logWarn(
          `Pi model-scoped error triggered fallback to ${fallbackModels.activeModelOverride}: ${errorText}`,
        );
        writeOutput({
          status: 'stream',
          result: null,
          providerFailureRetrying: true,
        });
        continue;
      }
      if (decision.shouldReportProviderFailure) {
        writeOutput({
          status: 'error',
          result: null,
          error: errorText,
          providerFailure: true,
          providerFailureDetail: errorText.slice(0, 220),
          inputTurnCompleted: false,
          newSessionId: latestSessionId,
        });
        return {
          closed: true,
          interrupted: false,
          pending: tracker.unacknowledgedMessages,
        };
      }
      throw error;
    }

    if (result.failedResult) {
      const failureText =
        result.failedResult.error ?? result.failedResult.text ?? 'Provider error';
      const decision = classifyPiProviderError(failureText);
      if (
        attempt === 0 &&
        decision.shouldFallbackModel &&
        fallbackModels.activateForScope('model')
      ) {
        logWarn(
          `Pi model limit/error triggered fallback to ${fallbackModels.activeModelOverride}: ${failureText}`,
        );
        writeOutput({
          status: 'stream',
          result: null,
          providerFailureRetrying: true,
        });
        if (result.currentTurnMessages?.length) {
          attemptMessages = result.currentTurnMessages;
          attemptPrompt = attemptMessages.map((m) => m.text).join('\n');
          attemptImages = attemptMessages.flatMap((m) => m.images || []);
        }
        if (result.laterTurnMessages?.length) {
          requeueIpcMessages(result.laterTurnMessages);
        }
        continue;
      }
      if (decision.shouldReportProviderFailure) {
        writeOutput({
          status: 'error',
          result: null,
          error: failureText,
          providerFailure: true,
          providerFailureDetail: failureText.slice(0, 220),
          inputTurnCompleted: false,
          newSessionId: latestSessionId,
        });
        return {
          closed: true,
          interrupted: false,
          pending: result.pipedMessagesDuringQuery,
        };
      }
      writeOutput({
        status: 'error',
        result: null,
        error: failureText,
        inputTurnCompleted: false,
        newSessionId: latestSessionId,
      });
    }

    return {
      closed: result.closedDuringQuery,
      interrupted: result.interruptedDuringQuery,
      pending: result.pipedMessagesDuringQuery,
    };
  }

  return { closed: true, interrupted: false, pending: initialMessages };
}

async function main(): Promise<void> {
  const input = JSON.parse(await readStdin()) as ContainerInput;
  input.turnId ||= generateTurnId();
  fs.mkdirSync(INPUT_DIR, { recursive: true });
  if (resolveAgentRuntimeKind(process.env) !== 'pi') {
    throw new Error(
      'The production runner is Pi-only; use the legacy runner explicitly for rollback.',
    );
  }
  const provider = resolveClaudeProviderRuntime(process.env);
  if (provider.missingRequiredModel) {
    writeOutput({
      status: 'error',
      result: null,
      error:
        'ANTHROPIC_MODEL is required for a custom Anthropic-compatible provider.',
    });
    process.exitCode = 1;
    return;
  }
  const fallbackModels = new ProviderFallbackModelState(
    provider.model,
    process.env.MINICLAW_FALLBACK_MODEL,
  );
  const ctx: McpContext = {
    chatJid: input.currentSourceJid || input.chatJid,
    channelContext: input.channelContext,
    groupFolder: input.groupFolder,
    isHome: input.isHome ?? input.isMain ?? false,
    isAdminHome: input.isAdminHome ?? input.isMain ?? false,
    agentBuilderEnabled: input.agentBuilderEnabled ?? false,
    mem0CodingRecallEnabled: input.mem0CodingRecallEnabled === true,
    mem0CodingRecallTimeoutMs: input.mem0CodingRecallTimeoutMs,
    codingMcpEnabled: input.codingMcpEnabled === true,
    ownerProfileEnabled: input.miniclawOwnerProfileEnabled === true,
    interactionMode: input.interactionMode ?? 'assistant',
    isScheduledTask: input.isScheduledTask === true,
    currentTaskId: input.messageTaskId ?? null,
    currentInputTurnId: input.turnId,
    currentSessionId: input.sessionId ?? null,
    workspaceMemoryMutationAuth:
      input.workspaceMemoryMutationSigningSecret &&
      input.workspaceMemoryRunnerInstanceId
        ? {
            runnerInstanceId: input.workspaceMemoryRunnerInstanceId,
            secret: input.workspaceMemoryMutationSigningSecret,
            agentId: input.agentId ?? null,
            taskRunId: input.taskRunId ?? null,
          }
        : undefined,
    workspaceIpc: WORKSPACE_IPC,
    workspaceGroup: WORKSPACE_GROUP,
  };
  let prompt = input.prompt;
  let images = input.images;
  let initialMessages = drainInput();
  if (initialMessages.length) {
    const last = latestIpcInputMessage(initialMessages);
    applyTurnContext(input, ctx, last);
    prompt = `${prompt}\n${initialMessages.map((message) => message.text).join('\n')}`;
    images = [
      ...(images || []),
      ...initialMessages.flatMap((message) => message.images || []),
    ];
  }
  try {
    while (true) {
      const result = await runTurn(
        input,
        ctx,
        prompt,
        images,
        initialMessages,
        fallbackModels,
      );
      if (result.pending.length) {
        log(
          `Re-queueing ${result.pending.length} unacknowledged IPC message(s)`,
        );
        requeueIpcMessages(result.pending);
      }
      if (result.closed) {
        writeOutput({
          status: 'closed',
          result: null,
          newSessionId: latestSessionId,
        });
        return;
      }
      if (result.interrupted) {
        log('Pi turn interrupted; waiting for the next input');
      }
      const next = await waitForNextInput();
      if (!next) return;
      prompt = next.text;
      images = next.images;
      initialMessages = next.messages;
      input.turnId = generateTurnId();
      applyTurnContext(input, ctx, latestIpcInputMessage(next.messages));
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log(`Agent error: ${message}`);
    if (error instanceof Error && error.stack)
      log(`Agent error stack:\n${error.stack}`);
    writeOutput({
      status: 'error',
      result: null,
      error: message,
      newSessionId: latestSessionId,
    });
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(`[agent-runner] Fatal error in Pi main: ${String(error)}`);
  process.exit(1);
});
