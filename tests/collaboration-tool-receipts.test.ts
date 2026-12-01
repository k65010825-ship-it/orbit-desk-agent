import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from '@earendil-works/pi-ai/providers/faux';
import {
  createRegistry,
  defineExtension,
  defineTool,
} from '@earendil-works/pi-durable';
import { Type } from 'typebox';
import { expect, test, vi } from 'vitest';
import { PiDurableRuntimeAdapter } from '../src/personal-agent/durable-runtime.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'safe-tool-receipts-'));
const child = randomUUID(),
  parent = randomUUID();
const stub = vi.hoisted(() => ({
  authorize: vi.fn(),
  tree: vi.fn(),
  context: vi.fn(),
  bindings: vi.fn(),
}));
vi.mock('../src/config.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  STORE_DIR: root,
}));
vi.mock('../src/personal-agent/collaboration/bridge-authority.js', () => ({
  assertPrivateCollaborationAuthority: stub.authorize,
}));
vi.mock('../src/personal-agent/collaboration/mailbox-store.js', () => ({
  mailboxThreadContext: stub.context,
}));
vi.mock('../src/personal-agent/collaboration/store.js', () => ({
  readCollaborationTree: stub.tree,
}));
vi.mock('../src/personal-agent/product-runtime-store.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  listProductInputReceiptIdentities: stub.bindings,
}));
const { readSafeChildToolReceipts } =
  await import('../src/personal-agent/collaboration/tool-receipts.js');

test('projects actual durable tool states without raw inputs or outputs, while owner is active and after close', async () => {
  fs.mkdirSync(path.join(root, 'durable-sessions'), { recursive: true });
  const filename = path.join(root, 'durable-sessions', `${child}.sqlite`);
  const faux = fauxProvider(),
    models = createModels(),
    registry = createRegistry();
  models.setProvider(faux.provider);
  let release!: () => void, entered!: () => void;
  let failNext = false;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tool = defineTool({
    name: 'send_message',
    description: 'fixture',
    parameters: Type.Object({ message: Type.String() }),
    replay: 'safe',
    async execute() {
      entered();
      await hold;
      if (failNext)
        return {
          isError: true,
          output: [{ type: 'text' as const, text: 'PRIVATE_ERROR_SECRET' }],
        };
      return {
        output: [{ type: 'text' as const, text: 'PRIVATE_RESULT_SECRET' }],
      };
    },
  });
  const privateTool = defineTool({
    name: 'private_tool_name',
    description: 'private fixture',
    parameters: Type.Object({ value: Type.String() }),
    replay: 'safe',
    async execute() {
      return {
        output: [{ type: 'text' as const, text: 'PRIVATE_UNKNOWN_RESULT' }],
      };
    },
  });
  const extension = defineExtension({
    name: 'safe-receipt-fixture',
    tools: [tool, privateTool],
  });
  registry.install(extension);
  const model = faux.getModel();
  faux.setResponses([
    fauxAssistantMessage(
      fauxToolCall('send_message', { message: 'PRIVATE_ARGUMENT_SECRET' }),
      { stopReason: 'toolUse' },
    ),
    fauxAssistantMessage('done'),
  ]);
  const adapter = await PiDurableRuntimeAdapter.open({
    databasePath: filename,
    models,
    registry,
    authorizeConversationCreation: () => undefined,
    authorizeConversation: () => undefined,
    recordInputRequest: () => undefined,
  });
  stub.context.mockReturnValue({
    root_session_id: parent,
    epoch: 0,
    state: 'active',
  });
  stub.tree.mockReturnValue({
    threads: [
      {
        thread_id: child,
        parent_session_id: parent,
        depth: 1,
        workspace_jid: 'child-workspace',
      },
    ],
  });
  stub.authorize.mockImplementation(
    ({ sessionId, ownerId }: { sessionId: string; ownerId: string }) => {
      if (ownerId !== 'owner') throw new Error('denied');
      return {
        runtime: {
          conversation_id: 1,
          workspace_jid:
            sessionId === parent ? 'root-workspace' : 'child-workspace',
          config_fingerprint: 'stable',
        },
      };
    },
  );
  try {
    const conversation = await adapter.initializeProductRoot({
      model: { provider: model.provider, modelId: model.id },
      extensions: [extension],
      tools: [tool, privateTool],
    });
    await adapter.activate(() => undefined);
    const input = await adapter.submitInput(
      conversation,
      'request',
      'private user input',
      'followUp',
    );
    stub.bindings.mockReturnValue([
      { request_id: 'request', submission_id: Number(input.id) },
    ]);
    await started;
    const request = {
      ownerId: 'owner',
      parentSessionId: parent,
      childSessionId: child,
    };
    const running = readSafeChildToolReceipts(request);
    expect(running).toMatchObject({
      availability: 'available',
      partial: false,
      receipts: [
        { name: 'send_message', source: 'native', state: 'uncertain' },
      ],
    });
    expect(stub.authorize).toHaveBeenNthCalledWith(1, {
      ownerId: 'owner',
      rootSessionId: parent,
      epoch: 0,
      readOnly: true,
      sessionId: parent,
    });
    expect(stub.authorize).toHaveBeenNthCalledWith(2, {
      ownerId: 'owner',
      rootSessionId: parent,
      epoch: 0,
      readOnly: true,
      sessionId: child,
    });
    expect(stub.authorize).toHaveBeenCalledTimes(4);
    expect(JSON.stringify(running)).not.toMatch(
      /PRIVATE_ARGUMENT_SECRET|PRIVATE_RESULT_SECRET|private user input/,
    );
    release();
    expect((await input.submission.wait(BACKGROUND_CONTEXT)).status).toBe(
      'done',
    );
    const complete = readSafeChildToolReceipts(request);
    expect(complete).toMatchObject({
      availability: 'available',
      receipts: [{ name: 'send_message', state: 'completed' }],
    });
    expect(complete.receipts[0].id).toBe(running.receipts[0].id);
    expect(complete.receipts[0].entryId).toBe(running.receipts[0].entryId);
    expect(JSON.stringify(complete)).not.toMatch(
      /PRIVATE_ARGUMENT_SECRET|PRIVATE_RESULT_SECRET|private user input/,
    );
    failNext = true;
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall('send_message', { message: 'SECOND_PRIVATE_ARGUMENT' }),
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage('done'),
    ]);
    const second = await adapter.submitInput(
      conversation,
      'request-2',
      'another input',
      'followUp',
    );
    stub.bindings.mockReturnValue([
      { request_id: 'request', submission_id: Number(input.id) },
      { request_id: 'request-2', submission_id: Number(second.id) },
    ]);
    expect((await second.submission.wait(BACKGROUND_CONTEXT)).status).toBe(
      'done',
    );
    const withFailure = readSafeChildToolReceipts(request);
    expect(withFailure.receipts.map((item) => item.state)).toEqual([
      'completed',
      'failed',
    ]);
    expect(JSON.stringify(withFailure)).not.toMatch(
      /PRIVATE_ERROR_SECRET|SECOND_PRIVATE_ARGUMENT/,
    );
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall('private_tool_name', {
          value: 'PRIVATE_UNKNOWN_ARGUMENT',
        }),
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage('done'),
    ]);
    const third = await adapter.submitInput(
      conversation,
      'request-3',
      'third input',
      'followUp',
    );
    stub.bindings.mockReturnValue([
      { request_id: 'request', submission_id: Number(input.id) },
      { request_id: 'request-2', submission_id: Number(second.id) },
      { request_id: 'request-3', submission_id: Number(third.id) },
    ]);
    expect((await third.submission.wait(BACKGROUND_CONTEXT)).status).toBe(
      'done',
    );
    const partial = readSafeChildToolReceipts(request);
    expect(partial).toMatchObject({
      availability: 'available',
      partial: false,
    });
    expect(partial.receipts).toHaveLength(3);
    const page1 = readSafeChildToolReceipts({ ...request, limit: 2 });
    expect(page1).toMatchObject({
      availability: 'available',
      total: 3,
      partial: true,
      nextOffset: 2,
    });
    expect(page1.receipts).toHaveLength(2);
    const page2 = readSafeChildToolReceipts({
      ...request,
      limit: 2,
      offset: 2,
    });
    expect(page2).toMatchObject({
      availability: 'available',
      total: 3,
      partial: true,
      receipts: [{ name: 'other_tool' }],
    });
    expect(readSafeChildToolReceipts({ ...request, offset: -1 })).toEqual({
      availability: 'unavailable',
      receipts: [],
    });

    expect(partial.receipts[2]).toMatchObject({
      name: 'other_tool',
      state: 'completed',
    });
    expect(JSON.stringify(partial)).not.toMatch(
      /private_tool_name|PRIVATE_UNKNOWN_ARGUMENT|PRIVATE_UNKNOWN_RESULT/,
    );
    expect(readSafeChildToolReceipts({ ...request, ownerId: 'other' })).toEqual(
      { availability: 'unavailable', receipts: [] },
    );
    stub.tree.mockReturnValueOnce({ threads: [] });
    expect(readSafeChildToolReceipts(request)).toEqual({
      availability: 'unavailable',
      receipts: [],
    });
    stub.tree
      .mockReturnValueOnce({
        threads: [
          {
            thread_id: child,
            parent_session_id: parent,
            depth: 1,
            workspace_jid: 'child-workspace',
          },
        ],
      })
      .mockReturnValueOnce({ threads: [] });
    expect(readSafeChildToolReceipts(request)).toEqual({
      availability: 'unavailable',
      receipts: [],
    });
    await adapter.close();
    const before = fs.statSync(filename).mtimeMs;
    const filesBefore = fs.readdirSync(path.dirname(filename)).sort();
    expect(readSafeChildToolReceipts(request)).toMatchObject({
      availability: 'available',
      receipts: [
        { state: 'completed' },
        { state: 'failed' },
        { name: 'other_tool', state: 'completed' },
      ],
    });
    expect(fs.statSync(filename).mtimeMs).toBe(before);
    expect(fs.readdirSync(path.dirname(filename)).sort()).toEqual(filesBefore);
    const hardlink = `${filename}.link`;
    fs.linkSync(filename, hardlink);
    expect(readSafeChildToolReceipts(request)).toEqual({
      availability: 'unavailable',
      receipts: [],
    });
    fs.unlinkSync(hardlink);
    // A verified Pi input binding is mandatory; an empty source is unavailable.
    stub.bindings.mockReturnValueOnce([]);
    expect(readSafeChildToolReceipts(request)).toEqual({
      availability: 'unavailable',
      receipts: [],
    });
    // Revocation during the read must discard an otherwise valid projection.
    let checks = 0;
    stub.authorize.mockImplementation(
      ({ sessionId }: { sessionId: string }) => {
        if (++checks === 4) throw new Error('revoked');
        return {
          runtime: {
            conversation_id: 1,
            workspace_jid:
              sessionId === parent ? 'root-workspace' : 'child-workspace',
            config_fingerprint: 'stable',
          },
        };
      },
    );
    expect(readSafeChildToolReceipts(request)).toEqual({
      availability: 'unavailable',
      receipts: [],
    });
    stub.authorize.mockImplementation(
      ({ sessionId }: { sessionId: string }) => ({
        runtime: {
          conversation_id: 1,
          workspace_jid:
            sessionId === parent ? 'root-workspace' : 'child-workspace',
          config_fingerprint: 'stable',
        },
      }),
    );
    const native = new Database(filename);
    native
      .prepare(
        "UPDATE entries SET record=json_remove(record,'$.model[0].isError') WHERE json_extract(record,'$.kind')='pi.tool-result'",
      )
      .run();
    expect(readSafeChildToolReceipts(request)).toEqual({
      availability: 'unavailable',
      receipts: [],
    });
    native
      .prepare(
        "UPDATE entries SET record=json_set(record,'$.model[0].isError',json('false')) WHERE json_extract(record,'$.kind')='pi.tool-result'",
      )
      .run();
    native
      .prepare(
        "UPDATE tasks SET record=json_remove(record,'$.owner') WHERE json_extract(record,'$.kind')='pi.tool'",
      )
      .run();
    native.close();
    // A broken native ancestry is not an empty successful history.
    expect(readSafeChildToolReceipts(request)).toEqual({
      availability: 'unavailable',
      receipts: [],
    });
  } finally {
    release();
    await adapter.close().catch(() => undefined);
    fs.rmSync(root, { recursive: true, force: true });
  }
});
