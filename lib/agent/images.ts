import type { MessageImage } from '../types';

/** Image attachments ride in the same JSON body as the text prompt. */
export const MAX_MESSAGE_BODY_BYTES = 12_000_000;
export const MAX_IMAGES_PER_MESSAGE = 4;
export const MAX_IMAGE_BASE64_BYTES = 3_500_000;

export const ALLOWED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

/**
 * Validates client-supplied image attachments: allowlisted media types only,
 * base64 payloads only, per-image and per-message caps. Returns the cleaned
 * list or an error string. Images never reach a tool or the shell; they go
 * to the model as vision input and to the message meta for replay.
 */
export function sanitizeImages(input: unknown): { images: MessageImage[] } | { error: string } {
  if (input === undefined || input === null) return { images: [] };
  if (!Array.isArray(input)) return { error: 'images must be an array.' };
  if (input.length > MAX_IMAGES_PER_MESSAGE) {
    return { error: `At most ${MAX_IMAGES_PER_MESSAGE} images per message.` };
  }
  const images: MessageImage[] = [];
  for (const item of input) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { error: 'Each image must be an object.' };
    }
    const record = item as Record<string, unknown>;
    const mediaType = typeof record.mediaType === 'string' ? record.mediaType.toLowerCase() : '';
    if (!ALLOWED_IMAGE_TYPES.has(mediaType)) {
      return { error: `Unsupported image type "${mediaType || '(missing)'}".` };
    }
    const data = typeof record.data === 'string' ? record.data : '';
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
      return { error: 'Image data must be a base64 string without a data: prefix.' };
    }
    if (data.length > MAX_IMAGE_BASE64_BYTES) {
      return { error: 'Each image must be under 2.6 MB.' };
    }
    images.push({ mediaType, data });
  }
  return { images };
}
