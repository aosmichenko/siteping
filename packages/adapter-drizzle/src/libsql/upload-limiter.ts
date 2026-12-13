import {
  type CountUpload,
  createSharedUploadLimiter,
  type SharedUploadLimiter,
  type SharedUploadLimitOptions,
} from "@siteping/core";
import { lte, sql } from "drizzle-orm";
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { DEFAULT_UPLOAD_WINDOWS_TABLE_NAME } from "../constants/table-names.js";
import type { AnyLibSQLDatabase } from "./gateway.js";

/**
 * The table the shared upload budget counts in (`createLibSQLUploadLimiter`):
 * one row per key and window, timestamps as epoch milliseconds. Export it
 * from your Drizzle schema so `drizzle-kit generate` / `push` creates it.
 *
 * ```ts
 * // db/schema.ts
 * export const sitepingUploadWindows = createSitepingSqliteUploadWindowsTable();
 * ```
 */
export function createSitepingSqliteUploadWindowsTable(name: string = DEFAULT_UPLOAD_WINDOWS_TABLE_NAME) {
  return sqliteTable(
    name,
    {
      id: text("id").primaryKey(),
      uploads: integer("uploads").notNull(),
      bytes: integer("bytes").notNull(),
      expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    },
    (table) => [index(`${name}_expires_at_idx`).on(table.expiresAt)],
  );
}

export type SitepingSqliteUploadWindowsTable = ReturnType<typeof createSitepingSqliteUploadWindowsTable>;

/**
 * The upload budget in your SQLite / libSQL / Turso database, shared by every
 * instance of the handler — serverless functions, a cluster — where the
 * default limiter counts per process. Pass it as
 * `media.uploadLimit.limiter`; its own limits apply (`maxUploads`,
 * `maxBytes`, `windowMs`; 500 uploads and 2 GiB per hour by default).
 *
 * Each upload is one `INSERT … ON CONFLICT DO UPDATE … WHERE` within the
 * budget (SQLite 3.35+), atomic across instances; rows of passed windows are
 * deleted as new ones open. While the table cannot be reached (not migrated
 * yet), it counts in the process and says so once.
 */
export function createLibSQLUploadLimiter(
  db: AnyLibSQLDatabase,
  table: SitepingSqliteUploadWindowsTable = createSitepingSqliteUploadWindowsTable(),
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
