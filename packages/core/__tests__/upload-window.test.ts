import { describe, expect, it, vi } from "vitest";
import { type CountUpload, createSharedUploadLimiter, type UploadWindowCount } from "../src/upload-window.js";

const HOUR = 60 * 60 * 1000;
const T0 = Date.parse("2026-12-12T14:20:00Z");
const WINDOW_START = Date.parse("2026-12-12T14:00:00Z");

/** A table in memory with the semantics an adapter's statement has. */
function memoryTable() {
  const rows = new Map<string, { uploads: number; bytes: number; expiresAt: Date }>();
  const calls: UploadWindowCount[] = [];
  const count: CountUpload = async (window) => {
    calls.push(window);
    const row = rows.get(window.id) ?? { uploads: 0, bytes: 0, expiresAt: window.expiresAt };
    if (row.uploads >= window.maxUploads || row.bytes > window.maxBytes - window.bytes) return false;
    rows.set(window.id, { ...row, uploads: row.uploads + 1, bytes: row.bytes + window.bytes });
    return true;
  };
  return { rows, calls, count };
}

describe("createSharedUploadLimiter", () => {
  it("counts in windows aligned on the clock, and says when the next one opens", async () => {
    const table = memoryTable();
    let time = T0;
    const limiter = createSharedUploadLimiter(table.count, { maxUploads: 2, now: () => time });
    expect(await limiter.take("project:p", 5)).toBeNull();
    expect(await limiter.take("project:p", 5)).toBeNull();
    expect(await limiter.take("project:p", 5)).toBe(40 * 60 * 1000);
    const [first] = table.calls;
    expect(first?.startsAt.getTime()).toBe(WINDOW_START);
    expect(first?.expiresAt.getTime()).toBe(WINDOW_START + HOUR);
    expect(first).toMatchObject({ bytes: 5, maxUploads: 2, maxBytes: 2 * 1024 * 1024 * 1024 });

    time = WINDOW_START + HOUR;
    expect(await limiter.take("project:p", 5)).toBeNull();
    expect(table.calls.at(-1)?.id).not.toBe(first?.id);
  });

  it("names a window's row by a fixed-length hash of its key and its start", async () => {
    const table = memoryTable();
    const limiter = createSharedUploadLimiter(table.count, { now: () => T0 });
    await limiter.take(`ip:${"x".repeat(10_000)}`, 1);
    await limiter.take("project:p", 1);
    for (const { id } of table.calls) expect(id).toMatch(new RegExp(`^[a-f0-9]{40}:${WINDOW_START}$`));
    expect(table.calls[0]?.id).not.toBe(table.calls[1]?.id);
  });

  it("refuses an upload larger than the whole budget without asking the table", async () => {
    const table = memoryTable();
    const limiter = createSharedUploadLimiter(table.count, { maxBytes: 100, now: () => T0 });
    expect(await limiter.take("project:p", 101)).toBe(40 * 60 * 1000);
    expect(table.calls).toEqual([]);
  });

  it("counts in the process while the table cannot be reached, said once, and back to it once it can", async () => {
    let reachable = false;
    const table = memoryTable();
    const onError = vi.fn();
    const count: CountUpload = (window) =>
      reachable ? table.count(window) : Promise.reject(new Error('relation "siteping_upload_windows" does not exist'));
    const limiter = createSharedUploadLimiter(count, { maxUploads: 2, onError, now: () => T0 });
    expect(await limiter.take("project:p", 1)).toBeNull();
    expect(await limiter.take("project:p", 1)).toBeNull();
    expect(await limiter.take("project:p", 1)).not.toBeNull();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(String(onError.mock.calls[0]?.[0])).toContain("does not exist");

    reachable = true;
    expect(await limiter.take("project:p", 1)).toBeNull();
    expect(table.calls).toHaveLength(1);
  });

  it("refuses limits that could not enforce anything", () => {
    const { count } = memoryTable();
    expect(() => createSharedUploadLimiter(count, { maxUploads: 0 })).toThrow(/maxUploads/);
    expect(() => createSharedUploadLimiter(count, { maxBytes: 1.5 })).toThrow(/maxBytes/);
    expect(() => createSharedUploadLimiter(count, { windowMs: -1 })).toThrow(/windowMs/);
  });
});
