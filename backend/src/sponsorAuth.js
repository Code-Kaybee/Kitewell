import { randomBytes } from "node:crypto";
import * as StellarSdk from "@stellar/stellar-sdk";
import { hasAccountSignature, SponsorRefusal } from "./sponsorPolicy.js";

/** A wallet signed, one-use challenge opens a short lived in-memory session. */
export function createSponsorAuth(passphrase, clock = () => Date.now()) {
  const challenges = new Map();
  const sessions = new Map();
  function prune() {
    const now = clock();
    for (const [id, entry] of challenges) if (entry.expiresAt <= now) challenges.delete(id);
    for (const [token, entry] of sessions) if (entry.expiresAt <= now) sessions.delete(token);
  }
  function challenge(subject) {
    prune();
    if (!StellarSdk.StrKey.isValidEd25519PublicKey(subject)) throw new SponsorRefusal("subject", "Invalid account.");
    const now = clock();
    const nonce = randomBytes(24).toString("hex");
    const tx = new StellarSdk.TransactionBuilder(new StellarSdk.Account(subject, "0"), {
      fee: StellarSdk.BASE_FEE, networkPassphrase: passphrase,
    }).addOperation(StellarSdk.Operation.manageData({ name: "kitewell-sponsor-session", value: nonce }))
      .setTimebounds(Math.floor(now / 1000), Math.floor(now / 1000) + 60).build();
    const id = randomBytes(16).toString("hex");
    challenges.set(id, { subject, hash: tx.hash().toString("hex"), expiresAt: now + 60000 });
    return { id, xdr: tx.toXDR() };
  }
  function open(id, xdr) {
    prune();
    const entry = challenges.get(id);
    challenges.delete(id);
    if (!entry || entry.expiresAt < clock()) throw new SponsorRefusal("session", "Session challenge expired.", 401);
    let tx;
    try { tx = StellarSdk.TransactionBuilder.fromXDR(xdr, passphrase); }
    catch { throw new SponsorRefusal("session", "Invalid signed challenge.", 401); }
    if (tx instanceof StellarSdk.FeeBumpTransaction || tx.hash().toString("hex") !== entry.hash ||
      !hasAccountSignature(tx, entry.subject)) {
      throw new SponsorRefusal("session", "Challenge was not signed by the account.", 401);
    }
    const token = randomBytes(32).toString("hex");
    sessions.set(token, { subject: entry.subject, expiresAt: clock() + 15 * 60000 });
    return { token, subject: entry.subject, expiresAt: clock() + 15 * 60000 };
  }
  function subject(authorization) {
    prune();
    const token = /^Bearer ([a-f0-9]{64})$/.exec(authorization || "")?.[1];
    const session = sessions.get(token);
    if (!session || session.expiresAt <= clock()) throw new SponsorRefusal("session", "Sign in with Freighter to request sponsorship.", 401);
    return session.subject;
  }
  return { challenge, open, subject };
}
