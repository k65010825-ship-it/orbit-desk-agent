/** Keep only request identity and a digest, never the private instruction text. */
type Pending = { id: string; digest?: string };
const key = (owner: string, parent: string, child: string, action: string) =>
  `collaboration-control:${JSON.stringify([owner, parent, child, action])}`;
export function readPendingControl(
  owner: string,
  parent: string,
  child: string,
  action: 'followup' | 'stop',
): Pending | null {
  const raw = sessionStorage.getItem(key(owner, parent, child, action));
  if (!raw) return null;
  const value = JSON.parse(raw) as Pending;
  if (
    typeof value.id !== 'string' ||
    !value.id ||
    (action === 'followup' && typeof value.digest !== 'string')
  )
    throw new Error('Invalid pending control');
  return value;
}
export function savePendingControl(
  owner: string,
  parent: string,
  child: string,
  action: 'followup' | 'stop',
  value: Pending,
) {
  sessionStorage.setItem(
    key(owner, parent, child, action),
    JSON.stringify(value),
  );
}
export function clearPendingControl(
  owner: string,
  parent: string,
  child: string,
  action: 'followup' | 'stop',
  id: string,
) {
  if (readPendingControl(owner, parent, child, action)?.id === id)
    sessionStorage.removeItem(key(owner, parent, child, action));
}
export async function controlDigest(content: string) {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(content),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}
