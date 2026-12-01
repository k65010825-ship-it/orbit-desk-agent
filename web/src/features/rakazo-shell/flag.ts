/** Build-time presentation opt-in. No persistence, routing or authority changes. */
export function resolveShellVariant(
  value: string | undefined,
): 'legacy' | 'rakazo' {
  return value === 'true' ? 'rakazo' : 'legacy';
}
export const SHELL_VARIANT = resolveShellVariant(
  import.meta.env.VITE_RAKAZO_SHELL,
);
