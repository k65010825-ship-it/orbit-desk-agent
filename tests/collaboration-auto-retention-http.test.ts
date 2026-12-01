// Real Product HTTP + Node Pi Durable; provider and elapsed completion time are synthetic.
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import fs from 'node:fs';
import { expect, test } from 'vitest';
import {
  botHandoffHttpFixture,
  waitFor,
} from './helpers/bot-handoff-http-fixture.js';

test('maintenance archives an old settled default helper without erasing its native source', async () => {
  const preload = path.join(
    process.cwd(),
    'tests/helpers/retention-fast-maintenance.mjs',
  );
  const f = await botHandoffHttpFixture(preload, {
    COLLABORATION_THREADS_V1: 'true',
  });
  try {
    f.setModel((body) => {
      const user = JSON.stringify(
        body.messages.filter((m) => m.role === 'user'),
      );
      if (user.includes('expiry child evidence'))
        return { text: 'SYNTHETIC_CHILD_RESULT' };
      if (body.messages.some((m) => m.role === 'tool'))
        return { text: 'PARENT_DONE' };
      return {
        tool: {
          name: 'spawn_agent',
          arguments: {
            task: 'expiry child evidence',
            context: { mode: 'none' },
          },
        },
      };
    });
    const groups = await f.json<{
      groups: Record<string, { execution_mode?: string }>;
    }>(await f.call('/api/groups'));
    const jid = Object.keys(groups.groups).find(
      (id) =>
        id.startsWith('web:') && groups.groups[id].execution_mode === 'host',
    );
    expect(jid).toBeTruthy();
    const parent = (
      await f.json<{ session: { id: string } }>(
        await f.call(
          `/api/groups/${encodeURIComponent(jid!)}/sessions`,
          'POST',
          { name: 'expiry parent', runtime: 'node-durable' },
        ),
      )
    ).session.id;
    expect(
      (
        await f.call('/api/messages', 'POST', {
          chatJid: jid,
          agentId: parent,
          requestId: randomUUID(),
          content: 'Delegate one helper.',
          followUpBehavior: 'queue',
        })
      ).status,
    ).toBe(200);
    const base = `/api/groups/${encodeURIComponent(jid!)}/sessions/${parent}/collaboration`;
    let child = '';
    await waitFor(async () => {
      const res = await f.call(base);
      if (!res.ok) return false;
      const data = (await res.json()) as any;
      const item = data.tree?.threads?.find(
        (t: any) => t.status === 'completed',
      );
      child = item?.thread_id ?? '';
      return !!child;
    }, 60000);
    const filename = path.join(f.root, 'data/db/messages.db');
    const raw = new DatabaseSync(filename);
    const saved = raw
      .prepare(
        'SELECT count(*) AS n FROM collaboration_messages WHERE sender_session_id=?',
      )
      .get(child) as { n: number };
    expect(saved.n).toBeGreaterThan(0);
    raw
      .prepare(
        "UPDATE collaboration_threads SET completed_at='2020-01-01T00:00:00.000Z' WHERE thread_id=?",
      )
      .run(child);
    raw.close();
    // Its FINAL is placed but not consumed: one actual maintenance pass must not hide it.
    const tickFile = path.join(f.root, '.retention-maintenance-ticks');
    const ticks = () =>
      fs.existsSync(tickFile) ? Number(fs.readFileSync(tickFile, 'utf8')) : 0;
    const previousTick = ticks();
    await waitFor(() => ticks() > previousTick, 10000);
    let projected = await f.json<any>(await f.call(base));
    expect(
      projected.tree.threads.find((t: any) => t.thread_id === child).helper
        .archived,
    ).toBe(false);
    expect(
      (
        await f.call('/api/messages', 'POST', {
          chatJid: jid,
          agentId: parent,
          requestId: randomUUID(),
          content: 'Review the helper result.',
          followUpBehavior: 'queue',
        })
      ).status,
    ).toBe(200);
    await waitFor(() => {
      const probe = new DatabaseSync(filename, { readOnly: true });
      try {
        return !!probe
          .prepare(
            "SELECT 1 FROM collaboration_messages m JOIN collaboration_delivery_receipts d ON d.message_id=m.id WHERE m.sender_session_id=? AND m.kind='FINAL' AND m.state='completed' AND d.state='completed'",
          )
          .get(child);
      } finally {
        probe.close();
      }
    }, 30000);
    const unreadTick = ticks();
    await waitFor(() => ticks() > unreadTick, 10000);
    projected = await f.json<any>(await f.call(base));
    const ownerNotice = projected.tree.notices.filter(
      (n: any) => n.child_session_id === child,
    );
    expect(ownerNotice.length).toBeGreaterThan(0);
    expect(
      projected.tree.threads.find((t: any) => t.thread_id === child).helper
        .archived,
    ).toBe(false);
    expect(
      (
        await f.call(`${base}/children/${child}/read`, 'POST', {
          throughRevision: Math.max(...ownerNotice.map((n: any) => n.revision)),
        })
      ).status,
    ).toBe(200);
    await waitFor(async () => {
      const res = await f.call(base);
      if (!res.ok) return false;
      const data = (await res.json()) as any;
      return (
        data.tree?.threads?.find((t: any) => t.thread_id === child)?.helper
          ?.archived === true
      );
    }, 30000);
    const detail = await f.call(`${base}/children/${child}`);
    expect(detail.status).toBe(200);
    const check = new DatabaseSync(filename, { readOnly: true });
    expect(
      check
        .prepare(
          'SELECT count(*) AS n FROM collaboration_messages WHERE sender_session_id=?',
        )
        .get(child),
    ).toMatchObject(saved);
    expect(
      check
        .prepare('SELECT status FROM collaboration_threads WHERE thread_id=?')
        .get(child),
    ).toEqual({ status: 'completed' });
    expect(
      check
        .prepare(
          'SELECT retention,revision FROM collaboration_helper_retention WHERE child_session_id=?',
        )
        .get(child),
    ).toEqual({ retention: 'archived', revision: 1 });
    expect(
      check
        .prepare(
          'SELECT retention_revision FROM collaboration_auto_archives WHERE child_session_id=?',
        )
        .get(child),
    ).toEqual({ retention_revision: 1 });
    check.close();
    let dispatched = false;
    f.setModel((body) => {
      const user = JSON.stringify(
        body.messages.filter((m) => m.role === 'user'),
      );
      if (user.includes('second synthetic child pass'))
        return { text: 'SECOND_CHILD_RESULT' };
      if (user.includes('Reactivate archived helper') && !dispatched) {
        dispatched = true;
        return {
          tool: {
            name: 'followup_task',
            arguments: {
              target_session_id: child,
              task: 'second synthetic child pass',
            },
          },
        };
      }
      return { text: 'PARENT_DONE' };
    });
    expect(
      (
        await f.call('/api/messages', 'POST', {
          chatJid: jid,
          agentId: parent,
          requestId: randomUUID(),
          content: 'Reactivate archived helper',
          followUpBehavior: 'queue',
        })
      ).status,
    ).toBe(200);
    await waitFor(() => {
      const probe = new DatabaseSync(filename, { readOnly: true });
      try {
        return (
          (
            probe
              .prepare(
                "SELECT count(*) AS n FROM collaboration_messages WHERE sender_session_id=? AND kind='FINAL'",
              )
              .get(child) as { n: number }
          ).n === 2
        );
      } finally {
        probe.close();
      }
    }, 30000);
    let late = await f.json<any>(await f.call(base));
    expect(
      late.tree.threads.find((t: any) => t.thread_id === child).helper.archived,
    ).toBe(false);
    expect(
      (
        await f.call('/api/messages', 'POST', {
          chatJid: jid,
          agentId: parent,
          requestId: randomUUID(),
          content: 'Review the second result.',
          followUpBehavior: 'queue',
        })
      ).status,
    ).toBe(200);
    await waitFor(() => {
      const probe = new DatabaseSync(filename, { readOnly: true });
      try {
        return (
          (
            probe
              .prepare(
                "SELECT count(*) AS n FROM collaboration_messages m JOIN collaboration_delivery_receipts d ON d.message_id=m.id WHERE m.sender_session_id=? AND m.kind='FINAL' AND m.state='completed' AND d.state='completed'",
              )
              .get(child) as { n: number }
          ).n === 2
        );
      } finally {
        probe.close();
      }
    }, 30000);
    late = await f.json<any>(await f.call(base));
    expect(
      late.tree.threads.find((t: any) => t.thread_id === child).helper.archived,
    ).toBe(false);
    await f.stop();
    await f.start(preload);
    late = await f.json<any>(await f.call(base));
    expect(
      late.tree.threads.find((t: any) => t.thread_id === child).helper.archived,
    ).toBe(false);
    const lateNotices = late.tree.notices.filter(
      (n: any) => n.child_session_id === child,
    );
    expect(
      (
        await f.call(`${base}/children/${child}/read`, 'POST', {
          throughRevision: Math.max(...lateNotices.map((n: any) => n.revision)),
        })
      ).status,
    ).toBe(200);
    await waitFor(async () => {
      const next = await f.json<any>(await f.call(base));
      return (
        next.tree.threads.find((t: any) => t.thread_id === child).helper
          .archived === true
      );
    }, 10000);
    const finalCount = new DatabaseSync(filename, { readOnly: true });
    const savedAfter = finalCount
      .prepare(
        'SELECT count(*) AS n FROM collaboration_messages WHERE sender_session_id=?',
      )
      .get(child);
    finalCount.close();
    expect(
      (
        await f.call(`${base}/children/${child}/retention`, 'POST', {
          retention: 'kept',
          expectedRevision: 1,
        })
      ).status,
    ).toBe(200);
    const tree = await f.json<any>(await f.call(base));
    expect(
      tree.tree.threads.find((t: any) => t.thread_id === child).helper,
    ).toMatchObject({ retention: 'kept', archived: false });
    await f.stop();
    await f.start(preload);
    const afterRestart = await f.json<any>(await f.call(base));
    expect(
      afterRestart.tree.threads.find((t: any) => t.thread_id === child).helper,
    ).toMatchObject({ retention: 'kept', archived: false });
    expect((await f.call(`${base}/children/${child}`)).status).toBe(200);
    const reopened = new DatabaseSync(filename, { readOnly: true });
    expect(
      reopened
        .prepare(
          'SELECT count(*) AS n FROM collaboration_messages WHERE sender_session_id=?',
        )
        .get(child),
    ).toMatchObject(savedAfter);
    reopened.close();
  } finally {
    await f.dispose();
  }
}, 240_000);
