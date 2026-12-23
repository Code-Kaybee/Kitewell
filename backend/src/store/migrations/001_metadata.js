/** Reserved keys written by the migration runner itself. */
export const SCHEMA_VERSION_KEY = "meta:schema_version";
export const SCHEMA_APPLIED_AT_KEY = "meta:schema_applied_at";

/**
 * First migration: metadata only. Feature tables (events, cursors, quotas)
 * belong in later numbered modules.
 *
 * @param {{ put: Function, get: Function }} store
 */
export async function up(store) {
  const existing = store.get(SCHEMA_APPLIED_AT_KEY);
  if (existing === undefined) {
    store.put(SCHEMA_APPLIED_AT_KEY, { created: true });
  }
}

export const version = 1;
export const name = "metadata";
