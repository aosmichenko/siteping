/**
 * The budget of the media route: how many uploads, and how many bytes, one
 * key (a project by default) may store per window. The route is as public as
 * feedback submission, and each upload lands in your storage: without a
 * budget, one script fills a bucket.
 */

import { SitepingConfigError } from "@siteping/core";

/**
 * Counts uploads against a budget. `take` is asked before an upload's body is
 * read, with the bytes it announces (its `Content-Length`, else the largest
 * file of its kind): `null` lets it through and counts it, a number refuses it
 * and says in how many milliseconds a retry may pass.
 *
 * `createMemoryUploadLimiter` keeps the counts in the process; behind several
 * instances (serverless, a cluster), implement it over a shared store (Redis,
 * Upstash, your database) — a fixed window per key is two `INCRBY`s and an
 * `EXPIRE`.
 */
export interface UploadLimiter {
  take(key: string, bytes: number): number | null | Promise<number | null>;
}

/** The media route's budget — see `SitepingMediaOptions.uploadLimit`. */
export interface UploadLimitOptions {
  /** Most uploads one key may make per window. Defaults to 500. */
  maxUploads?: number | undefined;
  /** Most bytes one key may upload per window. Defaults to 2 GiB. */
  maxBytes?: number | undefined;
  /** The window, in milliseconds. Defaults to one hour. */
  windowMs?: number | undefined;
  /**
   * What a budget is counted against. Defaults to the project: every visitor
   * of a project shares its budget, which bounds what lands in your storage
   * however many addresses an abuser uses. Return the visitor's address to
   * give each their own — only from a header your proxy sets and overwrites
   * (`CF-Connecting-IP` behind Cloudflare, `X-Real-IP` behind your nginx): a
   * header the client may send itself buys a fresh budget per request.
   */
  key?: ((request: Request, projectName: string) => string | Promise<string>) | undefined;
  /** Where the counts live — an in-memory limiter by default. Its own limits apply then: the options above set the default one's. */
  limiter?: UploadLimiter | undefined;
}

/** Default uploads per key and window. */
export const DEFAULT_UPLOAD_LIMIT_COUNT = 500;
/** Default bytes per key and window: 2 GiB. */
export const DEFAULT_UPLOAD_LIMIT_BYTES = 2 * 1024 * 1024 * 1024;
/** Default window: one hour. */
export const DEFAULT_UPLOAD_LIMIT_WINDOW_MS = 60 * 60 * 1000;

/** Keys a memory limiter holds before it drops the ones whose window has passed. */
const MEMORY_LIMITER_PRUNE_AT = 10_000;

interface WindowCount {
  /** When the window opened. */
  start: number;
  uploads: number;
  bytes: number;
}

function assertPositive(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new SitepingConfigError(
      "CONFIG_MEDIA_INVALID",
      `[siteping] upload limit: \`${name}\` must be a positive integer, got ${value}.`,
    );
  }
}

/**
 * An `UploadLimiter` in process memory: a fixed window per key, opened by the
 * key's first upload. Counts are per process — several instances each keep
 * their own.
 *
 * @throws SitepingConfigError for a limit that is not a positive integer.
 */
export function createMemoryUploadLimiter({
  maxUploads = DEFAULT_UPLOAD_LIMIT_COUNT,
  maxBytes = DEFAULT_UPLOAD_LIMIT_BYTES,
  windowMs = DEFAULT_UPLOAD_LIMIT_WINDOW_MS,
  now = Date.now,
}: Pick<UploadLimitOptions, "maxUploads" | "maxBytes" | "windowMs"> & {
  /** The clock, for tests. */
  now?: (() => number) | undefined;
} = {}): UploadLimiter {
  assertPositive("maxUploads", maxUploads);
  assertPositive("maxBytes", maxBytes);
  assertPositive("windowMs", windowMs);
  const windows = new Map<string, WindowCount>();
  return {
    take(key, bytes) {
      const time = now();
      if (windows.size >= MEMORY_LIMITER_PRUNE_AT) {
        for (const [stored, count] of windows) if (time - count.start >= windowMs) windows.delete(stored);
      }
      let count = windows.get(key);
      if (!count || time - count.start >= windowMs) {
        count = { start: time, uploads: 0, bytes: 0 };
        windows.set(key, count);
      }
      if (count.uploads + 1 > maxUploads || count.bytes + bytes > maxBytes) {
        return Math.max(1, count.start + windowMs - time);
      }
      count.uploads += 1;
      count.bytes += bytes;
      return null;
    },
  };
}

/** The media route's budget, resolved once: a limiter and how a request picks its key. */
export interface ResolvedUploadLimit {
  limiter: UploadLimiter;
  key: (request: Request, projectName: string) => string | Promise<string>;
}

/** `uploadLimit` with its defaults, or `null` when turned off (`false`). */
export function resolveUploadLimit(options: UploadLimitOptions | false | undefined): ResolvedUploadLimit | null {
  if (options === false) return null;
  const { limiter, key, ...limits } = options ?? {};
  if (limiter !== undefined && typeof limiter?.take !== "function") {
    throw new SitepingConfigError("CONFIG_MEDIA_INVALID", "[siteping] upload limit: `limiter` must implement `take`.");
  }
  return {
    limiter: limiter ?? createMemoryUploadLimiter(limits),
    key: key ?? ((_request, projectName) => `project:${projectName}`),
  };
}
