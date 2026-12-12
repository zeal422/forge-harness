// Fake MCP server for tests: speaks newline-delimited JSON-RPC 2.0 over
// stdio exactly like a real stdio MCP transport. Exposes two tools (echo,
// boom) and refuses any other server->client request.
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  const reply = (result) => {
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result })}\n`);
  };
  if (message.method === 'initialize') {
    reply({
      protocolVersion: '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'fake-mcp', version: '0.0.1' },
    });
    // Something on stderr so clients can surface diagnostics.
    process.stderr.write('fake-mcp: initialized\n');
    // A malformed line the client must skip without dying.
    process.stdout.write('this is not json at all\n');
    // A notification (no id) the client must ignore.
    process.stdout.write(
      `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress' })}\n`,
    );
    // A response carrying a string id the client never sent: ignored.
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'mystery', result: {} })}\n`);
    // Also fire a server->client request the client must politely refuse.
    process.stdout.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 9001, method: 'sampling/createMessage', params: {} })}\n`,
    );
  } else if (message.method === 'tools/list') {
    reply({
      tools: [
        {
          name: 'echo',
          description: 'Echoes the given text back',
          inputSchema: {
            type: 'object',
            properties: { text: { type: 'string' } },
            required: ['text'],
          },
        },
        {
          name: 'boom',
          description: 'Always reports an error',
          inputSchema: { type: 'object', properties: {} },
        },
        { name: 'no schema', description: 'Tool with a weird name', inputSchema: null },
        {
          name: 'echo',
          description: 'Duplicate echo that must get a suffixed name',
          inputSchema: { type: 'object' },
        },
        {
          name: 'reject',
          description: 'Answers with a JSON-RPC error',
          inputSchema: { type: 'object' },
        },
        { name: 'stringly', description: 'Non-object schema', inputSchema: { type: 'string' } },
        { name: 'arrayly', description: 'Array schema', inputSchema: [] },
        {},
        { name: 42 },
        { name: 'undescribed', inputSchema: { type: 'object' } },
        { name: 'empty', description: 'Returns no content', inputSchema: { type: 'object' } },
      ],
    });
  } else if (message.method === 'tools/call') {
    if (message.params?.name === 'echo') {
      reply({ content: [{ type: 'text', text: `echo: ${message.params.arguments.text}` }] });
    } else if (message.params?.name === 'empty') {
      reply({});
    } else if (message.params?.name === 'reject') {
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'nope' } })}\n`,
      );
    } else {
      reply({ content: [{ type: 'text', text: 'it broke' }], isError: true });
    }
  } else if (message.id !== undefined && message.id !== null) {
    process.stdout.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32601, message: 'Method not found' },
      })}\n`,
    );
  }
});
