import { describe, expect, it } from 'vitest';
import {
  freezeImageConsentRequest,
  matchImageConsentResponse,
} from '../src/personal-agent/computer-tasks/image-consent.js';

const request = () => ({
  version: 1,
  request_id: 'request',
  owner_id: 'owner',
  task_id: 'task',
  task_digest: 'a'.repeat(64),
  expires_at: 1000,
  purpose: 'send_authorized_computer_images_to_frozen_model',
});
const reply = () => ({
  request_digest: freezeImageConsentRequest(request()).digest,
  owner_id: 'owner',
  decision: 'allow',
});

describe('proposed image consent envelope', () => {
  it('matches only the exact owner, request and explicit decision', () => {
    expect(matchImageConsentResponse(request(), reply(), 999)).toBe('allow');
    expect(
      matchImageConsentResponse(
        request(),
        { ...reply(), decision: 'deny' },
        999,
      ),
    ).toBe('deny');
    expect(() =>
      matchImageConsentResponse(
        request(),
        { ...reply(), owner_id: 'other' },
        999,
      ),
    ).toThrow();
    expect(() =>
      matchImageConsentResponse(
        { ...request(), task_digest: 'b'.repeat(64) },
        reply(),
        999,
      ),
    ).toThrow();
    expect(() =>
      matchImageConsentResponse(
        { ...request(), request_id: 'other' },
        reply(),
        999,
      ),
    ).toThrow();
  });
  it('rejects expiry, invalid time, implicit decisions and embedded image data', () => {
    for (const now of [1000, 1001, -1, NaN])
      expect(() =>
        matchImageConsentResponse(request(), reply(), now),
      ).toThrow();
    expect(() =>
      matchImageConsentResponse(request(), { ...reply(), decision: true }, 1),
    ).toThrow();
    expect(() =>
      freezeImageConsentRequest({ ...request(), screenshot: 'image' }),
    ).toThrow();
  });
});
