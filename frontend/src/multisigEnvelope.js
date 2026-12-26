/**
 * Multi-sig envelope co-signing: inspect a pasted envelope, add the connected
 * Freighter account's signature without dropping existing ones, and submit once
 * every account the transaction needs has signatures worth the threshold its
 * operations require (see signingRequirements.js). Kept separate from
 * freighter.js so it loads on its own.
 */
import * as StellarSdk from "@stellar/stellar-sdk";
import { getActiveNetwork, getActiveNetworkId } from "./network";
import {
  accountsCreatedInTransaction,
  deriveSigningRequirements,
  evaluateSigningRequirements,
  requiredAccountIds,
} from "./signingRequirements";
import { assertWalletNetwork, signTransactionWithWallet } from "./walletAdapter";
import { rememberSignedSubmission } from "./inflightStore";
import { submitClassicTransaction } from "./classicPipeline";
import {
  addMultisigProposalSignature,
  createMultisigAuthChallenge,
  createMultisigProposal,
  deleteMultisigProposal,
  fetchMultisigProposals,
  openMultisigAuthSession,
  submitMultisigProposal,
} from "./api";

function toBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return Uint8Array.from(value || []);
}

function toHex(value) {
  return Array.from(toBytes(value), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("");
}

function toBase64(value) {
  const bytes = toBytes(value);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/**
 * List the signatures already on an envelope, with the hint of each signer.
 *
 * The four-byte hint only narrows the candidates, so a signature is matched
 * only after it verifies against this transaction's hash. A signature with no
 * signer on the source account is `unmatched`; one whose hint matches but does
 * not verify is `invalid` (usually signed for another network).
 */
export function listEnvelopeSignatures(transaction, account = {}, publicKey = null) {
  const hash = transaction.hash();
  const signers = (account?.signers || []).filter(
    (signer) =>
      signer.weight > 0 &&
      StellarSdk.StrKey.isValidEd25519PublicKey(signer.key)
  );

  return (transaction.signatures || []).map((signature) => {
    const hint = toHex(signature.hint());
    const candidates = signers.filter(
      (signer) =>
        toHex(StellarSdk.Keypair.fromPublicKey(signer.key).signatureHint()) === hint
    );
    const match = candidates.find((signer) =>
      StellarSdk.Keypair.fromPublicKey(signer.key).verify(
        hash,
        signature.signature()
      )
    );

    return {
      hint,
      signature: toBase64(signature.signature()),
      signer: match?.key ?? null,
      matched: Boolean(match),
      isConnected: Boolean(match && match.key === publicKey),
      status: match ? "matched" : candidates.length > 0 ? "invalid" : "unmatched",
    };
  });
}

/**
 * Summarize which account signers already signed `transaction` and which
 * thresholds their combined weight meets. `account` is a Horizon account
 * record ({ signers: [{ key, weight }], thresholds: { low_threshold, ... } }).
 *
 * A signature only counts when it verifies against this transaction's hash on
 * the lab's network. A signature whose hint matches a signer but that does not
 * verify is reported in `invalid` — usually an envelope signed on another
 * network.
 */
export function summarizeEnvelopeSignatures(transaction, account, publicKey = null) {
  const signatures = listEnvelopeSignatures(transaction, account, publicKey);
  const signers = (account?.signers || []).filter(
    (signer) =>
      signer.weight > 0 &&
      StellarSdk.StrKey.isValidEd25519PublicKey(signer.key)
  );
  const raw = account?.thresholds || {};
  const thresholds = {
    low: raw.low_threshold ?? raw.low ?? 0,
    medium: raw.med_threshold ?? raw.medium ?? 0,
    high: raw.high_threshold ?? raw.high ?? 0,
  };

  const signed = new Set(
    signatures.filter((row) => row.matched).map((row) => row.signer)
  );
  const invalid = signatures.filter((row) => row.status === "invalid").length;
  const unknown = signatures.filter((row) => row.status === "unmatched").length;

  const rows = signers.map((signer) => ({
    key: signer.key,
    weight: signer.weight,
    signed: signed.has(signer.key),
  }));
  const totalWeight = rows
    .filter((row) => row.signed)
    .reduce((sum, row) => sum + row.weight, 0);

  return {
    signers: rows,
    signatures,
    totalWeight,
    thresholds,
    meets: {
      // Stellar treats a threshold of 0 as "any one valid signature".
      low: totalWeight >= Math.max(thresholds.low, 1),
      medium: totalWeight >= Math.max(thresholds.medium, 1),
      high: totalWeight >= Math.max(thresholds.high, 1),
    },
    invalid,
    unknown,
  };
}

function getServer() {
  return new StellarSdk.Horizon.Server(getActiveNetwork().horizonUrl);
}

function currentPassphrase() {
  return getActiveNetwork().passphrase;
}

function assertPublicKey(publicKey) {
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(publicKey)) {
    throw new Error("Connect a valid Freighter address first.");
  }
}

async function assertFreighterNetworkMatches() {
  await assertWalletNetwork(currentPassphrase());
}

/** Sign through the active wallet adapter; the result is verified as signed by `publicKey`. */
async function signWithFreighter(xdr, publicKey) {
  return signTransactionWithWallet(xdr, { address: publicKey, networkPassphrase: currentPassphrase() });
}

/** Parse a pasted multi-sig envelope on the lab's network. Fee bumps are refused. */
function parseMultisigEnvelope(envelopeXdr) {
  const xdr = (envelopeXdr || "").trim();
  if (!xdr) throw new Error("Paste a transaction envelope first.");
  let transaction;
  try {
    transaction = StellarSdk.TransactionBuilder.fromXDR(xdr, currentPassphrase());
  } catch {
    throw new Error("That is not a valid transaction envelope XDR.");
  }
  if (transaction instanceof StellarSdk.FeeBumpTransaction) {
    throw new Error("Fee-bump envelopes are not supported here.");
  }
  return transaction;
}

function assertSummaryOnLabNetwork(summary) {
  if (summary.invalid > 0) {
    throw new Error(
      `This envelope carries signatures that do not verify on ${getActiveNetwork().label}. It was likely signed for a different network.`
    );
  }
}

/**
 * Load every account whose signatures the transaction needs (the source and
 * any per-operation sources) keyed by id. An account created earlier in the
 * same transaction has no record yet and is left out.
 */
async function loadRequiredAccounts(requirements, primary = null) {
  const created = accountsCreatedInTransaction(requirements);
  const server = getServer();
  const records = {};
  if (primary) records[primary.id] = primary.record;
  for (const id of requiredAccountIds(requirements)) {
    if (id in records) continue;
    try {
      records[id] = await server.loadAccount(id);
    } catch (error) {
      if (created.has(id) && error?.response?.status === 404) continue;
      throw error;
    }
  }
  return records;
}

/**
 * Evaluate an envelope's signatures against the derived requirement of each
 * account, and keep the source-account summary the panel lists.
 */
async function summarizeWithRequirements(transaction, publicKey) {
  const account = await getServer().loadAccount(transaction.source);
  const summary = summarizeEnvelopeSignatures(transaction, account, publicKey);
  assertSummaryOnLabNetwork(summary);

  const requirements = deriveSigningRequirements(transaction);
  const records = await loadRequiredAccounts(requirements, {
    id: transaction.source,
    record: account,
  });
  const evaluation = evaluateSigningRequirements(requirements, records, {
    connectedKey: publicKey,
    transaction,
  });
  const sourceRow = evaluation.accounts.find((row) => row.account === transaction.source);

  return {
    ...summary,
    requirements: evaluation,
    required: sourceRow
      ? { level: sourceRow.level, threshold: sourceRow.threshold, met: sourceRow.met }
      : null,
    canSubmit: evaluation.satisfied,
  };
}

/**
 * Load the envelope's accounts and report which signers already signed,
 * which thresholds are met, and what each account's operations require.
 */
export async function inspectMultisigEnvelope(envelopeXdr, publicKey = null) {
  const transaction = parseMultisigEnvelope(envelopeXdr);
  const summary = await summarizeWithRequirements(transaction, publicKey);
  return {
    ...summary,
    source: transaction.source,
    hash: transaction.hash().toString("hex"),
    xdr: transaction.toXDR(),
  };
}

/**
 * Keep every signature on `original` and append only the new ones from
 * `signed`. Existing signatures are never dropped or reordered.
 */
export function mergeEnvelopeSignatures(original, signed) {
  const key = (sig) =>
    `${sig.hint().toString("hex")}:${sig.signature().toString("hex")}`;
  const seen = new Set(original.signatures.map(key));
  for (const sig of signed.signatures) {
    if (!seen.has(key(sig))) {
      original.signatures.push(sig);
      seen.add(key(sig));
    }
  }
  return original;
}

/**
 * Add the connected account's signature to a multi-sig envelope. Refuses a
 * non-signer, an account that already signed, and a network mismatch.
 * Returns the merged envelope plus its fresh summary; nothing is submitted.
 */
export async function addSignatureToEnvelopeWithFreighter(envelopeXdr, publicKey) {
  assertPublicKey(publicKey);
  await assertFreighterNetworkMatches();

  const before = await inspectMultisigEnvelope(envelopeXdr, publicKey);
  const rows = before.requirements.accounts.filter((account) =>
    account.signers.some((signer) => signer.key === publicKey)
  );
  if (rows.length === 0) {
    throw new Error("The connected account is not a signer on any account this envelope needs.");
  }
  if (rows.every((account) => account.signers.find((signer) => signer.key === publicKey).signed)) {
    throw new Error("The connected account has already signed this envelope.");
  }

  const original = parseMultisigEnvelope(before.xdr);
  const signed = await signWithFreighter(before.xdr, publicKey);
  if (signed.hash().toString("hex") !== before.hash) {
    throw new Error("Freighter returned a different transaction. Nothing was added.");
  }
  const merged = mergeEnvelopeSignatures(original, signed);

  const summary = await summarizeWithRequirements(merged, publicKey);
  return {
    ...summary,
    source: merged.source,
    hash: before.hash,
    xdr: merged.toXDR(),
  };
}

/**
 * Submit a multi-sig envelope once every account it needs has signatures
 * worth the threshold its operations require (low for bump-sequence and
 * allow-trust, high for signer/threshold changes and merges, medium
 * otherwise). The error names each account that is short.
 */
export async function submitMultisigEnvelope(envelopeXdr) {
  const summary = await inspectMultisigEnvelope(envelopeXdr);
  const { requirements } = summary;
  if (!summary.canSubmit) {
    const short = requirements.accounts
      .filter((row) => !row.met)
      .map(
        (row) =>
          `${row.account} has signature weight ${row.signedWeight}, below its ${row.level} threshold (${row.needed})`
      );
    requirements.unknown.forEach((id) => short.push(`${id} could not be loaded`));
    throw new Error(`Not enough signatures to submit: ${short.join("; ")}.`);
  }
  const signed = parseMultisigEnvelope(summary.xdr);
  const lab = getActiveNetwork();
  rememberSignedSubmission(signed, {
    label: "multisig",
    networkPassphrase: lab.passphrase,
    networkId: lab.id,
  });
  return submitClassicTransaction({
    signed,
    accountId: signed.source,
    networkId: lab.id,
    submit: (envelope) => getServer().submitTransaction(envelope),
  });
}

/** Authenticate a connected signer with a one-use network-bound wallet challenge. */
export async function openMultisigProposalSession(publicKey) {
  assertPublicKey(publicKey);
  await assertFreighterNetworkMatches();
  const network = getActiveNetwork();
  const challenge = await createMultisigAuthChallenge(publicKey, network.id);
  const unsigned = StellarSdk.TransactionBuilder.fromXDR(challenge.xdr, network.passphrase);
  if (unsigned.source !== publicKey) {
    throw new Error("The backend authentication challenge belongs to another account.");
  }
  const signed = await signWithFreighter(challenge.xdr, publicKey);
  if (signed.hash().toString("hex") !== unsigned.hash().toString("hex")) {
    throw new Error("The wallet returned a different authentication challenge.");
  }
  return openMultisigAuthSession(challenge.id, signed.toXDR());
}

export function listStoredMultisigProposals(token) {
  return fetchMultisigProposals(token);
}

export function createStoredMultisigProposal(token, xdr, description = "") {
  return createMultisigProposal(token, {
    xdr,
    description,
    network: getActiveNetworkId(),
  });
}

export async function signStoredMultisigProposal(token, proposal, publicKey) {
  if (!proposal?.xdr) throw new Error("The proposal envelope is missing.");
  const signed = await addSignatureToEnvelopeWithFreighter(proposal.xdr, publicKey);
  return addMultisigProposalSignature(token, proposal.id, { xdr: signed.xdr });
}

export function submitStoredMultisigProposal(token, proposalId) {
  return submitMultisigProposal(token, proposalId);
}

export function deleteStoredMultisigProposal(token, proposalId) {
  return deleteMultisigProposal(token, proposalId);
}
