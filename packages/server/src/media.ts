import {
  ATTACHMENT_MIME_TYPES,
  type AttachmentCapabilities,
  type AttachmentMimeType,
  attachmentKindOf,
  DEFAULT_MAX_IMAGE_ATTACHMENT_BYTES,
  DEFAULT_MAX_VIDEO_ATTACHMENT_BYTES,
  isAttachmentMimeType,
  MAX_ATTACHMENTS_PER_MESSAGE,
  type MediaAttachment,
  type MediaStorage,
  SitepingConfigError,
} from "@siteping/core";
import { ERROR_MESSAGES } from "./constants.js";
import type { SitepingMediaOptions } from "./options.js";

/** `SitepingMediaOptions` with every default applied, checked once at startup. */
export interface ResolvedMedia {
  storage: MediaStorage;
  mimeTypes: ReadonlyArray<AttachmentMimeType>;
  maxImageBytes: number;
  maxVideoBytes: number;
}

function assertByteLimit(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new SitepingConfigError(
      "CONFIG_MEDIA_INVALID",
      `[siteping] createSitepingHandler: \`media.${name}\` must be a positive integer number of bytes, got ${value}.`,
    );
  }
}

/**
 * The handler's media settings, or `null` without `media`.
 *
 * @throws SitepingConfigError without a storage implementing `upload` and
 * `owns`, with a byte limit that is not a positive integer, or with a
 * `mimeTypes` entry that is not an attachment type (an SVG would be
 * script-capable when opened directly).
 */
export function resolveMedia(media: SitepingMediaOptions | undefined): ResolvedMedia | null {
  if (!media) return null;
  const { storage, mimeTypes = ATTACHMENT_MIME_TYPES } = media;
  if (typeof storage?.upload !== "function" || typeof storage.owns !== "function") {
    throw new SitepingConfigError(
      "CONFIG_MEDIA_INVALID",
      "[siteping] createSitepingHandler: `media.storage` must implement `upload` and `owns` (see `createMediaStorage`).",
    );
  }
  const maxImageBytes = media.maxImageBytes ?? DEFAULT_MAX_IMAGE_ATTACHMENT_BYTES;
  const maxVideoBytes = media.maxVideoBytes ?? DEFAULT_MAX_VIDEO_ATTACHMENT_BYTES;
  assertByteLimit("maxImageBytes", maxImageBytes);
  assertByteLimit("maxVideoBytes", maxVideoBytes);
  const accepted = [...new Set(mimeTypes.map((type) => String(type).trim().toLowerCase()))];
  const unknown = accepted.find((type) => !isAttachmentMimeType(type));
  if (unknown !== undefined || accepted.length === 0) {
    throw new SitepingConfigError(
      "CONFIG_MEDIA_INVALID",
      `[siteping] createSitepingHandler: \`media.mimeTypes\` must list attachment types (${ATTACHMENT_MIME_TYPES.join(", ")})` +
        (unknown === undefined ? ", got none." : `, got "${unknown}".`),
    );
  }
  return { storage, mimeTypes: Object.freeze(accepted as AttachmentMimeType[]), maxImageBytes, maxVideoBytes };
}

/** `capabilities.attachments` of a list response. */
export function attachmentCapabilities(media: ResolvedMedia | null): AttachmentCapabilities | null {
  if (!media) return null;
  return {
    mimeTypes: [...media.mimeTypes],
    maxImageBytes: media.maxImageBytes,
    maxVideoBytes: media.maxVideoBytes,
    maxPerMessage: MAX_ATTACHMENTS_PER_MESSAGE,
  };
}

/** Largest file of `mimeType` the handler accepts. */
export function maxBytesFor(media: ResolvedMedia, mimeType: AttachmentMimeType): number {
  return attachmentKindOf(mimeType) === "video" ? media.maxVideoBytes : media.maxImageBytes;
}

/** A message's checked attachments, or why they are refused. */
export type AttachmentCheck = { ok: true; value: MediaAttachment[] } | { ok: false; error: string };

/**
 * The attachments a message may be stored with: each one uploaded through
 * this handler's storage (its URL owned by it), of an accepted type. `kind`
 * is stamped from `mimeType`, whatever the client sent.
 */
export function checkAttachments(
  media: ResolvedMedia | null,
  attachments: ReadonlyArray<MediaAttachment> | undefined,
): AttachmentCheck {
  if (!attachments || attachments.length === 0) return { ok: true, value: [] };
  if (!media) return { ok: false, error: ERROR_MESSAGES.mediaUnsupported };
  const checked: MediaAttachment[] = [];
  for (const attachment of attachments) {
    if (!media.mimeTypes.includes(attachment.mimeType)) {
      return { ok: false, error: ERROR_MESSAGES.attachmentTypeUnsupported };
    }
    let owned = false;
    try {
      owned = media.storage.owns(attachment.url);
    } catch {
      owned = false;
    }
    if (!owned) return { ok: false, error: ERROR_MESSAGES.attachmentNotOwned };
    checked.push({
      url: attachment.url,
      mimeType: attachment.mimeType,
      kind: attachmentKindOf(attachment.mimeType),
      name: attachment.name,
      size: attachment.size,
    });
  }
  return { ok: true, value: checked };
}
