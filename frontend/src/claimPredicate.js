import * as StellarSdk from "@stellar/stellar-sdk";

/**
 * Claim-predicate model for claimable balances (#776).
 *
 * Node shapes (plain JSON, safe to store in form state):
 *   { type: "unconditional" }
 *   { type: "absBefore", time: "<unix seconds>" }
 *   { type: "relBefore", seconds: "<seconds after creation>" }
 *   { type: "not", child }
 *   { type: "and" | "or", children: [left, right] }
 *
 * Protocol limits (CAP-0023): at most 10 claimants per balance and
 * predicates nested at most 4 levels deep (a leaf is depth 1).
 */
export const MAX_CLAIMANTS = 10;
export const MAX_PREDICATE_DEPTH = 4;

const MAX_I64 = 9223372036854775807n;

export const unconditional = () => ({ type: "unconditional" });
export const absBefore = (time) => ({ type: "absBefore", time: String(time) });
export const relBefore = (seconds) => ({
  type: "relBefore",
  seconds: String(seconds),
});
export const not = (child) => ({ type: "not", child });
export const and = (left, right) => ({ type: "and", children: [left, right] });
export const or = (left, right) => ({ type: "or", children: [left, right] });

/** Presets for the common shapes named in #776. */
export const predicatePresets = {
  /** Claimable only inside [startSec, endSec). */
  window: (startSec, endSec) =>
    and(not(absBefore(startSec)), absBefore(endSec)),
  /** Claimable only after `delaySec` from creation, with no deadline. */
  afterDelay: (delaySec) => not(relBefore(delaySec)),
  /** Claimable until an absolute deadline. */
  untilDeadline: (deadlineSec) => absBefore(deadlineSec),
  /** Claimable after an absolute time, with no deadline. */
  afterTime: (startSec) => not(absBefore(startSec)),
};

function parseSeconds(value, label) {
  const text = String(value ?? "").trim();
  if (!/^-?\d+$/.test(text)) {
    throw new Error(`${label} must be an integer number of seconds.`);
  }
  const parsed = BigInt(text);
  if (parsed > MAX_I64 || parsed < -MAX_I64 - 1n) {
    throw new Error(`${label} is outside the signed 64-bit range.`);
  }
  return parsed;
}

export function predicateDepth(node) {
  if (!node || typeof node !== "object") return 0;
  if (node.type === "not") return 1 + predicateDepth(node.child);
  if (node.type === "and" || node.type === "or") {
    const children = Array.isArray(node.children) ? node.children : [];
    return 1 + Math.max(0, ...children.map(predicateDepth));
  }
  return 1;
}

/** Throws with a user-facing message when the tree is not encodable. */
export function validatePredicate(node, depth = 1) {
  if (!node || typeof node !== "object" || Array.isArray(node)) {
    throw new Error("Claim predicate is malformed.");
  }
  if (depth > MAX_PREDICATE_DEPTH) {
    throw new Error(
      `Claim predicates may nest at most ${MAX_PREDICATE_DEPTH} levels deep.`
    );
  }
  switch (node.type) {
    case "unconditional":
      return node;
    case "absBefore":
      parseSeconds(node.time, "Absolute claim time");
      return node;
    case "relBefore": {
      const seconds = parseSeconds(node.seconds, "Relative claim time");
      if (seconds < 0n) {
        throw new Error("Relative claim time must not be negative.");
      }
      return node;
    }
    case "not":
      validatePredicate(node.child, depth + 1);
      return node;
    case "and":
    case "or": {
      if (!Array.isArray(node.children) || node.children.length !== 2) {
        throw new Error(`"${node.type}" predicates need exactly two sides.`);
      }
      node.children.forEach((child) => validatePredicate(child, depth + 1));
      return node;
    }
    default:
      throw new Error(`Unknown claim predicate type: ${node.type}`);
  }
}

export function isValidPredicate(node) {
  try {
    validatePredicate(node);
    return true;
  } catch {
    return false;
  }
}

/** Encode a model node as an SDK (XDR) claim predicate. */
export function predicateToXdr(node) {
  validatePredicate(node);
  switch (node.type) {
    case "unconditional":
      return StellarSdk.Claimant.predicateUnconditional();
    case "absBefore":
      return StellarSdk.Claimant.predicateBeforeAbsoluteTime(
        String(parseSeconds(node.time, "Absolute claim time"))
      );
    case "relBefore":
      return StellarSdk.Claimant.predicateBeforeRelativeTime(
        String(parseSeconds(node.seconds, "Relative claim time"))
      );
    case "not":
      return StellarSdk.Claimant.predicateNot(predicateToXdr(node.child));
    case "and":
      return StellarSdk.Claimant.predicateAnd(
        predicateToXdr(node.children[0]),
        predicateToXdr(node.children[1])
      );
    case "or":
      return StellarSdk.Claimant.predicateOr(
        predicateToXdr(node.children[0]),
        predicateToXdr(node.children[1])
      );
    default:
      throw new Error(`Unknown claim predicate type: ${node.type}`);
  }
}

/** Decode an SDK (XDR) claim predicate back into the model. */
export function predicateFromXdr(xdrPredicate) {
  if (!xdrPredicate || typeof xdrPredicate.switch !== "function") {
    throw new Error("Claim predicate is malformed.");
  }
  switch (xdrPredicate.switch().name) {
    case "claimPredicateUnconditional":
      return unconditional();
    case "claimPredicateBeforeAbsoluteTime":
      return absBefore(xdrPredicate.absBefore().toString());
    case "claimPredicateBeforeRelativeTime":
      return relBefore(xdrPredicate.relBefore().toString());
    case "claimPredicateNot":
      return not(predicateFromXdr(xdrPredicate.notPredicate()));
    case "claimPredicateAnd":
      return and(
        ...xdrPredicate.andPredicates().map(predicateFromXdr)
      );
    case "claimPredicateOr":
      return or(...xdrPredicate.orPredicates().map(predicateFromXdr));
    default:
      throw new Error("Claim predicate is malformed.");
  }
}

/**
 * Parse Horizon's JSON predicate form into the model.
 * Returns null for malformed input (the only "unknown" case).
 */
export function predicateFromHorizonJson(json) {
  try {
    if (!json || typeof json !== "object" || Array.isArray(json)) return null;
    const keys = Object.keys(json);
    if (keys.length !== 1) return null;
    const [key] = keys;
    if (key === "unconditional") {
      return json.unconditional === true ? unconditional() : null;
    }
    if (key === "abs_before") {
      const ms = Date.parse(json.abs_before);
      if (Number.isNaN(ms)) return null;
      return absBefore(String(Math.floor(ms / 1000)));
    }
    if (key === "rel_before") {
      const seconds = parseSeconds(json.rel_before, "Relative claim time");
      if (seconds < 0n) return null;
      return relBefore(String(seconds));
    }
    if (key === "not") {
      const child = predicateFromHorizonJson(json.not);
      return child ? not(child) : null;
    }
    if (key === "and" || key === "or") {
      if (!Array.isArray(json[key]) || json[key].length !== 2) return null;
      const children = json[key].map(predicateFromHorizonJson);
      if (children.some((child) => !child)) return null;
      return { type: key, children };
    }
    return null;
  } catch {
    return null;
  }
}

/** Render the model in Horizon's JSON form (abs times as ISO strings). */
export function predicateToHorizonJson(node) {
  validatePredicate(node);
  switch (node.type) {
    case "unconditional":
      return { unconditional: true };
    case "absBefore": {
      const seconds = parseSeconds(node.time, "Absolute claim time");
      const ms = Number(seconds) * 1000;
      if (!Number.isSafeInteger(ms) || Math.abs(ms) > 8.64e15) {
        throw new Error("Absolute claim time is outside the date range.");
      }
      return { abs_before: new Date(ms).toISOString() };
    }
    case "relBefore":
      return { rel_before: String(parseSeconds(node.seconds, "Relative")) };
    case "not":
      return { not: predicateToHorizonJson(node.child) };
    case "and":
    case "or":
      return { [node.type]: node.children.map(predicateToHorizonJson) };
    default:
      throw new Error(`Unknown claim predicate type: ${node.type}`);
  }
}

// --- Evaluation -----------------------------------------------------------
// A predicate's truth over time is a set of half-open intervals
// [startSec, endSec) in unix seconds; null bounds are unbounded.
// BigInt bounds keep times beyond the JS date range exact.

function normalizeIntervals(intervals) {
  const sorted = intervals
    .filter(
      ([start, end]) => start === null || end === null || start < end
    )
    .sort((a, b) => {
      if (a[0] === null) return -1;
      if (b[0] === null) return 1;
      return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
    });
  const merged = [];
  for (const [start, end] of sorted) {
    const last = merged[merged.length - 1];
    if (last && (last[1] === null || start === null || start <= last[1])) {
      if (last[1] !== null && (end === null || end > last[1])) last[1] = end;
    } else {
      merged.push([start, end]);
    }
  }
  return merged;
}

function complement(intervals) {
  const result = [];
  let cursor = null; // start of the current gap; null = -infinity
  for (const [start, end] of intervals) {
    if (start !== null) result.push([cursor, start]);
    if (end === null) return normalizeIntervals(result);
    cursor = end;
  }
  result.push([cursor, null]);
  return normalizeIntervals(result);
}

function intersect(a, b) {
  const result = [];
  for (const [aStart, aEnd] of a) {
    for (const [bStart, bEnd] of b) {
      const start =
        aStart === null ? bStart : bStart === null ? aStart : aStart > bStart ? aStart : bStart;
      const end =
        aEnd === null ? bEnd : bEnd === null ? aEnd : aEnd < bEnd ? aEnd : bEnd;
      result.push([start, end]);
    }
  }
  return normalizeIntervals(result);
}

/**
 * Truth intervals for a predicate, or null when they cannot be known
 * (a relative predicate without the balance's creation time).
 */
export function predicateIntervals(node, createdAtSec = null) {
  validatePredicate(node);
  switch (node.type) {
    case "unconditional":
      return [[null, null]];
    case "absBefore":
      return [[null, parseSeconds(node.time, "Absolute claim time")]];
    case "relBefore": {
      if (createdAtSec === null || createdAtSec === undefined) return null;
      const created = parseSeconds(createdAtSec, "Creation time");
      return [[null, created + parseSeconds(node.seconds, "Relative")]];
    }
    case "not": {
      const child = predicateIntervals(node.child, createdAtSec);
      return child === null ? null : complement(child);
    }
    case "and":
    case "or": {
      const [left, right] = node.children.map((child) =>
        predicateIntervals(child, createdAtSec)
      );
      if (left === null || right === null) return null;
      return node.type === "and"
        ? intersect(left, right)
        : normalizeIntervals([...left, ...right]);
    }
    default:
      throw new Error(`Unknown claim predicate type: ${node.type}`);
  }
}

function toIso(seconds) {
  if (seconds === null) return null;
  const ms = Number(seconds) * 1000;
  if (!Number.isSafeInteger(ms) || Math.abs(ms) > 8.64e15) return null;
  return new Date(ms).toISOString();
}

/**
 * Evaluate a predicate at `nowSec` (unix seconds; number or string).
 * `createdAtSec` is the balance creation ledger time, needed only for
 * relative predicates.
 *
 * @returns {{ status: "claimable-now"|"claimable-from"|"claimable-until"|"never"|"unknown",
 *   claimableNow: boolean, from: string|null, until: string|null,
 *   fromSec: string|null, untilSec: string|null }}
 */
export function evaluatePredicate(node, nowSec, createdAtSec = null) {
  const unknown = {
    status: "unknown",
    claimableNow: false,
    from: null,
    until: null,
    fromSec: null,
    untilSec: null,
  };
  let intervals;
  let now;
  try {
    intervals = predicateIntervals(node, createdAtSec);
    now = parseSeconds(
      typeof nowSec === "number" ? String(Math.floor(nowSec)) : nowSec,
      "Current time"
    );
  } catch {
    return unknown;
  }
  if (intervals === null) return unknown;
  if (intervals.length === 0) return { ...unknown, status: "never" };

  for (const [start, end] of intervals) {
    if ((start === null || now >= start) && (end === null || now < end)) {
      return {
        status: end === null ? "claimable-now" : "claimable-until",
        claimableNow: true,
        from: toIso(start),
        until: toIso(end),
        fromSec: start === null ? null : String(start),
        untilSec: end === null ? null : String(end),
      };
    }
    if (start !== null && now < start) {
      return {
        status: "claimable-from",
        claimableNow: false,
        from: toIso(start),
        until: toIso(end),
        fromSec: String(start),
        untilSec: end === null ? null : String(end),
      };
    }
  }
  // Every interval is in the past: it can never be claimed (any more).
  return { ...unknown, status: "never" };
}

/** True when no future time satisfies the predicate. */
export function predicateNeverSatisfiable(node, createdAtSec = null) {
  const intervals = predicateIntervals(node, createdAtSec);
  return intervals !== null && intervals.length === 0;
}

/**
 * Last second at which anyone in `claimants` ([{destination, predicate}])
 * can still claim, or null when someone can claim forever / unknown.
 */
export function claimantsUnclaimableAfter(claimants, createdAtSec = null) {
  let latest = null;
  for (const claimant of claimants) {
    const intervals = predicateIntervals(claimant.predicate, createdAtSec);
    if (intervals === null) return null;
    for (const [, end] of intervals) {
      if (end === null) return null;
      if (latest === null || end > latest) latest = end;
    }
  }
  return latest === null ? null : String(latest);
}

/**
 * Pre-sign warnings for a claimant set: duplicates, predicates that can
 * never be satisfied, and funds becoming unclaimable by anyone.
 * Relative predicates are evaluated against `assumedCreatedAtSec`
 * (defaults to now, i.e. "created in the next ledger").
 */
export function claimantWarnings(claimants, assumedCreatedAtSec) {
  const warnings = [];
  const seen = new Set();
  for (const claimant of claimants) {
    if (seen.has(claimant.destination)) {
      warnings.push(
        `Duplicate claimant ${claimant.destination}: only the first matching predicate matters to the network, remove the duplicate.`
      );
    }
    seen.add(claimant.destination);
    if (predicateNeverSatisfiable(claimant.predicate, assumedCreatedAtSec)) {
      warnings.push(
        `The predicate for ${claimant.destination} can never be satisfied.`
      );
    }
  }
  const unclaimableAfter = claimantsUnclaimableAfter(
    claimants,
    assumedCreatedAtSec
  );
  if (unclaimableAfter !== null) {
    const when = toIso(BigInt(unclaimableAfter));
    warnings.push(
      `After ${when ?? `unix time ${unclaimableAfter}`} nobody will be able to claim these funds; add a fallback claimant (for example yourself) to recover them.`
    );
  }
  return warnings;
}

/** Reserve locked by a claimable balance: one base reserve per claimant. */
export function claimableReserveStroops(claimantCount, baseReserveStroops) {
  const count = Number(claimantCount);
  if (!Number.isInteger(count) || count < 1 || count > MAX_CLAIMANTS) {
    throw new Error(`A balance needs 1–${MAX_CLAIMANTS} claimants.`);
  }
  return BigInt(count) * BigInt(baseReserveStroops);
}

// --- Rendering ------------------------------------------------------------

function formatTime(secondsText) {
  const iso = toIso(BigInt(secondsText));
  return iso ? new Date(iso).toLocaleString() : `unix time ${secondsText}`;
}

/** One plain-language sentence describing when claiming is allowed. */
export function describePredicate(node) {
  validatePredicate(node);
  switch (node.type) {
    case "unconditional":
      return "claimable at any time";
    case "absBefore":
      return `claimable before ${formatTime(node.time)}`;
    case "relBefore":
      return `claimable within ${node.seconds} seconds of creation`;
    case "not": {
      const child = node.child;
      if (child.type === "absBefore") {
        return `claimable from ${formatTime(child.time)} onwards`;
      }
      if (child.type === "relBefore") {
        return `claimable from ${child.seconds} seconds after creation onwards`;
      }
      if (child.type === "unconditional") return "never claimable";
      return `claimable except when (${describePredicate(child)})`;
    }
    case "and":
      return node.children.map((c) => `(${describePredicate(c)})`).join(" and ");
    case "or":
      return node.children.map((c) => `(${describePredicate(c)})`).join(" or ");
    default:
      throw new Error(`Unknown claim predicate type: ${node.type}`);
  }
}

/** Indented tree lines for list rendering. */
export function predicateTreeLines(node, indent = "") {
  validatePredicate(node);
  switch (node.type) {
    case "unconditional":
      return [`${indent}unconditional`];
    case "absBefore":
      return [`${indent}before ${formatTime(node.time)}`];
    case "relBefore":
      return [`${indent}within ${node.seconds}s of creation`];
    case "not":
      return [`${indent}NOT`, ...predicateTreeLines(node.child, `${indent}  `)];
    case "and":
    case "or":
      return [
        `${indent}${node.type.toUpperCase()}`,
        ...node.children.flatMap((child) =>
          predicateTreeLines(child, `${indent}  `)
        ),
      ];
    default:
      throw new Error(`Unknown claim predicate type: ${node.type}`);
  }
}
