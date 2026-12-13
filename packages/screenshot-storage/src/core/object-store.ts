import { SCREENSHOT_UPLOAD_REJECTED_CODE } from "../constants/errors.js";
import { hasErrorCode } from "./error-code.js";

/** A stored screenshot. */
export interface ScreenshotObject {
  key: string;
  /** Backed by a plain `ArrayBuffer` so it is a valid `BodyInit` / `BlobPart`. */
  bytes: Uint8Array<ArrayBuffer>;
  contentType: string;
}

/**
 * Where screenshot bytes live — the port every backend implements (Cloudflare
 * Images, an S3-compatible bucket, the local filesystem, a database table,
 * memory, or anything else).
 *
 * `createScreenshotStorage` owns everything backend-agnostic (data URL
 * validation, key generation, upload recovery, URL ↔ key mapping calls);
 * a backend only moves bytes.
 */
export interface ScreenshotObjectStore {
  /** Backend name, used in error messages. */
  readonly name: string;
  /** Store the object under `key`. Keys are generated, unique and safe in paths and URLs. */
  put(object: ScreenshotObject): Promise<void>;
  /** Delete the object. Must succeed when it is already absent. */
  remove(key: string): Promise<void>;
  /** URL the widget renders for `key` — known before the upload finishes. */
  urlFor(key: string): string;
  /** Key behind a URL this store produced, or `null` for any other URL. */
  keyFromUrl(url: string): string | null;
  /**
   * Read an object back. Required only by backends without their own public
   * URL (filesystem, database, memory), served through `createScreenshotServeHandler`.
   */
  get?(key: string): Promise<Omit<ScreenshotObject, "key"> | null>;
  /**
   * List the stored objects whose key starts with `prefix`, with when each
   * was stored. Required only by `sweepUnattachedMedia`, which removes
   * uploads no message ever claimed.
   */
  list?(prefix: string): AsyncIterable<StoredObjectInfo>;
  /**
   * Sign a `PUT` of `key` the browser sends straight to the backend — the
   * body exactly `contentLength` bytes of `contentType`, refused otherwise —
   * valid for `expiresInSeconds`. Required only by `createMediaStorage`'s
   * `directUpload`. S3 implements it (a presigned URL).
   *
   * @returns The URL, and the headers the browser must send as they are.
   */
  presignPut?(
    object: { key: string; contentType: string; contentLength: number },
    expiresInSeconds: number,
  ): Promise<{ url: string; headers: Record<string, string> }>;
  /**
   * The size of the object and its first `length` bytes (fewer when it is
   * smaller), or `null` when it does not exist — without reading the rest.
   * Required only by `createMediaStorage`'s `directUpload`, to check what the
   * browser uploaded.
   */
  peek?(key: string, length: number): Promise<{ size: number; head: Uint8Array } | null>;
}

/** An object as `ScreenshotObjectStore.list` reports it. */
export interface StoredObjectInfo {
  /** The object's key, as `put` stored it. */
  key: string;
  /** When the object was stored. */
  storedAt: Date;
}

/**
 * Thrown by `put` when the backend definitively refused the upload (bad
 * credentials, validation error): nothing was stored, so there is nothing to
 * reclaim. Any other error is treated as an unknown outcome.
 *
 * Custom backends may throw this class or any error whose `code` is
 * `"SCREENSHOT_UPLOAD_REJECTED"`; match it with {@link isScreenshotUploadRejectedError}.
 */
export class ScreenshotUploadRejectedError extends Error {
  readonly code = SCREENSHOT_UPLOAD_REJECTED_CODE;
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ScreenshotUploadRejectedError";
  }
}

/**
 * Whether `error` is a definitive upload rejection. Matches on the stable
 * `code`, not `instanceof`: in CommonJS each entry point (`index`, `s3`…)
 * bundles its own copy of the class, so a backend's instance is not an
 * instance of the class the consumer imported.
 *
 * @param error - Any thrown value.
 */
export function isScreenshotUploadRejectedError(error: unknown): error is ScreenshotUploadRejectedError {
  return hasErrorCode(error, SCREENSHOT_UPLOAD_REJECTED_CODE);
}

/**
 * @deprecated Renamed {@link isScreenshotUploadRejectedError}, after its class
 * like every other error guard of this package; removed in the next major.
 *
 * @param error - Any thrown value.
 */
export function isScreenshotUploadRejected(error: unknown): error is ScreenshotUploadRejectedError {
  return isScreenshotUploadRejectedError(error);
}
