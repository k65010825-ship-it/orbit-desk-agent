import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, test, vi } from 'vitest';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaomi-provider-'));
const owner = 'xiaomi-owner';

vi.mock('../src/config.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/config.js')>();
  return { ...real, DATA_DIR: root };
});

const { XiaomiProvider } = await import('../src/smart-home/providers.js');
const { startXiaomiLogin, getXiaomiLoginStatus, testXiaomiConnection } =
  await import('../src/smart-home/xiaomi-login.js');

afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

function writeMcpFixture() {
  const dir = path.join(root, 'mcp-servers', owner);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'servers.json'),
    JSON.stringify({
      servers: {
        'opendot-xiaomi': {
          enabled: true,
          command: process.execPath,
          args: [path.resolve('tests/fixtures/xiaomi-mcp-server.mjs')],
          managedBy: 'xiaomi',
        },
      },
    }),
  );
  fs.writeFileSync(
    path.join(dir, 'secrets.json'),
    JSON.stringify({ servers: {} }),
  );
}

describe('XiaomiProvider', () => {
  test('normalizes Xiaomi devices and supports generic property control', async () => {
    writeMcpFixture();
    const provider = new XiaomiProvider(owner, {
      serverId: 'opendot-xiaomi',
      properties: { power: 'on' },
    });

    const devices = await provider.syncDevices();
    expect(devices).toHaveLength(2);
    const camera = devices.find((device) => device.name === '客厅摄像头');
    expect(camera).toMatchObject({
      externalId: 'camera-did-1',
      room: '客厅',
      deviceType: 'camera',
      online: true,
      capabilities: ['online'],
      metadata: {
        specType: 'urn:miot-spec-v2:device:camera:0000A01A:test:1',
      },
    });

    const light = devices.find((device) => device.name === '测试灯');
    expect(light).toMatchObject({
      externalId: 'light-did-1',
      deviceType: 'light',
      capabilities: ['power', 'brightness'],
    });
    expect(
      await provider.getState({
        ...light!,
        capabilities: light!.capabilities,
        owner_user_id: owner,
        provider_id: 'provider',
        provider_type: 'mcp',
        risk_level: 'low',
        synced_at: new Date().toISOString(),
      }),
    ).toMatchObject({ online: true, privacy_mode: false });

    const result = await provider.setState(
      {
        ...light!,
        id: 'device-light',
        owner_user_id: owner,
        provider_id: 'provider',
        provider_type: 'mcp',
        risk_level: 'low',
        synced_at: new Date().toISOString(),
      },
      'power',
      true,
      'request-1',
    );
    expect(result).toMatchObject({
      success: true,
      state: { on: true },
    });
  }, 30000);

  test('starts and completes the hidden upstream login flow', async () => {
    process.env.XIAOMI_MCP_COMMAND = process.execPath;
    process.env.XIAOMI_MCP_ARGS_JSON = JSON.stringify([
      path.resolve('tests/fixtures/xiaomi-mcp-server.mjs'),
      'mcp',
      '-p',
      '{authFile}',
    ]);
    try {
      const started = await startXiaomiLogin(owner);
      expect(started).toMatchObject({
        status: 'pending',
        qrUrl: 'https://account.xiaomi.com/pass/qr/login?ticket=test-ticket',
      });
      const completed = await getXiaomiLoginStatus(owner);
      expect(completed).toMatchObject({
        status: 'success',
        message: '登录成功',
      });
      const { loadUserMcpServers, readStoredUserMcpServers } =
        await import('../src/mcp-utils.js');
      expect(loadUserMcpServers(owner)).toEqual({});
      const stored =
        readStoredUserMcpServers(owner).definitions.servers['opendot-xiaomi'];
      expect(stored).toMatchObject({
        command: process.execPath,
        managedBy: 'xiaomi',
      });
      expect(stored?.args).toContain(
        path.join(root, 'xiaomi', owner, 'auth.json'),
      );
      expect(await testXiaomiConnection(owner)).toMatchObject({
        status: 'connected_with_devices',
        connected: true,
        homeCount: 1,
        deviceCount: 2,
      });

      const { ensureXiaomiMcpBinding } =
        await import('../src/smart-home/xiaomi-binding.js');
      await ensureXiaomiMcpBinding('xiaomi-owner-b');
      const secondArgs =
        readStoredUserMcpServers('xiaomi-owner-b').definitions.servers[
          'opendot-xiaomi'
        ]?.args;
      expect(secondArgs).toContain(
        path.join(root, 'xiaomi', 'xiaomi-owner-b', 'auth.json'),
      );
      expect(secondArgs).not.toEqual(stored?.args);
    } finally {
      delete process.env.XIAOMI_MCP_COMMAND;
      delete process.env.XIAOMI_MCP_ARGS_JSON;
    }
  }, 30000);
});
