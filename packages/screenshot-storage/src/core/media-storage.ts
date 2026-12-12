import type { AttachmentMimeType, MediaStorage } from "@siteping/core";
import { ATTACHMENT_MIME_TYPES, MEDIA_SIGNATURE_BYTES } from "@siteping/core/attachments";
import { DEFAULT_MEDIA_KEY_PREFIX, KEY_EXTENSION_PATTERN, KEY_RANDOM_BYTES } from "../constants/screenshots.js";
import { assertKeyableContentTypes, assertKeyPrefix, keyExtensionFor } from "./generated-key.js";
import { safeWarn } from "./logger.js";
import { isScreenshotUploadRejectedError, type ScreenshotObjectStore } from "./object-store.js";
import {
  createUncertainUploadReclaimer,
  type ScreenshotStorageLogger,
  type UncertainUploadHook,
} from "./uncertain-upload.js";

export interface MediaStorageOptions {
  /**
   * Prefix of generated keys (lowercase letters, digits, `-`, `_`). Defaults
   * to `siteping-media-`. A storage only owns, deletes and serves keys under
   * its prefix: pass the same value to `createMediaServeHandler`.
   */
  keyPrefix?: string | undefined;
  /** Receives warnings for degraded-but-handled situations. Defaults to `console.warn`. */
  logger?: ScreenshotStorageLogger | undefined;
  /**
   * Receives the key of every upload whose outcome is unknown (timeout,
   * network error, 5xx), alongside its immediate removal — see
   * `ScreenshotStorageOptions.onUncertainUpload`.
   */
  onUncertainUpload?: UncertainUploadHook | undefined;
  /**
   * Let browsers send files straight to the backend rather than through
   * your server (`MediaStorage.createUpload`): no request body cap of a
   * serverless host (4.5 MB on Vercel) applies, and no file is held in the
   * server's memory. Needs a backend that signs uploads — an S3-compatible
   * bucket — whose CORS rules allow a `PUT` from your sites' origins.
   *
   * `true` signs each upload for {@link DEFAULT_DIRECT_UPLOAD_EXPIRES_IN_SECONDS}
   * seconds, the time the browser has to start sending it;
   * `{ expiresInSeconds }` sets it, from 60 to 3600. Defaults to `false`.
   */
  directUpload?: boolean | { expiresInSeconds?: number | undefined } | undefined;
}

/** How long a direct upload is signed for, by default: 10 minutes to start sending it. */
export const DEFAULT_DIRECT_UPLOAD_EXPIRES_IN_SECONDS = 600;
const DIRECT_UPLOAD_EXPIRES_IN_RANGE = [60, 3600] as const;

/** Seconds each direct upload is signed for, or `null` when they are off. */
function directUploadExpiry(
  objectStore: ScreenshotObjectStore,
  directUpload: MediaStorageOptions["directUpload"],
): number | null {
  if (!directUpload) return null;
  if (typeof objectStore.presignPut !== "function" || typeof objectStore.peek !== "function") {
    throw new Error(
      `[siteping] createMediaStorage: directUpload needs a backend that signs uploads (an S3-compatible bucket); ${objectStore.name} does not`,
    );
  }
  const seconds =
    directUpload === true
      ? DEFAULT_DIRECT_UPLOAD_EXPIRES_IN_SECONDS
      : (directUpload.expiresInSeconds ?? DEFAULT_DIRECT_UPLOAD_EXPIRES_IN_SECONDS);
  const [min, max] = DIRECT_UPLOAD_EXPIRES_IN_RANGE;
  if (!Number.isInteger(seconds) || seconds < min || seconds > max) {
    throw new Error(
      `[siteping] createMediaStorage: directUpload.expiresInSeconds must be an integer from ${min} to ${max}, got ${seconds}`,
    );
  }
  return seconds;
}

/** Hex characters of a media key's binding to its message, then of its random part. */
const BINDING_HEX_LENGTH = 32;
const RANDOM_HEX_LENGTH = KEY_RANDOM_BYTES * 2;
const MEDIA_KEY_SUFFIX_PATTERN = new RegExp(
  `^[a-f0-9]{${BINDING_HEX_LENGTH + RANDOM_HEX_LENGTH}}\\.${KEY_EXTENSION_PATTERN.source.slice(1, -1)}$`,
);

const hex = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

/**
 * The binding of a media key to the message `clientId`: the first 128 bits of
 * its SHA-256. One-way, so a URL reveals nothing of the clientId (a browser's
 * dedup secret), and a message whose clientId differs cannot claim the file.
 */
async function bindingOf(clientId: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(clientId));
  return hex(new Uint8Array(digest)).slice(0, BINDING_HEX_LENGTH);
}

/**
 * Whether `key` has the shape `createMediaStorage` generates under
 * `keyPrefix`: `<keyPrefix><binding><random>.<ext>` — the namespace its
 * storage deletes from and `createMediaServeHandler` serves.
 */
export function isGeneratedMediaKey(key: string, keyPrefix: string): boolean {
  return key.startsWith(keyPrefix) && MEDIA_KEY_SUFFIX_PATTERN.test(key.slice(keyPrefix.length));
}

const defaultLogger: ScreenshotStorageLogger = {
  warn(message, context) {
    console.warn(message, context);
  },
};

/**
 * Build the `MediaStorage` the server's `media` option takes — images and
 * videos attached to feedbacks and replies — over any `ScreenshotObjectStore`:
 * an S3-compatible bucket, the filesystem, a database table, memory. (Not
 * Cloudflare Images, which stores no video.)
 *
 * - The handler validates each file (allowed type, signature, size) before
 *   `upload` runs; this storage stores the bytes under a fresh key
 *   `<keyPrefix><binding><random>.<ext>`: the binding is a hash of the
 *   `clientId` of the message the file is for, the rest 128 random bits.
 * - `owns(url, clientId)` admits only URLs of this backend, under this
 *   prefix, bound to that message: a message can carry neither a link to
 *   another host nor a file uploaded for another message — so each stored
 *   file belongs to one record, and deleting it may delete the file.
 * - `delete` removes only keys it generated.
 *
 * Mind the backend's request timeout for videos: an S3 upload of 100 MB takes
 * longer than its 5-second default (`timeoutMs`).
 *
 * @example
 * ```ts
 * import { createMediaStorage, createMediaServeHandler } from "@siteping/screenshot-storage";
 * import { createFilesystemObjectStore } from "@siteping/screenshot-storage/filesystem";
 *
 * const objectStore = createFilesystemObjectStore({
 *   directory: "./uploads/siteping",
 *   publicBaseUrl: "https://app.example.com/api/siteping/media",
 * });
 * export const media = { storage: createMediaStorage(objectStore) };
 * // app/api/siteping/media/[key]/route.ts
 * export const { GET, HEAD } = createMediaServeHandler(objectStore);
 * ```
 */
export function createMediaStorage(
  objectStore: ScreenshotObjectStore,
  {
    keyPrefix = DEFAULT_MEDIA_KEY_PREFIX,
    logger = defaultLogger,
    onUncertainUpload,
    directUpload,
  }: MediaStorageOptions = {},
): MediaStorage {
  assertKeyPrefix(keyPrefix, "createMediaStorage");
  assertKeyableContentTypes(ATTACHMENT_MIME_TYPES);
  const directUploadSeconds = directUploadExpiry(objectStore, directUpload);
  const reclaimUncertainUpload = createUncertainUploadReclaimer({ objectStore, logger, onUncertainUpload });

  const keyOf = (url: string): string | null => {
    let key: string | null;
    try {
      key = objectStore.keyFromUrl(url);
    } catch {
      return null;
    }
    return key !== null && isGeneratedMediaKey(key, keyPrefix) ? key : null;
  };

  const newKey = async (mimeType: AttachmentMimeType, clientId: string): Promise<string> => {
    const random = hex(crypto.getRandomValues(new Uint8Array(KEY_RANDOM_BYTES)));
    return `${keyPrefix}${await bindingOf(clientId)}${random}.${keyExtensionFor(mimeType)}`;
  };

  return {
    async upload(bytes, { mimeType, clientId }) {
      const key = await newKey(mimeType, clientId);
      const url = objectStore.urlFor(key);
      try {
        await objectStore.put({ key, bytes, contentType: mimeType });
      } catch (error) {
        // The upload may still land after we gave up — reclaim it.
        if (!isScreenshotUploadRejectedError(error)) await reclaimUncertainUpload(key);
        throw error;
      }
      return { url };
    },

    async owns(url, clientId) {
      const key = keyOf(url);
      if (key === null) return false;
      return key.slice(keyPrefix.length, keyPrefix.length + BINDING_HEX_LENGTH) === (await bindingOf(clientId));
    },

    ...(objectStore.list && {
      async *listFiles() {
        const list = objectStore.list?.bind(objectStore);
        if (!list) return;
        for await (const { key, storedAt } of list(keyPrefix)) {
          if (isGeneratedMediaKey(key, keyPrefix)) yield { url: objectStore.urlFor(key), storedAt };
        }
      },
    }),

    ...(directUploadSeconds !== null && {
      async createUpload({ mimeType, size, clientId }) {
        const presignPut = objectStore.presignPut?.bind(objectStore);
        if (!presignPut) throw new Error(`[siteping] ${objectStore.name}: no presignPut`);
        const key = await newKey(mimeType, clientId);
        const signed = await presignPut({ key, contentType: mimeType, contentLength: size }, directUploadSeconds);
        return {
          url: objectStore.urlFor(key),
          upload: {
            method: "PUT" as const,
            url: signed.url,
            headers: signed.headers,
            expiresAt: new Date(Date.now() + directUploadSeconds * 1000).toISOString(),
          },
        };
      },

      async inspect(url) {
        const key = keyOf(url);
        const peek = objectStore.peek?.bind(objectStore);
        if (key === null || !peek) return null;
        return peek(key, MEDIA_SIGNATURE_BYTES);
      },
    }),

    async delete(url) {
      const key = keyOf(url);
      if (!key) {
        safeWarn(
          logger,
          `[siteping] ${objectStore.name}: refusing to delete an attachment this storage did not generate`,
          {
            keyPrefix,
          },
        );
        return;
      }
      await objectStore.remove(key);
    },
  };
}
