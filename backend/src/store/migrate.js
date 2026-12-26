import { StoreVersionError } from "./errors.js";
import * as migration001 from "./migrations/001_metadata.js";
import * as migration002 from "./migrations/002_audit_log.js";

/** Ordered migration modules. Append; never rewrite a published version. */
export const MIGRATIONS = [migration001, migration002];

export const CURRENT_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;

/**
 * Apply pending migrations in order. A failed migration rolls back so the
 * stored version stays at the last successful module. A store whose version
 * is ahead of this process refuses to start.
 *
 * @param {object} store
 * @param {{ migrations?: typeof MIGRATIONS }} [options]
 * @returns {Promise<{ from: number, to: number, applied: number[] }>}
 */
export async function migrate(store, { migrations = MIGRATIONS } = {}) {
  const expected = migrations.length === 0 ? 0 : migrations[migrations.length - 1].version;
  const current = readVersion(store);

  if (current > expected) {
    throw new StoreVersionError(current, expected);
  }

  const applied = [];
  let version = current;
  for (const migration of migrations) {
    if (migration.version <= version) continue;
    if (migration.version !== version + 1) {
      throw new Error(
        `Migration versions must be contiguous; found ${migration.version} after ${version}.`,
      );
    }

    await store.transaction(async (tx) => {
      await migration.up(tx);
      tx.put(migration001.SCHEMA_VERSION_KEY, migration.version);
    });
    version = migration.version;
    applied.push(migration.version);
  }

  return { from: current, to: readVersion(store), applied };
}

/**
 * @param {object} store
 * @returns {number}
 */
export function readVersion(store) {
  const raw = store.get(migration001.SCHEMA_VERSION_KEY);
  if (raw === undefined || raw === null) return 0;
  const version = Number(raw);
  if (!Number.isInteger(version) || version < 0) {
    throw new Error(`Store schema version is corrupt: ${String(raw)}`);
  }
  return version;
}
