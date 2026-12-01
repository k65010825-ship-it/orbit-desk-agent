export type SmartHomeProviderKind = 'mock' | 'mcp' | 'home_assistant';
/** API-facing provider choice. Xiaomi is persisted as an MCP-backed provider. */
export type SmartHomeProviderInputKind = SmartHomeProviderKind | 'xiaomi';
export type SmartHomeDeviceType =
  | 'light'
  | 'switch'
  | 'climate'
  | 'fan'
  | 'cover'
  | 'camera'
  | 'sensor'
  | 'scene'
  | 'other';
export type SmartHomeRiskLevel = 'low' | 'medium' | 'high';
export type SmartHomeGrantMode = 'read' | 'control';
export type SmartHomeApprovalMode = 'auto' | 'confirm' | 'deny';
export type SmartHomeCommandStatus =
  | 'pending_approval'
  | 'executing'
  | 'completed'
  | 'failed'
  | 'uncertain'
  | 'denied';

export interface SmartHomeProviderRecord {
  id: string;
  owner_user_id: string;
  name: string;
  provider_type: SmartHomeProviderKind;
  config: Record<string, unknown>;
  has_secret: boolean;
  enabled: boolean;
  created_at: string;
  updated_at: string;
}

export interface SmartHomeDevice {
  id: string;
  owner_user_id: string;
  provider_id: string;
  provider_type: SmartHomeProviderKind;
  external_id: string;
  name: string;
  room: string | null;
  device_type: SmartHomeDeviceType;
  capabilities: string[];
  state: Record<string, unknown>;
  online: boolean;
  risk_level: SmartHomeRiskLevel;
  metadata: Record<string, unknown>;
  synced_at: string;
}

export interface SmartHomeGrant {
  id: string;
  owner_user_id: string;
  workspace_jid: string;
  agent_profile_id: string;
  mode: SmartHomeGrantMode;
  device_ids: string[];
  approval_mode: SmartHomeApprovalMode;
  created_at: string;
  updated_at: string;
}

export interface SmartHomeCommand {
  id: string;
  owner_user_id: string;
  workspace_jid: string;
  agent_profile_id: string;
  device_id: string;
  capability: string;
  requested_value: unknown;
  request_id: string;
  status: SmartHomeCommandStatus;
  result: Record<string, unknown> | null;
  error: string | null;
  created_at: string;
  completed_at: string | null;
}

export interface SmartHomeEvent {
  id: string;
  owner_user_id: string;
  device_id: string;
  event_type: string;
  payload: Record<string, unknown>;
  occurred_at: string;
  created_at: string;
}

export interface ProviderDevice {
  externalId: string;
  name: string;
  room?: string | null;
  deviceType: SmartHomeDeviceType;
  capabilities: string[];
  state?: Record<string, unknown>;
  online: boolean;
  riskLevel: SmartHomeRiskLevel;
  metadata?: Record<string, unknown>;
}

export interface ProviderCommandResult {
  success: boolean;
  status?: 'completed' | 'uncertain';
  state?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: string;
}

export interface ProviderEvent {
  externalDeviceId: string;
  eventType: string;
  payload: Record<string, unknown>;
  occurredAt: string;
}

export interface SmartHomeProvider {
  syncDevices(): Promise<ProviderDevice[]>;
  getState(device: SmartHomeDevice): Promise<Record<string, unknown>>;
  setState(
    device: SmartHomeDevice,
    capability: string,
    value: unknown,
    requestId: string,
  ): Promise<ProviderCommandResult>;
  runScene(sceneId: string, requestId: string): Promise<ProviderCommandResult>;
  getEvents(since?: string): Promise<ProviderEvent[]>;
}

export interface SmartHomeProviderInput {
  kind: SmartHomeProviderInputKind;
  name: string;
  config?: Record<string, unknown>;
  secret?: Record<string, unknown>;
}
