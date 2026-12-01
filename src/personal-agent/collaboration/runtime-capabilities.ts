/**
 * Public capability advertisement, not an authorization grant. The Node path is opt-in and subject to its release gate; other runtimes
 * remain unsupported regardless of environment flags.
 */
export function collaborationRuntimeCapabilities(enabled: boolean) {
  const node = enabled ? 'opt-in' : 'disabled';
  const unsupported = 'unsupported';
  return {
    nodeDurable: {
      spawn: node,
      message: node,
      followup: node,
      final: node,
      recovery: 'pending',
      stop: 'available-for-existing-tree',
      history: node,
      release: 'pending',
    },
    coding: {
      spawn: unsupported,
      message: unsupported,
      followup: unsupported,
      final: unsupported,
      recovery: unsupported,
      stop: unsupported,
    },
    cloudDurable: {
      spawn: unsupported,
      message: unsupported,
      followup: unsupported,
      final: unsupported,
      recovery: unsupported,
      stop: unsupported,
    },
    groupBridge: unsupported,
    goalBridge: unsupported,
  } as const;
}
