import { describe, expect, it, vi } from "vitest";
import { createSchemaProbe, SCHEMA_PROBE_RECHECK_MS } from "../src/schema-probe.js";

describe("createSchemaProbe", () => {
  it("asks the database once while the columns exist, and trusts it from then on", async () => {
    const probe = vi.fn(async () => true);
    const columns = createSchemaProbe({ probe });
    expect(await columns.ready()).toBe(true);
    expect(await columns.ready()).toBe(true);
    expect(probe).toHaveBeenCalledOnce();
  });

  it("asks again after the recheck interval while they are missing, and warns once", async () => {
    let time = 0;
    let migrated = false;
    const probe = vi.fn(async () => migrated);
    const onMissing = vi.fn();
    const columns = createSchemaProbe({ probe, onMissing, now: () => time });

    expect(await columns.ready()).toBe(false);
    time = SCHEMA_PROBE_RECHECK_MS - 1;
    expect(await columns.ready()).toBe(false);
    expect(probe).toHaveBeenCalledOnce();

    time = SCHEMA_PROBE_RECHECK_MS;
    expect(await columns.ready()).toBe(false);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(onMissing).toHaveBeenCalledOnce();

    migrated = true;
    time = 2 * SCHEMA_PROBE_RECHECK_MS;
    expect(await columns.ready()).toBe(true);
    expect(await columns.ready()).toBe(true);
    expect(probe).toHaveBeenCalledTimes(3);
  });

  it("shares one round trip between concurrent callers, and caches nothing when the probe fails", async () => {
    let fail = true;
    const probe = vi.fn(async () => {
      if (fail) throw new Error("database down");
      return true;
    });
    const columns = createSchemaProbe({ probe });
    const answers = await Promise.allSettled([columns.ready(), columns.ready(), columns.ready()]);
    expect(answers.every((answer) => answer.status === "rejected")).toBe(true);
    expect(probe).toHaveBeenCalledOnce();
    fail = false;
    expect(await columns.ready()).toBe(true);
    expect(probe).toHaveBeenCalledTimes(2);
  });
});
