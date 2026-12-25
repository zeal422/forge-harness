// Branch-coverage MCP server for tests: emits a blank line before replies,
// floods stderr past the client cap in separated chunks, and exposes tools
// whose results exercise the client's content and error fallbacks.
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
    process.stdout.write('\n');
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result })}\n`);
  };
  if (message.method === 'initialize') {
    reply({
      protocolVersion: '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'branch-mcp', version: '0.0.1' },
    });
  } else if (message.method === 'tools/list') {
    reply({
      tools: [
        {
          name: 'mixed',
          description: 'Mixed content parts',
          inputSchema: { type: 'object', properties: {} },
        },
        {
          name: 'fail-empty',
          description: 'Error with no text content',
          inputSchema: { type: 'object', properties: {} },
        },
        { name: 'noschema', description: 'No input schema at all' },
        { name: 'flood1', description: 'Writes one stderr chunk', inputSchema: { type: 'object' } },
        { name: 'flood2', description: 'Writes one stderr chunk', inputSchema: { type: 'object' } },
        { name: 'flood3', description: 'Writes one stderr chunk', inputSchema: { type: 'object' } },
        {
          name: 'slow',
          description: 'Answers after a long delay',
          inputSchema: { type: 'object' },
        },
      ],
    });
  } else if (message.method === 'tools/call' && message.params?.name === 'slow') {
    setTimeout(() => reply({ content: [{ type: 'text', text: 'slow ok' }] }), 5_000);
  } else if (message.method === 'tools/call') {
    if (message.params?.name === 'mixed') {
      reply({
        content: [{ type: 'text', text: 'visible' }, { type: 'image', data: 'aGVsbG8=' }, null],
      });
    } else if (message.params?.name?.startsWith('flood')) {
      // One write per round trip: the client cannot coalesce chunks it
      // has not been sent yet, so stderr growth is fully controlled.
      process.stderr.write('e'.repeat(10_000));
      reply({ content: [{ type: 'text', text: 'chunk' }] });
    } else if (message.params?.name === 'fail-empty') {
      reply({ content: [], isError: true });
    } else {
      reply({ content: [{ type: 'text', text: 'ok' }] });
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
