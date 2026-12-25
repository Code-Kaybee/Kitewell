import {
  AUDIT_GENESIS_HASH,
  AUDIT_META_KEY,
} from "../../auditLog.js";

/**
 * Second migration: initialise the audit-log chain metadata. Entries live
 * under `audit:entry:<sequence>` and are append-only; the meta key records the
 * head sequence, head hash and first retained sequence.
 *
 * @param {{ get: Function, put: Function }} store
 */
export async function up(store) {
  if (store.get(AUDIT_META_KEY) === undefined) {
    store.put(AUDIT_META_KEY, {
      seq: 0,
      hash: AUDIT_GENESIS_HASH,
      retainedFrom: 1,
    });
  }
}

export const version = 2;
export const name = "audit_log";
