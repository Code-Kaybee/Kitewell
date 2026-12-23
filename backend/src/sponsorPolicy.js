import * as StellarSdk from "@stellar/stellar-sdk";

export class SponsorRefusal extends Error {
  constructor(rule, message, status = 400) {
    super(message);
    this.rule = rule;
    this.status = status;
  }
}

const refuse = (rule, message) => { throw new SponsorRefusal(rule, message); };
const positive = (value, fallback) => {
  const n = Number(value ?? fallback);
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error("Invalid sponsor policy configuration");
  return n;
};

export function sponsorLimits(env) {
  const allowed = (env.SPONSOR_CLASSIC_OPERATIONS ?? "payment,changeTrust,manageData,bumpSequence")
    .split(",").map((part) => part.trim()).filter(Boolean);
  return {
    allowed,
    maxOperations: positive(env.SPONSOR_MAX_OPERATIONS, 2),
    maxInnerFee: BigInt(positive(env.SPONSOR_MAX_INNER_FEE, 100000)),
    maxResourceFee: BigInt(positive(env.SPONSOR_MAX_RESOURCE_FEE, 50000)),
    maxDuration: positive(env.SPONSOR_MAX_DURATION_SECONDS, 120),
    maxOuterFee: BigInt(positive(env.SPONSOR_MAX_OUTER_FEE, 200000)),
    lowBalance: BigInt(positive(env.SPONSOR_LOW_BALANCE_STROOPS, 10000000)),
    periodMs: positive(env.SPONSOR_PERIOD_MS, 86400000),
    subjectCount: positive(env.SPONSOR_SUBJECT_COUNT, 5),
    subjectStroops: BigInt(positive(env.SPONSOR_SUBJECT_STROOPS, 500000)),
    globalCount: positive(env.SPONSOR_GLOBAL_COUNT, 100),
    globalStroops: BigInt(positive(env.SPONSOR_GLOBAL_STROOPS, 10000000)),
  };
}

export function hasAccountSignature(tx, account) {
  const key = StellarSdk.Keypair.fromPublicKey(account);
  return tx.signatures.some((signature) =>
    Buffer.from(signature.hint()).equals(key.signatureHint()) &&
    key.verify(tx.hash(), signature.signature()));
}

export function hasFullAccountSignatures(tx, account) {
  const threshold = Number(account.thresholds?.med_threshold);
  if (!Number.isSafeInteger(threshold) || threshold < 0 || !Array.isArray(account.signers)) return false;
  let weight = 0;
  for (const signer of account.signers) {
    if (!StellarSdk.StrKey.isValidEd25519PublicKey(signer.key || "")) continue;
    if (hasAccountSignature(tx, signer.key)) weight += Number(signer.weight) || 0;
  }
  return weight >= threshold;
}

function namesAccount(value, account, seen = new Set()) {
  if (value === account) return true;
  if (typeof value === "string" && StellarSdk.StrKey.isValidMed25519PublicKey(value)) {
    return StellarSdk.MuxedAccount.fromAddress(value, "0").baseAccount().accountId() === account;
  }
  if (value == null || typeof value !== "object" || seen.has(value)) return false;
  seen.add(value);
  return Object.values(value).some((part) => namesAccount(part, account, seen));
}

function resourceFeeOf(tx) {
  const envelope = tx.toEnvelope();
  if (envelope.switch() !== StellarSdk.xdr.EnvelopeType.envelopeTypeTx()) return 0n;
  return BigInt(envelope.v1().tx().ext().value()?.resourceFee().toString() ?? 0);
}

export function innerHashForAudit(xdr, passphrase) {
  try {
    const tx = StellarSdk.TransactionBuilder.fromXDR(xdr, passphrase);
    const inner = tx instanceof StellarSdk.FeeBumpTransaction ? tx.innerTransaction : tx;
    return inner.hash().toString("hex");
  } catch { return null; }
}

function authorizationAddress(entry) {
  const credentials = entry?.credentials?.();
  const type = credentials?.switch?.().name;
  if (type === "sorobanCredentialsSourceAccount") return null;
  const addressCredentials = type === "sorobanCredentialsAddress" ? credentials.address()
    : type === "sorobanCredentialsAddressV2" ? credentials.addressV2()
      : type === "sorobanCredentialsAddressWithDelegates" ? credentials.addressWithDelegates().addressCredentials()
        : null;
  if (!addressCredentials) refuse("contract_auth", "Unsupported contract authorization in the inner transaction.");
  return StellarSdk.scValToNative(StellarSdk.xdr.ScVal.scvAddress(addressCredentials.address()));
}

export function inspectSponsorInner(xdr, passphrase, subject, sponsor, contractId, limits, now = Date.now()) {
  let tx;
  try { tx = StellarSdk.TransactionBuilder.fromXDR(xdr, passphrase); }
  catch { refuse("envelope", "Invalid inner transaction envelope for this network."); }
  if (tx instanceof StellarSdk.FeeBumpTransaction) refuse("already_wrapped", "The inner envelope is already a fee bump.");
  if (tx.source !== subject) refuse("source", "Inner source must match the authenticated account.");
  if (!hasAccountSignature(tx, subject)) refuse("signature", "The inner transaction must be signed by its source account.");
  if (tx.extraSigners?.length) refuse("extra_signers", "Inner transactions with extra signer preconditions are not sponsored.");
  if (!tx.operations.length || tx.operations.length > limits.maxOperations) refuse("operation_count", "Too many operations for sponsorship.");
  if (BigInt(tx.fee) > limits.maxInnerFee) refuse("inner_fee", "Inner fee exceeds the sponsor limit.");
  const resourceFee = resourceFeeOf(tx);
  if (resourceFee > limits.maxResourceFee) refuse("resource_fee", "Soroban resource fee exceeds the sponsor limit.");
  if (resourceFee > BigInt(tx.fee)) refuse("inner_fee", "Inner fee does not cover its resource fee.");
  const min = Number(tx.timeBounds?.minTime);
  const max = Number(tx.timeBounds?.maxTime);
  const seconds = Math.floor(now / 1000);
  if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || max <= 0 ||
      max <= seconds || min > seconds || max - Math.max(min, seconds) > limits.maxDuration ||
      max - min > limits.maxDuration) {
    refuse("time_bounds", "Inner transaction needs current, short time bounds.");
  }
  for (const op of tx.operations) {
    if (namesAccount(op, sponsor)) refuse("sponsor_account", "An operation names the sponsor account.");
    if (op.source && op.source !== subject) refuse("operation_source", "Operation source must be the authenticated account.");
    if (op.type === "invokeHostFunction") {
      const invoke = op.func?.value?.();
      let address = null;
      try { address = StellarSdk.Address.fromScAddress(invoke.contractAddress()).toString(); } catch { /* refused below */ }
      if (!contractId || address !== contractId || invoke?.functionName?.()?.toString?.() !== "register") {
        refuse("contract", "Only register on the configured Kitewell contract is sponsored.");
      }
      const caller = StellarSdk.scValToNative(invoke.args()[0]);
      if (caller !== subject) refuse("contract_caller", "Register caller must be the authenticated account.");
      if (invoke.args().some((arg) => namesAccount(StellarSdk.scValToNative(arg), sponsor))) {
        refuse("sponsor_account", "An operation names the sponsor account.");
      }
      for (const entry of op.auth || []) {
        const address = authorizationAddress(entry);
        if (address === sponsor) refuse("sponsor_account", "An operation names the sponsor account.");
        if (address && address !== subject) refuse("contract_auth", "Only the authenticated account may authorize register.");
      }
    } else if (!limits.allowed.includes(op.type)) {
      refuse("operation_type", `Operation ${op.type} is not sponsored.`);
    }
  }
  return { tx, hash: tx.hash().toString("hex"), expiresAt: max * 1000, resourceFee };
}

export function sponsorFee(inner, feeStats, limits) {
  const operations = BigInt(inner.operations.length + 1);
  const resourceFee = resourceFeeOf(inner);
  const quoted = BigInt(feeStats?.max_fee?.p90 ?? feeStats?.fee_charged?.p90 ?? StellarSdk.BASE_FEE);
  const innerInclusion = (BigInt(inner.fee) - resourceFee + BigInt(inner.operations.length) - 1n) / BigInt(inner.operations.length);
  const perOperation = [quoted, BigInt(StellarSdk.BASE_FEE), innerInclusion].reduce((a, b) => a > b ? a : b);
  const fee = perOperation * operations + resourceFee;
  if (fee > limits.maxOuterFee) refuse("outer_fee", "Current network fee exceeds the sponsor ceiling.");
  return { perOperation: String(perOperation), fee };
}
