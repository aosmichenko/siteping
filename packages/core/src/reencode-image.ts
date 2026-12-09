/**
 * Browser-side clean-up of an image before it is uploaded as an attachment:
 * redrawn on a canvas, which drops what the file carries beyond its pixels —
 * EXIF (a phone photo's GPS position, the device, the date), XMP, PNG text
 * chunks — and scales a huge one down. Shared by the widget and the dashboard.
 */

import { type AttachmentMimeType, toAttachmentMimeType } from "./attachments.js";

/** Longest side of a re-encoded image, in pixels: a phone photo (4032 px) fits, a 5K screenshot is scaled down. */
export const REENCODED_IMAGE_MAX_SIDE = 4096;

/** JPEG and WebP quality of a re-encoded image — high: the team reads text in screenshots. */
const REENCODED_IMAGE_QUALITY = 0.92;

/** Types redrawn: the still formats a canvas encodes. A GIF keeps its animation, and carries no EXIF. */
const REENCODED_TYPES: ReadonlySet<AttachmentMimeType> = new Set(["image/jpeg", "image/png", "image/webp"]);

/**
 * The image redrawn without its metadata, at most {@link REENCODED_IMAGE_MAX_SIDE}
 * pixels on its longest side, in its own type (a WebP the browser cannot
 * encode comes back as PNG) — or `null` when it is not redrawn: a video, a
 * GIF, a file the browser cannot decode, or no canvas (outside a browser).
 * The orientation a photo's EXIF asks for is applied before it is dropped.
 */
export async function reencodeImage(
  file: Blob,
  mimeType: AttachmentMimeType,
): Promise<{ blob: Blob; mimeType: AttachmentMimeType } | null> {
  if (!REENCODED_TYPES.has(mimeType)) return null;
  if (typeof createImageBitmap !== "function" || typeof document === "undefined") return null;
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    return null;
  }
  try {
    if (!(bitmap.width > 0 && bitmap.height > 0)) return null;
    const scale = Math.min(1, REENCODED_IMAGE_MAX_SIDE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext("2d");
    if (!context) return null;
    if (mimeType === "image/jpeg") {
      // JPEG has no transparency: a transparent pixel would turn black.
      context.fillStyle = "#fff";
      context.fillRect(0, 0, canvas.width, canvas.height);
    }
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((resolve) => {
      try {
        canvas.toBlob(resolve, mimeType, mimeType === "image/png" ? undefined : REENCODED_IMAGE_QUALITY);
      } catch {
        resolve(null);
      }
    });
    const encoded = toAttachmentMimeType(blob?.type);
    return blob && encoded ? { blob, mimeType: encoded } : null;
  } finally {
    bitmap.close();
  }
}
