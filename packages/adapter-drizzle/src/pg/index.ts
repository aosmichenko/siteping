import { getTableName } from "drizzle-orm";
import { primaryOf } from "../shared/replicas.js";
import { DrizzleSitepingStore, type DrizzleStore, type DrizzleStoreOptions } from "../shared/store.js";
import { type AnyPgDatabase, createPgGateway } from "./gateway.js";
import { createPgTablesWithoutAttachments, createSitepingPgTables, type SitepingPgTables } from "./tables.js";

export type { FeedbackRecord, ScreenshotStorage, SitepingStore } from "@siteping/core";
export {
  isStoreDuplicate,
  isStoreLimit,
  isStoreNotFound,
  isStorePersistence,
  isStoreValueTooLong,
  StoreDuplicateError,
  StoreLimitError,
  StoreNotFoundError,
  StorePersistenceError,
  StoreValueTooLongError,
} from "@siteping/core";
export {
  DEFAULT_SITEPING_TABLE_NAMES,
  DEFAULT_UPLOAD_WINDOWS_TABLE_NAME,
  type SitepingTableNames,
} from "../constants/table-names.js";
export type { DrizzleStore, DrizzleStoreLogger, DrizzleStoreOptions } from "../shared/store.js";
export type { AnyPgDatabase } from "./gateway.js";
export { createSitepingPgTables, type SitepingPgTables } from "./tables.js";
export {
  createPgUploadLimiter,
  createSitepingPgUploadWindowsTable,
  type SitepingPgUploadWindowsTable,
} from "./upload-limiter.js";

export interface PgSitepingStoreOptions extends DrizzleStoreOptions {
  /** Tables built with `createSitepingPgTables` — pass them when you customized the names. */
  tables?: SitepingPgTables | undefined;
}

/**
 * `SitepingStore` on PostgreSQL through Drizzle ORM. Given a database built
 * with `withReplicas`, it runs everything on the primary.
 *
 * @example
 * ```ts
 * import { drizzle } from "drizzle-orm/node-postgres";
 * import { createPgSitepingStore } from "@siteping/adapter-drizzle/pg";
 *
 * const store = createPgSitepingStore(drizzle(process.env.DATABASE_URL!), { screenshotStorage });
 * ```
 */
export function createPgSitepingStore(db: AnyPgDatabase, options: PgSitepingStoreOptions = {}): DrizzleStore {
  const { tables = createSitepingPgTables(), ...storeOptions } = options;
  const primary = primaryOf(db);
  // Until the database has the `attachments` columns, the store works through tables without them.
  const withoutAttachments = createPgTablesWithoutAttachments({
    feedbacks: getTableName(tables.sitepingFeedbacks),
    annotations: getTableName(tables.sitepingAnnotations),
    comments: getTableName(tables.sitepingComments),
  });
  return new DrizzleSitepingStore(
    createPgGateway(primary, tables),
    storeOptions,
    createPgGateway(primary, withoutAttachments),
  );
}
