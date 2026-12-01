import readline from 'node:readline';
for await (const line of readline.createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  if (request.id === undefined) continue;
  let result = {};
  if (request.method === 'initialize')
    result = {
      protocolVersion: request.params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: 'synthetic-computer', version: '1' },
    };
  if (request.method === 'tools/list')
    result = {
      tools: [
        {
          name: 'observe_window',
          description: 'synthetic fixture',
          inputSchema: {
            type: 'object',
            properties: {},
            additionalProperties: false,
          },
        },
      ],
    };
  if (request.method === 'tools/call')
    result = { content: [{ type: 'text', text: 'synthetic observation' }] };
  process.stdout.write(
    JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\n',
  );
}
