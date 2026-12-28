import { describe, expect, it, vi } from 'vitest';
import { OpenAICompatibleClient } from '@/lib/agent/llm';
import type { AgentMessage, LLMChunk, LLMClient, LLMRequest } from '@/lib/agent/types';
import { requireProviderPreset } from '@/lib/providers/registry';

const deepseek = requireProviderPreset('deepseek');

function sse(rawLines: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const line of rawLines) controller.enqueue(encoder.encode(`${line}\n\n`));
      controller.close();
    },
  });
  return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
}

function requestWith(messages: AgentMessage[], model = 'deepseek-flash'): LLMRequest {
  return { model, messages, tools: [], signal: new AbortController().signal };
}

async function collect(client: LLMClient, request: LLMRequest): Promise<LLMChunk[]> {
  const chunks: LLMChunk[] = [];
  for await (const chunk of client.stream(request)) chunks.push(chunk);
  return chunks;
}

const userOnly = [{ role: 'user' as const, content: 'hello' }];

describe('partial OpenAI tool deltas', () => {
  it('applies id/name/argument fallbacks for partial OpenAI tool deltas', async () => {
    const fetchMock = vi.fn(async () =>
      sse(['data: {"choices":[{"delta":{"tool_calls":[{"function":{}}]}}]}']),
    );
    const client = new OpenAICompatibleClient(deepseek, { kind: 'none' }, fetchMock);
    const chunks = await collect(client, requestWith(userOnly));
    const call = chunks.find((chunk) => chunk.type === 'tool_call') as {
      call: { id: string; name: string; arguments: string };
    };
    expect(call.call.id).toMatch(/^call_/);
    expect(call.call.name).toBe('unknown');
    expect(call.call.arguments).toBe('{}');
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: 'stop' });
  });
});
