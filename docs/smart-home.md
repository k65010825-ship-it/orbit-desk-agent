# Smart Home

OpenDot Smart Home gives a Dot one brand-neutral interface for querying and controlling authorized devices.

## Product entry

- Desktop and mobile: **Capabilities → Smart Home**
- Workspace permission: **Capabilities → Smart Home → Workspace grant**

The Agent receives only the standalone smart-home MCP tools:

```text
home_list_devices
home_resolve_device
home_get_state
home_set_state
home_run_scene
home_get_events
```

Vendor MCPs, Home Assistant entity IDs and provider credentials are never exposed to the model.

## Standalone Smart Home MCP

The production target is a standalone Streamable HTTP MCP service:

```text
Dot / OpenDot Agent
    ↓
smart-home MCP
    ↓
home_* tools
    ↓
Smart Home Service
```

Start OpenDot and the standalone MCP together with:

```bash
npm run start:all
```

Or start the MCP service separately:

```bash
npm run smart-home:mcp
```

The service listens on `127.0.0.1:8790` by default. OpenDot uses that URL by default; override it with `SMART_HOME_MCP_URL`, or disable the managed binding with `SMART_HOME_MCP_DISABLED=true`. Its MCP endpoint is `/mcp` and its health endpoint is `/health`.

OpenDot automatically creates a hidden user-scoped MCP binding named `smart-home` when the Smart Home page is opened. The binding is filtered from the MCP management page and uses a per-user connector token. The default agent profile with `mcp.mode=inherit` receives the binding automatically.

The old built-in tools are disabled by default and can only be re-enabled for compatibility with:

```bash
MINICLAW_SMART_HOME_LEGACY_BUILTIN=true
```

## Architecture

```text
Dot / Agent
    ↓
smart-home MCP
    ↓
Smart Home Service
    ├── provider registry
    ├── device registry
    ├── workspace grants
    ├── command receipts
    ├── approvals
    └── events
         ↓
Provider adapters
    ├── MockProvider
    ├── XiaomiProvider
    ├── McpProvider
    └── HomeAssistantProvider
```

The provider abstraction keeps the Agent contract stable when a Midea or Matter provider is added. The model never receives vendor-specific tools.

## Providers

### MockProvider

Used for the first closed-loop test. It creates a test light, climate device and switch. This validates conversation control, workspace grants, approval and state readback without requiring physical hardware.

### McpProvider

References an existing user MCP server from **Capabilities → MCP**. Two dialects are supported:

- `mijia_api`: generic MIoT tools (`list_devices`, `get_device_properties`, `set_device_property`, `run_device_action`, `run_scene`)
- `xiaomi_home_mcp`: legacy adapter for `get_devices`, `get_device_status`, `control_device`
- `generic`: expects `home_list_devices`, `home_get_state`, `home_set_state`, `home_run_scene`

The MCP server and its secrets remain managed by OpenDot's MCP layer. A smart-home provider stores only the server ID, tool mapping and dialect.

### XiaomiProvider

Xiaomi is a generic MIoT adapter backed by an internal, hidden MCP server. Users add it from **Capabilities → Smart Home → Add connection → Xiaomi**. The MCP service is filtered from the normal MCP management surface and is never exposed to Dot as a directly callable tool.

Supported configuration:

```text
XIAOMI_MCP_URL              optional HTTP MCP endpoint
XIAOMI_MCP_COMMAND          optional stdio MCP command
XIAOMI_MCP_ARGS_JSON        optional JSON string array of command arguments
XIAOMI_MCP_ENV_JSON         optional JSON string object for the MCP child process
XIAOMI_MCP_AUTHORIZATION    optional Authorization header for HTTP MCP
```

The adapter uses generic MIoT tools including `list_devices`, `get_device_properties`, `set_device_property`, `run_device_action` and `run_scene`. Device types and capabilities are inferred from device/spec metadata; no camera model is hard-coded.

Login endpoints start a short-lived internal MCP session and return the Xiaomi QR URL. The session is kept alive while the UI polls login status, then closed after success or timeout.

Authorization is isolated per user at:

```text
data/xiaomi/<user-id>/auth.json
```

Use `{authFile}` inside `XIAOMI_MCP_ARGS_JSON` so every user receives a distinct path. Existing providers are reused when a Xiaomi connection is added again; this avoids duplicate provider rows and makes re-login idempotent.

The Smart Home UI exposes connection status, device count, last sync time, test connection and re-login actions. A valid account with no devices is displayed as a neutral state, not a sync failure.

### HomeAssistantProvider

Uses a Home Assistant base URL and long-lived access token. The token is sealed with OpenDot's host-private AES-GCM store and is never returned by the API. Supported domains by default:

```text
light, switch, climate, fan, cover, camera, sensor, scene
```

## Unified device and capabilities

```json
{
  "id": "internal-uuid",
  "provider": "xiaomi",
  "name": "Bedroom camera",
  "room": "Bedroom",
  "type": "camera",
  "capabilities": ["online", "snapshot", "privacy_mode"],
  "online": true,
  "risk_level": "high"
}
```

Initial capability vocabulary:

```text
power
brightness
target_temperature
fan_speed
position
privacy_mode
snapshot
ptz
motion_event
person_event
```

Only capabilities advertised by a device may be called.

## Commands and approvals

Every control call has a stable request ID. The service records:

- owner and workspace
- device and capability
- requested value
- status
- provider result
- completion time

High-risk devices and grants with `approvalMode=confirm` create a `pending_approval` command. The user approves or denies it in the Smart Home page. An uncertain provider outcome is recorded as `uncertain` and is never silently retried.

## Storage

Schema v108 adds:

```text
smart_home_providers
smart_home_devices
smart_home_grants
smart_home_commands
smart_home_events
```

All rows are owner scoped. A workspace grant controls whether a Dot in that workspace may read or control devices. Device IDs from vendors are never used as the public authorization identity.

## API

```text
GET    /api/smart-home/status
POST   /api/smart-home/xiaomi/login/start
GET    /api/smart-home/xiaomi/login/status
POST   /api/smart-home/xiaomi/test
GET    /api/smart-home/providers
POST   /api/smart-home/providers
PATCH  /api/smart-home/providers/:id
DELETE /api/smart-home/providers/:id
POST   /api/smart-home/providers/:id/sync

GET    /api/smart-home/devices
GET    /api/smart-home/devices/resolve
GET    /api/smart-home/devices/:id/state
POST   /api/smart-home/devices/:id/set
POST   /api/smart-home/scenes/:id/run

GET    /api/smart-home/grants
PUT    /api/smart-home/grants
DELETE /api/smart-home/grants/:id

GET    /api/smart-home/commands
POST   /api/smart-home/commands/:id/approve
POST   /api/smart-home/commands/:id/deny

GET    /api/smart-home/events
POST   /api/smart-home/events/collect
```

## Validation

Focused tests:

```bash
npx vitest run tests/smart-home-service.test.ts
npx vitest run tests/smart-home-xiaomi-provider.test.ts
npx vitest run tests/routes-mcp-server-isolation.test.ts
```

The suites cover mock discovery, generic MIoT normalization and property control, Xiaomi QR-login session lifecycle, hidden MCP isolation, owner isolation, high-risk approval and request idempotency.

## Current limits

- The MCP dialect is a compatibility adapter; arbitrary vendor MCPs may need a mapping extension.
- Home Assistant events currently use polling; real-time WebSocket event ingestion is not implemented.
- Camera video is not part of the text MCP contract. A snapshot/media adapter is required for video workflows.
- The workspace grant is the current authorization unit. Per-Dot profile grants can be added without changing the Agent tool contract.
- Xiaomi discovery, state reading and generic property/action control are implemented through the hidden MCP adapter. Real hardware support still depends on the device's MIoT spec and the upstream Mijia MCP.
- An authenticated Xiaomi account with zero devices is a valid state and is reported separately from authentication or network failures.
- Camera video/streaming is intentionally outside the current feature scope. A camera can be used as a connectivity smoke test without adding model-specific camera behavior.
