/**
 * Shared key/value helpers used by both store drivers.
 *
 * Keys are non-empty strings. Values are JSON-serialisable. Range scans are
 * lexicographic and half-open: `[start, end)`.
 */

/**
 * @param {unknown} key
 * @returns {string}
 */
export function assertKey(key) {
  if (typeof key !== "string" || key.length === 0) {
    throw new TypeError("Store keys must be non-empty strings.");
  }
  return key;
}

/**
 * Clone a JSON-serialisable value so callers cannot mutate stored state.
 *
 * @template T
 * @param {T} value
 * @returns {T}
 */
export function cloneValue(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

/**
 * @param {Iterable<string>} keys
 * @param {{ start?: string, end?: string, prefix?: string, limit?: number }} [query]
 * @returns {string[]}
 */
export function orderedKeys(keys, query = {}) {
  const start = query.start ?? "";
  const end = query.end;
  const prefix = query.prefix;
  const limit =
    query.limit === undefined || query.limit === Infinity
      ? Infinity
      : Number(query.limit);

  if (limit !== Infinity && (!Number.isFinite(limit) || limit < 0)) {
    throw new TypeError("Range scan limit must be a non-negative number.");
  }

  const selected = [];
  for (const key of [...keys].sort()) {
    if (prefix !== undefined && !key.startsWith(prefix)) continue;
    if (key < start) continue;
    if (end !== undefined && key >= end) continue;
    selected.push(key);
    if (selected.length >= limit) break;
  }
  return selected;
}

