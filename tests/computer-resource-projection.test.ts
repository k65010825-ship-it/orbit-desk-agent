import { beforeEach, expect, test, vi } from 'vitest';

const deps = vi.hoisted(() => ({
  require: vi.fn(),
  enabled: vi.fn(),
  config: vi.fn(),
  devices: vi.fn(),
  options: vi.fn(),
}));
vi.mock('../src/personal-agent/product-runtime-store.js', () => ({
  requireProductRuntime: deps.require,
}));
vi.mock('../src/personal-agent/device-node-settings.js', () => ({
  deviceNodesEnabled: deps.enabled,
}));
vi.mock('../src/personal-agent/computer-capability-settings.js', () => ({
  readComputerCapability: deps.config,
}));
vi.mock('../src/personal-agent/device-store.js', () => ({
  listPersonalDevices: deps.devices,
}));
vi.mock('../src/personal-agent/mcp-session-store.js', () => ({
  sessionMcpOptions: deps.options,
}));
import { readLocalComputer } from '../src/personal-agent/computer-resources/local-device.js';

beforeEach(() => {
  vi.resetAllMocks();
  deps.enabled.mockReturnValue(true);
  deps.config.mockReturnValue({ nodeId: 'node', serverId: 'server' });
  deps.devices.mockReturnValue([
    {
      id: 'node',
      revision: 3,
      state: 'active',
      online: true,
      manifest: { capability: 'mcp', servers: [{ server_id: 'server' }] },
    },
  ]);
  deps.options.mockReturnValue({
    supported: true,
    dot_id: 'dot',
    servers: [
      {
        server_id: 'server',
        tools: ['observe_window', 'act_on_window'],
        location: { kind: 'device', node_id: 'node' },
      },
    ],
  });
});
test('projection is stable, read-only, and does not imply a grant', () => {
  const projection = readLocalComputer('session', 'owner')!;
  expect(projection).toEqual(readLocalComputer('session', 'owner'));
  expect(projection.binding).toEqual({
    sessionId: 'session',
    dotId: 'dot',
    resourceId: 'node',
  });
  expect(projection.resource.capabilities).toMatchObject({
    observe: 'supported',
    act: 'supported',
    view: 'unsupported',
    control: 'unsupported',
    destroy: 'unsupported',
  });
  expect(projection.screenLease).toEqual({
    version: 1,
    resourceId: 'node',
    fencingEpoch: 0,
    view: {
      available: true,
      activeCount: 0,
      heldBySession: false,
    },
    control: {
      available: true,
      state: 'idle',
      heldBySession: false,
      holderSessionId: null,
      holderDotId: null,
      expiresAt: null,
      fenceReason: null,
    },
  });
  expect(JSON.stringify(projection)).not.toContain('server');
});
test('ownership is checked before disabled or configuration reads', () => {
  deps.require.mockImplementation(() => {
    throw new Error('denied');
  });
  expect(() => readLocalComputer('session', 'other')).toThrow('denied');
  expect(deps.enabled).not.toHaveBeenCalled();
  expect(deps.config).not.toHaveBeenCalled();
});
test('disabled and mismatched device or server fail closed', () => {
  deps.enabled.mockReturnValue(false);
  expect(readLocalComputer('session', 'owner')).toBeUndefined();
  expect(deps.devices).not.toHaveBeenCalled();
  deps.enabled.mockReturnValue(true);
  deps.options.mockReturnValue({
    supported: true,
    dot_id: 'other-dot',
    servers: [
      {
        server_id: 'server',
        location: { kind: 'device', node_id: 'different' },
      },
    ],
  });
  expect(readLocalComputer('session', 'owner')).toBeUndefined();
});
test('offline and revoked device are not presented as online', () => {
  const device = deps.devices()[0];
  device.online = false;
  const offline = readLocalComputer('session', 'owner');
  expect(offline?.resource.state).toBe('offline');
  expect(offline?.screenLease?.view.available).toBe(false);
  expect(offline?.screenLease?.control.available).toBe(false);
  device.state = 'revoked';
  const revoked = readLocalComputer('session', 'owner');
  expect(revoked?.resource.state).toBe('unavailable');
  expect(revoked?.screenLease?.view.available).toBe(false);
  expect(revoked?.screenLease?.control.available).toBe(false);
});
