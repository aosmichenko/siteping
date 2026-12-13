/**
 * The published conformance suite against PrismaStore over a REAL database
 * (#249). The other PrismaStore tests run on an in-memory double, and the
 * store casts every delegate result `as FeedbackRecord`: only a real
 * database shows what the casts can hide — a column read back as a string
 * where the record holds a `Date`, a field the schema lacks, filter,
 * ordering or cascade semantics drifting from the in-memory pipeline.
 *
 * The schema is not hand-written: the CLI's `sync` writes the Siteping
 * models from `SITEPING_MODELS` into a bare schema, exactly as it does for
 * a user, then `prisma generate` and `prisma db push` build the client and
 * the database (about 2 s).
 *
 * It follows the Prisma installed, so CI can back the whole
 * `@prisma/client` peer range (#512):
 * - Prisma 7 (the workspace's): SQLite through libSQL's driver adapter,
 *   the datasource URL in `prisma.config.ts`, the `prisma-client` generator.
 * - Prisma 5 and 6 (the `prisma-compat` CI job installs them): the
 *   `prisma-client-js` generator and the URL in the schema, on SQLite, or
 *   on the PostgreSQL or MySQL database `SITEPING_CONFORMANCE_DATABASE_URL`
 *   points at, by its scheme. SQLite has no Json column before Prisma 6.2,
 *   which the job keeps to PostgreSQL.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PrismaLibSql } from "@prisma/adapter-libsql";
import type { FeedbackRecord } from "@siteping/core";
import { StoreValueTooLongError } from "@siteping/core";
import { testSitepingStore } from "@siteping/core/testing";
import { afterAll, describe, expect, it, vi } from "vitest";
import { syncPrismaModels } from "../../cli/src/generators/prisma.js";
import {
  createPrismaUploadLimiter,
  type PrismaModelDelegate,
  PrismaStore,
  type SitepingPrismaClient,
  type SitepingPrismaUploadWindowClient,
} from "../src/index.js";

/** The generated client, as far as this test drives it. */
type TestClient = SitepingPrismaClient & {
  sitepingComment: PrismaModelDelegate;
  sitepingAnnotation: PrismaModelDelegate;
  $disconnect(): Promise<void>;
  $executeRawUnsafe(query: string): Promise<number>;
};

const packageDir = fileURLToPath(new URL("..", import.meta.url));
const prismaMajor = Number(
  (
    JSON.parse(readFileSync(join(packageDir, "node_modules", "prisma", "package.json"), "utf8")) as { version: string }
  ).version.split(".")[0],
);
// Empty means unset: the CI matrix passes an empty value for its SQLite lane.
const serverUrl = process.env.SITEPING_CONFORMANCE_DATABASE_URL || undefined;
if (serverUrl && prismaMajor >= 7) {
  throw new Error("SITEPING_CONFORMANCE_DATABASE_URL is read on Prisma 5 and 6 only: Prisma 7 runs on SQLite here");
}
function providerOf(url: string | undefined): "postgresql" | "mysql" | "sqlite" {
  if (url === undefined) return "sqlite";
  if (/^postgres(ql)?:/.test(url)) return "postgresql";
  if (/^mysql:/.test(url)) return "mysql";
  throw new Error("SITEPING_CONFORMANCE_DATABASE_URL must be a postgresql:// or mysql:// URL");
}
const provider = providerOf(serverUrl);

// The generated client imports `@prisma/client`, so it must live inside the
// package to resolve it; `.generated/` is git- and Biome-ignored.
const generatedRoot = join(packageDir, "__tests__", ".generated");
mkdirSync(generatedRoot, { recursive: true });
const clientDir = mkdtempSync(join(generatedRoot, `${provider}-`));
const workDir = mkdtempSync(join(tmpdir(), `siteping-${provider}-`));
const databaseUrl = serverUrl ?? `file:${join(workDir, "test.db")}`;
const schemaPath = join(workDir, "schema.prisma");

const generator =
  prismaMajor >= 7
    ? `generator client {\n  provider = "prisma-client"\n  output   = ${JSON.stringify(clientDir)}\n}`
    : `generator client {\n  provider = "prisma-client-js"\n  output   = ${JSON.stringify(clientDir)}\n}`;
const datasource =
  prismaMajor >= 7
    ? `datasource db {\n  provider = "${provider}"\n}`
    : `datasource db {\n  provider = "${provider}"\n  url      = ${JSON.stringify(databaseUrl)}\n}`;
writeFileSync(schemaPath, `${generator}\n\n${datasource}\n`);
syncPrismaModels(schemaPath);

const prismaCli = join(packageDir, "node_modules", ".bin", "prisma");
const location =
  prismaMajor >= 7
    ? (() => {
        const config = join(workDir, "prisma.config.ts");
        writeFileSync(
          config,
          `export default { schema: "schema.prisma", datasource: { url: ${JSON.stringify(databaseUrl)} } };\n`,
        );
        return ["--config", config];
      })()
    : ["--schema", schemaPath];
const push = prismaMajor >= 7 ? ["db", "push"] : ["db", "push", "--skip-generate"];
for (const command of [["generate"], push]) {
  execFileSync(prismaCli, [...command, ...location], {
    cwd: workDir,
    env: { ...process.env, CHECKPOINT_DISABLE: "1", PRISMA_HIDE_UPDATE_MESSAGE: "1" },
    stdio: "pipe",
  });
}

type ClientConstructor = new (options?: { adapter: PrismaLibSql }) => TestClient;
const prisma =
  prismaMajor >= 7
    ? new (
        (await import(pathToFileURL(join(clientDir, "client.ts")).href)) as { PrismaClient: ClientConstructor }
      ).PrismaClient({ adapter: new PrismaLibSql({ url: databaseUrl }) })
    : // `prisma-client-js` writes a CommonJS module.
      new (
        (await import(pathToFileURL(join(clientDir, "index.js")).href)) as { PrismaClient: ClientConstructor }
      ).PrismaClient();

afterAll(async () => {
  await prisma.$disconnect();
  rmSync(clientDir, { recursive: true, force: true });
  rmSync(workDir, { recursive: true, force: true });
  try {
    rmdirSync(generatedRoot); // only when no other run still uses it
  } catch {
    // not empty
  }
});

// `mode: "insensitive"` exists on PostgreSQL only. On MySQL, `contains` is
// a `LIKE` under the column's collation, which Prisma makes case-insensitive
// (`utf8mb4_unicode_ci`). On SQLite, `LIKE` folds ASCII only, so the suite
// asserts same-case matching.
const caseInsensitiveSearch = provider === "postgresql";
const searchIgnoresCase = provider !== "sqlite";

describe(`PrismaStore on ${provider}, Prisma ${prismaMajor}`, () => {
  testSitepingStore(
    async () => {
      // A fresh, empty store per test. Children first, so the reset never
      // leans on the cascade the suite itself checks.
      await prisma.sitepingComment.deleteMany({ where: {} });
      await prisma.sitepingAnnotation.deleteMany({ where: {} });
      await prisma.sitepingFeedback.deleteMany({ where: {} });
      return new PrismaStore(prisma, { caseInsensitiveSearch });
    },
    { caseInsensitiveSearch: searchIgnoresCase },
  );

  it("lists every attachment for the sweep across more than one page of rows", async () => {
    await prisma.sitepingComment.deleteMany({ where: {} });
    await prisma.sitepingFeedback.deleteMany({ where: {} });
    const rows = Array.from({ length: 1001 }, (_, index) => ({
      projectName: "sweep",
      type: "bug",
      message: "m",
      url: "https://example.com/",
      viewport: "1x1",
      userAgent: "ua",
      authorName: "a",
      authorEmail: "a@example.com",
      clientId: `sweep-${index}`,
      attachments: [
        { url: `https://media.example.com/${index}.png`, mimeType: "image/png", kind: "image", name: "a", size: 1 },
      ],
    }));
    await (prisma.sitepingFeedback as unknown as { createMany(args: unknown): Promise<unknown> }).createMany({
      data: rows,
    });
    const urls = await new PrismaStore(prisma).attachmentUrls?.({ kind: "all" });
    expect(new Set(urls).size).toBe(1001);
  });

  it("sees the attachments columns a synced schema has, from the generated client alone", () => {
    // Without this, the suite's attachment cases would skip themselves silently.
    expect(typeof new PrismaStore(prisma).attachmentUrls).toBe("function");
  });

  it("reads annotations in submission order, even once a row has moved on disk", async () => {
    await prisma.sitepingAnnotation.deleteMany({ where: {} });
    await prisma.sitepingFeedback.deleteMany({ where: {} });
    const store = new PrismaStore(prisma, { caseInsensitiveSearch });
    const submitted = ["#a", "#b", "#c", "#d", "#e", "#f", "#g", "#h"];
    const created = await store.createFeedback({
      projectName: "order",
      type: "bug",
      message: "m",
      status: "open",
      url: "https://example.com/",
      viewport: "1x1",
      userAgent: "ua",
      authorName: "a",
      authorEmail: "a@example.com",
      clientId: "annotation-order",
      annotations: submitted.map((cssSelector) => ({
        cssSelector,
        xpath: "/html/body",
        textSnippet: "",
        elementTag: "DIV",
        textPrefix: "",
        textSuffix: "",
        fingerprint: "0:0:0",
        neighborText: "",
        xPct: 0,
        yPct: 0,
        wPct: 1,
        hPct: 1,
        scrollX: 0,
        scrollY: 0,
        viewportW: 1280,
        viewportH: 800,
        devicePixelRatio: 1,
      })),
    });
    // PostgreSQL writes an updated row as a new version at the end of the
    // table, so a read without `orderBy` returns this one last.
    await prisma.sitepingAnnotation.update({
      where: { id: created.annotations[0]?.id },
      data: { textSnippet: "moved" },
    });
    const selectors = (record: FeedbackRecord | null | undefined) => record?.annotations.map((a) => a.cssSelector);

    expect(selectors(created)).toEqual(submitted);
    expect(selectors(await store.findByClientId("annotation-order"))).toEqual(submitted);
    expect(selectors((await store.getFeedbacks({ projectName: "order" })).feedbacks[0])).toEqual(submitted);
  });

  // A btree index entry holds 2704 bytes at most. 1000 CJK characters take
  // 3000 in UTF-8, past the `(projectName, url)` index, while the HTTP cap
  // (2000 characters) accepts them. Characters that repeat would compress.
  it.runIf(provider === "postgresql")(
    "refuses a URL past the index row size limit as too long, and stores nothing",
    async () => {
      await prisma.sitepingFeedback.deleteMany({ where: {} });
      const store = new PrismaStore(prisma, { caseInsensitiveSearch });
      let seed = 1;
      const path = Array.from({ length: 1000 }, () => {
        seed = (seed * 1103515245 + 12345) % 2 ** 31;
        return String.fromCharCode(0x4e00 + (seed % 20000));
      }).join("");
      const error = await store
        .createFeedback({
          projectName: "limits",
          type: "bug",
          message: "m",
          status: "open",
          url: `https://example.com/${path}`,
          viewport: "1x1",
          userAgent: "ua",
          authorName: "a",
          authorEmail: "a@example.com",
          clientId: "index-row-size",
          annotations: [],
        })
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(StoreValueTooLongError);
      expect(await prisma.sitepingFeedback.count({ where: {} })).toBe(0);
    },
  );

  // MySQL's utf8mb4_unicode_ci, the collation Prisma gives its tables, finds
  // these three names with a filter on any of them.
  it("deleteAllFeedbacks deletes the exact project only, never a lookalike", async () => {
    await prisma.sitepingFeedback.deleteMany({ where: {} });
    const store = new PrismaStore(prisma, { caseInsensitiveSearch });
    for (const [index, projectName] of ["acme", "ACME ", "Acmé"].entries()) {
      await store.createFeedback({
        projectName,
        type: "bug",
        message: "m",
        status: "open",
        url: "https://example.com/",
        viewport: "1x1",
        userAgent: "ua",
        authorName: "a",
        authorEmail: "a@example.com",
        clientId: `lookalike-${index}`,
        annotations: [],
      });
    }

    await store.deleteAllFeedbacks("acme");

    const rows = (await prisma.sitepingFeedback.findMany({ where: {}, select: { projectName: true } })) as {
      projectName: string;
    }[];
    expect(rows.map((row) => row.projectName).sort()).toEqual(["ACME ", "Acmé"]);
  });
});

// A deploy ahead of `npx prisma db push`: the client generated from the synced
// schema knows the `attachments` columns, the database does not hold them yet.
describe.runIf(provider === "sqlite")(
  `PrismaStore on a database without the attachments columns, Prisma ${prismaMajor}`,
  () => {
    const feedbackInput = (clientId: string) => ({
      projectName: "migrating",
      type: "bug" as const,
      message: `m ${clientId}`,
      status: "open" as const,
      url: "https://example.com/",
      viewport: "1x1",
      userAgent: "ua",
      authorName: "a",
      authorEmail: "a@example.com",
      clientId,
      annotations: [],
    });
    const file = {
      url: "https://media.example.com/f.png",
      mimeType: "image/png" as const,
      kind: "image" as const,
      name: "f.png",
      size: 1,
    };

    it("keeps working without attachments, refuses them, and turns them on once migrated — no restart", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      await prisma.sitepingComment.deleteMany({ where: {} });
      await prisma.sitepingAnnotation.deleteMany({ where: {} });
      await prisma.sitepingFeedback.deleteMany({ where: {} });
      await prisma.$executeRawUnsafe("ALTER TABLE SitepingComment DROP COLUMN attachments");
      await prisma.$executeRawUnsafe("ALTER TABLE SitepingFeedback DROP COLUMN attachments");
      const warn = vi.fn();
      try {
        const store = new PrismaStore(prisma, { caseInsensitiveSearch, logger: { warn } });
        expect(await store.canKeepAttachments?.()).toBe(false);
        expect(String(warn.mock.calls[0]?.[0])).toContain("npx prisma db push");

        const created = await store.createFeedback(feedbackInput("before"));
        await store.addComment?.(created.id, {
          body: "reply",
          authorName: "b",
          authorEmail: "",
          authorRole: "team",
          clientId: "reply-before",
        });
        const { feedbacks } = await store.getFeedbacks({ projectName: "migrating" });
        expect(feedbacks.map((f) => [f.message, f.comments?.map((c) => c.body)])).toEqual([["m before", ["reply"]]]);
        expect((await store.findByClientId("before"))?.id).toBe(created.id);
        expect((await store.updateFeedback(created.id, { status: "in_progress", resolvedAt: null })).status).toBe(
          "in_progress",
        );
        expect(await store.attachmentUrls?.({ kind: "all" })).toEqual([]);
        await expect(store.createFeedback({ ...feedbackInput("with-file"), attachments: [file] })).rejects.toThrow(
          /attachments/,
        );

        await prisma.$executeRawUnsafe("ALTER TABLE SitepingFeedback ADD COLUMN attachments JSONB");
        await prisma.$executeRawUnsafe("ALTER TABLE SitepingComment ADD COLUMN attachments JSONB");
        vi.setSystemTime(Date.now() + 31_000);
        expect(await store.canKeepAttachments?.()).toBe(true);
        const attached = await store.createFeedback({ ...feedbackInput("after"), attachments: [file] });
        expect(attached.attachments).toEqual([file]);
        expect(await store.attachmentUrls?.({ kind: "feedback", id: attached.id })).toEqual([file.url]);
        await store.deleteFeedback(created.id);
        expect(warn).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    });
  },
);

// The shared upload budget, on the same database: one conditional update per
// upload, a create for a window's first, P2002 on a lost race.
describe(`createPrismaUploadLimiter on ${provider}, Prisma ${prismaMajor}`, () => {
  const T0 = Date.parse("2026-12-12T14:20:00Z");
  const HOUR = 60 * 60 * 1000;
  const client = prisma as unknown as SitepingPrismaUploadWindowClient & {
    sitepingUploadWindow: { deleteMany(args: unknown): Promise<unknown>; count(args?: unknown): Promise<number> };
  };
  const limiter = (options: { maxUploads?: number; maxBytes?: number; now: () => number }) =>
    createPrismaUploadLimiter(client, { ...options, onError: (error) => expect.unreachable(String(error)) });

  it("holds one budget for two limiters over the table", async () => {
    await client.sitepingUploadWindow.deleteMany({});
    const now = () => T0;
    const [a, b] = [limiter({ maxUploads: 2, now }), limiter({ maxUploads: 2, now })];
    expect(await a.take("project:p", 1)).toBeNull();
    expect(await b.take("project:p", 1)).toBeNull();
    expect(await a.take("project:p", 1)).toBe(40 * 60 * 1000);
  });

  it("counts exactly the budget under concurrent first uploads", async () => {
    await client.sitepingUploadWindow.deleteMany({});
    const now = () => T0;
    const instances = [limiter({ maxUploads: 5, now }), limiter({ maxUploads: 5, now })];
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, index) => instances[index % 2]?.take("project:burst", 1)),
    );
    expect(results.filter((result) => result === null)).toHaveLength(5);
  });

  it("budgets bytes past 32 bits", async () => {
    await client.sitepingUploadWindow.deleteMany({});
    const budget = limiter({ maxBytes: 5 * 1024 * 1024 * 1024, now: () => T0 });
    expect(await budget.take("project:p", 3 * 1024 * 1024 * 1024)).toBeNull();
    expect(await budget.take("project:p", 3 * 1024 * 1024 * 1024)).not.toBeNull();
    expect(await budget.take("project:p", 2 * 1024 * 1024 * 1024)).toBeNull();
  });

  it("drops the rows of passed windows as a new one opens", async () => {
    await client.sitepingUploadWindow.deleteMany({});
    let time = T0;
    const budget = limiter({ maxUploads: 1, now: () => time });
    await budget.take("project:a", 1);
    await budget.take("project:b", 1);
    expect(await client.sitepingUploadWindow.count()).toBe(2);
    time = T0 + HOUR;
    expect(await budget.take("project:a", 1)).toBeNull();
    expect(await client.sitepingUploadWindow.count()).toBe(1);
  });
});
