/**
 * Image attachment helpers for the composer: type and size limits plus
 * File reading into base64 payloads with local previews.
 */

export const ALLOWED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
export const MAX_IMAGES = 4;
/** Base64 grows ~4/3; keep the source file under ~2.5 MB. */
export const MAX_IMAGE_BYTES = 2_500_000;

export interface ComposerImage {
  mediaType: string;
  /** Base64 payload without the data: prefix. */
  data: string;
  /** Local preview URL (data:). */
  preview: string;
  name: string;
}

export function fileToImage(file: File): Promise<ComposerImage | string> {
  return new Promise((resolve) => {
    if (!ALLOWED_IMAGE_TYPES.has(file.type)) {
      resolve(`Unsupported image type: ${file.type || file.name}`);
      return;
    }
    if (file.size > MAX_IMAGE_BYTES) {
      resolve(`${file.name} is over 2.5 MB.`);
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? '');
      const comma = result.indexOf(',');
      if (!result.startsWith('data:') || comma === -1) {
        resolve(`${file.name} could not be read as an image.`);
        return;
      }
      resolve({
        mediaType: file.type,
        data: result.slice(comma + 1),
        preview: result,
        name: file.name || 'pasted image',
      });
    };
    reader.onerror = () => resolve(`${file.name} could not be read.`);
    reader.readAsDataURL(file);
  });
}
