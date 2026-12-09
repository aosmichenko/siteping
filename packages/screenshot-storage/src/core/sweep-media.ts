import type { SitepingStore } from "@siteping/core";
import { DEFAULT_MEDIA_KEY_PREFIX } from "../constants/screenshots.js";
import { safeWarn } from "./logger.js";
import { isGeneratedMediaKey } from "./media-storage.js";
import type { ScreenshotObjectStore } from "./object-store.js";
import { safeDecodeURIComponent } from "./safe-decode-uri-component.js";
import type { ScreenshotStorageLogger } from "./uncertain-upload.js";

/** Uploads younger than this are left alone by default: the message carrying them may still be on its way. */
export const DEFAULT_UNATTACHED_MEDIA_GRACE_MS = 24 * 60 * 60 * 1000;

export interface SweepUnattachedMediaOptions {
  /** The object store given to `createMediaStorage` — it must implement `list`. */
  objectStore: ScreenshotObjectStore;
  /** The store the handler runs over — it must implement `attachmentUrls`. */
  store: Pick<SitepingStore, "attachmentUrls">;
  /** The `keyPrefix` given to `createMediaStorage`. Defaults to `siteping-media-`. */
  keyPrefix?: string | undefined;
  /**
   * Leave uploads younger than this alone, in milliseconds — 24 hours by
   * default. A file is uploaded before its message is sent: a visitor may
   * still be writing it. A draft left open longer loses its files.
   */
  olderThanMs?: number | undefined;
  /** The current time. Defaults to the host clock. */
  now?: Date | undefined;
  /** Removes are listed one by one with `dryRun`, and none is made. */
  dryRun?: boolean | undefined;
  /** Receives a warning per file that could not be removed. Defaults to `console.warn`. */
  logger?: ScreenshotStorageLogger | undefined;
}

/** What a sweep found and did. */
export interface SweepUnattachedMediaResult {
  /** Media objects listed under the prefix. */
  scanned: number;
  /** Keys removed (or, with `dryRun`, that would be). */
  removed: string[];
  /** Keys whose removal failed (logged). */
  failed: string[];
}

/** The key of a stored attachment URL: its last path segment, whatever base it was stored under. */
function keyOfUrl(url: string): string | null {
  try {
    const segment = new URL(url).pathname.split("/").pop() ?? "";
    return safeDecodeURIComponent(segment);
  } catch {
    return null;
  }
}

/**
 * Remove the uploads no message holds — files uploaded for a feedback or a
 * reply that was never sent (the visitor closed the page, an attacker
 * uploading without posting). Run it on a schedule (a cron job, a queue):
 *
 * ```ts
 * import { sweepUnattachedMedia } from "@siteping/screenshot-storage";
 *
 * const { removed } = await sweepUnattachedMedia({ objectStore, store });
 * ```
 *
 * It lists every attachment URL the store holds (`attachmentUrls({ kind:
 * "all" })`), then every media object older than `olderThanMs`, and removes
 * the ones no message references. Files are matched by key, so a changed
 * `publicBaseUrl` never makes a referenced file look unattached. Only keys
 * `createMediaStorage` generated under `keyPrefix` are considered.
 *
 * @throws Error when the object store cannot list, or the store cannot list
 *   its attachments — nothing is removed then.
 */
export async function sweepUnattachedMedia({
  objectStore,
  store,
  keyPrefix = DEFAULT_MEDIA_KEY_PREFIX,
  olderThanMs = DEFAULT_UNATTACHED_MEDIA_GRACE_MS,
  now = new Date(),
  dryRun = false,
  logger = console,
}: SweepUnattachedMediaOptions): Promise<SweepUnattachedMediaResult> {
  const list = objectStore.list?.bind(objectStore);
  if (!list) throw new Error(`[siteping] sweepUnattachedMedia: ${objectStore.name} cannot list its objects`);
  if (!store.attachmentUrls) {
    throw new Error("[siteping] sweepUnattachedMedia: the store keeps no attachments (no `attachmentUrls`)");
  }
  if (!Number.isFinite(olderThanMs) || olderThanMs < 0) {
    throw new Error(`[siteping] sweepUnattachedMedia: olderThanMs must be a non-negative number, got ${olderThanMs}`);
  }
  // Referenced keys first: a message stored after this read references a
  // file uploaded within the grace period, which the sweep leaves alone.
  const referenced = new Set(
    (await store.attachmentUrls({ kind: "all" })).flatMap((url) => {
      const key = keyOfUrl(url);
      return key ? [key] : [];
    }),
  );
  const cutoff = now.getTime() - olderThanMs;
  const result: SweepUnattachedMediaResult = { scanned: 0, removed: [], failed: [] };
  for await (const { key, storedAt } of list(keyPrefix)) {
    if (!isGeneratedMediaKey(key, keyPrefix)) continue;
    result.scanned += 1;
    if (storedAt.getTime() > cutoff || referenced.has(key)) continue;
    if (dryRun) {
      result.removed.push(key);
      continue;
    }
    try {
      await objectStore.remove(key);
      result.removed.push(key);
    } catch (error) {
      result.failed.push(key);
      safeWarn(
        logger,
        `[siteping] sweepUnattachedMedia: could not remove an unattached upload from ${objectStore.name}`,
        {
          key,
          error,
        },
      );
    }
  }
  return result;
}
