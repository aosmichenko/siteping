import {
  type CountUpload,
  createSharedUploadLimiter,
  type SharedUploadLimiter,
  type SharedUploadLimitOptions,
} from "@siteping/core";
import { lte, sql } from "drizzle-orm";
import { bigint, index, integer, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { DEFAULT_UPLOAD_WINDOWS_TABLE_NAME } from "../constants/table-names.js";
import type { AnyPgDatabase } from "./gateway.js";

/**
 * The table the shared upload budget counts in (`createPgUploadLimiter`):
 * one row per key and window. Export it from your Drizzle schema so
 * `drizzle-kit generate` / `push` creates it.
 *
 * ```ts
 * // db/schema.ts
 * export const sitepingUploadWindows = createSitepingPgUploadWindowsTable();
 * ```
 */
export function createSitepingPgUploadWindowsTable(name: string = DEFAULT_UPLOAD_WINDOWS_TABLE_NAME) {
  return pgTable(
    name,
    {
      id: text("id").primaryKey(),
      uploads: integer("uploads").notNull(),
      bytes: bigint("bytes", { mode: "number" }).notNull(),
      expiresAt: timestamp("expires_at", { withTimezone: true, precision: 3 }).notNull(),
    },
    (table) => [index(`${name}_expires_at_idx`).on(table.expiresAt)],
  );
}

export type SitepingPgUploadWindowsTable = ReturnType<typeof createSitepingPgUploadWindowsTable>;

/**
 * The upload budget in your PostgreSQL database, shared by every instance of
 * the handler — serverless functions, a cluster — where the default limiter
 * counts per process. Pass it as `media.uploadLimit.limiter`; its own
 * limits apply (`maxUploads`, `maxBytes`, `windowMs`; 500 uploads and 2 GiB
 * per hour by default).
 *
 * Each upload is one `INSERT … ON CONFLICT DO UPDATE … WHERE` within the
 * budget, atomic across instances; rows of passed windows are deleted as
 * new ones open. While the table cannot be reached (not migrated yet), it
 * counts in the process and says so once.
 */
export function createPgUploadLimiter(
  db: AnyPgDatabase,
  table: SitepingPgUploadWindowsTable = createSitepingPgUploadWindowsTable(),
  options?: SharedUploadLimitOptions,
): SharedUploadLimiter {
  const count: CountUpload = async ({ id, startsAt, expiresAt, bytes, maxUploads, maxBytes }) => {
    const rows = await db
      .insert(table)
      .values({ id, uploads: 1, bytes, expiresAt })
      .onConflictDoUpdate({
        target: table.id,
        set: { uploads: sql`${table.uploads} + 1`, bytes: sql`${table.bytes} + ${bytes}` },
        // Within the budget, or not counted: no row comes back.
        setWhere: sql`${table.uploads} < ${maxUploads} and ${table.bytes} <= ${maxBytes - bytes}`,
      })
      .returning({ uploads: table.uploads });
    const counted = rows.length === 1;
    // A window opened: the ones that ended by its start go — by the
    // limiter's clock, not this host's.
    if (counted && rows[0]?.uploads === 1) {
      await db
        .delete(table)
        .where(lte(table.expiresAt, startsAt))
        .catch(() => undefined);
    }
    return counted;
  };
  return createSharedUploadLimiter(count, options);
}
