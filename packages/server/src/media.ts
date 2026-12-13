import {
  type AttachmentCapabilities,
  type AttachmentMimeType,
  type MediaAttachment,
  type MediaStorage,
  SCREENSHOT_DELETE_CONCURRENCY,
  SitepingConfigError,
  type SitepingStore,
  settleWithConcurrencyLimit,
} from "@siteping/core";
import {
  ATTACHMENT_MIME_TYPES,
  attachmentKindOf,
  DEFAULT_MAX_IMAGE_ATTACHMENT_BYTES,
  DEFAULT_MAX_VIDEO_ATTACHMENT_BYTES,
  isAttachmentMimeType,
  MAX_ATTACHMENTS_PER_MESSAGE,
} from "@siteping/core/attachments";
import { ERROR_MESSAGES } from "./constants.js";
import { type ResolvedMediaSweep, resolveMediaSweep } from "./media-sweep.js";
import type { SitepingMediaOptions } from "./options.js";
import { detectServerlessPlatform, processEnv, SERVERLESS_MAX_UPLOAD_BYTES } from "./platform.js";
import { type ResolvedUploadLimit, resolveUploadLimit } from "./upload-limit.js";

/** `SitepingMediaOptions` with every default applied, checked once at startup. */
export interface ResolvedMedia {
  storage: MediaStorage;
  mimeTypes: ReadonlyArray<AttachmentMimeType>;
  maxImageBytes: number;
  maxVideoBytes: number;
  /** Whether clients may offer to record the screen. */
  recording: boolean;
  /** The upload budget, `null` when turned off. */
  uploadLimit: ResolvedUploadLimit | null;
  /** The automatic sweep of unattached uploads, `null` when turned off. */
  sweep: ResolvedMediaSweep | null;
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
 * @throws SitepingConfigError over a store that keeps no attachments (no
 * `attachmentUrls`: a Prisma schema not synced, a custom store), without a
 * storage implementing `upload` and `owns`, with a byte limit that is not a
 * positive integer, or with a `mimeTypes` entry that is not an attachment
 * type (an SVG would be script-capable when opened directly).
 */
export function resolveMedia(
  media: SitepingMediaOptions | undefined,
  store: SitepingStore,
  env: Readonly<Record<string, string | undefined>> = processEnv(),
): ResolvedMedia | null {
  if (!media) return null;
  // Uploads over a store that cannot keep them would end as files no message
  // holds (and the message's write failing): refuse to start instead.
  if (typeof store.attachmentUrls !== "function") {
    throw new SitepingConfigError(
      "CONFIG_MEDIA_INVALID",
      "[siteping] createSitepingHandler: `media` needs a store that keeps attachments (one implementing " +
        "`attachmentUrls`). With Prisma, run `npx @siteping/cli sync` and regenerate the client; with Drizzle, " +
        "migrate the `attachments` columns.",
    );
  }
  const { storage, mimeTypes = ATTACHMENT_MIME_TYPES } = media;
  if (typeof storage?.upload !== "function" || typeof storage.owns !== "function") {
    throw new SitepingConfigError(
      "CONFIG_MEDIA_INVALID",
      "[siteping] createSitepingHandler: `media.storage` must implement `upload` and `owns` (see `createMediaStorage`).",
    );
  }
  // Half a direct upload would sign files the handler could never check.
  if ((typeof storage.createUpload === "function") !== (typeof storage.inspect === "function")) {
    throw new SitepingConfigError(
      "CONFIG_MEDIA_INVALID",
      "[siteping] createSitepingHandler: `media.storage` must implement both `createUpload` and `inspect`, or neither.",
    );
  }
  // Files through this handler on a platform that caps request bodies: the
  // defaults follow the cap rather than promise what the platform refuses.
  const platform = typeof storage.createUpload === "function" ? null : detectServerlessPlatform(env);
  const capped = (limit: number) => (platform ? Math.min(limit, SERVERLESS_MAX_UPLOAD_BYTES) : limit);
  const maxImageBytes = media.maxImageBytes ?? capped(DEFAULT_MAX_IMAGE_ATTACHMENT_BYTES);
  const maxVideoBytes = media.maxVideoBytes ?? capped(DEFAULT_MAX_VIDEO_ATTACHMENT_BYTES);
  const recording = media.recording ?? !platform;
  if (
    platform &&
    (media.maxImageBytes === undefined || media.maxVideoBytes === undefined || media.recording === undefined)
  ) {
    console.warn(
      `[siteping] ${platform} caps request bodies, and uploads go through the handler: attachments default to ` +
        `${SERVERLESS_MAX_UPLOAD_BYTES / 1024 / 1024} MiB${media.recording === undefined ? " and screen recording is off" : ""}. ` +
        "createMediaStorage(s3, { directUpload: true }) sends files straight to the bucket and lifts both; " +
        "media.maxImageBytes, maxVideoBytes and recording set them yourself.",
    );
  }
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
  return {
    storage,
    mimeTypes: Object.freeze(accepted as AttachmentMimeType[]),
    maxImageBytes,
    maxVideoBytes,
    recording,
    uploadLimit: resolveUploadLimit(media.uploadLimit),
    sweep: resolveMediaSweep(media.sweep),
  };
}

/** `capabilities.attachments` of a list response. */
export function attachmentCapabilities(media: ResolvedMedia | null): AttachmentCapabilities | null {
  if (!media) return null;
  return {
    mimeTypes: [...media.mimeTypes],
    maxImageBytes: media.maxImageBytes,
    maxVideoBytes: media.maxVideoBytes,
    maxPerMessage: MAX_ATTACHMENTS_PER_MESSAGE,
    ...(typeof media.storage.createUpload === "function" && { directUpload: true }),
    ...(media.recording && { recording: true }),
  };
}

/** Largest file of `mimeType` the handler accepts. */
export function maxBytesFor(media: ResolvedMedia, mimeType: AttachmentMimeType): number {
  return attachmentKindOf(mimeType) === "video" ? media.maxVideoBytes : media.maxImageBytes;
}

/**
 * Whether the store can keep attachments right now — `false` while its
 * database lacks the columns (a deploy ahead of its migration). Stores
 * without the method always can.
 */
export async function attachmentsReady(store: SitepingStore): Promise<boolean> {
  return store.canKeepAttachments ? (await store.canKeepAttachments()) === true : true;
}

/** A message's checked attachments, or why they are refused (and with which status). */
export type AttachmentCheck = { ok: true; value: MediaAttachment[] } | { ok: false; status: 400 | 503; error: string };

/**
 * The attachments a message may be stored with: each one uploaded through
 * this handler's storage for this very message (its URL owned by the storage
 * for `clientId`), of an accepted type, none twice. `kind` is stamped from
 * `mimeType`, whatever the client sent.
 */
export async function checkAttachments(
  media: ResolvedMedia | null,
  attachments: ReadonlyArray<MediaAttachment> | undefined,
  clientId: string,
  store: SitepingStore,
): Promise<AttachmentCheck> {
  if (!attachments || attachments.length === 0) return { ok: true, value: [] };
  if (!media) return { ok: false, status: 400, error: ERROR_MESSAGES.mediaUnsupported };
  // A database ahead of its migration: retry once it is migrated.
  if (!(await attachmentsReady(store))) return { ok: false, status: 503, error: ERROR_MESSAGES.attachmentsNotMigrated };
  const checked: MediaAttachment[] = [];
  const seen = new Set<string>();
  for (const attachment of attachments) {
    if (!media.mimeTypes.includes(attachment.mimeType)) {
      return { ok: false, status: 400, error: ERROR_MESSAGES.attachmentTypeUnsupported };
    }
    // One file listed twice would be deleted once and shown twice.
    if (seen.has(attachment.url)) continue;
    seen.add(attachment.url);
    let owned = false;
    try {
      owned = (await media.storage.owns(attachment.url, clientId)) === true;
    } catch {
      owned = false;
    }
    if (!owned) return { ok: false, status: 400, error: ERROR_MESSAGES.attachmentNotOwned };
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

/**
 * Remove `urls` from the media storage — the files of a feedback, reply or
 * project just deleted. Best-effort, a few at a time: a failure is logged
 * with its URL, never surfaced (the record is gone; an orphaned file is
 * preferred over a failed request).
 */
export async function removeMediaFiles(
  media: ResolvedMedia | null,
  urls: readonly string[],
  onFailure: (url: string, error: unknown) => void,
): Promise<void> {
  const remove = media?.storage.delete?.bind(media.storage);
  if (!remove || urls.length === 0) return;
  const unique = [...new Set(urls)];
  const results = await settleWithConcurrencyLimit(unique, SCREENSHOT_DELETE_CONCURRENCY, (url) => remove(url));
  results.forEach((result, index) => {
    if (result.status === "rejected") onFailure(unique[index] as string, result.reason);
  });
}
