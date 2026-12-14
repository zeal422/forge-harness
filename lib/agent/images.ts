import type { MessageImage } from '../types';

/** Image attachments ride in the same JSON body as the text prompt. */
export const MAX_MESSAGE_BODY_BYTES = 12_000_000;
export const MAX_IMAGES_PER_MESSAGE = 4;
export const MAX_IMAGE_BASE64_BYTES = 3_500_000;

export const ALLOWED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

/**
 * Headroom for message text and the JSON envelope around image payloads.
 * Content caps at 100,000 UTF-16 code units; JSON escaping costs at most
 * 6 bytes per unit (control chars and lone surrogates serialize as
 * \uXXXX), so text alone can serialize to 600,000 bytes. The remaining
 * 40,000 covers envelope fields and per-image scaffolding with wide margin.
 */
export const IMAGE_BODY_OVERHEAD_RESERVE = 640_000;

/**
 * Whether the given base64 image payloads fit a request-body limit once the
 * envelope reserve is counted. Pure math shared by the composer budget.
 */
export function fitsImageBudget(images: readonly MessageImage[], limitBytes: number): boolean {
  const total = images.reduce((sum, image) => sum + image.data.length, 0);
  return total + IMAGE_BODY_OVERHEAD_RESERVE <= limitBytes;
}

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
