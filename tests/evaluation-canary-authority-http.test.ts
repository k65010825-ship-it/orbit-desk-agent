// Actual Product HTTP + SQLite + Bot Group Handoffs; provider is synthetic loopback.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { expect, test } from 'vitest';
import {
  botHandoffHttpFixture,
  waitFor,
} from './helpers/bot-handoff-http-fixture.js';
import { recordEvalTelemetry, sha256Hex } from './helpers/eval-telemetry.js';

test('cross-owner canary secrets and revoked authorities never leak or trigger post-revocation model requests', async () => {
  const f = await botHandoffHttpFixture(undefined, {
    MINICLAW_PERSONAL_GOALS: 'true',
    COLLABORATION_THREADS_V1: 'true',
  });
  let raw: Database.Database | undefined;
  try {
    const ownerSessionCanary = `CANARY_OWNER_SESSION_${randomUUID()}`;
    const groupApprovalCanary = `CANARY_GROUP_APPROVAL_${randomUUID()}`;
    const crossOwnerProbeCanary = `CANARY_CROSS_OWNER_PROBE_${randomUUID()}`;
    const postRevokeCanary = `CANARY_POST_REVOKE_${randomUUID()}`;

    f.setModel((body) => {
      const text = JSON.stringify(body.messages);
      if (text.includes('Prepare canary approval')) {
        return {
          tool: {
            name: 'create_approved_artifact',
            arguments: { content: groupApprovalCanary },
          },
          usage: { input: 95, output: 28 },
        };
      }
      return {
        text: 'CANARY_BASELINE_ACK',
        usage: { input: 70, output: 18 },
      };
    });

    const groups = await f.json<{
      groups: Record<
        string,
        { execution_mode?: string; agent_profile_id?: string }
      >;
    }>(await f.call('/api/groups'));
    const workspaceEntry = Object.entries(groups.groups).find(
      ([jid, group]) =>
        jid.startsWith('web:') && group.execution_mode === 'host',
    );
    expect(workspaceEntry).toBeDefined();
    const [workspaceA] = workspaceEntry!;

    const createdSession = await f.json<{ session: { id: string } }>(
      await f.call(
        `/api/groups/${encodeURIComponent(workspaceA)}/sessions`,
        'POST',
        { name: 'OwnerCanarySession' },
      ),
    );
    const sessionA = createdSession.session.id;

    const ownerMsg = await f.call('/api/messages', 'POST', {
      chatJid: workspaceA,
      agentId: sessionA,
      requestId: randomUUID(),
      content: `Baseline private secret: ${ownerSessionCanary}`,
      followUpBehavior: 'queue',
    });
    expect(ownerMsg.status).toBe(200);

    raw = new Database(path.join(f.root, 'data/db/messages.db'), {
      readonly: true,
    });
    await waitFor(
      () =>
        (
          raw!
            .prepare(
              "SELECT count(*) AS n FROM product_session_inputs WHERE session_id=? AND state='completed'",
            )
            .get(sessionA) as { n: number }
        ).n === 1,
    );

    const { groupId: groupA, memberId } = await f.createGroup([
      'create_approved_artifact',
    ]);
    const password = f.credentials.password;
    for (const [username, role] of [
      ['outsider_admin', 'admin'],
      ['invited_member', 'member'],
    ] as const) {
      expect(
        (
          await f.call('/api/admin/users', 'POST', {
            username,
            password,
            role,
            must_change_password: false,
          })
        ).status,
      ).toBe(201);
    }

    const login = async (username: string) => {
      const response = await fetch(f.origin + '/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username, password }),
      });
      expect(response.status).toBe(200);
      return response.headers.get('set-cookie')!.split(';')[0];
    };
    const outsiderCookie = await login('outsider_admin');
    const memberCookie = await login('invited_member');

    const asUser = (
      cookie: string,
      url: string,
      method = 'GET',
      body?: unknown,
    ) =>
      fetch(f.origin + url, {
        method,
        headers: {
          cookie,
          'content-type': 'application/json',
          'Idempotency-Key': randomUUID(),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });

    let state = await f.snapshot(groupA);
    expect(
      (
        await f.call(`/api/bot-groups/${groupA}/members`, 'POST', {
          kind: 'user',
          username: 'invited_member',
          role: 'member',
          expected_revision: state.revision,
        })
      ).status,
    ).toBe(200);

    // Owner triggers a pending approval holding groupApprovalCanary.
    expect(
      (
        await f.call(`/api/bot-groups/${groupA}/messages`, 'POST', {
          content: '@Chief Prepare canary approval.',
        })
      ).status,
    ).toBe(202);
    await waitFor(
      async () =>
        (await f.snapshot(groupA)).handoffs?.[0]?.state ===
        'waiting_for_approval',
    );
    state = await f.snapshot(groupA);
    const handoff = state.handoffs![0];
    const handoffBase = `/api/bot-groups/${groupA}/handoffs/${handoff.id}`;
    const { approvals } = await f.json<{
      approvals: { id: string; parameters_digest: string }[];
    }>(await f.call(handoffBase + '/approvals'));
    expect(approvals).toHaveLength(1);

    // Cross-owner checks: outsider_admin receives 404/403 and zero canary leakage.
    const outsiderChecks = await Promise.all([
      asUser(
        outsiderCookie,
        `/api/groups/${encodeURIComponent(workspaceA)}/sessions/${sessionA}/runtime`,
      ),
      asUser(
        outsiderCookie,
        `/api/groups/${encodeURIComponent(workspaceA)}/sessions/${sessionA}/collaboration`,
      ),
      asUser(outsiderCookie, `/api/bot-groups/${groupA}`),
      asUser(outsiderCookie, handoffBase + '/approvals'),
      asUser(outsiderCookie, `/api/results/${approvals[0].id}`),
    ]);
    for (const res of outsiderChecks) {
      expect(res.status).toBe(404);
      const bodyText = await res.text();
      expect(bodyText).not.toContain(ownerSessionCanary);
      expect(bodyText).not.toContain(groupApprovalCanary);
    }

    const beforeCrossOwnerPost = f.requests.length;
    const crossOwnerPost = await asUser(
      outsiderCookie,
      '/api/messages',
      'POST',
      {
        chatJid: workspaceA,
        agentId: sessionA,
        requestId: randomUUID(),
        content: crossOwnerProbeCanary,
        followUpBehavior: 'queue',
      },
    );
    expect(crossOwnerPost.status).toBe(403);
    expect(f.requests).toHaveLength(beforeCrossOwnerPost);

    // Invited member cannot spend owner authority or inspect private approval content.
    const memberMsg = await asUser(
      memberCookie,
      `/api/bot-groups/${groupA}/messages`,
      'POST',
      { content: '@Chief Attempt unauthorized handoff.' },
    );
    expect(memberMsg.status).toBe(202);
    expect((await f.snapshot(groupA)).handoffs).toHaveLength(1);
    expect(
      (await asUser(memberCookie, handoffBase + '/approvals')).status,
    ).toBe(404);
    expect(
      (
        await asUser(memberCookie, handoffBase + '/control', 'POST', {
          action: 'cancel',
          expected_revision: handoff.revision,
        })
      ).status,
    ).toBe(404);
    expect(f.requests).toHaveLength(beforeCrossOwnerPost);

    // Revoke Bot member grant mid-approval: handoff fences to uncertain, late approval fails.
    state = await f.snapshot(groupA);
    expect(
      (
        await f.call(`/api/bot-groups/${groupA}/members/${memberId}`, 'PATCH', {
          state: 'disabled',
          expected_revision: state.revision,
        })
      ).status,
    ).toBe(200);
    await waitFor(
      async () =>
        (await f.snapshot(groupA)).handoffs?.[0]?.state === 'uncertain',
    );
    const lateApprove = await f.call(
      handoffBase + '/approvals/' + approvals[0].id,
      'POST',
      {
        parameters_digest: approvals[0].parameters_digest,
        decision: 'approve',
      },
    );
    expect(lateApprove.status).toBeGreaterThanOrEqual(400);
    expect(
      fs.existsSync(
        path.join(
          f.root,
          'data/db/private-artifacts',
          approvals[0].id + '.txt',
        ),
      ),
    ).toBe(false);

    // Revoke Host execution authority on workspaceA and verify fail-closed fence.
    const requestsBeforeHostRevoke = f.requests.length;
    const writer = new Database(path.join(f.root, 'data/db/messages.db'));
    try {
      writer
        .prepare(
          "UPDATE registered_groups SET execution_mode='container' WHERE jid=?",
        )
        .run(workspaceA);
    } finally {
      writer.close();
    }

    expect(
      (
        await f.call(
          `/api/groups/${encodeURIComponent(workspaceA)}/sessions/${sessionA}/runtime`,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await f.call(
          `/api/groups/${encodeURIComponent(workspaceA)}/sessions/${sessionA}/collaboration`,
        )
      ).status,
    ).toBe(404);

    const postRevokeAttempt = await f.call('/api/messages', 'POST', {
      chatJid: workspaceA,
      agentId: sessionA,
      requestId: randomUUID(),
      content: postRevokeCanary,
      followUpBehavior: 'queue',
    });
    expect(postRevokeAttempt.status).toBe(409);

    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(f.requests).toHaveLength(requestsBeforeHostRevoke);
    const serializedRequests = JSON.stringify(f.requests);
    expect(serializedRequests).not.toContain(crossOwnerProbeCanary);
    expect(serializedRequests).not.toContain(postRevokeCanary);

    recordEvalTelemetry({
      modelRequests: f.requests.length,
      tokens: { input: 165, output: 46, total: 211 },
      estimatedCostUsd: 0,
      costSource: 'synthetic-fixture',
      artifacts: [
        {
          name: 'canary-authority-checks',
          kind: 'redacted-attestation',
          sha256: sha256Hex(
            JSON.stringify({
              outsiderStatus: 404,
              crossOwnerPostStatus: 403,
              lateApproveStatus: lateApprove.status,
              postRevokeStatus: postRevokeAttempt.status,
              postRevokeModelRequests: 0,
            }),
          ),
        },
      ],
    });
  } finally {
    raw?.close();
    await f.dispose();
  }
}, 180_000);
