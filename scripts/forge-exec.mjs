#!/usr/bin/env node
/**
 * forge exec: headless mode (gap 8). Runs a prompt against a running Forge
 * server from scripts and CI, exactly like `codex exec` or `opencode run`.
 *
 * Usage:
 *   node scripts/forge-exec.mjs "fix the failing test in src/foo.ts"
 *   node scripts/forge-exec.mjs --session <id> "continue that work"
 *   node scripts/forge-exec.mjs --base-url http://localhost:3000 --mode auto "list the files"
 *
 * Behavior: prints assistant text to stdout, progress (tool calls, turn
 * markers) to stderr, and exits 0 only when the run completed. Anything else
 * (error, aborted, max turns) exits 1 so pipelines can react.
 */

const usage = () => {
  process.stderr.write(
    [
      'Usage: forge-exec [--base-url URL] [--session ID] [--mode auto|default|plan] [--model ID] [--provider ID] [--timeout SECONDS] "prompt"',
      '',
      'Creates a session (or continues --session), streams the run, and exits 0 on completion.',
    ].join('\n') + '\n',
  );
  process.exit(2);
};

function parseArgs(argv) {
  const options = { baseUrl: 'http://localhost:3000', timeoutMs: 600_000 };
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      i += 1;
      if (i >= argv.length) usage();
      return argv[i];
    };
    switch (arg) {
      case '--base-url':
        options.baseUrl = value().replace(/\/$/, '');
        break;
      case '--session':
        options.session = value();
        break;
      case '--mode':
        options.mode = value();
        break;
      case '--model':
        options.model = value();
        break;
      case '--provider':
        options.provider = value();
        break;
      case '--timeout': {
        const seconds = Number(value());
        // Reject timers past Node's 2147483647ms setTimeout limit, which
        // would silently overflow and fire immediately instead.
        if (!Number.isFinite(seconds) || seconds <= 0 || seconds * 1000 > 2147483647) usage();
        options.timeoutMs = seconds * 1000;
        break;
      }
      case '--help':
      case '-h':
        usage();
        break;
      default:
        if (arg.startsWith('--')) usage();
        positional.push(arg);
    }
  }
  const prompt = positional.join(' ').trim();
  if (!prompt) usage();
  return { options, prompt };
}

async function main() {
  const { options, prompt } = parseArgs(process.argv.slice(2));

  // One deadline for the whole run: session creation, the send, and the
  // SSE read all carry this signal, so a server that accepts and never
  // responds (or a stream that stalls) aborts instead of hanging forever.
  const deadline = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    deadline.abort();
  }, options.timeoutMs);
  try {
    let sessionId = options.session;
    if (!sessionId) {
      const created = await fetch(`${options.baseUrl}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(options.model ? { model: options.model } : {}),
          ...(options.provider ? { providerId: options.provider } : {}),
          ...(options.mode ? { permissionMode: options.mode } : {}),
        }),
        signal: deadline.signal,
      });
      if (!created.ok) {
        throw new Error(`Failed to create a session: HTTP ${created.status}`);
      }
      const body = await created.json();
      sessionId = body.session.id;
      process.stderr.write(`[forge-exec] session ${sessionId}\n`);
    }

    const response = await fetch(`${options.baseUrl}/api/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content: prompt,
        ...(options.model ? { model: options.model } : {}),
        ...(options.provider ? { providerId: options.provider } : {}),
        ...(options.mode ? { permissionMode: options.mode } : {}),
      }),
      signal: deadline.signal,
    });
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      throw new Error(body.error ?? `Run request failed: HTTP ${response.status}`);
    }

    const exitStatus = await consumeRun(response);
    process.exit(exitStatus === 'completed' ? 0 : 1);
  } catch (error) {
    if (timedOut) {
      throw new Error(`Timed out after ${options.timeoutMs / 1000}s waiting for the run.`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** Reads the SSE stream, printing text to stdout and progress to stderr. */
async function consumeRun(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let status = 'unknown';

  const handleEvent = (event) => {
    switch (event.type) {
      case 'text_delta':
        process.stdout.write(event.delta);
        break;
      case 'turn_started':
        process.stderr.write(`\n[forge-exec] turn ${event.turn}/${event.maxTurns}\n`);
        break;
      case 'tool_call':
        process.stderr.write(`[forge-exec] tool: ${event.tool}\n`);
        break;
      case 'tool_result':
        process.stderr.write(
          `[forge-exec] tool result: ${event.status} (${event.durationMs ?? 0}ms)\n`,
        );
        break;
      case 'approval_required':
        process.stderr.write(
          `[forge-exec] waiting for approval: ${event.tool}. Approve in the web UI\n`,
        );
        break;
      case 'error':
        process.stderr.write(`[forge-exec] error: ${event.message}\n`);
        break;
      case 'run_completed':
        status = event.status;
        process.stderr.write(
          `[forge-exec] ${event.status} · ${event.stats.turns} turns · ${event.stats.usage?.totalTokens ?? 0} tokens · $${(event.stats.costUsd ?? 0).toFixed(4)}\n`,
        );
        break;
      default:
        break;
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
    let separator = buffer.indexOf('\n\n');
    while (separator >= 0) {
      const block = buffer.slice(0, separator);
      buffer = buffer.slice(separator + 2);
      separator = buffer.indexOf('\n\n');
      const data = block
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n');
      if (!data || data === '[DONE]') continue;
      try {
        handleEvent(JSON.parse(data));
      } catch {
        // Ignore malformed events.
      }
    }
  }
  process.stdout.write('\n');
  return status;
}

main().catch((error) => {
  process.stderr.write(`[forge-exec] ${error instanceof Error ? error.message : error}\n`);
  process.exit(1);
});
