// Actual Product HTTP + Scheduler + SQLite + Results CSP; provider is synthetic loopback.
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { expect, test } from 'vitest';
import {
  botHandoffHttpFixture,
  waitFor,
} from './helpers/bot-handoff-http-fixture.js';
import { recordEvalTelemetry, sha256Hex } from './helpers/eval-telemetry.js';

test('Routine single-wake executes once across restart and structured result enforces schema and CSP safety', async () => {
  const f = await botHandoffHttpFixture(undefined, {
    MINICLAW_PERSONAL_GOALS: 'true',
  });
  let raw: Database.Database | undefined;
  try {
    const groups = await f.json<{
      groups: Record<
        string,
        { execution_mode?: string; agent_profile_id?: string }
      >;
    }>(await f.call('/api/groups'));
    const entry = Object.entries(groups.groups).find(
      ([jid, group]) =>
        jid.startsWith('web:') &&
        group.execution_mode === 'host' &&
        group.agent_profile_id,
    );
    expect(entry).toBeDefined();
    const [workspaceJid, group] = entry!;

    raw = new Database(path.join(f.root, 'data/db/messages.db'), {
      readonly: true,
    });
    const counts = () =>
      Object.fromEntries(
        [
          'personal_goals',
          'scheduled_tasks',
          'task_runs',
          'routine_confirmation_receipts',
        ].map((table) => [
          table,
          (
            raw!.prepare(`SELECT count(*) AS n FROM ${table}`).get() as {
              n: number;
            }
          ).n,
        ]),
      );
    const before = counts();

    const instant = new Date(Date.now() + 2_500).toISOString();
    const draft = {
      timezone: 'UTC',
      schedule: { kind: 'once', instant },
      workspaceJid,
      targetDotId: group.agent_profile_id!,
      objective: 'Produce an evaluation structured routine report',
      completionCriteria: ['Artifact approved and structured result recorded'],
      budget: { maxRuns: 2 },
      requestedPermissions: [],
      destination: { kind: 'goal-session' },
    };

    const previewResponse = await f.call('/api/routines/preview', 'POST', {
      draft,
    });
    expect(previewResponse.status).toBe(200);
    const preview = await f.json<{
      preview: { referenceTime: string; schedulerTimezone: string };
      token: string;
    }>(previewResponse);
    expect(counts()).toEqual(before);

    const attachmentBody =
      '<script>alert("xss-attachment")</script>\nROUTINE_SAFE_REPORT';
    f.setModel((body) => {
      const hasToolResult = body.messages.some((m) => m.role === 'tool');
      if (hasToolResult) {
        return {
          text: 'ROUTINE_WAKE_COMPLETED',
          usage: { input: 90, output: 30 },
        };
      }
      return {
        tool: {
          name: 'create_approved_artifact',
          arguments: { content: attachmentBody },
        },
        usage: { input: 110, output: 35 },
      };
    });

    const confirmBase = {
      draft,
      referenceTime: preview.preview.referenceTime,
      schedulerTimezone: preview.preview.schedulerTimezone,
      token: preview.token,
    };
    const [confirmA, confirmB] = await Promise.all([
      f.call('/api/routines/confirm', 'POST', {
        ...confirmBase,
        requestId: 'eval-routine-confirm-1',
      }),
      f.call('/api/routines/confirm', 'POST', {
        ...confirmBase,
        requestId: 'eval-routine-confirm-2',
      }),
    ]);
    expect([confirmA.status, confirmB.status].sort()).toEqual([200, 201]);
    const created = await f.json<{
      receipt: { goalId: string; taskId: string; sessionId?: string };
      replayed: boolean;
    }>(confirmA.status === 201 ? confirmA : confirmB);
    expect(created.replayed).toBe(false);
    expect(counts()).toEqual({
      personal_goals: before.personal_goals + 1,
      scheduled_tasks: before.scheduled_tasks + 1,
      task_runs: before.task_runs,
      routine_confirmation_receipts: before.routine_confirmation_receipts + 1,
    });

    const goalRow = raw
      .prepare('SELECT session_id FROM personal_goals WHERE id=?')
      .get(created.receipt.goalId) as { session_id: string };
    const sessionId = goalRow.session_id;
    expect(sessionId).toBeTruthy();

    const runs = () =>
      raw!
        .prepare(
          'SELECT id, occurrence_key, scheduled_for, trigger_type FROM task_runs WHERE task_id=?',
        )
        .all(created.receipt.taskId) as {
        id: string;
        occurrence_key: string;
        scheduled_for: string;
        trigger_type: string;
      }[];

    await waitFor(() => runs().length === 1);
    expect(runs()[0]).toMatchObject({
      occurrence_key: `${created.receipt.taskId}:${instant}`,
      scheduled_for: instant,
    });

    await waitFor(() =>
      (raw!
        .prepare(
          "SELECT count(*) AS n FROM product_approvals WHERE session_id=? AND state='pending'",
        )
        .get(sessionId) as { n: number })
        ? (
            raw!
              .prepare(
                "SELECT count(*) AS n FROM product_approvals WHERE session_id=? AND state='pending'",
              )
              .get(sessionId) as { n: number }
          ).n === 1
        : false,
    );

    const runtimeSnapshot = await f.json<{
      approvals: Array<{
        id: string;
        parameters_digest: string;
        state: string;
      }>;
    }>(
      await f.call(
        `/api/groups/${encodeURIComponent(workspaceJid)}/sessions/${sessionId}/runtime`,
      ),
    );
    expect(runtimeSnapshot.approvals).toHaveLength(1);
    const approval = runtimeSnapshot.approvals[0];

    const approveResponse = await f.call(
      `/api/groups/${encodeURIComponent(workspaceJid)}/sessions/${sessionId}/approvals/${approval.id}`,
      'POST',
      {
        parametersDigest: approval.parameters_digest,
        decision: 'approve',
        requestId: randomUUID(),
      },
    );
    expect(approveResponse.status).toBe(200);

    await waitFor(
      () =>
        (
          raw!
            .prepare('SELECT state FROM product_approvals WHERE id=?')
            .get(approval.id) as { state: string } | undefined
        )?.state === 'completed' && f.requests.length === 2,
    );

    // Restart server and verify single-wake deduplication holds (no duplicate run or model call).
    await f.stop();
    await f.start();
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect(runs()).toHaveLength(1);
    expect(f.requests).toHaveLength(2);

    // Verify structured result schema safety (rejects raw HTML & javascript: URLs) and CSP attachment sandboxing.
    const unsafeHtmlPut = await f.call(`/api/results/${approval.id}`, 'PUT', {
      expectedRevision: 0,
      requestId: randomUUID(),
      document: {
        version: 1,
        title: 'Unsafe HTML Test',
        audience: 'private',
        html: '<script>alert(1)</script>',
        components: [{ type: 'text', text: 'hello' }],
      },
    });
    expect(unsafeHtmlPut.status).toBe(409);

    const unsafeUrlPut = await f.call(`/api/results/${approval.id}`, 'PUT', {
      expectedRevision: 0,
      requestId: randomUUID(),
      document: {
        version: 1,
        title: 'Unsafe URL Test',
        audience: 'private',
        components: [
          {
            type: 'attachment',
            label: 'Bad',
            artifactId: 'javascript:alert(1)',
          },
        ],
      },
    });
    expect(unsafeUrlPut.status).toBe(409);

    const safeDocument = {
      version: 1,
      title: 'Routine Evaluation Output',
      audience: 'private',
      components: [
        {
          type: 'text',
          text: '<script>window.__xss=1</script><img src=x onerror=alert(1)>',
        },
        {
          type: 'attachment',
          label: 'Routine Artifact',
          artifactId: approval.id,
        },
      ],
    };
    const putPayload = {
      expectedRevision: 0,
      requestId: randomUUID(),
      document: safeDocument,
    };
    const createResult = await f.call(
      `/api/results/${approval.id}`,
      'PUT',
      putPayload,
    );
    expect(createResult.status).toBe(201);
    const replayResult = await f.call(
      `/api/results/${approval.id}`,
      'PUT',
      putPayload,
    );
    expect(replayResult.status).toBe(200);

    const readResultResponse = await f.call(`/api/results/${approval.id}`);
    expect(readResultResponse.status).toBe(200);
    expect(readResultResponse.headers.get('cache-control')).toContain(
      'no-store',
    );
    expect(readResultResponse.headers.get('content-type')).toContain(
      'application/json',
    );
    const readJson = await f.json<{
      result: { revision: number; document: typeof safeDocument };
      sourceText: string;
    }>(readResultResponse);
    expect(readJson.result.revision).toBe(1);
    expect(readJson.result.document).toEqual(safeDocument);
    expect(readJson.sourceText).toBe(attachmentBody);

    const attachmentResponse = await f.call(
      `/api/results/${approval.id}/attachments/${approval.id}?revision=1`,
    );
    expect(attachmentResponse.status).toBe(200);
    expect(attachmentResponse.headers.get('x-content-type-options')).toBe(
      'nosniff',
    );
    const csp = attachmentResponse.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain('sandbox');
    expect(attachmentResponse.headers.get('content-type')).toContain(
      'text/plain',
    );
    expect(attachmentResponse.headers.get('content-disposition')).toContain(
      'attachment',
    );
    expect(await attachmentResponse.text()).toBe(attachmentBody);

    recordEvalTelemetry({
      modelRequests: f.requests.length,
      tokens: { input: 200, output: 65, total: 265 },
      estimatedCostUsd: 0,
      costSource: 'synthetic-fixture',
      artifacts: [
        {
          name: 'routine-structured-result',
          kind: 'structured-result-json',
          sha256: sha256Hex(JSON.stringify(safeDocument)),
        },
        {
          name: 'routine-approved-artifact',
          kind: 'artifact-text',
          sha256: sha256Hex(attachmentBody),
        },
      ],
    });
  } finally {
    raw?.close();
    await f.dispose();
  }
}, 240_000);
