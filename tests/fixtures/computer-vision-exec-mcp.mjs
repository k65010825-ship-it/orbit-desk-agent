import fs from 'node:fs';
import readline from 'node:readline';
import { PNG } from 'pngjs';

const PNG_1X1_BASE64 = PNG.sync
  .write(new PNG({ width: 1, height: 1 }))
  .toString('base64');

function readState() {
  const file = process.env.MCP_VISION_STATE;
  if (!file || !fs.existsSync(file)) return { step: 0, status: 'initial' };
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeState(state) {
  const file = process.env.MCP_VISION_STATE;
  if (file) fs.writeFileSync(file, JSON.stringify(state));
}

function appendLedger(entry) {
  const file = process.env.MCP_VISION_LEDGER;
  if (file) fs.appendFileSync(file, JSON.stringify(entry) + '\n');
}

for await (const line of readline.createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  if (request.id === undefined) continue;
  let result = {};
  if (request.method === 'initialize') {
    result = {
      protocolVersion: request.params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: 'synthetic-vision-computer', version: '1' },
    };
  } else if (request.method === 'tools/list') {
    result = {
      tools: [
        {
          name: 'observe_window',
          description: 'Observe synthetic window state and return screenshot',
          inputSchema: {
            type: 'object',
            properties: {},
            additionalProperties: false,
          },
        },
        {
          name: 'act_on_window',
          description: 'Perform an approved action on the synthetic window',
          inputSchema: {
            type: 'object',
            properties: {
              action: { type: 'string' },
              target: { type: 'string' },
            },
            required: ['action', 'target'],
            additionalProperties: false,
          },
        },
      ],
    };
  } else if (request.method === 'tools/call') {
    const name = request.params?.name;
    const args = request.params?.arguments ?? {};
    if (name === 'observe_window') {
      const state = readState();
      appendLedger({ tool: 'observe_window', state, at: Date.now() });
      result = {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ window: 'SyntheticApp', ...state }),
          },
          {
            type: 'image',
            mimeType: 'image/png',
            data: PNG_1X1_BASE64,
          },
        ],
      };
    } else if (name === 'act_on_window') {
      const current = readState();
      const next = {
        step: (current.step ?? 0) + 1,
        status: `${args.action}:${args.target}`,
      };
      writeState(next);
      appendLedger({
        tool: 'act_on_window',
        args,
        state: next,
        at: Date.now(),
      });
      result = {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ applied: true, ...next }),
          },
        ],
      };
    }
  }
  process.stdout.write(
    JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\n',
  );
}
