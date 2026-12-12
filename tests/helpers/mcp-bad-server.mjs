// Fake MCP server whose initialize response is invalid (result: null),
// used to exercise the client's response validation.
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
  if (message.method === 'initialize') {
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: null })}\n`);
  } else if (message.id !== undefined && message.id !== null) {
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: null })}\n`);
  }
});
