/**
 * The handler's own clean-up of uploads no message holds: run in the
 * background after an upload, at most once per interval per process, and on
 * demand through `handler.sweepMedia()` (a cron job).
 */

import {
  DEFAULT_UNATTACHED_MEDIA_GRACE_MS,
  fileKeyOfUrl,
  SitepingConfigError,
  type SitepingLogger,
  type SitepingStore,
  sweepUnattached,
} from "@siteping/core";
import { attachmentsReady, type ResolvedMedia } from "./media.js";
import type { SitepingMediaSweepOptions } from "./options.js";

/** Default interval between two automatic sweeps of one process: six hours. */
export const DEFAULT_MEDIA_SWEEP_EVERY_MS = 6 * 60 * 60 * 1000;

/** What `handler.sweepMedia()` found and did. */
export interface SweepMediaResult {
  /** Files the media storage listed. */
  scanned: number;
  /** URLs removed — or, with `dryRun`, that would be. */
  removed: string[];
  /** URLs whose removal failed (logged). */
  failed: string[];
  /**
   * Why nothing was looked at: the database lacks the `attachments` columns
   * (a deploy ahead of its migration) — every file would look unattached.
   */
  skipped?: "not-migrated" | undefined;
}

/** Options of one `handler.sweepMedia()` run. */
export interface SweepMediaOptions {
  /** List what would be removed, and remove nothing. */
  dryRun?: boolean | undefined;
  /** Leave uploads younger than this alone, in milliseconds — the handler's `media.sweep.olderThanMs` by default. */
  olderThanMs?: number | undefined;
}

/** The resolved `media.sweep`: `null` when the automatic sweep is off. */
export interface ResolvedMediaSweep {
  everyMs: number;
  olderThanMs: number;
}

function assertPositive(name: string, value: number): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new SitepingConfigError(
      "CONFIG_MEDIA_INVALID",
      `[siteping] media sweep: \`${name}\` must be a positive number of milliseconds, got ${value}.`,
    );
  }
}

/** `media.sweep` with its defaults; `null` when turned off. */
export function resolveMediaSweep(options: SitepingMediaSweepOptions | false | undefined): ResolvedMediaSweep | null {
  if (options === false) return null;
  const everyMs = options?.everyMs ?? DEFAULT_MEDIA_SWEEP_EVERY_MS;
  const olderThanMs = options?.olderThanMs ?? DEFAULT_UNATTACHED_MEDIA_GRACE_MS;
  assertPositive("everyMs", everyMs);
  assertPositive("olderThanMs", olderThanMs);
  return { everyMs, olderThanMs };
}

/** The handler's sweeper: `maybeRun` after an upload, `run` for `handler.sweepMedia()`. */
export function createMediaSweeper({
  media,
  store,
  logger,
  waitUntil,
  now = Date.now,
}: {
  media: ResolvedMedia | null;
  store: SitepingStore;
  logger: Pick<SitepingLogger, "error">;
  waitUntil?: ((promise: Promise<unknown>) => void) | undefined;
  now?: (() => number) | undefined;
}) {
  const storage = media?.storage;
  /** Whether the storage can list and delete its files — read at each call, like every storage method. */
  const canSweep = (): boolean => typeof storage?.listFiles === "function" && typeof storage.delete === "function";
  /** When this process last started an automatic sweep; the first upload starts one. */
  let lastStarted = Number.NEGATIVE_INFINITY;
  let running: Promise<SweepMediaResult> | null = null;

  const sweep = async ({ dryRun = false, olderThanMs }: SweepMediaOptions): Promise<SweepMediaResult> => {
    if (!storage || !canSweep())
      throw new Error("[siteping] sweepMedia: the media storage cannot list or delete files");
    if (!(await attachmentsReady(store))) return { scanned: 0, removed: [], failed: [], skipped: "not-migrated" };
    const referencedUrls = (await store.attachmentUrls?.({ kind: "all" })) ?? [];
    async function* files() {
      for await (const { url, storedAt } of storage?.listFiles?.() ?? []) {
        yield { file: url, key: fileKeyOfUrl(url), storedAt };
      }
    }
    const result = await sweepUnattached({
      files: files(),
      referencedUrls,
      olderThanMs: olderThanMs ?? media?.sweep?.olderThanMs ?? DEFAULT_UNATTACHED_MEDIA_GRACE_MS,
      now: new Date(now()),
      dryRun,
      remove: async (url) => {
        await storage.delete?.(url);
      },
    });
    if (result.failed.length > 0) {
      logger.error("[siteping] Media sweep: some unattached uploads could not be removed", { urls: result.failed });
    }
    return result;
  };

  /** One sweep at a time per process: a call during a run shares it. */
  const run = (options: SweepMediaOptions = {}): Promise<SweepMediaResult> => {
    if (!media) return Promise.reject(new Error("[siteping] sweepMedia: the handler has no `media` option"));
    if (running && !options.dryRun) return running;
    const started = sweep(options);
    if (options.dryRun) return started;
    running = started.finally(() => {
      running = null;
    });
    return running;
  };

  return {
    run,
    /** Start an automatic sweep in the background when one is due — after an upload. Never throws. */
    maybeRun(): void {
      const config = media?.sweep;
      if (!config || !canSweep() || running) return;
      const time = now();
      if (time - lastStarted < config.everyMs) return;
      lastStarted = time;
      const background = run().catch((error: unknown) => {
        logger.error("[siteping] Media sweep failed", { error });
      });
      try {
        waitUntil?.(background);
      } catch (error) {
        logger.error("[siteping] waitUntil threw; the media sweep still runs", { error });
      }
    },
  };
}

export type MediaSweeper = ReturnType<typeof createMediaSweeper>;
