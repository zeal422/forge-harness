import { apiError, json } from '@/lib/api';
import { getStore } from '@/lib/db';
import type { ChatMessage, ToolCallRecord } from '@/lib/types';
import { formatDuration } from '@/lib/utils';
import { getBootId, isVercelDeployment } from '@/lib/deploy-target';
import { collectGuardedSecrets } from '@/lib/agent/run-secrets';
import { redactedSessionCopy } from '@/lib/session-response';
export const maxDuration = 300;

type RouteContext = { params: Promise<{ id: string }> };

function toolSection(call: ToolCallRecord): string {
  const args = JSON.stringify(call.args, null, 2);
  const result = call.result ?? '(no result)';
  return [
    `### Tool: ${call.tool}, ${call.status} (${formatDuration(call.durationMs)})`,
    '',
    'Arguments:',
    '',
    '```json',
    args,
    '```',
    '',
    'Result:',
    '',
    '````text',
    result,
    '````',
    '',
  ].join('\n');
}

function messageSection(message: ChatMessage): string {
  const header = message.role === 'user' ? '## User' : '## Assistant';
  const parts = [header, ''];
  if (message.content.trim()) parts.push(message.content.trim(), '');
  for (const call of message.toolCalls) parts.push(toolSection(call));
  return parts.join('\n');
}

function streamBytes(body: string, contentType: string, filename: string): Response {
  const bytes = new TextEncoder().encode(body);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let offset = 0; offset < bytes.byteLength; offset += 65_536) {
        controller.enqueue(bytes.subarray(offset, offset + 65_536));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    headers: {
      'Content-Type': contentType,
      'Content-Disposition': `attachment; filename="${filename}"`,
      ...(isVercelDeployment() ? { 'x-forge-boot-id': getBootId() } : {}),
    },
  });
}

export async function GET(req: Request, context: RouteContext) {
  const { id } = await context.params;
  const session = getStore().getSession(id);
  if (!session) return apiError('Session not found.', 404);
  // Exports serialize the shared redacted copy; stored rows stay untouched.
  const secrets = collectGuardedSecrets();
  const redacted = redactedSessionCopy(session, secrets);

  // Machine-readable form for re-import; the default stays the readable
  // markdown transcript.
  if (new URL(req.url).searchParams.get('format') === 'json') {
    const payload = {
      format: 'forge-session',
      version: 1,
      session: {
        title: redacted.title,
        model: session.model,
        providerId: session.providerId,
        permissionMode: session.permissionMode,
        systemPrompt: redacted.systemPrompt,
        todos: redacted.todos,
      },
      messages: redacted.messages.map((message) => ({
        role: message.role,
        content: message.content,
        meta: message.meta,
        createdAt: message.createdAt,
        toolCalls: message.toolCalls.map((call) => ({
          tool: call.tool,
          args: call.args,
          status: call.status,
          result: call.result,
          data: call.data,
          durationMs: call.durationMs,
          createdAt: call.createdAt,
        })),
      })),
    };
    const jsonFilename = `forge-session-${session.id.slice(0, 8)}.json`;
    if (isVercelDeployment()) {
      return streamBytes(JSON.stringify(payload), 'application/json', jsonFilename);
    }
    return json(payload, {
      headers: { 'Content-Disposition': `attachment; filename="${jsonFilename}"` },
    });
  }

  const lines = [
    `# ${redacted.title}`,
    '',
    `- Model: ${session.model}`,
    `- Permission mode: ${session.permissionMode}`,
    `- Created: ${session.createdAt}`,
    `- Session: ${session.id}`,
    '',
    '---',
    '',
    ...redacted.messages.flatMap((message) => [messageSection(message), '---', '']),
  ];
  const markdown = lines.join('\n').replace(/\n{3,}/g, '\n\n');
  const filename = `forge-session-${session.id.slice(0, 8)}.md`;
  if (isVercelDeployment()) {
    return streamBytes(markdown, 'text/markdown; charset=utf-8', filename);
  }

  return new Response(markdown, {
    headers: {
      'Content-Type': 'text/markdown; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"`,
    },
  });
}
