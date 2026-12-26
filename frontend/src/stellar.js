import * as StellarSdk from "@stellar/stellar-sdk";
import { Buffer } from "buffer";
import { fetchAccountViaApi, fetchPaymentsViaApi } from "./api";
import { getActiveNetworkId } from "./network";
import { capabilities } from "./capabilities";
import { normaliseTxHash } from "./txStatusWatch";
import { mapTransactionFee, mapTransactionSources } from "./historyFee";
import { rowsToCsv } from "./csvExport";
import {
  getActiveNetwork,
  isFriendbotAvailable,
  getNetworkById,
} from "./network";
import {
  DEFAULT_BASE_RESERVE_STROOPS,
  formatStroops,
  parseXlmToStroops,
} from "./accountReserve";
import { paymentMemoFields } from "./paymentMemo";
import { ORDER_BOOK_LEVELS, orderBookView } from "./orderBook";
import {
  groupOutgoingSponsorships,
  mapOutgoingSponsorships,
} from "./outgoingSponsorships";
import {
  describePredicate,
  evaluatePredicate,
  predicateFromHorizonJson,
  predicateTreeLines,
} from "./claimPredicate";
/** Shown in the lab panel when Horizon asks the client to slow down. */
export const HORIZON_SLOWDOWN_MESSAGE =
  "The network asked the lab to slow down.";

const HORIZON_429_BASE_WAIT_SEC = 2;
const HORIZON_429_MAX_WAIT_SEC = 30;

/**
 * Shared per-network 429 backoff clock. Balance and history reads (and any
 * other lab Horizon reads) advance the same streak for the active network.
 * @type {Map<string, { streak: number }>}
 */
const horizon429BackoffByNetwork = new Map();


/** @param {unknown} error */
export function isHorizon429(error) {
  const status = error?.response?.status ?? error?.status;
  if (status === 429) return true;
  const message = String(error?.message ?? "");
  return /too many requests/i.test(message);
}

/** @param {unknown} error */
export function isHorizonSlowdownError(error) {
  return error instanceof Error && error.message === HORIZON_SLOWDOWN_MESSAGE;
}

/** @param {unknown} error */
function readRetryAfterSeconds(error) {
  const headers = error?.response?.headers;
  if (!headers) return null;

  const raw =
    typeof headers.get === "function"
      ? headers.get("retry-after") ?? headers.get("Retry-After")
      : headers["retry-after"] ?? headers["Retry-After"];

  if (raw == null || raw === "") return null;

  const asNumber = Number(raw);
  if (Number.isFinite(asNumber) && asNumber >= 0) return asNumber;

  const asDate = Date.parse(String(raw));
  if (!Number.isNaN(asDate)) {
    return Math.max(0, (asDate - Date.now()) / 1000);
  }

  return null;
}

/** @param {number} streak 1-based count of consecutive 429s on this network */
export function computeHorizon429WaitSeconds(streak) {
  const safeStreak = Math.max(1, streak);
  return Math.min(
    HORIZON_429_BASE_WAIT_SEC * 2 ** (safeStreak - 1),
    HORIZON_429_MAX_WAIT_SEC
  );
}

function resetHorizon429Backoff(networkId = getActiveNetworkId()) {
  horizon429BackoffByNetwork.delete(networkId);
}

/**
 * Record a 429 for the active network and return how long to wait (seconds).
 * Prefers Horizon's Retry-After when present; otherwise 2 → 4 → 8 … capped at 30.
 * @param {unknown} error
 * @returns {number}
 */
export function recordHorizon429(error) {
  const networkId = getActiveNetworkId();
  const prior = horizon429BackoffByNetwork.get(networkId) || { streak: 0 };
  const streak = prior.streak + 1;
  horizon429BackoffByNetwork.set(networkId, { streak });

  const retryAfter = readRetryAfterSeconds(error);
  if (retryAfter != null) return retryAfter;
  return computeHorizon429WaitSeconds(streak);
}

/** Test helper: clear the shared backoff clocks. */
export function resetHorizon429BackoffForTests() {
  horizon429BackoffByNetwork.clear();
}

function abortError() {
  const error = new Error("Aborted");
  error.name = "AbortError";
  return error;
}

function defaultSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }

    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    function onAbort() {
      clearTimeout(timer);
      reject(abortError());
    }

    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Run a Horizon lab read with shared per-network 429 backoff.
 *
 * On 429: waits Retry-After (or 2/4/8…≤30s), then rejects with
 * {@link HORIZON_SLOWDOWN_MESSAGE}. A later success resets the clock.
 * A 500 (or any non-429) is rethrown unchanged. The wait is cancelled when
 * `signal` aborts (unmount / network change).
 *
 * @template T
 * @param {() => Promise<T>} fn
 * @param {object} [options]
 * @param {AbortSignal} [options.signal]
 * @param {(ms: number, signal?: AbortSignal) => Promise<void>} [options.sleep]
 * @returns {Promise<T>}
 */
export async function withHorizon429Backoff(fn, options = {}) {
  const { signal, sleep = defaultSleep } = options;

  if (signal?.aborted) throw abortError();

  try {
    const result = await fn();
    resetHorizon429Backoff();
    return result;
  } catch (error) {
    if (!isHorizon429(error)) throw error;

    const waitSeconds = recordHorizon429(error);
    await sleep(waitSeconds * 1000, signal);
    throw new Error(HORIZON_SLOWDOWN_MESSAGE, { cause: error });
  }
}
export function validateAccountMerge(source, destination, retypeDestination) {
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(source)) {
    throw new Error("Connect a valid Freighter address first.");
  }
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(destination)) {
    throw new Error("Destination must be a valid Stellar public key (G…).");
  }
  if (destination === source) {
    throw new Error("The destination account cannot be the connected account.");
  }
  if (retypeDestination !== destination) {
    throw new Error("Retype the destination public key exactly as it appears.");
  }
  return destination;
}

export function mergeBlockersFromAccount(account) {
  const blockers = [];

  const trustlines = (account?.balances || []).filter(
    (balance) =>
      balance &&
      (balance.asset_type === "credit_alphanum4" ||
        balance.asset_type === "credit_alphanum12" ||
        (balance.isNative === false && Boolean(balance.code || balance.asset_code)))
  );
  if (trustlines.length) {
    blockers.push(
      `Trustlines: ${trustlines
        .map((balance) => balance.asset_code || balance.code || "unknown")
        .join(", ")}`
    );
  }

  if (Array.isArray(account?.signers) && account.signers.length > 1) {
    blockers.push(
      `Signers: ${account.signers
        .map((signer) => signer.key)
        .filter(Boolean)
        .join(", ")}`
    );
  }

  const offers = Array.isArray(account?.offers)
    ? account.offers
    : Array.isArray(account?.openOffers)
      ? account.openOffers
      : [];
  if (offers.length) {
    blockers.push(
      `Offers: ${offers
        .map((offer) => offer.id)
        .filter(Boolean)
        .join(", ") || `${offers.length} open offer(s)`}`
    );
  }

  const dataEntries = mapAccountDataEntries(account);
  if (dataEntries.length) blockers.push(`Data entries: ${dataEntries.map(entry => entry.name).join(", ")}`);
  if (account?.createdClaimableBalances?.length) {
    blockers.push(`Created claimable balances: ${account.createdClaimableBalances.length}`);
  }

  return blockers;
}

export async function getAccountMergeBlockers(publicKey) {
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(publicKey)) {
    throw new Error("Connect a valid Freighter address first.");
  }

  let account;
  if (backendIsUsable()) {
    const network = getActiveNetworkId();
    try {
      account = await fetchAccountViaApi(publicKey, network);
      if (getActiveNetworkId() !== network) throw new Error("Network changed while reading the account.");
    } catch (error) {
      if (getActiveNetworkId() === network) capabilities.recordFailure(error);
      account = await getServer().loadAccount(publicKey);
    }
  } else {
    account = await getServer().loadAccount(publicKey);
  }

  try {
    const page = await getServer()
      .offers()
      .forSeller(publicKey)
      .limit(200)
      .order("asc")
      .call();
    account = { ...account, offers: page.records || page };
  } catch {
    account = { ...account, offers: account.offers || [] };
  }

  return mergeBlockersFromAccount(account);
}

export const accountMergeBlockers = mergeBlockersFromAccount;
export const validateAccountMergeDestination = validateAccountMerge;

export function accountLedgerStatus(lastModifiedLedger, latestLedger) {
  const accountLedger = Number(lastModifiedLedger);
  const horizonLedger = Number(latestLedger);
  if (
    lastModifiedLedger == null ||
    latestLedger == null ||
    !Number.isFinite(accountLedger) ||
    !Number.isFinite(horizonLedger)
  ) {
    return {
      lastModifiedLedger: Number.isFinite(accountLedger) && lastModifiedLedger != null
        ? accountLedger
        : null,
      latestLedger: Number.isFinite(horizonLedger) && latestLedger != null
        ? horizonLedger
        : null,
      state: "unknown",
      message: "Ledger age unknown.",
    };
  }

  const behindBy = Math.max(0, horizonLedger - accountLedger);
  return {
    lastModifiedLedger: accountLedger,
    latestLedger: horizonLedger,
    behindBy,
    state: behindBy > 0 ? "behind" : "current",
    message:
      behindBy > 0
        ? `Account figures are ${behindBy} ledger${behindBy === 1 ? "" : "s"} behind.`
        : "Account figures match Horizon's latest ledger.",
  };
}

/** Stellar account flag bits (from Stellar's `AccountFlags`). */
export const ACCOUNT_FLAG_BITS = {
  authRequired: 1,
  authRevocable: 2,
  authImmutable: 4,
};

/** Auth immutable is irreversible, so the UI demands an explicit confirmation. */
export const IMMUTABLE_CONFIRMATION = "IMMUTABLE";
export const MAX_HOME_DOMAIN_BYTES = 32;

/**
 * Normalize the account flag fields Horizon exposes (snake_case) into the
 * camelCase shape the UI works with.
 */
export function mapAccountAuthConfig(account = {}) {
  const flags = account.flags || {};
  return {
    authRequired: Boolean(flags.auth_required ?? flags.authRequired),
    authRevocable: Boolean(flags.auth_revocable ?? flags.authRevocable),
    authImmutable: Boolean(flags.auth_immutable ?? flags.authImmutable),
    homeDomain: account.home_domain ?? account.homeDomain ?? "",
    ...(typeof (flags.clawback_enabled ?? flags.clawbackEnabled) === "boolean"
      ? {
          clawbackEnabled: Boolean(
            flags.clawback_enabled ?? flags.clawbackEnabled
          ),
        }
      : {}),
    ...(account.subentry_count != null &&
    Number.isInteger(Number(account.subentry_count))
      ? { subentryCount: Number(account.subentry_count) }
      : {}),
    ...(account.thresholds?.master_weight != null &&
    Number.isInteger(Number(account.thresholds.master_weight))
      ? { masterWeight: Number(account.thresholds.master_weight) }
      : {}),
  };
}

/**
 * Read the current issuer flags + home domain straight from Horizon. The
 * backend account cache does not carry flags, so this path always goes direct.
 */
export async function getAccountAuthConfig(publicKey) {
  const account = await getServer().loadAccount(publicKey);
  return mapAccountAuthConfig(account);
}

/**
 * Pure validator/build step for a `setOptions` operation body.
 *
 * Flags are expressed as changes relative to `current`, so toggle controls can
 * send only the bits that actually change. Turning immutable on needs the
 * literal confirmation word, and turning it off is refused outright once it is
 * reported as set — it cannot be undone on-chain.
 */
export function buildSetOptionsBody({
  current = {},
  homeDomain,
  authRequired,
  authRevocable,
  authImmutable,
  immutableConfirmation = "",
} = {}) {
  const currentRequired = Boolean(current.authRequired);
  const currentRevocable = Boolean(current.authRevocable);
  const currentImmutable = Boolean(current.authImmutable);

  const wantRequired =
    authRequired === undefined ? currentRequired : Boolean(authRequired);
  const wantRevocable =
    authRevocable === undefined ? currentRevocable : Boolean(authRevocable);
  const wantImmutable =
    authImmutable === undefined ? currentImmutable : Boolean(authImmutable);

  if (currentImmutable && !wantImmutable) {
    throw new Error("Auth immutable cannot be turned off once it is set.");
  }

  let setFlags = 0;
  let clearFlags = 0;

  if (wantRequired !== currentRequired) {
    const bit = ACCOUNT_FLAG_BITS.authRequired;
    if (wantRequired) setFlags |= bit;
    else clearFlags |= bit;
  }
  if (wantRevocable !== currentRevocable) {
    const bit = ACCOUNT_FLAG_BITS.authRevocable;
    if (wantRevocable) setFlags |= bit;
    else clearFlags |= bit;
  }
  if (wantImmutable && !currentImmutable) {
    if (immutableConfirmation !== IMMUTABLE_CONFIRMATION) {
      throw new Error("Type IMMUTABLE to confirm turning on auth immutable.");
    }
    setFlags |= ACCOUNT_FLAG_BITS.authImmutable;
  }

  let normalizedHomeDomain;
  if (homeDomain !== undefined && homeDomain !== null) {
    normalizedHomeDomain = String(homeDomain).trim();
    if (
      new TextEncoder().encode(normalizedHomeDomain).length >
      MAX_HOME_DOMAIN_BYTES
    ) {
      throw new Error(
        `Home domain must be ${MAX_HOME_DOMAIN_BYTES} bytes or fewer.`
      );
    }
  }

  return {
    ...(normalizedHomeDomain !== undefined
      ? { homeDomain: normalizedHomeDomain }
      : {}),
    ...(setFlags ? { setFlags } : {}),
    ...(clearFlags ? { clearFlags } : {}),
  };
}

/**
 * List the accounts that hold assets issued by `publicKey`.
 *
 * Holder rows must come from Horizon's accounts-for-asset endpoint
 * (`/accounts?asset=CODE:ISSUER`); the `/assets?asset_issuer=…` response only
 * carries asset stats and has no holder account to authorize or revoke. When
 * `assetCode` is omitted the issuer's asset codes are discovered from that
 * stats endpoint, then each code is resolved through accounts-for-asset.
 */
export async function getIssuedAssetTrustlines(
  publicKey,
  assetCode,
  { signal, onProgress } = {}
) {
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(publicKey)) {
    throw new Error("Connect a valid Freighter address first.");
  }

  const rows = [];
  const mapHolder = (account, code) => {
    const holder = account.account_id ?? account.id;
    const balance = (account.balances || []).find(
      (entry) =>
        entry.asset_code === code && entry.asset_issuer === publicKey
    );
    return {
      key: `${code}:${holder}`,
      assetCode: code,
      assetIssuer: publicKey,
      holder,
      balance: balance?.balance ?? "0",
      limit: balance?.limit ?? null,
      isAuthorized:
        typeof balance?.is_authorized === "boolean"
          ? balance.is_authorized
          : null,
      ...(typeof balance?.is_authorized_to_maintain_liabilities === "boolean"
        ? {
            isAuthorizedToMaintainLiabilities:
              balance.is_authorized_to_maintain_liabilities,
          }
        : {}),
      ...(typeof balance?.is_clawback_enabled === "boolean"
        ? { isClawbackEnabled: balance.is_clawback_enabled }
        : {}),
      ...(balance?.selling_liabilities !== undefined
        ? { sellingLiabilities: balance.selling_liabilities }
        : {}),
      ...(balance?.buying_liabilities !== undefined
        ? { buyingLiabilities: balance.buying_liabilities }
        : {}),
      ...(balance?.sponsor !== undefined ? { sponsor: balance.sponsor } : {}),
    };
  };
  const readAllPages = async (builder, code, onPage) => {
    if (signal?.aborted) {
      throw new DOMException("Holder loading was cancelled.", "AbortError");
    }
    let page = await builder.limit(200).call();
    const records = [];
    let pageNumber = 0;
    while (page) {
      if (signal?.aborted) {
        throw new DOMException("Holder loading was cancelled.", "AbortError");
      }
      const currentRecords = page.records || [];
      records.push(...currentRecords);
      pageNumber += 1;
      const progress = {
        assetCode: code,
        page: pageNumber,
        loaded: records.length,
      };
      onPage?.(currentRecords, progress);
      if (!onPage) onProgress?.(progress);
      if (signal?.aborted) {
        throw new DOMException("Holder loading was cancelled.", "AbortError");
      }
      if (typeof page.next !== "function" || currentRecords.length === 0) break;
      page = await page.next();
    }
    return records;
  };

  let codes;
  if (assetCode !== undefined && assetCode !== null) {
    const normalized = String(assetCode).trim().toUpperCase();
    if (!normalized || normalized.length > MAX_ASSET_CODE_LENGTH) {
      throw new Error(
        `Asset code must be 1–${MAX_ASSET_CODE_LENGTH} characters.`
      );
    }
    codes = [normalized];
  } else {
    const records = await readAllPages(
      getServer().assets().forIssuer(publicKey),
      null
    );
    codes = [
      ...new Set(records.map((record) => record.asset_code)),
    ];
  }

  for (const code of codes) {
    if (signal?.aborted) {
      throw new DOMException("Holder loading was cancelled.", "AbortError");
    }
    const asset = new StellarSdk.Asset(code, publicKey);
    await readAllPages(
      getServer().accounts().forAsset(asset),
      code,
      (accounts, progress) => {
        rows.push(...accounts.map((account) => mapHolder(account, code)));
        onProgress?.({ ...progress, rows: [...rows] });
      }
    );
  }

  return rows;
}

/**
 * Convert a simple UI asset descriptor into an SDK Asset.
 * Native XLM is `{ isNative: true }`; a credit asset is
 * `{ isNative: false, code, issuer }`. Throws a user-facing error when the
 * descriptor is incomplete so callers can surface it in a toast.
 */
export function buildAsset({ isNative, code, issuer } = {}) {
  if (isNative) return StellarSdk.Asset.native();

  const normalizedCode = (code || "").trim();
  if (!normalizedCode) {
    throw new Error("Asset code is required for a credit asset.");
  }
  if (normalizedCode.length > MAX_ASSET_CODE_LENGTH) {
    throw new Error(
      `Asset code must be ${MAX_ASSET_CODE_LENGTH} characters or fewer.`
    );
  }
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(issuer)) {
    throw new Error("Asset issuer must be a valid Stellar public key (G…).");
  }

  return new StellarSdk.Asset(normalizedCode.toUpperCase(), issuer);
}

/** Read the public Horizon order book for a validated pair of SDK assets. */
export async function getOrderBook(selling, buying) {
  if (!selling || !buying) {
    throw new Error("Choose two different valid assets for the order book.");
  }
  if (selling.equals(buying)) {
    throw new Error("Selling and buying assets must be different.");
  }

  const book = await withHorizon429Backoff(() =>
    getServer().orderbook(selling, buying).limit(ORDER_BOOK_LEVELS).call()
  );
  // `orderBookView` caps each side at ten levels, keeps price and amount, and
  // reports an empty book as an empty state rather than an error.
  return orderBookView(book);
}

/**
 * Parse a comma-separated intermediate path (e.g. `USDC:G…, XLM`) into SDK
 * Assets. An empty string yields an empty path, which lets Horizon route
 * through the direct order book.
 */
export function parsePathAssets(input) {
  if (!input) return [];

  return input
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      if (/^(xlm|native)$/i.test(entry)) return StellarSdk.Asset.native();

      const [code, issuer] = entry.split(":").map((part) => part.trim());
      if (!issuer) {
        throw new Error(
          `Path asset "${entry}" needs an issuer as CODE:ISSUER, or use XLM.`
        );
      }
      return buildAsset({ isNative: false, code, issuer });
    });
}

export async function fundWithFriendbot(publicKey) {
  if (!isFriendbotAvailable()) {
    throw new Error(
      `Friendbot is only available on Testnet, not ${getActiveNetwork().label}.`
    );
  }

  const response = await fetch(
    `${getActiveNetwork().friendbotUrl}?addr=${encodeURIComponent(publicKey)}`
  );
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(
      text.includes("already") || response.status === 400
        ? "Account may already be funded. Refresh balances instead."
        : "Friendbot funding failed. Try again in a moment."
    );
  }
  return response.json();
}

/**
 * Spendable balance after reserves and selling liabilities.
 * Native XLM keeps the base reserve for the account plus each subentry.
 * Credit assets only subtract selling liabilities. Buying liabilities are reported, not subtracted.
 */
export function calculateAvailableBalance(
  balance,
  isNative,
  subentryCount = 0,
  baseReserve = 0.5
) {
  const total = parseFloat(balance.balance || "0");
  const sellingLiabilities = parseFloat(balance.selling_liabilities || "0");

  if (isNative) {
    const minBalance = baseReserve * (2 + subentryCount);
    return Math.max(0, total - minBalance - sellingLiabilities).toFixed(7);
  }

  return Math.max(0, total - sellingLiabilities).toFixed(7);
}

/**
 * Hide only idle, zero-balance credit trustlines. Native XLM, pool shares and
 * trustlines with either buying or selling liabilities always remain visible.
 */
export function filterVisibleBalances(balances, hideZeroCreditAssets = false) {
  if (!Array.isArray(balances)) return [];
  if (!hideZeroCreditAssets) return balances;

  return balances.filter((balance) => {
    if (balance?.isNative || balance?.isPoolShare) return true;
    if (Number(balance?.balance || 0) !== 0) return true;
    return (
      Number(balance?.buyingLiabilities || 0) !== 0 ||
      Number(balance?.sellingLiabilities || 0) !== 0
    );
  });
}

/**
 * Current base reserve in XLM.
 *
 * When a ledger clock (#772) — or its latest ledger — is supplied and already
 * carries a base reserve, that value is reused instead of issuing another
 * Horizon request. Accepts the clock itself, `{ clock }` / `{ ledgerClock }`,
 * `{ latest }`, or a latest-ledger object. Without a usable clock value it
 * reads Horizon as before, keeping the 0.5 XLM protocol default on failure.
 *
 * @param {object} [clockOrOptions] Ledger clock or wrapper/latest ledger.
 * @returns {Promise<number>} Base reserve in XLM.
 */
export async function readBaseReserve(clockOrOptions = null) {
  const latest =
    clockOrOptions?.getLatest?.() ??
    clockOrOptions?.clock?.getLatest?.() ??
    clockOrOptions?.ledgerClock?.getLatest?.() ??
    clockOrOptions?.latest ??
    clockOrOptions;
  const clockStroops =
    latest?.baseReserve ?? latest?.baseReserveInStroops ?? latest?.base_reserve_in_stroops;
  if (/^[1-9]\d*$/.test(String(clockStroops ?? ""))) {
    return Number(clockStroops) / 10000000;
  }

  let baseReserve = 0.5;
  try {
    if (getServer().ledgers) {
      const ledgerInfo = await getServer().ledgers().order("desc").limit(1).call();
      if (ledgerInfo.records[0]?.base_reserve_in_stroops) {
        baseReserve = parseFloat(ledgerInfo.records[0].base_reserve_in_stroops) / 10000000;
      }
    }
  } catch {
    // Keep the protocol default when the ledgers endpoint is unavailable.
  }
  return baseReserve;
}

function mapHorizonBalances(account) {
  return account.balances.map((b) => {
    const sellingLiabilities = b.selling_liabilities ?? "0";
    const buyingLiabilities = b.buying_liabilities ?? "0";
    if (b.asset_type === "native") {
      return {
        key: "native",
        code: "XLM",
        issuer: null,
        balance: b.balance,
        limit: null,
        ...(b.sponsor ? { sponsor: b.sponsor } : {}),
        isNative: true,
        sellingLiabilities,
        buyingLiabilities,
      };
    }
    if (b.asset_type === "liquidity_pool_shares") {
      return {
        key: `pool:${b.liquidity_pool_id}`,
        code: "POOL",
        issuer: null,
        balance: b.balance,
        limit: null,
        isNative: false,
        isPoolShare: true,
        poolId: b.liquidity_pool_id,
        sellingLiabilities,
        buyingLiabilities,
      };
    }
    return {
      key: `${b.asset_code}:${b.asset_issuer}`,
      code: b.asset_code,
      issuer: b.asset_issuer,
      balance: b.balance,
      limit: b.limit,
      ...(b.sponsor ? { sponsor: b.sponsor } : {}),
      isNative: false,
      sellingLiabilities,
      buyingLiabilities,
    };
  });
}

function mapClaimableBalance(record, publicKey) {
  const [code, issuer] = (record.asset || "").split(":");
  return {
    id: record.id,
    amount: record.amount,
    code: code || "XLM",
    issuer: issuer || null,
    createdByAccount: record.sponsor === publicKey,
    clawbackEnabled: Boolean(record.asset && issuer && record.flags?.auth_clawback_enabled),
    claimants: record.claimants || [],
    createdAt: record.last_modified_time || null,
    sponsor: record.sponsor || null,
  };
}

/**
 * Load claimable balances sponsored by the connected account. Horizon's
 * sponsor filter is the creator for balances created by this account; keep
 * the filter server-side so another account's balance is never offered for
 * clawback.
 */
export async function getSponsoredClaimableBalances(publicKey) {
  const records = await getServer()
    .claimableBalances()
    .forSponsor(publicKey)
    .limit(200)
    .call();

  const balances = await Promise.all(
    (records.records || []).map(async (record) => {
      const mapped = mapClaimableBalance(record, publicKey);
      if (!mapped.issuer) return mapped;

      try {
        const assets = await getServer()
          .assets()
          .forCode(mapped.code)
          .forIssuer(mapped.issuer)
          .call();
        return {
          ...mapped,
          clawbackEnabled: Boolean(assets.records?.[0]?.flags?.auth_clawback_enabled),
        };
      } catch {
        return { ...mapped, clawbackEnabled: false };
      }
    })
  );

  return balances.filter((balance) => balance.createdByAccount);
}

/** Prefer the Kitewell backend on Testnet; otherwise read Horizon directly. */
export async function getAccountBalances(publicKey, options = {}) {
  if (backendIsUsable()) {
    const network = getActiveNetworkId();
    try {
      const data = await fetchAccountViaApi(publicKey, network);
      // A network switch while the request was in flight makes this answer stale.
      if (getActiveNetworkId() !== network) throw new Error("Network changed while reading balances.");
      return data.balances;
    } catch (error) {
      if (getActiveNetworkId() === network) capabilities.recordFailure(error);
      /* fall back to direct Horizon */
    }
  }

  return withHorizon429Backoff(async () => {
    const account = await getServer().loadAccount(publicKey);
    return mapHorizonBalances(account, await readBaseReserve());
  }, options);
}

/** Load trustlines whose subentry sponsorship is provided by `publicKey`. */
export async function getSponsoredTrustlines(publicKey, options = {}) {
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(publicKey)) {
    throw new Error("Connect a valid Freighter address first.");
  }

  return withHorizon429Backoff(async () => {
    let page = await getServer()
      .accounts()
      .sponsor(publicKey)
      .limit(200)
      .call();
    const trustlines = [];

    while (page.records.length > 0) {
      for (const account of page.records) {
        const holder = account.account_id ?? account.id;
        if (!holder) {
          throw new Error("Horizon returned a sponsored account without an ID.");
        }

        for (const balance of account.balances || []) {
          if (
            balance.sponsor !== publicKey ||
            !balance.asset_code ||
            !balance.asset_issuer
          ) {
            continue;
          }

          trustlines.push({
            key: `${holder}:${balance.asset_code}:${balance.asset_issuer}`,
            holder,
            code: balance.asset_code,
            issuer: balance.asset_issuer,
          });
        }
      }

      if (page.records.length < 200) break;
      page = await page.next();
    }

    return trustlines;
  }, options);
}

export async function getAccountDetails(publicKey, options = {}) {
  if (backendIsUsable()) {
    const network = getActiveNetworkId();
    try {
      const details = await fetchAccountViaApi(publicKey, network);
      if (getActiveNetworkId() !== network) throw new Error("Network changed while reading account details.");
      return details;
    } catch (error) {
      if (getActiveNetworkId() === network) capabilities.recordFailure(error);
      /* fall back to direct Horizon */
    }
  }

  return withHorizon429Backoff(async () => {
    const account = await getServer().loadAccount(publicKey);
    const baseReserve = await readBaseReserve();
    return {
      id: account.id,
      sequence: account.sequenceNumber(),
      subentryCount: account.subentry_count,
      lastModifiedLedger: account.last_modified_ledger ?? null,
      thresholds: account.thresholds,
      signers: account.signers || [],
      balances: mapHorizonBalances(account, baseReserve),
      dataEntries: mapAccountDataEntries(account),
      explorerUrl: explorerAccountUrl(publicKey),
    };
  }, options);
}


function offerAssetDescriptor(asset) {
  if (asset === "native" || asset?.asset_type === "native") {
    return { isNative: true };
  }
  if (typeof asset === "string") {
    const separator = asset.indexOf(":");
    if (separator <= 0 || separator === asset.length - 1) {
      throw new Error(`Horizon returned an invalid offer asset: ${asset}`);
    }
    return {
      isNative: false,
      code: asset.slice(0, separator),
      issuer: asset.slice(separator + 1),
    };
  }
  if (asset && asset.asset_code && asset.asset_issuer) {
    return {
      isNative: false,
      code: asset.asset_code,
      issuer: asset.asset_issuer,
    };
  }
  throw new Error("Horizon returned an invalid offer asset.");
}

/**
 * Classify a claim predicate for display, on the full predicate
 * evaluator (#776): every grammar node (unconditional, absolute and
 * relative time, not/and/or) is understood; `unknown` remains only for
 * malformed input, or a relative predicate whose balance creation time
 * is not known. An unreadable predicate must never be offered a claim
 * button.
 *
 * @param {object|null|undefined} predicate Horizon claim predicate JSON,
 *   or a claimPredicate model node.
 * @param {number} [nowMs] Current time in ms (injectable for tests).
 * @param {number|string|null} [createdAtSec] Balance creation ledger
 *   time in unix seconds, needed for relative predicates.
 * @returns {{ status: "claimable"|"not-yet"|"expired"|"unknown",
 *   opensAt: string|null, closesAt: string|null,
 *   description: string|null, tree: string[] }}
 */
export function classifyClaimPredicate(predicate, nowMs = Date.now(), createdAtSec = null) {
  const model =
    predicate && typeof predicate === "object" && "type" in predicate
      ? predicate
      : predicateFromHorizonJson(predicate);
  if (!model) {
    return { status: "unknown", opensAt: null, closesAt: null, description: null, tree: [] };
  }
  let description;
  let tree;
  try {
    description = describePredicate(model);
    tree = predicateTreeLines(model);
  } catch {
    return { status: "unknown", opensAt: null, closesAt: null, description: null, tree: [] };
  }
  const result = evaluatePredicate(model, Math.floor(nowMs / 1000), createdAtSec);
  if (result.status === "unknown") {
    return { status: "unknown", opensAt: null, closesAt: null, description, tree };
  }
  if (result.status === "never") {
    return { status: "expired", opensAt: null, closesAt: result.until, description, tree };
  }
  if (result.claimableNow) {
    return { status: "claimable", opensAt: null, closesAt: result.until, description, tree };
  }
  return { status: "not-yet", opensAt: result.from, closesAt: result.until, description, tree };
}

/** Creation ledger time (unix seconds) for a Horizon balance record. */
export function claimableCreatedAtSec(balance) {
  const raw = balance?.createdAt ?? balance?.last_modified_time ?? null;
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? null : Math.floor(ms / 1000);
}

/** Resolve the connected account's claimant predicate status for a balance. */
export function claimStatusForAccount(balance, publicKey, nowMs = Date.now()) {
  const claimants = Array.isArray(balance?.claimants) ? balance.claimants : [];
  const claimant = claimants.find((entry) => entry?.destination === publicKey);
  if (!claimant) {
    return { status: "unknown", opensAt: null, closesAt: null, description: null, tree: [] };
  }
  return classifyClaimPredicate(
    claimant.predicate,
    nowMs,
    claimableCreatedAtSec(balance)
  );
}

export async function getClaimableBalancesForClaimant(publicKey) {
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(publicKey)) {
    throw new Error("Connect a valid Freighter address first.");
  }

  const page = await getServer()
    .claimableBalances()
    .claimant(publicKey)
    .limit(200)
    .order("desc")
    .call();

  return (page.records || []).map((balance) => {
    const { status, opensAt, closesAt, description, tree } =
      claimStatusForAccount(balance, publicKey);
    return {
      id: balance.id,
      asset:
        balance.asset === "native"
          ? "XLM"
          : `${balance.asset_code || balance.asset}`,
      assetCode: balance.asset_code,
      assetIssuer: balance.asset_issuer,
      amount: balance.amount,
      claimants: balance.claimants || [],
      sponsor: balance.sponsor || null,
      claimStatus: status,
      claimOpensAt: opensAt,
      claimClosesAt: closesAt,
      predicateDescription: description,
      predicateTree: tree,
      createdAt: balance.last_modified_time || null,
    };
  });
}

/** Load all open offers owned by the connected account from Horizon. */
/**
 * Load and normalize the active offers for a Stellar account.
 */
/** Read every open offer for an account, paging through Horizon. */

export async function getOpenOffers(publicKey, options = {}) {
  return withHorizon429Backoff(async () => {
    let page = await getServer().offers().forAccount(publicKey).limit(200).call();
    const offers = [];
    while (page.records.length > 0) {
      offers.push(...page.records);
      if (page.records.length < 200) break;
      page = await page.next();
    }
    return offers;
  }, options);
}
/** Build a JSON-serialisable snapshot of an account for download. */
export async function getAccountSnapshot(publicKey) {
  if (!publicKey || typeof publicKey !== "string") {
    throw new Error("Public key is required.");
  }

  const account = await getServer().loadAccount(publicKey);

  let offers = [];
  try {
    const offersResponse = await getServer()
      .offers()
      .forAccount(publicKey)
      .limit(200)
      .call();
    offers = offersResponse.records.map((offer) => ({
      id: offer.id,
      selling: offer.selling,
      buying: offer.buying,
      amount: offer.amount,
      price: offer.price,
      price_r: offer.price_r,
    }));
  } catch {
    /* keep the empty offer list */
  }

  const dataEntries = {};
  if (account.data_attr) {
    Object.entries(account.data_attr).forEach(([key, value]) => {
      try {
        const decoded = Buffer.from(value, "base64").toString("utf8");
        if (Buffer.from(decoded, "utf8").toString("base64") === value) {
          dataEntries[key] = decoded;
        } else {
          dataEntries[key] = Buffer.from(value, "base64").toString("hex");
        }
      } catch {
        dataEntries[key] = Buffer.from(value, "base64").toString("hex");
      }
    });
  }

  return {
    id: account.id,
    sequence: account.sequenceNumber(),
    subentryCount: account.subentry_count,
    thresholds: {
      low: account.thresholds.low_threshold,
      medium: account.thresholds.med_threshold,
      high: account.thresholds.high_threshold,
    },
    signers: account.signers.map((signer) => ({
      key: signer.key,
      weight: signer.weight,
      type: signer.type,
    })),
    balances: mapHorizonBalances(account),
    data: dataEntries,
    offers,
    network: getActiveNetworkId(),
    exportedAt: new Date().toISOString(),
  };
}

/** Download the account snapshot as a JSON file. */
export async function downloadAccountSnapshot(publicKey) {
  const snapshot = await getAccountSnapshot(publicKey);

  const filename = `kitewell-account-${snapshot.id.slice(0, 8)}-${Date.now()}.json`;
  const json = JSON.stringify(snapshot, null, 2);
  const blob = new Blob([json], { type: "application/json" });
  const url = URL.createObjectURL(blob);

  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();

  URL.revokeObjectURL(url);
}

export async function getAccountOffers(publicKey, options = {}) {
  return withHorizon429Backoff(async () => {
    const page = await getServer()
      .offers()
      .forAccount(publicKey)
      .order("desc")
      .call({ signal: options.signal });

    return page.records.map((offer) => {
      const offerId = offer.id ?? offer.offer_id ?? offer.offerId;
      const price = offer.price_r ?? offer.price;
      if (
        offerId === undefined ||
        !price ||
        price.n === undefined ||
        price.d === undefined
      ) {
        throw new Error("Horizon returned an incomplete offer record.");
      }

      return {
        offerId: String(offerId),
        selling: offerAssetDescriptor(offer.selling),
        buying: offerAssetDescriptor(offer.buying),
        // A missing amount stays null: the row shows it as unknown and
        // cannot cancel it, instead of the whole list failing to load.
        amount:
          offer.amount === undefined || offer.amount === null
            ? null
            : String(offer.amount),
        priceNumerator: String(price.n),
        priceDenominator: String(price.d),
      };
    });
  }, options);
}

function positivePricePart(value, label) {
  const text = String(value ?? "").trim();
  if (!/^\d+$/.test(text)) {
    throw new Error(`${label} must be a positive integer.`);
  }
  const number = Number(text);
  if (!Number.isSafeInteger(number) || number > 2147483647) {
    throw new Error(`${label} exceeds the Stellar price limit.`);
  }
  if (number < 1) throw new Error(`${label} must be a positive integer.`);
  return number;
}

/**
 * Build a manageSellOffer operation, including the zero-amount form used to
 * cancel an existing offer by its offer ID.
 */
export function buildManageSellOffer({
  selling,
  buying,
  amount,
  priceNumerator,
  priceDenominator,
  offerId = "0",
} = {}) {
  const sellingAsset = buildAsset(selling);
  const buyingAsset = buildAsset(buying);
  if (sellingAsset.toString() === buyingAsset.toString()) {
    throw new Error("Selling and buying assets must be different.");
  }

  return StellarSdk.Operation.manageSellOffer({
    selling: sellingAsset,
    buying: buyingAsset,
    amount: String(amount ?? ""),
    price: {
      n: positivePricePart(priceNumerator, "Price numerator"),
      d: positivePricePart(priceDenominator, "Price denominator"),
    },
    offerId: String(offerId),
  });
}

/**
 * Load the reserves this account is sponsoring for other accounts and
 * entries. Horizon indexes the operation history, so the read stays a plain
 * read-only pagination; the mapper groups sponsoring transactions by
 * sponsored account with locked reserve totals and drops sponsorships this
 * account received from someone else.
 *
 * @param {string} publicKey connected account (G…)
 * @param {{ baseReserveInStroops?: string|number }} [options]
 * @returns {Promise<Array<{ sponsoredAccount: string, entries: Array<object>,
 *   entryCount: number, lockedReserveInStroops: string,
 *   lockedReserveXlm: string }>>}
 */
export async function getOutgoingSponsorships(publicKey, options = {}) {
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(publicKey)) {
    throw new Error("Connect a valid Freighter address first.");
  }

  const page = await getServer()
    .operations()
    .forAccount(publicKey)
    .order("desc")
    .limit(200)
    .call();

  let baseReserveInStroops = options.baseReserveInStroops;
  if (baseReserveInStroops === undefined || baseReserveInStroops === null) {
    try {
      baseReserveInStroops = await getLatestBaseReserve();
    } catch {
      baseReserveInStroops = DEFAULT_BASE_RESERVE_STROOPS;
    }
  }

  return groupOutgoingSponsorships(page.records || [], publicKey, {
    baseReserveInStroops,
  });
}

/** Flat outgoing sponsorship rows for callers that do not need grouping. */
export async function getOutgoingSponsorshipRows(publicKey) {
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(publicKey)) {
    throw new Error("Connect a valid Freighter address first.");
  }

  const page = await getServer()
    .operations()
    .forAccount(publicKey)
    .order("desc")
    .limit(200)
    .call();

  return mapOutgoingSponsorships(page.records || [], publicKey);
}

export async function getBalance(publicKey, options = {}) {
  const balances = await getAccountBalances(publicKey, options);
  const xlm = balances.find((b) => b.isNative);
  return xlm ? xlm.balance : "0";
}

export async function getClaimableBalances(publicKey) {
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(publicKey)) {
    throw new Error("Connect a valid Freighter address first.");
  }

  const query = getServer().claimableBalances();
  const filtered = typeof query.claimant === "function"
    ? query.claimant(publicKey)
    : query.forSponsor(publicKey);
  const limited = filtered.limit(200);
  const ordered = typeof limited.order === "function" ? limited.order("desc") : limited;
  const page = await ordered.call();

  return (page.records || []).map((balance) => {
    const code =
      balance.asset === "native" || !balance.asset_code
        ? "XLM"
        : balance.asset_code;
    return {
      id: balance.id,
      code,
      asset:
        balance.asset === "native"
          ? "XLM"
          : `${balance.asset_code || balance.asset || "XLM"}`,
      assetCode: balance.asset_code || code,
      assetIssuer: balance.asset_issuer,
      amount: balance.amount,
      claimants: balance.claimants || [],
      sponsor: balance.sponsor || null,
      createdAt: balance.last_modified_time || null,
    };
  });
}

/**
 * Load recent account effects on demand (#775 fallback when no stream
 * is running; #770's shared stream manager will replace the source).
 */
export async function getAccountEffects(publicKey, limit = 100) {
  const page = await getServer()
    .effects()
    .forAccount(publicKey)
    .limit(limit)
    .order("desc")
    .call();
  return page.records || [];
}

/**
 * Stream account effects. Returns a close function. This is the
 * self-contained source until #770's shared Horizon stream manager
 * lands; callers consume the same effect records either way.
 */
export function streamAccountEffects(publicKey, onEffect, onError) {
  const close = getServer()
    .effects()
    .forAccount(publicKey)
    .cursor("now")
    .stream({
      // Effect records carry no transaction hash; read it from the operation
      // so alerts can tell the account's own transactions apart.
      onmessage: (effect) => {
        if (effect?.transaction_hash || typeof effect?.operation !== "function") {
          onEffect(effect);
          return;
        }
        effect
          .operation()
          .then(
            (operation) => onEffect({ ...effect, transaction_hash: operation?.transaction_hash ?? null }),
            () => onEffect(effect)
          );
      },
      onerror: (error) => onError?.(error),
    });
  return typeof close === "function" ? close : () => {};
}

/** Load a Horizon account record (batch destination pre-checks, #778). */
export async function loadHorizonAccount(publicKey) {
  return getServer().loadAccount(publicKey);
}

/**
 * Whether a submitted transaction was applied. A transaction Horizon does not
 * know yet can still apply until its time bound passes, so a 404 means
 * "not-applied" only after `maxTime` (Unix seconds) plus a margin for clock
 * drift; without a known `maxTime` it stays "unknown".
 */
export async function checkTransactionApplied(hash, { maxTime = null, nowSec } = {}) {
  try {
    const record = await getServer().transactions().transaction(hash).call();
    return record?.successful === false ? "not-applied" : "applied";
  } catch (error) {
    if (error?.response?.status === 404 || error?.name === "NotFoundError") {
      const bound = Number(maxTime);
      const now = nowSec ?? Math.floor(Date.now() / 1000);
      return Number.isFinite(bound) && bound > 0 && now > bound + 60 ? "not-applied" : "unknown";
    }
    return "unknown";
  }
}

/** Fetch one claimable balance by id; null when Horizon has no record. */
export async function getClaimableBalanceById(balanceId) {
  try {
    const record = await getServer()
      .claimableBalances()
      .claimableBalance(balanceId)
      .call();
    return record
      ? {
          id: record.id,
          amount: record.amount,
          asset: record.asset === "native" ? "XLM" : record.asset,
          code: record.asset_code || "XLM",
          issuer: record.asset_issuer || null,
          claimants: record.claimants || [],
          sponsor: record.sponsor || null,
          createdAt: record.last_modified_time || null,
        }
      : null;
  } catch {
    return null;
  }
}

/** Operation history touching a claimable balance (claim/clawback evidence). */
export async function getClaimableBalanceHistory(balanceId) {
  try {
    const page = await getServer()
      .operations()
      .forClaimableBalance(balanceId)
      .limit(200)
      .order("desc")
      .call();
    return (page.records || []).map((op) => ({
      type: op.type,
      source_account: op.source_account,
      transaction_hash: op.transaction_hash,
      balance_id: op.balance_id || balanceId,
      created_at: op.created_at,
    }));
  } catch {
    return [];
  }
}

export const listClaimableBalances = getClaimableBalances;

/**
 * Load one liquidity pool (both reserves and total shares) from Horizon.
 *
 * @param {string} poolId Horizon liquidity-pool id (`hex`).
 * @returns {Promise<object>} The Horizon liquidity-pool record.
 */
export async function getLiquidityPool(poolId) {
  if (typeof poolId !== "string" || !poolId) {
    throw new Error("A liquidity pool id is required.");
  }

  return getServer().liquidityPools().liquidityPoolId(poolId).call();
}

function validateLiquidityPoolId(poolId) {
  if (typeof poolId !== "string" || !/^[0-9a-f]{64}$/i.test(poolId)) {
    throw new Error("Pool ID must be 64 hexadecimal characters.");
  }
  return poolId.toLowerCase();
}

/**
 * Build a constant-product liquidity pool deposit operation.
 *
 * @param {string} poolId Horizon liquidity-pool id (`hex`).
 * @param {string} maxAmountA Maximum amount of reserve A to deposit.
 * @param {string} maxAmountB Maximum amount of reserve B to deposit.
 * @param {string} minPrice Minimum accepted reserve A/B price.
 * @param {string} maxPrice Maximum accepted reserve A/B price.
 * @returns {StellarSdk.xdr.Operation} The liquidity pool deposit operation.
 */
export function liquidityPoolDeposit(
  poolId,
  maxAmountA,
  maxAmountB,
  minPrice,
  maxPrice
) {
  return StellarSdk.Operation.liquidityPoolDeposit({
    liquidityPoolId: validateLiquidityPoolId(poolId),
    maxAmountA,
    maxAmountB,
    minPrice,
    maxPrice,
  });
}

/**
 * Build a constant-product liquidity pool withdrawal operation.
 *
 * @param {string} poolId Horizon liquidity-pool id (`hex`).
 * @param {string} amount Pool shares to burn.
 * @param {string} minAmountA Minimum reserve A to receive.
 * @param {string} minAmountB Minimum reserve B to receive.
 * @returns {StellarSdk.xdr.Operation} The liquidity pool withdrawal operation.
 */
export function liquidityPoolWithdraw(poolId, amount, minAmountA, minAmountB) {
  return StellarSdk.Operation.liquidityPoolWithdraw({
    liquidityPoolId: validateLiquidityPoolId(poolId),
    amount,
    minAmountA,
    minAmountB,
  });
}

/**
 * Load one page of payment history.
 *
 * @param {string} publicKey Account to page through.
 * @param {number} [limit] Page size; Horizon caps it at 50 server-side.
 * @param {string} [cursor] `nextCursor` from the previous page; omit for the
 *   first page.
 * @returns {Promise<{ records: object[], nextCursor: string|null }>} The
 *   mapped records plus the cursor for the next page (null on the last page).
 */
/** Read the operation id (TOID) from a trade id such as `123456-0`. */
export function tradeOperationId(trade) {
  const id = typeof trade === "string" ? trade : trade?.id;
  if (typeof id !== "string") return null;
  const match = /^(\d+)-/.exec(id.trim());
  return match ? match[1] : null;
}

/** Ledger in which a trade closed, read from its operation id. */
export function tradeLedger(trade) {
  const operationId = tradeOperationId(trade);
  if (operationId) {
    try {
      const ledger = Number(BigInt(operationId) >> 32n);
      if (Number.isSafeInteger(ledger) && ledger > 0) return ledger;
    } catch {
      /* fall through */
    }
  }
  return Number.isSafeInteger(trade?.ledger) ? trade.ledger : null;
}

/** Explorer link for the transaction that settled a trade, or null. */
export function tradeExplorerLink(trade, network = getActiveNetwork()) {
  const rawHash = trade?.transaction_hash ?? trade?.transactionHash;
  if (typeof rawHash !== "string" || !rawHash.trim()) return null;
  let hash;
  try {
    hash = normaliseTxHash(rawHash);
  } catch {
    return null;
  }
  if (network?.explorerBase) {
    return `${String(network.explorerBase).replace(/\/$/, "")}/tx/${hash}`;
  }
  if (network?.horizonUrl) {
    return `${String(network.horizonUrl).replace(/\/$/, "")}/transactions/${hash}`;
  }
  return null;
}

async function defaultFetchOperation(operationId) {
  const url = `${getActiveNetwork().horizonUrl}/operations/${encodeURIComponent(operationId)}`;
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Could not load operation ${operationId}.`);
  }
  return response.json();
}

async function addTradeSettlement(records, fetchOperation) {
  return Promise.all(
    (records || []).map(async (trade) => {
      const operationId = tradeOperationId(trade);
      let transactionHash = null;
      if (operationId) {
        try {
          const operation = await fetchOperation(operationId);
          transactionHash = normaliseTxHash(operation?.transaction_hash) || null;
        } catch {
          transactionHash = null;
        }
      }
      return {
        id: trade.id,
        ledger: tradeLedger(trade),
        transaction_hash: transactionHash,
        ledger_close_time: trade.ledger_close_time,
        offer_id: trade.offer_id,
        base_account: trade.base_account,
        base_amount: trade.base_amount,
        base_asset_type: trade.base_asset_type,
        base_asset_code: trade.base_asset_code,
        base_asset_issuer: trade.base_asset_issuer,
        counter_account: trade.counter_account,
        counter_amount: trade.counter_amount,
        counter_asset_type: trade.counter_asset_type,
        counter_asset_code: trade.counter_asset_code,
        counter_asset_issuer: trade.counter_asset_issuer,
        price: trade.price,
        base_is_seller: trade.base_is_seller,
      };
    })
  );
}

/** List an account's trades separately from its payments. */
export async function getTrades(
  publicKey,
  limit = 15,
  cursor,
  options = {}
) {
  if (!publicKey || typeof publicKey !== "string") {
    throw new Error("Public key is required.");
  }

  let builder = getServer()
    .trades()
    .forAccount(publicKey)
    .limit(limit)
    .order("desc");

  if (cursor) {
    builder = builder.cursor(cursor);
  }

  const response = await builder.call();
  const records = await addTradeSettlement(
    response.records,
    options.fetchOperation || defaultFetchOperation
  );

  return {
    records,
    nextCursor: response.records.length > 0
      ? response.records[response.records.length - 1].paging_token
      : null,
  };
}

const transactionDetailRequests = new Map();

/**
 * Read one transaction with its operations and effects from the active Horizon.
 * Read-only. Failed transactions are included (`include_failed`). Concurrent
 * reads for the same hash share one request.
 */
export function getTransactionDetails(input, options = {}) {
  const hash = normaliseTxHash(input);
  const base = getActiveNetwork().horizonUrl;
  const key = `${base}|${hash}`;

  const pending = transactionDetailRequests.get(key);
  if (pending) return pending;

  const read = async (path) => {
    const response = await fetch(`${base}/transactions/${hash}${path}`);
    if (response.status === 404) {
      throw new Error("Transaction not found on this network.");
    }
    if (!response.ok) {
      const error = new Error(`Could not load transaction (HTTP ${response.status}).`);
      error.status = response.status;
      throw error;
    }
    return response.json();
  };

  const request = withHorizon429Backoff(async () => {
    const [transaction, operationPage, effectPage] = await Promise.all([
      read(""),
      read("/operations?limit=200&include_failed=true"),
      read("/effects?limit=200"),
    ]);
    return {
      transaction,
      operations: operationPage?._embedded?.records || [],
      effects: effectPage?._embedded?.records || [],
    };
  }, options).finally(() => transactionDetailRequests.delete(key));

  transactionDetailRequests.set(key, request);
  return request;
}

/** Read a domain's or issuer's stellar.toml over HTTPS only. */
export async function fetchStellarToml(domainOrIssuer) {
  if (!domainOrIssuer || typeof domainOrIssuer !== "string") {
    throw new Error("Domain or issuer address is required.");
  }

  const trimmed = domainOrIssuer.trim();
  if (!trimmed) {
    throw new Error("Domain or issuer address is required.");
  }

  return StellarSdk.StellarTomlResolver.resolve(trimmed, {
    allowHttp: false,
  });
}
/** Fetch and parse a SEP-24 transfer server's /info endpoint. */
export async function fetchTransferServerInfo(transferServerUrl) {
  if (!transferServerUrl || typeof transferServerUrl !== "string") {
    throw new Error("Transfer server URL is required.");
  }

  const trimmed = transferServerUrl.trim();
  if (!trimmed) {
    throw new Error("Transfer server URL is required.");
  }

  // Only allow HTTPS URLs for security
  if (!trimmed.startsWith("https://")) {
    throw new Error("Transfer server URL must use HTTPS.");
  }

  // Build info endpoint URL, ensuring no double slashes
  const baseUrl = trimmed.endsWith("/") ? trimmed.slice(0, -1) : trimmed;
  const infoUrl = `${baseUrl}/info`;

  const response = await fetch(infoUrl);
  if (!response.ok) {
    throw new Error(
      `Failed to fetch transfer server info: ${response.status} ${response.statusText}`
    );
  }

  return response.json();
}

/** Read stellar.toml plus the anchor transfer server info when present. */
export async function fetchAnchorInfo(domainOrIssuer) {
  const toml = await fetchStellarToml(domainOrIssuer);

  let transferServerInfo = null;
  if (toml.TRANSFER_SERVER) {
    try {
      transferServerInfo = await fetchTransferServerInfo(toml.TRANSFER_SERVER);
    } catch {
      // If the info endpoint fails, we still return the toml data
      transferServerInfo = null;
    }
  }

  return {
    toml,
    transferServerInfo,
  };
}

/** Read an account's balance for one issued asset; throws when no trustline. */
export async function getAccountAssetBalance(
  publicKey,
  assetCode,
  assetIssuer
) {
  const account = await getServer().loadAccount(publicKey);
  const code = (assetCode || "").trim().toUpperCase();
  const match = mapHorizonBalances(account).find(
    (balance) =>
      !balance.isNative &&
      balance.code === code &&
      balance.issuer === assetIssuer
  );

  if (!match) {
    throw new Error(`Holder has no trustline for ${code || "that asset"}.`);
  }
  return match.balance;
}

export async function getTransactions(publicKey, limit = 15, cursor, options = {}) {
  if (backendIsUsable("payments")) {
    const network = getActiveNetworkId();
    try {
      const page = options.signal
        ? await fetchPaymentsViaApi(publicKey, limit, cursor, options)
        : await fetchPaymentsViaApi(publicKey, limit, cursor, network);
      if (getActiveNetworkId() !== network) throw new Error("Network changed while reading payments.");
      return page;
    } catch (error) {
      if (getActiveNetworkId() === network) capabilities.recordFailure(error);
      /* fall back to direct Horizon */
    }
  }

  return withHorizon429Backoff(async () => {
    let request = getServer()
      .payments()
      .forAccount(publicKey)
      .limit(limit)
      .order("desc")
      .join("transactions");
    if (cursor) request = request.cursor(cursor);
    const payments = await request.call();
    const lastRaw = payments.records[payments.records.length - 1];

    return {
      records: payments.records
        .filter((p) => p.type === "payment")
        .map((p) => ({
          id: p.id,
          from: p.from,
          to: p.to,
          amount: p.amount,
          asset_type: p.asset_type,
          asset_code: p.asset_code || "XLM",
          transaction_hash: p.transaction_hash,
          created_at: p.created_at,
          ...mapTransactionFee(p.transaction),
          ...mapTransactionSources(p.transaction),
          ...paymentMemoFields(p.transaction),
        })),
      nextCursor:
        payments.records.length < limit ? null : (lastRaw?.paging_token ?? null),
    };
  }, options);
}

/**
 * Forward page of payments after a cursor (issue #774 gap fill).
 * Returns raw Horizon records so the timeline can map path payments and
 * account merges the paged mapper drops. nextCursor is null on a short page.
 */
export async function fetchPaymentsForward(publicKey, { cursor, limit = 50 } = {}) {
  return withHorizon429Backoff(async () => {
    let request = getServer().payments().forAccount(publicKey).limit(limit).order("asc").join("transactions");
    if (cursor) request = request.cursor(cursor);
    const payments = await request.call();
    const lastRaw = payments.records[payments.records.length - 1];
    return {
      records: payments.records,
      nextCursor: payments.records.length < limit ? null : (lastRaw?.paging_token ?? null),
    };
  });
}

/**
 * Group payment records under the UTC day of their ledger close time.
 *
 * Days are ordered newest first; records keep their input order inside a day.
 * A record without a usable `created_at` goes to a trailing `day: null` group.
 * Re-run it on the full merged list after each page so new rows land in the
 * correct existing day.
 *
 * @param {object[]} records Payment records carrying a `created_at` ISO time.
 * @returns {{ day: string|null, records: object[] }[]} `day` is `YYYY-MM-DD`
 *   (UTC), or null for the Unknown group.
 */
export function groupPaymentsByDay(records) {
  const byDay = new Map();
  for (const record of records) {
    const time = Date.parse(record?.created_at);
    const day = Number.isNaN(time) ? null : new Date(time).toISOString().slice(0, 10);
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push(record);
  }

  const dated = [...byDay.keys()].filter((day) => day !== null).sort().reverse();
  const days = byDay.has(null) ? [...dated, null] : dated;
  return days.map((day) => ({ day, records: byDay.get(day) }));
}

/** Read one transaction and all its operations directly from the active Horizon. */
export async function getTransactionByHash(input, options = {}) {
  const hash = normaliseTxHash(input);
  const base = getActiveNetwork().horizonUrl;

  const read = async (url) => {
    const response = await fetch(url, { signal: options.signal });
    if (response.status === 404) {
      throw new Error("Transaction not found on this network.");
    }
    if (!response.ok) {
      const error = new Error(`Could not load transaction (HTTP ${response.status}).`);
      error.status = response.status;
      throw error;
    }
    return response.json();
  };

  return withHorizon429Backoff(async () => {
    const transaction = await read(`${base}/transactions/${hash}`);
    const operationPage = await read(`${base}/transactions/${hash}/operations?limit=200`);
    return { transaction, operations: operationPage?._embedded?.records || [] };
  }, options);
}

const MEMO_LOOKUP_CONCURRENCY = 5;

/**
 * Read the memo of each distinct transaction hash straight from Horizon.
 * Payment records carry no memo, so the CSV export looks them up here.
 *
 * @param {string[]} hashes Transaction hashes, duplicates allowed.
 * @param {object} [options] Forwarded to the Horizon read (`signal`, `sleep`).
 * @returns {Promise<Map<string, string>>} Memo by hash; "" when a transaction has none.
 */
export async function getTransactionMemos(hashes, options = {}) {
  const unique = [...new Set(hashes)];
  const base = getActiveNetwork().horizonUrl;
  const memos = new Map();

  const lookup = async (hash) => {
    const transaction = await withHorizon429Backoff(async () => {
      const response = await fetch(`${base}/transactions/${hash}`, { signal: options.signal });
      if (!response.ok) {
        const error = new Error(`Could not load transaction (HTTP ${response.status}).`);
        error.status = response.status;
        throw error;
      }
      return response.json();
    }, options);
    memos.set(hash, transaction?.memo ?? "");
  };

  for (let i = 0; i < unique.length; i += MEMO_LOOKUP_CONCURRENCY) {
    await Promise.all(unique.slice(i, i + MEMO_LOOKUP_CONCURRENCY).map(lookup));
  }
  return memos;
}

export const PAYMENTS_CSV_COLUMNS = [
  "time",
  "direction",
  "asset",
  "amount",
  "other_account",
  "memo",
  "hash",
];

export const PAYMENTS_CSV_FILENAME = "kitewell-payments.csv";

/**
 * Build the CSV for the payments currently loaded in the history list.
 * An empty list yields the header row only.
 *
 * @param {object[]} payments Loaded payment records.
 * @param {string} publicKey Connected account; decides direction and other account.
 * @param {Map<string, string>} [memosByHash] Memo per transaction hash.
 * @returns {string} CRLF-terminated CSV text.
 */
export function buildPaymentsCsv(payments, publicKey, memosByHash = new Map()) {
  const rows = payments.map((payment) => {
    const isOutgoing = payment.from === publicKey;
    return {
      time: payment.created_at ?? "",
      direction: isOutgoing ? "sent" : "received",
      asset: payment.asset_code || "XLM",
      amount: payment.amount,
      other_account: isOutgoing ? payment.to : payment.from,
      memo: memosByHash.get(payment.transaction_hash) ?? "",
      hash: payment.transaction_hash,
    };
  });
  return rowsToCsv(rows, PAYMENTS_CSV_COLUMNS);
}

/** Deep-link into the hash status watch panel for a transaction. */
export function statusWatchHref(hash) {
  return `#status-watch/${encodeURIComponent(hash)}`;
}

/**
 * Map a Horizon pending-queue record into the fields the panel renders.
 * Accepts both short lab names and classic Horizon transaction field names.
 */
export function mapPendingTransaction(record) {
  const status = String(
    record.status ?? record.tx_status ?? "pending"
  ).toLowerCase();

  return {
    hash: record.hash,
    fee: String(record.fee ?? record.fee_charged ?? record.max_fee ?? ""),
    sequence: String(
      record.sequence ?? record.source_account_sequence ?? ""
    ),
    status,
  };
}

/**
 * Legacy fallback delay between offer-watch reads, used only when no ledger
 * clock is supplied. With a clock (#772) the watch wakes per closed ledger
 * and this constant plays no part. It stays exported because existing tests
 * and callers reference it.
 */
export const OFFER_POLL_INTERVAL_MS = 5000;

/**
 * Wake-on-ledger plumbing for a clock-driven offer watch. A ledger closing
 * while a read is in flight is queued so the next wait returns immediately.
 * The wait rejects on abort, matching `defaultSleep`. Returns null when
 * there is no usable clock (caller falls back to the interval timer).
 */
function offerLedgerWake(clock, signal) {
  if (!clock || typeof clock.subscribe !== "function") return null;
  let resolveWait = null;
  let queued = false;
  let unsubscribe;
  let subscribing = true;
  try {
    unsubscribe = clock.subscribe(() => {
      // Ignore immediate delivery of the clock's current latest: the first
      // offer read already reflects it.
      if (subscribing) return;
      if (resolveWait) {
        const resolve = resolveWait;
        resolveWait = null;
        resolve();
      } else {
        queued = true;
      }
    });
  } catch {
    return null;
  } finally {
    subscribing = false;
  }
  return {
    wait() {
      if (signal?.aborted) return Promise.reject(abortError());
      if (queued) {
        queued = false;
        return Promise.resolve();
      }
      return new Promise((resolve, reject) => {
        const onAbort = () => {
          if (resolveWait === finish) resolveWait = null;
          reject(abortError());
        };
        const finish = () => {
          signal?.removeEventListener?.("abort", onAbort);
          resolve();
        };
        resolveWait = finish;
        signal?.addEventListener?.("abort", onAbort, { once: true });
      });
    },
    dispose() {
      resolveWait = null;
      try {
        unsubscribe?.();
      } catch {
        // Disposal must not mask the watch result.
      }
    },
  };
}

function horizonAssetLabel(asset = {}) {
  if (!asset) return null;
  if (asset.asset_type === "native") return "XLM";
  return asset.asset_code ?? null;
}

/**
 * Load one page of trades for an account.
 *
 * @param {string} publicKey Account to page through.
 * @param {number} [limit] Page size; Horizon caps it at 200 server-side.
 * @param {string} [cursor] Paging cursor from the previous page; omit for the
 *   first page.
 * @returns {Promise<{ records: object[], nextCursor: string|null }>} The
 *   mapped trade records plus the cursor for the next page (null on the last
 *   page).

 */
/**
 * List transactions for an account that are still pending on Horizon.
 *
 * Hits `GET {horizon}/accounts/{id}/pending_transactions`. A 404 means an
 * empty queue (not an error). Applied records in the payload are dropped.
 *
 * @param {string} publicKey Connected account.
 * @returns {Promise<object[]>} Pending rows with hash, fee, and sequence.
 * Map a Horizon offer record into the fields the watch panel renders. The
 * remaining `amount` shrinks as the offer fills; `price` is the offered price.
 */
export function mapOfferRecord(record) {
  return {
    id: String(record.id),
    seller: record.seller ?? null,
    amount: record.amount ?? "0",
    price: record.price ?? null,
    selling: horizonAssetLabel(record.selling),
    buying: horizonAssetLabel(record.buying),
  };
}

function isOfferGoneError(error) {
  const status = error?.response?.status ?? error?.status;
  return status === 404 || error?.name === "NotFoundError";
}

async function accountStillListsOffer(fetchAccountOffers, publicKey, offerId) {
  const page = await fetchAccountOffers(publicKey);
  const records = page?.records ?? page ?? [];
  return records.some((record) => String(record.id) === String(offerId));
}

/**
 * Watch one placed offer until it leaves the order book or the watch stops.
 *
 * Each poll reports the current remaining amount and price through `onUpdate`.
 * A 404 ends the watch with `status: "gone"`; when an account is supplied the
 * watch then says whether that account still lists the offer id, without
 * guessing whether the disappearance was a fill or a cancel. Stopping the
 * watch (abort signal) only stops the polling — it never touches the offer.
 *
 * @param {string|number} offerId Horizon offer id
 * @param {object} [options]
 * @param {string} [options.publicKey] Account used for the gone check
 * @param {AbortSignal} [options.signal]
 * @param {object} [options.clock] Ledger clock (`ledgerClock` alias accepted);
 *   the watch wakes on each closed ledger instead of a private timer.
 * @param {number} [options.intervalMs] Fallback delay when no clock is given.
 * @param {number} [options.maxPolls]
 * @param {(offer: object) => void} [options.onUpdate]
 * @returns {Promise<{ status: "gone"|"still-open", stillListed: boolean|null }>}
 */
export async function watchOfferUntilGone(offerId, options = {}) {
  const {
    publicKey,
    signal,
    intervalMs = OFFER_POLL_INTERVAL_MS,
    maxPolls = 120,
    onUpdate = () => {},
    fetchOffer = (id) => getServer().offers().offer(id).call(),
    fetchAccountOffers = (account) =>
      getServer().offers().forAccount(account).limit(200).call(),
    sleep = defaultSleep,
    clock = null,
    ledgerClock = null,
  } = options;

  if (!/^\d+$/.test(String(offerId ?? "")) || Number(offerId) <= 0) {
    throw new Error("Offer id must be a positive number.");
  }

  const wake = offerLedgerWake(clock ?? ledgerClock, signal);
  try {
    for (let attempt = 0; attempt < maxPolls; attempt += 1) {
      if (signal?.aborted) throw abortError();

      try {
        const record = await fetchOffer(offerId);
        onUpdate(mapOfferRecord(record));
      } catch (error) {
        if (!isOfferGoneError(error)) throw error;

        let stillListed = null;
        if (publicKey) {
          try {
            stillListed = await accountStillListsOffer(
              fetchAccountOffers,
              publicKey,
              offerId
            );
          } catch {
            // The gone answer stands even if the account check fails.
            stillListed = null;
          }
        }

        onUpdate(null);
        return { status: "gone", stillListed };
      }

      if (attempt < maxPolls - 1) {
        if (wake) await wake.wait();
        else await sleep(intervalMs, signal);
      }
    }

    return { status: "still-open", stillListed: null };
  } finally {
    wake?.dispose();
  }
}

export function selectPendingTransactions(records = []) {
  return records
    .filter((row) => String(row.status || row.tx_status || "").toLowerCase() === "pending")
    .map((row) => ({
      hash: row.hash,
      fee: row.fee ?? row.max_fee ?? null,
      sequence: row.sequence ?? null,
      status: "pending",
    }));
}

export async function getPendingTransactions(publicKey) {
  return withHorizon429Backoff(async () => {
    const url = `${getActiveNetwork().horizonUrl}/accounts/${encodeURIComponent(
      publicKey
    )}/pending_transactions`;
    const response = await fetch(url);
    if (response.status === 404) return [];
    if (!response.ok) {
      const error = new Error("Could not load pending transactions.");
      error.status = response.status;
      throw error;
    }
    const body = await response.json();
    return selectPendingTransactions(body?._embedded?.records || []);
  });
}

export async function getAccountTrades(publicKey, { limit = 10, cursor } = {}) {
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(publicKey)) {
    throw new Error("Connect a valid Freighter address first.");
  }
  let builder = getServer().trades().forAccount(publicKey).limit(limit).order("desc");
  if (cursor) builder = builder.cursor(cursor);
  const response = await builder.call();
  const records = response.records || [];
  return {
    records: await addTradeSettlement(records, defaultFetchOperation),
    nextCursor: records.length > 0
      ? records[records.length - 1].paging_token
      : null,
  };
}

export {
  listEnvelopeSignatures,
  summarizeEnvelopeSignatures,
} from "./multisigEnvelope";

export {
  MEMO_REQUIRED_DATA_KEY,
  MEMO_REQUIRED_VALUE,
  MEMO_REQUIRED_BASE64,
  MEMO_REQUIRED_CACHE_TTL_MS,
  MemoRequiredError,
  checkMemoRequired,
  clearMemoRequiredCache,
  hasTransactionMemo,
  isMemoRequiredDataValue,
  resolveCheckableDestination,
} from "./memoRequired";

function getServer() {
  return new StellarSdk.Horizon.Server(getActiveNetwork().horizonUrl);
}

export async function getLatestLedger(networkId = getActiveNetworkId()) {
  const network = getNetworkById(networkId);
  if (!network) {
    throw new Error(`Unsupported network: ${networkId}`);
  }

  const response = await new StellarSdk.Horizon.Server(network.horizonUrl)
    .ledgers()
    .order("desc")
    .limit(1)
    .call();
  const ledger = response.records?.[0];
  if (!ledger) {
    throw new Error("Horizon returned no latest ledger.");
  }

  const sequence = Number(ledger.sequence);
  const closedAt = Date.parse(ledger.closed_at);
  const baseFee = String(ledger.base_fee_in_stroops ?? "");
  const baseReserve = String(ledger.base_reserve_in_stroops ?? "");
  if (!Number.isSafeInteger(sequence) || sequence < 1) {
    throw new Error("Latest ledger has an invalid sequence.");
  }
  if (!Number.isFinite(closedAt)) {
    throw new Error("Latest ledger has an invalid close time.");
  }
  if (!/^\d+$/.test(baseFee)) {
    throw new Error("Latest ledger has an invalid base fee.");
  }
  if (!/^[1-9]\d*$/.test(baseReserve)) {
    throw new Error("Latest ledger has an invalid base reserve.");
  }

  return {
    sequence,
    closedAt: new Date(closedAt).toISOString(),
    baseFeeInStroops: baseFee,
    baseReserveInStroops: baseReserve,
  };
}

export async function getLatestBaseReserve() {
  const response = await getServer()
    .ledgers()
    .order("desc")
    .limit(1)
    .call();
  const baseReserve = response.records?.[0]?.base_reserve_in_stroops;
  if (!/^\d+$/.test(String(baseReserve ?? "")) || Number(baseReserve) <= 0) {
    throw new Error("Latest ledger did not include a valid base reserve.");
  }
  return String(baseReserve);
}

export function isFederationAddress(destination) {
  return typeof destination === "string" && destination.includes("*");
}

/**
 * Resolve a SEP-2 federation address to a Stellar account.
 * Public keys and other strings without an asterisk are returned unchanged.
 */
export async function resolveFederationAddress(destination) {
  const value = typeof destination === "string" ? destination.trim() : "";
  if (!value) return value;
  if (!isFederationAddress(value)) return value;

  const separator = value.indexOf("*");
  const name = value.slice(0, separator).trim();
  const domain = value.slice(separator + 1).trim();
  if (!name || !domain) {
    throw new Error("Federation address must look like name*domain.");
  }

  let tomlResponse;
  try {
    tomlResponse = await fetch(`https://${domain}/.well-known/stellar.toml`);
  } catch {
    throw new Error(`Could not load stellar.toml for ${domain}.`);
  }
  if (!tomlResponse.ok) {
    throw new Error(`Could not load stellar.toml for ${domain}.`);
  }

  const toml = await tomlResponse.text();
  const federationMatch = toml.match(
    /^\s*FEDERATION_SERVER\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s#]+))\s*(?:#.*)?$/im
  );
  const federationServer = (
    federationMatch?.[1] ||
    federationMatch?.[2] ||
    federationMatch?.[3] ||
    ""
  ).trim();
  if (!federationServer) {
    throw new Error(`${domain} has no FEDERATION_SERVER in its stellar.toml.`);
  }

  let federationUrl;
  try {
    federationUrl = new URL(federationServer);
  } catch {
    throw new Error(`${domain} has an invalid FEDERATION_SERVER URL.`);
  }
  federationUrl.searchParams.set("type", "name");
  federationUrl.searchParams.set("q", value);

  let federationResponse;
  try {
    federationResponse = await fetch(federationUrl.toString());
  } catch {
    throw new Error("Federation lookup failed. Try again in a moment.");
  }
  if (!federationResponse.ok) {
    throw new Error("Federation lookup failed. Check the federation address.");
  }

  let federation;
  try {
    federation = await federationResponse.json();
  } catch {
    throw new Error("Federation server returned an invalid response.");
  }

  const account = typeof federation.account === "string" ? federation.account.trim() : "";
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(account)) {
    throw new Error("Federation lookup did not return a valid Stellar account.");
  }
  return account;
}

export const resolvePaymentDestination = resolveFederationAddress;
/**
 * Whether the recorded backend capability state allows a backend read for
 * `feature` on the active network (#831). Before the first probe this is
 * optimistic; after a probe the recorded routes and network decide.
 */
function backendIsUsable(feature = "account") {
  return capabilities.can(feature, { networkId: getActiveNetworkId() });
}

export function explorerAccountUrl(publicKey) {
  const network = getActiveNetwork();
  return network.explorerBase
    ? `${network.explorerBase}/account/${publicKey}`
    : `${network.horizonUrl}/accounts/${publicKey}`;
}

export function explorerTxUrl(hash) {
  const network = getActiveNetwork();
  return network.explorerBase
    ? `${network.explorerBase}/tx/${hash}`
    : `${network.horizonUrl}/transactions/${hash}`;
}

/**
 * Read Horizon's `/fee_stats` and expose the last ledger's charged-fee mode and
 * the p10/p99 percentiles used by the fee selector.
 *
 * @returns {Promise<{mode: string, p10: string, p99: string,
 *   baseFee: string, lastLedger: string|null}>}
 */
export async function getFeeStats() {
  const stats = await getServer().feeStats();
  const charged = stats?.fee_charged ?? {};
  const fallback = String(
    stats?.last_ledger_base_fee ?? StellarSdk.BASE_FEE
  );

  return {
    mode: String(charged.mode ?? fallback),
    p10: String(charged.p10 ?? fallback),
    p99: String(charged.p99 ?? fallback),
    baseFee: fallback,
    lastLedger: stats?.last_ledger ? String(stats.last_ledger) : null,
  };
}

export const MAX_ASSET_CODE_LENGTH = 12;
export const MAX_DATA_NAME_BYTES = 64;
export const MAX_DATA_VALUE_BYTES = 64;

export function utf8ByteLength(value) {
  return new TextEncoder().encode(value == null ? "" : String(value)).length;
}

export function validateDataName(name) {
  const normalized = String(name ?? "");
  if (!normalized) throw new Error("Data name is required.");
  if (utf8ByteLength(normalized) > MAX_DATA_NAME_BYTES) {
    throw new Error("Data name must be 64 UTF-8 bytes or fewer.");
  }
  return normalized;
}

export function validateDataValue(value) {
  const normalized = value == null ? "" : String(value);
  if (utf8ByteLength(normalized) > MAX_DATA_VALUE_BYTES) {
    throw new Error("Data value must be 64 UTF-8 bytes or fewer.");
  }
  return normalized;
}

function dataValueBytes(value) {
  if (value == null) return new Uint8Array();
  if (typeof value === "string") {
    try {
      const binary = atob(value);
      return Uint8Array.from(binary, (char) => char.charCodeAt(0));
    } catch {
      return new TextEncoder().encode(value);
    }
  }
  if (value instanceof Uint8Array) return value;
  return new TextEncoder().encode(String(value));
}

function decodeUtf8(bytes) {
  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(bytes), isBinary: false };
  } catch {
    return {
      text: Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(""),
      isBinary: true,
    };
  }
}

export function formatDataValue(value) {
  return decodeUtf8(dataValueBytes(value)).text;
}

/** True when the value is not valid UTF-8 and is therefore shown as hex. */
export function isBinaryDataValue(value) {
  return decodeUtf8(dataValueBytes(value)).isBinary;
}

export function mapAccountDataEntries(account) {
  if (Array.isArray(account?.dataEntries)) {
    return account.dataEntries
      .filter((entry) => entry && typeof entry.name === "string")
      .map((entry) => ({ name: entry.name, value: entry.value }))
      .sort((left, right) => left.name.localeCompare(right.name));
  }

  let data = account?.data_attr;
  if ((!data || typeof data !== "object") && typeof account?.data === "function") {
    data = account.data();
  } else if ((!data || typeof data !== "object") && account?.data && typeof account.data === "object") {
    data = account.data;
  }
  if (!data || typeof data !== "object") return [];
  return Object.entries(data)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, value]) => ({ name, value }));
}
export const getAccountDataEntries = mapAccountDataEntries;
export const formatAccountDataValue = formatDataValue;
export const isBinaryAccountDataValue = isBinaryDataValue;
export const validateManageDataName = validateDataName;
export const validateManageDataValue = validateDataValue;

export function describeOfferFill(offer) {
  try {
    const remaining = parseXlmToStroops(offer.amount);
    const original = offer.originalAmount == null ? null : parseXlmToStroops(offer.originalAmount);
    const current = formatStroops(remaining);
    const cancellable = remaining > 0n;
    if (original === null || original < remaining) return { state: "original-unknown", remaining: current, cancellable };
    return {
      state: original === remaining ? "open" : "partial",
      remaining: current,
      original: formatStroops(original),
      filled: formatStroops(original - remaining),
      cancellable,
    };
  } catch {
    return { state: "unknown", cancellable: false };
  }
}

export async function getOfferOriginalAmount(offer, {
  fetchOfferTrades = (id, cursor) => {
    const query = getServer().trades().forOffer(id).limit(200);
    return (cursor ? query.cursor(cursor) : query).call();
  },
} = {}) {
  try {
    let total = parseXlmToStroops(offer.amount);
    let cursor;
    const selling = offer.selling;
    for (let page = 0; page < 20; page += 1) {
      const { records } = await fetchOfferTrades(offer.offerId, cursor);
      for (const trade of records) {
        const side = ["base", "counter"].find(part => selling.isNative
          ? trade[`${part}_asset_type`] === "native"
          : trade[`${part}_asset_code`] === selling.code && trade[`${part}_asset_issuer`] === selling.issuer);
        if (!side) return null;
        total += parseXlmToStroops(trade[`${side}_amount`]);
      }
      if (records.length < 200) return formatStroops(total);
      const next = records.at(-1)?.paging_token;
      if (!next || next === cursor) return null;
      cursor = next;
    }
    return null;
  } catch {
    return null;
  }
}

export async function withOfferOriginalAmounts(offers, options) {
  return Promise.all(offers.map(async offer => ({
    ...offer,
    originalAmount: await getOfferOriginalAmount(offer, options),
  })));
}
