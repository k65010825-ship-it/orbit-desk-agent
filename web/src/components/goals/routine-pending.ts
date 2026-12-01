export type Schedule =
  | { kind: 'cron'; expression: string }
  | { kind: 'interval'; milliseconds: number }
  | { kind: 'once'; instant: string };
export type Draft = {
  timezone: string;
  workspaceJid: string;
  targetDotId: string;
  objective: string;
  schedule: Schedule;
  completionCriteria: string[];
  budget: { maxRuns: number };
  requestedPermissions: string[];
  destination: { kind: 'goal-session' };
};
export type Preview = {
  referenceTime: string;
  schedulerTimezone: string;
  occurrences: { utc: string; local: string }[];
};
export type Pending = {
  draft: Draft;
  preview: Preview;
  token: string;
  requestId: string;
  previewId: string;
};

export const prefixFor = (server: string, owner: string) =>
  server && owner
    ? 'opendot:routine-confirmation:v2:' + JSON.stringify([server, owner]) + ':'
    : '';
export function readPending(
  prefix: string,
  storage: Pick<Storage, 'length' | 'key' | 'getItem'>,
): Pending[] {
  if (!prefix) throw new Error('Backend identity unavailable');
  const records: Pending[] = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (!key?.startsWith(prefix)) continue;
    const raw = storage.getItem(key);
    if (raw === null) continue;
    const item = JSON.parse(raw) as Pending;
    if (
      !item ||
      typeof item.requestId !== 'string' ||
      typeof item.previewId !== 'string' ||
      !/^[a-f0-9]{32}$/.test(item.previewId) ||
      key !== prefix + item.previewId ||
      !/^[0-9a-f-]{36}$/i.test(item.requestId) ||
      typeof item.token !== 'string' ||
      !item.token ||
      item.token.length > 4096 ||
      !item.draft ||
      typeof item.draft.objective !== 'string' ||
      typeof item.draft.workspaceJid !== 'string' ||
      typeof item.draft.targetDotId !== 'string' ||
      typeof item.draft.timezone !== 'string' ||
      !item.draft.schedule ||
      !['cron', 'interval', 'once'].includes(item.draft.schedule.kind) ||
      !Array.isArray(item.draft.completionCriteria) ||
      item.draft.completionCriteria.some(
        (value) => typeof value !== 'string',
      ) ||
      !item.draft.budget ||
      !Number.isSafeInteger(item.draft.budget.maxRuns) ||
      !Array.isArray(item.draft.requestedPermissions) ||
      item.draft.requestedPermissions.some(
        (value) => typeof value !== 'string',
      ) ||
      !item.draft.destination ||
      item.draft.destination.kind !== 'goal-session' ||
      !item.preview ||
      typeof item.preview.referenceTime !== 'string' ||
      typeof item.preview.schedulerTimezone !== 'string' ||
      !Array.isArray(item.preview.occurrences) ||
      item.preview.occurrences.length < 1 ||
      item.preview.occurrences.length > 10 ||
      item.preview.occurrences.some(
        (value) =>
          !value ||
          typeof value.utc !== 'string' ||
          typeof value.local !== 'string',
      )
    )
      throw new Error('Invalid saved preview');
    records.push(item);
  }
  return records.sort((a, b) => a.previewId.localeCompare(b.previewId));
}
