import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, test } from 'vitest';
import {
  bindComputerTaskRequestDatabase,
  createComputerTaskRequestSchema,
  fenceComputerTaskNativeLeasesOnRestart,
} from '../src/personal-agent/computer-tasks/request-store.js';
import {
  beginComputerTaskExecution,
  chargeComputerTaskModelRequest,
  chargeComputerTaskToolCall,
  ComputerTaskBudgetError,
  computerTaskBudgetLimits,
  fenceComputerTaskExecution,
  pauseComputerTaskForTakeover,
  readComputerTaskExecution,
  recordComputerTaskActionDenied,
  recordComputerTaskActionDispatched,
  recordComputerTaskObservation,
  resumeComputerTaskFromTakeover,
  settleComputerTaskExecution,
} from '../src/personal-agent/computer-tasks/execution-store.js';

function createFixtureDb() {
  const db = new DatabaseSync(':memory:');
  createComputerTaskRequestSchema(db);
  db.prepare(
    `INSERT INTO computer_task_requests(
      id,owner_id,parent_session_id,source_input_id,native_source_id,
      native_task_id,call_id,epoch,goal,state,created_at,expires_at
    ) VALUES('req-1','owner-1','parent-1','in-1','src-1',1,'call-1',0,'Click submit','awaiting_owner',1,9999999999999)`,
  ).run();
  db.prepare(
    `INSERT INTO computer_task_native_leases(
      request_id,owner_id,parent_session_id,task_session_id,source_input_id,source_id,
      native_tool_task_id,generation_task_id,call_id,epoch,native_conversation_id,
      scope_digest,registry_version,state,created_at
    ) VALUES('req-1','owner-1','parent-1','task-1','in-1','src-1',1,2,'call-1',0,2,'${'a'.repeat(64)}','${'b'.repeat(64)}','active',1)`,
  ).run();
  bindComputerTaskRequestDatabase(db);
  return db;
}

describe('computer-task execution store', () => {
  afterEach(() => {
    bindComputerTaskRequestDatabase(null);
    delete process.env.MINICLAW_COMPUTER_TASK_MAX_MODEL_REQUESTS;
    delete process.env.MINICLAW_COMPUTER_TASK_MAX_TOOL_CALLS;
  });

  test('enforces bounded model and tool budgets and prevents replay once terminal', () => {
    const db = createFixtureDb();
    try {
      const exec = beginComputerTaskExecution({
        requestId: 'req-1',
        ownerId: 'owner-1',
        parentSessionId: 'parent-1',
        taskSessionId: 'task-1',
        maxModelRequests: 2,
        maxToolCalls: 2,
      });
      expect(exec.outcome).toBe('running');
      chargeComputerTaskModelRequest('req-1', 'owner-1');
      chargeComputerTaskModelRequest('req-1', 'owner-1');
      expect(() => chargeComputerTaskModelRequest('req-1', 'owner-1')).toThrow(
        ComputerTaskBudgetError,
      );
      const exhausted = readComputerTaskExecution(
        'owner-1',
        'parent-1',
        'req-1',
      );
      expect(exhausted?.outcome).toBe('budget_exhausted');
      expect(exhausted?.model_requests_used).toBe(2);
      expect(() =>
        beginComputerTaskExecution({
          requestId: 'req-1',
          ownerId: 'owner-1',
          parentSessionId: 'parent-1',
          taskSessionId: 'task-1',
          maxModelRequests: 2,
          maxToolCalls: 2,
        }),
      ).toThrow('already terminal');
      expect(() => chargeComputerTaskToolCall('req-1', 'owner-1')).toThrow(
        'no longer running',
      );
    } finally {
      db.close();
    }
  });

  test('tracks action dispatch and clears post-action verification until subsequent observe', () => {
    const db = createFixtureDb();
    try {
      beginComputerTaskExecution({
        requestId: 'req-1',
        ownerId: 'owner-1',
        parentSessionId: 'parent-1',
        taskSessionId: 'task-1',
        maxModelRequests: 4,
        maxToolCalls: 4,
      });
      chargeComputerTaskToolCall('req-1', 'owner-1');
      const obs1 = recordComputerTaskObservation(
        'req-1',
        'owner-1',
        'obs-1',
        'initial screen',
      );
      expect(obs1.observe_count).toBe(1);
      expect(obs1.verified_after_action).toBe(1);

      const acted = recordComputerTaskActionDispatched(
        'req-1',
        'owner-1',
        'act-1',
      );
      expect(acted.action_dispatched).toBe(1);
      expect(acted.verified_after_action).toBe(0);

      recordComputerTaskActionDenied('req-1', 'owner-1', 'act-2');
      const obs2 = recordComputerTaskObservation(
        'req-1',
        'owner-1',
        'obs-2',
        'clicked screen',
      );
      expect(obs2.observe_count).toBe(2);
      expect(obs2.action_denied).toBe(1);
      expect(obs2.verified_after_action).toBe(1);

      const settled = settleComputerTaskExecution({
        requestId: 'req-1',
        ownerId: 'owner-1',
        outcome: 'completed',
        summary: { state: 'completed', verified: true },
      });
      expect(settled.outcome).toBe('completed');
      expect(() =>
        fenceComputerTaskExecution('req-1', 'owner-1', 'stopped', 'late'),
      ).not.toThrow();
      expect(
        readComputerTaskExecution('owner-1', 'parent-1', 'req-1')?.outcome,
      ).toBe('completed');
    } finally {
      db.close();
    }
  });

  test('fences active executions as uncertain on restart and clamps budget env overrides', () => {
    const db = createFixtureDb();
    try {
      beginComputerTaskExecution({
        requestId: 'req-1',
        ownerId: 'owner-1',
        parentSessionId: 'parent-1',
        taskSessionId: 'task-1',
        maxModelRequests: 4,
        maxToolCalls: 4,
      });
      fenceComputerTaskNativeLeasesOnRestart();
      const afterRestart = readComputerTaskExecution(
        'owner-1',
        'parent-1',
        'req-1',
      );
      expect(afterRestart?.outcome).toBe('uncertain');
      expect(afterRestart?.error_code).toBe('process_restarted');

      process.env.MINICLAW_COMPUTER_TASK_MAX_MODEL_REQUESTS = '999';
      process.env.MINICLAW_COMPUTER_TASK_MAX_TOOL_CALLS = '0';
      expect(computerTaskBudgetLimits()).toEqual({
        maxModelRequests: 32,
        maxToolCalls: 12,
      });
    } finally {
      db.close();
    }
  });

  test('pauses for takeover, sanitizes reasons, requires re-observation on resume, and fences paused tasks', () => {
    const db = createFixtureDb();
    try {
      beginComputerTaskExecution({
        requestId: 'req-1',
        ownerId: 'owner-1',
        parentSessionId: 'parent-1',
        taskSessionId: 'task-1',
        resourceId: 'node-1',
        maxModelRequests: 4,
        maxToolCalls: 4,
      });
      recordComputerTaskObservation('req-1', 'owner-1', 'obs-1', 'before');

      const paused = pauseComputerTaskForTakeover({
        requestId: 'req-1',
        ownerId: 'owner-1',
        parentSessionId: 'parent-1',
        reason: 'password=my-secret-password-123',
      });
      expect(paused.transitioned).toBe(true);
      expect(paused.execution.outcome).toBe('awaiting_human_takeover');
      expect(paused.execution.takeover_epoch).toBe(1);
      expect(paused.execution.needs_reobservation).toBe(1);
      expect(paused.execution.verified_after_action).toBe(0);
      expect(paused.execution.takeover_reason).toBe('manual_takeover');

      const again = pauseComputerTaskForTakeover({
        requestId: 'req-1',
        ownerId: 'owner-1',
        parentSessionId: 'parent-1',
        reason: 'owner_takeover',
      });
      expect(again.transitioned).toBe(false);
      expect(again.execution.takeover_epoch).toBe(1);

      const resumed = resumeComputerTaskFromTakeover({
        requestId: 'req-1',
        ownerId: 'owner-1',
        parentSessionId: 'parent-1',
      });
      expect(resumed.outcome).toBe('running');
      expect(resumed.needs_reobservation).toBe(1);

      expect(() =>
        recordComputerTaskActionDispatched(
          'req-1',
          'owner-1',
          'act-before-obs',
        ),
      ).toThrow('cannot dispatch action');

      const reobserved = recordComputerTaskObservation(
        'req-1',
        'owner-1',
        'obs-2',
        'after takeover',
      );
      expect(reobserved.needs_reobservation).toBe(0);
      expect(reobserved.verified_after_action).toBe(1);

      pauseComputerTaskForTakeover({
        requestId: 'req-1',
        ownerId: 'owner-1',
        parentSessionId: 'parent-1',
        reason: 'model_takeover:login',
      });
      fenceComputerTaskNativeLeasesOnRestart();
      const restarted = readComputerTaskExecution(
        'owner-1',
        'parent-1',
        'req-1',
      );
      expect(restarted?.outcome).toBe('uncertain');
      expect(restarted?.error_code).toBe('process_restarted');
    } finally {
      db.close();
    }
  });
});
