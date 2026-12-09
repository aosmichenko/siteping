import { ATTACHMENT_MIME_TYPES, type MediaStorage } from "@siteping/core";
import { DEFAULT_MEDIA_KEY_PREFIX } from "../constants/screenshots.js";
import { assertKeyableContentTypes, assertKeyPrefix, generateKey, isGeneratedKey } from "./generated-key.js";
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
 *   `upload` runs; this storage stores the bytes under a fresh random key
 *   `<keyPrefix><hex>.<ext>`, so each URL belongs to one upload.
 * - `owns` recognizes only URLs of this backend under this prefix: a message
 *   can never carry a link to another host or another namespace.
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
  { keyPrefix = DEFAULT_MEDIA_KEY_PREFIX, logger = defaultLogger, onUncertainUpload }: MediaStorageOptions = {},
): MediaStorage {
  assertKeyPrefix(keyPrefix, "createMediaStorage");
  assertKeyableContentTypes(ATTACHMENT_MIME_TYPES);
  const reclaimUncertainUpload = createUncertainUploadReclaimer({ objectStore, logger, onUncertainUpload });

  const keyOf = (url: string): string | null => {
    let key: string | null;
    try {
      key = objectStore.keyFromUrl(url);
    } catch {
      return null;
    }
    return key !== null && isGeneratedKey(key, keyPrefix) ? key : null;
  };

  return {
    async upload(bytes, { mimeType }) {
      const key = generateKey(keyPrefix, mimeType);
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

    owns(url) {
      return keyOf(url) !== null;
    },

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
