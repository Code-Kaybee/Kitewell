import * as StellarSdk from "@stellar/stellar-sdk";
import { createSponsorAuth } from "./sponsorAuth.js";
import { createSponsorLedger } from "./sponsorLedger.js";
import { inspectSponsorInner, innerHashForAudit, sponsorFee, sponsorLimits, hasFullAccountSignatures, SponsorRefusal } from "./sponsorPolicy.js";
import { fileURLToPath } from "node:url";

function stroops(balance) {
  if (!/^\d+(\.\d{1,7})?$/.test(String(balance))) throw new Error("Invalid sponsor balance");
  const [whole, fraction = ""] = balance.split(".");
  return BigInt(whole) * 10000000n + BigInt(fraction.padEnd(7, "0"));
}

export function createSponsorService({ env, passphrase, horizon, rpc = new StellarSdk.rpc.Server(env.SOROBAN_RPC_URL || "https://soroban-testnet.stellar.org"), fetchRoot = fetch, clock = () => Date.now(), ledger }) {
  const seed = env.SPONSOR_SEED;
  if (!StellarSdk.StrKey.isValidEd25519SecretSeed(seed || "")) throw new Error("Invalid sponsor signing configuration");
  const keypair = StellarSdk.Keypair.fromSecret(seed);
  const sponsor = keypair.publicKey();
  if (!StellarSdk.StrKey.isValidContract(env.KITEWELL_CONTRACT_ID || "")) throw new Error("Sponsorship requires KITEWELL_CONTRACT_ID");
  const limits = sponsorLimits(env);
  const store = ledger || createSponsorLedger(env.SPONSOR_DB_PATH || fileURLToPath(new URL("../sponsor.sqlite", import.meta.url)));
  const auth = createSponsorAuth(passphrase, clock);
  async function balance() {
    const account = await horizon.loadAccount(sponsor);
    const native = account.balances?.find((entry) => entry.asset_type === "native")?.balance;
    return native == null ? 0n : stroops(native);
  }
  async function ready() {
    const root = await fetchRoot(env.HORIZON_URL || "https://horizon-testnet.stellar.org").then((response) => response.json());
    if (root.network_passphrase !== passphrase) throw new Error("Sponsor Horizon network does not match NETWORK");
    const rpcNetwork = await rpc.getNetwork();
    if (rpcNetwork.passphrase !== passphrase) throw new Error("Sponsor RPC network does not match NETWORK");
    return balance();
  }
  async function request({ id, subject, xdr, network, submit = false }) {
    let hash = innerHashForAudit(xdr, passphrase);
    let reserved = false;
    let submissionStarted = false;
    try {
      if (network !== env.NETWORK?.toUpperCase() && !(network === "TESTNET" && !env.NETWORK)) {
        throw new SponsorRefusal("network", "Sponsor serves only its configured network.");
      }
      const inner = inspectSponsorInner(xdr, passphrase, subject, sponsor, env.KITEWELL_CONTRACT_ID, limits, clock());
      hash = inner.hash;
      // Check current ledger state immediately before signing, including a stale source sequence.
      const sourceAccount = await horizon.loadAccount(subject);
      if (!hasFullAccountSignatures(inner.tx, sourceAccount)) {
        throw new SponsorRefusal("signature_threshold", "Inner transaction does not meet the account signing threshold.");
      }
      if (BigInt(sourceAccount.sequenceNumber()) >= BigInt(inner.tx.sequence)) {
        throw new SponsorRefusal("already_applied", "Inner transaction sequence is already used.");
      }
      const sponsorBalance = await balance();
      if (sponsorBalance < limits.lowBalance) throw new SponsorRefusal("low_balance", "Sponsor balance is below its safety threshold.", 503);
      const isSoroban = inner.tx.operations.some((op) => op.type === "invokeHostFunction");
      const stats = isSoroban
        ? { max_fee: { p90: (await rpc.getFeeStats()).sorobanInclusionFee?.p90 } }
        : await horizon.feeStats();
      if (isSoroban && stats.max_fee.p90 == null) throw new Error("Soroban fee statistics unavailable");
      const { perOperation, fee } = sponsorFee(inner.tx, stats, limits);
      for (const row of store.expired(clock())) {
        if (!row.outer_hash) { store.setState(row.request_id, "released", "expired"); continue; }
        try {
          await horizon.transactions().transaction(row.outer_hash).call();
          store.setState(row.request_id, "spent");
        } catch (error) {
          if (error?.response?.status === 404) store.setState(row.request_id, "released", "expired");
          else throw error;
        }
      }
      const rule = store.reserve({ id, subject, hash, fee, expiresAt: inner.expiresAt, limits, available: sponsorBalance - limits.lowBalance, now: clock() });
      if (rule) throw new SponsorRefusal(rule,
        rule === "duplicate" ? "This inner transaction was already sponsored." :
        rule === "low_balance" ? "Sponsor cannot cover this fee and its balance floor." : "Sponsor quota reached.",
        rule === "low_balance" ? 503 : 429);
      reserved = true;
      const outer = StellarSdk.TransactionBuilder.buildFeeBumpTransaction(sponsor, perOperation, inner.tx, passphrase);
      if (BigInt(outer.fee) !== fee) throw new Error("Sponsor fee calculation disagrees with the SDK");
      // Recheck available funds before the private key is used.
      if (await balance() < limits.lowBalance + store.pendingTotal()) throw new SponsorRefusal("low_balance", "Sponsor cannot cover this fee and its balance floor.", 503);
      outer.sign(keypair);
      store.setOuter(id, outer.hash().toString("hex"));
      if (submit) {
        submissionStarted = true;
        if (isSoroban) {
          const result = await rpc.sendTransaction(outer);
          if (result.status === "ERROR") {
            submissionStarted = false;
            throw new SponsorRefusal("network_rejected", "The network refused the fee bump.", 422);
          }
          if (result.status !== "PENDING" && result.status !== "DUPLICATE") {
            throw new SponsorRefusal("network_pending", "The network has not accepted the fee bump yet.", 503);
          }
          return { xdr: outer.toXDR(), hash: result.hash || outer.hash().toString("hex"), fee: String(fee), submitted: true, pending: true };
        }
        const result = await horizon.submitTransaction(outer);
        store.setState(id, "spent");
        return { xdr: outer.toXDR(), hash: result.hash || outer.hash().toString("hex"), fee: String(fee), submitted: true };
      }
      return { xdr: outer.toXDR(), hash: outer.hash().toString("hex"), fee: String(fee), submitted: false };
    } catch (error) {
      if (reserved) {
        if (!submissionStarted || (error?.response?.status >= 400 && error?.response?.status < 500)) {
          store.setState(id, "released", error.rule || "submission_failed");
        }
      } else if (!store.get(id)) {
        store.audit(id, subject, hash, error.rule || "upstream_failure", clock());
      }
      throw error;
    }
  }
  return { auth, request, ready, balance, sponsor, limits, store };
}
