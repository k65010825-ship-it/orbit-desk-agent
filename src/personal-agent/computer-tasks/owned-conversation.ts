import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  AgentDoc,
  configure,
  defineDoc,
  type ConversationId,
  type Extension,
  type RegistryReader,
  type RegistrySnapshot,
  type ToolExecutionApi,
  type ToolRegistration,
} from '@earendil-works/pi-durable';

const ComputerOwnedConversation = defineDoc<{
  childId?: number;
  scopeDigest?: string;
}>({
  kind: 'miniclaw.computer.owned-conversation',
  version: 1,
  scope: 'task',
  initial: () => ({}),
});

// Registry identity is deliberately process-scoped. After a real process
// restart no function identity is trusted; old owned work fails closed until a
// future version supplies a verified immutable deployment/registry identity.
const registryEpoch = randomUUID();
const runtimeIdentities = new WeakMap<object, string>();
const runtimeSymbols = new Map<symbol, string>();
function symbolIdentity(value: symbol): string {
  let id = runtimeSymbols.get(value);
  if (!id) {
    id = randomUUID();
    runtimeSymbols.set(value, id);
  }
  return id;
}
function runtimeIdentity(value: object): string {
  let id = runtimeIdentities.get(value);
  if (!id) {
    id = randomUUID();
    runtimeIdentities.set(value, id);
  }
  return id;
}
function registryValue(value: unknown, stack = new Set<object>()): unknown {
  if (value === null) return ['null'];
  if (typeof value === 'string' || typeof value === 'boolean')
    return [typeof value, value];
  if (typeof value === 'number' && Number.isFinite(value))
    return ['number', value];
  if (typeof value === 'undefined') return ['undefined'];
  if (typeof value === 'symbol') return ['symbol', symbolIdentity(value)];
  if (typeof value === 'function') {
    if (stack.has(value))
      throw new Error('ComputerTask registry definition unavailable');
    stack.add(value);
    try {
      const keys = Reflect.ownKeys(value).filter(
        (key) =>
          typeof key === 'symbol' ||
          !['length', 'name', 'arguments', 'caller', 'prototype'].includes(key),
      );
      return [
        'function',
        runtimeIdentity(value),
        keys.map((key) => {
          const descriptor = Object.getOwnPropertyDescriptor(value, key);
          if (!descriptor || !('value' in descriptor))
            throw new Error('ComputerTask registry accessor unavailable');
          return [
            typeof key === 'symbol'
              ? ['symbol', symbolIdentity(key)]
              : ['string', key],
            registryValue(descriptor.value, stack),
          ];
        }),
      ];
    } finally {
      stack.delete(value);
    }
  }
  if (typeof value !== 'object')
    throw new Error('ComputerTask registry definition unavailable');
  const prototype = Object.getPrototypeOf(value);
  if (
    !Array.isArray(value) &&
    prototype !== Object.prototype &&
    prototype !== null
  )
    throw new Error('ComputerTask registry definition unavailable');
  if (stack.has(value))
    throw new Error('ComputerTask registry definition unavailable');
  stack.add(value);
  try {
    const keys = Reflect.ownKeys(value).sort((a, b) =>
      String(a).localeCompare(String(b)),
    );
    return [
      Array.isArray(value) ? 'array' : 'object',
      keys.map((key) => {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor || !('value' in descriptor))
          throw new Error('ComputerTask registry accessor unavailable');
        return [
          typeof key === 'symbol'
            ? ['symbol', symbolIdentity(key)]
            : ['string', key],
          registryValue(descriptor.value, stack),
        ];
      }),
    ];
  } finally {
    stack.delete(value);
  }
}
function registryVersion(
  registry: RegistryReader,
  nativeSnapshot: RegistrySnapshot,
): string {
  const current = registry.snapshot();
  if (current !== nativeSnapshot)
    throw new Error('ComputerTask registry changed');
  const version = createHash('sha256')
    .update(
      JSON.stringify([
        registryEpoch,
        runtimeIdentity(current),
        registryValue(current.installed()),
      ]),
    )
    .digest('hex');
  if (registry.snapshot() !== current)
    throw new Error('ComputerTask registry changed');
  return version;
}

/** The caller must invoke this at every future model/device boundary using the
 * live host-owned registry; it is not authorization for any effect. */
export function assertOwnedComputerRegistryVersion(
  registry: RegistryReader,
  expected: string,
) {
  if (registryVersion(registry, registry.snapshot()) !== expected)
    throw new Error('ComputerTask registry changed');
}

type ExecutionContext = Parameters<ToolExecutionApi['commit']>[1];
type OwnedComputerScope = {
  requestId: string;
  productSessionId: string;
  consentScopeDigest: string;
  connectionRevision: string;
  model: { provider: string; modelId: string };
  cwd: string;
  instructions: string;
  extensions: readonly Extension[];
  tools: readonly ToolRegistration[];
};

/** Host-only primitive for a verified, still-running native Pi ToolTask. The
 * caller supplies only server-frozen identities and a live authorization check.
 * This creates no Product binding, model request, image or device command. The
 * caller must propagate a failed recheck and must reauthorize every later model
 * or device effect; this function does not itself create a durable lease. */
export async function prepareOwnedComputerConversation(
  api: ToolExecutionApi,
  context: ExecutionContext,
  scope: OwnedComputerScope,
  registry: RegistryReader,
  authorize: () => void | Promise<void>,
) {
  const signal = context.abortSignal;
  const validIds = [
    scope.requestId,
    scope.productSessionId,
    scope.connectionRevision,
    scope.model.provider,
    scope.model.modelId,
    scope.cwd,
  ];
  if (
    !signal ||
    signal.aborted ||
    validIds.some((value) => !value || value.length > 4096) ||
    !/^[a-f0-9]{64}$/.test(scope.consentScopeDigest) ||
    !path.isAbsolute(scope.cwd) ||
    scope.instructions.length > 32768
  )
    throw new Error('ComputerTask native authority unavailable');
  const currentRegistryVersion = registryVersion(registry, api.registry);
  const installed = api.registry.tools();
  for (const extension of scope.extensions)
    if (api.registry.extension(extension.name) !== extension)
      throw new Error('ComputerTask extension unavailable');
  for (const tool of scope.tools) {
    const matches = installed.filter(
      (item) =>
        item.tool.name === tool.name &&
        scope.extensions.includes(item.extension),
    );
    if (matches.length !== 1 || matches[0].tool !== tool)
      throw new Error('ComputerTask tool unavailable');
  }
  const extensionNames = scope.extensions.map((entry) => entry.name);
  const toolNames = scope.tools.map((entry) => entry.name);
  if (
    new Set(extensionNames).size !== extensionNames.length ||
    new Set(toolNames).size !== toolNames.length
  )
    throw new Error('ComputerTask tool identity invalid');
  const frozen = {
    requestId: scope.requestId,
    productSessionId: scope.productSessionId,
    consentScopeDigest: scope.consentScopeDigest,
    connectionRevision: scope.connectionRevision,
    model: scope.model,
    cwd: scope.cwd,
    instructions: scope.instructions,
    extensions: extensionNames,
    tools: toolNames,
    registryVersion: currentRegistryVersion,
  };
  const scopeDigest = createHash('sha256')
    .update(JSON.stringify(frozen))
    .digest('hex');
  await authorize();
  signal.throwIfAborted();
  const childId = await api.commit(async (tx) => {
    const binding = await tx.doc(ComputerOwnedConversation, api.taskId);
    if (
      (binding.childId === undefined) !== (binding.scopeDigest === undefined) ||
      (binding.childId !== undefined &&
        (!Number.isSafeInteger(binding.childId) || binding.childId <= 0))
    )
      throw new Error('ComputerTask native binding unavailable');
    if (
      binding.scopeDigest !== undefined &&
      binding.scopeDigest !== scopeDigest
    )
      throw new Error('ComputerTask native scope changed');
    let child =
      binding.childId === undefined
        ? undefined
        : await tx.conversation(binding.childId as ConversationId);
    if (binding.childId !== undefined && !child)
      throw new Error('ComputerTask native conversation unavailable');
    if (!child) {
      child = await tx.createConversation({
        ownership: { kind: 'task', taskId: api.taskId },
      });
      await configure(tx, child.id, {
        model: scope.model,
        thinkingLevel: null,
        extensions: scope.extensions,
        tools: scope.tools,
        modelTools: scope.tools,
        instructions: scope.instructions,
        cwd: scope.cwd,
      });
      binding.childId = Number(child.id);
      binding.scopeDigest = scopeDigest;
    }
    if (
      Number(child.owner?.taskId) !== Number(api.taskId) ||
      Number(child.owner?.conversationId) !== Number(api.conversationId)
    )
      throw new Error('ComputerTask native owner changed');
    const agent = await tx.doc(AgentDoc, child.id);
    if (
      JSON.stringify(agent.model) !== JSON.stringify(scope.model) ||
      JSON.stringify(agent.extensions) !== JSON.stringify(extensionNames) ||
      JSON.stringify(agent.tools) !== JSON.stringify(toolNames) ||
      JSON.stringify(agent.modelTools) !== JSON.stringify(toolNames) ||
      agent.instructions !== scope.instructions ||
      agent.cwd !== scope.cwd ||
      agent.thinkingLevel !== undefined
    )
      throw new Error('ComputerTask native configuration changed');
    return child.id;
  }, context);
  await authorize();
  signal.throwIfAborted();
  if (registryVersion(registry, api.registry) !== currentRegistryVersion)
    throw new Error('ComputerTask registry changed');
  return { childId, scopeDigest, registryVersion: currentRegistryVersion };
}
