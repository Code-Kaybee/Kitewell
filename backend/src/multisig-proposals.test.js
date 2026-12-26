import test from "node:test";
import assert from "node:assert/strict";
import * as StellarSdk from "@stellar/stellar-sdk";

import { createApp } from "./app.js";
import {
  createMultisigProposalService,
  MULTISIG_PROPOSAL_PREFIX,
  MULTISIG_TERMINAL_RETENTION_MS,
} from "./multisigProposals.js";
import { createMemoryStore } from "./store/memoryStore.js";
import { resolveRequestNetwork } from "./networkConfig.js";

const PASSPHRASE = StellarSdk.Networks.TESTNET;
const source = StellarSdk.Keypair.random();
const cosignerA = StellarSdk.Keypair.random();
const cosignerB = StellarSdk.Keypair.random();
const outsider = StellarSdk.Keypair.random();
const destination = StellarSdk.Keypair.random();

function makeAccount(id, keys = [source, cosignerA, cosignerB], threshold = 3) {
  return {
    id,
    thresholds: {
      low_threshold: 1,
      med_threshold: threshold,
      high_threshold: threshold,
    },
    signers: keys.map((keypair) => ({
      key: keypair.publicKey(),
      weight: 1,
      type: "ed25519_public_key",
    })),
  };
}

function transaction({ keys = [], maxTime = 0 } = {}) {
  const tx = new StellarSdk.TransactionBuilder(
    new StellarSdk.Account(source.publicKey(), "1"),
    { fee: "100", networkPassphrase: PASSPHRASE }
  )
    .addOperation(
      StellarSdk.Operation.payment({
        destination: destination.publicKey(),
        asset: StellarSdk.Asset.native(),
        amount: "1",
      })
    )
    .setTimebounds(0, maxTime)
    .build();
  for (const keypair of keys) tx.sign(keypair);
  return tx;
}

function createHorizon(accounts, { submitTransaction = async () => ({}) } = {}) {
  return {
    async loadAccount(id) {
      const account = accounts.get(id);
      if (!account) {
        const error = new Error("Account not found.");
        error.response = { status: 404 };
        throw error;
      }
      return account;
    },
    submitTransaction,
    transactions() {
      return {
        transaction() {
          return {
            async call() {
              const error = new Error("Not found.");
              error.response = { status: 404 };
              throw error;
            },
          };
        },
      };
    },
  };
}

async function listen(app) {
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
  });
  return {
    server,
    url: `http://127.0.0.1:${server.address().port}`,
  };
}

async function openSession(url, keypair) {
  const challengeResponse = await fetch(`${url}/api/multisig/auth/challenge`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ account: keypair.publicKey(), network: "TESTNET" }),
  });
  assert.equal(challengeResponse.status, 200);
  const challenge = await challengeResponse.json();
  const signed = StellarSdk.TransactionBuilder.fromXDR(challenge.xdr, PASSPHRASE);
  signed.sign(keypair);
  const response = await fetch(`${url}/api/multisig/auth/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: challenge.id, xdr: signed.toXDR() }),
  });
  assert.equal(response.status, 200);
  return response.json();
}

async function postJson(url, path, token, body) {
  return fetch(`${url}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
}

test("multisig proposal routes authenticate callers and merge signatures concurrently", async (t) => {
  const accounts = new Map([[source.publicKey(), makeAccount(source.publicKey())]]);
  const submitTransaction = t.mock.fn(async () => ({ hash: "submitted" }));
  const app = createApp({
    env: { NETWORK: "TESTNET" },
    horizon: createHorizon(accounts, { submitTransaction }),
    store: createMemoryStore(),
  });
  const { server, url } = await listen(app);
  t.after(async () => {
    app.locals.closeMultisigProposals();
    app.locals.closeStreams();
    await new Promise((resolve) => server.close(resolve));
  });

  const unauthenticated = await fetch(`${url}/api/multisig/proposals`);
  assert.equal(unauthenticated.status, 401);

  const [sourceSession, sessionA, sessionB, outsiderSession] = await Promise.all([
    openSession(url, source),
    openSession(url, cosignerA),
    openSession(url, cosignerB),
    openSession(url, outsider),
  ]);
  const created = await postJson(url, "/api/multisig/proposals", sourceSession.token, {
    xdr: transaction({ keys: [source] }).toXDR(),
    creator: outsider.publicKey(),
    description: "Quarterly payment",
    network: "TESTNET",
  });
  assert.equal(created.status, 201);
  const proposal = await created.json();
  assert.equal(proposal.creator, source.publicKey());
  assert.equal(proposal.state, "collecting");
  assert.equal(proposal.weightNeeded, 3);

  const creatorNotSigner = await postJson(
    url,
    "/api/multisig/proposals",
    outsiderSession.token,
    { xdr: transaction().toXDR() }
  );
  assert.equal(creatorNotSigner.status, 403);

  const outsiderSigned = transaction({ keys: [outsider] });
  const rejectedNonSigner = await postJson(
    url,
    `/api/multisig/proposals/${proposal.id}/signatures`,
    outsiderSession.token,
    { xdr: outsiderSigned.toXDR() }
  );
  assert.equal(rejectedNonSigner.status, 403);

  const envelopeA = transaction({ keys: [cosignerA] });
  const signatureA = envelopeA.signatures[0];
  const [signedA, duplicateA, signedB] = await Promise.all([
    postJson(url, `/api/multisig/proposals/${proposal.id}/signatures`, sessionA.token, {
      xdr: envelopeA.toXDR(),
    }),
    postJson(url, `/api/multisig/proposals/${proposal.id}/signatures`, sessionA.token, {
      signature: {
        hint: Buffer.from(signatureA.hint()).toString("hex"),
        signature: Buffer.from(signatureA.signature()).toString("base64"),
      },
    }),
    postJson(url, `/api/multisig/proposals/${proposal.id}/signatures`, sessionB.token, {
      xdr: transaction({ keys: [cosignerB] }).toXDR(),
    }),
  ]);
  assert.equal(signedA.status, 200);
  assert.equal(duplicateA.status, 200);
  assert.equal(signedB.status, 200);
  const inbox = await fetch(`${url}/api/multisig/proposals`, {
    headers: { Authorization: `Bearer ${sourceSession.token}` },
  }).then((response) => response.json());
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].state, "ready");
  assert.equal(inbox[0].weightCollected, 3);
  assert.deepEqual(inbox[0].signatures.map((row) => row.signer).sort(), [
    source.publicKey(),
    cosignerA.publicKey(),
    cosignerB.publicKey(),
  ].sort());

  const [firstSubmit, duplicateSubmit] = await Promise.all([
    postJson(url, `/api/multisig/proposals/${proposal.id}/submit`, sessionA.token, {}),
    postJson(url, `/api/multisig/proposals/${proposal.id}/submit`, sessionB.token, {}),
  ]);
  assert.equal(firstSubmit.status, 200);
  assert.equal(duplicateSubmit.status, 200);
  assert.equal((await firstSubmit.json()).state, "submitted");
  assert.equal((await duplicateSubmit.json()).state, "submitted");
  assert.equal(submitTransaction.mock.callCount(), 1);
});

test("multisig proposal routes safely resolve Express 5 request networks", async (t) => {
  const app = createApp({ env: { NETWORK: "TESTNET" }, store: createMemoryStore() });
  const { server, url } = await listen(app);
  t.after(async () => {
    app.locals.closeMultisigProposals();
    app.locals.closeStreams();
    await new Promise((resolve) => server.close(resolve));
  });

  const response = await fetch(`${url}/api/network?network=FUTURENET`);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).network, "FUTURENET");

  const invalid = await fetch(`${url}/api/network?network=TESTNET&network=FUTURENET`);
  assert.equal(invalid.status, 400);

  const headerNetwork = await fetch(`${url}/api/network`, {
    headers: { "x-kitewell-network": "FUTURENET" },
  });
  assert.equal(headerNetwork.status, 200);
  assert.equal((await headerNetwork.json()).network, "FUTURENET");
});

test("proposal authorization refreshes signer membership and threshold before submission", async (t) => {
  const account = makeAccount(source.publicKey(), [source, cosignerA, cosignerB], 2);
  const accounts = new Map([[source.publicKey(), account]]);
  const submitTransaction = t.mock.fn(async () => ({ hash: "submitted" }));
  const app = createApp({
    env: { NETWORK: "TESTNET" },
    horizon: createHorizon(accounts, { submitTransaction }),
    store: createMemoryStore(),
  });
  const { server, url } = await listen(app);
  t.after(async () => {
    app.locals.closeMultisigProposals();
    app.locals.closeStreams();
    await new Promise((resolve) => server.close(resolve));
  });

  const session = await openSession(url, source);
  const create = await postJson(url, "/api/multisig/proposals", session.token, {
    xdr: transaction({ keys: [source, cosignerA] }).toXDR(),
  });
  const proposal = await create.json();
  assert.equal(proposal.state, "ready");

  account.signers = [source, cosignerB].map((keypair) => ({
    key: keypair.publicKey(),
    weight: 1,
    type: "ed25519_public_key",
  }));
  account.thresholds.med_threshold = 3;
  const inbox = await fetch(`${url}/api/multisig/proposals`, {
    headers: { Authorization: `Bearer ${session.token}` },
  }).then((response) => response.json());
  assert.equal(inbox[0].state, "collecting");
  assert.equal(inbox[0].weightNeeded, 3);
  assert.equal(inbox[0].weightCollected, 1);

  const cannotSubmit = await postJson(
    url,
    `/api/multisig/proposals/${proposal.id}/submit`,
    session.token,
    {}
  );
  assert.equal(cannotSubmit.status, 409, await cannotSubmit.text());
  assert.equal(submitTransaction.mock.callCount(), 0);
});

test("proposal capacity rejects when full, evicts only terminal rows, and expiry pruning retains then removes terminal rows", async () => {
  const store = createMemoryStore();
  const accounts = new Map([[source.publicKey(), makeAccount(source.publicKey(), [source], 1)]]);
  let now = 1_800_000_000_000;
  const service = createMultisigProposalService({
    store,
    serverFor: () => createHorizon(accounts),
    resolveNetwork: resolveRequestNetwork,
    now: () => now,
    maxProposals: 2,
    maxPerAccount: 2,
    terminalRetentionMs: MULTISIG_TERMINAL_RETENTION_MS,
    pruneIntervalMs: 1_000_000,
  });
  try {
    const first = await service.create({
      subject: source.publicKey(),
      network: "TESTNET",
      xdr: transaction().toXDR(),
      description: "first",
    });
    now += 1;
    const second = await service.create({
      subject: source.publicKey(),
      network: "TESTNET",
      xdr: transaction().toXDR(),
      description: "second",
    });
    now += 1;
    // A full account rejects the new proposal; live rows are never evicted.
    await assert.rejects(
      service.create({
        subject: source.publicKey(),
        network: "TESTNET",
        xdr: transaction().toXDR(),
        description: "rejected",
      }),
      (error) => error.status === 429
    );
    assert.equal(store.range({ prefix: MULTISIG_PROPOSAL_PREFIX }).length, 2);
    assert.ok(store.get(`${MULTISIG_PROPOSAL_PREFIX}${first.id}`));
    assert.ok(store.get(`${MULTISIG_PROPOSAL_PREFIX}${second.id}`));

    // A terminal row is the only thing that makes room.
    const finished = store.get(`${MULTISIG_PROPOSAL_PREFIX}${first.id}`);
    finished.state = "failed";
    store.put(`${MULTISIG_PROPOSAL_PREFIX}${first.id}`, finished);
    const third = await service.create({
      subject: source.publicKey(),
      network: "TESTNET",
      xdr: transaction().toXDR(),
      description: "third",
    });
    const rows = store.range({ prefix: MULTISIG_PROPOSAL_PREFIX });
    assert.equal(rows.length, 2);
    assert.equal(store.get(`${MULTISIG_PROPOSAL_PREFIX}${first.id}`), undefined);
    assert.ok(store.get(`${MULTISIG_PROPOSAL_PREFIX}${second.id}`));
    assert.ok(store.get(`${MULTISIG_PROPOSAL_PREFIX}${third.id}`));

    const done = store.get(`${MULTISIG_PROPOSAL_PREFIX}${second.id}`);
    done.state = "applied";
    store.put(`${MULTISIG_PROPOSAL_PREFIX}${second.id}`, done);
    const expiring = await service.create({
      subject: source.publicKey(),
      network: "TESTNET",
      xdr: transaction({ maxTime: Math.floor(now / 1000) + 1 }).toXDR(),
      description: "expires",
    });
    now += 2_000;
    await service.prune();
    assert.equal(
      store.get(`${MULTISIG_PROPOSAL_PREFIX}${expiring.id}`).state,
      "expired"
    );
    now += MULTISIG_TERMINAL_RETENTION_MS + 1;
    await service.prune();
    assert.equal(store.get(`${MULTISIG_PROPOSAL_PREFIX}${expiring.id}`), undefined);
  } finally {
    service.close();
    await store.close();
  }
});

test("a signer of only an operation source cannot file a proposal under the transaction source", async () => {
  const store = createMemoryStore();
  const accounts = new Map([
    [source.publicKey(), makeAccount(source.publicKey(), [source], 1)],
    [outsider.publicKey(), makeAccount(outsider.publicKey(), [outsider], 1)],
  ]);
  const service = createMultisigProposalService({
    store,
    serverFor: () => createHorizon(accounts),
    resolveNetwork: resolveRequestNetwork,
    pruneIntervalMs: 1_000_000,
  });
  try {
    const tx = new StellarSdk.TransactionBuilder(
      new StellarSdk.Account(source.publicKey(), "1"),
      { fee: "100", networkPassphrase: PASSPHRASE }
    )
      .addOperation(
        StellarSdk.Operation.payment({
          source: outsider.publicKey(),
          destination: destination.publicKey(),
          asset: StellarSdk.Asset.native(),
          amount: "1",
        })
      )
      .setTimebounds(0, 0)
      .build();
    await assert.rejects(
      service.create({ subject: outsider.publicKey(), network: "TESTNET", xdr: tx.toXDR() }),
      (error) => error.status === 403
    );
    assert.equal(store.range({ prefix: MULTISIG_PROPOSAL_PREFIX }).length, 0);

    const created = await service.create({
      subject: source.publicKey(),
      network: "TESTNET",
      xdr: tx.toXDR(),
    });
    assert.equal(created.sourceAccount, source.publicKey());
  } finally {
    service.close();
    await store.close();
  }
});

test("submit checks the signer before returning a terminal proposal and list hides other accounts", async () => {
  const store = createMemoryStore();
  const accounts = new Map([
    [source.publicKey(), makeAccount(source.publicKey(), [source], 1)],
    [outsider.publicKey(), makeAccount(outsider.publicKey(), [outsider], 1)],
  ]);
  const loads = [];
  const service = createMultisigProposalService({
    store,
    serverFor: () => {
      const horizon = createHorizon(accounts);
      return {
        ...horizon,
        loadAccount(id) {
          loads.push(id);
          return horizon.loadAccount(id);
        },
      };
    },
    resolveNetwork: resolveRequestNetwork,
    pruneIntervalMs: 1_000_000,
  });
  try {
    const proposal = await service.create({
      subject: source.publicKey(),
      network: "TESTNET",
      xdr: transaction().toXDR(),
      description: "private",
    });
    await service.create({
      subject: source.publicKey(),
      network: "TESTNET",
      xdr: transaction().toXDR(),
    });
    const row = store.get(`${MULTISIG_PROPOSAL_PREFIX}${proposal.id}`);
    row.state = "failed";
    store.put(`${MULTISIG_PROPOSAL_PREFIX}${proposal.id}`, row);

    await assert.rejects(
      service.submit({ subject: outsider.publicKey(), network: "TESTNET", id: proposal.id }),
      (error) => error.status === 403
    );
    const own = await service.submit({
      subject: source.publicKey(),
      network: "TESTNET",
      id: proposal.id,
    });
    assert.equal(own.state, "failed");

    loads.length = 0;
    assert.deepEqual(
      await service.list({ subject: outsider.publicKey(), network: "TESTNET" }),
      []
    );
    // Two stored proposals share one source account: one lookup, no per-row reload.
    assert.equal(loads.length, 1);
    assert.equal(
      (await service.list({ subject: source.publicKey(), network: "TESTNET" })).length,
      2
    );
  } finally {
    service.close();
    await store.close();
  }
});
