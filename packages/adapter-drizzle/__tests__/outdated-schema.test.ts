import type { FeedbackCreateInput, MediaAttachment, MediaStorage } from "@siteping/core";
import { createSitepingHandler } from "@siteping/server";
import { sql } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLibSQLSitepingStore } from "../src/libsql/index.js";
import { createPgSitepingStore } from "../src/pg/index.js";
import { createLibSQLTestDatabase, createPgTestDatabase } from "./databases.js";

/**
 * A database migrated before attachments — the tables of the previous
 * release, without the `attachments` columns: what a deploy finds when it
 * ships before its migration.
 */
const dialects = [
  {
    name: "PostgreSQL (PGlite)",
    async open(logger: { warn: (message: string, context?: Record<string, unknown>) => void }) {
      const database = await createPgTestDatabase();
      const run = (statement: string) => database.db.execute(sql.raw(statement));
      await run("ALTER TABLE siteping_comments DROP COLUMN attachments");
      await run("ALTER TABLE siteping_feedbacks DROP COLUMN attachments");
      return {
        database,
        run,
        store: createPgSitepingStore(database.db, { logger }),
        addColumns: async () => {
          await run("ALTER TABLE siteping_feedbacks ADD COLUMN attachments jsonb NOT NULL DEFAULT '[]'");
          await run("ALTER TABLE siteping_comments ADD COLUMN attachments jsonb NOT NULL DEFAULT '[]'");
        },
      };
    },
  },
  {
    name: "libSQL",
    async open(logger: { warn: (message: string, context?: Record<string, unknown>) => void }) {
      const database = await createLibSQLTestDatabase();
      const run = (statement: string) => database.db.run(sql.raw(statement));
      await run("ALTER TABLE siteping_comments DROP COLUMN attachments");
      await run("ALTER TABLE siteping_feedbacks DROP COLUMN attachments");
      return {
        database,
        run,
        store: createLibSQLSitepingStore(database.db, { logger }),
        addColumns: async () => {
          await run("ALTER TABLE siteping_feedbacks ADD COLUMN attachments text NOT NULL DEFAULT '[]'");
          await run("ALTER TABLE siteping_comments ADD COLUMN attachments text NOT NULL DEFAULT '[]'");
        },
      };
    },
  },
];

const input = (clientId: string, attachments?: MediaAttachment[]): FeedbackCreateInput => ({
  projectName: "p",
  type: "bug",
  message: `feedback ${clientId}`,
  status: "open",
  url: "/",
  viewport: "1x1",
  userAgent: "ua",
  authorName: "a",
  authorEmail: "a@example.com",
  clientId,
  annotations: [],
  ...(attachments && { attachments }),
});

const FILE: MediaAttachment = {
  url: "https://media.example.com/f.png",
  mimeType: "image/png",
  kind: "image",
  name: "f.png",
  size: 1,
};

afterEach(() => {
  vi.useRealTimers();
});

describe("a deploy ahead of its migration", () => {
  for (const dialect of dialects) {
    it(`keeps working without attachments, then turns them on once migrated, no restart — ${dialect.name}`, async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const logger = { warn: vi.fn() };
      const { database, store, addColumns } = await dialect.open(logger);
      try {
        expect(await store.canKeepAttachments()).toBe(false);
        expect(logger.warn).toHaveBeenCalledOnce();
        expect(String(logger.warn.mock.calls[0]?.[0])).toContain("npx drizzle-kit migrate");

        // Feedback, threads, lists: all as before.
        const feedback = await store.createFeedback(input("before"));
        await store.addComment(feedback.id, {
          body: "reply",
          authorName: "b",
          authorEmail: "",
          authorRole: "team",
          clientId: "reply-before",
        });
        const page = await store.getFeedbacks({ projectName: "p" });
        expect(page.feedbacks.map((f) => [f.message, f.comments?.map((c) => c.body)])).toEqual([
          ["feedback before", ["reply"]],
        ]);
        expect(await store.attachmentUrls({ kind: "all" })).toEqual([]);
        // Attachments are refused rather than dropped.
        await expect(store.createFeedback(input("with-file", [FILE]))).rejects.toThrow(/attachments/);

        // The migration runs while the server is up; the store sees it within 30 seconds.
        await addColumns();
        expect(await store.canKeepAttachments()).toBe(false);
        vi.setSystemTime(Date.now() + 31_000);
        expect(await store.canKeepAttachments()).toBe(true);
        const attached = await store.createFeedback(input("after", [FILE]));
        expect(attached.attachments).toEqual([FILE]);
        expect(await store.attachmentUrls({ kind: "all" })).toEqual([FILE.url]);
        expect(logger.warn).toHaveBeenCalledOnce();
      } finally {
        await database.close();
      }
    });

    it(`returns records with an empty attachments list until then, as after — ${dialect.name}`, async () => {
      const { database, store } = await dialect.open({ warn: vi.fn() });
      try {
        const created = await store.createFeedback(input("shape"));
        await store.addComment(created.id, {
          body: "reply",
          authorName: "b",
          authorEmail: "",
          authorRole: "team",
          clientId: "shape-reply",
        });
        const read = await store.findByClientId("shape");
        expect(read?.attachments).toEqual([]);
        expect(read?.comments?.map((comment) => comment.attachments)).toEqual([[]]);
        const [listed] = (await store.getFeedbacks({ projectName: "p" })).feedbacks;
        expect(listed?.attachments).toEqual([]);
        const updated = await store.updateFeedback(created.id, { status: "resolved", resolvedAt: new Date() });
        expect(updated.attachments).toEqual([]);
      } finally {
        await database.close();
      }
    });

    it(`hides attachments from clients and refuses uploads until then — ${dialect.name}`, async () => {
      const { database, store } = await dialect.open({ warn: vi.fn() });
      try {
        const storage: MediaStorage = { upload: vi.fn(async () => ({ url: "https://m.example/x" })), owns: () => true };
        const handler = createSitepingHandler({ store, media: { storage } });
        const listed = await handler.GET(new Request("http://localhost/api/siteping?projectName=p"));
        expect(listed.status).toBe(200);
        expect(
          ((await listed.json()) as { capabilities: { attachments: unknown } }).capabilities.attachments,
        ).toBeNull();
        const uploadResponse = await handler.POST(
          new Request("http://localhost/api/siteping?projectName=p&clientId=c", {
            method: "POST",
            headers: { "Content-Type": "image/png", "Content-Length": "8" },
            body: Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
          }),
        );
        expect(uploadResponse.status).toBe(503);
        expect(storage.upload).not.toHaveBeenCalled();
      } finally {
        await database.close();
      }
    });

    it(`still names the migration for a missing table — ${dialect.name}`, async () => {
      const { database, store, run } = await dialect.open({ warn: vi.fn() });
      try {
        await store.createFeedback(input("listed"));
        await run("DROP TABLE siteping_annotations");
        await expect(store.getFeedbacks({ projectName: "p" })).rejects.toThrow(/npx drizzle-kit migrate/);
      } finally {
        await database.close();
      }
    });
  }
});
