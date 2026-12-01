/** Whitelist only non-secret rate-limit metadata; never persist response bodies. */
export async function readRateLimit(response) {
  const headers = {};
  for (const name of [
    'retry-after',
    'ratelimit-reset',
    'x-ratelimit-reset-requests',
    'x-ratelimit-reset-tokens',
  ]) {
    const value = response.headers.get(name);
    if (value && value.length <= 100 && /^[A-Za-z0-9, :+.-]+$/.test(value))
      headers[name] = value;
  }
  let error = null;
  const length = Number(response.headers.get('content-length') || 0);
  if (!length || length <= 8192) {
    try {
      const text = await response.clone().text();
      if (text.length <= 8192) {
        const data = JSON.parse(text);
        const safe = (v) =>
          typeof v === 'string' && /^[A-Za-z0-9_.-]{1,80}$/.test(v) ? v : null;
        error = {
          code: safe(data?.error?.code),
          type: safe(data?.error?.type),
        };
      }
    } catch {
      /* Empty/non-JSON body remains unavailable. */
    }
  }
  return { headers, error };
}
