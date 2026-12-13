import { createRequire } from "node:module";
import { inspect } from "node:util";
import { DrizzleQueryError } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { withDriverErrors } from "../src/shared/errors.js";
import type { SitepingSqlGateway } from "../src/shared/gateway.js";

describe("withDriverErrors", () => {
  it("keeps the parameters out of a query error thrown by another copy of drizzle-orm", async () => {
    // drizzle-orm's CommonJS build, next to the ESM one the store imports: a database built by
    // one copy of drizzle-orm throws a DrizzleQueryError that is no instance of the other's.
    const foreignDrizzle = createRequire(import.meta.url)("drizzle-orm") as {
      DrizzleQueryError: typeof DrizzleQueryError;
    };
    const parameters = ["jeanne.private@example.com", "private-message"];
    const driverError = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), { code: "ECONNREFUSED" });
    const queryError = new foreignDrizzle.DrizzleQueryError(
      "insert into feedbacks values ($1, $2)",
      parameters,
      driverError,
    );
    const gateway = withDriverErrors({
      findProjectName: () => Promise.reject(queryError),
    } as Partial<SitepingSqlGateway> as SitepingSqlGateway);

    const failure = await gateway.findProjectName("id").then(
      () => null,
      (error: unknown) => error,
    );

    expect(queryError).not.toBeInstanceOf(DrizzleQueryError);
    expect(failure).toMatchObject({ message: driverError.message, code: "ECONNREFUSED" });
    const logged = inspect(failure, { depth: null, showHidden: true });
    for (const secret of parameters) expect(logged).not.toContain(secret);
  });
});

describe("withDriverErrors — a schema behind the tables", () => {
  const failing = (error: unknown) =>
    withDriverErrors({ findProjectName: async () => Promise.reject(error) } as unknown as SitepingSqlGateway);

  it("names the migration for an undefined table or column, keeping the driver's error as the cause", async () => {
    for (const driverError of [
      Object.assign(new Error('column "attachments" does not exist'), { code: "42703" }),
      Object.assign(new Error('relation "siteping_comments" does not exist'), { code: "42P01" }),
      Object.assign(new Error("SQLITE_ERROR: no such column: attachments"), { code: "SQLITE_ERROR" }),
    ]) {
      const rejection = await failing(driverError)
        .findProjectName("id")
        .catch((error: unknown) => error);
      expect((rejection as Error).message).toContain("npx drizzle-kit migrate");
      expect(((rejection as Error).cause as Error).message).toBe(driverError.message);
    }
  });

  it("leaves any other failure as it was", async () => {
    const other = Object.assign(new Error("duplicate key value"), { code: "23505" });
    const rejection = await failing(other)
      .findProjectName("id")
      .catch((error: unknown) => error);
    expect((rejection as Error).message).toBe("duplicate key value");
  });
});
