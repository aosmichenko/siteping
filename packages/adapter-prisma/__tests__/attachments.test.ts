import { isSitepingConfigError, type MediaStorage } from "@siteping/core";
import { describe, expect, it, vi } from "vitest";
import { createSitepingHandler, PrismaStore } from "../src/index.js";
import { fakePrisma } from "./fake-prisma.js";

/** The runtime data model a generated client carries, with or without the `attachments` columns. */
function withDataModel<T extends object>(client: T, columns: { feedback: boolean; comment: boolean }): T {
  const fields = (has: boolean) => [{ name: "id" }, ...(has ? [{ name: "attachments" }] : [])];
  return Object.assign(client, {
    _runtimeDataModel: {
      models: {
        SitepingFeedback: { fields: fields(columns.feedback) },
        SitepingComment: { fields: fields(columns.comment) },
      },
    },
  });
}

const storage: MediaStorage = {
  upload: async () => ({ url: "https://media.example.com/x" }),
  owns: () => true,
};

describe("PrismaStore — attachments capability", () => {
  it("keeps attachments when the generated client has the column on both models", () => {
    const store = new PrismaStore(withDataModel(fakePrisma(), { feedback: true, comment: true }));
    expect(typeof store.attachmentUrls).toBe("function");
  });

  it("keeps none on a schema synced before attachments, or with one model only", () => {
    expect(new PrismaStore(withDataModel(fakePrisma(), { feedback: false, comment: false })).attachmentUrls).toBe(
      undefined,
    );
    expect(new PrismaStore(withDataModel(fakePrisma(), { feedback: true, comment: false })).attachmentUrls).toBe(
      undefined,
    );
    // A client whose data model cannot be read, nor a client without the comment model.
    expect(new PrismaStore(fakePrisma()).attachmentUrls).toBe(undefined);
    expect(new PrismaStore(fakePrisma({ comments: false }), { attachments: true }).attachmentUrls).toBe(undefined);
  });

  it("follows the `attachments` option over the detection", () => {
    expect(typeof new PrismaStore(fakePrisma(), { attachments: true }).attachmentUrls).toBe("function");
    const synced = withDataModel(fakePrisma(), { feedback: true, comment: true });
    expect(new PrismaStore(synced, { attachments: false }).attachmentUrls).toBe(undefined);
  });

  it("sets `attachments: true` aside, saying why, on a client generated without the field", () => {
    const warn = vi.fn();
    const store = new PrismaStore(withDataModel(fakePrisma(), { feedback: false, comment: false }), {
      attachments: true,
      logger: { warn },
    });
    expect(store.attachmentUrls).toBe(undefined);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("npx prisma generate");
  });

  it("reads a client that rejects the field as attachments off, and keeps listing", async () => {
    // `attachments: true` where the data model cannot be read, on a client
    // generated without the field: Prisma's own validation error.
    const prisma = fakePrisma();
    const unknownField = (args: { select?: Record<string, unknown> } | undefined) => {
      if (args?.select && "attachments" in args.select) {
        const error = new Error("Unknown field `attachments` for select statement on model `SitepingComment`.");
        error.name = "PrismaClientValidationError";
        throw error;
      }
    };
    for (const delegate of [prisma.sitepingFeedback, prisma.sitepingComment] as Array<{
      findMany: (a: never) => unknown;
    }>) {
      const findMany = delegate.findMany.bind(delegate);
      delegate.findMany = ((args: never) => {
        unknownField(args);
        return findMany(args);
      }) as never;
    }
    const store = new PrismaStore(prisma, { attachments: true, logger: { warn: vi.fn() } });
    expect(await store.canKeepAttachments?.()).toBe(false);
    await expect(store.getFeedbacks({ projectName: "p" })).resolves.toMatchObject({ total: 0 });
  });

  it("refuses `media` on a client without the columns, naming the fix, and takes it with them", () => {
    try {
      createSitepingHandler({ prisma: fakePrisma(), media: { storage } });
      expect.unreachable();
    } catch (error) {
      expect(isSitepingConfigError(error) && error.code).toBe("CONFIG_MEDIA_INVALID");
      expect(String(error)).toContain("npx @siteping/cli sync");
    }
    expect(() =>
      createSitepingHandler({
        prisma: withDataModel(fakePrisma(), { feedback: true, comment: true }),
        media: { storage },
      }),
    ).not.toThrow();
    expect(() => createSitepingHandler({ prisma: fakePrisma(), attachments: true, media: { storage } })).not.toThrow();
  });

  it("lists a project's files across its feedbacks and their threads", async () => {
    const store = new PrismaStore(fakePrisma(), { attachments: true });
    const file = (name: string) => ({
      url: `https://media.example.com/${name}`,
      mimeType: "image/png" as const,
      kind: "image" as const,
      name,
      size: 1,
    });
    const input = (clientId: string, projectName: string, names: string[]) => ({
      projectName,
      type: "bug" as const,
      message: "m",
      status: "open" as const,
      url: "/",
      viewport: "1x1",
      userAgent: "ua",
      authorName: "a",
      authorEmail: "a@example.com",
      clientId,
      annotations: [],
      attachments: names.map(file),
    });
    const a = await store.createFeedback(input("a", "p1", ["a1"]));
    await store.createFeedback(input("b", "p2", ["b1"]));
    await store.addComment?.(a.id, {
      body: "",
      authorName: "r",
      authorEmail: "",
      authorRole: "client",
      clientId: "r",
      attachments: [file("r1")],
    });
    expect((await store.attachmentUrls?.({ kind: "project", projectName: "p1" }))?.sort()).toEqual([
      "https://media.example.com/a1",
      "https://media.example.com/r1",
    ]);
  });
});
