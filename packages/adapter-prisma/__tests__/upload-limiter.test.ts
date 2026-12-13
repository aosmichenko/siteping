import { isSitepingConfigError } from "@siteping/core";
import { describe, expect, it, vi } from "vitest";
import { createPrismaUploadLimiter, type PrismaUploadWindowDelegate } from "../src/index.js";

const T0 = Date.parse("2026-12-12T14:20:00Z");
const WINDOW_START = new Date("2026-12-12T14:00:00Z");

interface Row {
  id: string;
  uploads: number;
  bytes: bigint;
  expiresAt: Date;
}

/**
 * The `SitepingUploadWindow` delegate as Prisma runs it: a conditional
 * `updateMany`, a `create` that throws P2002 on a taken id, a `deleteMany`.
 * Real Prisma 7 (SQLite, libSQL adapter) was checked against the same
 * expectations when the limiter was written.
 */
function fakeWindows() {
  const rows = new Map<string, Row>();
  const delegate = {
    rows,
    updateMany: vi.fn(async ({ where, data }: { where: Record<string, any>; data: Record<string, any> }) => {
      const row = rows.get(where.id);
      if (!row || !(row.uploads < where.uploads.lt) || !(row.bytes <= where.bytes.lte)) return { count: 0 };
      row.uploads += data.uploads.increment;
      row.bytes += data.bytes.increment;
      return { count: 1 };
    }),
    findUnique: vi.fn(async ({ where }: { where: { id: string } }) => (rows.has(where.id) ? { id: where.id } : null)),
    create: vi.fn(async ({ data }: { data: Row }) => {
      if (rows.has(data.id))
        throw Object.assign(new Error("Unique constraint failed on the fields: (`id`)"), { code: "P2002" });
      rows.set(data.id, { ...data });
      return data;
    }),
    deleteMany: vi.fn(async ({ where }: { where: { expiresAt: { lte: Date } } }) => {
      for (const [id, row] of rows) if (row.expiresAt <= where.expiresAt.lte) rows.delete(id);
      return { count: 0 };
    }),
  };
  return delegate as typeof delegate & PrismaUploadWindowDelegate;
}

describe("createPrismaUploadLimiter", () => {
  it("refuses a client without the SitepingUploadWindow model, naming the fix", () => {
    try {
      createPrismaUploadLimiter({});
      expect.unreachable();
    } catch (error) {
      expect(isSitepingConfigError(error) && error.code).toBe("CONFIG_MEDIA_INVALID");
      expect(String(error)).toMatch(/npx @siteping\/cli sync/);
    }
  });

  it("opens a window with a create, then counts with one conditional update per upload", async () => {
    const windows = fakeWindows();
    const limiter = createPrismaUploadLimiter({ sitepingUploadWindow: windows }, { maxUploads: 2, now: () => T0 });
    expect(await limiter.take("project:p", 10)).toBeNull();
    expect(await limiter.take("project:p", 10)).toBeNull();
    expect(await limiter.take("project:p", 10)).toBe(40 * 60 * 1000);
    const [row] = [...windows.rows.values()];
    expect(row).toEqual({
      id: expect.stringMatching(new RegExp(`^[a-f0-9]{40}:${WINDOW_START.getTime()}$`)),
      uploads: 2,
      bytes: 20n,
      expiresAt: new Date("2026-12-12T15:00:00Z"),
    });
    // Only the window's first upload inserts: the refused one finds the row and stops.
    expect(windows.create).toHaveBeenCalledTimes(1);
    expect(windows.deleteMany).toHaveBeenCalledWith({ where: { expiresAt: { lte: WINDOW_START } } });
  });

  it("budgets bytes as BigInt", async () => {
    const windows = fakeWindows();
    const limiter = createPrismaUploadLimiter({ sitepingUploadWindow: windows }, { maxBytes: 100, now: () => T0 });
    expect(await limiter.take("project:p", 60)).toBeNull();
    expect(await limiter.take("project:p", 41)).not.toBeNull();
    expect(await limiter.take("project:p", 40)).toBeNull();
    expect([...windows.rows.values()][0]?.bytes).toBe(100n);
  });

  it("reads a create that lost the race to another instance as the window being there", async () => {
    const windows = fakeWindows();
    const limiter = createPrismaUploadLimiter({ sitepingUploadWindow: windows }, { maxUploads: 5, now: () => T0 });
    const results = await Promise.all(Array.from({ length: 8 }, () => limiter.take("project:p", 1)));
    expect(results.filter((result) => result === null)).toHaveLength(5);
  });

  it("counts in the process, said once, when the table is missing", async () => {
    const windows = fakeWindows();
    windows.updateMany.mockRejectedValue(
      Object.assign(new Error("The table `SitepingUploadWindow` does not exist"), { code: "P2021" }),
    );
    const onError = vi.fn();
    const limiter = createPrismaUploadLimiter(
      { sitepingUploadWindow: windows },
      { maxUploads: 1, onError, now: () => T0 },
    );
    expect(await limiter.take("project:p", 1)).toBeNull();
    expect(await limiter.take("project:p", 1)).not.toBeNull();
    expect(onError).toHaveBeenCalledTimes(1);
  });
});
