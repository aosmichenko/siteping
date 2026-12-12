/**
 * Screenshot storage for SitePing. Wrap any backend with
 * `createScreenshotStorage` and hand the result to your store
 * (`createPgSitepingStore(db, { screenshotStorage })`, `new PrismaStore(prisma, { screenshotStorage })`…):
 *
 * - `@siteping/screenshot-storage/cloudflare-images` — Cloudflare Images
 * - `@siteping/screenshot-storage/s3` — AWS S3, Cloudflare R2, Backblaze B2, MinIO…
 * - `@siteping/screenshot-storage/drizzle-pg` / `drizzle-libsql` — your database (PostgreSQL, Turso/libSQL)
 * - `@siteping/screenshot-storage/filesystem` — local disk (Node.js)
 * - `@siteping/screenshot-storage/memory` — development and tests
 *
 * The same backends hold image and video attachments: wrap one with
 * `createMediaStorage` for the server's `media` option, and serve it with
 * `createMediaServeHandler` (byte ranges included, for video).
 *
 * Or implement `ScreenshotObjectStore` for any other backend (Vercel Blob,
 * Supabase Storage, another ORM…). Backends without their own public
 * URL are served through `createScreenshotServeHandler`.
 */
export type { MediaStorage, ScreenshotStorage } from "@siteping/core";
export { InvalidScreenshotError, isInvalidScreenshotError } from "./core/data-url.js";
export { isObjectStoreRequestError, ObjectStoreRequestError } from "./core/http.js";
export {
  createMediaServeHandler,
  type MediaServeHandlerOptions,
  type MediaServeRequestTarget,
} from "./core/media-serve-handler.js";
export {
  createMediaStorage,
  DEFAULT_DIRECT_UPLOAD_EXPIRES_IN_SECONDS,
  type MediaStorageOptions,
} from "./core/media-storage.js";
export {
  isScreenshotUploadRejected,
  isScreenshotUploadRejectedError,
  type ScreenshotObject,
  type ScreenshotObjectStore,
  ScreenshotUploadRejectedError,
  type StoredObjectInfo,
} from "./core/object-store.js";
export { createPublicUrlMapping } from "./core/public-url.js";
export {
  createScreenshotStorage,
  type ScreenshotStorageLogger,
  type ScreenshotStorageOptions,
  type UncertainUploadHook,
} from "./core/screenshot-storage.js";
export {
  createScreenshotServeHandler,
  type ScreenshotServeHandlerOptions,
  type ScreenshotServeRequestTarget,
} from "./core/serve-handler.js";
export {
  DEFAULT_UNATTACHED_MEDIA_GRACE_MS,
  type SweepUnattachedMediaOptions,
  type SweepUnattachedMediaResult,
  sweepUnattachedMedia,
} from "./core/sweep-media.js";
