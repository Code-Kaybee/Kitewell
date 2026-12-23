import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as StellarSdk from "@stellar/stellar-sdk";
import { createSponsorLedger } from "./sponsorLedger.js";
import { inspectSponsorInner, sponsorFee, sponsorLimits } from "./sponsorPolicy.js";
import { createSponsorService } from "./sponsorService.js";
import { createApp } from "./app.js";

const source = StellarSdk.Keypair.random();
const sponsor = StellarSdk.Keypair.random();
const other = StellarSdk.Keypair.random();
const contract = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 7));
const baseEnv = { NETWORK: "TESTNET", SPONSOR_SEED: sponsor.secret(), KITEWELL_CONTRACT_ID: contract };
const limits = sponsorLimits(baseEnv);

function inner({ operations, signer = source, fee = "100", timeout = 60, sequence = "1" } = {}) {
  const builder = new StellarSdk.TransactionBuilder(new StellarSdk.Account(source.publicKey(), sequence), {
    fee, networkPassphrase: StellarSdk.Networks.TESTNET,
  });
  for (const operation of operations || [StellarSdk.Operation.payment({ destination: other.publicKey(), asset: StellarSdk.Asset.native(), amount: "1" })]) builder.addOperation(operation);
  const now = Math.floor(Date.now() / 1000);
  const tx = builder.setTimebounds(now, now + timeout).build();
  if (signer) tx.sign(signer);
  return tx;
}

function inspect(tx, overrides = {}) {
  return inspectSponsorInner(tx.toXDR(), StellarSdk.Networks.TESTNET, source.publicKey(), sponsor.publicKey(), contract, { ...limits, ...overrides });
}

test("policy verifies wallet signature, source, bounds, operations, fees and sponsor isolation", () => {
  assert.equal(inspect(inner()).hash.length, 64);
  assert.throws(() => inspect(inner({ signer: null })), /signed by its source/);
  assert.throws(() => inspect(inner({ signer: other })), /signed by its source/);
  assert.throws(() => inspect(inner({ timeout: 300 })), /short time bounds/);
  assert.throws(() => inspect(inner({ fee: "200000" })), /Inner fee/);
  assert.throws(() => inspect(inner(), { maxOperations: 0 }), /Too many operations/);
  assert.throws(() => inspect(inner({ operations: [StellarSdk.Operation.accountMerge({ destination: other.publicKey() })] })), /not sponsored/);
  assert.throws(() => inspect(inner({ operations: [StellarSdk.Operation.payment({ destination: sponsor.publicKey(), asset: StellarSdk.Asset.native(), amount: "1" })] })), /sponsor account/);
  const muxedSponsor = new StellarSdk.MuxedAccount(new StellarSdk.Account(sponsor.publicKey(), "0"), "7").accountId();
  assert.throws(() => inspect(inner({ operations: [StellarSdk.Operation.payment({ destination: muxedSponsor, asset: StellarSdk.Asset.native(), amount: "1" })] })), /sponsor account/);
  const wrapped = StellarSdk.TransactionBuilder.buildFeeBumpTransaction(other.publicKey(), "200", inner(), StellarSdk.Networks.TESTNET);
  assert.throws(() => inspect(wrapped), /already a fee bump/);
  const invoke = inner({ operations: [new StellarSdk.Contract(contract).call("register", StellarSdk.nativeToScVal(source.publicKey(), { type: "address" }), StellarSdk.nativeToScVal("a", { type: "string" }))] });
  assert.equal(inspect(invoke).tx.operations[0].type, "invokeHostFunction");
  const wrong = inner({ operations: [new StellarSdk.Contract(contract).call("unregister", StellarSdk.nativeToScVal(source.publicKey(), { type: "address" }))] });
  assert.throws(() => inspect(wrong), /Only register/);
});

test("fee bid covers the inner fee and protocol minimum within ceiling", () => {
  const tx = inner({ fee: "450" });
  const quote = sponsorFee(tx, { max_fee: { p90: "150" } }, limits);
  assert.equal(quote.fee, 900n);
  assert.equal(quote.perOperation, "450");
  assert.throws(() => sponsorFee(tx, { max_fee: { p90: "500000" } }, limits), /ceiling/);
});

test("Soroban resource fee counts toward both policy and outer quota", () => {
  const now = Math.floor(Date.now() / 1000);
  const data = new StellarSdk.SorobanDataBuilder().setResourceFee("90000").build();
  const tx = new StellarSdk.TransactionBuilder(new StellarSdk.Account(source.publicKey(), "1"), {
    fee: "100", networkPassphrase: StellarSdk.Networks.TESTNET,
  }).addOperation(new StellarSdk.Contract(contract).call("register",
    StellarSdk.nativeToScVal(source.publicKey(), { type: "address" }),
    StellarSdk.nativeToScVal("a", { type: "string" })))
    .setSorobanData(data).setTimebounds(now, now + 60).build();
  tx.sign(source);
  assert.throws(() => inspect(tx), /resource fee/);
  const accepted = inspect(tx, { maxResourceFee: 100000n, maxInnerFee: 100000n });
  const quote = sponsorFee(accepted.tx, { max_fee: { p90: "200" } }, limits);
  assert.equal(quote.fee, 90400n);
  const outer = StellarSdk.TransactionBuilder.buildFeeBumpTransaction(sponsor.publicKey(), quote.perOperation, accepted.tx, StellarSdk.Networks.TESTNET);
  assert.equal(BigInt(outer.fee), quote.fee);
});

test("durable reservations serialize racing requests and survive reopen", () => {
  const dir = mkdtempSync(join(tmpdir(), "kitewell-sponsor-"));
  const path = join(dir, "ledger.sqlite");
  try {
    const first = createSponsorLedger(path);
    const second = createSponsorLedger(path);
    const quota = { ...limits, subjectCount: 1 };
    const args = { subject: source.publicKey(), fee: 200n, expiresAt: Date.now() + 60000, limits: quota };
    assert.equal(first.reserve({ ...args, id: "one", hash: "a" }), null);
    assert.equal(second.reserve({ ...args, id: "two", hash: "b" }), "subject_quota");
    assert.equal(second.get("two").rule, "subject_quota");
    first.setState("one", "released", "expired");
    assert.equal(second.reserve({ ...args, id: "three", hash: "b" }), null);
    first.close(); second.close();
    const reopened = createSponsorLedger(path);
    assert.equal(reopened.get("three").state, "reserved");
    reopened.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("concurrent quota requests cannot both take the final slot or balance allowance", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kitewell-sponsor-"));
  const path = join(dir, "ledger.sqlite");
  const stores = [createSponsorLedger(path), createSponsorLedger(path)];
  try {
    const quota = { ...limits, subjectCount: 1 };
    const args = { subject: source.publicKey(), fee: 200n, expiresAt: Date.now() + 60000, available: 200n, limits: quota };
    const outcomes = await Promise.all(stores.map((store, i) => Promise.resolve().then(() =>
      store.reserve({ ...args, id: `r${i}`, hash: `h${i}` }))));
    assert.equal(outcomes.filter((result) => result === null).length, 1);
    assert.equal(outcomes.filter((result) => result === "low_balance").length, 1);
  } finally { stores.forEach((store) => store.close()); rmSync(dir, { recursive: true, force: true }); }
});

test("service signs only after policy, balance and quota checks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kitewell-sponsor-"));
  const ledger = createSponsorLedger(join(dir, "ledger.sqlite"));
  let balance = "10.0000000";
  let submissions = 0;
  const horizon = {
    loadAccount: async (address) => address === sponsor.publicKey()
      ? { balances: [{ asset_type: "native", balance }] }
      : { sequenceNumber: () => "1", thresholds: { med_threshold: 1 }, signers: [{ key: source.publicKey(), weight: 1 }] },
    feeStats: async () => ({ max_fee: { p90: "200" } }),
    submitTransaction: async (tx) => { submissions += 1; return { hash: tx.hash().toString("hex") }; },
    transactions: () => ({ transaction: () => ({ call: async () => { throw Object.assign(new Error("not found"), { response: { status: 404 } }); } }) }),
  };
  try {
    const service = createSponsorService({ env: baseEnv, passphrase: StellarSdk.Networks.TESTNET, horizon, ledger,
      rpc: { getNetwork: async () => ({ passphrase: StellarSdk.Networks.TESTNET }) },
      fetchRoot: async () => ({ json: async () => ({ network_passphrase: StellarSdk.Networks.TESTNET }) }) });
    assert.equal(await service.ready(), 100000000n);
    const signed = inner({ sequence: "2" });
    const result = await service.request({ id: "ok", subject: source.publicKey(), xdr: signed.toXDR(), network: "TESTNET", submit: true });
    assert.equal(result.submitted, true);
    assert.equal(submissions, 1);
    assert.equal(ledger.get("ok").rule, "eligible");
    const wrapped = StellarSdk.TransactionBuilder.fromXDR(result.xdr, StellarSdk.Networks.TESTNET);
    assert.equal(wrapped.feeSource, sponsor.publicKey());
    assert.equal(wrapped.innerTransaction.toXDR(), signed.toXDR());
    await assert.rejects(service.request({ id: "repeat", subject: source.publicKey(), xdr: signed.toXDR(), network: "TESTNET" }), /already sponsored/);
    balance = "0.1000000";
    await assert.rejects(service.request({ id: "low", subject: source.publicKey(), xdr: inner({ sequence: "3" }).toXDR(), network: "TESTNET" }), /below its safety threshold/);
    assert.equal(ledger.get("low").rule, "low_balance");
  } finally { ledger.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("Soroban submission uses RPC fee stats and keeps a pending reservation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kitewell-sponsor-"));
  const ledger = createSponsorLedger(join(dir, "ledger.sqlite"));
  let submitted = null;
  const rpc = {
    getNetwork: async () => ({ passphrase: StellarSdk.Networks.TESTNET }),
    getFeeStats: async () => ({ sorobanInclusionFee: { p90: "250" } }),
    sendTransaction: async (tx) => { submitted = tx; return { status: "PENDING", hash: tx.hash().toString("hex") }; },
  };
  const horizon = {
    loadAccount: async (address) => address === sponsor.publicKey()
      ? { balances: [{ asset_type: "native", balance: "10" }] }
      : { sequenceNumber: () => "1", thresholds: { med_threshold: 1 }, signers: [{ key: source.publicKey(), weight: 1 }] },
    feeStats: () => { throw new Error("classic fee stats must not be used"); },
  };
  try {
    const now = Math.floor(Date.now() / 1000);
    const tx = new StellarSdk.TransactionBuilder(new StellarSdk.Account(source.publicKey(), "2"), {
      fee: "100", networkPassphrase: StellarSdk.Networks.TESTNET,
    }).addOperation(new StellarSdk.Contract(contract).call("register",
      StellarSdk.nativeToScVal(source.publicKey(), { type: "address" }),
      StellarSdk.nativeToScVal("a", { type: "string" })))
      .setTimebounds(now, now + 60).build();
    tx.sign(source);
    const service = createSponsorService({ env: baseEnv, passphrase: StellarSdk.Networks.TESTNET, horizon, rpc, ledger });
    const result = await service.request({ id: "soroban", subject: source.publicKey(), xdr: tx.toXDR(), network: "TESTNET", submit: true });
    assert.equal(result.pending, true);
    assert.equal(result.fee, "500");
    assert.equal(submitted.feeSource, sponsor.publicKey());
    assert.equal(ledger.get("soroban").state, "reserved");
  } finally { ledger.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("expired unsubmitted reservations are reconciled and rejected submissions release quota", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kitewell-sponsor-"));
  const ledger = createSponsorLedger(join(dir, "ledger.sqlite"));
  let checks = 0;
  let submissionStatus = 400;
  const horizon = {
    loadAccount: async (address) => address === sponsor.publicKey()
      ? { balances: [{ asset_type: "native", balance: "10" }] }
      : { sequenceNumber: () => "1", thresholds: { med_threshold: 1 }, signers: [{ key: source.publicKey(), weight: 1 }] },
    feeStats: async () => ({ max_fee: { p90: "200" } }),
    transactions: () => ({ transaction: () => ({ call: async () => { checks += 1; throw Object.assign(new Error("missing"), { response: { status: 404 } }); } }) }),
    submitTransaction: async () => { throw Object.assign(new Error("rejected"), { response: { status: submissionStatus } }); },
  };
  try {
    const quota = { ...limits, subjectCount: 1 };
    ledger.reserve({ id: "old", subject: source.publicKey(), hash: "oldhash", fee: 400n,
      expiresAt: Date.now() - 1, limits: quota });
    ledger.setOuter("old", "outerhash");
    const service = createSponsorService({ env: { ...baseEnv, SPONSOR_SUBJECT_COUNT: "1" }, passphrase: StellarSdk.Networks.TESTNET, horizon, ledger });
    await assert.rejects(service.request({ id: "new", subject: source.publicKey(), xdr: inner({ sequence: "2" }).toXDR(), network: "TESTNET", submit: true }), /rejected/);
    assert.equal(checks, 1);
    assert.equal(ledger.get("old").state, "released");
    assert.equal(ledger.get("old").rule, "eligible");
    assert.equal(ledger.get("new").state, "released");
    assert.equal(ledger.get("new").state_reason, "submission_failed");
    submissionStatus = 502;
    await assert.rejects(service.request({ id: "uncertain", subject: source.publicKey(), xdr: inner({ sequence: "3" }).toXDR(), network: "TESTNET", submit: true }), /rejected/);
    assert.equal(ledger.get("uncertain").state, "reserved");
  } finally { ledger.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("HTTP route requires a wallet session and records a refusal", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kitewell-sponsor-"));
  const ledger = createSponsorLedger(join(dir, "ledger.sqlite"));
  const horizon = { loadAccount: async () => ({ balances: [{ asset_type: "native", balance: "10" }], sequenceNumber: () => "1", thresholds: { med_threshold: 1 }, signers: [{ key: source.publicKey(), weight: 1 }] }), feeStats: async () => ({ max_fee: { p90: "200" } }) };
  const app = createApp({ env: baseEnv, horizon, sponsorLedger: ledger });
  const server = app.listen(0);
  try {
    const url = `http://127.0.0.1:${server.address().port}`;
    const denied = await fetch(`${url}/api/sponsor/fee-bump`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ innerXdr: inner().toXDR(), network: "TESTNET" }) });
    assert.equal(denied.status, 401);
    const deniedBody = await denied.json();
    assert.equal(ledger.get(deniedBody.requestId).rule, "session");
    const challenge = await fetch(`${url}/api/sponsor/challenge/${source.publicKey()}`).then((res) => res.json());
    const signed = StellarSdk.TransactionBuilder.fromXDR(challenge.xdr, StellarSdk.Networks.TESTNET);
    signed.sign(source);
    const session = await fetch(`${url}/api/sponsor/session`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: challenge.id, xdr: signed.toXDR() }) }).then((res) => res.json());
    assert.equal(session.subject, source.publicKey());
    const sponsored = await fetch(`${url}/api/sponsor/fee-bump`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.token}` }, body: JSON.stringify({ innerXdr: inner({ sequence: "2" }).toXDR(), network: "TESTNET", submit: false }) });
    assert.equal(sponsored.status, 200);
    const sponsoredBody = await sponsored.json();
    assert.equal(sponsoredBody.submitted, false);
    assert.equal(StellarSdk.TransactionBuilder.fromXDR(sponsoredBody.xdr, StellarSdk.Networks.TESTNET).feeSource, sponsor.publicKey());
    const refused = await fetch(`${url}/api/sponsor/fee-bump`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.token}` }, body: JSON.stringify({ innerXdr: inner({ sequence: "3" }).toXDR(), network: "FUTURENET" }) });
    assert.equal(refused.status, 400);
    const refusedBody = await refused.json();
    assert.equal(ledger.get(refusedBody.requestId).rule, "network");
    assert.equal(ledger.get(refusedBody.requestId).inner_hash.length, 64);
  } finally { await new Promise((resolve) => server.close(resolve)); ledger.close(); rmSync(dir, { recursive: true, force: true }); }
});
