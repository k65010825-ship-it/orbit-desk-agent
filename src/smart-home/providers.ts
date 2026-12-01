import {
  McpClient,
  StdioTransport,
  StreamableHttpTransport,
  type McpTransport,
} from '@earendil-works/pi-mcp';
import { readStoredUserMcpServers } from '../mcp-utils.js';
import { openHostPrivateJson } from '../runtime-config.js';
import type {
  ProviderCommandResult,
  ProviderDevice,
  ProviderEvent,
  SmartHomeDevice,
  SmartHomeDeviceType,
  SmartHomeProvider,
  SmartHomeProviderRecord,
  SmartHomeRiskLevel,
} from './types.js';

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function asBoolean(value: unknown, fallback = false): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string')
    return ['1', 'true', 'on', 'yes'].includes(value.toLowerCase());
  return fallback;
}

function numberValue(value: unknown, fallback: number): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function inferType(name: string, model = ''): SmartHomeDeviceType {
  const text = `${name} ${model}`.toLowerCase();
  if (/(camera|摄像|监控)/.test(text)) return 'camera';
  if (/(light|lamp|灯)/.test(text)) return 'light';
  if (/(climate|air|空调|取暖|heater)/.test(text)) return 'climate';
  if (/(fan|风扇|新风)/.test(text)) return 'fan';
  if (/(curtain|cover|窗帘)/.test(text)) return 'cover';
  if (/(sensor|传感|温度|湿度)/.test(text)) return 'sensor';
  if (/(scene|场景)/.test(text)) return 'scene';
  if (/(switch|plug|插座|开关)/.test(text)) return 'switch';
  return 'other';
}

function capabilitiesForType(type: SmartHomeDeviceType): string[] {
  if (type === 'light') return ['power', 'brightness'];
  if (type === 'climate') return ['power', 'target_temperature', 'fan_speed'];
  if (type === 'fan') return ['power', 'fan_speed'];
  if (type === 'cover') return ['position'];
  // Camera support varies by model. Do not advertise snapshot/PTZ unless the
  // provider or MIoT spec explicitly exposes it.
  if (type === 'camera') return ['online'];
  if (type === 'switch') return ['power'];
  return [];
}

function riskForType(type: SmartHomeDeviceType): SmartHomeRiskLevel {
  if (type === 'camera') return 'high';
  if (type === 'climate' || type === 'cover') return 'medium';
  return 'low';
}

function mockDevices(config: Record<string, unknown>): ProviderDevice[] {
  const configured = Array.isArray(config.devices) ? config.devices : [];
  if (configured.length > 0) {
    return configured.map((entry, index) => {
      const device = asRecord(entry);
      const type = asString(device.type, 'switch') as SmartHomeDeviceType;
      return {
        externalId: asString(device.id, `mock-${index + 1}`),
        name: asString(device.name, `测试设备 ${index + 1}`),
        room: asString(device.room, '测试房间'),
        deviceType: type,
        capabilities: Array.isArray(device.capabilities)
          ? device.capabilities.filter(
              (value): value is string => typeof value === 'string',
            )
          : capabilitiesForType(type),
        state: asRecord(device.state),
        online: asBoolean(device.online, true),
        riskLevel: asString(
          device.riskLevel,
          riskForType(type),
        ) as SmartHomeRiskLevel,
        metadata: { mock: true },
      };
    });
  }
  return [
    {
      externalId: 'demo-light',
      name: '测试灯',
      room: '测试房间',
      deviceType: 'light',
      capabilities: ['power', 'brightness'],
      state: { power: false, brightness: 60 },
      online: true,
      riskLevel: 'low',
      metadata: { mock: true },
    },
    {
      externalId: 'demo-ac',
      name: '测试空调',
      room: '测试房间',
      deviceType: 'climate',
      capabilities: ['power', 'target_temperature', 'fan_speed'],
      state: { power: false, target_temperature: 26, fan_speed: 'auto' },
      online: true,
      riskLevel: 'medium',
      metadata: { mock: true },
    },
    {
      externalId: 'demo-switch',
      name: '测试开关',
      room: '测试房间',
      deviceType: 'switch',
      capabilities: ['power'],
      state: { power: false },
      online: true,
      riskLevel: 'low',
      metadata: { mock: true },
    },
  ];
}

export class MockProvider implements SmartHomeProvider {
  constructor(private readonly config: Record<string, unknown>) {}
  async syncDevices(): Promise<ProviderDevice[]> {
    return mockDevices(this.config);
  }
  async getState(device: SmartHomeDevice): Promise<Record<string, unknown>> {
    return { ...device.state };
  }
  async setState(
    device: SmartHomeDevice,
    capability: string,
    value: unknown,
  ): Promise<ProviderCommandResult> {
    if (!device.capabilities.includes(capability))
      return { success: false, error: `Device does not support ${capability}` };
    const next = { ...device.state };
    if (capability === 'power') {
      next.power = asBoolean(value);
    } else if (capability === 'brightness') {
      next.brightness = Math.min(100, Math.max(0, numberValue(value, 0)));
    } else if (capability === 'target_temperature') {
      next.target_temperature = numberValue(value, 26);
    } else if (capability === 'fan_speed') {
      next.fan_speed = String(value);
    } else if (capability === 'position') {
      next.position = Math.min(100, Math.max(0, numberValue(value, 0)));
    } else if (capability === 'privacy_mode') {
      next.privacy_mode = asBoolean(value);
    } else {
      next[capability] = value;
    }
    return { success: true, state: next, result: { simulated: true } };
  }
  async runScene(sceneId: string): Promise<ProviderCommandResult> {
    return { success: true, result: { simulated: true, sceneId } };
  }
  async getEvents(): Promise<ProviderEvent[]> {
    return [];
  }
}

type HomeAssistantState = {
  entity_id: string;
  state: string;
  attributes?: Record<string, unknown>;
  last_changed?: string;
};

export class HomeAssistantProvider implements SmartHomeProvider {
  constructor(
    private readonly config: Record<string, unknown>,
    private readonly secret: Record<string, unknown>,
  ) {}

  private endpoint(path: string): string {
    const base = asString(this.config.baseUrl).replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(base))
      throw new Error('Home Assistant URL is invalid');
    return `${base}${path}`;
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const token = asString(this.secret.accessToken || this.config.accessToken);
    if (!token) throw new Error('Home Assistant access token is missing');
    const response = await fetch(this.endpoint(path), {
      ...init,
      headers: {
        ...(init.headers ?? {}),
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok)
      throw new Error(`Home Assistant request failed (${response.status})`);
    if (response.status === 204) return {} as T;
    return (await response.json()) as T;
  }

  private domains(): Set<string> {
    const configured = Array.isArray(this.config.domains)
      ? this.config.domains.filter(
          (value): value is string => typeof value === 'string',
        )
      : [];
    return new Set(
      configured.length > 0
        ? configured
        : [
            'light',
            'switch',
            'climate',
            'fan',
            'cover',
            'camera',
            'sensor',
            'scene',
          ],
    );
  }

  async syncDevices(): Promise<ProviderDevice[]> {
    const states = await this.request<HomeAssistantState[]>('/api/states');
    const domains = this.domains();
    return states
      .filter((item) => domains.has(item.entity_id.split('.')[0] ?? ''))
      .map((item) => {
        const domain = item.entity_id.split('.')[0];
        const attributes = asRecord(item.attributes);
        const type = inferType(
          asString(attributes.friendly_name, item.entity_id),
          item.entity_id,
        );
        const mappedType: SmartHomeDeviceType =
          domain === 'scene'
            ? 'scene'
            : domain === 'camera'
              ? 'camera'
              : domain === 'climate'
                ? 'climate'
                : domain === 'fan'
                  ? 'fan'
                  : domain === 'cover'
                    ? 'cover'
                    : domain === 'light'
                      ? 'light'
                      : domain === 'switch' || domain === 'input_boolean'
                        ? 'switch'
                        : ['sensor', 'binary_sensor'].includes(domain ?? '')
                          ? 'sensor'
                          : type;
        return {
          externalId: item.entity_id,
          name: asString(attributes.friendly_name, item.entity_id),
          room: asString(attributes.area_name || attributes.area_id) || null,
          deviceType: mappedType,
          capabilities: capabilitiesForType(mappedType),
          state: {
            entity_id: item.entity_id,
            state: item.state,
            ...attributes,
          },
          online: item.state !== 'unavailable' && item.state !== 'unknown',
          riskLevel: riskForType(mappedType),
          metadata: {
            domain,
            entity_id: item.entity_id,
            last_changed: item.last_changed,
          },
        } satisfies ProviderDevice;
      });
  }

  async getState(device: SmartHomeDevice): Promise<Record<string, unknown>> {
    const state = await this.request<HomeAssistantState>(
      `/api/states/${encodeURIComponent(device.external_id)}`,
    );
    return {
      entity_id: state.entity_id,
      state: state.state,
      ...asRecord(state.attributes),
    };
  }

  private async service(
    domain: string,
    service: string,
    data: Record<string, unknown>,
  ) {
    await this.request(`/api/services/${domain}/${service}`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  async setState(
    device: SmartHomeDevice,
    capability: string,
    value: unknown,
  ): Promise<ProviderCommandResult> {
    const entityId = device.external_id;
    const domain = entityId.split('.')[0];
    const callPower = async (on: boolean) => {
      if (
        domain === 'light' ||
        domain === 'switch' ||
        domain === 'fan' ||
        domain === 'input_boolean'
      ) {
        await this.service(domain, on ? 'turn_on' : 'turn_off', {
          entity_id: entityId,
        });
      } else if (domain === 'climate') {
        await this.service('climate', on ? 'turn_on' : 'turn_off', {
          entity_id: entityId,
        });
      } else {
        throw new Error(`Power control is not supported for ${domain}`);
      }
    };
    if (capability === 'power') {
      await callPower(asBoolean(value));
    } else if (capability === 'brightness' && domain === 'light') {
      await this.service('light', 'turn_on', {
        entity_id: entityId,
        brightness_pct: Math.min(100, Math.max(0, numberValue(value, 0))),
      });
    } else if (capability === 'target_temperature' && domain === 'climate') {
      await this.service('climate', 'set_temperature', {
        entity_id: entityId,
        temperature: numberValue(value, 26),
      });
    } else if (capability === 'fan_speed' && domain === 'fan') {
      await this.service('fan', 'set_percentage', {
        entity_id: entityId,
        percentage: Math.min(100, Math.max(0, numberValue(value, 0))),
      });
    } else if (capability === 'position' && domain === 'cover') {
      await this.service('cover', 'set_cover_position', {
        entity_id: entityId,
        position: Math.min(100, Math.max(0, numberValue(value, 0))),
      });
    } else if (capability === 'privacy_mode' && domain === 'switch') {
      await callPower(asBoolean(value));
    } else {
      throw new Error(
        `Capability ${capability} is not supported by ${entityId}`,
      );
    }
    return { success: true, state: await this.getState(device) };
  }

  async runScene(sceneId: string): Promise<ProviderCommandResult> {
    await this.service('scene', 'turn_on', { entity_id: sceneId });
    return { success: true, result: { sceneId } };
  }

  async getEvents(): Promise<ProviderEvent[]> {
    return [];
  }
}

function mcpResultJson(result: unknown): unknown {
  const record = asRecord(result);
  if (record.structuredContent !== undefined) return record.structuredContent;
  const content = Array.isArray(record.content) ? record.content : [];
  const text = content
    .map((item) =>
      asRecord(item).type === 'text' ? asString(asRecord(item).text) : '',
    )
    .filter(Boolean)
    .join('\n');
  if (!text) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return { text };
  }
}

function normalizeDevices(value: unknown): ProviderDevice[] {
  const record = asRecord(value);
  const raw = Array.isArray(value)
    ? value
    : Array.isArray(record.devices)
      ? record.devices
      : Array.isArray(asRecord(record.result).devices)
        ? (asRecord(record.result).devices as unknown[])
        : [];
  return raw.map((entry, index) => {
    const device = asRecord(entry);
    const name = asString(device.name || device.dev_name, `设备 ${index + 1}`);
    const externalId = asString(
      device.id ||
        device.did ||
        device.device_id ||
        device.name ||
        device.dev_name,
      `mcp-${index + 1}`,
    );
    const specType = asString(device.spec_type || device.specType);
    const model = asString(
      device.model || device.model_name || device.spec_type || specType,
    );
    const type = (asString(device.type || device.device_type) ||
      inferType(name, model)) as SmartHomeDeviceType;
    return {
      externalId,
      name,
      room: asString(device.room || device.room_name || device.area) || null,
      deviceType: type,
      capabilities: Array.isArray(device.capabilities)
        ? device.capabilities.filter(
            (item): item is string => typeof item === 'string',
          )
        : capabilitiesForType(type),
      state: asRecord(device.state || device.status),
      online: asBoolean(
        device.online ?? device.isOnline ?? device.is_online,
        true,
      ),
      riskLevel: (asString(device.riskLevel || device.risk_level) ||
        riskForType(type)) as SmartHomeRiskLevel,
      metadata: {
        ...device,
        model,
        ...(specType ? { specType } : {}),
        source: 'mcp',
      },
    };
  });
}

export class McpProvider implements SmartHomeProvider {
  constructor(
    private readonly ownerId: string,
    private readonly config: Record<string, unknown>,
  ) {}

  private serverId(): string {
    const value = asString(this.config.serverId || this.config.server_id);
    if (!value) throw new Error('MCP server id is missing');
    return value;
  }

  private tools() {
    const configured = asRecord(this.config.tools);
    const dialect = asString(this.config.dialect, 'generic');
    const mijiaApi = dialect === 'mijia_api';
    const xiaomiHomeMcp = dialect === 'xiaomi_home_mcp';
    return {
      list: asString(
        configured.list,
        mijiaApi || xiaomiHomeMcp ? 'list_devices' : 'home_list_devices',
      ),
      get: asString(
        configured.get,
        mijiaApi
          ? 'get_device_properties'
          : xiaomiHomeMcp
            ? 'get_device_status'
            : 'home_get_state',
      ),
      set: asString(
        configured.set,
        mijiaApi
          ? 'set_device_property'
          : xiaomiHomeMcp
            ? 'control_device'
            : 'home_set_state',
      ),
      scene: asString(
        configured.scene,
        mijiaApi ? 'run_scene' : 'home_run_scene',
      ),
      events: asString(configured.events, ''),
    };
  }

  private async withClient<T>(
    fn: (client: McpClient) => Promise<T>,
  ): Promise<T> {
    const { definitions, secrets } = readStoredUserMcpServers(this.ownerId);
    const serverId = this.serverId();
    const definition = definitions.servers[serverId];
    if (!definition || !definition.enabled)
      throw new Error('MCP server is not available');
    const secret = secrets.servers[serverId];
    const client = new McpClient({
      name: 'opendot-smart-home',
      version: '1',
      capabilities: {},
      requestTimeoutMs: 20000,
    });
    let transport: McpTransport;
    if (definition.type === 'http') {
      const url = new URL(definition.url ?? '');
      transport = new StreamableHttpTransport({
        url: url.href,
        headers: secret?.headers,
        openGetStream: false,
        reconnect: { maxRetries: 0 },
        maxMessageBytes: 1024 * 1024,
      });
    } else if (definition.type === 'sse') {
      throw new Error('SSE MCP is not supported by smart home');
    } else {
      if (!definition.command) throw new Error('MCP command is missing');
      transport = new StdioTransport({
        command: definition.command,
        args: definition.args,
        cwd: process.cwd(),
        inheritEnv: false,
        env: secret?.env ?? {},
        stderr: 'pipe',
        maxMessageBytes: 1024 * 1024,
        maxStderrBytes: 4096,
        closeTimeoutMs: 1000,
      });
    }
    try {
      await client.connect(transport);
      return await fn(client);
    } finally {
      await client.close().catch(() => undefined);
    }
  }

  async syncDevices(): Promise<ProviderDevice[]> {
    const tool = this.tools().list;
    return this.withClient(async (client) => {
      const result = await client.callTool(
        tool,
        {},
        { signal: AbortSignal.timeout(20000) },
      );
      if ((result as { isError?: boolean }).isError)
        throw new Error('MCP device discovery failed');
      return normalizeDevices(mcpResultJson(result));
    });
  }

  async getState(device: SmartHomeDevice): Promise<Record<string, unknown>> {
    const tool = this.tools().get;
    return this.withClient(async (client) => {
      const dialect = asString(this.config.dialect, 'generic');
      const args =
        dialect === 'mijia_api'
          ? { did: device.external_id }
          : dialect === 'xiaomi_home_mcp'
            ? { device_name: device.name }
            : { device_id: device.external_id };
      const result = await client.callTool(tool, args, {
        signal: AbortSignal.timeout(20000),
      });
      if ((result as { isError?: boolean }).isError)
        throw new Error('MCP state read failed');
      const parsed = asRecord(mcpResultJson(result));
      if (dialect !== 'mijia_api') return parsed;
      const nested = asRecord(
        parsed.properties ?? parsed.state ?? parsed.result,
      );
      return Object.keys(nested).length > 0 ? nested : parsed;
    });
  }

  async setState(
    device: SmartHomeDevice,
    capability: string,
    value: unknown,
    _requestId: string,
  ): Promise<ProviderCommandResult> {
    const tool = this.tools().set;
    return this.withClient(async (client) => {
      const dialect = asString(this.config.dialect, 'generic');
      let method = tool;
      let args: Record<string, unknown>;
      if (dialect === 'mijia_api') {
        const actionName = asString(asRecord(this.config.actions)[capability]);
        if (actionName) {
          method = 'run_device_action';
          args = { did: device.external_id, action_name: actionName };
        } else {
          const propertyName = asString(
            asRecord(this.config.properties)[capability],
            capability === 'power'
              ? 'on'
              : capability === 'target_temperature'
                ? 'target-temperature'
                : capability === 'fan_speed'
                  ? 'fan-level'
                  : capability,
          );
          args = {
            did: device.external_id,
            prop_name: propertyName,
            value:
              typeof value === 'string'
                ? value
                : typeof value === 'boolean'
                  ? String(value)
                  : JSON.stringify(value),
          };
        }
      } else if (dialect === 'xiaomi_home_mcp') {
        let action: string;
        if (capability === 'power') action = asBoolean(value) ? 'on' : 'off';
        else if (capability === 'brightness')
          action = `brightness:${numberValue(value, 0)}`;
        else if (capability === 'target_temperature')
          action = `target_temp:${numberValue(value, 26)}`;
        else if (capability === 'fan_speed')
          action = `fan_speed:${String(value)}`;
        else if (capability === 'privacy_mode')
          action = asBoolean(value) ? 'privacy_on' : 'privacy_off';
        else action = `${capability}:${String(value)}`;
        args = { device_name: device.name, action };
      } else {
        args = { device_id: device.external_id, capability, value };
      }
      const result = await client.callTool(method, args, {
        signal: AbortSignal.timeout(20000),
      });
      if ((result as { isError?: boolean }).isError) {
        return { success: false, error: 'MCP control failed' };
      }
      const parsed = asRecord(mcpResultJson(result));
      const providerState = asRecord(
        parsed.state ?? parsed.properties ?? parsed.result,
      );
      const state: Record<string, unknown> =
        Object.keys(providerState).length > 0
          ? providerState
          : { ...device.state, [capability]: value };
      return {
        success: true,
        state,
        result: parsed,
      };
    });
  }

  async runScene(sceneId: string): Promise<ProviderCommandResult> {
    const tool = this.tools().scene;
    if (!tool) throw new Error('MCP scene tool is not configured');
    const dialect = asString(this.config.dialect, 'generic');
    return this.withClient(async (client) => {
      const result = await client.callTool(
        tool,
        dialect === 'mijia_api'
          ? { scene_id_or_name: sceneId }
          : { scene_id: sceneId },
        { signal: AbortSignal.timeout(20000) },
      );
      if ((result as { isError?: boolean }).isError)
        return { success: false, error: 'MCP scene execution failed' };
      return { success: true, result: asRecord(mcpResultJson(result)) };
    });
  }

  async getEvents(since?: string): Promise<ProviderEvent[]> {
    const tool = this.tools().events;
    if (!tool) return [];
    return this.withClient(async (client) => {
      const result = await client.callTool(tool, since ? { since } : {}, {
        signal: AbortSignal.timeout(20000),
      });
      const parsed = mcpResultJson(result);
      const record = asRecord(parsed);
      const events = Array.isArray(parsed)
        ? parsed
        : Array.isArray(record.events)
          ? record.events
          : [];
      return events.flatMap((entry) => {
        const event = asRecord(entry);
        const externalDeviceId = asString(
          event.device_id || event.did || event.device,
        );
        if (!externalDeviceId) return [];
        return [
          {
            externalDeviceId,
            eventType: asString(event.type || event.event_type, 'event'),
            payload: asRecord(event.payload || event.data),
            occurredAt: asString(
              event.occurred_at || event.time,
              new Date().toISOString(),
            ),
          },
        ];
      });
    });
  }
}

/** Xiaomi is a specialization of the MCP-backed provider. The persisted
 * transport remains `mcp`; `adapter: xiaomi` selects this generic MIoT path. */
export class XiaomiProvider extends McpProvider {
  constructor(ownerId: string, config: Record<string, unknown>) {
    super(ownerId, {
      serverId: 'opendot-xiaomi',
      ...config,
      dialect: 'mijia_api',
      adapter: 'xiaomi',
    });
  }
}

export function providerSecret(
  provider: SmartHomeProviderRecord,
  sealed: string,
): Record<string, unknown> {
  if (!sealed) return {};
  try {
    return asRecord(
      openHostPrivateJson(
        {
          ownerId: provider.owner_user_id,
          recordId: provider.id,
          purpose: 'smart_home.provider.credentials',
        },
        sealed,
      ),
    );
  } catch {
    return {};
  }
}
