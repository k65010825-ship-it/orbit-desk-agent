import { createHash } from 'node:crypto';
import { nextCronOccurrences, resolveTaskTimezone } from './task-timezone.js';

export type RoutineSchedule =
  | { kind: 'cron'; expression: string }
  | { kind: 'interval'; milliseconds: number }
  | { kind: 'once'; instant: string };

export interface RoutineDraft {
  timezone: string;
  schedule: RoutineSchedule;
  workspaceJid: string;
  targetDotId: string;
  objective: string;
  completionCriteria: string[];
  budget: { maxRuns: number };
  requestedPermissions: string[];
  destination: { kind: 'goal-session' };
}

function boundedText(value: unknown, max: number): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    Buffer.byteLength(value, 'utf8') <= max
  );
}
function exactKeys(value: unknown, keys: readonly string[]): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  const actual = Object.keys(value);
  return (
    actual.length === keys.length && actual.every((key) => keys.includes(key))
  );
}
function formatter(timezone: string) {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
      timeZoneName: 'longOffset',
    });
  } catch {
    throw new Error('Invalid time zone');
  }
}

/** Candidate only: it neither persists nor authorizes or schedules a task. */
export function previewRoutine(
  draft: RoutineDraft,
  now: Date,
  schedulerTimezone: string,
) {
  if (!Number.isFinite(now.getTime()))
    throw new Error('Invalid reference time');
  if (
    !exactKeys(draft, [
      'timezone',
      'schedule',
      'workspaceJid',
      'targetDotId',
      'objective',
      'completionCriteria',
      'budget',
      'requestedPermissions',
      'destination',
    ]) ||
    !exactKeys(draft.budget, ['maxRuns']) ||
    !exactKeys(draft.destination, ['kind'])
  )
    throw new Error('Invalid routine draft');
  if (!boundedText(draft.timezone, 128) || !boundedText(schedulerTimezone, 128))
    throw new Error('Invalid time zone');
  const display = formatter(draft.timezone);
  resolveTaskTimezone(null, schedulerTimezone);
  if (
    !boundedText(draft.workspaceJid, 256) ||
    !draft.workspaceJid.startsWith('web:') ||
    !boundedText(draft.targetDotId, 256) ||
    !boundedText(draft.objective, 8192) ||
    draft.objective !== draft.objective.trim() ||
    !Array.isArray(draft.completionCriteria) ||
    draft.completionCriteria.length < 1 ||
    draft.completionCriteria.length > 20 ||
    draft.completionCriteria.some(
      (item) => !boundedText(item, 2000) || item !== item.trim(),
    ) ||
    draft.destination.kind !== 'goal-session' ||
    !Number.isSafeInteger(draft.budget?.maxRuns) ||
    draft.budget.maxRuns < 1 ||
    draft.budget.maxRuns > 10_000 ||
    !Array.isArray(draft.requestedPermissions) ||
    draft.requestedPermissions.length !== 0
  )
    throw new Error('Invalid routine draft');

  const schedule = draft.schedule;
  let instants: Date[];
  let schedulerCompatible = true;
  if (schedule?.kind === 'cron') {
    if (!exactKeys(schedule, ['kind', 'expression']))
      throw new Error('Invalid schedule');
    if (!boundedText(schedule.expression, 256)) throw new Error('Invalid cron');
    instants = nextCronOccurrences({
      expression: schedule.expression,
      taskTimezone: draft.timezone,
      legacyTimezone: schedulerTimezone,
      after: now,
      count: 3,
    });
    // Per-task zones are persisted by the integrated Scheduler.
    schedulerCompatible = true;
  } else if (schedule?.kind === 'interval') {
    if (!exactKeys(schedule, ['kind', 'milliseconds']))
      throw new Error('Invalid schedule');
    if (
      !Number.isSafeInteger(schedule.milliseconds) ||
      schedule.milliseconds < 60_000 ||
      schedule.milliseconds > 365 * 24 * 60 * 60 * 1000
    )
      throw new Error('Invalid interval');
    instants = Array.from(
      { length: 3 },
      (_, index) =>
        new Date(now.getTime() + (index + 1) * schedule.milliseconds),
    );
    // Confirmation persists the first previewed wake as the interval anchor.
    schedulerCompatible = true;
  } else if (schedule?.kind === 'once') {
    if (!exactKeys(schedule, ['kind', 'instant']))
      throw new Error('Invalid schedule');
    if (
      typeof schedule.instant !== 'string' ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(schedule.instant)
    )
      throw new Error('Use an explicit UTC instant');
    const instant = new Date(schedule.instant);
    const canonical = schedule.instant.includes('.')
      ? schedule.instant
      : schedule.instant.replace(/Z$/, '.000Z');
    if (
      !Number.isFinite(instant.getTime()) ||
      instant.toISOString() !== canonical ||
      instant.getTime() <= now.getTime()
    )
      throw new Error('Invalid or past instant');
    instants = [instant];
  } else throw new Error('Invalid schedule');
  if (instants.some((instant) => !Number.isFinite(instant.getTime())))
    throw new Error('Schedule overflow');

  const candidate = {
    version: 1 as const,
    timezone: draft.timezone,
    schedulerTimezone,
    workspaceJid: draft.workspaceJid,
    schedule:
      schedule.kind === 'cron'
        ? { kind: schedule.kind, expression: schedule.expression }
        : schedule.kind === 'interval'
          ? { kind: schedule.kind, milliseconds: schedule.milliseconds }
          : { kind: schedule.kind, instant: schedule.instant },
    targetDotId: draft.targetDotId,
    objective: draft.objective,
    completionCriteria: [...draft.completionCriteria],
    budget: { maxRuns: draft.budget.maxRuns },
    requestedPermissions: [...draft.requestedPermissions],
    destination: { kind: draft.destination.kind },
    referenceTime: now.toISOString(),
    occurrences: instants.map((instant) => ({
      utc: instant.toISOString(),
      local: display.format(instant),
    })),
    schedulerCompatible,
  };
  // A digest can bind a later confirmation to this preview; it is not authority.
  return {
    ...candidate,
    digest: createHash('sha256')
      .update(JSON.stringify(candidate))
      .digest('hex'),
  };
}
