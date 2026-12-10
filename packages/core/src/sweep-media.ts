/**
 * The clean-up of uploads no message holds — files uploaded for a feedback
 * or a reply that was never sent. Shared by `sweepUnattachedMedia`
 * (`@siteping/screenshot-storage`, over an object store) and the sweep
 * `@siteping/server` runs on its own (over a `MediaStorage`).
 */

/** Uploads younger than this are left alone by default: the message carrying them may still be on its way. */
export const DEFAULT_UNATTACHED_MEDIA_GRACE_MS = 24 * 60 * 60 * 1000;

/** What a sweep found and did. */
export interface SweepResult<File> {
  /** Files listed. */
  scanned: number;
  /** Files removed — or, on a dry run, that would be. */
  removed: File[];
  /** Files whose removal failed. */
  failed: File[];
}

/**
 * The key a stored file is matched by: the decoded last path segment of its
 * URL. Matching by key, not by whole URL, keeps a file referenced under an
 * older public base URL (a domain or CDN change) from looking unattached.
 * `null` for anything that is not a URL with a path.
 */
export function fileKeyOfUrl(url: string): string | null {
  try {
    const segment = new URL(url).pathname.split("/").pop() ?? "";
    return segment ? decodeURIComponent(segment) : null;
  } catch {
    return null;
  }
}

/**
 * Remove the files older than `olderThanMs` that no stored message
 * references. `referencedUrls` must be read before `files` is listed: a
 * message stored in between references a file uploaded since, which the
 * grace period protects.
 *
 * @param options.files - The stored files, each with the key it is matched by and when it was stored.
 * @param options.remove - Remove one file; a rejection counts it as failed and the sweep goes on.
 */
export async function sweepUnattached<File>({
  files,
  referencedUrls,
  olderThanMs = DEFAULT_UNATTACHED_MEDIA_GRACE_MS,
  now = new Date(),
  dryRun = false,
  remove,
  onFailure,
}: {
  files: AsyncIterable<{ file: File; key: string | null; storedAt: Date }>;
  referencedUrls: Iterable<string>;
  olderThanMs?: number | undefined;
  now?: Date | undefined;
  dryRun?: boolean | undefined;
  remove: (file: File) => Promise<void>;
  onFailure?: ((file: File, error: unknown) => void) | undefined;
}): Promise<SweepResult<File>> {
  if (!Number.isFinite(olderThanMs) || olderThanMs < 0) {
    throw new Error(`[siteping] media sweep: olderThanMs must be a non-negative number, got ${olderThanMs}`);
  }
  const referenced = new Set<string>();
  for (const url of referencedUrls) {
    const key = fileKeyOfUrl(url);
    if (key) referenced.add(key);
  }
  const cutoff = now.getTime() - olderThanMs;
  const result: SweepResult<File> = { scanned: 0, removed: [], failed: [] };
  for await (const { file, key, storedAt } of files) {
    result.scanned += 1;
    // A file without a key cannot be matched: kept, never guessed at.
    if (key === null || storedAt.getTime() > cutoff || referenced.has(key)) continue;
    if (dryRun) {
      result.removed.push(file);
      continue;
    }
    try {
      await remove(file);
      result.removed.push(file);
    } catch (error) {
      result.failed.push(file);
      onFailure?.(file, error);
    }
  }
  return result;
}
