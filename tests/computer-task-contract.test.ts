import { describe, expect, it } from 'vitest';
import {
  assertSameComputerTask,
  freezeComputerTask,
} from '../src/personal-agent/computer-tasks/contract.js';

const fixture = () => ({
  version: 1,
  task_id: 'task',
  owner_id: 'owner',
  workspace_id: 'workspace',
  root_session_id: 'root',
  parent_session_id: 'parent',
  parent_input_id: 'input',
  native_source_id: 'native',
  computer_id: 'computer',
  target_scope_ref: 'window',
  goal: 'Inspect the synthetic page',
  grant_id: 'grant',
  grant_version: 1,
  cancellation_epoch: 0,
  deadline_at: 2000000000000,
  model: {
    role: 'computer_vision',
    provider_id: 'provider',
    model_id: 'vision',
    connection_id: 'connection',
    connection_revision: 'revision-1',
    configuration_fingerprint: 'a'.repeat(64),
    parameters_digest: 'b'.repeat(64),
    image_support_evidence_ref: 'probe',
  },
  budget: { max_model_requests: 3, max_tool_calls: 2 },
  context: { mode: 'none' },
});

describe('ComputerTask E1 intent contract', () => {
  it('freezes a deterministic independent intent and accepts an identical retry', () => {
    const frozen = freezeComputerTask(fixture());
    expect(freezeComputerTask(JSON.parse(frozen.json)).digest).toBe(
      frozen.digest,
    );
    expect(() =>
      assertSameComputerTask(frozen.digest, fixture()),
    ).not.toThrow();
  });
  it('fences changes to model, connection, scope, grant, epoch, deadline, budget and context', () => {
    const original = freezeComputerTask(fixture());
    const variants = [
      { model: { ...fixture().model, provider_id: 'other' } },
      { model: { ...fixture().model, connection_id: 'other' } },
      { model: { ...fixture().model, connection_revision: 'revision-2' } },
      { model: { ...fixture().model, parameters_digest: 'c'.repeat(64) } },
      { target_scope_ref: 'other' },
      { grant_version: 2 },
      { cancellation_epoch: 1 },
      { deadline_at: 2000000000001 },
      { budget: { max_model_requests: 4, max_tool_calls: 2 } },
      { context: { mode: 'summary', text: 'changed', source_ids: [] } },
      { parent_input_id: 'other' },
    ];
    for (const change of variants)
      expect(() =>
        assertSameComputerTask(original.digest, { ...fixture(), ...change }),
      ).toThrow();
  });
  it('rejects missing or malformed identity and unrecognized payloads', () => {
    for (const change of [
      { grant_id: '' },
      { grant_version: 0 },
      { cancellation_epoch: -1 },
      { budget: { max_model_requests: 0, max_tool_calls: 2 } },
      { model: { ...fixture().model, role: 'text' } },
      { model: { ...fixture().model, connection_revision: '' } },
      { model: { ...fixture().model, configuration_fingerprint: 'invalid' } },
      { screenshot: 'raw-image' },
    ])
      expect(() => freezeComputerTask({ ...fixture(), ...change })).toThrow();
    expect(() => assertSameComputerTask('invalid', fixture())).toThrow();
  });
});
