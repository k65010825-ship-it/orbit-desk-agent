import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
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
import { expect, test, vi } from 'vitest';
import { Type } from 'typebox';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mailbox-native-'));
vi.mock('../src/config.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  DATA_DIR: root,
  STORE_DIR: path.join(root, 'db'),
  GROUPS_DIR: path.join(root, 'groups'),
}));
// The synthetic provider has no product model configuration; all host session,
// workspace, owner and private-origin checks remain the real authority path.
vi.mock('../src/personal-agent/product-model.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  productModelConfiguration: () => ({ fingerprint: 'fixture' }),
}));
const db = await import('../src/db.js');
const product = await import('../src/personal-agent/product-runtime-store.js');
const runtime = await import('../src/personal-agent/product-runtime.js');
const { PiDurableRuntimeAdapter } =
  await import('../src/personal-agent/durable-runtime.js');
const { createCollaborationMailboxSchema } =
  await import('../src/personal-agent/collaboration/mailbox-schema.js');
const { bindCollaborationMailboxDatabase } =
  await import('../src/personal-agent/collaboration/mailbox-store.js');
const { admitNativeMailboxFinal } =
  await import('../src/personal-agent/collaboration/mailbox-service.js');
const { createCollaborationMailboxTools } =
  await import('../src/personal-agent/collaboration/mailbox-tools.js');

test('real native child ToolTask admits a message while its model is still working', async () => {
  vi.stubEnv('COLLABORATION_THREADS_V1', 'true');
  db.initDatabase();
  const productService = runtime.startProductRuntimeService();
  const sql = new Database(path.join(root, 'db/messages.db'));
  sql.pragma('foreign_keys=ON');
  createCollaborationMailboxSchema(sql);
  bindCollaborationMailboxDatabase(sql);
  const now = new Date().toISOString();
  db.createUser({
    id: 'owner',
    username: 'owner',
    password_hash: 'fixture',
    display_name: 'Owner',
    role: 'admin',
    status: 'active',
    must_change_password: false,
    created_at: now,
    updated_at: now,
  });
  db.setRegisteredGroup('web:owner', {
    name: 'Owner',
    folder: 'owner',
    created_by: 'owner',
    executionMode: 'host',
    added_at: now,
    is_home: false,
  });
  const profile = db.createAgentProfile({
    ownerUserId: 'owner',
    name: 'Fixture',
  });
  for (const id of ['root', 'child']) {
    db.createAgent(
      {
        id,
        chat_jid: 'web:owner',
        group_folder: 'owner',
        name: id,
        prompt: '',
        kind: 'conversation',
        status: 'idle',
        created_by: 'owner',
        created_at: now,
        completed_at: null,
        result_summary: null,
        last_im_jid: null,
        spawned_from_jid: null,
      },
      {
        kind: 'pi-durable',
        providerId: 'fixture',
        configFingerprint: 'fixture',
      },
    );
    product.bindProductConversation(id, 1);
  }
  const childInput = product.admitProductInput(
    'child',
    'child-input',
    {
      content: 'Work',
      sender: 'owner',
      senderName: 'Owner',
      followUpBehavior: 'followUp',
    },
    () => {},
  );
  sql
    .prepare(
      `INSERT INTO collaboration_threads(thread_id,root_session_id,parent_session_id,owner_user_id,workspace_jid,profile_id,depth,status,created_at) VALUES
    ('root','root',NULL,'owner','web:owner',?,0,'running',?),('child','root','root','owner','web:owner',?,1,'running',?)`,
    )
    .run(profile.id, now, profile.id, now);
  sql.exec(
    "INSERT INTO collaboration_tree_controls(root_session_id,state) VALUES('root','active')",
  );
  sql.exec(
    "INSERT INTO collaboration_usage_limits(thread_id,metric,ceiling) VALUES ('root','elapsed_ms',3600000)",
  );

  sql
    .prepare(
      `INSERT INTO collaboration_spawns(id,parent_thread_id,child_thread_id,source_input_id,source_native_tool_task_id,source_generation_task_id,source_call_id,request_id,request_digest,context_mode,context_digest,grant_digest,state,created_at,updated_at)
    VALUES('spawn','root','child',?,'1','2','call','request','digest','none','digest','digest','submitted',?,?)`,
    )
    .run(childInput.id, now, now);
  sql
    .prepare(
      `INSERT INTO collaboration_spawn_payloads
    (spawn_id,child_session_id,child_workspace_jid,epoch,task,context_json,context_digest,created_at)
    VALUES ('spawn','child','web:owner',0,'fixture','{}','digest',?)`,
    )
    .run(now);
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  let adapter!: InstanceType<typeof PiDurableRuntimeAdapter>;
  const [actual] = createCollaborationMailboxTools({
    sessionId: 'child',
    ownerId: 'owner',
    adapter: () => adapter,
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let finish!: () => void;
  const finishGate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let admitted!: (value: unknown) => void;
  let failed!: (error: unknown) => void;
  const message = new Promise<unknown>((resolve, reject) => {
    admitted = resolve;
    failed = reject;
  });
  const tool = {
    ...actual,
    async execute(
      args: Parameters<typeof actual.execute>[0],
      api: Parameters<typeof actual.execute>[1],
      context: Parameters<typeof actual.execute>[2],
    ) {
      await gate;
      try {
        await expect(
          adapter.verifyCollaborationToolCall(
            api.conversationId,
            api.taskId,
            'forged',
            JSON.stringify(args),
          ),
        ).rejects.toThrow();
        await expect(
          adapter.verifyCollaborationToolCall(
            api.conversationId,
            api.taskId,
            api.callId,
            '{}',
          ),
        ).rejects.toThrow();
        const [result, duplicate] = await Promise.all([
          actual.execute(args, api, context),
          actual.execute(args, api, context),
        ]);
        expect(duplicate).toEqual(result);
        admitted(result);
        await finishGate;
        return result;
      } catch (error) {
        failed(error);
        throw error;
      }
    },
  };
  let releaseSecond!: () => void;
  const secondGate = new Promise<void>((resolve) => {
    releaseSecond = resolve;
  });
  let startedSecond!: (
    source: Awaited<ReturnType<typeof adapter.productToolSource>>,
  ) => void;
  const secondStarted = new Promise<
    Awaited<ReturnType<typeof adapter.productToolSource>>
  >((resolve) => {
    startedSecond = resolve;
  });
  const hold = defineTool({
    name: 'hold_new_turn',
    description: 'Hold the synthetic next turn for a native checkpoint.',
    parameters: Type.Object({}),
    replay: 'safe',
    async execute(_args, api) {
      const source = await adapter.productToolSource(
        api.conversationId,
        api.taskId,
      );
      startedSecond(source);
      await secondGate;
      return { output: [{ type: 'text' as const, text: 'continued' }] };
    },
  });
  const extension = defineExtension({
    name: 'mailbox-fixture',
    tools: [tool, hold],
  });
  registry.install(extension);
  const fullAnswer = '🚀'.repeat(1500) + 'done';
  faux.setResponses([
    fauxAssistantMessage(
      fauxToolCall('send_message', {
        target_session_id: 'root',
        content: 'I am still working',
      }),
      { stopReason: 'toolUse' },
    ),
    fauxAssistantMessage(fullAnswer),
    fauxAssistantMessage(fauxToolCall('hold_new_turn', {}), {
      stopReason: 'toolUse',
    }),
    fauxAssistantMessage('NEXT_DONE'),
  ]);
  const selected = faux.getModel();
  adapter = await PiDurableRuntimeAdapter.open({
    databasePath: path.join(root, 'child.sqlite'),
    models,
    registry,
    authorizeConversationCreation: () => undefined,
    authorizeConversation: () => undefined,
    recordInputRequest: () => undefined,
  });
  try {
    const conversationId = await adapter.initializeProductRoot({
      model: { provider: selected.provider, modelId: selected.id },
      extensions: [extension],
      tools: [tool, hold],
    });
    await adapter.activate(() => undefined);
    const submission = await adapter.submitInput(
      conversationId,
      'child-input',
      childInput.payload,
      'followUp',
    );
    release();
    const admittedResult = await Promise.race([
      message,
      submission.submission.wait(BACKGROUND_CONTEXT).then(() => {
        throw new Error('Finished before admission');
      }),
    ]);
    expect(JSON.stringify(admittedResult)).toContain('admitted');
    expect(
      product
        .listProductInputs('child')
        .find((item) => item.id === childInput.id)?.submission_id,
    ).toBe(Number(submission.id));
    const row = sql.prepare('SELECT * FROM collaboration_messages').get() as {
      state: string;
      kind: string;
      source_tool_task_id: string;
      source_generation_id: string;
    };
    expect(row).toMatchObject({ state: 'admitted', kind: 'MESSAGE' });
    expect(Number(row.source_tool_task_id)).toBeGreaterThan(0);
    expect(Number(row.source_generation_id)).toBeGreaterThan(0);
    await expect(
      admitNativeMailboxFinal({
        adapter,
        sessionId: 'child',
        ownerId: 'owner',
        conversationId,
        requestId: 'child-input',
        receiverSessionId: 'root',
      }),
    ).rejects.toThrow('Committed final');
    expect(faux.state.callCount).toBe(1);
    expect(
      sql.prepare('SELECT COUNT(*) AS n FROM collaboration_messages').get(),
    ).toEqual({ n: 1 });
    finish();
    const completed = await submission.submission.wait(BACKGROUND_CONTEXT);
    expect(completed.status).toBe('done');
    const answer = await adapter.committedInputResult(
      conversationId,
      submission.id,
    );
    expect(answer.completed).toBe(true);
    expect(answer.text).toBe(fullAnswer);
    product.finishProductInput(childInput.id, true, () => {
      product.bindProductAnswer(childInput, answer.answerEntryId!);
      product.bindProductTaskSource(
        childInput,
        answer.answerEntryId!,
        answer.taskId!,
        answer.text,
      );
    });
    sql.exec(
      "UPDATE collaboration_threads SET status='completed' WHERE thread_id='child'",
    );
    // The parent sends a native follow-up after the child has completed.
    const parentInput = product.admitProductInput(
      'root',
      'parent-input',
      {
        content: 'Continue',
        sender: 'owner',
        senderName: 'Owner',
        followUpBehavior: 'followUp',
      },
      () => {},
    );
    const parentFaux = fauxProvider();
    const parentModels = createModels();
    parentModels.setProvider(parentFaux.provider);
    const parentRegistry = createRegistry();
    let parentAdapter!: InstanceType<typeof PiDurableRuntimeAdapter>;
    const [, actualFollowup, actualList] = createCollaborationMailboxTools({
      sessionId: 'root',
      ownerId: 'owner',
      adapter: () => parentAdapter,
    });
    let releaseParent!: () => void;
    const parentGate = new Promise<void>((resolve) => {
      releaseParent = resolve;
    });
    const followup = {
      ...actualFollowup,
      async execute(
        args: Parameters<typeof actualFollowup.execute>[0],
        api: Parameters<typeof actualFollowup.execute>[1],
        ctx: Parameters<typeof actualFollowup.execute>[2],
      ) {
        await parentGate;
        return actualFollowup.execute(args, api, ctx);
      },
    };
    let listResult: unknown;
    const list = {
      ...actualList,
      async execute(
        args: Parameters<typeof actualList.execute>[0],
        api: Parameters<typeof actualList.execute>[1],
        ctx: Parameters<typeof actualList.execute>[2],
      ) {
        listResult = await actualList.execute(args, api, ctx);
        return listResult;
      },
    };
    const parentExtension = defineExtension({
      name: 'parent-mailbox-fixture',
      tools: [followup, list],
    });
    parentRegistry.install(parentExtension);
    parentFaux.setResponses([
      fauxAssistantMessage(
        fauxToolCall('followup_task', {
          target_session_id: 'child',
          task: 'Continue carefully',
        }),
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage(fauxToolCall('list_agents', {}), {
        stopReason: 'toolUse',
      }),
      fauxAssistantMessage('PARENT_DONE'),
    ]);
    const parentModel = parentFaux.getModel();
    parentAdapter = await PiDurableRuntimeAdapter.open({
      databasePath: path.join(root, 'parent.sqlite'),
      models: parentModels,
      registry: parentRegistry,
      authorizeConversationCreation: () => undefined,
      authorizeConversation: () => undefined,
      recordInputRequest: () => undefined,
    });
    try {
      const parentConversation = await parentAdapter.initializeProductRoot({
        model: { provider: parentModel.provider, modelId: parentModel.id },
        extensions: [parentExtension],
        tools: [followup, list],
      });
      await parentAdapter.activate(() => undefined);
      const parentSubmission = await parentAdapter.submitInput(
        parentConversation,
        'parent-input',
        'Continue',
        'followUp',
      );
      product.markProductInputSubmitted(
        parentInput.id,
        Number(parentSubmission.id),
      );
      releaseParent();
      const parentDone =
        await parentSubmission.submission.wait(BACKGROUND_CONTEXT);
      expect(parentDone.status).toBe('done');
      expect(parentFaux.state.callCount).toBe(3);
      expect(JSON.stringify(listResult)).toContain('root');
      expect(JSON.stringify(listResult)).toContain('child');
      const followupRow = sql
        .prepare(
          "SELECT kind,state,delivery_policy,sender_session_id,receiver_session_id FROM collaboration_messages WHERE kind='FOLLOWUP'",
        )
        .get();
      expect(followupRow).toEqual({
        kind: 'FOLLOWUP',
        state: 'admitted',
        delivery_policy: 'wake_if_idle',
        sender_session_id: 'root',
        receiver_session_id: 'child',
      });
    } finally {
      releaseParent();
      await parentAdapter.close();
    }
    // D owns actual mailbox delivery. This fixture independently starts a
    // second native input to reproduce interleaving with the older receipt.
    const nextInput = product.admitProductInput(
      'child',
      'child-next',
      {
        content: 'Next turn',
        sender: 'owner',
        senderName: 'Owner',
        followUpBehavior: 'followUp',
      },
      () => {},
    );
    sql.exec(
      "UPDATE collaboration_threads SET status='running' WHERE thread_id='child'",
    );
    const next = await adapter.submitInput(
      conversationId,
      'child-next',
      'Next turn',
      'followUp',
    );
    product.markProductInputSubmitted(nextInput.id, Number(next.id));
    const nextSource = await secondStarted;
    expect(nextSource.inputs.map((item) => item.requestId)).toContain(
      'child-next',
    );
    const finalArgs = {
      adapter,
      sessionId: 'child',
      ownerId: 'owner',
      conversationId,
      requestId: 'child-input',
      receiverSessionId: 'root',
    };
    sql
      .prepare(
        "INSERT INTO collaboration_final_reservations VALUES (?,'root','child','reserved')",
      )
      .run(childInput.id);
    const final = await admitNativeMailboxFinal(finalArgs);
    expect((await admitNativeMailboxFinal(finalArgs)).message_id).toBe(
      final.message_id,
    );
    const rows = sql
      .prepare(
        'SELECT kind,payload,final_answer_entry_id,final_result_digest,final_truncated FROM collaboration_messages ORDER BY sequence',
      )
      .all() as Array<{
      kind: string;
      payload: string;
      final_answer_entry_id: number | null;
      final_result_digest: string | null;
      final_truncated: number;
    }>;
    expect(rows[0].kind).toBe('MESSAGE');
    expect(rows[1].kind).toBe('FOLLOWUP');
    expect(rows[2].kind).toBe('FINAL');
    expect(Buffer.byteLength(rows[2].payload)).toBeLessThanOrEqual(4096);
    expect(rows[2].payload).toContain('open the child session');
    expect(rows[2].final_answer_entry_id).toBe(answer.answerEntryId);
    expect(rows[2].final_result_digest).toBe(
      createHash('sha256').update(fullAnswer).digest('hex'),
    );
    expect(rows[2].final_truncated).toBe(1);
    expect(faux.state.callCount).toBe(3);
    releaseSecond();
    expect((await next.submission.wait(BACKGROUND_CONTEXT)).status).toBe(
      'done',
    );
    expect(faux.state.callCount).toBe(4);
  } finally {
    release();
    finish();
    releaseSecond();
    await adapter.close();
    await productService.close();
    bindCollaborationMailboxDatabase(null);
    sql.close();
    db.closeDatabase();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 60000);
