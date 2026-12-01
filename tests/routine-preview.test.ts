import { describe, expect, test } from 'vitest';
import {
  previewRoutine,
  type RoutineDraft,
} from '../src/personal-agent/routines/routine-preview.js';
import { nextCronOccurrences } from '../src/personal-agent/routines/task-timezone.js';
import {
  signPreview,
  verifyPreview,
  verifyPreviewReplay,
  verifyPreviewRecovery,
} from '../src/personal-agent/routines/preview-confirmation.js';

const draft: RoutineDraft = {
  timezone: 'America/New_York',
  schedule: { kind: 'cron', expression: '30 2 * * *' },
  workspaceJid: 'web:fixture',
  targetDotId: 'profile',
  objective: 'Prepare report',
  completionCriteria: ['Report ready'],
  budget: { maxRuns: 3 },
  requestedPermissions: [],
  destination: { kind: 'goal-session' },
};
describe('routine candidate', () => {
  test('previews the same cron wakes through the spring daylight-saving transition', () => {
    const start = new Date('2026-03-07T12:00:00Z');
    const candidate = previewRoutine(draft, start, 'Asia/Taipei');
    expect(candidate.occurrences.map((item) => item.utc)).toEqual([
      '2026-03-08T07:30:00.000Z',
      '2026-03-09T06:30:00.000Z',
      '2026-03-10T06:30:00.000Z',
    ]);
    expect(candidate.occurrences[0].local).toContain('GMT-04:00');
    let cursor = start;
    for (const occurrence of candidate.occurrences) {
      cursor = nextCronOccurrences({
        expression: '30 2 * * *',
        taskTimezone: draft.timezone,
        legacyTimezone: 'Asia/Taipei',
        after: cursor,
        count: 1,
      })[0];
      expect(cursor.toISOString()).toBe(occurrence.utc);
    }
  });
  test('previews the same cron wakes once across the fall daylight-saving transition', () => {
    const start = new Date('2026-11-01T04:00:00Z');
    const fallDraft: RoutineDraft = {
      ...draft,
      schedule: { kind: 'cron', expression: '30 1 * * *' },
    };
    const candidate = previewRoutine(fallDraft, start, 'Asia/Taipei');
    expect(candidate.occurrences.map((item) => item.utc)).toEqual([
      '2026-11-01T05:30:00.000Z',
      '2026-11-02T06:30:00.000Z',
      '2026-11-03T06:30:00.000Z',
    ]);
    expect(candidate.occurrences[0].local).toContain('GMT-04:00');
    expect(candidate.occurrences[1].local).toContain('GMT-05:00');
    let cursor = start;
    for (const occurrence of candidate.occurrences) {
      cursor = nextCronOccurrences({
        expression: '30 1 * * *',
        taskTimezone: fallDraft.timezone,
        legacyTimezone: 'Asia/Taipei',
        after: cursor,
        count: 1,
      })[0];
      expect(cursor.toISOString()).toBe(occurrence.utc);
    }
  });
  test('binds workspace, schedule, purpose and budget, rejecting implicit grants', () => {
    const now = new Date('2026-01-01T00:00:00Z');
    const digest = previewRoutine(draft, now, 'UTC').digest;
    expect(
      previewRoutine({ ...draft, workspaceJid: 'web:other' }, now, 'UTC')
        .digest,
    ).not.toBe(digest);
    expect(
      previewRoutine({ ...draft, budget: { maxRuns: 4 } }, now, 'UTC').digest,
    ).not.toBe(digest);
    expect(() =>
      previewRoutine({ ...draft, requestedPermissions: ['host'] }, now, 'UTC'),
    ).toThrow();
    expect(() =>
      previewRoutine(
        {
          ...draft,
          schedule: { kind: 'once', instant: '2026-11-01T01:30:00' },
        },
        now,
        'UTC',
      ),
    ).toThrow();
  });
  test('preview signature binds owner, session and candidate, and expiration is only relaxed for committed replay', () => {
    const secret = Buffer.alloc(32, 1),
      binding = {
        version: 1 as const,
        ownerId: 'owner',
        previewId: 'c'.repeat(32),
        sessionBinding: 'a'.repeat(64),
        previewDigest: 'b'.repeat(64),
        issuedAt: 1000,
        expiresAt: 2000,
      };
    const token = signPreview(binding, secret);
    const expected = {
      ownerId: binding.ownerId,
      sessionBinding: binding.sessionBinding,
      previewDigest: binding.previewDigest,
      now: 1500,
    };
    expect(verifyPreview(token, expected, secret)).toEqual(binding);
    expect(() =>
      verifyPreview(token, { ...expected, ownerId: 'other' }, secret),
    ).toThrow();
    expect(() =>
      verifyPreview(token, { ...expected, now: 2000 }, secret),
    ).toThrow();
    expect(
      verifyPreviewReplay(token, { ...expected, now: 2000 }, secret),
    ).toEqual(binding);
    expect(
      verifyPreviewRecovery(
        token,
        { ownerId: 'owner', previewDigest: binding.previewDigest, now: 2000 },
        secret,
      ),
    ).toEqual(binding);
    expect(() =>
      verifyPreviewRecovery(
        token,
        { ownerId: 'other', previewDigest: binding.previewDigest, now: 2000 },
        secret,
      ),
    ).toThrow();
  });
});
