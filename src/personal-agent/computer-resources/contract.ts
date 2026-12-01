/** Versioned, read-only capability projection. It never conveys authority to
 * execute: each operation still needs the existing live grant and approval. */
export type ComputerCapabilityState = 'supported' | 'pending' | 'unsupported';
export type ComputerOperation =
  | 'exec'
  | 'files'
  | 'page-browser'
  | 'observe'
  | 'act'
  | 'view'
  | 'control'
  | 'checkpoint'
  | 'suspend'
  | 'destroy';
export type ComputerCapabilities = Record<
  ComputerOperation,
  ComputerCapabilityState
>;
export type ComputerResource = {
  id: string;
  kind: 'managed-docker' | 'local-device' | 'future-provider';
  state: 'online' | 'offline' | 'unavailable';
  revision: number;
  capabilities: ComputerCapabilities;
};
export type ComputerSessionBinding = {
  sessionId: string;
  dotId: string;
  resourceId: string;
};
export type ComputerScreenLeaseControlState =
  | 'idle'
  | 'active'
  | 'revoked'
  | 'expired'
  | 'uncertain';

/** Authoritative read-only screen lease summary; never includes secret lease tokens. */
export type ComputerScreenLeaseSummary = {
  version: 1;
  resourceId: string;
  fencingEpoch: number;
  view: {
    available: boolean;
    activeCount: number;
    heldBySession: boolean;
  };
  control: {
    available: boolean;
    state: ComputerScreenLeaseControlState;
    heldBySession: boolean;
    holderSessionId: string | null;
    holderDotId: string | null;
    expiresAt: number | null;
    fenceReason: string | null;
  };
};

export type ComputerReadProjection = {
  version: 1;
  resource: ComputerResource;
  binding: ComputerSessionBinding;
  screenLease?: ComputerScreenLeaseSummary;
};

/** Owner-only HTTP read contract; an active grant still requires per-call approvals. */
export type ComputerSessionReadResponse = {
  version: 1;
  computer: ComputerReadProjection | null;
  authorization: {
    state: 'active';
    observe: boolean;
    act: boolean;
    images: boolean;
    expiresAt: number;
  } | null;
  screenLease?: ComputerScreenLeaseSummary | null;
};

/** `supported` means an existing path is implemented, not that this caller is
 * allowed or that the provider is online. No credential or provider path is
 * included in the projection. */
export const LOCAL_DEVICE_CAPABILITIES: Readonly<ComputerCapabilities> =
  Object.freeze({
    exec: 'unsupported',
    files: 'unsupported',
    'page-browser': 'unsupported',
    observe: 'supported',
    act: 'supported',
    view: 'unsupported',
    control: 'unsupported',
    checkpoint: 'unsupported',
    suspend: 'unsupported',
    destroy: 'unsupported',
  });

/** Runner containers are not yet managed Computer resources. */
export const MANAGED_DOCKER_CAPABILITIES: Readonly<ComputerCapabilities> =
  Object.freeze({
    exec: 'pending',
    files: 'pending',
    'page-browser': 'unsupported',
    observe: 'unsupported',
    act: 'unsupported',
    view: 'unsupported',
    control: 'unsupported',
    checkpoint: 'pending',
    suspend: 'unsupported',
    destroy: 'pending',
  });
