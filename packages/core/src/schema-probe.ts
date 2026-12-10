/**
 * Whether a database holds the columns a release added — asked by the SQL
 * stores before they read or write them, so a deploy that ships before its
 * migration keeps working without them instead of failing every query.
 */

/** How long a store trusts a "the columns are missing" answer before asking the database again. */
export const SCHEMA_PROBE_RECHECK_MS = 30_000;

export interface SchemaProbe {
  /**
   * Whether the columns exist. `true` is final (columns do not go away); a
   * `false` is asked again after the recheck interval, so a migration applied
   * while the server runs takes effect without a restart. Concurrent callers
   * share one database round trip. Rejects when the probe failed for another
   * reason (the database is down): nothing is cached then.
   */
  ready(): Promise<boolean>;
}

/**
 * A cached {@link SchemaProbe} over `probe`, a query that resolves `false`
 * when the columns are missing.
 *
 * @param options.onMissing - Called the first time the columns are found missing — log the migration to run.
 */
export function createSchemaProbe({
  probe,
  onMissing,
  recheckMs = SCHEMA_PROBE_RECHECK_MS,
  now = Date.now,
}: {
  probe: () => Promise<boolean>;
  onMissing?: (() => void) | undefined;
  recheckMs?: number | undefined;
  now?: (() => number) | undefined;
}): SchemaProbe {
  let present = false;
  let missingSince: number | null = null;
  let warned = false;
  let pending: Promise<boolean> | null = null;
  return {
    ready() {
      if (present) return Promise.resolve(true);
      if (missingSince !== null && now() - missingSince < recheckMs) return Promise.resolve(false);
      pending ??= probe()
        .then((found) => {
          if (found) {
            present = true;
            missingSince = null;
          } else {
            missingSince = now();
            if (!warned) {
              warned = true;
              onMissing?.();
            }
          }
          return found;
        })
        .finally(() => {
          pending = null;
        });
      return pending;
    },
  };
}
