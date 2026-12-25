import { splitMuxedAddress } from "./muxedAddressSplit.js";

/**
 * Account balance history helpers (issue #854).
 *
 * Everything in this module is pure or talks only to the injected Horizon
 * server object, so tests can use recorded effect and transaction pages.
 * Amounts are kept as BigInt stroops (1 unit = 10,000,000 stroops) from end to
 * end; no floating-point value is used for a balance or a change.
 */

export const STROOPS_PER_UNIT = 10_000_000n;
export const BALANCE_HISTORY_PAGE_SIZE = 200;
export const BALANCE_HISTORY_MAX_PAGES = 10;
export const BALANCE_HISTORY_MAX_TRANSACTION_PAGES = 10;
export const DEFAULT_INTERVAL = "day";
export const HOUR_MS = 60 * 60 * 1000;
export const DAY_MS = 24 * HOUR_MS;
export const MAX_PAGE_CAP_WARNING =
  "Effect history was capped at 10 pages; older changes are not included.";

const SCALE = 7;
const NATIVE = "native";

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function baseAccount(address) {
  if (typeof address !== "string") return address;
  const trimmed = address.trim();
  if (!/^M/.test(trimmed)) return trimmed;
  try {
    return splitMuxedAddress(trimmed).gAddress;
  } catch {
    return trimmed;
  }
}

/**
 * Parse a decimal amount into exact integer stroops.
 *
 * @param {string|number|bigint} value Decimal value, optionally negative.
 * @returns {bigint} Exact amount in stroops.
 * @throws {TypeError|RangeError} When the value is not a decimal with at most
 *   seven fractional digits.
 */
export function parseAmountToStroops(value) {
  if (typeof value === "bigint") return value;
  if (typeof value !== "string" && typeof value !== "number") {
    throw new TypeError("Amount must be a decimal string or number.");
  }
  const text = String(value).trim();
  const match = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(text);
  if (!match) {
    throw new RangeError("Amount must be a decimal number.");
  }
  const fraction = match[3] ?? "";
  if (fraction.length > SCALE) {
    throw new RangeError("Amount has more than seven decimal places.");
  }
  const stroops =
    BigInt(match[2]) * STROOPS_PER_UNIT +
    BigInt((fraction + "0".repeat(SCALE)).slice(0, SCALE));
  return match[1] === "-" ? -stroops : stroops;
}

export const toStroops = parseAmountToStroops;
export const decimalToStroops = parseAmountToStroops;

/**
 * Format integer stroops as a fixed seven-decimal amount string.
 *
 * @param {bigint|number|string} value Exact integer stroops.
 * @returns {string} For example `"12.3450000"` or `"-0.0000100"`.
 */
export function formatStroopsFixed(value) {
  let stroops;
  if (typeof value === "bigint") stroops = value;
  else stroops = BigInt(String(value).trim());
  const sign = stroops < 0n ? "-" : "";
  const absolute = stroops < 0n ? -stroops : stroops;
  const whole = absolute / STROOPS_PER_UNIT;
  const fraction = (absolute % STROOPS_PER_UNIT)
    .toString()
    .padStart(SCALE, "0");
  return `${sign}${whole}.${fraction}`;
}

export const formatAmount = formatStroopsFixed;

/**
 * Normalize the `asset` query value.
 *
 * Accepted values are `native` (or `XLM`), `CODE:ISSUER`, and a liquidity
 * pool share keyed by `pool:<liquidity_pool_id>`.
 */
export function normalizeAsset(value) {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw || raw.toLowerCase() === "native" || raw.toUpperCase() === "XLM") {
    return {
      key: NATIVE,
      code: "XLM",
      issuer: null,
      isNative: true,
      isPoolShare: false,
      poolId: null,
    };
  }
  if (/^pool:/i.test(raw)) {
    const poolId = raw.slice(5).trim();
    if (!poolId) {
      throw new Error("Invalid asset. Pool shares need a pool id.");
    }
    return {
      key: `pool:${poolId}`,
      code: "POOL",
      issuer: null,
      isNative: false,
      isPoolShare: true,
      poolId,
    };
  }
  const separator = raw.indexOf(":");
  if (separator <= 0 || separator === raw.length - 1) {
    throw new Error(
      "Invalid asset. Use native, CODE:ISSUER, or pool:<liquidity_pool_id>."
    );
  }
  const code = raw.slice(0, separator).trim();
  const issuer = raw.slice(separator + 1).trim();
  if (!code || !issuer) {
    throw new Error(
      "Invalid asset. Use native, CODE:ISSUER, or pool:<liquidity_pool_id>."
    );
  }
  return {
    key: `${code}:${issuer}`,
    code,
    issuer,
    isNative: false,
    isPoolShare: false,
    poolId: null,
  };
}

export function normalizeInterval(value) {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!raw || raw === "day" || raw === "daily" || raw === "1d") return "day";
  if (raw === "hour" || raw === "hourly" || raw === "1h") return "hour";
  throw new Error("Invalid interval. Use day or hour.");
}

export function parseTimeValue(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null;
  }
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    // Numeric query values are epoch milliseconds.
    const number = Number(trimmed);
    return Number.isFinite(number) && number >= 0 ? Math.trunc(number) : null;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

export function parseRange({ from, to, interval, now = Date.now() }) {
  const parsedTo = parseTimeValue(to);
  const toMs = parsedTo === null ? Math.trunc(now) : parsedTo;
  const parsedFrom = parseTimeValue(from);
  const fromMs =
    parsedFrom === null
      ? toMs - (interval === "hour" ? DAY_MS : 7 * DAY_MS)
      : parsedFrom;
  if (fromMs > toMs) {
    throw new Error("Invalid date range. from must be before or equal to to.");
  }
  return { fromMs, toMs };
}

export function parseIncludeEvents(query = {}) {
  const source = isObject(query) ? query : {};
  const raw = source.events ?? source.includeEvents ?? source.include_events;
  if (raw === undefined || raw === null) return false;
  if (typeof raw === "boolean") return raw;
  const text = String(raw).trim().toLowerCase();
  if (text === "" || text === "1" || text === "true" || text === "yes" || text === "on") {
    return true;
  }
  return false;
}

/** Return an ISO timestamp without a `.000` fraction when the value is exact. */
export function isoNoMillis(ms) {
  return new Date(ms).toISOString().replace(".000Z", "Z");
}

/** Extract a ledger sequence from a Horizon effect/transaction record. */
export function recordLedger(record) {
  if (!isObject(record)) return null;
  const direct = record.ledger ?? record.ledger_sequence ?? record.ledgerSequence;
  if (direct !== undefined && direct !== null && /^\d+$/.test(String(direct))) {
    const value = Number(direct);
    if (Number.isSafeInteger(value)) return value;
  }
  const token = String(record.paging_token ?? record.id ?? "");
  const match = /^(\d+)(?:-\d+)?$/.exec(token);
  if (match) {
    const raw = BigInt(match[1]);
    // Classic Horizon effect paging tokens encode ledger << 32 | order.
    const sequence = raw >= 1n << 32n ? raw >> 32n : raw;
    if (sequence > 0n && sequence <= 0xffffffffn) return Number(sequence);
  }
  return null;
}

export function recordClosedAt(record) {
  if (!isObject(record)) return null;
  const value = record.closed_at ?? record.closedAt ?? record.created_at ?? record.createdAt;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function recordTimeMs(record) {
  const value = recordClosedAt(record);
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function recordOrder(record, fallback) {
  const token = String(record?.paging_token ?? record?.id ?? "");
  const match = /^\d+-(\d+)$/.exec(token);
  if (match) return BigInt(match[1]);
  const idMatch = /^(\d+)-\d+$/.exec(token);
  if (idMatch) return BigInt(idMatch[1]);
  return BigInt(fallback ?? 0);
}

function effectAssetKey(fields) {
  if (!isObject(fields)) return null;
  if (typeof fields.asset === "string" && fields.asset.trim()) {
    try {
      return normalizeAsset(fields.asset).key;
    } catch {
      return fields.asset.trim();
    }
  }
  const type = fields.asset_type ?? fields.assetType;
  const code = fields.asset_code ?? fields.assetCode ?? fields.code;
  const issuer = fields.asset_issuer ?? fields.assetIssuer ?? fields.issuer;
  if (type === "liquidity_pool_shares") {
    const poolId =
      fields.liquidity_pool_id ??
      fields.liquidityPoolId ??
      fields.pool_id ??
      fields.liquidity_pool?.id ??
      fields.liquidityPool?.id;
    return poolId ? `pool:${poolId}` : null;
  }
  if (type === "native") return NATIVE;
  if (code) return issuer ? `${code}:${issuer}` : code;
  return null;
}

function tradeSideKey(effect, side) {
  const nested = effect[side];
  if (typeof effect[`${side}_asset`] === "string") {
    try {
      return normalizeAsset(effect[`${side}_asset`]).key;
    } catch {
      return effect[`${side}_asset`];
    }
  }
  if (isObject(nested)) {
    if (typeof nested.asset === "string") {
      try {
        return normalizeAsset(nested.asset).key;
      } catch {
        return nested.asset;
      }
    }
    if (nested.asset_type === "native" || !nested.asset_type) {
      if (nested.asset_type === "native") return NATIVE;
    }
    if (nested.code || nested.asset_code) {
      const code = nested.code ?? nested.asset_code;
      const issuer = nested.issuer ?? nested.asset_issuer;
      return issuer ? `${code}:${issuer}` : code;
    }
  }
  const type = effect[`${side}_asset_type`];
  const code = effect[`${side}_asset_code`];
  const issuer = effect[`${side}_asset_issuer`];
  if (!type && !code) return null;
  if (type === "native") return NATIVE;
  if (type === "liquidity_pool_shares") {
    const poolId = effect[`${side}_liquidity_pool_id`] ?? effect[`${side}_pool_id`];
    return poolId ? `pool:${poolId}` : null;
  }
  if (!code) return null;
  return issuer ? `${code}:${issuer}` : code;
}

function effectMatchesAsset(effect, asset) {
  if (!isObject(effect)) return false;
  if (asset.isNative) return effectAssetKey(effect) === NATIVE;
  if (asset.isPoolShare) {
    const key = effectAssetKey(effect);
    if (key === asset.key) return true;
    const poolId =
      effect.liquidity_pool?.id ??
      effect.liquidity_pool_id ??
      effect.liquidityPoolId ??
      effect.pool_id;
    return Boolean(poolId && poolId === asset.poolId);
  }
  return effectAssetKey(effect) === asset.key;
}

function parseOptionalAmount(value) {
  if (value === undefined || value === null || value === "") return 0n;
  try {
    return parseAmountToStroops(value);
  } catch {
    return 0n;
  }
}

function poolIdOfEffect(effect) {
  return (
    effect?.liquidity_pool?.id ??
    effect?.liquidity_pool_id ??
    effect?.liquidityPool?.id ??
    effect?.liquidityPoolId ??
    effect?.pool_id ??
    effect?.poolId ??
    null
  );
}

/**
 * Signed change for one Horizon effect on the selected asset.
 *
 * @param {object} effect Horizon effect record.
 * @param {object} asset Normalized asset from {@link normalizeAsset}.
 * @returns {bigint} Change in stroops, zero when the effect does not touch the asset.
 */
export function effectDelta(effect, asset) {
  if (!isObject(effect) || !asset) return 0n;
  switch (effect.type) {
    case "account_credited": {
      if (!effectMatchesAsset(effect, asset)) return 0n;
      return parseOptionalAmount(effect.amount);
    }
    case "account_debited": {
      if (!effectMatchesAsset(effect, asset)) return 0n;
      return -parseOptionalAmount(effect.amount);
    }
    case "account_created": {
      if (!asset.isNative) return 0n;
      return parseOptionalAmount(effect.starting_balance ?? effect.amount ?? 0);
    }
    case "account_removed": {
      if (!asset.isNative) return 0n;
      return -parseOptionalAmount(
        effect.amount ?? effect.starting_balance ?? effect.balance ?? 0
      );
    }
    case "clawback": {
      if (!effectMatchesAsset(effect, asset)) return 0n;
      return -parseOptionalAmount(effect.amount ?? effect.balance ?? 0);
    }
    case "claimable_balance_claimed": {
      if (!effectMatchesAsset(effect, asset)) return 0n;
      return parseOptionalAmount(effect.amount);
    }
    case "trade": {
      let delta = 0n;
      if (tradeSideKey(effect, "sold") === asset.key) {
        delta -= parseOptionalAmount(effect.sold_amount);
      }
      if (tradeSideKey(effect, "bought") === asset.key) {
        delta += parseOptionalAmount(effect.bought_amount);
      }
      return delta;
    }
    case "liquidity_pool_deposited": {
      if (!asset.isPoolShare) return 0n;
      if (poolIdOfEffect(effect) !== asset.poolId) return 0n;
      return parseOptionalAmount(
        effect.shares_received ?? effect.shares ?? effect.amount ?? 0
      );
    }
    case "liquidity_pool_withdrew": {
      if (!asset.isPoolShare) return 0n;
      if (poolIdOfEffect(effect) !== asset.poolId) return 0n;
      return -parseOptionalAmount(
        effect.shares_redeemed ?? effect.shares ?? effect.amount ?? 0
      );
    }
    default:
      return 0n;
  }
}

/** Signed change for one Horizon transaction fee in stroops. */
export function feeDelta(transaction, address, asset) {
  if (!asset?.isNative || !isObject(transaction)) return 0n;
  const payer = baseAccount(
    transaction.fee_account ??
      transaction.fee_account_muxed ??
      transaction.source_account ??
      transaction.account_muxed ??
      transaction.account ??
      ""
  );
  if (!payer || payer !== baseAccount(address)) return 0n;
  const raw = transaction.fee_charged ?? transaction.feeCharged;
  if (raw === undefined || raw === null) return 0n;
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) return 0n;
  return -BigInt(text);
}

export function trustlineEventType(effect, asset) {
  if (!isObject(effect) || !asset || asset.isNative) return null;
  if (effect.type !== "trustline_created" && effect.type !== "trustline_removed") {
    return null;
  }
  if (!effectMatchesAsset(effect, asset)) return null;
  return effect.type;
}

function accountExistenceEventType(effect) {
  if (!isObject(effect)) return null;
  if (effect.type === "account_created" || effect.type === "account_removed") {
    return effect.type;
  }
  return null;
}

function compareDescending(left, right) {
  if (left.ms !== right.ms) {
    if (left.ms === null) return 1;
    if (right.ms === null) return -1;
    return right.ms - left.ms;
  }
  if (left.ledger !== null && right.ledger !== null && left.ledger !== right.ledger) {
    return right.ledger - left.ledger;
  }
  if (left.order !== right.order) return left.order > right.order ? -1 : 1;
  if (left.index !== right.index) return right.index - left.index;
  return 0;
}

function compareAscending(left, right) {
  return -compareDescending(left, right);
}

function balanceMatchesAsset(balance, asset) {
  if (!isObject(balance)) return false;
  if (asset.isNative) {
    return balance.isNative === true || balance.asset_type === "native" || balance.key === NATIVE;
  }
  if (asset.isPoolShare) {
    const poolId =
      balance.poolId ??
      balance.liquidity_pool_id ??
      balance.liquidityPoolId ??
      (typeof balance.key === "string" && balance.key.startsWith("pool:")
        ? balance.key.slice(5)
        : null);
    return Boolean(poolId && poolId === asset.poolId);
  }
  const key = balance.key;
  const type = balance.asset_type;
  const code = balance.asset_code ?? balance.code;
  const issuer = balance.asset_issuer ?? balance.issuer;
  if (key && key === asset.key) return true;
  if (type === "liquidity_pool_shares") return false;
  return code === asset.code && issuer === asset.issuer;
}

function currentBalanceFor(account, asset) {
  const balances = Array.isArray(account?.balances) ? account.balances : [];
  const match = balances.find((balance) => balanceMatchesAsset(balance, asset));
  if (!match) return { balance: 0n, exists: asset.isNative, ledger: null };
  try {
    return {
      balance: parseAmountToStroops(match.balance ?? match.amount ?? "0"),
      exists: true,
      ledger: account?.last_modified_ledger ?? account?.lastModifiedLedger ?? null,
    };
  } catch {
    return { balance: 0n, exists: true, ledger: account?.last_modified_ledger ?? account?.lastModifiedLedger ?? null };
  }
}

function buildSampleTimes(fromMs, toMs, stepMs) {
  const times = [];
  for (let time = fromMs; time <= toMs; time += stepMs) {
    times.push(time);
    if (times.length > 10000) break;
  }
  if (times.length === 0 || times[times.length - 1] < toMs) {
    times.push(toMs);
  }
  return times;
}

/**
 * Reconstruct a series of points and optional change events.
 *
 * @param {object} input
 * @param {string} input.address Stellar account.
 * @param {object} input.asset Normalized asset.
 * @param {object} input.account Horizon account record with current balances.
 * @param {object[]} input.effects Horizon effects, newest first (or any order).
 * @param {object[]} input.transactions Horizon transactions, newest first.
 * @param {number} input.fromMs Window start in epoch milliseconds.
 * @param {number} input.toMs Window end in epoch milliseconds.
 * @param {"day"|"hour"} input.interval Point interval.
 * @param {boolean} [input.includeEvents]
 * @param {object} [input.coverage] Pagination coverage facts.
 * @param {object[]} [input.coverage.effectPages]
 * @param {object[]} [input.coverage.transactionPages]
 * @param {boolean} [input.coverage.effectsUnavailable]
 */
export function computeBalanceHistory({
  address,
  asset,
  account,
  effects = [],
  transactions = [],
  fromMs,
  toMs,
  interval = DEFAULT_INTERVAL,
  includeEvents = false,
  coverage = {},
}) {
  const current = currentBalanceFor(account, asset);
  const effectResult = coverage?.effectPages && typeof coverage.effectPages === "object"
    ? coverage.effectPages
    : { records: effects, pages: effects.length ? 1 : 0, reachedStart: true, capped: false, exhausted: true };
  const transactionResult = coverage?.transactionPages && typeof coverage.transactionPages === "object"
    ? coverage.transactionPages
    : {
        records: transactions,
        pages: transactions.length ? 1 : 0,
        reachedStart: true,
        capped: false,
        exhausted: true,
        unavailable: !asset.isNative,
      };

  const changeEvents = [];
  const existenceEvents = [];
  const trustlineEvents = [];
  let index = 0;

  for (const effect of effects) {
    index += 1;
    const timeMs = recordTimeMs(effect);
    const ledger = recordLedger(effect);
    const eventOrder = recordOrder(effect, index);
    const common = {
      id: effect.id ?? effect.paging_token ?? `effect-${index}`,
      pagingToken: effect.paging_token ?? null,
      ledger,
      closedAt: recordClosedAt(effect),
      ms: timeMs,
      order: eventOrder,
      index,
    };
    const delta = effectDelta(effect, asset);
    if (delta !== 0n) {
      changeEvents.push({
        ...common,
        type: effect.type,
        delta,
        asset: asset.key,
        trade:
          effect.type === "trade"
            ? {
                soldAmount: effect.sold_amount ?? null,
                soldAsset: tradeSideKey(effect, "sold"),
                boughtAmount: effect.bought_amount ?? null,
                boughtAsset: tradeSideKey(effect, "bought"),
              }
            : undefined,
      });
    }
    if (asset.isNative) {
      const existenceType = accountExistenceEventType(effect);
      if (existenceType) {
        existenceEvents.push({ ...common, type: existenceType });
      }
    } else {
      const trustType = trustlineEventType(effect, asset);
      if (trustType) {
        trustlineEvents.push({ ...common, type: trustType });
        existenceEvents.push({ ...common, type: trustType });
      }
    }
  }

  if (asset.isNative) {
    for (const transaction of transactions) {
      index += 1;
      const delta = feeDelta(transaction, address, asset);
      if (delta === 0n) continue;
      changeEvents.push({
        id: transaction.hash ?? transaction.id ?? transaction.paging_token ?? `fee-${index}`,
        pagingToken: transaction.paging_token ?? null,
        type: "transaction_fee",
        ledger: recordLedger(transaction),
        closedAt: recordClosedAt(transaction),
        ms: recordTimeMs(transaction),
        order: -1n,
        index,
        delta,
        asset: asset.key,
      });
    }
  }

  const descending = [...changeEvents].sort(compareDescending);

  // Walk backwards from the current balance to attach before/after balances.
  let running = current.balance;
  for (const event of descending) {
    event.balanceAfter = running;
    event.balanceBefore = running - event.delta;
    running = event.balanceBefore;
  }

  // How far back are all change sources trustworthy?
  const effectCoverageStart = effectResult.reachedStart
    ? fromMs
    : effectResult.records?.length
      ? Math.min(
          ...effectResult.records
            .map((record) => recordTimeMs(record))
            .filter((value) => value !== null)
        )
      : toMs;
  const effectCoverage = Number.isFinite(effectCoverageStart) ? effectCoverageStart : fromMs;

  let transactionCoverage = fromMs;
  if (asset.isNative && !transactionResult.unavailable) {
    const transactionCoverageRaw = transactionResult.reachedStart
      ? fromMs
      : transactionResult.records?.length
        ? Math.min(
            ...transactionResult.records
              .map((record) => recordTimeMs(record))
              .filter((value) => value !== null)
          )
        : toMs;
    transactionCoverage = Number.isFinite(transactionCoverageRaw)
      ? transactionCoverageRaw
      : fromMs;
  }

  const trustworthyFromMs = Math.max(fromMs, effectCoverage, transactionCoverage);
  const truncated = Boolean(effectResult.capped || transactionResult.capped);
  const pagesWalked = Number(effectResult.pages ?? 0);
  const transactionPagesWalked = Number(transactionResult.pages ?? 0);
  const maxPages = BALANCE_HISTORY_MAX_PAGES;
  const maxTransactionPages = BALANCE_HISTORY_MAX_TRANSACTION_PAGES;

  // Anchor at the earliest trustworthy time, then move forward.
  const eventsAfterAnchor = descending.filter(
    (event) => event.ms !== null && event.ms > trustworthyFromMs
  );
  let anchorBalance = current.balance;
  for (const event of eventsAfterAnchor) {
    anchorBalance -= event.delta;
  }

  const eventsAscending = [...changeEvents].sort(compareAscending);
  const existenceDescending = [...existenceEvents].sort(compareDescending);
  const stepMs = interval === "hour" ? HOUR_MS : DAY_MS;
  const sampleTimes = buildSampleTimes(fromMs, toMs, stepMs);
  const currentLedger =
    account?.last_modified_ledger ??
    account?.lastModifiedLedger ??
    recordLedger(descending[0]) ??
    null;

  const anchorLedger =
    descending.find((event) => event.ms !== null && event.ms <= trustworthyFromMs)?.ledger ??
    descending[descending.length - 1]?.ledger ??
    currentLedger;

  function ledgerAt(timeMs) {
    const latestAtOrBefore = descending.find(
      (event) => event.ms !== null && event.ms <= timeMs
    );
    if (latestAtOrBefore?.ledger != null) return latestAtOrBefore.ledger;
    if (timeMs >= toMs) return currentLedger ?? anchorLedger;
    return anchorLedger ?? currentLedger;
  }

  function balanceAt(timeMs) {
    let balance = anchorBalance;
    for (const event of eventsAscending) {
      if (
        event.ms !== null &&
        event.ms > trustworthyFromMs &&
        event.ms <= timeMs
      ) {
        balance += event.delta;
      }
    }
    return balance;
  }

  function existenceAt(timeMs) {
    if (timeMs < trustworthyFromMs) {
      return { exists: false, reason: "history_gap" };
    }
    let exists = current.exists;
    let reason = null;
    for (const event of existenceDescending) {
      if (event.ms !== null && event.ms > timeMs) {
        const before =
          event.type === "trustline_removed" || event.type === "account_removed";
        exists = before;
        reason =
          event.type === "trustline_removed" || event.type === "account_removed"
            ? "trustline_removed"
            : "trustline_not_open";
      }
    }
    if (!exists && !reason) {
      reason = asset.isNative ? "account_not_open" : "trustline_not_open";
    }
    return { exists, reason };
  }

  const points = sampleTimes.map((timeMs) => {
    const closedAt = isoNoMillis(timeMs);
    if (timeMs < trustworthyFromMs) {
      return {
        ledger: ledgerAt(timeMs),
        closedAt,
        balance: null,
        break: true,
        reason: "history_gap",
      };
    }
    const existence = existenceAt(timeMs);
    if (!existence.exists) {
      return {
        ledger: ledgerAt(timeMs),
        closedAt,
        balance: null,
        break: true,
        reason: existence.reason,
      };
    }
    return {
      ledger: ledgerAt(timeMs),
      closedAt,
      balance: formatStroopsFixed(balanceAt(timeMs)),
    };
  });

  // Some clients read `series` while the issue text calls them points.
  const earliestTrustworthy =
    trustworthyFromMs <= toMs
      ? {
          ledger: anchorLedger,
          closedAt: isoNoMillis(trustworthyFromMs),
          balance: formatStroopsFixed(anchorBalance),
        }
      : null;

  const gap =
    trustworthyFromMs > fromMs
      ? {
          from: isoNoMillis(fromMs),
          to: isoNoMillis(trustworthyFromMs),
          reason: truncated ? "page_cap" : "horizon_history",
        }
      : null;

  const events = includeEvents
    ? eventsAscending
        .filter(
          (event) =>
            event.ms !== null &&
            event.ms >= trustworthyFromMs &&
            event.ms >= fromMs &&
            event.ms <= toMs
        )
        .map((event) => ({
          id: event.id,
          type: event.type,
          ledger: event.ledger,
          closedAt: event.closedAt ?? (event.ms !== null ? isoNoMillis(event.ms) : null),
          asset: asset.key,
          delta: formatStroopsFixed(event.delta),
          balanceBefore: formatStroopsFixed(event.balanceBefore ?? 0n),
          balanceAfter: formatStroopsFixed(event.balanceAfter ?? 0n),
          ...(event.trade ? { trade: event.trade } : {}),
        }))
    : [];

  const response = {
    address,
    asset: asset.key,
    assetCode: asset.code,
    assetIssuer: asset.issuer,
    isNative: asset.isNative,
    isPoolShare: asset.isPoolShare,
    poolId: asset.poolId,
    interval,
    from: isoNoMillis(fromMs),
    to: isoNoMillis(toMs),
    currentBalance: formatStroopsFixed(current.balance),
    currentLedger,
    points,
    series: points,
    earliestTrustworthy,
    gap,
    truncated,
    capped: truncated,
    pagesWalked,
    transactionPagesWalked,
    maxPages,
    maxTransactionPages,
    warning: truncated ? MAX_PAGE_CAP_WARNING : null,
  };

  if (includeEvents) {
    response.events = events;
    response.changes = events;
  }

  return response;
}

async function fetchDescendingPages({
  server,
  resource,
  address,
  fromMs,
  maxPages,
  pageSize = BALANCE_HISTORY_PAGE_SIZE,
}) {
  const records = [];
  let pages = 0;
  let reachedStart = false;
  let capped = false;
  let exhausted = false;
  let cursor = null;

  if (typeof server?.[resource] !== "function") {
    return {
      records,
      pages,
      reachedStart: false,
      capped: false,
      exhausted: true,
      unavailable: true,
    };
  }

  while (pages < maxPages) {
    let builder = server[resource]().forAccount(address);
    if (typeof builder.limit === "function") builder = builder.limit(pageSize);
    if (typeof builder.order === "function") builder = builder.order("desc");
    if (cursor && typeof builder.cursor === "function") builder = builder.cursor(cursor);
    const page = await builder.call();
    const pageRecords = Array.isArray(page?.records) ? page.records : [];
    pages += 1;
    if (pageRecords.length === 0) {
      exhausted = true;
      break;
    }

    let olderFound = false;
    for (const record of pageRecords) {
      const timeMs = recordTimeMs(record);
      if (timeMs !== null && timeMs < fromMs) {
        olderFound = true;
        reachedStart = true;
        break;
      }
      records.push(record);
    }
    if (olderFound) break;

    const oldestRecordTime = recordTimeMs(pageRecords[pageRecords.length - 1]);
    if (oldestRecordTime !== null && oldestRecordTime <= fromMs) {
      reachedStart = true;
      break;
    }

    if (pageRecords.length < pageSize) {
      exhausted = true;
      break;
    }
    cursor = pageRecords[pageRecords.length - 1]?.paging_token ?? null;
    if (!cursor) {
      exhausted = true;
      break;
    }
    if (pages >= maxPages) {
      capped = true;
      break;
    }
  }

  return { records, pages, reachedStart, capped, exhausted };
}

/**
 * Read effects/transactions from Horizon and reconstruct the asset history.
 */
export async function fetchBalanceHistory({
  server,
  address,
  account,
  asset,
  fromMs,
  toMs,
  interval = DEFAULT_INTERVAL,
  includeEvents = false,
  effectMaxPages = BALANCE_HISTORY_MAX_PAGES,
  transactionMaxPages = BALANCE_HISTORY_MAX_TRANSACTION_PAGES,
}) {
  const effectPages = await fetchDescendingPages({
    server,
    resource: "effects",
    address,
    fromMs,
    maxPages: effectMaxPages,
  });

  let transactionPages;
  if (asset.isNative) {
    transactionPages = await fetchDescendingPages({
      server,
      resource: "transactions",
      address,
      fromMs,
      maxPages: transactionMaxPages,
    });
    if (transactionPages.unavailable) {
      transactionPages = {
        records: [],
        pages: 0,
        reachedStart: true,
        capped: false,
        exhausted: true,
        unavailable: true,
      };
    }
  } else {
    transactionPages = {
      records: [],
      pages: 0,
      reachedStart: true,
      capped: false,
      exhausted: true,
      unavailable: true,
    };
  }

  return computeBalanceHistory({
    address,
    asset,
    account,
    effects: effectPages.records,
    transactions: transactionPages.records,
    fromMs,
    toMs,
    interval,
    includeEvents,
    coverage: {
      effectPages,
      transactionPages,
    },
  });
}
