import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { parseStructuredResult } from '../src/personal-agent/results/schema.js';
import {
  bindResultDatabase,
  createResultSchema,
  readResult,
  writeResult,
} from '../src/personal-agent/results/store.js';

const source = {
  artifactId: 'a',
  ownerId: 'u',
  workspaceJid: 'w',
  sessionId: 's',
  goalId: 'g',
  taskId: 't',
  runId: 'r',
};
const document = {
  version: 1,
  title: 'Report',
  audience: 'private',
  components: [
    { type: 'text', text: '<script>alert(1)</script>' },
    { type: 'table', columns: ['Name', 'Count'], rows: [['x', '2']] },
    {
      type: 'chart',
      title: 'Chart',
      labels: ['x'],
      series: [{ name: 'Count', values: [2] }],
    },
  ],
};
function setup() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(
    "CREATE TABLE users(id TEXT PRIMARY KEY); CREATE TABLE product_approvals(id TEXT PRIMARY KEY); INSERT INTO users VALUES ('u'); INSERT INTO product_approvals VALUES ('a');",
  );
  createResultSchema(db);
  bindResultDatabase(db);
  return db;
}
afterEach(() => bindResultDatabase(null));
describe('structured result storage', () => {
  it('accepts data components while rejecting executable or malformed fields and oversized documents', () => {
    expect(parseStructuredResult(document)).toEqual(document);
    expect(() =>
      parseStructuredResult({ ...document, html: '<script />' }),
    ).toThrow();
    expect(() =>
      parseStructuredResult({
        ...document,
        components: [
          { type: 'attachment', label: 'x', artifactId: 'https://example.com' },
        ],
      }),
    ).toThrow();
    expect(() =>
      parseStructuredResult({
        ...document,
        components: [{ type: 'table', columns: ['x', 'y'], rows: [['x']] }],
      }),
    ).toThrow();
    expect(() =>
      parseStructuredResult({
        ...document,
        components: [
          {
            type: 'chart',
            title: 'x',
            labels: ['x'],
            series: [{ name: 'n', values: [1, 2] }],
          },
        ],
      }),
    ).toThrow();
    expect(() =>
      parseStructuredResult({
        ...document,
        components: Array.from({ length: 5 }, () => ({
          type: 'text',
          text: 'x'.repeat(15000),
        })),
      }),
    ).toThrow();
  });
  it('keeps immutable revisions, authorizes retries, and handles request and revision conflicts', () => {
    const db = setup();
    expect(readResult(source)).toBeNull();
    expect(() => readResult(source, 1)).toThrow();
    const input = {
      source,
      expectedRevision: 0,
      requestId: 'first',
      document,
      authorize: () => {},
    };
    expect(writeResult(input)).toMatchObject({ revision: 1, replayed: false });
    expect(writeResult(input)).toMatchObject({ revision: 1, replayed: true });
    expect(() =>
      writeResult({
        ...input,
        authorize: () => {
          throw new Error('revoked');
        },
      }),
    ).toThrow('revoked');
    expect(() =>
      writeResult({ ...input, document: { ...document, title: 'Changed' } }),
    ).toThrow('conflict');
    expect(
      writeResult({
        ...input,
        expectedRevision: 1,
        requestId: 'second',
        document: { ...document, title: 'Changed' },
      }),
    ).toMatchObject({ revision: 2 });
    expect(readResult(source, 1)?.document.title).toBe('Report');
    expect(readResult(source)?.document.title).toBe('Changed');
    expect(() => writeResult({ ...input, requestId: 'third' })).toThrow(
      'conflict',
    );
    expect(() =>
      db
        .prepare("UPDATE structured_result_revisions SET document_json='{}'")
        .run(),
    ).toThrow('immutable');
    expect(readResult({ ...source, ownerId: 'other' })).toBeNull();
    expect(() => readResult({ ...source, taskId: 'different' })).toThrow(
      'source changed',
    );
    db.prepare('DELETE FROM users WHERE id=?').run('u');
    expect(
      db.prepare('SELECT count(*) AS n FROM structured_result_heads').get(),
    ).toEqual({ n: 0 });
    db.close();
  });
  it('rolls back authorization failure and detects corrupt content', () => {
    const db = setup();
    const input = {
      source,
      expectedRevision: 0,
      requestId: 'one',
      document,
      authorize: () => {
        throw new Error('revoked');
      },
    };
    expect(() => writeResult(input)).toThrow('revoked');
    expect(readResult(source)).toBeNull();
    writeResult({ ...input, authorize: () => {} });
    db.exec('DROP TRIGGER structured_result_revision_immutable');
    db.prepare(
      "UPDATE structured_result_revisions SET document_json='{}'",
    ).run();
    expect(() => readResult(source)).toThrow('corrupt');
    db.close();
  });
});
