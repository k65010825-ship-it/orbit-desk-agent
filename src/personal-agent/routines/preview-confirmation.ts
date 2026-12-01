import { createHmac, timingSafeEqual } from 'node:crypto';

export interface PreviewBinding {
  version: 1;
  ownerId: string;
  previewId: string;
  sessionBinding: string;
  previewDigest: string;
  issuedAt: number;
  expiresAt: number;
}
const MAX_LIFETIME_MS = 10 * 60_000;
const domain = 'opendot-routine-preview-v1\0';

function checkBinding(value: PreviewBinding): boolean {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).sort().join(',') ===
      'expiresAt,issuedAt,ownerId,previewDigest,previewId,sessionBinding,version' &&
    value.version === 1 &&
    typeof value.ownerId === 'string' &&
    value.ownerId.length > 0 &&
    value.ownerId.length <= 256 &&
    typeof value.previewId === 'string' &&
    /^[a-f0-9]{32}$/.test(value.previewId) &&
    typeof value.sessionBinding === 'string' &&
    /^[a-f0-9]{64}$/.test(value.sessionBinding) &&
    typeof value.previewDigest === 'string' &&
    /^[a-f0-9]{64}$/.test(value.previewDigest) &&
    Number.isSafeInteger(value.issuedAt) &&
    value.issuedAt >= 0 &&
    Number.isSafeInteger(value.expiresAt) &&
    value.expiresAt > value.issuedAt &&
    value.expiresAt - value.issuedAt <= MAX_LIFETIME_MS
  );
}
function signature(payload: string, secret: Uint8Array): Buffer {
  if (secret.byteLength < 32)
    throw new Error('Preview signing key unavailable');
  return createHmac('sha256', secret).update(domain).update(payload).digest();
}

/** This token binds a candidate to a live authenticated session, not to grants. */
export function signPreview(
  binding: PreviewBinding,
  secret: Uint8Array,
): string {
  if (!checkBinding(binding)) throw new Error('Invalid preview binding');
  const payload = Buffer.from(JSON.stringify(binding)).toString('base64url');
  return `${payload}.${signature(payload, secret).toString('base64url')}`;
}

function verifyBinding(
  token: string,
  expected: {
    ownerId: string;
    sessionBinding: string;
    previewDigest: string;
    now: number;
  },
  secret: Uint8Array,
  allowExpired: boolean,
  recovery = false,
): PreviewBinding {
  if (
    typeof token !== 'string' ||
    token.length > 4096 ||
    !Number.isSafeInteger(expected.now)
  )
    throw new Error('Invalid preview token');
  const parts = token.split('.');
  if (
    parts.length !== 2 ||
    !/^[A-Za-z0-9_-]+$/.test(parts[0]) ||
    !/^[A-Za-z0-9_-]+$/.test(parts[1])
  )
    throw new Error('Invalid preview token');
  const mac = Buffer.from(parts[1], 'base64url');
  const expectedMac = signature(parts[0], secret);
  if (
    Buffer.from(parts[0], 'base64url').toString('base64url') !== parts[0] ||
    mac.toString('base64url') !== parts[1] ||
    mac.length !== expectedMac.length ||
    !timingSafeEqual(mac, expectedMac)
  )
    throw new Error('Invalid preview token');
  let binding: PreviewBinding;
  try {
    binding = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  } catch {
    throw new Error('Invalid preview token');
  }
  if (
    !checkBinding(binding) ||
    binding.ownerId !== expected.ownerId ||
    (!recovery && binding.sessionBinding !== expected.sessionBinding) ||
    binding.previewDigest !== expected.previewDigest ||
    expected.now < binding.issuedAt ||
    (!allowExpired && expected.now >= binding.expiresAt)
  )
    throw new Error('Preview unavailable or expired');
  return binding;
}

/** Caller must reauthorize owner, workspace, Dot and capabilities at commit. */
export function verifyPreview(
  token: string,
  expected: {
    ownerId: string;
    sessionBinding: string;
    previewDigest: string;
    now: number;
  },
  secret: Uint8Array,
): PreviewBinding {
  return verifyBinding(token, expected, secret, false);
}

/** Identifies a previously signed preview; never use this check alone to admit work. */
export function verifyPreviewReplay(
  token: string,
  expected: {
    ownerId: string;
    sessionBinding: string;
    previewDigest: string;
    now: number;
  },
  secret: Uint8Array,
): PreviewBinding {
  return verifyBinding(token, expected, secret, true);
}

/** Owner-authorized recovery can inspect or close a preview after the original browser session expires. It never admits work. */
export function verifyPreviewRecovery(
  token: string,
  expected: { ownerId: string; previewDigest: string; now: number },
  secret: Uint8Array,
): PreviewBinding {
  return verifyBinding(
    token,
    { ...expected, sessionBinding: '' },
    secret,
    true,
    true,
  );
}
