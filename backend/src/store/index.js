import path from "node:path";
import { createMemoryStore } from "./memoryStore.js";
import { createFileStore } from "./fileStore.js";
import { migrate, CURRENT_SCHEMA_VERSION, MIGRATIONS, readVersion } from "./migrate.js";
import { StoreIoError } from "./errors.js";

export { createMemoryStore } from "./memoryStore.js";
export { createFileStore } from "./fileStore.js";
export { migrate, CURRENT_SCHEMA_VERSION, MIGRATIONS, readVersion } from "./migrate.js";
export {
  StoreVersionError,
  StoreLockedError,
  StoreIoError,
} from "./errors.js";

const DEFAULT_STORE_PATH = path.join("data", "kitewell-store.json");

/**
 * Open the store selected by environment variables.
 *
 * `STORE_DRIVER=memory` skips the filesystem (tests). Any other value,
 * including unset, uses the file driver at `STORE_PATH`.
 *
 * @param {Record<string, string|undefined>} [env]
 */
export function openStore(env = process.env) {
  const driver = String(env.STORE_DRIVER || "file").trim().toLowerCase() || "file";

  if (driver === "memory") {
    return createMemoryStore();
  }

  if (driver !== "file") {
    throw new StoreIoError(
      `Unsupported STORE_DRIVER "${driver}". Use "file" or "memory".`,
    );
  }

  const storePath =
    typeof env.STORE_PATH === "string" && env.STORE_PATH.trim() !== ""
      ? env.STORE_PATH.trim()
      : DEFAULT_STORE_PATH;

  return createFileStore({ path: storePath });
}

/**
 * Open the configured store and apply pending migrations.
 *
 * @param {Record<string, string|undefined>} [env]
 */
export async function openAndMigrate(env = process.env) {
  const store = openStore(env);
  try {
    const result = await migrate(store);
    return { store, migration: result };
  } catch (err) {
    await store.close();
    throw err;
  }
}
