import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type {
  ProviderDevice,
  SmartHomeApprovalMode,
  SmartHomeCommand,
  SmartHomeCommandStatus,
  SmartHomeDevice,
  SmartHomeDeviceType,
  SmartHomeEvent,
  SmartHomeGrant,
  SmartHomeGrantMode,
  SmartHomeProviderKind,
  SmartHomeProviderRecord,
  SmartHomeRiskLevel,
} from './types.js';

export interface SmartHomeDatabase {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...args: unknown[]): {
      changes: number;
      lastInsertRowid?: number | bigint;
    };
    get(...args: unknown[]): unknown;
    all(...args: unknown[]): unknown[];
  };
  transaction<T>(fn: () => T): () => T;
}

let connection: SmartHomeDatabase | null = null;
const db = () => {
  if (!connection) throw new Error('Smart home storage unavailable');
  return connection;
};

export function bindSmartHomeDatabase(value: SmartHomeDatabase | null) {
  connection = value;
}

export function createSmartHomeSchema(database: SmartHomeDatabase) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS smart_home_providers (
      id TEXT PRIMARY KEY,
      owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      provider_type TEXT NOT NULL CHECK(provider_type IN ('mock','mcp','home_assistant')),
      config_json TEXT NOT NULL DEFAULT '{}',
      secret_sealed TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(owner_user_id, name)
    );
    CREATE INDEX IF NOT EXISTS idx_smart_home_providers_owner
      ON smart_home_providers(owner_user_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS smart_home_devices (
      id TEXT PRIMARY KEY,
      owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      provider_id TEXT NOT NULL REFERENCES smart_home_providers(id) ON DELETE CASCADE,
      external_id TEXT NOT NULL,
      name TEXT NOT NULL,
      room TEXT,
      device_type TEXT NOT NULL,
      capabilities_json TEXT NOT NULL DEFAULT '[]',
      state_json TEXT NOT NULL DEFAULT '{}',
      online INTEGER NOT NULL DEFAULT 1,
      risk_level TEXT NOT NULL DEFAULT 'low',
      metadata_json TEXT NOT NULL DEFAULT '{}',
      synced_at TEXT NOT NULL,
      UNIQUE(provider_id, external_id)
    );
    CREATE INDEX IF NOT EXISTS idx_smart_home_devices_owner
      ON smart_home_devices(owner_user_id, room, device_type, name);
    CREATE INDEX IF NOT EXISTS idx_smart_home_devices_provider
      ON smart_home_devices(provider_id, name);

    CREATE TABLE IF NOT EXISTS smart_home_grants (
      id TEXT PRIMARY KEY,
      owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      workspace_jid TEXT NOT NULL,
      agent_profile_id TEXT NOT NULL DEFAULT '',
      mode TEXT NOT NULL CHECK(mode IN ('read','control')),
      device_ids_json TEXT NOT NULL DEFAULT '[]',
      approval_mode TEXT NOT NULL CHECK(approval_mode IN ('auto','confirm','deny')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(owner_user_id, workspace_jid, agent_profile_id)
    );
    CREATE INDEX IF NOT EXISTS idx_smart_home_grants_owner
      ON smart_home_grants(owner_user_id, workspace_jid, updated_at DESC);

    CREATE TABLE IF NOT EXISTS smart_home_commands (
      id TEXT PRIMARY KEY,
      owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      workspace_jid TEXT NOT NULL,
      agent_profile_id TEXT NOT NULL DEFAULT '',
      device_id TEXT NOT NULL REFERENCES smart_home_devices(id) ON DELETE CASCADE,
      capability TEXT NOT NULL,
      requested_value_json TEXT NOT NULL,
      request_id TEXT NOT NULL,
      status TEXT NOT NULL,
      result_json TEXT,
      error TEXT,
      created_at TEXT NOT NULL,
      completed_at TEXT,
      UNIQUE(owner_user_id, request_id)
    );
    CREATE INDEX IF NOT EXISTS idx_smart_home_commands_owner_created
      ON smart_home_commands(owner_user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_smart_home_commands_status
      ON smart_home_commands(owner_user_id, status, created_at DESC);

    CREATE TABLE IF NOT EXISTS smart_home_events (
      id TEXT PRIMARY KEY,
      owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      device_id TEXT NOT NULL REFERENCES smart_home_devices(id) ON DELETE CASCADE,
      event_type TEXT NOT NULL,
      payload_json TEXT NOT NULL DEFAULT '{}',
      occurred_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_smart_home_events_owner_time
      ON smart_home_events(owner_user_id, occurred_at DESC);

    CREATE TABLE IF NOT EXISTS smart_home_connector_tokens (
      id TEXT PRIMARY KEY,
      owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      workspace_jid TEXT NOT NULL,
      agent_profile_id TEXT NOT NULL DEFAULT '',
      token_hash TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      last_used_at TEXT,
      revoked_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_smart_home_connector_tokens_owner
      ON smart_home_connector_tokens(owner_user_id, created_at DESC);
  `);
}

export interface SmartHomeConnectorIdentity {
  id: string;
  owner_user_id: string;
  workspace_jid: string;
  agent_profile_id: string;
}

function connectorHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function createSmartHomeConnectorToken(input: {
  ownerUserId: string;
  workspaceJid: string;
  agentProfileId?: string;
}): { token: string; identity: SmartHomeConnectorIdentity } {
  const token = randomBytes(32).toString('base64url');
  const id = randomUUID();
  const now = new Date().toISOString();
  db()
    .prepare(
      `INSERT INTO smart_home_connector_tokens
       (id, owner_user_id, workspace_jid, agent_profile_id, token_hash, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      input.ownerUserId,
      input.workspaceJid,
      input.agentProfileId ?? '',
      connectorHash(token),
      now,
    );
  return {
    token,
    identity: {
      id,
      owner_user_id: input.ownerUserId,
      workspace_jid: input.workspaceJid,
      agent_profile_id: input.agentProfileId ?? '',
    },
  };
}

export function verifySmartHomeConnectorToken(
  token: string,
): SmartHomeConnectorIdentity | null {
  if (!token || token.length > 512) return null;
  const row = db()
    .prepare(
      `SELECT id, owner_user_id, workspace_jid, agent_profile_id
       FROM smart_home_connector_tokens
       WHERE token_hash=? AND revoked_at IS NULL`,
    )
    .get(connectorHash(token)) as
    | {
        id: string;
        owner_user_id: string;
        workspace_jid: string;
        agent_profile_id: string;
      }
    | undefined;
  if (!row) return null;
  db()
    .prepare('UPDATE smart_home_connector_tokens SET last_used_at=? WHERE id=?')
    .run(new Date().toISOString(), row.id);
  return row;
}

export function revokeSmartHomeConnectorToken(
  ownerUserId: string,
  tokenId: string,
): boolean {
  return (
    db()
      .prepare(
        `UPDATE smart_home_connector_tokens
         SET revoked_at=?
         WHERE id=? AND owner_user_id=? AND revoked_at IS NULL`,
      )
      .run(new Date().toISOString(), tokenId, ownerUserId).changes > 0
  );
}

function json<T>(value: string | null | undefined, fallback: T): T {
  if (!value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function providerRow(row: Record<string, unknown>): SmartHomeProviderRecord {
  return {
    id: String(row.id),
    owner_user_id: String(row.owner_user_id),
    name: String(row.name),
    provider_type: row.provider_type as SmartHomeProviderKind,
    config: json(String(row.config_json ?? '{}'), {}),
    has_secret: Boolean(String(row.secret_sealed ?? '')),
    enabled: Boolean(row.enabled),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

function deviceRow(row: Record<string, unknown>): SmartHomeDevice {
  return {
    id: String(row.id),
    owner_user_id: String(row.owner_user_id),
    provider_id: String(row.provider_id),
    provider_type: row.provider_type as SmartHomeProviderKind,
    external_id: String(row.external_id),
    name: String(row.name),
    room: typeof row.room === 'string' ? row.room : null,
    device_type: row.device_type as SmartHomeDeviceType,
    capabilities: json(String(row.capabilities_json ?? '[]'), []),
    state: json(String(row.state_json ?? '{}'), {}),
    online: Boolean(row.online),
    risk_level: row.risk_level as SmartHomeRiskLevel,
    metadata: json(String(row.metadata_json ?? '{}'), {}),
    synced_at: String(row.synced_at),
  };
}

function grantRow(row: Record<string, unknown>): SmartHomeGrant {
  return {
    id: String(row.id),
    owner_user_id: String(row.owner_user_id),
    workspace_jid: String(row.workspace_jid),
    agent_profile_id: String(row.agent_profile_id ?? ''),
    mode: row.mode as SmartHomeGrantMode,
    device_ids: json(String(row.device_ids_json ?? '[]'), []),
    approval_mode: row.approval_mode as SmartHomeApprovalMode,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

function commandRow(row: Record<string, unknown>): SmartHomeCommand {
  return {
    id: String(row.id),
    owner_user_id: String(row.owner_user_id),
    workspace_jid: String(row.workspace_jid),
    agent_profile_id: String(row.agent_profile_id ?? ''),
    device_id: String(row.device_id),
    capability: String(row.capability),
    requested_value: json(String(row.requested_value_json ?? 'null'), null),
    request_id: String(row.request_id),
    status: row.status as SmartHomeCommandStatus,
    result: row.result_json ? json(String(row.result_json), {}) : null,
    error: typeof row.error === 'string' ? row.error : null,
    created_at: String(row.created_at),
    completed_at:
      typeof row.completed_at === 'string' ? row.completed_at : null,
  };
}

function eventRow(row: Record<string, unknown>): SmartHomeEvent {
  return {
    id: String(row.id),
    owner_user_id: String(row.owner_user_id),
    device_id: String(row.device_id),
    event_type: String(row.event_type),
    payload: json(String(row.payload_json ?? '{}'), {}),
    occurred_at: String(row.occurred_at),
    created_at: String(row.created_at),
  };
}

export function createProvider(input: {
  id?: string;
  ownerUserId: string;
  name: string;
  providerType: SmartHomeProviderKind;
  config: Record<string, unknown>;
  sealedSecret: string;
}): SmartHomeProviderRecord {
  const id = input.id ?? randomUUID();
  const now = new Date().toISOString();
  db()
    .prepare(
      `INSERT INTO smart_home_providers
       (id, owner_user_id, name, provider_type, config_json, secret_sealed, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    )
    .run(
      id,
      input.ownerUserId,
      input.name,
      input.providerType,
      JSON.stringify(input.config),
      input.sealedSecret,
      now,
      now,
    );
  return getProvider(input.ownerUserId, id)!;
}

export function listProviders(ownerUserId: string): SmartHomeProviderRecord[] {
  const rows = db()
    .prepare(
      'SELECT * FROM smart_home_providers WHERE owner_user_id=? ORDER BY created_at ASC',
    )
    .all(ownerUserId) as Record<string, unknown>[];
  return rows.map(providerRow);
}

export function getProvider(
  ownerUserId: string,
  providerId: string,
): SmartHomeProviderRecord | null {
  const row = db()
    .prepare(
      'SELECT * FROM smart_home_providers WHERE id=? AND owner_user_id=?',
    )
    .get(providerId, ownerUserId) as Record<string, unknown> | undefined;
  return row ? providerRow(row) : null;
}

export function getProviderSecretSealed(
  ownerUserId: string,
  providerId: string,
): string {
  const row = db()
    .prepare(
      'SELECT secret_sealed FROM smart_home_providers WHERE id=? AND owner_user_id=?',
    )
    .get(providerId, ownerUserId) as { secret_sealed: string } | undefined;
  return row?.secret_sealed ?? '';
}

export function deleteProvider(
  ownerUserId: string,
  providerId: string,
): boolean {
  return (
    db()
      .prepare(
        'DELETE FROM smart_home_providers WHERE id=? AND owner_user_id=?',
      )
      .run(providerId, ownerUserId).changes > 0
  );
}

export function setProviderEnabled(
  ownerUserId: string,
  providerId: string,
  enabled: boolean,
): SmartHomeProviderRecord | null {
  db()
    .prepare(
      'UPDATE smart_home_providers SET enabled=?, updated_at=? WHERE id=? AND owner_user_id=?',
    )
    .run(enabled ? 1 : 0, new Date().toISOString(), providerId, ownerUserId);
  return getProvider(ownerUserId, providerId);
}

export function replaceProviderDevices(
  ownerUserId: string,
  providerId: string,
  devices: ProviderDevice[],
): SmartHomeDevice[] {
  const now = new Date().toISOString();
  const existingRows = db()
    .prepare(
      'SELECT * FROM smart_home_devices WHERE owner_user_id=? AND provider_id=?',
    )
    .all(ownerUserId, providerId) as Record<string, unknown>[];
  const existing = new Map(
    existingRows.map((row) => [String(row.external_id), deviceRow(row)]),
  );
  const keep = new Set<string>();
  db().transaction(() => {
    for (const device of devices) {
      keep.add(device.externalId);
      const previous = existing.get(device.externalId);
      const state = device.state ?? previous?.state ?? {};
      const id = previous?.id ?? randomUUID();
      if (previous) {
        db()
          .prepare(
            `UPDATE smart_home_devices SET name=?, room=?, device_type=?, capabilities_json=?,
               state_json=?, online=?, risk_level=?, metadata_json=?, synced_at=?
             WHERE id=? AND owner_user_id=?`,
          )
          .run(
            device.name,
            device.room ?? null,
            device.deviceType,
            JSON.stringify(device.capabilities),
            JSON.stringify(state),
            device.online ? 1 : 0,
            device.riskLevel,
            JSON.stringify(device.metadata ?? {}),
            now,
            id,
            ownerUserId,
          );
      } else {
        db()
          .prepare(
            `INSERT INTO smart_home_devices
             (id, owner_user_id, provider_id, external_id, name, room, device_type,
              capabilities_json, state_json, online, risk_level, metadata_json, synced_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            id,
            ownerUserId,
            providerId,
            device.externalId,
            device.name,
            device.room ?? null,
            device.deviceType,
            JSON.stringify(device.capabilities),
            JSON.stringify(state),
            device.online ? 1 : 0,
            device.riskLevel,
            JSON.stringify(device.metadata ?? {}),
            now,
          );
      }
    }
    for (const [externalId, previous] of existing) {
      if (!keep.has(externalId)) {
        db()
          .prepare(
            'DELETE FROM smart_home_devices WHERE id=? AND owner_user_id=?',
          )
          .run(previous.id, ownerUserId);
      }
    }
  })();
  return listDevices(ownerUserId, { providerId });
}

export function listDevices(
  ownerUserId: string,
  filters: {
    providerId?: string;
    room?: string;
    type?: string;
    query?: string;
  } = {},
): SmartHomeDevice[] {
  const clauses = ['d.owner_user_id=?'];
  const args: unknown[] = [ownerUserId];
  if (filters.providerId) {
    clauses.push('d.provider_id=?');
    args.push(filters.providerId);
  }
  if (filters.room) {
    clauses.push('d.room=?');
    args.push(filters.room);
  }
  if (filters.type) {
    clauses.push('d.device_type=?');
    args.push(filters.type);
  }
  if (filters.query) {
    clauses.push('(d.name LIKE ? OR d.room LIKE ? OR d.device_type LIKE ?)');
    const term = `%${filters.query}%`;
    args.push(term, term, term);
  }
  const rows = db()
    .prepare(
      `SELECT d.*, p.provider_type AS provider_type
       FROM smart_home_devices d
       JOIN smart_home_providers p ON p.id=d.provider_id
       WHERE ${clauses.join(' AND ')}
       ORDER BY d.room ASC, d.name ASC`,
    )
    .all(...args) as Record<string, unknown>[];
  return rows.map(deviceRow);
}

export function getDevice(
  ownerUserId: string,
  deviceId: string,
): SmartHomeDevice | null {
  const row = db()
    .prepare(
      `SELECT d.*, p.provider_type AS provider_type
       FROM smart_home_devices d
       JOIN smart_home_providers p ON p.id=d.provider_id
       WHERE d.id=? AND d.owner_user_id=?`,
    )
    .get(deviceId, ownerUserId) as Record<string, unknown> | undefined;
  return row ? deviceRow(row) : null;
}

export function updateDeviceState(
  ownerUserId: string,
  deviceId: string,
  state: Record<string, unknown>,
  online: boolean,
): SmartHomeDevice | null {
  db()
    .prepare(
      'UPDATE smart_home_devices SET state_json=?, online=?, synced_at=? WHERE id=? AND owner_user_id=?',
    )
    .run(
      JSON.stringify(state),
      online ? 1 : 0,
      new Date().toISOString(),
      deviceId,
      ownerUserId,
    );
  return getDevice(ownerUserId, deviceId);
}

export function listGrants(ownerUserId: string): SmartHomeGrant[] {
  const rows = db()
    .prepare(
      'SELECT * FROM smart_home_grants WHERE owner_user_id=? ORDER BY updated_at DESC',
    )
    .all(ownerUserId) as Record<string, unknown>[];
  return rows.map(grantRow);
}

export function upsertGrant(input: {
  ownerUserId: string;
  workspaceJid: string;
  agentProfileId?: string;
  mode: SmartHomeGrantMode;
  deviceIds?: string[];
  approvalMode: SmartHomeApprovalMode;
}): SmartHomeGrant {
  const agentProfileId = input.agentProfileId ?? '';
  const existing = db()
    .prepare(
      'SELECT * FROM smart_home_grants WHERE owner_user_id=? AND workspace_jid=? AND agent_profile_id=?',
    )
    .get(input.ownerUserId, input.workspaceJid, agentProfileId) as
    | Record<string, unknown>
    | undefined;
  const now = new Date().toISOString();
  if (existing) {
    db()
      .prepare(
        `UPDATE smart_home_grants SET mode=?, device_ids_json=?, approval_mode=?, updated_at=?
         WHERE id=? AND owner_user_id=?`,
      )
      .run(
        input.mode,
        JSON.stringify(input.deviceIds ?? []),
        input.approvalMode,
        now,
        String(existing.id),
        input.ownerUserId,
      );
    return grantRow({
      ...existing,
      mode: input.mode,
      device_ids_json: JSON.stringify(input.deviceIds ?? []),
      approval_mode: input.approvalMode,
      updated_at: now,
    });
  }
  const id = randomUUID();
  db()
    .prepare(
      `INSERT INTO smart_home_grants
       (id, owner_user_id, workspace_jid, agent_profile_id, mode, device_ids_json, approval_mode, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      input.ownerUserId,
      input.workspaceJid,
      agentProfileId,
      input.mode,
      JSON.stringify(input.deviceIds ?? []),
      input.approvalMode,
      now,
      now,
    );
  return grantRow({
    id,
    owner_user_id: input.ownerUserId,
    workspace_jid: input.workspaceJid,
    agent_profile_id: agentProfileId,
    mode: input.mode,
    device_ids_json: JSON.stringify(input.deviceIds ?? []),
    approval_mode: input.approvalMode,
    created_at: now,
    updated_at: now,
  });
}

export function getGrant(
  ownerUserId: string,
  workspaceJid: string,
  agentProfileId = '',
): SmartHomeGrant | null {
  const row = db()
    .prepare(
      `SELECT * FROM smart_home_grants
       WHERE owner_user_id=? AND workspace_jid=? AND agent_profile_id IN (?, '')
       ORDER BY CASE WHEN agent_profile_id=? THEN 0 ELSE 1 END LIMIT 1`,
    )
    .get(ownerUserId, workspaceJid, agentProfileId, agentProfileId) as
    | Record<string, unknown>
    | undefined;
  return row ? grantRow(row) : null;
}

export function deleteGrant(ownerUserId: string, grantId: string): boolean {
  return (
    db()
      .prepare('DELETE FROM smart_home_grants WHERE id=? AND owner_user_id=?')
      .run(grantId, ownerUserId).changes > 0
  );
}

export function createCommand(input: {
  ownerUserId: string;
  workspaceJid: string;
  agentProfileId?: string;
  deviceId: string;
  capability: string;
  value: unknown;
  requestId: string;
  status: SmartHomeCommandStatus;
}): { command: SmartHomeCommand; replayed: boolean } {
  const existing = db()
    .prepare(
      'SELECT * FROM smart_home_commands WHERE owner_user_id=? AND request_id=?',
    )
    .get(input.ownerUserId, input.requestId) as
    | Record<string, unknown>
    | undefined;
  if (existing) return { command: commandRow(existing), replayed: true };
  const id = randomUUID();
  db()
    .prepare(
      `INSERT INTO smart_home_commands
       (id, owner_user_id, workspace_jid, agent_profile_id, device_id, capability,
        requested_value_json, request_id, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      input.ownerUserId,
      input.workspaceJid,
      input.agentProfileId ?? '',
      input.deviceId,
      input.capability,
      JSON.stringify(input.value),
      input.requestId,
      input.status,
      new Date().toISOString(),
    );
  return {
    command: getCommand(input.ownerUserId, id)!,
    replayed: false,
  };
}

export function getCommand(
  ownerUserId: string,
  commandId: string,
): SmartHomeCommand | null {
  const row = db()
    .prepare('SELECT * FROM smart_home_commands WHERE id=? AND owner_user_id=?')
    .get(commandId, ownerUserId) as Record<string, unknown> | undefined;
  return row ? commandRow(row) : null;
}

export function listCommands(
  ownerUserId: string,
  limit = 50,
): SmartHomeCommand[] {
  const rows = db()
    .prepare(
      'SELECT * FROM smart_home_commands WHERE owner_user_id=? ORDER BY created_at DESC LIMIT ?',
    )
    .all(ownerUserId, Math.min(Math.max(limit, 1), 200)) as Record<
    string,
    unknown
  >[];
  return rows.map(commandRow);
}

export function completeCommand(input: {
  ownerUserId: string;
  commandId: string;
  status: SmartHomeCommandStatus;
  result?: Record<string, unknown>;
  error?: string;
}): SmartHomeCommand | null {
  db()
    .prepare(
      `UPDATE smart_home_commands
       SET status=?, result_json=?, error=?, completed_at=?
       WHERE id=? AND owner_user_id=?`,
    )
    .run(
      input.status,
      input.result === undefined ? null : JSON.stringify(input.result),
      input.error ?? null,
      new Date().toISOString(),
      input.commandId,
      input.ownerUserId,
    );
  return getCommand(input.ownerUserId, input.commandId);
}

export function insertEvent(input: {
  ownerUserId: string;
  deviceId: string;
  eventType: string;
  payload: Record<string, unknown>;
  occurredAt: string;
}): SmartHomeEvent {
  const id = randomUUID();
  const now = new Date().toISOString();
  db()
    .prepare(
      `INSERT INTO smart_home_events
       (id, owner_user_id, device_id, event_type, payload_json, occurred_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      input.ownerUserId,
      input.deviceId,
      input.eventType,
      JSON.stringify(input.payload),
      input.occurredAt,
      now,
    );
  return eventRow({
    id,
    owner_user_id: input.ownerUserId,
    device_id: input.deviceId,
    event_type: input.eventType,
    payload_json: JSON.stringify(input.payload),
    occurred_at: input.occurredAt,
    created_at: now,
  });
}

export function listEvents(ownerUserId: string, limit = 50): SmartHomeEvent[] {
  const rows = db()
    .prepare(
      'SELECT * FROM smart_home_events WHERE owner_user_id=? ORDER BY occurred_at DESC LIMIT ?',
    )
    .all(ownerUserId, Math.min(Math.max(limit, 1), 200)) as Record<
    string,
    unknown
  >[];
  return rows.map(eventRow);
}

export function providerFingerprint(provider: SmartHomeProviderRecord): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        id: provider.id,
        owner: provider.owner_user_id,
        type: provider.provider_type,
        config: provider.config,
      }),
    )
    .digest('hex');
}
