import * as StellarSdk from "@stellar/stellar-sdk";
import { signTransactionWithWallet } from "./walletAdapter";
import { getActiveNetwork } from "./network";
import { rememberSignedSubmission } from "./inflightStore";
import {
  buildClassicTransaction,
  loadClassicAccount,
  submitClassicTransaction,
} from "./classicPipeline";
import {
  DEFAULT_BASE_RESERVE_STROOPS,
  availableNativeInStroops,
  formatStroops,
  reserveUnitsForEntry,
} from "./accountReserve";
import { getLatestBaseReserve } from "./stellar";

/**
 * Ending a sponsorship is a separate transaction, and the lab had no form for
 * one entry. These helpers turn one row of the sponsorship list into exactly
 * one revoke-sponsorship operation, and also plan one grouped reclaim
 * transaction for every entry of a sponsored account that can take over its
 * own reserve.
 *
 * A row is what the list holds for one entry, for example:
 *   { sponsoredAccount: "G…", entryType: "trustline",
 *     assetCode: "USDC", assetIssuer: "G…" }
 *
 * Rows whose entry cannot be identified produce no action: the panel must not
 * offer an end button it cannot turn into an operation.
 */

const MAX_ASSET_CODE_LENGTH = 12;
const MAX_RECLAIM_OPERATIONS = 100;

export const UNIDENTIFIED_ENTRY_MESSAGE =
  "This sponsorship entry cannot be identified, so it cannot be ended.";
export const NO_RECLAIMABLE_ENTRIES_MESSAGE =
  "No reclaimable sponsorship entries for this account.";

function normalizedType(row = {}) {
  const entryType = String(row?.entryType ?? row?.entry_type ?? "")
    .trim()
    .toLowerCase();
  const operationType = String(row?.operationType ?? row?.operation_type ?? "")
    .trim()
    .toLowerCase();
  if (entryType && entryType !== "other entry" && entryType !== "other") {
    return entryType;
  }
  return operationType || entryType;
}

/** Identify the sponsored ledger entry behind a sponsorship row. */
export function identifySponsorshipEntry(row = {}) {
  const sponsoredAccount =
    typeof row?.sponsoredAccount === "string"
      ? row.sponsoredAccount.trim()
      : "";
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(sponsoredAccount)) return null;

  const type = normalizedType(row);

  if (
    type === "account" ||
    type === "create_account" ||
    type === "account reserve"
  ) {
    return {
      entryType: "account",
      operationType: "create_account",
      sponsoredAccount,
      entryLabel: "account reserve",
    };
  }

  if (type === "trustline" || type === "change_trust") {
    const assetCode =
      typeof row.assetCode === "string"
        ? row.assetCode.trim().toUpperCase()
        : typeof row.asset_code === "string"
          ? row.asset_code.trim().toUpperCase()
          : "";
    const assetIssuer =
      typeof row.assetIssuer === "string"
        ? row.assetIssuer.trim()
        : typeof row.asset_issuer === "string"
          ? row.asset_issuer.trim()
          : "";

    if (!assetCode || assetCode.length > MAX_ASSET_CODE_LENGTH) return null;
    if (!StellarSdk.StrKey.isValidEd25519PublicKey(assetIssuer)) return null;

    return {
      entryType: "trustline",
      operationType: "change_trust",
      sponsoredAccount,
      assetCode,
      assetIssuer,
      entryLabel: `${assetCode}:${assetIssuer}`,
    };
  }

  if (
    type === "data" ||
    type === "data entry" ||
    type === "data_entry" ||
    type === "manage_data"
  ) {
    const name = String(row.name ?? row.dataName ?? row.data_name ?? "").trim();
    if (!name) return null;
    return {
      entryType: "data",
      operationType: "manage_data",
      sponsoredAccount,
      name,
      entryLabel: `data:${name}`,
    };
  }

  if (type === "signer" || type === "set_options") {
    const signerKey = String(
      row.signerKey ?? row.signer_key ?? row.key ?? ""
    ).trim();
    if (!StellarSdk.StrKey.isValidEd25519PublicKey(signerKey)) return null;
    return {
      entryType: "signer",
      operationType: "set_options",
      sponsoredAccount,
      signerKey,
      entryLabel: `signer ${signerKey}`,
    };
  }

  return null;
}

/** True when the row can be turned into a revoke-sponsorship operation. */
export function hasEndSponsorshipAction(row) {
  return identifySponsorshipEntry(row) !== null;
}

/**
 * What the confirmation shows before anything is signed: the sponsored account
 * and the entry being revoked.
 */
export function describeEndSponsorship(row) {
  const entry = identifySponsorshipEntry(row);
  if (!entry) return null;

  const entryLabel =
    entry.entryType === "trustline"
      ? `${entry.entryLabel} trustline`
      : entry.entryLabel;
  return {
    sponsoredAccount: entry.sponsoredAccount,
    entryType: entry.entryType,
    entryLabel,
    message:
      `End the sponsorship of the ${entryLabel} held by ` +
      `${entry.sponsoredAccount}? This sends one revoke-sponsorship ` +
      "operation; nothing else about the account changes.",
  };
}

/** The single revoke-sponsorship operation for a sponsorship row. */
export function revokeSponsorshipOperation(row) {
  const entry = identifySponsorshipEntry(row);
  if (!entry) throw new Error(UNIDENTIFIED_ENTRY_MESSAGE);

  if (entry.entryType === "account") {
    return StellarSdk.Operation.revokeAccountSponsorship({
      account: entry.sponsoredAccount,
    });
  }
  if (entry.entryType === "trustline") {
    return StellarSdk.Operation.revokeTrustlineSponsorship({
      account: entry.sponsoredAccount,
      asset: new StellarSdk.Asset(entry.assetCode, entry.assetIssuer),
    });
  }
  if (entry.entryType === "data") {
    return StellarSdk.Operation.revokeDataSponsorship({
      account: entry.sponsoredAccount,
      name: entry.name,
    });
  }
  if (entry.entryType === "signer") {
    return StellarSdk.Operation.revokeSignerSponsorship({
      account: entry.sponsoredAccount,
      signer: { ed25519PublicKey: entry.signerKey },
    });
  }
  throw new Error(UNIDENTIFIED_ENTRY_MESSAGE);
}

/** Build the one-operation transaction that ends a sponsorship. */
export function buildRevokeSponsorshipTransaction({
  sponsor,
  row,
  sequence = "0",
  passphrase = getActiveNetwork().passphrase,
  timeout = 180,
} = {}) {
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(sponsor)) {
    throw new Error("Connect a valid Freighter address first.");
  }

  return buildClassicTransaction(
    new StellarSdk.Account(sponsor, sequence),
    [revokeSponsorshipOperation(row)],
    { timeout, networkPassphrase: passphrase }
  );
}

function normalizeBaseReserve(value) {
  try {
    const parsed = BigInt(
      String(value ?? DEFAULT_BASE_RESERVE_STROOPS)
    );
    return parsed > 0n ? parsed : BigInt(DEFAULT_BASE_RESERVE_STROOPS);
  } catch {
    return BigInt(DEFAULT_BASE_RESERVE_STROOPS);
  }
}

function readOwnerBalance(ownerBalance, ownerAccount) {
  if (typeof ownerBalance === "string" || typeof ownerBalance === "number") {
    return { balance: String(ownerBalance), sellingLiabilities: "0" };
  }
  if (ownerBalance && typeof ownerBalance === "object") {
    if (ownerBalance.availableBalance !== undefined) {
      return {
        balance: String(ownerBalance.availableBalance),
        sellingLiabilities: "0",
      };
    }
    if (ownerBalance.balance !== undefined) {
      return {
        balance: String(ownerBalance.balance),
        sellingLiabilities: String(ownerBalance.sellingLiabilities ?? "0"),
      };
    }
  }
  const account = ownerAccount ?? ownerBalance;
  if (account && typeof account === "object") {
    const native = (account.balances || []).find(
      (balance) => balance.asset_type === "native" || balance.isNative
    );
    if (native) {
      return {
        balance: String(native.balance ?? "0"),
        sellingLiabilities: String(
          native.selling_liabilities ?? native.sellingLiabilities ?? "0"
        ),
      };
    }
    if (account.nativeBalance !== undefined) {
      return {
        balance: String(account.nativeBalance),
        sellingLiabilities: String(account.sellingLiabilities ?? "0"),
      };
    }
  }
  return { balance: null, sellingLiabilities: "0" };
}

/**
 * Split a chosen account's outgoing sponsorships into entries that can be
 * revoked in one transaction and entries whose owner cannot take over the
 * reserve yet.
 */
export function planAccountSponsorshipReclaim({
  sponsoredAccount,
  entries = [],
  ownerBalance = null,
  ownerAccount = null,
  baseReserveInStroops = DEFAULT_BASE_RESERVE_STROOPS,
  maxOperations = MAX_RECLAIM_OPERATIONS,
} = {}) {
  const baseReserve = normalizeBaseReserve(baseReserveInStroops);
  const { balance, sellingLiabilities } = readOwnerBalance(
    ownerBalance,
    ownerAccount
  );
  const hasBalance = balance !== null && balance !== undefined;
  let available = 0n;
  let balanceError = null;
  if (hasBalance) {
    try {
      available = availableNativeInStroops(balance, sellingLiabilities);
    } catch (error) {
      balanceError = error.message;
    }
  } else {
    balanceError = "The sponsored account's XLM balance is not available.";
  }
  if (available < 0n) available = 0n;
  let committed = 0n;
  let includedCount = 0;
  const limit =
    Number.isInteger(maxOperations) && maxOperations > 0
      ? maxOperations
      : MAX_RECLAIM_OPERATIONS;

  const results = (Array.isArray(entries) ? entries : []).map((row) => {
    const identified = identifySponsorshipEntry(row);
    if (!identified) {
      return {
        ...row,
        entryType: row?.entryType ?? "unknown",
        reclaimable: false,
        status: "excluded",
        reason: UNIDENTIFIED_ENTRY_MESSAGE,
      };
    }

    const reserveUnits = reserveUnitsForEntry(
      identified.entryType ?? identified.operationType
    );
    const reserveInStroops = baseReserve * BigInt(reserveUnits);
    const reserveXlm = formatStroops(reserveInStroops);
    const base = {
      ...row,
      ...identified,
      reserveUnits,
      reserveInStroops: reserveInStroops.toString(),
      reserveXlm,
    };

    if (balanceError) {
      return {
        ...base,
        reclaimable: false,
        status: "excluded",
        reason:
          "The sponsored account cannot cover its own reserve for this entry: " +
          `${balanceError}`,
      };
    }

    if (includedCount >= limit) {
      return {
        ...base,
        reclaimable: false,
        status: "excluded",
        reason:
          `A transaction can hold at most ${limit} operations; ` +
          "reclaim this entry in a separate transaction.",
      };
    }

    const remaining = available - committed;
    if (remaining < reserveInStroops) {
      return {
        ...base,
        reclaimable: false,
        status: "excluded",
        reason:
          "The sponsored account cannot cover its own reserve for this entry: " +
          `it needs ${reserveXlm} XLM but only ${formatStroops(remaining)} XLM is available.`,
      };
    }

    committed += reserveInStroops;
    includedCount += 1;
    return {
      ...base,
      reclaimable: true,
      status: "reclaimable",
    };
  });

  const reclaimable = results.filter((entry) => entry.reclaimable);
  const excluded = results.filter((entry) => !entry.reclaimable);
  const totalReserve = reclaimable.reduce(
    (sum, entry) => sum + BigInt(entry.reserveInStroops),
    0n
  );

  return {
    sponsoredAccount,
    baseReserveInStroops: baseReserve.toString(),
    ownerBalance: balance ?? null,
    ownerAvailableInStroops: available.toString(),
    ownerAvailableXlm: formatStroops(available),
    entries: results,
    results,
    reclaimable,
    excluded,
    reclaimableCount: reclaimable.length,
    excludedCount: excluded.length,
    totalReserveInStroops: totalReserve.toString(),
    totalReserveXlm: formatStroops(totalReserve),
    explanation:
      excluded.length > 0
        ? `${excluded.length} sponsorship ${excluded.length === 1 ? "entry is" : "entries are"} excluded because the sponsored account cannot cover the reserve or the entry cannot be identified.`
        : "Every sponsorship entry can be reclaimed in one transaction.",
  };
}

/** Build one transaction revoking every reclaimable entry for one account. */
export function buildReclaimSponsorshipsTransaction({
  sponsor,
  sponsoredAccount,
  entries = [],
  ownerBalance = null,
  ownerAccount = null,
  baseReserveInStroops = DEFAULT_BASE_RESERVE_STROOPS,
  sequence = "0",
  passphrase = getActiveNetwork().passphrase,
  timeout = 180,
  maxOperations = MAX_RECLAIM_OPERATIONS,
} = {}) {
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(sponsor)) {
    throw new Error("Connect a valid Freighter address first.");
  }
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(sponsoredAccount)) {
    throw new Error("Sponsored account must be a valid Stellar public key (G…).");
  }

  const plan = planAccountSponsorshipReclaim({
    sponsoredAccount,
    entries,
    ownerBalance,
    ownerAccount,
    baseReserveInStroops,
    maxOperations,
  });

  if (plan.reclaimable.length === 0) {
    const error = new Error(NO_RECLAIMABLE_ENTRIES_MESSAGE);
    error.code = "NO_RECLAIMABLE_ENTRIES";
    error.plan = plan;
    throw error;
  }

  const transaction = buildClassicTransaction(
    new StellarSdk.Account(sponsor, sequence),
    plan.reclaimable.map(revokeSponsorshipOperation),
    { timeout, networkPassphrase: passphrase }
  );
  transaction.reclaimPlan = plan;
  transaction.excludedEntries = plan.excluded;
  return transaction;
}

async function loadReclaimContext({
  sponsoredAccount,
  entries,
  options = {},
}) {
  const horizon =
    options.server ??
    new StellarSdk.Horizon.Server(getActiveNetwork().horizonUrl);
  const ownerAccount =
    options.ownerAccount ?? (await horizon.loadAccount(sponsoredAccount));
  let baseReserveInStroops = options.baseReserveInStroops;
  if (baseReserveInStroops === undefined || baseReserveInStroops === null) {
    try {
      baseReserveInStroops = await getLatestBaseReserve();
    } catch {
      baseReserveInStroops = DEFAULT_BASE_RESERVE_STROOPS;
    }
  }
  const plan = planAccountSponsorshipReclaim({
    sponsoredAccount,
    entries,
    ownerAccount,
    ownerBalance: options.ownerBalance,
    baseReserveInStroops,
    maxOperations: options.maxOperations,
  });
  return { horizon, ownerAccount, baseReserveInStroops, plan };
}

/**
 * Read the sponsored account and base reserve, then return the reclaim plan
 * without signing or submitting anything.
 */
export async function previewAccountSponsorshipReclaim(
  sponsor,
  sponsoredAccount,
  entries = [],
  options = {}
) {
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(sponsor)) {
    throw new Error("Connect a valid Freighter address first.");
  }
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(sponsoredAccount)) {
    throw new Error("Sponsored account must be a valid Stellar public key (G…).");
  }
  const { plan, ownerAccount, baseReserveInStroops } = await loadReclaimContext({
    sponsoredAccount,
    entries,
    options,
  });
  return { ...plan, ownerAccount, baseReserveInStroops };
}

/**
 * Sign and submit one transaction for every reclaimable sponsorship of a
 * chosen account. Excluded entries are returned with the reason, and every
 * entry gets its own result row after submission.
 */
export async function reclaimAccountSponsorshipsWithFreighter(
  sponsor,
  sponsoredAccountOrOptions,
  entriesOrOptions = [],
  maybeOptions = {}
) {
  let sponsoredAccount = sponsoredAccountOrOptions;
  let entries = entriesOrOptions;
  let options = maybeOptions;
  if (
    sponsoredAccountOrOptions &&
    typeof sponsoredAccountOrOptions === "object"
  ) {
    sponsoredAccount = sponsoredAccountOrOptions.sponsoredAccount;
    entries = sponsoredAccountOrOptions.entries ?? [];
    options = { ...sponsoredAccountOrOptions, ...maybeOptions };
  }
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(sponsor)) {
    throw new Error("Connect a valid Freighter address first.");
  }
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(sponsoredAccount)) {
    throw new Error("Sponsored account must be a valid Stellar public key (G…).");
  }
  if (!Array.isArray(entries)) {
    entries = [];
  }

  const passphrase = options.passphrase ?? getActiveNetwork().passphrase;
  const network = getActiveNetwork();
  const networkId = options.networkId ?? network.id;
  const { horizon, ownerAccount, baseReserveInStroops, plan } =
    await loadReclaimContext({ sponsoredAccount, entries, options });

  if (plan.reclaimable.length === 0) {
    return {
      hash: null,
      submitted: false,
      confirmed: false,
      sponsoredAccount,
      baseReserveInStroops,
      entries: plan.entries,
      results: plan.entries,
      reclaimable: [],
      excluded: plan.excluded,
      reclaimPlan: plan,
      explanation: plan.explanation,
    };
  }

  const sourceAccount = await loadClassicAccount(
    sponsor,
    (id) => horizon.loadAccount(id),
    { networkId }
  );
  const transaction = buildReclaimSponsorshipsTransaction({
    sponsor,
    sponsoredAccount,
    entries,
    ownerAccount,
    baseReserveInStroops,
    sequence: sourceAccount.sequenceNumber(),
    passphrase,
    maxOperations: options.maxOperations,
  });

  let signed;
  try {
    signed = await signTransactionWithWallet(transaction.toXDR(), {
      address: sponsor,
      networkPassphrase: passphrase,
    });
    rememberSignedSubmission(signed, {
      label: "reclaimSponsorships",
      networkPassphrase: passphrase || network.passphrase,
      networkId,
    });
    const result = await submitClassicTransaction({
      signed,
      accountId: sponsor,
      networkId,
      submit: (envelope) => horizon.submitTransaction(envelope),
    });

    const results = plan.entries.map((entry) =>
      entry.reclaimable
        ? {
            ...entry,
            status: "revoked",
            revoked: true,
            hash: result.hash,
            confirmed: result.successful !== false,
          }
        : { ...entry, status: "excluded", revoked: false }
    );

    return {
      hash: result.hash,
      submitted: true,
      confirmed: result.successful !== false,
      sponsoredAccount,
      baseReserveInStroops,
      entries: results,
      results,
      reclaimable: results.filter((entry) => entry.revoked),
      excluded: results.filter((entry) => !entry.revoked),
      reclaimPlan: plan,
      explanation: plan.explanation,
    };
  } catch (error) {
    const results = plan.entries.map((entry) =>
      entry.reclaimable
        ? {
            ...entry,
            status: "failed",
            revoked: false,
            error: error?.message || String(error),
          }
        : { ...entry, status: "excluded", revoked: false }
    );
    error.entries = results;
    error.results = results;
    error.reclaimPlan = plan;
    throw error;
  }
}

export const reclaimSponsorshipsWithFreighter =
  reclaimAccountSponsorshipsWithFreighter;

/**
 * Sign the single revoke operation with the active wallet adapter and submit
 * it to Horizon. The signed envelope is verified (same hash, signed by
 * `sponsor`) before it is submitted.
 *
 * @returns {Promise<{ hash: string, sponsoredAccount: string, entryLabel: string }>}
 */
export async function endSponsorshipWithFreighter(
  sponsor,
  row,
  { server, passphrase = getActiveNetwork().passphrase } = {}
) {
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(sponsor)) {
    throw new Error("Connect a valid Freighter address first.");
  }

  const entry = identifySponsorshipEntry(row);
  if (!entry) throw new Error(UNIDENTIFIED_ENTRY_MESSAGE);

  const horizon = server ?? new StellarSdk.Horizon.Server(getActiveNetwork().horizonUrl);
  const networkId = getActiveNetwork().id;
  const sourceAccount = await loadClassicAccount(sponsor, (id) => horizon.loadAccount(id), {
    networkId,
  });
  const transaction = buildRevokeSponsorshipTransaction({
    sponsor,
    row,
    sequence: sourceAccount.sequenceNumber(),
    passphrase,
  });

  const signed = await signTransactionWithWallet(transaction.toXDR(), {
    address: sponsor,
    networkPassphrase: passphrase,
  });
  const network = getActiveNetwork();
  rememberSignedSubmission(signed, {
    label: "revokeSponsorship",
    networkPassphrase: passphrase || network.passphrase,
    networkId: network.id,
  });
  const result = await submitClassicTransaction({
    signed,
    accountId: sponsor,
    networkId,
    submit: (envelope) => horizon.submitTransaction(envelope),
  });

  return {
    hash: result.hash,
    sponsoredAccount: entry.sponsoredAccount,
    entryLabel: entry.entryLabel,
  };
}
