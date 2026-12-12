import { apiError, json } from '@/lib/api';
import { getStore } from '@/lib/db';
import type { ChatMessage, ToolCallRecord } from '@/lib/types';
import { formatDuration } from '@/lib/utils';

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

export async function GET(req: Request, context: RouteContext) {
  const { id } = await context.params;
  const session = getStore().getSession(id);
  if (!session) return apiError('Session not found.', 404);

  // Machine-readable form for re-import; the default stays the readable
  // markdown transcript.
  if (new URL(req.url).searchParams.get('format') === 'json') {
    return json(
      {
        format: 'forge-session',
        version: 1,
        session: {
          title: session.title,
          model: session.model,
          providerId: session.providerId,
          permissionMode: session.permissionMode,
          systemPrompt: session.systemPrompt,
          todos: session.todos,
        },
        messages: session.messages.map((message) => ({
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
      },
      {
        headers: {
          'Content-Disposition': `attachment; filename="forge-session-${session.id.slice(0, 8)}.json"`,
        },
      },
    );
  }

  const lines = [
    `# ${session.title}`,
    '',
    `- Model: ${session.model}`,
    `- Permission mode: ${session.permissionMode}`,
    `- Created: ${session.createdAt}`,
    `- Session: ${session.id}`,
    '',
    '---',
    '',
    ...session.messages.flatMap((message) => [messageSection(message), '---', '']),
  ];
  const markdown = lines.join('\n').replace(/\n{3,}/g, '\n\n');
  const filename = `forge-session-${session.id.slice(0, 8)}.md`;

  return new Response(markdown, {
    headers: {
      'Content-Type': 'text/markdown; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"`,
    },
  });
}
