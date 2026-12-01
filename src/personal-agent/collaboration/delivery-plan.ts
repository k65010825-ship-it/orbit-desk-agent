/** Selection only. Native passive writes carry model context without starting
 * a run. Each earlier write must be confirmed placed before a later wake. */
export type DeliveryQueueItem = {
  id: string;
  sequence: number;
  kind: 'MESSAGE' | 'FOLLOWUP' | 'FINAL';
  state: 'admitted' | 'submitted' | 'uncertain' | 'consumed';
  deadline_at: number;
  nativePlaced?: boolean | number;
};
export type DeliveryPlan =
  | { action: 'none' }
  | { action: 'reconcile'; messageId: string }
  | { action: 'expire'; messageId: string }
  | { action: 'write' | 'wake'; messageId: string };

export function planMailboxDelivery(
  queue: readonly DeliveryQueueItem[],
  options: { busy: boolean; now: number; waitingChildren: boolean },
): DeliveryPlan {
  let previous = 0;
  for (const row of queue) {
    if (row.sequence <= previous)
      throw new Error('Mailbox queue is not ordered');
    previous = row.sequence;
  }
  const first = queue.find(
    (row) =>
      row.state !== 'consumed' &&
      !(row.state === 'submitted' && row.nativePlaced),
  );
  if (!first) return { action: 'none' };
  if (first.state !== 'admitted')
    return { action: 'reconcile', messageId: first.id };
  if (first.deadline_at <= options.now)
    return { action: 'expire', messageId: first.id };
  const wake =
    first.kind === 'FOLLOWUP' ||
    (first.kind === 'FINAL' && !options.busy && options.waitingChildren);
  return { action: wake ? 'wake' : 'write', messageId: first.id };
}
