import { createSchemaProbe, type SchemaProbe, type SitepingWarnLogger, warnSafely } from "@siteping/core";
import { ATTACHMENTS_OFF_WARNING } from "../constants/errors.js";
import { withDriverErrors } from "./errors.js";
import type { SitepingSqlGateway } from "./gateway.js";

/** Gateway reads that return feedback or comment rows. */
const ROW_READS: ReadonlySet<PropertyKey> = new Set([
  "findFeedbacks",
  "findComments",
  "findCommentByClientId",
  "findByClientId",
  "updateStatus",
]);

/** A row read without the `attachments` columns, as a row with none — and a list or page of them. */
function withNoAttachments(result: unknown): unknown {
  if (Array.isArray(result)) return result.map(withNoAttachments);
  if (result === null || typeof result !== "object") return result;
  if ("rows" in result && Array.isArray(result.rows)) return { ...result, rows: result.rows.map(withNoAttachments) };
  return "attachments" in result ? result : { ...result, attachments: [] };
}

/**
 * A gateway that reads and writes through `full` once the database has the
 * `attachments` columns, and through `withoutAttachments` (the same tables
 * without them) until then: a deploy that ships before its migration keeps
 * serving feedbacks and replies, attachments off. The probe is cached and
 * asked again every 30 seconds while the columns are missing, so applying
 * the migration needs no restart.
 */
export function switchOnAttachmentColumns(
  full: SitepingSqlGateway,
  withoutAttachments: SitepingSqlGateway,
  logger: SitepingWarnLogger,
): { gateway: SitepingSqlGateway; columns: SchemaProbe } {
  const columns = createSchemaProbe({
    probe: () => withDriverErrors(full).hasAttachmentColumns(),
    onMissing: () => warnSafely(logger, ATTACHMENTS_OFF_WARNING, {}),
  });
  const gateway = new Proxy(full, {
    get(target, property, receiver) {
      const member: unknown = Reflect.get(target, property, receiver);
      if (typeof member !== "function") return member;
      return async (...args: unknown[]) => {
        const ready = await columns.ready();
        // Without the columns, no row holds an attachment.
        if (!ready && property === "findAttachments") return [];
        const chosen = ready ? target : withoutAttachments;
        const result = await (Reflect.get(chosen, property) as (...callArgs: unknown[]) => unknown).apply(chosen, args);
        // Records read without the columns still say "none": the store
        // returns one shape before its migration and after.
        return !ready && ROW_READS.has(property) ? withNoAttachments(result) : result;
      };
    },
  });
  return { gateway, columns };
}
