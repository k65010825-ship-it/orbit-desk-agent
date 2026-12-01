import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, test } from 'vitest';
import {
  createComputerTaskIntentSchema,
  reserveComputerTaskIntent,
  stopComputerTaskIntent,
} from '../src/personal-agent/computer-tasks/intent-store.js';

const directory = fs.mkdtempSync(
  path.join(os.tmpdir(), 'computer-task-intent-'),
);
const filename = path.join(directory, 'tasks.db');
const intent = () => ({
  version: 1,
  task_id: 'task',
  owner_id: 'owner',
  workspace_id: 'workspace',
  root_session_id: 'root',
  parent_session_id: 'parent',
  parent_input_id: 'input',
  native_source_id: 'native',
  computer_id: 'computer',
  target_scope_ref: 'scope',
  goal: 'inspect',
  grant_id: 'grant',
  grant_version: 1,
  cancellation_epoch: 0,
  deadline_at: 1000,
  model: {
    role: 'computer_vision',
    provider_id: 'provider',
    model_id: 'vision',
    connection_id: 'connection',
    connection_revision: 'revision',
    configuration_fingerprint: 'a'.repeat(64),
    parameters_digest: 'b'.repeat(64),
    image_support_evidence_ref: 'probe',
  },
  budget: { max_model_requests: 3, max_tool_calls: 2 },
  context: { mode: 'none' },
});
afterEach(() => {
  for (const entry of fs.readdirSync(directory))
    fs.rmSync(path.join(directory, entry), { force: true });
});

test('receipt survives a SQLite reopen and exact retry does not duplicate it', () => {
  let db = new DatabaseSync(filename);
  createComputerTaskIntentSchema(db);
  const first = reserveComputerTaskIntent(
    db,
    'owner',
    'request',
    intent(),
    100,
  );
  expect(first.state).toBe('awaiting_consent');
  db.close();
  db = new DatabaseSync(filename);
  expect(
    reserveComputerTaskIntent(db, 'owner', 'request', intent(), 200),
  ).toEqual(first);
  expect(
    db.prepare('SELECT count(*) AS count FROM computer_task_intents').get(),
  ).toEqual({ count: 1 });
  db.close();
});

test('different intent, identity and expired requests do not create additional receipts', () => {
  const db = new DatabaseSync(filename);
  createComputerTaskIntentSchema(db);
  reserveComputerTaskIntent(db, 'owner', 'request', intent(), 100);
  expect(() =>
    reserveComputerTaskIntent(
      db,
      'owner',
      'request',
      { ...intent(), target_scope_ref: 'other' },
      101,
    ),
  ).toThrow('conflict');
  expect(() =>
    reserveComputerTaskIntent(db, 'other', 'request', intent(), 101),
  ).toThrow();
  expect(() =>
    reserveComputerTaskIntent(
      db,
      'owner',
      'expired',
      { ...intent(), task_id: 'expired' },
      1000,
    ),
  ).toThrow('expired');
  expect(() => stopComputerTaskIntent(db, 'other', 'task')).toThrow();
  expect(() =>
    stopComputerTaskIntent(db, 'owner', 'task', 'wrong-parent'),
  ).toThrow();
  expect(
    db.prepare('SELECT count(*) AS count FROM computer_task_intents').get(),
  ).toEqual({ count: 1 });
  db.close();
});

test('stop is durable, idempotent and cannot be reversed by retry or direct SQL', () => {
  let db = new DatabaseSync(filename);
  createComputerTaskIntentSchema(db);
  reserveComputerTaskIntent(db, 'owner', 'request', intent(), 100);
  const stopped = stopComputerTaskIntent(db, 'owner', 'task');
  expect(stopped).toMatchObject({ state: 'stopped', revision: 2 });
  expect(stopComputerTaskIntent(db, 'owner', 'task')).toEqual(stopped);
  expect(
    reserveComputerTaskIntent(db, 'owner', 'request', intent(), 101),
  ).toEqual(stopped);
  expect(() =>
    db.exec(
      "UPDATE computer_task_intents SET state='awaiting_consent' WHERE task_id='task'",
    ),
  ).toThrow();
  expect(() =>
    db.exec(
      "UPDATE computer_task_intents SET intent_digest='changed' WHERE task_id='task'",
    ),
  ).toThrow();
  db.close();
  db = new DatabaseSync(filename);
  expect(stopComputerTaskIntent(db, 'owner', 'task')).toEqual(stopped);
  db.close();
});

test('concurrent database ownership cannot produce duplicate reservations', () => {
  const first = new DatabaseSync(filename);
  createComputerTaskIntentSchema(first);
  const second = new DatabaseSync(filename);
  first.exec('BEGIN IMMEDIATE');
  expect(() =>
    reserveComputerTaskIntent(second, 'owner', 'request', intent(), 100),
  ).toThrow();
  first.exec('ROLLBACK');
  const receipt = reserveComputerTaskIntent(
    second,
    'owner',
    'request',
    intent(),
    100,
  );
  expect(
    reserveComputerTaskIntent(first, 'owner', 'request', intent(), 101),
  ).toEqual(receipt);
  expect(
    first.prepare('SELECT count(*) AS count FROM computer_task_intents').get(),
  ).toEqual({ count: 1 });
  first.close();
  second.close();
});
