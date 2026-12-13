/**
 * The upload budget over a shared table — what `@siteping/adapter-prisma`
 * and `@siteping/adapter-drizzle` build their upload limiters on, so the
 * budget holds across every instance of the handler (serverless functions,
 * a cluster) rather than per process.
 *
 * Fixed windows aligned on the clock (one hour by default: 14:00 to 15:00),
 * one row per key and window. The adapter supplies one atomic statement:
 * count an upload in a window unless it would pass the budget.
 */

/**
 * Default uploads per key and window — far above what a project's reviewers
 * attach in an hour (6 files a message), far below what a script would.
 */
export const DEFAULT_UPLOAD_LIMIT_COUNT = 500;
/**
 * Default bytes per key and window: 2 GiB — twenty of the largest videos
 * (100 MiB), what a busy hour of screen recordings needs, and a ceiling on
 * what one project can put in your storage per hour.
 */
export const DEFAULT_UPLOAD_LIMIT_BYTES = 2 * 1024 * 1024 * 1024;
/** Default window: one hour — long enough to stop a burst, short enough that a legitimate team waits minutes, not a day. */
export const DEFAULT_UPLOAD_LIMIT_WINDOW_MS = 60 * 60 * 1000;

/** One upload to count — see {@link CountUpload}. */
export interface UploadWindowCount {
  /** The window's row: its key (hashed, so any key fits the column) and start. */
  id: string;
  /** When the window started: rows of windows that ended by then may be deleted (`expiresAt <= startsAt`). */
  startsAt: Date;
  /** When the window ends. */
  expiresAt: Date;
  /** The upload's size — at most `maxBytes`. */
  bytes: number;
  /** Most uploads the window may count: refuse when it already holds this many. */
  maxUploads: number;
  /** Most bytes the window may count: refuse when this upload would pass it. */
  maxBytes: number;
}

/**
 * Count one upload of `bytes` in window `id` — creating the row, to expire at
 * `expiresAt`, when it is missing — unless the window's uploads would pass
 * `maxUploads` or its bytes `maxBytes`. Atomic across instances: a single
 * conditional update, or an insert that conflicts on `id`. Resolves whether
 * the upload was counted.
 */
export type CountUpload = (window: UploadWindowCount) => Promise<boolean>;

/** Limits of a shared upload limiter. */
export interface SharedUploadLimitOptions {
  /** Most uploads one key may make per window. Defaults to 500. */
  maxUploads?: number | undefined;
  /** Most bytes one key may upload per window. Defaults to 2 GiB. */
  maxBytes?: number | undefined;
  /** The window, in milliseconds. Defaults to one hour. */
  windowMs?: number | undefined;
  /**
   * Told once when the table cannot be reached (not migrated yet, the
   * database down): the limiter then counts in this process until it can
   * again — uploads go on, budgeted per instance meanwhile. Defaults to `console.warn`.
   */
  onError?: ((error: unknown) => void) | undefined;
  /** The clock, for tests. */
  now?: (() => number) | undefined;
}

/** The `UploadLimiter` shape of `@siteping/server`: `null` lets an upload through, a number of milliseconds refuses it. */
export interface SharedUploadLimiter {
  /**
   * Count an upload of `bytes` (what it announces) against `key`'s budget.
   * Resolves `null` when it was counted, else the milliseconds until the
   * window ends and a retry may pass — also for an upload larger than the
   * whole byte budget, which no window can take.
   */
  take(key: string, bytes: number): Promise<number | null>;
}

function assertPositive(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`[siteping] upload limiter: \`${name}\` must be a positive integer, got ${value}.`);
  }
}

/** The window's row id: the key's SHA-256 (any key fits the column), then the window's start. */
async function windowIdOf(key: string, start: number): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 40)}:${start}`;
}

/**
 * An upload limiter whose counts live in a shared table, through `count`.
 *
 * @throws RangeError for a limit that is not a positive integer.
 */
export function createSharedUploadLimiter(
  count: CountUpload,
  {
    maxUploads = DEFAULT_UPLOAD_LIMIT_COUNT,
    maxBytes = DEFAULT_UPLOAD_LIMIT_BYTES,
    windowMs = DEFAULT_UPLOAD_LIMIT_WINDOW_MS,
    onError = (error) => console.warn("[siteping] Upload budget table unreachable, counting in this process:", error),
    now = Date.now,
  }: SharedUploadLimitOptions = {},
): SharedUploadLimiter {
  assertPositive("maxUploads", maxUploads);
  assertPositive("maxBytes", maxBytes);
  assertPositive("windowMs", windowMs);
  let warned = false;
  // While the table cannot be reached: the same windows, in this process.
  const local = new Map<string, { uploads: number; bytes: number }>();
  const countLocally = ({ id, bytes }: UploadWindowCount): boolean => {
    const window = local.get(id) ?? { uploads: 0, bytes: 0 };
    if (window.uploads + 1 > maxUploads || window.bytes + bytes > maxBytes) return false;
    window.uploads += 1;
    window.bytes += bytes;
    local.set(id, window);
    return true;
  };

  return {
    async take(key, bytes) {
      const time = now();
      const start = Math.floor(time / windowMs) * windowMs;
      const retryAfter = Math.max(1, start + windowMs - time);
      if (bytes > maxBytes) return retryAfter;
      const window: UploadWindowCount = {
        id: await windowIdOf(key, start),
        startsAt: new Date(start),
        expiresAt: new Date(start + windowMs),
        bytes,
        maxUploads,
        maxBytes,
      };
      let counted: boolean;
      try {
        counted = await count(window);
      } catch (error) {
        if (!warned) {
          warned = true;
          onError(error);
        }
        // Windows of this process that have passed go.
        for (const id of local.keys()) if (!id.endsWith(`:${start}`)) local.delete(id);
        counted = countLocally(window);
      }
      return counted ? null : retryAfter;
    },
  };
}
