import type { AgentMessage, LLMChunk, LLMRequest } from '../types';
import type { ProviderPreset } from '../../providers/types';
import { OpenAICompatibleClient } from './openai-compatible';
import type { ProviderAuth } from './shared';

/**
 * The Z.AI endpoint takes text-only content; image attachments become an
 * explicit note so the model knows an image exists but cannot see it.
 * Visible degradation, never a silent guess.
 */
export function stripImagesToNote(message: AgentMessage): AgentMessage {
  if (message.role !== 'user' || !(message.images?.length ?? 0)) return message;
  const count = message.images!.length;
  const note = `\n\n[The user attached ${count} image${count === 1 ? '' : 's'}, but this model endpoint accepts text only. Say so and ask the user to describe the image or switch to a vision-capable provider/model; do not guess what the images contain.]`;
  return { ...message, images: undefined, content: `${message.content}${note}` };
}

/**
 * Z.AI runs on the generic OpenAI-compatible protocol with the user's own
 * API key. This subclass only carries the endpoint's two quirks: image
 * parts are rejected there, and reasoning is toggled with a `thinking`
 * field instead of a chat-template option.
 */
export class ZaiLLMClient extends OpenAICompatibleClient {
  constructor(
    preset: ProviderPreset,
    auth: ProviderAuth,
    fetchImpl: (url: string, init?: RequestInit) => Promise<Response> = fetch,
  ) {
    super(preset, auth, fetchImpl);
  }

  protected override buildBody(
    request: LLMRequest,
    messages: AgentMessage[],
    includeUsage: boolean,
  ): Record<string, unknown> {
    const body = super.buildBody(request, messages, includeUsage);
    body.thinking = {
      type: process.env.HARNESS_THINKING === 'enabled' ? 'enabled' : 'disabled',
    };
    return body;
  }

  override async *stream(request: LLMRequest): AsyncGenerator<LLMChunk, void, unknown> {
    const hasImages = request.messages.some((message) => (message.images?.length ?? 0) > 0);
    if (!hasImages) {
      yield* super.stream(request);
      return;
    }
    yield* super.stream({ ...request, messages: request.messages.map(stripImagesToNote) });
  }
}
