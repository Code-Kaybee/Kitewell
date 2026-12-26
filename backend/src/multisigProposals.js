import { randomBytes, randomUUID } from "node:crypto";
import * as StellarSdk from "@stellar/stellar-sdk";

export const MULTISIG_PROPOSAL_PREFIX = "multisig:proposal:";
export const MULTISIG_MAX_PROPOSALS = 1000;
export const MULTISIG_MAX_PER_ACCOUNT = 50;
export const MULTISIG_MAX_DESCRIPTION_LENGTH = 500;
export const MULTISIG_MAX_ENVELOPE_LENGTH = 100_000;
export const MULTISIG_PROPOSAL_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
export const MULTISIG_TERMINAL_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const MULTISIG_PRUNE_INTERVAL_MS = 60_000;
export const MULTISIG_AUTH_TTL_MS = 15 * 60 * 1000;
export const MULTISIG_CHALLENGE_TTL_MS = 60_000;

const TERMINAL_STATES = new Set(["applied", "failed", "expired"]);
const HIGH_THRESHOLD_OPERATIONS = new Set([
  "accountMerge",
  "setOptions",
  "inflation",
]);
const LOW_THRESHOLD_OPERATIONS = new Set([
  "allowTrust",
  "bumpSequence",
  "manageData",
]);
const MAX_SESSIONS = 5000;
const MAX_CHALLENGES = 5000;

function readKey(value, label) {
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(value)) {
    throw new Error(`${label} must be a valid Stellar public key.`);
  }
  return value;
}

function getProposal(store, id) {
  if (typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id)) return null;
  return store.get(`${MULTISIG_PROPOSAL_PREFIX}${id}`) ?? null;
}

function transactionInner(transaction) {
  return transaction instanceof StellarSdk.FeeBumpTransaction
    ? transaction.innerTransaction
    : transaction;
}

function operationThreshold(transaction) {
  let level = "low";
  for (const operation of transaction.operations) {
    if (HIGH_THRESHOLD_OPERATIONS.has(operation.type)) return "high";
    if (!LOW_THRESHOLD_OPERATIONS.has(operation.type)) level = "medium";
  }
  return level;
}

function thresholdValue(account, level) {
  const fields = {
    low: ["low_threshold", "low"],
    medium: ["med_threshold", "medium"],
    high: ["high_threshold", "high"],
  }[level];
  return Math.max(
    1,
    Number(account?.thresholds?.[fields[0]] ?? account?.thresholds?.[fields[1]] ?? 0)
  );
}

function transactionAccountIds(transaction) {
  const inner = transactionInner(transaction);
  const ids = new Set([inner.source]);
  for (const operation of inner.operations) {
    if (operation.source) ids.add(operation.source);
  }
  return [...ids];
}

function isSignerOf(account, key) {
  return Boolean(account?.signers?.some(
    (signer) => signer.key === key && Number(signer.weight) > 0
  ));
}

function serializeSignature(signature) {
  return {
    hint: Buffer.from(signature.hint()).toString("hex"),
    signature: Buffer.from(signature.signature()).toString("base64"),
  };
}

function signatureKey(signature) {
  return `${signature.hint}:${signature.signature}`;
}

function decoratedSignature(row) {
  if (
    !row ||
    typeof row.hint !== "string" ||
    !/^[0-9a-f]{8}$/i.test(row.hint) ||
    typeof row.signature !== "string"
  ) {
    throw new Error("Provide a decorated signature with an 8-character hex hint and base64 signature.");
  }
  const bytes = Buffer.from(row.signature, "base64");
  if (bytes.length !== 64 || bytes.toString("base64") !== row.signature) {
    throw new Error("Decorated signature must be a valid base64 Ed25519 signature.");
  }
  return new StellarSdk.xdr.DecoratedSignature({
    hint: Buffer.from(row.hint, "hex"),
    signature: bytes,
  });
}

function verifySignature(signature, hash, signers) {
  const hint = Buffer.from(signature.hint()).toString("hex");
  const matched = signers.find((signer) => {
    try {
      const keypair = StellarSdk.Keypair.fromPublicKey(signer.key);
      return (
        Buffer.from(keypair.signatureHint()).toString("hex") === hint &&
        keypair.verify(hash, signature.signature())
      );
    } catch {
      return false;
    }
  });
  if (!matched) throw new Error("Signature is invalid or its signer is not on the current signer set.");
  return { ...serializeSignature(signature), signer: matched.key };
}

function validSigners(accounts) {
  const signers = new Map();
  for (const account of accounts) {
    for (const signer of account.signers || []) {
      if (
        signer.weight > 0 &&
        StellarSdk.StrKey.isValidEd25519PublicKey(signer.key)
      ) {
        signers.set(signer.key, {
          key: signer.key,
          weight: Number(signer.weight),
          accounts: [...(signers.get(signer.key)?.accounts || []), account.id],
        });
      }
    }
  }
  return [...signers.values()];
}

function summarize(proposal, transaction, accounts, now) {
  const inner = transactionInner(transaction);
  const signerRows = validSigners(accounts);
  const validBySigner = new Map();
  const verified = [];
  for (const signature of proposal.signatures) {
    try {
      const decorated = decoratedSignature(signature);
      const match = verifySignature(decorated, inner.hash(), signerRows);
      validBySigner.set(match.signer, match);
      verified.push(match);
    } catch {
      // A removed signer stops contributing as soon as the live signer set changes.
    }
  }

  const sourceAccount = accounts.find((account) => account.id === inner.source);
  const level = operationThreshold(inner);
  const sourceSigners = new Map(
    (sourceAccount?.signers || [])
      .filter((signer) => signer.weight > 0 && StellarSdk.StrKey.isValidEd25519PublicKey(signer.key))
      .map((signer) => [signer.key, Number(signer.weight)])
  );
  const weightCollected = [...validBySigner.keys()].reduce(
    (sum, key) => sum + (sourceSigners.get(key) || 0),
    0
  );
  const weightNeeded = thresholdValue(sourceAccount, level);
  const meets = accounts.every((account) => {
    const accountWeight = [...validBySigner.keys()].reduce(
      (sum, key) =>
        sum +
        Number(
          account.signers?.find((signer) => signer.key === key)?.weight || 0
        ),
      0
    );
    return accountWeight >= thresholdValue(account, level);
  });

  let state = proposal.state;
  if (!TERMINAL_STATES.has(state) && state !== "submitted") {
    state = proposal.deadlineAt <= now ? "expired" : meets ? "ready" : "collecting";
  }
  return {
    id: proposal.id,
    network: proposal.network,
    sourceAccount: proposal.sourceAccount,
    creator: proposal.creator,
    description: proposal.description,
    deadline: proposal.deadlineAt,
    createdAt: proposal.createdAt,
    updatedAt: proposal.updatedAt,
    state,
    hash: inner.hash().toString("hex"),
    xdr: rebuildEnvelope(proposal).toXDR(),
    thresholdLevel: level,
    weightCollected,
    weightNeeded,
    thresholds: sourceAccount?.thresholds ?? {},
    signers: (sourceAccount?.signers || []).map((signer) => ({
      key: signer.key,
      weight: Number(signer.weight),
      signed: validBySigner.has(signer.key),
    })),
    signatures: verified,
    meets,
  };
}

function templateXdr(transaction) {
  const template = StellarSdk.TransactionBuilder.fromXDR(
    transaction.toXDR(),
    transaction.networkPassphrase
  );
  if (template instanceof StellarSdk.FeeBumpTransaction) {
    template.innerTransaction.signatures.length = 0;
  } else {
    template.signatures.length = 0;
  }
  return template.toXDR();
}

function rebuildEnvelope(proposal) {
  const transaction = StellarSdk.TransactionBuilder.fromXDR(
    proposal.envelopeXdr,
    proposal.passphrase
  );
  const inner = transactionInner(transaction);
  inner.signatures.length = 0;
  inner.signatures.push(...proposal.signatures.map(decoratedSignature));
  return transaction;
}

function normalizeEnvelope(xdr, passphrase) {
  if (typeof xdr !== "string" || xdr.trim().length === 0 || xdr.length > MULTISIG_MAX_ENVELOPE_LENGTH) {
    throw new Error("Provide a transaction envelope XDR (maximum 100,000 characters).");
  }
  let transaction;
  try {
    transaction = StellarSdk.TransactionBuilder.fromXDR(xdr.trim(), passphrase);
  } catch {
    throw new Error("That is not a valid transaction envelope for this network.");
  }
  const inner = transactionInner(transaction);
  if (inner.operations.length === 0) throw new Error("A multisig proposal must contain an operation.");
  return transaction;
}

export function createMultisigProposalService({
  store,
  serverFor,
  resolveNetwork,
  now = () => Date.now(),
  maxProposals = MULTISIG_MAX_PROPOSALS,
  maxPerAccount = MULTISIG_MAX_PER_ACCOUNT,
  terminalRetentionMs = MULTISIG_TERMINAL_RETENTION_MS,
  pruneIntervalMs = MULTISIG_PRUNE_INTERVAL_MS,
} = {}) {
  if (!store || typeof serverFor !== "function" || typeof resolveNetwork !== "function") {
    throw new Error("Multisig proposals require a store, Horizon resolver, and network resolver.");
  }
  const challenges = new Map();
  const sessions = new Map();
  const submitting = new Map();
  let queue = Promise.resolve();

  async function transact(callback) {
    if (typeof store.transaction === "function") return store.transaction(callback);
    const previous = queue;
    let release;
    queue = new Promise((resolve) => { release = resolve; });
    await previous;
    try {
      return await callback(store);
    } finally {
      release();
    }
  }

  function pruneAuth() {
    const time = now();
    for (const [id, item] of challenges) {
      if (item.expiresAt <= time) challenges.delete(id);
    }
    for (const [token, item] of sessions) {
      if (item.expiresAt <= time) sessions.delete(token);
    }
    while (challenges.size >= MAX_CHALLENGES) {
      challenges.delete(challenges.keys().next().value);
    }
    while (sessions.size >= MAX_SESSIONS) {
      sessions.delete(sessions.keys().next().value);
    }
  }

  function challenge(account, networkId) {
    const subject = readKey(account, "Account");
    const network = resolveNetwork(networkId);
    pruneAuth();
    const time = now();
    const nonce = randomBytes(24).toString("hex");
    const tx = new StellarSdk.TransactionBuilder(new StellarSdk.Account(subject, "0"), {
      fee: StellarSdk.BASE_FEE,
      networkPassphrase: network.passphrase,
    })
      .addOperation(
        StellarSdk.Operation.manageData({
          name: "kitewell-multisig-session",
          value: nonce,
        })
      )
      .setTimebounds(Math.floor(time / 1000), Math.floor(time / 1000) + 60)
      .build();
    const id = randomBytes(16).toString("hex");
    challenges.set(id, {
      subject,
      network: network.network,
      passphrase: network.passphrase,
      hash: tx.hash().toString("hex"),
      expiresAt: time + MULTISIG_CHALLENGE_TTL_MS,
    });
    return { id, network: network.network, xdr: tx.toXDR() };
  }

  function openSession(id, xdr) {
    pruneAuth();
    const pending = challenges.get(id);
    challenges.delete(id);
    if (!pending || pending.expiresAt <= now()) {
      throw Object.assign(new Error("Authentication challenge expired."), { status: 401 });
    }
    let signed;
    try {
      signed = StellarSdk.TransactionBuilder.fromXDR(xdr, pending.passphrase);
    } catch {
      throw Object.assign(new Error("Invalid signed authentication challenge."), { status: 401 });
    }
    const valid = signed instanceof StellarSdk.Transaction &&
      signed.hash().toString("hex") === pending.hash &&
      signed.signatures.some((signature) => {
        try {
          return StellarSdk.Keypair.fromPublicKey(pending.subject).verify(
            signed.hash(),
            signature.signature()
          );
        } catch {
          return false;
        }
      });
    if (!valid) {
      throw Object.assign(new Error("Authentication challenge was not signed by the account."), { status: 401 });
    }
    const token = randomBytes(32).toString("hex");
    sessions.set(token, {
      subject: pending.subject,
      network: pending.network,
      passphrase: pending.passphrase,
      expiresAt: now() + MULTISIG_AUTH_TTL_MS,
    });
    return { token, account: pending.subject, network: pending.network, expiresAt: now() + MULTISIG_AUTH_TTL_MS };
  }

  function authenticate(authorization) {
    pruneAuth();
    const token = /^Bearer ([a-f0-9]{64})$/i.exec(String(authorization ?? ""))?.[1]?.toLowerCase();
    const session = token ? sessions.get(token) : null;
    if (!session || session.expiresAt <= now()) {
      throw Object.assign(new Error("Authenticate with a wallet before managing multisig proposals."), { status: 401 });
    }
    return { ...session };
  }

  async function accountsFor(proposalOrTx, network) {
    const tx = proposalOrTx instanceof StellarSdk.Transaction ||
      proposalOrTx instanceof StellarSdk.FeeBumpTransaction
      ? proposalOrTx
      : StellarSdk.TransactionBuilder.fromXDR(proposalOrTx.envelopeXdr, proposalOrTx.passphrase);
    return Promise.all(
      transactionAccountIds(tx).map((id) => serverFor(network).loadAccount(id))
    );
  }

  function proposalRows(txStore) {
    return txStore.range({ prefix: MULTISIG_PROPOSAL_PREFIX })
      .map((row) => row.value)
      .filter((item) => item && typeof item.id === "string");
  }

  async function prune() {
    const time = now();
    await transact(async (txStore) => {
      for (const proposal of proposalRows(txStore)) {
        if (
          !TERMINAL_STATES.has(proposal.state) &&
          proposal.state !== "submitted" &&
          proposal.deadlineAt <= time
        ) {
          proposal.state = "expired";
          proposal.updatedAt = time;
          txStore.put(`${MULTISIG_PROPOSAL_PREFIX}${proposal.id}`, proposal);
        }
        if (
          TERMINAL_STATES.has(proposal.state) &&
          time - proposal.updatedAt >= terminalRetentionMs
        ) {
          txStore.delete(`${MULTISIG_PROPOSAL_PREFIX}${proposal.id}`);
        }
      }
    });
  }

  function proposalEvictionOrder(rows) {
    return [...rows].sort((left, right) => {
      const leftTerminal = TERMINAL_STATES.has(left.state) ? 0 : 1;
      const rightTerminal = TERMINAL_STATES.has(right.state) ? 0 : 1;
      return leftTerminal - rightTerminal ||
        left.createdAt - right.createdAt ||
        left.id.localeCompare(right.id);
    });
  }

  // Only finished rows may make room: terminal ones, or ones past their
  // deadline that pruning has not marked yet. Live proposals are never evicted.
  function isEvictable(row, time) {
    return TERMINAL_STATES.has(row.state) ||
      (row.state !== "submitted" && row.deadlineAt <= time);
  }

  async function enforceCapacity(txStore, sourceAccount) {
    const time = now();
    const rows = proposalRows(txStore);
    const accountRows = rows.filter((row) => row.sourceAccount === sourceAccount);
    const victims = [];
    while (
      accountRows.length >= maxPerAccount ||
      rows.length >= maxProposals
    ) {
      const sourceIsFull = accountRows.length >= maxPerAccount;
      const pool = proposalEvictionOrder(
        (sourceIsFull ? accountRows : rows).filter((row) => isEvictable(row, time))
      );
      const victim = pool[0];
      if (!victim) {
        throw Object.assign(
          new Error(
            sourceIsFull
              ? "This account already has the maximum number of open multisig proposals."
              : "The multisig proposal store is full. Try again later."
          ),
          { status: 429 }
        );
      }
      victims.push(victim);
      rows.splice(rows.findIndex((row) => row.id === victim.id), 1);
      const index = accountRows.findIndex((row) => row.id === victim.id);
      if (index >= 0) accountRows.splice(index, 1);
    }
    for (const victim of victims) {
      txStore.delete(`${MULTISIG_PROPOSAL_PREFIX}${victim.id}`);
    }
  }

  async function create({ subject, network, xdr, description = "" }) {
    const selectedNetwork = resolveNetwork(network);
    if (typeof description !== "string" || description.length > MULTISIG_MAX_DESCRIPTION_LENGTH) {
      throw new Error("Description must be 500 characters or fewer.");
    }
    const transaction = normalizeEnvelope(xdr, selectedNetwork.passphrase);
    const inner = transactionInner(transaction);
    const accounts = await accountsFor(transaction, selectedNetwork.network);
    // The proposal is filed under the transaction source, so the creator must
    // be a signer of that account; signing for an operation source is not enough.
    const sourceAccount = accounts.find((account) => account.id === inner.source);
    if (!isSignerOf(sourceAccount, subject)) {
      throw Object.assign(
        new Error("The authenticated account is not a signer for this transaction's source account."),
        { status: 403 }
      );
    }
    const signers = validSigners(accounts);
    const signatures = [];
    const already = new Set();
    const existing = [...(transactionInner(transaction).signatures || [])];
    for (const signature of existing) {
      const verified = verifySignature(signature, inner.hash(), signers);
      if (already.has(verified.signer)) continue;
      already.add(verified.signer);
      signatures.push(verified);
    }
    const deadlineSeconds = Number(inner.timeBounds?.maxTime || 0);
    const time = now();
    const deadlineAt = deadlineSeconds > 0
      ? Math.min(deadlineSeconds * 1000, time + MULTISIG_PROPOSAL_LIFETIME_MS)
      : time + MULTISIG_PROPOSAL_LIFETIME_MS;
    const proposal = {
      id: randomUUID(),
      network: selectedNetwork.network,
      passphrase: selectedNetwork.passphrase,
      sourceAccount: inner.source,
      creator: subject,
      description: description.trim(),
      deadlineAt,
      createdAt: time,
      updatedAt: time,
      state: "collecting",
      envelopeXdr: templateXdr(transaction),
      signatures,
    };
    await transact(async (txStore) => {
      await enforceCapacity(txStore, proposal.sourceAccount);
      txStore.put(`${MULTISIG_PROPOSAL_PREFIX}${proposal.id}`, proposal);
    });
    return await present(proposal, selectedNetwork.network);
  }

  async function present(proposal, network = proposal.network) {
    if (proposal.state === "submitted") {
      try {
        const transaction = rebuildEnvelope(proposal);
        const result = await serverFor(network).transactions()
          .transaction(transaction.hash().toString("hex")).call();
        proposal.state = result.successful ? "applied" : "failed";
        proposal.updatedAt = now();
        await store.put(`${MULTISIG_PROPOSAL_PREFIX}${proposal.id}`, proposal);
      } catch (error) {
        if (error?.response?.status !== 404) throw error;
      }
    }
    const transaction = StellarSdk.TransactionBuilder.fromXDR(
      proposal.envelopeXdr,
      proposal.passphrase
    );
    const accounts = await accountsFor(transaction, network);
    const summary = summarize(proposal, transaction, accounts, now());
    if (summary.state !== proposal.state) {
      await transact(async (txStore) => {
        const latest = getProposal(txStore, proposal.id);
        if (!latest || latest.state === "submitted" || TERMINAL_STATES.has(latest.state)) return;
        latest.state = summary.state;
        latest.updatedAt = now();
        txStore.put(`${MULTISIG_PROPOSAL_PREFIX}${proposal.id}`, latest);
        Object.assign(proposal, latest);
      });
    }
    return summary;
  }

  async function list({ subject, network }) {
    const selectedNetwork = resolveNetwork(network);
    await prune();
    const rows = proposalRows(store)
      .filter((proposal) => proposal.network === selectedNetwork.network);
    const visible = [];
    // Load each distinct source account once and only present the proposals
    // the caller could see, instead of reloading signer sets for every row.
    const sourceSigner = new Map();
    for (const proposal of rows) {
      if (!sourceSigner.has(proposal.sourceAccount)) {
        let allowed = false;
        try {
          allowed = isSignerOf(
            await serverFor(selectedNetwork.network).loadAccount(proposal.sourceAccount),
            subject
          );
        } catch (error) {
          if (error?.response?.status !== 404) throw error;
        }
        sourceSigner.set(proposal.sourceAccount, allowed);
      }
      if (!sourceSigner.get(proposal.sourceAccount)) continue;
      const summary = await present(proposal, selectedNetwork.network);
      if (summary.signers.some((signer) => signer.key === subject && signer.weight > 0)) {
        visible.push(summary);
      }
    }
    return visible.sort((left, right) => right.createdAt - left.createdAt || left.id.localeCompare(right.id));
  }

  async function get({ subject, network, id }) {
    await prune();
    const proposal = getProposal(store, id);
    if (!proposal || proposal.network !== network) return null;
    const summary = await present(proposal, network);
    if (!summary.signers.some((signer) => signer.key === subject && signer.weight > 0)) {
      throw Object.assign(new Error("Proposal not found."), { status: 404 });
    }
    return summary;
  }

  async function remove({ subject, network, id }) {
    return transact(async (txStore) => {
      const proposal = getProposal(txStore, id);
      if (!proposal || proposal.network !== network || proposal.creator !== subject) {
        return false;
      }
      txStore.delete(`${MULTISIG_PROPOSAL_PREFIX}${id}`);
      return true;
    });
  }

  async function addSignatures({ subject, network, id, xdr, signature }) {
    const proposal = getProposal(store, id);
    if (!proposal || proposal.network !== network) return null;
    if (proposal.state === "expired" || proposal.deadlineAt <= now()) {
      await transact(async (txStore) => {
        const latest = getProposal(txStore, id);
        if (latest) {
          latest.state = "expired";
          latest.updatedAt = now();
          txStore.put(`${MULTISIG_PROPOSAL_PREFIX}${id}`, latest);
        }
      });
      throw Object.assign(new Error("This proposal has expired."), { status: 410 });
    }
    if (TERMINAL_STATES.has(proposal.state) || proposal.state === "submitted") {
      throw Object.assign(new Error(`Proposal is ${proposal.state} and cannot accept signatures.`), { status: 409 });
    }

    const template = StellarSdk.TransactionBuilder.fromXDR(
      proposal.envelopeXdr,
      proposal.passphrase
    );
    const inner = transactionInner(template);
    const accounts = await accountsFor(template, network);
    if (!accounts.some((account) => account.signers?.some(
      (signer) => signer.key === subject && signer.weight > 0
    ))) {
      throw Object.assign(new Error("The authenticated account is not a signer for this proposal."), { status: 403 });
    }
    const candidates = [];
    if (typeof xdr === "string") {
      const signed = normalizeEnvelope(xdr, proposal.passphrase);
      if (transactionInner(signed).hash().toString("hex") !== inner.hash().toString("hex")) {
        throw new Error("Signed envelope does not match the proposal transaction.");
      }
      candidates.push(...transactionInner(signed).signatures);
    }
    if (signature !== undefined) candidates.push(decoratedSignature(signature));
    if (candidates.length === 0) {
      throw new Error("Provide a signed envelope or a decorated signature.");
    }
    const signerRows = validSigners(accounts);
    const incoming = new Map();
    for (const candidate of candidates) {
      const verified = verifySignature(candidate, inner.hash(), signerRows);
      if (verified.signer !== subject) {
        throw Object.assign(new Error("Signature does not belong to the authenticated account."), { status: 403 });
      }
      incoming.set(verified.signer, verified);
    }
    if (incoming.size === 0) throw new Error("No new valid signatures were provided.");

    let latestProposal;
    await transact(async (txStore) => {
      latestProposal = getProposal(txStore, id);
      if (!latestProposal || latestProposal.network !== network) return;
      if (latestProposal.deadlineAt <= now()) {
        latestProposal.state = "expired";
        latestProposal.updatedAt = now();
        txStore.put(`${MULTISIG_PROPOSAL_PREFIX}${id}`, latestProposal);
        return;
      }
      const merged = new Map(latestProposal.signatures.map((row) => [row.signer, row]));
      for (const [key, value] of incoming) merged.set(key, value);
      latestProposal.signatures = [...merged.values()].sort((left, right) => left.signer.localeCompare(right.signer));
      latestProposal.updatedAt = now();
      latestProposal.state = "collecting";
      const fresh = summarize(latestProposal, template, accounts, now());
      latestProposal.state = fresh.state;
      txStore.put(`${MULTISIG_PROPOSAL_PREFIX}${id}`, latestProposal);
    });
    if (!latestProposal) return null;
    if (latestProposal.state === "expired") {
      throw Object.assign(new Error("This proposal has expired."), { status: 410 });
    }
    return present(latestProposal, network);
  }

  async function submit({ subject, network, id }) {
    const isSigner = (summary) =>
      summary.signers.some((signer) => signer.key === subject && signer.weight > 0);
    const notSigner = () => Object.assign(
      new Error("The authenticated account is not a signer for this proposal."),
      { status: 403 }
    );
    const existingPromise = submitting.get(id);
    if (existingPromise) {
      // A shared in-flight submit must not hand its result to a non-signer.
      const shared = await existingPromise;
      if (shared && !isSigner(shared)) throw notSigner();
      return shared;
    }
    const run = async () => {
      await prune();
      const proposal = getProposal(store, id);
      if (!proposal || proposal.network !== network) return null;
      const transaction = rebuildEnvelope(proposal);
      const accounts = await accountsFor(transaction, network);
      const summary = summarize(proposal, transaction, accounts, now());
      if (!isSigner(summary)) throw notSigner();
      if (proposal.state === "applied" || proposal.state === "failed" || proposal.state === "expired") {
        return present(proposal, network);
      }
      if (summary.state === "expired") {
        proposal.state = "expired";
        proposal.updatedAt = now();
        await store.put(`${MULTISIG_PROPOSAL_PREFIX}${id}`, proposal);
        throw Object.assign(new Error("This proposal has expired."), { status: 410 });
      }
      if (!summary.meets) {
        throw Object.assign(new Error("The proposal does not meet all current signer thresholds."), { status: 409 });
      }
      if (proposal.state === "submitted") return present(proposal, network);

      proposal.state = "submitted";
      proposal.updatedAt = now();
      await transact(async (txStore) => {
        const current = getProposal(txStore, id);
        if (!current || current.state === "submitted") return;
        current.state = "submitted";
        current.updatedAt = proposal.updatedAt;
        txStore.put(`${MULTISIG_PROPOSAL_PREFIX}${id}`, current);
      });
      try {
        await serverFor(network).submitTransaction(transaction);
      } catch (error) {
        const code = error?.response?.data?.extras?.result_codes?.transaction;
        proposal.state = code === "tx_fee_bump_inner_success" ? "applied" : "failed";
        proposal.updatedAt = now();
        await store.put(`${MULTISIG_PROPOSAL_PREFIX}${id}`, proposal);
        if (code !== "tx_fee_bump_inner_success") throw error;
      }
      await store.put(`${MULTISIG_PROPOSAL_PREFIX}${id}`, proposal);
      return present(proposal, network);
    };
    const promise = run().finally(() => submitting.delete(id));
    submitting.set(id, promise);
    return promise;
  }

  async function reconcileAndPrune() {
    try {
      await prune();
    } catch (error) {
      console.error("multisig proposal pruning failed:", error?.message);
    }
  }
  const timer = setInterval(reconcileAndPrune, pruneIntervalMs);
  timer.unref?.();

  return {
    challenge,
    openSession,
    authenticate,
    create,
    list,
    get,
    remove,
    addSignatures,
    submit,
    prune,
    close() {
      clearInterval(timer);
    },
  };
}
