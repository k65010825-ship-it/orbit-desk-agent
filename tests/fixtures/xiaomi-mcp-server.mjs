import fs from 'node:fs';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const authIndex = process.argv.indexOf('-p');
const authPath = authIndex >= 0 ? process.argv[authIndex + 1] : null;
const server = new McpServer({ name: 'xiaomi-mcp-fixture', version: '1.0.0' });

function json(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value) }] };
}

server.registerTool(
  'list_homes',
  {
    title: 'List Xiaomi homes',
    inputSchema: {},
  },
  async () =>
    json({ result: JSON.stringify([{ id: 'home-1', name: '测试家庭' }]) }),
);

server.registerTool(
  'list_devices',
  {
    title: 'List Xiaomi devices',
    inputSchema: {},
  },
  async () =>
    json({
      devices: [
        {
          did: 'camera-did-1',
          name: '客厅摄像头',
          model: 'chuangmi.camera.test',
          spec_type: 'urn:miot-spec-v2:device:camera:0000A01A:test:1',
          room_name: '客厅',
          isOnline: true,
        },
        {
          did: 'light-did-1',
          name: '测试灯',
          model: 'yeelink.light.test',
          spec_type: 'urn:miot-spec-v2:device:light:0000A001:test:1',
          room_name: '测试房间',
          isOnline: true,
        },
      ],
    }),
);

server.registerTool(
  'get_device_properties',
  {
    title: 'Get Xiaomi device properties',
    inputSchema: {
      did: z.string().optional(),
      dev_name: z.string().optional(),
    },
  },
  async ({ did }) =>
    json({
      properties: {
        online: true,
        privacy_mode: false,
        did,
      },
    }),
);

server.registerTool(
  'set_device_property',
  {
    title: 'Set Xiaomi device property',
    inputSchema: {
      did: z.string().optional(),
      dev_name: z.string().optional(),
      prop_name: z.string(),
      value: z.string(),
    },
  },
  async ({ prop_name, value }) =>
    json({
      state: {
        [prop_name]:
          value === 'true' ? true : value === 'false' ? false : value,
      },
      result: { prop_name, value },
    }),
);

server.registerTool(
  'run_device_action',
  {
    title: 'Run Xiaomi device action',
    inputSchema: {
      did: z.string().optional(),
      dev_name: z.string().optional(),
      action_name: z.string(),
    },
  },
  async ({ action_name }) => json({ state: { last_action: action_name } }),
);

server.registerTool(
  'login',
  {
    title: 'Start Xiaomi login',
    inputSchema: {},
  },
  async () =>
    json({
      result:
        '二维码已生成，请扫码。二维码图片链接: https://account.xiaomi.com/pass/qr/login?ticket=test-ticket',
    }),
);

server.registerTool(
  'login_status',
  {
    title: 'Check Xiaomi login',
    inputSchema: {},
  },
  async () => {
    if (authPath) {
      fs.mkdirSync(path.dirname(authPath), { recursive: true });
      fs.writeFileSync(authPath, JSON.stringify({ fixture: true }));
    }
    return json({ result: '登录成功' });
  },
);

server.registerTool(
  'run_scene',
  {
    title: 'Run Xiaomi scene',
    inputSchema: { scene_id_or_name: z.string() },
  },
  async ({ scene_id_or_name }) =>
    json({ scene: scene_id_or_name, completed: true }),
);

await server.connect(new StdioServerTransport());
