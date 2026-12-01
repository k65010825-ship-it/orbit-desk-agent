import { CronExpressionParser } from 'cron-parser';

/** A null task zone preserves the existing deployment-wide Scheduler zone. */
export function resolveTaskTimezone(
  taskTimezone: string | null,
  legacyTimezone: string,
): string {
  const timezone = taskTimezone ?? legacyTimezone;
  if (
    typeof timezone !== 'string' ||
    !timezone ||
    Buffer.byteLength(timezone, 'utf8') > 128
  )
    throw new Error('Invalid time zone');
  try {
    new Intl.DateTimeFormat('en', { timeZone: timezone }).format(new Date(0));
  } catch {
    throw new Error('Invalid time zone');
  }
  return timezone;
}

/** Both preview and a future Scheduler integration must call the same function. */
export function nextCronOccurrences(input: {
  expression: string;
  taskTimezone: string | null;
  legacyTimezone: string;
  after: Date;
  count: number;
}): Date[] {
  if (
    typeof input.expression !== 'string' ||
    !input.expression.trim() ||
    Buffer.byteLength(input.expression, 'utf8') > 256 ||
    !Number.isFinite(input.after.getTime()) ||
    !Number.isSafeInteger(input.count) ||
    input.count < 1 ||
    input.count > 10
  )
    throw new Error('Invalid cron request');
  const timezone = resolveTaskTimezone(
    input.taskTimezone,
    input.legacyTimezone,
  );
  const parser = CronExpressionParser.parse(input.expression, {
    currentDate: input.after,
    tz: timezone,
  });
  if (parser.fields.second.values.length !== 1)
    throw new Error('Frequency below one minute');
  return Array.from({ length: input.count }, () => parser.next().toDate());
}
