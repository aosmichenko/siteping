/**
 * Media attachments — the images and videos a feedback message or a reply in
 * its thread may carry, next to its text.
 *
 * A client uploads each file first (raw bytes, one request per file, to the
 * endpoint's media route), gets back a {@link MediaAttachment}, and sends the
 * attachments with the message. The stores keep them as a JSON list; the
 * bytes live in a {@link MediaStorage}, never in the database.
 */

/** What an attachment shows: a picture or a video. */
export const ATTACHMENT_KINDS = ["image", "video"] as const;
/** `image` or `video` — how clients show an attachment (a thumbnail, or a player), stamped from its type. */
export type AttachmentKind = (typeof ATTACHMENT_KINDS)[number];

/**
 * Image types an attachment may have — raster formats only: an SVG opened
 * directly runs its scripts with the origin that serves it.
 */
export const ATTACHMENT_IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"] as const;

/**
 * Video types an attachment may have — what browsers record and play:
 * MP4 (phones, most screen recorders), WebM (Chrome's MediaRecorder,
 * Firefox) and QuickTime (iPhone and macOS screen recordings).
 */
export const ATTACHMENT_VIDEO_TYPES = ["video/mp4", "video/webm", "video/quicktime"] as const;

/** Every MIME type an attachment may have. */
export const ATTACHMENT_MIME_TYPES = [...ATTACHMENT_IMAGE_TYPES, ...ATTACHMENT_VIDEO_TYPES] as const;
/** One of {@link ATTACHMENT_MIME_TYPES}: the closed set an upload's `Content-Type` is checked against. */
export type AttachmentMimeType = (typeof ATTACHMENT_MIME_TYPES)[number];

/** Most attachments one message (a feedback, or one reply) carries. */
export const MAX_ATTACHMENTS_PER_MESSAGE = 6;

/** Longest file name kept on an attachment; a longer one is shortened by the clients. */
export const ATTACHMENT_NAME_MAX_LENGTH = 200;

/** Longest attachment URL accepted — the cap of a feedback's page URL. */
export const ATTACHMENT_URL_MAX_LENGTH = 2000;

/** Largest image upload a server accepts by default, in bytes (10 MiB). */
export const DEFAULT_MAX_IMAGE_ATTACHMENT_BYTES = 10 * 1024 * 1024;

/** Largest video upload a server accepts by default, in bytes (100 MiB). */
export const DEFAULT_MAX_VIDEO_ATTACHMENT_BYTES = 100 * 1024 * 1024;

/** An uploaded image or video, as a message carries it. */
export interface MediaAttachment {
  /** Where the file is served — the URL its `MediaStorage` returned. */
  url: string;
  /** Content type of the file, checked against its bytes on upload. */
  mimeType: AttachmentMimeType;
  /** `image` or `video` — follows from `mimeType`. */
  kind: AttachmentKind;
  /** The file name the author picked, for display and downloads. */
  name: string;
  /** File size in bytes. */
  size: number;
}

/**
 * Where uploaded attachments live. `@siteping/screenshot-storage` builds one
 * over any of its object stores with `createMediaStorage` (S3-compatible
 * buckets, the filesystem, a database table, memory); implement it yourself
 * for anything else.
 */
export interface MediaStorage {
  /**
   * Store one file and return the URL clients render it from. The handler
   * calls it with bytes already checked: an allowed type, matching the
   * file's signature, within the size limits. Every call must return a URL
   * no other call returns (key it by a fresh random value).
   *
   * `clientId` is the `clientId` of the message that will carry the file —
   * a feedback or a reply. The storage binds the URL to it, so that
   * {@link MediaStorage.owns} admits the file on that message only: each
   * stored file then belongs to exactly one record, which deleting it may
   * delete the file with.
   */
  upload(
    bytes: Uint8Array<ArrayBuffer>,
    context: { mimeType: AttachmentMimeType; projectName: string; clientId: string },
  ): Promise<{ url: string }>;
  /**
   * Whether `url` is one this storage returned for the message `clientId`.
   * The handler only stores attachments its storage owns for the message
   * carrying them: a message can neither point viewers at an arbitrary host
   * nor reuse a file another message holds.
   */
  owns(url: string, clientId: string): boolean | Promise<boolean>;
  /**
   * Optional — remove a stored file: the handler calls it for the files of a
   * deleted feedback, reply or project, and for uploads no message holds
   * (see `listFiles`). Failures are logged, never surfaced.
   */
  delete?(url: string): Promise<void>;
  /**
   * Optional — every file this storage holds, with when it was stored. With
   * it and `delete`, `@siteping/server` removes the uploads no message
   * references (its `media.sweep`, and `handler.sweepMedia()`).
   */
  listFiles?(): AsyncIterable<{ url: string; storedAt: Date }>;
  /**
   * Optional, with {@link MediaStorage.inspect} — sign an upload the browser
   * sends straight to the storage (a presigned S3 `PUT`), so the file never
   * passes through the server: no request body cap of a serverless platform,
   * no file held in the server's memory. The handler calls it once the
   * upload's type, declared size, access and budget are checked; the signed
   * request must refuse a body of another size or type. The handler then
   * checks what arrived (`inspect`) before handing out the attachment.
   */
  createUpload?(context: {
    mimeType: AttachmentMimeType;
    size: number;
    projectName: string;
    clientId: string;
  }): Promise<DirectUpload>;
  /**
   * Optional, with `createUpload` — the size and first bytes (at least
   * {@link MEDIA_SIGNATURE_BYTES}) of a file uploaded straight to the
   * storage, or `null` when it is not there (never uploaded, or not a URL
   * of this storage).
   */
  inspect?(url: string): Promise<{ size: number; head: Uint8Array } | null>;
}

/** How many first bytes of a file {@link matchesMediaSignature} needs at most. */
export const MEDIA_SIGNATURE_BYTES = 64;

/** An upload signed by `MediaStorage.createUpload`, for the browser to send. */
export interface DirectUpload {
  /** The URL the file will have once uploaded — the attachment's `url`. */
  url: string;
  /** The request to send, its body the file itself. */
  upload: {
    method: "PUT";
    url: string;
    /** Headers the request must carry as they are (`Content-Type` among them). */
    headers: Record<string, string>;
    /** ISO 8601 instant after which the signed request is refused. */
    expiresAt: string;
  };
}

/**
 * What `SitepingStore.attachmentUrls` lists the attachment URLs of: one
 * feedback (its own and its thread's), one reply, a whole project, or every
 * stored message (to find files no message references).
 */
export type AttachmentScope =
  | { kind: "feedback"; id: string }
  | { kind: "comment"; feedbackId: string; commentId: string }
  | { kind: "project"; projectName: string }
  | { kind: "all" };

/**
 * What an endpoint accepts as attachments — advertised on list responses as
 * `capabilities.attachments`, so clients only offer to attach what the server
 * takes. `null` when the endpoint has no media storage.
 */
export interface AttachmentCapabilities {
  /** Accepted content types. */
  mimeTypes: AttachmentMimeType[];
  /** Largest image accepted, in bytes. */
  maxImageBytes: number;
  /** Largest video accepted, in bytes. */
  maxVideoBytes: number;
  /** Most attachments one message carries. */
  maxPerMessage: number;
  /**
   * Whether files go straight to the storage (`MediaStorage.createUpload`):
   * the client asks the endpoint to sign an upload, sends the file there,
   * then asks the endpoint for the attachment. Absent means no.
   */
  directUpload?: boolean;
  /**
   * Whether clients may offer to record the screen, sent as a video
   * attachment within `maxVideoBytes`. Absent means no.
   */
  recording?: boolean;
}

/** Whether `value` is one of the attachment MIME types. */
export function isAttachmentMimeType(value: string): value is AttachmentMimeType {
  return (ATTACHMENT_MIME_TYPES as readonly string[]).includes(value);
}

/**
 * The attachment type `contentType` names, lowercased and without its
 * parameters (`video/mp4; codecs=avc1` → `video/mp4`), or `null` when it is
 * not one an attachment may have.
 */
export function toAttachmentMimeType(contentType: string | null | undefined): AttachmentMimeType | null {
  const mediaType = (contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  return isAttachmentMimeType(mediaType) ? mediaType : null;
}

/** A file's type when the browser gave none, or a generic one (`.mov` on Windows): from its extension. */
const TYPE_BY_EXTENSION: Readonly<Record<string, AttachmentMimeType>> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
};

/**
 * The attachment type of a file a user picked: the one the browser reports,
 * else the one its extension names — `null` when it is neither. The server
 * checks the bytes against it either way.
 */
export function attachmentTypeOfFile(file: { type: string; name: string }): AttachmentMimeType | null {
  const declared = toAttachmentMimeType(file.type);
  if (declared) return declared;
  const extension = file.name.split(".").pop()?.toLowerCase() ?? "";
  return TYPE_BY_EXTENSION[extension] ?? null;
}

/** `image` or `video` for an attachment MIME type. */
export function attachmentKindOf(mimeType: AttachmentMimeType): AttachmentKind {
  return mimeType.startsWith("video/") ? "video" : "image";
}

/** Bytes starting at `offset` equal `signature` (`null` entries match any byte). */
function startsWith(bytes: Uint8Array, signature: ReadonlyArray<number | null>, offset = 0): boolean {
  if (bytes.length < offset + signature.length) return false;
  return signature.every((byte, index) => byte === null || bytes[offset + index] === byte);
}

const ASCII = (text: string): number[] => Array.from(text, (character) => character.charCodeAt(0));

/**
 * Whether a file's first bytes match the format its declared `mimeType`
 * names — so a file labelled `video/mp4` is a video, not an HTML page served
 * back as one. Only the container is checked, not that the whole file decodes.
 *
 * MP4 and QuickTime share the ISO base media layout (an `ftyp` box, or a
 * `moov`/`mdat`/`wide`/`free` atom in older QuickTime files), so either label
 * accepts either: browsers label `.mov` and `.mp4` files inconsistently.
 */
export function matchesMediaSignature(bytes: Uint8Array, mimeType: AttachmentMimeType): boolean {
  switch (mimeType) {
    case "image/jpeg":
      return startsWith(bytes, [0xff, 0xd8, 0xff]);
    case "image/png":
      return startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case "image/gif":
      return startsWith(bytes, ASCII("GIF87a")) || startsWith(bytes, ASCII("GIF89a"));
    case "image/webp":
      return startsWith(bytes, ASCII("RIFF")) && startsWith(bytes, ASCII("WEBP"), 8);
    case "video/webm":
      // EBML header — WebM is a Matroska profile.
      return startsWith(bytes, [0x1a, 0x45, 0xdf, 0xa3]);
    case "video/mp4":
    case "video/quicktime":
      return ["ftyp", "moov", "mdat", "wide", "free", "skip"].some((box) => startsWith(bytes, ASCII(box), 4));
  }
}

/**
 * Whether a message's attachment URL is safe to load in an `<img>` or a
 * `<video>`: https, or plain http on this machine (a dev stack's storage).
 * A store can hold any string there; anything else (`javascript:`, `data:`,
 * plain http elsewhere) is not rendered.
 */
export function isSafeAttachmentUrl(url: string): boolean {
  try {
    const { protocol, hostname } = new URL(url);
    if (protocol === "https:") return true;
    return (
      protocol === "http:" &&
      (hostname === "localhost" || hostname.endsWith(".localhost") || hostname === "127.0.0.1" || hostname === "[::1]")
    );
  } catch {
    return false;
  }
}

/** A size in bytes for people: `840 KB`, `12.4 MB`. */
export function formatByteSize(bytes: number, locale?: string): string {
  const units = ["B", "KB", "MB", "GB"] as const;
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = unit === 0 || value >= 100 ? 0 : 1;
  let formatted: string;
  try {
    formatted = new Intl.NumberFormat(locale, { maximumFractionDigits: digits }).format(value);
  } catch {
    formatted = value.toFixed(digits);
  }
  return `${formatted} ${units[unit]}`;
}
