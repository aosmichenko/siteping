import {
  type CountUpload,
  createSharedUploadLimiter,
  isStoreDuplicate,
  type SharedUploadLimiter,
  type SharedUploadLimitOptions,
  SitepingConfigError,
} from "@siteping/core";

/** The generated delegate of the `SitepingUploadWindow` model — the calls the limiter makes. */
export interface PrismaUploadWindowDelegate {
  /** Counts an upload in a window that has room: a conditional increment. */
  updateMany(args: unknown): Promise<{ count: number }>;
  /** Tells a full window (refused) from a missing one (to open). */
  findUnique(args: unknown): Promise<unknown>;
  /** Opens a window with its first upload. */
  create(args: unknown): Promise<unknown>;
  /** Drops the rows of windows that have ended. */
  deleteMany(args: unknown): Promise<unknown>;
}

/** A Prisma client whose schema declares `SitepingUploadWindow` (`npx @siteping/cli sync`). */
export interface SitepingPrismaUploadWindowClient {
  /** Generated from the `SitepingUploadWindow` model; absent on a client generated before `sync` added it. */
  sitepingUploadWindow?: PrismaUploadWindowDelegate | undefined;
}

/**
 * The upload budget in your database, shared by every instance of the
 * handler — serverless functions, a cluster — where the default limiter
 * counts per process. Pass it as `media.uploadLimit.limiter`; its own
 * limits apply (`maxUploads`, `maxBytes`, `windowMs`, the defaults' 500
 * uploads and 2 GiB per hour).
 *
 * Fixed windows aligned on the clock, one `SitepingUploadWindow` row per
 * key and window. An upload with room is one conditional `UPDATE`, atomic
 * across instances; a refused one, that `UPDATE` and a read of the row; a
 * window's first, those and an `INSERT` (another instance opening it first
 * is a unique violation, read as the window being there). Rows of passed
 * windows are deleted as new ones open. While the table cannot be reached
 * (not migrated yet), it counts in the process and says so once.
 *
 * @throws SitepingConfigError when the client has no `SitepingUploadWindow`
 * model: run `npx @siteping/cli sync`, migrate, and regenerate the client.
 *
 * @example
 * ```ts
 * createSitepingHandler({
 *   prisma,
 *   media: { storage, uploadLimit: { limiter: createPrismaUploadLimiter(prisma) } },
 * });
 * ```
 */
export function createPrismaUploadLimiter(
  prisma: SitepingPrismaUploadWindowClient,
  options?: SharedUploadLimitOptions,
): SharedUploadLimiter {
  const windows = prisma?.sitepingUploadWindow;
  if (!windows) {
    throw new SitepingConfigError(
      "CONFIG_MEDIA_INVALID",
      "[siteping] createPrismaUploadLimiter: the Prisma client has no `SitepingUploadWindow` model. Run " +
        "`npx @siteping/cli sync`, migrate, and regenerate the client.",
    );
  }
  const count: CountUpload = async ({ id, startsAt, expiresAt, bytes, maxUploads, maxBytes }) => {
    const where = { id, uploads: { lt: maxUploads }, bytes: { lte: BigInt(maxBytes - bytes) } };
    const data = { uploads: { increment: 1 }, bytes: { increment: BigInt(bytes) } };
    const add = async (): Promise<boolean> => (await windows.updateMany({ where, data })).count > 0;
    if (await add()) return true;
    // No room, or no row yet: only a missing row is worth an insert — a full
    // window refuses without one (and without a unique violation in the logs).
    if ((await windows.findUnique({ where: { id }, select: { id: true } })) !== null) return false;
    try {
      await windows.create({ data: { id, uploads: 1, bytes: BigInt(bytes), expiresAt } });
    } catch (error) {
      // Another instance opened the window meanwhile — or it is there, and full.
      if (isStoreDuplicate(error)) return add();
      throw error;
    }
    // A window opened: the ones that ended by its start go — by the
    // limiter's clock, not this host's.
    await windows.deleteMany({ where: { expiresAt: { lte: startsAt } } }).catch(() => undefined);
    return true;
  };
  return createSharedUploadLimiter(count, options);
}
