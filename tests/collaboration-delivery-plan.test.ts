import { expect, test } from 'vitest';
import {
  planMailboxDelivery,
  type DeliveryQueueItem,
} from '../src/personal-agent/collaboration/delivery-plan.js';
const item = (
  sequence: number,
  kind: DeliveryQueueItem['kind'],
  state: DeliveryQueueItem['state'] = 'admitted',
  deadline_at = 100,
): DeliveryQueueItem => ({
  id: String(sequence),
  sequence,
  kind,
  state,
  deadline_at,
});
const idle = { busy: false, waitingChildren: false, now: 1 };
test('writes passive messages without wake before a subsequent followup', () => {
  const messages = [item(1, 'MESSAGE'), item(2, 'FOLLOWUP')];
  expect(planMailboxDelivery(messages, idle)).toEqual({
    action: 'write',
    messageId: '1',
  });
  expect(
    planMailboxDelivery([item(1, 'MESSAGE', 'submitted'), messages[1]], idle),
  ).toEqual({ action: 'reconcile', messageId: '1' });
  expect(
    planMailboxDelivery(
      [{ ...item(1, 'MESSAGE', 'submitted'), nativePlaced: true }, messages[1]],
      idle,
    ),
  ).toEqual({ action: 'wake', messageId: '2' });
});
test('uncertain native submissions fence later entries', () => {
  expect(
    planMailboxDelivery(
      [item(1, 'MESSAGE', 'uncertain'), item(2, 'FOLLOWUP')],
      idle,
    ),
  ).toEqual({ action: 'reconcile', messageId: '1' });
});
test('only a subscribed idle final wakes; expired head is handled first', () => {
  expect(planMailboxDelivery([item(1, 'FINAL')], idle)).toEqual({
    action: 'write',
    messageId: '1',
  });
  expect(
    planMailboxDelivery([item(1, 'FINAL')], { ...idle, waitingChildren: true }),
  ).toEqual({ action: 'wake', messageId: '1' });
  expect(
    planMailboxDelivery([item(1, 'FINAL')], {
      ...idle,
      busy: true,
      waitingChildren: true,
    }),
  ).toEqual({ action: 'write', messageId: '1' });
  expect(
    planMailboxDelivery(
      [item(1, 'MESSAGE', 'admitted', 1), item(2, 'FOLLOWUP')],
      idle,
    ),
  ).toEqual({ action: 'expire', messageId: '1' });
  expect(() =>
    planMailboxDelivery([item(2, 'MESSAGE'), item(1, 'FOLLOWUP')], idle),
  ).toThrow('not ordered');
});
