import * as StellarSdk from "@stellar/stellar-sdk";
import { Buffer } from "buffer";

/**
 * Signing requirements of classic transactions.
 *
 * Every operation needs signatures worth at least one of its source account's
 * thresholds (low, medium or high). A transaction's source also needs the low
 * threshold for fee and sequence, and an operation with its own source account
 * needs that account's signers too. This module derives, for any transaction,
 * which accounts must sign and at which level ({@link deriveSigningRequirements}),
 * then checks those requirements against the accounts' loaded signers
 * ({@link evaluateSigningRequirements}).
 *
 * The level mapping follows stellar-core's `getThresholdLevel`: medium by
 * default, low for the operations below, high for account merge and for a
 * set-options that touches the master weight, thresholds or signers.
 *
 * Pure: no network or wallet access.
 *
 * @module signingRequirements
 */

export const LEVELS = Object.freeze(["low", "medium", "high"]);

const RANK = { low: 0, medium: 1, high: 2 };

/**
 * Threshold level per classic operation type, as named by the SDK's decoded
 * operations. `setOptions` is resolved per operation by
 * {@link operationThresholdLevel}.
 */
export const OPERATION_THRESHOLDS = Object.freeze({
  createAccount: "medium",
  payment: "medium",
  pathPaymentStrictReceive: "medium",
  pathPaymentStrictSend: "medium",
  manageSellOffer: "medium",
  manageBuyOffer: "medium",
  createPassiveSellOffer: "medium",
  setOptions: "medium",
  changeTrust: "medium",
  allowTrust: "low",
  accountMerge: "high",
  inflation: "low",
  manageData: "medium",
  bumpSequence: "low",
  createClaimableBalance: "medium",
  claimClaimableBalance: "low",
  beginSponsoringFutureReserves: "medium",
  endSponsoringFutureReserves: "medium",
  revokeAccountSponsorship: "medium",
  revokeTrustlineSponsorship: "medium",
  revokeOfferSponsorship: "medium",
  revokeDataSponsorship: "medium",
  revokeClaimableBalanceSponsorship: "medium",
  revokeLiquidityPoolSponsorship: "medium",
  revokeSignerSponsorship: "medium",
  clawback: "medium",
  clawbackClaimableBalance: "medium",
  setTrustLineFlags: "low",
  liquidityPoolDeposit: "medium",
  liquidityPoolWithdraw: "medium",
  invokeHostFunction: "medium",
  extendFootprintTtl: "low",
  restoreFootprint: "low",
});

function present(value) {
  return value !== undefined && value !== null;
}

/**
 * The threshold level one decoded operation needs from its source account.
 *
 * @param {object} operation An operation from `transaction.operations`.
 * @returns {"low"|"medium"|"high"}
 */
export function operationThresholdLevel(operation) {
  if (operation?.type === "setOptions") {
    const changesAuth =
      present(operation.masterWeight) ||
      present(operation.lowThreshold) ||
      present(operation.medThreshold) ||
      present(operation.highThreshold) ||
      present(operation.signer);
    return changesAuth ? "high" : "medium";
  }
  const level = OPERATION_THRESHOLDS[operation?.type];
  if (!level) {
    throw new TypeError(`Unknown operation type: ${operation?.type}`);
  }
  return level;
}

/** Strip a muxed (M…) address to the account (G…) that signs for it. */
export function baseAccount(address) {
  if (StellarSdk.StrKey.isValidMed25519PublicKey(address)) {
    return StellarSdk.MuxedAccount.fromAddress(address, "0").baseAccount().accountId();
  }
  return address;
}

function higher(a, b) {
  return RANK[b] > RANK[a] ? b : a;
}

function deriveForTransaction(transaction) {
  const byAccount = new Map();
  const created = new Set();
  const touch = (account, level, operationIndex) => {
    const row = byAccount.get(account) || {
      account,
      level: "low",
      operations: [],
      createdInTransaction: false,
    };
    row.level = higher(row.level, level);
    if (operationIndex !== null) row.operations.push(operationIndex);
    if (operationIndex !== null && created.has(account)) row.createdInTransaction = true;
    byAccount.set(account, row);
  };

  const txSource = baseAccount(transaction.source);
  // Fee and sequence number are authorised at the low threshold.
  touch(txSource, "low", null);

  transaction.operations.forEach((operation, index) => {
    const source = baseAccount(operation.source || transaction.source);
    touch(source, operationThresholdLevel(operation), index);
    if (operation.type === "createAccount") created.add(operation.destination);
  });

  return { source: txSource, accounts: [...byAccount.values()] };
}

/**
 * Which accounts must sign a transaction, and at which threshold level.
 *
 * For a fee bump, the fee source needs the low threshold of the outer
 * envelope and the inner transaction is derived separately (its signatures
 * live on the inner envelope).
 *
 * @param {object} transaction `StellarSdk.Transaction` or `FeeBumpTransaction`.
 * @returns {{
 *   isFeeBump: boolean,
 *   source: string,
 *   accounts: Array<{ account: string, level: string, operations: number[], createdInTransaction: boolean }>,
 *   feeBump?: { feeSource: string, level: "low" },
 *   inner?: object,
 * }}
 */
export function deriveSigningRequirements(transaction) {
  if (transaction instanceof StellarSdk.FeeBumpTransaction) {
    const feeSource = baseAccount(transaction.feeSource);
    return {
      isFeeBump: true,
      source: feeSource,
      accounts: [{ account: feeSource, level: "low", operations: [], createdInTransaction: false }],
      feeBump: { feeSource, level: "low" },
      inner: deriveSigningRequirements(transaction.innerTransaction),
    };
  }
  return { isFeeBump: false, ...deriveForTransaction(transaction) };
}

/**
 * Normalise a Horizon account record's signers and thresholds.
 *
 * Horizon lists the master key among `signers` (with its weight); a record
 * without it gets it from `master_weight`. Weight-zero signers cannot sign.
 * An account created earlier in the same transaction has only its master key
 * at weight 1 and zero thresholds.
 */
export function normalizeAccountAuth(record, accountId, { createdInTransaction = false } = {}) {
  if (!record && createdInTransaction) {
    return {
      signers: [{ key: accountId, weight: 1, type: "ed25519_public_key" }],
      thresholds: { low: 0, medium: 0, high: 0 },
    };
  }
  if (!record || !Array.isArray(record.signers)) return null;

  const raw = record.thresholds || {};
  const thresholds = {
    low: Number(raw.low_threshold ?? raw.low ?? 0),
    medium: Number(raw.med_threshold ?? raw.medium ?? 0),
    high: Number(raw.high_threshold ?? raw.high ?? 0),
  };
  const signers = record.signers.map((signer) => ({
    key: signer.key,
    weight: Number(signer.weight) || 0,
    type: signer.type || "ed25519_public_key",
  }));
  if (!signers.some((signer) => signer.key === accountId) && present(raw.master_weight ?? record.master_weight)) {
    signers.push({
      key: accountId,
      weight: Number(raw.master_weight ?? record.master_weight) || 0,
      type: "ed25519_public_key",
    });
  }
  return { signers, thresholds };
}

/**
 * Which ed25519 signers already signed an envelope. A four-byte hint can
 * collide between two keys, so every candidate is verified against the hash.
 *
 * @param {object} transaction Transaction (or fee bump) carrying signatures.
 * @param {string[]} keys Candidate G… keys.
 * @returns {Set<string>}
 */
export function verifiedSignerKeys(transaction, keys) {
  const hash = transaction.hash();
  const signed = new Set();
  const keypairs = [...new Set(keys)]
    .filter((key) => StellarSdk.StrKey.isValidEd25519PublicKey(key))
    .map((key) => StellarSdk.Keypair.fromPublicKey(key));

  for (const signature of transaction.signatures || []) {
    const hint = signature.hint().toString("hex");
    for (const keypair of keypairs) {
      if (
        keypair.signatureHint().toString("hex") === hint &&
        keypair.verify(hash, signature.signature())
      ) {
        signed.add(keypair.publicKey());
      }
    }
  }
  return signed;
}

/**
 * Evaluate requirements against each account's loaded signers.
 *
 * Per account it reports the threshold `needed` (a threshold of 0 still needs
 * one signature from a signer with weight ≥ 1), the weight the connected key
 * carries, the weight already on the envelope, and whether more signatures
 * are needed. Hash-x and signed-payload signers are listed but never counted
 * (their preimages are not known here); a pre-authorised transaction signer
 * counts when it is this transaction's hash.
 *
 * @param {object} requirements From {@link deriveSigningRequirements}.
 * @param {Record<string, object|null>} records Horizon account records by id.
 * @param {object} [options]
 * @param {string|null} [options.connectedKey] The wallet's key.
 * @param {object} [options.transaction] The transaction, to count signatures
 *   already on it and pre-authorised transaction signers.
 * @returns {{
 *   accounts: object[],
 *   unknown: string[],
 *   connectedIsSigner: boolean,
 *   connectedCanAuthorise: boolean,
 *   satisfied: boolean,
 *   inner?: object,
 * }}
 */
export function evaluateSigningRequirements(requirements, records, { connectedKey = null, transaction = null } = {}) {
  const outerTx = transaction;
  const innerTx =
    transaction instanceof StellarSdk.FeeBumpTransaction ? transaction.innerTransaction : transaction;
  const preAuthHash = transaction ? transaction.hash() : null;

  const allKeys = [];
  const auths = new Map();
  const unknown = [];
  for (const row of requirements.accounts) {
    const auth = normalizeAccountAuth(records?.[row.account] ?? null, row.account, {
      createdInTransaction: row.createdInTransaction,
    });
    if (!auth) {
      unknown.push(row.account);
      continue;
    }
    auths.set(row.account, auth);
    auth.signers.forEach((signer) => allKeys.push(signer.key));
  }

  const signedKeys = outerTx ? verifiedSignerKeys(outerTx, allKeys) : new Set();

  const accounts = requirements.accounts
    .filter((row) => auths.has(row.account))
    .map((row) => {
      const { signers, thresholds } = auths.get(row.account);
      const threshold = thresholds[row.level];
      const needed = Math.max(threshold, 1);
      const usable = signers.filter((signer) => signer.weight > 0);
      const keySigners = usable.filter((signer) => signer.type === "ed25519_public_key");
      const otherSigners = usable.filter((signer) => signer.type !== "ed25519_public_key");

      const preAuthWeight = otherSigners
        .filter((signer) => signer.type === "preauth_tx" && preAuthHash)
        .filter((signer) => {
          try {
            return Buffer.compare(StellarSdk.StrKey.decodePreAuthTx(signer.key), preAuthHash) === 0;
          } catch {
            return false;
          }
        })
        .reduce((sum, signer) => sum + signer.weight, 0);

      const connectedWeight = keySigners
        .filter((signer) => signer.key === connectedKey)
        .reduce((sum, signer) => sum + signer.weight, 0);
      const signedWeight =
        keySigners.filter((signer) => signedKeys.has(signer.key)).reduce((sum, signer) => sum + signer.weight, 0) +
        preAuthWeight;
      const withConnected =
        signedWeight + (connectedKey && !signedKeys.has(connectedKey) ? connectedWeight : 0);

      return {
        account: row.account,
        level: row.level,
        operations: row.operations,
        createdInTransaction: row.createdInTransaction,
        threshold,
        needed,
        thresholds,
        signers: usable.map((signer) => ({ ...signer, signed: signedKeys.has(signer.key) })),
        otherSigners,
        connectedWeight,
        signedWeight,
        met: signedWeight >= needed,
        connectedSuffices: withConnected >= needed,
        needsMoreSignatures: withConnected < needed,
        maxWeight: usable.reduce((sum, signer) => sum + signer.weight, 0),
      };
    });

  const result = {
    isFeeBump: requirements.isFeeBump,
    accounts,
    unknown,
    connectedIsSigner: accounts.some((row) => row.connectedWeight > 0),
    connectedCanAuthorise: unknown.length === 0 && accounts.every((row) => row.connectedSuffices),
    satisfied: unknown.length === 0 && accounts.every((row) => row.met),
  };

  if (requirements.isFeeBump) {
    result.inner = evaluateSigningRequirements(requirements.inner, records, {
      connectedKey,
      transaction: innerTx,
    });
    result.connectedIsSigner ||= result.inner.connectedIsSigner;
    result.connectedCanAuthorise &&= result.inner.connectedCanAuthorise;
    result.satisfied &&= result.inner.satisfied;
  }
  return result;
}

/** Distinct accounts whose records an evaluation needs (outer and inner). */
export function requiredAccountIds(requirements) {
  const ids = requirements.accounts.map((row) => row.account);
  if (requirements.inner) ids.push(...requiredAccountIds(requirements.inner));
  return [...new Set(ids)];
}

/** Accounts first created by this transaction (no record expected yet). */
export function accountsCreatedInTransaction(requirements) {
  const ids = requirements.accounts.filter((row) => row.createdInTransaction).map((row) => row.account);
  if (requirements.inner) ids.push(...accountsCreatedInTransaction(requirements.inner));
  return new Set(ids);
}

/** One sentence per account that still needs signatures, for the UI. */
export function describeShortfall(evaluation) {
  const rows = [...evaluation.accounts, ...(evaluation.inner?.accounts ?? [])].filter(
    (row) => row.needsMoreSignatures
  );
  return rows.map(
    (row) =>
      `${row.account} needs weight ${row.needed} (${row.level} threshold); the connected key adds ${row.connectedWeight}${
        row.signedWeight ? ` and ${row.signedWeight} is already signed` : ""
      }.`
  );
}
