import { PGlite } from "@electric-sql/pglite";
import { createClient } from "@libsql/client";
import { pushSchema, pushSQLiteSchema } from "drizzle-kit/api";
import { sql } from "drizzle-orm";
import { drizzle as drizzleLibSQL } from "drizzle-orm/libsql";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createLibSQLUploadLimiter, createSitepingSqliteUploadWindowsTable } from "../src/libsql/index.js";
import { createPgUploadLimiter, createSitepingPgUploadWindowsTable } from "../src/pg/index.js";

const HOUR = 60 * 60 * 1000;
/** 14:20 — inside the 14:00 to 15:00 window. */
const T0 = Date.parse("2026-12-12T14:20:00Z");

type Limiter = { take(key: string, bytes: number): Promise<number | null> };
type MakeLimiter = (options: {
  maxUploads?: number;
  maxBytes?: number;
  now: () => number;
  onError?: (error: unknown) => void;
}) => Limiter;

interface Dialect {
  name: string;
  /** A fresh database with the table, a limiter factory over it, and its row count. */
  open(): Promise<{ limiter: MakeLimiter; rows: () => Promise<number>; close: () => Promise<void> }>;
  /** A limiter over a database without the table. */
  unmigrated(onError: (error: unknown) => void, now: () => number): Promise<Limiter>;
}

const pg: Dialect = {
  name: "PostgreSQL (PGlite)",
  async open() {
    const client = new PGlite();
    const db = drizzlePglite(client);
    const table = createSitepingPgUploadWindowsTable();
    await (await pushSchema({ table }, db as never)).apply();
    return {
      limiter: (options) => createPgUploadLimiter(db, table, options),
      rows: async () => (await db.select().from(table)).length,
      close: () => client.close(),
    };
  },
  async unmigrated(onError, now) {
    return createPgUploadLimiter(drizzlePglite(new PGlite()), createSitepingPgUploadWindowsTable(), {
      onError,
      now,
      maxUploads: 2,
    });
  },
};

const sqlite: Dialect = {
  name: "SQLite (libSQL)",
  async open() {
    const client = createClient({ url: ":memory:" });
    const db = drizzleLibSQL(client);
    const table = createSitepingSqliteUploadWindowsTable();
    await (await pushSQLiteSchema({ table }, db as never)).apply();
    return {
      limiter: (options) => createLibSQLUploadLimiter(db, table, options),
      rows: async () => (await db.select().from(table)).length,
      close: async () => client.close(),
    };
  },
  async unmigrated(onError, now) {
    return createLibSQLUploadLimiter(
      drizzleLibSQL(createClient({ url: ":memory:" })),
      createSitepingSqliteUploadWindowsTable(),
      { onError, now, maxUploads: 2 },
    );
  },
};

describe.each([pg, sqlite])("shared upload limiter — $name", (dialect) => {
  const opened: Array<() => Promise<void>> = [];
  afterAll(async () => {
    for (const close of opened) await close();
  });
  const open = async () => {
    const database = await dialect.open();
    opened.push(database.close);
    return database;
  };

  it("holds one budget across instances: two limiters over the same table share the count", async () => {
    const { limiter } = await open();
    const now = () => T0;
    const instanceA = limiter({ maxUploads: 3, now });
    const instanceB = limiter({ maxUploads: 3, now });
    expect(await instanceA.take("project:p", 10)).toBeNull();
    expect(await instanceB.take("project:p", 10)).toBeNull();
    expect(await instanceA.take("project:p", 10)).toBeNull();
    // The fourth, on either instance: refused until the window ends at 15:00.
    expect(await instanceB.take("project:p", 10)).toBe(40 * 60 * 1000);
    expect(await instanceA.take("project:p", 10)).toBe(40 * 60 * 1000);
    // Another key has its own budget.
    expect(await instanceB.take("project:other", 10)).toBeNull();
  });

  it("counts exactly the budget under concurrent uploads", async () => {
    const { limiter } = await open();
    const instances = [limiter({ maxUploads: 5, now: () => T0 }), limiter({ maxUploads: 5, now: () => T0 })];
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, index) => (instances[index % 2] as Limiter).take("project:busy", 1)),
    );
    expect(results.filter((result) => result === null)).toHaveLength(5);
  });

  it("budgets bytes too, and refuses a single upload over the whole budget", async () => {
    const { limiter } = await open();
    const budget = limiter({ maxBytes: 100, now: () => T0 });
    expect(await budget.take("project:p", 60)).toBeNull();
    expect(await budget.take("project:p", 41)).not.toBeNull();
    expect(await budget.take("project:p", 40)).toBeNull();
    expect(await budget.take("project:q", 101)).not.toBeNull();
  });

  it("opens a new window on the hour, and drops the rows of passed ones", async () => {
    const { limiter, rows } = await open();
    let time = T0;
    const budget = limiter({ maxUploads: 1, now: () => time });
    expect(await budget.take("project:p", 1)).toBeNull();
    expect(await budget.take("project:p", 1)).not.toBeNull();
    expect(await rows()).toBe(1);
    time = T0 + HOUR;
    expect(await budget.take("project:p", 1)).toBeNull();
    expect(await rows()).toBe(1);
  });

  it("counts in the process, said once, while the table is missing", async () => {
    const onError = vi.fn();
    const budget = await dialect.unmigrated(onError, () => T0);
    expect(await budget.take("project:p", 1)).toBeNull();
    expect(await budget.take("project:p", 1)).toBeNull();
    expect(await budget.take("project:p", 1)).not.toBeNull();
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("keys a row by a hash of the key, so any key fits its column", async () => {
    const { limiter } = await open();
    const budget = limiter({ maxUploads: 1, now: () => T0 });
    const longKey = `ip:${"f".repeat(5000)}`;
    expect(await budget.take(longKey, 1)).toBeNull();
    expect(await budget.take(longKey, 1)).not.toBeNull();
  });
});

describe("shared upload limiter — the SQL it runs", () => {
  it("is one INSERT … ON CONFLICT DO UPDATE … WHERE per upload", async () => {
    const client = createClient({ url: ":memory:" });
    const statements: string[] = [];
    const db = drizzleLibSQL(client, { logger: { logQuery: (query) => statements.push(query) } });
    const table = createSitepingSqliteUploadWindowsTable();
    await db.run(
      sql`create table ${table} (id text primary key, uploads integer not null, bytes integer not null, expires_at integer not null)`,
    );
    statements.length = 0;
    await createLibSQLUploadLimiter(db, table, { now: () => T0 }).take("project:p", 1);
    await createLibSQLUploadLimiter(db, table, { now: () => T0 }).take("project:p", 1);
    const upserts = statements.filter((statement) => /^insert into/i.test(statement));
    expect(upserts).toHaveLength(2);
    expect(upserts[0]).toMatch(/on conflict \(.*"id"\) do update set .* where .*"uploads" < \? and .*"bytes" <= \?/i);
    client.close();
  });
});
