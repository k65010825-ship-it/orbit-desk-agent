import { beforeEach, describe, expect, it } from 'vitest';
import Database from '../src/sqlite-compat.js';
import {
  bindSmartHomeDatabase,
  createSmartHomeConnectorToken,
  createSmartHomeSchema,
  revokeSmartHomeConnectorToken,
  verifySmartHomeConnectorToken,
} from '../src/smart-home/store.js';
import {
  approveSmartHomeCommand,
  createSmartHomeProvider,
  findXiaomiSmartHomeProvider,
  getSmartHomeGrant,
  listSmartHomeCommands,
  listSmartHomeDevices,
  listSmartHomeProviders,
  saveSmartHomeGrant,
  setSmartHomeDeviceState,
  syncSmartHomeProvider,
} from '../src/smart-home/service.js';

let db: InstanceType<typeof Database>;
let owner = 'owner-a';

beforeEach(() => {
  db = new Database(':memory:');
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE users (id TEXT PRIMARY KEY);
    INSERT INTO users(id) VALUES ('owner-a');
    INSERT INTO users(id) VALUES ('owner-b');
  `);
  createSmartHomeSchema(db);
  bindSmartHomeDatabase(db);
  owner = 'owner-a';
});

describe('smart home service', () => {
  it('creates a mock provider, syncs devices and controls state', async () => {
    const provider = createSmartHomeProvider(owner, {
      kind: 'mock',
      name: '模拟设备',
    });
    await syncSmartHomeProvider(owner, provider.id);
    const devices = listSmartHomeDevices(owner);
    expect(devices).toHaveLength(3);
    const light = devices.find((device) => device.name === '测试灯');
    expect(light).toBeTruthy();

    saveSmartHomeGrant({
      ownerUserId: owner,
      workspaceJid: 'web:main',
      mode: 'control',
      approvalMode: 'auto',
    });
    expect(getSmartHomeGrant(owner, 'web:main')).toBeTruthy();

    const result = await setSmartHomeDeviceState({
      ownerUserId: owner,
      workspaceJid: 'web:main',
      deviceId: light!.id,
      capability: 'power',
      value: true,
      requestId: 'request-1',
    });
    expect(result.success).toBe(true);
    expect(result.status).toBe('completed');
    expect(result.result?.state).toMatchObject({ power: true });
    expect(
      listSmartHomeDevices(owner).find((device) => device.id === light!.id)
        ?.state.power,
    ).toBe(true);
  });

  it('persists Xiaomi as an MCP-backed generic provider', () => {
    const provider = createSmartHomeProvider(owner, {
      kind: 'xiaomi',
      name: '米家',
    });
    expect(provider).toMatchObject({
      provider_type: 'mcp',
      config: {
        adapter: 'xiaomi',
        dialect: 'mijia_api',
        serverId: 'opendot-xiaomi',
      },
      connection: {
        authState: 'not_configured',
        deviceCount: 0,
        lastSyncedAt: null,
      },
    });
    expect(findXiaomiSmartHomeProvider(owner)).toMatchObject({
      id: provider.id,
      config: { adapter: 'xiaomi' },
    });
    expect(listSmartHomeProviders(owner)).toHaveLength(1);
  });

  it('creates and revokes connector tokens for a workspace', () => {
    const created = createSmartHomeConnectorToken({
      ownerUserId: owner,
      workspaceJid: 'web:main',
    });
    expect(verifySmartHomeConnectorToken(created.token)).toMatchObject({
      owner_user_id: owner,
      workspace_jid: 'web:main',
    });
    expect(verifySmartHomeConnectorToken('invalid-token')).toBeNull();
    expect(revokeSmartHomeConnectorToken(owner, created.identity.id)).toBe(
      true,
    );
    expect(verifySmartHomeConnectorToken(created.token)).toBeNull();
  });

  it('keeps owners isolated', async () => {
    const a = createSmartHomeProvider('owner-a', {
      kind: 'mock',
      name: 'A 的家',
    });
    const b = createSmartHomeProvider('owner-b', {
      kind: 'mock',
      name: 'B 的家',
    });
    await syncSmartHomeProvider('owner-a', a.id);
    await syncSmartHomeProvider('owner-b', b.id);
    expect(listSmartHomeDevices('owner-a')).toHaveLength(3);
    expect(listSmartHomeDevices('owner-b')).toHaveLength(3);
    expect(
      listSmartHomeDevices('owner-a').every(
        (device) => device.owner_user_id === 'owner-a',
      ),
    ).toBe(true);
    expect(
      listSmartHomeDevices('owner-b').every(
        (device) => device.owner_user_id === 'owner-b',
      ),
    ).toBe(true);
  });

  it('requires approval for high-risk camera control', async () => {
    const provider = createSmartHomeProvider(owner, {
      kind: 'mock',
      name: '摄像头',
      config: {
        devices: [
          {
            id: 'camera-1',
            name: '测试摄像头',
            type: 'camera',
            capabilities: ['online', 'privacy_mode'],
            state: { privacy_mode: false },
            riskLevel: 'high',
          },
        ],
      },
    });
    await syncSmartHomeProvider(owner, provider.id);
    saveSmartHomeGrant({
      ownerUserId: owner,
      workspaceJid: 'web:main',
      mode: 'control',
      approvalMode: 'auto',
    });
    const camera = listSmartHomeDevices(owner)[0]!;
    const pending = await setSmartHomeDeviceState({
      ownerUserId: owner,
      workspaceJid: 'web:main',
      deviceId: camera.id,
      capability: 'privacy_mode',
      value: true,
      requestId: 'camera-request',
    });
    expect(pending.status).toBe('pending_approval');
    expect(pending.approval_required).toBe(true);
    const approved = await approveSmartHomeCommand(
      owner,
      String(pending.command_id),
    );
    expect(approved.status).toBe('completed');
    expect(listSmartHomeCommands(owner)[0]?.status).toBe('completed');
  });

  it('replays an identical request without a second command row', async () => {
    const provider = createSmartHomeProvider(owner, {
      kind: 'mock',
      name: '幂等测试',
    });
    await syncSmartHomeProvider(owner, provider.id);
    saveSmartHomeGrant({
      ownerUserId: owner,
      workspaceJid: 'web:main',
      mode: 'control',
      approvalMode: 'auto',
    });
    const light = listSmartHomeDevices(owner).find(
      (device) => device.name === '测试灯',
    )!;
    const first = await setSmartHomeDeviceState({
      ownerUserId: owner,
      workspaceJid: 'web:main',
      deviceId: light.id,
      capability: 'brightness',
      value: 30,
      requestId: 'same-request',
    });
    const second = await setSmartHomeDeviceState({
      ownerUserId: owner,
      workspaceJid: 'web:main',
      deviceId: light.id,
      capability: 'brightness',
      value: 90,
      requestId: 'same-request',
    });
    expect(first.command_id).toBe(second.command_id);
    expect(listSmartHomeCommands(owner)).toHaveLength(1);
    expect(
      listSmartHomeDevices(owner).find((device) => device.id === light.id)
        ?.state.brightness,
    ).toBe(30);
  });
});
