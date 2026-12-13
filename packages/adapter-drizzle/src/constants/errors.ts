/** Prefix of every error message and log line emitted by the Drizzle store. */
export const DRIZZLE_STORE_MESSAGE_PREFIX = "[siteping] DrizzleStore";

/** Store mutations whose database failures surface as `StorePersistenceError`. */
export type DrizzleStoreMutation =
  | "createFeedback"
  | "updateFeedback"
  | "deleteFeedback"
  | "deleteAllFeedbacks"
  | "addComment"
  | "deleteComment";

/**
 * Start of the message of Drizzle's `DrizzleQueryError`, which goes on with
 * the statement and every bound parameter.
 */
export const DRIZZLE_QUERY_ERROR_MESSAGE_PREFIX = "Failed query:";

/**
 * SQLSTATE of a foreign-key violation: what PostgreSQL reports when a
 * comment's feedback is deleted while the comment is being inserted.
 */
export const FOREIGN_KEY_VIOLATION_SQLSTATE = "23503";

/** SQLSTATEs of a schema behind the adapter's tables: an undefined table, an undefined column. */
export const OUTDATED_SCHEMA_SQLSTATES: ReadonlySet<string> = new Set(["42P01", "42703"]);

/** SQLite's message for the same, behind its generic `SQLITE_ERROR` code. */
export const OUTDATED_SCHEMA_SQLITE_MESSAGE = /no such (table|column)/i;

/** Logged once when the store finds the `attachments` columns missing — it keeps working without them. */
export const ATTACHMENTS_OFF_WARNING =
  "[siteping] DrizzleStore: the database has no `attachments` columns yet — attachments are off until they exist " +
  "(checked again every 30 seconds, no restart needed). Generate and apply the migration: npx drizzle-kit generate, " +
  "then npx drizzle-kit migrate.";

/** Why a message carrying attachments is refused while the columns are missing. */
export const ATTACHMENTS_NOT_MIGRATED =
  "[siteping] DrizzleStore: attachments cannot be stored before the database has the `attachments` columns";

/** What an outdated schema is told to do — the error a failed query ends in carries it. */
export const OUTDATED_SCHEMA_HINT =
  "[siteping] DrizzleStore: a SitePing table or column is missing from the database. Generate and apply the " +
  "migration (npx drizzle-kit generate, then npx drizzle-kit migrate) before deploying this version.";

/**
 * Own properties of a driver error that tell what failed without quoting
 * the statement or its values — the only ones the store keeps: Node.js
 * system errors (a lost connection), pg-protocol errors (node-postgres,
 * PGlite, Neon), postgres.js errors and libSQL errors. PostgreSQL's
 * `detail` is left out: for a NOT NULL or CHECK violation it holds the
 * whole failing row.
 */
export const DRIVER_ERROR_DIAGNOSTIC_FIELDS = [
  "code",
  "errno",
  "syscall",
  "severity",
  "schema",
  "table",
  "column",
  "dataType",
  "constraint",
  "routine",
  "severity_local",
  "schema_name",
  "table_name",
  "column_name",
  "constraint_name",
  "extendedCode",
  "rawCode",
] as const;
