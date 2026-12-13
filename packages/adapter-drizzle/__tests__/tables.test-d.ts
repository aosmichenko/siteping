import type { AnnotationRecord, CommentRecord, FeedbackRecord, MediaAttachment } from "@siteping/core";
import { expectTypeOf, test } from "vitest";
import type { LibSQLSitepingStoreOptions, SitepingSqliteTables } from "../src/libsql/index.js";
import type { PgSitepingStoreOptions, SitepingPgTables } from "../src/pg/index.js";

// Rows read back from either dialect must be exactly the core records, so a
// field added to the store contract cannot ship without its column. The tables
// add only internal columns: `creationSequence` on PostgreSQL feedbacks
// (tie-break of "newest first" — SQLite uses its implicit `rowid`), `position`
// on annotations (submission order) and comments (posting order), and
// `messageSearch` on feedbacks (Unicode-lowercased message searched).
// `attachments` is optional on the records (a store that predates it may leave
// it out); these tables always hold a list, `[]` when there are none.
type WithAttachmentList<T> = { [K in keyof T]-?: K extends "attachments" ? MediaAttachment[] : T[K] };
type FeedbackRow = WithAttachmentList<Omit<FeedbackRecord, "annotations" | "comments">>;
type CommentRow = WithAttachmentList<CommentRecord>;

test("PostgreSQL tables match the core records", () => {
  type FeedbackSelect = SitepingPgTables["sitepingFeedbacks"]["$inferSelect"];
  type AnnotationSelect = SitepingPgTables["sitepingAnnotations"]["$inferSelect"];
  type CommentSelect = SitepingPgTables["sitepingComments"]["$inferSelect"];
  expectTypeOf<Omit<FeedbackSelect, "creationSequence" | "messageSearch">>().toEqualTypeOf<FeedbackRow>();
  expectTypeOf<FeedbackSelect["creationSequence"]>().toEqualTypeOf<number>();
  expectTypeOf<FeedbackSelect["messageSearch"]>().toEqualTypeOf<string | null>();
  expectTypeOf<Omit<AnnotationSelect, "position">>().toEqualTypeOf<AnnotationRecord>();
  expectTypeOf<AnnotationSelect["position"]>().toEqualTypeOf<number>();
  expectTypeOf<Omit<CommentSelect, "position">>().toEqualTypeOf<CommentRow>();
  expectTypeOf<CommentSelect["position"]>().toEqualTypeOf<number>();
});

test("SQLite / libSQL tables match the core records", () => {
  type FeedbackSelect = SitepingSqliteTables["sitepingFeedbacks"]["$inferSelect"];
  type AnnotationSelect = SitepingSqliteTables["sitepingAnnotations"]["$inferSelect"];
  type CommentSelect = SitepingSqliteTables["sitepingComments"]["$inferSelect"];
  expectTypeOf<Omit<FeedbackSelect, "messageSearch">>().toEqualTypeOf<FeedbackRow>();
  expectTypeOf<FeedbackSelect["messageSearch"]>().toEqualTypeOf<string | null>();
  expectTypeOf<Omit<AnnotationSelect, "position">>().toEqualTypeOf<AnnotationRecord>();
  expectTypeOf<AnnotationSelect["position"]>().toEqualTypeOf<number>();
  expectTypeOf<Omit<CommentSelect, "position">>().toEqualTypeOf<CommentRow>();
  expectTypeOf<CommentSelect["position"]>().toEqualTypeOf<number>();
});

test("store options accept an explicit undefined, like every other optional option", () => {
  // Under exactOptionalPropertyTypes, spreading an optional `tables` from a
  // caller's own options object must type-check.
  expectTypeOf<{ tables: undefined }>().toExtend<PgSitepingStoreOptions>();
  expectTypeOf<{ tables: undefined }>().toExtend<LibSQLSitepingStoreOptions>();
});
